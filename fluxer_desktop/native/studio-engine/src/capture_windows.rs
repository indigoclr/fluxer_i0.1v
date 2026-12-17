// SPDX-License-Identifier: AGPL-3.0-or-later
//! WASAPI capture (Windows only).
//!
//! - Endpoint capture: microphone or audio-interface loopback input pair
//!   (the supported path for ASIO-output DAWs; silence is reported, never
//!   faked).
//! - Render loopback: default output device loopback (system audio).
//! - Process loopback: ActivateAudioInterfaceAsync with
//!   AUDIOCLIENT_ACTIVATION_PARAMS, include-tree only: captures one
//!   app incl. children. Fluxer's own tree is rejected as a target
//!   before capture, so the other party's voice is never echoed.
//!   Activation takes a bare pid, so the target's identity (pid +
//!   process creation time + image name, via OpenProcess /
//!   GetProcessTimes / QueryFullProcessImageNameW) is snapshotted
//!   when the capture generation starts and revalidated before
//!   every (re)open and once a second while running (mirrors the
//!   Linux pid + start-time identity and target watch). A target
//!   that exited, whose pid was reused by a different process, or
//!   whose identity can no longer be verified stops the capture
//!   with a named error: the retry loop never captures whatever
//!   now owns the pid and never falls back to the default output;
//!   reselecting the app creates a fresh, validated generation.
//!
//! Device invalidation / format change: the loop tears down and
//! re-initializes with backoff, following the new device rate through
//! the resampler. No virtual device, driver, admin rights or registry.
//!
//! DAW coexistence (2026-12-14): every stream is SHARED mode, never
//! exclusive, so Fluxer never steals the interface from a running DAW
//! nor forces a sample-rate change on it. Endpoint streams take the
//! device mix format as-is (44.1/48/96 kHz all resampled to 48 kHz
//! internally); process loopback requests 48 kHz with AUTOCONVERTPCM
//! so a DAW running the device at another rate still converts instead
//! of failing. Capture is event-driven (no 2 ms polling) to leave CPU
//! to the DAW. When the DAW holds the device exclusively (ASIO or
//! WASAPI exclusive), shared capture fails or hears silence: that is
//! classified and reported with the IF-loopback remedy, never faked,
//! and retry backoff is capped and error events are de-duplicated so
//! a busy device does not spam or spin.

#![cfg(windows)]

