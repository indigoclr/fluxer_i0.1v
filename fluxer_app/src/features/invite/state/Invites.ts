// SPDX-License-Identifier: AGPL-3.0-or-later

import * as InviteCommands from '@app/features/invite/commands/InviteCommands';
import {isGuildInvite} from '@app/features/invite/types/InviteTypes';
import {AccountScopedWork} from '@app/features/platform/state/AccountScopedWork';
import AppStorage, {subscribeAppStorageScope} from '@app/features/platform/state/PersistentStorage';
import {type InstanceHTTPTarget, instanceTargetIdentity} from '@app/features/platform/transport/InstanceHTTP';
import {HttpError} from '@app/features/platform/types/EndpointError';
import type {Invite} from '@fluxer/schema/src/domains/invite/InviteSchemas';
import {action, computed, makeAutoObservable, runInAction} from 'mobx';

type FetchStatus = 'idle' | 'pending' | 'success' | 'error';

type InviteSlot =
	| {loading: true; error: null; data: null}
	| {loading: false; error: null; data: Invite | null}
	| {loading: false; error: unknown; data: null};

const SETTIMEOUT_LIMIT_MS = 0x7fff_ffff;
const PREVIEW_STORAGE_KEY = 'Invites:previews';
const PREVIEW_LIMIT = 100;
const PREVIEW_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

interface StoredPreview {
	readonly key: string;
	readonly savedAt: number;
	readonly invite: Invite;
}

const previewSlots = new WeakMap<StoredPreview, InviteSlot>();

function previewSlot(preview: StoredPreview): InviteSlot {
	let slot = previewSlots.get(preview);
	if (slot === undefined) {
		slot = {loading: false, error: null, data: preview.invite};
		previewSlots.set(preview, slot);
	}
	return slot;
}

function readStoredPreviews(): Map<string, StoredPreview> {
	const stored = AppStorage.getJSON<unknown>(PREVIEW_STORAGE_KEY);
	const previews = new Map<string, StoredPreview>();
	if (!Array.isArray(stored)) return previews;
	const at = Date.now();
	for (const entry of stored as Array<Partial<StoredPreview>>) {
		if (typeof entry?.key !== 'string' || typeof entry.savedAt !== 'number' || entry.invite == null) continue;
		if (typeof entry.invite.code !== 'string' || at - entry.savedAt > PREVIEW_MAX_AGE_MS) continue;
		if (expired(entry.invite, at)) continue;
		previews.set(entry.key, entry as StoredPreview);
	}
	return previews;
}

function expiryEpoch(invite: Invite): number | null {
	const stamp = invite.expires_at;
	if (!stamp) return null;
	const parsed = Date.parse(stamp);
	return Number.isFinite(parsed) ? parsed : null;
}

function expired(invite: Invite, at: number): boolean {
	const epoch = expiryEpoch(invite);
	return epoch !== null && epoch <= at;
}

function notYet(invite: Invite, at: number): boolean {
	return !expired(invite, at);
}

function withInvite(list: ReadonlyArray<Invite>, invite: Invite): Array<Invite> {
	const next: Array<Invite> = [];
	let replaced = false;
	for (const existing of list) {
		if (existing.code === invite.code) {
			next.push(invite);
			replaced = true;
		} else {
			next.push(existing);
		}
	}
	if (!replaced) next.push(invite);
	return next;
}

function unionByCode(a: ReadonlyArray<Invite>, b: ReadonlyArray<Invite>): Array<Invite> {
	const seen = new Map<string, Invite>();
	for (const invite of a) seen.set(invite.code, invite);
	for (const invite of b) seen.set(invite.code, invite);
	return Array.from(seen.values());
}

function inviteResourceKey(code: string, target: InstanceHTTPTarget): string {
	return `${instanceTargetIdentity(target)}\u0000${code}`;
}

