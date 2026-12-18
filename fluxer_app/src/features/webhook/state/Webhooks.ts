// SPDX-License-Identifier: AGPL-3.0-or-later

import {ResettableStates} from '@app/features/app/state/ResettableStates';
import {Webhook} from '@app/features/webhook/models/Webhook';
import type {Webhook as WireWebhook} from '@fluxer/schema/src/domains/webhook/WebhookSchemas';
import {makeAutoObservable} from 'mobx';

type FetchStatus = 'idle' | 'pending' | 'success' | 'error';

class Webhooks {
	webhooks: Map<string, Webhook> = new Map();
	channelWebhooks: Map<string, Array<string>> = new Map();
	channelGuildMap: Map<string, string> = new Map();
	channelFetchStatus: Map<string, FetchStatus> = new Map();
	guildFetchStatus: Map<string, FetchStatus> = new Map();
	// Fetch ownership: only the latest request issued for a
	// channel or guild may settle it, and a mutation (create,
	// delete, WEBHOOKS_UPDATE, channel/guild delete) retires
	// any in-flight snapshot that may predate it, resetting
	// the scope to idle so an open tab refetches instead of
	// trusting a resurrected or truncated list. The counter
	// never rewinds, so ids cannot collide across a reset.
	private fetchCounter = 0;
	private currentChannelFetch = new Map<string, number>();
	private currentGuildFetch = new Map<string, number>();
	private channelFetchGuild = new Map<string, string>();

	constructor() {
		makeAutoObservable(this, {}, {autoBind: true});
	}

	getWebhook(webhookId: string): Webhook | null {
		return this.webhooks.get(webhookId) ?? null;
	}

	getChannelWebhooks(channelId: string): Array<Webhook> | null {
		const ids = this.channelWebhooks.get(channelId);
		if (!ids) return null;
		return ids.map((id) => this.webhooks.get(id)).filter((record): record is Webhook => record != null);
	}

	getGuildWebhooks(guildId: string): Array<Webhook> {
		return Array.from(this.webhooks.values()).filter((webhook) => webhook.guildId === guildId);
	}

	getChannelFetchStatus(channelId: string): FetchStatus {
		return this.channelFetchStatus.get(channelId) ?? 'idle';
	}

	getGuildFetchStatus(guildId: string): FetchStatus {
		return this.guildFetchStatus.get(guildId) ?? 'idle';
	}

	private invalidateChannelFetch(channelId: string): void {
		this.currentChannelFetch.delete(channelId);
		this.channelFetchGuild.delete(channelId);
	}

	private invalidateGuildFetch(guildId: string): void {
		this.currentGuildFetch.delete(guildId);
	}

	// A mutation in one channel also retires the guild fetch,
	// whose snapshot spans that channel.
	private invalidateOverlappingFetches(channelId: string, guildId: string | null): void {
		this.invalidateChannelFetch(channelId);
		if (guildId) this.invalidateGuildFetch(guildId);
	}

	private invalidateAllFetches(): void {
		this.currentChannelFetch.clear();
		this.currentGuildFetch.clear();
		this.channelFetchGuild.clear();
		const resetPending = (statuses: Map<string, FetchStatus>): Map<string, FetchStatus> => {
			const next = new Map(statuses);
			for (const [id, status] of next) {
				if (status === 'pending') next.set(id, 'idle');
			}
			return next;
		};
		this.channelFetchStatus = resetPending(this.channelFetchStatus);
		this.guildFetchStatus = resetPending(this.guildFetchStatus);
	}

	handleChannelWebhooksFetchPending(channelId: string, guildId: string): number {
		const requestId = ++this.fetchCounter;
		this.currentChannelFetch.set(channelId, requestId);
		this.channelFetchGuild.set(channelId, guildId);
		this.channelFetchStatus = new Map(this.channelFetchStatus).set(channelId, 'pending');
		return requestId;
	}