use crate::capture::{
    emit_capture_recovered, record_identity_refusal, record_share_wasapi_open_failure,
    CaptureActivity,
    CaptureHealthAnnouncer, CaptureKind, EventSink, Ring, ShareWasapiOpenStage,
    TerminalCause, CAPTURE_REOPEN_BACKOFF_CAP_MS, CAPTURE_REOPEN_BACKOFF_FLOOR_MS,
    CAPTURE_RING_TARGET_FRAMES, CAPTURE_RING_TRIM_FRAMES,
};
use crate::config::ProcessInfo;
use crate::dsp::{DriftController, Resampler};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use windows::core::{Interface, Result as WinResult, GUID, HRESULT, HSTRING, PROPVARIANT, PWSTR};
use windows::Win32::Media::Audio::*;
use windows::Win32::Media::Multimedia::KSDATAFORMAT_SUBTYPE_IEEE_FLOAT;
const WAVE_FORMAT_PCM: u16 = 0x0001;
const WAVE_FORMAT_IEEE_FLOAT: u16 = 0x0003;
const WAVE_FORMAT_EXTENSIBLE: u16 = 0xFFFE;
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED};
use windows::Win32::Foundation::{CloseHandle, FILETIME, WAIT_FAILED, WAIT_OBJECT_0};
use windows::Win32::System::Threading::{
    AvRevertMmThreadCharacteristics, AvSetMmThreadCharacteristicsW, CreateEventW, GetProcessTimes,
    OpenProcess, QueryFullProcessImageNameW, WaitForSingleObject, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::System::Variant::VT_BLOB;

struct Format {
    channels: usize,
    sample_rate: u32,
    bits: u16,
    is_float: bool,
    block_align: usize,
}

fn parse_format(format: *const WAVEFORMATEX) -> Option<Format> {
    unsafe {
        let fmt = &*format;
        let mut is_float = fmt.wFormatTag == WAVE_FORMAT_IEEE_FLOAT;
        if fmt.wFormatTag == WAVE_FORMAT_EXTENSIBLE && fmt.cbSize >= 22 {
            let ext = &*(format as *const WAVEFORMATEXTENSIBLE);
            let sub_format = std::ptr::read_unaligned(std::ptr::addr_of!(ext.SubFormat));
            if sub_format == KSDATAFORMAT_SUBTYPE_IEEE_FLOAT {
                is_float = true;
            }
        } else if fmt.wFormatTag != WAVE_FORMAT_PCM && !is_float {
            return None;
        }
        Some(Format {
            channels: fmt.nChannels as usize,
            sample_rate: fmt.nSamplesPerSec,
            bits: fmt.wBitsPerSample,
            is_float,
            block_align: fmt.nBlockAlign as usize,
        })
    }
}

fn convert(data: *const u8, frames: usize, format: &Format, out: &mut Vec<f32>) {
    out.clear();
    let bytes_per_sample = (format.bits / 8) as usize;
    if bytes_per_sample == 0 || format.channels == 0 {
        return;
    }
    out.reserve(frames * format.channels);
    unsafe {
        for frame in 0..frames {
            for channel in 0..format.channels {
                let offset = frame * format.block_align + channel * bytes_per_sample;
                let ptr = data.add(offset);
                let sample = if format.is_float && format.bits == 32 {
                    f32::from_le_bytes(std::ptr::read_unaligned(ptr as *const [u8; 4]))
                } else if format.bits == 16 {
                    i16::from_le_bytes(std::ptr::read_unaligned(ptr as *const [u8; 2])) as f32 / 32768.0
                } else if format.bits == 32 {
                    i32::from_le_bytes(std::ptr::read_unaligned(ptr as *const [u8; 4])) as f32 / 2_147_483_648.0
                } else if format.bits == 24 {
                    let b = std::ptr::read_unaligned(ptr as *const [u8; 3]);
                    let value = ((b[2] as i32) << 24) | ((b[1] as i32) << 16) | ((b[0] as i32) << 8);
                    value as f32 / 2_147_483_648.0
                } else {
                    0.0
                };
                out.push(sample);
            }
        }
    }
}

// Manual COM completion handler (windows crate does not generate an
// _Impl trait for this interface).
#[repr(C)]
struct ActivationHandler {
    vtable: *const ActivationHandlerVTable,
    ref_count: std::sync::atomic::AtomicU32,
    result: Arc<Mutex<Option<WinResult<IAudioClient>>>>,
    done: Arc<AtomicBool>,
}

#[repr(C)]
struct ActivationHandlerVTable {
    query_interface: unsafe extern "system" fn(*mut std::ffi::c_void, *const GUID, *mut *mut std::ffi::c_void) -> HRESULT,
    add_ref: unsafe extern "system" fn(*mut std::ffi::c_void) -> u32,
    release: unsafe extern "system" fn(*mut std::ffi::c_void) -> u32,
    activate_completed: unsafe extern "system" fn(*mut std::ffi::c_void, *mut std::ffi::c_void) -> HRESULT,
}

unsafe extern "system" fn handler_qi(
    this: *mut std::ffi::c_void,
    iid: *const GUID,
    out: *mut *mut std::ffi::c_void,
) -> HRESULT {
    let iid = &*iid;
    if *iid == windows::core::IUnknown::IID || *iid == IActivateAudioInterfaceCompletionHandler::IID {
        *out = this;
        handler_add_ref(this);
        HRESULT(0)
    } else {
        *out = std::ptr::null_mut();
        HRESULT(-2147467262) // E_NOINTERFACE
    }
}
unsafe extern "system" fn handler_add_ref(this: *mut std::ffi::c_void) -> u32 {
    let handler = &*(this as *const ActivationHandler);
    handler.ref_count.fetch_add(1, Ordering::SeqCst) + 1
}
unsafe extern "system" fn handler_release(this: *mut std::ffi::c_void) -> u32 {
    let handler = &*(this as *const ActivationHandler);
    let count = handler.ref_count.fetch_sub(1, Ordering::SeqCst) - 1;
    if count == 0 {
        drop(Box::from_raw(this as *mut ActivationHandler));
    }
    count
}
unsafe extern "system" fn handler_completed(
    this: *mut std::ffi::c_void,
    operation: *mut std::ffi::c_void,
) -> HRESULT {
    let handler = &*(this as *const ActivationHandler);
    let outcome = (|| -> WinResult<IAudioClient> {
        if operation.is_null() {
            return Err(windows::core::Error::from_win32());
        }
        let operation = IActivateAudioInterfaceAsyncOperation::from_raw(operation);
        let mut hr = HRESULT(0);
        let mut interface: Option<windows::core::IUnknown> = None;
        operation.GetActivateResult(&mut hr, &mut interface)?;
        hr.ok()?;
        let unknown = interface.ok_or_else(windows::core::Error::from_win32)?;
        unknown.cast::<IAudioClient>()
    })();
    if let Ok(mut guard) = handler.result.lock() {
        *guard = Some(outcome);
    }
    handler.done.store(true, Ordering::SeqCst);
    HRESULT(0)
}

static HANDLER_VTABLE: ActivationHandlerVTable = ActivationHandlerVTable {
    query_interface: handler_qi,
    add_ref: handler_add_ref,
    release: handler_release,
    activate_completed: handler_completed,
};

fn activate_process_loopback(target_process_id: u32) -> WinResult<IAudioClient> {
    let mut params = AUDIOCLIENT_ACTIVATION_PARAMS {
        ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
        Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 {
            ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                TargetProcessId: target_process_id,
                ProcessLoopbackMode: PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE,
            },
        },
    };
    // PROPVARIANT with VT_BLOB pointing at the activation params.
    // Built via raw layout; ManuallyDrop so PropVariantClear never
    // tries to free our stack-allocated blob.
    let mut propvariant_bytes = [0u8; 24];
    unsafe {
        std::ptr::write_unaligned(propvariant_bytes.as_mut_ptr() as *mut u16, VT_BLOB.0);
        std::ptr::write_unaligned(
            propvariant_bytes.as_mut_ptr().add(8) as *mut u32,
            std::mem::size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as u32,
        );
        std::ptr::write_unaligned(
            propvariant_bytes.as_mut_ptr().add(16) as *mut *mut u8,
            &mut params as *mut _ as *mut u8,
        );
    }
    let propvariant: std::mem::ManuallyDrop<PROPVARIANT> =
        unsafe { std::mem::transmute(propvariant_bytes) };
    let result = Arc::new(Mutex::new(None));
    let done = Arc::new(AtomicBool::new(false));
    let handler_ptr = Box::into_raw(Box::new(ActivationHandler {
        vtable: &HANDLER_VTABLE,
        ref_count: std::sync::atomic::AtomicU32::new(1),
        result: result.clone(),
        done: done.clone(),
    }));
    let handler: IActivateAudioInterfaceCompletionHandler =
        unsafe { IActivateAudioInterfaceCompletionHandler::from_raw(handler_ptr as *mut std::ffi::c_void) };
    unsafe {
        ActivateAudioInterfaceAsync(
            VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
            &IAudioClient::IID,
            Some(&*propvariant),
            &handler,
        )?;
    }
    // Bounded wait: activation failure must not hang the engine.
    for _ in 0..500 {
        if done.load(Ordering::SeqCst) {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    let outcome = result.lock().ok().and_then(|mut guard| guard.take());
    match outcome {
        Some(result) => result,
        None => Err(windows::core::Error::from_win32()),
    }
}

/// Classify a capture failure for DAW-coexistence diagnostics.
/// Returns (stage, Japanese guidance). Exclusive-mode contention is
/// the common DAW case and must not read as a generic failure.
fn classify_capture_error(error: &windows::core::Error) -> (&'static str, &'static str) {
    let code = error.code();
    if code == AUDCLNT_E_DEVICE_IN_USE || code == AUDCLNT_E_EXCLUSIVE_MODE_NOT_ALLOWED {
        ("device-exclusive", "デバイスがDAW等に排他使用されています。共有モードでは取得できません。IFのループバック入力ペアを選択するか、DAW側を共有モードにしてください。Fluxerは排他取得でDAWから奪いません。")
    } else if code == AUDCLNT_E_DEVICE_INVALIDATED {
        ("device-invalidated", "デバイスが無効化されました（切断・サンプルレート変更・DAWのデバイス再初期化等）。新しい形式で再接続を試みます。")
    } else if code == AUDCLNT_E_UNSUPPORTED_FORMAT {
        ("unsupported-format", "デバイス形式に対応できません。IFのループバック入力ペアなど別の入力を選択してください。")
    } else if code == AUDCLNT_E_SERVICE_NOT_RUNNING {
        ("service-not-running", "Windowsオーディオサービスが停止しています。")
    } else if code == AUDCLNT_E_ENDPOINT_CREATE_FAILED {
        ("endpoint-create-failed", "オーディオエンドポイントを作成できませんでした。デバイスの再接続後に再試行します。")
    } else {
        ("capture-failed", "キャプチャに失敗しました。デバイスと、DAWがASIO排他出力でないか（盲点）を確認してください。IFループバック入力ペアが確実な経路です。")
    }
}

/// A target process identity: pid plus its creation time and
/// image name. The creation time distinguishes the validated
/// process from a later process that reused its pid after it
/// exited (the Windows equivalent of the Linux pid + /proc
/// start-time identity); the image name is the human-readable
/// half of the same check and names the reuser in the error.
#[derive(Clone, Debug, PartialEq, Eq)]
struct ProcessIdentity {
    pid: u32,
    /// FILETIME creation time as a single u64 (100 ns ticks).
    creation_time: u64,
    image_name: String,
}

/// A permanent refusal for this capture generation: retrying
/// the same pid could only succeed by capturing the wrong app,
/// so the capture stops with this named error instead (the
/// user reselects the app, creating a fresh generation).
struct TargetRefusal {
    stage: &'static str,
    message: String,
    /// HRESULT when a Windows call produced the refusal
    /// (identity-refusal breakdown counting only).
    error_code: Option<i32>,
}

impl TargetRefusal {
    fn new(stage: &'static str, message: String) -> Self {
        Self { stage, message, error_code: None }
    }
    fn with_code(stage: &'static str, message: String, error_code: Option<i32>) -> Self {
        Self { stage, message, error_code }
    }
}

/// Capture failure split: a WASAPI error retries with backoff
/// (device invalidation, exclusive-mode contention, ...); a
/// target refusal is terminal for the generation.
/// `open_stage` names the WASAPI open stage that failed, or
/// None for a failure after the stream started (read loop):
/// only open-stage failures of the audio-share capture are
/// counted in the share open-failure counters (the spawn
/// counters cannot see inside this thread's retry loop).
enum CaptureError {
    Windows {
        error: windows::core::Error,
        open_stage: Option<ShareWasapiOpenStage>,
    },
    Terminal {
        refusal: TargetRefusal,
        open_stage: Option<ShareWasapiOpenStage>,
    },
}

impl From<windows::core::Error> for CaptureError {
    fn from(error: windows::core::Error) -> Self {
        // Untagged = read-loop failure (stream already open).
        CaptureError::Windows { error, open_stage: None }
    }
}

impl CaptureError {
    fn open(error: windows::core::Error, stage: ShareWasapiOpenStage) -> Self {
        CaptureError::Windows { error, open_stage: Some(stage) }
    }

    fn open_stage(&self) -> Option<ShareWasapiOpenStage> {
        match self {
            CaptureError::Windows { open_stage, .. } => *open_stage,
            CaptureError::Terminal { open_stage, .. } => *open_stage,
        }
    }
}

type CaptureResult<T> = Result<T, CaptureError>;

enum ProbeFailure {
    /// No process owns this pid (OpenProcess invalid-parameter).
    NotFound(Option<i32>),
    /// The process may exist but its identity cannot be proven
    /// (access denied, query failure): never capture unverified.
    /// Carries the HRESULT when a Windows call produced it
    /// (identity-refusal breakdown counting).
    Unverified(String, Option<i32>),
}

struct ProcessProbe {
    identity: ProcessIdentity,
    /// The pid still resolves but the process has exited (its
    /// object is kept alive by someone else's handle). Identity
    /// fields still match the snapshot, so without this the
    /// exit would read as a live target forever.
    exited: bool,
}

fn image_basename(path: &str) -> String {
    // The image name is process-controlled; keep control
    // characters out of error events.
    path.rsplit(['\\', '/'])
        .next()
        .unwrap_or_default()
        .chars()
        .filter(|c| !c.is_control())
        .collect()
}

fn probe_process(pid: u32) -> Result<ProcessProbe, ProbeFailure> {
    // QUERY_LIMITED_INFORMATION is enough for creation time +
    // image name and is the least privilege that proves them;
    // no handle is held past the probe, so nothing here keeps
    // a dead target's pid (or object) alive.
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }
        .map_err(|error| {
            // ERROR_INVALID_PARAMETER (87): no such pid. Any
            // other failure (notably access denied for a
            // protected process) proves nothing either way and
            // must not be reported as an exit.
            let code = error.code().0 as u32;
            if code == 0x8007_0057 || code == 87 {
                ProbeFailure::NotFound(Some(error.code().0))
            } else {
                ProbeFailure::Unverified(format!("OpenProcess failed: {error}"), Some(error.code().0))
            }
        })?;
    let probe = (|| -> Result<ProcessProbe, ProbeFailure> {
        let wait = unsafe { WaitForSingleObject(handle, 0) };
        if wait == WAIT_FAILED {
            return Err(ProbeFailure::Unverified(
                "process exit check failed".to_string(),
                None,
            ));
        }
        let exited = wait == WAIT_OBJECT_0;
        let (mut creation, mut exit, mut kernel, mut user) = (
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
        );
        unsafe {
            GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user)
        }
        .map_err(|error| {
            ProbeFailure::Unverified(format!("GetProcessTimes failed: {error}"), Some(error.code().0))
        })?;
        let creation_time =
            ((creation.dwHighDateTime as u64) << 32) | creation.dwLowDateTime as u64;
        if creation_time == 0 {
            return Err(ProbeFailure::Unverified(
                "process creation time was not reported".to_string(),
                None,
            ));
        }
        // Long paths can exceed MAX_PATH; one retry at the
        // maximum Win32 path length before giving up.
        let mut image_name = String::new();
        for capacity in [1024usize, 32768] {
            let mut buffer = vec![0u16; capacity];
            let mut size = capacity as u32;
            match unsafe {
                QueryFullProcessImageNameW(
                    handle,
                    PROCESS_NAME_WIN32,
                    PWSTR(buffer.as_mut_ptr()),
                    &mut size,
                )
            } {
                Ok(()) => {
                    let path = String::from_utf16_lossy(&buffer[..size as usize]);
                    image_name = image_basename(&path);
                    break;
                }
                Err(error) => {
                    let code = error.code().0 as u32;
                    // ERROR_INSUFFICIENT_BUFFER (122): retry larger.
                    if code != 0x8007_007a && code != 122 {
                        return Err(ProbeFailure::Unverified(
                            format!("QueryFullProcessImageNameW failed: {error}"),
                            Some(error.code().0),
                        ));
                    }
                }
            }
        }
        if image_name.is_empty() {
            return Err(ProbeFailure::Unverified(
                "process image name was not reported".to_string(),
                None,
            ));
        }
        Ok(ProcessProbe {
            identity: ProcessIdentity {
                pid,
                creation_time,
                image_name,
            },
            exited,
        })
    })();
    unsafe {
        let _ = CloseHandle(handle);
    }
    probe
}

