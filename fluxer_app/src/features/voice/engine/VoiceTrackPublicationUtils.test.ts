// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {registerStudioBridgeTrack} from '@app/features/voice/studio/StudioBridgeTracks';
import {hasRealScreenShareVideo} from './VoiceTrackPublicationUtils';

function participantWith(publications: Array<{source: string; track?: unknown}>): never {
	return {
		trackPublications: new Map(publications.map((publication, index) => [String(index), publication])),
	} as never;
}

describe('hasRealScreenShareVideo', () => {
	it('is false with no publications and true with a real screen-share video', () => {
		expect(hasRealScreenShareVideo(participantWith([]))).toBe(false);
		expect(
			hasRealScreenShareVideo(
				participantWith([{source: 'screen_share', track: {mediaStreamTrack: {}}}]),
			),
		).toBe(true);
		expect(
			hasRealScreenShareVideo(
				participantWith([{source: 'screen_share_audio', track: {mediaStreamTrack: {}}}]),
			),
		).toBe(false);
	});

	it('excludes the audio share black placeholder (studio bridge track)', () => {
		const placeholderTrack = {} as MediaStreamTrack;
		registerStudioBridgeTrack(placeholderTrack);
		expect(
			hasRealScreenShareVideo(
				participantWith([{source: 'screen_share', track: {mediaStreamTrack: placeholderTrack}}]),
			),
		).toBe(false);
	});
});
