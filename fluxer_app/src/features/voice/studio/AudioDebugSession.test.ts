// SPDX-License-Identifier: AGPL-3.0-or-later
import {afterEach, describe, expect, it, vi} from 'vitest';
import {formatAudioDebugValue} from './AudioDebugFormat';
import {
	getAudioDebugSessionDiagnostics,
	recordAudioDebugFormat,
	startAudioDebugSession,
} from './AudioDebugSession';

/** The shared voice context the probe may observe. Mocked so
 * a test can prove the popup creates/resumes/closes nothing
 * and can hand it an already-existing context. */
const voiceContext = vi.hoisted(() => ({peek: null as unknown}));
vi.mock('@app/features/voice/engine/VoiceSharedAudioContext', () => ({
	peekSharedVoiceAudioContext: () => voiceContext.peek,
}));

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	voiceContext.peek = null;
});

/** Fresh module state: caps/quantiles/gates are cumulative by
 * design, so their boundaries need an unshared session. */
async function freshSession() {
	vi.resetModules();
	return import('./AudioDebugSession');
}

describe('audio debug session measurement', () => {
	it('samples only while open and freezes after close', () => {
		vi.useFakeTimers();
		const before = getAudioDebugSessionDiagnostics();
		expect(before.measuring).toBe(false);
		const stop = startAudioDebugSession();
		vi.advanceTimersByTime(1_000);
		const open = getAudioDebugSessionDiagnostics();
		expect(open.measuring).toBe(true);
		expect(Number(open.samples)).toBeGreaterThan(Number(before.samples));
		recordAudioDebugFormat(100, 5, 2);
		stop();
		stop();
		const closed = getAudioDebugSessionDiagnostics();
		expect(closed.measuring).toBe(false);
		vi.advanceTimersByTime(2_000);
		recordAudioDebugFormat(999, 99, 99);
		const later = getAudioDebugSessionDiagnostics();
		expect(later.samples).toBe(closed.samples);
		expect(later.formatCharsMax).toBe(closed.formatCharsMax);
		expect(Number(later.closes)).toBe(Number(before.closes) + 1);
	});

	it('keeps measuring until the last overlapping session closes', () => {
		vi.useFakeTimers();
		const stopA = startAudioDebugSession();
		const stopB = startAudioDebugSession();
		stopA();
		expect(getAudioDebugSessionDiagnostics().measuring).toBe(true);
		stopB();
		expect(getAudioDebugSessionDiagnostics().measuring).toBe(false);
	});
});

describe('audio debug completeness', () => {
	it('exposes distributions, events, probe and capability sections pasteably', () => {
		vi.useFakeTimers();
		const stop = startAudioDebugSession();
		vi.advanceTimersByTime(500);
		const diagnostics = getAudioDebugSessionDiagnostics();
		for (const key of [
			'eventLoopDelay',
			'frameInterval',
			'longTasks',
			'longAnimationFrames',
			'recentEvents',
			'eventCounts',
			'audioProbe',
			'performanceSnapshot',
			'capabilities',
		]) {
			expect(diagnostics).toHaveProperty(key);
		}
		const rendered = formatAudioDebugValue(diagnostics, Date.now());
		expect(rendered).toContain('eventLoopDelay=');
		expect(rendered).toContain('audioProbe=');
		expect(rendered).toContain('capabilities=');
		expect(rendered).not.toContain('other');
		stop();
	});
});

