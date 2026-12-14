// SPDX-License-Identifier: AGPL-3.0-or-later
//! Parse the StudioProfile JSON sent by Electron (Types.ts shape) into
//! engine configuration. Unknown fields are ignored; missing fields fall
//! back to the same defaults as DEFAULT_STUDIO_SETTINGS.

use crate::dsp::{
    BuiltinKind, BuiltinParams, CompressorParams, EqParams, EqSectionParams, GateParams,
    LimiterParams, Strip,
};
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
    /// Built-in insert kind ('eq' | 'compressor' | 'limiter' |
    /// 'gate'); None for VST3 slots. The four built-ins are direct
    /// DSP nodes, not VST3 modules: path '' and classId null, no
    /// scan, helper process or blacklist, load instantly, 0 latency.
    pub builtin_kind: Option<BuiltinKind>,
    /// Parsed built-in parameters (defaults applied, ranges clamped);
    /// Some exactly when `builtin_kind` is Some.
    pub builtin_params: Option<BuiltinParams>,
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
    pub music_preset: bool,
    /// Low-spec quality tier ('auto'|'high'|'balanced'|'low'|'minimum').
    /// Caps meter fps in-engine (see meter_fps_cap) so a hand-edited
    /// profile cannot defeat the tier's meter throttling.
    pub quality_tier: String,
    pub heavy_effects_off: bool,
    pub pan_depth_db: f32,
    /// Mono voice input channel: 0 = left (ch1), 1 = right (ch2),
    /// 2 = stereo as-is. Mono selections are duplicated to L/R
    /// before preamp/inserts/pan so voice is never left-only.
    pub voice_input_channel: u8,
    /// Audio share: the designated output exits direct (bus 2)
    /// as screen share without video, bypassing mixer routing,
    /// strip controls, the master and PTT.
    pub audio_share_enabled: bool,
    /// Designated output for audio share (output-device
    /// loopback / app output / IF loopback pair carrying a DAW
    /// output). None = not designated; nothing is published.
    pub audio_share_output: Option<DawInputConfig>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            latency_compensation_ms: 0.0,
            silence_warning_enabled: true,
            silence_threshold_db: -70.0,
            silence_warn_after_ms: 3000,
            power_grace_ms: 10000,
            meter_fps: 60,
            daw_channel_pair_start: 0,
            discord_gain_db: 0.0,
            music_preset: true,
            quality_tier: "auto".into(),
            heavy_effects_off: false,
            pan_depth_db: 0.0,
            voice_input_channel: 0,
            audio_share_enabled: false,
            audio_share_output: None,
        }
    }
}

impl Settings {
    /// Meter fps ceiling for the quality tier (QualityTier.ts
    /// TIER_SETTINGS parity). 'auto' without a resolved tier from
    /// Electron caps at the low tier: never assume a fast machine.
    pub fn meter_fps_cap(&self) -> u32 {
        match self.quality_tier.as_str() {
            "high" => 60,
            "balanced" => 30,
            "low" => 20,
            "minimum" => 10,
            _ => 20,
        }
    }
    /// Effective meter fps: user value capped by the tier.
    pub fn effective_meter_fps(&self) -> u32 {
        self.meter_fps.min(self.meter_fps_cap())
    }
}

