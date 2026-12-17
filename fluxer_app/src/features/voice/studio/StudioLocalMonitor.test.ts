// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it, vi} from 'vitest';
import {
	appendPendingFrame,
	discordReceiveReportDue,
	discordReceiveSinkFrameCount,
	isLocalPlaybackDeafened,
	noteDiscordReceiveSinkChunk,
	isMicTestMonitorActive,
	localPlaybackGain,
	setMicTestMonitorActive,
	setStudioMonitorWanted,
	ensureStudioLocalMonitor,
	accumulateDiscordReceiveWorkletStats,
	discordReceiveWorkletOverflowFrameCount,
	discordReceiveWorkletTrimmedFrameCount,
	discordReceiveWorkletNonFiniteSampleCount,
	discordReceiveWorkletUnderrunFrameCount,
	discordReceiveWorkletReprimeCount,
} from './StudioLocalMonitor';

const NONE = {
	fluxerSelfDeaf: false,
	fluxerServerDeaf: false,
	discordSelfDeaf: false,
	discordServerDeaf: false,
};

describe('local playback deafen (Discord receive / Monitor / mic test)', () => {
	it('every deafen source silences local playback', () => {
		expect(isLocalPlaybackDeafened(NONE)).toBe(false);
		expect(isLocalPlaybackDeafened({...NONE, fluxerSelfDeaf: true})).toBe(true);
		expect(isLocalPlaybackDeafened({...NONE, fluxerServerDeaf: true})).toBe(true);
		expect(isLocalPlaybackDeafened({...NONE, discordSelfDeaf: true})).toBe(true);
		// The reported leak: Discord server-deafen left Discord
		// receive and Monitor audible.
		expect(isLocalPlaybackDeafened({...NONE, discordServerDeaf: true})).toBe(true);
	});

	it('deafened gain is exactly zero at any output volume', () => {
		expect(localPlaybackGain(100, true)).toBe(0);
		expect(localPlaybackGain(200, true)).toBe(0);
		expect(localPlaybackGain(100, false)).toBeGreaterThan(0);
	});

	it('mic-test monitor flag toggles Monitor suppression', () => {
		expect(isMicTestMonitorActive()).toBe(false);
		setMicTestMonitorActive(true);
		expect(isMicTestMonitorActive()).toBe(true);
		setMicTestMonitorActive(false);
		expect(isMicTestMonitorActive()).toBe(false);
	});

	it('mic-test suppression is reference-counted across overlapping monitors', () => {
		setMicTestMonitorActive(true);
		setMicTestMonitorActive(true);
		// One monitor stopping must not re-enable Monitor playback
		// while the other still plays Master OUT (double playback).
		setMicTestMonitorActive(false);
		expect(isMicTestMonitorActive()).toBe(true);
		setMicTestMonitorActive(false);
		expect(isMicTestMonitorActive()).toBe(false);
		// Extra release never goes negative / stuck.
		setMicTestMonitorActive(false);
		expect(isMicTestMonitorActive()).toBe(false);
	});
});

describe('Discord receive sink proof reporting', () => {
	it('reports are throttled except forced/error/state-change', () => {
		expect(discordReceiveReportDue(1000, 1200, false)).toBe(false);
		expect(discordReceiveReportDue(1000, 1500, false)).toBe(true);
		expect(discordReceiveReportDue(1000, 1001, true)).toBe(true);
	});
	it('sink chunks count 20 ms frames (catch-up chunk counts each frame)', () => {
		const before = discordReceiveSinkFrameCount();
		noteDiscordReceiveSinkChunk(new Float32Array(960 * 2).fill(0.5), 'running');
		noteDiscordReceiveSinkChunk(new Float32Array(960 * 2 * 9).fill(0.5), 'running');
		expect(discordReceiveSinkFrameCount()).toBe(before + 10);
	});
	it('all-zero keepalive chunks keep the ring primed but never prove playback', () => {
		const before = discordReceiveSinkFrameCount();
		noteDiscordReceiveSinkChunk(new Float32Array(960 * 2), 'running');
		noteDiscordReceiveSinkChunk(new Float32Array(960 * 2 * 9), 'running');
		expect(discordReceiveSinkFrameCount()).toBe(before);
	});
	it('pending queue keeps newest chunks and counts dropped frames', () => {
		const chunk = (frames: number) => new Float32Array(960 * 2 * frames).fill(0.5);
		let pending: Array<Float32Array> = [];
		let dropped = 0;
		for (let i = 0; i < 12; i++) {
			const appended = appendPendingFrame(pending, chunk(1));
			pending = appended.pending;
			dropped += appended.droppedFrames;
		}
		expect(pending).toHaveLength(12);
		expect(dropped).toBe(0);
		// One catch-up chunk (9 frames) pushes out the oldest
		// single-frame chunk: 1 dropped frame, counted.
		const appended = appendPendingFrame(pending, chunk(9));
		expect(appended.pending).toHaveLength(12);
		expect(appended.droppedFrames).toBe(1);
		// A dropped catch-up chunk counts all of its frames.
		const big = appendPendingFrame([chunk(9)], chunk(1), 1);
		expect(big.droppedFrames).toBe(9);
		expect(big.pending).toHaveLength(1);
	});
});

