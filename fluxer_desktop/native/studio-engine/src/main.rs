// SPDX-License-Identifier: AGPL-3.0-or-later
//! Fluxer Studio native audio engine (separate process).
//!
//! Protocol (see README.md in this crate):
//! - stdin:  JSON-lines commands (configure / activity / open-editor /
//!   ping / shutdown)
//! - stderr: JSON-lines events (ready / levels / silence-warning /
//!   latency / load-failed / plugin-crashed / error / pong)
//! - stdout: binary PCM frames 'FXP1' (bus 0 = voice mono,
//!   bus 1 = live stereo, 48 kHz f32 LE)
//! - `studio-engine scan <path>`: throwaway VST3 scan, JSON to stdout.
//!
//! Power: idle activity stops all capture, unloads every VST3 plugin
//! and drops every built-in insert processor (EQ/compressor/limiter/
//! gate are direct DSP nodes in the same chain, not VST3 modules:
//! no scan, helper, classId or blacklist; load instantly, 0 latency).
//! There is no fixed strip/bus gate; gating is a gate insert.
//! Electron additionally stops this process after the grace period, so
//! idle CPU/memory is zero. Stability first: any plugin/source failure
//! degrades to dry/silence for that path only, never a crash loop.

mod capture;
#[cfg(windows)]
mod capture_windows;
mod config;
mod dsp;
mod vst3;
#[cfg(windows)]
mod vst3_windows;

