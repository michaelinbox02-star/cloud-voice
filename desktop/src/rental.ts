// One-click rental: rent → boot → SSH → install → connect → models → restore.
//
// The pipeline lives outside React so it keeps running when the user switches
// pages, and every step says what it is waiting for. The old flow handed the
// user an SSH address before the machine accepted connections; this one only
// connects once SSH has actually answered.

import { useSyncExternalStore } from "react";
import type { RentalMode, ServerInput, SshEndpoint, SystemInfo, VastInstance, VastOffer } from "./api";
import {
  connectWorker,
  deployReattach,
  deployStart,
  deployStatus,
  forgetHostKey,
  latestAutoBackup,
  probeSsh,
  restoreBackup,
  vastAttachKey,
  vastInstanceAction,
  vastInstanceLogs,
  vastInstances,
  vastRent,
  vastSetActive,
  workerRemoteState,
  workerSystem,
} from "./api";

export const DEFAULT_REPOSITORY = "https://github.com/michaelinbox02-star/cloud-voice";

export type StepKey = "rent" | "boot" | "ssh" | "install" | "connect" | "models" | "restore";
export type StepState = "pending" | "active" | "done" | "failed" | "skipped";

export const STEP_LABELS: Record<StepKey, string> = {
  rent: "Rent machine",
  boot: "Boot",
  ssh: "SSH ready",
  install: "Install worker",
  connect: "Connect",
  models: "Load models",
  restore: "Restore voices",
};

export const STEP_ORDER: StepKey[] = ["rent", "boot", "ssh", "install", "connect", "models", "restore"];

export type LaunchState = {
  running: boolean;
  instanceId: number | null;
  gpuName: string;
  mode: RentalMode;
  startedAt: number;
  steps: Record<StepKey, { state: StepState; detail: string }>;
  log: string;
  /** Tail of the server-side installer log. */
  installLog: string;
  error: string | null;
  finished: boolean;
};

export type LaunchCallbacks = {
  repository: string;
  autoRestore: boolean;
  onConnected: (server: ServerInput, system: SystemInfo, instanceId: number) => void;
};

const idle = (): LaunchState => ({
  running: false,
  instanceId: null,
  gpuName: "",
  mode: "container",
  startedAt: 0,
  steps: Object.fromEntries(STEP_ORDER.map((key) => [key, { state: "pending", detail: "" }])) as LaunchState["steps"],
  log: "",
  installLog: "",
  error: null,
  finished: false,
});

let state: LaunchState = idle();
let cancelled = false;
const listeners = new Set<() => void>();

function emit(next: Partial<LaunchState>) {
  state = { ...state, ...next };
  listeners.forEach((listener) => listener());
}

function setStep(key: StepKey, stepState: StepState, detail = "") {
  emit({ steps: { ...state.steps, [key]: { state: stepState, detail } } });
}

function note(line: string) {
  const stamp = new Date().toLocaleTimeString();
  const log = `${state.log}[${stamp}] ${line}\n`;
  emit({ log: log.length > 60000 ? log.slice(-60000) : log });
}

export function useLaunch(): LaunchState {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => state,
  );
}

export function cancelLaunch() {
  cancelled = true;
}

export function resetLaunch() {
  if (!state.running) {
    state = idle();
    listeners.forEach((listener) => listener());
  }
}

const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

class Cancelled extends Error {}

async function wait(ms: number) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (cancelled) throw new Cancelled("Stopped by you. The machine keeps running; stop or destroy it below.");
    await sleep(Math.min(500, until - Date.now()));
  }
}

function minutes(ms: number) {
  return `${Math.max(1, Math.round(ms / 60000))} min`;
}

/** Vast's relay and fresh hosts refuse connections for a minute or two
 * while the machine starts; say so instead of echoing a raw SSH error. */
function describeSshWait(message: string) {
  const first = message.split("\n")[0];
  if (/banner exchange|UNKNOWN port|Connection refused|Connection reset|timed out|No route/i.test(first)) {
    return "not accepting connections yet (normal while the machine starts); retrying";
  }
  return first;
}

/** Lines every SSH login prints on Vast; they are not part of the install. */
const BANNER = /^(Welcome to vast\.ai|Have fun!|.*double check your ssh key)/;

function cleanInstallLog(log: string) {
  return log
    .split("\n")
    .filter((line) => !BANNER.test(line.trim()))
    .join("\n");
}

