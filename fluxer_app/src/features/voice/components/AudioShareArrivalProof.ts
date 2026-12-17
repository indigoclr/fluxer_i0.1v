// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Peer-side arrival proof for the audio-share card.
 *
 * The share reaches a peer in four hops, and a missing card
 * can break at any of them: the live ScreenShareAudio
 * publication is observed (audioPublished), the black
 * placeholder ScreenShare video publication is observed
 * (videoPublished — the publication peers require before
 * they present/watch a stream at all), the tile renders
 * (tileRendered), and watching subscribes the audio track
 * (subscribed). Each hop is counted once per share episode
 * (participant identity + trackSid) so re-renders and memo
 * recomputes never inflate the proof, and an ended share
 * clears its episode so a later share counts again. A hop
 * that stays at zero while an earlier hop advanced names
 * the broken stage on a real device instead of guessing:
 * audioPublished without videoPublished means the sender
 * never published (or the peer never received) the black
 * placeholder video.
 */
export interface AudioShareArrivalCounters {
	videoPublished: number;
	audioPublished: number;
	subscribed: number;
	tileRendered: number;
	/** OWN publications (sender debug): tile/subscribed are
	 * remote-only by design, so own hops must never inflate
	 * video/audioPublished (9/8 with tile 0 misread as peer failure). */
	ownVideoPublished: number;
	ownAudioPublished: number;
}

const counters: AudioShareArrivalCounters = {
	videoPublished: 0,
	audioPublished: 0,
	subscribed: 0,
	tileRendered: 0,
	ownVideoPublished: 0,
	ownAudioPublished: 0,
};
const countedEpisodes: Record<keyof AudioShareArrivalCounters, Set<string>> = {
	videoPublished: new Set(),
	audioPublished: new Set(),
	subscribed: new Set(),
	tileRendered: new Set(),
	ownVideoPublished: new Set(),
	ownAudioPublished: new Set(),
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

/** Peer observed the live black placeholder ScreenShare
 * video publication. Returns true only for the first
 * observation of this share episode. */
export function noteAudioShareVideoPublished(identity: string, trackSid?: string | null): boolean {
	return note('videoPublished', identity, trackSid);
}

/** Peer observed a live audio-share publication. Returns
 * true only for the first observation of this episode. */
export function noteAudioShareAudioPublished(identity: string, trackSid?: string | null): boolean {
	return note('audioPublished', identity, trackSid);
}

/** Peer subscribed the audio-share track (watching, track live). */
export function noteAudioShareSubscribed(identity: string, trackSid?: string | null): boolean {
	return note('subscribed', identity, trackSid);
}

/** Peer rendered the audio-share screen-share tile. */
export function noteAudioShareTileRendered(identity: string, trackSid?: string | null): boolean {
	return note('tileRendered', identity, trackSid);
}

export function noteAudioShareOwnVideoPublished(identity: string, trackSid?: string | null): boolean {
	return note('ownVideoPublished', identity, trackSid);
}
export function noteAudioShareOwnAudioPublished(identity: string, trackSid?: string | null): boolean {
	return note('ownAudioPublished', identity, trackSid);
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
	counters.videoPublished = 0;
	counters.audioPublished = 0;
	counters.subscribed = 0;
	counters.tileRendered = 0;
	counters.ownVideoPublished = 0;
	counters.ownAudioPublished = 0;
	for (const hop of Object.keys(countedEpisodes) as Array<keyof AudioShareArrivalCounters>) {
		countedEpisodes[hop].clear();
	}
}
