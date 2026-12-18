// SPDX-License-Identifier: AGPL-3.0-or-later
//! Parse the StudioProfile JSON sent by Electron (Types.ts shape) into
//! engine configuration. Unknown fields are ignored; missing fields fall
//! back to the same defaults as DEFAULT_STUDIO_SETTINGS.

use crate::dsp::{
    BuiltinKind, BuiltinParams, CompressorParams, EqParams, EqSectionParams, GainParams,
    GateParams, Strip, MAX_COMPENSATION_FRAMES,
};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

/// Display name of the one stereo Bus, mirroring
/// STEREO_BUS_DISPLAY_NAME in
/// fluxer_common/js/fluxer-desktop-ipc/src/DesktopLabels.ts
/// (the single source of truth shared by frontend and
/// backend; this engine cannot import TS, so the literal is
/// mirrored here and the two must move together). Engine log /
/// diagnostic / error text that names the Bus uses this value,
/// never a saved bus name. Internal ids are unchanged.
pub const STEREO_BUS_DISPLAY_NAME: &str = "Bus1";

/// Display names of the four insert plug-ins, mirroring
/// BUILTIN_PLUGIN_DISPLAY_NAMES in
/// fluxer_common/js/fluxer-desktop-ipc/src/DesktopLabels.ts
/// (the single source of truth shared by frontend and
/// backend; this engine cannot import TS, so the literals are
/// mirrored here and the two must move together). Engine log /
/// diagnostic / error text that names one of these plug-ins
/// uses these values with no prefix, never a saved slot name.
/// Internal ids / saved builtinKind values are unchanged, and
/// the saved profile is never rewritten; only the engine's
/// runtime copy carries the unified name.
pub const BUILTIN_PLUGIN_DISPLAY_NAMES: [(&str, &str); 4] = [
    ("gate", "iGATE"),
    ("eq", "iEQ"),
    ("compressor", "iCOMP"),
    ("gain", "iLIMIT"),
];

/// All four names as one label, mirroring
/// BUILTIN_PLUGIN_DISPLAY_NAMES_LABEL in DesktopLabels.ts.
pub const BUILTIN_PLUGIN_DISPLAY_NAMES_LABEL: &str = "iEQ／iGATE／iCOMP／iLIMIT";

/// Unified display name for one insert plug-in kind.
pub fn builtin_plugin_display_name(kind: BuiltinKind) -> &'static str {
    match kind {
        BuiltinKind::Gate => BUILTIN_PLUGIN_DISPLAY_NAMES[0].1,
        BuiltinKind::Eq => BUILTIN_PLUGIN_DISPLAY_NAMES[1].1,
        BuiltinKind::Compressor => BUILTIN_PLUGIN_DISPLAY_NAMES[2].1,
        BuiltinKind::Gain => BUILTIN_PLUGIN_DISPLAY_NAMES[3].1,
    }
}

#[derive(Clone, Debug)]
pub struct SlotConfig {
    pub id: String,
    pub class_id: Option<String>,
    pub name: String,
    pub path: String,
    pub enabled: bool,
    pub bypassed: bool,
    #[cfg_attr(not(any(windows, target_os = "linux")), allow(dead_code))] // applied by the VST3 loaders
    pub state_base64: Option<String>,
    /// Built-in insert kind ('eq' | 'compressor' | 'gate' |
    /// 'gain'); None for VST3 slots. The four built-ins are direct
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
    pub meter_fps: u32,
    /// Low-spec quality tier ('auto'|'high'|'balanced'|'low'|'minimum').
    /// Caps meter fps in-engine (see meter_fps_cap) so a hand-edited
    /// profile cannot defeat the tier's meter throttling.
    pub quality_tier: String,
    /// Audio share: the designated output exits direct (bus 2)
    /// as screen share without video, bypassing mixer routing,
    /// strip controls, the master and PTT.
    pub audio_share_enabled: bool,
    /// Designated output for audio share (app output via
    /// process loopback / IF loopback input pair; an output
    /// device's own loopback is refused at capture time
    /// because own playback cannot be separated from it).
    /// None = not designated; nothing is published.
    pub audio_share_output: Option<CaptureInputConfig>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            latency_compensation_ms: 0.0,
            meter_fps: 60,
            quality_tier: "auto".into(),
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

/// One capture selection: a mixer input source
/// (`sources[]` kind 'mixer-input', id input-1/input-N) or the
/// designated audio-share output (`settings.audioShareOutput`,
/// source_id empty). Each mixer input owns its strip and routes;
/// there is no shared/mirrored input strip.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CaptureInputConfig {
    /// Mixer source id (input-1, input-2, ...); empty for the
    /// designated audio-share output, which has no strip.
    pub source_id: String,
    pub input_kind: String,
    /// Selection group ('capture' | 'render-loopback' |
    /// 'process-loopback') when the profile carries it.
    pub input_group: Option<String>,
    pub device_id: Option<String>,
    pub target_process_id: Option<u32>,
    /// Exe name captured when the user picked the app. A saved PID
    /// alone is not identity: PIDs are reused after the app (or the
    /// whole PC session) restarts, so capture revalidates the name
    /// against the live process table before opening loopback.
    pub target_process_name: Option<String>,
    /// IF/hardware loopback channel pair start for this source.
    /// None = not carried by the selection (pair 0 at capture;
    /// audio-share matching then ignores the pair, as before).
    pub channel_pair_start: Option<usize>,
    /// Endpoint identity names (`deviceName` + `name`) as saved.
    /// The separation proof reads them: a Stereo Mix capture
    /// endpoint mirrors a render mix (own playback included)
    /// and must not pass as an anonymous IF loopback pair just
    /// because its display name is generic.
    pub device_name: Option<String>,
}

impl CaptureInputConfig {
    pub fn channel_pair_start(&self) -> usize {
        self.channel_pair_start.unwrap_or(0).min(62)
    }
    /// Render-endpoint loopback recaptures Fluxer's own playback
    /// (unlike process loopback, which excludes the own tree).
    pub fn is_render_loopback(&self) -> bool {
        // Group wins: a capture-endpoint loopback (Stereo Mix /
        // IF loopback pair) may carry the legacy wasapi-loopback
        // kind but is opened as a capture endpoint, not render
        // loopback, and does not recapture own playback.
        match self.input_group.as_deref() {
            Some("render-loopback") => true,
            Some("capture") | Some("process-loopback") => false,
            _ => self.input_kind == "wasapi-loopback",
        }
    }
    /// Canonical capture category for same-output identity:
    /// notation differences (kind vs group) must not defeat
    /// duplicate suppression.
    pub fn capture_category(&self) -> &'static str {
        match self.input_group.as_deref() {
            Some("process-loopback") => "process",
            Some("render-loopback") => "render",
            Some("capture") => "capture",
            _ => match self.input_kind.as_str() {
                "wasapi-process-loopback" => "process",
                "wasapi-loopback" => "render",
                "unknown-system-audio" => "unknown-system",
                _ => "capture",
            },
        }
    }
    /// Stereo Mix style capture endpoint: mirrors a render
    /// device's whole mix, own playback included. Unlike an
    /// IF/TotalMix loopback pair (user-controlled routing),
    /// separation cannot be proven from the designation, so
    /// the direct-share proof blocks it by name. Mixer
    /// additional-input use is unaffected.
    pub fn is_stereo_mix_capture(&self) -> bool {
        if self.capture_category() != "capture" {
            return false;
        }
        let name = self.device_name.as_deref().unwrap_or_default().to_lowercase();
        name.contains("stereo mix")
            || name.contains("ステレオ ミキサー")
            || name.contains("what u hear")
    }
}

/// Saved endpoint identity names combined, so a generic
/// display name ('In1') cannot hide the endpoint identity
/// carried by `deviceName` (and vice versa).
fn device_name_of(raw: &Value) -> Option<String> {
    let combined = format!(
        "{} {}",
        str_of(raw.get("deviceName")).unwrap_or_default(),
        str_of(raw.get("name")).unwrap_or_default()
    );
    let trimmed = combined.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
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
    /// Canonical destination: "master" (the one transmitted OUT),
    /// "local-monitor" (legacy Monitor route: local Master OUT
    /// playback switch only, carries no signal), or the bus id
    /// for bus routes. Legacy Voice/Live/Discord labels are
    /// Master: no Voice/Mix split, no direct Discord bypass,
    /// and no unset state (a MasterIN route with no/legacy
    /// label is Master).
    pub fn destination(&self) -> &str {
        if self.to_id == MASTER_IN_ID {
            if self.master_destination.as_deref() == Some("local-monitor") {
                "local-monitor"
            } else {
                "master"
            }
        } else if self.to_id == "local-monitor" {
            "local-monitor"
        } else if matches!(self.to_id.as_str(), "fluxer-voice" | "fluxer-live" | "discord-bot") {
            "master"
        } else {
            &self.to_id
        }
    }
    /// True when this route leaves the mixer graph: Master routes,
    /// Monitor switch routes, and legacy destination routes.
    /// Only Master routes sum into the graph output.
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
    /// Unified display name (STEREO_BUS_DISPLAY_NAME), whatever
    /// name the saved profile carries; for log/diagnostic text.
    pub display_name: &'static str,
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
    /// 0 = absent/hand-built.
    pub revision: u64,
    /// Monotonic configure sequence from Electron, separate from
    /// the persisted revision: deferred drag edits configure the
    /// engine before their disk write bumps the revision, so the
    /// graph plan must key on this (falling back to revision only
    /// for senders that do not carry a sequence).
    pub configure_sequence: u64,
    pub routes: Vec<RouteConfig>,
    pub slots: Vec<SlotConfig>,
    /// Additional-input / Bus insert chains by node id (Gate 3),
    /// capacity 16 each, built-in + VST3 mixed. The fixed
    /// track's chain is `slots`; Master has no plugin mechanism
    /// and legacy Master inserts are never parsed.
    pub node_slots: Vec<(String, Vec<SlotConfig>)>,
    pub blacklist: Vec<String>,
    /// The displayed minimal strips only: fixed track
    /// (voice-mic) and the one additional input. Extra saved
    /// strips are preserved in the profile, never parsed into
    /// the engine graph.
    pub strips: Vec<(String, Strip)>,
    /// The one displayed stereo Bus only.
    pub buses: Vec<BusConfig>,
    /// The one additional-input node id (first mixer-input
    /// strip, mirroring the TS projection/display selection),
    /// synthesized as input-1 when the profile has none.
    pub additional_input_id: Option<String>,
    /// The one Bus node id (first bus), synthesized as bus-1
    /// when the profile has none.
    pub bus_id: Option<String>,
    // No Master gain/mute/pan/output preamp/inserts exist in
    // the engine: Master is meter-only, so legacy profile
    // values for them are never parsed and cannot shape
    // Master OUT even if an unprojected profile arrives.
    pub voice_strip: Strip,
    // No voice-chain Dry/Wet: removed 2026-12-15. Legacy dryWet
    // fields are deleted by profile migration, never read here.
    /// The one additional-input capture selection.
    pub mixer_inputs: Vec<CaptureInputConfig>,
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
            configure_sequence: 0,
            routes: Vec::new(),
            slots: Vec::new(),
            node_slots: Vec::new(),
            blacklist: Vec::new(),
            strips: Vec::new(),
            buses: Vec::new(),
            additional_input_id: None,
            bus_id: None,
            voice_strip: Strip::default(),
            mixer_inputs: Vec::new(),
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
    Some(normalize_class_id(&str_of(value)?))
}

/// One classId normalization for slots AND blacklist entries:
/// Electron keys a blacklist entry with the saved classId
/// verbatim, so a braced/hyphenated moduleinfo CID stored as
/// `{56535458-...}|mod.vst3` never matched the slot's
/// normalized 32-hex id here -- a repeatedly crashing plug-in
/// was blacklisted in the profile yet loaded again every run.
fn normalize_class_id(raw: &str) -> String {
    let raw = raw.trim();
    let normalized: String = raw.chars().filter(|c| c.is_ascii_hexdigit()).collect::<String>().to_uppercase();
    if normalized.len() == 32 { normalized } else { raw.to_uppercase() }
}

/// Parse `builtinKind` + flat `builtinParams` (number|boolean record)
/// from a slot. Missing/invalid kind means a VST3 slot; missing
/// params fall back to the shared defaults, values are clamped to
/// safe ranges by `sanitized()`.
fn parse_builtin(slot: &Value) -> (Option<BuiltinKind>, Option<BuiltinParams>) {
    // Former standalone limiter slots (pre-migration profile
    // reaching the engine directly) map to gain with its
    // limiter section on; upward params are ignored.
    let legacy_limiter = slot.get("builtinKind").and_then(Value::as_str) == Some("limiter");
    let Some(kind) = slot
        .get("builtinKind")
        .and_then(Value::as_str)
        .and_then(BuiltinKind::from_name)
        .or(if legacy_limiter { Some(BuiltinKind::Gain) } else { None })
    else {
        return (None, None);
    };
    let params = slot.get("builtinParams");
    let num = |key: &str, fallback: f32| f32_of(params.and_then(|p| p.get(key)), fallback);
    let opt_num = |key: &str| {
        params
            .and_then(|p| p.get(key))
            .and_then(Value::as_f64)
            .map(|v| v as f32)
            .filter(|v| v.is_finite())
    };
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
        BuiltinKind::Gain => {
            let defaults = GainParams::default();
            BuiltinParams::Gain(
                GainParams {
                    gain_db: if legacy_limiter { 0.0 } else { num("gainDb", defaults.gain_db) },
                    limiter_enabled: legacy_limiter || boolean("limiterEnabled", defaults.limiter_enabled),
                    limiter_ceiling_db: if legacy_limiter {
                        num("ceilingDb", defaults.limiter_ceiling_db)
                    } else {
                        num("limiterCeilingDb", defaults.limiter_ceiling_db)
                    },
                    limiter_threshold_db: if legacy_limiter {
                        num("thresholdDb", defaults.limiter_threshold_db)
                    } else {
                        num("limiterThresholdDb", defaults.limiter_threshold_db)
                    },
                    // Attack/release are milliseconds (Gate 3:
                    // attack min 0.01, release min 1). Legacy
                    // microsecond fields convert once here.
                    // limiterTruePeak is ignored (TP removed).
                    limiter_attack_ms: if legacy_limiter {
                        0.01
                    } else if let Some(ms) = opt_num("limiterAttackMs") {
                        ms
                    } else if let Some(us) = opt_num("limiterAttackUs") {
                        us / 1000.0
                    } else {
                        defaults.limiter_attack_ms
                    },
                    limiter_release_ms: if legacy_limiter {
                        opt_num("releaseMs").unwrap_or(defaults.limiter_release_ms)
                    } else if let Some(ms) = opt_num("limiterReleaseMs") {
                        ms
                    } else if let Some(us) = opt_num("limiterReleaseUs") {
                        us / 1000.0
                    } else {
                        defaults.limiter_release_ms
                    },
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
        muted: bool_of(strip.get("muted"), false),
        inactive: bool_of(strip.get("inactive"), false),
        solo: bool_of(strip.get("solo"), false),
        solo_safe: bool_of(strip.get("soloSafe"), false),
        preamp_percent: f32_of(strip.get("preampPercent"), 100.0).clamp(0.0, 398.0),
    }
}

/// Legacy daw-share node id -> mixer input id (daw-share ->
/// input-1, daw-share-N -> input-N); other ids pass through.
/// Applied to strips/routes of an unmigrated profile so its
/// capture keeps sounding on the synthesized input strips.
fn remap_legacy_input_id(id: &str) -> String {
    if id == "daw-share" {
        return "input-1".to_string();
    }
    if let Some(number) = id
        .strip_prefix("daw-share-")
        .and_then(|suffix| suffix.parse::<usize>().ok())
        .filter(|number| *number >= 2)
    {
        return format!("input-{number}");
    }
    id.to_string()
}

fn channel_pair_start_of(value: &Value) -> Option<usize> {
    value
        .get("channelPairStart")
        .and_then(Value::as_u64)
        .map(|start| start.min(62) as usize)
}

/// Canonicalize a parsed capture selection in place, mirroring
/// canonicalCaptureSelection in WindowsAudio.ts: the group wins
/// when present; a group-less legacy 'wasapi-loopback' whose
/// saved name/deviceName marks a capture-endpoint loopback
/// (Loopback / Stereo Mix / TotalMix) is capture, not render.
/// Without this the engine opened such a pair as render
/// loopback (wrong endpoint, self-capture cap and warning)
/// whenever an unmigrated profile reached it directly.
fn canonicalize_capture_input(input: &mut CaptureInputConfig, raw: &Value) {
    match input.input_group.as_deref() {
        Some("capture") => {
            if input.input_kind == "wasapi-loopback" {
                input.input_kind = "hardware-loopback".into();
            }
        }
        Some("render-loopback") => {
            input.input_kind = "wasapi-loopback".into();
        }
        Some("process-loopback") => {
            input.input_kind = "wasapi-process-loopback".into();
        }
        _ => {
            if input.input_kind == "wasapi-loopback" {
                let name = format!(
                    "{} {}",
                    str_of(raw.get("deviceName")).unwrap_or_default(),
                    str_of(raw.get("name")).unwrap_or_default()
                )
                .to_lowercase();
                let capture_hint = name.contains("loopback")
                    || name.contains("stereo mix")
                    || name.contains("totalmix")
                    || name.contains("ステレオ ミキサー")
                    || name.contains("what u hear");
                if capture_hint {
                    input.input_kind = "hardware-loopback".into();
                    input.input_group = Some("capture".into());
                } else {
                    input.input_group = Some("render-loopback".into());
                }
            } else if input.input_kind == "wasapi-process-loopback" {
                input.input_group = Some("process-loopback".into());
            }
        }
    }
}

/// Parse one capture selection (designated audio-share output or
/// a legacy dawShare input). Requires an inputKind.
fn parse_capture_input(input: &Value) -> Option<CaptureInputConfig> {
    let input_kind = str_of(input.get("inputKind"))?;
    let mut parsed = CaptureInputConfig {
        source_id: String::new(),
        input_kind,
        input_group: str_of(input.get("inputGroup")).or_else(|| str_of(input.get("group"))),
        device_id: str_of(input.get("deviceId")),
        target_process_id: input
            .get("targetProcessId")
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok()),
        target_process_name: str_of(input.get("targetProcessName")),
        channel_pair_start: channel_pair_start_of(input),
        device_name: device_name_of(input),
    };
    canonicalize_capture_input(&mut parsed, input);
    Some(parsed)
}

/// Mixer inputs from `sources[]` kind 'mixer-input' (profile
/// order, duplicate ids keep the first). Only the selected
/// additional input (see from_profile) is captured; the rest
/// are selection candidates only. Each source
/// carries its own deviceId / inputKind / inputGroup /
/// targetProcessId / targetProcessName / channelPairStart; a
/// missing inputKind defaults to the IF loopback pair capture,
/// as the old primary input did.
fn parse_mixer_input_sources(profile: &Value) -> Vec<CaptureInputConfig> {
    let Some(sources) = profile.get("sources").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut inputs: Vec<CaptureInputConfig> = Vec::new();
    // HashSet dedupe: a linear scan per source is O(n^2) and a
    // hand-edited/corrupt profile with tens of thousands of
    // sources blocked the command loop for seconds (measured
    // 30,000 sources -> 5.1 s pong latency, 2026-12-17 fuzz).
    let mut seen_ids: HashSet<String> = HashSet::new();
    for source in sources {
        if source.get("kind").and_then(Value::as_str) != Some("mixer-input") {
            continue;
        }
        let source_id = remap_legacy_input_id(
            &str_of(source.get("id"))
                .unwrap_or_else(|| format!("input-{}", inputs.len() + 1)),
        );
        if !seen_ids.insert(source_id.clone()) {
            continue;
        }
        let mut parsed = CaptureInputConfig {
            source_id,
            input_kind: str_of(source.get("inputKind"))
                .unwrap_or_else(|| "asio-loopback".into()),
            input_group: str_of(source.get("inputGroup"))
                .or_else(|| str_of(source.get("group"))),
            device_id: str_of(source.get("deviceId")),
            target_process_id: source
                .get("targetProcessId")
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok()),
            target_process_name: str_of(source.get("targetProcessName")),
            channel_pair_start: channel_pair_start_of(source),
            device_name: device_name_of(source),
        };
        canonicalize_capture_input(&mut parsed, source);
        inputs.push(parsed);
    }
    inputs
}