/** Ways in, best first: the direct port, then Vast's relay. */
function endpointsOf(instance: VastInstance): SshEndpoint[] {
  return instance.endpoints.length
    ? instance.endpoints
    : instance.sshHost && instance.sshPort
      ? [{ host: instance.sshHost, port: instance.sshPort, kind: "direct" }]
      : [];
}

async function waitForBoot(instanceId: number, mode: RentalMode): Promise<VastInstance> {
  const limit = (mode === "vm" ? 40 : 25) * 60_000;
  const began = Date.now();
  let lastStatus = "";
  while (Date.now() - began < limit) {
    const instance = (await vastInstances().catch(() => [] as VastInstance[])).find((item) => item.id === instanceId);
    if (instance) {
      const status = `${instance.status}${instance.statusMessage ? ` — ${instance.statusMessage}` : ""}`;
      if (status !== lastStatus) {
        note(`Vast status: ${status}`);
        lastStatus = status;
      }
      setStep("boot", "active", `${instance.status} · ${minutes(Date.now() - began)}`);
      if (instance.status === "running" && endpointsOf(instance).length) return instance;
      if (["exited", "offline"].includes(instance.status) && instance.intendedStatus === "stopped") {
        throw new Error("The machine was stopped while booting.");
      }
    } else if (Date.now() - began > 120_000) {
      throw new Error("The rental no longer exists. The host may have cancelled it; pick another offer.");
    }
    await wait(8000);
  }
  const logs = await vastInstanceLogs(instanceId).catch(() => "");
  if (logs) note(`Vast boot log (tail):\n${logs.slice(-3000)}`);
  throw new Error(
    `The machine did not finish booting within ${minutes(limit)}. Its boot log is in the details; destroy it and pick another host.`,
  );
}

async function waitForSsh(instanceId: number, instance: VastInstance, base: Omit<ServerInput, "host" | "port">) {
  const began = Date.now();
  let attachedAgain = false;
  let attempt = 0;
  let current = instance;
  while (Date.now() - began < 12 * 60_000) {
    attempt += 1;
    for (const endpoint of endpointsOf(current)) {
      const input: ServerInput = { ...base, host: endpoint.host, port: endpoint.port };
      setStep("ssh", "active", `${endpoint.kind} ${endpoint.host}:${endpoint.port} · try ${attempt}`);
      // A fresh rental often reuses an address another machine had.
      if (attempt === 1) await forgetHostKey(endpoint.host, endpoint.port).catch(() => undefined);
      try {
        const answer = await probeSsh(input);
        note(`SSH answered on ${endpoint.kind} ${endpoint.host}:${endpoint.port}: ${answer.replace(/\s+/g, " ").trim()}`);
        return input;
      } catch (error) {
        const message = String(error);
        note(`SSH ${endpoint.kind} ${endpoint.host}:${endpoint.port}: ${describeSshWait(message)}`);
        if (message.includes("Permission denied") && !attachedAgain) {
          attachedAgain = true;
          note("The machine refused the app key; attaching it to the instance again.");
          await vastAttachKey(instanceId).catch((attachError) => note(`Attach failed: ${attachError}`));
        }
      }
    }
    await wait(attempt < 6 ? 10_000 : 20_000);
    // Ports can be assigned late; refresh them.
    current = (await vastInstances().catch(() => [] as VastInstance[])).find((item) => item.id === instanceId) ?? current;
  }
  throw new Error("SSH never answered. The host may block connections; destroy this rental and pick another offer.");
}

async function install(input: ServerInput, mode: RentalMode) {
  const remote = await workerRemoteState(input);
  if (remote === "running") {
    setStep("install", "skipped", "already installed and running");
    note("The worker is already installed and running.");
    return;
  }
  note(remote === "stopped" ? "The worker is installed but not answering; reinstalling." : "Installing the worker.");
  await deployStart(input, mode === "container" ? "native" : "docker");
  let reattached = 0;
  let lastLength = 0;
  while (true) {
    await wait(3000);
    const status = await deployStatus();
    if (!status) continue;
    if (status.log.length !== lastLength) {
      lastLength = status.log.length;
      const log = cleanInstallLog(status.log);
      const lastLine = log.trim().split("\n").filter(Boolean).pop() ?? "";
      setStep("install", "active", lastLine.slice(0, 120));
      emit({ installLog: log.slice(-40000) });
    }
    if (status.running) continue;
    if (status.succeeded) return;
    if (status.message?.includes("Reattach") && reattached < 5) {
      reattached += 1;
      note("Lost the SSH session; the installer keeps going on the server. Reattaching.");
      await wait(5000);
      await deployReattach(input);
      continue;
    }
    throw new Error(status.message ?? "The installer failed. The log shows why.");
  }
}

