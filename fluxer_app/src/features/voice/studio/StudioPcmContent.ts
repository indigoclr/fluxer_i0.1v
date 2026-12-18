// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * PCM content / rate / AudioContext proof (single owner).
 *
 * Sender byte counters alone never prove what was sent: with
 * DTX off a suspended context, a starved worklet ring or a
 * dead PCM feed still emits silence packets whose counters
 * increase. Every publish/playback claim therefore also
 * carries content evidence from this meter — frames and
 * samples actually received, silent vs non-silent frames,
 * non-finite samples, peak, inter-frame gaps (jitter) and
 * the measured sample rate over a monotonic-clock window — plus
 * the AudioContext's ACTUAL sampleRate/state. A context
 * requested at 48 kHz may run at the device rate (44.1 kHz);
 * feeding it 48 kHz PCM unproven would play/send at the
 * wrong speed and pitch while every counter still advanced.
 */

export const STUDIO_PCM_SAMPLE_RATE = 48_000;
/** PCM older than this is not a live feed (5 ms engine frames:
 * 750 ms is 150 missed frames, far past IPC jitter, and short
 * enough that a stopped feed fails closed inside a second). */
export const STUDIO_PCM_FRESH_MS = 750;
/** Measured-rate window: long enough to average out IPC
 * batching, short enough to name a wrong-rate feed quickly. */
export const STUDIO_PCM_RATE_WINDOW_MS = 500;
/** Measured rate must stay within ±8% of 48 kHz. A 44.1 kHz
 * feed labelled 48 kHz (-8.125%) falls outside; IPC batching
 * over a 500 ms window stays well inside. */
export const STUDIO_PCM_RATE_TOLERANCE = 0.08;
/** Content must advance at least this many samples/channel
 * (10 ms) between proof baseline and claim. */
export const STUDIO_PCM_CONTENT_MIN_ADVANCE_SAMPLES = 480;
/** Inter-frame gap past this is counted as jitter evidence:
 * engine frames are 5 ms and the publish ring holds a 40 ms
 * prebuffer, so a >50 ms hole underruns the ring and is an
 * audible gap, not ordinary IPC jitter. It is always counted
 * (invalidJitterGaps), never absorbed into a rate average
 * that still reads 48 kHz. */
export const STUDIO_PCM_JITTER_MAX_GAP_MS = 50;
/** Jitter only becomes the named fail-closed failure when it
 * is sustained or severe. A single >50 ms IPC/main-thread
 * stall used to invalidate the feed for ~1 s, cancel a
 * claimed Master and force backoff + audible re-proof —
 * turning a ~10 ms ring underrun into seconds of no-send
 * (function lost, not protected). Sustained = this many
 * >50 ms gaps inside one measured window; severe = one gap
 * past STUDIO_PCM_JITTER_SEVERE_GAP_MS. Either lands
 * jitterValid=false until a full clean window completes. */
export const STUDIO_PCM_JITTER_INVALID_GAPS_PER_WINDOW = 5;
export const STUDIO_PCM_JITTER_SEVERE_GAP_MS = 250;
/** Shared audible threshold (-80 dBFS): ONE definition for
 * PCM content, worklet drawn and worklet rendered proof.
 * Non-zero residue below it is counted (nonSilentFrames)
 * but never audible proof: residue proved PCM while
 * rendered audible stayed 0 and activation failed unnamed. */
export const STUDIO_PCM_AUDIBLE_PEAK = 0.0001;
/** Rate-invalid needs this many CONSECUTIVE invalid windows:
 * one burst/catch-up window read 51915 Hz (+8.15%) and cut
 * a live share in seconds. Tolerance itself is unchanged. */
export const STUDIO_PCM_RATE_INVALID_CONSECUTIVE_WINDOWS = 2;

