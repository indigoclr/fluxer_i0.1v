// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {
	buildStudioMasterPublishOptions,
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
