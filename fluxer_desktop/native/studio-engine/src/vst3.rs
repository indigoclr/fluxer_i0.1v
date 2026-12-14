// SPDX-License-Identifier: AGPL-3.0-or-later
//! VST3 hosting interface. Real implementation is Windows-only
//! (vst3_windows.rs, raw COM against the plugin DLL); other platforms
//! report unsupported and every slot is dry-bypassed. Crash isolation is
//! process-level: this engine is a separate process from Electron, and
//! scanning runs in a throwaway `studio-engine scan <path>` process.

use crate::config::SlotConfig;

pub struct LoadedPlugin {
    pub slot_id: String,
    pub class_id: String,
    pub latency_samples: u32,
    #[cfg(windows)]
    pub inner: crate::vst3_windows::WindowsPlugin,
}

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
    pub fn close_editor(&mut self) {
        #[cfg(windows)]
        self.inner.close_editor();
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
/// a crash here exits non-zero and the plugin is blacklisted.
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
