// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Gate 4 Discord send failure state. While Mix sending is on,
 * an engine/Master failure is explicit no-send: the Bot stays
 * connected, no raw microphone is substituted, and recovery
 * resumes the same Master OUT.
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
		return `Mix送信不可（無送信）: 入力デバイスから音声を取得できません。${engine.fixedInputError}`;
	}
	if (engine.running !== true || engine.ready !== true) {
		return `Mix送信不可（無送信）: 音声エンジン／Master OUTが未準備です。${engine.lastError ?? ''}`.trim();
	}
	return null;
}

