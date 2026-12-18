// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it, vi} from 'vitest';

vi.mock('@app/features/guild/state/Guilds', () => ({default: {getGuilds: () => [], getGuild: () => null}}));
vi.mock('@app/features/member/state/GuildMembers', () => ({
	default: {getMembers: () => [], getMember: () => null, requestMembersInBackground: vi.fn()},
}));
vi.mock('@app/features/relationship/state/Relationships', () => ({
	default: {getRelationship: () => null},
}));
vi.mock('@app/features/user/state/Users', () => ({default: {usersList: [], getUser: () => null}}));

import {MessageTypes} from '@app/features/member/workers/MemberSearchProtocol';
import MemberSearch, {SearchContext} from './MemberSearch';

describe('SearchContext delivery exception', () => {
	it('a throwing results callback does not wedge the queued query', () => {
		let handler: ((event: MessageEvent) => void) | null = null;
		const worker = {
			addEventListener: (_type: string, listener: (event: MessageEvent) => void) => {
				handler = listener;
			},
			removeEventListener: vi.fn(),
			postMessage: vi.fn(),
		};
		let deliveries = 0;
		const context = new SearchContext(() => {
			deliveries += 1;
			if (deliveries === 1) throw new Error('render blew up');
		});
		context.attachToWorker(worker as unknown as Worker);
		context.beginSearch('a');
		expect(worker.postMessage).toHaveBeenCalledTimes(1);
		const firstPost = worker.postMessage.mock.calls[0][0] as {uuid: string; payload: {generation: number}};
		expect(() =>
			handler?.({
				data: {
					type: MessageTypes.MATCHES_READY,
					uuid: firstPost.uuid,
					generation: firstPost.payload.generation,
					payload: [],
				},
			} as MessageEvent),
		).toThrow('render blew up');
		// The in-flight slot was released despite the throw:
		// the next query goes to the worker instead of
		// queueing behind a reply that already arrived.
		context.beginSearch('b');
		expect(worker.postMessage).toHaveBeenCalledTimes(2);
		const secondPost = worker.postMessage.mock.calls[1][0] as {payload: {query: string}};
		expect(secondPost.payload.query).toBe('b');
		context.destroy();
	});
});

describe('MemberSearch initialize partial failure', () => {
	it('a worker that fails during attach is torn down so initialize can retry', () => {
		const workers: Array<{
			postMessage: ReturnType<typeof vi.fn>;
			terminate: ReturnType<typeof vi.fn>;
			addEventListener: ReturnType<typeof vi.fn>;
			removeEventListener: ReturnType<typeof vi.fn>;
		}> = [];
		class FakeWorker {
			postMessage = vi.fn(() => {
				if (workers.length === 1) throw new Error('post failed');
			});
			terminate = vi.fn();
			addEventListener = vi.fn();
			removeEventListener = vi.fn();
			constructor() {
				workers.push(this);
			}
		}
		vi.stubGlobal('Worker', FakeWorker);
		const context = new SearchContext(() => undefined);
		try {
			context.beginSearch('a');
			MemberSearch.initialize();
			expect(workers).toHaveLength(1);
			expect(workers[0].terminate).toHaveBeenCalledTimes(1);
			// Retry must build a fresh worker and replay the
			// in-flight query instead of returning early on
			// the half-initialized one.
			MemberSearch.initialize();
			expect(workers).toHaveLength(2);
			const replay = workers[1].postMessage.mock.calls[0][0] as {payload: {query: string}};
			expect(replay.payload.query).toBe('a');
		} finally {
			context.destroy();
			MemberSearch.handleLogout();
			vi.unstubAllGlobals();
		}
	});
});

describe('MemberSearch worker death', () => {
	it('an async worker error tears it down so search can rebuild and replay', () => {
		const workers: Array<{
			postMessage: ReturnType<typeof vi.fn>;
			terminate: ReturnType<typeof vi.fn>;
			listeners: Map<string, Array<() => void>>;
		}> = [];
		class FakeWorker {
			postMessage = vi.fn();
			terminate = vi.fn();
			listeners = new Map<string, Array<() => void>>();
			addEventListener = (type: string, listener: () => void) => {
				this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
			};
			removeEventListener = vi.fn();
			constructor() {
				workers.push(this);
			}
		}
		vi.stubGlobal('Worker', FakeWorker);
		const context = new SearchContext(() => undefined);
		try {
			MemberSearch.initialize();
			context.beginSearch('a');
			expect(workers).toHaveLength(1);
			// Script-load failure / later death: 'error', not a
			// constructor throw. Without teardown, initialize
			// returned early forever and 'a' awaited a reply
			// that could never come.
			for (const listener of workers[0].listeners.get('error') ?? []) listener();
			expect(workers[0].terminate).toHaveBeenCalledTimes(1);
			MemberSearch.initialize();
			expect(workers).toHaveLength(2);
			const replay = workers[1].postMessage.mock.calls.at(-1)?.[0] as {payload: {query: string}};
			expect(replay.payload.query).toBe('a');
		} finally {
			context.destroy();
			MemberSearch.handleLogout();
			vi.unstubAllGlobals();
		}
	});
});
