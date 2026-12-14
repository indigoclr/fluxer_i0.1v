// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {planStudioTrackPublish} from './StudioPcmBridge';

describe('planStudioTrackPublish voiceSend (single voice send)', () => {
	it('separate tracks: studio voice is its own Microphone send', () => {
		const plan = planStudioTrackPublish({});
		expect(plan.publishVoice).toBe(true);
		expect(plan.voiceSend).toBe('separate');
	});

	it('separate tracks off: voice folds into the Mix (single-bus)', () => {
		const plan = planStudioTrackPublish({publishSeparateTracks: false});
		expect(plan.publishVoice).toBe(false);
		expect(plan.publishMix).toBe(true);
		expect(plan.voiceSend).toBe('single-bus');
	});

	it('track cap 1: single-bus, Mix wins the one slot', () => {
		const plan = planStudioTrackPublish({maxTracks: 1});
		expect(plan.publishVoice).toBe(false);
		expect(plan.voiceSend).toBe('single-bus');
	});

	it('voice assignment disabled: no studio voice, standard mic fallback', () => {
		const plan = planStudioTrackPublish({
			trackAssignments: [{bus: 0, name: 'Voice', channels: 1, enabled: false}],
		});
		expect(plan.publishVoice).toBe(false);
		expect(plan.voiceSend).toBe('none');
	});

	it('Discord-only audio share still publishes separate voice', () => {
		const plan = planStudioTrackPublish({
			audioShare: {enabled: true, destination: 'discord', trackName: 'Share'},
		});
		expect(plan.publishMix).toBe(false);
		expect(plan.publishVoice).toBe(true);
		expect(plan.voiceSend).toBe('separate');
	});
});