/// Pure identity comparison: a creation-time or image-name
/// mismatch means the pid now belongs to a different process.
fn identity_mismatch(
    snapshot: &ProcessIdentity,
    current: &ProcessIdentity,
) -> Option<TargetRefusal> {
    if current.creation_time != snapshot.creation_time
        || !current.image_name.eq_ignore_ascii_case(&snapshot.image_name)
    {
        Some(TargetRefusal::new(
            "target-pid-reused",
            format!(
                "app-output target pid {} was reused by a different process ('{}') \
                 after '{}' exited; refusing to capture the wrong app — reselect \
                 the app output",
                snapshot.pid, current.image_name, snapshot.image_name
            ),
        ))
    } else {
        None
    }
}

/// Own-tree exclusion, re-checked on every (re)open and every
/// watch tick, not only when the generation started. The full
/// exclusion (incl. sibling helpers under the Electron main
/// process) is validated upstream against the live process
/// table with Electron's pid before this thread spawns
/// (config::validate_process_loopback_target); that pid is not
/// passed here, so this re-check covers the engine-relative
/// relations that can change under a fixed identity — the
/// target becoming an ancestor/descendant of the engine by
/// reparenting. Switching to a sibling helper would require
/// pid reuse, which the identity check already refuses.
fn is_own_tree(target: u32) -> bool {
    let self_pid = std::process::id();
    target == self_pid || is_own_tree_with(target, self_pid, &list_processes())
}

