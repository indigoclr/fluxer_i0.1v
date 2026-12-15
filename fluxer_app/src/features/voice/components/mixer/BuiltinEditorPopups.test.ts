// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {
	BUILTIN_EDITOR_Z_RANK_MAX,
	builtinEditorRank,
	builtinEditorZIndex,
	clearBuiltinEditorOrder,
	closeBuiltinEditorPopup,
	getBuiltinEditorOrderEntries,
	moveBuiltinEditorPopup,
	openBuiltinEditorPopup,
	pruneBuiltinEditorPopups,
	raiseBuiltinEditorOrder,
	raiseBuiltinEditorPopup,
	syncBuiltinEditorOrder,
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

describe('built-in editor overlap and cross-strip fronting', () => {
	it('cascades a new editor that would exactly cover an open one', () => {
		let popups = openBuiltinEditorPopup([], 'eq-1', {x: 100, y: 100}, viewport);
		popups = openBuiltinEditorPopup(popups, 'comp-1', {x: 100, y: 100}, viewport);
		const comp = popups.find((popup) => popup.slotId === 'comp-1');
		expect(comp).toMatchObject({x: 128, y: 128});
		// A third at the same anchor steps past both headers.
		popups = openBuiltinEditorPopup(popups, 'gate-1', {x: 100, y: 100}, viewport);
		expect(popups.find((popup) => popup.slotId === 'gate-1')).toMatchObject({x: 156, y: 156});
		// A distinct anchor is left alone.
		popups = openBuiltinEditorPopup(popups, 'limit-1', {x: 600, y: 300}, viewport);
		expect(popups.find((popup) => popup.slotId === 'limit-1')).toMatchObject({x: 600, y: 300});
	});

	it('shares one front-to-back order across strips and surfaces', () => {
		clearBuiltinEditorOrder('strip-a');
		clearBuiltinEditorOrder('strip-b');
		const keys = () =>
			getBuiltinEditorOrderEntries().map((entry) => `${entry.surfaceId}:${entry.slotId}`);
		syncBuiltinEditorOrder('strip-a', 'call', [{slotId: 'eq-1', x: 0, y: 0, z: 1}]);
		syncBuiltinEditorOrder('strip-b', 'call', [{slotId: 'comp-1', x: 0, y: 0, z: 1}]);
		expect(keys()).toEqual(['strip-a:eq-1', 'strip-b:comp-1']);
		// Clicking the covered editor raises it above the other strip.
		raiseBuiltinEditorOrder('strip-a', 'eq-1');
		expect(keys()).toEqual(['strip-b:comp-1', 'strip-a:eq-1']);
		// Closing syncs out only that strip's closed editors.
		syncBuiltinEditorOrder('strip-a', 'call', []);
		expect(keys()).toEqual(['strip-b:comp-1']);
		// Unmount clears the strip entirely.
		clearBuiltinEditorOrder('strip-b');
		expect(keys()).toEqual([]);
	});
});

describe('built-in editor surface layering', () => {
	// Settings-opened editors must clear the settings modal
	// (popout band, below the settings backdrop popout+99 and
	// menus popout+100); call-opened editors must stay behind
	// it (below-modal band, above the call panel modal-52 and
	// below the call backdrop modal-2 / menus modal-1), so
	// opening settings over the call mixer leaves settings in
	// front and operable.
	it('puts settings editors in the popout band and call editors below the modal', () => {
		expect(builtinEditorZIndex('settings', 1)).toBe('calc(var(--z-index-popout, 15000) + 50)');
		expect(builtinEditorZIndex('settings', BUILTIN_EDITOR_Z_RANK_MAX)).toBe(
			'calc(var(--z-index-popout, 15000) + 98)',
		);
		expect(builtinEditorZIndex('call', 1)).toBe('calc(var(--z-index-modal, 10000) - 51)');
		expect(builtinEditorZIndex('call', BUILTIN_EDITOR_Z_RANK_MAX)).toBe(
			'calc(var(--z-index-modal, 10000) - 3)',
		);
	});

	it('keeps every rank distinct and front-to-back within its surface', () => {
		for (const surface of ['call', 'settings'] as const) {
			const band = Array.from({length: BUILTIN_EDITOR_Z_RANK_MAX}, (_, index) =>
				builtinEditorZIndex(surface, index + 1),
			);
			expect(new Set(band).size).toBe(BUILTIN_EDITOR_Z_RANK_MAX);
			// Higher rank = closer to the front of the band:
			// settings offsets grow, call offsets shrink.
			const offsets = band.map((zIndex) => Number(/([+-]) (\d+)\)$/.exec(zIndex)?.[2]));
			const signed = offsets.map((offset, index) => (band[index]?.includes(' - ') ? -offset : offset));
			expect(signed).toEqual([...signed].sort((a, b) => a - b));
		}
	});

	it('clamps out-of-band ranks instead of escaping the band', () => {
		expect(builtinEditorZIndex('call', 0)).toBe(builtinEditorZIndex('call', 1));
		expect(builtinEditorZIndex('call', 10_000)).toBe(
			builtinEditorZIndex('call', BUILTIN_EDITOR_Z_RANK_MAX),
		);
		expect(builtinEditorZIndex('settings', Number.NaN)).toBe(builtinEditorZIndex('settings', 1));
		expect(builtinEditorZIndex('settings', 10_000)).toBe(
			builtinEditorZIndex('settings', BUILTIN_EDITOR_Z_RANK_MAX),
		);
	});
});

