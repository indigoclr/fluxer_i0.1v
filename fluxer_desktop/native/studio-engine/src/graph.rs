// SPDX-License-Identifier: AGPL-3.0-or-later
//! Real mixer graph evaluation: sends are actual audio paths.
//!
//! Every route in the profile is a send (source or bus -> bus or
//! destination) and is evaluated here, not just the canonical
//! voice->fluxer-voice / daw->live-bus / live-bus->fluxer-live
//! paths. Signal order per node (audio_mixer_engineering contract):
//! input -> input preamp -> (inserts, voice only, applied by the
//! caller before the graph) -> mute/solo -> fader/pan -> sends
//! (fixed post-fader; Pre/Post switching was removed because all
//! audio passes through the mixer) -> main output assignment.
//! Only tracks routed to MasterIN ("Out", the master strip's
//! fixed hidden IN) enter the master stage. Master OUT is the
//! voice-channel audio (voice + Mix tracks post-master) and is
//! the mic-test return. Direct Discord/monitor routes bypass
//! the master; direct voice-channel routes are treated as
//! MasterIN-bound. Sums here are raw/pre-master, split into
//! direct destinations and master-bound destinations.
//! Send pan follows the main (dual) pan when followMainPan is set.
//!
//! Feedback cycles are kept (output-as-input exception) and made
//! safe two ways: effective gains are capped across all gain
//! stages (config::effective_route_gains), and a cycle leg reads
//! the previous block's tap, so a loop has one block (5 ms) of
//! delay instead of an algebraic same-block feedback equation.

use crate::config::{EngineConfig, RouteConfig, MASTER_IN_ID};
use crate::dsp::{apply_preamp, balance_matrix, db_to_gain, mix_strip, sanitize, PanMatrix, Strip, BLOCK_FRAMES};
use std::collections::HashMap;
use std::sync::Arc;

pub const DESTINATIONS: [&str; 4] =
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
/// every 5 ms block (node set, routes incl. mirrors, effective
/// gains, cycle legs, topological order, strip lookup, solo and
/// voice-mute reachability, pan matrices, main trims). Cached by
/// profile revision + sorted input-key signature (extra DAW inputs
/// are dynamic). Revision 0 (hand-built/test config) never caches:
/// correctness over speed when there is no revision to key on.
struct GraphPlan {
    routes: Vec<RouteConfig>,
    gains: Vec<Option<f32>>,
    is_cycle_leg: Vec<bool>,
    order: Vec<String>,
    strips: HashMap<String, Strip>,
    solo_gated: Vec<bool>,
    voice_reaches_send: Vec<bool>,
    matrices: Vec<PanMatrix>,
    linear_gains: Vec<f32>,
}

/// Stateful graph evaluator (previous-block taps for cycle legs).
#[derive(Default)]
pub struct MixerGraph {
    prev_post: HashMap<String, Vec<f32>>,
    cached_plan: Option<(u64, Vec<String>, Arc<GraphPlan>)>,
    plan_builds: u64,
}

