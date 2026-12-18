// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {DispatchPump} from './DispatchPump';

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('DispatchPump exception rescheduling', () => {
	it('a throwing consumer does not wedge the consumers behind it', async () => {
		const pump = new DispatchPump();
		let badPending = true;
		const good: Array<number> = [];
		const errors: Array<unknown> = [];
		const onUncaught = (error: unknown) => errors.push(error);
		process.on('uncaughtException', onUncaught);
		try {
			pump.schedule({
				hasPending: () => badPending,
				processNext: () => {
					badPending = false;
					throw new Error('apply failed');
				},
			});
			pump.schedule({
				hasPending: () => good.length < 2,
				processNext: () => good.push(good.length),
			});
			await tick();
			await tick();
			await tick();
		} finally {
			process.off('uncaughtException', onUncaught);
		}
		expect(errors).toHaveLength(1);
		expect(good).toEqual([0, 1]);
	});
});
