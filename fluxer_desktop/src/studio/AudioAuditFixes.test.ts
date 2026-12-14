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

	it('pushToTalkGated is voice-owned and survives leaving the call for Discord', () => {
		const agg = new ActivityAggregator();
		agg.update({source: 'voice', inCall: true, pushToTalkGated: true});
		expect(agg.state.pushToTalkGated).toBe(true);
		agg.update({source: 'mixer', studioUiVisible: true, pushToTalkGated: false});
		expect(agg.state.pushToTalkGated).toBe(true);
		// Unlike the voice-mic mute, PTT state is current key/mode
		// state: Discord-only sending must remain gated.
		agg.update({source: 'voice', inCall: false});
		expect(agg.state.pushToTalkGated).toBe(true);
		agg.update({source: 'voice', pushToTalkGated: false});
		expect(agg.state.pushToTalkGated).toBe(false);
	});
});

describe('input preamp max +12 dB; legacy output preamp ignored', () => {
	it('caps loop gain with 398% input preamps; legacy output values add nothing', () => {
		const buses = [
			{id: 'a', gainDb: 12, preampPercent: 398, legacyOutputPreampPercent: 200},
			{id: 'b', gainDb: 12, preampPercent: 398, legacyOutputPreampPercent: 0},
		];
		const loop = [
			{id: 'ab', fromId: 'a', toId: 'b', enabled: true, gainDb: 0, mainOutput: true},
			{id: 'ba', fromId: 'b', toId: 'a', enabled: true, gainDb: 0},
		];
		const gains = effectiveRouteGainsDb(loop, {strips: [], buses});
		// Tap per leg: +12 dB input preamp (398%) +12 dB fader.
		const total = (gains.get('ab') ?? 0) + 24 + (gains.get('ba') ?? 0) + 24;
		expect(total).toBeLessThanOrEqual(FEEDBACK_LOOP_GAIN_CAP_DB + 0.01);
	});
});