export interface StudioPcmContentCounters {
	readonly frames: number;
	readonly samplesPerChannel: number;
	readonly silentFrames: number;
	/** Frames carrying any non-zero sample. Sender content
	 * proof requires this to advance (all-silence is a
	 * distinct state, not audible proof) unless the caller
	 * proves silence is intentional (gate closed). */
	readonly nonSilentFrames: number;
	/** Frames at/above STUDIO_PCM_AUDIBLE_PEAK. */
	readonly audibleFrames: number;
	readonly lastAudibleFrameAtMs: number;
	/** Frame-peak buckets: silent, (0,-80dB), [-80,-40),
	 * [-40,-12), [-12,inf). */
	readonly peakBuckets: ReadonlyArray<number>;
	/** Peak over the trailing ~1 s window. */
	readonly recentPeak: number;
	readonly lastNonSilentFrameAtMs: number;
	readonly nonFiniteSamples: number;
	readonly peak: number;
	readonly lastFrameAtMs: number;
	readonly maxGapMs: number;
	readonly gapsOver50Ms: number;
	readonly lastGapMs: number;
	/** Gaps past STUDIO_PCM_JITTER_MAX_GAP_MS (named-failure
	 * evidence counter). */
	readonly invalidJitterGaps: number;
	/** null = jitter not yet measured over a full window
	 * (unknown, not valid); false = sustained/severe jitter
	 * landed and no clean window has completed since. A
	 * single counted >50 ms gap does not flip this. */
	readonly jitterValid: boolean | null;
	/** Measured samples/sec over the last completed window,
	 * or null before the first window completes. */
	readonly measuredRateHz: number | null;
	readonly rateWindows: number;
	readonly invalidRateWindows: number;
	readonly consecutiveInvalidRateWindows: number;
	/** Seq discontinuities (missing/duplicate/reset frames)
	 * counted separately from the rate verdict. */
	readonly seqGaps: number;
	readonly seqDuplicates: number;
	readonly seqResets: number;
	/** null = rate not yet measured (unknown, not valid). */
	readonly rateValid: boolean | null;
	/** When the last measured rate/jitter window completed
	 * (0 = none). Publish proof must be CURRENT: a verdict
	 * whose window completed before the latest desired/
	 * suppression flip is old-PCM evidence and must not
	 * publish the flipped track. */
	readonly windowCompletedAtMs: number;
	/** Lifetime change-point / sign evidence (.95 long run:
	 * cumulative totals alone cannot separate a startup
	 * transient from an unrecovered tail, and the debug copy
	 * strips gap DURATIONS as latency, so threshold counts,
	 * first/last positions, longest runs and the invalid-rate
	 * SIGN are what name the failure). Stamps are the meter's
	 * monotonic clock (performance.now), named *MonoMs so no
	 * wall-clock age is fabricated from them; 0 = never. */
	readonly gapsOver250Ms: number;
	readonly gapsOver750Ms: number;
	readonly firstGapOver50MonoMs: number;
	readonly lastGapOver50MonoMs: number;
	readonly jitterInvalidWindows: number;
	readonly maxConsecutiveJitterInvalidWindows: number;
	readonly firstJitterInvalidMonoMs: number;
	readonly lastJitterInvalidMonoMs: number;
	/** Invalid-rate sign: low = under 48 kHz x (1-tolerance)
	 * (lost/slow feed), high = over it (burst/fast feed). */
	readonly invalidRateWindowsLow: number;
	readonly invalidRateWindowsHigh: number;
	readonly maxConsecutiveInvalidRateWindows: number;
	readonly firstInvalidRateMonoMs: number;
	readonly lastInvalidRateMonoMs: number;
	readonly lastInvalidRateHz: number | null;
	readonly measuredRateHzMin: number | null;
	readonly measuredRateHzMax: number | null;
	readonly seqGapEvents: number;
	readonly lastSeqGapMonoMs: number;
	readonly episodeResets: number;
}

const EMPTY_COUNTERS: StudioPcmContentCounters = {
	frames: 0,
	samplesPerChannel: 0,
	silentFrames: 0,
	nonSilentFrames: 0,
	audibleFrames: 0,
	lastAudibleFrameAtMs: 0,
	peakBuckets: [0, 0, 0, 0, 0],
	recentPeak: 0,
	lastNonSilentFrameAtMs: 0,
	nonFiniteSamples: 0,
	peak: 0,
	lastFrameAtMs: 0,
	maxGapMs: 0,
	gapsOver50Ms: 0,
	lastGapMs: 0,
	invalidJitterGaps: 0,
	jitterValid: null,
	measuredRateHz: null,
	rateWindows: 0,
	invalidRateWindows: 0,
	consecutiveInvalidRateWindows: 0,
	seqGaps: 0,
	seqDuplicates: 0,
	seqResets: 0,
	rateValid: null,
	windowCompletedAtMs: 0,
	gapsOver250Ms: 0,
	gapsOver750Ms: 0,
	firstGapOver50MonoMs: 0,
	lastGapOver50MonoMs: 0,
	jitterInvalidWindows: 0,
	maxConsecutiveJitterInvalidWindows: 0,
	firstJitterInvalidMonoMs: 0,
	lastJitterInvalidMonoMs: 0,
	invalidRateWindowsLow: 0,
	invalidRateWindowsHigh: 0,
	maxConsecutiveInvalidRateWindows: 0,
	firstInvalidRateMonoMs: 0,
	lastInvalidRateMonoMs: 0,
	lastInvalidRateHz: null,
	measuredRateHzMin: null,
	measuredRateHzMax: null,
	seqGapEvents: 0,
	lastSeqGapMonoMs: 0,
	episodeResets: 0,
};

export function emptyStudioPcmContentCounters(): StudioPcmContentCounters {
	return {...EMPTY_COUNTERS, peakBuckets: [...EMPTY_COUNTERS.peakBuckets]};
}

