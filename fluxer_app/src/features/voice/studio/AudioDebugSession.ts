// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pasteable debug measurements for the audio-debug popup.
 * 2026-12-18 user instruction, superseding the lightweight
 * constraint from earlier the same day: completeness of the
 * diagnostic information comes before measurement weight, so
 * every measurement that can name a broken hop from the copy
 * alone is collected and pasted. Sampling still starts with
 * the popup (the heavy observers / rAF / audio probe have no
 * reason to run with nobody reading them), but while open it
 * is dense: 50 ms event-loop samples with a retained
 * distribution, rAF frame intervals, buffered performance
 * entries (longtask / long-animation-frame / layout-shift /
 * paint / first-input / event), a recent-event ring
 * (visibility / focus / online / resize / devicechange /
 * error categories), heap extrema, an existing-context-only
 * audio probe + OfflineAudioContext render, device-kind
 * counts and the full
 * capability surface. Counts, categories and capability
 * booleans only: device labels/ids, URLs, resource names and
 * raw error text never enter, and neither do accessibility
 * preference media queries (reduced-motion / forced-colors
 * can indicate disability and name no audio hop). Unknown
 * device kinds / resource initiators / codec shapes keep
 * their own validated name or a named invalid count, never
 * an `other` bucket that hides which hop broke. Latency
 * values stay in settings per the standing instruction, so
 * no *Latency field (AudioContext base/output latency
 * included) is emitted here; the stall timings below are
 * event-loop / frame / long-task evidence, not audio-path
 * latency.
 *
 * No silent loss: every cap, gate, throttle, threshold,
 * stale generation and unavailable subsystem is counted by
 * reason in the output beside the data it bounded, lifetime
 * totals (count / sum / max / threshold counts) survive
 * sample eviction, and retained-window statistics say they
 * are retained-window. The only uncountable losses are the
 * ones the browser never delivers (entries below an observer
 * threshold, buffered entries the UA evicted before the
 * first open, the resource-timing buffer cap); the thresholds
 * in force are emitted so the copy names that boundary.
 *
 * The audio probe NEVER constructs, resumes, connects to or
 * closes a realtime AudioContext: opening a debug popup must
 * not wake the default output device (a fresh context can
 * start the hardware, switch its rate or light an interface
 * the user left asleep). It only observes the shared voice
 * context if one already exists, and renders an
 * OfflineAudioContext, which has no hardware. Information
 * given up for that: when no voice context exists there is
 * no realtime state / device sample rate / destination
 * channel count / clock advance, and never a proof that a
 * FRESH context can start in this window; the offline render
 * proves the render graph only, not any device. When a call
 * or monitor already made the context -- the case being
 * debugged -- all of those fields are present for the real
 * context instead of a probe-made one.
 */

import {peekSharedVoiceAudioContext} from '@app/features/voice/engine/VoiceSharedAudioContext';

const SAMPLE_MS = 50;
const DISTRIBUTION_CAP = 4_000;
const EVENT_RING_CAP = 120;
/** Per-type ring cap: an error/resize flood evicts its own
 * oldest entries, never the focus/visibility/devicechange
 * evidence around it. Lifetime counts stay in eventCounts. */
const EVENT_RING_TYPE_CAP = 24;
const RECENT_ENTRY_CAP = 40;
const EVENT_DURATION_THRESHOLD_MS = 16;
/** Event Timing names worth a breakdown. An entry name is
 * browser-supplied, so only this allowlist keys a record;
 * everything else is a named outside-allowlist count with
 * its own max, never an `other` bucket and never a raw
 * page-supplied string in the copy. */
const EVENT_TYPE_ALLOWLIST: ReadonlySet<string> = new Set([
	'auxclick',
	'click',
	'contextmenu',
	'dblclick',
	'mousedown',
	'mouseenter',
	'mouseleave',
	'mousemove',
	'mouseout',
	'mouseover',
	'mouseup',
	'pointerover',
	'pointerenter',
	'pointerdown',
	'pointerup',
	'pointercancel',
	'pointerout',
	'pointerleave',
	'pointermove',
	'gotpointercapture',
	'lostpointercapture',
	'touchstart',
	'touchend',
	'touchcancel',
	'keydown',
	'keypress',
	'keyup',
	'input',
	'beforeinput',
	'compositionstart',
	'compositionupdate',
	'compositionend',
	'dragstart',
	'dragend',
	'dragenter',
	'dragleave',
	'dragover',
	'drop',
	'scroll',
	'wheel',
	'focus',
	'blur',
	'change',
]);

interface DeviceCounts {
	readonly total: number;
	readonly audioInput: number;
	readonly audioOutput: number;
	readonly videoInput: number;
	readonly namedDevices: number;
	/** Every validated kind by its own name (future kinds
	 * included), so no kind collapses into `other`. */
	readonly kinds: Readonly<Record<string, number>>;
	readonly invalidKindDevices: number;
}

interface DebugEvent {
	readonly type: string;
	readonly atPerformanceMs: number;
	readonly detail: string | null;
}

interface EntryAggregate {
	count: number;
	totalMs: number;
	maxMs: number;
	/** Monotonic positions: durations alone cannot say whether
	 * the worst long task was at startup or at copy time. */
	lastStartMonoMs: number | null;
	maxStartMonoMs: number | null;
	over50: number;
	over100: number;
	over250: number;
	recentDurationsMs: Array<number>;
}

/** Buffered-entry replay gate, one per entry type: entries
 * before the high-water start were counted on an earlier
 * open, and exactly `skipAtLastStart` of the entries at the
 * high-water start were too (distinct entries can share a
 * start time, so a plain `<= lastStart` gate would drop
 * genuinely new ones). */
interface EntryGate {
	lastStartMs: number;
	atLastStart: number;
	skipAtLastStart: number;
	/** Reason-counted outcomes: a gate that drops silently
	 * makes a replayed buffer and a dead observer read the
	 * same in the copy. */
	accepted: number;
	droppedBeforeHighWater: number;
	droppedReplayAtHighWater: number;
	droppedInvalid: number;
}

/** Lifetime totals beside a capped retained window: eviction
 * bounds only the percentile/recent window, never the count,
 * sum, max or threshold counts (the worst stall of a long
 * open must not vanish because 4 000 quiet samples followed
 * it). */
interface DistributionState {
	totalCount: number;
	totalMs: number;
	maxMs: number | null;
	over16: number;
	over33: number;
	over50: number;
	over100: number;
	over250: number;
	evictedCount: number;
	retainedMs: Array<number>;
	maxAtMonoMs: number | null;
	lastOver50AtMonoMs: number | null;
}

interface TypeAggregate {
	count: number;
	totalMs: number;
	maxMs: number;
}

interface AudioProbe {
	/** Existing-context checks (open, then each sample until
	 * one is observed, so a context a call creates mid-open
	 * is still measured). No context is ever created. */
	existingContextChecks: number;
	existingContextFoundChecks: number;
	existingContextMissingChecks: number;
	existingContextReadFailures: number;
	contextsObserved: number;
	observedContextsClosed: number;
	probeBlockedByPendingDetach: number;
	state: string | null;
	sampleRate: number | null;
	destinationChannels: number | null;
	destinationMaxChannels: number | null;
	channelInterpretation: string | null;
	observedAtMonoMs: number | null;
	observedContextTimeSec: number | null;
	stateChanges: number;
	stateChangesWhileClosed: number;
	/** The probe owns no context, so it closes none; the only
	 * handle it can strand is its statechange listener. A
	 * failed detach keeps the handle and is retried on the
	 * next stop/start instead of leaking it silently. */
	listenerDetachFailures: number;
	/** Advances frozen at detach, so a finished observation
	 * does not keep reporting a growing monotonic advance
	 * beside a stale state. */
	finalContextClockAdvanceSec: number | null;
	finalMonotonicAdvanceSec: number | null;
	offlineAttempts: number;
	offlineFailures: number;
	offlineUnavailable: number;
	offlinePending: number;
	offlineDroppedStaleResults: number;
	offlineDroppedStaleFailures: number;
	offlineRenderMs: number | null;
	offlineRenderedFrames: number | null;
	offlineRenderedPeak: number | null;
	offlineRenderedAtMonoMs: number | null;
}

