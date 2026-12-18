// SPDX-License-Identifier: AGPL-3.0-or-later
//! Linux capture: PipeWire (via its PulseAudio compatibility layer) or
//! PulseAudio, feeding 48 kHz stereo f32 into the ring. No virtual
//! devices, no drivers, no admin rights.
//!
//! - Endpoint (mic / interface loopback pair): libpulse-simple record
//!   stream on the named source (`device_id` is the Pulse source name,
//!   `None` is the server default source).
//! - RenderLoopback (output device as input): record stream on the
//!   sink's monitor source (`<sink>.monitor`; `None` uses the server
//!   magic name `@DEFAULT_MONITOR@`). A monitor hears everything sent
//!   to that sink, including Fluxer's own playback. As a mixer input
//!   that path is kept with the self-capture warning / effective-gain
//!   cap; as a direct audio-share designation it is refused before
//!   capture (own playback cannot be separated). It is never used as
//!   a silent fallback for per-app capture.
//! - Channel pair: a pair is never selected by asking the server
//!   for a stereo downmix (that could mix in other pairs). The
//!   source layout (channel count + channel map) is resolved via
//!   `pactl`, the record stream is opened with exactly that layout
//!   (`pa_simple_new` sample spec + `pa_channel_map`), and the
//!   requested pair is extracted locally from the full multichannel
//!   stream. If the layout cannot be verified, the pair is outside
//!   the source, or a multichannel map has unknown/duplicate
//!   positions, capture is refused with an explicit error and no
//!   audio, retrying in case the device (re)appears; a different
//!   pair is never substituted silently and a multichannel source
//!   is never downmixed. The plain stereo request is kept only
//!   where no other pair exists to confuse: a mono source and a
//!   two-channel source (map absent, unknown or duplicated — the
//!   only pair there is), pair 1-2 only; plus the one pragmatic
//!   exception, pair 1-2 on the server default device when
//!   `pactl` cannot answer at all, so the fixed mic still works
//!   without pactl installed. A named device whose layout cannot
//!   be verified (pactl absent/failing, source not listed, spec
//!   and map disagreeing, channel count unknown) is refused
//!   explicitly instead: its pair 1-2 might be one pair of a
//!   multichannel interface, and a stereo request there would
//!   silently downmix every pair into the voice. PulseAudio
//!   caps a stream at 32 channels, so pair starts above 30
//!   (selectable on Windows up to 62) are explicit errors here.
//! - Clock drift: the server resamples to a nominal 48 kHz, but its
//!   clock and the engine tick still drift apart. Both the Pulse
//!   and the `pw-record` path therefore run the same
//!   `DriftController` + resampler as Windows capture, observing
//!   ring fill before each push, and trim standing fill
//!   oldest-first, so a stall backlog cannot become permanent
//!   latency and drift does not turn into periodic drops/underruns.
//! - ProcessLoopback (app output): PipeWire per-node capture via
//!   `pw-record --target <object.serial>` after a `pw-dump` lookup of
//!   the target pid's `Stream/Output/Audio` node. Only the serial is
//!   a target: a node name or object id can be reused by a restarted
//!   or different app (VM-proven), so a stream without a serial is
//!   refused by name instead. `node.dont-reconnect=true` is set on
//!   the capture stream: without it `pw-record` never exits when
//!   the target dies — it streams silence, then the session manager
//!   relinks it to the default source (the mic, or a sink monitor
//!   carrying Fluxer's own playback), silently capturing the wrong
//!   thing (VM-proven, round 23). With it, target death is a prompt
//!   `pw-record` exit. As a backstop for a PipeWire that ignores
//!   the property, a validator thread re-checks every second that
//!   the exact serial+pid node still exists, that the pid is still
//!   the same process (start-time identity, so a reused pid is
//!   never captured) and still outside Fluxer's own tree; audio is
//!   not pushed or announced healthy until its first check passes,
//!   and a vanished/replaced target ends the session with a named
//!   error. The retry loop then re-resolves the same pid (an app
//!   that closed and reopened its stream recovers); an app that
//!   exited and restarted under a new pid is named as such and is
//!   never auto-captured — the user reselects it. If the tools or
//!   the node are missing this reports an honest error and retries;
//!   it never falls back to a sink monitor. Targeting Fluxer's own
//!   process tree is refused outright, at start and on every retry.
//!
//! Establishment proof is a real signal, not intent: an endpoint
//! announces `capture-recovered` only after its first frame lands
//! in the ring (as Windows does on its first packet), and
//! per-app capture only after its first complete frame *and* a
//! graph check confirming the exact target node still exists (a
//! `pw-record` whose target died before it linked streams silence
//! frames that prove nothing). A sink
//! monitor is the one exception: an idle sink legitimately
//! delivers no frames, so its opened stream is the proof
//! (empty-but-valid, distinct from a stalled endpoint, which
//! the engine's frame-stall tracker faults by deadline).
//!
//! libpulse-simple is bound by hand-written FFI (no headers, no extra
//! crates) and loaded with dlopen at runtime, never linked, so a
//! system without it still starts the engine and gets an explicit
//! capture error instead of a silent loader death. A failed
//! dlopen is not cached, so installing the library while Fluxer
//! runs recovers through the normal capture retry. The server
//! resamples to 48 kHz float32 for us (sample spec); a mono source
//! is upmixed by the server. The local resampler only applies the
//! small clock-drift correction described above.
//!
//! `pa_simple_read` blocks until a fragment arrives, and a suspended
//! source (e.g. the monitor of an idle sink) may deliver nothing for
//! a long time. The blocking read therefore runs on an inner thread:
//! stopping a capture closes a gate and returns immediately instead
//! of joining a thread stuck in `read`. The gate serializes the
//! reader's check-and-push against the stop, so a detached reader
//! can never push a stale fragment into a later capture generation
//! (the fixed-input ring is reused across generations); it exits
//! (freeing the stream) as soon as data or an error arrives, or at
//! process exit. Detached blocked readers are capped per
//! source/device and globally, so stop/start cycles on a suspended
//! source cannot accumulate readers (or server streams) without
//! bound, and one wedged source cannot exhaust the budget for the
//! others. Past a cap, new sessions fail explicitly and retry, so
//! capture recovers by itself once blocked readers wake and exit.
//! The alternative — joining a blocked read — would hang config
//! changes and shutdown.

use super::{
    emit_capture_recovered, expected_identity_refusal, record_identity_refusal,
    CaptureActivity, CaptureHealthAnnouncer, CaptureKind, EventSink, Ring, TerminalCause,
    CAPTURE_REOPEN_BACKOFF_CAP_MS,
    CAPTURE_REOPEN_BACKOFF_FLOOR_MS, CAPTURE_RING_TARGET_FRAMES, CAPTURE_RING_TRIM_FRAMES,
    CAPTURE_STALL_MS, CAPTURE_STALL_START_GRACE_MS,
};
use crate::dsp::{DriftController, Resampler};
use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::{c_char, c_void, CString};
use std::io::Read;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

// ---------------------------------------------------------------------
// libpulse-simple FFI (pulse/simple.h, pulse/sample.h, pulse/error.h)
// ---------------------------------------------------------------------

/// `pa_sample_format_t`: PA_SAMPLE_FLOAT32LE = 5, PA_SAMPLE_FLOAT32BE = 6.
#[cfg(target_endian = "little")]
const PA_SAMPLE_FLOAT32NE: i32 = 5;
#[cfg(target_endian = "big")]
const PA_SAMPLE_FLOAT32NE: i32 = 6;
/// `pa_stream_direction_t`: PA_STREAM_RECORD = 2.
const PA_STREAM_RECORD: i32 = 2;

#[repr(C)]
struct PaSampleSpec {
    format: i32,
    rate: u32,
    channels: u8,
}

#[repr(C)]
struct PaBufferAttr {
    maxlength: u32,
    tlength: u32,
    prebuf: u32,
    minreq: u32,
    fragsize: u32,
}

/// `pa_channel_map` (pulse/channelmap.h): a channel count plus one
/// `pa_channel_position_t` per channel, `PA_CHANNELS_MAX` = 32
/// entries; unused entries are `PA_CHANNEL_POSITION_INVALID` (-1),
/// matching `pa_channel_map_init`.
#[repr(C)]
struct PaChannelMap {
    channels: u8,
    map: [i32; PA_CHANNELS_MAX],
}

const PA_CHANNELS_MAX: usize = 32;

/// `pa_channel_position_t` value for a `pactl` channel-map name
/// (pulse/channelmap.h order: mono=0, front-left=1, front-right=2,
/// front-center=3, rear-center=4, rear-left=5, rear-right=6, lfe=7,
/// front-left-of-center=8, front-right-of-center=9, side-left=10,
/// side-right=11, aux0..aux31=12..43, top-center=44,
/// top-front-left=45, top-front-right=46, top-front-center=47,
/// top-rear-left=48, top-rear-right=49, top-rear-center=50).
/// Aliases `left`/`right`/`center`/`subwoofer` are the names
/// `pa_channel_position_from_string` also accepts.
fn channel_position(name: &str) -> Option<i32> {
    Some(match name {
        "mono" => 0,
        "front-left" | "left" => 1,
        "front-right" | "right" => 2,
        "front-center" | "center" => 3,
        "rear-center" => 4,
        "rear-left" => 5,
        "rear-right" => 6,
        "lfe" | "subwoofer" => 7,
        "front-left-of-center" => 8,
        "front-right-of-center" => 9,
        "side-left" => 10,
        "side-right" => 11,
        "top-center" => 44,
        "top-front-left" => 45,
        "top-front-right" => 46,
        "top-front-center" => 47,
        "top-rear-left" => 48,
        "top-rear-right" => 49,
        "top-rear-center" => 50,
        _ => {
            let index: i32 = name.strip_prefix("aux")?.parse().ok()?;
            if !(0..32).contains(&index) {
                return None;
            }
            12 + index
        }
    })
}

enum PaSimple {}

// libpulse is loaded with dlopen at runtime, never linked: a system
// without libpulse-simple.so.0 must not stop the engine process from
// starting (that would be a silent death with no UI explanation).
// Instead capture reports an explicit error naming the missing
// library and the PipeWire-Pulse/PulseAudio requirement, and the
// rest of the app (chat, Discord receive, disconnect) keeps working.
// Bundling libpulse is not done: its dependency chain (libpulsecommon,
// dbus, sndfile, ...) is distribution-specific; PipeWire-Pulse or
// PulseAudio is part of every supported desktop baseline instead.
type PaSimpleNewFn = unsafe extern "C" fn(
    *const c_char,
    *const c_char,
    i32,
    *const c_char,
    *const c_char,
    *const PaSampleSpec,
    *const PaChannelMap,
    *const PaBufferAttr,
    *mut i32,
) -> *mut PaSimple;
type PaSimpleReadFn =
    unsafe extern "C" fn(*mut PaSimple, *mut c_void, usize, *mut i32) -> i32;
type PaSimpleFreeFn = unsafe extern "C" fn(*mut PaSimple);
type PaStrerrorFn = unsafe extern "C" fn(i32) -> *const c_char;

struct PulseApi {
    simple_new: PaSimpleNewFn,
    simple_read: PaSimpleReadFn,
    simple_free: PaSimpleFreeFn,
    strerror: Option<PaStrerrorFn>,
}

// Function pointers into a dlopen'ed library that is never closed.
unsafe impl Send for PulseApi {}
unsafe impl Sync for PulseApi {}

extern "C" {
    fn dlopen(filename: *const c_char, flags: c_int) -> *mut c_void;
    fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
    fn dlerror() -> *mut c_char;
}
use std::ffi::c_int;
const RTLD_NOW: c_int = 2;
const RTLD_LOCAL: c_int = 0;

fn pulse_api() -> Result<&'static PulseApi, String> {
    // Only success is cached. Caching a dlopen failure would
    // make the capture retry loop's "retrying" a lie: installing
    // libpulse / pipewire-pulse while Fluxer runs could never
    // recover capture until a restart, with nothing saying so.
    // The retry backoff bounds how often a missing library is
    // re-probed.
    static API: Mutex<Option<&'static PulseApi>> = Mutex::new(None);
    if let Ok(guard) = API.lock() {
        if let Some(api) = *guard {
            return Ok(api);
        }
    }
    let loaded = load_pulse_api()?;
    let api: &'static PulseApi = Box::leak(Box::new(loaded));
    if let Ok(mut guard) = API.lock() {
        if let Some(existing) = *guard {
            return Ok(existing);
        }
        *guard = Some(api);
    }
    Ok(api)
}

fn load_pulse_api() -> Result<PulseApi, String> {
    unsafe {
        let lib_name = CString::new("libpulse-simple.so.0").expect("static string");
        let handle = dlopen(lib_name.as_ptr(), RTLD_NOW | RTLD_LOCAL);
        if handle.is_null() {
            let detail = {
                let ptr = dlerror();
                if ptr.is_null() {
                    "unknown loader error".to_string()
                } else {
                    std::ffi::CStr::from_ptr(ptr).to_string_lossy().into_owned()
                }
            };
            return Err(format!(
                "libpulse-simple.so.0 could not be loaded ({detail}); \
                 Linux capture needs PipeWire-Pulse or PulseAudio \
                 (install pipewire-pulse / libpulse0). No audio is \
                 captured until then; nothing falls back silently."
            ));
        }
        macro_rules! sym {
            ($name:literal, $ty:ty) => {{
                let c_name = CString::new($name).expect("static string");
                let ptr = dlsym(handle, c_name.as_ptr());
                if ptr.is_null() {
                    return Err(format!(
                        "libpulse-simple.so.0 lacks {}; PipeWire-Pulse/PulseAudio version too old",
                        $name
                    ));
                }
                std::mem::transmute::<*mut c_void, $ty>(ptr)
            }};
        }
        // pa_strerror lives in libpulse.so.0, pulled in as a
        // dependency of libpulse-simple; resolve it from the same
        // handle's global scope via a second dlopen of the soname.
        let strerror = {
            let lib_name = CString::new("libpulse.so.0").expect("static string");
            let pulse_handle = dlopen(lib_name.as_ptr(), RTLD_NOW | RTLD_LOCAL);
            if pulse_handle.is_null() {
                None
            } else {
                let c_name = CString::new("pa_strerror").expect("static string");
                let ptr = dlsym(pulse_handle, c_name.as_ptr());
                if ptr.is_null() {
                    None
                } else {
                    Some(std::mem::transmute::<*mut c_void, PaStrerrorFn>(ptr))
                }
            }
        };
        Ok(PulseApi {
            simple_new: sym!("pa_simple_new", PaSimpleNewFn),
            simple_read: sym!("pa_simple_read", PaSimpleReadFn),
            simple_free: sym!("pa_simple_free", PaSimpleFreeFn),
            strerror,
        })
    }
}

fn pa_error_message(error: i32) -> String {
    if error == 0 {
        return "unknown PulseAudio error".to_string();
    }
    let Some(strerror) = pulse_api().ok().and_then(|api| api.strerror) else {
        return format!("PulseAudio error {error}");
    };
    unsafe {
        let ptr = strerror(error);
        if ptr.is_null() {
            format!("PulseAudio error {error}")
        } else {
            std::ffi::CStr::from_ptr(ptr).to_string_lossy().into_owned()
        }
    }
}

/// 10 ms of 48 kHz f32 per Pulse read (two engine ticks; the
/// drift controller's trough target is one tick, 240 frames).
const CHUNK_FRAMES: usize = 480;

// ---------------------------------------------------------------------
// Source layout + pair extraction
// ---------------------------------------------------------------------

/// A verified multichannel source layout: open the stream with
/// exactly these channels/positions (identity remix on the server)
/// and extract `pair_start`/`pair_start + 1` locally.
#[derive(Clone, Debug, PartialEq)]
struct SourceLayout {
    channels: usize,
    positions: Vec<i32>,
    pair_start: usize,
}

impl SourceLayout {
    fn validate(
        channels: usize,
        channel_map: &[String],
        pair_start: usize,
    ) -> Result<Self, String> {
        let pair_label = format!("Ch {}-{}", pair_start + 1, pair_start + 2);
        if pair_start + 2 > PA_CHANNELS_MAX {
            return Err(format!(
                "{pair_label} is above the Linux/PulseAudio limit of \
                 {PA_CHANNELS_MAX} channels (pair start at most {}); \
                 refusing to record a different pair instead",
                PA_CHANNELS_MAX - 2
            ));
        }
        if channels > PA_CHANNELS_MAX {
            return Err(format!(
                "source has {channels} channels, above the PulseAudio maximum of \
                 {PA_CHANNELS_MAX}; refusing to record {pair_label} from a \
                 truncated layout"
            ));
        }
        if pair_start + 2 > channels {
            return Err(format!(
                "{pair_label} is outside this {channels}-channel source; \
                 refusing to record a different pair instead"
            ));
        }
        if channel_map.len() != channels {
            return Err(format!(
                "source channel map has {} entries for {channels} channels; \
                 the layout cannot be verified, so {pair_label} is not recorded \
                 from a guessed layout",
                channel_map.len()
            ));
        }
        let mut positions = Vec::with_capacity(channels);
        for name in channel_map {
            let Some(position) = channel_position(name) else {
                return Err(format!(
                    "source channel map entry '{name}' is not a known PulseAudio \
                     channel position; the layout cannot be verified, so \
                     {pair_label} is not recorded from a guessed layout"
                ));
            };
            if positions.contains(&position) {
                return Err(format!(
                    "source channel map repeats '{name}'; server remixing of a \
                     duplicated position is ambiguous, so {pair_label} is not \
                     recorded from it"
                ));
            }
            positions.push(position);
        }
        Ok(Self { channels, positions, pair_start })
    }

    fn pa_channel_map(&self) -> PaChannelMap {
        let mut map = [-1i32; PA_CHANNELS_MAX];
        map[..self.positions.len()].copy_from_slice(&self.positions);
        PaChannelMap { channels: self.channels as u8, map }
    }
}

/// Extract exactly the layout's pair from interleaved multichannel
/// samples into interleaved stereo. Other channels never leak in;
/// non-finite samples are silenced, not propagated.
fn extract_pair(input: &[f32], layout: &SourceLayout, out: &mut Vec<f32>) {
    out.clear();
    for frame in input.chunks_exact(layout.channels) {
        for offset in [layout.pair_start, layout.pair_start + 1] {
            let value = frame[offset];
            out.push(if value.is_finite() { value } else { 0.0 });
        }
    }
}

// ---------------------------------------------------------------------
// Clock-drift correction (same controller/resampler as Windows)
// ---------------------------------------------------------------------

/// Which standing-fill cap a path trims to after each push. The cap
/// must cover the drift trough target plus one delivery packet, or
/// normal packets would be cut; it must stay bounded, or a stall
/// backlog would sit in the ring as permanent latency.
#[derive(Clone, Copy)]
enum TrimMode {
    /// Pulse fragments are `CHUNK_FRAMES`; keep the previous bound
    /// (two fragments) so a server quantum larger than the fragment
    /// is not cut in half.
    Pulse,
    /// `pw-record` pipe reads carry up to a PipeWire quantum; the
    /// cap is the trough target plus that packet.
    Process,
}

struct DriftCorrector {
    drift: DriftController,
    resampler: Resampler,
    out: Vec<f32>,
    trim_mode: TrimMode,
}

impl DriftCorrector {
    fn new(trim_mode: TrimMode) -> Self {
        Self {
            drift: DriftController::new(CAPTURE_RING_TARGET_FRAMES),
            resampler: Resampler::new(48_000),
            out: Vec::with_capacity(8192),
            trim_mode,
        }
    }

    /// Drift-correct one interleaved-stereo packet. Ring fill is
    /// observed before the push (the trough, as on Windows), so the
    /// controller steers standing latency toward the target instead
    /// of reacting to the packet just added. The corrected packet
    /// is in `out()`; push it and trim to `trim_cap_frames()`.
    fn process(&mut self, stereo: &[f32], ring: &Ring) {
        self.out.clear();
        if stereo.is_empty() {
            return;
        }
        self.resampler.set_drift_ppm(self.drift.update(ring.fill_frames()));
        self.resampler.process(stereo, 2, 0, &mut self.out);
    }

    fn out(&self) -> &[f32] {
        &self.out
    }

    fn trim_cap_frames(&self) -> usize {
        let packet_frames = self.out.len() / 2;
        match self.trim_mode {
            TrimMode::Pulse => CAPTURE_RING_TRIM_FRAMES.max(packet_frames * 2),
            TrimMode::Process => {
                CAPTURE_RING_TRIM_FRAMES.max(CAPTURE_RING_TARGET_FRAMES + packet_frames)
            }
        }
    }

    fn push_to_ring(&mut self, stereo: &[f32], ring: &Ring) {
        self.process(stereo, ring);
        if !self.out.is_empty() {
            ring.push(&self.out);
            ring.trim_to_frames(self.trim_cap_frames());
        }
    }
}

/// Serializes a Pulse reader's check-and-push against session stop.
/// Without it, a reader that checked the stop flag just before it
/// was set could still push one stale fragment after detach —
/// into the reused fixed-input ring, after the next generation
/// started. With the gate, a push either completes before stop
/// returns (and is cleared with the old generation) or is dropped.
#[derive(Clone)]
struct SessionGate {
    stopped: Arc<Mutex<bool>>,
}

impl SessionGate {
    fn new() -> Self {
        Self { stopped: Arc::new(Mutex::new(false)) }
    }
    fn stop(&self) {
        if let Ok(mut stopped) = self.stopped.lock() {
            *stopped = true;
        }
    }
    fn is_stopped(&self) -> bool {
        self.stopped.lock().map(|stopped| *stopped).unwrap_or(true)
    }
    /// Push + trim unless stopped. Returns whether it pushed.
    fn push_if_active(&self, ring: &Ring, samples: &[f32], trim_cap_frames: usize) -> bool {
        let Ok(stopped) = self.stopped.lock() else {
            return false;
        };
        if *stopped {
            return false;
        }
        ring.push(samples);
        ring.trim_to_frames(trim_cap_frames);
        true
    }
}

// ---------------------------------------------------------------------
// Capture entry point (mirrors capture_windows::run_capture)
// ---------------------------------------------------------------------

struct RetryState {
    backoff_ms: u64,
    last_error: Option<String>,
    health: CaptureHealthAnnouncer,
    /// When the current healthy run was first observed;
    /// dropped on failure. The re-open backoff clears only
    /// when a failure ends a run sustained for
    /// CAPTURE_REOPEN_BACKOFF_CAP_MS (see mark_failed_at).
    healthy_since: Option<Instant>,
    /// ProcessLoopback only: the target process identity
    /// snapshotted when this capture generation started. Every
    /// retry and every validator tick must still see this exact
    /// process (pid + start time) or capture nothing: the retry
    /// loop re-resolves by pid alone, so without this a pid
    /// reused after the target exited would capture whatever
    /// app (or Fluxer helper) now owns it.
    process_identity: Option<ProcessIdentity>,
    /// Last multi-stream count warned about, so a flapping
    /// session does not re-emit the same warning every retry.
    warned_stream_count: Option<usize>,
}

