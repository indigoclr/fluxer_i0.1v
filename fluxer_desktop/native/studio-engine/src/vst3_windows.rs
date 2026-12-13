// SPDX-License-Identifier: AGPL-3.0-or-later
//! VST3 hosting on Windows via raw COM (no SDK vendored; interface
//! layouts follow the Steinberg VST3 SDK 3.8 headers, MIT).
//!
//! Lifecycle per slot: LoadLibrary -> GetPluginFactory -> enumerate
//! classes -> createInstance(IComponent) -> initialize -> bus
//! arrangement (stereo) -> activateBus -> setupProcessing(48 kHz) ->
//! setProcessing(true) -> process blocks -> getLatencySamples.
//! Editor: IEditController::createView("editor") attached to a floating
//! Win32 window owned by this engine process.
//!
//! Any failure fails only that slot (dry bypass). A hard crash takes
//! down this engine process only; Electron restarts it and blacklists
//! the offending slot. Unverified on real plugins until Windows
//! real-device acceptance (SPEC §6).

#![cfg(windows)]
#![allow(non_snake_case, dead_code)]

use crate::config::SlotConfig;
use crate::vst3::LoadedPlugin;
use std::ffi::{c_char, c_void, OsStr};
use std::os::windows::ffi::OsStrExt;
use windows::core::GUID;
use windows::Win32::Foundation::{FreeLibrary, HINSTANCE, HMODULE, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};
use windows::Win32::UI::WindowsAndMessaging::*;

type Tresult = i32;
const K_RESULT_OK: Tresult = 0;
type Tuid = [u8; 16];

fn guid_bytes(data1: u32, data2: u16, data3: u16, data4: [u8; 8]) -> Tuid {
    // VST3 TUID layout: first three fields big-endian (FUID::toTUID).
    let mut out = [0u8; 16];
    out[0..4].copy_from_slice(&data1.to_be_bytes());
    out[4..6].copy_from_slice(&data2.to_be_bytes());
    out[6..8].copy_from_slice(&data3.to_be_bytes());
    out[8..16].copy_from_slice(&data4);
    out
}

fn iid_funknown() -> Tuid {
    guid_bytes(0x00000000, 0x0000, 0x0000, [0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46])
}
fn factory_iid() -> Tuid {
    // IPluginFactory: 7A4D811C-5211-4A1F-AED9-D2EE0B43BF9F
    guid_bytes(0x7A4D811C, 0x5211, 0x4A1F, [0xAE, 0xD9, 0xD2, 0xEE, 0x0B, 0x43, 0xBF, 0x9F])
}
fn iid_icomponent() -> Tuid {
    // IComponent: DECLARE_CLASS_IID (ivstcomponent.h)
    // 0xE831FF31, 0xF2D54301, 0x928EBBEE, 0x25697802
    guid_bytes(0xE831FF31, 0xF2D5, 0x4301, [0x92, 0x8E, 0xBB, 0xEE, 0x25, 0x69, 0x78, 0x02])
}
fn iid_iaudio_processor() -> Tuid {
    // IAudioProcessor: DECLARE_CLASS_IID (ivstaudioprocessor.h, verified 2026-12-14)
    // 0x42043F99, 0xB7DA453C, 0xA569E79D, 0x9AAEC33D
    guid_bytes(0x42043F99, 0xB7DA, 0x453C, [0xA5, 0x69, 0xE7, 0x9D, 0x9A, 0xAE, 0xC3, 0x3D])
}
fn iid_iedit_controller() -> Tuid {
    // IEditController: DECLARE_CLASS_IID (ivsteditcontroller.h, verified 2026-12-14)
    // 0xDCD7BBE3, 0x7742448D, 0xA874AACC, 0x979C759E
    guid_bytes(0xDCD7BBE3, 0x7742, 0x448D, [0xA8, 0x74, 0xAA, 0xCC, 0x97, 0x9C, 0x75, 0x9E])
}
fn iid_iplug_view() -> Tuid {
    // IPlugView: DECLARE_CLASS_IID (iplugview.h, verified 2026-12-14)
    // 0x5BC32507, 0xD06049EA, 0xA6151B52, 0x2B755B29
    guid_bytes(0x5BC32507, 0xD060, 0x49EA, [0xA6, 0x15, 0x1B, 0x52, 0x2B, 0x75, 0x5B, 0x29])
}
fn iid_ibstream() -> Tuid {
    // IBStream: DECLARE_CLASS_IID (ibstream.h, verified 2026-12-14)
    // 0xC3BF6EA2, 0x30994752, 0x9B6BF990, 0x1EE33E9B
    guid_bytes(0xC3BF6EA2, 0x3099, 0x4752, [0x9B, 0x6B, 0xF9, 0x90, 0x1E, 0xE3, 0x3E, 0x9B])
}