interface SessionState {
	opens: number;
	closes: number;
	active: number;
	openedAtMonoMs: number | null;
	totalOpenMs: number;
	samples: number;
	eventLoopDelays: DistributionState;
	lastSampleAtMonoMs: number | null;
	longTasks: EntryAggregate;
	longAnimationFrames: EntryAggregate;
	layoutShifts: number;
	layoutShiftTotal: number;
	layoutShiftMax: number;
	layoutShiftsWithRecentInput: number;
	layoutShiftRecentInputTotal: number;
	layoutShiftsMissingValue: number;
	entryGates: Record<string, EntryGate>;
	startFailures: number;
	startFailuresByStep: Record<string, number>;
	stopFailures: number;
	stopFailuresByStep: Record<string, number>;
	paintEntries: number;
	paintEntriesByKind: Record<string, number>;
	paintInvalidKindEntries: number;
	firstPaintMs: number | null;
	firstContentfulPaintMs: number | null;
	firstInputs: number;
	firstInputDelayMaxMs: number;
	firstInputsByType: Record<string, number>;
	firstInputsOutsideAllowlist: number;
	firstInputsMissingProcessingStart: number;
	eventEntries: number;
	eventDurationMaxMs: number;
	eventEntriesByType: Record<string, TypeAggregate>;
	eventEntriesOutsideAllowlist: TypeAggregate;
	observerErrors: number;
	observerErrorsByType: Record<string, number>;
	observerRetainedReuseByType: Record<string, number>;
	observerUnavailableOpens: number;
	observerUnsupportedTypes: Array<string>;
	observerTypes: Array<string>;
	frames: number;
	framesDroppedInactive: number;
	lastFrameAtMonoMs: number | null;
	frameIntervals: DistributionState;
	enumerateAttempts: number;
	enumerateFailures: number;
	enumerateUnavailable: number;
	enumeratePending: number;
	enumerateDroppedStaleResults: number;
	enumerateDroppedStaleFailures: number;
	devicesReadAtMonoMs: number | null;
	deviceChanges: number;
	devices: DeviceCounts | null;
	events: Array<DebugEvent>;
	eventCounts: Record<string, number>;
	ringEvictedByType: Record<string, number>;
	ringThrottledByType: Record<string, number>;
	errorCounts: Record<string, number>;
	heapSamples: number;
	heapUnavailableSamples: number;
	heapUsedMinMb: number | null;
	heapUsedMaxMb: number | null;
	formatCount: number;
	formatDroppedInactive: number;
	formatCosts: DistributionState;
	formatCharsMax: number;
	formatLinesMax: number;
	audioProbe: AudioProbe;
}

function emptyDistribution(): DistributionState {
	return {
		totalCount: 0,
		totalMs: 0,
		maxMs: null,
		over16: 0,
		over33: 0,
		over50: 0,
		over100: 0,
		over250: 0,
		evictedCount: 0,
		retainedMs: [],
		maxAtMonoMs: null,
		lastOver50AtMonoMs: null,
	};
}

function emptyTypeAggregate(): TypeAggregate {
	return {count: 0, totalMs: 0, maxMs: 0};
}

function emptyAggregate(): EntryAggregate {
	return {
		count: 0,
		totalMs: 0,
		maxMs: 0,
		lastStartMonoMs: null,
		maxStartMonoMs: null,
		over50: 0,
		over100: 0,
		over250: 0,
		recentDurationsMs: [],
	};
}

const state: SessionState = {
	opens: 0,
	closes: 0,
	active: 0,
	openedAtMonoMs: null,
	totalOpenMs: 0,
	samples: 0,
	eventLoopDelays: emptyDistribution(),
	lastSampleAtMonoMs: null,
	longTasks: emptyAggregate(),
	longAnimationFrames: emptyAggregate(),
	layoutShifts: 0,
	layoutShiftTotal: 0,
	layoutShiftMax: 0,
	layoutShiftsWithRecentInput: 0,
	layoutShiftRecentInputTotal: 0,
	layoutShiftsMissingValue: 0,
	entryGates: {},
	startFailures: 0,
	startFailuresByStep: {},
	stopFailures: 0,
	stopFailuresByStep: {},
	paintEntries: 0,
	paintEntriesByKind: {},
	paintInvalidKindEntries: 0,
	firstPaintMs: null,
	firstContentfulPaintMs: null,
	firstInputs: 0,
	firstInputDelayMaxMs: 0,
	firstInputsByType: {},
	firstInputsOutsideAllowlist: 0,
	firstInputsMissingProcessingStart: 0,
	eventEntries: 0,
	eventDurationMaxMs: 0,
	eventEntriesByType: {},
	eventEntriesOutsideAllowlist: emptyTypeAggregate(),
	observerErrors: 0,
	observerErrorsByType: {},
	observerRetainedReuseByType: {},
	observerUnavailableOpens: 0,
	observerUnsupportedTypes: [],
	observerTypes: [],
	frames: 0,
	framesDroppedInactive: 0,
	lastFrameAtMonoMs: null,
	frameIntervals: emptyDistribution(),
	enumerateAttempts: 0,
	enumerateFailures: 0,
	enumerateUnavailable: 0,
	enumeratePending: 0,
	enumerateDroppedStaleResults: 0,
	enumerateDroppedStaleFailures: 0,
	devicesReadAtMonoMs: null,
	deviceChanges: 0,
	devices: null,
	events: [],
	eventCounts: {},
	ringEvictedByType: {},
	ringThrottledByType: {},
	errorCounts: {},
	heapSamples: 0,
	heapUnavailableSamples: 0,
	heapUsedMinMb: null,
	heapUsedMaxMb: null,
	formatCount: 0,
	formatDroppedInactive: 0,
	formatCosts: emptyDistribution(),
	formatCharsMax: 0,
	formatLinesMax: 0,
	audioProbe: {
		existingContextChecks: 0,
		existingContextFoundChecks: 0,
		existingContextMissingChecks: 0,
		existingContextReadFailures: 0,
		contextsObserved: 0,
		observedContextsClosed: 0,
		probeBlockedByPendingDetach: 0,
		state: null,
		sampleRate: null,
		destinationChannels: null,
		destinationMaxChannels: null,
		channelInterpretation: null,
		observedAtMonoMs: null,
		observedContextTimeSec: null,
		stateChanges: 0,
		stateChangesWhileClosed: 0,
		listenerDetachFailures: 0,
		finalContextClockAdvanceSec: null,
		finalMonotonicAdvanceSec: null,
		offlineAttempts: 0,
		offlineFailures: 0,
		offlineUnavailable: 0,
		offlinePending: 0,
		offlineDroppedStaleResults: 0,
		offlineDroppedStaleFailures: 0,
		offlineRenderMs: null,
		offlineRenderedFrames: null,
		offlineRenderedPeak: null,
		offlineRenderedAtMonoMs: null,
	},

};

let timer: ReturnType<typeof setInterval> | null = null;
/** Live observers by type; one whose disconnect throws stays
 * here and is retried on the next stop, never dropped. */
let observers: Array<{type: string; observer: PerformanceObserver}> = [];
let rafId: number | null = null;
let lastFrameAtMs: number | null = null;
let expectedAtMs = 0;
/** The already-existing shared voice context under
 * observation and the one listener the probe put on it.
 * Retained across a failed detach so the detach can be
 * retried; the context itself is never owned or closed. */
let observedContext: AudioContext | null = null;
let observedListener: (() => void) | null = null;
/** A closed context already accounted for, so per-sample
 * peeks do not recount it while it remains the shared one. */
let lastClosedContext: AudioContext | null = null;
let lastResizeRingAtMs = 0;
/** Latest-wins generations for async work started while
 * open: an older enumeration / offline render resolving
 * after a newer one must not overwrite it with stale data. */
let enumerateGeneration = 0;
let offlineGeneration = 0;

function pushCapped(values: Array<number>, value: number, cap: number): number {
	values.push(value);
	if (values.length <= cap) return 0;
	const evicted = values.length - cap;
	values.splice(0, evicted);
	return evicted;
}

/** Lifetime totals first, capped window second: max and the
 * threshold counts keep updating (and never shrink) after
 * the retained window fills. */
function recordDistribution(distribution: DistributionState, value: number, atMonoMs: number = performance.now()): void {
	distribution.totalCount += 1;
	distribution.totalMs += value;
	if (distribution.maxMs == null || value > distribution.maxMs) {
		distribution.maxMs = value;
		distribution.maxAtMonoMs = atMonoMs;
	}
	if (value > 50) distribution.lastOver50AtMonoMs = atMonoMs;
	if (value > 16) distribution.over16 += 1;
	if (value > 33) distribution.over33 += 1;
	if (value > 50) distribution.over50 += 1;
	if (value > 100) distribution.over100 += 1;
	if (value > 250) distribution.over250 += 1;
	distribution.evictedCount += pushCapped(distribution.retainedMs, value, DISTRIBUTION_CAP);
}

