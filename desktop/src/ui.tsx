// Shared building blocks: icons, modal, toasts, meters, switch, stepper.

import React, { useEffect, useSyncExternalStore } from "react";

// ---------------------------------------------------------------- icons

const PATHS: Record<string, string> = {
  home: "M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z",
  live: "M12 15a3 3 0 0 0 3-3V6a3 3 0 1 0-6 0v6a3 3 0 0 0 3 3Zm6-3a6 6 0 0 1-12 0m6 6v3",
  voices: "M4 19V9m4 10V5m4 14v-8m4 8V7m4 12v-5",
  convert: "M4 7h13l-3-3m6 13H7l3 3",
  tts: "M4 6h16M9 6v13m6-7h5m-2.5 0v7",
  training: "M12 3 2 8l10 5 10-5-10-5Zm-6 7.5V16c0 1.7 2.7 3 6 3s6-1.3 6-3v-5.5",
  server: "M4 5h16v6H4zm0 8h16v6H4zm3-5h.01M7 16h.01",
  cloud: "M7 18a4 4 0 0 1-.6-7.96A6 6 0 0 1 18 9a4.5 4.5 0 0 1-.5 9z",
  desktop: "M3 5h18v11H3zm6 15h6m-3-4v4",
  settings: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm7.4-3a7.4 7.4 0 0 0-.1-1.2l2-1.6-2-3.4-2.4 1a7 7 0 0 0-2-1.2L14.5 3h-5l-.4 2.6a7 7 0 0 0-2 1.2l-2.4-1-2 3.4 2 1.6a7.4 7.4 0 0 0 0 2.4l-2 1.6 2 3.4 2.4-1a7 7 0 0 0 2 1.2l.4 2.6h5l.4-2.6a7 7 0 0 0 2-1.2l2.4 1 2-3.4-2-1.6c.1-.4.1-.8.1-1.2Z",
  search: "m21 21-4.3-4.3M11 18a7 7 0 1 1 0-14 7 7 0 0 1 0 14Z",
  bolt: "M13 2 4 14h7l-1 8 9-12h-7z",
  gpu: "M4 7h16v10H4zM8 7V4m4 3V4m4 3V4M8 20v-3m4 3v-3m4 3v-3M8 11h8v2H8z",
  play: "M7 5v14l11-7z",
  stop: "M6 6h12v12H6z",
  trash: "M4 7h16M10 11v6m4-6v6M6 7l1 13h10l1-13M9 7V4h6v3",
  logs: "M5 4h14v16H5zM8 8h8M8 12h8M8 16h5",
  plug: "M9 2v6m6-6v6M6 8h12v3a6 6 0 0 1-12 0zm6 9v5",
  check: "m5 12 5 5L20 7",
  x: "M6 6l12 12M18 6 6 18",
  refresh: "M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7",
  folder: "M3 6a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z",
  drive: "M3 13h18l-2-8H5zM3 13v5h18v-5M17 16h.01",
  shield: "M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6z",
  wallet: "M3 7h15a3 3 0 0 1 3 3v8H3zm0 0 12-4v4M17 13h.01",
  clock: "M12 7v5l3 2m6-2a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z",
  star: "m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z",
  sun: "M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10Zm0-15v2m0 16v2M4.2 4.2l1.4 1.4m12.8 12.8 1.4 1.4M2 12h2m16 0h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4",
  moon: "M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5Z",
  jobs: "M4 6h16M4 12h10M4 18h7m9-3 2 2-4 4-2-2",
  download: "M12 3v12m-5-5 5 5 5-5M4 21h16",
  globe: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm-9-9h18M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18Z",
  sparkle: "M12 3v4m0 10v4M3 12h4m10 0h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6",
};

export function Icon({ name, size }: { name: keyof typeof PATHS | string; size?: number }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size ?? 18}
      height={size ?? 18}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={PATHS[name] ?? PATHS.sparkle} />
    </svg>
  );
}

export function BrandMark({ live = false }: { live?: boolean }) {
  return (
    <span className={`brand-mark ${live ? "live" : ""}`} aria-hidden="true">
      <i />
      <i />
      <i />
      <i />
    </span>
  );
}

// ---------------------------------------------------------------- toasts

export type Tone = "good" | "warn" | "bad" | "info";
type Toast = { id: number; tone: Tone; title: string; body?: string };

let toasts: Toast[] = [];
let nextToast = 1;
const toastListeners = new Set<() => void>();
const notifyToasts = () => toastListeners.forEach((listener) => listener());

export function toast(tone: Tone, title: string, body?: string, ms = 6000) {
  const id = nextToast++;
  toasts = [...toasts, { id, tone, title, body }].slice(-5);
  notifyToasts();
  window.setTimeout(() => dismissToast(id), ms);
}

function dismissToast(id: number) {
  toasts = toasts.filter((item) => item.id !== id);
  notifyToasts();
}