fn is_own_tree_with(target: u32, self_pid: u32, processes: &[ProcessInfo]) -> bool {
    // Walk up from a pid; true when `ancestor` is on that
    // chain. Bounded + cycle-safe: parent links can be
    // stale/reused too.
    let has_ancestor = |start: u32, ancestor: u32| {
        let mut current = start;
        let mut visited: Vec<u32> = Vec::new();
        for _ in 0..64 {
            if current == ancestor {
                return true;
            }
            if visited.contains(&current) {
                return false;
            }
            visited.push(current);
            match processes
                .iter()
                .find(|proc| proc.pid == current)
                .map(|proc| proc.parent_pid)
                .filter(|parent| *parent != 0 && *parent != current)
            {
                Some(parent) => current = parent,
                None => return false,
            }
        }
        false
    };
    has_ancestor(target, self_pid) || has_ancestor(self_pid, target)
}

fn check_not_own_tree(pid: u32) -> Result<(), TargetRefusal> {
    if is_own_tree(pid) {
        Err(TargetRefusal::new(
            "target-own-tree",
            format!(
                "app-output target pid {pid} is now in Fluxer's own process tree; \
                 refusing (echo prevention) — reselect the app output"
            ),
        ))
    } else {
        Ok(())
    }
}

/// Snapshot the target identity when the capture generation
/// starts. Upstream validation (name + own-tree against the
/// live process table) ran just before this thread spawned,
/// so the process seen here is the validated one; every later
/// (re)open must still see this exact process.
fn snapshot_process_identity(pid: u32) -> Result<ProcessIdentity, TargetRefusal> {
    if pid == 0 {
        return Err(TargetRefusal::new(
            "target-not-selected",
            "app-output capture has no target process selected".to_string(),
        ));
    }
    let probe = probe_process(pid).map_err(|failure| match failure {
        ProbeFailure::NotFound(code) => TargetRefusal::with_code(
            "target-exited",
            format!(
                "app-output target pid {pid} was not found when capture started \
                 (the app exited); refusing to capture whatever later reuses \
                 that pid — reselect the app output"
            ),
            code,
        ),
        ProbeFailure::Unverified(detail, code) => TargetRefusal::with_code(
            "target-identity-unverified",
            format!(
                "app-output target pid {pid} identity could not be verified \
                 ({detail}); refusing to capture unverified — reselect the \
                 app output"
            ),
            code,
        ),
    })?;
    check_not_own_tree(pid)?;
    if probe.exited {
        return Err(TargetRefusal::new(
            "target-exited",
            format!(
                "app-output target pid {pid} ('{}') has already exited; no audio \
                 is captured. If the app restarted it has a new pid and is not \
                 captured automatically — reselect the app output",
                probe.identity.image_name
            ),
        ));
    }
    Ok(probe.identity)
}

/// The snapshotted target must still be the same live process.
/// Exited, pid-reused, unverifiable and now-own-tree are
/// distinct named refusals; none is ever captured, and a
/// restarted app (new pid, same name) is not auto-captured —
/// capture is pid-bound by design, because a same-name
/// instance need not be the selected one.
fn check_process_identity(snapshot: &ProcessIdentity) -> Result<(), TargetRefusal> {
    let probe = probe_process(snapshot.pid).map_err(|failure| match failure {
        ProbeFailure::NotFound(code) => TargetRefusal::with_code(
            "target-exited",
            format!(
                "app-output target pid {} ('{}') has exited; no audio is captured. \
                 If the app restarted it has a new pid and is not captured \
                 automatically — reselect the app output",
                snapshot.pid, snapshot.image_name
            ),
            code,
        ),
        ProbeFailure::Unverified(detail, code) => TargetRefusal::with_code(
            "target-identity-unverified",
            format!(
                "app-output target pid {} ('{}') identity could no longer be \
                 verified ({detail}); stopping rather than risk capturing the \
                 wrong app — reselect the app output",
                snapshot.pid, snapshot.image_name
            ),
            code,
        ),
    })?;
    if probe.exited {
        return Err(TargetRefusal::new(
            "target-exited",
            format!(
                "app-output target pid {} ('{}') has exited; no audio is captured. \
                 If the app restarted it has a new pid and is not captured \
                 automatically — reselect the app output",
                snapshot.pid, snapshot.image_name
            ),
        ));
    }
    if let Some(refusal) = identity_mismatch(snapshot, &probe.identity) {
        return Err(refusal);
    }
    check_not_own_tree(snapshot.pid)
}

fn emit_target_refusal(
    events: &EventSink,
    source_name: &str,
    refusal: &TargetRefusal,
    open_stage: Option<ShareWasapiOpenStage>,
) {
    record_identity_refusal(refusal.stage, refusal.error_code);
    events(serde_json::json!({
        "type": "error",
        "source": source_name,
        "stage": refusal.stage,
        "openStage": open_stage.map(|stage| stage.as_str()),
        "errorCode": refusal.error_code.map(|code| format!("0x{:08x}", code as u32)),
        "message": format!("capture '{source_name}': {}", refusal.message),
    }));
}

/// One activated (not yet initialized) WASAPI client plus everything
/// initialization needs. `free_ptr` is the CoTaskMem mix format to
/// release after Initialize; `_owned_format` keeps the stack format
/// for process loopback alive until then.
struct ActivatedClient {
    client: IAudioClient,
    format: Format,
    pair_start: usize,
    flags: u32,
    format_ptr: *const WAVEFORMATEX,
    free_ptr: Option<*mut WAVEFORMATEX>,
    // Keep-alive only: format_ptr points into this box until
    // Initialize has run (finish consumes the struct after).
    _owned_format: Option<Box<WAVEFORMATEX>>,
}

impl ActivatedClient {
    fn finish(self) -> (IAudioClient, Format, usize) {
        if let Some(ptr) = self.free_ptr {
            unsafe {
                CoTaskMemFree(Some(ptr as *const _));
            }
        }
        (self.client, self.format, self.pair_start)
    }
}

