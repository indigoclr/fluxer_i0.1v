// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Gate 4 Discord send failure state. While Mix sending is on,
 * a fixed-input/Master failure is explicit Master OUT
 * no-send (engine gate, screen-independent): the Bot stays
 * connected, no raw microphone is substituted, the separate
 * designated-output direct audio share keeps flowing, and
 * recovery resumes the Master portion of the same send.
 */
interface DiscordEngineStatusLike {
	running?: boolean;
	ready?: boolean;
	lastError?: string | null;
	fixedInputError?: string | null;
}

/** Explicit no-send text while Discord sending lacks Master OUT. */
export function discordSendUnavailableText(
	sending: boolean,
	engine: DiscordEngineStatusLike | null | undefined,
): string | null {
	if (!sending || engine == null) return null;
	if (engine.fixedInputError) {
		return `Master無送信（直接音声共有のみ）: 入力デバイスから音声を取得できません。${engine.fixedInputError}`;
	}
	if (engine.running !== true || engine.ready !== true) {
		return `Mix送信不可（無送信）: 音声エンジン／Master OUTが未準備です。${engine.lastError ?? ''}`.trim();
	}
	return null;
}


export interface DiscordSendGateLike {
	/** Self mute / self deafen / push-to-mute (shared Master gate). */
	overallMuted?: boolean;
	/** Fluxer server/permission mute or deafen (effective mute). */
	effectiveMute?: boolean;
	serverMute?: boolean;
	serverDeaf?: boolean;
	/** Microphone explicitly disabled latch. */
	explicitMuted?: boolean;
	/** PTT active and not held. */
	pushToTalkGated?: boolean;
	/** Discord-side Bot server/self mute: Discord discards audio. */
	botServerMute?: boolean;
	botSelfMute?: boolean;
}

/**
 * Why the Master OUT portion is not reaching Discord even though
 * Mix sending is on (or the Bot is joined but Discord-side muted):
 * the single post-Master gate (overall/effective/explicit mute,
 * PTT) or a Discord server mute closed it. Shown on the Discord
 * surface so a silent send never looks like it is flowing. The
 * designated-output direct audio share is a separate path.
 */
export function discordSendGateClosedText(
	sending: boolean,
	gate: DiscordSendGateLike | null | undefined,
): string | null {
	if (gate == null) return null;
	if (gate.botServerMute) {
		return 'Master無送信: BotがDiscord側でサーバーミュートされています。Discord側で解除してください（直接音声共有のみ流れます）。';
	}
	if (gate.botSelfMute) {
		return 'Master無送信: Botが自己ミュート状態です。再度参加し直してください（直接音声共有のみ流れます）。';
	}
	if (!sending) return null;
	if (gate.serverMute) return 'Master無送信（直接音声共有のみ）: サーバーミュート／権限ミュート中です。';
	if (gate.serverDeaf) return 'Master無送信（直接音声共有のみ）: サーバースピーカーミュート中です。';
	if (gate.overallMuted || gate.effectiveMute || gate.explicitMuted) {
		return 'Master無送信（直接音声共有のみ）: 全体ミュート中です。ミュートを解除すると同じ送信で再開します。';
	}
	if (gate.pushToTalkGated) {
		return 'Master無送信（直接音声共有のみ）: プッシュ・トゥ・トーク待機中です。キーを押している間だけ送信されます。';
	}
	return null;
}