describe('audio debug aggregation and freshness clock', () => {
	it('buffered entries aggregate once across reopen, all types', () => {
		const callbacks: Array<(list: {getEntries: () => Array<unknown>}) => void> = [];
		class FakeObserver {
			static supportedEntryTypes = ['longtask', 'long-animation-frame', 'layout-shift', 'paint', 'first-input', 'event'];
			constructor(cb: (list: {getEntries: () => Array<unknown>}) => void) {
				callbacks.push(cb);
			}
			observe(): void {}
			disconnect(): void {}
		}
		vi.stubGlobal('PerformanceObserver', FakeObserver);
		const entries = [
			{name: 'self', startTime: 10_001, duration: 80},
			{name: 'long-animation-frame', startTime: 10_006, duration: 90},
			{name: '', startTime: 10_002, duration: 0, value: 0.5, hadRecentInput: false},
			{name: 'first-paint', startTime: 10_003, duration: 0},
			{name: 'click', startTime: 10_004, duration: 5, processingStart: 10_014},
			{name: 'click', startTime: 10_005, duration: 30},
		];
		const before = getAudioDebugSessionDiagnostics();
		const stop = startAudioDebugSession();
		// Each observer replays its buffered entry; a reopen
		// replays the same entries again.
		const replay = () => {
			// Only the current open's observers replay; earlier
			// opens' callbacks are disconnected.
			callbacks.slice(-entries.length).forEach((cb, i) => cb({getEntries: () => [entries[i]]}));
		};
		replay();
		stop();
		const stop2 = startAudioDebugSession();
		replay();
		stop2();
		const after = getAudioDebugSessionDiagnostics();
		expect(Number((after.longTasks as {count: number}).count)).toBe(
			Number((before.longTasks as {count: number}).count) + 1,
		);
		expect(Number((after.longAnimationFrames as {count: number}).count)).toBe(
			Number((before.longAnimationFrames as {count: number}).count) + 1,
		);
		expect(Number(after.layoutShifts)).toBe(Number(before.layoutShifts) + 1);
		expect(Number(after.paintEntries)).toBe(Number(before.paintEntries) + 1);
		expect(Number(after.firstInputs)).toBe(Number(before.firstInputs) + 1);
		expect(Number(after.eventEntries)).toBe(Number(before.eventEntries) + 1);
	});

	it('open duration and sample delay ignore wall-clock steps', () => {
		vi.useFakeTimers();
		const stop = startAudioDebugSession();
		vi.advanceTimersByTime(500);
		// Wall step forward must not inflate currentOpenMs:
		// diagnostics judge on the monotonic clock.
		vi.setSystemTime(Date.now() + 3_600_000);
		const diagnostics = getAudioDebugSessionDiagnostics();
		expect(Number(diagnostics.currentOpenMs)).toBeLessThan(60_000);
		stop();
	});
});

