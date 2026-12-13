// SPDX-License-Identifier: AGPL-3.0-or-later

import {createChildLogger} from '@electron/common/Logger';
import {getConfiguredUserDataPaths} from '@electron/common/UserDataPath';
import {loadStudioProfile} from '@electron/studio/ProfileStore';
import {getStudioSecret} from '@electron/main/StudioSecrets';

const logger = createChildLogger('DiscordBotAdapter');

/**
 * Discord official-Bot adapter: login, guild/channel/member listing,
 * voice join/leave, Mix-audio sending and text messages, all driven
 * from the Fluxer studio tab.
 *
 * Rules:
 * - Official Bot API only (discord.js + @discordjs/voice, which
 *   bundles the DAVE E2EE implementation Discord requires). No
 *   self-bot / user-account token path exists.
 * - The token comes from encrypted storage (StudioSecrets), is used
 *   only for login, and is never logged or returned over IPC.
 * - Every action (login, join, send audio, send message) happens
 *   only on an explicit user click in the UI; nothing auto-joins or
 *   auto-posts. Listing guilds/channels/members is read-only.
 * - A bot cannot see the account owner's friend list or DMs: the
 *   Bot API only exposes guilds the bot was invited to and their
 *   members. The UI states this instead of faking a friend list.
 * - Intents are non-privileged only (Guilds, GuildVoiceStates,
 *   GuildMessages). Privileged intents (GuildMembers, MessageContent)
 *   are NOT requested, so login never fails with "disallowed
 *   intents"; the trade-off is that member lists come from cache /
 *   REST best-effort and message bodies may be empty. The UI says so.
 * - Discord failures are isolated: nothing here touches the Fluxer
 *   call, and every entry point returns {ok:false,error} instead of
 *   throwing across IPC.
 *
 * Audio: the live bus feeds interleaved 48 kHz stereo float32 PCM via
 * `pushDiscordPcm`; it is converted to s16le for @discordjs/voice and
 * only flows while sending is explicitly enabled.
 */

export interface DiscordAdapterStatus {
	readonly connected: boolean;
	readonly error: string | null;
}

export interface DiscordActionResult<T = Record<string, never>> {
	readonly ok: boolean;
	readonly error?: string;
	readonly data?: T;
}

export interface DiscordBotState {
	readonly loggedIn: boolean;
	readonly botTag: string | null;
	readonly voiceGuildId: string | null;
	readonly voiceChannelId: string | null;
	readonly sending: boolean;
	readonly error: string | null;
}

export interface DiscordGuildInfo {
	readonly id: string;
	readonly name: string;
	readonly memberCount: number | null;
}

export interface DiscordChannelInfo {
	readonly id: string;
	readonly name: string;
	readonly kind: 'text' | 'voice' | 'other';
}

export interface DiscordMemberInfo {
	readonly id: string;
	readonly displayName: string;
	readonly bot: boolean;
	readonly voiceChannelId: string | null;
	readonly voiceChannelName: string | null;
	readonly selfMute: boolean;
	readonly selfDeaf: boolean;
}

export interface DiscordMessageInfo {
	readonly id: string;
	readonly author: string;
	readonly content: string;
	readonly createdAt: string;
}

// Minimal structural types for the dynamically imported libraries, so
// the app still builds/runs when the optional packages are absent.
interface CollectionLike<V> {
	values(): IterableIterator<V>;
}
interface ChannelLike {
	id: string;
	name?: string;
	type: number;
	isTextBased?: () => boolean;
	send?: (content: string) => Promise<{id: string}>;
	messages?: {fetch(options: {limit: number}): Promise<CollectionLike<MessageLike>>};
}
interface MessageLike {
	id: string;
	content?: string;
	createdAt?: Date;
	author?: {username?: string; tag?: string};
}
interface MemberLike {
	id: string;
	displayName?: string;
	user?: {username?: string; bot?: boolean};
	voice?: {channelId?: string | null; channel?: {name?: string} | null; selfMute?: boolean; selfDeaf?: boolean};
}
interface GuildLike {
	id: string;
	name: string;
	memberCount?: number;
	voiceAdapterCreator: unknown;
	channels: {
		cache: CollectionLike<ChannelLike>;
		fetch(): Promise<CollectionLike<ChannelLike | null>>;
	};
	members: {
		cache: CollectionLike<MemberLike>;
		fetch(options?: {limit?: number}): Promise<CollectionLike<MemberLike>>;
	};
}
interface ClientLike {
	login(token: string): Promise<string>;
	destroy(): Promise<void>;
	user?: {tag?: string; username?: string} | null;
	guilds: {
		cache: CollectionLike<GuildLike>;
		fetch(id?: string): Promise<GuildLike | CollectionLike<GuildLike>>;
	};
	channels: {fetch(id: string): Promise<ChannelLike | null>};
}
interface VoiceConnectionLike {
	destroy(): void;
	subscribe(player: unknown): unknown;
}
interface AudioPlayerLike {
	play(resource: unknown): void;
	stop(): void;
	pause(): boolean;
	unpause(): boolean;
}

