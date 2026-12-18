// SPDX-License-Identifier: AGPL-3.0-or-later
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
	createDynamicDisplayRef,
	dynamicDisplayVisible,
	NUMERIC_READOUT_INTERVAL_MS,
	numericReadoutDue,
} from './DynamicDisplayVisibility';

describe('dynamicDisplayVisible', () => {
	it('runs only when document, viewport and CSS all show it', () => {
		expect(dynamicDisplayVisible({documentHidden: false, intersecting: true, cssVisible: true})).toBe(true);
		expect(dynamicDisplayVisible({documentHidden: true, intersecting: true, cssVisible: true})).toBe(false);
		expect(dynamicDisplayVisible({documentHidden: false, intersecting: false, cssVisible: true})).toBe(false);
		expect(dynamicDisplayVisible({documentHidden: false, intersecting: true, cssVisible: false})).toBe(false);
	});
});

describe('numericReadoutDue (~10 fps numeric text, bars stay display-rate)', () => {
	it('is due immediately, then only every interval', () => {
		expect(NUMERIC_READOUT_INTERVAL_MS).toBe(100);
		expect(numericReadoutDue(0, 1000)).toBe(true);
		expect(numericReadoutDue(1000, 1000)).toBe(false);
		expect(numericReadoutDue(1000, 1099)).toBe(false);
		expect(numericReadoutDue(1000, 1100)).toBe(true);
		expect(numericReadoutDue(1000, 5000)).toBe(true);
	});
});

// Regression (settings mixer meter dead, 2026-12-17): the settings
// tab renders a loading placeholder first, so a mount effect
// binding observeDynamicDisplay(rootRef.current) saw null,
// latched visible=false forever, and main never pushed levels to
// the visibly-open settings mixer. The callback ref must report
// the real visibility of an element that appears after mount.
describe('createDynamicDisplayRef (late-appearing root)', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	function stubDom(visibilityState: 'visible' | 'hidden' = 'visible') {
		const listeners = new Map<string, Set<() => void>>();
		vi.stubGlobal('document', {
			visibilityState,
			addEventListener: (type: string, fn: () => void) => {
				if (!listeners.has(type)) listeners.set(type, new Set());
				listeners.get(type)?.add(fn);
			},
			removeEventListener: (type: string, fn: () => void) => listeners.get(type)?.delete(fn),
		});
		vi.stubGlobal('window', {
			getComputedStyle: () => ({display: 'block', visibility: 'visible'}),
			innerWidth: 1000,
			innerHeight: 800,
		});
		const intersectionCallbacks: Array<(entries: Array<{isIntersecting: boolean}>) => void> = [];
		vi.stubGlobal(
			'IntersectionObserver',
			class {
				constructor(callback: (entries: Array<{isIntersecting: boolean}>) => void) {
					intersectionCallbacks.push(callback);
				}
				observe() {}
				disconnect() {}
			},
		);
		vi.stubGlobal(
			'MutationObserver',
			class {
				observe() {}
				disconnect() {}
			},
		);
		return {intersectionCallbacks};
	}

	const fakeElement = (
		cssVisible = true,
		rect: {left: number; top: number; right: number; bottom: number; width: number; height: number} | null = null,
	) =>
		({
			parentElement: null,
			checkVisibility: () => cssVisible,
			...(rect == null ? {} : {getBoundingClientRect: () => rect}),
		}) as unknown as HTMLElement;

	it('reports true when the root appears after an initial null', () => {
		stubDom();
		const seen: Array<boolean> = [];
		const ref = createDynamicDisplayRef((visible) => seen.push(visible));
		// No root yet: nothing reported (callers start fail-closed).
		ref(null);
		expect(seen).toEqual([]);
		// Profile finished loading: the real root mounts.
		ref(fakeElement());
		expect(seen).toEqual([true]);
	});

	it('rebinds on element swap and reports false on unmount', () => {
		stubDom();
		const seen: Array<boolean> = [];
		const ref = createDynamicDisplayRef((visible) => seen.push(visible));
		const loadingRoot = fakeElement();
		ref(loadingRoot);
		expect(seen).toEqual([true]);
		// Same element again: no rebind, no duplicate report.
		ref(loadingRoot);
		expect(seen).toEqual([true]);
		// Swap loading root -> loaded root (React: null, then new).
		ref(null);
		ref(fakeElement());
		expect(seen).toEqual([true, false, true]);
		ref(null);
		expect(seen).toEqual([true, false, true, false]);
	});

	it('still stops while actually invisible (hidden document / CSS-hidden / off-screen)', () => {
		stubDom('hidden');
		const seen: Array<boolean> = [];
		const ref = createDynamicDisplayRef((visible) => seen.push(visible));
		ref(fakeElement());
		expect(seen).toEqual([false]);

		const {intersectionCallbacks} = stubDom('visible');
		const seen2: Array<boolean> = [];
		const ref2 = createDynamicDisplayRef((visible) => seen2.push(visible));
		ref2(fakeElement(false));
		expect(seen2).toEqual([false]);

		const seen3: Array<boolean> = [];
		const ref3 = createDynamicDisplayRef((visible) => seen3.push(visible));
		ref3(fakeElement());
		expect(seen3).toEqual([true]);
		// Scrolls out of the viewport: gate closes; back in: resumes.
		intersectionCallbacks[intersectionCallbacks.length - 1]?.([{isIntersecting: false}]);
		expect(seen3).toEqual([true, false]);
		intersectionCallbacks[intersectionCallbacks.length - 1]?.([{isIntersecting: true}]);
		expect(seen3).toEqual([true, false, true]);
	});

	it('reports an off-screen mount hidden immediately, before the observer fires', () => {
		// Regression: intersecting defaulted to true until the
		// async IntersectionObserver callback, so every
		// off-screen mount reported visible once — a spurious
		// visible transition in the meter proof counters.
		stubDom();
		const seen: Array<boolean> = [];
		const ref = createDynamicDisplayRef((visible) => seen.push(visible));
		ref(fakeElement(true, {left: 0, top: 900, right: 100, bottom: 1000, width: 100, height: 100}));
		expect(seen).toEqual([false]);
		const seen2: Array<boolean> = [];
		const ref2 = createDynamicDisplayRef((visible) => seen2.push(visible));
		ref2(fakeElement(true, {left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100}));
		expect(seen2).toEqual([true]);
		// Zero-area (display:none-like) rect is hidden too.
		const seen3: Array<boolean> = [];
		const ref3 = createDynamicDisplayRef((visible) => seen3.push(visible));
		ref3(fakeElement(true, {left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0}));
		expect(seen3).toEqual([false]);
	});

	it('uses the newest record when one callback queues several', () => {
		const {intersectionCallbacks} = stubDom('visible');
		const seen: Array<boolean> = [];
		const ref = createDynamicDisplayRef((visible) => seen.push(visible));
		ref(fakeElement());
		expect(seen).toEqual([true]);
		// Scrolled out and back within one frame: the callback
		// carries [out, in]; reading entries[0] latched false
		// (meters dead) until the next intersection change.
		intersectionCallbacks[intersectionCallbacks.length - 1]?.([
			{isIntersecting: false},
			{isIntersecting: true},
		]);
		expect(seen).toEqual([true]);
		intersectionCallbacks[intersectionCallbacks.length - 1]?.([
			{isIntersecting: true},
			{isIntersecting: false},
		]);
		expect(seen).toEqual([true, false]);
	});
});
