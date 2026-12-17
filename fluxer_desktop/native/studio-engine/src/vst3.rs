// SPDX-License-Identifier: AGPL-3.0-or-later
//! VST3 hosting interface. Windows uses vst3_windows.rs (raw COM
//! against the plugin DLL); Linux uses vst3_linux.rs (dlopen + X11
//! editor). Other platforms report unsupported; a failed slot makes
//! only its track silent (no dry pass). Crash isolation is
//! process-level: this engine is a separate process from Electron, and
//! scanning runs in a throwaway `studio-engine scan <path>` process.

use crate::config::SlotConfig;

pub struct LoadedPlugin {
    pub latency_samples: u32,
    #[cfg(windows)]
    pub inner: crate::vst3_windows::WindowsPlugin,
    #[cfg(target_os = "linux")]
    pub inner: crate::vst3_linux::LinuxPlugin,
}

impl LoadedPlugin {
    #[cfg(all(test, not(windows)))]
    pub fn dummy_for_test() -> Self {
        LoadedPlugin {
            latency_samples: 0,
            #[cfg(target_os = "linux")]
            inner: crate::vst3_linux::LinuxPlugin::dummy_for_test(),
        }
    }

    /// Dummy with a known process() behaviour (gain, polarity
    /// flip, failure) for chain-level bypass/fault tests.
    #[cfg(all(test, target_os = "linux"))]
    pub fn dummy_with_process_for_test(process: fn(&mut [f32]) -> bool) -> Self {
        LoadedPlugin {
            latency_samples: 0,
            inner: crate::vst3_linux::LinuxPlugin::dummy_with_process_for_test(process),
        }
    }

    /// Process interleaved stereo in place. Returns false on
    /// failure (caller silences that track; never dry pass
    /// unless the slot is manually bypassed).
    pub fn process(&mut self, interleaved_stereo: &mut [f32]) -> bool {
        #[cfg(any(windows, target_os = "linux"))]
        {
            self.inner.process(interleaved_stereo)
        }
        #[cfg(not(any(windows, target_os = "linux")))]
        {
            let _ = interleaved_stereo;
            false
        }
    }

    /// Some(samples) when the plugin reported a latency change
    /// (restartComponent / kLatencyChanged) since the last poll.
    pub fn poll_latency_change(&mut self) -> Option<u32> {
        #[cfg(any(windows, target_os = "linux"))]
        {
            self.inner.poll_latency_change()
        }
        #[cfg(not(any(windows, target_os = "linux")))]
        {
            None
        }
    }

    pub fn open_editor(
        &mut self,
        always_on_top: bool,
        position: Option<(i32, i32)>,
    ) -> Result<EditorOpenOutcome, String> {
        #[cfg(windows)]
        {
            self.inner.open_editor(always_on_top, position)
        }
        #[cfg(target_os = "linux")]
        {
            // Linux editor: X11 window; always-on-top is applied
            // via EWMH _NET_WM_STATE_ABOVE and the remembered
            // position via the initial window geometry, matching
            // the Windows editor (see vst3_linux.rs).
            self.inner.open_editor(always_on_top, position)
        }
        #[cfg(not(any(windows, target_os = "linux")))]
        {
            let _ = (always_on_top, position);
            Err("VST3 editor unsupported on this platform".into())
        }
    }
    /// Editor window open or being created: keep this slot loaded
    /// across idle rebuilds instead of dropping its editor.
    pub fn has_editor(&self) -> bool {
        #[cfg(any(windows, target_os = "linux"))]
        {
            self.inner.has_editor()
        }
        #[cfg(not(any(windows, target_os = "linux")))]
        {
            false
        }
    }
    pub fn close_editor(&mut self) {
        #[cfg(any(windows, target_os = "linux"))]
        self.inner.close_editor();
    }
    /// True when an endEdit arrived since the last state capture
    /// request (debounced by the caller, captured on the UI thread).
    pub fn take_state_dirty(&mut self) -> bool {
        #[cfg(any(windows, target_os = "linux"))]
        {
            self.inner.take_state_dirty()
        }
        #[cfg(not(any(windows, target_os = "linux")))]
        {
            false
        }
    }
    /// Ask the plug-in UI thread to capture component+controller
    /// state and emit a `plugin-state` event (editor close /
    /// endEdit debounce / unload paths also capture directly).
    pub fn request_state_capture(&mut self) {
        #[cfg(any(windows, target_os = "linux"))]
        self.inner.request_state_capture();
    }
    pub fn set_always_on_top(&mut self, always_on_top: bool) {
        #[cfg(any(windows, target_os = "linux"))]
        self.inner.set_always_on_top(always_on_top);
        #[cfg(not(any(windows, target_os = "linux")))]
        let _ = always_on_top;
    }
}

pub fn load_plugin(slot: &SlotConfig) -> Result<LoadedPlugin, String> {
    #[cfg(windows)]
    {
        crate::vst3_windows::load_plugin(slot)
    }
    #[cfg(target_os = "linux")]
    {
        crate::vst3_linux::load_plugin(slot)
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = slot;
        Err("VST3 hosting unsupported on this platform".into())
    }
}

/// Scan one .vst3 bundle/DLL. Run in a throwaway process by Electron;
/// a crash/timeout here is reported with its stage and never blacklists.
pub fn scan_plugin(path: &str) -> Result<serde_json::Value, String> {
    #[cfg(windows)]
    {
        crate::vst3_windows::scan_plugin(path)
    }
    #[cfg(target_os = "linux")]
    {
        crate::vst3_linux::scan_plugin(path)
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = path;
        Err("VST3 scan unsupported on this platform".into())
    }
}

/// Hard cap for one plug-in state part / whole blob. A plug-in
/// writing unbounded state must not OOM the engine or bloat the
/// profile; oversize state is rejected, never truncated silently
/// into a corrupt restore.
pub const MAX_PLUGIN_STATE_BYTES: usize = 16 * 1024 * 1024;

