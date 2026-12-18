// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Mic-test final-output monitor: plays Master OUT itself
 * (engine bus 1, post insert-chain / mixer / master / mute+PTT gate) so
 * the user hears exactly what will be sent, not the raw
 * microphone. There is no mic-test bus or separate return
 * path: this player subscribes only while the test runs, and
 * main forwards bus 1 while the test is live (in a call it is
 * forwarded for publish anyway; same signal, heard once here).
 * The mic-test activity report claims main's PCM target when
 * no voice claimant holds it (voice priority on conflict), so
 * mic test alone is forwarded instead of dropped unclaimed.
 * No standard-graph fallback: when the studio bridge is
 * unavailable, the context cannot run, or the selected output
 * device cannot be routed, this returns null / never becomes
 * ready and the test shows Master unavailable instead of
 * silently playing the raw mic or the wrong device. A stale
 * selection (device unplugged) is the one explicit exception:
 * it plays on the default route, exactly as the selectors'
 * not-detected notice states, with the selection preserved.
 */

import {
	recordStudioContextLatency,
	recordStudioPcmReceipt,
	claimStudioWorkletPath,
	recordStudioWorkletStats,
	releaseStudioWorkletPath,
} from '@app/features/voice/studio/LatencyDiagnostics';
import {setMicTestMonitorActive} from '@app/features/voice/studio/StudioLocalMonitor';
import {studioRingWorkletSource} from '@app/features/voice/studio/StudioWorkletSource';
import {resolveStoredOutputSinkId, routeOutputToSink} from '@app/features/voice/utils/OutputSinkRouting';
import type {MicTestUnavailableReason} from '@app/features/user/components/modals/tabs/hooks/MicTestUnavailableReason';

/** Master OUT bus: the mic test listens to it itself. */
export const FINAL_OUTPUT_MONITOR_BUS = 1;

interface StudioPcmFrame {
	bus: number;
	channels: number;
	sampleRate: number;
	samples: Float32Array;
	sentAtMs?: number;
}

interface StudioGlobals {
	fluxerStudio?: {updateActivity(activity: unknown): Promise<unknown>};
	// Truthful PCM ack (H-2): true only when the frame was
	// actually fed to the running mic-test player; false =
	// wrong bus/format or stopped/not rendering. Never void
	// (legacy unproven cannot expire a dead monitor).
	fluxerStudioPcm?: {
		subscribe(
			callback: (frame: StudioPcmFrame) => boolean,
			identity?: {readonly role: 'voice-bridge' | 'mic-test' | 'local-monitor'},
		): () => void;
	};
}

const WORKLET_SOURCE = studioRingWorkletSource({
	processorName: 'fluxer-final-output',
	defaultChannels: 2,
	duplicateLastChannel: true,
});

export type MicTestReadyReason =
	| 'mic-test-pcm-ready'
	| 'mic-test-ready-deadline-expired'
	| 'mic-test-stopped-before-ready'
	| 'mic-test-claim-consumer-disqualified';

/** Per-hop proof counters for the mic-test return. */
export interface FinalOutputHopCounters {
	readonly readyDeadlineMs: number;
	readonly readyReason: MicTestReadyReason | null;
	/** Subscribe -> first accepted bus-1 frame; null until ready. */
	readonly firstFrameWaitMs: number | null;
	readonly framesReceived: number;
	/** Frames seen but rejected (wrong bus/channels/rate). */
	readonly framesRejectedWrongBusOrFormat: number;
	readonly workletRenderReports: number;
	readonly lastFrameAtMs: number;
}

/** Session diagnostics for the audio-debug surface: the
 * mic-test return is the comparison path when Master OUT
 * reaches the test but not voice/share, so its hop counters
 * must be readable outside the settings hook that owns the
 * monitor instance. Counts/labels only, no device identity. */
