// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Whether a remote audio publication must be disabled locally.
 * Deafen (self or server — effectiveDeaf covers both) silences
 * screen-share audio exactly like microphone audio; the stream
 * playback toggle and local mute keep their own scopes.
 */
export function shouldDisableRemoteAudioPlayback(input: {
	isScreenShareAudio: boolean;
	streamAudioPlaybackEnabled: boolean;
	locallyMuted: boolean;
	effectiveDeaf: boolean;
}): boolean {
	if (input.effectiveDeaf) return true;
	return input.isScreenShareAudio ? !input.streamAudioPlaybackEnabled : input.locallyMuted;
}
