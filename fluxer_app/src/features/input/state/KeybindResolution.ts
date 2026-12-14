// SPDX-License-Identifier: AGPL-3.0-or-later

import type {CustomKeybindEntry, KeybindCommand, KeybindConfig, KeyCombo} from '@app/features/input/state/InputKeybind';
import {resolveKeybindCommand} from '@app/features/input/state/input_keybind/KeybindCommands';

export const keyComboHasTriggerInput = (combo: KeyCombo): boolean =>
	(combo.key ?? '') !== '' || (combo.code ?? '') !== '' || combo.mouseButton != null || combo.gamepadButton != null;

export const isBuiltinDisableMarker = (entry: CustomKeybindEntry): boolean =>
	entry.action != null && entry.combo.enabled === false;

export const isActiveCustomKeybind = (entry: CustomKeybindEntry): boolean =>
	entry.action != null && entry.enabled && !isBuiltinDisableMarker(entry) && keyComboHasTriggerInput(entry.combo);

export function getSuppressedBuiltinActions(customs: ReadonlyArray<CustomKeybindEntry>): Set<KeybindCommand> {
	const actions = new Set<KeybindCommand>();
	for (const entry of customs) {
		// Any recorded entry for an action is a user choice (custom
		// assignment, disabled/empty row, or recorded clear) and
		// suppresses the default assignment for that action.
		const action = resolveKeybindCommand(entry.action);
		if (action !== null) actions.add(action);
	}
	return actions;
}

export function getActiveCombosForResolvedAction(
	fallback: KeybindConfig | null,
	customBindings: ReadonlyArray<CustomKeybindEntry>,
): Array<KeyCombo> {
	const active = customBindings.filter(isActiveCustomKeybind);
	if (active.length > 0) return active.map((entry) => entry.combo);
	if (customBindings.length > 0) return [];
	if (fallback && !fallback.informationalOnly && keyComboHasTriggerInput(fallback.combo)) return [fallback.combo];
	return [];
}

function triggerIdentity(combo: KeyCombo): string | null {
	if (combo.mouseButton != null) return `mouse:${combo.mouseButton}`;
	if (combo.gamepadButton != null) return `gamepad:${combo.gamepadButton}`;
	const code = (combo.code ?? '').trim();
	if (/^Key[A-Z]$/.test(code)) return `key:${code.slice(3).toLowerCase()}`;
	if (/^Digit[0-9]$/.test(code)) return `key:${code.slice(5)}`;
	const key = (combo.key ?? '').trim();
	if (key) return `key:${key.length === 1 ? key.toLowerCase() : key}`;
	if (code) return `code:${code}`;
	return null;
}

type ModifierKindName = 'ctrl' | 'alt' | 'shift' | 'meta';

function modifierKindsOf(combo: KeyCombo): Array<ModifierKindName> {
	const kinds: Array<ModifierKindName> = [];
	if (combo.ctrl || combo.ctrlOrMeta) kinds.push('ctrl');
	if (combo.alt) kinds.push('alt');
	if (combo.shift) kinds.push('shift');
	if (combo.meta || combo.ctrlOrMeta) kinds.push('meta');
	return kinds;
}

/**
 * Modifier-only combos conflict when they share a modifier kind and
 * their sides overlap: left-only vs right-only never conflict, an
 * either-side (legacy) or both-sides combo conflicts with both.
 */
function modifierOnlyCombosConflict(a: KeyCombo, b: KeyCombo): boolean {
	const aKinds = modifierKindsOf(a);
	const bKinds = modifierKindsOf(b);
	// ctrlOrMeta records both ctrl and meta; a plain ctrl/meta combo
	// still overlaps it on the platform where it resolves that way.
	if (!aKinds.some((kind) => bKinds.includes(kind))) return false;
	if (a.bothSides || b.bothSides) return true;
	const aSide = a.modifierSide;
	const bSide = b.modifierSide;
	return aSide === undefined || bSide === undefined || aSide === bSide;
}

function modifiersConflict(a: KeyCombo, b: KeyCombo): boolean {
	if (!!a.alt !== !!b.alt || !!a.shift !== !!b.shift) return false;
	if (!!a.modifierOnly !== !!b.modifierOnly || !!a.bothSides !== !!b.bothSides) return false;
	const aPrimary = a.ctrlOrMeta ? 'ctrlOrMeta' : a.ctrl && a.meta ? 'ctrl+meta' : a.ctrl ? 'ctrl' : a.meta ? 'meta' : '';
	const bPrimary = b.ctrlOrMeta ? 'ctrlOrMeta' : b.ctrl && b.meta ? 'ctrl+meta' : b.ctrl ? 'ctrl' : b.meta ? 'meta' : '';
	if (aPrimary === bPrimary) return true;
	// CtrlOrMeta resolves to Ctrl or Meta per platform, so warn against either.
	return (
		(aPrimary === 'ctrlOrMeta' && (bPrimary === 'ctrl' || bPrimary === 'meta')) ||
		(bPrimary === 'ctrlOrMeta' && (aPrimary === 'ctrl' || aPrimary === 'meta'))
	);
}

export function keyCombosConflict(a: KeyCombo, b: KeyCombo): boolean {
	if (!keyComboHasTriggerInput(a) || !keyComboHasTriggerInput(b)) return false;
	if (a.modifierOnly && b.modifierOnly) return modifierOnlyCombosConflict(a, b);
	const aTrigger = triggerIdentity(a);
	const bTrigger = triggerIdentity(b);
	return aTrigger !== null && aTrigger === bTrigger && modifiersConflict(a, b);
}

/**
 * Conflict labels for custom assignments. Effective default
 * assignments (push-to-talk right Ctrl on Windows, unless a custom
 * assignment or recorded clear suppresses it) and fixed contextual
 * keys (mixer/drag-and-drop informational rows) are reported too.
 * Pass all custom entries, including disable markers, so suppressed
 * defaults are recognised.
 */
export function findKeybindConflicts(
	customs: ReadonlyArray<CustomKeybindEntry>,
	contextual: ReadonlyArray<KeybindConfig>,
	labelForAction: (action: string | null) => string,
): Map<string, string> {
	const result = new Map<string, string>();
	const active = customs.filter(isActiveCustomKeybind);
	for (const target of active) {
		const other = active.find((entry) => entry.id !== target.id && keyCombosConflict(target.combo, entry.combo));
		if (other) {
			result.set(target.id, labelForAction(other.action));
			continue;
		}
		const fixed = contextual.find((entry) => {
			if (entry.action === target.action || !keyCombosConflict(target.combo, entry.combo)) return false;
			if (entry.informationalOnly) return true;
			if (!keyComboHasTriggerInput(entry.combo)) return false;
			// A default only conflicts while it is effective: any
			// recorded choice for its action suppresses it.
			return !customs.some((custom) => resolveKeybindCommand(custom.action) === entry.action);
		});
		if (fixed) result.set(target.id, fixed.label);
	}
	return result;
}

export function getDisplayKeybindForResolvedAction(
	base: KeybindConfig,
	customBindings: ReadonlyArray<CustomKeybindEntry>,
): KeybindConfig & {combo: KeyCombo} {
	const firstCustom = customBindings.find(isActiveCustomKeybind);
	if (firstCustom) return {...base, combo: firstCustom.combo};
	if (customBindings.length > 0) return {...base, combo: {key: ''}};
	return {...base};
}
