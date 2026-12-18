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
 * Synchronous viewport intersection from the layout rect.
 * IntersectionObserver only reports asynchronously, so without
 * this the gate's initial state had to assume "intersecting"
 * and every off-screen mount reported visible once before the
 * observer corrected it — a spurious visible transition (and,
 * if the element unmounted or the debug copy was taken before
 * the callback, a visible reading for a meter never shown).
 * Returns true when geometry is unavailable (non-DOM test
 * doubles), leaving the observer as the only source; a rect
 * clipped by a scroll container but inside the viewport still
 * needs the observer's correction, which always follows.
 */
function rectIntersectsViewport(element: HTMLElement): boolean {
	if (typeof element.getBoundingClientRect !== 'function' || typeof window === 'undefined') return true;
	const width = window.innerWidth;
	const height = window.innerHeight;
	if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return true;
	const rect = element.getBoundingClientRect();
	return (
		rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 && rect.left < width && rect.top < height
	);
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
			// The rect check also covers mutation-driven updates
			// (ancestor class/style moved the element off-screen
			// without an intersection threshold crossing the
			// observer would report).
			intersecting: intersecting && rectIntersectsViewport(element),
			cssVisible: cssVisible(element),
		});
		if (visible !== last) {
			last = visible;
			onChange(visible);
		}
	};
	const intersection = typeof IntersectionObserver === 'function'
		? new IntersectionObserver((entries) => {
				// One callback can carry several queued records for
				// the same element (scrolled out and back within a
				// frame); entries[0] is the OLDEST, so reading it
				// latched the gate to a state that had already
				// passed until the next intersection change.
				intersecting = entries[entries.length - 1]?.isIntersecting !== false;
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

/**
 * Callback-ref form of observeDynamicDisplay for surfaces whose
 * root element appears (or is swapped) after mount — e.g. the
 * settings tab renders a loading placeholder first and the real
 * root only once the profile loads. Binding once from a mount
 * effect (`observeDynamicDisplay(ref.current, …)` with `[]`)
 * latched `visible=false` forever in that case: the effect ran
 * while ref.current was still null, observe reported false with
 * a no-op cleanup, and nothing ever re-observed the real root,
 * so metersVisible stayed false and main never pushed levels to
 * the visibly-open settings mixer. A callback ref rebinds on
 * every element change: null (unmount/swap) reports false, a new
 * element is observed immediately and reports its real
 * visibility, and the same element never rebinds. Consecutive
 * duplicate reports are suppressed. The returned function is
 * stable for the caller's lifetime; create it once (useMemo).
 */
export function createDynamicDisplayRef(
	onChange: (visible: boolean) => void,
): (element: HTMLElement | null) => void {
	let bound: HTMLElement | null = null;
	let stop: (() => void) | null = null;
	let last: boolean | null = null;
	const report = (visible: boolean) => {
		if (visible === last) return;
		last = visible;
		onChange(visible);
	};
	return (element) => {
		if (element === bound) return;
		stop?.();
		stop = null;
		bound = element;
		if (element == null) {
			report(false);
			return;
		}
		stop = observeDynamicDisplay(element, report);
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