/// Low-latency shared stream (IAudioClient3, Windows 10+): ask the
/// engine for a ~5 ms period instead of the 10 ms shared default.
/// Still SHARED mode: no exclusive steal from a running DAW, no
/// device rate change. Any failure (old OS, loopback flag rejected,
/// non-mix format) returns false and the caller re-activates a
/// fresh client for the classic Initialize path, so this can only
/// ever reduce latency, never break capture.
fn try_low_latency_stream(activated: &ActivatedClient) -> bool {
    unsafe {
        let Ok(client3) = activated.client.cast::<IAudioClient3>() else {
            return false;
        };
        let (mut default_period, mut fundamental, mut min_period, mut max_period) =
            (0u32, 0u32, 0u32, 0u32);
        if client3
            .GetSharedModeEnginePeriod(
                activated.format_ptr,
                &mut default_period,
                &mut fundamental,
                &mut min_period,
                &mut max_period,
            )
            .is_err()
            || default_period == 0
        {
            return false;
        }
        // ~5 ms floor: below that, wakeup cost and driver glitch
        // risk rise faster than the latency win, especially with a
        // DAW sharing the machine.
        let target = (activated.format.sample_rate / 200).max(1);
        if default_period <= target {
            return false; // already at/below the floor
        }
        let fundamental = fundamental.max(1);
        let period = target
            .div_ceil(fundamental)
            .saturating_mul(fundamental)
            .clamp(min_period.max(1), max_period.max(min_period.max(1)));
        if period >= default_period {
            return false;
        }
        client3
            .InitializeSharedAudioStream(activated.flags, period, activated.format_ptr, None)
            .is_ok()
    }
}

fn open_client(
    kind: &CaptureKind,
    identity: Option<&ProcessIdentity>,
    event_callback: bool,
) -> CaptureResult<(IAudioClient, Format, usize)> {
    let event_flag = if event_callback { AUDCLNT_STREAMFLAGS_EVENTCALLBACK } else { 0 };
    // Activation is repeatable: a failed low-latency attempt leaves
    // the client unusable, so the classic path activates afresh.
    let activate = || -> CaptureResult<ActivatedClient> {
        unsafe {
            match kind {
                CaptureKind::ProcessLoopback { target_process_id } => {
                    // Revalidate the snapshotted identity before
                    // every activation (first open, low-latency
                    // fallback, retry): activation takes a bare
                    // pid, so this is the last point where a
                    // reused pid can be refused instead of
                    // capturing the wrong app. No snapshot = no
                    // capture; never fall back to a default.
                    let Some(identity) = identity.filter(|id| id.pid == *target_process_id)
                    else {
                        return Err(CaptureError::Terminal {
                            refusal: TargetRefusal::new(
                            "target-identity-unverified",
                            format!(
                                "app-output target pid {target_process_id} identity was \
                                 not verified; refusing to capture unverified — \
                                 reselect the app output"
                            ),
                            ),
                            open_stage: Some(ShareWasapiOpenStage::TargetIdentity),
                        });
                    };
                    check_process_identity(identity).map_err(|refusal| CaptureError::Terminal {
                        refusal,
                        open_stage: Some(ShareWasapiOpenStage::TargetIdentity),
                    })?;
                    let client = activate_process_loopback(*target_process_id)
                        .map_err(|e| CaptureError::open(e, ShareWasapiOpenStage::ClientActivate))?;
                    // Process loopback has no mix format; request 48 kHz float stereo.
                    let format = Box::new(WAVEFORMATEX {
                        wFormatTag: WAVE_FORMAT_IEEE_FLOAT,
                        nChannels: 2,
                        nSamplesPerSec: 48_000,
                        nAvgBytesPerSec: 48_000 * 8,
                        nBlockAlign: 8,
                        wBitsPerSample: 32,
                        cbSize: 0,
                    });
                    let format_ptr = &*format as *const WAVEFORMATEX;
                    Ok(ActivatedClient {
                        client,
                        format: Format { channels: 2, sample_rate: 48_000, bits: 32, is_float: true, block_align: 8 },
                        pair_start: 0,
                        flags: AUDCLNT_STREAMFLAGS_LOOPBACK
                            | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
                            | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY
                            | event_flag,
                        format_ptr,
                        free_ptr: None,
                        _owned_format: Some(format),
                    })
                }
                CaptureKind::Endpoint { device_id, channel_pair_start } => {
                    let enumerator: IMMDeviceEnumerator =
                        CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).map_err(|e| {
                            CaptureError::open(e, ShareWasapiOpenStage::DeviceResolve)
                        })?;
                    let device = match device_id {
                        Some(id) => enumerator
                            .GetDevice(&HSTRING::from(id.as_str()))
                            .map_err(|e| CaptureError::open(e, ShareWasapiOpenStage::DeviceResolve))?,
                        None => enumerator
                            .GetDefaultAudioEndpoint(eCapture, eConsole)
                            .map_err(|e| CaptureError::open(e, ShareWasapiOpenStage::DeviceResolve))?,
                    };
                    let client: IAudioClient = device
                        .Activate(CLSCTX_ALL, None)
                        .map_err(|e| CaptureError::open(e, ShareWasapiOpenStage::ClientActivate))?;
                    let mix = client
                        .GetMixFormat()
                        .map_err(|e| CaptureError::open(e, ShareWasapiOpenStage::MixFormat))?;
                    let Some(format) = parse_format(mix) else {
                        CoTaskMemFree(Some(mix as *const _));
                        return Err(CaptureError::open(
                            windows::core::Error::from_win32(),
                            ShareWasapiOpenStage::MixFormat,
                        ));
                    };
                    Ok(ActivatedClient {
                        client,
                        format,
                        pair_start: *channel_pair_start,
                        flags: event_flag,
                        format_ptr: mix,
                        free_ptr: Some(mix),
                        _owned_format: None,
                    })
                }
                CaptureKind::RenderLoopback { device_id } => {
                    let enumerator: IMMDeviceEnumerator =
                        CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).map_err(|e| {
                            CaptureError::open(e, ShareWasapiOpenStage::DeviceResolve)
                        })?;
                    let device = match device_id {
                        Some(id) => enumerator
                            .GetDevice(&HSTRING::from(id.as_str()))
                            .map_err(|e| CaptureError::open(e, ShareWasapiOpenStage::DeviceResolve))?,
                        None => enumerator
                            .GetDefaultAudioEndpoint(eRender, eConsole)
                            .map_err(|e| CaptureError::open(e, ShareWasapiOpenStage::DeviceResolve))?,
                    };
                    let client: IAudioClient = device
                        .Activate(CLSCTX_ALL, None)
                        .map_err(|e| CaptureError::open(e, ShareWasapiOpenStage::ClientActivate))?;
                    let mix = client
                        .GetMixFormat()
                        .map_err(|e| CaptureError::open(e, ShareWasapiOpenStage::MixFormat))?;
                    let Some(format) = parse_format(mix) else {
                        CoTaskMemFree(Some(mix as *const _));
                        return Err(CaptureError::open(
                            windows::core::Error::from_win32(),
                            ShareWasapiOpenStage::MixFormat,
                        ));
                    };
                    Ok(ActivatedClient {
                        client,
                        format,
                        pair_start: 0,
                        flags: AUDCLNT_STREAMFLAGS_LOOPBACK | event_flag,
                        format_ptr: mix,
                        free_ptr: Some(mix),
                        _owned_format: None,
                    })
                }
            }
        }
    };
    if event_callback {
        let activated = activate()?;
        if try_low_latency_stream(&activated) {
            return Ok(activated.finish());
        }
        drop(activated.finish());
    }
    let activated = activate()?;
    let init = unsafe {
        activated.client.Initialize(
            AUDCLNT_SHAREMODE_SHARED,
            activated.flags,
            // 20 ms buffer = 2 shared periods of headroom. Buffer
            // duration is headroom, not standing latency: packets
            // are period-sized and drained on the event.
            200_000,
            0,
            activated.format_ptr,
            None,
        )
    };
    let opened = activated.finish();
    init.map_err(|e| CaptureError::open(e, ShareWasapiOpenStage::StreamInitialize))?;
    Ok(opened)
}

