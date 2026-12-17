// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';

import {
	DiscordPcmDeferredQueue,
	handleDeferredDiscordPcmFrame,
	type DiscordPcmFrameDeps,
} from '@electron/studio/DiscordPcmDeferredQueue';

/** Manual microtask: captures scheduled flushes so cap and
 * re-entrancy are exercised deterministically. */
function manualScheduler() {
	const pending: Array<() => void> = [];
	return {
		schedule: (run: () => void) => pending.push(run),
		flushOne: () => pending.shift()?.(),
		pendingCount: () => pending.length,
	};
}

describe('DiscordPcmDeferredQueue behavior', () => {
	it('one throwing frame loses neither the rest nor the order', () => {
		const scheduler = manualScheduler();
		const errors: Array<unknown> = [];
		const queue = new DiscordPcmDeferredQueue({
			schedule: scheduler.schedule,
			onException: (error) => errors.push(error),
		});
		const ran: Array<number> = [];
		queue.defer(() => ran.push(1));
		queue.defer(() => {
			throw new Error('adapter exploded');
		});
		queue.defer(() => ran.push(3));
		queue.defer(() => ran.push(4));
		// Same chunk coalesces into one scheduled flush.
		expect(scheduler.pendingCount()).toBe(1);
		scheduler.flushOne();
		expect(ran).toEqual([1, 3, 4]);
		expect(errors).toHaveLength(1);
		expect(queue.counters()).toEqual({
			deferredFrames: 4,
			flushes: 1,
			droppedCapFrames: 0,
			exceptions: 1,
		});
	});

	it('a throwing exception reporter still cannot lose frames', () => {
		const scheduler = manualScheduler();
		const queue = new DiscordPcmDeferredQueue({
			schedule: scheduler.schedule,
			onException: () => {
				throw new Error('logger exploded');
			},
		});
		const ran: Array<number> = [];
		queue.defer(() => {
			throw new Error('frame');
		});
		queue.defer(() => ran.push(2));
		scheduler.flushOne();
		expect(ran).toEqual([2]);
		expect(queue.counters().exceptions).toBe(1);
	});

	it('cap drops the incoming frame, counted, queued order intact', () => {
		const scheduler = manualScheduler();
		const queue = new DiscordPcmDeferredQueue({capFrames: 3, schedule: scheduler.schedule});
		const ran: Array<number> = [];
		for (const n of [1, 2, 3]) expect(queue.defer(() => ran.push(n))).toBe(true);
		expect(queue.defer(() => ran.push(4))).toBe(false);
		expect(queue.defer(() => ran.push(5))).toBe(false);
		scheduler.flushOne();
		expect(ran).toEqual([1, 2, 3]);
		expect(queue.counters()).toMatchObject({deferredFrames: 3, droppedCapFrames: 2});
		// After the flush the queue accepts again.
		expect(queue.defer(() => ran.push(6))).toBe(true);
		scheduler.flushOne();
		expect(ran).toEqual([1, 2, 3, 6]);
		expect(queue.counters().flushes).toBe(2);
	});

	it('frames queued during a flush schedule the next microtask', () => {
		const scheduler = manualScheduler();
		const queue = new DiscordPcmDeferredQueue({schedule: scheduler.schedule});
		const ran: Array<string> = [];
		queue.defer(() => {
			ran.push('first');
			queue.defer(() => ran.push('reentrant'));
		});
		scheduler.flushOne();
		expect(ran).toEqual(['first']);
		expect(scheduler.pendingCount()).toBe(1);
		scheduler.flushOne();
		expect(ran).toEqual(['first', 'reentrant']);
	});

	it('Fluxer synchronous frames precede Discord deferred, whatever chunk order', async () => {
		// Production scheduler (queueMicrotask): the parser may
		// see the Discord tap before bus 1/2 in a chunk; bus 1/2
		// forward synchronously in StudioIpc, the tap defers.
		const queue = new DiscordPcmDeferredQueue();
		const order: Array<string> = [];
		queue.defer(() => order.push('discord-1'));
		order.push('bus1');
		order.push('bus2');
		queue.defer(() => order.push('discord-2'));
		expect(order).toEqual(['bus1', 'bus2']);
		await Promise.resolve();
		expect(order).toEqual(['bus1', 'bus2', 'discord-1', 'discord-2']);
		expect(queue.counters().flushes).toBe(1);
	});
});

