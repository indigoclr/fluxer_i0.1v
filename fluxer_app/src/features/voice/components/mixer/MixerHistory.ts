// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure mixer reversibility + layout helpers (no React/CSS), shared by
 * the call-view mixer panel and the スタジオ settings tab so both
 * surfaces undo/redo and size identically. Kept dependency-free so the
 * rules are unit-testable without rendering the strips.
 */

/** Reversibility: bounded undo/redo history of whole-profile snapshots.
 *  Every mixer/profile operation (track reorder/off/colour/rename,
 *  insert remove/replace/bypass/deactivate, send remove, routing,
 *  height/bottom fold, settings) goes through edit/update, so one
 *  snapshot history makes all of them undoable/redoable. */
export class ProfileHistory<T> {
	private past: Array<T> = [];
	private future: Array<T> = [];
	constructor(private readonly cap = 50) {}
	push(previous: T): void {
		this.past.push(previous);
		if (this.past.length > this.cap) this.past.shift();
		this.future = [];
	}
	undo(current: T): T | null {
		const prev = this.past.pop();
		if (prev == null) return null;
		this.future.push(current);
		if (this.future.length > this.cap) this.future.shift();
		return prev;
	}
	redo(current: T): T | null {
		const next = this.future.pop();
		if (next == null) return null;
		this.past.push(current);
		if (this.past.length > this.cap) this.past.shift();
		return next;
	}
	/** Drop all snapshots (profile reload: stale snapshots must never
	 *  resurrect a profile that was replaced from outside). */
	clear(): void {
		this.past = [];
		this.future = [];
	}
	get canUndo(): boolean {
		return this.past.length > 0;
	}
	get canRedo(): boolean {
		return this.future.length > 0;
	}
}

/** Continuous controls (fader/pan/preamp/send drags) coalesce into one
 *  undo step while edits to the SAME field keep arriving within this
 *  gap. A different field, or a discrete (immediate) operation, always
 *  starts a new undo step even inside the gap. */
export const HISTORY_COALESCE_MS = 800;

/** First differing field path between two profile snapshots, e.g.
 *  `strips.0.gainDb`. Null when the snapshots are identical (a no-op
 *  edit: nothing to record, save, or clear redo for). */
export function historyCoalesceKey(previous: unknown, next: unknown): string | null {
	if (Object.is(previous, next)) return null;
	if (
		previous == null ||
		next == null ||
		typeof previous !== 'object' ||
		typeof next !== 'object'
	) {
		return '';
	}
	const prevRecord = previous as Record<string, unknown>;
	const nextRecord = next as Record<string, unknown>;
	// Same visit order as the former key Set (previous keys, then
	// added keys) without allocating a Set per object node: this
	// runs on every drag frame against a whole-profile clone.
	for (const key of Object.keys(prevRecord)) {
		const child = historyCoalesceKey(prevRecord[key], nextRecord[key]);
		if (child != null) return child === '' ? key : `${key}.${child}`;
	}
	for (const key of Object.keys(nextRecord)) {
		if (key in prevRecord) continue;
		const child = historyCoalesceKey(undefined, nextRecord[key]);
		if (child != null) return child === '' ? key : `${key}.${child}`;
	}
	return null;
}

export function shouldRecordHistory(options: {
	immediate: boolean;
	key: string | null;
	lastKey: string | null;
	lastAtMs: number;
	nowMs: number;
}): boolean {
	if (options.key == null) return false;
	if (options.immediate) return true;
	if (options.key !== options.lastKey) return true;
	return options.nowMs - options.lastAtMs > HISTORY_COALESCE_MS;
}

/** Ten insert slots A-J shown from the start (Pro Tools); chain
 *  capacity is 16. One empty well always follows the occupied slots
 *  (until capacity) so the next slot is reachable by scrolling the
 *  insert area instead of only via duplicate/replace. */
export const INSERT_SLOT_COUNT = 10;
export const INSERT_CHAIN_CAPACITY = 16;
/** Master insert capacity: exactly 5 slots (display and engine). */
export const MASTER_INSERT_CAPACITY = 5;

export function insertSlotDisplayCount(occupied: number): number {
	return Math.min(
		INSERT_CHAIN_CAPACITY,
		Math.max(INSERT_SLOT_COUNT, Math.max(0, occupied) + 1),
	);
}

/** Send slots in banks of five (A-E, F-J, …) with one empty well
 *  after the occupied sends, counted per strip: one busy strip must
 *  not pad every other strip (or the master) with empty wells. */
export function sendSlotDisplayCount(occupied: number): number {
	return Math.max(10, Math.ceil((Math.max(0, occupied) + 1) / 5) * 5);
}

// ---------------------------------------------------------------------------
// Mixer panel height limit: min(1600, 85vh, 100vh - 96px reserved).
// The reserved strip keeps the drag handle + call bar reachable at any
// persisted height; the minimum yields to the maximum on short
// viewports so the reservation is never sacrificed. The floor is
// 80px — a quarter of the former 320px minimum (and below a quarter
// of typical viewport heights) — so the split can shrink to a slim
// strip; the header stays reachable and the strip bank scrolls
// vertically inside whatever height remains, omitting no sections.
// ---------------------------------------------------------------------------

