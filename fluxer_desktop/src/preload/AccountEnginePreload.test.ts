// SPDX-License-Identifier: AGPL-3.0-or-later

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createAccountEnginePreloadAPI} from './AccountEnginePreload';

interface FakePort {
	onmessage: ((event: {data: unknown}) => void) | null;
	start: () => void;
	close: () => void;
	postMessage: (message: unknown) => void;
}

function fakeRenderer(connectResult: unknown) {
	let portListener: ((event: {ports?: ReadonlyArray<MessagePort>}) => void) | null = null;
	const invoke = vi.fn(async () => connectResult);
	return {
		renderer: {
			sendSync: () => true,
			invoke,
			on: (_channel: string, listener: (event: {ports?: ReadonlyArray<MessagePort>}) => void) => {
				portListener = listener;
			},
		},
		invoke,
		deliverPort: (port: FakePort) => portListener?.({ports: [port as unknown as MessagePort]}),
	};
}

describe('AccountEnginePreload port wait', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('bounds the wait for a port that never arrives and allows a later retry', async () => {
		const fake = fakeRenderer(true);
		const api = createAccountEnginePreloadAPI(fake.renderer).accountEngine;
		const first = api.request('getSummaries', null);
		const firstAssertion = expect(first).rejects.toMatchObject({code: 'unavailable'});
		await vi.advanceTimersByTimeAsync(30_000);
		await firstAssertion;
		// A retry must issue a fresh connect instead of joining the
		// dead wait forever.
		const second = api.request('getSummaries', null);
		const secondAssertion = expect(second).rejects.toMatchObject({code: 'unavailable'});
		expect(fake.invoke).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(30_000);
		await secondAssertion;
	});

	it('rechecks the pending cap after the port arrives', async () => {
		const fake = fakeRenderer(true);
		const api = createAccountEnginePreloadAPI(fake.renderer).accountEngine;
		const posted: Array<unknown> = [];
		const requests = Array.from({length: 600}, () =>
			api.request('getSummaries', null).then(
				() => 'resolved',
				(error: {code?: string}) => error.code ?? 'error',
			),
		);
		// Let every request reach the port wait, then deliver a port
		// that never answers.
		await vi.advanceTimersByTimeAsync(0);
		fake.deliverPort({
			onmessage: null,
			start: () => undefined,
			close: () => undefined,
			postMessage: (message) => posted.push(message),
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(posted.length).toBeLessThanOrEqual(512);
		await vi.advanceTimersByTimeAsync(30_000);
		const outcomes = await Promise.all(requests);
		expect(outcomes.filter((outcome) => outcome === 'busy')).toHaveLength(600 - posted.length);
		expect(outcomes.filter((outcome) => outcome === 'timeout')).toHaveLength(posted.length);
	});
});
