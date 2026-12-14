// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {ActivityAggregator} from './Activity';
import {effectiveRouteGainsDb, FEEDBACK_LOOP_GAIN_CAP_DB} from './Mixer';

describe('voiceSendMuted activity ownership', () => {
	it('only the voice surface owns it, and leaving the call clears it', () => {
		const agg = new ActivityAggregator();
		agg.update({source: 'voice', inCall: true, voiceSendMuted: true});
		expect(agg.state.voiceSendMuted).toBe(true);
		// Other surfaces cannot clear the mute gate.
		agg.update({source: 'mixer', studioUiVisible: true, voiceSendMuted: false});
		expect(agg.state.voiceSendMuted).toBe(true);
		agg.update({source: 'discord', discordSending: true, voiceSendMuted: false});
		expect(agg.state.voiceSendMuted).toBe(true);
		// Leaving the call clears it so Discord-only sending is not
		// silently gated by a stale call mute.
		agg.update({source: 'voice', inCall: false});
		expect(agg.state.voiceSendMuted).toBe(false);
	});
});

describe('output preamp in feedback cap (main assignment only)', () => {
	it('counts the output preamp on a main-output loop leg, not on sends', () => {
		const buses = [
			{id: 'a', gainDb: 12, preampPercent: 100, outputPreampPercent: 200},
			{id: 'b', gainDb: 12, preampPercent: 100, outputPreampPercent: 200},
		];
		const mainLoop = [
			{id: 'ab', fromId: 'a', toId: 'b', enabled: true, gainDb: 0, mainOutput: true},
			{id: 'ba', fromId: 'b', toId: 'a', enabled: true, gainDb: 0},
		];
		const mainGains = effectiveRouteGainsDb(mainLoop, {strips: [], buses});
		// Tap gains: a main leg +12 fader +6 output preamp, b send leg +12.
		const mainTotal = (mainGains.get('ab') ?? 0) + 18 + (mainGains.get('ba') ?? 0) + 12;
		expect(mainTotal).toBeLessThanOrEqual(FEEDBACK_LOOP_GAIN_CAP_DB + 0.01);

		const sendLoop = [
			{id: 'ab', fromId: 'a', toId: 'b', enabled: true, gainDb: 0},
			{id: 'ba', fromId: 'b', toId: 'a', enabled: true, gainDb: 0},
		];
		const sendGains = effectiveRouteGainsDb(sendLoop, {strips: [], buses});
		// No output preamp on sends: route gains alone meet the cap,
		// i.e. they are capped less than the main-assignment loop.
		const sendSum = (sendGains.get('ab') ?? 0) + (sendGains.get('ba') ?? 0);
		const mainSum = (mainGains.get('ab') ?? 0) + (mainGains.get('ba') ?? 0);
		expect(sendSum).toBeLessThanOrEqual(FEEDBACK_LOOP_GAIN_CAP_DB + 0.01);
		expect(mainSum).toBeLessThan(sendSum - 5);
	});
});
