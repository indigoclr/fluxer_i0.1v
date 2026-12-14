// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Tracks owned by a running studio bridge (voice + post-master Mix).
 * The Mix track publishes with the ScreenShareAudio source, so
 * screen-share handling must never treat it as share audio:
 * stopping/reconfiguring a share, the publication cap, mute sync
 * and reconnect snapshots all exclude these tracks, otherwise the
 * master output is unpublished or hijacked by the (exempt, dry)
 * share audio. Kept in its own module so publication utilities
 * can check ownership without importing the whole bridge.
 */
const studioBridgeTracks = new WeakSet<MediaStreamTrack>();

export function registerStudioBridgeTrack(track: MediaStreamTrack): void {
	studioBridgeTracks.add(track);
}

export function isStudioBridgeTrack(track: MediaStreamTrack | null | undefined): boolean {
	return track != null && studioBridgeTracks.has(track);
}
