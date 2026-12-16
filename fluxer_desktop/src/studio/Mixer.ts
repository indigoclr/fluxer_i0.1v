// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	MASTER_IN_ID,
	allInsertSlots,
	TRACK_INSERT_CAPACITY,
	MAX_BLACKLIST_ENTRIES,
	MAX_BUSES,
	MAX_MIXER_INPUTS,
	MAX_PLUGIN_STATE_BASE64_CHARS,
	MAX_ROUTES,
	MAX_STRIPS,
	VOICE_INSERT_CAPACITY,
} from '@electron/studio/Types';
import type {ChannelStrip, Route, StudioProfile} from '@electron/studio/Types';
import {canonicalCaptureSelection} from '@electron/studio/WindowsAudio';
import {builtinPluginDisplayName} from '@fluxer/desktop_ipc/src/DesktopLabels';

/**
 * Canonical destination of a route: 'master' (the one transmitted
 * OUT), 'local-monitor' (legacy Monitor route: local Master OUT
 * playback switch only, carries no signal), or the bus id for
 * bus routes. Legacy Voice/Live/Discord labels are Master:
 * there is no Voice/Mix split, no Monitor cue mix and no
 * direct Discord bypass. Local Monitor playback and the mic
 * test listen to Master OUT itself.
 */
export function routeDestination(route: {readonly toId: string; readonly masterDestination?: string}): string {
	if (route.toId === MASTER_IN_ID) {
		return route.masterDestination === 'local-monitor' ? 'local-monitor' : 'master';
	}
	if (route.toId === 'local-monitor') return 'local-monitor';
	if (route.toId === 'fluxer-voice' || route.toId === 'fluxer-live' || route.toId === 'discord-bot') {
		return 'master';
	}
	return route.toId;
}

/**
 * Local Monitor playback switch: any enabled, unmuted legacy
 * Monitor route turns local listening to Master OUT itself on.
 * The route's gain/pan carry no signal (no cue mix exists);
 * muted/disabled routes keep it off. Mirrors the engine's
 * monitor_playback_enabled.
 */
export function localMonitorPlaybackEnabled(
	routes: ReadonlyArray<RouteLike>,
): boolean {
	return routes.some(
		(route) => route.enabled && !route.muted && routeDestination(route) === 'local-monitor',
	);
}

/** True when an enabled, unmuted route chain from `fromId`
 * reaches Master (the transmitted OUT). Bus hops included;
 * a Monitor switch route does not count. */
export function reachesMaster(
	routes: ReadonlyArray<RouteLike>,
	fromId: string,
): boolean {
	const visited = new Set([fromId]);
	const stack = [fromId];
	while (stack.length > 0) {
		const node = stack.pop() as string;
		for (const route of routes) {
			if (!route.enabled || route.muted || route.fromId !== node) continue;
			const destination = routeDestination(route);
			if (destination === 'master') return true;
			if (destination !== 'local-monitor' && !visited.has(destination)) {
				visited.add(destination);
				stack.push(destination);
			}
		}
	}
	return false;
}

/**
 * True when a source reaches Master: the studio send can sound.
 * When false Master is not published and the send is
 * explicit no-send (no raw-mic bypass, no silent
 * standard-mic fallback). An empty
 * bus routed to Master does not count: `sourceIds` are the
 * profile's source strip ids (Mic + mixer inputs). Without
 * source ids, any enabled Master route counts (legacy callers).
 */
export function anyRouteReachesMaster(
	routes: ReadonlyArray<RouteLike>,
	sourceIds?: ReadonlyArray<string>,
): boolean {
	if (sourceIds != null && sourceIds.length > 0) {
		return sourceIds.some((id) => reachesMaster(routes, id));
	}
	return routes.some(
		(route) => route.enabled && !route.muted && routeDestination(route) === 'master',
	);
}

/**
 * Virtual stereo mixer + routing core.
 *
 * Audio is interleaved stereo float32 end to end. Nothing in here ever
 * downmixes to mono except the explicit downmixToMono() used for
 * destinations that cannot take stereo, and that is always a deliberate,
 * visible choice by the caller.
 */

export function dbToGain(db: number): number {
	return 10 ** (db / 20);
}

/** Fader gain: -60 dB is fader bottom (-inf), exact silence.
 * Mirrors dsp::fader_gain_db in the native engine. */
export function faderGainDb(db: number): number {
	return db <= -60 ? 0 : dbToGain(db);
}

/**
 * Pan depth (centre attenuation) is fixed at -3 dB; it is not a
 * setting and no profile field carries it. Identical constant in
 * the native engine (dsp::PAN_DEPTH_DB).
 */
