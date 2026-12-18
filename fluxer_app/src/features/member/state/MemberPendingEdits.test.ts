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