#[derive(Clone, Debug, Default)]
pub struct DawInputConfig {
    pub input_kind: String,
    pub device_id: Option<String>,
    pub target_process_id: Option<u32>,
    /// Exe name captured when the user picked the app. A saved PID
    /// alone is not identity: PIDs are reused after the app (or the
    /// whole PC session) restarts, so capture revalidates the name
    /// against the live process table before opening loopback.
    pub target_process_name: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub struct DawConfig {
    pub input_kind: String,
    pub device_id: Option<String>,
    pub channel_pair: [usize; 2],
    /// Optional target process for WASAPI process loopback (app capture).
    pub target_process_id: Option<u32>,
    pub target_process_name: Option<String>,
    /// All simultaneously selected inputs across capture / render
    /// loopback / process loopback groups (empty = primary only).
    pub inputs: Vec<DawInputConfig>,
}

/// One send/route: source or bus -> bus or destination. Every
/// send is fixed post-fader (after mute/fader/pan; Pre/Post
/// switching was removed because all audio passes through the
/// mixer). The one main-output assignment per node is not a send.
/// New sends start at -inf in the UI.
pub const MASTER_IN_ID: &str = "master-in";

#[derive(Clone, Debug)]
pub struct RouteConfig {
    pub id: String,
    pub from_id: String,
    pub to_id: String,
    /// MasterIN routes only: final destination after the master.
    pub master_destination: Option<String>,
    pub enabled: bool,
    pub gain_db: f32,
    pub muted: bool,
    pub main_output: bool,
    pub follow_main_pan: bool,
    pub pan: f32,
}

impl RouteConfig {
    /// Canonical master subset: "fluxer-voice" | "fluxer-live" |
    /// "local-monitor", the bus id for bus routes, or "" for an
    /// unset MasterIN route (sends nowhere; no source-kind
    /// default). Legacy Discord routes join Live because Discord
    /// always receives the whole Master OUT (Voice+Live); there
    /// is no direct Discord/Monitor bypass.
    pub fn destination(&self) -> &str {
        if self.to_id == MASTER_IN_ID {
            match self.master_destination.as_deref() {
                Some(d @ ("fluxer-voice" | "fluxer-live" | "local-monitor")) => d,
                Some("discord-bot") => "fluxer-live",
                _ => "",
            }
        } else if self.to_id == "discord-bot" {
            "fluxer-live"
        } else {
            &self.to_id
        }
    }
    /// True when this route enters the master stage: MasterIN
    /// routes and every legacy destination route (canonicalized).
    pub fn via_master(&self) -> bool {
        self.to_id == MASTER_IN_ID
            || matches!(
                self.to_id.as_str(),
                "fluxer-voice" | "fluxer-live" | "discord-bot" | "local-monitor"
            )
    }
}

#[derive(Clone, Debug)]
pub struct BusConfig {
    pub id: String,
    pub strip: Strip,
}

/// Exception: output->input assignments (output loopback / app output /
/// bus output as an input) are legitimate and kept. Only an assignment
/// that actually closes a feedback loop is intervened on, by capping
/// its effective gain here (mirrors FEEDBACK_LOOP_GAIN_CAP_DB in
/// Mixer.ts); the assignment is never auto-disabled.
pub const FEEDBACK_LOOP_GAIN_CAP_DB: f32 = -12.0;
#[derive(Clone, Debug)]
pub struct EngineConfig {
    /// Profile save revision (main-owned, bumped every save).
    /// 0 = absent/hand-built; graph plan caching keys on it.
    pub revision: u64,
    pub routes: Vec<RouteConfig>,
    pub slots: Vec<SlotConfig>,
    /// Master insert chain (profile.masterInserts): exactly 5 slots
    /// max, built-in + VST3 mixed, after the master fader, then
    /// straight to output (no output preamp).
    pub master_slots: Vec<SlotConfig>,
    pub blacklist: Vec<String>,
    /// Every channel strip by source id (voice-mic, daw-share, ...).
    pub strips: Vec<(String, Strip)>,
    /// Every bus by id (live-bus, mix-bus, ...), strip-shaped.
    pub buses: Vec<BusConfig>,
    pub master_gain_db: f32,
    pub master_muted: bool,
    // No master pan: the function was removed entirely. A legacy
    // settings.masterPan is preserved by profile migration as
    // settings.legacyMasterPan (backup only) and never read here,
    // so the master image is always neutral.
    pub voice_strip: Strip,
    pub live_strip: Strip,
    pub live_bus_gain_db: f32,
    pub live_bus_muted: bool,
    pub live_bus_preamp_percent: f32,
    // No voice-chain Dry/Wet: removed 2026-12-15. A legacy
    // voiceFx.legacyDryWet backup is never read here.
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
            revision: 0,
            routes: Vec::new(),
            slots: Vec::new(),
            master_slots: Vec::new(),
            blacklist: Vec::new(),
            strips: Vec::new(),
            buses: Vec::new(),
            master_gain_db: 0.0,
            master_muted: false,
            voice_strip: Strip::default(),
            live_strip: Strip::default(),
            live_bus_gain_db: 0.0,
            live_bus_muted: false,
            live_bus_preamp_percent: 100.0,
            daw: DawConfig {
                input_kind: "asio-loopback".into(),
                device_id: None,
                channel_pair: [0, 1],
                target_process_id: None,
                target_process_name: None,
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
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

/// classId normalized: trim, drop braces/hyphens, uppercase; empty
/// becomes None (first audio class) instead of never matching.
fn class_id_of(value: Option<&Value>) -> Option<String> {
    let raw = str_of(value)?;
    let normalized: String = raw.chars().filter(|c| c.is_ascii_hexdigit()).collect::<String>().to_uppercase();
    if normalized.len() == 32 { Some(normalized) } else { Some(raw.to_uppercase()) }
}

/// Parse `builtinKind` + flat `builtinParams` (number|boolean record)
/// from a slot. Missing/invalid kind means a VST3 slot; missing
/// params fall back to the shared defaults, values are clamped to
/// safe ranges by `sanitized()`.
fn parse_builtin(slot: &Value) -> (Option<BuiltinKind>, Option<BuiltinParams>) {
    let Some(kind) = slot
        .get("builtinKind")
        .and_then(Value::as_str)
        .and_then(BuiltinKind::from_name)
    else {
        return (None, None);
    };
    let params = slot.get("builtinParams");
    let num = |key: &str, fallback: f32| f32_of(params.and_then(|p| p.get(key)), fallback);
    let boolean = |key: &str, fallback: bool| bool_of(params.and_then(|p| p.get(key)), fallback);
    let parsed = match kind {
        BuiltinKind::Eq => {
            // 3 sections, each sectionNType 0=high-pass /
            // 1=peaking / 2=low-pass with sectionNEnabled,
            // sectionNFreq, sectionNGainDb, sectionNQ and
            // sectionNSlope, plus outputTrimDb.
            let defaults = EqParams::default();
            let section = |n: usize| {
                let fallback = defaults.sections[n - 1];
                let raw_type = num(&format!("section{n}Type"), fallback.filter_type as f32);
                EqSectionParams {
                    filter_type: if (0.0..=2.0).contains(&raw_type) {
                        raw_type.round() as u8
                    } else {
                        fallback.filter_type
                    },
                    enabled: boolean(&format!("section{n}Enabled"), fallback.enabled),
                    freq: num(&format!("section{n}Freq"), fallback.freq),
                    gain_db: num(&format!("section{n}GainDb"), fallback.gain_db),
                    q: num(&format!("section{n}Q"), fallback.q),
                    slope: if num(&format!("section{n}Slope"), fallback.slope as f32) >= 24.0 {
                        24
                    } else {
                        12
                    },
                }
            };
            BuiltinParams::Eq(
                EqParams {
                    sections: [section(1), section(2), section(3)],
                    output_trim_db: num("outputTrimDb", defaults.output_trim_db),
                }
                .sanitized(),
            )
        }
        BuiltinKind::Compressor => {
            let defaults = CompressorParams::default();
            BuiltinParams::Compressor(
                CompressorParams {
                    rms: boolean("rms", defaults.rms),
                    threshold_db: num("thresholdDb", defaults.threshold_db),
                    ratio: num("ratio", defaults.ratio),
                    knee_db: num("kneeDb", defaults.knee_db),
                    attack_ms: num("attackMs", defaults.attack_ms),
                    release_ms: num("releaseMs", defaults.release_ms),
                    makeup_db: num("makeupDb", defaults.makeup_db),
                }
                .sanitized(),
            )
        }
        BuiltinKind::Limiter => {
            let defaults = LimiterParams::default();
            BuiltinParams::Limiter(
                LimiterParams {
                    ceiling_db: num("ceilingDb", defaults.ceiling_db),
                    threshold_db: num("thresholdDb", defaults.threshold_db),
                    release_ms: num("releaseMs", defaults.release_ms),
                    upward_threshold_db: num(
                        "upwardThresholdDb",
                        defaults.upward_threshold_db,
                    ),
                    upward_max_boost_db: num(
                        "upwardMaxBoostDb",
                        defaults.upward_max_boost_db,
                    ),
                    upward_attack_ms: num("upwardAttackMs", defaults.upward_attack_ms),
                    upward_release_ms: num("upwardReleaseMs", defaults.upward_release_ms),
                }
                .sanitized(),
            )
        }
        BuiltinKind::Gate => {
            let defaults = GateParams::default();
            BuiltinParams::Gate(
                GateParams {
                    threshold_db: num("thresholdDb", defaults.threshold_db),
                    attack_ms: num("attackMs", defaults.attack_ms),
                    hold_ms: num("holdMs", defaults.hold_ms),
                    release_ms: num("releaseMs", defaults.release_ms),
                    range_db: num("rangeDb", defaults.range_db),
                }
                .sanitized(),
            )
        }
    };
    (Some(kind), Some(parsed))
}

fn strip_from_value(strip: &Value) -> Strip {
    Strip {
        gain_db: f32_of(strip.get("gainDb"), 0.0).clamp(-60.0, 12.0),
        pan: f32_of(strip.get("pan"), 0.0).clamp(-1.0, 1.0),
        // Dual pan only when the profile carries both knobs (stereo
        // strips/buses after migration); absent = legacy balance,
        // so an unmigrated profile sounds exactly as before.
        pan_left: strip.get("panLeft").and_then(Value::as_f64).filter(|v| v.is_finite()).map(|v| (v as f32).clamp(-1.0, 1.0)),
        pan_right: strip.get("panRight").and_then(Value::as_f64).filter(|v| v.is_finite()).map(|v| (v as f32).clamp(-1.0, 1.0)),
        legacy_pan_depth_db: f32_of(strip.get("legacyPanDepthDb"), 0.0).clamp(-6.0, 0.0),
        pan_depth_db: 0.0, // injected from settings in graph strip_of
        muted: bool_of(strip.get("muted"), false),
        inactive: bool_of(strip.get("inactive"), false),
        solo: bool_of(strip.get("solo"), false),
        solo_safe: bool_of(strip.get("soloSafe"), false),
        preamp_percent: f32_of(strip.get("preampPercent"), 100.0).clamp(0.0, 398.0),
    }
}

fn strip_for(profile: &Value, source_id: &str) -> Strip {
    if let Some(strips) = profile.get("strips").and_then(Value::as_array) {
        for strip in strips {
            if strip.get("sourceId").and_then(Value::as_str) == Some(source_id) {
                return strip_from_value(strip);
            }
        }
    }
    Strip::default()
}

/// Parse one share-input selection (designated output / DAW input).
fn parse_daw_input(input: &Value) -> Option<DawInputConfig> {
    let input_kind = str_of(input.get("inputKind")).filter(|kind| !kind.is_empty())?;
    Some(DawInputConfig {
        input_kind,
        device_id: str_of(input.get("deviceId")),
        target_process_id: input
            .get("targetProcessId")
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok()),
        target_process_name: str_of(input.get("targetProcessName")),
    })
}

/// Master insert capacity: exactly 5 slots (display and engine).
pub const MASTER_INSERT_CAPACITY: usize = 5;

/// Parse insert slots (voice chain capacity 16, master capacity 5).
/// Empty-well placeholders keep UI positions; they never load.
fn parse_slots(slots: &[Value], capacity: usize, chain_bypassed: bool) -> Vec<SlotConfig> {
    slots
        .iter()
        .filter(|slot| slot.get("empty").and_then(Value::as_bool) != Some(true))
        .take(capacity)
        .map(|slot| {
            let (builtin_kind, builtin_params) = parse_builtin(slot);
            SlotConfig {
                id: str_of(slot.get("id")).unwrap_or_default(),
                class_id: class_id_of(slot.get("classId")),
                name: str_of(slot.get("name")).unwrap_or_default(),
                path: str_of(slot.get("path")).unwrap_or_default(),
                enabled: bool_of(slot.get("enabled"), true),
                bypassed: chain_bypassed || bool_of(slot.get("bypassed"), false),
                state_base64: str_of(slot.get("stateBase64")),
                builtin_kind,
                builtin_params,
            }
        })
        .collect()
}

impl EngineConfig {
    pub fn from_profile(profile: &Value) -> Self {
        let mut config = EngineConfig::default();
        let settings = profile.get("settings");
        let get = |key: &str| settings.and_then(|s| s.get(key));
        config.settings = Settings {
            latency_compensation_ms: f32_of(get("latencyCompensationMs"), 0.0).clamp(0.0, 1000.0),
            silence_warning_enabled: true,
            silence_threshold_db: -70.0,
            silence_warn_after_ms: 3000,
            power_grace_ms: 10000,
            meter_fps: get("meterFps").and_then(Value::as_u64).unwrap_or(60).min(60) as u32,
            daw_channel_pair_start: (get("dawChannelPairStart").and_then(Value::as_u64).unwrap_or(0).min(62)) as usize,
            // Single field: discord.gainDb (legacy settings copy is
            // migrated/dropped by Electron; read it only as a
            // fallback for an unmigrated profile file).
            discord_gain_db: f32_of(
                profile.get("discord").and_then(|d| d.get("gainDb")).or_else(|| get("discordGainDb")),
                0.0,
            )
            .clamp(-60.0, 12.0),
            music_preset: true,
            // Electron may inject the resolved tier as
            // effectiveQualityTier (auto already degraded); it wins
            // over the stored preference for meter throttling.
            quality_tier: str_of(get("effectiveQualityTier"))
                .or_else(|| str_of(get("qualityTier")))
                .unwrap_or_else(|| "auto".into()),
            heavy_effects_off: bool_of(get("heavyEffectsOff"), false),
            pan_depth_db: f32_of(get("panDepthDb"), 0.0).clamp(-6.0, 0.0),
            voice_input_channel: match str_of(get("voiceInputChannel")).as_deref() {
                Some("right") => 1,
                Some("stereo") => 2,
                _ => 0,
            },
            audio_share_enabled: bool_of(get("audioShareEnabled"), false),
            audio_share_output: get("audioShareOutput").and_then(parse_daw_input),
        };
        config.master_gain_db = f32_of(get("masterGainDb"), 0.0).clamp(-60.0, 12.0);
        config.master_muted = bool_of(get("masterMuted"), false);
        // settings.masterPan / legacyMasterPan deliberately unread:
        // master pan no longer exists (see EngineConfig).

        // No fixed strip/bus gate settings are read: gating is a
        // 'gate' insert in the chain. Legacy gate* settings in
        // older profiles are ignored here (profile migration to
        // a chain gate slot happens on the Electron side).
        // settings.masterOutputPreampPercent / legacy backup and
        // strip/bus outputPreampPercent deliberately unread: the
        // output preamp was removed entirely.

        if let Some(voice_fx) = profile.get("voiceFx") {
            config.mic_device_id = str_of(voice_fx.get("inputDeviceId"));
            // Whole-chain bypass (settings voiceFxBypassed, mirrored to
            // voiceFx.bypassed): every slot bypasses, order/state kept.
            let chain_bypassed = bool_of(voice_fx.get("bypassed"), false);
            // voiceFx.dryWet / legacyDryWet deliberately unread:
            // voice-chain Dry/Wet was removed; the chain output is
            // always fully wet (bypass is the only whole-chain switch).
            if let Some(slots) = voice_fx.get("vst3Slots").and_then(Value::as_array) {
                config.slots = parse_slots(slots, 16, chain_bypassed);
            }
        }
        // Master inserts: same slot shape/system as the voice chain,
        // capacity exactly 5. No whole-chain bypass for master.
        if let Some(slots) = profile.get("masterInserts").and_then(Value::as_array) {
            config.master_slots = parse_slots(slots, MASTER_INSERT_CAPACITY, false);
        }

        if let Some(blacklist) = profile.get("vst3Blacklist").and_then(Value::as_array) {
            config.blacklist = blacklist.iter().take(1024).filter_map(|v| v.as_str().map(str::to_string)).collect();
        }

        config.voice_strip = strip_for(profile, "voice-mic");
        config.live_strip = strip_for(profile, "daw-share");
        if let Some(strips) = profile.get("strips").and_then(Value::as_array) {
            config.strips = strips
                .iter()
                .take(64)
                .filter_map(|strip| {
                    str_of(strip.get("sourceId")).map(|id| (id, strip_from_value(strip)))
                })
                .collect();
        }
        if let Some(buses) = profile.get("buses").and_then(Value::as_array) {
            config.buses = buses
                .iter()
                .take(64)
                .filter_map(|bus| {
                    str_of(bus.get("id")).map(|id| BusConfig { id, strip: strip_from_value(bus) })
                })
                .collect();
            for bus in buses {
                if bus.get("id").and_then(Value::as_str) == Some("live-bus") {
                    config.live_bus_gain_db = f32_of(bus.get("gainDb"), 0.0).clamp(-60.0, 12.0);
                    config.live_bus_muted = bool_of(bus.get("muted"), false);
                    config.live_bus_preamp_percent =
                        f32_of(bus.get("preampPercent"), 100.0).clamp(0.0, 398.0);
                }
            }
        }

        if let Some(daw) = profile.get("dawShare") {
            config.daw.input_kind = str_of(daw.get("inputKind")).unwrap_or_else(|| "asio-loopback".into());
            config.daw.device_id = str_of(daw.get("deviceId"));
            if let Some(pair) = daw.get("channelPair").and_then(Value::as_array) {
                let start = pair.first().and_then(Value::as_u64).unwrap_or(0).min(62) as usize;
                config.daw.channel_pair = [start, start + 1];
            } else {
                let start = config.settings.daw_channel_pair_start;
                config.daw.channel_pair = [start, start + 1];
            }
            config.daw.target_process_id =
                daw.get("targetProcessId").and_then(Value::as_u64).and_then(|v| u32::try_from(v).ok());
            config.daw.target_process_name = str_of(daw.get("targetProcessName"));
            if let Some(inputs) = daw.get("inputs").and_then(Value::as_array) {
                config.daw.inputs = inputs
                    .iter()
                    // Null placeholder slots keep UI positions; skip them.
                    .filter_map(parse_daw_input)
                    .collect();
                config.daw.inputs.truncate(8);
                let mut seen = std::collections::HashSet::new();
                config.daw.inputs.retain(|input| {
                    seen.insert((input.input_kind.clone(), input.device_id.clone(), input.target_process_id))
                });
            }
        }
        // Profiles from before the designated output existed:
        // inherit the first selected DAW/app output so an enabled
        // audio share keeps sounding the same output. An explicit
        // null designation (field present) stays undesignated.
        if config.settings.audio_share_output.is_none()
            && get("audioShareOutput").is_none()
        {
            config.settings.audio_share_output = config.daw.inputs.first().cloned().or_else(|| {
                (config.daw.device_id.is_some() || config.daw.target_process_id.is_some()).then(|| {
                    DawInputConfig {
                        input_kind: config.daw.input_kind.clone(),
                        device_id: config.daw.device_id.clone(),
                        target_process_id: config.daw.target_process_id,
                        target_process_name: config.daw.target_process_name.clone(),
                    }
                })
            });
        }
        if let Some(routes) = profile.get("routes").and_then(Value::as_array) {
            config.routes = routes.iter().take(256).map(|r| RouteConfig {
                id: str_of(r.get("id")).unwrap_or_default(),
                from_id: str_of(r.get("fromId")).unwrap_or_default(),
                to_id: str_of(r.get("toId")).unwrap_or_default(),
                enabled: bool_of(r.get("enabled"), true),
                gain_db: f32_of(r.get("gainDb"), 0.0).clamp(-60.0, 12.0),
                muted: bool_of(r.get("muted"), false),
                main_output: bool_of(r.get("mainOutput"), false),
                follow_main_pan: bool_of(r.get("followMainPan"), false),
                pan: f32_of(r.get("pan"), 0.0).clamp(-1.0, 1.0),
                master_destination: str_of(r.get("masterDestination")),
            }).collect();
        }
        config.own_process_id = profile.get("ownProcessId").and_then(Value::as_u64).and_then(|v| u32::try_from(v).ok());
        config.revision = profile.get("revision").and_then(Value::as_u64).unwrap_or(0);
        config
    }

