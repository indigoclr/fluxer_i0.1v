// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Display name of the one stereo Bus in the minimal mixer
 * (fixed + additional input + this Bus + Master). This is the
 * single source of truth for the notation: frontend display
 * (Bus strip IN row, send destination, output choice, warnings)
 * and backend display name / log / diagnostic / error text all
 * reference this constant so the two sides never drift. The
 * native engine mirrors it as STEREO_BUS_DISPLAY_NAME in
 * config.rs (it cannot import TS). Internal ids are unchanged
 * (saved bus ids such as "bus-1" stay as stored, and a saved
 * bus name is preserved in the profile); only the displayed
 * name is unified to this value. The PCM frame bus numbering
 * (1 = Master OUT, 2 = direct share) is a different namespace
 * and is not this name.
 */
export const STEREO_BUS_DISPLAY_NAME = 'Bus1';

/**
 * Display names of the four insert plug-ins (eq / gate /
 * compressor / gain). Single source of truth for the notation:
 * insert picker, slot face, editor, settings, search and
 * backend log / diagnostic / error text all reference these
 * values, with no prefix. The native engine mirrors them in
 * config.rs (BUILTIN_PLUGIN_DISPLAY_NAMES /
 * builtin_plugin_display_name; it cannot import TS, so the
 * literals are mirrored there and the two must move together).
 * Internal ids / saved builtinKind values are unchanged, and a
 * saved slot name is preserved in the profile; only the
 * displayed name is unified to these values.
 * Key order is the insert-picker order.
 */
export const BUILTIN_PLUGIN_DISPLAY_NAMES = {
	gate: 'iGATE',
	eq: 'iEQ',
	compressor: 'iCOMP',
	gain: 'iLIMIT',
} as const;

export type BuiltinPluginDisplayKind = keyof typeof BUILTIN_PLUGIN_DISPLAY_NAMES;

/** All four names as one label, e.g. for settings / error text. */
export const BUILTIN_PLUGIN_DISPLAY_NAMES_LABEL = (
	['eq', 'gate', 'compressor', 'gain'] as const
)
	.map((kind) => BUILTIN_PLUGIN_DISPLAY_NAMES[kind])
	.join('／');

/** Unified display name for a saved builtinKind, if it is one. */
export function builtinPluginDisplayName(
	kind: string | null | undefined,
): string | undefined {
	return kind != null && kind in BUILTIN_PLUGIN_DISPLAY_NAMES
		? BUILTIN_PLUGIN_DISPLAY_NAMES[kind as BuiltinPluginDisplayKind]
		: undefined;
}

export function formatReleaseChannelLabel(value: string): string {
	const normalized = value.trim().toLowerCase();
	return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

export const ARCHITECTURE_PATTERNS: ReadonlyArray<{
	pattern: RegExp;
	label: string;
}> = [
	{pattern: /\barm64\b|\baarch64\b|\barmv8\b|\barm64e\b/i, label: 'arm64'},
	{pattern: /\barm\b|\barmv7\b|\barmv6\b/i, label: 'arm'},
	{pattern: /MacIntel/i, label: 'x64'},
	{pattern: /\bx86_64\b|\bx64\b|\bamd64\b|\bwin64\b|\bwow64\b/i, label: 'x64'},
	{pattern: /\bx86\b|\bi[3-6]86\b/i, label: 'x86'},
];

export function normalizeArchitectureValue(value: string | null | undefined): string | undefined {
	if (!value) {
		return undefined;
	}
	const trimmed = value.trim();
	for (const entry of ARCHITECTURE_PATTERNS) {
		if (entry.pattern.test(trimmed)) {
			return entry.label;
		}
	}
	return trimmed || undefined;
}

function getWindowsVersionName(osVersion: string): string {
	const parts = osVersion.split('.');
	const majorVersion = parseInt(parts[0], 10);
	const buildNumber = parseInt(parts[2], 10);
	if (majorVersion === 10) {
		if (buildNumber >= 22000) {
			return 'Windows 11';
		}
		return 'Windows 10';
	}
	return 'Windows';
}

export function formatDesktopOsName(desktopInfo: {os: string; osVersion?: string}): string {
	switch (desktopInfo.os) {
		case 'darwin':
			return 'macOS';
		case 'win32':
			return desktopInfo.osVersion ? getWindowsVersionName(desktopInfo.osVersion) : 'Windows';
		case 'linux':
			return 'Linux';
		default:
			return desktopInfo.os;
	}
}
