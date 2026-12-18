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
	/** Visibility-gate positions (.95: a huge droppedInvisible
	 * beside a render hours old could not be judged consistent
	 * with simply being hidden). Current per-strip state is
	 * registered by strip id and counted here, because summing
	 * raw per-strip transitions per surface misread every mixed
	 * state: one strip scrolling away stamped "hidden" while
	 * the rest of the surface stayed visible, and a visible
	 * strip unmounting stamped nothing, so a gone surface read
	 * as stuck-visible. Transitions below are therefore
	 * surface-level only: visibleTransitions counts
	 * no-visible-strip -> some-visible-strip, hiddenTransitions
	 * the reverse (including the last visible strip
	 * unmounting). visibleStrips = 0 with mountedStrips > 0 is
	 * the current hidden reading; visibleStrips > 0 beside a
	 * render hours old is the stuck one. Stamps are wall
	 * epoch, like the counters above. */
	lastDroppedInvisibleAtMs: number | null;
	mountedStrips: number;
	visibleStrips: number;
	hiddenStrips: number;
	visibleTransitions: number;
	hiddenTransitions: number;
	lastVisibleAtMs: number | null;
	lastHiddenAtMs: number | null;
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
		lastDroppedInvisibleAtMs: null,
		mountedStrips: 0,
		visibleStrips: 0,
		hiddenStrips: 0,
		visibleTransitions: 0,
		hiddenTransitions: 0,
		lastVisibleAtMs: null,
		lastHiddenAtMs: null,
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

export function noteMixerMeterDroppedInvisible(surface: MixerMeterSurface, nowMs: number = Date.now()): void {
	const counters = countersBySurface[surface];
	counters.droppedInvisible += 1;
	counters.lastDroppedInvisibleAtMs = nowMs;
}

/** Current gate state per mounted strip, keyed by the strip
 * instance id. Registration is what makes the surface counts
 * and transitions above exact: duplicate initial reports from
 * a re-created observer (effect re-run on channel-count or
 * surface change) are the same strip in the same state, not
 * new transitions. */
const stripVisibilityById = new Map<string, {surface: MixerMeterSurface; visible: boolean}>();

function surfaceHasVisibleStrip(surface: MixerMeterSurface): boolean {
	for (const strip of stripVisibilityById.values()) {
		if (strip.surface === surface && strip.visible) return true;
	}
	return false;
}

/** Recount one surface from the registry and stamp a
 * surface-level transition only when its any-visible state
 * actually flipped. */
function syncSurfaceVisibility(surface: MixerMeterSurface, wasAnyVisible: boolean, nowMs: number): void {
	const counters = countersBySurface[surface];
	let mounted = 0;
	let visible = 0;
	for (const strip of stripVisibilityById.values()) {
		if (strip.surface !== surface) continue;
		mounted += 1;
		if (strip.visible) visible += 1;
	}
	counters.mountedStrips = mounted;
	counters.visibleStrips = visible;
	counters.hiddenStrips = mounted - visible;
	if (!wasAnyVisible && visible > 0) {
		counters.visibleTransitions += 1;
		counters.lastVisibleAtMs = nowMs;
	} else if (wasAnyVisible && visible === 0) {
		counters.hiddenTransitions += 1;
		counters.lastHiddenAtMs = nowMs;
	}
}

/** One strip's dynamic-display gate state (the observer also
 * reports the initial state, so a surface mounted hidden is
 * counted hidden, not transitionless). A strip reporting on a
 * different surface than before has moved: the old surface is
 * re-synced too, so it cannot keep a phantom visible strip. */
export function noteMixerMeterVisibility(
	surface: MixerMeterSurface,
	stripId: string,
	visible: boolean,
	nowMs: number = Date.now(),
): void {
	const existing = stripVisibilityById.get(stripId);
	if (existing != null && existing.surface === surface && existing.visible === visible) return;
	const affected: Array<MixerMeterSurface> =
		existing != null && existing.surface !== surface ? [existing.surface, surface] : [surface];
	const wasAnyVisible = new Map(affected.map((name) => [name, surfaceHasVisibleStrip(name)]));
	stripVisibilityById.set(stripId, {surface, visible});
	for (const name of affected) syncSurfaceVisibility(name, wasAnyVisible.get(name) ?? false, nowMs);
}

/** A strip left the tree. Without this a surface closed while
 * visible kept its last visible stamp with no hidden stamp
 * after it and read as stuck; unmounting the last visible
 * strip is the surface going hidden. */
export function noteMixerMeterUnmounted(stripId: string, nowMs: number = Date.now()): void {
	const existing = stripVisibilityById.get(stripId);
	if (existing == null) return;
	const wasAnyVisible = surfaceHasVisibleStrip(existing.surface);
	stripVisibilityById.delete(stripId);
	syncSurfaceVisibility(existing.surface, wasAnyVisible, nowMs);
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
	stripVisibilityById.clear();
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