// Guilds (1) + GuildVoiceStates (128) + GuildMessages (512).
// Deliberately no privileged intents (GuildMembers 2, MessageContent
// 32768): requesting them without Developer Portal approval makes
// login fail outright, which is worse than best-effort listings.
const DISCORD_INTENTS = 1 + 128 + 512;
const SEND_MESSAGE_COOLDOWN_MS = 1500;
const MAX_MESSAGE_LENGTH = 2000;

let client: ClientLike | null = null;
let voiceLib: Record<string, unknown> | null = null;
let connection: VoiceConnectionLike | null = null;
let player: AudioPlayerLike | null = null;
let pcmPush: ((chunk: Buffer) => void) | null = null;
let sending = false;
let voiceGuildId: string | null = null;
let voiceChannelId: string | null = null;
let lastError: string | null = null;
let lastMessageAt = 0;

function float32ToS16le(samples: Float32Array): Buffer {
	const buffer = Buffer.alloc(samples.length * 2);
	for (let i = 0; i < samples.length; i++) {
		const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
		buffer.writeInt16LE(Math.round(clamped * 32767), i * 2);
	}
	return buffer;
}

/** Feed live-bus audio (interleaved stereo float32, 48 kHz). No-op unless sending. */
export function pushDiscordPcm(samples: Float32Array): void {
	if (!sending) return;
	pcmPush?.(float32ToS16le(samples));
}

export function getDiscordBotState(): DiscordBotState {
	return {
		loggedIn: client != null,
		botTag: client?.user?.tag ?? client?.user?.username ?? null,
		voiceGuildId,
		voiceChannelId,
		sending,
		error: lastError,
	};
}

function fail<T>(error: unknown): DiscordActionResult<T> {
	const message = error instanceof Error ? error.message : String(error);
	lastError = message.includes('Cannot find')
		? 'Discord連携ライブラリ（discord.js / @discordjs/voice）が含まれていません。'
		: message;
	logger.warn('Discord bot action failed', {message: lastError});
	return {ok: false, error: lastError};
}

function requireClient<T>(): ClientLike | DiscordActionResult<T> {
	if (client == null) return {ok: false, error: 'Botにログインしていません。先に「Botにログイン」を押してください。'};
	return client;
}

function isSnowflake(value: unknown): value is string {
	return typeof value === 'string' && /^\d{17,20}$/.test(value.trim());
}

/** Explicit user action: log the bot in (does not join voice or send anything). */
export async function loginDiscordBot(): Promise<DiscordActionResult<DiscordBotState>> {
	if (client != null) return {ok: true, data: getDiscordBotState()};
	const configured = getConfiguredUserDataPaths();
	if (configured == null) return {ok: false, error: 'データフォルダが未設定です。'};
	const profile = loadStudioProfile(configured.base).profile;
	const token = getStudioSecret(configured.base, profile.discord.tokenSecretName);
	if (token == null) {
		return {ok: false, error: 'Botトークンが未保存か、このPCで復号できません。再入力してください。'};
	}
	try {
		const discordJs = (await import(/* @vite-ignore */ 'discord.js')) as Record<string, unknown>;
		voiceLib = (await import(/* @vite-ignore */ '@discordjs/voice')) as Record<string, unknown>;
		const Client = discordJs.Client as new (options: unknown) => ClientLike;
		const next = new Client({intents: [DISCORD_INTENTS]});
		await next.login(token);
		client = next;
		lastError = null;
		logger.info('Discord bot logged in');
		return {ok: true, data: getDiscordBotState()};
	} catch (error) {
		client = null;
		return fail(error);
	}
}

/** Guilds (servers) the bot has been invited to. Read-only. */
export async function listDiscordGuilds(): Promise<DiscordActionResult<Array<DiscordGuildInfo>>> {
	const active = requireClient<Array<DiscordGuildInfo>>();
	if (!('guilds' in active)) return active;
	try {
		// Refresh from REST so newly invited servers appear without relogin.
		await active.guilds.fetch().catch(() => null);
		const guilds = [...active.guilds.cache.values()].map((guild) => ({
			id: guild.id,
			name: guild.name,
			memberCount: guild.memberCount ?? null,
		}));
		guilds.sort((a, b) => a.name.localeCompare(b.name, 'ja'));
		return {ok: true, data: guilds};
	} catch (error) {
		return fail(error);
	}
}

