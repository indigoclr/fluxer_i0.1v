// SPDX-License-Identifier: AGPL-3.0-or-later
import {beforeEach, describe, expect, it, vi} from 'vitest';

// Partition's dedupe/migration neighbours pull the app boot
// chain; the audio-share logic under test does not need them.
vi.mock('@app/features/voice/components/VoiceParticipantRenderUtils', () => ({
	dedupeTrackRefsByParticipantAndSource: (tracks: Array<unknown>) => tracks,
}));
vi.mock('@livekit/components-react', () => ({
	isTrackReference: (trackRef: Record<string, unknown>) => 'publication' in trackRef,
}));
vi.mock('@app/features/voice/engine/ScreenSharePublicationMigration', () => ({
	default: {selectScreenSharePublication: () => null},
	isScreenShareMigrationCandidatePublication: () => false,
}));
import {
	getAudioShareArrivalCounters,
	noteAudioShareAudioPublished,
	noteAudioShareEnded,
	noteAudioShareOwnAudioPublished,
	noteAudioShareOwnVideoPublished,
	noteAudioShareSubscribed,
	noteAudioShareTileRendered,
	noteAudioShareVideoPublished,
	resetAudioShareArrivalProofForTest,
} from './AudioShareArrivalProof';
import {
	audioShareOnlyPublicationForTrackRef,
	audioShareOnlyScreenShareTracks,
	audioSharePresentationForTrackRef,
	isAudioShareOnlyScreenShareTrackRef,
} from './VoiceCallTrackPartition';
import {
	isAudioShareOnlyPublications,
	isAudioSharePlaceholderVideoPublication,
	selectAudioSharePresentation,
} from './mixer/AudioShareOutput';

type FakePublication = {
	source: string;
	trackName?: string;
	trackSid?: string;
	isMuted?: boolean;
	dimensions?: {width: number; height: number};
};

function fakeParticipant(identity: string, publications: Array<FakePublication>) {
	return {
		identity,
		trackPublications: new Map(publications.map((pub, index) => [pub.trackSid ?? `sid-${index}`, pub])),
	} as never;
}

const liveShareAudio: FakePublication = {
	source: 'screen_share_audio',
	trackName: '音声共有: Speakers',
	trackSid: 'share-audio-1',
	isMuted: false,
};

