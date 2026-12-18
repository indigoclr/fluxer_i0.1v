// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {
	selectVoiceParticipantTileScreenShareState,
	type VoiceParticipantTileScreenShareSignals,
} from './VoiceParticipantTileStateMachine';

function signals(
	overrides: Partial<VoiceParticipantTileScreenShareSignals>,
): VoiceParticipantTileScreenShareSignals {
	return {
		graphTileState: 'idle',
		isScreenShare: true,
		isOwnScreenShare: false,
		isFocusedPlaceholderTile: false,
		isFocusPresentationTile: false,
		isTrackReference: true,
		cameraLocallyDisabled: false,
		isRepublishGracePending: false,
		...overrides,
	};
}

describe('voice participant tile screen-share state', () => {
	it('shows watch-failed for a real share whose watch failed', () => {
		expect(selectVoiceParticipantTileScreenShareState(signals({graphTileState: 'failed'}))).toBe(
			'watchFailed',
		);
	});

	// Audio share: the black placeholder is ~0 fps by design and
	// its card is the share surface. A placeholder first-frame /
	// subscription failure (graph 'failed') must not cover the
	// card with the watch-failed surface, matching the buffering
	// and stream-ended suppression.
	it('never shows watch-failed over an audio-share card', () => {
		expect(
			selectVoiceParticipantTileScreenShareState(
				signals({graphTileState: 'failed', hasAudioOnlyScreenShare: true}),
			),
		).toBe('idle');
	});

	it('keeps buffering and stream-ended suppressed for an audio-share card', () => {
		expect(
			selectVoiceParticipantTileScreenShareState(
				signals({graphTileState: 'subscribedAwaitingFrame', hasAudioOnlyScreenShare: true}),
			),
		).toBe('idle');
		expect(
			selectVoiceParticipantTileScreenShareState(
				signals({
					graphTileState: 'publicationMissing',
					hasAudioOnlyScreenShare: true,
					isTrackReference: false,
				}),
			),
		).toBe('idle');
	});

	it('still shows the watch prompt for an unwatched audio-share card', () => {
		expect(
			selectVoiceParticipantTileScreenShareState(
				signals({graphTileState: 'idle', hasAudioOnlyScreenShare: true, isTrackReference: false}),
			),
		).toBe('watchPrompt');
	});
});
