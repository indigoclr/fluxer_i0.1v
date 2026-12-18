// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {
	installStudioBridgeFakeTime,
	pumpStudioBridgePromise,
	restoreStudioBridgeRealTime,
	waitForPublish,
} from '../../../../test/studio-bridge-fake-time';
import {startStudioPcmBridge} from './StudioPcmBridge';

/** A-3 integration: the real bridge (fake participant +
 * fake AudioContext) must regenerate a lost Master context,
 * republish muted, restore activation intent and re-prove,
 * without touching the share bus context. Pure verdict /
 * exception-accounting units live in StudioPcmBridge.test.ts
 * and StudioMasterSendIntegrity.test.ts; this file proves
 * the wiring those units cannot. */
class FakeTrack extends EventTarget {
	enabled = true;
	muted = false;
	readyState = 'live';
	contentHint = '';
	readonly label = 'fake';
	constructor(
		readonly kind: string,
		readonly id: string,
	) {
		super();
	}
	getConstraints(): MediaTrackConstraints {
		return {};
	}
	getSettings(): MediaTrackSettings {
		return {channelCount: 2, sampleRate: 48000};
	}
	requestFrame(): void {}
	stop(): void {
		this.readyState = 'ended';
	}
	clone(): FakeTrack {
		return new FakeTrack(this.kind, `${this.id}-c`);
	}
}

interface Harness {
	readonly handle: Awaited<ReturnType<typeof startStudioPcmBridge>>;
	readonly contexts: Array<FakeContext>;
	readonly publishes: Array<{isMutedAtPublish: boolean; mst: FakeTrack | undefined}>;
	readonly loudPosts: () => number;
	readonly failNextContextConstruction: () => void;
	readonly stop: () => Promise<void>;
}

class FakeContext {
	static instances: Array<FakeContext> = [];
	static failNextConstruction = false;
	state = 'running';
	sampleRate = 48000;
	destination = {};
	audioWorklet = {addModule: async () => undefined};
	closedByBridge = false;
	private readonly startedAt = Date.now();
	private readonly listeners = new Map<string, Set<() => void>>();
	constructor() {
		if (FakeContext.failNextConstruction) {
			FakeContext.failNextConstruction = false;
			throw new Error('new AudioContext failed (injected)');
		}
		FakeContext.instances.push(this);
	}
	get currentTime(): number {
		return this.state === 'closed' ? 0 : (Date.now() - this.startedAt) / 1000;
	}
	addEventListener(type: string, listener: () => void): void {
		const set = this.listeners.get(type) ?? new Set();
		set.add(listener);
		this.listeners.set(type, set);
	}
	removeEventListener(type: string, listener: () => void): void {
		this.listeners.get(type)?.delete(listener);
	}
	/** Simulate OS/device loss: state flips, statechange fires. */
	lose(): void {
		this.state = 'closed';
		for (const listener of this.listeners.get('statechange') ?? []) listener();
	}
	async resume(): Promise<void> {}
	async close(): Promise<void> {
		this.closedByBridge = true;
		this.state = 'closed';
	}
	createMediaStreamDestination(): unknown {
		const track = new FakeTrack('audio', `a-${FakeContext.instances.length}-${Math.random()}`);
		return {stream: {getAudioTracks: () => [track]}};
	}
}

