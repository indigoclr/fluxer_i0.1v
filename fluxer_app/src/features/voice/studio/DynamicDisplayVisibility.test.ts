// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {dynamicDisplayVisible} from './DynamicDisplayVisibility';

describe('dynamicDisplayVisible', () => {
	it('runs only when document, viewport and CSS all show it', () => {
		expect(dynamicDisplayVisible({documentHidden: false, intersecting: true, cssVisible: true})).toBe(true);
		expect(dynamicDisplayVisible({documentHidden: true, intersecting: true, cssVisible: true})).toBe(false);
		expect(dynamicDisplayVisible({documentHidden: false, intersecting: false, cssVisible: true})).toBe(false);
		expect(dynamicDisplayVisible({documentHidden: false, intersecting: true, cssVisible: false})).toBe(false);
	});
});
