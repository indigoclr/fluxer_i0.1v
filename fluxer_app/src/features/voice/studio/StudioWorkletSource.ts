// SPDX-License-Identifier: AGPL-3.0-or-later
import {STUDIO_PCM_AUDIBLE_PEAK} from './StudioPcmContent';

/**
 * Shared AudioWorklet source for every studio PCM ring player
 * (publish bridge, local monitor / Discord receive, mic-test
 * final-output monitor). One builder so buffer policy, underrun
 * behaviour and latency reporting cannot drift between paths.
 *
 * Buffer policy is unchanged from the previous per-path copies:
 * capacity 80 ms, backlog trimmed oldest-first to a 20 ms target
 * once it exceeds 40 ms. Diagnostics never shrink these buffers.
 *
 * Network-fed paths (Discord Bot receive) may pass
 * processorOptions.jitterBufferMs: capacity/target scale up and
 * draining waits for a prebuffer fill at start, because 20 ms
 * network chunks arriving at jittered cadence into a
 * zero-standing ring underrun at every chunk boundary. A single
 * underrun does NOT re-arm the full prebuffer (that turned every
 * one-frame network hiccup into a full prebuffer of silence);
 * only a sustained outage re-primes (threshold per path,
 * below), on the PREMISE that after that the ring's standing
 * fill is gone and realtime-rate input alone never rebuilds
 * it — without re-priming, every later jitter would underrun
 * again (perpetual choppiness). That burst-gap premise is
 * UNVERIFIED on a real device: whether arrivals actually
 * come as a catch-up burst that refills instantly, or as a
 * sustained realtime trickle that re-priming only silences,
 * is exactly what the gap/input-chunk/unprimed counters in
 * the stats report exist to decide from the next debug copy.
 * Until then the premise is labelled unverified in the
 * report (reprimePremise) and no threshold is tuned on it.
 * Standing backlog above target is trimmed gradually (a few
 * frames per render block), never dropped to target in one hole.
 *
 * Underrun: instead of cutting straight to silence (a click when
 * the last sample was non-zero), the last output value fades to
 * zero over 128 frames (~2.7 ms at 48 kHz) and the first 32
 * frames after audio resumes crossfade from the faded value.
 * Samples that are present are passed through untouched; only
 * the missing-sample gap and its immediate resume are shaped.
 *
 * Capacity-overflow drops (oldest frames discarded on write),
 * gradual standing-trim drops and non-finite input samples
 * (sanitized to silence) are counted in the same report:
 * they were the ring's silent timeline discards, invisible
 * next to the underrun counter. Output channels beyond the
 * ring's two never read past the fade state (that produced
 * NaN on >2-channel outputs during underrun).
 *
 * Every 100 ms of processed audio the processor reports its
 * measured standing fill, the interval maximum, underrun
 * frame counts, drawn-frame proof counters (frames actually
 * taken from the ring, and how many carried a non-zero
 * sample) and rendered-output proof counters (frames
 * actually written to the output, how many were non-silent /
 * audible at the output after fade shaping, and the output
 * peak) on its port. Sender content proof reads both: PCM
 * arriving at the bridge while this processor never draws
 * (starved/unprimed ring, dead render quantum) sends silence
 * packets and must not prove a send, and drawn non-silence
 * that never reaches the output at audible level (fade
 * residue, wrong output channel) is not audible proof.
 *
 * Opt-in clock servo (processorOptions.asrc, Master publish
 * only): the engine capture clock and this AudioContext
 * clock are different crystals. Open loop, +-100 ppm walks
 * the standing ring by 4.8 frames/s until it underruns
 * (slow engine) or hits the standing trim (fast engine) —
 * a periodic hole or discard in a long call, invisible in
 * short tests. The servo low-passes the standing fill and
 * drives a PI controller clamped to +-500 ppm, consuming
 * the ring at 1+ppm input frames per output frame through
 * 4-point Catmull-Rom interpolation (linear interpolation
 * audibly dulls HF at half-sample phase; sample slip
 * clicks). The integral term learns the crystal offset so
 * standing returns to the prebuffer target; integration
 * freezes while unprimed and while the low-passed standing
 * is far from target (starved recovery after a stall, or a
 * burst backlog), and anti-windup holds at saturation, so
 * stalls and bursts never teach it a false clock. Without
 * the far-from-target freeze, a 200 ms stall wound the
 * integral hundreds of ppm past the crystal offset during
 * the minute-long standing rebuild and the servo rang at
 * saturation for minutes (synthetic, 2026-12-17). Gradual
 * trim stays as the large-backlog safety
 * only. Other paths (share, monitor, Discord receive)
 * keep the exact integer-read behaviour.
 *
 * Opt-in frame envelopes ({type:'studio-pcm-frame', samples,
 * gateEpoch}) and flush control ({type:'studio-flush',
 * gateEpoch}), Master publish only: a gate-epoch change
 * (mute/PTT/block, engine generation) flushes the standing
 * ring, fade state and interpolation history and re-arms
 * the prebuffer, so pre-mute audio cannot play out as a
 * tail; frames stamped with an older epoch are dropped and
 * counted. Raw Float32Array messages keep the old contract.
 */