function bump(counts: Record<string, number>, key: string): void {
	counts[key] = (counts[key] ?? 0) + 1;
}

function recordEvent(type: string, detail: string | null = null, ring = true): void {
	bump(state.eventCounts, type);
	if (!ring) {
		bump(state.ringThrottledByType, type);
		return;
	}
	state.events.push({type, atPerformanceMs: performance.now(), detail});
	// Per-type cap before the global one: a flood of one type
	// evicts only its own oldest entries, so the surrounding
	// focus/visibility/devicechange evidence survives it.
	let ofType = state.events.filter((event) => event.type === type).length;
	while (ofType > EVENT_RING_TYPE_CAP) {
		const oldest = state.events.findIndex((event) => event.type === type);
		if (oldest < 0) break;
		state.events.splice(oldest, 1);
		bump(state.ringEvictedByType, type);
		ofType -= 1;
	}
	while (state.events.length > EVENT_RING_CAP) {
		const evicted = state.events.shift();
		if (evicted == null) break;
		bump(state.ringEvictedByType, evicted.type);
	}
}

function enumerateDevices(): void {
	const mediaDevices = globalThis.navigator?.mediaDevices;
	if (typeof mediaDevices?.enumerateDevices !== 'function') {
		state.enumerateUnavailable += 1;
		return;
	}
	state.enumerateAttempts += 1;
	const generation = ++enumerateGeneration;
	let pending: Promise<Array<MediaDeviceInfo>>;
	try {
		pending = mediaDevices.enumerateDevices();
	} catch {
		// A synchronous throw must not abort session start
		// after the timer/observers are already running.
		state.enumerateFailures += 1;
		return;
	}
	if (pending == null || typeof pending.then !== 'function') {
		// A non-promise result can never settle: count it as
		// the failure it is instead of leaking enumeratePending.
		state.enumerateFailures += 1;
		return;
	}
	state.enumeratePending += 1;
	void pending.then(
		(devices) => {
			state.enumeratePending = Math.max(0, state.enumeratePending - 1);
			if (generation !== enumerateGeneration) {
				state.enumerateDroppedStaleResults += 1;
				return;
			}
			if (!Array.isArray(devices)) {
				state.enumerateFailures += 1;
				return;
			}
			const kinds: Record<string, number> = {};
			const counts = {
				total: devices.length,
				audioInput: 0,
				audioOutput: 0,
				videoInput: 0,
				namedDevices: 0,
				kinds,
				invalidKindDevices: 0,
			};
			for (const device of devices) {
				if (device.kind === 'audioinput') counts.audioInput += 1;
				else if (device.kind === 'audiooutput') counts.audioOutput += 1;
				else if (device.kind === 'videoinput') counts.videoInput += 1;
				if (/^[a-z][a-z0-9_-]{0,31}$/.test(device.kind)) {
					kinds[device.kind] = (kinds[device.kind] ?? 0) + 1;
				} else {
					counts.invalidKindDevices += 1;
				}
				// Label presence only; the label itself (a device
				// name) never enters.
				if (device.label) counts.namedDevices += 1;
			}
			state.devices = counts;
			state.devicesReadAtMonoMs = performance.now();
		},
		() => {
			state.enumeratePending = Math.max(0, state.enumeratePending - 1);
			if (generation === enumerateGeneration) state.enumerateFailures += 1;
			else state.enumerateDroppedStaleFailures += 1;
		},
	);
}

function onDeviceChange(): void {
	state.deviceChanges += 1;
	recordEvent('devicechange');
	enumerateDevices();
}

function heapUsedMb(): number | null {
	const memory = (globalThis.performance as Performance & {
		memory?: {usedJSHeapSize: number};
	} | undefined)?.memory;
	return memory == null ? null : memory.usedJSHeapSize / 1_048_576;
}

function sample(): void {
	// Monotonic: a wall-clock step must not fabricate or
	// erase event-loop delay (freshness is a duration).
	const now = performance.now();
	const delay = Math.max(0, now - expectedAtMs);
	expectedAtMs = now + SAMPLE_MS;
	state.samples += 1;
	state.lastSampleAtMonoMs = now;
	recordDistribution(state.eventLoopDelays, delay, now);
	// A voice context a call creates after the popup opened
	// is the one worth measuring; peeking creates nothing.
	if (observedContext == null || observedContext.state === 'closed') probeExistingContext();
	const heap = heapUsedMb();
	if (heap == null) state.heapUnavailableSamples += 1;
	else {
		state.heapSamples += 1;
		state.heapUsedMinMb = state.heapUsedMinMb == null ? heap : Math.min(state.heapUsedMinMb, heap);
		state.heapUsedMaxMb = state.heapUsedMaxMb == null ? heap : Math.max(state.heapUsedMaxMb, heap);
	}
}

function frame(atMs: number): void {
	if (state.active === 0) {
		state.framesDroppedInactive += 1;
		return;
	}
	state.frames += 1;
	state.lastFrameAtMonoMs = performance.now();
	if (lastFrameAtMs != null) {
		recordDistribution(state.frameIntervals, Math.max(0, atMs - lastFrameAtMs), atMs);
	}
	lastFrameAtMs = atMs;
	rafId = globalThis.requestAnimationFrame?.(frame) ?? null;
}

/** True when this entry was not counted on an earlier open.
 * Buffered entries replay on every reopen for every type,
 * so the gate wraps all of them, not only the aggregates.
 * A seen-key set would collapse distinct entries that share
 * type/name/start/duration (two layout shifts in one frame)
 * and recount after cap eviction; the high-water gate is
 * O(entry types) and keeps same-start entries distinct. */
function entryIsNew(type: string, entry: PerformanceEntry): boolean {
	let gate = state.entryGates[type];
	if (gate == null) {
		gate = {
			lastStartMs: -1,
			atLastStart: 0,
			skipAtLastStart: 0,
			accepted: 0,
			droppedBeforeHighWater: 0,
			droppedReplayAtHighWater: 0,
			droppedInvalid: 0,
		};
		state.entryGates[type] = gate;
	}
	// A non-finite start/duration would poison the high-water
	// mark (every later comparison false) and every aggregate.
	if (!Number.isFinite(entry.startTime) || !Number.isFinite(entry.duration) || entry.duration < 0) {
		gate.droppedInvalid += 1;
		return false;
	}
	if (entry.startTime < gate.lastStartMs) {
		gate.droppedBeforeHighWater += 1;
		return false;
	}
	if (entry.startTime === gate.lastStartMs) {
		if (gate.skipAtLastStart > 0) {
			gate.skipAtLastStart -= 1;
			gate.droppedReplayAtHighWater += 1;
			return false;
		}
		gate.atLastStart += 1;
		gate.accepted += 1;
		return true;
	}
	gate.lastStartMs = entry.startTime;
	gate.atLastStart = 1;
	gate.skipAtLastStart = 0;
	gate.accepted += 1;
	return true;
}

function addEntry(aggregate: EntryAggregate, entry: PerformanceEntry): void {
	aggregate.count += 1;
	aggregate.totalMs += entry.duration;
	if (entry.duration > aggregate.maxMs) {
		aggregate.maxMs = entry.duration;
		aggregate.maxStartMonoMs = entry.startTime;
	}
	aggregate.lastStartMonoMs = entry.startTime;
	if (entry.duration > 50) aggregate.over50 += 1;
	if (entry.duration > 100) aggregate.over100 += 1;
	if (entry.duration > 250) aggregate.over250 += 1;
	pushCapped(aggregate.recentDurationsMs, entry.duration, RECENT_ENTRY_CAP);
}

