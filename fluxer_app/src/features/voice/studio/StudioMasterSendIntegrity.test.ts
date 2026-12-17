// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {
	evaluateStudioMasterContextHealth,
	studioContextHealthyProven,
	StudioMasterFeedGate,
	StudioShareFeedGate,
	STUDIO_MASTER_CONTEXT_MAX_REGENERATIONS_SINCE_HEALTHY,
	STUDIO_MASTER_STAMP_REBASELINE_FRAMES,
	type StudioMasterPcmStamp,
} from './StudioMasterSendIntegrity';
import {studioRingWorkletSource} from './StudioWorkletSource';

/**
 * The shipped worklet, driven exactly as the bridge drives
 * it: feed-gate decision first, flush control on epoch
 * change, silence substitution, stamped envelopes. Energy
 * assertions are on rendered output, not on flags.
 */
interface FakeProcessor {
	port: {
		onmessage: ((event: {data: unknown}) => void) | null;
		postMessage: (message: unknown) => void;
	};
	process(inputs: Array<Array<Float32Array>>, outputs: Array<Array<Float32Array>>): boolean;
	available: number;
}

function createMasterRing(): {processor: FakeProcessor; posted: Array<Record<string, unknown>>} {
	const posted: Array<Record<string, unknown>> = [];
	class FakeAudioWorkletProcessor {
		port = {
			onmessage: null as ((event: {data: unknown}) => void) | null,
			postMessage: (message: unknown) => posted.push(message as Record<string, unknown>),
		};
	}
	let ProcessorClass: (new (options?: unknown) => FakeProcessor) | null = null;
	new Function('AudioWorkletProcessor', 'registerProcessor', studioRingWorkletSource({
		processorName: 'test-master',
		defaultChannels: 2,
	}))(FakeAudioWorkletProcessor, (_name: string, ctor: new (options?: unknown) => FakeProcessor) => {
		ProcessorClass = ctor;
	});
	if (ProcessorClass == null) throw new Error('processor was not registered');
	const processor = new (ProcessorClass as new (options?: unknown) => FakeProcessor)({
		processorOptions: {channels: 2, jitterBufferMs: 40, asrc: true},
	});
	return {processor, posted};
}

const LOUD = new Float32Array(240 * 2).fill(0.9);

function drive(
	gate: StudioMasterFeedGate,
	processor: FakeProcessor,
	stamp: StudioMasterPcmStamp,
	samples: Float32Array = LOUD,
): void {
	const decision = gate.decide(stamp);
	if (decision.flushGateEpoch != null) {
		processor.port.onmessage?.({data: {type: 'studio-flush', gateEpoch: decision.flushGateEpoch}});
	}
	if (!decision.valid || decision.action === 'drop') return;
	processor.port.onmessage?.({
		data: {
			type: 'studio-pcm-frame',
			samples: decision.action === 'feed' ? samples : new Float32Array(samples.length),
			gateEpoch: stamp.gateEpoch,
		},
	});
}

function renderPeak(processor: FakeProcessor, frames: number): number {
	let peak = 0;
	for (let done = 0; done < frames; done += 128) {
		const output = [new Float32Array(128), new Float32Array(128)];
		processor.process([], [output]);
		for (const channel of output) {
			for (const value of channel) peak = Math.max(peak, Math.abs(value));
		}
	}
	return peak;
}

const stamp = (seq: number, over: Partial<StudioMasterPcmStamp> = {}): StudioMasterPcmStamp => ({
	seq,
	engineGeneration: 1,
	gateEpoch: 1,
	gateOpen: true,
	...over,
});

