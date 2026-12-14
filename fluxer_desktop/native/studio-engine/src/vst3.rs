// SPDX-License-Identifier: AGPL-3.0-or-later
//! VST3 hosting interface. Real implementations are Windows
//! (vst3_windows.rs, raw COM against the plugin DLL) and Linux
//! (vst3_linux.rs, same vtables/IIDs against the plugin .so via
//! dlopen); other platforms report unsupported and every slot is
//! dry-bypassed. Crash isolation is process-level: this engine is a
//! separate process from Electron, and scanning runs in a throwaway
//! `studio-engine scan <path>` process.

use crate::config::SlotConfig;

#[cfg(target_os = "linux")]
#[path = "vst3_linux.rs"]
mod linux;

pub struct LoadedPlugin {
    pub slot_id: String,
    pub class_id: String,
    pub latency_samples: u32,
    #[cfg(windows)]
    pub inner: crate::vst3_windows::WindowsPlugin,
    #[cfg(target_os = "linux")]
    pub inner: linux::LinuxPlugin,
}

impl LoadedPlugin {
    /// Process interleaved stereo in place. Returns false on failure
    /// (caller bypasses the slot; audio keeps flowing dry).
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

    pub fn open_editor(&mut self) -> Result<(), String> {
        #[cfg(any(windows, target_os = "linux"))]
        {
            self.inner.open_editor()
        }
        #[cfg(not(any(windows, target_os = "linux")))]
        {
            Err("VST3 editor unsupported on this platform".into())
        }
    }
}

pub fn load_plugin(slot: &SlotConfig) -> Result<LoadedPlugin, String> {
    #[cfg(windows)]
    {
        crate::vst3_windows::load_plugin(slot)
    }
    #[cfg(target_os = "linux")]
    {
        linux::load_plugin(slot)
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = slot;
        Err("VST3 hosting unsupported on this platform".into())
    }
}

/// Scan one .vst3 bundle/module. Run in a throwaway process by
/// Electron; a crash here exits non-zero and the plugin is
/// blacklisted.
pub fn scan_plugin(path: &str) -> Result<serde_json::Value, String> {
    #[cfg(windows)]
    {
        crate::vst3_windows::scan_plugin(path)
    }
    #[cfg(target_os = "linux")]
    {
        linux::scan_plugin(path)
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = path;
        Err("VST3 scan unsupported on this platform".into())
    }
}
