// SPDX-License-Identifier: AGPL-3.0-or-later

import defaultsJson from './builtin-defaults.json';
import rangesJson from './builtin-ranges.json';

/**
 * Built-in insert defaults, single renderer copy. The JSON is the
 * shared schema: fluxer_desktop's contract test compares it against
 * DEFAULT_BUILTIN_PARAMS (Types.ts) and the Rust engine's
 * GainParams::default() etc., so the three copies cannot drift.
 */
export type BuiltinInsertKind = 'gate' | 'eq' | 'compressor' | 'gain';

export const BUILTIN_DEFAULTS: Record<BuiltinInsertKind, Record<string, number | boolean>> =
	defaultsJson as Record<BuiltinInsertKind, Record<string, number | boolean>>;

export function builtinInsertDefaults(kind: BuiltinInsertKind): Record<string, number | boolean> {
	return {...BUILTIN_DEFAULTS[kind]};
}

/**
 * Built-in parameter ranges [min, max], single renderer copy.
 * The JSON is the shared schema: fluxer_desktop's contract test
 * compares it against BUILTIN_PARAM_RANGES (Types.ts), and every
 * editor knob/graph clamp reads it, so the editor can never offer
 * a value the profile normalization or the Rust DSP would clamp
 * differently (gate threshold -90 etc.).
 */
export const BUILTIN_RANGES: Record<BuiltinInsertKind, Record<string, readonly [number, number]>> =
	rangesJson as unknown as Record<BuiltinInsertKind, Record<string, readonly [number, number]>>;

export function builtinParamRange(
	kind: BuiltinInsertKind,
	key: string,
): {min: number; max: number; defaultValue: number | undefined} {
	const range = BUILTIN_RANGES[kind][key] ?? [0, 1];
	const fallback = BUILTIN_DEFAULTS[kind][key];
	return {
		min: range[0],
		max: range[1],
		defaultValue: typeof fallback === 'number' ? fallback : undefined,
	};
}