class Invites {
	inviteSlots: Map<string, InviteSlot> = new Map();
	pendingRequests: Map<string, Promise<Invite>> = new Map();
	channelInviteCache: Map<string, Array<Invite>> = new Map();
	channelFetchStatus: Map<string, FetchStatus> = new Map();
	guildInviteCache: Map<string, Array<Invite>> = new Map();
	guildFetchStatus: Map<string, FetchStatus> = new Map();
	// List-fetch ownership, as for the single-invite fetch
	// above: only the latest request issued for a channel or
	// guild may settle it, and a create, delete or
	// channel/guild delete retires any in-flight snapshot
	// that may predate it (resetting a pending scope to idle
	// so an open tab refetches). The counter never rewinds,
	// so ids cannot collide across a reset. Channel and
	// guild lists overlap without a recorded channel->guild
	// link, so settling one kind retires the other kind's
	// in-flight fetch and reconciles its settled cache.
	private fetchCounter = 0;
	private currentChannelFetch = new Map<string, number>();
	private currentGuildFetch = new Map<string, number>();
	private expiryTimers: Map<string, NodeJS.Timeout> = new Map();
	private previews: Map<string, StoredPreview> = readStoredPreviews();

	constructor() {
		makeAutoObservable(
			this,
			{
				channelInvites: computed,
				guildInvites: computed,
			},
			{autoBind: true},
		);
	}

	get channelInvites(): Map<string, Array<Invite>> {
		const at = Date.now();
		const visible = new Map<string, Array<Invite>>();
		for (const [channelId, list] of this.channelInviteCache) {
			visible.set(
				channelId,
				list.filter((invite) => notYet(invite, at)),
			);
		}
		return visible;
	}

	get guildInvites(): Map<string, Array<Invite>> {
		const at = Date.now();
		const visible = new Map<string, Array<Invite>>();
		for (const [guildId, list] of this.guildInviteCache) {
			visible.set(
				guildId,
				list.filter((invite) => notYet(invite, at)),
			);
		}
		return visible;
	}

	getInvite(code: string, target: InstanceHTTPTarget): InviteSlot | null {
		const resourceKey = inviteResourceKey(code, target);
		const slot = this.inviteSlots.get(resourceKey) ?? null;
		if (slot === null || slot.loading) {
			const preview = this.previews.get(resourceKey);
			if (preview && !expired(preview.invite, Date.now())) return previewSlot(preview);
		}
		return slot?.data && expired(slot.data, Date.now()) ? null : slot;
	}

	isPreviewOnly(code: string, target: InstanceHTTPTarget): boolean {
		const resourceKey = inviteResourceKey(code, target);
		return !this.inviteSlots.has(resourceKey) && this.previews.has(resourceKey);
	}

	reloadPreviews(): void {
		this.previews = readStoredPreviews();
	}

	private rememberPreview(resourceKey: string, invite: Invite | null): void {
		const next = new Map(this.previews);
		next.delete(resourceKey);
		if (invite !== null) next.set(resourceKey, {key: resourceKey, savedAt: Date.now(), invite});
		while (next.size > PREVIEW_LIMIT) next.delete(next.keys().next().value!);
		this.previews = next;
		if (next.size === 0) AppStorage.removeItem(PREVIEW_STORAGE_KEY);
		else AppStorage.setJSON(PREVIEW_STORAGE_KEY, Array.from(next.values()));
	}

	getChannelInvitesFetchStatus(channelId: string): FetchStatus {
		return this.channelFetchStatus.get(channelId) ?? 'idle';
	}

	getGuildInvitesFetchStatus(guildId: string): FetchStatus {
		return this.guildFetchStatus.get(guildId) ?? 'idle';
	}

	private dropTimer(code: string, target: InstanceHTTPTarget): void {
		const resourceKey = inviteResourceKey(code, target);
		const t = this.expiryTimers.get(resourceKey);
		if (t === undefined) return;
		clearTimeout(t);
		const next = new Map(this.expiryTimers);
		next.delete(resourceKey);
		this.expiryTimers = next;
	}