async function waitForModels() {
  const began = Date.now();
  while (Date.now() - began < 20 * 60_000) {
    const system = await workerSystem().catch(() => null);
    if (system) {
      const engines = Object.entries(system.engines ?? {});
      const ready = engines.filter(([, engine]) => engine.status === "ready").map(([name]) => name);
      setStep("models", "active", `${ready.length}/${engines.length} ready${ready.length ? `: ${ready.join(", ")}` : ""}`);
      if (system.engines?.["seed-vc"]?.status === "ready") return `${ready.length}/${engines.length} engines ready`;
    }
    await wait(10_000);
  }
  return "still downloading in the background";
}

/** Launch a new rental from an offer, or bring up an existing instance. */
export async function launch(
  source: { offer: VastOffer; mode: RentalMode; diskGb: number } | { instance: VastInstance },
  callbacks: LaunchCallbacks,
) {
  if (state.running) return;
  cancelled = false;
  state = idle();
  const fromOffer = "offer" in source;
  emit({
    running: true,
    startedAt: Date.now(),
    gpuName: fromOffer ? source.offer.gpuName : (source.instance.gpuName ?? "GPU"),
    mode: fromOffer ? source.mode : source.instance.isVm ? "vm" : "container",
  });
  let instanceId: number;
  let keyPath = "";
  try {
    if (fromOffer) {
      setStep("rent", "active", `${source.offer.gpuName} at $${source.offer.pricePerHour.toFixed(3)}/h`);
      const rental = await vastRent(source.offer.id, source.diskGb, source.mode);
      instanceId = rental.instanceId;
      keyPath = rental.keyPath;
      note(`Rented instance ${instanceId} (${source.mode}).`);
      setStep("rent", "done", `instance ${instanceId}`);
    } else {
      instanceId = source.instance.id;
      keyPath = source.instance.keyPath ?? "";
      if (!keyPath) keyPath = await vastAttachKey(instanceId);
      setStep("rent", "skipped", `instance ${instanceId}`);
      if (source.instance.status === "exited" || source.instance.status === "stopped") {
        note("Starting the stopped machine.");
        await vastInstanceAction(instanceId, "start");
      }
    }
    emit({ instanceId });

    setStep("boot", "active", "waiting for the host");
    const booted = await waitForBoot(instanceId, state.mode);
    setStep("boot", "done", booted.gpuName ?? "running");

    setStep("ssh", "active", "checking");
    const input = await waitForSsh(instanceId, booted, {
      username: "root",
      keyPath,
      repository: callbacks.repository || DEFAULT_REPOSITORY,
    });
    setStep("ssh", "done", `${input.host}:${input.port}`);

    setStep("install", "active", "checking the server");
    await install(input, state.mode);
    if (state.steps.install.state !== "skipped") setStep("install", "done", "installed");

    setStep("connect", "active", "opening the tunnel");
    const system = await connectWorker(input);
    await vastSetActive(instanceId);
    callbacks.onConnected(input, system, instanceId);
    setStep("connect", "done", system.gpus[0]?.name ?? "connected");

    setStep("models", "active", "waiting for the engines");
    setStep("models", "done", await waitForModels());

    const current = await workerSystem().catch(() => system);
    const backup = callbacks.autoRestore && current.voices === 0 ? await latestAutoBackup().catch(() => null) : null;
    if (backup) {
      setStep("restore", "active", "uploading your last backup");
      const restored = await restoreBackup(backup);
      setStep("restore", "done", `${restored.restored_voices} voices restored`);
      note(`Restored ${restored.restored_voices} voices from ${backup}.`);
    } else {
      setStep("restore", "skipped", current.voices ? `${current.voices} voices already here` : "no backup to restore");
    }
    note("Ready.");
    emit({ running: false, finished: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const active = STEP_ORDER.find((key) => state.steps[key].state === "active");
    if (active) setStep(active, "failed", message.split("\n")[0].slice(0, 140));
    note(`Stopped: ${message}`);
    emit({ running: false, error: message, finished: true });
  }
}
