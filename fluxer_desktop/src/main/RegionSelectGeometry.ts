// SPDX-License-Identifier: AGPL-3.0-or-later

/** Screenshot-style region geometry, in display DIP coordinates. */

export interface RegionRect {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

export interface ScreenRegionSelection {
	readonly displayId: string;
	/** Rectangle relative to the display, in DIP (CSS) pixels. */
	readonly dip: RegionRect;
	readonly scaleFactor: number;
	/** Rectangle in native captured-frame pixels. */
	readonly native: RegionRect;
	/** Rectangle as fractions of the display; survives capture scaling. */
	readonly normalized: RegionRect;
}

export const MIN_REGION_NATIVE_PX = 16;

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

/**
 * Convert a DIP rectangle on one display to native frame pixels and
 * normalized fractions. DPI is applied exactly once, here; the crop
 * side prefers `normalized` so a downscaled capture still crops the
 * same visual area. Returns null for a degenerate/too-small region.
 */
export function buildScreenRegionSelection(
	displayId: string,
	dip: RegionRect,
	displayWidth: number,
	displayHeight: number,
	scaleFactor: number,
): ScreenRegionSelection | null {
	if (!displayId || ![dip.x, dip.y, dip.width, dip.height, displayWidth, displayHeight, scaleFactor].every(Number.isFinite)) {
		return null;
	}
	if (displayWidth <= 0 || displayHeight <= 0 || scaleFactor <= 0) return null;
	const x = clamp(dip.x, 0, displayWidth);
	const y = clamp(dip.y, 0, displayHeight);
	const width = clamp(dip.width, 0, displayWidth - x);
	const height = clamp(dip.height, 0, displayHeight - y);
	const native: RegionRect = {
		x: Math.round(x * scaleFactor),
		y: Math.round(y * scaleFactor),
		width: Math.round(width * scaleFactor),
		height: Math.round(height * scaleFactor),
	};
	if (native.width < MIN_REGION_NATIVE_PX || native.height < MIN_REGION_NATIVE_PX) return null;
	return {
		displayId,
		dip: {x, y, width, height},
		scaleFactor,
		native,
		normalized: {
			x: x / displayWidth,
			y: y / displayHeight,
			width: width / displayWidth,
			height: height / displayHeight,
		},
	};
}
