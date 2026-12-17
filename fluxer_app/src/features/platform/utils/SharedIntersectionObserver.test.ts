// SPDX-License-Identifier: AGPL-3.0-or-later

import {syncObservedElements} from '@app/features/platform/utils/ObservedElementSync';
import {observeIntersection} from '@app/features/platform/utils/SharedIntersectionObserver';
import {trackViewportPlayback} from '@app/features/platform/utils/ViewportPlaybackRegistry';
import {afterEach, describe, expect, it, vi} from 'vitest';

class FakeIntersectionObserver {
	static instances: Array<FakeIntersectionObserver> = [];
	static failNextObserve = false;
	readonly observed = new Set<Element>();
	disconnected = false;
	constructor(private callback: IntersectionObserverCallback) {
		FakeIntersectionObserver.instances.push(this);
	}
	observe(element: Element): void {
		if (FakeIntersectionObserver.failNextObserve) {
			FakeIntersectionObserver.failNextObserve = false;
			throw new Error('observe failed');
		}
		this.observed.add(element);
	}
	unobserve(element: Element): void {
		this.observed.delete(element);
	}
	disconnect(): void {
		this.disconnected = true;
		this.observed.clear();
	}
	emit(element: Element): void {
		this.callback(
			[{target: element, isIntersecting: true, intersectionRatio: 1} as IntersectionObserverEntry],
			this as unknown as IntersectionObserver,
		);
	}
}

function installFake(): typeof FakeIntersectionObserver {
	FakeIntersectionObserver.instances = [];
	FakeIntersectionObserver.failNextObserve = false;
	vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
	return FakeIntersectionObserver;
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('observeIntersection subscription identity', () => {
	it('releasing one of two same-callback subscriptions keeps the other', () => {
		const Fake = installFake();
		const element = {} as Element;
		const callback = vi.fn();
		const releaseFirst = observeIntersection(element, callback);
		const releaseSecond = observeIntersection(element, callback);
		releaseFirst();
		Fake.instances[0]!.emit(element);
		expect(callback).toHaveBeenCalledTimes(1);
		releaseSecond();
		expect(Fake.instances[0]!.disconnected).toBe(true);
	});

	it('a stale double-release cannot delete a re-registered subscription', () => {
		const Fake = installFake();
		const element = {} as Element;
		const callback = vi.fn();
		const releaseOld = observeIntersection(element, callback);
		releaseOld();
		const releaseNew = observeIntersection(element, callback);
		releaseOld();
		expect(Fake.instances).toHaveLength(2);
		Fake.instances[1]!.emit(element);
		expect(callback).toHaveBeenCalledTimes(1);
		releaseNew();
	});

	it('a throwing observe does not poison later subscriptions for the element', () => {
		const Fake = installFake();
		const element = {} as Element;
		const callback = vi.fn();
		Fake.failNextObserve = true;
		expect(() => observeIntersection(element, callback)).toThrow('observe failed');
		const release = observeIntersection(element, callback);
		const live = Fake.instances[Fake.instances.length - 1]!;
		expect(live.observed.has(element)).toBe(true);
		live.emit(element);
		expect(callback).toHaveBeenCalledTimes(1);
		release();
	});

	it('a callback released during dispatch is not called from that dispatch', () => {
		const Fake = installFake();
		const element = {} as Element;
		const sibling = vi.fn();
		let releaseSibling: (() => void) | null = null;
		const releaseFirst = observeIntersection(element, () => releaseSibling?.());
		releaseSibling = observeIntersection(element, sibling);
		Fake.instances[0]!.emit(element);
		expect(sibling).not.toHaveBeenCalled();
		releaseFirst();
	});
});

describe('trackViewportPlayback rollback', () => {
	it('a throwing observe leaves the element trackable again', () => {
		installFake();
		const element = {} as Element;
		FakeIntersectionObserver.failNextObserve = true;
		expect(() => trackViewportPlayback(element, vi.fn())).toThrow('observe failed');
		const untrack = trackViewportPlayback(element, vi.fn());
		untrack();
	});
});

describe('syncObservedElements re-parenting', () => {
	it('observes added children and unobserves removed ones', () => {
		const a = {} as Element;
		const b = {} as Element;
		const c = {} as Element;
		const observer = {observe: vi.fn(), unobserve: vi.fn()};
		const observed = new Set<Element>();
		expect(syncObservedElements(observer, observed, [a, b])).toBe(true);
		expect(syncObservedElements(observer, observed, [b, c])).toBe(true);
		expect(observer.unobserve).toHaveBeenCalledWith(a);
		expect(observer.observe).toHaveBeenCalledWith(c);
		expect([...observed]).toEqual([b, c]);
		expect(syncObservedElements(observer, observed, [c, b])).toBe(false);
	});

	it('a throwing observe is retried on the next sync', () => {
		const a = {} as Element;
		let fail = true;
		const observer = {
			observe: vi.fn(() => {
				if (fail) throw new Error('observe failed');
			}),
			unobserve: vi.fn(),
		};
		const observed = new Set<Element>();
		expect(() => syncObservedElements(observer, observed, [a])).toThrow('observe failed');
		expect(observed.has(a)).toBe(false);
		fail = false;
		expect(syncObservedElements(observer, observed, [a])).toBe(true);
		expect(observed.has(a)).toBe(true);
	});
});
