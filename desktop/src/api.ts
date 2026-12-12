import { invoke } from "@tauri-apps/api/core";

export type ServerInput = {
  host: string;
  port: number;
  username: string;
  keyPath: string;
  repository: string;
};

export type ServerResult = { log: string; release: string | null };

export type Gpu = {
  name: string;
  driver: string;
  memory_total_mib: string;
  memory_used_mib: string;
  utilization_percent?: number | null;
  temperature_c?: number | null;
  power_watts?: number | null;
};

export type RuntimeInfo = {
  kind: "docker" | "native" | string;
  platform: string;
  processes?: { name: string; running: boolean; uptime_seconds: number; restarts: number; last_exit: number | null }[];
};

export type Disk = { total_gib: number; used_gib: number; free_gib: number };

export type EngineHealth = {
  status: "ready" | "warming" | "unavailable";
  models_loaded?: boolean;
  device?: string;
  detail?: string;
  model_load_seconds?: number | null;
};

export type SystemInfo = {
  gpus: Gpu[];
  compute_capability: string;
  cuda_variant: string;
  driver_version: string;
  disk: Disk;
  engines: Record<string, EngineHealth>;
  voices: number;
  runtime?: RuntimeInfo;
};

export type Voice = {
  id: string;
  name: string;
  engine: string;
  description: string | null;
  language: string | null;
  reference_audio: string | null;
  settings: Record<string, unknown>;
  size_bytes: number;
  created_at: string;
};

export type JobMetrics = {
  inference_seconds?: number;
  audio_seconds?: number;
  realtime_factor?: number;
  peak_vram_mib?: number;
  sample_rate?: number;
  output_format?: string;
  // Training and synthesis report their own extras.
  synthesis_seconds?: number;
  characters?: number;
  model_path?: string | null;
  index_path?: string | null;
  experiment?: string;
};

export type JobStatus = "queued" | "running" | "succeeded" | "failed";

export type Job = {
  id: string;
  kind: string;
  status: JobStatus;
  engine: string;
  lane: "gpu" | "cpu" | "io";
  voice_id: string | null;
  params: Record<string, unknown>;
  output_path: string | null;
  error: string | null;
  progress: number;
  metrics: JobMetrics;
  created_at: string;
  finished_at: string | null;
};

export type VoiceDraft = {
  name: string;
  engine: string;
  description?: string;
  language?: string;
  settings?: string;
  referencePath?: string;
};

export type ConversionDraft = {
  voiceId: string;
  engine: string;
  sourcePath: string;
  params?: string;
};

export const probeServer = (input: ServerInput) => invoke<ServerResult>("probe_server", { input });
export type DeployStatus = {
  running: boolean;
  succeeded: boolean | null;
  message: string | null;
  log: string;
  release: string;
};
export type WorkerRuntime = "auto" | "docker" | "native";
export const deployStart = (input: ServerInput, runtime: WorkerRuntime = "auto") =>
  invoke<void>("deploy_start", { input, runtime });
export const probeSsh = (input: ServerInput) => invoke<string>("probe_ssh", { input });
export const workerRemoteState = (input: ServerInput) =>
  invoke<"missing" | "running" | "stopped">("worker_remote_state", { input });
export const autoBackup = (tag: string) => invoke<string>("auto_backup", { tag });
export const latestAutoBackup = () => invoke<string | null>("latest_auto_backup");
export const appExit = (stopRentals: boolean) => invoke<void>("app_exit", { stopRentals });
export const deployReattach = (input: ServerInput) => invoke<void>("deploy_reattach", { input });
export const deployStatus = () => invoke<DeployStatus | null>("deploy_status");
export const connectWorker = (input: ServerInput) => invoke<SystemInfo>("connect_worker", { input });
export const disconnectWorker = () => invoke<void>("disconnect_worker");
export const workerSystem = () => invoke<SystemInfo>("worker_system");
export const listVoices = () => invoke<{ voices: Voice[] }>("list_voices");
export const createVoice = (draft: VoiceDraft) => invoke<Voice>("create_voice", { draft });
export const deleteVoice = (voiceId: string) => invoke<{ deleted: string }>("delete_voice", { voiceId });
export const listJobs = (limit = 25) => invoke<{ jobs: Job[] }>("list_jobs", { limit });
export const getJob = (jobId: string) => invoke<Job>("get_job", { jobId });
export const startConversion = (draft: ConversionDraft) => invoke<Job>("start_conversion", { draft });
export const workerDownload = (path: string, destinationPath: string) =>
  invoke<string>("worker_download", { path, destinationPath });
export const workerFetchArtifact = (path: string, fileName: string) =>
  invoke<string>("worker_fetch_artifact", { path, fileName });
export const stagePreview = (sourcePath: string) => invoke<string>("stage_preview", { sourcePath });
export const revealPath = (path: string) => invoke<void>("reveal_path", { path });

export type RealtimeTicket = {
  session_id: string;
  token: string;
  expires_at: number;
  voice_id: string;
  voice_name: string;
  preset: string;
  signaling_port: number;
};

