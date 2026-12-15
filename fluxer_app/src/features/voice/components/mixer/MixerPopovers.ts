// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Mixer popover coordination.
 *
 * Every strip popover (warning detail, insert picker/menu, send
 * menu/popover, color palette) renders a full-screen
 * backdrop button. Two backdrops alive at once fight: the warning
 * detail's backdrop sits over the strip, and because warnings are
 * transient (silence detection toggles on a seconds scale), a
 * warning popover whose list momentarily empties used to stay
 * "open" in state and resurrect its backdrop over a selector the
 * user had opened in the meantime — the selector then closed
 * within seconds without the user choosing anything.
 *
 * Rules enforced with this helper:
 * - At most one backdrop popover is open across the whole mixer:
 *   opening one closes the others (same strip and other strips).
 * - A warning detail whose warning list empties resets to closed,
 *   so a later warning never resurrects it unprompted.
 * Built-in editor windows are independent floating windows with no
 * backdrop and are deliberately not coordinated here.
 */

export type MixerPopoverKind =
	| 'warnings'
	| 'insertPicker'
	| 'insertMenu'
	| 'sendMenu'
	| 'sendPopover'
	| 'colorPalette';

export interface MixerPopoverSnapshot {
	warnings: boolean;
	insertPicker: boolean;
	insertMenu: boolean;
	sendMenu: boolean;
	sendPopover: boolean;
	colorPalette: boolean;
}

export const MIXER_POPOVER_KINDS: Array<MixerPopoverKind> = [
	'warnings',
	'insertPicker',
	'insertMenu',
	'sendMenu',
	'sendPopover',
	'colorPalette',
];

export const CLOSED_MIXER_POPOVERS: MixerPopoverSnapshot = {
	warnings: false,
	insertPicker: false,
	insertMenu: false,
	sendMenu: false,
	sendPopover: false,
	colorPalette: false,
};

/**
 * The popover that transitioned closed -> open between two
 * snapshots, or null when nothing newly opened (pure closes and
 * steady states never trigger coordination, so Esc / backdrop
 * click / selection-complete closing keeps its normal behavior).
 */
export function newlyOpenedMixerPopover(
	previous: MixerPopoverSnapshot,
	next: MixerPopoverSnapshot,
): MixerPopoverKind | null {
	for (const kind of MIXER_POPOVER_KINDS) {
		if (!previous[kind] && next[kind]) return kind;
	}
	return null;
}

/**
 * Every popover kind that must close so that at most one
 * stays open: all kinds except the one that just opened, or
 * all of them when another strip/panel announced an opening
 * (except = null). Pure closes never call this, so Esc,
 * backdrop click and selection-complete keep their normal
 * single-popover behavior.
 */
export function mixerPopoverCloseTargets(
	except: MixerPopoverKind | null,
): Array<MixerPopoverKind> {
	return MIXER_POPOVER_KINDS.filter((kind) => kind !== except);
}

/**
 * Warning detail must reset to closed when its list empties;
 * otherwise the still-true open flag resurrects the popover (and
 * its full-screen backdrop) when a transient warning returns.
 */
export function mixerWarningsShouldReset(warningsOpen: boolean, warningCount: number): boolean {
	return warningsOpen && warningCount === 0;
}

/** Window event announcing that a strip opened a backdrop popover. */
export const MIXER_POPOVER_OPEN_EVENT = 'fluxer-mixer-popover-open';

export interface MixerPopoverOpenDetail {
	owner: string;
	kind: MixerPopoverKind | 'nativeSelect';
}
