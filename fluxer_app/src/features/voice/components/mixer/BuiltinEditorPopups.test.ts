// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {
	closeBuiltinEditorPopup,
	moveBuiltinEditorPopup,
	openBuiltinEditorPopup,
	pruneBuiltinEditorPopups,
	raiseBuiltinEditorPopup,
} from './BuiltinEditorPopups';

const viewport = {width: 1280, height: 800, minTop: 40};

describe('built-in editor popups (external-editor behavior)', () => {
	it('keeps several slot windows open at once', () => {
		let popups = openBuiltinEditorPopup([], 'eq-1', {x: 100, y: 100}, viewport);
		popups = openBuiltinEditorPopup(popups, 'comp-1', {x: 200, y: 120}, viewport);
		expect(popups.map((popup) => popup.slotId)).toEqual(['eq-1', 'comp-1']);
	});

	it('clicking an open slot brings it to front instead of closing it', () => {
		let popups = openBuiltinEditorPopup([], 'eq-1', {x: 100, y: 100}, viewport);
		popups = openBuiltinEditorPopup(popups, 'comp-1', {x: 200, y: 120}, viewport);
		popups = openBuiltinEditorPopup(popups, 'eq-1', {x: 900, y: 600}, viewport);
		expect(popups).toHaveLength(2);
		const eq = popups.find((popup) => popup.slotId === 'eq-1');
		const comp = popups.find((popup) => popup.slotId === 'comp-1');
		expect(eq?.z).toBeGreaterThan(comp?.z ?? 0);
		// The existing window keeps its position, like a native editor.
		expect(eq).toMatchObject({x: 100, y: 100});
	});

	it('allows parking beyond the right/bottom edge while keeping the header grabbable', () => {
		const popups = openBuiltinEditorPopup([], 'eq-1', {x: 5000, y: -100}, viewport);
		expect(popups[0]?.x).toBe(1280 - 96);
		expect(popups[0]?.y).toBe(40);
		const moved = moveBuiltinEditorPopup(popups, 'eq-1', {x: -50, y: 5000}, viewport);
		expect(moved[0]?.x).toBe(8);
		expect(moved[0]?.y).toBe(800 - 48);
	});

	it('keeps a saved partially off-screen position on reopen', () => {
		const popups = openBuiltinEditorPopup([], 'eq-1', {x: 1100, y: 700}, viewport);
		expect(popups[0]).toMatchObject({x: 1100, y: 700});
	});

	it('raise/close/prune only affect the named window', () => {
		let popups = openBuiltinEditorPopup([], 'eq-1', {x: 100, y: 100}, viewport);
		popups = openBuiltinEditorPopup(popups, 'gate-1', {x: 200, y: 120}, viewport);
		popups = raiseBuiltinEditorPopup(popups, 'eq-1');
		expect(popups.find((popup) => popup.slotId === 'eq-1')?.z).toBeGreaterThan(
			popups.find((popup) => popup.slotId === 'gate-1')?.z ?? 0,
		);
		popups = closeBuiltinEditorPopup(popups, 'eq-1');
		expect(popups.map((popup) => popup.slotId)).toEqual(['gate-1']);
		popups = pruneBuiltinEditorPopups(popups, new Set<string>());
		expect(popups).toEqual([]);
	});
});
