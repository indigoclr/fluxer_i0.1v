// SPDX-License-Identifier: AGPL-3.0-or-later
//! Real mixer graph evaluation: sends are actual audio paths.
//!
//! Every route in the profile is a send (source or bus -> bus or
//! destination) and is evaluated here, not just the canonical
//! voice->fluxer-voice / input-1->live-bus / live-bus->fluxer-live
//! paths. Signal order per node (audio_mixer_engineering contract):
//! input -> input preamp -> (inserts, voice only, applied by the
//! caller before the graph) -> mute/solo -> fader/pan -> sends
//! (fixed post-fader; Pre/Post switching was removed because all
//! audio passes through the mixer) -> main output assignment.
//! Only tracks routed to MasterIN ("Out", the master strip's
//! fixed hidden IN) enter the master stage. Internally there is
//! exactly one master processing instance: the caller sums the
//! Voice-labelled and Live-labelled pre-master components (the
//! Live component latency-delayed), applies master mute/fader
//! and inserts A-E once, then splits the processed Master OUT
//! to Voice (mono fold), Mix/Live (stereo), Discord, mic test
//! and the pre-PTT Monitor split. Out·Voice / Out·Live remain
//! changeable routing labels for entering that one master; they
//! no longer partition processing. Out·Monitor adds a cue only
//! for a source that does not already reach the transmitted
//! master, so cue-only audio never leaks to a send and a
//! transmitted source is never doubled in Monitor. There is no
//! direct Discord bypass: legacy Discord routes join Live.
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
use crate::dsp::{apply_preamp, balance_matrix, db_to_gain, fader_gain_db, mix_strip, sanitize, PanMatrix, Strip, BLOCK_FRAMES};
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
/// gains, cycle legs, topological order, strip lookup, solo and
/// voice-mute reachability, pan matrices, main trims). Cached by
/// profile revision + sorted input-key signature (captured mixer
/// inputs are dynamic). Revision 0 (hand-built/test config) never caches:
/// correctness over speed when there is no revision to key on.
struct GraphPlan {
    routes: Vec<RouteConfig>,
    gains: Vec<Option<f32>>,
    is_cycle_leg: Vec<bool>,
    order: Vec<String>,
    strips: HashMap<String, Strip>,
    solo_gated: Vec<bool>,
    monitor_cue_exclusive: Vec<bool>,
    voice_reaches_send: Vec<bool>,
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
    cached_plan: Option<(u64, Vec<String>, Arc<GraphPlan>)>,
    plan_builds: u64,
}

