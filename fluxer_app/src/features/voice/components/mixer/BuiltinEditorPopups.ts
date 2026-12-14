// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Built-in insert editors behave like external VST3 editor popups:
 * each slot owns an independent floating window, several can stay
 * open at once while the mixer remains operable, and clicking an
 * already-open slot brings its window to the front instead of
 * toggling it closed. This module is the pure state machine for
 * those windows so the behavior is unit-testable without a DOM.
 */

export interface BuiltinEditorPopup {
	slotId: string;
	x: number;
	y: number;
	/** Stacking order within the popup layer; higher is in front. */
	z: number;
	compareSnapshot: Record<string, number | boolean> | null;
}

export interface PopupViewport {
	width: number;
	height: number;
	/** Reserved top chrome (Fluxer window bar) popups never invade. */
	minTop: number;
}

export const BUILTIN_EDITOR_WIDTH_PX = 392;
export const BUILTIN_EDITOR_HEIGHT_PX = 540;
/**
 * Dragging may park most of the editor beyond the right/bottom edge,
 * like a native plug-in window. Keep enough of the header visible to
 * grab it again; the initial anchor still places the whole editor
 * inside the viewport.
 */
export const BUILTIN_EDITOR_MIN_VISIBLE_WIDTH_PX = 96;
export const BUILTIN_EDITOR_MIN_VISIBLE_HEIGHT_PX = 48;

const clamp = (value: number, min: number, max: number) =>
	Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min;

export function clampBuiltinEditorPosition(
	position: {x: number; y: number},
	viewport: PopupViewport,
): {x: number; y: number} {
	return {
		x: clamp(position.x, 8, Math.max(8, viewport.width - BUILTIN_EDITOR_MIN_VISIBLE_WIDTH_PX)),
		y: clamp(
			position.y,
			viewport.minTop,
			Math.max(viewport.minTop, viewport.height - BUILTIN_EDITOR_MIN_VISIBLE_HEIGHT_PX),
		),
	};
}

const nextZ = (popups: ReadonlyArray<BuiltinEditorPopup>) =>
	popups.reduce((max, popup) => Math.max(max, popup.z), 0) + 1;

/** Keep z bounded so editor windows stay below menus (z 1200). */
const normalizeZ = (popups: Array<BuiltinEditorPopup>): Array<BuiltinEditorPopup> => {
	if (popups.every((popup) => popup.z <= 40)) return popups;
	const order = [...popups].sort((a, b) => a.z - b.z);
	const rank = new Map(order.map((popup, index) => [popup.slotId, index + 1]));
	return popups.map((popup) => ({...popup, z: rank.get(popup.slotId) ?? popup.z}));
};

/** Open a slot's editor, or bring the existing window to the front. */
export function openBuiltinEditorPopup(
	popups: ReadonlyArray<BuiltinEditorPopup>,
	slotId: string,
	position: {x: number; y: number},
	viewport: PopupViewport,
): Array<BuiltinEditorPopup> {
	const existing = popups.find((popup) => popup.slotId === slotId);
	if (existing != null) {
		if (existing.z === nextZ(popups) - 1) return [...popups];
		const z = nextZ(popups);
		return normalizeZ(popups.map((popup) => (popup.slotId === slotId ? {...popup, z} : popup)));
	}
	return [
		...popups,
		{slotId, ...clampBuiltinEditorPosition(position, viewport), z: nextZ(popups), compareSnapshot: null},
	];
}

export function raiseBuiltinEditorPopup(
	popups: ReadonlyArray<BuiltinEditorPopup>,
	slotId: string,
): Array<BuiltinEditorPopup> {
	const existing = popups.find((popup) => popup.slotId === slotId);
	if (existing == null || existing.z === nextZ(popups) - 1) return [...popups];
	const z = nextZ(popups);
	return normalizeZ(popups.map((popup) => (popup.slotId === slotId ? {...popup, z} : popup)));
}

export function closeBuiltinEditorPopup(
	popups: ReadonlyArray<BuiltinEditorPopup>,
	slotId: string,
): Array<BuiltinEditorPopup> {
	return popups.filter((popup) => popup.slotId !== slotId);
}

export function moveBuiltinEditorPopup(
	popups: ReadonlyArray<BuiltinEditorPopup>,
	slotId: string,
	position: {x: number; y: number},
	viewport: PopupViewport,
): Array<BuiltinEditorPopup> {
	const clamped = clampBuiltinEditorPosition(position, viewport);
	return popups.map((popup) => (popup.slotId === slotId ? {...popup, ...clamped} : popup));
}

/** Drop windows whose slot was removed or replaced by an external plug-in. */
export function pruneBuiltinEditorPopups(
	popups: ReadonlyArray<BuiltinEditorPopup>,
	liveBuiltinSlotIds: ReadonlySet<string>,
): Array<BuiltinEditorPopup> {
	const next = popups.filter((popup) => liveBuiltinSlotIds.has(popup.slotId));
	return next.length === popups.length ? [...popups] : next;
}
