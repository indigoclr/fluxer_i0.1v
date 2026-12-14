// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Discord Bot setup helpers: the user creates a bot application in the
 * Discord Developer Portal and pastes its token into the studio
 * settings. The token is stored encrypted (see StudioSecrets.ts) and
 * never written to the profile or logs. This module only validates
 * shapes and builds the invite URL; it never sees a real token beyond
 * the format check the caller performs before saving.
 */

import {
	discordPresetPermissions,
	type DiscordInvitePreset,
} from './DiscordCapabilities';

/**
 * Fixed invisible presence (offline display, no activity). This is a
 * product rule, NOT a user setting: there is deliberately no profile
 * field or UI toggle for it. Gateway events, REST actions and voice
 * all keep working while invisible.
 */
export const DISCORD_FIXED_PRESENCE = {status: 'invisible', activities: []} as const;

export function discordInviteUrl(applicationId: string, preset: DiscordInvitePreset = 'basic'): string {
	const params = new URLSearchParams({
		client_id: applicationId.trim(),
		permissions: discordPresetPermissions(preset).toString(),
		scope: 'bot',
	});
	return `https://discord.com/oauth2/authorize?${params.toString()}`;
}

export function isPlausibleApplicationId(value: string): boolean {
	return /^\d{17,20}$/.test(value.trim());
}

export function isPlausibleGuildOrChannelId(value: string): boolean {
	return /^\d{17,20}$/.test(value.trim());
}

/**
 * Loose bot-token shape check (three dot-separated base64url segments).
 * Deliberately permissive: Discord may change the format, and a false
 * rejection is worse than letting the login attempt fail with a clear
 * error. The value is never logged.
 */
export function isPlausibleBotToken(value: string): boolean {
	const token = value.trim();
	if (token.length < 50 || token.length > 120) return false;
	const parts = token.split('.');
	return parts.length === 3 && parts.every((part) => /^[A-Za-z0-9_-]+$/.test(part));
}

export interface DiscordSetupProblems {
	readonly problems: ReadonlyArray<string>;
	readonly ready: boolean;
}

export function validateDiscordSetup(input: {
	readonly hasToken: boolean;
	readonly applicationId: string | null;
	readonly guildId: string | null;
	readonly voiceChannelId: string | null;
}): DiscordSetupProblems {
	const problems: Array<string> = [];
	if (!input.hasToken) problems.push('Botトークンが未入力です。');
	if (input.applicationId != null && input.applicationId !== '' && !isPlausibleApplicationId(input.applicationId)) {
		problems.push('Application ID の形式が正しくありません（17〜20桁の数字）。');
	}
	// Token-only operation: guild/channel IDs are optional (legacy
	// direct-join only); validate their shape only when provided.
	if (input.guildId != null && input.guildId !== '' && !isPlausibleGuildOrChannelId(input.guildId)) {
		problems.push('サーバーIDの形式が正しくありません。');
	}
	if (
		input.voiceChannelId != null &&
		input.voiceChannelId !== '' &&
		!isPlausibleGuildOrChannelId(input.voiceChannelId)
	) {
		problems.push('ボイスチャンネルIDの形式が正しくありません。');
	}
	return {problems, ready: problems.length === 0};
}
