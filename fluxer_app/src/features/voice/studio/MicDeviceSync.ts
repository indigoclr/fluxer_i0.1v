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

import {enumerateShareInputs} from './ShareInputsEnumeration';

export interface NamedDevice {
	id: string;
	name: string;
	/** Browser groupId: default/communications/physical rows of one endpoint share it. */
	groupId?: string;
}

export type MicNameMatch =
	| {kind: 'unique'; device: NamedDevice}
	| {kind: 'none'}
	| {kind: 'ambiguous'; count: number};

/** Normalize a device label for cross-namespace comparison. */
export function normalizeDeviceName(name: string): string {
	let normalized = name
		.normalize('NFKC')
		.toLowerCase()
		.replace(/[\u200b-\u200d\ufeff]/gu, '')
		// Browser labels append a USB VID:PID suffix on some
		// platforms ("... (2a39:3fd9)"); the settings UI strips it
		// for display, so comparison must strip it too or the same
		// device shown in both places never matches.
		.replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/u, '')
		.replace(/\s+/gu, ' ')
		.trim();
	// Browser labels often prefix the role: "Default - " /
	// "Communications - ", localized on Japanese Windows as
	// "既定 - " / "通信 - " (and the ADM wrapper "default (...)").
	// Strip repeatedly so stacked wrappers still resolve.
	for (let pass = 0; pass < 3; pass += 1) {
		const stripped = normalized
			.replace(/^(default|communications|既定のデバイス|既定|通信)\s*[-–—:]\s*/u, '')
			.replace(/^(default|既定のデバイス|既定)\s*\((.+)\)$/u, '$2')
			.trim();
		if (stripped === normalized) break;
		normalized = stripped;
	}
	return normalized;
}

/**
 * Same-endpoint name test across namespaces. Exact normalized
 * equality, or the asymmetric stem rule: one side is the bare
 * stem and the other side is that stem plus a trailing driver
 * parenthesis, and the stem still identifies a channel pair /
 * endpoint (contains a digit or is long enough).
 *
 * The rule must stay asymmetric. Dropping the parenthesis on
 * BOTH sides collapsed distinct devices into one whenever the
 * shared stem was long or numbered: "Microphone Array
 * (Realtek Audio)" vs "Microphone Array (USB Audio)",
 * "Babyface Pro (Analog 1+2)" vs "Babyface Pro (Analog 3+4)",
 * "Analog (1+2) (RME Babyface Pro)" vs the FS model. When both
 * sides carry a driver parenthesis and they differ, the names
 * are different devices — never guess (a false negative only
 * leaves the explicit no-send badge until both sides are
 * picked by hand).
 */
export function deviceNamesMatch(a: string, b: string): boolean {
	const left = normalizeDeviceName(a);
	const right = normalizeDeviceName(b);
	if (left === '' || right === '') return false;
	if (left === right) return true;
	const leftSplit = splitDriverSuffix(left);
	const rightSplit = splitDriverSuffix(right);
	if (leftSplit.suffix != null && rightSplit.suffix != null) return false;
	if (leftSplit.suffix == null && rightSplit.suffix == null) return false;
	const stem = leftSplit.suffix != null ? leftSplit.stem : rightSplit.stem;
	const bare = leftSplit.suffix != null ? right : left;
	return bare === stem && (/\d/u.test(stem) || stem.length >= 8);
}

/**
 * Split a trailing driver parenthesis ("... (RME Babyface
 * Pro)", "... (Realtek(R) Audio)") from its stem. A trailing
 * parenthesis without letters is part of the endpoint identity
 * — a channel pair "(1+2)" / "(3+4)" or a duplicate-instance
 * "(2)" — and is never stripped: "Analog (1+2)" is the bare
 * stem of "Analog (1+2) (RME Babyface Pro)", and stripping the
 * pair as well made that same-device pair fail to match.
 */
function splitDriverSuffix(normalized: string): {stem: string; suffix: string | null} {
	if (!normalized.endsWith(')')) return {stem: normalized, suffix: null};
	let depth = 0;
	for (let index = normalized.length - 1; index >= 0; index -= 1) {
		const char = normalized[index];
		if (char === ')') depth += 1;
		else if (char === '(') {
			depth -= 1;
			if (depth === 0) {
				const suffix = normalized.slice(index + 1, -1).trim();
				if (!/\p{L}/u.test(suffix)) return {stem: normalized, suffix: null};
				return {stem: normalized.slice(0, index).trim(), suffix};
			}
		}
	}
	return {stem: normalized, suffix: null};
}