    /// Strip/bus settings for a node id, if known.
    pub fn node_strip(&self, id: &str) -> Option<Strip> {
        if let Some((_, strip)) = self.strips.iter().find(|(source_id, _)| source_id == id) {
            return Some(*strip);
        }
        if let Some(bus) = self.buses.iter().find(|bus| bus.id == id) {
            return Some(bus.strip);
        }
        match id {
            "voice-mic" => Some(self.voice_strip),
            // Extra simultaneously-selected DAW inputs (daw-share-2...)
            // share the daw-share strip, including for gain staging:
            // returning None here would let their preamp/fader defeat
            // the feedback cap while the graph applies those gains.
            _ if id == "daw-share" || id.starts_with("daw-share-") => Some(self.live_strip),
            "live-bus" => Some(Strip {
                gain_db: self.live_bus_gain_db,
                muted: self.live_bus_muted,
                preamp_percent: self.live_bus_preamp_percent,
                ..Strip::default()
            }),
            _ => None,
        }
    }

    /// Gain a signal picks up traversing a node to a route's tap
    /// point: input preamp plus fader (every route is fixed
    /// post-fader; Pre/Post switching was removed).
    /// No output preamp exists. Insert-chain gain is user/plugin
    /// dependent and cannot be bounded here; the cap below covers
    /// every mixer gain stage (input preamp, faders, route gains).
    fn node_tap_gain_db(&self, route: &RouteConfig) -> f32 {
        let Some(strip) = self.node_strip(&route.from_id) else { return 0.0 };
        let percent_db = |percent: f32| {
            if percent > 0.0 { 20.0 * (percent / 100.0).log10() } else { -60.0 }
        };
        percent_db(strip.preamp_percent) + strip.gain_db
    }

    /// Shortest enabled/unmuted route path from `from` to `to` as
    /// route indices, or None.
    fn route_path(&self, from: &str, to: &str) -> Option<Vec<usize>> {
        if from == to {
            return Some(Vec::new());
        }
        // BFS over nodes; reached_by[node] = route index used to
        // first reach it, so the path is a true shortest path.
        let mut reached_by: Vec<(&str, usize)> = Vec::new();
        let mut visited: Vec<&str> = vec![from];
        let mut queue: Vec<&str> = vec![from];
        while !queue.is_empty() {
            let node = queue.remove(0);
            for (index, route) in self.routes.iter().enumerate() {
                if !route.enabled || route.muted || route.from_id != node {
                    continue;
                }
                if visited.contains(&route.to_id.as_str()) {
                    continue;
                }
                visited.push(route.to_id.as_str());
                reached_by.push((route.to_id.as_str(), index));
                if route.to_id == to {
                    let mut path = Vec::new();
                    let mut cursor = to;
                    while cursor != from {
                        let &(_, route_index) =
                            reached_by.iter().find(|(node, _)| *node == cursor)?;
                        path.push(route_index);
                        cursor = self.routes[route_index].from_id.as_str();
                    }
                    path.reverse();
                    return Some(path);
                }
                queue.push(route.to_id.as_str());
            }
        }
        None
    }

    /// True when this enabled, unmuted route closes a loop back into
    /// itself (directly or through other enabled, unmuted routes).
    pub fn route_in_feedback_loop(&self, route: &RouteConfig) -> bool {
        if !route.enabled || route.muted {
            return false;
        }
        route.from_id == route.to_id || self.route_path(&route.to_id, &route.from_id).is_some()
    }

    /// Render-loopback self-capture cycle: an output device taken
    /// as input via WASAPI render loopback also captures Fluxer's
    /// own playback (the other party's voice, monitor), unlike
    /// process loopback which excludes the own tree. If that input
    /// reaches a send destination or the local monitor, the remote
    /// voice is sent back / monitored into itself. The assignment
    /// is kept (output-as-input exception); outgoing gains are
    /// capped by effective_route_gains and the UI/engine warn.
    pub fn render_loopback_self_capture(&self) -> bool {
        let render_loopback = self.daw.input_kind == "wasapi-loopback"
            || self.daw.inputs.iter().any(|input| input.input_kind == "wasapi-loopback");
        if !render_loopback {
            return false;
        }
        ["fluxer-live", "fluxer-voice", "local-monitor"]
            .iter()
            .any(|dest| {
                self.routes.iter().any(|route| {
                    route.enabled
                        && !route.muted
                        && route.from_id == "daw-share"
                        && (route.destination() == *dest
                            || self.route_path(&route.to_id, dest).is_some())
                }) || self.routes.is_empty()
            })
    }

    /// Every simple directed cycle over enabled, unmuted routes, as
    /// route-index sets (parallel routes are distinct edges, so a
    /// duplicated send cannot hide its extra loop gain). Returns
    /// None when enumeration exceeds its budget; the caller then
    /// falls back to a per-leg cap that bounds every cycle.
    /// Shortest-cycle-only enumeration missed longer cycles sharing
    /// a chord (e.g. a square A-B-C-D-A whose legs each have a
    /// shorter chord cycle), leaving that loop uncapped.
    fn simple_cycles(&self) -> Option<Vec<Vec<usize>>> {
        let mut nodes: Vec<&str> = Vec::new();
        for route in self.routes.iter().filter(|r| r.enabled && !r.muted) {
            for id in [&route.from_id, &route.to_id] {
                if !nodes.contains(&id.as_str()) {
                    nodes.push(id.as_str());
                }
            }
        }
        let node_index = |id: &str| nodes.iter().position(|n| *n == id).unwrap_or(usize::MAX);
        let mut cycles: Vec<Vec<usize>> = Vec::new();
        let mut steps = 0usize;
        // DFS from each start node, visiting only nodes >= start so
        // each cycle is found once (from its smallest node).
        for (start, start_id) in nodes.iter().enumerate() {
            let mut stack: Vec<(&str, Vec<usize>, Vec<&str>)> =
                vec![(start_id, Vec::new(), vec![start_id])];
            while let Some((node, path, visited)) = stack.pop() {
                steps += 1;
                if steps > 200_000 || cycles.len() > 1024 {
                    return None;
                }
                for (index, route) in self.routes.iter().enumerate() {
                    if !route.enabled || route.muted || route.from_id != node {
                        continue;
                    }
                    if route.to_id == *start_id {
                        let mut cycle = path.clone();
                        cycle.push(index);
                        cycle.sort_unstable();
                        if !cycles.contains(&cycle) {
                            cycles.push(cycle);
                        }
                    } else if node_index(&route.to_id) > start
                        && !visited.contains(&route.to_id.as_str())
                    {
                        let mut next_path = path.clone();
                        next_path.push(index);
                        let mut next_visited = visited.clone();
                        next_visited.push(route.to_id.as_str());
                        stack.push((route.to_id.as_str(), next_path, next_visited));
                    }
                }
            }
        }
        Some(cycles)
    }

