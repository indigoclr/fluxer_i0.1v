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
//!   the target pid's `Stream/Output/Audio` node. If the tools or the
//!   node are missing this reports an honest error and retries; it
//!   never falls back to a sink monitor (that would capture Fluxer's
//!   own playback and echo the other participants back). Targeting
//!   Fluxer's own process tree is refused outright.
//!
//! Establishment proof is a real signal, not intent: an endpoint
//! announces `capture-recovered` only after its first frame lands
//! in the ring (as Windows does on its first packet), and
//! per-app capture only after its first complete frame. A sink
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
    emit_capture_recovered, CaptureActivity, CaptureHealthAnnouncer, CaptureKind, EventSink,
    Ring, CAPTURE_RING_TARGET_FRAMES, CAPTURE_RING_TRIM_FRAMES,
};
use crate::dsp::{DriftController, Resampler};
use std::collections::{HashMap, HashSet};
use std::ffi::{c_char, c_void, CString};
use std::io::Read;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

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
}

impl RetryState {
    fn new() -> Self {
        Self { backoff_ms: 250, last_error: None, health: CaptureHealthAnnouncer::new() }
    }
    /// A stream opened and is delivering: clear retry state so a
    /// later failure is reported again even if it repeats
    /// verbatim. Returns true on the first healthy delivery of
    /// this capture instance / healthy run — including a fresh
    /// capture after a device change that never errored itself —
    /// so the caller emits `capture-recovered` and main clears
    /// any stale fixed-input error (explicit no-send) left by
    /// the previous device.
    fn mark_healthy(&mut self) -> bool {
        self.backoff_ms = 250;
        self.last_error = None;
        self.health.on_healthy()
    }
    fn mark_failed(&mut self) {
        self.health.on_error();
    }
}

pub fn run_capture(
    kind: CaptureKind,
    ring: Arc<Ring>,
    events: EventSink,
    source_name: &str,
    stop: Arc<AtomicBool>,
) {
    // Permanent refusals: report once, never capture, wait for stop.
    // Retrying these could only succeed by capturing the wrong thing.
    // (A non-first channel pair is not one: it is captured by
    // full-layout extraction, or refused explicitly per attempt in
    // capture_once when the layout cannot be verified, retrying so
    // a device that appears later recovers without a restart.)
    if let CaptureKind::ProcessLoopback { target_process_id } = kind {
        let refusal = if target_process_id == 0 {
            Some("app-output capture has no target process selected".to_string())
        } else if is_own_tree(target_process_id) {
            Some(format!(
                "app-output target pid {target_process_id} is Fluxer's own process tree; \
                 refusing (echo prevention)"
            ))
        } else {
            None
        };
        if let Some(message) = refusal {
            events(serde_json::json!({
                "type": "error",
                "source": source_name,
                "message": format!("capture '{source_name}': {message}"),
            }));
            wait_for_stop(&stop);
            return;
        }
    }

    let mut state = RetryState::new();
    while !stop.load(Ordering::SeqCst) {
        // Same activity proof as Windows: Opening bounds a
        // wedged open by the stall grace; Retrying (named
        // error + capped backoff) freezes that deadline.
        ring.set_activity(CaptureActivity::Opening);
        match capture_once(&kind, &ring, &events, source_name, &stop, &mut state) {
            Ok(()) => break, // stopped cleanly
            Err(error) => {
                ring.set_activity(CaptureActivity::Retrying);
                state.mark_failed();
                if stop.load(Ordering::SeqCst) {
                    break;
                }
                // Dedupe consecutive identical errors: a missing
                // server/tool is reported once, not every backoff.
                if state.last_error.as_deref() != Some(error.as_str()) {
                    events(serde_json::json!({
                        "type": "error",
                        "source": source_name,
                        "message": format!(
                            "capture '{source_name}' failed ({error}); retrying — \
                             check PipeWire/PulseAudio server and device selection"
                        ),
                    }));
                    state.last_error = Some(error);
                }
                sleep_interruptible(state.backoff_ms, &stop);
                state.backoff_ms = (state.backoff_ms * 2).min(5000);
            }
        }
    }
}