const PSEUDO_DEVICE_IDS = new Set(['default', 'communications']);

/**
 * Collapse rows that are the same endpoint seen through
 * different roles: Chromium lists one Windows endpoint three
 * times (deviceId "default", "communications", and the physical
 * hash, often sharing one groupId). Counting those as three
 * same-name devices made every default-endpoint sync
 * "ambiguous" and left the mixer guard stuck in no-send even
 * though both sides showed the identical device. Prefer the
 * physical row; only when no physical row exists keep a single
 * pseudo row ("default" first). Distinct physical endpoints
 * with the same name stay ambiguous — never guess.
 */
function collapseSameEndpointRows(matches: Array<NamedDevice>): Array<NamedDevice> {
	const byId = new Map<string, NamedDevice>();
	for (const match of matches) {
		if (!byId.has(match.id)) byId.set(match.id, match);
	}
	const rows = [...byId.values()];
	const physical = rows.filter((row) => !PSEUDO_DEVICE_IDS.has(row.id));
	if (physical.length > 0) {
		const groups = new Set(physical.map((row) => row.groupId).filter((g) => g != null && g !== ''));
		if (
			physical.length > 1 &&
			groups.size === 1 &&
			physical.every((row) => row.groupId != null && row.groupId !== '')
		) {
			return [physical[0] as NamedDevice];
		}
		return physical;
	}
	const preferred = rows.find((row) => row.id === 'default') ?? rows[0];
	return preferred == null ? [] : [preferred];
}

