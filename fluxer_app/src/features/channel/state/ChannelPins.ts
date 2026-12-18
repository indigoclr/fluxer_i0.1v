// SPDX-License-Identifier: AGPL-3.0-or-later

import {ResettableStates} from '@app/features/app/state/ResettableStates';
import {Message} from '@app/features/messaging/models/MessagingMessage';
import type {Channel} from '@fluxer/schema/src/domains/channel/ChannelSchemas';
import type {Message as WireMessage} from '@fluxer/schema/src/domains/message/MessageResponseSchemas';
import {makeAutoObservable} from 'mobx';

interface ChannelPinEntry {
	message: Message;
	pinnedAt: string;
}

interface ChannelPinState {
	fetched: boolean;
	hasMore: boolean;
	isLoading: boolean;
	lastPinTimestamp?: string | null;
	error?: string | null;
}

class ChannelPins {
	private channelPins: Record<string, Array<ChannelPinEntry>> = {};
	private channelState: Record<string, ChannelPinState> = {};
	// Fetch ownership: only the latest request issued for a
	// channel may settle it. The counter never rewinds, so a
	// request id issued before a reset can never collide with
	// one issued after it.
	private fetchCounter = 0;
	private currentFetch: Record<string, number> = {};
	// Messages deleted while a page for their channel is in
	// flight: the page snapshot may predate the deletion, so
	// settling it must not resurrect the pin (the SavedMessages
	// store's rule). A pins update invalidates the fetch
	// outright, but a plain message deletion does not.
	private removedWhileLoading = new Map<string, Set<string>>();

	constructor() {
		makeAutoObservable(this, {}, {autoBind: true});
	}

	isFetched(channelId: string): boolean {
		return this.channelState[channelId]?.fetched ?? false;
	}

	getPins(channelId: string): ReadonlyArray<ChannelPinEntry> {
		return this.channelPins[channelId] ?? [];
	}

	getHasMore(channelId: string): boolean {
		return this.channelState[channelId]?.hasMore ?? true;
	}

	getIsLoading(channelId: string): boolean {
		return this.channelState[channelId]?.isLoading ?? false;
	}

	getOldestPinnedAt(channelId: string): string | undefined {
		const pins = this.channelPins[channelId];
		if (!pins || pins.length === 0) {
			return undefined;
		}
		return pins[pins.length - 1]?.pinnedAt;
	}

	handleFetchPending(channelId: string): number {
		const requestId = ++this.fetchCounter;
		this.currentFetch = {...this.currentFetch, [channelId]: requestId};
		this.removedWhileLoading.delete(channelId);
		const state = this.channelState[channelId] ?? this.createDefaultState();
		this.channelState = {
			...this.channelState,
			[channelId]: {...state, isLoading: true, error: null},
		};
		return requestId;
	}

	private invalidateFetch(channelId: string): void {
		const {[channelId]: _dropped, ...remaining} = this.currentFetch;
		this.currentFetch = remaining;
		this.removedWhileLoading.delete(channelId);
	}

	handleChannelPinsFetchSuccess(
		channelId: string,
		requestId: number,
		pins: ReadonlyArray<{
			message: WireMessage;
			pinned_at: string;
		}>,
		hasMore: boolean,
		append: boolean,
	): void {
		// A pins update, channel delete or newer fetch since
		// this request was issued owns the channel now: the
		// stale page must neither replace the fresh list nor
		// resurrect a cleared one. Append is the caller's
		// stated intent, never inferred from flags a racing
		// invalidation may have flipped.
		if (this.currentFetch[channelId] !== requestId) return;
		const removed = this.removedWhileLoading.get(channelId);
		this.invalidateFetch(channelId);
		const existingPins = this.channelPins[channelId] ?? [];
		const livePins = removed ? pins.filter(({message}) => !removed.has(message.id)) : pins;
		const newPins = livePins.map(({message, pinned_at}) => ({
			message: new Message(message, {missingReactions: 'preserve'}),
			pinnedAt: pinned_at ?? message.timestamp ?? new Date().toISOString(),
		}));
		const knownIds = new Set(existingPins.map((pin) => pin.message.id));
		this.channelPins = {
			...this.channelPins,
			[channelId]: append
				? [...existingPins, ...newPins.filter((pin) => !knownIds.has(pin.message.id))]
				: newPins,
		};
		this.channelState = {
			...this.channelState,
			[channelId]: {
				fetched: true,
				hasMore,
				isLoading: false,
				lastPinTimestamp: pins.at(0)?.pinned_at ?? this.channelState[channelId]?.lastPinTimestamp ?? null,
				error: null,
			},
		};
	}

