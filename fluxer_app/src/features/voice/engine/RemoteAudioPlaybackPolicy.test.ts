// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {shouldDisableRemoteAudioPlayback} from './RemoteAudioPlaybackPolicy';

describe('remote audio playback disable', () => {
	it('self/server deafen (effectiveDeaf) silences screen-share audio like microphone audio', () => {
		expect(
			shouldDisableRemoteAudioPlayback({
				isScreenShareAudio: true,
				streamAudioPlaybackEnabled: true,
				locallyMuted: false,
				effectiveDeaf: true,
			}),
		).toBe(true);
		expect(
			shouldDisableRemoteAudioPlayback({
				isScreenShareAudio: false,
				streamAudioPlaybackEnabled: true,
				locallyMuted: false,
				effectiveDeaf: true,
			}),
		).toBe(true);
	});

	it('keeps stream toggle and local mute scopes when not deafened', () => {
		expect(
			shouldDisableRemoteAudioPlayback({
				isScreenShareAudio: true,
				streamAudioPlaybackEnabled: true,
				locallyMuted: true,
				effectiveDeaf: false,
			}),
		).toBe(false);
		expect(
			shouldDisableRemoteAudioPlayback({
				isScreenShareAudio: true,
				streamAudioPlaybackEnabled: false,
				locallyMuted: false,
				effectiveDeaf: false,
			}),
		).toBe(true);
		expect(
			shouldDisableRemoteAudioPlayback({
				isScreenShareAudio: false,
				streamAudioPlaybackEnabled: false,
				locallyMuted: true,
				effectiveDeaf: false,
			}),
		).toBe(true);
	});
});
