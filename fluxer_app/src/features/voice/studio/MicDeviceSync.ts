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
/**
 * Gate 1 fixed-track device resolution state. The standard
 * input-device setting is the source of truth; when it cannot be
 * matched uniquely to a WASAPI endpoint, the fixed track must
 * not silently send from the previously synced device. The
 * bridge lifecycle reads this and stays in explicit no-send
 * until the user picks a device that resolves.
 */
export interface StandardMicSyncState {
	readonly unresolved: boolean;
	readonly message: string | null;
}

let standardMicSyncState: StandardMicSyncState = {unresolved: false, message: null};
/**
 * Mixer-chosen fixed device whose standard-settings sync failed.
 * While set, standard->studio verification must not silently
 * revert the mixer selection to the old standard device: it
 * stays unresolved (explicit no-send + badge) until the
 * standard selection matches the mixer-chosen device.
 */
let mixerSelectionGuard: {deviceId: string | null; name: string} | null = null;

export function getMixerSelectionGuard(): {deviceId: string | null; name: string} | null {
	return mixerSelectionGuard;
}
const standardMicSyncListeners = new Set<(state: StandardMicSyncState) => void>();

export function getStandardMicSyncState(): StandardMicSyncState {
	return standardMicSyncState;
}

export function onStandardMicSyncChange(
	listener: (state: StandardMicSyncState) => void,
): () => void {
	standardMicSyncListeners.add(listener);
	return () => standardMicSyncListeners.delete(listener);
}

function setStandardMicSyncState(next: StandardMicSyncState): void {
	if (
		standardMicSyncState.unresolved === next.unresolved &&
		standardMicSyncState.message === next.message
	) {
		return;
	}
	standardMicSyncState = next;
	for (const listener of [...standardMicSyncListeners]) {
		try {
			listener(next);
		} catch {
			// Listener failure must not break device selection.
		}
	}
}

export function unresolvedMicBadge(label: string, match: MicNameMatch): string {
	return match.kind === 'ambiguous'
		? ambiguousMicBadge(label, match.count)
		: `標準入力デバイス「${label}」に対応するWASAPI入力が見つかりません。送信は停止しています。入力デバイスを選び直してください`;
}

export async function syncStandardMicToStudio(label: string): Promise<MicNameMatch | null> {
	const api = studioMicBridge();
	if (api == null || label.trim() === '') {
		// Failure is never "resolved": explicit unresolved.
		lastVerifiedAtMs = 0;
		lastVerifiedDeviceId = null;
		setStandardMicSyncState({
			unresolved: true,
			message:
				api == null
					? '固定入力デバイスを同期できません（デスクトップブリッジ未接続）。送信は停止しています。'
					: '標準入力デバイス名を取得できません。送信は停止しています。入力デバイスを選び直してください',
		});
		return null;
	}
	try {
		const lists = (await api.listShareInputs()) as {capture?: Array<Record<string, unknown>>} | null;
		const capture = (lists?.capture ?? [])
			.filter((entry) => typeof entry.id === 'string' && typeof entry.name === 'string')
			.map((entry) => ({id: entry.id as string, name: entry.name as string}));
		const match = matchDeviceByName(label, capture);
		if (match.kind !== 'unique') {
			setStandardMicSyncState({unresolved: true, message: unresolvedMicBadge(label, match)});
			return match;
		}
		const raw = (await api.getProfile()) as {profile?: Record<string, unknown>} | Record<string, unknown>;
		const profile = ((raw as {profile?: unknown}).profile ?? raw) as Record<string, unknown>;
		const currentSources = Array.isArray(profile.sources) ? profile.sources : [];
		const currentFixed = currentSources.find((source) => {
			const record = source as Record<string, unknown>;
			return record.id === 'voice-mic' || record.kind === 'voice-mic';
		}) as Record<string, unknown> | undefined;
		// One truth: fixed source deviceId AND voiceFx.inputDeviceId
		// must both equal the resolved device before "resolved".
		const voiceFx = (profile.voiceFx as Record<string, unknown> | undefined) ?? {};
		if (currentFixed?.deviceId === match.device.id && voiceFx.inputDeviceId === match.device.id) {
			setStandardMicSyncState({unresolved: false, message: null});
			return match;
		}
		const sources = Array.isArray(profile.sources) ? profile.sources : [];
		const nextSources = sources.map((source) => {
			const record = source as Record<string, unknown>;
			return record.id === 'voice-mic' || record.kind === 'voice-mic'
				? {...record, deviceId: match.device.id, deviceName: match.device.name}
				: record;
		});
		if (currentFixed == null) {
			nextSources.unshift({
				id: 'voice-mic',
				kind: 'voice-mic',
				name: 'Mic',
				enabled: true,
				deviceId: match.device.id,
				deviceName: match.device.name,
				channelPairStart: 0,
			});
		}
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
		setStandardMicSyncState({unresolved: false, message: null});
		return match;
	} catch (error) {
		lastVerifiedAtMs = 0;
		lastVerifiedDeviceId = null;
		setStandardMicSyncState({
			unresolved: true,
			message: `固定入力デバイスの同期に失敗しました: ${error instanceof Error ? error.message : String(error)}。送信は停止しています。`,
		});
		return null;
	}
}

