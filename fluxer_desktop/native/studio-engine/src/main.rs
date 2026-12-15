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
//! silences only that track (never dry pass past a visible
//! insert, manual bypass excepted), never a crash loop.

mod capture;
#[cfg(windows)]
mod capture_windows;
mod config;
mod dsp;
mod graph;
mod vst3;
#[cfg(target_os = "linux")]
mod vst3_linux;
#[cfg(windows)]
mod vst3_windows;

use capture::{
    spawn_capture, CaptureHandle, CaptureKind, CaptureStallTracker, EventSink, Ring,
    CAPTURE_RING_CAPACITY_FRAMES,
};
use config::{validate_process_loopback_target, Activity, EngineConfig};
use dsp::{
    apply_preamp, block_peak, block_rms, clamp_output, clipped, encode_pcm_frame, peak_db, peak_db_channel, BuiltinKind, BuiltinProcessor, DelayLine,
    LoopGainGuard, SilenceDetector, BLOCK_FRAMES,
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
    // Derived from the canonical config: only the displayed
    // additional input's selection (and its track-off state)
    // can rebuild captures. Hidden legacy inputs/strips
    // changing in the saved profile rebuild and sound nothing.
    let config = EngineConfig::from_profile(profile);
    let additional = config.mixer_inputs.first();
    let additional_inactive = config
        .additional_input_id
        .as_deref()
        .and_then(|id| config.node_strip(id))
        .is_some_and(|strip| strip.inactive);
    serde_json::json!({
        "mic": profile.get("voiceFx").and_then(|v| v.get("inputDeviceId")),
        "additional": additional.map(|input| serde_json::json!([
            input.source_id,
            input.input_kind,
            input.input_group,
            input.device_id,
            input.target_process_id,
            input.target_process_name,
            input.channel_pair_start,
        ])),
        // Designated audio-share output: re-designating it (or
        // toggling audio share) rebuilds only captures.
        "audioShareEnabled": profile.get("settings").and_then(|v| v.get("audioShareEnabled")),
        "audioShareOutput": profile.get("settings").and_then(|v| v.get("audioShareOutput")),
        "own": profile.get("ownProcessId"),
        "voice": voice_needed,
        "mixerInputCap": mixer_input_ids,
        "audioShareCap": audio_share_needed,
        "additionalInactive": additional_inactive,
    })
    .to_string()
}

/// Structural identity of the displayed insert chains for
/// rebuilds, derived from the canonical engine config so
/// hidden legacy chains (extra strips/buses, Master inserts,
/// beyond-capacity wells) neither rebuild nor sound. Only
/// fields that require (re)creating or unloading a processor
/// belong here: identity/order, module, enabled, built-in
/// kind. Name, state, builtinParams and bypass apply live
/// without touching instances (see sync_chain_live).
fn chain_key(profile: &serde_json::Value, voice_needed: bool, nodes_needed: bool) -> String {
    let config = EngineConfig::from_profile(profile);
    let slot_key = |slot: &config::SlotConfig| {
        serde_json::json!([
            slot.id,
            slot.path,
            slot.class_id,
            slot.enabled,
            slot.builtin_kind.map(|kind| format!("{kind:?}")),
        ])
    };
    // Blacklist matching is case-insensitive and order-free, so
    // the key is too: reordering entries never rebuilds.
    let mut blacklist: Vec<String> =
        config.blacklist.iter().map(|entry| entry.to_lowercase()).collect();
    blacklist.sort();
    blacklist.dedup();
    serde_json::json!({
        "slots": config.slots.iter().map(&slot_key).collect::<Vec<_>>(),
        "blacklist": blacklist,
        "nodeSlots": config.node_slots.iter().map(|(node_id, slots)| {
            serde_json::json!([node_id, slots.iter().map(&slot_key).collect::<Vec<_>>()])
        }).collect::<Vec<_>>(),
        "nodes": nodes_needed,
        "voice": voice_needed,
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
    /// External instance still loading (preload pending or
    /// editor placeholder): not failed, but the track is
    /// silent until the instance attaches or the load fails.
    /// Passing dry while loading would send raw audio past a
    /// visible insert, exactly like a fault dry pass.
    loading: bool,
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
    /// Consecutive process() failures and the fault-silence
    /// cooldown before the next retry; repeated failure
    /// requests a chain rebuild (fresh instance) instead of
    /// staying faulted until an unrelated structural edit.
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
/// Insert a placeholder at the configured position instead;
/// the normal editor path preloads it and retries, and the next
/// rebuild preserves/replaces it by slot id + signature. The
/// placeholder is in the loading state: its track is silent
/// (manual bypass excepted) until the instance attaches, never
/// dry past a visible insert.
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
        loading: slot.enabled && slot.builtin_kind.is_none(),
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

/// Mark slots whose external instance is still loading (preload
/// pending) as loading, not failed: the immediate rebuild leaves
/// them placeholders, and reporting them failed while a
/// slow/licensing plug-in loads would mislead the UI into a load
/// error. Loading silences the track (manual bypass excepted)
/// until attach or failure; it never passes dry.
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
            if slot.plugin.is_none() {
                slot.loading = true;
            }
        }
    }
}

