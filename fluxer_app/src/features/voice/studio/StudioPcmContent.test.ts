// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {
	evaluateStudioAudioContextProof,
	evaluateStudioPublishGate,
	isStudioPcmProofCurrent,
	isStudioPcmRateValid,
	StudioPcmContentMeter,
	studioPcmContentAdvanceReason,
	studioPcmContentAdvanced,
	studioPcmFirstZeroHop,
} from './StudioPcmContent';

function frame(samplesPerChannel: number, value = 0.25): Float32Array {
	return new Float32Array(samplesPerChannel * 2).fill(value);
}

describe('StudioPcmContentMeter (content / rate / jitter evidence)', () => {
	it('counts frames, samples, silence, peak and gaps', () => {
		const meter = new StudioPcmContentMeter();
		meter.note(frame(240), 2, 1000);
		meter.note(frame(240, 0), 2, 1005);
		meter.note(frame(240, 0.5), 2, 1120);
		const snap = meter.snapshot();
		expect(snap.frames).toBe(3);
		expect(snap.samplesPerChannel).toBe(720);
		expect(snap.silentFrames).toBe(1);
		expect(snap.nonSilentFrames).toBe(2);
		// One counted gap is evidence, not yet a verdict:
		// jitter is unmeasured until a window completes and
		// a single gap never invalidates the feed.
		expect(snap.jitterValid).toBeNull();
		expect(snap.invalidJitterGaps).toBe(1);
		expect(snap.lastGapMs).toBe(115);
		expect(snap.peak).toBe(0.5);
		expect(snap.maxGapMs).toBe(115);
		expect(snap.gapsOver50Ms).toBe(1);
		expect(snap.rateValid).toBeNull();
	});

	it('measures a valid 48 kHz rate over the window', () => {
		const meter = new StudioPcmContentMeter();
		// 5 ms frames (240 samples/ch) for 600 ms.
		for (let i = 0; i <= 120; i += 1) meter.note(frame(240), 2, i * 5);
		const snap = meter.snapshot();
		expect(snap.measuredRateHz).not.toBeNull();
		expect(snap.rateValid).toBe(true);
		expect(snap.invalidRateWindows).toBe(0);
	});

	it('names a 44.1 kHz feed labelled 48 kHz as rate-invalid', () => {
		const meter = new StudioPcmContentMeter();
		// 220.5 samples/ch per 5 ms ≈ 44.1 kHz. Two
		// consecutive invalid windows name rate-invalid;
		// one window alone stays unmeasured (burst guard).
		for (let i = 0; i <= 240; i += 1) {
			meter.note(frame(i % 2 === 0 ? 220 : 221), 2, i * 5);
		}
		const snap = meter.snapshot();
		expect(snap.rateValid).toBe(false);
		expect(snap.invalidRateWindows).toBeGreaterThan(0);
		expect(isStudioPcmRateValid(44100)).toBe(false);
		expect(isStudioPcmRateValid(48000)).toBe(true);
		expect(isStudioPcmRateValid(null)).toBeNull();
	});

	it('residue below -80 dBFS is non-silent but never audible, and names itself', () => {
		const meter = new StudioPcmContentMeter();
		for (let i = 0; i <= 120; i += 1) meter.note(frame(240), 2, i * 5);
		const baseline = meter.snapshot();
		// -115 dBFS residue: non-zero, far below audible.
		for (let i = 121; i <= 124; i += 1) meter.note(frame(240, 0.0000018), 2, i * 5);
		const snap = meter.snapshot();
		expect(snap.nonSilentFrames).toBeGreaterThan(baseline.nonSilentFrames);
		expect(snap.audibleFrames).toBe(baseline.audibleFrames);
		expect(snap.peakBuckets[1]).toBe(4);
		expect(studioPcmContentAdvanceReason(baseline, snap, {requireAudible: true})).toBe(
			'content-residue-silent',
		);
		// Liveness without audible requirement stays quiet-alive.
		expect(studioPcmContentAdvanceReason(baseline, snap)).toBeNull();
	});

	it('seq basis: catch-up burst does not read as high rate; dup/gap/reset counted apart', () => {
		const meter = new StudioPcmContentMeter();
		// 5 ms frames seq 0..60 arriving on time (0..300 ms),
		// then a 200 ms stall whose 40 queued frames burst in
		// at 500 ms, then on-time frames to 700 ms.
		for (let seq = 0; seq <= 60; seq += 1) meter.note(frame(240), 2, seq * 5, seq);
		for (let seq = 61; seq <= 100; seq += 1) meter.note(frame(240), 2, 500, seq);
		for (let seq = 101; seq <= 140; seq += 1) {
			meter.note(frame(240), 2, 500 + (seq - 100) * 5, seq);
		}
		const snap = meter.snapshot();
		expect(snap.rateValid).toBe(true);
		expect(snap.invalidRateWindows).toBe(0);
		expect(snap.seqGaps).toBe(0);
		// Duplicate adds no production; missing seqs are a
		// counted gap; backwards seq is a counted reset into
		// a fresh unmeasured episode.
		meter.note(frame(240), 2, 705, 140);
		meter.note(frame(240), 2, 710, 143);
		expect(meter.snapshot().seqDuplicates).toBe(1);
		expect(meter.snapshot().seqGaps).toBe(2);
		meter.note(frame(240), 2, 715, 0);
		expect(meter.snapshot().seqResets).toBe(1);
		expect(meter.snapshot().rateValid).toBeNull();
	});

	it('one invalid rate window is evidence only; consecutive windows name it', () => {
		const meter = new StudioPcmContentMeter();
		// Valid 48 kHz first (one 500 ms window, i=0..100).
		for (let i = 0; i <= 101; i += 1) meter.note(frame(240), 2, i * 5);
		expect(meter.snapshot().rateValid).toBe(true);
		// One 44.1 kHz window: prior verdict stands, counted.
		for (let i = 102; i <= 201; i += 1) {
			meter.note(frame(i % 2 === 0 ? 220 : 221), 2, i * 5);
		}
		const oneBad = meter.snapshot();
		expect(oneBad.invalidRateWindows).toBe(1);
		expect(oneBad.consecutiveInvalidRateWindows).toBe(1);
		expect(oneBad.rateValid).toBe(true);
		// Second consecutive invalid window names rate-invalid.
		for (let i = 202; i <= 301; i += 1) {
			meter.note(frame(i % 2 === 0 ? 220 : 221), 2, i * 5);
		}
		expect(meter.snapshot().rateValid).toBe(false);
		expect(meter.snapshot().consecutiveInvalidRateWindows).toBeGreaterThanOrEqual(2);
	});

	it('a stall resets the rate verdict instead of proving the resumed feed', () => {
		const meter = new StudioPcmContentMeter();
		for (let i = 0; i <= 120; i += 1) meter.note(frame(240), 2, i * 5);
		expect(meter.snapshot().rateValid).toBe(true);
		meter.note(frame(240), 2, 600 + 5_000);
		expect(meter.snapshot().rateValid).toBeNull();
		expect(meter.snapshot().measuredRateHz).toBeNull();
		// Jitter verdict also resets to unmeasured: the old
		// episode neither proves nor condemns the resumed feed.
		expect(meter.snapshot().jitterValid).toBeNull();
		expect(meter.snapshot().windowCompletedAtMs).toBe(0);
	});

	it('content advance requires measured rate/jitter; silence is live, audible is separate', () => {
		const meter = new StudioPcmContentMeter();
		for (let i = 0; i <= 120; i += 1) meter.note(frame(240), 2, i * 5);
		const baseline = meter.snapshot();
		expect(baseline.rateValid).toBe(true);
		expect(baseline.jitterValid).toBe(true);
		expect(studioPcmContentAdvanced(baseline, meter.snapshot())).toBe(false);
		meter.note(frame(240), 2, 605);
		meter.note(frame(240), 2, 610);
		expect(studioPcmContentAdvanced(baseline, meter.snapshot())).toBe(true);
		// All-silence advance is quiet-but-live liveness;
		// audible proof is the separate requireAudible check.
		const silentBase = meter.snapshot();
		meter.note(frame(240, 0), 2, 615);
		meter.note(frame(240, 0), 2, 620);
		expect(studioPcmContentAdvanceReason(silentBase, meter.snapshot())).toBeNull();
		expect(studioPcmContentAdvanceReason(silentBase, meter.snapshot(), {requireAudible: true})).toBe(
			'content-silent',
		);
		// Unmeasured rate/jitter never passes.
		const fresh = new StudioPcmContentMeter();
		fresh.note(frame(240), 2, 0);
		const freshBase = fresh.snapshot();
		fresh.note(frame(240), 2, 5);
		fresh.note(frame(240), 2, 10);
		expect(studioPcmContentAdvanceReason(freshBase, fresh.snapshot())).toBe('pcm-rate-unmeasured');
		const bad = new StudioPcmContentMeter();
		for (let i = 0; i <= 120; i += 1) bad.note(frame(240), 2, i * 5);
		const badBase = bad.snapshot();
		const nanFrame = frame(960);
		nanFrame[0] = Number.NaN;
		bad.note(nanFrame, 2, 620);
		expect(bad.snapshot().nonFiniteSamples).toBe(1);
		expect(studioPcmContentAdvanceReason(badBase, bad.snapshot())).toBe('content-invalid');
		expect(studioPcmContentAdvanced(null, meter.snapshot())).toBe(false);
		expect(studioPcmContentAdvanced(baseline, null)).toBe(false);
	});

	it('single jitter gap is counted evidence, not a dropped send', () => {
		const meter = new StudioPcmContentMeter();
		for (let i = 0; i <= 120; i += 1) meter.note(frame(240), 2, i * 5);
		expect(meter.snapshot().jitterValid).toBe(true);
		const baseline = meter.snapshot();
		// 115 ms hole, then catch-up frames: counted, but one
		// IPC stall must not invalidate the feed / drop a
		// claimed send for a second.
		meter.note(frame(240), 2, 715);
		meter.note(frame(240), 2, 720);
		expect(meter.snapshot().invalidJitterGaps).toBe(1);
		expect(meter.snapshot().jitterValid).toBe(true);
		expect(studioPcmContentAdvanceReason(baseline, meter.snapshot())).toBeNull();
	});

	it('single gap crossing a rate window does not read as wrong rate', () => {
		const meter = new StudioPcmContentMeter();
		// Valid feed up to just before the first window ends.
		for (let i = 0; i <= 99; i += 1) meter.note(frame(240), 2, i * 5);
		// One 120 ms IPC stall, then the queued burst lands.
		// The gap is counted jitter evidence; neither jitter
		// nor rate may invalidate (single-jitter no-send).
		meter.note(frame(240), 2, 615);
		for (let i = 0; i < 24; i += 1) meter.note(frame(240), 2, 615);
		for (let i = 1; i <= 40; i += 1) meter.note(frame(240), 2, 615 + i * 5);
		const snap = meter.snapshot();
		expect(snap.invalidJitterGaps).toBe(1);
		expect(snap.jitterValid).toBe(true);
		expect(snap.rateValid).toBe(true);
		expect(snap.invalidRateWindows).toBe(0);
		// Lost-frame variant: no burst, cadence resumes after
		// the hole. The lost stall time is forgiven in the
		// rate denominator; the gap remains counted.
		const lost = new StudioPcmContentMeter();
		for (let i = 0; i <= 99; i += 1) lost.note(frame(240), 2, i * 5);
		for (let i = 0; i <= 60; i += 1) lost.note(frame(240), 2, 615 + i * 5);
		expect(lost.snapshot().invalidJitterGaps).toBe(1);
		expect(lost.snapshot().jitterValid).toBe(true);
		expect(lost.snapshot().rateValid).toBe(true);
	});

	it('sustained or severe jitter is a named failure until a clean window', () => {
		const meter = new StudioPcmContentMeter();
		for (let i = 0; i <= 120; i += 1) meter.note(frame(240), 2, i * 5);
		expect(meter.snapshot().jitterValid).toBe(true);
		const baseline = meter.snapshot();
		// Five >50 ms gaps inside one window = sustained.
		let atMs = 600;
		for (let i = 0; i < 5; i += 1) {
			atMs += 60;
			meter.note(frame(240), 2, atMs);
		}
		expect(meter.snapshot().invalidJitterGaps).toBe(5);
		expect(meter.snapshot().jitterValid).toBe(false);
		expect(studioPcmContentAdvanceReason(baseline, meter.snapshot())).toBe('pcm-jitter-invalid');
		// A full clean 500 ms window restores jitter validity;
		// cumulative gap evidence is retained.
		for (let i = 1; i <= 220; i += 1) meter.note(frame(240), 2, atMs + i * 5);
		expect(meter.snapshot().jitterValid).toBe(true);
		expect(meter.snapshot().invalidJitterGaps).toBe(5);
		// One severe gap invalidates immediately.
		const severe = new StudioPcmContentMeter();
		for (let i = 0; i <= 120; i += 1) severe.note(frame(240), 2, i * 5);
		severe.note(frame(240), 2, 600 + 300);
		expect(severe.snapshot().jitterValid).toBe(false);
		expect(severe.snapshot().invalidJitterGaps).toBe(1);
	});

	it('resetEpisode: verdict unmeasured and window contains only post-flip frames', () => {
		const meter = new StudioPcmContentMeter();
		for (let i = 0; i <= 120; i += 1) meter.note(frame(240), 2, i * 5);
		expect(meter.snapshot().rateValid).toBe(true);
		const framesBefore = meter.snapshot().frames;
		meter.resetEpisode();
		expect(meter.snapshot().rateValid).toBeNull();
		expect(meter.snapshot().jitterValid).toBeNull();
		expect(meter.snapshot().windowCompletedAtMs).toBe(0);
		// Cumulative evidence is kept.
		expect(meter.snapshot().frames).toBe(framesBefore);
		// Post-flip frames at 48 kHz complete a fresh window;
		// the flip gap itself is not charged as jitter.
		for (let i = 0; i <= 120; i += 1) meter.note(frame(240), 2, 10_000 + i * 5);
		expect(meter.snapshot().rateValid).toBe(true);
		expect(meter.snapshot().jitterValid).toBe(true);
		expect(meter.snapshot().windowCompletedAtMs).toBeGreaterThan(10_000);
	});

	it('proof current requires frames and a window after the episode start', () => {
		const meter = new StudioPcmContentMeter();
		for (let i = 0; i <= 120; i += 1) meter.note(frame(240), 2, 1000 + i * 5);
		const proven = meter.snapshot();
		expect(proven.rateValid).toBe(true);
		expect(proven.windowCompletedAtMs).toBeGreaterThan(1000);
		// Episode starting before the window: current.
		expect(isStudioPcmProofCurrent(proven, 1000, 0)).toBe(true);
		// Flip after the verdict: old PCM must not publish.
		expect(isStudioPcmProofCurrent(proven, proven.windowCompletedAtMs + 1, proven.frames)).toBe(false);
		// New frames after the flip but no new window yet.
		meter.note(frame(240), 2, proven.windowCompletedAtMs + 10);
		expect(isStudioPcmProofCurrent(meter.snapshot(), proven.windowCompletedAtMs + 1, proven.frames)).toBe(false);
		expect(isStudioPcmProofCurrent(null, 0, 0)).toBe(false);
	});
});