	handleChannelPinsFetchError(channelId: string, requestId: number): void {
		if (this.currentFetch[channelId] !== requestId) return;
		this.invalidateFetch(channelId);
		const state = this.channelState[channelId] ?? this.createDefaultState();
		this.channelState = {
			...this.channelState,
			[channelId]: {...state, isLoading: false, hasMore: false, fetched: true, error: 'fetch_error'},
		};
	}

	handleGatewayReady(): void {
		this.channelPins = {};
		this.channelState = {};
		this.currentFetch = {};
		this.removedWhileLoading.clear();
	}

	handleChannelDelete(channel: Channel): void {
		this.invalidateFetch(channel.id);
		const {[channel.id]: _, ...remainingChannels} = this.channelPins;
		const {[channel.id]: __, ...remainingState} = this.channelState;
		this.channelPins = remainingChannels;
		this.channelState = remainingState;
	}

	handleChannelPinsUpdate(channelId: string, lastPinTimestamp: string | null): void {
		this.invalidateFetch(channelId);
		this.channelState = {
			...this.channelState,
			[channelId]: {
				fetched: false,
				hasMore: true,
				isLoading: false,
				lastPinTimestamp,
			},
		};
		this.channelPins = {
			...this.channelPins,
			[channelId]: [],
		};
	}

	handleMessageUpdate(message: WireMessage): void {
		const channelId = message.channel_id;
		const existingPins = this.channelPins[channelId] ?? [];
		const existingIndex = existingPins.findIndex((pin) => pin.message.id === message.id);
		if (existingIndex === -1 && !('flags' in message && message.pinned)) {
			return;
		}
		let updatedPins: Array<ChannelPinEntry>;
		if (existingIndex !== -1) {
			if ('flags' in message && !message.pinned) {
				updatedPins = [...existingPins.slice(0, existingIndex), ...existingPins.slice(existingIndex + 1)];
			} else {
				updatedPins = [
					...existingPins.slice(0, existingIndex),
					{
						...existingPins[existingIndex],
						message: existingPins[existingIndex].message.withUpdates(message),
					},
					...existingPins.slice(existingIndex + 1),
				];
			}
		} else {
			updatedPins = [
				{
					message: new Message(message, {missingReactions: 'preserve'}),
					pinnedAt: this.channelState[channelId]?.lastPinTimestamp ?? new Date().toISOString(),
				},
				...existingPins,
			];
		}
		this.channelPins = {
			...this.channelPins,
			[channelId]: updatedPins,
		};
	}

	handleMessageDelete(channelId: string, messageId: string): void {
		this.handleMessagesDelete(channelId, [messageId]);
	}

	handleMessagesDelete(channelId: string, messageIds: ReadonlyArray<string>): void {
		if (this.currentFetch[channelId] !== undefined) {
			const removed = this.removedWhileLoading.get(channelId) ?? new Set<string>();
			for (const messageId of messageIds) removed.add(messageId);
			this.removedWhileLoading.set(channelId, removed);
		}
		const existingPins = this.channelPins[channelId] ?? [];
		const deleted = new Set(messageIds);
		if (!existingPins.some((pin) => deleted.has(pin.message.id))) {
			return;
		}
		this.channelPins = {
			...this.channelPins,
			[channelId]: existingPins.filter((pin) => !deleted.has(pin.message.id)),
		};
	}

	private touchMessageInChannel(channelId: string, messageId: string): void {
		const existingPins = this.channelPins[channelId] ?? [];
		const existingIndex = existingPins.findIndex((pin) => pin.message.id === messageId);
		if (existingIndex === -1) {
			return;
		}
		this.channelPins = {
			...this.channelPins,
			[channelId]: [
				...existingPins.slice(0, existingIndex),
				{...existingPins[existingIndex], message: existingPins[existingIndex].message.withUpdates({})},
				...existingPins.slice(existingIndex + 1),
			],
		};
	}

	handleMessageReactionAdd(channelId: string, messageId: string): void {
		this.touchMessageInChannel(channelId, messageId);
	}

	handleMessageReactionRemove(channelId: string, messageId: string): void {
		this.touchMessageInChannel(channelId, messageId);
	}

	handleMessageReactionRemoveAll(channelId: string, messageId: string): void {
		this.touchMessageInChannel(channelId, messageId);
	}

	handleMessageReactionRemoveEmoji(channelId: string, messageId: string): void {
		this.touchMessageInChannel(channelId, messageId);
	}

	private createDefaultState(): ChannelPinState {
		return {
			fetched: false,
			hasMore: true,
			isLoading: false,
			lastPinTimestamp: undefined,
			error: null,
		};
	}
}

const channelPins = new ChannelPins();
ResettableStates.register(channelPins, channelPins.handleGatewayReady);
export default channelPins;
