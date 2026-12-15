// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * DM / group call leave sequence.
 *
 * Disconnect must always be reached: the stop-ringing HTTP
 * request is fired first (so the server still hears it) but
 * never awaited before disconnecting, and the wait for it
 * afterwards is bounded. A hanging stop-ringing request can
 * therefore never trap the user in the call.
 */
export const STOP_RINGING_LEAVE_TIMEOUT_MS = 3_000;

export interface LeaveCallSequenceDeps {
	/** Stop-ringing request, or null when nobody is ringing. */
	stopRinging: (() => Promise<void>) | null;
	/** Local voice disconnect; always invoked. */
	disconnect: () => void;
	timeoutMs?: number;
	onStopRingingError?: (error: unknown) => void;
}

export async function runLeaveCallSequence(deps: LeaveCallSequenceDeps): Promise<void> {
	let stopRinging: Promise<void> | null = null;
	if (deps.stopRinging != null) {
		try {
			stopRinging = deps.stopRinging().catch((error: unknown) => {
				deps.onStopRingingError?.(error);
			});
		} catch (error) {
			deps.onStopRingingError?.(error);
		}
	}
	deps.disconnect();
	if (stopRinging == null) return;
	const timeoutMs = deps.timeoutMs ?? STOP_RINGING_LEAVE_TIMEOUT_MS;
	let timer: ReturnType<typeof setTimeout> | null = null;
	try {
		await Promise.race([
			stopRinging,
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, timeoutMs);
			}),
		]);
	} finally {
		if (timer != null) clearTimeout(timer);
	}
}