describe('Monitor playback proof (Master OUT return)', () => {
	const base = {
		wanted: true,
		micTestActive: false,
		frameAgeMs: 10,
		contextState: 'running',
		renderedAgeMs: 100,
		provingAgeMs: 500,
		episodeAgeMs: 500,
	};
	it('playing only with fresh frames, running context and rendering', async () => {
		const {evaluateStudioMonitorProof} = await import('./StudioLocalMonitor');
		expect(evaluateStudioMonitorProof(base)).toEqual({
			mode: 'playing',
			reason: 'monitor-playing',
		});
		expect(evaluateStudioMonitorProof({...base, frameAgeMs: 751})).toEqual({
			mode: 'stalled',
			reason: 'monitor-pcm-stopped',
		});
		expect(
			evaluateStudioMonitorProof({
				...base,
				contextState: 'suspended',
				provingAgeMs: 2_001,
			}),
		).toEqual({mode: 'failed', reason: 'monitor-context-not-running'});
		expect(evaluateStudioMonitorProof({...base, renderedAgeMs: 2_001})).toEqual({
			mode: 'stalled',
			reason: 'monitor-render-stopped',
		});
		expect(
			evaluateStudioMonitorProof({...base, frameAgeMs: null, provingAgeMs: 2_001}),
		).toEqual({mode: 'failed', reason: 'monitor-pcm-timeout'});
		expect(
			evaluateStudioMonitorProof({...base, contextSampleRate: 44100}),
		).toEqual({mode: 'failed', reason: 'monitor-context-sample-rate-mismatch'});
		expect(evaluateStudioMonitorProof({...base, pcmRateValid: false})).toEqual({
			mode: 'failed',
			reason: 'monitor-pcm-rate-invalid',
		});
		expect(
			evaluateStudioMonitorProof({...base, contextSampleRate: 48000, pcmRateValid: true}),
		).toEqual({mode: 'playing', reason: 'monitor-playing'});
	});
	it('mic-test suppression and off are named, not failures; recovery plays', async () => {
		const {evaluateStudioMonitorProof} = await import('./StudioLocalMonitor');
		expect(evaluateStudioMonitorProof({...base, micTestActive: true}).mode).toBe(
			'suppressed',
		);
		expect(evaluateStudioMonitorProof({...base, wanted: false}).mode).toBe('inactive');
		expect(evaluateStudioMonitorProof(base).mode).toBe('playing');
	});
});


describe('Discord receive worklet stats forwarding to main', () => {
	it('accumulates every ring discard delta, ignores invalid deltas', () => {
		const before = {
			underrun: discordReceiveWorkletUnderrunFrameCount(),
			reprimes: discordReceiveWorkletReprimeCount(),
			overflow: discordReceiveWorkletOverflowFrameCount(),
			trimmed: discordReceiveWorkletTrimmedFrameCount(),
			nonFinite: discordReceiveWorkletNonFiniteSampleCount(),
		};
		accumulateDiscordReceiveWorkletStats({
			underrunFramesDelta: 480, reprimesDelta: 1, overflowFramesDelta: 7,
			trimmedFramesDelta: 11, nonFiniteSamplesDelta: 2,
		});
		// Restarted player reports fresh deltas; invalid values
		// never subtract from the cumulative evidence.
		accumulateDiscordReceiveWorkletStats({
			underrunFramesDelta: -5, overflowFramesDelta: Number.NaN,
			trimmedFramesDelta: 'x', nonFiniteSamplesDelta: 1,
		});
		accumulateDiscordReceiveWorkletStats(null);
		expect(discordReceiveWorkletUnderrunFrameCount()).toBe(before.underrun + 480);
		expect(discordReceiveWorkletReprimeCount()).toBe(before.reprimes + 1);
		expect(discordReceiveWorkletOverflowFrameCount()).toBe(before.overflow + 7);
		expect(discordReceiveWorkletTrimmedFrameCount()).toBe(before.trimmed + 11);
		expect(discordReceiveWorkletNonFiniteSampleCount()).toBe(before.nonFinite + 3);
	});
});

