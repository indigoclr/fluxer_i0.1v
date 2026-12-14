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
