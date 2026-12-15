// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {
	decodeRouteDestination,
	encodeRouteDestination,
	MIXER_DESTINATION_CHOICES,
	MIXER_MAIN_OUTPUT_CHOICES,
	MIXER_SEND_CHOICES,
	routeDestinationKnown,
	routeDestinationLabel,
	routeReachesMaster,
	sameRouteDestination,
} from './MixerDestinations';

describe('mixer destinations (one Master OUT, Monitor is a playback switch)', () => {
	it('main OUT and sends offer Master only; Monitor is not a send destination', () => {
		expect(MIXER_MAIN_OUTPUT_CHOICES.map((choice) => choice.name)).toEqual(['Master']);
		expect(MIXER_SEND_CHOICES.map((choice) => choice.name)).toEqual(['Master']);
		expect(MIXER_DESTINATION_CHOICES).toEqual(MIXER_SEND_CHOICES);
		expect(MIXER_SEND_CHOICES.every((choice) => choice.toId === 'master-in')).toBe(true);
		expect(decodeRouteDestination('master-in')).toEqual({toId: 'master-in'});
		// A stored Monitor switch route still decodes as stored
		// (I-button toggle), it is just never offered as a send.
		expect(decodeRouteDestination('master-in:local-monitor')).toEqual({
			toId: 'master-in',
			masterDestination: 'local-monitor',
		});
	});

	it('labels a route by where it actually goes', () => {
		const nameOf = (id: string) => `bus:${id}`;
		expect(routeDestinationLabel({toId: 'master-in'}, nameOf)).toBe('Master');
		expect(
			routeDestinationLabel({toId: 'master-in', masterDestination: 'fluxer-live'}, nameOf),
		).toBe('Master');
		expect(
			routeDestinationLabel({toId: 'master-in', masterDestination: 'local-monitor'}, nameOf),
		).toBe('Monitor');
		expect(routeDestinationLabel({toId: 'bus-1'}, nameOf)).toBe('bus:bus-1');
	});

	it('canonicalizes legacy Voice/Live/Discord routes to plain Master', () => {
		for (const legacy of ['fluxer-voice', 'fluxer-live', 'discord-bot']) {
			expect(encodeRouteDestination({toId: legacy})).toBe('master-in');
			expect(decodeRouteDestination(legacy)).toEqual({toId: 'master-in'});
			expect(routeDestinationLabel({toId: legacy}, (id) => id)).toBe('Master');
		}
		expect(encodeRouteDestination({toId: 'master-in', masterDestination: 'discord-bot'})).toBe(
			'master-in',
		);
		expect(decodeRouteDestination('local-monitor')).toEqual({
			toId: 'master-in',
			masterDestination: 'local-monitor',
		});
	});

	it('an unset MasterIN route is Master, never a silent dead end', () => {
		expect(encodeRouteDestination({toId: 'master-in'})).toBe('master-in');
		expect(decodeRouteDestination('master-in:')).toEqual({toId: 'master-in'});
		expect(routeDestinationKnown({toId: 'master-in'}, new Set())).toBe(true);
		expect(decodeRouteDestination('')).toBeNull();
	});

	it('legacy Voice and Live are the same destination now', () => {
		const voice = {toId: 'master-in', masterDestination: 'fluxer-voice'};
		const live = {toId: 'master-in', masterDestination: 'fluxer-live'};
		expect(sameRouteDestination(voice, live)).toBe(true);
		expect(sameRouteDestination(live, {toId: 'discord-bot'})).toBe(true);
		expect(
			sameRouteDestination(live, {toId: 'master-in', masterDestination: 'local-monitor'}),
		).toBe(false);
	});

	it('routeReachesMaster follows bus hops and ignores Monitor/dead ends', () => {
		const routes = [
			{fromId: 'voice-mic', toId: 'bus-1', enabled: true},
			{fromId: 'bus-1', toId: 'master-in', enabled: true},
			{fromId: 'input-1', toId: 'bus-2', enabled: true},
			{fromId: 'input-2', toId: 'master-in', masterDestination: 'local-monitor', enabled: true},
			{fromId: 'input-3', toId: 'bus-1', enabled: true, muted: true},
		];
		expect(routeReachesMaster(routes, 'voice-mic')).toBe(true);
		expect(routeReachesMaster(routes, 'input-1')).toBe(false);
		expect(routeReachesMaster(routes, 'input-2')).toBe(false);
		expect(routeReachesMaster(routes, 'input-3')).toBe(false);
	});
});
