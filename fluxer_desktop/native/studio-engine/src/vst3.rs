// SPDX-License-Identifier: AGPL-3.0-or-later
//! VST3 hosting interface. Real implementation is Windows-only
//! (vst3_windows.rs, raw COM against the plugin DLL); other platforms
//! report unsupported and every slot is dry-bypassed. Crash isolation is
//! process-level: this engine is a separate process from Electron, and
//! scanning runs in a throwaway `studio-engine scan <path>` process.

use crate::config::SlotConfig;

pub struct LoadedPlugin {
    pub latency_samples: u32,
    #[cfg(windows)]
    pub inner: crate::vst3_windows::WindowsPlugin,
    /// Editor parameter edits queued for process() (non-Windows
    /// test double; on Windows the queue lives in WindowsPlugin,
    /// fed by the component handler's performEdit).
    #[cfg(not(windows))]
    pub param_edits: Vec<(u32, f64)>,
}

/// Cap on queued editor parameter edits per instance. Edits are
/// absolute values, so dropping the oldest when a destination
/// copy is not being processed (bypassed / unrouted monitor)
/// loses nothing that matters and bounds memory.
pub const PARAM_EDIT_QUEUE_CAP: usize = 8192;

impl LoadedPlugin {
    /// Process interleaved stereo in place. Returns false on failure
    /// (caller bypasses the slot; audio keeps flowing dry).
    pub fn process(&mut self, interleaved_stereo: &mut [f32]) -> bool {
        #[cfg(windows)]
        {
            self.inner.process(interleaved_stereo)
        }
        #[cfg(not(windows))]
        {
            let _ = interleaved_stereo;
            false
        }
    }

    /// Some(samples) when the plugin reported a latency change
    /// (restartComponent / kLatencyChanged) since the last poll.
    pub fn poll_latency_change(&mut self) -> Option<u32> {
        #[cfg(windows)]
        {
            self.inner.poll_latency_change()
        }
        #[cfg(not(windows))]
        {
            None
        }
    }

    pub fn open_editor(&mut self, always_on_top: bool, position: Option<(i32, i32)>) -> Result<(), String> {
        #[cfg(windows)]
        {
            self.inner.open_editor(always_on_top, position)
        }
        #[cfg(not(windows))]
        {
            let _ = (always_on_top, position);
            Err("VST3 editor unsupported on this platform".into())
        }
    }
    /// Editor window open or being created: keep this slot loaded
    /// across idle rebuilds instead of dropping its editor.
    pub fn has_editor(&self) -> bool {
        #[cfg(windows)]
        {
            self.inner.has_editor()
        }
        #[cfg(not(windows))]
        {
            false
        }
    }
    pub fn close_editor(&mut self) {
        #[cfg(windows)]
        self.inner.close_editor();
    }
    /// Drain editor parameter edits (param id, normalized value)
    /// not yet applied by process(). The master editor drives the
    /// fluxer-live instance; main.rs replicates these edits to
    /// the other destination copies so a tweak is audible on
    /// Voice / Monitor too, not only on Live.
    pub fn take_param_edits(&mut self) -> Vec<(u32, f64)> {
        #[cfg(windows)]
        {
            self.inner.take_param_edits()
        }
        #[cfg(not(windows))]
        {
            std::mem::take(&mut self.param_edits)
        }
    }

    /// Queue editor parameter edits for the next process() call
    /// (replicated from the master editor instance).
    pub fn queue_param_edits(&mut self, edits: &[(u32, f64)]) {
        #[cfg(windows)]
        self.inner.queue_param_edits(edits);
        #[cfg(not(windows))]
        {
            self.param_edits.extend_from_slice(edits);
            if self.param_edits.len() > PARAM_EDIT_QUEUE_CAP {
                let excess = self.param_edits.len() - PARAM_EDIT_QUEUE_CAP;
                self.param_edits.drain(..excess);
            }
        }
    }

    pub fn set_always_on_top(&mut self, always_on_top: bool) {
        #[cfg(windows)]
        self.inner.set_always_on_top(always_on_top);
        #[cfg(not(windows))]
        let _ = always_on_top;
    }
}

pub fn load_plugin(slot: &SlotConfig) -> Result<LoadedPlugin, String> {
    #[cfg(windows)]
    {
        crate::vst3_windows::load_plugin(slot)
    }
    #[cfg(not(windows))]
    {
        let _ = slot;
        Err("VST3 hosting unsupported on this platform (Windows engine)".into())
    }
}

/// Scan one .vst3 bundle/DLL. Run in a throwaway process by Electron;
/// a crash/timeout here is reported with its stage and never blacklists.
pub fn scan_plugin(path: &str) -> Result<serde_json::Value, String> {
    #[cfg(windows)]
    {
        crate::vst3_windows::scan_plugin(path)
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        Err("VST3 scan unsupported on this platform (Windows engine)".into())
    }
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
    fn differently_labelled_shell_still_surfaces_plugins() {
        let classes = vec![
            ClassInfo { cid: [1; 16], category: "Fx".into(), name: "Odd Label EQ".into() },
            ClassInfo { cid: [2; 16], category: "Component Controller Class".into(), name: "Ctrl".into() },
        ];
        assert_eq!(audio_classes(&classes).len(), 1);
        assert_eq!(choose_class(&classes, None).unwrap().name, "Odd Label EQ");
    }
}
