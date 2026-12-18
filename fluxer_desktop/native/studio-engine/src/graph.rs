// SPDX-License-Identifier: AGPL-3.0-or-later
//! Real mixer graph evaluation: sends are actual audio paths.
//!
//! Only the displayed minimal configuration is evaluated:
//! fixed track, one additional input, one stereo Bus, Master
//! (meter only). Config canonicalization already prunes the
//! profile to that graph; this evaluator filters again, so
//! extra nodes/routes/inputs can never sound even if a config
//! is mutated after parsing. A legacy Monitor route is
//! only the local-playback switch (see config): it carries no
//! signal, so there is no cue component to evaluate. Signal order
//! per node: input -> input preamp -> inserts (fixed/additional
//! applied by the caller before the graph; Bus applied through
//! the node-process callback after the Bus preamp) ->
//! mute/solo -> fader/pan -> sends (fixed post-fader) -> main
//! output. The one transmitted OUT is Master: routes to
//! MasterIN with no label sum into the single pre-master
//! component; Master is meter-only (no fader, no inserts), and
//! Master OUT is one stereo signal (Fluxer single
//! stereo track, Discord, mic test, local Monitor playback).
//! There is no Voice/Mix split and no Monitor cue mix, so
//! nothing is heard twice and local listening is Master OUT
//! itself. Legacy Voice/Live/Discord routes canonicalize to
//! Master; legacy Monitor routes sum nowhere (a cue-only
//! source must never start transmitting) and only switch
//! local Master OUT playback on.
//! Route taps are post-fader / pre-pan: the main assignment and
//! Follow-Main-Pan sends apply the main (dual) pan once, other
//! sends apply their independent send pan instead.
//!
//! Feedback cycles are kept (output-as-input exception) and made
//! safe two ways: effective gains are capped across all gain
//! stages (config::effective_route_gains), and a cycle leg reads
//! the previous block's tap, so a loop has one block (5 ms) of
//! delay instead of an algebraic same-block feedback equation.

use crate::config::{EngineConfig, RouteConfig};
use crate::dsp::{apply_preamp, balance_matrix, db_to_gain, fader_gain_db, fixed_pan_matrix, mix_strip, sanitize, PanMatrix, Strip, BLOCK_FRAMES};
use std::collections::HashMap;
use std::sync::Arc;

fn blank() -> Vec<f32> {
    vec![0.0; BLOCK_FRAMES * 2]
}

fn add_scaled(dst: &mut [f32], src: &[f32], gain: f32, matrix: PanMatrix) {
    for (index, frame) in src.chunks_exact(2).enumerate() {
        if index * 2 + 1 >= dst.len() {
            break;
        }
        let (l, r) = matrix.apply(frame[0], frame[1]);
        dst[index * 2] = sanitize(dst[index * 2] + l * gain);
        dst[index * 2 + 1] = sanitize(dst[index * 2 + 1] + r * gain);
    }
}

/// Precomputed graph plan: everything evaluate() used to rebuild
/// every 5 ms block (node set, routes, effective
/// gains, cycle legs, topological order, strip lookup, solo,
/// pan matrices, main trims). Call mute/PTT are NOT here: both
/// gate Master OUT post-master in main.rs. Cached by
/// (configure sequence, revision) + sorted input-key signature:
/// deferred drag edits configure before the persisted revision
/// bumps, so revision alone would serve a stale plan for the
/// whole drag. Both zero (hand-built/test config) never caches.
struct GraphPlan {
    routes: Vec<RouteConfig>,
    gains: Vec<Option<f32>>,
    is_cycle_leg: Vec<bool>,
    order: Vec<String>,
    strips: HashMap<String, Strip>,
    solo_gated: Vec<bool>,
    matrices: Vec<PanMatrix>,
    linear_gains: Vec<f32>,
}

/// Stateful graph evaluator (previous-block taps for cycle legs).
#[derive(Default)]
pub struct MixerGraph {
    prev_post: HashMap<String, Vec<f32>>,
    /// Scratch post-fader taps, swapped with prev_post each block
    /// so buffers/maps are reused instead of allocated per 5 ms tick.
    post_taps: HashMap<String, Vec<f32>>,
    input_scratch: Vec<f32>,
    cached_plan: Option<((u64, u64), Vec<String>, Arc<GraphPlan>)>,
    plan_builds: u64,
}

/// Peak/RMS of the contributions summed into a Bus chain input,
/// split into the self-capture loop contribution (the additional
/// input routed to this Bus) and everything else (the fixed
/// send). Measured per contribution BEFORE summing (route gain
/// and pan applied, Bus preamp applied), so the loop-gain guard
/// never measures the summed signal: a loud fixed send must not
/// inflate the envelope that bounds external VST3 boost of the
/// loop component (see dsp::LoopGainGuard::process_with_other).
#[derive(Clone, Copy, Debug, Default)]
pub struct BusInputStats {
    pub loop_peak: f32,
    pub loop_rms: f32,
    pub other_peak: f32,
    pub other_rms: f32,
}

#[derive(Default)]
pub struct GraphOutput {
    /// Pre-master component: every Master route summed. The
    /// caller applies the single master stage once.
    pub master: Vec<f32>,
    /// Per-node main output, for bus meters.
    pub node_outputs: HashMap<String, Vec<f32>>,
    /// Suppression proof for this block: peak of the signal
    /// that WOULD have entered a Bus/Master through suppressed
    /// routes (same-output additional input while a direct
    /// share sounds), measured on the excluded tap with route
    /// gain applied. > 0 with the route excluded proves an
    /// audible signal was actually kept out, not merely that
    /// a flag was set; 0 means the suppressed source was
    /// silent this block (structural suppression only).
    pub suppressed_peak: f32,
    /// Suppressed routes that otherwise would have sounded
    /// this block (enabled, unmuted, not solo-gated).
    pub suppressed_routes: usize,
    /// This block's fixed-track -> Bus send contribution peak
    /// (post-fader tap, send pan and effective send gain
    /// applied, before the Bus preamp/chain), 0 when the send
    /// carried nothing. Diagnostics only: beside the engine's
    /// fader/send gain values it lets one debug copy decide
    /// pre- versus post-fader from measured signal instead of
    /// from hearing alone (real-device .91 report).
    pub fixed_send_peak: f32,
    /// Additional-input -> Bus contribution peak (same tap
    /// discipline as fixed_send_peak): decides whether the
    /// Bus strip silence is upstream of the Bus (no send
    /// contribution) or inside it (contribution present,
    /// Bus output silent). Diagnostics only.
    pub additional_send_peak: f32,
}

/// Live state the graph plan cannot see, supplied by the
/// caller for the effective would-sound judgment: whether the
/// source capture is actually running (started, not stalled),
/// and whether the source / Bus insert chain is silenced by a
/// fault or loading slot (process_chain zeroes the track).
/// Unknown external insert gain is read from the config: an
/// enabled, non-bypassed VST3 slot's internal gain cannot be
/// bounded from the profile, so a path carrying one is never
/// judged inaudible from fader/route sums alone.
#[derive(Clone, Copy, Debug, Default)]
pub struct SourceSoundState {
    pub capture_live: bool,
    pub chain_silent: bool,
    pub bus_chain_silent: bool,
}

impl MixerGraph {
    pub fn new() -> Self {
        Self::default()
    }

    /// Effective would-sound into Master for one source, judged
    /// by the SAME plan evaluate() uses (minimal routes,
    /// effective gains, solo gating, strip mute/inactive/fader/
    /// preamp, Bus downstream route) plus the live state above
    /// and the summed known path gain (preamp + built-in insert
    /// gain + fader + route, Bus leg included). A path whose
    /// summed known gain puts even a full-scale input at or
    /// below the -70 dB audibility threshold cannot sound
    /// audibly; a path with unknown external insert gain can,
    /// unless its chain is fault/loading-silent. This is the
    /// judgment that excludes an overlap-unproven additional
    /// input BEFORE graph evaluation, so the exclusion and the
    /// evaluation can never disagree about whether it sounds.
    pub fn source_would_sound_into_master(
        &mut self,
        config: &EngineConfig,
        inputs: &HashMap<String, Vec<f32>>,
        source_id: &str,
        state: SourceSoundState,
    ) -> bool {
        if !state.capture_live || state.chain_silent {
            return false;
        }
        let plan = self.plan_for(config, inputs);
        let source_strip = plan.strips.get(source_id).copied().unwrap_or_default();
        if source_strip.muted
            || source_strip.inactive
            || source_strip.gain_db <= -60.0
            || source_strip.preamp_percent <= 0.0
        {
            return false;
        }
        let preamp_db = |percent: f32| {
            if percent > 0.0 {
                20.0 * (percent.clamp(0.0, 398.0) / 100.0).log10()
            } else {
                f32::NEG_INFINITY
            }
        };
        let source_gain_db = preamp_db(source_strip.preamp_percent)
            + config.node_insert_gain_db(source_id)
            + source_strip.gain_db;
        let source_unknown_gain = config.node_has_enabled_external(source_id);
        for (index, route) in plan.routes.iter().enumerate() {
            if route.from_id != source_id || plan.solo_gated[index] {
                continue;
            }
            let Some(route_gain_db) = plan.gains.get(index).copied().flatten() else {
                continue;
            };
            if route_gain_db <= -60.0 {
                continue;
            }
            match route.destination() {
                "master" => {
                    if source_unknown_gain || source_gain_db + route_gain_db > -70.0 {
                        return true;
                    }
                }
                "local-monitor" => {}
                _ => {
                    // Bus leg: the Bus chain, strip and its
                    // Master route are all part of the path.
                    if state.bus_chain_silent {
                        continue;
                    }
                    let Some(bus_strip) = plan.strips.get(&route.to_id).copied() else {
                        continue;
                    };
                    if bus_strip.muted
                        || bus_strip.inactive
                        || bus_strip.gain_db <= -60.0
                        || bus_strip.preamp_percent <= 0.0
                    {
                        continue;
                    }
                    let bus_gain_db = preamp_db(bus_strip.preamp_percent)
                        + config.node_insert_gain_db(&route.to_id)
                        + bus_strip.gain_db;
                    let unknown_gain =
                        source_unknown_gain || config.node_has_enabled_external(&route.to_id);
                    for (next_index, next) in plan.routes.iter().enumerate() {
                        if next.from_id != route.to_id
                            || next.destination() != "master"
                            || plan.solo_gated[next_index]
                        {
                            continue;
                        }
                        let Some(next_gain_db) =
                            plan.gains.get(next_index).copied().flatten()
                        else {
                            continue;
                        };
                        if next_gain_db <= -60.0 {
                            continue;
                        }
                        if unknown_gain
                            || source_gain_db + route_gain_db + bus_gain_db + next_gain_db
                                > -70.0
                        {
                            return true;
                        }
                    }
                }
            }
        }
        false
    }