describe('StudioMasterFeedGate + shipped worklet (A-1/A-4/A-5)', () => {
	it('no energy pre-activation: publish-window PCM dropped, muted PCM silence-substituted', () => {
		const gate = new StudioMasterFeedGate();
		const {processor, posted} = createMasterRing();
		// Publish window (no confirmed mute yet): loud PCM
		// must not enter the ring at all.
		for (let seq = 1; seq <= 40; seq++) drive(gate, processor, stamp(seq));
		expect(processor.available).toBe(0);
		expect(renderPeak(processor, 4800)).toBe(0);
		expect(gate.counters().droppedClosedFrames).toBe(40);
		// Muted confirmed, not yet active: ring clock moves
		// on silence, rendered energy stays exactly zero.
		gate.noteMutedConfirmed();
		for (let seq = 41; seq <= 120; seq++) drive(gate, processor, stamp(seq));
		expect(renderPeak(processor, 9600)).toBe(0);
		expect(posted.at(-1)).toMatchObject({renderedAudibleFrames: 0, renderedPeak: 0});
		expect(gate.counters().silenceSubstitutedFrames).toBe(80);
		// Verified unmute: the same loud PCM now sounds.
		gate.noteActive();
		for (let seq = 121; seq <= 200; seq++) drive(gate, processor, stamp(seq));
		expect(renderPeak(processor, 9600)).toBeGreaterThan(0.5);
	});

	it('mute failure is no-send: closed+flushed feed accepts no samples', () => {
		const gate = new StudioMasterFeedGate();
		const {processor} = createMasterRing();
		gate.noteActive();
		for (let seq = 1; seq <= 40; seq++) drive(gate, processor, stamp(seq));
		expect(renderPeak(processor, 1280)).toBeGreaterThan(0.5);
		// Deactivation closes+flushes synchronously; the mute
		// then fails, so noteMutedConfirmed never runs.
		gate.close();
		processor.port.onmessage?.({data: {type: 'studio-flush', gateEpoch: 1}});
		for (let seq = 41; seq <= 120; seq++) drive(gate, processor, stamp(seq));
		expect(processor.available).toBe(0);
		expect(renderPeak(processor, 9600)).toBe(0);
	});

	it('PTT/mute epoch change flushes the standing tail; gate-closed samples never sound', () => {
		const gate = new StudioMasterFeedGate();
		const {processor, posted} = createMasterRing();
		gate.noteActive();
		for (let seq = 1; seq <= 40; seq++) drive(gate, processor, stamp(seq));
		// Ring is standing loud; do not drain it.
		expect(processor.available).toBeGreaterThan(0);
		// Mute: new epoch, gate closed. Even loud in-flight
		// samples stamped closed are silence-substituted.
		for (let seq = 41; seq <= 120; seq++) {
			drive(gate, processor, stamp(seq, {gateEpoch: 2, gateOpen: false}));
		}
		expect(renderPeak(processor, 19200)).toBe(0);
		expect(gate.counters()).toMatchObject({gateEpochChanges: 1, gateClosedSilenceFrames: 80});
		expect(posted.at(-1)!.flushes as number).toBeGreaterThanOrEqual(1);
		expect(posted.at(-1)!.flushedFrames as number).toBeGreaterThan(0);
		// Reopen: another epoch, audio sounds again.
		for (let seq = 121; seq <= 200; seq++) drive(gate, processor, stamp(seq, {gateEpoch: 3}));
		expect(renderPeak(processor, 9600)).toBeGreaterThan(0.5);
	});

	it('stamp negatives: unstamped, duplicate, out-of-order, stale epoch dropped; gap/generation counted', () => {
		const gate = new StudioMasterFeedGate();
		gate.noteActive();
		expect(gate.decide({}).valid).toBe(false);
		expect(gate.decide(stamp(10)).action).toBe('feed');
		expect(gate.decide(stamp(10)).valid).toBe(false); // duplicate
		expect(gate.decide(stamp(9)).valid).toBe(false); // out of order
		expect(gate.decide(stamp(14)).action).toBe('feed'); // gap of 3
		expect(gate.decide(stamp(15, {gateEpoch: 0})).valid).toBe(false); // stale epoch
		expect(gate.counters()).toMatchObject({
			unstampedFrames: 1,
			duplicateOrOutOfOrderFrames: 2,
			seqGapFrames: 3,
			staleEpochFrames: 1,
		});
		// Engine respawn: seq restarts, ring flush requested,
		// no fabricated gap across generations.
		const decision = gate.decide(stamp(1, {engineGeneration: 2}));
		expect(decision).toMatchObject({action: 'feed', valid: true, flushGateEpoch: 1});
		expect(gate.counters()).toMatchObject({generationChanges: 1, seqGapFrames: 3});
		// u32 wrap is the next frame, not a regression.
		const wrap = new StudioMasterFeedGate();
		wrap.noteActive();
		expect(wrap.decide(stamp(0xffffffff)).action).toBe('feed');
		expect(wrap.decide(stamp(0)).action).toBe('feed');
	});
});

