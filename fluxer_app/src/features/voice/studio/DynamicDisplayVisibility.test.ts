// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {dynamicDisplayVisible, NUMERIC_READOUT_INTERVAL_MS, numericReadoutDue} from './DynamicDisplayVisibility';

describe('dynamicDisplayVisible', () => {
	it('runs only when document, viewport and CSS all show it', () => {
		expect(dynamicDisplayVisible({documentHidden: false, intersecting: true, cssVisible: true})).toBe(true);
		expect(dynamicDisplayVisible({documentHidden: true, intersecting: true, cssVisible: true})).toBe(false);
		expect(dynamicDisplayVisible({documentHidden: false, intersecting: false, cssVisible: true})).toBe(false);
		expect(dynamicDisplayVisible({documentHidden: false, intersecting: true, cssVisible: false})).toBe(false);
	});
});

describe('numericReadoutDue (~10 fps numeric text, bars stay display-rate)', () => {
	it('is due immediately, then only every interval', () => {
		expect(NUMERIC_READOUT_INTERVAL_MS).toBe(100);
		expect(numericReadoutDue(0, 1000)).toBe(true);
		expect(numericReadoutDue(1000, 1000)).toBe(false);
		expect(numericReadoutDue(1000, 1099)).toBe(false);
		expect(numericReadoutDue(1000, 1100)).toBe(true);
		expect(numericReadoutDue(1000, 5000)).toBe(true);
	});
});
