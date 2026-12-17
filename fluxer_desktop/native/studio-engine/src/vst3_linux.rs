// SPDX-License-Identifier: AGPL-3.0-or-later
//! VST3 hosting on Linux via raw COM-style vtables (no SDK vendored;
//! interface layouts and IIDs mirror vst3_windows.rs, which follows
//! the Steinberg VST3 SDK 3.8 headers, MIT). The only platform
//! differences are the module loader (dlopen/dlsym instead of
//! LoadLibrary/GetProcAddress), the C calling convention (System V
//! instead of Win32 "system"), bundle layout
//! (Contents/x86_64-linux/*.so), the ModuleEntry/ModuleExit pair
//! Linux modules may export, and the editor parent (an X11 window
//! via IPlugView "X11EmbedWindowID" instead of an HWND).
//!
//! Lifecycle per slot: dlopen -> ModuleEntry (if exported) ->
//! GetPluginFactory -> enumerate classes -> createInstance
//! (IComponent) -> initialize -> bus arrangement (stereo) ->
//! activateBus -> setupProcessing(48 kHz) -> setProcessing(true) ->
//! process blocks -> getLatencySamples. Editor:
//! IEditController::createView("editor") attached to a floating X11
//! window owned by this engine process.
//!
//! Any failure makes only that slot's track silent (no dry pass,
//! per §0.5). A hard crash takes
//! down this engine process only; Electron restarts it and blacklists
//! the offending slot. Unverified on real plugins until Linux
//! real-device acceptance; verified so far only against a synthetic
//! test module and graceful failure on non-VST3 shared objects.
//!
//! Editor always-on-top uses EWMH _NET_WM_STATE_ABOVE (initial
//! property before mapping, _NET_WM_STATE client message for
//! live toggles) and the remembered per-slot position is the
//! initial window geometry, clamped into the root window; the
//! position at close is reported as editor-closed x/y for
//! Electron to persist, matching Windows; WM decoration
//! extents (_NET_FRAME_EXTENTS) are subtracted so reopening
//! does not drift by the title-bar size. A window manager
//! without EWMH support ignores the always-on-top request.
//!
//! The editor view gets an IPlugFrame that also answers IRunLoop
//! queries: plug-in resizeView resizes the X window with onSize in
//! the same callstack (queued to the pump from other threads), and
//! registered timers/file descriptors are serviced by the editor
//! pump (caps 64 each; missed timer beats are skipped, not burst).
//! IRunLoop is provided through the frame only, not the host
//! context, so a plug-in without an open editor gets no run loop.
//! Audio processing does not depend on the editor. On a
//! Wayland-only session without XWayland (no DISPLAY), open_editor
//! returns an honest error instead of pretending to attach.

#![cfg(target_os = "linux")]
#![allow(non_snake_case, dead_code)]

use crate::config::SlotConfig;
use crate::vst3::{process_context_at, LoadedPlugin, ProcessContext};
use std::ffi::{c_char, c_int, c_void, CStr, CString};

type Tresult = i32;
const K_RESULT_OK: Tresult = 0;
type Tuid = [u8; 16];

// ---------------------------------------------------------------------
// dlopen/dlsym/dlclose/dlerror via manual libc FFI (no new crates).
// glibc >= 2.34 provides these in libc itself, which Rust always
// links; older glibc would additionally need -ldl, which cannot be
// expressed here without a build script, so the supported floor is
// glibc 2.34 (Ubuntu 22.04+ / Debian 12+ era).
// ---------------------------------------------------------------------

const RTLD_NOW: c_int = 2;
const RTLD_LOCAL: c_int = 0;

extern "C" {
    fn dlopen(filename: *const c_char, flags: c_int) -> *mut c_void;
    fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
    fn dlclose(handle: *mut c_void) -> c_int;
    fn dlerror() -> *mut c_char;
}

fn take_dlerror() -> String {
    unsafe {
        let error = dlerror();
        if error.is_null() {
            "unknown dlerror".to_string()
        } else {
            CStr::from_ptr(error).to_string_lossy().into_owned()
        }
    }
}

/// Look up an exported symbol; None (with dlerror cleared) if absent.
/// dlsym can legitimately return null for a symbol whose value is
/// null, so presence is decided by dlerror, per POSIX.
unsafe fn lookup_symbol(handle: *mut c_void, name: &str) -> Option<*mut c_void> {
    let c_name = CString::new(name).ok()?;
    let _ = dlerror(); // clear any stale error
    let symbol = dlsym(handle, c_name.as_ptr());
    if symbol.is_null() && !dlerror().is_null() {
        None
    } else {
        Some(symbol)
    }
}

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
    // IComponent: 0xE831FF31, 0xF2D54301, 0x928EBBEE, 0x25697802
    guid_bytes(0xE831FF31, 0xF2D5, 0x4301, [0x92, 0x8E, 0xBB, 0xEE, 0x25, 0x69, 0x78, 0x02])
}
fn iid_iaudio_processor() -> Tuid {
    // IAudioProcessor: 0x42043F99, 0xB7DA453C, 0xA569E79D, 0x9AAEC33D
    guid_bytes(0x42043F99, 0xB7DA, 0x453C, [0xA5, 0x69, 0xE7, 0x9D, 0x9A, 0xAE, 0xC3, 0x3D])
}
fn iid_iedit_controller() -> Tuid {
    // IEditController: 0xDCD7BBE3, 0x7742448D, 0xA874AACC, 0x979C759E
    guid_bytes(0xDCD7BBE3, 0x7742, 0x448D, [0xA8, 0x74, 0xAA, 0xCC, 0x97, 0x9C, 0x75, 0x9E])
}
fn iid_iplug_view() -> Tuid {
    // IPlugView: 0x5BC32507, 0xD06049EA, 0xA6151B52, 0x2B755B29
    guid_bytes(0x5BC32507, 0xD060, 0x49EA, [0xA6, 0x15, 0x1B, 0x52, 0x2B, 0x75, 0x5B, 0x29])
}
fn iid_icomponent_handler() -> Tuid {
    // IComponentHandler: 0x93A0BEA3, 0x0BD045DB, 0x8E890B0C, 0xC1E46AC6
    guid_bytes(0x93A0BEA3, 0x0BD0, 0x45DB, [0x8E, 0x89, 0x0B, 0x0C, 0xC1, 0xE4, 0x6A, 0xC6])
}
fn iid_iparameter_changes() -> Tuid {
    // IParameterChanges: 0xA4779663, 0x0BB64A56, 0xB44384A8, 0x46F6EB9D
    guid_bytes(0xA4779663, 0x0BB6, 0x4A56, [0xB4, 0x43, 0x84, 0xA8, 0x46, 0x6F, 0xEB, 0x9D])
}
fn iid_iparam_value_queue() -> Tuid {
    // IParamValueQueue: 0x01263A18, 0xED074F6F, 0x98C9D356, 0x4686F9BA
    guid_bytes(0x01263A18, 0xED07, 0x4F6F, [0x98, 0xC9, 0xD3, 0x56, 0x46, 0x86, 0xF9, 0xBA])
}
fn iid_ibstream() -> Tuid {
    // IBStream: 0xC3BF6EA2, 0x30994752, 0x9B6BF990, 0x1EE33E9B
    guid_bytes(0xC3BF6EA2, 0x3099, 0x4752, [0x9B, 0x6B, 0xF9, 0x90, 0x1E, 0xE3, 0x3E, 0x9B])
}

#[repr(C)]
struct FUnknownVTable {
    query_interface: unsafe extern "C" fn(*mut c_void, *const Tuid, *mut *mut c_void) -> Tresult,
    add_ref: unsafe extern "C" fn(*mut c_void) -> u32,
    release: unsafe extern "C" fn(*mut c_void) -> u32,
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
    get_factory_info: unsafe extern "C" fn(*mut c_void, *mut c_void) -> Tresult,
    count_classes: unsafe extern "C" fn(*mut c_void) -> i32,
    get_class_info: unsafe extern "C" fn(*mut c_void, i32, *mut PClassInfo) -> Tresult,
    create_instance:
        unsafe extern "C" fn(*mut c_void, *const Tuid, *const Tuid, *mut *mut c_void) -> Tresult,
}

#[repr(C)]
struct IComponentVTable {
    unknown: FUnknownVTable,
    initialize: unsafe extern "C" fn(*mut c_void, *mut c_void) -> Tresult,
    terminate: unsafe extern "C" fn(*mut c_void) -> Tresult,
    get_controller_class_id: unsafe extern "C" fn(*mut c_void, *mut Tuid) -> Tresult,
    set_io_mode: unsafe extern "C" fn(*mut c_void, i32) -> Tresult,
    get_bus_count: unsafe extern "C" fn(*mut c_void, i32, i32) -> i32,
    get_bus_info: unsafe extern "C" fn(*mut c_void, i32, i32, i32, *mut c_void) -> Tresult,
    get_routing_info: unsafe extern "C" fn(*mut c_void, *mut c_void, *mut c_void) -> Tresult,
    activate_bus: unsafe extern "C" fn(*mut c_void, i32, i32, i32, u8) -> Tresult,
    set_active: unsafe extern "C" fn(*mut c_void, u8) -> Tresult,
    set_state: unsafe extern "C" fn(*mut c_void, *mut c_void) -> Tresult,
    get_state: unsafe extern "C" fn(*mut c_void, *mut c_void) -> Tresult,
}

#[repr(C)]
struct ProcessSetup {
    process_mode: i32,         // kRealtime = 0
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
        unsafe extern "C" fn(*mut c_void, *mut u64, i32, *mut u64, i32) -> Tresult,
    get_bus_arrangement: unsafe extern "C" fn(*mut c_void, i32, i32, *mut u64) -> Tresult,
    can_process_sample_size: unsafe extern "C" fn(*mut c_void, i32) -> Tresult,
    get_latency_samples: unsafe extern "C" fn(*mut c_void) -> u32,
    setup_processing: unsafe extern "C" fn(*mut c_void, *mut ProcessSetup) -> Tresult,
    set_processing: unsafe extern "C" fn(*mut c_void, u8) -> Tresult,
    process: unsafe extern "C" fn(*mut c_void, *mut ProcessData) -> Tresult,
    get_tail_samples: unsafe extern "C" fn(*mut c_void) -> u32,
}

#[repr(C)]
struct IEditControllerVTable {
    unknown: FUnknownVTable,
    initialize: unsafe extern "C" fn(*mut c_void, *mut c_void) -> Tresult,
    terminate: unsafe extern "C" fn(*mut c_void) -> Tresult,
    set_component_state: unsafe extern "C" fn(*mut c_void, *mut c_void) -> Tresult,
    set_state: unsafe extern "C" fn(*mut c_void, *mut c_void) -> Tresult,
    get_state: unsafe extern "C" fn(*mut c_void, *mut c_void) -> Tresult,
    get_parameter_count: unsafe extern "C" fn(*mut c_void) -> i32,
    get_parameter_info: unsafe extern "C" fn(*mut c_void, i32, *mut c_void) -> Tresult,
    get_param_string_by_value:
        unsafe extern "C" fn(*mut c_void, u32, f64, *mut u16) -> Tresult,
    get_param_value_by_string:
        unsafe extern "C" fn(*mut c_void, u32, *mut u16, *mut f64) -> Tresult,
    normalized_param_to_plain: unsafe extern "C" fn(*mut c_void, u32, f64) -> f64,
    plain_param_to_normalized: unsafe extern "C" fn(*mut c_void, u32, f64) -> f64,
    get_param_normalized: unsafe extern "C" fn(*mut c_void, u32) -> f64,
    set_param_normalized: unsafe extern "C" fn(*mut c_void, u32, f64) -> Tresult,
    set_component_handler: unsafe extern "C" fn(*mut c_void, *mut c_void) -> Tresult,
    create_view: unsafe extern "C" fn(*mut c_void, *const c_char) -> *mut c_void,
}

#[repr(C)]
struct ViewRect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

/// Editor window size from a plug-in-reported ViewRect,
/// clamped to the hosted range. The rect is vendor-controlled:
/// `right - left` with right=i32::MAX / left=i32::MIN
/// overflowed i32 (debug panic on the editor thread, wrapped
/// negative size in release) instead of clamping.
fn editor_window_size(rect: &ViewRect) -> (u32, u32) {
    (
        rect.right.saturating_sub(rect.left).clamp(200, 2400) as u32,
        rect.bottom.saturating_sub(rect.top).clamp(150, 1600) as u32,
    )
}

#[repr(C)]
struct IPlugViewVTable {
    unknown: FUnknownVTable,
    is_platform_type_supported: unsafe extern "C" fn(*mut c_void, *const c_char) -> Tresult,
    attached: unsafe extern "C" fn(*mut c_void, *mut c_void, *const c_char) -> Tresult,
    removed: unsafe extern "C" fn(*mut c_void) -> Tresult,
    on_wheel: unsafe extern "C" fn(*mut c_void, f32) -> Tresult,
    on_key_down: unsafe extern "C" fn(*mut c_void, u16, i16, i16) -> Tresult,
    on_key_up: unsafe extern "C" fn(*mut c_void, u16, i16, i16) -> Tresult,
    get_size: unsafe extern "C" fn(*mut c_void, *mut ViewRect) -> Tresult,
    on_size: unsafe extern "C" fn(*mut c_void, *mut ViewRect) -> Tresult,
    on_focus: unsafe extern "C" fn(*mut c_void, u8) -> Tresult,
    set_frame: unsafe extern "C" fn(*mut c_void, *mut c_void) -> Tresult,
    can_resize: unsafe extern "C" fn(*mut c_void) -> Tresult,
    check_size_constraint: unsafe extern "C" fn(*mut c_void, *mut ViewRect) -> Tresult,
}

// ---------------------------------------------------------------------
// IPlugFrame + Linux IRunLoop (pluginterfaces/gui/iplugview.h).
//
// IPlugFrame is mandatory host surface: without setFrame a plug-in
// cannot ask the host to resize its editor. On Linux the same
// object must also answer IRunLoop queries (the SDK: "the host has
// to provide this interface to the plug-in as there's no global
// event run loop defined as on other platforms"); JUCE-based
// editors register timers/file descriptors there and otherwise
// show a frozen, unresponsive editor. IIDs from the SDK header:
//   IPlugFrame    367FAF01-AFA94693-8D4DA2A0-ED0882A3
//   IRunLoop      18C35366-97764F1A-9C5B8385-7A871389
//   IEventHandler 561E65C9-13A0496F-813A2C35-654D7983 (plug-in side)
//   ITimerHandler 10BDD94F-41424774-821FAD8F-ECA72CA9 (plug-in side)
//
// Threading: registration and servicing happen on the editor
// thread (attached / timer / fd callbacks all run there, matching
// the VST3 UI-thread model). resizeView on the editor thread
// resizes the X window and calls onSize in the same callstack, as
// the resize protocol requires; from any other thread it only
// queues the latest size for the editor pump, because Xlib here
// is not thread-safe (XInitThreads is not called). Handler
// registration from another thread is still memory-safe (the
// registry is locked and handlers are reference-counted), it just
// may wait for the next pump iteration to be serviced.
// ---------------------------------------------------------------------

fn iid_iplug_frame() -> Tuid {
    guid_bytes(0x367FAF01, 0xAFA9, 0x4693, [0x8D, 0x4D, 0xA2, 0xA0, 0xED, 0x08, 0x82, 0xA3])
}
fn iid_irun_loop() -> Tuid {
    guid_bytes(0x18C35366, 0x9776, 0x4F1A, [0x9C, 0x5B, 0x83, 0x85, 0x7A, 0x87, 0x13, 0x89])
}

const K_INVALID_ARGUMENT: Tresult = 2;
const K_RESULT_FALSE: Tresult = 1;
/// Registry caps: a plug-in registering unbounded timers/fds
/// would grow host memory and pump work without limit. Real
/// editors register a handful; excess registration fails named
/// (kResultFalse) instead of being silently dropped.
const RUN_LOOP_MAX_TIMERS: usize = 64;
const RUN_LOOP_MAX_FDS: usize = 64;

#[repr(C)]
struct IPlugFrameVTable {
    unknown: FUnknownVTable,
    resize_view: unsafe extern "C" fn(*mut c_void, *mut c_void, *mut ViewRect) -> Tresult,
}
#[repr(C)]
struct IRunLoopVTable {
    unknown: FUnknownVTable,
    register_event_handler: unsafe extern "C" fn(*mut c_void, *mut c_void, c_int) -> Tresult,
    unregister_event_handler: unsafe extern "C" fn(*mut c_void, *mut c_void) -> Tresult,
    register_timer: unsafe extern "C" fn(*mut c_void, *mut c_void, u64) -> Tresult,
    unregister_timer: unsafe extern "C" fn(*mut c_void, *mut c_void) -> Tresult,
}
#[repr(C)]
struct IEventHandlerVTable {
    unknown: FUnknownVTable,
    on_fd_is_set: unsafe extern "C" fn(*mut c_void, c_int),
}
#[repr(C)]
struct ITimerHandlerVTable {
    unknown: FUnknownVTable,
    on_timer: unsafe extern "C" fn(*mut c_void),
}

struct TimerEntry {
    handler: usize,
    interval: std::time::Duration,
    next: std::time::Instant,
}
struct FdEntry {
    handler: usize,
    fd: c_int,
}
#[derive(Default)]
struct RunLoopState {
    timers: Vec<TimerEntry>,
    fds: Vec<FdEntry>,
}

type XResizeWindowFn = unsafe extern "C" fn(*mut c_void, u64, u32, u32) -> c_int;
type XFlushFn = unsafe extern "C" fn(*mut c_void) -> c_int;
#[derive(Clone, Copy)]
struct FrameWindow {
    display: usize,
    window: u64,
    resize_window: XResizeWindowFn,
    flush: XFlushFn,
}

#[repr(C)]
struct PlugFrame {
    frame_vtable: *const IPlugFrameVTable,
    // Second vtable pointer: the IRunLoop interface pointer is
    // this field's address, the IPlugFrame/FUnknown pointer is
    // the object base. Both share the one ref_count.
    runloop_vtable: *const IRunLoopVTable,
    ref_count: std::sync::atomic::AtomicU32,
    state: std::sync::Mutex<RunLoopState>,
    resize_request: std::sync::Mutex<Option<(i32, i32)>>,
    /// Last size the window/view were actually set to, so the
    /// post-attached onSize does not revert a resizeView issued
    /// from inside attached() back to the pre-attach size.
    current_size: std::sync::Mutex<(i32, i32)>,
    view: std::sync::atomic::AtomicUsize,
    editor_thread: std::sync::Mutex<Option<std::thread::ThreadId>>,
    window: std::sync::Mutex<Option<FrameWindow>>,
    in_resize: std::sync::atomic::AtomicBool,
}