export function ToastStack() {
  const items = useSyncExternalStore(
    (listener) => {
      toastListeners.add(listener);
      return () => toastListeners.delete(listener);
    },
    () => toasts,
  );
  return (
    <div className="toast-stack" role="status" aria-live="polite">
      {items.map((item) => (
        <div className="toast" key={item.id}>
          <span className={`status-dot ${item.tone === "info" ? "" : item.tone}`} />
          <div>
            <strong>{item.title}</strong>
            {item.body && <p>{item.body}</p>}
          </div>
          <button className="icon-btn" style={{ width: 24, height: 24 }} onClick={() => dismissToast(item.id)} aria-label="Dismiss">
            <Icon name="x" size={12} />
          </button>
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- modal

export function Modal({
  children,
  onClose,
  wide = false,
}: {
  children: React.ReactNode;
  onClose: () => void;
  wide?: boolean;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className={`modal ${wide ? "wide" : ""}`} role="dialog" aria-modal="true">
        {children}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- data display

export function Meter({ label, value, max, unit = "", digits = 0 }: { label: string; value: number | null | undefined; max: number; unit?: string; digits?: number }) {
  const ratio = value == null || max <= 0 ? 0 : Math.min(1, Math.max(0, value / max));
  const tone = ratio > 0.92 ? "bad" : ratio > 0.8 ? "warn" : "";
  return (
    <div className="meter">
      <div className="meter-head">
        <span>{label}</span>
        <strong>{value == null ? "—" : `${value.toFixed(digits)}${unit}`}</strong>
      </div>
      <div className="meter-track">
        <div className={`meter-fill ${tone}`} style={{ width: `${ratio * 100}%` }} />
      </div>
    </div>
  );
}

export function Ring({ value, label, color, unit = "%" }: { value: number | null | undefined; label: string; color?: string; unit?: string }) {
  const ratio = value == null ? 0 : Math.min(1, Math.max(0, value / 100));
  const radius = 31;
  const circumference = 2 * Math.PI * radius;
  return (
    <div className="ring">
      <svg width="74" height="74" viewBox="0 0 74 74">
        <defs>
          <linearGradient id="ring-gradient" x1="0" x2="1" y1="0" y2="1">
            <stop offset="0%" stopColor="#8d7dff" />
            <stop offset="100%" stopColor="#2dd4bf" />
          </linearGradient>
        </defs>
        <circle cx="37" cy="37" r={radius} fill="none" stroke="var(--surface-3)" strokeWidth="7" />
        <circle
          cx="37"
          cy="37"
          r={radius}
          fill="none"
          stroke={color ?? "url(#ring-gradient)"}
          strokeWidth="7"
          strokeLinecap="round"
          strokeDasharray={`${circumference * ratio} ${circumference}`}
          style={{ transition: "stroke-dasharray 0.6s ease" }}
        />
      </svg>
      <div className="ring-label">
        <div>
          {value == null ? "—" : `${Math.round(value)}${unit}`}
          <small>{label}</small>
        </div>
      </div>
    </div>
  );
}

export function Sparkline({ values, max }: { values: number[]; max?: number }) {
  const width = 240;
  const height = 44;
  if (values.length < 2) return <svg className="sparkline" viewBox={`0 0 ${width} ${height}`} />;
  const top = max ?? Math.max(1, ...values);
  const step = width / (values.length - 1);
  const points = values.map((value, index) => `${(index * step).toFixed(1)},${(height - 3 - (Math.min(value, top) / top) * (height - 6)).toFixed(1)}`);
  return (
    <svg className="sparkline" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none">
      <defs>
        <linearGradient id="spark-fill" x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor="#8d7dff" stopOpacity="0.35" />
          <stop offset="100%" stopColor="#8d7dff" stopOpacity="0" />
        </linearGradient>
      </defs>
      <polygon points={`0,${height} ${points.join(" ")} ${width},${height}`} fill="url(#spark-fill)" />
      <polyline points={points.join(" ")} fill="none" stroke="#8d7dff" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

export function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (value: boolean) => void; label: React.ReactNode; disabled?: boolean }) {
  return (
    <label className="switch">
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
      <span className="track" />
      <span>{label}</span>
    </label>
  );
}

export type StepView = { key: string; title: string; state: "pending" | "active" | "done" | "failed" | "skipped"; detail?: string };

export function Stepper({ steps }: { steps: StepView[] }) {
  return (
    <div className="stepper">
      {steps.map((step, index) => (
        <div className={`stepper-item ${step.state}`} key={step.key}>
          <div className="stepper-icon">
            {step.state === "done" ? (
              <Icon name="check" size={14} />
            ) : step.state === "failed" ? (
              <Icon name="x" size={13} />
            ) : step.state === "active" ? (
              <span className="spinner" />
            ) : (
              index + 1
            )}
          </div>
          <div>
            <div className="stepper-title">{step.title}</div>
            {step.detail && <div className="stepper-detail">{step.detail}</div>}
          </div>
        </div>
      ))}
    </div>
  );
}

export function Badge({ tone, children, dot }: { tone?: Tone | "accent"; children: React.ReactNode; dot?: boolean }) {
  return (
    <span className={`badge ${tone ?? ""}`}>
      {dot && <span className={`status-dot ${tone === "accent" || tone === "info" ? "" : (tone ?? "")}`} />}
      {children}
    </span>
  );
}

export const money = (value: number | null | undefined, digits?: number) =>
  value == null || Number.isNaN(value) ? "—" : `$${value.toFixed(digits ?? (Math.abs(value) < 1 ? 3 : 2))}`;

export function duration(seconds: number) {
  if (seconds < 90) return `${Math.round(seconds)}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}
