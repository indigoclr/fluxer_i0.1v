// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {
	createSettingsSearchReachOwner,
	createSettingsSectionReachGate,
	createSettingsSectionReachOwner,
	findReachableSettingsSectionElement,
	findSettingsSectionElement,
	isSettingsSectionExpanded,
	isSettingsSectionInScrollView,
	settingsSectionReachFailureText,
} from './SettingsSectionReach';

/** Minimal element double: the reach proof scans descendants
 * for the toggle's aria-controls/aria-expanded and the
 * mounted content id, and reads client rects (with height)
 * plus computed visibility for display. */
function fakeSection(
	toggleExpanded: string | null,
	contentMounted: boolean,
	rects = 1,
	options: {contentHeight?: number; extraToggleExpanded?: string; visibility?: string} = {},
): HTMLElement {
	const contentId = 'studio-bridge-diagnostics-content';
	const descendants: Array<Record<string, unknown>> = [];
	const toggle = (expanded: string) => ({
		id: '',
		getAttribute: (name: string) =>
			name === 'aria-controls' ? contentId : name === 'aria-expanded' ? expanded : null,
	});
	if (toggleExpanded != null) descendants.push(toggle(toggleExpanded));
	if (options.extraToggleExpanded != null) descendants.push(toggle(options.extraToggleExpanded));
	if (contentMounted) {
		const height = options.contentHeight ?? 40;
		descendants.push({
			id: contentId,
			getAttribute: () => null,
			getClientRects: () => [{height, width: 200}],
		});
	}
	return {
		querySelectorAll: () => descendants,
		getClientRects: () => Array.from({length: rects}, () => ({height: 60, width: 200})),
		ownerDocument:
			options.visibility == null
				? undefined
				: {
						defaultView: {
							getComputedStyle: () => ({display: 'block', visibility: options.visibility}),
						},
					},
	} as unknown as HTMLElement;
}