async function startHarness(): Promise<Harness> {
	// Deterministic decision clock: the 5 ms feeder must not
	// starve under host CPU load and trip the (correct)
	// jitter gate. See test/studio-bridge-fake-time.ts.
	installStudioBridgeFakeTime();
	FakeContext.instances = [];
	FakeContext.failNextConstruction = false;
	const posts: Array<unknown> = [];
	class Node {
		port = {onmessage: null, postMessage: (m: unknown) => posts.push(m)};
		connect(): void {}
		disconnect(): void {}
	}
	class MS {
		constructor(private readonly t: Array<FakeTrack> = []) {}
		getTracks() {
			return [...this.t];
		}
		getAudioTracks() {
			return this.t.filter((x) => x.kind === 'audio');
		}
		getVideoTracks() {
			return this.t.filter((x) => x.kind === 'video');
		}
	}
	type Frame = {
		bus: number;
		channels: number;
		sampleRate: number;
		samples: Float32Array;
		seq: number;
		engineGeneration: number;
		gateEpoch: number;
		gateOpen: boolean;
	};
	let cb: ((f: Frame) => boolean) | null = null;
	const g = globalThis as Record<string, unknown>;
	const prev = {
		window: g.window,
		document: g.document,
		AudioContext: g.AudioContext,
		AudioWorkletNode: g.AudioWorkletNode,
		MediaStream: g.MediaStream,
	};
	g.MediaStream = MS;
	g.AudioContext = FakeContext;
	g.AudioWorkletNode = Node;
	g.window = {
		addEventListener: () => undefined,
		removeEventListener: () => undefined,
		fluxerStudioPcm: {
			subscribe: (n: (f: Frame) => boolean) => {
				cb = n;
				return () => undefined;
			},
		},
	};
	const pubs = new Map<string, Record<string, unknown>>();
	const publishes: Harness['publishes'] = [];
	let sid = 0;
	const participant = {
		trackPublications: pubs,
		publishTrack: async (track: never, options: {source?: unknown}) => {
			const local = track as unknown as {
				kind?: string;
				isMuted?: boolean;
				mediaStreamTrack?: FakeTrack;
				mute?: () => Promise<void>;
				unmute?: () => Promise<void>;
			};
			publishes.push({isMutedAtPublish: local.isMuted === true, mst: local.mediaStreamTrack});
			const id = `TR_${++sid}`;
			const pub: Record<string, unknown> = {
				trackSid: id,
				source: options.source,
				track,
				mute: async () => local.mute?.(),
				unmute: async () => local.unmute?.(),
			};
			Object.defineProperty(pub, 'isMuted', {get: () => local.isMuted === true});
			pubs.set(id, pub);
			return pub;
		},
		unpublishTrack: async (t: unknown) => {
			for (const [k, p] of pubs) if (p.track === t) pubs.delete(k);
		},
	};
	const loud = new Float32Array(480).fill(0.5);
	let seq = 0;
	// Catch-up feeder: send every frame due by the
	// (fake) clock, so manual feed() calls and interval
	// firings together hold exact realtime rate. Under
	// the fake decision clock the interval fires exactly
	// every 5 ms; catch-up only absorbs manual calls.
	let feedStartMs = 0;
	let fedFrames = 0;
	const feed = () => {
		if (feedStartMs === 0) feedStartMs = Date.now();
		// At least one per call; extras self-correct via due.
		const due = Math.max(Math.floor((Date.now() - feedStartMs) / 5) + 1, fedFrames + 1);
		while (fedFrames < due) {
			fedFrames += 1;
			cb?.({
				bus: 1,
				channels: 2,
				sampleRate: 48000,
				samples: loud,
				seq: ++seq,
				engineGeneration: 1,
				gateEpoch: 1,
				gateOpen: true,
			});
		}
	};
	// Master worklet posts are {type:'studio-pcm-frame',samples};
	// muted/gate-closed posts carry same-duration silence.
	const loudCount = (): number =>
		posts.filter((p) => {
			const samples =
				p instanceof Float32Array
					? p
					: (p as {samples?: unknown})?.samples instanceof Float32Array
						? ((p as {samples: Float32Array}).samples as Float32Array)
						: null;
			return samples != null && samples.some((v) => v !== 0);
		}).length;
	let handle: Harness['handle'] | null = null;
	let timer: ReturnType<typeof setInterval> | null = null;
	const cleanup = async (): Promise<void> => {
		if (timer != null) clearInterval(timer);
		timer = null;
		if (handle != null) await pumpStudioBridgePromise(handle.stop()).catch(() => undefined);
		restoreStudioBridgeRealTime();
		for (const [k, v] of Object.entries(prev)) {
			if (v === undefined) delete g[k];
			else g[k] = v;
		}
	};
	try {
		handle = (await pumpStudioBridgePromise(startStudioPcmBridge(participant as never, {}))).value;
		timer = setInterval(feed, 5);
		feed();
		await waitForPublish(handle, () => expect(handle?.masterPublished()).toBe(true), {timeout: 5000, interval: 20});
		await pumpStudioBridgePromise(handle.setSendActive(true));
		await waitForPublish(handle, () => expect(handle?.publishCounters().masterFeed?.phase).toBe('active'), {
			timeout: 5000,
			interval: 20,
		});
		feed();
		expect(loudCount()).toBeGreaterThan(0);
	} catch (error) {
		await cleanup();
		throw error;
	}
	if (handle == null) throw new Error('harness bridge did not start');
	return {
		handle,
		contexts: FakeContext.instances,
		publishes,
		loudPosts: loudCount,
		failNextContextConstruction: () => {
			FakeContext.failNextConstruction = true;
		},
		stop: cleanup,
	};
}