export function isStudioPcmRateValid(rateHz: number | null): boolean | null {
	if (rateHz == null || !Number.isFinite(rateHz)) return null;
	const low = STUDIO_PCM_SAMPLE_RATE * (1 - STUDIO_PCM_RATE_TOLERANCE);
	const high = STUDIO_PCM_SAMPLE_RATE * (1 + STUDIO_PCM_RATE_TOLERANCE);
	return rateHz >= low && rateHz <= high;
}

/**
 * Per-bus content meter. One instance per PCM bus per owner
 * (bridge Master, bridge share, monitor, Discord receive);
 * counters are cumulative for the owner's lifetime so proof
 * baselines are simple deltas, and a stall gap resets only
 * the rate window (a catch-up burst after a stall must not
 * read as a wrong-rate feed, nor hide one).
 */
export class StudioPcmContentMeter {
	private frames = 0;
	private samplesPerChannel = 0;
	private silentFrames = 0;
	private nonSilentFrames = 0;
	private audibleFrames = 0;
	private lastAudibleFrameAtMs = 0;
	private peakBuckets = [0, 0, 0, 0, 0];
	private recentPeak = 0;
	private recentPeakWindowStartMs = 0;
	private lastNonSilentFrameAtMs = 0;
	private nonFiniteSamples = 0;
	private peak = 0;
	private lastFrameAtMs = 0;
	private maxGapMs = 0;
	private gapsOver50Ms = 0;
	private lastGapMs = 0;
	private invalidJitterGaps = 0;
	private jitterValid: boolean | null = null;
	private windowMaxGapMs = 0;
	private windowInvalidGaps = 0;
	private windowJitterInvalid = false;
	private measuredRateHz: number | null = null;
	private rateWindows = 0;
	private invalidRateWindows = 0;
	private consecutiveInvalidRateWindows = 0;
	private seqGaps = 0;
	private seqDuplicates = 0;
	private seqResets = 0;
	private lastSeq: number | null = null;
	private windowSeqBased = false;
	private rateValid: boolean | null = null;
	private windowStartMs = 0;
	private windowSamples = 0;
	/** Counted-gap excess in this window, used to forgive
	 * only the LOST part of a stall in the rate denominator:
	 * a single >50 ms IPC gap crossing a window boundary
	 * otherwise reads as a wrong-rate feed (rate-invalid),
	 * so one jitter gap dropped the send through the rate
	 * hop even when jitter itself was tolerated. Queued
	 * burst frames preserve the samples and need no
	 * forgiveness; lost frames do. The gap stays counted
	 * as jitter evidence either way. */
	private windowGapExcessMs = 0;
	private lastCountedGapAtMs = 0;
	private windowCompletedAtMs = 0;
	/** Next frame opens a fresh measured window and is not
	 * charged a gap against the previous episode (flip). */
	private episodeResetPending = false;
	private gapsOver250Ms = 0;
	private gapsOver750Ms = 0;
	private firstGapOver50MonoMs = 0;
	private lastGapOver50MonoMs = 0;
	private jitterInvalidWindows = 0;
	private consecutiveJitterInvalidWindows = 0;
	private maxConsecutiveJitterInvalidWindows = 0;
	private firstJitterInvalidMonoMs = 0;
	private lastJitterInvalidMonoMs = 0;
	private invalidRateWindowsLow = 0;
	private invalidRateWindowsHigh = 0;
	private maxConsecutiveInvalidRateWindows = 0;
	private firstInvalidRateMonoMs = 0;
	private lastInvalidRateMonoMs = 0;
	private lastInvalidRateHz: number | null = null;
	private measuredRateHzMin: number | null = null;
	private measuredRateHzMax: number | null = null;
	private seqGapEvents = 0;
	private lastSeqGapMonoMs = 0;
	private episodeResets = 0;

