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
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Mutex};

pub type EventSink = Arc<dyn Fn(serde_json::Value) + Send + Sync>;

/// Capture generation stamp: every spawned capture gets a
/// fresh monotonic generation; its events carry it, and
/// events arriving after stop was requested (old generation)
/// are discarded AND counted, never silently dropped or
/// landed on the replacement sharing the source name.
static CAPTURE_GENERATION: AtomicU64 = AtomicU64::new(0);
static DISCARDED_CAPTURE_EVENTS: AtomicU64 = AtomicU64::new(0);

pub fn discarded_capture_events() -> u64 {
    DISCARDED_CAPTURE_EVENTS.load(Ordering::SeqCst)
}

/// WASAPI open stages for the designated audio-share capture,
/// in the order the Windows capture thread actually walks
/// them (capture_windows::open_client / capture_once). This
/// is the layer BELOW share spawn: spawn counts kind
/// resolution + thread start/finish in the engine loop, but
/// a started thread that then fails to open the WASAPI
/// stream retries inside the thread, so those failures were
/// outside every spawn counter while direct-live still
/// claimed the share. Open failures are therefore counted
/// separately by stage (never folded into spawn failures:
/// one spawn can retry many opens, and attempts-failures
/// must stay the successful-spawn count). Stage counts sum
/// to the open-failure total by construction (the total is
/// derived as their sum, never counted independently).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum ShareWasapiOpenStage {
    /// Process-loopback target identity snapshot/revalidation.
    TargetIdentity = 0,
    /// Enumerator creation + endpoint resolve (GetDevice /
    /// GetDefaultAudioEndpoint).
    DeviceResolve = 1,
    /// IAudioClient activation (device Activate /
    /// ActivateAudioInterfaceAsync for process loopback).
    ClientActivate = 2,
    /// GetMixFormat + format parse (endpoint/render kinds).
    MixFormat = 3,
    /// IAudioClient::Initialize (classic shared stream; a
    /// failed low-latency attempt falls back and is not a
    /// failure).
    StreamInitialize = 4,
    /// GetService(IAudioCaptureClient).
    CaptureService = 5,
    /// IAudioClient::Start.
    StreamStart = 6,
}

impl ShareWasapiOpenStage {
    pub const ALL: [Self; 7] = [
        Self::TargetIdentity,
        Self::DeviceResolve,
        Self::ClientActivate,
        Self::MixFormat,
        Self::StreamInitialize,
        Self::CaptureService,
        Self::StreamStart,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::TargetIdentity => "target-identity",
            Self::DeviceResolve => "device-resolve",
            Self::ClientActivate => "client-activate",
            Self::MixFormat => "mix-format",
            Self::StreamInitialize => "stream-initialize",
            Self::CaptureService => "capture-service",
            Self::StreamStart => "stream-start",
        }
    }

    fn from_u8(value: u8) -> Option<Self> {
        Self::ALL.iter().copied().find(|stage| *stage as u8 == value)
    }
}

/// Cumulative (engine-process) share WASAPI open failures.
/// Static like DISCARDED_CAPTURE_EVENTS: the capture thread
/// records, the engine loop snapshots into the suppression /
/// diagnostics reports; main folds across engine generations.
/// Only the label-shaped stage + HRESULT are kept, never the
/// free-text error (device/process names ride in that), so
/// the debug copy stays readable without personal info.
static SHARE_WASAPI_OPEN_FAILURES: [AtomicU64; 7] = [
    AtomicU64::new(0),
    AtomicU64::new(0),
    AtomicU64::new(0),
    AtomicU64::new(0),
    AtomicU64::new(0),
    AtomicU64::new(0),
    AtomicU64::new(0),
];
static SHARE_WASAPI_OPEN_LAST_STAGE: AtomicU8 = AtomicU8::new(u8::MAX);
static SHARE_WASAPI_OPEN_LAST_CODE: std::sync::atomic::AtomicI32 =
    std::sync::atomic::AtomicI32::new(0);
static SHARE_WASAPI_OPEN_LAST_CODE_PRESENT: AtomicBool = AtomicBool::new(false);

#[cfg_attr(not(windows), allow(dead_code))]
pub fn record_share_wasapi_open_failure(stage: ShareWasapiOpenStage, error_code: Option<i32>) {
    SHARE_WASAPI_OPEN_FAILURES[stage as usize].fetch_add(1, Ordering::SeqCst);
    SHARE_WASAPI_OPEN_LAST_STAGE.store(stage as u8, Ordering::SeqCst);
    SHARE_WASAPI_OPEN_LAST_CODE_PRESENT.store(error_code.is_some(), Ordering::SeqCst);
    if let Some(code) = error_code {
        SHARE_WASAPI_OPEN_LAST_CODE.store(code, Ordering::SeqCst);
    }
}

/// One snapshot of the open-failure counters: per-stage
/// counts in ShareWasapiOpenStage::ALL order, their sum, and
/// the last stage / HRESULT (empty stage + no code before
/// the first failure; target-identity refusals carry no
/// HRESULT).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ShareWasapiOpenFailureStats {
    pub failures: u64,
    pub by_stage: [u64; 7],
    pub last_stage: &'static str,
    pub last_error_code: Option<i32>,
}

/// Identity-refusal breakdown (counting only): refusal kind
/// x HRESULT. Kinds are the TargetRefusal codes; HRESULT is
/// present only when the refusal came from a Windows call.
/// Label-shaped only, never free text / process names.
pub const IDENTITY_REFUSAL_KINDS: [&str; 8] = [
    "target-not-selected",
    "target-exited",
    "target-pid-reused",
    "target-own-tree",
    "target-identity-unverified",
    "target-name-mismatch",
    "target-name-missing",
    "other",
];
static IDENTITY_REFUSALS: [AtomicU64; 8] = [
    AtomicU64::new(0), AtomicU64::new(0), AtomicU64::new(0), AtomicU64::new(0),
    AtomicU64::new(0), AtomicU64::new(0), AtomicU64::new(0), AtomicU64::new(0),
];
static IDENTITY_REFUSAL_LAST_KIND: AtomicU8 = AtomicU8::new(u8::MAX);
static IDENTITY_REFUSAL_LAST_CODE: std::sync::atomic::AtomicI32 =
    std::sync::atomic::AtomicI32::new(0);
static IDENTITY_REFUSAL_LAST_CODE_PRESENT: AtomicBool = AtomicBool::new(false);

