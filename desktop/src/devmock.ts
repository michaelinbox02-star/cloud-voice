// Development-only stand-in for the Tauri backend, so the interface can be
// previewed in a plain browser with realistic data. Production builds replace
// import.meta.env.DEV with false and drop all of this.

if (import.meta.env.DEV && !("__TAURI_INTERNALS__" in window)) {
  const now = Date.now() / 1000;
  const system = {
    gpus: [
      {
        name: "NVIDIA GeForce RTX 4090",
        driver: "570.86",
        memory_total_mib: "24564",
        memory_used_mib: "9120",
        utilization_percent: 37,
        temperature_c: 58,
        power_watts: 212,
      },
    ],
    compute_capability: "8.9",
    cuda_variant: "cu121",
    driver_version: "570.86",
    disk: { total_gib: 80, used_gib: 31.4, free_gib: 48.6 },
    engines: {
      "seed-vc": { status: "ready", device: "cuda" },
      rvc: { status: "ready", device: "cuda" },
      tts: { status: "warming" },
      realtime: { status: "ready" },
    },
    voices: 6,
    runtime: { kind: "native", platform: "linux", processes: [] },
  };
  const voices = ["Aria", "Marcus", "Nova", "Deep Narrator", "Kiko", "Studio Female"].map((name, index) => ({
    id: `voice_${index}`,
    name,
    engine: index % 3 === 2 ? "rvc" : "seed-vc",
    description: index === 3 ? "Warm documentary narration" : null,
    language: "en",
    reference_audio: "/data/voices/ref.wav",
    settings: {},
    size_bytes: 1_200_000 * (index + 1),
    created_at: new Date(Date.now() - index * 86400000).toISOString(),
  }));
  const offers = [
    ["RTX 4090", 24, 0.34, 812, 0.996, "Ontario, CA", 92],
    ["RTX 4090", 24, 0.39, 1650, 0.992, "Texas, US", 88],
    ["RTX 3090", 24, 0.19, 540, 0.985, "Bavaria, DE", 62],
    ["RTX 5090", 32, 0.62, 2100, 0.998, "Oregon, US", 131],
    ["RTX A5000", 24, 0.22, 900, 0.991, "Quebec, CA", 55],
    ["L40S", 48, 0.79, 3200, 0.999, "Virginia, US", 120],
  ].map(([gpuName, ram, price, mbps, reliability, location, dlperf], index) => ({
    id: 1000 + index,
    gpuName,
    numGpus: 1,
    gpuRamGb: ram,
    pricePerHour: price,
    reliability,
    downloadMbps: mbps,
    uploadMbps: 500,
    diskGb: 200,
    cudaMax: 12.8,
    location,
    dlperf,
    dlperfPerDollar: (dlperf as number) / (price as number),
    computeCap: 8.9,
    driverVersion: "570.86",
    cpuRamGb: 64,
    storageCost: 0.15,
    downloadCost: 0.004,
    directPorts: 40,
    staticIp: true,
  }));
  const instances = [
    {
      id: 18872231,
      label: "cloud-voice-studio",
      ours: true,
      status: "running",
      intendedStatus: "running",
      statusMessage: null,
      gpuName: "RTX 4090",
      numGpus: 1,
      gpuRamGb: 24,
      pricePerHour: 0.34,
      startDate: now - 5400,
      diskGb: 80,
      gpuUtilization: 12,
      location: "Ontario, CA",
      image: "vastai/base-image:cuda-12.4.1-auto",
      isVm: false,
      endpoints: [
        { host: "142.112.39.215", port: 41022, kind: "direct" },
        { host: "ssh6.vast.ai", port: 35804, kind: "proxy" },
      ],
      sshHost: "142.112.39.215",
      sshPort: 41022,
      keyPath: "C:/Users/me/AppData/Roaming/cloud-voice/ssh/vast_ed25519",
    },
  ];
  const jobs = [
    { id: "job_1", kind: "convert", status: "running", engine: "seed-vc", lane: "gpu", voice_id: "voice_0", params: {}, output_path: null, error: null, progress: 0.42, metrics: {}, created_at: new Date().toISOString(), finished_at: null },
    { id: "job_2", kind: "tts", status: "succeeded", engine: "tts", lane: "cpu", voice_id: "voice_1", params: {}, output_path: "/data/out.wav", error: null, progress: 1, metrics: { realtime_factor: 0.08, audio_seconds: 12.4 }, created_at: new Date(Date.now() - 600000).toISOString(), finished_at: new Date().toISOString() },
  ];
  const fixtures: Record<string, unknown> = {
    vast_account: { linked: true, credit: 23.41, balance: 0 },
    vast_instances: instances,
    vast_search_offers: offers,
    vast_guard_get: { idleMinutes: 30, budgetUsd: 5 },
    worker_system: system,
    connect_worker: system,
    list_voices: { voices },
    list_jobs: { jobs },
    realtime_health: { status: "ready" },
    virtual_microphone_status: { available: true, branded: true, endpoint: "x", current_name: "Cloud Voice Microphone", driver: "VB-CABLE", note: "" },
    local_probe: {
      windowsGpu: "NVIDIA GeForce RTX 4070 (12 GB), driver 572.83",
      wslInstalled: true,
      distroInstalled: false,
      systemd: false,
      docker: false,
      dockerDesktop: false,
      gpuInWsl: false,
      workerInstalled: false,
      workerListening: false,
      notes: [],
    },
    local_install_status: null,
    local_settings_get: { mode: "native", root: "E:\\CloudVoice", stopOnExit: true },
    local_settings_set: { mode: "native", root: "E:\\CloudVoice", stopOnExit: true },
    local_drives: [
      { letter: "C", label: "Windows", fileSystem: "NTFS", driveType: "Fixed", busType: "NVMe", sizeBytes: 999e9, freeBytes: 14.8e9 },
      { letter: "D", label: "Data", fileSystem: "NTFS", driveType: "Fixed", busType: "SATA", sizeBytes: 2000e9, freeBytes: 812e9 },
      { letter: "E", label: "Samsung T7", fileSystem: "exFAT", driveType: "Fixed", busType: "USB", sizeBytes: 1000e9, freeBytes: 640e9 },
    ],
    local_native_status: {
      root: "E:\\CloudVoice",
      installed: true,
      running: true,
      cuda: "cu121",
      engines: ["api", "tts", "seed", "realtime", "rvc"].map((name, index) => ({ name, port: [8765, 8793, 8790, 8791, 8792][index], running: index !== 4, pid: 100 + index, uptime_seconds: 300, restarts: index === 4 ? 2 : 0, last_exit: null })),
    },
    deploy_status: null,
    latest_auto_backup: null,
  };
  let callbackId = 0;
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
    transformCallback: () => ++callbackId,
    unregisterCallback: () => undefined,
    invoke: async (command: string) => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      if (command.startsWith("plugin:event|")) return callbackId;
      if (command in fixtures) return structuredClone(fixtures[command]);
      if (command.endsWith("_set") || command.startsWith("vast_set")) return null;
      throw new Error(`${command} is not available in the browser preview`);
    },
  };
}

export {};
