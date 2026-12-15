// SPDX-License-Identifier: AGPL-3.0-or-later
//! Capture sources feeding 48 kHz stereo ring buffers.
//! Windows: WASAPI shared-mode capture (mic / interface loopback pair),
//! render-device loopback, and process loopback. Linux: PipeWire via
//! its PulseAudio layer / PulseAudio (capture_linux.rs). Other
//! platforms: stub reporting unsupported (macOS not shipping).

#[cfg(target_os = "linux")]
#[path = "capture_linux.rs"]
mod capture_linux;

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

pub type EventSink = Arc<dyn Fn(serde_json::Value) + Send + Sync>;

/// Latency budget (2026-12-14 redesign): every queue on the send
/// path has a bounded standing fill, trimmed oldest-first, so a
/// stall (plugin load, editor open, scheduler hiccup) can never
/// turn into permanently growing latency. Previously the capture
/// rings held up to 1 s and the drift controller (+-2000 ppm) needed
/// minutes to drain a stall backlog; the audio then stayed that far
/// behind for the rest of the call.
///
/// Drift-controller trough target: 240 frames = 5 ms at 48 kHz
/// (2026-12-15 latency pass). Observed pre-push, so mean standing
/// fill is ~7.5-10 ms with a 5-10 ms WASAPI packet and the 5 ms
/// engine block (was: 480 trough / ~15 ms mean).
#[cfg_attr(not(any(windows, target_os = "linux")), allow(dead_code))] // drift target
pub const CAPTURE_RING_TARGET_FRAMES: usize = 240;
/// Hard standing-fill cap after each push: 480 frames = 10 ms
/// (producer widens it to 2x packet for large-period devices, so a
/// 10 ms fallback packet is never cut in half).
pub const CAPTURE_RING_TRIM_FRAMES: usize = 480;
/// Ring allocation backstop: 100 ms. Trimming keeps real fill far
/// below this; capacity only bounds a pathological producer.
pub const CAPTURE_RING_CAPACITY_FRAMES: usize = 4_800;

/// Bounded stereo ring; overrun drops oldest (never blocks producer).
pub struct Ring {
    inner: Mutex<VecDeque<f32>>,
    capacity_samples: usize,
}

impl Ring {
    pub fn new(capacity_frames: usize) -> Self {
        Self { inner: Mutex::new(VecDeque::with_capacity(capacity_frames * 2)), capacity_samples: capacity_frames * 2 }
    }

    pub fn push(&self, interleaved_stereo: &[f32]) {
        // Whole frames only, and drop whole frames on overrun:
        // dropping a single sample swaps L/R permanently.
        let usable = interleaved_stereo.len() - (interleaved_stereo.len() % 2);
        if let Ok(mut guard) = self.inner.lock() {
            guard.extend(interleaved_stereo[..usable].iter().copied());
            while guard.len() > self.capacity_samples {
                guard.pop_front();
                guard.pop_front();
            }
        }
    }

    /// Pull exactly `frames` stereo frames, zero-filling underrun.
    pub fn pull(&self, out: &mut [f32]) {
        out.fill(0.0);
        if let Ok(mut guard) = self.inner.lock() {
            let take = guard.len().min(out.len());
            // Keep frame alignment.
            let take = take - (take % 2);
            for slot in out.iter_mut().take(take) {
                *slot = guard.pop_front().unwrap_or(0.0);
            }
        }
    }

    /// Current fill in stereo frames (drift-correction feedback).
    pub fn fill_frames(&self) -> usize {
        self.inner.lock().map(|guard| guard.len() / 2).unwrap_or(0)
    }

    /// Drop oldest whole frames until at most `max_frames` remain.
    /// Bounds standing latency after a stall: the newest audio is
    /// kept, the backlog is discarded instead of played out late.
    pub fn trim_to_frames(&self, max_frames: usize) {
        if let Ok(mut guard) = self.inner.lock() {
            while guard.len() > max_frames * 2 {
                guard.pop_front();
                guard.pop_front();
            }
        }
    }

