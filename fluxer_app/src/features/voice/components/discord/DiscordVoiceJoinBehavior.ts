// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Discord-mode voice activation follows the native Fluxer channel
 * list (ChannelItem + usePendingVoiceConnection):
 *
 * - Primary activation (single click, Enter, Space) joins by default.
 * - The Accessibility "require double click" setting makes primary
 *   activation select only; a double click then joins directly.
 * - The Accessibility "confirm before joining" setting applies to
 *   primary activation and the explicit center join button, but not
 *   to a double click or a context-menu join (both already explicit).
 * - Activating the joined channel only opens/selects it; activating
 *   while a join is in flight never queues a second join.
 */
export type DiscordVoiceGesture = 'primary' | 'double' | 'explicit' | 'context';

export type DiscordVoiceActivation = 'open-joined' | 'wait' | 'select' | 'join' | 'confirm-join';

export interface DiscordVoiceActivationState {
	joined: boolean;
	connecting: boolean;
	requiresDoubleClick: boolean;
	confirmBeforeJoining: boolean;
}

export function resolveDiscordVoiceActivation(
	gesture: DiscordVoiceGesture,
	state: DiscordVoiceActivationState,
): DiscordVoiceActivation {
	if (state.joined) return 'open-joined';
	if (state.connecting) return 'wait';
	if (gesture === 'primary' && state.requiresDoubleClick) return 'select';
	if (gesture === 'double' || gesture === 'context') return 'join';
	return state.confirmBeforeJoining ? 'confirm-join' : 'join';
}

/**
 * Opening a voice channel's in-chat never joins voice.
 * Discord/Fluxer voice channels carry a text chat that is
 * readable/postable from outside the call; the row's chat
 * affordance and context menu select the channel as the
 * chat destination only. Joining stays the row activation /
 * explicit join button above, so opening chat while the Bot
 * is connected elsewhere (or nowhere) moves nothing.
 */
export interface DiscordVoiceChatOpen {
	/** Channel whose in-chat becomes the chat destination. */
	readonly chatChannelId: string;
	/** Always false: opening chat is not a join. */
	readonly joinVoice: false;
	/** True when the Bot is already in this channel (the chat
	 * is then the joined channel's chat, still no re-join). */
	readonly alreadyJoined: boolean;
}

export function resolveDiscordVoiceChatOpen(
	channelId: string,
	joinedVoiceChannelId: string | null,
): DiscordVoiceChatOpen | null {
	if (channelId === '') return null;
	return {
		chatChannelId: channelId,
		joinVoice: false,
		alreadyJoined: joinedVoiceChannelId === channelId,
	};
}
