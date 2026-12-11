# Upgrade plan — December 2026

This plan covers a full review of the desktop app, the worker, the scripts and the docs. It also covers three new
features built in this pass: Vast.ai rental, a local WSL2 worker, and fixes to the connection layer. It closes with
an assessment of OpenVoice and a design for a free virtual audio driver.

Status labels: **Done** means built and compiled in this pass. **Proposed** means not started.

---

## 0. Second pass, 11 December 2026 (supersedes older statements below)

Pinned worker: `8690060`. Everything here is committed; nothing is pushed yet (see the note in
`NEXT-AGENT-INSTRUCTIONS.md`).

### 0.1 Native runtime (Done, verified on Windows)

`worker/native/install.py`, `worker/native/supervisor.py`, `scripts/native-install.{sh,ps1}`.

- Each engine gets its own Python environment (uv supplies Python 3.10/3.11/3.12) under one root folder, which also
  holds models, caches, logs and data. PyTorch comes from the CUDA index that matches the GPU (cu121, or cu128 for
  compute capability above 9.0).
- Upstream sources download as pinned GitHub archives; no git needed. Downloaded models survive source upgrades.
- The supervisor starts every engine, restarts crashed ones with backoff, writes `supervisor.json`, refuses a second
  copy, and ties the engines' lifetime to its own (Windows job object, Linux parent-death signal).
- `bootstrap.sh` picks the native runtime automatically inside containers; `CLOUD_VOICE_RUNTIME` overrides it.
- Found and fixed while testing: uv's Windows launcher hard-codes a Python version link that can disappear, which
  broke an environment. Environments are now made with CPython's own `venv` from the concrete interpreter folder,
  and older ones are rebuilt automatically.
- Verified: API install, supervisor start, single instance, crash restart, clean stop, children killed on a hard kill,
  and the Rust end-to-end client test against it.

### 0.2 Rentals (Done; live rental not yet run)

- The root cause of "Connection to UNKNOWN port -1": the app sent run type `ssh_direct`, which Vast does not
  recognise (its CLI sends `ssh_direc ssh_proxy`), so no direct port was set up; and it connected through Vast's relay
  before the machine accepted SSH.
- One-click launch: rent, boot, SSH ready (direct port first, then relay, with retries and key re-attach), install,
  connect, load models, restore the last backup. Progress survives page switches; boot logs are one click away.
- Containers are the default (`vastai/base-image:cuda-12.4.1-auto`, any GPU, minutes to boot) and install the native
  runtime; VMs remain available for the Docker engines. An on-start command restarts the worker after a reboot.
- Presets (Realtime, Best value, Training, Cheapest), value scores, ready-time estimates, and a confirmation showing
  hourly, storage and download costs.
