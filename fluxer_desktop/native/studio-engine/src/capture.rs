// SPDX-License-Identifier: AGPL-3.0-or-later
//! Capture sources feeding 48 kHz stereo ring buffers.
//! Windows: WASAPI shared-mode capture (mic / interface loopback pair),
//! render-device loopback, and process loopback. Linux: PipeWire /
//! PulseAudio via libpulse-simple (mic source, sink monitor) plus
//! per-app PipeWire node capture (see capture_linux.rs). Other
//! platforms: stub reporting unsupported (macOS not shipping).

#[cfg(target_os = "linux")]
#[path = "capture_linux.rs"]
pub mod linux;

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

pub type EventSink = Arc<dyn Fn(serde_json::Value) + Send + Sync>;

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
    /// WASAPI process loopback. `exclude_tree=true` captures everything
    /// except the target tree (used to exclude Fluxer's own playback);
    /// `false` captures only the target tree incl. children (app audio).
    ProcessLoopback { target_process_id: u32, exclude_tree: bool },
}

pub struct CaptureHandle {
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl CaptureHandle {
    pub fn stop(mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

pub fn spawn_capture(
    kind: CaptureKind,
    ring: Arc<Ring>,
    events: EventSink,
    source_name: &'static str,
) -> CaptureHandle {
    let stop = Arc::new(AtomicBool::new(false));
    let stop_thread = stop.clone();
    let thread = std::thread::Builder::new()
        .name(format!("capture-{source_name}"))
        .spawn(move || {
            #[cfg(windows)]
            crate::capture_windows::run_capture(kind, ring, events, source_name, stop_thread);
            #[cfg(target_os = "linux")]
            linux::run_capture(kind, ring, events, source_name, stop_thread);
            #[cfg(not(any(windows, target_os = "linux")))]
            {
                let _ = (kind, ring);
                events(serde_json::json!({
                    "type": "error",
                    "message": format!("capture '{source_name}' unsupported on this platform"),
                }));
                while !stop_thread.load(Ordering::SeqCst) {
                    std::thread::sleep(std::time::Duration::from_millis(50));
                }
            }
        })
        .ok();
    CaptureHandle { stop, thread }
}