use capture::{spawn_capture, CaptureHandle, CaptureKind, EventSink, Ring};
use config::{Activity, EngineConfig};
use dsp::{
    apply_preamp, clamp_output, clipped, encode_pcm_frame, mix_strip, peak_db, peak_db_channel, BuiltinKind, BuiltinProcessor, DelayLine,
    SilenceDetector, BLOCK_FRAMES,
};
use std::io::{BufRead, Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use vst3::LoadedPlugin;

struct Shared {
    config: EngineConfig,
    activity: Activity,
    /// Bumped only when capture-relevant fields change, so a fader
    /// tweak never restarts captures or reloads plugins.
    capture_version: u64,
    chain_version: u64,
    capture_key: String,
    chain_key: String,
}

fn capture_key(profile: &serde_json::Value, activity: &Activity) -> String {
    serde_json::json!({
        "mic": profile.get("voiceFx").and_then(|v| v.get("inputDeviceId")),
        "daw": profile.get("dawShare"),
        "own": profile.get("ownProcessId"),
        "voice": activity.voice_capture(),
        "dawCap": activity.daw_capture(),
    })
    .to_string()
}

fn chain_key(profile: &serde_json::Value, activity: &Activity) -> String {
    serde_json::json!({
        "slots": profile.get("voiceFx").and_then(|v| v.get("vst3Slots")),
        "blacklist": profile.get("vst3Blacklist"),
        "voice": activity.voice_capture(),
    })
    .to_string()
}

struct ChainSlot {
    slot_id: String,
    bypassed: bool,
    /// Loaded VST3 instance (None for built-in slots).
    plugin: Option<LoadedPlugin>,
    /// Built-in kind for built-in slots, None for VST3 slots. Kept
    /// even when idle/bypassed so levels can report the slot.
    builtin: Option<BuiltinKind>,
    /// Live built-in processor; Some only while active and not
    /// bypassed (dropped on idle/bypass, like VST3 unload).
    builtin_processor: Option<BuiltinProcessor>,
    failed: bool,
}

impl ChainSlot {
    /// Chain latency contribution: built-ins are exactly 0 samples.
    fn latency_samples(&self) -> u32 {
        match &self.builtin_processor {
            Some(processor) => processor.latency_samples(),
            None => self.plugin.as_ref().map(|p| p.latency_samples).unwrap_or(0),
        }
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("scan") {
        std::process::exit(scan_main(args.get(2).map(String::as_str)));
    }
    if args.get(1).map(String::as_str) == Some("list-audio") {
        // Enumerate WASAPI capture + render endpoints and running
        // processes so outputs/apps can be selected as mixer inputs.
        #[cfg(windows)]
        {
            println!("{}", crate::capture_windows::list_audio_json());
            return;
        }
        #[cfg(not(windows))]
        {
            println!(
                "{}",
                serde_json::json!({"capture": [], "render": [], "processes": [],
                    "error": "audio enumeration is Windows-only in this engine"})
            );
            return;
        }
    }
    serve();
}

fn scan_main(path: Option<&str>) -> i32 {
    let Some(path) = path else {
        eprintln!("usage: studio-engine scan <path-to-vst3>");
        return 2;
    };
    match vst3::scan_plugin(path) {
        Ok(value) => {
            println!("{value}");
            0
        }
        Err(error) => {
            println!("{}", serde_json::json!({"path": path, "error": error, "classes": []}));
            1
        }
    }
}

fn serve() {
    let events: EventSink = Arc::new(|value: serde_json::Value| {
        let stderr = std::io::stderr();
        let mut lock = stderr.lock();
        let _ = writeln!(lock, "{value}");
        let _ = lock.flush();
    });
    let shared = Arc::new(Mutex::new(Shared {
        config: EngineConfig::default(),
        activity: Activity::default(),
        capture_version: 0,
        chain_version: 0,
        capture_key: String::new(),
        chain_key: String::new(),
    }));
    let last_profile: Arc<Mutex<serde_json::Value>> = Arc::new(Mutex::new(serde_json::json!({})));
    let shutdown = Arc::new(AtomicBool::new(false));
    let editor_requests: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));

    events(serde_json::json!({
        "type": "ready",
        "version": env!("CARGO_PKG_VERSION"),
        "platform": if cfg!(windows) { "windows" } else { "unsupported" },
    }));

    let audio = {
        let shared = shared.clone();
        let events = events.clone();
        let shutdown = shutdown.clone();
        let editor_requests = editor_requests.clone();
        std::thread::Builder::new()
            .name("studio-audio".into())
            .spawn(move || audio_loop(shared, events, shutdown, editor_requests))
            .expect("spawn audio thread")
    };

    let stdin = std::io::stdin();
    let mut lines = stdin.lock().lines();
    while let Some(Ok(line)) = lines.next() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(command) = serde_json::from_str::<serde_json::Value>(line) else {
            events(serde_json::json!({"type": "error", "message": "invalid JSON command"}));
            continue;
        };
        match command.get("type").and_then(|v| v.as_str()) {
            Some("configure") => {
                if let Some(profile) = command.get("profile") {
                    *last_profile.lock().unwrap() = profile.clone();
                    let mut guard = shared.lock().unwrap();
                    guard.config = EngineConfig::from_profile(profile);
                    let cap = capture_key(profile, &guard.activity);
                    if cap != guard.capture_key {
                        guard.capture_key = cap;
                        guard.capture_version += 1;
                    }
                    let chain = chain_key(profile, &guard.activity);
                    if chain != guard.chain_key {
                        guard.chain_key = chain;
                        guard.chain_version += 1;
                    }
                }
            }
            Some("activity") => {
                let profile = last_profile.lock().unwrap().clone();
                let mut guard = shared.lock().unwrap();
                guard.activity = Activity::from_value(&command);
                let cap = capture_key(&profile, &guard.activity);
                if cap != guard.capture_key {
                    guard.capture_key = cap;
                    guard.capture_version += 1;
                }
                let chain = chain_key(&profile, &guard.activity);
                if chain != guard.chain_key {
                    guard.chain_key = chain;
                    guard.chain_version += 1;
                }
            }
            Some("open-editor") => {
                if let Some(slot_id) = command.get("slotId").and_then(|v| v.as_str()) {
                    { let mut queue = editor_requests.lock().unwrap(); if queue.len() < 16 { queue.push(slot_id.to_string()); } }
                }
            }
            Some("ping") => events(serde_json::json!({"type": "pong"})),
            Some("shutdown") => break,
            other => {
                events(serde_json::json!({
                    "type": "error",
                    "message": format!("unknown command: {other:?}"),
                }));
            }
        }
    }
    // stdin closed (Electron died) or shutdown: exit cleanly, never orphan.
    shutdown.store(true, Ordering::SeqCst);
    let _ = audio.join();
}

struct Captures {
    mic: Option<CaptureHandle>,
    /// One capture per selected DAW/app input, each with its own ring;
    /// the audio loop sums them into the live bus.
    daw: Vec<(CaptureHandle, Arc<Ring>)>,
    generation: u64,
}

impl Captures {
    fn stop_all(&mut self) {
        if let Some(handle) = self.mic.take() {
            handle.stop();
        }
        for (handle, _) in self.daw.drain(..) {
            handle.stop();
        }
    }
}

