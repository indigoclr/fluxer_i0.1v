// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {
	discordInviteUrl,
	isPlausibleApplicationId,
	isPlausibleBotToken,
	validateDiscordSetup,
} from './DiscordSetup';
import {defaultStudioProfile} from './Types';
import {applyProToolsSharePreset, classifyWindowsEndpoint, rankEndpointsForProTools} from './WindowsAudio';

describe('Windows endpoint classification', () => {
	it('ranks ASIO loopback and virtual cable above WASAPI loopback', () => {
		const ranked = rankEndpointsForProTools([
			{id: 'a', name: 'Stereo Mix (Realtek Audio)', channels: 2},
			{id: 'b', name: 'CABLE Output (VB-Audio Virtual Cable)', channels: 2},
			{id: 'c', name: 'Loopback 1-2 (RME Fireface UCX)', channels: 2},
			{id: 'd', name: 'Microphone (USB)', channels: 1},
		]);
		expect(ranked.map((e) => e.id)).toEqual(['c', 'b', 'a', 'd']);
		expect(ranked[0]?.hearsExclusiveDaw).toBe(true);
		expect(ranked[2]?.hearsExclusiveDaw).toBe(false);
	});

	it('classifies Focusrite loopback as ASIO loopback', () => {
		const endpoint = classifyWindowsEndpoint({id: 'x', name: 'Loopback 1-2 (Focusrite USB Audio)', channels: 2});
		expect(endpoint.kind).toBe('asio-loopback');
		expect(endpoint.stereo).toBe(true);
	});
});

describe('Pro Tools Share preset', () => {
	it('routes DAW share to live/discord and never to the voice call', () => {
		const endpoint = classifyWindowsEndpoint({id: 'c', name: 'Loopback 1-2 (RME Fireface UCX)', channels: 2});
		const profile = applyProToolsSharePreset(defaultStudioProfile(), endpoint);
		expect(profile.dawShare.deviceId).toBe('c');
		expect(profile.dawShare.inputKind).toBe('asio-loopback');
		expect(profile.sources.find((s) => s.id === 'daw-share')?.name).toBe('Pro Tools Share');
		expect(profile.routes.some((r) => r.fromId === 'daw-share' && r.toId === 'fluxer-voice')).toBe(false);
		expect(profile.routes.find((r) => r.id === 'route-live-discord')?.enabled).toBe(true);
		// Idempotent
		const again = applyProToolsSharePreset(profile, endpoint);
		expect(again.routes).toHaveLength(profile.routes.length);
	});
});

describe('Discord setup', () => {
	it('builds a minimal-permission invite URL', () => {
		const url = discordInviteUrl('123456789012345678');
		expect(url).toContain('client_id=123456789012345678');
		expect(url).toContain('permissions=3146752');
		expect(url).toContain('scope=bot');
	});

	it('validates ids and token shape', () => {
		expect(isPlausibleApplicationId('123456789012345678')).toBe(true);
		expect(isPlausibleApplicationId('abc')).toBe(false);
		expect(isPlausibleBotToken(`${'A'.repeat(24)}.${'b'.repeat(6)}.${'c'.repeat(38)}`)).toBe(true);
		expect(isPlausibleBotToken('not-a-token')).toBe(false);
	});

	it('reports missing setup pieces', () => {
		const result = validateDiscordSetup({hasToken: false, applicationId: null, guildId: null, voiceChannelId: null});
		expect(result.ready).toBe(false);
		expect(result.problems.length).toBeGreaterThanOrEqual(3);
		const ok = validateDiscordSetup({
			hasToken: true,
			applicationId: '123456789012345678',
			guildId: '123456789012345678',
			voiceChannelId: '123456789012345678',
		});
		expect(ok.ready).toBe(true);
	});
});
