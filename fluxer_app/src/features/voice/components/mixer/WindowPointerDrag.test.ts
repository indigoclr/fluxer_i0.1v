// SPDX-License-Identifier: AGPL-3.0-or-later

import {readFileSync} from 'node:fs';
import {describe, expect, it, vi} from 'vitest';
import {attachWindowPointerDrag, type PointerDragTarget} from './WindowPointerDrag';

function fakeTarget() {
	const listeners = new Map<string, Set<(event: PointerEvent) => void>>();
	const target: PointerDragTarget = {
		addEventListener: (type, listener) => {
			if (!listeners.has(type)) listeners.set(type, new Set());
			listeners.get(type)?.add(listener);
		},
		removeEventListener: (type, listener) => {
			listeners.get(type)?.delete(listener);
		},
	};
	const fire = (type: string) => {
		for (const listener of [...(listeners.get(type) ?? [])]) {
			listener({} as PointerEvent);
		}
	};
	const count = () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0);
	return {target, fire, count};
}

describe('window pointer drag', () => {
	it('pointercancel ends the drag once and removes every listener', () => {
		const {target, fire, count} = fakeTarget();
		const move = vi.fn();
		const end = vi.fn();
		attachWindowPointerDrag(target, move, end);
		fire('pointermove');
		expect(move).toHaveBeenCalledTimes(1);
		// Cancelled pointer: no pointerup ever arrives. The drag
		// must still end and later moves must not steer the control.
		fire('pointercancel');
		expect(end).toHaveBeenCalledTimes(1);
		expect(count()).toBe(0);
		fire('pointermove');
		fire('pointerup');
		expect(move).toHaveBeenCalledTimes(1);
		expect(end).toHaveBeenCalledTimes(1);
	});

	it('pointerup ends the drag once and removes every listener', () => {
		const {target, fire, count} = fakeTarget();
		const end = vi.fn();
		attachWindowPointerDrag(target, vi.fn(), end);
		fire('pointerup');
		fire('pointercancel');
		expect(end).toHaveBeenCalledTimes(1);
		expect(count()).toBe(0);
	});

	it('every ChannelStrip window drag goes through the cancel-safe helper', () => {
		const strip = readFileSync(new URL('./ChannelStrip.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
		// No raw window pointermove registration may bypass the
		// helper (the knob, both graph drags and the editor-window
		// drag are the four window drags on the strip).
		expect(strip).not.toContain("window.addEventListener('pointermove'");
		expect(strip.match(/attachWindowPointerDrag\(window/g)).toHaveLength(4);
	});
});
