// SPDX-License-Identifier: AGPL-3.0-or-later

import {ResettableStates} from '@app/features/app/state/ResettableStates';
import {makeAutoObservable, observable} from 'mobx';

const ECHO_GRACE_MS = 5000;

export type MemberEditField = 'mute' | 'deaf' | `role:${string}`;

/** Member fields as a gateway GUILD_MEMBER_UPDATE reports
 * them. Absent mute/deaf stay undefined: an echo that does
 * not report a field cannot prove that field. */
export interface MemberEchoObserved {
	readonly mute?: boolean;
	readonly deaf?: boolean;
	readonly roles: ReadonlyArray<string>;
}

interface QueuedEdit {
	readonly value: boolean;
	readonly send: (value: boolean) => Promise<unknown>;
	readonly onFailure: (error: unknown) => void;
}

interface MemberEditSession {
	readonly queue: Map<MemberEditField, QueuedEdit>;
	readonly fields: Set<MemberEditField>;
	readonly accepted: Map<MemberEditField, boolean>;
	running: boolean;
	lastObserved: MemberEchoObserved | null;
	graceTimer: ReturnType<typeof setTimeout> | null;
}

function memberKey(guildId: string, userId: string): string {
	return `${guildId}:${userId}`;
}

function fieldKey(member: string, field: MemberEditField): string {
	return `${member}:${field}`;
}

class MemberPendingEdits {
	private readonly desired = observable.map<string, boolean>();
	private readonly sessions = new Map<string, MemberEditSession>();

	constructor() {
		makeAutoObservable<MemberPendingEdits, 'desired' | 'sessions' | 'drain'>(
			this,
			{desired: false, sessions: false, drain: false},
			{autoBind: true},
		);
	}

	value(guildId: string, userId: string, field: MemberEditField, confirmed: boolean): boolean {
		return this.desired.get(fieldKey(memberKey(guildId, userId), field)) ?? confirmed;
	}

	submit(
		guildId: string,
		userId: string,
		field: MemberEditField,
		value: boolean,
		send: (value: boolean) => Promise<unknown>,
		onFailure: (error: unknown) => void,
	): void {
		const key = memberKey(guildId, userId);
		let session = this.sessions.get(key);
		if (!session) {
			session = {
				queue: new Map(),
				fields: new Set(),
				accepted: new Map(),
				running: false,
				lastObserved: null,
				graceTimer: null,
			};
			this.sessions.set(key, session);
		}
		this.clearGrace(session);
		session.fields.add(field);
		session.queue.set(field, {value, send, onFailure});
		this.desired.set(fieldKey(key, field), value);
		if (!session.running) void this.drain(key, session);
	}

	observeEcho(guildId: string, userId: string, observed: MemberEchoObserved): void {
		const key = memberKey(guildId, userId);
		const session = this.sessions.get(key);
		if (!session) return;
		// An echo is evidence about values, not a count: any
		// GUILD_MEMBER_UPDATE for this member (nick change, a
		// moderator's unrelated edit, one that raced ahead of
		// our REST response) used to increment a counter, and
		// echoes >= confirmed then dropped the optimistic
		// desired values before the gateway had reported our
		// edit at all, flapping the UI back to the stale
		// confirmed state. Only an observed state that already
		// equals every accepted field may settle the session;
		// anything else waits for the grace timer.
		session.lastObserved = observed;
		this.settleIfIdle(key, session);
	}

	private echoProvesAccepted(session: MemberEditSession): boolean {
		const observed = session.lastObserved;
		if (observed == null) return session.accepted.size === 0;
		for (const [field, value] of session.accepted) {
			if (field === 'mute' || field === 'deaf') {
				if (observed[field] !== value) return false;
			} else if (observed.roles.includes(field.slice('role:'.length)) !== value) {
				return false;
			}
		}
		return true;
	}

	reset(): void {
		for (const session of this.sessions.values()) this.clearGrace(session);
		this.sessions.clear();
		this.desired.clear();
	}

	private async drain(key: string, session: MemberEditSession): Promise<void> {
		session.running = true;
		for (let next = session.queue.entries().next(); !next.done; next = session.queue.entries().next()) {
			const [field, edit] = next.value;
			session.queue.delete(field);
			try {
				await edit.send(edit.value);
			} catch (error) {
				if (this.sessions.get(key) !== session) return;
				this.reject(key, session, field);
				try {
					edit.onFailure(error);
				} catch (onFailureError) {
					// A throwing failure reporter (modal/logger)
					// must not wedge the session: escaping here
					// left running=true forever, so every later
					// edit queued without ever sending and the
					// optimistic desired value stuck.
					console.error('Member pending edit onFailure threw:', onFailureError);
				}
				continue;
			}
			if (this.sessions.get(key) !== session) return;
			session.accepted.set(field, edit.value);
		}
		session.running = false;
		this.settleIfIdle(key, session);
	}

	private reject(key: string, session: MemberEditSession, field: MemberEditField): void {
		if (session.queue.has(field)) return;
		const accepted = session.accepted.get(field);
		if (accepted === undefined) this.desired.delete(fieldKey(key, field));
		else this.desired.set(fieldKey(key, field), accepted);
	}

	private settleIfIdle(key: string, session: MemberEditSession): void {
		if (session.running || session.queue.size > 0) return;
		if (this.echoProvesAccepted(session)) {
			this.finish(key, session);
			return;
		}
		// An unproving echo must not restart the grace clock:
		// unrelated member updates arriving faster than the
		// grace window would keep the optimistic values (and
		// the session) alive indefinitely.
		if (session.graceTimer === null) {
			session.graceTimer = setTimeout(() => this.finish(key, session), ECHO_GRACE_MS);
		}
	}

	private finish(key: string, session: MemberEditSession): void {
		if (this.sessions.get(key) !== session) return;
		this.clearGrace(session);
		this.sessions.delete(key);
		for (const field of session.fields) this.desired.delete(fieldKey(key, field));
	}

	private clearGrace(session: MemberEditSession): void {
		if (session.graceTimer === null) return;
		clearTimeout(session.graceTimer);
		session.graceTimer = null;
	}
}

const memberPendingEdits = new MemberPendingEdits();

ResettableStates.register(memberPendingEdits, () => memberPendingEdits.reset());

export default memberPendingEdits;
