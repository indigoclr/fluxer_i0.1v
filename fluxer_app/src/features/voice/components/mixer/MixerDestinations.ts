// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Mixer output destinations: one gathering point, one exit.
 *
 * Every non-share mixer track/bus that leaves the mixer goes to
 * MasterIN ("Out") and through the master stage. There is no
 * direct Discord/Monitor bypass. Master OUT then feeds BOTH
 * voice outputs at once:
 *
 *   - Fluxer voice channel, as two fixed separate tracks
 *     (Voice mono + Live stereo), and
 *   - Discord voice (the same Master OUT signal, Voice+Live),
 *   - and the mic-test return / master meter (same signal).
 *
 * The only routing choice an Out route carries is which Fluxer
 * track it joins (`masterDestination`): Voice or Live. Either
 * choice also reaches Discord and the mic test via Master OUT,
 * so the labels say so. A third choice, Monitor, is a local cue
 * through the master that reaches neither voice output.
 * Screen/app share audio is the sole exempt path and never
 * enters this routing.
 *
 * Separate tracks are fixed ON, but which strip feeds Voice vs
 * Live is the user's choice: there is no source-kind default.
 * A stored MasterIN route with a missing/invalid destination is
 * shown as "Out·未設定" and sends nowhere until picked.
 * Legacy direct/master Discord routes canonicalize to
 * Out·Live (Discord now always receives Master OUT);
 * legacy direct Voice/Live/Monitor routes canonicalize to the
 * matching Out choice.
 */

export const MASTER_IN_ID = 'master-in';

/** Master subsets a route can join. Discord is not one: it
 * always receives the whole Master OUT (Voice+Live). */
export const FINAL_DESTINATION_IDS = ['fluxer-voice', 'fluxer-live', 'local-monitor'] as const;
export type FinalDestinationId = (typeof FINAL_DESTINATION_IDS)[number];

export const FINAL_DESTINATION_LABELS: Record<FinalDestinationId, string> = {
	'fluxer-voice': 'Out·Voice',
	'fluxer-live': 'Out·Live',
	'local-monitor': 'Out·Monitor',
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
	readonly masterDestination: FinalDestinationId;
}

/** Every destination choice offered for I/O OUT and sends. */
export const MIXER_DESTINATION_CHOICES: ReadonlyArray<MixerDestinationChoice> =
	FINAL_DESTINATION_IDS.map((destination) => ({
		id: `${MASTER_IN_ID}:${destination}`,
		name: FINAL_DESTINATION_LABELS[destination],
		toId: MASTER_IN_ID,
		masterDestination: destination,
	}));

export function isFinalDestinationId(value: string | undefined): value is FinalDestinationId {
	return value != null && (FINAL_DESTINATION_IDS as ReadonlyArray<string>).includes(value);
}

/**
 * Canonical master subset for a stored route, or null when the
 * route is a bus route / unset MasterIN route. Legacy Discord
 * routes map to Live: Discord receives Master OUT as a whole,
 * so a Discord-only subset no longer exists.
 */
export function canonicalMasterDestination(
	route: MixerRouteDestinationLike,
): FinalDestinationId | null {
	if (route.toId === MASTER_IN_ID) {
		if (isFinalDestinationId(route.masterDestination)) return route.masterDestination;
		if (route.masterDestination === 'discord-bot') return 'fluxer-live';
		return null;
	}
	if (route.toId === 'discord-bot') return 'fluxer-live';
	return isFinalDestinationId(route.toId) ? route.toId : null;
}

/**
 * Selector value for a stored route. Bus routes keep their bus
 * id; destination routes encode canonically as
 * "master-in:<subset>"; an unset MasterIN route encodes as
 * "master-in:" instead of silently assuming Voice/Live.
 */
export function encodeRouteDestination(route: MixerRouteDestinationLike): string {
	const subset = canonicalMasterDestination(route);
	if (subset != null) return `${MASTER_IN_ID}:${subset}`;
	return route.toId === MASTER_IN_ID ? `${MASTER_IN_ID}:` : route.toId;
}

/**
 * Decode a selector value into route fields. Legacy direct
 * destination values decode to the canonical MasterIN route, so
 * a caller can never create a master-bypass route. Returns null
 * for the unset MasterIN value and unknown suffixes.
 */
export function decodeRouteDestination(
	value: string,
): {toId: string; masterDestination?: FinalDestinationId} | null {
	if (value.startsWith(`${MASTER_IN_ID}:`)) {
		const destination = value.slice(MASTER_IN_ID.length + 1);
		if (isFinalDestinationId(destination)) {
			return {toId: MASTER_IN_ID, masterDestination: destination};
		}
		return destination === 'discord-bot'
			? {toId: MASTER_IN_ID, masterDestination: 'fluxer-live'}
			: null;
	}
	if (value === MASTER_IN_ID || value === '') return null;
	const legacy = canonicalMasterDestination({toId: value});
	return legacy != null ? {toId: MASTER_IN_ID, masterDestination: legacy} : {toId: value};
}

/** True when two routes feed the exact same audible destination. */
export function sameRouteDestination(
	a: MixerRouteDestinationLike,
	b: MixerRouteDestinationLike,
): boolean {
	return encodeRouteDestination(a) === encodeRouteDestination(b);
}

/**
 * Label naming where a route actually goes. `nameOf` resolves
 * bus/source ids; Out routes always name their Fluxer track
 * plus Discord, never a bare "Out".
 */
export function routeDestinationLabel(
	route: MixerRouteDestinationLike,
	nameOf: (id: string) => string,
): string {
	const subset = canonicalMasterDestination(route);
	if (subset != null) return FINAL_DESTINATION_LABELS[subset];
	if (route.toId === MASTER_IN_ID) return 'Out·未設定';
	return nameOf(route.toId);
}

/** True when the route names a destination the engine can send to. */
export function routeDestinationKnown(
	route: MixerRouteDestinationLike,
	knownNodeIds: ReadonlySet<string>,
): boolean {
	if (canonicalMasterDestination(route) != null) return true;
	if (route.toId === MASTER_IN_ID) return false;
	return knownNodeIds.has(route.toId);
}
