# Fluxer Studio Portable — design and status

This document records the Phase 0 audit conclusions and the current
implementation status for the full-feature portable build. The detailed
audit reports (audio paths, deletion targets, packaging/SDKs) were
produced against upstream commit `3f98a80`.

## Architecture decisions

- **Voice Mic path**: microphone → built-in Voice FX (`src/studio/VoiceFx.ts`)
  and/or VST3 helper process → Fluxer voice transport. Pro Tools is never
  in this path. Built-in noise suppression is intentionally absent.
- **VST3 hosting**: separate helper process (crash isolation), control via
  newline-delimited JSON, audio via shared-memory ring buffer. The
  controller in `src/studio/Vst3Host.ts` falls back to dry input on load
  failure, crash or timeout. VST3 SDK 3.8+ is MIT-licensed; do not use
  pre-3.8 SDKs or GPLv3 bindings.
- **DAW Share**: independent source. Windows ASIO-driver loopback first
  (WASAPI loopback cannot hear exclusive ASIO), macOS ScreenCaptureKit,
  Linux PipeWire monitor/JACK, virtual/hardware loopback as alternatives.
  See `src/studio/DawShare.ts`. It is never routed into the voice mic
  destination by default; routing validation flags it if configured.
- **Scenes / Live Share**: scene model with instant switching that does
  not restart the stream (`src/studio/Scenes.ts`). Existing OS capture
  modules (win-process-loopback, mac-app-audio, linux-audio-capture)
  already emit 48 kHz stereo PCM and are the capture layer to reuse.
- **Mixer / routing**: virtual stereo buses, per-source strips
  (fader/mute/solo/pan/monitor), route graph validation including cycle
  and feedback detection (`src/studio/Mixer.ts`). Stereo is interleaved
  float32 end to end; mono downmix is explicit only.
- **Discord**: official bot only, DAVE E2EE required, token read from the
  OS credential store by name and never stored in the profile
  (`src/studio/DiscordBridge.ts`). Sending is independent from Fluxer.
- **Portable data**: profile and all writable state live in the portable
  data directory; atomic saves with backup (`src/studio/ProfileStore.ts`,
  `src/common/PortableData.ts`, `PORTABLE.md`).

## Current status

Implemented and unit-tested in this branch:

- Portable foundation: protocol-handler opt-in, temp containment,
  writable/space preflight with user choice, JumpList/shortcut guards.
- Studio core: types, mixer/routing, scenes, Voice FX DSP, VST3
  discovery + helper controller, DAW Share input model, Discord bridge
  state machine, profile persistence, stereo verification helpers.
- Main-process IPC (`src/main/StudioIpc.ts`) and portable packaging
  script (`scripts/package-portable.mjs`, ZIP + SHA-256).

Not yet done / not verifiable in the current environment:

- Native VST3 helper binary and shared-memory audio transport.
- Renderer settings UI for scenes/mixer/routing (IPC is ready).
- Live transport wiring (LiveKit publish of the live bus, Discord voice
  adapter on `@discordjs/voice` with DAVE).
- Real-device verification: Windows/macOS, Pro Tools + audio interface,
  real VST3 plugins, Discord server, Fluxer stereo end to end.
- Code signing: Windows Azure Trusted Signing and macOS Developer ID +
  notarization need credentials; without them builds are unsigned.
- Full workspace typecheck/build (needs Node 26 + pnpm + Rust toolchain).

## Feature removals (Phase 7)

Plutonium shop/upsell, gifts, neko, help-centre links and built-in noise
suppression are removal targets. Premium entitlement checks (feature
gates) stay. The largest size win is the DeepFilterNet3 model assets
(~24.4 MB). See the deletion audit for file-level scope.