/// Legacy fallback for an unmigrated profile sent straight to the
/// engine: synthesize input-1/input-N from dawShare.inputs, or
/// one input-1 from the dawShare scalars. The IF loopback pair
/// comes from each input's channelPairStart, else the legacy
/// channelPair / settings.dawChannelPairStart scalars. Electron
/// migration normally converts these to mixer-input sources
/// first; this only preserves capture when it has not run.
fn parse_legacy_mixer_inputs(profile: &Value) -> Vec<CaptureInputConfig> {
    let Some(legacy) = profile.get("dawShare") else {
        return Vec::new();
    };
    let legacy_pair_start = legacy
        .get("channelPair")
        .and_then(Value::as_array)
        .and_then(|pair| pair.first())
        .and_then(Value::as_u64)
        .or_else(|| {
            profile
                .get("settings")
                .and_then(|settings| settings.get("dawChannelPairStart"))
                .and_then(Value::as_u64)
        })
        .map(|start| start.min(62) as usize);
    let mut inputs: Vec<CaptureInputConfig> = legacy
        .get("inputs")
        .and_then(Value::as_array)
        .map(|entries| {
            entries
                .iter()
                // Null placeholder slots keep UI positions; skip them.
                .filter_map(parse_capture_input)
                .collect()
        })
        .unwrap_or_default();
    if inputs.is_empty() {
        let mut parsed = CaptureInputConfig {
            source_id: String::new(),
            input_kind: str_of(legacy.get("inputKind"))
                .unwrap_or_else(|| "asio-loopback".into()),
            input_group: str_of(legacy.get("inputGroup"))
                .or_else(|| str_of(legacy.get("group"))),
            device_id: str_of(legacy.get("deviceId")),
            target_process_id: legacy
                .get("targetProcessId")
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok()),
            target_process_name: str_of(legacy.get("targetProcessName")),
            channel_pair_start: None,
            device_name: device_name_of(legacy),
        };
        canonicalize_capture_input(&mut parsed, legacy);
        inputs.push(parsed);
    }
    for (index, input) in inputs.iter_mut().enumerate() {
        input.source_id = format!("input-{}", index + 1);
        if input.channel_pair_start.is_none() {
            input.channel_pair_start = legacy_pair_start;
        }
    }
    inputs
}

/// Insert capacity per displayed track (fixed/additional/Bus).
pub const TRACK_INSERT_CAPACITY: usize = 16;

