// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Tracks owned by a running studio bridge (Master track, the
 * direct audio-share track and its black placeholder
 * ScreenShare video track). Direct share publishes with
 * the ScreenShareAudio source and the placeholder with the
 * ScreenShare source, so screen-share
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

/**
 * Black placeholder video ownership seam. The bridge that
 * publishes the audio share's placeholder ScreenShare video
 * registers how to withdraw it and whether the audio share
 * is currently presenting (placeholder published or owed).
 * A real screen share must withdraw the placeholder BEFORE
 * publishing its own ScreenShare track: LiveKit keeps one
 * publication per source, so publishing real video beside
 * the placeholder would return/unmute the black track
 * instead of starting the real share. Withdrawal never
 * stops the audio share itself; the bridge republishes the
 * placeholder once the real share ends. Kept here so share
 * flows can reach the bridge without importing it.
 */
export interface AudioSharePlaceholderOwner {
	/** Unpublish + stop the placeholder video (audio share
	 * keeps sounding). Resolves when it is gone. */
	withdraw(): Promise<void>;
	/** Audio share is presenting: placeholder published, or
	 * owed once no real video share occupies the source. */
	isPresenting(): boolean;
}

let audioSharePlaceholderOwner: AudioSharePlaceholderOwner | null = null;

/** Register the running bridge as placeholder owner.
 * Returns an unregister that only clears its own entry, so
 * a superseded bridge stopping late cannot unregister its
 * replacement. */
export function registerAudioSharePlaceholderOwner(owner: AudioSharePlaceholderOwner): () => void {
	audioSharePlaceholderOwner = owner;
	return () => {
		if (audioSharePlaceholderOwner === owner) audioSharePlaceholderOwner = null;
	};
}

/** Withdraw the placeholder before a real share publishes.
 * No owner (no audio share presenting) resolves at once. */
export async function withdrawAudioSharePlaceholderVideo(): Promise<void> {
	await audioSharePlaceholderOwner?.withdraw();
}

export function isAudioSharePlaceholderPresenting(): boolean {
	return audioSharePlaceholderOwner?.isPresenting() === true;
}
