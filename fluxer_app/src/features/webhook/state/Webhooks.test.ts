// SPDX-License-Identifier: AGPL-3.0-or-later
import {beforeEach, describe, expect, it, vi} from 'vitest';

vi.mock('@app/features/app/state/ResettableStates', () => ({ResettableStates: {register: vi.fn()}}));
vi.mock('@app/features/webhook/models/Webhook', () => ({
	Webhook: class {
		id: string;
		guildId: string;
		channelId: string;
		constructor(webhook: {id: string; guild_id: string; channel_id: string}) {
			this.id = webhook.id;
			this.guildId = webhook.guild_id;
			this.channelId = webhook.channel_id;
		}
	},
}));

import Webhooks from './Webhooks';

function wire(id: string, channelId = 'c1', guildId = 'g1'): never {
	return {id, channel_id: channelId, guild_id: guildId} as never;
}
function channelIds(channelId = 'c1'): Array<string> {
	return (Webhooks.getChannelWebhooks(channelId) ?? []).map((webhook) => webhook.id);
}
function guildIds(guildId = 'g1'): Array<string> {
	return Webhooks.getGuildWebhooks(guildId).map((webhook) => webhook.id);
}

describe('Webhooks fetch ownership', () => {
	beforeEach(() => Webhooks.reset());

	it('a fetch issued before WEBHOOKS_UPDATE cannot resurrect the cleared channel', () => {
		const stale = Webhooks.handleChannelWebhooksFetchPending('c1', 'g1');
		Webhooks.handleWebhooksUpdate('g1', 'c1');
		Webhooks.handleChannelWebhooksFetchSuccess('c1', 'g1', stale, [wire('w1')]);
		expect(channelIds()).toEqual([]);
		expect(Webhooks.getChannelFetchStatus('c1')).toBe('idle');
	});

	it('a webhook created during a channel fetch survives, and the scope refetches', () => {
		const stale = Webhooks.handleChannelWebhooksFetchPending('c1', 'g1');
		Webhooks.handleWebhookCreate(wire('w2'));
		// The singleton is not the whole list: not settled.
		expect(Webhooks.getChannelFetchStatus('c1')).toBe('idle');
		Webhooks.handleChannelWebhooksFetchSuccess('c1', 'g1', stale, [wire('w1')]);
		expect(channelIds()).toEqual(['w2']);
		const fresh = Webhooks.handleChannelWebhooksFetchPending('c1', 'g1');
		Webhooks.handleChannelWebhooksFetchSuccess('c1', 'g1', fresh, [wire('w1'), wire('w2')]);
		expect(channelIds()).toEqual(['w1', 'w2']);
		expect(Webhooks.getChannelFetchStatus('c1')).toBe('success');
	});

	it('deleting an unloaded webhook retires in-flight snapshots that may contain it', () => {
		const stale = Webhooks.handleGuildWebhooksFetchPending('g1');
		Webhooks.handleWebhookDelete('w1', null, null);
		Webhooks.handleGuildWebhooksFetchSuccess('g1', stale, [wire('w1')]);
		expect(guildIds()).toEqual([]);
		expect(Webhooks.getGuildFetchStatus('g1')).toBe('idle');
	});

	it('a guild fetch settling retires an older channel fetch and settles its channel', () => {
		const staleChannel = Webhooks.handleChannelWebhooksFetchPending('c1', 'g1');
		const guild = Webhooks.handleGuildWebhooksFetchPending('g1');
		Webhooks.handleGuildWebhooksFetchSuccess('g1', guild, [wire('w1')]);
		Webhooks.handleChannelWebhooksFetchSuccess('c1', 'g1', staleChannel, [wire('w0')]);
		expect(channelIds()).toEqual(['w1']);
		expect(Webhooks.getChannelFetchStatus('c1')).toBe('success');
	});

	it('a channel deleted during a guild fetch is not resurrected by it', () => {
		const seed = Webhooks.handleChannelWebhooksFetchPending('c1', 'g1');
		Webhooks.handleChannelWebhooksFetchSuccess('c1', 'g1', seed, [wire('w1')]);
		const stale = Webhooks.handleGuildWebhooksFetchPending('g1');
		Webhooks.handleChannelDelete('c1');
		Webhooks.handleGuildWebhooksFetchSuccess('g1', stale, [wire('w1')]);
		expect(guildIds()).toEqual([]);
		expect(Webhooks.getGuildFetchStatus('g1')).toBe('idle');
	});

	it('a fetch issued before reset neither writes nor collides with the next id', () => {
		const stale = Webhooks.handleChannelWebhooksFetchPending('c1', 'g1');
		Webhooks.reset();
		const fresh = Webhooks.handleChannelWebhooksFetchPending('c1', 'g1');
		expect(fresh).not.toBe(stale);
		Webhooks.handleChannelWebhooksFetchSuccess('c1', 'g1', stale, [wire('w9')]);
		expect(channelIds()).toEqual([]);
		Webhooks.handleChannelWebhooksFetchError('c1', stale);
		expect(Webhooks.getChannelFetchStatus('c1')).toBe('pending');
		Webhooks.handleChannelWebhooksFetchSuccess('c1', 'g1', fresh, [wire('w1')]);
		expect(channelIds()).toEqual(['w1']);
	});
});
