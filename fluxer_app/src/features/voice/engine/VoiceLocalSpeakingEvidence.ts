// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Local speaking (green indicator) evidence — 04 ruling,
 * 2026-12-18: the green must be SEND evidence, never a
 * fixed-open gate, never an analyser tap alone on the
 * Studio path, and never the saved VAD threshold wired
 * in without a ruling. Real-device failure behind this:
 * mixer mute / input volume 0 left the green lit because
 * both detector call sites passed `open: true`, which
 * short-circuited every level measurement.
 *
 * Studio Master truth is the post-send hop itself: the
 * publish worklet's rendered-output counters (frames
 * actually written toward the destination track, after
 * mixer mute/fader/preamp AND the post-master call-mute/
 * PTT engine gate, reported every 100 ms of processed
 * audio). A report lights the green only when the audible
 * rendered-frame counter ADVANCED since the previous
 * report and the interval peak (renderedPeakSinceReport,
 * never the cumulative renderedPeak, which can never go
 * back down) reached the attack threshold. Silence,
 * volume 0, mixer mute, a frozen context or a dead
 * worklet all stop the delta, so the green extinguishes
 * inside a bounded time (one 100 ms report + the release
 * hold + one 50 ms detector tick) instead of latching.
 *
 * Thresholds, aligned to existing meter bases and stated
 * explicitly (not the saved VAD slider). Basis is PEAK,
 * not RMS (04 ruling): the Studio level below is the
 * post-send Master OUT interval peak of real rendered PCM.
 * No RMS is computed or claimed on the Studio path; the
 * standard mic analyser's RMS hysteresis is a separate
 * basis and rides in separately named debug fields.
 * - Attack: interval peak >= -60 dBFS (boundary INCLUSIVE:
 *   a peak exactly at -60 dBFS attacks; any peak below it,
 *   however close, does not), the mixer meter
 *   floor (ChannelStrip METER_FLOOR_DB). Below it the
 *   Master meter itself shows nothing, so the green and
 *   the visible chain agree. The audible-delta condition
 *   additionally requires frames at/above the worklet's
 *   -80 dBFS rendered-audible definition, so a peak field
 *   without rendered frames behind it never lights.
 * - Sustain: while lit, an interval peak >= -66 dBFS
 *   (boundary inclusive likewise; below it the hold is not
 *   refreshed), 6 dB of level hysteresis, with an advancing audible
 *   counter refreshes the hold, so speech hovering at
 *   the attack line does not flicker.
 * - Release: the green holds POST_SEND_RELEASE_HOLD_MS
 *   past the detector tick that consumed the last
 *   above-sustain report, then goes out. The report's peak
 *   covers the preceding ~100 ms interval, but the hold
 *   anchors at consumption time, not at the interval end,
 *   so total lit time past the last above-sustain audio
 *   can exceed the hold by up to one report interval plus
 *   one detector tick — stated, not hidden in "preceding".
 * - Stale: no fresh worklet report for
 *   POST_SEND_REPORT_STALE_MS (3+ missed 100 ms reports)
 *   is a frozen/dead send hop and extinguishes outright.
 *   Freshness/hold ages DECIDE on the monotonic clock
 *   (worklet mono receipt stamp + detector performance.now()):
 *   a wall-clock step neither extends the green past a dead
 *   hop nor extinguishes a live one early. Wall stamps stay
 *   display-only; the wall base is only the fallback for a
 *   sample without a mono stamp.
 *
 * Known limit, stated not hidden: genuinely sent audio
 * whose interval peak never reaches -60 dBFS (a whisper
 * far under the meter floor) does not light the green.
 * That is the meter-floor contract, not proof of no send;
 * the debug section carries the raw delta/peak so the
 * distinction stays visible.
 */

export const POST_SEND_ATTACK_PEAK_DB = -60;
export const POST_SEND_SUSTAIN_PEAK_DB = -66;
export const POST_SEND_ATTACK_PEAK = 10 ** (POST_SEND_ATTACK_PEAK_DB / 20);
export const POST_SEND_SUSTAIN_PEAK = 10 ** (POST_SEND_SUSTAIN_PEAK_DB / 20);
export const POST_SEND_RELEASE_HOLD_MS = 180;
export const POST_SEND_REPORT_STALE_MS = 350;

/** One fresh read of the Master publish-worklet counters.
 * Structural subset of StudioWorkletProofCounters so this
 * module stays pure and testable without the bridge. */
export interface PostSendWorkletSample {
	readonly renderedFrames: number;
	readonly renderedAudibleFrames: number;
	readonly renderedNonSilentFrames: number;
	/** Interval peak since the previous report (linear). */
	readonly renderedPeakSinceReport: number;
	readonly lastReportAtMs: number;
	/** Monotonic receipt stamp (performance.now() at parse). */
	readonly lastReportMonoMs?: number;
}