function frameDeps(state: {
	sending: boolean;
	lastShare: boolean;
	accept: boolean;
}) {
	const events: Array<string> = [];
	const deps: DiscordPcmFrameDeps = {
		isSending: () => state.sending,
		flushQueuedShareBacklog: () => events.push('flush-queued-share'),
		flushShareBacklog: () => events.push('flush-share'),
		lastContainedShare: () => state.lastShare,
		setLastContainedShare: (value) => {
			state.lastShare = value;
		},
		push: (_samples, share) => {
			events.push(share ? 'push-share' : 'push-master');
			return state.accept;
		},
		noteDroppedNotSending: () => events.push('dropped-not-sending'),
	};
	return {deps, events};
}

const samples = new Float32Array([0.1, -0.1]);

describe('handleDeferredDiscordPcmFrame (flush-time decisions)', () => {
	it('sending is rechecked at flush, not captured at queue time', () => {
		const state = {sending: true, lastShare: true, accept: true};
		const {deps, events} = frameDeps(state);
		const scheduler = manualScheduler();
		const queue = new DiscordPcmDeferredQueue({schedule: scheduler.schedule});
		queue.defer(() => handleDeferredDiscordPcmFrame(samples, true, deps));
		// Leave/gate-close lands before the microtask.
		state.sending = false;
		scheduler.flushOne();
		expect(events).toEqual(['flush-queued-share', 'dropped-not-sending']);
	});

	it('sending ending mid-flush drops the remaining frames by name', () => {
		const state = {sending: true, lastShare: false, accept: true};
		const {deps, events} = frameDeps(state);
		const scheduler = manualScheduler();
		const queue = new DiscordPcmDeferredQueue({schedule: scheduler.schedule});
		queue.defer(() => {
			handleDeferredDiscordPcmFrame(samples, false, deps);
			state.sending = false;
		});
		queue.defer(() => handleDeferredDiscordPcmFrame(samples, false, deps));
		scheduler.flushOne();
		expect(events).toEqual(['push-master', 'flush-queued-share', 'dropped-not-sending']);
	});

	it('share departure flushes the share backlog before Master-only', () => {
		const state = {sending: true, lastShare: true, accept: true};
		const {deps, events} = frameDeps(state);
		handleDeferredDiscordPcmFrame(samples, false, deps);
		expect(events).toEqual(['flush-share', 'push-master']);
		expect(state.lastShare).toBe(false);
	});

	it('only an accepted frame moves the share flag', () => {
		const state = {sending: true, lastShare: false, accept: false};
		const {deps, events} = frameDeps(state);
		handleDeferredDiscordPcmFrame(samples, true, deps);
		expect(events).toEqual(['push-share']);
		expect(state.lastShare).toBe(false);
		state.accept = true;
		handleDeferredDiscordPcmFrame(samples, true, deps);
		expect(state.lastShare).toBe(true);
	});

	it('a throwing push is isolated by the queue; next frame still sends', () => {
		const state = {sending: true, lastShare: false, accept: true};
		const {deps, events} = frameDeps(state);
		let first = true;
		const throwing: DiscordPcmFrameDeps = {
			...deps,
			push: (frame, share) => {
				if (first) {
					first = false;
					throw new Error('adapter exploded');
				}
				return deps.push(frame, share);
			},
		};
		const scheduler = manualScheduler();
		const queue = new DiscordPcmDeferredQueue({schedule: scheduler.schedule});
		queue.defer(() => handleDeferredDiscordPcmFrame(samples, true, throwing));
		queue.defer(() => handleDeferredDiscordPcmFrame(samples, false, throwing));
		scheduler.flushOne();
		// The exploded share frame queued nothing and never set
		// the flag, so no share-backlog flush is charged.
		expect(events).toEqual(['push-master']);
		expect(state.lastShare).toBe(false);
		expect(queue.counters().exceptions).toBe(1);
	});
});