describe('settings section reach', () => {
	it('a plain section is reachable once it is rendered', () => {
		expect(isSettingsSectionExpanded(fakeSection(null, false), 'studio-bridge-diagnostics')).toBe(true);
	});

	it('a collapsed accordion heading is not reach proof', () => {
		expect(isSettingsSectionExpanded(fakeSection('false', false), 'studio-bridge-diagnostics')).toBe(false);
	});

	it('expanded toggle without mounted content is not yet proof', () => {
		// Children mount a render after aria-expanded flips;
		// claiming reach here lands before the diagnostics
		// read (or matched control) exists.
		expect(isSettingsSectionExpanded(fakeSection('true', false), 'studio-bridge-diagnostics')).toBe(false);
		expect(isSettingsSectionExpanded(fakeSection('true', true), 'studio-bridge-diagnostics')).toBe(true);
	});

	it('content kept mounted by the collapse exit animation is not proof', () => {
		expect(isSettingsSectionExpanded(fakeSection('false', true), 'studio-bridge-diagnostics')).toBe(false);
	});

	it('a display:none copy is never reachable', () => {
		expect(isSettingsSectionExpanded(fakeSection(null, false, 0), 'studio-bridge-diagnostics')).toBe(false);
		expect(isSettingsSectionExpanded(fakeSection('true', true, 0), 'studio-bridge-diagnostics')).toBe(false);
	});

	it('mounted but height:0 / visibility:hidden content is not proof', () => {
		// Expand-spring start (height 0) and a hidden retained
		// copy both mount content with aria-expanded=true while
		// the user sees nothing.
		expect(
			isSettingsSectionExpanded(
				fakeSection('true', true, 1, {contentHeight: 0}),
				'studio-bridge-diagnostics',
			),
		).toBe(false);
		expect(
			isSettingsSectionExpanded(
				fakeSection('true', true, 1, {visibility: 'hidden'}),
				'studio-bridge-diagnostics',
			),
		).toBe(false);
	});

	it('a contradictory duplicate toggle does not prove expansion', () => {
		expect(
			isSettingsSectionExpanded(
				fakeSection('false', true, 1, {extraToggleExpanded: 'true'}),
				'studio-bridge-diagnostics',
			),
		).toBe(false);
		expect(
			isSettingsSectionExpanded(
				fakeSection('true', true, 1, {extraToggleExpanded: 'true'}),
				'studio-bridge-diagnostics',
			),
		).toBe(true);
	});

	it('heading must land inside the scroll container viewport', () => {
		const container = {
			getClientRects: () => [{height: 400, width: 300}],
			getBoundingClientRect: () => ({top: 100, bottom: 500}),
		};
		const sectionAt = (top: number) =>
			({
				closest: () => container,
				getBoundingClientRect: () => ({top, bottom: top + 60}),
			}) as unknown as HTMLElement;
		expect(isSettingsSectionInScrollView(sectionAt(124))).toBe(true);
		// Below the fold: expanded and existent, never landed.
		expect(isSettingsSectionInScrollView(sectionAt(900))).toBe(false);
		// Scrolled far past: only the tail could be in view.
		expect(isSettingsSectionInScrollView(sectionAt(-400))).toBe(false);
		const noContainer = {closest: () => null} as unknown as HTMLElement;
		expect(isSettingsSectionInScrollView(noContainer)).toBe(false);
	});

	it('a selector-hostile section id does not throw', () => {
		const hostile = 'x"] [data-evil="1';
		expect(() => isSettingsSectionExpanded(fakeSection('false', false), hostile)).not.toThrow();
		expect(isSettingsSectionExpanded(fakeSection(null, false), hostile)).toBe(true);
	});

	it('finds the copy inside the caller root, skipping duplicates elsewhere', () => {
		class FakeElement {
			constructor(readonly id: string) {}
		}
		const original = (globalThis as {HTMLElement?: unknown}).HTMLElement;
		(globalThis as {HTMLElement?: unknown}).HTMLElement = FakeElement;
		try {
			const hiddenCopy = new FakeElement('studio-bridge-diagnostics');
			const visibleCopy = new FakeElement('studio-bridge-diagnostics');
			const root = {
				querySelectorAll: () => [new FakeElement('other'), hiddenCopy, visibleCopy],
			} as unknown as ParentNode;
			expect(findSettingsSectionElement(root, 'studio-bridge-diagnostics')).toBe(hiddenCopy);
			expect(
				findSettingsSectionElement(
					root,
					'studio-bridge-diagnostics',
					(element) => (element as unknown) === visibleCopy,
				),
			).toBe(visibleCopy);
			expect(findSettingsSectionElement(root, 'missing')).toBeNull();
			expect(findSettingsSectionElement(null, 'studio-bridge-diagnostics')).toBeNull();
		} finally {
			(globalThis as {HTMLElement?: unknown}).HTMLElement = original;
		}
	});

	it('reachable search scans past a hidden duplicate to the visible copy', () => {
		class FakeElement {
			constructor(
				readonly id: string,
				private readonly expanded: boolean,
			) {}
			getClientRects() {
				return this.expanded ? [{height: 60, width: 200}] : [];
			}
			querySelectorAll() {
				return this.expanded
					? [
							{
								id: '',
								getAttribute: (name: string) =>
									name === 'aria-controls'
										? 'studio-bridge-diagnostics-content'
										: name === 'aria-expanded'
											? 'true'
											: null,
							},
							{
								id: 'studio-bridge-diagnostics-content',
								getAttribute: () => null,
								getClientRects: () => [{height: 40, width: 200}],
							},
						]
					: [];
			}
		}
		const original = (globalThis as {HTMLElement?: unknown}).HTMLElement;
		(globalThis as {HTMLElement?: unknown}).HTMLElement = FakeElement;
		try {
			const hiddenCopy = new FakeElement('studio-bridge-diagnostics', false);
			const visibleCopy = new FakeElement('studio-bridge-diagnostics', true);
			const root = {
				querySelectorAll: () => [hiddenCopy, visibleCopy],
			} as unknown as ParentNode;
			// First-duplicate lookup returns the hidden copy…
			expect(findSettingsSectionElement(root, 'studio-bridge-diagnostics')).toBe(hiddenCopy);
			// …reachable lookup proves the copy the user can see.
			expect(findReachableSettingsSectionElement(root, 'studio-bridge-diagnostics')).toBe(
				visibleCopy,
			);
			const onlyHidden = {
				querySelectorAll: () => [hiddenCopy],
			} as unknown as ParentNode;
			expect(findReachableSettingsSectionElement(onlyHidden, 'studio-bridge-diagnostics')).toBeNull();
		} finally {
			(globalThis as {HTMLElement?: unknown}).HTMLElement = original;
		}
	});

	it('consumption is once per generation and never eats a newer intent', () => {
		const gate = createSettingsSectionReachGate();
		const first = gate.begin();
		expect(gate.claim(first)).toBe(true);
		// Frame + interval both firing for the same intent.
		expect(gate.claim(first)).toBe(false);
		const second = gate.begin();
		// A late tick from the first intent must not claim the second.
		expect(gate.claim(first)).toBe(false);
		expect(gate.isLive(second)).toBe(true);
		expect(gate.claim(second, 'expired')).toBe(true);
		expect(gate.isLive(second)).toBe(false);
		expect(gate.counters()).toEqual({intents: 2, reached: 1, expired: 1, superseded: 0});
	});

	it('superseded and invalidated intents are counted, not silently dropped', () => {
		const gate = createSettingsSectionReachGate();
		const first = gate.begin();
		const second = gate.begin();
		expect(gate.claim(first)).toBe(false);
		gate.invalidate();
		expect(gate.isLive(second)).toBe(false);
		expect(gate.claim(second)).toBe(false);
		// Invalidating with nothing live counts nothing.
		gate.invalidate();
		expect(gate.counters()).toEqual({intents: 2, reached: 0, expired: 0, superseded: 2});
	});

	it('expiry failure is named with section, attempts, deadline and counters', () => {
		const text = settingsSectionReachFailureText('studio-bridge-diagnostics', 50, {
			intents: 3,
			reached: 1,
			expired: 1,
			superseded: 1,
		});
		expect(text).toContain('settings-section-navigation-timeout');
		expect(text).toContain('studio-bridge-diagnostics');
		expect(text).toContain('試行50回');
		expect(text).toContain('期限5000ms');
		expect(text).toContain('到達意図3件（到達1・満了1・上書き1）');
	});

	it('shared owner resumes the same intent across surfaces without restarting the deadline', () => {
		const owner = createSettingsSectionReachOwner();
		const first = owner.beginOrResume('studio-bridge-diagnostics', 10_000);
		expect(first.resumed).toBe(false);
		expect(owner.recordAttempt(first.generation)).toBe(1);
		expect(owner.recordAttempt(first.generation)).toBe(2);
		// Surface switch (desktop<->mobile remount): same
		// generation, original anchor, attempts carried over.
		const resumed = owner.beginOrResume('studio-bridge-diagnostics', 13_000);
		expect(resumed.resumed).toBe(true);
		expect(resumed.generation).toBe(first.generation);
		expect(resumed.startedAtMs).toBe(10_000);
		expect(resumed.attempts).toBe(2);
		expect(owner.counters().intents).toBe(1);
		// A different section supersedes, counted.
		const other = owner.beginOrResume('other-section', 13_500);
		expect(other.resumed).toBe(false);
		expect(owner.counters()).toEqual({intents: 2, reached: 0, expired: 0, superseded: 1});
		// An intent abandoned far past the deadline is settled
		// expired in the counters (not superseded) and replaced
		// by a fresh intent instead of expiring instantly.
		const stale = owner.beginOrResume('other-section', 13_500 + 60_000);
		expect(stale.resumed).toBe(false);
		expect(stale.startedAtMs).toBe(73_500);
		expect(owner.counters().expired).toBe(1);
		expect(owner.claim(stale.generation, 'expired')).toBe(true);
		expect(owner.counters().expired).toBe(2);
	});

	it('landing proof rejects horizontal off-canvas, slivers and off-window containers', () => {
		const container = {
			getClientRects: () => [{height: 400, width: 300}],
			getBoundingClientRect: () => ({top: 100, bottom: 500, left: 0, right: 300}),
		};
		const sectionAt = (rect: Record<string, number>) =>
			({
				closest: () => container,
				getBoundingClientRect: () => rect,
			}) as unknown as HTMLElement;
		expect(
			isSettingsSectionInScrollView(sectionAt({top: 124, bottom: 300, left: 0, right: 300})),
		).toBe(true);
		// Slid off sideways (mobile pane transition).
		expect(
			isSettingsSectionInScrollView(sectionAt({top: 124, bottom: 300, left: 400, right: 700})),
		).toBe(false);
		// 1 px sliver at the container bottom edge.
		expect(
			isSettingsSectionInScrollView(sectionAt({top: 499, bottom: 560, left: 0, right: 300})),
		).toBe(false);
		// Bottom already scrolled above the container.
		expect(
			isSettingsSectionInScrollView(sectionAt({top: 80, bottom: 95, left: 0, right: 300})),
		).toBe(false);
	});
	it('surface switch straddling the deadline resumes the anchor and expires by name', () => {
		const owner = createSettingsSectionReachOwner();
		const first = owner.beginOrResume('studio-bridge-diagnostics', 10_000);
		// Switch remounts 200 ms after the deadline: no fresh 5 s.
		const resumed = owner.beginOrResume('studio-bridge-diagnostics', 15_200);
		expect(resumed.resumed).toBe(true);
		expect(resumed.generation).toBe(first.generation);
		expect(resumed.startedAtMs).toBe(10_000);
		// Late landing converts to expiry in the counters.
		expect(owner.claim(resumed.generation, 'reached', 15_200)).toBe(true);
		expect(owner.counters()).toEqual({intents: 1, reached: 0, expired: 1, superseded: 0});
		// Clock skew never postpones: the skewed intent settles
		// expired and a fresh one begins.
		const skewed = owner.beginOrResume('studio-bridge-diagnostics', 20_000);
		const afterSkew = owner.beginOrResume('studio-bridge-diagnostics', 19_000);
		expect(afterSkew.resumed).toBe(false);
		expect(afterSkew.generation).not.toBe(skewed.generation);
		expect(owner.counters().expired).toBe(2);
		// Abandonment after the deadline counts expired.
		owner.invalidate(19_000 + 6_000);
		expect(owner.counters().expired).toBe(3);
		expect(owner.counters().superseded).toBe(0);
	});

	it('effective opacity product and full clip-path are not visible', () => {
		const make = (opacities: Array<string>, clipPath?: string) => {
			let parent: Record<string, unknown> | null = null;
			const nodes = opacities.map((opacity) => {
				const node: Record<string, unknown> = {opacity, clipPath, parentElement: null};
				if (parent != null) parent.parentElement = node;
				parent = node;
				return node;
			});
			const element = {
				querySelectorAll: () => [],
				getClientRects: () => [{height: 60, width: 200}],
				parentElement: nodes[1] ?? null,
				ownerDocument: {
					defaultView: {
						getComputedStyle: (node: Record<string, unknown>) => ({
							display: 'block',
							visibility: 'visible',
							opacity: node === element ? opacities[0] : node.opacity,
							clipPath: node === element ? clipPath : undefined,
						}),
					},
				},
			};
			return element as unknown as HTMLElement;
		};
		// Two nested 0.1 fades render at 0.01.
		expect(isSettingsSectionExpanded(make(['0.1', '0.1']), 'x')).toBe(false);
		expect(isSettingsSectionExpanded(make(['0.5', '0.5']), 'x')).toBe(true);
		expect(isSettingsSectionExpanded(make(['1'], 'inset(50% 0% 50% 0%)'), 'x')).toBe(false);
		expect(isSettingsSectionExpanded(make(['1'], 'inset(10% 0% 10% 0%)'), 'x')).toBe(true);
	});

	it('landing proof rejects window slivers and clipping-wrapper slivers', () => {
		const container = {
			getClientRects: () => [{height: 400, width: 300}],
			getBoundingClientRect: () => ({top: 100, bottom: 500, left: 0, right: 300}),
		};
		const view = {
			innerWidth: 300,
			innerHeight: 200,
			getComputedStyle: (node: Record<string, unknown>) => node.style ?? {},
		};
		const sectionAt = (rect: Record<string, number>, parent?: Record<string, unknown>) =>
			({
				closest: () => container,
				getBoundingClientRect: () => rect,
				parentElement: parent ?? null,
				ownerDocument: {defaultView: view},
			}) as unknown as HTMLElement;
		// Heading inside the container but below the window fold.
		expect(
			isSettingsSectionInScrollView(sectionAt({top: 300, bottom: 360, left: 0, right: 300})),
		).toBe(false);
		// 2 px horizontal sliver inside the container.
		expect(
			isSettingsSectionInScrollView(sectionAt({top: 124, bottom: 300, left: 298, right: 500})),
		).toBe(false);
		// Painted through a 2 px overflow-hidden wrapper slot.
		const wrapper = {
			style: {overflowY: 'hidden', overflowX: 'visible'},
			getBoundingClientRect: () => ({top: 124, bottom: 126, left: 0, right: 300}),
			parentElement: null,
		};
		expect(
			isSettingsSectionInScrollView(
				sectionAt({top: 124, bottom: 300, left: 0, right: 300}, wrapper),
			),
		).toBe(false);
		expect(
			isSettingsSectionInScrollView(sectionAt({top: 124, bottom: 190, left: 0, right: 300})),
		).toBe(true);
	});
	it('landing proof rejects occlusion and nested-scroller clipping', () => {
		const container = {
			getClientRects: () => [{height: 400, width: 300}],
			getBoundingClientRect: () => ({top: 100, bottom: 500, left: 0, right: 300}),
			parentElement: null,
		};
		const view = {
			innerWidth: 300,
			innerHeight: 600,
			getComputedStyle: (node: Record<string, unknown>) => node.style ?? {},
		};
		const makeSection = (
			hit: unknown,
			parent?: Record<string, unknown>,
		): HTMLElement => {
			const section: Record<string, unknown> = {
				closest: () => container,
				getBoundingClientRect: () => ({top: 124, bottom: 300, left: 0, right: 300}),
				parentElement: parent ?? null,
				contains: (other: unknown) => other === section,
				ownerDocument: {
					defaultView: view,
					elementFromPoint: () => hit,
				},
			};
			return section as unknown as HTMLElement;
		};
		// Geometry inside the container, but another surface
		// paints over every sampled point.
		expect(isSettingsSectionInScrollView(makeSection({contains: () => false}))).toBe(false);
		// A hit on the section itself proves an uncovered spot;
		// a null hit is inconclusive, not a false expiry.
		const own = makeSection(null);
		(own as unknown as {ownerDocument: {elementFromPoint: () => unknown}}).ownerDocument.elementFromPoint =
			() => own;
		expect(isSettingsSectionInScrollView(own)).toBe(true);
		expect(isSettingsSectionInScrollView(makeSection(null))).toBe(true);
		// Nested overflow:auto scroller clipping the section to
		// a sliver, although the settings container contains it.
		const nestedScroller = {
			style: {overflowY: 'auto', overflowX: 'visible'},
			getBoundingClientRect: () => ({top: 124, bottom: 126, left: 0, right: 300}),
			parentElement: null,
		};
		expect(
			isSettingsSectionInScrollView(makeSection(null, nestedScroller)),
		).toBe(false);
	});

	it('px clip-path, zero circle, filter opacity and content-visibility are not visible', () => {
		const make = (style: Record<string, string>) =>
			({
				querySelectorAll: () => [],
				getClientRects: () => [{height: 300, width: 300}],
				getBoundingClientRect: () => ({top: 0, bottom: 300, left: 0, right: 300, width: 300, height: 300}),
				parentElement: null,
				ownerDocument: {
					defaultView: {
						getComputedStyle: () => ({
							display: 'block',
							visibility: 'visible',
							opacity: '1',
							...style,
						}),
					},
				},
			}) as unknown as HTMLElement;
		expect(isSettingsSectionExpanded(make({clipPath: 'inset(0px 0px 400px 0px)'}), 'x')).toBe(false);
		expect(isSettingsSectionExpanded(make({clipPath: 'inset(0px 0px 100px 0px)'}), 'x')).toBe(true);
		expect(isSettingsSectionExpanded(make({clipPath: 'circle(0px at center)'}), 'x')).toBe(false);
		expect(isSettingsSectionExpanded(make({filter: 'opacity(0)'}), 'x')).toBe(false);
		expect(isSettingsSectionExpanded(make({filter: 'opacity(50%)'}), 'x')).toBe(true);
		expect(isSettingsSectionExpanded(make({contentVisibility: 'hidden'}), 'x')).toBe(false);
	});

	it('same section in a different tab is a fresh intent; unknown scope resumes', () => {
		const owner = createSettingsSectionReachOwner();
		owner.beginOrResume('studio-bridge-diagnostics', 10_000, 'studio');
		// Breakpoint switch: same tab scope resumes the anchor.
		const resumed = owner.beginOrResume('studio-bridge-diagnostics', 14_000, 'studio');
		expect(resumed.resumed).toBe(true);
		expect(resumed.startedAtMs).toBe(10_000);
		// Same section id clicked in another tab near the old
		// deadline: a fresh intent, not an instant expiry.
		const otherTab = owner.beginOrResume('studio-bridge-diagnostics', 14_900, 'advanced');
		expect(otherTab.resumed).toBe(false);
		expect(otherTab.startedAtMs).toBe(14_900);
		expect(owner.counters().superseded).toBe(1);
		// Mobile root (unknown scope) resumes and adopts.
		const root = owner.beginOrResume('other', 16_000, '');
		const adopted = owner.beginOrResume('other', 17_000, 'studio');
		expect(adopted.resumed).toBe(true);
		expect(adopted.generation).toBe(root.generation);
		expect(adopted.scope).toBe('studio');
		// A different tab after the deadline counts expired,
		// never superseded.
		owner.beginOrResume('other', 22_200, 'advanced');
		expect(owner.counters().expired).toBe(1);
	});

	it('search owner survives unmount churn, caps extensions and settles clear', () => {
		const owner = createSettingsSearchReachOwner();
		const first = owner.beginOrResume('diag', ['a'], 10_000);
		expect(first.deadlineAtMs).toBe(15_000);
		owner.recordAttempt(first.generation, 11_000);
		// Remount / matched-set churn under the same query:
		// same generation, anchor and attempts.
		const churned = owner.beginOrResume('diag', ['a'], 12_000);
		expect(churned.generation).toBe(first.generation);
		expect(churned.attempts).toBe(1);
		expect(churned.deadlineAtMs).toBe(15_000);
		// A never-seen section late in the window extends only
		// to the cap (anchor + 2*deadline).
		const extended = owner.beginOrResume('diag', ['a', 'b'], 14_900);
		expect(extended.deadlineAtMs).toBe(15_900);
		// Re-adding a seen section extends nothing.
		expect(owner.beginOrResume('diag', ['b', 'a'], 15_500).deadlineAtMs).toBe(15_900);
		expect(owner.claim(first.generation, 'reached', 15_800)).toBe(true);
		// New sections after termination get a bounded window
		// under the cap, not an instant expiry / fresh 5 s.
		const late = owner.beginOrResume('diag', ['a', 'b', 'c'], 19_000);
		expect(late.generation).not.toBe(first.generation);
		expect(late.deadlineAtMs).toBe(20_000);
		// Late landing past the cap converts to expiry.
		expect(owner.claim(late.generation, 'reached', 20_200)).toBe(true);
		expect(owner.counters()).toEqual({intents: 2, reached: 1, expired: 1, superseded: 0});
		// Clear settles a live intent; counters persist.
		const again = owner.beginOrResume('other', ['x'], 30_000);
		owner.clear(31_000);
		expect(owner.isLive(again.generation)).toBe(false);
		expect(owner.counters().superseded).toBe(1);
		expect(owner.peek()).toBeNull();
		// Same query in a later session (untouched > 2x
		// deadline) starts fresh instead of inheriting the
		// dead anchor; the abandoned live intent expires.
		const stale = owner.beginOrResume('diag', ['a'], 40_000);
		const fresh = owner.beginOrResume('diag', ['a'], 40_000 + 10_001);
		expect(fresh.resumed).toBe(false);
		expect(fresh.startedAtMs).toBe(50_001);
		expect(owner.isLive(stale.generation)).toBe(false);
		expect(owner.counters().expired).toBe(2);
	});
});