export const PAN_DEPTH_DB = -3;

/**
 * Pan law: with the fixed -3 dB depth the centre is attenuated by
 * 3 dB on both sides and hard sides are unity/silence. depthDb is
 * only varied internally (0 dB balance trim, legacy-depth folding
 * during profile migration); it is never user-selectable.
 */
export function panGains(pan: number, depthDb: number = PAN_DEPTH_DB): {left: number; right: number} {
	const clamped = Math.max(-1, Math.min(1, pan));
	if (!(depthDb < 0)) {
		return {
			left: clamped <= 0 ? 1 : 1 - clamped,
			right: clamped >= 0 ? 1 : 1 + clamped,
		};
	}
	// Pan depth: centre attenuated by depthDb, hard sides unity/0.
	if (clamped <= -1) return {left: 1, right: 0};
	if (clamped >= 1) return {left: 0, right: 1};
	const centre = Math.pow(10, depthDb / 20);
	const k = Math.log(centre) / Math.log(Math.SQRT1_2);
	const t = (clamped + 1) / 2;
	// Clamp: cos(pi/2) tiny-negative ^ fractional k would be NaN.
	return {left: Math.pow(Math.max(0, Math.cos((t * Math.PI) / 2)), k), right: Math.pow(Math.max(0, Math.sin((t * Math.PI) / 2)), k)};
}

export interface PanMatrix {
	/** outL = inL*ll + inR*rl; outR = inL*lr + inR*rr. */
	readonly ll: number; readonly lr: number; readonly rl: number; readonly rr: number;
}

/**
 * Dual pan (Pro Tools stereo track): each channel has its own mono
 * pan knob (L knob default L100, R knob default R100), so the image
 * can narrow as well as move. Each knob uses the fixed -3 dB pan
 * depth law. The balance trim is applied after
 * the dual matrix under the 0 dB law (migration folds any legacy
 * pan-depth attenuation into the trim + gainDb), so Alt-resetting
 * both knobs returns to the migrated sound (reversible).
 * Identical formula in Rust dsp::dual_pan_matrix.
 */
export function dualPanMatrix(panLeft: number, panRight: number, balancePan = 0): PanMatrix {
	const l = panGains(panLeft, PAN_DEPTH_DB);
	const r = panGains(panRight, PAN_DEPTH_DB);
	const bal = panGains(balancePan, 0);
	return {ll: l.left * bal.left, lr: l.right * bal.right, rl: r.left * bal.left, rr: r.right * bal.right};
}

/** Matrix for a strip/bus: dual when panLeft/panRight present, else balance. */
export function stripPanMatrix(
	strip: {readonly pan: number; readonly panLeft?: number; readonly panRight?: number},
): PanMatrix {
	if (strip.panLeft != null && strip.panRight != null) {
		return dualPanMatrix(strip.panLeft, strip.panRight, strip.pan);
	}
	const bal = panGains(strip.pan, PAN_DEPTH_DB);
	return {ll: bal.left, lr: 0, rl: 0, rr: bal.right};
}

export interface MeterReading {
	readonly peakLeft: number;
	readonly peakRight: number;
	readonly rmsLeft: number;
	readonly rmsRight: number;
	readonly clipped: boolean;
}

export function measureStereo(buffer: Float32Array): MeterReading {
	let peakLeft = 0;
	let peakRight = 0;
	let sumLeft = 0;
	let sumRight = 0;
	const frames = Math.floor(buffer.length / 2);
	for (let frame = 0; frame < frames; frame += 1) {
		const left = buffer[frame * 2];
		const right = buffer[frame * 2 + 1];
		peakLeft = Math.max(peakLeft, Math.abs(left));
		peakRight = Math.max(peakRight, Math.abs(right));
		sumLeft += left * left;
		sumRight += right * right;
	}
	return {
		peakLeft,
		peakRight,
		rmsLeft: frames === 0 ? 0 : Math.sqrt(sumLeft / frames),
		rmsRight: frames === 0 ? 0 : Math.sqrt(sumRight / frames),
		clipped: peakLeft >= 1 || peakRight >= 1,
	};
}

export function downmixToMono(buffer: Float32Array): Float32Array {
	const frames = Math.floor(buffer.length / 2);
	const mono = new Float32Array(frames);
	for (let frame = 0; frame < frames; frame += 1) {
		mono[frame] = (buffer[frame * 2] + buffer[frame * 2 + 1]) / 2;
	}
	return mono;
}

export interface MixInput {
	readonly strip: ChannelStrip;
	readonly buffer: Float32Array;
}