	handleChannelWebhooksFetchSuccess(
		channelId: string,
		guildId: string,
		requestId: number,
		webhooks: Array<WireWebhook>,
	): void {
		if (this.currentChannelFetch.get(channelId) !== requestId) return;
		this.invalidateChannelFetch(channelId);
		// This fresher channel list retires a guild snapshot
		// still in flight, which could otherwise revert it.
		this.invalidateGuildFetch(guildId);
		const records = webhooks.map((webhook) => new Webhook(webhook));
		const recordIds = records.map((record) => record.id);
		const nextWebhooks = new Map(this.webhooks);
		const previousIds = this.channelWebhooks.get(channelId) ?? [];
		for (const id of previousIds) {
			const record = nextWebhooks.get(id);
			if (record?.channelId === channelId) {
				nextWebhooks.delete(id);
			}
		}
		for (const record of records) {
			nextWebhooks.set(record.id, record);
		}
		this.webhooks = nextWebhooks;
		this.channelWebhooks = new Map(this.channelWebhooks).set(channelId, recordIds);
		this.channelGuildMap = new Map(this.channelGuildMap).set(channelId, guildId);
		this.channelFetchStatus = new Map(this.channelFetchStatus).set(channelId, 'success');
		this.guildFetchStatus = new Map(this.guildFetchStatus).set(guildId, 'idle');
	}

	handleChannelWebhooksFetchError(channelId: string, requestId: number): void {
		if (this.currentChannelFetch.get(channelId) !== requestId) return;
		this.invalidateChannelFetch(channelId);
		this.channelFetchStatus = new Map(this.channelFetchStatus).set(channelId, 'error');
	}

	handleGuildWebhooksFetchPending(guildId: string): number {
		const requestId = ++this.fetchCounter;
		this.currentGuildFetch.set(guildId, requestId);
		this.guildFetchStatus = new Map(this.guildFetchStatus).set(guildId, 'pending');
		return requestId;
	}

	handleGuildWebhooksFetchSuccess(guildId: string, requestId: number, webhooks: Array<WireWebhook>): void {
		if (this.currentGuildFetch.get(guildId) !== requestId) return;
		this.invalidateGuildFetch(guildId);
		// Channel fetches for this guild still in flight may
		// hold snapshots older than this guild list; retire
		// them and let the guild list settle their channels.
		const retiredChannels: Array<string> = [];
		for (const [channelId, fetchGuildId] of this.channelFetchGuild) {
			if (fetchGuildId === guildId) retiredChannels.push(channelId);
		}
		for (const channelId of retiredChannels) this.invalidateChannelFetch(channelId);
		const records = webhooks.map((webhook) => new Webhook(webhook));
		const newWebhookIds = new Set(records.map((record) => record.id));
		const channelBuckets = new Map<string, Array<string>>();
		for (const record of records) {
			const existing = channelBuckets.get(record.channelId);
			if (existing) {
				existing.push(record.id);
			} else {
				channelBuckets.set(record.channelId, [record.id]);
			}
		}
		const nextWebhooks = new Map(this.webhooks);
		const nextChannelWebhooks = new Map(this.channelWebhooks);
		const nextChannelGuildMap = new Map(this.channelGuildMap);
		const nextChannelFetchStatus = new Map(this.channelFetchStatus);
		for (const [id, record] of nextWebhooks) {
			if (record.guildId === guildId && !newWebhookIds.has(id)) {
				nextWebhooks.delete(id);
			}
		}
		for (const record of records) {
			nextWebhooks.set(record.id, record);
		}
		for (const [channelId, ids] of channelBuckets) {
			nextChannelWebhooks.set(channelId, ids);
			nextChannelGuildMap.set(channelId, guildId);
			nextChannelFetchStatus.set(channelId, 'success');
		}
		const channelEntries = Array.from(nextChannelWebhooks.entries());
		for (const [channelId, ids] of channelEntries) {
			if (channelBuckets.has(channelId)) {
				continue;
			}
			if (nextChannelGuildMap.get(channelId) !== guildId) {
				continue;
			}
			const filtered = ids.filter((id) => {
				const record = nextWebhooks.get(id);
				return record?.guildId === guildId && record.channelId === channelId;
			});
			if (filtered.length === 0) {
				nextChannelWebhooks.set(channelId, []);
				nextChannelFetchStatus.set(channelId, 'success');
			} else {
				nextChannelWebhooks.set(channelId, filtered);
				nextChannelFetchStatus.set(channelId, 'success');
			}
		}
		for (const channelId of retiredChannels) {
			if (!nextChannelWebhooks.has(channelId)) {
				nextChannelWebhooks.set(channelId, []);
			}
			nextChannelGuildMap.set(channelId, guildId);
			nextChannelFetchStatus.set(channelId, 'success');
		}
		this.webhooks = nextWebhooks;
		this.channelWebhooks = nextChannelWebhooks;
		this.channelGuildMap = nextChannelGuildMap;
		this.channelFetchStatus = nextChannelFetchStatus;
		this.guildFetchStatus = new Map(this.guildFetchStatus).set(guildId, 'success');
	}

