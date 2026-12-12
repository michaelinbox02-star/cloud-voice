# Build and release record

## 2026-09-25 — stabilization

Worker revision `4edfcc0e78e6319da30b919fa77f8cbc734f7da7`.

### Desktop artifact

| Field | Value |
| --- | --- |
| Path | `desktop/src-tauri/target/release/cloud-voice-studio.exe` |
| Size | 11,325,952 bytes |
| Modified | 2026-09-25 20:22:45 |
| SHA-256 | `6790C8DE792E979F97987729526C9346771D3B5A6A06A420C2B5F44695C9F3A8` |
| Installer pin | `WORKER_RELEASE = 4edfcc0e78e6319da30b919fa77f8cbc734f7da7` |

Verified: size stable across repeated reads, carries the new pin and not the
previous one, and the window opens.

### Worker deployment

Host `77.104.167.148`, SSH port `42407`.

- Checkout moved from `3d0d5aa` to `4edfcc0`.
- Only the **realtime** image was rebuilt and its container recreated. API,
  Seed-VC, RVC and TTS kept their existing uptime, confirming they were not
  restarted.
- No realtime session was active at the moment of the restart (health reported
  `state: idle`).
- `GET /v1/system` afterwards: `seed-vc`, `rvc`, `tts` and `realtime` all
  `ready`.
- Realtime health: `status: ready`, `state: idle`, `inbound_media: tunnel`.
  This host has no relay configured and no public address on its interface, so
  the tunnel is the correct transport here.

### Verification performed

- `python -m unittest discover -s tests -v` — 10/10 passed.
- `python -m py_compile worker/realtime/service.py` — passed.
- `npm run build` (desktop) — passed before the packaging step.
- Deployed container contains the new gathering deadline and 504 error path.

### Build environment note

The first `npm run app:portable` attempt crashed the Rust compiler with
`STATUS_ACCESS_VIOLATION` (exit code `0xc0000005`) while compiling the crate —
not a code error. A retry with no changes succeeded. The host reported 15.8 GB
of RAM with about 6 GB free at the time. If this recurs, clear the crate's
incremental artifacts (`cargo clean -p cloud-voice-studio`) before investigating
source changes.

### Outstanding acceptance tests

Not yet performed; both need the desktop application driven by hand and, for the
second, a microphone:

1. Job isolation across workers — see `NEXT-AGENT-INSTRUCTIONS.md`.
2. Realtime on this host over the tunnel, including the final word after Stop.

### Open defect found after deployment

The tunnelled realtime session closes with WebSocket `1011 keepalive ping
timeout`, and the session reports `0 blocks` — the worker received no audio.
Diagnosed but deliberately not fixed. Full evidence, the two candidate causes and
the tests that separate them are in
[`docs/realtime-tunnel-keepalive.md`](realtime-tunnel-keepalive.md).

## 2026-09-25 — tunnel diagnostics

- Added tunnel socket, audio-context, microphone-send, converted-receive and
  API-poll counters to the Realtime technical log.
- The UI now reports `connecting` until the WebSocket actually opens and rejects
  a suspended audio context instead of showing a false live state.
- Removed the duplicate direct playback route that could cause echo.
- Portable executable: `desktop/src-tauri/target/release/cloud-voice-studio.exe`,
  11,302,912 bytes, SHA-256
  `974B7C33A3A0E328CBCDF1E591DDD8669D5C858AAAE70DF5E71141D41A30BE8F`.
- `npm run build`, `npm run app:portable`, and all 10 Python tests passed.
- Desktop-only update; no worker restart or deployment is required.

## 2026-12-11 — rental, local worker and connection fixes

- Added the Rent GPU page for Vast.ai VM instances and the Run locally page for
  WSL2. See `docs/UPGRADE-PLAN.md`.
- The connection is now shared, so a long upload no longer blocks other
  requests. Credentials are keyed by `user@host:port`, a 401 at connect refetches
  the token, Forget host key was added, and Disconnect now stays disconnected.
- The SSH install runs under `nohup` with a live log and Reattach.
- Worker: restore merges instead of overwriting, archive extraction refuses
  links and caps datasets, and jobs check free disk first. The installer pins
  worker `3328ce4`. It must be pushed to GitHub before a server can install it.
