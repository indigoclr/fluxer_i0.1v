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
	/**
	 * Stacking order within this strip's popup list; higher is in
	 * front. Always dense (1..open count) after every mutation:
	 * gaps or inflated values would leak into the surface rank
	 * and could pin a back editor in front of a clicked one.
	 * Cross-strip / cross-surface fronting is owned by the shared
	 * order registry below, not by this z.
	 */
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

/**
 * Renumber z densely (1..n) preserving the current front-to-back
 * order (list order breaks ties). Applied on every open / raise /
 * close / prune: raise/open used to mint ever-higher z and close
 * left gaps, so a strip whose editors had been clicked often
 * carried z values far above its open count. Rendering compared
 * that inflated z against other strips' ranks, and clicking a
 * covered editor from another strip could not raise it in front.
 */
const normalizeZ = (popups: ReadonlyArray<BuiltinEditorPopup>): Array<BuiltinEditorPopup> => {
	const order = popups
		.map((popup, index) => ({popup, index}))
		.sort((a, b) => a.popup.z - b.popup.z || a.index - b.index);
	const rank = new Map(order.map(({popup}, index) => [popup.slotId, index + 1]));
	return popups.map((popup) => {
		const z = rank.get(popup.slotId) ?? popup.z;
		return z === popup.z ? popup : {...popup, z};
	});
};

/** Diagonal step applied when a new editor would land on top of
 * an already-open one, so its header stays visible/grabbable
 * instead of being fully covered. */
export const BUILTIN_EDITOR_CASCADE_STEP_PX = 28;

function cascadePosition(
	obstacles: ReadonlyArray<{x: number; y: number}>,
	position: {x: number; y: number},
	viewport: PopupViewport,
): {x: number; y: number} {
	const origin = clampBuiltinEditorPosition(position, viewport);
	const covered = (candidate: {x: number; y: number}) =>
		obstacles.some(
			(obstacle) =>
				Math.abs(obstacle.x - candidate.x) < BUILTIN_EDITOR_CASCADE_STEP_PX &&
				Math.abs(obstacle.y - candidate.y) < BUILTIN_EDITOR_CASCADE_STEP_PX,
		);
	if (!covered(origin)) return origin;
	// Walk each diagonal in turn (down-right first, matching the
	// historical cascade), skipping spots the viewport clamp
	// folds back onto an already-tried position. The old
	// step-forward/step-back walk oscillated when the anchor was
	// pinned against the right/bottom clamp with an editor on
	// both spots and could return a covered position. Each
	// obstacle covers at most two candidate spots per diagonal
	// (spacing = step, cover radius < step), so this bound
	// always reaches a free spot unless the viewport itself has
	// none, in which case the origin is accepted (the new editor
	// is frontmost either way).
	const visited = new Set<string>([`${origin.x},${origin.y}`]);
	const maxStep = obstacles.length * 2 + 8;
	for (const [signX, signY] of [
		[1, 1],
		[-1, -1],
		[1, -1],
		[-1, 1],
	] as const) {
		for (let step = 1; step <= maxStep; step++) {
			const candidate = clampBuiltinEditorPosition(
				{
					x: origin.x + signX * step * BUILTIN_EDITOR_CASCADE_STEP_PX,
					y: origin.y + signY * step * BUILTIN_EDITOR_CASCADE_STEP_PX,
				},
				viewport,
			);
			const key = `${candidate.x},${candidate.y}`;
			if (visited.has(key)) continue;
			visited.add(key);
			if (!covered(candidate)) return candidate;
		}
	}
	return origin;
}

/**
 * Open a slot's editor, or bring the existing window to the front.
 * `surface` lets the cascade avoid editors opened from other
 * strips of the same surface (same anchor, e.g. the same slot
 * column), whose positions the shared registry tracks. Editors
 * of the other surface live in a different z band (behind /
 * in front of the settings modal), so they never force a
 * cascade step. `surfaceId` excludes the opening strip's own
 * registry entries: its open editors are already obstacles via
 * `popups`, and a just-closed editor of the same strip (header
 * select switching slots at the same spot) must not cascade
 * its replacement away before the close syncs.
 */
