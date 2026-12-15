// SPDX-License-Identifier: AGPL-3.0-or-later
//! Real mixer graph evaluation: sends are actual audio paths.
//!
//! Every route in the profile is a send (source or bus -> bus,
//! Master) and is evaluated here. A legacy Monitor route is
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

use crate::config::{EngineConfig, RouteConfig, MASTER_IN_ID};
use crate::dsp::{apply_preamp, balance_matrix, db_to_gain, fader_gain_db, fixed_pan_matrix, mix_strip, sanitize, PanMatrix, Strip, BLOCK_FRAMES};
use std::collections::HashMap;
use std::sync::Arc;

/// Legacy destination ids that canonicalize into routing labels.
const LEGACY_DESTINATIONS: [&str; 4] =
    ["fluxer-voice", "fluxer-live", "discord-bot", "local-monitor"];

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

#[derive(Default)]
pub struct GraphOutput {
    /// Pre-master component: every Master route summed. The
    /// caller applies the single master stage once.
    pub master: Vec<f32>,
    /// Per-node main output, for bus meters.
    pub node_outputs: HashMap<String, Vec<f32>>,
}

impl MixerGraph {
    pub fn new() -> Self {
        Self::default()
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
        if key != (0, 0) {
            if let Some((cached_key, keys, plan)) = &self.cached_plan {
                if *cached_key == key
                    && keys.len() == inputs.len()
                    && keys.iter().all(|key| inputs.contains_key(key))
                {
                    return Arc::clone(plan);
                }
            }
        }
        let mut input_keys: Vec<String> = inputs.keys().cloned().collect();
        input_keys.sort();
        let plan = Arc::new(Self::build_plan(config, inputs));
        self.plan_builds += 1;
        if key != (0, 0) {
            self.cached_plan = Some((key, input_keys, Arc::clone(&plan)));
        }
        plan
    }