    /// Master gain stages applied to every destination sum.
    fn master_total_gain_db(&self) -> f32 {
        if self.master_muted {
            return -120.0;
        }
        self.master_gain_db
    }

    /// Worst (largest) gain from `start` to any send destination
    /// through subsequent routes, including each traversed node's
    /// tap gain and the master stages. Used so the render-loopback
    /// self-capture cap covers downstream buses/master, not just
    /// the first leg. Conservative bound when search is too large.
    fn worst_downstream_gain_db(&self, start: &str, gains: &[Option<f32>]) -> f32 {
        const DESTINATIONS: [&str; 5] =
            ["fluxer-live", "fluxer-voice", "discord-bot", "local-monitor", MASTER_IN_ID];
        // Every destination route passes the master (no bypass).
        let terminal_db = |_id: &str| self.master_total_gain_db();
        if DESTINATIONS.contains(&start) {
            return terminal_db(start);
        }
        let mut best = f32::NEG_INFINITY;
        let mut steps = 0usize;
        let mut stack: Vec<(&str, f32, Vec<&str>)> = vec![(start, 0.0, vec![start])];
        while let Some((node, acc, visited)) = stack.pop() {
            steps += 1;
            if steps > 100_000 {
                // Conservative: every positive stage at once.
                let bound: f32 = self
                    .routes
                    .iter()
                    .enumerate()
                    .filter_map(|(i, route)| {
                        gains[i].map(|g| (g + self.node_tap_gain_db(route)).max(0.0))
                    })
                    .sum();
                return bound + self.master_total_gain_db().max(0.0);
            }
            for (index, route) in self.routes.iter().enumerate() {
                if route.from_id != node {
                    continue;
                }
                let Some(gain) = gains[index] else { continue };
                let next_acc = acc + gain + self.node_tap_gain_db(route);
                if DESTINATIONS.contains(&route.to_id.as_str()) {
                    best = best.max(next_acc + terminal_db(&route.to_id));
                } else if !visited.contains(&route.to_id.as_str()) {
                    let mut next_visited = visited.clone();
                    next_visited.push(route.to_id.as_str());
                    stack.push((route.to_id.as_str(), next_acc, next_visited));
                }
            }
        }
        best
    }

    /// How many selected DAW inputs capture a render endpoint
    /// (coherent copies of the same playback sum in the graph).
    fn render_loopback_input_count(&self) -> usize {
        if self.daw.inputs.is_empty() {
            usize::from(self.daw.input_kind == "wasapi-loopback")
        } else {
            self.daw
                .inputs
                .iter()
                .filter(|input| input.input_kind == "wasapi-loopback")
                .count()
        }
    }

    /// True when `from` reaches any canonical master subset in
    /// `destinations` through enabled, unmuted routes (bus hops
    /// included). "discord-bot" is reached by Voice/Live subsets
    /// because Master OUT feeds Discord as a whole. Legacy empty
    /// route table keeps voice->Voice / daw->Live canonical.
    pub fn reaches_destination(&self, from: &str, destinations: &[&str]) -> bool {
        let wanted = |subset: &str| {
            destinations.contains(&subset)
                || (destinations.contains(&"discord-bot")
                    && matches!(subset, "fluxer-voice" | "fluxer-live"))
        };
        if self.routes.is_empty() {
            return match from {
                "voice-mic" => wanted("fluxer-voice"),
                "daw-share" => wanted("fluxer-live"),
                _ => false,
            };
        }
        let mut visited: Vec<&str> = vec![from];
        let mut stack: Vec<&str> = vec![from];
        while let Some(node) = stack.pop() {
            for route in self
                .routes
                .iter()
                .filter(|r| r.enabled && !r.muted && r.from_id == node)
            {
                let subset = route.destination();
                if matches!(subset, "fluxer-voice" | "fluxer-live" | "local-monitor") {
                    if wanted(subset) {
                        return true;
                    }
                } else if !subset.is_empty() && !visited.contains(&subset) {
                    visited.push(subset);
                    stack.push(subset);
                }
            }
        }
        false
    }

    /// Routing-aware capture need: a source is captured when the
    /// monitor UI is visible or when it reaches a master subset
    /// that is live. Master OUT feeds Fluxer+Discord at once, so
    /// Voice/Live routes capture for call, share and Discord
    /// sending alike; Monitor cue captures while audio is live.
    /// Track-off always releases capture.
    pub fn voice_capture_needed(&self, activity: &Activity) -> bool {
        !self.voice_strip.inactive
            && (activity.studio_ui_visible
                || activity.mic_test_monitor
                || activity.in_call
                // Sharing without a call publishes Live only, so
                // a Voice-only route does not wake the mic;
                // Discord sending takes Master OUT whole.
                || (activity.live_sharing
                    && self.reaches_destination(
                        "voice-mic",
                        &["fluxer-live", "local-monitor"],
                    ))
                || (activity.discord_sending
                    && self.reaches_destination(
                        "voice-mic",
                        &["fluxer-voice", "fluxer-live", "local-monitor"],
                    )))
    }

    pub fn daw_capture_needed(&self, activity: &Activity) -> bool {
        if self.live_strip.inactive {
            return false;
        }
        if activity.studio_ui_visible || activity.mic_test_monitor {
            return true;
        }
        // Screen-share audio direct: the share-origin input is
        // kept out of the master (double prevention), so routing
        // alone does not wake its capture.
        if activity.screen_share_audio_direct {
            return false;
        }
        (activity.in_call || activity.live_sharing || activity.discord_sending)
            && self.reaches_destination(
                "daw-share",
                &["fluxer-voice", "fluxer-live", "local-monitor"],
            )
    }

    /// Audio-share capture need: the designated output is
    /// captured directly (its own capture, never a mixer strip)
    /// while a send is live. Screen-share audio direct wins:
    /// only one direct ScreenShareAudio track sounds at a time.
    /// No designated output = no capture, nothing published.
    pub fn audio_share_capture_needed(&self, activity: &Activity) -> bool {
        self.settings.audio_share_enabled
            && self.settings.audio_share_output.is_some()
            && !activity.screen_share_audio_direct
            && (activity.in_call || activity.live_sharing || activity.discord_sending)
    }

    /// True when two selections capture the same output: same
    /// endpoint, or same app (pid, or exe name across restarts).
    fn same_output(a: &DawInputConfig, b: &DawInputConfig) -> bool {
        if a.input_kind != b.input_kind {
            return false;
        }
        if a.input_kind == "wasapi-process-loopback" {
            return (a.target_process_id.is_some()
                && a.target_process_id == b.target_process_id)
                || (a.target_process_name.is_some()
                    && a.target_process_name
                        .as_deref()
                        .map(str::to_lowercase)
                        == b.target_process_name
                            .as_deref()
                            .map(str::to_lowercase));
        }
        a.device_id.is_some() && a.device_id == b.device_id
    }

    /// Mixer source ids capturing the designated audio-share
    /// output. While audio share sounds direct, exactly these
    /// sends stay out of buses/master so the same output is
    /// never heard twice; other DAW/app inputs keep sounding
    /// through the master. Assignments are preserved.
    pub fn audio_share_suppressed_source_ids(&self) -> Vec<String> {
        let Some(designated) = &self.settings.audio_share_output else {
            return Vec::new();
        };
        if self.daw.inputs.is_empty() {
            let primary = DawInputConfig {
                input_kind: self.daw.input_kind.clone(),
                device_id: self.daw.device_id.clone(),
                target_process_id: self.daw.target_process_id,
                target_process_name: self.daw.target_process_name.clone(),
            };
            return if Self::same_output(designated, &primary) {
                vec!["daw-share".to_string()]
            } else {
                Vec::new()
            };
        }
        self.daw
            .inputs
            .iter()
            .enumerate()
            .filter(|(_, input)| Self::same_output(designated, input))
            .map(|(index, _)| {
                if index == 0 {
                    "daw-share".to_string()
                } else {
                    format!("daw-share-{}", index + 1)
                }
            })
            .collect()
    }

