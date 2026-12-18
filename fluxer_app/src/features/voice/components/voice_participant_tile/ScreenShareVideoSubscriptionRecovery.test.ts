// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it, vi} from 'vitest';
import {ScreenShareVideoSubscriptionRecoveryCoordinator} from './ScreenShareVideoSubscriptionRecovery';

/**
 * Lease exactly-once for the screen-share subscription recovery
 * coordinator. A session can be closed by its own timer (no
 * longer wanted / first-frame budget exhausted) while the
 * acquiring tile is still mounted; that tile's later release
 * must not decrement or close a NEW session another tile
 * acquired under the same key in the meantime. Likewise each
 * lease keeps its own options: releasing the latest lease must
 * not leave the session running on the released lease's
 * isStillWanted/publication, and a throwing recover must not
 * leave a live session with no timer (positive residue).
 */

interface FakeTimer {
	id: number;
	callback: () => void;
	delayMs: number;
}

function makeCoordinator() {
	const timers = new Map<number, FakeTimer>();
	let nextId = 1;
	const scheduler = {
		setTimeout: (callback: () => void, delayMs: number): number => {
			const id = nextId++;
			timers.set(id, {id, callback, delayMs});
			return id;
		},
		clearTimeout: (timeoutId: number): void => {
			timers.delete(timeoutId);
		},
	};
	const graph = {
		getGraphSnapshot: () => {
			throw new Error('graph must not be consulted without a streamKey');
		},
		nowMs: () => 0,
		transition: () => undefined,
	};
	const coordinator = new ScreenShareVideoSubscriptionRecoveryCoordinator(
		scheduler,
		graph as never,
	);
	const fireNextTimer = (): void => {
		const timer = timers.values().next().value as FakeTimer | undefined;
		if (!timer) throw new Error('no timer scheduled');
		timers.delete(timer.id);
		timer.callback();
	};
	return {coordinator, timers, fireNextTimer};
}

function leaseOptions(overrides: {
	isStillWanted: () => boolean;
	recover: () => void;
}) {
	return {
		key: 'track-1',
		publication: {trackSid: 'track-1', isSubscribed: false},
		streamKey: null,
		participantIdentity: 'user-1',
		isStillWanted: overrides.isStillWanted,
		recover: overrides.recover,
	};
}

describe('ScreenShareVideoSubscriptionRecoveryCoordinator leases', () => {
	it('a stale release after timer-close does not close the next session under the same key', () => {
		const {coordinator, timers, fireNextTimer} = makeCoordinator();
		const recoverA = vi.fn();
		const releaseA = coordinator.acquire(
			leaseOptions({isStillWanted: () => false, recover: recoverA}),
		);
		// Timer closes session A (no longer wanted) while tile A
		// is still mounted and holding its lease.
		fireNextTimer();
		expect(recoverA).not.toHaveBeenCalled();
		expect(timers.size).toBe(0);

		const recoverB = vi.fn();
		const releaseB = coordinator.acquire(
			leaseOptions({isStillWanted: () => true, recover: recoverB}),
		);
		expect(timers.size).toBe(1);

		// Tile A unmounts now: its release belongs to the dead
		// session and must not touch session B.
		releaseA();
		expect(timers.size).toBe(1);
		fireNextTimer();
		expect(recoverB).toHaveBeenCalledTimes(1);
		releaseB();
	});

	it('releasing the latest lease restores the remaining lease options', () => {
		const {coordinator, fireNextTimer} = makeCoordinator();
		const recoverA = vi.fn();
		const releaseA = coordinator.acquire(
			leaseOptions({isStillWanted: () => true, recover: recoverA}),
		);
		const recoverB = vi.fn();
		const releaseB = coordinator.acquire(
			leaseOptions({isStillWanted: () => false, recover: recoverB}),
		);
		// B (the latest options) goes away; A still holds the
		// lease and still wants recovery.
		releaseB();
		fireNextTimer();
		expect(recoverB).not.toHaveBeenCalled();
		expect(recoverA).toHaveBeenCalledTimes(1);
		releaseA();
	});

	it('a throwing recover reschedules instead of leaving a timerless live session', () => {
		const {coordinator, timers, fireNextTimer} = makeCoordinator();
		let calls = 0;
		const recover = vi.fn(() => {
			calls += 1;
			if (calls === 1) throw new Error('reattach failed');
		});
		const release = coordinator.acquire(
			leaseOptions({isStillWanted: () => true, recover}),
		);
		expect(() => fireNextTimer()).toThrow('reattach failed');
		expect(timers.size).toBe(1);
		fireNextTimer();
		expect(recover).toHaveBeenCalledTimes(2);
		release();
	});
});
