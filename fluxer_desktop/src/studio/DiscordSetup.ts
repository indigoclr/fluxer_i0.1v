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
 * Least-privilege invite presets (see DiscordCapabilities.ts):
 * basic = view/send/history/connect/speak; moderation and management
 * add only the powers the action panel uses. Administrator is never
 * requested.
 */
export const DISCORD_BOT_PERMISSIONS = Number(discordPresetPermissions('basic'));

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
	if (input.guildId == null || input.guildId === '') problems.push('サーバーIDが未入力です。');
	else if (!isPlausibleGuildOrChannelId(input.guildId)) problems.push('サーバーIDの形式が正しくありません。');
	if (input.voiceChannelId == null || input.voiceChannelId === '') problems.push('ボイスチャンネルIDが未入力です。');
	else if (!isPlausibleGuildOrChannelId(input.voiceChannelId)) {
		problems.push('ボイスチャンネルIDの形式が正しくありません。');
	}
	return {problems, ready: problems.length === 0};
}

export const DISCORD_SETUP_GUIDE_JA: ReadonlyArray<string> = [
	'Discord Developer Portal で New Application を作成します。',
	'Bot タブで Add Bot し、Reset Token でトークンを発行してコピーします。',
	'この画面にトークンを貼り付けます（暗号化してポータブルフォルダ内に保存され、平文では残りません）。',
	'Application ID を入力すると招待URLが生成されます。ブラウザで開いて、対象サーバーへBotを招待します（基本権限はチャンネル表示・メッセージ送信／履歴表示・接続・発言のみ。モデレーション／管理操作を使う場合は招待プリセットで必要権限だけ追加できます。管理者権限は要求しません）。',
	'Discordの設定で開発者モードをONにし、サーバーとボイスチャンネルを右クリックしてIDをコピーし、ここに入力します。',
	'「Botにログイン」すると招待済みサーバー／チャンネル／メンバー／ロールが一覧表示され、ボイス参加・音声送受信・メッセージ・モデレーション・チャンネル管理・DMをこの画面から操作できます。Botはアカウントのフレンド一覧や自分のDM・グループDMは扱えません（見えるのは招待されたサーバーとそのメンバーだけです）。',
];
