# Fluxer Studio Portable — living specification

This is the authoritative specification of this fork. It is updated in
the same commit as any behaviour change. If code and this document
disagree, that is a bug in one of them; fix both together.

- Upstream: `fluxerapp/fluxer` (Electron desktop: `fluxer_desktop` +
  `fluxer_app`). The Flutter client is out of scope.
- Current upstream base: `3f98a80d66706abfe752dc363235b414f1681c63`
  (2026-12-13). Branch: `portable-phase1`.
- Original requirements: `FLUXER_FULL_FEATURE_PORTABLE_DEVELOPMENT_REQUIREMENTS_v0.1.md`
  (user-supplied). This spec records what is actually built.

## 1. Invariants (never break these)

1. Portable mode writes nothing to the host outside its data folder:
   no protocol-handler registration, no `.desktop` entry, no autostart,
   no shortcuts/JumpList, temp files inside the data folder. Opt-in
   flags exist for protocol registration only.
2. No silent fallback: if the portable data folder is unwritable or
   out of space, the user chooses (other folder / continue when only
   low on space / standard folder with explicit consent / quit).
3. The call-mic path never requires Pro Tools or any DAW:
   mic → Voice FX / VST3 host → Fluxer transport.
4. DAW Share is an independent source, never routed into the voice-mic
   destination by default, and never processed by Voice FX, noise
   suppression, AEC or AGC.
5. Stereo is preserved end to end (interleaved float32, 48 kHz). Mono
   downmix is explicit only, never a side effect.
6. No built-in noise suppression/removal. User-added VST3 processing
   is allowed. No Plutonium shop funnel, gifts, cat feature or in-app
   help centre. Premium entitlement checks (feature gates) stay.
7. Discord integration uses the official Bot API only (no self-bot),
   requires DAVE E2EE, and never stores the bot token in plaintext.
8. Secrets are referenced by name in profiles, never stored in them.
9. Unverified OS/DAW/plugin/device combinations are labelled
   unverified; numeric claims require measurements.

## 2. Patch series (one concern per commit)

| Commit | Scope | Upstream files touched |
| --- | --- | --- |
| `9001e5b` | Portable foundation: data preflight, temp containment, protocol opt-in, fallback dialog, `PORTABLE.md` | `UserDataPath.ts`, `Bootstrap.ts`, `DeepLinks.ts`, `LinuxDesktopEntry.ts`, `LaunchOptions.ts`, `MainI18n.ts` |
| `917836e` | Host-isolation guards + studio core (`src/studio/*`) | `JumpList.ts`, `WindowsShortcuts.ts`; rest is new files |
| `0deb1f3` | Studio IPC + portable packaging script | `index.ts` (one phase line); rest is new files |
| `adfbd5d` | Design/status doc + portable release CI | new files only |

Design rule for maintainability: **new behaviour lives in new files**
(`src/studio/`, `src/common/PortableData.ts`, scripts, docs). Edits to
upstream files stay minimal and mechanical so rebasing onto a new
upstream is mostly conflict-free. Phase 7 deletions in `fluxer_app`
are the exception; they are kept as separate, clearly-scoped commits.

## 3. Portable behaviour (implemented)

- Detection: `--fluxer-portable`, `FLUXER_PORTABLE`, or `.portable`
  marker next to the executable (upstream mechanism, kept).
- Data: `data/<channel>/` next to the executable; `userData`,
  `sessionData`, logs, crash dumps and **temp** (`tmp/`) inside it.
  `TMPDIR`/`TEMP`/`TMP` are set for child processes. Temp entries
  older than 7 days are cleaned at startup.
- Preflight (`PortableData.checkPortableDataDirectory`): real write
  probe + free-space check (default minimum 256 MiB,
  `FLUXER_PORTABLE_MIN_FREE_MB`). Issue kinds: `read-only`,
  `not-writable`, `insufficient-space`, `path-too-long`, `unknown`.
- Override: `--fluxer-portable-data=<path>` /
  `FLUXER_PORTABLE_DATA_DIR` for read-only app folders.
- Protocol: `fluxer://` registration skipped in portable mode unless
  `--fluxer-register-protocol` / `FLUXER_PORTABLE_REGISTER_PROTOCOL=1`.
  An existing installed registration is never removed or stolen.
- Also suppressed in portable mode: Linux desktop entry, Windows
  JumpList tasks, Windows shortcut repair, autostart (upstream).

## 4. Studio core (implemented, unit-tested)

Pure TypeScript in `fluxer_desktop/src/studio/`, no Electron imports,
so it survives upstream renderer/main restructuring:

- `Types.ts` — profile schema v1: sources, strips, buses, routes,
  scenes, Voice FX chain, VST3 slots, DAW Share, Discord (secrets by
  name only). `defaultStudioProfile()` encodes invariant 4.
- `Mixer.ts` — dB/gain, balance pan law (centre unity, favoured side
  never boosted), peak/RMS/clip meters, solo/mute mixing, bus gain,
  routing validation (cycles, duplicates, unknown endpoints,
  DAW-into-voice, system-audio feedback risk).
- `VoiceFx.ts` — stateful stereo DSP: gain, high-pass, peaking EQ,
  compressor, gate, limiter; dry/wet and bypass.
- `Scenes.ts` — scene CRUD/switching without stream restart,
  placements, live-share quality presets (48 kHz stereo).
