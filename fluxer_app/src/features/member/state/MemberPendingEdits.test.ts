// SPDX-License-Identifier: AGPL-3.0-or-later
import {afterEach, describe, expect, it, vi} from 'vitest';
import MemberPendingEdits from './MemberPendingEdits';

async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe('MemberPendingEdits drain terminal', () => {
	afterEach(() => {
		MemberPendingEdits.reset();
		vi.restoreAllMocks();
	});

	it('a throwing onFailure does not wedge the session for later edits', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => undefined);
		MemberPendingEdits.submit(
			'guild-1',
			'user-1',
			'mute',
			true,
			async () => {
				throw new Error('patch failed');
			},
			() => {
				throw new Error('modal failed');
			},
		);
		await flushMicrotasks();

		const sendSecond = vi.fn(async () => undefined);
		MemberPendingEdits.submit('guild-1', 'user-1', 'deaf', true, sendSecond, vi.fn());
		await flushMicrotasks();
		expect(sendSecond).toHaveBeenCalledTimes(1);
		expect(sendSecond).toHaveBeenCalledWith(true);
	});
});

describe('MemberPendingEdits echo evidence', () => {
	afterEach(() => {
		MemberPendingEdits.reset();
		vi.useRealTimers();
	});

	it('an unrelated echo does not drop the optimistic value; a proving echo does', async () => {
		MemberPendingEdits.submit('g', 'u', 'mute', true, async () => undefined, vi.fn());
		await flushMicrotasks();
		// Nick-change style update still reporting mute=false:
		// it raced our edit and proves nothing about it.
		MemberPendingEdits.observeEcho('g', 'u', {mute: false, deaf: false, roles: []});
		expect(MemberPendingEdits.value('g', 'u', 'mute', false)).toBe(true);
		// The gateway now reports the accepted value: settle.
		MemberPendingEdits.observeEcho('g', 'u', {mute: true, deaf: false, roles: []});
		expect(MemberPendingEdits.value('g', 'u', 'mute', false)).toBe(false);
	});

	it('a role echo must contain the accepted role', async () => {
		MemberPendingEdits.submit('g', 'u', 'role:r1', true, async () => undefined, vi.fn());
		await flushMicrotasks();
		MemberPendingEdits.observeEcho('g', 'u', {roles: ['other']});
		expect(MemberPendingEdits.value('g', 'u', 'role:r1', false)).toBe(true);
		MemberPendingEdits.observeEcho('g', 'u', {roles: ['other', 'r1']});
		expect(MemberPendingEdits.value('g', 'u', 'role:r1', false)).toBe(false);
	});

	it('unproving echoes do not restart the grace clock', async () => {
		vi.useFakeTimers();
		MemberPendingEdits.submit('g', 'u', 'deaf', true, async () => undefined, vi.fn());
		await flushMicrotasks();
		vi.advanceTimersByTime(4000);
		MemberPendingEdits.observeEcho('g', 'u', {mute: false, deaf: false, roles: []});
		vi.advanceTimersByTime(1000);
		// Grace (5 s from drain end) expired despite the echo
		// at 4 s; a restarted clock would still hold the value.
		expect(MemberPendingEdits.value('g', 'u', 'deaf', false)).toBe(false);
	});
});