/**
 * Mixes channel strips into one stereo bus buffer. Solo-in-place is
 * per destination bus: if anything on THIS bus is soloed, only soloed
 * (and unmuted) strips are heard on it; other destinations (voice vs
 * live) are unaffected. Mute silences the strip's main output on the
 * bus; source meters still read the raw input tap in the engine.
 */
export function mixStrips(inputs: ReadonlyArray<MixInput>, frames: number): Float32Array {
	const out = new Float32Array(frames * 2);
	// Track-off (inactive) strips are silent and never trigger
	// solo; muted solo does not solo either. Solo Safe strips
	// stay audible (mirrors the native graph).
	const anySolo = inputs.some(
		(input) => input.strip.solo && !input.strip.muted && input.strip.inactive !== true,
	);
	for (const {strip, buffer} of inputs) {
		if (strip.muted || strip.inactive === true) continue;
		if (anySolo && !strip.solo && strip.soloSafe !== true) continue;
		const gain = faderGainDb(strip.gainDb);
		const m = stripPanMatrix(strip);
		const available = Math.min(frames, Math.floor(buffer.length / 2));
		for (let frame = 0; frame < available; frame += 1) {
			const inL = buffer[frame * 2];
			const inR = buffer[frame * 2 + 1];
			out[frame * 2] += gain * (inL * m.ll + inR * m.rl);
			out[frame * 2 + 1] += gain * (inL * m.lr + inR * m.rr);
		}
	}
	return out;
}

export type RoutingProblemKind =
	| 'cycle'
	| 'unknown-endpoint'
	| 'duplicate-route'
	| 'input-into-voice-mic'
	| 'system-audio-feedback-risk'
	| 'render-loopback-self-capture'
	| 'cap-exceeded';

export interface RoutingProblem {
	readonly kind: RoutingProblemKind;
	readonly routeId: string | null;
	readonly message: string;
	/** Node-id loop path for cycle problems, e.g. ['bus-1','bus-2','bus-1']. */
	readonly loopPath?: ReadonlyArray<string>;
	/** Effective gain cap applied to loop routes (dB); assignment is kept. */
	readonly gainCapDb?: number;
}

/**
 * Exception (2026-12-14): assigning an output to an input is explicitly
 * allowed. Output-device loopbacks, application outputs and bus outputs
 * are legitimate input candidates and must never be rejected merely for
 * being outputs. Only when an assignment actually closes a feedback loop
 * back into itself do we intervene — and then only by warning, showing
 * the loop path, capping the effective route gain and offering one-click
 * mute. The assignment itself is the user's intent and is preserved;
 * it is never auto-disabled or deleted. Own-app playback capture
 * exclusion (process loopback) is unaffected by this exception.
 */
export const FEEDBACK_LOOP_GAIN_CAP_DB = -12;

export interface FeedbackLoop {
	readonly routeId: string;
	/** Full loop: fromId -> toId -> ... -> fromId (node ids). */
	readonly path: ReadonlyArray<string>;
	readonly gainCapDb: number;
}

type RouteLike = Pick<Route, 'id' | 'fromId' | 'toId' | 'enabled' | 'muted' | 'gainDb'> & {
	/** Legacy labels read as Master; only 'local-monitor' is live. */
	readonly masterDestination?: string;
};

/** Shortest enabled/unmuted path from `from` to `to`, or null. */
function findRoutePath(routes: ReadonlyArray<RouteLike>, from: string, to: string): Array<string> | null {
	if (from === to) return [from];
	const edges = new Map<string, Array<string>>();
	for (const route of routes) {
		if (!route.enabled || route.muted) continue;
		const list = edges.get(route.fromId) ?? [];
		list.push(route.toId);
		edges.set(route.fromId, list);
	}
	const prev = new Map<string, string>();
	const queue = [from];
	const visited = new Set([from]);
	while (queue.length > 0) {
		const node = queue.shift() as string;
		for (const next of edges.get(node) ?? []) {
			if (visited.has(next)) continue;
			visited.add(next);
			prev.set(next, node);
			if (next === to) {
				const path = [to];
				let cursor = to;
				while (cursor !== from) {
					cursor = prev.get(cursor) as string;
					path.unshift(cursor);
				}
				return path;
			}
			queue.push(next);
		}
	}
	return null;
}

/**
 * Every enabled, unmuted route that closes a feedback loop, with the
 * loop path. Output->input assignments that do not loop back are not
 * reported here and need no warning.
 */
