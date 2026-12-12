"""Install the Cloud Voice worker without Docker.

Every engine gets its own Python environment under one root folder, together
with its models, caches, logs and the shared data directory. Pointing the root
at another drive therefore moves everything heavy with it.

This runs in three places:
  * a Vast.ai (or any) container, where Docker cannot run inside Docker;
  * a Linux GPU server without Docker;
  * a Windows PC with an NVIDIA GPU, with no WSL and no Docker.

It is started by scripts/native-install.sh or scripts/native-install.ps1, which
fetch uv first. uv supplies the Python interpreters, so nothing has to be
installed system-wide. Running it again resumes: finished steps are skipped.
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import platform
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
import zipfile
from pathlib import Path

WINDOWS = os.name == "nt"
REPO_DIR = Path(__file__).resolve().parents[2]
WORKER_DIR = REPO_DIR / "worker"

PORTS = {"api": 8765, "seed": 8790, "realtime": 8791, "rvc": 8792, "tts": 8793, "openvoice": 8794}
ENGINE_ORDER = ["api", "tts", "seed", "realtime", "rvc", "openvoice"]
# Engines whose failure to install is reported but does not fail the install:
# the rest of the worker is fully usable without them.
OPTIONAL = {"openvoice"}

# Upstream sources, pinned to the revisions the Docker images use.
UPSTREAM = {
    "seed": ("Plachtaa", "seed-vc", "51383efd921027683c89e5348211d93ff12ac2a8"),
    "realtime": ("jiaheguo521", "seed-vc-realtime", "58d0ca372cc76f60a798d9f84611f053f9029f3a"),
    "rvc": ("RVC-Project", "Retrieval-based-Voice-Conversion-WebUI", "81eed5e8f68b6bed1789f682fe78cdd324495afc"),
    "openvoice": ("myshell-ai", "OpenVoice", "74a1d147b17a8c3092dd5430504bd83ef6c7eb23"),
}
# Further upstream trees unpacked inside an engine's folder.
EXTRA_SOURCES = {
    "openvoice": [("myshell-ai", "MeloTTS", "209145371cff8fc3bd60d7be902ea69cbdb7965a", "MeloTTS")],
}
# Folders inside an upstream tree that hold downloaded models or training runs.
# They survive a source upgrade.
PRESERVED = ("checkpoints", "assets", "logs", ".hf", "pretrained_models")

PYTHON = {"api": "3.12", "tts": "3.11", "seed": "3.11", "realtime": "3.11", "rvc": "3.12", "openvoice": "3.10"}


def log(message: str) -> None:
    print(message, flush=True)


def step(title: str) -> None:
    log(f"\n==> {title}")


def fail(message: str) -> None:
    print(f"\nERROR: {message}", file=sys.stderr, flush=True)
    raise SystemExit(1)


def run(command: list[str], *, env: dict | None = None, cwd: Path | None = None, check: bool = True) -> int:
    log("$ " + " ".join(str(part) for part in command))
    result = subprocess.run([str(part) for part in command], env=env, cwd=cwd)
    if check and result.returncode != 0:
        fail(f"Command failed with exit code {result.returncode}: {command[0]} {' '.join(map(str, command[1:3]))}")
    return result.returncode


# --------------------------------------------------------------------------- GPU


def nvidia_smi() -> str | None:
    found = shutil.which("nvidia-smi")
    if found:
        return found
    for candidate in (r"C:\Windows\System32\nvidia-smi.exe", "/usr/lib/wsl/lib/nvidia-smi", "/usr/bin/nvidia-smi"):
        if Path(candidate).is_file():
            return candidate
    return None


def version_tuple(text: str) -> tuple[int, ...]:
    return tuple(int(part) for part in re.findall(r"\d+", text))


def detect_cuda(requested: str) -> dict:
    """Pick the PyTorch CUDA build the same way scripts/bootstrap.sh does."""
    if requested == "cpu":
        return {"variant": "cpu", "driver": "none", "capability": "none", "gpus": []}
    smi = nvidia_smi()
    if not smi:
        fail("No NVIDIA driver found (nvidia-smi is missing). An NVIDIA GPU with a current driver is required.")
    query = subprocess.run(
        [smi, "--query-gpu=name,driver_version,compute_cap,memory.total", "--format=csv,noheader,nounits"],
        capture_output=True, text=True, check=False,
    )
    if query.returncode != 0 or not query.stdout.strip():
        fail("nvidia-smi could not list a GPU: " + (query.stderr or query.stdout).strip()[:300])
    gpus = []
    for line in query.stdout.strip().splitlines():
        name, driver, capability, memory = (value.strip() for value in line.split(","))
        gpus.append({"name": name, "driver": driver, "capability": capability, "memory_mib": memory})
    variants = set()
    for gpu in gpus:
        if not re.fullmatch(r"\d+\.\d+", gpu["capability"]):
            fail(f"Could not read the compute capability of {gpu['name']} ('{gpu['capability']}'). Update the NVIDIA driver.")
        major, minor = (int(part) for part in gpu["capability"].split("."))
        if major < 7:
            fail(f"{gpu['name']} (sm_{major}{minor}) is too old; compute capability 7.0 or newer is required.")
        variants.add("cu128" if (major, minor) > (9, 0) else "cu121")
    if len(variants) > 1:
        fail("This machine mixes GPU generations that need different PyTorch builds; use GPUs of one generation.")
    variant = requested if requested in ("cu121", "cu128") else variants.pop()
    driver = gpus[0]["driver"]
    minimum = "570.26" if variant == "cu128" else "530.30.02"
    if WINDOWS:
        minimum = "570.65" if variant == "cu128" else "531.14"
    if version_tuple(driver) < version_tuple(minimum):
        fail(f"NVIDIA driver {driver} is too old for {variant}; install driver {minimum} or newer.")
    capability = ",".join(sorted({gpu["capability"] for gpu in gpus}))
    log(f"GPU: {', '.join(gpu['name'] for gpu in gpus)}; driver {driver}; compute {capability}; PyTorch build {variant}")
    return {"variant": variant, "driver": driver, "capability": capability, "gpus": gpus}


def torch_spec(engine: str, variant: str) -> tuple[list[str], str] | None:
    """Return the torch requirement and the index it must come from."""
    if engine == "api":
        return None
    if engine == "tts" or variant == "cpu":
        version = "2.7.1" if PYTHON[engine] == "3.12" else "2.4.0"
        return [f"torch=={version}", f"torchaudio=={version}"], "https://download.pytorch.org/whl/cpu"
    if engine == "rvc":
        rvc_variant = "cu128" if variant == "cu128" else "cu118"
        return ["torch==2.7.1", "torchaudio==2.7.1"], f"https://download.pytorch.org/whl/{rvc_variant}"
    if variant == "cu128":
        return ["torch==2.7.1", "torchaudio==2.7.1"], "https://download.pytorch.org/whl/cu128"
    return ["torch==2.4.0", "torchaudio==2.4.0"], "https://download.pytorch.org/whl/cu121"


# ----------------------------------------------------------------------- sources


def download(url: str, destination: Path, attempts: int = 4) -> None:
    destination.parent.mkdir(parents=True, exist_ok=True)
    partial = destination.with_suffix(destination.suffix + ".part")
    for attempt in range(1, attempts + 1):
        try:
            request = urllib.request.Request(url, headers={"User-Agent": "cloud-voice-installer"})
            with urllib.request.urlopen(request, timeout=60) as response, partial.open("wb") as handle:
                shutil.copyfileobj(response, handle, 1024 * 1024)
            partial.replace(destination)
            return
        except OSError as error:
            log(f"Download failed ({error}); attempt {attempt} of {attempts}")
            time.sleep(3 * attempt)
    fail(f"Could not download {url}")


def install_source(root: Path, engine: str) -> Path:
    """Unpack the pinned upstream tree for an engine, keeping downloaded models."""
    target = root / "engines" / engine
    if engine not in UPSTREAM:
        target.mkdir(parents=True, exist_ok=True)
        return target
    owner, name, revision = UPSTREAM[engine]
    marker = target / ".cloud-voice-source"
    if marker.is_file() and marker.read_text().strip() == revision:
        log(f"{engine}: upstream {name}@{revision[:8]} already unpacked")
        install_extra_sources(root, engine, target)
        return target
    archive = root / "cache" / "sources" / f"{name}-{revision}.zip"
    if not archive.is_file():
        log(f"{engine}: downloading {owner}/{name}@{revision[:8]}")
        download(f"https://codeload.github.com/{owner}/{name}/zip/{revision}", archive)
    staging = Path(tempfile.mkdtemp(prefix=f"{engine}-", dir=root / "engines"))
    unpacked = extract(archive, staging)
    if target.exists():
        for keep in PRESERVED:
            if (target / keep).exists():
                if (unpacked / keep).exists():
                    shutil.rmtree(unpacked / keep)
                shutil.move(str(target / keep), str(unpacked / keep))
        shutil.rmtree(target)
    shutil.move(str(unpacked), str(target))
    shutil.rmtree(staging, ignore_errors=True)
    if engine == "realtime":
        run([sys.executable, WORKER_DIR / "realtime" / "patch_upstream.py", target])
    (target / ".cloud-voice-source").write_text(revision)
    install_extra_sources(root, engine, target)
    return target


def extract(archive: Path, staging: Path) -> Path:
    """Unpack a codeload archive and return its single top folder."""
    with zipfile.ZipFile(archive) as bundle:
        for member in bundle.namelist():
            # Reject any entry that would land outside the staging folder.
            resolved = (staging / member).resolve()
            if not resolved.is_relative_to(staging.resolve()):
                fail(f"Unsafe path in {archive.name}: {member}")
        bundle.extractall(staging)
    return next(path for path in staging.iterdir() if path.is_dir())


def install_extra_sources(root: Path, engine: str, target: Path) -> None:
    for owner, name, revision, folder in EXTRA_SOURCES.get(engine, []):
        destination = target / folder
        marker = destination / ".cloud-voice-source"
        if marker.is_file() and marker.read_text().strip() == revision:
            continue
        archive = root / "cache" / "sources" / f"{name}-{revision}.zip"
        if not archive.is_file():
            log(f"{engine}: downloading {owner}/{name}@{revision[:8]}")
            download(f"https://codeload.github.com/{owner}/{name}/zip/{revision}", archive)
        staging = Path(tempfile.mkdtemp(prefix=f"{engine}-{folder}-", dir=root / "engines"))
        unpacked = extract(archive, staging)
        if destination.exists():
            shutil.rmtree(destination)
        shutil.move(str(unpacked), str(destination))
        shutil.rmtree(staging, ignore_errors=True)
        marker.write_text(revision)


SERVICE_MANIFEST = ".cloud-voice-service-files"
# Shipped before the manifest existed and since renamed: filelock.py shadowed
# the filelock package and crashed the realtime engine.
RETIRED_SERVICE_FILES = {"realtime": {"filelock.py"}}


def copy_service_files(engine: str, target: Path) -> None:
    """Copy this repository's service code over the upstream tree."""
    if engine == "api":
        destination = target / "app"
        if destination.exists():
            shutil.rmtree(destination)
        shutil.copytree(WORKER_DIR / "api" / "app", destination, ignore=shutil.ignore_patterns("__pycache__"))
        return
    source = WORKER_DIR / engine
    copied = []
    for path in source.glob("*.py"):
        if path.name in ("patch_upstream.py",) or path.name.endswith("_test.py"):
            continue
        shutil.copy2(path, target / path.name)
        copied.append(path.name)
    # Service files share the folder with upstream code, so the folder cannot
    # be replaced wholesale. Remove files an earlier version copied that this
    # one no longer ships; a stale module can shadow a real package.
    manifest = target / SERVICE_MANIFEST
    previous = set(manifest.read_text(encoding="utf-8").split()) if manifest.is_file() else set()
    for name in (previous | RETIRED_SERVICE_FILES.get(engine, set())) - set(copied):
        (target / name).unlink(missing_ok=True)
    manifest.write_text("\n".join(sorted(copied)) + "\n", encoding="utf-8")