describe('audio debug privacy, otherization and probe freeze', () => {
	it('keeps distinct same-start entries and counts recent-input shifts by name', () => {
		const callbacks: Array<(list: {getEntries: () => Array<unknown>}) => void> = [];
		const observeOptions: Array<Record<string, unknown>> = [];
		class FakeObserver {
			static supportedEntryTypes = ['layout-shift', 'event'];
			constructor(cb: (list: {getEntries: () => Array<unknown>}) => void) {
				callbacks.push(cb);
			}
			observe(options: Record<string, unknown>): void {
				observeOptions.push(options);
			}
			disconnect(): void {}
		}
		vi.stubGlobal('PerformanceObserver', FakeObserver);
		const shifts = [
			{name: '', startTime: 20_001, duration: 0, value: 0.1, hadRecentInput: false},
			{name: '', startTime: 20_001, duration: 0, value: 0.2, hadRecentInput: false},
			{name: '', startTime: 20_002, duration: 0, value: 0.3, hadRecentInput: true},
		];
		const before = getAudioDebugSessionDiagnostics();
		const stop = startAudioDebugSession();
		callbacks.slice(-2)[0]?.({getEntries: () => shifts});
		stop();
		const stop2 = startAudioDebugSession();
		callbacks.slice(-2)[0]?.({getEntries: () => shifts});
		stop2();
		const after = getAudioDebugSessionDiagnostics();
		expect(Number(after.layoutShifts)).toBe(Number(before.layoutShifts) + 2);
		expect(Number(after.layoutShiftsWithRecentInput)).toBe(
			Number(before.layoutShiftsWithRecentInput) + 1,
		);
		expect(observeOptions).toContainEqual({type: 'event', buffered: true, durationThreshold: 16});
	});

	it('names device kinds, drops labels and accessibility prefs, leaks no latency', async () => {
		const devices = [
			{kind: 'audioinput', label: 'Secret Mic Name'},
			{kind: 'audiooutput', label: ''},
			{kind: 'futurekind', label: 'Secret Future Name'},
			{kind: 'Bad Kind!', label: ''},
		];
		vi.stubGlobal('navigator', {
			onLine: true,
			hardwareConcurrency: 4,
			mediaDevices: {
				enumerateDevices: async () => devices,
				addEventListener: () => undefined,
				removeEventListener: () => undefined,
				getSupportedConstraints: () => ({echoCancellation: true, deviceId: true}),
			},
		});
		const stop = startAudioDebugSession();
		await new Promise((resolve) => setTimeout(resolve, 0));
		const diagnostics = getAudioDebugSessionDiagnostics();
		const rendered = formatAudioDebugValue(diagnostics, Date.now());
		const counts = diagnostics.devices as {
			kinds: Record<string, number>;
			invalidKindDevices: number;
			namedDevices: number;
		};
		expect(counts.kinds.futurekind).toBe(1);
		expect(counts.invalidKindDevices).toBe(1);
		expect(counts.namedDevices).toBe(2);
		expect(rendered).toContain('namedDevices=2');
		expect(rendered).toContain('futurekind=1');
		expect(rendered).toContain('measuring=');
		expect(rendered).toContain('firstContentfulPaintMs=');
		expect(rendered).toContain('domContentLoadedMs=');
		expect(rendered).not.toContain('other');
		expect(rendered).not.toContain('Secret');
		expect(rendered).not.toMatch(/latency/i);
		const capabilities = diagnostics.capabilities as Record<string, unknown>;
		expect(capabilities).not.toHaveProperty('reducedMotion');
		expect(capabilities).not.toHaveProperty('forcedColors');
		// Held snapshots are copies, not live session state.
		(diagnostics.eventCounts as Record<string, number>).open = 999_999;
		expect((getAudioDebugSessionDiagnostics().eventCounts as Record<string, number>).open).not.toBe(
			999_999,
		);
		stop();
	});

	it('latest enumeration wins when promises resolve out of order', async () => {
		const pending: Array<(devices: Array<unknown>) => void> = [];
		let deviceChange: (() => void) | null = null;
		vi.stubGlobal('navigator', {
			mediaDevices: {
				enumerateDevices: () =>
					new Promise<Array<unknown>>((resolve) => {
						pending.push(resolve);
					}),
				addEventListener: (_type: string, listener: () => void) => {
					deviceChange = listener;
				},
				removeEventListener: () => undefined,
			},
		});
		const stop = startAudioDebugSession();
		deviceChange?.();
		expect(pending).toHaveLength(2);
		pending[1]?.([{kind: 'audioinput', label: ''}]);
		await new Promise((resolve) => setTimeout(resolve, 0));
		pending[0]?.([
			{kind: 'audioinput', label: ''},
			{kind: 'audioinput', label: ''},
			{kind: 'audioinput', label: ''},
		]);
		await new Promise((resolve) => setTimeout(resolve, 0));
		const diagnostics = getAudioDebugSessionDiagnostics();
		const counts = diagnostics.devices as {total: number};
		expect(counts.total).toBe(1);
		// The stale result is dropped by name, not silently.
		expect(Number(diagnostics.enumerateDroppedStaleResults)).toBeGreaterThanOrEqual(1);
		expect(diagnostics.enumeratePending).toBe(0);
		stop();
	});


});

