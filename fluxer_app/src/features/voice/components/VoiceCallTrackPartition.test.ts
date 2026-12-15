// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {isAudioShareOnlyPublications} from './mixer/AudioShareOutput';

describe('audio-share-only screen-share presentation', () => {
	it('detects designated-output share audio with no video', () => {
		expect(
			isAudioShareOnlyPublications([
				{source: 'microphone', trackName: 'Master', isMuted: false},
				{source: 'screen_share_audio', trackName: '音声共有: Speakers', isMuted: false},
			]),
		).toBe(true);
	});

	it('real video share wins; muted or unmarked audio does not present', () => {
		expect(
			isAudioShareOnlyPublications([
				{source: 'screen_share', trackName: 'screen', isMuted: false},
				{source: 'screen_share_audio', trackName: '音声共有: Speakers', isMuted: false},
			]),
		).toBe(false);
		expect(
			isAudioShareOnlyPublications([
				{source: 'screen_share_audio', trackName: '音声共有: Speakers', isMuted: true},
			]),
		).toBe(false);
		expect(
			isAudioShareOnlyPublications([
				{source: 'screen_share_audio', trackName: 'screen_share_audio', isMuted: false},
			]),
		).toBe(false);
		expect(isAudioShareOnlyPublications([{source: 'microphone', trackName: 'Master'}])).toBe(false);
	});

});