# --------------------------------------------------------------------- packages


def uv_env(root: Path) -> dict:
    # Images such as Vast's base image preset uv's variables (UV_NO_CACHE,
    # UV_PYTHON_BIN_DIR, ...). Drop them all so every file uv writes stays
    # inside the install folder and the download cache works.
    env = {name: value for name, value in os.environ.items() if not name.startswith("UV_")}
    env.update(
        {
            "UV_CACHE_DIR": str(root / "cache" / "uv"),
            "UV_PYTHON_INSTALL_DIR": str(root / "python"),
            "UV_PYTHON_PREFERENCE": "only-managed",
            "UV_HTTP_TIMEOUT": "300",
            "UV_NO_PROGRESS": "1",
            # No interpreter links in ~/.local/bin or elsewhere on PATH.
            "UV_PYTHON_INSTALL_BIN": "0",
        }
    )
    return env


def venv_python(root: Path, engine: str) -> Path:
    base = root / "envs" / engine
    return base / "Scripts" / "python.exe" if WINDOWS else base / "bin" / "python"


def concrete_python(root: Path, version: str) -> Path | None:
    """The newest installed "cpython-3.12.16-..." folder (never a version link)."""
    pattern = re.compile(rf"^cpython-{re.escape(version)}\.(\d+)-")
    candidates = []
    if (root / "python").is_dir():
        for folder in (root / "python").iterdir():
            match = pattern.match(folder.name)
            if match and folder.is_dir() and not folder.is_symlink() and not folder.is_junction():
                candidates.append((int(match.group(1)), folder))
    return max(candidates)[1] if candidates else None


