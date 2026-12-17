// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {
	evaluateStudioMasterContextHealth,
	StudioMasterFeedGate,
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