	note(samples: Float32Array, channels: number, nowMs: number = performance.now(), seq?: number): void {
		if (channels <= 0 || samples.length === 0) return;
		const perChannel = Math.floor(samples.length / channels);
		if (perChannel <= 0) return;
		// Seq basis: production count, not arrival count.
		// A catch-up burst of queued frames must not read
		// as a high rate; duplicates add nothing; missing
		// seqs are production the window still credits
		// (loss counted separately); a reset/backwards seq
		// starts a fresh unmeasured episode.
		let seqSamples = perChannel;
		if (seq != null && Number.isFinite(seq)) {
			if (this.lastSeq != null) {
				const delta = seq - this.lastSeq;
				if (delta === 0) {
					this.seqDuplicates += 1;
					seqSamples = 0;
				} else if (delta < 0) {
					this.seqResets += 1;
					this.resetEpisode();
					seqSamples = 0;
				} else {
					if (delta > 1) {
						this.seqGaps += delta - 1;
						this.seqGapEvents += 1;
						this.lastSeqGapMonoMs = nowMs;
					}
					seqSamples = delta * perChannel;
				}
			}
			this.lastSeq = seq;
			this.windowSeqBased = true;
		}
		let countInWindow = true;
		if (this.episodeResetPending) {
			this.episodeResetPending = false;
			this.windowStartMs = 0;
		} else if (this.lastFrameAtMs > 0) {
			const gapMs = nowMs - this.lastFrameAtMs;
			this.lastGapMs = gapMs;
			if (gapMs > this.maxGapMs) this.maxGapMs = gapMs;
			if (gapMs > this.windowMaxGapMs) this.windowMaxGapMs = gapMs;
			if (gapMs > STUDIO_PCM_JITTER_MAX_GAP_MS) {
				this.gapsOver50Ms += 1;
				if (gapMs > STUDIO_PCM_JITTER_SEVERE_GAP_MS) this.gapsOver250Ms += 1;
				if (gapMs > STUDIO_PCM_FRESH_MS) this.gapsOver750Ms += 1;
				if (this.firstGapOver50MonoMs === 0) this.firstGapOver50MonoMs = nowMs;
				this.lastGapOver50MonoMs = nowMs;
				this.invalidJitterGaps += 1;
				this.windowInvalidGaps += 1;
				// Named jitter failure only when sustained or
				// severe (see constants): one counted gap is
				// evidence, not a reason to drop a claimed
				// send. Once invalid it holds until a full
				// clean window completes: a catch-up burst
				// restoring the average rate must not erase it.
				if (
					gapMs > STUDIO_PCM_JITTER_SEVERE_GAP_MS ||
					this.windowInvalidGaps >= STUDIO_PCM_JITTER_INVALID_GAPS_PER_WINDOW
				) {
					this.windowJitterInvalid = true;
					this.jitterValid = false;
				}
				if (gapMs <= STUDIO_PCM_FRESH_MS) {
					const frameMs = (perChannel * 1000) / STUDIO_PCM_SAMPLE_RATE;
					this.windowGapExcessMs += Math.max(0, gapMs - frameMs);
					this.lastCountedGapAtMs = nowMs;
				}
			}
			if (gapMs > STUDIO_PCM_FRESH_MS) {
				// New episode: the old rate/jitter verdicts are
				// stale evidence and must not prove (or
				// condemn) the resumed feed. Both return to
				// unmeasured until a fresh window completes.
				this.windowStartMs = nowMs;
				this.windowSamples = 0;
				this.windowMaxGapMs = 0;
				this.windowInvalidGaps = 0;
				this.windowJitterInvalid = false;
				this.windowGapExcessMs = 0;
				this.lastCountedGapAtMs = 0;
				countInWindow = false;
				this.measuredRateHz = null;
				this.rateValid = null;
				// New episode: an invalid window from before
				// the stall must not pair with the first
				// post-stall window as "consecutive".
				this.consecutiveInvalidRateWindows = 0;
				this.jitterValid = null;
				this.consecutiveJitterInvalidWindows = 0;
				this.windowCompletedAtMs = 0;
			}
		}
		let framePeak = 0;
		for (let i = 0; i < perChannel * channels; i += 1) {
			const value = samples[i] ?? 0;
			if (!Number.isFinite(value)) {
				this.nonFiniteSamples += 1;
			} else {
				const abs = Math.abs(value);
				if (abs > framePeak) framePeak = abs;
			}
		}
		if (framePeak === 0) {
			this.silentFrames += 1;
		} else {
			this.nonSilentFrames += 1;
			this.lastNonSilentFrameAtMs = nowMs;
		}
		if (framePeak >= STUDIO_PCM_AUDIBLE_PEAK) {
			this.audibleFrames += 1;
			this.lastAudibleFrameAtMs = nowMs;
		}
		const bucket =
			framePeak === 0 ? 0
			: framePeak < STUDIO_PCM_AUDIBLE_PEAK ? 1
			: framePeak < 0.01 ? 2
			: framePeak < 0.25118864 ? 3
			: 4;
		this.peakBuckets[bucket] = (this.peakBuckets[bucket] ?? 0) + 1;
		if (framePeak > this.peak) this.peak = framePeak;
		if (this.recentPeakWindowStartMs === 0 || nowMs - this.recentPeakWindowStartMs >= 1000) {
			this.recentPeakWindowStartMs = nowMs;
			this.recentPeak = framePeak;
		} else if (framePeak > this.recentPeak) {
			this.recentPeak = framePeak;
		}
		this.frames += 1;
		this.samplesPerChannel += perChannel;
		this.lastFrameAtMs = nowMs;
		if (this.windowStartMs === 0) {
			this.windowStartMs = nowMs;
			countInWindow = false;
		}
		// The window-opening frame belongs to the previous
		// interval: counting it would bias the measured rate
		// high by one frame per window (44.1 kHz read as
		// 44.54 kHz and passed an ±8% gate).
		if (countInWindow) this.windowSamples += this.windowSeqBased ? seqSamples : perChannel;
		const elapsedMs = nowMs - this.windowStartMs;
		// Defer completion briefly after a counted gap so a
		// queued catch-up burst lands inside this window
		// instead of completing it on the first burst frame
		// and poisoning the next window with the rest. The
		// deferral is capped: continuous jitter still gets a
		// verdict (and the jitter threshold names it).
		const burstSettling =
			this.lastCountedGapAtMs > 0 &&
			nowMs - this.lastCountedGapAtMs < STUDIO_PCM_JITTER_MAX_GAP_MS &&
			elapsedMs < STUDIO_PCM_RATE_WINDOW_MS * 2;
		if (elapsedMs >= STUDIO_PCM_RATE_WINDOW_MS && !burstSettling) {
			// Forgive only lost stall time: sample deficit
			// against realtime expectation, capped at the
			// counted-gap excess. Burst-preserved samples
			// have no deficit and measure at true rate; a
			// genuinely wrong-rate feed keeps its deficit
			// beyond the cap and still reads invalid.
			const expectedSamples = (elapsedMs * STUDIO_PCM_SAMPLE_RATE) / 1000;
			const deficitMs = Math.max(0, expectedSamples - this.windowSamples) / (STUDIO_PCM_SAMPLE_RATE / 1000);
			const lostMs = Math.min(this.windowGapExcessMs, deficitMs);
			const windowMs = Math.max(1, elapsedMs - lostMs);
			this.measuredRateHz = (this.windowSamples * 1000) / windowMs;
			this.rateWindows += 1;
			this.measuredRateHzMin =
				this.measuredRateHzMin == null ? this.measuredRateHz : Math.min(this.measuredRateHzMin, this.measuredRateHz);
			this.measuredRateHzMax =
				this.measuredRateHzMax == null ? this.measuredRateHz : Math.max(this.measuredRateHzMax, this.measuredRateHz);
			const windowValid = isStudioPcmRateValid(this.measuredRateHz);
			if (windowValid === false) {
				this.invalidRateWindows += 1;
				if (this.measuredRateHz < STUDIO_PCM_SAMPLE_RATE) this.invalidRateWindowsLow += 1;
				else this.invalidRateWindowsHigh += 1;
				if (this.firstInvalidRateMonoMs === 0) this.firstInvalidRateMonoMs = nowMs;
				this.lastInvalidRateMonoMs = nowMs;
				this.lastInvalidRateHz = this.measuredRateHz;
				this.consecutiveInvalidRateWindows += 1;
				this.maxConsecutiveInvalidRateWindows = Math.max(
					this.maxConsecutiveInvalidRateWindows,
					this.consecutiveInvalidRateWindows,
				);
				// One invalid window is evidence, not yet
				// the named failure: keep the prior verdict
				// (or unmeasured) until consecutive windows
				// confirm a genuinely wrong rate.
				if (
					this.consecutiveInvalidRateWindows >=
					STUDIO_PCM_RATE_INVALID_CONSECUTIVE_WINDOWS
				) {
					this.rateValid = false;
				}
			} else {
				this.consecutiveInvalidRateWindows = 0;
				this.rateValid = windowValid;
			}
			// Clean = no sustained/severe jitter in THIS
			// window. Counted single gaps stay in the
			// cumulative counters as evidence.
			this.jitterValid = !this.windowJitterInvalid;
			if (this.windowJitterInvalid) {
				this.jitterInvalidWindows += 1;
				this.consecutiveJitterInvalidWindows += 1;
				this.maxConsecutiveJitterInvalidWindows = Math.max(
					this.maxConsecutiveJitterInvalidWindows,
					this.consecutiveJitterInvalidWindows,
				);
				if (this.firstJitterInvalidMonoMs === 0) this.firstJitterInvalidMonoMs = nowMs;
				this.lastJitterInvalidMonoMs = nowMs;
			} else {
				this.consecutiveJitterInvalidWindows = 0;
			}
			this.windowCompletedAtMs = nowMs;
			this.windowStartMs = nowMs;
			this.windowSamples = 0;
			this.windowMaxGapMs = 0;
			this.windowInvalidGaps = 0;
			this.windowJitterInvalid = false;
			this.windowGapExcessMs = 0;
			this.lastCountedGapAtMs = 0;
		}
	}

