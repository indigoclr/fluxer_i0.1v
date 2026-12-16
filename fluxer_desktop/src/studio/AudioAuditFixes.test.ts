// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {ActivityAggregator} from './Activity';
import {effectiveRouteGainsDb, FEEDBACK_LOOP_GAIN_CAP_DB} from './Mixer';

describe('voiceSendMuted activity ownership', () => {
	it('only the voice surface owns it, and leaving the call keeps it for Discord', () => {
		const agg = new ActivityAggregator();
		agg.update({source: 'voice', inCall: true, voiceSendMuted: true});
		expect(agg.state.voiceSendMuted).toBe(true);
		// Other surfaces cannot clear the mute gate.
		agg.update({source: 'mixer', studioUiVisible: true, voiceSendMuted: false});
		expect(agg.state.voiceSendMuted).toBe(true);
		agg.update({source: 'discord', discordSending: true, voiceSendMuted: false});
		expect(agg.state.voiceSendMuted).toBe(true);
		// Leaving the call must NOT unmute Discord sending:
		// overall mute is shared current state.
		agg.update({source: 'voice', inCall: false});
		expect(agg.state.voiceSendMuted).toBe(true);
		agg.update({source: 'voice', voiceSendMuted: false});
		expect(agg.state.voiceSendMuted).toBe(false);
	});

	it('masterSendBlocked is voice-owned and survives Discord mode closing', () => {
		const agg = new ActivityAggregator();
		agg.update({source: 'discord', discordSending: true});
		agg.update({source: 'voice', masterSendBlocked: true});
		expect(agg.state.masterSendBlocked).toBe(true);
		expect(agg.state.discordSending).toBe(true);
		// Closing surfaces / other owners cannot clear the block:
		// a live Discord send must not resume from the old device.
		agg.update({source: 'mixer', studioUiVisible: false, masterSendBlocked: false});
		agg.update({source: 'discord', discordSending: true, masterSendBlocked: false});
		agg.update({source: 'settings', studioUiVisible: false, masterSendBlocked: false});
		expect(agg.state.masterSendBlocked).toBe(true);
		// Resolution/recovery (voice owner) reopens the same send.
		agg.update({source: 'voice', masterSendBlocked: false});
		expect(agg.state.masterSendBlocked).toBe(false);
		expect(agg.state.discordSending).toBe(true);
	});

	it('live screen-share direct audio with null identity is unknown-system', () => {
		const agg = new ActivityAggregator();
		agg.update({source: 'screen', liveSharing: true, screenShareAudioDirect: true, screenShareAudioOutput: null});
		expect(agg.state.screenShareAudioOutput?.inputKind).toBe('unknown-system-audio');
		agg.update({source: 'screen', liveSharing: false, screenShareAudioDirect: false});
		expect(agg.state.screenShareAudioOutput).toBeNull();
	});

	it('pushToTalkGated is voice-owned and survives leaving the call for Discord', () => {
		const agg = new ActivityAggregator();
		agg.update({source: 'voice', inCall: true, pushToTalkGated: true});
		expect(agg.state.pushToTalkGated).toBe(true);
		agg.update({source: 'mixer', studioUiVisible: true, pushToTalkGated: false});
		expect(agg.state.pushToTalkGated).toBe(true);
		// PTT state is current key/mode state: Discord-only
		// sending must remain gated.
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

describe('reload initial gate cannot overwrite held mute', () => {
	it('unknown-explicit report keeps held mute; knowing report clears', () => {
		const agg = new ActivityAggregator();
		agg.update({source: 'voice', voiceSendMuted: true, masterSendBlocked: true});
		// Reloaded renderer: explicit latch unknown, computed
		// gate open, blocked field omitted (partial report).
		agg.update({source: 'voice', voiceSendMuted: false, pushToTalkGated: false, explicitGateKnown: false});
		expect(agg.state.voiceSendMuted).toBe(true);
		expect(agg.state.masterSendBlocked).toBe(true);
		expect(agg.gateOverwritePrevented).toBe(1);
		// Adapter ensure/enable makes the latch known: the
		// same open gate now clears the held mute.
		agg.update({source: 'voice', voiceSendMuted: false, explicitGateKnown: true});
		expect(agg.state.voiceSendMuted).toBe(false);
		expect(agg.gateOverwritePrevented).toBe(1);
	});
});

describe('playbackRoute activity ownership (audio-share separation proof input)', () => {
	it('defaults unknown, only voice owns it, reset returns to unknown', () => {
		const agg = new ActivityAggregator();
		expect(agg.state.playbackRoute).toBe('unknown');
		agg.update({source: 'voice', playbackRoute: 'default'});
		expect(agg.state.playbackRoute).toBe('default');
		// Other surfaces cannot forge the playback route.
		agg.update({source: 'mixer', studioUiVisible: true, playbackRoute: 'explicit'});
		expect(agg.state.playbackRoute).toBe('default');
		agg.update({source: 'discord', discordSending: true, playbackRoute: 'explicit'});
		expect(agg.state.playbackRoute).toBe('default');
		// Playback moved to an explicit device mid-share.
		agg.update({source: 'voice', playbackRoute: 'explicit'});
		expect(agg.state.playbackRoute).toBe('explicit');
		expect(agg.reset().playbackRoute).toBe('unknown');
	});
});

describe('PTT reload gate (unknown PTT must not overwrite held gate)', () => {
	it('unknown-PTT report keeps held PTT gate; knowing report clears it', () => {
		const agg = new ActivityAggregator();
		agg.update({source: 'voice', pushToTalkGated: true, pushToTalkGateKnown: true});
		expect(agg.state.pushToTalkGated).toBe(true);
		// Renderer reload before keybind hydration: initial
		// values read as PTT inactive / not gated.
		agg.update({source: 'voice', pushToTalkGated: false, pushToTalkGateKnown: false});
		expect(agg.state.pushToTalkGated).toBe(true);
		expect(agg.pttGateOverwritePrevented).toBe(1);
		// Partial report omitting PTT also preserves it.
		agg.update({source: 'voice', voiceSendMuted: false});
		expect(agg.state.pushToTalkGated).toBe(true);
		// Hydration done: knowing report owns the gate again.
		agg.update({source: 'voice', pushToTalkGated: false, pushToTalkGateKnown: true});
		expect(agg.state.pushToTalkGated).toBe(false);
		expect(agg.pttGateOverwritePrevented).toBe(1);
	});
});
