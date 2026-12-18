// SPDX-License-Identifier: AGPL-3.0-or-later
import {beforeEach, describe, expect, it, vi} from 'vitest';

const httpGet = vi.fn();
vi.mock('@app/features/app/state/ResettableStates', () => ({ResettableStates: {register: vi.fn()}}));
vi.mock('@app/features/platform/transport/RestTransport', () => ({
	http: {get: (...args: Array<unknown>) => httpGet(...args)},
}));

import ApplicationsTabState from './ApplicationsTabState';

interface PendingRequest {
	signal: AbortSignal;
	resolve: (value: {body: unknown}) => void;
	reject: (error: unknown) => void;
}
function deferredRequest(): {promise: Promise<{body: unknown}>; request: Omit<PendingRequest, 'signal'>} {
	let resolve!: (value: {body: unknown}) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<{body: unknown}>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return {promise, request: {resolve, reject}};
}
function app(id: string): Record<string, unknown> {
	return {id, name: `app-${id}`, redirect_uris: [], bot_public: false, bot_require_code_grant: false};
}
const flush = async (): Promise<void> => {
	await Promise.resolve();
	await Promise.resolve();
};

describe('ApplicationsTabState abort ownership', () => {
	let requests: Array<PendingRequest>;

	beforeEach(() => {
		ApplicationsTabState.reset();
		requests = [];
		httpGet.mockReset();
		httpGet.mockImplementation((_path: string, options: {signal: AbortSignal}) => {
			const {promise, request} = deferredRequest();
			requests.push({signal: options.signal, ...request});
			options.signal.addEventListener('abort', () => {
				request.reject(new DOMException('aborted', 'AbortError'));
			});
			return promise;
		});
	});

	it('an aborted list fetch finally does not clear the newer fetch controller or loading flag', async () => {
		const first = ApplicationsTabState.fetchApplications();
		const second = ApplicationsTabState.fetchApplications();
		await first;
		await flush();
		expect(ApplicationsTabState.isLoading).toBe(true);
		// The newer controller must still be abortable by a third fetch.
		const third = ApplicationsTabState.fetchApplications();
		expect(requests[1]?.signal.aborted).toBe(true);
		requests[2]?.resolve({body: [app('a1')]});
		await Promise.all([second, third]);
		expect(ApplicationsTabState.applications.map((entry) => entry.id)).toEqual(['a1']);
		expect(ApplicationsTabState.isLoading).toBe(false);
	});

	it('an aborted detail fetch finally does not clear the newer detail controller', async () => {
		const first = ApplicationsTabState.fetchApplication('a1');
		const second = ApplicationsTabState.fetchApplication('a2');
		await first;
		await flush();
		const third = ApplicationsTabState.fetchApplication('a3');
		expect(requests[1]?.signal.aborted).toBe(true);
		requests[2]?.resolve({body: app('a3')});
		await Promise.all([second, third]);
		expect(ApplicationsTabState.selectedApplication).toBeNull();
		expect(ApplicationsTabState.applications.map((entry) => entry.id)).toEqual(['a3']);
	});

	it('a fetch settling after reset does not repopulate applications', async () => {
		const pending = ApplicationsTabState.fetchApplications();
		ApplicationsTabState.reset();
		await pending;
		await flush();
		expect(ApplicationsTabState.applications).toEqual([]);
		expect(ApplicationsTabState.isLoading).toBe(false);
	});
});
