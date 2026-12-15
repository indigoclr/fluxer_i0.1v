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
//! - Channel pair: the PulseAudio simple API cannot select a
//!   non-default pair of a multichannel source reliably, so a pair
//!   starting above channel 1 is refused with an explicit error and
//!   no capture, never silently recorded from the default pair.
//! - ProcessLoopback (app output): PipeWire per-node capture via
//!   `pw-record --target <object.serial>` after a `pw-dump` lookup of
//!   the target pid's `Stream/Output/Audio` node. If the tools or the
//!   node are missing this reports an honest error and retries; it
//!   never falls back to a sink monitor (that would capture Fluxer's
//!   own playback and echo the other participants back). Targeting
//!   Fluxer's own process tree is refused outright.
//!
//! libpulse-simple is bound by hand-written FFI (no headers, no extra
//! crates) and loaded with dlopen at runtime, never linked, so a
//! system without it still starts the engine and gets an explicit
//! capture error instead of a silent loader death. The server
//! resamples to 48 kHz stereo float32 for us (sample spec), so no
//! local resampler is needed; a mono source is upmixed by the server.
//!
//! `pa_simple_read` blocks until a fragment arrives, and a suspended
//! source (e.g. the monitor of an idle sink) may deliver nothing for
//! a long time. The blocking read therefore runs on an inner thread:
//! stopping a capture sets a flag and returns immediately instead of
//! joining a thread stuck in `read`. The inner thread checks the flag
//! before pushing, so a detached reader never feeds a later capture
//! generation; it exits (freeing the stream) as soon as data or an
//! error arrives, or at process exit. The alternative — joining a
//! blocked read — would hang config changes and shutdown.

use super::{CaptureKind, EventSink, Ring, CAPTURE_RING_TRIM_FRAMES};
use std::collections::HashSet;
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
    *const c_void,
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
    static API: std::sync::OnceLock<Result<PulseApi, String>> = std::sync::OnceLock::new();
    API.get_or_init(|| unsafe {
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
    })
    .as_ref()
    .map_err(|e| e.clone())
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

/// 10 ms of 48 kHz stereo f32, matching the engine tick.
const CHUNK_FRAMES: usize = 480;
const CHUNK_BYTES: usize = CHUNK_FRAMES * 2 * 4;

// ---------------------------------------------------------------------
// Capture entry point (mirrors capture_windows::run_capture)
// ---------------------------------------------------------------------

struct RetryState {
    backoff_ms: u64,
    last_error: Option<String>,
}

impl RetryState {
    fn new() -> Self {
        Self { backoff_ms: 250, last_error: None }
    }
    /// A stream opened and is delivering: clear retry state so a
    /// later failure is reported again even if it repeats
    /// verbatim. Returns true when a failure had been reported,
    /// so the caller can emit `capture-recovered` (without it
    /// the UI keeps showing the stale fixed-input error).
    fn mark_healthy(&mut self) -> bool {
        self.backoff_ms = 250;
        self.last_error.take().is_some()
    }
}

