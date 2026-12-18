// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {
	installStudioBridgeFakeTime,
	pumpStudioBridgePromise,
	restoreStudioBridgeRealTime,
	waitForPublish,
} from '../../../../test/studio-bridge-fake-time';
import {startStudioPcmBridge} from './StudioPcmBridge';

/** 04 ruling injection: every placeholder failure kind keeps
 * proven bus-2 audio flowing; the card retries alone. */
class FakeTrack extends EventTarget {
	enabled = true; muted = false; readyState = 'live'; contentHint = ''; readonly label = 'fake';
	constructor(readonly kind: string, readonly id: string) { super(); }
	getConstraints(): MediaTrackConstraints { return {}; }
	getSettings(): MediaTrackSettings { return {channelCount: 2, sampleRate: 48000}; }
	requestFrame(): void {}
	stop(): void { this.readyState = 'ended'; }
	clone(): FakeTrack { return new FakeTrack(this.kind, `${this.id}-c`); }
}
type Mode = 'reject' | 'create' | 'hang' | 'ok' | 'request-frame';
async function runScenario(initial: Mode) {
	let requestFrameThrowsLeft = initial === 'request-frame' ? 1 : 0;
	// Deterministic decision clock: the 5 ms feeder must not
	// starve under host CPU load and trip the (correct)
	// jitter gate. See test/studio-bridge-fake-time.ts.
	installStudioBridgeFakeTime();
	let mode: Mode = initial;
	const posts: Array<unknown> = []; const startedAt = Date.now(); let seq = 0;
	class Ctx {
		state = 'running'; sampleRate = 48000; destination = {};
		audioWorklet = {addModule: async () => undefined};
		get currentTime(): number { return (Date.now() - startedAt) / 1000; }
		addEventListener(): void {} removeEventListener(): void {}
		async resume(): Promise<void> {} async close(): Promise<void> { this.state = 'closed'; }
		createMediaStreamDestination(): unknown {
			const t = new FakeTrack('audio', `a-${++seq}`); return {stream: {getAudioTracks: () => [t]}};
		}
	}
	class Node { port = {onmessage: null, postMessage: (m: unknown) => posts.push(m)}; connect(): void {} disconnect(): void {} }
	class MS { constructor(private readonly t: Array<FakeTrack> = []) {} getTracks() { return [...this.t]; } getAudioTracks() { return this.t.filter((x) => x.kind === 'audio'); } getVideoTracks() { return this.t.filter((x) => x.kind === 'video'); } }
	type Frame = {bus: number; channels: number; sampleRate: number; samples: Float32Array};
	let cb: ((f: Frame) => boolean) | null = null;
	const g = globalThis as Record<string, unknown>;
	const prev = {window: g.window, document: g.document, AudioContext: g.AudioContext, AudioWorkletNode: g.AudioWorkletNode, MediaStream: g.MediaStream};
	g.MediaStream = MS; g.AudioContext = Ctx; g.AudioWorkletNode = Node;
	g.window = {addEventListener: () => undefined, removeEventListener: () => undefined,
		fluxerStudioPcm: {subscribe: (n: (f: Frame) => boolean) => { cb = n; return () => undefined; }}};
	g.document = {createElement: () => {
		if (mode === 'create') throw new Error('canvas unavailable injected');
		const v = new FakeTrack('video', `v-${++seq}`);
		v.requestFrame = () => {
			if (requestFrameThrowsLeft > 0) {
				requestFrameThrowsLeft -= 1;
				throw new Error('requestFrame on ended track injected');
			}
		};
		return {width: 0, height: 0, getContext: () => ({fillStyle: '', fillRect: () => undefined}),
			captureStream: () => ({getVideoTracks: () => [v]})};
	}};
	const pubs = new Map<string, Record<string, unknown>>(); let sid = 0;
	const participant = {trackPublications: pubs,
		publishTrack: async (track: never, options: {source?: unknown}) => {
			const local = track as unknown as {kind?: string; isMuted?: boolean; mute?: () => Promise<void>; unmute?: () => Promise<void>};
			const video = local.kind === 'video';
			if (video && mode === 'reject') throw new Error('placeholder publish rejected injected');
			if (video && mode === 'hang') await new Promise(() => undefined);
			const id = `TR_${++sid}`;
			const pub: Record<string, unknown> = {trackSid: id, source: options.source,
				track: video ? {mediaStreamTrack: track} : track,
				mute: async () => local.mute?.(), unmute: async () => local.unmute?.()};
			Object.defineProperty(pub, 'isMuted', {get: () => (video ? false : local.isMuted === true)});
			pubs.set(id, pub); return pub;
		},
		unpublishTrack: async (t: unknown) => { for (const [k, p] of pubs) if (p.track === t) pubs.delete(k); }};
	const loud = new Float32Array(480).fill(0.5);
	// Catch-up feeder: send every frame due by the (fake)
	// clock so aggregate rate is exact realtime; under the
	// fake decision clock the interval fires exactly every
	// 5 ms and catch-up only absorbs manual feed() calls.
	let feedStartMs = 0;
	let fedFrames = 0;
	const feed = () => {
		if (feedStartMs === 0) feedStartMs = Date.now();
		// At least one per call; extras self-correct via due.
		const due = Math.max(Math.floor((Date.now() - feedStartMs) / 5) + 1, fedFrames + 1);
		while (fedFrames < due) {
			fedFrames += 1;
			cb?.({bus: 2, channels: 2, sampleRate: 48000, samples: loud});
		}
	};
	const loudPosts = () => posts.filter((p) => p instanceof Float32Array && p.some((v) => v !== 0)).length;
	let timer: ReturnType<typeof setInterval> | null = null;
	try {
		const handle = (await pumpStudioBridgePromise(startStudioPcmBridge(participant as never, {masterRouted: false,
			audioShare: {enabled: true, intentEnabled: true, destination: 'both' as const, trackName: 'Share', outputName: 'Speakers', outputId: '{a}'}}))).value;
		try {
			timer = setInterval(feed, 5);
			await waitForPublish(handle, () => expect(handle.shareDirectPublished()).toBe(true), {timeout: 5000, interval: 20});
			// Hang mode: activation must not wait out the 2.5 s
			// placeholder-publish timeout. Proof by fake
			// decision-clock elapsed: a correct activation
			// settles within 600 ms of fake time (the old
			// real-time bound was 12 polls x 50 ms), while
			// waiting out the timeout would need 2.5 s.
			const {elapsedMs: activationElapsedMs} = await pumpStudioBridgePromise(
				handle.setShareDirectActive(true),
			);
			expect(activationElapsedMs).toBeLessThanOrEqual(600);
			expect(handle.publishCounters().shareFeed?.phase).toBe('active');
			feed(); expect(loudPosts()).toBeGreaterThan(0);
			await waitForPublish(handle, () => expect(handle.publishCounters().placeholderFailuresAudioKept ?? 0).toBeGreaterThan(0), {timeout: 5000});
			expect(handle.publishCounters().lastPlaceholderFailureReason).toBeTruthy();
			if (initial === 'request-frame') {
				// Exactly-once publish terminal: the publish
				// landed (counted) before requestFrame threw,
				// so the same attempt is not also a publish
				// failure.
				expect(handle.publishCounters().shareVideoPublishes).toBeGreaterThanOrEqual(1);
				expect(handle.publishCounters().shareVideoPublishFailures ?? 0).toBe(0);
			}
			expect(handle.publishCounters().shareFeed?.phase).toBe('active');
			const before = loudPosts(); feed(); expect(loudPosts()).toBeGreaterThan(before);
			// Card retries alone once the fault clears.
			mode = 'ok';
			await waitForPublish(handle, () => expect(handle.shareDirectVideoPublished()).toBe(true), {timeout: 6000, interval: 50});
			expect(handle.publishCounters().shareFeed?.phase).toBe('active');
		} finally { if (timer) clearInterval(timer); await pumpStudioBridgePromise(handle.stop()).catch(() => undefined); }
	} finally {
		restoreStudioBridgeRealTime();
		for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete g[k]; else g[k] = v; }
	}
}
describe('placeholder failure never stops proven audio', () => {
	it('publish reject + backoff', async () => runScenario('reject'), 20_000);
	it('canvas create throw', async () => runScenario('create'), 20_000);
	it('publish hang/timeout', async () => runScenario('hang'), 20_000);
	it('throw after publish landed counts publish once, not failure too', async () => runScenario('request-frame'), 20_000);
});