let lastVerifiedAtMs = 0;
let lastVerifiedDeviceId: string | null = null;

/**
 * Verify (and if needed sync) the standard input device before
 * the fixed track sends. Cached for 5 s per selected device so
 * bridge reconciles do not enumerate devices on every state
 * echo; a device change always re-verifies immediately.
 */
export async function verifyStandardMicSync(): Promise<StandardMicSyncState> {
	const api = studioMicBridge();
	if (api == null) {
		setStandardMicSyncState({
			unresolved: true,
			message: '固定入力デバイスを同期できません（デスクトップブリッジ未接続）。送信は停止しています。',
		});
		return standardMicSyncState;
	}
	try {
		const {default: VoiceSettings} = await import('@app/features/voice/state/VoiceSettings');
		const selectedId = VoiceSettings.inputDeviceId;
		const now = Date.now();
		if (
			mixerSelectionGuard == null &&
			!standardMicSyncState.unresolved &&
			selectedId === lastVerifiedDeviceId &&
			now - lastVerifiedAtMs < 5000
		) {
			return standardMicSyncState;
		}
		if (typeof navigator === 'undefined' || navigator.mediaDevices == null) {
			lastVerifiedAtMs = 0;
			lastVerifiedDeviceId = null;
			setStandardMicSyncState({
				unresolved: true,
				message: '標準入力デバイスを確認できません。送信は停止しています。',
			});
			return standardMicSyncState;
		}
		const devices = await navigator.mediaDevices.enumerateDevices();
		const inputs = devices.filter((device) => device.kind === 'audioinput');
		const selected =
			inputs.find((device) => device.deviceId === selectedId) ??
			(selectedId === 'default' ? inputs.find((device) => device.deviceId === 'default') : undefined);
		const label = selected?.label?.trim() ?? '';
		if (label === '') {
			lastVerifiedAtMs = 0;
			lastVerifiedDeviceId = null;
			setStandardMicSyncState({
				unresolved: true,
				message:
					'標準入力デバイス名を取得できません（権限または機器未接続）。送信は停止しています。入力デバイスを選び直してください',
			});
			return standardMicSyncState;
		}
		// Mixer selection guard: never silently revert a
		// mixer-chosen device to the old standard device.
		if (
			mixerSelectionGuard != null &&
			normalizeDeviceName(label) !== normalizeDeviceName(mixerSelectionGuard.name)
		) {
			lastVerifiedAtMs = 0;
			lastVerifiedDeviceId = null;
			setStandardMicSyncState({
				unresolved: true,
				message: `ミキサーで選んだ入力「${mixerSelectionGuard.name}」を標準設定へ同期できませんでした。送信は停止しています。標準設定でも同じ機器を選んでください`,
			});
			return standardMicSyncState;
		}
		const match = await syncStandardMicToStudio(label);
		if (
			mixerSelectionGuard != null &&
			match?.kind === 'unique' &&
			mixerSelectionGuard.deviceId != null &&
			match.device.id !== mixerSelectionGuard.deviceId
		) {
			lastVerifiedAtMs = 0;
			lastVerifiedDeviceId = null;
			setStandardMicSyncState({
				unresolved: true,
				message: `ミキサーで選んだ入力「${mixerSelectionGuard.name}」と標準設定の機器が一致しません。送信は停止しています。両方で同じ機器を選んでください`,
			});
			return standardMicSyncState;
		}
		if (!standardMicSyncState.unresolved) {
			// Cache only a verified success; failures retry at once.
			mixerSelectionGuard = null;
			lastVerifiedDeviceId = selectedId;
			lastVerifiedAtMs = Date.now();
		} else {
			lastVerifiedAtMs = 0;
			lastVerifiedDeviceId = null;
		}
		return standardMicSyncState;
	} catch (error) {
		lastVerifiedAtMs = 0;
		lastVerifiedDeviceId = null;
		setStandardMicSyncState({
			unresolved: true,
			message: `固定入力デバイスの確認に失敗しました: ${error instanceof Error ? error.message : String(error)}。送信は停止しています。`,
		});
		return standardMicSyncState;
	}
}

