// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it, vi} from 'vitest';
import {AccountEngine} from './AccountEngine';

describe('AccountEngine host request pending accounting', () => {
	it('a send throw rejects and leaves no pending entry or timer', async () => {
		const timers = new Map<number, () => void>();
		let nextTimer = 1;
		const engine = new AccountEngine({
			send: () => {
				throw new Error('host port closed');
			},
			clock: {
				now: () => 0,
				setTimeout: (callback) => {
					const id = nextTimer++;
					timers.set(id, callback);
					return id;
				},
				clearTimeout: (timer) => {
					timers.delete(timer as number);
				},
				random: () => 0,
			},
			transport: vi.fn() as never,
			transportKind: 'websocket',
			transportError: null,
			createCore: vi.fn() as never,
			snapshotSchemaEpoch: 1,
			exit: vi.fn(),
			memoryUsage: () => ({rss: 0, heapUsed: 0}),
		});
		const internals = engine as unknown as {
			hostRequest: (message: unknown) => Promise<unknown>;
			pendingHost: Map<number, unknown>;
		};
		await expect(
			internals.hostRequest({type: 'admit', requestId: 0, accountKey: 'a', url: 'https://example.invalid'}),
		).rejects.toThrow('host port closed');
		// Unsent is not pending: no entry awaiting a reply
		// that cannot come, and no orphan timeout timer.
		expect(internals.pendingHost.size).toBe(0);
		expect(timers.size).toBe(0);
	});
});