def managed_python(root: Path, uv: Path, version: str) -> Path:
    run([uv, "python", "install", version], env=uv_env(root))
    folder = concrete_python(root, version)
    if folder is None:
        fail(f"uv did not install Python {version} under {root / 'python'}")
    return folder / "python.exe" if WINDOWS else folder / "bin" / f"python{version}"


def pin_environment(root: Path, engine: str) -> None:
    """Point a venv at the concrete interpreter folder.

    uv keeps "cpython-3.12-..." links that follow patch upgrades. They can
    disappear (seen on Windows), taking any venv built on one down with them,
    so venvs always refer to the folder that actually holds the interpreter.
    """
    version = PYTHON[engine]
    folder = concrete_python(root, version)
    env_dir = root / "envs" / engine
    config = env_dir / "pyvenv.cfg"
    if folder is None or not config.is_file():
        return
    home = folder if WINDOWS else folder / "bin"
    lines = [f"home = {home}" if line.startswith("home =") else line for line in config.read_text().splitlines()]
    config.write_text("\n".join(lines) + "\n")
    if not WINDOWS:
        for name in ("python", "python3", f"python{version}"):
            link = env_dir / "bin" / name
            if link.is_symlink():
                link.unlink()
                link.symlink_to(folder / "bin" / f"python{version}")