#[cfg_attr(not(windows), allow(dead_code))]
pub fn record_identity_refusal(code: &str, error_code: Option<i32>) {
    let index = IDENTITY_REFUSAL_KINDS
        .iter()
        .position(|kind| *kind == code)
        .unwrap_or(7);
    IDENTITY_REFUSALS[index].fetch_add(1, Ordering::SeqCst);
    IDENTITY_REFUSAL_LAST_KIND.store(index as u8, Ordering::SeqCst);
    IDENTITY_REFUSAL_LAST_CODE_PRESENT.store(error_code.is_some(), Ordering::SeqCst);
    if let Some(code) = error_code {
        IDENTITY_REFUSAL_LAST_CODE.store(code, Ordering::SeqCst);
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct IdentityRefusalStats {
    pub total: u64,
    pub by_kind: [u64; 8],
    pub last_kind: &'static str,
    pub last_error_code: Option<i32>,
}

pub fn identity_refusal_stats() -> IdentityRefusalStats {
    let mut by_kind = [0u64; 8];
    for (slot, counter) in by_kind.iter_mut().zip(IDENTITY_REFUSALS.iter()) {
        *slot = counter.load(Ordering::SeqCst);
    }
    let last = IDENTITY_REFUSAL_LAST_KIND.load(Ordering::SeqCst);
    IdentityRefusalStats {
        total: by_kind.iter().sum(),
        by_kind,
        last_kind: if (last as usize) < 8 { IDENTITY_REFUSAL_KINDS[last as usize] } else { "" },
        last_error_code: IDENTITY_REFUSAL_LAST_CODE_PRESENT
            .load(Ordering::SeqCst)
            .then(|| IDENTITY_REFUSAL_LAST_CODE.load(Ordering::SeqCst)),
    }
}

/// Identity-probe sub-stage breakdown (counting only): which
/// OS call inside the process-identity probe refused, so an
/// "unverified" refusal is uniquely named by the next debug
/// copy instead of inferred (2026-12-18: WaitForSingleObject
/// on a handle opened without SYNCHRONIZE failed for every
/// target, and the kind+HRESULT alone could not name it).
/// Label-shaped only: never pids, exe names or paths. "ok"
/// counts probes that proved a live/exited identity;
/// "sync-fallback" counts handles opened without SYNCHRONIZE
/// (exit judged by exit code). Last stage is the last FAILURE
/// stage, so a later ok probe cannot erase it.
pub const IDENTITY_PROBE_STAGES: [&str; 11] = [
    "ok",
    "sync-fallback",
    "open-process",
    "wait",
    "exit-code",
    "process-times",
    "creation-missing",
    "image-query",
    "image-missing",
    "own-pid-missing",
    "no-snapshot",
];
static IDENTITY_PROBE_COUNTS: [AtomicU64; 11] = [
    AtomicU64::new(0), AtomicU64::new(0), AtomicU64::new(0), AtomicU64::new(0),
    AtomicU64::new(0), AtomicU64::new(0), AtomicU64::new(0), AtomicU64::new(0),
    AtomicU64::new(0), AtomicU64::new(0), AtomicU64::new(0),
];
static IDENTITY_PROBE_LAST_FAILURE: AtomicU8 = AtomicU8::new(u8::MAX);

pub fn record_identity_probe(stage: &str) {
    let Some(index) = IDENTITY_PROBE_STAGES.iter().position(|s| *s == stage) else {
        return;
    };
    IDENTITY_PROBE_COUNTS[index].fetch_add(1, Ordering::SeqCst);
    if index >= 2 {
        IDENTITY_PROBE_LAST_FAILURE.store(index as u8, Ordering::SeqCst);
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct IdentityProbeStats {
    pub by_stage: [u64; 11],
    pub last_failure_stage: &'static str,
}

pub fn identity_probe_stats() -> IdentityProbeStats {
    let mut by_stage = [0u64; 11];
    for (slot, counter) in by_stage.iter_mut().zip(IDENTITY_PROBE_COUNTS.iter()) {
        *slot = counter.load(Ordering::SeqCst);
    }
    let last = IDENTITY_PROBE_LAST_FAILURE.load(Ordering::SeqCst);
    IdentityProbeStats {
        by_stage,
        last_failure_stage: if (last as usize) < 11 { IDENTITY_PROBE_STAGES[last as usize] } else { "" },
    }
}

pub fn share_wasapi_open_failure_stats() -> ShareWasapiOpenFailureStats {
    let mut by_stage = [0u64; 7];
    for (slot, counter) in by_stage.iter_mut().zip(SHARE_WASAPI_OPEN_FAILURES.iter()) {
        *slot = counter.load(Ordering::SeqCst);
    }
    ShareWasapiOpenFailureStats {
        failures: by_stage.iter().sum(),
        by_stage,
        last_stage: ShareWasapiOpenStage::from_u8(
            SHARE_WASAPI_OPEN_LAST_STAGE.load(Ordering::SeqCst),
        )
        .map(|stage| stage.as_str())
        .unwrap_or(""),
        last_error_code: SHARE_WASAPI_OPEN_LAST_CODE_PRESENT
            .load(Ordering::SeqCst)
            .then(|| SHARE_WASAPI_OPEN_LAST_CODE.load(Ordering::SeqCst)),
    }
}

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
    /// Proof counter: stereo frames the capture producer has
    /// actually delivered. A silent-but-healthy endpoint keeps
    /// advancing this (zero samples are still frames); a stalled
    /// capture (device hung / thread wedged / no packets) does
    /// not. `clear` never resets it: consumers baseline against
    /// the value at capture (re)build, so the counter stays
    /// monotonic for the ring's lifetime.
    frames_pushed: AtomicU64,
    /// Capture-thread activity proof (see CaptureActivity):
    /// the stall tracker must tell a named error/retry (device
    /// invalidated, exclusive-mode contention, service down --
    /// already reported with its classified guidance, backoff
    /// capped at 5 s) from a silent wedge. Without it the
    /// 1.5 s frame-absence deadline faults during every
    /// legitimate Windows re-open/backoff and overwrites the
    /// classified error with a generic stall message.
    activity: AtomicU8,
    /// Why the capture went Terminal (see TerminalCause),
    /// stored before the activity flips so the engine loop
    /// never reads Terminal without its cause. Without this
    /// the loop could not tell a zombie (reap + respawn) from
    /// an identity refusal (park until reselect), so mic /
    /// additional-input zombies parked in no-input/no-send.
    terminal_cause: AtomicU8,
}

impl Ring {
    pub fn new(capacity_frames: usize) -> Self {
        Self { inner: Mutex::new(VecDeque::with_capacity(capacity_frames * 2)), capacity_samples: capacity_frames * 2, frames_pushed: AtomicU64::new(0), activity: AtomicU8::new(CaptureActivity::Opening as u8), terminal_cause: AtomicU8::new(TerminalCause::None as u8) }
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
            // Count only frames that actually entered the ring:
            // counting before the lock let a poisoned ring (no
            // audio retained, pull zero-fills forever) keep
            // advancing the proof counter, so the stall tracker
            // never faulted the silent capture.
            if usable > 0 {
                self.frames_pushed
                    .fetch_add((usable / 2) as u64, Ordering::Relaxed);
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

    /// Stereo frames delivered by the producer so far (proof
    /// counter; see the field note). Zero-sample frames count:
    /// silence is a signal state, frame absence is a fault.
    pub fn frames_pushed(&self) -> u64 {
        self.frames_pushed.load(Ordering::Relaxed)
    }

    /// Capture thread reports its phase (opening an attempt /
    /// delivering packets / named error + retry backoff).
    pub fn set_activity(&self, activity: CaptureActivity) {
        self.activity.store(activity as u8, Ordering::Relaxed);
    }

    pub fn activity(&self) -> CaptureActivity {
        CaptureActivity::from_u8(self.activity.load(Ordering::Relaxed))
    }

    /// Go Terminal with a named cause: cause first, then the
    /// activity flip, so a reader that sees Terminal also
    /// sees why (SeqCst pair with terminal_cause()).
    pub fn set_terminal(&self, cause: TerminalCause) {
        self.terminal_cause.store(cause as u8, Ordering::SeqCst);
        self.activity
            .store(CaptureActivity::Terminal as u8, Ordering::SeqCst);
    }

    pub fn terminal_cause(&self) -> TerminalCause {
        TerminalCause::from_u8(self.terminal_cause.load(Ordering::SeqCst))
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

/// Phase of one capture thread, reported through its ring.
///
/// - `Opening`: an attempt is being opened (endpoint activate /
///   stream open) or is open but has not delivered yet. No
///   error has been named, so the stall start grace applies:
///   an open that hangs must fault by deadline.
/// - `Running`: packets are being delivered (silent samples
///   included). Frame absence past the stall deadline faults.
/// - `Retrying`: the attempt failed with a named, classified
///   error (already emitted) and the thread is in capped
///   backoff before re-opening -- the normal Windows path for
///   device invalidation (DAW rate change), exclusive-mode
///   contention and endpoint removal. Frame absence here is
///   expected and already named; the stall tracker freezes
///   its deadline instead of faulting over the classified
///   error. The next attempt reports `Opening`, so an open
///   that then wedges without packets faults on the grace.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum CaptureActivity {
    Opening = 0,
    Running = 1,
    Retrying = 2,
    /// Stream opened/started, no packet yet. Established
    /// (with a live thread) even before the first packet: a
    /// process-loopback source may legitimately deliver no
    /// packets while silent.
    Opened = 3,
    /// Terminal refusal (identity/exit/own-tree): the thread
    /// ends; never established, never live. Parking here
    /// (wait-for-stop) read as a live capture and held
    /// suppression/direct-live over a dead capture.
    Terminal = 4,
}

impl CaptureActivity {
    /// Capture actually established: stream opened or
    /// delivering. Opening/Retrying/Terminal are not.
    pub fn established(self) -> bool {
        matches!(self, CaptureActivity::Opened | CaptureActivity::Running)
    }
    pub fn as_str(self) -> &'static str {
        match self {
            CaptureActivity::Opening => "opening",
            CaptureActivity::Running => "running",
            CaptureActivity::Retrying => "retrying",
            CaptureActivity::Opened => "opened",
            CaptureActivity::Terminal => "terminal",
        }
    }
}

impl CaptureActivity {
    fn from_u8(value: u8) -> Self {
        match value {
            1 => CaptureActivity::Running,
            2 => CaptureActivity::Retrying,
            3 => CaptureActivity::Opened,
            4 => CaptureActivity::Terminal,
            _ => CaptureActivity::Opening,
        }
    }
}

/// Why a capture generation ended Terminal. The engine loop
/// respawns only Zombie (and spawn-failed) mic / additional
/// captures: the device/selection is unchanged and a fresh
/// generation can capture again. Refusal (identity / target
/// exited / own-tree) must NOT respawn under the same
/// selection -- retrying could only capture the wrong app;
/// it parks named until the user reselects, exactly like the
/// share path's identity discipline. None is a clean stop.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum TerminalCause {
    None = 0,
    Zombie = 1,
    Refusal = 2,
}

impl TerminalCause {
    fn from_u8(value: u8) -> Self {
        match value {
            1 => TerminalCause::Zombie,
            2 => TerminalCause::Refusal,
            _ => TerminalCause::None,
        }
    }
}

/// Grace after a capture (re)build / need transition before
/// "no frames at all" is a fault: endpoint open + first packet
/// legitimately takes a while on some drivers.
pub const CAPTURE_STALL_START_GRACE_MS: u64 = 2_500;
/// After frames have flowed, this long without a single new
/// frame is a stalled capture (not silence: a healthy silent
/// endpoint keeps delivering zero-sample frames).
pub const CAPTURE_STALL_MS: u64 = 1_500;
/// Capture re-open backoff floor / cap inside one capture
/// thread: 250 ms doubling to 5 s, the same schedule as the
/// engine loop's respawn / share-spawn backoff
/// (RESPAWN_BACKOFF_* in main). A healthy run clears the
/// backoff only once sustained for the cap: instant
/// establishment used to clear it on Linux, so an
/// open -> healthy -> fail flap re-opened at the 250 ms
/// floor forever and the backoff never grew.
pub const CAPTURE_REOPEN_BACKOFF_FLOOR_MS: u64 = 250;
pub const CAPTURE_REOPEN_BACKOFF_CAP_MS: u64 = 5_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CaptureStallTransition {
    None,
    /// Deadline passed with no frame advance: explicit fault.
    Stalled { frames: u64, age_ms: u64 },
    /// Frames advanced again after a stall.
    Recovered { frames: u64 },
}

/// Frame-arrival proof tracker for one capture. The engine
/// observes the ring's `frames_pushed` counter every tick;
/// the tracker owns the deadlines and the stalled latch so a
/// frame stall becomes a named fault within a bounded time
/// instead of zero-filled silence that looks like a quiet room.
#[derive(Default)]
pub struct CaptureStallTracker {
    started_ms: Option<u64>,
    last_frames: u64,
    last_advance_ms: Option<u64>,
    stalled: bool,
}

impl CaptureStallTracker {
    pub fn new() -> Self {
        Self::default()
    }

    /// Capture rebuilt (device change) or released: the next
    /// active observation starts a fresh grace window against
    /// a fresh counter baseline.
    pub fn reset(&mut self) {
        *self = Self::default();
    }

    /// Capture rebuilt under a live fault (device change):
    /// fresh grace/baseline, but the stalled latch is kept
    /// until frames actually advance -- recovery is proven by
    /// a frame, never claimed by the rebuild itself.
    pub fn rearm(&mut self, now_ms: u64, frames: u64) {
        self.started_ms = Some(now_ms);
        self.last_frames = frames;
        self.last_advance_ms = None;
    }

    pub fn stalled(&self) -> bool {
        self.stalled
    }

    /// Age of the last frame advance (or of the grace window
    /// when no frame has arrived yet); None while inactive.
    pub fn age_ms(&self, now_ms: u64) -> Option<u64> {
        let base = self.last_advance_ms.or(self.started_ms)?;
        Some(now_ms.saturating_sub(base))
    }

    pub fn observe(
        &mut self,
        now_ms: u64,
        frames: u64,
        active: bool,
        activity: CaptureActivity,
    ) -> CaptureStallTransition {
        if !active {
            self.reset();
            return CaptureStallTransition::None;
        }
        if activity == CaptureActivity::Retrying {
            // Named error + capped backoff: frame absence is
            // expected and already reported with its classified
            // guidance, so freeze the deadline (fresh grace
            // baseline each tick: the next Opening attempt gets
            // the full start grace) instead of faulting over
            // it. An already-latched stall stays latched until
            // frames actually advance -- entering retry does
            // not claim recovery.
            self.started_ms = Some(now_ms);
            self.last_frames = frames;
            self.last_advance_ms = None;
            return CaptureStallTransition::None;
        }
        if self.started_ms.is_none() {
            self.started_ms = Some(now_ms);
            self.last_frames = frames;
            self.last_advance_ms = None;
            return CaptureStallTransition::None;
        }
        if frames != self.last_frames {
            self.last_frames = frames;
            self.last_advance_ms = Some(now_ms);
            if self.stalled {
                self.stalled = false;
                return CaptureStallTransition::Recovered { frames };
            }
            return CaptureStallTransition::None;
        }
        if !self.stalled {
            let deadline = match self.last_advance_ms {
                Some(last) => last + CAPTURE_STALL_MS,
                None => self.started_ms.unwrap_or(now_ms) + CAPTURE_STALL_START_GRACE_MS,
            };
            if now_ms >= deadline {
                self.stalled = true;
                return CaptureStallTransition::Stalled {
                    frames,
                    age_ms: self.age_ms(now_ms).unwrap_or(0),
                };
            }
        }
        CaptureStallTransition::None
    }
}

/// Decides when a capture announces `capture-recovered`.
///
/// The announcement must fire on the first healthy packet of
/// EVERY capture instance, not only when this same thread
/// previously reported an error: after a device change the
/// captures are rebuilt, so the new thread has no error
/// history, yet main may still hold the previous device's
/// fixed-input error (explicit Master no-send). Without the
/// announcement that stale error — and the no-send — would
/// stick forever despite the new capture delivering audio.
/// Main reconciles by clearing its stored error for the
/// source; a redundant announcement with no stored error is
/// a no-op there. An error re-arms the announcer so the next
/// healthy packet after a failure announces again.
#[derive(Default)]
#[cfg_attr(not(any(windows, target_os = "linux")), allow(dead_code))]
pub struct CaptureHealthAnnouncer {
    announced: bool,
}

impl CaptureHealthAnnouncer {
    pub fn new() -> Self {
        Self::default()
    }

    /// True exactly once per healthy run: the caller emits
    /// `capture-recovered` for its source.
    pub fn on_healthy(&mut self) -> bool {
        if self.announced {
            return false;
        }
        self.announced = true;
        true
    }

    /// A capture failure ends the healthy run; the next
    /// success must announce recovery again.
    pub fn on_error(&mut self) {
        self.announced = false;
    }
}

/// Emit the recovery event main reconciles against its
/// stored per-source capture error.
#[cfg_attr(not(any(windows, target_os = "linux")), allow(dead_code))]
pub fn emit_capture_recovered(events: &EventSink, source_name: &str) {
    events(serde_json::json!({
        "type": "capture-recovered",
        "source": source_name,
    }));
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
    /// `expected_process_name` / `expected_creation_time` are
    /// the identity material upstream validation proved just
    /// before this generation was resolved (saved exe name +
    /// the validated process row's creation/start time when
    /// the platform table carries it). The capture thread's
    /// identity snapshot must match them: without them a
    /// target that exits and whose pid is reused between
    /// validation and the snapshot would be adopted as the
    /// legitimate identity and captured. A missing expected
    /// name is itself a terminal refusal at snapshot time,
    /// never a capture by bare pid. Endpoint / render-loopback
    /// kinds carry no process identity and are unaffected.
    ProcessLoopback {
        target_process_id: u32,
        expected_process_name: Option<String>,
        expected_creation_time: Option<u64>,
    },
}

/// Snapshot-time expected-identity check shared by the
/// Windows and Linux capture threads (pure, so the
/// replacement detection is fixed by tests on either
/// platform). `actual_names` is every name the live process
/// is known by (Windows image basename; Linux comm + exe /
/// argv[0] aliases -- the same set upstream validation
/// matched against), `actual_creation_time` its creation /
/// start time in the platform's opaque units.
/// Returns the named terminal refusal (stage, message) for a
/// missing expected name, a name mismatch (the pid was
/// reused by a differently-named process after validation),
/// or a creation-time mismatch (reused by a same-named
/// process); None only when the snapshot is the validated
/// process. Stages are the existing identity-refusal kinds,
/// so counting / park discipline is unchanged.
#[cfg_attr(not(any(windows, target_os = "linux")), allow(dead_code))]
pub fn expected_identity_refusal(
    pid: u32,
    expected_name: Option<&str>,
    expected_creation_time: Option<u64>,
    actual_names: &[&str],
    actual_creation_time: u64,
) -> Option<(&'static str, String)> {
    // Names are process-/profile-controlled; keep control
    // characters out of error events.
    let clean = |name: &str| -> String {
        name.chars().filter(|c| !c.is_control()).collect()
    };
    let actual = actual_names.first().copied().unwrap_or_default();
    let Some(expected) = expected_name.map(str::trim).filter(|name| !name.is_empty()) else {
        return Some((
            "target-name-missing",
            format!(
                "app-output target pid {pid} ('{}') has no saved process name to \
                 verify against, so pid reuse cannot be ruled out; refusing to \
                 capture by pid alone — reselect the app output",
                clean(actual)
            ),
        ));
    };
    if !actual_names
        .iter()
        .any(|name| name.eq_ignore_ascii_case(expected))
    {
        return Some((
            "target-name-mismatch",
            format!(
                "app-output target pid {pid} is now '{}', not the selected '{}' \
                 (the selected app exited and its pid was reused before capture \
                 started); refusing to capture the wrong app — reselect the \
                 app output",
                clean(actual),
                clean(expected)
            ),
        ));
    }
    if let Some(expected_creation) = expected_creation_time {
        if actual_creation_time != expected_creation {
            return Some((
                "target-pid-reused",
                format!(
                    "app-output target pid {pid} was reused by a different process \
                     ('{}') after the selected '{}' exited (creation time \
                     changed before capture started); refusing to capture the \
                     wrong app — reselect the app output",
                    clean(actual),
                    clean(expected)
                ),
            ));
        }
    }
    None
}

impl CaptureKind {
    /// Whether frame absence past the stall deadline is a named
    /// capture fault for this kind.
    ///
    /// An endpoint (mic / interface loopback pair) delivers
    /// frames continuously, silent samples included, on both
    /// WASAPI and Pulse/PipeWire: no frames means the device or
    /// capture thread stalled, which is distinct from a quiet
    /// room and must fault by deadline (fixed track, and the
    /// additional input when it is an endpoint).
    ///
    /// A render loopback (Linux sink monitor / WASAPI output
    /// loopback) and a process loopback (app output) may
    /// legitimately deliver no packets at all while nothing
    /// plays: that is empty-but-valid silence, not a stall.
    /// Faulting it would badge every idle output/app selection.
    /// Those paths are covered instead by the capture thread's
    /// own error/retry events (stream open/read failure,
    /// pw-record exit) and by the send-live silence warning,
    /// which names the silence without claiming a stall.
    pub fn frame_absence_is_fault(&self) -> bool {
        matches!(self, CaptureKind::Endpoint { .. })
    }
}

pub struct CaptureHandle {
    stop: Arc<AtomicBool>,
    /// The capture thread actually spawned. A spawn-failed
    /// handle (thread None) is finished by definition, but
    /// reaping it proves no stop: counting it in the reaped
    /// (join-evidence) counter fabricated stop proof for a
    /// capture that never ran.
    was_started: bool,
    /// Serializes event emission against request_stop: the
    /// retiring sink checks `stop` and emits under this gate,
    /// and request_stop sets `stop` under it, so an event
    /// checked before the stop request cannot land after the
    /// replacement capture's first event (the check-then-emit
    /// race let a retiring generation's error/recovered
    /// overtake its successor on the shared source name).
    event_gate: Arc<Mutex<()>>,
    thread: Option<std::thread::JoinHandle<()>>,
}

/// Lock the event gate without panicking on poison: a capture
/// thread that panicked while emitting poisoned the gate, and
/// request_stop's unwrap then panicked the audio loop itself,
/// killing Master PCM and every stop report behind it. The
/// gate guards only check+emit ordering, so recovering the
/// inner value is safe.
fn lock_event_gate(gate: &Mutex<()>) -> std::sync::MutexGuard<'_, ()> {
    gate.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl CaptureHandle {
    /// False when the capture thread could not even spawn, and
    /// false once it has finished (panic / unsupported platform /
    /// fatal exit): a stored JoinHandle alone is not a live
    /// capture. Reporting a dead thread as established made
    /// audioShareCaptureLive / direct-live claim a share that
    /// was only pulling silence from an orphaned ring.
    pub fn started(&self) -> bool {
        self.thread
            .as_ref()
            .is_some_and(|thread| !thread.is_finished())
    }

    /// Established = thread alive AND stream opened/running.
    /// A parked terminal refusal, an opening attempt and a
    /// retry backoff are all not established, however long
    /// the handle is stored.
    pub fn established(&self, ring: &Ring) -> bool {
        self.started() && ring.activity().established()
    }

    /// True when no capture thread is running any more (never
    /// spawned, or finished). Joining then cannot block.
    /// The capture thread actually spawned (join evidence
    /// in reap counts only these).
    pub fn was_started(&self) -> bool {
        self.was_started
    }

    /// Finished and respawn-eligible: a terminal zombie (the
    /// inner machinery died/wedged under an established
    /// session, or the thread panicked) or a thread that
    /// never spawned. An identity refusal is finished too
    /// but must stay parked until reselect, and a clean stop
    /// was requested by the engine itself.
    pub fn finished_respawnable(&self, ring: &Ring) -> bool {
        self.is_finished()
            && (!self.was_started || ring.terminal_cause() == TerminalCause::Zombie)
    }

    pub fn is_finished(&self) -> bool {
        self.thread
            .as_ref()
            .is_none_or(|thread| thread.is_finished())
    }

    /// Ask the capture thread to stop WITHOUT joining it. The
    /// audio loop must never block on a wedged capture thread
    /// (WASAPI / pactl hang): that froze Master PCM and every
    /// suppression report behind an unbounded join, so the stop
    /// was neither proven nor reported. Callers retire the
    /// handle and count the stop only when is_finished() (the
    /// join in reap) proves the thread actually ended.
    pub fn request_stop(&self) {
        // Under the event gate: once this returns, no event
        // from this generation can still be in flight to the
        // sink, so the replacement capture owns the source
        // name from here on.
        let _gate = lock_event_gate(&self.event_gate);
        self.stop.store(true, Ordering::SeqCst);
    }

    /// Join a finished thread (never blocks: callers check
    /// is_finished first, or accept the block at shutdown).
    pub fn reap(mut self) {
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }

    /// Test handle for a capture thread that never spawned.
    #[cfg(test)]
    pub fn for_test_not_started() -> Self {
        Self {
            stop: Arc::new(AtomicBool::new(false)),
            was_started: false,
            event_gate: Arc::new(Mutex::new(())),
            thread: None,
        }
    }

    /// Test handle: thread runs until the returned flag is
    /// set (or exits at once when `finished`).
    #[cfg(test)]
    pub fn for_test(finished: bool) -> (Self, Arc<AtomicBool>) {
        let release = Arc::new(AtomicBool::new(finished));
        let release_thread = release.clone();
        let thread = std::thread::spawn(move || {
            while !release_thread.load(Ordering::SeqCst) {
                std::thread::sleep(std::time::Duration::from_millis(1));
            }
        });
        (
            Self {
                stop: Arc::new(AtomicBool::new(false)),
                was_started: true,
                event_gate: Arc::new(Mutex::new(())),
                thread: Some(thread),
            },
            release,
        )
    }
}

/// `source_name` is the identity every capture event carries
/// in its `source` field: "voice-mic" for the fixed track
/// (Electron routes fixed-input errors by it), the mixer
/// source id for the additional input, "audio-share" for the
/// designated direct share. A generic label here would make
/// capture errors unattributable in the UI.
/// Event sink for one capture generation: once stop is
/// requested the capture is retiring, and its late
/// error/recovered events must not land on the replacement
/// capture sharing the same source name (an old device's
/// error latching Master no-send over the new device, or an
/// old recovery clearing the new device's fault). Events
/// emitted before the stop request keep pipe order.
fn retiring_event_sink(
    events: EventSink,
    stop: Arc<AtomicBool>,
    event_gate: Arc<Mutex<()>>,
    generation: u64,
) -> EventSink {
    Arc::new(move |mut value| {
        // Check + emit under the gate request_stop sets `stop`
        // under: an event that passed the check is fully
        // emitted before the stop request can return, so it
        // can never overtake the replacement capture's events.
        let _gate = lock_event_gate(&event_gate);
        if stop.load(Ordering::SeqCst) {
            // Old-generation event: discarded and counted as
            // retiring evidence, never landed on the
            // replacement capture.
            DISCARDED_CAPTURE_EVENTS.fetch_add(1, Ordering::SeqCst);
            return;
        }
        if let Some(object) = value.as_object_mut() {
            object.insert(
                "captureGeneration".to_string(),
                serde_json::json!(generation),
            );
        }
        events(value);
    })
}

/// Run one capture generation to its end and terminalize the
/// ring on every exit path. A capture thread that finished
/// (terminal refusal, clean stop, or panic) but whose handle
/// has not been reaped yet is a zombie: its last activity
/// (Opened/Running) must not keep reading as an established
/// capture that holds share suppression / the additional-input
/// exclusion over a dead thread. `CaptureHandle::established`
/// already requires a live thread; setting Terminal here makes
/// the activity itself truthful for every other reader (fixed
/// missing check, stall tracker, diagnostics) in the window
/// before the engine loop reaps the finished handle. A panic
/// is additionally named: without it the generation died
/// silently and only the absence of frames hinted at it.
fn run_capture_guarded(
    ring: &Arc<Ring>,
    stop: &Arc<AtomicBool>,
    events: &EventSink,
    source_name: &str,
    run: impl FnOnce(),
) {
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(run));
    if result.is_err() {
        // Panic is a zombie: respawn-eligible for mic /
        // additional input, reaped + retried for share.
        ring.set_terminal(TerminalCause::Zombie);
    } else {
        // Clean stop, or a platform terminal that already
        // named its cause (zombie / refusal): keep that
        // cause, only make the activity truthful.
        ring.set_activity(CaptureActivity::Terminal);
    }
    if let Err(payload) = result {
        if !stop.load(Ordering::SeqCst) {
            let detail = payload
                .downcast_ref::<&str>()
                .map(|message| message.to_string())
                .or_else(|| payload.downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "unknown panic".to_string());
            events(serde_json::json!({
                "type": "error",
                "source": source_name,
                "stage": "capture-zombie",
                "message": format!(
                    "capture '{source_name}' thread panicked ({detail}); the capture \
                     is terminal; the engine reaps it and restarts the capture"
                ),
            }));
        }
    }
}

pub fn spawn_capture(
    kind: CaptureKind,
    ring: Arc<Ring>,
    events: EventSink,
    source_name: String,
) -> CaptureHandle {
    let stop = Arc::new(AtomicBool::new(false));
    let stop_thread = stop.clone();
    let event_gate = Arc::new(Mutex::new(()));
    let generation = CAPTURE_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    let events = retiring_event_sink(events, stop.clone(), event_gate.clone(), generation);
    let spawn_events = events.clone();
    let spawn_source = source_name.clone();
    let thread = std::thread::Builder::new()
        .name(format!("capture-{source_name}"))
        .spawn(move || {
            let guard_ring = ring.clone();
            let guard_stop = stop_thread.clone();
            let guard_events = events.clone();
            let guard_source = source_name.clone();
            run_capture_guarded(&guard_ring, &guard_stop, &guard_events, &guard_source, move || {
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
                        std::time::sleep(std::time::Duration::from_millis(50));
                    }
                }
            });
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
    CaptureHandle {
        stop,
        was_started: thread.is_some(),
        event_gate,
        thread,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn share_wasapi_open_failures_count_by_stage_and_sum() {
        // Delta-based: the counters are process-static, so
        // assert this test's own records, not absolute totals.
        let before = share_wasapi_open_failure_stats();
        for stage in ShareWasapiOpenStage::ALL {
            record_share_wasapi_open_failure(stage, Some(-2_147_024_809));
        }
        record_share_wasapi_open_failure(ShareWasapiOpenStage::StreamStart, None);
        let after = share_wasapi_open_failure_stats();
        for (index, stage) in ShareWasapiOpenStage::ALL.iter().enumerate() {
            let expected = if *stage == ShareWasapiOpenStage::StreamStart { 2 } else { 1 };
            assert_eq!(after.by_stage[index] - before.by_stage[index], expected, "{stage:?}");
        }
        assert_eq!(after.failures - before.failures, 8);
        assert_eq!(after.failures, after.by_stage.iter().sum::<u64>());
        // Last failure wins; a codeless refusal clears the code.
        assert_eq!(after.last_stage, "stream-start");
        assert_eq!(after.last_error_code, None);
        record_share_wasapi_open_failure(ShareWasapiOpenStage::DeviceResolve, Some(-2_147_024_809));
        let after = share_wasapi_open_failure_stats();
        assert_eq!(after.last_stage, "device-resolve");
        assert_eq!(after.last_error_code, Some(-2_147_024_809));
    }

    #[test]
    fn finished_capture_thread_is_not_started_and_reaps_without_blocking() {
        // A thread that already exited is not a live capture,
        // however long its handle is stored.
        let handle = CaptureHandle {
            stop: Arc::new(AtomicBool::new(false)),
            was_started: true,
            event_gate: Arc::new(Mutex::new(())),
            thread: Some(std::thread::spawn(|| {})),
        };
        while !handle.is_finished() {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        assert!(!handle.started());
        handle.reap();
        // request_stop only flags: a wedged thread stays
        // not-finished (stop unproven) until it actually ends.
        let stop = Arc::new(AtomicBool::new(false));
        let stop_thread = stop.clone();
        let handle = CaptureHandle {
            stop,
            was_started: true,
            event_gate: Arc::new(Mutex::new(())),
            thread: Some(std::thread::spawn(move || {
                while !stop_thread.load(Ordering::SeqCst) {
                    std::thread::sleep(std::time::Duration::from_millis(1));
                }
            })),
        };
        assert!(handle.started());
        handle.request_stop();
        while !handle.is_finished() {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        assert!(!handle.started());
        handle.reap();
    }

    #[test]
    fn finished_unreaped_capture_is_terminal_and_not_established() {
        // Zombie window: thread finished, handle not yet
        // reaped, ring activity still Opened from when it was
        // live. Established must already be false (live-thread
        // requirement), so share suppression / additional
        // exclusion release before the reap.
        let ring = Ring::new(CAPTURE_RING_CAPACITY_FRAMES);
        ring.set_activity(CaptureActivity::Opened);
        let handle = CaptureHandle {
            stop: Arc::new(AtomicBool::new(false)),
            was_started: true,
            event_gate: Arc::new(Mutex::new(())),
            thread: Some(std::thread::spawn(|| {})),
        };
        while !handle.is_finished() {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        assert!(!handle.established(&ring));
        handle.reap();

        // The spawn wrapper terminalizes the activity itself
        // on every exit, panic included, and names the panic.
        for (panic, stop_requested, expect_event) in
            [(false, false, false), (true, false, true), (true, true, false)]
        {
            let ring = Arc::new(Ring::new(CAPTURE_RING_CAPACITY_FRAMES));
            ring.set_activity(CaptureActivity::Running);
            let seen = Arc::new(Mutex::new(Vec::new()));
            let seen_sink = seen.clone();
            let events: EventSink =
                Arc::new(move |value| seen_sink.lock().unwrap().push(value));
            let stop = Arc::new(AtomicBool::new(stop_requested));
            let run_ring = ring.clone();
            run_capture_guarded(&ring, &stop, &events, "audio-share", move || {
                assert_eq!(run_ring.activity(), CaptureActivity::Running);
                if panic {
                    panic!("reader wedged");
                }
            });
            assert_eq!(ring.activity(), CaptureActivity::Terminal);
            assert!(!ring.activity().established());
            // Panic names the zombie cause (respawn-eligible);
            // a clean exit keeps None (engine-requested stop).
            assert_eq!(
                ring.terminal_cause(),
                if panic { TerminalCause::Zombie } else { TerminalCause::None }
            );
            let seen = seen.lock().unwrap();
            assert_eq!(seen.len(), usize::from(expect_event));
            if expect_event {
                assert_eq!(seen[0]["stage"], "capture-zombie");
                assert_eq!(seen[0]["source"], "audio-share");
            }
        }
    }

    #[test]
    fn terminal_cause_gates_respawn_eligibility() {
        // Zombie and spawn-failed finished captures respawn;
        // an identity refusal stays parked until reselect
        // even though its thread is equally finished.
        for (cause, respawnable) in [
            (TerminalCause::Zombie, true),
            (TerminalCause::Refusal, false),
            (TerminalCause::None, false),
        ] {
            let ring = Ring::new(CAPTURE_RING_CAPACITY_FRAMES);
            ring.set_activity(CaptureActivity::Running);
            ring.set_terminal(cause);
            assert_eq!(ring.activity(), CaptureActivity::Terminal);
            assert_eq!(ring.terminal_cause(), cause);
            let handle = CaptureHandle {
                stop: Arc::new(AtomicBool::new(false)),
                was_started: true,
                event_gate: Arc::new(Mutex::new(())),
                thread: Some(std::thread::spawn(|| {})),
            };
            while !handle.is_finished() {
                std::thread::sleep(std::time::Duration::from_millis(1));
            }
            assert_eq!(handle.finished_respawnable(&ring), respawnable, "{cause:?}");
            handle.reap();
        }
        let ring = Ring::new(CAPTURE_RING_CAPACITY_FRAMES);
        assert!(CaptureHandle::for_test_not_started().finished_respawnable(&ring));
    }

    #[test]
    fn poisoned_event_gate_does_not_panic_request_stop_or_sink() {
        let stop = Arc::new(AtomicBool::new(false));
        let event_gate = Arc::new(Mutex::new(()));
        let gate = event_gate.clone();
        let _ = std::thread::spawn(move || {
            let _held = gate.lock().unwrap();
            panic!("poison the gate");
        })
        .join();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let seen_sink = seen.clone();
        let sink = retiring_event_sink(
            Arc::new(move |value| seen_sink.lock().unwrap().push(value)),
            stop.clone(),
            event_gate.clone(),
            7,
        );
        sink(serde_json::json!({"type": "error"}));
        assert_eq!(seen.lock().unwrap().len(), 1);
        let handle = CaptureHandle {
            stop: stop.clone(),
            was_started: false,
            event_gate,
            thread: None,
        };
        handle.request_stop();
        sink(serde_json::json!({"type": "error"}));
        assert_eq!(seen.lock().unwrap().len(), 1, "retiring event dropped");
    }

    #[test]
    fn retiring_capture_events_are_dropped_after_stop_request() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let seen_sink = seen.clone();
        let stop = Arc::new(AtomicBool::new(false));
        let event_gate = Arc::new(Mutex::new(()));
        let sink = retiring_event_sink(
            Arc::new(move |value| seen_sink.lock().unwrap().push(value)),
            stop.clone(),
            event_gate.clone(),
            7,
        );
        let discarded_before = discarded_capture_events();
        sink(serde_json::json!({"type": "error", "source": "voice-mic"}));
        // Live-generation events carry the generation stamp.
        assert_eq!(seen.lock().unwrap()[0]["captureGeneration"], 7);
        {
            let _gate = lock_event_gate(&event_gate);
            stop.store(true, Ordering::SeqCst);
        }
        // Retiring generation: late error/recovered dropped
        // and counted as discarded old-generation evidence.
        sink(serde_json::json!({"type": "error", "source": "voice-mic"}));
        sink(serde_json::json!({"type": "capture-recovered", "source": "voice-mic"}));
        assert_eq!(seen.lock().unwrap().len(), 1);
        assert_eq!(discarded_capture_events() - discarded_before, 2);
    }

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
    fn health_announcer_fires_on_first_success_of_a_fresh_capture() {
        // Device change: the rebuilt capture thread never
        // reported the old device's error, but its first
        // healthy packet must still announce recovery so
        // main clears the stale fixed-input error / no-send.
        let mut announcer = CaptureHealthAnnouncer::new();
        assert!(announcer.on_healthy());
        // Once per healthy run, not per packet.
        assert!(!announcer.on_healthy());
        // A failure re-arms: recovery after it announces again.
        announcer.on_error();
        assert!(announcer.on_healthy());
        assert!(!announcer.on_healthy());
    }

    #[test]
    fn ring_counts_delivered_frames_including_silence() {
        let ring = Ring::new(CAPTURE_RING_CAPACITY_FRAMES);
        assert_eq!(ring.frames_pushed(), 0);
        // Zero-sample frames are still frames: a silent room
        // must advance the proof counter, a stalled capture
        // must not.
        ring.push(&[0.0; 480]);
        assert_eq!(ring.frames_pushed(), 240);
        ring.push(&[0.5, -0.5]);
        assert_eq!(ring.frames_pushed(), 241);
        // Odd trailing sample is not a frame.
        ring.push(&[0.5]);
        assert_eq!(ring.frames_pushed(), 241);
        // Clear (capture rebuild) keeps the counter monotonic.
        ring.clear();
        assert_eq!(ring.frames_pushed(), 241);
    }

    #[test]
    fn stall_tracker_faults_only_on_frame_absence_not_silence() {
        let mut tracker = CaptureStallTracker::new();
        // Capture starts; silent frames keep arriving.
        assert_eq!(tracker.observe(0, 0, true, CaptureActivity::Running), CaptureStallTransition::None);
        assert_eq!(tracker.observe(100, 4_800, true, CaptureActivity::Running), CaptureStallTransition::None);
        assert_eq!(tracker.observe(5_000, 240_000, true, CaptureActivity::Running), CaptureStallTransition::None);
        assert!(!tracker.stalled());
        // Frames stop: fault at last advance + deadline, once.
        assert_eq!(tracker.observe(6_499, 240_000, true, CaptureActivity::Running), CaptureStallTransition::None);
        assert_eq!(
            tracker.observe(6_500, 240_000, true, CaptureActivity::Running),
            CaptureStallTransition::Stalled { frames: 240_000, age_ms: 1_500 }
        );
        assert!(tracker.stalled());
        assert_eq!(tracker.observe(9_000, 240_000, true, CaptureActivity::Running), CaptureStallTransition::None);
        // Recovery is detected on the first new frame.
        assert_eq!(
            tracker.observe(9_100, 240_240, true, CaptureActivity::Running),
            CaptureStallTransition::Recovered { frames: 240_240 }
        );
        assert!(!tracker.stalled());
    }

    #[test]
    fn stall_tracker_start_grace_and_inactive_reset() {
        let mut tracker = CaptureStallTracker::new();
        assert_eq!(tracker.observe(0, 10, true, CaptureActivity::Running), CaptureStallTransition::None);
        // No first frame within the start grace: fault.
        assert_eq!(tracker.observe(2_499, 10, true, CaptureActivity::Running), CaptureStallTransition::None);
        assert!(matches!(
            tracker.observe(2_500, 10, true, CaptureActivity::Running),
            CaptureStallTransition::Stalled { .. }
        ));
        // Releasing the capture clears the latch; a later
        // activation gets a fresh grace against a new baseline
        // (counter value itself is irrelevant, only advance).
        assert_eq!(tracker.observe(3_000, 10, false, CaptureActivity::Running), CaptureStallTransition::None);
        assert!(!tracker.stalled());
        assert_eq!(tracker.observe(10_000, 999, true, CaptureActivity::Running), CaptureStallTransition::None);
        assert_eq!(tracker.observe(12_499, 999, true, CaptureActivity::Running), CaptureStallTransition::None);
        assert_eq!(tracker.observe(12_400, 1_200, true, CaptureActivity::Running), CaptureStallTransition::None);
        assert!(!tracker.stalled());
    }

    #[test]
    fn stall_tracker_rearm_keeps_fault_until_frames_advance() {
        let mut tracker = CaptureStallTracker::new();
        tracker.observe(0, 0, true, CaptureActivity::Running);
        assert!(matches!(
            tracker.observe(2_500, 0, true, CaptureActivity::Running),
            CaptureStallTransition::Stalled { .. }
        ));
        // Device change rebuilds the capture: still faulted
        // through the new grace, recovered only by a frame.
        tracker.rearm(3_000, 0);
        assert!(tracker.stalled());
        assert_eq!(tracker.observe(5_499, 0, true, CaptureActivity::Running), CaptureStallTransition::None);
        assert!(tracker.stalled());
        assert_eq!(
            tracker.observe(5_600, 240, true, CaptureActivity::Running),
            CaptureStallTransition::Recovered { frames: 240 }
        );
        assert!(!tracker.stalled());
    }

    #[test]
    fn stall_tracker_freezes_during_named_retry_then_graces_reopen() {
        // Windows device invalidation / exclusive contention:
        // the capture thread names the classified error and
        // retries with backoff capped at 5 s. Frame absence
        // during that retry must not fault as a stall (it would
        // overwrite the classified guidance), however long the
        // backoff/re-open cycle runs.
        let mut tracker = CaptureStallTracker::new();
        tracker.observe(0, 0, true, CaptureActivity::Opening);
        tracker.observe(100, 4_800, true, CaptureActivity::Running);
        // Device invalidated at t=200; retrying for 10 s.
        for now in [200, 1_700, 5_000, 10_200] {
            assert_eq!(
                tracker.observe(now, 4_800, true, CaptureActivity::Retrying),
                CaptureStallTransition::None
            );
            assert!(!tracker.stalled());
        }
        // Re-open attempt: the full start grace runs from the
        // end of retry, then a wedged open faults by deadline.
        assert_eq!(
            tracker.observe(10_300, 4_800, true, CaptureActivity::Opening),
            CaptureStallTransition::None
        );
        assert_eq!(
            tracker.observe(12_699, 4_800, true, CaptureActivity::Opening),
            CaptureStallTransition::None
        );
        assert!(matches!(
            tracker.observe(12_700, 4_800, true, CaptureActivity::Opening),
            CaptureStallTransition::Stalled { .. }
        ));
        // Entering retry after a stall does not claim recovery:
        // the latch clears only when frames advance.
        assert_eq!(
            tracker.observe(13_000, 4_800, true, CaptureActivity::Retrying),
            CaptureStallTransition::None
        );
        assert!(tracker.stalled());
        assert_eq!(
            tracker.observe(14_000, 5_040, true, CaptureActivity::Running),
            CaptureStallTransition::Recovered { frames: 5_040 }
        );
        assert!(!tracker.stalled());
    }

    #[test]
    fn ring_activity_round_trips() {
        let ring = Ring::new(CAPTURE_RING_CAPACITY_FRAMES);
        assert_eq!(ring.activity(), CaptureActivity::Opening);
        ring.set_activity(CaptureActivity::Retrying);
        assert_eq!(ring.activity(), CaptureActivity::Retrying);
        ring.set_activity(CaptureActivity::Running);
        assert_eq!(ring.activity(), CaptureActivity::Running);
        // Established only opened/running; terminal/opening/
        // retrying never read as a live capture.
        assert!(CaptureActivity::Opened.established());
        assert!(CaptureActivity::Running.established());
        assert!(!CaptureActivity::Opening.established());
        assert!(!CaptureActivity::Retrying.established());
        assert!(!CaptureActivity::Terminal.established());
        ring.set_activity(CaptureActivity::Terminal);
        assert_eq!(ring.activity(), CaptureActivity::Terminal);
    }

    #[test]
    fn frame_absence_faults_only_for_endpoints() {
        // Endpoint: silent frames flow, so absence is a stall.
        assert!(CaptureKind::Endpoint { device_id: None, channel_pair_start: 0 }
            .frame_absence_is_fault());
        assert!(CaptureKind::Endpoint {
            device_id: Some("if".to_string()),
            channel_pair_start: 2,
        }
        .frame_absence_is_fault());
        // Idle monitor / silent app: no packets is empty-but-
        // valid, never a stall fault.
        assert!(!CaptureKind::RenderLoopback { device_id: None }.frame_absence_is_fault());
        assert!(!CaptureKind::ProcessLoopback {
            target_process_id: 42,
            expected_process_name: Some("DAW.exe".to_string()),
            expected_creation_time: None,
        }
        .frame_absence_is_fault());
    }

    #[test]
    fn expected_identity_refusal_detects_snapshot_replacement() {
        // The validated process itself: name matches (case-
        // insensitive, any known alias) and creation matches.
        assert_eq!(
            expected_identity_refusal(4242, Some("DAW.exe"), Some(100), &["daw.exe"], 100),
            None
        );
        assert_eq!(
            expected_identity_refusal(4242, Some("reaper"), None, &["REAPER", "reaper-bin"], 7),
            None
        );
        // No creation material (platform table did not carry
        // it): the name alone still gates the snapshot.
        assert_eq!(
            expected_identity_refusal(4242, Some("DAW.exe"), None, &["DAW.exe"], 999),
            None
        );
        // TOCTOU replacement: validated DAW.exe exited and the
        // pid was reused by another app before the snapshot.
        // The snapshot must refuse by name, never adopt the
        // replacement as the legitimate identity.
        let (stage, message) =
            expected_identity_refusal(4242, Some("DAW.exe"), Some(100), &["browser.exe"], 200)
                .expect("replacement refused");
        assert_eq!(stage, "target-name-mismatch");
        assert!(message.contains("browser.exe") && message.contains("DAW.exe"), "{message}");
        // Same-name replacement: only the creation time tells
        // the new instance from the selected one.
        let (stage, message) =
            expected_identity_refusal(4242, Some("DAW.exe"), Some(100), &["DAW.exe"], 200)
                .expect("same-name replacement refused");
        assert_eq!(stage, "target-pid-reused");
        assert!(message.contains("reused"), "{message}");
        // Unconfirmed identity: no saved expected name (or a
        // blank one) refuses instead of capturing by bare pid.
        for expected in [None, Some(""), Some("  ")] {
            let (stage, _) =
                expected_identity_refusal(4242, expected, None, &["DAW.exe"], 100)
                    .expect("missing expected name refused");
            assert_eq!(stage, "target-name-missing");
        }
    }

    #[test]
    fn poisoned_ring_does_not_advance_the_proof_counter() {
        // A panic while holding the ring lock poisons it; push
        // then retains nothing and pull zero-fills. The proof
        // counter must not advance for frames that never
        // entered the ring, or the stall tracker sees a healthy
        // capture delivering silence forever.
        let ring = Arc::new(Ring::new(CAPTURE_RING_CAPACITY_FRAMES));
        let poison = ring.clone();
        let _ = std::thread::spawn(move || {
            let _guard = poison.inner.lock().unwrap();
            panic!("poison the ring");
        })
        .join();
        ring.push(&[0.5, -0.5, 0.25, -0.25]);
        assert_eq!(ring.frames_pushed(), 0);
        assert_eq!(ring.fill_frames(), 0);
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

/// Current default render endpoint id, in the same id space as
/// enumerated render candidates. None when it cannot be proven;
/// callers must treat that as "separation unproven", never as
/// "different from the designated output".
pub fn default_render_endpoint_id() -> Option<String> {
    #[cfg(windows)]
    {
        crate::capture_windows::default_render_endpoint_id()
    }
    #[cfg(target_os = "linux")]
    {
        capture_linux::default_render_endpoint_id()
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        None
    }
}

/// Live Linux process table from /proc, for process-loopback
/// target validation (own-tree / ancestor / PID-reuse).
#[cfg(target_os = "linux")]
pub fn list_processes() -> Vec<crate::config::ProcessInfo> {
    capture_linux::list_processes()
}
