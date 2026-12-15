// SPDX-License-Identifier: AGPL-3.0-or-later

/** Built-in knob numeric display: full value, never truncated
 * to four characters (0.01ms, -∞, +48.0dB all display whole).
 * Milliseconds only; microsecond notation was abolished. */
export function formatKnobValue(p: {
	value: number;
	min: number;
	step: number;
	unit?: string;
	minIsInf?: boolean;
}): string {
	if (p.minIsInf && p.value <= p.min) return '-∞';
	const v = p.value;
	if (p.unit === 'Hz') return v >= 1000 ? `${(v / 1000).toFixed(v >= 10000 ? 1 : 2)}k` : `${Math.round(v)}`;
	// Milliseconds only: 0.01ms must never collapse to 0.0.
	if (p.unit === 'ms') return v < 1 ? v.toFixed(2) : v < 10 ? v.toFixed(1) : `${Math.round(v)}`;
	if (p.unit === 'dB') return `${v > 0 ? '+' : ''}${v.toFixed(1)}`;
	if (p.unit === ':1') return v.toFixed(1);
	if (p.step < 0.1) return v.toFixed(2);
	return Number.isInteger(p.step) ? `${Math.round(v)}` : v.toFixed(1);
}