export function matchDeviceByName(name: string, candidates: Array<NamedDevice>): MicNameMatch {
	const target = normalizeDeviceName(name);
	if (target === '') return {kind: 'none'};
	const exact = candidates.filter((candidate) => normalizeDeviceName(candidate.name) === target);
	const rawMatches =
		exact.length > 0
			? exact
			: candidates.filter((candidate) => deviceNamesMatch(candidate.name, name));
	const matches = collapseSameEndpointRows(rawMatches);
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
 * Mixer-chosen fixed device whose standard-settings sync has
 * not (yet) succeeded. Set provisionally at the instant of the
 * explicit mixer selection — before the profile edit and before
 * any async enumeration — so a verification resolving in
 * between cannot silently revert the mixer selection to the old
 * standard device. While provisional, verification is blocked
 * (explicit no-send) and the in-flight sync owns resolution;
 * after a failed sync the guard stays non-provisional and
 * verification resolves only once the standard selection
 * matches the mixer-chosen device (or 'default' for a
 * none selection).
 */
let mixerSelectionGuard: {
	deviceId: string | null;
	name: string;
	generation: number;
	standardDeviceId: string | null;
	provisional: boolean;
	none: boolean;
} | null = null;

/**
 * Standard-chosen device whose studio sync has not (yet)
 * resolved. Set provisionally at the instant of the explicit
 * standard selection — before the settings write — so send
 * stops from the old device immediately and a mixer sync
 * started earlier cannot land afterwards (generation check).
 * Verification for that generation owns resolution and clears
 * it on completion, success or failure.
 */
let standardSelectionGuard: {generation: number; deviceId: string | null} | null = null;

/** Last standard inputDeviceId observed by sync/verify, used as
 * the mixer guard's supersede snapshot when the explicit
 * selection happens before any async read can run. */
let lastSeenStandardDeviceId: string | null = null;

/**
 * Selection generation: every explicit selection (mixer or
 * standard) starts a new generation. Async sync work captures
 * its generation and must not write state, the guard, or the
 * other side's selection after a newer selection superseded it
 * — a slow enumerate/list resolving late otherwise rewound the
 * user's newer choice.
 */
let syncGeneration = 0;
let lastVerifiedAtMs = 0;
let lastVerifiedDeviceId: string | null = null;

function beginSelectionGeneration(): number {
	syncGeneration += 1;
	lastVerifiedAtMs = 0;
	lastVerifiedDeviceId = null;
	return syncGeneration;
}

function isCurrentGeneration(generation: number): boolean {
	return generation === syncGeneration;
}

/**
 * Standard-side explicit change: the user picked a device in
 * standard settings, so any older mixer guard is superseded.
 * Without this the guard blocked the standard choice forever
 * (explicit no-send) until the mixer device was re-picked.
 * Settings handlers call this BEFORE writing the new
 * inputDeviceId (the write can synchronously trigger bridge
 * reconciles) and before verify; verify also detects a changed
 * standard id on its own (below) for entry points that do not.
 * The provisional guard stops send from the old device at once
 * instead of leaving the previous resolved state in place
 * while verification enumerates.
 */
export function noteStandardMicExplicitChange(deviceId: string | null = null): number {
	const generation = beginSelectionGeneration();
	mixerSelectionGuard = null;
	standardSelectionGuard = {generation, deviceId};
	if (deviceId != null) lastSeenStandardDeviceId = deviceId;
	setStandardMicSyncState({
		unresolved: true,
		message: '入力デバイスを同期しています。送信は停止しています。',
	});
	return generation;
}

/**
 * Mixer-side explicit change, provisional guard half. The strip
 * selector calls this BEFORE its profile edit (the edit can
 * synchronously trigger bridge reconciles whose verification
 * would otherwise sync the old standard device back over the
 * new mixer choice) and passes the returned generation to
 * syncStudioMicToStandard, which owns resolution from there.
 */
export function beginMixerMicExplicitSelection(name: string, deviceId: string | null): number {
	const generation = beginSelectionGeneration();
	standardSelectionGuard = null;
	mixerSelectionGuard = {
		deviceId,
		name,
		generation,
		standardDeviceId: lastSeenStandardDeviceId,
		provisional: true,
		none: false,
	};
	setStandardMicSyncState({
		unresolved: true,
		message: `ミキサーで選んだ入力「${name}」を同期しています。送信は停止しています。`,
	});
	return generation;
}

/** Mixer "default/none" explicit change: same provisional
 * guard, resolved by syncStudioMicNoneToStandard. */
export function beginMixerMicNoneExplicitSelection(): number {
	const generation = beginSelectionGeneration();
	standardSelectionGuard = null;
	mixerSelectionGuard = {
		deviceId: null,
		name: '既定のマイク',
		generation,
		standardDeviceId: lastSeenStandardDeviceId,
		provisional: true,
		none: true,
	};
	setStandardMicSyncState({
		unresolved: true,
		message: '既定のマイクへ同期しています。送信は停止しています。',
	});
	return generation;
}

export function getMixerSelectionGuard(): {
	deviceId: string | null;
	name: string;
	provisional: boolean;
} | null {
	return mixerSelectionGuard;
}

export function getStandardSelectionGuard(): {deviceId: string | null} | null {
	return standardSelectionGuard;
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

async function listWasapiCaptureDevices(): Promise<Array<NamedDevice>> {
	// Enumeration is owned by ShareInputsEnumeration: concurrent
	// strip/share/sync callers share one listShareInputs call and
	// one normalized error instead of enumerating (and failing)
	// independently per surface.
	const {raw, error} = await enumerateShareInputs();
	const capture = Array.isArray(raw?.capture) ? (raw.capture as Array<Record<string, unknown>>) : [];
	const devices = capture
		.filter((entry) => typeof entry.id === 'string' && typeof entry.name === 'string')
		.map((entry) => ({id: entry.id as string, name: entry.name as string}));
	if (devices.length === 0 && error != null) throw new Error(error);
	return devices;
}

/** Browser audioinput enumeration, single-flight: verification
 * and mixer->standard sync resolving at the same time share one
 * enumerateDevices call instead of racing two. */
let browserEnumerationInFlight: Promise<Array<NamedDevice>> | null = null;

function enumerateBrowserAudioInputs(): Promise<Array<NamedDevice>> {
	if (browserEnumerationInFlight != null) return browserEnumerationInFlight;
	browserEnumerationInFlight = (async () => {
		try {
			const devices = await navigator.mediaDevices.enumerateDevices();
			return devices
				.filter((device) => device.kind === 'audioinput')
				.map((device) => ({id: device.deviceId, name: device.label, groupId: device.groupId}));
		} finally {
			browserEnumerationInFlight = null;
		}
	})();
	return browserEnumerationInFlight;
}

export async function syncStandardMicToStudio(
	label: string,
	generation: number = syncGeneration,
): Promise<MicNameMatch | null> {
	const api = studioMicBridge();
	if (!isCurrentGeneration(generation)) return null;
	// A provisional mixer guard owns resolution: writing the
	// standard device into the profile now would revert the
	// explicit mixer selection that is still syncing.
	if (mixerSelectionGuard?.provisional === true) return null;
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
		const capture = await listWasapiCaptureDevices();
		if (!isCurrentGeneration(generation)) return null;
		const match = matchDeviceByName(label, capture);
		if (match.kind !== 'unique') {
			setStandardMicSyncState({unresolved: true, message: unresolvedMicBadge(label, match)});
			return match;
		}
		const raw = (await api.getProfile()) as {profile?: Record<string, unknown>} | Record<string, unknown>;
		if (!isCurrentGeneration(generation)) return null;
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
		if (!isCurrentGeneration(generation)) return null;
		if (typeof api.updateProfile === 'function') {
			await api.updateProfile({patch, baseRevision: profile.revision ?? 0});
		} else {
			await api.saveProfile({
				...profile,
				voiceFx: {...((profile.voiceFx as Record<string, unknown>) ?? {}), inputDeviceId: match.device.id},
				sources: nextSources,
			});
		}
		if (!isCurrentGeneration(generation)) {
			// The profile write landed after a newer explicit
			// selection superseded this sync and may have
			// reverted that selection in the profile. Re-verify
			// the current selection so it is re-asserted (a
			// provisional mixer guard blocks this until its own
			// sync resolves, and that resolution re-verifies).
			void verifyStandardMicSync().catch(() => undefined);
			return null;
		}
		setStandardMicSyncState({unresolved: false, message: null});
		return match;
	} catch (error) {
		if (!isCurrentGeneration(generation)) return null;
		lastVerifiedAtMs = 0;
		lastVerifiedDeviceId = null;
		setStandardMicSyncState({
			unresolved: true,
			message: `固定入力デバイスの同期に失敗しました: ${error instanceof Error ? error.message : String(error)}。送信は停止しています。`,
		});
		return null;
	}
}

/**
 * Verify (and if needed sync) the standard input device before
 * the fixed track sends. Cached for 5 s per selected device so
 * bridge reconciles do not enumerate devices on every state
 * echo; a device change always re-verifies immediately.
 * Concurrent verifications of one selection generation share a
 * single run (single-flight) instead of racing enumerations
 * whose older result could land last.
 */
let verifyInFlight: {generation: number; promise: Promise<StandardMicSyncState>} | null = null;

export function verifyStandardMicSync(): Promise<StandardMicSyncState> {
	const generation = syncGeneration;
	if (verifyInFlight != null && verifyInFlight.generation === generation) {
		return verifyInFlight.promise;
	}
	const promise = verifyStandardMicSyncOnce(generation).finally(() => {
		if (verifyInFlight?.promise === promise) verifyInFlight = null;
	});
	verifyInFlight = {generation, promise};
	return promise;
}

async function verifyStandardMicSyncOnce(generation: number): Promise<StandardMicSyncState> {
	// Provisional mixer guard: the explicit mixer selection is
	// still syncing and owns resolution. Verification must not
	// sync the old standard device back over it, and send stays
	// explicitly stopped until the sync resolves.
	if (mixerSelectionGuard?.provisional === true) {
		setStandardMicSyncState({
			unresolved: true,
			message: `ミキサーで選んだ入力「${mixerSelectionGuard.name}」を同期しています。送信は停止しています。`,
		});
		return standardMicSyncState;
	}
	const api = studioMicBridge();
	if (api == null) {
		if (standardSelectionGuard?.generation === generation) standardSelectionGuard = null;
		setStandardMicSyncState({
			unresolved: true,
			message: '固定入力デバイスを同期できません（デスクトップブリッジ未接続）。送信は停止しています。',
		});
		return standardMicSyncState;
	}
	try {
		const {default: VoiceSettings} = await import('@app/features/voice/state/VoiceSettings');
		if (!isCurrentGeneration(generation)) return standardMicSyncState;
		const selectedId = VoiceSettings.inputDeviceId;
		lastSeenStandardDeviceId = selectedId;
		// A standard id different from the one current when the
		// guard was set is an explicit standard-side change: it
		// supersedes the old mixer guard instead of being
		// blocked by it forever. A none guard is superseded the
		// same way, and resolved (not superseded) by 'default'.
		if (
			mixerSelectionGuard != null &&
			!mixerSelectionGuard.none &&
			mixerSelectionGuard.standardDeviceId != null &&
			selectedId !== mixerSelectionGuard.standardDeviceId
		) {
			mixerSelectionGuard = null;
		}
		const now = Date.now();
		if (
			mixerSelectionGuard == null &&
			standardSelectionGuard == null &&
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
		const inputs = await enumerateBrowserAudioInputs();
		if (!isCurrentGeneration(generation)) return standardMicSyncState;
		// Mirror the settings UI's effective-device display: a
		// stale stored id is shown as the default-route device,
		// so verification must resolve that same device instead
		// of reporting a name it cannot read while the screen
		// shows a concrete endpoint.
		const selected =
			inputs.find((device) => device.id === selectedId) ??
			inputs.find((device) => device.id === 'default') ??
			inputs[0];
		const label = selected?.name?.trim() ?? '';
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
		// Identity is decided by resolving the standard label
		// to a WASAPI endpoint id BEFORE any profile write —
		// not by strict display-name equality, which broke on
		// role prefixes / USB suffixes the UI strips, leaving
		// both sides showing the same device in no-send.
		if (mixerSelectionGuard != null) {
			const guard = mixerSelectionGuard;
			if (guard.none) {
				if (selectedId !== 'default') {
					lastVerifiedAtMs = 0;
					lastVerifiedDeviceId = null;
					setStandardMicSyncState({
						unresolved: true,
						message:
							'ミキサーで既定のマイクを選んでいますが、標準設定へ同期できていません。送信は停止しています。標準設定でも既定を選んでください',
					});
					return standardMicSyncState;
				}
				// Standard side now agrees ('default'): fall
				// through and resolve the actual endpoint.
			} else {
				let sameDevice = deviceNamesMatch(label, guard.name);
				if (guard.deviceId != null) {
					const resolved = matchDeviceByName(label, await listWasapiCaptureDevices());
					if (!isCurrentGeneration(generation)) return standardMicSyncState;
					sameDevice = resolved.kind === 'unique' && resolved.device.id === guard.deviceId;
				}
				if (!sameDevice) {
					lastVerifiedAtMs = 0;
					lastVerifiedDeviceId = null;
					setStandardMicSyncState({
						unresolved: true,
						message: `ミキサーで選んだ入力「${guard.name}」を標準設定へ同期できませんでした。送信は停止しています。標準設定でも同じ機器を選んでください`,
					});
					return standardMicSyncState;
				}
			}
		}
		const match = await syncStandardMicToStudio(label, generation);
		if (!isCurrentGeneration(generation)) return standardMicSyncState;
		if (
			mixerSelectionGuard != null &&
			!mixerSelectionGuard.none &&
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
		if (!isCurrentGeneration(generation)) return standardMicSyncState;
		lastVerifiedAtMs = 0;
		lastVerifiedDeviceId = null;
		setStandardMicSyncState({
			unresolved: true,
			message: `固定入力デバイスの確認に失敗しました: ${error instanceof Error ? error.message : String(error)}。送信は停止しています。`,
		});
		return standardMicSyncState;
	} finally {
		// Verification owned the provisional standard guard for
		// this generation; it is resolved either way now (the
		// sync state itself carries success or the failure).
		if (standardSelectionGuard?.generation === generation) {
			standardSelectionGuard = null;
		}
	}
}

/**
 * Studio/WASAPI -> standard settings: match the chosen endpoint
 * name against browser audioinput labels. Unique match updates
 * VoiceSettings.inputDeviceId; ambiguous changes nothing.
 * Callers that already raised the provisional guard with
 * beginMixerMicExplicitSelection (before their profile edit)
 * pass its generation; other callers get the guard raised
 * synchronously here, before the first await.
 */
export async function syncStudioMicToStandard(
	name: string,
	deviceId: string | null = null,
	provisionalGeneration?: number,
): Promise<MicNameMatch | null> {
	if (
		provisionalGeneration != null &&
		(mixerSelectionGuard?.generation !== provisionalGeneration || !mixerSelectionGuard.provisional)
	) {
		// Superseded before the sync even started (a newer
		// explicit selection owns the state now): abandon
		// instead of resurrecting this choice over it.
		return null;
	}
	const generation = provisionalGeneration ?? beginMixerMicExplicitSelection(name, deviceId);
	let standardDeviceId: string | null = mixerSelectionGuard?.standardDeviceId ?? null;
	try {
		const {default: VoiceSettings} = await import('@app/features/voice/state/VoiceSettings');
		standardDeviceId = VoiceSettings.inputDeviceId;
		lastSeenStandardDeviceId = standardDeviceId;
		if (mixerSelectionGuard?.generation === generation) {
			mixerSelectionGuard.standardDeviceId = standardDeviceId;
		}
	} catch {
		// Guard still works via noteStandardMicExplicitChange.
	}
	if (!isCurrentGeneration(generation)) return null;
	const fail = (message: string): null => {
		if (!isCurrentGeneration(generation)) return null;
		// Guard the mixer selection against silent revert and
		// surface unresolved + badge instead of "resolved".
		mixerSelectionGuard = {
			deviceId,
			name,
			generation,
			standardDeviceId,
			provisional: false,
			none: false,
		};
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
		const inputs = (await enumerateBrowserAudioInputs()).filter((device) => device.name !== '');
		if (!isCurrentGeneration(generation)) return null;
		const match = matchDeviceByName(name, inputs);
		if (match.kind !== 'unique') {
			mixerSelectionGuard = {
				deviceId,
				name,
				generation,
				standardDeviceId,
				provisional: false,
				none: false,
			};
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
		if (!isCurrentGeneration(generation)) return null;
		commands.update({inputDeviceId: match.device.id});
		mixerSelectionGuard = null;
		lastSeenStandardDeviceId = match.device.id;
		lastVerifiedAtMs = 0;
		lastVerifiedDeviceId = null;
		setStandardMicSyncState({unresolved: false, message: null});
		// Re-assert the profile against the now-agreed standard
		// device: a standard->studio write that was already in
		// flight when this selection was made may have landed
		// after the mixer profile edit and reverted it.
		void verifyStandardMicSync().catch(() => undefined);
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
 * silently revert the none selection. Callers that already
 * raised the provisional guard with
 * beginMixerMicNoneExplicitSelection pass its generation.
 */
export async function syncStudioMicNoneToStandard(provisionalGeneration?: number): Promise<void> {
	if (
		provisionalGeneration != null &&
		(mixerSelectionGuard?.generation !== provisionalGeneration ||
			!mixerSelectionGuard.provisional ||
			!mixerSelectionGuard.none)
	) {
		return;
	}
	const generation = provisionalGeneration ?? beginMixerMicNoneExplicitSelection();
	lastVerifiedAtMs = 0;
	lastVerifiedDeviceId = null;
	try {
		const commands = await import('@app/features/voice/commands/VoiceSettingsCommands');
		if (!isCurrentGeneration(generation)) return;
		commands.update({inputDeviceId: 'default'});
		lastSeenStandardDeviceId = 'default';
	} catch (error) {
		if (!isCurrentGeneration(generation)) return;
		// Keep the (now non-provisional) none guard: verification
		// must not revert the none selection to the old standard
		// device; it resolves once standard agrees on 'default'.
		if (mixerSelectionGuard?.generation === generation) {
			mixerSelectionGuard.provisional = false;
		}
		setStandardMicSyncState({
			unresolved: true,
			message: `既定マイクへの同期に失敗しました: ${error instanceof Error ? error.message : String(error)}。送信は停止しています。`,
		});
		return;
	}
	// Standard side agrees now; verification resolves the
	// actual default endpoint into the profile.
	if (mixerSelectionGuard?.generation === generation) {
		mixerSelectionGuard.provisional = false;
	}
	await verifyStandardMicSync();
}