export interface FinalOutputMonitorDiagnostics {
	readonly active: boolean;
	readonly starts: number;
	readonly startFailures: number;
	readonly lastStartFailureReason: string | null;
	readonly readyReason: MicTestReadyReason | null;
	readonly firstFrameWaitMs: number | null;
	readonly framesReceived: number;
	readonly framesRejectedWrongBusOrFormat: number;
	readonly workletRenderReports: number;
	readonly lastFrameAtMs: number;
	readonly lastRenderedAtMs: number;
	readonly contextState: string | null;
	readonly contextSampleRate: number | null;
	readonly playbackStalled: boolean;
	readonly playbackReason: string | null;
	readonly stallEntries: number;
	readonly recoveries: number;
	readonly stops: number;
}

const finalOutputDiagnostics: {
	active: boolean;
	starts: number;
	startFailures: number;
	lastStartFailureReason: string | null;
	readyReason: MicTestReadyReason | null;
	firstFrameWaitMs: number | null;
	framesReceived: number;
	framesRejectedWrongBusOrFormat: number;
	workletRenderReports: number;
	lastFrameAtMs: number;
	lastRenderedAtMs: number;
	contextState: string | null;
	contextSampleRate: number | null;
	playbackStalled: boolean;
	playbackReason: string | null;
	stallEntries: number;
	recoveries: number;
	stops: number;
} = {
	active: false,
	starts: 0,
	startFailures: 0,
	lastStartFailureReason: null,
	readyReason: null,
	firstFrameWaitMs: null,
	framesReceived: 0,
	framesRejectedWrongBusOrFormat: 0,
	workletRenderReports: 0,
	lastFrameAtMs: 0,
	lastRenderedAtMs: 0,
	contextState: null,
	contextSampleRate: null,
	playbackStalled: false,
	playbackReason: null,
	stallEntries: 0,
	recoveries: 0,
	stops: 0,
};

export function getFinalOutputMonitorDiagnostics(): FinalOutputMonitorDiagnostics {
	return {...finalOutputDiagnostics};
}

export interface FinalOutputMonitor {
	analyser: AnalyserNode;
	outputGain: GainNode;
	/** Resolves true once final-output PCM actually arrives. */
	ready: Promise<boolean>;
	/** Named ready outcome; null while still waiting. */
	readyReason(): MicTestReadyReason | null;
	/** Proof counters: latest Master OUT frame / frame count. */
	lastFrameAtMs(): number;
	framesReceived(): number;
	hopCounters(): FinalOutputHopCounters;
	stop(): void;
}

/**
 * Ready deadline for the first Master OUT PCM frame. Cold
 * start spawns the native engine (main startup timeout is
 * 15 s) and then starts capture, so the previous 2.5 s
 * deadline expired during a healthy cold start and reported
 * Master unavailable. 20 s covers engine spawn + capture +
 * first frame with a finite, named expiry.
 */
export const FINAL_OUTPUT_READY_DEADLINE_MS = 20_000;

/** Ready-then-stalled deadline for the mic-test return. */
export const FINAL_OUTPUT_STALL_MS = 1_500;

/**
 * Standing jitter prebuffer for the mic-test return ring.
 * Master OUT PCM arrives as 5 ms IPC frames through the
 * renderer main thread (busy with the settings UI while the
 * test runs); a zero-standing ring underruns on any stall
 * past the frame phase and realtime-rate input never
 * rebuilds the fill, so the return stays choppy (ブツブツ).
 * The return already carries a deliberate ~0.9 s delay, so
 * 120 ms of prebuffer is inaudible as added latency.
 */
export const FINAL_OUTPUT_JITTER_MS = 120;