    fn build_plan(config: &EngineConfig, inputs: &HashMap<String, Vec<f32>>) -> GraphPlan {
        // Node set: strips, buses, and any route endpoint that is
        // not a destination (mixer inputs input-1/input-N, etc).
        let mut nodes: Vec<String> = Vec::new();
        let push_node = |id: &str, nodes: &mut Vec<String>| {
            if !LEGACY_DESTINATIONS.contains(&id) && id != MASTER_IN_ID && !nodes.iter().any(|n| n == id) {
                nodes.push(id.to_string());
            }
        };
        for (id, _) in &config.strips {
            push_node(id, &mut nodes);
        }
        for bus in &config.buses {
            push_node(&bus.id, &mut nodes);
        }
        for id in inputs.keys() {
            push_node(id, &mut nodes);
        }
        // Empty route table = silence: no canonical routes are
        // synthesized for voice or any mixer input.
        let owned_routes: Vec<RouteConfig> = config.routes.clone();
        let routes: &[RouteConfig] = &owned_routes;
        for route in routes {
            push_node(&route.from_id, &mut nodes);
            push_node(&route.to_id, &mut nodes);
        }
        let gains: Vec<Option<f32>> = config.effective_route_gains();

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
            &mut |_, _| {},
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
        bus_process: &mut dyn FnMut(&str, &mut [f32]),
    ) {
        let plan = self.plan_for(config, inputs);
        let routes: &[RouteConfig] = &plan.routes;
        let order: &[String] = &plan.order;

        // Reset scratch, retaining allocations. Stale node buffers
        // from a previous profile are dropped so bus meters can
        // never read a node that no longer exists.
        output.master.resize(BLOCK_FRAMES * 2, 0.0);
        output.master.fill(0.0);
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
        ) -> Option<(&'a [f32], f32, PanMatrix)> {
            let route = &plan.routes[index];
            // Direct share/screen audio is sounding outside the
            // mixer: sends from the same designated output stay
            // out of every bus and the master (assignments
            // preserved, reversible; other inputs keep sounding).
            if suppress_source_ids.iter().any(|id| id == &route.from_id) {
                return None;
            }
            let gain_db = plan.gains.get(index).copied().flatten()?;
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

        let mut input = std::mem::take(&mut self.input_scratch);
        for id in order {
            let strip = plan.strips.get(id).copied().unwrap_or_default();
            input.resize(BLOCK_FRAMES * 2, 0.0);
            input.fill(0.0);
            if let Some(external) = inputs.get(id) {
                let copy_len = external.len().min(input.len());
                input[..copy_len].copy_from_slice(&external[..copy_len]);
            }
            for (index, route) in routes.iter().enumerate() {
                if route.to_id != *id {
                    continue;
                }
                if let Some((signal, gain, pan)) =
                    route_signal(&plan, index, suppress_source_ids, &self.post_taps, &self.prev_post)
                {
                    add_scaled(&mut input, signal, gain, pan);
                }
            }
            if strip.inactive {
                input.fill(0.0);
            }
            if !preamp_applied.contains(&id.as_str()) {
                apply_preamp(&mut input, strip.preamp_percent);
            }
            if config.buses.iter().any(|bus| bus.id == *id) {
                bus_process(id, &mut input);
            }
            let main = output.node_outputs.entry(id.clone()).or_insert_with(blank);
            main.resize(BLOCK_FRAMES * 2, 0.0);
            main.fill(0.0);
            mix_strip(&strip, false, &input, main);
            // Route tap: post-fader, pre-pan. The route matrix
            // applies the main pan (main assignment / Follow Main
            // Pan) or the independent send pan, exactly once.
            // Node output above stays post-pan for bus meters.
            let tap = self.post_taps.entry(id.clone()).or_insert_with(blank);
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
                route_signal(&plan, index, suppress_source_ids, &self.post_taps, &self.prev_post)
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
        // Voice muted + fader -inf: every send is silent, even a
        // legacy preFader route (Pre/Post switching removed; all
        // audio passes through the mixer).
        let cfg = config(json!({
            "strips": [{"sourceId":"voice-mic","gainDb":-60,"muted":true,"preampPercent":100,"outputPreampPercent":200}],
            "buses": [{"id":"monitor-bus","gainDb":0}],
            "routes": [
                {"id":"legacy-pre","fromId":"voice-mic","toId":"monitor-bus","enabled":true,"gainDb":0,"preFader":true},
                {"id":"post","fromId":"voice-mic","toId":"fluxer-voice","enabled":true,"gainDb":0},
                {"id":"mon-out","fromId":"monitor-bus","toId":"local-monitor","enabled":true,"gainDb":0}
            ]
        }));
        let mut graph = MixerGraph::new();
        let inputs = HashMap::from([("voice-mic".to_string(), block(0.5))]);
        let out = graph.evaluate(&cfg, &inputs, &["voice-mic"]);
        assert_eq!(out.master[0], 0.0);
        // Unmuted at unity the same legacy route sounds post-fader
        // into Master (a Monitor route would carry no signal).
        let cfg = config(json!({
            "strips": [{"sourceId":"voice-mic","gainDb":0,"muted":false,"preampPercent":100}],
            "buses": [{"id":"monitor-bus","gainDb":0}],
            "routes": [
                {"id":"legacy-pre","fromId":"voice-mic","toId":"monitor-bus","enabled":true,"gainDb":0,"preFader":true},
                {"id":"mon-out","fromId":"monitor-bus","toId":"master-in","enabled":true,"gainDb":0}
            ]
        }));
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &["voice-mic"]);
        assert!((out.master[0] - 0.5 * CENTRE * CENTRE).abs() < 1e-6);
    }

