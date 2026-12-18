// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import type {EngineClock} from './EngineClock';
import {SCHEDULER_LIMITS, SessionScheduler} from './SessionScheduler';

function fakeClock(): {clock: EngineClock; advance: (ms: number) => void} {
	let now = 0;
	let nextTimer = 1;
	const timers = new Map<number, {at: number; callback: () => void}>();
	return {
		clock: {
			now: () => now,
			setTimeout: (callback, delayMs) => {
				const id = nextTimer++;
				timers.set(id, {at: now + delayMs, callback});
				return id;
			},
			clearTimeout: (timer) => {
				timers.delete(timer as number);
			},
			random: () => 0,
		},
		advance: (ms) => {
			now += ms;
			for (const [id, timer] of [...timers]) {
				if (timer.at <= now && timers.delete(id)) timer.callback();
			}
		},
	};
}

describe('SessionScheduler origin stagger tracking', () => {
	it('prunes expired stagger entries instead of retaining every origin ever granted', () => {
		const {clock, advance} = fakeClock();
		const scheduler = new SessionScheduler(clock);
		const granted: Array<string> = [];
		for (let i = 0; i < 20; i++) {
			scheduler.requestSlot({
				accountKey: `account-${i}`,
				origin: `https://instance-${i}.example`,
				priority: 0,
				onSlotGranted: () => granted.push(`account-${i}`),
			});
			scheduler.releaseSlot(`account-${i}`);
			advance(SCHEDULER_LIMITS.originStaggerMs + 1);
		}
		expect(granted).toHaveLength(20);
		// Only the most recent grant is still inside its window
		// at the last pump; the other 19 expired and were pruned.
		expect(scheduler.trackedOriginCount).toBeLessThanOrEqual(1);
		advance(SCHEDULER_LIMITS.originStaggerMs + 1);
		scheduler.requestSlot({
			accountKey: 'account-final',
			origin: 'https://final.example',
			priority: 0,
			onSlotGranted: () => granted.push('account-final'),
		});
		expect(granted).toContain('account-final');
		expect(scheduler.trackedOriginCount).toBe(1);
	});

	it('dispose drops stagger state so a reused scheduler does not delay on stale origins', () => {
		const {clock} = fakeClock();
		const scheduler = new SessionScheduler(clock);
		const granted: Array<string> = [];
		const client = {
			accountKey: 'account-1',
			origin: 'https://instance.example',
			priority: 0,
			onSlotGranted: () => granted.push('account-1'),
		};
		scheduler.requestSlot(client);
		scheduler.releaseSlot('account-1');
		expect(scheduler.trackedOriginCount).toBe(1);
		scheduler.dispose();
		expect(scheduler.trackedOriginCount).toBe(0);
		// Same origin, still inside the old stagger window:
		// granted immediately, not held by pre-dispose state.
		scheduler.requestSlot(client);
		expect(granted).toHaveLength(2);
	});
});

describe('SessionScheduler grant exception', () => {
	it('a throwing grant callback does not leave grantable clients unpumped', () => {
		const {clock} = fakeClock();
		const scheduler = new SessionScheduler(clock);
		scheduler.setOnline(false);
		const granted: Array<string> = [];
		scheduler.requestSlot({
			accountKey: 'bad',
			origin: 'https://bad.example',
			priority: 2,
			onSlotGranted: () => {
				throw new Error('connect blew up');
			},
		});
		scheduler.requestSlot({
			accountKey: 'good',
			origin: 'https://good.example',
			priority: 1,
			onSlotGranted: () => granted.push('good'),
		});
		expect(() => scheduler.setOnline(true)).toThrow('connect blew up');
		expect(granted).toEqual(['good']);
	});
});