	handleGuildWebhooksFetchError(guildId: string, requestId: number): void {
		if (this.currentGuildFetch.get(guildId) !== requestId) return;
		this.invalidateGuildFetch(guildId);
		this.guildFetchStatus = new Map(this.guildFetchStatus).set(guildId, 'error');
	}

	handleWebhookCreate(webhook: WireWebhook): void {
		const record = new Webhook(webhook);
		this.invalidateOverlappingFetches(record.channelId, record.guildId);
		this.webhooks = new Map(this.webhooks).set(record.id, record);
		const channelWebhooks = this.channelWebhooks.get(record.channelId) ?? [];
		this.channelWebhooks = new Map(this.channelWebhooks).set(
			record.channelId,
			channelWebhooks.includes(record.id) ? channelWebhooks : [...channelWebhooks, record.id],
		);
		this.channelGuildMap = new Map(this.channelGuildMap).set(record.channelId, record.guildId);
		// Only a channel list that was already fetched stays
		// settled; otherwise this singleton is not the whole
		// list, so leave the scope idle for the tab to fetch.
		const channelStatus = this.channelFetchStatus.get(record.channelId);
		this.channelFetchStatus = new Map(this.channelFetchStatus).set(
			record.channelId,
			channelStatus === 'success' ? 'success' : 'idle',
		);
		this.guildFetchStatus = new Map(this.guildFetchStatus).set(record.guildId, 'idle');
	}

	handleWebhookDelete(webhookId: string, channelId: string | null, guildId: string | null): void {
		const nextWebhooks = new Map(this.webhooks);
		const record = nextWebhooks.get(webhookId);
		if (!record) {
			// Scope unknown: any in-flight snapshot may still
			// contain the deleted webhook, so retire them all.
			this.invalidateAllFetches();
			return;
		}
		nextWebhooks.delete(webhookId);
		const actualChannelId = channelId ?? record.channelId;
		this.invalidateOverlappingFetches(actualChannelId, guildId ?? record.guildId);
		const nextChannelWebhooks = new Map(this.channelWebhooks);
		const channelList = nextChannelWebhooks.get(actualChannelId);
		if (channelList) {
			nextChannelWebhooks.set(
				actualChannelId,
				channelList.filter((id) => id !== webhookId),
			);
		}
		const nextGuildFetchStatus = new Map(this.guildFetchStatus);
		if (guildId ?? record.guildId) {
			nextGuildFetchStatus.set(guildId ?? record.guildId, 'idle');
		}
		const nextChannelFetchStatus = new Map(this.channelFetchStatus);
		nextChannelFetchStatus.set(actualChannelId, 'idle');
		this.webhooks = nextWebhooks;
		this.channelWebhooks = nextChannelWebhooks;
		this.guildFetchStatus = nextGuildFetchStatus;
		this.channelFetchStatus = nextChannelFetchStatus;
	}

	handleWebhooksUpdate(guildId: string, channelId: string): void {
		this.invalidateOverlappingFetches(channelId, guildId);
		const nextWebhooks = new Map(this.webhooks);
		for (const [id, record] of nextWebhooks) {
			if (record.guildId === guildId && record.channelId === channelId) {
				nextWebhooks.delete(id);
			}
		}
		const nextChannelWebhooks = new Map(this.channelWebhooks);
		nextChannelWebhooks.delete(channelId);
		this.webhooks = nextWebhooks;
		this.channelWebhooks = nextChannelWebhooks;
		this.channelGuildMap = new Map(this.channelGuildMap).set(channelId, guildId);
		this.channelFetchStatus = new Map(this.channelFetchStatus).set(channelId, 'idle');
		this.guildFetchStatus = new Map(this.guildFetchStatus).set(guildId, 'idle');
	}

