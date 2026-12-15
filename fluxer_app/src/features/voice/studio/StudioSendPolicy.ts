// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Which signal may be sent to the call, as a pure decision.
 *
 * The standard Fluxer microphone path is abolished as a send
 * path: permission/device/UI state flows one-way into the
 * studio Master, and the single Master OUT stereo track is
 * the only send. The standard mic may publish only in the
 * explicit bypass fallback, which the user deliberately turns
 * on (visible in the call bar, off by default, reset on
 * disconnect) — never silently when the engine/Master is
 * unavailable, PCM does not arrive, or nothing is routed to
 * Master. Those states resolve to `bypass-required`: no send
 * at all, shown to the user, until Master recovers or the
 * user chooses bypass.
 */
export type StudioSendMode = 'master' | 'bypass' | 'bypass-required' | 'inactive';

export interface StudioSendPolicyInput {
	/** A call/share wants a voice send. */
	readonly wanted: boolean;
	/** Engine PCM arrived and the Master track can be the send. */
	readonly masterReady: boolean;
	/** The user deliberately enabled the bypass fallback. */
	readonly bypassEnabled: boolean;
}

export function resolveStudioSendMode(input: StudioSendPolicyInput): StudioSendMode {
	if (!input.wanted) return 'inactive';
	if (input.bypassEnabled) return 'bypass';
	if (input.masterReady) return 'master';
	return 'bypass-required';
}

/** The standard mic may publish only in explicit bypass. */
export function standardMicMayPublish(mode: StudioSendMode): boolean {
	return mode === 'bypass';
}
