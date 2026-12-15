// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {isStudioBridgeTrack, muteSyncTargetForPublication, registerStudioBridgeTrack} from './StudioBridgeTracks';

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