impl RetryState {
    fn new() -> Self {
        Self {
            backoff_ms: CAPTURE_REOPEN_BACKOFF_FLOOR_MS,
            last_error: None,
            health: CaptureHealthAnnouncer::new(),
            healthy_since: None,
            process_identity: None,
            warned_stream_count: None,
        }
    }
    /// A stream opened and is delivering. Returns true on the
    /// first healthy delivery of this capture instance /
    /// healthy run — including a fresh capture after a device
    /// change that never errored itself — so the caller emits
    /// `capture-recovered` and main clears any stale
    /// fixed-input error (explicit no-send) left by the
    /// previous device. The error dedupe clears here so a
    /// later failure re-emits and re-latches that error in
    /// main (the recovered announcement just cleared it);
    /// the backoff does NOT clear here — only a healthy run
    /// sustained for the backoff cap clears it, at failure
    /// time (mark_failed_at), so an open -> healthy -> fail
    /// flap keeps growing the backoff instead of re-opening
    /// at the floor forever.
    fn mark_healthy(&mut self) -> bool {
        self.mark_healthy_at(Instant::now())
    }
    fn mark_healthy_at(&mut self, now: Instant) -> bool {
        self.last_error = None;
        self.healthy_since.get_or_insert(now);
        self.health.on_healthy()
    }
    fn mark_failed(&mut self) {
        self.mark_failed_at(Instant::now());
    }
    fn mark_failed_at(&mut self, now: Instant) {
        if let Some(since) = self.healthy_since.take() {
            if now.duration_since(since)
                >= Duration::from_millis(CAPTURE_REOPEN_BACKOFF_CAP_MS)
            {
                self.backoff_ms = CAPTURE_REOPEN_BACKOFF_FLOOR_MS;
            }
        }
        self.health.on_error();
    }
}

/// Capture failure disposition, mirroring capture_windows:
/// identity refusal / target death is TERMINAL -- the thread
/// ends (activity Terminal, reaped by the engine loop, spawn
/// backoff owns any retry), so established drops, the send
/// gate rejects, suppression and the additional-input
/// exclusion release, and nothing parks in a retry loop over
/// a dead target. Device/tool/stream failures are retryable
/// (the device or stream may return under the same identity).
///
/// A zombie session is terminal the same way once it had
/// established: the inner machinery (Pulse reader, pw-record
/// child, target validator) finished without ending the
/// session, or stopped answering its real proof signal
/// (endpoint frame progress, validator heartbeat) past the
/// finite deadline derived from that signal, while the
/// outer thread parked with activity Opened/Running. Left
/// parked it read established forever and held suppression /
/// the additional-input exclusion over a capture delivering
/// nothing. Before establishment nothing is held (activity
/// Opening, established=false), so the same detection ends
/// only the session and the retry loop re-opens. Silence is
/// never the signal: a monitor / app-output capture in
/// Opened/Running delivering no frames is empty-but-valid,
/// and an endpoint delivering silent frames keeps advancing
/// its frame counter; neither is killed.
#[derive(Clone, Debug, PartialEq, Eq)]
enum CaptureError {
    Terminal { stage: &'static str, message: String },
    Retryable(String),
}

impl CaptureError {
    fn terminal(stage: &'static str, message: String) -> Self {
        CaptureError::Terminal { stage, message }
    }
    /// Zombie session (see the enum note): terminal once the
    /// session had established and was holding suppression /
    /// exclusion; a plain session end + retry before that.
    fn zombie(established: bool, message: String) -> Self {
        if established {
            CaptureError::terminal("capture-zombie", message)
        } else {
            CaptureError::Retryable(message)
        }
    }
    fn message(&self) -> &str {
        match self {
            CaptureError::Terminal { message, .. } => message,
            CaptureError::Retryable(message) => message,
        }
    }
    fn is_terminal(&self) -> bool {
        matches!(self, CaptureError::Terminal { .. })
    }
    fn stage(&self) -> Option<&'static str> {
        match self {
            CaptureError::Terminal { stage, .. } => Some(stage),
            CaptureError::Retryable(_) => None,
        }
    }
}

impl From<String> for CaptureError {
    fn from(message: String) -> Self {
        CaptureError::Retryable(message)
    }
}

pub fn run_capture(
    kind: CaptureKind,
    ring: Arc<Ring>,
    events: EventSink,
    source_name: &str,
    stop: Arc<AtomicBool>,
) {
    // Permanent refusals: report once, never capture, end the
    // thread (terminal; parking read as live/established).
    // Retrying these could only succeed by capturing the wrong thing.
    // (A non-first channel pair is not one: it is captured by
    // full-layout extraction, or refused explicitly per attempt in
    // capture_once when the layout cannot be verified, retrying so
    // a device that appears later recovers without a restart.)
    let mut process_identity = None;
    if let CaptureKind::ProcessLoopback {
        target_process_id,
        expected_process_name,
        expected_creation_time,
    } = &kind
    {
        let target_process_id = *target_process_id;
        // Snapshot the target identity first: upstream validation
        // (name + own-tree against the live process table) ran
        // just before this thread spawned, but the process seen
        // here is NOT assumed to be the validated one -- the
        // target may have exited and its pid been reused in
        // between, and adopting the replacement as the snapshot
        // identity would capture the wrong app for the whole
        // generation. The snapshot is therefore checked against
        // the expected name / start time propagated in the
        // capture kind (below). Every later retry must see
        // this exact process, never a pid reuser.
        process_identity = if target_process_id == 0 {
            None
        } else {
            process_identity_of(target_process_id)
        };
        let refusal: Option<(&'static str, String)> = if target_process_id == 0 {
            Some((
                "target-not-selected",
                "app-output capture has no target process selected".to_string(),
            ))
        } else if is_own_tree(target_process_id) {
            Some(("target-own-tree", format!(
                "app-output target pid {target_process_id} is Fluxer's own process tree; \
                 refusing (echo prevention)"
            )))
        } else if process_identity
            .as_ref()
            .is_some_and(|identity| identity.is_dead())
        {
            // Already a zombie/dead (state Z/X): still in
            // /proc with the same start time, so identity
            // alone read it as the live target and the retry
            // loop parked Retryable over a corpse. Terminal
            // like an exit; reselecting is the recovery.
            Some(("target-exited", format!(
                "app-output target pid {target_process_id} ('{}') has exited \
                 (zombie, /proc state {}: its parent has not reaped it); \
                 refusing to capture a dead process — reselect the app output",
                process_identity.as_ref().map(|i| i.comm.as_str()).unwrap_or(""),
                process_identity.as_ref().map(|i| i.state).unwrap_or('?'),
            )))
        } else if process_identity.is_none() {
            // Already gone (or not in this pid namespace): any
            // node that later appears for this pid belongs to a
            // different process that reused it. Capturing it
            // would send the wrong app; reselecting creates a
            // fresh, validated capture generation.
            Some(("target-exited", format!(
                "app-output target pid {target_process_id} was not found in /proc \
                 when capture started (the app exited, or its pid is not in this \
                 namespace); refusing to capture whatever later reuses that pid — \
                 reselect the app output"
            )))
        } else {
            // Live, not own-tree: the snapshot must still be
            // the validated process. A name mismatch (pid
            // reused by another app after validation), a
            // start-time mismatch (same-named reuser), or a
            // missing expected name is a named terminal
            // refusal, counted like every identity refusal
            // below -- never adopt the replacement.
            let identity = process_identity.as_ref().expect("live identity");
            let mut actual_names: Vec<&str> = vec![identity.comm.as_str()];
            actual_names.extend(identity.aliases.iter().map(String::as_str));
            expected_identity_refusal(
                target_process_id,
                expected_process_name.as_deref(),
                *expected_creation_time,
                &actual_names,
                identity.start_time,
            )
        };
        if let Some((stage, message)) = refusal {
            ring.set_terminal(TerminalCause::Refusal);
            record_identity_refusal(stage, None);
            events(serde_json::json!({
                "type": "error",
                "source": source_name,
                "stage": stage,
                "message": format!("capture '{source_name}': {message}"),
            }));
            return;
        }
    }

    let mut state = RetryState::new();
    state.process_identity = process_identity;
    while !stop.load(Ordering::SeqCst) {
        // Same activity proof as Windows: Opening bounds a
        // wedged open by the stall grace; Retrying (named
        // error + capped backoff) freezes that deadline.
        ring.set_activity(CaptureActivity::Opening);
        match capture_once(&kind, &ring, &events, source_name, &stop, &mut state) {
            Ok(()) => break, // stopped cleanly
            Err(CaptureError::Terminal { stage, message }) => {
                // Identity refused / target dead mid-session:
                // end the thread like Windows instead of
                // parking in Retrying over a dead capture
                // (which held the handle stored, blocked any
                // respawn, and left suppression / additional
                // exclusion to decay by other paths). The
                // engine loop reaps the finished thread;
                // established=false from here, so the send
                // gate rejects and suppression releases. A
                // zombie terminal is not an identity refusal
                // and must not pollute that breakdown.
                ring.set_terminal(if stage == "capture-zombie" {
                    TerminalCause::Zombie
                } else {
                    TerminalCause::Refusal
                });
                if stage != "capture-zombie" {
                    record_identity_refusal(stage, None);
                }
                state.mark_failed();
                if !stop.load(Ordering::SeqCst) {
                    events(serde_json::json!({
                        "type": "error",
                        "source": source_name,
                        "stage": stage,
                        "message": format!("capture '{source_name}': {message}"),
                    }));
                }
                return;
            }
            Err(CaptureError::Retryable(error)) => {
                ring.set_activity(CaptureActivity::Retrying);
                state.mark_failed();
                if stop.load(Ordering::SeqCst) {
                    break;
                }
                // Dedupe consecutive identical errors: a missing
                // server/tool is reported once, not every backoff.
                if state.last_error.as_deref() != Some(error.as_str()) {
                    // Reselect errors (target exited / pid reused)
                    // are complete as named; appending server
                    // guidance would misdirect the user.
                    let guidance = if error.contains("reselect") {
                        ""
                    } else {
                        "; retrying — check PipeWire/PulseAudio server and \
                         device selection"
                    };
                    events(serde_json::json!({
                        "type": "error",
                        "source": source_name,
                        "message": format!(
                            "capture '{source_name}' failed ({error}){guidance}"
                        ),
                    }));
                    state.last_error = Some(error);
                }
                sleep_interruptible(state.backoff_ms, &stop);
                state.backoff_ms = (state.backoff_ms * 2).min(CAPTURE_REOPEN_BACKOFF_CAP_MS);
            }
        }
    }
}

fn sleep_interruptible(ms: u64, stop: &Arc<AtomicBool>) {
    let mut waited = 0;
    while waited < ms && !stop.load(Ordering::SeqCst) {
        std::thread::sleep(Duration::from_millis(25));
        waited += 25;
    }
}

fn capture_once(
    kind: &CaptureKind,
    ring: &Arc<Ring>,
    events: &EventSink,
    source_name: &str,
    stop: &Arc<AtomicBool>,
    state: &mut RetryState,
) -> Result<(), CaptureError> {
    match kind {
        CaptureKind::Endpoint { device_id, channel_pair_start } => {
            // Resolve the exact source layout first; a pair that
            // cannot be verified is an explicit error here (no
            // audio, retry), never a substitute pair or downmix.
            let layout = resolve_endpoint_layout(device_id, *channel_pair_start, stop)?;
            if stop.load(Ordering::SeqCst) {
                return Ok(());
            }
            // Endpoint proof is a real frame, as on Windows
            // (first packet): a stream that opens on a suspended
            // or dead source but never delivers must not clear
            // the fixed-input error / explicit no-send.
            pulse_session(
                device_id.clone(),
                layout,
                false,
                ring,
                events,
                source_name,
                stop,
                state,
            )
        }
        CaptureKind::RenderLoopback { device_id } => {
            let dev = match device_id {
                Some(sink) => monitor_source_name(sink),
                // Server magic name for the default sink's monitor.
                None => "@DEFAULT_MONITOR@".to_string(),
            };
            // A monitor is taken as a stereo downmix of the sink
            // by design; no channel pair is selected here. An
            // idle sink's monitor legitimately delivers no
            // frames (empty-but-valid), so establishment proof
            // is the opened stream, not a frame.
            pulse_session(Some(dev), None, true, ring, events, source_name, stop, state)
        }
        CaptureKind::ProcessLoopback { target_process_id, .. } => {
            process_session(*target_process_id, ring, events, source_name, stop, state)
        }
    }
}

/// Sink name -> its monitor source name (idempotent).
fn monitor_source_name(sink: &str) -> String {
    if sink.ends_with(".monitor") {
        sink.to_string()
    } else {
        format!("{sink}.monitor")
    }
}

/// Layout decision for one enumerated source. `Ok(None)` is the
/// plain stereo request, allowed only when no other pair exists:
/// a mono source (server upmix) or a two-channel source, pair 1-2
/// only. A two-channel map that is absent, unknown or duplicated
/// still has exactly one pair, so it keeps the plain request
/// instead of no-send; a known distinct two-channel map goes
/// through exact extraction so positions are preserved. A
/// multichannel source always goes through verified full-layout
/// extraction, pair 1-2 included — a stereo request there would
/// be a downmix of every pair. An unknown channel count (no
/// sample specification and no map; `channels == 0`) or a spec/
/// map disagreement cannot prove that no other pair exists, so
/// it is an explicit error, never a guessed stereo request:
/// previously a missing specification defaulted to 2 channels,
/// which let an 8-entry map take the plain-stereo downmix path.
fn layout_for_device(
    device: &PactlDevice,
    pair_start: usize,
) -> Result<Option<SourceLayout>, String> {
    let pair_label = format!("Ch {}-{}", pair_start + 1, pair_start + 2);
    // A reported map alone verifies the count when the sample
    // specification is missing; the map is the layout itself.
    let channels = if device.channels > 0 {
        device.channels as usize
    } else {
        device.channel_map.len()
    };
    if channels == 0 {
        return Err(format!(
            "source '{}' reported neither a sample specification nor a \
             channel map; the layout cannot be verified, so {pair_label} \
             is not recorded from a guessed layout",
            device.name
        ));
    }
    if !device.channel_map.is_empty() && device.channel_map.len() != channels {
        return Err(format!(
            "source '{}' sample specification says {channels} channels but \
             its channel map has {} entries; the layout cannot be \
             verified, so {pair_label} is not recorded from a guessed layout",
            device.name,
            device.channel_map.len()
        ));
    }
    if pair_start == 0 && channels <= 2 {
        if channels == 2 && device.channel_map.len() == 2 {
            // Exact extraction when the map verifies; plain
            // stereo when it does not (unknown/duplicate): with
            // two channels there is no other pair to substitute.
            return Ok(SourceLayout::validate(channels, &device.channel_map, 0).ok());
        }
        return Ok(None);
    }
    SourceLayout::validate(channels, &device.channel_map, pair_start).map(Some)
}

/// The one unverifiable-layout exception: pair 1-2 on the
/// server default device keeps the plain stereo request when
/// `pactl` cannot answer. Everything else (a named device at
/// any pair, any non-first pair) is an explicit error: a named
/// device may be multichannel, where plain stereo would be a
/// silent downmix of every pair.
fn unverifiable_layout(
    device_id: &Option<String>,
    pair_start: usize,
    reason: String,
) -> Result<Option<SourceLayout>, String> {
    if device_id.is_none() && pair_start == 0 {
        Ok(None)
    } else {
        Err(format!(
            "{reason}; Ch {}-{} cannot be verified, refusing to record \
             a different pair or a downmix instead (no audio from this \
             source; install pulseaudio-utils for pactl, or select the \
             default device)",
            pair_start + 1,
            pair_start + 2
        ))
    }
}

/// Resolve an endpoint's layout via `pactl`. Tool/source lookup
/// failures fall back to the plain stereo request only for pair
/// 1-2 on the server default device (`device_id` is None), so
/// the fixed mic still works with no pactl installed. A named
/// device gets no such fallback: unverified, its pair 1-2 might
/// be one pair of a multichannel interface and a stereo request
/// would silently downmix every pair, so it is an explicit
/// error with retry (installing pactl, the server recovering or
/// the device appearing recovers capture without a restart).
/// Any other pair, and a found source with an unverifiable
/// layout, likewise errors explicitly with no capture, so a
/// different pair is never recorded.
fn resolve_endpoint_layout(
    device_id: &Option<String>,
    pair_start: usize,
    stop: &AtomicBool,
) -> Result<Option<SourceLayout>, String> {
    let unverifiable = |reason: String| unverifiable_layout(device_id, pair_start, reason);
    let Some(pactl) = find_in_path("pactl") else {
        return unverifiable(
            "pactl not found in PATH, so the source channel layout is unknown".to_string(),
        );
    };
    let source_name = match device_id {
        Some(name) => name.clone(),
        None => {
            let defaults = run_tool_stoppable(&pactl, &["info"], Duration::from_secs(3), Some(stop))
                .ok()
                .filter(|out| out.status_success)
                .map(|out| parse_pactl_defaults(&out.stdout).1)
                .unwrap_or_default();
            match defaults {
                Some(name) => name,
                None => {
                    return unverifiable(
                        "the default source could not be determined via pactl".to_string(),
                    )
                }
            }
        }
    };
    let listed =
        run_tool_stoppable(&pactl, &["list", "sources"], Duration::from_secs(3), Some(stop));
    let devices = match listed {
        Ok(out) if out.status_success => parse_pactl_devices(&out.stdout, "Source #"),
        Ok(out) => {
            return unverifiable(format!(
                "pactl list sources failed: {}",
                first_line(&out.stderr)
            ))
        }
        Err(error) => return unverifiable(error),
    };
    match devices.iter().find(|device| device.name == source_name) {
        Some(device) => layout_for_device(device, pair_start),
        // Not listed: nothing to verify against. The default
        // device pair 1-2 exception still opens plain stereo
        // (the Pulse open reports a bad default explicitly);
        // a named device errors and retries until it appears.
        None => unverifiable(format!("source '{source_name}' not found via pactl")),
    }
}

// ---------------------------------------------------------------------
// PulseAudio simple-API session (mic / monitor)
// ---------------------------------------------------------------------

enum SessionMsg {
    /// Capture is proven established: first real frame pushed
    /// (endpoint), or stream opened (monitor, where frame
    /// absence is legitimate idle silence).
    Established,
    Failed(String),
}

/// Live Pulse reader threads, including detached ones blocked in
/// `pa_simple_read` on a suspended source. Each stop/start cycle
/// on such a source would otherwise accumulate another blocked
/// reader (and another server stream) forever. Two caps bound it:
///
/// - per source/device: at most
///   `MAX_DETACHED_PULSE_READERS_PER_SOURCE` detached readers, so
///   toggling one suspended source cannot exhaust the budget for
///   the fixed mic / other inputs (the old single global cap let
///   exactly that kill every capture until restart);
/// - globally: at most `MAX_LIVE_PULSE_READERS` live readers
///   (legitimate concurrent captures are the fixed input, the
///   additional input and the audio share), as a backstop across
///   many devices.
///
/// Past a cap, new sessions fail explicitly and the capture retry
/// loop keeps trying, so capture recovers by itself once blocked
/// readers wake (source resumes) and exit; restarting Fluxer also
/// clears them. Slot state lives under one mutex so marking a
/// reader detached racing its exit cannot leak a detached count:
/// whichever happens second sees the slot already gone/detached.
const MAX_LIVE_PULSE_READERS: usize = 12;
const MAX_DETACHED_PULSE_READERS_PER_SOURCE: usize = 2;

#[derive(Default)]
struct ReaderRegistry {
    next_id: u64,
    /// slot id -> (source/device key, detached)
    slots: HashMap<u64, (String, bool)>,
    detached_by_key: HashMap<String, usize>,
}

impl ReaderRegistry {
    fn acquire(&mut self, key: &str) -> Result<u64, String> {
        if self.detached_by_key.get(key).copied().unwrap_or(0)
            >= MAX_DETACHED_PULSE_READERS_PER_SOURCE
        {
            return Err(format!(
                "{MAX_DETACHED_PULSE_READERS_PER_SOURCE} capture readers for this \
                 source are already detached and blocked on a suspended source; \
                 refusing to accumulate another (no audio from this source until \
                 they wake or Fluxer restarts)"
            ));
        }
        if self.slots.len() >= MAX_LIVE_PULSE_READERS {
            return Err(format!(
                "{MAX_LIVE_PULSE_READERS} capture readers are already live, blocked \
                 on suspended sources; refusing to accumulate another (no audio \
                 from this source until they wake or Fluxer restarts)"
            ));
        }
        self.next_id += 1;
        let id = self.next_id;
        self.slots.insert(id, (key.to_string(), false));
        Ok(id)
    }

    fn mark_detached(&mut self, id: u64) {
        if let Some((key, detached)) = self.slots.get_mut(&id) {
            if !*detached {
                *detached = true;
                *self.detached_by_key.entry(key.clone()).or_insert(0) += 1;
            }
        }
        // Slot already released (reader exited first): no-op, so
        // the detached count cannot leak for a dead reader.
    }

    fn release(&mut self, id: u64) {
        if let Some((key, detached)) = self.slots.remove(&id) {
            if detached {
                if let Some(count) = self.detached_by_key.get_mut(&key) {
                    *count = count.saturating_sub(1);
                    if *count == 0 {
                        self.detached_by_key.remove(&key);
                    }
                }
            }
        }
    }
}

/// One registered reader slot. The session keeps a clone to mark
/// it detached; the reader thread owns the guard that releases it.
struct PulseReaderSlot {
    registry: Arc<Mutex<ReaderRegistry>>,
    id: u64,
}

impl PulseReaderSlot {
    fn mark_detached(&self) {
        if let Ok(mut registry) = self.registry.lock() {
            registry.mark_detached(self.id);
        }
    }
}

struct PulseReaderGuard {
    slot: Arc<PulseReaderSlot>,
}

impl Drop for PulseReaderGuard {
    fn drop(&mut self) {
        if let Ok(mut registry) = self.slot.registry.lock() {
            registry.release(self.slot.id);
        }
    }
}

fn acquire_reader_slot(
    registry: &Arc<Mutex<ReaderRegistry>>,
    key: &str,
) -> Result<Arc<PulseReaderSlot>, String> {
    let id = registry
        .lock()
        .map_err(|_| "capture reader registry poisoned".to_string())?
        .acquire(key)?;
    Ok(Arc::new(PulseReaderSlot { registry: registry.clone(), id }))
}