describe('audio-share-only screen-share presentation', () => {
	it('detects designated-output share audio with no video', () => {
		expect(
			isAudioShareOnlyPublications([
				{source: 'microphone', trackName: 'Master', isMuted: false},
				{source: 'screen_share_audio', trackName: '音声共有: Speakers', isMuted: false},
			]),
		).toBe(true);
	});

	it('presents from source + liveness even when the track name marker did not survive', () => {
		// The card must not hinge on the exact published name:
		// renamed, unmarked, or alias-source audio still presents.
		expect(isAudioShareOnlyPublications([{source: 'screen_share_audio', trackName: 'Speakers', isMuted: false}])).toBe(
			true,
		);
		expect(isAudioShareOnlyPublications([{source: 'screen_share_audio', isMuted: false}])).toBe(true);
		expect(isAudioShareOnlyPublications([{source: 'screenshareAudio', trackName: 'x', isMuted: false}])).toBe(true);
	});

	it('real video share wins; muted audio does not present', () => {
		expect(
			isAudioShareOnlyPublications([
				{source: 'screen_share', trackName: 'screen', isMuted: false},
				{source: 'screen_share_audio', trackName: '音声共有: Speakers', isMuted: false},
			]),
		).toBe(false);
		expect(
			isAudioShareOnlyPublications([{source: 'screen_share_audio', trackName: '音声共有: Speakers', isMuted: true}]),
		).toBe(false);
		expect(isAudioShareOnlyPublications([{source: 'microphone', trackName: 'Master'}])).toBe(false);
	});

	it('black placeholder video + share audio presents as audio share, not real share', () => {
		const placeholderVideo: FakePublication = {
			source: 'screen_share',
			trackName: '音声共有: Speakers',
			trackSid: 'share-video-1',
			isMuted: false,
		};
		expect(isAudioSharePlaceholderVideoPublication(placeholderVideo)).toBe(true);
		expect(isAudioSharePlaceholderVideoPublication({source: 'screen_share', trackName: 'screen'})).toBe(false);
		expect(isAudioShareOnlyPublications([placeholderVideo, liveShareAudio])).toBe(true);
		const presentation = selectAudioSharePresentation([placeholderVideo, liveShareAudio]);
		expect(presentation?.audio?.trackSid).toBe('share-audio-1');
		expect(presentation?.video?.trackSid).toBe('share-video-1');
		// Real video beside the placeholder wins: no duplicate.
		expect(
			selectAudioSharePresentation([
				placeholderVideo,
				{source: 'screen_share', trackName: 'screen', trackSid: 'real-1', isMuted: false},
				liveShareAudio,
			]),
		).toBeNull();
		// Placeholder publishes BEFORE PCM/unmute: alone, or
		// beside still-muted share audio, it already presents
		// the card/black picture (audioLive stays false; the
		// presentation never claims the sound is sending).
		const prePcm = selectAudioSharePresentation([placeholderVideo]);
		expect(prePcm?.video?.trackSid).toBe('share-video-1');
		expect(prePcm?.audio).toBeNull();
		expect(prePcm?.audioLive).toBe(false);
		const mutedBeside = selectAudioSharePresentation([
			placeholderVideo,
			{...liveShareAudio, isMuted: true},
		]);
		expect(mutedBeside?.audio?.trackSid).toBe('share-audio-1');
		expect(mutedBeside?.audioLive).toBe(false);
		expect(presentation?.audioLive).toBe(true);
	});

	it('placeholder judgment does not hinge on the marker name (dimensions / pairing)', () => {
		// Name rewritten away: distinctive placeholder
		// dimensions still identify it, even with no audio yet.
		const renamed: FakePublication = {
			source: 'screen_share',
			trackName: 'screen',
			trackSid: 'share-video-2',
			isMuted: false,
			dimensions: {width: 320, height: 182},
		};
		expect(isAudioSharePlaceholderVideoPublication(renamed)).toBe(true);
		expect(selectAudioSharePresentation([renamed])?.video?.trackSid).toBe('share-video-2');
		// Legacy 320x180 placeholder whose video name was
		// rewritten: pairing with marker-named share audio at
		// placeholder size still presents as audio share.
		const legacy: FakePublication = {
			source: 'screen_share',
			trackName: 'screen',
			trackSid: 'share-video-3',
			isMuted: false,
			dimensions: {width: 320, height: 180},
		};
		expect(isAudioSharePlaceholderVideoPublication(legacy)).toBe(false);
		expect(selectAudioSharePresentation([legacy, liveShareAudio])?.video?.trackSid).toBe(
			'share-video-3',
		);
		// A real share at normal size with markerless audio is
		// still real video and wins.
		expect(
			selectAudioSharePresentation([
				{source: 'screen_share', trackName: 'screen', isMuted: false, dimensions: {width: 1920, height: 1080}},
				{source: 'screen_share_audio', trackName: 'Speakers', isMuted: false},
			]),
		).toBeNull();
	});

	it('muted video with live share audio still presents the card', () => {
		expect(
			isAudioShareOnlyPublications([
				{source: 'screen_share', trackName: 'screen', isMuted: true},
				{source: 'screen_share_audio', trackName: '音声共有: Speakers', isMuted: false},
			]),
		).toBe(true);
	});
});

describe('audioShareOnlyScreenShareTracks placeholder synthesis', () => {
	it('synthesizes one placeholder card for an audio-only participant', () => {
		const participant = fakeParticipant('user_1_conn1', [
			{source: 'microphone', trackName: 'Master', isMuted: false},
			liveShareAudio,
		]);
		const tracks = audioShareOnlyScreenShareTracks([participant], []);
		expect(tracks).toHaveLength(1);
		expect(tracks[0]?.source).toBe('screen_share');
		expect(isAudioShareOnlyScreenShareTrackRef(tracks[0] as never)).toBe(true);
		expect(audioShareOnlyPublicationForTrackRef(tracks[0] as never)?.trackSid).toBe('share-audio-1');
	});

	it('never duplicates when a real video share card already exists', () => {
		const participant = fakeParticipant('user_1_conn1', [liveShareAudio]);
		const existing = [{participant, source: 'screen_share', publication: {source: 'screen_share'}}] as never;
		expect(audioShareOnlyScreenShareTracks([participant], existing)).toHaveLength(0);
	});

	it('black placeholder video track ref is the card; no synthesized duplicate', () => {
		const placeholderVideo: FakePublication = {
			source: 'screen_share',
			trackName: '音声共有: Speakers',
			trackSid: 'share-video-1',
			isMuted: false,
		};
		const participant = fakeParticipant('user_1_conn1', [placeholderVideo, liveShareAudio]);
		const trackRef = {participant, source: 'screen_share', publication: placeholderVideo} as never;
		expect(isAudioShareOnlyScreenShareTrackRef(trackRef)).toBe(true);
		expect(audioSharePresentationForTrackRef(trackRef)?.video?.trackSid).toBe('share-video-1');
		expect(audioShareOnlyPublicationForTrackRef(trackRef)?.trackSid).toBe('share-audio-1');
		// Already in the track list: synthesis adds nothing.
		expect(audioShareOnlyScreenShareTracks([participant], [trackRef])).toHaveLength(0);
		// A real video track ref never reads as audio share.
		const realRef = {
			participant,
			source: 'screen_share',
			publication: {source: 'screen_share', trackName: 'screen', trackSid: 'real-1', isMuted: false},
		} as never;
		expect(isAudioShareOnlyScreenShareTrackRef(realRef)).toBe(false);
	});

	it('placeholder-only participant (pre-PCM) still gets its card', () => {
		const placeholderVideo: FakePublication = {
			source: 'screen_share',
			trackName: '音声共有: Speakers',
			trackSid: 'share-video-1',
			isMuted: false,
		};
		const participant = fakeParticipant('user_1_conn1', [placeholderVideo]);
		const tracks = audioShareOnlyScreenShareTracks([participant], []);
		expect(tracks).toHaveLength(1);
		expect(isAudioShareOnlyScreenShareTrackRef(tracks[0] as never)).toBe(true);
		// The placeholder track ref itself is the card even
		// before any audio publication exists.
		const trackRef = {participant, source: 'screen_share', publication: placeholderVideo} as never;
		expect(isAudioShareOnlyScreenShareTrackRef(trackRef)).toBe(true);
		expect(audioSharePresentationForTrackRef(trackRef)?.audioLive).toBe(false);
	});

	it('no card for muted share audio or live video share', () => {
		const muted = fakeParticipant('user_1_conn1', [{...liveShareAudio, isMuted: true}]);
		expect(audioShareOnlyScreenShareTracks([muted], [])).toHaveLength(0);
		const video = fakeParticipant('user_2_conn2', [
			{source: 'screen_share', trackName: 'screen', isMuted: false},
			liveShareAudio,
		]);
		expect(audioShareOnlyScreenShareTracks([video], [])).toHaveLength(0);
	});
});