	private armTimer(invite: Invite, target: InstanceHTTPTarget): void {
		const resourceKey = inviteResourceKey(invite.code, target);
		this.dropTimer(invite.code, target);
		const epoch = expiryEpoch(invite);
		if (epoch === null) return;
		const remaining = epoch - Date.now();
		if (remaining <= 0) {
			this.handleInviteDelete(invite.code, target);
			return;
		}
		const wait = Math.min(remaining, SETTIMEOUT_LIMIT_MS);
		const handle = setTimeout(() => {
			runInAction(() => {
				this.armTimer(invite, target);
			});
		}, wait);
		this.expiryTimers = new Map(this.expiryTimers).set(resourceKey, handle);
	}

	private filterAlive(invite: Invite, target: InstanceHTTPTarget): Invite | null {
		if (expired(invite, Date.now())) {
			this.handleInviteDelete(invite.code, target);
			return null;
		}
		this.armTimer(invite, target);
		return invite;
	}

	private filterAliveAll(invites: ReadonlyArray<Invite>, target: InstanceHTTPTarget): Array<Invite> {
		const alive: Array<Invite> = [];
		for (const invite of invites) {
			const kept = this.filterAlive(invite, target);
			if (kept !== null) alive.push(kept);
		}
		return alive;
	}

	reset(): void {
		for (const timer of this.expiryTimers.values()) {
			clearTimeout(timer);
		}
		this.expiryTimers = new Map();
		this.inviteSlots = new Map();
		this.pendingRequests = new Map();
		this.channelInviteCache = new Map();
		this.channelFetchStatus = new Map();
		this.guildInviteCache = new Map();
		this.guildFetchStatus = new Map();
		this.currentChannelFetch.clear();
		this.currentGuildFetch.clear();
	}

	private retireChannelFetch(channelId: string): void {
		if (!this.currentChannelFetch.delete(channelId)) return;
		if (this.channelFetchStatus.get(channelId) === 'pending') {
			this.channelFetchStatus = new Map(this.channelFetchStatus).set(channelId, 'idle');
		}
	}

	private retireGuildFetch(guildId: string): void {
		if (!this.currentGuildFetch.delete(guildId)) return;
		if (this.guildFetchStatus.get(guildId) === 'pending') {
			this.guildFetchStatus = new Map(this.guildFetchStatus).set(guildId, 'idle');
		}
	}

	private retireAllListFetches(): void {
		for (const channelId of [...this.currentChannelFetch.keys()]) this.retireChannelFetch(channelId);
		for (const guildId of [...this.currentGuildFetch.keys()]) this.retireGuildFetch(guildId);
	}

	dropFailedInviteSlots(): void {
		const next = new Map(this.inviteSlots);
		for (const [resourceKey, slot] of this.inviteSlots) {
			if (slot.error != null) next.delete(resourceKey);
		}
		if (next.size !== this.inviteSlots.size) this.inviteSlots = next;
	}