export function findFeedbackLoops(routes: ReadonlyArray<RouteLike>): Array<FeedbackLoop> {
	const loops: Array<FeedbackLoop> = [];
	for (const route of routes) {
		if (!route.enabled || route.muted) continue;
		if (route.fromId === route.toId) {
			loops.push({routeId: route.id, path: [route.fromId, route.toId], gainCapDb: FEEDBACK_LOOP_GAIN_CAP_DB});
			continue;
		}
		const back = findRoutePath(routes, route.toId, route.fromId);
		if (back != null) {
			loops.push({routeId: route.id, path: [route.fromId, ...back], gainCapDb: FEEDBACK_LOOP_GAIN_CAP_DB});
		}
	}
	return loops;
}

export function routeInFeedbackLoop(routes: ReadonlyArray<RouteLike>, routeId: string): FeedbackLoop | null {
	return findFeedbackLoops(routes).find((loop) => loop.routeId === routeId) ?? null;
}

/**
 * Gain actually applied to a route. Loop routes are capped so a kept
 * feedback assignment cannot howl at unity; the stored gainDb (user
 * intent) is left untouched and takes effect again once the loop is
 * broken or muted.
 */
export interface RouteGainContext {
	readonly strips: ReadonlyArray<{
		readonly sourceId: string;
		readonly gainDb: number;
		readonly preampPercent?: number;
		readonly inserts?: ReadonlyArray<InsertGainSlotLike>;
	}>;
	readonly buses: ReadonlyArray<{
		readonly id: string;
		readonly gainDb: number;
		readonly preampPercent?: number;
		readonly inserts?: ReadonlyArray<InsertGainSlotLike>;
	}>;
	/** Mixer input sources, for render-loopback self-capture. */
	readonly sources?: ReadonlyArray<{
		readonly id: string;
		readonly kind: string;
		readonly inputKind?: string;
		readonly inputGroup?: string;
		readonly name?: string;
		readonly deviceName?: string | null;
		readonly targetProcessId?: number | null;
	}>;
	/** Master stages on every destination (self-capture loop). */
	readonly settings?: {
		readonly masterGainDb?: number;
		readonly masterMuted?: boolean;
	};
}

type RouteLikeFull = RouteLike & {readonly mainOutput?: boolean};

export interface InsertGainSlotLike {
	readonly enabled: boolean;
	readonly bypassed: boolean;
	readonly builtinKind?: string | null;
	readonly builtinParams?: Readonly<Record<string, number | boolean>> | null;
}

/** Worst-case built-in insert gain of one slot, mirroring
 * config.rs builtin_insert_gain_db (EQ trim + enabled peaking
 * boosts, compressor makeup, iLIMIT gain, gate <= unity).
 * External VST3 internal gain is not in the profile; the engine
 * bounds it dynamically (LoopGainGuard), so it adds 0 here. */
export function builtinInsertGainDb(slot: InsertGainSlotLike): number {
	if (!slot.enabled || slot.bypassed || slot.builtinKind == null) return 0;
	const params = slot.builtinParams ?? {};
	const num = (key: string): number => {
		const value = params[key];
		return typeof value === 'number' && Number.isFinite(value) ? value : 0;
	};
	switch (slot.builtinKind) {
		case 'eq': {
			let total = num('outputTrimDb');
			for (const section of [1, 2, 3]) {
				if (params[`section${section}Enabled`] === true && num(`section${section}Type`) === 1) {
					total += Math.max(0, num(`section${section}GainDb`));
				}
			}
			return total;
		}
		case 'compressor':
			return num('makeupDb');
		case 'gain':
			return num('gainDb');
		default:
			return 0;
	}
}

/** Gain picked up traversing a node to a route tap: input preamp
 * plus built-in insert gain plus the fader (every route is
 * fixed post-fader). No output preamp exists. Mirrors
 * config.rs node_tap_gain_db; omitting the insert term
 * understated the self-capture loop by up to iLIMIT's +48 dB. */
function nodeTapGainDb(context: RouteGainContext, route: RouteLikeFull): number {
	const strip =
		context.strips.find((candidate) => candidate.sourceId === route.fromId) ??
		context.buses.find((candidate) => candidate.id === route.fromId);
	if (strip == null) return 0;
	const preampPercent = strip.preampPercent ?? 100;
	const preampDb = preampPercent > 0 ? 20 * Math.log10(preampPercent / 100) : -60;
	const insertDb = (strip.inserts ?? []).reduce(
		(sum, slot) => sum + builtinInsertGainDb(slot),
		0,
	);
	return preampDb + insertDb + strip.gainDb;
}