#[repr(C)]
struct FUnknownVTable {
    query_interface: unsafe extern "system" fn(*mut c_void, *const Tuid, *mut *mut c_void) -> Tresult,
    add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
    release: unsafe extern "system" fn(*mut c_void) -> u32,
}

unsafe fn query_interface(obj: *mut c_void, iid: &Tuid) -> Option<*mut c_void> {
    if obj.is_null() {
        return None;
    }
    let vtable = &**(obj as *const *const FUnknownVTable);
    let mut out: *mut c_void = std::ptr::null_mut();
    let result = (vtable.query_interface)(obj, iid, &mut out);
    if result == K_RESULT_OK && !out.is_null() {
        Some(out)
    } else {
        None
    }
}

unsafe fn release(obj: *mut c_void) {
    if !obj.is_null() {
        let vtable = &**(obj as *const *const FUnknownVTable);
        (vtable.release)(obj);
    }
}

#[repr(C)]
struct PClassInfo {
    cid: Tuid,
    cardinality: i32,
    category: [c_char; 32],
    name: [c_char; 64],
}

#[repr(C)]
struct IPluginFactoryVTable {
    unknown: FUnknownVTable,
    get_factory_info: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
    count_classes: unsafe extern "system" fn(*mut c_void) -> i32,
    get_class_info: unsafe extern "system" fn(*mut c_void, i32, *mut PClassInfo) -> Tresult,
    create_instance:
        unsafe extern "system" fn(*mut c_void, *const Tuid, *const Tuid, *mut *mut c_void) -> Tresult,
}

#[repr(C)]
struct IComponentVTable {
    unknown: FUnknownVTable,
    initialize: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
    terminate: unsafe extern "system" fn(*mut c_void) -> Tresult,
    get_controller_class_id: unsafe extern "system" fn(*mut c_void, *mut Tuid) -> Tresult,
    set_io_mode: unsafe extern "system" fn(*mut c_void, i32) -> Tresult,
    get_bus_count: unsafe extern "system" fn(*mut c_void, i32, i32) -> i32,
    get_bus_info: unsafe extern "system" fn(*mut c_void, i32, i32, i32, *mut c_void) -> Tresult,
    get_routing_info: unsafe extern "system" fn(*mut c_void, *mut c_void, *mut c_void) -> Tresult,
    activate_bus: unsafe extern "system" fn(*mut c_void, i32, i32, i32, u8) -> Tresult,
    set_active: unsafe extern "system" fn(*mut c_void, u8) -> Tresult,
    set_state: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
    get_state: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
}

#[repr(C)]
struct ProcessSetup {
    process_mode: i32,        // kRealtime = 0
    symbolic_sample_size: i32, // kSample32 = 0
    max_samples_per_block: i32,
    sample_rate: f64,
}

#[repr(C)]
struct AudioBusBuffers {
    num_channels: i32,
    silence_flags: u64,
    channel_buffers: *mut *mut f32,
}

#[repr(C)]
struct ProcessData {
    process_mode: i32,
    symbolic_sample_size: i32,
    num_samples: i32,
    num_inputs: i32,
    num_outputs: i32,
    inputs: *mut AudioBusBuffers,
    outputs: *mut AudioBusBuffers,
    input_parameter_changes: *mut c_void,
    output_parameter_changes: *mut c_void,
    input_events: *mut c_void,
    output_events: *mut c_void,
    process_context: *mut c_void,
}

