// SPDX-License-Identifier: AGPL-3.0-or-later

import {createVoiceActivityGate, loadVoiceActivityGate} from '@app/features/voice/utils/VoiceActivityGate';

// The noise gate reuses the in-house voice gate worklet
// (voiceGateProcessor.worklet.js, processor 'fluxer-voice-gate') instead of
// the removed @sapphi-red/web-noise-suppressor gate. The fixed manual
// threshold matches the former gate's open threshold (-41.6 dBFS); the
// worklet's release time (SPEAKING_LOCAL_RELEASE_MS, 180 ms) matches the
// former gate's hold time. The former close-threshold hysteresis has no
// equivalent in the in-house worklet.
const NOISE_GATE_THRESHOLD_RMS = 10 ** (-41.6 / 20);

export interface NoiseSuppressionWorkletNode {
	node: AudioWorkletNode;
	dispose: () => void;
}

export interface NoiseSuppressionWorkletNodeOptions {
	signal: AbortSignal;
	onRuntimeFailure: (error: Error) => void;
}

export async function createNoiseSuppressionWorkletNode(
	context: AudioContext,
	options: NoiseSuppressionWorkletNodeOptions,
): Promise<NoiseSuppressionWorkletNode> {
	options.signal.throwIfAborted();
	await loadVoiceActivityGate(context, options.signal);
	options.signal.throwIfAborted();
	let disposed = false;
	const node = createVoiceActivityGate(
		context,
		1,
		{apply: true, auto: false, manualThresholdRms: NOISE_GATE_THRESHOLD_RMS},
		() => {},
		() => {
			if (!disposed) options.onRuntimeFailure(new Error('Noise gate worklet raised a processor error'));
		},
	);
	return {
		node,
		dispose: () => {
			if (disposed) return;
			disposed = true;
			node.onprocessorerror = null;
			node.port.onmessage = null;
			try {
				node.port.postMessage({type: 'dispose'});
				node.port.close();
			} catch {}
			node.disconnect();
		},
	};
}