	/**
	 * Start a fresh proof episode after an intent/designation
	 * flip. Cumulative counters stay (lifetime evidence and
	 * delta baselines), but the measured rate/jitter verdicts
	 * return to unmeasured and the next window contains only
	 * post-flip frames: a window straddling the flip would
	 * prove the new designation with the old output's PCM.
	 */
	resetEpisode(): void {
		this.episodeResets += 1;
		// Seq continuity breaks with the episode too: the
		// next frame's seq delta spans frames this meter
		// never saw (flip / intentional non-feed), so charging
		// it as seqGaps would attribute an intentional
		// interval to this path as loss. note() re-baselines
		// lastSeq from that frame.
		this.lastSeq = null;
		this.consecutiveJitterInvalidWindows = 0;
		this.measuredRateHz = null;
		this.rateValid = null;
		this.consecutiveInvalidRateWindows = 0;
		this.jitterValid = null;
		this.windowCompletedAtMs = 0;
		this.windowStartMs = 0;
		this.windowSamples = 0;
		this.windowMaxGapMs = 0;
		this.windowInvalidGaps = 0;
		this.windowJitterInvalid = false;
		this.windowGapExcessMs = 0;
		this.lastCountedGapAtMs = 0;
		this.episodeResetPending = true;
	}

	/**
	 * Intentional non-feed break (fed meter only: gate
	 * closed / muted silence / not desired / suppressed /
	 * no track). The frames in between were deliberately
	 * not fed to this path, so the next fed frame must not
	 * be charged their seq delta, inter-frame gap, jitter
	 * or a low rate window — that misattributed every
	 * PTT/mute interval to the fed path as loss in
	 * pcmFedContent. Cumulative content counters stay;
	 * verdicts return to unmeasured and the next fed frame
	 * opens a fresh window. Idempotent until the next
	 * note(): one break per non-feed interval, however
	 * many frames it held.
	 */
	noteNotFed(): void {
		if (this.episodeResetPending || this.frames === 0) return;
		this.resetEpisode();
	}

