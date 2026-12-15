// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Mic-test final-output monitor: plays Master OUT itself
 * (engine bus 1, post insert-chain / mixer / master / mute+PTT gate) so
 * the user hears exactly what will be sent, not the raw
 * microphone. There is no mic-test bus or separate return
 * path: this player subscribes only while the test runs, and
 * main forwards bus 1 while the test is live (in a call it is
 * forwarded for publish anyway; same signal, heard once here).
 * No standard-graph fallback: when the studio bridge is
 * unavailable, the context cannot run, or the selected output
 * device cannot be routed, this returns null / never becomes
 * ready and the test shows Master unavailable instead of
 * silently playing the raw mic or the wrong device.
 */

import {
	recordStudioContextLatency,
	recordStudioPcmReceipt,
	recordStudioWorkletStats,
} from '@app/features/voice/studio/LatencyDiagnostics';
import {setMicTestMonitorActive} from '@app/features/voice/studio/StudioLocalMonitor';
import {studioRingWorkletSource} from '@app/features/voice/studio/StudioWorkletSource';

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
	fluxerStudioPcm?: {subscribe(callback: (frame: StudioPcmFrame) => void): () => void};
}

const WORKLET_SOURCE = studioRingWorkletSource({
	processorName: 'fluxer-final-output',
	defaultChannels: 2,
	duplicateLastChannel: true,
});

export interface FinalOutputMonitor {
	analyser: AnalyserNode;
	outputGain: GainNode;
	/** Resolves true once final-output PCM actually arrives. */
	ready: Promise<boolean>;
	stop(): void;
}

export async function startFinalOutputMonitor(options: {
	outputGain: number;
	delaySeconds: number;
	/** Selected standard output device; ''/'default' = system default. */
	outputDeviceId?: string;
}): Promise<FinalOutputMonitor | null> {
	const globals = window as unknown as StudioGlobals;
	if (globals.fluxerStudio == null || globals.fluxerStudioPcm == null) return null;
	const sinkId =
		options.outputDeviceId == null || options.outputDeviceId === 'default' ? '' : options.outputDeviceId;
	// Suppress Monitor playback BEFORE subscribing / waking the
	// engine: frames arriving during setup must not play in both
	// the Monitor player and this mic-test return (same Master
	// OUT signal at two delays). Released on failure below and
	// in stop().
	setMicTestMonitorActive(true);
	let suppressionHeld = true;
	const context = new AudioContext({sampleRate: 48000, latencyHint: 'interactive'});
	let element: HTMLAudioElement | null = null;
	let elementDestination: MediaStreamAudioDestinationNode | null = null;
	try {
		const blob = new Blob([WORKLET_SOURCE], {type: 'application/javascript'});
		const url = URL.createObjectURL(blob);
		await context.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url));
		const node = new AudioWorkletNode(context, 'fluxer-final-output', {
			numberOfInputs: 0,
			numberOfOutputs: 1,
			outputChannelCount: [2],
		});
		node.port.onmessage = (event) => recordStudioWorkletStats('mic-test', event.data);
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
		let routed = false;
		if (sinkId !== '') {
			const sinkable = context as AudioContext & {setSinkId?: (id: string) => Promise<void>};
			if (typeof sinkable.setSinkId === 'function') {
				try {
					await sinkable.setSinkId(sinkId);
					routed = true;
				} catch {
					routed = false;
				}
			}
			if (!routed) {
				// Media-element route for output-device selection.
				elementDestination = context.createMediaStreamDestination();
				elementDestination.channelCount = 2;
				elementDestination.channelCountMode = 'explicit';
				elementDestination.channelInterpretation = 'speakers';
				element = new Audio();
				element.autoplay = true;
				element.muted = false;
				element.volume = 1;
				element.srcObject = elementDestination.stream;
				if (typeof element.setSinkId !== 'function') throw new Error('setSinkId unavailable');
				await element.setSinkId(sinkId);
				gain.connect(elementDestination);
				await element.play();
				routed = true;
			}
		}
		if (!routed) gain.connect(context.destination);
		if (context.state === 'suspended') await context.resume().catch(() => undefined);
		// A suspended/interrupted context plays nothing; do not
		// claim the Master OUT path.
		if (context.state !== 'running') throw new Error(`AudioContext not running (${context.state})`);
		let resolveReady: (value: boolean) => void = () => undefined;
		const ready = new Promise<boolean>((resolve) => {
			resolveReady = resolve;
		});
		const timeout = setTimeout(() => resolveReady(false), 2500);
		const unsubscribe = globals.fluxerStudioPcm.subscribe((frame) => {
			if (frame.bus !== FINAL_OUTPUT_MONITOR_BUS || frame.channels !== 2 || frame.sampleRate !== 48000) return;
			recordStudioPcmReceipt(frame.bus, frame.sentAtMs, Date.now(), 'mic-test');
			clearTimeout(timeout);
			resolveReady(true);
			node.port.postMessage(frame.samples);
		});
		await globals.fluxerStudio
			.updateActivity({source: 'mic-test', micTestMonitor: true})
			.catch(() => undefined);
		let stopped = false;
		return {
			analyser,
			outputGain: gain,
			ready,
			stop(): void {
				if (stopped) return;
				stopped = true;
				if (suppressionHeld) {
					suppressionHeld = false;
					setMicTestMonitorActive(false);
				}
				clearTimeout(timeout);
				unsubscribe();
				void globals.fluxerStudio
					?.updateActivity({source: 'mic-test', micTestMonitor: false})
					.catch(() => undefined);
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
