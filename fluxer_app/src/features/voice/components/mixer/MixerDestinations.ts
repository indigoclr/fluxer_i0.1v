// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Mixer output destinations: one Master OUT.
 *
 * Every non-share mixer track/bus that leaves the mixer goes to
 * Master (`master-in`, no label) and through the single master
 * stage. Master OUT is one stereo signal: Fluxer publishes it
 * as one stereo track, Discord receives the same signal, and
 * the mic-test return / master meter carry it too. There is no
 * Voice/Live split and no direct Discord bypass, so nothing is
 * heard twice.
 *
 * Monitor is not a destination: there is no cue mix or bus.
 * Local Monitor playback and the mic test listen to Master
 * OUT itself; a legacy Monitor route (`master-in` +
 * `local-monitor`, toggled by the strip I button) is only the
 * local-playback switch and carries no signal. Main OUT and
 * send choices are therefore buses + Master only.
 *
 * Legacy Voice/Live/Discord routes (direct or labelled) and
 * MasterIN routes with a missing/unknown label all canonicalize
 * to Master: an assigned OUT always sounds. Screen/app share
 * audio is the sole exempt path and never enters this routing.
 */

export const MASTER_IN_ID = 'master-in';

/** Final destination labels a stored route can carry. Only
 * Master feeds signal; 'local-monitor' is the playback switch. */
export const FINAL_DESTINATION_IDS = ['master', 'local-monitor'] as const;
export type FinalDestinationId = (typeof FINAL_DESTINATION_IDS)[number];

export const FINAL_DESTINATION_LABELS: Record<FinalDestinationId, string> = {
	master: 'Master',
	'local-monitor': 'Monitor',
};

export interface MixerRouteDestinationLike {
	readonly toId: string;
	readonly masterDestination?: string;
}

export interface MixerDestinationChoice {
	/** Selector value; encode/decode with the helpers below. */
	readonly id: string;
	readonly name: string;
	readonly toId: string;
	/** Only Monitor carries a label; Master is plain `master-in`. */
	readonly masterDestination?: 'local-monitor';
}

const MASTER_CHOICE: MixerDestinationChoice = {
	id: MASTER_IN_ID,
	name: FINAL_DESTINATION_LABELS.master,
	toId: MASTER_IN_ID,
};

/** Main OUT choices beyond buses: Master only. */
export const MIXER_MAIN_OUTPUT_CHOICES: ReadonlyArray<MixerDestinationChoice> = [MASTER_CHOICE];

/** Send choices beyond buses: Master only (no Monitor cue). */
export const MIXER_SEND_CHOICES: ReadonlyArray<MixerDestinationChoice> = [MASTER_CHOICE];

/** Every destination choice offered for sends (compat alias). */
export const MIXER_DESTINATION_CHOICES: ReadonlyArray<MixerDestinationChoice> = MIXER_SEND_CHOICES;

export function isFinalDestinationId(value: string | undefined): value is FinalDestinationId {
	return value != null && (FINAL_DESTINATION_IDS as ReadonlyArray<string>).includes(value);
}

/**
 * Canonical final destination of a stored route, or null for a
 * bus route. Legacy Voice/Live/Discord and unset/unknown
 * MasterIN labels are Master.
 */
export function canonicalMasterDestination(
	route: MixerRouteDestinationLike,
): FinalDestinationId | null {
	if (route.toId === MASTER_IN_ID) {
		return route.masterDestination === 'local-monitor' ? 'local-monitor' : 'master';
	}
	if (route.toId === 'local-monitor') return 'local-monitor';
	if (route.toId === 'fluxer-voice' || route.toId === 'fluxer-live' || route.toId === 'discord-bot') {
		return 'master';
	}
	return null;
}

/** Selector value for a stored route (canonical encoding). */
export function encodeRouteDestination(route: MixerRouteDestinationLike): string {
	const destination = canonicalMasterDestination(route);
	if (destination === 'master') return MASTER_IN_ID;
	if (destination === 'local-monitor') return `${MASTER_IN_ID}:local-monitor`;
	return route.toId;
}

/**
 * Decode a selector value into route fields. Legacy values
 * decode to plain Master, so a caller can never create a
 * master-bypass or unset route. A stored Monitor value still
 * decodes to the switch route so existing assignments display
 * and toggle as stored; it is never offered as a new send.
 * Returns null only for ''.
 */
export function decodeRouteDestination(
	value: string,
): {toId: string; masterDestination?: 'local-monitor'} | null {
	if (value === '') return null;
	if (value === MASTER_IN_ID) return {toId: MASTER_IN_ID};
	if (value.startsWith(`${MASTER_IN_ID}:`)) {
		const destination = value.slice(MASTER_IN_ID.length + 1);
		return destination === 'local-monitor'
			? {toId: MASTER_IN_ID, masterDestination: 'local-monitor'}
			: {toId: MASTER_IN_ID};
	}
	const legacy = canonicalMasterDestination({toId: value});
	if (legacy === 'master') return {toId: MASTER_IN_ID};
	if (legacy === 'local-monitor') return {toId: MASTER_IN_ID, masterDestination: 'local-monitor'};
	return {toId: value};
}

/** True when two routes feed the exact same audible destination. */
export function sameRouteDestination(
	a: MixerRouteDestinationLike,
	b: MixerRouteDestinationLike,
): boolean {
	return encodeRouteDestination(a) === encodeRouteDestination(b);
}

/** Label naming where a route actually goes. */
export function routeDestinationLabel(
	route: MixerRouteDestinationLike,
	nameOf: (id: string) => string,
): string {
	const destination = canonicalMasterDestination(route);
	if (destination != null) return FINAL_DESTINATION_LABELS[destination];
	return nameOf(route.toId);
}

/** True when the route names a destination the engine can send to. */
export function routeDestinationKnown(
	route: MixerRouteDestinationLike,
	knownNodeIds: ReadonlySet<string>,
): boolean {
	if (canonicalMasterDestination(route) != null) return true;
	return knownNodeIds.has(route.toId);
}

/**
 * True when an enabled, unmuted route chain from `fromId`
 * reaches Master. Bus hops included; a Monitor switch route
 * does not count. Mirrors the engine/desktop reachability so
 * the mixer can warn about dead-end OUT assignments.
 */
export function routeReachesMaster(
	routes: ReadonlyArray<MixerRouteDestinationLike & {readonly fromId: string; readonly enabled?: boolean; readonly muted?: boolean}>,
	fromId: string,
): boolean {
	const visited = new Set([fromId]);
	const stack = [fromId];
	while (stack.length > 0) {
		const node = stack.pop() as string;
		for (const route of routes) {
			if (route.enabled === false || route.muted === true || route.fromId !== node) continue;
			const destination = canonicalMasterDestination(route);
			if (destination === 'master') return true;
			if (destination == null && !visited.has(route.toId)) {
				visited.add(route.toId);
				stack.push(route.toId);
			}
		}
	}
	return false;
}
