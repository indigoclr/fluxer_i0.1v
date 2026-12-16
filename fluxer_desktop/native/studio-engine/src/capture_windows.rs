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
    emit_capture_recovered, CaptureActivity, CaptureHealthAnnouncer, CaptureKind, EventSink,
    Ring, CAPTURE_RING_TARGET_FRAMES, CAPTURE_RING_TRIM_FRAMES,
};
use crate::config::ProcessInfo;
use crate::dsp::{DriftController, Resampler};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use windows::core::{Interface, Result as WinResult, GUID, HRESULT, HSTRING, PROPVARIANT};
use windows::Win32::Media::Audio::*;
use windows::Win32::Media::Multimedia::KSDATAFORMAT_SUBTYPE_IEEE_FLOAT;
const WAVE_FORMAT_PCM: u16 = 0x0001;
const WAVE_FORMAT_IEEE_FLOAT: u16 = 0x0003;
const WAVE_FORMAT_EXTENSIBLE: u16 = 0xFFFE;
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED};
use windows::Win32::System::Threading::{
    AvRevertMmThreadCharacteristics, AvSetMmThreadCharacteristicsW, CreateEventW, WaitForSingleObject,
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

fn open_client(kind: &CaptureKind, event_callback: bool) -> WinResult<(IAudioClient, Format, usize)> {
    let event_flag = if event_callback { AUDCLNT_STREAMFLAGS_EVENTCALLBACK } else { 0 };
    // Activation is repeatable: a failed low-latency attempt leaves
    // the client unusable, so the classic path activates afresh.
    let activate = || -> WinResult<ActivatedClient> {
        unsafe {
            match kind {
                CaptureKind::ProcessLoopback { target_process_id } => {
                    let client = activate_process_loopback(*target_process_id)?;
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
                        CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
                    let device = match device_id {
                        Some(id) => enumerator.GetDevice(&HSTRING::from(id.as_str()))?,
                        None => enumerator.GetDefaultAudioEndpoint(eCapture, eConsole)?,
                    };
                    let client: IAudioClient = device.Activate(CLSCTX_ALL, None)?;
                    let mix = client.GetMixFormat()?;
                    let Some(format) = parse_format(mix) else {
                        CoTaskMemFree(Some(mix as *const _));
                        return Err(windows::core::Error::from_win32());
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
                        CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
                    let device = match device_id {
                        Some(id) => enumerator.GetDevice(&HSTRING::from(id.as_str()))?,
                        None => enumerator.GetDefaultAudioEndpoint(eRender, eConsole)?,
                    };
                    let client: IAudioClient = device.Activate(CLSCTX_ALL, None)?;
                    let mix = client.GetMixFormat()?;
                    let Some(format) = parse_format(mix) else {
                        CoTaskMemFree(Some(mix as *const _));
                        return Err(windows::core::Error::from_win32());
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
    init?;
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
    let mut backoff_ms = 250u64;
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
        match capture_once(&kind, &ring, &stop, &events, source_name, &mut last_error_message, &mut health) {
            Ok(()) => break, // stopped cleanly
            Err(error) => {
                ring.set_activity(CaptureActivity::Retrying);
                health.on_error();
                if stop.load(Ordering::SeqCst) {
                    break;
                }
                // A capture that ran healthily (e.g. DAW changed the
                // device rate) restarts backoff from the floor.
                if started.elapsed() > std::time::Duration::from_secs(10) {
                    backoff_ms = 250;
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
                        "stage": stage,
                        "message": message,
                    }));
                }
                let mut waited = 0;
                while waited < backoff_ms && !stop.load(Ordering::SeqCst) {
                    std::thread::sleep(std::time::Duration::from_millis(25));
                    waited += 25;
                }
                backoff_ms = (backoff_ms * 2).min(5000);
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
    ring: &Arc<Ring>,
    stop: &Arc<AtomicBool>,
    events: &EventSink,
    source_name: &str,
    last_error_message: &mut String,
    health: &mut CaptureHealthAnnouncer,
) -> WinResult<()> {
    // Event-driven capture leaves CPU to a running DAW; if the event
    // handle cannot be wired, fall back to polling on a fresh client
    // rather than failing the path.
    let event_handle = unsafe { CreateEventW(None, false, false, None) }.ok();
    let (client, format, pair_start, event_handle) = match event_handle {
        Some(handle) => {
            let (client, format, pair_start) = open_client(kind, true)?;
            match unsafe { client.SetEventHandle(handle) } {
                Ok(()) => (client, format, pair_start, Some(handle)),
                Err(_) => {
                    unsafe {
                        let _ = windows::Win32::Foundation::CloseHandle(handle);
                    }
                    drop(client);
                    let (client, format, pair_start) = open_client(kind, false)?;
                    (client, format, pair_start, None)
                }
            }
        }
        None => {
            let (client, format, pair_start) = open_client(kind, false)?;
            (client, format, pair_start, None)
        }
    };
    unsafe {
        let capture: IAudioCaptureClient = client.GetService()?;
        client.Start()?;
        let mut resampler = Resampler::new(format.sample_rate);
        // Clock-drift correction: target 5 ms trough ring fill
        // (~7.5-10 ms mean standing latency; was 10 ms trough /
        // ~15 ms mean). The capture clock and the
        // engine tick drift apart; without this the ring
        // periodically drops or zero-fills (clicks).
        let mut drift = DriftController::new(CAPTURE_RING_TARGET_FRAMES);
        let mut raw: Vec<f32> = Vec::with_capacity(8192);
        let mut resampled: Vec<f32> = Vec::with_capacity(8192);
        let result = (|| -> WinResult<()> {
            while !stop.load(Ordering::SeqCst) {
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