/// Mark requested preload slots failed when the preload itself
/// died (thread spawn failure / preload thread terminated /
/// preload timeout): otherwise they would stay "loading"
/// forever with no error.
fn mark_preload_failed(
    chain: &mut Vec<ChainSlot>,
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
            "master" => None,
            node_id => node_chains.get_mut(node_id),
        };
        if let Some(slot) = target.and_then(|live| {
            live.iter_mut()
                .find(|slot| slot.slot_id == slot_id && slot.plugin.is_none())
        }) {
            slot.failed = true;
            slot.fault = true;
            slot.loading = false;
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
/// Both sit after the Master sum (Master itself is
/// meter-only), so the whole Master OUT is gated once for
/// every listener (Fluxer track, Discord, local Monitor
/// playback, mic test) — this supersedes the old pre-master
/// voice-mic mute, under which other strips kept sounding.
/// A 5 ms linear ramp avoids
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
    blocked: bool,
    send_live: bool,
    previous_send_live: &mut bool,
    ramp_step_state: &mut Option<u16>,
) {
    // Explicit no-send (unresolved sync / fixed capture
    // failure) snaps shut even mid-send: ramping down would
    // leak the previously synced device into a live Discord
    // or Fluxer send. Mute/PTT changes still ramp, and
    // recovery ramps back open for click avoidance.
    if send_live && blocked {
        *ramp_step_state = Some(0);
    } else if send_live && !*previous_send_live && gated {
        *ramp_step_state = None;
    }
    *previous_send_live = send_live;
    apply_master_out_gate(
        master_out,
        (gated || blocked) && send_live,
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
    node_chains: &'a NodeChains,
) -> impl Iterator<Item = &'a ChainSlot> + 'a {
    chain
        .iter()
        .chain(node_chains.values().flat_map(|slots| slots.iter()))
}

fn all_chain_slots_mut<'a>(
    chain: &'a mut [ChainSlot],
    node_chains: &'a mut NodeChains,
) -> impl Iterator<Item = &'a mut ChainSlot> + 'a {
    chain
        .iter_mut()
        .chain(node_chains.values_mut().flat_map(|slots| slots.iter_mut()))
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
        #[cfg(target_os = "linux")]
        {
            println!("{}", crate::capture::list_audio_json());
            return;
        }
        #[cfg(not(any(windows, target_os = "linux")))]
        {
            println!(
                "{}",
                serde_json::json!({"capture": [], "render": [], "processes": [],
                    "error": "audio enumeration is unsupported on this platform"})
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
        "platform": if cfg!(windows) { "windows" } else if cfg!(target_os = "linux") { "linux" } else { "unsupported" },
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
                let gate_seq = command.get("gateSeq").and_then(|v| v.as_u64()).unwrap_or(0);
                let applied = {
                    let mut guard = shared.lock().unwrap();
                    guard.activity = Activity::from_value(&command);
                    (
                        guard.activity.voice_send_muted,
                        guard.activity.push_to_talk_gated,
                        guard.activity.master_send_blocked,
                    )
                };
                // Gate ack: emitted only after the activity (and
                // its mute/PTT/masterSendBlocked gate) is stored
                // in shared state the audio loop reads. Main must
                // not claim a gate applied without this echo.
                events(serde_json::json!({
                    "type": "activity-ack",
                    "gateSeq": gate_seq,
                    "voiceSendMuted": applied.0,
                    "pushToTalkGated": applied.1,
                    "masterSendBlocked": applied.2,
                }));
                let mut guard = shared.lock().unwrap();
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
    /// state 'no-input'); other inputs keep sounding. The bool
    /// is the kind's frame-absence-is-a-fault verdict (endpoint
    /// only; see CaptureKind::frame_absence_is_fault), carried
    /// here because the kind itself is consumed by the spawn.
    mixer_inputs: Vec<(String, Option<CaptureHandle>, Arc<Ring>, bool)>,
    /// Designated audio-share output capture (direct, no strip).
    audio_share: Option<(CaptureHandle, Arc<Ring>)>,
    generation: u64,
}

impl Captures {
    fn stop_all(&mut self) {
        if let Some(handle) = self.mic.take() {
            handle.stop();
        }
        for (_, handle, _, _) in self.mixer_inputs.drain(..) {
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
            .map(|(slot, chain_name)| serde_json::json!({
                "slotId": slot.slot_id,
                "latencySamples": slot.latency_samples(),
                "failed": slot.failed,
                "loading": slot.loading,
                "bypassed": slot.bypassed,
                "chain": chain_name,
            })).collect::<Vec<_>>(),
    }));
    compensation_frames
}

type PreloadResult = HashMap<String, (String, LoadedPlugin)>;

/// One finished preload slot, reported as soon as it completes:
/// a slow or hung plug-in must not delay the attach (or the
/// failure badge) of every slot queued behind it.
enum PreloadMsg {
    Loaded { key: String, signature: String, plugin: LoadedPlugin },
    Failed { key: String, signature: String },
    Done,
}

/// A running preload job. `remaining` holds the (key,
/// signature) pairs not yet reported; the job times out into
/// fault (see PRELOAD_TIMEOUT) instead of leaving its slots
/// loading forever behind a hung vendor load.
struct PreloadJob {
    requested: Vec<(String, String)>,
    remaining: Vec<(String, String)>,
    rx: std::sync::mpsc::Receiver<PreloadMsg>,
    /// Last completion (or spawn): timeout is per slot, so a
    /// queue of legitimately slow loads is not faulted for
    /// total time, only a hung slot is.
    last_progress: std::time::Instant,
    cancelled: Arc<AtomicBool>,
}

/// Preload timeout: a slot whose load has not reported within
/// this window transitions to fault (track silent, load-failed
/// badge with the timeout reason). The vendor load thread
/// cannot be killed safely; it is told to stop between slots
/// and its late results are discarded.
const PRELOAD_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

/// Load VST3 slots on a side thread (the chain already rebuilt
/// immediately; loading slots silence their track, manual
/// bypass excepted, until they attach). Entries are (preload
/// key, slot): the key namespaces node-chain copies while
/// load-failed events still report the real slot id. Each
/// completion is sent as it happens. Preloaded plugins carry
/// their slot signature (path|classId) so a config change
/// during preload cannot attach the old plugin to a re-pointed
/// slot with the same id. `plugin-loading` is emitted for
/// every requested slot up front (queued slots are loading
/// too), and again by the thread when its load actually
/// starts. Returns None when the thread cannot spawn.
fn spawn_preload(
    needed: Vec<(String, config::SlotConfig)>,
    events: &EventSink,
) -> Option<PreloadJob> {
    let requested: Vec<(String, String)> =
        needed.iter().map(|(key, slot)| (key.clone(), slot_signature(slot))).collect();
    for (_, slot) in &needed {
        events(serde_json::json!({
            "type": "plugin-loading", "slotId": slot.id,
        }));
    }
    let (tx, rx) = std::sync::mpsc::channel();
    let preload_events = events.clone();
    let cancelled = Arc::new(AtomicBool::new(false));
    let thread_cancelled = cancelled.clone();
    std::thread::Builder::new()
        .name("vst3-preload".into())
        .spawn(move || {
            // Plug-in DLLs expect COM/OLE initialized on the thread
            // that loads/initializes them (GUI, drag-drop, licensing
            // helpers); without it authorized plug-ins fail en masse.
            let _com = vst3::init_com_sta();
            for (key, slot) in &needed {
                if thread_cancelled.load(Ordering::SeqCst) {
                    break;
                }
                // Breadcrumb before risky vendor load code: if the
                // engine dies here, Electron can name this slot.
                preload_events(serde_json::json!({
                    "type": "plugin-loading", "slotId": slot.id,
                }));
                match vst3::load_plugin(slot) {
                    Ok(plugin) => {
                        if thread_cancelled.load(Ordering::SeqCst) {
                            // Timed out while loading: discard the
                            // late instance instead of attaching it
                            // over the fault state.
                            drop(plugin);
                            break;
                        }
                        let _ = tx.send(PreloadMsg::Loaded {
                            key: key.clone(),
                            signature: slot_signature(slot),
                            plugin,
                        });
                    }
                    Err(error) => {
                        preload_events(serde_json::json!({
                            "type": "load-failed",
                            "slotId": slot.id,
                            "reason": error,
                        }));
                        let _ = tx.send(PreloadMsg::Failed {
                            key: key.clone(),
                            signature: slot_signature(slot),
                        });
                    }
                }
            }
            let _ = tx.send(PreloadMsg::Done);
        })
        .ok()?;
    Some(PreloadJob {
        remaining: requested.clone(),
        requested,
        rx,
        last_progress: std::time::Instant::now(),
        cancelled,
    })
}

/// Attach one freshly loaded instance to its chain slot.
/// Returns false (instance retired off the audio loop) when
/// the slot vanished,
/// was re-pointed at another plug-in during the load, or
/// already has an instance.
fn attach_preloaded(
    chain: &mut Vec<ChainSlot>,
    node_chains: &mut NodeChains,
    config: &EngineConfig,
    key: &str,
    signature: &str,
    plugin: LoadedPlugin,
) -> bool {
    let (chain_key, slot_id) = parse_preload_key(key);
    let target: Option<&mut Vec<ChainSlot>> = match chain_key.as_str() {
        "voice" => Some(chain),
        "master" => None,
        node_id => node_chains.get_mut(node_id),
    };
    let Some(slot) = target.and_then(|live| {
        live.iter_mut().find(|slot| {
            slot.slot_id == slot_id && slot.signature == signature && slot.plugin.is_none()
        })
    }) else {
        // Stale instance: its Drop waits on the plug-in
        // UI/editor thread, so retire it off this audio loop
        // instead of stalling every track on teardown.
        vst3::retire_plugin(plugin);
        return false;
    };
    slot.plugin = Some(plugin);
    slot.failed = false;
    slot.fault = false;
    slot.loading = false;
    slot.process_failures = 0;
    slot.process_cooldown_blocks = 0;
    slot.needs_rebuild = false;
    if let Some(cfg) = configured_slots(config).find(|cfg| cfg.id == slot.slot_id) {
        slot.bypassed = cfg.bypassed;
        slot.configured_bypassed = cfg.bypassed;
    } else {
        slot.bypassed = slot.configured_bypassed;
    }
    true
}

/// Mark one preload slot failed in its chain (its load-failed
/// event was already emitted by the preload thread).
fn mark_preload_slot_failed(
    chain: &mut Vec<ChainSlot>,
    node_chains: &mut NodeChains,
    key: &str,
    signature: &str,
) {
    let (chain_key, slot_id) = parse_preload_key(key);
    let target: Option<&mut Vec<ChainSlot>> = match chain_key.as_str() {
        "voice" => Some(chain),
        "master" => None,
        node_id => node_chains.get_mut(node_id),
    };
    if let Some(slot) = target.and_then(|live| {
        live.iter_mut().find(|slot| {
            slot.slot_id == slot_id && slot.signature == signature && slot.plugin.is_none()
        })
    }) {
        slot.failed = true;
        slot.fault = true;
        slot.loading = false;
    }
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
    let mut node_chains: NodeChains = HashMap::new();
    let mut chain_version = u64::MAX;
    // Identity of the config whose live slot params/bypass were
    // last synced into the chains (see sync_chain_live).
    let mut live_synced_config: Option<Arc<EngineConfig>> = None;
    let mut silence = SilenceDetector::new();
    // None / Some("silent") / Some("no-capture"): capture not
    // established warns too, not only established silence.
    let mut silence_warned: Option<&'static str> = None;
    // Source id the aggregate silence warning is reported under
    // (first captured mixer input), so clearing it targets the
    // same strip even after the needed set changes.
    let mut silence_source: Option<String> = None;
    // Audio-share direct capture has its own detector: an
    // ASIO-output DAW chosen through WASAPI loopback is silent
    // on the share path even when a mixer input has signal, and
    // share-only use captures no mixer input at all.
    let mut share_silence = SilenceDetector::new();
    let mut share_silence_warned: Option<&'static str> = None;
    let mut fixed_capture_warned = false;
    // Fixed-track frame-arrival proof: a capture that stops
    // delivering frames (not merely silent samples) faults
    // within the tracker deadline, blocks Master OUT in this
    // process immediately, and recovers on the first new frame.
    let mut fixed_stall = CaptureStallTracker::new();
    // Additional-input frame-arrival proof, same tracker and
    // deadlines as the fixed track (start grace 2.5 s, frame
    // absence 1.5 s). A named capture error/retry (Windows
    // device invalidation, exclusive contention: classified
    // error emitted, backoff capped at 5 s) freezes the
    // deadline instead of faulting over that error; the next
    // opening attempt gets the full start grace. It applies
    // only while the additional
    // capture is an endpoint: a monitor / app-output selection
    // may legitimately deliver no packets while idle
    // (empty-but-valid), so frame absence there is silence,
    // not a stall. A stalled additional input silences only
    // its own strip (the ring pull zero-fills) with a named
    // fault on that strip; Master OUT, the fixed track, Bus1
    // and the call continue, unlike the fixed fault which
    // blocks Master. Recovery is the first new frame.
    let mut additional_stall = CaptureStallTracker::new();
    let mut additional_stall_warned = false;
    let mut additional_stall_source: Option<String> = None;
    // Direct-share capture proof counters (diagnostics: a
    // silent designated output and a stalled capture both read
    // as silence; frames/age tell them apart).
    let mut share_last_frames: u64 = 0;
    let mut share_last_advance_ms: Option<u64> = None;
    // Suppression proof accumulation since the last diagnostics
    // emission, plus the last emitted suppression state key.
    let mut suppressed_peak_max: f32 = 0.0;
    let mut last_suppression_key: Option<String> = None;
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
    // Dynamic loop-gain guards for external VST3 internal gain
    // on the self-capture path (static cap cannot see it):
    // (additional chain, Bus chain) allowances cached per config
    // identity, guards reset whenever the config identity moves.
    let mut loop_guards = (LoopGainGuard::default(), LoopGainGuard::default());
    let mut loop_guard_plan: Option<((u64, u64), (Option<f32>, Option<(f32, f32)>))> = None;
    // VST3 preload: new/changed plugins load on a side thread;
    // chains rebuild immediately with loading placeholders for
    // the missing slots (built-ins effective at once, loading
    // tracks silent) and each instance attaches at a block
    // boundary as soon as its own load finishes.
    let mut preload_rx: Option<PreloadJob> = None;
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
    let mut reported_chain_state: Vec<(String, bool, bool, bool, bool)> = Vec::new();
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
                    emit_latency(&chain, &node_chains, &config, &events);
            }
        }

        // Routing-aware capture need (track-off releases capture;
        // sends into an active destination wake their source).
        let voice_needed = config.voice_capture_needed(&activity);
        let mixer_inputs_needed = config.any_mixer_input_capture_needed(&activity);
        let audio_share_needed = config.audio_share_capture_needed(&activity);
        // Node chains run whenever any destination is produced
        // or metered (call / share / Discord / monitor / mic test).
        let nodes_needed = activity.any_audio();

        // (Re)build captures + chain when config/activity changes.
        if capture_version != captures.generation {
            captures.generation = capture_version;
            // New capture instances: fresh stall grace/baseline
            // (a live fault stays latched until frames advance)
            // and fresh share proof counters.
            share_last_frames = 0;
            share_last_advance_ms = None;
            captures.stop_all();
            mic_ring.clear();
            // Baseline after the old capture stopped, so its
            // last frames cannot fake the new capture's proof.
            fixed_stall.rearm(
                started.elapsed().as_millis() as u64,
                mic_ring.frames_pushed(),
            );
            if voice_needed {
                captures.mic = Some(spawn_capture(
                    CaptureKind::Endpoint {
                        device_id: config.mic_device_id.clone(),
                        channel_pair_start: 0,
                    },
                    mic_ring.clone(),
                    events.clone(),
                    "voice-mic".to_string(),
                ));
            }
            // One capture per needed mixer input, under its own
            // source id/strip. A failed kind (unsupported,
            // process-loopback validation) keeps an entry with
            // no handle so its level reports 'no-input' instead
            // of vanishing or faking signal.
            for (source_id, kind) in mixer_input_capture_kinds(&config, &activity, &events) {
                let ring = Arc::new(Ring::new(CAPTURE_RING_CAPACITY_FRAMES));
                let frame_absence_is_fault =
                    kind.as_ref().is_some_and(|kind| kind.frame_absence_is_fault());
                let handle = kind.map(|kind| {
                    spawn_capture(kind, ring.clone(), events.clone(), source_id.clone())
                });
                captures
                    .mixer_inputs
                    .push((source_id, handle, ring, frame_absence_is_fault));
            }
            // Additional capture rebuilt (device/kind change):
            // fresh stall grace/baseline against the new ring,
            // a live fault staying latched until frames advance
            // (same rearm contract as the fixed track). The new
            // ring starts at zero frames, so its baseline is 0.
            additional_stall.rearm(started.elapsed().as_millis() as u64, 0);
            if audio_share_needed {
                if let Some(kind) = audio_share_capture_kind(&config, &events) {
                    let ring = Arc::new(Ring::new(CAPTURE_RING_CAPACITY_FRAMES));
                    let handle =
                        spawn_capture(kind, ring.clone(), events.clone(), "audio-share".to_string());
                    captures.audio_share = Some((handle, ring));
                }
            }
        }
        // Preload completions attach/fail per slot as they
        // arrive: a slow plug-in queued first must not delay
        // the attach or the failure badge of the slots behind
        // it, and no slot passes dry while it loads.
        let mut preload_finished: Option<Vec<(String, String)>> = None;
        let mut preload_latency_dirty = false;
        if let Some(job) = &mut preload_rx {
            loop {
                match job.rx.try_recv() {
                    Ok(PreloadMsg::Loaded { key, signature, plugin }) => {
                        job.last_progress = std::time::Instant::now();
                        job.remaining
                            .retain(|(k, sig)| !(k == &key && sig == &signature));
                        if attach_preloaded(
                            &mut chain,
                            &mut node_chains,
                            &config,
                            &key,
                            &signature,
                            plugin,
                        ) {
                            preload_latency_dirty = true;
                        }
                    }
                    Ok(PreloadMsg::Failed { key, signature }) => {
                        job.last_progress = std::time::Instant::now();
                        job.remaining
                            .retain(|(k, sig)| !(k == &key && sig == &signature));
                        mark_preload_slot_failed(
                            &mut chain,
                            &mut node_chains,
                            &key,
                            &signature,
                        );
                        // A pending editor for this slot must fail
                        // once, not retry the load (and its popups)
                        // every tick.
                        editor_load_attempts.insert(signature);
                    }
                    Ok(PreloadMsg::Done) => {
                        if !job.remaining.is_empty() {
                            let keys: Vec<String> =
                                job.remaining.iter().map(|(key, _)| key.clone()).collect();
                            mark_preload_failed(
                                &mut chain,
                                &mut node_chains,
                                &keys,
                                &events,
                                "preload ended without reporting a result for this slot",
                            );
                        }
                        preload_finished = Some(job.requested.clone());
                        break;
                    }
                    Err(std::sync::mpsc::TryRecvError::Empty) => break,
                    Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                        // Preload thread died without reporting
                        // (panic in vendor load code): unreported
                        // slots surface as failed, not loading
                        // forever.
                        if !job.remaining.is_empty() {
                            let keys: Vec<String> =
                                job.remaining.iter().map(|(key, _)| key.clone()).collect();
                            for (_, signature) in &job.remaining {
                                editor_load_attempts.insert(signature.clone());
                            }
                            mark_preload_failed(
                                &mut chain,
                                &mut node_chains,
                                &keys,
                                &events,
                                "preload thread terminated before reporting a result",
                            );
                        }
                        preload_finished = Some(job.requested.clone());
                        break;
                    }
                }
            }
            if preload_finished.is_none() && job.last_progress.elapsed() > PRELOAD_TIMEOUT {
                // Hung vendor load: transition unreported slots
                // to fault now. The thread is told to stop
                // between slots; a late instance is discarded.
                job.cancelled.store(true, Ordering::SeqCst);
                if !job.remaining.is_empty() {
                    let keys: Vec<String> =
                        job.remaining.iter().map(|(key, _)| key.clone()).collect();
                    for (_, signature) in &job.remaining {
                        editor_load_attempts.insert(signature.clone());
                    }
                    mark_preload_failed(
                        &mut chain,
                        &mut node_chains,
                        &keys,
                        &events,
                        "plug-in load timed out after 60 s (stage=preload-timeout); track silenced, retry by re-selecting the plug-in",
                    );
                }
                preload_finished = Some(job.requested.clone());
            }
        }
        if let Some(requested) = preload_finished {
            preload_rx = None;
            if preload_latency_dirty {
                applied_compensation_frames =
                    emit_latency(&chain, &node_chains, &config, &events);
            }
            // Slots added/re-pointed while this preload ran were
            // not in its request list: queue them now instead of
            // leaving them loading until the next unrelated
            // config change. Requested slots that failed were
            // already reported and are not retried here.
            let missing: Vec<(String, config::SlotConfig)> =
                needed_preload(&config, voice_needed, nodes_needed, &chain, &node_chains)
                    .into_iter()
                    .filter(|(key, slot)| {
                        !requested.iter().any(|(requested_key, signature)| {
                            requested_key == key && signature == &slot_signature(slot)
                        })
                    })
                    .collect();
            if !missing.is_empty() {
                mark_preload_loading(&mut chain, "voice", &missing);
                for (node_id, slots) in node_chains.iter_mut() {
                    mark_preload_loading(slots, node_id, &missing);
                }
                let missing_keys: Vec<String> =
                    missing.iter().map(|(key, _)| key.clone()).collect();
                preload_rx = spawn_preload(missing, &events);
                if preload_rx.is_none() {
                    mark_preload_failed(
                        &mut chain,
                        &mut node_chains,
                        &missing_keys,
                        &events,
                        "could not spawn the plug-in preload thread",
                    );
                }
            }
        } else if preload_latency_dirty {
            applied_compensation_frames =
                emit_latency(&chain, &node_chains, &config, &events);
        }
        if chain_version_now != chain_version {
            chain_version = chain_version_now;
            // Which VST3 slots need a (re)load? Reusable live
            // instances and built-ins rebuild instantly.
            let needed = needed_preload(&config, voice_needed, nodes_needed, &chain, &node_chains);
            // Rebuild immediately, even while external slots are
            // still loading: built-in inserts, reorders,
            // removals and reusable instances
            // take effect on this block. The previous behaviour
            // deferred the whole rebuild behind the preload, so a
            // slow/licensing/hung plug-in load made every newly
            // inserted built-in (and every other structural edit)
            // ineffective until the load finished. Missing
            // external slots are loading placeholders (their
            // track silent, manual bypass excepted) and attach
            // as each load completes; other tracks and the call
            // continue.
            let editor_keep: Vec<String> = pending_editors
                .iter()
                .cloned()
                .chain(all_chain_slots(&chain, &node_chains).filter(|slot| slot.plugin.as_ref().is_some_and(|plugin| plugin.has_editor())).map(|slot| slot.slot_id.clone()))
                .collect();
            let mut preloaded = HashMap::new();
            (chain, node_chains) = rebuild_all_chains(
                &config,
                voice_needed,
                nodes_needed,
                &editor_keep,
                &events,
                std::mem::take(&mut chain),
                std::mem::take(&mut node_chains),
                &mut preloaded,
            );
            if !needed.is_empty() {
                mark_preload_loading(&mut chain, "voice", &needed);
                for (node_id, slots) in node_chains.iter_mut() {
                    mark_preload_loading(slots, node_id, &needed);
                }
            }
            applied_compensation_frames = emit_latency(&chain, &node_chains, &config, &events);
            if !needed.is_empty() && preload_rx.is_none() {
                let needed_keys: Vec<String> =
                    needed.iter().map(|(key, _)| key.clone()).collect();
                preload_rx = spawn_preload(needed, &events);
                if preload_rx.is_none() {
                    mark_preload_failed(
                        &mut chain,
                        &mut node_chains,
                        &needed_keys,
                        &events,
                        "could not spawn the plug-in preload thread",
                    );
                }
            }
            // If a preload is already running for an older config,
            // its completions attach against the latest chains
            // (signature-checked) and its finish re-queues any
            // still-missing slots; the immediate rebuild above
            // already applied everything else.
        }
        // Live slot sync: parameter/bypass-only configures bump
        // neither capture nor chain version, so apply them to the
        // existing instances here instead of rebuilding chains.
        if live_synced_config
            .as_ref()
            .is_none_or(|synced| !Arc::ptr_eq(synced, &config))
        {
            sync_chain_live(&mut chain, &config.slots, config::TRACK_INSERT_CAPACITY);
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
        for slot in all_chain_slots_mut(&mut chain, &mut node_chains) {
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
            applied_compensation_frames = emit_latency(&chain, &node_chains, &config, &events);
        }

        // Repeated process() failure: drop the instance (state
        // captured on unload) and force a rebuild so preload
        // loads a fresh one; the track stays silent meanwhile.
        if preload_rx.is_none()
            && all_chain_slots(&chain, &node_chains)
                .any(|slot| slot.needs_rebuild)
        {
            for slot in all_chain_slots_mut(&mut chain, &mut node_chains) {
                if slot.needs_rebuild {
                    if let Some(plugin) = slot.plugin.as_mut() {
                        plugin.request_state_capture();
                    }
                    // Retire off the audio loop: Drop waits for
                    // the plug-in UI thread ack (bounded 3 s)
                    // and must not stall the call. The slot is
                    // already out of processing and its track
                    // stays silent until the fresh instance
                    // attaches (never dry).
                    if let Some(plugin) = slot.plugin.take() {
                        vst3::retire_plugin(plugin);
                    }
                    slot.failed = false;
                    slot.loading = true;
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
            for slot in all_chain_slots_mut(&mut chain, &mut node_chains) {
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
                for slot in all_chain_slots_mut(&mut chain, &mut node_chains) {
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
            if request.action == "close-editor" {
                // Cancel a still-loading pending open too: the
                // close is the latest intent, so the editor
                // must not pop up when the load lands.
                pending_editors.retain(|pending| pending != &slot_id);
            }
            if request.action == "close-editor" || request.action == "editor-always-on-top" {
                for slot in all_chain_slots_mut(&mut chain, &mut node_chains) {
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
                    // preload thread (the track is silent while
                    // loading, manual bypass excepted) and retry
                    // the editor when it lands. Never load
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
                            slot.loading = true;
                            slot.failed = false;
                            slot.fault = false;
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
                                if preload_rx.is_none() {
                                    slot.loading = false;
                                    slot.failed = true;
                                    slot.fault = true;
                                    events(serde_json::json!({
                                        "type": "load-failed",
                                        "slotId": slot_id,
                                        "reason": "could not spawn the plug-in preload thread",
                                    }));
                                }
                            }
                            if !pending_editors.contains(&slot_id) {
                                pending_editors.push(slot_id);
                            }
                            continue;
                        }
                    }
                    match slot.plugin.as_mut() {
                    Some(plugin) => {
                        // Breadcrumb only when a fresh creation
                        // actually queues: a repeat open coalesced
                        // into the in-flight creation must not
                        // re-arm Electron's creation deadline (the
                        // UI/editor thread emits editor-opening at
                        // creation start), and a focus request is
                        // not a creation.
                        match plugin.open_editor(request.always_on_top, request.position) {
                            Ok(crate::vst3::EditorOpenOutcome::Queued) => {
                                events(serde_json::json!({
                                    "type": "editor-opening", "slotId": slot_id,
                                }));
                            }
                            Ok(_) => {}
                            Err(error) => {
                            // A `stage=<name>: ` prefix in the
                            // error names the failure stage
                            // (e.g. editor-open-timeout on a retry
                            // against a hung editor thread);
                            // anything else is the ui-thread stage.
                            let (stage, detail) = match error
                                .strip_prefix("stage=")
                                .and_then(|rest| rest.split_once(": "))
                            {
                                Some((stage, detail)) if !stage.is_empty() => {
                                    (stage.to_string(), detail.to_string())
                                }
                                _ => ("ui-thread".to_string(), error),
                            };
                                events(serde_json::json!({
                                    "type": "editor-failed",
                                    "slotId": slot_id,
                                    "stage": stage,
                                    "message": format!("editor failed (stage={stage}): {detail}"),
                                }));
                            }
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
                        .any(|(source_id, _, _, _)| source_id == id))
        });

        if config.render_loopback_self_capture() != self_capture_warned {
            self_capture_warned = config.render_loopback_self_capture();
            if !self_capture_warned {
                // Recovery: clear the sticky engine warning in
                // main (the panel's live loop warning already
                // follows the current routing).
                events(serde_json::json!({
                    "type": "capture-recovered",
                    "source": config.mixer_inputs.first().map(|input| input.source_id.clone()),
                }));
            }
            if self_capture_warned {
                events(serde_json::json!({
                    "type": "error",
                    "source": config.mixer_inputs.first().map(|input| input.source_id.clone()),
                    "message": "出力デバイスのループバックはFluxer自身の再生音（相手の声）も拾います。送信先へ戻る自己キャプチャ循環のため、入力の実効ゲイン（プリアンプ＋内蔵インサート＋フェーダー＋下流）を制限し、外部VST3の内部ゲインもチェーン出力で実測制限して実効上限-12dBを保証します。割当は保持されます。アプリ出力（プロセスループバック、自ツリー除外）への切替を推奨します。",
                }));
            }
        }

        // Loop-gain guard plan for this config identity: which
        // chains on the self-capture path carry an external
        // plug-in, and each chain's measured-gain allowance.
        let guard_key = (config.configure_sequence, config.revision);
        if loop_guard_plan.as_ref().map(|(key, _)| *key) != Some(guard_key) {
            loop_guard_plan = Some((guard_key, config.self_capture_guard_allowances()));
            loop_guards.0.reset();
            loop_guards.1.reset();
        } else if guard_key == (0, 0) {
            // Hand-built/test identity never caches (graph plan
            // rule); refresh allowances without resetting state.
            loop_guard_plan = Some((guard_key, config.self_capture_guard_allowances()));
        }
        let (additional_guard_allowance, bus_guard_allowance) =
            loop_guard_plan.as_ref().map(|(_, plan)| *plan).unwrap_or((None, None));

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

        // Fixed track capture fault: not established (thread
        // spawn failure) OR established but frame-stalled (the
        // device/thread stopped delivering frames; zero-filled
        // ring pulls would otherwise look like a silent room
        // while Master PCM and sender bytes keep flowing).
        // Either is explicit no-send: the Master gate below
        // blocks in this process at once, and the error /
        // capture-recovered pair drives main's fixedInputError
        // (bridge deactivation + Discord Master block) through
        // the existing path. Recovery is the first new frame.
        let fixed_capture_missing =
            voice_needed && !captures.mic.as_ref().is_some_and(|handle| handle.started());
        let fixed_frames = mic_ring.frames_pushed();
        if voice_needed && !fixed_capture_missing {
            fixed_stall.observe(now_ms, fixed_frames, true, mic_ring.activity());
        } else {
            fixed_stall.reset();
        }
        let fixed_capture_stalled = fixed_stall.stalled();
        let fixed_capture_fault = fixed_capture_missing || fixed_capture_stalled;
        if fixed_capture_fault != fixed_capture_warned {
            fixed_capture_warned = fixed_capture_fault;
            let message = if fixed_capture_stalled {
                "固定入力のフレームが停止しています（無音ではなくキャプチャ停滞）。Master OUTは無送信です。入力デバイスを確認してください。"
            } else if fixed_capture_missing {
                "固定入力のキャプチャが成立していません。入力デバイスを確認してください。"
            } else {
                "固定入力のキャプチャが回復しました。"
            };
            events(serde_json::json!({
                "type": "silence-warning",
                "source": "voice-mic",
                "silent": fixed_capture_fault,
                "kind": if fixed_capture_stalled {
                    "capture-stalled"
                } else if fixed_capture_missing {
                    "capture-missing"
                } else {
                    "recovered"
                },
                "framesCaptured": fixed_frames,
                "lastFrameAgeMs": fixed_stall.age_ms(now_ms),
                "message": message,
            }));
            if fixed_capture_fault {
                events(serde_json::json!({
                    "type": "error",
                    "source": "voice-mic",
                    "message": message,
                }));
            } else {
                events(serde_json::json!({
                    "type": "capture-recovered",
                    "source": "voice-mic",
                }));
            }
        }

        // Additional-input capture stall: same proof and
        // deadlines as the fixed track, scoped to an endpoint
        // selection (monitor / app output frame absence is
        // empty-but-valid idle, covered by the silence warning
        // below, never faulted here). The fault silences only
        // this strip (zero-filled ring pull) and is displayed
        // under the additional source id with kind
        // capture-stalled, distinct from plain silence; it
        // never blocks Master OUT or the call. Display follows
        // the additional warning gate (selected, routed, not
        // muted/inactive/suppressed): a muted or OFF strip does
        // not badge, and unmuting a still-stalled input badges
        // at once because the tracker kept observing. Recovery
        // is the first new frame.
        let additional_entry = captures.mixer_inputs.iter().find(|(source_id, _, _, _)| {
            config.additional_input_id.as_deref() == Some(source_id.as_str())
        });
        let additional_capture_frames =
            additional_entry.map(|(_, _, ring, _)| ring.frames_pushed()).unwrap_or(0);
        let additional_capture_activity = additional_entry
            .map(|(_, _, ring, _)| ring.activity())
            .unwrap_or(capture::CaptureActivity::Opening);
        let additional_stall_applies = mixer_inputs_needed
            && additional_entry.is_some_and(|(_, handle, _, frame_absence_is_fault)| {
                *frame_absence_is_fault
                    && handle.as_ref().is_some_and(|handle| handle.started())
            });
        if additional_stall_applies {
            additional_stall.observe(now_ms, additional_capture_frames, true, additional_capture_activity);
        } else {
            additional_stall.reset();
        }
        let additional_stalled = additional_stall.stalled();
        let (additional_warn_no_capture, _) =
            config.additional_silence_warning(&activity);
        let additional_stall_displayed =
            additional_stalled && additional_warn_no_capture;
        if additional_stall_displayed != additional_stall_warned {
            additional_stall_warned = additional_stall_displayed;
            if additional_stall_displayed {
                additional_stall_source =
                    additional_entry.map(|(source_id, _, _, _)| source_id.clone());
                // The stall owns this source's warning entry
                // while displayed; clearing the aggregate latch
                // makes a still-silent input re-warn as silence
                // (not stall) once frames recover.
                silence_warned = None;
            }
            let source = additional_stall_source
                .clone()
                .or_else(|| additional_entry.map(|(source_id, _, _, _)| source_id.clone()))
                .or_else(|| config.additional_input_id.clone())
                .unwrap_or_else(|| "input-1".to_string());
            // A clear with the latch still set is a display-gate
            // change (mute / OFF / suppression / release / kind
            // change), not a frame recovery; say so instead of
            // claiming the capture healed.
            let recovered = !additional_stall_displayed
                && additional_stall_applies
                && !additional_stalled;
            let message = if additional_stall_displayed {
                "追加入力のフレームが停止しています（無音ではなくキャプチャ停滞）。このトラックだけ無音です。入力デバイスを確認してください。"
            } else if recovered {
                "追加入力のキャプチャが回復しました。"
            } else {
                "追加入力のキャプチャ停滞表示を解除しました（ミュート／OFF／割当変更）。"
            };
            events(serde_json::json!({
                "type": "silence-warning",
                "source": source,
                "silent": additional_stall_displayed,
                "kind": if additional_stall_displayed {
                    "capture-stalled"
                } else if recovered {
                    "recovered"
                } else {
                    "capture-stalled-cleared"
                },
                "framesCaptured": additional_capture_frames,
                "lastFrameAgeMs": additional_stall.age_ms(now_ms),
                "message": message,
            }));
            if additional_stall_displayed {
                events(serde_json::json!({
                    "type": "error",
                    "source": source,
                    "message": message,
                }));
            } else {
                if recovered {
                    additional_stall_source = None;
                }
                // Clear main's lastError for this source (the
                // stall error above); a later capture error for
                // the same source re-raises it on its own.
                events(serde_json::json!({
                    "type": "capture-recovered",
                    "source": source,
                }));
            }
        }

        if mixer_inputs_needed {
            // Levels are per source id; silence is aggregate over
            // every captured mixer input (any signal clears it).
            mixer_raw_block.fill(0.0);
            let mut any_capture = false;
            for (source_id, handle, ring, _) in captures.mixer_inputs.iter() {
                input_part.fill(0.0);
                ring.pull(&mut input_part);
                if handle.as_ref().is_some_and(|handle| handle.started()) {
                    any_capture = true;
                    if silence_source.as_deref() != Some(source_id.as_str())
                        && silence_warned.is_none()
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
                // Self-capture loop guard: bound the additional
                // chain's measured peak AND RMS gain (external
                // VST3 internal gain included) to its allowance,
                // so the -12 dB effective loop cap holds in fact
                // for broadband RMS boost as well as peak boost.
                let guard_allowance = if config.additional_input_id.as_deref() == Some(source_id.as_str()) {
                    additional_guard_allowance
                } else {
                    None
                };
                let chain_input = guard_allowance.map(|_| (block_peak(&input_part), block_rms(&input_part)));
                if let Some(node_chain) = node_chains.get_mut(source_id.as_str()) {
                    process_chain(node_chain, &mut input_part, activity.meters_visible, &events);
                }
                if let (Some(allowance), Some((input_peak, input_rms))) = (guard_allowance, chain_input) {
                    loop_guards.0.process(input_peak, input_rms, allowance, &mut input_part);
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
                        if !handle.as_ref().is_some_and(|handle| handle.started()) {
                            "no-input"
                        } else if additional_stalled
                            && config.additional_input_id.as_deref()
                                == Some(source_id.as_str())
                        {
                            "capture-stalled"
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
            // in dsp::SilenceDetector; no profile toggle). A
            // capture that never established (invalid kind,
            // validation refusal, spawn failure) warns as
            // no-capture instead of staying silent about silence.
            // Normal idle is not a warning: unselected / OFF /
            // muted inputs never warn, and established-but-silent
            // only warns while a send (or the mic test) is live.
            // See config::additional_silence_warning.
            let (warn_no_capture, warn_silent) =
                config.additional_silence_warning(&activity);
            if !warn_silent {
                // Idle preview silence must not carry into a
                // live send as an instant warning; the 3 s
                // window starts when the send goes live.
                silence = SilenceDetector::new();
            }
            let warning: Option<&'static str> = if any_capture {
                (warn_silent && silence.observe(&mixer_raw_block, now_ms)).then_some("silent")
            } else if warn_no_capture && !captures.mixer_inputs.is_empty() {
                if silence_source.is_none() {
                    silence_source = captures
                        .mixer_inputs
                        .first()
                        .map(|(source_id, _, _, _)| source_id.clone());
                }
                Some("no-capture")
            } else {
                None
            };
            // A displayed capture stall owns this source's
            // warning entry (kind capture-stalled, above): the
            // aggregate silence/no-capture warning must not
            // overwrite the named fault with plain silence.
            if additional_stall_displayed {
                silence_warned = None;
            } else if warning != silence_warned {
                silence_warned = warning;
                events(serde_json::json!({
                    "type": "silence-warning",
                    "source": silence_source.clone().unwrap_or_else(|| "input-1".to_string()),
                    "silent": warning.is_some(),
                    "message": match warning {
                        Some("no-capture") => "入力キャプチャが成立していません。選択した入力・アプリ出力を確認してください（理由は直前のエラー表示）。",
                        Some(_) => "入力が無音です。対象アプリがASIO出力の場合、WASAPIループバックでは取得できません。オーディオインターフェースのループバック入力ペアを選択してください。",
                        None if any_capture => "入力の音声を検出しました。",
                        None => "入力は停止中です。",
                    },
                }));
            }
        } else if silence_warned.is_some() {
            // Track off / capture released: a stale silence
            // warning must not stick in the UI.
            silence_warned = None;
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
                        .any(|(source_id, _, _, _)| source_id == &input.source_id);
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
        // Direct share only sounds when its capture actually
        // established. A designation that may contain own
        // playback (output-device loopback / unknown system
        // audio) is refused in audio_share_capture_kind with an
        // explicit reason and never captured: attenuating the
        // whole share and resending own playback quieter is
        // not a substitute for separation. Process loopback
        // (own tree excluded) and IF loopback input pairs
        // (TotalMix etc., no own playback) share at full level.
        let share_capture_established = captures
            .audio_share
            .as_ref()
            .is_some_and(|(handle, _)| handle.started());
        let share_direct_live = audio_share_needed && share_capture_established;
        share_direct_block.fill(0.0);
        if share_direct_live {
            if let Some((_, ring)) = &captures.audio_share {
                ring.pull(&mut share_direct_block);
                clamp_output(&mut share_direct_block);
            }
        }
        // ASIO blind spot / capture-not-established on the share
        // path: warn instead of pretending the designated
        // output is being shared. Reported under its own
        // source so it neither clears nor is cleared by the
        // mixer-input warning.
        let share_warning: Option<&'static str> = if !audio_share_needed {
            None
        } else if !share_capture_established {
            Some("no-capture")
        } else if share_silence.observe(&share_direct_block, now_ms) {
            Some("silent")
        } else {
            None
        };
        if share_warning != share_silence_warned {
            share_silence_warned = share_warning;
            events(serde_json::json!({
                "type": "silence-warning",
                "source": "audio-share",
                "silent": share_warning.is_some(),
                "message": match share_warning {
                    Some("no-capture") => "音声共有のキャプチャが成立していないため直接共有を停止しています。共有先の選択を確認してください（理由は直前のエラー表示）。",
                    Some(_) => "音声共有が無音です。対象アプリがASIO出力の場合、WASAPIループバックでは取得できません。IFのループバック入力ペア（TotalMix等）を共有先に選択してください。",
                    None => "音声共有の音声を検出しました。",
                },
            }));
        }
        if !share_direct_live {
            // Fresh start next time: silence timing must not
            // carry across a stopped share.
            share_silence = SilenceDetector::new();
        }
        // Direct-share capture proof: frames delivered + age of
        // the last advance. A process-loopback source may
        // legitimately deliver no packets while silent, so age
        // alone never faults the share; it distinguishes a
        // silent source from a stalled capture in diagnostics
        // alongside the silence warning above.
        let share_frames = captures
            .audio_share
            .as_ref()
            .map(|(_, ring)| ring.frames_pushed())
            .unwrap_or(0);
        if share_frames != share_last_frames {
            share_last_frames = share_frames;
            share_last_advance_ms = Some(now_ms);
        }
        let share_frame_age_ms =
            share_last_advance_ms.map(|last| now_ms.saturating_sub(last));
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
            for (source_id, _, _, _) in captures.mixer_inputs.iter() {
                preamp_applied.push(source_id.as_str());
            }
        }
        mixer_graph.evaluate_into_with_bus_process(
            &config,
            &graph_inputs,
            &preamp_applied,
            &suppress_source_ids,
            &mut graph_out,
            &mut |bus_id, block, stats| {
                // Bus leg of the self-capture loop guard (only
                // when the additional input routes through this
                // Bus and its chain carries an external slot).
                // Measured per contribution, never on the summed
                // Bus input: a loud fixed send must not lend its
                // envelope to external boost of the loop
                // component (see dsp::LoopGainGuard).
                let guard_allowance = if config.bus_id.as_deref() == Some(bus_id) {
                    bus_guard_allowance
                } else {
                    None
                };
                if let Some(bus_chain) = node_chains.get_mut(bus_id) {
                    process_chain(bus_chain, block, activity.meters_visible, &events);
                }
                if let Some((loop_allowance, other_allowance)) = guard_allowance {
                    loop_guards.1.process_with_other(
                        stats.other_peak,
                        stats.other_rms,
                        other_allowance,
                        stats.loop_peak,
                        stats.loop_rms,
                        loop_allowance,
                        block,
                    );
                }
            },
        );
        // Suppression proof state, emitted on change: screen
        // direct vs audio-share direct (one direct track), and
        // the same-output additional input excluded from
        // Bus/Master with its measured would-be peak. Release
        // (screen direct ends / share stops) emits the cleared
        // state the same way, so the display can never stick.
        suppressed_peak_max = suppressed_peak_max.max(graph_out.suppressed_peak);
        let audio_share_wanted = config.settings.audio_share_enabled
            && config.settings.audio_share_output.is_some()
            && (activity.in_call || activity.live_sharing || activity.discord_sending);
        let audio_share_suppressed =
            audio_share_wanted && activity.screen_share_audio_direct && !share_direct_live;
        let suppression_key = format!(
            "{}|{}|{}|{}|{}",
            activity.screen_share_audio_direct,
            audio_share_wanted,
            share_direct_live,
            audio_share_suppressed,
            suppress_source_ids.join(",")
        );
        if last_suppression_key.as_deref() != Some(suppression_key.as_str()) {
            last_suppression_key = Some(suppression_key);
            events(serde_json::json!({
                "type": "suppression-state",
                "screenShareDirect": activity.screen_share_audio_direct,
                "audioShareWanted": audio_share_wanted,
                "audioShareDirectLive": share_direct_live,
                "audioShareSuppressed": audio_share_suppressed,
                "suppressedSourceIds": suppress_source_ids,
                "suppressedPeakDb": if graph_out.suppressed_peak > 0.0 {
                    20.0 * graph_out.suppressed_peak.log10()
                } else {
                    -120.0
                },
                "suppressedRoutes": graph_out.suppressed_routes,
            }));
        }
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
        // Master is meter-only: no master chain, gain, mute,
        // pan or output preamp exists to apply here. The summed
        // union is Master OUT exactly as mixed; global mute/PTT
        // gate it once below.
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
            // Fixed capture fault blocks Master OUT here, in
            // the same tick it is detected; main's
            // fixedInputError ORs the same block for Discord /
            // bridge state. Direct share is exempt (separate
            // path, added after this gate for Discord / bus 2).
            activity.master_send_blocked || fixed_capture_warned,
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
                .map(|(_, _, ring, _)| ring.fill_frames())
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
                // Reachability proof counters (1 Hz): fixed
                // capture frames/age/stall, direct-share
                // capture frames/age, suppression peak/routes.
                "fixedCaptureFrames": mic_ring.frames_pushed(),
                "fixedCaptureAgeMs": fixed_stall.age_ms(now_ms),
                "fixedCaptureStalled": fixed_stall.stalled(),
                "additionalCaptureFrames": additional_capture_frames,
                "additionalCaptureAgeMs": additional_stall.age_ms(now_ms),
                "additionalCaptureStalled": additional_stalled,
                "shareCaptureFrames": share_frames,
                "shareCaptureAgeMs": share_frame_age_ms,
                "suppressedPeakDb": if suppressed_peak_max > 0.0 {
                    20.0 * suppressed_peak_max.log10()
                } else {
                    -120.0
                },
                "suppressedRoutes": graph_out.suppressed_routes,
                "screenShareDirect": activity.screen_share_audio_direct,
                "audioShareDirectLive": share_direct_live,
                "audioShareSuppressed": audio_share_suppressed,
            }));
            suppressed_peak_max = 0.0;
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
                all_chain_slots_mut(&mut chain, &mut node_chains)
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
                    all_chain_slots(&chain, &node_chains)
                        .filter(|slot| slot.builtin.is_none())
                        .collect();
                current.len() != reported_chain_state.len()
                    || current.iter().zip(reported_chain_state.iter()).any(
                        |(slot, reported)| {
                            slot.slot_id != reported.0
                                || slot.plugin.is_some() != reported.1
                                || slot.bypassed != reported.2
                                || slot.failed != reported.3
                                || slot.loading != reported.4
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
                    all_chain_slots(&chain, &node_chains)
                    .filter(|slot| slot.builtin.is_none())
                    .map(|slot| {
                        serde_json::json!({
                            "slotId": slot.slot_id,
                            "loaded": slot.plugin.is_some(),
                            "bypassed": slot.bypassed,
                            "failed": slot.failed,
                            "loading": slot.loading,
                            "processed": slot.diag_processed,
                            "inDb": slot.diag_in_db,
                            "outDb": slot.diag_out_db,
                        })
                    })
                    .collect();
                reported_chain_state =
                    all_chain_slots(&chain, &node_chains)
                    .filter(|slot| slot.builtin.is_none())
                    .map(|slot| {
                        (
                            slot.slot_id.clone(),
                            slot.plugin.is_some(),
                            slot.bypassed,
                            slot.failed,
                            slot.loading,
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
                        .map(|(_, _, ring, _)| ring.fill_frames())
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
    // Dropping chain unloads plugins before exit. This is
    // the one synchronous drop left: the audio loop is
    // ending, so the bounded shutdown wait cannot stall a
    // call, and unload state capture completes before exit.
    drop(chain);
    drop(node_chains);
}

/// Live process table, fetched once per capture rebuild and
/// only when a process-loopback input is actually selected.
fn process_table_for<'a>(
    inputs: impl Iterator<Item = &'a config::CaptureInputConfig>,
) -> Vec<config::ProcessInfo> {
    if !inputs
        .into_iter()
        .any(|input| input.capture_category() == "process")
    {
        return Vec::new();
    }
    #[cfg(windows)]
    {
        crate::capture_windows::list_processes()
    }
    #[cfg(target_os = "linux")]
    {
        // /proc table: an empty table here refused every Linux
        // app-output capture as "app not found" (H-1).
        crate::capture::list_processes()
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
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
    source: &str,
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
                    "source": source,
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
                            "source": source,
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
                    "source": source,
                    "message": "アプリ出力が選択されていません。アプリ出力を指定してください。",
                }));
                None
            }
        },
        other => {
            events(serde_json::json!({
                "type": "error",
                "source": source,
                "message": format!("input kind '{other}' cannot be captured (own playback cannot be excluded); select an app output or an IF loopback input pair"),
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
                capture_kind_for(input, config, events, &processes, &input.source_id),
            )
        })
        .collect()
}

/// Designated audio-share output capture kind (direct).
/// Ruling: a designation that may contain own playback and
/// cannot separate it (output-device loopback, unknown system
/// audio) is refused here with the reason, and direct share
/// stops; it is never captured and resent attenuated.
/// Process loopback (own tree excluded by validation) and
/// capture endpoints (IF/TotalMix loopback input pairs, no
/// own playback) share at full level.
fn audio_share_capture_kind(config: &EngineConfig, events: &EventSink) -> Option<CaptureKind> {
    let designated = config.settings.audio_share_output.as_ref()?;
    if config.audio_share_self_captures() {
        events(serde_json::json!({
            "type": "error",
            "source": "audio-share",
            "message": "出力デバイスのループバックはFluxer自身の再生音（相手の声）も含み分離できないため、直接音声共有を停止しました。アプリ出力（プロセスループバック、自ツリー除外）またはIFのループバック入力ペア（TotalMix等、自再生音が乗っていない入力）を共有先に選択してください。",
        }));
        return None;
    }
    let processes = process_table_for(std::iter::once(designated));
    capture_kind_for(designated, config, events, &processes, "audio-share")
}
/// Rebuild one insert chain (VST3 + built-in, same slots;
/// capacity 16 per displayed track; Master has no chain).
/// `old` is the previous chain. Reorder preserves built-in state:
/// a still-active built-in slot reuses its processor matched by
/// slot id (not position), with parameter changes smoothed.
/// VST3 instances are preserved across a rebuild when slot id and
/// path|classId signature match (reorder / built-in tweak never
/// reloads a plugin). New or changed VST3 slots are loaded by the
/// preload thread while their track is silent (loading state,
/// manual bypass excepted), then attached at a block boundary.
/// Everything else in `old` is dropped here. Total chain latency
/// is recalculated and reported by the caller after every rebuild
/// (built-ins contribute 0).
/// Retire every VST3 instance in discarded chain slots off
/// the audio loop (built-in processors drop inline; they are
/// plain DSP state). A discarded instance's Drop waits on
/// its plug-in UI/editor thread, so dropping it here -- a
/// rebuild removing/re-pointing slots, idle unload, a node
/// chain vanishing -- would stall all tracks and the call
/// for seconds per instance when a vendor GUI is hung or an
/// authorization popup is up. The slots are already out of
/// the live chain, so their tracks are silent (never dry)
/// while teardown finishes on the retirement thread.
fn retire_chain_slots(slots: Vec<ChainSlot>) {
    for mut slot in slots {
        if let Some(plugin) = slot.plugin.take() {
            vst3::retire_plugin(plugin);
        }
    }
}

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
        // Instances retire off the audio loop (Drop waits on
        // the plug-in UI thread; see retire_chain_slots).
        retire_chain_slots(old);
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
                loading: false,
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
    let rebuilt: Vec<ChainSlot> = slots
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
                loading: false,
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
                    loading: false,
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
                    // slot is retired off the audio loop, never
                    // attached and never dropped here.
                    Some((signature, plugin)) if signature == base.signature => Some(plugin),
                    Some((_, plugin)) => {
                        vst3::retire_plugin(plugin);
                        None
                    }
                    None => None,
                });
            if let Some(plugin) = reused {
                return ChainSlot { bypassed: slot.bypassed, configured_bypassed: slot.bypassed, plugin: Some(plugin), ..base };
            }
            // Never load synchronously on the audio loop: a missing
            // instance means preload is still running (the caller
            // marks it loading, fault cleared) or already reported
            // load-failed. Either way the track is silent until
            // attach; dry pass would be raw sending past the chain.
            let _ = events;
            ChainSlot {
                failed: true,
                fault: true,
                loading: false,
                configured_bypassed: slot.bypassed,
                ..base
            }
        })
        .collect();
    // Whatever was not reused (removed / re-pointed /
    // deactivated slots) retires off the audio loop instead
    // of dropping here at the end of the rebuild.
    retire_chain_slots(old);
    rebuilt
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
    nodes_needed: bool,
    chain: &[ChainSlot],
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
    if nodes_needed {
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

/// Rebuild the fixed, additional and Bus chains. Master has no chain.
#[allow(clippy::too_many_arguments)]
fn rebuild_all_chains(
    config: &EngineConfig,
    voice_needed: bool,
    nodes_needed: bool,
    editor_keep: &[String],
    events: &EventSink,
    chain: Vec<ChainSlot>,
    mut node_chains: NodeChains,
    preloaded: &mut PreloadResult,
) -> (Vec<ChainSlot>, NodeChains) {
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
                nodes_needed,
                if nodes_needed { None } else { Some(editor_keep) },
                events,
                old,
                preloaded,
            ),
        );
    }
    // Node chains whose node vanished from the config retire
    // off the audio loop like any discarded slot.
    for (_, slots) in node_chains {
        retire_chain_slots(slots);
    }
    (chain, rebuilt_nodes)
}