describe('settings section reach (audit round: degenerate visibility / owner settling)', () => {
	it('degenerate clip shapes, round inset and stacked filter opacity are not visible', () => {
		const make = (style: Record<string, string>) =>
			({
				querySelectorAll: () => [],
				getClientRects: () => [{height: 300, width: 300}],
				getBoundingClientRect: () => ({top: 0, bottom: 300, left: 0, right: 300, width: 300, height: 300}),
				parentElement: null,
				ownerDocument: {
					defaultView: {
						getComputedStyle: () => ({
							display: 'block',
							visibility: 'visible',
							opacity: '1',
							...style,
						}),
					},
				},
			}) as unknown as HTMLElement;
		expect(isSettingsSectionExpanded(make({clipPath: 'inset(50% round 12px)'}), 'x')).toBe(false);
		expect(isSettingsSectionExpanded(make({clipPath: 'polygon(0px 0px, 0px 0px, 0px 0px)'}), 'x')).toBe(false);
		expect(isSettingsSectionExpanded(make({clipPath: 'rect(0px 300px 0px 0px)'}), 'x')).toBe(false);
		expect(isSettingsSectionExpanded(make({clipPath: 'xywh(0px 0px 0px 300px)'}), 'x')).toBe(false);
		expect(isSettingsSectionExpanded(make({clipPath: 'xywh(0px 0px 300px 300px)'}), 'x')).toBe(true);
		// Every opacity() in the filter list multiplies.
		expect(isSettingsSectionExpanded(make({filter: 'opacity(1) opacity(0)'}), 'x')).toBe(false);
		expect(isSettingsSectionExpanded(make({filter: 'opacity(50%) opacity(50%)'}), 'x')).toBe(true);
		expect(isSettingsSectionExpanded(make({maskImage: 'linear-gradient(#000,#000)', maskSize: '0px 0px'}), 'x')).toBe(false);
	});

	it('search intent does not resurrect after termination with the same matched set', () => {
		const owner = createSettingsSearchReachOwner();
		const first = owner.beginOrResume('diag', ['a'], 10_000);
		expect(owner.claim(first.generation, 'expired', 15_100)).toBe(true);
		// Remount (breakpoint switch) with the same set: the
		// settled expiry is re-shown, not re-run to a reach.
		const remounted = owner.beginOrResume('diag', ['a'], 16_000);
		expect(remounted.generation).toBe(first.generation);
		expect(remounted.outcome).toBe('expired');
		expect(owner.isLive(remounted.generation)).toBe(false);
		expect(owner.counters()).toEqual({intents: 1, reached: 0, expired: 1, superseded: 0});
		// Dead-generation attempts neither accrue nor refresh
		// last-seen, so a later session starts fresh.
		expect(owner.recordAttempt(first.generation, 25_000)).toBe(0);
		const fresh = owner.beginOrResume('diag', ['a'], 26_001);
		expect(fresh.resumed).toBe(false);
		expect(fresh.startedAtMs).toBe(26_001);
		// Reached + same set also stays settled (manual
		// collapse is not fought across a remount).
		expect(owner.claim(fresh.generation, 'reached', 27_000)).toBe(true);
		const afterReach = owner.beginOrResume('diag', ['a'], 28_000);
		expect(afterReach.generation).toBe(fresh.generation);
		expect(afterReach.outcome).toBe('reached');
		expect(owner.counters().intents).toBe(2);
	});

	it('section owner settles late abandonment/begin as expiry and ignores dead attempts', () => {
		const owner = createSettingsSectionReachOwner();
		const first = owner.beginOrResume('a', 10_000, 'studio');
		owner.recordAttempt(first.generation);
		expect(owner.claim(first.generation, 'reached', 11_000)).toBe(true);
		expect(owner.recordAttempt(first.generation)).toBe(0);
		const second = owner.beginOrResume('b', 20_000, 'studio');
		owner.invalidate(26_000);
		expect(owner.counters().expired).toBe(1);
		expect(owner.counters().superseded).toBe(0);
		expect(owner.isLive(second.generation)).toBe(false);
		const third = owner.beginOrResume('c', 30_000, 'studio');
		owner.begin(36_000);
		expect(owner.counters().expired).toBe(2);
		expect(owner.isLive(third.generation)).toBe(false);
		// Non-finite clock anchors already-expired, never NaN.
		const skewed = owner.beginOrResume('d', Number.NaN, 'studio');
		expect(Number.isFinite(skewed.startedAtMs)).toBe(true);
		expect(owner.claim(skewed.generation, 'reached', 40_000)).toBe(true);
		expect(owner.counters().expired).toBe(3);
	});
});