/// Ceilings on counts a plug-in module declares about itself.
/// The module runs in-process, so these are not a sandbox; they
/// bound the BUGGY case, where a corrupt count turned into a
/// multi-gigabyte allocation or an unbounded enumeration loop
/// in the engine (vec![arrangement; input_buses] with an i32
/// bus count, countClasses looped verbatim). Real modules sit
/// far inside: a WaveShell carries hundreds of classes, a
/// multi-out instrument tens of buses. Over the bus ceiling
/// the load fails explicitly (that track silent, call
/// continues); class enumeration stops at the ceiling.
pub const MAX_PLUGIN_CLASSES: i32 = 8_192;
pub const MAX_PLUGIN_BUSES: i32 = 256;

/// True when declared audio bus counts are sane enough to
/// allocate per-bus buffers for.
pub fn plugin_bus_counts_sane(input_buses: i32, output_buses: i32) -> bool {
    (0..=MAX_PLUGIN_BUSES).contains(&input_buses)
        && (1..=MAX_PLUGIN_BUSES).contains(&output_buses)
}

/// Queued editor parameter edits between process blocks.
pub const PARAM_EDIT_QUEUE_CAP: usize = 4_096;

/// Queue one editor performEdit, latest intent wins.
///
/// The old `if len < 4096 { push }` kept the FIRST 4096 edits
/// and silently discarded everything newer. While the track
/// is not processing (bypassed, idle, editor open with no
/// capture needed) nothing drains the queue, so a long knob
/// drag filled it with intermediate values and the final
/// position -- the one the editor shows -- never reached the
/// processor. Edits coalesce per parameter (every queued
/// point is delivered at sample 0 of the next block anyway,
/// so only the latest value per id can sound), and a queue
/// still full of distinct parameters evicts the oldest,
/// never the edit just made.
#[cfg_attr(not(any(windows, target_os = "linux")), allow(dead_code))]
pub fn queue_param_edit(edits: &mut Vec<(u32, f64)>, id: u32, value: f64) {
    // A non-finite normalized value is a vendor bug; queueing
    // it would poison the processor (and its saved state) with
    // NaN. Drop the edit, keep the last finite intent.
    if !value.is_finite() {
        return;
    }
    if let Some(position) = edits.iter().position(|(queued, _)| *queued == id) {
        edits.remove(position);
    } else if edits.len() >= PARAM_EDIT_QUEUE_CAP {
        edits.remove(0);
    }
    edits.push((id, value));
}

/// Vendor `getState` runs in-process on the plug-in UI thread and
/// cannot be killed safely if it hangs. The gate bounds the
/// damage: requests coalesce (one in flight + one pending
/// recapture, never an unbounded queue behind a hung vendor
/// call) and a watchdog reports the timeout explicitly while
/// audio keeps flowing on its own thread.
#[cfg(windows)]
pub const STATE_CAPTURE_TIMEOUT_SECS: u64 = 5;

/// Deadline for one editor-creation attempt to produce
/// `editor-opened` / `editor-failed`, measured from creation
/// start (`editor-opening`), not from the open request: the
/// plug-in load phase before it has its own named state and
/// 60 s preload deadline, and a slow WaveShell load must not
/// consume the creation budget or fault the editor while it
/// is still legitimately loading. The single owner of this
/// deadline is Electron (`EDITOR_OPEN_TIMEOUT_MS` in
/// StudioEngine.ts, same value); it covers both platform
/// editor paths (Windows had no editor-open deadline either,
/// only the state-capture one above). On expiry Electron
/// surfaces a named
/// `editor-failed` (stage=editor-open-timeout), clears the
/// pending claim so the user can retry, and keeps holding the
/// engine: vendor GUI creation cannot be killed in-process and
/// a vendor authorization popup must never be timed out on the
/// user, so a late `editor-opened` still recovers the slot.
/// Audio/call never stop for an editor hang, and a timeout is
/// never a blacklist strike. The native side mirrors the value
/// so a retry against a still-creating editor (Linux editor
/// thread / Windows plug-in UI thread) answers with the same
/// named failure instead of queueing a second creation behind
/// a vendor authorization popup -- which would re-popup after
/// the user cancels the first, or race its controller/view.
pub const EDITOR_OPEN_TIMEOUT_SECS: u64 = 30;

/// True when an editor-open attempt has run past the deadline
/// above without a completion event.
pub fn editor_open_timed_out(elapsed: std::time::Duration) -> bool {
    elapsed >= std::time::Duration::from_secs(EDITOR_OPEN_TIMEOUT_SECS)
}

/// What a repeat open-editor request does while a creation
/// attempt for the same slot may still be in flight.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EditorOpenRetry {
    /// No creation in flight (or the editor is already open
    /// and this is a focus request): queue the request.
    Queue,
    /// Creation in flight within the deadline: coalesce into
    /// it. The completion event is still coming and Electron's
    /// deadline (re-armed at creation start) still owns it.
    Coalesce,
    /// Creation in flight past the deadline: answer with the
    /// named `editor-open-timeout` failure. Never queue a
    /// second creation behind a possible authorization popup,
    /// and never kill the in-flight one: a late
    /// `editor-opened` still recovers the slot, and a late
    /// real failure re-enables a fresh retry.
    TimedOut,
}

pub fn editor_open_retry(
    creation_in_flight: bool,
    elapsed: Option<std::time::Duration>,
) -> EditorOpenRetry {
    if !creation_in_flight {
        return EditorOpenRetry::Queue;
    }
    match elapsed {
        Some(elapsed) if editor_open_timed_out(elapsed) => EditorOpenRetry::TimedOut,
        // In flight with no start stamp (creation began before
        // this process recorded one): coalesce rather than
        // queue a duplicate behind a possible popup.
        _ => EditorOpenRetry::Coalesce,
    }
}

