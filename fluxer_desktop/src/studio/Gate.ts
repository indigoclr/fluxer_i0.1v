// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Main-process mirror of the renderer voice-send gate
 * (fluxer_app StudioSendPolicy). The two constants must move
 * together: Gate 5 keeps the Gate 4 Discord voice send from
 * the same Master OUT as the Fluxer send, inside the minimal
 * configuration (fixed + one additional input + one stereo
 * Bus). Master inserts and hidden extra tracks/buses must
 * still not reach the engine or a destination.
 */
export const VOICE_SEND_GATE = 5;

export function isRoutingGateOpen(gate: number = VOICE_SEND_GATE): boolean {
	return gate >= 2;
}

export function isPluginGateOpen(gate: number = VOICE_SEND_GATE): boolean {
	return gate >= 3;
}

export function isDiscordVoiceSendGateOpen(gate: number = VOICE_SEND_GATE): boolean {
	return gate >= 4;
}

export function isShareGateOpen(gate: number = VOICE_SEND_GATE): boolean {
	return gate >= 5;
}
