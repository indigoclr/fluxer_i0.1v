// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Tracks owned by a running studio bridge (Voice + Live master
 * tracks and the direct audio-share track). Live and direct
 * share publish with the ScreenShareAudio source, so screen-share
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
