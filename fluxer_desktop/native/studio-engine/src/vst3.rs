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

    pub fn open_editor(&mut self, always_on_top: bool, position: Option<(i32, i32)>) -> Result<(), String> {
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

/// Vendor `getState` runs in-process on the plug-in UI thread and
/// cannot be killed safely if it hangs. The gate bounds the
/// damage: requests coalesce (one in flight + one pending
/// recapture, never an unbounded queue behind a hung vendor
/// call) and a watchdog reports the timeout explicitly while
/// audio keeps flowing on its own thread.
#[cfg(windows)]
pub const STATE_CAPTURE_TIMEOUT_SECS: u64 = 5;

/// Deadline for one editor-open attempt to produce
/// `editor-opened` / `editor-failed`. The single owner of this
/// deadline is Electron (`EDITOR_OPEN_TIMEOUT_MS` in
/// StudioEngine.ts, same value): it covers the queued/replayed
/// request and both platform editor paths (Windows had no
/// editor-open deadline either, only the state-capture one
/// above). On expiry Electron surfaces a named
/// `editor-failed` (stage=editor-open-timeout), clears the
/// pending claim so the user can retry, and keeps holding the
/// engine: vendor GUI creation cannot be killed in-process and
/// a vendor authorization popup must never be timed out on the
/// user, so a late `editor-opened` still recovers the slot.
/// Audio/call never stop for an editor hang, and a timeout is
/// never a blacklist strike. The native side mirrors the value
/// only so a retry against a still-hung Linux editor thread
/// answers with the same named failure instead of blocking the
/// audio loop on the editor lock or silently claiming success.
// (Dead on Windows, where only the Electron owner applies it.)
#[cfg_attr(windows, allow(dead_code))]
pub const EDITOR_OPEN_TIMEOUT_SECS: u64 = 30;

/// True when an editor-open attempt has run past the deadline
/// above without a completion event.
#[cfg_attr(windows, allow(dead_code))]
pub fn editor_open_timed_out(elapsed: std::time::Duration) -> bool {
    elapsed >= std::time::Duration::from_secs(EDITOR_OPEN_TIMEOUT_SECS)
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
    for byte in input.bytes() {
        if byte == b'=' {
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
    (
        (right - left).clamp(200, 2400),
        (bottom - top).clamp(150, 1600),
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
    fn differently_labelled_shell_still_surfaces_plugins() {
        let classes = vec![
            ClassInfo { cid: [1; 16], category: "Fx".into(), name: "Odd Label EQ".into() },
            ClassInfo { cid: [2; 16], category: "Component Controller Class".into(), name: "Ctrl".into() },
        ];
        assert_eq!(audio_classes(&classes).len(), 1);
        assert_eq!(choose_class(&classes, None).unwrap().name, "Odd Label EQ");
    }
}