    /// Evaluate one block. `inputs` maps source id -> stereo block
    /// at the strip input. Voice-mic input has already passed its
    /// input preamp + insert chain in the caller, so its preamp is
    /// not applied again (`preamp_applied` lists such sources).
    fn plan_for(
        &mut self,
        config: &EngineConfig,
        inputs: &HashMap<String, Vec<f32>>,
    ) -> Arc<GraphPlan> {
        let key = (config.configure_sequence, config.revision);
        // Only displayed-node input keys participate: a hidden
        // legacy input appearing/disappearing neither sounds
        // nor rebuilds the plan.
        let is_displayed = |id: &str| {
            id == "voice-mic"
                || config.additional_input_id.as_deref() == Some(id)
                || config.bus_id.as_deref() == Some(id)
        };
        let displayed_keys = |inputs: &HashMap<String, Vec<f32>>| {
            let mut keys: Vec<String> = inputs
                .keys()
                .filter(|id| is_displayed(id))
                .cloned()
                .collect();
            keys.sort();
            keys
        };
        if key != (0, 0) {
            if let Some((cached_key, keys, plan)) = &self.cached_plan {
                // Cache-hit check without allocating: this runs
                // on every 5 ms tick (twice: would-sound plus
                // evaluate), and building+sorting a Vec<String>
                // of cloned keys just to compare it cost ~110 ns
                // and three allocations per call in a standalone
                // bench; the set check below is ~14 ns and
                // allocates nothing. Displayed keys are unique
                // (HashMap keys) and cached keys are the sorted
                // displayed set, so count + membership is exact.
                let mut displayed_count = 0usize;
                let mut all_cached = true;
                for id in inputs.keys() {
                    if is_displayed(id) {
                        displayed_count += 1;
                        if !keys.iter().any(|cached| cached == id) {
                            all_cached = false;
                        }
                    }
                }
                if *cached_key == key && all_cached && displayed_count == keys.len() {
                    return Arc::clone(plan);
                }
            }
        }
        let input_keys = displayed_keys(inputs);
        let plan = Arc::new(Self::build_plan(config, inputs));
        self.plan_builds += 1;
        if key != (0, 0) {
            self.cached_plan = Some((key, input_keys, Arc::clone(&plan)));
        }
        plan
    }

    fn build_plan(config: &EngineConfig, inputs: &HashMap<String, Vec<f32>>) -> GraphPlan {
        // Minimal-configuration filter (defense in depth over
        // config canonicalization): exactly the fixed track,
        // the one additional input and the one Bus are nodes,
        // and only their canonical routes are evaluated.
        let additional_id = config.additional_input_id.as_deref();
        let bus_id = config.bus_id.as_deref();
        let mut nodes: Vec<String> = vec!["voice-mic".to_string()];
        if let Some(id) = additional_id {
            if id != "voice-mic" {
                nodes.push(id.to_string());
            }
        }
        if let Some(id) = bus_id {
            if id != "voice-mic" && Some(id) != additional_id {
                nodes.push(id.to_string());
            }
        }
        // Inputs for hidden/extra nodes are ignored: they have
        // no node and no route, so they cannot sound.
        let _ = inputs;
        let (owned_routes, gains): (Vec<RouteConfig>, Vec<Option<f32>>) = {
            let all_gains = config.effective_route_gains();
            let mut routes = Vec::new();
            let mut gains = Vec::new();
            for (index, route) in config.routes.iter().enumerate() {
                if config.is_minimal_route(route) {
                    routes.push(route.clone());
                    gains.push(all_gains.get(index).copied().flatten());
                }
            }
            (routes, gains)
        };
        let routes: &[RouteConfig] = &owned_routes;
        let strip_of = |id: &str| -> Strip {
            // Each node uses its own strip; a mixer input without
            // a strip entry gets the default strip, never another
            // input's settings.
            config.node_strip(id).unwrap_or_default()
        };

        // A route leg is a cycle leg when its target can reach its
        // source again; those read the previous block's tap.
        let reaches = |from: &str, to: &str| -> bool {
            let mut visited: Vec<&str> = Vec::new();
            let mut stack: Vec<&str> = vec![from];
            while let Some(node) = stack.pop() {
                if node == to {
                    return true;
                }
                if visited.contains(&node) {
                    continue;
                }
                visited.push(node);
                for route in routes.iter().filter(|r| r.enabled && !r.muted && r.from_id == node) {
                    stack.push(route.to_id.as_str());
                }
            }
            false
        };
        let is_cycle_leg: Vec<bool> = routes
            .iter()
            .map(|route| {
                route.enabled
                    && !route.muted
                    && (route.from_id == route.to_id || reaches(&route.to_id, &route.from_id))
            })
            .collect();

        // Topological order over non-cycle legs (Kahn). Nodes left
        // in cycles are appended in profile order; their cycle legs
        // read previous-block taps, so order cannot deadlock.
        let mut order: Vec<String> = Vec::new();
        let mut remaining: Vec<String> = nodes.clone();
        loop {
            let ready: Vec<String> = remaining
                .iter()
                .filter(|id| {
                    !routes.iter().enumerate().any(|(index, route)| {
                        !is_cycle_leg[index]
                            && route.enabled
                            && !route.muted
                            && route.to_id == **id
                            && remaining.contains(&route.from_id)
                            && route.from_id != **id
                    })
                })
                .cloned()
                .collect();
            if ready.is_empty() {
                order.extend(remaining.drain(..));
                break;
            }
            for id in &ready {
                remaining.retain(|candidate| candidate != id);
                order.push(id.clone());
            }
            if remaining.is_empty() {
                break;
            }
        }

        // Per-route precomputation: strip lookup, solo gate,
        // voice-mute reachability, pan matrix, linear gain.
        let mut strips: HashMap<String, Strip> = HashMap::new();
        for id in order.iter().chain(routes.iter().map(|route| &route.from_id)) {
            strips.entry(id.clone()).or_insert_with(|| strip_of(id));
        }
        // Solo-in-place is per final destination, not per first
        // hop. Master is the only destination; a Monitor switch
        // route carries no signal and never solo-gates Master.
        // Routes carrying the
        // solo signal onward (a bus receiving the soloed strip)
        // and routes feeding a soloed bus are exempt, so the
        // soloed path itself never gates itself silent.
        let audible = |index: usize| {
            gains
                .get(index)
                .copied()
                .flatten()
                .is_some_and(|gain| gain > -60.0)
        };
        let is_solo_node = |id: &str| {
            let strip = strip_of(id);
            strip.solo && !strip.muted && !strip.inactive
        };
        // Destination keys a route reaches: its immediate bus
        // plus the normalized final destination downstream
        // (Voice/Live -> one transmitted master; Monitor switch
        // routes reach no audible destination).
        let route_keys = |start: usize| -> Vec<String> {
            let mut keys: Vec<String> = Vec::new();
            let mut visited: Vec<&str> = Vec::new();
            let mut stack: Vec<usize> = vec![start];
            while let Some(index) = stack.pop() {
                let route = &routes[index];
                let destination = route.destination();
                if destination == "local-monitor" {
                    continue;
                }
                if !destination.is_empty() && !keys.iter().any(|key| key == destination) {
                    keys.push(destination.to_string());
                }
                if visited.contains(&route.to_id.as_str()) {
                    continue;
                }
                visited.push(route.to_id.as_str());
                for (next_index, next) in routes.iter().enumerate() {
                    if next.from_id == route.to_id && audible(next_index) {
                        stack.push(next_index);
                    }
                }
            }
            keys
        };
        let solo_keys: Vec<String> = routes
            .iter()
            .enumerate()
            .filter(|(index, route)| audible(*index) && is_solo_node(&route.from_id))
            .flat_map(|(index, _)| route_keys(index))
            .collect();
        // Nodes reachable from a soloed strip (the solo signal's
        // carriers) and nodes that can reach a soloed strip
        // (its feeders, e.g. inputs of a soloed bus).
        let reaches_node = |from: &str, to: &str| -> bool {
            let mut visited: Vec<&str> = Vec::new();
            let mut stack: Vec<&str> = vec![from];
            while let Some(node) = stack.pop() {
                if node == to {
                    return true;
                }
                if visited.contains(&node) {
                    continue;
                }
                visited.push(node);
                for (index, route) in routes.iter().enumerate() {
                    if route.from_id == node && audible(index) {
                        stack.push(route.to_id.as_str());
                    }
                }
            }
            false
        };
        let solo_nodes: Vec<&str> = order
            .iter()
            .map(String::as_str)
            .filter(|id| is_solo_node(id))
            .collect();
        let solo_gated: Vec<bool> = routes
            .iter()
            .enumerate()
            .map(|(index, route)| {
                let source = strip_of(&route.from_id);
                if source.solo || source.solo_safe || solo_keys.is_empty() {
                    return false;
                }
                if solo_nodes
                    .iter()
                    .any(|solo| reaches_node(solo, &route.from_id))
                {
                    return false;
                }
                if solo_nodes
                    .iter()
                    .any(|solo| reaches_node(&route.to_id, solo))
                {
                    return false;
                }
                route_keys(index)
                    .iter()
                    .any(|key| solo_keys.iter().any(|solo_key| solo_key == key))
            })
            .collect();
        let matrices: Vec<PanMatrix> = routes
            .iter()
            .map(|route| {
                if route.main_output || route.follow_main_pan {
                    // The route tap is post-fader / pre-pan, so the
                    // main (dual) pan is applied here exactly once:
                    // for the main assignment always, and for a
                    // send only while Follow Main Pan is on.
                    let strip = strip_of(&route.from_id);
                    if route.from_id == "voice-mic" {
                        fixed_pan_matrix(strip.pan)
                    } else {
                        strip.pan_matrix()
                    }
                } else {
                    // Independent send pan replaces the main pan
                    // instead of stacking on top of it (a hard
                    // main pan must not make the send pan dead).
                    balance_matrix(route.pan)
                }
            })
            .collect();
        let linear_gains: Vec<f32> = routes
            .iter()
            .enumerate()
            .map(|(index, _route)| {
                let gain_db = gains.get(index).copied().flatten().unwrap_or(-60.0);
                db_to_gain(gain_db)
            })
            .collect();
        GraphPlan {
            routes: owned_routes,
            gains,
            is_cycle_leg,
            order,
            strips,
            solo_gated,
            matrices,
            linear_gains,
        }
    }