fn wait_for_stop(stop: &Arc<AtomicBool>) {
    while !stop.load(Ordering::SeqCst) {
        std::thread::sleep(Duration::from_millis(50));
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
) -> Result<(), String> {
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

fn pulse_session(
    device: Option<String>,
    layout: Option<SourceLayout>,
    proof_on_open: bool,
    ring: &Arc<Ring>,
    events: &EventSink,
    source_name: &str,
    stop: &Arc<AtomicBool>,
    state: &mut RetryState,
) -> Result<(), String> {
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
    loop {
        match rx.recv_timeout(Duration::from_millis(50)) {
            Ok(SessionMsg::Established) => {
                ring.set_activity(CaptureActivity::Running);
                if state.mark_healthy() {
                    emit_capture_recovered(events, source_name);
                }
            }
            Ok(SessionMsg::Failed(error)) => {
                gate.stop();
                let _ = inner.join();
                return Err(error);
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if stop.load(Ordering::SeqCst) {
                    // Detach: the reader may be blocked in
                    // pa_simple_read (or pa_simple_new) on a
                    // suspended source. Closing the gate first
                    // guarantees no fragment is pushed after this
                    // point; marking the slot detached charges it
                    // against the per-source cap until it wakes,
                    // frees the stream and exits.
                    gate.stop();
                    slot.mark_detached();
                    drop(inner);
                    return Ok(());
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                gate.stop();
                let _ = inner.join();
                if stop.load(Ordering::SeqCst) {
                    return Ok(());
                }
                return Err("capture thread ended unexpectedly".to_string());
            }
        }
    }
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

fn process_session(
    target_pid: u32,
    ring: &Arc<Ring>,
    events: &EventSink,
    source_name: &str,
    stop: &Arc<AtomicBool>,
    state: &mut RetryState,
) -> Result<(), String> {
    let pw_record = find_in_path("pw-record");
    let pw_dump = find_in_path("pw-dump");
    let (Some(pw_record), Some(pw_dump)) = (pw_record, pw_dump) else {
        return Err(
            "per-app capture needs the PipeWire tools pw-record and pw-dump, \
             which were not found in PATH; not falling back to a sink monitor \
             (that would include Fluxer's own playback)"
                .to_string(),
        );
    };
    let dump = run_tool_stoppable(&pw_dump, &[], Duration::from_secs(3), Some(stop))?;
    if !dump.status_success {
        return Err(format!("pw-dump failed: {}", first_line(&dump.stderr)));
    }
    let parsed = parse_pw_dump(&dump.stdout)?;
    let Some((target, stream_count)) = find_pw_node_target(&parsed, target_pid) else {
        return Err(format!(
            "no PipeWire audio output node for pid {target_pid} \
             (app is not playing audio, or is not on PipeWire); \
             not falling back to a sink monitor"
        ));
    };
    if stream_count > 1 {
        events(serde_json::json!({
            "type": "error",
            "source": source_name,
            "message": format!(
                "capture '{source_name}': pid {target_pid} has {stream_count} audio \
                 output streams; capturing the first one only"
            ),
        }));
    }

    let mut child = std::process::Command::new(&pw_record)
        // No --raw: PipeWire 1.0 pw-record rejects it (field-test
        // proven); stdout "-" with explicit rate/channels/format
        // is raw PCM.
        .args([
            "--rate=48000",
            "--channels=2",
            "--channel-map=stereo",
            "--format=f32",
            "--latency=20ms",
            &format!("--target={target}"),
            "-",
        ])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("spawn pw-record: {e}"))?;

    // Bounded queue: a flooding pw-record backpressures into
    // its pipe instead of accumulating unbounded chunks here.
    // The reader threads are detached, but each is guaranteed to
    // exit: stdout on pipe EOF (child killed/exited on every
    // return path below) or when the queue receiver is dropped
    // on return (a blocked send then errors); stderr on pipe EOF,
    // draining with a capped buffer. Neither can accumulate.
    let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(16);
    let stdout_thread = match child.stdout.take() {
        Some(mut stdout) => std::thread::Builder::new()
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
            .map_err(|e| format!("spawn pw-record reader thread: {e}")),
        None => Err("pw-record stdout pipe missing".to_string()),
    };
    if let Err(error) = stdout_thread {
        let _ = child.kill();
        let _ = child.wait();
        return Err(error);
    }
    let stderr_text = Arc::new(Mutex::new(String::new()));
    if let Some(mut stderr) = child.stderr.take() {
        let stderr_text = stderr_text.clone();
        let spawned = std::thread::Builder::new()
            .name(format!("pw-record-stderr-{source_name}"))
            .spawn(move || {
                // Cap what is retained while draining: a chatty
                // child must neither block on a full pipe nor
                // grow this buffer without bound.
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                loop {
                    match stderr.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            if buf.len() < 4096 {
                                buf.extend_from_slice(&chunk[..n.min(4096 - buf.len())]);
                            }
                        }
                    }
                }
                if let Ok(mut guard) = stderr_text.lock() {
                    *guard = String::from_utf8_lossy(&buf).into_owned();
                }
            });
        if let Err(error) = spawned {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("spawn pw-record stderr thread: {error}"));
        }
    }

    let mut carry: Vec<u8> = Vec::new();
    let mut healthy = false;
    // Same clock-drift correction as the Pulse/Windows paths:
    // pw-record's nominal 48 kHz still drifts against the engine
    // tick, and its quantum-sized packets must not become
    // standing latency.
    let mut corrector = DriftCorrector::new(TrimMode::Process);
    loop {
        match rx.recv_timeout(Duration::from_millis(50)) {
            Ok(bytes) => {
                // Check stop here too: with audio flowing the
                // timeout branch may never run.
                if stop.load(Ordering::SeqCst) {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Ok(());
                }
                let samples = bytes_to_stereo_f32(&mut carry, &bytes);
                if !samples.is_empty() {
                    // Re-check stop immediately before pushing so
                    // a stopped generation adds no further audio.
                    if stop.load(Ordering::SeqCst) {
                        let _ = child.kill();
                        let _ = child.wait();
                        return Ok(());
                    }
                    corrector.push_to_ring(&samples, ring);
                    if !healthy {
                        // Proof is a real frame in the ring, not
                        // the first pipe bytes (a partial frame
                        // proves nothing yet).
                        healthy = true;
                        ring.set_activity(CaptureActivity::Running);
                        if state.mark_healthy() {
                            emit_capture_recovered(events, source_name);
                        }
                    }
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if stop.load(Ordering::SeqCst) {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Ok(());
                }
                match child.try_wait() {
                    Ok(Some(status)) => {
                        // Give the stderr thread a moment to land.
                        std::thread::sleep(Duration::from_millis(50));
                        let detail = stderr_text.lock().map(|g| first_line(&g)).unwrap_or_default();
                        return Err(format!("pw-record exited ({status}): {detail}"));
                    }
                    Ok(None) => {}
                    Err(e) => {
                        // Never leave the child (and its reader
                        // threads) behind on an error return; the
                        // retry loop would accumulate them.
                        let _ = child.kill();
                        let _ = child.wait();
                        return Err(format!("pw-record wait: {e}"));
                    }
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                // Output ended: the capture is dead either way.
                // Kill before waiting — a child that closed stdout
                // but hung would otherwise block this thread (and
                // the capture stop join) in wait() forever, and
                // stop would never be observed.
                let _ = child.kill();
                let status = child.wait().map(|s| s.to_string()).unwrap_or_default();
                if stop.load(Ordering::SeqCst) {
                    return Ok(());
                }
                // Give the stderr thread a moment to land.
                std::thread::sleep(Duration::from_millis(50));
                let detail = stderr_text.lock().map(|g| first_line(&g)).unwrap_or_default();
                return Err(format!("pw-record output ended ({status}): {detail}"));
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

/// Find the pw-record `--target` value for a pid's audio output node:
/// `object.serial` (current pw-record), else `node.name`, else the
/// object id (older pw-record). Returns the target and how many
/// output streams that pid has.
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

fn find_pw_node_target(dump: &serde_json::Value, pid: u32) -> Option<(String, usize)> {
    let objects = dump.as_array()?;
    let mut found: Option<String> = None;
    let mut count = 0;
    for object in objects {
        if object.get("type").and_then(|v| v.as_str()) != Some("PipeWire:Interface:Node") {
            continue;
        }
        let Some(props) = object
            .get("info")
            .and_then(|info| info.get("props"))
        else {
            continue;
        };
        let media_class = props.get("media.class").and_then(|v| v.as_str()).unwrap_or("");
        // Exact audio class: Stream/Output/Video (camera) of
        // the same pid must not be counted or targeted as the
        // app's audio output.
        if media_class != "Stream/Output/Audio" {
            continue;
        }
        if prop_pid(props.get("application.process.id")) != Some(pid) {
            continue;
        }
        count += 1;
        if found.is_none() {
            found = props
                .get("object.serial")
                .and_then(|v| match v {
                    serde_json::Value::Number(n) => Some(n.to_string()),
                    serde_json::Value::String(s) if !s.is_empty() => Some(s.clone()),
                    _ => None,
                })
                .or_else(|| {
                    props
                        .get("node.name")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                })
                .or_else(|| object.get("id").and_then(|v| v.as_u64()).map(|id| id.to_string()));
        }
    }
    found.map(|target| (target, count))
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

/// Parse /proc/<pid>/stat into (comm, ppid). comm is
/// parenthesized and may itself contain spaces and parens, so
/// it spans the first '(' to the last ')'.
fn parse_proc_stat(stat: &str) -> Option<(String, u32)> {
    let open = stat.find('(')?;
    let close = stat.rfind(')')?;
    if close <= open {
        return None;
    }
    let comm = stat[open + 1..close].to_string();
    // Fields after comm: state, ppid, ...
    let ppid = stat[close + 1..].split_whitespace().nth(1)?.parse().ok()?;
    Some((comm, ppid))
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
        let Some((comm, parent_pid)) = parse_proc_stat(&stat) else {
            continue;
        };
        let mut aliases: Vec<String> = Vec::new();
        let mut add_alias = |candidate: Option<String>| {
            if let Some(candidate) = candidate {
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
        out.push(crate::config::ProcessInfo {
            pid,
            parent_pid,
            name: comm,
            aliases,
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

fn find_in_path(tool: &str) -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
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
    let stdout_thread = {
        let pipe = child.stdout.take();
        std::thread::Builder::new()
            .name("tool-stdout".into())
            .spawn(move || {
                let mut buf = String::new();
                if let Some(mut pipe) = pipe {
                    let _ = pipe.read_to_string(&mut buf);
                }
                buf
            })
    };
    let stderr_thread = {
        let pipe = child.stderr.take();
        std::thread::Builder::new()
            .name("tool-stderr".into())
            .spawn(move || {
                let mut buf = String::new();
                if let Some(mut pipe) = pipe {
                    let _ = pipe.read_to_string(&mut buf);
                }
                buf
            })
    };
    let (stdout_thread, stderr_thread) = match (stdout_thread, stderr_thread) {
        (Ok(stdout_thread), Ok(stderr_thread)) => (stdout_thread, stderr_thread),
        (stdout_result, stderr_result) => {
            let _ = child.kill();
            let _ = child.wait();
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
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("{} stopped", path.display()));
                }
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("{} timed out", path.display()));
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(e) => return Err(format!("wait {}: {e}", path.display())),
        }
    };
    Ok(ToolOutput {
        status_success: status.success(),
        stdout: stdout_thread.join().unwrap_or_default(),
        stderr: stderr_thread.join().unwrap_or_default(),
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
    let parsed = serde_json::from_str::<serde_json::Value>(&out.stdout).ok()?;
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
        ]);
        assert_eq!(find_pw_node_target(&dump, 4242), Some(("1234".to_string(), 2)));
        assert_eq!(find_pw_node_target(&dump, 9999), None);
        assert_eq!(
            parse_pw_dump_processes(&dump),
            vec![(4242, "REAPER".to_string()), (4242, "REAPER-2".to_string())]
        );
    }

    #[test]
    fn proc_stat_parse_handles_parens_and_spaces_in_comm() {
        assert_eq!(
            parse_proc_stat("4242 (REAPER) S 100 4242 4242 0 -1 4194304"),
            Some(("REAPER".to_string(), 100))
        );
        assert_eq!(
            parse_proc_stat("777 (my (odd) app) R 1 777 777 0 -1 0"),
            Some(("my (odd) app".to_string(), 1))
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
}