fn lock_unpoisoned<T>(mutex: &std::sync::Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

unsafe fn frame_base_from_runloop(this: *mut c_void) -> *mut PlugFrame {
    (this as *mut u8).sub(std::mem::size_of::<*const IPlugFrameVTable>()) as *mut PlugFrame
}

unsafe fn frame_query_interface(
    base: *mut PlugFrame,
    iid: *const Tuid,
    out: *mut *mut c_void,
) -> Tresult {
    if iid.is_null() || out.is_null() {
        return K_INVALID_ARGUMENT;
    }
    let iid = &*iid;
    if *iid == iid_funknown() || *iid == iid_iplug_frame() {
        *out = base as *mut c_void;
    } else if *iid == iid_irun_loop() {
        *out = &mut (*base).runloop_vtable as *mut _ as *mut c_void;
    } else {
        *out = std::ptr::null_mut();
        return -1; // kNoInterface
    }
    frame_add_ref(base as *mut c_void);
    K_RESULT_OK
}
unsafe extern "C" fn frame_qi(this: *mut c_void, iid: *const Tuid, out: *mut *mut c_void) -> Tresult {
    frame_query_interface(this as *mut PlugFrame, iid, out)
}
unsafe extern "C" fn runloop_qi(
    this: *mut c_void,
    iid: *const Tuid,
    out: *mut *mut c_void,
) -> Tresult {
    frame_query_interface(frame_base_from_runloop(this), iid, out)
}
unsafe extern "C" fn frame_add_ref(this: *mut c_void) -> u32 {
    let frame = &*(this as *const PlugFrame);
    frame
        .ref_count
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        + 1
}
unsafe extern "C" fn runloop_add_ref(this: *mut c_void) -> u32 {
    frame_add_ref(frame_base_from_runloop(this) as *mut c_void)
}
unsafe extern "C" fn frame_release(this: *mut c_void) -> u32 {
    let frame = &*(this as *const PlugFrame);
    let previous = frame
        .ref_count
        .fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    if previous == 1 {
        // Last reference: release any handlers the plug-in forgot
        // to unregister, then destroy. Teardown is idempotent, so
        // the editor-close path may already have done it.
        frame_teardown_handlers(this as *mut PlugFrame);
        drop(Box::from_raw(this as *mut PlugFrame));
        0
    } else {
        previous.saturating_sub(1)
    }
}
unsafe extern "C" fn runloop_release(this: *mut c_void) -> u32 {
    frame_release(frame_base_from_runloop(this) as *mut c_void)
}

/// Release every registered handler reference and clear the
/// registry. Called on editor close (after setFrame(null)) and
/// again, harmlessly, when the frame itself is destroyed.
unsafe fn frame_teardown_handlers(frame: *mut PlugFrame) {
    let (timers, fds) = {
        let mut state = lock_unpoisoned(&(*frame).state);
        (
            std::mem::take(&mut state.timers),
            std::mem::take(&mut state.fds),
        )
    };
    // Release outside the lock: a handler destructor may call
    // back into unregister, which must find an empty registry,
    // not a deadlock.
    for entry in timers {
        release(entry.handler as *mut c_void);
    }
    for entry in fds {
        release(entry.handler as *mut c_void);
    }
}

unsafe extern "C" fn frame_resize_view(
    this: *mut c_void,
    view: *mut c_void,
    rect: *mut ViewRect,
) -> Tresult {
    if rect.is_null() {
        return K_INVALID_ARGUMENT;
    }
    let frame = &*(this as *const PlugFrame);
    // One clamped size for the window and onSize (vendor rect).
    let (width, height) =
        crate::vst3::editor_view_size((*rect).left, (*rect).top, (*rect).right, (*rect).bottom);
    let on_editor_thread = lock_unpoisoned(&frame.editor_thread)
        .is_some_and(|thread| thread == std::thread::current().id());
    let window = *lock_unpoisoned(&frame.window);
    // A plug-in that answers onSize with another resizeView must
    // not recurse unboundedly on this stack; the nested request
    // queues for the pump instead (latest intent wins).
    let already_resizing = frame
        .in_resize
        .swap(true, std::sync::atomic::Ordering::SeqCst);
    if !on_editor_thread || window.is_none() || already_resizing {
        if !already_resizing {
            frame
                .in_resize
                .store(false, std::sync::atomic::Ordering::SeqCst);
        }
        *lock_unpoisoned(&frame.resize_request) = Some((width, height));
        return K_RESULT_OK;
    }
    let window = window.expect("checked above");
    *lock_unpoisoned(&frame.resize_request) = None;
    *lock_unpoisoned(&frame.current_size) = (width, height);
    (window.resize_window)(window.display as *mut c_void, window.window, width as u32, height as u32);
    (window.flush)(window.display as *mut c_void);
    // onSize in the same callstack, per the resize protocol.
    let target = if view.is_null() {
        frame.view.load(std::sync::atomic::Ordering::SeqCst) as *mut c_void
    } else {
        view
    };
    if !target.is_null() {
        let view_vtable = &**(target as *const *const IPlugViewVTable);
        let mut size = ViewRect { left: 0, top: 0, right: width, bottom: height };
        let _ = (view_vtable.on_size)(target, &mut size);
    }
    frame
        .in_resize
        .store(false, std::sync::atomic::Ordering::SeqCst);
    K_RESULT_OK
}

unsafe extern "C" fn runloop_register_event_handler(
    this: *mut c_void,
    handler: *mut c_void,
    fd: c_int,
) -> Tresult {
    if handler.is_null() || fd < 0 {
        return K_INVALID_ARGUMENT;
    }
    let frame = &*frame_base_from_runloop(this);
    // Take the registry's reference before locking so vendor
    // addRef code never runs under our lock; hand it back if the
    // registration turns out to be a duplicate or over the cap.
    let handler_vtable = &**(handler as *const *const FUnknownVTable);
    (handler_vtable.add_ref)(handler);
    let mut state = lock_unpoisoned(&frame.state);
    if state
        .fds
        .iter()
        .any(|entry| entry.handler == handler as usize && entry.fd == fd)
    {
        drop(state);
        release(handler);
        return K_RESULT_OK;
    }
    if state.fds.len() >= RUN_LOOP_MAX_FDS {
        drop(state);
        release(handler);
        return K_RESULT_FALSE;
    }
    state.fds.push(FdEntry { handler: handler as usize, fd });
    K_RESULT_OK
}
unsafe extern "C" fn runloop_unregister_event_handler(
    this: *mut c_void,
    handler: *mut c_void,
) -> Tresult {
    if handler.is_null() {
        return K_INVALID_ARGUMENT;
    }
    let frame = &*frame_base_from_runloop(this);
    let removed: Vec<FdEntry> = {
        let mut state = lock_unpoisoned(&frame.state);
        let mut removed = Vec::new();
        state.fds.retain(|entry| {
            if entry.handler == handler as usize {
                removed.push(FdEntry { handler: entry.handler, fd: entry.fd });
                false
            } else {
                true
            }
        });
        removed
    };
    if removed.is_empty() {
        return K_RESULT_FALSE;
    }
    for entry in removed {
        release(entry.handler as *mut c_void);
    }
    K_RESULT_OK
}
unsafe extern "C" fn runloop_register_timer(
    this: *mut c_void,
    handler: *mut c_void,
    milliseconds: u64,
) -> Tresult {
    if handler.is_null() {
        return K_INVALID_ARGUMENT;
    }
    let frame = &*frame_base_from_runloop(this);
    // 0 ms would spin the pump; an absurd interval is clamped to
    // an hour rather than overflowing Instant arithmetic.
    let interval = std::time::Duration::from_millis(milliseconds.clamp(1, 3_600_000));
    let handler_vtable = &**(handler as *const *const FUnknownVTable);
    (handler_vtable.add_ref)(handler);
    let mut state = lock_unpoisoned(&frame.state);
    if let Some(entry) = state
        .timers
        .iter_mut()
        .find(|entry| entry.handler == handler as usize)
    {
        // Re-registration updates the interval in place; the
        // registry keeps its original single reference.
        entry.interval = interval;
        entry.next = std::time::Instant::now() + interval;
        drop(state);
        release(handler);
        return K_RESULT_OK;
    }
    if state.timers.len() >= RUN_LOOP_MAX_TIMERS {
        drop(state);
        release(handler);
        return K_RESULT_FALSE;
    }
    state.timers.push(TimerEntry {
        handler: handler as usize,
        interval,
        next: std::time::Instant::now() + interval,
    });
    K_RESULT_OK
}
unsafe extern "C" fn runloop_unregister_timer(
    this: *mut c_void,
    handler: *mut c_void,
) -> Tresult {
    if handler.is_null() {
        return K_INVALID_ARGUMENT;
    }
    let frame = &*frame_base_from_runloop(this);
    let removed = {
        let mut state = lock_unpoisoned(&frame.state);
        let before = state.timers.len();
        state.timers.retain(|entry| entry.handler != handler as usize);
        before - state.timers.len()
    };
    if removed == 0 {
        return K_RESULT_FALSE;
    }
    for _ in 0..removed {
        release(handler);
    }
    K_RESULT_OK
}

static PLUG_FRAME_VTABLE: IPlugFrameVTable = IPlugFrameVTable {
    unknown: FUnknownVTable {
        query_interface: frame_qi,
        add_ref: frame_add_ref,
        release: frame_release,
    },
    resize_view: frame_resize_view,
};
static RUN_LOOP_VTABLE: IRunLoopVTable = IRunLoopVTable {
    unknown: FUnknownVTable {
        query_interface: runloop_qi,
        add_ref: runloop_add_ref,
        release: runloop_release,
    },
    register_event_handler: runloop_register_event_handler,
    unregister_event_handler: runloop_unregister_event_handler,
    register_timer: runloop_register_timer,
    unregister_timer: runloop_unregister_timer,
};

fn plug_frame(view: *mut c_void) -> *mut c_void {
    Box::into_raw(Box::new(PlugFrame {
        frame_vtable: &PLUG_FRAME_VTABLE,
        runloop_vtable: &RUN_LOOP_VTABLE,
        ref_count: std::sync::atomic::AtomicU32::new(1),
        state: std::sync::Mutex::new(RunLoopState::default()),
        resize_request: std::sync::Mutex::new(None),
        current_size: std::sync::Mutex::new((0, 0)),
        view: std::sync::atomic::AtomicUsize::new(view as usize),
        editor_thread: std::sync::Mutex::new(None),
        window: std::sync::Mutex::new(None),
        in_resize: std::sync::atomic::AtomicBool::new(false),
    })) as *mut c_void
}

/// Bind the frame to the editor window. Called on the editor
/// thread before setFrame/attached so a resizeView issued from
/// inside attached() already resizes the real window.
unsafe fn frame_set_window(
    frame: *mut c_void,
    display: *mut c_void,
    window: u64,
    resize_window: XResizeWindowFn,
    flush: XFlushFn,
    width: i32,
    height: i32,
) {
    let frame = &*(frame as *const PlugFrame);
    *lock_unpoisoned(&frame.current_size) = (width, height);
    *lock_unpoisoned(&frame.editor_thread) = Some(std::thread::current().id());
    *lock_unpoisoned(&frame.window) = Some(FrameWindow {
        display: display as usize,
        window,
        resize_window,
        flush,
    });
}

/// Unbind before the window is destroyed: a resizeView racing
/// teardown then only queues a request nobody applies, instead
/// of calling Xlib on a dead Display/window.
unsafe fn frame_clear_window(frame: *mut c_void) {
    let frame = &*(frame as *const PlugFrame);
    *lock_unpoisoned(&frame.window) = None;
    *lock_unpoisoned(&frame.resize_request) = None;
}

unsafe fn frame_take_resize_request(frame: *mut c_void) -> Option<(i32, i32)> {
    let frame = &*(frame as *const PlugFrame);
    let request = lock_unpoisoned(&frame.resize_request).take();
    if let Some(size) = request {
        *lock_unpoisoned(&frame.current_size) = size;
    }
    request
}

unsafe fn frame_current_size(frame: *mut c_void) -> (i32, i32) {
    let frame = &*(frame as *const PlugFrame);
    *lock_unpoisoned(&frame.current_size)
}

unsafe fn frame_note_configure(frame: *mut c_void, width: i32, height: i32) {
    let frame = &*(frame as *const PlugFrame);
    *lock_unpoisoned(&frame.current_size) = (width, height);
}

/// How long the editor pump may sleep before the next timer is
/// due (its usual 10 ms X poll, shortened for timers, never a
/// busy spin).
unsafe fn frame_pump_sleep(frame: *mut c_void) -> std::time::Duration {
    let frame = &*(frame as *const PlugFrame);
    let state = lock_unpoisoned(&frame.state);
    let now = std::time::Instant::now();
    let mut sleep = std::time::Duration::from_millis(10);
    for entry in &state.timers {
        sleep = sleep.min(entry.next.saturating_duration_since(now));
    }
    sleep.max(std::time::Duration::from_millis(1))
}

#[repr(C)]
struct PollFd {
    fd: c_int,
    events: i16,
    revents: i16,
}
extern "C" {
    fn poll(fds: *mut PollFd, nfds: u64, timeout: c_int) -> c_int;
}
const POLLIN: i16 = 0x1;
const POLLERR: i16 = 0x8;
const POLLHUP: i16 = 0x10;

/// Service due timers and readable fds once. Editor thread only.
/// Callbacks may register/unregister (including themselves) and
/// call resizeView: the registry lock is never held across a
/// callback, and each snapshot handler is reference-counted for
/// the duration of its call.
unsafe fn frame_service_run_loop(frame: *mut c_void) {
    let frame_ref = &*(frame as *const PlugFrame);
    let now = std::time::Instant::now();
    let due_timers: Vec<usize> = {
        let mut state = lock_unpoisoned(&frame_ref.state);
        let mut due = Vec::new();
        for entry in &mut state.timers {
            if entry.next <= now {
                due.push(entry.handler);
                // Skip missed beats instead of bursting catch-up
                // callbacks after a stall.
                let missed = (now.duration_since(entry.next).as_millis() as u64
                    / entry.interval.as_millis().max(1) as u64)
                    .min(1_000_000);
                entry.next += entry.interval * (missed as u32).saturating_add(1);
                if entry.next <= now {
                    entry.next = now + entry.interval;
                }
            }
        }
        due
    };
    for handler in due_timers {
        let handler = handler as *mut c_void;
        let vtable = &**(handler as *const *const ITimerHandlerVTable);
        (vtable.unknown.add_ref)(handler);
        (vtable.on_timer)(handler);
        release(handler);
    }
    let fd_entries: Vec<(usize, c_int)> = {
        let state = lock_unpoisoned(&frame_ref.state);
        state.fds.iter().map(|entry| (entry.handler, entry.fd)).collect()
    };
    if fd_entries.is_empty() {
        return;
    }
    let mut poll_fds: Vec<PollFd> = fd_entries
        .iter()
        .map(|&(_, fd)| PollFd { fd, events: POLLIN, revents: 0 })
        .collect();
    let ready = poll(poll_fds.as_mut_ptr(), poll_fds.len() as u64, 0);
    if ready <= 0 {
        return;
    }
    for (index, poll_fd) in poll_fds.iter().enumerate() {
        if poll_fd.revents & (POLLIN | POLLHUP | POLLERR) == 0 {
            continue;
        }
        let (handler, fd) = fd_entries[index];
        let handler = handler as *mut c_void;
        let vtable = &**(handler as *const *const IEventHandlerVTable);
        (vtable.unknown.add_ref)(handler);
        (vtable.on_fd_is_set)(handler, fd);
        release(handler);
    }
}

// Memory IBStream for state restore (mirrors vst3_windows.rs).
#[repr(C)]
struct IBStreamVTable {
    unknown: FUnknownVTable,
    read: unsafe extern "C" fn(*mut c_void, *mut c_void, i32, *mut i32) -> Tresult,
    write: unsafe extern "C" fn(*mut c_void, *mut c_void, i32, *mut i32) -> Tresult,
    seek: unsafe extern "C" fn(*mut c_void, i64, i32, *mut i64) -> Tresult,
    tell: unsafe extern "C" fn(*mut c_void, *mut i64) -> Tresult,
}

#[repr(C)]
struct MemoryStream {
    vtable: *const IBStreamVTable,
    data: Vec<u8>,
    position: usize,
    // Atomic like the other host objects: a plug-in may retain
    // the stream and addRef/release it from its own threads.
    ref_count: std::sync::atomic::AtomicU32,
}

unsafe extern "C" fn stream_qi(this: *mut c_void, iid: *const Tuid, out: *mut *mut c_void) -> Tresult {
    if iid.is_null() || out.is_null() {
        return 2; // kInvalidArgument
    }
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
unsafe extern "C" fn stream_add_ref(this: *mut c_void) -> u32 {
    (*(this as *const MemoryStream))
        .ref_count
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        + 1
}
unsafe extern "C" fn stream_release(this: *mut c_void) -> u32 {
    let count = (*(this as *const MemoryStream))
        .ref_count
        .fetch_sub(1, std::sync::atomic::Ordering::SeqCst)
        - 1;
    if count == 0 {
        drop(Box::from_raw(this as *mut MemoryStream));
    }
    count
}
unsafe extern "C" fn stream_read(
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
unsafe extern "C" fn stream_write(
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
unsafe extern "C" fn stream_seek(
    this: *mut c_void,
    pos: i64,
    mode: i32,
    result: *mut i64,
) -> Tresult {
    let stream = &mut *(this as *mut MemoryStream);
    let base = match mode {
        0 => 0i64,                     // kIBSeekSet
        1 => stream.position as i64,   // kIBSeekCur
        _ => stream.data.len() as i64, // kIBSeekEnd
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
unsafe extern "C" fn stream_tell(this: *mut c_void, pos: *mut i64) -> Tresult {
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
        ref_count: std::sync::atomic::AtomicU32::new(1),
    })) as *mut c_void
}

// IComponentHandler: the controller reports parameter edits and
// restartComponent (latency/bus changes) here. performEdit values
// are queued (latest intent per parameter, bounded) for the next
// process block's inputParameterChanges: without that, editor
// edits never reach a separated processor and the editor is
// decorative (mirrors vst3_windows.rs). Restart flags set an
// atomic the audio loop polls to re-read latency / bus shape.
#[repr(C)]
struct IComponentHandlerVTable {
    unknown: FUnknownVTable,
    begin_edit: unsafe extern "C" fn(*mut c_void, u32) -> Tresult,
    perform_edit: unsafe extern "C" fn(*mut c_void, u32, f64) -> Tresult,
    end_edit: unsafe extern "C" fn(*mut c_void, u32) -> Tresult,
    restart_component: unsafe extern "C" fn(*mut c_void, i32) -> Tresult,
}

#[repr(C)]
struct ComponentHandler {
    vtable: *const IComponentHandlerVTable,
    // Atomic: the controller may query/addRef/release the
    // handler from its UI thread while the host releases its
    // own reference at teardown.
    ref_count: std::sync::atomic::AtomicU32,
    restart_flags: std::sync::Arc<std::sync::atomic::AtomicI32>,
    param_edits: std::sync::Arc<std::sync::Mutex<Vec<(u32, f64)>>>,
    state_dirty: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

unsafe extern "C" fn handler_qi(this: *mut c_void, iid: *const Tuid, out: *mut *mut c_void) -> Tresult {
    if iid.is_null() || out.is_null() {
        return 2; // kInvalidArgument
    }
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
unsafe extern "C" fn handler_add_ref(this: *mut c_void) -> u32 {
    (*(this as *const ComponentHandler))
        .ref_count
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        + 1
}
unsafe extern "C" fn handler_release(this: *mut c_void) -> u32 {
    let count = (*(this as *const ComponentHandler))
        .ref_count
        .fetch_sub(1, std::sync::atomic::Ordering::SeqCst)
        - 1;
    if count == 0 {
        drop(Box::from_raw(this as *mut ComponentHandler));
    }
    count
}
unsafe extern "C" fn handler_begin_edit(_this: *mut c_void, _id: u32) -> Tresult {
    K_RESULT_OK
}
unsafe extern "C" fn handler_perform_edit(this: *mut c_void, id: u32, value: f64) -> Tresult {
    // Editor thread -> bounded coalescing queue -> audio thread
    // drains into inputParameterChanges at the next block. A
    // poisoned lock still queues (the queue itself is intact);
    // dropping the edit silently would strand the editor value.
    let handler = &*(this as *const ComponentHandler);
    match handler.param_edits.lock() {
        Ok(mut edits) => crate::vst3::queue_param_edit(&mut edits, id, value),
        Err(poisoned) => {
            crate::vst3::queue_param_edit(&mut poisoned.into_inner(), id, value)
        }
    }
    K_RESULT_OK
}
unsafe extern "C" fn handler_end_edit(this: *mut c_void, _id: u32) -> Tresult {
    // endEdit: the audio loop debounces this into a state
    // capture so editor edits persist (mirrors Windows).
    let handler = &*(this as *const ComponentHandler);
    handler
        .state_dirty
        .store(true, std::sync::atomic::Ordering::SeqCst);
    K_RESULT_OK
}
unsafe extern "C" fn handler_restart_component(this: *mut c_void, flags: i32) -> Tresult {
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
        ref_count: std::sync::atomic::AtomicU32::new(1),
        restart_flags,
        param_edits,
        state_dirty,
    })) as *mut c_void
}

// ---------------------------------------------------------------------------
// Host application objects (mirrors vst3_windows.rs deep-hosting
// rules): a real IHostApplication whose createInstance vends
// IMessage / IAttributeList, plus IPlugInterfaceSupport. Passing a
// null host context to IComponent/IEditController::initialize (the
// old Linux behaviour) silently breaks separated
// processor/controller communication: plug-ins allocate their
// IConnectionPoint messages through the host, so with no host the
// editor can never talk to its processor. The only platform
// difference from Windows is the C calling convention. Refcounts
// are atomic here (host objects are touched from both the audio
// and editor threads); the ABI is unchanged.
// ---------------------------------------------------------------------------

// Deep-hosting IIDs (SDK 3.8 interface inventory, verified
// 2026-12-14; same values as vst3_windows.rs).
fn iid_iplugin_factory3() -> Tuid { guid_bytes(0x4555A2AB, 0xC123, 0x4E57, [0x9B, 0x12, 0x29, 0x10, 0x36, 0x87, 0x89, 0x31]) }
fn iid_ihost_application() -> Tuid { guid_bytes(0x58E595CC, 0xDB2D, 0x4969, [0x8B, 0x6A, 0xAF, 0x8C, 0x36, 0xA6, 0x64, 0xE5]) }
fn iid_imessage() -> Tuid { guid_bytes(0x936F033B, 0xC6C0, 0x47DB, [0xBB, 0x08, 0x82, 0xF8, 0x13, 0xC1, 0xE6, 0x13]) }
fn iid_iattribute_list() -> Tuid { guid_bytes(0x1E5F0AEB, 0xCC7F, 0x4533, [0xA2, 0x54, 0x40, 0x11, 0x38, 0xAD, 0x5E, 0xE4]) }
fn iid_iconnection_point() -> Tuid { guid_bytes(0x70A4156F, 0x6E6E, 0x4026, [0x98, 0x91, 0x48, 0xBF, 0xAA, 0x60, 0xD8, 0xD1]) }
fn iid_iplug_interface_support() -> Tuid { guid_bytes(0x4FB58B9E, 0x9EAA, 0x4E0F, [0xAB, 0x36, 0x1C, 0x1C, 0xCC, 0xB5, 0x6F, 0xEA]) }

#[repr(C)]
struct IHostApplicationVTable {
    unknown: FUnknownVTable,
    get_name: unsafe extern "C" fn(*mut c_void, *mut u16) -> Tresult,
    create_instance:
        unsafe extern "C" fn(*mut c_void, *const Tuid, *const Tuid, *mut *mut c_void) -> Tresult,
}
#[repr(C)]
struct IPlugInterfaceSupportVTable {
    unknown: FUnknownVTable,
    is_plug_interface_supported: unsafe extern "C" fn(*mut c_void, *const Tuid) -> Tresult,
}
#[repr(C)]
struct HostApplication {
    vtable: *const IHostApplicationVTable,
    support_vtable: *const IPlugInterfaceSupportVTable,
    ref_count: std::sync::atomic::AtomicU32,
}

unsafe extern "C" fn host_qi(
    this: *mut c_void,
    iid: *const Tuid,
    out: *mut *mut c_void,
) -> Tresult {
    if iid.is_null() || out.is_null() {
        return 2; // kInvalidArgument
    }
    let iid = &*iid;
    if *iid == iid_funknown() || *iid == iid_ihost_application() {
        *out = this;
        host_add_ref(this);
        K_RESULT_OK
    } else if *iid == iid_iplug_interface_support() {
        // Support sub-object: second vtable field of HostApplication.
        *out = (this as *mut u8)
            .add(std::mem::offset_of!(HostApplication, support_vtable))
            as *mut c_void;
        host_add_ref(this);
        K_RESULT_OK
    } else {
        *out = std::ptr::null_mut();
        -1 // kNoInterface
    }
}
unsafe extern "C" fn host_add_ref(this: *mut c_void) -> u32 {
    (*(this as *const HostApplication))
        .ref_count
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        + 1
}
unsafe extern "C" fn host_release(this: *mut c_void) -> u32 {
    let count = (*(this as *const HostApplication))
        .ref_count
        .fetch_sub(1, std::sync::atomic::Ordering::SeqCst)
        - 1;
    if count == 0 {
        drop(Box::from_raw(this as *mut HostApplication));
    }
    count
}
// Support sub-object thunks: adjust back to the HostApplication base.
unsafe extern "C" fn support_qi(
    this: *mut c_void,
    iid: *const Tuid,
    out: *mut *mut c_void,
) -> Tresult {
    host_qi(
        (this as *mut u8).sub(std::mem::offset_of!(HostApplication, support_vtable))
            as *mut c_void,
        iid,
        out,
    )
}
unsafe extern "C" fn support_add_ref(this: *mut c_void) -> u32 {
    host_add_ref(
        (this as *mut u8).sub(std::mem::offset_of!(HostApplication, support_vtable))
            as *mut c_void,
    )
}
unsafe extern "C" fn support_release(this: *mut c_void) -> u32 {
    host_release(
        (this as *mut u8).sub(std::mem::offset_of!(HostApplication, support_vtable))
            as *mut c_void,
    )
}
unsafe extern "C" fn host_get_name(_this: *mut c_void, name: *mut u16) -> Tresult {
    if name.is_null() {
        return 2; // kInvalidArgument
    }
    for (index, unit) in "Fluxer Studio".encode_utf16().chain(std::iter::once(0)).enumerate() {
        *name.add(index) = unit;
    }
    K_RESULT_OK
}
unsafe extern "C" fn host_create_instance(
    _this: *mut c_void,
    cid: *const Tuid,
    iid: *const Tuid,
    obj: *mut *mut c_void,
) -> Tresult {
    if cid.is_null() || iid.is_null() || obj.is_null() {
        return 2; // kInvalidArgument
    }
    let (cid, iid) = (&*cid, &*iid);
    *obj = std::ptr::null_mut();
    if *cid == iid_imessage() && (*iid == iid_imessage() || *iid == iid_funknown()) {
        *obj = host_message();
        return K_RESULT_OK;
    }
    if *cid == iid_iattribute_list()
        && (*iid == iid_iattribute_list() || *iid == iid_funknown())
    {
        *obj = host_attribute_list();
        return K_RESULT_OK;
    }
    -1 // kNoInterface: unknown class or mismatched interface
}
unsafe extern "C" fn support_is_supported(_this: *mut c_void, iid: *const Tuid) -> Tresult {
    if iid.is_null() {
        return 1; // kResultFalse
    }
    let iid = &*iid;
    // Only what this host context can actually hand out via QI or
    // createInstance; claiming more makes plug-ins take paths that
    // then fail.
    let supported = [
        iid_ihost_application(),
        iid_iplug_interface_support(),
        iid_imessage(),
        iid_iattribute_list(),
    ];
    if supported.contains(iid) { K_RESULT_OK } else { 1 } // kResultFalse
}
static HOST_VTABLE: IHostApplicationVTable = IHostApplicationVTable {
    unknown: FUnknownVTable {
        query_interface: host_qi,
        add_ref: host_add_ref,
        release: host_release,
    },
    get_name: host_get_name,
    create_instance: host_create_instance,
};
static SUPPORT_VTABLE: IPlugInterfaceSupportVTable = IPlugInterfaceSupportVTable {
    unknown: FUnknownVTable {
        query_interface: support_qi,
        add_ref: support_add_ref,
        release: support_release,
    },
    is_plug_interface_supported: support_is_supported,
};
fn host_application() -> *mut c_void {
    Box::into_raw(Box::new(HostApplication {
        vtable: &HOST_VTABLE,
        support_vtable: &SUPPORT_VTABLE,
        ref_count: std::sync::atomic::AtomicU32::new(1),
    })) as *mut c_void
}

/// Call a component/controller `initialize` with the host context.
/// The host must never be null: a null context is exactly the old
/// Linux bug this port fixes, so it is asserted in debug builds
/// and covered by mock tests.
unsafe fn initialize_with_host(
    initialize: unsafe extern "C" fn(*mut c_void, *mut c_void) -> Tresult,
    object: *mut c_void,
    host: *mut c_void,
) -> Tresult {
    debug_assert!(!host.is_null(), "initialize host context must not be null");
    initialize(object, host)
}

// IAttributeList: typed key/value store carried by IMessage.
enum AttrValue {
    Int(i64),
    Float(f64),
    Text(Vec<u16>),
    Binary(Vec<u8>),
}
#[repr(C)]
struct IAttributeListVTable {
    unknown: FUnknownVTable,
    set_int: unsafe extern "C" fn(*mut c_void, *const c_char, i64) -> Tresult,
    get_int: unsafe extern "C" fn(*mut c_void, *const c_char, *mut i64) -> Tresult,
    set_float: unsafe extern "C" fn(*mut c_void, *const c_char, f64) -> Tresult,
    get_float: unsafe extern "C" fn(*mut c_void, *const c_char, *mut f64) -> Tresult,
    set_string: unsafe extern "C" fn(*mut c_void, *const c_char, *const u16) -> Tresult,
    get_string: unsafe extern "C" fn(*mut c_void, *const c_char, *mut u16, u32) -> Tresult,
    set_binary: unsafe extern "C" fn(*mut c_void, *const c_char, *const c_void, u32) -> Tresult,
    get_binary:
        unsafe extern "C" fn(*mut c_void, *const c_char, *mut *const c_void, *mut u32) -> Tresult,
}
#[repr(C)]
struct HostAttributeList {
    vtable: *const IAttributeListVTable,
    ref_count: std::sync::atomic::AtomicU32,
    values: std::collections::HashMap<String, AttrValue>,
}

/// Attribute entries one list may hold. The list is
/// plug-in-driven (IMessage attributes): without a cap a
/// buggy/hostile plug-in inserts keys (or one huge binary)
/// until the engine OOMs. Replacing an existing key always
/// works; a new key past the cap fails explicitly.
const ATTR_MAX_ENTRIES: usize = 4096;

impl HostAttributeList {
    fn insert(&mut self, id: String, value: AttrValue) -> Tresult {
        if !self.values.contains_key(&id) && self.values.len() >= ATTR_MAX_ENTRIES {
            return 1; // kResultFalse
        }
        self.values.insert(id, value);
        K_RESULT_OK
    }
}
unsafe fn attr_id(id: *const c_char) -> Option<String> {
    if id.is_null() {
        return None;
    }
    let mut bytes = Vec::new();
    let mut cursor = id;
    while *cursor != 0 && bytes.len() < 256 {
        bytes.push(*cursor as u8);
        cursor = cursor.add(1);
    }
    Some(String::from_utf8_lossy(&bytes).into_owned())
}
unsafe extern "C" fn attr_qi(
    this: *mut c_void,
    iid: *const Tuid,
    out: *mut *mut c_void,
) -> Tresult {
    if iid.is_null() || out.is_null() {
        return 2; // kInvalidArgument
    }
    let iid = &*iid;
    if *iid == iid_funknown() || *iid == iid_iattribute_list() {
        *out = this;
        attr_add_ref(this);
        K_RESULT_OK
    } else {
        *out = std::ptr::null_mut();
        -1 // kNoInterface
    }
}
unsafe extern "C" fn attr_add_ref(this: *mut c_void) -> u32 {
    (*(this as *const HostAttributeList))
        .ref_count
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        + 1
}
unsafe extern "C" fn attr_release(this: *mut c_void) -> u32 {
    let count = (*(this as *const HostAttributeList))
        .ref_count
        .fetch_sub(1, std::sync::atomic::Ordering::SeqCst)
        - 1;
    if count == 0 {
        drop(Box::from_raw(this as *mut HostAttributeList));
    }
    count
}
unsafe extern "C" fn attr_set_int(this: *mut c_void, id: *const c_char, value: i64) -> Tresult {
    let Some(id) = attr_id(id) else { return 2 };
    (*(this as *mut HostAttributeList)).insert(id, AttrValue::Int(value))
}
unsafe extern "C" fn attr_get_int(
    this: *mut c_void,
    id: *const c_char,
    value: *mut i64,
) -> Tresult {
    let Some(id) = attr_id(id) else { return 2 };
    match (*(this as *const HostAttributeList)).values.get(&id) {
        Some(AttrValue::Int(found)) => {
            if !value.is_null() {
                *value = *found;
            }
            K_RESULT_OK
        }
        _ => 1, // kResultFalse: missing or wrong type
    }
}
unsafe extern "C" fn attr_set_float(
    this: *mut c_void,
    id: *const c_char,
    value: f64,
) -> Tresult {
    let Some(id) = attr_id(id) else { return 2 };
    (*(this as *mut HostAttributeList)).insert(id, AttrValue::Float(value))
}
unsafe extern "C" fn attr_get_float(
    this: *mut c_void,
    id: *const c_char,
    value: *mut f64,
) -> Tresult {
    let Some(id) = attr_id(id) else { return 2 };
    match (*(this as *const HostAttributeList)).values.get(&id) {
        Some(AttrValue::Float(found)) => {
            if !value.is_null() {
                *value = *found;
            }
            K_RESULT_OK
        }
        _ => 1,
    }
}
unsafe extern "C" fn attr_set_string(
    this: *mut c_void,
    id: *const c_char,
    value: *const u16,
) -> Tresult {
    let Some(id) = attr_id(id) else { return 2 };
    if value.is_null() {
        return 2;
    }
    let mut text = Vec::new();
    let mut cursor = value;
    while *cursor != 0 && text.len() < 8192 {
        text.push(*cursor);
        cursor = cursor.add(1);
    }
    (*(this as *mut HostAttributeList)).insert(id, AttrValue::Text(text))
}
unsafe extern "C" fn attr_get_string(
    this: *mut c_void,
    id: *const c_char,
    value: *mut u16,
    size: u32,
) -> Tresult {
    let Some(id) = attr_id(id) else { return 2 };
    match (*(this as *const HostAttributeList)).values.get(&id) {
        Some(AttrValue::Text(found)) => {
            if value.is_null() || size < 2 {
                return 2;
            }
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
unsafe extern "C" fn attr_set_binary(
    this: *mut c_void,
    id: *const c_char,
    data: *const c_void,
    size: u32,
) -> Tresult {
    let Some(id) = attr_id(id) else { return 2 };
    if data.is_null() && size > 0 {
        return 2;
    }
    // Reject before copying: an unbounded binary attribute is
    // a plug-in-driven allocation of up to 4 GiB. The state
    // ceiling is the engine's existing bound for plug-in
    // blobs; message attributes are far smaller in practice.
    if size as usize > crate::vst3::MAX_PLUGIN_STATE_BYTES {
        return 1; // kResultFalse
    }
    let bytes = if size == 0 {
        Vec::new()
    } else {
        std::slice::from_raw_parts(data as *const u8, size as usize).to_vec()
    };
    (*(this as *mut HostAttributeList)).insert(id, AttrValue::Binary(bytes))
}
unsafe extern "C" fn attr_get_binary(
    this: *mut c_void,
    id: *const c_char,
    data: *mut *const c_void,
    size: *mut u32,
) -> Tresult {
    let Some(id) = attr_id(id) else { return 2 };
    match (*(this as *const HostAttributeList)).values.get(&id) {
        Some(AttrValue::Binary(found)) => {
            if !data.is_null() {
                *data = found.as_ptr() as *const c_void;
            }
            if !size.is_null() {
                *size = found.len() as u32;
            }
            K_RESULT_OK
        }
        _ => 1,
    }
}
static ATTR_VTABLE: IAttributeListVTable = IAttributeListVTable {
    unknown: FUnknownVTable {
        query_interface: attr_qi,
        add_ref: attr_add_ref,
        release: attr_release,
    },
    set_int: attr_set_int,
    get_int: attr_get_int,
    set_float: attr_set_float,
    get_float: attr_get_float,
    set_string: attr_set_string,
    get_string: attr_get_string,
    set_binary: attr_set_binary,
    get_binary: attr_get_binary,
};
fn host_attribute_list() -> *mut c_void {
    Box::into_raw(Box::new(HostAttributeList {
        vtable: &ATTR_VTABLE,
        ref_count: std::sync::atomic::AtomicU32::new(1),
        values: std::collections::HashMap::new(),
    })) as *mut c_void
}

// IMessage: ID string + lazily created attribute list.
#[repr(C)]
struct IMessageVTable {
    unknown: FUnknownVTable,
    get_message_id: unsafe extern "C" fn(*mut c_void) -> *const c_char,
    set_message_id: unsafe extern "C" fn(*mut c_void, *const c_char),
    get_attributes: unsafe extern "C" fn(*mut c_void) -> *mut c_void,
}
#[repr(C)]
struct HostMessage {
    vtable: *const IMessageVTable,
    ref_count: std::sync::atomic::AtomicU32,
    message_id: Vec<u8>, // NUL-terminated
    attributes: *mut c_void,
}
unsafe extern "C" fn message_qi(
    this: *mut c_void,
    iid: *const Tuid,
    out: *mut *mut c_void,
) -> Tresult {
    if iid.is_null() || out.is_null() {
        return 2; // kInvalidArgument
    }
    let iid = &*iid;
    if *iid == iid_funknown() || *iid == iid_imessage() {
        *out = this;
        message_add_ref(this);
        K_RESULT_OK
    } else {
        *out = std::ptr::null_mut();
        -1 // kNoInterface
    }
}
unsafe extern "C" fn message_add_ref(this: *mut c_void) -> u32 {
    (*(this as *const HostMessage))
        .ref_count
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        + 1
}
unsafe extern "C" fn message_release(this: *mut c_void) -> u32 {
    let message = &mut *(this as *mut HostMessage);
    let count = message
        .ref_count
        .fetch_sub(1, std::sync::atomic::Ordering::SeqCst)
        - 1;
    if count == 0 {
        if !message.attributes.is_null() {
            release(message.attributes);
        }
        drop(Box::from_raw(this as *mut HostMessage));
    }
    count
}
unsafe extern "C" fn message_get_id(this: *mut c_void) -> *const c_char {
    (*(this as *const HostMessage)).message_id.as_ptr() as *const c_char
}
unsafe extern "C" fn message_set_id(this: *mut c_void, id: *const c_char) {
    let message = &mut *(this as *mut HostMessage);
    message.message_id = match attr_id(id) {
        Some(text) => {
            let mut bytes = text.into_bytes();
            bytes.push(0);
            bytes
        }
        None => vec![0],
    };
}
unsafe extern "C" fn message_get_attributes(this: *mut c_void) -> *mut c_void {
    let message = &mut *(this as *mut HostMessage);
    if message.attributes.is_null() {
        message.attributes = host_attribute_list();
    }
    message.attributes
}
static MESSAGE_VTABLE: IMessageVTable = IMessageVTable {
    unknown: FUnknownVTable {
        query_interface: message_qi,
        add_ref: message_add_ref,
        release: message_release,
    },
    get_message_id: message_get_id,
    set_message_id: message_set_id,
    get_attributes: message_get_attributes,
};
fn host_message() -> *mut c_void {
    Box::into_raw(Box::new(HostMessage {
        vtable: &MESSAGE_VTABLE,
        ref_count: std::sync::atomic::AtomicU32::new(1),
        message_id: vec![0],
        attributes: std::ptr::null_mut(),
    })) as *mut c_void
}

// IConnectionPoint vtable (plug-in side; the host connects the
// separated processor/controller halves through it).
#[repr(C)]
struct IConnectionPointVTable {
    unknown: FUnknownVTable,
    connect: unsafe extern "C" fn(*mut c_void, *mut c_void) -> Tresult,
    disconnect: unsafe extern "C" fn(*mut c_void, *mut c_void) -> Tresult,
    notify: unsafe extern "C" fn(*mut c_void, *mut c_void) -> Tresult,
}

// IPluginFactory3: setHostContext must run before class
// enumeration (shell modules append controller classes
// afterwards; indices shift). Only the vtable layout is needed:
// getClassInfo2/getClassInfoUnicode are never called here.
#[repr(C)]
struct IPluginFactory2VTable {
    factory: IPluginFactoryVTable,
    get_class_info2: unsafe extern "C" fn(*mut c_void, i32, *mut c_void) -> Tresult,
}
#[repr(C)]
struct IPluginFactory3VTable {
    factory2: IPluginFactory2VTable,
    get_class_info_unicode: unsafe extern "C" fn(*mut c_void, i32, *mut c_void) -> Tresult,
    set_host_context: unsafe extern "C" fn(*mut c_void, *mut c_void) -> Tresult,
}

// ---------------------------------------------------------------------
// Empty IEventList for ProcessData; the ProcessContext itself
// is built by the shared crate::vst3::process_context_at.
// Passing null event lists / a null process context is legal on
// paper, but real plug-ins dereference them:
// tempo-synced effects (delays, LFOs, gates) read
// processContext->tempo / projectTimeMusic every block and
// return failure (or crash) when it is null, and event-aware
// plug-ins call inputEvents->getEventCount() unconditionally.
// This host sends no MIDI/note events, so both lists are empty;
// output events a plug-in adds are accepted and discarded.
//
// Unlike the Windows host's heap objects, these live embedded in
// LinuxPlugin and are reset, never reallocated, per block (same
// pooling discipline as ParameterChanges below): addRef/release
// never free them, so a plug-in that over-releases cannot cause
// a use-after-free on the next block.
// ---------------------------------------------------------------------

fn iid_ievent_list() -> Tuid {
    // IEventList: 3A2C4214-346E-4527-B752-6E2FB0E73F5B
    guid_bytes(0x3A2C4214, 0x346E, 0x4527, [0xB7, 0x52, 0x6E, 0x2F, 0xB0, 0xE7, 0x3F, 0x5B])
}

#[repr(C)]
struct IEventListVTable {
    unknown: FUnknownVTable,
    get_event_count: unsafe extern "C" fn(*mut c_void) -> i32,
    get_event: unsafe extern "C" fn(*mut c_void, i32, *mut c_void) -> Tresult,
    add_event: unsafe extern "C" fn(*mut c_void, *mut c_void) -> Tresult,
}

#[repr(C)]
struct EmptyEventList {
    vtable: *const IEventListVTable,
    ref_count: std::sync::atomic::AtomicU32,
}

impl EmptyEventList {
    fn new() -> Self {
        EmptyEventList {
            vtable: &EVENTS_VTABLE,
            ref_count: std::sync::atomic::AtomicU32::new(1),
        }
    }
    fn reset(&mut self) {
        self.ref_count
            .store(1, std::sync::atomic::Ordering::SeqCst);
    }
    fn as_ptr(&mut self) -> *mut c_void {
        self as *mut EmptyEventList as *mut c_void
    }
}

unsafe extern "C" fn events_qi(
    this: *mut c_void,
    iid: *const Tuid,
    out: *mut *mut c_void,
) -> Tresult {
    if iid.is_null() || out.is_null() {
        return 2; // kInvalidArgument
    }
    let iid = &*iid;
    if *iid == iid_funknown() || *iid == iid_ievent_list() {
        *out = this;
        events_add_ref(this);
        K_RESULT_OK
    } else {
        *out = std::ptr::null_mut();
        -1 // kNoInterface
    }
}
unsafe extern "C" fn events_add_ref(this: *mut c_void) -> u32 {
    (*(this as *const EmptyEventList))
        .ref_count
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        + 1
}
unsafe extern "C" fn events_release(this: *mut c_void) -> u32 {
    // Host-owned and reused next block: never frees.
    pooled_release(&(*(this as *const EmptyEventList)).ref_count)
}
unsafe extern "C" fn events_count(_this: *mut c_void) -> i32 {
    0
}
unsafe extern "C" fn events_get(
    _this: *mut c_void,
    _index: i32,
    _event: *mut c_void,
) -> Tresult {
    1 // kResultFalse: the list is always empty
}
unsafe extern "C" fn events_add(_this: *mut c_void, _event: *mut c_void) -> Tresult {
    // Accepted and discarded: this host routes no output events.
    K_RESULT_OK
}
static EVENTS_VTABLE: IEventListVTable = IEventListVTable {
    unknown: FUnknownVTable {
        query_interface: events_qi,
        add_ref: events_add_ref,
        release: events_release,
    },
    get_event_count: events_count,
    get_event: events_get,
    add_event: events_add,
};

// ---------------------------------------------------------------------
// IParameterChanges / IParamValueQueue, reusable across blocks.
//
// Both hosts pool these objects (the Windows host mirrors this
// design in WindowsPlugin). Here both objects live in
// LinuxPlugin and are reset, never reallocated, in steady
// state: queue objects are pooled (active count resets,
// overflow capacity is retained), points are inline up to
// PARAM_POINTS_INLINE, and the queues Vec is pre-reserved. A block
// whose distinct-parameter count exceeds every previous block (or
// the pre-reserve) may grow the pool once; that capacity is then
// retained, so allocation is bounded by the peak, not per block.
// The objects are host-owned and only valid during process(), per
// the SDK contract; addRef/release therefore never free them.
// ---------------------------------------------------------------------

const PARAM_CHANGES_PREALLOC: usize = 256;
const PARAM_POINTS_INLINE: usize = 4;
/// Points one queue may hold in a block. The host adds one
/// point per queued edit; the output queue is plug-in-driven,
/// and a buggy/hostile plug-in calling addPoint in a loop
/// otherwise grows the overflow Vec without bound on the
/// audio thread (allocation + OOM inside process()). A block
/// is 240 frames, so 4096 points per parameter is far past
/// any sample-accurate automation density.
const PARAM_POINTS_CAP: usize = 4096;

#[repr(C)]
struct IParamValueQueueVTable {
    unknown: FUnknownVTable,
    get_parameter_id: unsafe extern "C" fn(*mut c_void) -> u32,
    get_point_count: unsafe extern "C" fn(*mut c_void) -> i32,
    get_point: unsafe extern "C" fn(*mut c_void, i32, *mut i32, *mut f64) -> Tresult,
    add_point: unsafe extern "C" fn(*mut c_void, i32, f64, *mut i32) -> Tresult,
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
    /// Index of the added point, or None past PARAM_POINTS_CAP
    /// (the queue is unchanged then; see the cap's note).
    fn add_point(&mut self, offset: i32, value: f64) -> Option<i32> {
        if self.point_count >= PARAM_POINTS_CAP {
            return None;
        }
        let index = self.point_count;
        if index < PARAM_POINTS_INLINE {
            self.points[index] = (offset, value);
        } else {
            self.overflow.push((offset, value));
        }
        self.point_count += 1;
        Some(index as i32)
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

unsafe extern "C" fn queue_qi(this: *mut c_void, iid: *const Tuid, out: *mut *mut c_void) -> Tresult {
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
unsafe extern "C" fn queue_add_ref(this: *mut c_void) -> u32 {
    (*(this as *const ParamValueQueue))
        .ref_count
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        + 1
}
unsafe extern "C" fn queue_release(this: *mut c_void) -> u32 {
    // Pool-owned: never frees (see module comment above).
    pooled_release(&(*(this as *const ParamValueQueue)).ref_count)
}
unsafe extern "C" fn queue_get_id(this: *mut c_void) -> u32 {
    (*(this as *const ParamValueQueue)).parameter_id
}
unsafe extern "C" fn queue_get_count(this: *mut c_void) -> i32 {
    (*(this as *const ParamValueQueue)).point_count as i32
}
unsafe extern "C" fn queue_get_point(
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
unsafe extern "C" fn queue_add_point(
    this: *mut c_void,
    offset: i32,
    value: f64,
    index: *mut i32,
) -> Tresult {
    match (*(this as *mut ParamValueQueue)).add_point(offset, value) {
        Some(added) => {
            if !index.is_null() {
                *index = added;
            }
            K_RESULT_OK
        }
        // Past the cap: explicit failure, queue unchanged, so
        // the plug-in cannot grow host memory from process().
        None => 1, // kResultFalse
    }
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
    get_parameter_count: unsafe extern "C" fn(*mut c_void) -> i32,
    get_parameter_data: unsafe extern "C" fn(*mut c_void, i32) -> *mut c_void,
    add_parameter_data:
        unsafe extern "C" fn(*mut c_void, *const u32, *mut i32) -> *mut c_void,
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

unsafe extern "C" fn changes_qi(this: *mut c_void, iid: *const Tuid, out: *mut *mut c_void) -> Tresult {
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
unsafe extern "C" fn changes_add_ref(this: *mut c_void) -> u32 {
    (*(this as *const ParameterChanges))
        .ref_count
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        + 1
}
unsafe extern "C" fn changes_release(this: *mut c_void) -> u32 {
    // Host-owned and reused next block: never frees.
    pooled_release(&(*(this as *const ParameterChanges)).ref_count)
}
unsafe extern "C" fn changes_get_count(this: *mut c_void) -> i32 {
    (*(this as *const ParameterChanges)).active as i32
}
unsafe extern "C" fn changes_get_data(this: *mut c_void, index: i32) -> *mut c_void {
    let Ok(index) = usize::try_from(index) else {
        return std::ptr::null_mut();
    };
    let changes = &mut *(this as *mut ParameterChanges);
    if index >= changes.active {
        return std::ptr::null_mut();
    }
    &mut changes.queues[index] as *mut ParamValueQueue as *mut c_void
}
unsafe extern "C" fn changes_add_data(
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

fn c_string(chars: &[c_char]) -> String {
    let bytes: Vec<u8> = chars.iter().take_while(|c| **c != 0).map(|c| *c as u8).collect();
    String::from_utf8_lossy(&bytes).into_owned()
}

fn tuid_to_hex(tuid: &Tuid) -> String {
    tuid.iter().map(|b| format!("{b:02X}")).collect()
}

/// Resolve a user-supplied plugin path to the shared object to
/// dlopen. Accepted shapes:
/// - a bundle directory: Contents/x86_64-linux/*.so inside it
///   (aarch64-linux on arm64; the other arch dir is also probed so a
///   wrong-arch bundle fails at dlopen with a clear loader error
///   rather than "not found");
/// - a plain file: *.so, or a *.vst3 file that is itself the ELF
///   shared object (some vendors ship the bare binary with the
///   .vst3 extension on Linux).
/// A directory without a Contents layout falls back to a *.so /
/// *.vst3 file directly inside it. Entries are sorted so the choice
/// is deterministic when a bundle contains several files.
fn resolve_bundle_so(path: &str) -> String {
    let candidate = std::path::Path::new(path);
    if candidate.is_dir() {
        #[cfg(target_arch = "aarch64")]
        let arches = ["aarch64-linux", "x86_64-linux"];
        #[cfg(not(target_arch = "aarch64"))]
        let arches = ["x86_64-linux", "aarch64-linux"];
        for arch in arches {
            let contents = candidate.join("Contents").join(arch);
            if let Some(found) = first_shared_object(&contents) {
                return found;
            }
        }
        if let Some(found) = first_shared_object(candidate) {
            return found;
        }
    }
    path.to_string()
}

fn first_shared_object(dir: &std::path::Path) -> Option<String> {
    let mut matches: Vec<std::path::PathBuf> = std::fs::read_dir(dir)
        .ok()?
        .flatten()
        .map(|entry| entry.path())
        .filter(|entry_path| {
            entry_path.is_file()
                && entry_path
                    .extension()
                    .map(|e| e == "so" || e == "vst3")
                    .unwrap_or(false)
        })
        .collect();
    matches.sort();
    matches
        .first()
        .map(|entry_path| entry_path.to_string_lossy().into_owned())
}

type ModuleEntryFn = unsafe extern "C" fn(*mut c_void) -> bool;
type ModuleExitFn = unsafe extern "C" fn() -> bool;

struct Factory {
    handle: *mut c_void,
    factory: *mut c_void,
    /// IHostApplication handed to setHostContext and to
    /// component/controller initialize. Owned here until a
    /// successful load transfers it to EditorShared (which
    /// releases it after the factory, before ModuleExit).
    host: *mut c_void,
    /// setHostContext outcome, reported in scan/load events
    /// (mirrors the Windows hostContext diagnostic).
    host_context: String,
    module_exit: Option<ModuleExitFn>,
}

impl Factory {
    /// Release the factory, run ModuleExit (if ModuleEntry ran) and
    /// dlclose, in that order. Consumes the factory so it cannot be
    /// unloaded twice.
    fn unload(self) {
        unsafe {
            release(self.factory);
            release(self.host);
            if let Some(module_exit) = self.module_exit {
                let _ = module_exit();
            }
            if !self.handle.is_null() {
                let _ = dlclose(self.handle);
            }
        }
    }
}

fn load_factory(path: &str) -> Result<Factory, String> {
    let so_path = resolve_bundle_so(path);
    let c_path = CString::new(so_path.clone())
        .map_err(|_| format!("plugin path contains a NUL byte: {so_path}"))?;
    unsafe {
        let _ = dlerror(); // clear any stale error
        let handle = dlopen(c_path.as_ptr(), RTLD_NOW | RTLD_LOCAL);
        if handle.is_null() {
            return Err(format!("dlopen failed for {so_path}: {}", take_dlerror()));
        }
        // Linux modules may export ModuleEntry/ModuleExit (the SDK's
        // linuxmain). ModuleEntry receives the dlopen handle; a false
        // return means the module refused to initialise.
        let mut module_exit: Option<ModuleExitFn> = None;
        if let Some(entry) = lookup_symbol(handle, "ModuleEntry") {
            let module_entry: ModuleEntryFn = std::mem::transmute(entry);
            if !module_entry(handle) {
                let _ = dlclose(handle);
                return Err(format!("ModuleEntry returned false for {so_path}"));
            }
            if let Some(exit) = lookup_symbol(handle, "ModuleExit") {
                module_exit = Some(std::mem::transmute(exit));
            }
        }
        let get_factory = match lookup_symbol(handle, "GetPluginFactory") {
            Some(symbol) => {
                let get_factory: unsafe extern "C" fn() -> *mut c_void =
                    std::mem::transmute(symbol);
                get_factory
            }
            None => {
                if let Some(exit) = module_exit {
                    let _ = exit();
                }
                let _ = dlclose(handle);
                return Err(format!(
                    "GetPluginFactory export not found in {so_path} (not a VST3 module?)"
                ));
            }
        };
        let factory = get_factory();
        if factory.is_null() {
            if let Some(exit) = module_exit {
                let _ = exit();
            }
            let _ = dlclose(handle);
            return Err("GetPluginFactory returned null".into());
        }
        // Verify it really is an IPluginFactory (mirrors Windows:
        // if queryInterface fails, keep the raw pointer rather than
        // failing the slot outright).
        let factory = match query_interface(factory, &factory_iid()) {
            Some(queried) => {
                release(factory);
                queried
            }
            None => factory,
        };
        // Host context BEFORE any class enumeration/resolution:
        // shell modules append edit-controller classes after
        // setHostContext and every index shifts, so resolving by
        // a pre-context index loads the wrong plug-in (mirrors
        // vst3_windows.rs).
        let host = host_application();
        let host_context = if let Some(factory3) =
            query_interface(factory, &iid_iplugin_factory3())
        {
            let vtable = &**(factory3 as *const *const IPluginFactory3VTable);
            let result = (vtable.set_host_context)(factory3, host);
            release(factory3);
            format!("IPluginFactory3::setHostContext result={result}")
        } else {
            "IPluginFactory3 unavailable; setHostContext not called".to_string()
        };
        Ok(Factory { handle, factory, host, host_context, module_exit })
    }
}

fn factory_classes(factory: &Factory) -> Vec<PClassInfo> {
    unsafe {
        let vtable = &**(factory.factory as *const *const IPluginFactoryVTable);
        let count = (vtable.count_classes)(factory.factory);
        let mut classes = Vec::new();
        for index in 0..count.clamp(0, crate::vst3::MAX_PLUGIN_CLASSES) {
            let mut info = PClassInfo { cid: [0; 16], cardinality: 0, category: [0; 32], name: [0; 64] };
            if (vtable.get_class_info)(factory.factory, index, &mut info) == K_RESULT_OK {
                classes.push(info);
            }
        }
        classes
    }
}

pub fn scan_plugin(path: &str) -> Result<serde_json::Value, String> {
    // Enumerate ALL classes in the module, same JSON shape as the
    // Windows scan. A shell module containing many plugins is
    // expanded by Electron into one selectable entry per contained
    // plugin (name + classId).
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
    let host_context = factory.host_context.clone();
    factory.unload();
    Ok(serde_json::json!({
        "hostContext": host_context,
        "path": path,
        "moduleName": module_name,
        "isWaveShell": is_waveshell,
        "classes": classes,
    }))
}

/// Editor/controller state shared with the dedicated editor thread,
/// which owns the X11 window and its event pump (mirrors the Windows
/// editor thread owning the HWND; the audio loop never blocks on
/// editor creation or plugin GUI code).
pub struct EditorShared {
    factory: *mut c_void,
    /// IHostApplication for controller initialize; owned here
    /// for the plug-in's whole life, released in Drop after the
    /// factory (mirrors vst3_windows.rs).
    host: *mut c_void,
    component: *mut c_void,
    controller: *mut c_void,
    /// IConnectionPoint halves of a separated
    /// processor/controller, connected in ensure_controller and
    /// disconnected in Drop before either half terminates.
    component_connection: *mut c_void,
    controller_connection: *mut c_void,
    /// Controller is a separate object from the component
    /// (its initialize/terminate are its own; a combined
    /// controller terminates once, with the component).
    controller_separated: bool,
    view: *mut c_void,
    editor_window: Option<u64>,
    handler: *mut c_void,
    name: String,
    slot_id: String,
    /// Restored controller state, applied when the controller
    /// is created and preserved verbatim in captures until then.
    controller_state: Vec<u8>,
    /// Editor window attached and visible (editor-opened sent).
    editor_open: bool,
    // Desired always-on-top / remembered position deliberately
    // do NOT live here: this Mutex is held across vendor GUI
    // creation (ensure_controller / createView / attached), so
    // anything the audio loop must record while creation hangs
    // lives in lock-free fields on LinuxPlugin instead.
}

// COM pointers are only dereferenced under the shared Mutex or on
// the editor thread that owns the view.
unsafe impl Send for EditorShared {}

pub struct LinuxPlugin {
    handle: *mut c_void,
    factory: *mut c_void,
    module_exit: Option<ModuleExitFn>,
    component: *mut c_void,
    processor: *mut c_void,
    editor: std::sync::Arc<std::sync::Mutex<EditorShared>>,
    editor_thread: Option<std::thread::JoinHandle<()>>,
    /// Completion signal from the editor thread, so Drop can
    /// bound its join (a hung vendor GUI must not stall the
    /// audio loop forever; mirrors the Windows 3 s ack).
    editor_done_rx: Option<std::sync::mpsc::Receiver<()>>,
    /// When the current editor-open attempt spawned its thread;
    /// a retry past EDITOR_OPEN_TIMEOUT_SECS answers with the
    /// named editor-open-timeout failure (Electron owns the
    /// deadline that first surfaces it).
    editor_open_started: Option<std::time::Instant>,
    /// Desired always-on-top state (EWMH _NET_WM_STATE_ABOVE).
    /// Recorded lock-free by set_always_on_top / open_editor;
    /// the editor thread's pump applies any change to the open
    /// window via a _NET_WM_STATE client message, so no Xlib
    /// call happens off that thread.
    desired_always_on_top: std::sync::Arc<std::sync::atomic::AtomicBool>,
    /// Remembered editor position for the next window creation
    /// (per slot, persisted by Electron from editor-closed
    /// x/y). Its own tiny Mutex, never held across vendor
    /// calls, so recording it cannot block on a hung editor.
    desired_position: std::sync::Arc<std::sync::Mutex<Option<(i32, i32)>>>,
    editor_close: std::sync::Arc<std::sync::atomic::AtomicBool>,
    restart_flags: std::sync::Arc<std::sync::atomic::AtomicI32>,
    /// Editor performEdit queue (editor thread writes, audio
    /// thread drains). Shared with the ComponentHandler.
    param_edits: std::sync::Arc<std::sync::Mutex<Vec<(u32, f64)>>>,
    /// Spare edit buffer swapped with the queue at drain time,
    /// so neither side allocates in steady state.
    drained_edits: Vec<(u32, f64)>,
    /// Reusable ProcessData parameter-change objects.
    input_changes: ParameterChanges,
    output_changes: ParameterChanges,
    /// Empty ProcessData event lists (never null; see
    /// EmptyEventList above).
    input_events: EmptyEventList,
    output_events: EmptyEventList,
    /// Samples processed since load, reported as the
    /// ProcessContext project time so tempo-synced plug-ins
    /// see time advancing instead of a frozen/null transport.
    process_samples: i64,
    state_dirty: std::sync::Arc<std::sync::atomic::AtomicBool>,
    state_capture_requested: std::sync::Arc<std::sync::atomic::AtomicBool>,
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
    /// Test-only behaviour for the null-processor dummy, so chain
    /// tests can run a known wet signal (gain / polarity flip /
    /// process failure) through the real process_chain. Real
    /// loads never set it and never have a null processor.
    #[cfg(test)]
    test_process: Option<fn(&mut [f32]) -> bool>,
}

// Plugin objects are only touched under the chain Mutex / audio thread.
unsafe impl Send for LinuxPlugin {}

const MAX_BLOCK: usize = 4096;
/// Aux output channels with a distinct scratch buffer; beyond
/// this they share the last slot (discarded either way).
const AUX_OUT_CHANNELS: usize = 64;
const K_AUDIO: i32 = 0;
const K_INPUT: i32 = 0;
const K_OUTPUT: i32 = 1;
const SPEAKER_STEREO: u64 = 0x3; // kSpeakerL | kSpeakerR
const SPEAKER_MONO: u64 = 0x4; // kSpeakerC

pub fn load_plugin(slot: &SlotConfig) -> Result<LoadedPlugin, String> {
    let factory = load_factory(&slot.path)?;
    let classes = factory_classes(&factory);
    let audio_classes: Vec<&PClassInfo> = classes
        .iter()
        .filter(|info| c_string(&info.category).contains("Audio Module Class"))
        .collect();
    // A slot pinned to a classId must instantiate exactly that
    // class. Falling back to the first class would silently load a
    // different plugin, so a missing classId is a load failure
    // (its track silenced, call continues). Old profiles without a
    // classId keep first-class behaviour.
    let chosen = match &slot.class_id {
        Some(class_id) => match audio_classes
            .iter()
            .find(|info| class_id.eq_ignore_ascii_case(&tuid_to_hex(&info.cid)))
            .copied()
        {
            Some(chosen) => chosen,
            None => {
                let error =
                    format!("classId {class_id} not found in {} (module contents changed?)", slot.path);
                factory.unload();
                return Err(error);
            }
        },
        None => match audio_classes.first().copied() {
            Some(chosen) => chosen,
            None => {
                let error = format!("no Audio Module Class in {}", slot.path);
                factory.unload();
                return Err(error);
            }
        },
    };
    let class_id = tuid_to_hex(&chosen.cid);
    let chosen_cid = chosen.cid;
    let name = if slot.name.is_empty() { c_string(&chosen.name) } else { slot.name.clone() };

    unsafe {
        let factory_vtable = &**(factory.factory as *const *const IPluginFactoryVTable);
        let mut component: *mut c_void = std::ptr::null_mut();
        let result = (factory_vtable.create_instance)(
            factory.factory,
            &chosen_cid,
            &iid_icomponent(),
            &mut component,
        );
        if result != K_RESULT_OK || component.is_null() {
            factory.unload();
            return Err(format!("createInstance(IComponent) failed ({result})"));
        }
        // From here on, failures must terminate/release the component
        // before unloading the module. terminate is only called once
        // initialize has succeeded (mirrors vst3_windows.rs).
        let fail = |component: *mut c_void,
                    processor: *mut c_void,
                    factory: Factory,
                    terminate: bool,
                    message: &str|
         -> String {
            if terminate {
                let component_vtable = &**(component as *const *const IComponentVTable);
                let _ = (component_vtable.terminate)(component);
            }
            release(processor);
            release(component);
            factory.unload();
            message.to_string()
        };
        let component_vtable = &**(component as *const *const IComponentVTable);
        // Same host context as setHostContext/controller, never
        // null (mirrors vst3_windows.rs).
        if initialize_with_host(component_vtable.initialize, component, factory.host)
            != K_RESULT_OK
        {
            return Err(fail(
                component,
                std::ptr::null_mut(),
                factory,
                false,
                "IComponent::initialize failed",
            ));
        }
        let processor = match query_interface(component, &iid_iaudio_processor()) {
            Some(processor) => processor,
            None => {
                return Err(fail(
                    component,
                    std::ptr::null_mut(),
                    factory,
                    true,
                    "plugin has no IAudioProcessor",
                ));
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
            return Err(fail(
                component,
                processor,
                factory,
                true,
                &format!(
                    "plugin audio bus counts unusable (none, or past the sane ceiling) \
                     inputBuses={input_buses} outputBuses={output_buses} (stage=bus-count)"
                ),
            ));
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
        let try_arrangement = |arrangement_value: u64| -> bool {
            // One arrangement entry per bus (main + aux/sidechain).
            let mut in_arr = vec![arrangement_value; input_buses.max(0) as usize];
            let mut out_arr = vec![arrangement_value; output_buses.max(0) as usize];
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
        // Main-bus activation failure is a load failure, never
        // ignored: processing a bus the plug-in refused would
        // be silent garbage. Aux buses stay best-effort (their
        // buffers are provided silent either way).
        for (direction, count) in [(K_INPUT, input_buses), (K_OUTPUT, output_buses)] {
            for index in 0..count.max(0) {
                let result =
                    (component_vtable.activate_bus)(component, K_AUDIO, direction, index, 1);
                if index == 0 && result != K_RESULT_OK {
                    return Err(fail(
                        component,
                        processor,
                        factory,
                        true,
                        &format!("activateBus direction={direction} result={result} (stage=activate-bus)"),
                    ));
                }
            }
        }
        // 32-bit float only; a 64-bit-only plugin fails this slot
        // (track silenced) instead of processing garbage.
        if (processor_vtable.can_process_sample_size)(processor, 0) != K_RESULT_OK {
            return Err(fail(component, processor, factory, true, "plugin cannot process 32-bit float"));
        }
        let mut setup = ProcessSetup {
            process_mode: 0,
            symbolic_sample_size: 0,
            max_samples_per_block: MAX_BLOCK as i32,
            sample_rate: 48_000.0,
        };
        if (processor_vtable.setup_processing)(processor, &mut setup) != K_RESULT_OK {
            return Err(fail(component, processor, factory, true, "setupProcessing failed"));
        }

        // Restore state if provided: the blob carries
        // component + controller state (legacy = component
        // only). Corrupt/oversize blobs and setState failures
        // are reported explicitly, never silently defaulted;
        // the controller part is applied when the controller
        // is created and preserved in captures until then.
        let mut restored_controller_state: Vec<u8> = Vec::new();
        if let Some(state) = &slot.state_base64 {
            if !state.is_empty() {
                match crate::vst3::decode_state_blob(state) {
                    Some((component_state, controller_state)) => {
                        if !component_state.is_empty() {
                            let stream = memory_stream(component_state);
                            let result = (component_vtable.set_state)(component, stream);
                            release(stream);
                            if result != K_RESULT_OK {
                                eprintln!("{}", serde_json::json!({
                                    "type": "error", "slotId": slot.id,
                                    "message": format!("plug-in component state restore failed: IComponent::setState result={result}; loading with defaults"),
                                }));
                            }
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

        let active_result = (component_vtable.set_active)(component, 1);
        let processing_result = (processor_vtable.set_processing)(processor, 1);
        if active_result != K_RESULT_OK || processing_result != K_RESULT_OK {
            let _ = (processor_vtable.set_processing)(processor, 0);
            let _ = (component_vtable.set_active)(component, 0);
            return Err(fail(
                component,
                processor,
                factory,
                true,
                &format!("setActive result={active_result} setProcessing result={processing_result} (stage=activate)"),
            ));
        }
        let latency_samples = (processor_vtable.get_latency_samples)(processor);
        // Completion event (mirrors Windows): without it the
        // slot stays "loading" in Electron and a later engine
        // death could misattribute a crash to this slot.
        eprintln!("{}", serde_json::json!({
            "type": "plugin-loaded", "slotId": slot.id, "name": name,
            "classId": class_id, "path": slot.path,
            "inputBuses": input_buses, "outputBuses": output_buses,
            "inChannels": in_channels, "outChannels": out_channels,
            "latencySamples": latency_samples, "hostContext": factory.host_context,
        }));

        let restart_flags = std::sync::Arc::new(std::sync::atomic::AtomicI32::new(0));
        let state_dirty = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let param_edits = std::sync::Arc::new(std::sync::Mutex::new(
            Vec::with_capacity(PARAM_CHANGES_PREALLOC),
        ));
        let handler =
            component_handler(restart_flags.clone(), param_edits.clone(), state_dirty.clone());
        let mut plugin = LinuxPlugin {
            handle: factory.handle,
            factory: factory.factory,
            module_exit: factory.module_exit,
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
                editor_window: None,
                handler,
                name: name.clone(),
                slot_id: slot.id.clone(),
                controller_state: restored_controller_state,
                editor_open: false,
            })),
            editor_thread: None,
            editor_done_rx: None,
            editor_open_started: None,
            desired_always_on_top: std::sync::Arc::new(
                std::sync::atomic::AtomicBool::new(false),
            ),
            desired_position: std::sync::Arc::new(std::sync::Mutex::new(None)),
            editor_close: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
            restart_flags,
            param_edits,
            drained_edits: Vec::with_capacity(PARAM_CHANGES_PREALLOC),
            input_changes: ParameterChanges::new(),
            output_changes: ParameterChanges::new(),
            input_events: EmptyEventList::new(),
            output_events: EmptyEventList::new(),
            process_samples: 0,
            state_dirty,
            state_capture_requested: std::sync::Arc::new(
                std::sync::atomic::AtomicBool::new(false),
            ),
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
            aux_out: vec![0.0; MAX_BLOCK * AUX_OUT_CHANNELS],
            in_channel_ptrs: Vec::new(),
            out_channel_ptrs: Vec::new(),
            in_buses: Vec::new(),
            out_buses: Vec::new(),
        #[cfg(test)]
        test_process: None,
        };
        plugin.rebuild_bus_buffers();
        Ok(LoadedPlugin {
            latency_samples,
            inner: plugin,
        })
    }
}

impl LinuxPlugin {
    #[cfg(test)]
    pub fn dummy_for_test() -> Self {
        let mut plugin = LinuxPlugin {
            handle: std::ptr::null_mut(),
            factory: std::ptr::null_mut(),
            module_exit: None,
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
                editor_window: None,
                handler: std::ptr::null_mut(),
                name: "dummy".into(),
                slot_id: "dummy".into(),
                controller_state: Vec::new(),
                editor_open: false,
            })),
            editor_thread: None,
            editor_done_rx: None,
            editor_open_started: None,
            desired_always_on_top: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
            desired_position: std::sync::Arc::new(std::sync::Mutex::new(None)),
            editor_close: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
            restart_flags: std::sync::Arc::new(std::sync::atomic::AtomicI32::new(0)),
            param_edits: std::sync::Arc::new(std::sync::Mutex::new(
                Vec::with_capacity(PARAM_CHANGES_PREALLOC),
            )),
            drained_edits: Vec::with_capacity(PARAM_CHANGES_PREALLOC),
            input_changes: ParameterChanges::new(),
            output_changes: ParameterChanges::new(),
            input_events: EmptyEventList::new(),
            output_events: EmptyEventList::new(),
            process_samples: 0,
            state_dirty: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
            state_capture_requested: std::sync::Arc::new(
                std::sync::atomic::AtomicBool::new(false),
            ),
            name: "dummy".into(),
            in_channels: 2,
            out_channels: 2,
            input_buses: 1,
            output_buses: 1,
            in_bus_channels: vec![2],
            out_bus_channels: vec![2],
            in_left: Vec::new(),
            in_right: Vec::new(),
            out_left: Vec::new(),
            out_right: Vec::new(),
            silence: Vec::new(),
            aux_out: Vec::new(),
            in_channel_ptrs: Vec::new(),
            out_channel_ptrs: Vec::new(),
            in_buses: Vec::new(),
            out_buses: Vec::new(),
            test_process: None,
        };
        plugin.rebuild_bus_buffers();
        plugin
    }

    #[cfg(test)]
    pub fn dummy_with_process_for_test(process: fn(&mut [f32]) -> bool) -> Self {
        let mut plugin = Self::dummy_for_test();
        plugin.test_process = Some(process);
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
            // Test dummy only; real loads never null.
            #[cfg(test)]
            if let Some(test_process) = self.test_process {
                return test_process(interleaved_stereo);
            }
            return true;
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
        // Pre-zero outputs, as on Windows: a plug-in may
        // legitimately write nothing and set the output silence
        // flags instead (VST3 silence handling), and without
        // this the previous block replayed at full level for as
        // long as the plug-in stayed silent. Aux outputs are
        // discarded scratch and are not zeroed.
        self.out_left[..frames].fill(0.0);
        self.out_right[..frames].fill(0.0);

        // Drain editor performEdit values without blocking the
        // audio thread on the editor thread: if the queue lock
        // is contended this block, the edits land next block
        // (one block late, never lost, never a stall). The swap
        // keeps both buffers' capacity, so neither side
        // allocates in steady state.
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
            // Never-null ProcessData pointers (mirrors Windows):
            // a 0-input-bus generator plug-in still gets a
            // non-null inputs array pointer, and the event lists
            // / process context are real objects tempo- and
            // event-aware plug-ins may dereference. Time advances
            // by this block whether or not process() succeeds:
            // the samples' worth of transport time has passed.
            self.input_events.reset();
            self.output_events.reset();
            let mut context = process_context_at(self.process_samples);
            self.process_samples = self.process_samples.saturating_add(frames as i64);
            let mut data = ProcessData {
                process_mode: 0,
                symbolic_sample_size: 0,
                num_samples: frames as i32,
                num_inputs: self.input_buses.max(0),
                num_outputs: self.output_buses.max(0),
                inputs: self.in_buses.as_mut_ptr(),
                outputs: self.out_buses.as_mut_ptr(),
                input_parameter_changes: self.input_changes.as_ptr(),
                output_parameter_changes: self.output_changes.as_ptr(),
                input_events: self.input_events.as_ptr(),
                output_events: self.output_events.as_ptr(),
                process_context: &mut context as *mut ProcessContext as *mut c_void,
            };
            let vtable = &**(self.processor as *const *const IAudioProcessorVTable);
            if (vtable.process)(self.processor, &mut data) != K_RESULT_OK {
                return false;
            }
            // Honour the main output's silence flags even when
            // the plug-in left samples in the buffer: flagged
            // silence is silence (mirrors Windows).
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
    pub fn has_editor(&self) -> bool {
        self.editor_thread
            .as_ref()
            .is_some_and(|thread| !thread.is_finished())
    }

    pub fn close_editor(&mut self) {
        self.editor_close
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }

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
            // of processing the old one forever (mirrors
            // Windows). An absurd re-declaration keeps the shape
            // that is already sounding; channel counts clamp to
            // the same 1..=8 the load path uses (an unclamped
            // count_ones could declare 64 channels per bus).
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

    pub fn take_state_dirty(&mut self) -> bool {
        self.state_dirty
            .swap(false, std::sync::atomic::Ordering::SeqCst)
    }

    /// Capture component+controller state and emit
    /// `plugin-state`. While the editor thread runs it owns
    /// the controller, so the request is flagged for its pump;
    /// otherwise capture directly here.
    pub fn request_state_capture(&mut self) {
        if self.has_editor() {
            self.state_capture_requested
                .store(true, std::sync::atomic::Ordering::SeqCst);
        } else {
            capture_plugin_state(&self.editor);
        }
    }

    /// Apply always-on-top to the open editor (or remember it
    /// for the next open). The editor thread owns the Display,
    /// so this only records the desired state; its pump sends
    /// the EWMH _NET_WM_STATE request. Mirrors Windows, where
    /// the toggle applies to open popups immediately.
    pub fn set_always_on_top(&mut self, always_on_top: bool) {
        // Lock-free record: the editor Mutex is held across
        // vendor GUI creation, and this runs on the audio loop.
        self.desired_always_on_top
            .store(always_on_top, std::sync::atomic::Ordering::SeqCst);
    }

    pub fn open_editor(
        &mut self,
        always_on_top: bool,
        position: Option<(i32, i32)>,
    ) -> Result<crate::vst3::EditorOpenOutcome, String> {
        // Record the desired state even when the editor is
        // already open: the pump applies an always-on-top
        // change live; the position takes effect on the next
        // creation (an open window is not moved, as on Windows).
        // Neither record may block on the editor Mutex, which a
        // hung vendor createView/attached holds indefinitely.
        self.desired_always_on_top
            .store(always_on_top, std::sync::atomic::Ordering::SeqCst);
        if let Ok(mut guard) = self.desired_position.lock() {
            *guard = position;
        }
        // Latest intent wins over a close requested while the
        // editor was still opening.
        self.editor_close
            .store(false, std::sync::atomic::Ordering::SeqCst);
        if self.editor_thread.as_ref().is_some_and(|thread| !thread.is_finished()) {
            // Already open (or opening). Never block on the
            // editor Mutex here: creation holds it across vendor
            // GUI code, so a hung editor would stall the audio
            // loop and the call with it.
            if let Ok(guard) = self.editor.try_lock() {
                if guard.editor_open {
                    // Window is up: re-report editor-opened so
                    // Electron clears its pending/opening state.
                    eprintln!("{}", serde_json::json!({
                        "type": "editor-opened", "slotId": guard.slot_id,
                        "name": guard.name, "visible": true,
                    }));
                    self.editor_open_started = None;
                    return Ok(crate::vst3::EditorOpenOutcome::Focused);
                }
            }
            // Still opening. Within the deadline the completion
            // event is still coming (Electron owns the deadline
            // and surfaces editor-open-timeout on expiry). Past
            // it, this retry must answer with that same named
            // failure instead of silently claiming success or
            // spawning a second editor thread racing the first
            // one's controller/view. The hung creation is not
            // killed (a vendor authorization popup may be
            // waiting on the user); if it eventually completes,
            // editor-opened recovers the slot. Audio continues.
            if crate::vst3::editor_open_retry(
                true,
                self.editor_open_started.map(|started| started.elapsed()),
            ) == crate::vst3::EditorOpenRetry::TimedOut
            {
                return Err(crate::vst3::editor_open_timeout_error());
            }
            // Coalesced into the in-flight creation: the
            // caller must not re-arm the creation deadline.
            return Ok(crate::vst3::EditorOpenOutcome::Coalesced);
        }
        self.editor_thread = None;
        self.editor_done_rx = None;
        self.editor_open_started = None;
        // VST3 editors on Linux attach to an X11 window
        // (X11EmbedWindowID). Without an X display there is nothing
        // honest to attach to: a Wayland-only session needs XWayland
        // (which sets DISPLAY) for this to work. Fail the editor
        // request only; audio processing is unaffected.
        match std::env::var("DISPLAY") {
            Ok(display) if !display.trim().is_empty() => {}
            _ => {
                return Err(
                    "VST3エディタにはX11ディスプレイが必要です（DISPLAY未設定）。\
                     WaylandのみでXWaylandが無い環境ではエディタを表示できません。\
                     音声処理には影響しません。"
                        .into(),
                );
            }
        }
        // Preflight libX11 + display connection synchronously so a
        // broken X setup is reported to the caller instead of dying
        // silently on the editor thread.
        X11::preflight()?;
        // Dedicated editor thread owns controller creation, the X11
        // window, view attach and the event pump. The audio loop
        // never blocks on editor creation or plugin GUI code.
        let shared = self.editor.clone();
        let close = self.editor_close.clone();
        let capture_requested = self.state_capture_requested.clone();
        let desired_always_on_top = self.desired_always_on_top.clone();
        let desired_position = self.desired_position.clone();
        let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
        let thread = std::thread::Builder::new()
            .name(format!("vst3-editor-{}", self.name))
            .spawn(move || {
                editor_thread_main(
                    shared,
                    close,
                    capture_requested,
                    desired_always_on_top,
                    desired_position,
                );
                let _ = done_tx.send(());
            })
            .map_err(|error| format!("editor thread spawn failed: {error}"))?;
        self.editor_thread = Some(thread);
        self.editor_done_rx = Some(done_rx);
        self.editor_open_started = Some(std::time::Instant::now());
        Ok(crate::vst3::EditorOpenOutcome::Queued)
    }
}

/// Disconnect the separated halves' IConnectionPoints (both
/// ways) and release them. Runs in Drop before either half
/// terminates; a no-op when never connected or already
/// disconnected (mirrors vst3_windows.rs teardown).
fn disconnect_connection_points(shared: &mut EditorShared) {
    unsafe {
        if !shared.component_connection.is_null()
            && !shared.controller_connection.is_null()
        {
            let component_vtable =
                &**(shared.component_connection as *const *const IConnectionPointVTable);
            let controller_vtable =
                &**(shared.controller_connection as *const *const IConnectionPointVTable);
            let _ = (component_vtable.disconnect)(
                shared.component_connection,
                shared.controller_connection,
            );
            let _ = (controller_vtable.disconnect)(
                shared.controller_connection,
                shared.component_connection,
            );
        }
        if !shared.component_connection.is_null() {
            release(shared.component_connection);
            shared.component_connection = std::ptr::null_mut();
        }
        if !shared.controller_connection.is_null() {
            release(shared.controller_connection);
            shared.controller_connection = std::ptr::null_mut();
        }
    }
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
                return Err(format!("createInstance(IEditController) failed ({result})"));
            }
            let controller_vtable = &**(controller as *const *const IEditControllerVTable);
            // Same host context as factory/component, never null.
            let initialize_result =
                initialize_with_host(controller_vtable.initialize, controller, shared.host);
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
        // processor (preset banks, meters, handshakes), and the
        // messages it sends are allocated through the host
        // context above. Disconnect happens in Drop, before
        // either half terminates (mirrors vst3_windows.rs).
        if separated {
            let component_cp = query_interface(shared.component, &iid_iconnection_point());
            let controller_cp = query_interface(controller, &iid_iconnection_point());
            if let (Some(component_cp), Some(controller_cp)) = (component_cp, controller_cp) {
                let component_vtable =
                    &**(component_cp as *const *const IConnectionPointVTable);
                let controller_vtable_cp =
                    &**(controller_cp as *const *const IConnectionPointVTable);
                let _ = (component_vtable.connect)(component_cp, controller_cp);
                let _ = (controller_vtable_cp.connect)(controller_cp, component_cp);
                shared.component_connection = component_cp;
                shared.controller_connection = controller_cp;
            } else {
                if let Some(cp) = component_cp {
                    release(cp);
                }
                if let Some(cp) = controller_cp {
                    release(cp);
                }
            }
        }
        let controller_vtable = &**(controller as *const *const IEditControllerVTable);
        // Handler first: state sync must not trigger edit callbacks
        // into a handler that is not registered yet.
        let handler_result =
            (controller_vtable.set_component_handler)(controller, shared.handler);
        if handler_result != K_RESULT_OK {
            eprintln!("{}", serde_json::json!({
                "type": "error", "slotId": shared.slot_id,
                "message": format!("setComponentHandler failed (result={handler_result}); editor edits may not persist"),
            }));
        }
        // Restore saved controller state (UI-only settings),
        // then sync from the component below. Failures are
        // explicit, never silently defaulted.
        if !shared.controller_state.is_empty() {
            let stream = memory_stream(shared.controller_state.clone());
            let result = (controller_vtable.set_state)(controller, stream);
            release(stream);
            if result != K_RESULT_OK {
                eprintln!("{}", serde_json::json!({
                    "type": "error", "slotId": shared.slot_id,
                    "message": format!("plug-in controller state restore failed: IEditController::setState result={result}"),
                }));
            }
        }
        // Sync controller UI from the processor's current state.
        let component_vtable = &**(shared.component as *const *const IComponentVTable);
        let state_stream = memory_stream(Vec::new());
        let get_state_result = (component_vtable.get_state)(shared.component, state_stream);
        if get_state_result == K_RESULT_OK {
            let stream = &mut *(state_stream as *mut MemoryStream);
            let data = stream.data.clone();
            if !data.is_empty() {
                let sync_stream = memory_stream(data);
                let result =
                    (controller_vtable.set_component_state)(controller, sync_stream);
                release(sync_stream);
                if result != K_RESULT_OK {
                    eprintln!("{}", serde_json::json!({
                        "type": "error", "slotId": shared.slot_id,
                        "message": format!("setComponentState failed (result={result}); editor may show default values"),
                    }));
                }
            }
        } else {
            eprintln!("{}", serde_json::json!({
                "type": "error", "slotId": shared.slot_id,
                "message": format!("IComponent::getState failed (result={get_state_result}) during editor state sync"),
            }));
        }
        release(state_stream);
        shared.controller = controller;
        shared.controller_separated = separated;
        Ok(controller)
    }
}

// ---------------------------------------------------------------------
// Minimal libX11 access via dlopen (no link-time dependency, so the
// engine still starts on a headless/Wayland-only system; only the
// editor needs X11). Only the editor thread touches the Display.
// ---------------------------------------------------------------------

struct X11 {
    handle: *mut c_void,
    display: *mut c_void,
    close_display: unsafe extern "C" fn(*mut c_void) -> c_int,
    default_root_window: unsafe extern "C" fn(*mut c_void) -> u64,
    create_simple_window: unsafe extern "C" fn(
        *mut c_void,
        u64,
        c_int,
        c_int,
        u32,
        u32,
        u32,
        u64,
        u64,
    ) -> u64,
    map_window: unsafe extern "C" fn(*mut c_void, u64) -> c_int,
    resize_window: XResizeWindowFn,
    store_name: unsafe extern "C" fn(*mut c_void, u64, *const c_char) -> c_int,
    select_input: unsafe extern "C" fn(*mut c_void, u64, i64) -> c_int,
    flush: unsafe extern "C" fn(*mut c_void) -> c_int,
    pending: unsafe extern "C" fn(*mut c_void) -> c_int,
    next_event: unsafe extern "C" fn(*mut c_void, *mut u8) -> c_int,
    destroy_window: unsafe extern "C" fn(*mut c_void, u64) -> c_int,
    intern_atom: unsafe extern "C" fn(*mut c_void, *const c_char, c_int) -> u64,
    set_wm_protocols: unsafe extern "C" fn(*mut c_void, u64, *mut u64, c_int) -> c_int,
    change_property: unsafe extern "C" fn(
        *mut c_void,
        u64,
        u64,
        u64,
        c_int,
        c_int,
        *const u8,
        c_int,
    ) -> c_int,
    send_event: unsafe extern "C" fn(*mut c_void, u64, c_int, i64, *mut u8) -> c_int,
    translate_coordinates: unsafe extern "C" fn(
        *mut c_void,
        u64,
        u64,
        c_int,
        c_int,
        *mut c_int,
        *mut c_int,
        *mut u64,
    ) -> c_int,
    get_geometry: unsafe extern "C" fn(
        *mut c_void,
        u64,
        *mut u64,
        *mut c_int,
        *mut c_int,
        *mut u32,
        *mut u32,
        *mut u32,
        *mut u32,
    ) -> c_int,
    // Read-back used by the Xvfb test to prove the initial
    // _NET_WM_STATE property; production only writes it.
    get_window_property: unsafe extern "C" fn(
        *mut c_void,
        u64,
        u64,
        i64,
        i64,
        c_int,
        u64,
        *mut u64,
        *mut c_int,
        *mut u64,
        *mut u64,
        *mut *mut u8,
    ) -> c_int,
    x_free: unsafe extern "C" fn(*mut c_void) -> c_int,
}

impl X11 {
    fn open() -> Result<X11, String> {
        unsafe {
            let c_name = CString::new("libX11.so.6").expect("static string");
            let _ = dlerror();
            let handle = dlopen(c_name.as_ptr(), RTLD_NOW | RTLD_LOCAL);
            if handle.is_null() {
                return Err(format!(
                    "VST3 editor needs X11 but libX11.so.6 could not be loaded: {}",
                    take_dlerror()
                ));
            }
            macro_rules! symbol {
                ($name:literal) => {
                    match lookup_symbol(handle, $name) {
                        Some(symbol) => std::mem::transmute(symbol),
                        None => {
                            let _ = dlclose(handle);
                            return Err(format!(
                                "VST3 editor needs X11 but libX11.so.6 lacks {}",
                                $name
                            ));
                        }
                    }
                };
            }
            let open_display: unsafe extern "C" fn(*const c_char) -> *mut c_void =
                symbol!("XOpenDisplay");
            let x11 = X11 {
                handle,
                display: std::ptr::null_mut(),
                close_display: symbol!("XCloseDisplay"),
                default_root_window: symbol!("XDefaultRootWindow"),
                create_simple_window: symbol!("XCreateSimpleWindow"),
                map_window: symbol!("XMapWindow"),
                resize_window: symbol!("XResizeWindow"),
                store_name: symbol!("XStoreName"),
                select_input: symbol!("XSelectInput"),
                flush: symbol!("XFlush"),
                pending: symbol!("XPending"),
                next_event: symbol!("XNextEvent"),
                destroy_window: symbol!("XDestroyWindow"),
                intern_atom: symbol!("XInternAtom"),
                set_wm_protocols: symbol!("XSetWMProtocols"),
                change_property: symbol!("XChangeProperty"),
                send_event: symbol!("XSendEvent"),
                translate_coordinates: symbol!("XTranslateCoordinates"),
                get_geometry: symbol!("XGetGeometry"),
                get_window_property: symbol!("XGetWindowProperty"),
                x_free: symbol!("XFree"),
            };
            let display = open_display(std::ptr::null());
            if display.is_null() {
                let _ = dlclose(handle);
                return Err(
                    "DISPLAYのX11ディスプレイを開けませんでした。\
                     WaylandではXWaylandが動いている必要があります。\
                     音声処理には影響しません。"
                        .into(),
                );
            }
            Ok(X11 { display, ..x11 })
        }
    }

    /// Verify libX11 loads and DISPLAY is reachable, then close.
    fn preflight() -> Result<(), String> {
        let x11 = X11::open()?;
        x11.close();
        Ok(())
    }

    fn close(self) {
        unsafe {
            if !self.display.is_null() {
                let _ = (self.close_display)(self.display);
            }
            if !self.handle.is_null() {
                let _ = dlclose(self.handle);
            }
        }
    }

    fn atom(&self, name: &[u8]) -> u64 {
        // Callers pass NUL-terminated literals.
        unsafe { (self.intern_atom)(self.display, name.as_ptr() as *const c_char, 0) }
    }

    /// Initial always-on-top, set as the _NET_WM_STATE property
    /// before mapping (EWMH: the window manager reads the
    /// initial state from this property). After mapping, state
    /// changes go through request_always_on_top instead.
    fn set_initial_always_on_top(&self, window: u64, always_on_top: bool) {
        if !always_on_top {
            return;
        }
        let above = self.atom(b"_NET_WM_STATE_ABOVE\0");
        if above == 0 {
            return;
        }
        // Format-32 property data is an array of longs on LP64.
        let values = [above];
        unsafe {
            let _ = (self.change_property)(
                self.display,
                window,
                self.atom(b"_NET_WM_STATE\0"),
                XA_ATOM,
                32,
                PROP_MODE_REPLACE,
                values.as_ptr() as *const u8,
                1,
            );
        }
    }

    /// Live always-on-top toggle for a mapped window: EWMH
    /// _NET_WM_STATE client message to the root window
    /// (action add/remove, _NET_WM_STATE_ABOVE, source =
    /// application). A window manager without EWMH support
    /// simply ignores it; there is no other X11 mechanism.
    fn request_always_on_top(&self, window: u64, always_on_top: bool) {
        let above = self.atom(b"_NET_WM_STATE_ABOVE\0");
        let state = self.atom(b"_NET_WM_STATE\0");
        if above == 0 || state == 0 {
            return;
        }
        let root = unsafe { (self.default_root_window)(self.display) };
        let mut event = [0u8; 192]; // sizeof(XEvent) on LP64
        // XClientMessageEvent layout (LP64): type 0, window 32,
        // message_type 40, format 48, data.l[5] at 56.
        event[0..4].copy_from_slice(&X_EVENT_CLIENT_MESSAGE.to_ne_bytes());
        event[32..40].copy_from_slice(&window.to_ne_bytes());
        event[40..48].copy_from_slice(&state.to_ne_bytes());
        event[48..52].copy_from_slice(&32i32.to_ne_bytes());
        let action: u64 = if always_on_top { 1 } else { 0 }; // _NET_WM_STATE_ADD / _REMOVE
        event[56..64].copy_from_slice(&action.to_ne_bytes());
        event[64..72].copy_from_slice(&above.to_ne_bytes());
        // data.l[3] = source indication: 1 = normal application.
        event[80..88].copy_from_slice(&1u64.to_ne_bytes());
        unsafe {
            let _ = (self.send_event)(
                self.display,
                root,
                0,
                X_SUBSTRUCTURE_REDIRECT_MASK | X_SUBSTRUCTURE_NOTIFY_MASK,
                event.as_mut_ptr(),
            );
            let _ = (self.flush)(self.display);
        }
    }

    /// Root-window size, used to clamp a remembered position
    /// back on-screen (mirrors the Windows virtual-screen clamp).
    fn root_size(&self) -> Option<(i32, i32)> {
        unsafe {
            let root = (self.default_root_window)(self.display);
            let (mut found_root, mut x, mut y) = (0u64, 0i32, 0i32);
            let (mut width, mut height, mut border, mut depth) = (0u32, 0u32, 0u32, 0u32);
            let status = (self.get_geometry)(
                self.display,
                root,
                &mut found_root,
                &mut x,
                &mut y,
                &mut width,
                &mut height,
                &mut border,
                &mut depth,
            );
            if status == 0 || width == 0 || height == 0 {
                None
            } else {
                Some((width as i32, height as i32))
            }
        }
    }

    /// Window origin in root coordinates, for editor-closed
    /// position memory. None once the window is gone (e.g. the
    /// DestroyNotify path), in which case Electron keeps the
    /// previously saved position.
    /// WM decoration extents (_NET_FRAME_EXTENTS: left, right,
    /// top, bottom), when the window manager publishes them.
    /// The saved editor position is the outer frame origin
    /// (matching Windows); without subtracting the extents the
    /// window would drift by the decoration size on every
    /// reopen. No WM / no property means no correction.
    fn frame_extents(&self, window: u64) -> Option<(i32, i32)> {
        unsafe {
            let (mut actual_type, mut actual_format) = (0u64, 0i32);
            let (mut item_count, mut bytes_after) = (0u64, 0u64);
            let mut data: *mut u8 = std::ptr::null_mut();
            let status = (self.get_window_property)(
                self.display,
                window,
                self.atom(b"_NET_FRAME_EXTENTS\0"),
                0,
                4,
                0,
                XA_CARDINAL,
                &mut actual_type,
                &mut actual_format,
                &mut item_count,
                &mut bytes_after,
                &mut data,
            );
            if status != 0 || data.is_null() || actual_format != 32 || item_count < 4 {
                if !data.is_null() {
                    let _ = (self.x_free)(data as *mut c_void);
                }
                return None;
            }
            // Format-32 property data is an array of longs on LP64.
            let values = std::slice::from_raw_parts(data as *const u64, 4);
            let extents = (values[0] as i32, values[2] as i32);
            let _ = (self.x_free)(data as *mut c_void);
            Some(extents)
        }
    }

    fn root_position(&self, window: u64) -> Option<(i32, i32)> {
        unsafe {
            let root = (self.default_root_window)(self.display);
            let (mut dest_x, mut dest_y, mut child) = (0i32, 0i32, 0u64);
            let status = (self.translate_coordinates)(
                self.display,
                window,
                root,
                0,
                0,
                &mut dest_x,
                &mut dest_y,
                &mut child,
            );
            if status == 0 {
                None
            } else {
                Some((dest_x, dest_y))
            }
        }
    }
}

const XA_ATOM: u64 = 4;
const XA_CARDINAL: u64 = 6;
const PROP_MODE_REPLACE: c_int = 0;
const X_SUBSTRUCTURE_NOTIFY_MASK: i64 = 1 << 19;
const X_SUBSTRUCTURE_REDIRECT_MASK: i64 = 1 << 20;

const X_STRUCTURE_NOTIFY_MASK: i64 = 1 << 17;
const X_EVENT_DESTROY_NOTIFY: i32 = 17;
const X_EVENT_CONFIGURE_NOTIFY: i32 = 22;
const X_EVENT_CLIENT_MESSAGE: i32 = 33;

/// Capture component + controller state and emit
/// `plugin-state` for Electron to persist (mirrors Windows).
/// When no controller exists yet, the restored controller
/// state is preserved verbatim. Oversize/failure is reported,
/// never saved truncated.
fn capture_plugin_state(shared: &std::sync::Arc<std::sync::Mutex<EditorShared>>) {
    let (slot_id, component, controller, fallback_controller) = {
        let Ok(guard) = shared.lock() else { return };
        if guard.component.is_null() {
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
            let result = (controller_vtable.get_state)(controller, stream);
            if result == K_RESULT_OK {
                controller_state = (*(stream as *mut MemoryStream)).data.clone();
            } else {
                eprintln!("{}", serde_json::json!({
                    "type": "error", "slotId": slot_id,
                    "message": format!("plug-in controller state capture failed: IEditController::getState result={result}; keeping previous controller state"),
                }));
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

fn report_editor_failed(slot_id: &str, stage: &str, detail: &str) {
    eprintln!("{}", serde_json::json!({
        "type": "editor-failed", "slotId": slot_id, "stage": stage,
        "message": format!("editor failed (stage={stage}): {detail}"),
    }));
}

fn editor_thread_main(
    shared: std::sync::Arc<std::sync::Mutex<EditorShared>>,
    close_requested: std::sync::Arc<std::sync::atomic::AtomicBool>,
    capture_requested: std::sync::Arc<std::sync::atomic::AtomicBool>,
    desired_always_on_top: std::sync::Arc<std::sync::atomic::AtomicBool>,
    desired_position: std::sync::Arc<std::sync::Mutex<Option<(i32, i32)>>>,
) {
    // Every exit path reports editor-opened / editor-failed /
    // editor-closed: without a completion event Electron keeps
    // the slot in its opening set and a later engine death can
    // misattribute a crash (and blacklist) to this slot.
    let (slot_id, name) = match shared.lock() {
        Ok(guard) => (guard.slot_id.clone(), guard.name.clone()),
        Err(_) => return,
    };
    // Create controller + view + window under the lock, pump
    // without it, tear down under it again. The Display and libX11
    // handle live only on this thread.
    let x11 = match X11::open() {
        Ok(x11) => x11,
        Err(error) => {
            report_editor_failed(&slot_id, "x11-open", &error);
            return;
        }
    };
    let (view, window, wm_delete, mut applied_always_on_top, frame) = {
        let Ok(mut guard) = shared.lock() else {
            report_editor_failed(&slot_id, "ui-thread", "editor state lock poisoned");
            x11.close();
            return;
        };
        if guard.editor_window.is_some() {
            // Another editor thread already owns the window;
            // report opened so pending state clears.
            eprintln!("{}", serde_json::json!({
                "type": "editor-opened", "slotId": slot_id,
                "name": name, "visible": true,
            }));
            x11.close();
            return;
        }
        let controller = match ensure_controller(&mut guard) {
            Ok(controller) => controller,
            Err(error) => {
                report_editor_failed(&slot_id, "controller", &error);
                x11.close();
                return;
            }
        };
        unsafe {
            let controller_vtable = &**(controller as *const *const IEditControllerVTable);
            let view =
                (controller_vtable.create_view)(controller, b"editor\0".as_ptr() as *const c_char);
            if view.is_null() {
                report_editor_failed(&slot_id, "create-view", "createView(\"editor\") returned null");
                x11.close();
                return;
            }
            let view_vtable = &**(view as *const *const IPlugViewVTable);
            // Linux editors attach to an X11 window id. A plugin
            // that does not support X11EmbedWindowID (e.g. a
            // Wayland-only editor) cannot be hosted here.
            if (view_vtable.is_platform_type_supported)(
                view,
                b"X11EmbedWindowID\0".as_ptr() as *const c_char,
            ) != K_RESULT_OK
            {
                report_editor_failed(
                    &slot_id,
                    "platform-type",
                    "このプラグインのエディタはX11埋め込み（X11EmbedWindowID）に対応していません。音声処理には影響しません。",
                );
                release(view);
                x11.close();
                return;
            }
            let mut rect = ViewRect { left: 0, top: 0, right: 800, bottom: 600 };
            let _ = (view_vtable.get_size)(view, &mut rect);
            let (width, height) = editor_window_size(&rect);
            let root = (x11.default_root_window)(x11.display);
            // Remembered position, clamped back into the root
            // window so a stale coordinate (monitor unplugged)
            // cannot open the editor off-screen. Without a
            // remembered position the window manager places it.
            let remembered_position = desired_position.lock().ok().and_then(|guard| *guard);
            let (pos_x, pos_y) = match remembered_position {
                Some((x, y)) => match x11.root_size() {
                    Some((root_width, root_height)) => crate::vst3::clamp_editor_position(
                        x,
                        y,
                        width as i32,
                        0,
                        0,
                        root_width,
                        root_height,
                    ),
                    None => (x, y),
                },
                None => (0, 0),
            };
            let window = (x11.create_simple_window)(
                x11.display,
                root,
                pos_x,
                pos_y,
                width,
                height,
                0,
                0,
                0,
            );
            if window == 0 {
                report_editor_failed(&slot_id, "x11-window", "XCreateSimpleWindow failed");
                release(view);
                x11.close();
                return;
            }
            let title = CString::new(format!("{} — VST3", guard.name))
                .unwrap_or_else(|_| CString::new("VST3").expect("static string"));
            let _ = (x11.store_name)(x11.display, window, title.as_ptr());
            let _ = (x11.select_input)(x11.display, window, X_STRUCTURE_NOTIFY_MASK);
            let wm_delete =
                (x11.intern_atom)(x11.display, b"WM_DELETE_WINDOW\0".as_ptr() as *const c_char, 0);
            let mut protocols = [wm_delete];
            let _ = (x11.set_wm_protocols)(x11.display, window, protocols.as_mut_ptr(), 1);
            // Initial always-on-top must be on the window before
            // mapping for the window manager to honour it.
            let initial_always_on_top =
                desired_always_on_top.load(std::sync::atomic::Ordering::SeqCst);
            x11.set_initial_always_on_top(window, initial_always_on_top);
            // IPlugFrame/IRunLoop before attached(): the plug-in
            // may query IRunLoop from the frame in setFrame and
            // may call resizeView from inside attached().
            let frame = plug_frame(view);
            frame_set_window(frame, x11.display, window, x11.resize_window, x11.flush, width as i32, height as i32);
            let _ = (view_vtable.set_frame)(view, frame);
            let _ = (x11.map_window)(x11.display, window);
            let _ = (x11.flush)(x11.display);
            // The parent handed to attached() is the X11 window id
            // itself, cast to a pointer (kPlatformTypeX11EmbedWindowID).
            let attached_result = (view_vtable.attached)(
                view,
                window as usize as *mut c_void,
                b"X11EmbedWindowID\0".as_ptr() as *const c_char,
            );
            if attached_result != K_RESULT_OK {
                report_editor_failed(
                    &slot_id,
                    "attached",
                    &format!("IPlugView::attached result={attached_result}"),
                );
                let _ = (view_vtable.set_frame)(view, std::ptr::null_mut());
                frame_clear_window(frame);
                frame_teardown_handlers(frame as *mut PlugFrame);
                release(frame);
                let _ = (x11.destroy_window)(x11.display, window);
                let _ = (x11.flush)(x11.display);
                release(view);
                x11.close();
                return;
            }
            // A resizeView from inside attached() already resized
            // the window; report that size, not the pre-attach one.
            let (width, height) = frame_current_size(frame);
            let mut size = ViewRect {
                left: 0,
                top: 0,
                right: width,
                bottom: height,
            };
            let _ = (view_vtable.on_size)(view, &mut size);
            guard.view = view;
            guard.editor_window = Some(window);
            guard.editor_open = true;
            (view, window, wm_delete, initial_always_on_top, frame)
        }
    };
    eprintln!("{}", serde_json::json!({
        "type": "editor-opened", "slotId": slot_id,
        "name": name, "visible": true,
    }));
    // Event pump on the thread that created the window. Poll with a
    // short sleep so Drop can request close via the atomic flag
    // without touching Xlib from another thread (Xlib is not
    // thread-safe here; XInitThreads is not called). The same
    // pump services the plug-in's IRunLoop timers/file
    // descriptors and any resizeView queued from another thread,
    // so editor callbacks always run on this thread.
    let mut event = [0u8; 192]; // sizeof(XEvent) on LP64
    'pump: loop {
        if close_requested.load(std::sync::atomic::Ordering::SeqCst) {
            break;
        }
        if capture_requested.swap(false, std::sync::atomic::Ordering::SeqCst) {
            capture_plugin_state(&shared);
        }
        // Live always-on-top toggle: set_always_on_top only
        // records the desired state; this thread owns the
        // Display and sends the EWMH request.
        let wanted_always_on_top =
            desired_always_on_top.load(std::sync::atomic::Ordering::SeqCst);
        if wanted_always_on_top != applied_always_on_top {
            applied_always_on_top = wanted_always_on_top;
            x11.request_always_on_top(window, applied_always_on_top);
        }
        unsafe {
            frame_service_run_loop(frame);
            if let Some((width, height)) = frame_take_resize_request(frame) {
                let _ = (x11.resize_window)(x11.display, window, width as u32, height as u32);
                let _ = (x11.flush)(x11.display);
                let view_vtable = &**(view as *const *const IPlugViewVTable);
                let mut rect = ViewRect { left: 0, top: 0, right: width, bottom: height };
                let _ = (view_vtable.on_size)(view, &mut rect);
            }
        }
        let pending = unsafe { (x11.pending)(x11.display) };
        if pending <= 0 {
            std::thread::sleep(unsafe { frame_pump_sleep(frame) });
            continue;
        }
        unsafe {
            let _ = (x11.next_event)(x11.display, event.as_mut_ptr());
        }
        let event_type = i32::from_ne_bytes(event[0..4].try_into().expect("4 bytes"));
        match event_type {
            X_EVENT_CLIENT_MESSAGE => {
                // XClientMessageEvent.data.l[0] at offset 56 (LP64).
                let data0 = u64::from_ne_bytes(event[56..64].try_into().expect("8 bytes"));
                if data0 == wm_delete {
                    break 'pump;
                }
            }
            X_EVENT_DESTROY_NOTIFY => break 'pump,
            X_EVENT_CONFIGURE_NOTIFY => {
                // XConfigureEvent width/height at offsets 56/60 (LP64).
                let width = i32::from_ne_bytes(event[56..60].try_into().expect("4 bytes"));
                let height = i32::from_ne_bytes(event[60..64].try_into().expect("4 bytes"));
                if width > 0 && height > 0 {
                    unsafe {
                        frame_note_configure(frame, width, height);
                        let view_vtable = &**(view as *const *const IPlugViewVTable);
                        let mut rect =
                            ViewRect { left: 0, top: 0, right: width, bottom: height };
                        let _ = (view_vtable.on_size)(view, &mut rect);
                    }
                }
            }
            _ => {}
        }
    }
    // Window closed (or close requested): capture state first
    // (editor edits persist), then detach and release the view
    // here, on the editor thread, never on the audio loop.
    // Read the position before destroying the window so
    // Electron can remember it per slot (same editor-closed
    // x/y contract as Windows).
    let closed_position = x11.root_position(window).map(|(x, y)| {
        let (left, top) = x11.frame_extents(window).unwrap_or((0, 0));
        (x - left, y - top)
    });
    capture_plugin_state(&shared);
    if let Ok(mut guard) = shared.lock() {
        unsafe {
            if !guard.view.is_null() {
                let view_vtable = &**(guard.view as *const *const IPlugViewVTable);
                let _ = (view_vtable.removed)(guard.view);
                let _ = (view_vtable.set_frame)(guard.view, std::ptr::null_mut());
                release(guard.view);
                guard.view = std::ptr::null_mut();
            }
            // Frame outlives the view detach; its handlers are
            // released here even if the plug-in never
            // unregistered them.
            frame_clear_window(frame);
            frame_teardown_handlers(frame as *mut PlugFrame);
            release(frame);
            guard.editor_window = None;
            guard.editor_open = false;
            let _ = (x11.destroy_window)(x11.display, window);
            let _ = (x11.flush)(x11.display);
        }
    }
    x11.close();
    match closed_position {
        Some((x, y)) => eprintln!("{}", serde_json::json!({
            "type": "editor-closed", "slotId": slot_id, "x": x, "y": y,
        })),
        None => eprintln!("{}", serde_json::json!({
            "type": "editor-closed", "slotId": slot_id,
        })),
    }
}

impl Drop for LinuxPlugin {
    fn drop(&mut self) {
        // Ask the editor thread to close its window and join it
        // first, so the view/controller are gone before the
        // component and module are released. The thread polls the
        // flag; no Xlib call is made from this thread. The wait
        // is bounded (mirrors the Windows 3 s shutdown ack): a
        // vendor GUI hang inside createView/attached must never
        // stall the audio loop forever, so on timeout the
        // thread is detached and every plug-in object leaks
        // until process exit instead of being terminated under
        // the hung thread (which would be use-after-free).
        // Audio/call keep flowing; the slot's track is already
        // being unloaded, so nothing dry-passes.
        self.editor_close
            .store(true, std::sync::atomic::Ordering::SeqCst);
        if let Some(thread) = self.editor_thread.take() {
            let finished = match self.editor_done_rx.take() {
                Some(done_rx) => done_rx
                    .recv_timeout(std::time::Duration::from_secs(3))
                    .is_ok(),
                None => thread.is_finished(),
            };
            if finished {
                let _ = thread.join();
            } else {
                let slot_id = self
                    .editor
                    .try_lock()
                    .map(|guard| guard.slot_id.clone())
                    .unwrap_or_default();
                eprintln!("{}", serde_json::json!({
                    "type": "error", "slotId": slot_id,
                    "message": "plug-in editor thread did not finish in 3s; detaching (stage=editor-thread-shutdown)",
                }));
                // Detach: dropping the JoinHandle leaves the
                // thread running; skip capture/terminate/release
                // below entirely (leak until process exit).
                drop(thread);
                return;
            }
        }
        // Unload capture: last chance to persist editor edits
        // (the editor thread already captured on close; this
        // covers unload without an editor ever opening).
        if !self.component.is_null() {
            capture_plugin_state(&self.editor);
        }
        let mut host: *mut c_void = std::ptr::null_mut();
        unsafe {
            if let Ok(mut guard) = self.editor.lock() {
                // Halves disconnect before either terminates.
                disconnect_connection_points(&mut guard);
                host = guard.host;
                guard.host = std::ptr::null_mut();
                if !guard.view.is_null() {
                    let view_vtable = &**(guard.view as *const *const IPlugViewVTable);
                    let _ = (view_vtable.removed)(guard.view);
                    release(guard.view);
                    guard.view = std::ptr::null_mut();
                }
                if !guard.controller.is_null() {
                    let controller_vtable =
                        &**(guard.controller as *const *const IEditControllerVTable);
                    let _ = (controller_vtable.set_component_handler)(
                        guard.controller,
                        std::ptr::null_mut(),
                    );
                    // Combined controller == component: terminate
                    // once, with the component below.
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
            // Host outlives factory/component/controller (they
            // may hold it from initialize/setHostContext) and is
            // released before the module unloads.
            release(host);
            if let Some(module_exit) = self.module_exit {
                let _ = module_exit();
            }
            if !self.handle.is_null() {
                let _ = dlclose(self.handle);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Mock IAudioProcessor whose behaviour the test switches:
    /// 0 = write a known signal, 1 = write nothing and flag both
    /// channels silent (legitimate VST3 silence), 2 = flag the
    /// left channel silent but leave samples in both buffers.
    static MOCK_PROCESS_MODE: std::sync::atomic::AtomicU8 =
        std::sync::atomic::AtomicU8::new(0);
    /// Serializes tests that drive the shared mock mode.
    static MOCK_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    /// Parameter edits the mock processor received through
    /// ProcessData.inputParameterChanges, in delivery order.
    static MOCK_PARAM_EDITS: std::sync::Mutex<Vec<(u32, f64)>> =
        std::sync::Mutex::new(Vec::new());
    /// ProcessData transport/event shape the mock received, one
    /// entry per process() call, read exactly as a tempo-synced
    /// plug-in would (deref processContext, call the event
    /// lists). Null pointers are recorded, never dereferenced,
    /// so a regression fails the assertion instead of crashing
    /// the test binary the way it crashes a real plug-in.
    #[derive(Clone, Debug)]
    struct CapturedProcessData {
        inputs_null: bool,
        outputs_null: bool,
        num_inputs: i32,
        input_event_count: Option<i32>,
        output_event_count: Option<i32>,
        context: Option<(u32, f64, i64, f64, f64, f64, i32, i32)>,
    }
    static MOCK_PROCESS_DATA: std::sync::Mutex<Vec<CapturedProcessData>> =
        std::sync::Mutex::new(Vec::new());

    #[repr(C)]
    struct MockProcessor {
        vtable: *const IAudioProcessorVTable,
    }

    unsafe extern "C" fn mock_qi(
        _this: *mut c_void,
        _iid: *const Tuid,
        out: *mut *mut c_void,
    ) -> Tresult {
        *out = std::ptr::null_mut();
        -1
    }
    unsafe extern "C" fn mock_add_ref(_this: *mut c_void) -> u32 {
        2
    }
    unsafe extern "C" fn mock_release(this: *mut c_void) -> u32 {
        drop(Box::from_raw(this as *mut MockProcessor));
        0
    }
    unsafe extern "C" fn mock_process(_this: *mut c_void, data: *mut ProcessData) -> Tresult {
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
        {
            let event_count = |list: *mut c_void| -> Option<i32> {
                if list.is_null() {
                    None
                } else {
                    let vtable = &**(list as *const *const IEventListVTable);
                    Some((vtable.get_event_count)(list))
                }
            };
            let context = if data.process_context.is_null() {
                None
            } else {
                let context = &*(data.process_context as *const ProcessContext);
                Some((
                    context.state,
                    context.sample_rate,
                    context.project_time_samples,
                    context.project_time_music,
                    context.bar_position_music,
                    context.tempo,
                    context.time_sig_numerator,
                    context.time_sig_denominator,
                ))
            };
            MOCK_PROCESS_DATA
                .lock()
                .expect("mock process data lock")
                .push(CapturedProcessData {
                    inputs_null: data.inputs.is_null(),
                    outputs_null: data.outputs.is_null(),
                    num_inputs: data.num_inputs,
                    input_event_count: event_count(data.input_events),
                    output_event_count: event_count(data.output_events),
                    context,
                });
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
    unsafe extern "C" fn mock_arrangements(
        _t: *mut c_void, _a: *mut u64, _b: i32, _c: *mut u64, _d: i32,
    ) -> Tresult { K_RESULT_OK }
    unsafe extern "C" fn mock_arrangement(
        _t: *mut c_void, _a: i32, _b: i32, _c: *mut u64,
    ) -> Tresult { K_RESULT_OK }
    unsafe extern "C" fn mock_i32(_t: *mut c_void, _a: i32) -> Tresult { K_RESULT_OK }
    unsafe extern "C" fn mock_u8(_t: *mut c_void, _a: u8) -> Tresult { K_RESULT_OK }
    unsafe extern "C" fn mock_setup(_t: *mut c_void, _a: *mut ProcessSetup) -> Tresult {
        K_RESULT_OK
    }
    unsafe extern "C" fn mock_zero(_t: *mut c_void) -> u32 { 0 }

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

    #[test]
    fn silent_plugin_never_replays_the_previous_block() {
        let _mock = MOCK_LOCK.lock().expect("mock lock");
        let mut plugin = LinuxPlugin::dummy_for_test();
        plugin.processor = Box::into_raw(Box::new(MockProcessor {
            vtable: &MOCK_VTABLE,
        })) as *mut c_void;
        plugin.in_left = vec![0.0; MAX_BLOCK];
        plugin.in_right = vec![0.0; MAX_BLOCK];
        plugin.out_left = vec![0.0; MAX_BLOCK];
        plugin.out_right = vec![0.0; MAX_BLOCK];
        plugin.silence = vec![0.0; MAX_BLOCK];
        plugin.aux_out = vec![0.0; MAX_BLOCK];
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

    /// A hung editor creation holds the editor Mutex across
    /// vendor GUI code. The audio loop must never block on it:
    /// set_always_on_top records lock-free, a retry within the
    /// deadline stays pending (Ok), and a retry past
    /// EDITOR_OPEN_TIMEOUT_SECS answers immediately with the
    /// named editor-open-timeout failure instead of silently
    /// claiming success.
    /// Tempo-synced plug-ins dereference processContext and
    /// call the event lists every block; null there (the old
    /// Linux behaviour) fails or crashes them while the same
    /// plug-in works on Windows. A 0-input-bus generator must
    /// also get a non-null inputs pointer.
    #[test]
    fn process_data_never_carries_null_events_context_or_bus_arrays() {
        let _mock = MOCK_LOCK.lock().expect("mock lock");
        MOCK_PROCESS_DATA.lock().expect("mock data lock").clear();
        MOCK_PROCESS_MODE.store(0, std::sync::atomic::Ordering::SeqCst);
        let mut plugin = LinuxPlugin::dummy_for_test();
        plugin.processor = Box::into_raw(Box::new(MockProcessor {
            vtable: &MOCK_VTABLE,
        })) as *mut c_void;
        plugin.in_left = vec![0.0; MAX_BLOCK];
        plugin.in_right = vec![0.0; MAX_BLOCK];
        plugin.out_left = vec![0.0; MAX_BLOCK];
        plugin.out_right = vec![0.0; MAX_BLOCK];
        plugin.silence = vec![0.0; MAX_BLOCK];
        plugin.aux_out = vec![0.0; MAX_BLOCK];
        // Generator shape: no input buses at all.
        plugin.input_buses = 0;
        plugin.in_bus_channels = Vec::new();
        plugin.in_channels = 0;
        plugin.rebuild_bus_buffers();
        // Start 5 quarter notes in (bar 2) so bar flooring is
        // observable, then process two 240-frame blocks.
        plugin.process_samples = 5 * 24_000;
        for _ in 0..2 {
            let mut block = vec![0.25f32; 480];
            assert!(plugin.process(&mut block));
        }
        let captured = MOCK_PROCESS_DATA.lock().expect("mock data lock").clone();
        assert_eq!(captured.len(), 2, "one capture per block: {captured:?}");
        for (index, entry) in captured.iter().enumerate() {
            assert!(!entry.inputs_null, "inputs null with 0 buses: {entry:?}");
            assert!(!entry.outputs_null, "outputs null: {entry:?}");
            assert_eq!(entry.num_inputs, 0);
            assert_eq!(entry.input_event_count, Some(0), "input events: {entry:?}");
            assert_eq!(entry.output_event_count, Some(0), "output events: {entry:?}");
            let (state, sample_rate, samples, music, bar, tempo, sig_num, sig_den) =
                entry.context.expect("processContext must not be null");
            // kPlaying | kProjectTimeMusicValid | kTempoValid
            // | kBarPositionValid | kTimeSigValid
            assert_eq!(state, (1 << 1) | (1 << 9) | (1 << 10) | (1 << 11) | (1 << 13));
            assert_eq!(sample_rate, 48_000.0);
            assert_eq!(samples, 120_000 + index as i64 * 240);
            assert!((music - samples as f64 / 24_000.0).abs() < 1e-12);
            assert_eq!(bar, 4.0, "bar position floored to the 4/4 bar");
            assert_eq!(tempo, 120.0);
            assert_eq!((sig_num, sig_den), (4, 4));
        }
    }

    #[test]
    fn empty_event_list_vtable_contract() {
        let mut list = EmptyEventList::new();
        let ptr = list.as_ptr();
        unsafe {
            let vtable = &**(ptr as *const *const IEventListVTable);
            let mut out: *mut c_void = std::ptr::null_mut();
            assert_eq!(
                (vtable.unknown.query_interface)(ptr, &iid_ievent_list(), &mut out),
                K_RESULT_OK
            );
            assert_eq!(out, ptr);
            assert_eq!((vtable.unknown.release)(ptr), 1);
            // Unknown interface: kNoInterface and a null out.
            assert_eq!(
                (vtable.unknown.query_interface)(ptr, &iid_icomponent(), &mut out),
                -1
            );
            assert!(out.is_null());
            // Null arguments are rejected, not dereferenced.
            assert_eq!(
                (vtable.unknown.query_interface)(ptr, std::ptr::null(), &mut out),
                2
            );
            assert_eq!((vtable.get_event_count)(ptr), 0);
            assert_eq!((vtable.get_event)(ptr, 0, std::ptr::null_mut()), 1);
            // Output events are accepted and discarded.
            assert_eq!((vtable.add_event)(ptr, std::ptr::null_mut()), K_RESULT_OK);
            assert_eq!((vtable.get_event_count)(ptr), 0);
            // Over-release floors at 1: the embedded object is
            // reused next block and must never be freed.
            assert_eq!((vtable.unknown.release)(ptr), 1);
            assert_eq!((vtable.unknown.release)(ptr), 1);
        }
        list.reset();
        assert_eq!(
            list.ref_count.load(std::sync::atomic::Ordering::SeqCst),
            1
        );
    }

    #[test]
    fn process_context_transport_math() {
        let start = process_context_at(0);
        assert_eq!(start.project_time_music, 0.0);
        assert_eq!(start.bar_position_music, 0.0);
        // One bar at 120 BPM / 48 kHz is 96_000 samples.
        let bar_two = process_context_at(96_000);
        assert_eq!(bar_two.project_time_music, 4.0);
        assert_eq!(bar_two.bar_position_music, 4.0);
        assert_eq!(bar_two.continous_time_samples, 96_000.0);
        let mid_bar = process_context_at(96_000 + 12_000);
        assert_eq!(mid_bar.project_time_music, 4.5);
        assert_eq!(mid_bar.bar_position_music, 4.0);
    }

    #[test]
    fn hung_editor_creation_never_blocks_audio_loop_calls() {
        let mut plugin = LinuxPlugin::dummy_for_test();
        // Simulate the editor thread stuck in vendor creation:
        // alive, holding the editor Mutex.
        let shared = plugin.editor.clone();
        let (locked_tx, locked_rx) = std::sync::mpsc::channel::<()>();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        plugin.editor_thread = Some(std::thread::spawn(move || {
            let _guard = shared.lock().expect("editor lock");
            let _ = locked_tx.send(());
            let _ = release_rx.recv();
        }));
        locked_rx.recv().expect("editor lock held");
        plugin.editor_open_started = Some(std::time::Instant::now());

        let began = std::time::Instant::now();
        plugin.set_always_on_top(true);
        assert!(plugin
            .desired_always_on_top
            .load(std::sync::atomic::Ordering::SeqCst));
        // Within the deadline: still opening, no false failure.
        assert_eq!(
            plugin
                .open_editor(true, Some((10, 20)))
                .expect("within deadline stays pending"),
            crate::vst3::EditorOpenOutcome::Coalesced,
            "repeat open coalesces; no second editor thread"
        );
        // Past the deadline: named failure, immediately.
        plugin.editor_open_started = Some(
            std::time::Instant::now()
                - std::time::Duration::from_secs(crate::vst3::EDITOR_OPEN_TIMEOUT_SECS + 1),
        );
        let error = plugin
            .open_editor(true, Some((10, 20)))
            .expect_err("past deadline must fail by name");
        assert!(
            error.starts_with("stage=editor-open-timeout: "),
            "unexpected error: {error}"
        );
        assert!(
            began.elapsed() < std::time::Duration::from_secs(2),
            "audio-loop calls blocked on the hung editor lock"
        );
        let _ = release_tx.send(());
        if let Some(thread) = plugin.editor_thread.take() {
            let _ = thread.join();
        }
    }

    /// Always-on-top + remembered position against a real X
    /// server (run under Xvfb: `xvfb-run cargo test`). Without
    /// a display this is a no-op, like the fake-plugin test.
    /// Xvfb has no window manager, so this proves the EWMH
    /// request side: the initial _NET_WM_STATE property carries
    /// _NET_WM_STATE_ABOVE before mapping, the window is created
    /// at the remembered position, and that position reads back
    /// for editor-closed persistence. A real WM honouring the
    /// state remains real-device acceptance.
    #[test]
    fn editor_always_on_top_and_position_apply_on_x11() {
        if std::env::var_os("DISPLAY").is_none() {
            return;
        }
        let x11 = X11::open().expect("X11 opens under Xvfb");
        unsafe {
            let root = (x11.default_root_window)(x11.display);
            let window = (x11.create_simple_window)(x11.display, root, 123, 45, 320, 200, 0, 0, 0);
            assert_ne!(window, 0);
            x11.set_initial_always_on_top(window, true);
            let _ = (x11.map_window)(x11.display, window);
            let _ = (x11.flush)(x11.display);

            // _NET_WM_STATE property contains _NET_WM_STATE_ABOVE.
            let (mut actual_type, mut actual_format) = (0u64, 0i32);
            let (mut item_count, mut bytes_after) = (0u64, 0u64);
            let mut data: *mut u8 = std::ptr::null_mut();
            let status = (x11.get_window_property)(
                x11.display,
                window,
                x11.atom(b"_NET_WM_STATE\0"),
                0,
                16,
                0,
                XA_ATOM,
                &mut actual_type,
                &mut actual_format,
                &mut item_count,
                &mut bytes_after,
                &mut data,
            );
            assert_eq!(status, 0, "XGetWindowProperty succeeds");
            assert_eq!(actual_format, 32);
            assert!(item_count >= 1 && !data.is_null());
            let atoms = std::slice::from_raw_parts(data as *const u64, item_count as usize);
            assert!(
                atoms.contains(&x11.atom(b"_NET_WM_STATE_ABOVE\0")),
                "_NET_WM_STATE must contain _NET_WM_STATE_ABOVE, got {atoms:?}"
            );
            let _ = (x11.x_free)(data as *mut c_void);

            // Created at the remembered position; reads back for
            // editor-closed x/y persistence.
            assert_eq!(x11.root_position(window), Some((123, 45)));
            assert!(x11.root_size().is_some_and(|(w, h)| w >= 320 && h >= 200));

            // Frame extents: absent without a WM (no correction),
            // read back when published so the saved position can
            // be the outer frame origin without reopen drift.
            assert_eq!(x11.frame_extents(window), None);
            let extents = [8u64, 8, 28, 8];
            let _ = (x11.change_property)(
                x11.display,
                window,
                x11.atom(b"_NET_FRAME_EXTENTS\0"),
                XA_CARDINAL,
                32,
                PROP_MODE_REPLACE,
                extents.as_ptr() as *const u8,
                4,
            );
            let _ = (x11.flush)(x11.display);
            assert_eq!(x11.frame_extents(window), Some((8, 28)));

            // Live toggle sends the EWMH client message; with no
            // WM under Xvfb nothing applies it, but it must not
            // error or disturb the window.
            x11.request_always_on_top(window, false);
            x11.request_always_on_top(window, true);
            assert_eq!(x11.root_position(window), Some((123, 45)));

            // A window without always-on-top gets no ABOVE state.
            let plain = (x11.create_simple_window)(x11.display, root, 10, 10, 100, 100, 0, 0, 0);
            assert_ne!(plain, 0);
            x11.set_initial_always_on_top(plain, false);
            let _ = (x11.map_window)(x11.display, plain);
            let _ = (x11.flush)(x11.display);
            let (mut plain_type, mut plain_format) = (0u64, 0i32);
            let (mut plain_count, mut plain_after) = (0u64, 0u64);
            let mut plain_data: *mut u8 = std::ptr::null_mut();
            let status = (x11.get_window_property)(
                x11.display,
                plain,
                x11.atom(b"_NET_WM_STATE\0"),
                0,
                16,
                0,
                XA_ATOM,
                &mut plain_type,
                &mut plain_format,
                &mut plain_count,
                &mut plain_after,
                &mut plain_data,
            );
            assert_eq!(status, 0);
            assert_eq!(plain_count, 0, "no _NET_WM_STATE without always-on-top");
            if !plain_data.is_null() {
                let _ = (x11.x_free)(plain_data as *mut c_void);
            }

            let _ = (x11.destroy_window)(x11.display, plain);
            let _ = (x11.destroy_window)(x11.display, window);
            let _ = (x11.flush)(x11.display);
        }
        x11.close();
    }

    fn mock_plugin() -> LinuxPlugin {
        let mut plugin = LinuxPlugin::dummy_for_test();
        plugin.processor = Box::into_raw(Box::new(MockProcessor {
            vtable: &MOCK_VTABLE,
        })) as *mut c_void;
        plugin.in_left = vec![0.0; MAX_BLOCK];
        plugin.in_right = vec![0.0; MAX_BLOCK];
        plugin.out_left = vec![0.0; MAX_BLOCK];
        plugin.out_right = vec![0.0; MAX_BLOCK];
        plugin.silence = vec![0.0; MAX_BLOCK];
        plugin
    }

    /// performEdit (editor thread) -> coalescing queue ->
    /// inputParameterChanges at the next process block. This
    /// was unwired on Linux: the handler discarded every edit,
    /// so a separated controller's editor never moved the
    /// processor.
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
    /// allocated 2 + input_buses + output_buses Vecs for the
    /// bus/pointer arrays alone.
    #[test]
    fn process_reuses_preallocated_buffers_in_steady_state() {
        let _mock = MOCK_LOCK.lock().expect("mock lock");
        MOCK_PROCESS_MODE.store(0, std::sync::atomic::Ordering::SeqCst);
        let mut plugin = mock_plugin();
        let capacities = |plugin: &LinuxPlugin| {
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
    /// io-change with no component must not dereference null.
    #[test]
    fn poll_latency_change_null_guards() {
        let _mock = MOCK_LOCK.lock().expect("mock lock");
        let mut plugin = LinuxPlugin::dummy_for_test();
        plugin
            .restart_flags
            .store(2 | 8, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(plugin.poll_latency_change(), None);
        let mut plugin = mock_plugin();
        plugin
            .restart_flags
            .store(2 | 8, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(plugin.poll_latency_change(), Some(0));
    }

    #[test]
    fn bundle_dir_resolves_to_contents_so() {
        let base = std::env::temp_dir().join(format!(
            "fluxer-vst3-linux-test-{}",
            std::process::id()
        ));
        let contents = base.join("Fake.vst3").join("Contents").join("x86_64-linux");
        std::fs::create_dir_all(&contents).expect("create bundle dirs");
        std::fs::write(contents.join("Fake.so"), b"not a real plugin").expect("write so");
        let bundle = base.join("Fake.vst3");
        assert_eq!(
            resolve_bundle_so(bundle.to_str().expect("utf8 path")),
            contents.join("Fake.so").to_string_lossy()
        );
        // A plain .so/.vst3 file path is passed through unchanged.
        assert_eq!(resolve_bundle_so("/tmp/x/Plugin.so"), "/tmp/x/Plugin.so");
        assert_eq!(resolve_bundle_so("/tmp/x/Plugin.vst3"), "/tmp/x/Plugin.vst3");
        // A nonexistent path is passed through (dlopen reports it).
        assert_eq!(
            resolve_bundle_so("/nonexistent/Plugin.vst3"),
            "/nonexistent/Plugin.vst3"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn scan_nonexistent_path_is_graceful_error() {
        let error = scan_plugin("/nonexistent/definitely-not-a-plugin.vst3")
            .expect_err("scan of a nonexistent path must fail");
        assert!(error.contains("dlopen failed"), "unexpected error: {error}");
    }

    #[test]
    fn scan_non_vst3_shared_object_is_graceful_error() {
        // A real system library without GetPluginFactory must fail
        // the scan cleanly, never crash. Skipped where absent.
        let path = "/lib/x86_64-linux-gnu/libpulse.so.0";
        if !std::path::Path::new(path).exists() {
            return;
        }
        let error = scan_plugin(path).expect_err("libpulse is not a VST3 module");
        assert!(
            error.contains("GetPluginFactory"),
            "unexpected error: {error}"
        );
    }

    /// End-to-end load/process against a synthetic VST3 module.
    /// Set FLUXER_FAKE_VST3 to a .so/.vst3 path whose single audio
    /// class doubles its input and reports 128 samples of latency;
    /// without the env var this test is a no-op. Real third-party
    /// plugins remain unverified.
    #[test]
    fn fake_plugin_loads_processes_and_rejects_wrong_class_id() {
        let Ok(path) = std::env::var("FLUXER_FAKE_VST3") else {
            return;
        };
        let scan = scan_plugin(&path).expect("fake plugin scans");
        let classes = scan["classes"].as_array().expect("classes array");
        assert_eq!(classes.len(), 1);
        let class_id = classes[0]["classId"].as_str().expect("classId").to_string();
        assert_eq!(classes[0]["category"], "Audio Module Class");

        let slot = |class_id: Option<String>| SlotConfig {
            id: "test-slot".into(),
            class_id,
            name: String::new(),
            path: path.clone(),
            enabled: true,
            bypassed: false,
            state_base64: None,
            builtin_kind: None,
            builtin_params: None,
        };

        // A pinned classId that does not exist is an error, never a
        // silent substitution with another class.
        let wrong = load_plugin(&slot(Some("00000000000000000000000000000000".into())));
        assert!(wrong.is_err(), "wrong classId must fail to load");

        let mut load_slot = slot(Some(class_id));
        load_slot.state_base64 = Some("RkFLRQ==".into()); // "FAKE" state blob
        let mut plugin = load_plugin(&load_slot).expect("fake plugin loads");
        assert_eq!(plugin.latency_samples, 128);
        let mut block = vec![0.25f32, -0.5, 0.1, 0.2];
        assert!(plugin.process(&mut block), "process must succeed");
        assert_eq!(block, vec![0.5, -1.0, 0.2, 0.4]);
        assert_eq!(plugin.poll_latency_change(), None);
        // Editor without a display must fail honestly (Wayland/X11),
        // not crash. With a display (e.g. Xvfb) it must open; the
        // drop at the end of this test then closes the editor
        // thread, detaches the view and unloads the module.
        if std::env::var_os("DISPLAY").is_none() {
            let error = plugin.inner.open_editor(true, Some((40, 30))).expect_err("no display, no editor");
            assert!(error.contains("X11"), "unexpected error: {error}");
        } else {
            plugin.inner.open_editor(true, Some((40, 30))).expect("editor opens with a display");
            std::thread::sleep(std::time::Duration::from_millis(500));
        }
    }

    // -- IHostApplication / IConnectionPoint mocks ------------------
    // A separated processor/controller pair as a real plug-in
    // presents it: the component does not expose IEditController,
    // the factory creates the controller, and both halves expose
    // IConnectionPoint. The controller's initialize acts like a
    // real plug-in: it QIs the host context for IHostApplication,
    // reads getName, allocates an IMessage through createInstance
    // and round-trips an attribute, and probes an unknown cid.
    #[derive(Default)]
    struct HostMockRecord {
        component_initialize_host: usize,
        controller_initialize_host: usize,
        host_name: String,
        message_roundtrip: i64,
        unknown_cid_result: i32,
        connects: Vec<(usize, usize)>,
        disconnects: Vec<(usize, usize)>,
    }
    static HOST_MOCK: std::sync::Mutex<HostMockRecord> =
        std::sync::Mutex::new(HostMockRecord {
            component_initialize_host: 0,
            controller_initialize_host: 0,
            host_name: String::new(),
            message_roundtrip: 0,
            unknown_cid_result: 0,
            connects: Vec::new(),
            disconnects: Vec::new(),
        });

    #[repr(C)]
    struct MockConnectionPoint {
        vtable: *const IConnectionPointVTable,
        ref_count: std::sync::atomic::AtomicU32,
    }
    unsafe extern "C" fn mock_cp_qi(
        this: *mut c_void,
        iid: *const Tuid,
        out: *mut *mut c_void,
    ) -> Tresult {
        let iid = &*iid;
        if *iid == iid_funknown() || *iid == iid_iconnection_point() {
            *out = this;
            mock_cp_add_ref(this);
            K_RESULT_OK
        } else {
            *out = std::ptr::null_mut();
            -1
        }
    }
    unsafe extern "C" fn mock_cp_add_ref(this: *mut c_void) -> u32 {
        (*(this as *const MockConnectionPoint))
            .ref_count
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1
    }
    unsafe extern "C" fn mock_cp_release(this: *mut c_void) -> u32 {
        let count = (*(this as *const MockConnectionPoint))
            .ref_count
            .fetch_sub(1, std::sync::atomic::Ordering::SeqCst)
            - 1;
        if count == 0 {
            drop(Box::from_raw(this as *mut MockConnectionPoint));
        }
        count
    }
    unsafe extern "C" fn mock_cp_connect(this: *mut c_void, other: *mut c_void) -> Tresult {
        HOST_MOCK
            .lock()
            .expect("host mock lock")
            .connects
            .push((this as usize, other as usize));
        K_RESULT_OK
    }
    unsafe extern "C" fn mock_cp_disconnect(this: *mut c_void, other: *mut c_void) -> Tresult {
        HOST_MOCK
            .lock()
            .expect("host mock lock")
            .disconnects
            .push((this as usize, other as usize));
        K_RESULT_OK
    }
    unsafe extern "C" fn mock_cp_notify(_this: *mut c_void, _message: *mut c_void) -> Tresult {
        K_RESULT_OK
    }
    static MOCK_CP_VTABLE: IConnectionPointVTable = IConnectionPointVTable {
        unknown: FUnknownVTable {
            query_interface: mock_cp_qi,
            add_ref: mock_cp_add_ref,
            release: mock_cp_release,
        },
        connect: mock_cp_connect,
        disconnect: mock_cp_disconnect,
        notify: mock_cp_notify,
    };
    fn mock_connection_point() -> *mut c_void {
        Box::into_raw(Box::new(MockConnectionPoint {
            vtable: &MOCK_CP_VTABLE,
            ref_count: std::sync::atomic::AtomicU32::new(1),
        })) as *mut c_void
    }

    #[repr(C)]
    struct MockComponent {
        vtable: *const IComponentVTable,
        ref_count: std::sync::atomic::AtomicU32,
        connection: *mut c_void,
    }
    unsafe extern "C" fn mock_component_qi(
        this: *mut c_void,
        iid: *const Tuid,
        out: *mut *mut c_void,
    ) -> Tresult {
        let iid = &*iid;
        if *iid == iid_funknown() || *iid == iid_icomponent() {
            *out = this;
            mock_component_add_ref(this);
            K_RESULT_OK
        } else if *iid == iid_iconnection_point() {
            let connection = (*(this as *const MockComponent)).connection;
            *out = connection;
            mock_cp_add_ref(connection);
            K_RESULT_OK
        } else {
            // No IEditController: separated controller.
            *out = std::ptr::null_mut();
            -1
        }
    }
    unsafe extern "C" fn mock_component_add_ref(this: *mut c_void) -> u32 {
        (*(this as *const MockComponent))
            .ref_count
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1
    }
    unsafe extern "C" fn mock_component_release(this: *mut c_void) -> u32 {
        let count = (*(this as *const MockComponent))
            .ref_count
            .fetch_sub(1, std::sync::atomic::Ordering::SeqCst)
            - 1;
        if count == 0 {
            drop(Box::from_raw(this as *mut MockComponent));
        }
        count
    }
    unsafe extern "C" fn mock_component_initialize(
        _this: *mut c_void,
        host: *mut c_void,
    ) -> Tresult {
        HOST_MOCK.lock().expect("host mock lock").component_initialize_host = host as usize;
        if host.is_null() { 1 } else { K_RESULT_OK }
    }
    unsafe extern "C" fn mock_component_terminate(_this: *mut c_void) -> Tresult {
        K_RESULT_OK
    }
    unsafe extern "C" fn mock_get_controller_class_id(
        _this: *mut c_void,
        cid: *mut Tuid,
    ) -> Tresult {
        *cid = [7; 16];
        K_RESULT_OK
    }
    unsafe extern "C" fn mock_bus_count(_t: *mut c_void, _a: i32, _b: i32) -> i32 {
        1
    }
    unsafe extern "C" fn mock_bus_info(
        _t: *mut c_void,
        _a: i32,
        _b: i32,
        _c: i32,
        _d: *mut c_void,
    ) -> Tresult {
        K_RESULT_OK
    }
    unsafe extern "C" fn mock_routing(
        _t: *mut c_void,
        _a: *mut c_void,
        _b: *mut c_void,
    ) -> Tresult {
        1
    }
    unsafe extern "C" fn mock_activate_bus(
        _t: *mut c_void,
        _a: i32,
        _b: i32,
        _c: i32,
        _d: u8,
    ) -> Tresult {
        K_RESULT_OK
    }
    unsafe extern "C" fn mock_state(_t: *mut c_void, _s: *mut c_void) -> Tresult {
        K_RESULT_OK
    }
    static MOCK_COMPONENT_VTABLE: IComponentVTable = IComponentVTable {
        unknown: FUnknownVTable {
            query_interface: mock_component_qi,
            add_ref: mock_component_add_ref,
            release: mock_component_release,
        },
        initialize: mock_component_initialize,
        terminate: mock_component_terminate,
        get_controller_class_id: mock_get_controller_class_id,
        set_io_mode: mock_i32,
        get_bus_count: mock_bus_count,
        get_bus_info: mock_bus_info,
        get_routing_info: mock_routing,
        activate_bus: mock_activate_bus,
        set_active: mock_u8,
        set_state: mock_state,
        get_state: mock_state,
    };

    #[repr(C)]
    struct MockController {
        vtable: *const IEditControllerVTable,
        ref_count: std::sync::atomic::AtomicU32,
        connection: *mut c_void,
    }
    unsafe extern "C" fn mock_controller_qi(
        this: *mut c_void,
        iid: *const Tuid,
        out: *mut *mut c_void,
    ) -> Tresult {
        let iid = &*iid;
        if *iid == iid_funknown() || *iid == iid_iedit_controller() {
            *out = this;
            mock_controller_add_ref(this);
            K_RESULT_OK
        } else if *iid == iid_iconnection_point() {
            let connection = (*(this as *const MockController)).connection;
            *out = connection;
            mock_cp_add_ref(connection);
            K_RESULT_OK
        } else {
            *out = std::ptr::null_mut();
            -1
        }
    }
    unsafe extern "C" fn mock_controller_add_ref(this: *mut c_void) -> u32 {
        (*(this as *const MockController))
            .ref_count
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1
    }
    unsafe extern "C" fn mock_controller_release(this: *mut c_void) -> u32 {
        let count = (*(this as *const MockController))
            .ref_count
            .fetch_sub(1, std::sync::atomic::Ordering::SeqCst)
            - 1;
        if count == 0 {
            drop(Box::from_raw(this as *mut MockController));
        }
        count
    }
    unsafe extern "C" fn mock_controller_initialize(
        _this: *mut c_void,
        host: *mut c_void,
    ) -> Tresult {
        HOST_MOCK.lock().expect("host mock lock").controller_initialize_host = host as usize;
        if host.is_null() {
            return 1; // a real separated controller cannot work hostless
        }
        // Act like a real plug-in using its host context.
        let Some(host_iface) = query_interface(host, &iid_ihost_application()) else {
            return 1;
        };
        let host_vtable = &**(host_iface as *const *const IHostApplicationVTable);
        let mut name = [0u16; 128];
        if (host_vtable.get_name)(host_iface, name.as_mut_ptr()) == K_RESULT_OK {
            let len = name.iter().position(|unit| *unit == 0).unwrap_or(name.len());
            HOST_MOCK.lock().expect("host mock lock").host_name =
                String::from_utf16_lossy(&name[..len]);
        }
        let mut message: *mut c_void = std::ptr::null_mut();
        let result = (host_vtable.create_instance)(
            host_iface,
            &iid_imessage(),
            &iid_imessage(),
            &mut message,
        );
        if result != K_RESULT_OK || message.is_null() {
            release(host_iface);
            return 1;
        }
        let message_vtable = &**(message as *const *const IMessageVTable);
        (message_vtable.set_message_id)(message, b"MockMessage\0".as_ptr() as *const c_char);
        let attributes = (message_vtable.get_attributes)(message);
        let attr_vtable = &**(attributes as *const *const IAttributeListVTable);
        (attr_vtable.set_int)(attributes, b"answer\0".as_ptr() as *const c_char, 42);
        let mut answer: i64 = 0;
        (attr_vtable.get_int)(attributes, b"answer\0".as_ptr() as *const c_char, &mut answer);
        HOST_MOCK.lock().expect("host mock lock").message_roundtrip = answer;
        release(message);
        // Unknown class id must be an error, never a bogus object.
        let mut bogus: *mut c_void = std::ptr::null_mut();
        let unknown = (host_vtable.create_instance)(
            host_iface,
            &[9; 16],
            &iid_imessage(),
            &mut bogus,
        );
        HOST_MOCK.lock().expect("host mock lock").unknown_cid_result = unknown;
        assert!(bogus.is_null(), "unknown cid must not vend an object");
        release(host_iface);
        K_RESULT_OK
    }
    unsafe extern "C" fn mock_param_count(_t: *mut c_void) -> i32 {
        0
    }
    unsafe extern "C" fn mock_param_info(_t: *mut c_void, _a: i32, _b: *mut c_void) -> Tresult {
        1
    }
    unsafe extern "C" fn mock_param_string(
        _t: *mut c_void,
        _a: u32,
        _b: f64,
        _c: *mut u16,
    ) -> Tresult {
        1
    }
    unsafe extern "C" fn mock_param_value(
        _t: *mut c_void,
        _a: u32,
        _b: *mut u16,
        _c: *mut f64,
    ) -> Tresult {
        1
    }
    unsafe extern "C" fn mock_param_convert(_t: *mut c_void, _a: u32, value: f64) -> f64 {
        value
    }
    unsafe extern "C" fn mock_param_normalized(_t: *mut c_void, _a: u32) -> f64 {
        0.0
    }
    unsafe extern "C" fn mock_set_param(_t: *mut c_void, _a: u32, _b: f64) -> Tresult {
        K_RESULT_OK
    }
    unsafe extern "C" fn mock_set_handler(_t: *mut c_void, _a: *mut c_void) -> Tresult {
        K_RESULT_OK
    }
    unsafe extern "C" fn mock_create_view(
        _t: *mut c_void,
        _a: *const c_char,
    ) -> *mut c_void {
        std::ptr::null_mut()
    }
    static MOCK_CONTROLLER_VTABLE: IEditControllerVTable = IEditControllerVTable {
        unknown: FUnknownVTable {
            query_interface: mock_controller_qi,
            add_ref: mock_controller_add_ref,
            release: mock_controller_release,
        },
        initialize: mock_controller_initialize,
        terminate: mock_component_terminate,
        set_component_state: mock_state,
        set_state: mock_state,
        get_state: mock_state,
        get_parameter_count: mock_param_count,
        get_parameter_info: mock_param_info,
        get_param_string_by_value: mock_param_string,
        get_param_value_by_string: mock_param_value,
        normalized_param_to_plain: mock_param_convert,
        plain_param_to_normalized: mock_param_convert,
        get_param_normalized: mock_param_normalized,
        set_param_normalized: mock_set_param,
        set_component_handler: mock_set_handler,
        create_view: mock_create_view,
    };

    #[repr(C)]
    struct MockFactory {
        vtable: *const IPluginFactoryVTable,
        ref_count: std::sync::atomic::AtomicU32,
        controller: *mut c_void,
    }
    unsafe extern "C" fn mock_factory_qi(
        this: *mut c_void,
        iid: *const Tuid,
        out: *mut *mut c_void,
    ) -> Tresult {
        let iid = &*iid;
        if *iid == iid_funknown() || *iid == factory_iid() {
            *out = this;
            mock_factory_add_ref(this);
            K_RESULT_OK
        } else {
            *out = std::ptr::null_mut();
            -1
        }
    }
    unsafe extern "C" fn mock_factory_add_ref(this: *mut c_void) -> u32 {
        (*(this as *const MockFactory))
            .ref_count
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1
    }
    unsafe extern "C" fn mock_factory_release(this: *mut c_void) -> u32 {
        let count = (*(this as *const MockFactory))
            .ref_count
            .fetch_sub(1, std::sync::atomic::Ordering::SeqCst)
            - 1;
        if count == 0 {
            drop(Box::from_raw(this as *mut MockFactory));
        }
        count
    }
    unsafe extern "C" fn mock_factory_info(_t: *mut c_void, _a: *mut c_void) -> Tresult {
        K_RESULT_OK
    }
    unsafe extern "C" fn mock_factory_count(_t: *mut c_void) -> i32 {
        1
    }
    unsafe extern "C" fn mock_factory_class_info(
        _t: *mut c_void,
        _a: i32,
        _b: *mut PClassInfo,
    ) -> Tresult {
        K_RESULT_OK
    }
    unsafe extern "C" fn mock_factory_create(
        this: *mut c_void,
        _cid: *const Tuid,
        iid: *const Tuid,
        obj: *mut *mut c_void,
    ) -> Tresult {
        if *iid != iid_iedit_controller() {
            *obj = std::ptr::null_mut();
            return -1;
        }
        // Ownership of the mock's single reference transfers.
        *obj = (*(this as *const MockFactory)).controller;
        K_RESULT_OK
    }
    static MOCK_FACTORY_VTABLE: IPluginFactoryVTable = IPluginFactoryVTable {
        unknown: FUnknownVTable {
            query_interface: mock_factory_qi,
            add_ref: mock_factory_add_ref,
            release: mock_factory_release,
        },
        get_factory_info: mock_factory_info,
        count_classes: mock_factory_count,
        get_class_info: mock_factory_class_info,
        create_instance: mock_factory_create,
    };

    /// IHostApplication contract: getName, QI (incl. the
    /// IPlugInterfaceSupport sub-object), createInstance vending
    /// usable IMessage/IAttributeList objects, and an error (with
    /// a null out-pointer) for unknown/mismatched class ids.
    #[test]
    fn host_application_create_instance_contract() {
        let host = host_application();
        assert!(!host.is_null());
        unsafe {
            let vtable = &**(host as *const *const IHostApplicationVTable);
            let mut name = [0u16; 128];
            assert_eq!((vtable.get_name)(host, name.as_mut_ptr()), K_RESULT_OK);
            let len = name.iter().position(|unit| *unit == 0).unwrap_or(name.len());
            assert_eq!(String::from_utf16_lossy(&name[..len]), "Fluxer Studio");
            assert_eq!((vtable.get_name)(host, std::ptr::null_mut()), 2);

            // QI: host itself, support sub-object, unknown.
            let queried = query_interface(host, &iid_ihost_application()).expect("host QI");
            assert_eq!(queried, host);
            release(queried);
            let support =
                query_interface(host, &iid_iplug_interface_support()).expect("support QI");
            assert_ne!(support, host, "support is a sub-object");
            let support_vtable = &**(support as *const *const IPlugInterfaceSupportVTable);
            for supported in [
                iid_ihost_application(),
                iid_iplug_interface_support(),
                iid_imessage(),
                iid_iattribute_list(),
            ] {
                assert_eq!(
                    (support_vtable.is_plug_interface_supported)(support, &supported),
                    K_RESULT_OK
                );
            }
            assert_eq!(
                (support_vtable.is_plug_interface_supported)(support, &[3; 16]),
                1,
                "unsupported interface must not be claimed"
            );
            // QI back from the sub-object reaches the host base.
            let back = query_interface(support, &iid_ihost_application()).expect("support->host");
            assert_eq!(back, host);
            release(back);
            release(support);
            assert!(query_interface(host, &[3; 16]).is_none());

            // createInstance(IMessage): id + attribute round-trips.
            let mut message: *mut c_void = std::ptr::null_mut();
            assert_eq!(
                (vtable.create_instance)(host, &iid_imessage(), &iid_imessage(), &mut message),
                K_RESULT_OK
            );
            assert!(!message.is_null());
            let message_vtable = &**(message as *const *const IMessageVTable);
            (message_vtable.set_message_id)(
                message,
                b"PresetData\0".as_ptr() as *const c_char,
            );
            assert_eq!(
                CStr::from_ptr((message_vtable.get_message_id)(message))
                    .to_string_lossy(),
                "PresetData"
            );
            let attributes = (message_vtable.get_attributes)(message);
            assert!(!attributes.is_null());
            assert_eq!(
                (message_vtable.get_attributes)(message),
                attributes,
                "attribute list is created once and kept"
            );
            let attr = &**(attributes as *const *const IAttributeListVTable);
            assert_eq!(
                (attr.set_int)(attributes, b"i\0".as_ptr() as *const c_char, -5),
                K_RESULT_OK
            );
            let mut int_value: i64 = 0;
            assert_eq!(
                (attr.get_int)(attributes, b"i\0".as_ptr() as *const c_char, &mut int_value),
                K_RESULT_OK
            );
            assert_eq!(int_value, -5);
            assert_eq!(
                (attr.set_float)(attributes, b"f\0".as_ptr() as *const c_char, 0.25),
                K_RESULT_OK
            );
            let mut float_value: f64 = 0.0;
            assert_eq!(
                (attr.get_float)(attributes, b"f\0".as_ptr() as *const c_char, &mut float_value),
                K_RESULT_OK
            );
            assert_eq!(float_value, 0.25);
            let text: Vec<u16> = "hello".encode_utf16().chain(std::iter::once(0)).collect();
            assert_eq!(
                (attr.set_string)(attributes, b"s\0".as_ptr() as *const c_char, text.as_ptr()),
                K_RESULT_OK
            );
            let mut text_out = [0u16; 32];
            assert_eq!(
                (attr.get_string)(
                    attributes,
                    b"s\0".as_ptr() as *const c_char,
                    text_out.as_mut_ptr(),
                    (text_out.len() * 2) as u32,
                ),
                K_RESULT_OK
            );
            assert_eq!(&text_out[..6], &text[..]);
            let blob = [1u8, 2, 3, 4];
            assert_eq!(
                (attr.set_binary)(
                    attributes,
                    b"b\0".as_ptr() as *const c_char,
                    blob.as_ptr() as *const c_void,
                    blob.len() as u32,
                ),
                K_RESULT_OK
            );
            let (mut blob_ptr, mut blob_size) = (std::ptr::null::<c_void>(), 0u32);
            assert_eq!(
                (attr.get_binary)(
                    attributes,
                    b"b\0".as_ptr() as *const c_char,
                    &mut blob_ptr,
                    &mut blob_size,
                ),
                K_RESULT_OK
            );
            assert_eq!(blob_size, 4);
            assert_eq!(std::slice::from_raw_parts(blob_ptr as *const u8, 4), &blob);
            // Missing key and wrong type are kResultFalse, not OK.
            assert_eq!(
                (attr.get_int)(attributes, b"missing\0".as_ptr() as *const c_char, &mut int_value),
                1
            );
            assert_eq!(
                (attr.get_float)(attributes, b"i\0".as_ptr() as *const c_char, &mut float_value),
                1
            );
            release(message);

            // createInstance(IAttributeList) via FUnknown iid.
            let mut list: *mut c_void = std::ptr::null_mut();
            assert_eq!(
                (vtable.create_instance)(
                    host,
                    &iid_iattribute_list(),
                    &iid_funknown(),
                    &mut list,
                ),
                K_RESULT_OK
            );
            assert!(!list.is_null());
            let list_vtable = &**(list as *const *const IAttributeListVTable);
            assert_eq!(
                (list_vtable.set_int)(list, b"x\0".as_ptr() as *const c_char, 9),
                K_RESULT_OK
            );
            let mut list_value: i64 = 0;
            assert_eq!(
                (list_vtable.get_int)(list, b"x\0".as_ptr() as *const c_char, &mut list_value),
                K_RESULT_OK
            );
            assert_eq!(list_value, 9);
            release(list);

            // Unknown cid / mismatched iid: error, out cleared.
            let sentinel = 1usize as *mut c_void;
            let mut obj = sentinel;
            assert_eq!(
                (vtable.create_instance)(host, &[9; 16], &iid_imessage(), &mut obj),
                -1,
                "unknown cid must return an error"
            );
            assert!(obj.is_null(), "unknown cid must clear the out-pointer");
            obj = sentinel;
            assert_eq!(
                (vtable.create_instance)(
                    host,
                    &iid_imessage(),
                    &iid_iattribute_list(),
                    &mut obj,
                ),
                -1,
                "mismatched iid must return an error"
            );
            assert!(obj.is_null());
            assert_eq!(
                (vtable.create_instance)(
                    host,
                    std::ptr::null(),
                    &iid_imessage(),
                    &mut obj,
                ),
                2
            );

            assert_eq!(host_release(host), 0, "balanced refcounts free the host");
        }
    }

    /// Separated controller end-to-end (mock): component and
    /// controller initialize both receive the non-null host, the
    /// controller uses it (getName/createInstance), and the
    /// halves are connected through IConnectionPoint both ways,
    /// then disconnected both ways exactly once.
    #[test]
    fn separated_controller_gets_host_and_connection_points() {
        *HOST_MOCK.lock().expect("host mock lock") = HostMockRecord::default();
        let component_cp = mock_connection_point();
        let controller_cp = mock_connection_point();
        let component = Box::into_raw(Box::new(MockComponent {
            vtable: &MOCK_COMPONENT_VTABLE,
            ref_count: std::sync::atomic::AtomicU32::new(1),
            connection: component_cp,
        })) as *mut c_void;
        let controller = Box::into_raw(Box::new(MockController {
            vtable: &MOCK_CONTROLLER_VTABLE,
            ref_count: std::sync::atomic::AtomicU32::new(1),
            connection: controller_cp,
        })) as *mut c_void;
        let factory = Box::into_raw(Box::new(MockFactory {
            vtable: &MOCK_FACTORY_VTABLE,
            ref_count: std::sync::atomic::AtomicU32::new(1),
            controller,
        })) as *mut c_void;
        let host = host_application();
        let handler = component_handler(
            std::sync::Arc::new(std::sync::atomic::AtomicI32::new(0)),
            std::sync::Arc::new(std::sync::Mutex::new(Vec::new())),
            std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        );
        let mut shared = EditorShared {
            factory,
            host,
            component,
            controller: std::ptr::null_mut(),
            component_connection: std::ptr::null_mut(),
            controller_connection: std::ptr::null_mut(),
            controller_separated: false,
            view: std::ptr::null_mut(),
            editor_window: None,
            handler,
            name: "mock".into(),
            slot_id: "mock".into(),
            controller_state: Vec::new(),
            editor_open: false,
        };
        unsafe {
            // The exact helper load_plugin uses for the component.
            let component_vtable = &**(component as *const *const IComponentVTable);
            assert_eq!(
                initialize_with_host(component_vtable.initialize, component, host),
                K_RESULT_OK
            );
        }
        let ensured = ensure_controller(&mut shared).expect("mock controller ensures");
        assert_eq!(ensured, controller);
        {
            let record = HOST_MOCK.lock().expect("host mock lock");
            assert_eq!(record.component_initialize_host, host as usize);
            assert_ne!(record.component_initialize_host, 0, "component host was null");
            assert_eq!(record.controller_initialize_host, host as usize);
            assert_ne!(record.controller_initialize_host, 0, "controller host was null");
            assert_eq!(record.host_name, "Fluxer Studio");
            assert_eq!(record.message_roundtrip, 42);
            assert_eq!(record.unknown_cid_result, -1);
            assert_eq!(
                record.connects,
                vec![
                    (component_cp as usize, controller_cp as usize),
                    (controller_cp as usize, component_cp as usize),
                ],
                "halves must connect both ways"
            );
        }
        assert!(shared.controller_separated);
        assert_eq!(shared.component_connection, component_cp);
        assert_eq!(shared.controller_connection, controller_cp);

        disconnect_connection_points(&mut shared);
        disconnect_connection_points(&mut shared); // idempotent
        {
            let record = HOST_MOCK.lock().expect("host mock lock");
            assert_eq!(
                record.disconnects,
                vec![
                    (component_cp as usize, controller_cp as usize),
                    (controller_cp as usize, component_cp as usize),
                ],
                "halves must disconnect both ways exactly once"
            );
        }
        assert!(shared.component_connection.is_null());
        assert!(shared.controller_connection.is_null());

        unsafe {
            release(shared.controller);
            release(component);
            release(factory);
            release(handler);
            // Mock-owned CP references (shared refs already released).
            release(component_cp);
            release(controller_cp);
            assert_eq!(host_release(host), 0);
        }
    }

    #[test]
    fn memory_stream_seek_saturates_and_stays_inside_the_state_cap() {
        let stream = memory_stream(b"abcd".to_vec());
        let mut at: i64 = -1;
        unsafe {
            // i64::MAX from kIBSeekEnd: base(4)+pos overflowed.
            assert_eq!(stream_seek(stream, i64::MAX, 2, &mut at), K_RESULT_OK);
            assert_eq!(at, crate::vst3::MAX_PLUGIN_STATE_BYTES as i64);
            // Read past the end: zero bytes, no OOB pointer.
            let mut buf = [0u8; 8];
            let mut read: i32 = -1;
            assert_eq!(
                stream_read(stream, buf.as_mut_ptr() as *mut c_void, 8, &mut read),
                K_RESULT_OK
            );
            assert_eq!(read, 0);
            // Write at the cap is rejected whole, never resized.
            let mut written: i32 = -1;
            assert_eq!(
                stream_write(stream, buf.as_mut_ptr() as *mut c_void, 1, &mut written),
                1
            );
            assert_eq!(written, 0);
            // Extreme negative seek clamps to 0 and data is intact.
            assert_eq!(stream_seek(stream, i64::MIN, 1, &mut at), K_RESULT_OK);
            assert_eq!(at, 0);
            assert_eq!(
                stream_read(stream, buf.as_mut_ptr() as *mut c_void, 4, &mut read),
                K_RESULT_OK
            );
            assert_eq!(&buf[..4], b"abcd");
            stream_release(stream);
        }
    }
    #[test]
    fn plugin_driven_host_objects_are_bounded_and_refcounted() {
        // ParamValueQueue: addPoint past the cap fails and the
        // queue does not grow (plug-in-driven allocation on the
        // audio thread otherwise).
        let mut queue = ParamValueQueue::new(7);
        for index in 0..PARAM_POINTS_CAP {
            assert_eq!(queue.add_point(0, 0.5), Some(index as i32));
        }
        assert_eq!(queue.add_point(0, 0.5), None);
        assert_eq!(queue.point_count, PARAM_POINTS_CAP);
        unsafe {
            let queue_ptr = &mut queue as *mut ParamValueQueue as *mut c_void;
            let mut index = -1i32;
            assert_eq!(queue_add_point(queue_ptr, 0, 0.5, &mut index), 1);
            assert_eq!(index, -1, "index untouched on cap failure");
        }

        // Attribute list: oversize binary rejected before any
        // copy; entry cap rejects new keys but allows replacing.
        let list = host_attribute_list();
        unsafe {
            let byte = 0u8;
            let id = std::ffi::CString::new("blob").unwrap();
            assert_eq!(
                attr_set_binary(
                    list,
                    id.as_ptr(),
                    &byte as *const u8 as *const c_void,
                    (crate::vst3::MAX_PLUGIN_STATE_BYTES + 1) as u32,
                ),
                1
            );
            let mut data: *const c_void = std::ptr::null();
            let mut size = 0u32;
            assert_eq!(attr_get_binary(list, id.as_ptr(), &mut data, &mut size), 1);
            for n in 0..ATTR_MAX_ENTRIES {
                let key = std::ffi::CString::new(format!("k{n}")).unwrap();
                assert_eq!(attr_set_int(list, key.as_ptr(), n as i64), K_RESULT_OK);
            }
            let extra = std::ffi::CString::new("extra").unwrap();
            assert_eq!(attr_set_int(list, extra.as_ptr(), 1), 1);
            let first = std::ffi::CString::new("k0").unwrap();
            assert_eq!(attr_set_int(list, first.as_ptr(), 42), K_RESULT_OK);
            let mut value = 0i64;
            assert_eq!(attr_get_int(list, first.as_ptr(), &mut value), K_RESULT_OK);
            assert_eq!(value, 42);
            release(list);
        }

        // Vendor ViewRect extremes clamp instead of overflowing.
        assert_eq!(
            editor_window_size(&ViewRect {
                left: i32::MIN,
                top: i32::MIN,
                right: i32::MAX,
                bottom: i32::MAX,
            }),
            (2400, 1600)
        );
        assert_eq!(
            editor_window_size(&ViewRect { left: 100, top: 50, right: 50, bottom: 50 }),
            (200, 150)
        );
        assert_eq!(
            editor_window_size(&ViewRect { left: 0, top: 0, right: 800, bottom: 600 }),
            (800, 600)
        );

        // Stream/handler QI null guards and atomic refcounts.
        let stream = memory_stream(Vec::new());
        let handler = component_handler(
            std::sync::Arc::new(std::sync::atomic::AtomicI32::new(0)),
            std::sync::Arc::new(std::sync::Mutex::new(Vec::new())),
            std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        );
        unsafe {
            let mut out: *mut c_void = std::ptr::null_mut();
            assert_eq!(stream_qi(stream, std::ptr::null(), &mut out), 2);
            assert_eq!(handler_qi(handler, std::ptr::null(), &mut out), 2);
            assert_eq!(stream_add_ref(stream), 2);
            assert_eq!(stream_release(stream), 1);
            assert_eq!(handler_add_ref(handler), 2);
            assert_eq!(handler_release(handler), 1);
            assert_eq!(stream_release(stream), 0);
            assert_eq!(handler_release(handler), 0);
        }
    }

    // --- IPlugFrame / IRunLoop mocks ---

    #[repr(C)]
    struct MockRunLoopHandler {
        timer_vtable: *const ITimerHandlerVTable,
        ref_count: std::sync::atomic::AtomicU32,
        timer_calls: std::sync::atomic::AtomicU32,
        fd_calls: std::sync::atomic::AtomicU32,
        last_fd: std::sync::atomic::AtomicI32,
        // When set, onTimer unregisters itself (reentrancy probe).
        frame: std::sync::atomic::AtomicUsize,
        unregister_self: std::sync::atomic::AtomicBool,
    }
    unsafe extern "C" fn mock_handler_qi(
        this: *mut c_void,
        _iid: *const Tuid,
        out: *mut *mut c_void,
    ) -> Tresult {
        *out = this;
        mock_handler_add_ref(this);
        K_RESULT_OK
    }
    unsafe extern "C" fn mock_handler_add_ref(this: *mut c_void) -> u32 {
        (*(this as *const MockRunLoopHandler))
            .ref_count
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1
    }
    unsafe extern "C" fn mock_handler_release(this: *mut c_void) -> u32 {
        let handler = &*(this as *const MockRunLoopHandler);
        let previous = handler
            .ref_count
            .fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
        if previous == 1 {
            drop(Box::from_raw(this as *mut MockRunLoopHandler));
            0
        } else {
            previous - 1
        }
    }
    unsafe extern "C" fn mock_on_timer(this: *mut c_void) {
        let handler = &*(this as *const MockRunLoopHandler);
        handler
            .timer_calls
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        if handler
            .unregister_self
            .load(std::sync::atomic::Ordering::SeqCst)
        {
            let frame = handler.frame.load(std::sync::atomic::Ordering::SeqCst) as *mut c_void;
            if !frame.is_null() {
                let mut runloop: *mut c_void = std::ptr::null_mut();
                if frame_qi(frame, &iid_irun_loop(), &mut runloop) == K_RESULT_OK {
                    let vtable = &**(runloop as *const *const IRunLoopVTable);
                    (vtable.unregister_timer)(runloop, this);
                    release(runloop);
                }
            }
        }
    }
    static MOCK_TIMER_VTABLE: ITimerHandlerVTable = ITimerHandlerVTable {
        unknown: FUnknownVTable {
            query_interface: mock_handler_qi,
            add_ref: mock_handler_add_ref,
            release: mock_handler_release,
        },
        on_timer: mock_on_timer,
    };
    #[repr(C)]
    struct MockFdHandler {
        fd_vtable: *const IEventHandlerVTable,
        // Same offset as MockRunLoopHandler::ref_count so the
        // shared mock add/release operate on it.
        ref_count: std::sync::atomic::AtomicU32,
        fd_calls: std::sync::atomic::AtomicU32,
        last_fd: std::sync::atomic::AtomicI32,
    }
    unsafe extern "C" fn mock_on_fd_is_set(this: *mut c_void, fd: c_int) {
        let handler = &*(this as *const MockFdHandler);
        handler
            .fd_calls
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        handler
            .last_fd
            .store(fd, std::sync::atomic::Ordering::SeqCst);
    }
    static MOCK_FD_VTABLE: IEventHandlerVTable = IEventHandlerVTable {
        unknown: FUnknownVTable {
            query_interface: mock_handler_qi,
            add_ref: mock_handler_add_ref,
            release: mock_handler_release,
        },
        on_fd_is_set: mock_on_fd_is_set,
    };
    fn mock_timer_handler() -> *mut MockRunLoopHandler {
        Box::into_raw(Box::new(MockRunLoopHandler {
            timer_vtable: &MOCK_TIMER_VTABLE,
            ref_count: std::sync::atomic::AtomicU32::new(1),
            timer_calls: std::sync::atomic::AtomicU32::new(0),
            fd_calls: std::sync::atomic::AtomicU32::new(0),
            last_fd: std::sync::atomic::AtomicI32::new(-1),
            frame: std::sync::atomic::AtomicUsize::new(0),
            unregister_self: std::sync::atomic::AtomicBool::new(false),
        }))
    }

    #[test]
    fn plug_frame_qi_identity_and_runloop_offset() {
        unsafe {
            let frame = plug_frame(std::ptr::null_mut());
            let mut unknown: *mut c_void = std::ptr::null_mut();
            let mut plug_frame_ptr: *mut c_void = std::ptr::null_mut();
            let mut runloop: *mut c_void = std::ptr::null_mut();
            let mut other: *mut c_void = std::ptr::null_mut();
            assert_eq!(frame_qi(frame, &iid_funknown(), &mut unknown), K_RESULT_OK);
            assert_eq!(frame_qi(frame, &iid_iplug_frame(), &mut plug_frame_ptr), K_RESULT_OK);
            assert_eq!(frame_qi(frame, &iid_irun_loop(), &mut runloop), K_RESULT_OK);
            // COM identity: FUnknown and IPlugFrame are the base,
            // IRunLoop is the second vtable slot.
            assert_eq!(unknown, frame);
            assert_eq!(plug_frame_ptr, frame);
            assert_ne!(runloop, frame);
            assert_eq!(
                runloop as usize - frame as usize,
                std::mem::size_of::<*const IPlugFrameVTable>()
            );
            // QI from the run-loop pointer returns the same trio.
            let mut back: *mut c_void = std::ptr::null_mut();
            assert_eq!(runloop_qi(runloop, &iid_iplug_frame(), &mut back), K_RESULT_OK);
            assert_eq!(back, frame);
            release(back);
            assert_eq!(frame_qi(frame, &iid_iplug_view(), &mut other), -1);
            assert!(other.is_null());
            assert_eq!(frame_qi(frame, std::ptr::null(), &mut other), K_INVALID_ARGUMENT);
            // 1 (creation) + 3 QI + 0 net back = release 4 times.
            release(unknown);
            release(plug_frame_ptr);
            release(runloop);
            assert_eq!(frame_release(frame), 0);
        }
    }

    #[test]
    fn runloop_timer_register_service_unregister_refcounts() {
        unsafe {
            let frame = plug_frame(std::ptr::null_mut());
            let mut runloop: *mut c_void = std::ptr::null_mut();
            assert_eq!(frame_qi(frame, &iid_irun_loop(), &mut runloop), K_RESULT_OK);
            let vtable = &**(runloop as *const *const IRunLoopVTable);
            let handler = mock_timer_handler();
            let handler_ptr = handler as *mut c_void;
            // Invalid registrations are named failures.
            assert_eq!((vtable.register_timer)(runloop, std::ptr::null_mut(), 10), K_INVALID_ARGUMENT);
            assert_eq!((vtable.register_event_handler)(runloop, handler_ptr, -1), K_INVALID_ARGUMENT);
            // Register: registry takes one reference.
            assert_eq!((vtable.register_timer)(runloop, handler_ptr, 5), K_RESULT_OK);
            assert_eq!((*handler).ref_count.load(std::sync::atomic::Ordering::SeqCst), 2);
            // Re-register updates interval, no extra reference.
            assert_eq!((vtable.register_timer)(runloop, handler_ptr, 5), K_RESULT_OK);
            assert_eq!((*handler).ref_count.load(std::sync::atomic::Ordering::SeqCst), 2);
            // Not due yet: no call. After the interval: one call,
            // and a stall does not burst catch-up calls.
            frame_service_run_loop(frame);
            assert_eq!((*handler).timer_calls.load(std::sync::atomic::Ordering::SeqCst), 0);
            std::thread::sleep(std::time::Duration::from_millis(30));
            frame_service_run_loop(frame);
            assert_eq!((*handler).timer_calls.load(std::sync::atomic::Ordering::SeqCst), 1);
            frame_service_run_loop(frame);
            assert_eq!((*handler).timer_calls.load(std::sync::atomic::Ordering::SeqCst), 1);
            // Unregister releases the registry reference; a second
            // unregister is a named false, not a double release.
            assert_eq!((vtable.unregister_timer)(runloop, handler_ptr), K_RESULT_OK);
            assert_eq!((*handler).ref_count.load(std::sync::atomic::Ordering::SeqCst), 1);
            assert_eq!((vtable.unregister_timer)(runloop, handler_ptr), K_RESULT_FALSE);
            assert_eq!((*handler).ref_count.load(std::sync::atomic::Ordering::SeqCst), 1);
            release(handler_ptr);
            release(runloop);
            assert_eq!(frame_release(frame), 0);
        }
    }

    #[test]
    fn runloop_timer_self_unregister_and_teardown_release() {
        unsafe {
            let frame = plug_frame(std::ptr::null_mut());
            let mut runloop: *mut c_void = std::ptr::null_mut();
            assert_eq!(frame_qi(frame, &iid_irun_loop(), &mut runloop), K_RESULT_OK);
            let vtable = &**(runloop as *const *const IRunLoopVTable);
            // Self-unregistering timer: fires once, registry
            // reference released from inside its own callback.
            let handler = mock_timer_handler();
            (*handler).frame.store(frame as usize, std::sync::atomic::Ordering::SeqCst);
            (*handler).unregister_self.store(true, std::sync::atomic::Ordering::SeqCst);
            assert_eq!((vtable.register_timer)(runloop, handler as *mut c_void, 1), K_RESULT_OK);
            std::thread::sleep(std::time::Duration::from_millis(10));
            frame_service_run_loop(frame);
            assert_eq!((*handler).timer_calls.load(std::sync::atomic::Ordering::SeqCst), 1);
            assert_eq!((*handler).ref_count.load(std::sync::atomic::Ordering::SeqCst), 1);
            std::thread::sleep(std::time::Duration::from_millis(10));
            frame_service_run_loop(frame);
            assert_eq!((*handler).timer_calls.load(std::sync::atomic::Ordering::SeqCst), 1);
            release(handler as *mut c_void);
            // Forgotten handler: teardown releases the registry
            // reference even without unregister.
            let forgotten = mock_timer_handler();
            assert_eq!((vtable.register_timer)(runloop, forgotten as *mut c_void, 1000), K_RESULT_OK);
            assert_eq!((*forgotten).ref_count.load(std::sync::atomic::Ordering::SeqCst), 2);
            frame_teardown_handlers(frame as *mut PlugFrame);
            assert_eq!((*forgotten).ref_count.load(std::sync::atomic::Ordering::SeqCst), 1);
            // Idempotent: second teardown releases nothing more.
            frame_teardown_handlers(frame as *mut PlugFrame);
            assert_eq!((*forgotten).ref_count.load(std::sync::atomic::Ordering::SeqCst), 1);
            release(forgotten as *mut c_void);
            release(runloop);
            assert_eq!(frame_release(frame), 0);
        }
    }

    #[test]
    fn runloop_fd_handler_fires_on_readable_pipe() {
        unsafe {
            let mut pipe_fds = [0 as c_int; 2];
            extern "C" {
                fn pipe(fds: *mut c_int) -> c_int;
                fn write(fd: c_int, buf: *const c_void, count: usize) -> isize;
                fn close(fd: c_int) -> c_int;
            }
            assert_eq!(pipe(pipe_fds.as_mut_ptr()), 0);
            let frame = plug_frame(std::ptr::null_mut());
            let mut runloop: *mut c_void = std::ptr::null_mut();
            assert_eq!(frame_qi(frame, &iid_irun_loop(), &mut runloop), K_RESULT_OK);
            let vtable = &**(runloop as *const *const IRunLoopVTable);
            let handler = Box::into_raw(Box::new(MockFdHandler {
                fd_vtable: &MOCK_FD_VTABLE,
                ref_count: std::sync::atomic::AtomicU32::new(1),
                fd_calls: std::sync::atomic::AtomicU32::new(0),
                last_fd: std::sync::atomic::AtomicI32::new(-1),
            }));
            let handler_ptr = handler as *mut c_void;
            assert_eq!(
                (vtable.register_event_handler)(runloop, handler_ptr, pipe_fds[0]),
                K_RESULT_OK
            );
            // Duplicate handler+fd: no extra reference, one entry.
            assert_eq!(
                (vtable.register_event_handler)(runloop, handler_ptr, pipe_fds[0]),
                K_RESULT_OK
            );
            assert_eq!((*handler).ref_count.load(std::sync::atomic::Ordering::SeqCst), 2);
            // Nothing written: no callback. One byte: exactly the
            // registered fd is reported.
            frame_service_run_loop(frame);
            assert_eq!((*handler).fd_calls.load(std::sync::atomic::Ordering::SeqCst), 0);
            assert_eq!(write(pipe_fds[1], b"x".as_ptr() as *const c_void, 1), 1);
            frame_service_run_loop(frame);
            assert_eq!((*handler).fd_calls.load(std::sync::atomic::Ordering::SeqCst), 1);
            assert_eq!((*handler).last_fd.load(std::sync::atomic::Ordering::SeqCst), pipe_fds[0]);
            assert_eq!((vtable.unregister_event_handler)(runloop, handler_ptr), K_RESULT_OK);
            assert_eq!((*handler).ref_count.load(std::sync::atomic::Ordering::SeqCst), 1);
            close(pipe_fds[0]);
            close(pipe_fds[1]);
            drop(Box::from_raw(handler));
            release(runloop);
            assert_eq!(frame_release(frame), 0);
        }
    }

    #[test]
    fn runloop_registry_caps_are_named_failures() {
        unsafe {
            let frame = plug_frame(std::ptr::null_mut());
            let mut runloop: *mut c_void = std::ptr::null_mut();
            assert_eq!(frame_qi(frame, &iid_irun_loop(), &mut runloop), K_RESULT_OK);
            let vtable = &**(runloop as *const *const IRunLoopVTable);
            let mut handlers = Vec::new();
            for _ in 0..RUN_LOOP_MAX_TIMERS {
                let handler = mock_timer_handler();
                assert_eq!((vtable.register_timer)(runloop, handler as *mut c_void, 1000), K_RESULT_OK);
                handlers.push(handler);
            }
            let excess = mock_timer_handler();
            assert_eq!(
                (vtable.register_timer)(runloop, excess as *mut c_void, 1000),
                K_RESULT_FALSE
            );
            // The rejected handler kept only the test's reference.
            assert_eq!((*excess).ref_count.load(std::sync::atomic::Ordering::SeqCst), 1);
            release(excess as *mut c_void);
            frame_teardown_handlers(frame as *mut PlugFrame);
            for handler in handlers {
                assert_eq!((*handler).ref_count.load(std::sync::atomic::Ordering::SeqCst), 1);
                release(handler as *mut c_void);
            }
            release(runloop);
            assert_eq!(frame_release(frame), 0);
        }
    }

    static FAKE_RESIZE_CALLS: std::sync::atomic::AtomicU32 =
        std::sync::atomic::AtomicU32::new(0);
    static FAKE_RESIZE_SIZE: std::sync::atomic::AtomicU64 =
        std::sync::atomic::AtomicU64::new(0);
    unsafe extern "C" fn fake_resize_window(
        _display: *mut c_void,
        _window: u64,
        width: u32,
        height: u32,
    ) -> c_int {
        FAKE_RESIZE_CALLS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        FAKE_RESIZE_SIZE.store(
            ((width as u64) << 32) | height as u64,
            std::sync::atomic::Ordering::SeqCst,
        );
        1
    }
    unsafe extern "C" fn fake_flush(_display: *mut c_void) -> c_int {
        1
    }

    #[test]
    fn plug_frame_resize_clamps_and_queues_off_thread() {
        unsafe {
            FAKE_RESIZE_CALLS.store(0, std::sync::atomic::Ordering::SeqCst);
            let frame = plug_frame(std::ptr::null_mut());
            frame_set_window(
                frame,
                std::ptr::null_mut(),
                42,
                fake_resize_window,
                fake_flush,
                800,
                600,
            );
            // Editor thread (this one): extreme vendor rect clamps
            // to the hosted maximum and resizes immediately.
            let mut rect = ViewRect { left: i32::MIN, top: 0, right: i32::MAX, bottom: 10 };
            assert_eq!(frame_resize_view(frame, std::ptr::null_mut(), &mut rect), K_RESULT_OK);
            assert_eq!(FAKE_RESIZE_CALLS.load(std::sync::atomic::Ordering::SeqCst), 1);
            assert_eq!(
                FAKE_RESIZE_SIZE.load(std::sync::atomic::Ordering::SeqCst),
                ((2400u64) << 32) | 150
            );
            assert_eq!(frame_current_size(frame), (2400, 150));
            assert_eq!(frame_take_resize_request(frame), None);
            // Null rect is a named failure, no resize.
            assert_eq!(
                frame_resize_view(frame, std::ptr::null_mut(), std::ptr::null_mut()),
                K_INVALID_ARGUMENT
            );
            assert_eq!(FAKE_RESIZE_CALLS.load(std::sync::atomic::Ordering::SeqCst), 1);
            // Another thread: queued latest-intent only, Xlib is
            // not touched off the editor thread.
            let frame_addr = frame as usize;
            let worker = std::thread::spawn(move || {
                let frame = frame_addr as *mut c_void;
                let mut rect = ViewRect { left: 0, top: 0, right: 1024, bottom: 768 };
                frame_resize_view(frame, std::ptr::null_mut(), &mut rect)
            });
            assert_eq!(worker.join().expect("worker"), K_RESULT_OK);
            assert_eq!(FAKE_RESIZE_CALLS.load(std::sync::atomic::Ordering::SeqCst), 1);
            assert_eq!(frame_take_resize_request(frame), Some((1024, 768)));
            assert_eq!(frame_current_size(frame), (1024, 768));
            frame_clear_window(frame);
            assert_eq!(frame_release(frame), 0);
        }
    }

}
