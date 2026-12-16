# Fluxer Studio Portable — design and status

> Historical Phase 0 audit record (2026-12-13, upstream `3f98a80`).
> It is NOT the current specification: the canonical documents are
> `docs/SPEC.md` in this repo and `~/workspace/fluxer-portable/REQUIREMENTS.md`
> (v0.2). Where this file disagrees with them (native engine, renderer UI,
> Discord actions, gate-only processing, update channels), they win.
> Status corrected 2026-12-14 during the consistency audit.

## Architecture decisions

- **Voice Mic path**: microphone → input preamp → insert chain (built-in
  EQ/comp/limiter/gate inserts mixed with VST3, max 16 slots, direct input
  only) → Fluxer voice transport. DAW Share is never a required relay in
  this path. Built-in noise suppression and AEC are intentionally absent.
- **VST3 hosting**: native Rust audio engine in a separate process
  (`native/studio-engine/`, crash isolation), control via stdin JSON,
  events via stderr JSON, audio via stdout binary PCM frames (`FXP2`, proof-episode stamped).
  A failed/crashed slot is bypassed and blacklisted per class+module
  (WaveShell plug-ins enumerated individually). VST3 SDK 3.8+ is
  MIT-licensed; do not use pre-3.8 SDKs or GPLv3 bindings.
- **DAW Share**: independent source. Input selection has three groups
  (input devices incl. interface loopback pairs, output-device loopback,
  app output via WASAPI process loopback with own-tree exclusion); ASIO
  exclusive output is a documented blind spot with a silence warning.
  Virtual audio devices/drivers are never required or recommended.
  See `src/studio/DawShare.ts` and SPEC §2.3.
- **Live Share**: screen/window/app/camera/region capture plus audio
  share (designated output, no video). The former scene feature was
  removed completely on 2026-12-15. Existing OS capture modules
  (win-process-loopback, mac-app-audio, linux-audio-capture) already
  emit 48 kHz stereo PCM and are the capture layer to reuse.
- **Mixer / routing**: virtual stereo buses, per-source strips
  (fader/mute/solo/pan/monitor), route graph validation including cycle
  and feedback detection (`src/studio/Mixer.ts`). Stereo is interleaved
  float32 end to end; mono downmix is explicit only.
- **Discord**: official bot only, DAVE E2EE required (enforced by Discord
  since 2026-03-01), token entered in settings and stored safeStorage-
  encrypted in the portable data folder, never in plain text or logs.
  Token-only operation, fixed invisible presence, always-on notifications,
  Discord mode screen with the full bot action set (SPEC §2.4). Sending is
  independent from Fluxer.
- **Portable data**: profile and all writable state live in the portable
  data directory; atomic saves with backup (`src/studio/ProfileStore.ts`,
  `src/common/PortableData.ts`, `PORTABLE.md`). Official auto-update,
  canary/development channels and tray residence are removed; updates are
  manual ZIP replacement keeping `data/`.

## Current status

Implemented and unit-tested in this branch:

- Portable foundation: protocol-handler opt-in, temp containment,
  writable/space preflight with user choice, JumpList/shortcut guards.
- Studio core: types, mixer/routing, Voice FX DSP, VST3
  discovery + helper controller, DAW Share input model, Discord bridge
  state machine, profile persistence, stereo verification helpers.
- Main-process IPC (`src/main/StudioIpc.ts`) and portable packaging
  script (`scripts/package-portable.mjs`, ZIP + SHA-256).

Implemented since Phase 0 (see SPEC §4 for honest state labels): native
Rust audio engine, renderer studio tab + bottom mixer + Discord mode,
LiveKit separate-track PCM bridge, Discord bot actions/notifications.

Not yet done / not verifiable in the current environment:

- Real-device verification: Windows DAW + audio interface, real VST3
  plug-ins (incl. Waves), real Discord server, Fluxer stereo end to end.
- macOS/Linux builds (planned; Windows first. Linux implementation
  exists on the `portable-linux` branch, not yet merged into
  `portable-phase1`; see SPEC §1 matrix). Code signing: no
  certificate by decision; Windows builds are unsigned with SmartScreen
  guidance in `PORTABLE.md`.
- Full workspace typecheck/build runs in CI (Node 26 + pnpm + Rust).

## Feature removals (Phase 7)

Plutonium shop/upsell, gifts, neko, help-centre links and built-in noise
suppression are removal targets. Premium entitlement checks (feature
gates) stay. The largest size win is the DeepFilterNet3 model assets
(~24.4 MB). See the deletion audit for file-level scope.
