// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Signal -> meter-display proof counters, per mixer surface
 * ('settings' embedded bank vs 'call' mixer panel). One counter
 * per hop so a dead meter names its broken hop instead of
 * reading as generic silence:
 *
 *   levelsReceived   main pushed a levels payload to this
 *                    surface's strip bank (onLevels callback)
 *   levelsInvalid    payload failed publishMixerLevels validation
 *   pushAccepted     a StripMeter on this surface accepted a
 *                    pushed frame while visible
 *   pollAccepted     accepted from the slow status-poll snapshot
 *                    (fallback only; never proof of the push path)
 *   droppedInvisible frames refused by the visibility gate
 *                    (expected while stored/off-screen/minimized)
 *   framesRendered   rAF draw frames executed while visible
 *
 * Received > 0 with pushAccepted = 0 means the gate/subscription
 * is stuck; pushAccepted > 0 with framesRendered = 0 means the
 * draw loop is stuck; all zero while visible means main never
 * pushed (activity metersVisible / engine meterFps upstream).
 * Counters are cumulative for the renderer session and never
 * reset by visibility changes, so before/after readings around
 * opening a surface are comparable. Readout lives only in the
 * 音声デバッグ popup (2026-12-18 user instruction: proof labels
 * off the active mixer/settings surfaces); counting stays here.
 */

export type MixerMeterSurface = 'settings' | 'call';

export interface MixerMeterProofCounters {
	levelsReceived: number;
	levelsInvalid: number;
	pushAccepted: number;
	pollAccepted: number;
	droppedInvisible: number;
	framesRendered: number;
	lastReceivedAtMs: number | null;
	lastPushAcceptedAtMs: number | null;
	lastRenderedAtMs: number | null;
	/** Highest bar value actually drawn (dB), null until drawn. */
	maxRenderedPeakDb: number | null;
}

function emptyCounters(): MixerMeterProofCounters {
	return {
		levelsReceived: 0,
		levelsInvalid: 0,
		pushAccepted: 0,
		pollAccepted: 0,
		droppedInvisible: 0,
		framesRendered: 0,
		lastReceivedAtMs: null,
		lastPushAcceptedAtMs: null,
		lastRenderedAtMs: null,
		maxRenderedPeakDb: null,
	};
}

const countersBySurface: Record<MixerMeterSurface, MixerMeterProofCounters> = {
	settings: emptyCounters(),
	call: emptyCounters(),
};

export function noteMixerLevelsReceived(surface: MixerMeterSurface, valid: boolean, nowMs: number = Date.now()): void {
	const counters = countersBySurface[surface];
	counters.levelsReceived += 1;
	if (!valid) counters.levelsInvalid += 1;
	counters.lastReceivedAtMs = nowMs;
}

export function noteMixerMeterAccepted(
	surface: MixerMeterSurface,
	source: 'push' | 'poll',
	nowMs: number = Date.now(),
): void {
	const counters = countersBySurface[surface];
	if (source === 'push') {
		counters.pushAccepted += 1;
		counters.lastPushAcceptedAtMs = nowMs;
	} else {
		counters.pollAccepted += 1;
	}
}

export function noteMixerMeterDroppedInvisible(surface: MixerMeterSurface): void {
	countersBySurface[surface].droppedInvisible += 1;
}

export function noteMixerMeterRendered(
	surface: MixerMeterSurface,
	peakDb: number | null,
	nowMs: number = Date.now(),
): void {
	const counters = countersBySurface[surface];
	counters.framesRendered += 1;
	counters.lastRenderedAtMs = nowMs;
	if (peakDb != null && Number.isFinite(peakDb)) {
		counters.maxRenderedPeakDb =
			counters.maxRenderedPeakDb == null ? peakDb : Math.max(counters.maxRenderedPeakDb, peakDb);
	}
}

export function getMixerMeterProofCounters(): Record<MixerMeterSurface, MixerMeterProofCounters> {
	return {
		settings: {...countersBySurface.settings},
		call: {...countersBySurface.call},
	};
}

/** Test-only: production counters are session-cumulative. */
export function resetMixerMeterProofCountersForTest(): void {
	countersBySurface.settings = emptyCounters();
	countersBySurface.call = emptyCounters();
}

/**
 * Furthest hop the counters prove, as a label the 音声デバッグ
 * sanitizer renders verbatim. The preformatted Japanese line
 * this replaces collapsed to `other` in the popup, so the
 * aggregated judgment was unreadable at its destination.
 * Poll-only acceptance never proves the push path.
 */
export type MixerMeterProofHop =
	| 'rendered'
	| 'accepted-not-rendered'
	| 'poll-only'
	| 'received-not-accepted'
	| 'no-receipt';

export function mixerMeterProofHop(counters: MixerMeterProofCounters): MixerMeterProofHop {
	if (counters.framesRendered > 0) return 'rendered';
	if (counters.pushAccepted > 0) return 'accepted-not-rendered';
	if (counters.pollAccepted > 0) return 'poll-only';
	if (counters.levelsReceived > 0) return 'received-not-accepted';
	return 'no-receipt';
}

/** Structured 音声デバッグ section: hop judgment per surface
 * plus the raw counters, all sanitizer-readable. */
export function mixerMeterProofDebugSection(
	counters: Record<MixerMeterSurface, MixerMeterProofCounters>,
): Record<string, unknown> {
	return {
		settingsHop: mixerMeterProofHop(counters.settings),
		callHop: mixerMeterProofHop(counters.call),
		counters,
	};
}