/// The named failure a past-deadline retry answers with; the
/// `stage=` prefix is parsed by the engine main loop.
pub fn editor_open_timeout_error() -> String {
    format!(
        "stage=editor-open-timeout: エディタ作成が{}秒以内に完了しませんでした。\
         認証ポップアップ待ちの場合は完了後に開きます。\
         音声・通話は継続しています。作成が終わればもう一度開けます。",
        EDITOR_OPEN_TIMEOUT_SECS
    )
}

/// What one open-editor request did, so the caller can tell a
/// fresh creation (arm the creation deadline / breadcrumb)
/// from a repeat request coalesced into the in-flight
/// creation (never re-arm, never queue a second creation
/// behind a vendor authorization popup) and from a focus
/// request against an already-open window.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EditorOpenOutcome {
    /// A new editor creation was queued/spawned.
    Queued,
    /// Creation already in flight; this request only updated
    /// the latest desired-open intent.
    Coalesced,
    /// Editor already open; focus was requested/reported.
    Focused,
}

/// What a queued open-editor job does when the plug-in UI
/// thread reaches it. `desired_open` is the single-owner
/// latest intent (lock-free atomic shared audio/UI): a close
/// requested after the job was queued makes it stale, so it
/// must not create (or resurrect) a window; a later re-open
/// flips the intent back and the one queued job creates
/// exactly one editor.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EditorOpenJobAction {
    Create,
    Focus,
    SkipStale,
}

pub fn editor_open_job_action(desired_open: bool, editor_open: bool) -> EditorOpenJobAction {
    if !desired_open {
        EditorOpenJobAction::SkipStale
    } else if editor_open {
        EditorOpenJobAction::Focus
    } else {
        EditorOpenJobAction::Create
    }
}

/// What a queued close-editor job does when reached. A
/// re-open after the close was queued flips the latest
/// intent, so the close is stale and the in-flight creation
/// simply stays open -- no create -> close -> create cycle
/// and no second authorization popup if the first attempt
/// is cancelled. With no window (creation failed, or the
/// close ran after a failed creation) there is nothing to
/// close and no retry is queued.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EditorCloseJobAction {
    CloseNow,
    SkipStale,
    NoWindow,
}

pub fn editor_close_job_action(desired_open: bool, editor_open: bool) -> EditorCloseJobAction {
    if desired_open {
        EditorCloseJobAction::SkipStale
    } else if editor_open {
        EditorCloseJobAction::CloseNow
    } else {
        EditorCloseJobAction::NoWindow
    }
}

/// What happens when an in-flight editor creation finishes:
/// the latest intent decides, applied once on the UI thread
/// that created the window. A close requested during
/// creation (e.g. while an authorization popup was up, which
/// is never interrupted) closes the just-created editor
/// without showing it; a re-open after that close keeps it.
/// Failure never queues a retry (no re-popup after cancel,
/// no blacklist): the next explicit open starts fresh.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EditorCreationFinish {
    Show,
    CloseNow,
    Failed,
}

pub fn editor_creation_finish(desired_open: bool, success: bool) -> EditorCreationFinish {
    match (success, desired_open) {
        (false, _) => EditorCreationFinish::Failed,
        (true, true) => EditorCreationFinish::Show,
        (true, false) => EditorCreationFinish::CloseNow,
    }
}

/// Drop a plug-in instance off the audio loop. `Drop` waits
/// for the plug-in UI/editor thread (bounded 3 s shutdown
/// ack on Windows, editor-thread join + vendor getState /
/// terminate on Linux), so dropping on the audio loop -- a
/// chain rebuild discarding removed/re-pointed slots, the
/// process-failure rebuild, a stale preload attach -- would
/// stall every track and the call for seconds per instance,
/// exactly when a vendor GUI is hung or an authorization
/// popup is up. Retirement runs on a dedicated thread; the
/// slot is already out of the chain, so its track is silent
/// (never dry) while teardown finishes. If the retirement
/// thread cannot spawn, the instance is leaked until process
/// exit rather than stalling audio, and the failure is
/// reported named. Teardown/state-capture events therefore
/// arrive asynchronously; a capture from a retiring instance
/// can in principle land after a fresh instance of the same
/// slot captured newer state (bounded by the shutdown ack),
/// which is the accepted cost of never blocking audio.
pub fn retire_plugin(plugin: LoadedPlugin) {
    retire_off_thread(plugin, "plug-in");
}

fn retire_off_thread<T: Send + 'static>(value: T, what: &str) {
    // Shared cell so a spawn failure cannot drop the value on
    // the caller thread through the failed closure: the cell
    // is forgotten (leaked until process exit) instead.
    let cell = std::sync::Arc::new(std::sync::Mutex::new(Some(value)));
    let cell_thread = cell.clone();
    let spawned = std::thread::Builder::new()
        .name("vst3-retire".into())
        .spawn(move || {
            let value = cell_thread.lock().ok().and_then(|mut guard| guard.take());
            drop(value);
        });
    if spawned.is_err() {
        eprintln!(
            "{}",
            serde_json::json!({
                "type": "error",
                "message": format!("could not spawn {what} retirement thread; instance leaked until process exit instead of stalling audio (stage=plugin-retire-spawn)"),
            })
        );
        std::mem::forget(cell);
    }
}

#[derive(Default)]
pub struct StateCaptureGate {
    // in_flight, pending, generation, closed (teardown done:
    // no capture may start, and a queued capture job must not
    // run against a terminated component or arm a watchdog
    // that later reports a phantom timeout).
    state: std::sync::Mutex<(bool, bool, u64, bool)>,
}