function observeEntries(): void {
	if (typeof PerformanceObserver !== 'function') {
		state.observerUnavailableOpens += 1;
		return;
	}
	let supported: Set<string>;
	try {
		supported = new Set(PerformanceObserver.supportedEntryTypes ?? []);
	} catch {
		state.observerErrors += 1;
		bump(state.observerErrorsByType, 'supported-entry-types');
		return;
	}
	const wanted = [
		'longtask',
		'long-animation-frame',
		'layout-shift',
		'paint',
		'first-input',
		'event',
	] as const;
	for (const type of wanted) {
		if (!supported.has(type)) {
			// Unsupported and failed-to-start must not read the
			// same as "started, nothing happened".
			if (!state.observerUnsupportedTypes.includes(type)) {
				state.observerUnsupportedTypes.push(type);
			}
			continue;
		}
		if (observers.some((entry) => entry.type === type)) {
			// A retained observer whose disconnect threw is still
			// live; a second one for the type would double-count
			// every new entry past the gate.
			bump(state.observerRetainedReuseByType, type);
			continue;
		}
		try {
			// Replay budget: the buffered entries at the
			// high-water start were already counted.
			const gate = state.entryGates[type];
			if (gate != null) gate.skipAtLastStart = gate.atLastStart;
			const observer = new PerformanceObserver((list) => {
				for (const entry of list.getEntries()) {
					if (!entryIsNew(type, entry)) continue;
					if (type === 'longtask') addEntry(state.longTasks, entry);
					else if (type === 'long-animation-frame') addEntry(state.longAnimationFrames, entry);
					else if (type === 'layout-shift') {
						const shift = entry as PerformanceEntry & {value?: number; hadRecentInput?: boolean};
						const value =
							shift.value != null && Number.isFinite(shift.value) ? shift.value : null;
						if (value == null) state.layoutShiftsMissingValue += 1;
						if (shift.hadRecentInput) {
							// Excluded from the CLS-style total, but
							// counted by name: completeness, not a
							// silent drop.
							state.layoutShiftsWithRecentInput += 1;
							state.layoutShiftRecentInputTotal += value ?? 0;
							continue;
						}
						state.layoutShifts += 1;
						state.layoutShiftTotal += value ?? 0;
						state.layoutShiftMax = Math.max(state.layoutShiftMax, value ?? 0);
					} else if (type === 'paint') {
						state.paintEntries += 1;
						if (/^[a-z][a-z0-9-]{0,31}$/.test(entry.name)) {
							bump(state.paintEntriesByKind, entry.name);
						} else {
							state.paintInvalidKindEntries += 1;
						}
						if (entry.name === 'first-paint') state.firstPaintMs = entry.startTime;
						if (entry.name === 'first-contentful-paint') {
							state.firstContentfulPaintMs = entry.startTime;
						}
					} else if (type === 'first-input') {
						const input = entry as PerformanceEntry & {processingStart?: number};
						state.firstInputs += 1;
						if (EVENT_TYPE_ALLOWLIST.has(entry.name)) bump(state.firstInputsByType, entry.name);
						else state.firstInputsOutsideAllowlist += 1;
						if (input.processingStart == null || !Number.isFinite(input.processingStart)) {
							state.firstInputsMissingProcessingStart += 1;
						} else {
							state.firstInputDelayMaxMs = Math.max(
								state.firstInputDelayMaxMs,
								Math.max(0, input.processingStart - entry.startTime),
							);
						}
					} else {
						state.eventEntries += 1;
						state.eventDurationMaxMs = Math.max(state.eventDurationMaxMs, entry.duration);
						// Per-type count/max/total: one merged max
						// cannot say whether clicks, keys or pointer
						// moves are the slow interaction.
						const aggregate = EVENT_TYPE_ALLOWLIST.has(entry.name)
							? (state.eventEntriesByType[entry.name] ??= emptyTypeAggregate())
							: state.eventEntriesOutsideAllowlist;
						aggregate.count += 1;
						aggregate.totalMs += entry.duration;
						aggregate.maxMs = Math.max(aggregate.maxMs, entry.duration);
					}
				}
			});
			// Event timing defaults to a 104 ms threshold, which
			// would silently omit shorter interactions; 16 ms is
			// the spec floor and completeness comes first here.
			// Below-threshold entries are never delivered, so the
			// threshold itself is emitted with the counts.
			observer.observe(
				type === 'event'
					? ({type, buffered: true, durationThreshold: EVENT_DURATION_THRESHOLD_MS} as PerformanceObserverInit & {
							durationThreshold: number;
						})
					: {type, buffered: true},
			);
			observers.push({type, observer});
			if (!state.observerTypes.includes(type)) state.observerTypes.push(type);
		} catch {
			state.observerErrors += 1;
			bump(state.observerErrorsByType, type);
		}
	}
}

function errorCategory(value: unknown): string {
	// Category only: the message can carry names/paths.
	if (value == null) return 'no-error-object';
	if (value instanceof Error) {
		return /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(value.name) ? value.name : 'invalid-error-name';
	}
	return typeof value;
}

const windowListeners: Array<readonly [string, EventListener]> = [
	['visibilitychange', () => recordEvent('visibility', globalThis.document?.visibilityState ?? null)],
	['focus', () => recordEvent('focus')],
	['blur', () => recordEvent('blur')],
	['online', () => recordEvent('online')],
	['offline', () => recordEvent('offline')],
	['pageshow', () => recordEvent('pageshow')],
	['pagehide', () => recordEvent('pagehide')],
	['freeze', () => recordEvent('freeze')],
	['resume', () => recordEvent('resume')],
	[
		'resize',
		() => {
			// Every resize counts; the ring entry is throttled
			// so a drag-resize cannot evict all other events.
			const now = performance.now();
			if (now - lastResizeRingAtMs < 250) {
				recordEvent('resize', null, false);
				return;
			}
			lastResizeRingAtMs = now;
			recordEvent('resize', `${globalThis.innerWidth ?? 0}x${globalThis.innerHeight ?? 0}`);
		},
	],
	[
		'error',
		(event) => {
			const category = errorCategory((event as ErrorEvent).error);
			state.errorCounts[category] = (state.errorCounts[category] ?? 0) + 1;
			recordEvent('error', category);
		},
	],
	[
		'unhandledrejection',
		(event) => {
			const category = errorCategory((event as PromiseRejectionEvent).reason);
			state.errorCounts[category] = (state.errorCounts[category] ?? 0) + 1;
			recordEvent('unhandledrejection', category);
		},
	],
];

function freezeProbeAdvances(): void {
	const probe = state.audioProbe;
	if (observedContext == null) return;
	probe.state = observedContext.state;
	probe.finalContextClockAdvanceSec =
		probe.observedContextTimeSec == null
			? null
			: round3(observedContext.currentTime - probe.observedContextTimeSec);
	probe.finalMonotonicAdvanceSec =
		probe.observedAtMonoMs == null
			? null
			: round3((performance.now() - probe.observedAtMonoMs) / 1000);
}

/** Remove the one listener the probe added. On failure the
 * handle is KEPT (never dropped) and the caller retries on
 * the next stop/start/sample; the context itself is the
 * voice system's and is never closed here. */
function detachObservedListener(): boolean {
	if (observedContext == null || observedListener == null) {
		observedContext = null;
		observedListener = null;
		return true;
	}
	try {
		observedContext.removeEventListener('statechange', observedListener);
	} catch {
		state.audioProbe.listenerDetachFailures += 1;
		return false;
	}
	observedContext = null;
	observedListener = null;
	return true;
}

/** Observe the shared voice context only if one already
 * exists (see header): no construction, resume, connection,
 * node creation or close, so the popup cannot wake the
 * default output device or disturb a call. The listener is
 * addEventListener, never onstatechange, so an owner handler
 * is not overwritten. */
