// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {planStudioTrackPublish} from './StudioPcmBridge';

describe('planStudioTrackPublish', () => {
	it('Gate 0 never publishes Master, so the standard mic cannot double-send', () => {
		const plan = planStudioTrackPublish({}, 0);
		expect(plan.publishMaster).toBe(false);
		expect(plan.voiceSend).toBe('standard');
		expect(plan.publishShareDirect).toBe(false);
	});

	it('Gate 0 still publishes only the designated direct audio-share track', () => {
		const plan = planStudioTrackPublish(
			{audioShare: {enabled: true, destination: 'both', trackName: 'Share', outputName: 'Speakers'}},
			0,
		);
		expect(plan.publishMaster).toBe(false);
		expect(plan.voiceSend).toBe('standard');
		expect(plan.publishShareDirect).toBe(true);
		expect(plan.shareDirectName).toBe('音声共有: Speakers');
		expect(
			planStudioTrackPublish(
				{audioShare: {enabled: true, destination: 'both', trackName: 'Share'}},
				0,
			).publishShareDirect,
		).toBe(false);
	});

	it('production Gate 1 publishes Master as the single studio send', () => {
		const plan = planStudioTrackPublish({});
		expect(plan.publishMaster).toBe(true);
		expect(plan.masterName).toBe('Master');
		expect(plan.voiceSend).toBe('master');
		expect(plan.publishShareDirect).toBe(false);
	});

	it('legacy separate/cap/fallback settings cannot split or suppress Master from Gate 1', () => {
		const plan = planStudioTrackPublish(
			{
				publishSeparateTracks: true,
				maxTracks: 1,
				trackFallback: 'none',
			},
			1,
		);
		expect(plan.publishMaster).toBe(true);
	});

	it('nothing routed to Master publishes no Master track from Gate 1', () => {
		const plan = planStudioTrackPublish({masterRouted: false}, 1);
		expect(plan.publishMaster).toBe(false);
		const shareOnly = planStudioTrackPublish(
			{
				masterRouted: false,
				audioShare: {enabled: true, destination: 'both', trackName: 'Share', outputName: 'Speakers'},
			},
			1,
		);
		expect(shareOnly.publishMaster).toBe(false);
		expect(shareOnly.publishShareDirect).toBe(true);
	});

	it('screen-share direct audio live suppresses the silent audio-share track', () => {
		const plan = planStudioTrackPublish(
			{
				audioShare: {enabled: true, destination: 'both', trackName: 'Share', outputName: 'Speakers'},
				screenShareAudioDirect: true,
			},
			1,
		);
		expect(plan.publishShareDirect).toBe(false);
		expect(plan.publishMaster).toBe(true);
	});
});
