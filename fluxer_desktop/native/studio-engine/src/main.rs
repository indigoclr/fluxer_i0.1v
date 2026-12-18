// SPDX-License-Identifier: AGPL-3.0-or-later
// GUI subsystem on Windows: this process owns VST3 editor windows and
// vendor authorization popups. A console-subsystem engine spawned
// with windowsHide (STARTF_USESHOWWINDOW + SW_HIDE) has that SW_HIDE
// applied to its first ShowWindow, so editor windows were created
// but never became visible. GUI subsystem = no console window ever,
// stdio pipes (stdin commands / stderr events / stdout PCM) still
// work exactly as before.
#![cfg_attr(windows, windows_subsystem = "windows")]
// The complete suppression/proof snapshot in the 1 Hz
// latency-diagnostics json! exceeds the default macro
// recursion limit.
#![recursion_limit = "256"]
//! Fluxer Studio native audio engine (separate process).
//!
//! Protocol (see README.md in this crate):
//! - stdin:  JSON-lines commands (configure / activity / open-editor /
//!   ping / shutdown)
//! - stderr: JSON-lines events (ready / levels / silence-warning /
//!   latency / latency-diagnostics / load-failed / plugin-loaded /
//!   editor-opened / editor-closed / editor-failed / plugin-loading /
//!   editor-opening / plugin-state / error / pong)
//! - stdout: binary PCM frames 'FXP2' (proof-episode stamped) (bus 1 = Master OUT
//!   stereo, the one transmitted signal; also the local
//!   Monitor playback and mic-test return signal), bus 2 =
//!   direct share audio stereo (bypasses mixer routing/master),
//!   bus 253 = Discord stereo (Master OUT only), bus 252 =
//!   Discord stereo with the direct share mixed in (main drops
//!   it whole while separation proof is blocked/expired, so an
//!   in-flight frame generated before a proof flip cannot leak
//!   own playback; the next engine frame is Master-only 253),
//!   48 kHz f32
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
    discarded_capture_events, spawn_capture, CaptureHandle, CaptureKind, CaptureStallTracker,
    EventSink, Ring, CAPTURE_RING_CAPACITY_FRAMES,
};
use config::{
    builtin_plugin_display_name, validate_process_loopback_target_coded, Activity, EngineConfig,
    PlaybackRoute,
    BUILTIN_PLUGIN_DISPLAY_NAMES_LABEL,
};
use dsp::{
    apply_master_final_ceiling, apply_preamp, block_peak, block_rms, clipped, encode_pcm_frame, master_final_ceiling, peak_db, peak_db_channel, BuiltinKind, BuiltinProcessor, DelayLine,
    mix_bypass_frame, BypassMix, LoopGainGuard, SilenceDetector, BLOCK_FRAMES,
    MAX_COMPENSATION_FRAMES,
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
    /// Audio-share separation-proof owner verdict + counters,
    /// written only by the proof watcher thread (the OS
    /// default-endpoint query must never block the audio
    /// loop; on Linux it spawns pactl). None = no direct
    /// share needed / not yet evaluated.
    share_proof: Option<ShareProof>,
    /// When the watcher last completed an evaluation that was
    /// applied above. A Proven verdict is only honoured while
    /// fresh (SHARE_PROOF_MAX_AGE_MS): if the watcher stalls
    /// inside the OS default-endpoint query (COM / pactl), the
    /// audio loop expires the proof and stops the share instead
    /// of resending own playback for an unbounded window.
    share_proof_at: Option<std::time::Instant>,
    share_proof_evaluations: u64,
    share_proof_blocked_events: u64,
    share_proof_resumed_events: u64,
    /// Monotonic proof generation: bumped atomically with any
    /// change to the proof identity (designated output, playback
    /// route, share-needed). A verdict is bound to the generation
    /// that evaluated it; identity equality alone is not proof
    /// (A -> B -> A must not resurrect the first A verdict, and a
    /// route/designation flip must not let the audio loop spawn
    /// the new designation under the old verdict before the
    /// watcher re-evaluates).
    share_proof_generation: u64,
    share_proof_for_generation: u64,
    /// Verdicts discarded / invalidated for generation mismatch.
    share_proof_discarded_events: u64,
}

impl Shared {
    fn share_proof_identity(&self) -> String {
        // Every input the separation proof (or the capture it
        // gates) reads must be in the identity: designation
        // category/device/process/pair alone missed device_name
        // (the Stereo Mix proof input), the raw kind/group
        // notation, and own_process_id (process-loopback own-tree
        // exclusion), so a same-device flip to Stereo Mix kept
        // the old Proven until the periodic re-evaluation.
        let designated = self.config.settings.audio_share_output.as_ref();
        format!(
            "{}|{}|{}|{}|{}|{}|{}|{}",
            self.config.audio_share_output_key(),
            designated
                .and_then(|d| d.target_process_name.as_deref())
                .unwrap_or(""),
            designated.map(|d| d.input_kind.as_str()).unwrap_or(""),
            designated
                .and_then(|d| d.input_group.as_deref())
                .unwrap_or(""),
            designated
                .and_then(|d| d.device_name.as_deref())
                .unwrap_or(""),
            self.config
                .own_process_id
                .map(|id| id.to_string())
                .unwrap_or_default(),
            self.activity.playback_route.as_str(),
            self.config.audio_share_capture_needed(&self.activity),
        )
    }

    /// Call after config/activity mutation, with the identity
    /// captured before it. On change the old verdict dies in the
    /// same lock acquisition as the mutation, so no audio tick
    /// can pair the new designation/route with the old proof.
    fn invalidate_share_proof_if_identity_changed(&mut self, before: &str) {
        if self.share_proof_identity() == before {
            return;
        }
        self.share_proof_generation = self.share_proof_generation.wrapping_add(1);
        // Every generation advance funds discarded, even when
        // the verdict was already None (.94 invariant): main
        // requires discardedDelta>=1 when its accepted anchor
        // was evaluated, and an advance with verdict=None
        // previously moved nothing, so main discarded every
        // later report forever (permanent lockout).
        self.share_proof_discarded_events += 1;
        self.share_proof = None;
        self.share_proof_at = None;
    }

    /// Apply a watcher verdict only for its own generation.
    /// Returns the blocked reason when the verdict changed to
    /// Blocked (for the named error event).
    fn apply_share_proof(
        &mut self,
        generation: u64,
        next: ShareProof,
        evaluated_at: std::time::Instant,
    ) -> Option<&'static str> {
        if generation != self.share_proof_generation
            || !self.config.audio_share_capture_needed(&self.activity)
        {
            self.share_proof_discarded_events += 1;
            return None;
        }
        self.share_proof_evaluations += 1;
        self.share_proof_at = Some(evaluated_at);
        self.share_proof_for_generation = generation;
        if self.share_proof == Some(next) {
            return None;
        }
        let blocked_reason = match next {
            ShareProof::Blocked { reason, .. } => {
                self.share_proof_blocked_events += 1;
                Some(reason)
            }
            ShareProof::Proven => {
                if matches!(self.share_proof, Some(ShareProof::Blocked { .. })) {
                    self.share_proof_resumed_events += 1;
                }
                None
            }
        };
        self.share_proof = Some(next);
        blocked_reason
    }

    /// Generation-bound verdict for the audio loop. A mismatch
    /// (any invalidation path missed) clears and counts the
    /// verdict instead of honouring it.
    fn bound_share_proof(&mut self) -> Option<ShareProof> {
        if self.share_proof.is_some()
            && self.share_proof_for_generation != self.share_proof_generation
        {
            self.share_proof = None;
            self.share_proof_at = None;
            self.share_proof_discarded_events += 1;
        }
        self.share_proof
    }
}

fn capture_key(
    profile: &serde_json::Value,
    config: &EngineConfig,
    voice_needed: bool,
    mixer_input_ids: &[String],
    audio_share_needed: bool,
) -> String {
    // Derived from the canonical config: only the displayed
    // additional input's selection (and its track-off state)
    // can rebuild captures. Hidden legacy inputs/strips
    // changing in the saved profile rebuild and sound nothing.
    // The caller passes the config it already parsed from this
    // profile: re-parsing here (and again in chain_key) made
    // every configure parse the whole profile -- saved plug-in
    // states included -- three times under the shared lock the
    // audio loop takes every 5 ms tick, and every activity
    // twice more plus a full profile clone.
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
#[cfg(test)]
fn chain_key(profile: &serde_json::Value, voice_needed: bool, nodes_needed: bool) -> String {
    chain_key_of(&EngineConfig::from_profile(profile), voice_needed, nodes_needed)
}

fn chain_key_of(config: &EngineConfig, voice_needed: bool, nodes_needed: bool) -> String {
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
    /// process() failure run, fault-silence cooldown and
    /// reporting episode (see ProcessFailureState): repeated
    /// failure requests a chain rebuild (fresh instance)
    /// instead of staying faulted until an unrelated
    /// structural edit.
    process_failure: ProcessFailureState,
    /// Manual-bypass crossfade of a live external instance
    /// (None settled). Created only by sync_chain_live seeing
    /// the user's toggle on a loaded, healthy slot -- never on
    /// load/attach, fault, loading or structural rebuild, so
    /// dry never blends past a visible insert whose track was
    /// silent a frame earlier, and manual bypass stays an
    /// instant escape from a failed plug-in (a settled-bypass
    /// instance is never processed at all). The instance runs
    /// on current input for the 10 ms fade in both directions;
    /// its internal state has no host reset (named limit, as
    /// for an away track), so a frozen reverb tail still
    /// resumes on unbypass -- softened by the fade, never
    /// worsened, and not worth processing a bypassed vendor
    /// plug-in forever (CPU, and a crash the user bypassed to
    /// escape). Dry is not delayed to the plug-in's declared
    /// latency: that would add latency to bypass itself, so a
    /// latent plug-in combs for the 10 ms transition instead
    /// of clicking. Chain-latency compensation retargets on
    /// the toggle tick, and the additional input's delay line
    /// crossfades between taps over the same 10 ms (see
    /// dsp::DelayLine), so neither side clicks.
    plugin_fade: Option<BypassMix>,
}

fn slot_signature(slot: &config::SlotConfig) -> String {
    format!("{}|{}", slot.path, slot.class_id.as_deref().unwrap_or(""))
}

/// Signatures of every currently configured slot. At most three
/// displayed tracks x TRACK_INSERT_CAPACITY (48), so always far
/// below EDITOR_LOAD_ATTEMPT_CAPACITY.
fn configured_signatures(config: &EngineConfig) -> std::collections::HashSet<String> {
    configured_slots(config).map(slot_signature).collect()
}

/// Bound for the editor load-attempt latch below. More than five
/// times the maximum configured signature count (48), so a cap
/// eviction can only ever drop signatures that are no longer
/// configured in production.
const EDITOR_LOAD_ATTEMPT_CAPACITY: usize = 256;

/// Bounded "already load-attempted for an editor" latch.
///
/// Semantics are exactly the former unbounded `HashSet`: a failed
/// or editor-initiated load latches its signature so a pending
/// editor reports once instead of retrying the load (and its
/// vendor popups) every tick, and an explicit editor request
/// removes the latch so the user can always retry by hand. The
/// crash blacklist is separate config state (`slot_blacklisted`,
/// checked before any load) and editor deadlines live in the
/// editor thread / Electron, so neither is touched here; there
/// is no time-based backoff to preserve, the latch itself is the
/// retry suppression.
///
/// The only change is the bound: signatures accumulated for the
/// whole engine lifetime as plug-ins were swapped in and out.
/// Past the capacity the oldest signature that is NOT currently
/// configured is evicted (counted in `evictions`, exposed as
/// `editorLoadAttemptEvictions`); a configured signature is
/// therefore never un-latched behind the user's back while any
/// stale entry exists, and since at most 48 signatures can be
/// configured against a capacity of 256, a stale entry always
/// exists in production. The all-protected fallback (evict the
/// oldest overall) only keeps the structure bounded for
/// capacities at or below the protected count; it is unreachable
/// with the production numbers. An evicted stale signature that
/// is configured again later simply gets one fresh load attempt,
/// the same as after an engine restart.
struct EditorLoadAttempts {
    capacity: usize,
    /// Insertion order, oldest first; re-inserting a latched
    /// signature refreshes it to newest.
    order: std::collections::VecDeque<String>,
    latched: std::collections::HashSet<String>,
    evictions: u64,
}

impl EditorLoadAttempts {
    fn new(capacity: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            order: std::collections::VecDeque::new(),
            latched: std::collections::HashSet::new(),
            evictions: 0,
        }
    }

    fn contains(&self, signature: &str) -> bool {
        self.latched.contains(signature)
    }

    fn len(&self) -> usize {
        self.latched.len()
    }

    /// Explicit editor request: clear the latch, as before.
    fn remove(&mut self, signature: &str) {
        if self.latched.remove(signature) {
            self.order.retain(|entry| entry != signature);
        }
    }

    /// Latch `signature`, evicting past the capacity. `protected`
    /// is the currently configured signature set; entries in it
    /// are skipped while any unprotected entry exists. The
    /// signature being inserted is newest, so it is never the
    /// eviction victim of its own insert unless capacity is 0
    /// (clamped to 1) or every other entry is protected and it
    /// is the sole unprotected one -- in that case the oldest
    /// unprotected scan must still not pick it, so it is excluded
    /// explicitly and the oldest other entry goes instead.
    fn insert(&mut self, signature: String, protected: &std::collections::HashSet<String>) {
        if self.latched.contains(&signature) {
            self.order.retain(|entry| entry != &signature);
            self.order.push_back(signature);
            return;
        }
        self.latched.insert(signature.clone());
        self.order.push_back(signature.clone());
        while self.latched.len() > self.capacity {
            let victim = self
                .order
                .iter()
                .find(|entry| *entry != &signature && !protected.contains(*entry))
                .or_else(|| self.order.iter().find(|entry| *entry != &signature))
                .cloned();
            match victim {
                Some(victim) => {
                    self.latched.remove(&victim);
                    self.order.retain(|entry| entry != &victim);
                    self.evictions = self.evictions.saturating_add(1);
                }
                None => break,
            }
        }
    }
}

/// Audio tick period: one 5 ms block per tick.
const TICK_PERIOD_MS: u64 = 5;

/// Cumulative late-tick loss since engine start.
///
/// A late tick resyncs the schedule to `now` instead of bursting
/// catch-up blocks (which would replay stale audio), so the
/// lateness of that tick is audio time the output schedule
/// permanently loses: one block is still emitted, but every
/// later block is shifted by the lateness. The sum of latenesses
/// is therefore the total lost schedule time, including sub-tick
/// latenesses that only add up to whole ticks in aggregate
/// (many 2 ms lates are real loss, not zero). Cumulative, never
/// window-reset, so a soak reads loss as a plain delta between
/// two 1 Hz diagnostics snapshots; the existing per-window
/// `tickLateMs` maximum is unchanged. Idle resyncs are not
/// counted: no audio schedule exists while idle.
#[derive(Default)]
struct TickLateStats {
    count: u64,
    total_ms: f64,
}

impl TickLateStats {
    /// Record one resynced tick. Non-positive or non-finite
    /// lateness is not a loss and is ignored.
    fn record(&mut self, late_ms: f64) {
        if late_ms.is_finite() && late_ms > 0.0 {
            self.count = self.count.saturating_add(1);
            self.total_ms += late_ms;
        }
    }

    /// Whole 5 ms ticks contained in the total lost time.
    fn lost_ticks(&self) -> u64 {
        (self.total_ms / TICK_PERIOD_MS as f64).floor() as u64
    }
}

/// Drop compensation delay lines whose source is not being
/// processed this tick. A delay line only advances while its
/// capture entry is processed, so one kept across idle, a
/// track-OFF stretch or a capture removal freezes with up to
/// MAX_COMPENSATION_FRAMES (2 s) of old audio and replays it
/// into Master the moment the source returns -- the same stale
/// replay the delay-0 keep-running rule fixed for compensation
/// switching off, through the other door. Graph inputs were
/// already retained this way; delay lines were the outlier.
/// A returning source starts from a fresh, silent line.
fn retain_live_input_delays(
    delays: &mut HashMap<String, DelayLine>,
    live_source_ids: &[&str],
) {
    delays.retain(|id, _| live_source_ids.iter().any(|live| *live == id));
}