describe('evaluateStudioMasterContextHealth (A-3)', () => {
	const base = {
		state: 'running',
		sampleRate: 48000,
		requiredSampleRate: 48000,
		everRan: true,
		nonRunningForMs: 0,
		clockStalledForMs: 0,
		rateRegenerations: 0,
	};
	it('closed, frozen clock, and grace-expired interruption regenerate', () => {
		expect(evaluateStudioMasterContextHealth({...base, state: 'closed'})).toBe('regenerate-closed');
		expect(evaluateStudioMasterContextHealth({...base, clockStalledForMs: 1000})).toBe(
			'regenerate-clock-stalled',
		);
		expect(evaluateStudioMasterContextHealth({...base, clockStalledForMs: 999})).toBe('ok');
		expect(
			evaluateStudioMasterContextHealth({...base, state: 'interrupted', nonRunningForMs: 1500}),
		).toBe('regenerate-interrupted');
		expect(
			evaluateStudioMasterContextHealth({...base, state: 'suspended', nonRunningForMs: 2000}),
		).toBe('regenerate-suspended');
	});
	it('autoplay suspension and in-grace interruption only resume', () => {
		expect(
			evaluateStudioMasterContextHealth({
				...base,
				state: 'suspended',
				everRan: false,
				nonRunningForMs: 60000,
			}),
		).toBe('resume');
		expect(
			evaluateStudioMasterContextHealth({...base, state: 'interrupted', nonRunningForMs: 100}),
		).toBe('resume');
	});
	it('wrong rate: one regeneration, then explicit no-send (never wrong pitch)', () => {
		expect(evaluateStudioMasterContextHealth({...base, sampleRate: 44100})).toBe('regenerate-rate');
		expect(
			evaluateStudioMasterContextHealth({...base, sampleRate: 44100, rateRegenerations: 1}),
		).toBe('no-send-rate');
	});
});

