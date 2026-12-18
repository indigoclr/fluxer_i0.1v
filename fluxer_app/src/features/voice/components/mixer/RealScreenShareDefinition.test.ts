// SPDX-License-Identifier: AGPL-3.0-or-later

import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {describe, expect, it} from 'vitest';
import {registerStudioBridgeTrack} from '@app/features/voice/studio/StudioBridgeTracks';
import {
	classifyScreenShareVideoPublications,
	hasRealScreenShareVideoPublication,
	selectAudioSharePresentation,
	type AudioSharePublicationLike,
} from './AudioShareOutput';

const bridgeTrack = {} as MediaStreamTrack;
registerStudioBridgeTrack(bridgeTrack);

const video = (over: Partial<AudioSharePublicationLike> = {}): AudioSharePublicationLike => ({
	source: 'screen_share',
	trackName: 'screen',
	isMuted: false,
	dimensions: {width: 1920, height: 1080},
	...over,
});
const shareAudio = (over: Partial<AudioSharePublicationLike> = {}): AudioSharePublicationLike => ({
	source: 'screen_share_audio',
	trackName: '音声共有: DAW',
	isMuted: false,
	...over,
});
const peerAny = {muted: 'any', locality: 'peer'} as const;
const peerLive = {muted: 'live-only', locality: 'peer'} as const;
const localAny = {muted: 'any', locality: 'local'} as const;
const localLive = {muted: 'live-only', locality: 'local'} as const;

describe('single real screen-share definition: truth table', () => {
	it('real share, audio only, camera and empty', () => {
		expect(hasRealScreenShareVideoPublication([video()], peerAny)).toBe(true);
		expect(hasRealScreenShareVideoPublication([video({source: 'screenshare'})], peerAny)).toBe(true);
		expect(hasRealScreenShareVideoPublication([shareAudio()], peerAny)).toBe(false);
		expect(hasRealScreenShareVideoPublication([video({source: 'camera'})], peerAny)).toBe(false);
		expect(hasRealScreenShareVideoPublication([], peerAny)).toBe(false);
	});

	it('muted is the named difference: exists (any) vs presenting (live-only)', () => {
		expect(hasRealScreenShareVideoPublication([video({isMuted: true})], peerAny)).toBe(true);
		expect(hasRealScreenShareVideoPublication([video({isMuted: true})], peerLive)).toBe(false);
		expect(hasRealScreenShareVideoPublication([video({isMuted: true})], localAny)).toBe(true);
	});

	it('peer placeholder by marker name, by 320x182, and by legacy marker-audio pairing', () => {
		expect(hasRealScreenShareVideoPublication([video({trackName: '音声共有: DAW'})], peerAny)).toBe(false);
		expect(
			hasRealScreenShareVideoPublication([video({dimensions: {width: 320, height: 182}})], peerAny),
		).toBe(false);
		// Legacy 320x180 with rewritten name: placeholder only beside marker audio.
		const legacy = video({dimensions: {width: 320, height: 180}});
		expect(hasRealScreenShareVideoPublication([legacy], peerAny)).toBe(true);
		expect(hasRealScreenShareVideoPublication([legacy, shareAudio()], peerAny)).toBe(false);
		expect(hasRealScreenShareVideoPublication([legacy, shareAudio({isMuted: true})], peerAny)).toBe(false);
		expect(
			hasRealScreenShareVideoPublication([legacy, shareAudio({trackName: 'system'})], peerAny),
		).toBe(true);
	});

	it('local ownership decides: bridge track is placeholder whatever its name, own track is real whatever its size/name', () => {
		const placeholder = video({track: {mediaStreamTrack: bridgeTrack}});
		expect(hasRealScreenShareVideoPublication([placeholder], localAny)).toBe(false);
		expect(hasRealScreenShareVideoPublication([placeholder], peerAny)).toBe(false);
		const ownTrack = {mediaStreamTrack: {} as MediaStreamTrack};
		// Real 320x182 region share / marker-titled window stays real and stoppable locally.
		expect(
			hasRealScreenShareVideoPublication(
				[video({track: ownTrack, dimensions: {width: 320, height: 182}})],
				localAny,
			),
		).toBe(true);
		expect(
			hasRealScreenShareVideoPublication([video({track: ownTrack, trackName: '音声共有: DAW'})], localAny),
		).toBe(true);
		// No track left (unpublish event): peer evidence is the fallback.
		expect(hasRealScreenShareVideoPublication([video({trackName: '音声共有: DAW'})], localAny)).toBe(false);
		// Legacy pairing never vetoes a local share.
		expect(
			hasRealScreenShareVideoPublication(
				[video({track: ownTrack, dimensions: {width: 320, height: 180}}), shareAudio()],
				localAny,
			),
		).toBe(true);
	});

	it('remote real beside audio share: real wins, no audio card; muted real does not present', () => {
		const both = [video(), shareAudio()];
		expect(hasRealScreenShareVideoPublication(both, peerLive)).toBe(true);
		expect(selectAudioSharePresentation(both, {locality: 'peer'})).toBeNull();
		const mutedReal = [video({isMuted: true}), shareAudio()];
		expect(hasRealScreenShareVideoPublication(mutedReal, peerAny)).toBe(true);
		expect(selectAudioSharePresentation(mutedReal, {locality: 'peer'})?.audioLive).toBe(true);
	});

	it('audio-share presentation and the real definition never both claim the same video', () => {
		const cases: Array<Array<AudioSharePublicationLike>> = [
			[video({trackName: '音声共有: DAW'}), shareAudio()],
			[video({dimensions: {width: 320, height: 182}}), shareAudio({isMuted: true})],
			[video({dimensions: {width: 320, height: 180}}), shareAudio()],
			[video(), shareAudio()],
			[shareAudio()],
		];
		for (const publications of cases) {
			const presentation = selectAudioSharePresentation(publications, {locality: 'peer'});
			if (presentation?.video != null) {
				expect(classifyScreenShareVideoPublications(publications, {locality: 'peer'}).real).not.toContain(
					presentation.video,
				);
			}
			expect(
				presentation != null && hasRealScreenShareVideoPublication(publications, peerLive),
			).toBe(false);
		}
	});
	it('PiP presenting variant: muted or placeholder is never a picture, local or peer', () => {
		const ownTrack = {mediaStreamTrack: {} as MediaStreamTrack};
		expect(hasRealScreenShareVideoPublication([video({track: ownTrack})], localLive)).toBe(true);
		expect(hasRealScreenShareVideoPublication([video({track: ownTrack, isMuted: true})], localLive)).toBe(false);
		expect(
			hasRealScreenShareVideoPublication([video({track: {mediaStreamTrack: bridgeTrack}})], localLive),
		).toBe(false);
		expect(hasRealScreenShareVideoPublication([video({isMuted: true}), shareAudio()], peerLive)).toBe(false);
		// Real live beside the placeholder: PiP renders the real sid only.
		const both = [
			video({trackName: '音声共有: DAW', trackSid: 'placeholder-sid'}),
			video({trackSid: 'real-sid'}),
			shareAudio(),
		];
		expect(hasRealScreenShareVideoPublication(both, peerLive)).toBe(true);
		expect(classifyScreenShareVideoPublications(both, {locality: 'peer'}).real.map((pub) => pub.trackSid)).toEqual([
			'real-sid',
		]);
	});
});