describe('monitor watchdog lifetime', () => {
	it('turning Monitor off clears the 250 ms watchdog; on re-arms it', () => {
		vi.useFakeTimers();
		try {
			setStudioMonitorWanted(true);
			expect(vi.getTimerCount()).toBe(1);
			setStudioMonitorWanted(false);
			expect(vi.getTimerCount()).toBe(0);
			setStudioMonitorWanted(true);
			expect(vi.getTimerCount()).toBe(1);
			setStudioMonitorWanted(false);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('local monitor subscription latch', () => {
	it('a throwing subscribe does not latch: the next ensure retries and subscribes once', () => {
		let attempts = 0;
		(globalThis as Record<string, unknown>).window = {
			fluxerStudioPcm: {
				subscribe: () => {
					attempts += 1;
					if (attempts === 1) throw new Error('bridge not ready');
					return () => undefined;
				},
			},
		};
		try {
			ensureStudioLocalMonitor();
			expect(attempts).toBe(1);
			// Not latched by the failure: retry reaches subscribe.
			ensureStudioLocalMonitor();
			expect(attempts).toBe(2);
			// Latched after success: no duplicate subscription.
			ensureStudioLocalMonitor();
			expect(attempts).toBe(2);
		} finally {
			delete (globalThis as Record<string, unknown>).window;
		}
	});
});

describe('local monitor start bounds and gesture resume', () => {
	it('a never-settling start step times out named instead of latching starting', async () => {
		const {boundLocalMonitorStart, STUDIO_LOCAL_MONITOR_START_TIMEOUT_MS} = await import(
			'./StudioLocalMonitor'
		);
		vi.useFakeTimers();
		try {
			const hung = boundLocalMonitorStart(new Promise(() => undefined), 'worklet registration');
			const assertion = expect(hung).rejects.toThrow(/worklet registration timed out/);
			await vi.advanceTimersByTimeAsync(STUDIO_LOCAL_MONITOR_START_TIMEOUT_MS);
			await assertion;
			// A step that settles in time passes through and
			// leaves no deadline timer behind.
			await expect(boundLocalMonitorStart(Promise.resolve(7), 'context resume', 250)).resolves.toBe(7);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it('first gesture removes both listeners; disarm removes both without resuming', async () => {
		const {armOneShotGestureResume} = await import('./StudioLocalMonitor');
		const listeners = new Map<string, Set<() => void>>();
		const target = {
			addEventListener: (type: string, listener: () => void) => {
				if (!listeners.has(type)) listeners.set(type, new Set());
				listeners.get(type)?.add(listener);
			},
			removeEventListener: (type: string, listener: () => void) => {
				listeners.get(type)?.delete(listener);
			},
		};
		const fire = (type: string) => {
			for (const listener of [...(listeners.get(type) ?? [])]) listener();
		};
		const count = () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0);
		const resume = vi.fn();
		armOneShotGestureResume(target, resume);
		expect(count()).toBe(2);
		fire('pointerdown');
		expect(resume).toHaveBeenCalledTimes(1);
		// The unfired keydown listener must not leak for the
		// session or resume a stopped context later.
		expect(count()).toBe(0);
		fire('keydown');
		expect(resume).toHaveBeenCalledTimes(1);

		const resume2 = vi.fn();
		const disarm = armOneShotGestureResume(target, resume2);
		disarm();
		disarm();
		expect(count()).toBe(0);
		fire('pointerdown');
		fire('keydown');
		expect(resume2).not.toHaveBeenCalled();
	});
});
