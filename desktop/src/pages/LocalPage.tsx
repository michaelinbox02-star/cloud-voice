import { useCallback, useEffect, useRef, useState } from "react";
import type { LocalInstallStatus, LocalProbe, SystemInfo } from "../api";
import { localConnect, localInstallCancel, localInstallStart, localInstallStatus, localProbe } from "../api";

type Props = {
  repository: string;
  online: boolean;
  onConnected: (info: SystemInfo) => void;
};

type Status = { tone: "neutral" | "good" | "bad"; message: string };

function Check({ ok, label, note }: { ok: boolean; label: string; note?: string }) {
  return (
    <div className="stat">
      <span className="stat-label">{label}</span>
      <span className="stat-value">{ok ? "Ready" : "Missing"}</span>
      {note && <span className="stat-note">{note}</span>}
    </div>
  );
}

export function LocalPage({ repository, online, onConnected }: Props) {
  const [probe, setProbe] = useState<LocalProbe | null>(null);
  const [install, setInstall] = useState<LocalInstallStatus | null>(null);
  const [busy, setBusy] = useState<"probe" | "install" | "connect" | null>(null);
  const [status, setStatus] = useState<Status>({
    tone: "neutral",
    message: "Run the worker on this PC's own NVIDIA GPU instead of renting one.",
  });
  const logRef = useRef<HTMLPreElement>(null);

  const check = useCallback(async () => {
    setBusy("probe");
    try {
      setProbe(await localProbe());
    } catch (error) {
      setStatus({ tone: "bad", message: String(error) });
    } finally {
      setBusy(null);
    }
  }, []);

  useEffect(() => {
    void check();
    void localInstallStatus().then(setInstall);
  }, [check]);

  // Tail the installer while it runs; it can take half an hour on first install.
  useEffect(() => {
    if (!install?.running) return;
    const timer = window.setInterval(async () => {
      const next = await localInstallStatus();
      setInstall(next);
      if (next && !next.running) {
        setStatus(
          next.exitCode === 0
            ? { tone: "good", message: "Local worker installed. Connect to start using it." }
            : { tone: "bad", message: `The installer stopped with exit code ${next.exitCode ?? "unknown"}. Read the log below.` },
        );
        void check();
      }
    }, 2000);
    return () => window.clearInterval(timer);
  }, [install?.running, check]);

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [install?.log]);

  const startInstall = async () => {
    const confirmed = window.confirm(
      "Install the worker in WSL2 on this PC?\n\nThis adds Ubuntu 24.04 to WSL if needed, enables systemd in it, and installs Docker, the NVIDIA container toolkit and the engine containers inside it. It downloads tens of gigabytes and uses about 60 GB of disk.",
    );
    if (!confirmed) return;
    setBusy("install");
    try {
      await localInstallStart(repository);
      setInstall(await localInstallStatus());
      setStatus({ tone: "neutral", message: "Installing. You can switch pages; the installer keeps running." });
    } catch (error) {
      setStatus({ tone: "bad", message: String(error) });
    } finally {
      setBusy(null);
    }
  };

  const cancel = async () => {
    await localInstallCancel();
    setInstall(await localInstallStatus());
  };

  const connect = async () => {
    setBusy("connect");
    setStatus({ tone: "neutral", message: "Starting WSL and waiting for the engines…" });
    try {
      const info = await localConnect();
      onConnected(info);
      setStatus({ tone: "good", message: `Connected to the local worker on ${info.gpus[0]?.name ?? "this GPU"}.` });
    } catch (error) {
      setStatus({ tone: "bad", message: String(error) });
    } finally {
      setBusy(null);
    }
  };

  const ready = Boolean(probe?.windowsGpu && probe.wslInstalled && !probe.dockerDesktop);

  return (
    <div className="page">
      <div className="eyebrow">LOCAL COMPUTE</div>
      <h1>Run locally</h1>
      <p className="lede">
        The same engines, installed in WSL2 on this computer. Nothing is rented and audio never leaves the machine.
        Realtime conversion wants a recent NVIDIA card with at least 8 GB of VRAM; RVC training wants 12 GB or more.
      </p>

      <section className="panel">
        <div className="panel-head">
          <span className="step">01</span>
          <div>
            <h2>Requirements</h2>
            <p>Windows 10 22H2 or Windows 11, a current NVIDIA Windows driver, and WSL2. No Linux GPU driver is installed: WSL uses the Windows one.</p>
          </div>
          <button className="secondary" disabled={busy !== null} onClick={() => void check()}>
            {busy === "probe" ? "Checking…" : "Check again"}
          </button>
        </div>
        {probe && (
          <div className="stat-grid">
            <Check ok={Boolean(probe.windowsGpu)} label="NVIDIA GPU" note={probe.windowsGpu ?? "not detected"} />
            <Check ok={probe.wslInstalled} label="WSL2" />
            <Check ok={probe.distroInstalled} label="Ubuntu 24.04" note={probe.distroInstalled ? undefined : "added by the installer"} />
            <Check ok={probe.gpuInWsl} label="GPU in WSL" />
            <Check ok={probe.docker} label="Docker in WSL" note={probe.docker ? undefined : "added by the installer"} />
            <Check ok={probe.workerInstalled} label="Worker" note={probe.workerListening ? "listening on 127.0.0.1:8765" : undefined} />
          </div>
        )}
        {probe && probe.notes.length > 0 && (
          <ul className="checklist">
            {probe.notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        )}
      </section>

      <section className="panel">
        <div className="panel-head">
          <span className="step">02</span>
          <div>
            <h2>Install</h2>
            <p>
              Uses the repository from the Server page ({repository || "not set"}) and the same pinned worker revision as a rented
              server.
            </p>
          </div>
        </div>
        <div className="actions">
          {install?.running ? (
            <button className="secondary" onClick={cancel}>
              Stop installer
            </button>
          ) : (
            <button className="primary" disabled={busy !== null || !ready || !repository} onClick={startInstall}>
              {probe?.workerInstalled ? "Reinstall or update" : "Install local worker"}
            </button>
          )}
        </div>
        {install && (
          <pre className="log" ref={logRef} style={{ maxHeight: 320, overflow: "auto", whiteSpace: "pre-wrap" }}>
            {install.log || "Starting…"}
          </pre>
        )}
      </section>

      <section className="panel">
        <div className="panel-head">
          <span className="step">03</span>
          <div>
            <h2>Connect</h2>
            <p>Connects over this PC's loopback, with no SSH. The app keeps WSL awake while it is connected.</p>
          </div>
          {online && <span className="pill good">Connected</span>}
        </div>
        <div className="actions">
          <button className="primary" disabled={busy !== null || !probe?.workerInstalled || Boolean(install?.running)} onClick={connect}>
            {busy === "connect" ? "Connecting…" : "Connect to local worker"}
          </button>
        </div>
      </section>

      <div className={`result ${status.tone}`}>
        <span className="result-indicator" />
        <span>{status.message}</span>
      </div>
    </div>
  );
}