def environment_works(python: Path) -> bool:
    if not python.is_file():
        return False
    try:
        return subprocess.run([python, "-c", "import sys"], capture_output=True, timeout=60).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def requirement_files(engine: str, variant: str) -> list[Path]:
    folder = WORKER_DIR / engine
    files = [folder / "requirements.txt"]
    if engine == "rvc":
        files.append(folder / ("requirements-cu128.txt" if variant == "cu128" else "requirements-cu118.txt"))
    return files


def install_packages(root: Path, uv: Path, engine: str, variant: str) -> None:
    python = venv_python(root, engine)
    spec = torch_spec(engine, variant)
    files = requirement_files(engine, variant)
    fingerprint = hashlib.sha256(
        json.dumps(
            {"python": PYTHON[engine], "torch": spec, "files": [path.read_text() for path in files], "os": os.name}
        ).encode()
    ).hexdigest()
    marker = root / "envs" / engine / ".cloud-voice-packages"
    config = root / "envs" / engine / "pyvenv.cfg"
    # Environments made by earlier installers with `uv venv` carry uv's launcher,
    # which breaks when uv's version link goes away: rebuild those once.
    built_by_uv = config.is_file() and any(line.startswith("uv =") for line in config.read_text().splitlines())
    pin_environment(root, engine)
    if python.is_file() and (built_by_uv or not environment_works(python)):
        log(f"{engine}: rebuilding its Python environment")
        shutil.rmtree(root / "envs" / engine)
    if python.is_file() and marker.is_file() and marker.read_text().strip() == fingerprint:
        log(f"{engine}: packages already installed")
        return
    env = uv_env(root)
    if not python.is_file():
        # The standard venv module, run from the concrete interpreter: uv's own
        # Windows launcher hard-codes the interpreter path (a version link),
        # while CPython's launcher reads pyvenv.cfg, which stays correct.
        interpreter = managed_python(root, uv, PYTHON[engine])
        run([interpreter, "-m", "venv", root / "envs" / engine], env=env)
        pin_environment(root, engine)
        # What `uv venv --seed` used to provide. Some engines (librosa 0.9)
        # still import pkg_resources, which setuptools 81 removed.
        run([uv, "pip", "install", "--python", python, "setuptools<81", "wheel"], env=env)
    if spec:
        packages, index = spec
        run([uv, "pip", "install", "--python", python, *packages, "--index-url", index], env=env)
    # Pin torch while resolving the rest, so no dependency can swap the CUDA
    # build for a CPU one from PyPI.
    constraints = root / "envs" / engine / "constraints.txt"
    constraints.write_text("\n".join(spec[0]) + "\n" if spec else "")
    pin = ["--constraint", constraints] if spec else []
    command = [uv, "pip", "install", "--python", python, *pin]
    for path in files:
        command += ["-r", path]
    if run(command, env=env, check=not (WINDOWS and engine == "rvc")) != 0:
        # The CUDA 11 runtime wheels only feed onnxruntime's GPU provider. On
        # Windows some have no wheel; RVC's PyTorch path does not need them.
        log("rvc: retrying without the CUDA 11 runtime wheels (Windows)")
        trimmed = root / "envs" / engine / "requirements-windows.txt"
        trimmed.write_text(
            "".join(
                line + "\n"
                for path in files
                for line in path.read_text().splitlines()
                if not line.strip().startswith("nvidia-")
            )
        )
        run([uv, "pip", "install", "--python", python, *pin, "-r", trimmed], env=env)
    if engine == "api":
        # The supervisor runs on the API's interpreter; imageio-ffmpeg supplies a
        # static ffmpeg wherever the system has none.
        run([uv, "pip", "install", "--python", python, "imageio-ffmpeg==0.6.0"], env=env)
    if spec and variant != "cpu" and engine != "tts":
        check = subprocess.run(
            [python, "-c", "import torch; print(torch.__version__, torch.version.cuda, torch.cuda.is_available())"],
            capture_output=True, text=True, check=False,
        )
        log(f"{engine}: torch {check.stdout.strip() or check.stderr.strip()[-300:]}")
        if check.returncode != 0 or " None " in f" {check.stdout} ":
            fail(f"{engine}: PyTorch was installed without CUDA support")
    marker.write_text(fingerprint)


