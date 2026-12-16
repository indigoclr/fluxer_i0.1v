// SPDX-License-Identifier: AGPL-3.0-or-later

import {useEffect, useState} from 'react';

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
 * opening a surface are comparable.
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

export function formatMixerMeterProofCounters(
	surface: MixerMeterSurface,
	counters: MixerMeterProofCounters,
): string {
	const peak = counters.maxRenderedPeakDb == null ? '—' : `${counters.maxRenderedPeakDb.toFixed(1)}dB`;
	return (
		`メーター証明[${surface}] 受信${counters.levelsReceived}` +
		`(不正${counters.levelsInvalid}) 受理${counters.pushAccepted}` +
		`(poll${counters.pollAccepted}/不可視破棄${counters.droppedInvisible}) ` +
		`描画${counters.framesRendered} 最大描画${peak}`
	);
}

/**
 * Live one-line proof readout for a mixer surface header. Reads
 * the counters at 1 Hz in its own component so the strip bank
 * never re-renders for diagnostics; the interval stops with the
 * surface (unmount), matching the visibility gate's scope.
 */
export function MixerMeterProofLine({surface}: {surface: MixerMeterSurface}) {
	const [, setTick] = useState(0);
	useEffect(() => {
		const timer = window.setInterval(() => setTick((tick) => tick + 1), 1000);
		return () => window.clearInterval(timer);
	}, []);
	return (
		<span
			// Fixed geometry: the counters grow every second, and as a
			// nowrap flex item this line used to push the view controls
			// and flip the settings mixer header's wrap point, shifting
			// the strip bank below it (がたつき). It now shrinks and
			// truncates inside its own box; siblings never move.
			style={{
				fontSize: 11,
				opacity: 0.75,
				whiteSpace: 'nowrap',
				overflow: 'hidden',
				textOverflow: 'ellipsis',
				minWidth: 0,
				flex: '1 1 0',
				fontVariantNumeric: 'tabular-nums',
				contain: 'layout paint',
			}}
			data-flx={`voice.mixer.meter-proof-${surface}`}
		>
			{formatMixerMeterProofCounters(surface, getMixerMeterProofCounters()[surface])}
		</span>
	);
}