export function openBuiltinEditorPopup(
	popups: ReadonlyArray<BuiltinEditorPopup>,
	slotId: string,
	position: {x: number; y: number},
	viewport: PopupViewport,
	surface?: BuiltinEditorSurface,
	surfaceId?: string,
): Array<BuiltinEditorPopup> {
	const existing = popups.find((popup) => popup.slotId === slotId);
	if (existing != null) {
		const frontZ = popups.reduce((max, popup) => Math.max(max, popup.z), 0);
		if (existing.z === frontZ) return normalizeZ(popups);
		return normalizeZ(
			popups.map((popup) => (popup.slotId === slotId ? {...popup, z: frontZ + 1} : popup)),
		);
	}
	const ownSlotIds = new Set(popups.map((popup) => popup.slotId));
	const obstacles: Array<{x: number; y: number}> = [...popups];
	if (surface != null) {
		for (const tracked of builtinEditorPositions.values()) {
			// Own strip's editors are already obstacles via
			// `popups` (fresher than the registry copy); a stale
			// registry entry for the slot being opened must not
			// cascade the editor away from itself.
			if (tracked.surface !== surface) continue;
			if (surfaceId != null && tracked.surfaceId === surfaceId) continue;
			if (tracked.slotId === slotId || ownSlotIds.has(tracked.slotId)) continue;
			obstacles.push(tracked);
		}
	}
	return normalizeZ([
		...popups,
		{
			slotId,
			...cascadePosition(obstacles, position, viewport),
			z: popups.reduce((max, popup) => Math.max(max, popup.z), 0) + 1,
			compareSnapshot: null,
		},
	]);
}

export function raiseBuiltinEditorPopup(
	popups: ReadonlyArray<BuiltinEditorPopup>,
	slotId: string,
): Array<BuiltinEditorPopup> {
	const existing = popups.find((popup) => popup.slotId === slotId);
	if (existing == null) return normalizeZ(popups);
	const frontZ = popups.reduce((max, popup) => Math.max(max, popup.z), 0);
	if (existing.z === frontZ) return normalizeZ(popups);
	return normalizeZ(
		popups.map((popup) => (popup.slotId === slotId ? {...popup, z: frontZ + 1} : popup)),
	);
}

export function closeBuiltinEditorPopup(
	popups: ReadonlyArray<BuiltinEditorPopup>,
	slotId: string,
): Array<BuiltinEditorPopup> {
	// Renumber so the closed editor leaves no z gap behind.
	return normalizeZ(popups.filter((popup) => popup.slotId !== slotId));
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
	return normalizeZ(popups.filter((popup) => liveBuiltinSlotIds.has(popup.slotId)));
}

/** Which mixer surface opened an editor. Mirrors
 * ChannelStripProps.popoverSurface. */
export type BuiltinEditorSurface = 'call' | 'settings';

/** Front-to-back ranks available inside each surface's band. */
export const BUILTIN_EDITOR_Z_RANK_MAX = 49;

export interface BuiltinEditorOrderEntry {
	/** Per-strip instance id (React useId of the owning strip). */
	surfaceId: string;
	slotId: string;
	surface: BuiltinEditorSurface;
}

/**
 * Shared front-to-back order for built-in editors across every
 * strip and surface (call mixer + settings mixer). Each strip
 * owns its popup list, so per-strip z alone cannot decide
 * which of two strips' editors is in front: ties fell back to
 * DOM order and clicking the covered editor did not reliably
 * raise it. The last entry is frontmost.
 *
 * Ranks are derived per surface (see builtinEditorRank): the
 * two surfaces render in different z bands split by the
 * settings modal, so a call editor must not consume a settings
 * rank or vice versa. With a single global index, opening
 * editors on both surfaces (up to 3 strips x 16 slots = 48
 * per surface) overflowed the 49-step band and the front
 * editors tied at the clamp, where click-to-front stopped
 * working. Per surface the maximum is 48, inside the band.
 */
