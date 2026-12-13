// SPDX-License-Identifier: AGPL-3.0-or-later

import {dbToGain} from '@electron/studio/Mixer';
import type {VoiceFxChain, VoiceFxProcessor} from '@electron/studio/Types';

/**
 * Built-in Voice FX for the call microphone: gain, high-pass, peaking EQ,
 * compressor, gate and limiter, processed as interleaved stereo float32.
 *
 * Deliberately absent: noise suppression / noise removal. That is a
 * product requirement, not an omission — users who want it can insert a
 * VST3 plugin of their own. Nothing here applies echo cancellation or AGC
 * either, and this chain is only ever fed the voice mic, never DAW Share.
 *
 * The processor is stateful per channel and allocation-free in process()
 * apart from the output buffer, so it can run in a realtime callback.
 */

interface BiquadState {
	x1: number;
	x2: number;
	y1: number;
	y2: number;
}

interface ProcessorState {
	readonly left: BiquadState;
	readonly right: BiquadState;
	envelope: number;
	gainReductionDb: number;
}

function freshState(): ProcessorState {
	return {
		left: {x1: 0, x2: 0, y1: 0, y2: 0},
		right: {x1: 0, x2: 0, y1: 0, y2: 0},
		envelope: 0,
		gainReductionDb: 0,
	};
}

function param(processor: VoiceFxProcessor, name: string, fallback: number): number {
	const value = processor.params[name];
	return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function biquadCoefficients(
	kind: 'high-pass' | 'eq',
	frequencyHz: number,
	q: number,
	gainDb: number,
	sampleRate: number,
): {b0: number; b1: number; b2: number; a1: number; a2: number} {
	const omega = (2 * Math.PI * Math.max(10, Math.min(frequencyHz, sampleRate / 2 - 10))) / sampleRate;
	const alpha = Math.sin(omega) / (2 * Math.max(0.1, q));
	const cos = Math.cos(omega);
	if (kind === 'high-pass') {
		const a0 = 1 + alpha;
		return {
			b0: (1 + cos) / 2 / a0,
			b1: -(1 + cos) / a0,
			b2: (1 + cos) / 2 / a0,
			a1: (-2 * cos) / a0,
			a2: (1 - alpha) / a0,
		};
	}
	const a = dbToGain(gainDb / 2);
	const a0 = 1 + alpha / a;
	return {
		b0: (1 + alpha * a) / a0,
		b1: (-2 * cos) / a0,
		b2: (1 - alpha * a) / a0,
		a1: (-2 * cos) / a0,
		a2: (1 - alpha / a) / a0,
	};
}

function runBiquad(state: BiquadState, coeffs: ReturnType<typeof biquadCoefficients>, input: number): number {
	const output =
		coeffs.b0 * input + coeffs.b1 * state.x1 + coeffs.b2 * state.x2 - coeffs.a1 * state.y1 - coeffs.a2 * state.y2;
	state.x2 = state.x1;
	state.x1 = input;
	state.y2 = state.y1;
	state.y1 = output;
	return output;
}

function envelopeCoefficient(timeMs: number, sampleRate: number): number {
	return Math.exp(-1 / (Math.max(0.1, timeMs) * 0.001 * sampleRate));
}

export class VoiceFxEngine {
	private readonly states = new Map<string, ProcessorState>();
	private chain: VoiceFxChain;
	private readonly sampleRate: number;

	public constructor(chain: VoiceFxChain, sampleRate: number) {
		this.chain = chain;
		this.sampleRate = sampleRate;
	}

	public setChain(chain: VoiceFxChain): void {
		this.chain = chain;
		const live = new Set(chain.processors.map((processor) => processor.id));
		for (const id of this.states.keys()) {
			if (!live.has(id)) this.states.delete(id);
		}
	}

	/** Processes interleaved stereo in place and returns the same buffer. */
	public process(buffer: Float32Array): Float32Array {
		if (this.chain.bypassed) return buffer;
		const dry = this.chain.dryWet < 1 ? Float32Array.from(buffer) : null;
		for (const processor of this.chain.processors) {
			if (!processor.enabled) continue;
			const state = this.states.get(processor.id) ?? freshState();
			this.states.set(processor.id, state);
			this.processOne(processor, state, buffer);
		}
		if (dry != null) {
			const wet = Math.max(0, Math.min(1, this.chain.dryWet));
			for (let index = 0; index < buffer.length; index += 1) {
				buffer[index] = dry[index] * (1 - wet) + buffer[index] * wet;
			}
		}
		return buffer;
	}

	private processOne(processor: VoiceFxProcessor, state: ProcessorState, buffer: Float32Array): void {
		const frames = Math.floor(buffer.length / 2);
		switch (processor.kind) {
			case 'gain': {
				const gain = dbToGain(param(processor, 'gainDb', 0));
				for (let index = 0; index < buffer.length; index += 1) buffer[index] *= gain;
				return;
			}
			case 'high-pass':
			case 'eq': {
				const coeffs = biquadCoefficients(
					processor.kind,
					param(processor, 'frequencyHz', processor.kind === 'eq' ? 1000 : 80),
					param(processor, 'q', Math.SQRT1_2),
					param(processor, 'gainDb', 0),
					this.sampleRate,
				);
				for (let frame = 0; frame < frames; frame += 1) {
					buffer[frame * 2] = runBiquad(state.left, coeffs, buffer[frame * 2]);
					buffer[frame * 2 + 1] = runBiquad(state.right, coeffs, buffer[frame * 2 + 1]);
				}
				return;
			}
			case 'compressor':
			case 'gate':
			case 'limiter': {
				const thresholdDb = param(processor, 'thresholdDb', processor.kind === 'limiter' ? -1 : -18);
				const ratio =
					processor.kind === 'limiter' ? Number.POSITIVE_INFINITY : Math.max(1, param(processor, 'ratio', 3));
				const attack = envelopeCoefficient(param(processor, 'attackMs', 5), this.sampleRate);
				const release = envelopeCoefficient(param(processor, 'releaseMs', 150), this.sampleRate);
				const makeup = dbToGain(param(processor, 'makeupDb', 0));
				for (let frame = 0; frame < frames; frame += 1) {
					const level = Math.max(Math.abs(buffer[frame * 2]), Math.abs(buffer[frame * 2 + 1]));
					const coeff = level > state.envelope ? attack : release;
					state.envelope = coeff * state.envelope + (1 - coeff) * level;
					const envelopeDb = 20 * Math.log10(Math.max(state.envelope, 1e-9));
					let gainDb = 0;
					if (processor.kind === 'gate') {
						if (envelopeDb < thresholdDb) gainDb = -60;
					} else if (envelopeDb > thresholdDb) {
						gainDb =
							ratio === Number.POSITIVE_INFINITY
								? thresholdDb - envelopeDb
								: (thresholdDb - envelopeDb) * (1 - 1 / ratio);
					}
					// Smooth gain changes to avoid clicks.
					const smoothing = gainDb < state.gainReductionDb ? attack : release;
					state.gainReductionDb = smoothing * state.gainReductionDb + (1 - smoothing) * gainDb;
					const gain = dbToGain(state.gainReductionDb) * makeup;
					buffer[frame * 2] *= gain;
					buffer[frame * 2 + 1] *= gain;
					if (processor.kind === 'limiter') {
						const ceiling = dbToGain(thresholdDb);
						buffer[frame * 2] = Math.max(-ceiling, Math.min(ceiling, buffer[frame * 2]));
						buffer[frame * 2 + 1] = Math.max(-ceiling, Math.min(ceiling, buffer[frame * 2 + 1]));
					}
				}
				return;
			}
		}
	}
}
