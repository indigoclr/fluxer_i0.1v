// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it, vi} from 'vitest';
import {startStudioPcmBridge} from './StudioPcmBridge';

/** waitFor whose timeout failure names the internal publish
 * state (06 condition): a bare assertion timeout cannot tell
 * rate-invalid refusal from a dead bridge, so the failure
 * message carries the full publishCounters snapshot. */
async function waitForPublish(
	handle: {publishCounters(): unknown},
	assertion: () => void,
	options?: Parameters<typeof vi.waitFor>[1],
): Promise<void> {
	try {
		await vi.waitFor(assertion, options);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(`${detail}\npublishCounters=${JSON.stringify(handle.publishCounters())}`, {cause: error});
	}
}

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
type Mode = 'reject' | 'create' | 'hang' | 'ok';
async function runScenario(initial: Mode) {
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
	// Catch-up feeder: Windows timer resolution (~15.6 ms)
	// makes a 5 ms interval deliver ~1/3 rate, which the
	// publish gate rightly refuses as rate-invalid. Send
	// every frame due by wall clock so aggregate rate is
	// realtime on any timer granularity.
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
		const handle = await startStudioPcmBridge(participant as never, {masterRouted: false,
			audioShare: {enabled: true, intentEnabled: true, destination: 'both' as const, trackName: 'Share', outputName: 'Speakers', outputId: '{a}'}});
		try {
			timer = setInterval(feed, 5);
			await waitForPublish(handle, () => expect(handle.shareDirectPublished()).toBe(true), {timeout: 5000, interval: 20});
			// Hang mode: activation must not wait out the 2.5 s
			// placeholder-publish timeout. Proof by poll count,
			// not wall-clock elapsed: poll the settled flag
			// every 50 ms; a correct activation settles within
			// a few polls, while waiting out the timeout would
			// need ~50 polls. Load stretches sleeps and the
			// timeout timer together, so it can only lower the
			// poll count at settle, never raise it past the
			// bound (a sleep cannot return early).
			let activationSettled = false;
			const activation = handle.setShareDirectActive(true).then(
				() => {
					activationSettled = true;
				},
				(error: unknown) => {
					activationSettled = true;
					throw error;
				},
			);
			let settledAtPoll: number | null = null;
			for (let i = 0; i < 100; i++) {
				if (activationSettled) {
					settledAtPoll = i;
					break;
				}
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			expect(settledAtPoll).not.toBeNull();
			expect(settledAtPoll).toBeLessThanOrEqual(12);
			await activation;
			expect(handle.publishCounters().shareFeed?.phase).toBe('active');
			feed(); expect(loudPosts()).toBeGreaterThan(0);
			await waitForPublish(handle, () => expect(handle.publishCounters().placeholderFailuresAudioKept ?? 0).toBeGreaterThan(0), {timeout: 5000});
			expect(handle.publishCounters().lastPlaceholderFailureReason).toBeTruthy();
			expect(handle.publishCounters().shareFeed?.phase).toBe('active');
			const before = loudPosts(); feed(); expect(loudPosts()).toBeGreaterThan(before);
			// Card retries alone once the fault clears.
			mode = 'ok';
			await waitForPublish(handle, () => expect(handle.shareDirectVideoPublished()).toBe(true), {timeout: 6000, interval: 50});
			expect(handle.publishCounters().shareFeed?.phase).toBe('active');
		} finally { if (timer) clearInterval(timer); await handle.stop().catch(() => undefined); }
	} finally {
		for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete g[k]; else g[k] = v; }
	}
}
describe('placeholder failure never stops proven audio', () => {
	it('publish reject + backoff', async () => runScenario('reject'), 20_000);
	it('canvas create throw', async () => runScenario('create'), 20_000);
	it('publish hang/timeout', async () => runScenario('hang'), 20_000);
});