    #[test]
    fn fixed_send_passes_bus_chain_once() {
        // Gate 3: fixed -> Bus send passes the Bus insert chain
        // (callback halves the block) before Bus fader -> Master;
        // the fixed direct path does not. Dual pan L100/R100 on
        // the Bus keeps stereo intact.
        let cfg = config(json!({
            "strips": [{"sourceId":"voice-mic","gainDb":0,"muted":false,"preampPercent":100}],
            "buses": [{"id":"bus-1","gainDb":0,"panLeft":-1,"panRight":1,"preampPercent":100}],
            "routes": [
                {"id":"send","fromId":"voice-mic","toId":"bus-1","enabled":true,"gainDb":0,"pan":0},
                {"id":"out","fromId":"bus-1","toId":"master-in","enabled":true,"gainDb":0,"mainOutput":true}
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
            &mut |bus_id, block| {
                assert_eq!(bus_id, "bus-1");
                calls += 1;
                for sample in block.iter_mut() {
                    *sample *= 0.5;
                }
            },
        );
        assert_eq!(calls, 1, "Bus chain runs exactly once per block");
        // Send pan centre (CENTRE) -> Bus chain x0.5 -> Master.
        assert!((output.master[0] - 0.5 * CENTRE * 0.5).abs() < 1e-6, "{}", output.master[0]);
        assert!((output.master[1] - 0.5 * CENTRE * 0.5).abs() < 1e-6);
    }

    #[test]
    fn send_pan_and_follow_main_pan() {
        let cfg = config(json!({
            "strips": [{"sourceId":"input-1","gainDb":0,"pan":1.0}],
            "buses": [{"id":"live-bus","gainDb":0}],
            "routes": [
                {"id":"r1","fromId":"input-1","toId":"live-bus","enabled":true,"gainDb":0,"followMainPan":true},
                {"id":"r2","fromId":"live-bus","toId":"fluxer-live","enabled":true,"gainDb":0,"pan":-1.0}
            ]
        }));
        let mut graph = MixerGraph::new();
        let inputs = HashMap::from([("input-1".to_string(), block(0.5))]);
        let out = graph.evaluate(&cfg, &inputs, &[]);
        // Follow-main-pan hard right kills left into the bus; the
        // bus send pan hard left then keeps only that (silent) left.
        assert_eq!(out.master[0], 0.0);
        assert_eq!(out.master[1], 0.0);
        assert!((out.node_outputs["live-bus"][1] - 0.5 * CENTRE).abs() < 1e-6);
    }

    #[test]
    fn bus_to_bus_and_new_send_silence() {
        let cfg = config(json!({
            "strips": [{"sourceId":"input-1","gainDb":0}],
            "buses": [{"id":"live-bus","gainDb":0},{"id":"mix-bus","gainDb":-6}],
            "routes": [
                {"id":"r1","fromId":"input-1","toId":"mix-bus","enabled":true,"gainDb":0},
                {"id":"r2","fromId":"mix-bus","toId":"live-bus","enabled":true,"gainDb":0},
                {"id":"r3","fromId":"live-bus","toId":"fluxer-live","enabled":true,"gainDb":0},
                {"id":"new","fromId":"input-1","toId":"discord-bot","enabled":true,"gainDb":-60}
            ]
        }));
        let mut graph = MixerGraph::new();
        let inputs = HashMap::from([("input-1".to_string(), block(0.5))]);
        let out = graph.evaluate(&cfg, &inputs, &[]);
        // -6 dB bus in the chain.
        assert!((out.master[0] - 0.5 * db_to_gain(-6.0) * CENTRE * CENTRE * CENTRE).abs() < 1e-5);
        // The new -inf send (legacy Discord, now Master) adds nothing.
    }

    #[test]
    fn feedback_cycle_is_delayed_and_capped_not_howling() {
        let cfg = config(json!({
            "strips": [{"sourceId":"input-1","gainDb":12,"preampPercent":200}],
            "buses": [{"id":"live-bus","gainDb":12,"preampPercent":200}],
            "routes": [
                {"id":"a","fromId":"input-1","toId":"live-bus","enabled":true,"gainDb":12},
                {"id":"b","fromId":"live-bus","toId":"input-1","enabled":true,"gainDb":12},
                {"id":"out","fromId":"live-bus","toId":"fluxer-live","enabled":true,"gainDb":0}
            ]
        }));
        let mut graph = MixerGraph::new();
        let mut peak = 0.0f32;
        for _ in 0..50 {
            let inputs = HashMap::from([("input-1".to_string(), block(0.5))]);
            let out = graph.evaluate(&cfg, &inputs, &[]);
            peak = peak.max(out.master[0].abs());
            assert!(out.master.iter().all(|s| s.is_finite()));
        }
        // Bounded well below runaway despite +12 dB everywhere.
        assert!(peak < 4.0, "peak={peak}");
    }

    #[test]
    fn inactive_track_is_silent_incl_sends() {
        let profile = json!({
            "strips": [{"sourceId":"voice-mic","gainDb":0,"muted":false,"inactive":true}],
            "routes": [
                {"id":"a","fromId":"voice-mic","toId":"fluxer-voice","enabled":true,"gainDb":0},
                {"id":"b","fromId":"voice-mic","toId":"fluxer-live","enabled":true,"gainDb":0}
            ]});
        let inputs = HashMap::from([("voice-mic".to_string(), block(0.5))]);
        let out = MixerGraph::new().evaluate(&config(profile), &inputs, &[]);
        assert!(out.master.iter().all(|v| *v == 0.0));
    }

    #[test]
    fn destinations_are_pre_master_and_legacy_pan_is_neutral() {
        // Master mute/fader/inserts are the caller's single stage
        // after component combining; graph sums must be raw so
        // the union is master-processed exactly once. Legacy
        // masterPan is backup-only, image neutral.
        let profile = json!({
            "settings": {"masterGainDb": -6, "masterMuted": true, "masterPan": 1.0, "legacyMasterPan": 1.0, "masterOutputPreampPercent": 200},
            "strips": [{"sourceId":"voice-mic","gainDb":0}],
            "routes": [{"id":"r","fromId":"voice-mic","toId":"fluxer-voice","enabled":true,"gainDb":0}]
        });
        let inputs = HashMap::from([("voice-mic".to_string(), block(0.5))]);
        let out = MixerGraph::new().evaluate(&config(profile), &inputs, &["voice-mic"]);
        assert!((out.master[0] - 0.5 * CENTRE).abs() < 1e-6);
        assert!((out.master[1] - 0.5 * CENTRE).abs() < 1e-6);
    }

    #[test]
    fn solo_is_per_master_not_per_routing_label() {
        // Legacy Voice/Live labels enter one transmitted master:
        // soloing input-1 gates voice
        // too; soloing within one bus mutes the other source
        // into that bus.
        let cfg = config(json!({
            "strips": [
                {"sourceId":"voice-mic","gainDb":0},
                {"sourceId":"input-1","gainDb":0,"solo":true}
            ],
            "buses": [{"id":"live-bus","gainDb":0}],
            "routes": [
                {"id":"v","fromId":"voice-mic","toId":"fluxer-voice","enabled":true,"gainDb":0},
                {"id":"d","fromId":"input-1","toId":"live-bus","enabled":true,"gainDb":0},
                {"id":"v2","fromId":"voice-mic","toId":"live-bus","enabled":true,"gainDb":0},
                {"id":"l","fromId":"live-bus","toId":"fluxer-live","enabled":true,"gainDb":0}
            ]
        }));
        let mut graph = MixerGraph::new();
        let inputs = HashMap::from([
            ("voice-mic".to_string(), block(0.5)),
            ("input-1".to_string(), block(0.25)),
        ]);
        let out = graph.evaluate(&cfg, &inputs, &["voice-mic"]);
        // One master: the Voice-labelled route is solo-gated too;
        // voice into the soloed bus is gated; input-1 passes.
        assert!((out.master[0] - 0.25 * CENTRE * CENTRE).abs() < 1e-6);
    }

    #[test]
    fn send_pan_is_independent_of_main_pan_and_fader_bottom_is_silent() {
        // Main pan hard right, send pan hard left with Follow
        // Main Pan off: the send must sound on the left (the old
        // post-pan tap made the send pan dead). The main route
        // keeps the strip pan.
        let cfg = config(json!({
            "strips": [{"sourceId":"input-1","gainDb":0,"pan":1.0}],
            "buses": [{"id":"live-bus","gainDb":0}],
            "routes": [
                {"id":"main","fromId":"input-1","toId":"master-in","masterDestination":"fluxer-voice","enabled":true,"gainDb":0,"mainOutput":true},
                {"id":"send","fromId":"input-1","toId":"live-bus","enabled":true,"gainDb":0,"followMainPan":false,"pan":-1.0},
                {"id":"out","fromId":"live-bus","toId":"master-in","masterDestination":"fluxer-live","enabled":true,"gainDb":0,"mainOutput":true}
            ]
        }));
        let inputs = HashMap::from([("input-1".to_string(), block(0.5))]);
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &[]);
        // One master sums both: send pan left, main pan right.
        assert!((out.master[0] - 0.5 * CENTRE).abs() < 1e-6);
        assert!((out.master[1] - 0.5).abs() < 1e-6);
        // Fader bottom (-60 = -inf) is exact silence, not -60 dB.
        let cfg = config(json!({
            "strips": [{"sourceId":"input-1","gainDb":-60}],
            "routes": [
                {"id":"main","fromId":"input-1","toId":"master-in","masterDestination":"fluxer-live","enabled":true,"gainDb":0,"mainOutput":true}
            ]
        }));
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &[]);
        assert!(out.master.iter().all(|v| *v == 0.0));
    }

    #[test]
    fn solo_gates_same_final_destination_through_buses() {
        // Soloed input reaches the master through a bus; direct
        // Voice/Live strips and a strip reaching the master
        // through another bus are all gated (one master), and
        // the solo bus itself is not gated silent.
        let cfg = config(json!({
            "strips": [
                {"sourceId":"voice-mic","gainDb":0},
                {"sourceId":"input-1","gainDb":0,"solo":true},
                {"sourceId":"input-2","gainDb":0},
                {"sourceId":"input-3","gainDb":0}
            ],
            "buses": [{"id":"live-bus","gainDb":0},{"id":"mix-bus","gainDb":0}],
            "routes": [
                {"id":"v","fromId":"voice-mic","toId":"master-in","masterDestination":"fluxer-voice","enabled":true,"gainDb":0,"mainOutput":true},
                {"id":"a","fromId":"input-1","toId":"live-bus","enabled":true,"gainDb":0,"mainOutput":true},
                {"id":"l","fromId":"live-bus","toId":"master-in","masterDestination":"fluxer-live","enabled":true,"gainDb":0,"mainOutput":true},
                {"id":"d","fromId":"input-2","toId":"master-in","masterDestination":"fluxer-live","enabled":true,"gainDb":0,"mainOutput":true},
                {"id":"m1","fromId":"input-3","toId":"mix-bus","enabled":true,"gainDb":0,"mainOutput":true},
                {"id":"m2","fromId":"mix-bus","toId":"master-in","masterDestination":"fluxer-live","enabled":true,"gainDb":0}
            ]
        }));
        let inputs = HashMap::from([
            ("voice-mic".to_string(), block(0.5)),
            ("input-1".to_string(), block(0.25)),
            ("input-2".to_string(), block(0.5)),
            ("input-3".to_string(), block(0.5)),
        ]);
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &["voice-mic"]);
        assert!((out.master[0] - 0.25 * CENTRE * CENTRE).abs() < 1e-6);
    }