#[repr(C)]
struct IAudioProcessorVTable {
    unknown: FUnknownVTable,
    set_bus_arrangements:
        unsafe extern "system" fn(*mut c_void, *mut u64, i32, *mut u64, i32) -> Tresult,
    get_bus_arrangement: unsafe extern "system" fn(*mut c_void, i32, i32, *mut u64) -> Tresult,
    can_process_sample_size: unsafe extern "system" fn(*mut c_void, i32) -> Tresult,
    get_latency_samples: unsafe extern "system" fn(*mut c_void) -> u32,
    setup_processing: unsafe extern "system" fn(*mut c_void, *mut ProcessSetup) -> Tresult,
    set_processing: unsafe extern "system" fn(*mut c_void, u8) -> Tresult,
    process: unsafe extern "system" fn(*mut c_void, *mut ProcessData) -> Tresult,
    get_tail_samples: unsafe extern "system" fn(*mut c_void) -> u32,
}

#[repr(C)]
struct IEditControllerVTable {
    unknown: FUnknownVTable,
    initialize: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
    terminate: unsafe extern "system" fn(*mut c_void) -> Tresult,
    set_component_state: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
    set_state: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
    get_state: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
    get_parameter_count: unsafe extern "system" fn(*mut c_void) -> i32,
    get_parameter_info: unsafe extern "system" fn(*mut c_void, i32, *mut c_void) -> Tresult,
    get_param_string_by_value:
        unsafe extern "system" fn(*mut c_void, u32, f64, *mut u16) -> Tresult,
    get_param_value_by_string:
        unsafe extern "system" fn(*mut c_void, u32, *mut u16, *mut f64) -> Tresult,
    normalized_param_to_plain: unsafe extern "system" fn(*mut c_void, u32, f64) -> f64,
    plain_param_to_normalized: unsafe extern "system" fn(*mut c_void, u32, f64) -> f64,
    get_param_normalized: unsafe extern "system" fn(*mut c_void, u32) -> f64,
    set_param_normalized: unsafe extern "system" fn(*mut c_void, u32, f64) -> Tresult,
    set_component_handler: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
    create_view: unsafe extern "system" fn(*mut c_void, *const c_char) -> *mut c_void,
}

#[repr(C)]
struct ViewRect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

#[repr(C)]
struct IPlugViewVTable {
    unknown: FUnknownVTable,
    is_platform_type_supported: unsafe extern "system" fn(*mut c_void, *const c_char) -> Tresult,
    attached: unsafe extern "system" fn(*mut c_void, *mut c_void, *const c_char) -> Tresult,
    removed: unsafe extern "system" fn(*mut c_void) -> Tresult,
    on_wheel: unsafe extern "system" fn(*mut c_void, f32) -> Tresult,
    on_key_down: unsafe extern "system" fn(*mut c_void, u16, i16, i16) -> Tresult,
    on_key_up: unsafe extern "system" fn(*mut c_void, u16, i16, i16) -> Tresult,
    get_size: unsafe extern "system" fn(*mut c_void, *mut ViewRect) -> Tresult,
    on_size: unsafe extern "system" fn(*mut c_void, *mut ViewRect) -> Tresult,
    on_focus: unsafe extern "system" fn(*mut c_void, u8) -> Tresult,
    set_frame: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
    can_resize: unsafe extern "system" fn(*mut c_void) -> Tresult,
    check_size_constraint: unsafe extern "system" fn(*mut c_void, *mut ViewRect) -> Tresult,
}

// Memory IBStream for state restore.
#[repr(C)]
struct IBStreamVTable {
    unknown: FUnknownVTable,
    read: unsafe extern "system" fn(*mut c_void, *mut c_void, i32, *mut i32) -> Tresult,
    write: unsafe extern "system" fn(*mut c_void, *mut c_void, i32, *mut i32) -> Tresult,
    seek: unsafe extern "system" fn(*mut c_void, i64, i32, *mut i64) -> Tresult,
    tell: unsafe extern "system" fn(*mut c_void, *mut i64) -> Tresult,
}

#[repr(C)]
struct MemoryStream {
    vtable: *const IBStreamVTable,
    data: Vec<u8>,
    position: usize,
    ref_count: u32,
}