pub fn run_capture(
    kind: CaptureKind,
    ring: Arc<Ring>,
    events: EventSink,
    source_name: &str,
    stop: Arc<AtomicBool>,
) {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    }
    // MMCSS "Pro Audio": capture wakeups must not queue behind UI /
    // DAW background work; scheduling delay here is directly
    // audible as ring underrun or added standing latency.
    let mut mmcss_index = 0u32;
    let mmcss = unsafe {
        AvSetMmThreadCharacteristicsW(windows::core::w!("Pro Audio"), &mut mmcss_index).ok()
    };
    // ProcessLoopback only: snapshot the target identity for
    // this generation. A refusal here is terminal (report
    // once, capture nothing, end the thread): retrying could
    // only succeed by capturing whatever later reuses the pid.
    let mut process_identity = None;
    if let CaptureKind::ProcessLoopback { target_process_id } = kind {
        match snapshot_process_identity(target_process_id) {
            Ok(identity) => process_identity = Some(identity),
            Err(refusal) => {
                // Terminal: end the thread (reaped by the
                // engine loop) instead of parking in
                // wait-for-stop, which read as a live /
                // established capture and held suppression
                // and direct-live over a dead capture.
                ring.set_terminal(TerminalCause::Refusal);
                if source_name == "audio-share" {
                    record_share_wasapi_open_failure(
                        ShareWasapiOpenStage::TargetIdentity,
                        None,
                    );
                }
                emit_target_refusal(&events, source_name, &refusal, Some(ShareWasapiOpenStage::TargetIdentity));
                if let Some(handle) = mmcss {
                    unsafe {
                        let _ = AvRevertMmThreadCharacteristics(handle);
                    }
                }
                unsafe {
                    CoUninitialize();
                }
                return;
            }
        }
    }
    let mut backoff_ms = CAPTURE_REOPEN_BACKOFF_FLOOR_MS;
    let mut last_error_message = String::new();
    // Announce recovery on the first healthy packet of this
    // capture instance even when THIS thread never errored:
    // a device change rebuilds captures, and main may still
    // hold the previous device's fixed-input error (explicit
    // no-send) that only this announcement clears.
    let mut health = CaptureHealthAnnouncer::new();
    while !stop.load(Ordering::SeqCst) {
        let started = std::time::Instant::now();
        // Opening until the first packet: the stall tracker's
        // start grace bounds a wedged open. A failure below
        // switches to Retrying (named classified error +
        // capped backoff), which freezes that deadline so a
        // legitimate device-invalidation / exclusive-mode
        // re-open never faults as a generic stall.
        ring.set_activity(CaptureActivity::Opening);
        match capture_once(&kind, process_identity.as_ref(), &ring, &stop, &events, source_name, &mut last_error_message, &mut health) {
            Ok(()) => break, // stopped cleanly
            Err(error @ CaptureError::Terminal { .. }) => {
                let CaptureError::Terminal { refusal, .. } = &error else { unreachable!() };
                if source_name == "audio-share" {
                    if let Some(stage) = error.open_stage() {
                        record_share_wasapi_open_failure(stage, None);
                    }
                }
                // Target exited / pid reused / identity lost /
                // own tree: stop with the named error instead
                // of retrying the bare pid (which could only
                // capture the wrong app) or falling back to
                // the default output. The thread ENDS here
                // (terminal activity, reaped by the engine
                // loop, spawn backoff owns any retry): parking
                // in wait-for-stop read as live/established
                // and held suppression + direct-live over a
                // capture delivering 0 frames.
                ring.set_terminal(TerminalCause::Refusal);
                health.on_error();
                if !stop.load(Ordering::SeqCst) {
                    emit_target_refusal(&events, source_name, refusal, error.open_stage());
                }
                break;
            }
            Err(CaptureError::Windows { error, open_stage }) => {
                if source_name == "audio-share" {
                    if let Some(stage) = open_stage {
                        record_share_wasapi_open_failure(stage, Some(error.code().0));
                    }
                }
                ring.set_activity(CaptureActivity::Retrying);
                health.on_error();
                if stop.load(Ordering::SeqCst) {
                    break;
                }
                // A capture that ran healthily for a sustained
                // stretch (e.g. DAW changed the device rate)
                // restarts backoff from the floor. The 10 s
                // session sustain exceeds the 5 s backoff cap,
                // so a brief healthy blip before failing keeps
                // (and grows) the backoff — the same discipline
                // as zombie respawn / share spawn / Linux
                // re-open, never an instant-established clear.
                if started.elapsed() > std::time::Duration::from_secs(10) {
                    backoff_ms = CAPTURE_REOPEN_BACKOFF_FLOOR_MS;
                }
                let (stage, guidance) = classify_capture_error(&error);
                let message = format!(
                    "capture '{source_name}' failed (stage={stage}, {error}): {guidance}"
                );
                // De-duplicate: a DAW holding the device exclusively
                // must not flood the UI/log every retry.
                if message != last_error_message {
                    last_error_message = message.clone();
                    events(serde_json::json!({
                        "type": "error",
                        "source": source_name,
                        // stage = classified error kind;
                        // openStage = WASAPI open stage that
                        // failed (null after stream start);
                        // errorCode = HRESULT. All three are
                        // label-shaped: main retains them so
                        // the debug copy names the failure
                        // without the free-text message.
                        "stage": stage,
                        "openStage": open_stage.map(|stage| stage.as_str()),
                        "errorCode": format!("0x{:08x}", error.code().0 as u32),
                        "message": message,
                    }));
                }
                let mut waited = 0;
                while waited < backoff_ms && !stop.load(Ordering::SeqCst) {
                    std::thread::sleep(std::time::Duration::from_millis(25));
                    waited += 25;
                }
                backoff_ms = (backoff_ms * 2).min(CAPTURE_REOPEN_BACKOFF_CAP_MS);
            }
        }
    }
    if let Some(handle) = mmcss {
        unsafe {
            let _ = AvRevertMmThreadCharacteristics(handle);
        }
    }
    unsafe {
        CoUninitialize();
    }
}

