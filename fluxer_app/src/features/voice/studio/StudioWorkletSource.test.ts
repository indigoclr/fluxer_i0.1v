// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {
	STUDIO_WORKLET_FADE_IN_FRAMES,
	STUDIO_WORKLET_FADE_OUT_FRAMES,
	studioRingWorkletSource,
} from './StudioWorkletSource';

interface FakeProcessor {
	port: {
		onmessage: ((event: {data: Float32Array}) => void) | null;
		postMessage: (message: unknown) => void;
	};
	process(inputs: Array<Array<Float32Array>>, outputs: Array<Array<Float32Array>>): boolean;
	available: number;
	capacity: number;
	maxStanding: number;
	targetStanding: number;
	primed: boolean;
}

function createProcessor(
	options: Parameters<typeof studioRingWorkletSource>[0],
	channels?: number,
	jitterBufferMs?: number,
	asrc?: boolean,
): {processor: FakeProcessor; posted: Array<Record<string, unknown>>} {
	const posted: Array<Record<string, unknown>> = [];
	class FakeAudioWorkletProcessor {
		port = {
			onmessage: null as ((event: {data: Float32Array}) => void) | null,
			postMessage: (message: unknown) => posted.push(message as Record<string, unknown>),
		};
	}
	let ProcessorClass: (new (options?: unknown) => FakeProcessor) | null = null;
	const registerProcessor = (_name: string, ctor: new (options?: unknown) => FakeProcessor) => {
		ProcessorClass = ctor;
	};
	const source = studioRingWorkletSource(options);
	// Evaluate the exact source shipped to the worklet.
	new Function('AudioWorkletProcessor', 'registerProcessor', source)(
		FakeAudioWorkletProcessor,
		registerProcessor,
	);
	if (ProcessorClass == null) throw new Error('processor was not registered');
	const processor = new (ProcessorClass as new (options?: unknown) => FakeProcessor)(
		channels == null ? undefined : {processorOptions: {channels, jitterBufferMs, asrc}},
	);
	return {processor, posted};
}

function feed(processor: FakeProcessor, samples: Array<number>): void {
	processor.port.onmessage?.({data: new Float32Array(samples)});
}

function render(processor: FakeProcessor, channels: number, frames: number): Array<Float32Array> {
	const output = Array.from({length: channels}, () => new Float32Array(frames));
	processor.process([], [output]);
	return output;
}

