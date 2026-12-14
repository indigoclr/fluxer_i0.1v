// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Visibility gate for dynamic display only (meters, GR/operating
 * point, speaking/status polls, rAF). Audio processing, capture,
 * plugin processing and sending never consult this: they keep
 * running while the window is minimized/background or the panel is
 * stored away; only the picture stops.
 */

export interface DynamicDisplayVisibilityInput {
	readonly documentHidden: boolean;
	readonly intersecting: boolean;
	readonly cssVisible: boolean;
}

export function dynamicDisplayVisible(input: DynamicDisplayVisibilityInput): boolean {
	return !input.documentHidden && input.intersecting && input.cssVisible;
}

/**
 * Numeric readouts (peak/GR/level text, aria values) refresh at
 * ~10 fps while bars/curves keep display rate: text layout and
 * React re-renders are the expensive part, and digits faster than
 * this are unreadable anyway. `lastMs <= 0` means never shown.
 */
export const NUMERIC_READOUT_INTERVAL_MS = 100;

export function numericReadoutDue(lastMs: number, nowMs: number): boolean {
	return lastMs <= 0 || nowMs - lastMs >= NUMERIC_READOUT_INTERVAL_MS;
}

function cssVisible(element: HTMLElement): boolean {
	const check = (element as HTMLElement & {
		checkVisibility?: (options?: {checkVisibilityCSS?: boolean; checkOpacity?: boolean}) => boolean;
	}).checkVisibility;
	if (typeof check === 'function') {
		try {
			return check.call(element, {checkVisibilityCSS: true, checkOpacity: false});
		} catch {
			// Fall through to the computed-style walk.
		}
	}
	let node: HTMLElement | null = element;
	while (node != null) {
		const style = window.getComputedStyle(node);
		if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
		node = node.parentElement;
	}
	return true;
}

/**
 * Observe whether an element is actually on screen: document not
 * hidden (minimized/background), intersecting the viewport (not
 * scrolled away, collapsed to zero area, or stored with display
 * none), and not CSS-hidden by itself or an ancestor (modal stack /
 * stored panel). Ancestor style/class/hidden mutations are watched
 * because a visibility:hidden ancestor does not change intersection.
 * The callback fires immediately and on every change; returning to
 * visible is the resume signal. Returns the cleanup function.
 */
export function observeDynamicDisplay(
	element: HTMLElement | null,
	onChange: (visible: boolean) => void,
): () => void {
	if (element == null || typeof document === 'undefined') {
		onChange(false);
		return () => undefined;
	}
	let intersecting = true;
	let last: boolean | null = null;
	const update = () => {
		const visible = dynamicDisplayVisible({
			documentHidden: document.visibilityState === 'hidden',
			intersecting,
			cssVisible: cssVisible(element),
		});
		if (visible !== last) {
			last = visible;
			onChange(visible);
		}
	};
	const intersection = typeof IntersectionObserver === 'function'
		? new IntersectionObserver((entries) => {
				intersecting = entries[0]?.isIntersecting !== false;
				update();
			})
		: null;
	intersection?.observe(element);
	const mutations = typeof MutationObserver === 'function' ? new MutationObserver(update) : null;
	if (mutations != null) {
		let node: HTMLElement | null = element;
		while (node != null) {
			mutations.observe(node, {attributes: true, attributeFilter: ['style', 'class', 'hidden']});
			node = node.parentElement;
		}
	}
	document.addEventListener('visibilitychange', update);
	update();
	return () => {
		intersection?.disconnect();
		mutations?.disconnect();
		document.removeEventListener('visibilitychange', update);
	};
}

/** Document-level gate for surfaces without a stable root element. */
export function observeDocumentDynamicDisplay(onChange: (visible: boolean) => void): () => void {
	if (typeof document === 'undefined') {
		onChange(false);
		return () => undefined;
	}
	let last: boolean | null = null;
	const update = () => {
		const visible = document.visibilityState !== 'hidden';
		if (visible !== last) {
			last = visible;
			onChange(visible);
		}
	};
	document.addEventListener('visibilitychange', update);
	update();
	return () => document.removeEventListener('visibilitychange', update);
}
