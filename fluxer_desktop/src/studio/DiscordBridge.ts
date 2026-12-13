// SPDX-License-Identifier: AGPL-3.0-or-later

import type {DiscordBridgeConfig} from '@electron/studio/Types';

/**
 * Discord Bot bridge: one-way DAW Share / live-bus audio into a Discord
 * voice channel through an official bot account.
 *
 * Rules that are not negotiable:
 * - Official Bot API only. A user-account token (self-bot) is refused.
 * - The bot joins and sends only on explicit user action.
 * - The token is never stored in the studio profile or logs; it is read
 *   from the OS credential store (or a passphrase-encrypted backup) by
 *   secret name at connect time. On another computer that store will not
 *   decrypt, and the user is asked to re-enter it.
 * - Fluxer and Discord sends are independent: either can stop or drop
 *   without affecting the other.
 * - Voice transport must support DAVE E2EE (required by Discord since
 *   2026-03); adapters that cannot are rejected at connect time.
 */

export type DiscordBridgeStatus = 'disconnected' | 'connecting' | 'connected' | 'joining' | 'sending' | 'error';

export interface DiscordBridgeState {
	readonly status: DiscordBridgeStatus;
	readonly guildId: string | null;
	readonly voiceChannelId: string | null;
	readonly error: string | null;
}

export interface DiscordVoiceAdapter {
	/** Must be true: DAVE E2EE is mandatory for Discord voice. */
	readonly supportsDave: boolean;
	connect(token: string): Promise<void>;
	joinVoiceChannel(guildId: string, voiceChannelId: string): Promise<void>;
	/** Sends interleaved stereo float32 at 48 kHz. */
	sendAudio(buffer: Float32Array): void;
	leaveVoiceChannel(): Promise<void>;
	disconnect(): Promise<void>;
	onDisconnect(listener: (reason: string) => void): void;
}

export interface SecretStore {
	readSecret(name: string): Promise<string | null>;
}

export class DiscordBridge {
	private readonly adapter: DiscordVoiceAdapter;
	private readonly secrets: SecretStore;
	private state: DiscordBridgeState = {status: 'disconnected', guildId: null, voiceChannelId: null, error: null};
	private readonly listeners = new Set<(state: DiscordBridgeState) => void>();

	public constructor(adapter: DiscordVoiceAdapter, secrets: SecretStore) {
		this.adapter = adapter;
		this.secrets = secrets;
		adapter.onDisconnect((reason) => {
			this.setState({status: 'error', guildId: null, voiceChannelId: null, error: reason});
		});
	}

	public getState(): DiscordBridgeState {
		return this.state;
	}

	public onStateChange(listener: (state: DiscordBridgeState) => void): void {
		this.listeners.add(listener);
	}

	public async connectAndJoin(config: DiscordBridgeConfig): Promise<void> {
		if (!this.adapter.supportsDave) {
			throw new Error('Discord voice adapter does not support DAVE E2EE; refusing to connect');
		}
		if (config.guildId == null || config.voiceChannelId == null) {
			throw new Error('Choose a Discord server and voice channel first');
		}
		const token = await this.secrets.readSecret(config.tokenSecretName);
		if (token == null || token.trim() === '') {
			this.setState({
				status: 'error',
				guildId: null,
				voiceChannelId: null,
				error: 'No Discord bot token found on this computer. Enter it again to reconnect.',
			});
			throw new Error('Discord bot token is not available on this computer');
		}
		this.setState({status: 'connecting', guildId: config.guildId, voiceChannelId: config.voiceChannelId, error: null});
		try {
			await this.adapter.connect(token);
			this.setState({...this.state, status: 'joining'});
			await this.adapter.joinVoiceChannel(config.guildId, config.voiceChannelId);
			this.setState({...this.state, status: 'sending', error: null});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.setState({status: 'error', guildId: null, voiceChannelId: null, error: message});
			throw error;
		}
	}

	/** No-op unless sending, so a dropped Discord side never breaks Fluxer. */
	public sendAudio(buffer: Float32Array): void {
		if (this.state.status !== 'sending') return;
		this.adapter.sendAudio(buffer);
	}

	public async disconnect(): Promise<void> {
		try {
			await this.adapter.leaveVoiceChannel();
		} finally {
			await this.adapter.disconnect();
			this.setState({status: 'disconnected', guildId: null, voiceChannelId: null, error: null});
		}
	}

	private setState(state: DiscordBridgeState): void {
		this.state = state;
		for (const listener of this.listeners) listener(state);
	}
}

/** Permissions the bot needs in the target voice channel. */
export const DISCORD_REQUIRED_PERMISSIONS = ['Connect', 'Speak'] as const;

export function missingDiscordPermissions(granted: ReadonlyArray<string>): Array<string> {
	return DISCORD_REQUIRED_PERMISSIONS.filter((permission) => !granted.includes(permission));
}