export interface PostSendSpeakingState {
	readonly speaking: boolean;
	/** Last report identity consumed (null = none yet). */
	readonly reportAtMs: number | null;
	readonly renderedFrames: number | null;
	readonly audibleFrames: number | null;
	readonly nonSilentFrames: number | null;
	/** Deltas of the last consumed report (null before the
	 * first comparable pair / after a re-baseline). */
	readonly audibleDelta: number | null;
	readonly nonSilentDelta: number | null;
	readonly intervalPeak: number | null;
	/** When a report last carried above-sustain audio. */
	readonly lastAboveAtMs: number | null;
	/** Counter resets re-baselined (worklet/track restart). */
	readonly rebaselines: number;
}

export const INITIAL_POST_SEND_SPEAKING: PostSendSpeakingState = {
	speaking: false,
	reportAtMs: null,
	renderedFrames: null,
	audibleFrames: null,
	nonSilentFrames: null,
	audibleDelta: null,
	nonSilentDelta: null,
	intervalPeak: null,
	lastAboveAtMs: null,
	rebaselines: 0,
};

function held(state: PostSendSpeakingState, nowMs: number): boolean {
	return (
		state.speaking &&
		state.lastAboveAtMs != null &&
		nowMs - state.lastAboveAtMs < POST_SEND_RELEASE_HOLD_MS
	);
}

/**
 * Advance the Studio post-send speaking verdict.
 * `sample` null = no worklet counters (not started / no
 * report yet): silent, never assumed. `live` false =
 * the send surface itself is not live (track ended or
 * disabled, publication absent, destination muted,
 * context not running): silent outright, whatever the
 * counters last said, and the baseline drops so a later
 * recovery must prove a fresh delta instead of reviving
 * a pre-outage interval. Pure. The DECISION timeline is
 * monotonic when the sample carries `lastReportMonoMs` and
 * the caller passes `monoNowMs` (production always does);
 * `reportAtMs`/`lastAboveAtMs` in the state are stamps on
 * that one timeline. Wall `nowMs` is the no-mono fallback.
 */
export function advancePostSendSpeaking(
	state: PostSendSpeakingState,
	sample: PostSendWorkletSample | null,
	live: boolean,
	nowMs: number,
	monoNowMs?: number,
): PostSendSpeakingState {
	if (!live || sample == null) {
		return {...INITIAL_POST_SEND_SPEAKING, rebaselines: state.rebaselines};
	}
	const mono = sample.lastReportMonoMs != null && monoNowMs != null;
	const decisionNowMs = mono ? (monoNowMs as number) : nowMs;
	const reportAtMs = mono ? (sample.lastReportMonoMs as number) : sample.lastReportAtMs;
	// Frozen hop: reports stopped (or an unmeasurable negative
	// age). Extinguish outright and drop the baseline
	// (recovery re-proves from a delta).
	if (decisionNowMs - reportAtMs > POST_SEND_REPORT_STALE_MS || decisionNowMs < reportAtMs) {
		return {
			...INITIAL_POST_SEND_SPEAKING,
			rebaselines: state.rebaselines,
			reportAtMs,
		};
	}
	const sameReport =
		state.reportAtMs === reportAtMs && state.renderedFrames === sample.renderedFrames;
	if (sameReport) {
		// No new evidence this tick: only the release hold
		// can change the verdict.
		return {...state, speaking: held(state, decisionNowMs)};
	}
	const comparable =
		state.audibleFrames != null &&
		state.nonSilentFrames != null &&
		state.renderedFrames != null &&
		sampleCountersForward(state, sample);
	if (!comparable) {
		// First report, or counters went backwards (worklet/
		// track restart, episode reset): re-baseline WITHOUT
		// lighting — the interval peak alone, with no delta
		// behind it, is not send evidence. The next 100 ms
		// report proves or refutes.
		const reset = state.audibleFrames != null;
		return {
			speaking: false,
			reportAtMs,
			renderedFrames: sample.renderedFrames,
			audibleFrames: sample.renderedAudibleFrames,
			nonSilentFrames: sample.renderedNonSilentFrames,
			audibleDelta: null,
			nonSilentDelta: null,
			intervalPeak: sample.renderedPeakSinceReport,
			lastAboveAtMs: null,
			rebaselines: state.rebaselines + (reset ? 1 : 0),
		};
	}
	const audibleDelta = sample.renderedAudibleFrames - (state.audibleFrames ?? 0);
	const nonSilentDelta = sample.renderedNonSilentFrames - (state.nonSilentFrames ?? 0);
	const peak = sample.renderedPeakSinceReport;
	const advanced = audibleDelta > 0;
	const attack = advanced && peak >= POST_SEND_ATTACK_PEAK;
	const sustain = advanced && peak >= POST_SEND_SUSTAIN_PEAK;
	const speakingNow = attack || (state.speaking && sustain) || held(state, decisionNowMs);
	return {
		speaking: speakingNow,
		reportAtMs,
		renderedFrames: sample.renderedFrames,
		audibleFrames: sample.renderedAudibleFrames,
		nonSilentFrames: sample.renderedNonSilentFrames,
		audibleDelta,
		nonSilentDelta,
		intervalPeak: peak,
		// Only audio that actually counts toward the lit
		// state refreshes the hold: sustain-level noise
		// while dark must not pre-arm a hold.
		lastAboveAtMs: attack || (state.speaking && sustain) ? decisionNowMs : state.lastAboveAtMs,
		rebaselines: state.rebaselines,
	};
}

