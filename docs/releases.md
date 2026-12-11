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
- Worker (not yet deployed): restore merges instead of overwriting, archive
  extraction refuses links and caps datasets, and jobs check free disk first.
  These reach a server only after they are committed and `WORKER_RELEASE` is
  bumped to that commit.
- Portable executable: `desktop/src-tauri/target/release/cloud-voice-studio.exe`,
  11,813,888 bytes, SHA-256
  `EC63032CCB4842F0A78B818313E24B59816B517722864C6984F948DE0816C2A8`.
  It still pins worker `4edfcc0`.
- Tests: 14 Rust tests, including the Bash install-script tests, plus a Rust
  end-to-end test against the real API; 18 Python tests; `npm run build`.
- No GPU conversion was run: the RTX 3090 host refused connections.
