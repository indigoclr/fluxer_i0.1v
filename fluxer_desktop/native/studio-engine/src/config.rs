// SPDX-License-Identifier: AGPL-3.0-or-later
//! Parse the StudioProfile JSON sent by Electron (Types.ts shape) into
//! engine configuration. Unknown fields are ignored; missing fields fall
//! back to the same defaults as DEFAULT_STUDIO_SETTINGS.

use crate::dsp::{GateParams, Strip};
use serde_json::Value;

#[derive(Clone, Debug)]
pub struct SlotConfig {
    pub id: String,
    pub class_id: Option<String>,
    pub name: String,
    pub path: String,
    pub enabled: bool,
    pub bypassed: bool,
    pub state_base64: Option<String>,
}

#[derive(Clone, Debug)]
pub struct Settings {
    pub latency_compensation_ms: f32,
    pub silence_warning_enabled: bool,
    pub silence_threshold_db: f32,
    pub silence_warn_after_ms: u64,
    pub power_grace_ms: u64,
    pub meter_fps: u32,
    pub daw_channel_pair_start: usize,
    pub discord_gain_db: f32,
    pub publish_separate_tracks: bool,
    pub music_preset: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            latency_compensation_ms: 0.0,
            silence_warning_enabled: true,
            silence_threshold_db: -70.0,
            silence_warn_after_ms: 3000,
            power_grace_ms: 10000,
            meter_fps: 30,
            daw_channel_pair_start: 0,
            discord_gain_db: 0.0,
            publish_separate_tracks: true,
            music_preset: true,
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct DawInputConfig {
    pub input_kind: String,
    pub device_id: Option<String>,
    pub target_process_id: Option<u32>,
}

#[derive(Clone, Debug, Default)]
pub struct DawConfig {
    pub input_kind: String,
    pub device_id: Option<String>,
    pub channel_pair: [usize; 2],
    /// Optional target process for WASAPI process loopback (app capture).
    pub target_process_id: Option<u32>,
    /// All simultaneously selected inputs across capture / render
    /// loopback / process loopback groups (empty = primary only).
    pub inputs: Vec<DawInputConfig>,
}

#[derive(Clone, Debug)]
pub struct EngineConfig {
    pub gate: GateParams,
    pub slots: Vec<SlotConfig>,
    pub blacklist: Vec<String>,
    pub voice_strip: Strip,
    pub live_strip: Strip,
    pub live_bus_gain_db: f32,
    pub live_bus_muted: bool,
    pub live_bus_gate_enabled: bool,
    pub live_bus_preamp_percent: f32,
    pub live_bus_output_preamp_percent: f32,
    pub master_output_preamp_percent: f32,
    pub daw: DawConfig,
    pub mic_device_id: Option<String>,
    pub settings: Settings,
    /// Electron main process id; its tree is always excluded from
    /// process-loopback capture (echo prevention invariant).
    pub own_process_id: Option<u32>,
}

impl Default for EngineConfig {
    fn default() -> Self {
        Self {
            gate: GateParams::default(),
            slots: Vec::new(),
            blacklist: Vec::new(),
            voice_strip: Strip::default(),
            live_strip: Strip::default(),
            live_bus_gain_db: 0.0,
            live_bus_muted: false,
            live_bus_gate_enabled: false,
            live_bus_preamp_percent: 100.0,
            live_bus_output_preamp_percent: 100.0,
            master_output_preamp_percent: 100.0,
            daw: DawConfig {
                input_kind: "asio-loopback".into(),
                device_id: None,
                channel_pair: [0, 1],
                target_process_id: None,
                inputs: Vec::new(),
            },
            mic_device_id: None,
            settings: Settings::default(),
            own_process_id: None,
        }
    }
}

fn f32_of(value: Option<&Value>, fallback: f32) -> f32 {
    value.and_then(Value::as_f64).map(|v| v as f32).filter(|v| v.is_finite()).unwrap_or(fallback)
}
fn bool_of(value: Option<&Value>, fallback: bool) -> bool {
    value.and_then(Value::as_bool).unwrap_or(fallback)
}
fn str_of(value: Option<&Value>) -> Option<String> {
    value.and_then(Value::as_str).map(str::to_string)
}

fn strip_for(profile: &Value, source_id: &str, default_gate_enabled: bool) -> Strip {
    let strips = profile.get("strips").and_then(Value::as_array);
    if let Some(strips) = strips {
        for strip in strips {
            if strip.get("sourceId").and_then(Value::as_str) == Some(source_id) {
                return Strip {
                    gain_db: f32_of(strip.get("gainDb"), 0.0),
                    pan: f32_of(strip.get("pan"), 0.0),
                    muted: bool_of(strip.get("muted"), false),
                    solo: bool_of(strip.get("solo"), false),
                    preamp_percent: f32_of(strip.get("preampPercent"), 100.0).clamp(0.0, 200.0),
                    gate_enabled: bool_of(strip.get("gateEnabled"), default_gate_enabled),
                    output_preamp_percent: f32_of(strip.get("outputPreampPercent"), 100.0).clamp(0.0, 200.0),
                };
            }
        }
    }
    Strip { gate_enabled: default_gate_enabled, ..Strip::default() }
}

impl EngineConfig {
    pub fn from_profile(profile: &Value) -> Self {
        let mut config = EngineConfig::default();
        let settings = profile.get("settings");
        let get = |key: &str| settings.and_then(|s| s.get(key));
        config.settings = Settings {
            latency_compensation_ms: f32_of(get("latencyCompensationMs"), 0.0),
            silence_warning_enabled: bool_of(get("silenceWarningEnabled"), true),
            silence_threshold_db: f32_of(get("silenceThresholdDb"), -70.0),
            silence_warn_after_ms: get("silenceWarnAfterMs").and_then(Value::as_u64).unwrap_or(3000),
            power_grace_ms: get("powerGraceMs").and_then(Value::as_u64).unwrap_or(10000),
            meter_fps: get("meterFps").and_then(Value::as_u64).unwrap_or(30) as u32,
            daw_channel_pair_start: get("dawChannelPairStart").and_then(Value::as_u64).unwrap_or(0) as usize,
            discord_gain_db: f32_of(get("discordGainDb"), 0.0),
            publish_separate_tracks: bool_of(get("publishSeparateTracks"), true),
            music_preset: bool_of(get("musicPreset"), true),
        };

        // Gate: settings win, profile processors are the fallback shape.
        config.gate = GateParams {
            enabled: bool_of(get("gateEnabled"), true),
            bypassed: bool_of(get("voiceFxBypassed"), false),
            threshold_db: f32_of(get("gateThresholdDb"), -45.0),
            attack_ms: f32_of(get("gateAttackMs"), 2.0),
            hold_ms: f32_of(get("gateHoldMs"), 100.0),
            release_ms: f32_of(get("gateReleaseMs"), 150.0),
            dry_wet: f32_of(get("voiceFxDryWet"), 1.0),
        };
        config.master_output_preamp_percent =
            f32_of(get("masterOutputPreampPercent"), 100.0).clamp(0.0, 200.0);

        if let Some(voice_fx) = profile.get("voiceFx") {
            config.mic_device_id = str_of(voice_fx.get("inputDeviceId"));
            if let Some(slots) = voice_fx.get("vst3Slots").and_then(Value::as_array) {
                config.slots = slots
                    .iter()
                    .take(16)
                    .map(|slot| SlotConfig {
                        id: str_of(slot.get("id")).unwrap_or_default(),
                        class_id: str_of(slot.get("classId")),
                        name: str_of(slot.get("name")).unwrap_or_default(),
                        path: str_of(slot.get("path")).unwrap_or_default(),
                        enabled: bool_of(slot.get("enabled"), true),
                        bypassed: bool_of(slot.get("bypassed"), false),
                        state_base64: str_of(slot.get("stateBase64")),
                    })
                    .collect();
            }
        }

        if let Some(blacklist) = profile.get("vst3Blacklist").and_then(Value::as_array) {
            config.blacklist = blacklist.iter().filter_map(|v| v.as_str().map(str::to_string)).collect();
        }

        config.voice_strip = strip_for(profile, "voice-mic", true);
        config.live_strip = strip_for(profile, "daw-share", false);
        if let Some(buses) = profile.get("buses").and_then(Value::as_array) {
            for bus in buses {
                if bus.get("id").and_then(Value::as_str) == Some("live-bus") {
                    config.live_bus_gain_db = f32_of(bus.get("gainDb"), 0.0);
                    config.live_bus_muted = bool_of(bus.get("muted"), false);
                    config.live_bus_gate_enabled = bool_of(bus.get("gateEnabled"), false);
                    config.live_bus_preamp_percent =
                        f32_of(bus.get("preampPercent"), 100.0).clamp(0.0, 200.0);
                    config.live_bus_output_preamp_percent =
                        f32_of(bus.get("outputPreampPercent"), 100.0).clamp(0.0, 200.0);
                }
            }
        }

        if let Some(daw) = profile.get("dawShare") {
            config.daw.input_kind = str_of(daw.get("inputKind")).unwrap_or_else(|| "asio-loopback".into());
            config.daw.device_id = str_of(daw.get("deviceId"));
            if let Some(pair) = daw.get("channelPair").and_then(Value::as_array) {
                let start = pair.first().and_then(Value::as_u64).unwrap_or(0) as usize;
                config.daw.channel_pair = [start, start + 1];
            } else {
                let start = config.settings.daw_channel_pair_start;
                config.daw.channel_pair = [start, start + 1];
            }
            config.daw.target_process_id =
                daw.get("targetProcessId").and_then(Value::as_u64).map(|v| v as u32);
            if let Some(inputs) = daw.get("inputs").and_then(Value::as_array) {
                config.daw.inputs = inputs
                    .iter()
                    .map(|input| DawInputConfig {
                        input_kind: str_of(input.get("inputKind")).unwrap_or_default(),
                        device_id: str_of(input.get("deviceId")),
                        target_process_id: input
                            .get("targetProcessId")
                            .and_then(Value::as_u64)
                            .map(|v| v as u32),
                    })
                    .collect();
            }
        }
        config.own_process_id = profile.get("ownProcessId").and_then(Value::as_u64).map(|v| v as u32);
        config
    }

