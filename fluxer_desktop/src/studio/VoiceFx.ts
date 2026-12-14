// SPDX-License-Identifier: AGPL-3.0-or-later

import type {VoiceFxChain} from './Types';

/**
 * Built-in processing has two layers (2026-12-14, final):
 * - Always-on strip control: only the 0-398% input preamp
 *   (+12.0 dB max, unity 100%; input/bus strips, never master).
 *   It is not an insert and cannot be removed. There is no
 *   output preamp.
 * - Optional built-in inserts, four kinds living in the same insert
 *   chain as VST3 plugins at any position (see BuiltinPluginKind in
 *   Types.ts): EQ (3 sections, each HP/peaking/LP selectable, default
 *   HP -> peaking -> LP), soft-knee compressor, upward-compression
 *   limiter (below-threshold signal raised without raising peaks; max
 *   boost 0 dB = protective limiter only) and gate (threshold /
 *   attack / hold / release / range; existing profiles migrate their
 *   former strip gate to a gate insert at the chain end, new profiles
 *   start with no gate). They are direct DSP nodes, not VST3 modules:
 *   no plugin file, scan, helper process, classId, editor or crash
 *   blacklist, and zero added latency.
 * Anything beyond those belongs in the user's VST3 chain. No noise
 * suppression is ever applied here.
 */

// Built-in insert model (defaults, normalization, EQ response curve)
// lives in Types.ts next to the slot schema; re-exported here so UI code
// has one import site for built-in processing.
export {
	BUILTIN_PLUGIN_DEFS,
	createBuiltinSlot,
	DEFAULT_BUILTIN_PARAMS,
	eqResponseDb,
	isBuiltinPluginKind,
	isBuiltinSlot,
	normalizeBuiltinParams,
	type BuiltinPluginDef,
	type BuiltinPluginKind,
	type BuiltinPluginParams,
} from './Types';

export interface GateParams {
	readonly thresholdDb: number;
	readonly attackMs: number;
	readonly holdMs: number;
	readonly releaseMs: number;
}

export const DEFAULT_GATE_PARAMS: GateParams = {
	thresholdDb: -45,
	attackMs: 2,
	holdMs: 100,
	releaseMs: 150,
};

function param(chain: VoiceFxChain, key: string, fallback: number): number {
	const gate = chain.processors?.find((processor) => processor.kind === 'gate');
	const value = gate?.params[key];
	return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function gateParamsFromChain(chain: VoiceFxChain): GateParams {
	return {
		thresholdDb: param(chain, 'thresholdDb', DEFAULT_GATE_PARAMS.thresholdDb),
		attackMs: param(chain, 'attackMs', DEFAULT_GATE_PARAMS.attackMs),
		holdMs: param(chain, 'holdMs', DEFAULT_GATE_PARAMS.holdMs),
		releaseMs: param(chain, 'releaseMs', DEFAULT_GATE_PARAMS.releaseMs),
	};
}

export class GateProcessor {
	private envelope = 0;
	private holdFramesRemaining = 0;
	private gain = 0;

	constructor(private readonly sampleRate = 48000) {}

	process(chain: VoiceFxChain, interleavedStereo: Float32Array): Float32Array {
		const output = new Float32Array(interleavedStereo);
		const gate = chain.processors?.find((processor) => processor.kind === 'gate');
		if (chain.bypassed || gate == null || !gate.enabled) {
			return output;
		}
		const params = gateParamsFromChain(chain);
		const threshold = 10 ** (params.thresholdDb / 20);
		const attackCoeff = 1 - Math.exp(-1 / Math.max(1, (params.attackMs / 1000) * this.sampleRate));
		const releaseCoeff = 1 - Math.exp(-1 / Math.max(1, (params.releaseMs / 1000) * this.sampleRate));
		const holdFrames = Math.round((params.holdMs / 1000) * this.sampleRate);
		const dryWet = Math.min(1, Math.max(0, chain.dryWet));

		for (let i = 0; i + 1 < output.length; i += 2) {
			const left = output[i]!;
			const right = output[i + 1]!;
			const level = Math.max(Math.abs(left), Math.abs(right));
			this.envelope = Math.max(level, this.envelope * 0.9995);
			if (this.envelope >= threshold) {
				this.holdFramesRemaining = holdFrames;
			}
			const target = this.holdFramesRemaining > 0 ? 1 : 0;
			if (this.holdFramesRemaining > 0) {
				this.holdFramesRemaining -= 1;
			}
			const coeff = target > this.gain ? attackCoeff : releaseCoeff;
			this.gain += (target - this.gain) * coeff;
			const wet = this.gain;
			output[i] = left * (1 - dryWet + dryWet * wet);
			output[i + 1] = right * (1 - dryWet + dryWet * wet);
		}
		return output;
	}
}