describe('settings section reach (audit round: degenerate paint / settled owner)', () => {
	const make = (style: Record<string, string>) =>
		({
			querySelectorAll: () => [],
			getClientRects: () => [{height: 300, width: 300}],
			getBoundingClientRect: () => ({top: 0, bottom: 300, left: 0, right: 300, width: 300, height: 300}),
			parentElement: null,
			ownerDocument: {
				defaultView: {
					getComputedStyle: () => ({
						display: 'block',
						visibility: 'visible',
						opacity: '1',
						...style,
					}),
				},
			},
		}) as unknown as HTMLElement;

	it('zero-area polygon, zero second ellipse radius and transparent mask are not visible', () => {
		// Collinear / repeated points enclose no area although
		// no two points need coincide.
		expect(isSettingsSectionExpanded(make({clipPath: 'polygon(0px 0px, 300px 0px, 0px 0px)'}), 'x')).toBe(false);
		expect(isSettingsSectionExpanded(make({clipPath: 'polygon(0px 0px, 150px 150px, 300px 300px)'}), 'x')).toBe(false);
		expect(isSettingsSectionExpanded(make({clipPath: 'polygon(0px 0px, 300px 0px, 300px 300px)'}), 'x')).toBe(true);
		expect(isSettingsSectionExpanded(make({clipPath: 'ellipse(100px 0px at center)'}), 'x')).toBe(false);
		expect(isSettingsSectionExpanded(make({clipPath: 'ellipse(100px 50px at center)'}), 'x')).toBe(true);
		expect(
			isSettingsSectionExpanded(
				make({maskImage: 'linear-gradient(rgba(0, 0, 0, 0), rgba(0, 0, 0, 0))', maskSize: '100% 100%'}),
				'x',
			),
		).toBe(false);
		expect(
			isSettingsSectionExpanded(
				make({maskImage: 'linear-gradient(rgba(0, 0, 0, 1), rgba(0, 0, 0, 0))', maskSize: '100% 100%'}),
				'x',
			),
		).toBe(true);
		expect(
			isSettingsSectionExpanded(
				make({maskImage: 'linear-gradient(rgb(0, 0, 0), rgb(0, 0, 0))', maskMode: 'luminance'}),
				'x',
			),
		).toBe(false);
	});

	it('occlusion sampling stays inside the clipping ancestor', () => {
		const container = {
			getClientRects: () => [{height: 400, width: 300}],
			getBoundingClientRect: () => ({top: 100, bottom: 500, left: 0, right: 300}),
			parentElement: null,
		};
		// Wrapper clips the section to its bottom 20 px; the
		// heading area above the slot is clipped away. Hits
		// there land on the wrapper (an ancestor, previously
		// counted as own), hits inside the slot land on an
		// unrelated overlay: no readable landing.
		const wrapper: Record<string, unknown> = {
			style: {overflowY: 'hidden', overflowX: 'visible'},
			getBoundingClientRect: () => ({top: 280, bottom: 300, left: 0, right: 300}),
			parentElement: null,
			contains: () => true,
		};
		const section: Record<string, unknown> = {
			closest: () => container,
			getBoundingClientRect: () => ({top: 124, bottom: 300, left: 0, right: 300}),
			parentElement: wrapper,
			contains: (other: unknown) => other === section,
			ownerDocument: {
				defaultView: {
					innerWidth: 300,
					innerHeight: 600,
					getComputedStyle: (node: Record<string, unknown>) => node.style ?? {},
				},
				elementFromPoint: (_x: number, y: number) =>
					y < 280 ? wrapper : {contains: () => false},
			},
		};
		expect(isSettingsSectionInScrollView(section as unknown as HTMLElement)).toBe(false);
		// Same geometry, slot uncovered: the visible sliver
		// region hits the section itself and proves landing.
		(section.ownerDocument as {elementFromPoint: unknown}).elementFromPoint = (
			_x: number,
			y: number,
		) => (y < 280 ? wrapper : section);
		expect(isSettingsSectionInScrollView(section as unknown as HTMLElement)).toBe(true);
	});

	it('reachable finder prefers the landed duplicate over an occluded expanded copy', () => {
		class FakeElement {
			closest: (() => unknown) | undefined;
			ownerDocument: unknown;
			contains: ((other: unknown) => boolean) | undefined;
			constructor(
				readonly id: string,
				private readonly rect: {top: number; bottom: number; left: number; right: number},
			) {}
			getClientRects() {
				return [{height: 60, width: 200}];
			}
			getBoundingClientRect() {
				return this.rect;
			}
			querySelectorAll() {
				return [];
			}
		}
		const container = {
			getClientRects: () => [{height: 400, width: 300}],
			getBoundingClientRect: () => ({top: 100, bottom: 500, left: 0, right: 300}),
		};
		const occluded = new FakeElement('diag', {top: 124, bottom: 300, left: 0, right: 300});
		const landed = new FakeElement('diag', {top: 124, bottom: 300, left: 0, right: 300});
		for (const element of [occluded, landed]) {
			element.closest = () => container;
			element.contains = (other: unknown) => other === element;
			element.ownerDocument = {
				defaultView: {innerWidth: 300, innerHeight: 600, getComputedStyle: () => ({})},
				elementFromPoint: () => (element === landed ? landed : {contains: () => false}),
			};
		}
		const original = (globalThis as {HTMLElement?: unknown}).HTMLElement;
		(globalThis as {HTMLElement?: unknown}).HTMLElement = FakeElement;
		try {
			const root = {
				querySelectorAll: () => [occluded, landed],
			} as unknown as ParentNode;
			expect(findReachableSettingsSectionElement(root, 'diag')).toBe(landed);
		} finally {
			(globalThis as {HTMLElement?: unknown}).HTMLElement = original;
		}
	});

	it('owner reports live vs settled section intent for stale-prop surfaces', () => {
		const owner = createSettingsSectionReachOwner();
		expect(owner.hasLiveIntent()).toBe(false);
		expect(owner.hasSettledSectionIntent('diag')).toBe(false);
		const intent = owner.beginOrResume('diag', 10_000, 'studio');
		expect(owner.hasLiveIntent()).toBe(true);
		expect(owner.hasSettledSectionIntent('diag')).toBe(false);
		expect(owner.claim(intent.generation, 'expired', 15_100)).toBe(true);
		expect(owner.hasLiveIntent()).toBe(false);
		expect(owner.hasSettledSectionIntent('diag')).toBe(true);
		// A fresh intent for the same section is live again,
		// not settled, however stale the old record is.
		owner.beginOrResume('diag', 20_000, 'studio');
		expect(owner.hasSettledSectionIntent('diag')).toBe(false);
		owner.invalidate(21_000);
		expect(owner.hasSettledSectionIntent('diag')).toBe(true);
	});
});