fn audio_loop(
    shared: Arc<Mutex<Shared>>,
    events: EventSink,
    shutdown: Arc<AtomicBool>,
    editor_requests: Arc<Mutex<Vec<String>>>,
) {
    let mic_ring = Arc::new(Ring::new(48_000));
    let mut captures = Captures { mic: None, daw: Vec::new(), generation: u64::MAX };
    let mut chain: Vec<ChainSlot> = Vec::new();
    let mut chain_version = u64::MAX;
    let mut silence = SilenceDetector::new(-70.0, 3000);
    let mut silence_warned = false;
    let mut live_delay = DelayLine::new(48_000);
    let voice_seq = AtomicU64::new(0);
    let live_seq = AtomicU64::new(0);
    let stdout = std::io::stdout();
    let started = std::time::Instant::now();
    let mut last_levels_ms = 0u64;
    let mut next_tick = std::time::Instant::now();

    while !shutdown.load(Ordering::SeqCst) {
        let (config, activity, capture_version, chain_version_now) = {
            let guard = shared.lock().unwrap();
            (
                guard.config.clone(),
                guard.activity,
                guard.capture_version,
                guard.chain_version,
            )
        };

        // (Re)build captures + chain when config/activity changes.
        if capture_version != captures.generation {
            captures.generation = capture_version;
            captures.stop_all();
            mic_ring.clear();
            silence.configure(config.settings.silence_threshold_db, config.settings.silence_warn_after_ms);
            if activity.voice_capture() {
                captures.mic = Some(spawn_capture(
                    CaptureKind::Endpoint {
                        device_id: config.mic_device_id.clone(),
                        channel_pair_start: 0,
                    },
                    mic_ring.clone(),
                    events.clone(),
                    "voice-mic",
                ));
            }
            if activity.daw_capture() {
                for kind in daw_capture_kinds(&config, &events) {
                    let ring = Arc::new(Ring::new(48_000));
                    let handle = spawn_capture(kind, ring.clone(), events.clone(), "daw-share");
                    captures.daw.push((handle, ring));
                }
            }
        }
        if chain_version_now != chain_version {
            chain_version = chain_version_now;
            chain = rebuild_chain(
                &config,
                activity.voice_capture(),
                &events,
                std::mem::take(&mut chain),
            );
            // Built-in slots contribute exactly 0 samples.
            let total_latency: u32 = chain.iter().map(|slot| slot.latency_samples()).sum();
            events(serde_json::json!({
                "type": "latency",
                "totalSamples": total_latency,
                "totalMs": total_latency as f64 * 1000.0 / 48_000.0,
                "slots": chain.iter().map(|slot| serde_json::json!({
                    "slotId": slot.slot_id,
                    "latencySamples": slot.latency_samples(),
                    "failed": slot.failed,
                })).collect::<Vec<_>>(),
            }));
            // Compensate live bus against plugin-chain latency + user offset.
            let compensation = total_latency as usize
                + (config.settings.latency_compensation_ms.max(0.0) * 48.0) as usize;
            live_delay.set_delay_frames(compensation);
            silence.configure(
                config.settings.silence_threshold_db,
                config.settings.silence_warn_after_ms,
            );
        }

        // Editor requests (floating windows owned by this process).
        let requests: Vec<String> = editor_requests.lock().unwrap().drain(..).collect();
        for slot_id in requests {
            // Built-ins have no floating editor; their parameters are
            // edited in the settings UI. Report that, never crash.
            if let Some(slot_config) = config.slots.iter().find(|slot| slot.id == slot_id) {
                if slot_config.builtin_kind.is_some() {
                    let name = if slot_config.name.is_empty() {
                        slot_id.as_str()
                    } else {
                        slot_config.name.as_str()
                    };
                    events(serde_json::json!({
                        "type": "error",
                        "slotId": slot_id,
                        "message": format!(
                            "内蔵プラグイン「{name}」の編集は設定UI（スタジオタブ）で行ってください (builtin editor is in the settings UI)"
                        ),
                    }));
                    continue;
                }
            }
            match chain.iter_mut().find(|slot| slot.slot_id == slot_id) {
                Some(slot) => {
                    // Editor opened while idle: load on demand so the
                    // editor works without a call (unloaded again on
                    // next activity/config rebuild).
                    if slot.plugin.is_none() {
                        if let Some(slot_config) =
                            config.slots.iter().find(|candidate| candidate.id == slot_id)
                        {
                            if slot_config.enabled && !config.slot_blacklisted(slot_config) {
                                match vst3::load_plugin(slot_config) {
                                    Ok(plugin) => {
                                        slot.plugin = Some(plugin);
                                        slot.failed = false;
                                    }
                                    Err(error) => events(serde_json::json!({
                                        "type": "load-failed",
                                        "slotId": slot_id,
                                        "reason": error,
                                    })),
                                }
                            }
                        }
                    }
                    match slot.plugin.as_mut() {
                    Some(plugin) => {
                        if let Err(error) = plugin.open_editor() {
                            events(serde_json::json!({
                                "type": "error",
                                "message": format!("editor for {slot_id}: {error}"),
                            }));
                        }
                    }
                    None => events(serde_json::json!({
                        "type": "error",
                        "message": format!("editor for {slot_id}: plugin not loaded (bypassed/blacklisted)"),
                    })),
                    }
                }
                None => events(serde_json::json!({
                    "type": "error",
                    "message": format!("editor for unknown slot {slot_id}"),
                })),
            }
        }

        if !activity.any_audio() {
            // Idle: no capture threads (stopped above), plugins unloaded
            // by rebuild_chain, no PCM. Sleep cheaply.
            std::thread::sleep(std::time::Duration::from_millis(50));
            next_tick = std::time::Instant::now();
            continue;
        }

        // 10 ms tick.
        next_tick += std::time::Duration::from_millis(10);
        let now = std::time::Instant::now();
        if next_tick > now {
            std::thread::sleep(next_tick - now);
        } else {
            next_tick = now;
        }
        let now_ms = started.elapsed().as_millis() as u64;

        let mut frame_bytes: Vec<u8> = Vec::with_capacity(8192);

        // Voice path: mic -> input preamp -> insert chain
        // (built-in EQ/compressor/limiter/gate and VST3 mixed in
        // slot order) -> mute/fader (mix_strip) -> strip output
        // preamp -> master output preamp -> mono output. Send tap
        // points are defined in the project docs, not modelled
        // in-engine; no fixed gate sits on this path.
        let mut voice_level_db = -120.0f32;
        let mut voice_clip = false;
        let mut live_clip = false;
        let mut source_levels: Vec<serde_json::Value> = Vec::new();
        if activity.voice_capture() {
            let mut block = vec![0.0f32; BLOCK_FRAMES * 2];
            mic_ring.pull(&mut block);
            // Source meter tap: raw input, before preamp/inserts/fader,
            // so the strip meter moves when the source sounds even if
            // muted or unrouted (state says why it is not heard).
            let src_left = peak_db_channel(&block, 0);
            let src_right = peak_db_channel(&block, 1);
            let src_clip = clipped(&block);
            apply_preamp(&mut block, config.voice_strip.preamp_percent);
            for slot in chain.iter_mut() {
                if slot.bypassed {
                    continue;
                }
                if let Some(processor) = slot.builtin_processor.as_mut() {
                    // Built-ins cannot fail; no crash/blacklist path.
                    processor.process(&mut block);
                    continue;
                }
                if let Some(plugin) = slot.plugin.as_mut() {
                    if !plugin.process(&mut block) && !slot.failed {
                        slot.failed = true;
                        events(serde_json::json!({
                            "type": "plugin-crashed",
                            "slotId": slot.slot_id,
                            "reason": "process() failed; slot bypassed, call continues dry",
                        }));
                        slot.plugin = None;
                    }
                }
            }
            let mut mixed = vec![0.0f32; BLOCK_FRAMES * 2];
            // Solo-in-place is per destination: voice and live are
            // separate destinations, soloing one never mutes the other.
            mix_strip(&config.voice_strip, config.voice_strip.solo, &block, &mut mixed);
            apply_preamp(&mut mixed, config.voice_strip.output_preamp_percent);
            apply_preamp(&mut mixed, config.master_output_preamp_percent);
            let voice_route = config.route_gain("voice-mic", "fluxer-voice");
            match voice_route {
                Some(gain_db) => { let g = dsp::db_to_gain(gain_db); for x in mixed.iter_mut() { *x = dsp::sanitize(*x * g); } }
                None => mixed.fill(0.0),
            }
            clamp_output(&mut mixed);
            source_levels.push(serde_json::json!({"sourceId":"voice-mic","leftDb":src_left,"rightDb":src_right,"clip":src_clip,"state": if voice_route.is_none() {"unrouted"} else if config.voice_strip.muted {"muted"} else if src_left.max(src_right) > -70.0 {"signal"} else {"silent"}}));
            let mono: Vec<f32> = mixed
                .chunks_exact(2)
                .map(|frame| (frame[0] + frame[1]) * 0.5)
                .collect();
            // Meter the published mono signal, not the stereo sum:
            // anti-phase stereo is silent in mono and must read so.
            voice_clip = mono.iter().any(|x| x.abs() >= 1.0);
            voice_level_db = mono
                .iter()
                .fold(0.0f32, |peak, x| peak.max(x.abs()))
                .max(1e-6)
                .log10()
                * 20.0;
            encode_pcm_frame(0, 1, voice_seq.fetch_add(1, Ordering::SeqCst) as u32, &mono, &mut frame_bytes);
        }

        // Live path: DAW/app capture -> input preamp -> mute/fader
        // (mix_strip) -> strip output preamp -> live bus input
        // preamp -> bus mute/fader -> bus output preamp -> master
        // output preamp -> delay -> stereo. No fixed gate on the
        // strip or bus.
        // (Silence detection above observes the raw input, before the preamp.)
        let mut live_left_db = -120.0f32;
        let mut live_right_db = -120.0f32;
        if activity.daw_capture() {
            let mut block = vec![0.0f32; BLOCK_FRAMES * 2];
            let mut raw_block = vec![0.0f32; BLOCK_FRAMES * 2];
            {
                let mut part = vec![0.0f32; BLOCK_FRAMES * 2];
                for (index, (_, ring)) in captures.daw.iter().enumerate() {
                    ring.pull(&mut part);
                    let source_id = if index == 0 { "daw-share".to_string() } else { format!("daw-share-{}", index + 1) };
                    // Source meter tap: raw capture, before route gain,
                    // preamp and fader (same tap as the voice source).
                    let left = peak_db_channel(&part, 0);
                    let right = peak_db_channel(&part, 1);
                    let route = config.route_gain(&source_id, "live-bus");
                    source_levels.push(serde_json::json!({"sourceId":source_id,"leftDb":left,"rightDb":right,"clip":clipped(&part),"state": if route.is_none() {"unrouted"} else if config.live_strip.muted || config.live_bus_muted {"muted"} else if left.max(right) > -70.0 {"signal"} else {"silent"}}));
                    for (dst, src) in raw_block.iter_mut().zip(part.iter()) {
                        *dst = dsp::sanitize(*dst + *src);
                    }
                    if let Some(gain_db) = route {
                        let g = dsp::db_to_gain(gain_db);
                        for (dst, src) in block.iter_mut().zip(part.iter()) {
                            *dst = dsp::sanitize(*dst + *src * g);
                        }
                    }
                }
                if captures.daw.is_empty() {
                    source_levels.push(serde_json::json!({"sourceId":"daw-share","leftDb":-120.0,"rightDb":-120.0,"clip":false,"state":"no-input"}));
                }
            }
            if config.settings.silence_warning_enabled {
                // Raw input tap: muted/unrouted must not fake ASIO silence.
                let warning = !captures.daw.is_empty() && silence.observe(&raw_block, now_ms);
                if warning != silence_warned {
                    silence_warned = warning;
                    events(serde_json::json!({
                        "type": "silence-warning",
                        "source": "daw-share",
                        "silent": warning,
                        "message": if warning {
                            "入力が無音です。DAWがASIO出力の場合、WASAPIループバックでは取得できません。オーディオインターフェースのループバック入力ペアを選択してください。"
                        } else {
                            "DAW入力の音声を検出しました。"
                        },
                    }));
                }
            } else if silence_warned {
                silence_warned = false;
                events(serde_json::json!({"type": "silence-warning", "source": "daw-share", "silent": false, "message": "無音警告は無効です。"}));
            }
            apply_preamp(&mut block, config.live_strip.preamp_percent);
            let mut mixed = vec![0.0f32; BLOCK_FRAMES * 2];
            mix_strip(&config.live_strip, config.live_strip.solo, &block, &mut mixed);
            apply_preamp(&mut mixed, config.live_strip.output_preamp_percent);
            apply_preamp(&mut mixed, config.live_bus_preamp_percent);
            if config.live_bus_muted {
                mixed.fill(0.0);
            } else {
                let gain = dsp::db_to_gain(config.live_bus_gain_db);
                for sample in mixed.iter_mut() {
                    *sample = dsp::sanitize(*sample * gain);
                }
            }
            apply_preamp(&mut mixed, config.live_bus_output_preamp_percent);
            apply_preamp(&mut mixed, config.master_output_preamp_percent);
            // Destination route gain reaches the audio path. Voice and
            // live are separate PCM buses; Fluxer Live and Discord share
            // the live bus, so when both are routed the Fluxer Live gain
            // applies to the shared bus and Discord adds its own trim in
            // Electron (documented limitation, never silent).
            let dest_gain = config
                .route_gain("live-bus", "fluxer-live")
                .or_else(|| config.route_gain("live-bus", "discord-bot"));
            match dest_gain {
                Some(gain_db) => {
                    let g = dsp::db_to_gain(gain_db);
                    for x in mixed.iter_mut() { *x = dsp::sanitize(*x * g); }
                }
                None => mixed.fill(0.0),
            }
            live_delay.process(&mut mixed);
            live_clip = clipped(&mixed);
            clamp_output(&mut mixed);
            // Bus meter tap: final live output after route gain/delay.
            live_left_db = peak_db_channel(&mixed, 0);
            live_right_db = peak_db_channel(&mixed, 1);
            encode_pcm_frame(1, 2, live_seq.fetch_add(1, Ordering::SeqCst) as u32, &mixed, &mut frame_bytes);
        }

        if !frame_bytes.is_empty() {
            let mut lock = stdout.lock();
            if lock.write_all(&frame_bytes).is_err() || lock.flush().is_err() {
                break; // Electron gone.
            }
        }

        let meter_interval = if config.settings.meter_fps == 0 {
            u64::MAX
        } else {
            1000 / config.settings.meter_fps.max(1) as u64
        };
        if activity.studio_ui_visible && now_ms.saturating_sub(last_levels_ms) >= meter_interval {
            last_levels_ms = now_ms;
            events(serde_json::json!({
                "type": "levels",
                "voiceDb": voice_level_db,
                "liveLeftDb": live_left_db,
                "liveRightDb": live_right_db,
                "voiceClip": voice_clip,
                "liveClip": live_clip,
                "sources": source_levels,
                // Gain reduction, upward lift and clip for
                // built-in slots only (0 / false while idle or
                // bypassed; upwardGainDb is 0 except limiter).
                "builtinGr": chain.iter()
                    .filter(|slot| slot.builtin.is_some())
                    .map(|slot| serde_json::json!({
                        "slotId": slot.slot_id,
                        "grDb": slot.builtin_processor.as_ref()
                            .map(|p| p.gain_reduction_db()).unwrap_or(0.0),
                        "upwardGainDb": slot.builtin_processor.as_ref()
                            .map(|p| p.upward_gain_db()).unwrap_or(0.0),
                        "clip": slot.builtin_processor.as_ref()
                            .map(|p| p.clip()).unwrap_or(false),
                    }))
                    .collect::<Vec<_>>(),
            }));
        }
    }
    captures.stop_all();
    // Dropping chain unloads plugins before exit.
    drop(chain);
}