- Portable executable: `desktop/src-tauri/target/release/cloud-voice-studio.exe`,
  11,813,888 bytes, SHA-256
  `B34043F96A88A12EE3F6D65EEAA03997CBE530439C0F5DA9D1E0B67A61B4C9EF`.
- Tests: 14 Rust tests, including the Bash install-script tests, plus a Rust
  end-to-end test against the real API; 18 Python tests; `npm run build`.
- No GPU conversion was run: the RTX 3090 host refused connections.

## 2026-12-11 — HTTPS for provider APIs

- Fixed "Could not reach Vast.ai: error sending request". reqwest was built
  without a TLS backend because the worker is only reached over plain HTTP
  through the SSH tunnel. It now uses `native-tls` (Windows Schannel and the
  Windows certificate store).
- Network errors now include the underlying cause (DNS, TLS, proxy).
- `vast::tests::live_https_reaches_vast` checks a real HTTPS round trip.
- Portable executable: 12,033,024 bytes, SHA-256
  `253D56C73B880150BA46F905737A1AA007FBF18C037385968404E0834A535D4B`.
  Desktop-only; the worker pin is unchanged (`3328ce4`).

## 2026-12-11 — native runtime, rental rebuild, This PC, OpenVoice, redesign

Worker revision `8690060b1c1a0659ff878cbf307c7a6d6f7bec15` (not yet pushed to GitHub).

| Field | Value |
| --- | --- |
| Path | `desktop/src-tauri/target/release/cloud-voice-studio.exe` |
| Size | 12,879,360 bytes |
| SHA-256 | `405A13AB8134FB98D58222F1E2B7179388234E688FC3AAFE0CD0BB6066BBBDB8` |
| Installer pin | `WORKER_RELEASE = 8690060b1c1a0659ff878cbf307c7a6d6f7bec15` |

Verified: all Rust tests (22, live ones included) and Python tests (33); native API
and OpenVoice installs on this PC (CPU); the exe carries the new pin.

## 2026-12-12 — first live GPU run (RTX 3090 Ti, Vast) and its fixes

Worker revision `dc9a916d4d2f4b86e4ac462de2a0ce341be3d8a7` (not yet pushed to GitHub).

| Field | Value |
| --- | --- |
| Path | `desktop/src-tauri/target/release/cloud-voice-studio.exe` |
| Size | 12,884,992 bytes |
| SHA-256 | `4D02B58427442ACADE49B52E58E00843252ED552A20E933F91FB5C5E795B9419` |
| Installer pin | `WORKER_RELEASE = dc9a916d4d2f4b86e4ac462de2a0ce341be3d8a7` |

Live run on instance 65400284 (RTX 3090 Ti, driver 595.91, container, native
runtime), worker uploaded over SSH because the commits were not on GitHub yet.
Total cost $0.20 for about 35 minutes; destroyed afterwards.

- Install from a clean machine: about 7 min; re-run as an update: 35 s.
- Seed-VC conversion 4 s warm (16 s first); OpenVoice conversion 1 s. Both moved a
  89 Hz source to about 174 Hz, matching the 176 Hz reference.
- TTS: Kokoro EN 4 s; OpenVoice EN, ES, FR (first use of each downloads its model).
- Realtime tunnel test: low-latency and balanced, 10 s and 65 s streams, speech kept
  and silence returned silent. Backup download works.

Fixed:
- `filelock.py` shadowed the filelock package and crashed realtime on Linux; renamed
  to `portable_lock.py`, updates delete retired service files, and a test forbids
  engine modules named after dependencies.
- First live session loaded the model mid-stream, so queued microphone audio became
  permanent delay. Realtime `/v1/warmup` runs before the tunnelled stream opens.
- Unpublished worker revision: the installer now says to push instead of exiting
  128 silently, and install failures quote the log line that explains them.
- Tunnel logs were never deleted (9,452 files); they are removed with the tunnel and
  at startup.
- Base-image uv variables (UV_NO_CACHE, UV_PYTHON_BIN_DIR) are ignored by the installer.
- Launch panel: relay retries read as waiting, not errors; the Vast login banner is
  hidden from the install log; the sidebar labels an old server as "last used".