export const MIXER_PANEL_MIN_HEIGHT_PX = 80;
export const MIXER_PANEL_MAX_HEIGHT_PX = 1600;
export const MIXER_PANEL_RESERVED_TOP_PX = 96;
export const MIXER_PANEL_MAX_VIEWPORT_RATIO = 0.85;

export function mixerPanelMaxHeightPx(viewportHeightPx?: number): number {
	const viewport =
		viewportHeightPx ?? (typeof window !== 'undefined' ? window.innerHeight : Number.NaN);
	if (!Number.isFinite(viewport) || viewport <= 0) return MIXER_PANEL_MAX_HEIGHT_PX;
	return Math.max(
		160,
		Math.min(
			MIXER_PANEL_MAX_HEIGHT_PX,
			Math.floor(viewport * MIXER_PANEL_MAX_VIEWPORT_RATIO),
			Math.floor(viewport - MIXER_PANEL_RESERVED_TOP_PX),
		),
	);
}

export function mixerPanelMinHeightPx(viewportHeightPx?: number): number {
	return Math.min(MIXER_PANEL_MIN_HEIGHT_PX, mixerPanelMaxHeightPx(viewportHeightPx));
}

export function clampMixerHeight(px: number, viewportHeightPx?: number): number {
	const min = mixerPanelMinHeightPx(viewportHeightPx);
	const max = mixerPanelMaxHeightPx(viewportHeightPx);
	const value = Number.isFinite(px) ? px : min;
	return Math.round(Math.min(max, Math.max(min, value)));
}

// ---------------------------------------------------------------------------
// Insert slot positions are positional (Pro Tools): choosing slot J
// puts the plug-in at J, with empty wells above it — it never compacts
// to the top. Empty wells are placeholder slots ({empty:true}) in the
// profile array; the engine skips them. Removal leaves an empty well
// (trailing wells are trimmed), reorder swaps positions.
// ---------------------------------------------------------------------------

export interface InsertSlotLike {
	empty?: boolean;
}

export const isEmptyInsertSlot = (slot: InsertSlotLike | null | undefined): boolean =>
	slot == null || slot.empty === true;

export const occupiedInsertCount = (slots: ReadonlyArray<InsertSlotLike>): number =>
	slots.filter((slot) => !isEmptyInsertSlot(slot)).length;

function trimTrailingEmptyInserts<T extends InsertSlotLike>(slots: Array<T>): void {
	while (slots.length > 0 && isEmptyInsertSlot(slots[slots.length - 1])) slots.pop();
}

/** Place `slot` exactly at `index`, padding empty wells before it. */
export function placeInsertAt<T extends InsertSlotLike>(
	slots: Array<T>,
	index: number,
	slot: T,
	makeEmpty: () => T,
	capacity: number = INSERT_CHAIN_CAPACITY,
): boolean {
	if (index < 0 || index >= capacity) return false;
	if (occupiedInsertCount(slots) >= capacity) return false;
	while (slots.length < index) slots.push(makeEmpty());
	if (slots.length === index) slots.push(slot);
	else if (isEmptyInsertSlot(slots[index])) slots[index] = slot;
	else {
		// Inserting into an occupied position shifts right; when the
		// array already spans the capacity (empty wells included),
		// consume an empty well for the shift instead of truncating
		// the last slot, which could be an occupied plug-in.
		if (slots.length >= capacity) {
			let emptyIndex = slots.findIndex((candidate, i) => i > index && isEmptyInsertSlot(candidate));
			if (emptyIndex < 0) emptyIndex = slots.findIndex((candidate) => isEmptyInsertSlot(candidate));
			if (emptyIndex < 0) return false;
			slots.splice(emptyIndex, 1);
			if (emptyIndex < index) index -= 1;
		}
		slots.splice(index, 0, slot);
	}
	slots.length = Math.min(slots.length, capacity);
	return true;
}

/** De-insert: leave an empty well at the same position. */
export function removeInsertAt<T extends InsertSlotLike>(
	slots: Array<T>,
	index: number,
	makeEmpty: () => T,
): void {
	if (index < 0 || index >= slots.length || isEmptyInsertSlot(slots[index])) return;
	slots[index] = makeEmpty();
	trimTrailingEmptyInserts(slots);
}

/** Reorder by swapping positions (empty wells included). */
export function moveInsert<T extends InsertSlotLike>(
	slots: Array<T>,
	from: number,
	to: number,
	makeEmpty: () => T,
	capacity: number = INSERT_CHAIN_CAPACITY,
): void {
	if (from < 0 || to < 0 || from >= capacity || to >= capacity) return;
	if (from === to || isEmptyInsertSlot(slots[from])) return;
	while (slots.length <= Math.max(from, to)) slots.push(makeEmpty());
	const moved = slots[from] as T;
	slots[from] = slots[to] as T;
	slots[to] = moved;
	trimTrailingEmptyInserts(slots);
}