describe('audio-share arrival proof counters', () => {
	beforeEach(() => {
		resetAudioShareArrivalProofForTest();
	});

	it('counts video/audio published, tile rendered and subscribed once per episode', () => {
		expect(noteAudioShareVideoPublished('user_1_conn1', 'share-video-1')).toBe(true);
		expect(noteAudioShareVideoPublished('user_1_conn1', 'share-video-1')).toBe(false);
		expect(noteAudioShareAudioPublished('user_1_conn1', 'share-audio-1')).toBe(true);
		expect(noteAudioShareAudioPublished('user_1_conn1', 'share-audio-1')).toBe(false);
		expect(noteAudioShareTileRendered('user_1_conn1', 'share-audio-1')).toBe(true);
		expect(noteAudioShareTileRendered('user_1_conn1', 'share-audio-1')).toBe(false);
		expect(noteAudioShareSubscribed('user_1_conn1', 'share-audio-1')).toBe(true);
		expect(noteAudioShareSubscribed('user_1_conn1', 'share-audio-1')).toBe(false);
		expect(getAudioShareArrivalCounters()).toEqual({
			videoPublished: 1,
			audioPublished: 1,
			subscribed: 1,
			tileRendered: 1,
			ownVideoPublished: 0,
			ownAudioPublished: 0,
		});
	});

	it('audio without video stays distinguishable (sender placeholder hop)', () => {
		noteAudioShareAudioPublished('user_1_conn1', 'share-audio-1');
		expect(getAudioShareArrivalCounters()).toEqual({
			videoPublished: 0,
			audioPublished: 1,
			subscribed: 0,
			tileRendered: 0,
			ownVideoPublished: 0,
			ownAudioPublished: 0,
		});
	});

	it('an ended share clears its episode so the next share counts again', () => {
		noteAudioShareVideoPublished('user_1_conn1', 'share-video-1');
		noteAudioShareAudioPublished('user_1_conn1', 'share-audio-1');
		noteAudioShareEnded('user_1_conn1');
		expect(noteAudioShareVideoPublished('user_1_conn1', 'share-video-1')).toBe(true);
		expect(noteAudioShareAudioPublished('user_1_conn1', 'share-audio-1')).toBe(true);
		expect(getAudioShareArrivalCounters().videoPublished).toBe(2);
		expect(getAudioShareArrivalCounters().audioPublished).toBe(2);
	});

	it('distinct participants count separately', () => {
		noteAudioShareAudioPublished('user_1_conn1', 'a');
		noteAudioShareAudioPublished('user_2_conn2', 'b');
		expect(getAudioShareArrivalCounters().audioPublished).toBe(2);
	});

	it('own publications never inflate peer hops', () => {
		noteAudioShareOwnVideoPublished('me_c1', 'v'); noteAudioShareOwnAudioPublished('me_c1', 'a');
		expect(getAudioShareArrivalCounters()).toMatchObject({videoPublished:0,audioPublished:0,ownVideoPublished:1,ownAudioPublished:1});
	});
});