let builtinEditorOrder: ReadonlyArray<BuiltinEditorOrderEntry> = [];
const builtinEditorOrderListeners = new Set<() => void>();
/**
 * Last synced position per open editor, for cross-strip
 * cascade. Kept out of the order snapshot so drag moves (which
 * sync positions) do not notify every strip to re-render;
 * only membership / order / surface changes notify.
 */
const builtinEditorPositions = new Map<
	string,
	{surfaceId: string; slotId: string; surface: BuiltinEditorSurface; x: number; y: number}
>();

const orderKey = (surfaceId: string, slotId: string) => `${surfaceId}\0${slotId}`;

function setBuiltinEditorOrder(next: ReadonlyArray<BuiltinEditorOrderEntry>): void {
	if (
		next.length === builtinEditorOrder.length &&
		next.every(
			(entry, index) =>
				entry.surfaceId === builtinEditorOrder[index]?.surfaceId &&
				entry.slotId === builtinEditorOrder[index]?.slotId &&
				entry.surface === builtinEditorOrder[index]?.surface,
		)
	) {
		return;
	}
	builtinEditorOrder = next;
	for (const listener of builtinEditorOrderListeners) listener();
}

export function subscribeBuiltinEditorOrder(listener: () => void): () => void {
	builtinEditorOrderListeners.add(listener);
	return () => {
		builtinEditorOrderListeners.delete(listener);
	};
}

export function getBuiltinEditorOrderEntries(): ReadonlyArray<BuiltinEditorOrderEntry> {
	return builtinEditorOrder;
}

/**
 * Register a strip's currently open editors: newly opened ones
 * go to the front (in per-strip z order, so a strip remounting
 * with several editors restores their stacking), closed ones
 * drop out with their tracked position, and the rest keep
 * their order. Identity is (surfaceId, slotId) compared by
 * equality, never by key prefix, so strip ids that share a
 * prefix cannot clear each other's editors.
 */
export function syncBuiltinEditorOrder(
	surfaceId: string,
	surface: BuiltinEditorSurface,
	popups: ReadonlyArray<Pick<BuiltinEditorPopup, 'slotId' | 'x' | 'y' | 'z'>>,
): void {
	const live = new Map<string, Pick<BuiltinEditorPopup, 'slotId' | 'x' | 'y' | 'z'>>();
	for (const popup of popups) live.set(popup.slotId, popup);
	for (const [key, tracked] of builtinEditorPositions) {
		if (tracked.surfaceId === surfaceId && !live.has(tracked.slotId)) {
			builtinEditorPositions.delete(key);
		}
	}
	for (const popup of live.values()) {
		builtinEditorPositions.set(orderKey(surfaceId, popup.slotId), {
			surfaceId,
			slotId: popup.slotId,
			surface,
			x: popup.x,
			y: popup.y,
		});
	}
	const kept: Array<BuiltinEditorOrderEntry> = [];
	const keptSlotIds = new Set<string>();
	for (const entry of builtinEditorOrder) {
		if (entry.surfaceId !== surfaceId) {
			kept.push(entry);
		} else if (live.has(entry.slotId)) {
			kept.push(entry.surface === surface ? entry : {...entry, surface});
			keptSlotIds.add(entry.slotId);
		}
	}
	const added = [...live.values()]
		.filter((popup) => !keptSlotIds.has(popup.slotId))
		.sort((a, b) => a.z - b.z)
		.map((popup) => ({surfaceId, slotId: popup.slotId, surface}));
	setBuiltinEditorOrder([...kept, ...added]);
}

/**
 * Bring one open editor to the front of its surface. An editor
 * that is not registered (already closed, or opened in the
 * same tick and not yet synced) is NOT inserted: inserting it
 * left a phantom entry consuming a rank after the editor had
 * closed. A just-opened editor needs no insert — sync appends
 * it at the front and builtinEditorRank treats an unregistered
 * editor as frontmost until then.
 */
