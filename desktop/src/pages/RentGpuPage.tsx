import { useCallback, useEffect, useMemo, useState } from "react";
import type { GuardSettings, OfferFilters, RentalMode, ServerInput, SystemInfo, VastAccount, VastInstance, VastOffer } from "../api";
import {
  autoBackup,
  connectWorker,
  disconnectWorker,
  vastAccount,
  vastGuardGet,
  vastGuardSet,
  vastInstanceAction,
  vastInstanceLogs,
  vastInstances,
  vastLinkKey,
  vastSearchOffers,
  vastUnlinkKey,
} from "../api";
import { DEFAULT_REPOSITORY, STEP_LABELS, STEP_ORDER, cancelLaunch, launch, resetLaunch, useLaunch } from "../rental";
import { Badge, Icon, Modal, Stepper, Switch, duration, money, toast } from "../ui";

type Props = {
  repository: string;
  online: boolean;
  activeRental: number | null;
  onConnected: (server: ServerInput, system: SystemInfo, instanceId: number) => void;
  onRentalGone: (instanceId: number) => void;
  onOpenRealtime: () => void;
};

type PresetKey = "realtime" | "value" | "training" | "cheapest";

const PRESETS: Record<PresetKey, { title: string; blurb: string; filters: OfferFilters; rank: (a: VastOffer, b: VastOffer) => number }> = {
  realtime: {
    title: "Realtime",
    blurb: "Fastest single GPUs for live voice. Lowest latency.",
    filters: { minGpuRamGb: 12, maxPricePerHour: 1.2, minDownloadMbps: 300, minReliability: 0.98 },
    rank: (a, b) => (b.dlperf ?? 0) - (a.dlperf ?? 0) || a.pricePerHour - b.pricePerHour,
  },
  value: {
    title: "Best value",
    blurb: "Most performance per dollar. Great all-rounder.",
    filters: { minGpuRamGb: 12, maxPricePerHour: 0.8, minDownloadMbps: 200 },
    rank: (a, b) => (b.dlperfPerDollar ?? 0) - (a.dlperfPerDollar ?? 0),
  },
  training: {
    title: "Training",
    blurb: "24 GB+ VRAM for fine-tuning RVC voices quickly.",
    filters: { minGpuRamGb: 24, maxPricePerHour: 1.5, minDownloadMbps: 200 },
    rank: (a, b) => (b.dlperfPerDollar ?? 0) - (a.dlperfPerDollar ?? 0),
  },
  cheapest: {
    title: "Cheapest",
    blurb: "Lowest hourly price that still runs every engine.",
    filters: { minGpuRamGb: 10, maxPricePerHour: 0.5, minDownloadMbps: 100 },
    rank: (a, b) => a.pricePerHour - b.pricePerHour,
  },
};

const GPU_CHOICES = ["", "RTX 4090", "RTX 5090", "RTX 3090", "RTX 4080", "RTX 4080S", "RTX 3090 Ti", "RTX A5000", "RTX A6000", "L40S", "A100 SXM4", "H100 SXM"];
const AUTO_RESTORE_KEY = "cloud-voice-auto-restore";
/** Rough size of everything a first install downloads, in GB. */
const INSTALL_DOWNLOAD_GB = 18;

function readyEstimate(offer: VastOffer, mode: RentalMode) {
  const mbps = Math.max(50, offer.downloadMbps ?? 200);
  const downloadMinutes = (INSTALL_DOWNLOAD_GB * 8000) / mbps / 60;
  const fixed = mode === "vm" ? 22 : 7;
  return Math.round(fixed + downloadMinutes * 1.4);
}

function statusTone(status: string) {
  if (status === "running") return "good" as const;
  if (status === "exited" || status === "stopped") return undefined;
  if (status === "offline") return "bad" as const;
  return "warn" as const;
}

