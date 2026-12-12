import React from "react";
import "./devmock";
import { createRoot } from "react-dom/client";
import { listen } from "@tauri-apps/api/event";
import type { ServerInput, SystemInfo, VastInstance } from "./api";
import { appExit, vastInstances, vastSetActive, workerSystem } from "./api";
import { ServerPage } from "./pages/ServerPage";
import { VoicesPage } from "./pages/VoicesPage";
import { VoiceToVoicePage } from "./pages/VoiceToVoicePage";
import { RealtimePage } from "./pages/RealtimePage";
import { TtsPage } from "./pages/TtsPage";
import { TrainingPage } from "./pages/TrainingPage";
import { SettingsPage } from "./pages/SettingsPage";
import { RentGpuPage } from "./pages/RentGpuPage";
import { LocalPage } from "./pages/LocalPage";
import { HomePage } from "./pages/HomePage";
import { setJobScope, useJobs } from "./jobStore";
import { useLaunch } from "./rental";
import { CommandPalette, JobsDrawer, Wizard } from "./shell";
import type { PaletteAction } from "./shell";
import { BrandMark, Icon, Meter, Modal, ToastStack, money, toast } from "./ui";
import { useLive } from "./voiceMeta";
import "./style.css";

type View = "home" | "realtime" | "voices" | "tts" | "voice-to-voice" | "training" | "server" | "rent" | "local" | "settings";

const defaultServer: ServerInput = { host: "", port: 22, username: "", keyPath: "", repository: "" };

const storageKey = "cloud-voice-server";
const rentalKey = "cloud-voice-active-rental";
const themeKey = "cloud-voice-theme";
const onboardedKey = "cloud-voice-onboarded";

// Jobs used to be stored under one global key and could be polled against the
// wrong worker. They are now stored per worker; drop the unscoped leftovers.
localStorage.removeItem("cloud-voice-jobs");

function loadServer(): ServerInput {
  try {
    return { ...defaultServer, ...JSON.parse(localStorage.getItem(storageKey) ?? "{}") };
  } catch {
    return defaultServer;
  }
}

function applyTheme(theme: "dark" | "light") {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem(themeKey, theme);
}
applyTheme(localStorage.getItem(themeKey) === "light" ? "light" : "dark");

const NAVIGATION: { group: string; items: { key: View; label: string; icon: string }[] }[] = [
  {
    group: "Live",
    items: [
      { key: "home", label: "Home", icon: "home" },
      { key: "realtime", label: "Realtime", icon: "live" },
    ],
  },
  {
    group: "Studio",
    items: [
      { key: "voices", label: "Voice library", icon: "voices" },
      { key: "voice-to-voice", label: "Voice to Voice", icon: "convert" },
      { key: "tts", label: "Text to Speech", icon: "tts" },
      { key: "training", label: "Training", icon: "training" },
    ],
  },
  {
    group: "Compute",
    items: [
      { key: "rent", label: "Rent GPU", icon: "cloud" },
      { key: "local", label: "This PC", icon: "desktop" },
      { key: "server", label: "My server", icon: "server" },
    ],
  },
  { group: "App", items: [{ key: "settings", label: "Settings", icon: "settings" }] },
];

