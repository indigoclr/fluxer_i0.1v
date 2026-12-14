// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {planStudioTrackPublish} from './StudioPcmBridge';

describe('planStudioTrackPublish (separate tracks fixed ON, Master OUT)', () => {
	it('always publishes Voice and Live as separate tracks', () => {
		const plan = planStudioTrackPublish({});
		expect(plan.publishVoice).toBe(true);
		expect(plan.publishMix).toBe(true);
		expect(plan.voiceSend).toBe('separate');
		expect(plan.voiceName).toBe('Voice');
		expect(plan.mixName).toBe('Live');
		expect(plan.cap).toBe(8);
	});

	it('legacy separate-off / cap / fallback settings cannot fold or suppress tracks', () => {
		const plan = planStudioTrackPublish({
			publishSeparateTracks: false,
			maxTracks: 1,
			trackFallback: 'none',
		});
		expect(plan.publishVoice).toBe(true);
		expect(plan.publishMix).toBe(true);
		expect(plan.voiceSend).toBe('separate');
		expect(plan.cap).toBe(8);
		expect(plan.trackFallback).toBe('mix');
	});

	it('source track assignments cannot rename or suppress Voice/Live', () => {
		const plan = planStudioTrackPublish({
			trackAssignments: [
				{bus: 0, name: 'Mic', channels: 1, enabled: false},
				{bus: 1, name: 'DAW', channels: 2, enabled: false},
			],
		});
		expect(plan.publishVoice).toBe(true);
		expect(plan.publishMix).toBe(true);
		expect(plan.voiceName).toBe('Voice');
		expect(plan.mixName).toBe('Live');
	});

	it('audio share is the designated output as screen share without video', () => {
		const plan = planStudioTrackPublish({
			audioShare: {enabled: true, destination: 'discord', trackName: 'Share', outputName: 'Speakers'},
			trackAssignments: [{bus: 2, name: 'Hijack', channels: 2, enabled: true}],
		});
		// Other audio still publishes via Master OUT (Voice/Live);
		// the designated output gets its own screen-share
		// audio-only track on reserved bus 2.
		expect(plan.publishMix).toBe(true);
		expect(plan.publishVoice).toBe(true);
		expect(plan.publishShareDirect).toBe(true);
		expect(plan.shareDirectName).toBe('音声共有: Speakers');
		expect(plan.extraAssignments).toEqual([]);
		// Enabled without a designated output publishes nothing.
		expect(
			planStudioTrackPublish({audioShare: {enabled: true, destination: 'both', trackName: 'Share'}})
				.publishShareDirect,
		).toBe(false);
	});
});