describe('settings section reach (audit round: paint variants / scoped abandonment)', () => {
	const make = (style: Record<string, string>) =>
		({
			querySelectorAll: () => [],
			getClientRects: () => [{height: 300, width: 300}],
			getBoundingClientRect: () => ({top: 0, bottom: 300, left: 0, right: 300, width: 300, height: 300}),
			parentElement: null,
			ownerDocument: {
				defaultView: {
					getComputedStyle: () => ({
						display: 'block',
						visibility: 'visible',
						opacity: '1',
						...style,
					}),
				},
			},
		}) as unknown as HTMLElement;

	it('decimal-zero / calc degenerate paint and black/grey filters are not visible', () => {
		expect(isSettingsSectionExpanded(make({clipPath: 'circle(0.0px at center)'}), 'x')).toBe(false);
		expect(isSettingsSectionExpanded(make({clipPath: 'ellipse(0.00px 50px at center)'}), 'x')).toBe(false);
		expect(isSettingsSectionExpanded(make({clipPath: 'inset(calc(50%) 0% calc(50%) 0%)'}), 'x')).toBe(false);
		expect(
			isSettingsSectionExpanded(
				make({clipPath: 'polygon(calc(0%) calc(0%), 0px 0px, 0% 0%)'}),
				'x',
			),
		).toBe(false);
		// brightness(0) paints a black box, contrast(0) a
		// uniform grey box: rects/opacity read visible while
		// the section content is unreadable.
		expect(isSettingsSectionExpanded(make({filter: 'brightness(0)'}), 'x')).toBe(false);
		expect(isSettingsSectionExpanded(make({filter: 'contrast(0%)'}), 'x')).toBe(false);
		expect(isSettingsSectionExpanded(make({filter: 'opacity(.0)'}), 'x')).toBe(false);
		expect(isSettingsSectionExpanded(make({filter: 'brightness(1) contrast(1)'}), 'x')).toBe(true);
		// All-transparent mask stops in hsl form paint nothing.
		expect(
			isSettingsSectionExpanded(
				make({
					maskImage: 'linear-gradient(hsl(0 0% 0% / 0), hsl(0 0% 100% / 0%))',
					maskSize: '100% 100%',
				}),
				'x',
			),
		).toBe(false);
		// A second opaque mask layer still paints: stops from
		// the transparent layer alone must not veto it.
		expect(
			isSettingsSectionExpanded(
				make({
					maskImage:
						'linear-gradient(transparent, transparent), linear-gradient(rgb(0, 0, 0), rgb(0, 0, 0))',
					maskSize: '100% 100%',
				}),
				'x',
			),
		).toBe(true);
	});

	it('settled outcome and attempts survive the claim for the losing surface', () => {
		const owner = createSettingsSectionReachOwner();
		const intent = owner.beginOrResume('diag', 10_000, 'studio');
		owner.recordAttempt(intent.generation);
		owner.recordAttempt(intent.generation);
		owner.recordAttempt(intent.generation);
		expect(owner.claim(intent.generation, 'expired', 15_100)).toBe(true);
		// The duplicate surface that loses the claim race can
		// still mirror the named failure with full attempts.
		expect(owner.attempts(intent.generation)).toBe(3);
		expect(owner.settledIntent(intent.generation)).toEqual({
			sectionId: 'diag',
			generation: intent.generation,
			outcome: 'expired',
			attempts: 3,
		});
		expect(owner.settledIntent(intent.generation + 1)).toBeNull();
	});

	it('scoped abandonment cannot kill a newer intent', () => {
		const owner = createSettingsSectionReachOwner();
		const first = owner.beginOrResume('diag', 10_000, 'studio');
		const second = owner.beginOrResume('other', 11_000, 'studio');
		// The first surface's cleared-prop effect fires after
		// the newer intent began: it must not invalidate it.
		owner.invalidate(11_100, first.generation);
		expect(owner.isLive(second.generation)).toBe(true);
		expect(owner.counters().superseded).toBe(1);
		owner.invalidate(11_200, second.generation);
		expect(owner.isLive(second.generation)).toBe(false);
		expect(owner.settledIntent(second.generation)?.outcome).toBe('superseded');
	});

	it('scoped search clear cannot kill a newer query; skew settles expired', () => {
		const owner = createSettingsSearchReachOwner();
		const first = owner.beginOrResume('diag', ['a'], 10_000);
		const second = owner.beginOrResume('other', ['b'], 11_000);
		owner.clear(11_100, first.generation);
		expect(owner.isLive(second.generation)).toBe(true);
		expect(owner.peek()?.query).toBe('other');
		owner.clear(11_200, second.generation);
		expect(owner.peek()).toBeNull();
		// Clock skew on query change: the abandoned intent
		// settles expired, never superseded-and-restarted.
		const skewed = owner.beginOrResume('diag', ['a'], 20_000);
		owner.beginOrResume('other', ['b'], 19_000);
		expect(owner.isLive(skewed.generation)).toBe(false);
		expect(owner.counters().expired).toBe(1);
	});
});