/**
 * Render-loopback self-capture: an output device taken as input
 * also captures Fluxer's own playback (remote voices), unlike
 * process loopback which excludes the own tree. When that input
 * reaches a send destination or the local monitor it is a cycle
 * through the OS mixer. Assignment is kept; gains are capped.
 */
/**
 * Mixer input strips fed by an output-device (render) loopback:
 * the only capture kind that also hears Fluxer's own playback.
 * Process loopback excludes the own tree, capture endpoints hear
 * only what the interface routes into them.
 */
function renderLoopbackInputIds(sources: RouteGainContext['sources']): Set<string> {
	// Canonical kind+group, same as capture opening / profile
	// migration: a legacy group-less 'wasapi-loopback' on a
	// capture endpoint (Loopback / Stereo Mix / TotalMix name)
	// is capture and does not recapture own playback; a
	// group-only render record still does.
	return new Set(
		(sources ?? [])
			.filter(
				(source) =>
					source.kind === 'mixer-input' &&
					canonicalCaptureSelection(source).inputGroup === 'render-loopback',
			)
			.map((source) => source.id),
	);
}

/**
 * Per-source self-capture reachability, mirroring Rust
 * render_loopback_source_self_captures: follows bus hops to
 * Master only. Local Monitor playback is Master OUT itself, so
 * a Monitor switch route alone feeds nothing back. An empty
 * route table reaches nothing (no synthesized canonical paths).
 */
function renderSourceSelfCaptures(
	routes: ReadonlyArray<RouteLike>,
	sourceId: string,
): boolean {
	const visited = new Set([sourceId]);
	const stack = [sourceId];
	while (stack.length > 0) {
		const node = stack.pop() as string;
		for (const route of routes) {
			if (!route.enabled || route.muted || route.fromId !== node) continue;
			const label = routeDestination(route);
			if (label === 'master') return true;
			if (!visited.has(label)) {
				visited.add(label);
				stack.push(label);
			}
		}
	}
	return false;
}

export function renderLoopbackSelfCapture(profile: {
	readonly routes: ReadonlyArray<RouteLike>;
	readonly sources?: RouteGainContext['sources'];
}): boolean {
	const renderInputIds = renderLoopbackInputIds(profile.sources);
	if (renderInputIds.size === 0) return false;
	return [...renderInputIds].some((sourceId) =>
		renderSourceSelfCaptures(profile.routes, sourceId),
	);
}

/**
 * Effective gain per route id with the feedback cap applied across
 * ALL mixer gain stages (mirrors the native engine): total loop
 * gain (route gains + each node's preamp and fader) is capped at FEEDBACK_LOOP_GAIN_CAP_DB, so +12 dB
 * faders and 398% (+12 dB) preamps cannot defeat the route cap. The
 * correction lands on one deterministic route per cycle.
 */
