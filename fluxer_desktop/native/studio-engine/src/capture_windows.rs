// SPDX-License-Identifier: AGPL-3.0-or-later
//! WASAPI capture (Windows only).
//!
//! - Endpoint capture: microphone or audio-interface loopback input pair
//!   (the supported path for ASIO-output DAWs; silence is reported, never
//!   faked).
//! - Render loopback: default output device loopback (system audio).
//! - Process loopback: ActivateAudioInterfaceAsync with
//!   AUDIOCLIENT_ACTIVATION_PARAMS. Include-tree captures one app incl.
//!   children; exclude-tree captures everything except Fluxer's own
//!   process tree so the other party's voice is never echoed back.
//!
//! Device invalidation / format change: the loop tears down and
//! re-initializes with backoff, following the new device rate through
//! the resampler. No virtual device, driver, admin rights or registry.

#![cfg(windows)]

use crate::capture::{CaptureKind, EventSink, Ring};
use crate::dsp::{DriftController, Resampler};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use windows::core::{Interface, Result as WinResult, GUID, HRESULT, HSTRING, PCWSTR, PROPVARIANT};
use windows::Win32::Foundation::HANDLE;
use windows::Win32::Media::Audio::*;
use windows::Win32::Media::Multimedia::KSDATAFORMAT_SUBTYPE_IEEE_FLOAT;
const WAVE_FORMAT_PCM: u16 = 0x0001;
const WAVE_FORMAT_IEEE_FLOAT: u16 = 0x0003;
const WAVE_FORMAT_EXTENSIBLE: u16 = 0xFFFE;
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED};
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

fn activate_process_loopback(target_process_id: u32, exclude_tree: bool) -> WinResult<IAudioClient> {
    let mut params = AUDIOCLIENT_ACTIVATION_PARAMS {
        ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
        Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 {
            ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                TargetProcessId: target_process_id,
                ProcessLoopbackMode: if exclude_tree {
                    PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE
                } else {
                    PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE
                },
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

fn open_client(kind: &CaptureKind) -> WinResult<(IAudioClient, Format, usize)> {
    unsafe {
        match kind {
            CaptureKind::ProcessLoopback { target_process_id, exclude_tree } => {
                let client = activate_process_loopback(*target_process_id, *exclude_tree)?;
                // Process loopback has no mix format; request 48 kHz float stereo.
                let format = WAVEFORMATEX {
                    wFormatTag: WAVE_FORMAT_IEEE_FLOAT,
                    nChannels: 2,
                    nSamplesPerSec: 48_000,
                    nAvgBytesPerSec: 48_000 * 8,
                    nBlockAlign: 8,
                    wBitsPerSample: 32,
                    cbSize: 0,
                };
                client.Initialize(
                    AUDCLNT_SHAREMODE_SHARED,
                    AUDCLNT_STREAMFLAGS_LOOPBACK,
                    200_000,
                    0,
                    &format,
                    None,
                )?;
                Ok((
                    client,
                    Format { channels: 2, sample_rate: 48_000, bits: 32, is_float: true, block_align: 8 },
                    0,
                ))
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
                let format = parse_format(mix).ok_or_else(windows::core::Error::from_win32)?;
                let init = client.Initialize(AUDCLNT_SHAREMODE_SHARED, 0, 0, 0, mix, None);
                CoTaskMemFree(Some(mix as *const _));
                init?;
                Ok((client, format, *channel_pair_start))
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
                let format = parse_format(mix).ok_or_else(windows::core::Error::from_win32)?;
                let init = client.Initialize(
                    AUDCLNT_SHAREMODE_SHARED,
                    AUDCLNT_STREAMFLAGS_LOOPBACK,
                    0,
                    0,
                    mix,
                    None,
                );
                CoTaskMemFree(Some(mix as *const _));
                init?;
                Ok((client, format, 0))
            }
        }
    }
}

pub fn run_capture(
    kind: CaptureKind,
    ring: Arc<Ring>,
    events: EventSink,
    source_name: &'static str,
    stop: Arc<AtomicBool>,
) {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    }
    let mut backoff_ms = 250u64;
    while !stop.load(Ordering::SeqCst) {
        match capture_once(&kind, &ring, &stop) {
            Ok(()) => break, // stopped cleanly
            Err(error) => {
                if stop.load(Ordering::SeqCst) {
                    break;
                }
                events(serde_json::json!({
                    "type": "error",
                    "message": format!("capture '{source_name}' failed ({error}); retrying — check device / ASIO blind spot"),
                }));
                // Reinit with backoff: follows device/rate changes.
                let mut waited = 0;
                while waited < backoff_ms && !stop.load(Ordering::SeqCst) {
                    std::thread::sleep(std::time::Duration::from_millis(25));
                    waited += 25;
                }
                backoff_ms = (backoff_ms * 2).min(5000);
            }
        }
    }
    unsafe {
        CoUninitialize();
    }
}

fn capture_once(kind: &CaptureKind, ring: &Arc<Ring>, stop: &Arc<AtomicBool>) -> WinResult<()> {
    let (client, format, pair_start) = open_client(kind)?;
    unsafe {
        let capture: IAudioCaptureClient = client.GetService()?;
        client.Start()?;
        let mut resampler = Resampler::new(format.sample_rate);
        // Clock-drift correction: target ~20 ms of ring fill. The
        // capture clock and the engine tick drift apart; without
        // this the ring periodically drops or zero-fills (clicks).
        let mut drift = DriftController::new(960);
        let mut raw: Vec<f32> = Vec::with_capacity(8192);
        let mut resampled: Vec<f32> = Vec::with_capacity(8192);
        let result = (|| -> WinResult<()> {
            while !stop.load(Ordering::SeqCst) {
                let mut packet_frames = capture.GetNextPacketSize()?;
                if packet_frames == 0 {
                    std::thread::sleep(std::time::Duration::from_millis(2));
                    continue;
                }
                while packet_frames > 0 {
                    let mut data: *mut u8 = std::ptr::null_mut();
                    let mut frames: u32 = 0;
                    let mut flags: u32 = 0;
                    capture.GetBuffer(&mut data, &mut frames, &mut flags, None, None)?;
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
                        }
                    }
                    capture.ReleaseBuffer(frames)?;
                    packet_frames = capture.GetNextPacketSize()?;
                }
            }
            Ok(())
        })();
        let _ = client.Stop();
        result
    }
}

// Keep HANDLE/PCWSTR referenced for feature completeness checks.
#[allow(dead_code)]
fn _unused(_: HANDLE, _: PCWSTR) {}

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
                    let channels = device
                        .Activate::<IAudioClient>(CLSCTX_ALL, None)
                        .and_then(|client| client.GetMixFormat())
                        .map(|mix| {
                            let channels = parse_format(mix).map(|f| f.channels).unwrap_or(2);
                            CoTaskMemFree(Some(mix as *const _));
                            channels
                        })
                        .unwrap_or(2);
                    out.push(serde_json::json!({
                        "id": id,
                        "name": name,
                        "channels": channels,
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
                    out.push(serde_json::json!({
                        "pid": entry.th32ProcessID,
                        "parentPid": entry.th32ParentProcessID,
                        "name": name,
                    }));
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
