// App-wide overlays: first-run wizard, command palette and the jobs drawer.

import { useEffect, useMemo, useRef, useState } from "react";
import { clearJob, useJobs } from "./jobStore";
import { Badge, BrandMark, Icon } from "./ui";

export type PaletteAction = { id: string; label: string; icon: string; hint?: string; run: () => void };

export function Wizard({ onChoose, onSkip }: { onChoose: (choice: "rent" | "local" | "server") => void; onSkip: () => void }) {
  return (
    <div className="wizard">
      <div className="wizard-card">
        <div style={{ display: "flex", justifyContent: "center", marginBottom: 30 }}>
          <div style={{ transform: "scale(1.7)" }}>
            <BrandMark live />
          </div>
        </div>
        <div className="eyebrow">Welcome to Cloud Voice Studio</div>
        <h1>
          Every voice runs on a GPU. <span className="gradient-text">Where's yours?</span>
        </h1>
        <p className="lede" style={{ margin: "0 auto", maxWidth: "56ch" }}>
          Pick one now; you can switch at any time. Your voices move with you through backups.
        </p>
        <div className="wizard-options">
          <button className="wizard-option" onClick={() => onChoose("rent")}>
            <Icon name="cloud" />
            <strong>Rent a cloud GPU</strong>
            <span>One click on Vast.ai, from about $0.20 an hour. The app sets everything up and can stop it when you're idle.</span>
            <Badge tone="accent">Fastest start</Badge>
          </button>
          <button className="wizard-option" onClick={() => onChoose("local")}>
            <Icon name="desktop" />
            <strong>Use this PC</strong>
            <span>Run on your own NVIDIA graphics card. No hourly cost; install onto any drive, external ones included.</span>
            <Badge tone="good">Free to run</Badge>
          </button>
          <button className="wizard-option" onClick={() => onChoose("server")}>
            <Icon name="server" />
            <strong>My own server</strong>
            <span>A Linux GPU machine you reach over SSH. The app installs and updates the worker for you.</span>
            <Badge>Advanced</Badge>
          </button>
        </div>
        <button className="ghost" onClick={onSkip}>I'll decide later</button>
      </div>
    </div>
  );
}

export function CommandPalette({ actions, onClose }: { actions: PaletteAction[]; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const matches = useMemo(() => {
    const text = query.trim().toLowerCase();
    if (!text) return actions;
    return actions
      .map((action) => {
        const label = action.label.toLowerCase();
        // Words in order, so "rent" and "rg" (Rent GPU) both find it.
        const initials = label.split(/\s+/).map((word) => word[0]).join("");
        const score = label.startsWith(text) ? 3 : label.includes(text) ? 2 : initials.startsWith(text) ? 1 : 0;
        return { action, score };
      })
      .filter((entry) => entry.score > 0)
      .sort((left, right) => right.score - left.score)
      .map((entry) => entry.action);
  }, [actions, query]);

  useEffect(() => setIndex(0), [query]);
  useEffect(() => {
    listRef.current?.querySelector(".palette-item.on")?.scrollIntoView({ block: "nearest" });
  }, [index]);

  const choose = (action: PaletteAction | undefined) => {
    if (!action) return;
    onClose();
    action.run();
  };

  return (
    <div className="modal-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className="palette" role="dialog" aria-label="Command palette">
        <input
          autoFocus
          placeholder="Type a command or page…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              setIndex((current) => Math.min(matches.length - 1, current + 1));
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              setIndex((current) => Math.max(0, current - 1));
            } else if (event.key === "Enter") {
              choose(matches[index]);
            } else if (event.key === "Escape") {
              onClose();
            }
          }}
        />
        <div className="palette-list" ref={listRef}>
          {matches.length === 0 && <div className="empty" style={{ margin: 8 }}>No matching command.</div>}
          {matches.map((action, position) => (
            <button
              key={action.id}
              className={`palette-item ${position === index ? "on" : ""}`}
              onMouseEnter={() => setIndex(position)}
              onClick={() => choose(action)}
            >
              <Icon name={action.icon} />
              {action.label}
              {action.hint && <small>{action.hint}</small>}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

const KIND_LABELS: Record<string, string> = {
  convert: "Conversion",
  conversion: "Conversion",
  tts: "Text to speech",
  train: "Training",
  training: "Training",
};

export function JobsDrawer({ onClose }: { onClose: () => void }) {
  const jobs = useJobs();
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const finished = jobs.filter((job) => job.status === "succeeded" || job.status === "failed");
  return (
    <>
      <div className="modal-backdrop" style={{ background: "transparent", backdropFilter: "none" }} onMouseDown={onClose} />
      <aside className="drawer" style={{ zIndex: 51 }}>
        <div className="drawer-head">
          <Icon name="jobs" />
          <strong>Jobs</strong>
          <span className="spacer" />
          {finished.length > 0 && (
            <button className="ghost small" onClick={() => finished.forEach((job) => clearJob(job.id))}>Clear finished</button>
          )}
          <button className="icon-btn" onClick={onClose} aria-label="Close"><Icon name="x" size={14} /></button>
        </div>
        <div className="drawer-body">
          {jobs.length === 0 && <div className="empty">No jobs on this worker yet.</div>}
          {jobs.map((job) => (
            <div className="job-row" key={job.id}>
              <div>
                <strong style={{ fontSize: 13 }}>{KIND_LABELS[job.kind] ?? job.kind}</strong>
                <div className="small muted">
                  {job.engine} · {new Date(job.created_at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}
                </div>
                {job.metrics?.realtime_factor != null && (
                  <div className="small dim">
                    {job.metrics.audio_seconds != null ? `${job.metrics.audio_seconds.toFixed(1)}s of audio · ` : ""}
                    {job.metrics.realtime_factor.toFixed(2)}× realtime
                  </div>
                )}
                {job.error && <div className="small" style={{ color: "var(--bad)", marginTop: 4 }}>{job.error}</div>}
              </div>
              <Badge tone={job.status === "succeeded" ? "good" : job.status === "failed" ? "bad" : "warn"} dot>{job.status}</Badge>
              {(job.status === "running" || job.status === "queued") && (
                <div className={`progress ${job.status === "queued" ? "indeterminate" : ""}`}>
                  <div style={{ width: `${Math.max(3, job.progress * 100)}%` }} />
                </div>
              )}
            </div>
          ))}
        </div>
      </aside>
    </>
  );
}
