// SPDX-License-Identifier: AGPL-3.0-or-later

import {createChildLogger} from '@electron/common/Logger';
import {getConfiguredUserDataPaths} from '@electron/common/UserDataPath';
import {loadStudioProfile} from '@electron/studio/ProfileStore';
import {getStudioSecret} from '@electron/main/StudioSecrets';

const logger = createChildLogger('DiscordBotAdapter');

/**
 * Discord official-Bot voice adapter.
 *
 * Uses discord.js + @discordjs/voice (which bundles the DAVE E2EE
 * implementation Discord now requires) via dynamic import, so the app
 * still runs when the optional packages are absent — the settings UI
 * then reports the missing dependency instead of crashing. The token
 * comes from encrypted storage (StudioSecrets) and is never logged.
 *
 * Audio: the live bus feeds interleaved 48 kHz stereo float32 PCM via
 * `pushPcm`; it is converted to s16le for @discordjs/voice. Sending is
 * independent from the Fluxer call: a Discord failure never touches it.
 */

interface VoiceConnectionLike {
	destroy(): void;
	subscribe(player: unknown): unknown;
}
interface AudioPlayerLike {
	play(resource: unknown): void;
	stop(): void;
}

let connection: VoiceConnectionLike | null = null;
let player: AudioPlayerLike | null = null;
let pcmPush: ((chunk: Buffer) => void) | null = null;

export interface DiscordAdapterStatus {
	readonly connected: boolean;
	readonly error: string | null;
}

function float32ToS16le(samples: Float32Array): Buffer {
	const buffer = Buffer.alloc(samples.length * 2);
	for (let i = 0; i < samples.length; i++) {
		const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
		buffer.writeInt16LE(Math.round(clamped * 32767), i * 2);
	}
	return buffer;
}

/** Feed live-bus audio (interleaved stereo float32, 48 kHz). No-op when disconnected. */
export function pushDiscordPcm(samples: Float32Array): void {
	pcmPush?.(float32ToS16le(samples));
}

export async function connectDiscordBot(): Promise<DiscordAdapterStatus> {
	const configured = getConfiguredUserDataPaths();
	if (configured == null) return {connected: false, error: 'データフォルダが未設定です。'};
	const profile = loadStudioProfile(configured.base).profile;
	const {guildId, voiceChannelId, tokenSecretName} = profile.discord;
	if (guildId == null || voiceChannelId == null) {
		return {connected: false, error: 'サーバーIDとボイスチャンネルIDを入力してください。'};
	}
	const token = getStudioSecret(configured.base, tokenSecretName);
	if (token == null) {
		return {connected: false, error: 'Botトークンが未保存か、このPCで復号できません。再入力してください。'};
	}
	try {
		// Optional dependencies; resolved at runtime in packaged builds.
		const discordJs = (await import(/* @vite-ignore */ 'discord.js')) as Record<string, unknown>;
		const voice = (await import(/* @vite-ignore */ '@discordjs/voice')) as Record<string, unknown>;
		const Client = discordJs.Client as new (options: unknown) => {
			login(token: string): Promise<string>;
			guilds: {fetch(id: string): Promise<{voiceAdapterCreator: unknown}>};
			destroy(): Promise<void>;
		};
		const client = new Client({intents: [1, 128]}); // Guilds + GuildVoiceStates
		await client.login(token);
		const guild = await client.guilds.fetch(guildId);
		const joinVoiceChannel = voice.joinVoiceChannel as (options: unknown) => VoiceConnectionLike;
		const createAudioPlayer = voice.createAudioPlayer as () => AudioPlayerLike;
		const createAudioResource = voice.createAudioResource as (stream: unknown, options: unknown) => unknown;
		const StreamType = voice.StreamType as {Raw: unknown};
		const {Readable} = await import('node:stream');
		const stream = new Readable({read() {}});
		pcmPush = (chunk) => {
			stream.push(chunk);
		};
		player = createAudioPlayer();
		connection = joinVoiceChannel({
			channelId: voiceChannelId,
			guildId,
			adapterCreator: guild.voiceAdapterCreator,
			selfDeaf: true,
			selfMute: false,
		});
		connection.subscribe(player);
		player.play(createAudioResource(stream, {inputType: StreamType.Raw}));
		logger.info('Discord bot connected to voice channel');
		return {connected: true, error: null};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		logger.warn('Discord bot connection failed', {message});
		disconnectDiscordBot();
		return {
			connected: false,
			error: message.includes('Cannot find')
				? 'Discord連携ライブラリ（discord.js / @discordjs/voice）が含まれていません。'
				: `接続に失敗しました: ${message}`,
		};
	}
}

export function disconnectDiscordBot(): void {
	pcmPush = null;
	player?.stop();
	player = null;
	connection?.destroy();
	connection = null;
}