describe('settings section reach surface wiring (scoped abandonment / settled mirror)', () => {
	it('surfaces scope abandonment to their generation and mirror settled outcomes', async () => {
		const {readFileSync} = await import('node:fs');
		const read = (name: string) => readFileSync(new URL(`./${name}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
		const desktop = read('DesktopSettingsView.tsx');
		const mobile = read('MobileSettingsView.tsx');
		const search = read('AllSettingsRenderer.tsx');
		// No unscoped abandonment that can kill a newer intent.
		expect(desktop).toContain('owner.invalidate(Date.now(), generationRef.current)');
		expect(desktop).not.toContain('owner.invalidate(Date.now())');
		expect(desktop).not.toContain('settingsSearchReachOwner().clear(Date.now())');
		expect(mobile).toContain('reachOwner.invalidate(Date.now(), reachIntentRef.current.generation)');
		expect(search).toContain('owner.clear(Date.now(), searchGenerationRef.current)');
		expect(search).not.toContain('owner.clear(Date.now())');
		// The surface losing the claim race mirrors the
		// settled outcome instead of hanging on a stale prop.
		expect(desktop).toContain('owner.settledIntent(generation)');
		expect(mobile).toContain('owner.settledIntent(generation)');
		expect(mobile).toContain('reachOwner.settledIntent(generation)');
	});
});

describe('audit round: mask layers / legacy clip / settled history / skew claim', () => {
	const make = (style: Record<string, string>) =>
		({
			querySelectorAll: () => [],
			getClientRects: () => [{height: 300, width: 300}],
			getBoundingClientRect: () => ({top: 0, bottom: 300, left: 0, right: 300, width: 300, height: 300}),
			parentElement: null,
			ownerDocument: {
				defaultView: {
					getComputedStyle: () => ({
						display: 'block',
						visibility: 'visible',
						opacity: '1',
						...style,
					}),
				},
			},
		}) as unknown as HTMLElement;

	it('mask-size zero vetoes only when every mask layer is zero-sized', () => {
		const twoLayers = 'linear-gradient(#000,#000), linear-gradient(#000,#000)';
		// One zero-sized layer beside a painted layer still paints.
		expect(isSettingsSectionExpanded(make({maskImage: twoLayers, maskSize: '0px 0px, 100% 100%'}), 'x')).toBe(true);
		expect(isSettingsSectionExpanded(make({maskImage: twoLayers, maskSize: '0px 0px, 0px 100%'}), 'x')).toBe(false);
		// Decimal-zero and calc-zero sizes paint nothing.
		expect(isSettingsSectionExpanded(make({maskImage: 'linear-gradient(#000,#000)', maskSize: '.0px 100%'}), 'x')).toBe(false);
		expect(isSettingsSectionExpanded(make({maskImage: 'linear-gradient(#000,#000)', maskSize: 'calc(0px) 100%'}), 'x')).toBe(false);
	});

	it('legacy clip rect emptiness is not visible (absolute/fixed only)', () => {
		expect(isSettingsSectionExpanded(make({position: 'absolute', clip: 'rect(0px, 0px, 0px, 0px)'}), 'x')).toBe(false);
		expect(isSettingsSectionExpanded(make({position: 'fixed', clip: 'rect(10px 10px 10px 10px)'}), 'x')).toBe(false);
		expect(isSettingsSectionExpanded(make({position: 'absolute', clip: 'rect(0px, 300px, 300px, 0px)'}), 'x')).toBe(true);
		// clip does not apply to static boxes.
		expect(isSettingsSectionExpanded(make({position: 'static', clip: 'rect(0px, 0px, 0px, 0px)'}), 'x')).toBe(true);
	});

	it('settled history survives a newer settled intent', () => {
		const owner = createSettingsSectionReachOwner();
		const first = owner.beginOrResume('diag', 10_000, 'studio');
		owner.recordAttempt(first.generation);
		owner.recordAttempt(first.generation);
		expect(owner.claim(first.generation, 'expired', 15_100)).toBe(true);
		const second = owner.beginOrResume('other', 16_000, 'studio');
		expect(owner.claim(second.generation, 'reached', 16_500)).toBe(true);
		// The losing surface for the first generation can still
		// mirror its named failure after the second settled.
		expect(owner.settledIntent(first.generation)).toEqual({
			sectionId: 'diag',
			generation: first.generation,
			outcome: 'expired',
			attempts: 2,
		});
		expect(owner.attempts(first.generation)).toBe(2);
		expect(owner.hasSettledSectionIntent('diag')).toBe(true);
		expect(owner.hasSettledSectionIntent('other')).toBe(true);
	});

	it('a reached claim before the anchor is skew expiry, never a reach', () => {
		const owner = createSettingsSectionReachOwner();
		const intent = owner.beginOrResume('diag', 10_000, 'studio');
		expect(owner.claim(intent.generation, 'reached', 9_000)).toBe(true);
		expect(owner.counters()).toEqual({intents: 1, reached: 0, expired: 1, superseded: 0});
		expect(owner.settledIntent(intent.generation)?.outcome).toBe('expired');
		const search = createSettingsSearchReachOwner();
		const searchIntent = search.beginOrResume('diag', ['a'], 10_000);
		expect(search.claim(searchIntent.generation, 'reached', 9_000)).toBe(true);
		expect(search.counters().expired).toBe(1);
		expect(search.counters().reached).toBe(0);
	});

	it('same-query clock step back resumes the original search deadline', () => {
		const owner = createSettingsSearchReachOwner();
		const first = owner.beginOrResume('diag', ['a'], 10_000);
		owner.recordAttempt(first.generation, 14_000);
		// Wall clock steps back inside the window: the intent
		// resumes on its anchor instead of settling superseded
		// and restarting a fresh deadline from the skewed clock.
		const resumed = owner.beginOrResume('diag', ['a'], 12_000);
		expect(resumed.generation).toBe(first.generation);
		expect(resumed.startedAtMs).toBe(10_000);
		expect(resumed.deadlineAtMs).toBe(15_000);
		expect(owner.counters()).toEqual({intents: 1, reached: 0, expired: 0, superseded: 0});
	});
});

describe('settings section reach (audit round: calc / outside-box clip / mask layers)', () => {
	const make = (style: Record<string, string>) =>
		({
			querySelectorAll: () => [],
			getClientRects: () => [{height: 300, width: 300}],
			getBoundingClientRect: () => ({top: 0, bottom: 300, left: 0, right: 300, width: 300, height: 300}),
			parentElement: null,
			ownerDocument: {
				defaultView: {
					getComputedStyle: () => ({
						display: 'block',
						visibility: 'visible',
						opacity: '1',
						...style,
					}),
				},
			},
		}) as unknown as HTMLElement;

	it('decidable calc arithmetic paints nothing like plain zero/full values', () => {
		expect(isSettingsSectionExpanded(make({clipPath: 'inset(calc(100% - 0px) 0px 0px 0px)'}), 'x')).toBe(false);
		expect(
			isSettingsSectionExpanded(make({clipPath: 'inset(calc(25% + 25%) 0px calc(50% * 1) 0px)'}), 'x'),
		).toBe(false);
		expect(isSettingsSectionExpanded(make({clipPath: 'inset(calc(10% + 10%) 0px 0px 0px)'}), 'x')).toBe(true);
		expect(
			isSettingsSectionExpanded(
				make({maskImage: 'linear-gradient(#000,#000)', maskSize: 'calc(0px * 2) 100%'}),
				'x',
			),
		).toBe(false);
		expect(isSettingsSectionExpanded(make({filter: 'opacity(calc(1 - 1))'}), 'x')).toBe(false);
		expect(isSettingsSectionExpanded(make({filter: 'brightness(calc(0.5 - 0.5))'}), 'x')).toBe(false);
		expect(isSettingsSectionExpanded(make({filter: 'opacity(calc(1 - 0.5))'}), 'x')).toBe(true);
	});

	it('clip shapes entirely outside the box are not visible', () => {
		expect(
			isSettingsSectionExpanded(make({clipPath: 'polygon(300px 0px, 400px 0px, 400px 300px)'}), 'x'),
		).toBe(false);
		expect(
			isSettingsSectionExpanded(make({clipPath: 'polygon(-100px 0px, -10px 0px, -10px 300px)'}), 'x'),
		).toBe(false);
		expect(
			isSettingsSectionExpanded(make({clipPath: 'polygon(0px 300px, 300px 300px, 300px 400px)'}), 'x'),
		).toBe(false);
		expect(
			isSettingsSectionExpanded(make({clipPath: 'polygon(200px 0px, 400px 0px, 400px 300px)'}), 'x'),
		).toBe(true);
		expect(isSettingsSectionExpanded(make({clipPath: 'rect(400px 500px 500px 400px)'}), 'x')).toBe(false);
		expect(isSettingsSectionExpanded(make({clipPath: 'xywh(300px 0px 100px 100px)'}), 'x')).toBe(false);
		expect(isSettingsSectionExpanded(make({clipPath: 'xywh(-100px 0px 100px 100px)'}), 'x')).toBe(false);
		expect(isSettingsSectionExpanded(make({clipPath: 'xywh(250px 0px 100px 100px)'}), 'x')).toBe(true);
		// round suffix does not hide an empty rect/xywh.
		expect(isSettingsSectionExpanded(make({clipPath: 'rect(0px 0px 0px 0px round 8px)'}), 'x')).toBe(false);
		expect(isSettingsSectionExpanded(make({clipPath: 'xywh(0px 0px 0px 100px round 8px)'}), 'x')).toBe(false);
		expect(isSettingsSectionExpanded(make({clipPath: 'circle(10px at 400px 150px)'}), 'x')).toBe(false);
		expect(isSettingsSectionExpanded(make({clipPath: 'circle(10px at -20px 150px)'}), 'x')).toBe(false);
		expect(isSettingsSectionExpanded(make({clipPath: 'circle(10px at 305px 150px)'}), 'x')).toBe(true);
		expect(isSettingsSectionExpanded(make({clipPath: 'ellipse(10px 10px at 150px 400px)'}), 'x')).toBe(false);
		expect(isSettingsSectionExpanded(make({clipPath: 'circle(10% at center)'}), 'x')).toBe(true);
	});

	it('legacy clip with auto sides still proves an empty axis', () => {
		expect(
			isSettingsSectionExpanded(make({position: 'absolute', clip: 'rect(0px auto 0px auto)'}), 'x'),
		).toBe(false);
		expect(
			isSettingsSectionExpanded(make({position: 'absolute', clip: 'rect(auto 0px auto 0px)'}), 'x'),
		).toBe(false);
		expect(
			isSettingsSectionExpanded(make({position: 'absolute', clip: 'rect(auto auto auto auto)'}), 'x'),
		).toBe(true);
		expect(
			isSettingsSectionExpanded(make({position: 'absolute', clip: 'rect(0px auto 100px auto)'}), 'x'),
		).toBe(true);
	});

	it('mask none layers, per-layer mask-mode lists and modern colour stops', () => {
		expect(
			isSettingsSectionExpanded(
				make({
					maskImage: 'none, linear-gradient(rgba(0, 0, 0, 0), rgba(0, 0, 0, 0))',
					maskSize: '100% 100%',
				}),
				'x',
			),
		).toBe(false);
		const twoBlack =
			'linear-gradient(rgb(0, 0, 0), rgb(0, 0, 0)), linear-gradient(rgb(0, 0, 0), rgb(0, 0, 0))';
		expect(
			isSettingsSectionExpanded(make({maskImage: twoBlack, maskMode: 'luminance, luminance'}), 'x'),
		).toBe(false);
		// One alpha-mode black layer still paints.
		expect(
			isSettingsSectionExpanded(make({maskImage: twoBlack, maskMode: 'luminance, alpha'}), 'x'),
		).toBe(true);
		expect(
			isSettingsSectionExpanded(
				make({maskImage: 'linear-gradient(oklch(0 0 0 / 0), oklch(0.5 0 0 / 0%))', maskSize: '100% 100%'}),
				'x',
			),
		).toBe(false);
		expect(
			isSettingsSectionExpanded(
				make({maskImage: 'linear-gradient(oklch(0 0 0), oklch(0 0 0))', maskMode: 'luminance'}),
				'x',
			),
		).toBe(false);
		expect(
			isSettingsSectionExpanded(
				make({maskImage: 'linear-gradient(oklch(0.5 0 0), oklch(0.5 0 0))', maskMode: 'luminance'}),
				'x',
			),
		).toBe(true);
	});
});