describe('AudioContext actual sampleRate proof', () => {
	it('running 48 kHz only', () => {
		expect(evaluateStudioAudioContextProof({state: 'running', sampleRate: 48000})).toMatchObject({
			ok: true,
			reason: 'context-ok',
		});
		expect(evaluateStudioAudioContextProof({state: 'running', sampleRate: 44100})).toMatchObject({
			ok: false,
			reason: 'context-sample-rate-mismatch',
		});
		expect(evaluateStudioAudioContextProof({state: 'suspended', sampleRate: 48000})).toMatchObject({
			ok: false,
			reason: 'context-not-running',
		});
		expect(evaluateStudioAudioContextProof({state: null, sampleRate: null})).toMatchObject({
			ok: false,
			reason: 'context-unknown',
		});
	});
});

describe('publish gate (nothing publishes before PCM proof)', () => {
	const ok = {
		desired: true,
		pcmAgeMs: 10,
		rateValid: true,
		jitterValid: true,
		contextState: 'running',
		contextSampleRate: 48000,
	};
	it('allows only fresh valid PCM on a running 48 kHz context', () => {
		expect(evaluateStudioPublishGate(ok)).toEqual({
			allowed: true,
			reason: 'publish-allowed',
		});
		expect(evaluateStudioPublishGate({...ok, pcmAgeMs: null}).reason).toBe('pcm-not-proven');
		expect(evaluateStudioPublishGate({...ok, pcmAgeMs: 751}).reason).toBe('pcm-stale');
		expect(evaluateStudioPublishGate({...ok, rateValid: false}).reason).toBe('pcm-rate-invalid');
		expect(evaluateStudioPublishGate({...ok, rateValid: null}).reason).toBe('pcm-rate-unmeasured');
		expect(evaluateStudioPublishGate({...ok, jitterValid: null}).reason).toBe('pcm-jitter-unmeasured');
		expect(evaluateStudioPublishGate({...ok, jitterValid: false}).reason).toBe('pcm-jitter-invalid');
		expect(evaluateStudioPublishGate({...ok, contextSampleRate: 44100}).reason).toBe('context-sample-rate-mismatch');
		expect(evaluateStudioPublishGate({...ok, contextState: 'suspended'}).reason).toBe('context-not-running');
		expect(evaluateStudioPublishGate({...ok, proofCurrent: false}).reason).toBe('pcm-proof-stale');
		expect(evaluateStudioPublishGate({...ok, proofCurrent: true}).allowed).toBe(true);
		expect(evaluateStudioPublishGate({...ok, desired: false}).reason).toBe('not-desired');
		expect(evaluateStudioPublishGate({...ok, suppressed: true}).reason).toBe('suppressed');
	});
});