fn pulse_reader_registry() -> &'static Arc<Mutex<ReaderRegistry>> {
    static REGISTRY: std::sync::OnceLock<Arc<Mutex<ReaderRegistry>>> =
        std::sync::OnceLock::new();
    REGISTRY.get_or_init(|| Arc::new(Mutex::new(ReaderRegistry::default())))
}

/// Grace for a session-teardown join/wait to prove itself
/// before the waiter detaches instead of parking. The threads
/// and children waited on here have already been told to end
/// (reader gate closed / Failed sent, validator stop set,
/// child killed): a healthy teardown lands in milliseconds.
/// Parking past this on an unresponsive teardown held the
/// outer capture thread -- and with it activity Opened/
/// Running, established, suppression and the additional-input
/// exclusion -- for as long as the wedge lasted, and stop was
/// never observed. Detaching is safe in each case: a Pulse
/// reader is charged to its detached-reader cap and its gate
/// is closed, a validator only touches its own atomics, and a
/// child is handed to a reaper thread that still waits it, so
/// no zombie process is left behind.
const SESSION_TEARDOWN_GRACE: Duration = Duration::from_millis(250);

/// Join `handle` if it finishes within `grace`; otherwise
/// return it still running for the caller to detach (drop).
/// `None` means reaped (join returned, panic included).
fn join_bounded(
    handle: std::thread::JoinHandle<()>,
    grace: Duration,
) -> Option<std::thread::JoinHandle<()>> {
    let deadline = std::time::Instant::now() + grace;
    loop {
        if handle.is_finished() {
            let _ = handle.join();
            return None;
        }
        if std::time::Instant::now() >= deadline {
            return Some(handle);
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// Kill `child` and reap it within `grace`. A child that does
/// not die in the grace (uninterruptible sleep) is handed to
/// a detached reaper thread that keeps waiting, so the caller
/// never parks on `wait()` and the child is still reaped the
/// moment it does die -- never left as a zombie process.
fn kill_and_reap_bounded(
    mut child: std::process::Child,
    grace: Duration,
) -> Option<std::process::ExitStatus> {
    let _ = child.kill();
    let deadline = std::time::Instant::now() + grace;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Some(status),
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(5));
            }
            _ => {
                // Fail-soft: if even the reaper cannot spawn,
                // dropping the child beats parking the capture
                // thread (or panicking it) in teardown.
                let _ = std::thread::Builder::new()
                    .name("capture-child-reaper".to_string())
                    .spawn(move || {
                        let _ = child.wait();
                    });
                return None;
            }
        }
    }
}

/// Which frame-progress deadline an endpoint session broke.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FrameStall {
    /// No frame at all within the start grace (the same
    /// deadline the engine stall tracker faults on).
    StartGrace,
    /// Frames flowed, then stopped for the stall deadline.
    /// Silent frames count as frames, so this is a wedged
    /// reader/device, never a quiet room.
    Stalled,
}

/// Frame-progress proof for one endpoint session, on the
/// ring's delivered-frame counter with the engine stall
/// tracker's own deadlines. Only endpoints get one: a
/// monitor (proof on open) legitimately delivers no frames
/// while its sink is idle, so frame absence there is
/// empty-but-valid silence and must never kill the session.
struct FrameWatchdog {
    start_grace_ms: u64,
    stall_ms: u64,
    last_frames: u64,
    last_advance_ms: Option<u64>,
}

impl FrameWatchdog {
    fn new(baseline_frames: u64, start_grace_ms: u64, stall_ms: u64) -> Self {
        Self {
            start_grace_ms,
            stall_ms,
            last_frames: baseline_frames,
            last_advance_ms: None,
        }
    }

    fn observe(&mut self, now_ms: u64, frames: u64) -> Option<FrameStall> {
        if frames != self.last_frames {
            self.last_frames = frames;
            self.last_advance_ms = Some(now_ms);
            return None;
        }
        match self.last_advance_ms {
            Some(last) if now_ms.saturating_sub(last) >= self.stall_ms => {
                Some(FrameStall::Stalled)
            }
            None if now_ms >= self.start_grace_ms => Some(FrameStall::StartGrace),
            _ => None,
        }
    }
}

/// Supervise one Pulse reader thread until it fails, ends,
/// stops, or proves zombie. Returns the session outcome and,
/// when the reader is still running and must be detached by
/// the caller (gate stop + detached-slot charge), its handle.
///
/// Zombie proofs, all real signals, never silence:
/// - reader finished while the session was still parked
///   waiting for its next message (finished-unreaped: queued
///   Established/Failed messages are drained first, so a
///   reader that reported its failure is not misclassified);
/// - reader channel disconnected without a Failed report
///   (panic / unexpected end);
/// - endpoint frame progress stopped past the stall
///   deadlines (monitor sessions pass no watchdog: idle-sink
///   silence is normal there).
fn pulse_supervise(
    rx: mpsc::Receiver<SessionMsg>,
    inner: std::thread::JoinHandle<()>,
    stop: &Arc<AtomicBool>,
    ring: &Arc<Ring>,
    mut watchdog: Option<FrameWatchdog>,
    mut on_established: impl FnMut(),
) -> (Result<(), CaptureError>, Option<std::thread::JoinHandle<()>>) {
    let started = std::time::Instant::now();
    let mut established = false;
    loop {
        match rx.recv_timeout(Duration::from_millis(50)) {
            Ok(SessionMsg::Established) => {
                established = true;
                on_established();
            }
            Ok(SessionMsg::Failed(error)) => {
                // The reader reported its failure; only its
                // teardown (pa_simple_free) remains. Join it
                // bounded: wedging there parked the session
                // established over a dead stream.
                let detached = join_bounded(inner, SESSION_TEARDOWN_GRACE);
                return (Err(CaptureError::Retryable(error)), detached);
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if stop.load(Ordering::SeqCst) {
                    return (Ok(()), Some(inner));
                }
                if inner.is_finished() {
                    // Finished-unreaped reader: drain anything
                    // it queued before dying so a reported
                    // failure keeps its retryable class.
                    loop {
                        match rx.try_recv() {
                            Ok(SessionMsg::Established) => {
                                established = true;
                                on_established();
                            }
                            Ok(SessionMsg::Failed(error)) => {
                                let detached =
                                    join_bounded(inner, SESSION_TEARDOWN_GRACE);
                                return (Err(CaptureError::Retryable(error)), detached);
                            }
                            Err(_) => break,
                        }
                    }
                    let detached = join_bounded(inner, SESSION_TEARDOWN_GRACE);
                    if stop.load(Ordering::SeqCst) {
                        return (Ok(()), detached);
                    }
                    return (
                        Err(CaptureError::zombie(
                            established,
                            "capture reader thread finished without ending the \
                             session (no failure reported); the session was parked \
                             over a dead reader"
                                .to_string(),
                        )),
                        detached,
                    );
                }
                if let Some(watchdog) = watchdog.as_mut() {
                    let now_ms = started.elapsed().as_millis() as u64;
                    if let Some(stall) = watchdog.observe(now_ms, ring.frames_pushed()) {
                        // Wedged reader: detach it (caller
                        // closes the gate and charges the
                        // detached cap) instead of parking
                        // established over a stream delivering
                        // no frames. Frames had flowed for
                        // Stalled, so that session had
                        // established even if its Established
                        // message is still in flight.
                        let (established_now, message) = match stall {
                            FrameStall::Stalled => (
                                true,
                                format!(
                                    "endpoint capture delivered no frame for \
                                     {CAPTURE_STALL_MS} ms after frames had flowed \
                                     (silent frames would still count); the reader \
                                     is wedged, not a quiet room"
                                ),
                            ),
                            FrameStall::StartGrace => (
                                established,
                                format!(
                                    "endpoint capture delivered no frame within the \
                                     {CAPTURE_STALL_START_GRACE_MS} ms start grace; \
                                     the reader is wedged in open/read on a \
                                     suspended or dead source"
                                ),
                            ),
                        };
                        return (
                            Err(CaptureError::zombie(established_now, message)),
                            Some(inner),
                        );
                    }
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                let detached = join_bounded(inner, SESSION_TEARDOWN_GRACE);
                if stop.load(Ordering::SeqCst) {
                    return (Ok(()), detached);
                }
                return (
                    Err(CaptureError::zombie(
                        established,
                        "capture reader thread ended unexpectedly without reporting \
                         a failure"
                            .to_string(),
                    )),
                    detached,
                );
            }
        }
    }
}

fn pulse_session(
    device: Option<String>,
    layout: Option<SourceLayout>,
    proof_on_open: bool,
    ring: &Arc<Ring>,
    events: &EventSink,
    source_name: &str,
    stop: &Arc<AtomicBool>,
    state: &mut RetryState,
) -> Result<(), CaptureError> {
    // Reader budget is keyed by source + device: toggling the
    // same suspended source is the accumulation case, while a
    // different source must keep its own chance to capture.
    let reader_key = format!(
        "{source_name}\0{}",
        device.as_deref().unwrap_or("<default source>")
    );
    let slot = acquire_reader_slot(pulse_reader_registry(), &reader_key)?;
    let reader_guard = PulseReaderGuard { slot: slot.clone() };
    let gate = SessionGate::new();
    let (tx, rx) = mpsc::channel::<SessionMsg>();
    let inner = {
        let gate = gate.clone();
        let ring = ring.clone();
        let reader_source = source_name.to_string();
        std::thread::Builder::new()
            .name(format!("capture-linux-{source_name}"))
            .spawn(move || {
                pulse_reader(
                    device,
                    layout,
                    proof_on_open,
                    ring,
                    reader_source,
                    gate,
                    tx,
                    reader_guard,
                )
            })
            // On spawn failure the closure (and guard) is dropped,
            // releasing the slot; nothing accumulates.
            .map_err(|e| format!("spawn capture thread: {e}"))?
    };
    // Endpoint sessions carry the frame-progress watchdog;
    // monitor sessions (proof on open) do not: an idle sink
    // legitimately delivers no frames, and that silence must
    // never be read as a wedged reader.
    let watchdog = if proof_on_open {
        None
    } else {
        Some(FrameWatchdog::new(
            ring.frames_pushed(),
            CAPTURE_STALL_START_GRACE_MS,
            CAPTURE_STALL_MS,
        ))
    };
    let (result, detached) = pulse_supervise(rx, inner, stop, ring, watchdog, || {
        ring.set_activity(CaptureActivity::Opened);
        if state.mark_healthy() {
            emit_capture_recovered(events, source_name);
        }
    });
    if let Some(inner) = detached {
        // Detach: the reader may be blocked in pa_simple_read
        // (or pa_simple_new / pa_simple_free) on a suspended
        // source. Closing the gate first guarantees no
        // fragment is pushed after this point; marking the
        // slot detached charges it against the per-source cap
        // until it wakes, frees the stream and exits.
        gate.stop();
        slot.mark_detached();
        drop(inner);
    }
    result
}

fn pulse_reader(
    device: Option<String>,
    layout: Option<SourceLayout>,
    proof_on_open: bool,
    ring: Arc<Ring>,
    source_name: String,
    gate: SessionGate,
    tx: mpsc::Sender<SessionMsg>,
    _reader_guard: PulseReaderGuard,
) {
    let dev_label = device.clone().unwrap_or_else(|| "(default source)".to_string());
    let fail = |tx: &mpsc::Sender<SessionMsg>, message: String| {
        let _ = tx.send(SessionMsg::Failed(message));
    };

    let app_name = CString::new("Fluxer Studio").expect("static string");
    let stream_name = match CString::new(format!("fluxer-studio-{source_name}")) {
        Ok(name) => name,
        Err(_) => return fail(&tx, "invalid stream name".to_string()),
    };
    let dev_cstring = match &device {
        Some(dev) => match CString::new(dev.as_str()) {
            Ok(c) => Some(c),
            Err(_) => return fail(&tx, format!("invalid device name '{dev}'")),
        },
        None => None,
    };
    // With a verified layout, request exactly the source's own
    // channels/positions so the server remix is the identity and
    // the pair can be extracted locally. Without one (mono, plain
    // stereo, monitor), request stereo with the default map.
    let channels = layout.as_ref().map(|layout| layout.channels).unwrap_or(2);
    let chunk_bytes = CHUNK_FRAMES * channels * 4;
    let spec = PaSampleSpec {
        format: PA_SAMPLE_FLOAT32NE,
        rate: 48_000,
        channels: channels as u8,
    };
    let channel_map = layout.as_ref().map(|layout| layout.pa_channel_map());
    let attr = PaBufferAttr {
        maxlength: u32::MAX,
        tlength: u32::MAX,
        prebuf: u32::MAX,
        minreq: u32::MAX,
        fragsize: chunk_bytes as u32,
    };
    let api = match pulse_api() {
        Ok(api) => api,
        Err(message) => return fail(&tx, message),
    };
    let mut error: i32 = 0;
    let simple = unsafe {
        (api.simple_new)(
            std::ptr::null(),
            app_name.as_ptr(),
            PA_STREAM_RECORD,
            dev_cstring.as_ref().map(|c| c.as_ptr()).unwrap_or(std::ptr::null()),
            stream_name.as_ptr(),
            &spec,
            channel_map
                .as_ref()
                .map(|map| map as *const PaChannelMap)
                .unwrap_or(std::ptr::null()),
            &attr,
            &mut error,
        )
    };
    if simple.is_null() {
        // A layout the server rejects is an explicit failure with
        // no audio; there is no stereo/downmix fallback.
        return fail(
            &tx,
            format!("open source '{dev_label}': {}", pa_error_message(error)),
        );
    }
    let mut established = proof_on_open;
    if established {
        let _ = tx.send(SessionMsg::Established);
    }

    let mut buffer = vec![0u8; chunk_bytes];
    let mut samples = vec![0.0f32; CHUNK_FRAMES * channels];
    let mut stereo: Vec<f32> = Vec::with_capacity(CHUNK_FRAMES * 2);
    let mut corrector = DriftCorrector::new(TrimMode::Pulse);
    while !gate.is_stopped() {
        let mut error: i32 = 0;
        let result = unsafe {
            (api.simple_read)(simple, buffer.as_mut_ptr() as *mut c_void, buffer.len(), &mut error)
        };
        if result < 0 {
            if !gate.is_stopped() {
                fail(
                    &tx,
                    format!("read source '{dev_label}': {}", pa_error_message(error)),
                );
            }
            break;
        }
        if gate.is_stopped() {
            break; // drop this fragment; a newer generation owns the ring
        }
        for (slot, bytes) in samples.iter_mut().zip(buffer.chunks_exact(4)) {
            let value = f32::from_ne_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
            *slot = if value.is_finite() { value } else { 0.0 };
        }
        match &layout {
            Some(layout) => extract_pair(&samples, layout, &mut stereo),
            None => {
                stereo.clear();
                stereo.extend_from_slice(&samples);
            }
        }
        // Clock-drift correction + bounded standing fill, as on
        // Windows (see DriftCorrector). The gate makes the final
        // check-and-push atomic against session stop/detach.
        corrector.process(&stereo, &ring);
        if !corrector.out().is_empty() {
            if !gate.push_if_active(&ring, corrector.out(), corrector.trim_cap_frames()) {
                break;
            }
            if !established {
                // First real frame reached the ring: only now
                // may recovery clear a previous error/no-send.
                established = true;
                let _ = tx.send(SessionMsg::Established);
            }
        }
    }
    unsafe { (api.simple_free)(simple) };
}

// ---------------------------------------------------------------------
// Per-app capture via PipeWire tools (pw-dump lookup + pw-record)
// ---------------------------------------------------------------------

/// How often the target validator re-checks the graph while a
/// `pw-record` session runs. This bounds wrong-target capture on
/// a PipeWire that ignores `node.dont-reconnect` (the orphaned
/// stream relinks to the default source) to about one interval,
/// at the cost of one `pw-dump` (~10 ms, tens of KB in the VM
/// env) per second, only while app-output capture is active.
const TARGET_WATCH_INTERVAL: Duration = Duration::from_secs(1);
/// Timeout for one validator `pw-dump` run. Together with the
/// interval this bounds one healthy validation cycle: a check
/// completes (success, named invalid, or counted tool failure)
/// within timeout + interval, however wedged the tool is.
const TARGET_WATCH_TOOL_TIMEOUT: Duration = Duration::from_secs(3);
/// Validator heartbeat deadline: no completed validation cycle
/// for three whole cycle bounds means the validator thread
/// itself is unresponsive (wedged outside the tool timeout,
/// e.g. in a /proc read or a child wait), not merely slow.
/// Its last `confirmed` verdict is then stale proof: the
/// session must end instead of capturing unguarded with
/// activity Running. A silent app never trips this -- the
/// validator keeps completing graph checks while no audio
/// flows, which is exactly the real signal that separates
/// empty-but-valid silence from a dead guard.
const TARGET_WATCH_HEARTBEAT_DEADLINE: Duration = Duration::from_secs(
    (TARGET_WATCH_INTERVAL.as_secs() + TARGET_WATCH_TOOL_TIMEOUT.as_secs()) * 3,
);
/// Consecutive validator tool failures (pw-dump wedged/missing/
/// unparseable) that end the session. One transient failure must
/// not kill a healthy capture; a persistently broken validator
/// must not leave capture unguarded either — the session ends
/// with a named error and the retry loop re-resolves from
/// scratch, where a broken pw-dump is itself the named error.
const TARGET_WATCH_MAX_TOOL_FAILURES: usize = 3;
/// Consecutive validator checks where our capture stream is
/// identifiable in the graph but not linked to the target node
/// (relinked to the default source, or unlinked by a graph
/// change) before the session ends. Two checks give link
/// establishment / graph transitions a grace interval; a
/// stream that is merely not identifiable yet (node not yet
/// created, or a PipeWire without `target.object`) is unknown,
/// never a miss, so older PipeWire keeps working.
const TARGET_WATCH_MAX_LINK_MISSES: usize = 2;
/// Pre-confirmation audio held while the validator's first graph
/// check runs: bounded, oldest dropped. At 8192-byte pipe chunks
/// this is ~0.7 s; a normal first check lands in tens of ms, so
/// nothing is lost, and unconfirmed (possibly wrong-target)
/// audio is never pushed into the ring.
const MAX_PENDING_PW_CHUNKS: usize = 32;

/// A target process identity: pid plus its `/proc` start time.
/// The start time distinguishes the validated process from a
/// later process that reused its pid after it exited. The
/// `/proc` state char rides along, never discarded: a zombie
/// (Z) or dead (X/x) target keeps its pid, start time and
/// /proc entry until its parent reaps it, so dropping the
/// state read a corpse as the live validated target -- its
/// PipeWire node gone, the session ended Retryable and the
/// retry loop parked over it forever instead of terminal.
#[derive(Clone, Debug, PartialEq)]
struct ProcessIdentity {
    pid: u32,
    start_time: u64,
    comm: String,
    /// Other names this process is known by (exe basename,
    /// argv[0] basename): the same alias set upstream
    /// validation matched the saved expected name against,
    /// so the snapshot-time expected-name check accepts
    /// exactly what validation accepted -- comm alone would
    /// refuse a target validated by alias (truncated /
    /// renamed comm).
    aliases: Vec<String>,
    state: char,
}

impl ProcessIdentity {
    /// Zombie/dead: exited, only the /proc entry remains.
    /// Other states (R/S/D/T/t/W/K/I/P) are a live process,
    /// however quiet: a stopped (T) or idle (I) app is still
    /// the selected target and must not be terminalized.
    fn is_dead(&self) -> bool {
        matches!(self.state, 'Z' | 'X' | 'x')
    }
}

fn display_comm(comm: &str) -> String {
    // comm is process-controlled; keep control characters out of
    // error events.
    comm.chars().filter(|c| !c.is_control()).collect()
}

/// Start time (field 22) from `/proc/<pid>/stat` text. Fields
/// after comm start at field 3 (state), so starttime is index
/// 19 of the post-comm fields.
fn parse_proc_start_time(stat: &str) -> Option<u64> {
    let close = stat.rfind(')')?;
    stat[close + 1..].split_whitespace().nth(19)?.parse().ok()
}

/// Exe / argv[0] basename aliases for one pid, excluding
/// comm itself and duplicates. Shared by the process table
/// (validation) and the identity snapshot, so both match the
/// saved expected name against the same name set.
fn process_aliases(pid: u32, comm: &str) -> Vec<String> {
    let mut aliases: Vec<String> = Vec::new();
    let mut add_alias = |candidate: Option<String>| {
        if let Some(candidate) = candidate {
            let candidate = display_comm(&candidate);
            if !candidate.is_empty()
                && candidate != comm
                && !aliases.contains(&candidate)
            {
                aliases.push(candidate);
            }
        }
    };
    add_alias(
        std::fs::read_link(format!("/proc/{pid}/exe"))
            .ok()
            .and_then(|path| basename_of(&path.to_string_lossy())),
    );
    add_alias(
        std::fs::read(format!("/proc/{pid}/cmdline"))
            .ok()
            .and_then(|raw| {
                let argv0 = raw.split(|byte| *byte == 0).next()?;
                basename_of(&String::from_utf8_lossy(argv0))
            }),
    );
    aliases
}

fn process_identity_of(pid: u32) -> Option<ProcessIdentity> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let (comm, _, state) = parse_proc_stat(&stat)?;
    let comm = display_comm(&comm);
    Some(ProcessIdentity {
        pid,
        start_time: parse_proc_start_time(&stat)?,
        aliases: process_aliases(pid, &comm),
        comm,
        state,
    })
}

/// The snapshotted target must still be the same process.
/// Exited and pid-reused are distinct named errors; neither is
/// ever captured, and a restarted app (new pid, same name) is
/// not auto-captured — capture is pid-bound by design, because
/// a same-name instance need not be the selected one.
fn check_process_identity(snapshot: &ProcessIdentity) -> Result<(), CaptureError> {
    match process_identity_of(snapshot.pid) {
        None => Err(CaptureError::terminal("target-exited", format!(
            "app-output target pid {} ('{}') has exited; no audio is captured. \
             If the app restarted it has a new pid and is not captured \
             automatically — reselect the app output",
            snapshot.pid, snapshot.comm
        ))),
        Some(current) if current.is_dead() => {
            // Established or not, a zombie target is terminal:
            // the thread ends, the engine reaps it, established
            // drops and suppression / the additional-input
            // exclusion release. Classifying it by its vanished
            // stream instead parked the capture Retryable.
            Err(CaptureError::terminal("target-exited", format!(
            "app-output target pid {} ('{}') has exited (zombie, /proc state {}: \
             its parent has not reaped it); no audio is captured. If the app \
             restarted it has a new pid and is not captured automatically — \
             reselect the app output",
            snapshot.pid, snapshot.comm, current.state
        )))
        }
        Some(current) if current.start_time != snapshot.start_time => {
            Err(CaptureError::terminal("target-pid-reused", format!(
            "app-output target pid {} was reused by a different process ('{}') \
             after '{}' exited; refusing to capture the wrong app — reselect \
             the app output",
            snapshot.pid, current.comm, snapshot.comm
        )))
        }
        Some(_) => Ok(()),
    }
}

