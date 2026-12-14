// SPDX-License-Identifier: AGPL-3.0-or-later

import defaultsJson from './builtin-defaults.json';

/**
 * Built-in insert defaults, single renderer copy. The JSON is the
 * shared schema: fluxer_desktop's contract test compares it against
 * DEFAULT_BUILTIN_PARAMS (Types.ts) and the Rust engine's
 * LimiterParams::default() etc., so the three copies cannot drift
 * (the limiter upward attack/release had already diverged: 50/200
 * in the mixer vs 100/300 in Types/Rust — unified to 100/300).
 */
export type BuiltinInsertKind = 'gate' | 'eq' | 'compressor' | 'limiter' | 'gain';

export const BUILTIN_DEFAULTS: Record<BuiltinInsertKind, Record<string, number | boolean>> =
	defaultsJson as Record<BuiltinInsertKind, Record<string, number | boolean>>;

export function builtinInsertDefaults(kind: BuiltinInsertKind): Record<string, number | boolean> {
	return {...BUILTIN_DEFAULTS[kind]};
}
