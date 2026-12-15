// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {
	freezeDisplayedInserts,
	isInsertFreezeActive,
	registerInsertedSlotWhileFrozen,
	removeFreezeEntry,
	toggleDisplayedInsertFreeze,
	toggleInsertEnabledWithFreeze,
	transferFreezeEntry,
	unfreezeDisplayedInserts,
	type FreezeSlotLike,
} from './MixerFreeze';

const slot = (id: string, enabled: boolean): FreezeSlotLike => ({id, enabled});

describe('insert freeze reversibility', () => {
	it('freeze then unfreeze restores every displayed slot exactly', () => {
		const slots = [slot('a', true), slot('b', false), slot('c', true)];
		const frozen = freezeDisplayedInserts(slots, null);
		expect(slots.map((s) => s.enabled)).toEqual([false, false, false]);
		expect(frozen).toEqual({a: true, b: false, c: true});
		const remaining = unfreezeDisplayedInserts(slots, frozen);
		expect(slots.map((s) => s.enabled)).toEqual([true, false, true]);
		expect(remaining).toBeNull();
	});

	it('unfreeze never discards hidden entries', () => {
		const slots = [slot('a', false), slot('b', false)];
		const snapshot = {a: true, b: false, 'hidden-track': true, 'master-legacy': true};
		const remaining = unfreezeDisplayedInserts(slots, snapshot);
		expect(slots.map((s) => s.enabled)).toEqual([true, false]);
		expect(remaining).toEqual({'hidden-track': true, 'master-legacy': true});
	});

	it('freeze merges over hidden entries instead of replacing them', () => {
		const slots = [slot('a', true)];
		const frozen = freezeDisplayedInserts(slots, {'hidden-track': false});
		expect(frozen).toEqual({'hidden-track': false, a: true});
	});

	it('hidden-only snapshot is not an active freeze and toggle freezes displayed', () => {
		const slots = [slot('a', true)];
		expect(isInsertFreezeActive({'hidden-track': true}, slots)).toBe(false);
		const frozen = toggleDisplayedInsertFreeze(slots, {'hidden-track': true});
		expect(slots[0].enabled).toBe(false);
		expect(frozen).toEqual({'hidden-track': true, a: true});
		const remaining = toggleDisplayedInsertFreeze(slots, frozen);
		expect(slots[0].enabled).toBe(true);
		expect(remaining).toEqual({'hidden-track': true});
	});

	it('re-freeze after unfreeze snapshots the then-current state', () => {
		const slots = [slot('a', true), slot('b', true)];
		let snapshot = toggleDisplayedInsertFreeze(slots, null);
		snapshot = toggleDisplayedInsertFreeze(slots, snapshot);
		expect(snapshot).toBeNull();
		slots[1].enabled = false;
		snapshot = toggleDisplayedInsertFreeze(slots, snapshot);
		expect(snapshot).toEqual({a: true, b: false});
		snapshot = toggleDisplayedInsertFreeze(slots, snapshot);
		expect(slots.map((s) => s.enabled)).toEqual([true, false]);
		expect(snapshot).toBeNull();
	});

	it('snapshot survives a save/restart round-trip and still unfreezes', () => {
		const slots = [slot('a', true), slot('b', false)];
		const frozen = freezeDisplayedInserts(slots, null);
		// Persisted profile: slots disabled + snapshot, JSON round-trip.
		const persisted = JSON.parse(JSON.stringify({slots, frozen})) as {
			slots: Array<FreezeSlotLike>;
			frozen: Record<string, boolean>;
		};
		expect(isInsertFreezeActive(persisted.frozen, persisted.slots)).toBe(true);
		const remaining = unfreezeDisplayedInserts(persisted.slots, persisted.frozen);
		expect(persisted.slots.map((s) => s.enabled)).toEqual([true, false]);
		expect(remaining).toBeNull();
	});

	it('slot inserted while frozen stays silent and unfreezes to its intent', () => {
		const slots = [slot('a', true)];
		let snapshot: Record<string, boolean> | null = freezeDisplayedInserts(slots, null);
		const inserted = slot('new', true);
		snapshot = registerInsertedSlotWhileFrozen(inserted, snapshot, true) as Record<string, boolean>;
		expect(inserted.enabled).toBe(false);
		expect(snapshot).toEqual({a: true, new: true});
		const remaining = unfreezeDisplayedInserts([...slots, inserted], snapshot);
		expect(inserted.enabled).toBe(true);
		expect(remaining).toBeNull();
	});

	it('toggling a frozen slot edits intent, not the live state', () => {
		const frozenSlot = slot('a', false);
		let snapshot = toggleInsertEnabledWithFreeze(frozenSlot, {a: true});
		expect(frozenSlot.enabled).toBe(false);
		expect(snapshot).toEqual({a: false});
		snapshot = toggleInsertEnabledWithFreeze(frozenSlot, snapshot);
		expect(snapshot).toEqual({a: true});
		const live = slot('b', true);
		expect(toggleInsertEnabledWithFreeze(live, null)).toBeNull();
		expect(live.enabled).toBe(false);
	});

	it('replacing a frozen slot transfers its entry to the new id', () => {
		const replacement = slot('new', false);
		const snapshot = transferFreezeEntry('old', replacement, {old: true, hidden: true});
		expect(snapshot).toEqual({hidden: true, new: true});
		expect(replacement.enabled).toBe(false);
		const remaining = unfreezeDisplayedInserts([replacement], snapshot);
		expect(replacement.enabled).toBe(true);
		expect(remaining).toEqual({hidden: true});
	});

	it('removing a slot drops only its entry', () => {
		expect(removeFreezeEntry('a', {a: true, b: false})).toEqual({b: false});
		expect(removeFreezeEntry('a', {a: true})).toBeNull();
		expect(removeFreezeEntry('missing', {a: true})).toEqual({a: true});
	});

	it('empty wells are never frozen or restored', () => {
		const slots: Array<FreezeSlotLike> = [slot('a', true), {id: 'empty-1', enabled: false, empty: true}];
		const frozen = freezeDisplayedInserts(slots, null);
		expect(frozen).toEqual({a: true});
		expect(isInsertFreezeActive(frozen, slots)).toBe(true);
	});
});
