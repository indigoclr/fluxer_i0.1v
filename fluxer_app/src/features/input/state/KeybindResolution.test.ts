// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import type {CustomKeybindEntry, KeybindConfig} from './InputKeybind';
import {pushToTalkDefaultCombo} from '@app/features/input/utils/KeybindComboUtils';
import {findKeybindConflicts, getActiveCombosForResolvedAction, keyCombosConflict} from './KeybindResolution';

const entry = (id: string, action: string, combo: CustomKeybindEntry['combo']): CustomKeybindEntry => ({
	id,
	action,
	combo,
	enabled: true,
});

const catalogEntry = (overrides: Partial<KeybindConfig>): KeybindConfig => ({
	action: 'studio_toggle_mixer',
	label: 'Mixer',
	combo: {key: ''},
	section: 'studio',
	...overrides,
});

describe('keybind resolution without standard assignments', () => {
	it('starts unassigned and preserves an existing custom assignment', () => {
		expect(getActiveCombosForResolvedAction(catalogEntry({}), [])).toEqual([]);
		const custom = entry('1', 'studio_toggle_mixer', {key: 'm', code: 'KeyM', ctrlOrMeta: true, alt: true});
		expect(getActiveCombosForResolvedAction(catalogEntry({}), [custom])).toEqual([custom.combo]);
	});

	it('detects code/key and CtrlOrMeta conflicts', () => {
		expect(keyCombosConflict({key: 'm', code: 'KeyM', ctrlOrMeta: true}, {key: 'M', ctrl: true})).toBe(true);
		expect(keyCombosConflict({key: 'm', ctrlOrMeta: true}, {key: 'm', ctrlOrMeta: true, shift: true})).toBe(false);
		expect(keyCombosConflict({key: '', mouseButton: 3}, {key: '', mouseButton: 3})).toBe(true);
	});

	it('reports custom-custom and fixed contextual mixer conflicts', () => {
		const customs = [
			entry('1', 'voice_toggle_mute', {key: 'x', ctrlOrMeta: true}),
			entry('2', 'voice_toggle_deafen', {key: '', code: 'KeyX', ctrl: true}),
			entry('3', 'voice_toggle_camera', {key: 'b'}),
		];
		const contextual = [
			catalogEntry({
				action: 'studio_mixer_insert_bypass',
				label: 'ミキサー内: インサートをバイパス',
				combo: {key: 'b'},
				informationalOnly: true,
			}),
		];
		const conflicts = findKeybindConflicts(customs, contextual, (action) => action ?? '(unassigned)');
		expect(conflicts.get('1')).toBe('voice_toggle_deafen');
		expect(conflicts.get('2')).toBe('voice_toggle_mute');
		expect(conflicts.get('3')).toBe('ミキサー内: インサートをバイパス');
	});
});

describe('push-to-talk right Ctrl default resolution', () => {
	const pttDefault = catalogEntry({
		action: 'voice_push_to_talk',
		label: 'Push to talk',
		combo: pushToTalkDefaultCombo(true),
	});

	it('applies where no user choice is recorded', () => {
		expect(getActiveCombosForResolvedAction(pttDefault, [])).toEqual([pttDefault.combo]);
	});

	it('preserves an existing custom assignment', () => {
		const custom = entry('1', 'voice_push_to_talk', {key: 'v', code: 'KeyV'});
		expect(getActiveCombosForResolvedAction(pttDefault, [custom])).toEqual([custom.combo]);
	});

	it('stays unassigned after a recorded clear, disabled or empty row', () => {
		const marker: CustomKeybindEntry = {
			id: 'm',
			action: 'voice_push_to_talk',
			combo: {key: '', enabled: false},
			enabled: false,
		};
		expect(getActiveCombosForResolvedAction(pttDefault, [marker])).toEqual([]);
		const disabled = {...entry('2', 'voice_push_to_talk', {key: 'v', code: 'KeyV'}), enabled: false};
		expect(getActiveCombosForResolvedAction(pttDefault, [disabled])).toEqual([]);
		const empty = entry('3', 'voice_push_to_talk', {key: '', code: ''});
		expect(getActiveCombosForResolvedAction(pttDefault, [empty])).toEqual([]);
	});

	it('distinguishes left and right modifier-only conflicts', () => {
		const right = pushToTalkDefaultCombo(true);
		const left = {...right, code: 'ControlLeft', modifierSide: 'left' as const};
		const either = {...right, modifierSide: undefined};
		const both = {...right, bothSides: true, modifierSide: undefined};
		expect(keyCombosConflict(right, {...right})).toBe(true);
		expect(keyCombosConflict(right, left)).toBe(false);
		expect(keyCombosConflict(right, either)).toBe(true);
		expect(keyCombosConflict(left, either)).toBe(true);
		expect(keyCombosConflict(right, both)).toBe(true);
		const plainCtrlRight = {
			key: 'Control',
			code: 'ControlRight',
			ctrl: true,
			modifierOnly: true,
			modifierSide: 'right' as const,
		};
		expect(keyCombosConflict(right, plainCtrlRight)).toBe(true);
	});

	it('reports conflicts with the effective default only', () => {
		const muteRightCtrl = entry('1', 'voice_toggle_mute', {...pushToTalkDefaultCombo(true)});
		const conflicts = findKeybindConflicts([muteRightCtrl], [pttDefault], (action) => action ?? '(unassigned)');
		expect(conflicts.get('1')).toBe('Push to talk');
		// Once PTT has a recorded choice, the default is suppressed.
		const marker: CustomKeybindEntry = {
			id: 'm',
			action: 'voice_push_to_talk',
			combo: {key: '', enabled: false},
			enabled: false,
		};
		const suppressed = findKeybindConflicts([muteRightCtrl, marker], [pttDefault], (action) => action ?? '(unassigned)');
		expect(suppressed.has('1')).toBe(false);
		// Left Ctrl does not conflict with the right-Ctrl default.
		const muteLeftCtrl = entry('2', 'voice_toggle_mute', {
			...pushToTalkDefaultCombo(true),
			code: 'ControlLeft',
			modifierSide: 'left',
		});
		const leftConflicts = findKeybindConflicts([muteLeftCtrl], [pttDefault], (action) => action ?? '(unassigned)');
		expect(leftConflicts.has('2')).toBe(false);
	});
	it('reports conflicts against hidden-action saved assignments passed in full', () => {
		// The keybinds tab passes every custom entry (disable
		// markers and hidden actions included): a saved legacy
		// track-move assignment still conflicts for real.
		const customs = [
			entry('1', 'voice_toggle_mute', {key: 'x', ctrlOrMeta: true}),
			entry('2', 'studio_mixer_track_move', {key: 'x', ctrl: true}),
			entry('3', 'voice_push_to_talk_priority', {key: 'v'}),
			entry('4', 'voice_push_to_talk', {key: 'v'}),
		];
		const conflicts = findKeybindConflicts(customs, [], (action) => action ?? '(unassigned)');
		expect(conflicts.get('1')).toBe('studio_mixer_track_move');
		expect(conflicts.get('3')).toBe('voice_push_to_talk');
	});
});