	fetchInvite = action(async (code: string, target: InstanceHTTPTarget): Promise<Invite> => {
		const resourceKey = inviteResourceKey(code, target);
		const inflight = this.pendingRequests.get(resourceKey);
		if (inflight) return inflight;
		const cached = this.inviteSlots.get(resourceKey);
		if (cached?.data && !expired(cached.data, Date.now())) return cached.data;
		runInAction(() => {
			this.inviteSlots = new Map(this.inviteSlots).set(resourceKey, {loading: true, error: null, data: null});
		});
		const promise = InviteCommands.fetch(code, target);
		runInAction(() => {
			this.pendingRequests = new Map(this.pendingRequests).set(resourceKey, promise);
		});
		try {
			const fetched = await promise;
			// reset() (account transition) drops the pending entry
			// while this fetch runs, and a post-reset fetch installs
			// its own promise under the same key. A completion that
			// no longer owns the pending entry must not write slots
			// or previews into the reset store, nor delete the
			// newer fetch's pending entry; the caller that asked
			// before the reset still receives its result.
			if (this.pendingRequests.get(resourceKey) !== promise) {
				return fetched;
			}
			runInAction(() => {
				const nextPending = new Map(this.pendingRequests);
				nextPending.delete(resourceKey);
				const alive = this.filterAlive(fetched, target);
				this.rememberPreview(resourceKey, alive);
				this.inviteSlots = new Map(this.inviteSlots).set(resourceKey, {
					loading: false,
					error: null,
					data: alive,
				});
				this.pendingRequests = nextPending;
			});
			if (!this.getInvite(code, target)?.data) {
				throw new Error(`Invite ${code} expired before it could be cached`);
			}
			return fetched;
		} catch (error) {
			if (this.pendingRequests.get(resourceKey) !== promise) {
				throw error;
			}
			runInAction(() => {
				const nextPending = new Map(this.pendingRequests);
				nextPending.delete(resourceKey);
				this.pendingRequests = nextPending;
				const inviteGone = error instanceof HttpError && error.status >= 400 && error.status < 500;
				if (this.previews.has(resourceKey) && !inviteGone) {
					const nextSlots = new Map(this.inviteSlots);
					nextSlots.delete(resourceKey);
					this.inviteSlots = nextSlots;
					return;
				}
				if (this.previews.has(resourceKey)) this.rememberPreview(resourceKey, null);
				this.inviteSlots = new Map(this.inviteSlots).set(resourceKey, {
					loading: false,
					error,
					data: null,
				});
			});
			throw error;
		}
	});

	// Other-side cache reconciliation: settling one kind
	// with an authoritative list contradicts the other
	// kind's settled cache wherever they overlap, and the
	// other tab would keep showing the stale slice because
	// its status stays success. Invites carry their
	// channel (and guild) ids, so the overlap is exact:
	// a channel list replaces that channel's slice of
	// every guild cache (adding the fresh guild invites
	// only to their own guild's cache, and never creating
	// a partial guild list), while a guild list replaces
	// the whole channel cache of each channel it
	// identifies or that previously held this guild's
	// invites, settling those channels as the guild list
	// is complete for them.
	private reconcileGuildCachesFromChannel(channelId: string, alive: Array<Invite>): void {
		const next = new Map<string, Array<Invite>>();
		for (const [guildId, list] of this.guildInviteCache) {
			const kept = list.filter((invite) => invite.channel.id !== channelId);
			const fresh = alive.filter((invite) => isGuildInvite(invite) && invite.guild.id === guildId);
			next.set(guildId, [...kept, ...fresh]);
		}
		this.guildInviteCache = next;
	}

	private reconcileChannelCachesFromGuild(guildId: string, alive: Array<Invite>): void {
		const nextCache = new Map(this.channelInviteCache);
		const nextStatus = new Map(this.channelFetchStatus);
		const channelIds = new Set<string>();
		for (const invite of alive) channelIds.add(invite.channel.id);
		for (const [channelId, list] of this.channelInviteCache) {
			if (list.some((invite) => isGuildInvite(invite) && invite.guild.id === guildId)) {
				channelIds.add(channelId);
			}
		}
		for (const channelId of channelIds) {
			nextCache.set(
				channelId,
				alive.filter((invite) => invite.channel.id === channelId),
			);
			nextStatus.set(channelId, 'success');
		}
		this.channelInviteCache = nextCache;
		this.channelFetchStatus = nextStatus;
	}