	snapshot(): StudioPcmContentCounters {
		return {
			frames: this.frames,
			samplesPerChannel: this.samplesPerChannel,
			silentFrames: this.silentFrames,
			nonSilentFrames: this.nonSilentFrames,
			audibleFrames: this.audibleFrames,
			lastAudibleFrameAtMs: this.lastAudibleFrameAtMs,
			peakBuckets: [...this.peakBuckets],
			recentPeak: this.recentPeak,
			lastNonSilentFrameAtMs: this.lastNonSilentFrameAtMs,
			nonFiniteSamples: this.nonFiniteSamples,
			peak: this.peak,
			lastFrameAtMs: this.lastFrameAtMs,
			maxGapMs: this.maxGapMs,
			gapsOver50Ms: this.gapsOver50Ms,
			lastGapMs: this.lastGapMs,
			invalidJitterGaps: this.invalidJitterGaps,
			jitterValid: this.jitterValid,
			measuredRateHz: this.measuredRateHz,
			rateWindows: this.rateWindows,
			invalidRateWindows: this.invalidRateWindows,
			consecutiveInvalidRateWindows: this.consecutiveInvalidRateWindows,
			seqGaps: this.seqGaps,
			seqDuplicates: this.seqDuplicates,
			seqResets: this.seqResets,
			rateValid: this.rateValid,
			windowCompletedAtMs: this.windowCompletedAtMs,
			gapsOver250Ms: this.gapsOver250Ms,
			gapsOver750Ms: this.gapsOver750Ms,
			firstGapOver50MonoMs: this.firstGapOver50MonoMs,
			lastGapOver50MonoMs: this.lastGapOver50MonoMs,
			jitterInvalidWindows: this.jitterInvalidWindows,
			maxConsecutiveJitterInvalidWindows: this.maxConsecutiveJitterInvalidWindows,
			firstJitterInvalidMonoMs: this.firstJitterInvalidMonoMs,
			lastJitterInvalidMonoMs: this.lastJitterInvalidMonoMs,
			invalidRateWindowsLow: this.invalidRateWindowsLow,
			invalidRateWindowsHigh: this.invalidRateWindowsHigh,
			maxConsecutiveInvalidRateWindows: this.maxConsecutiveInvalidRateWindows,
			firstInvalidRateMonoMs: this.firstInvalidRateMonoMs,
			lastInvalidRateMonoMs: this.lastInvalidRateMonoMs,
			lastInvalidRateHz: this.lastInvalidRateHz,
			measuredRateHzMin: this.measuredRateHzMin,
			measuredRateHzMax: this.measuredRateHzMax,
			seqGapEvents: this.seqGapEvents,
			lastSeqGapMonoMs: this.lastSeqGapMonoMs,
			episodeResets: this.episodeResets,
		};
	}
}

export type StudioPcmContentAdvanceReason =
	| 'content-missing'
	| 'content-stalled'
	| 'content-invalid'
	| 'pcm-rate-unmeasured'
	| 'pcm-rate-invalid'
	| 'pcm-jitter-unmeasured'
	| 'pcm-jitter-invalid'
	| 'content-silent'
	| 'content-residue-silent';

/**
 * Named reason PCM content did NOT advance as proof after
 * the baseline, or null when it did. Every hop is proven
 * from the real signal: new frames/samples, no new
 * non-finite samples, a MEASURED valid rate (unmeasured is
 * unknown, never valid), measured-valid jitter (sustained/
 * severe gaps are the named pcm-jitter-invalid failure;
 * single counted gaps are evidence, not a drop), and — unless
 * the caller proves silence is intentional (Master gate
 * closed) — at least one new non-silent frame. All-silence
 * is empty-but-maybe-valid, a distinct state from audible
 * proof; it must not claim a send peers can hear.
 */
