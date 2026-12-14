// SPDX-License-Identifier: AGPL-3.0-or-later

import type {KeyCombo} from '@app/features/input/state/InputKeybind';

export type ModifierSide = 'left' | 'right';

const MODIFIER_CODE_PATTERN = /^(?:Control|Shift|Alt|Meta)(Left|Right)$/;

/** Physical side of a modifier code (ControlRight -> 'right'), if any. */
export function modifierSideFromCode(code: string | undefined | null): ModifierSide | undefined {
	const match = code ? MODIFIER_CODE_PATTERN.exec(code) : null;
	return match ? (match[1].toLowerCase() as ModifierSide) : undefined;
}

/**
 * Side restriction of a modifier-only combo. Absent means either side
 * (legacy assignments keep that behaviour); bothSides means both.
 */
export function comboModifierSide(
	combo: Pick<KeyCombo, 'modifierOnly' | 'bothSides' | 'modifierSide'>,
): ModifierSide | undefined {
	if (!combo.modifierOnly || combo.bothSides) return undefined;
	return combo.modifierSide;
}

/**
 * Default push-to-talk assignment. Windows ships right Ctrl only
 * (left Ctrl stays free for shortcuts); other platforms ship
 * unassigned. Applied only where no user choice is recorded: a
 * custom assignment or a recorded clear (disable marker) wins.
 */
export function pushToTalkDefaultCombo(isWindows: boolean): KeyCombo {
	if (!isWindows) return {key: '', enabled: true, global: true};
	return {
		key: 'Control',
		code: 'ControlRight',
		ctrlOrMeta: true,
		modifierOnly: true,
		modifierSide: 'right',
		enabled: true,
		global: true,
	};
}

export function isKeybindModifierKey(key: string | undefined | null): boolean {
	if (!key) return false;
	return key === 'Shift' || key === 'Control' || key === 'Alt' || key === 'AltGraph' || key === 'Meta';
}

export function combosLooseEqual(a: KeyCombo | null | undefined, b: KeyCombo | null | undefined): boolean {
	if (!a && !b) return true;
	if (!a || !b) return false;
	if ((a.key ?? '') !== (b.key ?? '')) return false;
	if ((a.code ?? '') !== (b.code ?? '')) return false;
	if (!!a.ctrlOrMeta !== !!b.ctrlOrMeta) return false;
	if (!!a.ctrl !== !!b.ctrl) return false;
	if (!!a.alt !== !!b.alt) return false;
	if (!!a.shift !== !!b.shift) return false;
	if (!!a.meta !== !!b.meta) return false;
	if (!!a.modifierOnly !== !!b.modifierOnly) return false;
	if (!!a.bothSides !== !!b.bothSides) return false;
	if ((a.modifierSide ?? null) !== (b.modifierSide ?? null)) return false;
	if ((a.mouseButton ?? null) !== (b.mouseButton ?? null)) return false;
	if ((a.gamepadButton ?? null) !== (b.gamepadButton ?? null)) return false;
	return true;
}