export function effectiveRouteGainsDb(
	routes: ReadonlyArray<RouteLikeFull>,
	context: RouteGainContext,
): Map<string, number> {
	const gains = new Map<string, number>();
	for (const route of routes) {
		if (!route.enabled || route.muted) continue;
		gains.set(
			route.id,
			routeInFeedbackLoop(routes, route.id) != null
				? Math.min(route.gainDb, FEEDBACK_LOOP_GAIN_CAP_DB)
				: route.gainDb,
		);
	}
	// Every simple cycle (parallel routes are distinct edges).
	// Shortest-cycle-only enumeration missed longer cycles sharing
	// a chord (square A-B-C-D-A with silent chords), leaving that
	// circulation path uncapped. Mirrors config.rs simple_cycles.
	const active = routes.filter((route) => route.enabled && !route.muted);
	const nodes: Array<string> = [];
	for (const route of active) {
		for (const id of [route.fromId, route.toId]) {
			if (!nodes.includes(id)) nodes.push(id);
		}
	}
	const cycles: Array<Array<RouteLikeFull>> = [];
	let steps = 0;
	let overflow = false;
	for (let start = 0; start < nodes.length && !overflow; start++) {
		const startId = nodes[start] as string;
		const stack: Array<{node: string; path: Array<RouteLikeFull>; visited: Array<string>}> = [
			{node: startId, path: [], visited: [startId]},
		];
		while (stack.length > 0) {
			const {node, path, visited} = stack.pop() as (typeof stack)[number];
			steps += 1;
			if (steps > 200_000 || cycles.length > 1024) {
				overflow = true;
				break;
			}
			for (const route of active) {
				if (route.fromId !== node) continue;
				if (route.toId === startId) {
					const cycle = [...path, route];
					const key = cycle.map((leg) => leg.id).sort().join('|');
					if (!cycles.some((c) => c.map((leg) => leg.id).sort().join('|') === key)) {
						cycles.push(cycle);
					}
				} else if (nodes.indexOf(route.toId) > start && !visited.includes(route.toId)) {
					stack.push({node: route.toId, path: [...path, route], visited: [...visited, route.toId]});
				}
			}
		}
	}
	if (overflow) {
		// Per-leg cap bounds every cycle total.
		for (const route of active) {
			if (routeInFeedbackLoop(routes, route.id) == null) continue;
			const cap = FEEDBACK_LOOP_GAIN_CAP_DB - nodeTapGainDb(context, route);
			gains.set(route.id, Math.min(gains.get(route.id) ?? route.gainDb, cap));
		}
	} else {
		const parallelGroup = (route: RouteLikeFull): Array<RouteLikeFull> =>
			active.filter(
				(candidate) =>
					candidate.fromId === route.fromId &&
					candidate.toId === route.toId &&
					routeDestination(candidate) === routeDestination(route),
			);
		const combinedDb = (route: RouteLikeFull): number => {
			// Parallel sends sum coherently in the graph.
			const linear = parallelGroup(route).reduce(
				(sum, leg) => sum + 10 ** ((gains.get(leg.id) ?? -120) / 20),
				0,
			);
			return linear > 0 ? 20 * Math.log10(linear) : -120;
		};
		// Corrections only reduce gains; a fixed cycle stays fixed.
		for (let pass = 0; pass <= cycles.length; pass++) {
			let corrected = false;
			for (const cycle of cycles) {
				const total = cycle.reduce(
					(sum, route) => sum + combinedDb(route) + nodeTapGainDb(context, route),
					0,
				);
				if (total > FEEDBACK_LOOP_GAIN_CAP_DB) {
					const excess = total - FEEDBACK_LOOP_GAIN_CAP_DB;
					const target = [...cycle].sort((a, b) => a.id.localeCompare(b.id))[0] as RouteLikeFull;
					for (const leg of parallelGroup(target)) {
						gains.set(leg.id, (gains.get(leg.id) ?? leg.gainDb) - excess);
						corrected = true;
					}
				}
			}
			if (!corrected) break;
		}
	}
	{
		// Render-loopback self-capture cap, per render-loopback
		// source (mirrors Rust effective_route_gains): the loop runs
		// destination playback -> render loopback -> that input's
		// strip -> ... -> destination, so downstream bus taps, route
		// gains and the master stage count too, as do coherent
		// render-loopback inputs summing the same playback and
		// parallel outgoing sends from the SAME source. A render
		// input that reaches no destination caps nothing.
		const settings = context.settings;
		const masterDb =
			settings?.masterMuted === true
				? -120
				: (settings?.masterGainDb ?? 0);
		const destinations = ['master', 'local-monitor', MASTER_IN_ID, 'fluxer-voice', 'fluxer-live', 'discord-bot'];
		// Master routes pass the single master stage. A Monitor
		// switch route carries no signal, so it contributes no
		// downstream gain (Rust worst_downstream_gain_db).
		const terminalDb = (route: RouteLikeFull): number =>
			routeDestination(route) === 'local-monitor' ? Number.NEGATIVE_INFINITY : masterDb;
		const worstDownstream = (start: string): number => {
			if (destinations.includes(start)) {
				return start === 'local-monitor' ? Number.NEGATIVE_INFINITY : masterDb;
			}
			let best = Number.NEGATIVE_INFINITY;
			let guard = 0;
			const stack: Array<{node: string; acc: number; visited: Array<string>}> = [
				{node: start, acc: 0, visited: [start]},
			];
			while (stack.length > 0) {
				const {node, acc, visited} = stack.pop() as (typeof stack)[number];
				guard += 1;
				if (guard > 100_000) {
					return (
						active.reduce(
							(sum, route) =>
								sum + Math.max(0, (gains.get(route.id) ?? 0) + nodeTapGainDb(context, route)),
							0,
						) + Math.max(0, masterDb)
					);
				}
				for (const route of active) {
					if (route.fromId !== node || !gains.has(route.id)) continue;
					const next = acc + (gains.get(route.id) as number) + nodeTapGainDb(context, route);
					if (destinations.includes(route.toId)) {
						best = Math.max(best, next + terminalDb(route));
					} else if (!visited.includes(route.toId)) {
						stack.push({node: route.toId, acc: next, visited: [...visited, route.toId]});
					}
				}
			}
			return best;
		};
		const renderInputIds = renderLoopbackInputIds(context.sources);
		const renderInputs = Math.max(1, renderInputIds.size);
		for (const sourceId of renderInputIds) {
			if (!renderSourceSelfCaptures(routes, sourceId)) continue;
			const outgoing = Math.max(
				1,
				active.filter((route) => route.fromId === sourceId).length,
			);
			const coherentDb = 20 * Math.log10(renderInputs * outgoing);
			for (const route of routes) {
				if (route.fromId !== sourceId || !gains.has(route.id)) continue;
				const downstream = worstDownstream(route.toId);
				if (!Number.isFinite(downstream)) continue;
				const cap =
					FEEDBACK_LOOP_GAIN_CAP_DB - nodeTapGainDb(context, route) - downstream - coherentDb;
				gains.set(route.id, Math.min(gains.get(route.id) as number, cap));
			}
		}
	}
	return gains;
}