describe('studioPcmFirstZeroHop (copy names the first zero)', () => {
	const moved = {
		subscriberFrames: 10,
		acceptedFrames: 10,
		consumedFrames: 10,
		drawnFrames: 10,
		renderedNonSilentFrames: 10,
		nonSilentAccepted: true,
	};
	it('names subscriber only with expected evidence (.94 strict)', () => {
		expect(studioPcmFirstZeroHop({...moved, subscriberFrames: 0, acceptedFrames: 0, consumedFrames: 0, drawnFrames: 0, renderedNonSilentFrames: 0})).toBeNull();
		expect(studioPcmFirstZeroHop({...moved, subscriberFrames: 0, acceptedFrames: 0, consumedFrames: 0, drawnFrames: 0, renderedNonSilentFrames: 0, expected: true})).toBe('subscriber');
		// Transient upstream does not blame downstream.
		expect(studioPcmFirstZeroHop({...moved, subscriberFrames: 2, acceptedFrames: 0})).toBeNull();
	});
	it('names each later hop in order, null only when all moved', () => {
		expect(studioPcmFirstZeroHop({...moved, acceptedFrames: 0})).toBe('accepted');
		expect(studioPcmFirstZeroHop({...moved, consumedFrames: 0})).toBe('consumed');
		expect(studioPcmFirstZeroHop({...moved, drawnFrames: 0})).toBe('worklet-drawn');
		expect(studioPcmFirstZeroHop({...moved, renderedNonSilentFrames: 0})).toBe('worklet-rendered-non-silent');
		expect(studioPcmFirstZeroHop(moved)).toBeNull();
		// Unknown worklet / intentional silence are not zeros.
		expect(studioPcmFirstZeroHop({...moved, drawnFrames: null, renderedNonSilentFrames: null})).toBeNull();
		expect(studioPcmFirstZeroHop({...moved, renderedNonSilentFrames: 0, nonSilentAccepted: false})).toBeNull();
	});
});