export function RentGpuPage({ repository, online, activeRental, onConnected, onRentalGone, onOpenRealtime }: Props) {
  const launchState = useLaunch();
  const [account, setAccount] = useState<VastAccount | null>(null);
  const [keyInput, setKeyInput] = useState("");
  const [preset, setPreset] = useState<PresetKey>("realtime");
  const [mode, setMode] = useState<RentalMode>("container");
  const [gpuName, setGpuName] = useState("");
  const [custom, setCustom] = useState<OfferFilters>({});
  const [showFilters, setShowFilters] = useState(false);
  const [diskGb, setDiskGb] = useState(80);
  const [offers, setOffers] = useState<VastOffer[]>([]);
  const [searched, setSearched] = useState(false);
  const [instances, setInstances] = useState<VastInstance[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<VastOffer | null>(null);
  const [destroying, setDestroying] = useState<VastInstance | null>(null);
  const [backupFirst, setBackupFirst] = useState(true);
  const [logs, setLogs] = useState<{ id: number; text: string | null } | null>(null);
  const [guard, setGuard] = useState<GuardSettings>({ idleMinutes: 30, budgetUsd: 0 });
  const [autoRestore, setAutoRestoreState] = useState(() => localStorage.getItem(AUTO_RESTORE_KEY) !== "off");
  const [now, setNow] = useState(() => Date.now() / 1000);
  const [showLog, setShowLog] = useState(false);

  const setAutoRestore = (value: boolean) => {
    setAutoRestoreState(value);
    localStorage.setItem(AUTO_RESTORE_KEY, value ? "on" : "off");
  };

  const loadInstances = useCallback(async () => {
    try {
      setInstances(await vastInstances());
    } catch (loadError) {
      setError(String(loadError));
    }
  }, []);

  useEffect(() => {
    vastAccount()
      .then((result) => {
        setAccount(result);
        if (result.linked) void loadInstances();
      })
      .catch((loadError) => setError(String(loadError)));
    vastGuardGet().then(setGuard).catch(() => undefined);
  }, [loadInstances]);

  // Keep costs and states fresh while anything is billing or settling.
  const ours = instances.filter((instance) => instance.ours);
  const billing = ours.filter((instance) => instance.status !== "exited" && instance.status !== "stopped");
  useEffect(() => {
    if (!account?.linked) return;
    const timer = window.setInterval(() => void loadInstances(), billing.length || launchState.running ? 15000 : 60000);
    return () => window.clearInterval(timer);
  }, [account, billing.length, launchState.running, loadInstances]);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now() / 1000), 5000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    if (launchState.finished) void loadInstances();
  }, [launchState.finished, loadInstances]);

  const burnRate = billing.reduce((sum, instance) => sum + (instance.pricePerHour ?? 0), 0);
  const spent = billing.reduce(
    (sum, instance) =>
      sum + (instance.pricePerHour && instance.startDate ? (instance.pricePerHour * Math.max(0, now - instance.startDate)) / 3600 : 0),
    0,
  );

  const run = async (label: string, work: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    try {
      await work();
    } catch (runError) {
      setError(String(runError));
    } finally {
      setBusy(null);
    }
  };

  const search = () =>
    run("search", async () => {
      const filters: OfferFilters = {
        ...PRESETS[preset].filters,
        ...Object.fromEntries(Object.entries(custom).filter(([, value]) => value !== undefined && value !== null && !Number.isNaN(value))),
        gpuName: gpuName || undefined,
        minDiskGb: diskGb,
        mode,
        limit: 64,
      };
      const found = await vastSearchOffers(filters);
      setOffers([...found].sort(PRESETS[preset].rank).slice(0, 24));
      setSearched(true);
    });

  const bestValue = useMemo(() => Math.max(0, ...offers.map((offer) => offer.dlperfPerDollar ?? 0)), [offers]);

  const startLaunch = (offer: VastOffer) => {
    setConfirm(null);
    toast("info", `Renting ${offer.gpuName}`, "Billing starts now. Progress is shown at the top of this page.");
    void launch({ offer, mode, diskGb }, { repository: repository || DEFAULT_REPOSITORY, autoRestore, onConnected });
  };

  const connectInstance = (instance: VastInstance) =>
    void launch({ instance }, { repository: repository || DEFAULT_REPOSITORY, autoRestore, onConnected });

  const backupInstance = async (instance: VastInstance) => {
    if (activeRental === instance.id && online) {
      const path = await autoBackup(`vast-${instance.id}`);
      toast("good", "Voices backed up", path);
      return;
    }
    const keyPath = instance.keyPath;
    if (!keyPath || instance.status !== "running") throw new Error("Start the machine first, or untick the backup option.");
    let lastError = "No SSH address";
    for (const endpoint of instance.endpoints) {
      try {
        await connectWorker({ host: endpoint.host, port: endpoint.port, username: "root", keyPath, repository: repository || DEFAULT_REPOSITORY });
        const path = await autoBackup(`vast-${instance.id}`);
        await disconnectWorker();
        toast("good", "Voices backed up", path);
        return;
      } catch (backupError) {
        lastError = String(backupError);
      }
    }
    throw new Error(`Could not back up before destroying: ${lastError}`);
  };

  const destroy = (instance: VastInstance) =>
    run(`destroy-${instance.id}`, async () => {
      if (backupFirst) await backupInstance(instance);
      await vastInstanceAction(instance.id, "destroy");
      onRentalGone(instance.id);
      setDestroying(null);
      toast("good", "Rental destroyed", "Billing for this machine has ended.");
      await loadInstances();
    });

  const saveGuard = (next: GuardSettings) => {
    setGuard(next);
    vastGuardSet(next).catch((saveError) => setError(String(saveError)));
  };

  // ---------------------------------------------------------------- unlinked

  if (account && !account.linked) {
    return (
      <div className="page narrow">
        <div className="eyebrow">Cloud GPU · Vast.ai</div>
        <h1>Rent a GPU in one click</h1>
        <p className="lede">
          Link your Vast.ai API key once. The app rents the machine, installs the worker, connects, loads the models and
          restores your voices for you. The key stays in Windows Credential Manager and never leaves this PC except to
          talk to Vast.ai.
        </p>
        <div className="card glow">
          <div className="card-head">
            <span className="step"><Icon name="shield" size={15} /></span>
            <div>
              <h2>Link your Vast.ai account</h2>
              <p>Create a key at cloud.vast.ai → Account → API keys, then paste it here.</p>
            </div>
          </div>
          <div className="file-row">
            <input type="password" placeholder="Vast.ai API key" value={keyInput} onChange={(event) => setKeyInput(event.target.value)} />
            <button
              className="primary"
              disabled={!keyInput.trim() || busy !== null}
              onClick={() =>
                run("link", async () => {
                  setAccount(await vastLinkKey(keyInput));
                  setKeyInput("");
                  toast("good", "Vast.ai linked");
                  await loadInstances();
                })
              }
            >
              {busy === "link" ? <span className="spinner" /> : <Icon name="plug" size={15} />} Link key
            </button>
          </div>
          {error && <div className="result bad" style={{ marginTop: 14 }}><span className="result-indicator" />{error}</div>}
        </div>
      </div>
    );
  }

  const steps = STEP_ORDER.map((key) => ({ key, title: STEP_LABELS[key], ...launchState.steps[key] }));
  const showLaunch = launchState.running || launchState.finished;

  return (
    <div className="page wide">
      <div className="page-head">
        <div>
          <div className="eyebrow">Cloud GPU · Vast.ai</div>
          <h1>Rent a GPU</h1>
          <p className="lede">Pick a machine and press Launch. Everything else, from SSH to models, happens automatically.</p>
        </div>
        <div className="actions">
          <button className="ghost" onClick={() => void loadInstances()}><Icon name="refresh" size={15} /> Refresh</button>
          <button
            className="ghost"
            onClick={() =>
              run("unlink", async () => {
                await vastUnlinkKey();
                setAccount({ linked: false, credit: null, balance: null });
              })
            }
          >
            Unlink key
          </button>
        </div>
      </div>

      <div className="grid-4" style={{ marginBottom: 18 }}>
        <div className="kpi">
          <span className="kpi-label">Credit</span>
          <span className="kpi-value">{money(account?.credit, 2)}</span>
          <span className="kpi-note">{account?.credit != null && burnRate > 0 ? `≈ ${duration((account.credit / burnRate) * 3600)} at this rate` : "prepaid balance"}</span>
        </div>
        <div className="kpi">
          <span className="kpi-label">Burn rate</span>
          <span className="kpi-value">{money(burnRate)}<small>/h</small></span>
          <span className="kpi-note">{billing.length} machine{billing.length === 1 ? "" : "s"} billing</span>
        </div>
        <div className="kpi">
          <span className="kpi-label">Spent this run</span>
          <span className="kpi-value">{money(spent)}</span>
          <span className="kpi-note">since each machine started</span>
        </div>
        <div className="kpi">
          <span className="kpi-label">Cost guard</span>
          <span className="kpi-value" style={{ fontSize: 18 }}>
            {guard.idleMinutes ? `${guard.idleMinutes} min idle` : "Idle stop off"}
          </span>
          <span className="kpi-note">{guard.budgetUsd ? `budget ${money(guard.budgetUsd, 2)} per run` : "no budget cap"}</span>
        </div>
      </div>

      {error && <div className="result bad" style={{ marginBottom: 16 }}><span className="result-indicator" />{error}</div>}

      {showLaunch && (
        <div className="card glow">
          <div className="card-head">
            <span className="step"><Icon name="bolt" size={15} /></span>
            <div>
              <h2>
                {launchState.running ? "Launching" : launchState.error ? "Launch stopped" : "Ready"} · {launchState.gpuName}
                {launchState.instanceId ? <span className="dim"> · #{launchState.instanceId}</span> : null}
              </h2>
              <p>
                {launchState.mode === "vm" ? "VM with Docker engines" : "Container with the native runtime"} ·{" "}
                {duration((Date.now() - launchState.startedAt) / 1000)} elapsed
              </p>
            </div>
            <div className="actions">
              {launchState.running && <button className="secondary small" onClick={cancelLaunch}>Stop waiting</button>}
              {!launchState.running && launchState.error && launchState.instanceId && (
                <button
                  className="secondary small"
                  onClick={() => {
                    const instance = instances.find((item) => item.id === launchState.instanceId);
                    if (instance) connectInstance(instance);
                  }}
                >
                  Retry
                </button>
              )}
              {!launchState.running && !launchState.error && (
                <button className="primary small" onClick={onOpenRealtime}><Icon name="live" size={14} /> Go live</button>
              )}
              {!launchState.running && <button className="ghost small" onClick={resetLaunch}>Dismiss</button>}
            </div>
          </div>
          <div className="columns">
            <Stepper steps={steps} />
            <div>
              <div className="row">
                <button className="link" onClick={() => setShowLog(!showLog)}>{showLog ? "Hide details" : "Show details"}</button>
              </div>
              {showLog && (
                <>
                  <pre className="console">{launchState.log || "…"}</pre>
                  {launchState.installLog && <pre className="console">{launchState.installLog.slice(-12000)}</pre>}
                </>
              )}
              {launchState.error && <div className="result bad" style={{ marginTop: 12 }}><span className="result-indicator" />{launchState.error}</div>}
            </div>
          </div>
        </div>
      )}

      {ours.length > 0 && (
        <div className="card">
          <div className="card-head">
            <span className="step"><Icon name="gpu" size={15} /></span>
            <div>
              <h2>Your rentals</h2>
              <p>Stop ends GPU billing but keeps the disk (small storage fee). Destroy ends all billing.</p>
            </div>
          </div>
          {ours.map((instance) => {
            const runSpend = instance.pricePerHour && instance.startDate ? (instance.pricePerHour * Math.max(0, now - instance.startDate)) / 3600 : null;
            const isActive = activeRental === instance.id && online;
            const stopped = instance.status === "exited" || instance.status === "stopped";
            return (
              <div className="instance" key={instance.id}>
                <div className="instance-icon"><Icon name="gpu" /></div>
                <div style={{ minWidth: 0 }}>
                  <div className="instance-title">
                    {instance.gpuName ?? "GPU"} {instance.numGpus > 1 ? `×${instance.numGpus}` : ""}
                    <Badge tone={statusTone(instance.status)} dot>{stopped ? "stopped" : instance.status}</Badge>
                    {isActive && <Badge tone="accent">connected</Badge>}
                    <Badge>{instance.isVm ? "VM" : "container"}</Badge>
                  </div>
                  <div className="instance-meta">
                    <span>#{instance.id}</span>
                    <span>{money(instance.pricePerHour)}/h</span>
                    {!stopped && instance.startDate && <span>up {duration(now - instance.startDate)}</span>}
                    {!stopped && runSpend != null && <span>≈ {money(runSpend)} spent</span>}
                    {instance.location && <span>{instance.location}</span>}
                    {instance.endpoints[0] && (
                      <span className="mono">
                        {instance.endpoints[0].host}:{instance.endpoints[0].port} ({instance.endpoints[0].kind})
                      </span>
                    )}
                  </div>
                  {instance.statusMessage && !stopped && instance.status !== "running" && (
                    <div className="small dim" style={{ marginTop: 4 }}>{instance.statusMessage}</div>
                  )}
                </div>
                <div className="instance-actions">
                  {!isActive && (
                    <button className="primary small" disabled={launchState.running || busy !== null} onClick={() => connectInstance(instance)}>
                      <Icon name="plug" size={14} /> {stopped ? "Start & connect" : "Connect"}
                    </button>
                  )}
                  {!stopped && (
                    <button
                      className="secondary small"
                      disabled={busy !== null}
                      onClick={() =>
                        run(`stop-${instance.id}`, async () => {
                          await vastInstanceAction(instance.id, "stop");
                          onRentalGone(instance.id);
                          toast("good", "Machine stopped", "GPU billing has ended; your voices stay on its disk.");
                          await loadInstances();
                        })
                      }
                    >
                      {busy === `stop-${instance.id}` ? <span className="spinner" /> : <Icon name="stop" size={13} />} Stop
                    </button>
                  )}
                  <button
                    className="icon-btn"
                    title="Boot log"
                    onClick={() => {
                      setLogs({ id: instance.id, text: null });
                      vastInstanceLogs(instance.id)
                        .then((text) => setLogs({ id: instance.id, text }))
                        .catch((logError) => setLogs({ id: instance.id, text: String(logError) }));
                    }}
                  >
                    <Icon name="logs" />
                  </button>
                  <button className="icon-btn" title="Destroy" onClick={() => { setBackupFirst(!stopped); setDestroying(instance); }}>
                    <Icon name="trash" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className="columns" style={{ gridTemplateColumns: "1fr 340px" }}>
        <div className="card">
          <div className="card-head">
            <span className="step"><Icon name="search" size={15} /></span>
            <div>
              <h2>Find a machine</h2>
              <p>Verified hosts only, ranked for what you want to do.</p>
            </div>
          </div>
          <div className="preset-grid" style={{ gridTemplateColumns: "repeat(4, 1fr)" }}>
            {(Object.keys(PRESETS) as PresetKey[]).map((key) => (
              <button key={key} className={`preset ${preset === key ? "selected" : ""}`} onClick={() => setPreset(key)}>
                <strong>{PRESETS[key].title}</strong>
                <span>{PRESETS[key].blurb}</span>
              </button>
            ))}
          </div>
          <div className="row wrap" style={{ margin: "14px 0 4px" }}>
            <div className="seg">
              <button className={mode === "container" ? "on" : ""} onClick={() => setMode("container")}>Container · fast</button>
              <button className={mode === "vm" ? "on" : ""} onClick={() => setMode("vm")}>VM · Docker</button>
            </div>
            <select value={gpuName} onChange={(event) => setGpuName(event.target.value)} style={{ width: 170 }}>
              {GPU_CHOICES.map((name) => (
                <option key={name} value={name}>{name || "Any GPU"}</option>
              ))}
            </select>
            <button className="link" onClick={() => setShowFilters(!showFilters)}>{showFilters ? "Hide filters" : "More filters"}</button>
            <span className="spacer" />
            <button className="primary" disabled={busy !== null} onClick={search}>
              {busy === "search" ? <span className="spinner" /> : <Icon name="search" size={15} />} Search
            </button>
          </div>
          <p className="hint" style={{ margin: "6px 0 0" }}>
            {mode === "container"
              ? "Containers boot in minutes on any GPU, including data-centre cards. The worker installs natively inside."
              : "VMs run the Docker engines but boot slowly (10–30 min) and exist on consumer GPUs only."}
          </p>
          {showFilters && (
            <div className="grid-4" style={{ marginTop: 14 }}>
              <label>
                Min VRAM (GB)
                <input type="number" placeholder={String(PRESETS[preset].filters.minGpuRamGb ?? "")} value={custom.minGpuRamGb ?? ""} onChange={(event) => setCustom({ ...custom, minGpuRamGb: event.target.value ? Number(event.target.value) : undefined })} />
              </label>
              <label>
                Max $/hour
                <input type="number" step="0.05" placeholder={String(PRESETS[preset].filters.maxPricePerHour ?? "")} value={custom.maxPricePerHour ?? ""} onChange={(event) => setCustom({ ...custom, maxPricePerHour: event.target.value ? Number(event.target.value) : undefined })} />
              </label>
              <label>
                Min download (Mbps)
                <input type="number" placeholder={String(PRESETS[preset].filters.minDownloadMbps ?? "")} value={custom.minDownloadMbps ?? ""} onChange={(event) => setCustom({ ...custom, minDownloadMbps: event.target.value ? Number(event.target.value) : undefined })} />
              </label>
              <label>
                Disk (GB)
                <input type="number" min={80} value={diskGb} onChange={(event) => setDiskGb(Math.max(80, Number(event.target.value) || 80))} />
              </label>
            </div>
          )}
        </div>

        <div className="card">
          <div className="card-head">
            <span className="step"><Icon name="shield" size={15} /></span>
            <div>
              <h2>Cost guard</h2>
              <p>Runs while the app is open.</p>
            </div>
          </div>
          <label>
            Stop when idle for
            <select value={guard.idleMinutes} onChange={(event) => saveGuard({ ...guard, idleMinutes: Number(event.target.value) })}>
              <option value={0}>Never</option>
              {[15, 30, 60, 120, 240].map((value) => (
                <option key={value} value={value}>{value < 60 ? `${value} minutes` : `${value / 60} hour${value > 60 ? "s" : ""}`}</option>
              ))}
            </select>
          </label>
          <label>
            Stop when a run has cost (USD)
            <input
              type="number"
              min={0}
              step={0.5}
              placeholder="No limit"
              value={guard.budgetUsd || ""}
              onChange={(event) => saveGuard({ ...guard, budgetUsd: Math.max(0, Number(event.target.value) || 0) })}
            />
          </label>
          <Switch checked={autoRestore} onChange={setAutoRestore} label="Restore my last backup onto new rentals" />
          <p className="hint" style={{ margin: "10px 0 0" }}>
            Destroy backs up your voices first. Closing the app with a machine running asks whether to stop it.
          </p>
        </div>
      </div>

      {searched && (
        <>
          <div className="row" style={{ margin: "6px 0 12px" }}>
            <h2 style={{ margin: 0 }}>{offers.length ? `${offers.length} machines` : "No machines match"}</h2>
            <span className="dim small">ranked for {PRESETS[preset].title.toLowerCase()}</span>
          </div>
          {offers.length === 0 ? (
            <div className="empty">Nothing matched. Raise the price limit, lower the VRAM or download minimum, or try Any GPU.</div>
          ) : (
            <div className="offer-grid">
              {offers.map((offer, index) => {
                const score = bestValue ? (offer.dlperfPerDollar ?? 0) / bestValue : 0;
                return (
                  <div className={`offer ${index === 0 ? "best" : ""}`} key={offer.id} style={{ animationDelay: `${index * 25}ms` }}>
                    <div className="offer-top">
                      <div>
                        <div className="offer-gpu">{offer.gpuName}</div>
                        <div className="small muted">{offer.gpuRamGb.toFixed(0)} GB · {offer.location ?? "unknown location"}</div>
                      </div>
                      {index === 0 && <Badge tone="accent">Top pick</Badge>}
                    </div>
                    <div className="offer-price">{money(offer.pricePerHour)}<small> /hour</small></div>
                    <div className="offer-specs">
                      <span>Download <strong>{offer.downloadMbps ? `${Math.round(offer.downloadMbps)} Mbps` : "—"}</strong></span>
                      <span>Reliability <strong>{offer.reliability != null ? `${(offer.reliability * 100).toFixed(1)}%` : "—"}</strong></span>
                      <span>Ready in <strong>~{readyEstimate(offer, mode)} min</strong></span>
                      <span>CUDA <strong>{offer.cudaMax ?? "—"}</strong></span>
                    </div>
                    <div className="offer-score">
                      <span>Value</span>
                      <div className="meter-track"><div className="meter-fill" style={{ width: `${Math.max(4, score * 100)}%` }} /></div>
                    </div>
                    <button className="primary" disabled={launchState.running} onClick={() => setConfirm(offer)}>
                      <Icon name="bolt" size={15} /> Launch
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}

      {confirm && (
        <Modal onClose={() => setConfirm(null)}>
          <h2>Rent {confirm.gpuName}?</h2>
          <p className="muted small">Billing starts as soon as Vast.ai accepts the rental.</p>
          <div className="summary-list">
            <div><span>GPU price</span><strong>{money(confirm.pricePerHour)} per hour</strong></div>
            <div><span>Disk</span><strong>{diskGb} GB{confirm.storageCost != null ? ` · ≈ ${money(confirm.storageCost * diskGb, 2)}/month kept while stopped` : ""}</strong></div>
            {confirm.downloadCost != null && confirm.downloadCost > 0 && (
              <div><span>Download fees</span><strong>≈ {money(confirm.downloadCost * INSTALL_DOWNLOAD_GB, 2)} for the first install</strong></div>
            )}
            <div><span>Kind</span><strong>{mode === "container" ? "Container (native runtime)" : "VM (Docker)"}</strong></div>
            <div><span>Ready in</span><strong>about {readyEstimate(confirm, mode)} minutes</strong></div>
            <div><span>Your credit</span><strong>{money(account?.credit, 2)}</strong></div>
            <div><span>Cost guard</span><strong>{guard.idleMinutes ? `stops after ${guard.idleMinutes} idle min` : "idle stop off"}{guard.budgetUsd ? ` · cap ${money(guard.budgetUsd, 2)}` : ""}</strong></div>
          </div>
          <div className="actions">
            <button className="ghost" onClick={() => setConfirm(null)}>Cancel</button>
            <button className="primary" onClick={() => startLaunch(confirm)}><Icon name="bolt" size={15} /> Rent and launch</button>
          </div>
        </Modal>
      )}

      {destroying && (
        <Modal onClose={() => setDestroying(null)}>
          <h2>Destroy instance #{destroying.id}?</h2>
          <p className="muted small">
            This deletes the machine and everything on it, and ends all billing. It cannot be undone.
          </p>
          <div style={{ margin: "16px 0" }}>
            <Switch
              checked={backupFirst}
              onChange={setBackupFirst}
              disabled={destroying.status !== "running"}
              label="Back up my voices to this PC first"
            />
            {destroying.status !== "running" && <p className="hint">The machine is not running, so it cannot be backed up.</p>}
          </div>
          <div className="actions">
            <button className="ghost" onClick={() => setDestroying(null)}>Cancel</button>
            <button className="danger-btn" disabled={busy !== null} onClick={() => void destroy(destroying)}>
              {busy?.startsWith("destroy") ? <span className="spinner" /> : <Icon name="trash" size={14} />} Destroy
            </button>
          </div>
        </Modal>
      )}

      {logs && (
        <Modal wide onClose={() => setLogs(null)}>
          <h2>Boot log · #{logs.id}</h2>
          <pre className="console" style={{ maxHeight: 460 }}>{logs.text ?? "Fetching from Vast.ai…"}</pre>
          <div className="actions">
            <button className="ghost" onClick={() => setLogs(null)}>Close</button>
          </div>
        </Modal>
      )}

    </div>
  );
}
