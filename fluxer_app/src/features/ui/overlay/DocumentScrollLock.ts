// SPDX-License-Identifier: AGPL-3.0-or-later

import {useLayoutEffect} from 'react';

/**
 * Single owner of document scroll locking.
 *
 * Before this module, three independent owners wrote the same inline
 * styles with three different save/restore disciplines:
 * - Floating UI's FloatingOverlay lockScroll (modal stack): refcounted
 *   internally, but its cleanup blindly cleared body overflow/padding.
 * - Sheet's lockDocumentScroll: refcounted internally, restored the
 *   values it captured when its own count went 0 -> 1.
 * - MediaModal: naive save/restore with no counting at all.
 *
 * Each owner only knew about itself, so whichever owner released last
 * in wall-clock order was not necessarily the one still holding: e.g.
 * a sheet opened first, then the settings modal above it, then the
 * sheet closed restored the pre-sheet (unlocked) body styles while the
 * settings modal was still open, and nothing re-applied the lock
 * because the modal's lockScroll prop never changed. The settings
 * screen then sat over a scrollable document ("scroll lock rarely
 * does not work").
 *
 * Every surface that needs the document locked now acquires a token
 * here. The lock is reference counted per Document (popout windows
 * have their own document and must not lock the main window, which
 * the Floating UI lock always did), original inline styles are
 * captured once on the 0 -> 1 transition and restored once on the
 * 1 -> 0 transition, and each release token is idempotent so a
 * double cleanup cannot decrement another holder's lock.
 *
 * Two strengths share the one owner:
 * - overflow lock (modals, media viewer): body + documentElement
 *   overflow hidden, overscroll contained, scrollbar-width padding
 *   compensation like Floating UI applied.
 * - pinned lock (sheets): additionally fixes the body in place
 *   (position/top/width) and restores the scroll position on release,
 *   which is what the sheet implementation did. Pinning is itself
 *   counted, so a sheet closing above a still-open modal unpins the
 *   body but keeps the overflow lock.
 */

export interface DocumentScrollLockOptions {
	/** Also fix the body in place and restore scrollY on release. */
	readonly pinBody?: boolean;
}

interface SavedDocumentStyles {
	readonly bodyOverflow: string;
	readonly bodyPosition: string;
	readonly bodyTop: string;
	readonly bodyWidth: string;
	readonly bodyPaddingLeft: string;
	readonly bodyPaddingRight: string;
	readonly bodyScrollbarWidthProperty: string;
	readonly documentOverflow: string;
	readonly documentOverscrollBehavior: string;
}

interface DocumentScrollLockState {
	count: number;
	pinCount: number;
	pinApplied: boolean;
	pinnedScrollY: number;
	readonly saved: SavedDocumentStyles;
	readonly paddingProperty: 'paddingLeft' | 'paddingRight';
	readonly scrollbarWidth: number;
}

const lockStates = new WeakMap<Document, DocumentScrollLockState>();

const SCROLLBAR_WIDTH_PROPERTY = '--floating-ui-scrollbar-width';

function captureStyles(doc: Document): SavedDocumentStyles {
	const bodyStyle = doc.body.style;
	const documentStyle = doc.documentElement.style;
	return {
		bodyOverflow: bodyStyle.overflow,
		bodyPosition: bodyStyle.position,
		bodyTop: bodyStyle.top,
		bodyWidth: bodyStyle.width,
		bodyPaddingLeft: bodyStyle.paddingLeft,
		bodyPaddingRight: bodyStyle.paddingRight,
		bodyScrollbarWidthProperty: bodyStyle.getPropertyValue(SCROLLBAR_WIDTH_PROPERTY),
		documentOverflow: documentStyle.overflow,
		documentOverscrollBehavior: documentStyle.overscrollBehavior,
	};
}

function applyLockStyles(doc: Document, state: DocumentScrollLockState): void {
	const bodyStyle = doc.body.style;
	const documentStyle = doc.documentElement.style;
	bodyStyle.overflow = 'hidden';
	documentStyle.overflow = 'hidden';
	documentStyle.overscrollBehavior = 'none';
	bodyStyle.setProperty(SCROLLBAR_WIDTH_PROPERTY, `${state.scrollbarWidth}px`);
	if (state.scrollbarWidth > 0) {
		bodyStyle[state.paddingProperty] = `${state.scrollbarWidth}px`;
	}
	if (state.pinCount > 0) {
		if (!state.pinApplied) {
			state.pinnedScrollY = doc.defaultView?.scrollY ?? 0;
			state.pinApplied = true;
		}
		bodyStyle.position = 'fixed';
		bodyStyle.top = `-${state.pinnedScrollY}px`;
		bodyStyle.width = '100%';
	}
}