unsafe extern "system" fn stream_qi(this: *mut c_void, iid: *const Tuid, out: *mut *mut c_void) -> Tresult {
    let iid = &*iid;
    if *iid == iid_funknown() || *iid == iid_ibstream() {
        *out = this;
        stream_add_ref(this);
        K_RESULT_OK
    } else {
        *out = std::ptr::null_mut();
        -1 // kNoInterface
    }
}
unsafe extern "system" fn stream_add_ref(this: *mut c_void) -> u32 {
    let stream = &mut *(this as *mut MemoryStream);
    stream.ref_count += 1;
    stream.ref_count
}
unsafe extern "system" fn stream_release(this: *mut c_void) -> u32 {
    let stream = &mut *(this as *mut MemoryStream);
    stream.ref_count = stream.ref_count.saturating_sub(1);
    let count = stream.ref_count;
    if count == 0 {
        drop(Box::from_raw(this as *mut MemoryStream));
    }
    count
}
unsafe extern "system" fn stream_read(
    this: *mut c_void,
    buffer: *mut c_void,
    num_bytes: i32,
    num_bytes_read: *mut i32,
) -> Tresult {
    let stream = &mut *(this as *mut MemoryStream);
    let available = stream.data.len().saturating_sub(stream.position);
    let take = available.min(num_bytes.max(0) as usize);
    std::ptr::copy_nonoverlapping(stream.data.as_ptr().add(stream.position), buffer as *mut u8, take);
    stream.position += take;
    if !num_bytes_read.is_null() {
        *num_bytes_read = take as i32;
    }
    K_RESULT_OK
}
unsafe extern "system" fn stream_write(
    this: *mut c_void,
    buffer: *mut c_void,
    num_bytes: i32,
    num_bytes_written: *mut i32,
) -> Tresult {
    let stream = &mut *(this as *mut MemoryStream);
    let bytes = std::slice::from_raw_parts(buffer as *const u8, num_bytes.max(0) as usize);
    if stream.position + bytes.len() > stream.data.len() {
        stream.data.resize(stream.position + bytes.len(), 0);
    }
    stream.data[stream.position..stream.position + bytes.len()].copy_from_slice(bytes);
    stream.position += bytes.len();
    if !num_bytes_written.is_null() {
        *num_bytes_written = bytes.len() as i32;
    }
    K_RESULT_OK
}
unsafe extern "system" fn stream_seek(
    this: *mut c_void,
    pos: i64,
    mode: i32,
    result: *mut i64,
) -> Tresult {
    let stream = &mut *(this as *mut MemoryStream);
    let base = match mode {
        0 => 0i64,                        // kIBSeekSet
        1 => stream.position as i64,      // kIBSeekCur
        _ => stream.data.len() as i64,    // kIBSeekEnd
    };
    stream.position = (base + pos).max(0) as usize;
    if !result.is_null() {
        *result = stream.position as i64;
    }
    K_RESULT_OK
}
unsafe extern "system" fn stream_tell(this: *mut c_void, pos: *mut i64) -> Tresult {
    let stream = &*(this as *const MemoryStream);
    if !pos.is_null() {
        *pos = stream.position as i64;
    }
    K_RESULT_OK
}

static STREAM_VTABLE: IBStreamVTable = IBStreamVTable {
    unknown: FUnknownVTable {
        query_interface: stream_qi,
        add_ref: stream_add_ref,
        release: stream_release,
    },
    read: stream_read,
    write: stream_write,
    seek: stream_seek,
    tell: stream_tell,
};

fn memory_stream(data: Vec<u8>) -> *mut c_void {
    Box::into_raw(Box::new(MemoryStream {
        vtable: &STREAM_VTABLE,
        data,
        position: 0,
        ref_count: 1,
    })) as *mut c_void
}