export const STUDIO_WORKLET_FADE_OUT_FRAMES = 128;
export const STUDIO_WORKLET_FADE_IN_FRAMES = 32;
export const STUDIO_WORKLET_STATS_INTERVAL_FRAMES = 4800; // 100 ms
/** Continuous underrun beyond this re-arms the jitter prebuffer. */
export const STUDIO_WORKLET_REPRIME_UNDERRUN_FRAMES = 14400; // 300 ms: keepalive covers short gaps; reprime must not expand a 61 ms hiccup into ~180 ms silence
/** Publish-ring reprime threshold, passed per path via
 * processorOptions.reprimeUnderrunFrames (receive/monitor keep
 * the 300 ms default). .88 device: 7 arrival gaps >50 ms in
 * ~23 s, underrun 41,803 frames (871 ms) against 83 missing
 * seq frames (415 ms) — a 40 ms ring drained by a >50 ms stall
 * stayed primed at ~zero standing (ASRC rebuild is at most
 * 500 ppm = 24 frames/s, ~80 s for 40 ms), so ordinary IPC
 * jitter underran again and again: perpetual crackle. 10 ms of
 * continuous underrun is TAKEN to mean the standing is gone,
 * not dipped — an unverified premise, not a proof: the same
 * counters are consistent with a sustained underrun that
 * re-priming merely extends. The claimed cheap refill (a
 * catch-up burst flushing up to 60 ms of queued frames on
 * recovery) is likewise unobserved on device. The counters
 * below separate the two: completed underrun-episode lengths,
 * input chunk sizes and inter-chunk render gaps (burst vs
 * trickle), and unprimed frames spent rebuilding after a
 * reprime. Real-device gate: one copy with reprimes > 0
 * decides; do not tune this threshold without it. */
export const STUDIO_WORKLET_PUBLISH_REPRIME_UNDERRUN_FRAMES = 480; // 10 ms
/** Max standing-backlog trim per render block (gradual). */
export const STUDIO_WORKLET_TRIM_FRAMES_PER_BLOCK = 12;
/** Output peak at/above this counts as a rendered audible
 * frame. ONE threshold with PCM content proof
 * (STUDIO_PCM_AUDIBLE_PEAK, -80 dBFS): drawn non-silence
 * alone counts any non-zero ring sample, including fade
 * residue no peer can hear, and must never prove audible. */
export const STUDIO_WORKLET_RENDERED_AUDIBLE_PEAK = STUDIO_PCM_AUDIBLE_PEAK;
/** Clock-servo authority. Real crystal offsets are tens of
 * ppm; 500 ppm covers them with margin while staying far
 * below audible pitch shift and refusing to chase stalls. */
export const STUDIO_WORKLET_ASRC_MAX_PPM = 500;
/** PI gains: proportional 0.5 ppm per frame of low-passed
 * standing error, integral 0.05 ppm per frame-second.
 * Synthetic +-100 ppm settles with standing back at target
 * and no underrun/trim (worklet test, 600 s each way). */
export const STUDIO_WORKLET_ASRC_KP_PPM_PER_FRAME = 0.5;
export const STUDIO_WORKLET_ASRC_KI_PPM_PER_FRAME_SEC = 0.05;
/** Integral freeze latch (hysteresis): when the low-passed
 * standing error exceeds the enter threshold (15 ms) the
 * ring is recovering from a stall or absorbing a burst —
 * not measuring a crystal — so the integral holds until
 * the error returns inside the exit threshold (2 ms), and
 * only the proportional term (clamped) walks standing
 * back. A plain freeze band is not enough: standing
 * rebuilds at most 24 frames/s (500 ppm), so traversing
 * even a 15 ms band integrates hundreds of ppm of false
 * clock (measured); and a tight 2 ms band alone blocks
 * legitimate acquisition, whose steady error at the
 * +-500 ppm authority limit is ~+-390 frames. The enter
 * threshold sits above that, so full-authority drift
 * still learns, while a stall (error ~-1500 frames)
 * latches the freeze for the whole rebuild. */
export const STUDIO_WORKLET_ASRC_INTEGRAL_FREEZE_ENTER_FRAMES = 720;
export const STUDIO_WORKLET_ASRC_INTEGRAL_FREEZE_EXIT_FRAMES = 96;
/** Instantaneous-standing enter threshold (30 ms from
 * target): a stall drains standing through this in tens
 * of ms, long before the low-pass crosses its threshold,
 * while 20 ms burst feeding only dips standing ~21 ms
 * below target and must not latch the freeze. */
