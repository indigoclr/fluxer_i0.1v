// SPDX-License-Identifier: AGPL-3.0-or-later
// GUI subsystem on Windows: this process owns VST3 editor windows and
// vendor authorization popups. A console-subsystem engine spawned
// with windowsHide (STARTF_USESHOWWINDOW + SW_HIDE) has that SW_HIDE
// applied to its first ShowWindow, so editor windows were created
// but never became visible. GUI subsystem = no console window ever,
// stdio pipes (stdin commands / stderr events / stdout PCM) still
// work exactly as before.
#![cfg_attr(windows, windows_subsystem = "windows")]
//! Fluxer Studio native audio engine (separate process).
//!
//! Protocol (see README.md in this crate):
//! - stdin:  JSON-lines commands (configure / activity / open-editor /
//!   ping / shutdown)
//! - stderr: JSON-lines events (ready / levels / silence-warning /
//!   latency / latency-diagnostics / load-failed / plugin-loaded /
//!   editor-opened / editor-closed / editor-failed / plugin-loading /
//!   editor-opening / plugin-state / error / pong)
//! - stdout: binary PCM frames 'FXP1' (bus 1 = Master OUT
//!   stereo, the one transmitted signal; also the local
//!   Monitor playback and mic-test return signal), bus 2 =
//!   direct share audio stereo (bypasses mixer routing/master),
//!   bus 253 = Discord stereo (same Master OUT), 48 kHz f32
//!   LE). There is no Voice/Mix split bus and no Monitor cue /
//!   mic-test bus: both listen to Master OUT (bus 1) itself.
//! - `studio-engine scan <path>`: throwaway VST3 scan, JSON to stdout.
//!
//! Power: idle activity stops all capture, unloads every VST3 plugin
//! and drops every built-in insert processor (EQ/compressor/limiter/
//! gate/gain are direct DSP nodes in the same chain, not VST3 modules:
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
mod graph;
mod vst3;
#[cfg(windows)]
mod vst3_windows;

use capture::{
    spawn_capture, CaptureHandle, CaptureKind, EventSink, Ring, CAPTURE_RING_CAPACITY_FRAMES,
};
use config::{validate_process_loopback_target, Activity, EngineConfig};
use dsp::{
    apply_preamp, clamp_output, clipped, encode_pcm_frame, peak_db_channel, BuiltinKind, BuiltinProcessor, DelayLine,
    SilenceDetector, BLOCK_FRAMES,
};
use graph::MixerGraph;
use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use vst3::LoadedPlugin;

struct Shared {
    // Arc: the audio loop takes a snapshot every 5 ms block;
    // cloning the whole config there was pure overhead.
    config: Arc<EngineConfig>,
    activity: Activity,
    /// Bumped only when capture-relevant fields change, so a fader
    /// tweak never restarts captures or reloads plugins.
    capture_version: u64,
    chain_version: u64,
    capture_key: String,
    chain_key: String,
}