function probeExistingContext(): void {
	const probe = state.audioProbe;
	if (observedContext != null) {
		if (observedContext.state !== 'closed') return;
		freezeProbeAdvances();
		if (lastClosedContext !== observedContext) {
			lastClosedContext = observedContext;
			probe.observedContextsClosed += 1;
		}
		if (!detachObservedListener()) {
			probe.probeBlockedByPendingDetach += 1;
			return;
		}
	}
	probe.existingContextChecks += 1;
	let peek: ReturnType<typeof peekSharedVoiceAudioContext>;
	try {
		peek = peekSharedVoiceAudioContext();
	} catch {
		probe.existingContextReadFailures += 1;
		return;
	}
	if (peek == null) {
		probe.existingContextMissingChecks += 1;
		return;
	}
	probe.existingContextFoundChecks += 1;
	const context = peek.context;
	if (context === lastClosedContext) return;
	try {
		probe.state = context.state;
		probe.sampleRate = context.sampleRate;
		probe.destinationChannels = peek.hardwareDestination?.channelCount ?? null;
		probe.destinationMaxChannels = peek.hardwareDestination?.maxChannelCount ?? null;
		probe.channelInterpretation = peek.hardwareDestination?.channelInterpretation ?? null;
		probe.contextsObserved += 1;
		if (context.state === 'closed') {
			// Snapshot only: a closed clock advances nothing and
			// needs no listener.
			lastClosedContext = context;
			probe.observedContextsClosed += 1;
			probe.observedAtMonoMs = null;
			probe.observedContextTimeSec = null;
			probe.finalContextClockAdvanceSec = null;
			probe.finalMonotonicAdvanceSec = null;
			return;
		}
		const listener = (): void => {
			if (observedContext !== context) return;
			if (state.active === 0) {
				// Only reachable while a detach is pending.
				probe.stateChangesWhileClosed += 1;
				return;
			}
			probe.stateChanges += 1;
			probe.state = context.state;
			recordEvent('audiocontext-state', probe.state);
		};
		// Baselines read before attaching, so a throwing read
		// cannot strand a listener whose handle was cleared.
		const observedAtMonoMs = performance.now();
		const observedContextTimeSec = context.currentTime;
		context.addEventListener('statechange', listener);
		observedContext = context;
		observedListener = listener;
		probe.finalContextClockAdvanceSec = null;
		probe.finalMonotonicAdvanceSec = null;
		probe.observedAtMonoMs = observedAtMonoMs;
		probe.observedContextTimeSec = observedContextTimeSec;
	} catch {
		probe.existingContextReadFailures += 1;
		observedContext = null;
		observedListener = null;
	}
}

function probeAudio(): void {
	const probe = state.audioProbe;
	// A listener a previous close could not detach is retried
	// before any new observation; while it stays pending the
	// probe is blocked by name, not silently doubled.
	if (observedContext != null && !detachObservedListener()) {
		probe.probeBlockedByPendingDetach += 1;
	} else {
		probeExistingContext();
	}
	if (typeof globalThis.OfflineAudioContext !== 'function') {
		probe.offlineUnavailable += 1;
		return;
	}
	probe.offlineAttempts += 1;
	const generation = ++offlineGeneration;
	const startedAt = performance.now();
	try {
		const offline = new globalThis.OfflineAudioContext(2, 4_800, 48_000);
		const oscillator = offline.createOscillator();
		const gain = offline.createGain();
		gain.gain.value = 0.5;
		oscillator.connect(gain).connect(offline.destination);
		oscillator.start();
		// Pending counts only a render actually in flight: a
		// synchronous startRendering throw is the failure
		// terminal below, never a pending residue beside it.
		const rendering = offline.startRendering();
		probe.offlinePending += 1;
		void rendering.then(
			(buffer) => {
				probe.offlinePending = Math.max(0, probe.offlinePending - 1);
				if (generation !== offlineGeneration) {
					probe.offlineDroppedStaleResults += 1;
					return;
				}
				probe.offlineRenderMs = performance.now() - startedAt;
				probe.offlineRenderedAtMonoMs = performance.now();
				probe.offlineRenderedFrames = buffer.length;
				let peak = 0;
				for (let channel = 0; channel < buffer.numberOfChannels; channel += 1) {
					const data = buffer.getChannelData(channel);
					for (let i = 0; i < data.length; i += 1) {
						peak = Math.max(peak, Math.abs(data[i] ?? 0));
					}
				}
				probe.offlineRenderedPeak = peak;
			},
			() => {
				probe.offlinePending = Math.max(0, probe.offlinePending - 1);
				if (generation === offlineGeneration) probe.offlineFailures += 1;
				else probe.offlineDroppedStaleFailures += 1;
			},
		);
	} catch {
		probe.offlineFailures += 1;
	}
}

function startMeasuring(): void {
	// Each subsystem is guarded: one throwing (a synchronous
	// enumerateDevices throw, a hostile rAF) must not abort
	// the rest or leak a half-started session with no stop
	// handle. Failures are counted by step, never silent and
	// never one merged number.
	const guard = (stepName: string, step: () => void): void => {
		try {
			step();
		} catch {
			state.startFailures += 1;
			bump(state.startFailuresByStep, stepName);
		}
	};
	expectedAtMs = performance.now() + SAMPLE_MS;
	timer = setInterval(sample, SAMPLE_MS);
	lastFrameAtMs = null;
	guard('request-animation-frame', () => {
		rafId = globalThis.requestAnimationFrame?.(frame) ?? null;
	});
	guard('performance-observers', observeEntries);
	for (const [type, listener] of windowListeners) {
		guard(`window-listener-${type}`, () => globalThis.addEventListener?.(type, listener));
	}
	guard('devicechange-listener', () => {
		globalThis.navigator?.mediaDevices?.addEventListener?.('devicechange', onDeviceChange);
	});
	guard('enumerate-devices', enumerateDevices);
	guard('audio-probe', probeAudio);
	recordEvent('open');
}

function stopMeasuring(): void {
	recordEvent('close');
	const guard = (stepName: string, step: () => void): void => {
		try {
			step();
		} catch {
			state.stopFailures += 1;
			bump(state.stopFailuresByStep, stepName);
		}
	};
	if (timer != null) clearInterval(timer);
	timer = null;
	guard('cancel-animation-frame', () => {
		if (rafId != null) globalThis.cancelAnimationFrame?.(rafId);
	});
	rafId = null;
	// A disconnect that throws keeps its handle for the next
	// stop to retry; dropping it would leak a live observer
	// into every later open with nothing naming it.
	const remaining: typeof observers = [];
	for (const entry of observers) {
		try {
			entry.observer.disconnect();
		} catch {
			state.stopFailures += 1;
			bump(state.stopFailuresByStep, `observer-disconnect-${entry.type}`);
			remaining.push(entry);
		}
	}
	observers = remaining;
	for (const [type, listener] of windowListeners) {
		guard(`window-listener-${type}`, () => globalThis.removeEventListener?.(type, listener));
	}
	guard('devicechange-listener', () => {
		globalThis.navigator?.mediaDevices?.removeEventListener?.('devicechange', onDeviceChange);
	});
	// No context was created, so none is closed: freeze the
	// observation and detach the one listener. A failed
	// detach keeps the handle (listenerDetachPending in the
	// output) and is retried on the next start/stop.
	freezeProbeAdvances();
	detachObservedListener();
}

/** Start one popup session; returns its idempotent stop. */
export function startAudioDebugSession(): () => void {
	state.opens += 1;
	state.active += 1;
	if (state.active === 1) {
		state.openedAtMonoMs = performance.now();
		startMeasuring();
	}
	let stopped = false;
	return () => {
		if (stopped) return;
		stopped = true;
		state.closes += 1;
		state.active = Math.max(0, state.active - 1);
		if (state.active === 0) {
			if (state.openedAtMonoMs != null) state.totalOpenMs += Math.max(0, performance.now() - state.openedAtMonoMs);
			state.openedAtMonoMs = null;
			stopMeasuring();
		}
	};
}

/** Debug-text build cost, recorded only by the open popup. */
export function recordAudioDebugFormat(chars: number, lines: number, costMs: number): void {
	if (state.active === 0) {
		state.formatDroppedInactive += 1;
		return;
	}
	state.formatCount += 1;
	recordDistribution(state.formatCosts, Math.max(0, costMs));
	state.formatCharsMax = Math.max(state.formatCharsMax, chars);
	state.formatLinesMax = Math.max(state.formatLinesMax, lines);
}

function round1(value: number): number {
	return Math.round(value * 10) / 10;
}

function round3(value: number): number {
	return Math.round(value * 1000) / 1000;
}

/** Percentiles are RETAINED-WINDOW only and say so; count,
 * average, max and threshold counts are lifetime and survive
 * eviction. Quantile definition: linear interpolation
 * between closest ranks (type 7, the R/NumPy default) --
 * h = (n - 1) * q over the sorted window, interpolating
 * between floor(h) and ceil(h). The old floor(q * n) index
 * was biased upward and returned the max for p95 whenever
 * n <= 20 and p99 whenever n <= 100; type 7 equals the max
 * only at q = 1 or n = 1. */
