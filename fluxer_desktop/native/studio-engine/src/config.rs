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
    pub publish_separate_tracks: bool,
    pub music_preset: bool,
    /// Low-spec quality tier ('auto'|'high'|'balanced'|'low'|'minimum').
    /// Caps meter fps in-engine (see meter_fps_cap) so a hand-edited
    /// profile cannot defeat the tier's meter throttling.
    pub quality_tier: String,
    pub heavy_effects_off: bool,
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
            quality_tier: "auto".into(),
            heavy_effects_off: false,
        }
    }
}

impl Settings {
    /// Meter fps ceiling for the quality tier (QualityTier.ts
    /// TIER_SETTINGS parity). 'auto' without a resolved tier from
    /// Electron caps at the low tier: never assume a fast machine.
    pub fn meter_fps_cap(&self) -> u32 {
        match self.quality_tier.as_str() {
            "high" => 30,
            "balanced" => 20,
            "low" => 15,
            "minimum" => 10,
            _ => 15,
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

/// One send/route: source or bus -> bus or destination. Pre-fader
/// sends tap after inserts, before mute/fader; post-fader sends tap
/// after the fader, before the output preamp (send levels are
/// unaffected by the output trim). New sends start at -inf in the UI.
#[derive(Clone, Debug)]
pub struct RouteConfig {
    pub id: String,
    pub from_id: String,
    pub to_id: String,
    pub enabled: bool,
    pub gain_db: f32,
    pub muted: bool,
    pub pre_fader: bool,
    pub follow_main_pan: bool,
    pub pan: f32,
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
    pub routes: Vec<RouteConfig>,
    pub slots: Vec<SlotConfig>,
    pub blacklist: Vec<String>,
    /// Every channel strip by source id (voice-mic, daw-share, ...).
    pub strips: Vec<(String, Strip)>,
    /// Every bus by id (live-bus, mix-bus, ...), strip-shaped.
    pub buses: Vec<BusConfig>,
    pub master_gain_db: f32,
    pub master_muted: bool,
    pub master_pan: f32,
    pub voice_strip: Strip,
    pub live_strip: Strip,
    pub live_bus_gain_db: f32,
    pub live_bus_muted: bool,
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
            routes: Vec::new(),
            slots: Vec::new(),
            blacklist: Vec::new(),
            strips: Vec::new(),
            buses: Vec::new(),
            master_gain_db: 0.0,
            master_muted: false,
            master_pan: 0.0,
            voice_strip: Strip::default(),
            live_strip: Strip::default(),
            live_bus_gain_db: 0.0,
            live_bus_muted: false,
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
        muted: bool_of(strip.get("muted"), false),
        inactive: bool_of(strip.get("inactive"), false),
        solo: bool_of(strip.get("solo"), false),
        solo_safe: bool_of(strip.get("soloSafe"), false),
        preamp_percent: f32_of(strip.get("preampPercent"), 100.0).clamp(0.0, 200.0),
        output_preamp_percent: f32_of(strip.get("outputPreampPercent"), 100.0).clamp(0.0, 200.0),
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

impl EngineConfig {
    pub fn from_profile(profile: &Value) -> Self {
        let mut config = EngineConfig::default();
        let settings = profile.get("settings");
        let get = |key: &str| settings.and_then(|s| s.get(key));
        config.settings = Settings {
            latency_compensation_ms: f32_of(get("latencyCompensationMs"), 0.0).clamp(0.0, 1000.0),
            silence_warning_enabled: bool_of(get("silenceWarningEnabled"), true),
            silence_threshold_db: f32_of(get("silenceThresholdDb"), -70.0).clamp(-120.0, 0.0),
            silence_warn_after_ms: get("silenceWarnAfterMs").and_then(Value::as_u64).unwrap_or(3000).min(60_000),
            power_grace_ms: get("powerGraceMs").and_then(Value::as_u64).unwrap_or(10000),
            meter_fps: get("meterFps").and_then(Value::as_u64).unwrap_or(30).min(60) as u32,
            daw_channel_pair_start: (get("dawChannelPairStart").and_then(Value::as_u64).unwrap_or(0).min(62)) as usize,
            discord_gain_db: f32_of(get("discordGainDb"), 0.0).clamp(-60.0, 12.0),
            publish_separate_tracks: bool_of(get("publishSeparateTracks"), true),
            music_preset: bool_of(get("musicPreset"), true),
            // Electron may inject the resolved tier as
            // effectiveQualityTier (auto already degraded); it wins
            // over the stored preference for meter throttling.
            quality_tier: str_of(get("effectiveQualityTier"))
                .or_else(|| str_of(get("qualityTier")))
                .unwrap_or_else(|| "auto".into()),
            heavy_effects_off: bool_of(get("heavyEffectsOff"), false),
        };
        config.master_gain_db = f32_of(get("masterGainDb"), 0.0).clamp(-60.0, 12.0);
        config.master_muted = bool_of(get("masterMuted"), false);
        config.master_pan = f32_of(get("masterPan"), 0.0).clamp(-1.0, 1.0);

        // No fixed strip/bus gate settings are read: gating is a
        // 'gate' insert in the chain. Legacy gate* settings in
        // older profiles are ignored here (profile migration to
        // a chain gate slot happens on the Electron side).
        config.master_output_preamp_percent =
            f32_of(get("masterOutputPreampPercent"), 100.0).clamp(0.0, 200.0);

        if let Some(voice_fx) = profile.get("voiceFx") {
            config.mic_device_id = str_of(voice_fx.get("inputDeviceId"));
            if let Some(slots) = voice_fx.get("vst3Slots").and_then(Value::as_array) {
                config.slots = slots
                    .iter()
                    .take(16)
                    .map(|slot| {
                        let (builtin_kind, builtin_params) = parse_builtin(slot);
                        SlotConfig {
                            id: str_of(slot.get("id")).unwrap_or_default(),
                            class_id: str_of(slot.get("classId")),
                            name: str_of(slot.get("name")).unwrap_or_default(),
                            path: str_of(slot.get("path")).unwrap_or_default(),
                            enabled: bool_of(slot.get("enabled"), true),
                            bypassed: bool_of(slot.get("bypassed"), false),
                            state_base64: str_of(slot.get("stateBase64")),
                            builtin_kind,
                            builtin_params,
                        }
                    })
                    .collect();
            }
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
                let start = pair.first().and_then(Value::as_u64).unwrap_or(0).min(62) as usize;
                config.daw.channel_pair = [start, start + 1];
            } else {
                let start = config.settings.daw_channel_pair_start;
                config.daw.channel_pair = [start, start + 1];
            }
            config.daw.target_process_id =
                daw.get("targetProcessId").and_then(Value::as_u64).and_then(|v| u32::try_from(v).ok());
            if let Some(inputs) = daw.get("inputs").and_then(Value::as_array) {
                config.daw.inputs = inputs
                    .iter()
                    // Null placeholder slots keep UI positions; skip them.
                    .filter(|input| str_of(input.get("inputKind")).is_some_and(|k| !k.is_empty()))
                    .map(|input| DawInputConfig {
                        input_kind: str_of(input.get("inputKind")).unwrap_or_default(),
                        device_id: str_of(input.get("deviceId")),
                        target_process_id: input
                            .get("targetProcessId")
                            .and_then(Value::as_u64)
                            .and_then(|v| u32::try_from(v).ok()),
                    })
                    .collect();
                config.daw.inputs.truncate(8);
                let mut seen = std::collections::HashSet::new();
                config.daw.inputs.retain(|input| {
                    seen.insert((input.input_kind.clone(), input.device_id.clone(), input.target_process_id))
                });
            }
        }
        if let Some(routes) = profile.get("routes").and_then(Value::as_array) {
            config.routes = routes.iter().take(256).map(|r| RouteConfig {
                id: str_of(r.get("id")).unwrap_or_default(),
                from_id: str_of(r.get("fromId")).unwrap_or_default(),
                to_id: str_of(r.get("toId")).unwrap_or_default(),
                enabled: bool_of(r.get("enabled"), true),
                gain_db: f32_of(r.get("gainDb"), 0.0).clamp(-60.0, 12.0),
                muted: bool_of(r.get("muted"), false),
                pre_fader: bool_of(r.get("preFader"), false),
                follow_main_pan: bool_of(r.get("followMainPan"), false),
                pan: f32_of(r.get("pan"), 0.0).clamp(-1.0, 1.0),
            }).collect();
        }
        config.own_process_id = profile.get("ownProcessId").and_then(Value::as_u64).and_then(|v| u32::try_from(v).ok());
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
            "daw-share" => Some(self.live_strip),
            "live-bus" => Some(Strip {
                gain_db: self.live_bus_gain_db,
                muted: self.live_bus_muted,
                preamp_percent: self.live_bus_preamp_percent,
                output_preamp_percent: self.live_bus_output_preamp_percent,
                ..Strip::default()
            }),
            _ => None,
        }
    }

    /// Gain a signal picks up traversing a node to a route's tap
    /// point: input preamp always, fader only for post-fader sends.
    /// The output preamp is after the send taps, so it is not part
    /// of a send loop. Insert-chain gain is user/plugin dependent
    /// and cannot be bounded here; the cap below covers every
    /// mixer gain stage (preamps, faders, route gains).
    fn node_tap_gain_db(&self, route: &RouteConfig) -> f32 {
        let Some(strip) = self.node_strip(&route.from_id) else { return 0.0 };
        let preamp_db = if strip.preamp_percent > 0.0 {
            20.0 * (strip.preamp_percent / 100.0).log10()
        } else {
            -60.0
        };
        preamp_db + if route.pre_fader { 0.0 } else { strip.gain_db }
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
        ["fluxer-live", "fluxer-voice", "discord-bot", "local-monitor"]
            .iter()
            .any(|dest| {
                self.routes.iter().any(|route| {
                    route.enabled
                        && !route.muted
                        && route.from_id == "daw-share"
                        && (route.to_id == *dest
                            || self.route_path(&route.to_id, dest).is_some())
                }) || self.routes.is_empty()
            })
    }

    /// Effective gain per route (None = disabled/muted), with the
    /// feedback cap applied across ALL mixer gain stages: the
    /// total loop gain (every route gain plus each node's preamp
    /// and, for post-fader sends, fader gain along the cycle) is
    /// capped at FEEDBACK_LOOP_GAIN_CAP_DB, not just each route
    /// gain in isolation. A +12 dB fader and 200% preamps can no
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
        // Distinct cycles (by sorted route-index set), shortest
        // cycle through each loop route.
        let mut cycles: Vec<Vec<usize>> = Vec::new();
        for (index, route) in self.routes.iter().enumerate() {
            if gains[index].is_none() || !self.route_in_feedback_loop(route) {
                continue;
            }
            let mut cycle = vec![index];
            if route.from_id != route.to_id {
                if let Some(back) = self.route_path(&route.to_id, &route.from_id) {
                    cycle.extend(back);
                }
            }
            cycle.sort_unstable();
            cycle.dedup();
            if !cycles.contains(&cycle) {
                cycles.push(cycle);
            }
        }
        // Two passes: overlapping cycles share legs, so re-check
        // totals after the first corrections.
        for _ in 0..2 {
            for cycle in &cycles {
                let total: f32 = cycle
                    .iter()
                    .map(|&index| {
                        gains[index].unwrap_or(0.0) + self.node_tap_gain_db(&self.routes[index])
                    })
                    .sum();
                if total > FEEDBACK_LOOP_GAIN_CAP_DB {
                    let excess = total - FEEDBACK_LOOP_GAIN_CAP_DB;
                    let target = cycle
                        .iter()
                        .min_by(|&&a, &&b| self.routes[a].id.cmp(&self.routes[b].id))
                        .copied()
                        .unwrap_or(cycle[0]);
                    if let Some(gain) = gains[target].as_mut() {
                        *gain -= excess;
                    }
                }
            }
        }
        if self.render_loopback_self_capture() {
            for (index, route) in self.routes.iter().enumerate() {
                if route.from_id == "daw-share" {
                    if let Some(gain) = gains[index].as_mut() {
                        let cap = FEEDBACK_LOOP_GAIN_CAP_DB - self.node_tap_gain_db(route);
                        *gain = gain.min(cap);
                    }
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
    /// Monitor mode: studio UI visible runs capture+levels so input
    /// selection/routing changes are audible on meters outside a call.
    /// PCM publish stays gated in Electron by inCall/live/discord.
    pub fn monitor(&self) -> bool { self.studio_ui_visible }
    pub fn any_audio(&self) -> bool {
        self.in_call || self.live_sharing || self.discord_sending || self.studio_ui_visible
    }
    pub fn voice_capture(&self) -> bool { self.in_call || self.studio_ui_visible }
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
        assert_eq!(config.settings.silence_warn_after_ms, 1500);
        assert_eq!(config.slots.len(), 1);
        assert!(config.slot_blacklisted(&config.slots[0]));
        assert_eq!(config.live_strip.gain_db, -6.0);
        assert_eq!(config.live_strip.preamp_percent, 150.0);
        // Missing preampPercent (older profiles) defaults to unity.
        assert_eq!(config.voice_strip.preamp_percent, 100.0);
        assert_eq!(config.live_strip.output_preamp_percent, 25.0);
        assert_eq!(config.voice_strip.output_preamp_percent, 100.0);
        assert_eq!(config.live_bus_preamp_percent, 100.0);
        assert_eq!(config.live_bus_output_preamp_percent, 100.0);
        assert_eq!(config.master_output_preamp_percent, 50.0);
        assert_eq!(config.daw.channel_pair, [2, 3]);
    }

    #[test]
    fn monitor_activity_and_route_gains() {
        let monitor = Activity { studio_ui_visible: true, ..Default::default() };
        assert!(monitor.any_audio() && monitor.voice_capture() && monitor.daw_capture());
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
        // 200% (+6 dB) preamps on both legs would give a loop gain
        // of -24 + 36 = +12 dB (howling). The total must cap at -12.
        let profile = json!({
            "strips": [],
            "buses": [
                {"id":"live-bus","gainDb":12,"preampPercent":200,"outputPreampPercent":200},
                {"id":"mix-bus","gainDb":12,"preampPercent":200,"outputPreampPercent":200}
            ],
            "routes": [
                {"id":"a","fromId":"live-bus","toId":"mix-bus","enabled":true,"gainDb":12},
                {"id":"b","fromId":"mix-bus","toId":"live-bus","enabled":true,"gainDb":12}
            ]
        });
        let config = EngineConfig::from_profile(&profile);
        let gains = config.effective_route_gains();
        // Node tap gain per leg: +6 preamp +12 fader = +18.
        let total = gains[0].unwrap() + gains[1].unwrap() + 36.0;
        assert!(total <= FEEDBACK_LOOP_GAIN_CAP_DB + 0.01, "total={total} gains={gains:?}");
        // Still audible (not muted/disabled) and assignment kept.
        assert!(gains.iter().all(|gain| gain.is_some()));
        // Pre-fader sends do not traverse the fader: only the
        // preamp counts toward the loop total.
        let pre = json!({
            "buses": [
                {"id":"live-bus","gainDb":12,"preampPercent":200},
                {"id":"mix-bus","gainDb":12,"preampPercent":200}
            ],
            "routes": [
                {"id":"a","fromId":"live-bus","toId":"mix-bus","enabled":true,"gainDb":0,"preFader":true},
                {"id":"b","fromId":"mix-bus","toId":"live-bus","enabled":true,"gainDb":0,"preFader":true}
            ]
        });
        let config = EngineConfig::from_profile(&pre);
        let gains = config.effective_route_gains();
        let total = gains[0].unwrap() + gains[1].unwrap() + 12.0; // preamps only
        assert!(total <= FEEDBACK_LOOP_GAIN_CAP_DB + 0.01, "pre total={total}");
        assert!(gains[0].unwrap() > -30.0, "pre-fader cap must not over-attenuate: {gains:?}");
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
        for (tier, cap) in [("high", 30), ("balanced", 20), ("low", 15), ("minimum", 10), ("auto", 15)] {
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
        assert_eq!(config.settings.silence_threshold_db, -120.0);
        assert_eq!(config.settings.meter_fps, 60);
        assert!(config.daw.inputs.len() <= 8);
        assert_eq!(config.own_process_id, None);
    }
}