    /// Effective gain per route (None = disabled/muted), with the
    /// feedback cap applied across ALL mixer gain stages: the
    /// total loop gain (every route gain plus each node's preamp
    /// and fader gain along the cycle) is
    /// capped at FEEDBACK_LOOP_GAIN_CAP_DB, not just each route
    /// gain in isolation. A +12 dB fader and 398% preamps can no
    /// longer defeat the -12 dB route cap. The correction is
    /// applied to one deterministic route per cycle (smallest id)
    /// so the loop stays audible at the cap instead of being
    /// attenuated once per leg. Assignments are never disabled.
    pub fn effective_route_gains(&self) -> Vec<Option<f32>> {
        let mut gains: Vec<Option<f32>> = self
            .routes
            .iter()
            .map(|route| {
                if !route.enabled || route.muted {
                    None
                } else if self.route_in_feedback_loop(route) {
                    Some(route.gain_db.min(FEEDBACK_LOOP_GAIN_CAP_DB))
                } else {
                    Some(route.gain_db)
                }
            })
            .collect();
        match self.simple_cycles() {
            Some(cycles) => {
                // Corrections only ever reduce gains, so a fixed
                // cycle stays fixed; at most one correction per
                // cycle is needed even when cycles overlap.
                for _ in 0..=cycles.len() {
                    let mut corrected = false;
                    for cycle in &cycles {
                        // Parallel routes between the same nodes sum
                        // coherently in the graph, so a leg's gain is
                        // the combined gain of its parallel group.
                        let parallel_group = |index: usize| -> Vec<usize> {
                            let route = &self.routes[index];
                            self.routes
                                .iter()
                                .enumerate()
                                .filter(|(other, candidate)| {
                                    gains[*other].is_some()
                                        && candidate.from_id == route.from_id
                                        && candidate.to_id == route.to_id
                                        && candidate.destination() == route.destination()
                                        })
                                .map(|(other, _)| other)
                                .collect()
                        };
                        let combined_db = |index: usize| -> f32 {
                            let linear: f32 = parallel_group(index)
                                .iter()
                                .map(|&other| 10f32.powf(gains[other].unwrap_or(-120.0) / 20.0))
                                .sum();
                            if linear > 0.0 { 20.0 * linear.log10() } else { -120.0 }
                        };
                        let total: f32 = cycle
                            .iter()
                            .map(|&index| {
                                combined_db(index)
                                    + self.node_tap_gain_db(&self.routes[index])
                            })
                            .sum();
                        if total > FEEDBACK_LOOP_GAIN_CAP_DB {
                            let excess = total - FEEDBACK_LOOP_GAIN_CAP_DB;
                            let target = cycle
                                .iter()
                                .min_by(|&&a, &&b| {
                                    self.routes[a]
                                        .id
                                        .cmp(&self.routes[b].id)
                                        .then(a.cmp(&b))
                                })
                                .copied()
                                .unwrap_or(cycle[0]);
                            for index in parallel_group(target) {
                                if let Some(gain) = gains[index].as_mut() {
                                    *gain -= excess;
                                    corrected = true;
                                }
                            }
                        }
                    }
                    if !corrected {
                        break;
                    }
                }
            }
            None => {
                // Enumeration budget exceeded: cap every loop leg so
                // leg + tap <= cap, which bounds every cycle total.
                for (index, route) in self.routes.iter().enumerate() {
                    if self.route_in_feedback_loop(route) {
                        if let Some(gain) = gains[index].as_mut() {
                            *gain = gain.min(
                                FEEDBACK_LOOP_GAIN_CAP_DB - self.node_tap_gain_db(route),
                            );
                        }
                    }
                }
            }
        }
        if self.render_loopback_self_capture() {
            // The loop runs destination playback -> render loopback
            // -> daw strip -> ... -> destination, so downstream bus
            // taps, route gains and master stages count too, as do
            // coherent extra render-loopback inputs summing the
            // same playback. Cap each outgoing leg accordingly.
            let coherent_db = {
                // Coherent copies: extra render-loopback inputs and
                // parallel outgoing sends sum the same playback.
                let inputs = self.render_loopback_input_count().max(1) as f32;
                let outgoing = self
                    .routes
                    .iter()
                    .filter(|route| {
                        route.enabled && !route.muted && route.from_id == "daw-share"
                    })
                    .count()
                    .max(1) as f32;
                20.0 * (inputs * outgoing).log10()
            };
            for index in 0..self.routes.len() {
                let route = &self.routes[index];
                if route.from_id != "daw-share" || gains[index].is_none() {
                    continue;
                }
                let downstream = self.worst_downstream_gain_db(&route.to_id, &gains);
                if !downstream.is_finite() {
                    continue;
                }
                let cap = FEEDBACK_LOOP_GAIN_CAP_DB
                    - self.node_tap_gain_db(route)
                    - downstream
                    - coherent_db;
                if let Some(gain) = gains[index].as_mut() {
                    *gain = gain.min(cap);
                }
            }
        }
        gains
    }

