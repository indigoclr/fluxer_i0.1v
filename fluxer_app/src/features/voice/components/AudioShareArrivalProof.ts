// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Peer-side arrival proof for the audio-only share card.
 *
 * The share reaches a peer in three hops, and a missing card
 * can break at any of them: the live ScreenShareAudio
 * publication is observed (published), the placeholder tile
 * renders (tileRendered), and watching subscribes the audio
 * track (subscribed). Each hop is counted once per share
 * episode (participant identity + trackSid) so re-renders and
 * memo recomputes never inflate the proof, and an ended share
 * clears its episode so a later share counts again. A hop
 * that stays at zero while an earlier hop advanced names the
 * broken stage on a real device instead of guessing.
 */
export interface AudioShareArrivalCounters {
	published: number;
	subscribed: number;
	tileRendered: number;
}

const counters: AudioShareArrivalCounters = {published: 0, subscribed: 0, tileRendered: 0};
const countedEpisodes: Record<keyof AudioShareArrivalCounters, Set<string>> = {
	published: new Set(),
	subscribed: new Set(),
	tileRendered: new Set(),
};

function episodeKey(identity: string, trackSid: string | null | undefined): string {
	return `${identity}:${trackSid ?? ''}`;
}

function note(hop: keyof AudioShareArrivalCounters, identity: string, trackSid?: string | null): boolean {
	if (!identity) return false;
	const key = episodeKey(identity, trackSid);
	if (countedEpisodes[hop].has(key)) return false;
	countedEpisodes[hop].add(key);
	counters[hop] += 1;
	return true;
}

/** Peer observed a live audio-share publication. Returns true
 * only for the first observation of this share episode. */
export function noteAudioSharePublished(identity: string, trackSid?: string | null): boolean {
	return note('published', identity, trackSid);
}

/** Peer subscribed the audio-share track (watching, track live). */
export function noteAudioShareSubscribed(identity: string, trackSid?: string | null): boolean {
	return note('subscribed', identity, trackSid);
}

/** Peer rendered the placeholder screen-share tile. */
export function noteAudioShareTileRendered(identity: string, trackSid?: string | null): boolean {
	return note('tileRendered', identity, trackSid);
}

/** Share ended for this participant: clear its episodes so a
 * later share is a new arrival, not a suppressed duplicate. */
export function noteAudioShareEnded(identity: string): void {
	if (!identity) return;
	const prefix = `${identity}:`;
	for (const hop of Object.keys(countedEpisodes) as Array<keyof AudioShareArrivalCounters>) {
		for (const key of countedEpisodes[hop]) {
			if (key.startsWith(prefix)) countedEpisodes[hop].delete(key);
		}
	}
}

export function getAudioShareArrivalCounters(): AudioShareArrivalCounters {
	return {...counters};
}

export function resetAudioShareArrivalProofForTest(): void {
	counters.published = 0;
	counters.subscribed = 0;
	counters.tileRendered = 0;
	for (const hop of Object.keys(countedEpisodes) as Array<keyof AudioShareArrivalCounters>) {
		countedEpisodes[hop].clear();
	}
}