function unpinBody(doc: Document, state: DocumentScrollLockState): void {
	if (!state.pinApplied) return;
	state.pinApplied = false;
	const bodyStyle = doc.body.style;
	bodyStyle.position = state.saved.bodyPosition;
	bodyStyle.top = state.saved.bodyTop;
	bodyStyle.width = state.saved.bodyWidth;
	doc.defaultView?.scrollTo(0, state.pinnedScrollY);
}

function restoreStyles(doc: Document, state: DocumentScrollLockState): void {
	const bodyStyle = doc.body.style;
	const documentStyle = doc.documentElement.style;
	bodyStyle.overflow = state.saved.bodyOverflow;
	bodyStyle.paddingLeft = state.saved.bodyPaddingLeft;
	bodyStyle.paddingRight = state.saved.bodyPaddingRight;
	if (state.saved.bodyScrollbarWidthProperty) {
		bodyStyle.setProperty(SCROLLBAR_WIDTH_PROPERTY, state.saved.bodyScrollbarWidthProperty);
	} else {
		bodyStyle.removeProperty(SCROLLBAR_WIDTH_PROPERTY);
	}
	documentStyle.overflow = state.saved.documentOverflow;
	documentStyle.overscrollBehavior = state.saved.documentOverscrollBehavior;
}

/**
 * Acquire one hold on the document scroll lock. Returns an idempotent
 * release function: calling it more than once is a no-op, so effect
 * cleanups can never release another surface's hold.
 */
export function acquireDocumentScrollLock(
	doc: Document,
	options: DocumentScrollLockOptions = {},
): () => void {
	let state = lockStates.get(doc);
	if (!state) {
		const view = doc.defaultView;
		state = {
			count: 0,
			pinCount: 0,
			pinApplied: false,
			pinnedScrollY: 0,
			saved: captureStyles(doc),
			paddingProperty: doc.dir === 'rtl' ? 'paddingLeft' : 'paddingRight',
			scrollbarWidth: view ? Math.max(0, view.innerWidth - doc.documentElement.clientWidth) : 0,
		};
		lockStates.set(doc, state);
	}
	state.count += 1;
	if (options.pinBody) {
		state.pinCount += 1;
	}
	// Re-assert on every acquire: an external writer (e.g. React Aria's
	// popover prevent-scroll restoring the value it captured) may have
	// cleared an inline style while earlier holders were active.
	applyLockStyles(doc, state);

	let released = false;
	return () => {
		if (released) return;
		released = true;
		const current = lockStates.get(doc);
		if (!current) return;
		current.count = Math.max(0, current.count - 1);
		if (options.pinBody) {
			current.pinCount = Math.max(0, current.pinCount - 1);
			if (current.pinCount === 0) {
				unpinBody(doc, current);
			}
		}
		if (current.count === 0) {
			unpinBody(doc, current);
			restoreStyles(doc, current);
			lockStates.delete(doc);
		}
	};
}

/** Number of active holds on a document's scroll lock (diagnostics/tests). */
export function getDocumentScrollLockCount(doc: Document): number {
	return lockStates.get(doc)?.count ?? 0;
}

/**
 * Hold the document scroll lock while `enabled` is true. Layout
 * effect so the lock is in place before paint and so stack
 * transitions (top modal closing, settings becoming interactive
 * again) hand the lock over within the same commit; the exiting
 * modal keeps its own hold until it unmounts, so the count never
 * transiently reaches zero while any modal is on screen.
 */
export function useDocumentScrollLock(
	enabled: boolean,
	doc: Document | null | undefined,
	options: DocumentScrollLockOptions = {},
): void {
	const pinBody = options.pinBody ?? false;
	useLayoutEffect(() => {
		if (!enabled || doc == null) return undefined;
		return acquireDocumentScrollLock(doc, {pinBody});
	}, [enabled, doc, pinBody]);
}
