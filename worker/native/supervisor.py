"""Run and watch the native Cloud Voice worker engines.

Reads <root>/runtime.json (written by install.py), starts every engine as its
own process, restarts any that exit, and writes a status file the control plane
and the desktop can read. Only one supervisor runs per root: a second start
exits straight away, so start scripts are safe to run repeatedly.

    python supervisor.py --root DIR          run in the foreground
    python supervisor.py --root DIR --stop   ask a running supervisor to stop
    python supervisor.py --root DIR --status print the status file

Children are tied to the supervisor's lifetime (a kill-on-close job object on
Windows, a parent-death signal on Linux), so a crashed supervisor never leaves
engines holding the GPU or the ports.
"""

from __future__ import annotations

import argparse
import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

WINDOWS = os.name == "nt"
MAX_LOG_BYTES = 20 * 1024 * 1024
STABLE_SECONDS = 120


def read_env(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    if path.is_file():
        for line in path.read_text().splitlines():
            if "=" in line and not line.lstrip().startswith("#"):
                key, value = line.split("=", 1)
                values[key.strip()] = value.strip()
    return values


# ------------------------------------------------------------- single instance


class InstanceLock:
    def __init__(self, path: Path) -> None:
        self.handle = path.open("a+b")

    def acquire(self) -> bool:
        try:
            if WINDOWS:
                import msvcrt

                self.handle.seek(0)
                msvcrt.locking(self.handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(self.handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            return True
        except OSError:
            return False


# ------------------------------------------------------------ child lifetime


class ChildReaper:
    """Make sure engines die with the supervisor, however it ends."""

    def __init__(self) -> None:
        self.job = None
        if WINDOWS:
            self.job = self._windows_job()

    @staticmethod
    def _windows_job():
        import ctypes
        from ctypes import wintypes

        class IoCounters(ctypes.Structure):
            _fields_ = [(name, ctypes.c_ulonglong) for name in (
                "ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
                "ReadTransferCount", "WriteTransferCount", "OtherTransferCount")]

        class BasicLimits(ctypes.Structure):
            _fields_ = [
                ("PerProcessUserTimeLimit", ctypes.c_int64),
                ("PerJobUserTimeLimit", ctypes.c_int64),
                ("LimitFlags", wintypes.DWORD),
                ("MinimumWorkingSetSize", ctypes.c_size_t),
                ("MaximumWorkingSetSize", ctypes.c_size_t),
                ("ActiveProcessLimit", wintypes.DWORD),
                ("Affinity", ctypes.c_size_t),
                ("PriorityClass", wintypes.DWORD),
                ("SchedulingClass", wintypes.DWORD),
            ]

        class ExtendedLimits(ctypes.Structure):
            _fields_ = [
                ("BasicLimitInformation", BasicLimits),
                ("IoInfo", IoCounters),
                ("ProcessMemoryLimit", ctypes.c_size_t),
                ("JobMemoryLimit", ctypes.c_size_t),
                ("PeakProcessMemoryUsed", ctypes.c_size_t),
                ("PeakJobMemoryUsed", ctypes.c_size_t),
            ]

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateJobObjectW.restype = wintypes.HANDLE
        kernel32.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
        kernel32.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
        kernel32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        job = kernel32.CreateJobObjectW(None, None)
        if not job:
            return None
        limits = ExtendedLimits()
        limits.BasicLimitInformation.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not kernel32.SetInformationJobObject(job, 9, ctypes.byref(limits), ctypes.sizeof(limits)):
            return None
        return (kernel32, job)

    def adopt(self, process: subprocess.Popen) -> None:
        if WINDOWS and self.job:
            kernel32, job = self.job
            kernel32.AssignProcessToJobObject(job, int(process._handle))  # noqa: SLF001

    @staticmethod
    def preexec():
        if WINDOWS:
            return None

        def tie_to_parent() -> None:
            os.setsid()
            try:
                import ctypes

                ctypes.CDLL("libc.so.6", use_errno=True).prctl(1, signal.SIGTERM)  # PR_SET_PDEATHSIG
            except OSError:
                pass

        return tie_to_parent


# ------------------------------------------------------------------ engines


class Engine:
    def __init__(self, spec: dict, root: Path, base_env: dict[str, str]) -> None:
        self.spec = spec
        self.name = spec["name"]
        self.log_path = root / "logs" / f"{self.name}.log"
        self.env = {**base_env, **spec["env"]}
        self.process: subprocess.Popen | None = None
        self.started_at = 0.0
        self.restarts = 0
        self.backoff = 1.0
        self.next_start = 0.0
        self.last_exit: int | None = None

    def _rotate(self) -> None:
        if self.log_path.is_file() and self.log_path.stat().st_size > MAX_LOG_BYTES:
            previous = self.log_path.with_suffix(".log.1")
            previous.unlink(missing_ok=True)
            self.log_path.rename(previous)

    def start(self, reaper: ChildReaper) -> None:
        self._rotate()
        handle = self.log_path.open("ab")
        handle.write(f"\n--- starting {self.name} at {time.strftime('%Y-%m-%d %H:%M:%S')}\n".encode())
        handle.flush()
        flags = 0
        if WINDOWS:
            flags = subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP
        self.process = subprocess.Popen(
            [self.spec["python"], *self.spec["args"]],
            cwd=self.spec["cwd"],
            env=self.env,
            stdin=subprocess.DEVNULL,
            stdout=handle,
            stderr=subprocess.STDOUT,
            creationflags=flags,
            preexec_fn=reaper.preexec(),
        )
        handle.close()
        reaper.adopt(self.process)
        self.started_at = time.time()

    def poll(self, reaper: ChildReaper, now: float) -> None:
        if self.process is None:
            if now >= self.next_start:
                self.start(reaper)
            return
        code = self.process.poll()
        if code is None:
            if now - self.started_at > STABLE_SECONDS:
                self.backoff = 1.0
            return
        self.last_exit = code
        self.process = None
        self.restarts += 1
        self.next_start = now + self.backoff
        with self.log_path.open("ab") as handle:
            handle.write(f"--- {self.name} exited with {code}; restarting in {self.backoff:.0f}s\n".encode())
        self.backoff = min(self.backoff * 2, 60.0)

    def stop(self) -> None:
        if self.process is None or self.process.poll() is not None:
            return
        if WINDOWS:
            self.process.terminate()
        else:
            try:
                os.killpg(self.process.pid, signal.SIGTERM)
            except ProcessLookupError:
                return

    def wait(self, deadline: float) -> None:
        if self.process is None:
            return
        try:
            self.process.wait(timeout=max(0.1, deadline - time.time()))
        except subprocess.TimeoutExpired:
            if WINDOWS:
                self.process.kill()
            else:
                os.killpg(self.process.pid, signal.SIGKILL)

    def status(self, now: float) -> dict:
        running = self.process is not None and self.process.poll() is None
        return {
            "name": self.name,
            "port": self.spec["port"],
            "running": running,
            "pid": self.process.pid if running else None,
            "uptime_seconds": round(now - self.started_at) if running else 0,
            "restarts": self.restarts,
            "last_exit": self.last_exit,
            "log": str(self.log_path),
        }


def supervise(root: Path) -> int:
    runtime = json.loads((root / "runtime.json").read_text())
    (root / "logs").mkdir(parents=True, exist_ok=True)
    lock = InstanceLock(root / "supervisor.lock")
    if not lock.acquire():
        print("The worker is already running.", flush=True)
        return 0
    stop_file = root / "supervisor.stop"
    stop_file.unlink(missing_ok=True)
    status_file = root / "supervisor.json"

    base_env = dict(os.environ)
    base_env.update(read_env(Path(runtime["env_file"])))
    base_env["CLOUD_VOICE_DATA_ROOT"] = runtime["data_root"]
    base_env["CLOUD_VOICE_SEED_URL"] = "http://127.0.0.1:8790"
    base_env["CLOUD_VOICE_RVC_URL"] = "http://127.0.0.1:8792"
    base_env["CLOUD_VOICE_TTS_URL"] = "http://127.0.0.1:8793"
    base_env["CLOUD_VOICE_OPENVOICE_URL"] = "http://127.0.0.1:8794"
    base_env["CLOUD_VOICE_SUPERVISOR_STATUS"] = str(status_file)
    base_env["PATH"] = runtime["bin"] + os.pathsep + base_env.get("PATH", "")
    Path(runtime["data_root"]).mkdir(parents=True, exist_ok=True)

    reaper = ChildReaper()
    engines = [Engine(spec, root, base_env) for spec in runtime["engines"]]
    stopping = False

    def request_stop(*_: object) -> None:
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGTERM, request_stop)
    signal.signal(signal.SIGINT, request_stop)
    if WINDOWS and hasattr(signal, "SIGBREAK"):
        signal.signal(signal.SIGBREAK, request_stop)

    print(f"Supervisor {os.getpid()} watching {len(engines)} engines under {root}", flush=True)
    last_status = 0.0
    while not stopping:
        now = time.time()
        for engine in engines:
            engine.poll(reaper, now)
        if now - last_status >= 2:
            state = {
                "pid": os.getpid(),
                "updated": now,
                "root": str(root),
                "cuda": runtime.get("cuda"),
                "engines": [engine.status(now) for engine in engines],
            }
            temporary = status_file.with_suffix(".tmp")
            temporary.write_text(json.dumps(state, indent=2))
            os.replace(temporary, status_file)
            last_status = now
        if stop_file.exists():
            stopping = True
            break
        time.sleep(0.5)

    print("Stopping engines...", flush=True)
    for engine in engines:
        engine.stop()
    deadline = time.time() + 15
    for engine in engines:
        engine.wait(deadline)
    stop_file.unlink(missing_ok=True)
    status_file.unlink(missing_ok=True)
    return 0


def request_stop(root: Path, timeout: float = 30) -> int:
    lock = InstanceLock(root / "supervisor.lock")
    if lock.acquire():
        print("The worker is not running.")
        return 0
    (root / "supervisor.stop").write_text("stop")
    deadline = time.time() + timeout
    while time.time() < deadline:
        if not (root / "supervisor.stop").exists():
            print("Stopped.")
            return 0
        time.sleep(0.5)
    print("The worker did not stop in time.", file=sys.stderr)
    return 1


def main() -> int:
    parser = argparse.ArgumentParser(description="Cloud Voice native worker supervisor")
    parser.add_argument("--root", required=True)
    parser.add_argument("--stop", action="store_true")
    parser.add_argument("--status", action="store_true")
    args = parser.parse_args()
    root = Path(args.root).expanduser().resolve()
    if args.stop:
        return request_stop(root)
    if args.status:
        path = root / "supervisor.json"
        print(path.read_text() if path.is_file() else json.dumps({"running": False}))
        return 0
    return supervise(root)


if __name__ == "__main__":
    sys.exit(main())