/// Drop built-in signal state on a chain that is not being
/// processed. The additional chain stays loaded while any audio
/// runs (nodes_needed), but its block only exists while its
/// capture does: track OFF, unassigned, or capture released
/// mid-call froze EQ filter tails and gate/compressor envelopes
/// exactly like the compensation delay lines above, to replay
/// minutes-old audio when the track returned. Idempotent and
/// allocation-free, so calling it every tick the track is away
/// costs nothing measurable. External VST3 instances have no
/// host reset here and keep their own state (named limit);
/// their bypass fade still snaps, so a returning track never
/// blends dry past an insert that is visibly on (or wet past
/// one that is visibly bypassed).
fn reset_chain_builtin_state(chain: &mut [ChainSlot]) {
    for slot in chain.iter_mut() {
        if let Some(processor) = slot.builtin_processor.as_mut() {
            processor.reset_signal_state();
        }
        slot.held_builtin_gr_db = 0.0;
        slot.held_builtin_clip = false;
        slot.held_builtin_gate_open = None;
        slot.plugin_fade = None;
    }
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
        process_failure: ProcessFailureState::default(),
        plugin_fade: None,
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
    // Declared plug-in latency is an untrusted u32 per slot:
    // a plain sum wraps (release) or panics (debug) on absurd
    // declarations instead of saturating.
    chain
        .iter()
        .map(|slot| slot.latency_samples())
        .fold(0u32, u32::saturating_add)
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

/// Read one stdin command line as raw bytes, bounded.
///
/// `BufRead::lines()` yields `Err` on a non-UTF-8 line, and the
/// previous `while let Some(Ok(line))` loop treated that as EOF:
/// one stray binary line silently terminated the engine (Linux
/// field test 2026-12-17). Reading bytes and lossy-converting
/// makes it an ordinary invalid-JSON error event instead. Lines
/// past `max` bytes are drained to the newline and reported as
/// oversized so a newline-free flood cannot grow memory without
/// bound. Returns `Ok(None)` only at real EOF / IO error.
fn read_command_line(
    reader: &mut impl BufRead,
    buf: &mut Vec<u8>,
    max: usize,
) -> std::io::Result<Option<bool>> {
    buf.clear();
    let mut oversized = false;
    loop {
        let chunk = reader.fill_buf()?;
        if chunk.is_empty() {
            // EOF: a partial final line still counts as a command.
            return Ok(if buf.is_empty() && !oversized {
                None
            } else {
                Some(oversized)
            });
        }
        let (take, done) = match chunk.iter().position(|b| *b == b'\n') {
            Some(pos) => (pos + 1, true),
            None => (chunk.len(), false),
        };
        if !oversized {
            if buf.len() + take > max {
                oversized = true;
                buf.clear();
            } else {
                buf.extend_from_slice(&chunk[..take]);
            }
        }
        reader.consume(take);
        if done {
            return Ok(Some(oversized));
        }
    }
}

/// Early CLI exits that must never fall through to `serve()`:
/// `--help`/`--version` (and short forms) print and exit 0, and
/// any other unrecognised first argument is a usage error
/// (exit 2) instead of silently starting the JSON-lines server
/// and hanging a terminal caller. `None` (no argument),
/// `scan` and `list-audio` return `None` here and keep their
/// existing paths; the Electron spawner passes no arguments.
fn early_cli_exit(arg: Option<&str>) -> Option<(i32, String)> {
    const USAGE: &str = "usage: studio-engine [--help | --version | scan <path-to-vst3> | list-audio]\n\
        With no arguments, serves JSON-lines commands on stdin \
        (configure, activity, open-editor, ping, shutdown); \
        events are JSON lines on stderr.";
    match arg {
        None | Some("scan" | "list-audio") => None,
        Some("--help" | "-h" | "help") => Some((0, USAGE.to_string())),
        Some("--version" | "-V" | "version") => {
            Some((0, format!("studio-engine {}", env!("CARGO_PKG_VERSION"))))
        }
        Some(other) => Some((2, format!("unknown argument: {other}\n{USAGE}"))),
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if let Some((code, message)) = early_cli_exit(args.get(1).map(String::as_str)) {
        if code == 0 {
            println!("{message}");
        } else {
            eprintln!("{message}");
        }
        std::process::exit(code);
    }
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

/// Queued editor requests between audio-loop drains. The loop
/// drains every tick it reaches, but a tick can stall behind a
/// chain rebuild / capture work, so stdin can queue a burst.
const EDITOR_REQUEST_QUEUE_CAP: usize = 32;

/// Queue one editor request; returns the request evicted to make
/// room, if any, so the caller can count and name it instead of
/// dropping silently.
///
/// The old `if len < 32 { push }` kept the FIRST 32 and silently
/// discarded everything newer: 32 duplicate opens for one slot
/// filled the queue and the user's close-editor after them
/// vanished (editor popped up / stayed open against the latest
/// intent), and a 33rd distinct open was dropped with no event,
/// leaving main's pending-editor claim to die on its deadline
/// as a misleading timeout.
///
/// Latest intent wins instead, without reordering distinct
/// intents: a duplicate (same slot, same action) is replaced by
/// the newer request at the end (open,close,open still drains
/// as close,open), `editor-always-on-top` is global (it applies
/// to every loaded plug-in, the slot id is ignored at drain) so
/// only its latest value is kept, and a still-full queue evicts
/// the OLDEST request -- never the one just issued.
fn enqueue_editor_request(
    queue: &mut Vec<EditorRequest>,
    request: EditorRequest,
) -> Option<EditorRequest> {
    if request.action == "editor-always-on-top" {
        queue.retain(|queued| queued.action != "editor-always-on-top");
    } else {
        queue.retain(|queued| {
            !(queued.slot_id == request.slot_id && queued.action == request.action)
        });
    }
    let evicted = if queue.len() >= EDITOR_REQUEST_QUEUE_CAP {
        Some(queue.remove(0))
    } else {
        None
    };
    queue.push(request);
    evicted
}

/// Editor window position from stdin numbers. `x as i32` wrapped
/// an out-of-range i64 (2^32+100 became 100), placing the editor
/// at a coordinate nobody asked for; an unrepresentable position
/// is no position (default placement), never a wrapped one.
fn editor_position(x: Option<i64>, y: Option<i64>) -> Option<(i32, i32)> {
    Some((i32::try_from(x?).ok()?, i32::try_from(y?).ok()?))
}

/// Drop remembered open-editor options for slots the current
/// profile no longer configures. Options were inserted for every
/// open-editor BEFORE slot validation and never removed, so
/// unknown/removed slot ids accumulated for the engine's whole
/// lifetime (one row per distinct id ever seen). A removed slot
/// has no editor to retry; re-adding it comes with a fresh
/// explicit open carrying its own options.
fn prune_editor_options(
    options: &mut std::collections::HashMap<String, EditorRequest>,
    configured_ids: &std::collections::HashSet<&str>,
) {
    options.retain(|slot_id, _| configured_ids.contains(slot_id.as_str()));
}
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
    // Event writer separation (same pipe-stall reason as
    // the PCM writer): bounded queue + dedicated thread;
    // a full queue drops and counts instead of stalling
    // the audio tick / capture threads on stderr.
    let (event_tx, event_rx) = std::sync::mpsc::sync_channel::<String>(1024);
    std::thread::Builder::new()
        .name("studio-event-writer".into())
        .spawn(move || {
            let stderr = std::io::stderr();
            while let Ok(line) = event_rx.recv() {
                let mut lock = stderr.lock();
                let _ = writeln!(lock, "{line}");
                let _ = lock.flush();
            }
        })
        .expect("spawn event writer thread");
    let event_dropped = Arc::new(AtomicU64::new(0));
    let events: EventSink = {
        let event_dropped = event_dropped.clone();
        Arc::new(move |value: serde_json::Value| {
            if event_tx.try_send(value.to_string()).is_err() {
                event_dropped.fetch_add(1, Ordering::SeqCst);
            }
        })
    };
    let shared = Arc::new(Mutex::new(Shared {
        config: Arc::new(EngineConfig::default()),
        activity: Activity::default(),
        capture_version: 0,
        chain_version: 0,
        capture_key: String::new(),
        chain_key: String::new(),
        share_proof: None,
        share_proof_at: None,
        share_proof_evaluations: 0,
        share_proof_blocked_events: 0,
        share_proof_resumed_events: 0,
        share_proof_generation: 0,
        share_proof_for_generation: 0,
        share_proof_discarded_events: 0,
    }));
    let last_profile: Arc<Mutex<serde_json::Value>> = Arc::new(Mutex::new(serde_json::json!({})));
    let shutdown = Arc::new(AtomicBool::new(false));
    let editor_requests: Arc<Mutex<Vec<EditorRequest>>> = Arc::new(Mutex::new(Vec::new()));

    events(serde_json::json!({
        "type": "ready",
        "version": env!("CARGO_PKG_VERSION"),
        "platform": if cfg!(windows) { "windows" } else if cfg!(target_os = "linux") { "linux" } else { "unsupported" },
    }));

    let proof_watcher = {
        let shared = shared.clone();
        let events = events.clone();
        let shutdown = shutdown.clone();
        std::thread::Builder::new()
            .name("studio-share-proof".into())
            .spawn(move || share_proof_watcher(shared, events, shutdown))
            .expect("spawn share proof watcher thread")
    };
    let audio = {
        let shared = shared.clone();
        let events = events.clone();
        let shutdown = shutdown.clone();
        let editor_requests = editor_requests.clone();
        let event_dropped = event_dropped.clone();
        std::thread::Builder::new()
            .name("studio-audio".into())
            .spawn(move || audio_loop(shared, events, shutdown, editor_requests, event_dropped))
            .expect("spawn audio thread")
    };

    let stdin = std::io::stdin();
    let mut reader = stdin.lock();
    let mut raw_line: Vec<u8> = Vec::new();
    // Cumulative editor-queue evictions (see enqueue_editor_request):
    // each eviction is named in an event carrying this count.
    let mut editor_queue_evictions: u64 = 0;
    // 64 MiB: a configure profile carrying several saved plugin
    // states stays well under this; past it the line is drained
    // and rejected, never buffered without bound.
    while let Ok(Some(oversized)) = read_command_line(&mut reader, &mut raw_line, 64 << 20) {
        if oversized {
            events(serde_json::json!({"type": "error", "message": "command line too large"}));
            continue;
        }
        let line_owned = String::from_utf8_lossy(&raw_line);
        let line = line_owned.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(mut command) = serde_json::from_str::<serde_json::Value>(line) else {
            events(serde_json::json!({"type": "error", "message": "invalid JSON command"}));
            continue;
        };
        match command.get("type").and_then(|v| v.as_str()) {
            Some("configure") => {
                if let Some(profile) =
                    command.as_object_mut().and_then(|object| object.remove("profile"))
                {
                    // Parse BEFORE the shared lock: from_profile
                    // walks the whole profile (saved plug-in
                    // states included), and the audio loop takes
                    // that lock every 5 ms tick -- parsing under
                    // it stalled the tick by the full parse on
                    // every configure (fader drags included).
                    // Stdin is the only config/activity writer,
                    // so the proof identity captured under the
                    // lock below is still the pre-mutation one.
                    let mut config = EngineConfig::from_profile(&profile);
                    // Monotonic configure sequence (separate from
                    // the persisted revision) so deferred drag
                    // edits rebuild the graph plan immediately.
                    if let Some(sequence) =
                        command.get("configureSequence").and_then(|v| v.as_u64())
                    {
                        config.configure_sequence = sequence;
                    }
                    let mut guard = shared.lock().unwrap();
                    let proof_identity_before = guard.share_proof_identity();
                    guard.config = Arc::new(config);
                    let config = guard.config.clone();
                    guard.invalidate_share_proof_if_identity_changed(&proof_identity_before);
                    let voice_needed = guard.config.voice_capture_needed(&guard.activity);
                    let mixer_input_ids: Vec<String> = guard
                        .config
                        .needed_mixer_inputs(&guard.activity)
                        .iter()
                        .map(|input| input.source_id.clone())
                        .collect();
                    let audio_share_needed =
                        guard.config.audio_share_capture_needed(&guard.activity);
                    let cap = capture_key(
                        &profile,
                        &config,
                        voice_needed,
                        &mixer_input_ids,
                        audio_share_needed,
                    );
                    if cap != guard.capture_key {
                        guard.capture_key = cap;
                        guard.capture_version += 1;
                    }
                    let chain = chain_key_of(&config, voice_needed, guard.activity.any_audio());
                    if chain != guard.chain_key {
                        guard.chain_key = chain;
                        guard.chain_version += 1;
                    }
                    drop(guard);
                    // Moved, not cloned: the profile carries the
                    // saved plug-in states.
                    *last_profile.lock().unwrap() = profile;
                }
            }
            Some("activity") => {
                // Borrowed, not cloned (saved plug-in states);
                // stdin is the only last_profile user, so
                // holding it across the shared lock cannot
                // deadlock or stall the audio loop.
                let profile_guard = last_profile.lock().unwrap();
                let profile = &*profile_guard;
                let gate_seq = command.get("gateSeq").and_then(|v| v.as_u64()).unwrap_or(0);
                let screen_seq = command.get("screenSeq").and_then(|v| v.as_u64()).unwrap_or(0);
                let applied = {
                    let mut guard = shared.lock().unwrap();
                    let proof_identity_before = guard.share_proof_identity();
                    guard.activity = Activity::from_value(&command);
                    guard.invalidate_share_proof_if_identity_changed(&proof_identity_before);
                    (
                        guard.activity.voice_send_muted,
                        guard.activity.push_to_talk_gated,
                        guard.activity.master_send_blocked,
                        guard.activity.playback_route,
                        guard.activity.live_sharing,
                        guard.activity.screen_share_audio_direct,
                        guard.activity.screen_share_output.clone(),
                    )
                };
                // Gate + screen-suppression ack: emitted only
                // after the activity (mute/PTT/masterSendBlocked
                // gate, playback route, AND the screen-share
                // direct tuple feeding same-output/overlap
                // suppression) is stored in shared state the
                // audio loop reads. Main must not claim a gate,
                // a route, or a suppression intent applied
                // without this exact echo (main seq included).
                events(serde_json::json!({
                    "type": "activity-ack",
                    "gateSeq": gate_seq,
                    "voiceSendMuted": applied.0,
                    "pushToTalkGated": applied.1,
                    "masterSendBlocked": applied.2,
                    "playbackRoute": applied.3.as_str(),
                    "screenSeq": screen_seq,
                    "liveSharing": applied.4,
                    "screenShareAudioDirect": applied.5,
                    "screenShareAudioOutput": applied.6.as_ref().map(|identity| serde_json::json!({
                        "inputKind": identity.input_kind,
                        "inputGroup": identity.input_group,
                        "deviceId": identity.device_id,
                        "targetProcessId": identity.target_process_id,
                        "targetProcessName": identity.target_process_name,
                        "channelPairStart": identity.channel_pair_start,
                        "deviceName": identity.device_name,
                    })),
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
                let config = guard.config.clone();
                let cap =
                    capture_key(profile, &config, voice_needed, &mixer_input_ids, audio_share_needed);
                if cap != guard.capture_key {
                    guard.capture_key = cap;
                    guard.capture_version += 1;
                }
                let chain = chain_key_of(&config, voice_needed, guard.activity.any_audio());
                if chain != guard.chain_key {
                    guard.chain_key = chain;
                    guard.chain_version += 1;
                }
            }
            Some(kind @ ("open-editor" | "close-editor" | "editor-always-on-top")) => {
                let slot_id = command.get("slotId").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let position = editor_position(
                    command.get("x").and_then(|v| v.as_i64()),
                    command.get("y").and_then(|v| v.as_i64()),
                );
                let evicted = {
                    let mut queue = editor_requests.lock().unwrap();
                    enqueue_editor_request(&mut queue, EditorRequest { slot_id, action: kind.to_string(),
                        always_on_top: command.get("alwaysOnTop").and_then(|v| v.as_bool()).unwrap_or(false), position })
                };
                if let Some(evicted) = evicted {
                    // Never silent: an evicted open ends main's
                    // pending-editor claim by name now, instead
                    // of dying on its deadline as a fake timeout.
                    editor_queue_evictions += 1;
                    if evicted.action == "open-editor" {
                        events(serde_json::json!({
                            "type": "editor-failed", "slotId": evicted.slot_id, "stage": "editor-queue-overflow",
                            "message": format!("editor failed (stage=editor-queue-overflow): editor request queue full, oldest open evicted (evictions={editor_queue_evictions}); reopen explicitly"),
                        }));
                    } else {
                        events(serde_json::json!({
                            "type": "error", "slotId": evicted.slot_id,
                            "message": format!("editor request queue full: oldest {} evicted (evictions={editor_queue_evictions})", evicted.action),
                        }));
                    }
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
    let _ = proof_watcher.join();
    #[cfg(windows)]
    unsafe {
        let _ = windows::Win32::Media::timeEndPeriod(1);
    }
}

/// Capture respawn backoff floor / cap: 250 ms doubling
/// to 5 s, the one schedule shared by terminal-zombie
/// respawn, share spawn retry and capture re-open.
const RESPAWN_BACKOFF_FLOOR_MS: u64 = 250;
const RESPAWN_BACKOFF_CAP_MS: u64 = 5_000;
/// Continuous establishment required before a zombie respawn
/// backoff entry clears. Instant establishment used to clear
/// it, so established -> zombie flapping respawned at once
/// forever and the backoff never grew. The sustain window
/// equals the backoff cap: a capture that stays established
/// this long has outlived the longest retry interval, so
/// clearing then cannot make the flap cadence faster than
/// the capped backoff it replaces; a zombie before the
/// window keeps (and grows) the entry instead.
const ZOMBIE_ESTABLISHED_CLEAR_MS: u64 = RESPAWN_BACKOFF_CAP_MS;

/// Why a capture kind could not be resolved for one
/// selection, as data: resolution itself emits nothing and
/// counts nothing, so each caller owns its reporting
/// discipline. The normal rebuild path reports every failure
/// (capture_kind_for); the terminal-zombie re-resolution
/// reports once per reason episode (see
/// Captures::zombie_reresolve_failure). `stage` is the coded
/// identity-refusal reason when the failure is one; the
/// other failures (virtual device, no app selected,
/// uncapturable kind) carry no stage, exactly as their
/// error events always have. `reportable` is false only
/// when the source is not currently needed: not a failure,
/// nothing to name, and no episode starts or ends.
#[derive(Clone, Debug, PartialEq, Eq)]
struct CaptureKindFailure {
    stage: Option<&'static str>,
    message: String,
    reportable: bool,
}

impl CaptureKindFailure {
    fn unresolved(stage: Option<&'static str>, message: String) -> Self {
        Self {
            stage,
            message,
            reportable: true,
        }
    }

    fn not_needed() -> Self {
        Self {
            stage: None,
            message: String::new(),
            reportable: false,
        }
    }

    /// Episode identity of the reason: the coded stage for
    /// an identity refusal (its message variants -- self /
    /// child / parent own-tree -- are one reason), the
    /// message itself for the uncoded failures.
    fn reason_key(&self) -> String {
        match self.stage {
            Some(stage) => format!("stage:{stage}"),
            None => format!("message:{}", self.message),
        }
    }
}

/// One open kind-resolution failure episode for a source:
/// the reason already reported, and how many same-reason
/// repeats were suppressed (aggregated) since. The episode
/// ends on a reason change (reported once, with this count
/// as suppressedRepeats), on resolution success, or on an
/// episode boundary (capture rebuild / re-designation).
/// Shared by terminal-zombie re-resolution (additional
/// input) and direct-share spawn: both re-resolve the same
/// selection on a capped backoff, so both report once per
/// reason episode instead of re-emitting the error (and
/// re-counting the identity refusal) every retry, forever.
struct ReasonEpisode {
    reason_key: String,
    suppressed: u64,
}

/// Outcome of reporting one failure through a reason
/// episode, so each caller keeps its own cumulative
/// emitted/suppressed counters.
#[derive(Clone, Copy, PartialEq, Eq)]
enum EpisodeReport {
    Emitted,
    Suppressed,
    NotReportable,
}

/// Report one kind-resolution failure once per reason
/// episode for the source. The first failure (and every
/// reason change) emits the error event and, for an
/// identity refusal, counts it; same-reason repeats on the
/// backoff cadence do neither -- they aggregate into the
/// episode, and the next emitted report carries the
/// aggregated count as suppressedRepeats. The caller ends
/// the episode on resolution success or an episode
/// boundary by clearing `episode`. A not-needed source
/// reports nothing and leaves any open episode untouched.
fn report_reason_episode(
    episode: &mut Option<ReasonEpisode>,
    source: &str,
    failure: &CaptureKindFailure,
    events: &EventSink,
) -> EpisodeReport {
    if !failure.reportable {
        return EpisodeReport::NotReportable;
    }
    let reason_key = failure.reason_key();
    if let Some(open) = episode.as_mut() {
        if open.reason_key == reason_key {
            open.suppressed = open.suppressed.saturating_add(1);
            return EpisodeReport::Suppressed;
        }
    }
    let suppressed_repeats = episode
        .replace(ReasonEpisode {
            reason_key,
            suppressed: 0,
        })
        .map_or(0, |open| open.suppressed);
    if let Some(stage) = failure.stage {
        if stage == "target-identity-unverified" {
            capture::record_identity_probe("own-pid-missing");
        }
        capture::record_identity_refusal(stage, None);
        events(serde_json::json!({
            "type": "error",
            "source": source,
            "stage": stage,
            "message": failure.message,
            "suppressedRepeats": suppressed_repeats,
        }));
    } else {
        events(serde_json::json!({
            "type": "error",
            "source": source,
            "message": failure.message,
            "suppressedRepeats": suppressed_repeats,
        }));
    }
    EpisodeReport::Emitted
}

#[derive(Default)]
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
    /// Share captures asked to stop but not yet proven stopped
    /// (thread join not returned). The bool marks a proof-loss
    /// stop: share_proof_stop_events counts it only when the
    /// reap below joins the finished thread. While any entry
    /// is unfinished the capture is still live for reporting
    /// (audioShareCaptureLive / stopping), the direct track
    /// stays silent, and no replacement capture spawns beside
    /// it. The audio loop never joins a wedged capture thread.
    /// (handle, proof-loss stop, stop-requested ms)
    retiring_share: Vec<(CaptureHandle, bool, u64)>,
    /// Mic / mixer-input captures retiring the same way on a
    /// capture rebuild: requested to stop, reaped (joined)
    /// when their threads actually end, never joined inline.
    /// The source name rides along so an overdue stop can be
    /// named for the capture it belongs to.
    /// (handle, stop-requested ms, source name)
    retiring_other: Vec<(CaptureHandle, u64, String)>,
    /// Retiring captures whose join actually returned
    /// (share + mic/mixer): stop-completion evidence beyond
    /// the proof-loss subset counted in share_proof_stop_events.
    retiring_reaped_events: u64,
    /// Replacement mic withheld until the retiring mic join
    /// is proven (named no-send meanwhile): spawning beside
    /// the old thread let two generations of one source run
    /// at once. Spawned automatically after reap.
    pending_mic: bool,
    /// Replacement mixer inputs withheld the same way, with
    /// the kind/ring they will spawn into after join proof.
    pending_inputs: Vec<(String, CaptureKind, Arc<Ring>, bool)>,
    /// Terminal-zombie respawn backoff per source:
    /// (consecutive respawn attempts, next attempt ms).
    /// First zombie respawns at once; repeats back off
    /// 250 ms doubling to the 5 s cap (the share spawn
    /// discipline), and only establishment sustained for
    /// ZOMBIE_ESTABLISHED_CLEAR_MS clears the entry -- a
    /// brief established blip before the next zombie keeps
    /// it, so flapping grows the backoff. Identity
    /// refusals never enter it.
    zombie_respawn: HashMap<String, (u32, u64)>,
    /// When each source was first observed established in
    /// its current unbroken established stretch; dropped
    /// the first tick it is not established. Observation
    /// time, not open time: an unobserved stretch proves
    /// no continuity, so this can only delay a clear.
    zombie_established_since: HashMap<String, u64>,
    /// Open re-resolution failure episode per mixer source
    /// (see ReasonEpisode): repeats of the same reason
    /// neither re-emit the error event nor re-count the
    /// identity refusal; they aggregate here.
    zombie_reresolve_episodes: HashMap<String, Option<ReasonEpisode>>,
    /// Cumulative zombie re-resolution failure reports
    /// emitted / same-reason repeats suppressed, exposed in
    /// latency diagnostics so the aggregation is evidence,
    /// not just absence of events.
    zombie_reresolve_emitted_events: u64,
    zombie_reresolve_suppressed_events: u64,
    generation: u64,
}

/// Track one source's establishment continuity and clear
/// its respawn backoff only once establishment has been
/// observed unbroken for ZOMBIE_ESTABLISHED_CLEAR_MS. Any
/// tick not established (zombie, opening, retrying, no
/// handle) breaks the stretch without clearing: the next
/// zombie respawn then records on top of the kept entry
/// and the backoff grows instead of restarting as a first
/// attempt. Free function over the two maps so the caller
/// can borrow them disjointly from the capture list and
/// clone no source id per tick.
fn zombie_note_established(
    zombie_respawn: &mut HashMap<String, (u32, u64)>,
    zombie_established_since: &mut HashMap<String, u64>,
    source: &str,
    established: bool,
    now_ms: u64,
) {
    if !established {
        zombie_established_since.remove(source);
        return;
    }
    let since = match zombie_established_since.get(source) {
        Some(since) => *since,
        None => {
            zombie_established_since.insert(source.to_string(), now_ms);
            now_ms
        }
    };
    if now_ms.saturating_sub(since) >= ZOMBIE_ESTABLISHED_CLEAR_MS {
        zombie_respawn.remove(source);
    }
}

impl Captures {
    /// Retire the share capture. `proof_stop` marks a stop
    /// caused by lost/absent separation proof while the share
    /// was still needed: reap_retiring counts it in
    /// share_proof_stop_events only when the join returns.
    fn retire_share(&mut self, proof_stop: bool, now_ms: u64) {
        if let Some((handle, _)) = self.audio_share.take() {
            handle.request_stop();
            self.retiring_share.push((handle, proof_stop, now_ms));
        }
    }

    fn stop_all(&mut self, share_proof_stop: bool, now_ms: u64) {
        if let Some(handle) = self.mic.take() {
            handle.request_stop();
            self.retiring_other
                .push((handle, now_ms, "voice-mic".to_string()));
        }
        for (source_id, handle, _, _) in self.mixer_inputs.drain(..) {
            if let Some(handle) = handle {
                handle.request_stop();
                self.retiring_other.push((handle, now_ms, source_id));
            }
        }
        // A capture rebuild observed in the same tick as proof
        // loss is still a proof-loss stop: retiring it as a
        // plain rebuild (proof_stop=false) left the state
        // machine with no capture to stop, so the stop proof
        // counter never reached that stop.
        self.retire_share(share_proof_stop, now_ms);
    }

    /// Reap retiring captures whose threads have finished.
    /// Returns how many proof-loss share stops this reap
    /// proved (join returned), for share_proof_stop_events.
    fn reap_retiring(&mut self) -> u64 {
        let mut proof_stops = 0u64;
        let mut still: Vec<(CaptureHandle, bool, u64)> = Vec::new();
        for (handle, proof_stop, requested_ms) in self.retiring_share.drain(..) {
            if handle.is_finished() {
                // Join evidence counts only a thread that
                // actually ran: a spawn-failed handle is
                // finished by definition and its reap proves
                // no stop.
                let was_started = handle.was_started();
                handle.reap();
                if was_started {
                    self.retiring_reaped_events += 1;
                    if proof_stop {
                        proof_stops += 1;
                    }
                }
            } else {
                still.push((handle, proof_stop, requested_ms));
            }
        }
        self.retiring_share = still;
        // Mic/mixer retiring handles are joined too, not just
        // dropped when finished: the join is the stop proof,
        // and the reaped counter is its evidence. A wedged
        // thread stays listed (retiring count / pending age),
        // never silently forgotten.
        let mut still_other: Vec<(CaptureHandle, u64, String)> = Vec::new();
        for (handle, requested_ms, source) in self.retiring_other.drain(..) {
            if handle.is_finished() {
                let was_started = handle.was_started();
                handle.reap();
                if was_started {
                    self.retiring_reaped_events += 1;
                }
            } else {
                still_other.push((handle, requested_ms, source));
            }
        }
        self.retiring_other = still_other;
        proof_stops
    }

    /// Captures asked to stop but not yet join-proven.
    fn retiring_count(&self) -> usize {
        self.retiring_share.len() + self.retiring_other.len()
    }

    /// An unfinished retiring capture exists for this source:
    /// its replacement must not spawn until the join proves
    /// the old generation ended.
    fn retiring_unfinished(&self, source: &str) -> bool {
        if source == "audio-share" {
            return self
                .retiring_share
                .iter()
                .any(|(handle, _, _)| !handle.is_finished());
        }
        self.retiring_other
            .iter()
            .any(|(handle, _, name)| name == source && !handle.is_finished())
    }

    /// Sources currently in named no-send because their
    /// replacement is withheld behind an unproven join.
    fn retiring_no_send_sources(&self) -> Vec<String> {
        let mut sources = Vec::new();
        if self.pending_mic {
            sources.push("voice-mic".to_string());
        }
        for (source_id, _, _, _) in &self.pending_inputs {
            sources.push(source_id.clone());
        }
        sources
    }

    /// Spawn withheld replacements whose old generation is
    /// now join-proven. Returns sources spawned this call.
    fn spawn_pending(
        &mut self,
        events: &EventSink,
        mic_ring: &Arc<Ring>,
        mic_device_id: &Option<String>,
    ) -> Vec<String> {
        let mut spawned = Vec::new();
        if self.pending_mic && !self.retiring_unfinished("voice-mic") {
            self.pending_mic = false;
            self.mic = Some(spawn_capture(
                CaptureKind::Endpoint {
                    device_id: mic_device_id.clone(),
                    channel_pair_start: 0,
                },
                mic_ring.clone(),
                events.clone(),
                "voice-mic".to_string(),
            ));
            spawned.push("voice-mic".to_string());
        }
        let mut still_pending = Vec::new();
        for (source_id, kind, ring, fault) in std::mem::take(&mut self.pending_inputs) {
            if self.retiring_unfinished(&source_id) {
                still_pending.push((source_id, kind, ring, fault));
            } else {
                let handle = spawn_capture(kind, ring.clone(), events.clone(), source_id.clone());
                if let Some(entry) = self
                    .mixer_inputs
                    .iter_mut()
                    .find(|(id, _, _, _)| *id == source_id)
                {
                    entry.1 = Some(handle);
                    entry.2 = ring;
                    entry.3 = fault;
                } else {
                    self.mixer_inputs.push((source_id.clone(), Some(handle), ring, fault));
                }
                spawned.push(source_id);
            }
        }
        self.pending_inputs = still_pending;
        spawned
    }

    fn zombie_respawn_due(&self, source: &str, now_ms: u64) -> bool {
        self.zombie_respawn
            .get(source)
            .is_none_or(|(_, next_ms)| now_ms >= *next_ms)
    }

    fn zombie_respawn_record(&mut self, source: &str, now_ms: u64) {
        let entry = self.zombie_respawn.entry(source.to_string()).or_insert((0, 0));
        entry.0 = entry.0.saturating_add(1);
        let backoff_ms = (RESPAWN_BACKOFF_FLOOR_MS << (entry.0 - 1).min(5))
            .min(RESPAWN_BACKOFF_CAP_MS);
        entry.1 = now_ms.saturating_add(backoff_ms);
    }

    /// Report one terminal-zombie re-resolution failure
    /// through the shared reason-episode gate (see
    /// report_reason_episode): once per reason episode,
    /// same-reason repeats aggregate into the cumulative
    /// suppressed counter instead of re-emitting. Resolution
    /// success (in respawn_terminal_zombies) or a capture
    /// rebuild ends the episode.
    fn zombie_reresolve_failure(
        &mut self,
        source: &str,
        failure: &CaptureKindFailure,
        events: &EventSink,
    ) {
        if !failure.reportable {
            return;
        }
        let episode = self
            .zombie_reresolve_episodes
            .entry(source.to_string())
            .or_insert(None);
        match report_reason_episode(episode, source, failure, events) {
            EpisodeReport::Emitted => {
                self.zombie_reresolve_emitted_events =
                    self.zombie_reresolve_emitted_events.saturating_add(1);
            }
            EpisodeReport::Suppressed => {
                self.zombie_reresolve_suppressed_events = self
                    .zombie_reresolve_suppressed_events
                    .saturating_add(1);
            }
            EpisodeReport::NotReportable => {}
        }
    }

    /// Reap terminal-zombie mic / mixer-input captures and
    /// respawn them under the same selection, instead of
    /// parking no-input/no-send until an unrelated config
    /// rebuild. Only respawnable finishes qualify (zombie
    /// cause or spawn failure; see
    /// CaptureHandle::finished_respawnable): an identity
    /// refusal stays parked until reselect, and a live
    /// capture delivering silent frames is never touched --
    /// silence is not a zombie proof. The dead handle goes
    /// through retiring + reap (join counted), the
    /// replacement through pending + spawn_pending (never
    /// beside an unproven join), into a fresh ring so the
    /// old generation's frames/activity cannot prove the
    /// new one. Returns sources actually spawned this call.
    fn respawn_terminal_zombies(
        &mut self,
        now_ms: u64,
        voice_needed: bool,
        mic_ring: &mut Arc<Ring>,
        mic_device_id: &Option<String>,
        events: &EventSink,
        mixer_kind: &dyn Fn(&str) -> Result<CaptureKind, CaptureKindFailure>,
    ) -> Vec<String> {
        // Sustained establishment clears the backoff: a
        // capture that recovered for a full clear window
        // and later zombies again respawns at once, while
        // an established blip straight back into a zombie
        // keeps the entry so the backoff grows (flapping
        // cannot restart as a first attempt every time).
        let mic_established = self
            .mic
            .as_ref()
            .is_some_and(|handle| handle.established(mic_ring));
        zombie_note_established(
            &mut self.zombie_respawn,
            &mut self.zombie_established_since,
            "voice-mic",
            mic_established,
            now_ms,
        );
        for (source_id, handle, ring, _) in &self.mixer_inputs {
            let established = handle
                .as_ref()
                .is_some_and(|handle| handle.established(ring));
            zombie_note_established(
                &mut self.zombie_respawn,
                &mut self.zombie_established_since,
                source_id,
                established,
                now_ms,
            );
        }

        let mut spawned = Vec::new();
        if voice_needed
            && self
                .mic
                .as_ref()
                .is_some_and(|handle| handle.finished_respawnable(mic_ring))
            && self.zombie_respawn_due("voice-mic", now_ms)
        {
            if let Some(handle) = self.mic.take() {
                handle.request_stop();
                self.retiring_other
                    .push((handle, now_ms, "voice-mic".to_string()));
            }
            self.reap_retiring();
            *mic_ring = Arc::new(Ring::new(CAPTURE_RING_CAPACITY_FRAMES));
            self.pending_mic = true;
            self.zombie_respawn_record("voice-mic", now_ms);
            spawned.extend(self.spawn_pending(events, mic_ring, mic_device_id));
        }
        let candidates: Vec<String> = self
            .mixer_inputs
            .iter()
            .filter(|(source_id, handle, ring, _)| {
                handle
                    .as_ref()
                    .is_some_and(|handle| handle.finished_respawnable(ring))
                    && self.zombie_respawn_due(source_id, now_ms)
            })
            .map(|(source_id, _, _, _)| source_id.clone())
            .collect();
        for source_id in candidates {
            // Re-resolve the kind under the current selection:
            // a process target is revalidated by the fresh
            // generation, never captured by bare pid. An
            // unresolved kind stays named no-input and is
            // re-resolved on the backoff, not spun on; the
            // failure is reported once per reason episode
            // (same-reason repeats aggregate instead of
            // re-emitting the error and re-counting the
            // identity refusal every backoff interval,
            // forever). Resolution success ends the episode.
            let kind = match mixer_kind(&source_id) {
                Ok(kind) => {
                    self.zombie_reresolve_episodes.remove(&source_id);
                    kind
                }
                Err(failure) => {
                    self.zombie_reresolve_failure(&source_id, &failure, events);
                    self.zombie_respawn_record(&source_id, now_ms);
                    continue;
                }
            };
            let fault = kind.frame_absence_is_fault();
            if let Some(entry) = self
                .mixer_inputs
                .iter_mut()
                .find(|(id, _, _, _)| *id == source_id)
            {
                if let Some(handle) = entry.1.take() {
                    handle.request_stop();
                    self.retiring_other
                        .push((handle, now_ms, source_id.clone()));
                }
            }
            self.reap_retiring();
            self.pending_inputs.push((
                source_id.clone(),
                kind,
                Arc::new(Ring::new(CAPTURE_RING_CAPACITY_FRAMES)),
                fault,
            ));
            self.zombie_respawn_record(&source_id, now_ms);
            spawned.extend(self.spawn_pending(events, mic_ring, mic_device_id));
        }
        spawned
    }

    /// How long the oldest share-capture stop has been
    /// pending; None when no share stop is outstanding. A
    /// wedged capture thread grows this without bound while
    /// captureLive/stopping stay true: named, measurable
    /// unproven stop, never a claimed stop.
    fn share_stop_pending_ms(&self, now_ms: u64) -> Option<u64> {
        self.retiring_share
            .iter()
            .filter(|(handle, _, _)| !handle.is_finished())
            .map(|(_, _, requested_ms)| now_ms.saturating_sub(*requested_ms))
            .max()
    }

    /// Oldest retiring stop still pending across share and
    /// mic/mixer captures, with its source name; None when
    /// every requested stop is join-proven. The mic/mixer
    /// requested-at stamps were stored but never reported,
    /// so a wedged mic thread read as a bare count with no
    /// age and no name.
    fn oldest_retiring_pending(&self, now_ms: u64) -> Option<(u64, String)> {
        let share = self
            .retiring_share
            .iter()
            .filter(|(handle, _, _)| !handle.is_finished())
            .map(|(_, _, requested_ms)| {
                (now_ms.saturating_sub(*requested_ms), "audio-share".to_string())
            });
        let other = self
            .retiring_other
            .iter()
            .filter(|(handle, _, _)| !handle.is_finished())
            .map(|(_, requested_ms, source)| {
                (now_ms.saturating_sub(*requested_ms), source.clone())
            });
        share.chain(other).max_by_key(|(age_ms, _)| *age_ms)
    }

    /// Every retiring stop past the deadline, oldest age per
    /// source: the deadline warning is per source, so a second
    /// wedged capture must be named even while an older stop
    /// is still pending (the single oldest-only warning left
    /// it unnamed until the first stop recovered, and its
    /// recovery then cleared the named failure while the
    /// second stop was still unproven).
    fn overdue_retiring_pending(
        &self,
        now_ms: u64,
        deadline_ms: u64,
    ) -> Vec<(u64, String)> {
        let mut by_source: Vec<(u64, String)> = Vec::new();
        let mut push = |age_ms: u64, source: String| {
            if age_ms <= deadline_ms {
                return;
            }
            if let Some(entry) = by_source.iter_mut().find(|(_, name)| *name == source) {
                entry.0 = entry.0.max(age_ms);
            } else {
                by_source.push((age_ms, source));
            }
        };
        for (handle, _, requested_ms) in &self.retiring_share {
            if !handle.is_finished() {
                push(
                    now_ms.saturating_sub(*requested_ms),
                    "audio-share".to_string(),
                );
            }
        }
        for (handle, requested_ms, source) in &self.retiring_other {
            if !handle.is_finished() {
                push(now_ms.saturating_sub(*requested_ms), source.clone());
            }
        }
        by_source
    }

    /// A designated-output capture thread is actually running:
    /// the current capture, or a retiring one whose stop is
    /// not yet proven. Never inferred from intent.
    fn share_capture_live(&self) -> bool {
        // Live = established (opened/running) current capture,
        // or a retiring capture whose stop is unproven. An
        // opening/retrying/terminal current capture is not
        // live: reporting it live claimed a share delivering
        // 0 frames and held suppression over the additional
        // input.
        self.audio_share
            .as_ref()
            .is_some_and(|(handle, ring)| handle.established(ring))
            || self
                .retiring_share
                .iter()
                .any(|(handle, _, _)| !handle.is_finished())
    }

    /// A share capture stop is requested but unproven.
    fn share_capture_stopping(&self) -> bool {
        self.retiring_share
            .iter()
            .any(|(handle, _, _)| !handle.is_finished())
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
        .max(voice_latency.saturating_add(bus_latency))
        .max(additional_latency)
        .max(additional_latency.saturating_add(bus_latency));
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
    slot.process_failure.reset_fresh_instance();
    // Attach is not a manual toggle: the track was silent
    // while loading, so the instance sounds fully wet (or
    // settled bypass) from the first frame, never a dry blend.
    slot.plugin_fade = None;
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

/// Separation-proof watcher: the single owner evaluating
/// audio_share_separation_proof while a send needs the
/// direct share. Re-evaluates on designation / playback
/// route change and every SHARE_PROOF_REEVAL_MS for every
/// designation, so an OS default-output switch during the
/// share is caught and the verdict carries a freshness
/// heartbeat the audio loop can expire (share_proof_effective).
/// Non-render designations re-evaluate as a pure function
/// (no OS query); only render loopback queries the default
/// endpoint. Runs off the audio loop because that query can
/// block (COM / pactl spawn). The audio loop only reads the
/// verdict and stops/starts the capture; blocked transitions
/// emit the named reason.
fn share_proof_watcher(
    shared: Arc<Mutex<Shared>>,
    events: EventSink,
    shutdown: Arc<AtomicBool>,
) {
    let mut last_key = String::new();
    let mut last_eval: Option<std::time::Instant> = None;
    while !shutdown.load(Ordering::SeqCst) {
        // Identity is a formatted String; computing it every
        // 50 ms idle tick churned cross-thread allocations and
        // grew RSS ~0.9 kB/s via glibc arena fragmentation
        // (Linux field test 2026-12-17, flat with
        // MALLOC_ARENA_MAX=1). Only build it when capture is
        // actually needed.
        let (config, activity, generation, identity) = {
            let guard = shared.lock().unwrap();
            let needed = guard.config.audio_share_capture_needed(&guard.activity);
            (
                guard.config.clone(),
                guard.activity.clone(),
                guard.share_proof_generation,
                if needed {
                    guard.share_proof_identity()
                } else {
                    String::new()
                },
            )
        };
        if !config.audio_share_capture_needed(&activity) {
            let mut guard = shared.lock().unwrap();
            // Only the generation this snapshot read may be
            // cleared here; a newer identity owns its own verdict.
            if guard.share_proof_generation == generation {
                if guard.share_proof.take().is_some() {
                    guard.share_proof_discarded_events += 1;
                }
                guard.share_proof_at = None;
            }
            drop(guard);
            last_key.clear();
            last_eval = None;
            std::thread::sleep(std::time::Duration::from_millis(50));
            continue;
        }
        // The watcher key IS the proof identity (single owner):
        // a hand-rolled subset missed device_name / process
        // name / kind, so those flips waited for the periodic
        // re-evaluation instead of re-proving at once.
        let key = format!("{generation}|{identity}");
        let due = key != last_key
            || last_eval.is_none_or(|at| {
                at.elapsed() >= std::time::Duration::from_millis(SHARE_PROOF_REEVAL_MS)
            });
        if due {
            last_key = key;
            // Freshness is measured from evaluation START: the
            // OS default-endpoint fact is read somewhere inside
            // the query, so stamping completion let a query that
            // blocked for seconds (Linux pactl allows 3 s) mint a
            // Proven honoured for query-duration + deadline after
            // the fact was read. A query slower than the deadline
            // now lands already stale (fail-closed proof-stale)
            // and the next cycle re-evaluates at once.
            let evaluated_at = std::time::Instant::now();
            last_eval = Some(evaluated_at);
            let next = audio_share_proof_now(&config, activity.playback_route);
            // Discard a verdict computed for a superseded
            // generation (designation / route / needed moved
            // while the OS query blocked, including A -> B -> A:
            // identity equality cannot resurrect it).
            let blocked_reason = {
                let mut guard = shared.lock().unwrap();
                guard.apply_share_proof(generation, next, evaluated_at)
            };
            if let Some(reason) = blocked_reason {
                events(serde_json::json!({
                    "type": "error",
                    "source": "audio-share",
                    "message": reason,
                }));
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(25));
    }
}

/// Per-hop peak evidence (counting only): cumulative peak,
/// last-1s peak (reset at each diagnostics emission),
/// audible-frame counts (peak >= -80 dBFS, the shared
/// audible threshold) and peak-bucket frame counts, so the
/// hop where Master level disappears is named by the next
/// debug copy instead of inferred.
#[derive(Clone, Copy, Default)]
struct HopPeak {
    peak: f32,
    recent_peak: f32,
    audible_frames: u64,
    recent_audible_frames: u64,
    frames: u64,
    /// Frame-peak buckets: silent(0), (0,-80dB), [-80,-40),
    /// [-40,-12), [-12,inf).
    buckets: [u64; 5],
}
impl HopPeak {
    fn observe(&mut self, block: &[f32]) {
        for frame in block.chunks_exact(2) {
            let peak = frame[0].abs().max(frame[1].abs());
            if !peak.is_finite() { continue; }
            self.frames += 1;
            if peak > self.peak { self.peak = peak; }
            if peak > self.recent_peak { self.recent_peak = peak; }
            if peak >= 0.0001 {
                self.audible_frames += 1;
                self.recent_audible_frames += 1;
            }
            let bucket = if peak == 0.0 { 0 }
                else if peak < 0.0001 { 1 }
                else if peak < 0.01 { 2 }
                else if peak < 0.251_188_64 { 3 }
                else { 4 };
            self.buckets[bucket] += 1;
        }
    }
    fn reset_recent(&mut self) {
        self.recent_peak = 0.0;
        self.recent_audible_frames = 0;
    }
    fn json(&self) -> serde_json::Value {
        let db = |peak: f32| if peak > 0.0 { 20.0 * peak.log10() } else { -120.0 };
        serde_json::json!({
            "peakDb": db(self.peak),
            "recentPeakDb": db(self.recent_peak),
            "audibleFrames": self.audible_frames,
            "recentAudibleFrames": self.recent_audible_frames,
            "frames": self.frames,
            "peakBuckets": self.buckets,
        })
    }
}

/// Identity-probe stages + fixed-send evidence, inserted into
/// both suppression reports (counting/values only, never pids
/// or names). The send fields are what the ENGINE actually
/// holds -- fader, saved/effective send gain, Bus fader, mute,
/// whether the additional input also feeds the Bus directly,
/// and the measured send contribution peak -- so one debug
/// copy decides pre- versus post-fader (fader down + send
/// peak down by the same dB = post; fader value not moving =
/// configure; send silent but Bus loud = additional direct
/// input or Bus chain tail).
fn insert_identity_send_diag(
    object: &mut serde_json::Map<String, serde_json::Value>,
    config: &EngineConfig,
    fixed_send_recent_peak: f32,
    fixed_send_recent_window_ms: u64,
    fixed_send_peak: f32,
    additional_send_recent_peak: f32,
    additional_send_peak: f32,
) {
    let probe = capture::identity_probe_stats();
    for (key, index) in [
        ("identityProbeOk", 0), ("identityProbeSyncFallback", 1),
        ("identityProbeOpenProcess", 2), ("identityProbeWait", 3),
        ("identityProbeExitCode", 4), ("identityProbeProcessTimes", 5),
        ("identityProbeCreationMissing", 6), ("identityProbeImageQuery", 7),
        ("identityProbeImageMissing", 8), ("identityProbeOwnPidMissing", 9),
        ("identityProbeNoSnapshot", 10),
    ] {
        object.insert(key.into(), probe.by_stage[index].into());
    }
    object.insert("identityProbeLastStage".into(), probe.last_failure_stage.into());
    let bus_id = config.bus_id.as_deref().unwrap_or_default();
    let send_index = config.routes.iter().position(|route| {
        route.from_id == "voice-mic" && route.to_id == bus_id && !route.main_output
    });
    let db = |peak: f32| if peak > 0.0 { 20.0 * peak.log10() } else { -120.0 };
    object.insert("fixedFaderGainDb".into(), config.voice_strip.gain_db.into());
    object.insert("fixedStripMuted".into(), config.voice_strip.muted.into());
    object.insert(
        "fixedSendGainDb".into(),
        send_index.map(|i| config.routes[i].gain_db).unwrap_or(-60.0).into(),
    );
    object.insert(
        "fixedSendEffectiveGainDb".into(),
        send_index
            .and_then(|i| config.effective_route_gains().get(i).copied().flatten())
            .unwrap_or(-60.0)
            .into(),
    );
    object.insert(
        "busFaderGainDb".into(),
        config.node_strip(bus_id).map(|strip| strip.gain_db).unwrap_or(0.0).into(),
    );
    object.insert(
        "additionalToBus".into(),
        config.routes.iter().any(|route| {
            Some(route.from_id.as_str()) == config.additional_input_id.as_deref()
                && route.to_id == bus_id
                && route.enabled
                && !route.muted
        }).into(),
    );
    object.insert("fixedSendRecentPeakDb".into(), db(fixed_send_recent_peak).into());
    // Window the recent peak actually covers (06 re-audit:
    // "recent" reset only at the 1 Hz diagnostics, so a
    // mid-window suppression read covered an unnamed span).
    object.insert("fixedSendRecentWindowMs".into(), fixed_send_recent_window_ms.into());
    object.insert("fixedSendPeakDb".into(), db(fixed_send_peak).into());
    // Bus strip mute + additional->Bus send gain/peak: with
    // fixedSendPeakDb and the Bus hop peak, one copy decides
    // where Bus silence begins (send contribution absent /
    // Bus muted or fader down / Bus chain silent).
    object.insert(
        "busMuted".into(),
        config.node_strip(bus_id).map(|strip| strip.muted).unwrap_or(false).into(),
    );
    let additional_send_index = config.routes.iter().position(|route| {
        Some(route.from_id.as_str()) == config.additional_input_id.as_deref()
            && route.to_id == bus_id
    });
    object.insert(
        "additionalSendGainDb".into(),
        additional_send_index
            .map(|i| config.routes[i].gain_db)
            .unwrap_or(-60.0)
            .into(),
    );
    // Additional->Bus recent peak, same window/reset as the
    // fixed send (06 re-audit: cumulative-only additional peak
    // could not show current Bus contribution or its absence).
    object.insert("additionalSendRecentPeakDb".into(), db(additional_send_recent_peak).into());
    object.insert("additionalSendRecentWindowMs".into(), fixed_send_recent_window_ms.into());
    object.insert("additionalSendPeakDb".into(), db(additional_send_peak).into());
}

fn audio_loop(
    shared: Arc<Mutex<Shared>>,
    events: EventSink,
    shutdown: Arc<AtomicBool>,
    editor_requests: Arc<Mutex<Vec<EditorRequest>>>,
    event_dropped: Arc<AtomicU64>,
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
    let mut mic_ring = Arc::new(Ring::new(CAPTURE_RING_CAPACITY_FRAMES));
    let mut captures = Captures { generation: u64::MAX, ..Default::default() };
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
    // Audio-share separation proof owner state (see
    // audio_share_separation_proof): None while no direct
    // share is needed. The watcher re-evaluates on
    // designation / playback route change and every 250 ms;
    // this loop expires a Proven verdict older than
    // SHARE_PROOF_MAX_AGE_MS so an OS default-output switch
    // during the share stops it instead of resending own
    // playback, even if the watcher query stalls.
    let mut share_proof_prev: Option<ShareProof> = None;
    let mut share_proof_generation_prev: Option<u64> = None;
    // Effective-verdict episode: bumped on every Proven /
    // Blocked / not-evaluated transition of the verdict the
    // audio loop acts on (including proof-stale expiry, which
    // the watcher never sees). Stamped into bus-2/252 PCM
    // frames and the suppression snapshot so main can drop
    // share frames generated under a superseded episode even
    // when the PCM pipe delivers them after the flip report.
    let mut share_proof_episode: u64 = 0;
    // Spawn failures (capture kind unresolved, capture thread
    // spawn failed) retry with capped backoff instead of the
    // old one-shot attempt key, which left the share dead
    // until an unrelated config/proof flip.
    let mut share_spawn_retry = ShareSpawnRetry::default();
    let mut share_proof_stale_events: u64 = 0;
    let mut share_proof_stale_warned = false;
    // Sources whose retiring stop already passed the deadline
    // warning; recovery is emitted only when the set empties.
    let mut retiring_stop_warned: std::collections::HashSet<String> =
        std::collections::HashSet::new();
    let mut retiring_stop_recovery_pending = false;
    // Retiring evidence counters: episode (0 -> pending),
    // expiry (deadline warning per source episode), recovery
    // (overdue set emptied). Emitted in diagnostics so a
    // wedged stop is counted evidence, not just a log line.
    let mut retiring_episode_events: u64 = 0;
    let mut retiring_expiry_events: u64 = 0;
    let mut retiring_recovery_events: u64 = 0;
    let mut retiring_was_pending = false;
    // Proof-stop evidence: incremented only after a live
    // designated-output capture handle was actually stopped
    // (join returned) because separation proof was not Proven
    // while the share was still needed. Blocked-from-start is
    // proven by captureLive=false + the named blocked code;
    // this counter proves the live -> stopped transition.
    let mut share_proof_stop_events: u64 = 0;
    // Suppression report state: window peak since the last
    // diagnostics emission, episode peak since the current
    // suppression generation began, the last emitted state key,
    // and monotonic generation/sequence/counters so downstream
    // can tell fresh proof from a stale or lost report and can
    // count suppression starts, releases and unproven episodes.
    let mut suppressed_peak_max: f32 = 0.0;
    let mut fixed_send_recent_peak: f32 = 0.0;
    let mut fixed_send_recent_window_start = std::time::Instant::now();
    let mut fixed_send_peak: f32 = 0.0;
    let mut additional_send_recent_peak: f32 = 0.0;
    let mut additional_send_peak: f32 = 0.0;
    // Discord Master-only fallback frames (.94): share live
    // in the engine but main has not accepted this proof
    // episode, so bus 253 carried Master alone.
    let mut discord_master_only_fallback_frames: u64 = 0;
    let mut suppressed_episode_peak_max: f32 = 0.0;
    let mut last_suppression_key: Option<String> = None;
    let mut last_suppression_base_key: Option<String> = None;
    let mut suppression_generation: u64 = 0;
    let mut suppression_report_seq: u64 = 0;
    let mut suppression_started_events: u64 = 0;
    let mut suppression_released_events: u64 = 0;
    let mut suppression_unproven_events: u64 = 0;
    let mut prev_suppression_verdict: &'static str = "none";
    // Overlap-unproven exclusion evidence: episodes where the
    // additional input was excluded from Master before graph
    // evaluation because separation from a live direct track
    // could not be proven, and releases when proof returned
    // (or the path stopped sounding). Named state + counters
    // ride every suppression snapshot.
    let mut overlap_excluded = false;
    let mut overlap_excluded_started_events: u64 = 0;
    let mut overlap_excluded_released_events: u64 = 0;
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
    // Bus-2 ceiling engagement (04): counted, never silent.
    let mut share_ceiling_blocks: u64 = 0;
    let mut share_ceiling_over_samples: u64 = 0;
    let mut share_ceiling_pre_peak_max: f32 = 0.0;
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
    let mut editor_load_attempts = EditorLoadAttempts::new(EDITOR_LOAD_ATTEMPT_CAPACITY);
    let mut editor_options: std::collections::HashMap<String, EditorRequest> = std::collections::HashMap::new();
    let master_seq = AtomicU64::new(0);
    let share_direct_seq = AtomicU64::new(0);
    let discord_seq = AtomicU64::new(0);
    // Writer separation: PCM stdout and event stderr are
    // written by dedicated threads behind bounded queues.
    // A stalled main-process pipe must not stall the audio
    // tick (synchronous write_all/flush did: main load ->
    // pipe full -> tick late -> more load). Full queue drops
    // are counted, never silent, and the tick continues.
    let (pcm_writer_tx, pcm_writer_rx) =
        std::sync::mpsc::sync_channel::<Vec<u8>>(64);
    std::thread::Builder::new()
        .name("studio-pcm-writer".into())
        .spawn(move || {
            let stdout = std::io::stdout();
            while let Ok(bytes) = pcm_writer_rx.recv() {
                let mut lock = stdout.lock();
                if lock.write_all(&bytes).is_err() || lock.flush().is_err() {
                    break; // Electron gone.
                }
            }
        })
        .expect("spawn pcm writer thread");
    let mut pcm_writer_dropped_blocks: u64 = 0;
    let mut pcm_writer_dropped_bytes: u64 = 0;
    // Hop peaks: fixed capture / additional capture / Bus1 /
    // Master bus (pre-gate sum) / engine bus1 send (post-gate).
    let mut hop_fixed = HopPeak::default();
    let mut hop_additional = HopPeak::default();
    let mut hop_bus1 = HopPeak::default();
    let mut hop_master_bus = HopPeak::default();
    let mut hop_engine_bus1 = HopPeak::default();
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
    // Cumulative late-tick loss (see TickLateStats): the window
    // maximum above cannot show how much audio time repeated
    // resyncs dropped over a soak.
    let mut tick_late_stats = TickLateStats::default();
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
        let (config, activity, capture_version, chain_version_now, share_proof_snapshot) = {
            let mut guard = shared.lock().unwrap();
            let bound_proof = guard.bound_share_proof();
            (
                guard.config.clone(),
                guard.activity.clone(),
                guard.capture_version,
                guard.chain_version,
                (
                    bound_proof,
                    guard
                        .share_proof_at
                        .map(|at| at.elapsed().as_millis() as u64),
                    guard.share_proof_evaluations,
                    guard.share_proof_blocked_events,
                    guard.share_proof_resumed_events,
                    guard.share_proof_generation,
                    guard.share_proof_discarded_events,
                ),
            )
        };
        let (
            share_proof_raw,
            share_proof_age_ms,
            share_proof_evaluations,
            share_proof_blocked_events,
            share_proof_resumed_events,
            share_proof_generation,
            share_proof_discarded_events,
        ) = share_proof_snapshot;
        // Continuous-proof deadline: a Proven verdict older
        // than SHARE_PROOF_MAX_AGE_MS (watcher stalled inside
        // the OS query, thread wedged) is no longer proof.
        // Everything downstream reads this effective verdict,
        // so expiry stops the capture and the direct send and
        // reports the named proof-stale state; a fresh Proven
        // from the watcher resumes it.
        let share_proof = share_proof_effective(share_proof_raw, share_proof_age_ms);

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
            captures.pending_mic = false;
            captures.pending_inputs.clear();
            captures.zombie_respawn.clear();
            // A rebuild re-resolves (and reports) every
            // selection itself, so zombie backoff continuity
            // and any open re-resolution failure episode end
            // here: a kind that resolves at rebuild and
            // fails at a later zombie is a new episode and
            // reports afresh.
            captures.zombie_established_since.clear();
            captures.zombie_reresolve_episodes.clear();
            captures.stop_all(
                audio_share_needed && share_proof != Some(ShareProof::Proven),
                started.elapsed().as_millis() as u64,
            );
            // Fresh mic ring per capture generation: the old
            // ring was shared across rebuilds, so a retiring
            // mic thread (stop requested, join unproven) kept
            // pushing the OLD device's PCM into the new
            // capture's ring and advancing its frame proof.
            // The retiring thread now pushes into an orphaned
            // ring nobody pulls.
            mic_ring = Arc::new(Ring::new(CAPTURE_RING_CAPACITY_FRAMES));
            fixed_stall.rearm(started.elapsed().as_millis() as u64, 0);
            if voice_needed {
                if captures.retiring_unfinished("voice-mic") {
                    // Named no-send: replacement withheld until
                    // the old mic join is proven (spawn_pending
                    // after reap), never two generations at once
                    // and never a raw-mic bypass.
                    captures.pending_mic = true;
                } else {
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
                let handle = match kind {
                    Some(kind) if captures.retiring_unfinished(&source_id) => {
                        captures.pending_inputs.push((
                            source_id.clone(),
                            kind,
                            ring.clone(),
                            frame_absence_is_fault,
                        ));
                        None
                    }
                    Some(kind) => Some(spawn_capture(
                        kind,
                        ring.clone(),
                        events.clone(),
                        source_id.clone(),
                    )),
                    None => None,
                };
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
            // The designated-output capture is spawned/stopped
            // by the separation-proof state machine below, the
            // single owner for every entry path (saved enabled
            // share after restart, Discord-only sending, Fluxer
            // call, region share). Capture rebuilds only clear
            // it (stop_all above); proof re-spawns it same tick
            // when separation is proven.
            share_spawn_retry.reset();
        }
        // Direct-share capture follows the proof watcher's
        // verdict (single owner; the renderer start gate is
        // only a display mirror). No verdict yet = no capture:
        // a saved enabled share never captures before proof,
        // on any entry path. Proof loss (including expiry)
        // stops the capture (no attenuated resend); proof
        // return restarts it.
        {
            // Reap retiring captures first: a proof-loss stop
            // counts only now, when the join proves the capture
            // thread actually ended. A wedged thread stays
            // retiring (reported live + stopping) and never
            // blocks this loop or Master PCM behind a join.
            share_proof_stop_events += captures.reap_retiring();
            {
                let pending_now = captures.retiring_count() > 0;
                if pending_now && !retiring_was_pending {
                    retiring_episode_events += 1;
                }
                retiring_was_pending = pending_now;
            }
            // Withheld mic/additional replacements spawn only
            // now, after the old join was reaped above.
            let mut respawned =
                captures.spawn_pending(&events, &mic_ring, &config.mic_device_id);
            // Terminal-zombie mic/additional captures reap and
            // respawn here (same selection, capped backoff)
            // instead of parking no-input/no-send until a
            // config rebuild; identity refusals stay parked.
            respawned.extend(captures.respawn_terminal_zombies(
                started.elapsed().as_millis() as u64,
                voice_needed,
                &mut mic_ring,
                &config.mic_device_id,
                &events,
                // Resolve only the zombie source itself, as
                // data: resolving every needed input here
                // re-emitted other sources' errors (and
                // re-counted their identity refusals) on
                // every backoff retry. Reporting is the
                // episode gate's job in
                // respawn_terminal_zombies; a source no
                // longer needed is not a failure.
                &|source_id| {
                    let needed = config.needed_mixer_inputs(&activity);
                    let Some(input) = needed
                        .iter()
                        .copied()
                        .find(|input| input.source_id == source_id)
                    else {
                        return Err(CaptureKindFailure::not_needed());
                    };
                    let processes = process_table_for(std::iter::once(input));
                    resolve_capture_kind(input, &config, &processes)
                },
            ));
            // A respawned capture starts on a fresh ring:
            // fresh stall grace/baseline, fault latch kept
            // until frames actually advance (rearm contract).
            for source in &respawned {
                if source == "voice-mic" {
                    fixed_stall.rearm(started.elapsed().as_millis() as u64, 0);
                }
                if config.additional_input_id.as_deref() == Some(source.as_str()) {
                    additional_stall.rearm(started.elapsed().as_millis() as u64, 0);
                }
            }
            // Retiring-stop deadline: an unproven stop past
            // the deadline is named once per source episode
            // (and cleared only when no overdue stop remains),
            // with the source it belongs to. Source is the
            // dedicated "retiring-capture", never
            // voice-mic/audio-share: latching the fixed-input
            // error for a wedged OLD mic thread would block
            // Master while its replacement capture works. The
            // consequence differs by kind and the message says
            // which: a share stop withholds the replacement
            // share capture, while a mic/mixer replacement
            // already started beside the retiring thread
            // (orphaned ring), so only the old thread's stop
            // is unproven there.
            {
                let overdue = captures.overdue_retiring_pending(
                    started.elapsed().as_millis() as u64,
                    RETIRING_STOP_DEADLINE_MS,
                );
                for (age_ms, source) in &overdue {
                    if retiring_stop_warned.insert(source.clone()) {
                        retiring_expiry_events += 1;
                        let consequence = if source == "audio-share" {
                            "停止完了まで代替の音声共有キャプチャは開始せず、直接音声共有は停止したままです。"
                        } else {
                            "停止完了まで代替キャプチャは開始せず、その入力は名前付き無送信のままです（生マイクへの迂回はしません）。"
                        };
                        events(serde_json::json!({
                            "type": "error",
                            "source": "retiring-capture",
                            "message": format!(
                                "キャプチャ '{source}' の停止が{}秒以上証明できていません（スレッド終了未確認）。{consequence}",
                                age_ms / 1000
                            ),
                        }));
                    }
                }
                retiring_stop_warned
                    .retain(|source| overdue.iter().any(|(_, name)| name == source));
                if retiring_stop_warned.is_empty()
                    && overdue.is_empty()
                    && retiring_stop_recovery_pending
                {
                    retiring_stop_recovery_pending = false;
                    retiring_recovery_events += 1;
                    events(serde_json::json!({
                        "type": "capture-recovered",
                        "source": "retiring-capture",
                    }));
                }
                if !overdue.is_empty() {
                    retiring_stop_recovery_pending = true;
                }
            }
            // Episode advances on verdict change AND on proof
            // generation (identity) change: a re-designation
            // re-proven before this loop observed the interim
            // not-evaluated state kept the old episode, so PCM
            // frames generated under the old designation could
            // ride the new Proven verdict once the replacement
            // capture spawned. Generation change also re-arms
            // spawn retry (attempt identity moved).
            let proof_generation_changed = share_proof_generation_prev
                .is_some_and(|prev| prev != share_proof_generation);
            if share_proof != share_proof_prev || proof_generation_changed {
                share_proof_episode = share_proof_episode.wrapping_add(1);
                if share_proof == Some(ShareProof::Proven) {
                    // Proof return may spawn again at once even
                    // when an earlier attempt failed. Backoff
                    // only: the kind episode / refusal park
                    // survive, so proof flapping cannot
                    // re-emit the same kind failure or respawn
                    // a refused target (the park itself ends
                    // when the blocked branch retires it).
                    share_spawn_retry.reset_backoff();
                }
                share_proof_prev = share_proof;
            }
            share_proof_generation_prev = Some(share_proof_generation);
            // Named stale-proof failure, once per episode (the
            // suppression-state event carries code/reason too).
            let proof_stale = audio_share_needed
                && matches!(
                    share_proof,
                    Some(ShareProof::Blocked { code: "proof-stale", .. })
                );
            if proof_stale && !share_proof_stale_warned {
                share_proof_stale_warned = true;
                share_proof_stale_events += 1;
                if let Some(ShareProof::Blocked { reason, .. }) = share_proof {
                    events(serde_json::json!({
                        "type": "error",
                        "source": "audio-share",
                        "message": reason,
                    }));
                }
            } else if !proof_stale {
                share_proof_stale_warned = false;
            }
            // Establishment continuity for the spawn backoff:
            // only establishment sustained for the backoff cap
            // clears it (note_established); a brief established
            // blip before the thread finishes keeps the entry
            // so flapping grows the backoff instead of
            // restarting at the 250 ms floor every time.
            let share_now_ms = started.elapsed().as_millis() as u64;
            let share_established = captures
                .audio_share
                .as_ref()
                .is_some_and(|(handle, ring)| handle.established(ring));
            share_spawn_retry.note_established(share_established, share_now_ms);
            // A share capture thread that finished on its own
            // (panic / fatal exit / identity refusal) is not
            // established, however long its handle was stored.
            // An identity refusal parks under its attempt key
            // (the mic/additional discipline): respawning the
            // same designation re-refused and re-emitted (and
            // re-counted) the refusal on every backoff retry,
            // forever. Any other finish retires and retries on
            // the spawn backoff instead of pulling silence from
            // an orphaned ring while claiming direct-live.
            if let Some(cause) = captures.audio_share.as_ref().and_then(|(handle, ring)| {
                handle.is_finished().then(|| ring.terminal_cause())
            }) {
                let attempt_key = format!(
                    "{}|{}",
                    config.audio_share_output_key(),
                    activity.playback_route.as_str()
                );
                let disposition = share_finished_disposition(
                    cause,
                    audio_share_needed,
                    share_proof == Some(ShareProof::Proven),
                    share_spawn_retry.refusal_parked_key.as_deref(),
                    &attempt_key,
                );
                match disposition {
                    ShareFinishedDisposition::ParkRefusal => {
                        share_spawn_retry.refusal_parked_key = Some(attempt_key);
                        // Counted once as a failed attempt so
                        // spawn failures never exceed attempts;
                        // AlreadyParked ticks count nothing.
                        share_spawn_retry.on_attempt();
                        share_spawn_retry.on_failure(
                            share_now_ms,
                            ShareSpawnFailureReason::ThreadFinished,
                        );
                    }
                    ShareFinishedDisposition::AlreadyParked => {}
                    ShareFinishedDisposition::RetireRetry
                    | ShareFinishedDisposition::RetireOnly => {
                        let retry =
                            disposition == ShareFinishedDisposition::RetireRetry;
                        // Route through retiring + reap so the
                        // join is counted (retiring_reaped_events,
                        // and the proof-stop subset when proof
                        // was already lost): reaping inline here
                        // left this stop outside every counter.
                        // Retiring the stored handle also ends
                        // any refusal park on it.
                        share_spawn_retry.refusal_parked_key = None;
                        captures.retire_share(
                            audio_share_needed && share_proof != Some(ShareProof::Proven),
                            share_now_ms,
                        );
                        share_proof_stop_events += captures.reap_retiring();
                        if retry {
                            share_spawn_retry.on_attempt();
                            share_spawn_retry.on_failure(
                                share_now_ms,
                                ShareSpawnFailureReason::ThreadFinished,
                            );
                        }
                    }
                }
            }
            if !audio_share_needed {
                captures.retire_share(false, share_now_ms);
                share_spawn_retry.reset();
            } else if share_proof == Some(ShareProof::Proven) {
                let attempt_key = format!(
                    "{}|{}",
                    config.audio_share_output_key(),
                    activity.playback_route.as_str()
                );
                // No replacement beside an unproven stop: the
                // old capture must actually end first, or two
                // captures of the designated output coexist and
                // the stop claim is false. Stopping is reported
                // (captureLive + stopping) until the reap. A
                // parked refusal handle is stored, so it blocks
                // spawning here until its key moves on.
                if captures.audio_share.is_none()
                    && !captures.share_capture_stopping()
                    && share_spawn_retry.due(&attempt_key, share_now_ms)
                {
                    share_spawn_retry.on_attempt();
                    // Both failure shapes retry on the same
                    // capped backoff as capture re-open
                    // (250 ms doubling to 5 s): the kind may
                    // resolve later (target app appears, PID
                    // table settles) and a thread-spawn failure
                    // is transient resource pressure. The old
                    // one-shot key left either failure dead
                    // until an unrelated flip; a started()==false
                    // handle was even stored as if established.
                    // Kind resolution reports once per reason
                    // episode (kind_failure): same-reason repeats
                    // aggregate instead of re-emitting the error
                    // and re-counting the identity refusal every
                    // backoff interval, forever.
                    match audio_share_capture_kind(&config) {
                        Ok(kind) => {
                            share_spawn_retry.kind_resolved();
                            let ring = Arc::new(Ring::new(CAPTURE_RING_CAPACITY_FRAMES));
                            let handle = spawn_capture(
                                kind,
                                ring.clone(),
                                events.clone(),
                                "audio-share".to_string(),
                            );
                            if handle.started() {
                                // Not success yet: identity refusal /
                                // open failure inside the thread must
                                // keep the spawn backoff growing.
                                // The backoff clears only on
                                // establishment sustained for the
                                // cap (note_established above).
                                captures.audio_share = Some((handle, ring));
                            } else {
                                share_spawn_retry.on_failure(share_now_ms, ShareSpawnFailureReason::ThreadNotStarted);
                            }
                        }
                        Err(failure) => {
                            share_spawn_retry.kind_failure(&failure, &events);
                            share_spawn_retry.on_failure(share_now_ms, ShareSpawnFailureReason::KindUnresolved);
                        }
                    }
                }
            } else {
                // Unproven (blocked / not yet evaluated / expired):
                // stop the capture itself, not just the send, and
                // never resend it attenuated. The stop is only
                // requested here; share_proof_stop_events counts
                // it in reap_retiring when the join returns, and
                // until then the snapshot reports the capture
                // live + stopping instead of claiming stopped.
                // Retiring the stored handle ends any refusal
                // park, so proof return may try the designation
                // once more.
                share_spawn_retry.refusal_parked_key = None;
                captures.retire_share(true, share_now_ms);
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
                        editor_load_attempts.insert(signature, &configured_signatures(&config));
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
                            let protected = configured_signatures(&config);
                            for (_, signature) in &job.remaining {
                                editor_load_attempts.insert(signature.clone(), &protected);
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
                    let protected = configured_signatures(&config);
                    for (_, signature) in &job.remaining {
                        editor_load_attempts.insert(signature.clone(), &protected);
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
                .any(|slot| slot.process_failure.needs_rebuild)
        {
            for slot in all_chain_slots_mut(&mut chain, &mut node_chains) {
                if slot.process_failure.needs_rebuild {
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
                    slot.process_failure.reset_fresh_instance();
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
        // Options just inserted above include unknown slot ids
        // (insert precedes validation); keep only configured
        // slots so the map is bounded by the profile, not by
        // every id ever seen. Only a tick carrying requests can
        // have grown it, so idle ticks allocate nothing here.
        if !requests.is_empty() {
            prune_editor_options(
                &mut editor_options,
                &configured_slots(&editor_config).map(|slot| slot.id.as_str()).collect(),
            );
        }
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
                if let Some(kind) = slot_config.builtin_kind {
                    let name = builtin_plugin_display_name(kind);
                    events(serde_json::json!({
                        "type": "error",
                        "slotId": slot_id,
                        "message": format!(
                            "「{name}」の編集は設定UI（スタジオタブ）で行ってください"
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
                                editor_load_attempts
                                    .insert(signature, &configured_signatures(&editor_config));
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
            // by rebuild_chain, no PCM. Compensation delay lines
            // drop too: kept, they would replay up to 2 s of
            // pre-idle audio at the next call start (see
            // retain_live_input_delays). Sleep cheaply.
            input_delays.clear();
            std::thread::sleep(std::time::Duration::from_millis(50));
            next_tick = std::time::Instant::now();
            continue;
        }

        // 5 ms tick (2026-12-15 latency pass; was 10 ms). The
        // deadline is absolute so processing time does not drift
        // the period; a late tick records its lateness for the
        // latency diagnostics and resyncs instead of bursting
        // catch-up blocks (which would replay stale audio).
        next_tick += std::time::Duration::from_millis(TICK_PERIOD_MS);
        let now = std::time::Instant::now();
        if next_tick > now {
            std::thread::sleep(next_tick - now);
        } else {
            // Resync semantics unchanged (no catch-up burst);
            // the lateness is additionally accumulated as lost
            // schedule time so the loss is measurable, not just
            // its per-second maximum.
            let late_ms = now.duration_since(next_tick).as_secs_f64() * 1000.0;
            tick_late_ms_max = tick_late_ms_max.max(late_ms);
            tick_late_stats.record(late_ms);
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
        // Same freshness rule for compensation delay lines: a
        // source not processed this tick (track OFF, capture
        // removed) must not keep a frozen buffer to replay
        // when it returns.
        if !input_delays.is_empty() {
            let live: Vec<&str> = if mixer_inputs_needed {
                captures
                    .mixer_inputs
                    .iter()
                    .map(|(source_id, _, _, _)| source_id.as_str())
                    .collect()
            } else {
                Vec::new()
            };
            retain_live_input_delays(&mut input_delays, &live);
        }
        // Same freshness rule for the additional chain's built-in
        // DSP: not captured this tick (OFF / unassigned / capture
        // released) means not processed, and frozen state must
        // not replay on return. A stalled capture still processes
        // zeroed blocks below, so its tails decay naturally and
        // it is deliberately not reset here.
        if let Some(additional_id) = config.additional_input_id.as_deref() {
            let captured = mixer_inputs_needed
                && captures
                    .mixer_inputs
                    .iter()
                    .any(|(source_id, _, _, _)| source_id == additional_id);
            if !captured {
                if let Some(node_chain) = node_chains.get_mut(additional_id) {
                    reset_chain_builtin_state(node_chain);
                }
            }
        }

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
                    "message": format!("出力デバイスのループバックはFluxer自身の再生音（相手の声）も拾います。送信先へ戻る自己キャプチャ循環のため、入力の実効ゲイン（プリアンプ＋{BUILTIN_PLUGIN_DISPLAY_NAMES_LABEL}＋フェーダー＋下流）を制限し、外部VST3の内部ゲインもチェーン出力で実測制限して実効上限-12dBを保証します。割当は保持されます。アプリ出力（プロセスループバック、自ツリー除外）への切替を推奨します。"),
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
            hop_fixed.observe(block);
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
        let fixed_capture_missing = voice_needed
            && !captures.mic.as_ref().is_some_and(|handle| {
                handle.started()
                    && mic_ring.activity() != capture::CaptureActivity::Terminal
            });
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
                // A capture that is not actually running (never
                // started, thread finished, or stalled) must
                // not sound residual ring samples: the
                // would-sound judgment treats it as not live,
                // so the graph input must be silence in fact,
                // not just in the verdict.
                if !handle
                    .as_ref()
                    .is_some_and(|handle| handle.established(ring))
                    || (additional_stalled
                        && config.additional_input_id.as_deref()
                            == Some(source_id.as_str()))
                {
                    input_part.fill(0.0);
                }
                if handle
                    .as_ref()
                    .is_some_and(|handle| handle.established(ring))
                {
                    any_capture = true;
                    if silence_source.as_deref() != Some(source_id.as_str())
                        && silence_warned.is_none()
                    {
                        silence_source = Some(source_id.clone());
                    }
                }
                if config.additional_input_id.as_deref() == Some(source_id.as_str()) {
                    hop_additional.observe(&input_part);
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
                        if !handle
                            .as_ref()
                            .is_some_and(|handle| handle.established(ring))
                        {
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
                // Silence detection above stays raw. The line
                // runs from the first block, at delay 0 (exact
                // passthrough) if need be, and never freezes
                // while the source is live: a frozen buffer
                // replayed audio from whenever compensation
                // last switched off -- possibly minutes old --
                // the moment it switched back on, and a line
                // first created when compensation switched on
                // had no current audio to delay, so it emitted
                // a delay's worth of silence and then stepped
                // to the creation moment. Always running is
                // also what gives the retarget crossfade real
                // taps on both sides (see dsp::DelayLine). The
                // line is still dropped the tick its source
                // stops being processed, so a returning source
                // starts fresh and silent.
                let delay = input_delays
                    .entry(source_id.clone())
                    .or_insert_with(|| DelayLine::new(MAX_COMPENSATION_FRAMES));
                delay.set_delay_frames(applied_compensation_frames);
                delay.process(&mut input_part);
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
        // Established = thread alive AND stream opened/
        // running. Separation proof (share_proof) and capture
        // establishment are separate states; direct-live,
        // suppression and display require BOTH.
        let share_capture_established = captures
            .audio_share
            .as_ref()
            .is_some_and(|(handle, ring)| handle.established(ring));
        let share_capture_activity = captures
            .audio_share
            .as_ref()
            .map(|(_, ring)| ring.activity().as_str())
            .unwrap_or("none");
        // Reported capture liveness includes a retiring capture
        // whose stop is not yet proven; direct-live above stays
        // bound to the current established capture only.
        let share_capture_live = captures.share_capture_live();
        let share_capture_stopping = captures.share_capture_stopping();
        // One AND gate for send + suppression + display (see
        // share_send_gate): a contradictory tuple is rejected
        // by name and can neither send, suppress the additional
        // input, nor read direct-live.
        let share_gate = share_send_gate(
            audio_share_needed,
            share_proof == Some(ShareProof::Proven),
            share_capture_established,
        );
        let share_direct_live = share_gate.live();
        share_direct_block.fill(0.0);
        if share_direct_live {
            if let Some((_, ring)) = &captures.audio_share {
                ring.pull(&mut share_direct_block);
                let (pre_peak, over) = dsp::apply_share_final_ceiling(&mut share_direct_block);
                if over > 0 {
                    share_ceiling_blocks += 1;
                    share_ceiling_over_samples += over;
                }
                share_ceiling_pre_peak_max = share_ceiling_pre_peak_max.max(pre_peak);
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
        // identity; audio share suppresses only its designated
        // output. Other inputs keep capturing and sounding --
        // unless separation from the direct track cannot be
        // proven (cross-category / incomplete / absent
        // identity): then an additional input that would
        // effectively sound into Master is excluded BEFORE
        // graph evaluation (named overlap exclusion, counters
        // below), never merely displayed as unproven while it
        // keeps doubling. The would-sound judgment is the
        // graph plan's own (solo, Bus downstream, summed gain)
        // plus live capture / chain fault-loading state, so
        // exclusion and evaluation cannot disagree. When
        // separation is proven (or the path stops sounding)
        // the exclusion lifts automatically next tick.
        let mut suppress_source_ids =
            config.screen_share_suppressed_source_ids(&activity);
        if share_direct_live {
            for id in config.audio_share_suppressed_source_ids() {
                if !suppress_source_ids.contains(&id) {
                    suppress_source_ids.push(id);
                }
            }
        }
        let screen_identity_absent =
            activity.screen_share_audio_direct && activity.screen_share_output.is_none();
        let direct_overlap_unproven = (activity.screen_share_audio_direct
            && activity
                .screen_share_output
                .as_ref()
                .map_or(true, |identity| {
                    config.direct_overlap_unproven(identity)
                }))
            || (share_direct_live
                && config
                    .settings
                    .audio_share_output
                    .as_ref()
                    .is_some_and(|identity| config.direct_overlap_unproven(identity)));
        let chain_silent = |node_id: Option<&str>| {
            node_id
                .and_then(|id| node_chains.get(id))
                .is_some_and(|chain| {
                    chain
                        .iter()
                        .any(|slot| (slot.fault || slot.loading) && !slot.configured_bypassed)
                })
        };
        let additional_capture_live = captures
            .mixer_inputs
            .iter()
            .find(|(source_id, _, _, _)| {
                config.additional_input_id.as_deref() == Some(source_id.as_str())
            })
            .is_some_and(|(_, handle, ring, _)| {
                handle
                    .as_ref()
                    .is_some_and(|handle| handle.established(ring))
            })
            && !additional_stalled;
        let additional_would_sound = match config.additional_input_id.as_deref() {
            Some(additional_id) => mixer_graph.source_would_sound_into_master(
                &config,
                &graph_inputs,
                additional_id,
                graph::SourceSoundState {
                    capture_live: additional_capture_live,
                    chain_silent: chain_silent(Some(additional_id)),
                    bus_chain_silent: chain_silent(config.bus_id.as_deref()),
                },
            ),
            None => false,
        };
        let overlap_excluded_now = direct_overlap_unproven
            && additional_would_sound
            && config
                .additional_input_id
                .as_ref()
                .is_some_and(|id| !suppress_source_ids.contains(id));
        if overlap_excluded_now {
            if let Some(id) = &config.additional_input_id {
                suppress_source_ids.push(id.clone());
            }
        }
        if overlap_excluded_now && !overlap_excluded {
            overlap_excluded_started_events += 1;
        } else if !overlap_excluded_now && overlap_excluded {
            overlap_excluded_released_events += 1;
        }
        overlap_excluded = overlap_excluded_now;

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
        // The change key covers every reported field that can
        // move without the verdict flipping (routes, proof
        // reason/generation, identity completeness): the old key
        // froze peak/routes at the transition tick's 5 ms
        // snapshot. Peak itself rides the 1 Hz diagnostics
        // snapshot (window + episode), which now carries the
        // full suppression state so a lost state event heals
        // within a second instead of sticking forever.
        suppressed_peak_max = suppressed_peak_max.max(graph_out.suppressed_peak);
        fixed_send_recent_peak = fixed_send_recent_peak.max(graph_out.fixed_send_peak);
        fixed_send_peak = fixed_send_peak.max(graph_out.fixed_send_peak);
        additional_send_recent_peak = additional_send_recent_peak.max(graph_out.additional_send_peak);
        additional_send_peak = additional_send_peak.max(graph_out.additional_send_peak);
        // Two wanted definitions, kept mutually explicit in
        // every report: `audio_share_wanted` here is the
        // engine INTENT (enabled + designated + a live send,
        // screen-direct priority NOT excluded, so a share
        // suppressed by screen direct still reads wanted);
        // `audio_share_needed` (config::audio_share_capture_needed)
        // is the engine CAPTURE NEED = intent && !screen-direct,
        // which is also main's wanted definition
        // (StudioEngine computeShareMainWanted). Reports carry
        // both as audioShareEngineWantedIntent /
        // audioShareEngineCaptureNeeded beside the legacy
        // audioShareWanted (= intent in engine reports;
        // main overwrites it with its own wanted on transport).
        let audio_share_wanted = config.settings.audio_share_enabled
            && config.settings.audio_share_output.is_some()
            && (activity.in_call || activity.live_sharing || activity.discord_sending);
        let share_open_failures = capture::share_wasapi_open_failure_stats();
        let identity_refusals = capture::identity_refusal_stats();
        let audio_share_suppressed =
            audio_share_wanted && activity.screen_share_audio_direct && !share_direct_live;
        let (proof_shareable, proof_code, proof_reason) = match share_proof {
            Some(ShareProof::Proven) => (true, "proven", ""),
            Some(ShareProof::Blocked { code, reason }) => (false, code, reason),
            None => (false, "not-evaluated", ""),
        };
        let direct_identity_incomplete = direct_overlap_unproven;
        // Generation identity only: which direct track sounds,
        // which inputs are excluded, and whether overlap is
        // unprovable. Proof verdict/generation, route count,
        // wanted and would-sound churn must not reset the
        // episode peak or bump the generation (a separation
        // proof flip used to erase signal proof mid-episode);
        // they belong to the emission key below.
        let suppression_base_key = format!(
            "{}|{}|{}|{}|{}|{}",
            activity.screen_share_audio_direct,
            share_direct_live,
            audio_share_suppressed,
            suppress_source_ids.join(","),
            direct_identity_incomplete,
            overlap_excluded
        );
        if last_suppression_base_key.as_deref() != Some(suppression_base_key.as_str()) {
            // New suppression generation: episode peak evidence
            // from the previous identity/route set must not
            // prove the new one.
            last_suppression_base_key = Some(suppression_base_key.clone());
            suppression_generation = suppression_generation.wrapping_add(1);
            suppressed_episode_peak_max = graph_out.suppressed_peak;
            suppressed_peak_max = graph_out.suppressed_peak;
        } else {
            suppressed_episode_peak_max =
                suppressed_episode_peak_max.max(graph_out.suppressed_peak);
        }
        let (suppression_verdict, suppression_reason) = suppression_verdict(
            activity.screen_share_audio_direct,
            share_direct_live,
            audio_share_suppressed,
            suppress_source_ids.is_empty(),
            graph_out.suppressed_routes,
            suppressed_episode_peak_max,
            screen_identity_absent,
            direct_identity_incomplete,
            additional_would_sound,
            overlap_excluded,
        );
        // Discarded/stale counters are material for the report
        // (not for the suppression episode above): a superseded
        // verdict discarded by the watcher, after its generation
        // was already reported, must reach main/UI at once, not
        // only on the 1 Hz diagnostics snapshot. Evaluations/age
        // churn stays on diagnostics.
        let suppression_key = format!(
            "{suppression_base_key}|{suppression_verdict}|{audio_share_wanted}|{}|{proof_code}|{proof_reason}|{share_proof_generation}|{share_proof_episode}|{additional_would_sound}|{share_proof_discarded_events}|{share_proof_stale_events}|{share_capture_live}|{share_capture_stopping}|{share_proof_stop_events}|{}|{}|{share_proof_blocked_events}|{share_proof_resumed_events}|{overlap_excluded}|{overlap_excluded_started_events}|{overlap_excluded_released_events}",
            graph_out.suppressed_routes,
            share_spawn_retry.attempts,
            share_spawn_retry.failed_attempts,
        );
        // Established/activity/proof/identity-refusal moves
        // re-emit too: opening->terminal (both not live, both
        // not established) otherwise left the displayed state
        // frozen at the spawn tick until the 1 Hz snapshot.
        let suppression_key = format!(
            "{suppression_key}|{audio_share_needed}|{}|{}|{proof_shareable}|{share_capture_established}|{share_capture_activity}|{}|{}|{}",
            share_open_failures.failures,
            share_open_failures.last_stage,
            identity_refusals.total,
            identity_refusals.last_kind,
            share_gate.code()
        );
        if last_suppression_key.as_deref() != Some(suppression_key.as_str()) {
            last_suppression_key = Some(suppression_key);
            let (started, released, unproven) =
                suppression_counter_transition(prev_suppression_verdict, suppression_verdict);
            suppression_started_events += started;
            suppression_released_events += released;
            suppression_unproven_events += unproven;
            prev_suppression_verdict = suppression_verdict;
            suppression_report_seq = suppression_report_seq.wrapping_add(1);
            let mut suppression_state = serde_json::json!({
                "type": "suppression-state",
                "screenShareDirect": activity.screen_share_audio_direct,
                "audioShareWanted": audio_share_wanted,
                "audioShareDirectLive": share_direct_live,
                "audioShareSuppressed": audio_share_suppressed,
                "suppressedSourceIds": suppress_source_ids.clone(),
                "suppressedPeakDb": if suppressed_peak_max > 0.0 {
                    20.0 * suppressed_peak_max.log10()
                } else {
                    -120.0
                },
                "suppressedEpisodePeakDb": if suppressed_episode_peak_max > 0.0 {
                    20.0 * suppressed_episode_peak_max.log10()
                } else {
                    -120.0
                },
                "suppressedRoutes": graph_out.suppressed_routes,
                "suppressionVerdict": suppression_verdict,
                "suppressionReason": suppression_reason,
                "suppressionGeneration": suppression_generation,
                "suppressionReportSeq": suppression_report_seq,
                "suppressionStartedEvents": suppression_started_events,
                "suppressionReleasedEvents": suppression_released_events,
                "suppressionUnprovenEvents": suppression_unproven_events,
                "overlapExcluded": overlap_excluded,
                "overlapExcludedStartedEvents": overlap_excluded_started_events,
                "overlapExcludedReleasedEvents": overlap_excluded_released_events,
                // Separation-proof owner verdict + counters:
                // wanted-but-blocked is a named stopped state
                // with its reason, never a silent share.
                "audioShareProofShareable": proof_shareable,
                "audioShareProofCode": proof_code,
                "audioShareProofReason": proof_reason,
                "audioShareProofEvaluations": share_proof_evaluations,
                "audioShareProofBlockedEvents": share_proof_blocked_events,
                "audioShareProofResumedEvents": share_proof_resumed_events,
                "audioShareProofAgeMs": share_proof_age_ms,
                "audioShareProofStaleEvents": share_proof_stale_events,
                "audioShareProofGeneration": share_proof_generation,
                "audioShareProofDiscardedEvents": share_proof_discarded_events,
                "audioShareSpawnAttempts": share_spawn_retry.attempts,
                "audioShareSpawnFailures": share_spawn_retry.failed_attempts,
                "audioShareSpawnKindUnresolved": share_spawn_retry.kind_unresolved,
                "audioShareSpawnThreadNotStarted": share_spawn_retry.thread_not_started,
                "audioShareSpawnThreadFinished": share_spawn_retry.thread_finished,
                "audioShareSpawnLastFailureReason": share_spawn_retry.last_failure_reason,
                "audioShareEngineWantedIntent": audio_share_wanted,
                "audioShareEngineCaptureNeeded": audio_share_needed,
                // WASAPI open layer (below spawn): stage counts
                // sum to the total; last stage/code are
                // label-shaped, never free-text error.
                "audioShareWasapiOpenFailures": share_open_failures.failures,
                "audioShareWasapiOpenTargetIdentity": share_open_failures.by_stage[0],
                "audioShareWasapiOpenDeviceResolve": share_open_failures.by_stage[1],
                "audioShareWasapiOpenClientActivate": share_open_failures.by_stage[2],
                "audioShareWasapiOpenMixFormat": share_open_failures.by_stage[3],
                "audioShareWasapiOpenStreamInitialize": share_open_failures.by_stage[4],
                "audioShareWasapiOpenCaptureService": share_open_failures.by_stage[5],
                "audioShareWasapiOpenStreamStart": share_open_failures.by_stage[6],
                "audioShareWasapiOpenLastStage": share_open_failures.last_stage,
                "audioShareWasapiOpenLastErrorCode": share_open_failures.last_error_code
                    .map(|code| format!("0x{:08x}", code as u32))
                    .unwrap_or_default(),
                "audioShareCaptureLive": share_capture_live,
                "audioShareSeparationProven": proof_shareable,
                "audioShareCaptureEstablished": share_capture_established,
                // The AND gate verdict over the two legs above:
                // contradictory tuples carry their named
                // rejection here and direct-live stays false.
                "audioShareSendGate": share_gate.code(),
                "audioShareSendGateLive": share_gate.live(),
                "audioShareCaptureActivity": share_capture_activity,
                "identityRefusals": identity_refusals.total,
                "identityRefusalNotSelected": identity_refusals.by_kind[0],
                "identityRefusalExited": identity_refusals.by_kind[1],
                "identityRefusalPidReused": identity_refusals.by_kind[2],
                "identityRefusalOwnTree": identity_refusals.by_kind[3],
                "identityRefusalUnverified": identity_refusals.by_kind[4],
                "identityRefusalNameMismatch": identity_refusals.by_kind[5],
                "identityRefusalNameMissing": identity_refusals.by_kind[6],
                "identityRefusalOther": identity_refusals.by_kind[7],
                "identityRefusalLastKind": identity_refusals.last_kind,
                "identityRefusalLastErrorCode": identity_refusals.last_error_code
                    .map(|code| format!("0x{:08x}", code as u32))
                    .unwrap_or_default(),
                "audioShareCaptureStopping": share_capture_stopping,
                "audioShareProofStopEvents": share_proof_stop_events,
                "audioShareProofEpisode": share_proof_episode,
                "audioShareCeilingBlocks": share_ceiling_blocks,
                "audioShareCeilingOverSamples": share_ceiling_over_samples,
                "audioShareCeilingPrePeakMax": share_ceiling_pre_peak_max,
                "suppressionReportEmittedAtMs": epoch_ms_now(),
                "suppressionReportEmittedMonoMs": monotonic_ms_now(),
            });
            if let Some(object) = suppression_state.as_object_mut() {
                insert_identity_send_diag(object, &config, fixed_send_recent_peak, fixed_send_recent_window_start.elapsed().as_millis() as u64, fixed_send_peak, additional_send_recent_peak, additional_send_peak);
            }
            events(suppression_state);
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
        if let Some(bus_id) = config.bus_id.as_deref() {
            if let Some(buffer) = graph_out.node_outputs.get(bus_id) {
                hop_bus1.observe(buffer);
            }
        }
        hop_master_bus.observe(&graph_out.master);
        let mut master_out = graph_out.master.clone();
        // Master is meter-only: no master chain, gain, mute,
        // pan or output preamp exists to apply here. The summed
        // union is Master OUT exactly as mixed; global mute/PTT
        // gate it once below. No pre-gate clamp: the final
        // ceiling after the gate must see the true summed peak
        // (a +6 dB centre-mono sum is 2.0, not a pre-clipped 1.0).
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
        // A-8 final ceiling post-gate: -1 dBFS sample peak
        // (not true-peak), soft knee, applied once to the
        // gated Master OUT every listener hears/sends.
        let master_pre_ceiling_peak = apply_master_final_ceiling(&mut master_out);
        let master_tap = master_out;
        if activity.meters_visible {
            let mono_peak = master_tap
                .chunks_exact(2)
                .map(|frame| ((frame[0] + frame[1]) * 0.5).abs())
                .fold(0.0f32, f32::max);
            // Clip = the final ceiling engaged (pre-ceiling peak
            // over -1 dBFS); levels read the post-ceiling signal
            // actually sent, so the meter never shows a level
            // the encoder did not receive.
            voice_clip = master_pre_ceiling_peak > master_final_ceiling();
            voice_level_db = if mono_peak > 0.0 { 20.0 * mono_peak.log10() } else { -120.0 };
            live_clip = voice_clip;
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
            hop_engine_bus1.observe(&master_tap);
            encode_pcm_frame(1, 2, master_seq.fetch_add(1, Ordering::SeqCst) as u32, share_proof_episode as u32, &master_tap, &mut frame_bytes);
            if (activity.in_call || activity.live_sharing) && share_direct_live {
                encode_pcm_frame(2, 2, share_direct_seq.fetch_add(1, Ordering::SeqCst) as u32, share_proof_episode as u32, &share_direct_block, &mut frame_bytes);
            }
        }
        if activity.discord_sending {
            // Discord voice receives Master OUT (other audio) plus
            // the designated-output audio-share signal, which
            // bypasses routing/master/PTT; the same output is
            // excluded from Master OUT above, so it is never
            // doubled. Screen-share direct
            // audio is a Fluxer publication and is not added here.
            // Master-only fallback (.94): the share mix rides
            // bus 252 only while main has ACCEPTED this proof
            // episode. A main-side proof lockout previously
            // dropped the whole 252 mix, Master included;
            // now only the share component stops and Master
            // continues on bus 253 (never proof-gated).
            let main_proof_accepted =
                activity.main_share_proof_episode == Some(share_proof_episode);
            if share_direct_live && main_proof_accepted {
                let mut discord_mix = master_tap.clone();
                // The Discord sum re-adds direct share after the
                // Master ceiling, so the same final ceiling
                // bounds the actual Discord send sample peak.
                // No sanitize() on the sum: its +-1.5 clamp
                // hard-flattened hot sums before the soft knee
                // (see dsp::sum_and_apply_master_final_ceiling).
                dsp::sum_and_apply_master_final_ceiling(&mut discord_mix, &share_direct_block);
                // Bus 252 (not 253) marks "contains direct share":
                // main can drop in-flight frames whole when proof
                // flips blocked before this frame is forwarded.
                encode_pcm_frame(discord_pcm_bus(true), 2, discord_seq.fetch_add(1, Ordering::SeqCst) as u32, share_proof_episode as u32, &discord_mix, &mut frame_bytes);
            } else {
                if share_direct_live {
                    discord_master_only_fallback_frames += 1;
                }
                encode_pcm_frame(discord_pcm_bus(false), 2, discord_seq.fetch_add(1, Ordering::SeqCst) as u32, share_proof_episode as u32, &master_tap, &mut frame_bytes);
            }
        }
        if !frame_bytes.is_empty() {
            match pcm_writer_tx.try_send(std::mem::take(&mut frame_bytes)) {
                Ok(()) => {}
                Err(std::sync::mpsc::TrySendError::Full(bytes)) => {
                    pcm_writer_dropped_blocks += 1;
                    pcm_writer_dropped_bytes += bytes.len() as u64;
                }
                Err(std::sync::mpsc::TrySendError::Disconnected(_)) => {
                    break; // Electron gone.
                }
            }
        }
        engine_process_ms_max = engine_process_ms_max
            .max(tick_process_start.elapsed().as_secs_f64() * 1000.0);
        if now_ms >= next_latency_diag_ms {
            next_latency_diag_ms = now_ms + latency_diag_interval_ms(audio_share_wanted);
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
            suppression_report_seq = suppression_report_seq.wrapping_add(1);
            // Canonical hop names (.94 表記統一): busStrip =
            // Bus strip output, masterOut = Master OUT send.
            // bus1/engineBus1 aliases stay for old readers;
            // they are the same values, never separate hops.
            let hop_peaks_json = serde_json::json!({
                "fixedCapture": hop_fixed.json(),
                "additionalCapture": hop_additional.json(),
                "busStrip": hop_bus1.json(),
                "bus1": hop_bus1.json(),
                "masterBus": hop_master_bus.json(),
                "masterOut": hop_engine_bus1.json(),
                "engineBus1": hop_engine_bus1.json(),
            });
            let mut latency_diag = serde_json::json!({
                "type": "latency-diagnostics",
                "tickLateMs": snapshot.0,
                // Cumulative since engine start (delta over a
                // soak = lost audio schedule time; see
                // TickLateStats). tickLateMs above stays the
                // per-second maximum.
                "tickLateCount": tick_late_stats.count,
                "tickLateTotalMs": tick_late_stats.total_ms,
                "tickLateLostTicks": tick_late_stats.lost_ticks(),
                // Bounded editor load-attempt latch (see
                // EditorLoadAttempts): current size and the
                // named eviction counter, cumulative.
                "editorLoadAttempts": editor_load_attempts.len(),
                "editorLoadAttemptEvictions": editor_load_attempts.evictions,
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
                "retiringCaptureCount": captures.retiring_count(),
                "retiringCaptureReapedEvents": captures.retiring_reaped_events,
                "shareCaptureStopPendingMs": captures.share_stop_pending_ms(now_ms),
                "retiringCapturePendingMs": captures
                    .oldest_retiring_pending(now_ms)
                    .map(|(age_ms, _)| age_ms),
                "retiringCaptureSource": captures
                    .oldest_retiring_pending(now_ms)
                    .map(|(_, source)| source),
                "retiringNoSendSources": captures.retiring_no_send_sources(),
                "retiringEpisodeEvents": retiring_episode_events,
                "retiringExpiryEvents": retiring_expiry_events,
                "retiringRecoveryEvents": retiring_recovery_events,
                "retiringDiscardedEvents": discarded_capture_events(),
                "suppressedPeakDb": if suppressed_peak_max > 0.0 {
                    20.0 * suppressed_peak_max.log10()
                } else {
                    -120.0
                },
                "suppressedEpisodePeakDb": if suppressed_episode_peak_max > 0.0 {
                    20.0 * suppressed_episode_peak_max.log10()
                } else {
                    -120.0
                },
                "suppressedRoutes": graph_out.suppressed_routes,
                // Full suppression snapshot at 1 Hz (ids, wanted,
                // verdict, generation, counters, proof reason):
                // main replaces its state from this, so a lost or
                // dropped suppression-state event heals here and
                // a released suppression cannot stick.
                "screenShareDirect": activity.screen_share_audio_direct,
                "audioShareWanted": audio_share_wanted,
                "audioShareDirectLive": share_direct_live,
                "audioShareSuppressed": audio_share_suppressed,
                "suppressedSourceIds": suppress_source_ids,
                "suppressionVerdict": suppression_verdict,
                "suppressionReason": suppression_reason,
                "suppressionGeneration": suppression_generation,
                "suppressionReportSeq": suppression_report_seq,
                "suppressionStartedEvents": suppression_started_events,
                "suppressionReleasedEvents": suppression_released_events,
                "suppressionUnprovenEvents": suppression_unproven_events,
                "overlapExcluded": overlap_excluded,
                "overlapExcludedStartedEvents": overlap_excluded_started_events,
                "overlapExcludedReleasedEvents": overlap_excluded_released_events,
                // Separation-proof counters at 1 Hz: the
                // suppression-state event only fires on verdict
                // change, so without this the evaluations
                // counter (250 ms continuous re-evaluation)
                // never reaches main /
                // renderer diagnostics and looks frozen.
                "audioShareProofShareable": proof_shareable,
                "audioShareProofCode": proof_code,
                "audioShareProofReason": proof_reason,
                "audioShareProofEvaluations": share_proof_evaluations,
                "audioShareProofBlockedEvents": share_proof_blocked_events,
                "audioShareProofResumedEvents": share_proof_resumed_events,
                "audioShareProofAgeMs": share_proof_age_ms,
                "audioShareProofStaleEvents": share_proof_stale_events,
                "audioShareProofGeneration": share_proof_generation,
                "audioShareProofDiscardedEvents": share_proof_discarded_events,
                "audioShareSpawnAttempts": share_spawn_retry.attempts,
                "audioShareSpawnFailures": share_spawn_retry.failed_attempts,
                "audioShareSpawnKindUnresolved": share_spawn_retry.kind_unresolved,
                "audioShareSpawnThreadNotStarted": share_spawn_retry.thread_not_started,
                "audioShareSpawnThreadFinished": share_spawn_retry.thread_finished,
                "audioShareSpawnLastFailureReason": share_spawn_retry.last_failure_reason,
                "audioShareEngineWantedIntent": audio_share_wanted,
                "audioShareEngineCaptureNeeded": audio_share_needed,
                // WASAPI open layer (below spawn): stage counts
                // sum to the total; last stage/code are
                // label-shaped, never free-text error.
                "audioShareWasapiOpenFailures": share_open_failures.failures,
                "audioShareWasapiOpenTargetIdentity": share_open_failures.by_stage[0],
                "audioShareWasapiOpenDeviceResolve": share_open_failures.by_stage[1],
                "audioShareWasapiOpenClientActivate": share_open_failures.by_stage[2],
                "audioShareWasapiOpenMixFormat": share_open_failures.by_stage[3],
                "audioShareWasapiOpenStreamInitialize": share_open_failures.by_stage[4],
                "audioShareWasapiOpenCaptureService": share_open_failures.by_stage[5],
                "audioShareWasapiOpenStreamStart": share_open_failures.by_stage[6],
                "audioShareWasapiOpenLastStage": share_open_failures.last_stage,
                "audioShareWasapiOpenLastErrorCode": share_open_failures.last_error_code
                    .map(|code| format!("0x{:08x}", code as u32))
                    .unwrap_or_default(),
                "audioShareCaptureLive": share_capture_live,
                "audioShareCaptureStopping": share_capture_stopping,
                "audioShareProofStopEvents": share_proof_stop_events,
                "audioShareProofEpisode": share_proof_episode,
                "audioShareCeilingBlocks": share_ceiling_blocks,
                "audioShareCeilingOverSamples": share_ceiling_over_samples,
                "audioShareCeilingPrePeakMax": share_ceiling_pre_peak_max,
                "suppressionReportEmittedAtMs": epoch_ms_now(),
                "suppressionReportEmittedMonoMs": monotonic_ms_now(),
            });
            if let Some(object) = latency_diag.as_object_mut() {
                object.insert("discordMasterOnlyFallbackFrames".into(), discord_master_only_fallback_frames.into());
                object.insert("pcmWriterDroppedBlocks".into(), pcm_writer_dropped_blocks.into());
                object.insert("eventWriterDropped".into(), event_dropped.load(Ordering::SeqCst).into());
                object.insert("pcmWriterDroppedBytes".into(), pcm_writer_dropped_bytes.into());
                object.insert("hopPeaks".into(), hop_peaks_json);
                object.insert("audioShareSeparationProven".into(), proof_shareable.into());
                object.insert("audioShareCaptureEstablished".into(), share_capture_established.into());
                object.insert("audioShareSendGate".into(), share_gate.code().into());
                object.insert("audioShareSendGateLive".into(), share_gate.live().into());
                object.insert("audioShareCaptureActivity".into(), share_capture_activity.into());
                object.insert("identityRefusals".into(), identity_refusals.total.into());
                object.insert("identityRefusalNotSelected".into(), identity_refusals.by_kind[0].into());
                object.insert("identityRefusalExited".into(), identity_refusals.by_kind[1].into());
                object.insert("identityRefusalPidReused".into(), identity_refusals.by_kind[2].into());
                object.insert("identityRefusalOwnTree".into(), identity_refusals.by_kind[3].into());
                object.insert("identityRefusalUnverified".into(), identity_refusals.by_kind[4].into());
                object.insert("identityRefusalNameMismatch".into(), identity_refusals.by_kind[5].into());
                object.insert("identityRefusalNameMissing".into(), identity_refusals.by_kind[6].into());
                object.insert("identityRefusalOther".into(), identity_refusals.by_kind[7].into());
                object.insert("identityRefusalLastKind".into(), identity_refusals.last_kind.into());
                object.insert("identityRefusalLastErrorCode".into(), identity_refusals.last_error_code.map(|code| format!("0x{:08x}", code as u32)).unwrap_or_default().into());
                insert_identity_send_diag(object, &config, fixed_send_recent_peak, fixed_send_recent_window_start.elapsed().as_millis() as u64, fixed_send_peak, additional_send_recent_peak, additional_send_peak);
                // Zombie re-resolution failure reports: emitted
                // once per reason episode, same-reason repeats
                // aggregated as suppressed (never an unbounded
                // error stream on the backoff cadence). Inserted
                // here, not in the json! above: two more fields
                // there exceed the macro recursion limit.
                object.insert("zombieReresolveEmittedEvents".into(), captures.zombie_reresolve_emitted_events.into());
                object.insert("zombieReresolveSuppressedEvents".into(), captures.zombie_reresolve_suppressed_events.into());
                // Same discipline on the direct-share spawn:
                // kind-resolution reports emitted once per
                // reason episode, repeats aggregated; a parked
                // identity refusal is named, not respawned.
                object.insert("audioShareKindEmittedEvents".into(), share_spawn_retry.kind_emitted_events.into());
                object.insert("audioShareKindSuppressedEvents".into(), share_spawn_retry.kind_suppressed_events.into());
                object.insert("audioShareRefusalParked".into(), share_spawn_retry.refusal_parked_key.is_some().into());
            }
            events(latency_diag);
            suppressed_peak_max = 0.0;
            fixed_send_recent_peak = 0.0;
            additional_send_recent_peak = 0.0;
            fixed_send_recent_window_start = std::time::Instant::now();
            hop_fixed.reset_recent();
            hop_additional.reset_recent();
            hop_bus1.reset_recent();
            hop_master_bus.reset_recent();
            hop_engine_bus1.reset_recent();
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
    captures.stop_all(false, started.elapsed().as_millis() as u64);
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
    let inputs: Vec<&config::CaptureInputConfig> = inputs.into_iter().collect();
    if !inputs
        .iter()
        .any(|input| input.capture_category() == "process")
    {
        return Vec::new();
    }
    #[cfg(windows)]
    {
        let mut processes = crate::capture_windows::list_processes();
        // Toolhelp rows carry no creation time. Fill the
        // selected target rows (only those, never the whole
        // table) with a target-only identity probe taken at
        // validation time, so resolve_capture_kind can
        // propagate the expected creation time into the
        // capture kind and the capture thread's snapshot can
        // refuse even a same-named pid reuser that appeared
        // after validation. The probe only fills the row
        // when the live image still matches the saved name;
        // otherwise the row stays creation-less and the
        // snapshot's name check refuses the replacement.
        for input in &inputs {
            if input.capture_category() != "process" {
                continue;
            }
            let (Some(target), Some(expected)) = (
                input.target_process_id,
                input.target_process_name.as_deref(),
            ) else {
                continue;
            };
            if let Some(creation) =
                crate::capture_windows::probe_target_creation_time(target, expected)
            {
                if let Some(row) = processes.iter_mut().find(|proc| proc.pid == target) {
                    row.creation_time = Some(creation);
                }
            }
        }
        processes
    }
    #[cfg(target_os = "linux")]
    {
        // /proc table: an empty table here refused every Linux
        // app-output capture as "app not found" (H-1). Rows
        // already carry the /proc start time from the same
        // stat read as comm.
        let _ = &inputs;
        crate::capture::list_processes()
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = &inputs;
        Vec::new()
    }
}

/// Resolve the capture kind for one selection (mixer input
/// or designated audio-share output) as data: Err = cannot
/// capture, with the named reason, and nothing is faked.
/// Resolution emits nothing and counts nothing; reporting
/// belongs to the caller (capture_kind_for reports every
/// failure on the normal rebuild path; the zombie
/// re-resolution and the direct-share spawn report once per
/// reason episode). The IF
/// loopback channel pair is the selection's own
/// channelPairStart.
fn resolve_capture_kind(
    input: &config::CaptureInputConfig,
    config: &EngineConfig,
    processes: &[config::ProcessInfo],
) -> Result<CaptureKind, CaptureKindFailure> {
    // Group wins over kind notation: a capture-endpoint
    // loopback (Stereo Mix / IF pair, legacy wasapi-loopback
    // kind) opens as a capture endpoint with its channel pair,
    // never as render loopback.
    match input.capture_category() {
        "capture" => {
            if input.input_kind == "virtual-device" {
                return Err(CaptureKindFailure::unresolved(
                    None,
                    "virtual audio devices are unsupported; use IF loopback pair or process loopback"
                        .to_string(),
                ));
            }
            Ok(CaptureKind::Endpoint {
                device_id: input.device_id.clone(),
                channel_pair_start: input.channel_pair_start(),
            })
        }
        // Output device taken as input via render loopback.
        "render" => Ok(CaptureKind::RenderLoopback {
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
                match validate_process_loopback_target_coded(
                    target,
                    input.target_process_name.as_deref(),
                    config.own_process_id,
                    processes,
                ) {
                    // Propagate the validated identity material
                    // into the capture kind: the capture
                    // thread's snapshot re-checks the live
                    // process against the saved name (and the
                    // validated row's creation/start time when
                    // the table carried it), so a target that
                    // exits and whose pid is reused between
                    // this validation and the snapshot is
                    // refused terminally instead of being
                    // adopted as the legitimate identity.
                    // Both process-loopback selections (mixer
                    // additional input and designated
                    // audio-share output) resolve through here.
                    Ok(()) => Ok(CaptureKind::ProcessLoopback {
                        target_process_id: target,
                        expected_process_name: input.target_process_name.clone(),
                        expected_creation_time: processes
                            .iter()
                            .find(|proc| proc.pid == target)
                            .and_then(|proc| proc.creation_time),
                    }),
                    Err((code, message)) => {
                        Err(CaptureKindFailure::unresolved(Some(code), message))
                    }
                }
            }
            None => {
                // Never pretend: no target app selected means no capture.
                Err(CaptureKindFailure::unresolved(
                    None,
                    "アプリ出力が選択されていません。アプリ出力を指定してください。"
                        .to_string(),
                ))
            }
        },
        other => Err(CaptureKindFailure::unresolved(
            None,
            format!("input kind '{other}' cannot be captured (own playback cannot be excluded); select an app output or an IF loopback input pair"),
        )),
    }
}

/// Capture kind for one selection on the normal rebuild
/// path: every resolution failure is reported at once --
/// error event, plus the identity-refusal count for a coded
/// refusal. The episode gate thins only the backoff-cadence
/// re-resolution repeats (zombie respawn, share spawn),
/// never this path.
fn capture_kind_for(
    input: &config::CaptureInputConfig,
    config: &EngineConfig,
    events: &EventSink,
    processes: &[config::ProcessInfo],
    source: &str,
) -> Option<CaptureKind> {
    match resolve_capture_kind(input, config, processes) {
        Ok(kind) => Some(kind),
        Err(failure) => {
            if let Some(stage) = failure.stage {
                if stage == "target-identity-unverified" {
                    capture::record_identity_probe("own-pid-missing");
                }
                capture::record_identity_refusal(stage, None);
                events(serde_json::json!({
                    "type": "error",
                    "source": source,
                    "stage": stage,
                    "message": failure.message,
                }));
            } else {
                events(serde_json::json!({
                    "type": "error",
                    "source": source,
                    "message": failure.message,
                }));
            }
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

/// Audio-share separation proof: the single owner verdict for
/// whether the designated output may be captured direct.
/// Process loopback (own tree excluded) and IF/TotalMix
/// loopback input pairs carry no own playback and are proven
/// by construction. A Stereo Mix style capture endpoint is
/// not: it mirrors a render device's whole mix, own playback
/// included, and which render device it mirrors cannot be
/// proven from the designation, so it blocks by name on every
/// playback route. An output device (render
/// loopback) is proven only when BOTH facts hold at decision
/// time: playback follows the default route (own playback
/// lands on the OS default render endpoint) AND the
/// designated endpoint id differs from that current default.
/// Explicit playback, an unreported route, a missing id, or
/// an unprovable default all block with the named reason;
/// own playback is never resent attenuated. Unknown system
/// audio is always blocked. The audio loop re-evaluates this
/// while the share is needed (playback-route change, OS
/// default-output switch, restart with a saved enabled share
/// and Discord-only sending included), stops the capture on
/// proof loss, and restarts it when proof returns.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ShareProof {
    Proven,
    Blocked { code: &'static str, reason: &'static str },
}

/// Continuous-proof cadence and deadline. The watcher
/// re-evaluates every 250 ms while the share is needed; a
/// Proven verdict is honoured for at most 1000 ms (four
/// missed cycles) after its evaluation completed. That bounds
/// the detection window for an OS default-output switch onto
/// the designated endpoint even when the watcher stalls inside
/// the default-endpoint query (Windows COM has no timeout;
/// Linux pactl allows 3 s): past the deadline the share stops
/// fail-closed with the named proof-stale state instead of
/// resending own playback until the query happens to return.
const SHARE_PROOF_REEVAL_MS: u64 = 250;
const SHARE_PROOF_MAX_AGE_MS: u64 = 1000;

/// Diagnostics/suppression-snapshot cadence. The snapshot is
/// the ONLY periodic carrier of the separation-proof verdict
/// to main (suppression-state fires on change alone), and
/// main expires Proven at SHARE_PROOF_MAX_AGE_MS measured
/// from evaluation start (reported age + snapshot age). A
/// 1 Hz snapshot therefore went proof-stale EVERY second for
/// roughly the proof age it was born with (0-250 ms+): main
/// dropped bus-2 PCM at its proof gate each second and its
/// 250 ms expiry watchdog could broadcast the share disabled,
/// unpublishing/republishing the placeholder+audio in a
/// churn that never presented stably. While a share is wanted
/// the snapshot rides the proof re-evaluation cadence, so a
/// live Proven is always reported well inside its deadline
/// (four missed snapshots still expire it, fail-closed).
fn latency_diag_interval_ms(audio_share_wanted: bool) -> u64 {
    if audio_share_wanted {
        SHARE_PROOF_REEVAL_MS
    } else {
        1000
    }
}
/// A retiring capture stop pending past this is a named
/// unproven-stop failure (error event once per episode,
/// pending age in diagnostics), never a silently growing
/// count: the replacement share capture cannot spawn beside
/// it, so without a deadline the share stayed dead with
/// only captureStopping=true to show for it.
const RETIRING_STOP_DEADLINE_MS: u64 = 5_000;

/// Wall-clock emission stamp for suppression snapshots:
/// DISPLAY only (the monotonic stamp beside it decides
/// freshness; see monotonic_ms_now). Kept so diagnostics can
/// show when the engine emitted, and as the fallback base
/// for a main build that predates the monotonic stamp.
/// Monotonic emission stamp (ms since this process first
/// stamped a report, std::time::Instant): the clock main
/// DECIDES snapshot freshness on. The wall-clock stamp beside
/// it is display-only -- a system clock step backwards used
/// to make every later report regress against the last
/// accepted wall stamp (discarded + downgraded until the
/// clock caught up, up to the whole step), and a step
/// forwards aged a young snapshot stale at the entrance.
/// Instant cannot step, so ordering, the proof-evaluation
/// anchor and age-at-receipt all ride this stamp; main
/// calibrates pipe transit against its own monotonic receipt.
fn monotonic_ms_now() -> u64 {
    static START: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
    START
        .get_or_init(std::time::Instant::now)
        .elapsed()
        .as_millis() as u64
}

fn epoch_ms_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// The single direct-share send gate: suppression, the bus-2 /
/// Discord direct send and the direct-live display all derive
/// from this one AND判定, never from either leg alone.
/// `separation_proven` (分離証明) and `capture_established`
/// (捕捉成立: thread alive AND stream opened/running) are
/// separate states; only needed && proven && established is
/// live. Every other tuple -- including the contradictory
/// proven-without-established and established-without-proven
/// -- is rejected under a named code, so a report can never
/// read live/suppressed/sent on one leg. (Spawning the capture
/// attempt on proven alone is not gated here: that is how
/// establishment is reached, and it sends/suppresses nothing.)
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ShareSendGate {
    Live,
    Rejected(&'static str),
}

impl ShareSendGate {
    fn live(self) -> bool {
        matches!(self, ShareSendGate::Live)
    }
    fn code(self) -> &'static str {
        match self {
            ShareSendGate::Live => "live",
            ShareSendGate::Rejected(code) => code,
        }
    }
}

fn share_send_gate(
    needed: bool,
    separation_proven: bool,
    capture_established: bool,
) -> ShareSendGate {
    match (needed, separation_proven, capture_established) {
        (true, true, true) => ShareSendGate::Live,
        (true, true, false) => ShareSendGate::Rejected("proven-without-established"),
        (true, false, true) => ShareSendGate::Rejected("established-without-proven"),
        (true, false, false) => {
            ShareSendGate::Rejected("neither-proven-nor-established")
        }
        (false, _, true) => ShareSendGate::Rejected("established-without-need"),
        (false, true, false) => ShareSendGate::Rejected("proven-without-need"),
        (false, false, false) => ShareSendGate::Rejected("share-not-needed"),
    }
}

/// Suppression report verdict: what the engine can actually
/// prove this tick about same-output doubling, named so an
/// unproven state can never read as proven downstream.
/// - signal-proven: suppressed routes exist and the episode
///   peak shows audible signal was kept out of Bus/Master.
/// - structural: exclusion is in force by construction but no
///   audible would-be signal has been measured this episode
///   (silent source, muted/OFF route, or audio-share stopped
///   by screen-share priority).
/// - unproven: a direct track sounds while the additional
///   input would sound and identity cannot prove it is a
///   different output (or both direct tracks sound): doubling
///   is possible and must be displayed as such.
/// - none: no direct suppression in force.
#[allow(clippy::too_many_arguments)]
fn suppression_verdict(
    screen_direct: bool,
    share_direct_live: bool,
    audio_share_suppressed: bool,
    suppressed_ids_empty: bool,
    suppressed_routes: usize,
    episode_peak: f32,
    screen_identity_absent: bool,
    direct_identity_incomplete: bool,
    additional_would_sound: bool,
    overlap_excluded: bool,
) -> (&'static str, &'static str) {
    if screen_direct && share_direct_live {
        return ("unproven", "both-direct-tracks-live");
    }
    // Overlap-unproven additional input excluded before graph
    // evaluation: the stop is in force by construction, but
    // separation is NOT proven, so this is structural with
    // its own named reason -- never signal-proven (that word
    // is reserved for same-output exclusion) and never
    // unproven (the doubling is stopped, not merely shown).
    if overlap_excluded {
        return ("structural", "direct-overlap-unproven-excluded");
    }
    if screen_direct && screen_identity_absent && additional_would_sound {
        return ("unproven", "screen-direct-identity-unknown");
    }
    if (screen_direct || share_direct_live)
        && suppressed_ids_empty
        && direct_identity_incomplete
        && additional_would_sound
    {
        return ("unproven", "direct-identity-incomplete");
    }
    // Excluded ids with no direct track in force prove
    // nothing: the exclusion list and the direct state
    // contradict each other, so name it unproven instead of
    // structural/signal-proven.
    if !suppressed_ids_empty && !screen_direct && !share_direct_live && !audio_share_suppressed {
        return ("unproven", "suppression-report-inconsistent");
    }
    // Audible means above the -70 dB silence threshold: any
    // nonzero dither/noise peak kept out is not signal proof.
    if !suppressed_ids_empty
        && suppressed_routes > 0
        && episode_peak > 10f32.powf(-70.0 / 20.0)
    {
        return ("signal-proven", "same-output-excluded-signal");
    }
    if !suppressed_ids_empty {
        return ("structural", "same-output-excluded-structural");
    }
    if audio_share_suppressed {
        return ("structural", "audio-share-suppressed-by-screen-direct");
    }
    ("none", "no-direct-suppression")
}

/// Episode counter transition (started, released, unproven)
/// for a verdict change. An episode starts when the verdict
/// leaves none (proven, structural or unproven alike) and
/// releases when it returns to none, so structural ->
/// unproven -> none and none -> unproven -> none both balance
/// (the old active-only counting lost the release in the
/// first path and never counted the start in the second).
/// Unproven counts each entry into unproven.
fn suppression_counter_transition(prev: &str, next: &str) -> (u64, u64, u64) {
    (
        u64::from(prev == "none" && next != "none"),
        u64::from(prev != "none" && next == "none"),
        u64::from(next == "unproven" && prev != "unproven"),
    )
}

/// Effective verdict the audio loop may act on: Proven only
/// while fresh; a stale or untimestamped Proven expires to
/// the named proof-stale block. Blocked / not-yet-evaluated
/// pass through unchanged.
/// Discord PCM bus: 252 = Master + direct share mixed in
/// (main drops it whole while separation proof is
/// blocked/expired), 253 = Master only (never proof-gated).
fn discord_pcm_bus(share_direct_live: bool) -> u8 {
    if share_direct_live {
        252
    } else {
        253
    }
}

fn share_proof_effective(proof: Option<ShareProof>, age_ms: Option<u64>) -> Option<ShareProof> {
    match proof {
        Some(ShareProof::Proven) if age_ms.is_some_and(|age| age <= SHARE_PROOF_MAX_AGE_MS) => {
            Some(ShareProof::Proven)
        }
        Some(ShareProof::Proven) => Some(ShareProof::Blocked {
            code: "proof-stale",
            reason: "音声共有の分離証明が期限切れのため直接音声共有を停止しました。再証明でき次第、自動で再開します。",
        }),
        other => other,
    }
}

/// Direct-share spawn retry: one owner for attempt identity,
/// backoff deadline, kind-resolution episode and counters.
/// A failed attempt (capture kind unresolved or capture
/// thread spawn failed) retries after 250 ms doubling to a
/// 5 s cap — the same schedule as capture re-open — for as
/// long as the share stays needed and proven, so a target
/// app/device appearing later starts the share without an
/// unrelated config flip. A new attempt key (re-designation
/// / route change) or reset() (capture rebuild, share no
/// longer needed) attempts immediately and ends the kind
/// episode; proof return re-arms the backoff only, so a
/// flapping proof cannot re-emit the same kind failure.
/// Establishment clears the backoff only once sustained for
/// RESPAWN_BACKOFF_CAP_MS (the zombie discipline): instant
/// establishment used to clear it, so an established ->
/// finished flap respawned at the 250 ms floor forever and
/// the backoff never grew. Counters are cumulative
/// diagnostics and survive resets.
/// The three spawn-layer failure shapes, typed so a new
/// failure path cannot silently fold into thread-finished
/// (the old string match's default arm): kind unresolved
/// (validation/designation), thread not started (OS spawn /
/// instant exit), live thread finished on its own. WASAPI
/// open failures inside a started thread are NOT spawn
/// failures; they are counted by open stage in capture.rs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ShareSpawnFailureReason {
    KindUnresolved,
    ThreadNotStarted,
    ThreadFinished,
}

impl ShareSpawnFailureReason {
    fn as_str(self) -> &'static str {
        match self {
            Self::KindUnresolved => "kind-unresolved",
            Self::ThreadNotStarted => "thread-not-started",
            Self::ThreadFinished => "thread-finished",
        }
    }
}

#[derive(Default)]
struct ShareSpawnRetry {
    key: String,
    failures: u32,
    next_attempt_ms: u64,
    /// When the share capture was first observed established
    /// in its current unbroken established stretch; dropped
    /// the first tick it is not established. Only a stretch
    /// of RESPAWN_BACKOFF_CAP_MS clears the backoff.
    established_since_ms: Option<u64>,
    /// Open kind-resolution failure episode (see
    /// ReasonEpisode): same-reason repeats on the spawn
    /// backoff neither re-emit the error nor re-count the
    /// identity refusal; they aggregate here.
    kind_episode: Option<ReasonEpisode>,
    /// Cumulative kind-resolution reports emitted /
    /// same-reason repeats suppressed, exposed in latency
    /// diagnostics so the aggregation is evidence.
    kind_emitted_events: u64,
    kind_suppressed_events: u64,
    /// Attempt key whose share capture ended in an identity
    /// refusal and is parked (handle kept stored, finished,
    /// not established): respawning the same designation
    /// could only refuse again -- or capture the wrong app
    /// -- and re-emitted the refusal (and re-counted it) on
    /// every backoff retry, forever. Parked until the key
    /// changes (reselect), proof is lost and returns, a
    /// capture rebuild, or the share stops being needed:
    /// the mic/additional refusal discipline.
    refusal_parked_key: Option<String>,
    attempts: u64,
    failed_attempts: u64,
    /// Named failure shapes (a bare failure count could not
    /// tell a refused process target from a dead thread):
    /// kind unresolved (validation/designation), thread not
    /// started (OS spawn / instant exit), live thread finished.
    kind_unresolved: u64,
    thread_not_started: u64,
    thread_finished: u64,
    last_failure_reason: &'static str,
}

impl ShareSpawnRetry {
    /// Episode boundary (capture rebuild / share no longer
    /// needed): backoff, kind episode, establishment stretch
    /// and refusal park all end; the next attempt reports
    /// afresh.
    fn reset(&mut self) {
        self.key.clear();
        self.failures = 0;
        self.next_attempt_ms = 0;
        self.established_since_ms = None;
        self.kind_episode = None;
        self.refusal_parked_key = None;
    }

    /// Proof return: spawn may attempt at once again, but
    /// the kind episode and refusal park survive -- proof
    /// flapping (OS default-output churn) is not a new
    /// designation, so it must not re-emit the same kind
    /// failure or respawn a refused target.
    fn reset_backoff(&mut self) {
        self.failures = 0;
        self.next_attempt_ms = 0;
        self.established_since_ms = None;
    }

    /// True when an attempt for `key` may run at `now_ms`.
    /// A key change re-arms immediately and ends the kind
    /// episode (a new designation reports afresh).
    fn due(&mut self, key: &str, now_ms: u64) -> bool {
        if self.key != key {
            self.key = key.to_string();
            self.failures = 0;
            self.next_attempt_ms = 0;
            self.established_since_ms = None;
            self.kind_episode = None;
        }
        now_ms >= self.next_attempt_ms
    }

    fn on_attempt(&mut self) {
        self.attempts = self.attempts.saturating_add(1);
    }

    fn on_failure(&mut self, now_ms: u64, reason: ShareSpawnFailureReason) {
        self.failed_attempts = self.failed_attempts.saturating_add(1);
        self.last_failure_reason = reason.as_str();
        match reason {
            ShareSpawnFailureReason::KindUnresolved => {
                self.kind_unresolved = self.kind_unresolved.saturating_add(1)
            }
            ShareSpawnFailureReason::ThreadNotStarted => {
                self.thread_not_started = self.thread_not_started.saturating_add(1)
            }
            ShareSpawnFailureReason::ThreadFinished => {
                self.thread_finished = self.thread_finished.saturating_add(1)
            }
        }
        self.failures = self.failures.saturating_add(1);
        let backoff_ms =
            (RESPAWN_BACKOFF_FLOOR_MS << (self.failures - 1).min(5)).min(RESPAWN_BACKOFF_CAP_MS);
        self.next_attempt_ms = now_ms.saturating_add(backoff_ms);
    }

    /// Track establishment continuity and clear the spawn
    /// backoff only once establishment has been observed
    /// unbroken for RESPAWN_BACKOFF_CAP_MS. Any tick not
    /// established breaks the stretch without clearing: a
    /// brief established blip before the thread finishes
    /// keeps the entry, so the next failure records on top
    /// and the backoff grows (250 -> 500 -> 1000 ms ...)
    /// instead of restarting at the floor every flap.
    fn note_established(&mut self, established: bool, now_ms: u64) {
        if !established {
            self.established_since_ms = None;
            return;
        }
        let since = *self.established_since_ms.get_or_insert(now_ms);
        if now_ms.saturating_sub(since) >= RESPAWN_BACKOFF_CAP_MS {
            self.failures = 0;
            self.next_attempt_ms = 0;
        }
    }

    /// Report one kind-resolution failure through the
    /// shared reason-episode gate: once per reason episode,
    /// same-reason repeats aggregate into the cumulative
    /// suppressed counter.
    fn kind_failure(&mut self, failure: &CaptureKindFailure, events: &EventSink) {
        match report_reason_episode(&mut self.kind_episode, "audio-share", failure, events) {
            EpisodeReport::Emitted => {
                self.kind_emitted_events = self.kind_emitted_events.saturating_add(1);
            }
            EpisodeReport::Suppressed => {
                self.kind_suppressed_events = self.kind_suppressed_events.saturating_add(1);
            }
            EpisodeReport::NotReportable => {}
        }
    }

    /// Resolution success ends the kind episode: a later
    /// failure (even the same reason) reports afresh.
    fn kind_resolved(&mut self) {
        self.kind_episode = None;
    }
}

/// What the audio loop does with a share capture thread
/// that finished on its own.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ShareFinishedDisposition {
    /// Identity refusal under the current key, first sight:
    /// park it (keep the finished handle stored) and count
    /// the failed attempt once; never respawn this key.
    ParkRefusal,
    /// The parked refusal for this key, seen again: do
    /// nothing (no re-count, no respawn, no re-emit).
    AlreadyParked,
    /// Any other finish while needed and proven: retire and
    /// retry on the spawn backoff.
    RetireRetry,
    /// Finished while not needed / not proven, or a parked
    /// refusal whose key moved on: retire only (the spawn
    /// gate below owns any new attempt).
    RetireOnly,
}

fn share_finished_disposition(
    cause: capture::TerminalCause,
    needed: bool,
    proven: bool,
    parked_key: Option<&str>,
    attempt_key: &str,
) -> ShareFinishedDisposition {
    if cause == capture::TerminalCause::Refusal && needed && proven {
        if parked_key == Some(attempt_key) {
            ShareFinishedDisposition::AlreadyParked
        } else if parked_key.is_none() {
            ShareFinishedDisposition::ParkRefusal
        } else {
            // Parked under a superseded key: retire it so
            // the new designation can spawn.
            ShareFinishedDisposition::RetireOnly
        }
    } else if needed && proven {
        ShareFinishedDisposition::RetireRetry
    } else {
        ShareFinishedDisposition::RetireOnly
    }
}

fn audio_share_separation_proof(
    config: &EngineConfig,
    playback_route: PlaybackRoute,
    default_render_id: Option<&str>,
) -> ShareProof {
    let Some(designated) = config.settings.audio_share_output.as_ref() else {
        return ShareProof::Blocked {
            code: "undesignated",
            reason: "音声共有のアウトプットが未指定のため直接音声共有を停止しました。",
        };
    };
    if designated.capture_category() == "unknown-system" {
        return ShareProof::Blocked {
            code: "unknown-system-audio",
            reason: "指定された音声の正体を確認できず、自再生音が乗っていないことを証明できないため直接音声共有を停止しました。アプリ出力かIFのループバック入力ペア（TotalMix等）を選択してください。",
        };
    }
    if designated.is_stereo_mix_capture() {
        return ShareProof::Blocked {
            code: "stereo-mix-unproven",
            reason: "Stereo Mix（ステレオ ミキサー）は再生デバイス全体のミックスで自再生音（相手の声）が乗るため、分離を証明できず直接音声共有を停止しました。アプリ出力かIFのループバック入力ペア（TotalMix等）を選択してください。",
        };
    }
    if EngineConfig::direct_identity_incomplete(designated) {
        // Separation is not proven from an incomplete
        // identity (process without pid/name, capture
        // without device id): Proven here conflated the
        // designation category with an established,
        // identified capture.
        return ShareProof::Blocked {
            code: "designated-identity-incomplete",
            reason: "指定された音声の正体（プロセス／デバイス）を特定できず、自再生音が乗っていないことを証明できないため直接音声共有を停止しました。アプリ出力かIFのループバック入力ペア（TotalMix等）を選び直してください。",
        };
    }
    if !designated.is_render_loopback() {
        // Separation proven by category only; capture
        // establishment is the separate state reported as
        // audioShareCaptureEstablished and required (AND)
        // for direct-live / suppression / display.
        return ShareProof::Proven;
    }
    match playback_route {
        PlaybackRoute::Explicit => ShareProof::Blocked {
            code: "playback-explicit",
            reason: "再生先（標準出力）に個別デバイスが選ばれているため、選んだ出力に自再生音が乗っていないことを証明できません。直接音声共有を停止しました。再生先を既定経路にするか、アプリ出力かIFのループバック入力ペア（TotalMix等）を選択してください。",
        },
        PlaybackRoute::Unknown => ShareProof::Blocked {
            code: "playback-route-unknown",
            reason: "再生先（標準出力）の経路を確認できないため、選んだ出力に自再生音が乗っていないことを証明できません。直接音声共有を停止しました。",
        },
        PlaybackRoute::Default => match (designated.device_id.as_deref(), default_render_id) {
            (Some(id), Some(default_id)) if id != default_id => ShareProof::Proven,
            (Some(id), Some(default_id)) if id == default_id => ShareProof::Blocked {
                code: "designated-is-default",
                reason: "選んだ出力は既定出力（再生先）そのもので、自再生音（相手の声）を分離できません。直接音声共有を停止しました。既定でない出力、アプリ出力かIFのループバック入力ペア（TotalMix等）を選択してください。",
            },
            _ => ShareProof::Blocked {
                code: "default-unprovable",
                reason: "既定出力を現在の一覧で確認できないため、選んだ出力に自再生音が乗っていないことを証明できません。直接音声共有を停止しました。",
            },
        },
    }
}

/// Current proof, querying the OS default render endpoint
/// only for a render-loopback designation on the default
/// playback route (the only case the answer can prove).
fn audio_share_proof_now(config: &EngineConfig, playback_route: PlaybackRoute) -> ShareProof {
    let needs_default = playback_route == PlaybackRoute::Default
        && config
            .settings
            .audio_share_output
            .as_ref()
            .is_some_and(|designated| designated.is_render_loopback());
    let default_render_id = if needs_default {
        capture::default_render_endpoint_id()
    } else {
        None
    };
    audio_share_separation_proof(config, playback_route, default_render_id.as_deref())
}

/// Designated audio-share capture kind, as data. Callers
/// must hold a Proven verdict from
/// audio_share_separation_proof; this only maps the
/// designation to its capture kind. Reporting belongs to
/// the spawn retry's reason-episode gate (kind_failure), so
/// a kind that stays unresolved on the backoff cadence
/// reports once per reason, not once per retry. No
/// designation is not a failure (not_needed).
fn audio_share_capture_kind(
    config: &EngineConfig,
) -> Result<CaptureKind, CaptureKindFailure> {
    let Some(designated) = config.settings.audio_share_output.as_ref() else {
        return Err(CaptureKindFailure::not_needed());
    };
    let processes = process_table_for(std::iter::once(designated));
    resolve_capture_kind(designated, config, &processes)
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
                process_failure: ProcessFailureState::default(),
                plugin_fade: None,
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
                process_failure: ProcessFailureState::default(),
                plugin_fade: None,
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
            // the preload thread's freshly loaded instance. A
            // reused instance is the SAME instance, so its
            // process() failure discipline carries over whole:
            // failure run, cooldown, rebuild request, sustained-
            // success count and report episode clear only on
            // PROCESS_SUCCESS_CLEAR_BLOCKS of success, never
            // because a reorder / unrelated rebuild rebuilt the
            // chain around it. Only a freshly loaded instance
            // starts from the default (base) state.
            let reused_live = old
                .iter()
                .position(|candidate| {
                    candidate.slot_id == slot.id
                        && candidate.signature == base.signature
                        && candidate.plugin.is_some()
                })
                .map(|index| old.swap_remove(index));
            if let Some(mut previous) = reused_live {
                return ChainSlot {
                    bypassed: slot.bypassed,
                    configured_bypassed: slot.bypassed,
                    plugin: previous.plugin.take(),
                    failed: previous.failed,
                    fault: previous.fault,
                    process_failure: previous.process_failure,
                    ..base
                };
            }
            let preloaded_plugin = match preloaded.remove(&preload_key(chain_key, &slot.id)) {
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
            };
            if let Some(plugin) = preloaded_plugin {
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
        let was_bypassed = slot.bypassed;
        slot.configured_bypassed = cfg.bypassed;
        slot.bypassed = cfg.bypassed || (!live && slot.bypassed);
        if slot.bypassed != was_bypassed {
            // The one place an external bypass fade is born: the
            // user's toggle (per-slot or whole-chain, already
            // folded in) on a loaded, healthy instance. A
            // mid-fade re-toggle keeps the mix and reverses it.
            // A failed/loading slot snaps: bypass is the escape
            // hatch from fault silence and must not run the
            // plug-in that just failed, and unbypassing it must
            // stay fault silence, not blend dry.
            if slot.plugin.is_some()
                && slot.builtin_processor.is_none()
                && !slot.failed
                && !slot.fault
                && !slot.loading
            {
                slot.plugin_fade
                    .get_or_insert_with(|| BypassMix::sounding(was_bypassed));
            } else {
                slot.plugin_fade = None;
            }
        }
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

/// Consecutive process() success blocks (5 ms each) that
/// clear a failure run: 5 s, the respawn backoff cap. One
/// successful block used to clear the run instantly, so a
/// fail -> cooldown -> one good block -> fail flap retried
/// at the 1 s cooldown floor forever, never reached the
/// rebuild threshold, and re-emitted load-failed every
/// cycle. Brief success still sounds (fault clears at
/// once); only the failure run / cooldown growth / report
/// episode wait for sustained success.
const PROCESS_SUCCESS_CLEAR_BLOCKS: u32 = 1_000;

/// One slot's process() failure discipline: failure run,
/// fault-silence cooldown, rebuild request, sustained-
/// success clear, and once-per-episode reporting (the
/// capture reason-episode discipline: first failure and
/// the rebuild-threshold crossing report, same-reason
/// repeats aggregate as suppressedRepeats on the next
/// report instead of re-emitting every cooldown cycle).
#[derive(Default)]
struct ProcessFailureState {
    failures: u32,
    cooldown_blocks: u32,
    needs_rebuild: bool,
    success_blocks: u32,
    reported: bool,
    rebuild_reported: bool,
    suppressed_repeats: u64,
}

impl ProcessFailureState {
    /// Fresh instance attached / rebuild started: the run
    /// and episode end. Suppressed repeats stay pending so
    /// the next report still carries the aggregated count.
    fn reset_fresh_instance(&mut self) {
        self.failures = 0;
        self.cooldown_blocks = 0;
        self.needs_rebuild = false;
        self.success_blocks = 0;
        self.reported = false;
        self.rebuild_reported = false;
    }

    fn note_success(&mut self) {
        self.success_blocks = self
            .success_blocks
            .saturating_add(1)
            .min(PROCESS_SUCCESS_CLEAR_BLOCKS);
        if self.success_blocks >= PROCESS_SUCCESS_CLEAR_BLOCKS {
            self.failures = 0;
            self.success_blocks = 0;
            self.reported = false;
            self.rebuild_reported = false;
        }
    }

    /// Record one process() failure. Returns the aggregated
    /// suppressed count when this failure reports (first of
    /// the episode, or the rebuild-threshold crossing), or
    /// None when it aggregates silently.
    fn note_failure(&mut self) -> Option<u64> {
        self.success_blocks = 0;
        self.failures = self.failures.saturating_add(1);
        self.cooldown_blocks = process_retry_cooldown_blocks(self.failures);
        if self.failures >= PROCESS_FAILURE_REBUILD_AFTER {
            self.needs_rebuild = true;
        }
        if !self.reported || (self.needs_rebuild && !self.rebuild_reported) {
            self.reported = true;
            if self.needs_rebuild {
                self.rebuild_reported = true;
            }
            Some(std::mem::take(&mut self.suppressed_repeats))
        } else {
            self.suppressed_repeats = self.suppressed_repeats.saturating_add(1);
            None
        }
    }
}

/// Run a loaded external instance for one block, crossfading
/// against the raw dry input while a manual-bypass fade is in
/// flight, and do the process()-failure bookkeeping either
/// way. Returns whether process() succeeded; the caller owns
/// silencing (fault silence, or the fade-fault block below).
///
/// The instance runs on current input for the whole 10 ms in
/// both directions -- a fade-out has to sound the plug-in the
/// user was hearing, a fade-in the one they are about to --
/// and never outside it while bypassed. Dry is copied to a
/// stack buffer one production block at a time, so the audio
/// loop allocates nothing and the plug-in sees exactly the
/// block size it sees settled (240 frames; a longer test block
/// simply runs as consecutive production blocks). A failure
/// abandons the fade: the buffer may hold dry, partial wet or
/// vendor garbage, and none of it may sound.
fn run_plugin_slot(slot: &mut ChainSlot, block: &mut [f32], events: &EventSink) -> bool {
    let bypassed = slot.bypassed;
    let processed = {
        let Some(plugin) = slot.plugin.as_mut() else {
            return false;
        };
        match slot.plugin_fade.as_mut() {
            None => plugin.process(block),
            Some(fade) => {
                let mut processed = true;
                for chunk in block.chunks_mut(BLOCK_FRAMES * 2) {
                    let mut dry = [0.0f32; BLOCK_FRAMES * 2];
                    let len = chunk.len();
                    dry[..len].copy_from_slice(chunk);
                    if !plugin.process(chunk) {
                        processed = false;
                        break;
                    }
                    for (frame, dry) in chunk
                        .chunks_exact_mut(2)
                        .zip(dry[..len].chunks_exact(2))
                    {
                        let weight = fade.advance(bypassed);
                        let mixed =
                            mix_bypass_frame([dry[0], dry[1]], [frame[0], frame[1]], weight);
                        frame[0] = mixed[0];
                        frame[1] = mixed[1];
                    }
                }
                processed
            }
        }
    };
    if processed {
        // Sounding again clears the fault at once; the
        // failure run clears only on sustained success
        // (note_success), so flapping keeps growing the
        // cooldown and still reaches the rebuild threshold.
        slot.process_failure.note_success();
        slot.fault = false;
        if slot.plugin_fade.is_some_and(|fade| !fade.active(bypassed)) {
            slot.plugin_fade = None;
        }
    } else {
        slot.plugin_fade = None;
        slot.failed = true;
        slot.fault = true;
        if let Some(suppressed_repeats) = slot.process_failure.note_failure() {
            events(serde_json::json!({
                "type": "load-failed",
                "slotId": slot.slot_id,
                "reason": format!(
                    "process() returned failure (stage=process, attempt {}); track silenced, retrying with backoff{}, not blacklisted",
                    slot.process_failure.failures,
                    if slot.process_failure.needs_rebuild { ", rebuilding instance" } else { "" }
                ),
                "suppressedRepeats": suppressed_repeats,
            }));
        }
    }
    processed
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
    // A plug-in that fails mid fade-out: its slot is manually
    // bypassed, so the fault-silence rule below would exempt
    // it and pass whatever the failing process() left in the
    // buffer (dry, partial wet, garbage). Fail closed for
    // this block instead; the fade is already abandoned, so
    // the next block is the settled manual bypass the user
    // asked for, and the fault stays on the slot for the UI
    // and the retry cooldown.
    let mut fade_fault_silence = false;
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
            // A bypassed built-in mid fade-out still sounds its
            // 10 ms transition on current input; skipping it
            // here was the measured 0.357 sample step (55x the
            // signal slope) on a 100 Hz sine for the EQ, and
            // 0.25-0.50 for the dynamics kinds. A settled one is
            // called too -- an O(1) exact-dry return that records
            // the track is running, so a slot loaded bypassed
            // fades on the first unbypass instead of snapping as
            // a load-time sync. An external slot is the opposite:
            // processed only while its fade-out sounds, never
            // settled (CPU, and the crash escape hatch).
            if let Some(processor) = slot.builtin_processor.as_mut() {
                let fading = processor.bypass_fade_active();
                processor.process(block);
                if fading {
                    slot.diag_processed = true;
                    if meters_visible {
                        slot.diag_out_db = peak_db(block);
                    }
                }
            } else if slot.plugin_fade.is_some() {
                if run_plugin_slot(slot, block, events) {
                    slot.diag_processed = true;
                    if meters_visible {
                        slot.diag_out_db = peak_db(block);
                    }
                } else {
                    fade_fault_silence = true;
                }
            }
            if slot.builtin.is_some() {
                // Bypassed built-in: operating point sits on the
                // unity diagonal (in == out), GR zero.
                slot.held_builtin_gr_db = 0.0;
                slot.held_builtin_clip = false;
                if meters_visible {
                    slot.held_builtin_in_db = slot.held_builtin_in_db.max(slot.diag_in_db);
                    // diag_out == diag_in when settled dry; during
                    // a fade-out it is the real faded peak.
                    slot.held_builtin_out_db = slot.held_builtin_out_db.max(slot.diag_out_db);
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
            if slot.process_failure.cooldown_blocks > 0 {
                slot.process_failure.cooldown_blocks -= 1;
                prev_out_db = Some(slot.diag_out_db);
                continue;
            }
            slot.failed = false; // cooldown elapsed: retry below
            slot.fault = false;
        }
        if !slot.failed && slot.plugin.is_some() {
            // Settled wet, a fade-in, or a cooldown retry (whose
            // fade was abandoned at the failure, so it retries
            // fully wet: the track was silent, never dry).
            slot.diag_processed = run_plugin_slot(slot, block, events);
            if meters_visible {
                slot.diag_out_db = peak_db(block);
            }
        }
        prev_out_db = Some(slot.diag_out_db);
    }
    if fade_fault_silence
        || chain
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

    #[test]
    fn early_cli_exit_never_falls_through_to_serve() {
        // Existing paths keep serving / scanning / listing.
        assert_eq!(early_cli_exit(None), None);
        assert_eq!(early_cli_exit(Some("scan")), None);
        assert_eq!(early_cli_exit(Some("list-audio")), None);
        // Help and version print and exit 0.
        for arg in ["--help", "-h", "help"] {
            let (code, message) = early_cli_exit(Some(arg)).unwrap();
            assert_eq!(code, 0, "{arg}");
            assert!(message.contains("usage: studio-engine"), "{arg}: {message}");
        }
        for arg in ["--version", "-V", "version"] {
            let (code, message) = early_cli_exit(Some(arg)).unwrap();
            assert_eq!(code, 0, "{arg}");
            assert_eq!(message, format!("studio-engine {}", env!("CARGO_PKG_VERSION")));
        }
        // Unknown arguments are a usage error, never serve().
        let (code, message) = early_cli_exit(Some("--bogus")).unwrap();
        assert_eq!(code, 2);
        assert!(message.contains("unknown argument: --bogus"), "{message}");
    }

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
            process_failure: ProcessFailureState::default(),
            plugin_fade: None,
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
            process_failure: ProcessFailureState::default(),
            plugin_fade: None,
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
            process_failure: ProcessFailureState::default(),
            plugin_fade: None,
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
            process_failure: ProcessFailureState::default(),
            plugin_fade: None,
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
        // Output-device direct share runs only when separation
        // is proven by the engine owner: playback on the
        // default route AND designated endpoint proven not to
        // be the current default render endpoint. Every other
        // combination blocks with a named reason (no -12 dB
        // attenuated resend). An IF/TotalMix loopback input
        // pair (no own playback) shares on any playback route.
        let designated = |kind: &str, group: Option<&str>| config::CaptureInputConfig {
            source_id: String::new(),
            input_kind: kind.into(),
            input_group: group.map(str::to_string),
            device_id: Some("{dev}".into()),
            target_process_id: None,
            target_process_name: None,
            channel_pair_start: Some(2),
            device_name: None,
        };
        let blocked_code = |proof: ShareProof| match proof {
            ShareProof::Blocked { code, reason } => {
                assert!(reason.contains("直接音声共有を停止"), "{reason}");
                code
            }
            ShareProof::Proven => panic!("expected blocked proof"),
        };
        let mut config = EngineConfig::default();
        config.settings.audio_share_enabled = true;
        config.settings.audio_share_output =
            Some(designated("wasapi-loopback", Some("render-loopback")));
        // Designated == current default endpoint (incl. the OS
        // default switching onto it mid-share): blocked.
        assert_eq!(
            blocked_code(audio_share_separation_proof(
                &config,
                PlaybackRoute::Default,
                Some("{dev}")
            )),
            "designated-is-default"
        );
        // Default endpoint unprovable: blocked, never assumed apart.
        assert_eq!(
            blocked_code(audio_share_separation_proof(&config, PlaybackRoute::Default, None)),
            "default-unprovable"
        );
        // Saved enabled share + playback moved to an explicit
        // device (restart / Discord-only entry): blocked even
        // though the designated endpoint is not the default.
        assert_eq!(
            blocked_code(audio_share_separation_proof(
                &config,
                PlaybackRoute::Explicit,
                Some("{default}")
            )),
            "playback-explicit"
        );
        // Playback route never reported: unproven, blocked.
        assert_eq!(
            blocked_code(audio_share_separation_proof(
                &config,
                PlaybackRoute::Unknown,
                Some("{default}")
            )),
            "playback-route-unknown"
        );
        // Proven separate on the default route: shares.
        assert_eq!(
            audio_share_separation_proof(&config, PlaybackRoute::Default, Some("{default}")),
            ShareProof::Proven
        );
        assert_eq!(
            audio_share_capture_kind(&config),
            Ok(CaptureKind::RenderLoopback {
                device_id: Some("{dev}".into()),
            })
        );
        // Unknown system audio may contain own playback: blocked.
        config.settings.audio_share_output = Some(designated("unknown-system-audio", None));
        assert_eq!(
            blocked_code(audio_share_separation_proof(
                &config,
                PlaybackRoute::Default,
                Some("{default}")
            )),
            "unknown-system-audio"
        );
        // IF/TotalMix loopback input pair: proven on every
        // playback route, pair kept (TotalMix path unbroken).
        config.settings.audio_share_output =
            Some(designated("wasapi-loopback", Some("capture")));
        for route in [
            PlaybackRoute::Default,
            PlaybackRoute::Explicit,
            PlaybackRoute::Unknown,
        ] {
            assert_eq!(
                audio_share_separation_proof(&config, route, None),
                ShareProof::Proven
            );
        }
        assert_eq!(
            audio_share_capture_kind(&config),
            Ok(CaptureKind::Endpoint {
                device_id: Some("{dev}".into()),
                channel_pair_start: 2,
            })
        );
        // Stereo Mix capture mirrors a render mix (own playback
        // included): no separation proof exists for it, so it
        // blocks by name on every playback route, including
        // behind a generic display name (deviceName identity).
        for name in [
            "Stereo Mix (Realtek)",
            "ステレオ ミキサー (Realtek)",
            "What U Hear",
            "Stereo Mix (Realtek) In1",
        ] {
            let mut stereo_mix = designated("wasapi-loopback", Some("capture"));
            stereo_mix.device_name = Some(name.into());
            config.settings.audio_share_output = Some(stereo_mix);
            for route in [
                PlaybackRoute::Default,
                PlaybackRoute::Explicit,
                PlaybackRoute::Unknown,
            ] {
                assert_eq!(
                    blocked_code(audio_share_separation_proof(
                        &config,
                        route,
                        Some("{default}")
                    )),
                    "stereo-mix-unproven",
                    "{name}"
                );
            }
        }
        // Incomplete identity never proves separation:
        // process without pid/name, capture without device.
        let mut incomplete_process = designated("wasapi-process-loopback", Some("process-loopback"));
        incomplete_process.device_id = None;
        config.settings.audio_share_output = Some(incomplete_process);
        assert_eq!(
            blocked_code(audio_share_separation_proof(&config, PlaybackRoute::Default, None)),
            "designated-identity-incomplete"
        );
        let mut incomplete_capture = designated("wasapi-loopback", Some("capture"));
        incomplete_capture.device_id = None;
        config.settings.audio_share_output = Some(incomplete_capture);
        assert_eq!(
            blocked_code(audio_share_separation_proof(&config, PlaybackRoute::Default, None)),
            "designated-identity-incomplete"
        );
        // A named IF/TotalMix pair still proves (user routing).
        let mut totalmix = designated("wasapi-loopback", Some("capture"));
        totalmix.device_name = Some("Loopback 1-2 (TotalMix)".into());
        config.settings.audio_share_output = Some(totalmix);
        assert_eq!(
            audio_share_separation_proof(&config, PlaybackRoute::Explicit, None),
            ShareProof::Proven
        );
    }

    #[test]
    fn hop_peak_buckets_and_audible_threshold() {
        let mut hop = HopPeak::default();
        // silent, residue (<-80dB), audible, loud
        hop.observe(&[0.0, 0.0, 0.00001, 0.0, 0.001, 0.0, 0.5, -0.5]);
        assert_eq!(hop.frames, 4);
        assert_eq!(hop.audible_frames, 2);
        assert_eq!(hop.buckets, [1, 1, 1, 0, 1]);
        assert!(hop.json()["peakDb"].as_f64().unwrap() > -7.0);
        hop.reset_recent();
        assert_eq!(hop.recent_audible_frames, 0);
        assert_eq!(hop.audible_frames, 2);
    }

    #[test]
    fn suppression_verdict_names_unproven_instead_of_proven() {
        // Audible excluded signal: signal-proven.
        assert_eq!(
            suppression_verdict(true, false, false, false, 1, 0.25, false, false, true, false),
            ("signal-proven", "same-output-excluded-signal")
        );
        // Silent suppressed source: structural only, honestly.
        assert_eq!(
            suppression_verdict(true, false, false, false, 1, 0.0, false, false, true, false).0,
            "structural"
        );
        // Suppressed id but no would-sound route (muted/OFF):
        // structural, never signal-proven.
        assert_eq!(
            suppression_verdict(false, true, false, false, 0, 0.25, false, false, false, false).0,
            "structural"
        );
        // Screen direct with absent identity and a sounding
        // additional input: unproven doubling risk.
        assert_eq!(
            suppression_verdict(true, false, false, true, 0, 0.0, true, false, true, false),
            ("unproven", "screen-direct-identity-unknown")
        );
        // Incomplete identity, nothing suppressed, input would
        // sound: unproven. Same state with the input muted/OFF
        // (would not sound) is not a doubling risk.
        assert_eq!(
            suppression_verdict(true, false, false, true, 0, 0.0, false, true, true, false).0,
            "unproven"
        );
        assert_eq!(
            suppression_verdict(true, false, false, true, 0, 0.0, false, true, false, false).0,
            "none"
        );
        // Both direct tracks live is always unproven.
        assert_eq!(
            suppression_verdict(true, true, false, false, 1, 0.25, false, false, true, false),
            ("unproven", "both-direct-tracks-live")
        );
        // Audio-share stopped by screen priority, no same-output
        // input: structural suppression of the share itself.
        assert_eq!(
            suppression_verdict(true, false, true, true, 0, 0.0, false, false, false, false),
            ("structural", "audio-share-suppressed-by-screen-direct")
        );
        // Idle: none.
        assert_eq!(
            suppression_verdict(false, false, false, true, 0, 0.0, false, false, false, false).0,
            "none"
        );
        // Excluded ids with no direct track: inconsistent,
        // never structural/signal-proven.
        assert_eq!(
            suppression_verdict(false, false, false, false, 1, 0.25, false, false, true, false),
            ("unproven", "suppression-report-inconsistent")
        );
        // Overlap-unproven exclusion in force: structural
        // with its own named reason, even with an audible
        // excluded peak (separation is not proven, so never
        // signal-proven; doubling is stopped, so not unproven).
        assert_eq!(
            suppression_verdict(true, false, false, false, 1, 0.25, false, true, true, true),
            ("structural", "direct-overlap-unproven-excluded")
        );
        // Sub-audible episode peak (-100 dB dither) is not
        // signal proof.
        assert_eq!(
            suppression_verdict(true, false, false, false, 1, 0.00001, false, false, true, false).0,
            "structural"
        );
    }

    #[test]
    fn suppression_counters_balance_across_unproven() {
        // structural -> unproven -> none: one start, one
        // release, one unproven entry.
        assert_eq!(suppression_counter_transition("none", "structural"), (1, 0, 0));
        assert_eq!(
            suppression_counter_transition("structural", "unproven"),
            (0, 0, 1)
        );
        assert_eq!(suppression_counter_transition("unproven", "none"), (0, 1, 0));
        // none -> unproven -> structural -> none balances too.
        assert_eq!(suppression_counter_transition("none", "unproven"), (1, 0, 1));
        assert_eq!(
            suppression_counter_transition("unproven", "structural"),
            (0, 0, 0)
        );
        assert_eq!(suppression_counter_transition("structural", "none"), (0, 1, 0));
        // structural -> signal-proven is the same episode.
        assert_eq!(
            suppression_counter_transition("structural", "signal-proven"),
            (0, 0, 0)
        );
    }

    #[test]
    fn share_send_gate_requires_proven_and_established() {
        // Full truth table: only needed && proven &&
        // established is live (send + suppression + display
        // all derive from this one verdict).
        assert_eq!(share_send_gate(true, true, true), ShareSendGate::Live);
        assert!(share_send_gate(true, true, true).live());
        assert_eq!(share_send_gate(true, true, true).code(), "live");
        // Contradictory tuples are rejected by name, never
        // accepted on either leg alone.
        for (needed, proven, established, code) in [
            (true, true, false, "proven-without-established"),
            (true, false, true, "established-without-proven"),
            (true, false, false, "neither-proven-nor-established"),
            (false, true, true, "established-without-need"),
            (false, false, true, "established-without-need"),
            (false, true, false, "proven-without-need"),
            (false, false, false, "share-not-needed"),
        ] {
            let gate = share_send_gate(needed, proven, established);
            assert!(!gate.live(), "{needed} {proven} {established}");
            assert_eq!(gate.code(), code);
            // A rejected gate also keeps the Discord bus on
            // the Master-only mark (no direct-share content).
            assert_eq!(discord_pcm_bus(gate.live()), 253);
        }
    }

    #[test]
    fn discord_bus_marks_share_content_for_main_proof_gate() {
        assert_eq!(discord_pcm_bus(true), 252);
        assert_eq!(discord_pcm_bus(false), 253);
    }

    #[test]
    fn share_proof_expires_when_continuous_proof_stalls() {
        // Fresh Proven (incl. the exact deadline) is honoured.
        assert_eq!(
            share_proof_effective(Some(ShareProof::Proven), Some(0)),
            Some(ShareProof::Proven)
        );
        assert_eq!(
            share_proof_effective(Some(ShareProof::Proven), Some(SHARE_PROOF_MAX_AGE_MS)),
            Some(ShareProof::Proven)
        );
        // Past the deadline the verdict is the named
        // proof-stale block, never a lingering Proven: the
        // watcher stalling inside the OS query cannot keep
        // the share (and possible own-playback resend) alive.
        let stale = share_proof_effective(
            Some(ShareProof::Proven),
            Some(SHARE_PROOF_MAX_AGE_MS + 1),
        );
        match stale {
            Some(ShareProof::Blocked { code, reason }) => {
                assert_eq!(code, "proof-stale");
                assert!(reason.contains("直接音声共有を停止"), "{reason}");
            }
            other => panic!("expected proof-stale block, got {other:?}"),
        }
        // Untimestamped Proven is not proof either.
        assert!(matches!(
            share_proof_effective(Some(ShareProof::Proven), None),
            Some(ShareProof::Blocked { code: "proof-stale", .. })
        ));
        // Blocked / not-yet-evaluated pass through at any age.
        let blocked = ShareProof::Blocked { code: "x", reason: "y" };
        assert_eq!(share_proof_effective(Some(blocked), Some(u64::MAX)), Some(blocked));
        assert_eq!(share_proof_effective(None, None), None);
        // The deadline must tolerate several missed cycles,
        // not flap on one slow evaluation.
        assert!(SHARE_PROOF_MAX_AGE_MS >= SHARE_PROOF_REEVAL_MS * 3);
    }

    #[test]
    fn proof_snapshot_cadence_never_expires_a_live_proven() {
        // Regression (real device, audio share never stable):
        // the suppression snapshot carrying the proof to main
        // rode 1 Hz diagnostics while main expires Proven at
        // 1000 ms from evaluation start, so every second the
        // verdict went proof-stale in main (bus-2 PCM dropped,
        // share possibly broadcast disabled) even though the
        // watcher re-proved every 250 ms. Worst case a snapshot
        // is born with proof age SHARE_PROOF_REEVAL_MS; the next
        // must land before the deadline with margin.
        let interval = latency_diag_interval_ms(true);
        assert!(
            SHARE_PROOF_REEVAL_MS + interval * 2 <= SHARE_PROOF_MAX_AGE_MS,
            "wanted-share snapshot interval {interval} can expire a live Proven"
        );
        assert_eq!(latency_diag_interval_ms(false), 1000);
    }

    #[test]
    fn share_proof_is_bound_to_its_generation() {
        // Regression: the verdict carried no generation, so a
        // designation/route flip left the old Proven in place
        // until the watcher re-evaluated, and the audio loop
        // could spawn the NEW designation under the OLD proof.
        // A -> B -> A also resurrected the first verdict by
        // identity equality.
        let designated = |device: &str| config::CaptureInputConfig {
            source_id: String::new(),
            input_kind: "wasapi-loopback".into(),
            input_group: Some("capture".into()),
            device_id: Some(device.into()),
            target_process_id: None,
            target_process_name: None,
            channel_pair_start: Some(0),
            device_name: None,
        };
        let mut config = EngineConfig::default();
        config.settings.audio_share_enabled = true;
        config.settings.audio_share_output = Some(designated("{a}"));
        let mut activity = Activity::default();
        activity.in_call = true;
        activity.playback_route = PlaybackRoute::Default;
        let mut shared = Shared {
            config: Arc::new(config),
            activity,
            capture_version: 0,
            chain_version: 0,
            capture_key: String::new(),
            chain_key: String::new(),
            share_proof: None,
            share_proof_at: None,
            share_proof_evaluations: 0,
            share_proof_blocked_events: 0,
            share_proof_resumed_events: 0,
            share_proof_generation: 0,
            share_proof_for_generation: 0,
            share_proof_discarded_events: 0,
        };
        let now = std::time::Instant::now();
        assert_eq!(shared.apply_share_proof(0, ShareProof::Proven, now), None);
        assert_eq!(shared.bound_share_proof(), Some(ShareProof::Proven));
        // Route flip invalidates in the same mutation: no tick
        // can pair Explicit playback with the Default-route proof.
        let before = shared.share_proof_identity();
        shared.activity.playback_route = PlaybackRoute::Explicit;
        shared.invalidate_share_proof_if_identity_changed(&before);
        assert_eq!(shared.share_proof_generation, 1);
        assert_eq!(shared.bound_share_proof(), None);
        assert_eq!(shared.share_proof_discarded_events, 1);
        // Back to the original identity is a NEW generation: the
        // generation-0 verdict landing late is discarded, counted.
        let before = shared.share_proof_identity();
        shared.activity.playback_route = PlaybackRoute::Default;
        shared.invalidate_share_proof_if_identity_changed(&before);
        assert_eq!(shared.share_proof_generation, 2);
        // .94: this advance had verdict=None and still funds
        // discarded (main's transition funding invariant).
        assert_eq!(shared.share_proof_discarded_events, 2);
        assert_eq!(shared.apply_share_proof(0, ShareProof::Proven, now), None);
        assert_eq!(shared.bound_share_proof(), None);
        assert_eq!(shared.share_proof_discarded_events, 3);
        assert_eq!(shared.share_proof_evaluations, 1);
        // The current generation re-proves and is honoured.
        assert_eq!(shared.apply_share_proof(2, ShareProof::Proven, now), None);
        assert_eq!(shared.bound_share_proof(), Some(ShareProof::Proven));
        // Designation flip likewise; unchanged identity does not.
        let before = shared.share_proof_identity();
        shared.invalidate_share_proof_if_identity_changed(&before);
        assert_eq!(shared.share_proof_generation, 2);
        let before = shared.share_proof_identity();
        let mut next_config = (*shared.config).clone();
        next_config.settings.audio_share_output = Some(designated("{b}"));
        shared.config = Arc::new(next_config);
        shared.invalidate_share_proof_if_identity_changed(&before);
        assert_eq!(shared.share_proof_generation, 3);
        assert_eq!(shared.bound_share_proof(), None);
        assert_eq!(shared.share_proof_discarded_events, 4);
        // Same device, new device_name: the Stereo Mix proof
        // input. Identity must change or the old Proven would
        // gate a Stereo Mix capture until periodic re-eval.
        assert_eq!(shared.apply_share_proof(3, ShareProof::Proven, now), None);
        let before = shared.share_proof_identity();
        let mut next_config = (*shared.config).clone();
        next_config
            .settings
            .audio_share_output
            .as_mut()
            .unwrap()
            .device_name = Some("Stereo Mix (Realtek)".into());
        shared.config = Arc::new(next_config);
        shared.invalidate_share_proof_if_identity_changed(&before);
        assert_eq!(shared.share_proof_generation, 4);
        assert_eq!(shared.bound_share_proof(), None);
        assert_eq!(shared.share_proof_discarded_events, 5);
        // Own-process identity (process-loopback own-tree
        // exclusion) is a proof input too.
        assert_eq!(shared.apply_share_proof(4, ShareProof::Proven, now), None);
        let before = shared.share_proof_identity();
        let mut next_config = (*shared.config).clone();
        next_config.own_process_id = Some(4242);
        shared.config = Arc::new(next_config);
        shared.invalidate_share_proof_if_identity_changed(&before);
        assert_eq!(shared.share_proof_generation, 5);
        assert_eq!(shared.bound_share_proof(), None);
        assert_eq!(shared.share_proof_discarded_events, 6);
    }

    #[test]
    fn share_spawn_failure_retries_with_capped_backoff() {
        // Regression: the old one-shot attempt key made a
        // single spawn failure (kind unresolved / thread
        // spawn failed) kill the share until an unrelated
        // config or proof flip.
        let mut retry = ShareSpawnRetry::default();
        assert!(retry.due("dev|default", 0), "first attempt immediate");
        retry.on_attempt();
        retry.on_failure(0, ShareSpawnFailureReason::KindUnresolved);
        assert!(!retry.due("dev|default", 249), "backoff holds");
        assert!(retry.due("dev|default", 250), "retry after 250 ms");
        retry.on_attempt();
        retry.on_failure(250, ShareSpawnFailureReason::KindUnresolved);
        assert!(!retry.due("dev|default", 749));
        assert!(retry.due("dev|default", 750), "backoff doubles to 500 ms");
        // Backoff caps at 5 s however long the failure lasts.
        let mut now = 750;
        let mut last_interval = 0;
        for _ in 0..10 {
            retry.on_attempt();
            retry.on_failure(now, ShareSpawnFailureReason::KindUnresolved);
            last_interval = retry.next_attempt_ms - now;
            assert!(last_interval <= 5000, "backoff capped at 5 s, got {last_interval}");
            assert!(!retry.due("dev|default", retry.next_attempt_ms - 1));
            now = retry.next_attempt_ms;
            assert!(retry.due("dev|default", now));
        }
        assert_eq!(last_interval, 5000, "backoff reaches the 5 s cap");
        assert_eq!(retry.attempts, retry.failed_attempts);
        // Establishment clears the failure run only once
        // sustained for the backoff cap; counters stay
        // cumulative. (The flap cadence itself is pinned by
        // share_spawn_established_flap_grows_backoff_until_sustained.)
        retry.on_attempt();
        retry.note_established(true, now);
        assert_eq!(retry.failures, 12, "brief establishment keeps the run");
        retry.note_established(true, now + RESPAWN_BACKOFF_CAP_MS);
        assert_eq!(retry.failures, 0, "sustained establishment clears it");
        assert!(retry.due("dev|default", now));
        assert_eq!(retry.failed_attempts + 1, retry.attempts);
        // A new designation attempts at once even mid-backoff.
        retry.on_failure(now, ShareSpawnFailureReason::KindUnresolved);
        assert!(!retry.due("dev|default", now));
        assert!(retry.due("other|default", now), "key change re-arms");
        // Reset (rebuild / not needed) too; proof return
        // re-arms the backoff only (reset_backoff).
        retry.on_failure(now, ShareSpawnFailureReason::KindUnresolved);
        retry.reset();
        assert!(retry.due("other|default", now));
        // Named shapes sum to failures; last reason retained.
        retry.on_failure(now, ShareSpawnFailureReason::ThreadFinished);
        assert_eq!(retry.kind_unresolved + retry.thread_not_started + retry.thread_finished, retry.failed_attempts);
        assert_eq!(retry.thread_finished, 1);
        assert_eq!(retry.last_failure_reason, "thread-finished");
    }

    #[test]
    fn share_kind_failure_reports_once_per_reason_episode() {
        // Regression: an unresolved share kind was
        // re-resolved on every spawn-backoff retry and each
        // retry re-emitted the error and re-counted the
        // identity refusal, unbounded. Now one report per
        // reason episode (the zombie discipline), repeats
        // aggregate, a reason change reports once carrying
        // the aggregated count, resolution success and a
        // key change end the episode, and proof-return
        // backoff reset does not.
        let captured: Arc<Mutex<Vec<serde_json::Value>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = captured.clone();
        let events: EventSink = Arc::new(move |value| sink.lock().unwrap().push(value));
        let mut retry = ShareSpawnRetry::default();
        assert!(retry.due("dev|default", 0));
        let uncoded = |message: &str| {
            CaptureKindFailure::unresolved(None, message.to_string())
        };
        for _ in 0..6 {
            retry.kind_failure(&uncoded("app output not selected"), &events);
        }
        {
            let reported = captured.lock().unwrap();
            assert_eq!(reported.len(), 1, "one report per episode: {reported:?}");
            assert_eq!(reported[0]["source"], "audio-share");
            assert_eq!(reported[0]["suppressedRepeats"], 0);
        }
        assert_eq!(retry.kind_emitted_events, 1);
        assert_eq!(retry.kind_suppressed_events, 5);
        // Proof-return backoff reset keeps the episode:
        // proof flapping must not re-emit the same failure.
        retry.reset_backoff();
        retry.kind_failure(&uncoded("app output not selected"), &events);
        assert_eq!(captured.lock().unwrap().len(), 1);
        assert_eq!(retry.kind_suppressed_events, 6);
        // Reason change reports once, carrying the count.
        retry.kind_failure(&uncoded("virtual device"), &events);
        {
            let reported = captured.lock().unwrap();
            assert_eq!(reported.len(), 2);
            assert_eq!(reported[1]["suppressedRepeats"], 6);
        }
        // Resolution success ends the episode.
        retry.kind_resolved();
        retry.kind_failure(&uncoded("virtual device"), &events);
        assert_eq!(captured.lock().unwrap().len(), 3);
        // A key change (re-designation) ends it too.
        assert!(retry.due("other|default", 0));
        retry.kind_failure(&uncoded("virtual device"), &events);
        let reported = captured.lock().unwrap();
        assert_eq!(reported.len(), 4, "new designation reports afresh");
        assert_eq!(reported[3]["suppressedRepeats"], 0);
        assert_eq!(retry.kind_emitted_events, 4);
    }

    #[test]
    fn share_spawn_established_flap_grows_backoff_until_sustained() {
        // Regression: on_success cleared the spawn backoff
        // the first tick the capture was established, so
        // established -> finished flapping respawned at the
        // 250 ms floor forever. Now brief establishment
        // keeps the entry and the backoff grows
        // 250 -> 500 -> 1000 ms; only establishment
        // sustained for the 5 s cap clears it.
        let mut retry = ShareSpawnRetry::default();
        assert!(retry.due("dev|default", 0));
        retry.on_attempt();
        retry.on_failure(0, ShareSpawnFailureReason::ThreadFinished);
        assert_eq!(retry.next_attempt_ms, 250);
        // Spawned at 250, established briefly, finished at
        // 400: the failure records on top, backoff 500 ms.
        retry.note_established(true, 300);
        retry.note_established(false, 400);
        retry.on_attempt();
        retry.on_failure(400, ShareSpawnFailureReason::ThreadFinished);
        assert_eq!(retry.next_attempt_ms, 900, "flap grows to 500 ms");
        // Again: established blip, finished, backoff 1000 ms.
        retry.note_established(true, 950);
        retry.note_established(false, 1_000);
        retry.on_attempt();
        retry.on_failure(1_000, ShareSpawnFailureReason::ThreadFinished);
        assert_eq!(retry.next_attempt_ms, 2_000, "flap grows to 1000 ms");
        // Sustained establishment: one ms short keeps the
        // run, the full cap clears it.
        retry.note_established(true, 2_000);
        retry.note_established(true, 2_000 + RESPAWN_BACKOFF_CAP_MS - 1);
        assert_eq!(retry.failures, 3, "one ms short still keeps it");
        retry.note_established(true, 2_000 + RESPAWN_BACKOFF_CAP_MS);
        assert_eq!(retry.failures, 0, "sustained establishment clears it");
        assert!(retry.due("dev|default", 2_000 + RESPAWN_BACKOFF_CAP_MS));
    }

    #[test]
    fn share_refusal_parks_until_key_moves_on() {
        // Regression: a share capture ending in an identity
        // refusal was retired and respawned on the backoff,
        // re-refusing (and re-emitting / re-counting) the
        // same designation forever. It parks under its key
        // instead, like mic/additional refusals.
        use capture::TerminalCause;
        let park = share_finished_disposition(
            TerminalCause::Refusal,
            true,
            true,
            None,
            "dev|default",
        );
        assert_eq!(park, ShareFinishedDisposition::ParkRefusal);
        assert_eq!(
            share_finished_disposition(
                TerminalCause::Refusal,
                true,
                true,
                Some("dev|default"),
                "dev|default"
            ),
            ShareFinishedDisposition::AlreadyParked,
            "parked ticks neither re-count nor respawn"
        );
        assert_eq!(
            share_finished_disposition(
                TerminalCause::Refusal,
                true,
                true,
                Some("dev|default"),
                "other|default"
            ),
            ShareFinishedDisposition::RetireOnly,
            "key change retires the park so the new designation spawns"
        );
        // Zombie / panic finishes still retry on the backoff.
        assert_eq!(
            share_finished_disposition(TerminalCause::Zombie, true, true, None, "dev|default"),
            ShareFinishedDisposition::RetireRetry
        );
        // Not needed / not proven: retire only, no retry.
        assert_eq!(
            share_finished_disposition(TerminalCause::Zombie, false, true, None, "dev|default"),
            ShareFinishedDisposition::RetireOnly
        );
        assert_eq!(
            share_finished_disposition(TerminalCause::Refusal, true, false, None, "dev|default"),
            ShareFinishedDisposition::RetireOnly
        );
    }

    #[test]
    fn process_failure_flap_grows_cooldown_and_reports_once_per_episode() {
        // Regression: one successful block cleared the
        // process() failure run, so fail -> cooldown -> one
        // good block -> fail flapping stayed at the 1 s
        // cooldown floor, never rebuilt, and re-emitted
        // load-failed every cycle.
        let mut state = ProcessFailureState::default();
        assert_eq!(state.note_failure(), Some(0), "first failure reports");
        assert_eq!(state.cooldown_blocks, 200, "1 s cooldown");
        // Brief success does not clear the run.
        state.note_success();
        assert_eq!(state.note_failure(), None, "same episode aggregates");
        assert_eq!(state.failures, 2);
        assert_eq!(state.cooldown_blocks, 400, "flap grows the cooldown");
        state.note_success();
        assert_eq!(state.note_failure(), None);
        assert_eq!(state.cooldown_blocks, 800);
        state.note_success();
        assert_eq!(state.note_failure(), None);
        assert!(!state.needs_rebuild);
        // Fifth failure crosses the rebuild threshold: that
        // reason change reports, carrying suppressed repeats.
        state.note_success();
        assert_eq!(state.note_failure(), Some(3));
        assert!(state.needs_rebuild, "flap still reaches rebuild");
        // Sustained success clears the run and the episode.
        let mut state = ProcessFailureState::default();
        assert_eq!(state.note_failure(), Some(0));
        for _ in 0..PROCESS_SUCCESS_CLEAR_BLOCKS - 1 {
            state.note_success();
        }
        assert_eq!(state.failures, 1, "one block short keeps the run");
        state.note_success();
        assert_eq!(state.failures, 0, "sustained success clears it");
        assert_eq!(state.note_failure(), Some(0), "new episode reports");
        assert_eq!(state.cooldown_blocks, 200, "cooldown back at the floor");
    }

    #[cfg(not(windows))]
    #[test]
    fn reused_instance_keeps_process_failure_discipline_across_rebuild() {
        // Regression (06 re-audit of 51be0666): rebuild_chain
        // reused the live instance but built the new slot from
        // the default base, so a reorder / unrelated rebuild
        // instantly cleared the failure run, cooldown and
        // report episode of the SAME instance -- the flap
        // discipline note_success enforces was bypassed by
        // rebuilding the chain around it. Only a freshly
        // loaded instance starts clean.
        let mut config = EngineConfig::default();
        config.slots = vec![slot("ext")];
        let signature = slot_signature(&config.slots[0]);
        let events: EventSink = Arc::new(|_| {});
        let old = vec![ChainSlot {
            slot_id: "ext".into(),
            signature: signature.clone(),
            bypassed: false,
            plugin: Some(LoadedPlugin::dummy_for_test()),
            builtin: None,
            builtin_processor: None,
            failed: true,
            fault: true,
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
            process_failure: ProcessFailureState {
                failures: 3,
                cooldown_blocks: 800,
                needs_rebuild: false,
                success_blocks: 10,
                reported: true,
                rebuild_reported: false,
                suppressed_repeats: 2,
            },
            plugin_fade: None,
        }];
        let mut rebuilt = rebuild_chain(
            &config,
            &config.slots,
            config::TRACK_INSERT_CAPACITY,
            "voice",
            true,
            None,
            &events,
            old,
            &mut HashMap::new(),
        );
        assert_eq!(rebuilt.len(), 1);
        let slot = &mut rebuilt[0];
        assert!(slot.plugin.is_some(), "same instance reused");
        assert!(slot.failed && slot.fault, "fault silence survives the rebuild");
        assert_eq!(slot.process_failure.failures, 3, "failure run not cleared");
        assert_eq!(slot.process_failure.cooldown_blocks, 800, "cooldown not cleared");
        assert!(slot.process_failure.reported, "report episode not cleared");
        assert_eq!(slot.process_failure.suppressed_repeats, 2);
        // The carried-over run still clears only on sustained
        // success: 10 banked + 989 = one block short.
        for _ in 0..PROCESS_SUCCESS_CLEAR_BLOCKS - 11 {
            slot.process_failure.note_success();
        }
        assert_eq!(slot.process_failure.failures, 3, "one block short keeps the run");
        slot.process_failure.note_success();
        assert_eq!(slot.process_failure.failures, 0, "sustained success clears it");
        // A freshly preloaded instance starts clean.
        let mut preloaded: HashMap<String, (String, LoadedPlugin)> = [(
            preload_key("voice", "ext"),
            (signature, LoadedPlugin::dummy_for_test()),
        )]
        .into_iter()
        .collect();
        let rebuilt = rebuild_chain(
            &config,
            &config.slots,
            config::TRACK_INSERT_CAPACITY,
            "voice",
            true,
            None,
            &events,
            Vec::new(),
            &mut preloaded,
        );
        assert!(rebuilt[0].plugin.is_some());
        assert!(!rebuilt[0].failed && !rebuilt[0].fault);
        assert_eq!(rebuilt[0].process_failure.failures, 0);
        assert_eq!(rebuilt[0].process_failure.cooldown_blocks, 0);
    }

    #[test]
    fn mic_replacement_withheld_until_retiring_join_proven() {
        // Old mic thread wedged: replacement stays pending
        // (named no-send), spawn_pending spawns nothing.
        // After the join is reaped, the replacement spawns.
        let (old_handle, release) = CaptureHandle::for_test(false);
        let mut captures = Captures {
            retiring_other: vec![(old_handle, 0, "voice-mic".to_string())],
            pending_mic: true,
            ..Default::default()
        };
        let events: EventSink = Arc::new(|_| {});
        let ring = Arc::new(Ring::new(CAPTURE_RING_CAPACITY_FRAMES));
        assert!(captures.retiring_unfinished("voice-mic"));
        assert_eq!(captures.retiring_no_send_sources(), vec!["voice-mic"]);
        assert!(captures.spawn_pending(&events, &ring, &None).is_empty());
        assert!(captures.mic.is_none(), "no spawn beside retiring mic");
        release.store(true, Ordering::SeqCst);
        while !captures.retiring_other[0].0.is_finished() {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        captures.reap_retiring();
        assert_eq!(captures.spawn_pending(&events, &ring, &None), vec!["voice-mic"]);
        assert!(captures.mic.is_some());
        assert!(captures.retiring_no_send_sources().is_empty());
        if let Some(handle) = captures.mic.take() {
            handle.request_stop();
            handle.reap();
        }
    }

    #[test]
    fn terminal_zombie_mic_and_additional_reap_and_respawn() {
        // Finished zombie mic + additional: reaped (join
        // counted) and respawned under the same selection
        // instead of parking no-input/no-send. An identity
        // refusal beside them stays parked until reselect.
        let events: EventSink = Arc::new(|_| {});
        let mut mic_ring = Arc::new(Ring::new(CAPTURE_RING_CAPACITY_FRAMES));
        mic_ring.set_terminal(capture::TerminalCause::Zombie);
        let (mic_handle, _) = CaptureHandle::for_test(true);
        let add_ring = Arc::new(Ring::new(CAPTURE_RING_CAPACITY_FRAMES));
        add_ring.set_terminal(capture::TerminalCause::Zombie);
        let (add_handle, _) = CaptureHandle::for_test(true);
        let refusal_ring = Arc::new(Ring::new(CAPTURE_RING_CAPACITY_FRAMES));
        refusal_ring.set_terminal(capture::TerminalCause::Refusal);
        let (refusal_handle, _) = CaptureHandle::for_test(true);
        for handle in [&mic_handle, &add_handle, &refusal_handle] {
            while !handle.is_finished() {
                std::thread::sleep(std::time::Duration::from_millis(1));
            }
        }
        let mut captures = Captures {
            mic: Some(mic_handle),
            mixer_inputs: vec![
                ("additional".to_string(), Some(add_handle), add_ring, true),
                (
                    "refused".to_string(),
                    Some(refusal_handle),
                    refusal_ring,
                    false,
                ),
            ],
            ..Default::default()
        };
        let kind = |_: &str| {
            Ok(CaptureKind::Endpoint {
                device_id: None,
                channel_pair_start: 0,
            })
        };
        let spawned = captures.respawn_terminal_zombies(
            10_000,
            true,
            &mut mic_ring,
            &None,
            &events,
            &kind,
        );
        assert_eq!(spawned, vec!["voice-mic", "additional"]);
        assert!(captures.mic.is_some(), "mic respawned, not parked");
        assert!(
            captures.mixer_inputs[0].1.is_some(),
            "additional respawned, not parked"
        );
        assert!(
            captures.mixer_inputs[1].1.is_some(),
            "refusal handle untouched (parked until reselect)"
        );
        assert_eq!(
            captures.retiring_reaped_events, 2,
            "both zombie joins counted"
        );
        // Repeat zombie before establishment backs off: the
        // next respawn waits out the 250 ms floor.
        if let Some(handle) = captures.mic.take() {
            handle.request_stop();
            handle.reap();
        }
        mic_ring.set_terminal(capture::TerminalCause::Zombie);
        let (again, _) = CaptureHandle::for_test(true);
        while !again.is_finished() {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        captures.mic = Some(again);
        assert!(captures
            .respawn_terminal_zombies(10_100, true, &mut mic_ring, &None, &events, &kind)
            .is_empty());
        assert_eq!(
            captures
                .respawn_terminal_zombies(10_250, true, &mut mic_ring, &None, &events, &kind),
            vec!["voice-mic"]
        );
        // Establishment clears the backoff entry only once
        // sustained for the full clear window: a brief
        // established observation keeps it (flapping must
        // not restart as a first attempt).
        if let Some(handle) = captures.mic.take() {
            handle.request_stop();
            handle.reap();
        }
        let (live, release) = CaptureHandle::for_test(false);
        mic_ring.set_activity(capture::CaptureActivity::Opened);
        captures.mic = Some(live);
        captures.respawn_terminal_zombies(20_000, true, &mut mic_ring, &None, &events, &kind);
        assert!(
            captures.zombie_respawn.contains_key("voice-mic"),
            "brief establishment does not clear the backoff"
        );
        captures.respawn_terminal_zombies(
            20_000 + ZOMBIE_ESTABLISHED_CLEAR_MS - 1,
            true,
            &mut mic_ring,
            &None,
            &events,
            &kind,
        );
        assert!(
            captures.zombie_respawn.contains_key("voice-mic"),
            "one ms short of the sustain window still keeps it"
        );
        captures.respawn_terminal_zombies(
            20_000 + ZOMBIE_ESTABLISHED_CLEAR_MS,
            true,
            &mut mic_ring,
            &None,
            &events,
            &kind,
        );
        assert!(
            !captures.zombie_respawn.contains_key("voice-mic"),
            "sustained establishment clears the backoff"
        );
        release.store(true, Ordering::SeqCst);
        if let Some(handle) = captures.mic.take() {
            handle.reap();
        }
        for (_, handle, _, _) in captures.mixer_inputs.drain(..) {
            if let Some(handle) = handle {
                handle.request_stop();
                handle.reap();
            }
        }
    }

    #[test]
    fn process_loopback_kind_carries_validated_identity_material() {
        // The capture thread's snapshot must re-check against
        // what validation proved, so resolve propagates the
        // saved expected name and the validated row's
        // creation/start time into the kind (both the mixer
        // additional input and the designated audio-share
        // output resolve through this same function). Without
        // the propagation a pid reused between validation and
        // snapshot was adopted as the legitimate identity.
        let mut config = EngineConfig::default();
        config.own_process_id = Some(100);
        let input = config::CaptureInputConfig {
            source_id: "additional".into(),
            input_kind: "wasapi-process-loopback".into(),
            input_group: Some("process-loopback".into()),
            device_id: None,
            target_process_id: Some(200),
            target_process_name: Some("DAW.exe".into()),
            channel_pair_start: Some(0),
            device_name: None,
        };
        let processes = vec![
            config::ProcessInfo {
                pid: 100,
                parent_pid: 1,
                name: "Fluxer.exe".into(),
                aliases: Vec::new(),
                creation_time: Some(111),
            },
            config::ProcessInfo {
                pid: 200,
                parent_pid: 1,
                name: "DAW.exe".into(),
                aliases: Vec::new(),
                creation_time: Some(12_345),
            },
        ];
        assert_eq!(
            resolve_capture_kind(&input, &config, &processes),
            Ok(CaptureKind::ProcessLoopback {
                target_process_id: 200,
                expected_process_name: Some("DAW.exe".into()),
                expected_creation_time: Some(12_345),
            })
        );
        // A row without creation material (platform table did
        // not carry it) propagates None; the snapshot then
        // gates on the expected name alone, never bare pid.
        let mut processes = processes;
        processes[1].creation_time = None;
        assert_eq!(
            resolve_capture_kind(&input, &config, &processes),
            Ok(CaptureKind::ProcessLoopback {
                target_process_id: 200,
                expected_process_name: Some("DAW.exe".into()),
                expected_creation_time: None,
            })
        );
    }

    #[test]
    fn terminal_zombie_reresolve_failure_reports_once_per_reason_episode() {
        // Regression: an unresolved additional kind was
        // re-resolved on every backoff retry and each retry
        // re-emitted the error event and re-counted the
        // identity refusal, unbounded (the 5 s backoff cap
        // still repeats forever). Now one report per reason
        // episode, same-reason repeats aggregated, a reason
        // change reports once carrying the aggregated count,
        // and resolution success ends the episode. The
        // normal rebuild path still reports every failure.
        let captured: Arc<Mutex<Vec<serde_json::Value>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = captured.clone();
        let events: EventSink = Arc::new(move |value| sink.lock().unwrap().push(value));
        let stage_events = |captured: &Arc<Mutex<Vec<serde_json::Value>>>| {
            captured
                .lock()
                .unwrap()
                .iter()
                .filter(|event| event.get("stage").is_some())
                .cloned()
                .collect::<Vec<_>>()
        };
        // target-name-missing / -mismatch are recorded only
        // through capture_kind_for / the episode gate, so
        // their global counters are exact deltas here.
        let refusals_before = capture::identity_refusal_stats();
        let add_ring = Arc::new(Ring::new(CAPTURE_RING_CAPACITY_FRAMES));
        add_ring.set_terminal(capture::TerminalCause::Zombie);
        let (add_handle, _) = CaptureHandle::for_test(true);
        while !add_handle.is_finished() {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        let mut captures = Captures {
            mixer_inputs: vec![("additional".to_string(), Some(add_handle), add_ring, true)],
            ..Default::default()
        };
        let mut mic_ring = Arc::new(Ring::new(CAPTURE_RING_CAPACITY_FRAMES));
        let calls = Arc::new(AtomicU64::new(0));
        let failing = |stage: &'static str| {
            let calls = calls.clone();
            move |_: &str| {
                calls.fetch_add(1, Ordering::SeqCst);
                Err(CaptureKindFailure::unresolved(
                    Some(stage),
                    format!("refused: {stage}"),
                ))
            }
        };
        let missing = failing("target-name-missing");
        // First failure reports; a not-yet-due tick does not
        // even re-resolve.
        assert!(captures
            .respawn_terminal_zombies(10_000, false, &mut mic_ring, &None, &events, &missing)
            .is_empty());
        assert!(captures
            .respawn_terminal_zombies(10_100, false, &mut mic_ring, &None, &events, &missing)
            .is_empty());
        assert_eq!(calls.load(Ordering::SeqCst), 1, "backoff holds re-resolution");
        // Same reason on the whole backoff cadence (250 ms
        // doubling to the 5 s cap): no further report, no
        // further identity-refusal count, repeats aggregate.
        for now_ms in [10_250, 10_750, 11_750, 13_750, 17_750] {
            assert!(captures
                .respawn_terminal_zombies(now_ms, false, &mut mic_ring, &None, &events, &missing)
                .is_empty());
        }
        let reported = stage_events(&captured);
        assert_eq!(reported.len(), 1, "one report per reason episode: {reported:?}");
        assert_eq!(reported[0]["stage"], "target-name-missing");
        assert_eq!(reported[0]["suppressedRepeats"], 0);
        assert_eq!(captures.zombie_reresolve_emitted_events, 1);
        assert_eq!(captures.zombie_reresolve_suppressed_events, 5);
        let refusals = capture::identity_refusal_stats();
        assert_eq!(
            refusals.by_kind[6] - refusals_before.by_kind[6],
            1,
            "identity refusal counted once per episode, not per retry"
        );
        assert_eq!(refusals.by_kind[5], refusals_before.by_kind[5]);
        // Reason change reports once, carrying the aggregated
        // suppressed count; its own repeats then aggregate.
        let mismatch = failing("target-name-mismatch");
        assert!(captures
            .respawn_terminal_zombies(22_750, false, &mut mic_ring, &None, &events, &mismatch)
            .is_empty());
        assert!(captures
            .respawn_terminal_zombies(27_750, false, &mut mic_ring, &None, &events, &mismatch)
            .is_empty());
        let reported = stage_events(&captured);
        assert_eq!(reported.len(), 2, "reason change reports once: {reported:?}");
        assert_eq!(reported[1]["stage"], "target-name-mismatch");
        assert_eq!(reported[1]["suppressedRepeats"], 5);
        assert_eq!(captures.zombie_reresolve_emitted_events, 2);
        assert_eq!(captures.zombie_reresolve_suppressed_events, 6);
        assert_eq!(
            capture::identity_refusal_stats().by_kind[5] - refusals_before.by_kind[5],
            1
        );
        // Resolution success ends the episode and respawns.
        let ok = |_: &str| {
            Ok(CaptureKind::Endpoint {
                device_id: None,
                channel_pair_start: 0,
            })
        };
        assert_eq!(
            captures.respawn_terminal_zombies(32_750, false, &mut mic_ring, &None, &events, &ok),
            vec!["additional"]
        );
        assert!(
            captures.zombie_reresolve_episodes.is_empty(),
            "resolution success ends the episode"
        );
        // The same reason failing again after success is a
        // new episode and reports afresh.
        if let Some(handle) = captures.mixer_inputs[0].1.take() {
            handle.request_stop();
            handle.reap();
        }
        captures.mixer_inputs[0]
            .2
            .set_terminal(capture::TerminalCause::Zombie);
        let (again, _) = CaptureHandle::for_test(true);
        while !again.is_finished() {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        captures.mixer_inputs[0].1 = Some(again);
        assert!(captures
            .respawn_terminal_zombies(37_750, false, &mut mic_ring, &None, &events, &mismatch)
            .is_empty());
        let reported = stage_events(&captured);
        assert_eq!(reported.len(), 3, "new episode reports afresh: {reported:?}");
        assert_eq!(reported[2]["suppressedRepeats"], 0);
        assert_eq!(
            capture::identity_refusal_stats().by_kind[5] - refusals_before.by_kind[5],
            2
        );
        // Normal rebuild path unchanged: capture_kind_for
        // reports (and counts) every failure, no thinning.
        let mut config = EngineConfig::default();
        config.own_process_id = Some(424_242);
        let input = config::CaptureInputConfig {
            source_id: "additional".into(),
            input_kind: "wasapi-process-loopback".into(),
            input_group: Some("process-loopback".into()),
            device_id: None,
            target_process_id: Some(424_243),
            target_process_name: None,
            channel_pair_start: Some(0),
            device_name: None,
        };
        let processes = vec![config::ProcessInfo {
            pid: 424_243,
            parent_pid: 1,
            name: "app".into(),
            aliases: Vec::new(),
            creation_time: None,
        }];
        for _ in 0..2 {
            assert!(capture_kind_for(&input, &config, &events, &processes, "additional").is_none());
        }
        assert_eq!(
            stage_events(&captured).len(),
            5,
            "rebuild path emits every failure"
        );
        assert_eq!(
            capture::identity_refusal_stats().by_kind[6] - refusals_before.by_kind[6],
            3,
            "rebuild path counts every identity refusal"
        );
        for (_, handle, _, _) in captures.mixer_inputs.drain(..) {
            if let Some(handle) = handle {
                handle.request_stop();
                handle.reap();
            }
        }
    }

    #[test]
    fn zombie_reresolve_gate_aggregates_uncoded_and_ignores_not_needed() {
        // Uncoded failures key their episode on the message;
        // an identity refusal keys on its stage alone (own-
        // message variants are one reason); a source no
        // longer needed reports nothing and neither starts
        // nor ends an episode.
        let captured: Arc<Mutex<Vec<serde_json::Value>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = captured.clone();
        let events: EventSink = Arc::new(move |value| sink.lock().unwrap().push(value));
        let mut captures = Captures::default();
        let uncoded = |message: &str| {
            CaptureKindFailure::unresolved(None, message.to_string())
        };
        captures.zombie_reresolve_failure("additional", &uncoded("virtual device"), &events);
        captures.zombie_reresolve_failure("additional", &uncoded("virtual device"), &events);
        captures.zombie_reresolve_failure("additional", &CaptureKindFailure::not_needed(), &events);
        captures.zombie_reresolve_failure("additional", &uncoded("virtual device"), &events);
        {
            let reported = captured.lock().unwrap();
            assert_eq!(reported.len(), 1, "same message aggregates: {reported:?}");
            assert!(reported[0].get("stage").is_none(), "uncoded stays uncoded");
        }
        assert_eq!(captures.zombie_reresolve_suppressed_events, 2);
        captures.zombie_reresolve_failure("additional", &uncoded("no app selected"), &events);
        let coded = |message: &str| {
            CaptureKindFailure::unresolved(
                Some("target-not-selected"),
                message.to_string(),
            )
        };
        captures.zombie_reresolve_failure("additional", &coded("self"), &events);
        captures.zombie_reresolve_failure("additional", &coded("child process"), &events);
        let reported = captured.lock().unwrap();
        assert_eq!(reported.len(), 3, "reason changes report once: {reported:?}");
        assert_eq!(reported[1]["suppressedRepeats"], 2);
        assert_eq!(reported[2]["stage"], "target-not-selected");
        assert_eq!(captures.zombie_reresolve_emitted_events, 3);
        assert_eq!(captures.zombie_reresolve_suppressed_events, 3);
        // Episodes are per source: another source failing
        // with the open reason still reports its own.
        drop(reported);
        captures.zombie_reresolve_failure("other", &coded("self"), &events);
        assert_eq!(captured.lock().unwrap().len(), 4);
    }

    #[test]
    fn terminal_zombie_established_flap_grows_backoff_until_sustained() {
        // Regression: establishment cleared the respawn
        // backoff instantly, so established -> zombie
        // flapping respawned at once forever as a "first"
        // attempt. Now only establishment sustained for the
        // clear window (the backoff cap: outliving the
        // longest retry interval) clears it; a zombie
        // before that records on top and the backoff grows.
        assert_eq!(ZOMBIE_ESTABLISHED_CLEAR_MS, RESPAWN_BACKOFF_CAP_MS);
        let events: EventSink = Arc::new(|_| {});
        let kind = |_: &str| {
            Ok(CaptureKind::Endpoint {
                device_id: None,
                channel_pair_start: 0,
            })
        };
        let zombie_mic = |captures: &mut Captures, mic_ring: &Arc<Ring>| {
            if let Some(handle) = captures.mic.take() {
                handle.request_stop();
                handle.reap();
            }
            mic_ring.set_terminal(capture::TerminalCause::Zombie);
            let (handle, _) = CaptureHandle::for_test(true);
            while !handle.is_finished() {
                std::thread::sleep(std::time::Duration::from_millis(1));
            }
            captures.mic = Some(handle);
        };
        let established_mic = |captures: &mut Captures, mic_ring: &Arc<Ring>| {
            if let Some(handle) = captures.mic.take() {
                handle.request_stop();
                handle.reap();
            }
            mic_ring.set_activity(capture::CaptureActivity::Opened);
            let (handle, release) = CaptureHandle::for_test(false);
            captures.mic = Some(handle);
            release
        };
        let mut captures = Captures::default();
        let mut mic_ring = Arc::new(Ring::new(CAPTURE_RING_CAPACITY_FRAMES));
        zombie_mic(&mut captures, &mic_ring);
        assert_eq!(
            captures.respawn_terminal_zombies(10_000, true, &mut mic_ring, &None, &events, &kind),
            vec!["voice-mic"],
            "first zombie respawns at once"
        );
        assert_eq!(captures.zombie_respawn.get("voice-mic"), Some(&(1, 10_250)));
        // Established blip, then zombie again before the
        // sustain window: backoff kept and grown, not reset.
        let release = established_mic(&mut captures, &mic_ring);
        assert!(captures
            .respawn_terminal_zombies(10_100, true, &mut mic_ring, &None, &events, &kind)
            .is_empty());
        assert_eq!(
            captures.zombie_respawn.get("voice-mic"),
            Some(&(1, 10_250)),
            "brief establishment does not clear the backoff"
        );
        release.store(true, Ordering::SeqCst);
        zombie_mic(&mut captures, &mic_ring);
        assert_eq!(
            captures.respawn_terminal_zombies(10_250, true, &mut mic_ring, &None, &events, &kind),
            vec!["voice-mic"]
        );
        assert_eq!(
            captures.zombie_respawn.get("voice-mic"),
            Some(&(2, 10_750)),
            "flap grows the backoff to 500 ms"
        );
        // Flap again: grows to 1 s.
        let release = established_mic(&mut captures, &mic_ring);
        assert!(captures
            .respawn_terminal_zombies(10_300, true, &mut mic_ring, &None, &events, &kind)
            .is_empty());
        release.store(true, Ordering::SeqCst);
        zombie_mic(&mut captures, &mic_ring);
        assert_eq!(
            captures.respawn_terminal_zombies(10_750, true, &mut mic_ring, &None, &events, &kind),
            vec!["voice-mic"]
        );
        assert_eq!(
            captures.zombie_respawn.get("voice-mic"),
            Some(&(3, 11_750)),
            "repeated flap keeps growing the backoff"
        );
        // Sustained establishment clears it: kept one ms
        // short of the window, cleared at the window, and
        // the next zombie is a first attempt again.
        let release = established_mic(&mut captures, &mic_ring);
        assert!(captures
            .respawn_terminal_zombies(11_000, true, &mut mic_ring, &None, &events, &kind)
            .is_empty());
        assert!(captures
            .respawn_terminal_zombies(
                11_000 + ZOMBIE_ESTABLISHED_CLEAR_MS - 1,
                true,
                &mut mic_ring,
                &None,
                &events,
                &kind
            )
            .is_empty());
        assert!(
            captures.zombie_respawn.contains_key("voice-mic"),
            "one ms short of sustained still keeps the backoff"
        );
        assert!(captures
            .respawn_terminal_zombies(
                11_000 + ZOMBIE_ESTABLISHED_CLEAR_MS,
                true,
                &mut mic_ring,
                &None,
                &events,
                &kind
            )
            .is_empty());
        assert!(
            !captures.zombie_respawn.contains_key("voice-mic"),
            "sustained establishment clears the backoff"
        );
        release.store(true, Ordering::SeqCst);
        zombie_mic(&mut captures, &mic_ring);
        assert_eq!(
            captures.respawn_terminal_zombies(
                11_000 + ZOMBIE_ESTABLISHED_CLEAR_MS,
                true,
                &mut mic_ring,
                &None,
                &events,
                &kind
            ),
            vec!["voice-mic"],
            "zombie after sustained establishment respawns at once"
        );
        assert_eq!(
            captures.zombie_respawn.get("voice-mic"),
            Some(&(1, 11_000 + ZOMBIE_ESTABLISHED_CLEAR_MS + 250))
        );
        if let Some(handle) = captures.mic.take() {
            handle.request_stop();
            handle.reap();
        }
    }

    #[test]
    fn retiring_captures_reap_by_join_and_report_pending_age() {
        // Proof-loss share stop + mic rebuild stop: neither
        // counts as stopped until its thread actually ends
        // and is joined; pending age measures the wedge.
        let (share_handle, share_release) = CaptureHandle::for_test(false);
        let (mic_handle, mic_release) = CaptureHandle::for_test(false);
        let mut captures = Captures {
            mic: None,
            mixer_inputs: Vec::new(),
            audio_share: None,
            retiring_share: vec![(share_handle, true, 1_000)],
            retiring_other: vec![(mic_handle, 900, "voice-mic".to_string())],
            retiring_reaped_events: 0,
            generation: 0,
            ..Default::default()
        };
        assert_eq!(captures.retiring_count(), 2);
        assert_eq!(captures.share_stop_pending_ms(3_500), Some(2_500));
        // Oldest pending across share + mic names the mic
        // stop (requested earlier), not just the share one.
        assert_eq!(
            captures.oldest_retiring_pending(3_500),
            Some((2_600, "voice-mic".to_string()))
        );
        // Overdue stops are listed per source, not oldest
        // only: both wedged stops pass a 2 s deadline at
        // 3_500, and neither does before it.
        let mut overdue = captures.overdue_retiring_pending(3_500, 2_000);
        overdue.sort();
        assert_eq!(
            overdue,
            vec![
                (2_500, "audio-share".to_string()),
                (2_600, "voice-mic".to_string()),
            ]
        );
        assert!(captures.overdue_retiring_pending(2_900, 2_000).is_empty());
        assert!(captures.share_capture_live());
        assert!(captures.share_capture_stopping());
        assert_eq!(captures.reap_retiring(), 0, "no join, no stop proof");
        assert_eq!(captures.retiring_reaped_events, 0);
        // Share thread ends: reap joins it and only then
        // counts the proof stop; mic still retiring.
        share_release.store(true, Ordering::SeqCst);
        while captures.retiring_share[0].0.is_finished() == false {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        assert_eq!(captures.reap_retiring(), 1);
        assert_eq!(captures.retiring_reaped_events, 1);
        assert_eq!(captures.share_stop_pending_ms(3_500), None);
        assert_eq!(
            captures.oldest_retiring_pending(3_500),
            Some((2_600, "voice-mic".to_string()))
        );
        assert!(!captures.share_capture_live());
        assert_eq!(captures.retiring_count(), 1);
        mic_release.store(true, Ordering::SeqCst);
        while captures.retiring_other[0].0.is_finished() == false {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        assert_eq!(captures.reap_retiring(), 0);
        assert_eq!(captures.retiring_reaped_events, 2);
        assert_eq!(captures.retiring_count(), 0);
        // A rebuild observed in the same tick as proof loss
        // (stop_all with proof_stop) and a capture that
        // finished on its own (retire + reap) both reach the
        // proof-stop counter at join, not neither.
        let (rebuild_handle, _) = CaptureHandle::for_test(true);
        while !rebuild_handle.is_finished() {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        captures.audio_share = Some((
            rebuild_handle,
            Arc::new(Ring::new(CAPTURE_RING_CAPACITY_FRAMES)),
        ));
        captures.stop_all(true, 4_000);
        assert_eq!(captures.reap_retiring(), 1);
        assert_eq!(captures.retiring_reaped_events, 3);
        let (finished_handle, _) = CaptureHandle::for_test(true);
        while !finished_handle.is_finished() {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        captures.audio_share = Some((
            finished_handle,
            Arc::new(Ring::new(CAPTURE_RING_CAPACITY_FRAMES)),
        ));
        captures.retire_share(true, 4_100);
        assert_eq!(captures.reap_retiring(), 1);
        assert_eq!(captures.retiring_reaped_events, 4);
        // A spawn-failed handle never ran: reaping it proves
        // no stop and must not reach either counter.
        captures
            .retiring_other
            .push((CaptureHandle::for_test_not_started(), 4_200, "voice-mic".to_string()));
        captures
            .retiring_share
            .push((CaptureHandle::for_test_not_started(), true, 4_200));
        assert_eq!(captures.reap_retiring(), 0);
        assert_eq!(captures.retiring_reaped_events, 4);
        assert_eq!(captures.retiring_count(), 0);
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
                process_failure: ProcessFailureState::default(),
                plugin_fade: None,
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

    #[test]
    fn command_line_reader_survives_non_utf8_and_oversized_lines() {
        // Non-UTF-8 must come back as a (lossy) line the caller
        // rejects as invalid JSON, not as EOF that ends the loop.
        let data: &[u8] = b"\xff\xfe binary\n{\"type\":\"ping\"}\npartial";
        let mut reader = std::io::BufReader::new(data);
        let mut buf = Vec::new();
        assert_eq!(read_command_line(&mut reader, &mut buf, 1024).unwrap(), Some(false));
        assert!(serde_json::from_str::<serde_json::Value>(
            String::from_utf8_lossy(&buf).trim()
        )
        .is_err());
        assert_eq!(read_command_line(&mut reader, &mut buf, 1024).unwrap(), Some(false));
        assert_eq!(String::from_utf8_lossy(&buf).trim(), "{\"type\":\"ping\"}");
        // Partial final line at EOF still counts; then real EOF.
        assert_eq!(read_command_line(&mut reader, &mut buf, 1024).unwrap(), Some(false));
        assert_eq!(String::from_utf8_lossy(&buf).trim(), "partial");
        assert_eq!(read_command_line(&mut reader, &mut buf, 1024).unwrap(), None);
        // Oversized line is drained to its newline; the next
        // command is read intact and memory stays bounded.
        let mut flood = vec![b'x'; 5000];
        flood.extend_from_slice(b"\n{\"type\":\"ping\"}\n");
        let mut reader = std::io::BufReader::new(&flood[..]);
        assert_eq!(read_command_line(&mut reader, &mut buf, 1024).unwrap(), Some(true));
        assert!(buf.is_empty());
        assert_eq!(read_command_line(&mut reader, &mut buf, 1024).unwrap(), Some(false));
        assert_eq!(String::from_utf8_lossy(&buf).trim(), "{\"type\":\"ping\"}");
    }

    #[test]
    fn editor_load_attempts_bounded_and_configured_never_evicted() {
        use std::collections::HashSet;
        let none: HashSet<String> = HashSet::new();
        // Production shape: 48 configured signatures latched
        // first (oldest), then a long session swaps 2,000 stale
        // plug-ins through. The latch stays at capacity, every
        // configured signature survives, and evictions are
        // counted, not silent.
        let mut attempts = EditorLoadAttempts::new(EDITOR_LOAD_ATTEMPT_CAPACITY);
        let configured: HashSet<String> =
            (0..48).map(|i| format!("configured-{i}|C")).collect();
        for signature in &configured {
            attempts.insert(signature.clone(), &configured);
        }
        for i in 0..2000 {
            attempts.insert(format!("stale-{i}|C"), &configured);
        }
        assert_eq!(attempts.len(), EDITOR_LOAD_ATTEMPT_CAPACITY);
        assert_eq!(attempts.evictions, 48 + 2000 - EDITOR_LOAD_ATTEMPT_CAPACITY as u64);
        for signature in &configured {
            assert!(attempts.contains(signature), "configured {signature} un-latched");
        }
        // Oldest stale went first; the newest stale is latched.
        assert!(!attempts.contains("stale-0|C"));
        assert!(attempts.contains("stale-1999|C"));

        // Explicit editor request still clears exactly its own
        // latch (manual retry), and a re-failure re-latches it.
        attempts.remove("configured-0|C");
        assert!(!attempts.contains("configured-0|C"));
        assert_eq!(attempts.len(), EDITOR_LOAD_ATTEMPT_CAPACITY - 1);
        attempts.insert("configured-0|C".into(), &configured);
        assert!(attempts.contains("configured-0|C"));

        // Duplicate insert neither grows nor evicts; it refreshes
        // recency so the refreshed entry outlives older peers.
        let mut small = EditorLoadAttempts::new(3);
        for name in ["a", "b", "c", "a"] {
            small.insert(name.into(), &none);
        }
        assert_eq!((small.len(), small.evictions), (3, 0));
        small.insert("d".into(), &none);
        assert!(small.contains("a") && !small.contains("b"));
        assert_eq!(small.evictions, 1);

        // All-protected fallback (unreachable at production
        // numbers: 48 configured vs capacity 256) still stays
        // bounded and never evicts the signature just inserted,
        // even when it is the only unprotected entry.
        let protected: HashSet<String> = ["p1".to_string(), "p2".to_string()].into();
        let mut tight = EditorLoadAttempts::new(2);
        tight.insert("p1".into(), &protected);
        tight.insert("p2".into(), &protected);
        tight.insert("new-failure".into(), &protected);
        assert_eq!(tight.len(), 2);
        assert!(tight.contains("new-failure"));
        assert_eq!(tight.evictions, 1);
    }

    #[test]
    fn editor_queue_latest_intent_never_silently_dropped() {
        let request = |slot: &str, action: &str| EditorRequest {
            slot_id: slot.into(),
            action: action.into(),
            always_on_top: false,
            position: None,
        };
        let shape = |queue: &[EditorRequest]| {
            queue
                .iter()
                .map(|r| format!("{}:{}", r.slot_id, r.action))
                .collect::<Vec<_>>()
        };
        // Old `if len < 32` proof shape: 32 duplicate opens for
        // one slot, then the user's close. The close vanished
        // and all 32 duplicates drained. Now duplicates coalesce
        // and the close is the latest intent in the queue.
        let mut queue = Vec::new();
        for _ in 0..32 {
            assert!(enqueue_editor_request(&mut queue, request("s1", "open-editor")).is_none());
        }
        assert!(enqueue_editor_request(&mut queue, request("s1", "close-editor")).is_none());
        assert_eq!(shape(&queue), ["s1:open-editor", "s1:close-editor"]);

        // Distinct intents keep their order: open,close,open
        // drains as close,open (the first open is the duplicate),
        // never reordered into open,close.
        let mut queue = Vec::new();
        for action in ["open-editor", "close-editor", "open-editor"] {
            enqueue_editor_request(&mut queue, request("s1", action));
        }
        assert_eq!(shape(&queue), ["s1:close-editor", "s1:open-editor"]);

        // Always-on-top is global: only the latest value queues,
        // whatever slot id rode along.
        let mut queue = Vec::new();
        for (slot, on) in [("s1", true), ("s2", false), ("", true)] {
            let mut r = request(slot, "editor-always-on-top");
            r.always_on_top = on;
            enqueue_editor_request(&mut queue, r);
        }
        assert_eq!(queue.len(), 1);
        assert!(queue[0].always_on_top);

        // Still-full queue of distinct opens: the OLDEST is
        // evicted and returned for counting/naming, the newest
        // is always kept, and the cap holds exactly.
        let mut queue = Vec::new();
        let mut evicted = Vec::new();
        for i in 0..40 {
            if let Some(old) =
                enqueue_editor_request(&mut queue, request(&format!("s{i}"), "open-editor"))
            {
                evicted.push(old.slot_id);
            }
        }
        assert_eq!(queue.len(), EDITOR_REQUEST_QUEUE_CAP);
        assert_eq!(evicted, ["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7"]);
        assert_eq!(queue.first().unwrap().slot_id, "s8");
        assert_eq!(queue.last().unwrap().slot_id, "s39");

        // Position: in-range exact, out-of-range is no position
        // instead of the old i64-as-i32 wrap (2^32+100 -> 100).
        assert_eq!(editor_position(Some(-1920), Some(40)), Some((-1920, 40)));
        assert_eq!(editor_position(Some(4_294_967_396), Some(0)), None);
        assert_eq!(editor_position(Some(0), Some(i64::MIN)), None);
        assert_eq!(editor_position(None, Some(0)), None);

        // Options: 100,000 unknown ids plus the configured ones
        // prune to exactly the configured set.
        let mut options: std::collections::HashMap<String, EditorRequest> = (0..100_000)
            .map(|i| (format!("unknown-{i}"), request(&format!("unknown-{i}"), "open-editor")))
            .collect();
        options.insert("s1".into(), request("s1", "open-editor"));
        options.insert("s2".into(), request("s2", "open-editor"));
        prune_editor_options(&mut options, &["s1", "s2"].into());
        assert_eq!(options.len(), 2);
        assert!(options.contains_key("s1") && options.contains_key("s2"));
    }

    #[test]
    fn tick_late_stats_accumulate_lost_schedule_time() {
        let mut stats = TickLateStats::default();
        assert_eq!((stats.count, stats.total_ms, stats.lost_ticks()), (0, 0.0, 0));
        // Sub-tick latenesses are real loss in aggregate: three
        // 2 ms resyncs lose 6 ms = one whole 5 ms tick, where a
        // per-event floor would have reported zero ticks.
        for _ in 0..3 {
            stats.record(2.0);
        }
        assert_eq!(stats.count, 3);
        assert_eq!(stats.total_ms, 6.0);
        assert_eq!(stats.lost_ticks(), 1);
        // One long stall: +1,004 ms -> 1,010 ms total, 202 ticks.
        stats.record(1004.0);
        assert_eq!(stats.count, 4);
        assert_eq!(stats.total_ms, 1010.0);
        assert_eq!(stats.lost_ticks(), 202);
        // On-time / degenerate values are not losses.
        for late in [0.0, -1.0, f64::NAN, f64::INFINITY] {
            stats.record(late);
        }
        assert_eq!((stats.count, stats.total_ms), (4, 1010.0));
    }

    #[test]
    fn stale_compensation_delay_never_replays_after_source_returns() {
        // Compensation 240 frames, loud block in: the line now
        // holds that block. If it froze across idle / track OFF
        // (not processed), the first silent block after the
        // source returns would emit the old audio verbatim.
        let mut delays: HashMap<String, DelayLine> = HashMap::new();
        let delay = delays
            .entry("input-1".to_string())
            .or_insert_with(|| DelayLine::new(MAX_COMPENSATION_FRAMES));
        delay.set_delay_frames(240);
        delay.process(&mut vec![0.5f32; 480]);
        // Proof the frozen buffer really would replay:
        let mut probe = vec![0.0f32; 480];
        delays.get_mut("input-1").unwrap().process(&mut probe);
        assert!(probe.iter().all(|s| *s == 0.5), "frozen line replays old block");
        // Refill, then the source stops being processed.
        delays.get_mut("input-1").unwrap().process(&mut vec![0.5f32; 480]);
        retain_live_input_delays(&mut delays, &[]);
        assert!(delays.is_empty());
        // Returning source: fresh silent line, silence in =
        // silence out at the same compensation.
        let delay = delays
            .entry("input-1".to_string())
            .or_insert_with(|| DelayLine::new(MAX_COMPENSATION_FRAMES));
        delay.set_delay_frames(240);
        let mut silence = vec![0.0f32; 480];
        delay.process(&mut silence);
        assert!(silence.iter().all(|s| *s == 0.0));
        // A live source keeps its line (and its delay) across
        // ticks; only absent sources drop.
        retain_live_input_delays(&mut delays, &["input-1"]);
        assert_eq!(delays.len(), 1);
    }

    #[test]
    fn chain_sounds_eq_bypass_fade_and_away_reset_drops_tails() {
        // process_chain used to skip a bypassed slot outright, so
        // EQ bypass stepped instantly to dry; and a chain whose
        // track stopped being captured (additional OFF mid-call)
        // froze its built-in tails to replay on return.
        use dsp::{BuiltinParams, EqParams, EQ_TYPE_LOW_PASS};
        let mut params = EqParams::default();
        params.sections[1].enabled = false;
        params.sections[2].enabled = true;
        params.sections[2].filter_type = EQ_TYPE_LOW_PASS;
        params.sections[2].freq = 200.0;
        let mut chain = vec![ChainSlot {
            slot_id: "eq1".into(),
            signature: String::new(),
            bypassed: false,
            plugin: None,
            builtin: Some(BuiltinKind::Eq),
            builtin_processor: Some(BuiltinProcessor::new(BuiltinParams::Eq(params))),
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
            process_failure: ProcessFailureState::default(),
            plugin_fade: None,
        }];
        let events: EventSink = Arc::new(|_| {});
        // Settle the low-pass on DC 0.5, then bypass onto DC 0.25:
        // the first block must still be fading (not instant dry),
        // and after the 480-frame fade bypass is exact dry.
        process_chain(&mut chain, &mut vec![0.5f32; 96_000], false, &events);
        chain[0].bypassed = true;
        chain[0].configured_bypassed = true;
        chain[0].builtin_processor.as_mut().unwrap().set_bypassed(true);
        let mut first = vec![0.25f32; 480];
        process_chain(&mut chain, &mut first, false, &events);
        assert!(first[0] > 0.4, "fade-out skipped: {}", first[0]);
        let mut rest = vec![0.25f32; 960];
        process_chain(&mut chain, &mut rest, false, &events);
        assert!(rest[480..].iter().all(|sample| *sample == 0.25), "settled bypass not dry");

        // Away reset (additional OFF): a settled tail must not
        // replay onto silence when the track returns.
        chain[0].bypassed = false;
        chain[0].configured_bypassed = false;
        chain[0].builtin_processor.as_mut().unwrap().set_bypassed(false);
        process_chain(&mut chain, &mut vec![0.5f32; 96_000], false, &events);
        reset_chain_builtin_state(&mut chain);
        let mut silence = vec![0.0f32; 480];
        process_chain(&mut chain, &mut silence, false, &events);
        assert!(silence.iter().all(|sample| *sample == 0.0), "frozen tail replayed");
    }
    #[cfg(target_os = "linux")]
    #[test]
    fn external_bypass_crossfade_is_continuous_and_fail_closed() {
        // Measured before the fade (100 Hz sine 0.5 in 240-frame
        // production blocks, toggles landing on peaks, normal
        // step 0.0065/sample): a 0.25-gain instance stepped
        // 0.3750 both ways, a polarity flip 1.0000. After: all
        // <= 0.0065. The dummy instances run known wet signals
        // through the real sync + process_chain.
        fn quarter(block: &mut [f32]) -> bool {
            for sample in block.iter_mut() {
                *sample *= 0.25;
            }
            true
        }
        fn invert(block: &mut [f32]) -> bool {
            for sample in block.iter_mut() {
                *sample = -*sample;
            }
            true
        }
        fn fail_with_garbage(block: &mut [f32]) -> bool {
            block.fill(0.9);
            false
        }
        let events: EventSink = Arc::new(|_| {});
        let make = |process: fn(&mut [f32]) -> bool| {
            vec![ChainSlot {
                slot_id: "ext1".into(),
                signature: String::new(),
                bypassed: false,
                plugin: Some(LoadedPlugin::dummy_with_process_for_test(process)),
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
                process_failure: ProcessFailureState::default(),
                plugin_fade: None,
            }]
        };
        // The user's toggle, exactly as a configure delivers it.
        let toggle = |chain: &mut [ChainSlot], bypassed: bool| {
            let mut cfg = slot("ext1");
            cfg.bypassed = bypassed;
            sync_chain_live(chain, &[cfg], 16);
        };

        for (name, process) in
            [("gain0.25", quarter as fn(&mut [f32]) -> bool), ("invert", invert)]
        {
            let mut chain = make(process);
            // Phase 120: every 240-frame block boundary is a peak.
            let mut at = 120usize;
            let mut prev = 0.0f32;
            let run = |chain: &mut [ChainSlot], at: &mut usize, prev: &mut f32, blocks: usize| {
                let mut worst = 0.0f32;
                for _ in 0..blocks {
                    let mut buf: Vec<f32> = (0..240)
                        .flat_map(|i| {
                            let sample = (2.0 * std::f32::consts::PI * 100.0 * (*at + i) as f32
                                / 48_000.0)
                                .sin()
                                * 0.5;
                            [sample, sample]
                        })
                        .collect();
                    *at += 240;
                    process_chain(chain, &mut buf, false, &events);
                    for frame in buf.chunks_exact(2) {
                        worst = worst.max((frame[0] - *prev).abs());
                        *prev = frame[0];
                    }
                }
                worst
            };
            run(&mut chain, &mut at, &mut prev, 20);
            toggle(&mut chain, true);
            assert!(chain[0].plugin_fade.is_some(), "{name} toggle made no fade");
            let step = run(&mut chain, &mut at, &mut prev, 10);
            assert!(step < 0.01, "{name} bypass step {step}");
            assert!(chain[0].plugin_fade.is_none(), "{name} fade never settled");
            toggle(&mut chain, false);
            let step = run(&mut chain, &mut at, &mut prev, 10);
            assert!(step < 0.01, "{name} unbypass step {step}");
            // Re-toggle every block, half a fade each time.
            for round in 0..20 {
                toggle(&mut chain, round % 2 == 0);
                let step = run(&mut chain, &mut at, &mut prev, 1);
                assert!(step < 0.01, "{name} re-toggle {round} step {step}");
            }
        }

        // Settled states are exact, and a settled-bypass instance
        // is never processed: swapping in a failing plug-in after
        // the fade changes nothing (CPU, and the crash escape).
        let mut chain = make(quarter);
        let mut block = vec![0.5f32; 480];
        process_chain(&mut chain, &mut block, false, &events);
        assert!(block.iter().all(|s| *s == 0.125), "settled wet not exact");
        toggle(&mut chain, true);
        for _ in 0..4 {
            process_chain(&mut chain, &mut vec![0.5f32; 480], false, &events);
        }
        chain[0].plugin = Some(LoadedPlugin::dummy_with_process_for_test(fail_with_garbage));
        let mut block = vec![0.5f32; 480];
        process_chain(&mut chain, &mut block, false, &events);
        assert!(block.iter().all(|s| *s == 0.5), "settled bypass ran the plug-in");
        assert!(!chain[0].fault);

        // Failure mid fade-out fails closed: the failing block is
        // silence, never the dry/partial/garbage in the buffer,
        // even though the slot is manually bypassed. The fade is
        // abandoned, so the next block is the settled bypass the
        // user asked for, with the fault kept for UI/cooldown.
        let mut chain = make(quarter);
        process_chain(&mut chain, &mut vec![0.5f32; 480], false, &events);
        toggle(&mut chain, true);
        process_chain(&mut chain, &mut vec![0.5f32; 480], false, &events);
        assert!(chain[0].plugin_fade.is_some(), "fade ended in one block");
        chain[0].plugin = Some(LoadedPlugin::dummy_with_process_for_test(fail_with_garbage));
        let mut block = vec![0.5f32; 480];
        process_chain(&mut chain, &mut block, false, &events);
        assert!(block.iter().all(|s| *s == 0.0), "fade fault leaked: {:?}", &block[..4]);
        assert!(chain[0].fault && chain[0].plugin_fade.is_none());
        let mut block = vec![0.5f32; 480];
        process_chain(&mut chain, &mut block, false, &events);
        assert!(block.iter().all(|s| *s == 0.5), "manual bypass after fade fault");

        // Failure mid fade-in is ordinary fault silence, cooldown
        // included: no dry blend past the visible insert.
        let mut chain = make(quarter);
        toggle(&mut chain, true);
        for _ in 0..4 {
            process_chain(&mut chain, &mut vec![0.5f32; 480], false, &events);
        }
        toggle(&mut chain, false);
        process_chain(&mut chain, &mut vec![0.5f32; 480], false, &events);
        chain[0].plugin = Some(LoadedPlugin::dummy_with_process_for_test(fail_with_garbage));
        for _ in 0..4 {
            let mut block = vec![0.5f32; 480];
            process_chain(&mut chain, &mut block, false, &events);
            assert!(block.iter().all(|s| *s == 0.0), "fade-in fault not silent");
        }

        // Bypass is the instant escape from a failed plug-in, and
        // unbypassing one never blends dry: no fade is born on a
        // failed or loading slot.
        let mut chain = make(fail_with_garbage);
        let mut block = vec![0.5f32; 480];
        process_chain(&mut chain, &mut block, false, &events);
        assert!(block.iter().all(|s| *s == 0.0) && chain[0].failed);
        toggle(&mut chain, true);
        assert!(chain[0].plugin_fade.is_none(), "fade born on a failed slot");
        let mut block = vec![0.5f32; 480];
        process_chain(&mut chain, &mut block, false, &events);
        assert!(block.iter().all(|s| *s == 0.5), "bypass escape not instant dry");
        toggle(&mut chain, false);
        assert!(chain[0].plugin_fade.is_none());
        let mut block = vec![0.5f32; 480];
        process_chain(&mut chain, &mut block, false, &events);
        assert!(block.iter().all(|s| *s == 0.0), "failed unbypass blended dry");
        chain[0].failed = false;
        chain[0].fault = false;
        chain[0].loading = true;
        toggle(&mut chain, true);
        toggle(&mut chain, false);
        assert!(chain[0].plugin_fade.is_none(), "fade born on a loading slot");

        // An away track snaps its fade: no dry blend past a
        // visibly-on insert when the track returns.
        let mut chain = make(quarter);
        toggle(&mut chain, true);
        for _ in 0..4 {
            process_chain(&mut chain, &mut vec![0.5f32; 480], false, &events);
        }
        toggle(&mut chain, false);
        assert!(chain[0].plugin_fade.is_some());
        reset_chain_builtin_state(&mut chain);
        let mut block = vec![0.5f32; 480];
        process_chain(&mut chain, &mut block, false, &events);
        assert!(block.iter().all(|s| *s == 0.125), "away return blended dry");
    }

    #[test]
    fn chain_sounds_dynamics_bypass_fade_and_loaded_bypass_unbypass() {
        // process_chain used to skip every bypassed slot, so the
        // dynamics kinds stepped instantly and a built-in loaded
        // bypassed had never seen a block, making its first
        // unbypass a load-time snap. Closed gate on DC: wet is
        // silence, dry is 0.5, both transitions must be heard.
        use dsp::{BuiltinParams, GateParams, BUILTIN_MINUS_INF_DB};
        let mut params = GateParams::default();
        params.threshold_db = -3.0;
        params.range_db = BUILTIN_MINUS_INF_DB;
        let mut processor = BuiltinProcessor::new(BuiltinParams::Gate(params));
        processor.set_bypassed(true); // load-time: snaps
        let mut chain = vec![ChainSlot {
            slot_id: "g1".into(),
            signature: String::new(),
            bypassed: true,
            plugin: None,
            builtin: Some(BuiltinKind::Gate),
            builtin_processor: Some(processor),
            failed: false,
            fault: false,
            loading: false,
            configured_bypassed: true,
            diag_in_db: -120.0,
            diag_out_db: -120.0,
            diag_processed: false,
            held_builtin_gr_db: 0.0,
            held_builtin_clip: false,
            held_builtin_in_db: -120.0,
            held_builtin_out_db: -120.0,
            held_builtin_gate_open: None,
            process_failure: ProcessFailureState::default(),
            plugin_fade: None,
        }];
        let events: EventSink = Arc::new(|_| {});
        let mut dry = vec![0.5f32; 480];
        process_chain(&mut chain, &mut dry, false, &events);
        assert!(dry.iter().all(|s| *s == 0.5) && !chain[0].diag_processed);
        // First unbypass fades from the dry that was sounding.
        chain[0].bypassed = false;
        chain[0].configured_bypassed = false;
        chain[0].builtin_processor.as_mut().unwrap().set_bypassed(false);
        let mut first = vec![0.5f32; 480];
        process_chain(&mut chain, &mut first, false, &events);
        assert!(first[0] > 0.49, "loaded-bypass unbypass snapped: {}", first[0]);
        for _ in 0..4 {
            process_chain(&mut chain, &mut vec![0.5f32; 480], false, &events);
        }
        // Bypass fade-out sounds through the chain runner, then
        // exact dry.
        chain[0].bypassed = true;
        chain[0].configured_bypassed = true;
        chain[0].builtin_processor.as_mut().unwrap().set_bypassed(true);
        let mut first = vec![0.5f32; 480];
        process_chain(&mut chain, &mut first, false, &events);
        assert!(chain[0].diag_processed, "fade-out not reported processed");
        assert!(first[0] < 0.01, "fade-out skipped: {}", first[0]);
        for _ in 0..4 {
            process_chain(&mut chain, &mut vec![0.5f32; 480], false, &events);
        }
        let mut settled = vec![0.5f32; 480];
        process_chain(&mut chain, &mut settled, false, &events);
        assert!(settled.iter().all(|s| *s == 0.5) && !chain[0].diag_processed);
    }
}
