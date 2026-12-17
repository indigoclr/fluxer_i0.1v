// SPDX-License-Identifier: AGPL-3.0-or-later

import {makeObservable, observableRef, runInAction} from 'mobx';
import {useSyncExternalStore} from 'react';

export type StoreListener = () => void;

export interface StoreLike {
	subscribe(listener: StoreListener): () => void;
	getSnapshot(): number;
	getServerSnapshot(): number;
	getMobxSnapshot?(): number;
}

export class Store implements StoreLike {
	// Refcounted: the same listener subscribed twice (shared
	// callback, double effect) must survive one dispose.
	private listeners = new Map<StoreListener, number>();
	private storeVersion = 0;
	private updateDepth = 0;
	private pendingChange = false;

	constructor() {
		makeObservable<this, 'storeVersion'>(this, {
			storeVersion: observableRef,
		});
	}

	subscribe = (listener: StoreListener): (() => void) => {
		this.listeners.set(listener, (this.listeners.get(listener) ?? 0) + 1);
		let disposed = false;
		return () => {
			if (disposed) return;
			disposed = true;
			const count = this.listeners.get(listener);
			if (count == null) return;
			if (count > 1) {
				this.listeners.set(listener, count - 1);
			} else {
				this.listeners.delete(listener);
			}
		};
	};

	getSnapshot = (): number => this.storeVersion;

	getServerSnapshot = (): number => this.storeVersion;

	getMobxSnapshot = (): number => this.storeVersion;

	protected emitChange(): void {
		if (this.updateDepth > 0) {
			this.pendingChange = true;
			return;
		}
		this.publishChange();
	}

	protected update<T>(fn: () => T): T {
		this.updateDepth += 1;
		try {
			const result = runInAction(fn);
			this.pendingChange = true;
			return result;
		} finally {
			this.updateDepth -= 1;
			if (this.updateDepth === 0 && this.pendingChange) {
				this.pendingChange = false;
				this.publishChange();
			}
		}
	}

	private publishChange(): void {
		runInAction(() => {
			this.storeVersion += 1;
		});
		// One throwing listener must not block the rest or
		// propagate into the mutator after state already
		// changed (callers read that as a failed mutation).
		for (const listener of [...this.listeners.keys()]) {
			try {
				listener();
			} catch (error) {
				console.error('Store listener threw:', error);
			}
		}
	}
}

export function useStoreVersion(store: StoreLike): number {
	const externalVersion = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getServerSnapshot);
	return store.getMobxSnapshot?.() ?? externalVersion;
}