describe('audio debug loss accounting (audit: gates, caps, probe, codecs)', () => {
	it('counts every entry-gate drop by reason and breaks events down by allowlisted type', async () => {
		const callbacks: Array<(list: {getEntries: () => Array<unknown>}) => void> = [];
		class FakeObserver {
			static supportedEntryTypes = ['longtask', 'paint', 'event'];
			constructor(cb: (list: {getEntries: () => Array<unknown>}) => void) {
				callbacks.push(cb);
			}
			observe(): void {}
			disconnect(): void {}
		}
		vi.stubGlobal('PerformanceObserver', FakeObserver);
		const session = await freshSession();
		const longtasks = [
			{name: 'self', startTime: 100, duration: 80},
			{name: 'self', startTime: 100, duration: 90},
			{name: 'self', startTime: 200, duration: 10},
			{name: 'self', startTime: Number.NaN, duration: 10},
		];
		const stop = session.startAudioDebugSession();
		callbacks[0]?.({getEntries: () => longtasks});
		callbacks[1]?.({
			getEntries: () => [
				{name: 'first-paint', startTime: 5, duration: 0},
				{name: 'Bad Paint!', startTime: 6, duration: 0},
			],
		});
		callbacks[2]?.({
			getEntries: () => [
				{name: 'click', startTime: 300, duration: 30},
				{name: 'click', startTime: 310, duration: 120},
				{name: 'keydown', startTime: 320, duration: 20},
				{name: 'secret-custom-thing', startTime: 330, duration: 999},
			],
		});
		stop();
		// Reopen: the browser replays the same buffered entries.
		const stop2 = session.startAudioDebugSession();
		callbacks[3]?.({getEntries: () => longtasks});
		stop2();
		const diagnostics = session.getAudioDebugSessionDiagnostics();
		const gates = diagnostics.entryGates as Record<string, Record<string, number>>;
		expect(gates.longtask).toMatchObject({
			accepted: 3,
			droppedBeforeHighWater: 2,
			droppedReplayAtHighWater: 1,
			droppedInvalid: 2,
		});
		expect(diagnostics.entryDurationThresholdsMs).toMatchObject({event: 16, longtask: 50});
		expect(diagnostics.belowThresholdEntries).toBe('not-delivered-by-browser');
		expect(diagnostics.observerUnsupportedTypes).toContain('layout-shift');
		const byType = diagnostics.eventEntriesByType as Record<string, Record<string, number>>;
		expect(byType.click).toMatchObject({count: 2, maxMs: 120, totalMs: 150});
		expect(byType.keydown).toMatchObject({count: 1, maxMs: 20});
		expect(diagnostics.eventEntriesOutsideAllowlist).toMatchObject({count: 1, maxMs: 999});
		expect(diagnostics.paintEntriesByKind).toMatchObject({'first-paint': 1});
		expect(diagnostics.paintInvalidKindEntries).toBe(1);
		const rendered = formatAudioDebugValue(diagnostics, Date.now());
		expect(rendered).toContain('droppedReplayAtHighWater=1');
		expect(rendered).toContain('eventEntriesByType=');
		expect(rendered).not.toContain('secret-custom-thing');
		expect(rendered).not.toContain('other');
	});

	it('lifetime max and threshold counts survive the distribution cap and keep updating', async () => {
		const session = await freshSession();
		const stop = session.startAudioDebugSession();
		session.recordAudioDebugFormat(10, 1, 999);
		for (let i = 0; i < 4_000; i += 1) session.recordAudioDebugFormat(10, 1, 1);
		let cost = session.getAudioDebugSessionDiagnostics().formatCost as Record<string, number>;
		// The 999 ms sample left the retained window; the lifetime
		// max, total and over-counts did not.
		expect(cost).toMatchObject({
			totalCount: 4_001,
			retainedCount: 4_000,
			retainedCap: 4_000,
			evictedCount: 1,
			maxMs: 999,
			retainedMaxMs: 1,
			over250: 1,
		});
		session.recordAudioDebugFormat(10, 1, 1_500);
		cost = session.getAudioDebugSessionDiagnostics().formatCost as Record<string, number>;
		expect(cost).toMatchObject({totalCount: 4_002, evictedCount: 2, maxMs: 1_500, over250: 2});
		stop();
	});

	it('quantiles are linear-interpolation type 7 at the boundaries, not the max', async () => {
		const measure = async (values: Array<number>) => {
			const session = await freshSession();
			const stop = session.startAudioDebugSession();
			for (const value of values) session.recordAudioDebugFormat(10, 1, value);
			const cost = session.getAudioDebugSessionDiagnostics().formatCost as Record<
				string,
				number
			>;
			const definition = session.getAudioDebugSessionDiagnostics().quantileDefinition;
			stop();
			return {cost, definition};
		};
		// n=20: the old floor(q*n) index returned the max for p95.
		const twenty = await measure(Array.from({length: 20}, (_, i) => i * 10));
		expect(twenty.definition).toBe('linear-interpolation-type7');
		expect(twenty.cost).toMatchObject({
			retainedP50Ms: 95,
			retainedP95Ms: 180.5,
			retainedP99Ms: 188.1,
			retainedMaxMs: 190,
			maxMs: 190,
		});
		expect(twenty.cost.retainedP95Ms).toBeLessThan(twenty.cost.retainedMaxMs ?? 0);
		const one = await measure([42]);
		expect(one.cost).toMatchObject({retainedP50Ms: 42, retainedP95Ms: 42, retainedP99Ms: 42});
		const two = await measure([0, 100]);
		expect(two.cost).toMatchObject({retainedP50Ms: 50, retainedP95Ms: 95, retainedP99Ms: 99});
		const none = await measure([]);
		expect(none.cost.retainedP95Ms).toBeNull();
		expect(none.cost.maxMs).toBeNull();
	});

	it('creates no realtime AudioContext when none exists (default device stays asleep)', async () => {
		let created = 0;
		class CountingAudioContext {
			constructor() {
				created += 1;
			}
		}
		vi.stubGlobal('AudioContext', CountingAudioContext);
		vi.stubGlobal('OfflineAudioContext', undefined);
		vi.useFakeTimers();
		const session = await freshSession();
		const stop = session.startAudioDebugSession();
		vi.advanceTimersByTime(1_000);
		stop();
		expect(created).toBe(0);
		const probe = session.getAudioDebugSessionDiagnostics().audioProbe as Record<string, unknown>;
		expect(probe).toMatchObject({
			probeMode: 'existing-shared-voice-only',
			realtimeContextCreated: false,
			freshContextStartProof: 'not-measured',
			contextsObserved: 0,
			state: null,
			sampleRate: null,
			offlineUnavailable: 1,
		});
		expect(Number(probe.existingContextMissingChecks)).toBeGreaterThan(0);
	});

	it('offline pending counts only in-flight renders: sync startRendering throw leaves no residue', async () => {
		class FakeOffline {
			destination = {};
			createOscillator(): unknown {
				return {connect: (next: unknown) => next, start: () => undefined};
			}
			createGain(): unknown {
				return {gain: {value: 0}, connect: (next: unknown) => next};
			}
			startRendering(): Promise<unknown> {
				throw new Error('render refused');
			}
		}
		vi.stubGlobal('OfflineAudioContext', FakeOffline);
		vi.useFakeTimers();
		const session = await freshSession();
		const stop = session.startAudioDebugSession();
		stop();
		const probe = session.getAudioDebugSessionDiagnostics().audioProbe as Record<string, unknown>;
		expect(probe).toMatchObject({offlineAttempts: 1, offlineFailures: 1, offlinePending: 0});
		// Normal render: pending rises while in flight and
		// returns to zero on settle (both-sign delta).
		let release: ((buffer: unknown) => void) | null = null;
		class SlowOffline extends FakeOffline {
			override startRendering(): Promise<unknown> {
				return new Promise((resolve) => {
					release = resolve;
				});
			}
		}
		vi.stubGlobal('OfflineAudioContext', SlowOffline);
		const slow = await freshSession();
		const stopSlow = slow.startAudioDebugSession();
		const during = slow.getAudioDebugSessionDiagnostics().audioProbe as Record<string, unknown>;
		expect(during).toMatchObject({offlineAttempts: 1, offlineFailures: 0, offlinePending: 1});
		(release as ((buffer: unknown) => void) | null)?.({
			length: 4800,
			numberOfChannels: 1,
			getChannelData: () => new Float32Array([0.5]),
		});
		await Promise.resolve();
		await Promise.resolve();
		const after = slow.getAudioDebugSessionDiagnostics().audioProbe as Record<string, unknown>;
		expect(after).toMatchObject({offlineAttempts: 1, offlineFailures: 0, offlinePending: 0, offlineRenderedFrames: 4800});
		stopSlow();
	});

	it('observes an existing context without resuming/closing it, freezes at close, retries a failed detach', async () => {
		let created = 0;
		class CountingAudioContext {
			constructor() {
				created += 1;
			}
		}
		vi.stubGlobal('AudioContext', CountingAudioContext);
		vi.stubGlobal('OfflineAudioContext', undefined);
		const listeners = new Set<() => void>();
		const context = {
			state: 'running',
			sampleRate: 48_000,
			currentTime: 0,
			failDetach: false,
			closeCalls: 0,
			resumeCalls: 0,
			addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
			removeEventListener: (_type: string, listener: () => void) => {
				if (context.failDetach) throw new Error('detach refused');
				listeners.delete(listener);
			},
			close: async () => {
				context.closeCalls += 1;
			},
			resume: async () => {
				context.resumeCalls += 1;
			},
		};
		voiceContext.peek = {
			context,
			hardwareDestination: {channelCount: 2, maxChannelCount: 8, channelInterpretation: 'speakers'},
		};
		vi.useFakeTimers();
		const session = await freshSession();
		const stop = session.startAudioDebugSession();
		context.currentTime = 2;
		context.state = 'suspended';
		for (const listener of listeners) listener();
		context.failDetach = true;
		stop();
		let probe = session.getAudioDebugSessionDiagnostics().audioProbe as Record<string, unknown>;
		expect(created).toBe(0);
		expect(context.closeCalls).toBe(0);
		expect(context.resumeCalls).toBe(0);
		// The context is the voice system's: still suspended, not
		// closed by the popup; the stranded listener is named and
		// its handle kept.
		expect(probe).toMatchObject({
			state: 'suspended',
			sampleRate: 48_000,
			destinationMaxChannels: 8,
			stateChanges: 1,
			contextClockAdvanceSec: 2,
			listenerDetachPending: true,
			listenerDetachFailures: 1,
			contextsObserved: 1,
		});
		const frozen = probe.monotonicAdvanceSec;
		vi.advanceTimersByTime(5_000);
		probe = session.getAudioDebugSessionDiagnostics().audioProbe as Record<string, unknown>;
		// Advances are the frozen observation, not a growing clock
		// beside a stale state, even while the detach is pending.
		expect(probe.contextClockAdvanceSec).toBe(2);
		expect(probe.monotonicAdvanceSec).toBe(frozen);
		// Reopen while detach still fails: blocked by name, never a
		// second listener or a second observation.
		const stop2 = session.startAudioDebugSession();
		expect(listeners.size).toBe(1);
		probe = session.getAudioDebugSessionDiagnostics().audioProbe as Record<string, unknown>;
		expect(Number(probe.probeBlockedByPendingDetach)).toBeGreaterThanOrEqual(1);
		expect(probe.contextsObserved).toBe(1);
		context.failDetach = false;
		stop2();
		probe = session.getAudioDebugSessionDiagnostics().audioProbe as Record<string, unknown>;
		expect(probe.listenerDetachPending).toBe(false);
		expect(listeners.size).toBe(0);
		expect(context.closeCalls).toBe(0);
	});

	it('an error flood evicts only its own ring entries and every loss is counted', async () => {
		const listeners = new Map<string, EventListener>();
		vi.stubGlobal('addEventListener', (type: string, listener: EventListener) => {
			listeners.set(type, listener);
		});
		vi.stubGlobal('removeEventListener', (type: string) => {
			listeners.delete(type);
		});
		const session = await freshSession();
		const stop = session.startAudioDebugSession();
		listeners.get('focus')?.(new Event('focus'));
		for (let i = 0; i < 200; i += 1) {
			listeners.get('error')?.({error: new TypeError('secret path')} as unknown as ErrorEvent);
		}
		for (let i = 0; i < 10; i += 1) listeners.get('resize')?.(new Event('resize'));
		const diagnostics = session.getAudioDebugSessionDiagnostics();
		stop();
		const recent = diagnostics.recentEvents as Array<{type: string}>;
		expect(recent.some((event) => event.type === 'open')).toBe(true);
		expect(recent.some((event) => event.type === 'focus')).toBe(true);
		expect(recent.filter((event) => event.type === 'error')).toHaveLength(24);
		expect(recent.length).toBeLessThanOrEqual(120);
		expect((diagnostics.eventCounts as Record<string, number>).error).toBe(200);
		expect((diagnostics.ringEvictedByType as Record<string, number>).error).toBe(176);
		expect(Number((diagnostics.ringThrottledByType as Record<string, number>).resize)).toBeGreaterThanOrEqual(8);
		expect(diagnostics.eventRingTypeCap).toBe(24);
		expect(formatAudioDebugValue(diagnostics, Date.now())).not.toContain('secret');
	});

	it('keeps a failed observer disconnect handle and retries it on the next stop', async () => {
		let failDisconnect = true;
		class FakeObserver {
			static supportedEntryTypes = ['longtask'];
			constructor(_cb: unknown) {}
			observe(): void {}
			disconnect(): void {
				if (failDisconnect) throw new Error('disconnect refused');
			}
		}
		vi.stubGlobal('PerformanceObserver', FakeObserver);
		const session = await freshSession();
		session.startAudioDebugSession()();
		let diagnostics = session.getAudioDebugSessionDiagnostics();
		expect(diagnostics.observerActiveTypes).toEqual(['longtask']);
		expect(
			(diagnostics.stopFailuresByStep as Record<string, number>)['observer-disconnect-longtask'],
		).toBe(1);
		failDisconnect = false;
		session.startAudioDebugSession()();
		diagnostics = session.getAudioDebugSessionDiagnostics();
		expect(diagnostics.observerActiveTypes).toEqual([]);
	});

	it('codecs are structured numbers/labels: a 6-digit clock rate never becomes other', async () => {
		vi.stubGlobal('RTCRtpSender', {
			getCapabilities: (kind: string) =>
				kind === 'audio'
					? {
							codecs: [
								{mimeType: 'audio/opus', clockRate: 192_000, channels: 2, sdpFmtpLine: 'secret-fmtp'},
								{mimeType: 'audio/opus', clockRate: 192_000, channels: 2},
								{mimeType: 'audio/telephone-event', clockRate: 8_000},
								{mimeType: 'bad mime!', clockRate: 48_000},
								{mimeType: 'audio/opus', clockRate: 999_999_999},
							],
							headerExtensions: [{uri: 'https://example.invalid/secret'}],
						}
					: null,
		});
		vi.stubGlobal('RTCRtpReceiver', undefined);
		const session = await freshSession();
		const diagnostics = session.getAudioDebugSessionDiagnostics();
		const capabilities = diagnostics.capabilities as {
			rtcCapabilities: {senderAudio: Record<string, unknown>};
		};
		const sender = capabilities.rtcCapabilities.senderAudio;
		expect(sender.codecs).toContainEqual({
			mediaType: 'audio',
			subtype: 'opus',
			clockRate: 192_000,
			channels: 2,
		});
		expect(sender).toMatchObject({codecCount: 5, duplicateCodecCount: 1, invalidCodecCount: 2});
		const rendered = formatAudioDebugValue(diagnostics, Date.now());
		expect(rendered).toContain('clockRate=192000');
		expect(rendered).toContain('subtype=opus');
		expect(rendered).not.toContain('other');
		expect(rendered).not.toContain('secret');
		expect(rendered).not.toContain('https');
	});
});

