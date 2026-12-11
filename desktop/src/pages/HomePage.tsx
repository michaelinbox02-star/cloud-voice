import { useEffect, useState } from "react";
import type { SystemInfo, VastAccount, VastInstance } from "../api";
import { vastAccount, workerSystem } from "../api";
import { useJobs } from "../jobStore";
import { useLaunch } from "../rental";
import { Badge, Icon, Meter, Ring, Sparkline, duration, money } from "../ui";
import { useLive } from "../voiceMeta";

type View = "realtime" | "voices" | "tts" | "voice-to-voice" | "training" | "rent" | "local" | "server" | "settings";

type Props = {
  online: boolean;
  system: SystemInfo | null;
  rentals: VastInstance[];
  onNavigate: (view: View) => void;
  onOpenJobs: () => void;
};

const ENGINE_NAMES: Record<string, string> = {
  "seed-vc": "Seed-VC conversion",
  realtime: "Realtime streaming",
  rvc: "RVC voices and training",
  tts: "Text to speech",
  openvoice: "OpenVoice (fast, 6 languages)",
};

function greeting() {
  const hour = new Date().getHours();
  return hour < 5 ? "Working late" : hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
}

export function HomePage({ online, system: initial, rentals, onNavigate, onOpenJobs }: Props) {
  const launch = useLaunch();
  const live = useLive();
  const jobs = useJobs();
  const [system, setSystem] = useState<SystemInfo | null>(initial);
  const [load, setLoad] = useState<number[]>([]);
  const [account, setAccount] = useState<VastAccount | null>(null);
  const [now, setNow] = useState(() => Date.now() / 1000);

  useEffect(() => setSystem(initial), [initial]);

  // Live telemetry while the dashboard is open: every 3 seconds.
  useEffect(() => {
    if (!online) return;
    let stopped = false;
    const sample = async () => {
      try {
        const info = await workerSystem();
        if (stopped) return;
        setSystem(info);
        const gpu = info.gpus[0];
        if (gpu) {
          setLoad((values) => [...values, gpu.utilization_percent ?? 0].slice(-60));
        }
      } catch {
        // The sidebar reports connection problems; the dashboard keeps its last sample.
      }
    };
    void sample();
    const timer = window.setInterval(sample, 3000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [online]);

  useEffect(() => {
    vastAccount().then(setAccount).catch(() => undefined);
    const timer = window.setInterval(() => setNow(Date.now() / 1000), 5000);
    return () => window.clearInterval(timer);
  }, []);

  const gpu = system?.gpus[0];
  const vramPercent = gpu ? (Number(gpu.memory_used_mib) / (Number(gpu.memory_total_mib) || 1)) * 100 : null;
  const burnRate = rentals.reduce((sum, item) => sum + (item.pricePerHour ?? 0), 0);
  const spent = rentals.reduce(
    (sum, item) => sum + (item.pricePerHour && item.startDate ? (item.pricePerHour * Math.max(0, now - item.startDate)) / 3600 : 0),
    0,
  );
  const engines = Object.entries(system?.engines ?? {});
  const readyCount = engines.filter(([, engine]) => engine.status === "ready").length;
  const engineTotal = engines.filter(([name, engine]) => !(name === "openvoice" && engine.status === "unavailable")).length;
  const activeJobs = jobs.filter((job) => job.status === "queued" || job.status === "running");

  return (
    <div className="page wide">
      <div className="hero">
        <div className="hero-row">
          <div>
            <div className="eyebrow">{online ? (live ? "Live now" : "Ready") : launch.running ? "Launching" : "Welcome"}</div>
            <h1>
              {greeting()}. <span className="gradient-text">{online ? "Your voice studio is ready." : "Let's get a GPU."}</span>
            </h1>
            <p className="lede" style={{ marginBottom: 18 }}>
              {online
                ? `${gpu?.name ?? "GPU worker"} · ${readyCount}/${engineTotal || 4} engines ready · ${system?.voices ?? 0} voices`
                : launch.running
                  ? `Setting up ${launch.gpuName}. You can keep using the app while it installs.`
                  : "Rent a cloud GPU in one click, or run everything on this PC's own graphics card."}
            </p>
            <div className="row wrap">
              {online ? (
                <>
                  <button className="primary big" onClick={() => onNavigate("realtime")}>
                    <Icon name="live" /> {live ? "Open live session" : "Go live"}
                  </button>
                  <button className="secondary big" onClick={() => onNavigate("voice-to-voice")}>
                    <Icon name="convert" /> Convert a file
                  </button>
                </>
              ) : (
                <>
                  <button className="primary big" onClick={() => onNavigate("rent")}>
                    <Icon name="cloud" /> {launch.running ? "View launch progress" : "Rent a GPU"}
                  </button>
                  <button className="secondary big" onClick={() => onNavigate("local")}>
                    <Icon name="desktop" /> Use this PC
                  </button>
                </>
              )}
            </div>
          </div>
          <div className="hero-wave" aria-hidden="true">
            {Array.from({ length: 22 }, (_, index) => (
              <i
                key={index}
                style={{
                  height: `${18 + Math.abs(Math.sin(index * 0.7)) * 46}px`,
                  animationDelay: `${index * 0.07}s`,
                  animationPlayState: online || launch.running ? "running" : "paused",
                }}
              />
            ))}
          </div>
        </div>
      </div>

      <div className="grid-3">
        <div className="card">
          <div className="card-head">
            <span className="step"><Icon name="gpu" size={15} /></span>
            <div>
              <h2>GPU</h2>
              <p>{gpu ? `${gpu.name} · driver ${gpu.driver}` : "No worker connected"}</p>
            </div>
          </div>
          {gpu ? (
            <>
              <div className="row" style={{ justifyContent: "space-around", marginBottom: 14 }}>
                <Ring value={gpu.utilization_percent ?? null} label="load" />
                <Ring value={vramPercent} label="vram" />
                <Ring
                  value={gpu.temperature_c ?? null}
                  label="temp"
                  unit="°"
                  color={(gpu.temperature_c ?? 0) > 83 ? "var(--bad)" : (gpu.temperature_c ?? 0) > 75 ? "var(--warn)" : undefined}
                />
              </div>
              <div className="small muted" style={{ marginBottom: 4 }}>GPU load, last 3 minutes</div>
              <Sparkline values={load} max={100} />
              <div className="row small muted" style={{ marginTop: 6 }}>
                <span>{(Number(gpu.memory_used_mib) / 1024).toFixed(1)} / {(Number(gpu.memory_total_mib) / 1024).toFixed(0)} GB VRAM</span>
                <span className="spacer" />
                {gpu.power_watts != null && <span>{Math.round(gpu.power_watts)} W</span>}
              </div>
            </>
          ) : (
            <div className="empty">Connect a worker to see live GPU telemetry.</div>
          )}
        </div>

        <div className="card">
          <div className="card-head">
            <span className="step"><Icon name="bolt" size={15} /></span>
            <div>
              <h2>Engines</h2>
              <p>{system?.runtime?.kind === "native" ? "Native runtime" : online ? "Docker runtime" : "Not connected"}</p>
            </div>
          </div>
          {engines.length ? (
            <div className="stack">
              {engines.map(([name, engine]) => {
                // OpenVoice is optional: absent is not a fault.
                const optional = name === "openvoice" && engine.status === "unavailable";
                const tone = engine.status === "ready" ? "good" : engine.status === "warming" ? "warn" : optional ? undefined : "bad";
                return (
                  <div className="row" key={name}>
                    <span className={`status-dot ${tone ?? ""}`} />
                    <span style={{ flex: 1 }}>{ENGINE_NAMES[name] ?? name}</span>
                    <Badge tone={tone}>{optional ? "not installed" : engine.status}</Badge>
                  </div>
                );
              })}
              {system?.disk && (
                <div style={{ marginTop: 8 }}>
                  <Meter label="Worker disk" value={system.disk.used_gib} max={system.disk.total_gib} unit=" GB" />
                </div>
              )}
            </div>
          ) : (
            <div className="empty">Engines report here once a worker is connected.</div>
          )}
        </div>

        <div className="card">
          <div className="card-head">
            <span className="step"><Icon name="wallet" size={15} /></span>
            <div>
              <h2>Spend</h2>
              <p>{account?.linked ? "Vast.ai" : "Link Vast.ai on Rent GPU"}</p>
            </div>
          </div>
          <div className="grid-2" style={{ gap: 10 }}>
            <div className="kpi">
              <span className="kpi-label">Now</span>
              <span className="kpi-value" style={{ fontSize: 20 }}>{money(burnRate)}<small>/h</small></span>
            </div>
            <div className="kpi">
              <span className="kpi-label">This run</span>
              <span className="kpi-value" style={{ fontSize: 20 }}>{money(spent)}</span>
            </div>
            <div className="kpi" style={{ gridColumn: "1 / -1" }}>
              <span className="kpi-label">Credit left</span>
              <span className="kpi-value" style={{ fontSize: 20 }}>{money(account?.credit, 2)}</span>
              <span className="kpi-note">
                {account?.credit != null && burnRate > 0 ? `about ${duration((account.credit / burnRate) * 3600)} at this rate` : rentals.length ? "" : "nothing is billing"}
              </span>
            </div>
          </div>
        </div>
      </div>

      <div className="columns" style={{ gridTemplateColumns: "1.4fr 1fr" }}>
        <div className="card">
          <div className="card-head">
            <span className="step"><Icon name="sparkle" size={15} /></span>
            <div>
              <h2>Create</h2>
              <p>Everything runs on your worker; files never go to a third party.</p>
            </div>
          </div>
          <div className="quick-grid" style={{ gridTemplateColumns: "repeat(2, 1fr)" }}>
            {(
              [
                ["realtime", "live", "Realtime voice", "Speak through any voice in calls, streams and games."],
                ["voice-to-voice", "convert", "Voice to Voice", "Re-voice a recording at studio quality."],
                ["tts", "tts", "Text to Speech", "Type a script, hear it in any of your voices."],
                ["training", "training", "Train a voice", "Fine-tune an RVC model from your own recordings."],
              ] as [View, string, string, string][]
            ).map(([view, icon, title, text]) => (
              <button className="quick" key={view} onClick={() => onNavigate(view)} disabled={!online && view !== "training"}>
                <Icon name={icon} />
                <strong>{title}</strong>
                <span>{text}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="card">
          <div className="card-head">
            <span className="step"><Icon name="jobs" size={15} /></span>
            <div>
              <h2>Recent jobs</h2>
              <p>{activeJobs.length ? `${activeJobs.length} running` : "Nothing running"}</p>
            </div>
            <div className="actions">
              <button className="ghost small" onClick={onOpenJobs}>All jobs</button>
            </div>
          </div>
          {jobs.length === 0 ? (
            <div className="empty">Conversions, speech and training show up here.</div>
          ) : (
            jobs.slice(0, 5).map((job) => (
              <div className="job-row" key={job.id}>
                <div>
                  <strong style={{ fontSize: 12.5 }}>{job.kind === "tts" ? "Text to speech" : job.kind === "train" || job.kind === "training" ? "Training" : "Conversion"}</strong>
                  <div className="small muted">{job.engine} · {new Date(job.created_at).toLocaleTimeString()}</div>
                </div>
                <Badge tone={job.status === "succeeded" ? "good" : job.status === "failed" ? "bad" : "warn"}>{job.status}</Badge>
                {(job.status === "running" || job.status === "queued") && (
                  <div className="progress"><div style={{ width: `${Math.max(4, job.progress * 100)}%` }} /></div>
                )}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
