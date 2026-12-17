// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {STUDIO_WORKLET_PUBLISH_REPRIME_UNDERRUN_FRAMES, studioRingWorkletSource} from './StudioWorkletSource';
interface Fake {port: {onmessage: ((e: {data: Float32Array}) => void) | null; postMessage: (m: unknown) => void};
	process(i: Array<Array<Float32Array>>, o: Array<Array<Float32Array>>): boolean; primed: boolean}
function create(reprimeUnderrunFrames?: number, reprimePremiseUnverified = false): {p: Fake; posted: Array<Record<string, unknown>>} {
	const posted: Array<Record<string, unknown>> = [];
	class Base {port = {onmessage: null as Fake['port']['onmessage'], postMessage: (m: unknown) => posted.push(m as Record<string, unknown>)};}
	let Ctor: (new (o?: unknown) => Fake) | null = null;
	new Function('AudioWorkletProcessor', 'registerProcessor',
		studioRingWorkletSource({processorName: 't', defaultChannels: 1}))(
		Base, (_n: string, c: new (o?: unknown) => Fake) => {Ctor = c;});
	const p = new (Ctor as unknown as new (o?: unknown) => Fake)(
		{processorOptions: {channels: 1, jitterBufferMs: 60, reprimeUnderrunFrames, reprimePremiseUnverified}});
	return {p, posted};
}
const feed = (p: Fake, n: number) => p.port.onmessage?.({data: new Float32Array(n).fill(0.5)});
const render = (p: Fake, n: number) => {const o = [new Float32Array(n)]; p.process([], [o]); return o[0]!;};
describe('.88 publish ring: drained standing re-primes instead of crackling at zero', () => {
	it('10 ms continuous underrun re-arms the 60 ms prebuffer; counters named', () => {
		const {p, posted} = create(STUDIO_WORKLET_PUBLISH_REPRIME_UNDERRUN_FRAMES, true);
		feed(p, 2880); render(p, 2880 + 600);
		expect(p.primed).toBe(false);
		feed(p, 1000); expect([...render(p, 128)]).toEqual(new Array(128).fill(0)); // rebuilding, not dribbling
		feed(p, 2880); render(p, 2000);
		expect(p.primed).toBe(true);
		expect(posted.at(-1)).toMatchObject({reprimes: 1, underrunEpisodes: 1});
		expect(posted.at(-1)!.maxContinuousUnderrunFrames as number).toBeGreaterThan(480);
		// Burst-gap premise labelled unverified; counters separate
		// burst recovery (large chunks, long inter-chunk gap,
		// short unprimed rebuild) from sustained underrun.
		expect(posted.at(-1)).toMatchObject({
			reprimePremise: 'burst-gap-unverified',
			reprimeThresholdFrames: STUDIO_WORKLET_PUBLISH_REPRIME_UNDERRUN_FRAMES,
			prebufferFrameCount: 2880,
			underrunEpisodesCompleted: 1,
			lastCompletedUnderrunFrames: 728,
			underrunEpisodesOver480Frames: 1,
			underrunEpisodesOver2880Frames: 0,
			inputChunks: 3,
			maxInputChunkFrames: 2880,
			inputChunksOver960Frames: 3,
			maxFramesBetweenInputChunks: 3480,
			inputGapsOver480Frames: 1,
			unprimedFramesAfterReprime: 128,
			lastUnprimedFramesAfterReprime: 128,
			maxUnprimedFramesAfterReprime: 128,
		});
	});
	it('default paths (receive/monitor) keep the 300 ms threshold', () => {
		const {p} = create();
		feed(p, 2880); render(p, 2880 + 600);
		expect(p.primed).toBe(true);
	});
	it('sustained trickle recovery is distinguishable: long episode, small chunks, unprimed cost', () => {
		const {p, posted} = create(STUDIO_WORKLET_PUBLISH_REPRIME_UNDERRUN_FRAMES, true);
		for (let i = 0; i < 12; i++) feed(p, 240); // prime by trickle
		render(p, 2880 + 4000); // sustained outage, reprime fires
		expect(p.primed).toBe(false);
		for (let i = 0; i < 12; i++) feed(p, 240);
		render(p, 2880); // exactly the rebuilt prebuffer
		for (let i = 0; i < 12; i++) feed(p, 240);
		render(p, 2880); // crosses the next 100 ms report boundary
		expect(p.primed).toBe(true);
		expect(posted.at(-1)).toMatchObject({
			reprimePremise: 'burst-gap-unverified',
			underrunEpisodesOver2880Frames: 1,
			maxInputChunkFrames: 240,
			inputChunksOver960Frames: 0,
		});
		expect(posted.at(-1)!.lastCompletedUnderrunFrames as number).toBeGreaterThan(2880);
	});
	it('a dip under the threshold does not re-prime', () => {
		const {p} = create(STUDIO_WORKLET_PUBLISH_REPRIME_UNDERRUN_FRAMES);
		feed(p, 2880); render(p, 2880 + 400);
		expect(p.primed).toBe(true);
	});
});