#[derive(Default)]
pub struct GraphOutput {
    /// Pre-master component from Out·Voice-labelled routes.
    pub master_voice: Vec<f32>,
    /// Pre-master component from Out·Live-labelled routes
    /// (legacy Discord included); caller latency-delays this
    /// component, sums it with `master_voice`, and processes
    /// the union through the single master instance.
    pub master_live: Vec<f32>,
    /// Cue-exclusive Monitor component: Out·Monitor routes whose
    /// source does not already reach the transmitted master.
    /// Caller adds this to the pre-PTT processed-master Monitor
    /// split; it never enters Master OUT.
    pub monitor_cue: Vec<f32>,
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
        if config.revision > 0 {
            if let Some((revision, keys, plan)) = &self.cached_plan {
                // Same key set without cloning/sorting every block:
                // cached keys are sorted and unique, so equal length
                // plus every cached key present means identical set.
                if *revision == config.revision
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
        if config.revision > 0 {
            self.cached_plan = Some((config.revision, input_keys, Arc::clone(&plan)));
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
        // Legacy profiles with no route table keep the canonical
        // paths sounding (same default as route_gain):
        // voice->Voice and the first mixer input->Live. Every
        // mixer input owns its strip and routes; there is no
        // mirrored send or shared strip for later inputs, so an
        // input without a route stays silent.
        let first_input = config
            .first_mixer_input_id()
            .map(str::to_string)
            .or_else(|| inputs.contains_key("input-1").then(|| "input-1".to_string()));
        let owned_routes: Vec<RouteConfig> = if config.routes.is_empty() {
            let mut routes = vec![legacy_route("voice-mic", MASTER_IN_ID, Some("fluxer-voice"))];
            if let Some(first_input) = &first_input {
                routes.push(legacy_route(first_input, "live-bus", None));
            }
            routes.push(legacy_route("live-bus", MASTER_IN_ID, Some("fluxer-live")));
            routes
        } else {
            config.routes.clone()
        };
        let routes: &[RouteConfig] = &owned_routes;
        for route in routes {
            push_node(&route.from_id, &mut nodes);
            push_node(&route.to_id, &mut nodes);
        }
        let gains: Vec<Option<f32>> = if config.routes.is_empty() {
            // Legacy canonical routes go through the same effective
            // gain calculation, so the render-loopback self-capture
            // cap cannot be bypassed by an empty route table.
            let mut legacy_config = config.clone();
            legacy_config.routes = owned_routes.clone();
            legacy_config.effective_route_gains()
        } else {
            config.effective_route_gains()
        };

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
        // hop. Voice/Live labels enter one transmitted master, so
        // both normalize to the same solo destination: soloing a
        // Live-routed strip gates a Voice-routed strip too.
        // Monitor cue is its own destination. Routes carrying the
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
        // (Voice/Live -> one transmitted master, Monitor cue).
        let route_keys = |start: usize| -> Vec<String> {
            let mut keys: Vec<String> = Vec::new();
            let mut visited: Vec<&str> = Vec::new();
            let mut stack: Vec<usize> = vec![start];
            while let Some(index) = stack.pop() {
                let route = &routes[index];
                let destination = match route.destination() {
                    "fluxer-voice" | "fluxer-live" => "master-out",
                    other => other,
                };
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
        // Monitor cue exclusivity: an Out·Monitor route adds cue
        // audio only when its source does not already reach the
        // transmitted master through an audible, non-solo-gated
        // route. Transmitted sources are heard in Monitor via
        // the caller's pre-PTT processed-master split, exactly
        // once; cue-only sources stay out of every send.
        let monitor_cue_exclusive: Vec<bool> = routes
            .iter()
            .map(|route| {
                if route.destination() != "local-monitor" {
                    return false;
                }
                let mut visited: Vec<&str> = Vec::new();
                let mut stack: Vec<&str> = vec![route.from_id.as_str()];
                while let Some(node) = stack.pop() {
                    if visited.contains(&node) {
                        continue;
                    }
                    visited.push(node);
                    for (index, next) in routes.iter().enumerate() {
                        if next.from_id != node || !audible(index) || solo_gated[index] {
                            continue;
                        }
                        match next.destination() {
                            "fluxer-voice" | "fluxer-live" => return false,
                            "" | "local-monitor" => {}
                            _ => stack.push(next.to_id.as_str()),
                        }
                    }
                }
                true
            })
            .collect();
        let voice_reaches_send: Vec<bool> = routes
            .iter()
            .map(|route| {
                if route.from_id != "voice-mic" || route.destination() == "local-monitor" {
                    return false;
                }
                let mut visited: Vec<&str> = Vec::new();
                let mut stack: Vec<&str> = vec![route.to_id.as_str(), route.destination()];
                while let Some(node) = stack.pop() {
                    if ["fluxer-voice", "fluxer-live"].contains(&node) {
                        return true;
                    }
                    if visited.contains(&node) {
                        continue;
                    }
                    visited.push(node);
                    for next in routes.iter().filter(|r| r.enabled && !r.muted && r.from_id == node) {
                        stack.push(next.to_id.as_str());
                        stack.push(next.destination());
                    }
                }
                false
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
                            strip.pan_matrix()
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
            monitor_cue_exclusive,
            voice_reaches_send,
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
        voice_send_muted: bool,
    ) -> GraphOutput {
        let mut output = GraphOutput::default();
        self.evaluate_into(config, inputs, preamp_applied, voice_send_muted, &[], &mut output);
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
        voice_send_muted: bool,
        suppress_source_ids: &[String],
        output: &mut GraphOutput,
    ) {
        let plan = self.plan_for(config, inputs);
        let routes: &[RouteConfig] = &plan.routes;
        let order: &[String] = &plan.order;

        // Reset scratch, retaining allocations. Stale node buffers
        // from a previous profile are dropped so bus meters can
        // never read a node that no longer exists.
        for buffer in [
            &mut output.master_voice,
            &mut output.master_live,
            &mut output.monitor_cue,
        ] {
            buffer.resize(BLOCK_FRAMES * 2, 0.0);
            buffer.fill(0.0);
        }
        output.node_outputs.retain(|id, _| order.iter().any(|node| node == id));
        self.post_taps.retain(|id, _| order.iter().any(|node| node == id));

        // Contribution of one route: borrowed tap (current block,
        // or previous block for cycle legs), never cloned.
        fn route_signal<'a>(
            plan: &GraphPlan,
            index: usize,
            voice_send_muted: bool,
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
            if voice_send_muted && plan.voice_reaches_send[index] {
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
                    route_signal(&plan, index, voice_send_muted, suppress_source_ids, &self.post_taps, &self.prev_post)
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
                route_signal(&plan, index, voice_send_muted, suppress_source_ids, &self.post_taps, &self.prev_post)
            {
                // Unset MasterIN routes (destination "") send
                // nowhere. Voice/Live labels are pre-master
                // components of the one transmitted master;
                // Monitor adds only its cue-exclusive part (a
                // voice-mic cue also sounds while voice-send mute
                // gates its transmitted routes, so the cue stays
                // audible without leaking to a send).
                let dst = match route.destination() {
                    "fluxer-voice" => Some(&mut output.master_voice),
                    "fluxer-live" => Some(&mut output.master_live),
                    "local-monitor"
                        if plan.monitor_cue_exclusive[index]
                            || (voice_send_muted && route.from_id == "voice-mic") =>
                    {
                        Some(&mut output.monitor_cue)
                    }
                    _ => None,
                };
                if let Some(dst) = dst {
                    add_scaled(dst, signal, gain, pan);
                }
            }
        }

        // This block's taps become next block's cycle-leg source;
        // the old previous map becomes reusable scratch.
        std::mem::swap(&mut self.prev_post, &mut self.post_taps);
    }
}
fn legacy_route(from: &str, to: &str, master_destination: Option<&str>) -> RouteConfig {
    RouteConfig {
        id: format!("legacy-{from}-{to}"),
        from_id: from.to_string(),
        to_id: to.to_string(),
        enabled: true,
        gain_db: 0.0,
        muted: false,
        // Legacy canonical paths are main assignments, so their
        // output preamps apply.
        main_output: true,
        follow_main_pan: false,
        pan: 0.0,
        master_destination: master_destination.map(str::to_string),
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
        let out = graph.evaluate(&cfg, &inputs, &["voice-mic"], false);
        assert_eq!(out.monitor_cue[0], 0.0);
        assert_eq!(out.master_voice[0], 0.0);
        // Unmuted at unity the same legacy route sounds post-fader.
        let cfg = config(json!({
            "strips": [{"sourceId":"voice-mic","gainDb":0,"muted":false,"preampPercent":100}],
            "buses": [{"id":"monitor-bus","gainDb":0}],
            "routes": [
                {"id":"legacy-pre","fromId":"voice-mic","toId":"monitor-bus","enabled":true,"gainDb":0,"preFader":true},
                {"id":"mon-out","fromId":"monitor-bus","toId":"local-monitor","enabled":true,"gainDb":0}
            ]
        }));
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &["voice-mic"], false);
        assert!((out.monitor_cue[0] - 0.5 * CENTRE * CENTRE).abs() < 1e-6);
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
        let out = graph.evaluate(&cfg, &inputs, &[], false);
        // Follow-main-pan hard right kills left into the bus; the
        // bus send pan hard left then keeps only that (silent) left.
        assert_eq!(out.master_live[0], 0.0);
        assert_eq!(out.master_live[1], 0.0);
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
        let out = graph.evaluate(&cfg, &inputs, &[], false);
        // -6 dB mix bus in the chain.
        assert!((out.master_live[0] - 0.5 * db_to_gain(-6.0) * CENTRE * CENTRE * CENTRE).abs() < 1e-5);
        // The new -inf send (legacy Discord, now Live-labelled) adds nothing.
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
            let out = graph.evaluate(&cfg, &inputs, &[], false);
            peak = peak.max(out.master_live[0].abs());
            assert!(out.master_live.iter().all(|s| s.is_finite()));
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
        let out = MixerGraph::new().evaluate(&config(profile), &inputs, &[], false);
        assert!(out.master_voice.iter().all(|v| *v == 0.0));
        assert!(out.master_live.iter().all(|v| *v == 0.0));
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
        let out = MixerGraph::new().evaluate(&config(profile), &inputs, &["voice-mic"], false);
        assert!((out.master_voice[0] - 0.5 * CENTRE).abs() < 1e-6);
        assert!((out.master_voice[1] - 0.5 * CENTRE).abs() < 1e-6);
    }

    #[test]
    fn solo_is_per_master_not_per_routing_label() {
        // Voice/Live labels enter one transmitted master: soloing
        // input-1 (Live-labelled) gates voice (Voice-labelled)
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
        let out = graph.evaluate(&cfg, &inputs, &["voice-mic"], false);
        // One master: the Voice-labelled route is solo-gated too.
        assert_eq!(out.master_voice[0], 0.0);
        // Voice into the soloed live bus is gated; input-1 passes.
        assert!((out.master_live[0] - 0.25 * CENTRE * CENTRE).abs() < 1e-6);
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
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &[], false);
        assert_eq!(out.master_voice[0], 0.0);
        assert!((out.master_voice[1] - 0.5).abs() < 1e-6);
        assert!((out.master_live[0] - 0.5 * CENTRE).abs() < 1e-6);
        assert_eq!(out.master_live[1], 0.0);
        // Fader bottom (-60 = -inf) is exact silence, not -60 dB.
        let cfg = config(json!({
            "strips": [{"sourceId":"input-1","gainDb":-60}],
            "routes": [
                {"id":"main","fromId":"input-1","toId":"master-in","masterDestination":"fluxer-live","enabled":true,"gainDb":0,"mainOutput":true}
            ]
        }));
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &[], false);
        assert!(out.master_live.iter().all(|v| *v == 0.0));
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
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &["voice-mic"], false);
        assert_eq!(out.master_voice[0], 0.0);
        assert!((out.master_live[0] - 0.25 * CENTRE * CENTRE).abs() < 1e-6);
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
        let out = graph.evaluate(&config(profile(7, 0.0)), &inputs, &["voice-mic"], false);
        assert!((out.master_voice[0] - 0.5 * CENTRE).abs() < 1e-6);
        assert_eq!(graph.plan_builds, 1);
        // Same revision + same input keys: plan reused.
        let out = graph.evaluate(&config(profile(7, 0.0)), &inputs, &["voice-mic"], false);
        assert!((out.master_voice[0] - 0.5 * CENTRE).abs() < 1e-6);
        assert_eq!(graph.plan_builds, 1);
        // New revision: rebuilt, new gain applies.
        let out = graph.evaluate(&config(profile(8, -6.0)), &inputs, &["voice-mic"], false);
        assert!((out.master_voice[0] - 0.5 * db_to_gain(-6.0) * CENTRE).abs() < 1e-5);
        assert_eq!(graph.plan_builds, 2);
        // Same revision, extra input key: rebuilt (new node).
        let mut more = inputs.clone();
        more.insert("input-2".to_string(), block(0.25));
        let _ = graph.evaluate(&config(profile(8, -6.0)), &more, &["voice-mic"], false);
        assert_eq!(graph.plan_builds, 3);
        // Revision 0 never caches.
        let _ = graph.evaluate(&config(profile(0, 0.0)), &inputs, &["voice-mic"], false);
        let _ = graph.evaluate(&config(profile(0, 0.0)), &inputs, &["voice-mic"], false);
        assert_eq!(graph.plan_builds, 5);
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
        graph.evaluate_into(&cfg, &loud, &["voice-mic"], false, &[], &mut out);
        assert!((out.master_live[0] - 0.5 * CENTRE * CENTRE).abs() < 1e-6);
        let buffer_ptr = out.master_live.as_ptr();
        // Silent next block into the same scratch: no residue from
        // the loud block, and the buffer allocation is reused.
        let silent = HashMap::from([("voice-mic".to_string(), block(0.0))]);
        graph.evaluate_into(&cfg, &silent, &["voice-mic"], false, &[], &mut out);
        assert!(out.master_live.iter().all(|sample| *sample == 0.0));
        assert!(out.node_outputs["live-bus"].iter().all(|sample| *sample == 0.0));
        assert_eq!(out.master_live.as_ptr(), buffer_ptr);
        // A profile without the bus must not leave its node output
        // behind for meters to read.
        let cfg = config(json!({
            "revision": 12,
            "strips": [{"sourceId":"voice-mic","gainDb":0}],
            "routes": [{"id":"a","fromId":"voice-mic","toId":"fluxer-voice","enabled":true,"gainDb":0}]
        }));
        graph.evaluate_into(&cfg, &loud, &["voice-mic"], false, &[], &mut out);
        assert!(!out.node_outputs.contains_key("live-bus"));
        assert!((out.master_voice[0] - 0.5 * CENTRE).abs() < 1e-6);
    }

    #[test]
    fn legacy_profile_without_routes_still_sounds() {
        // Empty route table: voice->Voice, first mixer input->Live;
        // input-2 has no legacy route and stays silent.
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
        let out = graph.evaluate(&cfg, &inputs, &["voice-mic"], false);
        assert!((out.master_voice[0] - 0.25 * CENTRE).abs() < 1e-6);
        assert!((out.master_live[0] - 0.5 * CENTRE * CENTRE).abs() < 1e-6);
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
            let out = MixerGraph::new().evaluate(&cfg, &inputs, &["voice-mic"], false);
            assert!((out.master_voice[0] - 0.25 * CENTRE).abs() < 1e-6);
            assert!((out.master_live[0] - 0.25 * CENTRE).abs() < 1e-6);
            assert!((out.node_outputs["voice-mic"][0] - 0.25 * CENTRE).abs() < 1e-6);
        }
        let cfg = config(json!({
            "strips": [{"sourceId":"voice-mic","gainDb":0,"preampPercent":398}],
            "routes": [{"id":"main","fromId":"voice-mic","toId":"fluxer-voice","enabled":true,"gainDb":0,"mainOutput":true}]
        }));
        assert_eq!(cfg.voice_strip.preamp_percent, 398.0);
        let inputs = HashMap::from([("voice-mic".to_string(), block(0.1))]);
        // preamp_applied empty: graph applies the input preamp.
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &[], false);
        assert!((out.master_voice[0] - 0.398 * CENTRE).abs() < 1e-6);
    }

