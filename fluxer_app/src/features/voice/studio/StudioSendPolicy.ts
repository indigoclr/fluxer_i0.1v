// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Voice-send gate and the single seam between the temporary
 * Gate 0 foundation and the confirmed redesign.
 *
 * Gate 0 restores the standard Fluxer microphone as the only
 * Fluxer voice send so join / disconnect / reconnect / device
 * switching / peer playback stand on the standard lifecycle.
 * This is a temporary foundation, not a failure bypass: in the
 * final design an engine/plugin failure is no-send plus an
 * explicit display, never a raw-microphone fallback.
 *
 * Gate 1 replaces this seam: the fixed track feeds the
 * stereo Master OUT as the single Fluxer voice send. Gate 2
 * adds the one stereo additional-input track and one stereo
 * Bus (fixed send + Master/Bus/OFF output) inside that same
 * Master OUT. Gate 3 wires the fixed / additional / Bus
 * plugin chains inside that same Master OUT. Gate 4 sends
 * that same Master OUT to Discord voice as well (plus the
 * designated-output direct audio share, never screen-share
 * direct audio). Gate 5 is the combined screen / region /
 * audio-share acceptance on that same graph: share audio
 * stays direct (never through Master or PTT), one direct
 * track only, and the same output chosen on the additional
 * input is suppressed while it sounds direct. Until a later gate is actually wired, its
 * controls are not displayed at all (not greyed out): every
 * visible control in a build must work in that build. The
 * current UI appearance is preserved for everything that is
 * displayed, and later gates restore the same appearance when
 * their wiring lands.
 */
export const VOICE_SEND_GATE = 5;

export type StudioSendMode = 'standard' | 'master' | 'unavailable' | 'inactive';

export interface StudioSendPolicyInput {
	/** A call/share wants a voice send. */
	readonly wanted: boolean;
	/** Engine PCM arrived and the Master track can be the send. */
	readonly masterReady: boolean;
	/** Test seam; production always uses VOICE_SEND_GATE. */
	readonly gate?: number;
}

export function resolveStudioSendMode(input: StudioSendPolicyInput): StudioSendMode {
	if (!input.wanted) return 'inactive';
	const gate = input.gate ?? VOICE_SEND_GATE;
	if (gate <= 0) return 'standard';
	return input.masterReady ? 'master' : 'unavailable';
}

/** The standard mic may publish only as the Gate 0 foundation. */
export function standardMicMayPublish(mode: StudioSendMode): boolean {
	return mode === 'standard';
}

/**
 * Display scope by gate. A predicate returning false means the
 * entry point, menu item, settings section/search entry and
 * shortcut entry are omitted entirely.
 *
 * - Gate 0: standard call lifecycle/send/receive, screen share
 *   and the existing direct audio-share path. No mixer,
 *   routing, plugin, Master or Discord-send controls.
 * - Gate 1: fixed-track mixer surface only.
 * - Gate 2: additional-input / stereo-Bus routing surface.
 * - Gate 3: plugin invocation/editing and settings mixer.
 * - Gate 4: Discord voice send from the same Master OUT.
 * - Gate 5: screen/region/audio-share combined acceptance;
 *   the direct audio-share path itself is already wired in
 *   Gate 0 and therefore remains visible.
 */
export function isStudioMixerUiVisible(gate: number = VOICE_SEND_GATE): boolean {
	return gate >= 1;
}

export function isStudioRoutingUiVisible(gate: number = VOICE_SEND_GATE): boolean {
	return gate >= 2;
}

export function isStudioPluginUiVisible(gate: number = VOICE_SEND_GATE): boolean {
	return gate >= 3;
}

export function isDiscordVoiceSendUiVisible(gate: number = VOICE_SEND_GATE): boolean {
	return gate >= 4;
}

export function isDirectAudioShareUiVisible(gate: number = VOICE_SEND_GATE): boolean {
	return gate >= 0;
}

/**
 * The standard input-volume slider is not wired to the Gate 0
 * raw standard send. It returns only when it operates the
 * fixed track (Gate 1), so Gate 0 does not display it.
 */
export function isStandardInputVolumeUiVisible(gate: number = VOICE_SEND_GATE): boolean {
	return gate >= 1;
}

/**
 * Voice-activity threshold controls have no wired gate in the
 * redesign (the fixed track's iGATE is the later gate). They
 * stay hidden until a design actually wires them.
 */
export function isVoiceActivityThresholdUiVisible(): boolean {
	return false;
}

export function isStudioSettingsSectionVisible(sectionId: string, gate: number = VOICE_SEND_GATE): boolean {
	switch (sectionId) {
		case 'studio-mixer-inputs':
			return isStudioRoutingUiVisible(gate);
		case 'studio-vst3':
		case 'studio-mixer':
			return isStudioPluginUiVisible(gate);
		case 'studio-tracks':
			return isStudioMixerUiVisible(gate);
		case 'studio-test':
			// Manual activity overrides are not a user function in
			// any accepted gate; do not display them.
			return false;
		default:
			return true;
	}
}

const MIXER_KEYBIND_ACTIONS = new Set([
	'studio_toggle_mixer',
	'studio_mixer_undo',
	'studio_mixer_redo',
	'studio_mixer_track_rename',
	'studio_mixer_close',
	'studio_mixer_reset_control',
	'studio_mixer_meter',
]);

// Assign-scope / Solo Safe need the Gate 2 routing surface
// (more than the fixed track); they are not displayed in Gate 1
// even though the fixed-track mixer itself is.
const ROUTING_KEYBIND_ACTIONS = new Set([
	'studio_mixer_assign_scope',
	'studio_mixer_solo_safe',
]);

// The minimal configuration has a fixed track order
// (fixed / additional / Bus / Master); track move is not a
// usable function in any redesign gate and is never displayed.
// Priority push-to-talk likewise has no priority effect wired
// (prioritySpeakerHeld has no consumer; it only behaves as a
// second plain PTT), so it is not displayed or assignable.
// Saved assignments for both are preserved and keep working
// as before; only the display/assignment surface is hidden.
const NEVER_VISIBLE_KEYBIND_ACTIONS = new Set(['studio_mixer_track_move', 'voice_push_to_talk_priority']);

const PLUGIN_KEYBIND_ACTIONS = new Set([
	'studio_mixer_insert_bypass',
	'studio_mixer_insert_deactivate',
	'studio_mixer_insert_remove',
	'studio_mixer_insert_open',
	'studio_mixer_insert_reorder',
]);

export function isKeybindActionVisible(action: string, gate: number = VOICE_SEND_GATE): boolean {
	if (NEVER_VISIBLE_KEYBIND_ACTIONS.has(action)) return false;
	if (PLUGIN_KEYBIND_ACTIONS.has(action)) return isStudioPluginUiVisible(gate);
	if (ROUTING_KEYBIND_ACTIONS.has(action)) return isStudioRoutingUiVisible(gate);
	if (MIXER_KEYBIND_ACTIONS.has(action)) return isStudioMixerUiVisible(gate);
	return true;
}