    pub fn clear(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.clear();
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum CaptureKind {
    /// Default or specific capture endpoint (mic, IF loopback pair).
    Endpoint { device_id: Option<String>, channel_pair_start: usize },
    /// Loopback of a render (output) endpoint taken as input.
    /// `device_id=None` is the default output device.
    RenderLoopback { device_id: Option<String> },
    /// WASAPI process loopback: only the target tree incl.
    /// children (app audio). Fluxer's own tree is rejected as a
    /// target in config validation, never captured.
    ProcessLoopback { target_process_id: u32 },
}

pub struct CaptureHandle {
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl CaptureHandle {
    /// False when the capture thread could not even spawn:
    /// capture is not established (the spawn failure was
    /// already reported as an error event with this source).
    pub fn started(&self) -> bool {
        self.thread.is_some()
    }
    pub fn stop(mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

/// `source_name` is the identity every capture event carries
/// in its `source` field: "voice-mic" for the fixed track
/// (Electron routes fixed-input errors by it), the mixer
/// source id for the additional input, "audio-share" for the
/// designated direct share. A generic label here would make
/// capture errors unattributable in the UI.
pub fn spawn_capture(
    kind: CaptureKind,
    ring: Arc<Ring>,
    events: EventSink,
    source_name: String,
) -> CaptureHandle {
    let stop = Arc::new(AtomicBool::new(false));
    let stop_thread = stop.clone();
    let spawn_events = events.clone();
    let spawn_source = source_name.clone();
    let thread = std::thread::Builder::new()
        .name(format!("capture-{source_name}"))
        .spawn(move || {
            #[cfg(windows)]
            crate::capture_windows::run_capture(kind, ring, events, &source_name, stop_thread);
            #[cfg(target_os = "linux")]
            capture_linux::run_capture(kind, ring, events, &source_name, stop_thread);
            #[cfg(not(any(windows, target_os = "linux")))]
            {
                let _ = (kind, ring);
                events(serde_json::json!({
                    "type": "error",
                    "source": source_name,
                    "message": format!("capture '{source_name}' unsupported on this platform"),
                }));
                while !stop_thread.load(Ordering::SeqCst) {
                    std::thread::sleep(std::time::Duration::from_millis(50));
                }
            }
        })
        .map_err(|error| {
            spawn_events(serde_json::json!({
                "type": "error",
                "source": spawn_source,
                "message": format!(
                    "capture '{spawn_source}' could not start (thread spawn failed: {error}); no audio is captured from this source"
                ),
            }));
        })
        .ok();
    CaptureHandle { stop, thread }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trim_bounds_standing_latency_keeping_newest() {
        let ring = Ring::new(CAPTURE_RING_CAPACITY_FRAMES);
        // 100 ms of stereo frames, frame i = [i, -i].
        let mut samples = Vec::new();
        for i in 0..4_800 {
            samples.push(i as f32);
            samples.push(-(i as f32));
        }
        ring.push(&samples);
        ring.trim_to_frames(CAPTURE_RING_TRIM_FRAMES);
        assert_eq!(ring.fill_frames(), CAPTURE_RING_TRIM_FRAMES);
        let mut out = vec![0.0f32; 4];
        ring.pull(&mut out);
        // Oldest kept frame is 4800-480, L/R alignment preserved.
        assert_eq!(out, vec![4320.0, -4320.0, 4321.0, -4321.0]);
    }

    #[test]
    fn trim_is_noop_below_cap() {
        let ring = Ring::new(CAPTURE_RING_CAPACITY_FRAMES);
        ring.push(&[1.0, -1.0, 2.0, -2.0]);
        ring.trim_to_frames(CAPTURE_RING_TRIM_FRAMES);
        assert_eq!(ring.fill_frames(), 2);
    }
}


#[cfg(target_os = "linux")]
pub fn list_audio_json() -> serde_json::Value {
    capture_linux::list_audio_json()
}

/// Live Linux process table from /proc, for process-loopback
/// target validation (own-tree / ancestor / PID-reuse).
#[cfg(target_os = "linux")]
pub fn list_processes() -> Vec<crate::config::ProcessInfo> {
    capture_linux::list_processes()
}