export async function startFinalOutputMonitor(options: {
	outputGain: number;
	delaySeconds: number;
	/** Selected standard output device; ''/'default' = system default. */
	outputDeviceId?: string;
	/** Playback stall/recovery after ready: frame absence,
	 * context leaving 'running', or worklet render stop. The
	 * test must show unavailable, never keep claiming return. */
	onPlaybackState?: (stalled: boolean, reason: string) => void;
	/** Named start failure (bridge/context/route), never silent. */
	onStartFailure?: (reason: MicTestUnavailableReason) => void;
	/** C-2: true only for the user's mic-test start action.
	 * Automatic restart (capture-signature change while
	 * testing) must not carry the explicit binding. */
	explicitStart?: boolean;
}): Promise<FinalOutputMonitor | null> {
	const globals = window as unknown as StudioGlobals;
	finalOutputDiagnostics.starts += 1;
	finalOutputDiagnostics.readyReason = null;
	finalOutputDiagnostics.firstFrameWaitMs = null;
	finalOutputDiagnostics.framesReceived = 0;
	finalOutputDiagnostics.framesRejectedWrongBusOrFormat = 0;
	finalOutputDiagnostics.workletRenderReports = 0;
	finalOutputDiagnostics.playbackStalled = false;
	finalOutputDiagnostics.playbackReason = null;
	if (globals.fluxerStudio == null || globals.fluxerStudioPcm == null) {
		finalOutputDiagnostics.startFailures += 1;
		finalOutputDiagnostics.lastStartFailureReason = 'mic-test-bridge-unavailable';
		options.onStartFailure?.('mic-test-bridge-unavailable');
		return null;
	}
	// Effective sink: a stale selection (device unplugged)
	// starts on the default route, matching the selectors'
	// not-detected notice, with the stored selection preserved
	// for reconnect. Callers may already pass the effective id;
	// resolving again also covers a device vanishing since.
	// Sink resolution, Monitor suppression and context
	// creation are part of the counted start: a throw here
	// (e.g. AudioContext construction refused) is the same
	// start-failure terminal as a throw inside setup below,
	// never an uncounted rejection leaving starts with no
	// failure/stop/active accounting.
	let sinkId: string;
	let context: AudioContext;
	let suppressionHeld = false;
	try {
		sinkId = await resolveStoredOutputSinkId(options.outputDeviceId ?? '');
		// Suppress Monitor playback BEFORE subscribing / waking the
		// engine: frames arriving during setup must not play in both
		// the Monitor player and this mic-test return (same Master
		// OUT signal at two delays). Released on failure below and
		// in stop().
		setMicTestMonitorActive(true);
		suppressionHeld = true;
		context = new AudioContext({sampleRate: 48000, latencyHint: 'interactive'});
	} catch {
		finalOutputDiagnostics.active = false;
		finalOutputDiagnostics.startFailures += 1;
		finalOutputDiagnostics.lastStartFailureReason = 'mic-test-monitor-start-failed';
		options.onStartFailure?.('mic-test-monitor-start-failed');
		if (suppressionHeld) {
			try {
				setMicTestMonitorActive(false);
			} catch {
				// Release is best-effort on an already-failed start.
			}
		}
		return null;
	}
	let element: HTMLAudioElement | null = null;
	let elementDestination: MediaStreamAudioDestinationNode | null = null;
	let startPhase: MicTestUnavailableReason = 'mic-test-monitor-start-failed';
	try {
		const blob = new Blob([WORKLET_SOURCE], {type: 'application/javascript'});
		const url = URL.createObjectURL(blob);
		await context.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url));
		const node = new AudioWorkletNode(context, 'fluxer-final-output', {
			numberOfInputs: 0,
			numberOfOutputs: 1,
			outputChannelCount: [2],
			processorOptions: {channels: 2, jitterBufferMs: FINAL_OUTPUT_JITTER_MS},
		});
		let lastRenderedAtMs = 0;
		let workletRenderReports = 0;
		const workletToken = claimStudioWorkletPath('mic-test');
		node.port.onmessage = (event) => {
			recordStudioWorkletStats('mic-test', event.data, Date.now(), workletToken);
			lastRenderedAtMs = Date.now();
			workletRenderReports += 1;
			finalOutputDiagnostics.lastRenderedAtMs = lastRenderedAtMs;
			finalOutputDiagnostics.workletRenderReports = workletRenderReports;
			finalOutputDiagnostics.contextState = context.state;
			finalOutputDiagnostics.contextSampleRate = context.sampleRate;
		};
		recordStudioContextLatency('mic-test', context);
		const analyser = context.createAnalyser();
		analyser.fftSize = 2048;
		analyser.smoothingTimeConstant = 0.2;
		const delay = context.createDelay(Math.max(1, options.delaySeconds + 0.25));
		delay.delayTime.value = options.delaySeconds;
		const gain = context.createGain();
		gain.gain.value = options.outputGain;
		node.connect(analyser);
		analyser.connect(delay);
		delay.connect(gain);
		// Route to the SELECTED output device. Previously the monitor
		// always played to the system default destination, so with a
		// non-default output (e.g. an audio interface) the mic-test
		// return was inaudible while the test reported running.
		startPhase = 'mic-test-output-route-failed';
		const routedSink = await routeOutputToSink({context, source: gain, sinkId});
		element = routedSink.element;
		elementDestination = routedSink.elementDestination;
		if (context.state === 'suspended') await context.resume().catch(() => undefined);
		// A suspended/interrupted context plays nothing; do not
		// claim the Master OUT path.
		if (context.state !== 'running') {
			startPhase = 'mic-test-context-not-running';
			throw new Error(`AudioContext not running (${context.state})`);
		}
		let readyReason: MicTestReadyReason | null = null;
		let resolveReady: (value: boolean) => void = () => undefined;
		const ready = new Promise<boolean>((resolve) => {
			resolveReady = resolve;
		});
		const settleReady = (value: boolean, reason: MicTestReadyReason): void => {
			if (readyReason != null) return;
			readyReason = reason;
			finalOutputDiagnostics.readyReason = reason;
			resolveReady(value);
		};
		const subscribedAtMs = Date.now();
		let firstFrameWaitMs: number | null = null;
		const timeout = setTimeout(
			() => settleReady(false, 'mic-test-ready-deadline-expired'),
			FINAL_OUTPUT_READY_DEADLINE_MS,
		);
		let lastFrameAtMs = 0;
		let framesReceived = 0;
		let framesRejectedWrongBusOrFormat = 0;
		let playbackStalled = false;
		// Declared before subscribing: frames can arrive
		// during the updateActivity await below, and the
		// ack must read the real stopped state, not throw
		// on a not-yet-initialized binding.
		let stopped = false;
		const unsubscribe = globals.fluxerStudioPcm.subscribe((frame) => {
			if (stopped) return false;
			if (frame.bus !== FINAL_OUTPUT_MONITOR_BUS || frame.channels !== 2 || frame.sampleRate !== 48000) {
				framesRejectedWrongBusOrFormat += 1;
				finalOutputDiagnostics.framesRejectedWrongBusOrFormat = framesRejectedWrongBusOrFormat;
				return false;
			}
			recordStudioPcmReceipt(frame.bus, frame.sentAtMs, Date.now(), 'mic-test');
			lastFrameAtMs = Date.now();
			framesReceived += 1;
			if (firstFrameWaitMs == null) {
				firstFrameWaitMs = lastFrameAtMs - subscribedAtMs;
			}
			finalOutputDiagnostics.lastFrameAtMs = lastFrameAtMs;
			finalOutputDiagnostics.framesReceived = framesReceived;
			finalOutputDiagnostics.firstFrameWaitMs = firstFrameWaitMs;
			finalOutputDiagnostics.contextState = context.state;
			finalOutputDiagnostics.contextSampleRate = context.sampleRate;
			clearTimeout(timeout);
			settleReady(true, 'mic-test-pcm-ready');
			node.port.postMessage(frame.samples);
			// Fed the mic-test ring; ack true only while
			// the context actually renders (a suspended
			// context holds it silently).
			return context.state === 'running';
		}, {role: 'mic-test'});
		// Post-ready stall watchdog: ready once is not proof
		// forever. Frame absence / context stop / render stop
		// reports stalled; fresh frames report recovery.
		const stallWatchdog = setInterval(() => {
			if (lastFrameAtMs === 0) return;
			const nowMs = Date.now();
			const reason =
				nowMs - lastFrameAtMs > FINAL_OUTPUT_STALL_MS
					? 'mic-test-pcm-stopped'
					: context.state !== 'running'
						? 'mic-test-context-not-running'
						: lastRenderedAtMs > 0 && nowMs - lastRenderedAtMs > 3_000
							? 'mic-test-render-stopped'
							: null;
			const stalled = reason != null;
			finalOutputDiagnostics.contextState = context.state;
			finalOutputDiagnostics.contextSampleRate = context.sampleRate;
			if (stalled !== playbackStalled) {
				playbackStalled = stalled;
				finalOutputDiagnostics.playbackStalled = stalled;
				finalOutputDiagnostics.playbackReason = reason ?? 'mic-test-playing';
				if (stalled) finalOutputDiagnostics.stallEntries += 1;
				else finalOutputDiagnostics.recoveries += 1;
				options.onPlaybackState?.(stalled, reason ?? 'mic-test-playing');
			}
		}, 250);
		const activityReply = await globals.fluxerStudio
			// C-2 explicit binding: only the user's start
			// operation (the subscriber above is already
			// installed) may open a provisional recovery
			// episode in main; an automatic restart reports
			// activity without the explicit operation.
			.updateActivity({
				source: 'mic-test',
				micTestMonitor: true,
				...(options.explicitStart === true
					? {explicitOperation: 'mic-test-start' as const}
					: {}),
			})
			.catch(() => undefined);
		// Named automatic refusal carried in the reply: fail
		// ready at once with its own reason instead of
		// waiting out the ready deadline in silence. An
		// explicit start opens a provisional episode
		// (claimed:true, provisional:true) and waits for
		// probe proof + real frames as before.
		const micTestClaim = (
			activityReply as {pcmClaim?: Record<string, unknown>} | null | undefined
		)?.pcmClaim;
		if (
			micTestClaim != null &&
			micTestClaim.provisional !== true &&
			(micTestClaim.reason === 'pcm-target-consumer-disqualified' ||
				micTestClaim.consumerDisqualified === true)
		) {
			settleReady(false, 'mic-test-claim-consumer-disqualified');
		}
		finalOutputDiagnostics.active = true;
		finalOutputDiagnostics.contextState = context.state;
		finalOutputDiagnostics.contextSampleRate = context.sampleRate;
		return {
			analyser,
			outputGain: gain,
			ready,
			readyReason: () => readyReason,
			lastFrameAtMs: () => lastFrameAtMs,
			framesReceived: () => framesReceived,
			hopCounters: () => ({
				readyDeadlineMs: FINAL_OUTPUT_READY_DEADLINE_MS,
				readyReason,
				firstFrameWaitMs,
				framesReceived,
				framesRejectedWrongBusOrFormat,
				workletRenderReports,
				lastFrameAtMs,
			}),
			stop(): void {
				if (stopped) return;
				stopped = true;
				finalOutputDiagnostics.active = false;
				finalOutputDiagnostics.stops += 1;
				settleReady(false, 'mic-test-stopped-before-ready');
				clearInterval(stallWatchdog);
				if (suppressionHeld) {
					suppressionHeld = false;
					setMicTestMonitorActive(false);
				}
				clearTimeout(timeout);
				unsubscribe();
				void globals.fluxerStudio
					?.updateActivity({source: 'mic-test', micTestMonitor: false})
					.catch(() => undefined);
				node.port.onmessage = null;
				releaseStudioWorkletPath('mic-test', workletToken);
				node.disconnect();
				analyser.disconnect();
				delay.disconnect();
				gain.disconnect();
				if (element != null) {
					element.pause();
					element.srcObject = null;
					element = null;
				}
				if (elementDestination != null) {
					elementDestination.disconnect();
					elementDestination.stream.getTracks().forEach((track) => track.stop());
					elementDestination = null;
				}
				void context.close().catch(() => undefined);
			},
		};
	} catch {
		finalOutputDiagnostics.active = false;
		finalOutputDiagnostics.startFailures += 1;
		finalOutputDiagnostics.lastStartFailureReason = startPhase;
		finalOutputDiagnostics.contextState = context.state;
		finalOutputDiagnostics.contextSampleRate = context.sampleRate;
		options.onStartFailure?.(startPhase);
		if (suppressionHeld) {
			suppressionHeld = false;
			setMicTestMonitorActive(false);
		}
		if (element != null) {
			element.pause();
			element.srcObject = null;
		}
		if (elementDestination != null) {
			elementDestination.disconnect();
			elementDestination.stream.getTracks().forEach((track) => track.stop());
		}
		await context.close().catch(() => undefined);
		return null;
	}
}
