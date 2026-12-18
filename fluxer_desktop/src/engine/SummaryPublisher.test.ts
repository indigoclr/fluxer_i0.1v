// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import type {EngineClock} from './EngineClock';
import {SummaryPublisher} from './SummaryPublisher';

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

const summary = (accountKey: string) => ({accountKey}) as never;

describe('SummaryPublisher callback failure accounting', () => {
	it('a throwing persist neither drops the rest of the batch nor loses the failed entry', () => {
		const {clock, advance} = fakeClock();
		const persisted: Array<string> = [];
		let failFirst = true;
		const publisher = new SummaryPublisher({
			clock,
			coalesceMs: 10,
			emit: () => undefined,
			persist: (entry) => {
				if (entry.accountKey === 'a' && failFirst) {
					failFirst = false;
					throw new Error('disk busy');
				}
				persisted.push(entry.accountKey);
			},
		});
		publisher.update(summary('a'));
		publisher.update(summary('b'));
		expect(() => publisher.persistNow()).toThrow('disk busy');
		expect(persisted).toEqual(['b']);
		// The failed entry stays unpersisted and is retried on
		// the persist timer without a new update arriving.
		advance(2_000);
		expect(persisted).toEqual(['b', 'a']);
	});

	it('an update reentered from persist is not wiped by the outer clear', () => {
		const {clock, advance} = fakeClock();
		const persisted: Array<string> = [];
		let publisher: SummaryPublisher;
		publisher = new SummaryPublisher({
			clock,
			coalesceMs: 10,
			emit: () => undefined,
			persist: (entry) => {
				persisted.push(entry.accountKey);
				if (entry.accountKey === 'a') publisher.update(summary('c'));
			},
		});
		publisher.update(summary('a'));
		publisher.persistNow();
		expect(persisted).toEqual(['a']);
		advance(2_000);
		expect(persisted).toEqual(['a', 'c']);
	});

	it('a throwing emit retains the batch for the next coalesce tick', () => {
		const {clock, advance} = fakeClock();
		const emitted: Array<Array<string>> = [];
		let failFirst = true;
		const publisher = new SummaryPublisher({
			clock,
			coalesceMs: 10,
			emit: (batch) => {
				if (failFirst) {
					failFirst = false;
					throw new Error('host port closed');
				}
				emitted.push(batch.map((entry) => entry.accountKey));
			},
			persist: () => undefined,
		});
		publisher.update(summary('a'));
		expect(() => advance(10)).toThrow('host port closed');
		advance(10);
		expect(emitted).toEqual([['a']]);
	});
});