/**
 * Studio/WASAPI -> standard settings: match the chosen endpoint
 * name against browser audioinput labels. Unique match updates
 * VoiceSettings.inputDeviceId; ambiguous changes nothing.
 */
export async function syncStudioMicToStandard(
	name: string,
	deviceId: string | null = null,
): Promise<MicNameMatch | null> {
	const fail = (message: string): null => {
		// Guard the mixer selection against silent revert and
		// surface unresolved + badge instead of "resolved".
		mixerSelectionGuard = {deviceId, name};
		lastVerifiedAtMs = 0;
		lastVerifiedDeviceId = null;
		setStandardMicSyncState({unresolved: true, message});
		return null;
	};
	if (name.trim() === '') {
		return fail('ミキサーで選んだ入力デバイス名を取得できません。送信は停止しています。');
	}
	if (typeof navigator === 'undefined' || navigator.mediaDevices == null) {
		return fail(
			`ミキサーで選んだ入力「${name}」を標準設定へ同期できません。送信は停止しています。標準設定でも同じ機器を選んでください`,
		);
	}
	try {
		const devices = await navigator.mediaDevices.enumerateDevices();
		const inputs = devices
			.filter((device) => device.kind === 'audioinput' && device.label !== '')
			.map((device) => ({id: device.deviceId, name: device.label}));
		const match = matchDeviceByName(name, inputs);
		if (match.kind !== 'unique') {
			mixerSelectionGuard = {deviceId, name};
			lastVerifiedAtMs = 0;
			lastVerifiedDeviceId = null;
			setStandardMicSyncState({
				unresolved: true,
				message:
					match.kind === 'ambiguous'
						? ambiguousMicBadge(name, match.count)
						: `ミキサーで選んだ入力「${name}」に対応する標準入力デバイスが見つかりません。送信は停止しています。標準設定でも同じ機器を選んでください`,
			});
			return match;
		}
		const commands = await import('@app/features/voice/commands/VoiceSettingsCommands');
		commands.update({inputDeviceId: match.device.id});
		mixerSelectionGuard = null;
		lastVerifiedAtMs = 0;
		lastVerifiedDeviceId = null;
		setStandardMicSyncState({unresolved: false, message: null});
		return match;
	} catch (error) {
		return fail(
			`ミキサーで選んだ入力「${name}」の同期に失敗しました: ${error instanceof Error ? error.message : String(error)}。送信は停止しています。`,
		);
	}
}

/**
 * Mixer "default/none" selection: sync the standard input to
 * 'default' explicitly, then verification resolves it to the
 * actual endpoint. Never leave the old standard device to
 * silently revert the none selection.
 */
export async function syncStudioMicNoneToStandard(): Promise<void> {
	mixerSelectionGuard = null;
	lastVerifiedAtMs = 0;
	lastVerifiedDeviceId = null;
	try {
		const commands = await import('@app/features/voice/commands/VoiceSettingsCommands');
		commands.update({inputDeviceId: 'default'});
	} catch (error) {
		setStandardMicSyncState({
			unresolved: true,
			message: `既定マイクへの同期に失敗しました: ${error instanceof Error ? error.message : String(error)}。送信は停止しています。`,
		});
		return;
	}
	await verifyStandardMicSync();
}