/// Consecutive process() failures before a fresh instance is
/// loaded via chain rebuild.
const PROCESS_FAILURE_REBUILD_AFTER: u32 = 5;

/// Fault-silence cooldown before retrying a failed process(): 1 s, 2 s,
/// 4 s, 8 s, capped at 30 s (5 ms blocks).
fn process_retry_cooldown_blocks(failures: u32) -> u32 {
    let shift = failures.saturating_sub(1).min(5);
    (200u32 << shift).min(6000)
}

/// Run one block through an insert chain (built-in DSP nodes and
/// VST3 instances mixed). Manual bypass passes dry by choice;
/// a fault slot (load failure / crash isolation / process
/// failure) or a still-loading external slot silences its whole
/// track instead of passing dry, which would be raw sending
/// past the visible chain. Other tracks and the call continue.
/// Shared by all three chains.
fn process_chain(chain: &mut [ChainSlot], block: &mut [f32], meters_visible: bool, events: &EventSink) {
    // Previous slot's output peak is this slot's input peak:
    // one scan per processed slot instead of two channel scans
    // in plus two out (meter cost measured 2026-12-15).
    let mut prev_out_db: Option<f32> = None;
    for slot in chain.iter_mut() {
        slot.diag_processed = false;
        slot.diag_in_db = if meters_visible {
            prev_out_db.unwrap_or_else(|| peak_db(block))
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
            prev_out_db = Some(slot.diag_out_db);
            continue;
        }
        if let Some(processor) = slot.builtin_processor.as_mut() {
            processor.process(block);
            slot.diag_processed = true;
            if meters_visible {
                slot.diag_out_db = peak_db(block);
                slot.held_builtin_gr_db = slot.held_builtin_gr_db.min(processor.gain_reduction_db());
                slot.held_builtin_clip |= processor.clip();
                slot.held_builtin_in_db = slot.held_builtin_in_db.max(slot.diag_in_db);
                slot.held_builtin_out_db = slot.held_builtin_out_db.max(slot.diag_out_db);
                slot.held_builtin_gate_open = processor.gate_open();
            }
            prev_out_db = Some(slot.diag_out_db);
            continue;
        }
        // process() failure recovery: fault silence with an
        // exponential cooldown, then retry the same instance;
        // repeated failure requests a rebuild (fresh instance).
        // A non-OK tresult is NOT a confirmed crash and never
        // blacklists from here.
        if slot.failed && slot.plugin.is_some() {
            if slot.process_cooldown_blocks > 0 {
                slot.process_cooldown_blocks -= 1;
                prev_out_db = Some(slot.diag_out_db);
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
                    slot.diag_out_db = peak_db(block);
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
        prev_out_db = Some(slot.diag_out_db);
    }
    if chain
        .iter()
        .any(|slot| (slot.fault || slot.loading) && !slot.configured_bypassed)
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
            loading: false,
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
        // No Master chain exists in the config at all: legacy
        // Master inserts are never parsed (compile-time field
        // absence), and only the Bus chain is present.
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
        // block once. Legacy Master inserts/gain/mute in the
        // same profile are preserved data: never parsed, never
        // preloaded, and there is no Master chain or stage.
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
        assert_eq!(config.node_slots.len(), 1, "only the Bus chain exists");
        assert_eq!(config.node_slots[0].1.len(), 2);
        let events: EventSink = Arc::new(|_| {});
        #[cfg(not(windows))]
        let mut preloaded: PreloadResult = [(
            preload_key("bus-1", "b-ext"),
            (
                slot_signature(&config.node_slots[0].1[1]),
                LoadedPlugin::dummy_for_test(),
            ),
        )]
        .into_iter()
        .collect();
        #[cfg(windows)]
        let mut preloaded: PreloadResult = PreloadResult::new();
        let needed = needed_preload(&config, true, true, &[], &HashMap::new());
        assert_eq!(needed.len(), 1, "instance count 1 per external Bus slot");
        assert_eq!(needed[0].0, "bus-1:b-ext");
        let (_chain, mut node_chains) = rebuild_all_chains(
            &config,
            true,
            true,
            &[],
            &events,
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
        // Master is meter-only with no chain/stage: saved
        // gain/mute/inserts cannot shape Master OUT, and the
        // fixed main route gain is canonical unity.
        assert_eq!(config.route_gain("voice-mic", "master-in"), Some(0.0));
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
        let needed = needed_preload(&config, true, true, &[], &HashMap::new());
        assert_eq!(needed.len(), 1);
        assert_eq!(needed[0].0, "input-1:i-ext");
        let mut preloaded: PreloadResult = HashMap::new();
        let (_chain, mut node_chains) = rebuild_all_chains(
            &config, true, true, &[], &events,
            Vec::new(), HashMap::new(), &mut preloaded,
        );
        let input_chain = node_chains.get_mut("input-1").expect("input chain");
        mark_preload_loading(input_chain, "input-1", &needed);
        assert!(input_chain[0].builtin_processor.is_some() && !input_chain[0].bypassed);
        assert!(
            input_chain[1].plugin.is_none() && !input_chain[1].failed && input_chain[1].loading,
            "loading, not failed"
        );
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
            loading: false,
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
            loading: false,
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
    fn loading_slot_silences_track_unless_manually_bypassed() {
        // Read/reload/placeholder dry pass is abolished: a
        // loading external slot silences its track exactly like
        // a fault, manual bypass excepted.
        let events: EventSink = std::sync::Arc::new(|_| {});
        let make = |configured_bypassed: bool| ChainSlot {
            slot_id: "loading".into(),
            signature: String::new(),
            bypassed: true,
            plugin: None,
            builtin: None,
            builtin_processor: None,
            failed: false,
            fault: false,
            loading: true,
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
        assert_eq!(block, vec![0.0, 0.0], "loading: no dry pass");
        let mut block = vec![0.5, 0.5];
        process_chain(&mut [make(true)], &mut block, false, &events);
        assert_eq!(block, vec![0.5, 0.5], "manual bypass passes dry");
    }

    #[test]
    fn direct_share_refuses_self_capturing_designation() {
        // Ruling: output-device loopback direct share stops
        // with a reason (no -12 dB attenuated resend); an IF
        // loopback input pair (no own playback) shares.
        let captured: Arc<Mutex<Vec<serde_json::Value>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = captured.clone();
        let events: EventSink = Arc::new(move |value| sink.lock().unwrap().push(value));
        let designated = |kind: &str, group: Option<&str>| config::CaptureInputConfig {
            source_id: String::new(),
            input_kind: kind.into(),
            input_group: group.map(str::to_string),
            device_id: Some("{dev}".into()),
            target_process_id: None,
            target_process_name: None,
            channel_pair_start: Some(2),
        };
        let mut config = EngineConfig::default();
        config.settings.audio_share_enabled = true;
        config.settings.audio_share_output =
            Some(designated("wasapi-loopback", Some("render-loopback")));
        assert!(audio_share_capture_kind(&config, &events).is_none());
        let errors = captured.lock().unwrap();
        assert_eq!(errors.len(), 1);
        assert_eq!(errors[0]["source"], "audio-share");
        assert!(errors[0]["message"].as_str().unwrap().contains("直接音声共有を停止"));
        drop(errors);
        // Unknown system audio may contain own playback: refused.
        config.settings.audio_share_output = Some(designated("unknown-system-audio", None));
        assert!(audio_share_capture_kind(&config, &events).is_none());
        // IF/TotalMix loopback input pair: shareable, pair kept.
        config.settings.audio_share_output =
            Some(designated("wasapi-loopback", Some("capture")));
        assert_eq!(
            audio_share_capture_kind(&config, &events),
            Some(CaptureKind::Endpoint {
                device_id: Some("{dev}".into()),
                channel_pair_start: 2,
            })
        );
    }

    #[cfg(not(windows))]
    #[test]
    fn preload_attach_and_failure_update_slot_state_immediately() {
        // Per-slot completion: attach clears loading/fault and
        // restores the configured bypass; failure marks fault
        // at once instead of waiting for later loads.
        let mut config = EngineConfig::default();
        config.slots = vec![slot("ext")];
        let signature = slot_signature(&config.slots[0]);
        let make_chain = |signature: &str| {
            vec![ChainSlot {
                slot_id: "ext".into(),
                signature: signature.into(),
                bypassed: true,
                plugin: None,
                builtin: None,
                builtin_processor: None,
                failed: false,
                fault: false,
                loading: true,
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
            }]
        };
        let mut chain = make_chain(&signature);
        let mut node_chains = NodeChains::new();
        assert!(attach_preloaded(
            &mut chain,
            &mut node_chains,
            &config,
            "ext",
            &signature,
            LoadedPlugin::dummy_for_test(),
        ));
        assert!(chain[0].plugin.is_some() && !chain[0].loading && !chain[0].bypassed);
        // Stale signature never attaches.
        let mut chain = make_chain("other|sig");
        assert!(!attach_preloaded(
            &mut chain,
            &mut node_chains,
            &config,
            "ext",
            &signature,
            LoadedPlugin::dummy_for_test(),
        ));
        assert!(chain[0].plugin.is_none() && chain[0].loading);
        mark_preload_slot_failed(&mut chain, &mut node_chains, "ext", "other|sig");
        assert!(chain[0].failed && chain[0].fault && !chain[0].loading);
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
            &mut master_out, true, false, false, &mut previous_send_live, &mut ramp,
        );
        assert_eq!(master_out[478], 0.5);
        // Send starts with PTT closed: first block is exact
        // silence, no 5 ms ramp-down leak.
        let mut master_out = vec![0.5; 480];
        apply_master_out_gate_for_send(
            &mut master_out, true, false, true, &mut previous_send_live, &mut ramp,
        );
        assert!(master_out.iter().all(|sample| *sample == 0.0));
        // Key press during the live send still ramps open.
        let mut master_out = vec![0.5; 480];
        apply_master_out_gate_for_send(
            &mut master_out, false, false, true, &mut previous_send_live, &mut ramp,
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
            false,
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
            false,
            &mut previous_send_live,
            &mut ramp,
        );
        assert_eq!(master_out[478], 0.5);
    }

    #[test]
    fn master_send_blocked_snaps_shut_mid_send_and_recovers() {
        // Live Discord-only send (send_live via discord_sending
        // in the caller): unresolved sync / fixed capture
        // failure must silence the Master portion at once, with
        // no ramp leak from the previously synced device, even
        // though mute/PTT are open. The direct audio share is
        // summed after this gate and stays ungated.
        let mut ramp = Some(240);
        let mut previous_send_live = true;
        let mut master_out = vec![0.5; 480];
        apply_master_out_gate_for_send(
            &mut master_out, false, true, true, &mut previous_send_live, &mut ramp,
        );
        assert!(master_out.iter().all(|sample| *sample == 0.0));
        // Still blocked: exact silence continues.
        let mut master_out = vec![0.5; 480];
        apply_master_out_gate_for_send(
            &mut master_out, false, true, true, &mut previous_send_live, &mut ramp,
        );
        assert!(master_out.iter().all(|sample| *sample == 0.0));
        // Resolution/recovery: same send resumes (ramp open).
        let mut master_out = vec![0.5; 480];
        apply_master_out_gate_for_send(
            &mut master_out, false, false, true, &mut previous_send_live, &mut ramp,
        );
        assert!(master_out[0] > 0.0 && master_out[0] < 0.5);
        assert_eq!(master_out[478], 0.5);
        // No live send: blocked alone does not silence local
        // mic-test/Monitor listening (nothing is transmitted).
        let mut master_out = vec![0.5; 480];
        apply_master_out_gate_for_send(
            &mut master_out, false, true, false, &mut previous_send_live, &mut ramp,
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
