// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {formatKnobValue} from './BuiltinKnobFormat';

describe('built-in numeric display (Gate 3)', () => {
	it('never truncates 0.01ms, -∞ or +48.0dB', () => {
		expect(formatKnobValue({value: 0.01, min: 0.01, step: 0.01, unit: 'ms'})).toBe('0.01');
		expect(formatKnobValue({value: 1, min: 1, step: 1, unit: 'ms'})).toBe('1.0');
		expect(formatKnobValue({value: -90, min: -90, step: 0.1, unit: 'dB', minIsInf: true})).toBe('-∞');
		expect(formatKnobValue({value: 48, min: -90, step: 0.1, unit: 'dB', minIsInf: true})).toBe('+48.0');
		expect(formatKnobValue({value: -3, min: -24, step: 0.1, unit: 'dB'})).toBe('-3.0');
	});
});