export function raiseBuiltinEditorOrder(surfaceId: string, slotId: string): void {
	const index = builtinEditorOrder.findIndex(
		(entry) => entry.surfaceId === surfaceId && entry.slotId === slotId,
	);
	if (index < 0 || index === builtinEditorOrder.length - 1) return;
	const next = [...builtinEditorOrder];
	const [entry] = next.splice(index, 1);
	if (entry != null) next.push(entry);
	setBuiltinEditorOrder(next);
}

/** Drop every editor of an unmounting strip. */
export function clearBuiltinEditorOrder(surfaceId: string): void {
	for (const [key, tracked] of builtinEditorPositions) {
		if (tracked.surfaceId === surfaceId) builtinEditorPositions.delete(key);
	}
	setBuiltinEditorOrder(builtinEditorOrder.filter((entry) => entry.surfaceId !== surfaceId));
}

/**
 * Rank of one editor within its own surface's band
 * (1 = backmost). Editors of the other surface do not count:
 * the bands are split by the settings modal, so cross-surface
 * rank comparison would only waste band steps and, past 49
 * combined editors, tie the front editors at the clamp.
 * Click-to-front therefore never crosses the band — a call
 * editor stays behind the settings modal and a settings
 * editor stays in front of it, each ordering only against
 * its own surface.
 *
 * If a surface ever holds more editors than the band has
 * steps, the backmost editors share rank 1 and the front
 * BUILTIN_EDITOR_Z_RANK_MAX stay distinct, so clicking a
 * covered editor still raises it to a distinct front rank
 * instead of tying at the top clamp.
 */
export function builtinEditorRank(
	order: ReadonlyArray<BuiltinEditorOrderEntry>,
	surface: BuiltinEditorSurface,
	surfaceId: string,
	slotId: string,
): number {
	let sameSurfaceCount = 0;
	let rankFromBack = 0;
	for (const entry of order) {
		if (entry.surface !== surface) continue;
		sameSurfaceCount += 1;
		if (entry.surfaceId === surfaceId && entry.slotId === slotId) {
			rankFromBack = sameSurfaceCount;
		}
	}
	if (rankFromBack === 0) {
		// Not yet synced (just opened): it lands at the front
		// when sync appends it, so rank it there already.
		rankFromBack = sameSurfaceCount + 1;
		sameSurfaceCount += 1;
	}
	const overflow = Math.max(0, sameSurfaceCount - BUILTIN_EDITOR_Z_RANK_MAX);
	return Math.max(1, rankFromBack - overflow);
}

/**
 * Surface-specific stacking for an editor window. The rank
 * (per-surface front-to-back order, 1 = backmost) only orders
 * editors within their own surface's band; the band itself
 * decides against the settings modal:
 *
 * - settings: popout+50 .. popout+98, in front of the
 *   settings modal so the editor stays operable, still below
 *   the settings popover backdrop (popout+99) and menus
 *   (popout+100) opened from it.
 * - call: modal-51 .. modal-3, behind the settings modal so
 *   opening settings over the call mixer puts settings in
 *   front and operable, still above the call mixer panel
 *   (modal-52) and below the call backdrop (modal-2) and
 *   menus (modal-1).
 *
 * A settings editor therefore always sits in front of a call
 * editor, matching the modal layering; click-to-front keeps
 * working within each surface via the rank.
 */
export function builtinEditorZIndex(surface: BuiltinEditorSurface, rank: number): string {
	const clamped = Math.min(
		BUILTIN_EDITOR_Z_RANK_MAX,
		Math.max(1, Number.isFinite(rank) ? Math.floor(rank) : 1),
	);
	return surface === 'settings'
		? `calc(var(--z-index-popout, 15000) + ${49 + clamped})`
		: `calc(var(--z-index-modal, 10000) - ${52 - clamped})`;
}