export type RealtimeAnswer = {
  sdp: string;
  type: RTCSdpType;
  model_rate: number;
  block_seconds: number;
  lookahead_seconds?: number;
  output_sample_rate: number;
};

export type RealtimeStats = {
  state: string;
  blocks: number;
  inference_ms_mean: number | null;
  inference_ms_p95: number | null;
  queued_frames: number;
  dropped_frames: number;
  uptime_seconds: number;
  connection_state: string | null;
  gate_open: boolean | null;
};

export type RealtimePreset = "low-latency" | "balanced" | "quality";

export const realtimeBegin = (
  voiceId: string,
  preset: RealtimePreset,
  diffusionSteps?: number,
) => invoke<RealtimeTicket>("realtime_begin", { draft: { voiceId, preset, diffusionSteps } });

export const realtimeOffer = (sessionId: string, token: string, sdp: string, kind: string) =>
  invoke<RealtimeAnswer>("realtime_offer", { sessionId, token, sdp, kind });

/** Loads the realtime model for a session; older workers answer 404. */
export const realtimeWarmup = (sessionId: string, token: string) =>
  invoke<{ status: string; seconds?: number }>("realtime_warmup", { sessionId, token });

export const realtimeStats = (sessionId: string) =>
  invoke<RealtimeStats>("realtime_stats", { sessionId });

export const realtimeEnd = (sessionId: string, voiceId: string) =>
  invoke<void>("realtime_end", { sessionId, voiceId });

export const realtimeHealth = () => invoke<Record<string, unknown>>("realtime_health");

export type TtsDraft = {
  text: string;
  voice_id?: string | null;
  tts_voice?: string;
  lang_code?: string;
  speed?: number;
  output_format?: string;
  /** "kokoro" (default) or "openvoice": cloned speech in six languages. */
  tts_engine?: "kokoro" | "openvoice";
  language?: string;
  speaker?: string;
};

export const OPENVOICE_LANGUAGES = [
  { id: "EN", label: "English", speakers: [
    { id: "EN-US", label: "American" },
    { id: "EN-BR", label: "British" },
    { id: "EN_INDIA", label: "Indian" },
    { id: "EN-AU", label: "Australian" },
    { id: "EN-Default", label: "Neutral" },
  ] },
  { id: "ES", label: "Spanish", speakers: [] },
  { id: "FR", label: "French", speakers: [] },
  { id: "ZH", label: "Chinese", speakers: [] },
  { id: "JP", label: "Japanese", speakers: [] },
  { id: "KR", label: "Korean", speakers: [] },
];

export const startTts = (draft: TtsDraft) => invoke<Job>("start_tts", { draft });

export type TrainingDraft = {
  name: string;
  voice_name?: string;
  epochs?: number;
  batch_size?: number;
  f0?: boolean;
  sample_rate_option?: string;
};

export const startTraining = (draft: TrainingDraft, datasetPath: string) =>
  invoke<Job>("start_training", { draft, datasetPath });

export const createRvcVoice = (draft: VoiceDraft, modelPath: string, indexPath?: string) =>
  invoke<Voice>("create_rvc_voice", { draft, modelPath, indexPath });

export const registerWorkerVoice = (draft: {
  name: string;
  description?: string;
  model_path: string;
  index_path?: string;
}) => invoke<Voice>("register_worker_voice", { draft });

export const downloadBackup = (destinationPath: string) =>
  invoke<string>("download_backup", { destinationPath });

export const restoreBackup = (archivePath: string) =>
  invoke<{ restored_voices: number; voices: number }>("restore_backup", { archivePath });

export type MicrophoneStatus = {
  available: boolean;
  branded: boolean;
  endpoint: string | null;
  current_name: string | null;
  driver: string | null;
  note: string;
};

export const virtualMicrophoneStatus = () => invoke<MicrophoneStatus>("virtual_microphone_status");

export const brandVirtualMicrophone = (name?: string) =>
  invoke<MicrophoneStatus>("brand_virtual_microphone", { name: name ?? null });

export const restoreVirtualMicrophone = () => invoke<MicrophoneStatus>("restore_virtual_microphone");

export const KOKORO_VOICES = [
  { id: "af_heart", label: "Heart · US female" },
  { id: "af_bella", label: "Bella · US female" },
  { id: "af_nicole", label: "Nicole · US female" },
  { id: "af_sarah", label: "Sarah · US female" },
  { id: "am_adam", label: "Adam · US male" },
  { id: "am_michael", label: "Michael · US male" },
  { id: "bf_emma", label: "Emma · UK female" },
  { id: "bm_george", label: "George · UK male" },
];

export const forgetHostKey = (host: string, port: number) => invoke<void>("forget_host_key", { host, port });

// ---------- Vast.ai rental ----------

export type VastAccount = { linked: boolean; credit: number | null; balance: number | null };

export type RentalMode = "container" | "vm";

export type OfferFilters = {
  gpuName?: string;
  minGpuRamGb?: number;
  maxPricePerHour?: number;
  minReliability?: number;
  minDownloadMbps?: number;
  minDiskGb?: number;
  limit?: number;
  mode?: RentalMode;
};