    /// Route gain if an enabled, unmuted route exists; None = not routed.
    /// Missing route table (legacy) defaults to routed at unity for the
    /// canonical paths so old profiles keep sounding.
    pub fn route_gain(&self, from: &str, to: &str) -> Option<f32> {
        if self.routes.is_empty() {
            return Some(0.0);
        }
        let index = self.routes.iter().position(|r| r.from_id == from && r.to_id == to)?;
        self.effective_route_gains()[index]
    }
    pub fn slot_blacklisted(&self, slot: &SlotConfig) -> bool {
        // Built-in inserts cannot fail to load and are never
        // blacklisted (their empty path must not match legacy
        // bare-path entries either).
        if slot.builtin_kind.is_some() {
            return false;
        }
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
        self.blacklist.iter().any(|entry| {
            let entry = entry.to_lowercase();
            match &slot.class_id {
                Some(class_id) => {
                    entry == format!("{}|{module}", class_id.to_lowercase())
                        || entry == class_id.to_lowercase()
                }
                None => entry == slot.path.to_lowercase(),
            }
        })
    }
}

/// One row of the live process table (pid / parent / exe name).
#[derive(Clone, Debug)]
pub struct ProcessInfo {
    pub pid: u32,
    pub parent_pid: u32,
    pub name: String,
}

/// Validate a process-loopback target against the live process
/// table before capture opens. Process loopback includes the
/// target's whole tree, so the target must not be Fluxer itself, a
/// descendant of Fluxer (renderer/helper: capturing it echoes the
/// other party), or an ANCESTOR of Fluxer (its tree contains
/// Fluxer, same echo). The saved exe name must still match the
/// PID: a mismatch (or a vanished PID, or no saved name at all)
/// means the PID was reused or the app exited, and capturing
/// whatever now owns it would send the wrong app's audio. Every
/// failure is explicit; the caller reports it and captures nothing
/// for that input instead of pretending.
pub fn validate_process_loopback_target(
    target_pid: u32,
    expected_name: Option<&str>,
    own_pid: Option<u32>,
    processes: &[ProcessInfo],
) -> Result<(), String> {
    let Some(own_pid) = own_pid.filter(|pid| *pid != 0) else {
        return Err(
            "アプリ出力の自プロセス除外を確認できないため取得しません。Fluxerを再起動してアプリを選び直してください。"
                .to_string(),
        );
    };
    if target_pid == 0 || target_pid == own_pid {
        return Err(
            "アプリ出力の対象がFluxer自身のため取得しません（エコー防止）。別のアプリを選んでください。"
                .to_string(),
        );
    }
    let parent_of = |pid: u32| {
        processes
            .iter()
            .find(|proc| proc.pid == pid)
            .map(|proc| proc.parent_pid)
            .filter(|parent| *parent != 0 && *parent != pid)
    };
    // Walk up from a pid; true when `ancestor` is on that chain.
    // Bounded + cycle-safe: parent links can be stale/reused too.
    let has_ancestor = |start: u32, ancestor: u32| {
        let mut current = start;
        let mut visited: Vec<u32> = Vec::new();
        for _ in 0..64 {
            if current == ancestor {
                return true;
            }
            if visited.contains(&current) {
                return false;
            }
            visited.push(current);
            match parent_of(current) {
                Some(parent) => current = parent,
                None => return false,
            }
        }
        false
    };
    if has_ancestor(target_pid, own_pid) {
        return Err(
            "アプリ出力の対象がFluxerの子プロセスのため取得しません（相手の声のエコー防止）。別のアプリを選んでください。"
                .to_string(),
        );
    }
    if has_ancestor(own_pid, target_pid) {
        return Err(
            "アプリ出力の対象がFluxerの親プロセスのため取得しません（対象のツリーにFluxerが含まれ、相手の声を拾います）。別のアプリを選んでください。"
                .to_string(),
        );
    }
    let Some(target) = processes.iter().find(|proc| proc.pid == target_pid) else {
        return Err(
            "選択したアプリが見つかりません（終了したかPIDが変わりました）。アプリ出力を選び直してください。"
                .to_string(),
        );
    };
    let expected = expected_name.map(str::trim).filter(|name| !name.is_empty());
    let Some(expected) = expected else {
        return Err(
            "選択したアプリの名前が保存されていないため、PID再利用を確認できません。アプリ出力を選び直してください。"
                .to_string(),
        );
    };
    if !target.name.eq_ignore_ascii_case(expected) {
        return Err(format!(
            "選択したアプリのPIDが別のプロセス（{}）に再利用されているため取得しません。アプリ出力を選び直してください。",
            target.name
        ));
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Activity {
    pub in_call: bool,
    pub live_sharing: bool,
    /// Direct share/screen audio live: bypasses mixer routing
    /// and master; share-origin routes are gated out of the
    /// master graph so the same audio is not heard twice.
    pub share_audio_direct: bool,
    /// Screen-share audio specifically; wins over audio-share
    /// direct output (only one direct share track sounds).
    pub screen_share_audio_direct: bool,
    pub discord_sending: bool,
    pub studio_ui_visible: bool,
    /// Dynamic display (meters/GR/diagnostics) actually on screen.
    /// Display only: false never stops capture, chain processing,
    /// mixing or PCM; it only stops level computation/emission.
    pub meters_visible: bool,
    pub mic_test_monitor: bool,
    /// Effective Fluxer-call voice mute excluding PTT
    /// (self/server/deafen/push-to-mute/permission/microphone
    /// disable) reported by the renderer. The graph gates
    /// voice-mic before the master while set; other Out-routed
    /// strips still sound and the local-monitor cue stays audible.
    pub voice_send_muted: bool,
    /// Push-to-talk closed. Applied after the master stage in
    /// main.rs: the whole Master OUT (Fluxer Voice+Live and
    /// Discord) is silent while a send is live. Local-monitor
    /// cue and direct share/screen audio bypass it; mic test
    /// with no live send stays audible.
    pub push_to_talk_gated: bool,
}

impl Activity {
    pub fn from_value(value: &Value) -> Self {
        Self {
            in_call: bool_of(value.get("inCall"), false),
            live_sharing: bool_of(value.get("liveSharing"), false),
            share_audio_direct: bool_of(value.get("shareAudioDirect"), false),
            screen_share_audio_direct: bool_of(value.get("screenShareAudioDirect"), false),
            discord_sending: bool_of(value.get("discordSending"), false),
            studio_ui_visible: bool_of(value.get("studioUiVisible"), false),
            // Older Electron builds omit metersVisible: fall back to
            // studioUiVisible so their meters keep working.
            meters_visible: bool_of(
                value.get("metersVisible"),
                bool_of(value.get("studioUiVisible"), false),
            ),
            mic_test_monitor: bool_of(value.get("micTestMonitor"), false),
            voice_send_muted: bool_of(value.get("voiceSendMuted"), false),
            push_to_talk_gated: bool_of(value.get("pushToTalkGated"), false),
        }
    }
    /// Monitor mode: studio UI visible runs capture+levels so input
    /// selection/routing changes are audible on meters outside a call.
    /// PCM publish stays gated in Electron by inCall/live/discord.
    pub fn monitor(&self) -> bool { self.studio_ui_visible }
    pub fn any_audio(&self) -> bool {
        self.in_call || self.live_sharing || self.discord_sending || self.studio_ui_visible || self.mic_test_monitor
    }
    pub fn voice_capture(&self) -> bool { self.in_call || self.studio_ui_visible || self.mic_test_monitor }
    pub fn daw_capture(&self) -> bool {
        self.live_sharing || self.discord_sending || self.studio_ui_visible
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_profile_shape() {
        let profile = json!({
            "settings": {"silenceWarnAfterMs": 1500, "masterOutputPreampPercent": 50},
            "voiceFx": {"inputDeviceId": null, "vst3Slots": [
                {"id": "s1", "classId": "ABC", "name": "Plug", "path": "C:/x.vst3",
                 "enabled": true, "bypassed": false, "stateBase64": null}
            ]},
            "vst3Blacklist": ["ABC"],
            "strips": [{"sourceId": "daw-share", "gainDb": -6, "pan": 0.5, "muted": false, "solo": false, "preampPercent": 150, "outputPreampPercent": 25}],
            "dawShare": {"inputKind": "wasapi-process-loopback", "deviceId": null, "channelPair": [2, 3]}
        });
        let config = EngineConfig::from_profile(&profile);
        assert_eq!(config.settings.silence_warn_after_ms, 3000); // fixed, profile value ignored
        assert_eq!(config.slots.len(), 1);
        assert!(config.slot_blacklisted(&config.slots[0]));
        assert_eq!(config.live_strip.gain_db, -6.0);
        assert_eq!(config.live_strip.preamp_percent, 150.0);
        // Missing preampPercent (older profiles) defaults to unity.
        assert_eq!(config.voice_strip.preamp_percent, 100.0);
        // Legacy outputPreampPercent/masterOutputPreampPercent in
        // the profile above are ignored (function removed).
        assert_eq!(config.live_bus_preamp_percent, 100.0);
        assert_eq!(config.daw.channel_pair, [2, 3]);
    }

    #[test]
    fn monitor_activity_and_route_gains() {
        let monitor = Activity { studio_ui_visible: true, ..Default::default() };
        assert!(monitor.any_audio() && monitor.voice_capture() && monitor.daw_capture());
        // metersVisible is display-only: hidden meters keep audio,
        // and older payloads without it fall back to studioUiVisible.
        let hidden = Activity::from_value(&json!({"inCall": true, "studioUiVisible": true, "metersVisible": false}));
        assert!(!hidden.meters_visible && hidden.any_audio() && hidden.voice_capture() && hidden.daw_capture());
        let legacy = Activity::from_value(&json!({"studioUiVisible": true}));
        assert!(legacy.meters_visible);
        assert!(!Activity::default().any_audio());
        let profile = json!({"routes": [
            {"fromId":"daw-share","toId":"live-bus","enabled":true,"gainDb":-6},
            {"fromId":"daw-share-2","toId":"live-bus","enabled":false,"gainDb":0},
            {"fromId":"voice-mic","toId":"fluxer-voice","enabled":true,"gainDb":3,"muted":true}
        ]});
        let config = EngineConfig::from_profile(&profile);
        assert_eq!(config.route_gain("daw-share", "live-bus"), Some(-6.0));
        assert_eq!(config.route_gain("daw-share-2", "live-bus"), None);
        assert_eq!(config.route_gain("voice-mic", "fluxer-voice"), None);
        assert_eq!(EngineConfig::default().route_gain("daw-share", "live-bus"), Some(0.0));
    }

    #[test]
    fn feedback_loop_route_gain_capped_assignment_kept() {
        // Output (bus) assigned back as an input forming a loop: kept
        // and audible, but effective gain capped; non-loop output->input
        // assignment is untouched.
        let profile = json!({"routes": [
            {"fromId":"live-bus","toId":"mix-bus","enabled":true,"gainDb":6},
            {"fromId":"mix-bus","toId":"live-bus","enabled":true,"gainDb":0},
            {"fromId":"daw-share","toId":"live-bus","enabled":true,"gainDb":3}
        ]});
        let config = EngineConfig::from_profile(&profile);
        assert_eq!(config.route_gain("live-bus", "mix-bus"), Some(FEEDBACK_LOOP_GAIN_CAP_DB));
        assert_eq!(config.route_gain("mix-bus", "live-bus"), Some(FEEDBACK_LOOP_GAIN_CAP_DB));
        assert_eq!(config.route_gain("daw-share", "live-bus"), Some(3.0));
        // Muting one leg breaks the loop and restores stored gain.
        let muted = json!({"routes": [
            {"fromId":"live-bus","toId":"mix-bus","enabled":true,"gainDb":6},
            {"fromId":"mix-bus","toId":"live-bus","enabled":true,"gainDb":0,"muted":true}
        ]});
        let config = EngineConfig::from_profile(&muted);
        assert_eq!(config.route_gain("live-bus", "mix-bus"), Some(6.0));
        assert_eq!(config.route_gain("mix-bus", "live-bus"), None);
        // Self-loop capped too.
        let self_loop = json!({"routes": [
            {"fromId":"live-bus","toId":"live-bus","enabled":true,"gainDb":12}
        ]});
        let config = EngineConfig::from_profile(&self_loop);
        assert_eq!(config.route_gain("live-bus", "live-bus"), Some(FEEDBACK_LOOP_GAIN_CAP_DB));
    }

    #[test]
    fn feedback_cap_covers_all_gain_stages() {
        // Route gains alone are capped at -12, but +12 dB faders and
        // 398% (+12 dB) input preamps on both legs (legacy output
        // preamp values ignored) would howl uncapped. Total caps -12.
        let profile = json!({
            "strips": [],
            "buses": [
                {"id":"live-bus","gainDb":12,"preampPercent":398,"outputPreampPercent":200},
                {"id":"mix-bus","gainDb":12,"preampPercent":398,"outputPreampPercent":200}
            ],
            "routes": [
                {"id":"a","fromId":"live-bus","toId":"mix-bus","enabled":true,"gainDb":12},
                {"id":"b","fromId":"mix-bus","toId":"live-bus","enabled":true,"gainDb":12}
            ]
        });
        let config = EngineConfig::from_profile(&profile);
        let gains = config.effective_route_gains();
        // Node tap gain per leg: +12 preamp +12 fader = +24.
        let total = gains[0].unwrap() + gains[1].unwrap() + 48.0;
        assert!(total <= FEEDBACK_LOOP_GAIN_CAP_DB + 0.01, "total={total} gains={gains:?}");
        // Still audible (not muted/disabled) and assignment kept.
        assert!(gains.iter().all(|gain| gain.is_some()));
        // Legacy preFader in an old profile is ignored: sends are
        // fixed post-fader, so the fader counts toward the loop
        // total exactly like a route without the field.
        let legacy = json!({
            "buses": [
                {"id":"live-bus","gainDb":12,"preampPercent":200},
                {"id":"mix-bus","gainDb":12,"preampPercent":200}
            ],
            "routes": [
                {"id":"a","fromId":"live-bus","toId":"mix-bus","enabled":true,"gainDb":0,"preFader":true},
                {"id":"b","fromId":"mix-bus","toId":"live-bus","enabled":true,"gainDb":0,"legacyPreFader":true}
            ]
        });
        let config = EngineConfig::from_profile(&legacy);
        let gains = config.effective_route_gains();
        // Node tap gain per leg: +6 preamp +12 fader = +18.
        let total = gains[0].unwrap() + gains[1].unwrap() + 36.0;
        assert!(total <= FEEDBACK_LOOP_GAIN_CAP_DB + 0.01, "legacy total={total}");
    }

    #[test]
    fn render_loopback_self_capture_detected_and_capped() {
        let profile = json!({
            "dawShare": {"inputKind":"wasapi-loopback","inputs":[
                {"inputKind":"wasapi-loopback","deviceId":null,"targetProcessId":null}
            ]},
            "strips": [{"sourceId":"daw-share","gainDb":12,"preampPercent":200}],
            "routes": [
                {"id":"r1","fromId":"daw-share","toId":"live-bus","enabled":true,"gainDb":12},
                {"id":"r2","fromId":"live-bus","toId":"fluxer-live","enabled":true,"gainDb":0}
            ]
        });
        let config = EngineConfig::from_profile(&profile);
        assert!(config.render_loopback_self_capture());
        // Outgoing daw gain capped so node tap (+18) + route <= -12.
        assert!(config.route_gain("daw-share", "live-bus").unwrap() <= -30.0 + 0.01);
        // Process loopback excludes the own tree: no self-capture.
        let process = json!({
            "dawShare": {"inputKind":"wasapi-process-loopback","inputs":[
                {"inputKind":"wasapi-process-loopback","deviceId":null,"targetProcessId":1234}
            ]},
            "routes": [
                {"id":"r1","fromId":"daw-share","toId":"live-bus","enabled":true,"gainDb":3},
                {"id":"r2","fromId":"live-bus","toId":"fluxer-live","enabled":true,"gainDb":0}
            ]
        });
        let config = EngineConfig::from_profile(&process);
        assert!(!config.render_loopback_self_capture());
        assert_eq!(config.route_gain("daw-share", "live-bus"), Some(3.0));
        // Render loopback routed nowhere near a destination: kept, no cap.
        let monitor_only = json!({
            "dawShare": {"inputKind":"wasapi-loopback","inputs":[
                {"inputKind":"wasapi-loopback","deviceId":null,"targetProcessId":null}
            ]},
            "routes": [
                {"id":"r1","fromId":"daw-share","toId":"record-bus","enabled":true,"gainDb":3}
            ]
        });
        let config = EngineConfig::from_profile(&monitor_only);
        assert!(!config.render_loopback_self_capture());
        assert_eq!(config.route_gain("daw-share", "record-bus"), Some(3.0));
    }

    #[test]
    fn quality_tier_caps_meter_fps_in_engine() {
        for (tier, cap) in [("high", 60), ("balanced", 30), ("low", 20), ("minimum", 10), ("auto", 20)] {
            let profile = json!({"settings": {"meterFps": 60, "qualityTier": tier}});
            let config = EngineConfig::from_profile(&profile);
            assert_eq!(config.settings.effective_meter_fps(), cap, "tier={tier}");
        }
        // Electron-injected resolved tier wins over stored preference.
        let profile = json!({"settings": {"meterFps": 60, "qualityTier": "high", "effectiveQualityTier": "minimum"}});
        assert_eq!(EngineConfig::from_profile(&profile).settings.effective_meter_fps(), 10);
        // A smaller user value is respected (tier is a ceiling).
        let profile = json!({"settings": {"meterFps": 5, "qualityTier": "high"}});
        assert_eq!(EngineConfig::from_profile(&profile).settings.effective_meter_fps(), 5);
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
            builtin_kind: None,
            builtin_params: None,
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

    #[test]
    fn master_inserts_parse_with_capacity_five_and_mixed_kinds() {
        let slots: Vec<_> = (0..7)
            .map(|i| {
                if i == 0 {
                    json!({"id":"m-eq","name":"EQ","enabled":true,"bypassed":false,"builtinKind":"eq","builtinParams":{}})
                } else if i == 1 {
                    json!({"id":"m-empty","empty":true})
                } else {
                    json!({"id":format!("m-{i}"),"name":format!("P{i}"),"path":format!("C:/VST3/P{i}.vst3"),"enabled":true,"bypassed":i==2})
                }
            })
            .collect();
        let config = EngineConfig::from_profile(&json!({
            "masterInserts": slots,
            "settings": {"masterPan": -1.0, "legacyMasterPan": -1.0}
        }));
        // Empty well skipped, capacity exactly 5 occupied.
        assert_eq!(config.master_slots.len(), 5);
        assert_eq!(config.master_slots[0].id, "m-eq");
        assert!(config.master_slots[0].builtin_kind.is_some());
        assert!(config.master_slots[1].bypassed);
        // No master pan field exists to apply the legacy value.
        assert_eq!(config.master_gain_db, 0.0);
        // Absent masterInserts (migrated profile) = empty chain.
        assert!(EngineConfig::from_profile(&json!({})).master_slots.is_empty());
    }

    #[test]
    fn parses_builtin_slots_and_never_blacklists_them() {
        let profile = json!({
            "voiceFx": {"vst3Slots": [
                {"id": "b1", "classId": null, "name": "内蔵EQ", "path": "",
                 "enabled": true, "bypassed": false, "stateBase64": null,
                 "builtinKind": "eq",
                 "builtinParams": {"section1Type": 1, "section1Enabled": true,
                                   "section1Freq": 120, "section1GainDb": -4,
                                   "section1Q": 0.9, "section1Slope": 24,
                                   "section2Type": 1, "section2GainDb": 6,
                                   "section2Freq": 2000, "section2Q": 1.5,
                                   "outputTrimDb": -3}},
                {"id": "b2", "classId": null, "name": "内蔵コンプレッサー", "path": "",
                 "enabled": true, "bypassed": false,
                 "builtinKind": "compressor",
                 "builtinParams": {"thresholdDb": -12, "rms": true, "makeupDb": 3}},
                {"id": "b3", "classId": null, "name": "内蔵リミッター", "path": "",
                 "enabled": true, "bypassed": true, "builtinKind": "limiter",
                 "builtinParams": {"upwardThresholdDb": -30, "upwardMaxBoostDb": 12}},
                {"id": "b4", "classId": null, "name": "内蔵ゲート", "path": "",
                 "enabled": true, "bypassed": false,
                 "builtinKind": "gate",
                 "builtinParams": {"thresholdDb": -40, "rangeDb": -30}},
                {"id": "v1", "classId": "ABC", "name": "Plug", "path": "C:/x.vst3",
                 "enabled": true, "bypassed": false, "builtinKind": null, "builtinParams": null}
            ]},
            // Legacy bare-path entry matching the built-ins' empty path.
            "vst3Blacklist": [""]
        });
        let config = EngineConfig::from_profile(&profile);
        assert_eq!(config.slots.len(), 5);

        let eq = &config.slots[0];
        assert_eq!(eq.builtin_kind, Some(BuiltinKind::Eq));
        assert!(!config.slot_blacklisted(eq));
        let Some(BuiltinParams::Eq(params)) = eq.builtin_params else {
            panic!("expected EQ params, got {:?}", eq.builtin_params);
        };
        // Section 1 was switched to peaking explicitly; section 2
        // keeps its peaking type and enabled default; section 3
        // is untouched and keeps every default.
        assert_eq!(params.sections[0].filter_type, 1);
        assert!(params.sections[0].enabled);
        assert_eq!(params.sections[0].freq, 120.0);
        assert_eq!(params.sections[0].gain_db, -4.0);
        assert_eq!(params.sections[0].q, 0.9);
        assert_eq!(params.sections[0].slope, 24);
        assert_eq!(params.sections[1].filter_type, 1);
        assert!(params.sections[1].enabled);
        assert_eq!(params.sections[1].freq, 2000.0);
        assert_eq!(params.sections[1].gain_db, 6.0);
        assert_eq!(params.sections[1].q, 1.5);
        assert_eq!(params.sections[1].slope, 12);
        assert_eq!(params.sections[2].filter_type, 2);
        assert!(!params.sections[2].enabled);
        assert_eq!(params.sections[2].freq, 18_000.0);
        assert_eq!(params.sections[2].gain_db, 0.0);
        assert_eq!(params.sections[2].q, 0.707);
        assert_eq!(params.sections[2].slope, 12);
        assert_eq!(params.output_trim_db, -3.0);

        let comp = &config.slots[1];
        assert_eq!(comp.builtin_kind, Some(BuiltinKind::Compressor));
        assert!(!config.slot_blacklisted(comp));
        let Some(BuiltinParams::Compressor(params)) = comp.builtin_params else {
            panic!("expected compressor params, got {:?}", comp.builtin_params);
        };
        assert!(params.rms);
        assert_eq!(params.threshold_db, -12.0);
        // Untouched fields keep the shared defaults.
        assert_eq!(params.ratio, 3.0);
        assert_eq!(params.knee_db, 6.0);
        assert_eq!(params.attack_ms, 10.0);
        assert_eq!(params.release_ms, 120.0);
        assert_eq!(params.makeup_db, 3.0);

        // Upward params parse; untouched limiter fields keep
        // the shared defaults (protective ceiling, lift times).
        let limiter = &config.slots[2];
        assert_eq!(limiter.builtin_kind, Some(BuiltinKind::Limiter));
        assert!(limiter.bypassed);
        assert!(!config.slot_blacklisted(limiter));
        let Some(BuiltinParams::Limiter(params)) = limiter.builtin_params else {
            panic!("expected limiter params, got {:?}", limiter.builtin_params);
        };
        assert_eq!(params.ceiling_db, -1.0);
        assert_eq!(params.threshold_db, -3.0);
        assert_eq!(params.release_ms, 100.0);
        assert_eq!(params.upward_threshold_db, -30.0);
        assert_eq!(params.upward_max_boost_db, 12.0);
        assert_eq!(params.upward_attack_ms, 100.0);
        assert_eq!(params.upward_release_ms, 300.0);

        // Gate is the fourth built-in kind; untouched fields
        // keep the shared defaults.
        let gate = &config.slots[3];
        assert_eq!(gate.builtin_kind, Some(BuiltinKind::Gate));
        assert!(!config.slot_blacklisted(gate));
        let Some(BuiltinParams::Gate(params)) = gate.builtin_params else {
            panic!("expected gate params, got {:?}", gate.builtin_params);
        };
        assert_eq!(params.threshold_db, -40.0);
        assert_eq!(params.attack_ms, 2.0);
        assert_eq!(params.hold_ms, 100.0);
        assert_eq!(params.release_ms, 150.0);
        assert_eq!(params.range_db, -30.0);

        // VST3 slot stays a VST3 slot.
        let vst3 = &config.slots[4];
        assert_eq!(vst3.builtin_kind, None);
        assert_eq!(vst3.builtin_params, None);
    }

    #[test]
    fn hostile_profile_values_are_clamped_and_capped() {
        let inputs: Vec<serde_json::Value> = (0..100)
            .map(|i| serde_json::json!({"inputKind": "wasapi-loopback", "deviceId": format!("d{i}")}))
            .collect();
        let profile = serde_json::json!({
            "settings": {"latencyCompensationMs": 1e9, "silenceThresholdDb": -9999.0, "meterFps": 100000},
            "strips": [{"sourceId": "voice-mic", "gainDb": 10000.0, "pan": 99.0}],
            "buses": [{"id": "live-bus", "gainDb": -10000.0}],
            "dawShare": {"inputs": inputs},
            "ownProcessId": 9999999999u64,
        });
        let config = EngineConfig::from_profile(&profile);
        assert_eq!(config.voice_strip.gain_db, 12.0);
        assert_eq!(config.voice_strip.pan, 1.0);
        assert_eq!(config.live_bus_gain_db, -60.0);
        assert_eq!(config.settings.latency_compensation_ms, 1000.0);
        assert_eq!(config.settings.silence_threshold_db, -70.0); // fixed
        assert_eq!(config.settings.meter_fps, 60);
        assert!(config.daw.inputs.len() <= 8);
        assert_eq!(config.own_process_id, None);
    }

    #[test]
    fn feedback_cap_covers_longer_cycle_hidden_by_chords() {
        // Square A-B-C-D-A with silent chords B-D / D-B: every leg's
        // shortest cycle uses a chord, so shortest-only enumeration
        // left the square (the real circulation path) uncapped.
        let bus = |id: &str| json!({"id": id, "gainDb": 12, "preampPercent": 200});
        let profile = json!({
            "buses": [bus("a"), bus("b"), bus("c"), bus("d")],
            "routes": [
                {"id":"ab","fromId":"a","toId":"b","enabled":true,"gainDb":12},
                {"id":"bc","fromId":"b","toId":"c","enabled":true,"gainDb":12},
                {"id":"cd","fromId":"c","toId":"d","enabled":true,"gainDb":12},
                {"id":"da","fromId":"d","toId":"a","enabled":true,"gainDb":12},
                {"id":"bd","fromId":"b","toId":"d","enabled":true,"gainDb":-60},
                {"id":"db","fromId":"d","toId":"b","enabled":true,"gainDb":-60}
            ]
        });
        let config = EngineConfig::from_profile(&profile);
        let gains = config.effective_route_gains();
        // Each leg tap is +18 dB (200% preamp + 12 dB fader).
        let square_total: f32 = gains[0..4].iter().map(|g| g.unwrap() + 18.0).sum();
        assert!(
            square_total <= FEEDBACK_LOOP_GAIN_CAP_DB + 0.01,
            "square total={square_total} gains={gains:?}"
        );
    }

    #[test]
    fn feedback_cap_covers_parallel_routes() {
        // Two parallel sends A->B sum coherently; capping each
        // single-leg cycle alone leaves the combined loop hotter.
        let profile = json!({
            "buses": [
                {"id":"a","gainDb":12,"preampPercent":200},
                {"id":"b","gainDb":12,"preampPercent":200}
            ],
            "routes": [
                {"id":"p1","fromId":"a","toId":"b","enabled":true,"gainDb":12},
                {"id":"p2","fromId":"a","toId":"b","enabled":true,"gainDb":12},
                {"id":"back","fromId":"b","toId":"a","enabled":true,"gainDb":12}
            ]
        });
        let config = EngineConfig::from_profile(&profile);
        let gains = config.effective_route_gains();
        let parallel_linear: f32 =
            [gains[0].unwrap(), gains[1].unwrap()].iter().map(|g| 10f32.powf(g / 20.0)).sum();
        let total = 20.0 * parallel_linear.log10() + 18.0 + gains[2].unwrap() + 18.0;
        assert!(total <= FEEDBACK_LOOP_GAIN_CAP_DB + 0.01, "total={total} gains={gains:?}");
    }

    #[test]
    fn self_capture_cap_covers_downstream_and_master() {
        // Downstream live-bus tap (+18), its route (+12) and master
        // (+12 gain; legacy output preamp ignored) are in the loop.
        let profile = json!({
            "settings": {"masterGainDb": 12, "masterOutputPreampPercent": 200},
            "dawShare": {"inputKind":"wasapi-loopback","inputs":[
                {"inputKind":"wasapi-loopback","deviceId":null,"targetProcessId":null}
            ]},
            "strips": [{"sourceId":"daw-share","gainDb":0,"preampPercent":100}],
            "buses": [{"id":"live-bus","gainDb":12,"preampPercent":200}],
            "routes": [
                {"id":"r1","fromId":"daw-share","toId":"live-bus","enabled":true,"gainDb":12},
                {"id":"r2","fromId":"live-bus","toId":"fluxer-live","enabled":true,"gainDb":12}
            ]
        });
        let config = EngineConfig::from_profile(&profile);
        let gain = config.route_gain("daw-share", "live-bus").unwrap();
        let downstream = 18.0 + 12.0 + 12.0;
        assert!(
            gain + downstream <= FEEDBACK_LOOP_GAIN_CAP_DB + 0.01,
            "gain={gain} downstream={downstream}"
        );
    }

    #[test]
    fn capture_need_follows_routing_and_track_off() {
        let profile = json!({
            "routes": [
                {"id":"v","fromId":"voice-mic","toId":"fluxer-voice","enabled":true,"gainDb":0},
                {"id":"d","fromId":"daw-share","toId":"live-bus","enabled":true,"gainDb":0},
                {"id":"l","fromId":"live-bus","toId":"fluxer-live","enabled":true,"gainDb":0}
            ]
        });
        let config = EngineConfig::from_profile(&profile);
        let call = Activity { in_call: true, ..Default::default() };
        // In a call the Mix track is published, so DAW routed to
        // fluxer-live must capture even with the mixer closed.
        assert!(config.voice_capture_needed(&call));
        assert!(config.daw_capture_needed(&call));
        let share = Activity { live_sharing: true, ..Default::default() };
        assert!(config.daw_capture_needed(&share));
        // Voice only reaches fluxer-voice: no voice capture while
        // sharing without a call.
        assert!(!config.voice_capture_needed(&share));
        // Discord sending takes Master OUT whole, so voice
        // reaching Out·Voice must capture with the mixer closed.
        let discord = Activity { discord_sending: true, ..Default::default() };
        assert!(config.voice_capture_needed(&discord));
        assert!(config.daw_capture_needed(&discord));
        // Voice sent to the live destination wakes voice capture.
        let profile = json!({
            "routes": [
                {"id":"v","fromId":"voice-mic","toId":"fluxer-live","enabled":true,"gainDb":0}
            ]
        });
        let config = EngineConfig::from_profile(&profile);
        assert!(config.voice_capture_needed(&share));
        assert!(!config.daw_capture_needed(&call));
        // Track off releases capture in every activity.
        let profile = json!({
            "strips": [
                {"sourceId":"voice-mic","inactive":true},
                {"sourceId":"daw-share","inactive":true}
            ],
            "routes": [
                {"id":"v","fromId":"voice-mic","toId":"fluxer-voice","enabled":true,"gainDb":0},
                {"id":"d","fromId":"daw-share","toId":"fluxer-live","enabled":true,"gainDb":0}
            ]
        });
        let config = EngineConfig::from_profile(&profile);
        let monitor = Activity { studio_ui_visible: true, ..Default::default() };
        assert!(!config.voice_capture_needed(&monitor));
        assert!(!config.daw_capture_needed(&monitor));
        // Audio share is the designated output shared as screen
        // share without video: its own direct capture wakes with
        // no Out route and no mixer strip, while the DAW strip
        // capture does not. No designated output = no capture.
        let profile = json!({
            "settings": {
                "audioShareEnabled": true,
                "audioShareOutput": {
                    "id": "{render-1}", "group": "render-loopback",
                    "inputKind": "wasapi-loopback", "name": "Speakers",
                    "deviceId": "{render-1}",
                    "targetProcessId": null, "targetProcessName": null
                }
            },
            "routes": [
                {"id":"v","fromId":"voice-mic","toId":"fluxer-voice","enabled":true,"gainDb":0}
            ]
        });
        let config = EngineConfig::from_profile(&profile);
        assert!(config.settings.audio_share_enabled);
        assert!(config.audio_share_capture_needed(&call));
        assert!(!config.daw_capture_needed(&call));
        // Screen-share audio direct wins: one direct track only.
        let screen_direct_activity = Activity {
            in_call: true,
            live_sharing: true,
            share_audio_direct: true,
            screen_share_audio_direct: true,
            ..Default::default()
        };
        assert!(!config.audio_share_capture_needed(&screen_direct_activity));
        let profile = json!({
            "settings": {"audioShareEnabled": true, "audioShareOutput": null},
            "routes": []
        });
        let config = EngineConfig::from_profile(&profile);
        assert!(!config.audio_share_capture_needed(&call));
        // Legacy profile without a designation inherits the first
        // selected DAW/app output; only that same output's mixer
        // sends are suppressed while audio share sounds direct.
        let profile = json!({
            "settings": {"audioShareEnabled": true},
            "dawShare": {"inputs": [
                {"id": "process:200:DAW.exe", "group": "process-loopback",
                 "inputKind": "wasapi-process-loopback", "name": "DAW",
                 "deviceId": null, "targetProcessId": 200,
                 "targetProcessName": "DAW.exe"},
                {"id": "{render-2}", "group": "render-loopback",
                 "inputKind": "wasapi-loopback", "name": "Other",
                 "deviceId": "{render-2}",
                 "targetProcessId": null, "targetProcessName": null}
            ]},
            "routes": []
        });
        let config = EngineConfig::from_profile(&profile);
        assert!(config.audio_share_capture_needed(&call));
        assert_eq!(
            config.audio_share_suppressed_source_ids(),
            vec!["daw-share".to_string()]
        );
        let profile = json!({
            "routes": [
                {"id":"d","fromId":"daw-share","toId":"fluxer-live","enabled":true,"gainDb":0}
            ]
        });
        let config = EngineConfig::from_profile(&profile);
        let screen_direct = Activity {
            in_call: true,
            live_sharing: true,
            share_audio_direct: true,
            screen_share_audio_direct: true,
            ..Default::default()
        };
        assert!(!config.daw_capture_needed(&screen_direct));
        // Separate tracks are fixed ON in code (no setting field
        // exists to fold Voice into Live); stale profile values
        // are simply unread. Destination routing stays changeable:
        // a DAW route to Out·Voice reaches Voice and Discord.
        let profile = json!({
            "settings": {"publishSeparateTracks": false, "maxTracks": 1},
            "routes": [
                {"id":"d","fromId":"daw-share","toId":"master-in","masterDestination":"fluxer-voice","enabled":true,"gainDb":0}
            ]
        });
        let config = EngineConfig::from_profile(&profile);
        assert!(config.reaches_destination("daw-share", &["fluxer-voice"]));
        assert!(config.reaches_destination("daw-share", &["discord-bot"]));
        assert!(!config.reaches_destination("daw-share", &["fluxer-live"]));
    }

    #[test]
    fn process_loopback_rejects_own_tree_ancestor_and_pid_reuse() {
        // Fluxer main 100 <- renderer 101; launcher 50 <- Fluxer;
        // DAW 200 <- plugin host 201.
        let processes = vec![
            ProcessInfo { pid: 50, parent_pid: 4, name: "launcher.exe".into() },
            ProcessInfo { pid: 100, parent_pid: 50, name: "Fluxer.exe".into() },
            ProcessInfo { pid: 101, parent_pid: 100, name: "Fluxer.exe".into() },
            ProcessInfo { pid: 200, parent_pid: 4, name: "DAW.exe".into() },
            ProcessInfo { pid: 201, parent_pid: 200, name: "plugin-host.exe".into() },
        ];
        let own = Some(100);
        // Legit DAW (and its child) passes, name case-insensitive.
        assert!(validate_process_loopback_target(200, Some("daw.exe"), own, &processes).is_ok());
        assert!(validate_process_loopback_target(201, Some("plugin-host.exe"), own, &processes).is_ok());
        // Self, descendant (renderer), ancestor (launcher tree
        // contains Fluxer) all refuse.
        assert!(validate_process_loopback_target(100, Some("Fluxer.exe"), own, &processes).is_err());
        assert!(validate_process_loopback_target(101, Some("Fluxer.exe"), own, &processes).is_err());
        assert!(validate_process_loopback_target(50, Some("launcher.exe"), own, &processes).is_err());
        // PID reuse: 200 now belongs to another exe.
        assert!(validate_process_loopback_target(200, Some("Other.exe"), own, &processes).is_err());
        // Vanished PID, missing saved name, unknown own pid: refuse.
        assert!(validate_process_loopback_target(999, Some("DAW.exe"), own, &processes).is_err());
        assert!(validate_process_loopback_target(200, None, own, &processes).is_err());
        assert!(validate_process_loopback_target(200, Some("DAW.exe"), None, &processes).is_err());
    }
}