fn daw_capture_kinds(config: &EngineConfig, events: &EventSink) -> Vec<CaptureKind> {
    // Selected inputs across all three groups; fall back to the primary
    // dawShare fields for profiles saved before multi-group selection.
    let inputs: Vec<(String, Option<String>, Option<u32>)> = if config.daw.inputs.is_empty() {
        vec![(
            config.daw.input_kind.clone(),
            config.daw.device_id.clone(),
            config.daw.target_process_id,
        )]
    } else {
        config
            .daw
            .inputs
            .iter()
            .map(|input| (input.input_kind.clone(), input.device_id.clone(), input.target_process_id))
            .collect()
    };
    let mut kinds = Vec::new();
    for (input_kind, device_id, target_process_id) in inputs {
        let kind = match input_kind.as_str() {
            // IF loopback pair / hardware loopback: plain WASAPI capture.
            "asio-loopback" | "hardware-loopback" => Some(CaptureKind::Endpoint {
                device_id,
                channel_pair_start: config.daw.channel_pair[0],
            }),
            // Output device taken as input via render loopback.
            "wasapi-loopback" => Some(CaptureKind::RenderLoopback { device_id }),
            "wasapi-process-loopback" => match target_process_id {
                Some(target) if Some(target) != config.own_process_id => {
                    Some(CaptureKind::ProcessLoopback { target_process_id: target, exclude_tree: false })
                }
                Some(_) => {
                    events(serde_json::json!({
                        "type": "error",
                        "message": "process loopback target is Fluxer itself; refusing (echo prevention)",
                    }));
                    None
                }
                None => {
                    // Never pretend: no target app selected means no capture.
                    events(serde_json::json!({
                        "type": "error",
                        "message": "アプリ出力が選択されていません。「アプリ出力」でDAWアプリを選んでください。",
                    }));
                    None
                }
            },
            "virtual-device" => {
                events(serde_json::json!({
                    "type": "error",
                    "message": "virtual audio devices are unsupported; use IF loopback pair or process loopback",
                }));
                None
            }
            other => {
                events(serde_json::json!({
                    "type": "error",
                    "message": format!("DAW input kind '{other}' not supported by Windows engine"),
                }));
                None
            }
        };
        if let Some(kind) = kind {
            kinds.push(kind);
        }
    }
    kinds
}
/// Rebuild the insert chain (VST3 + built-in, same slots, max 16).
/// `old` is the previous chain. Reorder preserves built-in state:
/// a still-active built-in slot reuses its processor matched by
/// slot id (not position), with parameter changes smoothed.
/// VST3 slots are not preserved across a rebuild: they unload and
/// reload (state restored from the slot's saved state by the
/// loader), which is why built-in tweaks/reorders are seamless
/// and VST3 ones may click. Everything else in `old` is dropped
/// here. Total chain latency is recalculated and reported by the
/// caller after every rebuild (built-ins contribute 0).
fn rebuild_chain(
    config: &EngineConfig,
    active: bool,
    events: &EventSink,
    mut old: Vec<ChainSlot>,
) -> Vec<ChainSlot> {
    if !active {
        // Idle: every slot bypassed, VST3 unloaded and built-in
        // processors dropped (memory returned, zero idle cost).
        drop(old);
        return config
            .slots
            .iter()
            .take(16)
            .map(|slot| ChainSlot {
                slot_id: slot.id.clone(),
                bypassed: true,
                plugin: None,
                builtin: slot.builtin_kind,
                builtin_processor: None,
                failed: false,
            })
            .collect();
    }
    config
        .slots
        .iter()
        .take(16)
        .map(|slot| {
            let base = ChainSlot {
                slot_id: slot.id.clone(),
                bypassed: true,
                plugin: None,
                builtin: slot.builtin_kind,
                builtin_processor: None,
                failed: false,
            };
            if !slot.enabled || slot.bypassed {
                return base;
            }
            if let (Some(kind), Some(params)) = (slot.builtin_kind, &slot.builtin_params) {
                // Built-in direct DSP node: instant load, no scan,
                // helper, classId or blacklist, never fails. Reuse
                // the previous processor matched by slot id when
                // the kind matches, so reordering and tweaks keep
                // state and smooth instead of resetting.
                let reused = old
                    .iter()
                    .position(|candidate| {
                        candidate.slot_id == slot.id
                            && candidate
                                .builtin_processor
                                .as_ref()
                                .is_some_and(|processor| processor.kind() == kind)
                    })
                    .and_then(|index| old.swap_remove(index).builtin_processor);
                let mut processor = match reused {
                    Some(mut processor) => {
                        processor.set_params(params);
                        processor
                    }
                    None => BuiltinProcessor::new(*params),
                };
                processor.set_bypassed(false);
                return ChainSlot {
                    bypassed: false,
                    builtin_processor: Some(processor),
                    ..base
                };
            }
            if config.slot_blacklisted(slot) {
                return base;
            }
            match vst3::load_plugin(slot) {
                Ok(plugin) => ChainSlot { bypassed: false, plugin: Some(plugin), ..base },
                Err(error) => {
                    events(serde_json::json!({
                        "type": "load-failed",
                        "slotId": slot.id,
                        "reason": error,
                    }));
                    ChainSlot { failed: true, ..base }
                }
            }
        })
        .collect()
}

// Keep Read in scope for stdin lock lines on all platforms.
#[allow(dead_code)]
fn _unused_read<R: Read>(_: R) {}
