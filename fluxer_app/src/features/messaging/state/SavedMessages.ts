// SPDX-License-Identifier: AGPL-3.0-or-later

import {ResettableStates} from '@app/features/app/state/ResettableStates';
import {Message} from '@app/features/messaging/models/MessagingMessage';
import type {SavedMessageEntry, SavedMessageMissingEntry} from '@app/features/messaging/models/SavedMessageEntry';
import {SAVED_MESSAGES_PAGE_SIZE} from '@fluxer/constants/src/LimitConstants';
import type {Channel} from '@fluxer/schema/src/domains/channel/ChannelSchemas';
import type {Message as WireMessage} from '@fluxer/schema/src/domains/message/MessageResponseSchemas';
import {makeAutoObservable} from 'mobx';

function byIdDescending(a: {id: string}, b: {id: string}): number {
	if (b.id > a.id) return 1;
	if (a.id > b.id) return -1;
	return 0;
}

class SavedMessages {
	savedMessages: Array<Message> = [];
	missingSavedMessages: Array<SavedMessageMissingEntry> = [];
	fetched = false;
	hasMore = true;
	isLoadingMore = false;
	cursor: string | null = null;
	private fetchGeneration = 0;
	// Gateway saves, removals and channel deletes that land
	// while a page is in flight: the page snapshot may predate
	// them, so settling it must neither lose a save nor
	// resurrect a removal (the Bookmarks store's rule).
	private addedWhileLoading: Array<Message> = [];
	private removedWhileLoading = new Set<string>();
	private removedChannelsWhileLoading = new Set<string>();

	constructor() {
		makeAutoObservable(this, {}, {autoBind: true});
	}

	isSaved(messageId: string): boolean {
		return (
			this.savedMessages.some((message) => message.id === messageId) ||
			this.missingSavedMessages.some((entry) => entry.id === messageId)
		);
	}

	getHasMore(): boolean {
		return this.hasMore;
	}

	getIsLoadingMore(): boolean {
		return this.isLoadingMore;
	}

	getCursor(): string | null {
		return this.cursor;
	}

	handleFetchPending(): number {
		this.isLoadingMore = true;
		this.addedWhileLoading = [];
		this.removedWhileLoading.clear();
		this.removedChannelsWhileLoading.clear();
		this.fetchGeneration++;
		return this.fetchGeneration;
	}

	private clearWhileLoading(): void {
		this.addedWhileLoading = [];
		this.removedWhileLoading.clear();
		this.removedChannelsWhileLoading.clear();
	}

	fetchSuccess(requestId: number, entries: ReadonlyArray<SavedMessageEntry>, append: boolean): void {
		if (requestId !== this.fetchGeneration) return;
		const live = entries.filter(
			(entry) =>
				!this.removedWhileLoading.has(entry.messageId) &&
				!this.removedChannelsWhileLoading.has(entry.channelId),
		);
		const available = live
			.filter((entry) => entry.status === 'available' && entry.message)
			.map((entry) => entry.message!);
		const missing = live
			.filter((entry) => entry.status === 'missing_permissions' || entry.message === null)
			.map((entry) => entry.toMissingEntry());
		if (append) {
			const knownMessageIds = new Set(this.savedMessages.map((message) => message.id));
			const knownMissingIds = new Set(this.missingSavedMessages.map((entry) => entry.id));
			this.savedMessages = [
				...this.savedMessages,
				...available.filter((message) => !knownMessageIds.has(message.id)),
			].sort(byIdDescending);
			this.missingSavedMessages = [
				...this.missingSavedMessages,
				...missing.filter((entry) => !knownMissingIds.has(entry.id)),
			];
		} else {
			const addedIds = new Set(this.addedWhileLoading.map((message) => message.id));
			this.savedMessages = [
				...this.addedWhileLoading,
				...available.filter((message) => !addedIds.has(message.id)),
			].sort(byIdDescending);
			this.missingSavedMessages = missing.filter((entry) => !addedIds.has(entry.messageId));
		}
		// Pagination follows the page as served, not the live
		// remainder, or a removal mid-flight would end the list.
		if (entries.length > 0) {
			this.cursor = entries[entries.length - 1].messageId;
		}
		this.hasMore = entries.length === SAVED_MESSAGES_PAGE_SIZE;
		this.isLoadingMore = false;
		this.fetched = true;
		this.clearWhileLoading();
	}

	fetchError(requestId: number, append: boolean): void {
		if (requestId !== this.fetchGeneration) return;
		this.isLoadingMore = false;
		this.clearWhileLoading();
		if (append) return;
		this.reset();
	}

	private reset(): void {
		this.savedMessages = [];
		this.missingSavedMessages = [];
		this.invalidate();
	}

	private invalidate(): void {
		this.clearWhileLoading();
		this.fetched = false;
		this.hasMore = true;
		this.isLoadingMore = false;
		this.cursor = null;
	}

	handleGatewayReady(): void {
		this.invalidate();
		this.fetchGeneration++;
	}

	handleAccountReset(): void {
		this.reset();
		this.fetchGeneration++;
	}

	handleChannelDelete(channel: Channel): void {
		if (this.isLoadingMore) {
			this.removedChannelsWhileLoading.add(channel.id);
			this.addedWhileLoading = this.addedWhileLoading.filter((message) => message.channelId !== channel.id);
		}
		this.savedMessages = this.savedMessages.filter((message) => message.channelId !== channel.id);
		this.missingSavedMessages = this.missingSavedMessages.filter((entry) => entry.channelId !== channel.id);
	}

	handleMessageUpdate(message: WireMessage): void {
		const index = this.savedMessages.findIndex((m) => m.id === message.id);
		if (index === -1) return;
		this.savedMessages = [
			...this.savedMessages.slice(0, index),
			this.savedMessages[index].withUpdates(message),
			...this.savedMessages.slice(index + 1),
		];
	}

	handleMessageDelete(messageId: string): void {
		this.handleMessagesDelete([messageId]);
	}

	handleMessagesDelete(messageIds: ReadonlyArray<string>): void {
		const deleted = new Set(messageIds);
		if (this.isLoadingMore) {
			for (const messageId of deleted) this.removedWhileLoading.add(messageId);
			this.addedWhileLoading = this.addedWhileLoading.filter((message) => !deleted.has(message.id));
		}
		this.savedMessages = this.savedMessages.filter((message) => !deleted.has(message.id));
		this.missingSavedMessages = this.missingSavedMessages.filter((entry) => !deleted.has(entry.id));
	}

	handleMessageCreate(message: WireMessage): void {
		const record = new Message(message, {missingReactions: 'preserve'});
		if (this.isLoadingMore) {
			this.removedWhileLoading.delete(message.id);
			this.addedWhileLoading = [
				record,
				...this.addedWhileLoading.filter((added) => added.id !== message.id),
			];
		}
		this.missingSavedMessages = this.missingSavedMessages.filter((entry) => entry.id !== message.id);
		// Exactly-once: a save already in the list (its page
		// landed first) is replaced, never duplicated.
		this.savedMessages = [record, ...this.savedMessages.filter((saved) => saved.id !== message.id)];
	}

	handleMessageReactionChange(messageId: string): void {
		const index = this.savedMessages.findIndex((m) => m.id === messageId);
		if (index === -1) return;
		this.savedMessages = [
			...this.savedMessages.slice(0, index),
			this.savedMessages[index].withUpdates({}),
			...this.savedMessages.slice(index + 1),
		];
	}
}

const savedMessages = new SavedMessages();
ResettableStates.register(savedMessages, savedMessages.handleAccountReset);
export default savedMessages;