function distributionText(distribution: DistributionState): Record<string, unknown> {
	const retained = distribution.retainedMs;
	const sorted = [...retained].sort((a, b) => a - b);
	const quantile = (q: number): number | null => {
		if (sorted.length === 0) return null;
		const h = (sorted.length - 1) * q;
		const low = Math.floor(h);
		const high = Math.ceil(h);
		const lowValue = sorted[low] ?? 0;
		const highValue = sorted[high] ?? lowValue;
		return round1(lowValue + (highValue - lowValue) * (h - low));
	};
	return {
		totalCount: distribution.totalCount,
		retainedCount: retained.length,
		retainedCap: DISTRIBUTION_CAP,
		evictedCount: distribution.evictedCount,
		avgMs:
			distribution.totalCount === 0
				? null
				: round1(distribution.totalMs / distribution.totalCount),
		maxMs: distribution.maxMs == null ? null : round1(distribution.maxMs),
		over16: distribution.over16,
		over33: distribution.over33,
		over50: distribution.over50,
		over100: distribution.over100,
		over250: distribution.over250,
		retainedAvgMs:
			retained.length === 0
				? null
				: round1(retained.reduce((sum, value) => sum + value, 0) / retained.length),
		retainedP50Ms: quantile(0.5),
		retainedP95Ms: quantile(0.95),
		retainedP99Ms: quantile(0.99),
		retainedMaxMs: sorted.length === 0 ? null : round1(sorted[sorted.length - 1] ?? 0),
		recentCap: RECENT_ENTRY_CAP,
		recentMs: retained.slice(-RECENT_ENTRY_CAP).map(round1),
		maxAtMonoMs: distribution.maxAtMonoMs == null ? null : Math.round(distribution.maxAtMonoMs),
		lastOver50AtMonoMs:
			distribution.lastOver50AtMonoMs == null ? null : Math.round(distribution.lastOver50AtMonoMs),
	};
}

function aggregateText(aggregate: EntryAggregate): Record<string, unknown> {
	return {
		count: aggregate.count,
		totalMs: round1(aggregate.totalMs),
		avgMs: aggregate.count === 0 ? null : round1(aggregate.totalMs / aggregate.count),
		maxMs: round1(aggregate.maxMs),
		over50: aggregate.over50,
		over100: aggregate.over100,
		over250: aggregate.over250,
		// count/max/over above are lifetime; only this tail is
		// capped, and the cap rides beside it.
		recentCap: RECENT_ENTRY_CAP,
		recentEvictedCount: Math.max(0, aggregate.count - aggregate.recentDurationsMs.length),
		recentDurationsMs: aggregate.recentDurationsMs.map(round1),
		lastStartMonoMs: aggregate.lastStartMonoMs == null ? null : Math.round(aggregate.lastStartMonoMs),
		maxStartMonoMs: aggregate.maxStartMonoMs == null ? null : Math.round(aggregate.maxStartMonoMs),
	};
}

function typeAggregateText(aggregate: TypeAggregate): Record<string, unknown> {
	return {
		count: aggregate.count,
		totalMs: round1(aggregate.totalMs),
		avgMs: aggregate.count === 0 ? null : round1(aggregate.totalMs / aggregate.count),
		maxMs: round1(aggregate.maxMs),
	};
}

function performanceSnapshot(): Record<string, unknown> {
	const perf = globalThis.performance;
	if (perf == null) return {available: false};
	try {
		return performanceSnapshotInner(perf);
	} catch {
		return {available: false, readFailed: true};
	}
}

function performanceSnapshotInner(perf: Performance): Record<string, unknown> {
	const navigation = perf.getEntriesByType?.('navigation')?.[0] as
		| PerformanceNavigationTiming
		| undefined;
	const resources = (perf.getEntriesByType?.('resource') ?? []) as Array<PerformanceResourceTiming>;
	const byInitiator: Record<string, number> = {};
	let resourceTotalMs = 0;
	let resourceMaxMs = 0;
	let transferBytes = 0;
	let encodedBytes = 0;
	let decodedBytes = 0;
	let invalidInitiatorResources = 0;
	let resourcesMissingSizeFields = 0;
	for (const resource of resources) {
		// Initiator kind only, never the resource name/URL. A
		// shape that fails validation is a named invalid count,
		// not an `other` bucket.
		if (/^[a-z][a-z0-9_-]{0,31}$/.test(resource.initiatorType)) {
			byInitiator[resource.initiatorType] = (byInitiator[resource.initiatorType] ?? 0) + 1;
		} else {
			invalidInitiatorResources += 1;
		}
		resourceTotalMs += resource.duration;
		resourceMaxMs = Math.max(resourceMaxMs, resource.duration);
		if (
			resource.transferSize == null ||
			resource.encodedBodySize == null ||
			resource.decodedBodySize == null
		) {
			// Summed as 0 below, but named: a missing size and a
			// measured 0 must not read the same.
			resourcesMissingSizeFields += 1;
		}
		transferBytes += resource.transferSize ?? 0;
		encodedBytes += resource.encodedBodySize ?? 0;
		decodedBytes += resource.decodedBodySize ?? 0;
	}
	return {
		available: true,
		nowMs: round1(perf.now()),
		navigationType: navigation?.type ?? null,
		redirectCount: navigation?.redirectCount ?? null,
		domInteractiveMs: navigation == null ? null : round1(navigation.domInteractive),
		domContentLoadedMs: navigation == null ? null : round1(navigation.domContentLoadedEventEnd),
		domCompleteMs: navigation == null ? null : round1(navigation.domComplete),
		loadEventEndMs: navigation == null ? null : round1(navigation.loadEventEnd),
		responseEndMs: navigation == null ? null : round1(navigation.responseEnd),
		transferBytes: navigation?.transferSize ?? null,
		resources: resources.length,
		resourcesByInitiator: byInitiator,
		invalidInitiatorResources,
		resourcesMissingSizeFields,
		resourceTotalMs: round1(resourceTotalMs),
		resourceMaxMs: round1(resourceMaxMs),
		resourceTransferBytes: transferBytes,
		resourceEncodedBytes: encodedBytes,
		resourceDecodedBytes: decodedBytes,
		marks: perf.getEntriesByType?.('mark')?.length ?? null,
		measures: perf.getEntriesByType?.('measure')?.length ?? null,
	};
}

function codecCapabilities(): Record<string, unknown> {
	const rtc = globalThis.RTCRtpSender as
		| {getCapabilities?: (kind: string) => RTCRtpCapabilities | null}
		| undefined;
	const receiver = globalThis.RTCRtpReceiver as
		| {getCapabilities?: (kind: string) => RTCRtpCapabilities | null}
		| undefined;
	const summarize = (
		capabilities: RTCRtpCapabilities | null | undefined,
	): Record<string, unknown> | null => {
		if (capabilities == null) return null;
		let invalidCodecCount = 0;
		// Structured, never one glued label: "audio-opus-192000-2ch"
		// carries a 6-digit run, which the paste formatter must
		// treat as id-shaped and collapse to `other` -- the codec
		// that named the hop vanished. Numbers stay numbers, the
		// two mime segments are validated labels, and no
		// sdpFmtpLine or other raw identifier is read at all.
		const codecs = new Map<string, Record<string, unknown>>();
		for (const codec of capabilities.codecs) {
			const segments = codec.mimeType.toLowerCase().split('/');
			const mediaType = segments.length === 2 ? segments[0] : undefined;
			const subtype = segments.length === 2 ? segments[1] : undefined;
			const clockRate = codec.clockRate ?? null;
			const channels = codec.channels ?? null;
			const valid =
				mediaType != null &&
				subtype != null &&
				/^[a-z][a-z0-9-]{0,15}$/.test(mediaType) &&
				/^[a-z0-9][a-z0-9-]{0,31}$/.test(subtype) &&
				(clockRate == null ||
					(Number.isInteger(clockRate) && clockRate > 0 && clockRate <= 1_000_000)) &&
				(channels == null || (Number.isInteger(channels) && channels > 0 && channels <= 64));
			if (!valid || mediaType == null || subtype == null) {
				invalidCodecCount += 1;
				continue;
			}
			codecs.set(`${mediaType}/${subtype}/${clockRate}/${channels}`, {
				mediaType,
				subtype,
				clockRate,
				channels,
			});
		}
		return {
			codecs: [...codecs.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, codec]) => codec),
			codecCount: capabilities.codecs.length,
			duplicateCodecCount: capabilities.codecs.length - invalidCodecCount - codecs.size,
			invalidCodecCount,
			// Count only: extension URIs are URLs and never enter.
			headerExtensions: capabilities.headerExtensions.length,
		};
	};
	try {
		return {
			senderAudio: summarize(rtc?.getCapabilities?.('audio')),
			senderVideo: summarize(rtc?.getCapabilities?.('video')),
			receiverAudio: summarize(receiver?.getCapabilities?.('audio')),
			receiverVideo: summarize(receiver?.getCapabilities?.('video')),
		};
	} catch {
		return {readFailed: true};
	}
}