describe('built-in editor rank management', () => {
	const popup = (slotId: string, z: number, x = 0, y = 0) => ({slotId, x, y, z});
	const rankOf = (surface: 'call' | 'settings', surfaceId: string, slotId: string) =>
		builtinEditorRank(getBuiltinEditorOrderEntries(), surface, surfaceId, slotId);

	it('keeps per-strip z dense through raise cycles, opens and closes', () => {
		let popups = openBuiltinEditorPopup([], 'eq-1', {x: 100, y: 100}, viewport);
		popups = openBuiltinEditorPopup(popups, 'comp-1', {x: 200, y: 120}, viewport);
		// Alternating clicks used to mint ever-higher z (past the
		// 49-step band), pinning this strip in front of others.
		for (let i = 0; i < 100; i++) {
			popups = raiseBuiltinEditorPopup(popups, i % 2 === 0 ? 'eq-1' : 'comp-1');
		}
		expect(popups.map((entry) => entry.z).sort()).toEqual([1, 2]);
		// Opening more editors after the raise cycles stays dense.
		for (let i = 0; i < 14; i++) {
			popups = openBuiltinEditorPopup(popups, `slot-${i}`, {x: 300 + i * 40, y: 300}, viewport);
		}
		expect(popups).toHaveLength(16);
		expect(Math.max(...popups.map((entry) => entry.z))).toBe(16);
		expect(new Set(popups.map((entry) => entry.z)).size).toBe(16);
		// Closing leaves no z gap for the survivors to inherit.
		popups = closeBuiltinEditorPopup(popups, 'comp-1');
		popups = pruneBuiltinEditorPopups(
			popups,
			new Set(popups.map((entry) => entry.slotId).filter((slotId) => slotId !== 'eq-1')),
		);
		expect(popups.map((entry) => entry.z).sort((a, b) => a - b)).toEqual(
			Array.from({length: popups.length}, (_, index) => index + 1),
		);
	});

	it('ranks editors only against their own surface', () => {
		clearBuiltinEditorOrder('rank-call');
		clearBuiltinEditorOrder('rank-settings');
		// Interleave both surfaces past the 49-step band in total:
		// a single global index tied the front editors at the
		// clamp, while per surface (max 3 strips x 16 slots = 48)
		// every rank stays distinct.
		for (let i = 0; i < 30; i++) {
			syncBuiltinEditorOrder('rank-call', 'call', [popup(`call-${i}`, 1)]);
			syncBuiltinEditorOrder('rank-settings', 'settings', [popup(`settings-${i}`, 1)]);
		}
		// The syncs above replace each strip's list, so register
		// the full sets the way three strips would.
		syncBuiltinEditorOrder(
			'rank-call',
			'call',
			Array.from({length: 30}, (_, i) => popup(`call-${i}`, i + 1)),
		);
		syncBuiltinEditorOrder(
			'rank-settings',
			'settings',
			Array.from({length: 30}, (_, i) => popup(`settings-${i}`, i + 1)),
		);
		const callRanks = Array.from({length: 30}, (_, i) => rankOf('call', 'rank-call', `call-${i}`));
		const settingsRanks = Array.from({length: 30}, (_, i) =>
			rankOf('settings', 'rank-settings', `settings-${i}`),
		);
		expect(new Set(callRanks).size).toBe(30);
		expect(new Set(settingsRanks).size).toBe(30);
		expect(Math.max(...callRanks)).toBe(30);
		expect(Math.max(...settingsRanks)).toBe(30);
		// Clicking a settings editor to the front does not move
		// any call rank (click-to-front never crosses the band),
		// and vice versa.
		raiseBuiltinEditorOrder('rank-settings', 'settings-0');
		expect(rankOf('settings', 'rank-settings', 'settings-0')).toBe(30);
		expect(Array.from({length: 30}, (_, i) => rankOf('call', 'rank-call', `call-${i}`))).toEqual(
			callRanks,
		);
		raiseBuiltinEditorOrder('rank-call', 'call-0');
		expect(rankOf('call', 'rank-call', 'call-0')).toBe(30);
		expect(rankOf('settings', 'rank-settings', 'settings-0')).toBe(30);
		clearBuiltinEditorOrder('rank-call');
		clearBuiltinEditorOrder('rank-settings');
	});

	it('keeps the front of an over-full surface distinct instead of tying at the clamp', () => {
		clearBuiltinEditorOrder('rank-full');
		syncBuiltinEditorOrder(
			'rank-full',
			'call',
			Array.from({length: 60}, (_, i) => popup(`slot-${i}`, i + 1)),
		);
		const ranks = Array.from({length: 60}, (_, i) => rankOf('call', 'rank-full', `slot-${i}`));
		expect(Math.max(...ranks)).toBe(BUILTIN_EDITOR_Z_RANK_MAX);
		// The front 49 are distinct; only the backmost share rank 1.
		expect(new Set(ranks.slice(11)).size).toBe(BUILTIN_EDITOR_Z_RANK_MAX);
		// Clicking the backmost covered editor raises it to a
		// distinct front rank, demoting the old front by one.
		raiseBuiltinEditorOrder('rank-full', 'slot-0');
		expect(rankOf('call', 'rank-full', 'slot-0')).toBe(BUILTIN_EDITOR_Z_RANK_MAX);
		expect(rankOf('call', 'rank-full', 'slot-59')).toBe(BUILTIN_EDITOR_Z_RANK_MAX - 1);
		clearBuiltinEditorOrder('rank-full');
	});

	it('does not leave a phantom rank for a closed or never-opened editor', () => {
		clearBuiltinEditorOrder('rank-phantom');
		syncBuiltinEditorOrder('rank-phantom', 'call', [popup('eq-1', 1)]);
		// Raise for an editor that is not open must not insert it.
		raiseBuiltinEditorOrder('rank-phantom', 'ghost-1');
		expect(getBuiltinEditorOrderEntries()).toHaveLength(1);
		// Close, then a stale raise still inserts nothing, and the
		// next opened editor takes the front rank cleanly.
		syncBuiltinEditorOrder('rank-phantom', 'call', []);
		raiseBuiltinEditorOrder('rank-phantom', 'eq-1');
		expect(getBuiltinEditorOrderEntries()).toEqual([]);
		syncBuiltinEditorOrder('rank-phantom', 'call', [popup('comp-1', 1)]);
		expect(rankOf('call', 'rank-phantom', 'comp-1')).toBe(1);
		// A just-opened editor ranks frontmost before its sync.
		expect(rankOf('call', 'rank-phantom', 'gate-1')).toBe(2);
		clearBuiltinEditorOrder('rank-phantom');
	});

	it('reopens at the front and restores stacking by z on multi-editor sync', () => {
		clearBuiltinEditorOrder('rank-reopen-a');
		clearBuiltinEditorOrder('rank-reopen-b');
		syncBuiltinEditorOrder('rank-reopen-a', 'settings', [popup('eq-1', 1), popup('comp-1', 2)]);
		syncBuiltinEditorOrder('rank-reopen-b', 'settings', [popup('gate-1', 1)]);
		expect(rankOf('settings', 'rank-reopen-b', 'gate-1')).toBe(3);
		// Close and reopen eq-1: it returns in front, not at its
		// old back rank.
		syncBuiltinEditorOrder('rank-reopen-a', 'settings', [popup('comp-1', 1)]);
		syncBuiltinEditorOrder('rank-reopen-a', 'settings', [popup('comp-1', 1), popup('eq-1', 2)]);
		expect(rankOf('settings', 'rank-reopen-a', 'eq-1')).toBe(3);
		expect(rankOf('settings', 'rank-reopen-a', 'comp-1')).toBe(1);
		// A strip syncing several editors at once (remount) keeps
		// their per-strip z stacking, frontmost z last.
		clearBuiltinEditorOrder('rank-reopen-a');
		syncBuiltinEditorOrder('rank-reopen-a', 'settings', [
			popup('limit-1', 3),
			popup('eq-1', 1),
			popup('comp-1', 2),
		]);
		expect(rankOf('settings', 'rank-reopen-a', 'eq-1')).toBe(2);
		expect(rankOf('settings', 'rank-reopen-a', 'comp-1')).toBe(3);
		expect(rankOf('settings', 'rank-reopen-a', 'limit-1')).toBe(4);
		clearBuiltinEditorOrder('rank-reopen-a');
		clearBuiltinEditorOrder('rank-reopen-b');
	});

	it('isolates strips whose ids share a prefix', () => {
		clearBuiltinEditorOrder('rank-strip');
		clearBuiltinEditorOrder('rank-strip:extra');
		syncBuiltinEditorOrder('rank-strip', 'call', [popup('eq-1', 1)]);
		syncBuiltinEditorOrder('rank-strip:extra', 'call', [popup('eq-1', 1)]);
		syncBuiltinEditorOrder('rank-strip', 'call', []);
		expect(getBuiltinEditorOrderEntries()).toEqual([
			{surfaceId: 'rank-strip:extra', slotId: 'eq-1', surface: 'call'},
		]);
		clearBuiltinEditorOrder('rank-strip:extra');
		expect(getBuiltinEditorOrderEntries()).toEqual([]);
	});

	it('cascades against other strips of the same surface, not the other surface', () => {
		clearBuiltinEditorOrder('cascade-a');
		clearBuiltinEditorOrder('cascade-b');
		syncBuiltinEditorOrder('cascade-a', 'settings', [popup('eq-1', 1, 100, 100)]);
		// Another settings strip opening at the same anchor steps
		// aside instead of exactly covering the first editor.
		const stepped = openBuiltinEditorPopup([], 'comp-1', {x: 100, y: 100}, viewport, 'settings', 'cascade-b');
		expect(stepped[0]).toMatchObject({x: 128, y: 128});
		// A call-surface editor at the same anchor lives behind
		// the modal band and does not force a cascade step.
		const unstepped = openBuiltinEditorPopup([], 'gate-1', {x: 100, y: 100}, viewport, 'call', 'cascade-b');
		expect(unstepped[0]).toMatchObject({x: 100, y: 100});
		// The owning strip switching slots at the same spot (old
		// editor just closed, close not yet synced) keeps the
		// position instead of cascading away from itself.
		const switched = openBuiltinEditorPopup([], 'limit-1', {x: 100, y: 100}, viewport, 'settings', 'cascade-a');
		expect(switched[0]).toMatchObject({x: 100, y: 100});
		// Closing the first editor frees the anchor again.
		syncBuiltinEditorOrder('cascade-a', 'settings', []);
		const freed = openBuiltinEditorPopup([], 'comp-1', {x: 100, y: 100}, viewport, 'settings', 'cascade-b');
		expect(freed[0]).toMatchObject({x: 100, y: 100});
		clearBuiltinEditorOrder('cascade-a');
		clearBuiltinEditorOrder('cascade-b');
	});

	it('cascades without oscillating when pinned against the viewport clamp', () => {
		const corner = {x: viewport.width - 96, y: viewport.height - 48};
		let popups = openBuiltinEditorPopup([], 'eq-1', corner, viewport);
		// Second editor at the pinned corner steps back diagonally.
		popups = openBuiltinEditorPopup(popups, 'comp-1', corner, viewport);
		expect(popups.find((entry) => entry.slotId === 'comp-1')).toMatchObject({
			x: corner.x - 28,
			y: corner.y - 28,
		});
		// Third editor: both the corner and the step-back spot are
		// taken; it must keep stepping back, not bounce between
		// the two covered spots and land on one of them.
		popups = openBuiltinEditorPopup(popups, 'gate-1', corner, viewport);
		expect(popups.find((entry) => entry.slotId === 'gate-1')).toMatchObject({
			x: corner.x - 56,
			y: corner.y - 56,
		});
	});
});