/// Own-tree exclusion is re-checked on every attempt and every
/// validator tick, not only when the capture generation started:
/// a target reparented under Fluxer (or a pid reused by a Fluxer
/// helper, already caught by identity) must stop being captured.
fn check_not_own_tree(pid: u32) -> Result<(), CaptureError> {
    if is_own_tree(pid) {
        Err(CaptureError::terminal("target-own-tree", format!(
            "app-output target pid {pid} is now in Fluxer's own process tree; \
             refusing (echo prevention)"
        )))
    } else {
        Ok(())
    }
}

/// One multi-stream warning per distinct count: a session that
/// flaps (target stream closing/reopening) must not re-emit the
/// identical warning on every retry.
fn should_warn_stream_count(state: &mut RetryState, stream_count: usize) -> bool {
    if stream_count <= 1 {
        state.warned_stream_count = None;
        false
    } else if state.warned_stream_count == Some(stream_count) {
        false
    } else {
        state.warned_stream_count = Some(stream_count);
        true
    }
}

/// A `pw-record` child that is always reaped: every return path
/// (stop, target vanished, reader failure, panic unwind) kills
/// and waits it, so retries cannot accumulate orphaned capture
/// processes or zombies. The wait is bounded (see
/// `kill_and_reap_bounded`): a child wedged in uninterruptible
/// sleep must not park the capture thread established over a
/// dead session; a reaper thread still waits it out.
struct PwRecordChild {
    child: Option<std::process::Child>,
}

impl PwRecordChild {
    fn kill_and_wait(&mut self) -> Option<std::process::ExitStatus> {
        let child = self.child.take()?;
        kill_and_reap_bounded(child, SESSION_TEARDOWN_GRACE)
    }
    fn try_wait(&mut self) -> std::io::Result<Option<std::process::ExitStatus>> {
        match self.child.as_mut() {
            Some(child) => child.try_wait(),
            None => Ok(None),
        }
    }
}

impl Drop for PwRecordChild {
    fn drop(&mut self) {
        self.kill_and_wait();
    }
}

enum TargetWatchError {
    /// Identity refused / target dead: terminal, the capture
    /// thread ends (Windows discipline), never a retry park.
    Terminal(CaptureError),
    /// The target stream is gone but the process identity
    /// holds (stopped playing / graph change): end the session
    /// and re-resolve under the same identity.
    Invalid(String),
    /// The validation tool itself failed: bounded retries, then
    /// the session ends rather than running unguarded.
    Tool(String),
}

/// Background graph validator for one `pw-record` session. The
/// capture loop only reads atomics, so a `pw-dump` (~10 ms, up
/// to its 3 s timeout when wedged) never stalls audio delivery
/// the way an in-loop dump would. Dropping the watch stops the
/// thread and joins it bounded: the dump tool is stoppable
/// through the same flag, so a healthy watch ends at once,
/// while a wedged one is detached (it only ever touches its
/// own atomics) instead of parking the capture thread
/// established through session teardown.
///
/// The watch also carries a heartbeat -- the last completed
/// validation cycle -- so the capture loop can tell a live
/// guard over a silent app (cycles keep completing, no audio)
/// from a zombie guard (thread finished without a verdict, or
/// no cycle completed past the heartbeat deadline) whose
/// stale `confirmed` would otherwise hold the session
/// established and unguarded forever.
struct TargetWatch {
    confirmed: Arc<AtomicBool>,
    invalid: Arc<Mutex<Option<CaptureError>>>,
    stop: Arc<AtomicBool>,
    heartbeat: Arc<Mutex<std::time::Instant>>,
    heartbeat_deadline: Duration,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl TargetWatch {
    fn is_confirmed(&self) -> bool {
        self.confirmed.load(Ordering::SeqCst)
    }
    fn invalid_reason(&self) -> Option<CaptureError> {
        self.invalid.lock().ok().and_then(|reason| reason.clone())
    }
    /// Zombie proof for the validator itself, or None while it
    /// is answering. A finished thread that set an invalid
    /// verdict is the normal invalid path, not a zombie; a
    /// finished thread with no verdict (panic) or a heartbeat
    /// older than the deadline is. Silence never appears
    /// here: cycles complete whether or not audio flows.
    fn zombie_reason(&self) -> Option<String> {
        if self.stop.load(Ordering::SeqCst) || self.invalid_reason().is_some() {
            return None;
        }
        if self.thread.as_ref().is_some_and(|thread| thread.is_finished()) {
            return Some(
                "app-output target validator thread finished without a verdict; \
                 its last confirmation is stale and the capture is unguarded"
                    .to_string(),
            );
        }
        let heartbeat_age = self
            .heartbeat
            .lock()
            .map(|last| last.elapsed())
            .unwrap_or(Duration::MAX);
        if heartbeat_age > self.heartbeat_deadline {
            return Some(format!(
                "app-output target validator completed no check for {} s \
                 (deadline {} s: three validation-cycle bounds); it is \
                 unresponsive and its last confirmation is stale",
                heartbeat_age.as_secs(),
                self.heartbeat_deadline.as_secs()
            ));
        }
        None
    }
}

impl Drop for TargetWatch {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(thread) = self.thread.take() {
            // Bounded: a wedged validator detaches instead of
            // parking session teardown (and established /
            // suppression) behind an unbounded join.
            drop(join_bounded(thread, SESSION_TEARDOWN_GRACE));
        }
    }
}

fn spawn_target_watch(
    pw_dump: PathBuf,
    identity: ProcessIdentity,
    serial: u64,
    source_name: &str,
    interval: Duration,
    heartbeat_deadline: Duration,
) -> Result<TargetWatch, String> {
    let confirmed = Arc::new(AtomicBool::new(false));
    let invalid = Arc::new(Mutex::new(None));
    let stop = Arc::new(AtomicBool::new(false));
    let heartbeat = Arc::new(Mutex::new(std::time::Instant::now()));
    let thread = {
        let confirmed = confirmed.clone();
        let invalid = invalid.clone();
        let stop = stop.clone();
        let heartbeat = heartbeat.clone();
        std::thread::Builder::new()
            .name(format!("pw-target-watch-{source_name}"))
            .spawn(move || {
                let mut tool_failures = 0usize;
                let mut link_misses = 0usize;
                loop {
                    if stop.load(Ordering::SeqCst) {
                        break;
                    }
                    match validate_target_once(&pw_dump, &identity, serial, &stop) {
                        Ok(PwLinkState::Linked | PwLinkState::Unknown) => {
                            tool_failures = 0;
                            link_misses = 0;
                            confirmed.store(true, Ordering::SeqCst);
                        }
                        Ok(PwLinkState::Unlinked) => {
                            // Our stream exists in the graph but
                            // is not linked to the target: it is
                            // capturing silence or the default
                            // source. Do not confirm, and end the
                            // session after the grace misses.
                            tool_failures = 0;
                            link_misses += 1;
                            if link_misses >= TARGET_WATCH_MAX_LINK_MISSES {
                                if let Ok(mut slot) = invalid.lock() {
                                    *slot = Some(CaptureError::Retryable(format!(
                                        "app-output capture stream is no longer \
                                         linked to its target (pid {} '{}', \
                                         object.serial {serial}); the graph \
                                         changed or it was relinked — ending \
                                         the pw-record session and re-resolving \
                                         rather than capturing the wrong source",
                                        identity.pid, identity.comm
                                    )));
                                }
                                break;
                            }
                        }
                        Err(TargetWatchError::Terminal(error)) => {
                            if let Ok(mut slot) = invalid.lock() {
                                *slot = Some(error);
                            }
                            break;
                        }
                        Err(TargetWatchError::Invalid(reason)) => {
                            if let Ok(mut slot) = invalid.lock() {
                                *slot = Some(CaptureError::Retryable(reason));
                            }
                            break;
                        }
                        Err(TargetWatchError::Tool(detail)) => {
                            if stop.load(Ordering::SeqCst) {
                                break;
                            }
                            tool_failures += 1;
                            if tool_failures >= TARGET_WATCH_MAX_TOOL_FAILURES {
                                if let Ok(mut slot) = invalid.lock() {
                                    *slot = Some(CaptureError::Retryable(format!(
                                        "app-output target validation failed \
                                         {tool_failures} times ({detail}); ending \
                                         the capture session rather than capturing \
                                         unguarded — retrying"
                                    )));
                                }
                                break;
                            }
                        }
                    }
                    // One validation cycle completed (success
                    // or counted tool failure): heartbeat proof
                    // the guard is answering, audio or silence.
                    if let Ok(mut last) = heartbeat.lock() {
                        *last = std::time::Instant::now();
                    }
                    // Interruptible interval sleep.
                    let mut waited = Duration::ZERO;
                    while waited < interval && !stop.load(Ordering::SeqCst) {
                        let step = Duration::from_millis(25).min(interval - waited);
                        std::thread::sleep(step);
                        waited += step;
                    }
                }
            })
            .map_err(|e| format!("spawn pw-record target validator thread: {e}"))?
    };
    Ok(TargetWatch {
        confirmed,
        invalid,
        stop,
        heartbeat,
        heartbeat_deadline,
        thread: Some(thread),
    })
}

fn validate_target_once(
    pw_dump: &PathBuf,
    identity: &ProcessIdentity,
    serial: u64,
    watch_stop: &AtomicBool,
) -> Result<PwLinkState, TargetWatchError> {
    check_process_identity(identity).map_err(TargetWatchError::Terminal)?;
    check_not_own_tree(identity.pid).map_err(TargetWatchError::Terminal)?;
    let dump = run_tool_stoppable(pw_dump, &[], TARGET_WATCH_TOOL_TIMEOUT, Some(watch_stop))
        .map_err(TargetWatchError::Tool)?;
    if !dump.status_success {
        return Err(TargetWatchError::Tool(format!(
            "pw-dump failed: {}",
            first_line(&dump.stderr)
        )));
    }
    let parsed = parse_pw_dump(&dump.stdout).map_err(TargetWatchError::Tool)?;
    if pw_target_still_present(&parsed, identity.pid, serial) {
        Ok(pw_target_link_state(&parsed, identity.pid, serial))
    } else {
        Err(TargetWatchError::Invalid(format!(
            "app-output target stream (pid {} '{}', object.serial {serial}) \
             disappeared (the app stopped playing, closed its stream, or \
             exited); ending the pw-record session and re-resolving the same \
             pid — a restarted app with a new pid is not captured automatically",
            identity.pid, identity.comm
        )))
    }
}

/// Push pre-confirmation chunks, bounded: oldest audio is
/// dropped past the cap, never accumulated without bound while
/// validation is slow or failing.
fn push_pending(pending: &mut VecDeque<Vec<u8>>, bytes: Vec<u8>) {
    pending.push_back(bytes);
    while pending.len() > MAX_PENDING_PW_CHUNKS {
        pending.pop_front();
    }
}

/// Drift-correct one pipe chunk into the ring. Returns whether
/// a complete frame landed (the establishment proof, once the
/// validator has confirmed the target).
fn push_pw_bytes(
    bytes: &[u8],
    carry: &mut Vec<u8>,
    corrector: &mut DriftCorrector,
    ring: &Ring,
) -> bool {
    let samples = bytes_to_stereo_f32(carry, bytes);
    if samples.is_empty() {
        return false;
    }
    corrector.push_to_ring(&samples, ring);
    // Proof is a frame in the ring, not input consumed: the
    // resampler holds a lookahead tail, so the first small
    // chunk(s) legitimately emit nothing. Returning true there
    // announced capture-recovered (clearing the fixed-input
    // error / no-send) before any frame had landed, unlike the
    // Pulse path, which establishes on its first pushed frame.
    !corrector.out().is_empty()
}

/// A `pw-record` child that exited while its stdout pipe
/// stayed open (a helper it spawned inherited the pipe) and
/// bytes keep arriving: the reader never disconnects, the
/// timeout branch that reaps an exited child may never run
/// while bytes flow, and the session parks established over
/// a dead capture feeding on whoever holds the pipe. The
/// grace separates that from the normal exit drain, where
/// buffered pipe bytes legitimately arrive for a few
/// milliseconds after the child exits before EOF ends the
/// session as a plain retryable exit.
struct ChildExitWatch {
    exited_since: Option<std::time::Instant>,
    grace: Duration,
}

impl ChildExitWatch {
    fn new(grace: Duration) -> Self {
        Self { exited_since: None, grace }
    }

    /// True once the child has been continuously exited for
    /// the whole grace while the session is still receiving.
    fn observe(&mut self, exited: bool, now: std::time::Instant) -> bool {
        if !exited {
            self.exited_since = None;
            return false;
        }
        let since = *self.exited_since.get_or_insert(now);
        now.saturating_duration_since(since) >= self.grace
    }
}