describe('studioRingWorkletSource', () => {
	it('keeps the existing ring capacity and standing targets (no shrink)', () => {
		const {processor} = createProcessor(
			{processorName: 'test-pcm', defaultChannels: 2},
			2,
		);
		expect(processor.capacity).toBe(3840 * 2);
		expect(processor.maxStanding).toBe(1920 * 2);
		expect(processor.targetStanding).toBe(960 * 2);
	});

	it('passes present samples through untouched (stereo, no gain change)', () => {
		const {processor} = createProcessor({processorName: 'test-pcm', defaultChannels: 2}, 2);
		feed(processor, [0.5, -0.25, 0.125, 0.75]);
		const [left, right] = render(processor, 2, 2);
		expect([...left!]).toEqual([0.5, 0.125]);
		expect([...right!]).toEqual([-0.25, 0.75]);
	});

	it('fades to silence over a short ramp on underrun instead of cutting', () => {
		const {processor} = createProcessor({processorName: 'test-pcm', defaultChannels: 2}, 2);
		feed(processor, [1, -1]);
		const frames = 1 + STUDIO_WORKLET_FADE_OUT_FRAMES + 8;
		const [left, right] = render(processor, 2, frames);
		expect(left![0]).toBe(1);
		// First missing frame is only one fade step below the last
		// sample, not abrupt silence.
		expect(left![1]).toBeCloseTo(1 - 1 / STUDIO_WORKLET_FADE_OUT_FRAMES, 6);
		expect(right![1]).toBeCloseTo(-(1 - 1 / STUDIO_WORKLET_FADE_OUT_FRAMES), 6);
		// Monotonic decay reaching exactly zero, then silence.
		for (let i = 2; i < frames; i++) {
			expect(Math.abs(left![i]!)).toBeLessThanOrEqual(Math.abs(left![i - 1]!));
		}
		expect(left![frames - 1]).toBe(0);
	});

	it('crossfades the resume after an underrun and then passes samples exactly', () => {
		const {processor} = createProcessor({processorName: 'test-pcm', defaultChannels: 1}, 1);
		feed(processor, [1]);
		render(processor, 1, 1 + 4); // 1 real + 4 faded frames
		feed(processor, new Array(STUDIO_WORKLET_FADE_IN_FRAMES + 2).fill(-1));
		const [out] = render(processor, 1, STUDIO_WORKLET_FADE_IN_FRAMES + 2);
		// First resumed frame is near the faded value, not a jump to -1.
		expect(out![0]).toBeGreaterThan(0);
		expect(out![STUDIO_WORKLET_FADE_IN_FRAMES - 1]).toBeCloseTo(-1, 6);
		expect(out![STUDIO_WORKLET_FADE_IN_FRAMES]).toBe(-1);
	});

	it('reports standing fill, underrun and drawn proof every 100 ms', () => {
		const {processor, posted} = createProcessor(
			{processorName: 'test-pcm', defaultChannels: 1},
			1,
		);
		feed(processor, new Array(480).fill(0.25)); // 10 ms standing
		render(processor, 1, 4800); // 480 drawn + 4320 underrun frames
		expect(posted).toHaveLength(1);
		expect(posted[0]).toMatchObject({
			type: 'studio-latency-stats',
			standingMs: 0,
			maxStandingMs: 10,
			underrunFrames: 4800 - 480,
			underrunFramesDelta: 4800 - 480,
			reprimes: 0,
			reprimesDelta: 0,
			processFrames: 4800,
			drawnFrames: 480,
			drawnNonSilentFrames: 480,
			// Rendered: every output frame, incl. underrun fade.
			// 480 drawn at 0.25 plus fade tail above -80 dBFS.
			renderedFrames: 4800,
			renderedPeak: 0.25,
			renderedPeakSinceReport: 0.25,
		});
		// 480 drawn + 127 non-zero fade-tail frames.
		expect(posted[0]!.renderedAudibleFrames).toBe(607);
		expect(posted[0]!.renderedNonSilentFrames).toBe(607);
	});

	it('unprimed ring reports drawnFrames 0 (silence is not proof)', () => {
		const {processor, posted} = createProcessor(
			{processorName: 'test-jitter', defaultChannels: 2},
			2,
			60,
		);
		feed(processor, new Array(960 * 2).fill(0.5)); // below prebuffer
		render(processor, 2, 4800);
		expect(posted).toHaveLength(1);
		expect(posted[0]).toMatchObject({
			processFrames: 4800,
			drawnFrames: 0,
			drawnNonSilentFrames: 0,
			// Unprimed silence renders, but is not audible proof.
			renderedFrames: 4800,
			renderedNonSilentFrames: 0,
			renderedAudibleFrames: 0,
			renderedPeak: 0,
		});
	});

	it('rendered peak/audible counters measure the output, not the ring', () => {
		const {processor, posted} = createProcessor(
			{processorName: 'test-rendered', defaultChannels: 1},
			1,
		);
		// Near-zero drawn non-silence: drawn counts it,
		// rendered audible (-80 dBFS) must not.
		for (let i = 0; i < 5; i++) {
			feed(processor, new Array(960).fill(0.00001));
			render(processor, 1, 960);
		}
		expect(posted.at(-1)).toMatchObject({
			drawnNonSilentFrames: 4800,
			renderedFrames: 4800,
			renderedNonSilentFrames: 4800,
			renderedAudibleFrames: 0,
		});
		expect(posted.at(-1)!.renderedPeak as number).toBeCloseTo(0.00001, 8);
		// Audible content: peak and audible frames advance,
		// per-report peak resets between reports.
		for (let i = 0; i < 5; i++) {
			feed(processor, new Array(960).fill(0.5));
			render(processor, 1, 960);
		}
		expect(posted.at(-1)).toMatchObject({
			renderedFrames: 9600,
			renderedAudibleFrames: 4800,
			renderedPeak: 0.5,
			renderedPeakSinceReport: 0.5,
		});
		for (let i = 0; i < 5; i++) {
			feed(processor, new Array(960).fill(0));
			render(processor, 1, 960);
		}
		expect(posted.at(-1)).toMatchObject({
			renderedPeak: 0.5,
			renderedPeakSinceReport: 0,
			renderedAudibleFrames: 4800,
		});
	});

	it('trims standing backlog gradually, whole frames only, never in one hole', () => {
		const {processor} = createProcessor({processorName: 'test-pcm', defaultChannels: 2}, 2);
		// 50 ms of stereo with L = frame index marker / 10000.
		const samples: Array<number> = [];
		for (let frame = 0; frame < 2400; frame++) samples.push(frame / 10000, -frame / 10000);
		feed(processor, samples);
		// Feeding alone no longer drops to the 20 ms target.
		expect(processor.available).toBe(2400 * 2);
		const [left] = render(processor, 2, 128);
		// One block trims at most 12 frames, then plays sequentially:
		// first played frame is marker 12, L/R not swapped.
		expect(left![0]).toBeCloseTo(12 / 10000, 6);
		expect(left![1]).toBeCloseTo(13 / 10000, 6);
		expect(processor.available).toBe((2400 - 12 - 128) * 2);
		// Repeated blocks walk the backlog down toward target.
		for (let i = 0; i < 40; i++) render(processor, 2, 128);
		expect(processor.available).toBeLessThanOrEqual(processor.maxStanding);
	});

	it('monitor variant duplicates the last channel; bridge variant silences it', () => {
		const monitor = createProcessor(
			{processorName: 'test-monitor', defaultChannels: 2, duplicateLastChannel: true},
		);
		feed(monitor.processor, [0.5, -0.5]);
		const monitorOut = render(monitor.processor, 2, 1);
		expect(monitorOut[1]![0]).toBe(-0.5);

		const bridge = createProcessor({processorName: 'test-bridge', defaultChannels: 1}, 1);
		feed(bridge.processor, [0.5]);
		const bridgeOut = render(bridge.processor, 2, 1);
		expect(bridgeOut[0]![0]).toBe(0.5);
		expect(bridgeOut[1]![0]).toBe(0);
	});
});

