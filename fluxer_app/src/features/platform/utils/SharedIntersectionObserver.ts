// SPDX-License-Identifier: AGPL-3.0-or-later

type Callback = (entry: IntersectionObserverEntry) => void;

interface SharedObserverState {
	key: string;
	observer: IntersectionObserver;
	// Per-element callback COUNTS, not a Set: the same callback may
	// hold two independent subscriptions (remount/reparent overlap),
	// and releasing one must not silently kill the other.
	callbacks: WeakMap<Element, Map<Callback, number>>;
	refCount: number;
}

interface ObserverOptions {
	root?: Element | null;
	rootMargin?: string;
	threshold?: number | Array<number>;
}

const pool = new Map<string, SharedObserverState>();

function thresholdKey(threshold: number | Array<number> | undefined): string {
	if (threshold === undefined) return '0';
	if (typeof threshold === 'number') return String(threshold);
	return threshold.join(',');
}

const rootIds = new WeakMap<Element, string>();
let rootIdCounter = 0;

function rootKey(root: Element | null | undefined): string {
	if (!root) return 'document';
	let id = rootIds.get(root);
	if (id === undefined) {
		id = `r${++rootIdCounter}`;
		rootIds.set(root, id);
	}
	return `el:${id}`;
}

function buildKey(options: ObserverOptions): string {
	return `${rootKey(options.root ?? null)}|${options.rootMargin ?? '0px'}|${thresholdKey(options.threshold)}`;
}

function acquirePooledObserver(options: ObserverOptions): SharedObserverState {
	const key = buildKey(options);
	let state = pool.get(key);
	if (state) return state;
	const callbacks = new WeakMap<Element, Map<Callback, number>>();
	const observer = new IntersectionObserver(
		(entries) => {
			for (let i = 0; i < entries.length; i++) {
				const entry = entries[i];
				const handlers = callbacks.get(entry.target);
				if (!handlers) continue;
				// Snapshot, then re-check: a callback may release itself
				// or a sibling (useNearViewport stops on first hit), and
				// a released subscription must not be called from the
				// same dispatch, nor a newly added one retroactively.
				for (const cb of [...handlers.keys()]) {
					if (callbacks.get(entry.target) !== handlers) break;
					if (!handlers.has(cb)) continue;
					try {
						cb(entry);
					} catch (error) {
						console.error('SharedIntersectionObserver callback threw:', error);
					}
				}
			}
		},
		{
			root: options.root ?? null,
			rootMargin: options.rootMargin,
			threshold: Array.isArray(options.threshold) ? options.threshold.slice() : options.threshold,
		},
	);
	state = {key, observer, callbacks, refCount: 0};
	pool.set(key, state);
	return state;
}

export function observeIntersection(element: Element, callback: Callback, options: ObserverOptions = {}): () => void {
	const state = acquirePooledObserver(options);
	let handlers = state.callbacks.get(element);
	if (!handlers) {
		try {
			state.observer.observe(element);
		} catch (error) {
			// Never poison the pool: the old order stored an empty
			// handler set BEFORE observe(), so one throwing observe
			// made every later subscription for that element skip
			// observe() and wait forever, and left a refCount-0
			// observer pooled for the session.
			if (state.refCount === 0 && pool.get(state.key) === state) {
				pool.delete(state.key);
				state.observer.disconnect();
			}
			throw error;
		}
		handlers = new Map();
		state.callbacks.set(element, handlers);
		state.refCount++;
	}
	handlers.set(callback, (handlers.get(callback) ?? 0) + 1);
	let released = false;
	return () => {
		// Idempotent and bound to THIS state/handlers, never re-looked
		// up by key: a stale release after disconnect+re-register
		// (unmount, reparent, remount) used to find the NEW pooled
		// observer and delete the live subscription with the same
		// element+callback.
		if (released) return;
		released = true;
		const count = handlers.get(callback);
		if (!count) return;
		if (count > 1) {
			handlers.set(callback, count - 1);
			return;
		}
		handlers.delete(callback);
		if (handlers.size > 0) return;
		if (state.callbacks.get(element) === handlers) state.callbacks.delete(element);
		state.observer.unobserve(element);
		state.refCount--;
		if (state.refCount === 0) {
			state.observer.disconnect();
			if (pool.get(state.key) === state) pool.delete(state.key);
		}
	};
}