    pub fn slot_blacklisted(&self, slot: &SlotConfig) -> bool {
        // Keyed by classId + module file name (mirrors vst3BlacklistKey
        // in Vst3Host.ts) so one bad Waves plugin does not blacklist the
        // whole WaveShell. Legacy bare-classId entries still match that
        // one plugin; legacy bare-path entries only match slots without
        // a classId.
        let module = slot
            .path
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or(&slot.path)
            .to_lowercase();
        self.blacklist.iter().any(|entry| match &slot.class_id {
            Some(class_id) => {
                entry == &format!("{class_id}|{module}") || entry == class_id
            }
            None => entry == &slot.path,
        })
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Activity {
    pub in_call: bool,
    pub live_sharing: bool,
    pub discord_sending: bool,
    pub studio_ui_visible: bool,
}

impl Activity {
    pub fn from_value(value: &Value) -> Self {
        Self {
            in_call: bool_of(value.get("inCall"), false),
            live_sharing: bool_of(value.get("liveSharing"), false),
            discord_sending: bool_of(value.get("discordSending"), false),
            studio_ui_visible: bool_of(value.get("studioUiVisible"), false),
        }
    }
    pub fn any_audio(&self) -> bool {
        self.in_call || self.live_sharing || self.discord_sending
    }
    pub fn daw_capture(&self) -> bool {
        self.live_sharing || self.discord_sending
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_profile_shape() {
        let profile = json!({
            "settings": {"gateThresholdDb": -30, "silenceWarnAfterMs": 1500, "masterOutputPreampPercent": 50},
            "voiceFx": {"inputDeviceId": null, "vst3Slots": [
                {"id": "s1", "classId": "ABC", "name": "Plug", "path": "C:/x.vst3",
                 "enabled": true, "bypassed": false, "stateBase64": null}
            ]},
            "vst3Blacklist": ["ABC"],
            "strips": [{"sourceId": "daw-share", "gainDb": -6, "pan": 0.5, "muted": false, "solo": false, "preampPercent": 150, "outputPreampPercent": 25, "gateEnabled": true}],
            "dawShare": {"inputKind": "wasapi-process-loopback", "deviceId": null, "channelPair": [2, 3]}
        });
        let config = EngineConfig::from_profile(&profile);
        assert_eq!(config.gate.threshold_db, -30.0);
        assert_eq!(config.settings.silence_warn_after_ms, 1500);
        assert_eq!(config.slots.len(), 1);
        assert!(config.slot_blacklisted(&config.slots[0]));
        assert_eq!(config.live_strip.gain_db, -6.0);
        assert_eq!(config.live_strip.preamp_percent, 150.0);
        // Missing preampPercent (older profiles) defaults to unity.
        assert_eq!(config.voice_strip.preamp_percent, 100.0);
        assert!(config.live_strip.gate_enabled);
        // Voice strip gate defaults on; DAW strip defaults off (above is explicit).
        assert!(config.voice_strip.gate_enabled);
        assert!(!config.live_bus_gate_enabled);
        assert_eq!(config.live_strip.output_preamp_percent, 25.0);
        assert_eq!(config.voice_strip.output_preamp_percent, 100.0);
        assert_eq!(config.live_bus_preamp_percent, 100.0);
        assert_eq!(config.live_bus_output_preamp_percent, 100.0);
        assert_eq!(config.master_output_preamp_percent, 50.0);
        assert_eq!(config.daw.channel_pair, [2, 3]);
    }

    #[test]
    fn waveshell_blacklist_is_per_class_not_per_shell() {
        let shell = "C:/Program Files/Common Files/VST3/WaveShell1-VST3 15.0_x64.vst3";
        let slot = |class_id: &str| SlotConfig {
            id: class_id.into(),
            class_id: Some(class_id.into()),
            name: class_id.into(),
            path: shell.into(),
            enabled: true,
            bypassed: false,
            state_base64: None,
        };
        let mut config = EngineConfig::default();
        config.blacklist = vec!["BAD|waveshell1-vst3 15.0_x64.vst3".into()];
        assert!(config.slot_blacklisted(&slot("BAD")));
        // Another Waves plugin in the same shell stays loadable.
        assert!(!config.slot_blacklisted(&slot("GOOD")));
        // A legacy whole-path entry must not kill every class either.
        config.blacklist = vec![shell.into()];
        assert!(!config.slot_blacklisted(&slot("GOOD")));
    }
}