fn base64_decode(input: &str) -> Vec<u8> {
    let mut table = [255u8; 256];
    for (i, c) in b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
        .iter()
        .enumerate()
    {
        table[*c as usize] = i as u8;
    }
    let mut out = Vec::new();
    let mut acc: u32 = 0;
    let mut bits = 0;
    for byte in input.bytes() {
        if byte == b'=' {
            break;
        }
        let value = table[byte as usize];
        if value == 255 {
            continue;
        }
        acc = (acc << 6) | value as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    out
}

fn wide(text: &str) -> Vec<u16> {
    OsStr::new(text).encode_wide().chain(std::iter::once(0)).collect()
}

fn c_string(chars: &[c_char]) -> String {
    let bytes: Vec<u8> = chars.iter().take_while(|c| **c != 0).map(|c| *c as u8).collect();
    String::from_utf8_lossy(&bytes).into_owned()
}

fn tuid_to_hex(tuid: &Tuid) -> String {
    tuid.iter().map(|b| format!("{b:02X}")).collect()
}

struct Factory {
    module: HMODULE,
    factory: *mut c_void,
}

fn load_factory(path: &str) -> Result<Factory, String> {
    // .vst3 bundle on Windows: Contents/x86_64-win/<name>.vst3 (DLL).
    let dll_path = resolve_bundle_dll(path);
    unsafe {
        let module = LoadLibraryW(windows::core::PCWSTR(wide(&dll_path).as_ptr()))
            .map_err(|e| format!("LoadLibrary failed for {dll_path}: {e}"))?;
        let proc = GetProcAddress(module, windows::core::PCSTR(b"GetPluginFactory\0".as_ptr()))
            .ok_or_else(|| "GetPluginFactory export not found".to_string())?;
        let get_factory: unsafe extern "system" fn() -> *mut c_void = std::mem::transmute(proc);
        let factory = get_factory();
        if factory.is_null() {
            let _ = FreeLibrary(module);
            return Err("GetPluginFactory returned null".into());
        }
        // Verify it really is an IPluginFactory.
        match query_interface(factory, &factory_iid()) {
            Some(queried) => {
                release(factory);
                Ok(Factory { module, factory: queried })
            }
            None => Ok(Factory { module, factory }),
        }
    }
}

fn resolve_bundle_dll(path: &str) -> String {
    let candidate = std::path::Path::new(path);
    if candidate.is_dir() {
        for arch in ["x86_64-win", "arm64-win", "x86-win"] {
            let contents = candidate.join("Contents").join(arch);
            if let Ok(entries) = std::fs::read_dir(&contents) {
                for entry in entries.flatten() {
                    let entry_path = entry.path();
                    if entry_path.extension().map(|e| e == "vst3").unwrap_or(false) {
                        return entry_path.to_string_lossy().into_owned();
                    }
                }
            }
        }
    }
    path.to_string()
}

fn factory_classes(factory: &Factory) -> Vec<PClassInfo> {
    unsafe {
        let vtable = &**(factory.factory as *const *const IPluginFactoryVTable);
        let count = (vtable.count_classes)(factory.factory);
        let mut classes = Vec::new();
        for index in 0..count {
            let mut info = PClassInfo { cid: [0; 16], cardinality: 0, category: [0; 32], name: [0; 64] };
            if (vtable.get_class_info)(factory.factory, index, &mut info) == K_RESULT_OK {
                classes.push(info);
            }
        }
        classes
    }
}

pub fn scan_plugin(path: &str) -> Result<serde_json::Value, String> {
    // Enumerate ALL classes in the module. A Waves WaveShell contains
    // many plugins in one file; Electron expands this list into one
    // selectable entry per contained plugin (name + classId).
    let factory = load_factory(path)?;
    let module_name = std::path::Path::new(path)
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string());
    let is_waveshell = module_name.to_lowercase().contains("waveshell");
    let classes: Vec<serde_json::Value> = factory_classes(&factory)
        .iter()
        .map(|info| {
            serde_json::json!({
                "classId": tuid_to_hex(&info.cid),
                "category": c_string(&info.category),
                "name": c_string(&info.name),
                "path": path,
                "moduleName": module_name,
                "isWaveShell": is_waveshell,
            })
        })
        .collect();
    unsafe {
        release(factory.factory);
        let _ = FreeLibrary(factory.module);
    }
    Ok(serde_json::json!({
        "path": path,
        "moduleName": module_name,
        "isWaveShell": is_waveshell,
        "classes": classes,
    }))
}

pub struct WindowsPlugin {
    module: HMODULE,
    factory: *mut c_void,
    component: *mut c_void,
    processor: *mut c_void,
    controller: *mut c_void,
    view: *mut c_void,
    editor_hwnd: Option<HWND>,
    name: String,
    in_left: Vec<f32>,
    in_right: Vec<f32>,
    out_left: Vec<f32>,
    out_right: Vec<f32>,
}

// Plugin objects are only touched under the chain Mutex / audio thread.
unsafe impl Send for WindowsPlugin {}

