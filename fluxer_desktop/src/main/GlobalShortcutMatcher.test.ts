// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	bindingFromCombo,
	GlobalShortcutMatcher,
	ShortcutPressPolicy,
	type HookKeyEvent,
} from '@electron/main/GlobalShortcutMatcher';
import {describe, expect, it} from 'vitest';

const rightCtrlCombo = {
	key: 'Control',
	code: 'ControlRight',
	ctrl: true,
	alt: false,
	shift: false,
	meta: false,
	modifierOnly: true,
	modifierSide: 'right' as const,
};

const ctrlEvent = (type: 'keydown' | 'keyup', code: 'ControlLeft' | 'ControlRight'): HookKeyEvent => ({
	type,
	code,
	key: code,
	rawKeycode: code === 'ControlRight' ? 0xe01d : 0x1d,
	ctrlKey: type === 'keydown',
	altKey: false,
	shiftKey: false,
	metaKey: false,
});

describe('global shortcut matcher modifier side', () => {
	it('presses on right Ctrl and releases on its keyup', () => {
		const matcher = new GlobalShortcutMatcher();
		const binding = bindingFromCombo('default:voice_push_to_talk', 'voice_push_to_talk', rightCtrlCombo);
		expect(binding).not.toBeNull();
		matcher.setBindings([binding!]);
		expect(matcher.handleKey(ctrlEvent('keydown', 'ControlRight'), ShortcutPressPolicy.PRESS_AND_RELEASE)).toEqual([
			{sourceId: 'default:voice_push_to_talk', action: 'voice_push_to_talk', phase: 'press'},
		]);
		expect(matcher.handleKey(ctrlEvent('keyup', 'ControlRight'), ShortcutPressPolicy.PRESS_AND_RELEASE)).toEqual([
			{sourceId: 'default:voice_push_to_talk', action: 'voice_push_to_talk', phase: 'release'},
		]);
	});

	it('never presses on left Ctrl, and left release does not end a right hold', () => {
		const matcher = new GlobalShortcutMatcher();
		const binding = bindingFromCombo('default:voice_push_to_talk', 'voice_push_to_talk', rightCtrlCombo);
		matcher.setBindings([binding!]);
		expect(matcher.handleKey(ctrlEvent('keydown', 'ControlLeft'), ShortcutPressPolicy.PRESS_AND_RELEASE)).toEqual([]);
		expect(matcher.handleKey(ctrlEvent('keyup', 'ControlLeft'), ShortcutPressPolicy.PRESS_AND_RELEASE)).toEqual([]);
		matcher.handleKey(ctrlEvent('keydown', 'ControlRight'), ShortcutPressPolicy.PRESS_AND_RELEASE);
		matcher.handleKey(ctrlEvent('keydown', 'ControlLeft'), ShortcutPressPolicy.PRESS_AND_RELEASE);
		// Releasing left while right stays held (ctrl flag still set
		// in the real hook stream) must not release PTT.
		const leftUp = {...ctrlEvent('keyup', 'ControlLeft'), ctrlKey: true};
		expect(matcher.handleKey(leftUp, ShortcutPressPolicy.PRESS_AND_RELEASE)).toEqual([]);
		expect(matcher.handleKey(ctrlEvent('keyup', 'ControlRight'), ShortcutPressPolicy.PRESS_AND_RELEASE)).toEqual([
			{sourceId: 'default:voice_push_to_talk', action: 'voice_push_to_talk', phase: 'release'},
		]);
	});

	it('legacy either-side modifier-only still matches both sides', () => {
		const matcher = new GlobalShortcutMatcher();
		const binding = bindingFromCombo('custom:1', 'voice_push_to_talk', {
			...rightCtrlCombo,
			modifierSide: undefined,
		});
		matcher.setBindings([binding!]);
		expect(matcher.handleKey(ctrlEvent('keydown', 'ControlLeft'), ShortcutPressPolicy.PRESS_AND_RELEASE)).toEqual([
			{sourceId: 'custom:1', action: 'voice_push_to_talk', phase: 'press'},
		]);
	});
});