impl StateCaptureGate {
    /// Some(generation) when the caller should run a capture now;
    /// None when one is already in flight (a pending recapture is
    /// remembered so the latest edit still gets captured) or the
    /// gate is closed by teardown (no pending is remembered:
    /// there is nothing left to capture from).
    pub fn begin(&self) -> Option<u64> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.3 {
            return None;
        }
        if state.0 {
            state.1 = true;
            return None;
        }
        state.0 = true;
        state.2 += 1;
        Some(state.2)
    }
    /// Close the gate at teardown, after the final capture.
    /// In-flight state is left for its owner to finish; pending
    /// recaptures are dropped.
    pub fn close(&self) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.3 = true;
        state.1 = false;
    }
    #[cfg(test)]
    pub fn is_closed(&self) -> bool {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.3
    }
    /// Finish `generation`; Some(next) when a pending recapture
    /// should run immediately on the same UI thread.
    pub fn finish(&self, generation: u64) -> Option<u64> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if !state.0 || state.2 != generation {
            return None;
        }
        if state.1 && !state.3 {
            state.1 = false;
            state.2 += 1;
            return Some(state.2);
        }
        state.1 = false;
        state.0 = false;
        None
    }
    pub fn is_current(&self, generation: u64) -> bool {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.0 && state.2 == generation
    }
}
const STATE_BLOB_MAGIC: &[u8; 4] = b"FXS1";

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn base64_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(B64[(n >> 18) as usize & 63] as char);
        out.push(B64[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { B64[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { B64[n as usize & 63] as char } else { '=' });
    }
    out
}

/// Strict-ish decode: whitespace tolerated, any other invalid
/// character or oversize output rejects the whole blob.
pub fn base64_decode(input: &str) -> Option<Vec<u8>> {
    if input.len() > (MAX_PLUGIN_STATE_BYTES + 1024) * 4 / 3 + 8 {
        return None;
    }
    let mut table = [255u8; 256];
    for (i, c) in B64.iter().enumerate() {
        table[*c as usize] = i as u8;
    }
    let mut out = Vec::new();
    let mut acc: u32 = 0;
    let mut bits = 0;
    let mut bytes = input.bytes();
    for byte in bytes.by_ref() {
        if byte == b'=' {
            // Padding ends the blob: anything after it but more
            // padding/whitespace is corruption (a spliced or
            // truncated-then-appended profile field), not a
            // shorter valid state to restore silently.
            if bytes.any(|rest| rest != b'=' && !rest.is_ascii_whitespace()) {
                return None;
            }
            break;
        }
        if byte.is_ascii_whitespace() {
            continue;
        }
        let value = table[byte as usize];
        if value == 255 {
            return None;
        }
        acc = (acc << 6) | value as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            if out.len() > MAX_PLUGIN_STATE_BYTES + 1024 {
                return None;
            }
        }
    }
    // A lone trailing sextet (6 leftover bits) encodes no
    // byte: the input was cut mid-quantum, so reject instead
    // of returning the truncated prefix as a valid state.
    if bits == 6 {
        return None;
    }
    Some(out)
}

/// Encode component + controller state into the single opaque
/// `stateBase64` profile field: magic + u32-LE lengths + parts,
/// base64. None when either part (or the whole) is oversize.
pub fn encode_state_blob(component: &[u8], controller: &[u8]) -> Option<String> {
    if component.len() > MAX_PLUGIN_STATE_BYTES
        || controller.len() > MAX_PLUGIN_STATE_BYTES
        || component.len() + controller.len() > MAX_PLUGIN_STATE_BYTES
    {
        return None;
    }
    let mut raw = Vec::with_capacity(12 + component.len() + controller.len());
    raw.extend_from_slice(STATE_BLOB_MAGIC);
    raw.extend_from_slice(&(component.len() as u32).to_le_bytes());
    raw.extend_from_slice(component);
    raw.extend_from_slice(&(controller.len() as u32).to_le_bytes());
    raw.extend_from_slice(controller);
    Some(base64_encode(&raw))
}

/// Decode a stored blob. Legacy blobs (raw component state, no
/// magic) restore as component-only. Corrupt/oversize lengths
/// reject instead of feeding a truncated stream to the plug-in.
pub fn decode_state_blob(state_base64: &str) -> Option<(Vec<u8>, Vec<u8>)> {
    let raw = base64_decode(state_base64)?;
    if !raw.starts_with(STATE_BLOB_MAGIC) {
        if raw.len() > MAX_PLUGIN_STATE_BYTES {
            return None;
        }
        return Some((raw, Vec::new()));
    }
    let read_len = |at: usize| -> Option<usize> {
        let bytes: [u8; 4] = raw.get(at..at + 4)?.try_into().ok()?;
        let len = u32::from_le_bytes(bytes) as usize;
        (len <= MAX_PLUGIN_STATE_BYTES).then_some(len)
    };
    let component_len = read_len(4)?;
    let component = raw.get(8..8 + component_len)?.to_vec();
    let controller_at = 8 + component_len;
    let controller_len = read_len(controller_at)?;
    let controller = raw
        .get(controller_at + 4..controller_at + 4 + controller_len)?
        .to_vec();
    if controller_at + 4 + controller_len != raw.len() {
        return None;
    }
    Some((component, controller))
}

/// VST3 IID byte layout on Windows (COM_COMPATIBLE=1): INLINE_UID
/// expands to the Windows GUID memory layout — Data1/Data2/Data3
/// little-endian, Data4 verbatim. Big-endian here made every
/// queryInterface/createInstance/setHostContext fail for every
/// plug-in while factory enumeration (no IID) still worked, which
/// looked exactly like "all authorized plug-ins are broken".
/// Class IDs (cid) are raw bytes from the factory and are NOT
/// transformed by this function.
pub fn guid_bytes(data1: u32, data2: u16, data3: u16, data4: [u8; 8]) -> [u8; 16] {
    let mut out = [0u8; 16];
    out[0..4].copy_from_slice(&data1.to_le_bytes());
    out[4..6].copy_from_slice(&data2.to_le_bytes());
    out[6..8].copy_from_slice(&data3.to_le_bytes());
    out[8..16].copy_from_slice(&data4);
    out
}

pub fn tuid_to_hex(tuid: &[u8; 16]) -> String {
    tuid.iter().map(|b| format!("{b:02X}")).collect()
}

