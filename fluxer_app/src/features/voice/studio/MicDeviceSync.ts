// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Mic device identity sync between the two ID namespaces:
 * - standard voice settings: browser MediaDeviceInfo.deviceId
 *   (opaque, origin-scoped hash) + label
 * - studio/WASAPI: endpoint id + friendly name
 *
 * The IDs can never be compared directly, so the only honest bridge
 * is the device NAME. A unique normalized-name match syncs the
 * other side; zero matches leave it alone; multiple matches are
 * ambiguous — never guess, surface a badge instead.
 */

export interface NamedDevice {
	id: string;
	name: string;
}

export type MicNameMatch =
	| {kind: 'unique'; device: NamedDevice}
	| {kind: 'none'}
	| {kind: 'ambiguous'; count: number};

/** Normalize a device label for cross-namespace comparison. */
export function normalizeDeviceName(name: string): string {
	return name
		.normalize('NFKC')
		.toLowerCase()
		// Browser labels often prefix "Default - " / "Communications - ".
		.replace(/^(default|communications)\s*[-–—:]\s*/u, '')
		// WASAPI friendly names append the driver in parentheses,
		// e.g. "マイク (Realtek(R) Audio)"; browser labels usually
		// carry the same suffix, but strip it when comparing so a
		// suffix-only difference still matches uniquely.
		.replace(/\s+/gu, ' ')
		.trim();
}

function stripDriverSuffix(normalized: string): string {
	return normalized.replace(/\s*\([^)]*\)\s*$/u, '').trim();
}

export function matchDeviceByName(name: string, candidates: Array<NamedDevice>): MicNameMatch {
	const target = normalizeDeviceName(name);
	if (target === '') return {kind: 'none'};
	const exact = candidates.filter((candidate) => normalizeDeviceName(candidate.name) === target);
	const matches =
		exact.length > 0
			? exact
			: candidates.filter(
					(candidate) =>
						stripDriverSuffix(normalizeDeviceName(candidate.name)) === stripDriverSuffix(target),
				);
	if (matches.length === 0) return {kind: 'none'};
	if (matches.length > 1) return {kind: 'ambiguous', count: matches.length};
	return {kind: 'unique', device: matches[0] as NamedDevice};
}

/** Badge text for an ambiguous same-name situation (never guess). */
export function ambiguousMicBadge(name: string, count: number): string {
	return `同名マイクが${count}件（${name}）: 標準設定とWASAPI側を自動同期できません。両方で同じ機器を選んでください`;
}

interface StudioMicBridge {
	listShareInputs(): Promise<unknown>;
	getProfile(): Promise<unknown>;
	updateProfile?(patch: unknown): Promise<unknown>;
	saveProfile(profile: unknown): Promise<unknown>;
}

function studioMicBridge(): StudioMicBridge | null {
	try {
		const api = (window as unknown as {fluxerStudio?: Partial<StudioMicBridge>}).fluxerStudio;
		if (api != null && typeof api.listShareInputs === 'function' && typeof api.getProfile === 'function') {
			return api as StudioMicBridge;
		}
	} catch {
		// Bridge access must never break device selection.
	}
	return null;
}

/**
 * Standard settings -> studio/WASAPI: match the chosen browser mic
 * label against WASAPI capture endpoints by name. Unique match
 * writes voiceFx.inputDeviceId + the voice source deviceId/
 * deviceName as a partial profile update; ambiguous/none changes
 * nothing and reports why (caller shows the badge).
 */
export async function syncStandardMicToStudio(label: string): Promise<MicNameMatch | null> {
	const api = studioMicBridge();
	if (api == null || label.trim() === '') return null;
	try {
		const lists = (await api.listShareInputs()) as {capture?: Array<Record<string, unknown>>} | null;
		const capture = (lists?.capture ?? [])
			.filter((entry) => typeof entry.id === 'string' && typeof entry.name === 'string')
			.map((entry) => ({id: entry.id as string, name: entry.name as string}));
		const match = matchDeviceByName(label, capture);
		if (match.kind !== 'unique') return match;
		const raw = (await api.getProfile()) as {profile?: Record<string, unknown>} | Record<string, unknown>;
		const profile = ((raw as {profile?: unknown}).profile ?? raw) as Record<string, unknown>;
		const sources = Array.isArray(profile.sources) ? profile.sources : [];
		const nextSources = sources.map((source) => {
			const record = source as Record<string, unknown>;
			return record.id === 'voice-mic' || record.kind === 'voice-mic'
				? {...record, deviceId: match.device.id, deviceName: match.device.name}
				: record;
		});
		const patch = {
			voiceFx: {inputDeviceId: match.device.id},
			sources: nextSources,
		};
		if (typeof api.updateProfile === 'function') {
			await api.updateProfile({patch, baseRevision: profile.revision ?? 0});
		} else {
			await api.saveProfile({
				...profile,
				voiceFx: {...((profile.voiceFx as Record<string, unknown>) ?? {}), inputDeviceId: match.device.id},
				sources: nextSources,
			});
		}
		return match;
	} catch {
		return null;
	}
}

/**
 * Studio/WASAPI -> standard settings: match the chosen endpoint
 * name against browser audioinput labels. Unique match updates
 * VoiceSettings.inputDeviceId; ambiguous changes nothing.
 */
export async function syncStudioMicToStandard(name: string): Promise<MicNameMatch | null> {
	if (name.trim() === '' || typeof navigator === 'undefined' || navigator.mediaDevices == null) {
		return null;
	}
	try {
		const devices = await navigator.mediaDevices.enumerateDevices();
		const inputs = devices
			.filter((device) => device.kind === 'audioinput' && device.label !== '')
			.map((device) => ({id: device.deviceId, name: device.label}));
		const match = matchDeviceByName(name, inputs);
		if (match.kind !== 'unique') return match;
		const commands = await import('@app/features/voice/commands/VoiceSettingsCommands');
		commands.update({inputDeviceId: match.device.id});
		return match;
	} catch {
		return null;
	}
}