fn capture_once(
    kind: &CaptureKind,
    identity: Option<&ProcessIdentity>,
    ring: &Arc<Ring>,
    stop: &Arc<AtomicBool>,
    events: &EventSink,
    source_name: &str,
    last_error_message: &mut String,
    health: &mut CaptureHealthAnnouncer,
) -> CaptureResult<()> {
    // Event-driven capture leaves CPU to a running DAW; if the event
    // handle cannot be wired, fall back to polling on a fresh client
    // rather than failing the path.
    let event_handle = unsafe { CreateEventW(None, false, false, None) }.ok();
    let (client, format, pair_start, event_handle) = match event_handle {
        Some(handle) => {
            let (client, format, pair_start) = open_client(kind, identity, true)?;
            match unsafe { client.SetEventHandle(handle) } {
                Ok(()) => (client, format, pair_start, Some(handle)),
                Err(_) => {
                    unsafe {
                        let _ = windows::Win32::Foundation::CloseHandle(handle);
                    }
                    drop(client);
                    // Fresh client for polling: open_client
                    // revalidates the target identity again
                    // before this second activation.
                    let (client, format, pair_start) = open_client(kind, identity, false)?;
                    (client, format, pair_start, None)
                }
            }
        }
        None => {
            let (client, format, pair_start) = open_client(kind, identity, false)?;
            (client, format, pair_start, None)
        }
    };
    unsafe {
        let capture: IAudioCaptureClient = client
            .GetService()
            .map_err(|e| CaptureError::open(e, ShareWasapiOpenStage::CaptureService))?;
        client
            .Start()
            .map_err(|e| CaptureError::open(e, ShareWasapiOpenStage::StreamStart))?;
        // Stream started: established even before the first
        // packet (silent process loopback delivers none).
        ring.set_activity(CaptureActivity::Opened);
        let mut resampler = Resampler::new(format.sample_rate);
        // Clock-drift correction: target 5 ms trough ring fill
        // (~7.5-10 ms mean standing latency; was 10 ms trough /
        // ~15 ms mean). The capture clock and the
        // engine tick drift apart; without this the ring
        // periodically drops or zero-fills (clicks).
        let mut drift = DriftController::new(CAPTURE_RING_TARGET_FRAMES);
        let mut raw: Vec<f32> = Vec::with_capacity(8192);
        let mut resampled: Vec<f32> = Vec::with_capacity(8192);
        let result = (|| -> CaptureResult<()> {
            // Target watch (ProcessLoopback only, mirrors the
            // Linux 1 s validator): a target that exits may
            // leave this stream delivering silence instead of
            // erroring, so the retry loop alone would never
            // revalidate and the exit would never be named.
            // The open above already validated; first tick is
            // 1 s in. A refusal ends the session terminally.
            // Unlike Linux (pw-dump subprocess, own thread) the
            // check is a few syscalls plus a process-table
            // snapshot once a second, so it runs in-loop.
            let mut last_identity_check = std::time::Instant::now();
            while !stop.load(Ordering::SeqCst) {
                if let Some(identity) = identity {
                    if last_identity_check.elapsed() >= std::time::Duration::from_secs(1) {
                        check_process_identity(identity).map_err(|refusal| CaptureError::Terminal {
                            refusal,
                            open_stage: None,
                        })?;
                        last_identity_check = std::time::Instant::now();
                    }
                }
                let mut packet_frames = capture.GetNextPacketSize()?;
                if packet_frames == 0 {
                    match event_handle {
                        Some(handle) => {
                            WaitForSingleObject(handle, 100);
                        }
                        None => std::thread::sleep(std::time::Duration::from_millis(2)),
                    }
                    continue;
                }
                while packet_frames > 0 {
                    let mut data: *mut u8 = std::ptr::null_mut();
                    let mut frames: u32 = 0;
                    let mut flags: u32 = 0;
                    capture.GetBuffer(&mut data, &mut frames, &mut flags, None, None)?;
                    if frames > 0 {
                        // First real packet of this healthy run:
                        // announce recovery unconditionally (once
                        // per run). Gating this on this thread's
                        // own error history left a rebuilt capture
                        // (device change) unable to clear the
                        // previous device's error in main, so the
                        // fixed track stayed explicit no-send
                        // while the new device delivered audio.
                        last_error_message.clear();
                        ring.set_activity(CaptureActivity::Running);
                        if health.on_healthy() {
                            emit_capture_recovered(events, source_name);
                        }
                    }
                    if frames > 0 {
                        if flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0 {
                            raw.clear();
                            raw.resize(frames as usize * format.channels, 0.0);
                        } else {
                            convert(data, frames as usize, &format, &mut raw);
                        }
                        resampled.clear();
                        resampler.set_drift_ppm(drift.update(ring.fill_frames()));
                        resampler.process(&raw, format.channels, pair_start, &mut resampled);
                        if !resampled.is_empty() {
                            ring.push(&resampled);
                            // Bound standing latency: after any
                            // stall the backlog is dropped oldest-
                            // first instead of played out late for
                            // the rest of the call. Large-period
                            // devices keep 2 packets of headroom.
                            let packet_frames = resampled.len() / 2;
                            ring.trim_to_frames(CAPTURE_RING_TRIM_FRAMES.max(packet_frames * 2));
                        }
                    }
                    capture.ReleaseBuffer(frames)?;
                    packet_frames = capture.GetNextPacketSize()?;
                }
            }
            Ok(())
        })();
        let _ = client.Stop();
        if let Some(handle) = event_handle {
            let _ = windows::Win32::Foundation::CloseHandle(handle);
        }
        result
    }
}

/// Current default render endpoint id (eConsole), in the same
/// id space as enumerated render candidates. None when COM
/// cannot prove it.
pub fn default_render_endpoint_id() -> Option<String> {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let enumerator: IMMDeviceEnumerator =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).ok()?;
        let device = enumerator.GetDefaultAudioEndpoint(eRender, eConsole).ok()?;
        let id = device.GetId().ok()?.to_string().ok()?;
        if id.is_empty() { None } else { Some(id) }
    }
}