describe('enumerate pending accounting', () => {
	it('a non-promise enumerate result settles as a counted failure, not a pending leak', async () => {
		const session = await freshSession();
		vi.stubGlobal('navigator', {
			mediaDevices: {
				enumerateDevices: () => undefined,
				addEventListener: () => undefined,
				removeEventListener: () => undefined,
			},
		});
		const stop = session.startAudioDebugSession();
		const diagnostics = session.getAudioDebugSessionDiagnostics();
		expect(diagnostics.enumerateAttempts).toBe(1);
		expect(diagnostics.enumeratePending).toBe(0);
		expect(diagnostics.enumerateFailures).toBe(1);
		stop();
	});
});

describe('session identity (.95 long run)', () => {
	it('dates the renderer session and the wall-clock step without an id', () => {
		const diag = getAudioDebugSessionDiagnostics();
		expect(diag.rendererStartedAtMs).toBe(Math.round(performance.timeOrigin));
		expect(Number(diag.rendererUptimeMs)).toBeGreaterThanOrEqual(0);
		expect(Math.abs(Number(diag.wallClockStepMs))).toBeLessThan(60_000);
		const loop = diag.eventLoopDelay as Record<string, unknown>;
		expect(loop).toHaveProperty('maxAtMonoMs');
		expect(loop).toHaveProperty('lastOver50AtMonoMs');
		expect(diag.longTasks as Record<string, unknown>).toHaveProperty('maxStartMonoMs');
	});
});