def ensure_ffmpeg(root: Path) -> None:
    bin_dir = root / "bin"
    bin_dir.mkdir(parents=True, exist_ok=True)
    target = bin_dir / ("ffmpeg.exe" if WINDOWS else "ffmpeg")
    if target.is_file() or shutil.which("ffmpeg"):
        log("ffmpeg: available")
        return
    python = venv_python(root, "api")
    result = subprocess.run(
        [python, "-c", "import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())"],
        capture_output=True, text=True, check=False,
    )
    if result.returncode != 0:
        fail("Could not locate the bundled ffmpeg: " + result.stderr.strip()[-300:])
    shutil.copy2(result.stdout.strip(), target)
    if not WINDOWS:
        target.chmod(0o755)
    log(f"ffmpeg: installed {target}")


def linux_system_packages() -> None:
    """Best effort: shared libraries a few wheels expect from the system."""
    if WINDOWS or not shutil.which("apt-get"):
        return
    wanted = ["libportaudio2", "libsndfile1", "espeak-ng", "libgomp1"]
    missing = [name for name in wanted if subprocess.run(["dpkg", "-s", name], capture_output=True).returncode != 0]
    if not missing:
        return
    prefix = [] if os.geteuid() == 0 else (["sudo", "-n"] if shutil.which("sudo") else None)
    if prefix is None:
        log(f"Note: cannot install {', '.join(missing)} without root; continuing.")
        return
    env = {**os.environ, "DEBIAN_FRONTEND": "noninteractive"}
    if run([*prefix, "apt-get", "update", "-qq"], env=env, check=False) == 0:
        run([*prefix, "apt-get", "install", "-y", "-qq", "--no-install-recommends", *missing], env=env, check=False)