fn capture_key(
    profile: &serde_json::Value,
    voice_needed: bool,
    mixer_input_ids: &[String],
    audio_share_needed: bool,
) -> String {
    // Mixer input selections live on sources[] kind
    // 'mixer-input'; a legacy dawShare selection is included so
    // an unmigrated profile still rebuilds captures when it
    // changes (the engine synthesizes input-1... from it).
    let mixer_sources: Vec<&serde_json::Value> = profile
        .get("sources")
        .and_then(|v| v.as_array())
        .map(|sources| {
            sources
                .iter()
                .filter(|source| {
                    source.get("kind").and_then(|v| v.as_str()) == Some("mixer-input")
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    serde_json::json!({
        "mic": profile.get("voiceFx").and_then(|v| v.get("inputDeviceId")),
        "mixerInputs": mixer_sources,
        "legacyMixerInputs": profile.get("dawShare"),
        // Designated audio-share output: re-designating it (or
        // toggling audio share) rebuilds only captures.
        "audioShareEnabled": profile.get("settings").and_then(|v| v.get("audioShareEnabled")),
        "audioShareOutput": profile.get("settings").and_then(|v| v.get("audioShareOutput")),
        "own": profile.get("ownProcessId"),
        "voice": voice_needed,
        "mixerInputCap": mixer_input_ids,
        "audioShareCap": audio_share_needed,
        "inactive": profile.get("strips").and_then(|v| v.as_array()).map(|a| a.iter().map(|st| serde_json::json!([st.get("sourceId"), st.get("inactive").cloned().unwrap_or(serde_json::Value::Bool(false))])).collect::<Vec<_>>()),
    })
    .to_string()
}

/// Structural identity of one insert slot for chain rebuilds.
/// Only fields that require (re)creating or unloading a processor
/// belong here: identity/order, module, enabled, built-in kind.
/// Deliberately excluded, because they apply live without touching
/// instances (see sync_chain_live) or are display/persistence data:
/// name, stateBase64 (editor owns live state; profile state applies
/// at load), builtinParams (knob drags), bypassed and whole-chain
/// bypass (live flag sync). Including the whole slot JSON made
/// every knob tick / rename / state save rebuild both chains.
fn chain_slot_key(slot: &serde_json::Value) -> serde_json::Value {
    serde_json::json!([
        slot.get("id"),
        slot.get("path"),
        slot.get("classId"),
        slot.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true),
        slot.get("builtinKind"),
    ])
}

fn chain_slots_key(slots: Option<&serde_json::Value>, capacity: usize) -> Vec<serde_json::Value> {
    // Mirror parse_slots exactly: capacity counts wells BEFORE
    // empty placeholders are removed, so a slot past the last
    // well (master F) neither loads nor triggers a rebuild.
    slots
        .and_then(|v| v.as_array())
        .map(|array| {
            array
                .iter()
                .take(capacity)
                .filter(|slot| slot.get("empty").and_then(|v| v.as_bool()) != Some(true))
                .map(chain_slot_key)
                .collect()
        })
        .unwrap_or_default()
}

fn chain_key(profile: &serde_json::Value, voice_needed: bool, master_needed: bool) -> String {
    // Blacklist matching is case-insensitive and order-free, so the
    // key is too: reordering entries never rebuilds.
    let mut blacklist: Vec<String> = profile
        .get("vst3Blacklist")
        .and_then(|v| v.as_array())
        .map(|array| {
            array
                .iter()
                .filter_map(|entry| entry.as_str().map(|entry| entry.to_lowercase()))
                .collect()
        })
        .unwrap_or_default();
    blacklist.sort();
    blacklist.dedup();
    // Gate 3 node chains: additional-input strips (never the
    // fixed strip) and buses. Legacy Master inserts are
    // preserved profile data only: they neither rebuild nor
    // sound, so they are deliberately absent from the key.
    let node_slots: Vec<serde_json::Value> = profile
        .get("strips")
        .and_then(|v| v.as_array())
        .map(|strips| {
            strips
                .iter()
                .filter(|strip| {
                    strip.get("sourceId").and_then(|v| v.as_str()) != Some("voice-mic")
                })
                .map(|strip| {
                    serde_json::json!([
                        strip.get("sourceId"),
                        chain_slots_key(strip.get("inserts"), config::TRACK_INSERT_CAPACITY),
                    ])
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default()
        .into_iter()
        .chain(
            profile
                .get("buses")
                .and_then(|v| v.as_array())
                .map(|buses| {
                    buses
                        .iter()
                        .map(|bus| {
                            serde_json::json!([
                                bus.get("id"),
                                chain_slots_key(bus.get("inserts"), config::TRACK_INSERT_CAPACITY),
                            ])
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default(),
        )
        .collect();
    serde_json::json!({
        "slots": chain_slots_key(profile.get("voiceFx").and_then(|v| v.get("vst3Slots")), 16),
        "blacklist": blacklist,
        "nodeSlots": node_slots,
        "master": master_needed,
        "voice": voice_needed,
        "voiceInactive": profile.get("strips").and_then(|v| v.as_array()).and_then(|a| a.iter().find(|st| st.get("sourceId").and_then(|x| x.as_str()) == Some("voice-mic"))).and_then(|st| st.get("inactive")).cloned(),
    })
    .to_string()
}

struct ChainSlot {
    slot_id: String,
    /// path|classId identity for VST3 instance reuse across rebuilds.
    signature: String,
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
    /// Load failure / crash isolation: this track sounds
    /// silence (never dry) unless manually bypassed.
    fault: bool,
    /// User-configured bypass (manual bypass is not a fault
    /// and passes dry by choice).
    configured_bypassed: bool,
    /// Wet/dry diagnostics for the last processed block: peak dB
    /// before/after this slot and whether process() actually ran.
    /// Lets the UI prove an external plug-in is in the path (or
    /// show bypassed/failed/not-loaded instead of silent dry).
    diag_in_db: f32,
    diag_out_db: f32,
    diag_processed: bool,
    /// Built-in editor meter peaks held since the last levels
    /// report, so a transient between reports (low-spec tiers
    /// report at 10-30 fps) is never lost; the renderer then
    /// interpolates to display rate. Display only: holding these
    /// values never touches the audio path.
    held_builtin_gr_db: f32,
    held_builtin_clip: bool,
    held_builtin_in_db: f32,
    held_builtin_out_db: f32,
    held_builtin_gate_open: Option<bool>,
    /// Consecutive process() failures and the dry cooldown
    /// before the next retry; repeated failure requests a
    /// chain rebuild (fresh instance) instead of staying dry
    /// until an unrelated structural edit.
    process_failures: u32,
    process_cooldown_blocks: u32,
    needs_rebuild: bool,
}

fn slot_signature(slot: &config::SlotConfig) -> String {
    format!("{}|{}", slot.path, slot.class_id.as_deref().unwrap_or(""))
}

/// Position of an editor-addressable slot in a chain. Config slots
/// are already empty-placeholder-free; only the first `capacity`
/// occupied inserts exist (16 per displayed track).
fn editor_slot_position(slots: &[config::SlotConfig], capacity: usize, slot_id: &str) -> Option<usize> {
    slots.iter().take(capacity).position(|slot| slot.id == slot_id)
}

/// Ensure a config-known slot exists in the live chain.
///
/// Editor requests can arrive in the same tick as the configure
/// that inserted/re-pointed the slot, before the audio loop has
/// rebuilt the chain. The old code then reported
/// `unknown-slot` for a perfectly valid mixer slot.
/// Insert a dry placeholder at the configured position instead;
/// the normal editor path preloads it and retries, and the next
/// rebuild preserves/replaces it by slot id + signature.
fn ensure_editor_chain_slot(
    chain: &mut Vec<ChainSlot>,
    slots: &[config::SlotConfig],
    capacity: usize,
    slot_id: &str,
) -> bool {
    if chain.iter().any(|slot| slot.slot_id == slot_id) {
        return true;
    }
    let Some(position) = editor_slot_position(slots, capacity, slot_id) else {
        return false;
    };
    let slot = &slots[position];
    let insert_at = position.min(chain.len());
    chain.insert(insert_at, ChainSlot {
        slot_id: slot.id.clone(),
        signature: slot_signature(slot),
        // Config bypass, not hard-coded true: a placeholder that
        // later receives its plug-in via the editor path must not
        // stay bypassed (dry) forever.
        bypassed: slot.bypassed,
        plugin: None,
        builtin: slot.builtin_kind,
        builtin_processor: None,
        failed: false,
        fault: false,
        configured_bypassed: slot.bypassed,
        diag_in_db: -120.0,
        diag_out_db: -120.0,
        diag_processed: false,
        held_builtin_gr_db: 0.0,
        held_builtin_clip: false,
        held_builtin_in_db: -120.0,
        held_builtin_out_db: -120.0,
        held_builtin_gate_open: None,
        process_failures: 0,
        process_cooldown_blocks: 0,
        needs_rebuild: false,
    });
    true
}

/// Master is meter-only in the redesign: no plug-in mechanism,
/// no operable fader, no hidden gain/mute. The pre-master union
/// is Master OUT exactly as summed (global mute/PTT gate it
/// once afterwards). Legacy Master inserts/gain/mute in a
/// profile are preserved data and never applied here, even if
/// an unprojected profile reaches the engine.
fn apply_master_stage(
    _master_chain: &mut [ChainSlot],
    _buffer: &mut [f32],
    _config: &EngineConfig,
    _meters_visible: bool,
    _events: &EventSink,
) {
}

/// Mark slots whose external instance is still loading (preload
/// pending) as not failed: the immediate rebuild leaves them dry
/// placeholders, and reporting them failed while a slow/licensing
/// plug-in loads would mislead the UI into a load error.
fn mark_preload_loading(
    chain: &mut [ChainSlot],
    chain_key: &str,
    needed: &[(String, config::SlotConfig)],
) {
    for slot in chain.iter_mut() {
        if needed
            .iter()
            .any(|(key, _)| key == &preload_key(chain_key, &slot.slot_id))
        {
            slot.failed = false;
            slot.fault = false;
        }
    }
}

/// Mark requested preload slots failed when the preload itself
/// died (thread spawn failure / preload thread terminated):
/// otherwise they would stay dry "loading" forever with no error.
fn mark_preload_failed(
    chain: &mut Vec<ChainSlot>,
    master_chain: &mut Vec<ChainSlot>,
    node_chains: &mut NodeChains,
    requested_keys: &[String],
    events: &EventSink,
    reason: &str,
) {
    let mut reported: Vec<String> = Vec::new();
    for key in requested_keys {
        let (chain_key, slot_id) = parse_preload_key(key);
        let target: Option<&mut Vec<ChainSlot>> = match chain_key.as_str() {
            "voice" => Some(&mut *chain),
            "master" => Some(&mut *master_chain),
            node_id => node_chains.get_mut(node_id),
        };
        if let Some(slot) = target.and_then(|live| {
            live.iter_mut()
                .find(|slot| slot.slot_id == slot_id && slot.plugin.is_none())
        }) {
            slot.failed = true;
            slot.fault = true;
        }
        if !reported.contains(&slot_id) {
            reported.push(slot_id.clone());
            events(serde_json::json!({
                "type": "load-failed",
                "slotId": slot_id,
                "reason": reason,
            }));
        }
    }
}

/// Post-master send gate: call mute AND push-to-talk, OR-ed.
/// Both sit behind the single master stage (mute/fader ->
/// inserts A-E), so the whole Master OUT is gated once for
/// every listener (Fluxer track, Discord, local Monitor
/// playback, mic test) — this supersedes the old pre-master
/// voice-mic mute, under which other strips kept sounding.
/// Master plug-ins keep processing while gated (tails are
/// gated, state stays coherent). A 5 ms linear ramp avoids
/// clicks; the first block snaps to the target so a gated
/// start never leaks. Direct share audio never passes here.
fn apply_master_out_gate(
    master_out: &mut [f32],
    gated: bool,
    ramp_step_state: &mut Option<u16>,
) {
    // Keep the ramp position as an integer frame count rather
    // than accumulating 1/240 in f32. Repeated float addition
    // left a tiny non-zero residual after closing (and stopped
    // just short of unity after opening); integer steps reach
    // exactly 0/240 and 240/240.
    const RAMP_FRAMES: u16 = 240; // 5 ms at 48 kHz
    let target = if gated { 0 } else { RAMP_FRAMES };
    let mut ramp_step = ramp_step_state.unwrap_or(target).min(RAMP_FRAMES);
    for frame in master_out.chunks_exact_mut(2) {
        if ramp_step < target {
            ramp_step += 1;
        } else if ramp_step > target {
            ramp_step -= 1;
        }
        let gain = ramp_step as f32 / RAMP_FRAMES as f32;
        for sample in frame.iter_mut() {
            *sample = dsp::sanitize(*sample * gain);
        }
    }
    *ramp_step_state = Some(ramp_step);
}

/// Send gate for one block, aware of send liveness. While no
/// send is live the gate is held open (mic test / Monitor
/// listening alone stays audible), so the ramp sits at unity;
/// when a send starts (joining a call, starting live share or
/// Discord sending) while muted or PTT-closed, the first sent
/// block must snap shut instead of ramping down from unity and
/// leaking 5 ms of Master OUT. Mute/PTT changes during a live
/// send still ramp for click avoidance.
fn apply_master_out_gate_for_send(
    master_out: &mut [f32],
    gated: bool,
    send_live: bool,
    previous_send_live: &mut bool,
    ramp_step_state: &mut Option<u16>,
) {
    if send_live && !*previous_send_live && gated {
        *ramp_step_state = None;
    }
    *previous_send_live = send_live;
    apply_master_out_gate(
        master_out,
        gated && send_live,
        ramp_step_state,
    );
}

/// Fixed-track entry: centre-monoize before preamp/inserts/pan.
/// Level baseline (ruling): a one-sided input at preamp 100%,
/// fader 0 dB, centre pan reaches Master at its input peak,
/// equal L/R. Entry sums L + R and the fixed centre pan is
/// unity (dsp::fixed_pan_matrix), so no -3 dB is stacked.
/// Identical signal on both channels therefore rises (up to
/// +6 dB, clip indication + preamp can pull it down); opposite
/// phase cancels, which is the nature of monoizing.
fn centre_monoize_fixed_track(block: &mut [f32]) {
    for frame in block.chunks_exact_mut(2) {
        let value = dsp::sanitize(frame[0] + frame[1]);
        frame[0] = value;
        frame[1] = value;
    }
}

/// Additional-input / Bus insert chains by node id (Gate 3).
type NodeChains = HashMap<String, Vec<ChainSlot>>;

/// Preload map key for a slot in a chain: fixed-track slots keep
/// their id; node chains are namespaced by node id
/// (`<nodeId>:<slotId>`), so one visible insert preloads
/// exactly one instance in exactly its own chain.
fn preload_key(chain_key: &str, slot_id: &str) -> String {
    if chain_key == "voice" {
        slot_id.to_string()
    } else {
        format!("{chain_key}:{slot_id}")
    }
}

fn parse_preload_key(key: &str) -> (String, String) {
    match key.split_once(':') {
        Some((chain_key, slot_id)) => (chain_key.to_string(), slot_id.to_string()),
        None => ("voice".to_string(), key.to_string()),
    }
}

fn chain_latency_samples(chain: &[ChainSlot]) -> u32 {
    chain.iter().map(|slot| slot.latency_samples()).sum()
}

/// Declared latency of the additional input's chain (first
/// mixer input), for compensation that must not double-delay
/// its own plug-ins.
fn additional_latency_samples(config: &EngineConfig, node_chains: &NodeChains) -> u32 {
    config
        .mixer_inputs
        .first()
        .and_then(|input| node_chains.get(&input.source_id))
        .map(|chain| chain_latency_samples(chain))
        .unwrap_or(0)
}

fn bus_latency_samples(config: &EngineConfig, node_chains: &NodeChains) -> u32 {
    config
        .buses
        .first()
        .and_then(|bus| node_chains.get(&bus.id))
        .map(|chain| chain_latency_samples(chain))
        .unwrap_or(0)
}

fn all_chain_slots<'a>(
    chain: &'a [ChainSlot],
    master_chain: &'a [ChainSlot],
    node_chains: &'a NodeChains,
) -> impl Iterator<Item = &'a ChainSlot> + 'a {
    chain
        .iter()
        .chain(node_chains.values().flat_map(|slots| slots.iter()))
        .chain(master_chain.iter())
}

fn all_chain_slots_mut<'a>(
    chain: &'a mut [ChainSlot],
    master_chain: &'a mut [ChainSlot],
    node_chains: &'a mut NodeChains,
) -> impl Iterator<Item = &'a mut ChainSlot> + 'a {
    chain
        .iter_mut()
        .chain(node_chains.values_mut().flat_map(|slots| slots.iter_mut()))
        .chain(master_chain.iter_mut())
}

/// Every configured slot across the displayed chains (fixed,
/// additional, Bus). Legacy Master inserts are not parsed and
/// never appear here.
fn configured_slots(config: &EngineConfig) -> impl Iterator<Item = &config::SlotConfig> {
    config
        .slots
        .iter()
        .chain(config.node_slots.iter().flat_map(|(_, slots)| slots.iter()))
}

impl ChainSlot {
    /// Chain latency contribution: built-ins are exactly 0 samples.
    fn latency_samples(&self) -> u32 {
        if self.bypassed {
            return 0;
        }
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
    // Detach the console before loading any module: the scan child is
    // spawned hidden, and a vendor first-run / licence dialog (e.g.
    // WaveShell asking for the plug-ins folder) must appear as a real
    // window instead of blocking invisibly until the scan timeout.
    // The inherited stdout pipe stays valid after FreeConsole.
    #[cfg(windows)]
    unsafe {
        extern "system" {
            fn FreeConsole() -> i32;
        }
        let _ = FreeConsole();
    }
    let Some(path) = path else {
        eprintln!("usage: studio-engine scan <path-to-vst3>");
        return 2;
    };
    let _com = vst3::init_com_sta();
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

#[derive(Clone)]
struct EditorRequest { slot_id: String, action: String, always_on_top: bool, position: Option<(i32, i32)> }
fn serve() {
    #[cfg(windows)]
    crate::vst3_windows::init_dpi_awareness();
    // Latency (2026-12-14): the 10 ms audio tick sleeps with
    // std::thread::sleep. At the default Windows timer resolution
    // (~15.6 ms, per-process since Win10 2004, so Electron raising
    // its own does not help this process) each tick overshoots and
    // the engine consumes 10 ms of audio per ~15.6 ms of wall time:
    // capture rings then grow until they sit at capacity and the
    // send path runs up to ~1 s behind. Request 1 ms resolution
    // for this process's lifetime; released on clean shutdown.
    #[cfg(windows)]
    unsafe {
        let _ = windows::Win32::Media::timeBeginPeriod(1);
    }
    let events: EventSink = Arc::new(|value: serde_json::Value| {
        let stderr = std::io::stderr();
        let mut lock = stderr.lock();
        let _ = writeln!(lock, "{value}");
        let _ = lock.flush();
    });
    let shared = Arc::new(Mutex::new(Shared {
        config: Arc::new(EngineConfig::default()),
        activity: Activity::default(),
        capture_version: 0,
        chain_version: 0,
        capture_key: String::new(),
        chain_key: String::new(),
    }));
    let last_profile: Arc<Mutex<serde_json::Value>> = Arc::new(Mutex::new(serde_json::json!({})));
    let shutdown = Arc::new(AtomicBool::new(false));
    let editor_requests: Arc<Mutex<Vec<EditorRequest>>> = Arc::new(Mutex::new(Vec::new()));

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
                    let mut config = EngineConfig::from_profile(profile);
                    // Monotonic configure sequence (separate from
                    // the persisted revision) so deferred drag
                    // edits rebuild the graph plan immediately.
                    if let Some(sequence) =
                        command.get("configureSequence").and_then(|v| v.as_u64())
                    {
                        config.configure_sequence = sequence;
                    }
                    guard.config = Arc::new(config);
                    let voice_needed = guard.config.voice_capture_needed(&guard.activity);
                    let mixer_input_ids: Vec<String> = guard
                        .config
                        .needed_mixer_inputs(&guard.activity)
                        .iter()
                        .map(|input| input.source_id.clone())
                        .collect();
                    let audio_share_needed =
                        guard.config.audio_share_capture_needed(&guard.activity);
                    let cap =
                        capture_key(profile, voice_needed, &mixer_input_ids, audio_share_needed);
                    if cap != guard.capture_key {
                        guard.capture_key = cap;
                        guard.capture_version += 1;
                    }
                    let chain = chain_key(profile, voice_needed, guard.activity.any_audio());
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
                let voice_needed = guard.config.voice_capture_needed(&guard.activity);
                let mixer_input_ids: Vec<String> = guard
                    .config
                    .needed_mixer_inputs(&guard.activity)
                    .iter()
                    .map(|input| input.source_id.clone())
                    .collect();
                let audio_share_needed =
                    guard.config.audio_share_capture_needed(&guard.activity);
                let cap =
                    capture_key(&profile, voice_needed, &mixer_input_ids, audio_share_needed);
                if cap != guard.capture_key {
                    guard.capture_key = cap;
                    guard.capture_version += 1;
                }
                let chain = chain_key(&profile, voice_needed, guard.activity.any_audio());
                if chain != guard.chain_key {
                    guard.chain_key = chain;
                    guard.chain_version += 1;
                }
            }
            Some(kind @ ("open-editor" | "close-editor" | "editor-always-on-top")) => {
                let slot_id = command.get("slotId").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let position = match (command.get("x").and_then(|v| v.as_i64()), command.get("y").and_then(|v| v.as_i64())) {
                    (Some(x), Some(y)) => Some((x as i32, y as i32)), _ => None,
                };
                let mut queue = editor_requests.lock().unwrap();
                if queue.len() < 32 { queue.push(EditorRequest { slot_id, action: kind.to_string(),
                    always_on_top: command.get("alwaysOnTop").and_then(|v| v.as_bool()).unwrap_or(false), position }); }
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
    #[cfg(windows)]
    unsafe {
        let _ = windows::Win32::Media::timeEndPeriod(1);
    }
}

struct Captures {
    mic: Option<CaptureHandle>,
    /// One capture per needed mixer input, keyed by source id,
    /// each with its own ring and strip. A None handle means
    /// that input's capture could not open (reported, level
    /// state 'no-input'); other inputs keep sounding.
    mixer_inputs: Vec<(String, Option<CaptureHandle>, Arc<Ring>)>,
    /// Designated audio-share output capture (direct, no strip).
    audio_share: Option<(CaptureHandle, Arc<Ring>)>,
    generation: u64,
}

impl Captures {
    fn stop_all(&mut self) {
        if let Some(handle) = self.mic.take() {
            handle.stop();
        }
        for (_, handle, _) in self.mixer_inputs.drain(..) {
            if let Some(handle) = handle {
                handle.stop();
            }
        }
        if let Some((handle, _)) = self.audio_share.take() {
            handle.stop();
        }
    }
}

fn emit_latency(
    chain: &[ChainSlot],
    master_chain: &[ChainSlot],
    node_chains: &NodeChains,
    config: &EngineConfig,
    events: &EventSink,
) -> usize {
    // Built-in slots contribute exactly 0 samples. Declared
    // latency is per displayed chain: fixed, additional, Bus.
    // Master has no chain. The headline plug-in latency is the
    // longest audible path through those chains (fixed direct,
    // fixed send via Bus, additional direct, additional via
    // Bus); per-slot values ride along for the breakdown.
    let voice_latency = chain_latency_samples(chain);
    let additional_latency = additional_latency_samples(config, node_chains);
    let bus_latency = bus_latency_samples(config, node_chains);
    let total_latency = voice_latency
        .max(voice_latency + bus_latency)
        .max(additional_latency)
        .max(additional_latency + bus_latency);
    let plugin_ms = total_latency as f64 * 1000.0 / 48_000.0;
    // Compensation delays the additional input by
    // max(0, fixed - additional) + user offset, so its own
    // plug-in latency is never double-delayed.
    let compensation_frames = config.compensation_frames(voice_latency, additional_latency);
    let compensation_ms = compensation_frames as f64 * 1000.0 / 48_000.0;
    // Path budget estimate (design values, not a measurement):
    // capture ring mean standing fill ~10 ms + engine block 5 ms
    // + plug-in path + renderer worklet target ~20 ms.
    // Network/Opus/receiver are outside this estimate.
    events(serde_json::json!({
        "type": "latency",
        "totalSamples": total_latency,
        "totalMs": plugin_ms,
        "path": {
            "captureRingMs": 10.0,
            "engineBlockMs": 5.0,
            "pluginMs": plugin_ms,
            "voicePluginMs": voice_latency as f64 * 1000.0 / 48_000.0,
            "additionalPluginMs": additional_latency as f64 * 1000.0 / 48_000.0,
            "busPluginMs": bus_latency as f64 * 1000.0 / 48_000.0,
            "masterPluginMs": 0.0,
            "compensationMs": compensation_ms,
            "bridgeMs": 0.0,
            "workletMs": 20.0,
            "estimatedVoiceMs": 10.0 + 5.0 + plugin_ms + 20.0,
            "estimatedLiveMs": 10.0 + 5.0 + plugin_ms + 20.0,
        },
        "slots": chain.iter().map(|slot| (slot, "voice".to_string()))
            .chain(node_chains.iter().flat_map(|(node_id, slots)| {
                slots.iter().map(move |slot| (slot, node_id.clone()))
            }))
            .chain(master_chain.iter().map(|slot| (slot, "master".to_string())))
            .map(|(slot, chain_name)| serde_json::json!({
                "slotId": slot.slot_id,
                "latencySamples": slot.latency_samples(),
                "failed": slot.failed,
                "bypassed": slot.bypassed,
                "chain": chain_name,
            })).collect::<Vec<_>>(),
    }));
    compensation_frames
}

type PreloadResult = HashMap<String, (String, LoadedPlugin)>;

/// Load VST3 slots on a side thread (the chain already rebuilt
/// immediately; missing slots pass dry until they attach).
/// Entries are (preload key, slot): the key namespaces
/// master-chain copies per destination while load-failed events
/// still report the real slot id. Preloaded plugins carry their
/// slot signature (path|classId) so a config change during preload
/// cannot attach the old plugin to a re-pointed slot with the same
/// id. Returns the requested (key, signature) list plus the result
/// receiver, or None when the thread cannot spawn.
fn spawn_preload(
    needed: Vec<(String, config::SlotConfig)>,
    events: &EventSink,
) -> Option<(Vec<(String, String)>, std::sync::mpsc::Receiver<PreloadResult>)> {
    let requested: Vec<(String, String)> =
        needed.iter().map(|(key, slot)| (key.clone(), slot_signature(slot))).collect();
    let (tx, rx) = std::sync::mpsc::channel();
    let preload_events = events.clone();
    std::thread::Builder::new()
        .name("vst3-preload".into())
        .spawn(move || {
            // Plug-in DLLs expect COM/OLE initialized on the thread
            // that loads/initializes them (GUI, drag-drop, licensing
            // helpers); without it authorized plug-ins fail en masse.
            let _com = vst3::init_com_sta();
            let mut loaded = HashMap::new();
            for (key, slot) in &needed {
                // Breadcrumb before risky vendor load code: if the
                // engine dies here, Electron can name this slot.
                preload_events(serde_json::json!({
                    "type": "plugin-loading", "slotId": slot.id,
                }));
                match vst3::load_plugin(slot) {
                    Ok(plugin) => {
                        loaded.insert(key.clone(), (slot_signature(slot), plugin));
                    }
                    Err(error) => preload_events(serde_json::json!({
                        "type": "load-failed",
                        "slotId": slot.id,
                        "reason": error,
                    })),
                }
            }
            let _ = tx.send(loaded);
        })
        .ok()?;
    Some((requested, rx))
}

/// Meter emission schedule: the audio tick is 5 ms, so an
/// integer-millisecond interval still cannot express 60 fps exactly. Keep a fractional
/// deadline instead: emissions land on alternating 10/20 ms ticks and
/// average the requested rate. Returns the next deadline when due.
/// A long stall (hidden UI, scheduling hiccup) resynchronizes instead
/// of bursting catch-up emissions.
fn levels_deadline(now_ms: u64, deadline_ms: f64, fps: u32) -> Option<f64> {
    if fps == 0 || (now_ms as f64) < deadline_ms {
        return None;
    }
    let interval = 1000.0 / fps as f64;
    let next = deadline_ms + interval;
    Some(if next <= now_ms as f64 { now_ms as f64 + interval } else { next })
}

/// Peak-hold between meter emissions: at 60 fps a frame spans ~3.3
/// audio blocks, and at lower tier rates many more, so reporting only
/// the current 5 ms block would miss transients between frames.
/// Accumulate the max per channel (and clip OR) since the last
/// emission; the renderer applies the fall ballistics.
fn accumulate_peak(
    peaks: &mut HashMap<String, (f32, f32, bool)>,
    id: &str,
    left_db: f32,
    right_db: f32,
    clip: bool,
) {
    if let Some(entry) = peaks.get_mut(id) {
        entry.0 = entry.0.max(left_db);
        entry.1 = entry.1.max(right_db);
        entry.2 |= clip;
        return;
    }
    peaks.insert(id.to_string(), (left_db, right_db, clip));
}

fn audio_loop(
    shared: Arc<Mutex<Shared>>,
    events: EventSink,
    shutdown: Arc<AtomicBool>,
    editor_requests: Arc<Mutex<Vec<EditorRequest>>>,
) {
    // MMCSS "Pro Audio" for the mixer/plugin tick, same reason as
    // the capture threads: scheduling delay is standing latency.
    #[cfg(windows)]
    let _mmcss = {
        let mut index = 0u32;
        unsafe {
            windows::Win32::System::Threading::AvSetMmThreadCharacteristicsW(
                windows::core::w!("Pro Audio"),
                &mut index,
            )
            .ok()
        }
    };
    let mic_ring = Arc::new(Ring::new(CAPTURE_RING_CAPACITY_FRAMES));
    let mut captures = Captures { mic: None, mixer_inputs: Vec::new(), audio_share: None, generation: u64::MAX };
    let mut chain: Vec<ChainSlot> = Vec::new();
    let mut master_chain: Vec<ChainSlot> = Vec::new();
    let mut node_chains: NodeChains = HashMap::new();
    let mut chain_version = u64::MAX;
    // Identity of the config whose live slot params/bypass were
    // last synced into the chains (see sync_chain_live).
    let mut live_synced_config: Option<Arc<EngineConfig>> = None;
    let mut silence = SilenceDetector::new();
    let mut silence_warned = false;
    // Source id the aggregate silence warning is reported under
    // (first captured mixer input), so clearing it targets the
    // same strip even after the needed set changes.
    let mut silence_source: Option<String> = None;
    // Audio-share direct capture has its own detector: an
    // ASIO-output DAW chosen through WASAPI loopback is silent
    // on the share path even when a mixer input has signal, and
    // share-only use captures no mixer input at all.
    let mut share_silence = SilenceDetector::new();
    let mut share_silence_warned = false;
    // Post-master PTT gate ramp state (None = snap on first block).
    let mut push_to_talk_ramp_step: Option<u16> = None;
    let mut push_to_talk_send_live = false;
    // Last-applied latency compensation: a settings-only change
    // bumps neither the capture nor the chain version, so without
    // this check it only took effect on the next unrelated
    // capture/chain rebuild.
    // Input-side latency compensation: one delay line per
    // non-voice mixer input, all set to the same frames.
    let mut applied_compensation_frames: usize = 0;
    let mut input_delays: HashMap<String, DelayLine> = HashMap::new();
    // endEdit state-capture debounce deadlines per slot id.
    let mut state_capture_deadlines: HashMap<String, u64> = HashMap::new();
    let mut mixer_graph = MixerGraph::new();
    // Reused every 5 ms block (zeroed/refilled, never reallocated
    // after warm-up): graph output, graph inputs, capture blocks.
    let mut graph_out = graph::GraphOutput::default();
    let mut graph_inputs: HashMap<String, Vec<f32>> = HashMap::new();
    let mut voice_block = vec![0.0f32; BLOCK_FRAMES * 2];
    let mut mixer_raw_block = vec![0.0f32; BLOCK_FRAMES * 2];
    let mut share_direct_block = vec![0.0f32; BLOCK_FRAMES * 2];
    let mut input_part = vec![0.0f32; BLOCK_FRAMES * 2];
    let mut self_capture_warned = false;
    let mut share_self_capture_warned = false;
    // VST3 preload: new/changed plugins load on a side thread;
    // chains rebuild immediately with dry placeholders for the
    // missing slots (built-ins effective at once) and the loaded
    // instances attach at a block boundary when loading finishes.
    let mut preload_rx: Option<(
        Vec<(String, String)>,
        std::sync::mpsc::Receiver<PreloadResult>,
    )> = None;
    let mut pending_editors: Vec<String> = Vec::new();
    // Signatures already load-attempted for an editor: a failed load
    // must not retry (and re-popup) every loop iteration.
    let mut editor_load_attempts: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut editor_options: std::collections::HashMap<String, EditorRequest> = std::collections::HashMap::new();
    let master_seq = AtomicU64::new(0);
    let share_direct_seq = AtomicU64::new(0);
    let discord_seq = AtomicU64::new(0);
    let stdout = std::io::stdout();
    let started = std::time::Instant::now();
    let mut next_levels_deadline_ms = 0.0f64;
    // Held peaks since the last levels emission (see accumulate_peak).
    let mut held_source_peaks: HashMap<String, (f32, f32, bool)> = HashMap::new();
    let mut held_bus_peaks: HashMap<String, (f32, f32, bool)> = HashMap::new();
    let mut held_voice_db = -120.0f32;
    let mut held_live_db = (-120.0f32, -120.0f32);
    let mut held_master_db = (-120.0f32, -120.0f32);
    let mut held_clips = (false, false);
    let mut next_tick = std::time::Instant::now();
    // Latency diagnostics: worst tick lateness since the last
    // levels report, and a reused PCM frame buffer (no per-block
    // allocation on the audio path).
    let mut tick_late_ms_max = 0.0f64;
    // Measured latency diagnostics (tick lateness, engine process
    // time, capture-ring fill) are emitted as their own 1 Hz
    // `latency-diagnostics` event while audio is live, independent
    // of meter visibility, so the log/display never depend on a
    // meter being on screen. The last snapshot also rides the
    // levels event for existing consumers.
    let mut engine_process_ms_max = 0.0f64;
    let mut next_latency_diag_ms = 0u64;
    // (tickLateMs, captureRingMs, captureRingMicMs,
    //  captureRingInputMs, engineProcessMsMax)
    let mut last_latency_diag: Option<(f64, f64, f64, f64, f64)> = None;
    // Slow diagnostics (tick lateness, capture-ring fill, external
    // slot in/out) ride the levels event at most once per second;
    // meters/built-in GR keep the full tier rate. A chain-slot
    // identity/state change (loaded/bypassed/failed) is reported
    // on the next levels event, never delayed by the 1 Hz gate.
    let mut next_diagnostics_ms = 0u64;
    let mut reported_chain_state: Vec<(String, bool, bool, bool)> = Vec::new();
    let mut frame_bytes: Vec<u8> = Vec::with_capacity(8192);

    while !shutdown.load(Ordering::SeqCst) {
        let (config, activity, capture_version, chain_version_now) = {
            let guard = shared.lock().unwrap();
            (
                guard.config.clone(),
                guard.activity.clone(),
                guard.capture_version,
                guard.chain_version,
            )
        };

        // Immediate setting: latency compensation applies on the
        // next tick after a configure (routing or offset change),
        // even when nothing capture/chain-relevant changed.
        {
            let voice_latency = chain_latency_samples(&chain);
            let additional_latency = additional_latency_samples(&config, &node_chains);
            if config.compensation_frames(voice_latency, additional_latency)
                != applied_compensation_frames
            {
                applied_compensation_frames =
                    emit_latency(&chain, &master_chain, &node_chains, &config, &events);
            }
        }

        // Routing-aware capture need (track-off releases capture;
        // sends into an active destination wake their source).
        let voice_needed = config.voice_capture_needed(&activity);
        let mixer_inputs_needed = config.any_mixer_input_capture_needed(&activity);
        let audio_share_needed = config.audio_share_capture_needed(&activity);
        // Node chains run whenever any destination is produced
        // or metered (call / share / Discord / monitor / mic test).
        let master_needed = activity.any_audio();

        // (Re)build captures + chain when config/activity changes.
        if capture_version != captures.generation {
            captures.generation = capture_version;
            captures.stop_all();
            mic_ring.clear();
            if voice_needed {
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
            // One capture per needed mixer input, under its own
            // source id/strip. A failed kind (unsupported,
            // process-loopback validation) keeps an entry with
            // no handle so its level reports 'no-input' instead
            // of vanishing or faking signal.
            for (source_id, kind) in mixer_input_capture_kinds(&config, &activity, &events) {
                let ring = Arc::new(Ring::new(CAPTURE_RING_CAPACITY_FRAMES));
                let handle = kind.map(|kind| {
                    spawn_capture(kind, ring.clone(), events.clone(), "mixer-input")
                });
                captures.mixer_inputs.push((source_id, handle, ring));
            }
            if audio_share_needed {
                if let Some(kind) = audio_share_capture_kind(&config, &events) {
                    let ring = Arc::new(Ring::new(CAPTURE_RING_CAPACITY_FRAMES));
                    let handle =
                        spawn_capture(kind, ring.clone(), events.clone(), "audio-share");
                    captures.audio_share = Some((handle, ring));
                }
            }
        }
        // Preload finished? Swap the chains in at this block boundary.
        if let Some((_, rx)) = &preload_rx {
            match rx.try_recv() {
                Ok(mut preloaded) => {
                    let (requested, _) = preload_rx.take().unwrap();
                    // Plugins loaded only for a pending editor (idle
                    // or bypassed slot) survive the rebuild by being
                    // attached afterwards; the rebuild itself would
                    // drop them. Keys are voice slot ids or
                    // master:<slotId> for the single master chain.
                    let editor_keys: Vec<String> = preloaded
                        .keys()
                        .filter(|key| {
                            pending_editors
                                .iter()
                                .any(|slot_id| parse_preload_key(key).1 == *slot_id)
                        })
                        .cloned()
                        .collect();
                    let editor_plugins: Vec<(String, (String, LoadedPlugin))> = editor_keys
                        .into_iter()
                        .filter_map(|key| preloaded.remove(&key).map(|entry| (key, entry)))
                        .collect();
                    let editor_keep: Vec<String> = pending_editors
                        .iter()
                        .cloned()
                        .chain(all_chain_slots(&chain, &master_chain, &node_chains).filter(|slot| slot.plugin.as_ref().is_some_and(|plugin| plugin.has_editor())).map(|slot| slot.slot_id.clone()))
                        .collect();
                    (chain, master_chain, node_chains) = rebuild_all_chains(
                        &config,
                        voice_needed,
                        master_needed,
                        &editor_keep,
                        &events,
                        std::mem::take(&mut chain),
                        std::mem::take(&mut master_chain),
                        std::mem::take(&mut node_chains),
                        &mut preloaded,
                    );
                    for (key, (signature, plugin)) in editor_plugins {
                        // Attach to the chain the key names: fixed,
                        // a node chain, or the (empty) master chain.
                        let (chain_key, slot_id) = parse_preload_key(&key);
                        let target_chain: Option<&mut Vec<ChainSlot>> =
                            match chain_key.as_str() {
                                "voice" => Some(&mut chain),
                                "master" => Some(&mut master_chain),
                                node_id => node_chains.get_mut(node_id),
                            };
                        if let Some(slot) = target_chain
                            .and_then(|live| live.iter_mut().find(|slot| slot.slot_id == slot_id))
                        {
                            // Only attach when the slot still points at
                            // the plugin that was loaded for the editor.
                            if slot.plugin.is_none() && slot.signature == signature {
                                slot.plugin = Some(plugin);
                                slot.failed = false;
                                let cfg = configured_slots(&config)
                                    .find(|c| c.id == slot.slot_id);
                                if let Some(cfg) = cfg {
                                    slot.bypassed = cfg.bypassed;
                                }
                            }
                        }
                    }
                    applied_compensation_frames = emit_latency(&chain, &master_chain, &node_chains, &config, &events);
                    // Slots added/re-pointed while this preload ran
                    // were not in its request list: queue them now
                    // instead of leaving them dry until the next
                    // unrelated config change. Slots that were
                    // requested but absent failed to load (already
                    // reported) and are not retried here.
                    let missing: Vec<(String, config::SlotConfig)> =
                        needed_preload(&config, voice_needed, master_needed, &chain, &master_chain, &node_chains)
                            .into_iter()
                            .filter(|(key, slot)| {
                                !requested.iter().any(|(requested_key, signature)| {
                                    requested_key == key && signature == &slot_signature(slot)
                                })
                            })
                            .collect();
                    if !missing.is_empty() {
                        let missing_keys: Vec<String> =
                            missing.iter().map(|(key, _)| key.clone()).collect();
                        preload_rx = spawn_preload(missing, &events);
                        if preload_rx.is_none() {
                            mark_preload_failed(
                                &mut chain,
                                &mut master_chain,
                                &mut node_chains,
                                &missing_keys,
                                &events,
                                "could not spawn the plug-in preload thread",
                            );
                        }
                    }
                }
                Err(std::sync::mpsc::TryRecvError::Empty) => {}
                Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                    // Preload thread died without reporting (panic
                    // in vendor load code): the requested slots
                    // must surface as failed, not stay dry and
                    // "loading" forever. The chains were already
                    // rebuilt immediately, so built-ins and loaded
                    // slots keep processing.
                    let (requested, _) = preload_rx.take().unwrap();
                    let keys: Vec<String> =
                        requested.iter().map(|(key, _)| key.clone()).collect();
                    mark_preload_failed(
                        &mut chain,
                        &mut master_chain,
                        &mut node_chains,
                        &keys,
                        &events,
                        "preload thread terminated before reporting a result",
                    );
                }
            }
        }
        if chain_version_now != chain_version {
            chain_version = chain_version_now;
            // Which VST3 slots need a (re)load? Reusable live
            // instances and built-ins rebuild instantly.
            let needed = needed_preload(&config, voice_needed, master_needed, &chain, &master_chain, &node_chains);
            // Rebuild immediately, even while external slots are
            // still loading: built-in inserts (master A-E
            // included), reorders, removals and reusable instances
            // take effect on this block. The previous behaviour
            // deferred the whole rebuild behind the preload, so a
            // slow/licensing/hung plug-in load made every newly
            // inserted built-in (and every other structural edit)
            // ineffective until the load finished. Missing
            // external slots pass dry as loading placeholders and
            // attach at preload completion; only the slot being
            // replaced goes dry during its load, never the call.
            let editor_keep: Vec<String> = pending_editors
                .iter()
                .cloned()
                .chain(all_chain_slots(&chain, &master_chain, &node_chains).filter(|slot| slot.plugin.as_ref().is_some_and(|plugin| plugin.has_editor())).map(|slot| slot.slot_id.clone()))
                .collect();
            let mut preloaded = HashMap::new();
            (chain, master_chain, node_chains) = rebuild_all_chains(
                &config,
                voice_needed,
                master_needed,
                &editor_keep,
                &events,
                std::mem::take(&mut chain),
                std::mem::take(&mut master_chain),
                std::mem::take(&mut node_chains),
                &mut preloaded,
            );
            if !needed.is_empty() {
                mark_preload_loading(&mut chain, "voice", &needed);
                mark_preload_loading(&mut master_chain, "master", &needed);
                for (node_id, slots) in node_chains.iter_mut() {
                    mark_preload_loading(slots, node_id, &needed);
                }
            }
            applied_compensation_frames = emit_latency(&chain, &master_chain, &node_chains, &config, &events);
            if !needed.is_empty() && preload_rx.is_none() {
                let needed_keys: Vec<String> =
                    needed.iter().map(|(key, _)| key.clone()).collect();
                preload_rx = spawn_preload(needed, &events);
                if preload_rx.is_none() {
                    mark_preload_failed(
                        &mut chain,
                        &mut master_chain,
                        &mut node_chains,
                        &needed_keys,
                        &events,
                        "could not spawn the plug-in preload thread",
                    );
                }
            }
            // If a preload is already running for an older config,
            // its completion rebuild uses the latest config and
            // re-queues any still-missing slots; the immediate
            // rebuild above already applied everything else.
        }
        // Live slot sync: parameter/bypass-only configures bump
        // neither capture nor chain version, so apply them to the
        // existing instances here instead of rebuilding chains.
        if live_synced_config
            .as_ref()
            .is_none_or(|synced| !Arc::ptr_eq(synced, &config))
        {
            sync_chain_live(&mut chain, &config.slots, config::TRACK_INSERT_CAPACITY);
            sync_chain_live(&mut master_chain, &config.master_slots, config::MASTER_INSERT_CAPACITY);
            for (node_id, slots) in node_chains.iter_mut() {
                if let Some((_, configured)) =
                    config.node_slots.iter().find(|(id, _)| id == node_id)
                {
                    sync_chain_live(slots, configured, config::TRACK_INSERT_CAPACITY);
                }
            }
            live_synced_config = Some(config.clone());
        }
        // Plugin-reported latency changes (restartComponent with
        // kLatencyChanged, e.g. lookahead toggled in the editor).
        let mut latency_changed = false;
        for slot in all_chain_slots_mut(&mut chain, &mut master_chain, &mut node_chains) {
            if let Some(plugin) = slot.plugin.as_mut() {
                if let Some(samples) = plugin.poll_latency_change() {
                    if samples != plugin.latency_samples {
                        plugin.latency_samples = samples;
                        latency_changed = true;
                    }
                }
            }
        }
        if latency_changed {
            applied_compensation_frames = emit_latency(&chain, &master_chain, &node_chains, &config, &events);
        }

        // Repeated process() failure: drop the instance (state
        // captured on unload) and force a rebuild so preload
        // loads a fresh one; dry audio keeps passing meanwhile.
        if preload_rx.is_none()
            && all_chain_slots(&chain, &master_chain, &node_chains)
                .any(|slot| slot.needs_rebuild)
        {
            for slot in all_chain_slots_mut(&mut chain, &mut master_chain, &mut node_chains) {
                if slot.needs_rebuild {
                    if let Some(plugin) = slot.plugin.as_mut() {
                        plugin.request_state_capture();
                    }
                    slot.plugin = None;
                    slot.failed = false;
                    slot.process_failures = 0;
                    slot.process_cooldown_blocks = 0;
                    slot.needs_rebuild = false;
                }
            }
            chain_version = u64::MAX;
        }
        // endEdit debounce: capture state ~800 ms after the last
        // edit gesture, on the plug-in UI thread.
        {
            let now_ms = started.elapsed().as_millis() as u64;
            for slot in all_chain_slots_mut(&mut chain, &mut master_chain, &mut node_chains) {
                if let Some(plugin) = slot.plugin.as_mut() {
                    if plugin.take_state_dirty() {
                        state_capture_deadlines
                            .insert(slot.slot_id.clone(), now_ms + 800);
                    }
                }
            }
            let due: Vec<String> = state_capture_deadlines
                .iter()
                .filter(|(_, deadline)| now_ms >= **deadline)
                .map(|(slot_id, _)| slot_id.clone())
                .collect();
            for slot_id in due {
                state_capture_deadlines.remove(&slot_id);
                for slot in all_chain_slots_mut(&mut chain, &mut master_chain, &mut node_chains) {
                    if slot.slot_id == slot_id {
                        if let Some(plugin) = slot.plugin.as_mut() {
                            plugin.request_state_capture();
                        }
                    }
                }
            }
        }

        // Editor requests (floating windows owned by this process).
        let mut requests: Vec<(EditorRequest, bool)> = std::mem::take(&mut pending_editors).into_iter()
            .map(|slot_id| (editor_options.get(&slot_id).cloned()
                .unwrap_or(EditorRequest { slot_id, action: "open-editor".into(), always_on_top: false, position: None }), false)).collect();
        requests.extend(editor_requests.lock().unwrap().drain(..).map(|request| (request, true)));
        for (request, _) in &requests {
            if request.action == "open-editor" { editor_options.insert(request.slot_id.clone(), request.clone()); }
        }
        // Re-read config at editor time: configure + open-editor are
        // ordered on stdin, but this loop may have snapshotted the
        // previous config before either landed. Slot identity must
        // be judged against the newest profile, never that stale
        // snapshot (the unknown-slot race).
        let editor_config = shared.lock().unwrap().config.clone();
        for (request, explicit) in requests {
            let slot_id = request.slot_id.clone();
            // A slot lives in the fixed chain or one node chain
            // (additional/Bus; one instance per slot, the editor
            // opens that only instance). Legacy Master inserts
            // are not configured and can never be opened.
            let editor_chain_key: Option<String> =
                if editor_config.slots.iter().any(|slot| slot.id == slot_id) {
                    Some("voice".to_string())
                } else {
                    editor_config
                        .node_slots
                        .iter()
                        .find(|(_, slots)| slots.iter().any(|slot| slot.id == slot_id))
                        .map(|(node_id, _)| node_id.clone())
                };
            if request.action == "open-editor" {
                match editor_chain_key.as_deref() {
                    Some("voice") => {
                        ensure_editor_chain_slot(
                            &mut chain,
                            &editor_config.slots,
                            config::TRACK_INSERT_CAPACITY,
                            &slot_id,
                        );
                    }
                    Some(node_id) => {
                        if let Some((_, slots)) = editor_config
                            .node_slots
                            .iter()
                            .find(|(id, _)| id == node_id)
                        {
                            let live = node_chains.entry(node_id.to_string()).or_default();
                            ensure_editor_chain_slot(
                                live,
                                slots,
                                config::TRACK_INSERT_CAPACITY,
                                &slot_id,
                            );
                        }
                    }
                    _ => {}
                }
            }
            if request.action == "close-editor" || request.action == "editor-always-on-top" {
                for slot in all_chain_slots_mut(&mut chain, &mut master_chain, &mut node_chains) {
                    if request.action == "editor-always-on-top" || slot.slot_id == slot_id {
                        if let Some(plugin) = slot.plugin.as_mut() {
                            if request.action == "close-editor" { plugin.close_editor(); }
                            else { plugin.set_always_on_top(request.always_on_top); }
                        }
                    }
                }
                continue;
            }
            // Built-ins have no floating editor; their parameters are
            // edited in the settings UI. Report that, never crash.
            if let Some(slot_config) =
                configured_slots(&editor_config).find(|slot| slot.id == slot_id)
            {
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
            // Editor target: the one instance in its own chain.
            let editor_slot: Option<&mut ChainSlot> = match editor_chain_key.as_deref() {
                Some("voice") => chain.iter_mut().find(|slot| slot.slot_id == slot_id),
                Some(node_id) => node_chains
                    .get_mut(node_id)
                    .and_then(|slots| slots.iter_mut().find(|slot| slot.slot_id == slot_id)),
                _ => None,
            };
            match editor_slot {
                Some(slot) => {
                    // Editor for an unloaded plugin: load on the
                    // preload thread (dry audio keeps passing) and
                    // retry the editor when it lands. Never load
                    // synchronously on the audio loop.
                    if slot.plugin.is_none() {
                        let loadable = configured_slots(&editor_config)
                            .find(|candidate| candidate.id == slot_id)
                            .filter(|slot_config| {
                                slot_config.enabled && !editor_config.slot_blacklisted(slot_config)
                            })
                            .cloned();
                        if let Some(slot_config) = loadable {
                            let signature = slot_signature(&slot_config);
                            if explicit {
                                editor_load_attempts.remove(&signature);
                            }
                            if preload_rx.is_none() && editor_load_attempts.contains(&signature) {
                                // Already tried and failed: report
                                // once instead of looping load/popup.
                                events(serde_json::json!({
                                    "type": "editor-failed", "slotId": slot_id, "stage": "editor-load",
                                    "message": "editor failed (stage=editor-load): editor load already failed for this plug-in; see the load error above",
                                }));
                                continue;
                            }
                            if preload_rx.is_none() {
                                editor_load_attempts.insert(signature);
                                // Each displayed slot loads exactly
                                // one instance in its own chain.
                                let chain_key = editor_chain_key
                                    .clone()
                                    .unwrap_or_else(|| "voice".to_string());
                                let entries: Vec<(String, config::SlotConfig)> =
                                    vec![(preload_key(&chain_key, &slot_id), slot_config)];
                                preload_rx = spawn_preload(entries, &events);
                            }
                            if !pending_editors.contains(&slot_id) {
                                pending_editors.push(slot_id);
                            }
                            continue;
                        }
                    }
                    match slot.plugin.as_mut() {
                    Some(plugin) => {
                        // Breadcrumb before vendor GUI creation.
                        events(serde_json::json!({
                            "type": "editor-opening", "slotId": slot_id,
                        }));
                        if let Err(error) = plugin.open_editor(request.always_on_top, request.position) {
                            events(serde_json::json!({
                                "type": "editor-failed",
                                "slotId": slot_id,
                                "stage": "ui-thread",
                                "message": format!("editor failed (stage=ui-thread): {error}"),
                            }));
                        }
                    }
                    None => {
                        // Honest reason: inactive (deactivated) and
                        // blacklisted slots are never loaded, not even
                        // for an editor; bypassed slots stay loaded.
                        let reason = match configured_slots(&editor_config)
                            .find(|c| c.id == slot_id)
                        {
                            Some(slot_config) if !slot_config.enabled => {
                                "slot is inactive (deactivated); reactivate it to open the editor"
                            }
                            Some(slot_config) if editor_config.slot_blacklisted(slot_config) => {
                                "slot is blacklisted; clear the blacklist to open the editor"
                            }
                            _ => "plugin not loaded",
                        };
                        events(serde_json::json!({
                            "type": "editor-failed",
                            "slotId": slot_id,
                            "stage": "not-loaded",
                            "message": format!("editor failed (stage=not-loaded): {reason}"),
                        }));
                    }
                    }
                }
                None => {
                    let known: Vec<&str> = configured_slots(&editor_config)
                        .map(|slot| slot.id.as_str())
                        .collect();
                    let detail = format!(
                        "現在のエンジン設定にありません（設定{}件、既知スロット: {}）。ミキサーを開き直して再保存してから開いてください",
                        known.len(),
                        if known.is_empty() { "なし".to_string() } else { known.join(", ") }
                    );
                    events(serde_json::json!({
                        "type": "editor-failed",
                        "slotId": slot_id,
                        "stage": "unknown-slot",
                        "message": format!("editor failed (stage=unknown-slot): スロット {slot_id} は{detail}"),
                    }));
                }
            }
        }

        if !activity.any_audio() {
            // Idle: no capture threads (stopped above), plugins unloaded
            // by rebuild_chain, no PCM. Sleep cheaply.
            std::thread::sleep(std::time::Duration::from_millis(50));
            next_tick = std::time::Instant::now();
            continue;
        }

        // 5 ms tick (2026-12-15 latency pass; was 10 ms). The
        // deadline is absolute so processing time does not drift
        // the period; a late tick records its lateness for the
        // latency diagnostics and resyncs instead of bursting
        // catch-up blocks (which would replay stale audio).
        next_tick += std::time::Duration::from_millis(5);
        let now = std::time::Instant::now();
        if next_tick > now {
            std::thread::sleep(next_tick - now);
        } else {
            tick_late_ms_max = tick_late_ms_max
                .max(now.duration_since(next_tick).as_secs_f64() * 1000.0);
            next_tick = now;
        }
        let now_ms = started.elapsed().as_millis() as u64;
        let tick_process_start = std::time::Instant::now();

        frame_bytes.clear();

        // Collect source blocks, then evaluate the whole mixer
        // graph: every send (post-fader, pan, follow-main-pan,
        // bus->bus, bus->destination) is a real audio path.
        // Voice: mic -> input preamp -> insert chain -> graph
        // (preamp already applied, graph must not re-apply it).
        // Mixer inputs enter the graph raw at their own strip input.
        let mut voice_level_db = -120.0f32;
        let mut voice_clip = false;
        let mut live_clip = false;
        let mut live_left_db = -120.0f32;
        let mut live_right_db = -120.0f32;
        let mut master_left_db = -120.0f32;
        let mut master_right_db = -120.0f32;
        // (id, leftDb, rightDb, clip, state); id is &'static for
        // voice-mic, owned per mixer input source id.
        let mut source_levels: Vec<(std::borrow::Cow<'static, str>, f32, f32, bool, &'static str)> =
            Vec::new();
        // Keep only this block's active inputs (stale keys would
        // become graph nodes); retained buffers are reused below.
        graph_inputs.retain(|id, _| {
            (voice_needed && id == "voice-mic")
                || (mixer_inputs_needed
                    && captures
                        .mixer_inputs
                        .iter()
                        .any(|(source_id, _, _)| source_id == id))
        });

        if config.render_loopback_self_capture() != self_capture_warned {
            self_capture_warned = config.render_loopback_self_capture();
            if self_capture_warned {
                events(serde_json::json!({
                    "type": "error",
                    "message": "出力デバイスのループバックはFluxer自身の再生音（相手の声）も拾います。送信先へ戻る自己キャプチャ循環のため、入力の実効ゲインを制限しました。割当は保持されます。アプリ出力（プロセスループバック、自ツリー除外）への切替を推奨します。",
                }));
            }
        }

        if voice_needed {
            let block = &mut voice_block;
            block.fill(0.0);
            mic_ring.pull(block);
            centre_monoize_fixed_track(block);
            apply_preamp(block, config.voice_strip.preamp_percent);
            // Voice chain output is always fully wet (Dry/Wet removed).
            let meters_visible = activity.meters_visible;
            process_chain(&mut chain, block, meters_visible, &events);
            // Display-only metering after centre-monoize + preamp +
            // chain: the strip meter adds fader/mute in the UI, so
            // measuring before the preamp would make the displayed
            // input preamp invisible on the meter. Skip peak/clip
            // computation while no meter is on screen.
            let (src_left, src_right, src_clip) = if meters_visible {
                (peak_db_channel(block, 0), peak_db_channel(block, 1), clipped(block))
            } else {
                (-120.0, -120.0, false)
            };
            let routed = config.routes.iter().any(|r| r.enabled && !r.muted && r.from_id == "voice-mic");
            if meters_visible {
                source_levels.push((
                    std::borrow::Cow::Borrowed("voice-mic"),
                    src_left,
                    src_right,
                    src_clip,
                    if !routed { "unrouted" } else if config.voice_strip.muted { "muted" } else if src_left.max(src_right) > -70.0 { "signal" } else { "silent" },
                ));
            }
            if let Some(input) = graph_inputs.get_mut("voice-mic") {
                input.copy_from_slice(block);
            } else {
                graph_inputs.insert("voice-mic".to_string(), block.clone());
            }
        } else if config.voice_strip.inactive && activity.meters_visible {
            source_levels.push((std::borrow::Cow::Borrowed("voice-mic"), -120.0, -120.0, false, "inactive"));
        }

        if mixer_inputs_needed {
            // Levels are per source id; silence is aggregate over
            // every captured mixer input (any signal clears it).
            mixer_raw_block.fill(0.0);
            let mut any_capture = false;
            for (source_id, handle, ring) in captures.mixer_inputs.iter() {
                input_part.fill(0.0);
                ring.pull(&mut input_part);
                if handle.is_some() {
                    any_capture = true;
                    if silence_source.as_deref() != Some(source_id.as_str())
                        && !silence_warned
                    {
                        silence_source = Some(source_id.clone());
                    }
                }
                for (dst, src) in mixer_raw_block.iter_mut().zip(input_part.iter()) {
                    *dst = dsp::sanitize(*dst + *src);
                }
                // Additional track signal order: input -> preamp
                // -> insert chain -> compensation delay -> graph
                // (mute/solo/fader/pan/output). The graph must
                // not re-apply the preamp.
                let strip = config.node_strip(source_id).unwrap_or_default();
                apply_preamp(&mut input_part, strip.preamp_percent);
                if let Some(node_chain) = node_chains.get_mut(source_id.as_str()) {
                    process_chain(node_chain, &mut input_part, activity.meters_visible, &events);
                }
                if activity.meters_visible {
                    let left = peak_db_channel(&input_part, 0);
                    let right = peak_db_channel(&input_part, 1);
                    let routed = config.routes.iter().any(|route| {
                        route.enabled && !route.muted && route.from_id == *source_id
                    });
                    source_levels.push((
                        std::borrow::Cow::Owned(source_id.clone()),
                        left,
                        right,
                        clipped(&input_part),
                        if handle.is_none() {
                            "no-input"
                        } else if !routed {
                            "unrouted"
                        } else if strip.muted {
                            "muted"
                        } else if left.max(right) > -70.0 {
                            "signal"
                        } else {
                            "silent"
                        },
                    ));
                }
                // Input-side latency compensation: the
                // additional input is delayed by
                // max(0, fixed - additional) + user offset.
                // Silence detection above stays raw.
                if applied_compensation_frames > 0 {
                    let delay = input_delays
                        .entry(source_id.clone())
                        .or_insert_with(|| DelayLine::new(96_000));
                    delay.set_delay_frames(applied_compensation_frames);
                    delay.process(&mut input_part);
                }
                if let Some(input) = graph_inputs.get_mut(source_id.as_str()) {
                    input.copy_from_slice(&input_part);
                } else {
                    graph_inputs.insert(source_id.clone(), input_part.clone());
                }
            }
            // Silence warning is always on (fixed threshold/delay
            // in dsp::SilenceDetector; no profile toggle).
            let warning = any_capture && silence.observe(&mixer_raw_block, now_ms);
            if warning != silence_warned {
                silence_warned = warning;
                events(serde_json::json!({
                    "type": "silence-warning",
                    "source": silence_source.clone().unwrap_or_else(|| "input-1".to_string()),
                    "silent": warning,
                    "message": if warning {
                        "入力が無音です。対象アプリがASIO出力の場合、WASAPIループバックでは取得できません。オーディオインターフェースのループバック入力ペアを選択してください。"
                    } else if any_capture {
                        "入力の音声を検出しました。"
                    } else {
                        "入力は停止中です。"
                    },
                }));
            }
        } else if silence_warned {
            // Track off / capture released: a stale silence
            // warning must not stick in the UI.
            silence_warned = false;
            events(serde_json::json!({
                "type": "silence-warning",
                "source": silence_source.clone().unwrap_or_else(|| "input-1".to_string()),
                "silent": false,
                "message": "入力は停止中です。",
            }));
        }
        // Track-off mixer inputs report 'inactive' under their
        // own source id (captured inputs already reported above).
        if activity.meters_visible {
            for input in &config.mixer_inputs {
                let captured = mixer_inputs_needed
                    && captures
                        .mixer_inputs
                        .iter()
                        .any(|(source_id, _, _)| source_id == &input.source_id);
                if !captured
                    && config
                        .node_strip(&input.source_id)
                        .is_some_and(|strip| strip.inactive)
                {
                    source_levels.push((
                        std::borrow::Cow::Owned(input.source_id.clone()),
                        -120.0,
                        -120.0,
                        false,
                        "inactive",
                    ));
                }
            }
        }

        // Audio share: the designated output, captured directly
        // and shared as screen share without video. No mixer
        // routing, no strip preamp/fader/pan/mute, no bus, no
        // master, no PTT. Screen-share audio direct wins over
        // audio share (one direct ScreenShareAudio track).
        let share_direct_live = audio_share_needed;
        share_direct_block.fill(0.0);
        if share_direct_live {
            if let Some((_, ring)) = &captures.audio_share {
                ring.pull(&mut share_direct_block);
                if config.audio_share_self_captures() {
                    // Render-loopback direct share recaptures own
                    // playback (remote voice / monitor): cap the
                    // direct path at the feedback ceiling and
                    // warn, instead of resending it at unity.
                    let cap = dsp::db_to_gain(config::FEEDBACK_LOOP_GAIN_CAP_DB);
                    for sample in share_direct_block.iter_mut() {
                        *sample = dsp::sanitize(*sample * cap);
                    }
                }
                clamp_output(&mut share_direct_block);
            }
        }
        if share_direct_live && config.audio_share_self_captures() != share_self_capture_warned {
            share_self_capture_warned = config.audio_share_self_captures();
            if share_self_capture_warned {
                events(serde_json::json!({
                    "type": "error",
                    "message": "出力デバイスのループバック音声共有はFluxer自身の再生音（相手の声）も拾います。直接共有の実効ゲインを-12dBに制限しました。アプリ出力（プロセスループバック、自ツリー除外）またはIFループバック入力ペアへの切替を推奨します。",
                }));
            }
        }
        // ASIO blind spot on the share path: warn instead of
        // pretending the designated output is being captured.
        // Reported under its own source so it neither clears nor
        // is cleared by the mixer-input warning.
        let share_warning = share_direct_live
            && captures.audio_share.is_some()
            && share_silence.observe(&share_direct_block, now_ms);
        if share_warning != share_silence_warned {
            share_silence_warned = share_warning;
            events(serde_json::json!({
                "type": "silence-warning",
                "source": "audio-share",
                "silent": share_warning,
                "message": if share_warning {
                    "音声共有が無音です。対象アプリがASIO出力の場合、WASAPIループバックでは取得できません。IFのループバック入力ペア（TotalMix等）を共有先に選択してください。"
                } else {
                    "音声共有の音声を検出しました。"
                },
            }));
        }
        if !share_direct_live {
            // Fresh start next time: silence timing must not
            // carry across a stopped share.
            share_silence = SilenceDetector::new();
        }
        // Double prevention: while a direct track sounds, sends
        // from the SAME output stay out of buses/master. Screen
        // direct suppresses only the input capturing its output
        // identity (unknown identity suppresses nothing); audio
        // share suppresses only its designated output. Other
        // inputs keep capturing and sounding.
        let mut suppress_source_ids =
            config.screen_share_suppressed_source_ids(&activity);
        if share_direct_live {
            for id in config.audio_share_suppressed_source_ids() {
                if !suppress_source_ids.contains(&id) {
                    suppress_source_ids.push(id);
                }
            }
        }

        // No pre-master mute: the graph sums everything routed
        // to Master; call mute and PTT gate Master OUT below.
        let mut preamp_applied: Vec<&str> = vec!["voice-mic"];
        if mixer_inputs_needed {
            for (source_id, _, _) in captures.mixer_inputs.iter() {
                preamp_applied.push(source_id.as_str());
            }
        }
        mixer_graph.evaluate_into_with_bus_process(
            &config,
            &graph_inputs,
            &preamp_applied,
            &suppress_source_ids,
            &mut graph_out,
            &mut |bus_id, block| {
                if let Some(bus_chain) = node_chains.get_mut(bus_id) {
                    process_chain(bus_chain, block, activity.meters_visible, &events);
                }
            },
        );
        // (busId, leftDb, rightDb, clip) in profile order; JSON is
        // built only when a levels report is actually emitted.
        let bus_levels: Vec<(&str, f32, f32, bool)> = if activity.meters_visible {
            config
                .buses
                .iter()
                .filter_map(|bus| {
                    graph_out.node_outputs.get(&bus.id).map(|buffer| {
                        (
                            bus.id.as_str(),
                            peak_db_channel(buffer, 0),
                            peak_db_channel(buffer, 1),
                            clipped(buffer),
                        )
                    })
                })
                .collect()
        } else {
            Vec::new()
        };

        // Canonical output form (share audio exempt):
        //   track OUT -> Master (meter only, no fader/inserts)
        //   -> Master OUT.
        // Master is the only transmitted OUT destination and
        // Master OUT is one stereo signal: Fluxer publishes it
        // as a single stereo track, Discord receives the same
        // signal, and local Monitor playback / mic test / the
        // master meter listen to it itself. No Voice/Mix split
        // and no Monitor cue mix, so nothing is heard twice.
        let mut master_out = graph_out.master.clone();
        apply_master_stage(&mut master_chain, &mut master_out, &config, activity.meters_visible, &events);
        clamp_output(&mut master_out);
        // Mute + PTT behind the master: gate Master OUT once
        // so the Fluxer track, Discord, local Monitor playback,
        // the mic-test return and the master meter all carry
        // the gated signal while a send is live (Monitor hears
        // exactly what is sent). With no live send the gate
        // stays open, so mic test / Monitor listening alone is
        // audible. Direct share is exempt and not gated here.
        let send_live =
            activity.in_call || activity.live_sharing || activity.discord_sending;
        apply_master_out_gate_for_send(
            &mut master_out,
            activity.voice_send_muted || activity.push_to_talk_gated,
            send_live,
            &mut push_to_talk_send_live,
            &mut push_to_talk_ramp_step,
        );
        clamp_output(&mut master_out);
        let master_tap = master_out;
        if activity.meters_visible {
            let mono_peak = master_tap
                .chunks_exact(2)
                .map(|frame| ((frame[0] + frame[1]) * 0.5).abs())
                .fold(0.0f32, f32::max);
            voice_clip = mono_peak >= 1.0;
            voice_level_db = if mono_peak > 0.0 { 20.0 * mono_peak.log10() } else { -120.0 };
            live_clip = clipped(&master_tap);
            live_left_db = peak_db_channel(&master_tap, 0);
            live_right_db = peak_db_channel(&master_tap, 1);
            master_left_db = live_left_db;
            master_right_db = live_right_db;
        }

        // Master OUT (bus 1) is emitted for every listener of
        // the one signal: the Fluxer track (call/share), local
        // Monitor playback (a Monitor switch route is on) and
        // the mic-test return. One frame, one signal; main
        // forwards it and each renderer consumer decides by
        // its own state (publish bridge / monitor flag / test).
        let monitor_playback = config.monitor_playback_enabled() && activity.any_audio();
        if activity.in_call || activity.live_sharing || activity.mic_test_monitor || monitor_playback {
            encode_pcm_frame(1, 2, master_seq.fetch_add(1, Ordering::SeqCst) as u32, &master_tap, &mut frame_bytes);
            if (activity.in_call || activity.live_sharing) && share_direct_live {
                encode_pcm_frame(2, 2, share_direct_seq.fetch_add(1, Ordering::SeqCst) as u32, &share_direct_block, &mut frame_bytes);
            }
        }
        if activity.discord_sending {
            // Discord voice receives Master OUT (other audio) plus
            // the designated-output audio-share signal, which
            // bypasses routing/master/PTT; the same output is
            // excluded from Master OUT above, so it is never
            // doubled. Screen-share direct
            // audio is a Fluxer publication and is not added here.
            if share_direct_live {
                let mut discord_mix = master_tap.clone();
                for (dst, src) in discord_mix.iter_mut().zip(share_direct_block.iter()) {
                    *dst = dsp::sanitize(*dst + *src);
                }
                clamp_output(&mut discord_mix);
                encode_pcm_frame(253, 2, discord_seq.fetch_add(1, Ordering::SeqCst) as u32, &discord_mix, &mut frame_bytes);
            } else {
                encode_pcm_frame(253, 2, discord_seq.fetch_add(1, Ordering::SeqCst) as u32, &master_tap, &mut frame_bytes);
            }
        }
        if !frame_bytes.is_empty() {
            let mut lock = stdout.lock();
            if lock.write_all(&frame_bytes).is_err() || lock.flush().is_err() {
                break; // Electron gone.
            }
        }
        engine_process_ms_max = engine_process_ms_max
            .max(tick_process_start.elapsed().as_secs_f64() * 1000.0);
        if now_ms >= next_latency_diag_ms {
            next_latency_diag_ms = now_ms + 1000;
            let mic_ms = mic_ring.fill_frames() as f64 * 1000.0 / 48_000.0;
            let input_ms = captures
                .mixer_inputs
                .iter()
                .map(|(_, _, ring)| ring.fill_frames())
                .max()
                .unwrap_or(0) as f64
                * 1000.0
                / 48_000.0;
            let snapshot = (
                tick_late_ms_max,
                mic_ms.max(input_ms),
                mic_ms,
                input_ms,
                engine_process_ms_max,
            );
            tick_late_ms_max = 0.0;
            engine_process_ms_max = 0.0;
            last_latency_diag = Some(snapshot);
            events(serde_json::json!({
                "type": "latency-diagnostics",
                "tickLateMs": snapshot.0,
                "captureRingMs": snapshot.1,
                "captureRingMicMs": snapshot.2,
                "captureRingInputMs": snapshot.3,
                "engineProcessMsMax": snapshot.4,
            }));
        }

        // Meter peaks accumulate every tick while a meter is on screen
        // and are reported (then reset) at the tier's meter rate:
        // high 60 / balanced 30 / low 20 / minimum 10 fps. Hidden UI
        // emits nothing and holds nothing, so reopening never shows a
        // stale peak from while it was closed.
        if activity.meters_visible {
            for (id, left, right, clip, _) in &source_levels {
                accumulate_peak(&mut held_source_peaks, id, *left, *right, *clip);
            }
            for (id, left, right, clip) in &bus_levels {
                accumulate_peak(&mut held_bus_peaks, id, *left, *right, *clip);
            }
            held_voice_db = held_voice_db.max(voice_level_db);
            held_live_db.0 = held_live_db.0.max(live_left_db);
            held_live_db.1 = held_live_db.1.max(live_right_db);
            held_master_db.0 = held_master_db.0.max(master_left_db);
            held_master_db.1 = held_master_db.1.max(master_right_db);
            held_clips.0 |= voice_clip;
            held_clips.1 |= live_clip;
        } else if !held_source_peaks.is_empty() || !held_bus_peaks.is_empty() {
            held_source_peaks.clear();
            held_bus_peaks.clear();
            held_voice_db = -120.0;
            held_live_db = (-120.0, -120.0);
            held_master_db = (-120.0, -120.0);
            held_clips = (false, false);
            next_levels_deadline_ms = 0.0;
            next_diagnostics_ms = 0;
            reported_chain_state.clear();
            // tick_late_ms_max is owned by the 1 Hz
            // latency-diagnostics snapshot; hiding meters must
            // not discard the measured window.
        }
        let levels_due = if activity.meters_visible {
            levels_deadline(now_ms, next_levels_deadline_ms, config.settings.effective_meter_fps())
        } else {
            None
        };
        if let Some(next_deadline) = levels_due {
            next_levels_deadline_ms = next_deadline;
            let source_levels: Vec<serde_json::Value> = source_levels
                .iter()
                .map(|(id, left, right, clip, state)| {
                    let (left, right, clip) = held_source_peaks
                        .get(id.as_ref())
                        .map(|held| (held.0, held.1, held.2))
                        .unwrap_or((*left, *right, *clip));
                    serde_json::json!({
                        "sourceId": id.as_ref(),
                        "leftDb": left,
                        "rightDb": right,
                        "clip": clip,
                        "state": state,
                    })
                })
                .collect();
            let bus_levels: Vec<serde_json::Value> = bus_levels
                .iter()
                .map(|(id, left, right, clip)| {
                    let (left, right, clip) = held_bus_peaks
                        .get(*id)
                        .map(|held| (held.0, held.1, held.2))
                        .unwrap_or((*left, *right, *clip));
                    serde_json::json!({
                        "busId": id,
                        "leftDb": left,
                        "rightDb": right,
                        "clip": clip,
                    })
                })
                .collect();
            let (report_voice_db, report_live_db, report_master_db, report_clips) =
                (held_voice_db, held_live_db, held_master_db, held_clips);
            held_source_peaks.clear();
            held_bus_peaks.clear();
            held_voice_db = -120.0;
            held_live_db = (-120.0, -120.0);
            held_master_db = (-120.0, -120.0);
            held_clips = (false, false);
            // Built-in GR is dynamic UI: every levels report.
            let builtin_gr: Vec<serde_json::Value> =
                all_chain_slots_mut(&mut chain, &mut master_chain, &mut node_chains)
                .filter(|slot| slot.builtin.is_some())
                .map(|slot| {
                    let report = serde_json::json!({
                        "slotId": slot.slot_id,
                        "grDb": slot.held_builtin_gr_db,
                        "clip": slot.held_builtin_clip,
                        "inDb": slot.held_builtin_in_db,
                        "outDb": slot.held_builtin_out_db,
                        "gateOpen": slot.held_builtin_gate_open,
                    });
                    slot.held_builtin_gr_db = 0.0;
                    slot.held_builtin_clip = false;
                    slot.held_builtin_in_db = -120.0;
                    slot.held_builtin_out_db = -120.0;
                    slot.held_builtin_gate_open = None;
                    report
                })
                .collect();
            let chain_state_changed = {
                let current: Vec<&ChainSlot> =
                    all_chain_slots(&chain, &master_chain, &node_chains)
                        .filter(|slot| slot.builtin.is_none())
                        .collect();
                current.len() != reported_chain_state.len()
                    || current.iter().zip(reported_chain_state.iter()).any(
                        |(slot, reported)| {
                            slot.slot_id != reported.0
                                || slot.plugin.is_some() != reported.1
                                || slot.bypassed != reported.2
                                || slot.failed != reported.3
                        },
                    )
            };
            let diagnostics_due = now_ms >= next_diagnostics_ms;
            let mut event = serde_json::json!({
                "type": "levels",
                "voiceDb": report_voice_db,
                "liveLeftDb": report_live_db.0,
                "liveRightDb": report_live_db.1,
                "masterLeftDb": report_master_db.0,
                "masterRightDb": report_master_db.1,
                "voiceClip": report_clips.0,
                "liveClip": report_clips.1,
                "sources": source_levels,
                "buses": bus_levels,
                "builtinGr": builtin_gr,
            });
            if diagnostics_due || chain_state_changed {
                let chain_slots: Vec<serde_json::Value> =
                    all_chain_slots(&chain, &master_chain, &node_chains)
                    .filter(|slot| slot.builtin.is_none())
                    .map(|slot| {
                        serde_json::json!({
                            "slotId": slot.slot_id,
                            "loaded": slot.plugin.is_some(),
                            "bypassed": slot.bypassed,
                            "failed": slot.failed,
                            "processed": slot.diag_processed,
                            "inDb": slot.diag_in_db,
                            "outDb": slot.diag_out_db,
                        })
                    })
                    .collect();
                reported_chain_state =
                    all_chain_slots(&chain, &master_chain, &node_chains)
                    .filter(|slot| slot.builtin.is_none())
                    .map(|slot| {
                        (
                            slot.slot_id.clone(),
                            slot.plugin.is_some(),
                            slot.bypassed,
                            slot.failed,
                        )
                    })
                    .collect();
                if let Some(object) = event.as_object_mut() {
                    object.insert("chainSlots".into(), serde_json::Value::Array(chain_slots));
                }
            }
            if diagnostics_due {
                next_diagnostics_ms = now_ms + 1000;
                // Last 1 Hz measured snapshot (owned/reset by the
                // latency-diagnostics event above); before the
                // first snapshot, report the current window.
                let snapshot = last_latency_diag.unwrap_or_else(|| {
                    let mic_ms = mic_ring.fill_frames() as f64 * 1000.0 / 48_000.0;
                    let input_ms = captures
                        .mixer_inputs
                        .iter()
                        .map(|(_, _, ring)| ring.fill_frames())
                        .max()
                        .unwrap_or(0) as f64
                        * 1000.0
                        / 48_000.0;
                    (
                        tick_late_ms_max,
                        mic_ms.max(input_ms),
                        mic_ms,
                        input_ms,
                        engine_process_ms_max,
                    )
                });
                if let Some(object) = event.as_object_mut() {
                    object.insert("tickLateMs".into(), serde_json::json!(snapshot.0));
                    object.insert("captureRingMs".into(), serde_json::json!(snapshot.1));
                    object.insert("captureRingMicMs".into(), serde_json::json!(snapshot.2));
                    object.insert("captureRingInputMs".into(), serde_json::json!(snapshot.3));
                    object.insert("engineProcessMsMax".into(), serde_json::json!(snapshot.4));
                }
            }
            events(event);
        }
    }
    captures.stop_all();
    // Dropping chain unloads plugins before exit.
    drop(chain);
    drop(master_chain);
    drop(node_chains);
}

/// Live process table, fetched once per capture rebuild and
/// only when a process-loopback input is actually selected.
fn process_table_for<'a>(
    inputs: impl Iterator<Item = &'a config::CaptureInputConfig>,
) -> Vec<config::ProcessInfo> {
    #[cfg(windows)]
    {
        if inputs.into_iter().any(|input| input.input_kind == "wasapi-process-loopback") {
            return crate::capture_windows::list_processes();
        }
        Vec::new()
    }
    #[cfg(not(windows))]
    {
        let _ = inputs;
        Vec::new()
    }
}

/// Capture kind for one selection (mixer input or designated
/// audio-share output). None = cannot capture; the failure is
/// reported and nothing is faked. The IF loopback channel pair
/// is the selection's own channelPairStart.
fn capture_kind_for(
    input: &config::CaptureInputConfig,
    config: &EngineConfig,
    events: &EventSink,
    processes: &[config::ProcessInfo],
) -> Option<CaptureKind> {
    // Group wins over kind notation: a capture-endpoint
    // loopback (Stereo Mix / IF pair, legacy wasapi-loopback
    // kind) opens as a capture endpoint with its channel pair,
    // never as render loopback.
    match input.capture_category() {
        "capture" => {
            if input.input_kind == "virtual-device" {
                events(serde_json::json!({
                    "type": "error",
                    "message": "virtual audio devices are unsupported; use IF loopback pair or process loopback",
                }));
                return None;
            }
            Some(CaptureKind::Endpoint {
                device_id: input.device_id.clone(),
                channel_pair_start: input.channel_pair_start(),
            })
        }
        // Output device taken as input via render loopback.
        "render" => Some(CaptureKind::RenderLoopback {
            device_id: input.device_id.clone(),
        }),
        "process" => match input.target_process_id {
            Some(target) => {
                // Own tree / ancestor / PID-reuse validation
                // against the live process table. The old
                // exact-PID check let a renderer/helper child
                // or a Fluxer ancestor (whose tree contains
                // Fluxer) be captured, echoing the other
                // party, and a reused PID captured the wrong
                // app entirely.
                match validate_process_loopback_target(
                    target,
                    input.target_process_name.as_deref(),
                    config.own_process_id,
                    processes,
                ) {
                    Ok(()) => Some(CaptureKind::ProcessLoopback {
                        target_process_id: target,
                    }),
                    Err(message) => {
                        events(serde_json::json!({
                            "type": "error",
                            "message": message,
                        }));
                        None
                    }
                }
            }
            None => {
                // Never pretend: no target app selected means no capture.
                events(serde_json::json!({
                    "type": "error",
                    "message": "アプリ出力が選択されていません。アプリ出力を指定してください。",
                }));
                None
            }
        },
        other => {
            events(serde_json::json!({
                "type": "error",
                "message": format!("input kind '{other}' not supported by Windows engine"),
            }));
            None
        }
    }
}

/// One (source id, capture kind) per needed mixer input, in
/// profile order. Failed kinds stay as None so the caller keeps
/// a per-source 'no-input' level entry.
fn mixer_input_capture_kinds(
    config: &EngineConfig,
    activity: &Activity,
    events: &EventSink,
) -> Vec<(String, Option<CaptureKind>)> {
    let needed = config.needed_mixer_inputs(activity);
    let processes = process_table_for(needed.iter().copied());
    needed
        .iter()
        .map(|input| {
            (
                input.source_id.clone(),
                capture_kind_for(input, config, events, &processes),
            )
        })
        .collect()
}

/// Designated audio-share output capture kind (direct; the same
/// endpoint/app/process-loopback validation as mixer inputs,
/// including own-tree exclusion and PID-reuse checks).
fn audio_share_capture_kind(config: &EngineConfig, events: &EventSink) -> Option<CaptureKind> {
    let designated = config.settings.audio_share_output.as_ref()?;
    let processes = process_table_for(std::iter::once(designated));
    capture_kind_for(designated, config, events, &processes)
}
/// Rebuild one insert chain (VST3 + built-in, same slots;
/// voice capacity 16, master capacity exactly 5).
/// `old` is the previous chain. Reorder preserves built-in state:
/// a still-active built-in slot reuses its processor matched by
/// slot id (not position), with parameter changes smoothed.
/// VST3 instances are preserved across a rebuild when slot id and
/// path|classId signature match (reorder / built-in tweak never
/// reloads a plugin). New or changed VST3 slots are loaded by the
/// preload thread while that slot passes dry, then attached at
/// a block boundary via `preloaded`. Everything else in `old`
/// is dropped
/// here. Total chain latency is recalculated and reported by the
/// caller after every rebuild (built-ins contribute 0).
fn rebuild_chain(
    config: &EngineConfig,
    slots: &[config::SlotConfig],
    capacity: usize,
    chain_key: &str,
    active: bool,
    // When voice capture is not needed but an editor is pending,
    // only the editor slot may load; every other slot unloads
    // (track-off / idle release is not defeated by an editor).
    editor_only: Option<&[String]>,
    events: &EventSink,
    mut old: Vec<ChainSlot>,
    preloaded: &mut HashMap<String, (String, LoadedPlugin)>,
) -> Vec<ChainSlot> {
    if !active && editor_only.is_none_or(|ids| ids.is_empty()) {
        // Idle: every slot bypassed, VST3 unloaded and built-in
        // processors dropped (memory returned, zero idle cost).
        drop(old);
        return slots
            .iter()
            .take(capacity)
            .map(|slot| ChainSlot {
                slot_id: slot.id.clone(),
                signature: slot_signature(slot),
                bypassed: true,
                plugin: None,
                builtin: slot.builtin_kind,
                builtin_processor: None,
                failed: false,
                fault: false,
                configured_bypassed: false,
                diag_in_db: -120.0,
                diag_out_db: -120.0,
                diag_processed: false,
                held_builtin_gr_db: 0.0,
                held_builtin_clip: false,
                held_builtin_in_db: -120.0,
                held_builtin_out_db: -120.0,
                held_builtin_gate_open: None,
                process_failures: 0,
                process_cooldown_blocks: 0,
                needs_rebuild: false,
            })
            .collect();
    }
    slots
        .iter()
        .take(capacity)
        .map(|slot| {
            let base = ChainSlot {
                slot_id: slot.id.clone(),
                signature: slot_signature(slot),
                bypassed: true,
                plugin: None,
                builtin: slot.builtin_kind,
                builtin_processor: None,
                failed: false,
                fault: false,
                configured_bypassed: false,
                diag_in_db: -120.0,
                diag_out_db: -120.0,
                diag_processed: false,
                held_builtin_gr_db: 0.0,
                held_builtin_clip: false,
                held_builtin_in_db: -120.0,
                held_builtin_out_db: -120.0,
                held_builtin_gate_open: None,
                process_failures: 0,
                process_cooldown_blocks: 0,
                needs_rebuild: false,
            };
            if !slot.enabled {
                // Inactive: unloaded, CPU released, state kept in
                // the profile. Distinct from bypass below.
                return base;
            }
            if !active
                && !editor_only.is_some_and(|ids| ids.iter().any(|id| id == &slot.id))
            {
                return base;
            }
            if !active && slot.builtin_kind.is_some() {
                // Editor-only rebuild: built-ins stay dropped (their
                // editor is the settings UI, never a floating window).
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
                processor.set_bypassed(slot.bypassed);
                return ChainSlot {
                    bypassed: slot.bypassed,
                    configured_bypassed: slot.bypassed,
                    builtin_processor: Some(processor),
                    ..base
                };
            }
            if config.slot_blacklisted(slot) {
                // Crash-isolated: fault silence, not dry.
                return ChainSlot {
                    failed: true,
                    fault: true,
                    configured_bypassed: slot.bypassed,
                    ..base
                };
            }
            // Reuse the live instance (same slot id + signature) or
            // the preload thread's freshly loaded instance.
            let reused = old
                .iter()
                .position(|candidate| {
                    candidate.slot_id == slot.id
                        && candidate.signature == base.signature
                        && candidate.plugin.is_some()
                })
                .and_then(|index| old.swap_remove(index).plugin)
                .or_else(|| match preloaded.remove(&preload_key(chain_key, &slot.id)) {
                    // Signature must match the slot's current
                    // path|classId; a stale preload for a re-pointed
                    // slot is dropped, never attached.
                    Some((signature, plugin)) if signature == base.signature => Some(plugin),
                    _ => None,
                });
            if let Some(plugin) = reused {
                return ChainSlot { bypassed: slot.bypassed, configured_bypassed: slot.bypassed, plugin: Some(plugin), ..base };
            }
            // Never load synchronously on the audio loop: a missing
            // instance means preload is still running (marked
            // loading, fault cleared) or already reported
            // load-failed. A failed slot silences its track;
            // dry pass would be raw-mic sending past the chain.
            let _ = events;
            ChainSlot {
                failed: true,
                fault: true,
                configured_bypassed: slot.bypassed,
                ..base
            }
        })
        .collect()
}


/// Apply non-structural slot changes to the live chain without
/// recreating anything: built-in parameters (knob drags, smoothed
/// in place, state preserved) and bypass flags (per-slot and
/// whole-chain, already folded into SlotConfig::bypassed). This is
/// what lets chain_key exclude those fields: a knob tick or bypass
/// toggle no longer rebuilds either chain, and it applies even
/// while an unrelated preload is still running.
///
/// A slot with no live processor/instance (idle-unloaded, editor
/// placeholder, failed load) keeps its forced bypass: unbypassing
/// it here would report a not-loaded slot as active. The rebuild /
/// preload-attach path sets the configured bypass when the
/// instance actually arrives.
fn sync_chain_live(chain: &mut [ChainSlot], slots: &[config::SlotConfig], capacity: usize) {
    for slot in chain.iter_mut() {
        let Some(cfg) = slots
            .iter()
            .take(capacity)
            .find(|candidate| candidate.id == slot.slot_id)
        else {
            continue;
        };
        if let (Some(processor), Some(params)) = (&mut slot.builtin_processor, &cfg.builtin_params) {
            // Kind mismatch cannot happen without a structural
            // change (builtinKind is in chain_key); set_params
            // returns false then and the rebuild recreates.
            let _ = processor.set_params(params);
            processor.set_bypassed(cfg.bypassed);
        }
        let live = slot.plugin.is_some() || slot.builtin_processor.is_some();
        slot.configured_bypassed = cfg.bypassed;
        slot.bypassed = cfg.bypassed || (!live && slot.bypassed);
    }
}

/// VST3 slots that need a (re)load across the fixed,
/// additional and Bus chains. Reusable live instances and
/// built-ins rebuild instantly and are excluded. One external
/// slot needs exactly one preload instance in its own chain.
fn needed_preload(
    config: &EngineConfig,
    voice_needed: bool,
    master_needed: bool,
    chain: &[ChainSlot],
    master_chain: &[ChainSlot],
    node_chains: &NodeChains,
) -> Vec<(String, config::SlotConfig)> {
    let mut needed = Vec::new();
    let mut collect = |slots: &[config::SlotConfig],
                       capacity: usize,
                       chain_key: &str,
                       live: &[ChainSlot]| {
        for slot in slots.iter().take(capacity) {
            // Bypassed slots stay loaded (only inactive slots
            // unload), so preload them too.
            if slot.enabled
                && slot.builtin_kind.is_none()
                && !config.slot_blacklisted(slot)
                && !live.iter().any(|candidate| {
                    candidate.slot_id == slot.id
                        && candidate.signature == slot_signature(slot)
                        && candidate.plugin.is_some()
                })
            {
                needed.push((preload_key(chain_key, &slot.id), slot.clone()));
            }
        }
    };
    if voice_needed {
        collect(&config.slots, config::TRACK_INSERT_CAPACITY, "voice", chain);
    }
    if master_needed {
        collect(
            &config.master_slots,
            config::MASTER_INSERT_CAPACITY,
            "master",
            master_chain,
        );
        for (node_id, slots) in &config.node_slots {
            let live: &[ChainSlot] = node_chains
                .get(node_id)
                .map(|slots| slots.as_slice())
                .unwrap_or(&[]);
            collect(slots, config::TRACK_INSERT_CAPACITY, node_id, live);
        }
    }
    needed
}

/// Rebuild the fixed, additional, Bus and (empty) master chains.
#[allow(clippy::too_many_arguments)]
fn rebuild_all_chains(
    config: &EngineConfig,
    voice_needed: bool,
    master_needed: bool,
    editor_keep: &[String],
    events: &EventSink,
    chain: Vec<ChainSlot>,
    master_chain: Vec<ChainSlot>,
    mut node_chains: NodeChains,
    preloaded: &mut PreloadResult,
) -> (Vec<ChainSlot>, Vec<ChainSlot>, NodeChains) {
    let chain = rebuild_chain(
        config,
        &config.slots,
        config::TRACK_INSERT_CAPACITY,
        "voice",
        voice_needed,
        if voice_needed { None } else { Some(editor_keep) },
        events,
        chain,
        preloaded,
    );
    let master_chain = rebuild_chain(
        config,
        &config.master_slots,
        config::MASTER_INSERT_CAPACITY,
        "master",
        master_needed,
        if master_needed { None } else { Some(editor_keep) },
        events,
        master_chain,
        preloaded,
    );
    let mut rebuilt_nodes: NodeChains = HashMap::new();
    for (node_id, slots) in &config.node_slots {
        let old = node_chains.remove(node_id).unwrap_or_default();
        rebuilt_nodes.insert(
            node_id.clone(),
            rebuild_chain(
                config,
                slots,
                config::TRACK_INSERT_CAPACITY,
                node_id,
                master_needed,
                if master_needed { None } else { Some(editor_keep) },
                events,
                old,
                preloaded,
            ),
        );
    }
    (chain, master_chain, rebuilt_nodes)
}

/// Consecutive process() failures before a fresh instance is
/// loaded via chain rebuild.
const PROCESS_FAILURE_REBUILD_AFTER: u32 = 5;

/// Dry cooldown before retrying a failed process(): 1 s, 2 s,
/// 4 s, 8 s, capped at 30 s (5 ms blocks).
fn process_retry_cooldown_blocks(failures: u32) -> u32 {
    let shift = failures.saturating_sub(1).min(5);
    (200u32 << shift).min(6000)
}

/// Run one block through an insert chain (built-in DSP nodes and
/// VST3 instances mixed). Manual bypass passes dry by choice;
/// a fault slot (load failure / crash isolation / process
/// failure) silences its whole track instead of passing dry,
/// which would be raw sending past the visible chain. Other
/// tracks and the call continue. Shared by all three chains.
fn process_chain(chain: &mut [ChainSlot], block: &mut [f32], meters_visible: bool, events: &EventSink) {
    for slot in chain.iter_mut() {
        slot.diag_processed = false;
        slot.diag_in_db = if meters_visible {
            peak_db_channel(block, 0).max(peak_db_channel(block, 1))
        } else {
            -120.0
        };
        slot.diag_out_db = slot.diag_in_db;
        if !meters_visible {
            // No stale GR/clip/operating point may surface on
            // resume; the processor itself keeps running.
            slot.held_builtin_gr_db = 0.0;
            slot.held_builtin_clip = false;
            slot.held_builtin_in_db = -120.0;
            slot.held_builtin_out_db = -120.0;
            slot.held_builtin_gate_open = None;
        }
        if slot.bypassed {
            if slot.builtin.is_some() {
                // Bypassed built-in: operating point sits on the
                // unity diagonal (in == out), GR zero.
                slot.held_builtin_gr_db = 0.0;
                slot.held_builtin_clip = false;
                if meters_visible {
                    slot.held_builtin_in_db = slot.held_builtin_in_db.max(slot.diag_in_db);
                    slot.held_builtin_out_db = slot.held_builtin_out_db.max(slot.diag_in_db);
                }
                slot.held_builtin_gate_open = None;
            }
            continue;
        }
        if let Some(processor) = slot.builtin_processor.as_mut() {
            processor.process(block);
            slot.diag_processed = true;
            if meters_visible {
                slot.diag_out_db = peak_db_channel(block, 0).max(peak_db_channel(block, 1));
                slot.held_builtin_gr_db = slot.held_builtin_gr_db.min(processor.gain_reduction_db());
                slot.held_builtin_clip |= processor.clip();
                slot.held_builtin_in_db = slot.held_builtin_in_db.max(slot.diag_in_db);
                slot.held_builtin_out_db = slot.held_builtin_out_db.max(slot.diag_out_db);
                slot.held_builtin_gate_open = processor.gate_open();
            }
            continue;
        }
        // process() failure recovery: dry bypass with an
        // exponential cooldown, then retry the same instance;
        // repeated failure requests a rebuild (fresh instance).
        // A non-OK tresult is NOT a confirmed crash and never
        // blacklists from here.
        if slot.failed && slot.plugin.is_some() {
            if slot.process_cooldown_blocks > 0 {
                slot.process_cooldown_blocks -= 1;
                continue;
            }
            slot.failed = false; // cooldown elapsed: retry below
            slot.fault = false;
        }
        if !slot.failed {
            if let Some(plugin) = slot.plugin.as_mut() {
                let processed = plugin.process(block);
                slot.diag_processed = processed;
                if meters_visible {
                    slot.diag_out_db = peak_db_channel(block, 0).max(peak_db_channel(block, 1));
                }
                if processed {
                    slot.process_failures = 0;
                    slot.fault = false;
                } else {
                    slot.failed = true;
                    slot.fault = true;
                    slot.process_failures += 1;
                    slot.process_cooldown_blocks =
                        process_retry_cooldown_blocks(slot.process_failures);
                    if slot.process_failures >= PROCESS_FAILURE_REBUILD_AFTER {
                        slot.needs_rebuild = true;
                    }
                    events(serde_json::json!({
                        "type": "load-failed",
                        "slotId": slot.slot_id,
                        "reason": format!(
                            "process() returned failure (stage=process, attempt {}); track silenced, retrying with backoff{}, not blacklisted",
                            slot.process_failures,
                            if slot.needs_rebuild { ", rebuilding instance" } else { "" }
                        ),
                    }));
                }
            }
        }
    }
    if chain
        .iter()
        .any(|slot| slot.fault && !slot.configured_bypassed)
    {
        block.fill(0.0);
        for slot in chain.iter_mut() {
            slot.diag_out_db = -120.0;
        }
    }
}

#[cfg(test)]
mod editor_slot_tests {
    use super::*;

    fn slot(id: &str) -> config::SlotConfig {
        config::SlotConfig {
            id: id.into(),
            class_id: Some("0123456789ABCDEF0123456789ABCDEF".into()),
            name: id.into(),
            path: format!("C:/VST3/{id}.vst3"),
            enabled: true,
            bypassed: false,
            state_base64: None,
            builtin_kind: None,
            builtin_params: None,
        }
    }

    #[test]
    fn editor_request_before_chain_rebuild_gets_placeholder_not_unknown() {
        let mut config = EngineConfig::default();
        config.slots = vec![slot("old"), slot("new")];
        // Chain still reflects the previous config (rebuild pending).
        let mut chain = vec![ChainSlot {
            slot_id: "old".into(),
            signature: slot_signature(&config.slots[0]),
            bypassed: false,
            plugin: None,
            builtin: None,
            builtin_processor: None,
            failed: false,
            fault: false,
            configured_bypassed: false,
            diag_in_db: -120.0,
            diag_out_db: -120.0,
            diag_processed: false,
            held_builtin_gr_db: 0.0,
            held_builtin_clip: false,
            held_builtin_in_db: -120.0,
            held_builtin_out_db: -120.0,
            held_builtin_gate_open: None,
            process_failures: 0,
            process_cooldown_blocks: 0,
            needs_rebuild: false,
        }];
        assert!(ensure_editor_chain_slot(&mut chain, &config.slots, 16, "new"));
        assert_eq!(chain.iter().map(|s| s.slot_id.as_str()).collect::<Vec<_>>(), ["old", "new"]);
        assert!(chain[1].plugin.is_none());
        // Idempotent: a retry never duplicates the slot.
        assert!(ensure_editor_chain_slot(&mut chain, &config.slots, 16, "new"));
        assert_eq!(chain.len(), 2);
    }

    #[test]
    fn chain_key_capacity_counts_wells_and_ignores_legacy_master() {
        // 16 Bus wells (2 empty) + a 17th real slot: the 17th is
        // past capacity and must not appear in the chain key,
        // mirroring parse_slots. Legacy Master inserts never
        // rebuild or sound.
        let profile = |seventeenth: &str, master_path: &str| {
            let mut slots: Vec<serde_json::Value> = (0..14)
                .map(|i| serde_json::json!({"id": format!("s{i}"), "path": "C:/a.vst3", "classId": "A", "enabled": true}))
                .collect();
            slots.push(serde_json::json!({"id": "empty-1", "empty": true}));
            slots.push(serde_json::json!({"id": "empty-2", "empty": true}));
            slots.push(serde_json::json!({"id": "s17", "path": seventeenth, "classId": "F", "enabled": true}));
            serde_json::json!({
                "buses": [{"id": "bus-1", "name": "Bus1", "inserts": slots}],
                "masterInserts": [
                    {"id": "m1", "path": master_path, "classId": "M", "enabled": true}
                ]
            })
        };
        assert_eq!(
            chain_key(&profile("C:/f.vst3", "C:/m.vst3"), false, true),
            chain_key(&profile("C:/other.vst3", "C:/m2.vst3"), false, true)
        );
        let config = EngineConfig::from_profile(&profile("C:/f.vst3", "C:/m.vst3"));
        assert!(config.master_slots.is_empty(), "legacy Master inserts never sound");
        assert_eq!(config.node_slots.len(), 1);
        assert_eq!(config.node_slots[0].1.len(), 14);
    }

    #[test]
    fn process_failure_cooldown_backs_off_and_rebuilds() {
        assert_eq!(process_retry_cooldown_blocks(1), 200);
        assert_eq!(process_retry_cooldown_blocks(2), 400);
        assert_eq!(process_retry_cooldown_blocks(3), 800);
        assert_eq!(process_retry_cooldown_blocks(10), 6000);
        assert_eq!(PROCESS_FAILURE_REBUILD_AFTER, 5);
    }

    #[test]
    fn bus_chain_single_instance_and_legacy_master_ignored() {
        // One external Bus slot preloads exactly 1 instance in
        // its own chain; the Bus built-in gate processes the
        // block once. Legacy Master inserts in the same profile
        // are preserved data: not parsed, not preloaded, and
        // apply_master_stage leaves Master OUT untouched.
        let profile = serde_json::json!({
            "settings": {"masterGainDb": -24, "masterMuted": true},
            "buses": [{
                "id": "bus-1", "name": "Bus1",
                "inserts": [
                    {"id": "well-a", "empty": true},
                    {"id": "b-gate", "name": "iGATE", "path": "", "classId": null,
                     "enabled": true, "bypassed": false, "builtinKind": "gate",
                     "builtinParams": {"thresholdDb": 0, "rangeDb": -60}},
                    {"id": "b-ext", "name": "Ext", "path": "C:/VST3/Ext.vst3",
                     "classId": "0123456789ABCDEF0123456789ABCDEF",
                     "enabled": true, "bypassed": false}
                ]
            }],
            "masterInserts": [
                {"id": "m-gate", "name": "iGATE", "path": "", "classId": null,
                 "enabled": true, "bypassed": false, "builtinKind": "gate",
                 "builtinParams": {"thresholdDb": 0, "rangeDb": -90}}
            ]
        });
        let config = EngineConfig::from_profile(&profile);
        assert!(config.master_slots.is_empty());
        assert_eq!(config.node_slots[0].1.len(), 2);
        let events: EventSink = Arc::new(|_| {});
        #[cfg(not(windows))]
        let mut preloaded: PreloadResult = [(
            preload_key("bus-1", "b-ext"),
            (
                slot_signature(&config.node_slots[0].1[1]),
                LoadedPlugin { latency_samples: 0 },
            ),
        )]
        .into_iter()
        .collect();
        #[cfg(windows)]
        let mut preloaded: PreloadResult = PreloadResult::new();
        let needed = needed_preload(&config, true, true, &[], &[], &HashMap::new());
        assert_eq!(needed.len(), 1, "instance count 1 per external Bus slot");
        assert_eq!(needed[0].0, "bus-1:b-ext");
        let (_chain, mut master_chain, mut node_chains) = rebuild_all_chains(
            &config,
            true,
            true,
            &[],
            &events,
            Vec::new(),
            Vec::new(),
            HashMap::new(),
            &mut preloaded,
        );
        let bus_chain = node_chains.get_mut("bus-1").expect("bus chain");
        assert_eq!(bus_chain.len(), 2, "each Bus slot exists once");
        assert!(bus_chain[0].builtin_processor.is_some() && !bus_chain[0].bypassed);
        #[cfg(not(windows))]
        assert!(bus_chain[1].plugin.is_some() && !bus_chain[1].bypassed);
        let mut buffer = vec![0.5f32; BLOCK_FRAMES * 2];
        process_chain(bus_chain, &mut buffer, true, &events);
        assert!(
            buffer.iter().all(|sample| sample.abs() < 0.001),
            "single Bus gate must silence the block, got {}",
            buffer[0]
        );
        // Master stage is meter-only: saved gain/mute/inserts
        // cannot shape Master OUT.
        let mut master_out = vec![0.5f32; BLOCK_FRAMES * 2];
        apply_master_stage(&mut master_chain, &mut master_out, &config, true, &events);
        assert!(master_out.iter().all(|sample| *sample == 0.5));
    }

    #[test]
    fn additional_chain_builtin_effective_while_external_loading() {
        // Immediate rebuild: with the external additional slot
        // not yet loaded, the built-in gate already silences,
        // and the external placeholder is loading, not failed.
        let profile = serde_json::json!({
            "strips": [{
                "sourceId": "input-1",
                "inserts": [
                    {"id": "i-gate", "name": "iGATE", "path": "", "classId": null,
                     "enabled": true, "bypassed": false, "builtinKind": "gate",
                     "builtinParams": {"thresholdDb": 0, "rangeDb": -90}},
                    {"id": "i-ext", "name": "Ext", "path": "C:/VST3/Ext.vst3",
                     "classId": "0123456789ABCDEF0123456789ABCDEF",
                     "enabled": true, "bypassed": false}
                ]
            }]
        });
        let config = EngineConfig::from_profile(&profile);
        let events: EventSink = Arc::new(|_| {});
        let needed = needed_preload(&config, true, true, &[], &[], &HashMap::new());
        assert_eq!(needed.len(), 1);
        assert_eq!(needed[0].0, "input-1:i-ext");
        let mut preloaded: PreloadResult = HashMap::new();
        let (_chain, _master_chain, mut node_chains) = rebuild_all_chains(
            &config, true, true, &[], &events,
            Vec::new(), Vec::new(), HashMap::new(), &mut preloaded,
        );
        let input_chain = node_chains.get_mut("input-1").expect("input chain");
        mark_preload_loading(input_chain, "input-1", &needed);
        assert!(input_chain[0].builtin_processor.is_some() && !input_chain[0].bypassed);
        assert!(input_chain[1].plugin.is_none() && !input_chain[1].failed, "loading, not failed");
        let mut buffer = vec![0.5f32; BLOCK_FRAMES * 2];
        process_chain(input_chain, &mut buffer, true, &events);
        assert!(buffer.iter().all(|sample| *sample == 0.0));
    }

    #[test]
    fn chain_key_ignores_live_and_display_fields_but_not_structure() {
        // Bypass (per-slot and whole-chain) and built-in params
        // apply live via sync_chain_live; name/state are display /
        // persistence data. None of them may rebuild the chains
        // (the "external plug-in has no effect" stale-bypass bug is
        // covered by the sync test below, not by rebuilding).
        // Dry/Wet was removed: legacy values never rebuild either.
        let slot = |extra: serde_json::Value| {
            let mut slot = serde_json::json!({
                "id": "s1", "path": "C:/VST3/A.vst3", "classId": "AA",
                "name": "A", "enabled": true, "bypassed": false,
                "stateBase64": null, "builtinKind": null,
            });
            slot.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            serde_json::json!({"voiceFx": {"vst3Slots": [slot], "bypassed": false}})
        };
        let base = slot(serde_json::json!({}));
        for variant in [
            slot(serde_json::json!({"bypassed": true})),
            slot(serde_json::json!({"name": "renamed"})),
            slot(serde_json::json!({"stateBase64": "aGVsbG8="})),
            slot(serde_json::json!({"builtinParams": {"thresholdDb": -20.0}})),
            serde_json::json!({"voiceFx": {"vst3Slots": [], "bypassed": true, "dryWet": 0.0, "legacyDryWet": 0.0}}),
        ] {
            let expected = if variant["voiceFx"]["vst3Slots"].as_array().is_some_and(|a| a.is_empty()) {
                chain_key(&serde_json::json!({"voiceFx": {"vst3Slots": []}}), true, true)
            } else {
                chain_key(&base, true, true)
            };
            assert_eq!(chain_key(&variant, true, true), expected);
        }
        // Structural changes still rebuild: module, class, enabled,
        // kind, order, blacklist, activity.
        for variant in [
            slot(serde_json::json!({"path": "C:/VST3/B.vst3"})),
            slot(serde_json::json!({"classId": "BB"})),
            slot(serde_json::json!({"enabled": false})),
            slot(serde_json::json!({"builtinKind": "gate", "path": "", "classId": null})),
        ] {
            assert_ne!(chain_key(&variant, true, true), chain_key(&base, true, true));
        }
        let two = |ids: [&str; 2]| {
            serde_json::json!({"voiceFx": {"vst3Slots": ids.iter().map(|id| serde_json::json!({"id": id, "path": format!("C:/VST3/{id}.vst3"), "classId": id, "enabled": true})).collect::<Vec<_>>()}})
        };
        assert_ne!(chain_key(&two(["a", "b"]), true, true), chain_key(&two(["b", "a"]), true, true));
        // Blacklist order/case do not rebuild; membership does.
        let blacklisted = |entries: Vec<&str>| {
            let mut profile = base.clone();
            profile["vst3Blacklist"] = serde_json::json!(entries);
            profile
        };
        assert_eq!(
            chain_key(&blacklisted(vec!["AA|a.vst3", "BB|b.vst3"]), true, true),
            chain_key(&blacklisted(vec!["bb|B.VST3", "aa|A.vst3"]), true, true),
        );
        assert_ne!(
            chain_key(&blacklisted(vec!["AA|a.vst3"]), true, true),
            chain_key(&base, true, true),
        );
        // Legacy Master insert changes never rebuild; activity
        // changes do. Node insert changes rebuild.
        let with_master = serde_json::json!({"voiceFx": {"vst3Slots": []}, "masterInserts": [{"id":"m1","builtinKind":"gain"}]});
        let without_master = serde_json::json!({"voiceFx": {"vst3Slots": []}});
        assert_eq!(chain_key(&without_master, true, true), chain_key(&with_master, true, true));
        assert_ne!(chain_key(&with_master, true, true), chain_key(&with_master, true, false));
        let with_bus = serde_json::json!({"voiceFx": {"vst3Slots": []}, "buses": [{"id":"bus-1","inserts":[{"id":"b1","path":"C:/VST3/B.vst3","classId":"BB","enabled":true}]}]});
        assert_ne!(chain_key(&without_master, true, true), chain_key(&with_bus, true, true));
        // Empty wells and beyond-capacity slots do not exist for
        // the engine and must not rebuild it.
        let with_well = serde_json::json!({"voiceFx": {"vst3Slots": [
            {"id": "s1", "path": "C:/VST3/A.vst3", "classId": "AA", "enabled": true},
            {"id": "well", "empty": true},
        ]}});
        assert_eq!(chain_key(&with_well, true, true), chain_key(&base, true, true));
    }

    #[test]
    fn sync_chain_live_applies_bypass_and_params_without_recreate() {
        // Whole-chain bypass regression, live-sync edition: the
        // flag folds into SlotConfig::bypassed at parse time and
        // sync applies it to the existing slot/processor.
        let profile = |bypassed: bool, threshold: f64| {
            serde_json::json!({"voiceFx": {"bypassed": bypassed, "vst3Slots": [{
                "id": "g1", "path": "", "classId": null, "name": "Gate",
                "enabled": true, "bypassed": false, "stateBase64": null,
                "builtinKind": "gate",
                "builtinParams": {"thresholdDb": threshold},
            }]}})
        };
        let config = EngineConfig::from_profile(&profile(false, -40.0));
        let slot_cfg = &config.slots[0];
        let mut processor = BuiltinProcessor::new(slot_cfg.builtin_params.unwrap());
        processor.set_bypassed(false);
        let mut chain = vec![ChainSlot {
            slot_id: "g1".into(),
            signature: slot_signature(slot_cfg),
            bypassed: false,
            plugin: None,
            builtin: slot_cfg.builtin_kind,
            builtin_processor: Some(processor),
            failed: false,
            fault: false,
            configured_bypassed: false,
            diag_in_db: -120.0,
            diag_out_db: -120.0,
            diag_processed: false,
            held_builtin_gr_db: 0.0,
            held_builtin_clip: false,
            held_builtin_in_db: -120.0,
            held_builtin_out_db: -120.0,
            held_builtin_gate_open: None,
            process_failures: 0,
            process_cooldown_blocks: 0,
            needs_rebuild: false,
        }];
        // Bypass on + new threshold: same processor instance, flag set.
        let bypassed_config = EngineConfig::from_profile(&profile(true, -10.0));
        sync_chain_live(&mut chain, &bypassed_config.slots, 16);
        assert!(chain[0].bypassed);
        assert!(chain[0].builtin_processor.is_some());
        // A quiet block stays dry while bypassed, then unbypass
        // re-enables the very same processor.
        let open_config = EngineConfig::from_profile(&profile(false, -10.0));
        sync_chain_live(&mut chain, &open_config.slots, 16);
        assert!(!chain[0].bypassed);
        // Idle/unloaded slot keeps its forced bypass even when the
        // config says unbypassed.
        chain[0].builtin_processor = None;
        chain[0].bypassed = true;
        sync_chain_live(&mut chain, &open_config.slots, 16);
        assert!(chain[0].bypassed);
    }

    #[test]
    fn editor_slot_beyond_capacity_is_not_addressable() {
        let mut config = EngineConfig::default();
        config.slots = (0..17).map(|i| slot(&format!("slot-{i}"))).collect();
        let mut chain = Vec::new();
        assert!(!ensure_editor_chain_slot(&mut chain, &config.slots, 16, "slot-16"));
        assert!(chain.is_empty());
        assert_eq!(editor_slot_position(&config.slots, 16, "slot-15"), Some(15));
    }

    #[test]
    fn levels_schedule_averages_60fps_on_5ms_ticks() {
        // Simulate 1 s of 5 ms ticks at 60 fps: ~60 emissions, never
        // two on the same tick, gaps only 15 or 20 ms.
        let mut deadline = 0.0;
        let mut emitted = Vec::new();
        for tick in 0..200u64 {
            if let Some(next) = levels_deadline(tick * 5, deadline, 60) {
                emitted.push(tick * 5);
                deadline = next;
            }
        }
        assert!((59..=61).contains(&emitted.len()), "emissions={}", emitted.len());
        assert!(emitted.windows(2).all(|w| w[1] - w[0] == 15 || w[1] - w[0] == 20));
        // Lower tier rates and off.
        assert!(levels_deadline(0, 0.0, 0).is_none());
        let mut deadline = 0.0;
        let mut count = 0;
        for tick in 0..200u64 {
            if let Some(next) = levels_deadline(tick * 5, deadline, 10) {
                count += 1;
                deadline = next;
            }
        }
        assert_eq!(count, 10);
        // A stall resynchronizes: one emission, next a full interval out.
        let next = levels_deadline(10_000, 0.0, 60).unwrap();
        assert!(next > 10_000.0 && next < 10_017.0);
    }

    #[test]
    fn fixed_track_entry_centre_monoizes_every_input_shape() {
        // Ruling baseline: one-sided peak reaches Master at
        // the same level (entry sum + unity centre pan).
        let mut left_only = vec![0.5, 0.0, -0.25, 0.0];
        centre_monoize_fixed_track(&mut left_only);
        assert_eq!(left_only, vec![0.5, 0.5, -0.25, -0.25]);
        let mut right_only = vec![0.0, 0.5, 0.0, -0.25];
        centre_monoize_fixed_track(&mut right_only);
        assert_eq!(right_only, vec![0.5, 0.5, -0.25, -0.25]);
        // Identical signal on both channels rises (sum).
        let mut mono = vec![0.5, 0.5, -0.25, -0.25];
        centre_monoize_fixed_track(&mut mono);
        assert_eq!(mono, vec![1.0, 1.0, -0.5, -0.5]);
        // Opposite phase cancels: nature of monoizing.
        let mut stereo = vec![0.5, -0.5, 0.75, 0.25];
        centre_monoize_fixed_track(&mut stereo);
        assert_eq!(stereo, vec![0.0, 0.0, 1.0, 1.0]);
    }

    #[test]
    fn fault_slot_silences_track_unless_manually_bypassed() {
        let events: EventSink = std::sync::Arc::new(|_| {});
        let make = |configured_bypassed: bool| ChainSlot {
            slot_id: "bad".into(),
            signature: String::new(),
            bypassed: true,
            plugin: None,
            builtin: None,
            builtin_processor: None,
            failed: true,
            fault: true,
            configured_bypassed,
            diag_in_db: -120.0,
            diag_out_db: -120.0,
            diag_processed: false,
            held_builtin_gr_db: 0.0,
            held_builtin_clip: false,
            held_builtin_in_db: -120.0,
            held_builtin_out_db: -120.0,
            held_builtin_gate_open: None,
            process_failures: 0,
            process_cooldown_blocks: 0,
            needs_rebuild: false,
        };
        let mut block = vec![0.5, 0.5];
        process_chain(&mut [make(false)], &mut block, false, &events);
        assert_eq!(block, vec![0.0, 0.0], "fault: no dry pass");
        let mut block = vec![0.5, 0.5];
        process_chain(&mut [make(true)], &mut block, false, &events);
        assert_eq!(block, vec![0.5, 0.5], "manual bypass passes dry");
    }

    #[test]
    fn master_out_gate_is_post_master_single_buffer() {
        // One Master OUT buffer is gated once, then split.
        // Gated start snaps shut: no leak.
        let mut master_out = vec![0.5; 480];
        let mut gain = None;
        apply_master_out_gate(&mut master_out, true, &mut gain);
        assert!(master_out.iter().all(|sample| *sample == 0.0));
        // Opening ramps over 5 ms (240 frames).
        let mut master_out = vec![0.5; 480];
        apply_master_out_gate(&mut master_out, false, &mut gain);
        assert!(master_out[0] > 0.0 && master_out[0] < 0.5);
        assert!(master_out
            .chunks_exact(2)
            .map(|frame| frame[0])
            .collect::<Vec<_>>()
            .windows(2)
            .all(|w| w[1] >= w[0]));
        // The ramp reaches exact unity, with no float residual.
        assert_eq!(master_out[478], 0.5);
        // Closing ramps back to exact silence by the end of the block.
        let mut master_out = vec![0.5; 480];
        apply_master_out_gate(&mut master_out, true, &mut gain);
        assert!(master_out[0] < 0.5);
        assert!(master_out
            .chunks_exact(2)
            .map(|frame| frame[0])
            .collect::<Vec<_>>()
            .windows(2)
            .all(|w| w[1] <= w[0]));
        assert_eq!(master_out[478], 0.0);
        // A following gated block is exact silence throughout.
        let mut master_out = vec![-0.5; 480];
        apply_master_out_gate(&mut master_out, true, &mut gain);
        assert!(master_out.iter().all(|sample| *sample == 0.0));
    }

    #[test]
    fn master_out_gate_snaps_shut_when_send_starts_after_idle() {
        // Idle / mic-test alone: gate held open at unity.
        let mut ramp = None;
        let mut previous_send_live = false;
        let mut master_out = vec![0.5; 480];
        apply_master_out_gate_for_send(
            &mut master_out, true, false, &mut previous_send_live, &mut ramp,
        );
        assert_eq!(master_out[478], 0.5);
        // Send starts with PTT closed: first block is exact
        // silence, no 5 ms ramp-down leak.
        let mut master_out = vec![0.5; 480];
        apply_master_out_gate_for_send(
            &mut master_out, true, true, &mut previous_send_live, &mut ramp,
        );
        assert!(master_out.iter().all(|sample| *sample == 0.0));
        // Key press during the live send still ramps open.
        let mut master_out = vec![0.5; 480];
        apply_master_out_gate_for_send(
            &mut master_out, false, true, &mut previous_send_live, &mut ramp,
        );
        assert!(master_out[0] > 0.0 && master_out[0] < 0.5);
        assert_eq!(master_out[478], 0.5);
    }

    #[test]
    fn call_mute_alone_gates_whole_master_out_post_master() {
        // Mute (no PTT) silences every strip in Master OUT, not
        // just voice: the gate input is voice_send_muted OR
        // push_to_talk_gated on the single summed buffer.
        let mut ramp = None;
        let mut previous_send_live = false;
        let mut master_out = vec![0.5; 480];
        apply_master_out_gate_for_send(
            &mut master_out,
            true || false,
            true,
            &mut previous_send_live,
            &mut ramp,
        );
        assert!(master_out.iter().all(|sample| *sample == 0.0));
        // No live send: mic test / Monitor alone hears Master
        // OUT even while muted (gate held open).
        let mut master_out = vec![0.5; 480];
        apply_master_out_gate_for_send(
            &mut master_out,
            true || false,
            false,
            &mut previous_send_live,
            &mut ramp,
        );
        assert_eq!(master_out[478], 0.5);
    }

    #[test]
    fn held_peaks_keep_transients_between_emissions() {
        let mut peaks = HashMap::new();
        accumulate_peak(&mut peaks, "voice-mic", -30.0, -32.0, false);
        accumulate_peak(&mut peaks, "voice-mic", -3.0, -40.0, true);
        accumulate_peak(&mut peaks, "voice-mic", -20.0, -21.0, false);
        assert_eq!(peaks["voice-mic"], (-3.0, -21.0, true));
    }
}
