// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Main-process mirror of the renderer voice-send gate
 * (fluxer_app StudioSendPolicy). The two constants must move
 * together: Gate 3 wires the fixed / additional / Bus plugin
 * chains inside the minimal configuration (fixed + one
 * additional input + one stereo Bus) through Master OUT, so
 * the main process must not let saved Gate 4 state (Discord
 * send), Master inserts, or hidden extra tracks/buses reach
 * the engine or a destination while those controls are hidden.
 */
export const VOICE_SEND_GATE = 3;

export function isRoutingGateOpen(gate: number = VOICE_SEND_GATE): boolean {
	return gate >= 2;
}

export function isPluginGateOpen(gate: number = VOICE_SEND_GATE): boolean {
	return gate >= 3;
}

export function isDiscordVoiceSendGateOpen(gate: number = VOICE_SEND_GATE): boolean {
	return gate >= 4;
}