    #[cfg(test)]
    pub fn evaluate(
        &mut self,
        config: &EngineConfig,
        inputs: &HashMap<String, Vec<f32>>,
        preamp_applied: &[&str],
    ) -> GraphOutput {
        let mut output = GraphOutput::default();
        self.evaluate_into(config, inputs, preamp_applied, &[], &mut output);
        output
    }

    /// Evaluate into caller-owned scratch. The audio loop reuses
    /// one GraphOutput for the process lifetime: destination/node
    /// buffers and maps survive between blocks (zeroed, never
    /// reallocated after warm-up). Signal math is identical to a
    /// fresh output every block.
    pub fn evaluate_into(
        &mut self,
        config: &EngineConfig,
        inputs: &HashMap<String, Vec<f32>>,
        preamp_applied: &[&str],
        suppress_source_ids: &[String],
        output: &mut GraphOutput,
    ) {
        self.evaluate_into_with_bus_process(
            config,
            inputs,
            preamp_applied,
            suppress_source_ids,
            output,
            &mut |_, _, _| {},
        );
    }

    /// Like `evaluate_into`, plus a Bus insert-chain callback:
    /// invoked once per bus node after its input sum + preamp
    /// and before mute/solo/fader/pan, so the fixed send and
    /// the additional track (output=Bus) both pass the displayed
    /// Bus chain exactly once. Fixed/additional chains run in
    /// the caller before the graph.
    pub fn evaluate_into_with_bus_process(
        &mut self,
        config: &EngineConfig,
        inputs: &HashMap<String, Vec<f32>>,
        preamp_applied: &[&str],
        suppress_source_ids: &[String],
        output: &mut GraphOutput,
        bus_process: &mut dyn FnMut(&str, &mut [f32], BusInputStats),
    ) {
        let plan = self.plan_for(config, inputs);
        let routes: &[RouteConfig] = &plan.routes;
        let order: &[String] = &plan.order;

        // Reset scratch, retaining allocations. Stale node buffers
        // from a previous profile are dropped so bus meters can
        // never read a node that no longer exists.
        output.master.resize(BLOCK_FRAMES * 2, 0.0);
        output.master.fill(0.0);
        output.suppressed_peak = 0.0;
        output.suppressed_routes = 0;
        output.fixed_send_peak = 0.0;
        output.additional_send_peak = 0.0;
        output.node_outputs.retain(|id, _| order.iter().any(|node| node == id));
        self.post_taps.retain(|id, _| order.iter().any(|node| node == id));

        // Contribution of one route: borrowed tap (current block,
        // or previous block for cycle legs), never cloned.
        fn route_signal<'a>(
            plan: &GraphPlan,
            index: usize,
            suppress_source_ids: &[String],
            post_taps: &'a HashMap<String, Vec<f32>>,
            prev_post: &'a HashMap<String, Vec<f32>>,
            suppressed: &mut (f32, usize),
        ) -> Option<(&'a [f32], f32, PanMatrix)> {
            let route = &plan.routes[index];
            let gain_db = plan.gains.get(index).copied().flatten();
            // Direct share/screen audio is sounding outside the
            // mixer: sends from the same designated output stay
            // out of every bus and the master (assignments
            // preserved, reversible; other inputs keep sounding).
            // Measure the excluded would-be contribution so the
            // suppression claim carries signal proof, and only
            // count routes that otherwise would have sounded.
            if suppress_source_ids.iter().any(|id| id == &route.from_id) {
                // Count only routes that otherwise would have
                // sounded into Bus/Master this block: enabled
                // gain, not solo-gated, source strip not
                // muted/inactive (its tap is zeroed), destination
                // node not muted/inactive, and not a Monitor
                // switch route (carries no signal). Counting a
                // muted/OFF route would claim audible suppression
                // proof for a path that could not sound.
                let source_strip = plan.strips.get(&route.from_id).copied().unwrap_or_default();
                let destination_strip = plan.strips.get(&route.to_id).copied();
                // Downstream audibility: a route into the Bus
                // only doubles the direct track if the Bus
                // itself audibly reaches Master (unmuted, fader
                // up, an audible Bus->Master route not
                // solo-gated). Counting a Bus-only path claimed
                // signal proof for signal that could never reach
                // the send. The downstream factor (Bus fader x
                // Bus->Master gain) scales the would-be Master
                // peak so the reported peak is the Master
                // contribution, not the Bus input.
                let downstream_factor: Option<f32> = if route.destination() == "master" {
                    Some(1.0)
                } else if route.destination() == "local-monitor" {
                    None
                } else {
                    destination_strip.and_then(|strip| {
                        if strip.muted
                            || strip.inactive
                            || strip.gain_db <= -60.0
                            || strip.preamp_percent <= 0.0
                        {
                            return None;
                        }
                        plan.routes
                            .iter()
                            .enumerate()
                            .filter(|(next_index, next)| {
                                next.from_id == route.to_id
                                    && next.destination() == "master"
                                    && !plan.solo_gated[*next_index]
                                    && plan
                                        .gains
                                        .get(*next_index)
                                        .copied()
                                        .flatten()
                                        .is_some_and(|gain| gain > -60.0)
                            })
                            .map(|(next_index, _)| {
                                fader_gain_db(strip.gain_db) * plan.linear_gains[next_index]
                            })
                            .fold(None, |best: Option<f32>, factor| {
                                Some(best.map_or(factor, |current| current.max(factor)))
                            })
                    })
                };
                let would_sound = gain_db.is_some_and(|gain| gain > -60.0)
                    && !plan.solo_gated[index]
                    && !source_strip.muted
                    && !source_strip.inactive
                    && source_strip.gain_db > -60.0
                    && source_strip.preamp_percent > 0.0
                    && downstream_factor.is_some();
                if would_sound {
                    let tap = if plan.is_cycle_leg[index] {
                        prev_post.get(&route.from_id)
                    } else {
                        post_taps.get(&route.from_id)
                    };
                    if let Some(tap) = tap {
                        // Exact would-be contribution peak: route
                        // pan matrix and gain applied, as
                        // add_scaled would have summed it.
                        let matrix = plan.matrices[index];
                        let peak = tap
                            .chunks_exact(2)
                            .map(|frame| {
                                let left = if frame[0].is_finite() { frame[0] } else { 0.0 };
                                let right = if frame[1].is_finite() { frame[1] } else { 0.0 };
                                let (out_left, out_right) = matrix.apply(left, right);
                                out_left.abs().max(out_right.abs())
                                    * plan.linear_gains[index]
                                    * downstream_factor.unwrap_or(0.0)
                            })
                            .fold(0.0f32, f32::max);
                        suppressed.0 = suppressed.0.max(peak);
                        suppressed.1 += 1;
                    }
                }
                return None;
            }
            let gain_db = gain_db?;
            if gain_db <= -60.0 {
                return None;
            }
            if plan.solo_gated[index] {
                return None;
            }
            let tap = if plan.is_cycle_leg[index] {
                prev_post.get(&route.from_id)
            } else {
                post_taps.get(&route.from_id)
            }?;
            Some((tap.as_slice(), plan.linear_gains[index], plan.matrices[index]))
        }
        let mut suppressed = (0.0f32, 0usize);

        let mut input = std::mem::take(&mut self.input_scratch);
        for id in order {
            let strip = plan.strips.get(id).copied().unwrap_or_default();
            input.resize(BLOCK_FRAMES * 2, 0.0);
            input.fill(0.0);
            let is_bus = config.buses.iter().any(|bus| bus.id == *id);
            // Per-contribution peak/RMS for the Bus loop-gain
            // guard, accumulated while summing (bus nodes only;
            // other nodes pay nothing). Sums of squares are kept
            // per class and rooted after the Bus preamp factor.
            let mut loop_peak = 0.0f32;
            let mut loop_square_sum = 0.0f32;
            let mut other_peak = 0.0f32;
            let mut other_square_sum = 0.0f32;
            let mut contribution_samples = 0usize;
            if let Some(external) = inputs.get(id) {
                let copy_len = external.len().min(input.len());
                input[..copy_len].copy_from_slice(&external[..copy_len]);
                if is_bus {
                    // A direct node input is not the loop
                    // contribution (the additional input reaches
                    // the Bus through its route, below).
                    for sample in &input[..copy_len] {
                        let value = if sample.is_finite() { *sample } else { 0.0 };
                        other_peak = other_peak.max(value.abs());
                        other_square_sum += value * value;
                    }
                    contribution_samples = contribution_samples.max(copy_len);
                }
            }
            for (index, route) in routes.iter().enumerate() {
                if route.to_id != *id {
                    continue;
                }
                if let Some((signal, gain, pan)) =
                    route_signal(&plan, index, suppress_source_ids, &self.post_taps, &self.prev_post, &mut suppressed)
                {
                    if is_bus {
                        let is_loop = config.additional_input_id.as_deref()
                            == Some(route.from_id.as_str());
                        for frame in signal.chunks_exact(2) {
                            let (l, r) = pan.apply(frame[0], frame[1]);
                            for value in [l * gain, r * gain] {
                                let value = if value.is_finite() { value } else { 0.0 };
                                if is_loop {
                                    loop_peak = loop_peak.max(value.abs());
                                    loop_square_sum += value * value;
                                } else {
                                    other_peak = other_peak.max(value.abs());
                                    other_square_sum += value * value;
                                }
                            }
                        }
                        contribution_samples =
                            contribution_samples.max(signal.len().min(BLOCK_FRAMES * 2));
                    }
                    if is_bus
                        && config.additional_input_id.as_deref() == Some(route.from_id.as_str())
                    {
                        for frame in signal.chunks_exact(2) {
                            let (l, r) = pan.apply(frame[0], frame[1]);
                            let peak = (l * gain).abs().max((r * gain).abs());
                            if peak.is_finite() {
                                output.additional_send_peak =
                                    output.additional_send_peak.max(peak);
                            }
                        }
                    }
                    if route.from_id == "voice-mic" && !route.main_output && is_bus {
                        for frame in signal.chunks_exact(2) {
                            let (l, r) = pan.apply(frame[0], frame[1]);
                            let peak = (l * gain).abs().max((r * gain).abs());
                            if peak.is_finite() {
                                output.fixed_send_peak = output.fixed_send_peak.max(peak);
                            }
                        }
                    }
                    add_scaled(&mut input, signal, gain, pan);
                }
            }
            if strip.inactive {
                input.fill(0.0);
            }
            let preamp_factor = if preamp_applied.contains(&id.as_str()) {
                1.0
            } else {
                apply_preamp(&mut input, strip.preamp_percent);
                // Same clamp as dsp::apply_preamp.
                if strip.preamp_percent.is_finite() {
                    strip.preamp_percent.clamp(0.0, 398.0) / 100.0
                } else {
                    1.0
                }
            };
            if is_bus {
                let stats = if strip.inactive || contribution_samples == 0 {
                    BusInputStats::default()
                } else {
                    let count = contribution_samples as f32;
                    BusInputStats {
                        loop_peak: loop_peak * preamp_factor,
                        loop_rms: (loop_square_sum / count).sqrt() * preamp_factor,
                        other_peak: other_peak * preamp_factor,
                        other_rms: (other_square_sum / count).sqrt() * preamp_factor,
                    }
                };
                bus_process(id, &mut input, stats);
            }
            // contains+get_mut instead of entry(id.clone()):
            // entry clones (allocates) the key on every block
            // even when present -- six allocations per tick
            // across both maps; measured ~17% faster on this
            // op standalone, and allocation-free in steady state.
            if !output.node_outputs.contains_key(id) {
                output.node_outputs.insert(id.clone(), blank());
            }
            let main = output.node_outputs.get_mut(id).expect("just ensured");
            main.resize(BLOCK_FRAMES * 2, 0.0);
            main.fill(0.0);
            mix_strip(&strip, false, &input, main);
            // Route tap: post-fader, pre-pan. The route matrix
            // applies the main pan (main assignment / Follow Main
            // Pan) or the independent send pan, exactly once.
            // Node output above stays post-pan for bus meters.
            if !self.post_taps.contains_key(id) {
                self.post_taps.insert(id.clone(), blank());
            }
            let tap = self.post_taps.get_mut(id).expect("just ensured");
            tap.resize(BLOCK_FRAMES * 2, 0.0);
            if strip.muted || strip.inactive {
                tap.fill(0.0);
            } else {
                let gain = fader_gain_db(strip.gain_db);
                for (dst, src) in tap.iter_mut().zip(input.iter()) {
                    *dst = sanitize(*src * gain);
                }
            }
        }
        self.input_scratch = input;

