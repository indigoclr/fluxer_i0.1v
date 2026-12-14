// SPDX-License-Identifier: AGPL-3.0-or-later

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

vi.mock('@lingui/core/macro', () => ({
	msg: (descriptor: {message: string}) => descriptor,
}));

import {pushToTalkDefaultCombo} from '@app/features/input/utils/KeybindComboUtils';
import {formatKeyCombo, formatKeyComboParts} from '@app/features/input/utils/KeybindUtils';
import type {I18n} from '@lingui/core';

// Minimal i18n: Japanese side names like the ja catalog
// ("Right {keyName}" -> "右{keyName}"), English otherwise.
const fakeI18n = {
	_: (descriptor: {message?: string}, values?: Record<string, unknown>) => {
		const message = descriptor.message ?? '';
		if (message === 'Right {keyName}') return `右${values?.keyName}`;
		if (message === 'Left {keyName}') return `左${values?.keyName}`;
		return message;
	},
} as unknown as I18n;

describe('modifier side display names', () => {
	beforeEach(() => {
		vi.stubGlobal('navigator', {platform: 'Win32'});
	});
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('shows the Windows PTT default as 右Ctrl', () => {
		expect(formatKeyCombo(fakeI18n, pushToTalkDefaultCombo(true))).toBe('右Ctrl');
		expect(formatKeyComboParts(fakeI18n, pushToTalkDefaultCombo(true))).toEqual(['右Ctrl']);
	});

	it('shows left and either-side distinctly', () => {
		const right = pushToTalkDefaultCombo(true);
		expect(formatKeyCombo(fakeI18n, {...right, code: 'ControlLeft', modifierSide: 'left'})).toBe('左Ctrl');
		expect(formatKeyCombo(fakeI18n, {...right, modifierSide: undefined})).toBe('Ctrl');
	});
});
