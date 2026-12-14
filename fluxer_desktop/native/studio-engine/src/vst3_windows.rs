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
use windows::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryExW, LOAD_WITH_ALTERED_SEARCH_PATH};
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
fn factory2_iid() -> Tuid {
    // IPluginFactory2: 0007B650-F24B-4C0B-A464-EDB9F00B2ABB
    guid_bytes(0x0007B650, 0xF24B, 0x4C0B, [0xA4, 0x64, 0xED, 0xB9, 0xF0, 0x0B, 0x2A, 0xBB])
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
fn iid_icomponent_handler() -> Tuid {
    // IComponentHandler: DECLARE_CLASS_IID (ivsteditcontroller.h,
    // verified against SDK 3.8 interface inventory 2026-12-14)
    // 0x93A0BEA3, 0x0BD045DB, 0x8E890B0C, 0xC1E46AC6
    guid_bytes(0x93A0BEA3, 0x0BD0, 0x45DB, [0x8E, 0x89, 0x0B, 0x0C, 0xC1, 0xE4, 0x6A, 0xC6])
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
struct PClassInfo2 {
    cid: Tuid,
    cardinality: i32,
    category: [c_char; 32],
    name: [c_char; 64],
    class_flags: u32,
    sub_categories: [c_char; 128],
    vendor: [c_char; 64],
    version: [c_char; 64],
    sdk_version: [c_char; 64],
}
#[repr(C)]
struct PFactoryInfo {
    vendor: [c_char; 64],
    url: [c_char; 256],
    email: [c_char; 128],
    flags: i32,
}
#[repr(C)]
struct IPluginFactory2VTable {
    factory: IPluginFactoryVTable,
    get_class_info2: unsafe extern "system" fn(*mut c_void, i32, *mut PClassInfo2) -> Tresult,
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

// IComponentHandler: the controller reports parameter edits and
// restartComponent (latency/bus changes) here. Edits need no host
// automation in this engine; restart flags set an atomic the audio
// loop polls to re-read latency and re-compensate the live bus.
#[repr(C)]
struct IComponentHandlerVTable {
    unknown: FUnknownVTable,
    begin_edit: unsafe extern "system" fn(*mut c_void, u32) -> Tresult,
    perform_edit: unsafe extern "system" fn(*mut c_void, u32, f64) -> Tresult,
    end_edit: unsafe extern "system" fn(*mut c_void, u32) -> Tresult,
    restart_component: unsafe extern "system" fn(*mut c_void, i32) -> Tresult,
}

#[repr(C)]
struct ComponentHandler {
    vtable: *const IComponentHandlerVTable,
    ref_count: u32,
    restart_flags: std::sync::Arc<std::sync::atomic::AtomicI32>,
    param_edits: std::sync::Arc<std::sync::Mutex<Vec<(u32, f64)>>>,
}

unsafe extern "system" fn handler_qi(this: *mut c_void, iid: *const Tuid, out: *mut *mut c_void) -> Tresult {
    let iid = &*iid;
    if *iid == iid_funknown() || *iid == iid_icomponent_handler() {
        *out = this;
        handler_add_ref(this);
        K_RESULT_OK
    } else {
        *out = std::ptr::null_mut();
        -1
    }
}
unsafe extern "system" fn handler_add_ref(this: *mut c_void) -> u32 {
    let handler = &mut *(this as *mut ComponentHandler);
    handler.ref_count += 1;
    handler.ref_count
}
unsafe extern "system" fn handler_release(this: *mut c_void) -> u32 {
    let handler = &mut *(this as *mut ComponentHandler);
    handler.ref_count = handler.ref_count.saturating_sub(1);
    let count = handler.ref_count;
    if count == 0 {
        drop(Box::from_raw(this as *mut ComponentHandler));
    }
    count
}
unsafe extern "system" fn handler_begin_edit(_this: *mut c_void, _id: u32) -> Tresult {
    K_RESULT_OK
}
unsafe extern "system" fn handler_perform_edit(this: *mut c_void, id: u32, value: f64) -> Tresult {
    // Editor edits must reach the processor: queue for the next
    // process block's inputParameterChanges.
    let handler = &*(this as *const ComponentHandler);
    if let Ok(mut edits) = handler.param_edits.lock() {
        if edits.len() < 4096 { edits.push((id, value)); }
    }
    K_RESULT_OK
}
unsafe extern "system" fn handler_end_edit(_this: *mut c_void, _id: u32) -> Tresult {
    K_RESULT_OK
}
unsafe extern "system" fn handler_restart_component(this: *mut c_void, flags: i32) -> Tresult {
    let handler = &*(this as *const ComponentHandler);
    handler
        .restart_flags
        .fetch_or(flags, std::sync::atomic::Ordering::SeqCst);
    K_RESULT_OK
}

static HANDLER_VTABLE: IComponentHandlerVTable = IComponentHandlerVTable {
    unknown: FUnknownVTable {
        query_interface: handler_qi,
        add_ref: handler_add_ref,
        release: handler_release,
    },
    begin_edit: handler_begin_edit,
    perform_edit: handler_perform_edit,
    end_edit: handler_end_edit,
    restart_component: handler_restart_component,
};

fn component_handler(
    restart_flags: std::sync::Arc<std::sync::atomic::AtomicI32>,
    param_edits: std::sync::Arc<std::sync::Mutex<Vec<(u32, f64)>>>,
) -> *mut c_void {
    Box::into_raw(Box::new(ComponentHandler {
        vtable: &HANDLER_VTABLE,
        ref_count: 1,
        restart_flags,
        param_edits,
    })) as *mut c_void
}


// Deep-hosting IIDs (SDK 3.8 interface inventory, verified 2026-12-14).
fn iid_iplugin_factory3() -> Tuid { guid_bytes(0x4555A2AB, 0xC123, 0x4E57, [0x9B, 0x12, 0x29, 0x10, 0x36, 0x87, 0x89, 0x31]) }
fn iid_ihost_application() -> Tuid { guid_bytes(0x58E595CC, 0xDB2D, 0x4969, [0x8B, 0x6A, 0xAF, 0x8C, 0x36, 0xA6, 0x64, 0xE5]) }
fn iid_imessage() -> Tuid { guid_bytes(0x936F033B, 0xC6C0, 0x47DB, [0xBB, 0x08, 0x82, 0xF8, 0x13, 0xC1, 0xE6, 0x13]) }
fn iid_iattribute_list() -> Tuid { guid_bytes(0x1E5F0AEB, 0xCC7F, 0x4533, [0xA2, 0x54, 0x40, 0x11, 0x38, 0xAD, 0x5E, 0xE4]) }
fn iid_iconnection_point() -> Tuid { guid_bytes(0x70A4156F, 0x6E6E, 0x4026, [0x98, 0x91, 0x48, 0xBF, 0xAA, 0x60, 0xD8, 0xD1]) }
fn iid_iplug_interface_support() -> Tuid { guid_bytes(0x4FB58B9E, 0x9EAA, 0x4E0F, [0xAB, 0x36, 0x1C, 0x1C, 0xCC, 0xB5, 0x6F, 0xEA]) }
fn iid_iplug_frame() -> Tuid { guid_bytes(0x367FAF01, 0xAFA9, 0x4693, [0x8D, 0x4D, 0xA2, 0xA0, 0xED, 0x08, 0x82, 0xA3]) }
fn iid_iparameter_changes() -> Tuid { guid_bytes(0xA4779663, 0x0BB6, 0x4A56, [0xB4, 0x43, 0x84, 0xA8, 0x46, 0x6F, 0xEB, 0x9D]) }
fn iid_iparam_value_queue() -> Tuid { guid_bytes(0x01263A18, 0xED07, 0x4F6F, [0x98, 0xC9, 0xD3, 0x56, 0x46, 0x86, 0xF9, 0xBA]) }


// ---------------------------------------------------------------------------
// Host application objects (deep-hosting rules): a real IHostApplication
// whose createInstance vends IMessage / IAttributeList, plus
// IPlugInterfaceSupport. Returning kNotImplemented from createInstance
// silently breaks separated processor/controller communication, which
// is how WaveShell editors talk to their processors.
// ---------------------------------------------------------------------------

#[repr(C)]
struct IHostApplicationVTable {
    unknown: FUnknownVTable,
    get_name: unsafe extern "system" fn(*mut c_void, *mut u16) -> Tresult,
    create_instance: unsafe extern "system" fn(*mut c_void, *const Tuid, *const Tuid, *mut *mut c_void) -> Tresult,
}
#[repr(C)]
struct IPlugInterfaceSupportVTable {
    unknown: FUnknownVTable,
    is_plug_interface_supported: unsafe extern "system" fn(*mut c_void, *const Tuid) -> Tresult,
}
#[repr(C)]
struct HostApplication {
    vtable: *const IHostApplicationVTable,
    support_vtable: *const IPlugInterfaceSupportVTable,
    ref_count: u32,
}

unsafe extern "system" fn host_qi(this: *mut c_void, iid: *const Tuid, out: *mut *mut c_void) -> Tresult {
    let iid = &*iid;
    if *iid == iid_funknown() || *iid == iid_ihost_application() {
        *out = this;
        host_add_ref(this);
        K_RESULT_OK
    } else if *iid == iid_iplug_interface_support() {
        // Support sub-object lives at offset 8 (second vtable field).
        *out = (this as *mut u8).add(8) as *mut c_void;
        host_add_ref(this);
        K_RESULT_OK
    } else {
        *out = std::ptr::null_mut();
        -1
    }
}
unsafe extern "system" fn host_add_ref(this: *mut c_void) -> u32 {
    let host = &mut *(this as *mut HostApplication);
    host.ref_count += 1;
    host.ref_count
}
unsafe extern "system" fn host_release(this: *mut c_void) -> u32 {
    let host = &mut *(this as *mut HostApplication);
    host.ref_count = host.ref_count.saturating_sub(1);
    let count = host.ref_count;
    if count == 0 {
        drop(Box::from_raw(this as *mut HostApplication));
    }
    count
}
// Support sub-object thunks: adjust back to the HostApplication base.
unsafe extern "system" fn support_qi(this: *mut c_void, iid: *const Tuid, out: *mut *mut c_void) -> Tresult {
    host_qi((this as *mut u8).sub(8) as *mut c_void, iid, out)
}
unsafe extern "system" fn support_add_ref(this: *mut c_void) -> u32 {
    host_add_ref((this as *mut u8).sub(8) as *mut c_void)
}
unsafe extern "system" fn support_release(this: *mut c_void) -> u32 {
    host_release((this as *mut u8).sub(8) as *mut c_void)
}
unsafe extern "system" fn host_get_name(_this: *mut c_void, name: *mut u16) -> Tresult {
    if name.is_null() { return 2; }
    for (index, unit) in "Fluxer Studio".encode_utf16().chain(std::iter::once(0)).enumerate() {
        *name.add(index) = unit;
    }
    K_RESULT_OK
}
unsafe extern "system" fn host_create_instance(
    _this: *mut c_void,
    cid: *const Tuid,
    iid: *const Tuid,
    obj: *mut *mut c_void,
) -> Tresult {
    if cid.is_null() || iid.is_null() || obj.is_null() { return 2; }
    let (cid, iid) = (&*cid, &*iid);
    *obj = std::ptr::null_mut();
    if *cid == iid_imessage() && (*iid == iid_imessage() || *iid == iid_funknown()) {
        *obj = host_message();
        return K_RESULT_OK;
    }
    if *cid == iid_iattribute_list() && (*iid == iid_iattribute_list() || *iid == iid_funknown()) {
        *obj = host_attribute_list();
        return K_RESULT_OK;
    }
    -1
}
unsafe extern "system" fn support_is_supported(_this: *mut c_void, iid: *const Tuid) -> Tresult {
    if iid.is_null() { return 1; }
    let iid = &*iid;
    let supported = [
        iid_ihost_application(), iid_iplug_interface_support(), iid_imessage(),
        iid_iattribute_list(), iid_iconnection_point(), iid_icomponent_handler(),
        iid_iplug_frame(), iid_iparameter_changes(), iid_iparam_value_queue(),
    ];
    if supported.contains(iid) { K_RESULT_OK } else { 1 } // kResultFalse
}
static HOST_VTABLE: IHostApplicationVTable = IHostApplicationVTable {
    unknown: FUnknownVTable { query_interface: host_qi, add_ref: host_add_ref, release: host_release },
    get_name: host_get_name,
    create_instance: host_create_instance,
};
static SUPPORT_VTABLE: IPlugInterfaceSupportVTable = IPlugInterfaceSupportVTable {
    unknown: FUnknownVTable { query_interface: support_qi, add_ref: support_add_ref, release: support_release },
    is_plug_interface_supported: support_is_supported,
};
fn host_application() -> *mut c_void {
    Box::into_raw(Box::new(HostApplication {
        vtable: &HOST_VTABLE,
        support_vtable: &SUPPORT_VTABLE,
        ref_count: 1,
    })) as *mut c_void
}

// IAttributeList: typed key/value store carried by IMessage.
enum AttrValue { Int(i64), Float(f64), Text(Vec<u16>), Binary(Vec<u8>) }
#[repr(C)]
struct IAttributeListVTable {
    unknown: FUnknownVTable,
    set_int: unsafe extern "system" fn(*mut c_void, *const c_char, i64) -> Tresult,
    get_int: unsafe extern "system" fn(*mut c_void, *const c_char, *mut i64) -> Tresult,
    set_float: unsafe extern "system" fn(*mut c_void, *const c_char, f64) -> Tresult,
    get_float: unsafe extern "system" fn(*mut c_void, *const c_char, *mut f64) -> Tresult,
    set_string: unsafe extern "system" fn(*mut c_void, *const c_char, *const u16) -> Tresult,
    get_string: unsafe extern "system" fn(*mut c_void, *const c_char, *mut u16, u32) -> Tresult,
    set_binary: unsafe extern "system" fn(*mut c_void, *const c_char, *const c_void, u32) -> Tresult,
    get_binary: unsafe extern "system" fn(*mut c_void, *const c_char, *mut *const c_void, *mut u32) -> Tresult,
}
#[repr(C)]
struct HostAttributeList {
    vtable: *const IAttributeListVTable,
    ref_count: u32,
    values: std::collections::HashMap<String, AttrValue>,
}
unsafe fn attr_id(id: *const c_char) -> Option<String> {
    if id.is_null() { return None; }
    let mut bytes = Vec::new();
    let mut cursor = id;
    while *cursor != 0 && bytes.len() < 256 {
        bytes.push(*cursor as u8);
        cursor = cursor.add(1);
    }
    Some(String::from_utf8_lossy(&bytes).into_owned())
}
unsafe extern "system" fn attr_qi(this: *mut c_void, iid: *const Tuid, out: *mut *mut c_void) -> Tresult {
    let iid = &*iid;
    if *iid == iid_funknown() || *iid == iid_iattribute_list() {
        *out = this; attr_add_ref(this); K_RESULT_OK
    } else { *out = std::ptr::null_mut(); -1 }
}
unsafe extern "system" fn attr_add_ref(this: *mut c_void) -> u32 {
    let list = &mut *(this as *mut HostAttributeList);
    list.ref_count += 1; list.ref_count
}
unsafe extern "system" fn attr_release(this: *mut c_void) -> u32 {
    let list = &mut *(this as *mut HostAttributeList);
    list.ref_count = list.ref_count.saturating_sub(1);
    let count = list.ref_count;
    if count == 0 { drop(Box::from_raw(this as *mut HostAttributeList)); }
    count
}
unsafe extern "system" fn attr_set_int(this: *mut c_void, id: *const c_char, value: i64) -> Tresult {
    let Some(id) = attr_id(id) else { return 2 };
    (*(this as *mut HostAttributeList)).values.insert(id, AttrValue::Int(value));
    K_RESULT_OK
}
unsafe extern "system" fn attr_get_int(this: *mut c_void, id: *const c_char, value: *mut i64) -> Tresult {
    let Some(id) = attr_id(id) else { return 2 };
    match (*(this as *const HostAttributeList)).values.get(&id) {
        Some(AttrValue::Int(found)) => { if !value.is_null() { *value = *found; } K_RESULT_OK }
        _ => 1,
    }
}
unsafe extern "system" fn attr_set_float(this: *mut c_void, id: *const c_char, value: f64) -> Tresult {
    let Some(id) = attr_id(id) else { return 2 };
    (*(this as *mut HostAttributeList)).values.insert(id, AttrValue::Float(value));
    K_RESULT_OK
}
unsafe extern "system" fn attr_get_float(this: *mut c_void, id: *const c_char, value: *mut f64) -> Tresult {
    let Some(id) = attr_id(id) else { return 2 };
    match (*(this as *const HostAttributeList)).values.get(&id) {
        Some(AttrValue::Float(found)) => { if !value.is_null() { *value = *found; } K_RESULT_OK }
        _ => 1,
    }
}
unsafe extern "system" fn attr_set_string(this: *mut c_void, id: *const c_char, value: *const u16) -> Tresult {
    let Some(id) = attr_id(id) else { return 2 };
    if value.is_null() { return 2; }
    let mut text = Vec::new();
    let mut cursor = value;
    while *cursor != 0 && text.len() < 8192 { text.push(*cursor); cursor = cursor.add(1); }
    (*(this as *mut HostAttributeList)).values.insert(id, AttrValue::Text(text));
    K_RESULT_OK
}
unsafe extern "system" fn attr_get_string(this: *mut c_void, id: *const c_char, value: *mut u16, size: u32) -> Tresult {
    let Some(id) = attr_id(id) else { return 2 };
    match (*(this as *const HostAttributeList)).values.get(&id) {
        Some(AttrValue::Text(found)) => {
            if value.is_null() || size < 2 { return 2; }
            // size is in bytes (SDK HostAttributeList semantics).
            let capacity = (size / 2) as usize;
            let take = found.len().min(capacity.saturating_sub(1));
            std::ptr::copy_nonoverlapping(found.as_ptr(), value, take);
            *value.add(take) = 0;
            K_RESULT_OK
        }
        _ => 1,
    }
}
unsafe extern "system" fn attr_set_binary(this: *mut c_void, id: *const c_char, data: *const c_void, size: u32) -> Tresult {
    let Some(id) = attr_id(id) else { return 2 };
    if data.is_null() && size > 0 { return 2; }
    let bytes = if size == 0 { Vec::new() } else { std::slice::from_raw_parts(data as *const u8, size as usize).to_vec() };
    (*(this as *mut HostAttributeList)).values.insert(id, AttrValue::Binary(bytes));
    K_RESULT_OK
}
unsafe extern "system" fn attr_get_binary(this: *mut c_void, id: *const c_char, data: *mut *const c_void, size: *mut u32) -> Tresult {
    let Some(id) = attr_id(id) else { return 2 };
    match (*(this as *const HostAttributeList)).values.get(&id) {
        Some(AttrValue::Binary(found)) => {
            if !data.is_null() { *data = found.as_ptr() as *const c_void; }
            if !size.is_null() { *size = found.len() as u32; }
            K_RESULT_OK
        }
        _ => 1,
    }
}
static ATTR_VTABLE: IAttributeListVTable = IAttributeListVTable {
    unknown: FUnknownVTable { query_interface: attr_qi, add_ref: attr_add_ref, release: attr_release },
    set_int: attr_set_int, get_int: attr_get_int,
    set_float: attr_set_float, get_float: attr_get_float,
    set_string: attr_set_string, get_string: attr_get_string,
    set_binary: attr_set_binary, get_binary: attr_get_binary,
};
fn host_attribute_list() -> *mut c_void {
    Box::into_raw(Box::new(HostAttributeList {
        vtable: &ATTR_VTABLE, ref_count: 1,
        values: std::collections::HashMap::new(),
    })) as *mut c_void
}

// IMessage: ID string + lazily created attribute list.
#[repr(C)]
struct IMessageVTable {
    unknown: FUnknownVTable,
    get_message_id: unsafe extern "system" fn(*mut c_void) -> *const c_char,
    set_message_id: unsafe extern "system" fn(*mut c_void, *const c_char),
    get_attributes: unsafe extern "system" fn(*mut c_void) -> *mut c_void,
}
#[repr(C)]
struct HostMessage {
    vtable: *const IMessageVTable,
    ref_count: u32,
    message_id: Vec<u8>, // NUL-terminated
    attributes: *mut c_void,
}
unsafe extern "system" fn message_qi(this: *mut c_void, iid: *const Tuid, out: *mut *mut c_void) -> Tresult {
    let iid = &*iid;
    if *iid == iid_funknown() || *iid == iid_imessage() {
        *out = this; message_add_ref(this); K_RESULT_OK
    } else { *out = std::ptr::null_mut(); -1 }
}
unsafe extern "system" fn message_add_ref(this: *mut c_void) -> u32 {
    let message = &mut *(this as *mut HostMessage);
    message.ref_count += 1; message.ref_count
}
unsafe extern "system" fn message_release(this: *mut c_void) -> u32 {
    let message = &mut *(this as *mut HostMessage);
    message.ref_count = message.ref_count.saturating_sub(1);
    let count = message.ref_count;
    if count == 0 {
        if !message.attributes.is_null() { release(message.attributes); }
        drop(Box::from_raw(this as *mut HostMessage));
    }
    count
}
unsafe extern "system" fn message_get_id(this: *mut c_void) -> *const c_char {
    (*(this as *const HostMessage)).message_id.as_ptr() as *const c_char
}
unsafe extern "system" fn message_set_id(this: *mut c_void, id: *const c_char) {
    let message = &mut *(this as *mut HostMessage);
    message.message_id = match attr_id(id) {
        Some(text) => { let mut bytes = text.into_bytes(); bytes.push(0); bytes }
        None => vec![0],
    };
}
unsafe extern "system" fn message_get_attributes(this: *mut c_void) -> *mut c_void {
    let message = &mut *(this as *mut HostMessage);
    if message.attributes.is_null() {
        message.attributes = host_attribute_list();
    }
    message.attributes
}
static MESSAGE_VTABLE: IMessageVTable = IMessageVTable {
    unknown: FUnknownVTable { query_interface: message_qi, add_ref: message_add_ref, release: message_release },
    get_message_id: message_get_id,
    set_message_id: message_set_id,
    get_attributes: message_get_attributes,
};
fn host_message() -> *mut c_void {
    Box::into_raw(Box::new(HostMessage {
        vtable: &MESSAGE_VTABLE, ref_count: 1,
        message_id: vec![0], attributes: std::ptr::null_mut(),
    })) as *mut c_void
}

// IConnectionPoint vtable (plugin side; host connects the halves).
#[repr(C)]
struct IConnectionPointVTable {
    unknown: FUnknownVTable,
    connect: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
    disconnect: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
    notify: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
}

// IPluginFactory3: setHostContext must run before class enumeration
// (WaveShell appends controller classes afterwards; indices shift).
#[repr(C)]
struct IPluginFactory3VTable {
    factory2: IPluginFactory2VTable,
    get_class_info_unicode: unsafe extern "system" fn(*mut c_void, i32, *mut c_void) -> Tresult,
    set_host_context: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
}

// IPlugFrame: plug-in-initiated resize; host calls view onSize in the
// same callstack after resizing the container window.
#[repr(C)]
struct IPlugFrameVTable {
    unknown: FUnknownVTable,
    resize_view: unsafe extern "system" fn(*mut c_void, *mut c_void, *mut ViewRect) -> Tresult,
}
#[repr(C)]
struct PlugFrame {
    vtable: *const IPlugFrameVTable,
    ref_count: u32,
    hwnd: Option<isize>,
    view: *mut c_void,
}
unsafe extern "system" fn frame_qi(this: *mut c_void, iid: *const Tuid, out: *mut *mut c_void) -> Tresult {
    let iid = &*iid;
    if *iid == iid_funknown() || *iid == iid_iplug_frame() {
        *out = this; frame_add_ref(this); K_RESULT_OK
    } else { *out = std::ptr::null_mut(); -1 }
}
unsafe extern "system" fn frame_add_ref(this: *mut c_void) -> u32 {
    let frame = &mut *(this as *mut PlugFrame);
    frame.ref_count += 1; frame.ref_count
}
unsafe extern "system" fn frame_release(this: *mut c_void) -> u32 {
    let frame = &mut *(this as *mut PlugFrame);
    frame.ref_count = frame.ref_count.saturating_sub(1);
    let count = frame.ref_count;
    if count == 0 { drop(Box::from_raw(this as *mut PlugFrame)); }
    count
}
unsafe extern "system" fn frame_resize_view(this: *mut c_void, view: *mut c_void, rect: *mut ViewRect) -> Tresult {
    let frame = &*(this as *const PlugFrame);
    if rect.is_null() { return 2; }
    let (width, height) = ((*rect).right - (*rect).left, (*rect).bottom - (*rect).top);
    if let Some(hwnd) = frame.hwnd {
        let _ = SetWindowPos(
            HWND(hwnd as *mut c_void), None, 0, 0,
            width.clamp(200, 2400), height.clamp(150, 1600),
            SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE,
        );
    }
    // onSize in the same callstack, per the resize protocol.
    let target = if view.is_null() { frame.view } else { view };
    if !target.is_null() {
        let view_vtable = &**(target as *const *const IPlugViewVTable);
        let mut size = ViewRect { left: 0, top: 0, right: width, bottom: height };
        let _ = (view_vtable.on_size)(target, &mut size);
    }
    K_RESULT_OK
}
static FRAME_VTABLE: IPlugFrameVTable = IPlugFrameVTable {
    unknown: FUnknownVTable { query_interface: frame_qi, add_ref: frame_add_ref, release: frame_release },
    resize_view: frame_resize_view,
};
fn plug_frame(view: *mut c_void) -> *mut c_void {
    Box::into_raw(Box::new(PlugFrame {
        vtable: &FRAME_VTABLE, ref_count: 1, hwnd: None, view,
    })) as *mut c_void
}

// Parameter changes: editor performEdit values reach the processor
// through ProcessData inputParameterChanges, or the editor is
// decorative for separated plug-ins.
#[repr(C)]
struct IParamValueQueueVTable {
    unknown: FUnknownVTable,
    get_parameter_id: unsafe extern "system" fn(*mut c_void) -> u32,
    get_point_count: unsafe extern "system" fn(*mut c_void) -> i32,
    get_point: unsafe extern "system" fn(*mut c_void, i32, *mut i32, *mut f64) -> Tresult,
    add_point: unsafe extern "system" fn(*mut c_void, i32, f64, *mut i32) -> Tresult,
}
#[repr(C)]
struct ParamValueQueue {
    vtable: *const IParamValueQueueVTable,
    ref_count: u32,
    parameter_id: u32,
    points: Vec<(i32, f64)>,
}
unsafe extern "system" fn queue_qi(this: *mut c_void, iid: *const Tuid, out: *mut *mut c_void) -> Tresult {
    let iid = &*iid;
    if *iid == iid_funknown() || *iid == iid_iparam_value_queue() {
        *out = this; queue_add_ref(this); K_RESULT_OK
    } else { *out = std::ptr::null_mut(); -1 }
}
unsafe extern "system" fn queue_add_ref(this: *mut c_void) -> u32 {
    let queue = &mut *(this as *mut ParamValueQueue);
    queue.ref_count += 1; queue.ref_count
}
unsafe extern "system" fn queue_release(this: *mut c_void) -> u32 {
    let queue = &mut *(this as *mut ParamValueQueue);
    queue.ref_count = queue.ref_count.saturating_sub(1);
    let count = queue.ref_count;
    if count == 0 { drop(Box::from_raw(this as *mut ParamValueQueue)); }
    count
}
unsafe extern "system" fn queue_get_id(this: *mut c_void) -> u32 {
    (*(this as *const ParamValueQueue)).parameter_id
}
unsafe extern "system" fn queue_get_count(this: *mut c_void) -> i32 {
    (*(this as *const ParamValueQueue)).points.len() as i32
}
unsafe extern "system" fn queue_get_point(this: *mut c_void, index: i32, offset: *mut i32, value: *mut f64) -> Tresult {
    match (&(*(this as *const ParamValueQueue)).points).get(index.max(0) as usize) {
        Some((found_offset, found_value)) => {
            if !offset.is_null() { *offset = *found_offset; }
            if !value.is_null() { *value = *found_value; }
            K_RESULT_OK
        }
        None => 1,
    }
}
unsafe extern "system" fn queue_add_point(this: *mut c_void, offset: i32, value: f64, index: *mut i32) -> Tresult {
    let queue = &mut *(this as *mut ParamValueQueue);
    queue.points.push((offset, value));
    if !index.is_null() { *index = queue.points.len() as i32 - 1; }
    K_RESULT_OK
}
static QUEUE_VTABLE: IParamValueQueueVTable = IParamValueQueueVTable {
    unknown: FUnknownVTable { query_interface: queue_qi, add_ref: queue_add_ref, release: queue_release },
    get_parameter_id: queue_get_id,
    get_point_count: queue_get_count,
    get_point: queue_get_point,
    add_point: queue_add_point,
};

#[repr(C)]
struct IParameterChangesVTable {
    unknown: FUnknownVTable,
    get_parameter_count: unsafe extern "system" fn(*mut c_void) -> i32,
    get_parameter_data: unsafe extern "system" fn(*mut c_void, i32) -> *mut c_void,
    add_parameter_data: unsafe extern "system" fn(*mut c_void, *const u32, *mut i32) -> *mut c_void,
}
#[repr(C)]
struct ParameterChanges {
    vtable: *const IParameterChangesVTable,
    ref_count: u32,
    queues: Vec<*mut c_void>,
}
unsafe extern "system" fn changes_qi(this: *mut c_void, iid: *const Tuid, out: *mut *mut c_void) -> Tresult {
    let iid = &*iid;
    if *iid == iid_funknown() || *iid == iid_iparameter_changes() {
        *out = this; changes_add_ref(this); K_RESULT_OK
    } else { *out = std::ptr::null_mut(); -1 }
}
unsafe extern "system" fn changes_add_ref(this: *mut c_void) -> u32 {
    let changes = &mut *(this as *mut ParameterChanges);
    changes.ref_count += 1; changes.ref_count
}
unsafe extern "system" fn changes_release(this: *mut c_void) -> u32 {
    let changes = &mut *(this as *mut ParameterChanges);
    changes.ref_count = changes.ref_count.saturating_sub(1);
    let count = changes.ref_count;
    if count == 0 {
        for queue in &changes.queues { release(*queue); }
        drop(Box::from_raw(this as *mut ParameterChanges));
    }
    count
}
unsafe extern "system" fn changes_get_count(this: *mut c_void) -> i32 {
    (*(this as *const ParameterChanges)).queues.len() as i32
}
unsafe extern "system" fn changes_get_data(this: *mut c_void, index: i32) -> *mut c_void {
    (&(*(this as *const ParameterChanges)).queues).get(index.max(0) as usize).copied().unwrap_or(std::ptr::null_mut())
}
unsafe extern "system" fn changes_add_data(this: *mut c_void, id: *const u32, index: *mut i32) -> *mut c_void {
    if id.is_null() { return std::ptr::null_mut(); }
    let changes = &mut *(this as *mut ParameterChanges);
    for (position, queue) in changes.queues.iter().enumerate() {
        if (*( *queue as *const ParamValueQueue)).parameter_id == *id {
            if !index.is_null() { *index = position as i32; }
            return *queue;
        }
    }
    let queue = Box::into_raw(Box::new(ParamValueQueue {
        vtable: &QUEUE_VTABLE, ref_count: 1, parameter_id: *id, points: Vec::new(),
    })) as *mut c_void;
    changes.queues.push(queue);
    if !index.is_null() { *index = changes.queues.len() as i32 - 1; }
    queue
}
static CHANGES_VTABLE: IParameterChangesVTable = IParameterChangesVTable {
    unknown: FUnknownVTable { query_interface: changes_qi, add_ref: changes_add_ref, release: changes_release },
    get_parameter_count: changes_get_count,
    get_parameter_data: changes_get_data,
    add_parameter_data: changes_add_data,
};
fn parameter_changes(edits: &[(u32, f64)]) -> *mut c_void {
    let changes = Box::into_raw(Box::new(ParameterChanges {
        vtable: &CHANGES_VTABLE, ref_count: 1, queues: Vec::new(),
    })) as *mut c_void;
    unsafe {
        for (id, value) in edits {
            let queue = changes_add_data(changes, id, std::ptr::null_mut());
            if !queue.is_null() {
                let _ = queue_add_point(queue, 0, *value, std::ptr::null_mut());
            }
        }
    }
    changes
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
    host: *mut c_void,
    dll_path: String,
    host_context: String,
}

fn load_factory(path: &str) -> Result<Factory, String> {
    // .vst3 bundle on Windows: Contents/x86_64-win/<name>.vst3 (DLL).
    let dll_path = resolve_bundle_dll(path);
    unsafe {
        // LOAD_WITH_ALTERED_SEARCH_PATH: resolve the module's own
        // dependency DLLs from its folder. WaveShell and other shell
        // modules ship sibling DLLs; the default search path misses
        // them and the whole shell fails to load (no plugins listed).
        let module = LoadLibraryExW(
            windows::core::PCWSTR(wide(&dll_path).as_ptr()),
            None,
            LOAD_WITH_ALTERED_SEARCH_PATH,
        )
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
        let factory = match query_interface(factory, &factory_iid()) {
            Some(queried) => {
                release(factory);
                queried
            }
            None => factory,
        };
        // Host context BEFORE any class enumeration/resolution:
        // WaveShell appends edit-controller classes after
        // setHostContext and every index shifts, so resolving by a
        // pre-context index loads the wrong plug-in.
        let host = host_application();
        let host_context = if let Some(factory3) = query_interface(factory, &iid_iplugin_factory3()) {
            let vtable = &**(factory3 as *const *const IPluginFactory3VTable);
            let result = (vtable.set_host_context)(factory3, host);
            release(factory3);
            format!("IPluginFactory3::setHostContext result={result}")
        } else { "IPluginFactory3 unavailable; setHostContext not called".to_string() };
        Ok(Factory { module, factory, host, dll_path, host_context })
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

struct ClassInventory { count_classes: i32, classes: Vec<(i32, PClassInfo)>, get_class_info_failures: i32 }
fn factory_class_inventory(factory: &Factory) -> ClassInventory {
    unsafe {
        let vtable = &**(factory.factory as *const *const IPluginFactoryVTable);
        let count = (vtable.count_classes)(factory.factory);
        let mut classes = Vec::new(); let mut failures = 0;
        for index in 0..count.max(0) {
            let mut info = PClassInfo { cid: [0; 16], cardinality: 0, category: [0; 32], name: [0; 64] };
            if (vtable.get_class_info)(factory.factory, index, &mut info) == K_RESULT_OK { classes.push((index, info)); } else { failures += 1; }
        }
        ClassInventory { count_classes: count, classes, get_class_info_failures: failures }
    }
}
fn factory_classes(factory: &Factory) -> Vec<PClassInfo> { factory_class_inventory(factory).classes.into_iter().map(|(_,c)|c).collect() }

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
    // Authorization-adjacent info that VST3 actually exposes:
    // factory vendor/url/email + per-class vendor/version/
    // subCategories via IPluginFactory2. There is no standard
    // license-status API; Electron labels that honestly.
    let (factory_vendor, factory_url) = unsafe {
        let vtable = &**(factory.factory as *const *const IPluginFactoryVTable);
        let mut info = PFactoryInfo { vendor: [0; 64], url: [0; 256], email: [0; 128], flags: 0 };
        if (vtable.get_factory_info)(factory.factory, &mut info as *mut PFactoryInfo as *mut c_void) == K_RESULT_OK {
            (c_string(&info.vendor), c_string(&info.url))
        } else { (String::new(), String::new()) }
    };
    let factory2 = unsafe { query_interface(factory.factory, &factory2_iid()) };
    let inventory = factory_class_inventory(&factory);
    let audio_module_count = inventory.classes.iter().filter(|(_,i)| c_string(&i.category).contains("Audio Module Class")).count();
    let mut categories = std::collections::BTreeMap::new();
    for (_,i) in &inventory.classes { *categories.entry(c_string(&i.category)).or_insert(0usize) += 1; }
    let diagnostics = serde_json::json!({
        "shellPath": path, "dllPath": factory.dll_path, "countClasses": inventory.count_classes,
        "enumeratedClasses": inventory.classes.len(), "audioModuleCount": audio_module_count,
        "getClassInfoFailures": inventory.get_class_info_failures, "categories": categories,
        "enumerationMethod": "factory enumerate only (no instantiation during scan); instantiate by classId on select",
        "hostContext": factory.host_context, "factory2": factory2.is_some(),
        "failedStage": if inventory.count_classes <= 0 { "countClasses" } else if audio_module_count == 0 { "audio-module-filter" } else { "" },
    });
    let classes: Vec<serde_json::Value> = inventory.classes
        .iter()
        .map(|(index, info)| {
            let mut vendor = factory_vendor.clone();
            let mut version = String::new();
            let mut sub_categories = String::new();
            let mut sdk_version = String::new();
            if let Some(factory2) = factory2 {
                unsafe {
                    let vtable = &**(factory2 as *const *const IPluginFactory2VTable);
                    let mut info2 = PClassInfo2 { cid: [0; 16], cardinality: 0, category: [0; 32], name: [0; 64], class_flags: 0, sub_categories: [0; 128], vendor: [0; 64], version: [0; 64], sdk_version: [0; 64] };
                    if (vtable.get_class_info2)(factory2, *index, &mut info2) == K_RESULT_OK {
                        if !c_string(&info2.vendor).is_empty() { vendor = c_string(&info2.vendor); }
                        version = c_string(&info2.version);
                        sub_categories = c_string(&info2.sub_categories);
                        sdk_version = c_string(&info2.sdk_version);
                    }
                }
            }
            serde_json::json!({
                "classId": tuid_to_hex(&info.cid),
                "category": c_string(&info.category),
                "name": c_string(&info.name),
                "path": path,
                "moduleName": module_name,
                "isWaveShell": is_waveshell,
                "vendor": vendor,
                "version": version,
                "subCategories": sub_categories,
                "sdkVersion": sdk_version,
            })
        })
        .collect();
    if let Some(factory2) = factory2 { unsafe { release(factory2); } }
    unsafe {
        release(factory.factory);
        release(factory.host);
        let _ = FreeLibrary(factory.module);
    }
    Ok(serde_json::json!({
        "factoryVendor": factory_vendor,
        "factoryUrl": factory_url,
        "path": path,
        "moduleName": module_name,
        "isWaveShell": is_waveshell,
        "diagnostics": diagnostics,
        "classes": classes,
    }))
}

/// Editor/controller state shared with the dedicated editor
/// thread, which owns the HWND and its message pump (a window's
/// messages only arrive on the thread that created it; the old
/// code created the window on the audio loop and pumped on
/// another thread, so editors could not receive input).
pub struct EditorShared {
    factory: *mut c_void,
    host: *mut c_void,
    component: *mut c_void,
    controller: *mut c_void,
    component_connection: *mut c_void,
    controller_connection: *mut c_void,
    view: *mut c_void,
    frame: *mut c_void,
    editor_hwnd: Option<isize>,
    handler: *mut c_void,
    name: String,
    slot_id: String,
    always_on_top: bool,
    position: Option<(i32, i32)>,
}

// COM pointers are only dereferenced under the shared Mutex or on
// the editor thread that owns the view.
unsafe impl Send for EditorShared {}

pub struct WindowsPlugin {
    module: HMODULE,
    factory: *mut c_void,
    host: *mut c_void,
    param_edits: std::sync::Arc<std::sync::Mutex<Vec<(u32, f64)>>>,
    component: *mut c_void,
    processor: *mut c_void,
    editor: std::sync::Arc<std::sync::Mutex<EditorShared>>,
    editor_thread: Option<std::thread::JoinHandle<()>>,
    restart_flags: std::sync::Arc<std::sync::atomic::AtomicI32>,
    name: String,
    /// Main-bus channel counts after arrangement negotiation
    /// (1 = mono plugin, 2 = stereo). Mismatched plugins are
    /// adapted (mono sum in, duplicate out), never silently
    /// fed a bus shape they rejected.
    in_channels: usize,
    out_channels: usize,
    input_buses: i32,
    output_buses: i32,
    /// Channel count per bus (main first), for aux/sidechain buses.
    in_bus_channels: Vec<usize>,
    out_bus_channels: Vec<usize>,
    in_left: Vec<f32>,
    in_right: Vec<f32>,
    out_left: Vec<f32>,
    out_right: Vec<f32>,
    silence: Vec<f32>,
    aux_out: Vec<f32>,
}

// Plugin objects are only touched under the chain Mutex / audio thread.
unsafe impl Send for WindowsPlugin {}

const MAX_BLOCK: usize = 4096;
const K_AUDIO: i32 = 0;
const K_INPUT: i32 = 0;
const K_OUTPUT: i32 = 1;
const SPEAKER_STEREO: u64 = 0x3; // kSpeakerL | kSpeakerR
const SPEAKER_MONO: u64 = 0x4; // kSpeakerC

pub fn load_plugin(slot: &SlotConfig) -> Result<LoadedPlugin, String> {
    let factory = load_factory(&slot.path)?;
    let classes = factory_classes(&factory);
    let mut audio_classes: Vec<&PClassInfo> = classes
        .iter()
        .filter(|info| c_string(&info.category).contains("Audio Module Class"))
        .collect();
    if audio_classes.is_empty() {
        // Some shells label classes differently; never instantiate a
        // controller/view class, but do not hide named component classes.
        audio_classes = classes.iter().filter(|info| { let c=c_string(&info.category).to_lowercase(); !c.contains("controller") && !c.contains("view") && !c_string(&info.name).is_empty() }).collect();
    }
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
    // Verify identity: classId resolved after setHostContext (never a
    // cached index); the factory-reported name is the truth, not the
    // saved slot label.
    let factory_name = c_string(&chosen.name);
    if let Some(requested) = &slot.class_id {
        debug_assert!(requested.eq_ignore_ascii_case(&class_id));
    }
    let name = if factory_name.is_empty() { slot.name.clone() } else { factory_name };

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
            release(factory.host);
            let _ = FreeLibrary(factory.module);
            return Err(format!("createInstance(IComponent) failed ({result})"));
        }
        let component_vtable = &**(component as *const *const IComponentVTable);
        if (component_vtable.initialize)(component, factory.host) != K_RESULT_OK {
            release(component);
            release(factory.factory);
            release(factory.host);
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

        // Bus arrangement negotiation. Prefer stereo; mono-only
        // plugins get a mono arrangement and are adapted in
        // process() (sum in, duplicate out); plugins rejecting
        // both keep their default arrangement and we adapt to
        // whatever channel counts they report. Feeding a stereo
        // bus to a plugin that rejected it is never done silently.
        let input_buses = (component_vtable.get_bus_count)(component, K_AUDIO, K_INPUT);
        let output_buses = (component_vtable.get_bus_count)(component, K_AUDIO, K_OUTPUT);
        if output_buses < 1 {
            (component_vtable.terminate)(component);
            release(processor);
            release(component);
            release(factory.factory);
            release(factory.host);
            let _ = FreeLibrary(factory.module);
            return Err("plugin has no audio output bus".into());
        }
        let bus_channels = |direction: i32, index: i32| -> usize {
            let mut arrangement: u64 = 0;
            if (processor_vtable.get_bus_arrangement)(processor, direction, index, &mut arrangement)
                == K_RESULT_OK
            {
                (arrangement.count_ones() as usize).clamp(1, 8)
            } else {
                2
            }
        };
        let current_arrangement = |direction: i32, index: i32| -> u64 {
            let mut arrangement: u64 = 0;
            if (processor_vtable.get_bus_arrangement)(processor, direction, index, &mut arrangement) == K_RESULT_OK && arrangement != 0 {
                arrangement
            } else { SPEAKER_STEREO }
        };
        let try_arrangement = |arrangement_value: u64| -> bool {
            // Negotiate the MAIN bus; aux/sidechain buses keep the
            // arrangement the plug-in declared (forcing stereo on a
            // mono sidechain rejects the whole proposal).
            let mut in_arr: Vec<u64> = (0..input_buses.max(0)).map(|i| current_arrangement(K_INPUT, i)).collect();
            let mut out_arr: Vec<u64> = (0..output_buses.max(0)).map(|i| current_arrangement(K_OUTPUT, i)).collect();
            if !in_arr.is_empty() { in_arr[0] = arrangement_value; }
            if !out_arr.is_empty() { out_arr[0] = arrangement_value; }
            (processor_vtable.set_bus_arrangements)(
                processor,
                if input_buses > 0 { in_arr.as_mut_ptr() } else { std::ptr::null_mut() },
                input_buses.max(0),
                out_arr.as_mut_ptr(),
                output_buses.max(0),
            ) == K_RESULT_OK
        };
        if !try_arrangement(SPEAKER_STEREO) {
            let _ = try_arrangement(SPEAKER_MONO);
        }
        let in_bus_channels: Vec<usize> =
            (0..input_buses.max(0)).map(|index| bus_channels(K_INPUT, index)).collect();
        let out_bus_channels: Vec<usize> =
            (0..output_buses.max(0)).map(|index| bus_channels(K_OUTPUT, index)).collect();
        let in_channels = in_bus_channels.first().copied().unwrap_or(0);
        let out_channels = out_bus_channels.first().copied().unwrap_or(2);
        // All buses start inactive; activate only the routed main
        // in/out. Unrouted aux/sidechain/multi-out buses stay
        // inactive (valid silent buffers are still provided in
        // process) until a routing assignment activates them.
        if input_buses > 0 {
            let _ = (component_vtable.activate_bus)(component, K_AUDIO, K_INPUT, 0, 1);
        }
        if output_buses > 0 {
            let _ = (component_vtable.activate_bus)(component, K_AUDIO, K_OUTPUT, 0, 1);
        }
        // 32-bit float only; a 64-bit-only plugin fails this slot
        // (dry bypass) instead of processing garbage.
        if (processor_vtable.can_process_sample_size)(processor, 0) != K_RESULT_OK {
            (component_vtable.terminate)(component);
            release(processor);
            release(component);
            release(factory.factory);
            release(factory.host);
            let _ = FreeLibrary(factory.module);
            return Err("plugin cannot process 32-bit float".into());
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
            release(factory.host);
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
            inner: {
                let restart_flags =
                    std::sync::Arc::new(std::sync::atomic::AtomicI32::new(0));
                let param_edits = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
                let handler = component_handler(restart_flags.clone(), param_edits.clone());
                WindowsPlugin {
                    module: factory.module,
                    factory: factory.factory,
                    host: factory.host,
                    param_edits,
                    component,
                    processor,
                    editor: std::sync::Arc::new(std::sync::Mutex::new(EditorShared {
                        factory: factory.factory,
                        host: factory.host,
                        component,
                        controller: std::ptr::null_mut(),
                        component_connection: std::ptr::null_mut(),
                        controller_connection: std::ptr::null_mut(),
                        view: std::ptr::null_mut(),
                        frame: std::ptr::null_mut(),
                        editor_hwnd: None,
                        handler,
                        name: name.clone(),
                        slot_id: slot.id.clone(),
                        always_on_top: false,
                        position: None,
                    })),
                    editor_thread: None,
                    restart_flags,
                    name,
                    in_channels,
                    out_channels,
                    input_buses,
                    output_buses,
                    in_bus_channels,
                    out_bus_channels,
                    in_left: vec![0.0; MAX_BLOCK],
                    in_right: vec![0.0; MAX_BLOCK],
                    out_left: vec![0.0; MAX_BLOCK],
                    out_right: vec![0.0; MAX_BLOCK],
                    silence: vec![0.0; MAX_BLOCK],
                    aux_out: vec![0.0; MAX_BLOCK],
                }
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
        // Adapt to the negotiated main-bus shape: mono plugins get
        // the L+R sum, stereo plugins get L/R as-is.
        for (index, frame) in interleaved_stereo.chunks_exact(2).enumerate() {
            if self.in_channels == 1 {
                self.in_left[index] = (frame[0] + frame[1]) * 0.5;
                self.in_right[index] = self.in_left[index];
            } else {
                self.in_left[index] = frame[0];
                self.in_right[index] = frame[1];
            }
        }
        self.silence[..frames].fill(0.0);
        self.aux_out[..frames].fill(0.0);
        unsafe {
            // One AudioBusBuffers per bus. Main bus carries the
            // signal; aux/sidechain inputs are silence (flagged),
            // aux outputs are discarded into a scratch buffer.
            // Providing fewer buses than the plugin declared is a
            // common host crash with sidechain plugins.
            let mut in_ptrs: Vec<Vec<*mut f32>> = Vec::new();
            let mut in_buses: Vec<AudioBusBuffers> = Vec::new();
            for (bus_index, &channels) in self.in_bus_channels.iter().enumerate() {
                let mut ptrs: Vec<*mut f32> = Vec::new();
                for channel in 0..channels {
                    ptrs.push(if bus_index == 0 && channel == 0 {
                        self.in_left.as_mut_ptr()
                    } else if bus_index == 0 && channel == 1 {
                        self.in_right.as_mut_ptr()
                    } else {
                        self.silence.as_mut_ptr()
                    });
                }
                in_buses.push(AudioBusBuffers {
                    num_channels: channels as i32,
                    silence_flags: if bus_index == 0 { 0 } else { (1u64 << channels.min(63)) - 1 },
                    channel_buffers: ptrs.as_mut_ptr(),
                });
                in_ptrs.push(ptrs);
            }
            let mut out_ptrs: Vec<Vec<*mut f32>> = Vec::new();
            let mut out_buses: Vec<AudioBusBuffers> = Vec::new();
            for (bus_index, &channels) in self.out_bus_channels.iter().enumerate() {
                let mut ptrs: Vec<*mut f32> = Vec::new();
                for channel in 0..channels {
                    ptrs.push(if bus_index == 0 && channel == 0 {
                        self.out_left.as_mut_ptr()
                    } else if bus_index == 0 && channel == 1 {
                        self.out_right.as_mut_ptr()
                    } else {
                        self.aux_out.as_mut_ptr()
                    });
                }
                out_buses.push(AudioBusBuffers {
                    num_channels: channels as i32,
                    silence_flags: 0,
                    channel_buffers: ptrs.as_mut_ptr(),
                });
                out_ptrs.push(ptrs);
            }
            let edits: Vec<(u32, f64)> = self.param_edits.lock().map(|mut queue| std::mem::take(&mut *queue)).unwrap_or_default();
            let changes = if edits.is_empty() { std::ptr::null_mut() } else { parameter_changes(&edits) };
            let mut data = ProcessData {
                process_mode: 0,
                symbolic_sample_size: 0,
                num_samples: frames as i32,
                num_inputs: self.input_buses.max(0),
                num_outputs: self.output_buses.max(0),
                inputs: if in_buses.is_empty() { std::ptr::null_mut() } else { in_buses.as_mut_ptr() },
                outputs: out_buses.as_mut_ptr(),
                input_parameter_changes: changes,
                output_parameter_changes: std::ptr::null_mut(),
                input_events: std::ptr::null_mut(),
                output_events: std::ptr::null_mut(),
                process_context: std::ptr::null_mut(),
            };
            let vtable = &**(self.processor as *const *const IAudioProcessorVTable);
            let processed = (vtable.process)(self.processor, &mut data) == K_RESULT_OK;
            if !changes.is_null() { release(changes); }
            if !processed {
                return false;
            }
            // Keep pointer vectors alive until process returns.
            drop(in_ptrs);
            drop(out_ptrs);
        }
        for (index, frame) in interleaved_stereo.chunks_exact_mut(2).enumerate() {
            frame[0] = crate::dsp::sanitize(self.out_left[index]);
            // Mono output duplicates to both channels.
            frame[1] = crate::dsp::sanitize(if self.out_channels == 1 {
                self.out_left[index]
            } else {
                self.out_right[index]
            });
        }
        true
    }

    /// Some(samples) after restartComponent reported a change;
    /// latency is re-read from the processor.
    pub fn poll_latency_change(&mut self) -> Option<u32> {
        let flags = self
            .restart_flags
            .swap(0, std::sync::atomic::Ordering::SeqCst);
        if flags == 0 {
            return None;
        }
        unsafe {
            let vtable = &**(self.processor as *const *const IAudioProcessorVTable);
            // kIoChanged (2): re-read bus shapes instead of assuming.
            if flags & 2 != 0 {
                let component_vtable = &**(self.component as *const *const IComponentVTable);
                self.input_buses = (component_vtable.get_bus_count)(self.component, K_AUDIO, K_INPUT).max(0);
                self.output_buses = (component_vtable.get_bus_count)(self.component, K_AUDIO, K_OUTPUT).max(1);
                let channels = |direction: i32, count: i32| -> Vec<usize> {
                    (0..count).map(|index| {
                        let mut arrangement: u64 = 0;
                        if (vtable.get_bus_arrangement)(self.processor, direction, index, &mut arrangement) == K_RESULT_OK {
                            (arrangement.count_ones() as usize).clamp(1, 8)
                        } else { 2 }
                    }).collect()
                };
                self.in_bus_channels = channels(K_INPUT, self.input_buses);
                self.out_bus_channels = channels(K_OUTPUT, self.output_buses);
                self.in_channels = self.in_bus_channels.first().copied().unwrap_or(0);
                self.out_channels = self.out_bus_channels.first().copied().unwrap_or(2);
            }
            Some((vtable.get_latency_samples)(self.processor))
        }
    }

    pub fn open_editor(&mut self, always_on_top: bool, position: Option<(i32, i32)>) -> Result<(), String> {
        if let Ok(mut guard) = self.editor.lock() {
            guard.always_on_top = always_on_top;
            if position.is_some() { guard.position = position; }
            if let Some(hwnd) = guard.editor_hwnd {
                // Already open: focus it (multiple popups, one per slot).
                unsafe {
                    let hwnd = HWND(hwnd as *mut c_void);
                    let _ = ShowWindow(hwnd, SW_RESTORE);
                    let _ = SetForegroundWindow(hwnd);
                    apply_topmost(hwnd, always_on_top);
                }
                return Ok(());
            }
        }
        if self.editor_thread.as_ref().is_some_and(|thread| !thread.is_finished()) {
            return Ok(());
        }
        self.editor_thread = None;
        // Dedicated editor thread owns controller creation, the
        // HWND, view attach and the message pump. The audio loop
        // never blocks on editor creation or plugin GUI code.
        let shared = self.editor.clone();
        let thread = std::thread::Builder::new()
            .name(format!("vst3-editor-{}", self.name))
            .spawn(move || editor_thread_main(shared))
            .map_err(|error| format!("editor thread spawn failed: {error}"))?;
        self.editor_thread = Some(thread);
        Ok(())
    }
    pub fn close_editor(&mut self) {
        if let Ok(guard) = self.editor.lock() {
            if let Some(hwnd) = guard.editor_hwnd {
                unsafe { let _ = PostMessageW(HWND(hwnd as *mut c_void), WM_CLOSE, WPARAM(0), LPARAM(0)); }
            }
        }
    }
    pub fn set_always_on_top(&mut self, always_on_top: bool) {
        if let Ok(mut guard) = self.editor.lock() {
            guard.always_on_top = always_on_top;
            if let Some(hwnd) = guard.editor_hwnd {
                unsafe { apply_topmost(HWND(hwnd as *mut c_void), always_on_top); }
            }
        }
    }
}
unsafe fn apply_topmost(hwnd: HWND, always_on_top: bool) {
    let insert_after = if always_on_top { HWND_TOPMOST } else { HWND_NOTOPMOST };
    let _ = SetWindowPos(hwnd, insert_after, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
}

/// Ensure the edit controller exists, is initialized, has the
/// component handler registered, and has received the component
/// state (setComponentState) so its UI shows current values
/// instead of defaults. Runs on the editor thread.
fn ensure_controller(shared: &mut EditorShared) -> Result<*mut c_void, String> {
    if !shared.controller.is_null() {
        return Ok(shared.controller);
    }
    unsafe {
        // Combined vs separated is an FUnknown query, never a cast.
        let mut separated = false;
        let controller = if let Some(controller) =
            query_interface(shared.component, &iid_iedit_controller())
        {
            controller
        } else {
            separated = true;
            let component_vtable = &**(shared.component as *const *const IComponentVTable);
            let mut controller_cid: Tuid = [0; 16];
            if (component_vtable.get_controller_class_id)(shared.component, &mut controller_cid)
                != K_RESULT_OK
            {
                return Err("plugin has no edit controller".into());
            }
            let factory_vtable = &**(shared.factory as *const *const IPluginFactoryVTable);
            let mut controller: *mut c_void = std::ptr::null_mut();
            let result = (factory_vtable.create_instance)(
                shared.factory,
                &controller_cid,
                &iid_iedit_controller(),
                &mut controller,
            );
            if result != K_RESULT_OK || controller.is_null() {
                return Err(format!("createInstance(IEditController) failed ({result})"));
            }
            let controller_vtable = &**(controller as *const *const IEditControllerVTable);
            // Same host context as factory/component, consistently.
            let _ = (controller_vtable.initialize)(controller, shared.host);
            controller
        };
        // Connect separated halves through IConnectionPoint both
        // ways; without this the editor can never talk to its
        // processor (preset banks, meters, handshakes). Disconnect
        // happens in Drop, before either half terminates.
        if separated {
            let component_cp = query_interface(shared.component, &iid_iconnection_point());
            let controller_cp = query_interface(controller, &iid_iconnection_point());
            if let (Some(component_cp), Some(controller_cp)) = (component_cp, controller_cp) {
                let component_vtable = &**(component_cp as *const *const IConnectionPointVTable);
                let controller_vtable_cp = &**(controller_cp as *const *const IConnectionPointVTable);
                let _ = (component_vtable.connect)(component_cp, controller_cp);
                let _ = (controller_vtable_cp.connect)(controller_cp, component_cp);
                shared.component_connection = component_cp;
                shared.controller_connection = controller_cp;
            } else {
                if let Some(cp) = component_cp { release(cp); }
                if let Some(cp) = controller_cp { release(cp); }
            }
        }
        let controller_vtable = &**(controller as *const *const IEditControllerVTable);
        // Handler first: state sync must not trigger edit callbacks
        // into a handler that is not registered yet.
        let _ = (controller_vtable.set_component_handler)(controller, shared.handler);
        // Sync controller UI from the processor's current state.
        let component_vtable = &**(shared.component as *const *const IComponentVTable);
        let state_stream = memory_stream(Vec::new());
        if (component_vtable.get_state)(shared.component, state_stream) == K_RESULT_OK {
            // Rewind and hand the same blob to the controller.
            let stream = &mut *(state_stream as *mut MemoryStream);
            let data = stream.data.clone();
            if !data.is_empty() {
                let sync_stream = memory_stream(data);
                let _ = (controller_vtable.set_component_state)(controller, sync_stream);
                release(sync_stream);
            }
        }
        release(state_stream);
        shared.controller = controller;
        Ok(controller)
    }
}

struct EditorWindowData {
    slot_id: String,
    shared: std::sync::Arc<std::sync::Mutex<EditorShared>>,
}

fn editor_thread_main(shared: std::sync::Arc<std::sync::Mutex<EditorShared>>) {
    // Create controller + view + window under the lock, pump
    // without it, tear down under it again.
    let window_data = Box::into_raw(Box::new(EditorWindowData {
        slot_id: shared.lock().map(|guard| guard.slot_id.clone()).unwrap_or_default(),
        shared: shared.clone(),
    }));
    let hwnd = {
        let Ok(mut guard) = shared.lock() else { return };
        if guard.editor_hwnd.is_some() {
            return;
        }
        let controller = match ensure_controller(&mut guard) {
            Ok(controller) => controller,
            Err(_) => return,
        };
        unsafe {
            let controller_vtable = &**(controller as *const *const IEditControllerVTable);
            let view =
                (controller_vtable.create_view)(controller, b"editor\0".as_ptr() as *const c_char);
            if view.is_null() {
                return;
            }
            let view_vtable = &**(view as *const *const IPlugViewVTable);
            // Frame first: plug-in-initiated resize must reach us.
            let frame = plug_frame(view);
            let _ = (view_vtable.set_frame)(view, frame);
            if (view_vtable.is_platform_type_supported)(view, b"HWND\0".as_ptr() as *const c_char)
                != K_RESULT_OK
            {
                let _ = (view_vtable.set_frame)(view, std::ptr::null_mut());
                release(frame);
                release(view);
                return;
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
            let title = wide(&format!("{} — VST3", guard.name));
            let (pos_x, pos_y) = guard.position.unwrap_or((CW_USEDEFAULT, CW_USEDEFAULT));
            let ex_style = if guard.always_on_top { WS_EX_TOPMOST } else { WINDOW_EX_STYLE::default() };
            let hwnd = match CreateWindowExW(
                ex_style,
                windows::core::PCWSTR(class_name.as_ptr()),
                windows::core::PCWSTR(title.as_ptr()),
                WS_OVERLAPPEDWINDOW | WS_VISIBLE,
                pos_x,
                pos_y,
                width,
                height,
                None,
                None,
                instance,
                Some(window_data as *const c_void),
            ) {
                Ok(hwnd) => hwnd,
                Err(_) => {
                    let _ = (view_vtable.set_frame)(view, std::ptr::null_mut());
                    release(frame);
                    release(view);
                    return;
                }
            };
            (*(frame as *mut PlugFrame)).hwnd = Some(hwnd.0 as isize);
            if (view_vtable.attached)(view, hwnd.0 as *mut c_void, b"HWND\0".as_ptr() as *const c_char)
                != K_RESULT_OK
            {
                let _ = DestroyWindow(hwnd);
                let _ = (view_vtable.set_frame)(view, std::ptr::null_mut());
                release(frame);
                release(view);
                return;
            }
            // Host-initiated size: onSize after attached.
            let mut size = ViewRect { left: 0, top: 0, right: width, bottom: height };
            let _ = (view_vtable.on_size)(view, &mut size);
            guard.view = view;
            guard.frame = frame;
            guard.editor_hwnd = Some(hwnd.0 as isize);
            hwnd
        }
    };
    let _ = hwnd;
    // Message pump on the thread that created the window.
    unsafe {
        let mut message = MSG::default();
        while GetMessageW(&mut message, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&message);
            DispatchMessageW(&message);
        }
    }
    // Window closed: detach and release the view here, on the
    // editor thread, never on the audio loop.
    if let Ok(mut guard) = shared.lock() {
        unsafe {
            if !guard.view.is_null() {
                let view_vtable = &**(guard.view as *const *const IPlugViewVTable);
                let _ = (view_vtable.removed)(guard.view);
                let _ = (view_vtable.set_frame)(guard.view, std::ptr::null_mut());
                release(guard.view);
                guard.view = std::ptr::null_mut();
            }
            if !guard.frame.is_null() {
                release(guard.frame);
                guard.frame = std::ptr::null_mut();
            }
            guard.editor_hwnd = None;
        }
    }
}

unsafe extern "system" fn editor_wnd_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if message == WM_CREATE {
        let create = &*(lparam.0 as *const CREATESTRUCTW);
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, create.lpCreateParams as isize);
        return LRESULT(0);
    }
    if message == WM_SIZE || message == WM_KEYDOWN || message == WM_KEYUP
        || message == WM_SETFOCUS || message == WM_KILLFOCUS
    {
        let data_ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut EditorWindowData;
        if !data_ptr.is_null() {
            if let Ok(guard) = (*data_ptr).shared.try_lock() {
                if !guard.view.is_null() {
                    let view_vtable = &**(guard.view as *const *const IPlugViewVTable);
                    if message == WM_SIZE {
                        let mut client = RECT::default();
                        if GetClientRect(hwnd, &mut client).is_ok() {
                            let mut rect = ViewRect { left: 0, top: 0, right: client.right, bottom: client.bottom };
                            // Host resize protocol: check constraint, then onSize.
                            let _ = (view_vtable.check_size_constraint)(guard.view, &mut rect);
                            let _ = (view_vtable.on_size)(guard.view, &mut rect);
                        }
                    } else if message == WM_KEYDOWN || message == WM_KEYUP {
                        let modifiers: i16 = {
                            extern "system" { fn GetKeyState(vkey: i32) -> i16; }
                            let mut mods = 0i16;
                            if GetKeyState(0x10) < 0 { mods |= 1; }
                            if GetKeyState(0x12) < 0 { mods |= 2; }
                            if GetKeyState(0x11) < 0 { mods |= 8; }
                            mods
                        };
                        let key = wparam.0 as u16;
                        let handled = if message == WM_KEYDOWN {
                            (view_vtable.on_key_down)(guard.view, key, key as i16, modifiers)
                        } else {
                            (view_vtable.on_key_up)(guard.view, key, key as i16, modifiers)
                        };
                        if handled == K_RESULT_OK { return LRESULT(0); }
                    } else {
                        let _ = (view_vtable.on_focus)(guard.view, if message == WM_SETFOCUS { 1 } else { 0 });
                    }
                }
            }
        }
        if message != WM_SIZE { return DefWindowProcW(hwnd, message, wparam, lparam); }
        return LRESULT(0);
    }
    if message == WM_CLOSE {
        // Report final position so Electron remembers it per slot.
        let slot_ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut EditorWindowData;
        let slot_id = if slot_ptr.is_null() { String::new() } else { (*slot_ptr).slot_id.clone() };
        let mut rect = RECT::default();
        if GetWindowRect(hwnd, &mut rect).is_ok() {
            eprintln!("{}", serde_json::json!({"type": "editor-closed", "slotId": slot_id, "x": rect.left, "y": rect.top}));
        }
        let _ = DestroyWindow(hwnd);
        return LRESULT(0);
    }
    if message == WM_DESTROY {
        let slot_ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut EditorWindowData;
        if !slot_ptr.is_null() { drop(Box::from_raw(slot_ptr)); SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0); }
        PostQuitMessage(0);
        return LRESULT(0);
    }
    DefWindowProcW(hwnd, message, wparam, lparam)
}

impl Drop for WindowsPlugin {
    fn drop(&mut self) {
        // Close the editor window and join its thread first, so
        // the view/controller are gone before the component and
        // module are released.
        let hwnd = self
            .editor
            .lock()
            .ok()
            .and_then(|guard| guard.editor_hwnd);
        if let Some(hwnd) = hwnd {
            unsafe {
                let _ = PostMessageW(HWND(hwnd as *mut c_void), WM_CLOSE, WPARAM(0), LPARAM(0));
            }
        }
        if let Some(thread) = self.editor_thread.take() {
            let _ = thread.join();
        }
        unsafe {
            if let Ok(mut guard) = self.editor.lock() {
                if !guard.view.is_null() {
                    let view_vtable = &**(guard.view as *const *const IPlugViewVTable);
                    let _ = (view_vtable.removed)(guard.view);
                    let _ = (view_vtable.set_frame)(guard.view, std::ptr::null_mut());
                    release(guard.view);
                    guard.view = std::ptr::null_mut();
                }
                if !guard.frame.is_null() {
                    release(guard.frame);
                    guard.frame = std::ptr::null_mut();
                }
                // Disconnect the halves before either terminates.
                if !guard.component_connection.is_null() && !guard.controller_connection.is_null() {
                    let component_vtable = &**(guard.component_connection as *const *const IConnectionPointVTable);
                    let controller_vtable = &**(guard.controller_connection as *const *const IConnectionPointVTable);
                    let _ = (component_vtable.disconnect)(guard.component_connection, guard.controller_connection);
                    let _ = (controller_vtable.disconnect)(guard.controller_connection, guard.component_connection);
                }
                if !guard.component_connection.is_null() {
                    release(guard.component_connection);
                    guard.component_connection = std::ptr::null_mut();
                }
                if !guard.controller_connection.is_null() {
                    release(guard.controller_connection);
                    guard.controller_connection = std::ptr::null_mut();
                }
                if !guard.controller.is_null() {
                    let controller_vtable =
                        &**(guard.controller as *const *const IEditControllerVTable);
                    let _ = (controller_vtable.set_component_handler)(
                        guard.controller,
                        std::ptr::null_mut(),
                    );
                    let _ = (controller_vtable.terminate)(guard.controller);
                    release(guard.controller);
                    guard.controller = std::ptr::null_mut();
                }
                if !guard.handler.is_null() {
                    release(guard.handler);
                    guard.handler = std::ptr::null_mut();
                }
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
            if !self.host.is_null() {
                release(self.host);
            }
            let _ = FreeLibrary(self.module);
            let _ = RECT::default();
            let _ = GUID::zeroed();
        }
    }
}