function capabilitySnapshot(): Record<string, unknown> {
	const nav = globalThis.navigator as
		| (Navigator & {
				deviceMemory?: number;
				mediaDevices?: MediaDevices;
				userActivation?: {hasBeenActive: boolean; isActive: boolean};
		  })
		| undefined;
	const memory = (globalThis.performance as Performance & {
		memory?: {usedJSHeapSize: number; totalJSHeapSize: number; jsHeapSizeLimit: number};
	} | undefined)?.memory;
	let constraints: MediaTrackSupportedConstraints | undefined;
	let supportedConstraintsReadFailed = false;
	try {
		constraints = nav?.mediaDevices?.getSupportedConstraints?.();
	} catch {
		supportedConstraintsReadFailed = true;
	}
	const constraintEntries = constraints == null ? null : Object.entries(constraints);
	const constraintKeys =
		constraintEntries == null
			? null
			: constraintEntries.filter(([, supported]) => supported).map(([key]) => key);
	// The false side is evidence too (which constraint the
	// platform refuses), not a silent filter.
	const unsupportedConstraintKeys =
		constraintEntries == null
			? null
			: constraintEntries.filter(([, supported]) => !supported).map(([key]) => key);
	const unsupportedConstraints =
		unsupportedConstraintKeys == null
			? null
			: unsupportedConstraintKeys
					.filter((key) => /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(key))
					.sort();
	const supportedConstraints =
		constraintKeys == null
			? null
			: constraintKeys.filter((key) => /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(key)).sort();
	const supportedConstraintInvalidCount =
		constraintKeys == null || supportedConstraints == null
			? null
			: constraintKeys.length - supportedConstraints.length;
	const unsupportedConstraintInvalidCount =
		unsupportedConstraintKeys == null || unsupportedConstraints == null
			? null
			: unsupportedConstraintKeys.length - unsupportedConstraints.length;
	let supportedEntryTypes: Array<string> | null = null;
	let supportedEntryTypeInvalidCount: number | null = null;
	let supportedEntryTypesReadFailed = false;
	try {
		if (typeof PerformanceObserver === 'function') {
			const all = [...(PerformanceObserver.supportedEntryTypes ?? [])];
			supportedEntryTypes = all.filter((type) => /^[a-z][a-z0-9-]{0,31}$/.test(type)).sort();
			supportedEntryTypeInvalidCount = all.length - supportedEntryTypes.length;
		}
	} catch {
		supportedEntryTypes = null;
		supportedEntryTypesReadFailed = true;
	}
	const media = (query: string): boolean | null => {
		try {
			return globalThis.matchMedia?.(query).matches ?? null;
		} catch {
			return null;
		}
	};
	const mb = (bytes: number | undefined): number | null =>
		bytes == null ? null : round1(bytes / 1_048_576);
	const screenInfo = globalThis.screen;
	return {
		visibility: globalThis.document?.visibilityState ?? null,
		documentHidden: globalThis.document?.hidden ?? null,
		hasFocus: globalThis.document?.hasFocus?.() ?? null,
		online: nav?.onLine ?? null,
		userActivationHasBeenActive: nav?.userActivation?.hasBeenActive ?? null,
		userActivationIsActive: nav?.userActivation?.isActive ?? null,
		hardwareConcurrency: nav?.hardwareConcurrency ?? null,
		deviceMemoryGb: nav?.deviceMemory ?? null,
		maxTouchPoints: nav?.maxTouchPoints ?? null,
		heapUsedMb: mb(memory?.usedJSHeapSize),
		heapTotalMb: mb(memory?.totalJSHeapSize),
		heapLimitMb: mb(memory?.jsHeapSizeLimit),
		heapUsedMinMb: state.heapUsedMinMb == null ? null : round1(state.heapUsedMinMb),
		heapUsedMaxMb: state.heapUsedMaxMb == null ? null : round1(state.heapUsedMaxMb),
		viewportWidth: globalThis.innerWidth ?? null,
		viewportHeight: globalThis.innerHeight ?? null,
		outerWidth: globalThis.outerWidth ?? null,
		outerHeight: globalThis.outerHeight ?? null,
		screenWidth: screenInfo?.width ?? null,
		screenHeight: screenInfo?.height ?? null,
		screenAvailWidth: screenInfo?.availWidth ?? null,
		screenAvailHeight: screenInfo?.availHeight ?? null,
		colorDepth: screenInfo?.colorDepth ?? null,
		pixelDepth: screenInfo?.pixelDepth ?? null,
		orientationType: screenInfo?.orientation?.type ?? null,
		devicePixelRatio: globalThis.devicePixelRatio ?? null,
		secureContext: globalThis.isSecureContext ?? null,
		crossOriginIsolated: globalThis.crossOriginIsolated ?? null,
		pointerFine: media('(pointer: fine)'),
		pointerCoarse: media('(pointer: coarse)'),
		hoverHover: media('(hover: hover)'),
		// No reduced-motion / forced-colors: accessibility
		// preferences can indicate disability and name no
		// audio hop (see header).
		darkColorScheme: media('(prefers-color-scheme: dark)'),
		audioContext: typeof globalThis.AudioContext === 'function',
		offlineAudioContext: typeof globalThis.OfflineAudioContext === 'function',
		audioWorklet: typeof globalThis.AudioWorkletNode === 'function',
		rtcPeerConnection: typeof globalThis.RTCPeerConnection === 'function',
		mediaStreamTrackProcessor:
			typeof (globalThis as {MediaStreamTrackProcessor?: unknown}).MediaStreamTrackProcessor === 'function',
		mediaStreamTrackGenerator:
			typeof (globalThis as {MediaStreamTrackGenerator?: unknown}).MediaStreamTrackGenerator === 'function',
		sharedArrayBuffer: typeof globalThis.SharedArrayBuffer === 'function',
		webAssembly: typeof globalThis.WebAssembly === 'object',
		clipboardWrite: typeof nav?.clipboard?.writeText === 'function',
		mediaDevices: nav?.mediaDevices != null,
		getUserMedia: typeof nav?.mediaDevices?.getUserMedia === 'function',
		getDisplayMedia: typeof nav?.mediaDevices?.getDisplayMedia === 'function',
		supportedEntryTypes,
		supportedEntryTypeInvalidCount,
		supportedEntryTypesReadFailed,
		supportedConstraints,
		unsupportedConstraints,
		unsupportedConstraintInvalidCount,
		supportedConstraintCount: supportedConstraints?.length ?? null,
		supportedConstraintInvalidCount,
		supportedConstraintsReadFailed,
		rtcCapabilities: codecCapabilities(),
	};
}

