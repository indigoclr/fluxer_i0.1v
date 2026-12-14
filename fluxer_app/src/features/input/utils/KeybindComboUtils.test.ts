// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	combosLooseEqual,
	comboModifierSide,
	modifierSideFromCode,
	pushToTalkDefaultCombo,
} from '@app/features/input/utils/KeybindComboUtils';
import {describe, expect, it} from 'vitest';

describe('push-to-talk default combo', () => {
	it('defaults to right Ctrl only on Windows', () => {
		expect(pushToTalkDefaultCombo(true)).toEqual({
			key: 'Control',
			code: 'ControlRight',
			ctrlOrMeta: true,
			modifierOnly: true,
			modifierSide: 'right',
			enabled: true,
			global: true,
		});
	});

	it('stays unassigned on other platforms', () => {
		expect(pushToTalkDefaultCombo(false)).toEqual({key: '', enabled: true, global: true});
	});
});

describe('modifier side helpers', () => {
	it('reads the side from physical codes', () => {
		expect(modifierSideFromCode('ControlRight')).toBe('right');
		expect(modifierSideFromCode('ControlLeft')).toBe('left');
		expect(modifierSideFromCode('ShiftRight')).toBe('right');
		expect(modifierSideFromCode('KeyA')).toBeUndefined();
		expect(modifierSideFromCode(undefined)).toBeUndefined();
	});

	it('only applies to single-side modifier-only combos', () => {
		expect(comboModifierSide({modifierOnly: true, modifierSide: 'right'})).toBe('right');
		expect(comboModifierSide({modifierOnly: true, bothSides: true, modifierSide: 'right'})).toBeUndefined();
		expect(comboModifierSide({modifierSide: 'right'})).toBeUndefined();
		expect(comboModifierSide({modifierOnly: true})).toBeUndefined();
	});

	it('distinguishes left and right in loose equality', () => {
		const right = pushToTalkDefaultCombo(true);
		expect(combosLooseEqual(right, {...right})).toBe(true);
		expect(combosLooseEqual(right, {...right, code: 'ControlLeft', modifierSide: 'left'})).toBe(false);
		expect(combosLooseEqual(right, {...right, modifierSide: undefined})).toBe(false);
	});
});
