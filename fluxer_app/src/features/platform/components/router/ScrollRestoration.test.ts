// SPDX-License-Identifier: AGPL-3.0-or-later

import {afterEach, describe, expect, it, vi} from 'vitest';

describe('ScrollRestoration', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.resetModules();
	});

	it('a failed history replaceState reuses one fallback key instead of minting per call', async () => {
		const listeners = new Map<string, () => void>();
		const scrollTo = vi.fn();
		vi.stubGlobal('window', {
			history: {
				state: null,
				scrollRestoration: 'auto',
				replaceState: () => {
					throw new Error('denied');
				},
			},
			location: {href: 'https://example.invalid/'},
			scrollX: 0,
			scrollY: 420,
			scrollTo,
			addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
			setTimeout: (fn: () => void) => {
				fn();
				return 1;
			},
			clearTimeout: () => undefined,
		});
		vi.stubGlobal('requestAnimationFrame', (fn: () => void) => fn());
		const {installScrollRestoration} = await import('./ScrollRestoration');
		installScrollRestoration();
		// Scroll snapshot, then popstate restore: with a fresh
		// random key per call the restore never finds the entry.
		listeners.get('scroll')?.();
		listeners.get('popstate')?.();
		expect(scrollTo).toHaveBeenCalledWith(0, 420);
	});
});
