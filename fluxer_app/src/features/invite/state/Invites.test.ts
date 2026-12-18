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
	return {code, type: 0, expires_at: null, channel: {id: 'channel-1'}, guild: {id: 'guild-1'}} as never;
}
function channelCodes(channelId = 'channel-1'): Array<string> {
	return (Invites.channelInvites.get(channelId) ?? []).map((entry) => entry.code);
}
function guildCodes(guildId = 'guild-1'): Array<string> {
	return (Invites.guildInvites.get(guildId) ?? []).map((entry) => entry.code);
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

describe('Invites list fetch ownership', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		Invites.reset();
	});

	it('an invite deleted during a channel fetch is not resurrected by its snapshot', () => {
		const stale = Invites.handleChannelInvitesFetchPending('channel-1');
		Invites.handleInviteDelete('gone', target);
		Invites.handleChannelInvitesFetchSuccess('channel-1', stale, [invite('gone'), invite('kept')], target);
		expect(channelCodes()).toEqual([]);
		expect(Invites.getChannelInvitesFetchStatus('channel-1')).toBe('idle');
	});

	it('an invite created during a guild fetch survives, and the scope refetches', () => {
		const stale = Invites.handleGuildInvitesFetchPending('guild-1');
		Invites.handleInviteCreate(invite('new'), target);
		expect(Invites.getGuildInvitesFetchStatus('guild-1')).toBe('idle');
		Invites.handleGuildInvitesFetchSuccess('guild-1', stale, [invite('old')], target);
		expect(guildCodes()).toEqual(['new']);
		const fresh = Invites.handleGuildInvitesFetchPending('guild-1');
		Invites.handleGuildInvitesFetchSuccess('guild-1', fresh, [invite('old'), invite('new')], target);
		expect(guildCodes()).toEqual(['old', 'new']);
	});

	it('a refetch drops invites the server no longer lists instead of unioning the cache', () => {
		const first = Invites.handleChannelInvitesFetchPending('channel-1');
		Invites.handleChannelInvitesFetchSuccess('channel-1', first, [invite('a'), invite('b')], target);
		const second = Invites.handleChannelInvitesFetchPending('channel-1');
		Invites.handleChannelInvitesFetchSuccess('channel-1', second, [invite('a')], target);
		expect(channelCodes()).toEqual(['a']);
	});

	it('settling a channel fetch retires a guild snapshot still in flight', () => {
		const staleGuild = Invites.handleGuildInvitesFetchPending('guild-1');
		const channel = Invites.handleChannelInvitesFetchPending('channel-1');
		Invites.handleChannelInvitesFetchSuccess('channel-1', channel, [invite('a')], target);
		Invites.handleGuildInvitesFetchSuccess('guild-1', staleGuild, [invite('b')], target);
		expect(guildCodes()).toEqual([]);
		expect(Invites.getGuildInvitesFetchStatus('guild-1')).toBe('idle');
	});

	it('channel delete clears the guild list too and retires in-flight fetches', () => {
		const seed = Invites.handleGuildInvitesFetchPending('guild-1');
		Invites.handleGuildInvitesFetchSuccess('guild-1', seed, [invite('a')], target);
		const stale = Invites.handleGuildInvitesFetchPending('guild-1');
		Invites.handleChannelDelete('channel-1', target);
		expect(guildCodes()).toEqual([]);
		Invites.handleGuildInvitesFetchSuccess('guild-1', stale, [invite('a')], target);
		expect(guildCodes()).toEqual([]);
	});

	it('a list fetch issued before reset neither writes nor collides with the next id', () => {
		const stale = Invites.handleChannelInvitesFetchPending('channel-1');
		Invites.reset();
		const fresh = Invites.handleChannelInvitesFetchPending('channel-1');
		expect(fresh).not.toBe(stale);
		Invites.handleChannelInvitesFetchSuccess('channel-1', stale, [invite('x')], target);
		expect(channelCodes()).toEqual([]);
		Invites.handleChannelInvitesFetchError('channel-1', stale);
		expect(Invites.getChannelInvitesFetchStatus('channel-1')).toBe('pending');
		Invites.handleChannelInvitesFetchSuccess('channel-1', fresh, [invite('y')], target);
		expect(channelCodes()).toEqual(['y']);
	});
});

