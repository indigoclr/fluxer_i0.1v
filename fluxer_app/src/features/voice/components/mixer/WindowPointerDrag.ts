// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Window-level pointer drag listeners (knob / graph-handle /
 * editor-window drags that track outside their element).
 *
 * The drag ends on pointerup AND pointercancel: a cancelled
 * pointer (touch scroll takeover, OS gesture, window blur)
 * never delivers pointerup, so up-only listeners leaked for the
 * session and the next pointermove anywhere kept steering the
 * control the user was no longer holding. Listeners are removed
 * before `end` runs, and `end` runs exactly once.
 */
export interface PointerDragTarget {
	addEventListener(type: string, listener: (event: PointerEvent) => void): void;
	removeEventListener(type: string, listener: (event: PointerEvent) => void): void;
}

export function attachWindowPointerDrag(
	target: PointerDragTarget,
	move: (event: PointerEvent) => void,
	end: () => void,
): void {
	let ended = false;
	const finish = (): void => {
		if (ended) return;
		ended = true;
		target.removeEventListener('pointermove', move);
		target.removeEventListener('pointerup', finish);
		target.removeEventListener('pointercancel', finish);
		end();
	};
	target.addEventListener('pointermove', move);
	target.addEventListener('pointerup', finish);
	target.addEventListener('pointercancel', finish);
}