const MAX_BLOCK: usize = 4096;
const K_AUDIO: i32 = 0;
const K_INPUT: i32 = 0;
const K_OUTPUT: i32 = 1;
const SPEAKER_STEREO: u64 = 0x3; // kSpeakerL | kSpeakerR

pub fn load_plugin(slot: &SlotConfig) -> Result<LoadedPlugin, String> {
    let factory = load_factory(&slot.path)?;
    let classes = factory_classes(&factory);
    let audio_classes: Vec<&PClassInfo> = classes
        .iter()
        .filter(|info| c_string(&info.category).contains("Audio Module Class"))
        .collect();
    // A slot pinned to a classId (one Waves plugin inside a WaveShell)
    // must instantiate exactly that class. Falling back to the first
    // class would silently load a different plugin, so a missing
    // classId is a load failure (slot bypassed, call continues).
    // Old profiles without a classId keep first-class behaviour.
    let chosen = match &slot.class_id {
        Some(class_id) => audio_classes
            .iter()
            .find(|info| class_id.eq_ignore_ascii_case(&tuid_to_hex(&info.cid)))
            .copied()
            .ok_or_else(|| {
                format!("classId {class_id} not found in {} (WaveShell contents changed?)", slot.path)
            })?,
        None => audio_classes
            .first()
            .copied()
            .ok_or_else(|| format!("no Audio Module Class in {}", slot.path))?,
    };
    let class_id = tuid_to_hex(&chosen.cid);
    let name = if slot.name.is_empty() { c_string(&chosen.name) } else { slot.name.clone() };

    unsafe {
        let factory_vtable = &**(factory.factory as *const *const IPluginFactoryVTable);
        let mut component: *mut c_void = std::ptr::null_mut();
        let result = (factory_vtable.create_instance)(
            factory.factory,
            &chosen.cid,
            &iid_icomponent(),
            &mut component,
        );
        if result != K_RESULT_OK || component.is_null() {
            release(factory.factory);
            let _ = FreeLibrary(factory.module);
            return Err(format!("createInstance(IComponent) failed ({result})"));
        }
        let component_vtable = &**(component as *const *const IComponentVTable);
        if (component_vtable.initialize)(component, std::ptr::null_mut()) != K_RESULT_OK {
            release(component);
            release(factory.factory);
            let _ = FreeLibrary(factory.module);
            return Err("IComponent::initialize failed".into());
        }
        let processor = match query_interface(component, &iid_iaudio_processor()) {
            Some(processor) => processor,
            None => {
                (component_vtable.terminate)(component);
                release(component);
                release(factory.factory);
                let _ = FreeLibrary(factory.module);
                return Err("plugin has no IAudioProcessor".into());
            }
        };
        let processor_vtable = &**(processor as *const *const IAudioProcessorVTable);

        // Stereo bus arrangement; failure is tolerated (some plugins
        // only accept their default arrangement).
        let mut arrangement = SPEAKER_STEREO;
        let _ = (processor_vtable.set_bus_arrangements)(
            processor,
            &mut arrangement,
            1,
            &mut arrangement,
            1,
        );
        let input_buses = (component_vtable.get_bus_count)(component, K_AUDIO, K_INPUT);
        let output_buses = (component_vtable.get_bus_count)(component, K_AUDIO, K_OUTPUT);
        for index in 0..input_buses {
            let _ = (component_vtable.activate_bus)(component, K_AUDIO, K_INPUT, index, 1);
        }
        for index in 0..output_buses {
            let _ = (component_vtable.activate_bus)(component, K_AUDIO, K_OUTPUT, index, 1);
        }
        let mut setup = ProcessSetup {
            process_mode: 0,
            symbolic_sample_size: 0,
            max_samples_per_block: MAX_BLOCK as i32,
            sample_rate: 48_000.0,
        };
        if (processor_vtable.setup_processing)(processor, &mut setup) != K_RESULT_OK {
            (component_vtable.terminate)(component);
            release(processor);
            release(component);
            release(factory.factory);
            let _ = FreeLibrary(factory.module);
            return Err("setupProcessing failed".into());
        }

        // Restore state if provided (component state blob).
        if let Some(state) = &slot.state_base64 {
            let stream = memory_stream(base64_decode(state));
            let _ = (component_vtable.set_state)(component, stream);
            release(stream);
        }

        let _ = (component_vtable.set_active)(component, 1);
        let _ = (processor_vtable.set_processing)(processor, 1);
        let latency_samples = (processor_vtable.get_latency_samples)(processor);

        Ok(LoadedPlugin {
            slot_id: slot.id.clone(),
            class_id,
            latency_samples,
            inner: WindowsPlugin {
                module: factory.module,
                factory: factory.factory,
                component,
                processor,
                controller: std::ptr::null_mut(),
                view: std::ptr::null_mut(),
                editor_hwnd: None,
                name,
                in_left: vec![0.0; MAX_BLOCK],
                in_right: vec![0.0; MAX_BLOCK],
                out_left: vec![0.0; MAX_BLOCK],
                out_right: vec![0.0; MAX_BLOCK],
            },
        })
    }
}

