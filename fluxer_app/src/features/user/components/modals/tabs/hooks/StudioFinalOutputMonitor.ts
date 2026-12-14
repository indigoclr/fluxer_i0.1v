// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Mic-test final-output monitor: plays the native engine's Mix bus
 * (bus 1, post insert-chain / mixer / master) so the user hears
 * exactly what will be sent, not the raw microphone. Falls back to
 * the standard mic graph when the studio bridge is unavailable.
 */

interface StudioPcmFrame {
	bus: number;
	channels: number;
	sampleRate: number;
	samples: Float32Array;
}

interface StudioGlobals {
	fluxerStudio?: {updateActivity(activity: unknown): Promise<unknown>};
	fluxerStudioPcm?: {subscribe(callback: (frame: StudioPcmFrame) => void): () => void};
}

const WORKLET_SOURCE = `
class FinalOutputProcessor extends AudioWorkletProcessor {
	constructor() { super(); this.channels = 2; this.capacity = 5760 * 2; this.maxStanding = 2880 * 2; this.targetStanding = 1440 * 2; this.ring = new Float32Array(this.capacity); this.write = 0; this.read = 0; this.available = 0;
		this.port.onmessage = (e) => { const s = e.data; const usable = s.length - (s.length % 2);
			for (let i = 0; i < usable; i++) { if (this.available >= this.capacity) { this.read = (this.read + 2) % this.capacity; this.available -= 2; }
				this.ring[this.write] = s[i]; this.write = (this.write + 1) % this.capacity; this.available++; }
			if (this.available > this.maxStanding) { const drop = this.available - this.targetStanding; this.read = (this.read + drop) % this.capacity; this.available = this.targetStanding; } }; }
	process(_i, outputs) { const out = outputs[0]; const frames = out[0].length;
		for (let f = 0; f < frames; f++) { if (this.available >= 2) { for (let ch = 0; ch < out.length; ch++) out[ch][f] = this.ring[(this.read + Math.min(ch, 1)) % this.capacity];
			this.read = (this.read + 2) % this.capacity; this.available -= 2; } else { for (let ch = 0; ch < out.length; ch++) out[ch][f] = 0; } }
		return true; }
}
registerProcessor('fluxer-final-output', FinalOutputProcessor);
`;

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
}): Promise<FinalOutputMonitor | null> {
	const globals = window as unknown as StudioGlobals;
	if (globals.fluxerStudio == null || globals.fluxerStudioPcm == null) return null;
	const context = new AudioContext({sampleRate: 48000, latencyHint: 'interactive'});
	try {
		const blob = new Blob([WORKLET_SOURCE], {type: 'application/javascript'});
		const url = URL.createObjectURL(blob);
		await context.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url));
		const node = new AudioWorkletNode(context, 'fluxer-final-output', {
			numberOfInputs: 0,
			numberOfOutputs: 1,
			outputChannelCount: [2],
		});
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
		gain.connect(context.destination);
		if (context.state === 'suspended') await context.resume().catch(() => undefined);
		let resolveReady: (value: boolean) => void = () => undefined;
		const ready = new Promise<boolean>((resolve) => {
			resolveReady = resolve;
		});
		const timeout = setTimeout(() => resolveReady(false), 2500);
		const unsubscribe = globals.fluxerStudioPcm.subscribe((frame) => {
			// Bus 1 = Mix final output (post chain/mixer/master).
			if (frame.bus !== 1 || frame.channels !== 2 || frame.sampleRate !== 48000) return;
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
				clearTimeout(timeout);
				unsubscribe();
				void globals.fluxerStudio
					?.updateActivity({source: 'mic-test', micTestMonitor: false})
					.catch(() => undefined);
				node.disconnect();
				analyser.disconnect();
				delay.disconnect();
				gain.disconnect();
				void context.close().catch(() => undefined);
			},
		};
	} catch {
		await context.close().catch(() => undefined);
		return null;
	}
}
