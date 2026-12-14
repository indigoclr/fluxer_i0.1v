// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {busInputCandidates, setBusInput, type BusRouteLike} from './BusInput';

const profile = (routes: Array<BusRouteLike>) => ({
	sources: [
		{id: 'voice-mic', name: 'Voice Mic'},
		{id: 'daw-share', name: 'DAW Share'},
	],
	strips: [{sourceId: 'voice-mic'}, {sourceId: 'daw-share'}],
	buses: [
		{id: 'live-bus', name: 'Live'},
		{id: 'mix-bus', name: 'Mix'},
	],
	routes,
});

describe('bus input selector (routes into the bus)', () => {
	it('lists strips and buses (including itself) with checked/main state', () => {
		const candidates = busInputCandidates(
			profile([
				{id: 'r1', fromId: 'daw-share', toId: 'live-bus', enabled: true, gainDb: 0, mainOutput: true},
				{id: 'r2', fromId: 'voice-mic', toId: 'live-bus', enabled: true, gainDb: -6, muted: true},
			]),
			'live-bus',
		);
		expect(candidates.map((c) => c.id)).toEqual(['voice-mic', 'daw-share', 'live-bus', 'mix-bus']);
		expect(candidates.find((c) => c.id === 'daw-share')).toMatchObject({checked: true, mainOutput: true});
		// Muted incoming route is not an audible bus input.
		expect(candidates.find((c) => c.id === 'voice-mic')?.checked).toBe(false);
		expect(candidates.find((c) => c.id === 'live-bus')?.name).toContain('自身');
	});

	it('checking creates an audible route without stealing the main output', () => {
		const routes: Array<BusRouteLike> = [
			{id: 'r1', fromId: 'voice-mic', toId: 'master-in', enabled: true, gainDb: 0, mainOutput: true},
		];
		setBusInput(routes, 'voice-mic', 'live-bus', true, () => 'r2');
		expect(routes).toHaveLength(2);
		expect(routes[1]).toMatchObject({fromId: 'voice-mic', toId: 'live-bus', enabled: true, gainDb: 0});
		expect(routes[1]?.mainOutput).toBeUndefined();
		expect(routes[0]?.mainOutput).toBe(true);
	});

	it('checking reuses a parked route, preserving gain above the floor', () => {
		const routes: Array<BusRouteLike> = [
			{id: 'r1', fromId: 'daw-share', toId: 'live-bus', enabled: false, gainDb: -60, muted: true, pan: 0.5},
			{id: 'r2', fromId: 'mix-bus', toId: 'live-bus', enabled: false, gainDb: -9},
		];
		setBusInput(routes, 'daw-share', 'live-bus', true, () => 'unused');
		setBusInput(routes, 'mix-bus', 'live-bus', true, () => 'unused');
		// -inf parked route is raised so the assignment is audible; pan kept.
		expect(routes[0]).toMatchObject({enabled: true, muted: false, gainDb: 0, pan: 0.5});
		expect(routes[1]).toMatchObject({enabled: true, gainDb: -9});
		expect(routes).toHaveLength(2);
	});

	it('unchecking disables and demotes a main-output route, keeping it', () => {
		const routes: Array<BusRouteLike> = [
			{id: 'r1', fromId: 'daw-share', toId: 'live-bus', enabled: true, gainDb: -3, mainOutput: true},
		];
		setBusInput(routes, 'daw-share', 'live-bus', false, () => 'unused');
		expect(routes[0]).toMatchObject({enabled: false, mainOutput: false, gainDb: -3});
		// Re-checking restores audibility from the same route.
		setBusInput(routes, 'daw-share', 'live-bus', true, () => 'unused');
		expect(routes[0]).toMatchObject({enabled: true, gainDb: -3});
		expect(routes).toHaveLength(1);
	});

	it('flags self and cycle inputs with a loop path instead of rejecting', () => {
		const candidates = busInputCandidates(
			profile([{id: 'r1', fromId: 'live-bus', toId: 'mix-bus', enabled: true, gainDb: 0}]),
			'live-bus',
		);
		expect(candidates.find((c) => c.id === 'live-bus')?.loopPath).toBe('Live → Live');
		expect(candidates.find((c) => c.id === 'mix-bus')?.loopPath).toBe('Mix → Live → Mix');
		expect(candidates.find((c) => c.id === 'voice-mic')?.loopPath).toBeUndefined();
	});
});