impl WindowsPlugin {
    pub fn process(&mut self, interleaved_stereo: &mut [f32]) -> bool {
        let frames = interleaved_stereo.len() / 2;
        if frames == 0 || frames > MAX_BLOCK {
            return false;
        }
        for (index, frame) in interleaved_stereo.chunks_exact(2).enumerate() {
            self.in_left[index] = frame[0];
            self.in_right[index] = frame[1];
        }
        unsafe {
            let mut in_channels: [*mut f32; 2] = [self.in_left.as_mut_ptr(), self.in_right.as_mut_ptr()];
            let mut out_channels: [*mut f32; 2] =
                [self.out_left.as_mut_ptr(), self.out_right.as_mut_ptr()];
            let mut input_bus = AudioBusBuffers {
                num_channels: 2,
                silence_flags: 0,
                channel_buffers: in_channels.as_mut_ptr(),
            };
            let mut output_bus = AudioBusBuffers {
                num_channels: 2,
                silence_flags: 0,
                channel_buffers: out_channels.as_mut_ptr(),
            };
            let mut data = ProcessData {
                process_mode: 0,
                symbolic_sample_size: 0,
                num_samples: frames as i32,
                num_inputs: 1,
                num_outputs: 1,
                inputs: &mut input_bus,
                outputs: &mut output_bus,
                input_parameter_changes: std::ptr::null_mut(),
                output_parameter_changes: std::ptr::null_mut(),
                input_events: std::ptr::null_mut(),
                output_events: std::ptr::null_mut(),
                process_context: std::ptr::null_mut(),
            };
            let vtable = &**(self.processor as *const *const IAudioProcessorVTable);
            if (vtable.process)(self.processor, &mut data) != K_RESULT_OK {
                return false;
            }
        }
        for (index, frame) in interleaved_stereo.chunks_exact_mut(2).enumerate() {
            frame[0] = crate::dsp::sanitize(self.out_left[index]);
            frame[1] = crate::dsp::sanitize(self.out_right[index]);
        }
        true
    }

    fn ensure_controller(&mut self) -> Result<*mut c_void, String> {
        if !self.controller.is_null() {
            return Ok(self.controller);
        }
        unsafe {
            // Single-component plugins expose the controller directly.
            if let Some(controller) = query_interface(self.component, &iid_iedit_controller()) {
                self.controller = controller;
                return Ok(controller);
            }
            let component_vtable = &**(self.component as *const *const IComponentVTable);
            let mut controller_cid: Tuid = [0; 16];
            if (component_vtable.get_controller_class_id)(self.component, &mut controller_cid)
                != K_RESULT_OK
            {
                return Err("plugin has no edit controller".into());
            }
            let factory_vtable = &**(self.factory as *const *const IPluginFactoryVTable);
            let mut controller: *mut c_void = std::ptr::null_mut();
            let result = (factory_vtable.create_instance)(
                self.factory,
                &controller_cid,
                &iid_iedit_controller(),
                &mut controller,
            );
            if result != K_RESULT_OK || controller.is_null() {
                return Err(format!("createInstance(IEditController) failed ({result})"));
            }
            let controller_vtable = &**(controller as *const *const IEditControllerVTable);
            let _ = (controller_vtable.initialize)(controller, std::ptr::null_mut());
            self.controller = controller;
            Ok(controller)
        }
    }