fn emit_capture_recovered(events: &EventSink, source_name: &str) {
    events(serde_json::json!({
        "type": "capture-recovered",
        "source": source_name,
    }));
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
    if let CaptureKind::Endpoint { channel_pair_start, .. } = kind {
        if channel_pair_start != 0 {
            events(serde_json::json!({
                "type": "error",
                "source": source_name,
                "message": format!(
                    "capture '{source_name}': channel pair starting at {} cannot be \
                     selected through the PulseAudio simple API on Linux; \
                     refusing to record a different pair instead. No audio \
                     is captured from this source until the first pair is \
                     selected or pair selection is implemented.",
                    channel_pair_start + 1
                ),
            }));
            wait_for_stop(&stop);
            return;
        }
    }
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
        match capture_once(&kind, &ring, &events, source_name, &stop, &mut state) {
            Ok(()) => break, // stopped cleanly
            Err(error) => {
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
            // Non-zero pairs are refused in run_capture before
            // this point; never record a substitute pair.
            debug_assert_eq!(*channel_pair_start, 0);
            pulse_session(device_id.clone(), ring, events, source_name, stop, state)
        }
        CaptureKind::RenderLoopback { device_id } => {
            let dev = match device_id {
                Some(sink) => monitor_source_name(sink),
                // Server magic name for the default sink's monitor.
                None => "@DEFAULT_MONITOR@".to_string(),
            };
            pulse_session(Some(dev), ring, events, source_name, stop, state)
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

// ---------------------------------------------------------------------
// PulseAudio simple-API session (mic / monitor)
// ---------------------------------------------------------------------

enum SessionMsg {
    Started,
    Failed(String),
}

/// Live pulse reader threads, including detached ones blocked
/// in `pa_simple_read` on a suspended source. Each stop/start
/// cycle on such a source would otherwise accumulate another
/// blocked reader (and another server stream) forever; past
/// the cap, new sessions fail explicitly instead.
static LIVE_PULSE_READERS: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);
const MAX_LIVE_PULSE_READERS: usize = 8;

struct PulseReaderGuard;
impl PulseReaderGuard {
    fn acquire() -> Option<Self> {
        let live = LIVE_PULSE_READERS.fetch_add(1, Ordering::SeqCst);
        if live >= MAX_LIVE_PULSE_READERS {
            LIVE_PULSE_READERS.fetch_sub(1, Ordering::SeqCst);
            None
        } else {
            Some(Self)
        }
    }
}
impl Drop for PulseReaderGuard {
    fn drop(&mut self) {
        LIVE_PULSE_READERS.fetch_sub(1, Ordering::SeqCst);
    }
}

fn pulse_session(
    device: Option<String>,
    ring: &Arc<Ring>,
    events: &EventSink,
    source_name: &str,
    stop: &Arc<AtomicBool>,
    state: &mut RetryState,
) -> Result<(), String> {
    let Some(reader_guard) = PulseReaderGuard::acquire() else {
        return Err(format!(
            "{MAX_LIVE_PULSE_READERS} capture readers are already blocked on \
             suspended sources; refusing to accumulate another. Restarting \
             Fluxer clears them."
        ));
    };
    let session_stop = Arc::new(AtomicBool::new(false));
    let (tx, rx) = mpsc::channel::<SessionMsg>();
    let inner = {
        let session_stop = session_stop.clone();
        let ring = ring.clone();
        let reader_source = source_name.to_string();
        std::thread::Builder::new()
            .name(format!("capture-linux-{source_name}"))
            .spawn(move || pulse_reader(device, ring, reader_source, session_stop, tx, reader_guard))
            .map_err(|e| format!("spawn capture thread: {e}"))?
    };
    loop {
        match rx.recv_timeout(Duration::from_millis(50)) {
            Ok(SessionMsg::Started) => {
                if state.mark_healthy() {
                    emit_capture_recovered(events, source_name);
                }
            }
            Ok(SessionMsg::Failed(error)) => {
                let _ = inner.join();
                return Err(error);
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if stop.load(Ordering::SeqCst) {
                    // Detach: the reader may be blocked in
                    // pa_simple_read on a suspended source. It checks
                    // session_stop before pushing and frees the
                    // stream when it next wakes.
                    session_stop.store(true, Ordering::SeqCst);
                    drop(inner);
                    return Ok(());
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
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
    ring: Arc<Ring>,
    source_name: String,
    session_stop: Arc<AtomicBool>,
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
    let spec = PaSampleSpec { format: PA_SAMPLE_FLOAT32NE, rate: 48_000, channels: 2 };
    let attr = PaBufferAttr {
        maxlength: u32::MAX,
        tlength: u32::MAX,
        prebuf: u32::MAX,
        minreq: u32::MAX,
        fragsize: CHUNK_BYTES as u32,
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
            std::ptr::null(),
            &attr,
            &mut error,
        )
    };
    if simple.is_null() {
        return fail(
            &tx,
            format!("open source '{dev_label}': {}", pa_error_message(error)),
        );
    }
    let _ = tx.send(SessionMsg::Started);

    let mut buffer = vec![0u8; CHUNK_BYTES];
    let mut samples = vec![0.0f32; CHUNK_FRAMES * 2];
    while !session_stop.load(Ordering::SeqCst) {
        let mut error: i32 = 0;
        let result = unsafe {
            (api.simple_read)(simple, buffer.as_mut_ptr() as *mut c_void, buffer.len(), &mut error)
        };
        if result < 0 {
            if !session_stop.load(Ordering::SeqCst) {
                fail(
                    &tx,
                    format!("read source '{dev_label}': {}", pa_error_message(error)),
                );
            }
            break;
        }
        if session_stop.load(Ordering::SeqCst) {
            break; // drop this fragment; a newer generation owns the ring
        }
        for (slot, bytes) in samples.iter_mut().zip(buffer.chunks_exact(4)) {
            let value = f32::from_ne_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
            *slot = if value.is_finite() { value } else { 0.0 };
        }
        ring.push(&samples);
        // Drift/backlog bound, mirroring the Windows capture:
        // the server resamples to 48 kHz but its clock and the
        // engine tick still drift, and a stall backlog must be
        // dropped oldest-first instead of sitting in the ring
        // as permanent standing latency.
        ring.trim_to_frames(CAPTURE_RING_TRIM_FRAMES.max(CHUNK_FRAMES * 2));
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
    let dump = run_tool(&pw_dump, &[], Duration::from_secs(3))?;
    if !dump.status_success {
        return Err(format!("pw-dump failed: {}", first_line(&dump.stderr)));
    }
    let parsed: serde_json::Value =
        serde_json::from_str(&dump.stdout).map_err(|e| format!("parse pw-dump output: {e}"))?;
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
        .args([
            "--raw",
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
                if !healthy {
                    healthy = true;
                    if state.mark_healthy() {
                        emit_capture_recovered(events, source_name);
                    }
                }
                let samples = bytes_to_stereo_f32(&mut carry, &bytes);
                if !samples.is_empty() {
                    ring.push(&samples);
                    // Drift/backlog bound (see pulse_reader).
                    ring.trim_to_frames(
                        CAPTURE_RING_TRIM_FRAMES.max(samples.len() / 2),
                    );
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
                    Err(e) => return Err(format!("pw-record wait: {e}")),
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                let status = child.wait().map(|s| s.to_string()).unwrap_or_default();
                if stop.load(Ordering::SeqCst) {
                    return Ok(());
                }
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
        if !media_class.starts_with("Stream/Output") {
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
    channels: u32,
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
            current = Some(PactlDevice { name: String::new(), description: String::new(), channels: 2 });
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
        if !media_class.starts_with("Stream/Output") {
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
/// capture by default/name still works via libpulse without pactl.
pub fn list_audio_json() -> serde_json::Value {
    let mut error: Option<String> = None;
    let mut capture = Vec::new();
    let mut render = Vec::new();
    let mut processes = Vec::new();

    match find_in_path("pactl") {
        Some(pactl) => {
            let run = |args: &[&str]| run_tool(&pactl, args, Duration::from_secs(3));
            let (default_sink, default_source) = match run(&["info"]) {
                Ok(out) if out.status_success => parse_pactl_defaults(&out.stdout),
                Ok(out) => {
                    error = Some(format!("pactl info failed: {}", first_line(&out.stderr)));
                    (None, None)
                }
                Err(e) => {
                    error = Some(e);
                    (None, None)
                }
            };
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
        None => {
            error = Some(
                "pactl not found in PATH; device enumeration unavailable \
                 (install pulseaudio-utils / pipewire-pulse tools). \
                 Default-device capture still works via libpulse."
                    .to_string(),
            );
            // Processes can still come from PipeWire directly.
            if let Some(pw_dump) = find_in_path("pw-dump") {
                if let Ok(out) = run_tool(&pw_dump, &[], Duration::from_secs(3)) {
                    if out.status_success {
                        if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&out.stdout) {
                            processes = processes_json(parse_pw_dump_processes(&parsed));
                        }
                    }
                }
            }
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
}