export function getAudioDebugSessionDiagnostics(nowMonoMs: number = performance.now()): Record<string, unknown> {
	const probe = state.audioProbe;
	// One monotonic "now" for every age and advance in this
	// snapshot: wall-clock steps fabricate or erase freshness,
	// and two clocks in one copy cannot be compared.
	const ageMs = (atMonoMs: number | null): number | null =>
		atMonoMs == null ? null : Math.max(0, Math.round(nowMonoMs - atMonoMs));
	// A pending-detach handle is still live after close, but the
	// observation ended at close: closed snapshots report the
	// frozen advances, never a growing clock beside a stale state.
	const liveObservation = observedContext != null && state.active > 0;
	const contextClockAdvanceSec =
		!liveObservation || observedContext == null
			? probe.finalContextClockAdvanceSec
			: probe.observedContextTimeSec == null
				? null
				: round3(observedContext.currentTime - probe.observedContextTimeSec);
	const monotonicAdvanceSec =
		!liveObservation
			? probe.finalMonotonicAdvanceSec
			: probe.observedAtMonoMs == null
				? null
				: round3((nowMonoMs - probe.observedAtMonoMs) / 1000);
	const currentOpenMs =
		state.openedAtMonoMs == null ? 0 : Math.max(0, nowMonoMs - state.openedAtMonoMs);
	return {
		// Session identity without an id: the page-load epoch
		// (performance.timeOrigin) differs on every renderer
		// restart/reload, so long-term log entries from two
		// sessions can never be read as one run, and uptime
		// dates every cumulative counter in the copy.
		// wallClockStepMs = wall now minus (origin + monotonic
		// now): an NTP/manual step (or sleep on a clock that
		// pauses monotonic) shows here instead of silently
		// shifting every wall stamp against the mono ones.
		rendererStartedAtMs: Math.round(performance.timeOrigin),
		rendererUptimeMs: Math.round(nowMonoMs),
		wallClockStepMs: Math.round(Date.now() - (performance.timeOrigin + nowMonoMs)),
		measuring: state.active > 0,
		activeSessions: state.active,
		opens: state.opens,
		closes: state.closes,
		currentOpenMs,
		// Total includes the current open; completed-only
		// beside currentOpenMs read as a smaller total.
		totalOpenMs: state.totalOpenMs + currentOpenMs,
		startFailures: state.startFailures,
		startFailuresByStep: {...state.startFailuresByStep},
		stopFailures: state.stopFailures,
		stopFailuresByStep: {...state.stopFailuresByStep},
		quantileDefinition: 'linear-interpolation-type7',
		sampleIntervalMs: SAMPLE_MS,
		samples: state.samples,
		lastSampleAgeMs: ageMs(state.lastSampleAtMonoMs),
		eventLoopDelay: distributionText(state.eventLoopDelays),
		frames: state.frames,
		framesDroppedInactive: state.framesDroppedInactive,
		lastFrameAgeMs: ageMs(state.lastFrameAtMonoMs),
		frameInterval: distributionText(state.frameIntervals),
		// Every buffered-entry gate outcome by reason and type,
		// plus the thresholds under which the browser delivers
		// nothing at all (the one loss no counter here can see).
		entryGates: Object.fromEntries(
			Object.entries(state.entryGates)
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([type, gate]) => [
					type,
					{
						accepted: gate.accepted,
						droppedBeforeHighWater: gate.droppedBeforeHighWater,
						droppedReplayAtHighWater: gate.droppedReplayAtHighWater,
						droppedInvalid: gate.droppedInvalid,
						lastStartMs: gate.lastStartMs < 0 ? null : round1(gate.lastStartMs),
						atLastStart: gate.atLastStart,
						pendingReplaySkips: gate.skipAtLastStart,
					},
				]),
		),
		entryDurationThresholdsMs: {
			event: EVENT_DURATION_THRESHOLD_MS,
			longtask: 50,
			'long-animation-frame': 50,
		},
		belowThresholdEntries: 'not-delivered-by-browser',
		longTasks: aggregateText(state.longTasks),
		longAnimationFrames: aggregateText(state.longAnimationFrames),
		layoutShifts: state.layoutShifts,
		layoutShiftTotal: round3(state.layoutShiftTotal),
		layoutShiftMax: round3(state.layoutShiftMax),
		layoutShiftsWithRecentInput: state.layoutShiftsWithRecentInput,
		layoutShiftRecentInputTotal: round3(state.layoutShiftRecentInputTotal),
		layoutShiftsMissingValue: state.layoutShiftsMissingValue,
		paintEntries: state.paintEntries,
		paintEntriesByKind: {...state.paintEntriesByKind},
		paintInvalidKindEntries: state.paintInvalidKindEntries,
		firstPaintMs: state.firstPaintMs == null ? null : round1(state.firstPaintMs),
		firstContentfulPaintMs:
			state.firstContentfulPaintMs == null ? null : round1(state.firstContentfulPaintMs),
		firstInputs: state.firstInputs,
		firstInputDelayMaxMs: round1(state.firstInputDelayMaxMs),
		firstInputsByType: {...state.firstInputsByType},
		firstInputsOutsideAllowlist: state.firstInputsOutsideAllowlist,
		firstInputsMissingProcessingStart: state.firstInputsMissingProcessingStart,
		eventEntries: state.eventEntries,
		eventDurationMaxMs: round1(state.eventDurationMaxMs),
		eventEntriesByType: Object.fromEntries(
			Object.entries(state.eventEntriesByType)
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([type, aggregate]) => [type, typeAggregateText(aggregate)]),
		),
		eventEntriesOutsideAllowlist: typeAggregateText(state.eventEntriesOutsideAllowlist),
		// Copies: a held snapshot must not mutate under the
		// reader, and a reader must not mutate session state.
		observerActiveTypes: observers.map((entry) => entry.type),
		observerTypesEverStarted: [...state.observerTypes],
		observerUnsupportedTypes: [...state.observerUnsupportedTypes],
		observerUnavailableOpens: state.observerUnavailableOpens,
		observerErrors: state.observerErrors,
		observerErrorsByType: {...state.observerErrorsByType},
		observerRetainedReuseByType: {...state.observerRetainedReuseByType},
		enumerateAttempts: state.enumerateAttempts,
		enumerateFailures: state.enumerateFailures,
		enumerateUnavailable: state.enumerateUnavailable,
		enumeratePending: state.enumeratePending,
		enumerateDroppedStaleResults: state.enumerateDroppedStaleResults,
		enumerateDroppedStaleFailures: state.enumerateDroppedStaleFailures,
		deviceChanges: state.deviceChanges,
		devicesReadAgeMs: ageMs(state.devicesReadAtMonoMs),
		devices:
			state.devices == null ? null : {...state.devices, kinds: {...state.devices.kinds}},
		heapSamples: state.heapSamples,
		heapUnavailableSamples: state.heapUnavailableSamples,
		eventCounts: {...state.eventCounts},
		errorCounts: {...state.errorCounts},
		eventRingCap: EVENT_RING_CAP,
		eventRingTypeCap: EVENT_RING_TYPE_CAP,
		eventRingRetainedCount: state.events.length,
		ringEvictedByType: {...state.ringEvictedByType},
		ringThrottledByType: {...state.ringThrottledByType},
		recentEvents: state.events.map((event) => ({
			type: event.type,
			ageMs: Math.max(0, Math.round(nowMonoMs - event.atPerformanceMs)),
			detail: event.detail,
		})),
		formatCount: state.formatCount,
		formatDroppedInactive: state.formatDroppedInactive,
		formatCost: distributionText(state.formatCosts),
		formatCharsMax: state.formatCharsMax,
		formatLinesMax: state.formatLinesMax,
		audioProbe: {
			// Existing shared voice context or nothing: the popup
			// creates/resumes/closes no realtime context and so
			// never wakes the default output device. With no
			// context the realtime fields stay null and a fresh
			// context's ability to start is explicitly unmeasured.
			probeMode: 'existing-shared-voice-only',
			realtimeContextCreated: false,
			freshContextStartProof: 'not-measured',
			existingContextChecks: probe.existingContextChecks,
			existingContextFoundChecks: probe.existingContextFoundChecks,
			existingContextMissingChecks: probe.existingContextMissingChecks,
			existingContextReadFailures: probe.existingContextReadFailures,
			contextsObserved: probe.contextsObserved,
			observedContextsClosed: probe.observedContextsClosed,
			observationActive: observedContext != null && state.active > 0,
			listenerDetachPending: observedContext != null && state.active === 0,
			listenerDetachFailures: probe.listenerDetachFailures,
			probeBlockedByPendingDetach: probe.probeBlockedByPendingDetach,
			state: observedContext?.state ?? probe.state,
			sampleRate: probe.sampleRate,
			destinationChannels: probe.destinationChannels,
			destinationMaxChannels: probe.destinationMaxChannels,
			channelInterpretation: probe.channelInterpretation,
			stateChanges: probe.stateChanges,
			stateChangesWhileClosed: probe.stateChangesWhileClosed,
			contextClockAdvanceSec,
			monotonicAdvanceSec,
			offlineAttempts: probe.offlineAttempts,
			offlineFailures: probe.offlineFailures,
			offlineUnavailable: probe.offlineUnavailable,
			offlinePending: probe.offlinePending,
			offlineDroppedStaleResults: probe.offlineDroppedStaleResults,
			offlineDroppedStaleFailures: probe.offlineDroppedStaleFailures,
			offlineRenderedAgeMs: ageMs(probe.offlineRenderedAtMonoMs),
			offlineRenderMs: probe.offlineRenderMs == null ? null : round1(probe.offlineRenderMs),
			offlineRenderedFrames: probe.offlineRenderedFrames,
			offlineRenderedPeak:
				probe.offlineRenderedPeak == null ? null : round3(probe.offlineRenderedPeak),
		},
		performanceSnapshot: performanceSnapshot(),
		capabilities: capabilitySnapshot(),
	};
}
