// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {planStudioTrackPublish} from './StudioPcmBridge';

describe('planStudioTrackPublish (one Master OUT track)', () => {
	it('publishes Master as the single studio send', () => {
		const plan = planStudioTrackPublish({});
		expect(plan.publishMaster).toBe(true);
		expect(plan.masterName).toBe('Master');
		expect(plan.voiceSend).toBe('master');
		expect(plan.publishShareDirect).toBe(false);
	});

	it('legacy separate/cap/fallback settings cannot split or suppress Master', () => {
		const plan = planStudioTrackPublish({
			publishSeparateTracks: true,
			maxTracks: 1,
			trackFallback: 'none',
		});
		expect(plan.publishMaster).toBe(true);
	});

	it('nothing routed to Master publishes no Master track (bypass-required, no silent standard send)', () => {
		const plan = planStudioTrackPublish({masterRouted: false});
		expect(plan.publishMaster).toBe(false);
		// Audio-share-only still publishes its share track.
		const shareOnly = planStudioTrackPublish({
			masterRouted: false,
			audioShare: {enabled: true, destination: 'both', trackName: 'Share', outputName: 'Speakers'},
		});
		expect(shareOnly.publishMaster).toBe(false);
		expect(shareOnly.publishShareDirect).toBe(true);
		expect(shareOnly.shareDirectName).toBe('音声共有: Speakers');
	});

	it('audio share is the designated output as screen share without video', () => {
		const plan = planStudioTrackPublish({
			audioShare: {enabled: true, destination: 'discord', trackName: 'Share', outputName: 'Speakers'},
		});
		expect(plan.publishMaster).toBe(true);
		expect(plan.publishShareDirect).toBe(true);
		expect(plan.shareDirectName).toBe('音声共有: Speakers');
		// Enabled without a designated output publishes nothing.
		expect(
			planStudioTrackPublish({audioShare: {enabled: true, destination: 'both', trackName: 'Share'}})
				.publishShareDirect,
		).toBe(false);
	});
});