pub struct GraphOutput {
    /// Summed destination buffers, raw/pre-master; the whole
    /// master stage (mute/fader/inserts/output preamp) is the
    /// caller's, applied once per output path.
    pub destinations: HashMap<String, Vec<f32>>,
    /// Master-bound sums per final destination (raw/pre-master);
    /// caller applies master mute/fader -> inserts A-E once.
    pub master_destinations: HashMap<String, Vec<f32>>,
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
        let mut input_keys: Vec<String> = inputs.keys().cloned().collect();
        input_keys.sort();
        if config.revision > 0 {
            if let Some((revision, keys, plan)) = &self.cached_plan {
                if *revision == config.revision && *keys == input_keys {
                    return Arc::clone(plan);
                }
            }
        }
        let plan = Arc::new(Self::build_plan(config, inputs));
        self.plan_builds += 1;
        if config.revision > 0 {
            self.cached_plan = Some((config.revision, input_keys, Arc::clone(&plan)));
        }
        plan
    }

    fn build_plan(config: &EngineConfig, inputs: &HashMap<String, Vec<f32>>) -> GraphPlan {
        // Node set: strips, buses, and any route endpoint that is
        // not a destination (extra DAW inputs daw-share-2..., etc).
        let mut nodes: Vec<String> = Vec::new();
        let push_node = |id: &str, nodes: &mut Vec<String>| {
            if !DESTINATIONS.contains(&id) && id != MASTER_IN_ID && !nodes.iter().any(|n| n == id) {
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
        // paths sounding (same default as route_gain).
        let mut owned_routes: Vec<RouteConfig> = if config.routes.is_empty() {
            vec![
                legacy_route("voice-mic", MASTER_IN_ID, Some("fluxer-voice")),
                legacy_route("daw-share", "live-bus", None),
                legacy_route("live-bus", MASTER_IN_ID, Some("fluxer-live")),
            ]
        } else {
            config.routes.clone()
        };
        // Extra simultaneously-selected DAW inputs (daw-share-2...)
        // have no strip/route of their own in the profile; mirror
        // the daw-share send so selecting a second input actually
        // sounds instead of being silently unrouted. An explicit
        // route for that input always wins.
        let extra_inputs: Vec<String> = inputs
            .keys()
            .filter(|id| id.starts_with("daw-share-"))
            .cloned()
            .collect();
        for extra in extra_inputs {
            if owned_routes.iter().any(|route| route.from_id == extra) {
                continue;
            }
            if let Some(template) = owned_routes
                .iter()
                .find(|route| route.from_id == "daw-share" && route.enabled && !route.muted)
                .cloned()
            {
                owned_routes.push(RouteConfig {
                    id: format!("mirror-{extra}"),
                    from_id: extra,
                    ..template
                });
            }
        }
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
            legacy_config.routes = routes.to_vec();
            legacy_config.effective_route_gains()
        } else {
            let effective = config.effective_route_gains();
            routes
                .iter()
                .enumerate()
                .map(|(index, route)| {
                    if index < effective.len() {
                        effective[index]
                    } else if route.enabled && !route.muted {
                        // Synthesized mirror send: same effective
                        // gain as the daw-share template send.
                        config.route_gain("daw-share", &route.to_id)
                    } else {
                        None
                    }
                })
                .collect()
        };

        let strip_of = |id: &str| -> Strip {
            if let Some(mut strip) = config.node_strip(id) {
                strip.pan_depth_db = config.settings.pan_depth_db;
                return strip;
            }
            // Extra DAW inputs share the daw-share strip settings.
            if id.starts_with("daw-share") {
                let mut strip = config.live_strip;
                strip.pan_depth_db = config.settings.pan_depth_db;
                return strip;
            }
            Strip::default()
        };
        // Solo-in-place is per destination/bus, not global: soloing
        // a DAW strip must not mute voice into fluxer-voice. The
        // gate is applied per route below (all sends post-fader).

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
        let solo_gated: Vec<bool> = routes
            .iter()
            .enumerate()
            .map(|(index, route)| {
                let source = strip_of(&route.from_id);
                if source.solo || source.solo_safe {
                    return false;
                }
                routes.iter().enumerate().any(|(other_index, other)| {
                    other_index != index
                        && other.destination() == route.destination()
                        && other.from_id != route.from_id
                        && gains
                            .get(other_index)
                            .copied()
                            .flatten()
                            .is_some_and(|gain| gain > -60.0)
                        && {
                            let strip = strip_of(&other.from_id);
                            strip.solo && !strip.muted && !strip.inactive
                        }
                })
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
                    if ["fluxer-voice", "fluxer-live", "discord-bot"].contains(&node) {
                        return true;
                    }
                    if visited.contains(&node) {
                        continue;
                    }
                    visited.push(node);
                    for next in routes.iter().filter(|r| r.enabled && !r.muted && r.from_id == node) {
                        stack.push(next.to_id.as_str());
                        if next.to_id == MASTER_IN_ID {
                            stack.push(next.destination());
                        }
                    }
                }
                false
            })
            .collect();
        let matrices: Vec<PanMatrix> = routes
            .iter()
            .map(|route| {
                if route.follow_main_pan {
                    // Post-fader tap already carries the main pan;
                    // identity avoids applying it twice.
                    PanMatrix::IDENTITY
                } else {
                    balance_matrix(route.pan, config.settings.pan_depth_db)
                }
            })
            .collect();
        let linear_gains: Vec<f32> = routes
            .iter()
            .enumerate()
            .map(|(index, route)| {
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
            voice_reaches_send,
            matrices,
            linear_gains,
        }
    }

    pub fn evaluate(
        &mut self,
        config: &EngineConfig,
        inputs: &HashMap<String, Vec<f32>>,
        preamp_applied: &[&str],
        voice_send_muted: bool,
    ) -> GraphOutput {
        let plan = self.plan_for(config, inputs);
        let routes: &[RouteConfig] = &plan.routes;
        let gains: &[Option<f32>] = &plan.gains;
        let is_cycle_leg: &[bool] = &plan.is_cycle_leg;
        let order: &[String] = &plan.order;
        let strip_of = |id: &str| -> Strip {
            plan.strips.get(id).copied().unwrap_or_default()
        };
        let mut post_taps: HashMap<String, Vec<f32>> = HashMap::new();
        let mut node_outputs: HashMap<String, Vec<f32>> = HashMap::new();
        let mut destinations: HashMap<String, Vec<f32>> =
            DESTINATIONS.iter().map(|id| (id.to_string(), blank())).collect();
        let mut master_destinations: HashMap<String, Vec<f32>> =
            DESTINATIONS.iter().map(|id| (id.to_string(), blank())).collect();

        // Contribution of one route into a buffer, from the current
        // tap or the previous block for cycle legs.
        let route_signal = |index: usize,
                            post_taps: &HashMap<String, Vec<f32>>,
                            prev_post: &HashMap<String, Vec<f32>>|
         -> Option<(Vec<f32>, f32, PanMatrix)> {
            let route = &routes[index];
            let gain_db = gains.get(index).copied().flatten()?;
            // -inf sends (new sends start silent) contribute nothing.
            if gain_db <= -60.0 {
                return None;
            }
            // Effective call mute/PTT gate (reachability cached in
            // the plan): voice-mic must not reach any send
            // destination while muted; local-monitor cue stays.
            if voice_send_muted && plan.voice_reaches_send[index] {
                return None;
            }
            if plan.solo_gated[index] {
                return None;
            }
            let tap = if is_cycle_leg[index] {
                prev_post.get(&route.from_id)
            } else {
                post_taps.get(&route.from_id)
            }?;
            Some((tap.clone(), plan.linear_gains[index], plan.matrices[index]))
        };

        for id in order {
            let strip = strip_of(id);
            // Node input: external source block plus every route
            // into this node (bus output assigned as an input is a
            // legitimate source here).
            let mut input = inputs.get(id).cloned().unwrap_or_else(blank);
            for (index, route) in routes.iter().enumerate() {
                if route.to_id != *id {
                    continue;
                }
                if let Some((signal, gain, pan)) =
                    route_signal(index, &post_taps, &self.prev_post)
                {
                    add_scaled(&mut input, &signal, gain, pan);
                }
            }
            if strip.inactive {
                // Track off: no voice at all (sends included),
                // state preserved in profile. Distinct from mute.
                input = blank();
            }
            // Input preamp (voice already applied before inserts).
            if !preamp_applied.contains(&id.as_str()) {
                apply_preamp(&mut input, strip.preamp_percent);
            }
            // Mute/fader/pan. Solo gating is per route target
            // (see route_signal), so the shared post tap itself is
            // never solo-muted for every destination at once.
            let mut main = blank();
            mix_strip(&strip, false, &input, &mut main);
            post_taps.insert(id.clone(), main.clone());
            // No output preamp: node output is the post-fader tap.
            node_outputs.insert(id.clone(), main);
        }

        // Destination sums from post-fader send taps,
        // split direct vs master-bound. No implicit master send:
        // a track not routed to Out does not enter the master
        // (direct Discord/monitor bypass; voice-channel routes
        // are MasterIN-bound by definition).
        for (index, route) in routes.iter().enumerate() {
            if !DESTINATIONS.contains(&route.to_id.as_str()) && route.to_id != MASTER_IN_ID {
                continue;
            }
            if let Some((signal, gain, pan)) =
                route_signal(index, &post_taps, &self.prev_post)
            {
                let target = if route.via_master() {
                    master_destinations.get_mut(route.destination())
                } else {
                    destinations.get_mut(&route.to_id)
                };
                if let Some(dst) = target {
                    add_scaled(dst, &signal, gain, pan);
                }
            }
        }

        self.prev_post = post_taps;
        GraphOutput { destinations, master_destinations, node_outputs }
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
        assert_eq!(out.destinations["local-monitor"][0], 0.0);
        assert_eq!(out.master_destinations["fluxer-voice"][0], 0.0);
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
        assert!((out.destinations["local-monitor"][0] - 0.5).abs() < 1e-6);
    }

    #[test]
    fn send_pan_and_follow_main_pan() {
        let cfg = config(json!({
            "strips": [{"sourceId":"daw-share","gainDb":0,"pan":1.0}],
            "buses": [{"id":"live-bus","gainDb":0}],
            "routes": [
                {"id":"r1","fromId":"daw-share","toId":"live-bus","enabled":true,"gainDb":0,"followMainPan":true},
                {"id":"r2","fromId":"live-bus","toId":"fluxer-live","enabled":true,"gainDb":0,"pan":-1.0}
            ]
        }));
        let mut graph = MixerGraph::new();
        let inputs = HashMap::from([("daw-share".to_string(), block(0.5))]);
        let out = graph.evaluate(&cfg, &inputs, &[], false);
        // Follow-main-pan hard right kills left into the bus; the
        // bus send pan hard left then keeps only that (silent) left.
        assert_eq!(out.master_destinations["fluxer-live"][0], 0.0);
        assert_eq!(out.master_destinations["fluxer-live"][1], 0.0);
        assert!((out.node_outputs["live-bus"][1] - 0.5).abs() < 1e-6);
    }

    #[test]
    fn bus_to_bus_and_new_send_silence() {
        let cfg = config(json!({
            "strips": [{"sourceId":"daw-share","gainDb":0}],
            "buses": [{"id":"live-bus","gainDb":0},{"id":"mix-bus","gainDb":-6}],
            "routes": [
                {"id":"r1","fromId":"daw-share","toId":"mix-bus","enabled":true,"gainDb":0},
                {"id":"r2","fromId":"mix-bus","toId":"live-bus","enabled":true,"gainDb":0},
                {"id":"r3","fromId":"live-bus","toId":"fluxer-live","enabled":true,"gainDb":0},
                {"id":"new","fromId":"daw-share","toId":"discord-bot","enabled":true,"gainDb":-60}
            ]
        }));
        let mut graph = MixerGraph::new();
        let inputs = HashMap::from([("daw-share".to_string(), block(0.5))]);
        let out = graph.evaluate(&cfg, &inputs, &[], false);
        // -6 dB mix bus in the chain.
        assert!((out.master_destinations["fluxer-live"][0] - 0.5 * db_to_gain(-6.0)).abs() < 1e-5);
        assert_eq!(out.destinations["discord-bot"][0], 0.0);
    }

    #[test]
    fn feedback_cycle_is_delayed_and_capped_not_howling() {
        let cfg = config(json!({
            "strips": [{"sourceId":"daw-share","gainDb":12,"preampPercent":200}],
            "buses": [{"id":"live-bus","gainDb":12,"preampPercent":200}],
            "routes": [
                {"id":"a","fromId":"daw-share","toId":"live-bus","enabled":true,"gainDb":12},
                {"id":"b","fromId":"live-bus","toId":"daw-share","enabled":true,"gainDb":12},
                {"id":"out","fromId":"live-bus","toId":"fluxer-live","enabled":true,"gainDb":0}
            ]
        }));
        let mut graph = MixerGraph::new();
        let mut peak = 0.0f32;
        for _ in 0..50 {
            let inputs = HashMap::from([("daw-share".to_string(), block(0.5))]);
            let out = graph.evaluate(&cfg, &inputs, &[], false);
            peak = peak.max(out.master_destinations["fluxer-live"][0].abs());
            assert!(out.master_destinations["fluxer-live"].iter().all(|s| s.is_finite()));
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
        assert!(out.master_destinations["fluxer-voice"].iter().all(|v| *v == 0.0));
        assert!(out.master_destinations["fluxer-live"].iter().all(|v| *v == 0.0));
    }

    #[test]
    fn destinations_are_pre_master_and_legacy_pan_is_neutral() {
        // Master mute/fader/inserts/output preamp are the caller's
        // single stage after destination combining; graph sums must
        // be raw so single-bus voice+Mix is not master-processed
        // twice. Legacy masterPan is backup-only, image neutral.
        let profile = json!({
            "settings": {"masterGainDb": -6, "masterMuted": true, "masterPan": 1.0, "legacyMasterPan": 1.0, "masterOutputPreampPercent": 200},
            "strips": [{"sourceId":"voice-mic","gainDb":0}],
            "routes": [{"id":"r","fromId":"voice-mic","toId":"fluxer-voice","enabled":true,"gainDb":0}]
        });
        let inputs = HashMap::from([("voice-mic".to_string(), block(0.5))]);
        let out = MixerGraph::new().evaluate(&config(profile), &inputs, &["voice-mic"], false);
        assert!((out.master_destinations["fluxer-voice"][0] - 0.5).abs() < 1e-6);
        assert!((out.master_destinations["fluxer-voice"][1] - 0.5).abs() < 1e-6);
    }

    #[test]
    fn solo_is_per_destination_not_global() {
        // Soloing DAW (live destination) must not mute voice into
        // fluxer-voice; soloing within one bus mutes the other
        // source into that bus only.
        let cfg = config(json!({
            "strips": [
                {"sourceId":"voice-mic","gainDb":0},
                {"sourceId":"daw-share","gainDb":0,"solo":true}
            ],
            "buses": [{"id":"live-bus","gainDb":0}],
            "routes": [
                {"id":"v","fromId":"voice-mic","toId":"fluxer-voice","enabled":true,"gainDb":0},
                {"id":"d","fromId":"daw-share","toId":"live-bus","enabled":true,"gainDb":0},
                {"id":"v2","fromId":"voice-mic","toId":"live-bus","enabled":true,"gainDb":0},
                {"id":"l","fromId":"live-bus","toId":"fluxer-live","enabled":true,"gainDb":0}
            ]
        }));
        let mut graph = MixerGraph::new();
        let inputs = HashMap::from([
            ("voice-mic".to_string(), block(0.5)),
            ("daw-share".to_string(), block(0.25)),
        ]);
        let out = graph.evaluate(&cfg, &inputs, &["voice-mic"], false);
        assert!((out.master_destinations["fluxer-voice"][0] - 0.5).abs() < 1e-6);
        // Voice into the soloed live bus is gated; DAW passes.
        assert!((out.master_destinations["fluxer-live"][0] - 0.25).abs() < 1e-6);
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
        assert!((out.master_destinations["fluxer-voice"][0] - 0.5).abs() < 1e-6);
        assert_eq!(graph.plan_builds, 1);
        // Same revision + same input keys: plan reused.
        let out = graph.evaluate(&config(profile(7, 0.0)), &inputs, &["voice-mic"], false);
        assert!((out.master_destinations["fluxer-voice"][0] - 0.5).abs() < 1e-6);
        assert_eq!(graph.plan_builds, 1);
        // New revision: rebuilt, new gain applies.
        let out = graph.evaluate(&config(profile(8, -6.0)), &inputs, &["voice-mic"], false);
        assert!((out.master_destinations["fluxer-voice"][0] - 0.5 * db_to_gain(-6.0)).abs() < 1e-5);
        assert_eq!(graph.plan_builds, 2);
        // Same revision, extra input key: rebuilt (mirror routes).
        let mut more = inputs.clone();
        more.insert("daw-share-2".to_string(), block(0.25));
        let _ = graph.evaluate(&config(profile(8, -6.0)), &more, &["voice-mic"], false);
        assert_eq!(graph.plan_builds, 3);
        // Revision 0 never caches.
        let _ = graph.evaluate(&config(profile(0, 0.0)), &inputs, &["voice-mic"], false);
        let _ = graph.evaluate(&config(profile(0, 0.0)), &inputs, &["voice-mic"], false);
        assert_eq!(graph.plan_builds, 5);
    }

    #[test]
    fn legacy_profile_without_routes_still_sounds() {
        let cfg = config(json!({}));
        let mut graph = MixerGraph::new();
        let inputs = HashMap::from([
            ("voice-mic".to_string(), block(0.25)),
            ("daw-share".to_string(), block(0.5)),
        ]);
        let out = graph.evaluate(&cfg, &inputs, &["voice-mic"], false);
        assert!((out.master_destinations["fluxer-voice"][0] - 0.25).abs() < 1e-6);
        assert!((out.master_destinations["fluxer-live"][0] - 0.5).abs() < 1e-6);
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
            assert!((out.master_destinations["fluxer-voice"][0] - 0.25).abs() < 1e-6);
            assert!((out.destinations["discord-bot"][0] - 0.25).abs() < 1e-6);
            assert!((out.node_outputs["voice-mic"][0] - 0.25).abs() < 1e-6);
        }
        let cfg = config(json!({
            "strips": [{"sourceId":"voice-mic","gainDb":0,"preampPercent":398}],
            "routes": [{"id":"main","fromId":"voice-mic","toId":"fluxer-voice","enabled":true,"gainDb":0,"mainOutput":true}]
        }));
        assert_eq!(cfg.voice_strip.preamp_percent, 398.0);
        let inputs = HashMap::from([("voice-mic".to_string(), block(0.1))]);
        // preamp_applied empty: graph applies the input preamp.
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &[], false);
        assert!((out.master_destinations["fluxer-voice"][0] - 0.398).abs() < 1e-6);
    }

    #[test]
    fn voice_send_mute_gates_send_destinations_not_monitor_cue() {
        // Mute/PTT: voice must not reach Fluxer voice/live or
        // Discord, directly or through a bus; the direct
        // local-monitor cue stays audible.
        let cfg = config(json!({
            "strips": [{"sourceId":"voice-mic","gainDb":0},{"sourceId":"daw-share","gainDb":0}],
            "buses": [{"id":"live-bus","gainDb":0}],
            "routes": [
                {"id":"main","fromId":"voice-mic","toId":"fluxer-voice","enabled":true,"gainDb":0,"mainOutput":true},
                {"id":"vbus","fromId":"voice-mic","toId":"live-bus","enabled":true,"gainDb":0},
                {"id":"daw","fromId":"daw-share","toId":"live-bus","enabled":true,"gainDb":0,"mainOutput":true},
                {"id":"live","fromId":"live-bus","toId":"fluxer-live","enabled":true,"gainDb":0,"mainOutput":true},
                {"id":"disc","fromId":"live-bus","toId":"discord-bot","enabled":true,"gainDb":0},
                {"id":"cue","fromId":"voice-mic","toId":"local-monitor","enabled":true,"gainDb":0}
            ]
        }));
        let inputs = HashMap::from([
            ("voice-mic".to_string(), block(0.5)),
            ("daw-share".to_string(), block(0.25)),
        ]);
        let out = MixerGraph::new().evaluate(&cfg, &inputs, &["voice-mic"], true);
        assert_eq!(out.master_destinations["fluxer-voice"][0], 0.0);
        // DAW still sounds in live/discord; voice does not.
        assert!((out.master_destinations["fluxer-live"][0] - 0.25).abs() < 1e-6);
        assert!((out.destinations["discord-bot"][0] - 0.25).abs() < 1e-6);
        assert!((out.destinations["local-monitor"][0] - 0.5).abs() < 1e-6);
    }

    #[test]
    fn master_in_routing_and_direct_bypass() {
        // Out (MasterIN) routes are master-bound per final
        // destination; direct Discord/monitor bypass the master;
        // a track not routed to Out never enters the master.
        let cfg = config(json!({
            "routes": [
                {"id":"a","fromId":"voice-mic","toId":"master-in","masterDestination":"fluxer-voice","enabled":true,"gainDb":0},
                {"id":"b","fromId":"daw-share","toId":"discord-bot","enabled":true,"gainDb":0},
                {"id":"c","fromId":"daw-share","toId":"master-in","masterDestination":"discord-bot","enabled":true,"gainDb":-6},
                {"id":"d","fromId":"voice-mic","toId":"local-monitor","enabled":true,"gainDb":0}
            ]
        }));
        let mut graph = MixerGraph::new();
        let inputs = HashMap::from([
            ("voice-mic".to_string(), block(0.5)),
            ("daw-share".to_string(), block(0.25)),
        ]);
        let out = graph.evaluate(&cfg, &inputs, &[], false);
        assert!((out.master_destinations["fluxer-voice"][0] - 0.5).abs() < 1e-6);
        assert_eq!(out.destinations["fluxer-voice"][0], 0.0);
        assert!((out.destinations["discord-bot"][0] - 0.25).abs() < 1e-6);
        assert!((out.master_destinations["discord-bot"][0] - 0.25 * db_to_gain(-6.0)).abs() < 1e-5);
        assert!((out.destinations["local-monitor"][0] - 0.5).abs() < 1e-6);
        assert_eq!(out.master_destinations["local-monitor"][0], 0.0);
        assert_eq!(out.master_destinations["fluxer-live"][0], 0.0);
    }
}