/** Text/voice channels of one guild. Read-only. */
export async function listDiscordChannels(
	guildId: unknown,
): Promise<DiscordActionResult<Array<DiscordChannelInfo>>> {
	const active = requireClient<Array<DiscordChannelInfo>>();
	if (!('guilds' in active)) return active;
	if (!isSnowflake(guildId)) return {ok: false, error: 'サーバーを選択してください。'};
	try {
		const guild = (await active.guilds.fetch(guildId)) as GuildLike;
		await guild.channels.fetch().catch(() => null);
		const channels: Array<DiscordChannelInfo> = [];
		for (const channel of guild.channels.cache.values()) {
			// discord.js ChannelType: 0 GuildText, 2 GuildVoice, 5 Announcement,
			// 13 StageVoice, 15 Forum. Threads/categories are not action targets.
			const kind = channel.type === 0 || channel.type === 5 ? 'text' : channel.type === 2 || channel.type === 13 ? 'voice' : 'other';
			if (kind === 'other') continue;
			channels.push({id: channel.id, name: channel.name ?? channel.id, kind});
		}
		channels.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name, 'ja'));
		return {ok: true, data: channels};
	} catch (error) {
		return fail(error);
	}
}

/**
 * Guild members with voice state. Best-effort: without the privileged
 * GuildMembers intent the full member list may be incomplete, so the
 * UI labels it as such. This is guild members, never account friends.
 */
export async function listDiscordMembers(
	guildId: unknown,
): Promise<DiscordActionResult<Array<DiscordMemberInfo>>> {
	const active = requireClient<Array<DiscordMemberInfo>>();
	if (!('guilds' in active)) return active;
	if (!isSnowflake(guildId)) return {ok: false, error: 'サーバーを選択してください。'};
	try {
		const guild = (await active.guilds.fetch(guildId)) as GuildLike;
		await guild.members.fetch({limit: 100}).catch(() => null);
		const members = [...guild.members.cache.values()].map((member) => ({
			id: member.id,
			displayName: member.displayName ?? member.user?.username ?? member.id,
			bot: member.user?.bot ?? false,
			voiceChannelId: member.voice?.channelId ?? null,
			voiceChannelName: member.voice?.channel?.name ?? null,
			selfMute: member.voice?.selfMute ?? false,
			selfDeaf: member.voice?.selfDeaf ?? false,
		}));
		members.sort(
			(a, b) =>
				Number(b.voiceChannelId != null) - Number(a.voiceChannelId != null) ||
				a.displayName.localeCompare(b.displayName, 'ja'),
		);
		return {ok: true, data: members};
	} catch (error) {
		return fail(error);
	}
}

/** Explicit user action (UI confirms first): join a voice channel. Does not start sending. */
export async function joinDiscordVoice(
	guildId: unknown,
	channelId: unknown,
): Promise<DiscordActionResult<DiscordBotState>> {
	const active = requireClient<DiscordBotState>();
	if (!('guilds' in active)) return active;
	if (!isSnowflake(guildId) || !isSnowflake(channelId)) {
		return {ok: false, error: 'サーバーとボイスチャンネルを選択してください。'};
	}
	if (voiceLib == null) return {ok: false, error: 'Discord音声ライブラリが読み込まれていません。再ログインしてください。'};
	try {
		leaveDiscordVoice();
		const guild = (await active.guilds.fetch(guildId)) as GuildLike;
		const joinVoiceChannel = voiceLib.joinVoiceChannel as (options: unknown) => VoiceConnectionLike;
		const createAudioPlayer = voiceLib.createAudioPlayer as () => AudioPlayerLike;
		const createAudioResource = voiceLib.createAudioResource as (stream: unknown, options: unknown) => unknown;
		const StreamType = voiceLib.StreamType as {Raw: unknown};
		const {Readable} = await import('node:stream');
		const stream = new Readable({read() {}});
		pcmPush = (chunk) => {
			stream.push(chunk);
		};
		player = createAudioPlayer();
		connection = joinVoiceChannel({
			channelId,
			guildId,
			adapterCreator: guild.voiceAdapterCreator,
			selfDeaf: true,
			selfMute: false,
		});
		connection.subscribe(player);
		player.play(createAudioResource(stream, {inputType: StreamType.Raw}));
		player.pause();
		sending = false;
		voiceGuildId = guildId;
		voiceChannelId = channelId;
		lastError = null;
		logger.info('Discord bot joined voice channel');
		return {ok: true, data: getDiscordBotState()};
	} catch (error) {
		leaveDiscordVoice();
		return fail(error);
	}
}

/** Leave voice (stops sending). Login stays, so listing/actions remain available. */
export function leaveDiscordVoice(): DiscordBotState {
	sending = false;
	pcmPush = null;
	player?.stop();
	player = null;
	connection?.destroy();
	connection = null;
	voiceGuildId = null;
	voiceChannelId = null;
	return getDiscordBotState();
}