/// One enumerated factory class (synthetic in tests, real on Windows).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClassInfo {
    pub cid: [u8; 16],
    pub category: String,
    pub name: String,
}

/// Audio classes from a factory inventory. Controllers/views are
/// never instantiated as processors; a shell that labels classes
/// differently still surfaces its named component classes instead of
/// hiding every plug-in it contains.
pub fn audio_classes(classes: &[ClassInfo]) -> Vec<&ClassInfo> {
    let audio: Vec<&ClassInfo> = classes
        .iter()
        .filter(|info| info.category.contains("Audio Module Class"))
        .collect();
    if !audio.is_empty() {
        return audio;
    }
    classes
        .iter()
        .filter(|info| {
            let category = info.category.to_lowercase();
            !category.contains("controller") && !category.contains("view") && !info.name.is_empty()
        })
        .collect()
}

/// Resolve the class to instantiate: a pinned classId must match
/// exactly (never substitute another plug-in from the same shell);
/// an unpinned slot takes the first audio class.
pub fn choose_class<'a>(
    classes: &'a [ClassInfo],
    pinned_class_id: Option<&str>,
) -> Result<&'a ClassInfo, String> {
    let audio = audio_classes(classes);
    match pinned_class_id {
        Some(class_id) => audio
            .iter()
            .find(|info| class_id.eq_ignore_ascii_case(&tuid_to_hex(&info.cid)))
            .copied()
            .ok_or_else(|| format!("classId {class_id} not found (stage=class-resolve)")),
        None => audio
            .first()
            .copied()
            .ok_or_else(|| "no Audio Module Class (stage=class-resolve)".to_string()),
    }
}

/// A controller class id of all zeroes means "no separate
/// controller" (SDK: check `controllerCID.isValid()`); creating an
/// instance from it fails with a misleading error.
pub fn controller_cid_valid(cid: &[u8; 16]) -> bool {
    cid.iter().any(|byte| *byte != 0)
}

/// Editor client size from IPlugView::getSize, clamped to a usable
/// window. Some plug-ins report left/top offsets or absurd sizes
/// before attached; never trust them raw.
pub fn editor_view_size(left: i32, top: i32, right: i32, bottom: i32) -> (i32, i32) {
    // Vendor-controlled rect: saturate the subtraction so an
    // extreme rect (left=i32::MIN, right=i32::MAX) clamps to the
    // maximum instead of wrapping to a negative width that
    // clamps to the minimum (or panicking in debug builds).
    (
        right.saturating_sub(left).clamp(200, 2400),
        bottom.saturating_sub(top).clamp(150, 1600),
    )
}

/// Clamp a remembered editor position into the virtual screen so a
/// stale coordinate (monitor unplugged) cannot open the editor
/// off-screen where it looks like it never opened. Keeps at least
/// 100px of the window reachable.
pub fn clamp_editor_position(
    x: i32,
    y: i32,
    width: i32,
    virtual_left: i32,
    virtual_top: i32,
    virtual_width: i32,
    virtual_height: i32,
) -> (i32, i32) {
    let max_x = virtual_left + virtual_width - 100;
    let max_y = virtual_top + virtual_height - 60;
    (
        x.clamp(virtual_left - width + 100, max_x.max(virtual_left)),
        y.clamp(virtual_top, max_y.max(virtual_top)),
    )
}

/// Steinberg ProcessContext layout (SDK 3.8 ivstprocesscontext.h),
/// including the SDK's own "continous" typo. Shared by the Windows
/// and Linux hosts so the transport they report cannot drift apart
/// (the Windows host previously reported barPositionMusic stuck at
/// 0.0 while the Linux host floored it to the bar start).
#[repr(C)]
#[cfg_attr(not(any(windows, target_os = "linux")), allow(dead_code))]
pub(crate) struct ProcessContext {
    pub(crate) state: u32,
    pub(crate) sample_rate: f64,
    pub(crate) project_time_samples: i64,
    pub(crate) system_time: i64,
    pub(crate) continous_time_samples: f64,
    pub(crate) project_time_music: f64,
    pub(crate) bar_position_music: f64,
    pub(crate) cycle_start_music: f64,
    pub(crate) cycle_end_music: f64,
    pub(crate) tempo: f64,
    pub(crate) time_sig_numerator: i32,
    pub(crate) time_sig_denominator: i32,
    pub(crate) chord_key_note: u8,
    pub(crate) chord_root_note: u8,
    pub(crate) chord_mask: i16,
    pub(crate) smpte_offset_subframes: i32,
    pub(crate) frame_rate_fps: u32,
    pub(crate) frame_rate_flags: u32,
    pub(crate) samples_to_next_clock: i32,
}

/// The transport both hosts report: always playing at a fixed
/// 120 BPM in 4/4 (there is no DAW timeline to follow), with
/// project time advancing by the samples actually processed.
/// At 120 BPM one quarter note is 0.5 s = 24_000 samples at
/// 48 kHz, so projectTimeMusic (quarter notes) is
/// samples / 24_000 and barPositionMusic is that floored to the
/// 4-quarter bar. Reporting a bar position stuck at 0 while
/// project time advances makes bar-synced plug-ins retrigger
/// every block, so the floored value is computed here.
#[cfg_attr(not(any(windows, target_os = "linux")), allow(dead_code))]
pub(crate) fn process_context_at(process_samples: i64) -> ProcessContext {
    let project_time_music = process_samples as f64 / 24_000.0;
    ProcessContext {
        // kPlaying | kProjectTimeMusicValid | kTempoValid
        // | kBarPositionValid | kTimeSigValid
        state: (1 << 1) | (1 << 9) | (1 << 10) | (1 << 11) | (1 << 13),
        sample_rate: 48_000.0,
        project_time_samples: process_samples,
        system_time: 0,
        continous_time_samples: process_samples as f64,
        project_time_music,
        bar_position_music: (project_time_music / 4.0).floor() * 4.0,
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
    }
}