fn process_session(
    target_pid: u32,
    ring: &Arc<Ring>,
    events: &EventSink,
    source_name: &str,
    stop: &Arc<AtomicBool>,
    state: &mut RetryState,
) -> Result<(), CaptureError> {
    let Some(identity) = state.process_identity.clone() else {
        return Err(CaptureError::terminal(
            "target-identity-unverified",
            "app-output target identity was not verified; refusing to capture \
             by pid alone"
                .to_string(),
        ));
    };
    // Re-validate the process itself on every attempt, before
    // any graph lookup: exited / pid-reused / now-own-tree are
    // named errors with no capture, distinct from "running but
    // not playing" below.
    check_process_identity(&identity)?;
    check_not_own_tree(target_pid)?;
    let pw_record = find_in_path("pw-record");
    let pw_dump = find_in_path("pw-dump");
    let (Some(pw_record), Some(pw_dump)) = (pw_record, pw_dump) else {
        return Err(CaptureError::Retryable(
            "per-app capture needs the PipeWire tools pw-record and pw-dump, \
             which were not found in PATH; not falling back to a sink monitor \
             (that would include Fluxer's own playback)"
                .to_string(),
        ));
    };
    let dump = run_tool_stoppable(&pw_dump, &[], Duration::from_secs(3), Some(stop))?;
    if !dump.status_success {
        return Err(CaptureError::Retryable(format!(
            "pw-dump failed: {}",
            first_line(&dump.stderr)
        )));
    }
    let parsed = parse_pw_dump(&dump.stdout)?;
    let lookup = find_pw_node_target(&parsed, target_pid);
    let Some(serial) = lookup.serial else {
        return Err(CaptureError::Retryable(if lookup.stream_count == 0 {
            format!(
                "pid {target_pid} ('{}') is running but has no PipeWire audio \
                 output node (the app is not playing audio, or is not on \
                 PipeWire); retrying and re-resolving if it starts playing — \
                 not falling back to a sink monitor",
                identity.comm
            )
        } else {
            format!(
                "pid {target_pid} ('{}') has {} audio output stream(s) without \
                 an object.serial; refusing a node.name/object-id target (both \
                 can be reused by a restarted or different app) — no audio \
                 captured",
                identity.comm, lookup.stream_count
            )
        }));
    };
    if should_warn_stream_count(state, lookup.stream_count) {
        events(serde_json::json!({
            "type": "error",
            "source": source_name,
            "message": format!(
                "capture '{source_name}': pid {target_pid} has {} audio \
                 output streams; capturing the oldest one only \
                 (object.serial {serial})",
                lookup.stream_count
            ),
        }));
    }
    // Narrow the dump-to-spawn race: the process must still be
    // the validated one, outside Fluxer's tree, at spawn time.
    // The validator's first check and dont-reconnect cover the
    // remaining window.
    check_process_identity(&identity)?;
    check_not_own_tree(target_pid)?;

    let mut spawned = std::process::Command::new(&pw_record)
        // No --raw: PipeWire 1.0 pw-record rejects it (field-test
        // proven); stdout "-" with explicit rate/channels/format
        // is raw PCM.
        // node.dont-reconnect=true: without it, target death does
        // not end pw-record — it streams silence and the session
        // manager relinks it to the default source (mic / sink
        // monitor), silently capturing the wrong thing and even
        // a restarted app playing to that sink (VM-proven). With
        // it, a dead or nonexistent target is a prompt exit with
        // "target not found" on stderr, and the retry loop
        // re-resolves. A target stream moving between sinks does
        // not trip it (VM-proven).
        .args([
            "--rate=48000",
            "--channels=2",
            "--channel-map=stereo",
            "--format=f32",
            "--latency=20ms",
            &format!("--target={serial}"),
            "-P",
            "{ node.dont-reconnect=true }",
            "-",
        ])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("spawn pw-record: {e}"))?;
    let stdout_pipe = spawned.stdout.take();
    let stderr_pipe = spawned.stderr.take();
    // From here the guard reaps the child on every return path.
    let mut child = PwRecordChild { child: Some(spawned) };

    // Bounded queue: a flooding pw-record backpressures into
    // its pipe instead of accumulating unbounded chunks here.
    // The reader threads are detached, but each is guaranteed to
    // exit: stdout on pipe EOF (child killed/exited on every
    // return path below) or when the queue receiver is dropped
    // on return (a blocked send then errors); stderr on pipe EOF,
    // draining with a capped buffer. Neither can accumulate.
    let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(16);
    let Some(mut stdout) = stdout_pipe else {
        return Err(CaptureError::Retryable(
            "pw-record stdout pipe missing".to_string(),
        ));
    };
    std::thread::Builder::new()
        .name(format!("pw-record-{source_name}"))
        .spawn(move || {
            let mut buf = vec![0u8; 8192];
            loop {
                match stdout.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if tx.send(buf[..n].to_vec()).is_err() {
                            break;
                        }
                    }
                }
            }
        })
        .map_err(|e| format!("spawn pw-record reader thread: {e}"))?;
    // Stderr is retained incrementally (capped) so the exit
    // detail is available without racing the thread's EOF.
    let stderr_text = Arc::new(Mutex::new(String::new()));
    if let Some(mut stderr) = stderr_pipe {
        let stderr_text = stderr_text.clone();
        std::thread::Builder::new()
            .name(format!("pw-record-stderr-{source_name}"))
            .spawn(move || {
                // Cap what is retained while draining: a chatty
                // child must neither block on a full pipe nor
                // grow this buffer without bound.
                let mut chunk = [0u8; 4096];
                loop {
                    match stderr.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            if let Ok(mut guard) = stderr_text.lock() {
                                let room = 4096usize.saturating_sub(guard.len());
                                guard.push_str(&String::from_utf8_lossy(
                                    &chunk[..n.min(room)],
                                ));
                            }
                        }
                    }
                }
            })
            .map_err(|e| format!("spawn pw-record stderr thread: {e}"))?;
    }
    // Validator after the child: its first check confirms the
    // exact target node still exists before any audio is pushed
    // or recovery announced. If it cannot even spawn, fail
    // closed (the child guard reaps pw-record) rather than
    // capturing unguarded.
    let watch = spawn_target_watch(
        pw_dump,
        identity.clone(),
        serial,
        source_name,
        TARGET_WATCH_INTERVAL,
        TARGET_WATCH_HEARTBEAT_DEADLINE,
    )?;

    let mut carry: Vec<u8> = Vec::new();
    let mut pending: VecDeque<Vec<u8>> = VecDeque::new();
    let mut healthy = false;
    // Same clock-drift correction as the Pulse/Windows paths:
    // pw-record's nominal 48 kHz still drifts against the engine
    // tick, and its quantum-sized packets must not become
    // standing latency.
    let mut corrector = DriftCorrector::new(TrimMode::Process);
    // Flush buffered pre-confirmation audio in order, then
    // announce recovery on the first real frame. Only called
    // once the validator has confirmed the target.
    macro_rules! flush_pending {
        () => {
            while let Some(bytes) = pending.pop_front() {
                if push_pw_bytes(&bytes, &mut carry, &mut corrector, ring) && !healthy {
                    healthy = true;
                    ring.set_activity(CaptureActivity::Running);
                    if state.mark_healthy() {
                        emit_capture_recovered(events, source_name);
                    }
                }
            }
        };
    }
    let mut child_exit = ChildExitWatch::new(SESSION_TEARDOWN_GRACE);
    // Target vanished/replaced/forbidden, validation
    // persistently broken, or the validator itself zombie
    // (finished without a verdict / heartbeat past deadline):
    // end the session (child reaped by the guard) before
    // pushing any further audio. Identity death keeps its
    // terminal stage; a zombie guard over an established
    // session is terminal capture-zombie, so established
    // drops and suppression / additional exclusion release
    // instead of parking on the validator's stale verdict.
    macro_rules! check_watch {
        () => {
            if let Some(reason) = watch.invalid_reason() {
                return Err(reason);
            }
            if let Some(zombie) = watch.zombie_reason() {
                check_process_identity(&identity)?;
                check_not_own_tree(target_pid)?;
                return Err(CaptureError::zombie(healthy, zombie));
            }
        };
    }
    loop {
        check_watch!();
        match rx.recv_timeout(Duration::from_millis(50)) {
            Ok(bytes) => {
                // Check stop here too: with audio flowing the
                // timeout branch may never run.
                if stop.load(Ordering::SeqCst) {
                    return Ok(());
                }
                check_watch!();
                // Exited child, pipe still feeding: zombie
                // once the normal exit-drain grace passes
                // (see ChildExitWatch). Checked here because
                // flowing bytes starve the timeout branch
                // that would otherwise reap the exit.
                match child.try_wait() {
                    Ok(Some(status)) => {
                        if child_exit.observe(true, std::time::Instant::now()) {
                            check_process_identity(&identity)?;
                            check_not_own_tree(target_pid)?;
                            return Err(CaptureError::zombie(
                                healthy,
                                format!(
                                    "pw-record exited ({status}) for pid {target_pid} \
                                     object.serial {serial} but its output pipe \
                                     stayed open and kept feeding the session past \
                                     the exit-drain grace; the capture is dead and \
                                     whoever holds the pipe is not the target"
                                ),
                            ));
                        }
                    }
                    Ok(None) => {
                        child_exit.observe(false, std::time::Instant::now());
                    }
                    Err(e) => {
                        return Err(CaptureError::Retryable(format!(
                            "pw-record wait: {e}"
                        )));
                    }
                }
                if !watch.is_confirmed() {
                    // Unconfirmed audio may be silence from a
                    // target that died before linking, or (on a
                    // PipeWire ignoring dont-reconnect) the
                    // default source. Hold it, bounded, until
                    // the graph check passes; discard it if the
                    // session ends first.
                    push_pending(&mut pending, bytes);
                    continue;
                }
                flush_pending!();
                if push_pw_bytes(&bytes, &mut carry, &mut corrector, ring) && !healthy {
                    // Proof is a confirmed target plus a real
                    // frame in the ring, not the first pipe
                    // bytes (a partial frame, or silence from a
                    // dead target, proves nothing).
                    healthy = true;
                    ring.set_activity(CaptureActivity::Running);
                    if state.mark_healthy() {
                        emit_capture_recovered(events, source_name);
                    }
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if stop.load(Ordering::SeqCst) {
                    return Ok(());
                }
                check_watch!();
                // Confirmation landed while the stream was idle:
                // buffered audio still goes out.
                if watch.is_confirmed() {
                    flush_pending!();
                }
                match child.try_wait() {
                    Ok(Some(status)) => {
                        if stop.load(Ordering::SeqCst) {
                            return Ok(());
                        }
                        // Capture death caused by target death
                        // is terminal, not a retry park: recheck
                        // identity before classifying the exit.
                        check_process_identity(&identity)?;
                        check_not_own_tree(target_pid)?;
                        // Give the stderr thread a moment to land.
                        std::thread::sleep(Duration::from_millis(50));
                        let detail =
                            stderr_text.lock().map(|g| first_line(&g)).unwrap_or_default();
                        return Err(CaptureError::Retryable(format!(
                            "pw-record exited ({status}) for pid {target_pid} \
                             object.serial {serial}: {detail}"
                        )));
                    }
                    Ok(None) => {}
                    Err(e) => {
                        return Err(CaptureError::Retryable(format!(
                            "pw-record wait: {e}"
                        )));
                    }
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                // Output ended: the capture is dead either way.
                // The guard kills before waiting — a child that
                // closed stdout but hung would otherwise block
                // this thread (and the capture stop join) in
                // wait() forever, and stop would never be
                // observed.
                let status = child
                    .kill_and_wait()
                    .map(|s| s.to_string())
                    .unwrap_or_default();
                if stop.load(Ordering::SeqCst) {
                    return Ok(());
                }
                if let Some(reason) = watch.invalid_reason() {
                    return Err(reason);
                }
                // Give the stderr thread a moment to land.
                std::thread::sleep(Duration::from_millis(50));
                check_process_identity(&identity)?;
                check_not_own_tree(target_pid)?;
                let detail = stderr_text.lock().map(|g| first_line(&g)).unwrap_or_default();
                return Err(CaptureError::Retryable(format!(
                    "pw-record output ended ({status}) for pid {target_pid} \
                     object.serial {serial}: {detail}"
                )));
            }
        }
    }
}

/// Convert a byte stream to interleaved stereo f32, carrying a
/// partial frame across chunks (pipe reads split anywhere).
fn bytes_to_stereo_f32(carry: &mut Vec<u8>, bytes: &[u8]) -> Vec<f32> {
    carry.extend_from_slice(bytes);
    let usable = carry.len() - (carry.len() % 8); // whole stereo frames
    let mut out = Vec::with_capacity(usable / 4);
    for chunk in carry[..usable].chunks_exact(4) {
        let value = f32::from_ne_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        out.push(if value.is_finite() { value } else { 0.0 });
    }
    carry.drain(..usable);
    out
}

/// Parse pw-dump stdout. pw-dump can append a second JSON array
/// when the graph changes while it prints; parse the first value
/// only (field-test proven: "trailing characters" refused every
/// app-output capture in that race).
fn parse_pw_dump(stdout: &str) -> Result<serde_json::Value, String> {
    serde_json::Deserializer::from_str(stdout)
        .into_iter::<serde_json::Value>()
        .next()
        .ok_or_else(|| "parse pw-dump output: empty".to_string())?
        .map_err(|e| format!("parse pw-dump output: {e}"))
}

/// The `pw-record --target` resolution for a pid: the oldest
/// (lowest `object.serial`, deterministic across dump orderings
/// and re-resolutions) audio output stream, plus how many such
/// streams the pid has. `serial` is `None` when no stream has a
/// usable serial — node name and object id are never targets,
/// because both are reused by a restarted/different app and
/// `pw-record` would then capture it silently (VM-proven: the
/// restarted player's node reused the dead node's id and name).
/// Serial 0 is refused too: `--target=0` means "don't link".
#[derive(Debug, PartialEq)]
struct PwTargetLookup {
    serial: Option<u64>,
    stream_count: usize,
}

fn prop_serial(value: Option<&serde_json::Value>) -> Option<u64> {
    let serial = match value? {
        serde_json::Value::Number(n) => n.as_u64()?,
        serde_json::Value::String(s) => s.trim().parse().ok()?,
        _ => return None,
    };
    (serial > 0).then_some(serial)
}

/// True when `object` is a `Stream/Output/Audio` node owned by
/// `pid`. Exact audio class: the same pid's camera node
/// (`Stream/Output/Video`) must never be counted or targeted.
fn is_pid_audio_output(object: &serde_json::Value, pid: u32) -> Option<&serde_json::Value> {
    if object.get("type").and_then(|v| v.as_str()) != Some("PipeWire:Interface:Node") {
        return None;
    }
    let props = object.get("info").and_then(|info| info.get("props"))?;
    if props.get("media.class").and_then(|v| v.as_str()) != Some("Stream/Output/Audio") {
        return None;
    }
    (prop_pid(props.get("application.process.id")) == Some(pid)).then_some(props)
}

fn find_pw_node_target(dump: &serde_json::Value, pid: u32) -> PwTargetLookup {
    let mut lookup = PwTargetLookup { serial: None, stream_count: 0 };
    let Some(objects) = dump.as_array() else { return lookup };
    for object in objects {
        let Some(props) = is_pid_audio_output(object, pid) else { continue };
        lookup.stream_count += 1;
        if let Some(serial) = prop_serial(props.get("object.serial")) {
            lookup.serial = Some(match lookup.serial {
                Some(current) => current.min(serial),
                None => serial,
            });
        }
    }
    lookup
}

/// Validator snapshot check: the exact node the session is
/// capturing (same serial, same pid, still an audio output)
/// must still be in the graph. A stream the app closed and
/// reopened has a new serial, so the old session ends and the
/// retry loop re-resolves to the new one instead of staying
/// linked to whatever replaced it.
fn pw_target_still_present(dump: &serde_json::Value, pid: u32, serial: u64) -> bool {
    let Some(objects) = dump.as_array() else { return false };
    objects.iter().any(|object| {
        is_pid_audio_output(object, pid)
            .is_some_and(|props| prop_serial(props.get("object.serial")) == Some(serial))
    })
}

/// Whether our `pw-record` stream is linked to the target node
/// in this graph snapshot.
#[derive(Debug, PartialEq)]
enum PwLinkState {
    /// A link from the target node to a `pw-record` capture
    /// stream targeting its serial exists.
    Linked,
    /// Such a capture stream is identifiable but no link from
    /// the target reaches it: it hears silence or another
    /// source (the orphan-relink failure mode).
    Unlinked,
    /// No capture stream is identifiable (not yet created, or
    /// this PipeWire does not expose `target.object`): no
    /// evidence either way, never treated as a failure.
    Unknown,
}

fn pw_target_link_state(dump: &serde_json::Value, pid: u32, serial: u64) -> PwLinkState {
    let Some(objects) = dump.as_array() else { return PwLinkState::Unknown };
    let mut target_ids: Vec<u64> = Vec::new();
    let mut capture_ids: Vec<u64> = Vec::new();
    for object in objects {
        let Some(id) = object.get("id").and_then(|v| v.as_u64()) else { continue };
        if let Some(props) = is_pid_audio_output(object, pid) {
            if prop_serial(props.get("object.serial")) == Some(serial) {
                target_ids.push(id);
            }
            continue;
        }
        if object.get("type").and_then(|v| v.as_str()) != Some("PipeWire:Interface:Node") {
            continue;
        }
        let Some(props) = object.get("info").and_then(|info| info.get("props")) else {
            continue;
        };
        // Our stream: pw-record's default node name, targeting
        // exactly this serial. Another capture app targeting
        // the same node is not evidence about our link; a
        // second Fluxer capture of the same app can only turn
        // Unlinked into Linked (a missed detection), never a
        // false kill.
        if props.get("media.class").and_then(|v| v.as_str()) == Some("Stream/Input/Audio")
            && props.get("node.name").and_then(|v| v.as_str()) == Some("pw-record")
            && prop_serial(props.get("target.object")) == Some(serial)
        {
            capture_ids.push(id);
        }
    }
    if capture_ids.is_empty() || target_ids.is_empty() {
        return PwLinkState::Unknown;
    }
    let linked = objects.iter().any(|object| {
        if object.get("type").and_then(|v| v.as_str()) != Some("PipeWire:Interface:Link") {
            return false;
        }
        let Some(info) = object.get("info") else { return false };
        let output = info.get("output-node-id").and_then(|v| v.as_u64());
        let input = info.get("input-node-id").and_then(|v| v.as_u64());
        output.is_some_and(|id| target_ids.contains(&id))
            && input.is_some_and(|id| capture_ids.contains(&id))
    });
    if linked {
        PwLinkState::Linked
    } else {
        PwLinkState::Unlinked
    }
}

fn prop_pid(value: Option<&serde_json::Value>) -> Option<u32> {
    match value? {
        serde_json::Value::Number(n) => n.as_u64().and_then(|v| u32::try_from(v).ok()),
        serde_json::Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
}

// ---------------------------------------------------------------------
// Own-process-tree exclusion
// ---------------------------------------------------------------------

/// True if capturing `target` could include Fluxer's own playback:
/// the engine itself, any ancestor (Electron main process), or a
/// sibling subtree under the same parent (Electron helpers/renderers
/// that actually play audio). A parent of init (pid 1) is not treated
/// as a tree root, or every daemon would match.
fn is_own_tree(target: u32) -> bool {
    let self_pid = std::process::id();
    let parent_pid = parent_pid(self_pid).unwrap_or(0);
    is_own_tree_with(
        target,
        self_pid,
        parent_pid,
        &ancestor_pids(self_pid),
        &ancestor_pids(target),
    )
}

fn is_own_tree_with(
    target: u32,
    self_pid: u32,
    parent_pid: u32,
    self_ancestors: &[u32],
    target_ancestors: &[u32],
) -> bool {
    if target == self_pid || self_ancestors.contains(&target) {
        return true;
    }
    // Descendant of the engine itself (plugin host / helper):
    // refused even when the engine was orphaned to init, where
    // the sibling check below cannot see the tree.
    if target_ancestors.contains(&self_pid) {
        return true;
    }
    parent_pid > 1 && target_ancestors.contains(&parent_pid)
}

/// Parent pid from /proc/<pid>/stat (comm may contain spaces/parens,
/// so parse after the last ')').
fn parent_pid(pid: u32) -> Option<u32> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let after_comm = stat.rsplit_once(')')?.1;
    // Fields after comm: state, ppid, ...
    after_comm.split_whitespace().nth(1)?.parse().ok()
}

fn ancestor_pids(pid: u32) -> Vec<u32> {
    let mut out = Vec::new();
    let mut current = pid;
    for _ in 0..64 {
        match parent_pid(current) {
            Some(parent) if parent != 0 && parent != current => {
                out.push(parent);
                current = parent;
            }
            _ => break,
        }
    }
    out
}

/// Parse /proc/<pid>/stat into (comm, ppid, state). comm is
/// parenthesized and may itself contain spaces and parens, so
/// it spans the first '(' to the last ')'. The state char is
/// returned, not discarded: it is the only field that tells
/// a zombie target (Z, still in /proc) from a live one.
fn parse_proc_stat(stat: &str) -> Option<(String, u32, char)> {
    let open = stat.find('(')?;
    let close = stat.rfind(')')?;
    if close <= open {
        return None;
    }
    let comm = stat[open + 1..close].to_string();
    // Fields after comm: state, ppid, ...
    let mut fields = stat[close + 1..].split_whitespace();
    let state = fields.next()?.chars().next()?;
    let ppid = fields.next()?.parse().ok()?;
    Some((comm, ppid, state))
}

fn basename_of(path: &str) -> Option<String> {
    path.rsplit('/').next().filter(|name| !name.is_empty()).map(str::to_string)
}

/// Live process table from /proc for process-loopback target
/// validation. Without this the validation saw an empty table
/// on Linux and every app-output capture was refused as
/// "app not found". Names: comm is primary; exe basename and
/// argv[0] basename ride along as aliases because the saved
/// target name is the PipeWire/Pulse application name, which
/// need not equal comm. Processes that vanish mid-scan are
/// skipped; an unreadable /proc yields an empty table and the
/// validation then refuses explicitly, never guesses.
pub fn list_processes() -> Vec<crate::config::ProcessInfo> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return out;
    };
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(pid) = file_name.to_str().and_then(|name| name.parse::<u32>().ok()) else {
            continue;
        };
        let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
            continue;
        };
        let Some((comm, parent_pid, state)) = parse_proc_stat(&stat) else {
            continue;
        };
        // A zombie/dead process is not a selectable target:
        // listing it let validation pass a corpse whose
        // capture then parked Retryable. Live-but-quiet
        // states stay listed.
        if matches!(state, 'Z' | 'X' | 'x') {
            continue;
        }
        // comm is display-filtered the same way the identity
        // snapshot filters it, so validation and the
        // snapshot-time expected-name check match against
        // the identical name set.
        let comm = display_comm(&comm);
        let aliases = process_aliases(pid, &comm);
        out.push(crate::config::ProcessInfo {
            pid,
            parent_pid,
            name: comm,
            aliases,
            // Start time from the same stat read as comm:
            // name + start time describe one process, and
            // resolve propagates it as the expected creation
            // material for the snapshot check.
            creation_time: parse_proc_start_time(&stat),
        });
    }
    out
}

// ---------------------------------------------------------------------
// list-audio: pactl enumeration (pw-dump for processes as fallback)
// ---------------------------------------------------------------------

struct ToolOutput {
    status_success: bool,
    stdout: String,
    stderr: String,
}

/// Retained-output ceilings for short-lived enumeration tools.
/// A wedged/chatty pactl or pw-dump can emit gigabytes inside
/// its 3 s timeout; `read_to_string` retained all of it, so a
/// broken audio server could OOM the engine it was only being
/// enumerated by. 64 MiB is orders above any real pw-dump;
/// stderr is only ever read for its first line.
const TOOL_STDOUT_CAP_BYTES: usize = 64 * 1024 * 1024;
const TOOL_STDERR_CAP_BYTES: usize = 64 * 1024;

/// Drain `reader` to EOF (so the child never blocks on a full
/// pipe), retaining at most `cap` bytes. Returns the retained
/// text (lossy: one device name with invalid UTF-8 must not
/// discard the whole enumeration, as `read_to_string` did) and
/// whether anything was dropped past the cap.
fn read_capped(reader: &mut impl Read, cap: usize) -> (String, bool) {
    let mut kept: Vec<u8> = Vec::new();
    let mut truncated = false;
    let mut chunk = [0u8; 8192];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let room = cap.saturating_sub(kept.len());
                kept.extend_from_slice(&chunk[..n.min(room)]);
                truncated |= n > room;
            }
        }
    }
    (String::from_utf8_lossy(&kept).into_owned(), truncated)
}

fn find_in_path(tool: &str) -> Option<PathBuf> {
    find_in_path_in(&std::env::var_os("PATH")?, tool)
}

fn find_in_path_in(path_var: &std::ffi::OsStr, tool: &str) -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    for dir in std::env::split_paths(path_var) {
        // Empty and relative PATH entries mean the current
        // directory in shell semantics. The engine's cwd is not
        // a trusted tool location (a stray ./pw-record or
        // ./pactl there must never be executed as the audio
        // tool), so only absolute entries are searched.
        if !dir.is_absolute() {
            continue;
        }
        let candidate = dir.join(tool);
        if let Ok(meta) = std::fs::metadata(&candidate) {
            if meta.is_file() && meta.permissions().mode() & 0o111 != 0 {
                return Some(candidate);
            }
        }
    }
    None
}

/// Run a short-lived tool with a timeout; a wedged audio server must
/// not hang enumeration (or leave the tool behind).
fn run_tool(path: &PathBuf, args: &[&str], timeout: Duration) -> Result<ToolOutput, String> {
    run_tool_stoppable(path, args, timeout, None)
}

/// As `run_tool`, but a capture stop kills the tool at once:
/// capture-thread joins (config change, shutdown) must not wait
/// out a wedged pactl/pw-dump timeout with the audio loop
/// blocked behind them.
fn run_tool_stoppable(
    path: &PathBuf,
    args: &[&str],
    timeout: Duration,
    stop: Option<&AtomicBool>,
) -> Result<ToolOutput, String> {
    let mut child = std::process::Command::new(path)
        // pactl labels are localized; pin the C locale so the
        // English-label parsers below work on any desktop
        // language (pw-dump JSON is locale-independent).
        .env("LC_ALL", "C")
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("spawn {}: {e}", path.display()))?;
    // Readers report over channels, never joined unbounded:
    // the tool itself can exit while a helper/wrapper it
    // spawned keeps the pipe open, and join() then hung the
    // enumeration (or a capture stop behind it) long past the
    // timeout this function promises.
    let (stdout_tx, stdout_rx) = mpsc::channel();
    let stdout_thread = {
        let pipe = child.stdout.take();
        std::thread::Builder::new()
            .name("tool-stdout".into())
            .spawn(move || {
                let _ = stdout_tx.send(match pipe {
                    Some(mut pipe) => read_capped(&mut pipe, TOOL_STDOUT_CAP_BYTES),
                    None => (String::new(), false),
                });
            })
    };
    let (stderr_tx, stderr_rx) = mpsc::channel();
    let stderr_thread = {
        let pipe = child.stderr.take();
        std::thread::Builder::new()
            .name("tool-stderr".into())
            .spawn(move || {
                let _ = stderr_tx.send(match pipe {
                    Some(mut pipe) => read_capped(&mut pipe, TOOL_STDERR_CAP_BYTES).0,
                    None => String::new(),
                });
            })
    };
    let (_stdout_thread, _stderr_thread) = match (stdout_thread, stderr_thread) {
        (Ok(stdout_thread), Ok(stderr_thread)) => (stdout_thread, stderr_thread),
        (stdout_result, stderr_result) => {
            kill_and_reap_bounded(child, SESSION_TEARDOWN_GRACE);
            let error = stdout_result
                .err()
                .or_else(|| stderr_result.err())
                .map(|e| e.to_string())
                .unwrap_or_else(|| "unknown".to_string());
            return Err(format!("spawn tool reader thread: {error}"));
        }
    };
    let deadline = std::time::Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if stop.is_some_and(|stop| stop.load(Ordering::SeqCst)) {
                    kill_and_reap_bounded(child, SESSION_TEARDOWN_GRACE);
                    return Err(format!("{} stopped", path.display()));
                }
                if std::time::Instant::now() >= deadline {
                    kill_and_reap_bounded(child, SESSION_TEARDOWN_GRACE);
                    return Err(format!("{} timed out", path.display()));
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(e) => {
                // Never leave the tool behind unreaped on an
                // error return; retries would accumulate them.
                kill_and_reap_bounded(child, SESSION_TEARDOWN_GRACE);
                return Err(format!("wait {}: {e}", path.display()));
            }
        }
    };
    // Child exited: its pipes EOF at once unless a spawned
    // helper holds them. Wait only to the deadline plus a
    // short drain grace, then fail explicitly; the detached
    // reader threads end on pipe EOF and retain capped output
    // only. Never serve the partial output as complete. The
    // drain wait itself respects stop, so a capture stop (or a
    // validator join) is never held to the deadline by a
    // helper-held pipe.
    let drain_until =
        deadline.max(std::time::Instant::now() + Duration::from_millis(250));
    fn recv_until<T>(
        rx: &mpsc::Receiver<T>,
        until: std::time::Instant,
        stop: Option<&AtomicBool>,
    ) -> Option<T> {
        loop {
            if stop.is_some_and(|stop| stop.load(Ordering::SeqCst)) {
                return None;
            }
            let remaining = until.saturating_duration_since(std::time::Instant::now());
            if remaining.is_zero() {
                return None;
            }
            match rx.recv_timeout(remaining.min(Duration::from_millis(25))) {
                Ok(value) => return Some(value),
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => return None,
            }
        }
    }
    let Some((stdout, stdout_truncated)) = recv_until(&stdout_rx, drain_until, stop) else {
        return Err(if stop.is_some_and(|stop| stop.load(Ordering::SeqCst)) {
            format!("{} stopped", path.display())
        } else {
            format!(
                "{} exited but its output pipe stayed open (helper process?); \
                 refusing a partial enumeration",
                path.display()
            )
        });
    };
    if stdout_truncated {
        // Never parse a truncated enumeration as if it were
        // complete (a partial device list looks exactly like
        // devices vanishing); the caller reports this and the
        // next enumeration retries.
        return Err(format!(
            "{} output exceeded {} MiB; refusing a truncated enumeration",
            path.display(),
            TOOL_STDOUT_CAP_BYTES / (1024 * 1024)
        ));
    }
    Ok(ToolOutput {
        status_success: status.success(),
        stdout,
        // stderr is first-line diagnostics only: a held-open
        // stderr pipe degrades to empty, never a hang.
        stderr: recv_until(&stderr_rx, drain_until, stop).unwrap_or_default(),
    })
}

fn first_line(text: &str) -> String {
    text.lines().map(str::trim).find(|line| !line.is_empty()).unwrap_or("").to_string()
}

#[derive(Debug, PartialEq)]
struct PactlDevice {
    name: String,
    description: String,
    /// Sample-specification channel count; 0 = not reported /
    /// unparseable (unknown, never defaulted to stereo: a
    /// guessed 2 let a multichannel map take the plain-stereo
    /// downmix path in layout verification).
    channels: u32,
    /// `Channel Map:` entries in order (e.g. aux0..aux7); empty
    /// when pactl did not report one. Used to verify a channel
    /// pair layout before capture.
    channel_map: Vec<String>,
}

/// Parse `pactl list sources|sinks` blocks. `header` is "Source #"
/// or "Sink #" ("Sink Input #" deliberately does not match "Sink #").
fn parse_pactl_devices(text: &str, header: &str) -> Vec<PactlDevice> {
    let mut out = Vec::new();
    let mut current: Option<PactlDevice> = None;
    let mut flush = |current: &mut Option<PactlDevice>| {
        if let Some(device) = current.take() {
            if !device.name.is_empty() {
                out.push(device);
            }
        }
    };
    for line in text.lines() {
        if line.starts_with(header) {
            flush(&mut current);
            current = Some(PactlDevice {
                name: String::new(),
                description: String::new(),
                channels: 0,
                channel_map: Vec::new(),
            });
            continue;
        }
        let Some(device) = current.as_mut() else { continue };
        let trimmed = line.trim();
        if let Some(value) = trimmed.strip_prefix("Name:") {
            device.name = value.trim().to_string();
        } else if let Some(value) = trimmed.strip_prefix("Description:") {
            device.description = value.trim().to_string();
        } else if let Some(value) = trimmed.strip_prefix("Sample Specification:") {
            if let Some(channels) = parse_sample_spec_channels(value) {
                device.channels = channels;
            }
        } else if let Some(value) = trimmed.strip_prefix("Channel Map:") {
            device.channel_map = value
                .split(',')
                .map(|name| name.trim().to_string())
                .filter(|name| !name.is_empty())
                .collect();
        }
    }
    flush(&mut current);
    out
}

