// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {addMixerBus, addMixerInput, MAX_MIXER_INPUTS, type MixerInputsProfileLike} from './MixerInputs';

function profile(): MixerInputsProfileLike {
	return {
		sources: [{id: 'voice-mic', kind: 'voice-mic', name: 'Mic', enabled: true}],
		strips: [{sourceId: 'voice-mic', gainDb: 0, muted: false, solo: false, pan: 0}],
		buses: [
			{id: 'bus-1', name: 'Bus1', gainDb: 0, muted: false, solo: false, pan: 0},
			{id: 'bus-2', name: 'Bus2', gainDb: 0, muted: false, solo: false, pan: 0},
		],
		routes: [
			{id: 'route-mic-master', fromId: 'voice-mic', toId: 'master-in', enabled: true, gainDb: 0, mainOutput: true},
		],
	};
}

describe('addMixerInput / addMixerBus', () => {
	it('adds In1 after Mic with main OUT = Master', () => {
		const p = profile();
		expect(addMixerInput(p)).toBe('input-1');
		expect(p.strips.map((s) => s.sourceId)).toEqual(['voice-mic', 'input-1']);
		expect(p.sources.find((s) => s.id === 'input-1')?.name).toBe('In1');
		const route = p.routes.find((r) => r.fromId === 'input-1');
		expect(route).toMatchObject({toId: 'master-in', mainOutput: true, enabled: true});
		expect(route?.masterDestination).toBeUndefined();
	});

	it('multiple inputs get unique ids/names and keep order', () => {
		const p = profile();
		addMixerInput(p);
		addMixerInput(p);
		addMixerInput(p);
		expect(p.strips.map((s) => s.sourceId)).toEqual(['voice-mic', 'input-1', 'input-2', 'input-3']);
		expect(p.sources.map((s) => s.name)).toEqual(['Mic', 'In1', 'In2', 'In3']);
	});

	it('respects the 8-input cap', () => {
		const p = profile();
		for (let i = 0; i < MAX_MIXER_INPUTS; i += 1) expect(addMixerInput(p)).not.toBeNull();
		expect(addMixerInput(p)).toBeNull();
		expect(p.sources.filter((s) => s.kind === 'mixer-input')).toHaveLength(MAX_MIXER_INPUTS);
	});

	it('reuses a freed number without colliding with user names', () => {
		const p = profile();
		p.sources.push({id: 'input-2', kind: 'mixer-input', name: 'In1', enabled: true});
		p.strips.push({sourceId: 'input-2', gainDb: 0, muted: false, solo: false, pan: 0});
		expect(addMixerInput(p)).toBe('input-1');
		expect(p.sources.find((s) => s.id === 'input-1')?.name).toBe('In1 2');
	});

	it('adds a generic empty BusN with no routes', () => {
		const p = profile();
		expect(addMixerBus(p)).toBe('bus-3');
		expect(p.buses.map((b) => b.name)).toEqual(['Bus1', 'Bus2', 'Bus3']);
		expect(p.routes.some((r) => r.fromId === 'bus-3' || r.toId === 'bus-3')).toBe(false);
	});
});
