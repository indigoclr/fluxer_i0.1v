// SPDX-License-Identifier: AGPL-3.0-or-later

export interface ElementObserverLike {
	observe: (element: Element) => void;
	unobserve: (element: Element) => void;
}

/**
 * Reconcile an observer's element set with the elements that
 * exist NOW. Observing only the children present at mount goes
 * stale the moment the list re-parents/replaces children: new
 * children are never observed (their resizes are missed) and
 * removed children stay observed (the observer keeps them and
 * fires for detached nodes). Returns true when the set changed.
 * A throwing observe() does not mark the element observed, so
 * the next sync retries it instead of believing it is covered.
 */
export function syncObservedElements(
	observer: ElementObserverLike,
	observed: Set<Element>,
	current: Iterable<Element>,
): boolean {
	const next = new Set<Element>(current);
	let changed = false;
	for (const element of [...observed]) {
		if (next.has(element)) continue;
		observer.unobserve(element);
		observed.delete(element);
		changed = true;
	}
	for (const element of next) {
		if (observed.has(element)) continue;
		observer.observe(element);
		observed.add(element);
		changed = true;
	}
	return changed;
}
