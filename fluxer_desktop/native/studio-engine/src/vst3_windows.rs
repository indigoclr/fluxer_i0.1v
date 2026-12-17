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
//! Any failure fails only that slot (its track is silenced,
//! never dry, unless manually bypassed). A hard crash takes
//! down this engine process only; Electron restarts it and blacklists
//! the offending slot. Unverified on real plugins until Windows
//! real-device acceptance (SPEC §6).

#![cfg(windows)]
#![allow(non_snake_case)]

use crate::config::SlotConfig;
use crate::vst3::LoadedPlugin;
use std::ffi::{c_char, c_void, OsStr};
use std::os::windows::ffi::OsStrExt;
use windows::core::GUID;
use windows::Win32::Foundation::{FreeLibrary, HINSTANCE, HMODULE, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{UpdateWindow, COLOR_WINDOW, HBRUSH};
use windows::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress, LoadLibraryExW, LOAD_WITH_ALTERED_SEARCH_PATH};
use windows::Win32::UI::WindowsAndMessaging::*;

type Tresult = i32;
const K_RESULT_OK: Tresult = 0;
type Tuid = [u8; 16];

fn guid_bytes(data1: u32, data2: u16, data3: u16, data4: [u8; 8]) -> Tuid {
    crate::vst3::guid_bytes(data1, data2, data3, data4)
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
struct BusInfo {
    media_type: i32,
    direction: i32,
    channel_count: i32,
    name: [u16; 128],
    bus_type: i32,
    flags: u32, // kDefaultActive = 1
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
    if take > 0 {
        // Only now is `position` provably inside `data`: a
        // seek past the end (legal, capped) with a zero-byte
        // read must not even form an out-of-bounds pointer.
        std::ptr::copy_nonoverlapping(stream.data.as_ptr().add(stream.position), buffer as *mut u8, take);
    }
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
    // Size validation: unbounded state writes must not OOM the
    // engine. Reject (never truncate into a corrupt restore).
    if stream.position.saturating_add(bytes.len()) > crate::vst3::MAX_PLUGIN_STATE_BYTES {
        if !num_bytes_written.is_null() {
            *num_bytes_written = 0;
        }
        return 1; // kResultFalse
    }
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
    // Vendor-controlled offset: `base + pos` overflowed i64
    // (debug panic / release wrap to a small position) and an
    // uncapped seek left `position` far outside the state the
    // write cap allows. Saturate, then clamp to the same
    // ceiling writes enforce.
    stream.position = base
        .saturating_add(pos)
        .clamp(0, crate::vst3::MAX_PLUGIN_STATE_BYTES as i64) as usize;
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
    /// Set on endEdit; the audio loop debounces and asks the UI
    /// thread to capture component+controller state.
    state_dirty: std::sync::Arc<std::sync::atomic::AtomicBool>,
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
    // process block's inputParameterChanges. A poisoned lock
    // still queues (the queue itself is intact; mirrors
    // Linux); dropping the edit silently would strand the
    // editor value.
    let handler = &*(this as *const ComponentHandler);
    match handler.param_edits.lock() {
        Ok(mut edits) => crate::vst3::queue_param_edit(&mut edits, id, value),
        Err(poisoned) => {
            crate::vst3::queue_param_edit(&mut poisoned.into_inner(), id, value)
        }
    }
    K_RESULT_OK
}
unsafe extern "system" fn handler_end_edit(this: *mut c_void, _id: u32) -> Tresult {
    let handler = &*(this as *const ComponentHandler);
    handler
        .state_dirty
        .store(true, std::sync::atomic::Ordering::SeqCst);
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
    state_dirty: std::sync::Arc<std::sync::atomic::AtomicBool>,
) -> *mut c_void {
    Box::into_raw(Box::new(ComponentHandler {
        vtable: &HANDLER_VTABLE,
        ref_count: 1,
        restart_flags,
        param_edits,
        state_dirty,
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
    host_qi((this as *mut u8).sub(std::mem::offset_of!(HostApplication, support_vtable)) as *mut c_void, iid, out)
}
unsafe extern "system" fn support_add_ref(this: *mut c_void) -> u32 {
    host_add_ref((this as *mut u8).sub(std::mem::offset_of!(HostApplication, support_vtable)) as *mut c_void)
}
unsafe extern "system" fn support_release(this: *mut c_void) -> u32 {
    host_release((this as *mut u8).sub(std::mem::offset_of!(HostApplication, support_vtable)) as *mut c_void)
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
    // Only what this host context can actually hand out via QI or
    // createInstance; claiming more makes plug-ins take paths that
    // then fail.
    let supported = [
        iid_ihost_application(), iid_iplug_interface_support(), iid_imessage(),
        iid_iattribute_list(),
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
        // rect is the client size; convert to outer frame size or
        // the window shrinks by the frame on every resize.
        let mut outer = RECT {
            left: 0, top: 0,
            right: width.clamp(200, 2400), bottom: height.clamp(150, 1600),
        };
        let _ = AdjustWindowRectEx(&mut outer, WS_OVERLAPPEDWINDOW, false, WINDOW_EX_STYLE::default());
        let _ = SetWindowPos(
            HWND(hwnd as *mut c_void), None, 0, 0,
            outer.right - outer.left, outer.bottom - outer.top,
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

fn iid_ievent_list() -> Tuid { guid_bytes(0x3A2C4214, 0x346E, 0x4527, [0xB7, 0x52, 0x6E, 0x2F, 0xB0, 0xE7, 0x3F, 0x5B]) }

// Empty IEventList: passing null event lists / a null process
// context is legal on paper, but real plug-ins dereference them and
// then return failure (or crash) for every authorized plug-in.
#[repr(C)]
struct IEventListVTable {
    unknown: FUnknownVTable,
    get_event_count: unsafe extern "system" fn(*mut c_void) -> i32,
    get_event: unsafe extern "system" fn(*mut c_void, i32, *mut c_void) -> Tresult,
    add_event: unsafe extern "system" fn(*mut c_void, *mut c_void) -> Tresult,
}
#[repr(C)]
struct EmptyEventList {
    vtable: *const IEventListVTable,
    ref_count: u32,
}
unsafe extern "system" fn events_qi(this: *mut c_void, iid: *const Tuid, out: *mut *mut c_void) -> Tresult {
    let iid = &*iid;
    if *iid == iid_funknown() || *iid == iid_ievent_list() {
        *out = this; events_add_ref(this); K_RESULT_OK
    } else { *out = std::ptr::null_mut(); -1 }
}
unsafe extern "system" fn events_add_ref(this: *mut c_void) -> u32 {
    let list = &mut *(this as *mut EmptyEventList);
    list.ref_count += 1; list.ref_count
}
unsafe extern "system" fn events_release(this: *mut c_void) -> u32 {
    let list = &mut *(this as *mut EmptyEventList);
    list.ref_count = list.ref_count.saturating_sub(1);
    let count = list.ref_count;
    if count == 0 { drop(Box::from_raw(this as *mut EmptyEventList)); }
    count
}
unsafe extern "system" fn events_count(_this: *mut c_void) -> i32 { 0 }
unsafe extern "system" fn events_get(_this: *mut c_void, _index: i32, _event: *mut c_void) -> Tresult { 1 }
unsafe extern "system" fn events_add(_this: *mut c_void, _event: *mut c_void) -> Tresult { K_RESULT_OK }
static EVENTS_VTABLE: IEventListVTable = IEventListVTable {
    unknown: FUnknownVTable { query_interface: events_qi, add_ref: events_add_ref, release: events_release },
    get_event_count: events_count,
    get_event: events_get,
    add_event: events_add,
};
fn empty_event_list() -> *mut c_void {
    Box::into_raw(Box::new(EmptyEventList { vtable: &EVENTS_VTABLE, ref_count: 1 })) as *mut c_void
}

#[repr(C)]
struct ProcessContext {
    state: u32,
    sample_rate: f64,
    project_time_samples: i64,
    system_time: i64,
    continous_time_samples: f64,
    project_time_music: f64,
    bar_position_music: f64,
    cycle_start_music: f64,
    cycle_end_music: f64,
    tempo: f64,
    time_sig_numerator: i32,
    time_sig_denominator: i32,
    chord_key_note: u8,
    chord_root_note: u8,
    chord_mask: i16,
    smpte_offset_subframes: i32,
    frame_rate_fps: u32,
    frame_rate_flags: u32,
    samples_to_next_clock: i32,
}

// Parameter changes: editor performEdit values reach the processor
// through ProcessData inputParameterChanges, or the editor is
// decorative for separated plug-ins.
//
// IParameterChanges / IParamValueQueue, reusable across blocks
// (mirrors vst3_linux.rs). Both objects live in WindowsPlugin and
// are reset, never reallocated, in steady state: queue objects
// are pooled (active count resets, overflow capacity is
// retained), points are inline up to PARAM_POINTS_INLINE, and
// the queues Vec is pre-reserved. A block whose
// distinct-parameter count exceeds every previous block (or the
// pre-reserve) may grow the pool once; that capacity is then
// retained, so allocation is bounded by the peak, not per block.
// The objects are host-owned and only valid during process(), per
// the SDK contract; addRef/release therefore never free them.

const PARAM_CHANGES_PREALLOC: usize = 256;
const PARAM_POINTS_INLINE: usize = 4;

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
    ref_count: std::sync::atomic::AtomicU32,
    parameter_id: u32,
    points: [(i32, f64); PARAM_POINTS_INLINE],
    point_count: usize,
    overflow: Vec<(i32, f64)>,
}

impl ParamValueQueue {
    fn new(parameter_id: u32) -> Self {
        ParamValueQueue {
            vtable: &QUEUE_VTABLE,
            ref_count: std::sync::atomic::AtomicU32::new(1),
            parameter_id,
            points: [(0, 0.0); PARAM_POINTS_INLINE],
            point_count: 0,
            overflow: Vec::new(),
        }
    }
    fn reset(&mut self, parameter_id: u32) {
        self.parameter_id = parameter_id;
        self.point_count = 0;
        self.overflow.clear();
        self.ref_count
            .store(1, std::sync::atomic::Ordering::SeqCst);
    }
    fn point(&self, index: usize) -> Option<(i32, f64)> {
        if index >= self.point_count {
            return None;
        }
        if index < PARAM_POINTS_INLINE {
            Some(self.points[index])
        } else {
            self.overflow.get(index - PARAM_POINTS_INLINE).copied()
        }
    }
    fn add_point(&mut self, offset: i32, value: f64) -> i32 {
        let index = self.point_count;
        if index < PARAM_POINTS_INLINE {
            self.points[index] = (offset, value);
        } else {
            self.overflow.push((offset, value));
        }
        self.point_count += 1;
        index as i32
    }
}

/// Decrement a pooled object's refcount, floored at 1: the
/// pool owns the storage, so release must never reach zero
/// (and a buggy over-release must not wrap the count).
fn pooled_release(ref_count: &std::sync::atomic::AtomicU32) -> u32 {
    let previous = ref_count.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    if previous <= 1 {
        ref_count.store(1, std::sync::atomic::Ordering::SeqCst);
        1
    } else {
        previous - 1
    }
}

unsafe extern "system" fn queue_qi(this: *mut c_void, iid: *const Tuid, out: *mut *mut c_void) -> Tresult {
    if iid.is_null() || out.is_null() {
        return 2; // kInvalidArgument
    }
    let iid = &*iid;
    if *iid == iid_funknown() || *iid == iid_iparam_value_queue() {
        *out = this;
        queue_add_ref(this);
        K_RESULT_OK
    } else {
        *out = std::ptr::null_mut();
        -1
    }
}
unsafe extern "system" fn queue_add_ref(this: *mut c_void) -> u32 {
    (*(this as *const ParamValueQueue))
        .ref_count
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        + 1
}
unsafe extern "system" fn queue_release(this: *mut c_void) -> u32 {
    // Pool-owned: never frees (see module comment above).
    pooled_release(&(*(this as *const ParamValueQueue)).ref_count)
}
unsafe extern "system" fn queue_get_id(this: *mut c_void) -> u32 {
    (*(this as *const ParamValueQueue)).parameter_id
}
unsafe extern "system" fn queue_get_count(this: *mut c_void) -> i32 {
    (*(this as *const ParamValueQueue)).point_count as i32
}
unsafe extern "system" fn queue_get_point(
    this: *mut c_void,
    index: i32,
    offset: *mut i32,
    value: *mut f64,
) -> Tresult {
    // A negative index is out of range, not point 0.
    let Ok(index) = usize::try_from(index) else {
        return 1;
    };
    match (*(this as *const ParamValueQueue)).point(index) {
        Some((found_offset, found_value)) => {
            if !offset.is_null() {
                *offset = found_offset;
            }
            if !value.is_null() {
                *value = found_value;
            }
            K_RESULT_OK
        }
        None => 1,
    }
}
unsafe extern "system" fn queue_add_point(
    this: *mut c_void,
    offset: i32,
    value: f64,
    index: *mut i32,
) -> Tresult {
    let added = (*(this as *mut ParamValueQueue)).add_point(offset, value);
    if !index.is_null() {
        *index = added;
    }
    K_RESULT_OK
}
static QUEUE_VTABLE: IParamValueQueueVTable = IParamValueQueueVTable {
    unknown: FUnknownVTable {
        query_interface: queue_qi,
        add_ref: queue_add_ref,
        release: queue_release,
    },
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
    add_parameter_data:
        unsafe extern "system" fn(*mut c_void, *const u32, *mut i32) -> *mut c_void,
}

#[repr(C)]
struct ParameterChanges {
    vtable: *const IParameterChangesVTable,
    ref_count: std::sync::atomic::AtomicU32,
    /// Pooled queue objects; only the first `active` are live
    /// for the current block. Capacity is pre-reserved and
    /// retained, so queue pointers stay stable within a block.
    queues: Vec<ParamValueQueue>,
    active: usize,
}

impl ParameterChanges {
    fn new() -> Self {
        ParameterChanges {
            vtable: &CHANGES_VTABLE,
            ref_count: std::sync::atomic::AtomicU32::new(1),
            queues: Vec::with_capacity(PARAM_CHANGES_PREALLOC),
            active: 0,
        }
    }
    fn reset(&mut self) {
        self.active = 0;
        self.ref_count
            .store(1, std::sync::atomic::Ordering::SeqCst);
    }
    /// Queue for `id`, reusing a pooled slot. None only past
    /// the bounded edit-queue ceiling.
    fn add_data(&mut self, id: u32) -> Option<(usize, *mut c_void)> {
        for position in 0..self.active {
            if self.queues[position].parameter_id == id {
                return Some((
                    position,
                    &mut self.queues[position] as *mut ParamValueQueue as *mut c_void,
                ));
            }
        }
        if self.active >= crate::vst3::PARAM_EDIT_QUEUE_CAP {
            return None;
        }
        if self.active == self.queues.len() {
            self.queues.push(ParamValueQueue::new(id));
        } else {
            self.queues[self.active].reset(id);
        }
        let position = self.active;
        self.active += 1;
        Some((
            position,
            &mut self.queues[position] as *mut ParamValueQueue as *mut c_void,
        ))
    }
    fn as_ptr(&mut self) -> *mut c_void {
        self as *mut ParameterChanges as *mut c_void
    }
}

unsafe extern "system" fn changes_qi(this: *mut c_void, iid: *const Tuid, out: *mut *mut c_void) -> Tresult {
    if iid.is_null() || out.is_null() {
        return 2;
    }
    let iid = &*iid;
    if *iid == iid_funknown() || *iid == iid_iparameter_changes() {
        *out = this;
        changes_add_ref(this);
        K_RESULT_OK
    } else {
        *out = std::ptr::null_mut();
        -1
    }
}
unsafe extern "system" fn changes_add_ref(this: *mut c_void) -> u32 {
    (*(this as *const ParameterChanges))
        .ref_count
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        + 1
}
unsafe extern "system" fn changes_release(this: *mut c_void) -> u32 {
    // Host-owned and reused next block: never frees.
    pooled_release(&(*(this as *const ParameterChanges)).ref_count)
}
unsafe extern "system" fn changes_get_count(this: *mut c_void) -> i32 {
    (*(this as *const ParameterChanges)).active as i32
}
unsafe extern "system" fn changes_get_data(this: *mut c_void, index: i32) -> *mut c_void {
    let Ok(index) = usize::try_from(index) else {
        return std::ptr::null_mut();
    };
    let changes = &mut *(this as *mut ParameterChanges);
    if index >= changes.active {
        return std::ptr::null_mut();
    }
    &mut changes.queues[index] as *mut ParamValueQueue as *mut c_void
}
unsafe extern "system" fn changes_add_data(
    this: *mut c_void,
    id: *const u32,
    index: *mut i32,
) -> *mut c_void {
    if id.is_null() {
        return std::ptr::null_mut();
    }
    match (*(this as *mut ParameterChanges)).add_data(*id) {
        Some((position, queue)) => {
            if !index.is_null() {
                *index = position as i32;
            }
            queue
        }
        None => std::ptr::null_mut(),
    }
}
static CHANGES_VTABLE: IParameterChangesVTable = IParameterChangesVTable {
    unknown: FUnknownVTable {
        query_interface: changes_qi,
        add_ref: changes_add_ref,
        release: changes_release,
    },
    get_parameter_count: changes_get_count,
    get_parameter_data: changes_get_data,
    add_parameter_data: changes_add_data,
};

fn wide(text: &str) -> Vec<u16> {
    OsStr::new(text).encode_wide().chain(std::iter::once(0)).collect()
}

fn c_string(chars: &[c_char]) -> String {
    let bytes: Vec<u8> = chars.iter().take_while(|c| **c != 0).map(|c| *c as u8).collect();
    String::from_utf8_lossy(&bytes).into_owned()
}

fn tuid_to_hex(tuid: &Tuid) -> String {
    crate::vst3::tuid_to_hex(tuid)
}

/// Initialize COM/OLE (STA) on this thread. Plug-in DLLs and editor
/// windows assume it; loading without it fails authorized plug-ins
/// en masse (GUI, drag-drop, licensing helpers).
pub fn init_com_sta() -> crate::vst3::ComGuard {
    extern "system" {
        fn OleInitialize(reserved: *mut c_void) -> i32;
    }
    let result = unsafe { OleInitialize(std::ptr::null_mut()) };
    // S_OK (0) or S_FALSE (1, already initialized) both need the
    // matching OleUninitialize; RPC_E_CHANGED_MODE means another
    // apartment already owns this thread, leave it alone.
    crate::vst3::ComGuard { initialized: result == 0 || result == 1 }
}

impl Drop for crate::vst3::ComGuard {
    fn drop(&mut self) {
        if self.initialized {
            extern "system" {
                fn OleUninitialize();
            }
            unsafe { OleUninitialize() };
        }
    }
}

/// Per-monitor DPI awareness, set once before any editor/vendor
/// window exists in this process. Without it plug-in child windows
/// are bitmap-scaled and offset on scaled displays.
pub fn init_dpi_awareness() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| unsafe {
        extern "system" {
            fn SetProcessDpiAwarenessContext(value: isize) -> i32;
        }
        // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
        let _ = SetProcessDpiAwarenessContext(-4);
    });
}

/// Module cache: InitDll must run once after the first LoadLibrary
/// (before GetPluginFactory) and ExitDll once before the final
/// FreeLibrary, even when several slots share one DLL (WaveShell).
static MODULE_CACHE: std::sync::Mutex<Option<std::collections::HashMap<String, (isize, usize)>>> =
    std::sync::Mutex::new(None);

fn acquire_module(dll_path: &str) -> Result<HMODULE, String> {
    let mut guard = MODULE_CACHE.lock().unwrap();
    let cache = guard.get_or_insert_with(std::collections::HashMap::new);
    if let Some((handle, count)) = cache.get_mut(dll_path) {
        *count += 1;
        return Ok(HMODULE(*handle as *mut c_void));
    }
    unsafe {
        let module = LoadLibraryExW(
            windows::core::PCWSTR(wide(dll_path).as_ptr()),
            None,
            LOAD_WITH_ALTERED_SEARCH_PATH,
        )
        .map_err(|e| format!("LoadLibrary failed for {dll_path}: {e}"))?;
        if let Some(init) = GetProcAddress(module, windows::core::PCSTR(b"InitDll\0".as_ptr())) {
            let init_dll: unsafe extern "system" fn() -> bool = std::mem::transmute(init);
            let _ = init_dll();
        }
        cache.insert(dll_path.to_string(), (module.0 as isize, 1));
        Ok(module)
    }
}

fn release_module(dll_path: &str) {
    let mut guard = MODULE_CACHE.lock().unwrap();
    let Some(cache) = guard.as_mut() else { return };
    let Some((handle, count)) = cache.get_mut(dll_path) else { return };
    *count = count.saturating_sub(1);
    if *count > 0 {
        return;
    }
    let module = HMODULE(*handle as *mut c_void);
    cache.remove(dll_path);
    unsafe {
        if let Some(exit) = GetProcAddress(module, windows::core::PCSTR(b"ExitDll\0".as_ptr())) {
            let exit_dll: unsafe extern "system" fn() -> bool = std::mem::transmute(exit);
            let _ = exit_dll();
        }
        let _ = FreeLibrary(module);
    }
}

struct Factory {
    factory: *mut c_void,
    host: *mut c_void,
    dll_path: String,
    host_context: String,
}

fn load_factory(path: &str) -> Result<Factory, String> {
    // .vst3 bundle on Windows: Contents/x86_64-win/<name>.vst3 (DLL).
    let resolved = resolve_bundle_dll(path);
    // LOAD_WITH_ALTERED_SEARCH_PATH is undefined for relative paths.
    let dll_path = std::fs::canonicalize(&resolved)
        .map(|absolute| absolute.to_string_lossy().into_owned())
        .unwrap_or(resolved);
    unsafe {
        let module = acquire_module(&dll_path)?;
        let proc = match GetProcAddress(module, windows::core::PCSTR(b"GetPluginFactory\0".as_ptr())) {
            Some(proc) => proc,
            None => {
                release_module(&dll_path);
                return Err("GetPluginFactory export not found".into());
            }
        };
        let get_factory: unsafe extern "system" fn() -> *mut c_void = std::mem::transmute(proc);
        let factory = get_factory();
        if factory.is_null() {
            release_module(&dll_path);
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
        Ok(Factory { factory, host, dll_path, host_context })
    }
}

fn resolve_bundle_dll(path: &str) -> String {
    let candidate = std::path::Path::new(path);
    if candidate.is_dir() {
        for arch in ["x86_64-win", "arm64-win", "x86-win"] {
            let contents = candidate.join("Contents").join(arch);
            if let Ok(entries) = std::fs::read_dir(&contents) {
                let bundle_stem = candidate.file_stem().map(|stem| stem.to_string_lossy().to_lowercase());
                let mut fallback: Option<String> = None;
                for entry in entries.flatten() {
                    let entry_path = entry.path();
                    if entry_path.extension().map(|e| e == "vst3").unwrap_or(false) {
                        let stem = entry_path.file_stem().map(|stem| stem.to_string_lossy().to_lowercase());
                        if stem.is_some() && stem == bundle_stem {
                            return entry_path.to_string_lossy().into_owned();
                        }
                        if fallback.is_none() {
                            fallback = Some(entry_path.to_string_lossy().into_owned());
                        }
                    }
                }
                if let Some(fallback) = fallback {
                    return fallback;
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
        for index in 0..count.clamp(0, crate::vst3::MAX_PLUGIN_CLASSES) {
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
        release_module(&factory.dll_path);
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

/// Editor/controller state shared with the plug-in's persistent UI
/// thread. That thread loads and initializes the component, creates
/// the controller/view/HWND and pumps messages for the plug-in's
/// whole life: VST3 GUI objects capture their creating thread
/// (timers, async updates, peer creation), so initializing on a
/// throwaway preload thread that then exits/OleUninitializes left
/// editors unable to open even though audio loading worked.
pub struct EditorShared {
    factory: *mut c_void,
    host: *mut c_void,
    component: *mut c_void,
    controller: *mut c_void,
    component_connection: *mut c_void,
    controller_connection: *mut c_void,
    controller_separated: bool,
    view: *mut c_void,
    frame: *mut c_void,
    editor_hwnd: Option<isize>,
    handler: *mut c_void,
    name: String,
    slot_id: String,
    always_on_top: bool,
    position: Option<(i32, i32)>,
    processor: *mut c_void,
    input_events: *mut c_void,
    output_events: *mut c_void,
    dll_path: String,
    editor_opening: bool,
    torn_down: bool,
    /// Restored / last-captured controller state. Preserved
    /// across captures when no controller exists yet (editor
    /// never opened), so unload cannot erase it.
    controller_state: Vec<u8>,
    /// The one state-capture gate for this plug-in, shared with
    /// WindowsPlugin and the UI thread: EVERY vendor getState
    /// for persistence (debounce request, editor WM_CLOSE,
    /// teardown) goes through it, so none bypasses coalescing
    /// or the hang watchdog.
    capture_gate: std::sync::Arc<crate::vst3::StateCaptureGate>,
    /// Latest desired-open intent, lock-free and shared with
    /// WindowsPlugin: open/close requests only flip this (and
    /// queue at most one job), and the UI thread applies the
    /// final intent when it reaches a queued job or finishes
    /// a creation. This is the single owner of editor intent;
    /// queued jobs whose intent was superseded are stale and
    /// create/close nothing (see crate::vst3 editor job
    /// actions), so a second creation is never queued behind
    /// a vendor authorization popup.
    desired_open: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

// COM pointers are only dereferenced under the shared Mutex or on
// the editor thread that owns the view.
unsafe impl Send for EditorShared {}

pub struct WindowsPlugin {
    capture_gate: std::sync::Arc<crate::vst3::StateCaptureGate>,
    /// Editor performEdit queue (UI thread writes, audio
    /// thread drains). Shared with the ComponentHandler.
    param_edits: std::sync::Arc<std::sync::Mutex<Vec<(u32, f64)>>>,
    /// Spare edit buffer swapped with the queue at drain time,
    /// so neither side allocates in steady state.
    drained_edits: Vec<(u32, f64)>,
    /// Reusable ProcessData parameter-change objects.
    input_changes: ParameterChanges,
    output_changes: ParameterChanges,
    state_dirty: std::sync::Arc<std::sync::atomic::AtomicBool>,
    component: *mut c_void,
    processor: *mut c_void,
    editor: std::sync::Arc<std::sync::Mutex<EditorShared>>,
    ui_tx: Option<std::sync::mpsc::Sender<UiJob>>,
    ui_thread_id: u32,
    ui_thread: Option<std::thread::JoinHandle<()>>,
    /// When the in-flight editor creation was queued (audio
    /// thread side). A repeat open while creation is in flight
    /// coalesces within the deadline and answers the named
    /// editor-open-timeout past it, instead of queueing a
    /// second creation job behind a vendor authorization
    /// popup on the UI thread (which would re-popup after the
    /// user cancels the first). Mirrors the Linux editor
    /// thread rule via crate::vst3::editor_open_retry.
    editor_open_started: Option<std::time::Instant>,
    /// Same latest-intent atomic as EditorShared::desired_open
    /// (audio-loop side handle; flipping it never blocks on
    /// the editor Mutex a hung vendor creation may hold).
    editor_desired_open: std::sync::Arc<std::sync::atomic::AtomicBool>,
    restart_flags: std::sync::Arc<std::sync::atomic::AtomicI32>,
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
    /// Distinct scratch per aux output channel (capped at
    /// AUX_OUT_CHANNELS), never one aliased buffer.
    aux_out: Vec<f32>,
    /// Preallocated per-bus channel pointer arrays and bus
    /// descriptors, refreshed in place each block. Rebuilt
    /// only when the bus shape changes (load / kIoChanged).
    in_channel_ptrs: Vec<Vec<*mut f32>>,
    out_channel_ptrs: Vec<Vec<*mut f32>>,
    in_buses: Vec<AudioBusBuffers>,
    out_buses: Vec<AudioBusBuffers>,
    input_events: *mut c_void,
    output_events: *mut c_void,
    process_samples: i64,
}

// Plugin objects are only touched under the chain Mutex / audio thread.
unsafe impl Send for WindowsPlugin {}

const MAX_BLOCK: usize = 4096;
/// Aux output channels with a distinct scratch buffer; beyond
/// this they share the last slot (discarded either way).
const AUX_OUT_CHANNELS: usize = 64;
const K_AUDIO: i32 = 0;
const K_INPUT: i32 = 0;
const K_OUTPUT: i32 = 1;
const SPEAKER_STEREO: u64 = 0x3; // kSpeakerL | kSpeakerR
const SPEAKER_MONO: u64 = 0x4; // kSpeakerC

/// Jobs for a plug-in's persistent UI thread (see EditorShared).
enum UiJob {
    OpenEditor { always_on_top: bool, position: Option<(i32, i32)> },
    CloseEditor,
    CaptureState(u64),
    SetAlwaysOnTop(bool),
    Shutdown(std::sync::mpsc::Sender<()>),
}

const WM_UI_JOB: u32 = WM_APP + 1;

fn wake_ui_thread(thread_id: u32) {
    if thread_id != 0 {
        unsafe {
            extern "system" {
                fn PostThreadMessageW(thread_id: u32, message: u32, wparam: usize, lparam: isize) -> i32;
            }
            let _ = PostThreadMessageW(thread_id, WM_UI_JOB, 0, 0);
        }
    }
}

/// Load on the plug-in's own persistent UI thread and keep that
/// thread pumping for controller/editor/teardown. The caller
/// (preload thread) only waits for the load result; process()
/// still runs on the audio loop.
pub fn load_plugin(slot: &SlotConfig) -> Result<LoadedPlugin, String> {
    init_dpi_awareness();
    let (job_tx, job_rx) = std::sync::mpsc::channel::<UiJob>();
    let (load_tx, load_rx) = std::sync::mpsc::channel::<Result<LoadedPlugin, String>>();
    let thread_id = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
    let thread_id_writer = thread_id.clone();
    let capture_gate = std::sync::Arc::new(crate::vst3::StateCaptureGate::default());
    let capture_gate_thread = capture_gate.clone();
    let slot = slot.clone();
    let thread = std::thread::Builder::new()
        .name(format!("vst3-ui-{}", slot.name))
        .spawn(move || ui_thread_main(slot, job_rx, load_tx, thread_id_writer, capture_gate_thread))
        .map_err(|error| format!("plug-in UI thread spawn failed: {error} (stage=ui-thread)"))?;
    match load_rx.recv() {
        Ok(Ok(mut plugin)) => {
            plugin.inner.capture_gate = capture_gate;
            plugin.inner.ui_tx = Some(job_tx);
            plugin.inner.ui_thread_id = thread_id.load(std::sync::atomic::Ordering::SeqCst);
            plugin.inner.ui_thread = Some(thread);
            Ok(plugin)
        }
        Ok(Err(error)) => {
            let _ = thread.join();
            Err(error)
        }
        Err(_) => {
            let _ = thread.join();
            Err("plug-in UI thread died during load (stage=ui-thread)".into())
        }
    }
}

fn load_plugin_inner(
    slot: &SlotConfig,
    capture_gate: std::sync::Arc<crate::vst3::StateCaptureGate>,
) -> Result<LoadedPlugin, String> {
    let factory = load_factory(&slot.path)
        .map_err(|error| format!("{error} (stage=load-library path={})", slot.path))?;
    let classes = factory_classes(&factory);
    let inventory: Vec<crate::vst3::ClassInfo> = classes
        .iter()
        .map(|info| crate::vst3::ClassInfo {
            cid: info.cid,
            category: c_string(&info.category),
            name: c_string(&info.name),
        })
        .collect();
    let chosen_info = match crate::vst3::choose_class(&inventory, slot.class_id.as_deref()) {
        Ok(info) => info.clone(),
        Err(error) => {
            unsafe {
                release(factory.factory);
                release(factory.host);
                release_module(&factory.dll_path);
            }
            return Err(format!(
                "{error} path={} classes={} audioClasses={}",
                slot.path,
                inventory.len(),
                crate::vst3::audio_classes(&inventory).len()
            ));
        }
    };
    let chosen = classes
        .iter()
        .find(|info| info.cid == chosen_info.cid)
        .expect("chosen class came from this inventory");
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
            release_module(&factory.dll_path);
            return Err(format!("createInstance(IComponent) failed result={result} (stage=create-instance classId={class_id} name={name} path={})", slot.path));
        }
        let component_vtable = &**(component as *const *const IComponentVTable);
        let initialize_result = (component_vtable.initialize)(component, factory.host);
        if initialize_result != K_RESULT_OK {
            release(component);
            release(factory.factory);
            release(factory.host);
            release_module(&factory.dll_path);
            return Err(format!("IComponent::initialize failed result={initialize_result} (stage=initialize classId={class_id} name={name})"));
        }
        // Restore state before bus negotiation: state may change the
        // bus configuration or latency. The blob carries
        // component + controller state (legacy = component only);
        // corrupt/oversize blobs are rejected, never truncated.
        let mut restored_controller_state: Vec<u8> = Vec::new();
        if let Some(state) = &slot.state_base64 {
            if !state.is_empty() {
                match crate::vst3::decode_state_blob(state) {
                    Some((component_state, controller_state)) => {
                        if !component_state.is_empty() {
                            let stream = memory_stream(component_state);
                            let _ = (component_vtable.set_state)(component, stream);
                            release(stream);
                        }
                        restored_controller_state = controller_state;
                    }
                    None => {
                        eprintln!("{}", serde_json::json!({
                            "type": "error", "slotId": slot.id,
                            "message": "stored plug-in state rejected (corrupt or oversize); loading with defaults",
                        }));
                    }
                }
            }
        }
        let processor = match query_interface(component, &iid_iaudio_processor()) {
            Some(processor) => processor,
            None => {
                (component_vtable.terminate)(component);
                release(component);
                release(factory.factory);
                release(factory.host);
                release_module(&factory.dll_path);
                return Err(format!("plugin has no IAudioProcessor (stage=query-processor classId={class_id} name={name})"));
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
        if !crate::vst3::plugin_bus_counts_sane(input_buses, output_buses) {
            (component_vtable.terminate)(component);
            release(processor);
            release(component);
            release(factory.factory);
            release(factory.host);
            release_module(&factory.dll_path);
            return Err(format!("plugin audio bus counts unusable (none, or past the sane ceiling) inputBuses={input_buses} outputBuses={output_buses} (stage=bus-count classId={class_id} name={name})"));
        }
        // Channel counts clamp to 1..=8 (mirrors Linux): the
        // mixer is stereo and arrangements past 8 channels are
        // not supported, so an unclamped count_ones (0..=64)
        // must not size the per-bus buffers or alias aux
        // channels onto the main pair.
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
        let mut activate_failed: Option<String> = None;
        for (direction, count) in [(K_INPUT, input_buses), (K_OUTPUT, output_buses)] {
            for index in 0..count.max(0) {
                let mut info = BusInfo { media_type: 0, direction, channel_count: 0, name: [0; 128], bus_type: 0, flags: 0 };
                let info_ok = (component_vtable.get_bus_info)(component, K_AUDIO, direction, index, &mut info as *mut BusInfo as *mut c_void) == K_RESULT_OK;
                // Main bus always; aux buses only when the plug-in
                // declares them default-active (sidechain/multi-out
                // some plug-ins refuse process() without).
                if index == 0 || (info_ok && info.flags & 1 != 0) {
                    let result = (component_vtable.activate_bus)(component, K_AUDIO, direction, index, 1);
                    if index == 0 && result != K_RESULT_OK && activate_failed.is_none() {
                        activate_failed = Some(format!("activateBus direction={direction} result={result}"));
                    }
                }
            }
        }
        // Event buses: activate default-active ones so event-input
        // plug-ins do not refuse process().
        for direction in [K_INPUT, K_OUTPUT] {
            let event_buses = (component_vtable.get_bus_count)(component, 1, direction);
            for index in 0..event_buses.clamp(0, crate::vst3::MAX_PLUGIN_BUSES) {
                let mut info = BusInfo { media_type: 1, direction, channel_count: 0, name: [0; 128], bus_type: 0, flags: 0 };
                if (component_vtable.get_bus_info)(component, 1, direction, index, &mut info as *mut BusInfo as *mut c_void) == K_RESULT_OK && info.flags & 1 != 0 {
                    let _ = (component_vtable.activate_bus)(component, 1, direction, index, 1);
                }
            }
        }
        if let Some(failure) = activate_failed {
            (component_vtable.terminate)(component);
            release(processor);
            release(component);
            release(factory.factory);
            release(factory.host);
            release_module(&factory.dll_path);
            return Err(format!("{failure} (stage=activate-bus classId={class_id} name={name})"));
        }
        // 32-bit float only; a 64-bit-only plugin fails this slot
        // (track silenced) instead of processing garbage.
        if (processor_vtable.can_process_sample_size)(processor, 0) != K_RESULT_OK {
            (component_vtable.terminate)(component);
            release(processor);
            release(component);
            release(factory.factory);
            release(factory.host);
            release_module(&factory.dll_path);
            return Err(format!("plugin cannot process 32-bit float (stage=sample-size classId={class_id} name={name})"));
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
            release_module(&factory.dll_path);
            return Err(format!("setupProcessing failed (stage=setup-processing classId={class_id} name={name} inChannels={in_channels} outChannels={out_channels})"));
        }

        let active_result = (component_vtable.set_active)(component, 1);
        let processing_result = (processor_vtable.set_processing)(processor, 1);
        if active_result != K_RESULT_OK || processing_result != K_RESULT_OK {
            let _ = (processor_vtable.set_processing)(processor, 0);
            let _ = (component_vtable.set_active)(component, 0);
            (component_vtable.terminate)(component);
            release(processor);
            release(component);
            release(factory.factory);
            release(factory.host);
            release_module(&factory.dll_path);
            return Err(format!(
                "setActive result={active_result} setProcessing result={processing_result} (stage=activate classId={class_id} name={name})"
            ));
        }
        let latency_samples = (processor_vtable.get_latency_samples)(processor);
        eprintln!("{}", serde_json::json!({
            "type": "plugin-loaded", "slotId": slot.id, "name": name,
            "classId": class_id, "path": slot.path,
            "inputBuses": input_buses, "outputBuses": output_buses,
            "inChannels": in_channels, "outChannels": out_channels,
            "latencySamples": latency_samples, "hostContext": factory.host_context,
        }));

        Ok(LoadedPlugin {
            latency_samples,
            inner: {
                let restart_flags =
                    std::sync::Arc::new(std::sync::atomic::AtomicI32::new(0));
                let param_edits = std::sync::Arc::new(std::sync::Mutex::new(
                    Vec::with_capacity(PARAM_CHANGES_PREALLOC),
                ));
                let state_dirty =
                    std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
                let handler = component_handler(
                    restart_flags.clone(),
                    param_edits.clone(),
                    state_dirty.clone(),
                );
                let input_events = empty_event_list();
                let output_events = empty_event_list();
                let editor_desired_open =
                    std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
                let mut plugin = WindowsPlugin {
                    capture_gate: capture_gate.clone(),
                    param_edits,
                    drained_edits: Vec::with_capacity(PARAM_CHANGES_PREALLOC),
                    input_changes: ParameterChanges::new(),
                    output_changes: ParameterChanges::new(),
                    state_dirty,
                    component,
                    processor,
                    editor: std::sync::Arc::new(std::sync::Mutex::new(EditorShared {
                        factory: factory.factory,
                        host: factory.host,
                        component,
                        controller: std::ptr::null_mut(),
                        component_connection: std::ptr::null_mut(),
                        controller_connection: std::ptr::null_mut(),
                        controller_separated: false,
                        view: std::ptr::null_mut(),
                        frame: std::ptr::null_mut(),
                        editor_hwnd: None,
                        handler,
                        name: name.clone(),
                        slot_id: slot.id.clone(),
                        always_on_top: false,
                        position: None,
                        processor,
                        input_events,
                        output_events,
                        dll_path: factory.dll_path.clone(),
                        editor_opening: false,
                        torn_down: false,
                        controller_state: restored_controller_state,
                        capture_gate,
                        desired_open: editor_desired_open.clone(),
                    })),
                    ui_tx: None,
                    ui_thread_id: 0,
                    ui_thread: None,
                    editor_open_started: None,
                    editor_desired_open,
                    restart_flags,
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
                    aux_out: vec![0.0; MAX_BLOCK * AUX_OUT_CHANNELS],
                    in_channel_ptrs: Vec::new(),
                    out_channel_ptrs: Vec::new(),
                    in_buses: Vec::new(),
                    out_buses: Vec::new(),
                    input_events,
                    output_events,
                    process_samples: 0,
                };
                plugin.rebuild_bus_buffers();
                plugin
            },
        })
    }
}

impl WindowsPlugin {
    #[cfg(test)]
    pub fn dummy_for_test() -> Self {
        let capture_gate = std::sync::Arc::new(crate::vst3::StateCaptureGate::default());
        let editor_desired_open =
            std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let input_events = empty_event_list();
        let output_events = empty_event_list();
        let mut plugin = WindowsPlugin {
            capture_gate: capture_gate.clone(),
            param_edits: std::sync::Arc::new(std::sync::Mutex::new(
                Vec::with_capacity(PARAM_CHANGES_PREALLOC),
            )),
            drained_edits: Vec::with_capacity(PARAM_CHANGES_PREALLOC),
            input_changes: ParameterChanges::new(),
            output_changes: ParameterChanges::new(),
            state_dirty: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
            component: std::ptr::null_mut(),
            processor: std::ptr::null_mut(),
            editor: std::sync::Arc::new(std::sync::Mutex::new(EditorShared {
                factory: std::ptr::null_mut(),
                host: std::ptr::null_mut(),
                component: std::ptr::null_mut(),
                controller: std::ptr::null_mut(),
                component_connection: std::ptr::null_mut(),
                controller_connection: std::ptr::null_mut(),
                controller_separated: false,
                view: std::ptr::null_mut(),
                frame: std::ptr::null_mut(),
                editor_hwnd: None,
                handler: std::ptr::null_mut(),
                name: "dummy".into(),
                slot_id: "dummy".into(),
                always_on_top: false,
                position: None,
                processor: std::ptr::null_mut(),
                input_events,
                output_events,
                dll_path: String::new(),
                editor_opening: false,
                // Already torn down: Drop's teardown fallback
                // returns without touching the null COM objects
                // (the empty event lists leak, test-only).
                torn_down: true,
                controller_state: Vec::new(),
                capture_gate,
                desired_open: editor_desired_open.clone(),
            })),
            ui_tx: None,
            ui_thread_id: 0,
            ui_thread: None,
            editor_open_started: None,
            editor_desired_open,
            restart_flags: std::sync::Arc::new(std::sync::atomic::AtomicI32::new(0)),
            in_channels: 2,
            out_channels: 2,
            input_buses: 1,
            output_buses: 1,
            in_bus_channels: vec![2],
            out_bus_channels: vec![2],
            in_left: vec![0.0; MAX_BLOCK],
            in_right: vec![0.0; MAX_BLOCK],
            out_left: vec![0.0; MAX_BLOCK],
            out_right: vec![0.0; MAX_BLOCK],
            silence: vec![0.0; MAX_BLOCK],
            aux_out: Vec::new(),
            in_channel_ptrs: Vec::new(),
            out_channel_ptrs: Vec::new(),
            in_buses: Vec::new(),
            out_buses: Vec::new(),
            input_events,
            output_events,
            process_samples: 0,
        };
        plugin.rebuild_bus_buffers();
        plugin
    }

    /// (Re)build the preallocated bus descriptor / channel
    /// pointer arrays for the current bus shape. Called at load
    /// and on kIoChanged only; process() refreshes the pointers
    /// in place and allocates nothing in steady state.
    fn rebuild_bus_buffers(&mut self) {
        let build = |bus_channels: &[usize]| -> (Vec<Vec<*mut f32>>, Vec<AudioBusBuffers>) {
            let mut channel_ptrs: Vec<Vec<*mut f32>> = Vec::with_capacity(bus_channels.len());
            let mut buses: Vec<AudioBusBuffers> = Vec::with_capacity(bus_channels.len());
            for &channels in bus_channels {
                channel_ptrs.push(vec![std::ptr::null_mut(); channels]);
                buses.push(AudioBusBuffers {
                    num_channels: channels as i32,
                    silence_flags: 0,
                    channel_buffers: std::ptr::null_mut(),
                });
            }
            (channel_ptrs, buses)
        };
        let (in_ptrs, in_buses) = build(&self.in_bus_channels);
        let (out_ptrs, out_buses) = build(&self.out_bus_channels);
        self.in_channel_ptrs = in_ptrs;
        self.in_buses = in_buses;
        self.out_channel_ptrs = out_ptrs;
        self.out_buses = out_buses;
        // Distinct aux scratch, sized once for the shape.
        let aux_channels: usize = self
            .out_bus_channels
            .iter()
            .enumerate()
            .map(|(bus, &channels)| {
                if bus == 0 {
                    channels.saturating_sub(2)
                } else {
                    channels
                }
            })
            .sum();
        let needed = aux_channels.min(AUX_OUT_CHANNELS) * MAX_BLOCK;
        if self.aux_out.len() < needed {
            self.aux_out.resize(needed, 0.0);
        }
    }

    fn bus_shape_matches(&self) -> bool {
        self.in_buses.len() == self.in_bus_channels.len()
            && self.out_buses.len() == self.out_bus_channels.len()
            && self
                .in_channel_ptrs
                .iter()
                .zip(&self.in_bus_channels)
                .all(|(ptrs, &channels)| ptrs.len() == channels)
            && self
                .out_channel_ptrs
                .iter()
                .zip(&self.out_bus_channels)
                .all(|(ptrs, &channels)| ptrs.len() == channels)
            && self.aux_out.len()
                >= self
                    .out_bus_channels
                    .iter()
                    .enumerate()
                    .map(|(bus, &channels)| {
                        if bus == 0 {
                            channels.saturating_sub(2)
                        } else {
                            channels
                        }
                    })
                    .sum::<usize>()
                    .min(AUX_OUT_CHANNELS)
                    * MAX_BLOCK
    }

    pub fn process(&mut self, interleaved_stereo: &mut [f32]) -> bool {
        if self.processor.is_null() {
            // Fail closed (track silenced), never dereference a
            // null processor or pass dry audio.
            return false;
        }
        let frames = interleaved_stereo.len() / 2;
        if frames == 0 || frames > MAX_BLOCK {
            return false;
        }
        // Fail closed instead of panicking on the audio thread
        // if a buffer is shorter than the block (never for a
        // real load, which allocates MAX_BLOCK each).
        if self.in_left.len() < frames
            || self.in_right.len() < frames
            || self.out_left.len() < frames
            || self.out_right.len() < frames
            || self.silence.len() < frames
        {
            return false;
        }
        if !self.bus_shape_matches() {
            self.rebuild_bus_buffers();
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
        // Pre-zero outputs: a plug-in may legitimately write
        // nothing and set the output silence flags instead (VST3
        // silence handling), and without this the previous block
        // replayed at full level for as long as the plug-in
        // stayed silent. Aux outputs are discarded scratch and
        // are not zeroed.
        self.out_left[..frames].fill(0.0);
        self.out_right[..frames].fill(0.0);

        // Drain editor performEdit values without blocking the
        // audio thread on the UI thread: if the queue lock is
        // contended this block, the edits land next block (one
        // block late, never lost, never a stall). The swap
        // keeps both buffers' capacity, so neither side
        // allocates in steady state. Edits were already
        // coalesced latest-intent-per-parameter at queue time
        // (crate::vst3::queue_param_edit).
        self.drained_edits.clear();
        match self.param_edits.try_lock() {
            Ok(mut queue) => std::mem::swap(&mut *queue, &mut self.drained_edits),
            Err(std::sync::TryLockError::Poisoned(poisoned)) => {
                std::mem::swap(&mut *poisoned.into_inner(), &mut self.drained_edits)
            }
            Err(std::sync::TryLockError::WouldBlock) => {}
        }
        self.input_changes.reset();
        for index in 0..self.drained_edits.len() {
            let (id, value) = self.drained_edits[index];
            if let Some((_, queue)) = self.input_changes.add_data(id) {
                unsafe {
                    let _ = queue_add_point(queue, 0, value, std::ptr::null_mut());
                }
            }
        }
        self.output_changes.reset();

        unsafe {
            // One AudioBusBuffers per bus, preallocated. Main bus
            // carries the signal; aux/sidechain inputs are
            // silence (flagged), aux outputs go to distinct
            // scratch per channel (aliasing one buffer made aux
            // channels overwrite each other). Providing fewer
            // buses than the plugin declared is a common host
            // crash with sidechain plugins.
            for (bus_index, &channels) in self.in_bus_channels.iter().enumerate() {
                for channel in 0..channels {
                    self.in_channel_ptrs[bus_index][channel] =
                        if bus_index == 0 && channel == 0 {
                            self.in_left.as_mut_ptr()
                        } else if bus_index == 0 && channel == 1 {
                            self.in_right.as_mut_ptr()
                        } else {
                            self.silence.as_mut_ptr()
                        };
                }
                self.in_buses[bus_index] = AudioBusBuffers {
                    num_channels: channels as i32,
                    silence_flags: if bus_index == 0 {
                        0
                    } else {
                        (1u64 << channels.min(63)) - 1
                    },
                    channel_buffers: self.in_channel_ptrs[bus_index].as_mut_ptr(),
                };
            }
            let mut aux_channel = 0usize;
            for (bus_index, &channels) in self.out_bus_channels.iter().enumerate() {
                for channel in 0..channels {
                    self.out_channel_ptrs[bus_index][channel] =
                        if bus_index == 0 && channel == 0 {
                            self.out_left.as_mut_ptr()
                        } else if bus_index == 0 && channel == 1 {
                            self.out_right.as_mut_ptr()
                        } else {
                            let slot = aux_channel.min(AUX_OUT_CHANNELS - 1);
                            aux_channel += 1;
                            // aux_out is sized for the shape in
                            // rebuild_bus_buffers; the min() keeps
                            // a short buffer (test dummy) in bounds.
                            let offset = (slot * MAX_BLOCK)
                                .min(self.aux_out.len().saturating_sub(frames));
                            self.aux_out.as_mut_ptr().add(offset)
                        };
                }
                self.out_buses[bus_index] = AudioBusBuffers {
                    num_channels: channels as i32,
                    silence_flags: 0,
                    channel_buffers: self.out_channel_ptrs[bus_index].as_mut_ptr(),
                };
            }
            // kPlaying | kTempoValid | kTimeSigValid | kProjectTimeMusicValid | kBarPositionValid
            let mut context = ProcessContext {
                state: (1 << 1) | (1 << 10) | (1 << 13) | (1 << 9) | (1 << 11),
                sample_rate: 48_000.0,
                project_time_samples: self.process_samples,
                system_time: 0,
                continous_time_samples: self.process_samples as f64,
                project_time_music: self.process_samples as f64 / 48_000.0 * 2.0,
                bar_position_music: 0.0,
                cycle_start_music: 0.0,
                cycle_end_music: 0.0,
                tempo: 120.0,
                time_sig_numerator: 4,
                time_sig_denominator: 4,
                chord_key_note: 0,
                chord_root_note: 0,
                chord_mask: 0,
                smpte_offset_subframes: 0,
                frame_rate_fps: 30,
                frame_rate_flags: 0,
                samples_to_next_clock: 0,
            };
            self.process_samples += frames as i64;
            let mut data = ProcessData {
                process_mode: 0,
                symbolic_sample_size: 0,
                num_samples: frames as i32,
                num_inputs: self.input_buses.max(0),
                num_outputs: self.output_buses.max(0),
                inputs: self.in_buses.as_mut_ptr(), // non-null even with 0 buses
                outputs: self.out_buses.as_mut_ptr(),
                input_parameter_changes: self.input_changes.as_ptr(),
                output_parameter_changes: self.output_changes.as_ptr(),
                input_events: self.input_events,
                output_events: self.output_events,
                process_context: &mut context as *mut ProcessContext as *mut c_void,
            };
            let vtable = &**(self.processor as *const *const IAudioProcessorVTable);
            if (vtable.process)(self.processor, &mut data) != K_RESULT_OK {
                return false;
            }
            // Honour the main output's silence flags even when
            // the plug-in left samples in the buffer: flagged
            // silence is silence.
            if let Some(main_out) = self.out_buses.first() {
                if main_out.silence_flags & 1 != 0 {
                    self.out_left[..frames].fill(0.0);
                }
                if main_out.silence_flags & 2 != 0 {
                    self.out_right[..frames].fill(0.0);
                }
            }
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
        if flags == 0 || self.processor.is_null() {
            return None;
        }
        unsafe {
            let vtable = &**(self.processor as *const *const IAudioProcessorVTable);
            // kIoChanged (1 << 1): re-read the bus shape instead
            // of processing the old one forever, and rebuild the
            // preallocated descriptors for it here (never in
            // process()). An absurd re-declaration keeps the
            // shape that is already sounding whole: allocating
            // per-bus vectors for a corrupt i32 count on the
            // audio loop would OOM the call, not adapt to it.
            // Channel counts clamp to the same 1..=8 the load
            // path uses (mirrors Linux; an unclamped count_ones
            // could declare 64 channels per bus).
            if flags & 2 != 0 && !self.component.is_null() {
                let component_vtable = &**(self.component as *const *const IComponentVTable);
                let declared_in =
                    (component_vtable.get_bus_count)(self.component, K_AUDIO, K_INPUT);
                let declared_out =
                    (component_vtable.get_bus_count)(self.component, K_AUDIO, K_OUTPUT);
                if crate::vst3::plugin_bus_counts_sane(declared_in, declared_out) {
                    self.input_buses = declared_in;
                    self.output_buses = declared_out;
                    let channels = |direction: i32, count: i32| -> Vec<usize> {
                        (0..count)
                            .map(|index| {
                                let mut arrangement: u64 = 0;
                                if (vtable.get_bus_arrangement)(
                                    self.processor,
                                    direction,
                                    index,
                                    &mut arrangement,
                                ) == K_RESULT_OK
                                {
                                    (arrangement.count_ones() as usize).clamp(1, 8)
                                } else {
                                    2
                                }
                            })
                            .collect()
                    };
                    self.in_bus_channels = channels(K_INPUT, self.input_buses);
                    self.out_bus_channels = channels(K_OUTPUT, self.output_buses);
                    self.in_channels = self.in_bus_channels.first().copied().unwrap_or(0);
                    self.out_channels = self.out_bus_channels.first().copied().unwrap_or(2);
                    self.rebuild_bus_buffers();
                }
            }
            Some((vtable.get_latency_samples)(self.processor))
        }
    }

    fn send_ui_job(&self, job: UiJob) -> Result<(), String> {
        match &self.ui_tx {
            Some(tx) => {
                tx.send(job)
                    .map_err(|_| "plug-in UI thread is gone (stage=ui-thread)".to_string())?;
                wake_ui_thread(self.ui_thread_id);
                Ok(())
            }
            None => Err("plug-in UI thread not started (stage=ui-thread)".into()),
        }
    }
    /// True while an editor window is open or being created; the
    /// chain rebuild must keep such slots loaded even when idle.
    pub fn has_editor(&self) -> bool {
        self.editor
            .try_lock()
            .map(|guard| guard.editor_hwnd.is_some() || guard.editor_opening)
            .unwrap_or(true)
    }
    pub fn open_editor(
        &mut self,
        always_on_top: bool,
        position: Option<(i32, i32)>,
    ) -> Result<crate::vst3::EditorOpenOutcome, String> {
        // Controller/view/HWND creation happens on the plug-in UI
        // thread that initialized the component; the audio loop
        // never blocks on vendor GUI code. Success/failure arrives
        // as editor-opened / editor-failed events with the stage.
        //
        // Latest intent is the single owner: record it lock-free
        // first, then queue at most one job. While a creation is
        // in flight -- queued or running on the UI thread, e.g.
        // waiting on a vendor authorization popup -- a repeat
        // open (including open -> close -> open) only flips the
        // intent back and coalesces: never queue a second
        // creation behind the popup, which would re-popup after
        // the user cancels the first attempt or race its
        // controller/view. The queued close becomes stale and
        // the one creation simply stays open. Within the
        // deadline coalesce (the completion event is still
        // coming); past it answer the named editor-open-timeout
        // and leave the in-flight creation alone: a late
        // editor-opened recovers, a late real failure re-enables
        // a fresh retry, and nothing is blacklisted. An
        // already-open editor is a focus request; if a close job
        // is still queued ahead of it, the flipped intent makes
        // that close stale instead of closing the window the
        // user just asked to keep.
        self.editor_desired_open
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let (editor_open, creation_in_flight) = self
            .editor
            .try_lock()
            .map(|guard| (guard.editor_hwnd.is_some(), guard.editor_opening))
            .unwrap_or((false, true));
        if editor_open {
            let result = self.send_ui_job(UiJob::OpenEditor { always_on_top, position });
            return result.map(|()| crate::vst3::EditorOpenOutcome::Focused);
        }
        match crate::vst3::editor_open_retry(
            creation_in_flight,
            self.editor_open_started.map(|started| started.elapsed()),
        ) {
            crate::vst3::EditorOpenRetry::Coalesce => {
                return Ok(crate::vst3::EditorOpenOutcome::Coalesced)
            }
            crate::vst3::EditorOpenRetry::TimedOut => {
                return Err(crate::vst3::editor_open_timeout_error());
            }
            crate::vst3::EditorOpenRetry::Queue => {}
        }
        // Mark creation in flight at queue time, not when the
        // UI thread picks the job up: a repeat open while the
        // UI thread is busy (state capture, a popup from this
        // same attempt) must coalesce too. open_editor_on_ui
        // clears it on every outcome (opened / focused /
        // failed / stale-skipped).
        if let Ok(mut guard) = self.editor.try_lock() {
            guard.editor_opening = true;
        }
        self.editor_open_started = Some(std::time::Instant::now());
        let result = self.send_ui_job(UiJob::OpenEditor { always_on_top, position });
        if result.is_err() {
            if let Ok(mut guard) = self.editor.try_lock() {
                guard.editor_opening = false;
            }
            self.editor_open_started = None;
            self.editor_desired_open
                .store(false, std::sync::atomic::Ordering::SeqCst);
        }
        result.map(|()| crate::vst3::EditorOpenOutcome::Queued)
    }
    pub fn close_editor(&mut self) {
        // Flip the latest intent lock-free, then queue one
        // close job. If creation is still in flight (popup
        // up), the popup is not interrupted: the job runs
        // after creation on the UI thread and closes the
        // just-created editor, unless a re-open flipped the
        // intent back first, which makes this job stale.
        self.editor_desired_open
            .store(false, std::sync::atomic::Ordering::SeqCst);
        let _ = self.send_ui_job(UiJob::CloseEditor);
    }
    pub fn take_state_dirty(&mut self) -> bool {
        self.state_dirty
            .swap(false, std::sync::atomic::Ordering::SeqCst)
    }
    pub fn request_state_capture(&mut self) {
        // Coalesce behind an in-flight vendor getState: a hung
        // capture must not pile up UI jobs. The watchdog reports
        // the timeout explicitly (the vendor call itself cannot
        // be killed in-process); audio runs on another thread.
        let Some(generation) = self.capture_gate.begin() else {
            return;
        };
        let slot_id = self
            .editor
            .try_lock()
            .map(|guard| guard.slot_id.clone())
            .unwrap_or_default();
        spawn_capture_watchdog(self.capture_gate.clone(), generation, slot_id);
        if self.send_ui_job(UiJob::CaptureState(generation)).is_err() {
            let _ = self.capture_gate.finish(generation);
        }
    }
    pub fn set_always_on_top(&mut self, always_on_top: bool) {
        let _ = self.send_ui_job(UiJob::SetAlwaysOnTop(always_on_top));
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
            let cid_result =
                (component_vtable.get_controller_class_id)(shared.component, &mut controller_cid);
            if cid_result != K_RESULT_OK || !crate::vst3::controller_cid_valid(&controller_cid) {
                return Err(format!(
                    "no-controller: getControllerClassId result={cid_result} cidValid={}",
                    crate::vst3::controller_cid_valid(&controller_cid)
                ));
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
                return Err(format!(
                    "create-controller: createInstance(IEditController) result={result} controllerCid={}",
                    tuid_to_hex(&controller_cid)
                ));
            }
            let controller_vtable = &**(controller as *const *const IEditControllerVTable);
            // Same host context as factory/component, consistently.
            let initialize_result = (controller_vtable.initialize)(controller, shared.host);
            if initialize_result != K_RESULT_OK {
                release(controller);
                return Err(format!(
                    "controller-initialize: IEditController::initialize result={initialize_result}"
                ));
            }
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
        // Restore saved controller state (UI-only settings), then
        // sync from the component below.
        if !shared.controller_state.is_empty() {
            let stream = memory_stream(shared.controller_state.clone());
            let _ = (controller_vtable.set_state)(controller, stream);
            release(stream);
        }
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
        shared.controller_separated = separated;
        Ok(controller)
    }
}

struct EditorWindowData {
    shared: std::sync::Arc<std::sync::Mutex<EditorShared>>,
}

fn report_editor_error(slot_id: &str, stage: &str, detail: &str) {
    eprintln!("{}", serde_json::json!({
        "type": "editor-failed", "slotId": slot_id, "stage": stage,
        "message": format!("editor failed (stage={stage}): {detail}"),
    }));
}

fn show_editor_window(hwnd: HWND, always_on_top: bool) -> bool {
    unsafe {
        let _ = ShowWindow(hwnd, SW_SHOW);
        // Background-process windows lose the foreground race: a
        // temporary topmost toggle plus BringWindowToTop makes the
        // editor actually appear in front of the app window.
        let _ = SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE);
        if !always_on_top {
            let _ = SetWindowPos(hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE);
        }
        let _ = BringWindowToTop(hwnd);
        let _ = SetForegroundWindow(hwnd);
        let _ = UpdateWindow(hwnd);
        IsWindowVisible(hwnd).as_bool()
    }
}

/// Open (or focus) the editor. Runs ONLY on the plug-in UI thread
/// that loaded/initialized the component.
fn open_editor_on_ui(
    shared: &std::sync::Arc<std::sync::Mutex<EditorShared>>,
    always_on_top: bool,
    position: Option<(i32, i32)>,
) {
    let (slot_id, name, existing_hwnd, desired_open) = {
        let Ok(mut guard) = shared.lock() else { return };
        guard.always_on_top = always_on_top;
        if position.is_some() {
            guard.position = position;
        }
        (
            guard.slot_id.clone(),
            guard.name.clone(),
            guard.editor_hwnd,
            guard.desired_open.clone(),
        )
    };
    // Stale-job check against the latest intent: a close
    // requested after this job was queued (UI thread was busy
    // capturing state, say) supersedes it, so it must not
    // create a window -- or resurrect one the user just
    // closed -- and no authorization popup appears for a
    // request nobody wants anymore. Clearing editor_opening
    // and re-reading the intent under the same lock closes
    // the race with a re-open that coalesced into this job:
    // that re-open flipped the intent before reading
    // editor_opening=true, so the re-read sees it and this
    // one job creates; a re-open after the clear sees
    // editor_opening=false and queues its own job.
    if crate::vst3::editor_open_job_action(
        desired_open.load(std::sync::atomic::Ordering::SeqCst),
        existing_hwnd.is_some(),
    ) == crate::vst3::EditorOpenJobAction::SkipStale
    {
        let still_stale = {
            let Ok(mut guard) = shared.lock() else { return };
            guard.editor_opening = false;
            !desired_open.load(std::sync::atomic::Ordering::SeqCst)
        };
        if still_stale {
            if existing_hwnd.is_none() {
                // Settle Electron's opening state; the close
                // already cleared its pending claim.
                eprintln!("{}", serde_json::json!({
                    "type": "editor-closed", "slotId": slot_id,
                }));
            }
            return;
        }
        if existing_hwnd.is_none() {
            if let Ok(mut guard) = shared.lock() {
                guard.editor_opening = true;
            }
        }
    }
    if let Some(hwnd) = existing_hwnd {
        // Focus request: no creation is in flight after this.
        if let Ok(mut guard) = shared.lock() {
            guard.editor_opening = false;
        }
        let hwnd = HWND(hwnd as *mut c_void);
        let visible = show_editor_window(hwnd, always_on_top);
        eprintln!("{}", serde_json::json!({
            "type": "editor-opened", "slotId": slot_id, "name": name,
            "hwnd": hwnd.0 as isize, "visible": visible, "focused": true,
            "diagnostics": "stage=focus existing editor window",
        }));
        return;
    }
    eprintln!("{}", serde_json::json!({
        "type": "editor-opening", "slotId": slot_id,
    }));
    if let Ok(mut guard) = shared.lock() {
        guard.editor_opening = true;
    }
    let fail = |stage: &str, detail: &str| {
        if let Ok(mut guard) = shared.lock() {
            guard.editor_opening = false;
        }
        report_editor_error(&slot_id, stage, detail);
    };
    // Snapshot pointers, then create controller/view/window WITHOUT
    // holding the lock: vendor GUI creation/popups can take seconds
    // and the audio loop must not block on this lock.
    let mut guard = {
        let Ok(snapshot) = shared.lock() else { return };
        EditorShared {
            factory: snapshot.factory,
            host: snapshot.host,
            component: snapshot.component,
            controller: snapshot.controller,
            component_connection: snapshot.component_connection,
            controller_connection: snapshot.controller_connection,
            controller_separated: snapshot.controller_separated,
            view: std::ptr::null_mut(),
            frame: std::ptr::null_mut(),
            editor_hwnd: None,
            handler: snapshot.handler,
            name: snapshot.name.clone(),
            slot_id: snapshot.slot_id.clone(),
            always_on_top: snapshot.always_on_top,
            position: snapshot.position,
            processor: snapshot.processor,
            input_events: snapshot.input_events,
            output_events: snapshot.output_events,
            dll_path: snapshot.dll_path.clone(),
            editor_opening: true,
            torn_down: snapshot.torn_down,
            controller_state: snapshot.controller_state.clone(),
            capture_gate: snapshot.capture_gate.clone(),
            desired_open: snapshot.desired_open.clone(),
        }
    };
    let controller = match ensure_controller(&mut guard) {
        Ok(controller) => controller,
        Err(error) => {
            // Write back even on failure so a retry reuses the same
            // controller instead of double-creating/connecting.
            if let Ok(mut shared_guard) = shared.lock() {
                shared_guard.controller = guard.controller;
                shared_guard.component_connection = guard.component_connection;
                shared_guard.controller_connection = guard.controller_connection;
                shared_guard.controller_separated = guard.controller_separated;
            }
            let stage = error.split(':').next().unwrap_or("controller");
            fail(stage, &error);
            return;
        }
    };
    // Controller exists: persist it immediately, before createView.
    if let Ok(mut shared_guard) = shared.lock() {
        shared_guard.controller = guard.controller;
        shared_guard.component_connection = guard.component_connection;
        shared_guard.controller_connection = guard.controller_connection;
        shared_guard.controller_separated = guard.controller_separated;
    }
    let separated = guard.controller_separated;
    let window_data = Box::into_raw(Box::new(EditorWindowData {
        shared: shared.clone(),
    }));
    unsafe {
        let controller_vtable = &**(controller as *const *const IEditControllerVTable);
        let view =
            (controller_vtable.create_view)(controller, b"editor\0".as_ptr() as *const c_char);
        if view.is_null() {
            drop(Box::from_raw(window_data));
            fail("create-view", &format!(
                "IEditController::createView(editor) returned null separated={separated} name={name}"
            ));
            return;
        }
        let view_vtable = &**(view as *const *const IPlugViewVTable);
        let frame = plug_frame(view);
        let _ = (view_vtable.set_frame)(view, frame);
        let platform_result =
            (view_vtable.is_platform_type_supported)(view, b"HWND\0".as_ptr() as *const c_char);
        if platform_result != K_RESULT_OK {
            fail("platform-type", &format!(
                "IPlugView::isPlatformTypeSupported(HWND) result={platform_result}"
            ));
            let _ = (view_vtable.set_frame)(view, std::ptr::null_mut());
            release(frame);
            release(view);
            drop(Box::from_raw(window_data));
            return;
        }
        let mut rect = ViewRect { left: 0, top: 0, right: 800, bottom: 600 };
        let get_size_result = (view_vtable.get_size)(view, &mut rect);
        let (width, height) =
            crate::vst3::editor_view_size(rect.left, rect.top, rect.right, rect.bottom);
        let class_name = wide("FluxerStudioVst3Editor");
        let instance =
            HINSTANCE(GetModuleHandleW(None).map(|module| module.0).unwrap_or(std::ptr::null_mut()));
        let window_class = WNDCLASSW {
            style: CS_HREDRAW | CS_VREDRAW,
            lpfnWndProc: Some(editor_wnd_proc),
            hInstance: instance,
            lpszClassName: windows::core::PCWSTR(class_name.as_ptr()),
            hCursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(),
            hbrBackground: HBRUSH((COLOR_WINDOW.0 + 1) as *mut c_void),
            ..Default::default()
        };
        // Re-registering the same class fails harmlessly; a first
        // failure surfaces as CreateWindowExW error below.
        let _ = RegisterClassW(&window_class);
        let mut outer = RECT { left: 0, top: 0, right: width, bottom: height };
        let _ = AdjustWindowRectEx(&mut outer, WS_OVERLAPPEDWINDOW, false, WINDOW_EX_STYLE::default());
        let outer_width = outer.right - outer.left;
        let outer_height = outer.bottom - outer.top;
        let title = wide(&format!("{name} — VST3"));
        let (pos_x, pos_y) = match guard.position {
            Some((x, y)) => crate::vst3::clamp_editor_position(
                x,
                y,
                outer_width,
                GetSystemMetrics(SM_XVIRTUALSCREEN),
                GetSystemMetrics(SM_YVIRTUALSCREEN),
                GetSystemMetrics(SM_CXVIRTUALSCREEN),
                GetSystemMetrics(SM_CYVIRTUALSCREEN),
            ),
            None => (CW_USEDEFAULT, CW_USEDEFAULT),
        };
        let ex_style = if guard.always_on_top { WS_EX_TOPMOST } else { WINDOW_EX_STYLE::default() };
        // Create hidden, attach, size, then show explicitly: relying
        // on WS_VISIBLE alone left editors created-but-invisible.
        let hwnd = match CreateWindowExW(
            ex_style,
            windows::core::PCWSTR(class_name.as_ptr()),
            windows::core::PCWSTR(title.as_ptr()),
            WS_OVERLAPPEDWINDOW,
            pos_x,
            pos_y,
            outer_width,
            outer_height,
            None,
            None,
            instance,
            Some(window_data as *const c_void),
        ) {
            Ok(hwnd) => hwnd,
            Err(error) => {
                fail("create-window", &error.to_string());
                let _ = (view_vtable.set_frame)(view, std::ptr::null_mut());
                release(frame);
                release(view);
                drop(Box::from_raw(window_data));
                return;
            }
        };
        (*(frame as *mut PlugFrame)).hwnd = Some(hwnd.0 as isize);
        let attached_result =
            (view_vtable.attached)(view, hwnd.0 as *mut c_void, b"HWND\0".as_ptr() as *const c_char);
        if attached_result != K_RESULT_OK {
            fail("attached", &format!("IPlugView::attached result={attached_result} separated={separated}"));
            let _ = DestroyWindow(hwnd);
            let _ = (view_vtable.set_frame)(view, std::ptr::null_mut());
            release(frame);
            release(view);
            return;
        }
        // Re-read size after attached (many plug-ins only report
        // their real size then), resize the container to match.
        let mut rect_after = ViewRect { left: 0, top: 0, right: width, bottom: height };
        let get_size_after = (view_vtable.get_size)(view, &mut rect_after);
        let (width, height) = if get_size_after == K_RESULT_OK {
            crate::vst3::editor_view_size(
                rect_after.left, rect_after.top, rect_after.right, rect_after.bottom,
            )
        } else {
            (width, height)
        };
        let mut outer = RECT { left: 0, top: 0, right: width, bottom: height };
        let _ = AdjustWindowRectEx(&mut outer, WS_OVERLAPPEDWINDOW, false, WINDOW_EX_STYLE::default());
        let _ = SetWindowPos(
            hwnd,
            None,
            0,
            0,
            outer.right - outer.left,
            outer.bottom - outer.top,
            SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE,
        );
        let mut size = ViewRect { left: 0, top: 0, right: width, bottom: height };
        let on_size_result = (view_vtable.on_size)(view, &mut size);
        // Apply the latest intent once, here on the creating
        // thread: a close requested during creation (popup
        // never interrupted) closes the just-created editor
        // without showing it; a re-open after that close
        // keeps it. Clearing editor_opening before reading
        // the intent under this lock closes the coalesce race
        // (see the stale-job check above): a re-open that
        // coalesced is seen here, a later one queues a focus
        // job that creates after the close completes.
        let finish = {
            let Ok(mut shared_guard) = shared.lock() else { return };
            shared_guard.view = view;
            shared_guard.frame = frame;
            shared_guard.editor_hwnd = Some(hwnd.0 as isize);
            shared_guard.editor_opening = false;
            crate::vst3::editor_creation_finish(
                shared_guard
                    .desired_open
                    .load(std::sync::atomic::Ordering::SeqCst),
                true,
            )
        };
        if finish == crate::vst3::EditorCreationFinish::CloseNow {
            eprintln!("{}", serde_json::json!({
                "type": "editor-opened", "slotId": slot_id, "name": name,
                "hwnd": hwnd.0 as isize, "visible": false, "focused": false,
                "diagnostics": "stage=close-on-finish close requested during creation",
            }));
            close_editor_window(shared, hwnd.0 as isize);
            return;
        }
        let visible = show_editor_window(hwnd, guard.always_on_top);
        let mut window_rect = RECT::default();
        let _ = GetWindowRect(hwnd, &mut window_rect);
        if !visible {
            report_editor_error(&slot_id, "show-window", &format!(
                "editor window created and attached but not visible hwnd={} rect={},{},{},{}",
                hwnd.0 as isize, window_rect.left, window_rect.top, window_rect.right, window_rect.bottom
            ));
            return;
        }
        eprintln!("{}", serde_json::json!({
            "type": "editor-opened", "slotId": slot_id, "name": name,
            "hwnd": hwnd.0 as isize, "visible": visible, "focused": true,
            "diagnostics": format!(
                "stage=attached separated={separated} getSize={get_size_result} getSizeAfter={get_size_after} attached={attached_result} onSize={on_size_result} size={width}x{height} rect={},{},{},{}",
                window_rect.left, window_rect.top, window_rect.right, window_rect.bottom
            ),
        }));
    }
}

/// Capture component + controller state and emit `plugin-state`
/// for Electron to persist into the profile. Runs on the plug-in
/// UI thread (editor close / endEdit debounce / unload). When no
/// controller exists yet, the restored controller state is
/// preserved verbatim. Oversize state is reported, not saved.
fn spawn_capture_watchdog(
    gate: std::sync::Arc<crate::vst3::StateCaptureGate>,
    generation: u64,
    slot_id: String,
) {
    let _ = std::thread::Builder::new()
        .name("vst3-capture-watchdog".into())
        .spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(
                crate::vst3::STATE_CAPTURE_TIMEOUT_SECS,
            ));
            if gate.is_current(generation) {
                eprintln!("{}", serde_json::json!({
                    "type": "error", "slotId": slot_id,
                    "message": format!(
                        "plug-in state capture timed out after {}s (vendor getState did not return); state not saved, audio continues (stage=state-capture-timeout)",
                        crate::vst3::STATE_CAPTURE_TIMEOUT_SECS
                    ),
                }));
            }
        });
}

fn capture_plugin_state(shared: &std::sync::Arc<std::sync::Mutex<EditorShared>>) {
    let (slot_id, component, controller, fallback_controller) = {
        let Ok(guard) = shared.lock() else { return };
        if guard.torn_down || guard.component.is_null() {
            return;
        }
        (
            guard.slot_id.clone(),
            guard.component,
            guard.controller,
            guard.controller_state.clone(),
        )
    };
    unsafe {
        let component_vtable = &**(component as *const *const IComponentVTable);
        let stream = memory_stream(Vec::new());
        let result = (component_vtable.get_state)(component, stream);
        let component_state = if result == K_RESULT_OK {
            (*(stream as *mut MemoryStream)).data.clone()
        } else {
            Vec::new()
        };
        release(stream);
        if result != K_RESULT_OK {
            eprintln!("{}", serde_json::json!({
                "type": "error", "slotId": slot_id,
                "message": format!("plug-in state capture failed: IComponent::getState result={result}"),
            }));
            return;
        }
        let mut controller_state = fallback_controller;
        if !controller.is_null() {
            let controller_vtable = &**(controller as *const *const IEditControllerVTable);
            let stream = memory_stream(Vec::new());
            if (controller_vtable.get_state)(controller, stream) == K_RESULT_OK {
                controller_state = (*(stream as *mut MemoryStream)).data.clone();
            }
            release(stream);
        }
        match crate::vst3::encode_state_blob(&component_state, &controller_state) {
            Some(state_base64) => {
                if let Ok(mut guard) = shared.lock() {
                    guard.controller_state = controller_state;
                }
                eprintln!("{}", serde_json::json!({
                    "type": "plugin-state", "slotId": slot_id,
                    "stateBase64": state_base64,
                }));
            }
            None => {
                eprintln!("{}", serde_json::json!({
                    "type": "error", "slotId": slot_id,
                    "message": "plug-in state too large to save (size validation); state not persisted",
                }));
            }
        }
    }
}

/// Capture through the gate (coalescing + hang watchdog), the
/// same path a debounce request takes. Editor-close and
/// teardown captures used to call capture_plugin_state directly,
/// bypassing both: a hung vendor getState there had no timeout
/// warning, and a capture already queued behind it ran again
/// unbounded. When a capture is already in flight/queued, this
/// only marks the pending recapture; the queued job (FIFO ahead
/// of Shutdown) or the in-flight capture's finish runs it while
/// the component is still alive.
fn capture_plugin_state_gated(shared: &std::sync::Arc<std::sync::Mutex<EditorShared>>) {
    let (gate, slot_id) = {
        let Ok(guard) = shared.lock() else { return };
        if guard.torn_down {
            return;
        }
        (guard.capture_gate.clone(), guard.slot_id.clone())
    };
    let Some(mut generation) = gate.begin() else {
        return;
    };
    loop {
        spawn_capture_watchdog(gate.clone(), generation, slot_id.clone());
        capture_plugin_state(shared);
        match gate.finish(generation) {
            Some(next) => generation = next,
            None => break,
        }
    }
}

/// Full plug-in teardown on the UI thread (editor removed first,
/// audio stopped, halves disconnected, controller/component
/// terminated once). Idempotent via torn_down.
fn teardown_plugin(shared: &std::sync::Arc<std::sync::Mutex<EditorShared>>) {
    // Unload capture: last chance to persist editor edits,
    // through the gate like every other capture.
    capture_plugin_state_gated(shared);
    // No capture may start after this point: a request racing
    // teardown must not queue a getState against the terminated
    // component or arm a phantom timeout watchdog.
    if let Ok(guard) = shared.lock() {
        guard.capture_gate.close();
    }
    let Ok(mut guard) = shared.lock() else { return };
    if guard.torn_down {
        return;
    }
    guard.torn_down = true;
    let editor_hwnd = guard.editor_hwnd.take();
    drop(guard);
    if let Some(hwnd) = editor_hwnd {
        // WM_CLOSE detaches the view while its parent exists; same
        // thread, so SendMessage runs it synchronously. The lock
        // must not be held here: the window proc takes it.
        unsafe {
            let _ = SendMessageW(HWND(hwnd as *mut c_void), WM_CLOSE, WPARAM(0), LPARAM(0));
        }
    }
    let Ok(mut guard) = shared.lock() else { return };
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
        guard.editor_opening = false;
        if !guard.processor.is_null() {
            let processor_vtable = &**(guard.processor as *const *const IAudioProcessorVTable);
            let _ = (processor_vtable.set_processing)(guard.processor, 0);
        }
        if !guard.component.is_null() {
            let component_vtable = &**(guard.component as *const *const IComponentVTable);
            let _ = (component_vtable.set_active)(guard.component, 0);
        }
        if !guard.component_connection.is_null() && !guard.controller_connection.is_null() {
            let component_vtable =
                &**(guard.component_connection as *const *const IConnectionPointVTable);
            let controller_vtable =
                &**(guard.controller_connection as *const *const IConnectionPointVTable);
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
            let controller_vtable = &**(guard.controller as *const *const IEditControllerVTable);
            let _ = (controller_vtable.set_component_handler)(guard.controller, std::ptr::null_mut());
            // Combined controller == component: terminate once, below.
            if guard.controller_separated {
                let _ = (controller_vtable.terminate)(guard.controller);
            }
            release(guard.controller);
            guard.controller = std::ptr::null_mut();
        }
        if !guard.handler.is_null() {
            release(guard.handler);
            guard.handler = std::ptr::null_mut();
        }
        if !guard.processor.is_null() {
            release(guard.processor);
            guard.processor = std::ptr::null_mut();
        }
        if !guard.component.is_null() {
            let component_vtable = &**(guard.component as *const *const IComponentVTable);
            let _ = (component_vtable.terminate)(guard.component);
            release(guard.component);
            guard.component = std::ptr::null_mut();
        }
        if !guard.input_events.is_null() {
            release(guard.input_events);
            guard.input_events = std::ptr::null_mut();
        }
        if !guard.output_events.is_null() {
            release(guard.output_events);
            guard.output_events = std::ptr::null_mut();
        }
        if !guard.factory.is_null() {
            release(guard.factory);
            guard.factory = std::ptr::null_mut();
        }
        if !guard.host.is_null() {
            release(guard.host);
            guard.host = std::ptr::null_mut();
        }
        release_module(&guard.dll_path.clone());
    }
}

/// Persistent per-plug-in UI thread: STA + message pump for the
/// plug-in's whole life. Loads/initializes the component here,
/// then serves editor jobs until Shutdown.
fn ui_thread_main(
    slot: SlotConfig,
    job_rx: std::sync::mpsc::Receiver<UiJob>,
    load_tx: std::sync::mpsc::Sender<Result<LoadedPlugin, String>>,
    thread_id: std::sync::Arc<std::sync::atomic::AtomicU32>,
    capture_gate: std::sync::Arc<crate::vst3::StateCaptureGate>,
) {
    extern "system" {
        fn GetCurrentThreadId() -> u32;
    }
    thread_id.store(unsafe { GetCurrentThreadId() }, std::sync::atomic::Ordering::SeqCst);
    let _com = init_com_sta();
    init_dpi_awareness();
    // Create the message queue before loading so PostThreadMessage
    // wake-ups are never lost.
    unsafe {
        let mut message = MSG::default();
        let _ = PeekMessageW(&mut message, None, 0, 0, PM_NOREMOVE);
    }
    let plugin = match load_plugin_inner(&slot, capture_gate.clone()) {
        Ok(plugin) => plugin,
        Err(error) => {
            let _ = load_tx.send(Err(error));
            return;
        }
    };
    let shared = plugin.inner.editor.clone();
    if load_tx.send(Ok(plugin)).is_err() {
        teardown_plugin(&shared);
        return;
    }
    unsafe {
        let mut message = MSG::default();
        loop {
            let result = GetMessageW(&mut message, None, 0, 0);
            if result.0 <= 0 {
                break; // WM_QUIT or error; never spin on -1
            }
            if message.message == WM_UI_JOB {
                while let Ok(job) = job_rx.try_recv() {
                    match job {
                        UiJob::OpenEditor { always_on_top, position } => {
                            open_editor_on_ui(&shared, always_on_top, position)
                        }
                        UiJob::CaptureState(generation) => {
                            let mut generation = generation;
                            loop {
                                // capture_plugin_state itself
                                // refuses a torn-down component;
                                // the gate finish below still runs
                                // so no generation leaks.
                                capture_plugin_state(&shared);
                                match capture_gate.finish(generation) {
                                    Some(next) => {
                                        generation = next;
                                        let slot_id = shared
                                            .try_lock()
                                            .map(|guard| guard.slot_id.clone())
                                            .unwrap_or_default();
                                        spawn_capture_watchdog(
                                            capture_gate.clone(),
                                            generation,
                                            slot_id,
                                        );
                                    }
                                    None => break,
                                }
                            }
                        }
                        UiJob::CloseEditor => {
                            // Synchronous on this UI thread (not
                            // a posted WM_CLOSE): job FIFO order
                            // is then real, so a focus/create job
                            // queued after this close cannot run
                            // before the window is gone and be
                            // closed by the late WM_CLOSE. A
                            // re-open after this close was queued
                            // makes it stale and the editor (or
                            // in-flight creation) stays.
                            let (desired_open, editor_hwnd) = match shared.lock() {
                                Ok(guard) => (
                                    guard
                                        .desired_open
                                        .load(std::sync::atomic::Ordering::SeqCst),
                                    guard.editor_hwnd,
                                ),
                                Err(_) => (true, None),
                            };
                            if crate::vst3::editor_close_job_action(
                                desired_open,
                                editor_hwnd.is_some(),
                            ) == crate::vst3::EditorCloseJobAction::CloseNow
                            {
                                if let Some(hwnd) = editor_hwnd {
                                    close_editor_window(&shared, hwnd);
                                }
                            }
                        }
                        UiJob::SetAlwaysOnTop(always_on_top) => {
                            if let Ok(mut guard) = shared.lock() {
                                guard.always_on_top = always_on_top;
                                if let Some(hwnd) = guard.editor_hwnd {
                                    apply_topmost(HWND(hwnd as *mut c_void), always_on_top);
                                }
                            }
                        }
                        UiJob::Shutdown(ack) => {
                            teardown_plugin(&shared);
                            let _ = ack.send(());
                            return;
                        }
                    }
                }
                continue;
            }
            let _ = TranslateMessage(&message);
            DispatchMessageW(&message);
        }
    }
    teardown_plugin(&shared);
}

/// Close the editor window synchronously on the plug-in UI
/// thread: report position, capture state through the gate,
/// detach the view while its parent exists, destroy the
/// window. Shared by the CloseEditor job, creation-finish
/// close, and WM_CLOSE so every path settles identically and
/// in job order. No-op when this hwnd is no longer the
/// current editor (already closed/replaced).
fn close_editor_window(
    shared: &std::sync::Arc<std::sync::Mutex<EditorShared>>,
    hwnd_isize: isize,
) {
    let slot_id = {
        let Ok(guard) = shared.lock() else { return };
        if guard.editor_hwnd != Some(hwnd_isize) {
            return;
        }
        guard.slot_id.clone()
    };
    let hwnd = HWND(hwnd_isize as *mut c_void);
    // Report final position so Electron remembers it per slot.
    let mut rect = RECT::default();
    if unsafe { GetWindowRect(hwnd, &mut rect) }.is_ok() {
        eprintln!("{}", serde_json::json!({"type": "editor-closed", "slotId": slot_id, "x": rect.left, "y": rect.top}));
    } else {
        eprintln!("{}", serde_json::json!({"type": "editor-closed", "slotId": slot_id}));
    }
    // Editor-close capture before the view detaches, through
    // the gate (coalescing + hang watchdog).
    capture_plugin_state_gated(shared);
    if let Ok(mut guard) = shared.lock() {
        if guard.editor_hwnd == Some(hwnd_isize) {
            guard.editor_hwnd = None;
        }
        guard.editor_opening = false;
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
        }
    }
    let _ = unsafe { DestroyWindow(hwnd) };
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
        // User closed the window (or teardown sent WM_CLOSE):
        // latest intent is closed, so any open job queued
        // before this cannot resurrect the editor.
        let slot_ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut EditorWindowData;
        if !slot_ptr.is_null() {
            if let Ok(guard) = (*slot_ptr).shared.lock() {
                guard
                    .desired_open
                    .store(false, std::sync::atomic::Ordering::SeqCst);
            }
            close_editor_window(&(*slot_ptr).shared, hwnd.0 as isize);
        } else {
            let _ = DestroyWindow(hwnd);
        }
        return LRESULT(0);
    }
    if message == WM_DESTROY {
        let slot_ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut EditorWindowData;
        if !slot_ptr.is_null() { drop(Box::from_raw(slot_ptr)); SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0); }
        // No PostQuitMessage: the plug-in UI thread outlives the
        // editor window and keeps pumping for reopen/teardown.
        return LRESULT(0);
    }
    DefWindowProcW(hwnd, message, wparam, lparam)
}

impl Drop for WindowsPlugin {
    fn drop(&mut self) {
        // No queued open job may create an editor (or popup)
        // for an instance being unloaded; it stale-skips and
        // teardown proceeds. Callers retire instances off the
        // audio loop (crate::vst3::retire_plugin), so the
        // bounded shutdown-ack wait below never stalls audio.
        self.editor_desired_open
            .store(false, std::sync::atomic::Ordering::SeqCst);
        // Teardown runs on the plug-in UI thread that owns the
        // component/controller/editor. Wait briefly for its ack; a
        // vendor GUI hang must never stall the audio loop forever,
        // so on timeout the thread is detached (objects leak until
        // process exit, audio keeps flowing).
        let (ack_tx, ack_rx) = std::sync::mpsc::channel::<()>();
        let sent = self
            .ui_tx
            .as_ref()
            .map(|tx| tx.send(UiJob::Shutdown(ack_tx)).is_ok())
            .unwrap_or(false);
        if sent {
            wake_ui_thread(self.ui_thread_id);
            if ack_rx
                .recv_timeout(std::time::Duration::from_secs(3))
                .is_ok()
            {
                if let Some(thread) = self.ui_thread.take() {
                    let _ = thread.join();
                }
                return;
            }
            eprintln!("{}", serde_json::json!({
                "type": "error",
                "message": "plug-in UI thread did not ack shutdown in 3s; detaching (stage=ui-thread-shutdown)",
            }));
            // Detach: forget the handle instead of joining.
            let _ = self.ui_thread.take();
            return;
        }
        if let Some(thread) = self.ui_thread.take() {
            let _ = thread.join();
        }
        // UI thread already gone: tear down here as a fallback.
        teardown_plugin(&self.editor);
        let _ = GUID::zeroed();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Mock IAudioProcessor whose behaviour the test switches:
    /// 0 = write a known signal, 1 = write nothing and flag both
    /// channels silent (legitimate VST3 silence), 2 = flag the
    /// left channel silent but leave samples in both buffers,
    /// 3 = aux-bus aliasing probe. Mirrors vst3_linux.rs tests.
    static MOCK_PROCESS_MODE: std::sync::atomic::AtomicU8 =
        std::sync::atomic::AtomicU8::new(0);
    /// Serializes tests that drive the shared mock mode.
    static MOCK_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    /// Parameter edits the mock processor received through
    /// ProcessData.inputParameterChanges, in delivery order.
    static MOCK_PARAM_EDITS: std::sync::Mutex<Vec<(u32, f64)>> =
        std::sync::Mutex::new(Vec::new());

    #[repr(C)]
    struct MockProcessor {
        vtable: *const IAudioProcessorVTable,
    }

    unsafe extern "system" fn mock_qi(
        _this: *mut c_void,
        _iid: *const Tuid,
        out: *mut *mut c_void,
    ) -> Tresult {
        *out = std::ptr::null_mut();
        -1
    }
    unsafe extern "system" fn mock_add_ref(_this: *mut c_void) -> u32 {
        2
    }
    unsafe extern "system" fn mock_release(this: *mut c_void) -> u32 {
        drop(Box::from_raw(this as *mut MockProcessor));
        0
    }
    unsafe extern "system" fn mock_process(_this: *mut c_void, data: *mut ProcessData) -> Tresult {
        let data = &mut *data;
        let frames = data.num_samples.max(0) as usize;
        // Read inputParameterChanges exactly as a separated
        // processor would: count, per-queue id, points.
        if !data.input_parameter_changes.is_null() {
            let changes = &**(data.input_parameter_changes
                as *const *const IParameterChangesVTable);
            let mut received = MOCK_PARAM_EDITS.lock().expect("mock edits lock");
            for index in 0..(changes.get_parameter_count)(data.input_parameter_changes) {
                let queue = (changes.get_parameter_data)(data.input_parameter_changes, index);
                assert!(!queue.is_null());
                let queue_vtable = &**(queue as *const *const IParamValueQueueVTable);
                let id = (queue_vtable.get_parameter_id)(queue);
                for point in 0..(queue_vtable.get_point_count)(queue) {
                    let (mut offset, mut value) = (-1i32, f64::NAN);
                    assert_eq!(
                        (queue_vtable.get_point)(queue, point, &mut offset, &mut value),
                        K_RESULT_OK
                    );
                    assert_eq!(offset, 0);
                    received.push((id, value));
                }
            }
        }
        let main = &mut *data.outputs;
        let left = *main.channel_buffers;
        let right = *main.channel_buffers.add(1);
        match MOCK_PROCESS_MODE.load(std::sync::atomic::Ordering::SeqCst) {
            1 => main.silence_flags = 3,
            2 => {
                main.silence_flags = 1;
                for index in 0..frames {
                    *left.add(index) = 0.9;
                    *right.add(index) = 0.9;
                }
            }
            3 => {
                // Aux-bus aliasing probe: write distinct values
                // to both aux channels, then copy aux channel 0
                // to the main left. One aliased scratch buffer
                // would read back the second channel's value.
                let aux = &*data.outputs.add(1);
                let aux_left = *aux.channel_buffers;
                let aux_right = *aux.channel_buffers.add(1);
                for index in 0..frames {
                    *aux_left.add(index) = 0.1;
                    *aux_right.add(index) = 0.2;
                    *left.add(index) = *aux_left.add(index);
                    *right.add(index) = *aux_right.add(index);
                }
            }
            _ => {
                for index in 0..frames {
                    *left.add(index) = 0.5;
                    *right.add(index) = -0.5;
                }
            }
        }
        K_RESULT_OK
    }
    unsafe extern "system" fn mock_arrangements(
        _t: *mut c_void, _a: *mut u64, _b: i32, _c: *mut u64, _d: i32,
    ) -> Tresult { K_RESULT_OK }
    unsafe extern "system" fn mock_arrangement(
        _t: *mut c_void, _a: i32, _b: i32, _c: *mut u64,
    ) -> Tresult { K_RESULT_OK }
    unsafe extern "system" fn mock_i32(_t: *mut c_void, _a: i32) -> Tresult { K_RESULT_OK }
    unsafe extern "system" fn mock_u8(_t: *mut c_void, _a: u8) -> Tresult { K_RESULT_OK }
    unsafe extern "system" fn mock_setup(_t: *mut c_void, _a: *mut ProcessSetup) -> Tresult {
        K_RESULT_OK
    }
    unsafe extern "system" fn mock_zero(_t: *mut c_void) -> u32 { 0 }

    static MOCK_VTABLE: IAudioProcessorVTable = IAudioProcessorVTable {
        unknown: FUnknownVTable {
            query_interface: mock_qi,
            add_ref: mock_add_ref,
            release: mock_release,
        },
        set_bus_arrangements: mock_arrangements,
        get_bus_arrangement: mock_arrangement,
        can_process_sample_size: mock_i32,
        get_latency_samples: mock_zero,
        setup_processing: mock_setup,
        set_processing: mock_u8,
        process: mock_process,
        get_tail_samples: mock_zero,
    };

    fn mock_plugin() -> WindowsPlugin {
        let mut plugin = WindowsPlugin::dummy_for_test();
        plugin.processor = Box::into_raw(Box::new(MockProcessor {
            vtable: &MOCK_VTABLE,
        })) as *mut c_void;
        plugin
    }

    #[test]
    fn silent_plugin_never_replays_the_previous_block() {
        let _mock = MOCK_LOCK.lock().expect("mock lock");
        let mut plugin = mock_plugin();
        let mode = |value: u8| {
            MOCK_PROCESS_MODE.store(value, std::sync::atomic::Ordering::SeqCst)
        };
        mode(0);
        let mut block = vec![0.25f32; 480];
        assert!(plugin.process(&mut block));
        assert!(block.chunks_exact(2).all(|f| f == [0.5, -0.5]));
        // Writes nothing + silence flags: silence, not the
        // previous block at full level.
        mode(1);
        let mut block = vec![0.25f32; 480];
        assert!(plugin.process(&mut block));
        assert!(block.iter().all(|s| *s == 0.0), "stale block replayed");
        // Flagged-left with samples left behind: the flag wins,
        // the unflagged channel sounds.
        mode(2);
        let mut block = vec![0.25f32; 480];
        assert!(plugin.process(&mut block));
        assert!(block.chunks_exact(2).all(|f| f == [0.0, 0.9]));
        mode(0);
    }

    /// performEdit (UI thread) -> coalescing queue ->
    /// inputParameterChanges at the next process block, latest
    /// intent per parameter.
    #[test]
    fn perform_edit_reaches_processor_coalesced_latest_intent() {
        let _mock = MOCK_LOCK.lock().expect("mock lock");
        MOCK_PROCESS_MODE.store(0, std::sync::atomic::Ordering::SeqCst);
        MOCK_PARAM_EDITS.lock().expect("mock edits").clear();
        let mut plugin = mock_plugin();
        let handler = component_handler(
            plugin.restart_flags.clone(),
            plugin.param_edits.clone(),
            plugin.state_dirty.clone(),
        );
        unsafe {
            // A drag on parameter 7 plus one edit on 9, and a
            // non-finite edit that must never queue.
            assert_eq!(handler_perform_edit(handler, 7, 0.1), K_RESULT_OK);
            assert_eq!(handler_perform_edit(handler, 7, 0.2), K_RESULT_OK);
            assert_eq!(handler_perform_edit(handler, 9, 0.75), K_RESULT_OK);
            assert_eq!(handler_perform_edit(handler, 7, 0.3), K_RESULT_OK);
            assert_eq!(handler_perform_edit(handler, 11, f64::NAN), K_RESULT_OK);
        }
        let mut block = vec![0.25f32; 480];
        assert!(plugin.process(&mut block));
        assert_eq!(
            *MOCK_PARAM_EDITS.lock().expect("mock edits"),
            vec![(9, 0.75), (7, 0.3)],
            "latest value per parameter, recency order, no NaN"
        );
        // Delivered once: the next block carries no edits.
        MOCK_PARAM_EDITS.lock().expect("mock edits").clear();
        let mut block = vec![0.25f32; 480];
        assert!(plugin.process(&mut block));
        assert!(MOCK_PARAM_EDITS.lock().expect("mock edits").is_empty());
        unsafe { handler_release(handler) };
    }

    /// Steady-state process allocates nothing host-side: bus
    /// descriptors, channel pointer arrays, the edit queue /
    /// drain buffer and the parameter-change pool are all
    /// preallocated and reused. Capacities (and the pooled
    /// queue count) must be identical after warm-up blocks
    /// that include editor edits. Before this, every block
    /// allocated the bus/pointer Vecs plus two boxed
    /// ParameterChanges (with a boxed queue and points Vec
    /// per edit).
    #[test]
    fn process_reuses_preallocated_buffers_in_steady_state() {
        let _mock = MOCK_LOCK.lock().expect("mock lock");
        MOCK_PROCESS_MODE.store(0, std::sync::atomic::Ordering::SeqCst);
        let mut plugin = mock_plugin();
        let capacities = |plugin: &WindowsPlugin| {
            (
                plugin.in_buses.capacity(),
                plugin.out_buses.capacity(),
                plugin.in_channel_ptrs[0].capacity(),
                plugin.out_channel_ptrs[0].capacity(),
                plugin.drained_edits.capacity(),
                plugin.input_changes.queues.capacity(),
                plugin.input_changes.queues.len(),
                plugin.output_changes.queues.capacity(),
                plugin.param_edits.lock().expect("queue").capacity(),
            )
        };
        for _ in 0..3 {
            crate::vst3::queue_param_edit(
                &mut plugin.param_edits.lock().expect("queue"),
                7,
                0.5,
            );
            let mut block = vec![0.25f32; 480];
            assert!(plugin.process(&mut block));
        }
        let warmed = capacities(&plugin);
        for _ in 0..100 {
            crate::vst3::queue_param_edit(
                &mut plugin.param_edits.lock().expect("queue"),
                7,
                0.6,
            );
            let mut block = vec![0.25f32; 480];
            assert!(plugin.process(&mut block));
            assert_eq!(capacities(&plugin), warmed, "steady-state capacity grew");
        }
    }

    /// Aux output channels get distinct scratch buffers.
    #[test]
    fn aux_output_channels_do_not_alias_one_scratch() {
        let _mock = MOCK_LOCK.lock().expect("mock lock");
        let mut plugin = mock_plugin();
        plugin.output_buses = 2;
        plugin.out_bus_channels = vec![2, 2];
        MOCK_PROCESS_MODE.store(3, std::sync::atomic::Ordering::SeqCst);
        let mut block = vec![0.25f32; 480];
        assert!(plugin.process(&mut block));
        MOCK_PROCESS_MODE.store(0, std::sync::atomic::Ordering::SeqCst);
        assert!(
            block.chunks_exact(2).all(|frame| frame == [0.1, 0.2]),
            "aux channels aliased: {block:?}"
        );
    }

    /// IParameterChanges/IParamValueQueue vtable contract:
    /// dedupe on add, inline+overflow points, out-of-range
    /// (including negative) indices rejected, QI by IID.
    #[test]
    fn parameter_changes_vtable_contract() {
        let mut changes = ParameterChanges::new();
        let ptr = changes.as_ptr();
        unsafe {
            let vtable = &**(ptr as *const *const IParameterChangesVTable);
            assert_eq!((vtable.get_parameter_count)(ptr), 0);
            assert!((vtable.get_parameter_data)(ptr, 0).is_null());
            assert!((vtable.get_parameter_data)(ptr, -1).is_null());
            let (mut index_a, mut index_b) = (-1i32, -1i32);
            let id = 42u32;
            let queue_a = (vtable.add_parameter_data)(ptr, &id, &mut index_a);
            let queue_b = (vtable.add_parameter_data)(ptr, &id, &mut index_b);
            assert_eq!(queue_a, queue_b, "same id dedupes to one queue");
            assert_eq!((index_a, index_b), (0, 0));
            assert_eq!((vtable.get_parameter_count)(ptr), 1);
            let queue_vtable = &**(queue_a as *const *const IParamValueQueueVTable);
            assert_eq!((queue_vtable.get_parameter_id)(queue_a), 42);
            for point in 0..6 {
                let mut added = -1i32;
                assert_eq!(
                    (queue_vtable.add_point)(queue_a, point, point as f64 / 10.0, &mut added),
                    K_RESULT_OK
                );
                assert_eq!(added, point);
            }
            assert_eq!((queue_vtable.get_point_count)(queue_a), 6);
            let (mut offset, mut value) = (-1i32, f64::NAN);
            assert_eq!(
                (queue_vtable.get_point)(queue_a, 5, &mut offset, &mut value),
                K_RESULT_OK
            );
            assert_eq!((offset, value), (5, 0.5));
            // Negative / past-end indices fail, never alias 0.
            assert_eq!(
                (queue_vtable.get_point)(queue_a, -1, &mut offset, &mut value),
                1
            );
            assert_eq!(
                (queue_vtable.get_point)(queue_a, 6, &mut offset, &mut value),
                1
            );
            // QI: own IID and FUnknown pass, others refuse.
            let mut out: *mut c_void = std::ptr::null_mut();
            assert_eq!(
                (vtable.unknown.query_interface)(ptr, &iid_iparameter_changes(), &mut out),
                K_RESULT_OK
            );
            assert_eq!(out, ptr);
            assert_eq!(
                (vtable.unknown.query_interface)(ptr, &iid_icomponent(), &mut out),
                -1
            );
            assert!(out.is_null());
            // Release never frees the pooled host object.
            assert_eq!((vtable.unknown.release)(ptr), 1);
            assert_eq!((vtable.get_parameter_count)(ptr), 1);
        }
        // Reset reuses the pooled queue for the next block.
        changes.reset();
        assert_eq!(changes.active, 0);
        let (_, queue) = changes.add_data(7).expect("queue slot");
        assert!(!queue.is_null());
        assert_eq!(changes.queues.len(), 1, "pool reused, not regrown");
        assert_eq!(changes.queues[0].parameter_id, 7);
        assert_eq!(changes.queues[0].point_count, 0);
    }

    /// restartComponent with no processor (dummy) or an
    /// io-change with no component must not dereference null;
    /// process() with no processor fails closed.
    #[test]
    fn poll_latency_change_null_guards() {
        let _mock = MOCK_LOCK.lock().expect("mock lock");
        let mut plugin = WindowsPlugin::dummy_for_test();
        plugin
            .restart_flags
            .store(2 | 8, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(plugin.poll_latency_change(), None);
        let mut block = vec![0.25f32; 480];
        assert!(!plugin.process(&mut block), "null processor fails closed");
        let mut plugin = mock_plugin();
        plugin
            .restart_flags
            .store(2 | 8, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(plugin.poll_latency_change(), Some(0));
    }
}