    #[test]
    fn voice_send_mute_gates_send_destinations_not_monitor_cue() {
        // Voice mute (not PTT): voice must not reach Voice/Live (hence not
        // Discord via Master OUT), directly or through a bus;
        // the Monitor cue through the master stays audible.
        let cfg = config(json!({
            "strips": [{"sourceId":"voice-mic","gainDb":0},{"sourceId":"input-1","gainDb":0}],
            "buses": [{"id":"live-bus","gainDb":0}],
            "routes": [
                {"id":"main","fromId":"voice-mic","toId":"fluxer-voice","enabled":true,"gainDb":0,"mainOutput":true},
                {"id":"vbus","fromId":"voice-mic","toId":"live-bus","enabled":true,"gainDb":0},
                {"id":"in1","fromId":"input-1","toId":"live-bus","enabled":true,"gainDb":0,"mainOutput":true},
                {"id":"live","fromId":"live-bus","toId":"fluxer-live","enabled":true,"gainDb":0,"mainOutput":true},
                {"id":"disc","fromId":"live-bus","toId":"discord-bot","enabled":true,"gainDb":0},
                {"id":"cue","fromId":"voice-mic","toId":"local-monitor","enabled":true,"gainDb":0}
            ]
        }));
        let inputs = HashMap::from([
            ("voice-mic".to_string(), block(0.5)),
            ("input-1".to_string(), block(0.25)),
        ]);
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &["voice-mic"], true);
        assert_eq!(out.master_voice[0], 0.0);
        // Input-1 still sounds in Live (legacy Discord route joins
        // Live too, so the two sends sum); voice does not.
        assert!((out.master_live[0] - 0.5 * CENTRE * CENTRE).abs() < 1e-6);
        assert!((out.monitor_cue[0] - 0.5 * CENTRE).abs() < 1e-6);
    }

    #[test]
    fn master_in_routing_no_direct_bypass() {
        // Every destination route gathers at MasterIN: legacy
        // direct/master Discord joins the Live component, unset
        // Out sends nowhere. Voice also routes to Monitor, but
        // it already reaches the transmitted master, so the cue
        // component stays silent (Monitor hears it once via the
        // caller's processed-master split).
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
        let out = graph.evaluate(&cfg, &inputs, &[], false);
        assert!((out.master_voice[0] - 0.5 * CENTRE).abs() < 1e-6);
        // Both legacy Discord routes land in Live (0.25 + 0.25*-6dB);
        // the unset Out route adds nothing anywhere.
        assert!(
            (out.master_live[0] - (0.25 + 0.25 * db_to_gain(-6.0)) * CENTRE).abs()
                < 1e-5
        );
        assert_eq!(out.monitor_cue[0], 0.0);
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
            false,
            &["input-1".to_string()],
            &mut out,
        );
        assert!((out.master_voice[0] - 0.5 * CENTRE).abs() < 1e-6);
        assert!((out.master_live[0] - 0.25 * CENTRE).abs() < 1e-6);
        graph.evaluate_into(&cfg, &inputs, &["voice-mic"], false, &[], &mut out);
        assert!((out.master_live[0] - (0.25 * CENTRE * CENTRE + 0.25 * CENTRE)).abs() < 1e-6);
    }

    #[test]
    fn monitor_cue_is_exclusive_and_never_leaks_to_master() {
        // Cue-only input sounds in the cue component and nowhere
        // in the transmitted master; once the same input also
        // routes to Out·Live it leaves the cue component (the
        // caller Monitor split carries it exactly once).
        let cue_only = config(json!({
            "routes": [
                {"id":"cue","fromId":"input-1","toId":"master-in","masterDestination":"local-monitor","enabled":true,"gainDb":0}
            ]
        }));
        let inputs = HashMap::from([("input-1".to_string(), block(0.5))]);
        let out = MixerGraph::new().evaluate(&cue_only, &inputs, &[], false);
        assert!((out.monitor_cue[0] - 0.5 * CENTRE).abs() < 1e-6);
        assert_eq!(out.master_voice[0], 0.0);
        assert_eq!(out.master_live[0], 0.0);
        let also_sent = config(json!({
            "routes": [
                {"id":"cue","fromId":"input-1","toId":"master-in","masterDestination":"local-monitor","enabled":true,"gainDb":0},
                {"id":"out","fromId":"input-1","toId":"master-in","masterDestination":"fluxer-live","enabled":true,"gainDb":0}
            ]
        }));
        let out = MixerGraph::new().evaluate(&also_sent, &inputs, &[], false);
        assert_eq!(out.monitor_cue[0], 0.0);
        assert!((out.master_live[0] - 0.5 * CENTRE).abs() < 1e-6);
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
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &[], false);
        assert!(
            (out.master_live[0] - 0.5 * db_to_gain(-6.0) * CENTRE).abs() < 1e-5
        );
    }
}
