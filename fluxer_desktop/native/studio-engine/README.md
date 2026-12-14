# studio-engine — Fluxer Studio native audio engine

Separate-process Rust engine (never loaded into Electron). Windows is
the shipping target; other platforms compile as a stub that reports
`unsupported` (Linux paused, macOS not shipping — see SPEC).

## Modes

- `studio-engine` — serve mode (spawned/supervised by Electron main,
  `src/main/StudioEngine.ts`).
- `studio-engine scan <path-to-.vst3>` — throwaway scan process.
  Prints one JSON object to stdout:
  `{"path": "...", "classes": [{"classId": "HEX", "category": "...", "name": "...", "path": "..."}]}`
  Exit code 0 = scanned, 1 = load failure, non-zero/signal = crash
  (Electron blacklists the plugin). Scanning never loads plugins into
  the long-lived engine or Electron.

## Serve protocol

### stdin — JSON-lines commands

```json
{"type":"configure","profile":{ "...": "StudioProfile (Types.ts shape), plus ownProcessId" }}
{"type":"activity","inCall":true,"liveSharing":false,"discordSending":false,"studioUiVisible":true}
{"type":"open-editor","slotId":"..."}
{"type":"ping"}
{"type":"shutdown"}
```

`ownProcessId` (Electron main pid) is required for process-loopback
own-tree exclusion; without it the engine refuses that capture rather
than risk echoing the other party's voice back.

### stderr — JSON-lines events

```json
{"type":"ready","version":"0.1.0","platform":"windows"}
{"type":"levels","voiceDb":-12.3,"liveLeftDb":-9.0,"liveRightDb":-9.1}
{"type":"silence-warning","source":"input-1","silent":true,"message":"..."}
{"type":"latency","totalSamples":512,"totalMs":10.67,"slots":[{"slotId":"...","latencySamples":512,"failed":false}]}
{"type":"load-failed","slotId":"...","reason":"..."}
{"type":"plugin-crashed","slotId":"...","reason":"..."}
{"type":"error","message":"..."}
{"type":"pong"}
```

### stdout — binary PCM frames

`'FXP1' | bus u8 | channels u8 | frames u16 LE | seq u32 LE | f32 LE samples`

- bus 0: voice (mono, gate → VST3 chain → strip), 48 kHz
- bus 1: live/mix (stereo, mixer input capture → own strip → bus →
  latency compensation delay), 48 kHz

Frames are 480 samples (10 ms). Underrun is zero-filled; the engine
never blocks on capture.

## Audio paths

- Mic: WASAPI shared capture (default or configured endpoint) →
  resample to 48 kHz stereo → gate (only built-in processor) → VST3
  chain (max 16, per-slot dry bypass) → voice strip → mono bus.
- Mixer inputs: `sources[]` kind `mixer-input` (`input-1`,
  `input-2`, ...), each with its own strip, routes and capture:
  interface loopback input pair as WASAPI capture
  (`asio-loopback`, per-source `channelPairStart`), render
  loopback (`wasapi-loopback`), or WASAPI process loopback
  (`wasapi-process-loopback`: target app incl. children, own
  process tree always excluded and revalidated). An unmigrated
  profile's legacy `dawShare` selection is synthesized as
  `input-1...` so capture is preserved. ASIO-output apps are
  inaudible to loopback — aggregate silence over the captured
  inputs raises `silence-warning` (reported under the first
  captured source id), capture is never faked. Levels are per
  source id. No virtual device/driver/admin/registry, ever.
- Resampling: windowed-sinc to 48 kHz at the input; device rate
  changes re-initialize capture with backoff and follow the new rate.
- Latency: per-slot `getLatencySamples` summed, reported via `latency`
  event, and compensated on the live bus (plus user ms offset).

## Power

Idle activity stops all capture threads and unloads every plugin.
Electron also stops this process after `settings.powerGraceMs`
(default 10 s), so idle CPU/memory is zero. Activation is immediate;
audio passes dry/silent until captures and plugins are ready.

## Build

```sh
cargo build --release            # host
cargo build --release --target x86_64-pc-windows-msvc
cargo test                       # DSP/config unit tests
```

CI: see `fluxer_desktop/scripts/build-studio-engine.mjs` and SPEC §5.
The binary ships via electron-builder `extraResources` into
`resources/studio-engine/` inside the portable folder.

## Mixer graph, safety caps, drift (2026-12-14)

- Every profile route is a real audio path (`src/graph.rs`): post-fader
  sends (fixed; Pre/Post switching removed), send pan / follow-main-pan,
  bus-to-bus and bus-to-destination
  routes, master gain/mute/pan, Solo Safe. `levels` events include per-bus
  `buses: [{busId,leftDb,rightDb,clip}]`. Every mixer input owns
  its strip and routes (no mirrored send or shared strip); an
  input without a route stays silent, and the legacy empty route
  table keeps voice→Voice / first mixer input→Live. The live
  PCM bus is shared: `fluxer-live` destination wins, `discord-bot` is the
  fallback (Discord adds its own trim in Electron; not an independent mix).
- Feedback cap covers all mixer gain stages: total loop gain (route gains
  + input preamps + post-fader fader gains) is capped at -12 dB; cycle
  legs read the previous block (10 ms loop delay). Assignments are kept.
  Insert-chain gain is user/plugin dependent and not bounded by this cap.
- Render-loopback self-capture: `wasapi-loopback` input reaching a send
  destination or local monitor is detected, warned about, and gain-capped
  (it recaptures Fluxer playback; process loopback excludes the own tree
  and is not capped).
- Clock drift: capture ring fill drives a smoothed resampler ratio
  correction (priming-aware, deadband, clamped to ±2000 ppm).
- VST3 preload: new/changed slots load on a preload thread while the
  previous chain / dry audio passes; swap at a block boundary. Existing
  instances are reused across reorder/built-in tweaks. Editor requests
  queue through the same preload. Mono/aux-bus plugins are adapted via
  bus-arrangement negotiation and full bus buffer sets; the editor thread
  owns its HWND/message pump; controller state is synced via
  `setComponentState` and `IComponentHandler` restart flags re-read
  latency. Meter fps is capped by the effective quality tier injected by
  Electron (`settings.effectiveQualityTier`).
- Honest labels: implemented + unit-tested + Windows-target type-checked;
  real WASAPI devices, real VST3/WaveShell plugins and editors are not
  yet verified on a real Windows machine.