export type VastOffer = {
  id: number;
  gpuName: string;
  numGpus: number;
  gpuRamGb: number;
  pricePerHour: number;
  reliability: number | null;
  downloadMbps: number | null;
  uploadMbps: number | null;
  diskGb: number | null;
  cudaMax: number | null;
  location: string | null;
  dlperf: number | null;
  dlperfPerDollar: number | null;
  computeCap: number | null;
  driverVersion: string | null;
  cpuRamGb: number | null;
  storageCost: number | null;
  downloadCost: number | null;
  directPorts: number | null;
  staticIp: boolean | null;
};

export type SshEndpoint = { host: string; port: number; kind: "direct" | "proxy" };

export type VastInstance = {
  id: number;
  label: string | null;
  ours: boolean;
  status: string;
  intendedStatus: string | null;
  statusMessage: string | null;
  gpuName: string | null;
  numGpus: number;
  gpuRamGb: number | null;
  pricePerHour: number | null;
  startDate: number | null;
  diskGb: number | null;
  gpuUtilization: number | null;
  location: string | null;
  image: string | null;
  isVm: boolean;
  endpoints: SshEndpoint[];
  sshHost: string | null;
  sshPort: number | null;
  keyPath: string | null;
};

export type GuardSettings = { idleMinutes: number; budgetUsd: number };

export const vastLinkKey = (key: string) => invoke<VastAccount>("vast_link_key", { key });
export const vastUnlinkKey = () => invoke<void>("vast_unlink_key");
export const vastAccount = () => invoke<VastAccount>("vast_account");
export const vastSearchOffers = (filters: OfferFilters) => invoke<VastOffer[]>("vast_search_offers", { filters });
export const vastRent = (offerId: number, diskGb: number | undefined, mode: RentalMode) =>
  invoke<{ instanceId: number; keyPath: string; mode: RentalMode }>("vast_rent", {
    offerId,
    diskGb: diskGb ?? null,
    mode,
  });
export const vastInstances = () => invoke<VastInstance[]>("vast_instances");
export const vastInstanceAction = (instanceId: number, action: "start" | "stop" | "destroy") =>
  invoke<void>("vast_instance_action", { instanceId, action });
export const vastInstanceLogs = (instanceId: number) => invoke<string>("vast_instance_logs", { instanceId });
export const vastAttachKey = (instanceId: number) => invoke<string>("vast_attach_key", { instanceId });
export const vastGuardGet = () => invoke<GuardSettings>("vast_guard_get");
export const vastGuardSet = (settings: GuardSettings) => invoke<void>("vast_guard_set", { settings });
export const vastSetActive = (instanceId: number | null) => invoke<void>("vast_set_active", { instanceId });

// ---------- Local (WSL2) worker ----------

export type LocalProbe = {
  windowsGpu: string | null;
  wslInstalled: boolean;
  distroInstalled: boolean;
  systemd: boolean;
  docker: boolean;
  dockerDesktop: boolean;
  gpuInWsl: boolean;
  workerInstalled: boolean;
  workerListening: boolean;
  notes: string[];
};

export type LocalInstallStatus = { running: boolean; exitCode: number | null; log: string };

export const localProbe = () => invoke<LocalProbe>("local_probe");
export const localInstallStart = (repository: string, location?: string | null) =>
  invoke<void>("local_install_start", { repository, location: location ?? null });
export const localInstallStatus = () => invoke<LocalInstallStatus | null>("local_install_status");
export const localInstallCancel = () => invoke<void>("local_install_cancel");
export const localConnect = () => invoke<SystemInfo>("local_connect");

// ---------- Local (native Windows) worker ----------

export type LocalSettings = { mode: "native" | "wsl"; root: string | null; stopOnExit: boolean };

export type Drive = {
  letter: string;
  label: string;
  fileSystem: string;
  driveType: string;
  busType: string;
  sizeBytes: number;
  freeBytes: number;
};

export type NativeEngine = {
  name: string;
  port: number;
  running: boolean;
  pid: number | null;
  uptime_seconds: number;
  restarts: number;
  last_exit: number | null;
};

export type NativeStatus = {
  root: string | null;
  installed: boolean;
  running: boolean;
  engines: NativeEngine[] | null;
  cuda: string | null;
};

export type StorageItem = { key: string; label: string; path: string; bytes: number; clearable: boolean };

export const localSettingsGet = () => invoke<LocalSettings>("local_settings_get");
export const localSettingsSet = (settings: LocalSettings) => invoke<LocalSettings>("local_settings_set", { settings });
export const localDrives = () => invoke<Drive[]>("local_drives");
export const localNativeInstallStart = (repository: string) => invoke<void>("local_native_install_start", { repository });
export const localNativeStatus = () => invoke<NativeStatus>("local_native_status");
export const localNativeStart = () => invoke<void>("local_native_start");
export const localNativeStop = () => invoke<void>("local_native_stop");
export const localStorageReport = () => invoke<StorageItem[]>("local_storage");
export const localStorageClear = (key: string) => invoke<void>("local_storage_clear", { key });
