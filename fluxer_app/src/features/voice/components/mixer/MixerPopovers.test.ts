// SPDX-License-Identifier: AGPL-3.0-or-later

import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';
import {BUILTIN_EDITOR_Z_RANK_MAX, builtinEditorZIndex} from './BuiltinEditorPopups';
import {
	CLOSED_MIXER_POPOVERS,
	MIXER_POPOVER_KINDS,
	mixerPopoverCloseTargets,
	mixerWarningsShouldReset,
	newlyOpenedMixerPopover,
	type MixerPopoverKind,
	type MixerPopoverSnapshot,
} from './MixerPopovers';

const stripSource = () => readFileSync(new URL('./ChannelStrip.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const panelSource = () => readFileSync(new URL('./StudioMixerPanel.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const panelCss = () => readFileSync(new URL('./StudioMixerPanel.module.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const stripCss = () => readFileSync(new URL('./ChannelStrip.module.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const globalsCss = () => readFileSync(new URL('../../../../app/globals.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

/** Resolve a z-index declaration made of one layer variable
 * (from globals.css) plus an optional +/- offset. */
function resolveZIndex(declaration: string, layers: Map<string, number>): number {
	const substituted = declaration
		.trim()
		.replace(/var\((--z-index-[a-z0-9-]+)(?:\s*,\s*\d+)?\)/g, (_match, name: string) => {
			const value = layers.get(name);
			if (value == null) throw new Error(`unknown z-index layer ${name}`);
			return String(value);
		});
	const calc = /^calc\((\d+)\s*([+-])\s*(\d+)\)$/.exec(substituted);
	if (calc) return Number(calc[1]) + (calc[2] === '+' ? Number(calc[3]) : -Number(calc[3]));
	if (/^\d+$/.test(substituted)) return Number(substituted);
	throw new Error(`unsupported z-index declaration: ${declaration}`);
}

function zIndexLayers(): Map<string, number> {
	const layers = new Map<string, number>();
	for (const match of globalsCss().matchAll(/(--z-index-[a-z0-9-]+):\s*(\d+);/g)) {
		layers.set(match[1], Number(match[2]));
	}
	return layers;
}

/** Apply one coordination step the way a strip does: a newly
 * opened popover closes every other kind on that surface. */
function coordinate(
	previous: MixerPopoverSnapshot,
	next: MixerPopoverSnapshot,
): MixerPopoverSnapshot {
	const opened = newlyOpenedMixerPopover(previous, next);
	if (opened == null) return next;
	const result = {...next};
	for (const kind of mixerPopoverCloseTargets(opened)) result[kind] = false;
	return result;
}

describe('mixer popover coordination', () => {
	it('detects a selector opening while the warning detail is open', () => {
		const previous = {...CLOSED_MIXER_POPOVERS, warnings: true};
		const next = {...previous, insertPicker: true};
		expect(newlyOpenedMixerPopover(previous, next)).toBe('insertPicker');
	});

	it('detects the warning detail opening over a selector', () => {
		const previous = {...CLOSED_MIXER_POPOVERS, sendMenu: true};
		const next = {...previous, warnings: true};
		expect(newlyOpenedMixerPopover(previous, next)).toBe('warnings');
	});

	it('pure closes never trigger coordination (Esc/backdrop/selection)', () => {
		const previous = {...CLOSED_MIXER_POPOVERS, warnings: true, insertPicker: true};
		expect(newlyOpenedMixerPopover(previous, CLOSED_MIXER_POPOVERS)).toBeNull();
		expect(newlyOpenedMixerPopover(previous, previous)).toBeNull();
	});

	it('menu-to-picker handoff counts as the picker opening', () => {
		const previous = {...CLOSED_MIXER_POPOVERS, insertMenu: true};
		const next = {...CLOSED_MIXER_POPOVERS, insertPicker: true};
		expect(newlyOpenedMixerPopover(previous, next)).toBe('insertPicker');
	});

	// At most one backdrop popover survives an opening, in
	// both directions and across strips/panel (except = null
	// closes every kind on the receiving surface).
	it('opening one popover closes every other kind', () => {
		for (const kind of MIXER_POPOVER_KINDS) {
			const targets = mixerPopoverCloseTargets(kind);
			expect(targets).not.toContain(kind);
			expect(targets).toHaveLength(MIXER_POPOVER_KINDS.length - 1);
		}
		expect(mixerPopoverCloseTargets('insertPicker')).toContain('warnings');
		expect(mixerPopoverCloseTargets('warnings')).toContain('insertPicker');
		expect(mixerPopoverCloseTargets(null)).toEqual(MIXER_POPOVER_KINDS);
	});

	// Warning detail <-> every selector kind: whichever opens
	// second is the only survivor, in both directions.
	it('warning detail and each selector keep exactly one open', () => {
		for (const kind of MIXER_POPOVER_KINDS) {
			if (kind === 'warnings') continue;
			const warningsOpen = {...CLOSED_MIXER_POPOVERS, warnings: true};
			const selectorOpened = coordinate(warningsOpen, {...warningsOpen, [kind]: true});
			expect(selectorOpened).toEqual({...CLOSED_MIXER_POPOVERS, [kind]: true});
			const warningsOpened = coordinate(selectorOpened, {...selectorOpened, warnings: true});
			expect(warningsOpened).toEqual({...CLOSED_MIXER_POPOVERS, warnings: true});
		}
	});

	it('simultaneous openings resolve to exactly one survivor', () => {
		const next = {...CLOSED_MIXER_POPOVERS, warnings: true, sendMenu: true};
		const opened = newlyOpenedMixerPopover(CLOSED_MIXER_POPOVERS, next);
		expect(opened).toBe('warnings');
		expect(mixerPopoverCloseTargets(opened)).toContain('sendMenu');
		expect(coordinate(CLOSED_MIXER_POPOVERS, next)).toEqual({
			...CLOSED_MIXER_POPOVERS,
			warnings: true,
		});
	});

	it('warning detail resets when its list empties so it cannot resurrect', () => {
		expect(mixerWarningsShouldReset(true, 0)).toBe(true);
		expect(mixerWarningsShouldReset(true, 2)).toBe(false);
		expect(mixerWarningsShouldReset(false, 0)).toBe(false);
	});

	// The reported failure sequence, end to end: warning detail
	// open, warning list momentarily empties (reset), user opens
	// a selector, the transient warning returns. The warning
	// detail must stay closed and the selector must survive.
	it('transient warning return does not resurrect over a selector', () => {
		let snapshot: MixerPopoverSnapshot = {...CLOSED_MIXER_POPOVERS, warnings: true};
		// Warning list empties -> reset closes the detail.
		if (mixerWarningsShouldReset(snapshot.warnings, 0)) {
			snapshot = {...snapshot, warnings: false};
		}
		// User opens the insert picker; coordination keeps it alone.
		snapshot = coordinate(snapshot, {...snapshot, insertPicker: true});
		expect(snapshot).toEqual({...CLOSED_MIXER_POPOVERS, insertPicker: true});
		// Warning returns (count > 0) but the open flag was reset:
		// nothing newly opens, so the selector is untouched.
		expect(mixerWarningsShouldReset(snapshot.warnings, 1)).toBe(false);
		expect(newlyOpenedMixerPopover(snapshot, snapshot)).toBeNull();
		expect(snapshot.insertPicker).toBe(true);
	});

	// Wiring regression: the helpers only help if every popover
	// surface actually coordinates. The panel warning detail
	// used to sit outside the coordination (no close on selector
	// open, no reset when its list emptied), so it could
	// resurrect over an open selector exactly like the strip
	// warning detail did before.
	it('strip and panel warning details both coordinate and reset', () => {
		const strip = stripSource();
		const panel = panelSource();
		for (const source of [strip, panel]) {
			expect(source).toContain('MIXER_POPOVER_OPEN_EVENT');
			expect(source).toContain('addEventListener(MIXER_POPOVER_OPEN_EVENT');
			expect(source).toContain('mixerWarningsShouldReset(warningsOpen,');
		}
		expect(panel).toContain("kind: 'warnings'");
		expect(strip).toContain('newlyOpenedMixerPopover(');
		expect(strip).toContain('closeMixerPopovers(opened)');
		expect(strip).toContain('announceMixerPopoverOpen(opened)');
	});

	// Other strips / the panel: an opening announced by another
	// owner closes everything on the receiving surface, while
	// the announcer ignores its own event (owner check).
	it('other-strip and panel openings close local popovers', () => {
		const strip = stripSource();
		const panel = panelSource();
		expect(strip).toContain('detail.owner !== popoverOwnerId');
		expect(strip).toContain('closeMixerPopovers(null)');
		expect(panel).toContain('detail.owner !== panelPopoverOwnerId');
		expect(panel).toContain('setWarningsOpen(false)');
		// Native I/O <select> focus announces too, so the warning
		// detail cannot sit over an open native dropdown.
		expect(strip).toContain("announceMixerPopoverOpen('nativeSelect')");
		expect(strip).toContain('onFocusCapture={onNativeSelectFocus}');
	});

	// Esc / outside click / selection-complete are pure closes:
	// they must keep working and must not trigger coordination
	// that could reopen or close a neighbouring popover.
	it('Esc, backdrop and selection closes stay wired', () => {
		const strip = stripSource();
		const panel = panelSource();
		// Esc via the shared menu handler and the popovers that
		// carry their own handler (send popover, color palette,
		// panel warning detail).
		expect(strip).toContain("if (e.key === 'Escape') {e.stopPropagation?.(); close(); return;}");
		for (const closer of [
			'menuKeyDown(e, () => setWarningsOpen(false))',
			'menuKeyDown(e, () => setInsertPicker(null))',
			'menuKeyDown(e, () => setInsertMenu(null))',
			'menuKeyDown(e, () => setSendMenu(null))',
		]) {
			expect(strip).toContain(closer);
		}
		expect(strip).toContain("setOpenSendId(null);}}}");
		expect(strip).toContain("setColorOpen(false);}}}");
		expect(panel).toContain("if (e.key === 'Escape') {e.stopPropagation(); setWarningsOpen(false);}");
		// Outside click: every backdrop popover closes itself,
		// including the color palette and the panel warning
		// detail (both used to have no backdrop at all).
		for (const closer of [
			'setWarningsOpen(false)',
			'setInsertPicker(null)',
			'setInsertMenu(null)',
			'setSendMenu(null)',
			'setOpenSendId(null)',
			'setColorOpen(false)',
		]) {
			expect(strip).toContain('popoverBackdrop');
			expect(strip).toContain(`onClick={() => ${closer}}`);
		}
		expect(panel).toContain('warningsBackdrop');
		expect(panel).toContain('onClick={() => setWarningsOpen(false)}');
		// Selection-complete closes the picker/menu it came from.
		expect(strip).toContain('props.onRemoveInsert?.(insertPicker.index); setInsertPicker(null);');
		expect(strip).toContain('setInsertPicker(null);');
		expect(strip).toContain('props.onTrackColorChange?.(c); setColorOpen(false);');
		expect(strip).toContain('props.onSendChange?.(send.routeId, {muted: !send.muted}); setSendMenu(null);');
	});

	// Layering of the three surfaces that can coexist: the call
	// mixer panel body sits BEHIND the settings modal (opening
	// settings with the mixer open must leave settings in front
	// and operable), while the settings-embedded mixer's
	// popovers sit in FRONT of the modal (popout layer, portaled
	// to document.body so neither the modal's nor the panel's
	// stacking context can trap them). The panel used to sit at
	// the popout layer itself and covered the settings modal.
	it('panel body is behind the settings modal, mixer popovers in front of it', () => {
		const layers = zIndexLayers();
		const modalZ = layers.get('--z-index-modal');
		const popoutZ = layers.get('--z-index-popout');
		expect(modalZ).toBeDefined();
		expect(popoutZ).toBeGreaterThan(modalZ as number);

		const panelDecl = /\.panel \{[^}]*?z-index:\s*([^;]+);/s.exec(panelCss())?.[1];
		expect(panelDecl).toBeDefined();
		const panelZ = resolveZIndex(panelDecl as string, layers);
		// Below the modal and its backdrop (backdrop = modal - 1
		// for the first OverlayStack acquisition).
		expect(panelZ).toBeLessThan((modalZ as number) - 1);

		const backdropDecl = /\.popoverBackdrop \{[^}]*?z-index: ([^;]+);/s.exec(stripCss())?.[1];
		const menuDecl = /\.sendPopover \{[^}]*?z-index: ([^;]+);/s.exec(stripCss())?.[1];
		expect(backdropDecl).toBeDefined();
		expect(menuDecl).toBeDefined();
		const backdropZ = resolveZIndex(backdropDecl as string, layers);
		const menuZ = resolveZIndex(menuDecl as string, layers);
		expect(backdropZ).toBeGreaterThan(modalZ as number);
		expect(menuZ).toBeGreaterThan(backdropZ);

		// Built-in editor popups carry an inline, surface-specific
		// z-index: opened from settings they must clear the modal
		// yet stay below the settings backdrop/menus; opened from
		// the call mixer they must stay behind the modal (next
		// test). The strip must actually wire its surface through.
		const settingsEditorBackZ = resolveZIndex(builtinEditorZIndex('settings', 1), layers);
		const settingsEditorFrontZ = resolveZIndex(
			builtinEditorZIndex('settings', BUILTIN_EDITOR_Z_RANK_MAX),
			layers,
		);
		expect(settingsEditorBackZ).toBeGreaterThan(modalZ as number);
		expect(settingsEditorFrontZ).toBeGreaterThan(settingsEditorBackZ);
		expect(settingsEditorFrontZ).toBeLessThan(backdropZ);
		expect(stripSource()).toContain(
			"builtinEditorZIndex(props.popoverSurface ?? 'call', builtinEditorRank(",
		);

		// Both surfaces portal to document.body, so these z-indexes
		// compete at the root instead of inside a stacking context.
		expect(stripSource()).toContain('document.body,');
		expect(panelSource()).toContain('document.body)');
	});

	// A popover or built-in editor left open in the CALL mixer
	// must not cover the settings modal opened over it. Below
	// the modal, back to front: call panel body, call editors
	// (49-step band), call backdrop, call menus. Only
	// settings-embedded popovers/editors use the popout layer
	// above the modal. The panel warning detail and the colour
	// palette are not portaled, so the panel/modal stacking
	// context keeps them on their own surface.
	it('call-surface popovers and editors stay below the settings modal, settings ones above it', () => {
		const layers = zIndexLayers();
		const modalZ = layers.get('--z-index-modal') as number;
		const css = stripCss();
		const callBackdropDecl = /\.popoverBackdropBelowModal \{ z-index: ([^;]+); \}/.exec(css)?.[1];
		const callMenuDecl =
			/\.pluginPicker\.popoverMenuBelowModal, \.slotMenu\.popoverMenuBelowModal, \.sendPopover\.popoverMenuBelowModal \{\s*z-index: ([^;]+);/.exec(
				css,
			)?.[1];
		expect(callBackdropDecl).toBeDefined();
		expect(callMenuDecl).toBeDefined();
		const callBackdropZ = resolveZIndex(callBackdropDecl as string, layers);
		const callMenuZ = resolveZIndex(callMenuDecl as string, layers);
		const panelDecl = /\.panel \{[^}]*?z-index:\s*([^;]+);/s.exec(panelCss())?.[1];
		const panelZ = resolveZIndex(panelDecl as string, layers);
		const callEditorBackZ = resolveZIndex(builtinEditorZIndex('call', 1), layers);
		const callEditorFrontZ = resolveZIndex(
			builtinEditorZIndex('call', BUILTIN_EDITOR_Z_RANK_MAX),
			layers,
		);
		// Panel < call editors < backdrop < menus < modal, so a
		// call editor is operable over the panel, a menu opened
		// from it stays in front, and settings opened over both
		// is frontmost.
		expect(panelZ).toBeLessThan(callEditorBackZ);
		expect(callEditorFrontZ).toBeGreaterThan(callEditorBackZ);
		expect(callEditorFrontZ).toBeLessThan(callBackdropZ);
		expect(callMenuZ).toBeGreaterThan(callBackdropZ);
		expect(callMenuZ).toBeLessThan(modalZ);

		// Surface wiring: settings tab opts into the popout layer,
		// the call panel stays below-modal, and the strip applies
		// the below-modal classes to every portaled popover.
		const strip = stripSource();
		expect(strip).toContain("const popoverBelowModal = props.popoverSurface !== 'settings';");
		expect(strip).toContain('popoverSurface: props.popoverSurface,');
		expect(strip).not.toContain('className={styles.popoverBackdrop} tabIndex={-1} aria-label="プラグイン一覧を閉じる"');
		const tab = readFileSync(
			new URL('../../../user/components/modals/tabs/StudioTab.tsx', import.meta.url),
			'utf8',
		).replace(/\r\n/g, '\n');
		expect(tab).toContain('popoverSurface="settings"');
		expect(panelSource()).toContain('popoverSurface="call"');

		// Panel warning detail renders inside the panel (no portal
		// of its own), so it inherits the panel's below-modal layer
		// and its backdrop can never block the settings modal.
		const panel = panelSource();
		expect(panel).toContain('styles.warningsBackdrop');
		expect(panel.match(/createPortal\(/g)).toHaveLength(1);
	});

	// Dead popover surfaces of the old many-track routing (send
	// destination picker, bus-input selector) must not return:
	// the minimal configuration has exactly one fixed send and
	// Bus1 inputs edited on their own strips.
	it('dead send-picker / bus-input popovers stay deleted', () => {
		const strip = stripSource();
		for (const dead of [
			'sendPicker',
			'busInputMenu',
			'sendDestinations',
			'onAddSend',
			'onDeleteSend',
			'onReplaceSend',
			'busInputs',
			'onBusInputToggle',
		]) {
			expect(strip).not.toContain(dead);
		}
		const kinds: Array<MixerPopoverKind> = [...MIXER_POPOVER_KINDS];
		expect(kinds).toEqual([
			'warnings',
			'insertPicker',
			'insertMenu',
			'sendMenu',
			'sendPopover',
			'colorPalette',
		]);
	});
});

describe('mixer popover single scroll (same-pattern sweep)', () => {
	it('insert picker list is the only scroller in its frame', () => {
		const css = stripCss();
		expect(css).toContain('.pluginPicker:has(> .pluginList) { display: flex; flex-direction: column; overflow: hidden; }');
		expect(css).toContain('.pluginList { flex: 1 1 auto; min-height: 0; max-height: 16rem; overflow-y: auto;');
		// The builtin-editor popover sharing .pluginPicker (no
		// .pluginList child) keeps whole-surface scroll via the
		// unscoped rule.
		expect(css).toContain('max-height: min(26rem, calc(100vh - var(--window-bar-reserved, 0px) - 1rem)); overflow-y: auto;');
	});
});
