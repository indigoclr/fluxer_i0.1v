// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {
	isAudioSharePlaceholderPresenting,
	isStudioBridgeTrack,
	muteSyncTargetForPublication,
	registerAudioSharePlaceholderOwner,
	registerAudioShareSelfStreamSync,
	registerStudioBridgeTrack,
	syncAudioShareSelfStream,
	withdrawAudioSharePlaceholderVideo,
} from './StudioBridgeTracks';

describe('muteSyncTargetForPublication (studio tracks excluded)', () => {
	it('never mutes the Master OUT track on call mute', () => {
		// Master rides the Microphone source; muting it stopped
		// every strip routed to Master OUT, not just the voice.
		// Mute/PTT are post-master engine gates instead.
		expect(
			muteSyncTargetForPublication({
				studioOwned: true,
				isMicrophone: true,
				isScreenShareAudio: false,
				micMuted: true,
				muteStreamAudio: true,
			}),
		).toBeNull();
		expect(
			muteSyncTargetForPublication({
				studioOwned: true,
				isMicrophone: true,
				isScreenShareAudio: false,
				micMuted: false,
				muteStreamAudio: false,
			}),
		).toBeNull();
	});

	it('never mutes the direct audio-share track on mute-stream-audio', () => {
		expect(
			muteSyncTargetForPublication({
				studioOwned: true,
				isMicrophone: false,
				isScreenShareAudio: true,
				micMuted: true,
				muteStreamAudio: true,
			}),
		).toBeNull();
	});

	it('Gate 0 standard mic follows mic mute, real share audio follows mute-stream-audio', () => {
		expect(
			muteSyncTargetForPublication({
				studioOwned: false,
				isMicrophone: true,
				isScreenShareAudio: false,
				micMuted: true,
				muteStreamAudio: false,
			}),
		).toBe(true);
		expect(
			muteSyncTargetForPublication({
				studioOwned: false,
				isMicrophone: true,
				isScreenShareAudio: false,
				micMuted: false,
				muteStreamAudio: true,
			}),
		).toBe(false);
		expect(
			muteSyncTargetForPublication({
				studioOwned: false,
				isMicrophone: false,
				isScreenShareAudio: true,
				micMuted: false,
				muteStreamAudio: true,
			}),
		).toBe(true);
		expect(
			muteSyncTargetForPublication({
				studioOwned: false,
				isMicrophone: false,
				isScreenShareAudio: false,
				micMuted: true,
				muteStreamAudio: true,
			}),
		).toBeNull();
	});
});

describe('studio bridge track registry', () => {
	it('only registered tracks are studio-owned', () => {
		const master = {} as MediaStreamTrack;
		const standardMic = {} as MediaStreamTrack;
		registerStudioBridgeTrack(master);
		expect(isStudioBridgeTrack(master)).toBe(true);
		expect(isStudioBridgeTrack(standardMic)).toBe(false);
		expect(isStudioBridgeTrack(null)).toBe(false);
		expect(isStudioBridgeTrack(undefined)).toBe(false);
	});
});

describe('audio-share placeholder owner registry', () => {
	it('withdraw reaches the registered owner; stale unregister cannot clear its replacement', async () => {
		let withdrawn = 0;
		const unregisterFirst = registerAudioSharePlaceholderOwner({
			withdraw: async () => {
				withdrawn += 1;
			},
			isPresenting: () => true,
		});
		expect(isAudioSharePlaceholderPresenting()).toBe(true);
		await withdrawAudioSharePlaceholderVideo();
		expect(withdrawn).toBe(1);

		let replacementWithdrawn = 0;
		const unregisterReplacement = registerAudioSharePlaceholderOwner({
			withdraw: async () => {
				replacementWithdrawn += 1;
			},
			isPresenting: () => false,
		});
		unregisterFirst();
		expect(isAudioSharePlaceholderPresenting()).toBe(false);
		await withdrawAudioSharePlaceholderVideo();
		expect(replacementWithdrawn).toBe(1);
		expect(withdrawn).toBe(1);

		unregisterReplacement();
		await withdrawAudioSharePlaceholderVideo();
		expect(replacementWithdrawn).toBe(1);
	});
});

describe('audio-share gateway self_stream sync seam', () => {
	it('reports sent only when the engine handler sent it (retryable, never claimed)', () => {
		registerAudioShareSelfStreamSync(null);
		expect(syncAudioShareSelfStream(true)).toBe(false);
		const sent: Array<boolean> = [];
		let connectionReady = false;
		registerAudioShareSelfStreamSync((enabled) => {
			if (!connectionReady) return false;
			sent.push(enabled);
			return true;
		});
		// Publish before the connection context is ready: not
		// sent, bridge reconcile must retry (the old
		// LocalTrackPublished path dropped it forever).
		expect(syncAudioShareSelfStream(true)).toBe(false);
		connectionReady = true;
		expect(syncAudioShareSelfStream(true)).toBe(true);
		expect(syncAudioShareSelfStream(false)).toBe(true);
		expect(sent).toEqual([true, false]);
		registerAudioShareSelfStreamSync(() => {
			throw new Error('gateway gone');
		});
		expect(syncAudioShareSelfStream(true)).toBe(false);
		registerAudioShareSelfStreamSync(null);
	});
});
