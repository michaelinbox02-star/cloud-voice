import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import type { Drive, LocalInstallStatus, LocalProbe, LocalSettings, NativeStatus, StorageItem, SystemInfo } from "../api";
import {
  localConnect,
  localDrives,
  localInstallCancel,
  localInstallStart,
  localInstallStatus,
  localNativeInstallStart,
  localNativeStart,
  localNativeStatus,
  localNativeStop,
  localProbe,
  localSettingsGet,
  localSettingsSet,
  localStorageClear,
  localStorageReport,
  revealPath,
} from "../api";
import { DEFAULT_REPOSITORY } from "../rental";
import { Badge, Icon, Meter, Switch, toast } from "../ui";

type Props = {
  repository: string;
  online: boolean;
  onConnected: (info: SystemInfo) => void;
};

const GIB = 1024 ** 3;
/** Engines, Python environments, models and headroom for a voice library. */
const NEEDED_GIB = 45;

const gib = (bytes: number) => `${(bytes / GIB).toFixed(bytes < 10 * GIB ? 1 : 0)} GB`;

function driveWarnings(drive: Drive | undefined): { tone: "warn" | "bad"; text: string }[] {
  if (!drive) return [];
  const warnings: { tone: "warn" | "bad"; text: string }[] = [];
  if (drive.fileSystem === "FAT32") warnings.push({ tone: "bad", text: "FAT32 cannot hold files over 4 GB. Reformat as NTFS or pick another drive." });
  else if (drive.fileSystem !== "NTFS" && drive.fileSystem !== "ReFS")
    warnings.push({ tone: "warn", text: `${drive.fileSystem || "This file system"} works but uses more space than NTFS (no hard links).` });
  if (drive.busType === "USB" || drive.driveType === "Removable")
    warnings.push({ tone: "warn", text: "External USB drive: keep it plugged in while you use the app. Model loading is slower over USB 2." });
  if (drive.freeBytes < NEEDED_GIB * GIB)
    warnings.push({ tone: "bad", text: `Only ${gib(drive.freeBytes)} free; about ${NEEDED_GIB} GB is needed.` });
  return warnings;
}

/** Progress from the installer's "==> [3/8] …" lines. */
function installProgress(log: string): { fraction: number; title: string } | null {
  const steps = [...log.matchAll(/==> \[(\d+)\/(\d+)\] ([^\r\n]+)/g)];
  const last = steps.pop();
  if (!last) {
    const lines = [...log.matchAll(/==> ([^\r\n]+)/g)];
    return lines.length ? { fraction: 0.03, title: lines[lines.length - 1][1] } : null;
  }
  return { fraction: (Number(last[1]) - 0.5) / Number(last[2]), title: last[3] };
}

