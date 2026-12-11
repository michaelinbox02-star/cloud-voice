import { useEffect, useRef, useState } from "react";
import type { DeployStatus, ServerInput, SystemInfo } from "../api";
import { connectWorker, deployReattach, deployStart, deployStatus, disconnectWorker, forgetHostKey, probeServer } from "../api";

type Props = {
  server: ServerInput;
  setServer: (server: ServerInput) => void;
  online: boolean;
  system: SystemInfo | null;
  onConnected: (server: ServerInput) => void;
  onDisconnected: () => void;
};

type Status = { tone: "neutral" | "good" | "bad"; message: string };

export function ServerPage({ server, setServer, online, system, onConnected, onDisconnected }: Props) {
  const [busy, setBusy] = useState<"probe" | "deploy" | "connect" | null>(null);
  const [status, setStatus] = useState<Status>({
    tone: "neutral",
    message: "Enter your GPU server details, then test the connection.",
  });
  const [log, setLog] = useState("");
  const [probed, setProbed] = useState(false);
  const [deploy, setDeploy] = useState<DeployStatus | null>(null);
  const deployLog = useRef<HTMLPreElement>(null);

  // An install outlives this page: pick it up again when the page remounts.
  useEffect(() => {
    void deployStatus().then(setDeploy);
  }, []);

  useEffect(() => {
    if (!deploy?.running) return;
    const timer = window.setInterval(async () => {
      const next = await deployStatus();
      setDeploy(next);
      if (next && !next.running) {
        setStatus(
          next.succeeded
            ? {
                tone: "good",
                message: `Worker installed at revision ${next.release.slice(0, 8)} and its credential was saved to Windows Credential Manager. Connect to start.`,
              }
            : { tone: "bad", message: next.message ?? "The installation did not finish." },
        );
      }
    }, 2000);
    return () => window.clearInterval(timer);
  }, [deploy?.running]);

  useEffect(() => {
    if (deployLog.current) deployLog.current.scrollTop = deployLog.current.scrollHeight;
  }, [deploy?.log]);

  const install = async (reattach: boolean) => {
    setBusy("deploy");
    try {
      await (reattach ? deployReattach(server) : deployStart(server));
      setDeploy(await deployStatus());
      setStatus({
        tone: "neutral",
        message: reattach
          ? "Following the installation that is running on the server."
          : "Installing. The first run downloads and builds several gigabytes; this can take 30 minutes. The installer keeps running on the server even if this connection drops.",
      });
    } catch (error) {
      setStatus({ tone: "bad", message: String(error) });
    } finally {
      setBusy(null);
    }
  };

  const update = (key: keyof ServerInput, value: string) => {
    setServer({ ...server, [key]: key === "port" ? Number(value) : value });
  };

  const run = async (action: "probe" | "connect") => {
    setBusy(action);
    setLog("");
    setStatus({
      tone: "neutral",
      message:
        action === "probe"
          ? "Inspecting the server…"
          : "Opening an encrypted tunnel to the worker…",
    });
    try {
      if (action === "probe") {
        const result = await probeServer(server);
        setLog(result.log);
        setProbed(true);
        setStatus({ tone: "good", message: "Server prerequisites look good." });
      } else {
        const info = await connectWorker(server);
        onConnected(server);
        setStatus({
          tone: "good",
          message: `Connected. ${info.gpus.length} GPU available.`,
        });
      }
    } catch (error) {
      setStatus({ tone: "bad", message: String(error) });
    } finally {
      setBusy(null);
    }
  };

  const disconnect = async () => {
    setBusy("connect");
    try {
      await disconnectWorker();
      onDisconnected();
      setStatus({ tone: "neutral", message: "Disconnected from the worker." });
    } catch (error) {
      setStatus({ tone: "bad", message: String(error) });
    } finally {
      setBusy(null);
    }
  };

  // Rented machines recycle addresses, so a saved host key can belong to a
  // previous machine and make ssh refuse the new one.
  const forget = async () => {
    try {
      await forgetHostKey(server.host, server.port);
      setStatus({ tone: "neutral", message: `Forgot the saved host key for ${server.host}:${server.port}. The next connection trusts the machine there now.` });
    } catch (error) {
      setStatus({ tone: "bad", message: String(error) });
    }
  };

  const engineLabels: Record<string, string> = { "seed-vc": "Seed-VC", realtime: "Realtime", rvc: "RVC", tts: "Kokoro TTS" };

  return (
    <div className="page">
      <div className="eyebrow">REMOTE COMPUTE</div>
      <h1>GPU worker</h1>
      <p className="lede">
        All models run on your rented NVIDIA server. This computer only handles audio devices, transport and the
        interface.
      </p>

      <section className="panel">
        <div className="panel-head">
          <span className="step">01</span>
          <div>
            <h2>SSH connection</h2>
            <p>Ubuntu 24.04 with an NVIDIA driver and an account that has passwordless sudo.</p>
          </div>
          {online && <span className="pill good">Connected</span>}
        </div>
        <div className="grid two">
          <label>
            Host
            <input value={server.host} onChange={(event) => update("host", event.target.value)} placeholder="gpu.example.com" spellCheck={false} />
          </label>
          <label>
            Port
            <input type="number" min={1} max={65535} value={server.port} onChange={(event) => update("port", event.target.value)} />
          </label>
          <label>
            Username
            <input value={server.username} onChange={(event) => update("username", event.target.value)} placeholder="ubuntu" spellCheck={false} />
          </label>
          <label>
            Private key path
            <input value={server.keyPath} onChange={(event) => update("keyPath", event.target.value)} placeholder="C:\Users\you\.ssh\gpu-key" spellCheck={false} />
          </label>
        </div>
        <div className="actions">
          <button className="secondary" disabled={busy !== null} onClick={() => run("probe")}>
            {busy === "probe" ? "Testing…" : "Test server"}
          </button>
          <button className="secondary" disabled={busy !== null || !server.host} onClick={forget} title="Use after renting a new machine at an address this app has seen before">
            Forget host key
          </button>
          {online ? (
            <button className="secondary" disabled={busy !== null} onClick={disconnect}>
              Disconnect
            </button>
          ) : (
            <button className="primary" disabled={busy !== null} onClick={() => run("connect")}>
              {busy === "connect" ? "Connecting…" : "Connect"}
            </button>
          )}
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <span className="step">02</span>
          <div>
            <h2>Install worker</h2>
            <p>Clones a pinned revision, validates CUDA, starts the services and stores the API credential.</p>
          </div>
        </div>
        <label>
          GitHub repository
          <input value={server.repository} onChange={(event) => update("repository", event.target.value)} placeholder="https://github.com/owner/repository" spellCheck={false} />
        </label>
        <div className="actions">
          <button
            className="primary"
            disabled={busy !== null || !probed || Boolean(deploy?.running)}
            onClick={() => install(false)}
            title={probed ? undefined : "Test the server first"}
          >
            {deploy?.running ? "Installing…" : "Install on GPU"}
          </button>
          {!deploy?.running && (
            <button className="secondary" disabled={busy !== null || !server.host} onClick={() => install(true)} title="Follow an installation already running on this server">
              Reattach
            </button>
          )}
        </div>
        {deploy && (
          <pre className="log" ref={deployLog} style={{ maxHeight: 320, overflow: "auto", whiteSpace: "pre-wrap" }}>
            {deploy.log || "Starting…"}
          </pre>
        )}
      </section>

      <div className={`result ${status.tone}`}>
        <span className="result-indicator" />
        <span>{status.message}</span>
      </div>

      {system && (
        <section className="panel">
          <div className="panel-head">
            <span className="step">03</span>
            <div>
              <h2>Worker status</h2>
              <p>Live view of the hardware and each engine container.</p>
            </div>
          </div>
          <div className="stat-grid">
            {system.gpus.map((gpu) => (
              <div className="stat" key={gpu.name}>
                <span className="stat-label">GPU</span>
                <span className="stat-value">{gpu.name}</span>
                <span className="stat-note">
                  driver {gpu.driver} · {gpu.memory_used_mib} / {gpu.memory_total_mib} MiB
                </span>
              </div>
            ))}
            <div className="stat">
              <span className="stat-label">CUDA</span>
              <span className="stat-value">{system.cuda_variant}</span>
              <span className="stat-note">compute {system.compute_capability} · driver {system.driver_version}</span>
            </div>
            <div className="stat">
              <span className="stat-label">Disk</span>
              <span className="stat-value">{system.disk.free_gib} GiB free</span>
              <span className="stat-note">{system.disk.total_gib} GiB total</span>
            </div>
            {Object.entries(engineLabels).map(([name, label]) => {
              const engine = system.engines[name];
              return (
                <div className="stat" key={name}>
                  <span className="stat-label">{label}</span>
                  <span className="stat-value">
                    {engine?.status === "ready" ? "Ready" : engine?.status === "warming" ? "Warming…" : "Unavailable"}
                  </span>
                  <span className="stat-note">{engine?.detail ?? engine?.device ?? (engine?.status === "warming" ? "Loading models and assets" : "")}</span>
                </div>
              );
            })}
            <div className="stat">
              <span className="stat-label">Voices</span>
              <span className="stat-value">{system.voices}</span>
              <span className="stat-note">stored on the worker</span>
            </div>
          </div>
        </section>
      )}

      {log && (
        <details className="log">
          <summary>Technical log</summary>
          <pre>{log}</pre>
        </details>
      )}
    </div>
  );
}