export const STUDIO_WORKLET_ASRC_INTEGRAL_FREEZE_STANDING_FRAMES = 1440;

export interface StudioRingWorkletOptions {
	readonly processorName: string;
	/** Used when processorOptions.channels is not supplied. */
	readonly defaultChannels: 1 | 2;
	/**
	 * Monitor paths duplicate the last ring channel into extra
	 * output channels; the publish bridge outputs silence there.
	 */
	readonly duplicateLastChannel?: boolean;
}

export function studioRingWorkletSource(options: StudioRingWorkletOptions): string {
	const duplicate = options.duplicateLastChannel === true ? 'true' : 'false';
	return `
class StudioRingProcessor extends AudioWorkletProcessor {
	constructor(processorOptions) {
		super();
		const requested = processorOptions && processorOptions.processorOptions
			? processorOptions.processorOptions.channels
			: undefined;
		this.channels = requested === 1 || requested === 2 ? requested : ${options.defaultChannels};
		this.duplicateLastChannel = ${duplicate};
		const jitterMs = processorOptions && processorOptions.processorOptions
			? processorOptions.processorOptions.jitterBufferMs
			: undefined;
		this.jitterBufferMs = typeof jitterMs === 'number' && jitterMs > 0 ? jitterMs : 0;
		this.asrc = !!(processorOptions && processorOptions.processorOptions
			&& processorOptions.processorOptions.asrc === true);
		const reprimeFrames = processorOptions && processorOptions.processorOptions
			? processorOptions.processorOptions.reprimeUnderrunFrames
			: undefined;
		this.reprimeUnderrunFrames = typeof reprimeFrames === 'number' && reprimeFrames > 0
			? Math.round(reprimeFrames) : ${STUDIO_WORKLET_REPRIME_UNDERRUN_FRAMES};
		// Paths whose reprime rests on the unverified burst-gap
		// premise (Master publish) say so in every report, so a
		// debug copy never reads the premise as established.
		this.reprimePremiseUnverified = !!(processorOptions && processorOptions.processorOptions
			&& processorOptions.processorOptions.reprimePremiseUnverified === true);
		// Bounded standing latency: capacity 80 ms, backlog trimmed
		// oldest-first to a 20 ms target (four 5 ms engine frames of
		// jitter headroom) once it exceeds 40 ms. With a jitter
		// buffer (Discord receive): prebuffer = jitterBufferMs,
		// target = prebuffer + 20 ms, trim above target + 80 ms,
		// capacity = trim threshold + 40 ms.
		const prebufferFrames = Math.round(this.jitterBufferMs * 48);
		this.prebuffer = prebufferFrames * this.channels;
		this.primed = this.prebuffer === 0;
		this.unprimedCause = this.primed ? null : 'initial';
		this.capacity = (3840 + prebufferFrames * 2) * this.channels;
		this.maxStanding = (1920 + prebufferFrames * 2) * this.channels;
		this.targetStanding = (960 + prebufferFrames) * this.channels;
		this.ring = new Float32Array(this.capacity);
		this.write = 0;
		this.read = 0;
		this.available = 0;
		// Underrun fade state: last actual output per channel (max 2),
		// the value the fade started from, and progress counters.
		this.lastOut = [0, 0];
		this.fadeBase = [0, 0];
		this.fadeOutStep = 0;
		this.fadeInStep = ${STUDIO_WORKLET_FADE_IN_FRAMES};
		this.underrunning = false;
		this.continuousUnderrunFrames = 0;
		// Latency diagnostics (reported at most once per second).
		this.framesSinceReport = 0;
		this.maxStandingFrames = 0;
		this.underrunFramesTotal = 0;
		this.underrunFramesSinceReport = 0;
		this.underrunEpisodesTotal = 0;
		this.maxContinuousUnderrunFrames = 0;
		// Prebuffer re-primes after a sustained outage: counted
		// so a ring that keeps re-priming (each one a prebuffer
		// of silence on the next utterance) is visible in
		// diagnostics instead of only audible.
		this.reprimesTotal = 0;
		this.reprimesSinceReport = 0;
		// Burst-gap vs sustained-underrun evidence. Completed
		// episode lengths (buckets in frames: 480 = 10 ms,
		// 2880 = 60 ms, 14400 = 300 ms at 48 kHz), the current
		// run, input chunk shape (a recovery burst is one large
		// chunk after a long inter-chunk render gap; a trickle
		// is small chunks at realtime cadence), and unprimed
		// frames spent rebuilding after a reprime (the actual
		// silence cost, vs the claimed instant refill).
		this.underrunEpisodesCompletedTotal = 0;
		this.lastCompletedUnderrunFrames = 0;
		this.underrunEpisodesOver480FramesTotal = 0;
		this.underrunEpisodesOver2880FramesTotal = 0;
		this.underrunEpisodesOver14400FramesTotal = 0;
		this.inputChunksTotal = 0;
		this.lastInputChunkFrames = 0;
		this.maxInputChunkFrames = 0;
		this.inputChunksOver960FramesTotal = 0;
		this.maxFramesBetweenInputChunks = 0;
		this.inputGapsOver480FramesTotal = 0;
		this.lastInputChunkAtProcessFrames = null;
		this.unprimedCause = this.primed ? null : 'initial';
		this.currentUnprimedFrames = 0;
		this.currentUnderrunEpisodeFrames = 0;
		this.unprimedFramesAfterReprimeTotal = 0;
		this.maxUnprimedFramesAfterReprime = 0;
		this.lastUnprimedFramesAfterReprime = 0;
		this.overflowFramesTotal = 0;
		this.overflowFramesSinceReport = 0;
		this.trimmedFramesTotal = 0;
		this.trimmedFramesSinceReport = 0;
		this.nonFiniteSamplesTotal = 0;
		this.nonFiniteSamplesSinceReport = 0;
		this.partialFrameSamplesTotal = 0;
		// Drawn-frame proof: cumulative, so proof baselines are
		// simple deltas like the PCM content counters.
		this.processFramesTotal = 0;
		this.drawnFramesTotal = 0;
		this.drawnNonSilentFramesTotal = 0;
		this.drawnAudibleFramesTotal = 0;
		this.drawnPeakTotal = 0;
		this.drawnPeakSinceReport = 0;
		// Rendered-output proof: cumulative frames written to
		// the output (drawn, underrun fade and unprimed silence
		// alike), of which non-silent / audible at the output,
		// plus cumulative and per-report output peak. This is
		// the last renderer hop before the destination track:
		// drawn counters alone cannot see fade shaping or a
		// silent output channel.
		this.renderedFramesTotal = 0;
		this.renderedNonSilentFramesTotal = 0;
		this.renderedAudibleFramesTotal = 0;
		this.renderedPeakTotal = 0;
		this.renderedPeakSinceReport = 0;
		// Clock servo state (asrc paths only). Target is the
		// prebuffer fill the ring primes at, so steady state
		// keeps exactly the designed jitter headroom.
		this.asrcTargetFrames = prebufferFrames > 0 ? prebufferFrames : this.targetStanding / this.channels;
		this.asrcStandingLp = this.asrcTargetFrames;
		this.asrcIntegralPpm = 0;
		this.asrcIntegralFrozen = false;
		this.asrcPpm = 0;
		this.asrcFrac = 0;
		this.asrcPrev = [0, 0];
		this.asrcInputFramesTotal = 0;
		// Gate-epoch flush evidence (envelope paths only).
		this.gateEpoch = null;
		this.flushesTotal = 0;
		this.flushedFramesTotal = 0;
		this.staleEpochFramesTotal = 0;
		this.port.onmessage = (event) => {
			let samples = event.data;
			if (samples && typeof samples === 'object' && !ArrayBuffer.isView(samples) && typeof samples.type === 'string') {
				if (samples.type === 'studio-flush') {
					this.flushRing(samples.gateEpoch, samples.force === true);
					return;
				}
				if (samples.type !== 'studio-pcm-frame') return;
				const epoch = samples.gateEpoch;
				if (typeof epoch === 'number') {
					if (this.gateEpoch !== null && epoch < this.gateEpoch) {
						// Pre-transition frame delivered late:
						// sounding it would rebuild the tail
						// the flush just removed.
						this.staleEpochFramesTotal += Math.floor((samples.samples ? samples.samples.length : 0) / this.channels);
						return;
					}
					// Epoch advance without an explicit flush
					// (lost control message) still flushes.
					if (this.gateEpoch !== null && epoch !== this.gateEpoch) this.flushRing(epoch);
					else this.gateEpoch = epoch;
				}
				samples = samples.samples;
				if (!samples || typeof samples.length !== 'number') return;
			}
			// Whole frames only: a partial frame would swap L/R forever.
			// The discarded tail is counted: a mis-shaped feed
			// losing a sample per chunk was the ring's one silent
			// timeline discard left.
			const usable = samples.length - (samples.length % this.channels);
			this.partialFrameSamplesTotal += samples.length - usable;
			// Input shape evidence (burst vs trickle), in render
			// frames so no wall clock is needed: chunk size and
			// processed frames since the previous chunk.
			const chunkFrames = usable / this.channels;
			if (chunkFrames > 0) {
				this.inputChunksTotal++;
				this.lastInputChunkFrames = chunkFrames;
				if (chunkFrames > this.maxInputChunkFrames) this.maxInputChunkFrames = chunkFrames;
				if (chunkFrames > 960) this.inputChunksOver960FramesTotal++;
				if (this.lastInputChunkAtProcessFrames !== null) {
					const gapFrames = this.processFramesTotal - this.lastInputChunkAtProcessFrames;
					if (gapFrames > this.maxFramesBetweenInputChunks) this.maxFramesBetweenInputChunks = gapFrames;
					if (gapFrames > 480) this.inputGapsOver480FramesTotal++;
				}
				this.lastInputChunkAtProcessFrames = this.processFramesTotal;
			}
			for (let i = 0; i < usable; i++) {
				if (this.available >= this.capacity) {
					// Drop the oldest whole frame, never a single sample.
					this.read = (this.read + this.channels) % this.capacity;
					this.available -= this.channels;
					this.asrcFrac = 0;
					if (i % this.channels === 0) {
						this.overflowFramesTotal++;
						this.overflowFramesSinceReport++;
					}
				}
				const value = samples[i];
				if (Number.isFinite(value)) {
					this.ring[this.write] = value;
				} else {
					// A NaN/Inf sample would poison lastOut and
					// the underrun fade; silence it, counted.
					this.ring[this.write] = 0;
					this.nonFiniteSamplesTotal++;
					this.nonFiniteSamplesSinceReport++;
				}
				this.write = (this.write + 1) % this.capacity;
				this.available++;
			}
			// No instant trim here: process() walks an over-target
			// backlog down gradually so latency correction is not
			// an audible hole. Capacity overflow above still drops
			// oldest whole frames (hard bound).
			const standingFrames = this.available / this.channels;
			if (standingFrames > this.maxStandingFrames) this.maxStandingFrames = standingFrames;
		};
	}
	flushRing(epoch, force) {
		if (typeof epoch === 'number') {
			// A forced flush is the feed gate's finite stamp
			// resolution (new engine / re-baselined epoch):
			// adopt even a lower epoch, ring emptied below, or
			// every envelope of the new regime drops as stale.
			if (!force && this.gateEpoch !== null && epoch < this.gateEpoch) return;
			this.gateEpoch = epoch;
		}
		this.flushesTotal++;
		this.noteCompletedUnderrunEpisode();
		this.flushedFramesTotal += Math.floor(this.available / this.channels);
		this.available = 0;
		this.read = this.write;
		this.asrcFrac = 0;
		this.asrcPrev = [0, 0];
		this.lastOut = [0, 0];
		this.fadeBase = [0, 0];
		this.underrunning = false;
		this.continuousUnderrunFrames = 0;
		this.fadeInStep = ${STUDIO_WORKLET_FADE_IN_FRAMES};
		// Re-arm the prebuffer: drawing the next frame the
		// moment it lands would run the ring at zero standing
		// and underrun on ordinary jitter. The learned clock
		// integral survives; only the fill estimate resets.
		this.primed = this.prebuffer === 0;
		this.unprimedCause = this.primed ? null : 'flush';
		this.currentUnprimedFrames = 0;
		this.asrcStandingLp = this.asrcTargetFrames;
	}
	noteCompletedUnderrunEpisode() {
		if (!this.underrunning || this.currentUnderrunEpisodeFrames === 0) return;
		const episodeFrames = this.currentUnderrunEpisodeFrames;
		this.underrunEpisodesCompletedTotal++;
		this.lastCompletedUnderrunFrames = episodeFrames;
		if (episodeFrames > 480) this.underrunEpisodesOver480FramesTotal++;
		if (episodeFrames > 2880) this.underrunEpisodesOver2880FramesTotal++;
		if (episodeFrames > 14400) this.underrunEpisodesOver14400FramesTotal++;
		this.currentUnderrunEpisodeFrames = 0;
	}
	updateAsrc(blockFrames) {
		if (!this.asrc || !this.primed || this.available === 0) return;
		const standing = this.available / this.channels;
		// ~2 s low-pass: 5 ms IPC chunk sawtooth and jitter
		// must not modulate pitch; only crystal drift may.
		const alpha = 1 - Math.exp(-blockFrames / 96000);
		this.asrcStandingLp += (standing - this.asrcStandingLp) * alpha;
		const err = this.asrcStandingLp - this.asrcTargetFrames;
		const max = ${STUDIO_WORKLET_ASRC_MAX_PPM};
		const proportional = ${STUDIO_WORKLET_ASRC_KP_PPM_PER_FRAME} * err;
		const unsaturated = proportional + this.asrcIntegralPpm;
		// Anti-windup: never integrate further into saturation
		// (a burst backlog is the trim's job, not a clock), and
		// never integrate while standing is far from target:
		// starved recovery trickles chunks in (available > 0),
		// so the available===0 gate above does not freeze it,
		// and minutes of large negative error would wind the
		// integral far past the crystal offset.
		// Enter on instantaneous standing too (wider
		// threshold): the low-pass takes ~1 s to cross its
		// threshold after a stall, and that second of large
		// error already slews the integral tens of ppm,
		// while burst-fed standing dips stay inside the
		// wider threshold and never latch.
		if (err > ${STUDIO_WORKLET_ASRC_INTEGRAL_FREEZE_ENTER_FRAMES}
			|| err < -${STUDIO_WORKLET_ASRC_INTEGRAL_FREEZE_ENTER_FRAMES}
			|| standing > this.asrcTargetFrames + ${STUDIO_WORKLET_ASRC_INTEGRAL_FREEZE_STANDING_FRAMES}
			|| standing < this.asrcTargetFrames - ${STUDIO_WORKLET_ASRC_INTEGRAL_FREEZE_STANDING_FRAMES}) {
			this.asrcIntegralFrozen = true;
		} else if (err < ${STUDIO_WORKLET_ASRC_INTEGRAL_FREEZE_EXIT_FRAMES}
			&& err > -${STUDIO_WORKLET_ASRC_INTEGRAL_FREEZE_EXIT_FRAMES}) {
			this.asrcIntegralFrozen = false;
		}
		if (!this.asrcIntegralFrozen && !((unsaturated >= max && err > 0) || (unsaturated <= -max && err < 0))) {
			this.asrcIntegralPpm += ${STUDIO_WORKLET_ASRC_KI_PPM_PER_FRAME_SEC} * err * (blockFrames / 48000);
			this.asrcIntegralPpm = Math.max(-max, Math.min(max, this.asrcIntegralPpm));
		}
		this.asrcPpm = Math.max(-max, Math.min(max, proportional + this.asrcIntegralPpm));
	}
	asrcSample(ch) {
		// Catmull-Rom through prev / current / +1 / +2 frames.
		const t = this.asrcFrac;
		if (t === 0) return this.ring[(this.read + ch) % this.capacity];
		const p0 = this.asrcPrev[ch] || 0;
		const p1 = this.ring[(this.read + ch) % this.capacity];
		const p2 = this.ring[(this.read + this.channels + ch) % this.capacity];
		const p3 = this.ring[(this.read + 2 * this.channels + ch) % this.capacity];
		const t2 = t * t;
		return 0.5 * (2 * p1 + (-p0 + p2) * t
			+ (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2
			+ (-p0 + 3 * p1 - 3 * p2 + p3) * t2 * t);
	}
	noteRenderedFrame(peak) {
		this.renderedFramesTotal++;
		if (peak > 0) this.renderedNonSilentFramesTotal++;
		if (peak >= ${STUDIO_WORKLET_RENDERED_AUDIBLE_PEAK}) this.renderedAudibleFramesTotal++;
		if (peak > this.renderedPeakTotal) this.renderedPeakTotal = peak;
		if (peak > this.renderedPeakSinceReport) this.renderedPeakSinceReport = peak;
	}
	reportStatsIfDue() {
		if (this.framesSinceReport < ${STUDIO_WORKLET_STATS_INTERVAL_FRAMES}) return;
		this.framesSinceReport = 0;
		this.port.postMessage({
			type: 'studio-latency-stats',
			standingMs: this.available / this.channels / 48,
			maxStandingMs: this.maxStandingFrames / 48,
			underrunFrames: this.underrunFramesTotal,
			underrunFramesDelta: this.underrunFramesSinceReport,
			underrunEpisodes: this.underrunEpisodesTotal,
			maxContinuousUnderrunFrames: this.maxContinuousUnderrunFrames,
			reprimes: this.reprimesTotal,
			reprimesDelta: this.reprimesSinceReport,
			reprimePremise: this.reprimePremiseUnverified
				? 'burst-gap-unverified' : 'not-applicable',
			reprimeThresholdFrames: this.reprimeUnderrunFrames,
			prebufferFrameCount: this.prebuffer / this.channels,
			currentContinuousUnderrunFrames: this.continuousUnderrunFrames,
			underrunEpisodesCompleted: this.underrunEpisodesCompletedTotal,
			lastCompletedUnderrunFrames: this.lastCompletedUnderrunFrames,
			underrunEpisodesOver480Frames: this.underrunEpisodesOver480FramesTotal,
			underrunEpisodesOver2880Frames: this.underrunEpisodesOver2880FramesTotal,
			underrunEpisodesOver14400Frames: this.underrunEpisodesOver14400FramesTotal,
			inputChunks: this.inputChunksTotal,
			lastInputChunkFrames: this.lastInputChunkFrames,
			maxInputChunkFrames: this.maxInputChunkFrames,
			inputChunksOver960Frames: this.inputChunksOver960FramesTotal,
			maxFramesBetweenInputChunks: this.maxFramesBetweenInputChunks,
			inputGapsOver480Frames: this.inputGapsOver480FramesTotal,
			unprimedFramesAfterReprime: this.unprimedFramesAfterReprimeTotal,
			maxUnprimedFramesAfterReprime: this.maxUnprimedFramesAfterReprime,
			lastUnprimedFramesAfterReprime: this.lastUnprimedFramesAfterReprime,
			overflowFrames: this.overflowFramesTotal,
			overflowFramesDelta: this.overflowFramesSinceReport,
			trimmedFrames: this.trimmedFramesTotal,
			trimmedFramesDelta: this.trimmedFramesSinceReport,
			nonFiniteSamples: this.nonFiniteSamplesTotal,
			nonFiniteSamplesDelta: this.nonFiniteSamplesSinceReport,
			partialFrameSamples: this.partialFrameSamplesTotal,
			processFrames: this.processFramesTotal,
			drawnFrames: this.drawnFramesTotal,
			drawnNonSilentFrames: this.drawnNonSilentFramesTotal,
			drawnAudibleFrames: this.drawnAudibleFramesTotal,
			drawnPeak: this.drawnPeakTotal,
			drawnPeakSinceReport: this.drawnPeakSinceReport,
			renderedFrames: this.renderedFramesTotal,
			renderedNonSilentFrames: this.renderedNonSilentFramesTotal,
			renderedAudibleFrames: this.renderedAudibleFramesTotal,
			renderedPeak: this.renderedPeakTotal,
			renderedPeakSinceReport: this.renderedPeakSinceReport,
			asrcPpm: this.asrc ? this.asrcPpm : 0,
			asrcIntegralPpm: this.asrc ? this.asrcIntegralPpm : 0,
			asrcInputFrames: this.asrcInputFramesTotal,
			flushes: this.flushesTotal,
			flushedFrames: this.flushedFramesTotal,
			staleEpochFrames: this.staleEpochFramesTotal,
			gateEpoch: this.gateEpoch,
		});
		this.renderedPeakSinceReport = 0;
		this.drawnPeakSinceReport = 0;
		this.maxStandingFrames = this.available / this.channels;
		this.underrunFramesSinceReport = 0;
		this.reprimesSinceReport = 0;
		this.overflowFramesSinceReport = 0;
		this.trimmedFramesSinceReport = 0;
		this.nonFiniteSamplesSinceReport = 0;
	}
	process(_inputs, outputs) {
		const output = outputs[0];
		const frames = output[0].length;
		// Gradual standing trim: at most a few frames per block
		// while above the max-standing threshold.
		if (this.primed && this.available > this.maxStanding) {
			const excessFrames = Math.floor((this.available - this.targetStanding) / this.channels);
			const dropFrames = Math.min(excessFrames, ${STUDIO_WORKLET_TRIM_FRAMES_PER_BLOCK});
			if (dropFrames > 0) {
				this.read = (this.read + dropFrames * this.channels) % this.capacity;
				this.available -= dropFrames * this.channels;
				this.trimmedFramesTotal += dropFrames;
				this.trimmedFramesSinceReport += dropFrames;
				this.asrcFrac = 0;
			}
		}
		if (!this.primed && this.available >= this.prebuffer) {
			this.primed = true;
			if (this.unprimedCause === 'reprime') {
				this.lastUnprimedFramesAfterReprime = this.currentUnprimedFrames;
				if (this.currentUnprimedFrames > this.maxUnprimedFramesAfterReprime) {
					this.maxUnprimedFramesAfterReprime = this.currentUnprimedFrames;
				}
			}
			this.unprimedCause = null;
			this.currentUnprimedFrames = 0;
		}
		this.updateAsrc(frames);
		if (!this.primed) {
			// Prebuffering is not an underrun: plain silence, no
			// fade state, no underrun diagnostics. It IS counted
			// as unprimed cost when a reprime caused it, and it
			// extends the open underrun episode's total gap.
			this.currentUnprimedFrames += frames;
			if (this.unprimedCause === 'reprime') this.unprimedFramesAfterReprimeTotal += frames;
			if (this.underrunning) this.currentUnderrunEpisodeFrames += frames;
			for (let ch = 0; ch < output.length; ch++) output[ch].fill(0);
			this.renderedFramesTotal += frames;
			this.lastOut[0] = 0;
			this.lastOut[1] = 0;
			this.framesSinceReport += frames;
			this.processFramesTotal += frames;
			// Report even while unprimed: drawnFrames staying at
			// zero is the proof evidence, silence is not.
			this.reportStatsIfDue();
			return true;
		}
		for (let frame = 0; frame < frames; frame++) {
			// ASRC interpolation reads two frames ahead; the
			// last two standing frames wait for the next chunk
			// instead of interpolating past the write pointer.
			if (this.primed && this.available >= this.channels * (this.asrc ? 3 : 1)) {
				if (this.underrunning) {
					this.noteCompletedUnderrunEpisode();
					this.underrunning = false;
					this.fadeInStep = 0;
				}
				this.continuousUnderrunFrames = 0;
				this.drawnFramesTotal++;
				let drawnPeak = 0;
				for (let ch = 0; ch < this.channels; ch++) {
					const drawnSample = this.ring[(this.read + ch) % this.capacity];
					const drawnMagnitude = drawnSample < 0 ? -drawnSample : drawnSample;
					if (drawnMagnitude > drawnPeak) drawnPeak = drawnMagnitude;
				}
				if (drawnPeak > 0) this.drawnNonSilentFramesTotal++;
				if (drawnPeak >= ${STUDIO_WORKLET_RENDERED_AUDIBLE_PEAK}) this.drawnAudibleFramesTotal++;
				if (drawnPeak > this.drawnPeakTotal) this.drawnPeakTotal = drawnPeak;
				if (drawnPeak > this.drawnPeakSinceReport) this.drawnPeakSinceReport = drawnPeak;
				const crossfading = this.fadeInStep < ${STUDIO_WORKLET_FADE_IN_FRAMES};
				const alpha = crossfading ? (this.fadeInStep + 1) / ${STUDIO_WORKLET_FADE_IN_FRAMES} : 1;
				let renderedPeak = 0;
				for (let ch = 0; ch < output.length; ch++) {
					const ringChannel = ch < this.channels ? ch : this.duplicateLastChannel ? this.channels - 1 : -1;
					const sample = ringChannel < 0 ? 0
						: this.asrc ? this.asrcSample(ringChannel)
						: this.ring[(this.read + ringChannel) % this.capacity];
					const last = ch < 2 ? this.lastOut[ch] : 0;
					const value = crossfading ? last + (sample - last) * alpha : sample;
					output[ch][frame] = value;
					if (ch < 2) this.lastOut[ch] = value;
					const magnitude = value < 0 ? -value : value;
					if (magnitude > renderedPeak) renderedPeak = magnitude;
				}
				this.noteRenderedFrame(renderedPeak);
				if (crossfading) this.fadeInStep++;
				if (this.asrc) {
					this.asrcFrac += 1 + this.asrcPpm / 1000000;
					while (this.asrcFrac >= 1 && this.available >= this.channels) {
						this.asrcFrac -= 1;
						for (let ch = 0; ch < this.channels; ch++) {
							this.asrcPrev[ch] = this.ring[(this.read + ch) % this.capacity];
						}
						this.read = (this.read + this.channels) % this.capacity;
						this.available -= this.channels;
						this.asrcInputFramesTotal++;
					}
					if (this.asrcFrac >= 1) this.asrcFrac = 0;
				} else {
					this.read = (this.read + this.channels) % this.capacity;
					this.available -= this.channels;
				}
			} else {
				// Single/short underrun: stay primed and resume the
				// moment samples land. Only a sustained outage
				// re-arms the full jitter prebuffer.
				this.continuousUnderrunFrames++;
				this.currentUnderrunEpisodeFrames++;
				if (this.prebuffer > 0 && this.continuousUnderrunFrames > this.reprimeUnderrunFrames) {
					if (this.primed) {
						this.reprimesTotal++;
						this.reprimesSinceReport++;
						this.unprimedCause = 'reprime';
						this.currentUnprimedFrames = 0;
					}
					this.primed = false;
				}
				if (this.continuousUnderrunFrames > this.maxContinuousUnderrunFrames) {
					this.maxContinuousUnderrunFrames = this.continuousUnderrunFrames;
				}
				if (!this.underrunning) {
					this.underrunEpisodesTotal++;
					this.underrunning = true;
					this.fadeOutStep = 0;
					this.fadeBase[0] = this.lastOut[0];
					this.fadeBase[1] = this.lastOut[1];
				}
				this.underrunFramesTotal++;
				this.underrunFramesSinceReport++;
				if (this.fadeOutStep < ${STUDIO_WORKLET_FADE_OUT_FRAMES}) this.fadeOutStep++;
				const gain = 1 - this.fadeOutStep / ${STUDIO_WORKLET_FADE_OUT_FRAMES};
				let renderedPeak = 0;
				for (let ch = 0; ch < output.length; ch++) {
					const value = (ch < 2 ? this.fadeBase[ch] : 0) * gain;
					output[ch][frame] = value;
					if (ch < 2) this.lastOut[ch] = value;
					const magnitude = value < 0 ? -value : value;
					if (magnitude > renderedPeak) renderedPeak = magnitude;
				}
				this.noteRenderedFrame(renderedPeak);
			}
		}
		this.framesSinceReport += frames;
		this.processFramesTotal += frames;
		this.reportStatsIfDue();
		return true;
	}
}
registerProcessor('${options.processorName}', StudioRingProcessor);
`;
}
