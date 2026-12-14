// SPDX-License-Identifier: AGPL-3.0-or-later

import {keyboardEventMatchesCombo} from '@app/features/app/keybindings/KeybindEventUtils';
import {pushToTalkDefaultCombo} from '@app/features/input/utils/KeybindComboUtils';
import {describe, expect, it} from 'vitest';

const ctrlEvent = (code: string) => ({
	key: 'Control',
	code,
	ctrlKey: true,
	altKey: false,
	shiftKey: false,
	metaKey: false,
});

describe('side-specific modifier-only matching', () => {
	it('right Ctrl default matches only the right side', () => {
		const combo = pushToTalkDefaultCombo(true);
		expect(keyboardEventMatchesCombo(combo, ctrlEvent('ControlRight'))).toBe(true);
		expect(keyboardEventMatchesCombo(combo, ctrlEvent('ControlLeft'))).toBe(false);
	});

	it('legacy either-side modifier-only matches both sides', () => {
		const combo = {...pushToTalkDefaultCombo(true), modifierSide: undefined};
		expect(keyboardEventMatchesCombo(combo, ctrlEvent('ControlRight'))).toBe(true);
		expect(keyboardEventMatchesCombo(combo, ctrlEvent('ControlLeft'))).toBe(true);
	});
});
