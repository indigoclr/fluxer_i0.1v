// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Insert freeze model (maintained feature, §0.5).
 *
 * Freeze is one snapshot over the displayed chains
 * (fixed / additional / Bus1): freezing records each displayed
 * slot's enabled state and disables it; unfreezing restores
 * exactly those slots. The snapshot lives in the profile
 * (`mixerFrozenInsertEnabled`), so freeze survives save and
 * restart, and every operation here is reversible:
 *
 * - Entries for slots outside the displayed chains (hidden
 *   legacy tracks / Master inserts) are never discarded by
 *   freeze or unfreeze. Unfreezing removes only the displayed
 *   entries it restored; the snapshot becomes null only when
 *   nothing remains.
 * - A slot inserted / duplicated / copied while frozen keeps
 *   its intended enabled state in the snapshot and stays
 *   disabled until unfreeze, so a frozen chain cannot start
 *   sounding through a new slot.
 * - Toggling a frozen slot's active state edits the snapshot
 *   intent instead of enabling the slot behind the freeze.
 * - Replacing a frozen slot transfers its snapshot entry to
 *   the new slot id; removing a slot drops only its entry
 *   (mixer undo restores the whole profile, snapshot included).
 */

export interface FreezeSlotLike {
	id: string;
	enabled: boolean;
	empty?: boolean;
}

export type FreezeSnapshot = Record<string, boolean> | null | undefined;

function isFreezable(slot: FreezeSlotLike): boolean {
	return slot.empty !== true;
}

/** True when at least one displayed slot has a freeze entry. */
export function isInsertFreezeActive(
	snapshot: FreezeSnapshot,
	displayedSlots: ReadonlyArray<FreezeSlotLike>,
): boolean {
	if (snapshot == null) return false;
	return displayedSlots.some((slot) => isFreezable(slot) && typeof snapshot[slot.id] === 'boolean');
}

/**
 * Freeze the displayed slots: merge their current enabled
 * state into the snapshot (hidden entries preserved) and
 * disable them. Returns the new snapshot.
 */
export function freezeDisplayedInserts(
	slots: ReadonlyArray<FreezeSlotLike>,
	snapshot: FreezeSnapshot,
): Record<string, boolean> {
	const next: Record<string, boolean> = {...(snapshot ?? {})};
	for (const slot of slots) {
		if (!isFreezable(slot)) continue;
		// A slot already frozen keeps its original intent; never
		// overwrite it with the frozen (disabled) state.
		if (typeof next[slot.id] !== 'boolean') next[slot.id] = slot.enabled;
		slot.enabled = false;
	}
	return next;
}

/**
 * Unfreeze the displayed slots: restore each slot that has a
 * snapshot entry, remove only those entries, and keep every
 * other entry. Slots without an entry (added outside a
 * freeze) keep their current state. Returns the remaining
 * snapshot, or null when nothing remains.
 */
export function unfreezeDisplayedInserts(
	slots: ReadonlyArray<FreezeSlotLike>,
	snapshot: FreezeSnapshot,
): Record<string, boolean> | null {
	if (snapshot == null) return null;
	const next: Record<string, boolean> = {...snapshot};
	for (const slot of slots) {
		if (!isFreezable(slot)) continue;
		const saved = next[slot.id];
		if (typeof saved === 'boolean') {
			slot.enabled = saved;
			delete next[slot.id];
		}
	}
	return Object.keys(next).length === 0 ? null : next;
}

/** Toggle freeze over the displayed slots. Returns the new snapshot. */
export function toggleDisplayedInsertFreeze(
	slots: ReadonlyArray<FreezeSlotLike>,
	snapshot: FreezeSnapshot,
): Record<string, boolean> | null {
	return isInsertFreezeActive(snapshot, slots)
		? unfreezeDisplayedInserts(slots, snapshot)
		: freezeDisplayedInserts(slots, snapshot);
}

/**
 * Register a slot that enters a chain while freeze is active
 * (insert / duplicate / copy): record its intended enabled
 * state and keep it disabled until unfreeze. No-op when
 * freeze is not active. Returns the snapshot to store.
 */
export function registerInsertedSlotWhileFrozen(
	slot: FreezeSlotLike,
	snapshot: FreezeSnapshot,
	freezeActive: boolean,
): FreezeSnapshot {
	if (!freezeActive || snapshot == null || !isFreezable(slot)) return snapshot;
	const next = {...snapshot, [slot.id]: slot.enabled};
	slot.enabled = false;
	return next;
}

/**
 * Toggle a slot's active state. While the slot is frozen the
 * toggle edits the snapshot intent and the slot stays
 * disabled; otherwise the slot itself flips. Returns the
 * snapshot to store.
 */
export function toggleInsertEnabledWithFreeze(
	slot: FreezeSlotLike,
	snapshot: FreezeSnapshot,
): FreezeSnapshot {
	if (snapshot != null && typeof snapshot[slot.id] === 'boolean') {
		return {...snapshot, [slot.id]: !snapshot[slot.id]};
	}
	slot.enabled = !slot.enabled;
	return snapshot;
}

/**
 * Transfer a freeze entry from a replaced slot to its
 * replacement, so unfreeze restores the replacement's
 * intended state instead of leaving it disabled forever.
 */
export function transferFreezeEntry(
	fromSlotId: string,
	toSlot: FreezeSlotLike,
	snapshot: FreezeSnapshot,
): FreezeSnapshot {
	if (snapshot == null || typeof snapshot[fromSlotId] !== 'boolean') return snapshot;
	const next = {...snapshot};
	next[toSlot.id] = next[fromSlotId];
	delete next[fromSlotId];
	toSlot.enabled = false;
	return next;
}

/** Drop only the removed slot's freeze entry. */
export function removeFreezeEntry(
	slotId: string,
	snapshot: FreezeSnapshot,
): Record<string, boolean> | null {
	if (snapshot == null || typeof snapshot[slotId] !== 'boolean') {
		return snapshot ?? null;
	}
	const next = {...snapshot};
	delete next[slotId];
	return Object.keys(next).length === 0 ? null : next;
}
