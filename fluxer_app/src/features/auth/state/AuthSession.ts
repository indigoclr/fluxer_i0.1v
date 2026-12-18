// SPDX-License-Identifier: AGPL-3.0-or-later

import {ResettableStates} from '@app/features/app/state/ResettableStates';
import {AuthSession as AuthSessionModel} from '@app/features/auth/models/AuthSession';
import type {AuthSessionResponse} from '@fluxer/schema/src/domains/auth/AuthSchemas';
import {makeAutoObservable} from 'mobx';

type FetchStatus = 'idle' | 'pending' | 'success' | 'error';

class AuthSessions {
	authSessionIdHash: string | null = null;
	authSessions: Array<AuthSessionModel> = [];
	fetchStatus: FetchStatus = 'idle';
	isDeleteError = false;
	// Fetch ownership: only the latest fetch issued may
	// settle the list, and a logout or reset retires any
	// in-flight snapshot that may predate it. The counter
	// never rewinds, so ids cannot collide across a reset.
	private fetchCounter = 0;
	private currentFetch: number | null = null;

	constructor() {
		makeAutoObservable(this, {}, {autoBind: true});
	}

	handleGatewayReady(authSessionIdHash: string | null): void {
		this.authSessionIdHash = authSessionIdHash;
	}

	handleAuthSessionChange(authSessionIdHash: string): void {
		this.authSessionIdHash = authSessionIdHash;
	}

	fetchPending(): number {
		const requestId = ++this.fetchCounter;
		this.currentFetch = requestId;
		this.fetchStatus = 'pending';
		return requestId;
	}

	fetchSuccess(requestId: number, authSessions: ReadonlyArray<AuthSessionResponse>): void {
		if (this.currentFetch !== requestId) return;
		this.currentFetch = null;
		this.authSessions = authSessions.map((session) => new AuthSessionModel(session));
		this.fetchStatus = 'success';
	}

	fetchError(requestId: number): void {
		if (this.currentFetch !== requestId) return;
		this.currentFetch = null;
		this.fetchStatus = 'error';
	}

	logoutPending(): void {
		this.isDeleteError = false;
	}

	logoutSuccess(sessionIdHashes: ReadonlyArray<string>): void {
		// Retire an in-flight snapshot that may still list
		// the logged-out sessions; the locally filtered
		// list is authoritative, so a pending scope settles
		// to success instead of spinning with no refetch
		// trigger (the tab fetches on mount only).
		if (this.currentFetch !== null) {
			this.currentFetch = null;
			if (this.fetchStatus === 'pending') this.fetchStatus = 'success';
		}
		this.authSessions = this.authSessions.filter((session) => !sessionIdHashes.includes(session.id));
	}

	logoutError(): void {
		this.isDeleteError = true;
	}

	reset(): void {
		this.currentFetch = null;
		this.authSessions = [];
		this.fetchStatus = 'idle';
		this.isDeleteError = false;
	}
}

const authSessions = new AuthSessions();

ResettableStates.register(authSessions, () => authSessions.reset());

export default authSessions;
