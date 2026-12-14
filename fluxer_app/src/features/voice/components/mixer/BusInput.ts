// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure routing helpers for the mixer: feedback-loop detection and
 * the bus strip IN selector (bus input = the set of routes into the
 * bus, edited in the same routes[] the source strips write).
 * Structural types only, so this module stays unit-testable without
 * importing the strip component.
 */

export interface BusRouteLike {
	id: string;
	fromId: string;
	toId: string;
	enabled: boolean;
	gainDb: number;
	followMainPan?: boolean;
	pan?: number;
	muted?: boolean;
	mainOutput?: boolean;
	masterDestination?: string;
}

export interface BusInputProfileLike {
	sources: ReadonlyArray<{id: string; name: string}>;
	strips: ReadonlyArray<{sourceId: string}>;
	buses: ReadonlyArray<{id: string; name: string}>;
	routes: ReadonlyArray<BusRouteLike>;
}

/**
 * Exception: assigning an output to an input is explicitly allowed
 * (output loopback / app output / bus output are legitimate inputs).
 * Only an assignment that actually closes a feedback loop is warned
 * about, with the loop path shown and the effective gain capped;
 * the assignment is kept, never auto-disabled. Mirrors
 * fluxer_desktop/src/studio/Mixer.ts, which the renderer cannot import.
 */
export const FEEDBACK_LOOP_GAIN_CAP_DB = -12;

/** Loop path (node ids) if enabling fromId -> toId closes a cycle. */
export function feedbackLoopPath(
	routes: ReadonlyArray<BusRouteLike>,
	fromId: string,
	toId: string,
): Array<string> | null {
	if (fromId === toId) return [fromId, toId];
	const edges = new Map<string, Array<string>>();
	for (const route of routes) {
		if (!route.enabled || route.muted) continue;
		const list = edges.get(route.fromId) ?? [];
		list.push(route.toId);
		edges.set(route.fromId, list);
	}
	const prev = new Map<string, string>();
	const queue = [toId];
	const visited = new Set([toId]);
	while (queue.length > 0) {
		const node = queue.shift() as string;
		for (const next of edges.get(node) ?? []) {
			if (visited.has(next)) continue;
			visited.add(next);
			prev.set(next, node);
			if (next === fromId) {
				const back = [fromId];
				let cursor = fromId;
				while (cursor !== toId) {
					cursor = prev.get(cursor) as string;
					back.unshift(cursor);
				}
				return [fromId, ...back];
			}
			queue.push(next);
		}
	}
	return null;
}

/** Would adding/enabling a send fromId -> toId close a routing cycle? */
export function routeWouldCycle(routes: ReadonlyArray<BusRouteLike>, fromId: string, toId: string): boolean {
	return feedbackLoopPath(routes, fromId, toId) != null;
}

/** One candidate feeding a bus, shown in the bus strip IN selector. */
export interface MixerBusInputCandidate {
	id: string;
	name: string;
	/** An enabled, unmuted route from this candidate into the bus exists. */
	checked: boolean;
	/** The incoming route is the candidate's main output (I/O OUT). */
	mainOutput?: boolean;
	/** Loop path (display names) if this input closes a feedback cycle. */
	loopPath?: string;
}

/**
 * Bus input = the set of routes into the bus. Candidates are every
 * input strip and every bus (including the bus itself: output-as-input
 * is legitimate, a self/cycle assignment is warned and gain-capped,
 * never rejected). Master is not a candidate: MasterIN is a fixed
 * destination and Master OUT is the voice-channel audio.
 */
export function busInputCandidates(
	profile: BusInputProfileLike,
	busId: string,
): Array<MixerBusInputCandidate> {
	const nameOf = (id: string) =>
		profile.buses.find((bus) => bus.id === id)?.name ??
		profile.sources.find((source) => source.id === id)?.name ??
		id;
	const candidates: Array<{id: string; name: string}> = [
		...profile.strips.map((strip) => ({id: strip.sourceId, name: nameOf(strip.sourceId)})),
		...profile.buses.map((bus) => ({
			id: bus.id,
			name: bus.id === busId ? `${bus.name}バス（自身）` : `${bus.name}バス`,
		})),
	];
	return candidates.map((candidate) => {
		const incoming = profile.routes.filter(
			(route) => route.fromId === candidate.id && route.toId === busId,
		);
		const loop = feedbackLoopPath(
			profile.routes.filter((route) => !(route.fromId === candidate.id && route.toId === busId)),
			candidate.id,
			busId,
		);
		return {
			...candidate,
			checked: incoming.some((route) => route.enabled && route.muted !== true),
			mainOutput: incoming.some((route) => route.mainOutput === true),
			loopPath: loop?.map((id) => nameOf(id)).join(' → '),
		};
	});
}

/**
 * Toggle one bus input in the same routes[] the source strips edit,
 * so both surfaces always agree and the change is one profile edit
 * (immediate engine reflection, Undo-able). Checking reuses an
 * existing route (gain/pan preserved; a route parked at -inf is
 * raised to 0 dB so the assignment is audible) or creates one at
 * 0 dB following main pan, without stealing the candidate's main
 * output. Unchecking disables the route and demotes a main-output
 * route so the candidate's I/O OUT honestly shows no destination;
 * the route itself is kept (reversible, settings preserved).
 */
export function setBusInput<R extends BusRouteLike>(
	routes: Array<R>,
	fromId: string,
	busId: string,
	checked: boolean,
	makeId: () => string,
): void {
	const existing = routes.filter((route) => route.fromId === fromId && route.toId === busId);
	if (checked) {
		if (existing.length === 0) {
			routes.push({
				id: makeId(),
				fromId,
				toId: busId,
				enabled: true,
				gainDb: 0,
				followMainPan: true,
				pan: 0,
				muted: false,
			});
			return;
		}
		for (const route of existing) {
			route.enabled = true;
			route.muted = false;
			if (route.gainDb <= -60) route.gainDb = 0;
		}
		return;
	}
	for (const route of existing) {
		route.enabled = false;
		if (route.mainOutput === true) route.mainOutput = false;
	}
}