/** Explicit user action: start/stop sending Mix (live-bus) audio to the joined channel. */
export function setDiscordSending(enabled: unknown): DiscordActionResult<DiscordBotState> {
	if (connection == null || player == null) {
		return {ok: false, error: 'ボイスチャンネルに参加していません。先に参加してください。'};
	}
	sending = enabled === true;
	if (sending) player.unpause();
	else player.pause();
	return {ok: true, data: getDiscordBotState()};
}

/** Explicit user action (UI confirms first): post a text message as the bot. */
export async function sendDiscordMessage(
	channelId: unknown,
	content: unknown,
): Promise<DiscordActionResult<{messageId: string}>> {
	const active = requireClient<{messageId: string}>();
	if (!('guilds' in active)) return active;
	if (!isSnowflake(channelId)) return {ok: false, error: 'テキストチャンネルを選択してください。'};
	if (typeof content !== 'string' || content.trim() === '') return {ok: false, error: 'メッセージを入力してください。'};
	if (content.length > MAX_MESSAGE_LENGTH) {
		return {ok: false, error: `メッセージは${MAX_MESSAGE_LENGTH}文字までです。`};
	}
	const now = Date.now();
	if (now - lastMessageAt < SEND_MESSAGE_COOLDOWN_MS) {
		return {ok: false, error: '送信間隔が短すぎます。少し待ってから再送してください（レート制限対策）。'};
	}
	try {
		const channel = await active.channels.fetch(channelId);
		if (channel == null || typeof channel.send !== 'function') {
			return {ok: false, error: 'そのチャンネルには投稿できません（テキストチャンネルと権限を確認してください）。'};
		}
		lastMessageAt = now;
		const sent = await channel.send(content);
		lastError = null;
		return {ok: true, data: {messageId: sent.id}};
	} catch (error) {
		return fail(error);
	}
}

/**
 * Recent messages in a text channel. Needs Read Message History
 * permission; bodies may be empty without the privileged
 * MessageContent intent, which we do not request (see header).
 */
export async function listDiscordMessages(
	channelId: unknown,
	limit: unknown,
): Promise<DiscordActionResult<Array<DiscordMessageInfo>>> {
	const active = requireClient<Array<DiscordMessageInfo>>();
	if (!('guilds' in active)) return active;
	if (!isSnowflake(channelId)) return {ok: false, error: 'テキストチャンネルを選択してください。'};
	const capped = Math.max(1, Math.min(50, typeof limit === 'number' && Number.isFinite(limit) ? Math.floor(limit) : 20));
	try {
		const channel = await active.channels.fetch(channelId);
		if (channel == null || channel.messages == null) {
			return {ok: false, error: 'そのチャンネルの履歴は読めません（権限を確認してください）。'};
		}
		const fetched = await channel.messages.fetch({limit: capped});
		const messages = [...fetched.values()].map((message) => ({
			id: message.id,
			author: message.author?.tag ?? message.author?.username ?? '(不明)',
			content: message.content ?? '',
			createdAt: message.createdAt instanceof Date ? message.createdAt.toISOString() : '',
		}));
		messages.reverse();
		return {ok: true, data: messages};
	} catch (error) {
		return fail(error);
	}
}

/**
 * Legacy one-click path (existing UI): login + join the configured
 * voice channel + start sending. Kept so the saved guild/channel IDs
 * keep working; the action panel offers the step-by-step flow.
 */
export async function connectDiscordBot(): Promise<DiscordAdapterStatus> {
	const configured = getConfiguredUserDataPaths();
	if (configured == null) return {connected: false, error: 'データフォルダが未設定です。'};
	const profile = loadStudioProfile(configured.base).profile;
	const {guildId, voiceChannelId} = profile.discord;
	if (guildId == null || voiceChannelId == null) {
		return {connected: false, error: 'サーバーIDとボイスチャンネルIDを入力してください。'};
	}
	const login = await loginDiscordBot();
	if (!login.ok) return {connected: false, error: login.error ?? 'ログインに失敗しました。'};
	const joined = await joinDiscordVoice(guildId, voiceChannelId);
	if (!joined.ok) return {connected: false, error: joined.error ?? '参加に失敗しました。'};
	const started = setDiscordSending(true);
	if (!started.ok) return {connected: false, error: started.error ?? '送信開始に失敗しました。'};
	return {connected: true, error: null};
}

/** Full disconnect: leave voice and log out. Fluxer call is untouched. */
export function disconnectDiscordBot(): void {
	leaveDiscordVoice();
	const active = client;
	client = null;
	if (active != null) void active.destroy().catch(() => null);
}
