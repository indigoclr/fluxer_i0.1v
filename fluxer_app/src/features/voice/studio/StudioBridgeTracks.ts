// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Tracks owned by a running studio bridge (Master track and
 * the direct audio-share track). Direct share publishes with
 * the ScreenShareAudio source, so screen-share
 * handling must never treat them as screen-share audio: stopping/
 * reconfiguring a share, the publication cap, mute sync and
 * reconnect snapshots all exclude these tracks, otherwise master
 * or direct-share output is unpublished or hijacked. Kept in its
 * own module so publication utilities can check ownership
 * without importing the whole bridge.
 */
const studioBridgeTracks = new WeakSet<MediaStreamTrack>();

export function registerStudioBridgeTrack(track: MediaStreamTrack): void {
	studioBridgeTracks.add(track);
}

export function isStudioBridgeTrack(track: MediaStreamTrack | null | undefined): boolean {
	return track != null && studioBridgeTracks.has(track);
}

/**
 * Mute-sync target for one local audio publication, or null when
 * mute sync must not touch it at all.
 *
 * Studio-owned tracks are always excluded, whatever source they
 * publish with: the single Master OUT track rides the Microphone
 * source and the direct audio-share track rides ScreenShareAudio,
 * so source-based sync used to mute the whole Master OUT (every
 * strip routed to it, not just the voice) on self/server/deafen
 * mute and stop the direct share on mute-stream-audio. Call mute
 * and PTT are both post-master engine gates on Master OUT; the
 * bridge lifecycle owns the Master track's enabled/muted state.
 * Only the non-studio Gate 0 standard mic (never a failure
 * bypass; fault state is explicit no-send) follows mic mute,
 * and only real screen-share audio follows mute-stream-audio.
 */
export function muteSyncTargetForPublication(input: {
	readonly studioOwned: boolean;
	readonly isMicrophone: boolean;
	readonly isScreenShareAudio: boolean;
	readonly micMuted: boolean;
	readonly muteStreamAudio: boolean;
}): boolean | null {
	if (input.studioOwned) return null;
	if (input.isMicrophone) return input.micMuted;
	if (input.isScreenShareAudio) return input.muteStreamAudio;
	return null;
}
