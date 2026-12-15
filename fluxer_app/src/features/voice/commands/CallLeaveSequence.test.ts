// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it, vi} from 'vitest';
import {runLeaveCallSequence} from './CallLeaveSequence';

describe('leave call sequence', () => {
	it('disconnects immediately even when stop-ringing hangs, and the wait is bounded', async () => {
		const disconnect = vi.fn();
		const hanging = new Promise<void>(() => {});
		const sequence = runLeaveCallSequence({
			stopRinging: () => hanging,
			disconnect,
			timeoutMs: 10,
		});
		// Disconnect is reached without waiting for the HTTP request.
		expect(disconnect).toHaveBeenCalledTimes(1);
		await expect(sequence).resolves.toBeUndefined();
	});

	it('disconnects when stop-ringing rejects and reports the error', async () => {
		const disconnect = vi.fn();
		const onStopRingingError = vi.fn();
		await runLeaveCallSequence({
			stopRinging: () => Promise.reject(new Error('boom')),
			disconnect,
			timeoutMs: 10,
			onStopRingingError,
		});
		expect(disconnect).toHaveBeenCalledTimes(1);
		expect(onStopRingingError).toHaveBeenCalledTimes(1);
	});

	it('disconnects with no ringing recipients', async () => {
		const disconnect = vi.fn();
		await runLeaveCallSequence({stopRinging: null, disconnect});
		expect(disconnect).toHaveBeenCalledTimes(1);
	});
});
