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
{"type":"silence-warning","source":"daw-share","silent":true,"message":"..."}
{"type":"latency","totalSamples":512,"totalMs":10.67,"slots":[{"slotId":"...","latencySamples":512,"failed":false}]}
{"type":"load-failed","slotId":"...","reason":"..."}
{"type":"plugin-crashed","slotId":"...","reason":"..."}
{"type":"error","message":"..."}
{"type":"pong"}
```

### stdout — binary PCM frames

`'FXP1' | bus u8 | channels u8 | frames u16 LE | seq u32 LE | f32 LE samples`

- bus 0: voice (mono, gate → VST3 chain → strip), 48 kHz
- bus 1: live/mix (stereo, DAW/app capture → strip → bus → latency
  compensation delay), 48 kHz

Frames are 480 samples (10 ms). Underrun is zero-filled; the engine
never blocks on capture.

## Audio paths

- Mic: WASAPI shared capture (default or configured endpoint) →
  resample to 48 kHz stereo → gate (only built-in processor) → VST3
  chain (max 16, per-slot dry bypass) → voice strip → mono bus.
- DAW Share: interface loopback input pair as WASAPI capture
  (`asio-loopback`, channel pair selectable), render loopback
  (`wasapi-loopback`), or WASAPI process loopback
  (`wasapi-process-loopback`: target app incl. children, or system
  audio excluding Fluxer's own process tree). ASIO-output DAWs are
  inaudible to loopback — silence raises `silence-warning`, capture is
  never faked. No virtual device/driver/admin/registry, ever.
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