export function effectiveRouteGainDb(
	routes: ReadonlyArray<RouteLikeFull>,
	route: RouteLikeFull,
	context?: RouteGainContext,
): number {
	if (context != null) {
		return effectiveRouteGainsDb(routes, context).get(route.id) ?? route.gainDb;
	}
	return routeInFeedbackLoop(routes, route.id) != null
		? Math.min(route.gainDb, FEEDBACK_LOOP_GAIN_CAP_DB)
		: route.gainDb;
}

const DESTINATION_IDS: ReadonlySet<string> = new Set<string>([
	'fluxer-voice',
	'fluxer-live',
	'discord-bot',
	'local-monitor',
	// MasterIN ("Out"): a destination-like endpoint, never a source.
	MASTER_IN_ID,
]);

/**
 * Validates a routing graph: endpoints exist, no duplicates, feedback
 * loops are warned about (path + gain cap, assignment preserved — see
 * FEEDBACK_LOOP_GAIN_CAP_DB), and the two hazards we must never ship
 * silently — a mixer input mixed into the voice mic path, and system audio
 * sent back out where it would be re-captured. Output->input
 * assignments (output loopback / app output / bus output as an input)
 * are legitimate and are not problems by themselves.
 */
export function validateRouting(profile: StudioProfile): Array<RoutingProblem> {
	const problems: Array<RoutingProblem> = [];
	// Cap warnings: ProfileStore clamps lists to the engine caps
	// (never silently — it logs), and sitting at a cap is surfaced
	// here so the save result shows it in the UI.
	const capChecks: Array<[string, number, number]> = [
		['固定インサート', profile.voiceFx.vst3Slots.length, VOICE_INSERT_CAPACITY],
		...profile.strips.map(
			(strip): [string, number, number] => [
				`インサート（${strip.sourceId}）`,
				(strip.inserts ?? []).length,
				TRACK_INSERT_CAPACITY,
			],
		),
		...profile.buses.map(
			(bus): [string, number, number] => [
				`インサート（${bus.name}）`,
				(bus.inserts ?? []).length,
				TRACK_INSERT_CAPACITY,
			],
		),
		['ミキサー入力', profile.sources.filter((source) => source.kind === 'mixer-input').length, MAX_MIXER_INPUTS],
		['ストリップ', profile.strips.length, MAX_STRIPS],
		['バス', profile.buses.length, MAX_BUSES],
		['ルート', profile.routes.length, MAX_ROUTES],
		['ブラックリスト', profile.vst3Blacklist.length, MAX_BLACKLIST_ENTRIES],
	];
	for (const [label, count, cap] of capChecks) {
		if (count >= cap) {
			problems.push({
				kind: 'cap-exceeded',
				routeId: null,
				message: `${label}が上限（${cap}）に達しています。超過分は保持されません`,
			});
		}
	}
	for (const slot of allInsertSlots(profile)) {
		if (slot.stateBase64 != null && slot.stateBase64.length > MAX_PLUGIN_STATE_BASE64_CHARS) {
			problems.push({
				kind: 'cap-exceeded',
				routeId: null,
				message: `プラグイン状態（${builtinPluginDisplayName(slot.builtinKind) ?? slot.name}）が上限を超えています。状態は保持されません`,
			});
		}
	}
	// Duplicate slot ids across chains would make freeze/editor
	// positions ambiguous; ProfileStore renames, this warns if a
	// profile bypassed migration.
	{
		const seen = new Set<string>();
		for (const slot of allInsertSlots(profile)) {
			if (seen.has(slot.id)) {
				problems.push({
					kind: 'duplicate-route',
					routeId: null,
					message: `インサートスロットID ${slot.id} がチェーン間で重複しています`,
				});
			}
			seen.add(slot.id);
		}
	}
	const sourceKinds = new Map(profile.sources.map((source) => [source.id, source.kind]));
	const busIds = new Set(profile.buses.map((bus) => bus.id));
	const known = (id: string): boolean => sourceKinds.has(id) || busIds.has(id) || DESTINATION_IDS.has(id);

	const seen = new Set<string>();
	const seenIds = new Set<string>();
	for (const route of profile.routes) {
		if (seenIds.has(route.id)) {
			problems.push({
				kind: 'duplicate-route',
				routeId: route.id,
				message: `Duplicate route id ${route.id}; route ids must be unique`,
			});
		}
		seenIds.add(route.id);
		if (DESTINATION_IDS.has(route.fromId)) {
			// A destination (routing label / legacy discord) is
			// not a source node in the graph; bus outputs and output
			// device/app loopbacks are the assignable outputs. Flag
			// it instead of silently dropping the route in-engine.
			problems.push({
				kind: 'unknown-endpoint',
				routeId: route.id,
				message: `Route ${route.id} starts at destination ${route.fromId}, which cannot be a source; use a bus output or output loopback instead`,
			});
		}
		if (!known(route.fromId) || !known(route.toId)) {
			problems.push({
				kind: 'unknown-endpoint',
				routeId: route.id,
				message: `Route ${route.id} references an unknown source, bus or destination`,
			});
		}
		const key = `${route.fromId}->${route.toId}:${routeDestination(route)}`;
		if (seen.has(key)) {
			problems.push({kind: 'duplicate-route', routeId: route.id, message: `Duplicate route ${key}`});
		}
		seen.add(key);
	}

	// Reachability from each node, following enabled, unmuted routes.
	const edges = new Map<string, Array<string>>();
	for (const route of profile.routes) {
		if (!route.enabled || route.muted) continue;
		const list = edges.get(route.fromId) ?? [];
		list.push(route.toId);
		const label = routeDestination(route);
		if (label !== route.toId) list.push(label);
		// Master OUT also feeds Discord; a Monitor switch route feeds nothing.
		if (label === 'master') list.push('discord-bot');
		edges.set(route.fromId, list);
	}
	const reaches = (from: string, target: string): boolean => {
		const visited = new Set<string>();
		const stack = [from];
		while (stack.length > 0) {
			const node = stack.pop() as string;
			if (node === target) return true;
			if (visited.has(node)) continue;
			visited.add(node);
			for (const next of edges.get(node) ?? []) stack.push(next);
		}
		return false;
	};

	// Feedback loops (incl. self-loops): warn with the loop path and cap
	// the effective gain, but keep the assignment — never auto-disable.
	const nameOf = (id: string): string =>
		profile.sources.find((source) => source.id === id)?.name ??
		profile.buses.find((bus) => bus.id === id)?.name ??
		id;
	for (const loop of findFeedbackLoops(profile.routes)) {
		problems.push({
			kind: 'cycle',
			routeId: loop.routeId,
			loopPath: loop.path,
			gainCapDb: loop.gainCapDb,
			message:
				`Feedback loop ${loop.path.map(nameOf).join(' -> ')}: assignment kept, ` +
				`effective route gain capped at ${loop.gainCapDb} dB; mute the route to silence it`,
		});
	}
	for (const source of profile.sources) {
		if (source.kind === 'system-audio' && reaches(source.id, 'discord-bot')) {
			problems.push({
				kind: 'system-audio-feedback-risk',
				routeId: null,
				message: 'System audio is routed to a send destination; remote voices may be re-captured and echoed',
			});
		}
	}
	if (renderLoopbackSelfCapture(profile)) {
		problems.push({
			kind: 'render-loopback-self-capture',
			routeId: null,
			gainCapDb: FEEDBACK_LOOP_GAIN_CAP_DB,
			message:
				'出力デバイスのループバックはFluxer自身の再生音（相手の声）も拾い、送信先へ戻る自己キャプチャ循環になります。' +
				`割当は保持し、入力の実効ゲインを制限します（上限 ${FEEDBACK_LOOP_GAIN_CAP_DB} dB）。` +
				'アプリ出力（プロセスループバック、自ツリー除外）への切替を推奨します',
		});
	}
	return problems;
}

/** Enabled, unmuted routes feeding a destination ('master', a
 * Monitor switch route, or a bus id). */
export function routesFeeding(
	routes: ReadonlyArray<RouteLike>,
	destination: string,
): Array<RouteLike> {
	return routes.filter(
		(route) => route.enabled && !route.muted && routeDestination(route) === destination,
	);
}