describe('studioRingWorkletSource jitter buffer (Discord receive)', () => {
	it('waits for the prebuffer fill before draining, then plays sequentially', () => {
		const {processor} = createProcessor({processorName: 'test-jitter', defaultChannels: 2}, 2, 60);
		// 20 ms chunk: below the 60 ms prebuffer, output stays silent
		// instead of draining to zero at the chunk boundary.
		feed(processor, new Array(960 * 2).fill(0.5));
		expect(processor.primed).toBe(false);
		const [silent] = render(processor, 2, 128);
		expect([...silent!].every((v) => v === 0)).toBe(true);
		expect(processor.available).toBe(960 * 2);
		// Two more chunks reach 60 ms: draining starts.
		feed(processor, new Array(960 * 2).fill(0.5));
		feed(processor, new Array(960 * 2).fill(0.25));
		const [left] = render(processor, 2, 960);
		expect(processor.primed).toBe(true);
		expect(left![0]).toBe(0.5);
	});
	it('single underrun does not re-arm the 60 ms prebuffer; sustained outage does', () => {
		const {processor, posted} = createProcessor({processorName: 'test-jitter', defaultChannels: 2}, 2, 60);
		feed(processor, new Array(2880 * 2).fill(0.5)); // 60 ms prebuffer
		render(processor, 2, 2880); // drain exactly
		expect(processor.primed).toBe(true);
		render(processor, 2, 128); // one underrun block (~2.7 ms)
		expect(processor.primed).toBe(true);
		// A single 20 ms chunk resumes immediately, no 60 ms wait.
		feed(processor, new Array(960 * 2).fill(0.25));
		const [left] = render(processor, 2, 128);
		expect(Math.max(...[...left!].map(Math.abs))).toBeGreaterThan(0);
		// Sustained outage (>300 ms continuous underrun) re-primes:
		// standing fill is gone and realtime-rate input alone would
		// never rebuild it, leaving every later jitter to underrun.
		render(processor, 2, 960 - 128);
		render(processor, 2, 14400 + 128);
		expect(processor.primed).toBe(false);
		// The re-prime is counted in the stats report (once, not
		// per underrun frame) so diagnostics can see it.
		render(processor, 2, 4800);
		expect(posted.at(-1)).toMatchObject({reprimes: 1});
		expect(
			posted.reduce((sum, entry) => sum + (entry.reprimesDelta as number), 0),
		).toBe(1);
	});
	it('120 ms Discord prebuffer: catch-up burst re-primes instantly after a stall', () => {
		const {processor} = createProcessor({processorName: 'test-jitter120', defaultChannels: 2}, 2, 120);
		// Below 120 ms standing the ring holds (no drain-to-zero).
		feed(processor, new Array(2880 * 2).fill(0.5)); // 60 ms
		render(processor, 2, 128);
		expect(processor.primed).toBe(false);
		expect(processor.available).toBe(2880 * 2);
		feed(processor, new Array(2880 * 2).fill(0.5)); // 120 ms total
		render(processor, 2, 5760); // drain exactly
		expect(processor.primed).toBe(true);
		// Stall: >300 ms continuous underrun re-arms the prebuffer.
		render(processor, 2, 14400 + 128);
		expect(processor.primed).toBe(false);
		// Main repays its schedule debt as one burst chunk (>= the
		// prebuffer): playback resumes immediately, no extra
		// rebuffer silence on top of the stall.
		feed(processor, new Array(5760 * 2).fill(0.25));
		const [left] = render(processor, 2, 128);
		expect(processor.primed).toBe(true);
		expect(Math.max(...[...left!].map(Math.abs))).toBeGreaterThan(0);
	});
	it('overflow and trim drops are counted in stats, never silent', () => {
		const {processor, posted} = createProcessor(
			{processorName: 'test-overflow', defaultChannels: 1},
			1,
		);
		// Capacity 3840 frames: feeding 5000 drops the oldest
		// 1160 whole frames on write.
		feed(processor, new Array(5000).fill(0.5));
		render(processor, 1, 4800);
		expect(posted.at(-1)).toMatchObject({overflowFrames: 1160, overflowFramesDelta: 1160});
		expect((posted.at(-1)!.trimmedFrames as number)).toBeGreaterThan(0);
	});

	it('non-finite samples are silenced and counted, never poison the fade', () => {
		const {processor, posted} = createProcessor(
			{processorName: 'test-nonfinite', defaultChannels: 1},
			1,
		);
		feed(processor, [Number.NaN, Number.POSITIVE_INFINITY, 0.5]);
		const [out] = render(processor, 1, 3);
		expect([...out!]).toEqual([0, 0, 0.5]);
		render(processor, 1, 4800);
		expect(posted.at(-1)).toMatchObject({nonFiniteSamples: 2, nonFiniteSamplesDelta: 2});
	});

	it('outputs beyond two channels never read past the fade state (no NaN)', () => {
		const {processor} = createProcessor(
			{processorName: 'test-surround', defaultChannels: 2, duplicateLastChannel: true},
			2,
		);
		feed(processor, [0.5, -0.5]);
		const output = render(processor, 4, 8); // 1 drawn + 7 underrun
		for (const channel of output) {
			expect([...channel].every((v) => Number.isFinite(v))).toBe(true);
		}
		expect(output[2]![0]).toBe(-0.5); // duplicate last channel
		expect(output[2]![1]).toBe(0); // underrun fade, not NaN
	});

	it('default (no jitter buffer) still drains immediately', () => {
		const {processor} = createProcessor({processorName: 'test-plain', defaultChannels: 2}, 2);
		feed(processor, [0.5, -0.5]);
		const [left] = render(processor, 2, 1);
		expect(left![0]).toBe(0.5);
	});
});