function sampleCountersForward(
	state: PostSendSpeakingState,
	sample: PostSendWorkletSample,
): boolean {
	return (
		sample.renderedFrames >= (state.renderedFrames ?? 0) &&
		sample.renderedAudibleFrames >= (state.audibleFrames ?? 0) &&
		sample.renderedNonSilentFrames >= (state.nonSilentFrames ?? 0)
	);
}


/** Linear level as dBFS for diagnostics (the debug number
 * formatter rounds to 3 decimals, which would flatten
 * 0.0005 and 0.001 into the same text). Null = silence /
 * unknown, distinct from a measured level. */
export function speakingLevelDb(linear: number | null | undefined): number | null {
	if (linear == null || !Number.isFinite(linear) || linear <= 0) return null;
	return Math.round(20 * Math.log10(linear) * 10) / 10;
}

/**
 * Debug-popup snapshot of the local green, written by the
 * detector every tick. Counts, booleans and internal
 * labels only — no identity, device or track names, so
 * the audio-debug sanitizer keeps every field. SFU
 * isSpeaking rides beside the local verdict, separated:
 * for the local participant the post-send verdict governs
 * the display, and a stale SFU true beside a silent local
 * delta is exactly the disagreement this section names.
 */
export interface LocalSpeakingDiagnostics {
	readonly detectorActive: boolean;
	/** 'studio-post-send' | 'standard-track' | 'none'. */
	readonly source: string;
	readonly localSpeaking: boolean;
	readonly sfuSpeaking: boolean | null;
	readonly suppressed: boolean;
	readonly suppressionReason: string | null;
	readonly trackLive: boolean;
	readonly trackCurrent: boolean;
	readonly trackEnabled: boolean | null;
	readonly publicationPresent: boolean | null;
	readonly destinationMuted: boolean | null;
	readonly contextState: string | null;
	readonly renderedFrames: number | null;
	readonly audibleFrames: number | null;
	readonly nonSilentFrames: number | null;
	readonly audibleDelta: number | null;
	readonly nonSilentDelta: number | null;
	/** 'studio-master-out-peak' | 'standard-analyser-rms' |
	 * 'none': which basis the level/threshold fields use.
	 * Studio peak and standard RMS are never interchangeable
	 * and never share a field. */
	readonly levelBasis: string;
	/** Studio only: post-send Master OUT interval PEAK dBFS
	 * (not RMS). Null on the standard path. */
	readonly masterOutIntervalPeakDb: number | null;
	/** Studio only: peak attack/sustain thresholds (meter
	 * floor / floor-6 dB hysteresis). Null off Studio. */
	readonly masterOutPeakAttackThresholdDb: number | null;
	readonly masterOutPeakSustainThresholdDb: number | null;
	/** Standard mic only: analyser RMS dBFS and its RMS
	 * hysteresis threshold. Null on the Studio path, so a
	 * Studio copy can never read as an RMS measurement. */
	readonly standardAnalyserRmsDb: number | null;
	readonly standardRmsThresholdDb: number | null;
	readonly releaseHoldMs: number;
	readonly reportStaleMs: number;
	readonly lastReportAgeMs: number | null;
	readonly lastAboveAgeMs: number | null;
	readonly rebaselines: number;
	readonly updatedAtMs: number;
}

let localSpeakingDiagnostics: LocalSpeakingDiagnostics | null = null;

export function noteLocalSpeakingDiagnostics(next: LocalSpeakingDiagnostics): void {
	localSpeakingDiagnostics = next;
}

export function clearLocalSpeakingDiagnostics(nowMs: number): void {
	localSpeakingDiagnostics = {
		detectorActive: false,
		source: 'none',
		localSpeaking: false,
		sfuSpeaking: null,
		suppressed: false,
		suppressionReason: null,
		trackLive: false,
		trackCurrent: false,
		trackEnabled: null,
		publicationPresent: null,
		destinationMuted: null,
		contextState: null,
		renderedFrames: null,
		audibleFrames: null,
		nonSilentFrames: null,
		audibleDelta: null,
		nonSilentDelta: null,
		levelBasis: 'none',
		masterOutIntervalPeakDb: null,
		masterOutPeakAttackThresholdDb: null,
		masterOutPeakSustainThresholdDb: null,
		standardAnalyserRmsDb: null,
		standardRmsThresholdDb: null,
		releaseHoldMs: POST_SEND_RELEASE_HOLD_MS,
		reportStaleMs: POST_SEND_REPORT_STALE_MS,
		lastReportAgeMs: null,
		lastAboveAgeMs: null,
		rebaselines: localSpeakingDiagnostics?.rebaselines ?? 0,
		updatedAtMs: nowMs,
	};
}

/** Null before the detector ever ran (unknown, not dark). */
export function getLocalSpeakingDiagnostics(): LocalSpeakingDiagnostics | null {
	return localSpeakingDiagnostics;
}
