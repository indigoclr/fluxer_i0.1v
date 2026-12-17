// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {
	buildStudioMasterPublishOptions,
	resolveStudioPublishPlan,
	SCREEN_SHARE_AUDIO_CAPTURE_CONSTRAINTS,
} from './AudioPublishOptions';

describe('Master OUT publish options (Gate 1)', () => {
	it('one stereo Microphone-source track: forceStereo, DTX off, music preset', () => {
		const options = buildStudioMasterPublishOptions({});
		expect(options.forceStereo).toBe(true);
		expect(options.dtx).toBe(false);
		expect(options.source).toBe('microphone');
		expect(options.stream).toBeUndefined();
		expect(options.audioPreset?.maxBitrate).toBe(320000);
		expect(options.audioPreset?.priority).toBe('high');
	});
	it('capture constraints keep 48 kHz stereo with APM off', () => {
		expect(SCREEN_SHARE_AUDIO_CAPTURE_CONSTRAINTS).toEqual({
			channelCount: 2,
			sampleRate: 48000,
			echoCancellation: false,
			noiseSuppression: false,
			autoGainControl: false,
		});
	});
});

describe('A-7 channel cap degradation (RED -> bitrate -> stereo)', () => {
	it('no channel known: desired 320kbps + RED + stereo + DTX off stands', () => {
		const plan = resolveStudioPublishPlan({});
		expect(plan).toMatchObject({
			desiredBitrateBps: 320000,
			channelCapBps: null,
			maxBitrateBps: 320000,
			red: true,
			forceStereo: true,
			dtx: false,
			degraded: [],
		});
	});

	it('384kbps cap: RED sacrificed first, 320kbps stereo kept, wire within cap', () => {
		const plan = resolveStudioPublishPlan({channelBitrateCapBps: 384000});
		expect(plan.red).toBe(false);
		expect(plan.maxBitrateBps).toBe(320000);
		expect(plan.forceStereo).toBe(true);
		expect(plan.degraded).toEqual(['red']);
		expect(plan.estimatedWireBitrateBps).toBeLessThanOrEqual(384000);
		const options = buildStudioMasterPublishOptions({channelBitrateCapBps: 384000});
		expect(options.red).toBe(false);
		expect(options.audioPreset?.maxBitrate).toBe(320000);
		expect(options.forceStereo).toBe(true);
		expect(options.dtx).toBe(false);
	});

	it('96kbps standard cap: RED then bitrate, stereo kept at the cap', () => {
		const plan = resolveStudioPublishPlan({channelBitrateCapBps: 96000});
		expect(plan).toMatchObject({red: false, maxBitrateBps: 96000, forceStereo: true});
		expect(plan.degraded).toEqual(['red', 'bitrate']);
		expect(plan.estimatedWireBitrateBps).toBeLessThanOrEqual(96000);
	});

	it('64kbps default cap: stereo floor exactly met', () => {
		const plan = resolveStudioPublishPlan({channelBitrateCapBps: 64000});
		expect(plan).toMatchObject({red: false, maxBitrateBps: 64000, forceStereo: true});
		expect(plan.degraded).toEqual(['red', 'bitrate']);
	});

	it('32kbps cap: RED, bitrate, then stereo sacrificed last', () => {
		const plan = resolveStudioPublishPlan({channelBitrateCapBps: 32000});
		expect(plan).toMatchObject({red: false, maxBitrateBps: 32000, forceStereo: false, dtx: false});
		expect(plan.degraded).toEqual(['red', 'bitrate', 'stereo']);
		expect(plan.estimatedWireBitrateBps).toBeLessThanOrEqual(32000);
	});

	it('cap large enough for primary + RED keeps everything', () => {
		const plan = resolveStudioPublishPlan({audioBitrateKbps: 128, channelBitrateCapBps: 384000});
		expect(plan).toMatchObject({red: true, maxBitrateBps: 128000, forceStereo: true, degraded: []});
		expect(plan.estimatedWireBitrateBps).toBe(256000);
	});
});
