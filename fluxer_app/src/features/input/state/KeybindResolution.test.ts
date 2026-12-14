// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import type {CustomKeybindEntry, KeybindConfig} from './InputKeybind';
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
