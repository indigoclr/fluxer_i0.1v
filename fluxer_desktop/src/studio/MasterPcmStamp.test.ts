// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {MasterGateEpochTracker} from './MasterPcmStamp';

describe('MasterGateEpochTracker', () => {
	const open = {voiceSendMuted: false, pushToTalkGated: false, masterSendBlocked: false};

	it('epoch bumps on every effective tuple change, never on repeats', () => {
		const tracker = new MasterGateEpochTracker();
		expect(tracker.note(open)).toEqual({gateEpoch: 1, gateOpen: true});
		expect(tracker.note(open)).toEqual({gateEpoch: 1, gateOpen: true});
		// Mute, then PTT also closed, then unmute (still
		// PTT-gated), then open: each tuple is its own epoch,
		// so the renderer flushes at every transition.
		expect(tracker.note({...open, voiceSendMuted: true})).toEqual({gateEpoch: 2, gateOpen: false});
		expect(tracker.note({...open, voiceSendMuted: true, pushToTalkGated: true})).toEqual({
			gateEpoch: 3,
			gateOpen: false,
		});
		expect(tracker.note({...open, pushToTalkGated: true})).toEqual({gateEpoch: 4, gateOpen: false});
		expect(tracker.note(open)).toEqual({gateEpoch: 5, gateOpen: true});
	});

	it('block (fixed-input failure / gate-ack latch OR) closes the gate', () => {
		const tracker = new MasterGateEpochTracker();
		tracker.note(open);
		expect(tracker.note({...open, masterSendBlocked: true})).toEqual({
			gateEpoch: 2,
			gateOpen: false,
		});
		expect(tracker.note(open)).toEqual({gateEpoch: 3, gateOpen: true});
	});
});