    #[test]
    fn plan_cached_by_revision_and_input_keys() {
        let profile = |revision: u64, gain: f32| {
            json!({
                "revision": revision,
                "strips": [{"sourceId":"voice-mic","gainDb":gain}],
                "routes": [{"id":"r","fromId":"voice-mic","toId":"fluxer-voice","enabled":true,"gainDb":0}]
            })
        };
        let inputs = HashMap::from([("voice-mic".to_string(), block(0.5))]);
        let mut graph = MixerGraph::new();
        let out = graph.evaluate(&config(profile(7, 0.0)), &inputs, &["voice-mic"]);
        assert!((out.master[0] - 0.5 * CENTRE).abs() < 1e-6);
        assert_eq!(graph.plan_builds, 1);
        // Same revision + same input keys: plan reused.
        let out = graph.evaluate(&config(profile(7, 0.0)), &inputs, &["voice-mic"]);
        assert!((out.master[0] - 0.5 * CENTRE).abs() < 1e-6);
        assert_eq!(graph.plan_builds, 1);
        // New revision: rebuilt, new gain applies.
        let out = graph.evaluate(&config(profile(8, -6.0)), &inputs, &["voice-mic"]);
        assert!((out.master[0] - 0.5 * db_to_gain(-6.0) * CENTRE).abs() < 1e-5);
        assert_eq!(graph.plan_builds, 2);
        // Same revision, extra input key: rebuilt (new node).
        let mut more = inputs.clone();
        more.insert("input-2".to_string(), block(0.25));
        let _ = graph.evaluate(&config(profile(8, -6.0)), &more, &["voice-mic"]);
        assert_eq!(graph.plan_builds, 3);
        // Deferred drag: same revision, new configure sequence
        // with a new gain rebuilds (drag edits are audible
        // before the persisted revision bumps), and the flush
        // (revision bump + next sequence) rebuilds again.
        let drag = |sequence: u64, revision: u64, gain: f32| {
            json!({
                "revision": revision, "configureSequence": sequence,
                "strips": [{"sourceId":"voice-mic","gainDb":gain}],
                "routes": [{"id":"r","fromId":"voice-mic","toId":"fluxer-voice","enabled":true,"gainDb":0}]
            })
        };
        let out = graph.evaluate(&config(drag(1, 8, -12.0)), &inputs, &["voice-mic"]);
        assert!((out.master[0] - 0.5 * db_to_gain(-12.0) * CENTRE).abs() < 1e-5);
        let builds = graph.plan_builds;
        // Identical configure sequence reuses the plan.
        let _ = graph.evaluate(&config(drag(1, 8, -12.0)), &inputs, &["voice-mic"]);
        assert_eq!(graph.plan_builds, builds);
        let out = graph.evaluate(&config(drag(2, 9, -12.0)), &inputs, &["voice-mic"]);
        assert!((out.master[0] - 0.5 * db_to_gain(-12.0) * CENTRE).abs() < 1e-5);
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
                {"id":"a","fromId":"voice-mic","toId":"live-bus","enabled":true,"gainDb":0},
                {"id":"b","fromId":"live-bus","toId":"fluxer-live","enabled":true,"gainDb":0}
            ]
        }));
        let mut graph = MixerGraph::new();
        let mut out = GraphOutput::default();
        let loud = HashMap::from([("voice-mic".to_string(), block(0.5))]);
        graph.evaluate_into(&cfg, &loud, &["voice-mic"], &[], &mut out);
        assert!((out.master[0] - 0.5 * CENTRE * CENTRE).abs() < 1e-6);
        let buffer_ptr = out.master.as_ptr();
        // Silent next block into the same scratch: no residue from
        // the loud block, and the buffer allocation is reused.
        let silent = HashMap::from([("voice-mic".to_string(), block(0.0))]);
        graph.evaluate_into(&cfg, &silent, &["voice-mic"], &[], &mut out);
        assert!(out.master.iter().all(|sample| *sample == 0.0));
        assert!(out.node_outputs["live-bus"].iter().all(|sample| *sample == 0.0));
        assert_eq!(out.master.as_ptr(), buffer_ptr);
        // A profile without the bus must not leave its node output
        // behind for meters to read.
        let cfg = config(json!({
            "revision": 12,
            "strips": [{"sourceId":"voice-mic","gainDb":0}],
            "routes": [{"id":"a","fromId":"voice-mic","toId":"fluxer-voice","enabled":true,"gainDb":0}]
        }));
        graph.evaluate_into(&cfg, &loud, &["voice-mic"], &[], &mut out);
        assert!(!out.node_outputs.contains_key("live-bus"));
        assert!((out.master[0] - 0.5 * CENTRE).abs() < 1e-6);
    }

    #[test]
    fn empty_routes_are_silence() {
        // Empty route table synthesizes nothing: voice and every
        // mixer input stay silent everywhere.
        let cfg = config(json!({
            "sources": [
                {"id":"input-1","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-1}","channelPairStart":0},
                {"id":"input-2","kind":"mixer-input","inputKind":"asio-loopback","deviceId":"{if-2}","channelPairStart":0}
            ]
        }));
        let mut graph = MixerGraph::new();
        let inputs = HashMap::from([
            ("voice-mic".to_string(), block(0.25)),
            ("input-1".to_string(), block(0.5)),
            ("input-2".to_string(), block(0.5)),
        ]);
        let out = graph.evaluate(&cfg, &inputs, &["voice-mic"]);
        assert_eq!(out.master[0], 0.0);
    }

    #[test]
    fn legacy_output_preamp_ignored_input_preamp_max_12db() {
        // Output preamp removed: legacy values (200% or 0%) must not
        // trim main, sends or node output. Input preamp extends to
        // 398% (+12.0 dB); existing percents keep their gain.
        for legacy in [200, 0] {
            let cfg = config(json!({
                "strips": [{"sourceId":"voice-mic","gainDb":0,"preampPercent":100,"outputPreampPercent":legacy}],
                "routes": [
                    {"id":"main","fromId":"voice-mic","toId":"fluxer-voice","enabled":true,"gainDb":0,"mainOutput":true},
                    {"id":"send","fromId":"voice-mic","toId":"discord-bot","enabled":true,"gainDb":0}
                ]
            }));
            let inputs = HashMap::from([("voice-mic".to_string(), block(0.25))]);
            let out = MixerGraph::new().evaluate(&cfg, &inputs, &["voice-mic"]);
            // Main + legacy Discord send both land in the one
            // master and sum (profile migration collapses such
            // parallel routes; the engine sums what it is given).
            // Fixed main centre pan is unity; the legacy send pan
            // keeps -3 dB centre.
            assert!((out.master[0] - (0.25 + 0.25 * CENTRE)).abs() < 1e-6);
            assert!((out.node_outputs["voice-mic"][0] - 0.25 * CENTRE).abs() < 1e-6);
        }
        let cfg = config(json!({
            "strips": [{"sourceId":"voice-mic","gainDb":0,"preampPercent":398}],
            "routes": [{"id":"main","fromId":"voice-mic","toId":"fluxer-voice","enabled":true,"gainDb":0,"mainOutput":true}]
        }));
        assert_eq!(cfg.voice_strip.preamp_percent, 398.0);
        let inputs = HashMap::from([("voice-mic".to_string(), block(0.1))]);
        // preamp_applied empty: graph applies the input preamp.
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &[]);
        assert!((out.master[0] - 0.398).abs() < 1e-6);
    }

    #[test]
    fn graph_has_no_pre_master_voice_mute_gate() {
        // Call mute is post-master (main.rs): the graph itself
        // must sum voice and every other strip into Master
        // ungated, so the single Master OUT gate silences all
        // of it together. A pre-master voice gate here would
        // let other strips sound under mute.
        let cfg = config(json!({
            "strips": [{"sourceId":"voice-mic","gainDb":0},{"sourceId":"input-1","gainDb":0}],
            "buses": [{"id":"live-bus","gainDb":0}],
            "routes": [
                {"id":"main","fromId":"voice-mic","toId":"fluxer-voice","enabled":true,"gainDb":0,"mainOutput":true},
                {"id":"vbus","fromId":"voice-mic","toId":"live-bus","enabled":true,"gainDb":0},
                {"id":"in1","fromId":"input-1","toId":"live-bus","enabled":true,"gainDb":0,"mainOutput":true},
                {"id":"live","fromId":"live-bus","toId":"fluxer-live","enabled":true,"gainDb":0,"mainOutput":true},
                {"id":"cue","fromId":"voice-mic","toId":"local-monitor","enabled":true,"gainDb":0}
            ]
        }));
        let inputs = HashMap::from([
            ("voice-mic".to_string(), block(0.5)),
            ("input-1".to_string(), block(0.25)),
        ]);
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &["voice-mic"]);
        // Voice direct + voice via bus + input-1 via bus, all in
        // Master; the Monitor switch route adds nothing.
        let expected = 0.5 + (0.5 * CENTRE + 0.25 * CENTRE) * CENTRE;
        assert!((out.master[0] - expected).abs() < 1e-6, "{} vs {expected}", out.master[0]);
        assert!(cfg.monitor_playback_enabled());
    }

    #[test]
    fn master_in_routing_no_direct_bypass() {
        // Every destination route gathers at Master: legacy
        // direct/master Discord and an unset MasterIN route all
        // land in Master. Voice also has a Monitor switch route:
        // it sums nowhere, so Master is not doubled.
        let cfg = config(json!({
            "routes": [
                {"id":"a","fromId":"voice-mic","toId":"master-in","masterDestination":"fluxer-voice","enabled":true,"gainDb":0},
                {"id":"b","fromId":"input-1","toId":"discord-bot","enabled":true,"gainDb":0},
                {"id":"c","fromId":"input-1","toId":"master-in","masterDestination":"discord-bot","enabled":true,"gainDb":-6},
                {"id":"d","fromId":"voice-mic","toId":"local-monitor","enabled":true,"gainDb":0},
                {"id":"e","fromId":"input-1","toId":"master-in","enabled":true,"gainDb":0}
            ]
        }));
        let mut graph = MixerGraph::new();
        let inputs = HashMap::from([
            ("voice-mic".to_string(), block(0.5)),
            ("input-1".to_string(), block(0.25)),
        ]);
        let out = graph.evaluate(&cfg, &inputs, &[]);
        // Voice 0.5 + both legacy Discord routes (0.25 +
        // 0.25*-6dB) + unset MasterIN 0.25, all in one Master.
        assert!(
            (out.master[0] - (1.0 + 0.25 * db_to_gain(-6.0)) * CENTRE).abs()
                < 1e-5
        );
    }

    #[test]
    fn direct_share_audio_suppresses_share_origin_in_master() {
        // Designated-output audio sounds direct outside the
        // mixer: that output's sends (incl. through a bus) stay
        // out of the master, other audio still reaches
        // Master OUT, and assignments sound again when direct
        // stops.
        let cfg = config(json!({
            "buses": [{"id":"live-bus","gainDb":0}],
            "routes": [
                {"id":"v","fromId":"voice-mic","toId":"master-in","masterDestination":"fluxer-voice","enabled":true,"gainDb":0},
                {"id":"d","fromId":"input-1","toId":"live-bus","enabled":true,"gainDb":0},
                {"id":"d2","fromId":"input-2","toId":"master-in","masterDestination":"fluxer-live","enabled":true,"gainDb":0},
                {"id":"l","fromId":"live-bus","toId":"master-in","masterDestination":"fluxer-live","enabled":true,"gainDb":0}
            ]
        }));
        let inputs = HashMap::from([
            ("voice-mic".to_string(), block(0.5)),
            ("input-1".to_string(), block(0.25)),
            ("input-2".to_string(), block(0.25)),
        ]);
        let mut graph = MixerGraph::new();
        let mut out = GraphOutput::default();
        // Only the designated output's own sends are suppressed:
        // input-1 stays out, the other input (input-2)
        // still reaches Master OUT through the mixer.
        graph.evaluate_into(
            &cfg,
            &inputs,
            &["voice-mic"],
            &["input-1".to_string()],
            &mut out,
        );
        assert!((out.master[0] - 0.75 * CENTRE).abs() < 1e-6);
        graph.evaluate_into(&cfg, &inputs, &["voice-mic"], &[], &mut out);
        assert!((out.master[0] - (0.75 * CENTRE + 0.25 * CENTRE * CENTRE)).abs() < 1e-6);
    }

    #[test]
    fn monitor_route_is_playback_switch_only_no_cue_mix() {
        // Cue-only input: silent in Master (never transmits) and
        // there is no cue component; the route only switches
        // local Master OUT playback on.
        let cue_only = config(json!({
            "routes": [
                {"id":"cue","fromId":"input-1","toId":"master-in","masterDestination":"local-monitor","enabled":true,"gainDb":0}
            ]
        }));
        let inputs = HashMap::from([("input-1".to_string(), block(0.5))]);
        let out = MixerGraph::new().evaluate(&cue_only, &inputs, &[]);
        assert_eq!(out.master[0], 0.0);
        assert!(cue_only.monitor_playback_enabled());
        // Transmitting source: Monitor route gain/pan shape
        // nothing; Master carries the source exactly once.
        let also_sent = config(json!({
            "routes": [
                {"id":"cue","fromId":"input-1","toId":"master-in","masterDestination":"local-monitor","enabled":true,"gainDb":-6,"pan":-1},
                {"id":"out","fromId":"input-1","toId":"master-in","enabled":true,"gainDb":0}
            ]
        }));
        let out = MixerGraph::new().evaluate(&also_sent, &inputs, &[]);
        assert!((out.master[0] - 0.5 * CENTRE).abs() < 1e-6);
        assert!((out.master[1] - 0.5 * CENTRE).abs() < 1e-6);
        // Muted/disabled Monitor route: playback switch off,
        // Master unchanged.
        for cue in [
            json!({"id":"cue","fromId":"input-1","toId":"master-in","masterDestination":"local-monitor","enabled":true,"gainDb":0,"muted":true}),
            json!({"id":"cue","fromId":"input-1","toId":"master-in","masterDestination":"local-monitor","enabled":false,"gainDb":0}),
        ] {
            let cfg = config(json!({
                "routes": [cue, {"id":"out","fromId":"input-1","toId":"master-in","enabled":true,"gainDb":0}]
            }));
            assert!(!cfg.monitor_playback_enabled());
            let out = MixerGraph::new().evaluate(&cfg, &inputs, &[]);
            assert!((out.master[0] - 0.5 * CENTRE).abs() < 1e-6);
        }
        // Soloing a cue-only strip must not gate Master: the
        // Monitor switch is not an audible destination.
        let solo_cue = config(json!({
            "strips": [{"sourceId":"input-1","gainDb":0,"solo":true},{"sourceId":"input-2","gainDb":0}],
            "routes": [
                {"id":"cue","fromId":"input-1","toId":"master-in","masterDestination":"local-monitor","enabled":true,"gainDb":0},
                {"id":"out","fromId":"input-2","toId":"master-in","enabled":true,"gainDb":0}
            ]
        }));
        let inputs = HashMap::from([
            ("input-1".to_string(), block(0.5)),
            ("input-2".to_string(), block(0.25)),
        ]);
        let out = MixerGraph::new().evaluate(&solo_cue, &inputs, &[]);
        assert!((out.master[0] - 0.25 * CENTRE).abs() < 1e-6);
    }

    #[test]
    fn mixer_inputs_have_own_strip_and_route_no_mirror() {
        // input-1 muted on its own strip; input-2 has its own
        // strip and explicit route and sounds. input-3 has no
        // route: no mirrored send is synthesized for it.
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
                {"id":"a","fromId":"input-1","toId":"master-in","masterDestination":"fluxer-live","enabled":true,"gainDb":0},
                {"id":"b","fromId":"input-2","toId":"master-in","masterDestination":"fluxer-live","enabled":true,"gainDb":0}
            ]
        }));
        let inputs = HashMap::from([
            ("input-1".to_string(), block(0.5)),
            ("input-2".to_string(), block(0.5)),
            ("input-3".to_string(), block(0.5)),
        ]);
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &[]);
        assert!(
            (out.master[0] - 0.5 * db_to_gain(-6.0) * CENTRE).abs() < 1e-5
        );
    }
}