- Cost guard: stop after N idle minutes (from the worker's new `/v1/activity`), or at a spend cap. Quitting the app,
  from the window or the tray, asks whether to stop rentals still billing. Destroy backs voices up to this PC first.

### 0.3 This PC (Done; not run on an NVIDIA GPU)

- Native Windows mode (default): drive picker with free space, file system and USB detection (FAT32 and low space
  refused, exFAT and USB warned), any folder via a dialog, progress from the installer, start/stop/status, stop on
  exit (configurable) and a storage report with clearable cache and logs.
- WSL2 mode remains; a freshly added Ubuntu is moved to the chosen drive with `wsl --manage --move`.
- Verified: drive listing and the installer's download-and-unpack stage, by tests.

### 0.4 OpenVoice (Done, verified on CPU)

`worker/openvoice/`. OpenVoice V2 converter plus MeloTTS, pinned commits, checkpoints from `myshell-ai/OpenVoiceV2`
on Hugging Face at a pinned revision, watermark off. Upstream code is used from the path rather than pip-installed,
because its pins drag in Gradio and Whisper. librosa 0.9 and numpy below 1.24 are required (OpenVoice calls the mel
filter positionally). An upstream bug that rejects `enable_watermark` is worked around.

- Voice to Voice: "Fast · OpenVoice" for any reference voice, with a strength slider.
- Text to Speech: "OpenVoice" reader in EN (five accents), ES, FR, ZH, JP, KR, cloned onto the chosen voice.
- Native installs include it as an optional engine; Docker workers enable it with `--profile openvoice`.
- Verified on this PC's CPU: conversion, English speech and Japanese speech all produced audio.

### 0.5 Interface (Done, checked in the browser preview)

New design system (dark and light), home dashboard with live GPU telemetry, first-run wizard, Ctrl+K command palette,
jobs drawer, toasts, voice library cards with stars, tags and A/B comparison, realtime quick slots on keys 1–9 and a
latency graph, and a tray menu to go live, stop and switch voices. Leaving the Realtime page no longer cuts a live
session's audio. The realtime audio graph itself is unchanged, as `NEXT-AGENT-INSTRUCTIONS.md` requires.

Not built: push-to-talk and a bypass key. Both change the realtime audio graph, which must wait for one live run.

---

## 1. Built in this pass

### 1.1 Connection fixes (Done)

| Problem found | Effect | Fix |
| --- | --- | --- |
| `with_connection` held the connection mutex for the entire request | One 500 MB upload or a one-hour training upload froze every other command: job polling, system status and the voice list | The connection is now an `Arc`. Commands clone the handle and release the lock before the request runs |
| The worker token was stored in Credential Manager under the **host only** | Vast gives many instances one public IP and tells them apart by port. Connecting to a new rental sent the old rental's token, which failed with 401 and had no recovery | The account is now `user@host:port`. A 401 at connect time fetches the new token over SSH once and retries |
| `known_hosts` used `accept-new`, and the app had no way to forget a host | A recycled IP:port belongs to a new machine, so ssh refuses it with "REMOTE HOST IDENTIFICATION HAS CHANGED" | Added a **Forget host key** button on the Server page, which only edits the app's own file. Rent → Use runs it automatically. SSH errors now explain the cause |
| **Disconnect** left `last_input` set | The next command silently reopened the tunnel, so Disconnect did not stay disconnected | Disconnect now clears the target |

Files: `desktop/src-tauri/src/lib.rs` and `desktop/src-tauri/src/worker.rs`. The tunnel now also ends its ssh process
when the last request lets go of it, through `Drop`.

### 1.2 Rent GPU page, Vast.ai (Done)

`desktop/src-tauri/src/vast.rs` and `desktop/src/pages/RentGpuPage.tsx`.

- **Link the API key.** It is checked against `GET /users/current` before saving and stored in Credential Manager
  under `cloud-voice-studio-provider / vast.ai`. The webview never sees it.
- **Search offers.** `POST /bundles/` with these filters: verified, rentable, one GPU, `cuda_max_good ≥ 12.1`,
  VM-capable, reliability ≥ 97%, download ≥ 200 Mbps, disk ≥ 80 GB, plus GPU model, minimum VRAM and maximum $/hour.
  Results are sorted cheapest first.
- **Rent.** The app first creates its own ed25519 key in app data and registers it on the Vast account, because a VM
  only accepts keys that were on the account before it was created. It then calls `PUT /asks/{id}/` with
  `vm: true` and the image `vastai/kvm:ubuntu_terminal`, labelled `cloud-voice-studio`. The UI shows the price and
  asks for confirmation first.
- **Instances.** The page lists, starts, stops and destroys instances. Destroy needs an explicit confirmation. Use
  forgets the old host key, fills the Server page with `root@ip:port` and the app key, and opens it. From there,
  install and connect work as before.
- **Rate limits.** Vast answers 429 with no `Retry-After` header, so the client backs off itself: 1.2 s, then
  2.4 s, then 4.8 s.

**Why a VM and not a container.** A Vast instance is a Docker container by default. `bootstrap.sh` installs
Docker and runs `docker compose`, which cannot work inside an unprivileged container. A Vast VM can run Docker.
The current RTX 3090 host's private address, 10.0.2.15, suggests it is already a VM. Three limits follow from this:

- VMs only run on consumer GPUs.
- A VM can take 10 to 30 minutes to boot.
- Its SSH keys cannot be changed after it is created.

Prebuilt worker images, which would allow container rentals, were considered and dropped at the owner's request.

**Partly verified against the live API.** These calls were written from Vast's documentation, and Rust unit tests
cover their parsing. A live call with a dummy key confirmed the endpoint paths and that a bad key returns HTTP 404
with "Invalid user key", which the client already reports clearly. Nothing has been called with a real key. Check these on the first real use:

- that the `vms_enabled` filter name is accepted;
- the on-demand `type` value, which the docs spell two ways (the client tries both);
- the response shape of `GET /ssh/`.

### 1.3 Run locally page, WSL2 (Done, not run on this PC)

`desktop/src-tauri/src/local.rs` and `desktop/src/pages/LocalPage.tsx`.

- **Check.** Looks for the Windows NVIDIA driver, WSL2, the `Ubuntu-24.04` distribution, systemd, Docker, the GPU
  as seen from WSL, an installed worker and port 8765. It also warns when Docker Desktop's WSL integration is
  active: Docker Desktop's host network lives in a separate VM, which would cut off realtime signalling.
- **Install.** Runs in the background and the page tails its log. The steps:
  1. Add Ubuntu 24.04 to WSL with `wsl --install --no-launch`.
  2. Turn on systemd in `/etc/wsl.conf`.
  3. Clone the repository at the pinned `WORKER_RELEASE`.
  4. Run the unchanged `scripts/bootstrap.sh` as root.

  No Linux GPU driver is installed: WSL2 uses the Windows driver.
- **Connect.** WSL forwards Linux loopback ports to Windows, so the app connects straight to `127.0.0.1:8765` and
  `:8791` without SSH or a tunnel. While connected, it keeps one `sleep infinity` process running in WSL so the VM
  is not shut down for being idle, which would stop the containers.

Known edge: if Ubuntu has never been launched, WSL may require its first-run user setup. The installer detects
this and tells the user to open Ubuntu once.

### 1.4 Validation

- `cargo test -- --include-ignored`: 14 passed. That includes the Bash install-script tests. The 2 tests that
  read this PC's audio devices were excluded.
- Rust end-to-end (`worker::e2e`) against the real worker API served by uvicorn on 127.0.0.1:8765: voice upload,
  reference download, backup, restore and delete all passed. A status request finished in 0.14 s while a 200 MB
  upload took 5 s, which proves the lock fix.
- `python -m unittest discover -s tests`: 18 passed.
- `npm run build`: TypeScript and Vite build pass. No compiler warnings.
- **Not run:** a conversion on a GPU (the RTX 3090 host at 77.104.167.148:42407 refused connections), a real Vast
  rental, and a WSL install.

---

## 2. Fixes from the review

| # | Fix | Status |
| --- | --- | --- |
| 1 | **The SSH install now runs in the background.** It runs under `nohup` on the server, and the Server page tails the log live. A dropped connection no longer stops the build: **Reattach** follows it again. The follower notices if the installer died without a result, for example after a server restart. The credential is stored when the install succeeds | **Done.** The real script is tested in Bash against a fake installer, for both success and failure exit codes |
| 2 | **Restore merges instead of overwriting.** Voices and jobs created since the backup are kept, voice folders already present are left alone, and restored in-flight jobs are marked failed | **Done.** Unit tests, plus an API test through FastAPI |
| 3 | **Archive extraction is safe.** Tar entries may not escape the folder, and links and device entries are refused (Python 3.12's `filter="data"` adds a second check). Datasets are capped at 8 GiB unpacked and 20,000 files | **Done.** Unit tests and an API test |
| — | **Free-disk check.** Conversion needs 2 GiB free and training 10 GiB; otherwise the worker answers HTTP 507 with a clear message | **Done.** API test |
| 4 | `ScriptProcessorNode` to `AudioWorklet` | **Deliberately not done.** `NEXT-AGENT-INSTRUCTIONS.md` forbids changing the realtime audio graph until one live run has classified the open tunnel keepalive issue. No GPU worker was reachable, so that run hasn't happened |
| 5 | **Preview copies are prefixed with a hash of the full path**, so two files with the same name no longer collide | **Done** |
| 6 | **Release-pin test.** `tests/test_release_pin.py` fails when a committed change to `worker/` or `scripts/` comes after `WORKER_RELEASE` | **Done** |
| 7 | Narrower CSP | **Not done.** The tunnel ports are chosen at runtime, so a static CSP cannot list them. Low risk: the webview loads only the app's own content |
| 8 | **Legacy cleanup.** The unscoped `cloud-voice-jobs` storage is deleted at startup, and the old host-only keyring entry is deleted after a successful connect | **Done** |
| 9 | **CI.** `.github/workflows/ci.yml` runs Python tests, `bash -n` on the scripts, the frontend build and `cargo test`, including the Bash script tests | **Done locally, not pushed** |

**The worker changes reach no server until they are committed and the pin is bumped.** Fixes 2 and 3 and the
disk check are worker code. Commit them, then set `WORKER_RELEASE` in `desktop/src-tauri/src/lib.rs` to that
commit and rebuild the exe. The release-pin test enforces this order.

---

## 3. Upgrades

### 3.1 Cost guards for rentals

- Show live spend per instance (price per hour × uptime) and the account credit in the sidebar.
- Auto-stop after N idle minutes with no job and no realtime session. This is the most effective guard against
  bill shock.
- Before Destroy, offer **Back up voices first**, which downloads `/v1/backup`. After a new rental, offer to restore
  the last backup automatically.
- One-click **Rent → wait until running → install → connect**, which chains the existing commands.

### 3.2 Desktop

- Build the NSIS installer in CI, and add Tauri's updater for automatic updates.
- Free code signing for the app (not drivers) through SignPath Foundation, if the repository is public and open
  source.
- Global hotkeys: push-to-talk and a bypass toggle that switches between the converted and the dry voice.
- Input noise suppression (RNNoise, WebAssembly) and a gain control before audio leaves the PC.
- A Jobs page with full history, re-download and delete. `DELETE /v1/jobs/{id}` already exists.

### 3.3 Worker

- Realtime RVC streaming, the remaining roadmap item. RVC is cheaper per block than diffusion Seed-VC, so it
  should give the lowest latency.
- A `waiting_for_gpu` job state that names which operation holds the GPU, as `NEXT-AGENT-INSTRUCTIONS.md` asks.
- Check free disk space before training and conversion. A full disk currently fails deep inside a job.

---

## 4. OpenVoice (myshell-ai/OpenVoice): can we integrate it?

**Yes, as an additional engine. It should not replace Seed-VC.**

What it is:

- V1 and V2 are both **MIT licensed** and free for commercial use.
- V2 pairs **MeloTTS** as the base text-to-speech with a **ToneColorConverter**.
- The converter extracts a speaker embedding from a reference clip with `extract_se`, then calls
  `convert(src, src_se, tgt_se, tau=0.3)`. It is a single non-diffusion pass, so it is fast and light.
- Native languages: English, Spanish, French, Chinese, Japanese and Korean.

What it would add here:

1. **Multilingual cloned text-to-speech in one step.** MeloTTS in a supported language, then tone-color conversion
   to any stored voice. The same reference clip that Seed-VC voices already store can be reused.
2. **A fast preview converter.** Near-instant offline conversion before committing to a Seed-VC diffusion run.

Limits to plan around:

- **Timbre only.** It transfers voice timbre, not accent or prosody, so likeness is generally weaker than Seed-VC
  V2. Run a blind A/B test on three voices before exposing it as a primary engine.
- **No streaming API.** The API is file-based, so realtime use would need chunking. Treat it as offline-only.
- **Old, pinned dependencies.** It expects Python 3.9 and pins `numpy==1.22.0`, `librosa==0.9.1`,
  `faster-whisper==0.9.0` and `gradio==3.48.0`. It must run in **its own container**, which this architecture
  already does per engine.
- **CUDA assumptions.** The Whisper path in `se_extractor.get_se` is hardcoded to CUDA float16. Use the default
  `vad=True` path. The base class also asserts CUDA when a `cuda` device is requested.
- **Watermarking.** An audio watermark (`wavmark`) is added by default. Keep it on or make it a visible setting.
  Do not remove it silently.
- **Maintenance.** I could not confirm the date of the last commit. Pin to a specific commit the way the Seed-VC
  images are pinned.

Integration sketch:

- Add `worker/openvoice/`: its own Dockerfile on a Python 3.9 CUDA base, and checkpoints from the official
  `checkpoints_v2_0417.zip`, downloaded on the GPU host only.
- Endpoints: `/v1/convert` (source and reference → wav), `/v1/tts` (text, language, reference) and `/health`.
- In the API, add engine `openvoice` on the GPU lane (light VRAM). Allow voice engine `openvoice`, or let any
  Seed-VC voice be used with it, and add a language picker on the TTS page.
- Effort: about 2 to 3 days including the benchmark. Bump `WORKER_RELEASE` afterwards.

---

## 5. A Cloud Voice audio driver at no cost

### 5.1 The constraint

Microsoft's policy: since Windows 10 1607, Windows will not load new kernel-mode drivers that are not signed through
the Dev Portal when Secure Boot is on. Opening a Dev Portal (Partner Center) account requires an **EV code-signing
certificate**, which is a paid yearly certificate.

Windows audio endpoint drivers are kernel mode (PortCls/WaveRT), and Windows has no user-mode virtual microphone
model. So **no free route exists that makes a new driver install on an ordinary Secure Boot PC.** Anyone offering
one is either reusing an already-signed driver or relying on test signing.

### 5.2 Free options, best first

| Option | Cost | Works with Secure Boot on | Notes |
| --- | --- | --- | --- |
| A. Keep VB-CABLE, automate it (today's approach plus branding) | Free for personal use | Yes, it is signed | Already detected and renamed to "Cloud Voice Microphone". Bundling it in a distributed product needs VB-Audio's licence. Linking to their download is fine |
| B. Our own driver, **test-signed** | Free | **No.** Secure Boot must be off and `bcdedit /set testsigning on` set | Fine on your own PC. Windows shows a "Test Mode" watermark, and anti-cheat games (Vanguard, FACEIT and similar) refuse to run. BitLocker may ask for the recovery key once |
| C. VirtualDrivers/Virtual-Audio-Driver (MIT, SysVAD-based, "Signed" release 25.7.14, signed with a SignPath Foundation certificate) | Free | **Unverified, probably not.** A SignPath certificate is Authenticode, not a Microsoft kernel signature | Worth one test on a spare Secure Boot machine. If it loads, it is a free, ready-made direct virtual mic |
| D. Option B, attestation-signed | EV certificate per year | Yes | The same driver code, so nothing built for B is wasted |

**Recommendation:** use A for everyday use now, build B for your own machine, and test C on spare hardware. The
driver below is written so that B can become D later without code changes.

### 5.3 Driver design: "Cloud Voice Virtual Cable"

The base is SysVAD from Microsoft's Windows-driver-samples. It is already vendored in `.driver-src/` (gitignored),
and a previous session built `TabletAudioSample.sys` from it.

**Phase 1 — a branded loopback cable. No app changes needed.**

- Strip SysVAD down to two endpoints in one driver, removing Bluetooth, USB, keyword spotting, APOs and HDMI:
  - render "Cloud Voice Output": WaveRT, 48 kHz, 16-bit, 24-bit and 32-bit float, mono and stereo;
  - capture "Cloud Voice Microphone": the same formats.
- Use one shared ring buffer in non-paged pool, about 200 ms. The render stream writes into it on each position or
  timer update, and the capture stream reads from it. Underrun produces silence, never stale audio. Overrun drops
  the oldest data.
- Convert formats at the buffer boundary, internally float32 at 48 kHz, so any app format works on either side.
- The app keeps working unchanged: the realtime page's existing `setSinkId` already targets an output device. Add
  "Cloud Voice Output" to `looksLikeVirtualCable` and `virtualmic::is_virtual_cable`.
- INF: a root-enumerated device (`Root\CloudVoiceCable`) with friendly names set in the INF. That removes the need
  for the registry renaming in `virtualmic.rs`.

**Phase 2 — a direct feed, removing one buffer hop and some latency.**

- Expose a device interface (a custom GUID) with `IOCTL_CVC_WRITE_PCM` (float32 mono, 48 kHz). Its ACL allows only
  the interactive user and Administrators, and the driver validates every length.
- Move realtime audio input/output out of the webview into Rust (`cpal` for the microphone), so the converted
  audio is written straight into the capture ring. The render endpoint stays for apps that want the cable.

**Build and install (free, test-signed):**

1. Install Visual Studio 2022 with the WDK. Build Release x64.
2. Create a test certificate with `New-SelfSignedCertificate -Type CodeSigningCert`, sign the `.sys` and `.cat`
   with `signtool` and `Inf2Cat`, and add the certificate to Trusted Root and Trusted Publishers.
3. Run `bcdedit /set testsigning on` with Secure Boot off, then reboot.
4. Install with `pnputil /add-driver CloudVoiceCable.inf /install`, then create the root device with
   `devcon install`. `devcon` is part of the WDK.
5. Add a **Driver** panel in Settings that detects the driver and shows whether test mode is on. It must never
   change boot settings by itself. The user runs `bcdedit`, because that is a security-relevant change.

Effort: Phase 1 is about 1 to 2 weeks for someone new to kernel audio, mostly stripping SysVAD and writing the
shared ring. Phase 2 adds about a week. Test with Driver Verifier enabled, because a kernel audio bug crashes the
whole machine.