describe('stamp finite resolution (H-5)', () => {
	const st = (seq: number, over: Record<string, unknown> = {}) =>
		({seq, engineGeneration: 1, gateEpoch: 5, gateOpen: true, ...over}) as never;
	it('sustained stale epoch re-baselines with forced flush; a short tail does not', () => {
		const gate = new StudioMasterFeedGate(); gate.noteActive();
		expect(gate.decide(st(100)).action).toBe('feed');
		for (let i = 0; i < 10; i++) expect(gate.decide(st(101 + i, {gateEpoch: 1})).valid).toBe(false);
		expect(gate.counters().epochRebaselines).toBe(0);
		let last = gate.decide(st(111, {gateEpoch: 1}));
		for (let i = 11; i < STUDIO_MASTER_STAMP_REBASELINE_FRAMES; i++) last = gate.decide(st(101 + i, {gateEpoch: 1}));
		expect(last).toMatchObject({valid: true, action: 'feed', flushGateEpoch: 1, flushForce: true});
		expect(gate.counters()).toMatchObject({epochRebaselines: 1, gateEpoch: 1});
		expect(gate.decide(st(400, {gateEpoch: 1})).action).toBe('feed');
	});
	it('regressed advancing seq re-baselines; replayed duplicate never does', () => {
		const gate = new StudioMasterFeedGate(); gate.noteActive();
		gate.decide(st(100000));
		let last = gate.decide(st(1));
		for (let i = 2; i <= STUDIO_MASTER_STAMP_REBASELINE_FRAMES; i++) last = gate.decide(st(i));
		expect(last.valid).toBe(true);
		expect(gate.counters().seqRebaselines).toBe(1);
		const dup = new StudioMasterFeedGate(); dup.noteActive();
		dup.decide(st(50));
		for (let i = 0; i < STUDIO_MASTER_STAMP_REBASELINE_FRAMES * 2; i++) expect(dup.decide(st(50)).valid).toBe(false);
		expect(dup.counters().seqRebaselines).toBe(0);
	});
	it('unstamped stays fail-closed with a named failure, cleared by a valid frame; reasons separated', () => {
		const gate = new StudioMasterFeedGate(); gate.noteActive();
		for (let i = 0; i < STUDIO_MASTER_STAMP_REBASELINE_FRAMES; i++) {
			expect(gate.decide({})).toMatchObject({valid: false, reason: 'unstamped'});
		}
		expect(gate.counters()).toMatchObject({stampFailureReason: 'unstamped', stampFailureEpisodes: 1, fedFrames: 0});
		expect(gate.decide(st(1, {gateOpen: false}))).toMatchObject({action: 'silence', reason: 'gate-closed'});
		expect(gate.counters().stampFailureReason).toBeNull();
	});
	it('generation change adopts a lower epoch (forced flush)', () => {
		const gate = new StudioMasterFeedGate(); gate.noteActive();
		gate.decide(st(100));
		expect(gate.decide(st(1, {engineGeneration: 2, gateEpoch: 1}))).toMatchObject({valid: true, flushForce: true});
	});
});

describe('audit mediums: A-5 generation regression / A-3 finite regeneration', () => {
	const st = (seq: number, generation: number) =>
		({seq, engineGeneration: generation, gateEpoch: 5, gateOpen: true}) as never;
	it('regressed generation is dropped, not adopted; advancing streak re-baselines finite', () => {
		const gate = new StudioMasterFeedGate();
		gate.noteActive();
		expect(gate.decide(st(100, 3)).action).toBe('feed');
		// Stale-child tail at a lower generation: never sounds,
		// and the current stream still feeds after it.
		for (let i = 0; i < 10; i++) {
			expect(gate.decide(st(200 + i, 2))).toMatchObject({action: 'drop', valid: false, reason: 'generation-regression'});
		}
		expect(gate.decide(st(101, 3)).action).toBe('feed');
		expect(gate.counters()).toMatchObject({generationRegressionFrames: 10, generationRebaselines: 0, engineGeneration: 3});
		// Sustained advancing regressed stream = main restarted:
		// finite re-baseline with flush, then it feeds.
		let last = gate.decide(st(300, 1));
		for (let i = 1; i < STUDIO_MASTER_STAMP_REBASELINE_FRAMES; i++) last = gate.decide(st(300 + i, 1));
		expect(last.action).toBe('feed');
		expect(last.flushForce).toBe(true);
		expect(gate.counters()).toMatchObject({generationRebaselines: 1, engineGeneration: 1});
	});
	it('regeneration without a healthy observation is finite, then named no-send', () => {
		const base = {
			state: 'closed', sampleRate: 48000, requiredSampleRate: 48000,
			everRan: true, nonRunningForMs: 0, clockStalledForMs: 0, rateRegenerations: 0,
		};
		expect(evaluateStudioMasterContextHealth({...base, regenerationsSinceHealthy: STUDIO_MASTER_CONTEXT_MAX_REGENERATIONS_SINCE_HEALTHY - 1})).toBe('regenerate-closed');
		expect(evaluateStudioMasterContextHealth({...base, regenerationsSinceHealthy: STUDIO_MASTER_CONTEXT_MAX_REGENERATIONS_SINCE_HEALTHY})).toBe('no-send-regeneration-exhausted');
		expect(evaluateStudioMasterContextHealth({...base, state: 'running', regenerationsSinceHealthy: 99})).toBe('ok');
	});
});