/// Parse insert slots (capacity 16 per displayed track).
/// Empty-well placeholders keep UI positions; they never load.
fn parse_slots(slots: &[Value], capacity: usize, chain_bypassed: bool) -> Vec<SlotConfig> {
    // Capacity counts wells, empty placeholders included: a
    // slot past the last well (master F, voice 17th) must never
    // sound while invisible in the mixer.
    slots
        .iter()
        .take(capacity)
        .filter(|slot| slot.get("empty").and_then(Value::as_bool) != Some(true))
        .map(|slot| {
            let (builtin_kind, builtin_params) = parse_builtin(slot);
            SlotConfig {
                id: str_of(slot.get("id")).unwrap_or_default(),
                class_id: class_id_of(slot.get("classId")),
                // Unified display name on the runtime copy
                // (saved profile name is preserved untouched),
                // so log / diagnostic / error text never shows
                // a legacy or prefixed saved name.
                name: match builtin_kind {
                    Some(kind) => builtin_plugin_display_name(kind).to_string(),
                    None => str_of(slot.get("name")).unwrap_or_default(),
                },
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
            // Deliberately unread (Electron-owned or fixed):
            // silence warning is fixed in dsp::SilenceDetector;
            // powerGraceMs is Electron's shutdown grace;
            // discord.gainDb is applied by Electron on the Discord
            // PCM bus; musicPreset is fixed true in Electron;
            // heavyEffectsOff only gates UI decoration.
            meter_fps: get("meterFps").and_then(Value::as_u64).unwrap_or(60).min(60) as u32,
            // Electron may inject the resolved tier as
            // effectiveQualityTier (auto already degraded); it wins
            // over the stored preference for meter throttling.
            quality_tier: str_of(get("effectiveQualityTier"))
                .or_else(|| str_of(get("qualityTier")))
                .unwrap_or_else(|| "auto".into()),
            // settings.panDepthDb deliberately unread: pan depth
            // is fixed at -3 dB in dsp::PAN_DEPTH_DB.
            // settings.voiceInputChannel deliberately unread:
            // fixed-track entry is always centre-monoized.
            audio_share_enabled: bool_of(get("audioShareEnabled"), false),
            audio_share_output: get("audioShareOutput").and_then(parse_capture_input),
        };
        // settings.masterGainDb / masterMuted / masterPan /
        // legacyMasterPan / masterOutputPreampPercent
        // deliberately unread: Master is meter-only with no
        // gain, mute, pan, output preamp or inserts.

        // No fixed strip/bus gate settings are read: gating is a
        // 'gate' insert in the chain. Legacy gate* settings in
        // older profiles are ignored here (profile migration to
        // a chain gate slot happens on the Electron side).
        // settings.masterOutputPreampPercent (deleted by migration) and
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
                config.slots = parse_slots(slots, TRACK_INSERT_CAPACITY, chain_bypassed);
            }
        }
        // Master inserts are deliberately NOT parsed: Master is
        // meter-only with no plugin mechanism. Saved slots stay
        // in the profile, neither displayed nor routed.

        if let Some(blacklist) = profile.get("vst3Blacklist").and_then(Value::as_array) {
            config.blacklist = blacklist.iter().take(1024).filter_map(|v| v.as_str().map(str::to_string)).collect();
        }

        // ---- Minimal-configuration guarantee (engine side) ----
        // The TS runtime projection already sends only the
        // displayed minimal graph, but the engine does not rely
        // on it: an unprojected/legacy/hand-edited profile is
        // canonicalized here with the identical selection rules
        // (RuntimeProfile.ts / MinimalMixer.ts), so hidden
        // legacy strips, buses, routes and node chains can
        // never sound. Saved assignments stay in the profile;
        // only the engine copy is pruned.
        let sources_raw: Vec<&Value> = profile
            .get("sources")
            .and_then(Value::as_array)
            .map(|entries| entries.iter().collect())
            .unwrap_or_default();
        let strips_raw: Vec<&Value> = profile
            .get("strips")
            .and_then(Value::as_array)
            .map(|entries| entries.iter().collect())
            .unwrap_or_default();
        let buses_raw: Vec<&Value> = profile
            .get("buses")
            .and_then(Value::as_array)
            .map(|entries| entries.iter().collect())
            .unwrap_or_default();
        // Fixed track: voice-mic id wins, else first
        // voice-mic/microphone source; normalized to voice-mic
        // (the capture/graph node id) whatever its saved id.
        let fixed_raw_id: String = sources_raw
            .iter()
            .find(|source| str_of(source.get("id")).as_deref() == Some("voice-mic"))
            .and_then(|source| str_of(source.get("id")))
            .or_else(|| {
                sources_raw
                    .iter()
                    .find(|source| {
                        matches!(
                            source.get("kind").and_then(Value::as_str),
                            Some("voice-mic") | Some("microphone")
                        )
                    })
                    .and_then(|source| str_of(source.get("id")))
            })
            .unwrap_or_else(|| "voice-mic".to_string());
        let norm_id = |id: &str| -> String {
            if id == fixed_raw_id || id == "voice-mic" {
                "voice-mic".to_string()
            } else {
                remap_legacy_input_id(id)
            }
        };
        let strip_raw_for = |node_id: &str| -> Option<&Value> {
            strips_raw.iter().copied().find(|strip| {
                str_of(strip.get("sourceId"))
                    .map(|id| norm_id(&id) == node_id)
                    .unwrap_or(false)
            })
        };

        // Additional input: first mixer-input strip, else first
        // mixer-input source, else the legacy dawShare first
        // input, else a synthesized input-1 (display parity).
        // Saved enabled=false is not a silence factor: no In
        // on/off is displayed, so the displayed additional
        // input is captured regardless (saved value preserved
        // in the profile, matching the TS projection).
        let mixer_captures = parse_mixer_input_sources(profile);
        let legacy_captures = if mixer_captures.is_empty() {
            parse_legacy_mixer_inputs(profile)
        } else {
            Vec::new()
        };
        let (mut additional_capture, additional_saved) = {
            // Indexed lookup: strips x captures linear search
            // is the same O(n^2) command-loop block as the
            // source dedupe above on huge profiles.
            let capture_by_id: HashMap<&str, &CaptureInputConfig> = mixer_captures
                .iter()
                .map(|input| (input.source_id.as_str(), input))
                .collect();
            let by_strip = strips_raw.iter().find_map(|strip| {
                let id = norm_id(&str_of(strip.get("sourceId"))?);
                capture_by_id.get(id.as_str()).map(|input| (*input).clone())
            });
            if let Some(capture) = by_strip.or_else(|| mixer_captures.first().cloned()) {
                (capture, true)
            } else if let Some(capture) = legacy_captures.first().cloned() {
                (capture, true)
            } else {
                (
                    CaptureInputConfig {
                        source_id: "input-1".to_string(),
                        // Unassigned: inventing render-loopback
                        // with no device opened the default
                        // output loopback from the start.
                        input_kind: String::new(),
                        input_group: None,
                        device_id: None,
                        target_process_id: None,
                        target_process_name: None,
                        channel_pair_start: Some(0),
                        device_name: None,
                    },
                    false,
                )
            }
        };
        if additional_capture.source_id == "voice-mic"
            || additional_capture.source_id == MASTER_IN_ID
            || additional_capture.source_id.is_empty()
        {
            additional_capture.source_id = "input-1".to_string();
        }
        let additional_id = additional_capture.source_id.clone();
        config.additional_input_id = Some(additional_id.clone());
        config.mixer_inputs = vec![additional_capture];

        // Stereo Bus: first bus, else synthesized bus-1.
        let bus_raw = buses_raw.iter().copied().find(|bus| {
            str_of(bus.get("id")).is_some_and(|id| {
                id != "voice-mic"
                    && id != additional_id
                    && id != MASTER_IN_ID
                    && !matches!(id.as_str(), "local-monitor" | "fluxer-voice" | "fluxer-live" | "discord-bot")
            })
        });
        let bus_id = bus_raw
            .and_then(|bus| str_of(bus.get("id")))
            .unwrap_or_else(|| {
                if additional_id == "bus-1" {
                    "bus-2".to_string()
                } else {
                    "bus-1".to_string()
                }
            });
        config.bus_id = Some(bus_id.clone());
        let mut bus_strip = bus_raw.map(strip_from_value).unwrap_or_default();
        // Bus pan is dual pan only; a legacy single pan is a
        // hidden balance and must not shape audio.
        bus_strip.pan = 0.0;
        if bus_strip.pan_left.is_none() {
            bus_strip.pan_left = Some(-1.0);
        }
        if bus_strip.pan_right.is_none() {
            bus_strip.pan_right = Some(1.0);
        }
        config.buses = vec![BusConfig {
            id: bus_id.clone(),
            display_name: STEREO_BUS_DISPLAY_NAME,
            strip: bus_strip,
        }];

        // Fixed strip: track-off and dual pan are not displayed
        // for the fixed track, so they cannot silence or
        // reshape it. Additional strip: dual pan only.
        let mut fixed_strip = strip_raw_for("voice-mic")
            .map(strip_from_value)
            .unwrap_or_default();
        fixed_strip.inactive = false;
        fixed_strip.pan_left = None;
        fixed_strip.pan_right = None;
        config.voice_strip = fixed_strip;
        let mut additional_strip = strip_raw_for(&additional_id)
            .map(strip_from_value)
            .unwrap_or_default();
        additional_strip.pan = 0.0;
        if additional_strip.pan_left.is_none() {
            additional_strip.pan_left = Some(-1.0);
        }
        if additional_strip.pan_right.is_none() {
            additional_strip.pan_right = Some(1.0);
        }
        config.strips = vec![
            ("voice-mic".to_string(), fixed_strip),
            (additional_id.clone(), additional_strip),
        ];

        // Node insert chains: additional and Bus only. A
        // strip-level chain on the fixed strip and every hidden
        // node chain stay preserved in the profile, unparsed.
        if let Some(slots) = strip_raw_for(&additional_id)
            .and_then(|strip| strip.get("inserts"))
            .and_then(Value::as_array)
        {
            config.node_slots.push((
                additional_id.clone(),
                parse_slots(slots, TRACK_INSERT_CAPACITY, false),
            ));
        }
        if let Some(slots) = bus_raw
            .and_then(|bus| bus.get("inserts"))
            .and_then(Value::as_array)
        {
            config.node_slots.push((
                bus_id.clone(),
                parse_slots(slots, TRACK_INSERT_CAPACITY, false),
            ));
        }

        // Profiles from before the designated output existed:
        // inherit the saved additional input so an enabled
        // audio share keeps sounding the same output. An
        // explicit null designation (field present) stays
        // undesignated, and a synthesized additional input
        // designates nothing.
        if config.settings.audio_share_output.is_none() && get("audioShareOutput").is_none() && additional_saved {
            config.settings.audio_share_output = config
                .mixer_inputs
                .first()
                .filter(|input| {
                    // Explicit selection only: an unassigned
                    // input (kind notation, no device) must
                    // not designate the default output.
                    input.device_id.as_deref().is_some_and(|id| !id.is_empty())
                        || input.target_process_id.is_some()
                })
                .cloned()
                .map(|mut input| {
                    input.source_id.clear();
                    input
                });
        }

        // Canonical minimal routes, mirroring the projection:
        // fixed main -> Master always, one fixed -> Bus send
        // (saved, else silent), additional main exactly
        // Master/Bus/OFF, Bus -> Master always, and Monitor
        // switches for the three displayed nodes. Every other
        // saved route (extra sends, duplicates, Bus->Bus,
        // legacy destinations) is preserved in the profile
        // and sounds nowhere.
        let raw_routes: Vec<RouteConfig> = profile
            .get("routes")
            .and_then(Value::as_array)
            .map(|routes| {
                routes
                    .iter()
                    .map(|r| RouteConfig {
                        id: str_of(r.get("id")).unwrap_or_default(),
                        from_id: norm_id(&str_of(r.get("fromId")).unwrap_or_default()),
                        to_id: norm_id(&str_of(r.get("toId")).unwrap_or_default()),
                        enabled: bool_of(r.get("enabled"), true),
                        gain_db: f32_of(r.get("gainDb"), 0.0).clamp(-60.0, 12.0),
                        muted: bool_of(r.get("muted"), false),
                        main_output: bool_of(r.get("mainOutput"), false),
                        follow_main_pan: bool_of(r.get("followMainPan"), false),
                        pan: f32_of(r.get("pan"), 0.0).clamp(-1.0, 1.0),
                        master_destination: str_of(r.get("masterDestination")),
                    })
                    .collect()
            })
            .unwrap_or_default();
        let is_monitor = |route: &RouteConfig| route.destination() == "local-monitor";
        let mut routes: Vec<RouteConfig> = vec![RouteConfig {
            id: "route-mic-master".to_string(),
            from_id: "voice-mic".to_string(),
            to_id: MASTER_IN_ID.to_string(),
            master_destination: None,
            enabled: true,
            gain_db: 0.0,
            muted: false,
            main_output: true,
            follow_main_pan: false,
            pan: 0.0,
        }];
        let fixed_send = raw_routes
            .iter()
            .find(|route| {
                route.from_id == "voice-mic"
                    && route.to_id == bus_id
                    && !route.main_output
                    && !is_monitor(route)
            })
            .cloned()
            .unwrap_or(RouteConfig {
                id: "route-fixed-bus-send".to_string(),
                from_id: "voice-mic".to_string(),
                to_id: bus_id.clone(),
                master_destination: None,
                enabled: true,
                gain_db: -60.0,
                muted: false,
                main_output: false,
                follow_main_pan: false,
                pan: 0.0,
            });
        routes.push(fixed_send);
        if let Some(main) = raw_routes
            .iter()
            .find(|route| route.from_id == additional_id && route.main_output)
        {
            let to_id = if !main.enabled || main.muted {
                None
            } else if main.to_id == bus_id {
                Some(bus_id.clone())
            } else if main.to_id == MASTER_IN_ID
                && main.master_destination.as_deref() != Some("local-monitor")
            {
                Some(MASTER_IN_ID.to_string())
            } else {
                None
            };
            if let Some(to_id) = to_id {
                routes.push(RouteConfig {
                    id: format!("route-{additional_id}-main"),
                    from_id: additional_id.clone(),
                    to_id,
                    master_destination: None,
                    enabled: true,
                    gain_db: 0.0,
                    muted: false,
                    main_output: true,
                    follow_main_pan: true,
                    pan: 0.0,
                });
            }
        }
        routes.push(RouteConfig {
            id: format!("route-{bus_id}-master"),
            from_id: bus_id.clone(),
            to_id: MASTER_IN_ID.to_string(),
            master_destination: None,
            enabled: true,
            gain_db: 0.0,
            muted: false,
            main_output: true,
            follow_main_pan: false,
            pan: 0.0,
        });
        for from_id in ["voice-mic", additional_id.as_str(), bus_id.as_str()] {
            if let Some(monitor) = raw_routes.iter().find(|route| {
                route.from_id == from_id && is_monitor(route) && !route.main_output
            }) {
                if monitor.enabled && !monitor.muted {
                    routes.push(RouteConfig {
                        id: if monitor.id.is_empty() {
                            format!("route-{from_id}-monitor")
                        } else {
                            monitor.id.clone()
                        },
                        from_id: from_id.to_string(),
                        to_id: MASTER_IN_ID.to_string(),
                        master_destination: Some("local-monitor".to_string()),
                        enabled: true,
                        gain_db: 0.0,
                        muted: false,
                        main_output: false,
                        follow_main_pan: false,
                        pan: 0.0,
                    });
                }
            }
        }
        config.routes = routes;
        config.own_process_id = profile.get("ownProcessId").and_then(Value::as_u64).and_then(|v| u32::try_from(v).ok());
        config.revision = profile.get("revision").and_then(Value::as_u64).unwrap_or(0);
        config.configure_sequence = profile
            .get("configureSequence")
            .and_then(Value::as_u64)
            .unwrap_or(0);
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
            // Mixer inputs carry their own strip in `strips`
            // (found above); no strip entry means the default
            // strip, whose tap gain is 0 dB. No input ever
            // shares another input's strip.
            _ => None,
        }
    }

    /// True only for the canonical minimal-configuration
    /// routes: fixed main -> Master, fixed send -> Bus,
    /// additional main -> Master/Bus, Bus -> Master, and
    /// Monitor switches from the three displayed nodes.
    /// Everything else is hidden legacy routing and must
    /// never sound, however it reaches the engine.
    pub fn is_minimal_route(&self, route: &RouteConfig) -> bool {
        let additional_id = self.additional_input_id.as_deref();
        let bus_id = self.bus_id.as_deref();
        let from_allowed = route.from_id == "voice-mic"
            || Some(route.from_id.as_str()) == additional_id
            || Some(route.from_id.as_str()) == bus_id;
        if !from_allowed {
            return false;
        }
        if route.destination() == "local-monitor" {
            return !route.main_output;
        }
        match (route.from_id.as_str(), route.to_id.as_str()) {
            ("voice-mic", MASTER_IN_ID) => route.main_output,
            ("voice-mic", to) => Some(to) == bus_id && !route.main_output,
            (from, MASTER_IN_ID) => {
                route.main_output && (Some(from) == additional_id || Some(from) == bus_id)
            }
            (from, to) => {
                route.main_output && Some(from) == additional_id && Some(to) == bus_id
            }
        }
    }

    /// Worst-case gain of one built-in insert (the bound the
    /// self-capture / feedback effective-gain calculation must
    /// include; omitting it understated the loop gain by up to
    /// iLIMIT's +48 dB). EQ: output trim plus every enabled
    /// section's peak (sections cascade, so their boosts can
    /// stack) -- peaking positive gain, and the high-pass /
    /// low-pass resonance (dsp::eq_resonance_peak_db: Q 18 is
    /// +25.1 dB at the cutoff, booked as 0 before, which alone
    /// could defeat the -12 dB loop cap). Compressor: makeup (gain
    /// reduction only ever subtracts). Gate: never above
    /// unity. iLIMIT: its gain (the limiter only subtracts).
    /// External VST3 gain is plug-in-internal and cannot be
    /// bounded from the profile; it contributes 0 here, so the
    /// effective value covers every engine-known stage. The
    /// external remainder is bounded dynamically by
    /// dsp::LoopGainGuard on self-capture paths, with the
    /// allowance from self_capture_external_allowance_db.
    fn builtin_insert_gain_db(slot: &SlotConfig) -> f32 {
        if !slot.enabled || slot.bypassed {
            return 0.0;
        }
        match &slot.builtin_params {
            Some(BuiltinParams::Eq(params)) => {
                params.output_trim_db
                    + params
                        .sections
                        .iter()
                        .filter(|section| section.enabled)
                        .map(|section| {
                            if section.filter_type == 1 {
                                section.gain_db.max(0.0)
                            } else {
                                crate::dsp::eq_resonance_peak_db(section.q, section.slope)
                            }
                        })
                        .sum::<f32>()
            }
            Some(BuiltinParams::Compressor(params)) => params.makeup_db,
            Some(BuiltinParams::Gate(_)) => 0.0,
            Some(BuiltinParams::Gain(params)) => params.gain_db,
            None => 0.0,
        }
    }

    /// Total built-in insert gain on one node's chain (fixed
    /// track, additional input or Bus).
    pub fn node_insert_gain_db(&self, node_id: &str) -> f32 {
        let slots: &[SlotConfig] = if node_id == "voice-mic" {
            &self.slots
        } else {
            match self.node_slots.iter().find(|(id, _)| id == node_id) {
                Some((_, slots)) => slots,
                None => return 0.0,
            }
        };
        slots.iter().map(Self::builtin_insert_gain_db).sum()
    }

    /// Gain a signal picks up traversing a node to a route's tap
    /// point: input preamp plus built-in insert gain plus fader
    /// (every route is fixed post-fader; Pre/Post switching was
    /// removed). No output preamp exists.
    fn node_tap_gain_db(&self, route: &RouteConfig) -> f32 {
        let Some(strip) = self.node_strip(&route.from_id) else { return 0.0 };
        let percent_db = |percent: f32| {
            if percent > 0.0 { 20.0 * (percent / 100.0).log10() } else { -60.0 }
        };
        percent_db(strip.preamp_percent)
            + self.node_insert_gain_db(&route.from_id)
            + strip.gain_db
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
                if !route.enabled || route.muted || route.from_id != node || !self.is_minimal_route(route) {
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

    /// True when this mixer input captures a render endpoint and
    /// reaches Master, closing the self-capture cycle (see
    /// render_loopback_self_capture). Local Monitor playback is
    /// Master OUT itself, so a Monitor switch route alone feeds
    /// nothing back; only a Master route closes the loop. Per
    /// source: a render-loopback input routed nowhere near
    /// Master does not cap the other inputs.
    fn render_loopback_source_self_captures(&self, source_id: &str) -> bool {
        self.reaches_destination(source_id, &["master"])
    }

    /// Local Monitor playback switch: any enabled, unmuted
    /// legacy Monitor route turns local listening to Master OUT
    /// itself on. The route's gain/pan carry no signal (there
    /// is no cue mix); muted/disabled routes keep it off. Old
    /// profiles therefore keep their monitor intent without a
    /// cue-only source ever reaching Master or a transmitter.
    pub fn monitor_playback_enabled(&self) -> bool {
        self.routes
            .iter()
            .any(|route| route.enabled && !route.muted && route.destination() == "local-monitor")
    }

    /// Render-loopback self-capture cycle: an output device taken
    /// as a mixer input via WASAPI render loopback also captures
    /// Fluxer's own playback (the other party's voice, monitor),
    /// unlike process loopback which excludes the own tree. If
    /// that input reaches Master, the remote voice is sent back
    /// into itself (local Monitor playback is Master OUT). The assignment is kept (output-as-input
    /// exception); that source's outgoing gains are capped by
    /// effective_route_gains and the UI/engine warn.
    pub fn render_loopback_self_capture(&self) -> bool {
        self.mixer_inputs.iter().any(|input| {
            input.is_render_loopback()
                && self.render_loopback_source_self_captures(&input.source_id)
        })
    }

    /// True when this node's displayed chain contains an enabled,
    /// non-bypassed external VST3 slot. Its internal gain is not
    /// in the profile, so the static feedback cap cannot bound
    /// it; the dynamic LoopGainGuard must (see dsp.rs).
    pub fn node_has_enabled_external(&self, node_id: &str) -> bool {
        let slots: &[SlotConfig] = if node_id == "voice-mic" {
            &self.slots
        } else {
            match self.node_slots.iter().find(|(id, _)| id == node_id) {
                Some((_, slots)) => slots,
                None => return false,
            }
        };
        slots
            .iter()
            .any(|slot| slot.enabled && !slot.bypassed && slot.builtin_kind.is_none())
    }

    /// Headroom (dB, >= 0) the static self-capture loop total
    /// leaves below FEEDBACK_LOOP_GAIN_CAP_DB for this render-
    /// loopback source, after effective_route_gains applied its
    /// correction. This is the total external plug-in gain the
    /// loop may still pick up; the caller splits it across the
    /// external-bearing chains on the path (additional, and Bus
    /// when routed through it) and hands each share to a
    /// LoopGainGuard. None when the source does not self-capture.
    pub fn self_capture_external_allowance_db(&self, source_id: &str) -> Option<f32> {
        let input = self.mixer_inputs.iter().find(|input| input.source_id == source_id)?;
        if !input.is_render_loopback() || !self.render_loopback_source_self_captures(source_id) {
            return None;
        }
        let gains = self.effective_route_gains();
        let render_inputs = self.render_loopback_input_count().max(1) as f32;
        let outgoing = self
            .routes
            .iter()
            .filter(|route| route.enabled && !route.muted && route.from_id == source_id)
            .count()
            .max(1) as f32;
        let coherent_db = 20.0 * (render_inputs * outgoing).log10();
        let mut worst_total = f32::NEG_INFINITY;
        for (index, route) in self.routes.iter().enumerate() {
            if route.from_id != source_id {
                continue;
            }
            let Some(gain) = gains[index] else { continue };
            let downstream = self.worst_downstream_gain_db(&route.to_id, &gains);
            if !downstream.is_finite() {
                continue;
            }
            worst_total = worst_total
                .max(self.node_tap_gain_db(route) + gain + downstream + coherent_db);
        }
        if !worst_total.is_finite() {
            return None;
        }
        Some((FEEDBACK_LOOP_GAIN_CAP_DB - worst_total).clamp(0.0, 48.0))
    }

    /// Per-chain LoopGainGuard allowances for the self-capture
    /// path: (additional chain, Bus chain as (loop allowance,
    /// other-contribution allowance)), each None when that
    /// chain needs no guard (no enabled external slot, or not on
    /// the loop path). The external headroom is split evenly
    /// across the external-bearing chains on the path, and each
    /// chain's allowance adds its built-in worst-case gain back:
    /// the guard measures the whole chain (built-in + external),
    /// and the static cap already spent the built-in bound, so
    /// capping the chain at headroom-share + built-in bound
    /// bounds the external remainder without negating a
    /// legitimate built-in boost the route correction paid for.
    pub fn self_capture_guard_allowances(&self) -> (Option<f32>, Option<(f32, f32)>) {
        let Some(additional_id) = self.additional_input_id.as_deref() else {
            return (None, None);
        };
        let Some(headroom) = self.self_capture_external_allowance_db(additional_id) else {
            return (None, None);
        };
        let additional_external = self.node_has_enabled_external(additional_id);
        let bus_id = self.bus_id.as_deref();
        let routed_via_bus = bus_id.is_some_and(|bus| {
            self.routes.iter().any(|route| {
                route.enabled
                    && !route.muted
                    && route.from_id == additional_id
                    && route.to_id == bus
            })
        });
        let bus_external =
            routed_via_bus && bus_id.is_some_and(|bus| self.node_has_enabled_external(bus));
        let chains = usize::from(additional_external) + usize::from(bus_external);
        if chains == 0 {
            return (None, None);
        }
        let share = headroom / chains as f32;
        (
            additional_external
                .then(|| share + self.node_insert_gain_db(additional_id)),
            // Bus: the loop contribution may use share +
            // built-in bound; the non-loop (fixed send)
            // contribution only the built-in bound, so a loud
            // fixed send cannot lend its envelope to external
            // boost of the loop component (see dsp.rs).
            bus_external.then(|| {
                let builtin = self.node_insert_gain_db(bus_id.unwrap_or_default());
                (share + builtin, builtin)
            }),
        )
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

    /// Worst (largest) gain from `start` to any send destination
    /// through subsequent routes, including each traversed node's
    /// tap gain. Used so the render-loopback
    /// self-capture cap covers downstream buses/master, not just
    /// the first leg. Conservative bound when search is too large.
    fn worst_downstream_gain_db(&self, start: &str, gains: &[Option<f32>]) -> f32 {
        const DESTINATIONS: [&str; 6] =
            ["master", "local-monitor", MASTER_IN_ID, "fluxer-voice", "fluxer-live", "discord-bot"];
        // Master is meter-only: no master gain stage exists.
        // A Monitor switch route carries no signal, so it
        // contributes no downstream gain at all.
        let terminal_db = |route: &RouteConfig| {
            if route.destination() == "local-monitor" {
                f32::NEG_INFINITY
            } else {
                0.0
            }
        };
        if DESTINATIONS.contains(&start) {
            return if start == "local-monitor" {
                f32::NEG_INFINITY
            } else {
                0.0
            };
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
                return bound;
            }
            for (index, route) in self.routes.iter().enumerate() {
                if route.from_id != node {
                    continue;
                }
                let Some(gain) = gains[index] else { continue };
                let next_acc = acc + gain + self.node_tap_gain_db(route);
                if DESTINATIONS.contains(&route.to_id.as_str()) {
                    best = best.max(next_acc + terminal_db(route));
                } else if !visited.contains(&route.to_id.as_str()) {
                    let mut next_visited = visited.clone();
                    next_visited.push(route.to_id.as_str());
                    stack.push((route.to_id.as_str(), next_acc, next_visited));
                }
            }
        }
        best
    }

    /// How many mixer inputs capture a render endpoint
    /// (coherent copies of the same playback sum in the graph).
    fn render_loopback_input_count(&self) -> usize {
        self.mixer_inputs
            .iter()
            .filter(|input| input.is_render_loopback())
            .count()
    }

    /// True when `from` reaches any canonical destination in
    /// `destinations` ("master" / "local-monitor") through
    /// enabled, unmuted routes (bus hops included). "discord-bot"
    /// is reached by Master routes because Master OUT feeds
    /// Discord. Empty route table reaches nothing: no canonical
    /// paths are synthesized.
    pub fn reaches_destination(&self, from: &str, destinations: &[&str]) -> bool {
        let wanted = |destination: &str| {
            destinations.contains(&destination)
                || (destinations.contains(&"discord-bot") && destination == "master")
        };
        let mut visited: Vec<&str> = vec![from];
        let mut stack: Vec<&str> = vec![from];
        while let Some(node) = stack.pop() {
            for route in self
                .routes
                .iter()
                .filter(|r| r.enabled && !r.muted && r.from_id == node)
            {
                let destination = route.destination();
                if matches!(destination, "master" | "local-monitor") {
                    if wanted(destination) {
                        return true;
                    }
                } else if !visited.contains(&destination) {
                    visited.push(destination);
                    stack.push(destination);
                }
            }
        }
        false
    }

    /// True when voice-mic audibly reaches Master.
    /// Latency compensation aligns other inputs to the voice
    /// chain only then; with voice unrouted/muted/inactive the
    /// other inputs must not be delayed for a silent chain.
    pub fn voice_reaches_master(&self) -> bool {
        if self.voice_strip.inactive || self.voice_strip.muted {
            return false;
        }
        let gains = self.effective_route_gains();
        // Walk from voice-mic over audible routes; a route whose
        // destination label is Voice/Live enters the master.
        let mut visited: Vec<&str> = vec!["voice-mic"];
        let mut stack: Vec<&str> = vec!["voice-mic"];
        while let Some(node) = stack.pop() {
            for (index, route) in self.routes.iter().enumerate() {
                if route.from_id != node {
                    continue;
                }
                if gains.get(index).copied().flatten().is_none_or(|gain| gain <= -60.0) {
                    continue;
                }
                match route.destination() {
                    "master" => return true,
                    "local-monitor" => {}
                    bus => {
                        let strip = self.node_strip(bus);
                        if strip.is_some_and(|strip| strip.inactive || strip.muted) {
                            continue;
                        }
                        if !visited.contains(&bus) {
                            visited.push(bus);
                            stack.push(bus);
                        }
                    }
                }
            }
        }
        false
    }

    /// Input-side latency compensation in frames, applied to
    /// the additional input: delay it by the fixed chain's
    /// declared latency minus its own chain latency (never
    /// negative, so its own plug-ins are not double-delayed)
    /// plus the user offset. Only while the fixed track
    /// actually reaches Master.
    pub fn compensation_frames(
        &self,
        fixed_latency_samples: u32,
        additional_latency_samples: u32,
    ) -> usize {
        if !self.voice_reaches_master() {
            return 0;
        }
        // Declared plug-in latency is an untrusted u32: cap at
        // what the delay line can apply, so the latency report
        // never claims compensation that is not happening.
        (fixed_latency_samples.saturating_sub(additional_latency_samples) as usize
            + (self.settings.latency_compensation_ms.max(0.0) * 48.0) as usize)
            .min(MAX_COMPENSATION_FRAMES)
    }

    /// Routing-aware capture need: a source is captured when the
    /// monitor UI is visible or when it reaches Master while a
    /// send is live. A Monitor switch route alone wakes nothing:
    /// local playback is Master OUT, which it does not feed.
    /// Track-off always releases capture.
    pub fn voice_capture_needed(&self, activity: &Activity) -> bool {
        !self.voice_strip.inactive
            && (activity.studio_ui_visible
                || activity.mic_test_monitor
                || activity.in_call
                // Sharing without a call publishes Master OUT,
                // so a Master-routed mic wakes for it too.
                || (activity.live_sharing
                    && self.reaches_destination(
                        "voice-mic",
                        &["master"],
                    ))
                || (activity.discord_sending
                    && self.reaches_destination(
                        "voice-mic",
                        &["master"],
                    )))
    }

    /// Capture need for one mixer input: its own strip
    /// inactive (track-off) always releases it, the monitor UI /
    /// mic test wakes every input, otherwise it captures only
    /// while a send it reaches is live. Screen-share direct
    /// suppresses only the input capturing the same output
    /// identity; other inputs keep capturing and sounding.
    pub fn mixer_input_capture_needed(&self, activity: &Activity, source_id: &str) -> bool {
        // Only the displayed additional input can ever capture;
        // hidden legacy inputs wake for nothing, UI included.
        if self.additional_input_id.as_deref() != Some(source_id) {
            return false;
        }
        if self.node_strip(source_id).is_some_and(|strip| strip.inactive) {
            return false;
        }
        // Unassigned additional input captures nothing: a
        // selection with no device and no target app is not
        // the default endpoint (render loopback with
        // device_id=None would open the default output).
        let assigned = self.mixer_inputs.iter().any(|input| {
            input.source_id == source_id
                && (input.device_id.as_deref().is_some_and(|id| !id.is_empty())
                    || input.target_process_id.is_some())
        });
        if !assigned {
            return false;
        }
        if activity.studio_ui_visible || activity.mic_test_monitor {
            return true;
        }
        // Screen-share suppression does NOT stop this capture:
        // the graph excludes the same-output route from
        // Bus/Master, and keeping capture alive is what makes
        // the suppression report carry a measured would-be peak
        // (signal proof) instead of a permanent structural-only
        // -120 dB whenever the mixer UI is hidden. The audio-
        // share suppression path already captured this way; the
        // asymmetry made screen-share proof impossible off-screen.
        (activity.in_call || activity.live_sharing || activity.discord_sending)
            && self.reaches_destination(
                source_id,
                &["master"],
            )
    }

    /// Mixer source ids capturing the same output as the live
    /// screen-share direct audio (identity carried by activity).
    /// Unknown identity suppresses nothing: guessing would mute
    /// unrelated inputs and stop their capture.
    pub fn screen_share_suppressed_source_ids(&self, activity: &Activity) -> Vec<String> {
        if !activity.screen_share_audio_direct {
            return Vec::new();
        }
        let Some(identity) = &activity.screen_share_output else {
            return Vec::new();
        };
        self.mixer_inputs
            .iter()
            .filter(|input| Self::same_output(identity, input))
            .map(|input| input.source_id.clone())
            .collect()
    }

    /// Mixer inputs to capture for this activity, profile order.
    pub fn needed_mixer_inputs(&self, activity: &Activity) -> Vec<&CaptureInputConfig> {
        self.mixer_inputs
            .iter()
            .filter(|input| self.mixer_input_capture_needed(activity, &input.source_id))
            .collect()
    }

    /// Whether the additional input's silence is an abnormal
    /// state worth a ! badge, as opposed to the normal idle
    /// state. The badge must not show in the normal state:
    /// opening the mixer with nothing selected, output OFF,
    /// muted, or simply nothing playing yet is not a fault.
    /// - `no_capture`: the user selected an input (device or
    ///   app), it is routed to Master (directly or via Bus) and
    ///   not muted/inactive, but capture never established.
    ///   That is a fault whenever capture is being attempted
    ///   (settings preview included: the user just picked it).
    /// - `silent`: capture established but silent. Only while
    ///   a send is live (call / share / Discord) or the mic
    ///   test runs is silence unexpected (the ASIO blind-spot
    ///   warning); idle preview silence is the strip's 無音
    ///   state line, not a warning.
    pub fn additional_silence_warning(&self, activity: &Activity) -> (bool, bool) {
        let Some(additional_id) = self.additional_input_id.as_deref() else {
            return (false, false);
        };
        let Some(input) = self
            .mixer_inputs
            .iter()
            .find(|input| input.source_id == additional_id)
        else {
            return (false, false);
        };
        let selected = input.device_id.as_deref().is_some_and(|id| !id.is_empty())
            || input.target_process_id.is_some();
        if !selected {
            return (false, false);
        }
        let strip = self.node_strip(additional_id).unwrap_or_default();
        if strip.inactive || strip.muted {
            return (false, false);
        }
        if !self.reaches_destination(additional_id, &["master"]) {
            return (false, false);
        }
        if self
            .screen_share_suppressed_source_ids(activity)
            .iter()
            .any(|id| id == additional_id)
        {
            return (false, false);
        }
        let send_live = activity.in_call
            || activity.live_sharing
            || activity.discord_sending
            || activity.mic_test_monitor;
        (true, send_live)
    }

    pub fn any_mixer_input_capture_needed(&self, activity: &Activity) -> bool {
        self.mixer_inputs
            .iter()
            .any(|input| self.mixer_input_capture_needed(activity, &input.source_id))
    }

    /// Audio-share capture need: the designated output is
    /// captured directly (its own capture, never a mixer strip)
    /// while a send is live. Screen-share audio direct wins:
    /// only one direct ScreenShareAudio track sounds at a time.
    /// No designated output = no capture, nothing published.
    /// This is the CAPTURE-NEED definition (intent &&
    /// !screen-direct, reported as
    /// audioShareEngineCaptureNeeded and equal to main's
    /// wanted definition); the engine INTENT definition
    /// (audio_share_wanted in main.rs, reported as
    /// audioShareEngineWantedIntent) does not exclude
    /// screen-direct, so a suppressed share still reads
    /// wanted-intent=true with capture-needed=false.
    pub fn audio_share_capture_needed(&self, activity: &Activity) -> bool {
        self.settings.audio_share_enabled
            && self.settings.audio_share_output.is_some()
            && !activity.screen_share_audio_direct
            && (activity.in_call || activity.live_sharing || activity.discord_sending)
    }

    /// True when two selections capture the same output: same
    /// endpoint, or same app (pid, or exe name across restarts).
    fn same_output(a: &CaptureInputConfig, b: &CaptureInputConfig) -> bool {
        let (cat_a, cat_b) = (a.capture_category(), b.capture_category());
        // Screen-share system audio with unknown identity may
        // contain any render/process output: suppress those
        // mixer inputs (assignment kept) instead of doubling.
        if cat_a == "unknown-system" || cat_b == "unknown-system" {
            let other = if cat_a == "unknown-system" { cat_b } else { cat_a };
            return matches!(other, "render" | "process" | "unknown-system");
        }
        if cat_a != cat_b {
            return false;
        }
        if cat_a == "process" {
            // Both PIDs known: PID-only (the exe name rides
            // along for PID-reuse validation and must not
            // suppress another instance of the same app).
            if a.target_process_id.is_some() && b.target_process_id.is_some() {
                return a.target_process_id == b.target_process_id;
            }
            return a.target_process_name.is_some()
                    && a.target_process_name
                        .as_deref()
                        .map(str::to_lowercase)
                        == b.target_process_name
                            .as_deref()
                            .map(str::to_lowercase);
        }
        // Default render endpoint (no device id) may be the
        // specific endpoint on the other side: treat as same
        // output for suppression rather than doubling.
        if cat_a == "render" && (a.device_id.is_none() || b.device_id.is_none()) {
            return true;
        }
        if a.device_id.is_none() || a.device_id != b.device_id {
            return false;
        }
        // Same endpoint, different IF loopback pair = different
        // output. A selection without a pair (older designated
        // output) matches on the endpoint alone, as before.
        match (a.channel_pair_start, b.channel_pair_start) {
            (Some(left), Some(right)) => left == right,
            _ => true,
        }
    }

    /// Direct audio-share self-capture risk: the designated
    /// output may contain Fluxer's own playback (render-endpoint
    /// loopback, or an unknown system-audio identity). Such a
    /// designation is refused for direct share with an explicit
    /// reason unless separation is proven (render endpoint
    /// proven not to be the default render endpoint; see
    /// audio_share_capture_kind in main.rs). Attenuating the
    /// whole share by a fixed cap and resending own playback
    /// quieter is not an accepted substitute. Process loopback
    /// excludes the own tree and is shareable; capture endpoints
    /// (IF/TotalMix loopback input pairs) hear only what the
    /// interface routes in and are shareable.
    /// Identity key of the designated audio-share output for
    /// proof generation checks (a verdict computed for a
    /// superseded designation is discarded).
    pub fn audio_share_output_key(&self) -> String {
        match &self.settings.audio_share_output {
            None => "none".to_string(),
            Some(output) => format!(
                "{}|{}|{}|{}",
                output.capture_category(),
                output.device_id.as_deref().unwrap_or(""),
                output.target_process_id.unwrap_or(0),
                output.channel_pair_start.unwrap_or(0),
            ),
        }
    }

    pub fn audio_share_self_captures(&self) -> bool {
        self.settings.audio_share_output.as_ref().is_some_and(|output| {
            output.is_render_loopback() || output.capture_category() == "unknown-system"
        })
    }

    /// Mixer source ids capturing the designated audio-share
    /// output. While audio share sounds direct, exactly these
    /// sends stay out of buses/master so the same output is
    /// never heard twice; other mixer inputs keep sounding
    /// through the master. Assignments are preserved.
    pub fn audio_share_suppressed_source_ids(&self) -> Vec<String> {
        let Some(designated) = &self.settings.audio_share_output else {
            return Vec::new();
        };
        self.mixer_inputs
            .iter()
            .filter(|input| Self::same_output(designated, input))
            .map(|input| input.source_id.clone())
            .collect()
    }

    /// True when a direct-share identity is too incomplete to
    /// prove the additional input is a different output: an
    /// unknown-system identity may contain any render/process
    /// output (and a capture-endpoint loopback pair may carry
    /// it), a process identity with neither PID nor exe name
    /// matches nothing, and a capture identity with no device
    /// id matches nothing. Suppression of a same-output input
    /// cannot be proven from such an identity, so the report
    /// must say unproven (doubling possible) instead of silent.
    pub fn direct_identity_incomplete(identity: &CaptureInputConfig) -> bool {
        match identity.capture_category() {
            "unknown-system" => true,
            "process" => {
                identity.target_process_id.is_none()
                    && identity
                        .target_process_name
                        .as_deref()
                        .is_none_or(|name| name.is_empty())
            }
            "capture" => identity
                .device_id
                .as_deref()
                .is_none_or(|id| id.is_empty()),
            // Render with no device id is the default endpoint;
            // same_output already treats it as matching a
            // specific render input, so suppression is provable.
            _ => false,
        }
    }

    /// True when the additional input is NOT suppressed for
    /// this direct identity yet cannot be proven to carry a
    /// different signal: cross-category pairs can overlap in
    /// fact (a process output is contained in the render mix;
    /// an IF/TotalMix capture pair may carry any render or
    /// process output the user routes into it, and a render /
    /// process input may carry what a designated capture pair
    /// hears). Only same-category identities with complete,
    /// different identity prove separation; same_output pairs
    /// are suppressed, not unproven. The report must name this
    /// unproven instead of claiming none/structural.
    pub fn direct_overlap_unproven(&self, identity: &CaptureInputConfig) -> bool {
        let Some(additional_id) = self.additional_input_id.as_deref() else {
            return false;
        };
        let Some(additional) = self
            .mixer_inputs
            .iter()
            .find(|input| input.source_id == additional_id)
        else {
            return false;
        };
        if Self::same_output(identity, additional) {
            return false;
        }
        if Self::direct_identity_incomplete(identity)
            || Self::direct_identity_incomplete(additional)
        {
            return true;
        }
        identity.capture_category() != additional.capture_category()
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
                if !route.enabled || route.muted || !self.is_minimal_route(route) {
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
        // Render-loopback self-capture cap, per render-loopback
        // source: the loop runs destination playback -> render
        // loopback -> that input's strip -> ... -> destination,
        // so downstream bus taps and route gains count too, as
        // do coherent render-loopback inputs
        // summing the same playback and parallel outgoing sends
        // from the same source. Other inputs are not capped.
        let render_inputs = self.render_loopback_input_count().max(1) as f32;
        for input in self.mixer_inputs.iter().filter(|input| input.is_render_loopback()) {
            if !self.render_loopback_source_self_captures(&input.source_id) {
                continue;
            }
            let outgoing = self
                .routes
                .iter()
                .filter(|route| {
                    route.enabled && !route.muted && route.from_id == input.source_id
                })
                .count()
                .max(1) as f32;
            let coherent_db = 20.0 * (render_inputs * outgoing).log10();
            for index in 0..self.routes.len() {
                let route = &self.routes[index];
                if route.from_id != input.source_id || gains[index].is_none() {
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

    /// Route gain if an enabled, unmuted route exists; None = not
    /// routed. An empty route table is silence, never a default.
    pub fn route_gain(&self, from: &str, to: &str) -> Option<f32> {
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
                    // Split on the FIRST '|': a Linux module file
                    // name may itself contain one. The class half
                    // goes through the slot's own normalization
                    // (braces/hyphens/case), never verbatim.
                    match entry.split_once('|') {
                        Some((entry_class, entry_module)) => {
                            normalize_class_id(entry_class) == *class_id
                                && entry_module == module
                        }
                        None => normalize_class_id(&entry) == *class_id,
                    }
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
    /// Other names the same process is known by (Linux: comm,
    /// exe basename, argv[0] basename). The saved target name
    /// comes from the enumeration display name, which on Linux
    /// is the PipeWire/Pulse application name and may differ
    /// from every /proc name; matching any alias still proves
    /// the PID was not reused by an unrelated process.
    pub aliases: Vec<String>,
    /// Creation/start time of this exact process in the
    /// platform's opaque units (Windows FILETIME creation
    /// time; Linux /proc starttime ticks), when the table
    /// carries it. Linux reads it from the same /proc stat as
    /// comm, so name + start time describe one process;
    /// Windows Toolhelp carries no creation time, so the
    /// target row is filled by a target-only probe when the
    /// table is fetched for capture resolution (see
    /// main::process_table_for). Propagated into
    /// CaptureKind::ProcessLoopback so the capture thread's
    /// identity snapshot can refuse even a same-named pid
    /// reuser that appeared after validation. Never compared
    /// across platforms.
    pub creation_time: Option<u64>,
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
    validate_process_loopback_target_coded(target_pid, expected_name, own_pid, processes)
        .map_err(|(_, message)| message)
}

/// Same validation with the refusal kind named (counting
/// only; the message stays the user-facing text).
pub fn validate_process_loopback_target_coded(
    target_pid: u32,
    expected_name: Option<&str>,
    own_pid: Option<u32>,
    processes: &[ProcessInfo],
) -> Result<(), (&'static str, String)> {
    let Some(own_pid) = own_pid.filter(|pid| *pid != 0) else {
        return Err(("target-identity-unverified", "アプリ出力の自プロセス除外を確認できないため取得しません。Fluxerを再起動してアプリを選び直してください。"
                .to_string(),));
    };
    if target_pid == 0 || target_pid == own_pid {
        return Err(("target-own-tree", "アプリ出力の対象がFluxer自身のため取得しません（エコー防止）。別のアプリを選んでください。"
                .to_string(),));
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
        return Err(("target-own-tree", "アプリ出力の対象がFluxerの子プロセスのため取得しません（相手の声のエコー防止）。別のアプリを選んでください。"
                .to_string(),));
    }
    if has_ancestor(own_pid, target_pid) {
        return Err(("target-own-tree", "アプリ出力の対象がFluxerの親プロセスのため取得しません（対象のツリーにFluxerが含まれ、相手の声を拾います）。別のアプリを選んでください。"
                .to_string(),));
    }
    let Some(target) = processes.iter().find(|proc| proc.pid == target_pid) else {
        return Err(("target-exited", "選択したアプリが見つかりません（終了したかPIDが変わりました）。アプリ出力を選び直してください。"
                .to_string(),));
    };
    let expected = expected_name.map(str::trim).filter(|name| !name.is_empty());
    let Some(expected) = expected else {
        return Err(("target-name-missing", "選択したアプリの名前が保存されていないため、PID再利用を確認できません。アプリ出力を選び直してください。"
                .to_string(),));
    };
    if !target.name.eq_ignore_ascii_case(expected)
        && !target
            .aliases
            .iter()
            .any(|alias| alias.eq_ignore_ascii_case(expected))
    {
        return Err(("target-name-mismatch", format!(
            "選択したアプリのPIDが別のプロセス（{}）に再利用されているため取得しません。アプリ出力を選び直してください。",
            target.name
        )));
    }
    Ok(())
}

/// Standard playback route reported by the renderer (the
/// single standard-output setting owner): own playback lands
/// on the OS default render endpoint only on the default
/// route. An explicit device cannot be matched to a WASAPI
/// endpoint id (different id namespaces), and an unreported
/// route proves nothing: both block output-device audio
/// share in the engine proof owner (main.rs).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum PlaybackRoute {
    Default,
    Explicit,
    #[default]
    Unknown,
}

impl PlaybackRoute {
    pub fn as_str(&self) -> &'static str {
        match self {
            PlaybackRoute::Default => "default",
            PlaybackRoute::Explicit => "explicit",
            PlaybackRoute::Unknown => "unknown",
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Activity {
    pub in_call: bool,
    pub live_sharing: bool,
    /// Screen-share audio specifically; wins over audio-share
    /// direct output (only one direct share track sounds).
    pub screen_share_audio_direct: bool,
    /// Identity of the output the screen-share direct audio is
    /// capturing (same selection shape as a mixer input), when
    /// the renderer knows it. Only a mixer input capturing this
    /// exact output is suppressed; absent = suppress nothing.
    pub screen_share_output: Option<CaptureInputConfig>,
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
    /// voice-mic before the master while set; other Master-routed
    /// strips still sound. Local Monitor playback and the mic
    /// test listen to Master OUT itself, so they hear the same
    /// gated voice as every transmitter.
    pub voice_send_muted: bool,
    /// Push-to-talk closed. Applied after the master stage in
    /// main.rs: the whole Master OUT (Fluxer track, Discord,
    /// local Monitor playback, mic test) is silent while a send
    /// is live; direct share/screen audio bypasses it. With no
    /// live send the gate stays open, so a mic test or Monitor
    /// listening alone is audible without holding PTT.
    pub push_to_talk_gated: bool,
    /// Explicit Master OUT no-send (input sync unresolved
    /// incl. explicit-selection guards, or fixed-input
    /// capture failure), reported screen-independently.
    /// Gates only the Master OUT portion of every send
    /// (Fluxer track, Discord tap); the designated-output
    /// direct audio share is summed after the gate and is
    /// not gated. Snaps shut (no ramp leak from the old
    /// device); resolution/recovery reopens it.
    pub master_send_blocked: bool,
    /// Standard playback route (see PlaybackRoute). Part of
    /// the audio-share separation proof, re-evaluated by the
    /// engine on every change; absent = unknown = unproven.
    pub playback_route: PlaybackRoute,
    /// Proof episode main has accepted as Proven (.94
    /// Discord fallback): the bus-252 share mix is emitted
    /// only while this matches the engine episode; otherwise
    /// Discord receives Master-only bus 253 and only the
    /// share component stops. Absent/null = none accepted.
    pub main_share_proof_episode: Option<u64>,
}

impl Activity {
    pub fn from_value(value: &Value) -> Self {
        Self {
            in_call: bool_of(value.get("inCall"), false),
            live_sharing: bool_of(value.get("liveSharing"), false),
            screen_share_audio_direct: bool_of(value.get("screenShareAudioDirect"), false),
            screen_share_output: value
                .get("screenShareAudioOutput")
                .and_then(parse_capture_input),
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
            master_send_blocked: bool_of(value.get("masterSendBlocked"), false),
            playback_route: match value.get("playbackRoute").and_then(|v| v.as_str()) {
                Some("default") => PlaybackRoute::Default,
                Some("explicit") => PlaybackRoute::Explicit,
                _ => PlaybackRoute::Unknown,
            },
            main_share_proof_episode: value
                .get("mainShareProofEpisode")
                .and_then(|v| v.as_u64()),
        }
    }
    pub fn any_audio(&self) -> bool {
        self.in_call || self.live_sharing || self.discord_sending || self.studio_ui_visible || self.mic_test_monitor
    }
    #[cfg(test)]
    pub fn voice_capture(&self) -> bool { self.in_call || self.studio_ui_visible || self.mic_test_monitor }
    #[cfg(test)]
    pub fn mixer_input_capture(&self) -> bool {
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
            "sources": [{"id": "input-1", "kind": "mixer-input",
                         "inputKind": "wasapi-process-loopback",
                         "inputGroup": "process-loopback", "deviceId": null,
                         "targetProcessId": 200, "targetProcessName": "DAW.exe",
                         "channelPairStart": 2}],
            "strips": [{"sourceId": "input-1", "gainDb": -6, "pan": 0.5, "muted": false, "solo": false, "preampPercent": 150, "outputPreampPercent": 25}]
        });
        let config = EngineConfig::from_profile(&profile);
        assert_eq!(config.slots.len(), 1);
        assert!(config.slot_blacklisted(&config.slots[0]));
        // The mixer input owns its strip (no shared input strip).
        let input_strip = config.node_strip("input-1").unwrap();
        assert_eq!(input_strip.gain_db, -6.0);
        assert_eq!(input_strip.preamp_percent, 150.0);
        // Missing preampPercent (older profiles) defaults to unity.
        assert_eq!(config.voice_strip.preamp_percent, 100.0);
        // Legacy outputPreampPercent/masterOutputPreampPercent in
        // the profile above are ignored (function removed).
        // No bus id has fixed meaning: an absent live-bus has no strip.
        assert!(config.node_strip("live-bus").is_none());
        assert_eq!(config.mixer_inputs.len(), 1);
        assert_eq!(config.mixer_inputs[0].source_id, "input-1");
        assert_eq!(config.mixer_inputs[0].input_group.as_deref(), Some("process-loopback"));
        assert_eq!(config.mixer_inputs[0].target_process_id, Some(200));
        assert_eq!(config.mixer_inputs[0].channel_pair_start, Some(2));
    }


    #[test]
    fn monitor_activity_and_route_gains() {
        let monitor = Activity { studio_ui_visible: true, ..Default::default() };
        assert!(monitor.any_audio() && monitor.voice_capture() && monitor.mixer_input_capture());
        // metersVisible is display-only: hidden meters keep audio,
        // and older payloads without it fall back to studioUiVisible.
        let hidden = Activity::from_value(&json!({"inCall": true, "studioUiVisible": true, "metersVisible": false}));
        assert!(!hidden.meters_visible && hidden.any_audio() && hidden.voice_capture() && hidden.mixer_input_capture());
        let legacy = Activity::from_value(&json!({"studioUiVisible": true}));
        assert!(legacy.meters_visible);
        assert!(!Activity::default().any_audio());
        // Canonical minimal routes only: the additional main
        // route gain is normalized, hidden routes have no gain.
        let profile = json!({
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-1}"}],
            "buses": [{"id":"live-bus","gainDb":0}],
            "routes": [
                {"fromId":"input-1","toId":"live-bus","enabled":true,"gainDb":-6,"mainOutput":true},
                {"fromId":"input-2","toId":"live-bus","enabled":true,"gainDb":12,"mainOutput":true},
                {"fromId":"voice-mic","toId":"fluxer-voice","enabled":true,"gainDb":3,"muted":true}
            ]});
        let config = EngineConfig::from_profile(&profile);
        assert_eq!(config.route_gain("input-1", "live-bus"), Some(0.0));
        assert_eq!(config.route_gain("input-2", "live-bus"), None);
        assert_eq!(config.route_gain("voice-mic", "fluxer-voice"), None);
        // Fixed main is canonical even when the saved route is
        // muted/legacy-labelled.
        assert_eq!(config.route_gain("voice-mic", "master-in"), Some(0.0));
        assert_eq!(EngineConfig::default().route_gain("input-1", "live-bus"), None);
    }

    #[test]
    fn hidden_feedback_routes_are_silent_assignments_kept_in_profile() {
        // Bus->Bus / self-loop legacy routing is not displayed
        // and cannot sound in the minimal configuration. The
        // assignments stay in the saved profile; the engine
        // copy simply has no such routes.
        let profile = json!({
            "buses": [{"id":"live-bus","gainDb":0},{"id":"mix-bus","gainDb":0}],
            "routes": [
                {"fromId":"live-bus","toId":"mix-bus","enabled":true,"gainDb":6},
                {"fromId":"mix-bus","toId":"live-bus","enabled":true,"gainDb":0},
                {"fromId":"live-bus","toId":"live-bus","enabled":true,"gainDb":12}
            ]});
        let config = EngineConfig::from_profile(&profile);
        assert_eq!(config.buses.len(), 1);
        assert_eq!(config.buses[0].id, "live-bus");
        assert_eq!(config.route_gain("live-bus", "mix-bus"), None);
        assert_eq!(config.route_gain("mix-bus", "live-bus"), None);
        assert!(config.routes.iter().all(|route| config.is_minimal_route(route)));
    }

    #[test]
    fn self_capture_cap_covers_all_gain_stages() {
        // Render-loopback additional input at +12 dB fader and
        // 398% (+12 dB) preamp, main output to the Bus whose
        // tap is also +24: the effective route gain is capped
        // so the whole self-capture loop stays at -12 dB.
        // Legacy output-preamp values are ignored everywhere.
        let profile = json!({
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"wasapi-loopback","inputGroup":"render-loopback","deviceId":"{spk}"}],
            "strips": [{"sourceId":"input-1","gainDb":12,"preampPercent":398,"outputPreampPercent":200}],
            "buses": [{"id":"bus-1","gainDb":12,"preampPercent":398,"outputPreampPercent":200}],
            "routes": [
                {"id":"main","fromId":"input-1","toId":"bus-1","enabled":true,"gainDb":12,"mainOutput":true}
            ]
        });
        let config = EngineConfig::from_profile(&profile);
        assert!(config.render_loopback_self_capture());
        let gain = config.route_gain("input-1", "bus-1").unwrap();
        // Additional tap +24, Bus tap +24, Bus route 0, Master 0.
        assert!(gain + 48.0 <= FEEDBACK_LOOP_GAIN_CAP_DB + 0.01, "gain={gain}");
        // Still audible at the cap, assignment kept.
        assert!(gain > -120.0);
    }

    #[test]
    fn self_capture_cap_includes_builtin_insert_gain() {
        // iLIMIT +48 dB on the render-loopback additional
        // input is part of the self-capture loop gain: the
        // effective route gain must drop by the full insert
        // gain, not just cover preamp/fader.
        let profile = |bypassed: bool| json!({
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"wasapi-loopback","inputGroup":"render-loopback","deviceId":"{spk}"}],
            "strips": [{"sourceId":"input-1","gainDb":0,"preampPercent":100,"inserts":[
                {"id":"lim","name":"iLIMIT","path":"","classId":null,"enabled":true,
                 "bypassed":bypassed,"builtinKind":"gain","builtinParams":{"gainDb":48}}
            ]}],
            "routes": [
                {"id":"main","fromId":"input-1","toId":"master-in","enabled":true,"gainDb":0,"mainOutput":true}
            ]
        });
        let config = EngineConfig::from_profile(&profile(false));
        assert_eq!(config.node_insert_gain_db("input-1"), 48.0);
        let gain = config.route_gain("input-1", "master-in").unwrap();
        assert!(gain + 48.0 <= FEEDBACK_LOOP_GAIN_CAP_DB + 0.01, "gain={gain}");
        // Manually bypassed insert contributes nothing.
        let config = EngineConfig::from_profile(&profile(true));
        assert_eq!(config.node_insert_gain_db("input-1"), 0.0);
        assert_eq!(
            config.route_gain("input-1", "master-in"),
            Some(FEEDBACK_LOOP_GAIN_CAP_DB)
        );
        // EQ trim + stacked peaking boosts and compressor
        // makeup count; gate never adds gain.
        let profile = json!({
            "strips": [{"sourceId":"input-1","inserts":[
                {"id":"eq","path":"","classId":null,"enabled":true,"bypassed":false,
                 "builtinKind":"eq","builtinParams":{
                    "outputTrimDb":3,
                    "section1Type":1,"section1Enabled":true,"section1GainDb":6,
                    "section2Type":1,"section2Enabled":true,"section2GainDb":-9,
                    "section3Type":0,"section3Enabled":true,"section3GainDb":24}},
                {"id":"comp","path":"","classId":null,"enabled":true,"bypassed":false,
                 "builtinKind":"compressor","builtinParams":{"makeupDb":10}},
                {"id":"gate","path":"","classId":null,"enabled":true,"bypassed":false,
                 "builtinKind":"gate","builtinParams":{"rangeDb":-60}}
            ]}]
        });
        let config = EngineConfig::from_profile(&profile);
        assert_eq!(config.node_insert_gain_db("input-1"), 3.0 + 6.0 + 10.0);
    }

    #[test]
    fn self_capture_external_allowance_is_static_headroom() {
        // Quiet static path (fader -24): the loop total is -24,
        // so an external plug-in may still add 12 dB before the
        // -12 dB cap. The guard allowance must say exactly that.
        let profile = |gain_db: f32, bypassed: bool| json!({
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"wasapi-loopback","inputGroup":"render-loopback","deviceId":"{spk}"}],
            "strips": [{"sourceId":"input-1","gainDb":gain_db,"preampPercent":100,"inserts":[
                {"id":"ext","name":"Boost","path":"C:/boost.vst3","classId":"AA","enabled":true,"bypassed":bypassed}
            ]}],
            "routes": [
                {"id":"main","fromId":"input-1","toId":"master-in","enabled":true,"gainDb":0,"mainOutput":true}
            ]
        });
        let config = EngineConfig::from_profile(&profile(-24.0, false));
        assert!(config.node_has_enabled_external("input-1"));
        let allowance = config.self_capture_external_allowance_db("input-1").unwrap();
        assert!((allowance - 12.0).abs() < 0.01, "allowance={allowance}");
        // Hot static path: route correction already spends the
        // whole cap, so the external allowance is 0 dB (any
        // internal boost is guarded back to unity peak gain).
        let config = EngineConfig::from_profile(&profile(12.0, false));
        let allowance = config.self_capture_external_allowance_db("input-1").unwrap();
        assert!(allowance.abs() < 0.01, "allowance={allowance}");
        // Bypassed external slot: no guard needed.
        let config = EngineConfig::from_profile(&profile(0.0, true));
        assert!(!config.node_has_enabled_external("input-1"));
        // Not self-capturing (process loopback): no allowance.
        let profile = json!({
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"process-loopback","inputGroup":"app","deviceId":"app"}],
            "strips": [{"sourceId":"input-1","gainDb":0,"preampPercent":100}],
            "routes": [
                {"id":"main","fromId":"input-1","toId":"master-in","enabled":true,"gainDb":0,"mainOutput":true}
            ]
        });
        let config = EngineConfig::from_profile(&profile);
        assert_eq!(config.self_capture_external_allowance_db("input-1"), None);
    }

    #[test]
    fn self_capture_guard_allowance_preserves_builtin_boost() {
        // iLIMIT +48 (static-counted, route corrected to pay for
        // it) plus an external slot on the same self-capture
        // chain: headroom is 0, but the chain allowance must be
        // +48 so the guard bounds only the external remainder
        // and does not negate the built-in boost.
        let profile = json!({
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"wasapi-loopback","inputGroup":"render-loopback","deviceId":"{spk}"}],
            "strips": [{"sourceId":"input-1","gainDb":0,"preampPercent":100,"inserts":[
                {"id":"lim","name":"iLIMIT","path":"","classId":null,"enabled":true,"bypassed":false,
                 "builtinKind":"gain","builtinParams":{"gainDb":48}},
                {"id":"ext","name":"Boost","path":"C:/boost.vst3","classId":"AA","enabled":true,"bypassed":false}
            ]}],
            "routes": [
                {"id":"main","fromId":"input-1","toId":"master-in","enabled":true,"gainDb":0,"mainOutput":true}
            ]
        });
        let config = EngineConfig::from_profile(&profile);
        let (additional, bus) = config.self_capture_guard_allowances();
        assert_eq!(additional, Some(48.0));
        assert_eq!(bus, None);
        // External on both additional and Bus (routed via Bus),
        // quiet static path: headroom splits across both chains.
        let profile = json!({
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"wasapi-loopback","inputGroup":"render-loopback","deviceId":"{spk}"}],
            "strips": [{"sourceId":"input-1","gainDb":-24,"preampPercent":100,"inserts":[
                {"id":"ext","name":"Boost","path":"C:/boost.vst3","classId":"AA","enabled":true,"bypassed":false}
            ]}],
            "buses": [{"id":"bus-1","gainDb":0,"preampPercent":100,"inserts":[
                {"id":"ext2","name":"Boost2","path":"C:/boost.vst3","classId":"AA","enabled":true,"bypassed":false}
            ]}],
            "routes": [
                {"id":"main","fromId":"input-1","toId":"bus-1","enabled":true,"gainDb":0,"mainOutput":true},
                {"id":"busmain","fromId":"bus-1","toId":"master-in","enabled":true,"gainDb":0,"mainOutput":true}
            ]
        });
        let config = EngineConfig::from_profile(&profile);
        let (additional, bus) = config.self_capture_guard_allowances();
        // Static total -24 (additional fader) + 0 (Bus) = -24,
        // headroom 12, split 6 + 6, no built-in gain either side.
        assert_eq!(additional, Some(6.0));
        assert_eq!(bus, Some((6.0, 0.0)));
    }

    #[test]
    fn eq_resonance_and_negative_builtin_count_in_the_loop_cap() {
        // High-Q high-pass on the render-loopback input: the
        // resonance (+25.1 dB at Q 18) is engine-known gain, so
        // the effective route gain must pay for it under the
        // -12 dB cap. Booked as 0 before, the EQ alone put the
        // loop at +13 dB.
        let profile = |q: f32| json!({
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"wasapi-loopback","inputGroup":"render-loopback","deviceId":"{spk}"}],
            "strips": [{"sourceId":"input-1","gainDb":0,"preampPercent":100,"inserts":[
                {"id":"eq","path":"","classId":null,"enabled":true,"bypassed":false,
                 "builtinKind":"eq","builtinParams":{
                    "section1Type":0,"section1Enabled":true,"section1Freq":1000,
                    "section1Q":q,"section1Slope":12,
                    "section2Enabled":false,"section3Enabled":false}}
            ]}],
            "routes": [
                {"id":"main","fromId":"input-1","toId":"master-in","enabled":true,"gainDb":0,"mainOutput":true}
            ]
        });
        let config = EngineConfig::from_profile(&profile(18.0));
        let booked = config.node_insert_gain_db("input-1");
        assert!((booked - 25.11).abs() < 0.1, "booked={booked}");
        let gain = config.route_gain("input-1", "master-in").unwrap();
        assert!(gain + booked <= FEEDBACK_LOOP_GAIN_CAP_DB + 0.01, "gain={gain}");
        // Butterworth Q books nothing and is not corrected past
        // the plain self-capture cap.
        let config = EngineConfig::from_profile(&profile(0.707));
        assert_eq!(config.node_insert_gain_db("input-1"), 0.0);
        assert_eq!(
            config.route_gain("input-1", "master-in"),
            Some(FEEDBACK_LOOP_GAIN_CAP_DB)
        );
        // Negative built-in (-24 dB iLIMIT gain) plus external:
        // the chain allowance really is -12 dB (12 dB external
        // headroom over a -24 dB booking), the case the guard's
        // old max(0.0) clamp silently widened to unity.
        let profile = json!({
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"wasapi-loopback","inputGroup":"render-loopback","deviceId":"{spk}"}],
            "strips": [{"sourceId":"input-1","gainDb":0,"preampPercent":100,"inserts":[
                {"id":"lim","path":"","classId":null,"enabled":true,"bypassed":false,
                 "builtinKind":"gain","builtinParams":{"gainDb":-24}},
                {"id":"ext","name":"Boost","path":"C:/boost.vst3","classId":"AA","enabled":true,"bypassed":false}
            ]}],
            "routes": [
                {"id":"main","fromId":"input-1","toId":"master-in","enabled":true,"gainDb":0,"mainOutput":true}
            ]
        });
        let config = EngineConfig::from_profile(&profile);
        assert_eq!(config.self_capture_guard_allowances().0, Some(-12.0));
    }

    #[test]
    fn legacy_group_less_wasapi_loopback_canonicalizes_by_name() {
        // Capture-endpoint loopback saved group-less as
        // 'wasapi-loopback' (generic track name, endpoint identity
        // in deviceName): opens as capture, no self-capture.
        let profile = json!({
            "sources": [{"id":"input-1","kind":"mixer-input","name":"In1","inputKind":"wasapi-loopback","deviceId":"{cap-1}","deviceName":"Loopback 1-2 (TotalMix)"}],
            "routes": [{"id":"main","fromId":"input-1","toId":"master-in","enabled":true,"mainOutput":true}]
        });
        let config = EngineConfig::from_profile(&profile);
        assert_eq!(config.mixer_inputs[0].input_group.as_deref(), Some("capture"));
        assert_eq!(config.mixer_inputs[0].input_kind, "hardware-loopback");
        assert!(!config.render_loopback_self_capture());
        // Render endpoint name: stays render loopback.
        let profile = json!({
            "sources": [{"id":"input-1","kind":"mixer-input","name":"In1","inputKind":"wasapi-loopback","deviceId":"{spk}","deviceName":"Speakers"}],
            "routes": [{"id":"main","fromId":"input-1","toId":"master-in","enabled":true,"mainOutput":true}]
        });
        let config = EngineConfig::from_profile(&profile);
        assert_eq!(config.mixer_inputs[0].input_group.as_deref(), Some("render-loopback"));
        assert!(config.render_loopback_self_capture());
        // Unmigrated dawShare scalars take the same path.
        let profile = json!({
            "dawShare": {"inputKind":"wasapi-loopback","deviceId":"{cap-1}","deviceName":"Stereo Mix (Realtek)"}
        });
        let config = EngineConfig::from_profile(&profile);
        assert_eq!(config.mixer_inputs[0].input_group.as_deref(), Some("capture"));
        assert!(!config.render_loopback_self_capture());
        // Endpoint identity is retained for the separation
        // proof: this capture is Stereo Mix, not an anonymous
        // IF pair, even though the mixer input itself is fine.
        assert!(config.mixer_inputs[0].is_stereo_mix_capture());
        // Designated audio-share output keeps the same identity
        // through parse (generic name + deviceName).
        let profile = json!({
            "settings": {"audioShareEnabled": true, "audioShareOutput": {"id":"{cap-1}","group":"capture","inputKind":"wasapi-loopback","name":"In1","deviceName":"Stereo Mix (Realtek)","deviceId":"{cap-1}"}}
        });
        let config = EngineConfig::from_profile(&profile);
        let designated = config.settings.audio_share_output.expect("designated");
        assert!(designated.is_stereo_mix_capture());
    }

    #[test]
    fn render_loopback_self_capture_detected_and_capped() {
        let profile = json!({
            "sources": [
                {"id":"input-1","kind":"mixer-input","inputKind":"wasapi-loopback","inputGroup":"render-loopback","deviceId":"{spk}","channelPairStart":0},
                {"id":"input-2","kind":"mixer-input","inputKind":"wasapi-loopback","inputGroup":"render-loopback","deviceId":"{render-2}","channelPairStart":0}
            ],
            "strips": [{"sourceId":"input-1","gainDb":12,"preampPercent":200}],
            "buses": [{"id":"bus-1","gainDb":0}],
            "routes": [
                {"id":"main","fromId":"input-1","toId":"bus-1","enabled":true,"gainDb":12,"mainOutput":true},
                {"id":"hidden","fromId":"input-2","toId":"master-in","enabled":true,"gainDb":12,"mainOutput":true}
            ]
        });
        let config = EngineConfig::from_profile(&profile);
        assert!(config.render_loopback_self_capture());
        // Only the displayed additional input is captured; the
        // hidden second render-loopback input neither captures
        // nor sounds, and does not add coherent cap either.
        assert_eq!(config.mixer_inputs.len(), 1);
        assert_eq!(config.route_gain("input-2", "master-in"), None);
        // Outgoing gain capped so tap (+18) + route + Bus tap
        // (0) <= -12.
        assert!(config.route_gain("input-1", "bus-1").unwrap() <= -30.0 + 0.01);
        // Process loopback excludes the own tree: no self-capture,
        // canonical main gain untouched.
        let process = json!({
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"wasapi-process-loopback","inputGroup":"process-loopback","deviceId":null,"targetProcessId":1234,"targetProcessName":"DAW.exe","channelPairStart":0}],
            "routes": [
                {"id":"main","fromId":"input-1","toId":"master-in","enabled":true,"gainDb":3,"mainOutput":true}
            ]
        });
        let config = EngineConfig::from_profile(&process);
        assert!(!config.render_loopback_self_capture());
        assert_eq!(config.route_gain("input-1", "master-in"), Some(0.0));
        // Render loopback with output OFF: kept, no cap, silent.
        let off = json!({
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"wasapi-loopback","inputGroup":"render-loopback","deviceId":"{spk}","channelPairStart":0}],
            "routes": [
                {"id":"main","fromId":"input-1","toId":"hidden-bus","enabled":true,"gainDb":3,"mainOutput":true}
            ]
        });
        let config = EngineConfig::from_profile(&off);
        assert!(!config.render_loopback_self_capture());
        assert_eq!(config.route_gain("input-1", "hidden-bus"), None);
        assert!(!config.reaches_destination("input-1", &["master"]));
    }
    #[test]
    fn same_output_normalizes_notation_default_and_unknown() {
        let input = |kind: &str, group: Option<&str>, device: Option<&str>| CaptureInputConfig {
            source_id: "input-1".into(),
            input_kind: kind.into(),
            input_group: group.map(str::to_string),
            device_id: device.map(str::to_string),
            target_process_id: None,
            target_process_name: None,
            channel_pair_start: Some(0),
            device_name: None,
        };
        // Capture-endpoint loopback (legacy kind, capture group)
        // is not render loopback and does not match it.
        let capture = input("wasapi-loopback", Some("capture"), Some("{cap-1}"));
        assert!(!capture.is_render_loopback());
        assert_eq!(capture.capture_category(), "capture");
        let render = input("wasapi-loopback", Some("render-loopback"), Some("{cap-1}"));
        assert!(!EngineConfig::same_output(&capture, &render));
        // Notation difference: kind-only vs group-only render.
        let kind_only = input("wasapi-loopback", None, Some("{spk}"));
        let group_only = input("hardware-loopback", Some("render-loopback"), Some("{spk}"));
        assert!(EngineConfig::same_output(&kind_only, &group_only));
        // Default render endpoint matches a specific one.
        let default_render = input("wasapi-loopback", Some("render-loopback"), None);
        assert!(EngineConfig::same_output(&default_render, &kind_only));
        // Unknown screen-share system audio suppresses render
        // and process inputs, not capture endpoints.
        let unknown = input("unknown-system-audio", None, None);
        assert!(EngineConfig::same_output(&unknown, &kind_only));
        assert!(!EngineConfig::same_output(&unknown, &capture));
        // Direct share self-capture only for render designated.
        let mut config = EngineConfig::default();
        config.settings.audio_share_output = Some(kind_only);
        assert!(config.audio_share_self_captures());
        config.settings.audio_share_output = Some(capture);
        assert!(!config.audio_share_self_captures());
        // Process: exe name rides with PID for validation, but
        // both-PID suppression is PID-only (other instance of
        // same app not suppressed); name-only still matches.
        let mut a = input("wasapi-process-loopback", Some("process-loopback"), None);
        a.target_process_id = Some(11); a.target_process_name = Some("DAW.exe".into());
        let mut b = a.clone(); b.target_process_id = Some(22);
        assert!(!EngineConfig::same_output(&a, &b));
        b.target_process_id = Some(11);
        assert!(EngineConfig::same_output(&a, &b));
        b.target_process_id = None;
        assert!(EngineConfig::same_output(&a, &b));
    }

    #[test]
    fn screen_suppressed_input_keeps_capturing_for_signal_proof() {
        // Same-output additional input while screen-share direct
        // audio sounds: capture stays alive (graph excludes the
        // route) so the suppression peak is measurable with the
        // mixer UI hidden, exactly like audio-share suppression.
        let config = EngineConfig::from_profile(&json!({
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"wasapi-loopback","inputGroup":"render-loopback","deviceId":"{spk}"}],
            "routes": [{"fromId":"input-1","toId":"master-in","enabled":true,"mainOutput":true}]
        }));
        let identity = CaptureInputConfig {
            source_id: String::new(),
            input_kind: "wasapi-loopback".into(),
            input_group: Some("render-loopback".into()),
            device_id: Some("{spk}".into()),
            target_process_id: None,
            target_process_name: None,
            channel_pair_start: Some(0),
            device_name: None,
        };
        let activity = Activity {
            in_call: true,
            live_sharing: true,
            screen_share_audio_direct: true,
            screen_share_output: Some(identity.clone()),
            ..Default::default()
        };
        assert_eq!(config.screen_share_suppressed_source_ids(&activity), vec!["input-1".to_string()]);
        assert!(config.mixer_input_capture_needed(&activity, "input-1"));
        // Identity completeness: unknown-system / nameless
        // process / deviceless capture cannot prove separation;
        // a specific render endpoint can.
        assert!(!EngineConfig::direct_identity_incomplete(&identity));
        let mut unknown = identity.clone();
        unknown.input_kind = "unknown-system-audio".into();
        unknown.input_group = None;
        unknown.device_id = None;
        assert!(EngineConfig::direct_identity_incomplete(&unknown));
        let mut process = identity.clone();
        process.input_kind = "wasapi-process-loopback".into();
        process.input_group = Some("process-loopback".into());
        process.device_id = None;
        assert!(EngineConfig::direct_identity_incomplete(&process));
        process.target_process_name = Some("DAW.exe".into());
        assert!(!EngineConfig::direct_identity_incomplete(&process));
        // Overlap proof: the suppressed same-output input is
        // not unproven; a different render endpoint proves
        // separation; cross-category identities (process in
        // the render mix, capture pair possibly carrying it)
        // cannot prove separation and must read unproven.
        assert!(!config.direct_overlap_unproven(&identity));
        let mut other_render = identity.clone();
        other_render.device_id = Some("{other-spk}".into());
        assert!(!config.direct_overlap_unproven(&other_render));
        assert!(config.direct_overlap_unproven(&process));
        let mut capture_pair = identity.clone();
        capture_pair.input_kind = "asio-loopback".into();
        capture_pair.input_group = Some("capture".into());
        capture_pair.device_id = Some("{if-1}".into());
        assert!(config.direct_overlap_unproven(&capture_pair));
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
    fn legacy_master_inserts_never_parse_and_node_inserts_do() {
        // Master is meter-only: saved Master inserts are
        // preserved profile data, never parsed or routed.
        // Additional/Bus inserts parse with capacity 16.
        let config = EngineConfig::from_profile(&json!({
            "masterInserts": [
                {"id":"m-eq","name":"iEQ","enabled":true,"bypassed":false,"builtinKind":"eq","builtinParams":{}}
            ],
            "strips": [
                {"sourceId":"voice-mic","inserts":[{"id":"fixed-strip","enabled":true}]},
                {"sourceId":"input-1","inserts":[
                    {"id":"i-eq","name":"iEQ","enabled":true,"bypassed":false,"builtinKind":"eq","builtinParams":{}},
                    {"id":"i-empty","empty":true},
                    {"id":"i-ext","name":"P","path":"C:/VST3/P.vst3","enabled":true,"bypassed":true}
                ]}
            ],
            "buses": [
                {"id":"bus-1","name":"Bus1","inserts":[
                    {"id":"b-ext","name":"P","path":"C:/VST3/P.vst3","enabled":true}
                ]}
            ],
            "settings": {"masterPan": -1.0, "legacyMasterPan": -1.0}
        }));
        assert_eq!(config.node_slots.len(), 2);
        assert_eq!(config.node_slots[0].0, "input-1");
        assert_eq!(config.node_slots[0].1.len(), 2);
        assert!(config.node_slots[0].1[0].builtin_kind.is_some());
        assert!(config.node_slots[0].1[1].bypassed);
        assert_eq!(config.node_slots[1].0, "bus-1");
        assert!(EngineConfig::from_profile(&json!({})).node_slots.is_empty());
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
                 "builtinParams": {"ceilingDb": -2, "thresholdDb": -6, "releaseMs": 250, "upwardMaxBoostDb": 12}},
                {"id": "b4", "classId": null, "name": "内蔵ゲート", "path": "",
                 "enabled": true, "bypassed": false,
                 "builtinKind": "gate",
                 "builtinParams": {"thresholdDb": -40, "rangeDb": -30}},
                {"id": "b5", "classId": null, "name": "内蔵ゲイン", "path": "",
                 "enabled": true, "bypassed": false,
                 "builtinKind": "gain",
                 "builtinParams": {"gainDb": 999, "limiterEnabled": true, "limiterTruePeak": true, "limiterCeilingDb": -2, "limiterReleaseMs": 250}},
                {"id": "v1", "classId": "ABC", "name": "Plug", "path": "C:/x.vst3",
                 "enabled": true, "bypassed": false, "builtinKind": null, "builtinParams": null}
            ]},
            // Legacy bare-path entry matching the built-ins' empty path.
            "vst3Blacklist": [""]
        });
        let config = EngineConfig::from_profile(&profile);
        assert_eq!(config.slots.len(), 6);
        // Unified display names on the runtime copy, whatever
        // legacy name was saved (profile itself untouched);
        // mirrors BUILTIN_PLUGIN_DISPLAY_NAMES in
        // DesktopLabels.ts. Legacy limiter reads as iLIMIT.
        let names: Vec<&str> = config
            .slots
            .iter()
            .map(|slot| slot.name.as_str())
            .collect();
        assert_eq!(
            names,
            vec!["iEQ", "iCOMP", "iLIMIT", "iGATE", "iLIMIT", "Plug"]
        );
        assert_eq!(BUILTIN_PLUGIN_DISPLAY_NAMES_LABEL, "iEQ／iGATE／iCOMP／iLIMIT");
        assert_eq!(builtin_plugin_display_name(BuiltinKind::Eq), "iEQ");
        assert_eq!(builtin_plugin_display_name(BuiltinKind::Gate), "iGATE");
        assert_eq!(builtin_plugin_display_name(BuiltinKind::Compressor), "iCOMP");
        assert_eq!(builtin_plugin_display_name(BuiltinKind::Gain), "iLIMIT");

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

        // Legacy standalone limiter maps to gain+limiter on,
        // ceiling/threshold/release preserved, upward ignored.
        let limiter = &config.slots[2];
        assert_eq!(limiter.builtin_kind, Some(BuiltinKind::Gain));
        assert!(limiter.bypassed);
        assert!(!config.slot_blacklisted(limiter));
        let Some(BuiltinParams::Gain(params)) = limiter.builtin_params else {
            panic!("expected gain params, got {:?}", limiter.builtin_params);
        };
        assert_eq!(params.gain_db, 0.0);
        assert!(params.limiter_enabled);
        assert_eq!(params.limiter_ceiling_db, -2.0);
        assert_eq!(params.limiter_threshold_db, -6.0);
        assert_eq!(params.limiter_attack_ms, 0.01);
        assert_eq!(params.limiter_release_ms, 250.0);

        // Gate: untouched fields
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

        // Gain (limiter section; legacy TP ignored, ms times);
        // +48 dB is the cap and
        // the -90 dB floor is the -inf sentinel (see dsp).
        let gain = &config.slots[4];
        assert_eq!(gain.builtin_kind, Some(BuiltinKind::Gain));
        assert!(!config.slot_blacklisted(gain));
        let Some(BuiltinParams::Gain(params)) = gain.builtin_params else {
            panic!("expected gain params, got {:?}", gain.builtin_params);
        };
        assert_eq!(params.gain_db, 48.0);
        assert!(params.limiter_enabled);
        assert_eq!(params.limiter_ceiling_db, -2.0);
        assert_eq!(params.limiter_attack_ms, 0.01);
        assert_eq!(params.limiter_release_ms, 250.0);

        // VST3 slot stays a VST3 slot.
        let vst3 = &config.slots[5];
        assert_eq!(vst3.builtin_kind, None);
        assert_eq!(vst3.builtin_params, None);
    }

    #[test]
    fn hostile_profile_values_are_clamped_and_capped() {
        let inputs: Vec<serde_json::Value> = (0..100)
            .map(|i| serde_json::json!({"id": format!("input-{}", i + 1), "kind": "mixer-input", "inputKind": "wasapi-loopback", "deviceId": format!("d{i}")}))
            .collect();
        let profile = serde_json::json!({
            "settings": {"latencyCompensationMs": 1e9, "silenceThresholdDb": -9999.0, "meterFps": 100000},
            "strips": [{"sourceId": "voice-mic", "gainDb": 10000.0, "pan": 99.0}],
            "buses": [{"id": "live-bus", "gainDb": -10000.0}],
            "sources": inputs,
            "ownProcessId": 9999999999u64,
        });
        let config = EngineConfig::from_profile(&profile);
        assert_eq!(config.voice_strip.gain_db, 12.0);
        assert_eq!(config.voice_strip.pan, 1.0);
        assert_eq!(config.node_strip("live-bus").unwrap().gain_db, -60.0);
        assert_eq!(config.settings.latency_compensation_ms, 1000.0);
        assert_eq!(config.settings.meter_fps, 60);
        assert!(config.mixer_inputs.len() <= 8);
        assert_eq!(config.own_process_id, None);
    }


    #[test]
    fn hidden_cycle_routes_never_reach_master() {
        // A legacy Bus cycle with chords is hidden routing:
        // none of it is in the engine graph, so no cycle gain
        // exists to cap and nothing circulates.
        let bus = |id: &str| json!({"id": id, "gainDb": 12, "preampPercent": 200});
        let profile = json!({
            "buses": [bus("a"), bus("b"), bus("c"), bus("d")],
            "routes": [
                {"id":"ab","fromId":"a","toId":"b","enabled":true,"gainDb":12},
                {"id":"bc","fromId":"b","toId":"c","enabled":true,"gainDb":12},
                {"id":"cd","fromId":"c","toId":"d","enabled":true,"gainDb":12},
                {"id":"da","fromId":"d","toId":"a","enabled":true,"gainDb":12},
                {"id":"out","fromId":"d","toId":"master-in","enabled":true,"gainDb":12,"mainOutput":true}
            ]
        });
        let config = EngineConfig::from_profile(&profile);
        assert_eq!(config.buses.len(), 1);
        assert!(config.routes.iter().all(|route| config.is_minimal_route(route)));
        assert_eq!(config.route_gain("a", "b"), None);
        assert_eq!(config.route_gain("d", "master-in"), None);
    }

    #[test]
    fn parallel_hidden_routes_do_not_sum() {
        // Duplicate/parallel legacy sends are hidden: only the
        // one canonical route per displayed path exists, so
        // coherent summing of duplicates cannot occur.
        let profile = json!({
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-1}"}],
            "buses": [{"id":"bus-1","gainDb":0}],
            "routes": [
                {"id":"p1","fromId":"input-1","toId":"bus-1","enabled":true,"gainDb":12,"mainOutput":true},
                {"id":"p2","fromId":"input-1","toId":"bus-1","enabled":true,"gainDb":12},
                {"id":"p3","fromId":"input-1","toId":"master-in","enabled":true,"gainDb":12},
                {"id":"back","fromId":"bus-1","toId":"input-1","enabled":true,"gainDb":12}
            ]
        });
        let config = EngineConfig::from_profile(&profile);
        let additional_routes: Vec<_> = config
            .routes
            .iter()
            .filter(|route| route.from_id == "input-1")
            .collect();
        assert_eq!(additional_routes.len(), 1);
        assert_eq!(additional_routes[0].to_id, "bus-1");
        assert_eq!(config.route_gain("input-1", "bus-1"), Some(0.0));
        assert_eq!(config.route_gain("bus-1", "input-1"), None);
    }

    #[test]
    fn self_capture_cap_covers_downstream_and_master_is_neutral() {
        // Downstream Bus tap (+18) counts toward the loop;
        // legacy Master gain/output-preamp values are unread
        // and contribute exactly 0.
        let profile = json!({
            "settings": {"masterGainDb": 12, "masterMuted": true, "masterPan": 1.0, "masterOutputPreampPercent": 200},
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"wasapi-loopback","inputGroup":"render-loopback","deviceId":"{spk}","channelPairStart":0}],
            "strips": [{"sourceId":"input-1","gainDb":0,"preampPercent":100}],
            "buses": [{"id":"live-bus","gainDb":12,"preampPercent":200}],
            "routes": [
                {"id":"main","fromId":"input-1","toId":"live-bus","enabled":true,"gainDb":12,"mainOutput":true},
                {"id":"out","fromId":"live-bus","toId":"master-in","enabled":true,"gainDb":12,"mainOutput":true}
            ]
        });
        let config = EngineConfig::from_profile(&profile);
        let gain = config.route_gain("input-1", "live-bus").unwrap();
        // Bus tap +18, Bus route canonical 0, Master 0.
        assert!(
            gain + 18.0 <= FEEDBACK_LOOP_GAIN_CAP_DB + 0.01,
            "gain={gain}"
        );
        assert_eq!(config.route_gain("live-bus", "master-in"), Some(0.0));
        assert_eq!(config.route_gain("voice-mic", "master-in"), Some(0.0));
    }

    #[test]
    fn unassigned_additional_input_captures_nothing() {
        // Fresh profile: synthesized In1 is unassigned (no
        // device/kind/group) and captures nothing even with
        // the mixer UI visible or a saved main route -- it
        // must not open the default output loopback.
        let ui = Activity { in_call: true, studio_ui_visible: true, mic_test_monitor: true, ..Default::default() };
        let config = EngineConfig::from_profile(&json!({}));
        assert!(!config.mixer_input_capture_needed(&ui, "input-1"));
        assert!(!config.any_mixer_input_capture_needed(&ui));
        let config = EngineConfig::from_profile(&json!({
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"wasapi-loopback","inputGroup":"render-loopback","deviceId":null}],
            "routes": [{"fromId":"input-1","toId":"master-in","enabled":true,"mainOutput":true}]
        }));
        assert!(!config.mixer_input_capture_needed(&ui, "input-1"));
    }

    #[test]
    fn capture_need_follows_routing_and_track_off() {
        let call = Activity { in_call: true, ..Default::default() };
        // Saved routes are empty: canonical fixed->Master and
        // Bus->Master still sound, additional output is OFF.
        let config = EngineConfig::from_profile(&json!({}));
        assert!(config.voice_capture_needed(&call));
        assert!(!config.mixer_input_capture_needed(&call, "input-1"));
        // Saved fixed track-off/inactive is hidden state: the
        // displayed fixed track still sounds and captures.
        let config = EngineConfig::from_profile(&json!({
            "strips": [{"sourceId":"voice-mic","inactive":true}]
        }));
        assert!(config.voice_capture_needed(&call));
        assert!(!config.voice_strip.inactive);
        // Fixed muted is a displayed control; capture may stay
        // awake for meters, the mute gates in the graph.
        let config = EngineConfig::from_profile(&json!({
            "strips": [{"sourceId":"voice-mic","muted":true}]
        }));
        assert!(config.voice_capture_needed(&call));
        // Additional main output to Master wakes its capture;
        // track-off releases it again.
        let routed = |inactive: bool| json!({
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-1}"}],
            "strips": [{"sourceId":"input-1","inactive":inactive}],
            "routes": [{"fromId":"input-1","toId":"master-in","enabled":true,"mainOutput":true}]
        });
        let config = EngineConfig::from_profile(&routed(false));
        assert!(config.mixer_input_capture_needed(&call, "input-1"));
        assert!(config.any_mixer_input_capture_needed(&call));
        let config = EngineConfig::from_profile(&routed(true));
        assert!(!config.mixer_input_capture_needed(&call, "input-1"));
        // Additional output OFF (main route to a hidden bus):
        // no call capture, but the mixer UI wakes it for meters.
        let config = EngineConfig::from_profile(&json!({
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-1}"}],
            "routes": [{"fromId":"input-1","toId":"hidden-bus","enabled":true,"mainOutput":true}]
        }));
        assert!(!config.mixer_input_capture_needed(&call, "input-1"));
        let ui = Activity { in_call: true, studio_ui_visible: true, ..Default::default() };
        assert!(config.mixer_input_capture_needed(&ui, "input-1"));
        // Fixed send to the Bus wakes nothing extra: fixed
        // already captures for its canonical main output.
        let config = EngineConfig::from_profile(&json!({
            "strips": [{"sourceId":"voice-mic","muted":true}],
            "routes": [{"fromId":"voice-mic","toId":"bus-1","enabled":true,"gainDb":0}]
        }));
        assert!(!config.voice_reaches_master(), "mute gates main and send");
        // Monitor switch alone does not wake call capture, but
        // monitor playback does.
        let config = EngineConfig::from_profile(&json!({
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-1}"}],
            "routes": [{"fromId":"input-1","toId":"master-in","masterDestination":"local-monitor","enabled":true}]
        }));
        assert!(!config.mixer_input_capture_needed(&call, "input-1"));
        let monitoring = Activity { in_call: true, mic_test_monitor: true, ..Default::default() };
        assert!(config.mixer_input_capture_needed(&monitoring, "input-1"));
        assert!(config.monitor_playback_enabled());
    }

    #[test]
    fn silence_warning_only_when_abnormal_not_normal_idle() {
        let ui = Activity { studio_ui_visible: true, ..Default::default() };
        let call = Activity { in_call: true, studio_ui_visible: true, ..Default::default() };
        // Fresh profile: synthesized additional input, nothing
        // selected. Normal state: no warning of either kind,
        // in preview or in a call.
        let config = EngineConfig::from_profile(&json!({}));
        assert_eq!(config.additional_silence_warning(&ui), (false, false));
        assert_eq!(config.additional_silence_warning(&call), (false, false));
        // Selected + routed: capture failure warns even in
        // preview; established-but-silent warns only live.
        let selected = |muted: bool, to: &str| json!({
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-1}"}],
            "strips": [{"sourceId":"input-1","muted":muted}],
            "buses": [{"id":"bus-1","gainDb":0}],
            "routes": [{"fromId":"input-1","toId":to,"enabled":true,"mainOutput":true}]
        });
        let config = EngineConfig::from_profile(&selected(false, "master-in"));
        assert_eq!(config.additional_silence_warning(&ui), (true, false));
        assert_eq!(config.additional_silence_warning(&call), (true, true));
        let mic_test = Activity { mic_test_monitor: true, ..Default::default() };
        assert_eq!(config.additional_silence_warning(&mic_test), (true, true));
        // Via Bus counts as routed.
        let config = EngineConfig::from_profile(&selected(false, "bus-1"));
        assert_eq!(config.additional_silence_warning(&call), (true, true));
        // Muted or output OFF: silence is the chosen state.
        let config = EngineConfig::from_profile(&selected(true, "master-in"));
        assert_eq!(config.additional_silence_warning(&call), (false, false));
        let config = EngineConfig::from_profile(&selected(false, "hidden-bus"));
        assert_eq!(config.additional_silence_warning(&call), (false, false));
    }

    #[test]
    fn mixer_input_capture_need_is_displayed_source_only() {
        let call = Activity { in_call: true, ..Default::default() };
        let profile = json!({
            "sources": [
                {"id":"input-1","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-1}"},
                {"id":"input-2","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-2}"}
            ],
            "routes": [
                {"fromId":"input-1","toId":"master-in","enabled":true,"mainOutput":true},
                {"fromId":"input-2","toId":"master-in","enabled":true,"mainOutput":true}
            ]
        });
        let config = EngineConfig::from_profile(&profile);
        assert_eq!(config.mixer_inputs.len(), 1);
        assert!(config.mixer_input_capture_needed(&call, "input-1"));
        // The hidden second input never captures, even with the
        // mixer UI visible.
        assert!(!config.mixer_input_capture_needed(&call, "input-2"));
        let ui = Activity { in_call: true, studio_ui_visible: true, ..Default::default() };
        assert!(!config.mixer_input_capture_needed(&ui, "input-2"));
        // Saved enabled=false on the displayed additional input
        // is not a hidden silence factor: it still captures.
        let profile = json!({
            "sources": [{"id":"input-1","kind":"mixer-input","enabled":false,"inputKind":"asio-loopback","deviceId":"{if-1}"}],
            "routes": [{"fromId":"input-1","toId":"master-in","enabled":true,"mainOutput":true}]
        });
        let config = EngineConfig::from_profile(&profile);
        assert!(config.mixer_input_capture_needed(&call, "input-1"));
    }

    #[test]
    fn compensation_needs_voice_at_master() {
        // Fixed main output is canonical: voice reaches Master
        // unless muted, whatever legacy labels say.
        let config = EngineConfig::from_profile(&json!({
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-1}"}],
            "routes": [
                {"fromId":"voice-mic","toId":"master-in","masterDestination":"local-monitor","enabled":true},
                {"fromId":"input-1","toId":"master-in","enabled":true,"mainOutput":true}
            ]
        }));
        assert_eq!(config.compensation_frames(480, 0), 480);
        // Fixed muted: no voice at Master, no compensation.
        let config = EngineConfig::from_profile(&json!({
            "strips": [{"sourceId":"voice-mic","muted":true}],
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-1}"}],
            "routes": [{"fromId":"input-1","toId":"master-in","enabled":true,"mainOutput":true}]
        }));
        assert_eq!(config.compensation_frames(480, 0), 0);
        // Additional output OFF: compensation value is inert
        // (the additional input is silent either way).
        let config = EngineConfig::from_profile(&json!({}));
        assert_eq!(config.compensation_frames(480, 0), 480);
        // Absurd declared plug-in latency (untrusted u32) caps
        // at what the delay line applies: the latency report
        // must never claim compensation not happening.
        assert_eq!(config.compensation_frames(u32::MAX, 0), MAX_COMPENSATION_FRAMES);
        let offset = EngineConfig::from_profile(&json!({
            "settings": {"latencyCompensationMs": 1000.0}
        }));
        assert_eq!(offset.compensation_frames(96_000, 0), MAX_COMPENSATION_FRAMES);
        assert_eq!(offset.compensation_frames(480, 0), 480 + 48_000);
    }


    #[test]
    fn legacy_daw_share_profile_synthesizes_mixer_inputs() {
        // Legacy dawShare inputs: only the first becomes the
        // displayed additional input; routes to a hidden bus
        // resolve to output OFF.
        let profile = json!({
            "dawShare": {"inputs": [
                {"deviceId":"{if-1}","inputKind":"asio-loopback","enabled":true},
                {"deviceId":"{if-2}","inputKind":"asio-loopback","enabled":true}
            ]},
            "routes": [{"fromId":"input-1","toId":"live-bus","enabled":true}]
        });
        let config = EngineConfig::from_profile(&profile);
        assert_eq!(config.mixer_inputs.len(), 1);
        assert_eq!(config.mixer_inputs[0].source_id, "input-1");
        assert_eq!(config.mixer_inputs[0].device_id.as_deref(), Some("{if-1}"));
        assert_eq!(config.route_gain("input-1", "live-bus"), None);
        assert!(!config.reaches_destination("input-1", &["master"]));
        // A legacy input routed to Master sounds as additional.
        let profile = json!({
            "dawShare": {"inputs": [{"deviceId":"{if-1}","inputKind":"asio-loopback","enabled":true}]},
            "routes": [{"fromId":"input-1","toId":"master-in","enabled":true,"mainOutput":true}]
        });
        let config = EngineConfig::from_profile(&profile);
        assert_eq!(config.additional_input_id.as_deref(), Some("input-1"));
        assert_eq!(config.route_gain("input-1", "master-in"), Some(0.0));
    }
    #[test]
    fn process_loopback_rejects_own_tree_ancestor_and_pid_reuse() {
        // Fluxer main 100 <- renderer 101; launcher 50 <- Fluxer;
        // DAW 200 <- plugin host 201.
        let processes = vec![
            ProcessInfo { pid: 50, parent_pid: 4, name: "launcher.exe".into(), aliases: Vec::new(), creation_time: None },
            ProcessInfo { pid: 100, parent_pid: 50, name: "Fluxer.exe".into(), aliases: Vec::new(), creation_time: None },
            ProcessInfo { pid: 101, parent_pid: 100, name: "Fluxer.exe".into(), aliases: Vec::new(), creation_time: None },
            ProcessInfo { pid: 200, parent_pid: 4, name: "DAW.exe".into(), aliases: Vec::new(), creation_time: None },
            ProcessInfo { pid: 201, parent_pid: 200, name: "plugin-host.exe".into(), aliases: Vec::new(), creation_time: None },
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
    #[test]
    fn minimal_configuration_guarantee_ignores_polluted_profile() {
        // A hand-edited / unprojected / legacy profile must
        // still yield exactly the displayed minimal graph:
        // fixed 1, additional 1 (first mixer-input strip),
        // Bus 1 (first bus), canonical routes only, no Master
        // gain/mute/pan/preamp/inserts, no hidden chains. The
        // saved profile itself is never mutated.
        let profile = json!({
            "settings": {
                "masterGainDb": -60, "masterMuted": true, "masterPan": 1.0,
                "masterOutputPreampPercent": 398, "masterSoloSafe": true,
                "voiceInputChannel": "right"
            },
            "sources": [
                {"id":"mic-a","kind":"microphone","deviceId":"{mic-a}"},
                {"id":"input-9","kind":"mixer-input","enabled":false,"inputKind":"asio-loopback","deviceId":"{if-9}"},
                {"id":"input-2","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-2}"}
            ],
            "strips": [
                {"sourceId":"mic-a","gainDb":6,"inactive":true,"pan":1.0,
                 "inserts":[{"id":"fixed-hidden","path":"C:/x.vst3","classId":"AA","enabled":true}]},
                {"sourceId":"input-2","gainDb":12,"solo":true,
                 "inserts":[{"id":"hidden-ext","path":"C:/y.vst3","classId":"BB","enabled":true}]},
                {"sourceId":"input-9","gainDb":-6,"pan":-1.0,
                 "inserts":[{"id":"shown-ext","path":"C:/z.vst3","classId":"CC","enabled":true}]}
            ],
            "buses": [
                {"id":"bus-a","gainDb":-3,"pan":1.0,
                 "inserts":[{"id":"bus-ext","path":"C:/b.vst3","classId":"DD","enabled":true}]},
                {"id":"bus-b","gainDb":12,"solo":true,
                 "inserts":[{"id":"bus-hidden","path":"C:/h.vst3","classId":"EE","enabled":true}]}
            ],
            "masterInserts": [
                {"id":"m1","path":"C:/m.vst3","classId":"FF","enabled":true}
            ],
            "routes": [
                {"fromId":"mic-a","toId":"fluxer-voice","enabled":true,"gainDb":12,"mainOutput":true},
                {"fromId":"input-2","toId":"master-in","enabled":true,"gainDb":12,"mainOutput":true},
                {"fromId":"input-9","toId":"bus-a","enabled":true,"gainDb":12,"mainOutput":true},
                {"fromId":"input-9","toId":"master-in","enabled":true,"gainDb":12},
                {"fromId":"bus-b","toId":"master-in","enabled":true,"gainDb":12,"mainOutput":true},
                {"fromId":"bus-a","toId":"bus-b","enabled":true,"gainDb":12},
                {"fromId":"voice-mic","toId":"bus-a","enabled":true,"gainDb":-12}
            ]
        });
        let before = profile.clone();
        let config = EngineConfig::from_profile(&profile);
        assert_eq!(profile, before, "parsing never rewrites the saved profile");
        // Fixed: first microphone source, normalized id, active,
        // centre pan, strip inserts ignored.
        assert_eq!(config.strips[0].0, "voice-mic");
        assert_eq!(config.voice_strip.gain_db, 6.0);
        assert!(!config.voice_strip.inactive);
        // Fixed single pan is a displayed control: preserved.
        assert_eq!(config.voice_strip.pan, 1.0);
        assert_eq!(config.voice_strip.pan_left, None);
        // Additional: first mixer-input strip in strip order is
        // input-2? No: strips order is mic-a, input-2, input-9,
        // so the displayed additional is input-2, matching the
        // TS projection (first strip whose source is mixer-input).
        assert_eq!(config.additional_input_id.as_deref(), Some("input-2"));
        assert_eq!(config.mixer_inputs.len(), 1);
        assert_eq!(config.mixer_inputs[0].source_id, "input-2");
        assert_eq!(config.strips.len(), 2);
        assert_eq!(config.buses.len(), 1);
        assert_eq!(config.bus_id.as_deref(), Some("bus-a"));
        // Unified display notation, whatever the saved name/id:
        // mirrors STEREO_BUS_DISPLAY_NAME in DesktopLabels.ts.
        assert_eq!(config.buses[0].display_name, "Bus1");
        assert_eq!(STEREO_BUS_DISPLAY_NAME, "Bus1");
        assert_eq!(config.buses[0].strip.pan, 0.0, "legacy single pan normalized");
        // Node chains: additional (input-2) + Bus (bus-a) only.
        let chain_ids: Vec<&str> = config.node_slots.iter().map(|(id, _)| id.as_str()).collect();
        assert_eq!(chain_ids, vec!["input-2", "bus-a"]);
        assert_eq!(config.node_slots[0].1[0].id, "hidden-ext");
        assert_eq!(config.node_slots[1].1[0].id, "bus-ext");
        // Canonical routes only, each exactly once.
        assert!(config.routes.iter().all(|route| config.is_minimal_route(route)));
        assert_eq!(config.route_gain("voice-mic", "master-in"), Some(0.0));
        assert_eq!(config.route_gain("voice-mic", "bus-a"), Some(-12.0));
        assert_eq!(config.route_gain("input-2", "master-in"), Some(0.0));
        assert_eq!(config.route_gain("bus-a", "master-in"), Some(0.0));
        assert_eq!(config.route_gain("input-9", "bus-a"), None);
        assert_eq!(config.route_gain("bus-b", "master-in"), None);
        assert_eq!(config.route_gain("bus-a", "bus-b"), None);
        // Master settings unread: fixed route is unity despite
        // masterGainDb=-60 / masterMuted=true / pan / preamp.
        let call = Activity { in_call: true, ..Default::default() };
        assert!(config.voice_capture_needed(&call));
        assert!(config.mixer_input_capture_needed(&call, "input-2"));
        assert!(!config.mixer_input_capture_needed(&call, "input-9"));
    }

    #[test]
    fn huge_profile_parse_keeps_first_duplicate_and_strip_selection() {
        // Fuzz regression (2026-12-17): duplicate-id dedupe and
        // strip->capture selection were O(n^2); 30,000 sources
        // blocked the command loop 5.1 s. Semantics unchanged:
        // duplicate ids keep the first, additional input is the
        // first mixer-input strip in strip order.
        let mut sources = vec![json!({"id":"voice-mic","kind":"voice-mic"})];
        for i in 0..5000 {
            sources.push(json!({"id":format!("input-{i}"),"kind":"mixer-input",
                "inputKind":"asio-loopback","deviceId":format!("dev-{i}")}));
        }
        // Duplicate of input-7 later in the list must not win.
        sources.push(json!({"id":"input-7","kind":"mixer-input",
            "inputKind":"asio-loopback","deviceId":"dev-duplicate"}));
        let profile = json!({
            "sources": sources,
            "strips": [{"sourceId":"input-7","gainDb":0}],
            "buses": [{"id":"bus-1"}],
            "routes": []
        });
        let config = EngineConfig::from_profile(&profile);
        assert_eq!(config.additional_input_id.as_deref(), Some("input-7"));
        assert_eq!(config.mixer_inputs.len(), 1);
        assert_eq!(config.mixer_inputs[0].device_id.as_deref(), Some("dev-7"));
    }

    #[test]
    fn blacklist_matches_braced_hyphenated_class_id_entries() {
        let profile = serde_json::json!({
            "voiceFx": {"vst3Slots": [{
                "id": "s1", "name": "X", "path": "/home/u/.vst3/X.vst3",
                "classId": "{56535458-1234-5678-9ABC-DEF012345678}",
                "enabled": true
            }]},
            "vst3Blacklist": ["{56535458-1234-5678-9abc-def012345678}|x.vst3"]
        });
        let config = EngineConfig::from_profile(&profile);
        assert_eq!(config.slots.len(), 1);
        assert!(config.slot_blacklisted(&config.slots[0]),
            "verbatim Electron blacklist key must match the normalized slot id");
        // A different module with the same class stays unlisted,
        // and a bare braced legacy entry still matches.
        let mut other = config.slots[0].clone();
        other.path = "/home/u/.vst3/Other.vst3".into();
        assert!(!config.slot_blacklisted(&other));
        let bare = EngineConfig::from_profile(&serde_json::json!({
            "vst3Blacklist": ["{56535458-1234-5678-9ABC-DEF012345678}"]
        }));
        assert!(bare.slot_blacklisted(&config.slots[0]));
    }
}