export function studioPcmContentAdvanceReason(
	baseline: StudioPcmContentCounters | null,
	current: StudioPcmContentCounters | null,
	options?: {
		readonly allowSilence?: boolean;
		readonly requireAudible?: boolean;
		/** Master reachability proof: jitter is quality
		 * evidence (counted/exposed), not arrival. Drawn
		 * frames + sender bytes prove the hop; a severe IPC
		 * gap must not erase a proven send. Default keeps
		 * the named jitter failure (share/monitor). */
		readonly allowJitterInvalid?: boolean;
	},
): StudioPcmContentAdvanceReason | null {
	if (baseline == null || current == null) return 'content-missing';
	if (
		current.frames <= baseline.frames ||
		current.samplesPerChannel - baseline.samplesPerChannel < STUDIO_PCM_CONTENT_MIN_ADVANCE_SAMPLES ||
		current.lastFrameAtMs <= baseline.lastFrameAtMs
	) {
		return 'content-stalled';
	}
	if (current.nonFiniteSamples > baseline.nonFiniteSamples) return 'content-invalid';
	if (current.rateValid == null) return 'pcm-rate-unmeasured';
	if (current.rateValid === false) return 'pcm-rate-invalid';
	if (options?.allowJitterInvalid !== true) {
		if (current.jitterValid == null) return 'pcm-jitter-unmeasured';
		if (current.jitterValid === false) return 'pcm-jitter-invalid';
	}
	// Silence alone is empty-but-valid (a quiet user / paused
	// designated output), not a dead path: frames advancing at
	// a measured-valid rate/jitter prove liveness. Audible
	// content is a separate proof (requireAudible) tracked by
	// the caller; failing liveness on quiet dropped a healthy
	// send after 2 s and then demanded speech to recover.
	if (options?.requireAudible === true && current.audibleFrames <= baseline.audibleFrames) {
		// Residue advanced but nothing audible: name it,
		// never fold into generic silence or audible proof.
		return current.nonSilentFrames > baseline.nonSilentFrames
			? 'content-residue-silent'
			: 'content-silent';
	}
	return null;
}

export function studioPcmContentAdvanced(
	baseline: StudioPcmContentCounters | null,
	current: StudioPcmContentCounters | null,
	options?: {
		readonly allowSilence?: boolean;
		readonly requireAudible?: boolean;
		readonly allowJitterInvalid?: boolean;
	},
): boolean {
	return studioPcmContentAdvanceReason(baseline, current, options) == null;
}

export interface StudioAudioContextProof {
	readonly ok: boolean;
	readonly reason: 'context-ok' | 'context-not-running' | 'context-sample-rate-mismatch' | 'context-unknown';
	readonly state: string | null;
	readonly sampleRate: number | null;
}

/** Actual AudioContext proof: running AND really 48 kHz.
 * The requested rate is intent, never evidence. */
export function evaluateStudioAudioContextProof(input: {
	readonly state: string | null | undefined;
	readonly sampleRate: number | null | undefined;
}): StudioAudioContextProof {
	const state = input.state ?? null;
	const sampleRate =
		typeof input.sampleRate === 'number' && Number.isFinite(input.sampleRate) ? input.sampleRate : null;
	if (state == null || sampleRate == null) {
		return {ok: false, reason: 'context-unknown', state, sampleRate};
	}
	if (sampleRate !== STUDIO_PCM_SAMPLE_RATE) {
		return {ok: false, reason: 'context-sample-rate-mismatch', state, sampleRate};
	}
	if (state !== 'running') {
		return {ok: false, reason: 'context-not-running', state, sampleRate};
	}
	return {ok: true, reason: 'context-ok', state, sampleRate};
}

/**
 * True only when PCM proof was earned in the current
 * episode: at least one frame arrived after `proofStartMonoMs`
 * (frames counter past the episode baseline) AND a measured
 * rate/jitter window completed after it. A verdict measured
 * while the track was undesired/suppressed, or before an
 * unpublish/republish flip, is old-PCM evidence.
 */
export function isStudioPcmProofCurrent(
	content: StudioPcmContentCounters | null,
	proofStartMonoMs: number,
	framesAtProofStart: number,
): boolean {
	if (content == null) return false;
	return (
		content.frames > framesAtProofStart &&
		content.lastFrameAtMs > proofStartMonoMs &&
		content.windowCompletedAtMs > proofStartMonoMs
	);
}

export type StudioPublishGateReason =
	| 'publish-allowed'
	| 'not-desired'
	| 'suppressed'
	| 'pcm-not-proven'
	| 'pcm-proof-stale'
	| 'pcm-stale'
	| 'pcm-rate-unmeasured'
	| 'pcm-rate-invalid'
	| 'pcm-jitter-unmeasured'
	| 'pcm-jitter-invalid'
	| 'context-not-running'
	| 'context-sample-rate-mismatch'
	| 'context-unknown';