/// Enumerate WASAPI capture + render endpoints and running processes as
/// JSON, so the UI can offer outputs and apps as mixer inputs (the
/// capture-only list made DAW outputs unselectable). Friendly names come
/// from the endpoint property store; ids are real WASAPI endpoint ids
/// usable with GetDevice. Processes carry parent pid so Electron can
/// exclude Fluxer's own tree. Failures degrade to empty lists + error.
pub fn list_audio_json() -> serde_json::Value {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    }
    let mut error: Option<String> = None;
    let mut endpoints = |flow: EDataFlow| -> Vec<serde_json::Value> {
        let mut out = Vec::new();
        unsafe {
            let enumerator: std::result::Result<IMMDeviceEnumerator, _> =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL);
            let enumerator = match enumerator {
                Ok(e) => e,
                Err(e) => {
                    error = Some(format!("device enumerator failed: {e}"));
                    return out;
                }
            };
            let default_id = enumerator
                .GetDefaultAudioEndpoint(flow, eConsole)
                .and_then(|device| device.GetId())
                .map(|id| id.to_string().unwrap_or_default())
                .unwrap_or_default();
            if let Ok(collection) = enumerator.EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE) {
                let count = collection.GetCount().unwrap_or(0);
                for index in 0..count {
                    let Ok(device) = collection.Item(index) else { continue };
                    let id = device
                        .GetId()
                        .map(|id| id.to_string().unwrap_or_default())
                        .unwrap_or_default();
                    if id.is_empty() {
                        continue;
                    }
                    let name = device
                        .OpenPropertyStore(windows::Win32::System::Com::STGM_READ)
                        .and_then(|store| {
                            store.GetValue(
                                &windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName,
                            )
                        })
                        .map(|value| format!("{value}"))
                        .unwrap_or_else(|_| id.clone());
                    let (channels, sample_rate) = device
                        .Activate::<IAudioClient>(CLSCTX_ALL, None)
                        .and_then(|client| client.GetMixFormat())
                        .map(|mix| {
                            let parsed = parse_format(mix);
                            CoTaskMemFree(Some(mix as *const _));
                            parsed.map(|f| (f.channels, f.sample_rate)).unwrap_or((2, 0))
                        })
                        .unwrap_or((2, 0));
                    out.push(serde_json::json!({
                        "id": id,
                        "name": name,
                        "channels": channels,
                        "sampleRate": sample_rate,
                        "isDefault": id == default_id,
                    }));
                }
            }
        }
        out
    };
    let capture = endpoints(eCapture);
    let render = endpoints(eRender);
    let processes = list_processes_json();
    unsafe {
        CoUninitialize();
    }
    serde_json::json!({
        "capture": capture,
        "render": render,
        "processes": processes,
        "error": error,
    })
}

fn list_processes_json() -> Vec<serde_json::Value> {
    list_processes()
        .iter()
        .map(|proc| serde_json::json!({
            "pid": proc.pid,
            "parentPid": proc.parent_pid,
            "name": proc.name,
        }))
        .collect()
}

/// Live process table for process-loopback target validation
/// (own-tree / ancestor / PID-reuse checks in config.rs).
pub fn list_processes() -> Vec<ProcessInfo> {
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    let mut out = Vec::new();
    unsafe {
        let Ok(snapshot) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
            return out;
        };
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        if Process32FirstW(snapshot, &mut entry).is_ok() {
            loop {
                let name_len = entry
                    .szExeFile
                    .iter()
                    .position(|c| *c == 0)
                    .unwrap_or(entry.szExeFile.len());
                let name = String::from_utf16_lossy(&entry.szExeFile[..name_len]);
                if entry.th32ProcessID != 0 && !name.is_empty() {
                    out.push(ProcessInfo {
                        pid: entry.th32ProcessID,
                        parent_pid: entry.th32ParentProcessID,
                        name,
                        aliases: Vec::new(),
                    });
                }
                if Process32NextW(snapshot, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = windows::Win32::Foundation::CloseHandle(snapshot);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn identity(pid: u32, creation_time: u64, image_name: &str) -> ProcessIdentity {
        ProcessIdentity {
            pid,
            creation_time,
            image_name: image_name.to_string(),
        }
    }

    #[test]
    fn identity_mismatch_distinguishes_same_process_from_pid_reuse() {
        let snapshot = identity(4242, 133_000_000_000_000_000, "DAW.exe");
        // Same process: creation time equal, image name equal
        // up to case (Win32 image names are case-insensitive).
        assert!(identity_mismatch(
            &snapshot,
            &identity(4242, 133_000_000_000_000_000, "daw.EXE")
        )
        .is_none());
        // Pid reused by a different app: named refusal naming
        // both the reuser and the selected app.
        let refusal = identity_mismatch(
            &snapshot,
            &identity(4242, 133_000_000_100_000_000, "browser.exe"),
        )
        .expect("creation-time mismatch must refuse");
        assert_eq!(refusal.stage, "target-pid-reused");
        assert!(refusal.message.contains("browser.exe"), "{}", refusal.message);
        assert!(refusal.message.contains("DAW.exe"), "{}", refusal.message);
        assert!(refusal.message.contains("reselect"), "{}", refusal.message);
        // Same creation time but a different image name is
        // still a mismatch, never captured on one field alone.
        let refusal = identity_mismatch(
            &snapshot,
            &identity(4242, 133_000_000_000_000_000, "other.exe"),
        )
        .expect("image-name mismatch must refuse");
        assert_eq!(refusal.stage, "target-pid-reused");
    }

    #[test]
    fn image_basename_strips_path_and_control_characters() {
        assert_eq!(
            image_basename(r"C:\Program Files\DAW\DAW.exe"),
            "DAW.exe"
        );
        assert_eq!(image_basename("C:/Apps/player.exe"), "player.exe");
        assert_eq!(image_basename("player.exe"), "player.exe");
        assert_eq!(image_basename(r"C:\Apps\evil\u{7}.exe"), "evil.exe");
        assert_eq!(image_basename(""), "");
    }

    #[test]
    fn own_tree_covers_self_ancestors_and_descendants_only() {
        let proc = |pid: u32, parent_pid: u32| ProcessInfo {
            pid,
            parent_pid,
            name: format!("p{pid}.exe"),
            aliases: Vec::new(),
        };
        // Engine 100 under Electron 50; helper 101 under the
        // engine; unrelated app 200 under explorer 10.
        let processes = vec![
            proc(50, 10),
            proc(100, 50),
            proc(101, 100),
            proc(200, 10),
            proc(10, 0),
        ];
        assert!(is_own_tree_with(100, 100, &processes));
        assert!(is_own_tree_with(50, 100, &processes));
        assert!(is_own_tree_with(101, 100, &processes));
        assert!(!is_own_tree_with(200, 100, &processes));
        // Parent-link cycles terminate instead of looping.
        let cyclic = vec![proc(300, 301), proc(301, 300), proc(100, 50)];
        assert!(!is_own_tree_with(300, 100, &cyclic));
    }
}