# ------------------------------------------------------------------- configuration


def read_env(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    if path.is_file():
        for line in path.read_text().splitlines():
            if "=" in line and not line.lstrip().startswith("#"):
                key, value = line.split("=", 1)
                values[key.strip()] = value.strip()
    return values


def write_env(path: Path, values: dict[str, str]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(f"{key}={value}\n" for key, value in values.items()))
    if not WINDOWS:
        path.chmod(0o600)


def engine_definition(root: Path, engine: str, cuda: dict) -> dict:
    home = root / "engines" / engine
    models = root / "models"
    env = {
        "CLOUD_VOICE_ENGINE_HOME": str(home),
        "PYTHONUNBUFFERED": "1",
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTHONUTF8": "1",
        "HF_HUB_DISABLE_TELEMETRY": "1",
        "TORCH_HOME": str(models / "torch"),
        "MODELSCOPE_CACHE": str(models / "modelscope"),
        "XDG_CACHE_HOME": str(models / "cache"),
    }
    if engine in ("seed", "realtime"):
        env["HF_HOME"] = str(home / "checkpoints" / "hf")
    elif engine == "rvc":
        env["HF_HOME"] = str(home / ".hf")
        env["OPENBLAS_NUM_THREADS"] = "1"
    elif engine == "openvoice":
        env["HF_HOME"] = str(models / "openvoice")
        # g2p_en fetches its NLTK data on first use; keep it with the models.
        env["NLTK_DATA"] = str(models / "nltk")
    else:
        env["HF_HOME"] = str(models / engine)
    module = "app.main:app" if engine == "api" else "service:app"
    return {
        "name": engine,
        "python": str(venv_python(root, engine)),
        "cwd": str(home),
        "args": ["-m", "uvicorn", module, "--host", "127.0.0.1", "--port", str(PORTS[engine])],
        "port": PORTS[engine],
        "env": env,
    }


def write_runtime(root: Path, env_file: Path, engines: list[str], cuda: dict) -> None:
    runtime = {
        "version": 1,
        "root": str(root),
        "env_file": str(env_file),
        "data_root": str(root / "data"),
        "bin": str(root / "bin"),
        "cuda": cuda["variant"],
        "engines": [engine_definition(root, engine, cuda) for engine in engines],
    }
    (root / "runtime.json").write_text(json.dumps(runtime, indent=2))
    shutil.copy2(Path(__file__).with_name("supervisor.py"), root / "bin" / "supervisor.py")
    api_python = venv_python(root, "api")
    if WINDOWS:
        (root / "start.cmd").write_text(
            f'@echo off\r\n"{api_python}" "{root / "bin" / "supervisor.py"}" --root "{root}" %*\r\n'
        )
    else:
        script = root / "start.sh"
        script.write_text(
            "#!/usr/bin/env bash\n"
            f"# Starts the Cloud Voice worker in the background; safe to run twice.\n"
            f'nohup "{api_python}" "{root / "bin" / "supervisor.py"}" --root "{root}" "$@" '
            f'>> "{root / "logs" / "supervisor.out"}" 2>&1 < /dev/null &\n'
        )
        script.chmod(0o755)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--root", required=True, help="Folder that holds engines, models and data")
    parser.add_argument("--env-file", help="Where the access tokens live (default: <root>/worker.env)")
    parser.add_argument("--engines", default=",".join(ENGINE_ORDER), help="Comma-separated subset to install")
    parser.add_argument("--cuda", default="auto", choices=["auto", "cu121", "cu128", "cpu"])
    parser.add_argument("--uv", required=True, help="Path to the uv executable")
    args = parser.parse_args()

    root = Path(args.root).expanduser().resolve()
    uv = Path(args.uv).resolve()
    env_file = Path(args.env_file).expanduser().resolve() if args.env_file else root / "worker.env"
    engines = [name.strip() for name in args.engines.split(",") if name.strip()]
    unknown = [name for name in engines if name not in PORTS]
    if unknown:
        fail(f"Unknown engine(s): {', '.join(unknown)}")
    if "api" not in engines:
        engines.insert(0, "api")
    engines = [name for name in ENGINE_ORDER if name in engines]
    if args.cuda == "cpu" and any(name in engines for name in ("seed", "realtime", "rvc")):
        fail("Seed-VC, realtime and RVC need an NVIDIA GPU; --cuda cpu supports api, tts and openvoice.")

    for folder in ("bin", "cache", "engines", "envs", "logs", "models", "data", "python"):
        (root / folder).mkdir(parents=True, exist_ok=True)
    free_gib = shutil.disk_usage(root).free / 1024**3
    log(f"Install folder: {root} ({free_gib:.0f} GiB free)")
    log(f"System: {platform.system()} {platform.release()} {platform.machine()}; engines: {', '.join(engines)}")
    # Only engines that are not installed yet need room; an update reuses space.
    fresh = [name for name in engines if not (root / "envs" / name / ".cloud-voice-packages").is_file()]
    sizes = {"api": 1, "tts": 3, "seed": 9, "realtime": 9, "rvc": 9, "openvoice": 5}
    needed = 2 + sum(sizes[name] for name in fresh)
    if free_gib < needed:
        fail(f"Not enough free space: about {needed} GiB is needed, {free_gib:.0f} GiB is free.")

    total = len(engines) + 3
    step(f"[1/{total}] Checking the GPU")
    cuda = detect_cuda(args.cuda)
    linux_system_packages()

    skipped: list[str] = []
    for index, engine in enumerate(engines, start=2):
        step(f"[{index}/{total}] Installing {engine} (Python {PYTHON[engine]})")
        try:
            home = install_source(root, engine)
            copy_service_files(engine, home)
            install_packages(root, uv, engine, cuda["variant"])
        except SystemExit:
            if engine not in OPTIONAL:
                raise
            log(f"Note: the optional {engine} engine could not be installed; everything else continues without it.")
            skipped.append(engine)
    engines = [engine for engine in engines if engine not in skipped]

    step(f"[{total - 1}/{total}] Tools and access tokens")
    ensure_ffmpeg(root)
    values = read_env(env_file)
    for name in ("CLOUD_VOICE_API_TOKEN", "CLOUD_VOICE_ENGINE_TOKEN"):
        if not values.get(name):
            values[name] = secrets.token_hex(32)
    values.update(
        {
            "CLOUD_VOICE_RUNTIME": "native",
            "CLOUD_VOICE_CUDA_VARIANT": cuda["variant"],
            "CLOUD_VOICE_COMPUTE_CAPABILITY": cuda["capability"],
            "CLOUD_VOICE_DRIVER_VERSION": cuda["driver"],
        }
    )
    write_env(env_file, values)

    step(f"[{total}/{total}] Writing the service configuration")
    write_runtime(root, env_file, engines, cuda)
    log(f"\nInstalled. Start the worker with: {root / ('start.cmd' if WINDOWS else 'start.sh')}")


if __name__ == "__main__":
    main()
