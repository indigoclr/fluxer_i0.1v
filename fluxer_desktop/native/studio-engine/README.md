# studio-engine — Fluxer Studio native audio engine

Separate-process Rust engine (never loaded into Electron). Windows and
Linux are wired under the same minimal configuration (SPEC §0.5);
macOS is not shipping. Canonical design/state: `docs/SPEC.md` §0.5 and
`REQUIREMENTS.md` §0.5 — this README is a protocol summary only, and
where it disagrees with §0.5, §0.5 wins.

Do not use a stale `dist-bin/studio-engine` binary as evidence for the
current source: rebuild from source first (`cargo build --release`)
and check the binary date. Packaging rebuilds/verifies the engine.

## Modes

- `studio-engine` — serve mode (spawned/supervised by Electron main,
  `src/main/StudioEngine.ts`).
- `studio-engine scan <path-to-.vst3>` — throwaway scan process.
  Prints one JSON object to stdout:
  `{"path": "...", "classes": [{"classId": "HEX", "category": "...", "name": "...", "path": "..."}]}`
  Exit code 0 = scanned, 1 = load failure, non-zero/signal = crash.
  Scanning never loads plugins into the long-lived engine or Electron.
- `studio-engine list-audio` — device enumeration JSON. On Linux
  without `pactl` it reports that explicitly; default-device capture
  can still work via libpulse.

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

`ready` / `levels` / `silence-warning` / `latency` /
`latency-diagnostics` / `load-failed` / `plugin-loaded` /
`plugin-loading` / `editor-opening` / `editor-opened` /
`editor-closed` / `editor-failed` / `plugin-state` / `error` / `pong`.

### stdout — binary PCM frames

`'FXP2' | bus u8 | channels u8 | frames u16 LE | seq u32 LE | proof-episode u32 LE | f32 LE samples`
(the episode stamp binds share-containing bus 2/252 frames to the
separation-proof verdict that generated them; main drops+counts
frames from a superseded episode),
48 kHz stereo.

- bus 1: Master OUT — the one transmitted signal; also the local
  Monitor playback and mic-test return signal (they listen to Master
  OUT itself, there is no separate monitor/mic-test path).
- bus 2: direct share audio (bypasses mixer routing/Master/PTT).
- bus 253: Discord send, Master only (Discord-only trim is
  applied in Electron).
- bus 252: Discord send, Master + designated-output direct share
  (only under a fresh Proven separation proof).

There is no Voice/Mix split bus. Underrun is zero-filled; the engine
never blocks on capture.

## Audio paths (minimal configuration, SPEC §0.5)

Exactly: standard-IN fixed track ×1 (center-monoized at entry, main
output fixed to Master plus one post-fader send to the Bus) +
additional stereo input track ×1 (output Master / Bus / OFF, one
destination) + stereo Bus ×1 (output fixed to Master) + Master ×1
(meter-only: no inserts, no pan, no operable fader, no hidden gain).
Excess tracks/routes/master inserts in saved profiles are preserved
as saved values but neither displayed nor wired; the engine
normalizes to the minimal configuration as well.

- Capture: Windows WASAPI shared mode (endpoint, IF loopback pair
  with channel-pair selection, render loopback, process loopback
  target+children with own tree always excluded). Linux PipeWire
  (Pulse compatibility) / PulseAudio via runtime-dlopened
  libpulse-simple (not bundled; absence is an explicit error, the
  engine still starts), monitor loopback, and `pw-record` app output
  with own-tree exclusion. Linux alternate channel pairs are captured
  all-channel in the source's own layout and the selected pair is
  extracted locally; if the layout cannot be validated the capture is
  an explicit error with no send — a different pair is never recorded
  silently.
- Resampling: to 48 kHz immediately after input; chain/mixer/send are
  48 kHz stereo. Clock drift is corrected from capture-ring backlog
  (target 240 frames = 5 ms) on Windows and Linux paths.
- Inserts: built-ins (iEQ/iGATE/iCOMP/iLIMIT) are direct DSP nodes in
  the same chain as external VST3, freely reorderable, 0 latency.
  A plugin load failure/crash/process failure silences only that
  track with a `!` badge and reason — never dry pass past a visible
  insert (manual bypass excepted) and never a raw-mic fallback.
  Other tracks and the call continue.
- Feedback: output-as-input is allowed; an actual feedback loop shows
  the path, warns, caps effective loop gain to ≤ −12 dB (peak and RMS
  measured, Bus contributions measured pre-sum per contribution),
  offers one-click mute, and keeps the assignment and saved gain.
  Limits of the guard are documented in SPEC §0.5.
- Silence warning: only in abnormal states (selected+routed but no
  capture, or established capture silent while sending/mic-testing).
  Normal idle, unselected inputs and informational notes do not warn.

## Power

Idle activity stops all capture threads and unloads every plugin.
Electron also stops this process after the power grace period
(10 s fixed), so idle CPU/memory is zero. Dynamic displays stop
while invisible; audio processing continues.

## Build

```sh
cargo build --release            # host
cargo test                       # DSP/config/graph unit tests
```

CI: see `fluxer_desktop/scripts/build-studio-engine.mjs` and SPEC §5.
The binary ships via electron-builder `extraResources` into
`resources/studio-engine/` inside the portable folder.

## Honest labels

Implemented + unit-tested (VM synthetic tests included) is not
real-device verification. Real WASAPI/PipeWire devices, real
VST3/WaveShell plugins and editors, real window-manager behaviour
(Linux editor always-on-top is an EWMH request a non-compliant WM
may ignore; `IRunLoop` is unimplemented on Linux), DAW/IF paths and
Discord/Fluxer peers remain unverified until real-device acceptance
(Gate 0→1→2→3→4→5→long soak) passes.