/// "float32le 2ch 48000Hz" -> 2.
fn parse_sample_spec_channels(spec: &str) -> Option<u32> {
    spec.split_whitespace()
        .find_map(|token| token.strip_suffix("ch").and_then(|n| n.parse().ok()))
}

/// `pactl info` -> (default sink, default source).
/// Current default sink name (the render candidate id space),
/// or None when pactl cannot prove it.
pub fn default_render_endpoint_id() -> Option<String> {
    let pactl = find_in_path("pactl")?;
    let out = run_tool(&pactl, &["info"], std::time::Duration::from_secs(3)).ok()?;
    if !out.status_success {
        return None;
    }
    parse_pactl_defaults(&out.stdout).0.filter(|id| !id.is_empty())
}

fn parse_pactl_defaults(text: &str) -> (Option<String>, Option<String>) {
    let mut sink = None;
    let mut source = None;
    for line in text.lines() {
        let trimmed = line.trim();
        if let Some(value) = trimmed.strip_prefix("Default Sink:") {
            sink = Some(value.trim().to_string());
        } else if let Some(value) = trimmed.strip_prefix("Default Source:") {
            source = Some(value.trim().to_string());
        }
    }
    (sink, source)
}

/// Parse `pactl list sink-inputs` -> (pid, app name) per stream.
fn parse_pactl_sink_inputs(text: &str) -> Vec<(u32, String)> {
    let mut out = Vec::new();
    let mut pid: Option<u32> = None;
    let mut app_name = String::new();
    let mut media_name = String::new();
    let mut in_block = false;
    let flush = |pid: &mut Option<u32>, app: &mut String, media: &mut String, out: &mut Vec<(u32, String)>| {
        if let Some(pid) = pid.take() {
            let name = if !app.is_empty() { app.clone() } else { media.clone() };
            out.push((pid, name));
        }
        app.clear();
        media.clear();
    };
    for line in text.lines() {
        if line.starts_with("Sink Input #") {
            flush(&mut pid, &mut app_name, &mut media_name, &mut out);
            in_block = true;
            continue;
        }
        if !in_block {
            continue;
        }
        let trimmed = line.trim();
        // Properties look like: application.process.id = "1234"
        let Some((key, value)) = trimmed.split_once('=') else { continue };
        let value = value.trim().trim_matches('"');
        match key.trim() {
            "application.process.id" => pid = value.parse().ok(),
            "application.name" => app_name = value.to_string(),
            "media.name" => media_name = value.to_string(),
            _ => {}
        }
    }
    flush(&mut pid, &mut app_name, &mut media_name, &mut out);
    out
}

/// Processes from a pw-dump parse: Stream/Output/Audio nodes by pid.
fn parse_pw_dump_processes(dump: &serde_json::Value) -> Vec<(u32, String)> {
    let mut out = Vec::new();
    let Some(objects) = dump.as_array() else { return out };
    for object in objects {
        if object.get("type").and_then(|v| v.as_str()) != Some("PipeWire:Interface:Node") {
            continue;
        }
        let Some(props) = object.get("info").and_then(|info| info.get("props")) else {
            continue;
        };
        let media_class = props.get("media.class").and_then(|v| v.as_str()).unwrap_or("");
        // Exact audio class: Stream/Output/Video (camera) of
        // the same pid must not be counted or targeted as the
        // app's audio output.
        if media_class != "Stream/Output/Audio" {
            continue;
        }
        let Some(pid) = prop_pid(props.get("application.process.id")) else {
            continue;
        };
        let name = props
            .get("application.name")
            .and_then(|v| v.as_str())
            .or_else(|| props.get("node.description").and_then(|v| v.as_str()))
            .or_else(|| props.get("node.name").and_then(|v| v.as_str()))
            .unwrap_or("")
            .to_string();
        out.push((pid, name));
    }
    out
}

fn processes_json(streams: Vec<(u32, String)>) -> Vec<serde_json::Value> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for (pid, name) in streams {
        if pid == 0 || !seen.insert(pid) {
            continue;
        }
        let name = if name.is_empty() {
            std::fs::read_to_string(format!("/proc/{pid}/comm"))
                .map(|comm| comm.trim().to_string())
                .unwrap_or_default()
        } else {
            name
        };
        out.push(serde_json::json!({
            "pid": pid,
            "parentPid": parent_pid(pid).unwrap_or(0),
            "name": name,
        }));
    }
    out
}

/// Enumerate capture sources, render sinks and audio-playing
/// processes as JSON, same shape as the Windows list. Monitor sources
/// are excluded from `capture` (they are offered through `render`,
/// whose sink name maps to `<sink>.monitor` at capture time).
/// Failures degrade to empty/partial lists plus an honest `error`;
/// default-device pair 1-2 capture still works via libpulse
/// without pactl (a named device needs pactl layout verification).
/// Audio-playing processes straight from PipeWire. This is the
/// fallback whenever pactl cannot answer (missing, server down,
/// wedged): per-app capture itself runs on pw-record, so apps
/// must stay selectable on a pure-PipeWire system even when the
/// Pulse layer is absent.
fn pw_dump_processes(timeout: Duration) -> Option<Vec<serde_json::Value>> {
    let pw_dump = find_in_path("pw-dump")?;
    let out = run_tool(&pw_dump, &[], timeout).ok()?;
    if !out.status_success {
        return None;
    }
    pw_dump_processes_from_stdout(&out.stdout)
}

/// Processes from pw-dump stdout. Must go through
/// `parse_pw_dump`, not a plain `serde_json::from_str`: pw-dump
/// can append a second JSON array when the graph changes while
/// it prints, and the plain parse rejected the whole dump
/// ("trailing characters") in exactly that race -- the
/// per-app capture lookup was fixed for it, this fallback
/// enumeration was not, so apps vanished from the picker
/// whenever the graph moved during the dump.
fn pw_dump_processes_from_stdout(stdout: &str) -> Option<Vec<serde_json::Value>> {
    let parsed = parse_pw_dump(stdout).ok()?;
    Some(processes_json(parse_pw_dump_processes(&parsed)))
}

