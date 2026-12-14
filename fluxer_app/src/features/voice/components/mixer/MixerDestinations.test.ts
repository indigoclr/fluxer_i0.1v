// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {
	decodeRouteDestination,
	encodeRouteDestination,
	MIXER_DESTINATION_CHOICES,
	routeDestinationKnown,
	routeDestinationLabel,
	sameRouteDestination,
} from './MixerDestinations';

describe('mixer destinations (MasterIN gathers, Master OUT exits to Fluxer+Discord)', () => {
	it('offers only Out choices: Voice/Live (both +Discord) and Monitor cue', () => {
		expect(MIXER_DESTINATION_CHOICES.map((choice) => choice.name)).toEqual([
			'Out·Voice',
			'Out·Live',
			'Out·Monitor',
		]);
		// No direct Discord/Monitor bypass choice exists.
		expect(MIXER_DESTINATION_CHOICES.every((choice) => choice.toId === 'master-in')).toBe(true);
		// No source-kind default: the chosen value alone decides
		// which separate Fluxer track a strip joins.
		expect(decodeRouteDestination('master-in:fluxer-live')).toEqual({
			toId: 'master-in',
			masterDestination: 'fluxer-live',
		});
		expect(decodeRouteDestination('master-in:fluxer-voice')).toEqual({
			toId: 'master-in',
			masterDestination: 'fluxer-voice',
		});
	});

	it('labels a route by where it actually goes', () => {
		const nameOf = (id: string) => `bus:${id}`;
		expect(
			routeDestinationLabel({toId: 'master-in', masterDestination: 'fluxer-live'}, nameOf),
		).toBe('Out·Live');
		expect(
			routeDestinationLabel({toId: 'master-in', masterDestination: 'fluxer-voice'}, nameOf),
		).toBe('Out·Voice');
		expect(
			routeDestinationLabel({toId: 'master-in', masterDestination: 'local-monitor'}, nameOf),
		).toBe('Out·Monitor');
		expect(routeDestinationLabel({toId: 'live-bus'}, nameOf)).toBe('bus:live-bus');
	});

	it('canonicalizes legacy Discord/direct routes into MasterIN, never bypass', () => {
		// Discord always receives the whole Master OUT now, so a
		// legacy Discord route joins the Live subset.
		expect(encodeRouteDestination({toId: 'discord-bot'})).toBe('master-in:fluxer-live');
		expect(encodeRouteDestination({toId: 'master-in', masterDestination: 'discord-bot'})).toBe(
			'master-in:fluxer-live',
		);
		expect(decodeRouteDestination('discord-bot')).toEqual({
			toId: 'master-in',
			masterDestination: 'fluxer-live',
		});
		expect(decodeRouteDestination('local-monitor')).toEqual({
			toId: 'master-in',
			masterDestination: 'local-monitor',
		});
		expect(routeDestinationLabel({toId: 'discord-bot'}, (id) => id)).toBe('Out·Live');
	});

	it('never assumes Voice/Live for an unset MasterIN route', () => {
		expect(encodeRouteDestination({toId: 'master-in'})).toBe('master-in:');
		expect(decodeRouteDestination('master-in:')).toBeNull();
		expect(decodeRouteDestination('master-in')).toBeNull();
		expect(routeDestinationLabel({toId: 'master-in'}, (id) => id)).toBe('Out·未設定');
		expect(routeDestinationKnown({toId: 'master-in'}, new Set())).toBe(false);
	});

	it('treats Out·Voice and Out·Live as distinct, legacy Discord as Live', () => {
		const voice = {toId: 'master-in', masterDestination: 'fluxer-voice'};
		const live = {toId: 'master-in', masterDestination: 'fluxer-live'};
		expect(sameRouteDestination(voice, live)).toBe(false);
		expect(sameRouteDestination(voice, {...voice})).toBe(true);
		expect(sameRouteDestination(live, {toId: 'discord-bot'})).toBe(true);
		expect(
			sameRouteDestination(live, {toId: 'master-in', masterDestination: 'local-monitor'}),
		).toBe(false);
	});
});