describe('StudioShareFeedGate + shipped worklet (bus-2 muted publish)', () => {
	it('publish-window PCM is not injected: closed drops, muted silence, active feeds', () => {
		const gate = new StudioShareFeedGate();
		const {processor, posted} = createMasterRing();
		const driveShare = (samples: Float32Array = LOUD): void => {
			const decision = gate.decide();
			if (decision.action === 'drop') return;
			processor.port.onmessage?.({
				data: decision.action === 'feed' ? samples : new Float32Array(samples.length),
			});
		};
		// Publish window (pre-mute, no confirmed mute yet):
		// loud bus-2 PCM must not enter the ring at all.
		for (let i = 0; i < 40; i++) driveShare();
		expect(processor.available).toBe(0);
		expect(renderPeak(processor, 4800)).toBe(0);
		expect(gate.counters()).toMatchObject({phase: 'closed', droppedClosedFrames: 40, fedFrames: 0});
		// Muted confirmed, not yet active: ring clock moves
		// on silence, rendered energy stays exactly zero.
		gate.noteMutedConfirmed();
		for (let i = 0; i < 80; i++) driveShare();
		expect(renderPeak(processor, 9600)).toBe(0);
		expect(posted.at(-1)).toMatchObject({renderedAudibleFrames: 0, renderedPeak: 0});
		expect(gate.counters().silenceSubstitutedFrames).toBe(80);
		// Verified unmute + placeholder presented: feeds.
		gate.noteActive();
		for (let i = 0; i < 80; i++) driveShare();
		expect(renderPeak(processor, 9600)).toBeGreaterThan(0.5);
		expect(gate.counters().fedFrames).toBe(80);
		// Deactivation/proof-block closes + flushes: the
		// standing tail is gone and new PCM drops again.
		for (let i = 0; i < 40; i++) driveShare();
		gate.close();
		processor.port.onmessage?.({data: {type: 'studio-flush', force: true}});
		for (let i = 0; i < 40; i++) driveShare();
		expect(processor.available).toBe(0);
		expect(renderPeak(processor, 4800)).toBe(0);
		expect(gate.counters().droppedClosedFrames).toBe(80);
	});
});

describe('A-3/A-4 bypass closures', () => {
	it('same-epoch gateOpen flip flushes both ways, counted', () => {
		const gate = new StudioMasterFeedGate();
		gate.noteActive();
		const f = (seq: number, gateOpen: boolean) => gate.decide({seq, engineGeneration: 1, gateEpoch: 5, gateOpen});
		expect(f(1, true).flushGateEpoch).toBeNull();
		const muted = f(2, false);
		expect(muted.action).toBe('silence');
		expect(muted.flushGateEpoch).toBe(5);
		expect(f(3, false).flushGateEpoch).toBeNull();
		expect(f(4, true).flushGateEpoch).toBe(5);
		expect(gate.counters().gateOpenTransitionsWithoutEpoch).toBe(2);
		expect(gate.counters().flushRequests).toBe(2);
	});
	it('regenerated context is healthy only after sustained clock advance', () => {
		// Instant post-regen 'ok' (advance 0) and a 1 s run then
		// freeze must not reset the finite regeneration cap.
		expect(studioContextHealthyProven({state: 'running', clockAdvanceSec: 0, clockStalledForMs: 0})).toBe(false);
		expect(studioContextHealthyProven({state: 'running', clockAdvanceSec: 1, clockStalledForMs: 0})).toBe(false);
		expect(studioContextHealthyProven({state: 'running', clockAdvanceSec: 30, clockStalledForMs: 5000})).toBe(false);
		expect(studioContextHealthyProven({state: 'suspended', clockAdvanceSec: 30, clockStalledForMs: 0})).toBe(false);
		expect(studioContextHealthyProven({state: 'running', clockAdvanceSec: 10, clockStalledForMs: 0})).toBe(true);
	});
});