pub fn list_audio_json() -> serde_json::Value {
    let mut error: Option<String> = None;
    let mut capture = Vec::new();
    let mut render = Vec::new();
    let mut processes = Vec::new();
    let mut processes_known = false;
    // One deadline for the whole enumeration: main kills
    // list-audio at 15 s, and four sequential 3 s tool timeouts
    // (wedged server) plus a fallback would blow past it and
    // lose even the honest error. Each call gets what remains.
    let deadline = std::time::Instant::now() + Duration::from_secs(9);
    let remaining = move || {
        deadline
            .saturating_duration_since(std::time::Instant::now())
            .min(Duration::from_secs(3))
    };

    match find_in_path("pactl") {
        Some(pactl) => {
            let run = |args: &[&str]| run_tool(&pactl, args, remaining());
            let mut pactl_reachable = true;
            let (default_sink, default_source) = match run(&["info"]) {
                Ok(out) if out.status_success => parse_pactl_defaults(&out.stdout),
                Ok(out) => {
                    error = Some(format!("pactl info failed: {}", first_line(&out.stderr)));
                    pactl_reachable = false;
                    (None, None)
                }
                Err(e) => {
                    error = Some(e);
                    pactl_reachable = false;
                    (None, None)
                }
            };
            // Server unreachable: the list calls would fail the
            // same way and only burn the deadline (12 s measured
            // with a wedged pactl). Skip to the pw-dump process
            // fallback below; device lists stay empty with the
            // error above, and the next enumeration retries.
            if pactl_reachable {
            match run(&["list", "sources"]) {
                Ok(out) if out.status_success => {
                    capture = parse_pactl_devices(&out.stdout, "Source #")
                        .into_iter()
                        .filter(|device| !device.name.ends_with(".monitor"))
                        .map(|device| {
                            serde_json::json!({
                                "id": device.name,
                                "name": if device.description.is_empty() { device.name.clone() } else { device.description },
                                "channels": device.channels,
                                "isDefault": Some(&device.name) == default_source.as_ref(),
                            })
                        })
                        .collect();
                }
                Ok(out) => {
                    error.get_or_insert_with(|| {
                        format!("pactl list sources failed: {}", first_line(&out.stderr))
                    });
                }
                Err(e) => {
                    error.get_or_insert(e);
                }
            }
            match run(&["list", "sinks"]) {
                Ok(out) if out.status_success => {
                    render = parse_pactl_devices(&out.stdout, "Sink #")
                        .into_iter()
                        .map(|device| {
                            serde_json::json!({
                                "id": device.name,
                                "name": if device.description.is_empty() { device.name.clone() } else { device.description },
                                "channels": device.channels,
                                "isDefault": Some(&device.name) == default_sink.as_ref(),
                            })
                        })
                        .collect();
                }
                Ok(out) => {
                    error.get_or_insert_with(|| {
                        format!("pactl list sinks failed: {}", first_line(&out.stderr))
                    });
                }
                Err(e) => {
                    error.get_or_insert(e);
                }
            }
            match run(&["list", "sink-inputs"]) {
                Ok(out) if out.status_success => {
                    processes_known = true;
                    processes = processes_json(parse_pactl_sink_inputs(&out.stdout));
                }
                Ok(out) => {
                    error.get_or_insert_with(|| {
                        format!("pactl list sink-inputs failed: {}", first_line(&out.stderr))
                    });
                }
                Err(e) => {
                    error.get_or_insert(e);
                }
            }
            }
        }
        None => {
            error = Some(
                "pactl not found in PATH; device enumeration unavailable \
                 (install pulseaudio-utils / pipewire-pulse tools). \
                 Default-device capture still works via libpulse."
                    .to_string(),
            );
        }
    }

    // Processes from PipeWire directly whenever pactl could
    // not answer (missing / unreachable / sink-inputs failed).
    // An empty-but-valid pactl answer (nothing playing) is
    // known-empty and does not re-ask pw-dump.
    if !processes_known {
        if let Some(found) = pw_dump_processes(remaining()) {
            processes = found;
        }
    }

    serde_json::json!({
        "capture": capture,
        "render": render,
        "processes": processes,
        "error": error,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pw_dump_parse_ignores_appended_second_array() {
        let parsed = parse_pw_dump("[{\"id\":1}]\n[{\"id\":2}]\n").expect("first array parses");
        assert_eq!(parsed[0]["id"], 1);
        assert!(parse_pw_dump("").is_err());
        assert!(parse_pw_dump("not json").is_err());
    }

    #[test]
    fn monitor_name_mapping_is_idempotent() {
        assert_eq!(monitor_source_name("alsa_output.usb"), "alsa_output.usb.monitor");
        assert_eq!(monitor_source_name("alsa_output.usb.monitor"), "alsa_output.usb.monitor");
    }

    #[test]
    fn own_tree_refusal_covers_self_ancestors_and_siblings() {
        // self
        assert!(is_own_tree_with(100, 100, 50, &[50, 1], &[50, 1]));
        // ancestor (Electron main)
        assert!(is_own_tree_with(50, 100, 50, &[50, 1], &[1]));
        // sibling renderer under same Electron parent
        assert!(is_own_tree_with(101, 100, 50, &[50, 1], &[50, 1]));
        // unrelated DAW
        assert!(!is_own_tree_with(200, 100, 50, &[50, 1], &[1]));
        // parent is init: no sibling false-positive
        assert!(!is_own_tree_with(200, 100, 1, &[1], &[1]));
        // descendant of the engine itself (plugin host), even
        // with the engine orphaned to init
        assert!(is_own_tree_with(101, 100, 1, &[1], &[100, 1]));
        assert!(is_own_tree_with(102, 100, 50, &[50, 1], &[101, 100, 50, 1]));
    }

    #[test]
    fn stoppable_tool_run_kills_wedged_tool_on_stop() {
        // A wedged pactl/pw-dump must not hold a capture stop
        // (config change / shutdown) for its whole timeout.
        let stop = AtomicBool::new(true);
        let started = std::time::Instant::now();
        let result = run_tool_stoppable(
            &PathBuf::from("/bin/sleep"),
            &["10"],
            Duration::from_secs(30),
            Some(&stop),
        );
        assert!(result.is_err());
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn tool_run_does_not_hang_on_pipe_held_open_by_helper() {
        // The tool exits at once; its background helper keeps
        // stdout open for 5 s. join() used to wait the helper
        // out, past the promised timeout.
        let started = std::time::Instant::now();
        let result = run_tool(
            &PathBuf::from("/bin/sh"),
            &["-c", "sleep 5 & echo hi"],
            Duration::from_millis(300),
        );
        assert!(result.is_err(), "partial output must not be served");
        assert!(started.elapsed() < Duration::from_secs(3),
            "took {:?}", started.elapsed());
        // Ordinary tools still return their output.
        let ok = run_tool(&PathBuf::from("/bin/sh"), &["-c", "echo hi"], Duration::from_secs(3))
            .expect("plain tool");
        assert!(ok.status_success && ok.stdout.contains("hi"));
    }

    #[test]
    fn byte_stream_carry_keeps_frame_alignment() {
        let mut carry = Vec::new();
        let frame = [1.0f32, -1.0f32];
        let bytes: Vec<u8> = frame.iter().flat_map(|v| v.to_ne_bytes()).collect();
        // Split mid-frame: nothing until the frame completes.
        assert!(bytes_to_stereo_f32(&mut carry, &bytes[..5]).is_empty());
        assert_eq!(bytes_to_stereo_f32(&mut carry, &bytes[5..]), frame);
        assert!(carry.is_empty());
        // Non-finite samples are silenced, not propagated.
        let bad: Vec<u8> = [f32::NAN, f32::INFINITY]
            .iter()
            .flat_map(|v| v.to_ne_bytes())
            .collect();
        assert_eq!(bytes_to_stereo_f32(&mut carry, &bad), [0.0, 0.0]);
    }

    #[test]
    fn pw_establishment_proof_waits_for_a_frame_in_the_ring() {
        // The drift resampler holds a lookahead tail, so a
        // one-frame first chunk emits nothing into the ring.
        // That must not count as the establishment proof
        // (capture-recovered would clear the fixed-input
        // error / no-send on no delivered frame); a chunk
        // that lands frames does.
        let ring = Ring::new(super::super::CAPTURE_RING_CAPACITY_FRAMES);
        let mut carry = Vec::new();
        let mut corrector = DriftCorrector::new(TrimMode::Process);
        let one_frame: Vec<u8> = [0.5f32, -0.5]
            .iter()
            .flat_map(|v| v.to_ne_bytes())
            .collect();
        assert!(!push_pw_bytes(&one_frame, &mut carry, &mut corrector, &ring));
        assert_eq!(ring.fill_frames(), 0);
        assert_eq!(ring.frames_pushed(), 0);
        let block: Vec<u8> = vec![0.25f32; 480 * 2]
            .iter()
            .flat_map(|v| v.to_ne_bytes())
            .collect();
        assert!(push_pw_bytes(&block, &mut carry, &mut corrector, &ring));
        assert!(ring.fill_frames() > 0);
        assert!(ring.frames_pushed() > 0);
    }

    #[test]
    fn pactl_devices_parse_and_monitors_are_sources() {
        let text = "\
Source #52
\tState: RUNNING
\tName: alsa_input.usb-mic
\tDescription: USB Microphone
\tSample Specification: s16le 1ch 44100Hz
\tChannel Map: mono
Source #53
\tState: SUSPENDED
\tName: alsa_output.pci.analog-stereo.monitor
\tDescription: Monitor of Built-in Audio
\tSample Specification: float32le 2ch 48000Hz
";
        let devices = parse_pactl_devices(text, "Source #");
        assert_eq!(devices.len(), 2);
        assert_eq!(devices[0].name, "alsa_input.usb-mic");
        assert_eq!(devices[0].description, "USB Microphone");
        assert_eq!(devices[0].channels, 1);
        assert!(devices[1].name.ends_with(".monitor"));

        // "Sink #" must not swallow "Sink Input #" blocks.
        let sinks = "\
Sink #51
\tName: alsa_output.pci.analog-stereo
\tDescription: Built-in Audio
\tSample Specification: s16le 2ch 48000Hz
Sink Input #9
\tDriver: protocol-native.c
";
        let devices = parse_pactl_devices(sinks, "Sink #");
        assert_eq!(devices.len(), 1);
        assert_eq!(devices[0].channels, 2);
    }

    #[test]
    fn pactl_defaults_and_sink_inputs_parse() {
        let info = "Server String: /run/user/1000/pulse/native\n\
                    Default Sink: alsa_output.pci.analog-stereo\n\
                    Default Source: alsa_input.usb-mic\n";
        let (sink, source) = parse_pactl_defaults(info);
        assert_eq!(sink.as_deref(), Some("alsa_output.pci.analog-stereo"));
        assert_eq!(source.as_deref(), Some("alsa_input.usb-mic"));

        let inputs = "\
Sink Input #9
\tDriver: protocol-native.c
\tProperties:
\t\tmedia.name = \"Playback\"
\t\tapplication.name = \"REAPER\"
\t\tapplication.process.id = \"4242\"
Sink Input #10
\tProperties:
\t\tapplication.process.id = \"777\"
";
        assert_eq!(
            parse_pactl_sink_inputs(inputs),
            vec![(4242, "REAPER".to_string()), (777, String::new())]
        );
    }

    #[test]
    fn pw_dump_target_lookup_prefers_serial_and_counts_streams() {
        let dump = serde_json::json!([
            {"id": 30, "type": "PipeWire:Interface:Client",
             "info": {"props": {"application.process.id": "4242"}}},
            // Same pid's camera node, listed first: never the
            // audio target, never counted as an audio stream.
            {"id": 70, "type": "PipeWire:Interface:Node",
             "info": {"props": {
                 "media.class": "Stream/Output/Video",
                 "application.process.id": "4242",
                 "application.name": "REAPER",
                 "node.name": "REAPER-video",
                 "object.serial": 9999}}},
            {"id": 71, "type": "PipeWire:Interface:Node",
             "info": {"props": {
                 "media.class": "Stream/Output/Audio",
                 "application.process.id": "4242",
                 "application.name": "REAPER",
                 "node.name": "REAPER",
                 "object.serial": 1234}}},
            {"id": 72, "type": "PipeWire:Interface:Node",
             "info": {"props": {
                 "media.class": "Stream/Output/Audio",
                 "application.process.id": 4242,
                 "node.name": "REAPER-2"}}},
            {"id": 73, "type": "PipeWire:Interface:Node",
             "info": {"props": {
                 "media.class": "Audio/Sink",
                 "application.process.id": "4242",
                 "node.name": "alsa_output.pci"}}},
            // Older stream listed last: selection is the lowest
            // serial, deterministic across dump orderings, not
            // whichever stream the dump happened to list first.
            {"id": 74, "type": "PipeWire:Interface:Node",
             "info": {"props": {
                 "media.class": "Stream/Output/Audio",
                 "application.process.id": "4242",
                 "node.name": "REAPER",
                 "object.serial": "1000"}}},
        ]);
        assert_eq!(
            find_pw_node_target(&dump, 4242),
            PwTargetLookup { serial: Some(1000), stream_count: 3 }
        );
        assert_eq!(
            find_pw_node_target(&dump, 9999),
            PwTargetLookup { serial: None, stream_count: 0 }
        );
        // Name/id-only streams are never targets: both are
        // reused by a restarted app (VM-proven), so capturing
        // by them can silently capture the wrong instance.
        // Serial 0 means "don't link" to pw-record: refused too.
        let unserialled = serde_json::json!([
            {"id": 40, "type": "PipeWire:Interface:Node",
             "info": {"props": {
                 "media.class": "Stream/Output/Audio",
                 "application.process.id": 4242,
                 "node.name": "paplay"}}},
            {"id": 41, "type": "PipeWire:Interface:Node",
             "info": {"props": {
                 "media.class": "Stream/Output/Audio",
                 "application.process.id": 4242,
                 "node.name": "paplay",
                 "object.serial": 0}}},
        ]);
        assert_eq!(
            find_pw_node_target(&unserialled, 4242),
            PwTargetLookup { serial: None, stream_count: 2 }
        );
        assert_eq!(
            parse_pw_dump_processes(&dump),
            vec![
                (4242, "REAPER".to_string()),
                (4242, "REAPER-2".to_string()),
                (4242, "REAPER".to_string())
            ]
        );
    }

    #[test]
    fn proc_stat_parse_handles_parens_and_spaces_in_comm() {
        assert_eq!(
            parse_proc_stat("4242 (REAPER) S 100 4242 4242 0 -1 4194304"),
            Some(("REAPER".to_string(), 100, 'S'))
        );
        assert_eq!(
            parse_proc_stat("777 (my (odd) app) R 1 777 777 0 -1 0"),
            Some(("my (odd) app".to_string(), 1, 'R'))
        );
        assert_eq!(parse_proc_stat("garbage"), None);
    }

    #[test]
    fn process_table_from_proc_validates_live_target() {
        // Regression (H-1): the table must not be empty on
        // Linux, or every app-output capture is refused.
        let processes = list_processes();
        let me = processes
            .iter()
            .find(|proc| proc.pid == std::process::id())
            .expect("own pid in /proc table");
        assert!(!me.name.is_empty());
        assert!(me.parent_pid > 0);
        // The row carries the /proc start time from the same
        // stat read, so resolve can propagate it as expected
        // creation material for the snapshot check.
        assert_eq!(
            me.creation_time,
            process_identity_of(me.pid).map(|identity| identity.start_time)
        );
        // A live target validates by comm and by alias; a
        // reused PID (name mismatch) still refuses.
        // Unrelated own pid: neither ancestor nor descendant.
        let own = Some(u32::MAX - 1);
        assert!(crate::config::validate_process_loopback_target(
            me.pid,
            Some(&me.name),
            own,
            &processes,
        )
        .is_ok());
        if let Some(alias) = me.aliases.first() {
            assert!(crate::config::validate_process_loopback_target(
                me.pid,
                Some(alias),
                own,
                &processes,
            )
            .is_ok());
        }
        assert!(crate::config::validate_process_loopback_target(
            me.pid,
            Some("definitely-not-this-process"),
            own,
            &processes,
        )
        .is_err());
    }

    #[test]
    fn parent_pid_reads_proc() {
        // Our own parent must be resolvable and non-zero in the test env.
        let parent = parent_pid(std::process::id()).expect("ppid");
        assert!(parent > 0);
        assert!(ancestor_pids(std::process::id()).contains(&parent));
    }

    fn aux_map(channels: usize) -> Vec<String> {
        (0..channels).map(|index| format!("aux{index}")).collect()
    }

    #[test]
    fn channel_position_names_match_pulse_enum() {
        assert_eq!(channel_position("mono"), Some(0));
        assert_eq!(channel_position("front-left"), Some(1));
        assert_eq!(channel_position("front-right"), Some(2));
        assert_eq!(channel_position("rear-left"), Some(5));
        assert_eq!(channel_position("lfe"), Some(7));
        assert_eq!(channel_position("side-right"), Some(11));
        assert_eq!(channel_position("aux0"), Some(12));
        assert_eq!(channel_position("aux7"), Some(19));
        assert_eq!(channel_position("aux31"), Some(43));
        assert_eq!(channel_position("top-rear-center"), Some(50));
        assert_eq!(channel_position("aux32"), None);
        assert_eq!(channel_position("bogus"), None);
    }

    #[test]
    fn pair_extraction_takes_exactly_the_selected_pair() {
        // Synthetic 8-channel source: frame = [1..8], [11..18].
        // Pair Ch 3-4 must come out alone; no other pair leaks in.
        let layout = SourceLayout::validate(8, &aux_map(8), 2).expect("valid layout");
        let input: Vec<f32> = (0..2)
            .flat_map(|frame| (1..=8).map(move |ch| (frame * 10 + ch) as f32))
            .collect();
        let mut out = Vec::new();
        extract_pair(&input, &layout, &mut out);
        assert_eq!(out, vec![3.0, 4.0, 13.0, 14.0]);
        // The FFI map carries the source's own positions, padded
        // with INVALID, so the server remix is the identity.
        let pa_map = layout.pa_channel_map();
        assert_eq!(pa_map.channels, 8);
        assert_eq!(&pa_map.map[..8], &[12, 13, 14, 15, 16, 17, 18, 19]);
        assert_eq!(pa_map.map[8], -1);
        // Non-finite samples in the pair are silenced.
        let mut bad = input.clone();
        bad[2] = f32::NAN;
        bad[3] = f32::INFINITY;
        extract_pair(&bad, &layout, &mut out);
        assert_eq!(&out[..2], &[0.0, 0.0]);
    }

    #[test]
    fn unverifiable_or_out_of_range_pair_is_refused_not_substituted() {
        // Pair beyond the source.
        assert!(SourceLayout::validate(4, &aux_map(4), 4).is_err());
        // Map length mismatch / unknown / duplicate positions.
        assert!(SourceLayout::validate(8, &aux_map(4), 2).is_err());
        let mut unknown = aux_map(4);
        unknown[2] = "bogus".to_string();
        assert!(SourceLayout::validate(4, &unknown, 2).is_err());
        let duplicate = vec![
            "front-left".to_string(),
            "front-right".to_string(),
            "front-left".to_string(),
            "front-right".to_string(),
        ];
        assert!(SourceLayout::validate(4, &duplicate, 2).is_err());
        // Above the PulseAudio channel maximum.
        assert!(SourceLayout::validate(34, &aux_map(32), 0).is_err());
    }

    #[test]
    fn layout_decision_never_downmixes_a_multichannel_source() {
        let device = |channels: u32, channel_map: Vec<String>| PactlDevice {
            name: "alsa_input.if".to_string(),
            description: "IF".to_string(),
            channels,
            channel_map,
        };
        // Mono and map-less stereo keep the plain stereo request.
        assert_eq!(layout_for_device(&device(1, vec!["mono".into()]), 0), Ok(None));
        assert_eq!(layout_for_device(&device(2, vec![]), 0), Ok(None));
        // Two-channel aux pair goes through exact extraction.
        let layout = layout_for_device(&device(2, aux_map(2)), 0)
            .expect("ok")
            .expect("layout");
        assert_eq!(layout.positions, vec![12, 13]);
        // Multichannel pair 1-2 is extracted, not downmixed; an
        // unverifiable multichannel layout is refused outright.
        let layout = layout_for_device(&device(8, aux_map(8)), 0)
            .expect("ok")
            .expect("layout");
        assert_eq!(layout.pair_start, 0);
        assert!(layout_for_device(&device(8, vec![]), 0).is_err());
        assert!(layout_for_device(&device(8, aux_map(8)), 6).is_ok());
        assert!(layout_for_device(&device(1, vec!["mono".into()]), 2).is_err());
        // Two channels is the only pair there is: an unknown or
        // duplicated map keeps the plain stereo request instead
        // of no-send (no other pair exists to substitute).
        assert_eq!(
            layout_for_device(&device(2, vec!["bogus".into(), "bogus2".into()]), 0),
            Ok(None)
        );
        assert_eq!(
            layout_for_device(
                &device(2, vec!["front-left".into(), "front-left".into()]),
                0
            ),
            Ok(None)
        );
        // But a spec/map disagreement cannot prove no other
        // pair exists: 2ch spec with an 8-entry map (the old
        // defaulted-to-stereo downmix hole) is refused, as is a
        // wholly unknown layout.
        assert!(layout_for_device(&device(2, aux_map(8)), 0).is_err());
        assert!(layout_for_device(&device(1, aux_map(8)), 0).is_err());
        assert!(layout_for_device(&device(0, vec![]), 0).is_err());
        // A map alone (specification missing) verifies the
        // layout: multichannel extraction, not a downmix.
        let layout = layout_for_device(&device(0, aux_map(8)), 2)
            .expect("ok")
            .expect("layout");
        assert_eq!(layout.channels, 8);
        assert_eq!(layout.pair_start, 2);
        // Above the Linux 32-channel limit (Windows pair starts
        // up to 62) is an explicit error naming the limit.
        let error = layout_for_device(&device(32, aux_map(32)), 32).unwrap_err();
        assert!(error.contains("32"), "{error}");
        assert!(layout_for_device(&device(32, aux_map(32)), 30).is_ok());
    }

    #[test]
    fn unverifiable_layout_exception_is_default_pair_only() {
        // Default device, pair 1-2: plain stereo (fixed mic
        // without pactl).
        assert_eq!(unverifiable_layout(&None, 0, "no pactl".into()), Ok(None));
        // Named device pair 1-2: refused, never a silent
        // downmix of a possibly multichannel interface.
        assert!(unverifiable_layout(
            &Some("alsa_input.if".to_string()),
            0,
            "no pactl".into()
        )
        .is_err());
        // Non-first pair: refused even on the default device.
        assert!(unverifiable_layout(&None, 2, "no pactl".into()).is_err());
    }

    #[test]
    fn pactl_channel_map_parses() {
        let text = "\
Source #54\n\
\tName: alsa_input.usb-if\n\
\tDescription: USB Interface\n\
\tSample Specification: s32le 8ch 48000Hz\n\
\tChannel Map: aux0,aux1,aux2,aux3,aux4,aux5,aux6,aux7\n";
        let devices = parse_pactl_devices(text, "Source #");
        assert_eq!(devices.len(), 1);
        assert_eq!(devices[0].channels, 8);
        assert_eq!(devices[0].channel_map, aux_map(8));
        // No sample specification: channels stay unknown (0),
        // never defaulted to stereo.
        let text = "\
Source #55\n\
\tName: alsa_input.mystery\n\
\tChannel Map: aux0,aux1,aux2,aux3\n";
        let devices = parse_pactl_devices(text, "Source #");
        assert_eq!(devices[0].channels, 0);
        assert_eq!(devices[0].channel_map, aux_map(4));
    }

    #[test]
    fn drift_corrector_bounds_standing_fill() {
        // A stall backlog pushed at once is trimmed oldest-first
        // to the cap instead of sitting in the ring.
        let ring = Ring::new(super::super::CAPTURE_RING_CAPACITY_FRAMES);
        let mut corrector = DriftCorrector::new(TrimMode::Pulse);
        let packet = vec![0.5f32; CHUNK_FRAMES * 2];
        for _ in 0..20 {
            corrector.push_to_ring(&packet, &ring);
        }
        assert!(ring.fill_frames() <= CHUNK_FRAMES * 2);
        // pw-record packets keep trough target + one quantum.
        let ring = Ring::new(super::super::CAPTURE_RING_CAPACITY_FRAMES);
        let mut corrector = DriftCorrector::new(TrimMode::Process);
        let packet = vec![0.5f32; 1024 * 2];
        for _ in 0..20 {
            corrector.push_to_ring(&packet, &ring);
        }
        assert!(ring.fill_frames() <= CAPTURE_RING_TARGET_FRAMES + 1024);
    }

    #[test]
    fn drift_corrector_tracks_fast_and_slow_producer_clocks() {
        // Synthetic VM simulation (not a real device): producer
        // delivers a nominal 480-frame packet per engine interval
        // but its clock is off by +-1000 ppm; the engine consumes
        // exactly 480 frames per interval. Without correction the
        // ring would gain/lose ~240 frames over the run and then
        // drop/underrun periodically; with it, trough fill settles
        // near the 240-frame target and never underruns after
        // priming.
        for ppm in [1000.0f64, -1000.0] {
            let ring = Ring::new(super::super::CAPTURE_RING_CAPACITY_FRAMES);
            ring.push(&vec![0.25f32; CAPTURE_RING_TARGET_FRAMES * 2]);
            let mut corrector = DriftCorrector::new(TrimMode::Pulse);
            let mut accumulator = 0.0f64;
            let mut underruns = 0usize;
            let mut consumed = vec![0.0f32; CHUNK_FRAMES * 2];
            for interval in 0..500 {
                accumulator += CHUNK_FRAMES as f64 * (1.0 + ppm / 1_000_000.0);
                let frames = accumulator.floor() as usize;
                accumulator -= frames as f64;
                let packet = vec![0.25f32; frames * 2];
                corrector.push_to_ring(&packet, &ring);
                if interval > 50 && ring.fill_frames() < CHUNK_FRAMES {
                    underruns += 1;
                }
                ring.pull(&mut consumed);
                assert!(ring.fill_frames() <= CHUNK_FRAMES * 2);
            }
            assert_eq!(underruns, 0, "ppm {ppm}");
            let trough = ring.fill_frames();
            assert!(
                (100..=400).contains(&trough),
                "ppm {ppm}: trough {trough} not near target {CAPTURE_RING_TARGET_FRAMES}"
            );
        }
    }

    #[test]
    fn reader_registry_caps_detached_per_source_and_recovers() {
        let registry = Arc::new(Mutex::new(ReaderRegistry::default()));
        let acquire = |key: &str| acquire_reader_slot(&registry, key);
        // Two detached readers on the same suspended source fill
        // its budget; a third session for it is refused...
        let first = acquire("input\0dev-a").expect("first");
        let second = acquire("input\0dev-a").expect("second");
        first.mark_detached();
        second.mark_detached();
        assert!(acquire("input\0dev-a").is_err());
        // ...but a different source (e.g. the fixed mic) still
        // gets a reader: one wedged source cannot starve others.
        let mic = acquire("voice-mic\0dev-b").expect("mic unaffected");
        // Recovery: a blocked reader wakes and exits (guard drop),
        // freeing the per-source budget without a restart.
        drop(PulseReaderGuard { slot: first });
        let third = acquire("input\0dev-a").expect("recovered after wake");
        // Marking detached after the reader already exited must
        // not leak a detached count: only `second` is detached,
        // so one more reader still fits the per-source cap.
        drop(PulseReaderGuard { slot: third.clone() });
        third.mark_detached();
        let fourth = acquire("input\0dev-a").expect("no leaked detached count");
        fourth.mark_detached();
        assert!(acquire("input\0dev-a").is_err());
        drop(PulseReaderGuard { slot: fourth });
        drop(PulseReaderGuard { slot: second });
        drop(PulseReaderGuard { slot: mic });
    }

    #[test]
    fn reader_registry_global_cap_is_a_backstop() {
        let registry = Arc::new(Mutex::new(ReaderRegistry::default()));
        let mut guards = Vec::new();
        for index in 0..MAX_LIVE_PULSE_READERS {
            let slot = acquire_reader_slot(&registry, &format!("source-{index}\0dev"))
                .expect("within global cap");
            guards.push(PulseReaderGuard { slot });
        }
        assert!(acquire_reader_slot(&registry, "extra\0dev").is_err());
        guards.pop();
        assert!(acquire_reader_slot(&registry, "extra\0dev").is_ok());
    }

    #[test]
    fn session_gate_drops_pushes_after_stop() {
        let ring = Ring::new(super::super::CAPTURE_RING_CAPACITY_FRAMES);
        let gate = SessionGate::new();
        assert!(gate.push_if_active(&ring, &[1.0, -1.0], 480));
        assert_eq!(ring.fill_frames(), 1);
        gate.stop();
        // A detached reader waking after stop must not feed the
        // (possibly reused) ring of a later generation.
        assert!(!gate.push_if_active(&ring, &[2.0, -2.0], 480));
        assert_eq!(ring.fill_frames(), 1);
        assert!(gate.is_stopped());
    }

    #[test]
    fn pw_dump_process_fallback_survives_appended_second_array() {
        let node = r#"[{"id":40,"type":"PipeWire:Interface:Node","info":{"props":{
            "media.class":"Stream/Output/Audio","application.process.id":4242,
            "application.name":"DAW"}}}]"#;
        // Graph changed mid-dump: a second array is appended.
        let raced = format!("{node}\n[{{\"id\":99}}]\n");
        let processes = pw_dump_processes_from_stdout(&raced).expect("first array used");
        assert_eq!(processes.len(), 1);
        assert_eq!(processes[0]["pid"], 4242);
        assert_eq!(processes[0]["name"], "DAW");
        assert!(pw_dump_processes_from_stdout("not json").is_none());
    }

    #[test]
    fn tool_output_is_capped_drained_and_lossy() {
        // 1 MiB through a 4 KiB cap: retained text is bounded,
        // truncation is reported, and the reader is drained to
        // EOF (a child writing past the cap never wedges).
        let mut source = std::io::Cursor::new(vec![b'x'; 1024 * 1024]);
        let (text, truncated) = read_capped(&mut source, 4096);
        assert_eq!(text.len(), 4096);
        assert!(truncated);
        assert_eq!(source.position(), 1024 * 1024, "drained to EOF");
        // Exact fit is not truncation; invalid UTF-8 degrades
        // lossily instead of discarding the enumeration.
        let mut exact = std::io::Cursor::new(b"ok\xffname".to_vec());
        let (text, truncated) = read_capped(&mut exact, 7);
        assert!(!truncated);
        assert!(text.starts_with("ok") && text.ends_with("name"), "{text:?}");
    }

    #[test]
    fn pw_target_presence_requires_exact_serial_pid_and_class() {
        let dump = serde_json::json!([
            {"id": 40, "type": "PipeWire:Interface:Node",
             "info": {"props": {
                 "media.class": "Stream/Output/Audio",
                 "application.process.id": 4242,
                 "object.serial": 77}}},
        ]);
        assert!(pw_target_still_present(&dump, 4242, 77));
        // Stream closed/reopened (new serial), pid changed, or
        // node gone: the old session must end and re-resolve.
        assert!(!pw_target_still_present(&dump, 4242, 78));
        assert!(!pw_target_still_present(&dump, 4243, 77));
        assert!(!pw_target_still_present(&serde_json::json!([]), 4242, 77));
        assert!(!pw_target_still_present(&serde_json::json!({}), 4242, 77));
    }

    #[test]
    fn pw_link_state_distinguishes_linked_unlinked_unknown() {
        let target = serde_json::json!({"id": 38, "type": "PipeWire:Interface:Node",
            "info": {"props": {"media.class": "Stream/Output/Audio",
                "application.process.id": 4242, "object.serial": 77}}});
        let ours = serde_json::json!({"id": 51, "type": "PipeWire:Interface:Node",
            "info": {"props": {"media.class": "Stream/Input/Audio",
                "node.name": "pw-record", "target.object": 77}}});
        let link = |out: u64, input: u64| serde_json::json!(
            {"id": 60, "type": "PipeWire:Interface:Link",
             "info": {"output-node-id": out, "input-node-id": input, "state": "active"}});
        // Linked to the target.
        let dump = serde_json::json!([target.clone(), ours.clone(), link(38, 51)]);
        assert_eq!(pw_target_link_state(&dump, 4242, 77), PwLinkState::Linked);
        // Identifiable but linked from the monitor (id 49), not
        // the target: the orphan-relink failure mode.
        let dump = serde_json::json!([target.clone(), ours.clone(), link(49, 51)]);
        assert_eq!(pw_target_link_state(&dump, 4242, 77), PwLinkState::Unlinked);
        // Identifiable, no link at all.
        let dump = serde_json::json!([target.clone(), ours.clone()]);
        assert_eq!(pw_target_link_state(&dump, 4242, 77), PwLinkState::Unlinked);
        // Capture stream not yet created / not identifiable:
        // unknown, never a failure (older PipeWire included).
        let dump = serde_json::json!([target.clone(), link(38, 51)]);
        assert_eq!(pw_target_link_state(&dump, 4242, 77), PwLinkState::Unknown);
        // Another app's capture of the same target is not
        // evidence about our link.
        let other = serde_json::json!({"id": 52, "type": "PipeWire:Interface:Node",
            "info": {"props": {"media.class": "Stream/Input/Audio",
                "node.name": "OBS", "target.object": 77}}});
        let dump = serde_json::json!([target, other, link(38, 52)]);
        assert_eq!(pw_target_link_state(&dump, 4242, 77), PwLinkState::Unknown);
    }

    #[test]
    fn process_identity_distinguishes_exit_and_pid_reuse() {
        // Start time is field 22, after a comm with parens/spaces.
        let stat = "4242 (my (odd) app) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 999888";
        assert_eq!(parse_proc_start_time(stat), Some(999888));
        assert_eq!(parse_proc_start_time("garbage"), None);
        // Live self: identity matches itself.
        let me = process_identity_of(std::process::id()).expect("own identity");
        assert!(me.start_time > 0);
        assert!(check_process_identity(&me).is_ok());
        // Same pid, different start time: a reuser, refused by name.
        let reused = ProcessIdentity { start_time: me.start_time + 1, ..me.clone() };
        let error = check_process_identity(&reused).unwrap_err();
        assert!(error.is_terminal());
        assert_eq!(error.stage(), Some("target-pid-reused"));
        assert!(error.message().contains("reused"), "{}", error.message());
        // Dead pid: exited, named, restart not auto-captured.
        let dead = ProcessIdentity {
            pid: u32::MAX - 1,
            start_time: 1,
            comm: "DAW".to_string(),
            aliases: Vec::new(),
            state: 'S',
        };
        let error = check_process_identity(&dead).unwrap_err();
        assert!(error.is_terminal());
        assert_eq!(error.stage(), Some("target-exited"));
        assert!(
            error.message().contains("exited") && error.message().contains("reselect"),
            "{}",
            error.message()
        );
        assert!(process_identity_of(u32::MAX - 1).is_none());
    }

    #[test]
    fn stream_count_warning_is_deduped_per_count() {
        let mut state = RetryState::new();
        assert!(!should_warn_stream_count(&mut state, 1));
        assert!(should_warn_stream_count(&mut state, 2));
        assert!(!should_warn_stream_count(&mut state, 2), "flap must not re-warn");
        assert!(should_warn_stream_count(&mut state, 3));
        assert!(!should_warn_stream_count(&mut state, 1));
        assert!(should_warn_stream_count(&mut state, 2), "new episode re-warns");
    }

    #[test]
    fn reopen_backoff_clears_only_after_sustained_healthy_run() {
        // Regression: mark_healthy cleared the re-open
        // backoff instantly, so open -> healthy -> fail
        // flapping re-opened at the 250 ms floor forever.
        // Now a brief healthy run keeps (and grows) the
        // backoff; only a run sustained for the 5 s cap
        // clears it — the zombie/share discipline.
        let t0 = Instant::now();
        let mut state = RetryState::new();
        // Two open failures grow the backoff to 1000 ms
        // (the loop sleeps backoff_ms, then doubles it).
        state.mark_failed_at(t0);
        state.backoff_ms = (state.backoff_ms * 2).min(CAPTURE_REOPEN_BACKOFF_CAP_MS);
        state.mark_failed_at(t0);
        state.backoff_ms = (state.backoff_ms * 2).min(CAPTURE_REOPEN_BACKOFF_CAP_MS);
        assert_eq!(state.backoff_ms, 1000);
        // Brief healthy blip, then fail: backoff kept, and
        // the next wait is the kept 1000 ms, not the floor.
        assert!(state.mark_healthy_at(t0));
        state.mark_failed_at(t0 + Duration::from_millis(100));
        assert_eq!(state.backoff_ms, 1000, "brief healthy keeps the backoff");
        // Repeated flap keeps growing toward the cap.
        state.backoff_ms = (state.backoff_ms * 2).min(CAPTURE_REOPEN_BACKOFF_CAP_MS);
        assert!(state.mark_healthy_at(t0 + Duration::from_millis(200)));
        state.mark_failed_at(t0 + Duration::from_millis(300));
        assert_eq!(state.backoff_ms, 2000, "flap grows the backoff");
        // One ms short of sustained still keeps it.
        assert!(state.mark_healthy_at(t0 + Duration::from_secs(1)));
        state.mark_failed_at(
            t0 + Duration::from_secs(1)
                + Duration::from_millis(CAPTURE_REOPEN_BACKOFF_CAP_MS - 1),
        );
        assert_eq!(state.backoff_ms, 2000);
        // Sustained for the full cap clears to the floor.
        assert!(state.mark_healthy_at(t0 + Duration::from_secs(10)));
        state.mark_failed_at(
            t0 + Duration::from_secs(10)
                + Duration::from_millis(CAPTURE_REOPEN_BACKOFF_CAP_MS),
        );
        assert_eq!(state.backoff_ms, CAPTURE_REOPEN_BACKOFF_FLOOR_MS);
    }

    #[test]
    fn pending_preconfirmation_audio_is_bounded_oldest_first() {
        let mut pending = VecDeque::new();
        for index in 0..(MAX_PENDING_PW_CHUNKS + 5) {
            push_pending(&mut pending, vec![index as u8]);
        }
        assert_eq!(pending.len(), MAX_PENDING_PW_CHUNKS);
        assert_eq!(pending.front().map(|chunk| chunk[0]), Some(5));
    }

    #[test]
    fn find_in_path_skips_relative_and_empty_entries() {
        // A ./pw-record in the engine cwd must never be executed.
        assert_eq!(
            find_in_path_in(std::ffi::OsStr::new(".:relative/bin"), "sh"),
            None
        );
        assert_eq!(
            find_in_path_in(std::ffi::OsStr::new("::/bin"), "sh"),
            Some(PathBuf::from("/bin/sh"))
        );
    }

    #[test]
    fn pw_record_child_guard_reaps_on_drop() {
        let child = std::process::Command::new("/bin/sleep")
            .arg("30")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn sleep");
        let pid = child.id();
        drop(PwRecordChild { child: Some(child) });
        // Killed and waited: no zombie left in /proc.
        assert!(
            !std::path::Path::new(&format!("/proc/{pid}")).exists(),
            "child {pid} not reaped"
        );
    }

    /// A sleep process that is neither descendant, sibling nor
    /// ancestor of the test process (the validator rightly
    /// refuses own-tree targets, including test children).
    fn spawn_detached_sleep() -> u32 {
        let out = std::process::Command::new("/bin/sh")
            .args(["-c", "sleep 30 >/dev/null 2>&1 & echo $!"])
            .output()
            .expect("spawn detached sleep");
        let pid: u32 = String::from_utf8_lossy(&out.stdout)
            .trim()
            .parse()
            .expect("detached sleep pid");
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while ancestor_pids(pid).contains(&std::process::id()) {
            assert!(std::time::Instant::now() < deadline, "sleep never detached");
            std::thread::sleep(Duration::from_millis(10));
        }
        pid
    }

    fn kill_pid(pid: u32) {
        let _ = std::process::Command::new("/bin/kill")
            .arg(pid.to_string())
            .status();
    }

    #[test]
    fn target_watch_confirms_then_invalidates_on_target_exit() {
        // Fake pw-dump emitting one node for a real sleep process;
        // killing that process must flip the watch to invalid
        // (identity check), and dropping the watch joins it.
        use std::os::unix::fs::PermissionsExt;
        let target_pid = spawn_detached_sleep();
        let identity = process_identity_of(target_pid).expect("target identity");
        let script = std::env::temp_dir().join(format!(
            "fluxer-round23-fake-pw-dump-{}-{}",
            std::process::id(),
            target_pid
        ));
        std::fs::write(
            &script,
            format!(
                "#!/bin/sh\necho '[{{\"id\":40,\"type\":\"PipeWire:Interface:Node\",\
                 \"info\":{{\"props\":{{\"media.class\":\"Stream/Output/Audio\",\
                 \"application.process.id\":{},\"object.serial\":77}}}}}}]'\n",
                target_pid
            ),
        )
        .expect("write fake pw-dump");
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755))
            .expect("chmod fake pw-dump");
        let watch = spawn_target_watch(
            script.clone(),
            identity,
            77,
            "test",
            Duration::from_millis(10),
            TARGET_WATCH_HEARTBEAT_DEADLINE,
        )
        .expect("spawn watch");
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while !watch.is_confirmed() {
            assert!(std::time::Instant::now() < deadline, "watch never confirmed");
            assert!(watch.invalid_reason().is_none());
            std::thread::sleep(Duration::from_millis(10));
        }
        kill_pid(target_pid);
        while watch.invalid_reason().is_none() {
            assert!(std::time::Instant::now() < deadline, "watch never invalidated");
            std::thread::sleep(Duration::from_millis(10));
        }
        let reason = watch.invalid_reason().expect("invalid reason");
        // Identity death through the watch is terminal, so
        // run_capture ends the thread instead of parking.
        assert!(reason.is_terminal());
        assert_eq!(reason.stage(), Some("target-exited"));
        assert!(reason.message().contains("exited"), "{}", reason.message());
        drop(watch); // stops + joins; must not hang
        let _ = std::fs::remove_file(&script);
    }

    #[test]
    fn identity_death_mid_session_is_terminal_not_retry_park() {
        // A session whose snapshotted target has died must
        // classify terminal (thread ends, engine reaps,
        // established/suppression/additional exclusion
        // release) -- not the old all-String Retrying park.
        let ring = Arc::new(Ring::new(1024));
        let events: EventSink = Arc::new(|_| {});
        let stop = Arc::new(AtomicBool::new(false));
        let mut state = RetryState::new();
        state.process_identity = Some(ProcessIdentity {
            pid: u32::MAX - 1,
            start_time: 1,
            comm: "DAW".to_string(),
            aliases: Vec::new(),
            state: 'S',
        });
        let error = process_session(u32::MAX - 1, &ring, &events, "audio-share", &stop, &mut state)
            .unwrap_err();
        assert!(error.is_terminal(), "{error:?}");
        assert_eq!(error.stage(), Some("target-exited"));
        // No verified identity at all is terminal too.
        let mut state = RetryState::new();
        let error = process_session(4242, &ring, &events, "audio-share", &stop, &mut state)
            .unwrap_err();
        assert!(error.is_terminal(), "{error:?}");
        assert_eq!(error.stage(), Some("target-identity-unverified"));
        // Own-tree is terminal with its refusal stage.
        let error = check_not_own_tree(std::process::id()).unwrap_err();
        assert!(error.is_terminal());
        assert_eq!(error.stage(), Some("target-own-tree"));
        // Device/tool-shaped failures stay retryable.
        assert!(!CaptureError::from("pw-dump failed".to_string()).is_terminal());
    }

    #[test]
    fn run_capture_identity_refusal_ends_thread_terminal() {
        // Dead target pid: run_capture returns (thread ends,
        // reapable) with Terminal activity instead of parking
        // in a retry loop holding the capture stored.
        let ring = Arc::new(Ring::new(1024));
        let events: EventSink = Arc::new(|_| {});
        let stop = Arc::new(AtomicBool::new(false));
        run_capture(
            CaptureKind::ProcessLoopback {
                target_process_id: u32::MAX - 1,
                expected_process_name: Some("DAW".to_string()),
                expected_creation_time: Some(1),
            },
            ring.clone(),
            events,
            "audio-share",
            stop,
        );
        assert_eq!(ring.activity(), CaptureActivity::Terminal);
        assert!(!ring.activity().established());
        // Identity refusal, not zombie: the engine must not
        // respawn it under the same selection.
        assert_eq!(ring.terminal_cause(), TerminalCause::Refusal);
    }

    #[test]
    fn run_capture_snapshot_replacement_is_terminal_refusal() {
        // TOCTOU window: validation proved pid + name + start
        // time, then the target exited and the pid was reused
        // before the capture thread's snapshot. A same-named
        // reuser (name still matches, start time differs) must
        // be refused terminally at snapshot time, never
        // adopted as the legitimate identity. (Name-mismatch
        // and missing-name stages are fixed by the pure
        // expected_identity_refusal test in capture.rs; this
        // exercises the Linux snapshot wiring end to end.)
        let target_pid = spawn_detached_sleep();
        let identity = process_identity_of(target_pid).expect("target identity");
        let captured: Arc<Mutex<Vec<serde_json::Value>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = captured.clone();
        let events: EventSink = Arc::new(move |value| sink.lock().unwrap().push(value));
        let ring = Arc::new(Ring::new(1024));
        let stop = Arc::new(AtomicBool::new(false));
        run_capture(
            CaptureKind::ProcessLoopback {
                target_process_id: target_pid,
                expected_process_name: Some(identity.comm.clone()),
                // The validated process's start time was a
                // different one: this live process is the
                // reuser, not the selected instance.
                expected_creation_time: Some(identity.start_time + 1),
            },
            ring.clone(),
            events,
            "audio-share",
            stop,
        );
        assert_eq!(ring.activity(), CaptureActivity::Terminal);
        assert_eq!(ring.terminal_cause(), TerminalCause::Refusal);
        let reported = captured.lock().unwrap();
        assert_eq!(reported.len(), 1, "{reported:?}");
        assert_eq!(reported[0]["stage"], "target-pid-reused");
        drop(reported);
        kill_pid(target_pid);
    }

    #[test]
    fn zombie_target_is_terminal_not_retryable_park() {
        // Real zombie: child killed, deliberately not waited,
        // so /proc keeps it with state Z, same pid/start time.
        // Identity must classify terminal (thread ends, engine
        // reaps, suppression/additional release), never the
        // Retryable re-resolve park a vanished stream gave.
        let mut child = std::process::Command::new("/bin/sleep")
            .arg("30")
            .spawn()
            .expect("spawn sleep");
        let pid = child.id();
        let identity = process_identity_of(pid).expect("live identity");
        assert!(!identity.is_dead(), "state {}", identity.state);
        assert!(check_process_identity(&identity).is_ok());
        child.kill().expect("kill child");
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        let zombie = loop {
            let current = process_identity_of(pid).expect("zombie stays in /proc");
            if current.is_dead() {
                break current;
            }
            assert!(std::time::Instant::now() < deadline, "never became zombie");
            std::thread::sleep(Duration::from_millis(10));
        };
        assert_eq!(zombie.state, 'Z');
        assert_eq!(zombie.start_time, identity.start_time);
        let error = check_process_identity(&identity).unwrap_err();
        assert!(error.is_terminal(), "{error:?}");
        assert_eq!(error.stage(), Some("target-exited"));
        assert!(error.message().contains("zombie"), "{}", error.message());
        // A session against the zombie is terminal too, and
        // run_capture ends Terminal/Refusal (no respawn, no
        // Retryable park) instead of re-resolving forever.
        let ring = Arc::new(Ring::new(1024));
        let events: EventSink = Arc::new(|_| {});
        let stop = Arc::new(AtomicBool::new(false));
        let mut state = RetryState::new();
        state.process_identity = Some(identity.clone());
        let error = process_session(pid, &ring, &events, "audio-share", &stop, &mut state)
            .unwrap_err();
        assert!(error.is_terminal(), "{error:?}");
        run_capture(
            CaptureKind::ProcessLoopback {
                target_process_id: pid,
                expected_process_name: Some("sleep".to_string()),
                expected_creation_time: Some(identity.start_time),
            },
            ring.clone(),
            events,
            "audio-share",
            stop,
        );
        assert_eq!(ring.activity(), CaptureActivity::Terminal);
        assert_eq!(ring.terminal_cause(), TerminalCause::Refusal);
        assert!(
            !list_processes().iter().any(|proc| proc.pid == pid),
            "zombie listed as target candidate"
        );
        let _ = child.wait(); // finally reap our own zombie
    }

    #[test]
    fn target_watch_tool_failures_are_bounded_then_invalid() {
        // /bin/sh with stdin null and no args exits 0 with empty
        // stdout: unparseable dump = tool failure. After the
        // bounded count the watch invalidates instead of leaving
        // capture unguarded forever.
        let target_pid = spawn_detached_sleep();
        let identity = process_identity_of(target_pid).expect("target identity");
        let watch = spawn_target_watch(
            PathBuf::from("/bin/sh"),
            identity,
            77,
            "test",
            Duration::from_millis(10),
            TARGET_WATCH_HEARTBEAT_DEADLINE,
        )
        .expect("spawn watch");
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while watch.invalid_reason().is_none() {
            assert!(std::time::Instant::now() < deadline, "watch never invalidated");
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(!watch.is_confirmed());
        let reason = watch.invalid_reason().expect("invalid reason");
        // Tool failure is retryable: identity still holds, the
        // session re-resolves instead of ending the capture.
        assert!(!reason.is_terminal());
        assert!(reason.message().contains("validation failed"), "{}", reason.message());
        drop(watch);
        kill_pid(target_pid);
    }

    #[test]
    fn zombie_classification_is_terminal_only_once_established() {
        let established = CaptureError::zombie(true, "wedged".to_string());
        assert!(established.is_terminal());
        assert_eq!(established.stage(), Some("capture-zombie"));
        // Before establishment nothing is held, so the session
        // ends and the retry loop re-opens instead.
        assert!(!CaptureError::zombie(false, "wedged".to_string()).is_terminal());
    }

    #[test]
    fn pulse_supervisor_terminalizes_finished_unreaped_reader() {
        // Reader established, then finished without reporting
        // a failure, handle unreaped, channel still open (a
        // clone is held here): the parked session must end
        // terminal capture-zombie and reap the reader, not sit
        // established over a dead thread holding suppression.
        let ring = Arc::new(Ring::new(1024));
        let stop = Arc::new(AtomicBool::new(false));
        let (tx, rx) = mpsc::channel::<SessionMsg>();
        let inner_tx = tx.clone();
        let inner = std::thread::spawn(move || {
            let _ = inner_tx.send(SessionMsg::Established);
        });
        let established = Arc::new(AtomicBool::new(false));
        let established_flag = established.clone();
        let (result, detached) = pulse_supervise(rx, inner, &stop, &ring, None, move || {
            established_flag.store(true, Ordering::SeqCst);
        });
        drop(tx);
        assert!(established.load(Ordering::SeqCst));
        let error = result.unwrap_err();
        assert!(error.is_terminal(), "{error:?}");
        assert_eq!(error.stage(), Some("capture-zombie"));
        assert!(detached.is_none(), "finished reader must be reaped, not detached");

        // A reader that reported its failure before finishing
        // keeps the retryable device-error class.
        let (tx, rx) = mpsc::channel::<SessionMsg>();
        let inner_tx = tx.clone();
        let inner = std::thread::spawn(move || {
            let _ = inner_tx.send(SessionMsg::Failed("read source: gone".to_string()));
        });
        let (result, detached) = pulse_supervise(rx, inner, &stop, &ring, None, || {});
        drop(tx);
        let error = result.unwrap_err();
        assert!(!error.is_terminal(), "{error:?}");
        assert!(error.message().contains("gone"));
        assert!(detached.is_none());
    }

    #[test]
    fn pulse_supervisor_terminalizes_unresponsive_established_reader() {
        // Endpoint reader established and delivered frames,
        // then parked unresponsive (no failure, no finish, no
        // further frames -- silent frames would still count):
        // past the stall deadline the session is terminal
        // capture-zombie and the wedged reader is handed back
        // for detach instead of parking established.
        let ring = Arc::new(Ring::new(4096));
        let stop = Arc::new(AtomicBool::new(false));
        let release = Arc::new(AtomicBool::new(false));
        let (tx, rx) = mpsc::channel::<SessionMsg>();
        let inner = {
            let release = release.clone();
            std::thread::spawn(move || {
                let _ = tx.send(SessionMsg::Established);
                while !release.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(5));
                }
            })
        };
        let pusher = {
            let ring = ring.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(80));
                ring.push(&[0.0; 480]); // silent frames are frames
            })
        };
        let watchdog = FrameWatchdog::new(ring.frames_pushed(), 10_000, 300);
        let started = std::time::Instant::now();
        let (result, detached) = pulse_supervise(rx, inner, &stop, &ring, Some(watchdog), || {});
        pusher.join().unwrap();
        assert!(started.elapsed() < Duration::from_secs(3), "took {:?}", started.elapsed());
        let error = result.unwrap_err();
        assert!(error.is_terminal(), "{error:?}");
        assert_eq!(error.stage(), Some("capture-zombie"));
        assert!(error.message().contains("no frame"), "{}", error.message());
        let detached = detached.expect("wedged reader returned for detach");
        release.store(true, Ordering::SeqCst);
        detached.join().unwrap();

        // The same wedge before establishment (no frame within
        // the start grace) ends only the session: retryable,
        // reader detached, nothing was held.
        let (tx, rx) = mpsc::channel::<SessionMsg>();
        let release = Arc::new(AtomicBool::new(false));
        let inner = {
            let release = release.clone();
            std::thread::spawn(move || {
                let _held_tx = tx;
                while !release.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(5));
                }
            })
        };
        let watchdog = FrameWatchdog::new(ring.frames_pushed(), 150, 150);
        let (result, detached) = pulse_supervise(rx, inner, &stop, &ring, Some(watchdog), || {});
        let error = result.unwrap_err();
        assert!(!error.is_terminal(), "{error:?}");
        assert!(error.message().contains("start grace"), "{}", error.message());
        let detached = detached.expect("wedged reader returned for detach");
        release.store(true, Ordering::SeqCst);
        detached.join().unwrap();
    }

    #[test]
    fn pulse_supervisor_never_kills_normal_silence() {
        // Monitor (no watchdog): established on open, then an
        // idle sink delivers no frames at all. That silence is
        // empty-but-valid; the session runs until stop.
        let ring = Arc::new(Ring::new(1024));
        let stop = Arc::new(AtomicBool::new(false));
        let release = Arc::new(AtomicBool::new(false));
        let (tx, rx) = mpsc::channel::<SessionMsg>();
        let inner = {
            let release = release.clone();
            std::thread::spawn(move || {
                let _ = tx.send(SessionMsg::Established);
                while !release.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(5));
                }
            })
        };
        let stopper = {
            let stop = stop.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(400));
                stop.store(true, Ordering::SeqCst);
            })
        };
        let started = std::time::Instant::now();
        let (result, detached) = pulse_supervise(rx, inner, &stop, &ring, None, || {});
        stopper.join().unwrap();
        assert!(result.is_ok(), "{result:?}");
        assert!(
            started.elapsed() >= Duration::from_millis(400),
            "silent monitor session ended early: {:?}",
            started.elapsed()
        );
        release.store(true, Ordering::SeqCst);
        detached.expect("reader detached on stop").join().unwrap();

        // Endpoint silent room: zero-sample frames keep
        // advancing the counter, so the watchdog never fires
        // however long the silence lasts.
        let stop = Arc::new(AtomicBool::new(false));
        let release = Arc::new(AtomicBool::new(false));
        let (tx, rx) = mpsc::channel::<SessionMsg>();
        let inner = {
            let release = release.clone();
            std::thread::spawn(move || {
                let _ = tx.send(SessionMsg::Established);
                while !release.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(5));
                }
            })
        };
        let pusher = {
            let ring = ring.clone();
            let stop = stop.clone();
            std::thread::spawn(move || {
                while !stop.load(Ordering::SeqCst) {
                    ring.push(&[0.0; 480]);
                    std::thread::sleep(Duration::from_millis(50));
                }
            })
        };
        let stopper = {
            let stop = stop.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(650));
                stop.store(true, Ordering::SeqCst);
            })
        };
        let watchdog = FrameWatchdog::new(ring.frames_pushed(), 200, 200);
        let (result, detached) =
            pulse_supervise(rx, inner, &stop, &ring, Some(watchdog), || {});
        stopper.join().unwrap();
        pusher.join().unwrap();
        assert!(result.is_ok(), "silent endpoint killed: {result:?}");
        release.store(true, Ordering::SeqCst);
        detached.expect("reader detached on stop").join().unwrap();
    }

    #[test]
    fn frame_watchdog_deadlines_follow_frame_progress() {
        let mut watchdog = FrameWatchdog::new(100, 2_500, 1_500);
        assert_eq!(watchdog.observe(2_499, 100), None);
        assert_eq!(watchdog.observe(2_500, 100), Some(FrameStall::StartGrace));
        // Silent frames advance: no stall however long.
        let mut watchdog = FrameWatchdog::new(0, 2_500, 1_500);
        for tick in 1..=100u64 {
            assert_eq!(watchdog.observe(tick * 1_000, tick * 48_000), None);
        }
        // Progress stops: stall at last advance + deadline.
        assert_eq!(watchdog.observe(101_499, 4_800_000), None);
        assert_eq!(watchdog.observe(101_500, 4_800_000), Some(FrameStall::Stalled));
    }

    fn manual_watch(
        thread: std::thread::JoinHandle<()>,
        heartbeat: std::time::Instant,
        invalid: Option<CaptureError>,
    ) -> TargetWatch {
        TargetWatch {
            confirmed: Arc::new(AtomicBool::new(true)),
            invalid: Arc::new(Mutex::new(invalid)),
            stop: Arc::new(AtomicBool::new(false)),
            heartbeat: Arc::new(Mutex::new(heartbeat)),
            heartbeat_deadline: Duration::from_millis(100),
            thread: Some(thread),
        }
    }

    #[test]
    fn target_watch_zombie_detection_uses_heartbeat_not_silence() {
        // Finished without a verdict: zombie, stale confirmed.
        let watch = manual_watch(
            std::thread::spawn(|| {}),
            std::time::Instant::now(),
            None,
        );
        while !watch.thread.as_ref().unwrap().is_finished() {
            std::thread::sleep(Duration::from_millis(1));
        }
        assert!(watch.is_confirmed());
        assert!(watch.zombie_reason().is_some_and(|r| r.contains("finished")));
        drop(watch);

        // Unresponsive parked validator: heartbeat past the
        // deadline is zombie even though the thread lives.
        let release = Arc::new(AtomicBool::new(false));
        let parked = {
            let release = release.clone();
            std::thread::spawn(move || {
                while !release.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(5));
                }
            })
        };
        let watch = manual_watch(
            parked,
            std::time::Instant::now() - Duration::from_secs(1),
            None,
        );
        assert!(watch.zombie_reason().is_some_and(|r| r.contains("unresponsive")));
        release.store(true, Ordering::SeqCst);
        drop(watch);

        // Normal silence: validator alive, heartbeat fresh,
        // confirmed over a silent app -- never zombie. And a
        // finished watch that set its invalid verdict is the
        // normal invalid path, not a zombie.
        let release = Arc::new(AtomicBool::new(false));
        let parked = {
            let release = release.clone();
            std::thread::spawn(move || {
                while !release.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(5));
                }
            })
        };
        let watch = manual_watch(parked, std::time::Instant::now(), None);
        assert!(watch.zombie_reason().is_none());
        release.store(true, Ordering::SeqCst);
        drop(watch);
        let watch = manual_watch(
            std::thread::spawn(|| {}),
            std::time::Instant::now() - Duration::from_secs(1),
            Some(CaptureError::Retryable("target gone".to_string())),
        );
        assert!(watch.zombie_reason().is_none());
        drop(watch);
    }

    #[test]
    fn child_exit_watch_separates_exit_drain_from_pipe_held_open() {
        let start = std::time::Instant::now();
        let mut watch = ChildExitWatch::new(Duration::from_millis(250));
        // Normal drain: exited, bytes for a few ms, then EOF
        // ends the session before the grace -- not zombie.
        assert!(!watch.observe(true, start));
        assert!(!watch.observe(true, start + Duration::from_millis(249)));
        // Pipe held open past the grace while bytes keep
        // arriving: zombie.
        assert!(watch.observe(true, start + Duration::from_millis(250)));
        // A live child resets the watch.
        assert!(!watch.observe(false, start + Duration::from_millis(300)));
        assert!(!watch.observe(true, start + Duration::from_millis(300)));
    }

    #[test]
    fn bounded_join_reaps_finished_and_detaches_parked() {
        // Finished: reaped inside the grace.
        assert!(join_bounded(std::thread::spawn(|| {}), SESSION_TEARDOWN_GRACE).is_none());
        // Parked unresponsive: returned for detach within the
        // grace instead of parking the caller on join.
        let release = Arc::new(AtomicBool::new(false));
        let parked = {
            let release = release.clone();
            std::thread::spawn(move || {
                while !release.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(5));
                }
            })
        };
        let started = std::time::Instant::now();
        let detached = join_bounded(parked, Duration::from_millis(100))
            .expect("parked thread returned for detach");
        assert!(started.elapsed() < Duration::from_secs(2));
        release.store(true, Ordering::SeqCst);
        detached.join().unwrap();
    }
}