- `Vst3Host.ts` — `.vst3` scanning, `moduleinfo.json` class IDs, slot
  re-resolution by classId → path → name, helper-process protocol
  (JSON control + shared-memory audio), dry-bypass on helper
  crash/timeout (5 s); a single plugin failing to load is bypassed
  individually so long chains keep working. Chains hold up to 16
  slots (requirement: 10+) with add/remove/reorder/duplicate. Plugins are never bundled or copied.
- `DawShare.ts` — per-OS input matrix with `hearsExclusiveDaw` flags.
  Defaults: Windows ASIO loopback, macOS ScreenCaptureKit, Linux
  PipeWire monitor. Mono channel pairs are rejected.
- `DiscordBridge.ts` — state machine; adapters without DAVE are
  rejected; token via credential store by name; Fluxer and Discord
  sending fail independently.
- `ProfileStore.ts` — atomic save (temp + fsync + rename, `.bak`
  kept), load fallback profile → backup → default with source
  reported, plain-text tokens stripped, newer schema rejected.
- `StereoCheck.ts` — L-only/R-only test signal and verdict
  (preserved/swapped/mono/duplicated/silent).

IPC (`src/main/StudioIpc.ts`): `fluxer-studio:get-profile`,
`save-profile`, `validate-routing`, `scan-vst3`, `daw-share-options`,
`portable-status`. Saving returns routing/DAW problems as warnings
instead of blocking, so work in progress is never lost.

## 5. Packaging (implemented)

- `scripts/package-portable.mjs`: electron-builder unpacked dir →
  staged folder + `.portable` marker + `data/` + `PORTABLE.md` →
  ZIP + `.sha256`. Signing must happen before packaging; the script
  never modifies inside the app bundle.
- `.github/workflows/portable-release.yml`: Windows-first matrix
  (x64/arm64) with the pinned Rust toolchain (1.100.1 + wasm32 target)
  installed explicitly, since `scripts/build.mjs` shells out to cargo.
  macOS (needs Developer ID + notarization credentials) and Linux
  (needs patched Electron via `FLUXER_ELECTRON_DIST`, or
  `FLUXER_ALLOW_STOCK_ELECTRON=1`) entries are documented in the
  workflow header for re-adding. Unsigned until Azure Trusted Signing
  credentials are provided as CI secrets. The version input must be
  numeric x.y.z.

## 6. Not yet implemented / unverified

- Native VST3 helper binary + shared-memory audio transport.
- Renderer UI for scenes/mixer/routing (IPC is ready).
- Live transport wiring: LiveKit publish of the live bus, Discord
  voice adapter (`@discordjs/voice` with DAVE).
- Phase 7 deletions in `fluxer_app` are applied (185 files removed,
  136 edited; esbuild syntax-checked, residual references audited).
  Still pending: full typecheck/build, `package.json` dependency
  removal, lingui re-extraction, theme variable regeneration.
- Real-device verification: Windows/macOS, Pro Tools + interface,
  real VST3 plugins, Discord server, Fluxer stereo end to end.
- Full workspace build/typecheck (needs Node 26 + pnpm + Rust).

## 6.1 Windows-first completion (2026-12-13)

- Pro Tools Share: Windows capture endpoints are classified and ranked
  (ASIO loopback > virtual cable > WASAPI loopback); the preset routes
  the chosen stereo input into the live bus for Fluxer Live + Discord,
  never into the voice call (`src/studio/WindowsAudio.ts`).
- Discord Bot: token is entered in the studio settings window
  (`--fluxer-studio`), encrypted with Electron safeStorage (DPAPI on
  Windows) inside the portable data folder, never stored in the
  profile; invite URL uses minimum permissions
  (`src/studio/DiscordSetup.ts`, `src/main/StudioSecrets.ts`).
  Note: safeStorage keys are host-bound, so the token must be
  re-entered when the portable folder moves to another PC.
- Builds are unsigned for now (no certificate); SmartScreen guidance
  is in `PORTABLE.md`. Verify SHA-256 before running.

## 6.2 Lightweight and stability (2026-12-13)

- Removed features (Phase 7) cut ~12.4 MB of source/assets including
  the ~24 MB noise-suppression models in the real tree.
- Portable packaging strips source maps and Electron locales other
  than en-US/ja, and reports the bytes saved.
- Optional paths fail independently: VST3 per-plugin bypass, Discord
  reconnect backoff + circuit breaker, helper heartbeat watchdog
  (`src/studio/Stability.ts`). A failure never takes the call down.
- Profile saves are atomic with backup; portable preflight refuses
  silent fallback. Windows-only CI keeps the build surface small.

- CPU/memory: activity-based power management
  (`src/studio/Activity.ts`). Not in a call = all VST3 plugins
  bypassed and unloaded (helper exits, memory returned), Voice FX /
  DAW capture / compositing / meters inactive. Only the paths in use
  wake; deactivation is debounced (10 s grace) to avoid load/unload
  thrash, activation is immediate and audio passes dry until the
  chain is active, so savings never risk call stability.

## 7. Change log

- 2026-12-13: portable-release CI made Windows-first (x64/arm64) with explicit Rust setup; mac/Linux entries parked with their prerequisites documented in the workflow header.
- 2026-12-13: Windows-first completion (Pro Tools preset, Discord token entry, studio window, unsigned-build note).
- 2026-12-13: spec created from the implemented patch series above.
  Update this section with every behaviour change, newest first.