/// COM/OLE STA guard for threads that load plug-ins or own editor
/// windows. Dropping it uninitializes on the same thread.
pub struct ComGuard {
    #[cfg(windows)]
    pub(crate) initialized: bool,
}

pub fn init_com_sta() -> ComGuard {
    #[cfg(windows)]
    {
        crate::vst3_windows::init_com_sta()
    }
    #[cfg(not(windows))]
    {
        ComGuard {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn synthetic_shell() -> Vec<ClassInfo> {
        // Synthetic WaveShell-like inventory: two audio plug-ins, one
        // controller, one view. No real plug-in or license involved.
        vec![
            ClassInfo { cid: guid_bytes(0x11111111, 0x2222, 0x3333, [0x44; 8]), category: "Audio Module Class".into(), name: "Synth EQ".into() },
            ClassInfo { cid: guid_bytes(0x55555555, 0x6666, 0x7777, [0x88; 8]), category: "Audio Module Class".into(), name: "Synth Comp".into() },
            ClassInfo { cid: guid_bytes(0x99999999, 0xAAAA, 0xBBBB, [0xCC; 8]), category: "Component Controller Class".into(), name: "Synth EQ Controller".into() },
        ]
    }

    #[test]
    fn process_context_bar_position_floors_to_bar_start() {
        // 48 kHz, 120 BPM, 4/4: one quarter = 24_000 samples,
        // one bar = 96_000 samples. Both hosts share this
        // construction, so these values are the Windows and
        // Linux transport alike.
        let cases = [
            (0, 0.0, 0.0),
            (24_000, 1.0, 0.0),
            (95_999, 95_999.0 / 24_000.0, 0.0),
            (96_000, 4.0, 4.0),
            (96_000 + 12_000, 4.5, 4.0),
            (191_999, 191_999.0 / 24_000.0, 4.0),
            (192_000, 8.0, 8.0),
            // One hour in: 172_800_000 samples = 7_200 quarters,
            // exactly on a bar line.
            (172_800_000, 7_200.0, 7_200.0),
            (172_800_000 + 24_000, 7_201.0, 7_200.0),
        ];
        for (samples, music, bar) in cases {
            let context = process_context_at(samples);
            assert_eq!(context.project_time_samples, samples);
            assert_eq!(context.continous_time_samples, samples as f64);
            assert_eq!(context.project_time_music, music, "samples={samples}");
            assert_eq!(context.bar_position_music, bar, "samples={samples}");
        }
    }

    #[test]
    fn process_context_fixed_transport_fields() {
        let context = process_context_at(96_000);
        // kPlaying | kProjectTimeMusicValid | kTempoValid
        // | kBarPositionValid | kTimeSigValid; no cycle, chord,
        // SMPTE or clock validity is claimed.
        assert_eq!(
            context.state,
            (1 << 1) | (1 << 9) | (1 << 10) | (1 << 11) | (1 << 13)
        );
        assert_eq!(context.sample_rate, 48_000.0);
        assert_eq!(context.system_time, 0);
        assert_eq!(context.cycle_start_music, 0.0);
        assert_eq!(context.cycle_end_music, 0.0);
        assert_eq!(context.tempo, 120.0);
        assert_eq!(context.time_sig_numerator, 4);
        assert_eq!(context.time_sig_denominator, 4);
        assert_eq!(context.chord_key_note, 0);
        assert_eq!(context.chord_root_note, 0);
        assert_eq!(context.chord_mask, 0);
        assert_eq!(context.smpte_offset_subframes, 0);
        assert_eq!(context.frame_rate_fps, 30);
        assert_eq!(context.frame_rate_flags, 0);
        assert_eq!(context.samples_to_next_clock, 0);
    }

    #[test]
    fn iid_bytes_are_windows_com_compatible() {
        // IComponent E831FF31-F2D5-4301-928E-BBEE25697802 in Windows
        // GUID memory layout (Data1/2/3 little-endian).
        let iid = guid_bytes(0xE831FF31, 0xF2D5, 0x4301, [0x92, 0x8E, 0xBB, 0xEE, 0x25, 0x69, 0x78, 0x02]);
        assert_eq!(tuid_to_hex(&iid), "31FF31E8D5F20143928EBBEE25697802");
        // FUnknown / IUnknown
        let unknown = guid_bytes(0, 0, 0, [0xC0, 0, 0, 0, 0, 0, 0, 0x46]);
        assert_eq!(tuid_to_hex(&unknown), "0000000000000000C000000000000046");
    }

    #[test]
    fn synthetic_shell_enumerates_audio_only() {
        let classes = synthetic_shell();
        let audio = audio_classes(&classes);
        assert_eq!(audio.len(), 2);
        assert_eq!(audio[0].name, "Synth EQ");
    }

    #[test]
    fn pinned_class_id_resolves_exactly_and_case_insensitively() {
        let classes = synthetic_shell();
        let pinned = tuid_to_hex(&classes[1].cid).to_lowercase();
        let chosen = choose_class(&classes, Some(&pinned)).unwrap();
        assert_eq!(chosen.name, "Synth Comp");
        // Unknown pinned id fails honestly instead of substituting.
        assert!(choose_class(&classes, Some("DEADBEEF")).is_err());
        // Controller class id is not an audio substitute.
        let controller = tuid_to_hex(&classes[2].cid);
        assert!(choose_class(&classes, Some(&controller)).is_err());
        assert_eq!(choose_class(&classes, None).unwrap().name, "Synth EQ");
    }

    #[test]
    fn synthetic_editor_controller_and_size_rules() {
        // Zero controller CID = no separate controller, never create.
        assert!(!controller_cid_valid(&[0; 16]));
        assert!(controller_cid_valid(&guid_bytes(1, 2, 3, [4; 8])));
        // getSize offsets and absurd sizes clamp to a usable window.
        assert_eq!(editor_view_size(0, 0, 800, 600), (800, 600));
        assert_eq!(editor_view_size(100, 50, 900, 650), (800, 600));
        assert_eq!(editor_view_size(0, 0, 0, 0), (200, 150));
        assert_eq!(editor_view_size(0, 0, 99999, 99999), (2400, 1600));
        // Vendor-controlled rect extremes must saturate, not wrap
        // (release) or panic (debug): a huge rect is a huge window
        // request and clamps to the maximum, never the minimum.
        assert_eq!(
            editor_view_size(i32::MIN, i32::MIN, i32::MAX, i32::MAX),
            (2400, 1600)
        );
        assert_eq!(
            editor_view_size(i32::MAX, i32::MAX, i32::MIN, i32::MIN),
            (200, 150)
        );
        // Stale off-screen position clamps back into the virtual screen.
        assert_eq!(
            clamp_editor_position(5000, -3000, 800, 0, 0, 1920, 1080),
            (1820, 0)
        );
        assert_eq!(
            clamp_editor_position(100, 100, 800, -1920, 0, 3840, 1080),
            (100, 100)
        );
    }

    #[test]
    fn state_blob_round_trips_component_and_controller() {
        let blob = encode_state_blob(b"comp-state", b"ctrl-state").unwrap();
        assert_eq!(
            decode_state_blob(&blob),
            Some((b"comp-state".to_vec(), b"ctrl-state".to_vec()))
        );
        // Empty controller (editor never opened) round-trips.
        let blob = encode_state_blob(b"only", b"").unwrap();
        assert_eq!(decode_state_blob(&blob), Some((b"only".to_vec(), Vec::new())));
        // Legacy raw component state still restores.
        let legacy = base64_encode(b"legacy-raw");
        assert_eq!(decode_state_blob(&legacy), Some((b"legacy-raw".to_vec(), Vec::new())));
        // Corrupt magic blob / invalid base64 reject.
        let mut raw = b"FXS1".to_vec();
        raw.extend_from_slice(&9999u32.to_le_bytes());
        raw.extend_from_slice(b"short");
        assert_eq!(decode_state_blob(&base64_encode(&raw)), None);
        assert_eq!(decode_state_blob("not!base64"), None);
        // Oversize rejects instead of truncating.
        let big = vec![0u8; MAX_PLUGIN_STATE_BYTES + 1];
        assert_eq!(encode_state_blob(&big, b""), None);
    }

    #[test]
    fn state_capture_gate_coalesces_and_recaptures_pending() {
        let gate = StateCaptureGate::default();
        let first = gate.begin().expect("first capture runs");
        assert!(gate.is_current(first));
        // Requests during a (possibly hung) vendor getState
        // coalesce into one pending recapture, never a queue.
        assert_eq!(gate.begin(), None);
        assert_eq!(gate.begin(), None);
        let next = gate.finish(first).expect("pending recapture runs");
        assert_ne!(next, first);
        assert!(!gate.is_current(first));
        assert!(gate.is_current(next));
        assert_eq!(gate.finish(next), None);
        assert!(!gate.is_current(next));
        // Stale finish is a no-op.
        assert_eq!(gate.finish(first), None);
        // Teardown closes the gate: no new capture starts, no
        // pending recapture is remembered, and a pending one
        // recorded before close is dropped at finish.
        let gate = StateCaptureGate::default();
        let first = gate.begin().expect("capture runs");
        assert_eq!(gate.begin(), None); // pending
        gate.close();
        assert!(gate.is_closed());
        assert_eq!(gate.finish(first), None);
        assert_eq!(gate.begin(), None);
        assert!(!gate.is_current(first));
    }

    #[test]
    fn editor_open_deadline_is_thirty_seconds() {
        assert!(!editor_open_timed_out(std::time::Duration::from_secs(29)));
        assert!(editor_open_timed_out(std::time::Duration::from_secs(30)));
        assert!(editor_open_timed_out(std::time::Duration::from_secs(600)));
    }

    #[test]
    fn editor_open_retry_never_queues_behind_a_popup() {
        use std::time::Duration;
        // No creation in flight: queue (fresh open / focus).
        assert_eq!(editor_open_retry(false, None), EditorOpenRetry::Queue);
        assert_eq!(
            editor_open_retry(false, Some(Duration::from_secs(600))),
            EditorOpenRetry::Queue
        );
        // In flight within the deadline: coalesce, no second
        // creation queued behind the vendor popup.
        assert_eq!(
            editor_open_retry(true, Some(Duration::from_secs(29))),
            EditorOpenRetry::Coalesce
        );
        assert_eq!(editor_open_retry(true, None), EditorOpenRetry::Coalesce);
        // Past the deadline: named failure, still no queue and
        // the in-flight creation is left to complete or fail.
        assert_eq!(
            editor_open_retry(true, Some(Duration::from_secs(30))),
            EditorOpenRetry::TimedOut
        );
        assert!(editor_open_timeout_error()
            .starts_with("stage=editor-open-timeout: "));
    }

    #[test]
    fn editor_latest_intent_never_queues_a_second_creation() {
        // Open -> close -> open while creation is in flight
        // (e.g. authorization popup up): the repeat open
        // coalesces, the queued close is stale, and the one
        // creation stays open. No create/close/create cycle.
        let mut desired_open = true; // first open queued creation
        desired_open = false; // close during creation
        assert_eq!(
            editor_open_retry(true, Some(std::time::Duration::from_secs(1))),
            EditorOpenRetry::Coalesce,
            "repeat open during creation must not queue a second creation"
        );
        desired_open = true; // re-open: latest intent wins
        assert_eq!(
            editor_close_job_action(desired_open, true),
            EditorCloseJobAction::SkipStale
        );
        assert_eq!(
            editor_creation_finish(desired_open, true),
            EditorCreationFinish::Show
        );
        // If that creation then fails (popup cancelled), no
        // retry is queued behind it: failure is terminal for
        // the attempt and never re-popups or blacklists.
        assert_eq!(
            editor_creation_finish(desired_open, false),
            EditorCreationFinish::Failed
        );
        assert_eq!(
            editor_close_job_action(false, false),
            EditorCloseJobAction::NoWindow
        );

        // Open -> close during creation, no re-open: the
        // popup is not interrupted, and the just-created
        // editor closes without being shown.
        assert_eq!(
            editor_creation_finish(false, true),
            EditorCreationFinish::CloseNow
        );
        // Close queued before the creation job even runs
        // (UI thread busy): the job is stale and creates
        // nothing; a re-open before it runs revives the one
        // queued job instead of queueing another.
        assert_eq!(
            editor_open_job_action(false, false),
            EditorOpenJobAction::SkipStale
        );
        assert_eq!(
            editor_open_job_action(true, false),
            EditorOpenJobAction::Create
        );
        // Close -> open while the window is up: the close job
        // is stale and the open is a focus, never a recreate
        // racing an asynchronous WM_CLOSE.
        assert_eq!(
            editor_close_job_action(true, true),
            EditorCloseJobAction::SkipStale
        );
        assert_eq!(
            editor_open_job_action(true, true),
            EditorOpenJobAction::Focus
        );
        assert_eq!(
            editor_close_job_action(false, true),
            EditorCloseJobAction::CloseNow
        );
    }

    #[test]
    fn retire_drops_off_the_calling_thread() {
        // A Drop that blocks (vendor shutdown ack / getState)
        // must not run on the caller: the audio loop retires
        // and keeps its tick.
        struct SlowDrop(std::sync::mpsc::Sender<std::thread::ThreadId>);
        impl Drop for SlowDrop {
            fn drop(&mut self) {
                std::thread::sleep(std::time::Duration::from_millis(200));
                let _ = self.0.send(std::thread::current().id());
            }
        }
        let (tx, rx) = std::sync::mpsc::channel();
        let caller = std::thread::current().id();
        let started = std::time::Instant::now();
        retire_off_thread(SlowDrop(tx), "test");
        assert!(
            started.elapsed() < std::time::Duration::from_millis(100),
            "retire must not block the caller on Drop"
        );
        let dropped_on = rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("retirement thread drops the value");
        assert_ne!(dropped_on, caller);
    }

    #[test]
    fn differently_labelled_shell_still_surfaces_plugins() {
        let classes = vec![
            ClassInfo { cid: [1; 16], category: "Fx".into(), name: "Odd Label EQ".into() },
            ClassInfo { cid: [2; 16], category: "Component Controller Class".into(), name: "Ctrl".into() },
        ];
        assert_eq!(audio_classes(&classes).len(), 1);
        assert_eq!(choose_class(&classes, None).unwrap().name, "Odd Label EQ");
    }

    #[test]
    fn base64_rejects_post_padding_garbage_and_cut_quanta() {
        let blob = encode_state_blob(b"comp", b"ctrl").unwrap();
        assert!(decode_state_blob(&blob).is_some());
        // Spliced tail after padding was silently ignored,
        // restoring a prefix as if it were the saved state.
        assert_eq!(decode_state_blob(&format!("{blob}QUJD")), None);
        assert_eq!(base64_decode("QQ==QQ"), None);
        // Lone trailing sextet: cut mid-quantum.
        assert_eq!(base64_decode("Q"), None);
        assert_eq!(base64_decode("QUJDQ"), None);
        // Padded, unpadded and whitespace forms still decode.
        assert_eq!(base64_decode("QQ=="), Some(b"A".to_vec()));
        assert_eq!(base64_decode("QQ"), Some(b"A".to_vec()));
        assert_eq!(base64_decode(" QUJD\n"), Some(b"ABC".to_vec()));
    }
    #[test]
    fn param_edit_queue_latest_intent_and_bus_count_ceiling() {
        // Long drag while nothing drains: one parameter can
        // never fill the queue, and the final value is the one
        // queued.
        let mut edits = Vec::new();
        for step in 0..100_000 {
            queue_param_edit(&mut edits, 7, step as f64 / 100_000.0);
        }
        assert_eq!(edits, vec![(7, 99_999.0 / 100_000.0)]);
        // Distinct parameters past the cap: oldest evicted, the
        // edit just made always present, order is recency.
        let mut edits = Vec::new();
        for id in 0..(PARAM_EDIT_QUEUE_CAP as u32 + 10) {
            queue_param_edit(&mut edits, id, 0.5);
        }
        assert_eq!(edits.len(), PARAM_EDIT_QUEUE_CAP);
        assert_eq!(edits.first().unwrap().0, 10);
        assert_eq!(edits.last().unwrap().0, PARAM_EDIT_QUEUE_CAP as u32 + 9);
        // Re-editing a queued parameter moves it to the end at
        // its latest value without evicting anyone.
        queue_param_edit(&mut edits, 10, 0.25);
        assert_eq!(edits.len(), PARAM_EDIT_QUEUE_CAP);
        assert_eq!(edits.last().copied(), Some((10, 0.25)));
        // Non-finite edits never queue (NaN would poison the
        // processor); the last finite intent stands.
        queue_param_edit(&mut edits, 10, f64::NAN);
        assert_eq!(edits.last().copied(), Some((10, 0.25)));
        let mut fresh = Vec::new();
        queue_param_edit(&mut fresh, 11, f64::INFINITY);
        queue_param_edit(&mut fresh, 12, f64::NAN);
        assert!(fresh.is_empty());
        // Bus ceilings: real shapes pass, corrupt counts do not.
        assert!(plugin_bus_counts_sane(0, 1));
        assert!(plugin_bus_counts_sane(2, 32));
        assert!(plugin_bus_counts_sane(MAX_PLUGIN_BUSES, MAX_PLUGIN_BUSES));
        assert!(!plugin_bus_counts_sane(1, 0));
        assert!(!plugin_bus_counts_sane(-1, 1));
        assert!(!plugin_bus_counts_sane(i32::MAX, 1));
        assert!(!plugin_bus_counts_sane(1, MAX_PLUGIN_BUSES + 1));
    }
}
