// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {
	clampMixerHeight,
	historyCoalesceKey,
	insertSlotDisplayCount,
	moveInsert,
	occupiedInsertCount,
	placeInsertAt,
	removeInsertAt,
	mixerPanelMaxHeightPx,
	mixerPanelMinHeightPx,
	ProfileHistory,
	sendSlotDisplayCount,
	shouldRecordHistory,
} from './MixerHistory';

describe('ProfileHistory (cap 50, undo/redo reversibility)', () => {
	it('undoes and redoes whole-profile snapshots', () => {
		const history = new ProfileHistory<string>();
		history.push('a');
		history.push('b');
		expect(history.undo('c')).toBe('b');
		expect(history.undo('b')).toBe('a');
		expect(history.undo('a')).toBeNull();
		expect(history.redo('a')).toBe('b');
		expect(history.canRedo).toBe(true);
	});

	it('a new edit clears redo, and the cap drops the oldest step', () => {
		const history = new ProfileHistory<number>(3);
		for (const value of [0, 1, 2, 3]) history.push(value);
		expect(history.undo(4)).toBe(3);
		expect(history.undo(3)).toBe(2);
		expect(history.undo(2)).toBe(1);
		expect(history.undo(1)).toBeNull();
		history.push(9);
		expect(history.canRedo).toBe(false);
	});

	it('clear() drops stale snapshots after a profile reload', () => {
		const history = new ProfileHistory<string>();
		history.push('old');
		history.clear();
		expect(history.canUndo).toBe(false);
		expect(history.undo('new')).toBeNull();
	});
});

describe('history coalescing (800ms, same field only)', () => {
	it('keys edits by their first differing field', () => {
		const prev = {strips: [{gainDb: 0, pan: 0}], settings: {mixerBottomCollapsed: true}};
		expect(historyCoalesceKey(prev, structuredClone(prev))).toBeNull();
		expect(
			historyCoalesceKey(prev, {strips: [{gainDb: -3, pan: 0}], settings: prev.settings}),
		).toBe('strips.0.gainDb');
		expect(
			historyCoalesceKey(prev, {strips: prev.strips, settings: {mixerBottomCollapsed: false}}),
		).toBe('settings.mixerBottomCollapsed');
	});

	it('coalesces a continuous drag but never merges discrete ops', () => {
		const base = {key: 'strips.0.gainDb', lastKey: 'strips.0.gainDb', lastAtMs: 1000};
		expect(shouldRecordHistory({...base, immediate: false, nowMs: 1500})).toBe(false);
		expect(shouldRecordHistory({...base, immediate: false, nowMs: 1801})).toBe(true);
		// Different control inside the gap: its own undo step.
		expect(
			shouldRecordHistory({...base, immediate: false, key: 'strips.0.pan', nowMs: 1100}),
		).toBe(true);
		// Discrete op (insert remove, track off, …): always recorded.
		expect(shouldRecordHistory({...base, immediate: true, nowMs: 1100})).toBe(true);
		// No-op edit: never recorded (redo stays intact).
		expect(shouldRecordHistory({...base, immediate: true, key: null, nowMs: 1100})).toBe(false);
	});
});

describe('insert/send slot counts (A-J visible, capacity 16, scroll 11+)', () => {
	it('always leaves one empty insert well until capacity', () => {
		expect(insertSlotDisplayCount(0)).toBe(10);
		expect(insertSlotDisplayCount(9)).toBe(10);
		expect(insertSlotDisplayCount(10)).toBe(11);
		expect(insertSlotDisplayCount(15)).toBe(16);
		expect(insertSlotDisplayCount(16)).toBe(16);
	});

	it('pads sends per strip in banks of five', () => {
		expect(sendSlotDisplayCount(0)).toBe(10);
		expect(sendSlotDisplayCount(4)).toBe(10);
		expect(sendSlotDisplayCount(5)).toBe(10);
		expect(sendSlotDisplayCount(12)).toBe(15);
	});
});

describe('mixer panel height limit min(1600, 85vh, 100vh-96)', () => {
	it('clamps resize/load values to the viewport limit', () => {
		expect(mixerPanelMaxHeightPx(2000)).toBe(1600);
		expect(mixerPanelMaxHeightPx(1000)).toBe(850);
		expect(mixerPanelMaxHeightPx(500)).toBe(404);
		expect(clampMixerHeight(1600, 1000)).toBe(850);
		// Floor is 80px: a quarter of the former 320px minimum.
		expect(clampMixerHeight(100, 1000)).toBe(100);
		expect(clampMixerHeight(40, 1000)).toBe(80);
		expect(mixerPanelMinHeightPx(1000)).toBe(80);
		// Short viewport: the maximum still reserves 96px above.
		expect(clampMixerHeight(320, 400)).toBe(304);
		expect(clampMixerHeight(Number.NaN, 1000)).toBe(80);
	});
});

describe('insert positions are positional (never compact to top)', () => {
	const empty = () => ({empty: true, name: ''});
	it('placing at J pads empty wells A-I and stays at J', () => {
		const slots: Array<{empty?: boolean; name: string}> = [];
		expect(placeInsertAt(slots, 9, {name: 'EQ'}, empty)).toBe(true);
		expect(slots).toHaveLength(10);
		expect(slots[9]?.name).toBe('EQ');
		expect(occupiedInsertCount(slots)).toBe(1);
		placeInsertAt(slots, 0, {name: 'Gate'}, empty);
		expect(slots[0]?.name).toBe('Gate');
		expect(slots[9]?.name).toBe('EQ');
	});
	it('inserting into an occupied slot at capacity length never drops the last plug-in', () => {
		// Master chain (capacity 5): empty well + 4 occupied spans the
		// whole array; Alt-drag copy onto B must consume the well,
		// not truncate D off the end.
		const slots: Array<{empty?: boolean; name: string}> = [
			{empty: true, name: ''},
			{name: 'A'},
			{name: 'B'},
			{name: 'C'},
			{name: 'D'},
		];
		expect(placeInsertAt(slots, 2, {name: 'X'}, empty, 5)).toBe(true);
		expect(slots.map((slot) => slot.name)).toEqual(['A', 'X', 'B', 'C', 'D']);
	});
	it('de-insert leaves the well; reorder swaps with empty wells', () => {
		const slots: Array<{empty?: boolean; name: string}> = [];
		placeInsertAt(slots, 2, {name: 'Comp'}, empty);
		moveInsert(slots, 2, 5, empty);
		expect(slots[5]?.name).toBe('Comp');
		expect(slots[2]?.empty).toBe(true);
		removeInsertAt(slots, 5, empty);
		expect(slots).toHaveLength(0);
	});
});