/**
 * Publish gate: a track may publish only after its PCM feed
 * is proven fresh at a valid measured rate on a running
 * 48 kHz context. Publishing first and proving later put a
 * silent tile/mic in front of peers and claimed a send that
 * might never carry content.
 */
export function evaluateStudioPublishGate(input: {
	readonly desired: boolean;
	readonly suppressed?: boolean;
	/** Age of latest PCM frame; null = none yet. */
	readonly pcmAgeMs: number | null;
	readonly rateValid: boolean | null;
	readonly jitterValid: boolean | null;
	/** Proof belongs to the CURRENT desired/suppression
	 * episode: frames arrived AND a measured window
	 * completed after the latest flip-on/unpublish.
	 * False = only old-PCM evidence exists (the meter kept
	 * measuring while undesired/suppressed, or the verdict
	 * predates the flip): publishing on it put a track in
	 * front of peers before its current feed was proven.
	 * Absent = caller has no episode (legacy pure calls). */
	readonly proofCurrent?: boolean;
	readonly contextState: string | null | undefined;
	readonly contextSampleRate: number | null | undefined;
}): {allowed: boolean; reason: StudioPublishGateReason} {
	if (!input.desired) return {allowed: false, reason: 'not-desired'};
	if (input.suppressed === true) return {allowed: false, reason: 'suppressed'};
	if (input.proofCurrent === false) {
		return {allowed: false, reason: 'pcm-proof-stale'};
	}
	if (input.pcmAgeMs == null) return {allowed: false, reason: 'pcm-not-proven'};
	if (input.pcmAgeMs > STUDIO_PCM_FRESH_MS) {
		return {allowed: false, reason: 'pcm-stale'};
	}
	// Unmeasured rate/jitter is unknown, not valid: nothing
	// publishes on a feed whose rate and gap behaviour have
	// not completed one measured window.
	if (input.rateValid == null) return {allowed: false, reason: 'pcm-rate-unmeasured'};
	if (input.rateValid === false) return {allowed: false, reason: 'pcm-rate-invalid'};
	if (input.jitterValid == null) {
		return {allowed: false, reason: 'pcm-jitter-unmeasured'};
	}
	if (input.jitterValid === false) {
		return {allowed: false, reason: 'pcm-jitter-invalid'};
	}
	const context = evaluateStudioAudioContextProof({
		state: input.contextState,
		sampleRate: input.contextSampleRate,
	});
	if (!context.ok) {
		return {
			allowed: false,
			reason: context.reason === 'context-ok' ? 'context-unknown' : context.reason,
		};
	}
	return {allowed: true, reason: 'publish-allowed'};
}

/**
 * First-zero hop for one PCM bus. Pure, exported for tests.
 * Subscriber at zero IS the first zero (named, never null):
 * returning null there made "nothing ever arrived" read the
 * same as "every hop moved" in the copied debug text, so the
 * copy alone could not name where audio stopped. Null now
 * means only that every applicable hop carried frames.
 */
/** Sustained upstream evidence: at least this many frames
 * moved before a downstream zero is blamed (.94 strict
 * first-zero: 有音・持続・proof — a transient/silent/
 * not-desired chain must not name a broken hop). */
export const FIRST_ZERO_SUSTAINED_FRAMES = 5;

export function studioPcmFirstZeroHop(input: {
	readonly subscriberFrames: number;
	readonly acceptedFrames: number;
	readonly consumedFrames: number;
	readonly drawnFrames: number | null;
	readonly renderedNonSilentFrames: number | null;
	/** Non-silent accepted content: rendered-non-silent is
	 * only a broken hop when audible content existed. */
	readonly nonSilentAccepted?: boolean;
	/** This bus is desired/proof-expected to carry audio;
	 * without it a subscriber zero is idle, not broken. */
	readonly expected?: boolean;
}): string | null {
	if (input.subscriberFrames <= 0) return input.expected === true ? 'subscriber' : null;
	if (input.acceptedFrames <= 0) {
		return input.subscriberFrames >= FIRST_ZERO_SUSTAINED_FRAMES ? 'accepted' : null;
	}
	if (input.consumedFrames <= 0) {
		return input.acceptedFrames >= FIRST_ZERO_SUSTAINED_FRAMES ? 'consumed' : null;
	}
	if (input.drawnFrames != null && input.drawnFrames <= 0) {
		return input.consumedFrames >= FIRST_ZERO_SUSTAINED_FRAMES ? 'worklet-drawn' : null;
	}
	if (
		input.nonSilentAccepted === true &&
		input.consumedFrames >= FIRST_ZERO_SUSTAINED_FRAMES &&
		input.renderedNonSilentFrames != null &&
		input.renderedNonSilentFrames <= 0
	) {
		return 'worklet-rendered-non-silent';
	}
	return null;
}