	handleChannelDelete(channelId: string): void {
		const guildId = this.channelGuildMap.get(channelId) ?? this.channelFetchGuild.get(channelId);
		this.invalidateOverlappingFetches(channelId, guildId ?? null);
		if (guildId == null) {
			// Guild unknown: a first-load guild snapshot may
			// still contain this channel's webhooks.
			for (const fetchGuildId of [...this.currentGuildFetch.keys()]) {
				this.invalidateGuildFetch(fetchGuildId);
				if (this.guildFetchStatus.get(fetchGuildId) === 'pending') {
					this.guildFetchStatus = new Map(this.guildFetchStatus).set(fetchGuildId, 'idle');
				}
			}
		}
		const nextWebhooks = new Map(this.webhooks);
		for (const [id, record] of nextWebhooks) {
			if (record.channelId === channelId) {
				nextWebhooks.delete(id);
			}
		}
		const nextChannelWebhooks = new Map(this.channelWebhooks);
		nextChannelWebhooks.delete(channelId);
		const nextChannelGuildMap = new Map(this.channelGuildMap);
		nextChannelGuildMap.delete(channelId);
		const nextChannelFetchStatus = new Map(this.channelFetchStatus);
		nextChannelFetchStatus.delete(channelId);
		this.webhooks = nextWebhooks;
		this.channelWebhooks = nextChannelWebhooks;
		this.channelGuildMap = nextChannelGuildMap;
		this.channelFetchStatus = nextChannelFetchStatus;
		if (guildId != null) {
			this.guildFetchStatus = new Map(this.guildFetchStatus).set(guildId, 'idle');
		}
	}

	handleGuildDelete(guildId: string): void {
		this.invalidateGuildFetch(guildId);
		const retiredChannels: Array<string> = [];
		for (const [channelId, fetchGuildId] of this.channelFetchGuild) {
			if (fetchGuildId === guildId) retiredChannels.push(channelId);
		}
		for (const channelId of retiredChannels) this.invalidateChannelFetch(channelId);
		const nextWebhooks = new Map(this.webhooks);
		for (const [id, record] of nextWebhooks) {
			if (record.guildId === guildId) {
				nextWebhooks.delete(id);
			}
		}
		const nextChannelWebhooks = new Map(this.channelWebhooks);
		const nextChannelGuildMap = new Map(this.channelGuildMap);
		const nextChannelFetchStatus = new Map(this.channelFetchStatus);
		for (const [channelId, guild] of nextChannelGuildMap) {
			if (guild === guildId) {
				nextChannelWebhooks.delete(channelId);
				nextChannelGuildMap.delete(channelId);
				nextChannelFetchStatus.delete(channelId);
			}
		}
		for (const channelId of retiredChannels) {
			nextChannelWebhooks.delete(channelId);
			nextChannelGuildMap.delete(channelId);
			nextChannelFetchStatus.delete(channelId);
		}
		const nextGuildFetchStatus = new Map(this.guildFetchStatus);
		nextGuildFetchStatus.delete(guildId);
		this.webhooks = nextWebhooks;
		this.channelWebhooks = nextChannelWebhooks;
		this.channelGuildMap = nextChannelGuildMap;
		this.channelFetchStatus = nextChannelFetchStatus;
		this.guildFetchStatus = nextGuildFetchStatus;
	}

	reset(): void {
		this.webhooks = new Map();
		this.channelWebhooks = new Map();
		this.channelGuildMap = new Map();
		this.channelFetchStatus = new Map();
		this.guildFetchStatus = new Map();
		this.currentChannelFetch.clear();
		this.currentGuildFetch.clear();
		this.channelFetchGuild.clear();
	}
}

const webhooks = new Webhooks();

ResettableStates.register(webhooks, () => webhooks.reset());

export default webhooks;
