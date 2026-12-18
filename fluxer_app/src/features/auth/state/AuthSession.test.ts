// SPDX-License-Identifier: AGPL-3.0-or-later
import {beforeEach, describe, expect, it, vi} from 'vitest';

vi.mock('@app/features/app/state/ResettableStates', () => ({ResettableStates: {register: vi.fn()}}));

import AuthSessions from './AuthSession';

function session(id: string): never {
	return {id_hash: id, current: id === 'cur'} as never;
}
function ids(): Array<string> {
	return AuthSessions.authSessions.map((entry) => entry.id);
}

describe('AuthSessions fetch ownership', () => {
	beforeEach(() => AuthSessions.reset());

	it('a stale fetch cannot resurrect a session logged out while it was in flight', () => {
		const first = AuthSessions.fetchPending();
		AuthSessions.fetchSuccess(first, [session('cur'), session('old')]);
		const stale = AuthSessions.fetchPending();
		AuthSessions.logoutSuccess(['old']);
		expect(ids()).toEqual(['cur']);
		AuthSessions.fetchSuccess(stale, [session('cur'), session('old')]);
		expect(ids()).toEqual(['cur']);
		expect(AuthSessions.fetchStatus).toBe('success');
	});

	it('only the latest fetch settles, and a pre-reset fetch neither resurrects nor collides', () => {
		const stale = AuthSessions.fetchPending();
		AuthSessions.reset();
		const fresh = AuthSessions.fetchPending();
		expect(fresh).not.toBe(stale);
		AuthSessions.fetchSuccess(stale, [session('other-account')]);
		expect(ids()).toEqual([]);
		AuthSessions.fetchError(stale);
		expect(AuthSessions.fetchStatus).toBe('pending');
		AuthSessions.fetchSuccess(fresh, [session('cur')]);
		expect(ids()).toEqual(['cur']);
		expect(AuthSessions.fetchStatus).toBe('success');
	});

	it('a stale fetch error does not poison a newer settled fetch', () => {
		const stale = AuthSessions.fetchPending();
		const fresh = AuthSessions.fetchPending();
		AuthSessions.fetchSuccess(fresh, [session('cur')]);
		AuthSessions.fetchError(stale);
		expect(AuthSessions.fetchStatus).toBe('success');
		expect(ids()).toEqual(['cur']);
	});
});