export function LocalPage({ repository, online, onConnected }: Props) {
  const [settings, setSettings] = useState<LocalSettings | null>(null);
  const [drives, setDrives] = useState<Drive[]>([]);
  const [probe, setProbe] = useState<LocalProbe | null>(null);
  const [install, setInstall] = useState<LocalInstallStatus | null>(null);
  const [native, setNative] = useState<NativeStatus | null>(null);
  const [storage, setStorage] = useState<StorageItem[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showLog, setShowLog] = useState(false);
  const logRef = useRef<HTMLPreElement>(null);
  const repo = repository || DEFAULT_REPOSITORY;

  const refreshNative = useCallback(() => {
    localNativeStatus().then(setNative).catch(() => undefined);
  }, []);

  useEffect(() => {
    localSettingsGet().then(setSettings).catch((loadError) => setError(String(loadError)));
    localDrives().then(setDrives).catch(() => undefined);
    localProbe().then(setProbe).catch(() => undefined);
    localInstallStatus().then(setInstall).catch(() => undefined);
    refreshNative();
  }, [refreshNative]);

  useEffect(() => {
    const timer = window.setInterval(refreshNative, 4000);
    return () => window.clearInterval(timer);
  }, [refreshNative]);

  useEffect(() => {
    if (!install?.running) return;
    const timer = window.setInterval(async () => {
      const next = await localInstallStatus();
      setInstall(next);
      if (next && !next.running) {
        if (next.exitCode === 0) toast("good", "Local worker installed", "Press Start & connect to use it.");
        else toast("bad", "The installer stopped", `Exit code ${next.exitCode ?? "unknown"}. The log shows why.`, 12000);
        refreshNative();
        localProbe().then(setProbe).catch(() => undefined);
      }
    }, 2000);
    return () => window.clearInterval(timer);
  }, [install?.running, refreshNative]);

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [install?.log, showLog]);

  const save = async (next: LocalSettings) => {
    try {
      setSettings(await localSettingsSet(next));
      setStorage(null);
      setError(null);
      refreshNative();
    } catch (saveError) {
      setError(String(saveError));
    }
  };

  const run = async (label: string, work: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    try {
      await work();
    } catch (runError) {
      setError(String(runError));
    } finally {
      setBusy(null);
      refreshNative();
    }
  };

  const mode = settings?.mode ?? "native";
  const root = settings?.root ?? null;
  const chosenDrive = useMemo(() => drives.find((drive) => root?.toUpperCase().startsWith(`${drive.letter}:`)), [drives, root]);
  const warnings = driveWarnings(chosenDrive);
  const blocked = warnings.some((warning) => warning.tone === "bad");
  const progress = install ? installProgress(install.log) : null;
  const engines = native?.engines ?? [];

  const pickFolder = async () => {
    const chosen = await open({ directory: true, title: "Choose where Cloud Voice installs its engines and models" });
    if (typeof chosen === "string" && settings) {
      const folder = /^[A-Za-z]:\\?$/.test(chosen) ? `${chosen.slice(0, 2)}\\CloudVoice` : chosen;
      await save({ ...settings, root: folder });
    }
  };

  const startInstall = () =>
    run("install", async () => {
      if (!settings) return;
      if (mode === "native") await localNativeInstallStart(repo);
      else await localInstallStart(repo, root);
      setInstall(await localInstallStatus());
      setShowLog(true);
      toast("info", "Installing", "This takes 20–40 minutes the first time. You can use other pages meanwhile.");
    });

  const connect = () =>
    run("connect", async () => {
      const info = await localConnect();
      onConnected(info);
      toast("good", "Connected to this PC", info.gpus[0]?.name ?? "Local worker ready");
    });

  const installedHere = mode === "native" ? Boolean(native?.installed) : Boolean(probe?.workerInstalled);
  const canInstall =
    Boolean(probe?.windowsGpu) &&
    !install?.running &&
    (mode === "native" ? Boolean(root) && !blocked : Boolean(probe?.wslInstalled && !probe.dockerDesktop));

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <div className="eyebrow">This PC</div>
          <h1>Run on your own GPU</h1>
          <p className="lede">
            No rental, no hourly cost, and audio never leaves this computer. Install once onto any drive, including an
            external one, then start it whenever you need it.
          </p>
        </div>
      </div>

      <div className="grid-3" style={{ marginBottom: 16 }}>
        <div className="kpi">
          <span className="kpi-label">GPU</span>
          <span className="kpi-value" style={{ fontSize: 16 }}>{probe?.windowsGpu?.split(",")[0] ?? (probe ? "Not found" : "Checking…")}</span>
          <span className="kpi-note">{probe?.windowsGpu ? probe.windowsGpu.split(",").slice(1).join(" · ") : "an NVIDIA GPU with 8 GB+ is needed"}</span>
        </div>
        <div className="kpi">
          <span className="kpi-label">Install</span>
          <span className="kpi-value" style={{ fontSize: 16 }}>{installedHere ? "Installed" : install?.running ? "Installing…" : "Not installed"}</span>
          <span className="kpi-note mono" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {mode === "native" ? root ?? "choose a folder below" : "Ubuntu 24.04 in WSL2"}
          </span>
        </div>
        <div className="kpi">
          <span className="kpi-label">Worker</span>
          <span className="kpi-value" style={{ fontSize: 16 }}>{online ? "Connected" : mode === "native" && native?.running ? "Running" : "Stopped"}</span>
          <span className="kpi-note">{native?.cuda ? `PyTorch ${native.cuda}` : mode === "native" ? "native Windows" : "WSL2 + Docker"}</span>
        </div>
      </div>

      {error && <div className="result bad" style={{ marginBottom: 16 }}><span className="result-indicator" />{error}</div>}

      <div className="card">
        <div className="card-head">
          <span className="step">1</span>
          <div>
            <h2>How it runs</h2>
            <p>Native is simpler and faster to set up. WSL2 runs the same Docker engines as a rented VM.</p>
          </div>
        </div>
        <div className="preset-grid" style={{ gridTemplateColumns: "1fr 1fr" }}>
          <button className={`preset ${mode === "native" ? "selected" : ""}`} onClick={() => settings && void save({ ...settings, mode: "native" })}>
            <strong>Windows native <Badge tone="accent">Recommended</Badge></strong>
            <span>Each engine in its own Python environment, straight on Windows. No WSL, no Docker, nothing installed system-wide.</span>
          </button>
          <button className={`preset ${mode === "wsl" ? "selected" : ""}`} onClick={() => settings && void save({ ...settings, mode: "wsl" })}>
            <strong>WSL2 + Docker</strong>
            <span>Ubuntu in WSL2 with Docker and the NVIDIA container toolkit. Needs WSL2 installed first.</span>
          </button>
        </div>
      </div>

      <div className="card">
        <div className="card-head">
          <span className="step">2</span>
          <div>
            <h2>Where to install</h2>
            <p>
              {mode === "native"
                ? `Engines, models, caches and your voices all live in this one folder (about ${NEEDED_GIB} GB).`
                : "The Ubuntu distribution, and everything in it, moves to this drive right after it is added."}
            </p>
          </div>
          <div className="actions">
            <button className="secondary small" onClick={() => void pickFolder()}><Icon name="folder" size={14} /> Choose folder…</button>
          </div>
        </div>
        <div className="offer-grid" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(210px, 1fr))" }}>
          {drives.map((drive) => {
            const selected = chosenDrive?.letter === drive.letter;
            const used = drive.sizeBytes - drive.freeBytes;
            const external = drive.busType === "USB" || drive.driveType === "Removable";
            return (
              <button
                key={drive.letter}
                className={`preset ${selected ? "selected" : ""}`}
                onClick={() => settings && void save({ ...settings, root: `${drive.letter}:\\CloudVoice` })}
              >
                <strong style={{ display: "flex", alignItems: "center", gap: 8, width: "100%" }}>
                  <Icon name="drive" size={16} /> {drive.letter}: {drive.label || (external ? "External drive" : "Local disk")}
                  {external && <Badge tone="info">USB</Badge>}
                </strong>
                <span style={{ width: "100%" }}>
                  <Meter label={`${gib(drive.freeBytes)} free`} value={used / GIB} max={drive.sizeBytes / GIB} unit=" GB used" />
                </span>
                <span>{drive.fileSystem} · {drive.busType || drive.driveType}</span>
              </button>
            );
          })}
          {drives.length === 0 && <div className="empty">Reading drives…</div>}
        </div>
        {root && (
          <div className="row" style={{ marginTop: 14 }}>
            <Icon name="folder" size={15} />
            <span className="mono">{mode === "native" ? root : `${root}\\wsl`}</span>
            <span className="spacer" />
            {native?.installed && <button className="link" onClick={() => void revealPath(root)}>Open folder</button>}
          </div>
        )}
        {warnings.map((warning) => (
          <div key={warning.text} className={`result ${warning.tone === "bad" ? "bad" : "warn"}`} style={{ marginTop: 10 }}>
            <span className="result-indicator" />
            {warning.text}
          </div>
        ))}
      </div>

      <div className="card">
        <div className="card-head">
          <span className="step">3</span>
          <div>
            <h2>Install</h2>
            <p>
              {mode === "native"
                ? "Downloads the worker, a private Python, PyTorch for your GPU and each engine's packages. Models download on first start."
                : "Adds Ubuntu 24.04 if needed, enables systemd, then installs Docker and the engine containers."}
            </p>
          </div>
          <div className="actions">
            {install?.running ? (
              <button className="secondary" onClick={() => void localInstallCancel().then(() => localInstallStatus().then(setInstall))}>
                Stop installer
              </button>
            ) : (
              <button className="primary" disabled={busy !== null || !canInstall} onClick={() => void startInstall()}>
                {busy === "install" ? <span className="spinner" /> : <Icon name="download" size={15} />}
                {installedHere ? "Update" : "Install"}
              </button>
            )}
          </div>
        </div>
        {probe && !probe.windowsGpu && (
          <div className="result bad">
            <span className="result-indicator" />
            No NVIDIA GPU was found on this PC. Rent one instead, or install a current NVIDIA driver.
          </div>
        )}
        {mode === "wsl" && probe && probe.notes.length > 0 && (
          <ul className="checklist">{probe.notes.map((note) => <li key={note}>{note}</li>)}</ul>
        )}
        {install && (
          <>
            {progress && (
              <div style={{ margin: "6px 0 10px" }}>
                <div className="meter-head small" style={{ marginBottom: 6 }}>
                  <span className="muted">{install.running ? progress.title : install.exitCode === 0 ? "Finished" : "Stopped"}</span>
                  <strong>
                    {install.running ? `${Math.round(progress.fraction * 100)}%` : install.exitCode === 0 ? "100%" : `exit ${install.exitCode ?? "?"}`}
                  </strong>
                </div>
                <div className={`progress ${install.running && progress.fraction < 0.05 ? "indeterminate" : ""}`}>
                  <div style={{ width: `${install.running || install.exitCode !== 0 ? progress.fraction * 100 : 100}%` }} />
                </div>
              </div>
            )}
            <button className="link" onClick={() => setShowLog(!showLog)}>{showLog ? "Hide log" : "Show log"}</button>
            {showLog && <pre className="console" ref={logRef}>{install.log || "Starting…"}</pre>}
          </>
        )}
      </div>

      <div className="card">
        <div className="card-head">
          <span className="step">4</span>
          <div>
            <h2>Use it</h2>
            <p>The app connects over this PC's loopback: no SSH and no open ports.</p>
          </div>
          <div className="actions">
            {mode === "native" && native?.running && (
              <button
                className="secondary"
                disabled={busy !== null}
                onClick={() =>
                  void run("stop", async () => {
                    await localNativeStop();
                    toast("good", "Local worker stopped", "The GPU is free again.");
                  })
                }
              >
                <Icon name="stop" size={13} /> Stop
              </button>
            )}
            {mode === "native" && !native?.running && native?.installed && !online && (
              <button className="secondary" disabled={busy !== null} onClick={() => void run("start", localNativeStart)}>
                <Icon name="play" size={13} /> Start only
              </button>
            )}
            <button className="primary" disabled={busy !== null || !installedHere || Boolean(install?.running) || online} onClick={() => void connect()}>
              {busy === "connect" ? <span className="spinner" /> : <Icon name="plug" size={15} />}
              {online ? "Connected" : mode === "native" ? "Start & connect" : "Connect"}
            </button>
          </div>
        </div>
        {mode === "native" && engines.length > 0 && (
          <div className="grid-4" style={{ gridTemplateColumns: `repeat(${Math.min(5, engines.length)}, minmax(0, 1fr))` }}>
            {engines.map((engine) => (
              <div className="stat" key={engine.name}>
                <span className="stat-label">{engine.name}</span>
                <span className="stat-value row" style={{ gap: 7 }}>
                  <span className={`status-dot ${engine.running ? "good" : "bad"}`} />
                  {engine.running ? "running" : "restarting"}
                </span>
                <span className="stat-note">
                  :{engine.port}
                  {engine.restarts ? ` · ${engine.restarts} restart${engine.restarts === 1 ? "" : "s"}` : ""}
                </span>
              </div>
            ))}
          </div>
        )}
        {mode === "native" && settings && (
          <div style={{ marginTop: 14 }}>
            <Switch
              checked={settings.stopOnExit}
              onChange={(value) => void save({ ...settings, stopOnExit: value })}
              label="Stop the local worker when I close the app (frees the GPU)"
            />
          </div>
        )}
      </div>

      {mode === "native" && native?.installed && (
        <div className="card">
          <div className="card-head">
            <span className="step"><Icon name="drive" size={15} /></span>
            <div>
              <h2>Storage</h2>
              <p>What the install uses. Models download again when needed; your voices and trained models are never cleared here.</p>
            </div>
            <div className="actions">
              <button
                className="secondary small"
                disabled={busy !== null}
                onClick={() => void run("storage", async () => setStorage(await localStorageReport()))}
              >
                {busy === "storage" ? <span className="spinner" /> : <Icon name="refresh" size={13} />} {storage ? "Refresh" : "Measure"}
              </button>
            </div>
          </div>
          {storage ? (
            <div className="stack">
              {storage.map((item) => {
                const largest = Math.max(...storage.map((entry) => entry.bytes), 1);
                return (
                  <div className="row" key={item.key}>
                    <div style={{ width: 250 }} className="small">{item.label}</div>
                    <div className="meter-track" style={{ flex: 1 }}>
                      <div className="meter-fill" style={{ width: `${(item.bytes / largest) * 100}%` }} />
                    </div>
                    <div className="small tabular right" style={{ width: 74 }}>{gib(item.bytes)}</div>
                    <button className="icon-btn" title="Open folder" onClick={() => void revealPath(item.path)}>
                      <Icon name="folder" size={14} />
                    </button>
                    <button
                      className="ghost small"
                      style={{ visibility: item.clearable ? "visible" : "hidden" }}
                      disabled={busy !== null}
                      onClick={() =>
                        void run(`clear-${item.key}`, async () => {
                          await localStorageClear(item.key);
                          setStorage(await localStorageReport());
                          toast("good", `Cleared ${item.label.toLowerCase()}`);
                        })
                      }
                    >
                      Clear
                    </button>
                  </div>
                );
              })}
              <div className="small muted right">Total {gib(storage.reduce((sum, item) => sum + item.bytes, 0))}</div>
            </div>
          ) : (
            <div className="empty">Measure to see how much space each part uses.</div>
          )}
        </div>
      )}
    </div>
  );
}