describe('every real-share consumer reads the single definition', () => {
	const voiceRoot = join(__dirname, '..', '..');
	const read = (relative: string) => readFileSync(join(voiceRoot, relative), 'utf8');
	// Consumer -> the unified entry point it must use.
	const consumers: Record<string, string> = {
		'engine/VoiceTrackPublicationUtils.ts': 'realScreenShareVideoPublications(',
		'engine/v2/VoiceEngineV2AppParticipantAdapter.ts': 'hasRealScreenShareVideoPublication(',
		'studio/StudioPcmBridge.ts': 'hasRealScreenShareVideoPublication(',
		'components/VoiceControlBar.tsx': 'hasRealScreenShareVideoPublication(',
		'engine/VoiceRoomEventBinder.ts': 'hasRealScreenShareVideoPublication(',
		'state/ScreenSharePiPController.ts': 'hasRealScreenShareVideoPublication(',
		'components/pip_overlay/useFindTrackRef.ts': 'realScreenShareVideoPublications(',
		'engine/MediaEngineFacade.ts': 'hasRealScreenShareVideo(',
		'utils/ScreenShareStartFlow.ts': 'hasRealScreenShareVideo(',
		'engine/v2/VoiceEngineV2AppScreenShareExecutionAdapter.tsx': 'getPrimaryLocalScreenShareVideoPublication(',
		'engine/v2/VoiceEngineV2AppScreenShareTrackPlumbing.ts': 'getPrimaryLocalScreenShareVideoPublication(',
		'engine/v2/VoiceEngineV2AppScreenShareLiveKitFlows.ts': 'getPrimaryLocalScreenShareVideoPublication(',
		'engine/voice_screen_share_manager/shared.ts': 'getPrimaryLocalScreenShareVideoPublication(',
		'state/ScreenSharePreviewUploader.ts': 'getPrimaryLocalScreenShareVideoPublication(',
	};
	it('uses the unified entry point and re-derives nothing', () => {
		for (const [file, entryPoint] of Object.entries(consumers)) {
			const source = read(file);
			expect(source, file).toContain(entryPoint);
			// No private definition: no source-spelling test, no
			// raw LiveKit flag, no raw local ScreenShare retrieval
			// (which returns the black placeholder).
			expect(source, file).not.toContain('isScreenShareVideoSource(');
			expect(source, file).not.toContain('getTrackPublication(Track.Source.ScreenShare)');
			expect(source, file).not.toMatch(/participant\.isScreenShareEnabled(?!\s*\?\?)/u);
		}
	});
	it('muted policy is named at every direct call site', () => {
		for (const file of Object.keys(consumers)) {
			const source = read(file);
			const calls = [...source.matchAll(/hasRealScreenShareVideoPublication\(/gu)].length;
			const named = [...source.matchAll(/muted: '(?:any|live-only)'/gu)].length;
			expect(named, file).toBeGreaterThanOrEqual(calls);
		}
	});
});

describe('PiP reads the single definition on every path (06 audit)', () => {
	const voiceRoot = join(__dirname, '..', '..');
	const read = (relative: string) => readFileSync(join(voiceRoot, relative), 'utf8');
	const section = (source: string, start: string, end: string) => {
		const from = source.indexOf(start);
		expect(from, start).toBeGreaterThanOrEqual(0);
		const to = source.indexOf(end, from);
		expect(to, end).toBeGreaterThan(from);
		return source.slice(from, to);
	};
	const controller = read('state/ScreenSharePiPController.ts');

	it('no PiP decision reads existence, self_stream, or the muted-any wrapper', () => {
		expect(controller).not.toContain('isScreenShareEnabled');
		expect(controller).not.toContain('hasRealScreenShareVideo(');
		expect(controller).toContain("muted: 'live-only'");
		expect(controller).not.toContain("muted: 'any'");
		const local = section(controller, 'function pickLocalSelfShare', 'function pickRemoteScreenShare(');
		expect(local).toContain('isPresentingRealScreenShare(localParticipant)');
		expect(local).not.toContain('getSelfStream()');
	});

	it('snapshot path is presenting-only and never overrides a room in scope', () => {
		const snapshots = section(controller, 'function pickRemoteScreenShareFromSnapshots', 'function pickLocalSelfShare');
		expect(snapshots).toContain('snapshot.isScreenSharePresenting !== true');
		const remote = section(controller, 'function pickRemoteScreenShare(', 'function isOpenPiPStillPresenting');
		expect(remote).toContain('? pickLiveKitScreenShare(room, channelId, guildId)');
		expect(remote).not.toContain('??');
		// The flag itself is the classifier, live-only, at its one home.
		const adapter = read('engine/v2/VoiceEngineV2AppParticipantAdapter.ts');
		const presenting = section(adapter, 'function isRealScreenSharePresenting', 'function v2TrackSource');
		expect(presenting).toContain('hasRealScreenShareVideoPublication(');
		expect(presenting).toContain("muted: 'live-only'");
		expect(adapter).toContain('isScreenSharePresenting: isRealScreenSharePresenting(participant)');
	});

	it('an open PiP is re-judged, not kept on watched state alone', () => {
		const open = section(controller, 'function pickWatchedScreenShareFromOpenPiP', 'function detectScreenSharePiPContent');
		expect(open).toContain('isOpenPiPStillPresenting(content.participantIdentity)');
		const still = section(controller, 'function isOpenPiPStillPresenting', 'function pickWatchedScreenShareFromOpenPiP');
		expect(still).toContain('isPresentingRealScreenShare(participant)');
		expect(still).toContain('isScreenSharePresenting === true');
	});

	it('render selection intersects migration/stream plumbing with the real set', () => {
		const hook = read('components/pip_overlay/useFindTrackRef.ts');
		expect(hook).toContain("muted: 'live-only'");
		expect(hook).not.toContain('getTrackPublication(');
		expect(hook).not.toContain('isScreenShareEnabled');
		// First-enumerated fallback is only ever within the real set
		// (camera keeps its own matching list).
		expect(hook).toContain('realTrackRefs[0]');
		expect(hook).toContain('realTrackSids.has(migrated.trackSid)');
	});
});