describe('studioRingWorkletSource clock servo (Master ASRC)', () => {
	/**
	 * Production Master ring (stereo, 40 ms prebuffer) fed
	 * 5 ms engine chunks from a crystal offset by `ppm`,
	 * drained in 128-frame render quanta. 600 s each way:
	 * open loop, 100 ppm walks standing by 2880 frames
	 * (60 ms) — past the whole prebuffer.
	 */
	function runClock(ppm: number, asrc: boolean, seconds = 600): Record<string, unknown> {
		const {processor, posted} = createProcessor(
			{processorName: 'test-asrc', defaultChannels: 2},
			2,
			40,
			asrc,
		);
		const chunk = new Float32Array(240 * 2).fill(0.25);
		const output = [new Float32Array(128), new Float32Array(128)];
		let inputAcc = 0;
		const blocks = (seconds * 48000) / 128;
		for (let block = 0; block < blocks; block++) {
			inputAcc += 128 * (1 + ppm / 1_000_000);
			while (inputAcc >= 240) {
				processor.port.onmessage?.({data: chunk});
				inputAcc -= 240;
			}
			processor.process([], [output]);
		}
		return posted.at(-1)!;
	}

	it.each([100, -100])(
		'%i ppm for 600 s: servo learns the offset, no underrun, no trim/overflow growth',
		(ppm: number) => {
			const stats = runClock(ppm, true);
			expect(stats.underrunFrames).toBe(0);
			expect(stats.trimmedFrames).toBe(0);
			expect(stats.overflowFrames).toBe(0);
			expect(Math.abs((stats.asrcPpm as number) - ppm)).toBeLessThan(20);
			expect(Math.abs((stats.asrcIntegralPpm as number) - ppm)).toBeLessThan(20);
			// Standing back near the 40 ms prebuffer target,
			// not walked to empty or to the trim threshold.
			expect(stats.standingMs as number).toBeGreaterThan(28);
			expect(stats.standingMs as number).toBeLessThan(55);
		},
		60_000,
	);

	it(
		'control: open loop at -100 ppm underruns (the servo test can fail)',
		() => {
			const stats = runClock(-100, false);
			expect(stats.underrunFrames as number).toBeGreaterThan(0);
		},
		60_000,
	);

	it('stall recovery does not wind the integral past the learned clock', () => {
		const {processor} = createProcessor(
			{processorName: 'test-asrc-stall', defaultChannels: 2},
			2,
			40,
			true,
		);
		const servo = processor as unknown as {asrcIntegralPpm: number; asrcPpm: number};
		const chunk = new Float32Array(240 * 2).fill(0.25);
		for (let i = 0; i < 8; i++) processor.port.onmessage?.({data: chunk});
		// Learned +100 ppm crystal, then a stall drains the ring.
		servo.asrcIntegralPpm = 100;
		render(processor, 2, 128);
		for (let i = 0; i < 14; i++) render(processor, 2, 128);
		expect(processor.available).toBeLessThan(240 * 2);
		// Input resumes at realtime rate for 30 s: standing is
		// far below target the whole rebuild, so the integral
		// must hold (proportional term alone walks it back).
		// Before the freeze band this wound to -500 ppm.
		let inputAcc = 0;
		for (let block = 0; block < 30 * 375; block++) {
			inputAcc += 128;
			while (inputAcc >= 240) {
				processor.port.onmessage?.({data: chunk});
				inputAcc -= 240;
			}
			render(processor, 2, 128);
		}
		expect(Math.abs(servo.asrcIntegralPpm - 100)).toBeLessThan(10);
	});

	it('gate-epoch flush drops the tail and stale-epoch frames, counted', () => {
		const {processor, posted} = createProcessor(
			{processorName: 'test-flush', defaultChannels: 2},
			2,
			40,
			true,
		);
		const loud = new Float32Array(240 * 2).fill(0.9);
		for (let i = 0; i < 20; i++) {
			processor.port.onmessage?.({
				data: {type: 'studio-pcm-frame', samples: loud, gateEpoch: 1} as never,
			});
		}
		expect(processor.available).toBeGreaterThan(0);
		processor.port.onmessage?.({data: {type: 'studio-flush', gateEpoch: 2} as never});
		expect(processor.available).toBe(0);
		expect(processor.primed).toBe(false);
		// Late pre-mute frame: dropped, never rebuilds the tail.
		processor.port.onmessage?.({
			data: {type: 'studio-pcm-frame', samples: loud, gateEpoch: 1} as never,
		});
		expect(processor.available).toBe(0);
		render(processor, 2, 4800);
		expect(posted.at(-1)).toMatchObject({flushes: 1, staleEpochFrames: 240, gateEpoch: 2});
		expect(posted.at(-1)!.flushedFrames as number).toBeGreaterThan(0);
	});

	it('partial-frame tail samples are discarded counted, channels never swap', () => {
		const {processor, posted} = createProcessor(
			{processorName: 'test-partial', defaultChannels: 2}, 2, 0, false,
		);
		// 3 whole stereo frames + 1 orphan sample per chunk.
		const chunk = new Float32Array([0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.9]);
		processor.port.onmessage?.({data: chunk});
		processor.port.onmessage?.({data: chunk});
		expect(processor.available).toBe(12);
		render(processor, 2, 4800);
		expect(posted.at(-1)).toMatchObject({partialFrameSamples: 2});
	});
});
