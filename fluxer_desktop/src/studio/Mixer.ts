// SPDX-License-Identifier: AGPL-3.0-or-later

import type {ChannelStrip, Route, StereoBus, StudioDestinationId, StudioProfile} from '@electron/studio/Types';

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

export function gainToDb(gain: number): number {
	return gain <= 0 ? Number.NEGATIVE_INFINITY : 20 * Math.log10(gain);
}

/**
 * Balance law for stereo sources: centre is unity on both sides, turning
 * toward one side attenuates the other to silence at the extreme. The
 * favoured side is never boosted, so panning cannot cause clipping.
 */
export function panGains(pan: number): {left: number; right: number} {
	const clamped = Math.max(-1, Math.min(1, pan));
	return {
		left: clamped <= 0 ? 1 : 1 - clamped,
		right: clamped >= 0 ? 1 : 1 + clamped,
	};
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

/** Expands a mono input to stereo with an explicit channel mapping. */
export function upmixMono(buffer: Float32Array, mapping: 'both' | 'left' | 'right' = 'both'): Float32Array {
	const stereo = new Float32Array(buffer.length * 2);
	for (let frame = 0; frame < buffer.length; frame += 1) {
		stereo[frame * 2] = mapping === 'right' ? 0 : buffer[frame];
		stereo[frame * 2 + 1] = mapping === 'left' ? 0 : buffer[frame];
	}
	return stereo;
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
	const anySolo = inputs.some((input) => input.strip.solo);
	for (const {strip, buffer} of inputs) {
		if (strip.muted) continue;
		if (anySolo && !strip.solo) continue;
		const gain = dbToGain(strip.gainDb);
		const pan = panGains(strip.pan);
		const leftGain = gain * pan.left;
		const rightGain = gain * pan.right;
		const available = Math.min(frames, Math.floor(buffer.length / 2));
		for (let frame = 0; frame < available; frame += 1) {
			out[frame * 2] += buffer[frame * 2] * leftGain;
			out[frame * 2 + 1] += buffer[frame * 2 + 1] * rightGain;
		}
	}
	return out;
}

export function applyBus(buffer: Float32Array, bus: StereoBus): Float32Array {
	if (bus.muted) return new Float32Array(buffer.length);
	const gain = dbToGain(bus.gainDb);
	const pan = panGains(bus.pan);
	const out = new Float32Array(buffer.length);
	for (let frame = 0; frame < Math.floor(buffer.length / 2); frame += 1) {
		out[frame * 2] = buffer[frame * 2] * gain * pan.left;
		out[frame * 2 + 1] = buffer[frame * 2 + 1] * gain * pan.right;
	}
	return out;
}

export type RoutingProblemKind =
	'cycle' | 'unknown-endpoint' | 'duplicate-route' | 'daw-into-voice-mic' | 'system-audio-feedback-risk';

export interface RoutingProblem {
	readonly kind: RoutingProblemKind;
	readonly routeId: string | null;
	readonly message: string;
	/** Node-id loop path for cycle problems, e.g. ['live-bus','mix-bus','live-bus']. */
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

type RouteLike = Pick<Route, 'id' | 'fromId' | 'toId' | 'enabled' | 'muted' | 'gainDb'>;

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
export function effectiveRouteGainDb(routes: ReadonlyArray<RouteLike>, route: RouteLike): number {
	return routeInFeedbackLoop(routes, route.id) != null
		? Math.min(route.gainDb, FEEDBACK_LOOP_GAIN_CAP_DB)
		: route.gainDb;
}

const DESTINATION_IDS: ReadonlySet<string> = new Set<StudioDestinationId>([
	'fluxer-voice',
	'fluxer-live',
	'discord-bot',
	'local-monitor',
]);

/**
 * Validates a routing graph: endpoints exist, no duplicates, feedback
 * loops are warned about (path + gain cap, assignment preserved — see
 * FEEDBACK_LOOP_GAIN_CAP_DB), and the two hazards we must never ship
 * silently — DAW Share mixed into the voice mic path, and system audio
 * sent back out where it would be re-captured. Output->input
 * assignments (output loopback / app output / bus output as an input)
 * are legitimate and are not problems by themselves.
 */
export function validateRouting(profile: StudioProfile): Array<RoutingProblem> {
	const problems: Array<RoutingProblem> = [];
	const sourceKinds = new Map(profile.sources.map((source) => [source.id, source.kind]));
	const busIds = new Set(profile.buses.map((bus) => bus.id));
	const known = (id: string): boolean => sourceKinds.has(id) || busIds.has(id) || DESTINATION_IDS.has(id);

	const seen = new Set<string>();
	for (const route of profile.routes) {
		if (!known(route.fromId) || !known(route.toId)) {
			problems.push({
				kind: 'unknown-endpoint',
				routeId: route.id,
				message: `Route ${route.id} references an unknown source, bus or destination`,
			});
		}
		const key = `${route.fromId}->${route.toId}`;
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
		if (source.kind === 'daw-share' && reaches(source.id, 'fluxer-voice')) {
			problems.push({
				kind: 'daw-into-voice-mic',
				routeId: null,
				message: 'DAW Share reaches the Fluxer voice (mic) destination; this must be an explicit choice',
			});
		}
		if (source.kind === 'system-audio' && (reaches(source.id, 'fluxer-live') || reaches(source.id, 'discord-bot'))) {
			problems.push({
				kind: 'system-audio-feedback-risk',
				routeId: null,
				message: 'System audio is routed to a send destination; remote voices may be re-captured and echoed',
			});
		}
	}
	return problems;
}

/** Enabled, unmuted routes that feed one destination directly. */
export function routesInto(profile: StudioProfile, destination: StudioDestinationId): Array<Route> {
	return profile.routes.filter((route) => route.enabled && !route.muted && route.toId === destination);
}