describe('A-3 Master context regeneration (integration)', () => {
	it('closed Master context regenerates, republishes muted, restores intent, share untouched', async () => {
		const h = await startHarness();
		try {
			// Bridge creates Master first, share second.
			expect(h.contexts).toHaveLength(2);
			const [masterCtx, shareCtx] = h.contexts;
			const publishesBefore = h.publishes.length;
			masterCtx.lose();
			await waitForPublish(h.handle, () => expect(h.handle.publishCounters().masterContextRegenerations).toBe(1), {
				timeout: 5000,
				interval: 20,
			});
			expect(h.handle.publishCounters().masterContextLastRegenReason).toBe('regenerate-closed');
			expect(h.handle.publishCounters().masterContextRegenFailures).toBe(0);
			// Exactly one fresh context; the share context was
			// neither closed nor regenerated.
			expect(h.contexts).toHaveLength(3);
			expect(shareCtx.state).toBe('running');
			expect(shareCtx.closedByBridge).toBe(false);
			expect(h.handle.publishCounters().shareContextRegenerations).toBe(0);
			expect(h.handle.contextState()).toBe('running');
			// Republish on the fresh context is pre-muted, and
			// activation intent is restored: the timer recheck
			// re-proves and loud PCM flows again.
			await waitForPublish(h.handle, () => expect(h.publishes.length).toBeGreaterThan(publishesBefore), {
				timeout: 5000,
				interval: 20,
			});
			expect(h.publishes.at(-1)?.isMutedAtPublish).toBe(true);
			await waitForPublish(h.handle, () => expect(h.handle.masterPublished()).toBe(true), {timeout: 5000, interval: 20});
			await waitForPublish(h.handle, () => expect(h.handle.publishCounters().masterFeed?.phase).toBe('active'), {
				timeout: 5000,
				interval: 20,
			});
			const loudBefore = h.loudPosts();
			await waitForPublish(h.handle, () => expect(h.loudPosts()).toBeGreaterThan(loudBefore), {
				timeout: 5000,
				interval: 20,
			});
		} finally {
			await h.stop();
		}
	}, 20_000);

	it('regeneration exception counts, names no-send, disables track, then recovers after spacing', async () => {
		const h = await startHarness();
		try {
			const masterCtx = h.contexts[0];
			const liveMst = h.publishes.at(-1)?.mst;
			h.failNextContextConstruction();
			masterCtx.lose();
			await waitForPublish(h.handle, () => expect(h.handle.publishCounters().masterContextRegenFailures).toBe(1), {
				timeout: 5000,
				interval: 20,
			});
			expect(h.handle.publishCounters().masterContextRegenerations).toBe(0);
			expect(h.handle.publishCounters().lastPublishFailureReason).toBe('Master-context-regeneration-failed');
			// Fail-closed: the old track is disabled, never a
			// raw/unmuted fallback.
			expect(liveMst?.enabled).toBe(false);
			// The health watch retries after the minimum
			// regeneration spacing (5 s) and now succeeds:
			// the failed attempt counted toward the cap but
			// did not wedge recovery.
			await waitForPublish(h.handle, () => expect(h.handle.publishCounters().masterContextRegenerations).toBe(1), {
				timeout: 10_000,
				interval: 50,
			});
			await waitForPublish(h.handle, () => expect(h.handle.masterPublished()).toBe(true), {timeout: 5000, interval: 20});
			// Activation intent survives the failed attempt:
			// unpublish cleared activeDesired, so without the
			// pending-intent hold the retry would recapture
			// wantedActive=false and stay muted forever.
			await waitForPublish(h.handle, () => expect(h.handle.publishCounters().masterFeed?.phase).toBe('active'), {
				timeout: 5000,
				interval: 20,
			});
		} finally {
			await h.stop();
		}
	}, 30_000);
});