function App() {
  const [view, setView] = React.useState<View>("home");
  const [server, setServerState] = React.useState<ServerInput>(loadServer);
  const [online, setOnline] = React.useState(false);
  const [system, setSystem] = React.useState<SystemInfo | null>(null);
  const [voiceCount, setVoiceCount] = React.useState(0);
  const [degraded, setDegraded] = React.useState(false);
  const [theme, setTheme] = React.useState<"dark" | "light">(() => (document.documentElement.dataset.theme === "light" ? "light" : "dark"));
  const [activeRental, setActiveRentalState] = React.useState<number | null>(() => Number(localStorage.getItem(rentalKey)) || null);
  const [rentals, setRentals] = React.useState<VastInstance[]>([]);
  const [closing, setClosing] = React.useState(false);
  const [quitting, setQuitting] = React.useState(false);
  const [wizard, setWizard] = React.useState(() => !localStorage.getItem(onboardedKey) && !loadServer().host);
  const [palette, setPalette] = React.useState(false);
  const [jobsOpen, setJobsOpen] = React.useState(false);
  const [realtimeMounted, setRealtimeMounted] = React.useState(false);
  const realtimeMountedRef = React.useRef(false);
  React.useEffect(() => {
    if (view === "realtime") setRealtimeMounted(true);
  }, [view]);
  React.useEffect(() => {
    realtimeMountedRef.current = realtimeMounted;
  }, [realtimeMounted]);
  const failures = React.useRef(0);
  const launch = useLaunch();
  const live = useLive();
  const jobs = useJobs();
  const activeJobs = jobs.filter((job) => job.status === "queued" || job.status === "running").length;

  React.useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPalette((open) => !open);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const finishWizard = (choice?: View) => {
    localStorage.setItem(onboardedKey, "1");
    setWizard(false);
    if (choice) setView(choice);
  };

  const setServer = (next: ServerInput) => {
    setServerState(next);
    localStorage.setItem(storageKey, JSON.stringify(next));
  };

  const setActiveRental = (id: number | null) => {
    setActiveRentalState(id);
    if (id) localStorage.setItem(rentalKey, String(id));
    else localStorage.removeItem(rentalKey);
  };

  const refresh = React.useCallback(async () => {
    try {
      const info = await workerSystem();
      failures.current = 0;
      setDegraded(false);
      setSystem(info);
      setVoiceCount(info.voices);
      setOnline(true);
    } catch {
      // Services restart during an install, so one failed poll is expected.
      // Only give up after several in a row, keeping the last known status.
      failures.current += 1;
      if (failures.current >= 3) {
        setOnline(false);
        setSystem(null);
        setDegraded(false);
      } else {
        setDegraded(true);
      }
    }
  }, []);

  React.useEffect(() => {
    if (!online) return;
    const timer = window.setInterval(refresh, 15000);
    return () => window.clearInterval(timer);
  }, [online, refresh]);

  // Rentals billing right now, for the top bar and the quit prompt.
  const refreshRentals = React.useCallback(() => {
    vastInstances()
      .then((items) => setRentals(items.filter((item) => item.ours && item.status !== "exited" && item.status !== "stopped")))
      .catch(() => undefined);
  }, []);
  React.useEffect(() => {
    refreshRentals();
    const timer = window.setInterval(refreshRentals, 60000);
    return () => window.clearInterval(timer);
  }, [refreshRentals]);

  React.useEffect(() => {
    const unlisten = [
      listen("confirm-close", () => setClosing(true)),
      // Before the Realtime page has been opened, a tray action opens it first.
      listen("tray-toggle-live", () => {
        if (!realtimeMountedRef.current) setView("realtime");
      }),
      listen<{ instanceId: number; reason: string }>("rental-guard", (event) => {
        toast("warn", `Stopped rental #${event.payload.instanceId}`, `The cost guard stopped it because ${event.payload.reason}.`, 15000);
        setActiveRental(null);
        setOnline(false);
        setSystem(null);
        refreshRentals();
      }),
    ];
    return () => unlisten.forEach((promise) => void promise.then((stop) => stop()));
  }, [refreshRentals]);

  const connected = (scope: string) => {
    setJobScope(scope);
    void refresh();
  };

  // Browser preview only: lets the mocked backend show the connected state.
  if (import.meta.env.DEV) (window as unknown as Record<string, unknown>).__devConnect = () => connected("dev");

  const burnRate = rentals.reduce((sum, item) => sum + (item.pricePerHour ?? 0), 0);
  const gpu = system?.gpus[0];
  const memoryUsed = gpu ? Number(gpu.memory_used_mib) / 1024 : null;
  const memoryTotal = gpu ? Number(gpu.memory_total_mib) / 1024 : 0;
  const current = NAVIGATION.flatMap((section) => section.items).find((item) => item.key === view);
  const toggleTheme = () => {
    const next = theme === "dark" ? "light" : "dark";
    setTheme(next);
    applyTheme(next);
  };
  const paletteActions: PaletteAction[] = [
    ...NAVIGATION.flatMap((section) => section.items).map((item) => ({
      id: `go-${item.key}`,
      label: `Go to ${item.label}`,
      icon: item.icon,
      hint: sectionHint(item.key),
      run: () => setView(item.key),
    })),
    { id: "jobs", label: "Show jobs", icon: "jobs", hint: activeJobs ? `${activeJobs} running` : undefined, run: () => setJobsOpen(true) },
    { id: "theme", label: theme === "dark" ? "Switch to light theme" : "Switch to dark theme", icon: theme === "dark" ? "sun" : "moon", run: toggleTheme },
    { id: "rent", label: "Rent a GPU", icon: "bolt", run: () => setView("rent") },
    { id: "wizard", label: "Show the welcome guide", icon: "sparkle", run: () => setWizard(true) },
  ];

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <BrandMark live={launch.running || live} />
          <span>
            Cloud Voice <strong>Studio</strong>
            <small>{online ? (system?.runtime?.kind === "native" ? "native worker" : "worker online") : "no worker"}</small>
          </span>
        </div>
        <button className="search-trigger" onClick={() => setPalette(true)}>
          <Icon name="search" size={14} /> Jump to… <kbd>Ctrl K</kbd>
        </button>
        <nav>
          {NAVIGATION.map((section) => (
            <div className="nav-group" key={section.group}>
              <span className="nav-group-label">{section.group}</span>
              {section.items.map((item) => (
                <button key={item.key} className={`nav-item ${view === item.key ? "active" : ""}`} onClick={() => setView(item.key)}>
                  <Icon name={item.icon} />
                  <span>{item.label}</span>
                  {item.key === "voices" && voiceCount > 0 && <span className="count">{voiceCount}</span>}
                  {item.key === "rent" && launch.running && <span className="spinner" style={{ marginLeft: "auto", width: 11, height: 11 }} />}
                  {item.key === "realtime" && live && <span className="live-dot" title="Live" />}
                </button>
              ))}
            </div>
          ))}
        </nav>
        <div className="worker-card">
          <div className="worker-card-head">
            <span className={`status-dot ${online ? (degraded ? "warn" : "good") : ""}`} />
            {online ? (degraded ? "Reconnecting…" : "Worker connected") : "Worker offline"}
          </div>
          <div className="muted">
            {online
              ? gpu?.name ?? "GPU worker"
              : launch.running
                ? "launching a rental…"
                : server.host
                  ? `last used: ${server.host}`
                  : "rent, run locally or add a server"}
          </div>
          {online && gpu && (
            <>
              <Meter label="VRAM" value={memoryUsed} max={memoryTotal} unit=" GB" digits={1} />
              {gpu.utilization_percent != null && <div style={{ marginTop: 8 }}><Meter label="GPU load" value={gpu.utilization_percent} max={100} unit="%" /></div>}
            </>
          )}
          {!online && !launch.running && (
            <button className="primary small" onClick={() => setView("rent")}><Icon name="bolt" size={13} /> Get a GPU</button>
          )}
        </div>
      </aside>

      <main className="content">
        <header className="topbar">
          <div className="crumbs">
            <Icon name={current?.icon ?? "home"} size={16} />
            <strong>{current?.label}</strong>
          </div>
          <div className="topbar-right">
            {burnRate > 0 && (
              <button className="topbar-pill money" onClick={() => setView("rent")} title="Rentals billing now">
                <Icon name="wallet" size={13} /> <strong>{money(burnRate)}/h</strong> {rentals.length} running
              </button>
            )}
            {online && gpu && (
              <span className="topbar-pill">
                <Icon name="gpu" size={13} /> <strong>{gpu.name}</strong>
                {gpu.temperature_c != null && <span>{Math.round(gpu.temperature_c)}°C</span>}
              </span>
            )}
            <span className="topbar-pill"><Icon name="voices" size={13} /> <strong>{voiceCount}</strong> voices</span>
            <button className="topbar-pill" onClick={() => setJobsOpen(true)} title="Jobs">
              {activeJobs ? <span className="spinner" style={{ width: 11, height: 11 }} /> : <Icon name="jobs" size={13} />}
              <strong>{activeJobs || jobs.length}</strong> {activeJobs ? "running" : "jobs"}
            </button>
            <button className="icon-btn" title={theme === "dark" ? "Light theme" : "Dark theme"} onClick={toggleTheme}>
              <Icon name={theme === "dark" ? "sun" : "moon"} />
            </button>
          </div>
        </header>

        <div className="scroll">
          {view === "home" && (
            <HomePage online={online} system={system} rentals={rentals} onNavigate={(next) => setView(next)} onOpenJobs={() => setJobsOpen(true)} />
          )}
          {view === "server" && (
            <ServerPage
              server={server}
              setServer={setServer}
              online={online}
              system={system}
              onConnected={(connectedServer) => {
                setActiveRental(null);
                connected(`${connectedServer.username}@${connectedServer.host}:${connectedServer.port}`);
              }}
              onDisconnected={() => {
                setJobScope(null);
                setActiveRental(null);
                setOnline(false);
                setSystem(null);
              }}
            />
          )}
          {view === "rent" && (
            <RentGpuPage
              repository={server.repository}
              online={online}
              activeRental={activeRental}
              onConnected={(target, info, instanceId) => {
                setServer({ ...server, ...target });
                setActiveRental(instanceId);
                setSystem(info);
                connected(`${target.username}@${target.host}:${target.port}`);
                refreshRentals();
                toast("good", "GPU connected", `${info.gpus[0]?.name ?? "Your rental"} is ready to use.`);
              }}
              onRentalGone={(instanceId) => {
                if (activeRental === instanceId) {
                  setActiveRental(null);
                  setOnline(false);
                  setSystem(null);
                  setJobScope(null);
                }
                refreshRentals();
              }}
              onOpenRealtime={() => setView("realtime")}
            />
          )}
          {view === "local" && (
            <LocalPage
              repository={server.repository}
              online={online}
              onConnected={() => {
                setActiveRental(null);
                void vastSetActive(null);
                connected("local@wsl");
              }}
            />
          )}
          {view === "voices" && <VoicesPage online={online} onCountChange={setVoiceCount} />}
          {view === "voice-to-voice" && <VoiceToVoicePage online={online} />}
          {realtimeMounted && (
            // Kept mounted once opened: unmounting would cut a live session's audio.
            <div style={{ display: view === "realtime" ? undefined : "none" }}>
              <RealtimePage online={online} visible={view === "realtime"} />
            </div>
          )}
          {view === "tts" && <TtsPage online={online} />}
          {view === "training" && <TrainingPage online={online} onVoicesChanged={refresh} />}
          {view === "settings" && <SettingsPage online={online} system={system} onRestored={refresh} />}
        </div>
      </main>

      <ToastStack />
      {wizard && <Wizard onChoose={(choice) => finishWizard(choice)} onSkip={() => finishWizard()} />}
      {palette && <CommandPalette actions={paletteActions} onClose={() => setPalette(false)} />}
      {jobsOpen && <JobsDrawer onClose={() => setJobsOpen(false)} />}

      {closing && (
        <Modal onClose={() => setClosing(false)}>
          <h2>A rented GPU is still running</h2>
          <p className="muted">
            {rentals.length || 1} machine{rentals.length === 1 ? "" : "s"} still billing
            {burnRate > 0 ? ` at ${money(burnRate)}/hour` : ""}. Closing the app does not stop them, and the cost guard
            only runs while the app is open.
          </p>
          <div className="actions">
            <button className="ghost" onClick={() => setClosing(false)}>Cancel</button>
            <button className="secondary" disabled={quitting} onClick={() => void appExit(false)}>Keep running and quit</button>
            <button
              className="primary"
              disabled={quitting}
              onClick={() => {
                setQuitting(true);
                appExit(true).catch((error) => {
                  setQuitting(false);
                  toast("bad", "Could not stop the rentals", String(error), 12000);
                });
              }}
            >
              {quitting ? <span className="spinner" /> : <Icon name="stop" size={14} />} Stop them and quit
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

function sectionHint(view: View): string | undefined {
  return NAVIGATION.find((section) => section.items.some((item) => item.key === view))?.group;
}

createRoot(document.getElementById("root")!).render(<App />);