function inviteIn(code: string, channelId: string, guildId: string | null): never {
	return {
		code,
		type: 0,
		expires_at: null,
		channel: {id: channelId},
		...(guildId === null ? {} : {guild: {id: guildId}}),
	} as never;
}

describe('Invites other-side cache invalidation', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		Invites.reset();
	});

	it('a channel refetch reconciles the settled guild cache slice for that channel', () => {
		const guild = Invites.handleGuildInvitesFetchPending('guild-1');
		Invites.handleGuildInvitesFetchSuccess(
			'guild-1',
			guild,
			[inviteIn('gone', 'channel-1', 'guild-1'), inviteIn('other', 'channel-2', 'guild-1')],
			target,
		);
		const channel = Invites.handleChannelInvitesFetchPending('channel-1');
		Invites.handleChannelInvitesFetchSuccess(
			'channel-1',
			channel,
			[inviteIn('fresh', 'channel-1', 'guild-1')],
			target,
		);
		// 'gone' must not stay listed in the settled guild tab,
		// 'fresh' must appear there, and the other channel's
		// slice is untouched.
		expect(guildCodes()).toEqual(['other', 'fresh']);
		expect(Invites.getGuildInvitesFetchStatus('guild-1')).toBe('success');
	});

	it('an empty channel refetch clears that channel from every settled guild cache', () => {
		const guild = Invites.handleGuildInvitesFetchPending('guild-1');
		Invites.handleGuildInvitesFetchSuccess(
			'guild-1',
			guild,
			[inviteIn('gone', 'channel-1', 'guild-1'), inviteIn('other', 'channel-2', 'guild-1')],
			target,
		);
		const channel = Invites.handleChannelInvitesFetchPending('channel-1');
		Invites.handleChannelInvitesFetchSuccess('channel-1', channel, [], target);
		expect(guildCodes()).toEqual(['other']);
	});

	it('a guild refetch reconciles settled channel caches of that guild only', () => {
		const channel = Invites.handleChannelInvitesFetchPending('channel-1');
		Invites.handleChannelInvitesFetchSuccess(
			'channel-1',
			channel,
			[inviteIn('gone', 'channel-1', 'guild-1')],
			target,
		);
		const otherChannel = Invites.handleChannelInvitesFetchPending('channel-9');
		Invites.handleChannelInvitesFetchSuccess(
			'channel-9',
			otherChannel,
			[inviteIn('elsewhere', 'channel-9', 'guild-2')],
			target,
		);
		const guild = Invites.handleGuildInvitesFetchPending('guild-1');
		Invites.handleGuildInvitesFetchSuccess(
			'guild-1',
			guild,
			[inviteIn('fresh', 'channel-1', 'guild-1'), inviteIn('seeded', 'channel-3', 'guild-1')],
			target,
		);
		expect(channelCodes('channel-1')).toEqual(['fresh']);
		expect(Invites.getChannelInvitesFetchStatus('channel-1')).toBe('success');
		// A channel the guild list identifies is settled by it.
		expect(channelCodes('channel-3')).toEqual(['seeded']);
		expect(Invites.getChannelInvitesFetchStatus('channel-3')).toBe('success');
		// Another guild's channel cache is untouched.
		expect(channelCodes('channel-9')).toEqual(['elsewhere']);
	});

	it('a guild refetch dropping a channel invite clears the settled channel cache', () => {
		const channel = Invites.handleChannelInvitesFetchPending('channel-1');
		Invites.handleChannelInvitesFetchSuccess(
			'channel-1',
			channel,
			[inviteIn('gone', 'channel-1', 'guild-1')],
			target,
		);
		const guild = Invites.handleGuildInvitesFetchPending('guild-1');
		Invites.handleGuildInvitesFetchSuccess('guild-1', guild, [], target);
		expect(channelCodes('channel-1')).toEqual([]);
		expect(Invites.getChannelInvitesFetchStatus('channel-1')).toBe('success');
	});
});