    pub fn open_editor(&mut self) -> Result<(), String> {
        if self.editor_hwnd.is_some() {
            return Ok(());
        }
        let controller = self.ensure_controller()?;
        unsafe {
            let controller_vtable = &**(controller as *const *const IEditControllerVTable);
            let view = (controller_vtable.create_view)(controller, b"editor\0".as_ptr() as *const c_char);
            if view.is_null() {
                return Err("plugin provides no editor view".into());
            }
            let view_vtable = &**(view as *const *const IPlugViewVTable);
            if (view_vtable.is_platform_type_supported)(view, b"HWND\0".as_ptr() as *const c_char)
                != K_RESULT_OK
            {
                release(view);
                return Err("editor does not support HWND".into());
            }
            let mut rect = ViewRect { left: 0, top: 0, right: 800, bottom: 600 };
            let _ = (view_vtable.get_size)(view, &mut rect);
            let width = (rect.right - rect.left).clamp(200, 2400);
            let height = (rect.bottom - rect.top).clamp(150, 1600);

            let class_name = wide("FluxerStudioVst3Editor");
            let instance = HINSTANCE(std::ptr::null_mut());
            let window_class = WNDCLASSW {
                style: CS_HREDRAW | CS_VREDRAW,
                lpfnWndProc: Some(editor_wnd_proc),
                hInstance: instance,
                lpszClassName: windows::core::PCWSTR(class_name.as_ptr()),
                hCursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(),
                ..Default::default()
            };
            RegisterClassW(&window_class);
            let title = wide(&format!("{} — VST3", self.name));
            let hwnd = CreateWindowExW(
                WINDOW_EX_STYLE::default(),
                windows::core::PCWSTR(class_name.as_ptr()),
                windows::core::PCWSTR(title.as_ptr()),
                WS_OVERLAPPEDWINDOW | WS_VISIBLE,
                CW_USEDEFAULT,
                CW_USEDEFAULT,
                width,
                height,
                None,
                None,
                instance,
                None,
            )
            .map_err(|e| format!("editor window creation failed: {e}"))?;
            if (view_vtable.attached)(view, hwnd.0 as *mut c_void, b"HWND\0".as_ptr() as *const c_char)
                != K_RESULT_OK
            {
                let _ = DestroyWindow(hwnd);
                release(view);
                return Err("IPlugView::attached failed".into());
            }
            self.view = view;
            self.editor_hwnd = Some(hwnd);
            // Pump messages on a dedicated thread so audio never blocks.
            std::thread::spawn(move || {
                let mut message = MSG::default();
                while GetMessageW(&mut message, None, 0, 0).as_bool() {
                    let _ = TranslateMessage(&message);
                    DispatchMessageW(&message);
                }
            });
            Ok(())
        }
    }
}

unsafe extern "system" fn editor_wnd_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if message == WM_DESTROY {
        PostQuitMessage(0);
        return LRESULT(0);
    }
    DefWindowProcW(hwnd, message, wparam, lparam)
}

impl Drop for WindowsPlugin {
    fn drop(&mut self) {
        unsafe {
            if !self.view.is_null() {
                let view_vtable = &**(self.view as *const *const IPlugViewVTable);
                let _ = (view_vtable.removed)(self.view);
                release(self.view);
            }
            if let Some(hwnd) = self.editor_hwnd.take() {
                let _ = DestroyWindow(hwnd);
            }
            if !self.controller.is_null() {
                let controller_vtable = &**(self.controller as *const *const IEditControllerVTable);
                let _ = (controller_vtable.terminate)(self.controller);
                release(self.controller);
            }
            if !self.processor.is_null() {
                let processor_vtable = &**(self.processor as *const *const IAudioProcessorVTable);
                let _ = (processor_vtable.set_processing)(self.processor, 0);
                release(self.processor);
            }
            if !self.component.is_null() {
                let component_vtable = &**(self.component as *const *const IComponentVTable);
                let _ = (component_vtable.set_active)(self.component, 0);
                let _ = (component_vtable.terminate)(self.component);
                release(self.component);
            }
            if !self.factory.is_null() {
                release(self.factory);
            }
            let _ = FreeLibrary(self.module);
            let _ = RECT::default();
            let _ = GUID::zeroed();
        }
    }
}