	handleChannelInvitesFetchPending = action((channelId: string): number => {
		const requestId = ++this.fetchCounter;
		this.currentChannelFetch.set(channelId, requestId);
		this.channelFetchStatus = new Map(this.channelFetchStatus).set(channelId, 'pending');
		return requestId;
	});
	handleChannelInvitesFetchSuccess = action(
		(channelId: string, requestId: number, invites: Array<Invite>, target: InstanceHTTPTarget): void => {
			if (this.currentChannelFetch.get(channelId) !== requestId) return;
			this.currentChannelFetch.delete(channelId);
			for (const guildId of [...this.currentGuildFetch.keys()]) this.retireGuildFetch(guildId);
			// The fetched list is authoritative: a create or
			// delete during the fetch retired it above, so
			// unioning the old cache back in would only keep
			// invites the server no longer lists.
			const alive = this.filterAliveAll(unionByCode([], invites), target);
			this.channelInviteCache = new Map(this.channelInviteCache).set(channelId, alive);
			this.channelFetchStatus = new Map(this.channelFetchStatus).set(channelId, 'success');
			this.reconcileGuildCachesFromChannel(channelId, alive);
		},
	);
	handleChannelInvitesFetchError = action((channelId: string, requestId: number): void => {
		if (this.currentChannelFetch.get(channelId) !== requestId) return;
		this.currentChannelFetch.delete(channelId);
		this.channelFetchStatus = new Map(this.channelFetchStatus).set(channelId, 'error');
	});
	handleGuildInvitesFetchPending = action((guildId: string): number => {
		const requestId = ++this.fetchCounter;
		this.currentGuildFetch.set(guildId, requestId);
		this.guildFetchStatus = new Map(this.guildFetchStatus).set(guildId, 'pending');
		return requestId;
	});
	handleGuildInvitesFetchSuccess = action(
		(guildId: string, requestId: number, invites: Array<Invite>, target: InstanceHTTPTarget): void => {
			if (this.currentGuildFetch.get(guildId) !== requestId) return;
			this.currentGuildFetch.delete(guildId);
			for (const channelId of [...this.currentChannelFetch.keys()]) this.retireChannelFetch(channelId);
			const alive = this.filterAliveAll(unionByCode([], invites), target);
			this.guildInviteCache = new Map(this.guildInviteCache).set(guildId, alive);
			this.guildFetchStatus = new Map(this.guildFetchStatus).set(guildId, 'success');
			this.reconcileChannelCachesFromGuild(guildId, alive);
		},
	);
	handleGuildInvitesFetchError = action((guildId: string, requestId: number): void => {
		if (this.currentGuildFetch.get(guildId) !== requestId) return;
		this.currentGuildFetch.delete(guildId);
		this.guildFetchStatus = new Map(this.guildFetchStatus).set(guildId, 'error');
	});
	handleInviteCreate = action((invite: Invite, target: InstanceHTTPTarget): void => {
		const alive = this.filterAlive(invite, target);
		if (alive === null) return;
		const channelId = alive.channel.id;
		const channelWasSettled = this.channelFetchStatus.get(channelId) === 'success';
		this.retireChannelFetch(channelId);
		this.channelInviteCache = new Map(this.channelInviteCache).set(
			channelId,
			withInvite(this.channelInviteCache.get(channelId) ?? [], alive),
		);
		// Only an already-fetched list stays settled; a
		// singleton created before any fetch is not the whole
		// list, so leave the scope idle for the tab to fetch.
		this.channelFetchStatus = new Map(this.channelFetchStatus).set(
			channelId,
			channelWasSettled ? 'success' : 'idle',
		);
		if (isGuildInvite(alive)) {
			const guildId = alive.guild.id;
			const guildWasSettled = this.guildFetchStatus.get(guildId) === 'success';
			this.retireGuildFetch(guildId);
			const next = new Map(this.guildInviteCache);
			next.set(guildId, withInvite(this.guildInviteCache.get(guildId) ?? [], alive));
			this.guildInviteCache = next;
			this.guildFetchStatus = new Map(this.guildFetchStatus).set(guildId, guildWasSettled ? 'success' : 'idle');
		}
		this.inviteSlots = new Map(this.inviteSlots).set(inviteResourceKey(alive.code, target), {
			loading: false,
			error: null,
			data: alive,
		});
	});
	handleInviteDelete = action((inviteCode: string, target: InstanceHTTPTarget): void => {
		// Retire in-flight snapshots that may still contain
		// this invite: the scopes caching it, or every list
		// fetch when its scope is not cached yet.
		const channelScopes = [...this.channelInviteCache.entries()]
			.filter(([, list]) => list.some((invite) => invite.code === inviteCode))
			.map(([channelId]) => channelId);
		const guildScopes = [...this.guildInviteCache.entries()]
			.filter(([, list]) => list.some((invite) => invite.code === inviteCode))
			.map(([guildId]) => guildId);
		// A kind with no cached scope is unidentified, so all
		// its in-flight fetches are retired: the invite may
		// sit in a first-load snapshot of either kind.
		if (channelScopes.length === 0) {
			for (const channelId of [...this.currentChannelFetch.keys()]) this.retireChannelFetch(channelId);
		} else {
			for (const channelId of channelScopes) this.retireChannelFetch(channelId);
		}
		if (guildScopes.length === 0) {
			for (const guildId of [...this.currentGuildFetch.keys()]) this.retireGuildFetch(guildId);
		} else {
			for (const guildId of guildScopes) this.retireGuildFetch(guildId);
		}
		this.dropTimer(inviteCode, target);
		const removeFromList = (list: Array<Invite>): Array<Invite> => list.filter((i) => i.code !== inviteCode);
		const nextChannel = new Map<string, Array<Invite>>();
		for (const [channelId, list] of this.channelInviteCache) nextChannel.set(channelId, removeFromList(list));
		const nextGuild = new Map<string, Array<Invite>>();
		for (const [guildId, list] of this.guildInviteCache) nextGuild.set(guildId, removeFromList(list));
		if (this.previews.has(inviteResourceKey(inviteCode, target))) {
			this.rememberPreview(inviteResourceKey(inviteCode, target), null);
		}
		const nextSlots = new Map(this.inviteSlots);
		nextSlots.delete(inviteResourceKey(inviteCode, target));
		this.inviteSlots = nextSlots;
		this.channelInviteCache = nextChannel;
		this.guildInviteCache = nextGuild;
	});
	handleChannelDelete = action((channelId: string, target: InstanceHTTPTarget): void => {
		// No recorded channel->guild link: a guild snapshot in
		// flight may still list this channel's invites.
		this.retireAllListFetches();
		for (const invite of this.channelInviteCache.get(channelId) ?? []) this.dropTimer(invite.code, target);
		const nextCache = new Map(this.channelInviteCache);
		nextCache.delete(channelId);
		const nextStatus = new Map(this.channelFetchStatus);
		nextStatus.delete(channelId);
		this.channelInviteCache = nextCache;
		this.channelFetchStatus = nextStatus;
		// The guild lists hold the same invites; leaving them
		// there keeps a deleted channel's invites listed.
		const nextGuildCache = new Map<string, Array<Invite>>();
		for (const [guildId, list] of this.guildInviteCache) {
			nextGuildCache.set(
				guildId,
				list.filter((invite) => invite.channel.id !== channelId),
			);
		}
		this.guildInviteCache = nextGuildCache;
	});
	handleGuildDelete = action((guildId: string, target: InstanceHTTPTarget): void => {
		this.retireAllListFetches();
		for (const invite of this.guildInviteCache.get(guildId) ?? []) this.dropTimer(invite.code, target);
		const nextCache = new Map(this.guildInviteCache);
		nextCache.delete(guildId);
		const nextStatus = new Map(this.guildFetchStatus);
		nextStatus.delete(guildId);
		this.guildInviteCache = nextCache;
		this.guildFetchStatus = nextStatus;
		const nextChannelCache = new Map<string, Array<Invite>>();
		for (const [channelId, list] of this.channelInviteCache) {
			nextChannelCache.set(
				channelId,
				list.filter((invite) => !(isGuildInvite(invite) && invite.guild.id === guildId)),
			);
		}
		this.channelInviteCache = nextChannelCache;
	});
}

const invites = new Invites();

AccountScopedWork.registerTransition({
	suspend: () => invites.reset(),
	resume: () => {},
	released: () => invites.dropFailedInviteSlots(),
});

subscribeAppStorageScope(invites.reloadPreviews);

export default invites;
