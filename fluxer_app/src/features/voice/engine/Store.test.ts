// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it, vi} from 'vitest';
import {Store} from './Store';

class ProbeStore extends Store {
	bump(): void {
		this.update(() => undefined);
	}
}

describe('Store listener registry', () => {
	it('refcounts a listener subscribed twice', () => {
		const store = new ProbeStore();
		const listener = vi.fn();
		const disposeA = store.subscribe(listener);
		const disposeB = store.subscribe(listener);
		disposeA();
		store.bump();
		expect(listener).toHaveBeenCalledTimes(1);
		disposeB();
		store.bump();
		expect(listener).toHaveBeenCalledTimes(1);
	});

	it('a throwing listener does not block later listeners or the mutator', () => {
		const store = new ProbeStore();
		const after = vi.fn();
		store.subscribe(() => {
			throw new Error('listener boom');
		});
		store.subscribe(after);
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
		try {
			expect(() => store.bump()).not.toThrow();
		} finally {
			errorSpy.mockRestore();
		}
		expect(after).toHaveBeenCalledTimes(1);
	});
});
