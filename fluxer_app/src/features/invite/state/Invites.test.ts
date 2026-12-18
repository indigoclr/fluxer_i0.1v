// SPDX-License-Identifier: AGPL-3.0-or-later
import {beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({
	fetch: vi.fn(),
	setJSON: vi.fn(),
}));

vi.mock('@app/features/invite/commands/InviteCommands', () => ({
	fetch: mocks.fetch,
}));
vi.mock('@app/features/platform/state/PersistentStorage', () => ({
	default: {
		getJSON: () => null,
		setJSON: mocks.setJSON,
		removeItem: vi.fn(),
	},
	subscribeAppStorageScope: vi.fn(),
}));
vi.mock('@app/features/platform/state/AccountScopedWork', () => ({
	AccountScopedWork: {registerTransition: vi.fn()},
}));
vi.mock('@app/features/platform/transport/InstanceHTTP', () => ({
	instanceTargetIdentity: (target: {apiEndpoint: string}) => target.apiEndpoint,
}));

import Invites from './Invites';

interface Deferred<T> {
	readonly promise: Promise<T>;
	resolve: (value: T) => void;
	reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return {promise, resolve, reject};
}

async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 10; i++) await Promise.resolve();
}

const target = {apiEndpoint: 'https://example.invalid'} as never;

function invite(code: string): never {
	return {code, type: 0, expires_at: null, channel: {id: 'channel-1'}} as never;
}

describe('Invites fetch ownership across reset', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		Invites.reset();
	});

	it('a fetch started before reset does not write slots or previews after reset', async () => {
		const first = deferred<never>();
		mocks.fetch.mockReturnValueOnce(first.promise);

		const pending = Invites.fetchInvite('abc', target);
		Invites.reset();
		first.resolve(invite('abc'));

		// The original caller still receives what it asked for...
		await expect(pending).resolves.toMatchObject({code: 'abc'});
		// ...but the reset store is not repopulated by the stale fetch.
		expect(Invites.getInvite('abc', target)).toBeNull();
		expect(mocks.setJSON).not.toHaveBeenCalled();
	});

	it('a pre-reset fetch neither overwrites nor unmarks the post-reset fetch', async () => {
		const first = deferred<never>();
		const second = deferred<never>();
		mocks.fetch.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

		const stale = Invites.fetchInvite('abc', target);
		Invites.reset();
		const fresh = Invites.fetchInvite('abc', target);

		first.resolve(invite('abc'));
		await expect(stale).resolves.toMatchObject({code: 'abc'});
		await flushMicrotasks();

		// The second fetch is still the pending owner: a third call
		// joins it instead of starting another request, and the
		// slot is still loading rather than holding the stale data.
		void Invites.fetchInvite('abc', target);
		expect(mocks.fetch).toHaveBeenCalledTimes(2);
		expect(Invites.getInvite('abc', target)?.loading).toBe(true);

		second.resolve(invite('abc'));
		await expect(fresh).resolves.toMatchObject({code: 'abc'});
		expect(Invites.getInvite('abc', target)?.data).toMatchObject({code: 'abc'});
	});

	it('a pre-reset fetch failure does not write an error slot after reset', async () => {
		const first = deferred<never>();
		mocks.fetch.mockReturnValueOnce(first.promise);

		const pending = Invites.fetchInvite('def', target);
		Invites.reset();
		first.reject(new Error('boom'));

		await expect(pending).rejects.toThrow('boom');
		expect(Invites.getInvite('def', target)).toBeNull();
	});
});