        for (index, route) in routes.iter().enumerate() {
            if !route.via_master() {
                continue;
            }
            if let Some((signal, gain, pan)) =
                route_signal(&plan, index, suppress_source_ids, &self.post_taps, &self.prev_post, &mut suppressed)
            {
                // Master routes sum into the one pre-master
                // component. Monitor switch routes sum nowhere:
                // local playback listens to Master OUT itself,
                // and a cue-only source must not transmit.
                if route.destination() == "master" {
                    add_scaled(&mut output.master, signal, gain, pan);
                }
            }
        }

        output.suppressed_peak = suppressed.0;
        output.suppressed_routes = suppressed.1;

        // This block's taps become next block's cycle-leg source;
        // the old previous map becomes reusable scratch.
        std::mem::swap(&mut self.prev_post, &mut self.post_taps);
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Centre pan gain at the fixed -3 dB pan depth.
    const CENTRE: f32 = 0.7079458;

    fn block(value: f32) -> Vec<f32> {
        vec![value; BLOCK_FRAMES * 2]
    }

    fn config(profile: serde_json::Value) -> EngineConfig {
        EngineConfig::from_profile(&profile)
    }


    #[test]
    fn sends_are_fixed_post_fader() {
        // Voice muted + fader -inf: direct path and the fixed
        // Bus send are both silent, even a legacy preFader
        // route (Pre/Post switching removed).
        let cfg = config(json!({
            "strips": [{"sourceId":"voice-mic","gainDb":-60,"muted":true,"preampPercent":100,"outputPreampPercent":200}],
            "buses": [{"id":"monitor-bus","gainDb":0}],
            "routes": [
                {"id":"legacy-pre","fromId":"voice-mic","toId":"monitor-bus","enabled":true,"gainDb":0,"preFader":true}
            ]
        }));
        let inputs = HashMap::from([("voice-mic".to_string(), block(0.5))]);
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &["voice-mic"]);
        assert_eq!(out.master[0], 0.0);
        // Unmuted at unity: direct path (centre pan unity) plus
        // the fixed send (send pan centre = CENTRE) via the Bus.
        let cfg = config(json!({
            "strips": [{"sourceId":"voice-mic","gainDb":0,"muted":false,"preampPercent":100}],
            "buses": [{"id":"monitor-bus","gainDb":0}],
            "routes": [
                {"id":"legacy-pre","fromId":"voice-mic","toId":"monitor-bus","enabled":true,"gainDb":0,"preFader":true}
            ]
        }));
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &["voice-mic"]);
        assert!((out.master[0] - (0.5 + 0.5 * CENTRE)).abs() < 1e-6, "{}", out.master[0]);
    }

    #[test]
    fn fixed_send_follows_intermediate_fader_and_mute_solo() {
        // Real-device .91: "the send is pre". The tap is
        // post-fader in code; this pins the INTERMEDIATE
        // fader (the old test only proved unity and -inf+mute
        // together): -12 dB fader must scale the Bus send
        // contribution by exactly -12 dB, -inf alone must
        // silence it, mute alone must silence it, and soloing
        // the additional input must gate it. Pan stays the
        // one deliberate pre- point: the tap is pre-pan, so a
        // hard main pan does not move an independent send pan.
        let evaluate = |strip: serde_json::Value, extra: serde_json::Value| {
            let mut profile = json!({
                "strips": [strip],
                "buses": [{"id":"bus-1","gainDb":0,"panLeft":-1,"panRight":1,"preampPercent":100}],
                "routes": [
                    {"id":"send","fromId":"voice-mic","toId":"bus-1","enabled":true,"gainDb":0,"pan":0}
                ]
            });
            if let (Some(base), Some(more)) = (profile.as_object_mut(), extra.as_object()) {
                for (key, value) in more {
                    base.insert(key.clone(), value.clone());
                }
            }
            let cfg = config(profile);
            let inputs = HashMap::from([("voice-mic".to_string(), block(0.5))]);
            MixerGraph::new().evaluate(&cfg, &inputs, &["voice-mic"])
        };
        let unity = evaluate(
            json!({"sourceId":"voice-mic","gainDb":0,"muted":false,"preampPercent":100}),
            json!({}),
        );
        assert!((unity.fixed_send_peak - 0.5 * CENTRE).abs() < 1e-6, "{}", unity.fixed_send_peak);
        let down = evaluate(
            json!({"sourceId":"voice-mic","gainDb":-12,"muted":false,"preampPercent":100}),
            json!({}),
        );
        let expected = 0.5 * CENTRE * 10f32.powf(-12.0 / 20.0);
        assert!((down.fixed_send_peak - expected).abs() < 1e-6,
            "send {} must follow the -12 dB fader ({expected}), not stay at unity",
            down.fixed_send_peak);
        // Bus node output (post Bus fader) drops by the same factor.
        let bus_unity = unity.node_outputs["bus-1"][0];
        let bus_down = down.node_outputs["bus-1"][0];
        assert!((bus_down / bus_unity - 10f32.powf(-12.0 / 20.0)).abs() < 1e-5);
        for strip in [
            json!({"sourceId":"voice-mic","gainDb":-60,"muted":false,"preampPercent":100}),
            json!({"sourceId":"voice-mic","gainDb":0,"muted":true,"preampPercent":100}),
        ] {
            let out = evaluate(strip, json!({}));
            assert_eq!(out.fixed_send_peak, 0.0);
            assert_eq!(out.node_outputs["bus-1"][0], 0.0);
            assert_eq!(out.master[0], 0.0);
        }
        // Hard main pan: direct moves, independent send pan does not.
        let panned = evaluate(
            json!({"sourceId":"voice-mic","gainDb":0,"muted":false,"preampPercent":100,"pan":-1}),
            json!({}),
        );
        assert!((panned.fixed_send_peak - unity.fixed_send_peak).abs() < 1e-6);
        // Soloing the additional input gates the fixed send
        // (and the fixed direct path) out of Master.
        let cfg = config(json!({
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"wasapi-loopback","inputGroup":"render-loopback","deviceId":"{spk}"}],
            "strips": [
                {"sourceId":"voice-mic","gainDb":0,"muted":false,"preampPercent":100},
                {"sourceId":"input-1","gainDb":0,"muted":false,"solo":true,"preampPercent":100,"panLeft":-1,"panRight":1}
            ],
            "buses": [{"id":"bus-1","gainDb":0,"panLeft":-1,"panRight":1,"preampPercent":100}],
            "routes": [
                {"id":"send","fromId":"voice-mic","toId":"bus-1","enabled":true,"gainDb":0,"pan":0},
                {"id":"main","fromId":"input-1","toId":"master-in","enabled":true,"gainDb":0,"mainOutput":true}
            ]
        }));
        let inputs = HashMap::from([
            ("voice-mic".to_string(), block(0.5)),
            ("input-1".to_string(), block(0.25)),
        ]);
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &["voice-mic", "input-1"]);
        assert_eq!(out.fixed_send_peak, 0.0, "solo elsewhere must gate the send");
    }

    #[test]
    fn fixed_send_passes_bus_chain_once() {
        // Fixed -> Bus send passes the Bus insert chain
        // (callback halves the block) before Bus fader -> Master;
        // the fixed direct path does not. Dual pan L100/R100 on
        // the Bus keeps stereo intact.
        let cfg = config(json!({
            "strips": [{"sourceId":"voice-mic","gainDb":0,"muted":false,"preampPercent":100}],
            "buses": [{"id":"bus-1","gainDb":0,"panLeft":-1,"panRight":1,"preampPercent":100}],
            "routes": [
                {"id":"send","fromId":"voice-mic","toId":"bus-1","enabled":true,"gainDb":0,"pan":0}
            ]
        }));
        let mut graph = MixerGraph::new();
        let inputs = HashMap::from([("voice-mic".to_string(), block(0.5))]);
        let mut output = GraphOutput::default();
        let mut calls = 0;
        graph.evaluate_into_with_bus_process(
            &cfg,
            &inputs,
            &["voice-mic"],
            &[],
            &mut output,
            &mut |bus_id, block, _stats| {
                assert_eq!(bus_id, "bus-1");
                calls += 1;
                for sample in block.iter_mut() {
                    *sample *= 0.5;
                }
            },
        );
        assert_eq!(calls, 1, "Bus chain runs exactly once per block");
        // Direct 0.5 + send pan centre (CENTRE) -> Bus chain x0.5.
        assert!((output.master[0] - (0.5 + 0.5 * CENTRE * 0.5)).abs() < 1e-6, "{}", output.master[0]);
        assert!((output.master[1] - (0.5 + 0.5 * CENTRE * 0.5)).abs() < 1e-6);
    }

    #[test]
    fn bus_input_stats_split_loop_and_other_contributions() {
        // Fixed send (other, 0.5 through centre send pan) and the
        // additional input (loop, 0.25 main to Bus) sum into the
        // Bus chain; the guard stats must report them separately,
        // never as the summed 0.5*CENTRE+0.25 envelope.
        let cfg = config(json!({
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"wasapi-loopback","inputGroup":"render-loopback","deviceId":"{spk}"}],
            "strips": [
                {"sourceId":"voice-mic","gainDb":0,"muted":false,"preampPercent":100},
                {"sourceId":"input-1","gainDb":0,"muted":false,"preampPercent":100,"panLeft":-1,"panRight":1}
            ],
            "buses": [{"id":"bus-1","gainDb":0,"panLeft":-1,"panRight":1,"preampPercent":100}],
            "routes": [
                {"id":"send","fromId":"voice-mic","toId":"bus-1","enabled":true,"gainDb":0,"pan":0},
                {"id":"main","fromId":"input-1","toId":"bus-1","enabled":true,"gainDb":0,"mainOutput":true},
                {"id":"busmain","fromId":"bus-1","toId":"master-in","enabled":true,"gainDb":0,"mainOutput":true}
            ]
        }));
        let inputs = HashMap::from([
            ("voice-mic".to_string(), block(0.5)),
            ("input-1".to_string(), block(0.25)),
        ]);
        let mut output = GraphOutput::default();
        let mut seen: Option<BusInputStats> = None;
        MixerGraph::new().evaluate_into_with_bus_process(
            &cfg,
            &inputs,
            &["voice-mic", "input-1"],
            &[],
            &mut output,
            &mut |_bus_id, _block, stats| {
                seen = Some(stats);
            },
        );
        let stats = seen.expect("bus process called");
        // The render-loopback route gain is corrected to the
        // -12 dB self-capture cap before the Bus, so the loop
        // contribution arrives at 0.25 * 10^(-12/20).
        let loop_expected = 0.25 * 10f32.powf(-12.0 / 20.0);
        assert!((stats.loop_peak - loop_expected).abs() < 1e-6, "loop_peak={}", stats.loop_peak);
        assert!((stats.loop_rms - loop_expected).abs() < 1e-6, "loop_rms={}", stats.loop_rms);
        assert!(
            (stats.other_peak - 0.5 * CENTRE).abs() < 1e-6,
            "other_peak={}",
            stats.other_peak
        );
        assert!(
            (stats.other_rms - 0.5 * CENTRE).abs() < 1e-6,
            "other_rms={}",
            stats.other_rms
        );
    }

    #[test]
    fn send_pan_and_follow_main_pan() {
        // Fixed pan hard right + send Follow Main Pan: both the
        // direct path and the Bus send land hard right.
        let cfg = config(json!({
            "strips": [{"sourceId":"voice-mic","gainDb":0,"pan":1.0}],
            "buses": [{"id":"live-bus","gainDb":0}],
            "routes": [
                {"id":"send","fromId":"voice-mic","toId":"live-bus","enabled":true,"gainDb":0,"followMainPan":true,"pan":-1.0}
            ]
        }));
        let inputs = HashMap::from([("voice-mic".to_string(), block(0.5))]);
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &["voice-mic"]);
        assert_eq!(out.master[0], 0.0);
        assert!((out.master[1] - 1.0).abs() < 1e-6, "{}", out.master[1]);
        // Additional dual pan both hard right into the Bus:
        // left killed, both channels sum on the right (legacy
        // single pan normalized).
        let cfg = config(json!({
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-1}"}],
            "strips": [{"sourceId":"input-1","gainDb":0,"pan":-1.0,"panLeft":1.0,"panRight":1.0}],
            "buses": [{"id":"live-bus","gainDb":0}],
            "routes": [
                {"id":"main","fromId":"input-1","toId":"live-bus","enabled":true,"gainDb":0,"mainOutput":true}
            ]
        }));
        let inputs = HashMap::from([("input-1".to_string(), block(0.5))]);
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &[]);
        assert_eq!(out.master[0], 0.0);
        assert!((out.master[1] - 1.0).abs() < 1e-6, "{}", out.master[1]);
    }

    #[test]
    fn hidden_bus_routes_are_silent() {
        // Additional main output to the second (hidden) bus is
        // OFF; Bus->Bus and legacy destination sends sound
        // nowhere. Only the displayed Bus reaches Master.
        let cfg = config(json!({
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-1}"}],
            "strips": [{"sourceId":"input-1","gainDb":0}],
            "buses": [{"id":"live-bus","gainDb":0},{"id":"mix-bus","gainDb":-6}],
            "routes": [
                {"id":"r1","fromId":"input-1","toId":"mix-bus","enabled":true,"gainDb":0,"mainOutput":true},
                {"id":"r2","fromId":"mix-bus","toId":"live-bus","enabled":true,"gainDb":0},
                {"id":"r3","fromId":"live-bus","toId":"fluxer-live","enabled":true,"gainDb":0},
                {"id":"new","fromId":"input-1","toId":"discord-bot","enabled":true,"gainDb":0}
            ]
        }));
        let inputs = HashMap::from([("input-1".to_string(), block(0.5))]);
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &[]);
        assert!(out.master.iter().all(|v| *v == 0.0));
        assert!(!out.node_outputs.contains_key("mix-bus"));
    }

    #[test]
    fn hidden_feedback_leg_does_not_circulate() {
        // Bus -> additional legacy leg is hidden routing: the
        // additional -> Bus -> Master path is stable block to
        // block, nothing circulates or grows.
        let cfg = config(json!({
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-1}"}],
            "strips": [{"sourceId":"input-1","gainDb":0}],
            "buses": [{"id":"live-bus","gainDb":0}],
            "routes": [
                {"id":"main","fromId":"input-1","toId":"live-bus","enabled":true,"gainDb":0,"mainOutput":true},
                {"id":"back","fromId":"live-bus","toId":"input-1","enabled":true,"gainDb":12}
            ]
        }));
        let mut graph = MixerGraph::new();
        let inputs = HashMap::from([("input-1".to_string(), block(0.5))]);
        for _ in 0..50 {
            let out = graph.evaluate(&cfg, &inputs, &[]);
            assert!((out.master[0] - 0.5).abs() < 1e-6, "{}", out.master[0]);
        }
    }

    #[test]
    fn inactive_additional_is_silent_fixed_inactive_ignored() {
        // Fixed track-off is not displayed: saved inactive does
        // not silence the fixed track.
        let cfg = config(json!({
            "strips": [{"sourceId":"voice-mic","gainDb":0,"muted":false,"inactive":true}]
        }));
        let inputs = HashMap::from([("voice-mic".to_string(), block(0.5))]);
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &[]);
        assert!((out.master[0] - 0.5).abs() < 1e-6);
        // Additional track-off is displayed and silences it.
        let cfg = config(json!({
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-1}"}],
            "strips": [{"sourceId":"input-1","gainDb":0,"inactive":true}],
            "routes": [{"id":"main","fromId":"input-1","toId":"master-in","enabled":true,"gainDb":0,"mainOutput":true}]
        }));
        let inputs = HashMap::from([("input-1".to_string(), block(0.5))]);
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &[]);
        assert!(out.master.iter().all(|v| *v == 0.0));
    }

    #[test]
    fn master_settings_are_neutral() {
        // Master is meter-only: saved gain/mute/pan/output
        // preamp shape nothing; the fixed track sounds at its
        // displayed strip settings exactly once.
        let cfg = config(json!({
            "settings": {"masterGainDb": -60, "masterMuted": true, "masterPan": 1.0, "legacyMasterPan": 1.0, "masterOutputPreampPercent": 398},
            "strips": [{"sourceId":"voice-mic","gainDb":0}],
            "masterInserts": [{"id":"m1","path":"C:/m.vst3","classId":"FF","enabled":true}]
        }));
        let inputs = HashMap::from([("voice-mic".to_string(), block(0.5))]);
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &["voice-mic"]);
        assert!((out.master[0] - 0.5).abs() < 1e-6);
        assert!((out.master[1] - 0.5).abs() < 1e-6);
    }

    #[test]
    fn solo_gates_fixed_and_send() {
        // Soloing the additional input (main output to Bus)
        // gates the fixed direct path and the fixed Bus send;
        // the additional input passes at unity.
        let cfg = config(json!({
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-1}"}],
            "strips": [
                {"sourceId":"voice-mic","gainDb":0},
                {"sourceId":"input-1","gainDb":0,"solo":true}
            ],
            "buses": [{"id":"live-bus","gainDb":0}],
            "routes": [
                {"id":"main","fromId":"input-1","toId":"live-bus","enabled":true,"gainDb":0,"mainOutput":true},
                {"id":"send","fromId":"voice-mic","toId":"live-bus","enabled":true,"gainDb":0}
            ]
        }));
        let inputs = HashMap::from([
            ("voice-mic".to_string(), block(0.5)),
            ("input-1".to_string(), block(0.25)),
        ]);
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &["voice-mic"]);
        assert!((out.master[0] - 0.25).abs() < 1e-6, "{}", out.master[0]);
    }

    #[test]
    fn send_pan_is_independent_of_main_pan_and_fader_bottom_is_silent() {
        // Fixed main pan hard right, send pan hard left with
        // Follow Main Pan off: the send sounds on the left,
        // the direct path on the right.
        let cfg = config(json!({
            "strips": [{"sourceId":"voice-mic","gainDb":0,"pan":1.0}],
            "buses": [{"id":"live-bus","gainDb":0}],
            "routes": [
                {"id":"send","fromId":"voice-mic","toId":"live-bus","enabled":true,"gainDb":0,"followMainPan":false,"pan":-1.0}
            ]
        }));
        let inputs = HashMap::from([("voice-mic".to_string(), block(0.5))]);
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &["voice-mic"]);
        assert!((out.master[0] - 0.5).abs() < 1e-6, "{}", out.master[0]);
        assert!((out.master[1] - 0.5).abs() < 1e-6, "{}", out.master[1]);
        // Additional fader bottom (-60 = -inf) is exact silence.
        let cfg = config(json!({
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-1}"}],
            "strips": [{"sourceId":"input-1","gainDb":-60}],
            "routes": [
                {"id":"main","fromId":"input-1","toId":"master-in","enabled":true,"gainDb":0,"mainOutput":true}
            ]
        }));
        let inputs = HashMap::from([("input-1".to_string(), block(0.5))]);
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &[]);
        assert!(out.master.iter().all(|v| *v == 0.0));
    }

    #[test]
    fn solo_through_bus_and_hidden_solo_ignored() {
        // Soloed additional input reaches Master through the
        // Bus; fixed is gated, hidden inputs/buses are silent.
        let cfg = config(json!({
            "sources": [
                {"id":"input-1","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-1}"},
                {"id":"input-2","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-2}"}
            ],
            "strips": [
                {"sourceId":"voice-mic","gainDb":0},
                {"sourceId":"input-1","gainDb":0,"solo":true},
                {"sourceId":"input-2","gainDb":0}
            ],
            "buses": [{"id":"live-bus","gainDb":0},{"id":"mix-bus","gainDb":0}],
            "routes": [
                {"id":"a","fromId":"input-1","toId":"live-bus","enabled":true,"gainDb":0,"mainOutput":true},
                {"id":"d","fromId":"input-2","toId":"master-in","enabled":true,"gainDb":0,"mainOutput":true}
            ]
        }));
        let inputs = HashMap::from([
            ("voice-mic".to_string(), block(0.5)),
            ("input-1".to_string(), block(0.25)),
            ("input-2".to_string(), block(0.5)),
        ]);
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &["voice-mic"]);
        assert!((out.master[0] - 0.25).abs() < 1e-6, "{}", out.master[0]);
        // A hidden solo strip must not gate the displayed graph.
        let cfg = config(json!({
            "sources": [
                {"id":"input-1","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-1}"},
                {"id":"input-2","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-2}"}
            ],
            "strips": [
                {"sourceId":"input-1","gainDb":0},
                {"sourceId":"input-2","gainDb":0,"solo":true}
            ],
            "routes": [
                {"id":"a","fromId":"input-1","toId":"master-in","enabled":true,"gainDb":0,"mainOutput":true},
                {"id":"d","fromId":"input-2","toId":"master-in","enabled":true,"gainDb":0,"mainOutput":true}
            ]
        }));
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &[]);
        // Fixed 0.5 + additional 0.25; hidden solo gates nothing.
        assert!((out.master[0] - 0.75).abs() < 1e-6, "{}", out.master[0]);
    }

    #[test]
    fn plan_cached_by_revision_and_input_keys() {
        let profile = |revision: u64, gain: f32| {
            json!({
                "revision": revision,
                "strips": [{"sourceId":"voice-mic","gainDb":gain}]
            })
        };
        let inputs = HashMap::from([("voice-mic".to_string(), block(0.5))]);
        let mut graph = MixerGraph::new();
        let out = graph.evaluate(&config(profile(7, 0.0)), &inputs, &["voice-mic"]);
        assert!((out.master[0] - 0.5).abs() < 1e-6);
        assert_eq!(graph.plan_builds, 1);
        // Same revision + same displayed input keys: plan reused.
        let out = graph.evaluate(&config(profile(7, 0.0)), &inputs, &["voice-mic"]);
        assert!((out.master[0] - 0.5).abs() < 1e-6);
        assert_eq!(graph.plan_builds, 1);
        // New revision: rebuilt, new gain applies.
        let out = graph.evaluate(&config(profile(8, -6.0)), &inputs, &["voice-mic"]);
        assert!((out.master[0] - 0.5 * db_to_gain(-6.0)).abs() < 1e-5);
        assert_eq!(graph.plan_builds, 2);
        // A hidden legacy input key neither sounds nor rebuilds.
        let mut more = inputs.clone();
        more.insert("input-2".to_string(), block(0.25));
        let out = graph.evaluate(&config(profile(8, -6.0)), &more, &["voice-mic"]);
        assert!((out.master[0] - 0.5 * db_to_gain(-6.0)).abs() < 1e-5);
        assert_eq!(graph.plan_builds, 2);
        // Deferred drag: same revision, new configure sequence
        // with a new gain rebuilds; identical sequence reuses.
        let drag = |sequence: u64, revision: u64, gain: f32| {
            json!({
                "revision": revision, "configureSequence": sequence,
                "strips": [{"sourceId":"voice-mic","gainDb":gain}]
            })
        };
        let out = graph.evaluate(&config(drag(1, 8, -12.0)), &inputs, &["voice-mic"]);
        assert!((out.master[0] - 0.5 * db_to_gain(-12.0)).abs() < 1e-5);
        let builds = graph.plan_builds;
        let _ = graph.evaluate(&config(drag(1, 8, -12.0)), &inputs, &["voice-mic"]);
        assert_eq!(graph.plan_builds, builds);
        let out = graph.evaluate(&config(drag(2, 9, -12.0)), &inputs, &["voice-mic"]);
        assert!((out.master[0] - 0.5 * db_to_gain(-12.0)).abs() < 1e-5);
        assert_eq!(graph.plan_builds, builds + 1);
        // Revision 0 never caches.
        let builds = graph.plan_builds;
        let _ = graph.evaluate(&config(profile(0, 0.0)), &inputs, &["voice-mic"]);
        let _ = graph.evaluate(&config(profile(0, 0.0)), &inputs, &["voice-mic"]);
        assert_eq!(graph.plan_builds, builds + 2);
    }

    #[test]
    fn evaluate_into_reuses_scratch_without_stale_signal() {
        let cfg = config(json!({
            "revision": 11,
            "strips": [{"sourceId":"voice-mic","gainDb":0}],
            "buses": [{"id":"live-bus","gainDb":0}],
            "routes": [
                {"id":"send","fromId":"voice-mic","toId":"live-bus","enabled":true,"gainDb":0}
            ]
        }));
        let mut graph = MixerGraph::new();
        let mut out = GraphOutput::default();
        let loud = HashMap::from([("voice-mic".to_string(), block(0.5))]);
        graph.evaluate_into(&cfg, &loud, &["voice-mic"], &[], &mut out);
        assert!((out.master[0] - (0.5 + 0.5 * CENTRE)).abs() < 1e-6);
        let buffer_ptr = out.master.as_ptr();
        // Silent next block into the same scratch: no residue,
        // allocation reused.
        let silent = HashMap::from([("voice-mic".to_string(), block(0.0))]);
        graph.evaluate_into(&cfg, &silent, &["voice-mic"], &[], &mut out);
        assert!(out.master.iter().all(|sample| *sample == 0.0));
        assert!(out.node_outputs["live-bus"].iter().all(|sample| *sample == 0.0));
        assert_eq!(out.master.as_ptr(), buffer_ptr);
        // A profile without that bus must not leave its node
        // output behind (the synthesized Bus is bus-1).
        let cfg = config(json!({
            "revision": 12,
            "strips": [{"sourceId":"voice-mic","gainDb":0}]
        }));
        graph.evaluate_into(&cfg, &loud, &["voice-mic"], &[], &mut out);
        assert!(!out.node_outputs.contains_key("live-bus"));
        assert!((out.master[0] - 0.5).abs() < 1e-6);
    }

    #[test]
    fn empty_routes_fixed_canonical_additional_off() {
        // Empty saved route table: fixed main and Bus->Master
        // are canonical, additional output is OFF, hidden
        // inputs are silent.
        let cfg = config(json!({
            "sources": [
                {"id":"input-1","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-1}","channelPairStart":0},
                {"id":"input-2","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-2}","channelPairStart":0}
            ]
        }));
        let inputs = HashMap::from([
            ("voice-mic".to_string(), block(0.25)),
            ("input-1".to_string(), block(0.5)),
            ("input-2".to_string(), block(0.5)),
        ]);
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &["voice-mic"]);
        assert!((out.master[0] - 0.25).abs() < 1e-6, "{}", out.master[0]);
    }

    #[test]
    fn legacy_output_preamp_ignored_input_preamp_max_12db() {
        // Output preamp removed: legacy values shape nothing,
        // and a legacy parallel send does not double the fixed
        // track (canonical main route sounds exactly once).
        for legacy in [200, 0] {
            let cfg = config(json!({
                "strips": [{"sourceId":"voice-mic","gainDb":0,"preampPercent":100,"outputPreampPercent":legacy}],
                "routes": [
                    {"id":"send","fromId":"voice-mic","toId":"discord-bot","enabled":true,"gainDb":0}
                ]
            }));
            let inputs = HashMap::from([("voice-mic".to_string(), block(0.25))]);
            let out = MixerGraph::new().evaluate(&cfg, &inputs, &["voice-mic"]);
            assert!((out.master[0] - 0.25).abs() < 1e-6, "{}", out.master[0]);
            assert!((out.node_outputs["voice-mic"][0] - 0.25 * CENTRE).abs() < 1e-6);
        }
        // Input preamp extends to 398% (+12.0 dB).
        let cfg = config(json!({
            "strips": [{"sourceId":"voice-mic","gainDb":0,"preampPercent":398}]
        }));
        assert_eq!(cfg.voice_strip.preamp_percent, 398.0);
        let inputs = HashMap::from([("voice-mic".to_string(), block(0.1))]);
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &[]);
        assert!((out.master[0] - 0.398).abs() < 1e-6);
    }

    #[test]
    fn graph_has_no_pre_master_voice_mute_gate() {
        // Call mute/PTT gate Master OUT once in main.rs; the
        // graph sums fixed direct + fixed send + additional
        // through the Bus ungated. The Monitor switch route
        // adds nothing.
        let cfg = config(json!({
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-1}"}],
            "strips": [{"sourceId":"voice-mic","gainDb":0},{"sourceId":"input-1","gainDb":0}],
            "buses": [{"id":"live-bus","gainDb":0}],
            "routes": [
                {"id":"send","fromId":"voice-mic","toId":"live-bus","enabled":true,"gainDb":0},
                {"id":"main","fromId":"input-1","toId":"live-bus","enabled":true,"gainDb":0,"mainOutput":true},
                {"id":"cue","fromId":"voice-mic","toId":"master-in","masterDestination":"local-monitor","enabled":true,"gainDb":0}
            ]
        }));
        let inputs = HashMap::from([
            ("voice-mic".to_string(), block(0.5)),
            ("input-1".to_string(), block(0.25)),
        ]);
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &["voice-mic"]);
        let expected = 0.5 + 0.5 * CENTRE + 0.25;
        assert!((out.master[0] - expected).abs() < 1e-6, "{} vs {expected}", out.master[0]);
        assert!(cfg.monitor_playback_enabled());
    }

    #[test]
    fn duplicate_and_legacy_routes_do_not_double() {
        // Duplicate Master routes and legacy destination routes
        // collapse to the one canonical path per displayed
        // track; the Monitor switch sums nowhere.
        let cfg = config(json!({
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-1}"}],
            "routes": [
                {"id":"a","fromId":"voice-mic","toId":"master-in","masterDestination":"fluxer-voice","enabled":true,"gainDb":0,"mainOutput":true},
                {"id":"b","fromId":"input-1","toId":"discord-bot","enabled":true,"gainDb":0},
                {"id":"c","fromId":"input-1","toId":"master-in","masterDestination":"discord-bot","enabled":true,"gainDb":-6,"mainOutput":true},
                {"id":"d","fromId":"voice-mic","toId":"master-in","masterDestination":"local-monitor","enabled":true,"gainDb":0},
                {"id":"e","fromId":"input-1","toId":"master-in","enabled":true,"gainDb":0,"mainOutput":true}
            ]
        }));
        let inputs = HashMap::from([
            ("voice-mic".to_string(), block(0.5)),
            ("input-1".to_string(), block(0.25)),
        ]);
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &[]);
        // Fixed 0.5 once + additional 0.25 once.
        assert!((out.master[0] - 0.75).abs() < 1e-6, "{}", out.master[0]);
        assert!(cfg.monitor_playback_enabled());
    }

    #[test]
    fn direct_share_audio_suppresses_additional_in_master() {
        // Designated-output audio sounds direct outside the
        // mixer: the additional input capturing it stays out
        // of Master; hidden inputs never contribute either way.
        let cfg = config(json!({
            "sources": [
                {"id":"input-1","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-1}"},
                {"id":"input-2","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-2}"}
            ],
            "buses": [{"id":"live-bus","gainDb":0}],
            "routes": [
                {"id":"main","fromId":"input-1","toId":"live-bus","enabled":true,"gainDb":0,"mainOutput":true},
                {"id":"bus-out","fromId":"live-bus","toId":"master-in","enabled":true,"gainDb":0,"mainOutput":true},
                {"id":"d2","fromId":"input-2","toId":"master-in","enabled":true,"gainDb":0,"mainOutput":true}
            ]
        }));
        let inputs = HashMap::from([
            ("voice-mic".to_string(), block(0.5)),
            ("input-1".to_string(), block(0.25)),
            ("input-2".to_string(), block(0.25)),
        ]);
        let mut graph = MixerGraph::new();
        let mut out = GraphOutput::default();
        graph.evaluate_into(&cfg, &inputs, &["voice-mic"], &["input-1".to_string()], &mut out);
        assert!((out.master[0] - 0.5).abs() < 1e-6, "{}", out.master[0]);
        // Suppression proof: an audible would-be contribution
        // was measured on the excluded route, not just flagged.
        assert!(out.suppressed_routes >= 1, "{}", out.suppressed_routes);
        assert!(out.suppressed_peak > 0.1, "{}", out.suppressed_peak);
        // Release: the same input sounds again and the proof
        // counters reset (no stale suppression claim).
        graph.evaluate_into(&cfg, &inputs, &["voice-mic"], &[], &mut out);
        assert!((out.master[0] - 0.75).abs() < 1e-6, "{}", out.master[0]);
        assert_eq!(out.suppressed_routes, 0);
        assert_eq!(out.suppressed_peak, 0.0);
        // Muted suppressed source: the route could not have
        // sounded, so it is not counted as suppression proof.
        let muted_cfg = config(json!({
            "sources": [
                {"id":"input-1","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-1}"}
            ],
            "strips": [{"sourceId":"input-1","muted":true}],
            "buses": [{"id":"live-bus","gainDb":0}],
            "routes": [
                {"id":"main","fromId":"input-1","toId":"live-bus","enabled":true,"gainDb":0,"mainOutput":true}
            ]
        }));
        graph.evaluate_into(&muted_cfg, &inputs, &["voice-mic"], &["input-1".to_string()], &mut out);
        assert_eq!(out.suppressed_routes, 0, "muted route must not count as would-have-sounded");
        assert_eq!(out.suppressed_peak, 0.0);
        // Silent suppressed source: structural suppression
        // only -- routes counted, peak honestly zero.
        let silent_inputs = HashMap::from([
            ("voice-mic".to_string(), block(0.5)),
            ("input-1".to_string(), block(0.0)),
        ]);
        graph.evaluate_into(&cfg, &silent_inputs, &["voice-mic"], &["input-1".to_string()], &mut out);
        assert!(out.suppressed_routes >= 1);
        assert_eq!(out.suppressed_peak, 0.0);
        // Bus muted downstream: the excluded signal could
        // never reach Master, so it is not counted as
        // suppression proof (routes/peak stay 0) even though
        // the source is audible into the Bus.
        let bus_only_cfg = config(json!({
            "sources": [
                {"id":"input-1","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-1}"}
            ],
            "buses": [{"id":"live-bus","gainDb":0,"muted":true}],
            "routes": [
                {"id":"main","fromId":"input-1","toId":"live-bus","enabled":true,"gainDb":0,"mainOutput":true}
            ]
        }));
        graph.evaluate_into(&bus_only_cfg, &inputs, &["voice-mic"], &["input-1".to_string()], &mut out);
        assert_eq!(out.suppressed_routes, 0, "muted-bus path must not count as would-have-sounded into Master");
        assert_eq!(out.suppressed_peak, 0.0);
    }

    #[test]
    fn overlap_would_sound_uses_graph_plan_and_exclusion_stops_master() {
        // Cross-category additional input (capture pair) routed
        // to Master while a direct track sounds: the effective
        // would-sound judgment (graph plan: solo, Bus
        // downstream, summed gain; live capture; chain
        // fault/loading) decides the pre-evaluation exclusion.
        let profile = |extra: serde_json::Value| {
            let mut base = json!({
                "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"asio-loopback","inputGroup":"capture","deviceId":"{if-1}"}],
                "strips": [{"sourceId":"input-1","gainDb":0,"preampPercent":100}],
                "routes": [
                    {"id":"main","fromId":"input-1","toId":"master-in","enabled":true,"gainDb":0,"mainOutput":true}
                ]
            });
            if let (Some(base_obj), Some(extra_obj)) = (base.as_object_mut(), extra.as_object()) {
                for (key, value) in extra_obj {
                    base_obj.insert(key.clone(), value.clone());
                }
            }
            config(base)
        };
        let inputs = HashMap::from([
            ("voice-mic".to_string(), block(0.5)),
            ("input-1".to_string(), block(0.25)),
        ]);
        let live = SourceSoundState {capture_live: true, chain_silent: false, bus_chain_silent: false};
        let mut graph = MixerGraph::new();
        let cfg = profile(json!({}));
        assert!(graph.source_would_sound_into_master(&cfg, &inputs, "input-1", live));
        // Excluded before evaluation: additional signal does
        // not enter Master; released (separation proven), the
        // same signal returns.
        let mut out = GraphOutput::default();
        graph.evaluate_into(&cfg, &inputs, &["voice-mic"], &["input-1".to_string()], &mut out);
        assert!((out.master[0] - 0.5).abs() < 1e-6, "{}", out.master[0]);
        graph.evaluate_into(&cfg, &inputs, &["voice-mic"], &[], &mut out);
        assert!((out.master[0] - 0.75).abs() < 1e-6, "{}", out.master[0]);
        // Capture not actually running / chain fault-loading
        // silent: not would-sound (residual is zeroed by the
        // caller, fault chain zeroes the track).
        assert!(!graph.source_would_sound_into_master(
            &cfg, &inputs, "input-1",
            SourceSoundState {capture_live: false, ..live},
        ));
        assert!(!graph.source_would_sound_into_master(
            &cfg, &inputs, "input-1",
            SourceSoundState {chain_silent: true, ..live},
        ));
        // Solo on the fixed track gates the additional route
        // in the same plan evaluation uses.
        let solo_cfg = profile(json!({
            "strips": [
                {"sourceId":"voice-mic","gainDb":0,"preampPercent":100,"solo":true},
                {"sourceId":"input-1","gainDb":0,"preampPercent":100}
            ],
            "routes": [
                {"id":"fixed","fromId":"voice-mic","toId":"master-in","enabled":true,"gainDb":0,"mainOutput":true},
                {"id":"main","fromId":"input-1","toId":"master-in","enabled":true,"gainDb":0,"mainOutput":true}
            ]
        }));
        assert!(!graph.source_would_sound_into_master(&solo_cfg, &inputs, "input-1", live));
        // Summed known gain at/below -70 dB cannot sound
        // audibly even at full scale...
        let quiet_cfg = profile(json!({
            "strips": [{"sourceId":"input-1","gainDb":-59,"preampPercent":10}],
            "routes": [
                {"id":"main","fromId":"input-1","toId":"master-in","enabled":true,"gainDb":0,"mainOutput":true}
            ]
        }));
        assert!(!graph.source_would_sound_into_master(&quiet_cfg, &inputs, "input-1", live));
        // ...but iLIMIT +48 on the chain brings it back...
        let boosted_cfg = profile(json!({
            "strips": [{"sourceId":"input-1","gainDb":-59,"preampPercent":10,"inserts":[
                {"id":"lim","name":"iLIMIT","path":"","classId":null,"enabled":true,"bypassed":false,
                 "builtinKind":"gain","builtinParams":{"gainDb":48}}
            ]}],
            "routes": [
                {"id":"main","fromId":"input-1","toId":"master-in","enabled":true,"gainDb":0,"mainOutput":true}
            ]
        }));
        assert!(graph.source_would_sound_into_master(&boosted_cfg, &inputs, "input-1", live));
        // ...and unknown external insert gain is never judged
        // inaudible from the known sum alone.
        let external_cfg = profile(json!({
            "strips": [{"sourceId":"input-1","gainDb":-59,"preampPercent":10,"inserts":[
                {"id":"ext","name":"Boost","path":"C:/boost.vst3","classId":"AA","enabled":true,"bypassed":false}
            ]}],
            "routes": [
                {"id":"main","fromId":"input-1","toId":"master-in","enabled":true,"gainDb":0,"mainOutput":true}
            ]
        }));
        assert!(graph.source_would_sound_into_master(&external_cfg, &inputs, "input-1", live));
        // Bus downstream muted / Bus chain silent: the Bus
        // path cannot reach Master.
        let bus_cfg = |muted: bool| profile(json!({
            "buses": [{"id":"bus-1","gainDb":0,"preampPercent":100,"muted":muted}],
            "routes": [
                {"id":"main","fromId":"input-1","toId":"bus-1","enabled":true,"gainDb":0,"mainOutput":true},
                {"id":"bus-out","fromId":"bus-1","toId":"master-in","enabled":true,"gainDb":0,"mainOutput":true}
            ]
        }));
        assert!(graph.source_would_sound_into_master(&bus_cfg(false), &inputs, "input-1", live));
        assert!(!graph.source_would_sound_into_master(&bus_cfg(true), &inputs, "input-1", live));
        assert!(!graph.source_would_sound_into_master(
            &bus_cfg(false), &inputs, "input-1",
            SourceSoundState {bus_chain_silent: true, ..live},
        ));
    }

    #[test]
    fn monitor_route_is_playback_switch_only_no_cue_mix() {
        // Additional output OFF + Monitor switch: silent in
        // Master, playback switch on.
        let cue_only = config(json!({
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-1}"}],
            "routes": [
                {"id":"cue","fromId":"input-1","toId":"master-in","masterDestination":"local-monitor","enabled":true,"gainDb":0}
            ]
        }));
        let inputs = HashMap::from([("input-1".to_string(), block(0.5))]);
        let out = MixerGraph::new().evaluate(&cue_only, &inputs, &[]);
        assert_eq!(out.master[0], 0.0);
        assert!(cue_only.monitor_playback_enabled());
        // Transmitting additional input: Monitor route gain/pan
        // shape nothing; Master carries it exactly once.
        let also_sent = config(json!({
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-1}"}],
            "routes": [
                {"id":"cue","fromId":"input-1","toId":"master-in","masterDestination":"local-monitor","enabled":true,"gainDb":-6,"pan":-1},
                {"id":"main","fromId":"input-1","toId":"master-in","enabled":true,"gainDb":0,"mainOutput":true}
            ]
        }));
        let out = MixerGraph::new().evaluate(&also_sent, &inputs, &[]);
        assert!((out.master[0] - 0.5).abs() < 1e-6);
        assert!((out.master[1] - 0.5).abs() < 1e-6);
        // Muted/disabled Monitor switch: playback off, Master
        // unchanged.
        for cue in [
            json!({"id":"cue","fromId":"input-1","toId":"master-in","masterDestination":"local-monitor","enabled":true,"gainDb":0,"muted":true}),
            json!({"id":"cue","fromId":"input-1","toId":"master-in","masterDestination":"local-monitor","enabled":false,"gainDb":0}),
        ] {
            let cfg = config(json!({
                "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-1}"}],
                "routes": [cue, {"id":"main","fromId":"input-1","toId":"master-in","enabled":true,"gainDb":0,"mainOutput":true}]
            }));
            assert!(!cfg.monitor_playback_enabled());
            let out = MixerGraph::new().evaluate(&cfg, &inputs, &[]);
            assert!((out.master[0] - 0.5).abs() < 1e-6);
        }
        // Soloing a cue-only additional input must not gate
        // the fixed track: the Monitor switch is not an
        // audible destination.
        let solo_cue = config(json!({
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-1}"}],
            "strips": [{"sourceId":"input-1","gainDb":0,"solo":true}],
            "routes": [
                {"id":"cue","fromId":"input-1","toId":"master-in","masterDestination":"local-monitor","enabled":true,"gainDb":0}
            ]
        }));
        let inputs = HashMap::from([
            ("voice-mic".to_string(), block(0.25)),
            ("input-1".to_string(), block(0.5)),
        ]);
        let out = MixerGraph::new().evaluate(&solo_cue, &inputs, &[]);
        assert!((out.master[0] - 0.25).abs() < 1e-6, "{}", out.master[0]);
    }

    #[test]
    fn only_displayed_additional_input_sounds() {
        // The displayed additional input muted on its own
        // strip: hidden inputs with routes stay silent, no
        // mirrored send is synthesized.
        let cfg = config(json!({
            "sources": [
                {"id":"input-1","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-1}","channelPairStart":0},
                {"id":"input-2","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-1}","channelPairStart":2},
                {"id":"input-3","kind":"mixer-input","inputKind":"wasapi-loopback","deviceId":"{render-1}","channelPairStart":0}
            ],
            "strips": [
                {"sourceId":"input-1","gainDb":0,"muted":true},
                {"sourceId":"input-2","gainDb":-6}
            ],
            "routes": [
                {"id":"a","fromId":"input-1","toId":"master-in","enabled":true,"gainDb":0,"mainOutput":true},
                {"id":"b","fromId":"input-2","toId":"master-in","enabled":true,"gainDb":0,"mainOutput":true}
            ]
        }));
        let inputs = HashMap::from([
            ("input-1".to_string(), block(0.5)),
            ("input-2".to_string(), block(0.5)),
            ("input-3".to_string(), block(0.5)),
        ]);
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &[]);
        assert!(out.master.iter().all(|v| *v == 0.0));
        // Unmuted at -6 dB the displayed input sounds at its
        // own strip gain, hidden inputs still silent.
        let cfg = config(json!({
            "sources": [
                {"id":"input-1","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-1}"},
                {"id":"input-2","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-2}"}
            ],
            "strips": [{"sourceId":"input-1","gainDb":-6}],
            "routes": [
                {"id":"a","fromId":"input-1","toId":"master-in","enabled":true,"gainDb":0,"mainOutput":true},
                {"id":"b","fromId":"input-2","toId":"master-in","enabled":true,"gainDb":0,"mainOutput":true}
            ]
        }));
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &[]);
        assert!((out.master[0] - 0.5 * db_to_gain(-6.0)).abs() < 1e-5, "{}", out.master[0]);
    }

    #[test]
    fn polluted_profile_sounds_only_displayed_minimal_graph() {
        // Extra loud/solo strips, buses, routes, Master
        // gain/mute/pan/preamp/inserts: Master OUT equals the
        // displayed minimal calculation exactly.
        let cfg = config(json!({
            "settings": {"masterGainDb": -60, "masterMuted": true, "masterPan": 1.0, "masterOutputPreampPercent": 398},
            "sources": [
                {"id":"input-1","kind":"mixer-input","enabled":false,"inputKind":"asio-loopback","deviceId":"{if-1}"},
                {"id":"input-2","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-2}"}
            ],
            "strips": [
                {"sourceId":"voice-mic","gainDb":0,"inactive":true},
                {"sourceId":"input-1","gainDb":0},
                {"sourceId":"input-2","gainDb":12,"solo":true}
            ],
            "buses": [
                {"id":"bus-1","gainDb":0},
                {"id":"bus-2","gainDb":12,"solo":true}
            ],
            "masterInserts": [{"id":"m1","path":"C:/m.vst3","classId":"FF","enabled":true}],
            "routes": [
                {"id":"main","fromId":"input-1","toId":"bus-1","enabled":true,"gainDb":12,"mainOutput":true},
                {"id":"dup","fromId":"input-1","toId":"master-in","enabled":true,"gainDb":12,"mainOutput":true},
                {"id":"hidden","fromId":"input-2","toId":"master-in","enabled":true,"gainDb":12,"mainOutput":true},
                {"id":"hb","fromId":"bus-2","toId":"master-in","enabled":true,"gainDb":12,"mainOutput":true},
                {"id":"send","fromId":"voice-mic","toId":"bus-1","enabled":true,"gainDb":-60}
            ]
        }));
        let inputs = HashMap::from([
            ("voice-mic".to_string(), block(0.5)),
            ("input-1".to_string(), block(0.25)),
            ("input-2".to_string(), block(1.0)),
            ("bus-2".to_string(), block(1.0)),
        ]);
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &["voice-mic"]);
        // Fixed direct 0.5 (send at -inf) + additional via Bus
        // 0.25. Nothing else, Master settings neutral.
        assert!((out.master[0] - 0.75).abs() < 1e-6, "{}", out.master[0]);
        assert!((out.master[1] - 0.75).abs() < 1e-6, "{}", out.master[1]);
        assert!(!out.node_outputs.contains_key("input-2"));
        assert!(!out.node_outputs.contains_key("bus-2"));
    }

    #[test]
    #[ignore = "bench: cargo test --release bench_graph_evaluate -- --ignored --nocapture"]
    fn bench_graph_evaluate_cache_hit() {
        // Full displayed graph (fixed + additional -> Bus +
        // fixed send), plan cache hit, as the audio loop runs
        // it every 5 ms tick. Best of 5 x 100k blocks.
        let cfg = config(json!({
            "revision": 21, "configureSequence": 3,
            "sources": [{"id":"input-1","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-1}","channelPairStart":0}],
            "strips": [
                {"sourceId":"voice-mic","gainDb":0,"preampPercent":100},
                {"sourceId":"input-1","gainDb":0,"preampPercent":100}
            ],
            "buses": [{"id":"bus-1","gainDb":0}],
            "routes": [
                {"id":"send","fromId":"voice-mic","toId":"bus-1","enabled":true,"gainDb":-6},
                {"id":"main","fromId":"input-1","toId":"bus-1","enabled":true,"gainDb":0,"mainOutput":true}
            ]
        }));
        let inputs = HashMap::from([
            ("voice-mic".to_string(), block(0.25)),
            ("input-1".to_string(), block(0.125)),
        ]);
        let mut graph = MixerGraph::new();
        let mut out = GraphOutput::default();
        graph.evaluate_into(&cfg, &inputs, &["voice-mic", "input-1"], &[], &mut out);
        assert!(out.master[0] > 0.0);
        let mut best = f64::MAX;
        for _ in 0..5 {
            let start = std::time::Instant::now();
            for _ in 0..100_000 {
                graph.evaluate_into(&cfg, &inputs, &["voice-mic", "input-1"], &[], &mut out);
            }
            best = best.min(start.elapsed().as_secs_f64() / 100_000.0);
        }
        eprintln!(
            "graph evaluate cache-hit: {:.2} us/block = {:.3}% of a core at 200 ticks/s (master[0]={})",
            best * 1e6,
            best / 0.005 * 100.0,
            out.master[0]
        );
        assert_eq!(graph.plan_builds, 1);
    }
}
