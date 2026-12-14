// SPDX-License-Identifier: AGPL-3.0-or-later

export const GLOBAL_SHORTCUT_ACTIONS = [
	'voice_toggle_mute',
	'voice_toggle_deafen',
	'voice_push_to_talk',
	'voice_push_to_talk_priority',
	'voice_push_to_mute',
	'voice_priority_vad',
	'voice_toggle_vad',
	'voice_toggle_camera',
	'voice_switch_channel',
	'voice_disconnect',
	'system_open_account_switcher',
	'studio_toggle_mixer',
	'studio_open_settings',
	'studio_toggle_discord_mode',
	'studio_open_discord_settings',
	'studio_mixer_undo',
	'studio_mixer_redo',
] as const;

export type GlobalShortcutAction = (typeof GLOBAL_SHORTCUT_ACTIONS)[number];

export const GLOBAL_SHORTCUT_HOLD_ACTIONS: ReadonlySet<GlobalShortcutAction> = new Set([
	'voice_push_to_talk',
	'voice_push_to_talk_priority',
	'voice_push_to_mute',
	'voice_priority_vad',
]);

export const GLOBAL_SHORTCUT_DEFAULT_DESCRIPTIONS: Readonly<Record<GlobalShortcutAction, string>> = {
	voice_toggle_mute: 'Toggle mute',
	voice_toggle_deafen: 'Toggle deafen',
	voice_push_to_talk: 'Push to talk',
	voice_push_to_talk_priority: 'Push to talk (priority)',
	voice_push_to_mute: 'Push to mute',
	voice_priority_vad: 'Voice activity priority',
	voice_toggle_vad: 'Toggle voice activity',
	voice_toggle_camera: 'Open camera (screen-share picker)',
	voice_switch_channel: 'Switch voice channel',
	voice_disconnect: 'Disconnect from voice',
	system_open_account_switcher: 'Open the account switcher',
	studio_toggle_mixer: 'Toggle mixer',
	studio_open_settings: 'Open studio settings',
	studio_toggle_discord_mode: 'Toggle Discord mode',
	studio_open_discord_settings: 'Open Discord settings',
	studio_mixer_undo: 'Mixer undo',
	studio_mixer_redo: 'Mixer redo',
};

const GLOBAL_SHORTCUT_WINDOW_ACTIONS: ReadonlySet<GlobalShortcutAction> = new Set(['system_open_account_switcher', 'studio_toggle_mixer', 'studio_open_settings', 'studio_toggle_discord_mode', 'studio_open_discord_settings']);

export function globalShortcutEventRevealsWindow(channel: string, payload: unknown): boolean {
	if (channel !== 'global-shortcut-event' || typeof payload !== 'object' || payload === null) return false;
	const event = payload as {action?: unknown; phase?: unknown};
	return (
		event.phase === 'press' && isGlobalShortcutAction(event.action) && GLOBAL_SHORTCUT_WINDOW_ACTIONS.has(event.action)
	);
}

export const GLOBAL_SHORTCUT_DESCRIPTION_MAX_LENGTH = 200;

export function isGlobalShortcutAction(value: unknown): value is GlobalShortcutAction {
	return typeof value === 'string' && (GLOBAL_SHORTCUT_ACTIONS as ReadonlyArray<string>).includes(value);
}
