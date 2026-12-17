// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import {
	BUILTIN_PLUGIN_DEFS,
	createBuiltinSlot,
	defaultStudioProfile,
	FIXED_STUDIO_SETTING_KEYS,
	isBuiltinPluginKind,
	isBuiltinSlot,
	MASTER_IN_ID,
	MAX_BLACKLIST_ENTRIES,
	MAX_BUSES,
	MAX_MIXER_INPUTS,
	MAX_PLUGIN_STATE_BASE64_CHARS,
	MAX_ROUTES,
	MAX_SOURCES,
	MAX_STRIPS,
	TRACK_INSERT_CAPACITY,
	VOICE_INSERT_CAPACITY,
	normalizeBuiltinParams,
	STUDIO_PROFILE_VERSION,
	type StudioProfile,
	type Vst3PluginSlot,
} from '@electron/studio/Types';
import {fromPortableRelative, toPortableRelative} from '@electron/studio/AudioPolicy';
import {panGains} from '@electron/studio/Mixer';
import {canonicalCaptureSelection} from '@electron/studio/WindowsAudio';

/**
 * Persists the studio profile inside the portable data directory.
 *
 * Writes are atomic (temp file + rename, with the previous good copy kept
 * as .bak) so pulling a USB stick mid-save cannot corrupt the only copy.
 * A corrupt profile falls back to the backup, then to defaults — and the
 * caller is told which happened instead of it being silent.
 */

export type ProfileLoadSource = 'profile' | 'backup' | 'default';

export interface ProfileLoadResult {
	readonly profile: StudioProfile;
	readonly source: ProfileLoadSource;
	readonly error: string | null;
	/**
	 * Runtime-only migration hints read from a legacy profile before
	 * its dead fields were deleted. Never persisted: the share picker
	 * folds a legacy app-audio OFF into standard shareAppAudio once,
	 * and machine detection seeds the runtime tier until the main
	 * process re-detects the current PC.
	 */
	readonly legacyScreenShareAppAudio?: boolean;
	readonly legacyMachineDetection?: {
		readonly cores: number;
		readonly totalRamGB: number;
		readonly gpuName: string;
		readonly hwEncoder: boolean;
	} | null;
}

/** Extract runtime-only hints from a raw (pre-migration) profile. */
export function legacyProfileHints(raw: unknown): Pick<ProfileLoadResult, 'legacyScreenShareAppAudio' | 'legacyMachineDetection'> {
	if (!isRecord(raw) || !isRecord(raw.settings)) return {};
	const settings = raw.settings;
	const hints: {legacyScreenShareAppAudio?: boolean; legacyMachineDetection?: ProfileLoadResult['legacyMachineDetection']} = {};
	if (typeof settings.screenShareAppAudio === 'boolean') {
		hints.legacyScreenShareAppAudio = settings.screenShareAppAudio;
	}
	if (
		settings.machineDetected === true &&
		typeof settings.detectedCores === 'number' && settings.detectedCores > 0 &&
		typeof settings.detectedRamGB === 'number' && settings.detectedRamGB > 0
	) {
		hints.legacyMachineDetection = {
			cores: settings.detectedCores,
			totalRamGB: settings.detectedRamGB,
			gpuName: typeof settings.detectedGpu === 'string' ? settings.detectedGpu : '',
			hwEncoder: settings.detectedHwEncoder === true,
		};
	}
	return hints;
}

const PROFILE_FILE = 'studio-profile.json';

/**
 * Cap clamp with a visible trace: exceeding a profile cap is
 * never silent. The main-process log records what was dropped,
 * and validateRouting (Mixer.ts) warns again at save time when a
 * list sits at its cap, so the user sees it in the UI problems.
 */
function clampToCap<T>(items: Array<T>, cap: number, label: string): Array<T> {
	if (items.length <= cap) return items;
	console.warn(
		`[studio] ${label}: ${items.length} entries exceed the cap of ${cap}; keeping the first ${cap}`,
	);
	return items.slice(0, cap);
}

/**
 * Normalize one insert slot on load. Built-in slots get their parameter
 * defaults filled and clamped, and always keep path '' with null
 * classId/state. An unknown builtinKind (newer/foreign profile) is
 * dropped to null but the slot itself is kept, so nothing silently
 * disappears from the chain.
 */
function migratePluginSlot(slot: Vst3PluginSlot): Vst3PluginSlot {
	// Closed record: only the known slot fields survive migration,
	// so hand-edited/legacy keys never round-trip back into storage.
	const base = {
		id: slot.id,
		name: typeof slot.name === 'string' ? slot.name : '',
		enabled: slot.enabled !== false,
		bypassed: slot.bypassed === true,
	};
	if (slot.empty === true) {
		return {...base, name: '', path: '', classId: null, stateBase64: null, builtinKind: null, enabled: false, bypassed: true, empty: true};
	}
	if ((slot.builtinKind as unknown) === 'limiter') {
		// Former standalone limiter (removed 2026-12-15, upward
		// compression included): migrate to the gain plug-in with
		// its limiter section on, preserving ceiling/threshold/
		// release (attack 0.01 ms = former instant attack, Gate 3)
		// and slot identity/order/bypass. Upward params
		// are dropped, never re-saved.
		const raw = isRecord(slot.builtinParams) ? slot.builtinParams : {};
		return {
			...base,
			name:
				base.name.length > 0 &&
				!['内蔵リミッター', '内蔵ゲイン'].includes(base.name)
					? base.name
					: BUILTIN_PLUGIN_DEFS.gain.label,
			path: '',
			classId: null,
			stateBase64: null,
			builtinKind: 'gain',
			builtinParams: normalizeBuiltinParams('gain', {
				gainDb: 0,
				limiterEnabled: true,
				limiterCeilingDb: raw.ceilingDb,
				limiterThresholdDb: raw.thresholdDb,
				limiterAttackMs: 0.01,
				limiterReleaseMs:
					typeof raw.releaseMs === 'number' && Number.isFinite(raw.releaseMs)
						? raw.releaseMs
						: undefined,
			}),
		};
	}
	if (isBuiltinPluginKind(slot.builtinKind)) {
		const kind = slot.builtinKind;
		return {
			...base,
			// Gate 3 rename: old saved labels (legacy strings
			// below, kept only to recognise them, never
			// displayed) become the unified display names
			// (BUILTIN_PLUGIN_DISPLAY_NAMES); custom saved
			// names are preserved in the profile, while the
			// displayed name is always the unified one.
			name:
				base.name.length > 0 &&
				![
					'内蔵EQ',
					'内蔵ゲート',
					'内蔵コンプレッサー',
					'内蔵ゲイン',
					'Gate',
					'EQ',
					'Comp',
					'Gain',
				].includes(base.name)
					? base.name
					: BUILTIN_PLUGIN_DEFS[kind].label,
			path: '',
			classId: null,
			stateBase64: null,
			builtinKind: kind,
			builtinParams: normalizeBuiltinParams(kind, isRecord(slot.builtinParams) ? slot.builtinParams : null),
		};
	}
	// Plain VST3 slot (unknown builtinKind drops to null, slot kept):
	// stale built-in params never reach the engine, and an oversized
	// state is dropped whole (never truncated mid-base64).
	const state = typeof slot.stateBase64 === 'string' ? slot.stateBase64 : null;
	if (state != null && state.length > MAX_PLUGIN_STATE_BASE64_CHARS) {
		console.warn(
			`[studio] plugin state for slot ${slot.id} is ${state.length} chars, over the ${MAX_PLUGIN_STATE_BASE64_CHARS} cap; state dropped, slot kept`,
		);
	}
	return {
		...base,
		path: typeof slot.path === 'string' ? slot.path : '',
		classId: typeof slot.classId === 'string' ? slot.classId : null,
		stateBase64: state != null && state.length <= MAX_PLUGIN_STATE_BASE64_CHARS ? state : null,
		builtinKind: null,
	};
}


/** Normalize an insert slot list (voice or master) on load. */
function migrateSlotList(raw: unknown, capacity: number): Array<Vst3PluginSlot> {
	const rawCount = Array.isArray(raw) ? raw.filter(isRecord).length : 0;
	if (rawCount > capacity) {
		console.warn(
			`[studio] insert slots: ${rawCount} entries exceed the capacity of ${capacity}; keeping the first ${capacity}`,
		);
	}
	return uniqueIds(
		((Array.isArray(raw) ? raw : []) as Array<Record<string, unknown>>)
			.filter(isRecord)
			.map((slot) =>
				migratePluginSlot({
					...(slot as unknown as Vst3PluginSlot),
					name: typeof slot.name === 'string' ? slot.name : '',
					path: typeof slot.path === 'string' ? slot.path : '',
					classId: typeof slot.classId === 'string' ? slot.classId : null,
					enabled: slot.enabled !== false,
					bypassed: slot.bypassed === true,
				}),
			) as unknown as Array<Record<string, unknown>>,
	).slice(0, capacity) as unknown as Array<Vst3PluginSlot>;
}

export function studioProfilePath(dataBase: string): string {
	return path.join(dataBase, PROFILE_FILE);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value != null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Corruption hardening for hand-edited / partially-written profiles:
 * duplicate ids (engine and UI resolve by id, so duplicates make
 * edits land on the wrong strip/slot/route), non-finite or
 * out-of-range numbers, and non-boolean flags are normalized on
 * load instead of propagating into the mixer/engine.
 */
function finiteClamped(value: unknown, fallback: number, min: number, max: number): number {
	return typeof value === 'number' && Number.isFinite(value)
		? Math.min(max, Math.max(min, value))
		: fallback;
}

function boolOr(value: unknown, fallback: boolean): boolean {
	return typeof value === 'boolean' ? value : fallback;
}
function stringOrNull(value: unknown): string | null {
	return typeof value === 'string' && value !== '' ? value : null;
}
/** Closed-record normalization of the fixed-device sync proof
 * (voiceFx.standardMicSync): only the three known fields
 * survive, ids must be non-empty strings, anything else is
 * no proof at all (null) rather than a partial binding. */
function standardMicSyncProofOrNull(
	value: unknown,
): {standardDeviceId: string; studioDeviceId: string; groupId: string | null} | null {
	if (!isRecord(value)) return null;
	const standardDeviceId = stringOrNull(value.standardDeviceId);
	const studioDeviceId = stringOrNull(value.studioDeviceId);
	if (standardDeviceId == null || studioDeviceId == null) return null;
	return {standardDeviceId, studioDeviceId, groupId: stringOrNull(value.groupId)};
}

/** A sync proof is only meaningful for the fixed device it
 * was written with: it binds a standard selection to
 * voiceFx.inputDeviceId at name-resolution time. Any later
 * edit that changes inputDeviceId without rewriting the
 * proof (mixer input pick, whole-profile save from a stale
 * draft, hand edit) must not retain the old binding — a
 * retained proof naming a different studio device is stale
 * evidence a passive verification could fall back on. Drop
 * it to null on migration (load, patch and whole save all
 * pass through here); name resolution rewrites a fresh one. */
function standardMicSyncProofForDevice(
	value: unknown,
	inputDeviceId: string | null,
): {standardDeviceId: string; studioDeviceId: string; groupId: string | null} | null {
	const proof = standardMicSyncProofOrNull(value);
	if (proof == null || inputDeviceId == null || proof.studioDeviceId !== inputDeviceId) return null;
	return proof;
}

function snowflakeOrNull(value: unknown): string | null {
	return typeof value === 'string' && /^\d{17,20}$/.test(value.trim()) ? value.trim() : null;
}
/** Same rule as StudioSecrets.isValidStudioSecretName (kept local:
 * ProfileStore must not import Electron main modules). */
function validSecretName(value: unknown): string {
	return typeof value === 'string' &&
		/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) &&
		value !== 'constructor' && value !== 'prototype'
		? value
		: 'discord-bot-token';
}
/**
 * Editor positions are a maintained feature: every finite saved
 * position is preserved exactly. Only entries that could never be
 * a window position (non-finite / non-numeric / absurd magnitude /
 * prototype keys) are dropped, so a hand-edited profile cannot
 * send the engine a string coordinate or grow without bound.
 */
export function sanitizePluginEditorPositions(
	raw: unknown,
): Record<string, {x: number; y: number}> {
	if (!isRecord(raw)) return {};
	const out: Record<string, {x: number; y: number}> = {};
	for (const [slotId, value] of Object.entries(raw)) {
		if (Object.keys(out).length >= 512) break;
		if (slotId === '' || slotId.length > 256) continue;
		if (slotId === '__proto__' || slotId === 'constructor' || slotId === 'prototype') continue;
		if (!isRecord(value)) continue;
		const {x, y} = value;
		if (typeof x !== 'number' || typeof y !== 'number') continue;
		if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
		if (Math.abs(x) > 100_000 || Math.abs(y) > 100_000) continue;
		out[slotId] = {x, y};
	}
	return out;
}

/** Settings keys deleted on migration after any live value is read. */
const DEAD_SETTINGS_KEYS = [
	'legacyFixedSettings', 'legacyMasterPan', 'legacyMasterOutputPreampPercent',
	'legacyMixerMeterMode', 'legacyMixerVcaGainDb', 'legacyMixerVcaOffsetMigrated',
	'legacyAudioShareDestination', 'mixerWindowConfigs', 'audioShareDestination',
	'audioShareTrackName', 'screenShareAppAudio', 'detectedCores', 'detectedRamGB',
	'detectedGpu', 'detectedHwEncoder', 'machineDetected', 'currentTierReason',
	'deviceSampleRate', 'mixerShowInserts', 'mixerShowSends', 'mixerShowIo',
	'mixerShowState', 'gateEnabled', 'gateThresholdDb', 'gateAttackMs',
	'gateHoldMs', 'gateReleaseMs', 'masterPan', 'masterOutputPreampPercent',
	'mixerMeterMode', 'mixerVcaGainDb', 'mixerVcaOffsetMigrated', 'discordGainDb',
	'voiceFxDryWet', 'voiceFxBypassed', 'sceneWidth', 'sceneHeight', 'sceneFps',
	'screenShareSceneSource', 'dawChannelPairStart',
] as const;

/**
 * Fold a legacy balance pan-depth attenuation into the 0 dB balance
 * law: panGains(pan, depth) == scale * panGains(pan', 0), so the
 * strip/bus matrix is preserved exactly (gainDb clamp aside) with
 * no legacyPanDepthDb field left to store.
 */
function foldLegacyPanDepth(gainDb: number, pan: number, depthDb: number): {gainDb: number; pan: number} {
	if (!(depthDb < 0)) return {gainDb, pan};
	const bal = panGains(pan, depthDb);
	const scale = Math.max(bal.left, bal.right);
	if (!(scale > 0)) return {gainDb, pan};
	const ratio = Math.min(bal.left, bal.right) / scale;
	return {
		gainDb: finiteClamped(gainDb + 20 * Math.log10(scale), gainDb, -60, 12),
		pan: bal.left < bal.right ? 1 - ratio : ratio - 1,
	};
}

const SHARE_INPUT_GROUPS = ['capture', 'render-loopback', 'process-loopback'] as const;
const CAPTURE_INPUT_KINDS = [
	'asio-loopback',
	'wasapi-process-loopback',
	'wasapi-loopback',
	'screen-capture-kit',
	'pipewire-monitor',
	'jack',
	'virtual-device',
	'hardware-loopback',
] as const;

/** Sanitize a designated-output / share-input selection. */
function sanitizeShareInputSelection(raw: unknown): Record<string, unknown> | null {
	if (!isRecord(raw)) return null;
	if (typeof raw.id !== 'string' || raw.id === '') return null;
	const group = SHARE_INPUT_GROUPS.includes(raw.group as (typeof SHARE_INPUT_GROUPS)[number])
		? (raw.group as string)
		: null;
	const inputKind = CAPTURE_INPUT_KINDS.includes(raw.inputKind as (typeof CAPTURE_INPUT_KINDS)[number])
		? (raw.inputKind as string)
		: null;
	const pid =
		typeof raw.targetProcessId === 'number' && Number.isInteger(raw.targetProcessId) && raw.targetProcessId > 0
			? raw.targetProcessId
			: null;
	// A legacy save carrying only group (or only kind) still opens:
	// the missing half is inferred, never dropped to unselected.
	if (group == null && inputKind == null && pid == null) return null;
	const canonical = canonicalCaptureSelection({
		inputKind,
		inputGroup: group,
		targetProcessId: pid,
		name: typeof raw.name === 'string' ? raw.name : null,
		// A generic saved name ('In1') must not hide the capture
		// endpoint identity carried by deviceName: a group-less
		// legacy 'wasapi-loopback' on a Loopback/Stereo Mix/
		// TotalMix endpoint is capture, never render.
		deviceName: typeof raw.deviceName === 'string' ? raw.deviceName : null,
	});
	return {
		id: raw.id,
		group: canonical.inputGroup,
		inputKind: canonical.inputKind,
		name: typeof raw.name === 'string' && raw.name !== '' ? raw.name : raw.id,
		// Endpoint identity survives sanitization: dropping it
		// let a Stereo Mix designation behind a generic name
		// reach the separation proof as an anonymous capture.
		...(typeof raw.deviceName === 'string' && raw.deviceName !== ''
			? {deviceName: raw.deviceName}
			: {}),
		deviceId: typeof raw.deviceId === 'string' && raw.deviceId !== '' ? raw.deviceId : null,
		targetProcessId:
			typeof raw.targetProcessId === 'number' && Number.isInteger(raw.targetProcessId) && raw.targetProcessId > 0
				? raw.targetProcessId
				: null,
		targetProcessName:
			typeof raw.targetProcessName === 'string' && raw.targetProcessName !== '' ? raw.targetProcessName : null,
		...(typeof raw.channelPairStart === 'number' && Number.isFinite(raw.channelPairStart)
			? {channelPairStart: Math.min(62, Math.max(0, Math.floor(raw.channelPairStart)))}
			: {}),
	};
}

function dedupeById<T extends Record<string, unknown>>(items: ReadonlyArray<T>): Array<T> {
	const seen = new Set<string>();
	const out: Array<T> = [];
	for (const item of items) {
		if (typeof item.id !== 'string' || item.id.length === 0) continue;
		if (seen.has(item.id)) continue;
		seen.add(item.id);
		out.push(item);
	}
	return out;
}

/** Rename duplicate slot/route ids instead of dropping user data. */
function uniqueIds<T extends Record<string, unknown>>(items: ReadonlyArray<T>): Array<T> {
	const seen = new Set<string>();
	return items.map((item, index) => {
		let id = typeof item.id === 'string' && item.id.length > 0 ? item.id : `item-${index + 1}`;
		if (seen.has(id)) {
			let suffix = 2;
			while (seen.has(`${id}-${suffix}`)) suffix += 1;
			id = `${id}-${suffix}`;
		}
		seen.add(id);
		return id === item.id ? item : {...item, id};
	});
}


/**
 * DAW-share removal migration (2026-12-15): the dedicated
 * profile.dawShare structure and settings.dawChannelPairStart are
 * read once here and never re-saved. Each selected output becomes
 * (or stays) a generic mixer-input source carrying its own
 * selection fields, strip and routes, so the mixer I/O selector
 * and the audio-share designated output are the only surfaces.
 * Capture paths are unchanged: input device / output loopback /
 * app output (process loopback), including the IF loopback pair
 * that hears an ASIO-output app.
 */
function legacyMixerInputIndex(id: unknown): number | null {
	if (id === 'daw-share') return 0;
	const match = typeof id === 'string' ? /^daw-share-(\d+)$/.exec(id) : null;
	return match == null ? null : Math.max(0, Number(match[1]) - 1);
}

function migrateLegacyDawShareProfile(raw: Record<string, unknown>): Record<string, unknown> {
	const daw = isRecord(raw.dawShare) ? raw.dawShare : null;
	const rawSettings = isRecord(raw.settings) ? raw.settings : {};
	const sourcesIn = (Array.isArray(raw.sources) ? raw.sources : []).filter(isRecord);
	const stripsIn = (Array.isArray(raw.strips) ? raw.strips : []).filter(isRecord);
	const routesIn = (Array.isArray(raw.routes) ? raw.routes : []).filter(isRecord);
	const selections: Array<Record<string, unknown> | null> = Array.isArray(daw?.inputs)
		? daw.inputs.map(sanitizeShareInputSelection)
		: [];
	if (!selections.some((entry) => entry != null) && daw != null) {
		const inputKind = typeof daw.inputKind === 'string' ? daw.inputKind : 'hardware-loopback';
		if (typeof daw.targetProcessId === 'number' && daw.targetProcessId > 0) {
			selections[0] = sanitizeShareInputSelection({
				id: `process:${daw.targetProcessId}:${typeof daw.targetProcessName === 'string' ? daw.targetProcessName : ''}`,
				group: 'process-loopback',
				inputKind,
				name: typeof daw.targetProcessName === 'string' && daw.targetProcessName !== '' ? daw.targetProcessName : `PID ${daw.targetProcessId}`,
				deviceId: null,
				targetProcessId: daw.targetProcessId,
				targetProcessName: daw.targetProcessName ?? null,
			});
		} else if (typeof daw.deviceId === 'string' && daw.deviceId !== '') {
			// No group is invented here: a legacy group-less
			// 'wasapi-loopback' is canonicalized from the saved
			// name/deviceName (capture-endpoint loopback names
			// open as capture, render names as render). Hardcoding
			// 'render-loopback' made a TotalMix/Stereo Mix pair
			// open as render loopback and self-capture.
			const deviceName =
				typeof daw.deviceName === 'string' && daw.deviceName !== ''
					? daw.deviceName
					: typeof daw.name === 'string' && daw.name !== ''
						? daw.name
						: null;
			selections[0] = sanitizeShareInputSelection({
				id: daw.deviceId,
				inputKind,
				name: deviceName ?? daw.deviceId,
				deviceName,
				deviceId: daw.deviceId,
				targetProcessId: null,
				targetProcessName: null,
			});
		}
	}
	const legacyByIndex = new Map<number, Record<string, unknown>>();
	for (const source of sourcesIn) {
		const index = legacyMixerInputIndex(source.id);
		if (source.kind === 'daw-share' || index != null) {
			legacyByIndex.set(index ?? legacyByIndex.size, source);
		}
	}
	const count = Math.max(
		legacyByIndex.size === 0 ? 0 : Math.max(...legacyByIndex.keys()) + 1,
		selections.length,
	);
	const settings = {...rawSettings};
	delete settings.dawChannelPairStart;
	if (count === 0) {
		const {dawShare: _removedDawShare, ...rest} = raw;
		return {...rest, settings};
	}
	const pairStart = finiteClamped(
		rawSettings.dawChannelPairStart,
		Array.isArray(daw?.channelPair) ? finiteClamped(daw.channelPair[0], 0, 0, 62) : 0,
		0,
		62,
	);
	const usedIds = new Set(
		sourcesIn
			.filter((source) => source.kind !== 'daw-share' && legacyMixerInputIndex(source.id) == null)
			.map((source) => source.id)
			.filter((id): id is string => typeof id === 'string'),
	);
	const newIdByIndex = new Map<number, string>();
	for (let index = 0; index < count; index += 1) {
		let n = index + 1;
		while (usedIds.has(`input-${n}`)) n += 1;
		usedIds.add(`input-${n}`);
		newIdByIndex.set(index, `input-${n}`);
	}
	const idMap = new Map<string, string>();
	for (const [index, source] of legacyByIndex) {
		if (typeof source.id === 'string') idMap.set(source.id, newIdByIndex.get(index)!);
	}
	const genericNames = new Set(['DAW Share', 'DAW出力共有', 'DAW共有', '']);
	const migratedByIndex = new Map<number, Record<string, unknown>>();
	for (let index = 0; index < count; index += 1) {
		const old = legacyByIndex.get(index) ?? {};
		const selection = selections[index] ?? null;
		const name = typeof old.name === 'string' ? old.name : '';
		migratedByIndex.set(index, {
			...old,
			id: newIdByIndex.get(index)!,
			kind: 'mixer-input',
			name: genericNames.has(name) ? `In${index + 1}` : name,
			enabled: old.enabled !== false,
			channelPairStart: 'dawChannelPairStart' in rawSettings || daw?.channelPair != null
				? pairStart
				: finiteClamped(old.channelPairStart, 0, 0, 62),
			...(selection != null
				? {
						deviceId: selection.deviceId,
						inputKind: selection.inputKind,
						inputGroup: selection.group,
						targetProcessId: selection.targetProcessId,
						targetProcessName: selection.targetProcessName,
						deviceName: typeof old.deviceName === 'string' && old.deviceName !== '' ? old.deviceName : selection.name,
					}
				: (() => {
					// Canonical kind+group from the saved fields incl.
					// name/deviceName, never a hardcoded render group
					// for legacy 'wasapi-loopback' (see above).
					const canonical = canonicalCaptureSelection({
						inputKind: typeof old.inputKind === 'string' ? old.inputKind : null,
						inputGroup: typeof old.inputGroup === 'string' ? old.inputGroup : null,
						targetProcessId: typeof old.targetProcessId === 'number' ? old.targetProcessId : null,
						name: typeof old.name === 'string' ? old.name : null,
						deviceName: typeof old.deviceName === 'string' ? old.deviceName : null,
					});
					return {inputKind: canonical.inputKind, inputGroup: canonical.inputGroup};
				})()),
		});
	}
	const sources: Array<Record<string, unknown>> = [];
	let inserted = false;
	for (const source of sourcesIn) {
		const index = legacyMixerInputIndex(source.id);
		if (source.kind === 'daw-share' || index != null) {
			if (!inserted) {
				for (let i = 0; i < count; i += 1) sources.push(migratedByIndex.get(i)!);
				inserted = true;
			}
			continue;
		}
		sources.push(source);
	}
	if (!inserted) {
		for (let i = 0; i < count; i += 1) sources.push(migratedByIndex.get(i)!);
	}
	const primaryStrip = stripsIn.find((strip) => idMap.has(strip.sourceId as string));
	const strips = stripsIn.map((strip) => ({
		...strip,
		sourceId: idMap.get(strip.sourceId as string) ?? strip.sourceId,
	}));
	for (let index = 0; index < count; index += 1) {
		const sourceId = newIdByIndex.get(index)!;
		if (!strips.some((strip) => strip.sourceId === sourceId)) {
			strips.push({
				...(primaryStrip ?? {gainDb: 0, muted: false, solo: false, pan: 0, panLeft: -1, panRight: 1, preampPercent: 100}),
				sourceId,
			});
		}
	}
	const routes: Array<Record<string, unknown>> = routesIn.map((route) => ({
		...route,
		id: route.id === 'route-daw-live' ? 'route-input-live' : route.id,
		fromId: idMap.get(route.fromId as string) ?? route.fromId,
		toId: idMap.get(route.toId as string) ?? route.toId,
	}));
	const primaryRoute = routes.find((route) => route.fromId === newIdByIndex.get(0) && route.mainOutput === true)
		?? routes.find((route) => route.fromId === newIdByIndex.get(0));
	for (let index = 0; index < count; index += 1) {
		const sourceId = newIdByIndex.get(index)!;
		// No selection = unassigned and silent: never invent a
		// main route to Master for an input the user never
		// routed. An explicit saved selection keeps its route.
		const migrated = migratedByIndex.get(index);
		const assigned =
			(typeof migrated?.deviceId === 'string' && migrated.deviceId !== '') ||
			(typeof migrated?.targetProcessId === 'number' && migrated.targetProcessId > 0);
		if (assigned && !routes.some((route) => route.fromId === sourceId)) {
			routes.push({
				...(primaryRoute ?? {toId: MASTER_IN_ID, enabled: true, gainDb: 0}),
				id: `route-${sourceId}-master`,
				fromId: sourceId,
				mainOutput: true,
			});
		}
	}
	const {dawShare: _removedDawShare, ...rest} = raw;
	return {...rest, sources, strips, routes, settings};
}

/**
 * Validates and migrates a parsed profile. Unknown/newer versions are
 * rejected rather than guessed at; missing fields fall back to defaults
 * so older profiles keep loading.
 */
export function migrateStudioProfile(raw: unknown): StudioProfile {
	if (!isRecord(raw)) throw new Error('Studio profile is not an object');
	const version = raw.version;
	if (typeof version !== 'number' || !Number.isInteger(version) || version < 1 || version > STUDIO_PROFILE_VERSION) {
		throw new Error(`Unsupported studio profile version: ${String(version)}`);
	}
	const defaults = defaultStudioProfile();
	const rawProfile = migrateLegacyDawShareProfile(raw);
	const knownRaw: Record<string, unknown> = {};
	for (const key of Object.keys(defaults)) {
		if (key in rawProfile) knownRaw[key] = rawProfile[key];
	}
	// Unknown/legacy top-level fields (sampleRate, scenes, ...) are
	// not known keys: read by migration where needed, never re-saved.
	const rawSettingsEarly = isRecord(rawProfile.settings) ? rawProfile.settings : {};
	const merged: StudioProfile = {
		...defaults,
		...(knownRaw as Partial<StudioProfile>),
		version: STUDIO_PROFILE_VERSION,
		revision:
			typeof rawProfile.revision === 'number' && Number.isInteger(rawProfile.revision) && rawProfile.revision > 0
				? rawProfile.revision
				: 0,
		voiceFx: {...defaults.voiceFx, ...(isRecord(rawProfile.voiceFx) ? rawProfile.voiceFx : {})},
		discord: {
			...defaults.discord,
			...(isRecord(rawProfile.discord) ? rawProfile.discord : {}),
			// One toggle: notifications is primary. Legacy autoLoginEnabled
			// is only a fallback when notifications was never stored.
			...(isRecord(rawProfile.discord) && typeof rawProfile.discord.notificationsEnabled !== 'boolean' && typeof rawProfile.discord.autoLoginEnabled === 'boolean'
				? {notificationsEnabled: rawProfile.discord.autoLoginEnabled}
				: {}),
		},
		settings: (() => {
			const rawSettings = isRecord(rawProfile.settings) ? rawProfile.settings : {};
			// Fixed-value settings are constants in code (pan depth
			// included, fixed -3 dB); old profile values (and any
			// legacyFixedSettings backup) are ignored and deleted.
			const liveSettings: Record<string, unknown> = {...rawSettings};
			for (const key of FIXED_STUDIO_SETTING_KEYS) delete liveSettings[key];
			return {
				...defaults.settings,
				...liveSettings,
			};
		})(),
	};
	// Fill fields added after profile v1 so old profiles keep loading.
	const withDefaults: StudioProfile = {
		...merged,
		sources: clampToCap(
			(() => {
				let mixerInputs = 0;
				return dedupeById(((Array.isArray(merged.sources) ? merged.sources : defaults.sources) as unknown as Array<Record<string, unknown>>).filter(isRecord).map((source) => {
					// Legacy trackName is read once and dropped: publish tracks
					// are the fixed Voice/Live Master OUT tracks, so a per-source
					// publish name/enable must not rename or suppress them.
					// Legacy writers stored the device label into trackName;
					// unwind that case into deviceName before dropping it.
					// Closed record: only known fields survive (legacy mono/
					// trackEnabled/latency/silence keys are deleted here).
					const trackName = typeof source.trackName === 'string' ? source.trackName : '';
					const deviceName =
						typeof source.deviceName === 'string' && source.deviceName !== ''
							? source.deviceName
							: source.kind === 'mixer-input' && trackName !== '' && trackName === source.targetProcessName
								? trackName
								: null;
					const SOURCE_KINDS = ['voice-mic', 'mixer-input', 'display', 'window', 'application-audio', 'system-audio', 'camera', 'microphone'];
					const kind = SOURCE_KINDS.includes(source.kind as string) ? (source.kind as string) : 'mixer-input';
					const rawInputKind = CAPTURE_INPUT_KINDS.includes(source.inputKind as (typeof CAPTURE_INPUT_KINDS)[number])
						? (source.inputKind as string)
						: undefined;
					const rawInputGroup = SHARE_INPUT_GROUPS.includes(source.inputGroup as (typeof SHARE_INPUT_GROUPS)[number])
						? (source.inputGroup as string)
						: undefined;
					// Mixer inputs always carry a canonical kind+group
					// pair: a group-only process save opens as process
					// loopback, and a capture endpoint mislabeled
					// 'wasapi-loopback' never opens as render.
					// Unassigned mixer input (no device, no target
					// app, no saved kind/group) stays unassigned:
					// canonicalizing it invented a capture
					// selection for In1 from the start.
					const hasSelection =
						(typeof source.deviceId === 'string' && source.deviceId !== '') ||
						(typeof source.targetProcessId === 'number' && source.targetProcessId > 0) ||
						rawInputKind !== undefined ||
						rawInputGroup !== undefined;
					const canonical =
						kind === 'mixer-input' && hasSelection
							? canonicalCaptureSelection({
									inputKind: rawInputKind ?? null,
									inputGroup: rawInputGroup ?? null,
									targetProcessId:
										typeof source.targetProcessId === 'number' ? source.targetProcessId : null,
									name: typeof source.name === 'string' ? source.name : null,
									deviceName,
								})
							: null;
					const inputKind = canonical?.inputKind ?? rawInputKind;
					const inputGroup = canonical?.inputGroup ?? rawInputGroup;
					return {
						id: source.id,
						kind,
						name: typeof source.name === 'string' && source.name !== '' ? source.name : String(source.id),
						enabled: source.enabled !== false,
						deviceId: stringOrNull(source.deviceId),
						channelPairStart: Math.floor(finiteClamped(source.channelPairStart, 0, 0, 62)),
						...(inputKind !== undefined ? {inputKind} : {}),
						...(inputGroup !== undefined ? {inputGroup} : {}),
						targetProcessId:
							typeof source.targetProcessId === 'number' &&
							Number.isInteger(source.targetProcessId) && source.targetProcessId > 0
								? source.targetProcessId
								: null,
						targetProcessName: stringOrNull(source.targetProcessName),
						deviceName,
					};
				})).filter((source) => {
					// Engine captures at most MAX_MIXER_INPUTS mixer inputs;
					// extra mixer-input sources would show in the UI but
					// never sound, so they are clamped here with a warning.
					if (source.kind !== 'mixer-input') return true;
					mixerInputs += 1;
					if (mixerInputs <= MAX_MIXER_INPUTS) return true;
					console.warn(
						`[studio] mixer inputs exceed the cap of ${MAX_MIXER_INPUTS}; dropping source ${String(source.id)}`,
					);
					return false;
				});
			})(),
			MAX_SOURCES,
			'sources',
		) as unknown as StudioProfile['sources'],
		strips: clampToCap(
			(dedupeById(
				((Array.isArray(merged.strips) ? merged.strips : defaults.strips) as unknown as Array<Record<string, unknown>>)
					.filter(isRecord)
					.map((strip) => ({id: strip.sourceId, ...strip})),
			) as Array<Record<string, unknown>>).map((strip) => {
				const isVoice = strip.sourceId === 'voice-mic';
				// Dual-pan migration: stereo strips gain L100/R100 defaults;
				// the balance trim stays, with any legacy pan-depth
				// attenuation folded into trim + gainDb (sound preserved,
				// no backup field). Voice (mono) keeps a single pan.
				// Only a per-strip legacyPanDepthDb backup folds; the old
				// settings.panDepthDb is ignored (fixed -3 dB now).
				// Closed record: legacy monitor/busAssignment/output-
				// preamp/group/gate keys are read by migrations from the
				// raw profile and never re-saved.
				const legacyDepthDb = isVoice ? 0 : finiteClamped(strip.legacyPanDepthDb, 0, -6, 0);
				const folded = foldLegacyPanDepth(
					finiteClamped(strip.gainDb, 0, -60, 12),
					finiteClamped(strip.pan, 0, -1, 1),
					legacyDepthDb,
				);
				return {
					sourceId: strip.sourceId,
					gainDb: folded.gainDb,
					muted: strip.muted === true,
					solo: strip.solo === true,
					soloSafe: strip.soloSafe === true,
					pan: folded.pan,
					...(isVoice
						? {}
						: {
								panLeft: finiteClamped(strip.panLeft, -1, -1, 1),
								panRight: finiteClamped(strip.panRight, 1, -1, 1),
							}),
					preampPercent: finiteClamped(strip.preampPercent, 100, 0, 398),
					color: stringOrNull(strip.color),
					inactive: strip.inactive === true,
					// Gate 3 insert chain (additional track). The fixed
					// track chain is voiceFx.vst3Slots; a strip-level
					// list there is preserved but never a second chain.
					...(Array.isArray(strip.inserts)
						? {inserts: migrateSlotList(strip.inserts, TRACK_INSERT_CAPACITY)}
						: {}),
				};
			}),
			MAX_STRIPS,
			'strips',
		) as unknown as StudioProfile['strips'],
		buses: clampToCap(
			dedupeById(((Array.isArray(merged.buses) ? merged.buses : defaults.buses) as unknown as Array<Record<string, unknown>>).filter(isRecord)).map((bus) => {
				const folded = foldLegacyPanDepth(
					finiteClamped(bus.gainDb, 0, -60, 12),
					finiteClamped(bus.pan, 0, -1, 1),
					finiteClamped(bus.legacyPanDepthDb, 0, -6, 0),
				);
				// Closed record (legacy output-preamp/gate keys dropped).
				return {
					id: bus.id,
					name: typeof bus.name === 'string' && bus.name !== '' ? bus.name : String(bus.id),
					gainDb: folded.gainDb,
					muted: bus.muted === true,
					solo: bus.solo === true,
					pan: folded.pan,
					panLeft: finiteClamped(bus.panLeft, -1, -1, 1),
					panRight: finiteClamped(bus.panRight, 1, -1, 1),
					soloSafe: bus.soloSafe === true,
					preampPercent: finiteClamped(bus.preampPercent, 100, 0, 398),
					color: stringOrNull(bus.color),
					inactive: bus.inactive === true,
					...(Array.isArray(bus.inserts)
						? {inserts: migrateSlotList(bus.inserts, TRACK_INSERT_CAPACITY)}
						: {}),
				};
			}),
			MAX_BUSES,
			'buses',
		) as unknown as StudioProfile['buses'],
		discord: {
			...merged.discord,
			// Single field: discord.gainDb. Legacy settings.discordGainDb
			// was the effective value when present, so it wins once here
			// and is then dropped from settings (below).
			gainDb: finiteClamped(
				'discordGainDb' in rawSettingsEarly ? rawSettingsEarly.discordGainDb : merged.discord.gainDb,
				0,
				-60,
				12,
			),
		},
		// Closed record: removed Dry/Wet and the legacy processors
		// list are read by the gate migration from the raw profile
		// and never re-saved. Single field: voiceFx.bypassed (what
		// the engine reads); legacy settings.voiceFxBypassed wins
		// once, then is deleted from settings below.
		voiceFx: {
			...('inputDeviceId' in merged.voiceFx
				? {inputDeviceId: stringOrNull(merged.voiceFx.inputDeviceId)}
				: {}),
			...('standardMicSync' in merged.voiceFx
				? {
						standardMicSync: standardMicSyncProofForDevice(
							merged.voiceFx.standardMicSync,
							'inputDeviceId' in merged.voiceFx ? stringOrNull(merged.voiceFx.inputDeviceId) : null,
						),
					}
				: {}),
			bypassed:
				'voiceFxBypassed' in rawSettingsEarly
					? rawSettingsEarly.voiceFxBypassed === true
					: merged.voiceFx.bypassed === true,
			vst3Slots: migrateSlotList(merged.voiceFx.vst3Slots, VOICE_INSERT_CAPACITY),
		},
	};
	// Legacy Master inserts: saved slots are preserved exactly
	// (never displayed or routed; Master has no insert chain).
	// No display capacity exists, so only a sanity bound applies.
	(withDefaults as {masterInserts: ReadonlyArray<Vst3PluginSlot>}).masterInserts = migrateSlotList(
		(merged as {masterInserts?: unknown}).masterInserts,
		256,
	);
	// Slot ids are unique across ALL chains (freeze snapshot and
	// editor positions key by slotId): a later chain reusing an
	// earlier slot id is renamed, never merged or dropped. Order:
	// fixed, strips, buses, legacy Master.
	{
		const seen = new Set<string>();
		const uniquify = (
			slots: ReadonlyArray<Vst3PluginSlot>,
		): Array<Vst3PluginSlot> =>
			slots.map((slot) => {
				if (!seen.has(slot.id)) {
					seen.add(slot.id);
					return slot;
				}
				let suffix = 2;
				while (seen.has(`${slot.id}-${suffix}`)) suffix += 1;
				const renamed = {...slot, id: `${slot.id}-${suffix}`};
				seen.add(renamed.id);
				console.warn(
					`[studio] insert id ${slot.id} duplicates an earlier chain slot id; renamed to ${renamed.id}`,
				);
				return renamed;
			});
		(withDefaults as {voiceFx: StudioProfile['voiceFx']}).voiceFx = {
			...withDefaults.voiceFx,
			vst3Slots: uniquify(withDefaults.voiceFx.vst3Slots),
		};
		(withDefaults as {strips: StudioProfile['strips']}).strips =
			withDefaults.strips.map((strip) =>
				strip.inserts == null
					? strip
					: {...strip, inserts: uniquify(strip.inserts)},
			);
		(withDefaults as {buses: StudioProfile['buses']}).buses =
			withDefaults.buses.map((bus) =>
				bus.inserts == null ? bus : {...bus, inserts: uniquify(bus.inserts)},
			);
		(withDefaults as {masterInserts: ReadonlyArray<Vst3PluginSlot>}).masterInserts =
			uniquify(withDefaults.masterInserts);
	}
	// Master pan / master output preamp were removed: legacy values
	// are deleted with the rest of DEAD_SETTINGS_KEYS below.
	// Gate-as-insert migration: the gate used to be an always-on
	// strip processor (settings.gate* params, per-strip gateEnabled,
	// or a voiceFx.processors gate entry); it is now an optional
	// built-in insert. An unmigrated profile with no gate insert yet
	// gets one appended at the END of the chain carrying the legacy
	// params (rangeDb takes the new -60 dB default), bypassed exactly
	// when the old gate was off. The flag is then set true so the
	// gate is never re-added, and every legacy gate field is deleted
	// below. A profile that already has a gate insert is only marked
	// migrated, never duplicated.
	const rawSettings = isRecord(rawProfile.settings) ? rawProfile.settings : {};
	const gateAlreadyMigrated = rawSettings.gateInsertMigrated === true;
	const slots = withDefaults.voiceFx.vst3Slots;
	const hasGateInsert = slots.some((slot) => slot.builtinKind === 'gate');
	let migratedSlots = slots;
	if (!gateAlreadyMigrated && !hasGateInsert) {
		const rawVoiceStrip = Array.isArray(rawProfile.strips)
			? rawProfile.strips.find((strip) => isRecord(strip) && strip.sourceId === 'voice-mic')
			: undefined;
		const rawProcessors = isRecord(rawProfile.voiceFx) && Array.isArray(rawProfile.voiceFx.processors)
			? rawProfile.voiceFx.processors
			: [];
		const rawGateProcessor = rawProcessors.find(
			(entry) => isRecord(entry) && entry.kind === 'gate',
		) as Record<string, unknown> | undefined;
		const rawGateParams = isRecord(rawGateProcessor?.params) ? rawGateProcessor.params : {};
		const legacyGateOn = isRecord(rawVoiceStrip)
			? rawVoiceStrip.gateEnabled !== false
			: rawGateProcessor != null
				? rawGateProcessor.enabled !== false
				: rawSettings.gateEnabled !== false;
		const takenIds = new Set(slots.map((slot) => slot.id));
		let gateId = 'builtin-gate-migrated';
		for (let suffix = 2; takenIds.has(gateId); suffix += 1) {
			gateId = `builtin-gate-migrated-${suffix}`;
		}
		const gateParam = (key: string): unknown => rawSettings[key] ?? rawGateParams[key];
		migratedSlots = [
			...slots,
			{
				...createBuiltinSlot('gate', gateId),
				enabled: true,
				bypassed: !legacyGateOn,
				builtinParams: normalizeBuiltinParams('gate', {
					thresholdDb: gateParam('gateThresholdDb') ?? rawGateParams.thresholdDb,
					attackMs: gateParam('gateAttackMs') ?? rawGateParams.attackMs,
					holdMs: gateParam('gateHoldMs') ?? rawGateParams.holdMs,
					releaseMs: gateParam('gateReleaseMs') ?? rawGateParams.releaseMs,
					rangeDb: -60,
				}),
			},
		];
	}
	const gateMigrated: StudioProfile = {
		...withDefaults,
		voiceFx: {
			...withDefaults.voiceFx,
			vst3Slots: clampToCap([...migratedSlots], VOICE_INSERT_CAPACITY, 'voice insert slots'),
		},
		settings: {...withDefaults.settings, gateInsertMigrated: true},
	};
	// A token must never ride along in the profile, even if a hand-edited
	// or imported file contains one.
	// Discord config is a closed set: token/bridge/autoLogin legacy
	// fields and any unknown key (a hand-edited profile must not
	// smuggle a secret-shaped field back into storage) are dropped,
	// ids must be snowflakes, and the secret name must be a plain
	// identifier (see StudioSecrets).
	const rawDiscord = gateMigrated.discord as unknown as Record<string, unknown>;
	const discord: Record<string, unknown> = {
		applicationId: snowflakeOrNull(rawDiscord.applicationId),
		tokenSecretName: validSecretName(rawDiscord.tokenSecretName),
		gainDb: gateMigrated.discord.gainDb,
		notificationsEnabled: boolOr(rawDiscord.notificationsEnabled, true),
	};
	// Legacy blacklist entries were written by the old false-positive
	// paths (load/scan failure, unconfirmed engine exit) that banned
	// every enabled plugin at once. Only entries backed by repeated
	// confirmed crashes (strike count >= 2, recorded by the current
	// rule) survive migration; the rest are discarded so authorized
	// plugins load again without manual clearing. Strikes themselves
	// are kept, so a genuinely crashing plugin re-blacklists.
	const crashStrikes: Record<string, number> =
		gateMigrated.vst3CrashStrikes != null && typeof gateMigrated.vst3CrashStrikes === 'object'
			? Object.fromEntries(
					Object.entries(gateMigrated.vst3CrashStrikes as Record<string, unknown>)
						.filter(
							(entry): entry is [string, number] =>
								entry[0] !== '__proto__' &&
								typeof entry[1] === 'number' && Number.isFinite(entry[1]) && entry[1] > 0,
						)
						.map(([key, count]) => [key, Math.min(999, Math.floor(count))]),
				)
			: {};
	// Crash-strike records share the blacklist cap; excess entries
	// are dropped with a warning, never silently.
	if (Object.keys(crashStrikes).length > MAX_BLACKLIST_ENTRIES) {
		console.warn(
			`[studio] vst3 crash strikes ${Object.keys(crashStrikes).length} exceeds cap ${MAX_BLACKLIST_ENTRIES}; truncating`,
		);
		for (const key of Object.keys(crashStrikes).slice(MAX_BLACKLIST_ENTRIES)) {
			delete crashStrikes[key];
		}
	}
	const strikesByLowerKey = new Map(
		Object.entries(crashStrikes).map(([key, count]) => [key.toLowerCase(), count]),
	);
	const vst3Blacklist = clampToCap(
		[...new Set(
			(Array.isArray(gateMigrated.vst3Blacklist)
				? gateMigrated.vst3Blacklist.filter((entry): entry is string => typeof entry === 'string' && entry !== '')
				: []
			).filter((entry) => (strikesByLowerKey.get(entry.toLowerCase()) ?? 0) >= 2),
		)],
		MAX_BLACKLIST_ENTRIES,
		'vst3 blacklist',
	);
	// --- Duplicate-state unwind (single source of truth per field) ---
	// Every dead/legacy-backup settings key is deleted here, after
	// the migrations above read any live value they carried
	// (fixed values, master pan/output preamp, meter tap, window
	// configs, VCA, audio-share destination/track, app-audio mirror,
	// machine detection, tier reason, gate params, scene caps).
	// Machine facts and the tier reason are runtime state now; the
	// app-audio OFF and machine facts reach consumers as runtime
	// load hints (legacyProfileHints), never as stored fields.
	const cleanSettings = {...gateMigrated.settings} as Record<string, unknown>;
	for (const key of DEAD_SETTINGS_KEYS) delete cleanSettings[key];
	// Mixer presets were abolished (2026-12-15): no UI, save, load
	// or list. Saved mixerPresets data is preserved exactly as
	// stored — never truncated or rewritten — and is neither
	// displayed nor wired. The one exception is shape: an entry
	// that is not {name: string, stripsJson: string} cannot be a
	// saved preset at all (hand-edited/corrupt profile), and
	// keeping it would hand every profile consumer a value that
	// violates the declared type. Valid entries keep every key,
	// including unknown ones, and the count is never capped.
	cleanSettings.mixerPresets = Array.isArray(cleanSettings.mixerPresets)
		? cleanSettings.mixerPresets.filter(
				(entry): entry is {name: string; stripsJson: string} =>
					entry != null &&
					typeof entry === 'object' &&
					!Array.isArray(entry) &&
					typeof (entry as {name?: unknown}).name === 'string' &&
					typeof (entry as {stripsJson?: unknown}).stripsJson === 'string',
			)
		: [];
	// Core settings type/range hardening: a hand-edited or partially
	// written profile must not hand the engine/UI a string gain, an
	// unknown tier, or a non-boolean toggle. Valid values are
	// preserved; invalid ones fall back to the documented default.
	{
		const d = defaults.settings;
		cleanSettings.latencyCompensationMs = finiteClamped(cleanSettings.latencyCompensationMs, d.latencyCompensationMs, -1000, 1000);
		delete cleanSettings.panDepthDb; // fixed -3 dB, never stored
		cleanSettings.inputVolumeMigratedToFixedTrackV1 = cleanSettings.inputVolumeMigratedToFixedTrackV1 === true ? true : undefined;
		cleanSettings.masterGainDb = finiteClamped(cleanSettings.masterGainDb, d.masterGainDb, -60, 12);
		cleanSettings.masterMuted = boolOr(cleanSettings.masterMuted, d.masterMuted);
		cleanSettings.masterSoloSafe = boolOr(cleanSettings.masterSoloSafe, d.masterSoloSafe);
		cleanSettings.mixerNarrow = boolOr(cleanSettings.mixerNarrow, d.mixerNarrow);
		if (!['3s', 'infinite', 'none'].includes(cleanSettings.mixerPeakHold as string)) {
			cleanSettings.mixerPeakHold = d.mixerPeakHold;
		}
		cleanSettings.mixerPanelHeightPx = finiteClamped(cleanSettings.mixerPanelHeightPx, d.mixerPanelHeightPx, 0, 1600);
		cleanSettings.mixerBottomCollapsed = boolOr(cleanSettings.mixerBottomCollapsed, d.mixerBottomCollapsed);
		cleanSettings.mixerWideMeters = boolOr(cleanSettings.mixerWideMeters, d.mixerWideMeters);
		cleanSettings.screenShareRegionEnabled = boolOr(cleanSettings.screenShareRegionEnabled, d.screenShareRegionEnabled);
		cleanSettings.screenShareRegionX = finiteClamped(cleanSettings.screenShareRegionX, d.screenShareRegionX, -100_000, 100_000);
		cleanSettings.screenShareRegionY = finiteClamped(cleanSettings.screenShareRegionY, d.screenShareRegionY, -100_000, 100_000);
		cleanSettings.screenShareRegionWidth = finiteClamped(cleanSettings.screenShareRegionWidth, d.screenShareRegionWidth, 1, 100_000);
		cleanSettings.screenShareRegionHeight = finiteClamped(cleanSettings.screenShareRegionHeight, d.screenShareRegionHeight, 1, 100_000);
		cleanSettings.screenShareRegionDisplayId = stringOrNull(cleanSettings.screenShareRegionDisplayId);
		if (typeof cleanSettings.screenShareRegionScaleFactor !== 'number' ||
			!Number.isFinite(cleanSettings.screenShareRegionScaleFactor) ||
			cleanSettings.screenShareRegionScaleFactor <= 0) {
			delete cleanSettings.screenShareRegionScaleFactor;
		}
		const normalized = cleanSettings.screenShareRegionNormalized;
		cleanSettings.screenShareRegionNormalized = isRecord(normalized) &&
			['x', 'y', 'width', 'height'].every((key) => typeof normalized[key] === 'number' && Number.isFinite(normalized[key] as number))
			? {
					x: finiteClamped(normalized.x, 0, 0, 1),
					y: finiteClamped(normalized.y, 0, 0, 1),
					width: finiteClamped(normalized.width, 0, 0, 1),
					height: finiteClamped(normalized.height, 0, 0, 1),
				}
			: null;
		if (!['auto', 'high', 'balanced', 'low', 'minimum'].includes(cleanSettings.qualityTier as string)) {
			cleanSettings.qualityTier = d.qualityTier;
		}
		cleanSettings.qualityTierLocked = boolOr(cleanSettings.qualityTierLocked, d.qualityTierLocked);
		cleanSettings.heavyEffectsOff = boolOr(cleanSettings.heavyEffectsOff, d.heavyEffectsOff);
		cleanSettings.pluginEditorAlwaysOnTop = boolOr(cleanSettings.pluginEditorAlwaysOnTop, false);
		cleanSettings.pluginEditorPositions = sanitizePluginEditorPositions(cleanSettings.pluginEditorPositions);
		const ui = cleanSettings.uiState;
		cleanSettings.uiState = isRecord(ui)
			? {
					mixerOpen: boolOr(ui.mixerOpen, false),
					discordCollapsedCategories: (Array.isArray(ui.discordCollapsedCategories)
						? ui.discordCollapsedCategories.filter((entry): entry is string => typeof entry === 'string')
						: []
					).slice(0, 1024),
					discordDetailsOpen: isRecord(ui.discordDetailsOpen)
						? Object.fromEntries(
								Object.entries(ui.discordDetailsOpen)
									.filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean')
									.slice(0, 1024),
							)
						: {},
				}
			: undefined;
	}
	// Mono voice channel: absent/invalid -> ch1 duplicated to L/R.
	if (!['left', 'right', 'stereo'].includes(cleanSettings.voiceInputChannel as string)) {
		cleanSettings.voiceInputChannel = 'left';
	}
	// Freeze: legacy positional boolean[] -> slotId-keyed record, so
	// reordering inserts while frozen restores the right slots.
	const rawFreeze = rawSettings.mixerFrozenInsertEnabled;
	let frozen: Record<string, boolean> | null = null;
	if (Array.isArray(rawFreeze)) {
		frozen = {};
		migratedSlots.forEach((slot, index) => {
			if (typeof rawFreeze[index] === 'boolean') frozen![slot.id] = rawFreeze[index] as boolean;
		});
	} else if (isRecord(rawFreeze)) {
		frozen = Object.fromEntries(
			Object.entries(rawFreeze)
				.filter((entry): entry is [string, boolean] =>
					entry[0] !== '__proto__' && typeof entry[1] === 'boolean')
				.slice(0, 512),
		);
		// An emptied snapshot (unfreeze patch nulls removed keys)
		// is "not frozen", never a frozen state with no entries:
		// restart must read the same state unfreeze wrote.
		if (Object.keys(frozen).length === 0) frozen = null;
	}
	cleanSettings.mixerFrozenInsertEnabled = frozen;
	// VCA removed (2026-12-15): fold the effective offset into each
	// member's gainDb once, then delete group/offset entirely (no
	// legacy backup). Two old save shapes exist:
	// - mixerVcaOffsetMigrated=true: gainDb is the member base and the
	//   engine added the offset, so folding adds it.
	// - absent/false (double-save): gainDb already includes the offset,
	//   so folding leaves it unchanged.
	// A profile carrying only legacy backup fields was already
	// folded by the earlier migration; do not fold again.
	const liveVcaGainDb: Record<string, number> = isRecord(rawSettings.mixerVcaGainDb)
		? Object.fromEntries(
				Object.entries(rawSettings.mixerVcaGainDb as Record<string, unknown>)
					.filter((entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]))
					.map(([group, gain]) => [group, finiteClamped(gain, 0, -60, 12)]),
			)
		: {};
	const hasLiveVca = 'mixerVcaGainDb' in rawSettings || 'mixerVcaOffsetMigrated' in rawSettings;
	const vcaOffsetWasSeparate = rawSettings.mixerVcaOffsetMigrated === true;
	// Strips are closed records by now; the legacy groupId is read
	// from the raw profile (first strip per sourceId wins).
	const legacyGroupByStrip = new Map<string, string>();
	if (Array.isArray(rawProfile.strips)) {
		for (const strip of rawProfile.strips) {
			if (
				isRecord(strip) &&
				typeof strip.sourceId === 'string' &&
				typeof strip.groupId === 'string' &&
				strip.groupId !== '' &&
				!legacyGroupByStrip.has(strip.sourceId)
			) {
				legacyGroupByStrip.set(strip.sourceId, strip.groupId);
			}
		}
	}
	const migratedStrips = gateMigrated.strips.map((strip) => {
		const groupId = legacyGroupByStrip.get(strip.sourceId) ?? null;
		const offset = hasLiveVca && groupId != null && vcaOffsetWasSeparate ? (liveVcaGainDb[groupId] ?? 0) : 0;
		return {
			...strip,
			gainDb: finiteClamped(strip.gainDb + offset, 0, -60, 12),
		};
	});
	// Routes are the only output assignment. Legacy dead busAssignment /
	// monitor editors never reached the engine, so migration must not
	// invent audible routes from them: it only flags an EXISTING route
	// to the mapped target as the main output (I/O selector), plus the
	// known default routes. At most one mainOutput per fromId.
	const legacyBusByStrip = new Map<string, string>();
	if (Array.isArray(rawProfile.strips)) {
		for (const strip of rawProfile.strips) {
			if (isRecord(strip) && typeof strip.sourceId === 'string' && typeof strip.busAssignment === 'string') {
				legacyBusByStrip.set(strip.sourceId, strip.busAssignment);
			}
		}
	}
	const BUS_ASSIGNMENT_TARGETS: Record<string, Array<string>> = {
		voice: ['fluxer-voice', 'voice-bus'],
		mix: ['live-bus', 'mix-bus', 'fluxer-live'],
		discord: ['discord-bot', 'discord-bus'],
		monitor: ['local-monitor', 'monitor-bus'],
	};
	const DEFAULT_MAIN_ROUTE_IDS = new Set(['route-voice-mic-call', 'route-mic-master', 'route-input-live', 'route-live-fluxer']);
	const normalizedRoutes = uniqueIds(
		((Array.isArray(gateMigrated.routes) ? gateMigrated.routes : defaults.routes) as unknown as Array<Record<string, unknown>>)
			.filter(isRecord)
			.filter(
				(route) =>
					typeof route.fromId === 'string' &&
					route.fromId.length > 0 &&
					typeof route.toId === 'string' &&
					route.toId.length > 0,
			)
			.map((route) => {
				// Closed record: Pre/Post tap fields (preFader) and
				// any other legacy/unknown key are deleted; sends
				// are fixed post-fader.
				// Only the Monitor switch label survives; every other
				// MasterIN route is Master, the one transmitted OUT.
				// Legacy Voice/Live/Discord/unset labels all become
				// Master (an unset route previously sent nowhere
				// while showing an OUT assignment).
				const masterDestination =
					route.toId === MASTER_IN_ID && route.masterDestination === 'local-monitor'
						? 'local-monitor'
						: undefined;
				return {
				id: route.id,
				fromId: route.fromId,
				toId: route.toId,
				enabled: route.enabled !== false,
				muted: route.muted === true,
				followMainPan: route.followMainPan === true,
				gainDb: finiteClamped(route.gainDb, 0, -60, 12),
				pan: finiteClamped(route.pan, 0, -1, 1),
				mainOutput: route.mainOutput === true,
				// MasterIN routes: absent label = Master;
				// 'local-monitor' = Monitor playback switch route
				// (kept as stored, gain/pan preserved for
				// reversibility; it carries no signal).
				...(masterDestination !== undefined ? {masterDestination} : {}),
				};
			}),
	) as unknown as Array<
		Record<string, unknown> & {
		id: string;
		fromId: string;
		toId: string;
		mainOutput: boolean;
		masterDestination?: string;
	}
	>;
	// Priority: explicit flag > known default route > legacy dead
	// busAssignment target. A send must never steal the main slot
	// from the real main route just by appearing earlier.
	const mainRouteIdByFrom = new Map<string, string>();
	for (const route of normalizedRoutes) {
		if (route.mainOutput === true && !mainRouteIdByFrom.has(route.fromId)) {
			mainRouteIdByFrom.set(route.fromId, route.id);
		}
	}
	for (const route of normalizedRoutes) {
		if (DEFAULT_MAIN_ROUTE_IDS.has(route.id) && !mainRouteIdByFrom.has(route.fromId)) {
			mainRouteIdByFrom.set(route.fromId, route.id);
		}
	}
	for (const route of normalizedRoutes) {
		const legacyTargets = BUS_ASSIGNMENT_TARGETS[legacyBusByStrip.get(route.fromId) ?? ''] ?? [];
		if (legacyTargets.includes(route.toId) && !mainRouteIdByFrom.has(route.fromId)) {
			mainRouteIdByFrom.set(route.fromId, route.id);
		}
	}
	const routesWithMain = normalizedRoutes.map((route) => {
		const isMain = mainRouteIdByFrom.get(route.fromId) === route.id;
		// A demoted extra main must not stay an enabled send:
		// the saved profile keeps the route (assignment/gain
		// preserved) but disabled, so several saved mains can
		// never sound as a hidden branch beside the one main.
		return {
			...route,
			mainOutput: isMain,
			...(route.mainOutput === true && !isMain ? {enabled: false} : {}),
		};
	});
	// Single-Master canonicalization (always): every transmitted
	// route gathers at MasterIN with no label, and Master OUT is
	// the one stereo signal to Fluxer + Discord + local Monitor
	// playback + mic test. Legacy direct Voice/Live/Discord
	// routes and labelled MasterIN routes therefore become plain
	// Master routes; Monitor routes stay Monitor switch routes
	// as stored (never a main OUT, never retargeted to Master:
	// a cue-only source must not start transmitting, and the
	// stored gain/pan/enabled state is preserved).
	// Collapsing Voice+Live can leave parallel Master routes from
	// one node, which summed (doubled) in the old master; keep
	// exactly one per node (main OUT first, then enabled, then
	// first) so the node sounds once. Same for parallel Monitor
	// switch routes. Assignments to buses are untouched.
	const canonicalRoutes = routesWithMain.map((route) => {
		if (route.toId === 'local-monitor') {
			return {...route, toId: MASTER_IN_ID, masterDestination: 'local-monitor', mainOutput: false};
		}
		if (['fluxer-voice', 'fluxer-live', 'discord-bot'].includes(route.toId)) {
			return {...route, toId: MASTER_IN_ID, masterDestination: undefined};
		}
		if (route.toId === MASTER_IN_ID && route.masterDestination === 'local-monitor') {
			return {...route, mainOutput: false};
		}
		return route;
	});
	const dedupeMasterRoutes = (
		routes: typeof canonicalRoutes,
		isTarget: (route: (typeof canonicalRoutes)[number]) => boolean,
	) => {
		const keepByFrom = new Map<string, string>();
		const rank = (route: (typeof canonicalRoutes)[number]): number => {
			const record = route as unknown as Record<string, unknown>;
			return (route.mainOutput === true ? 0 : 2) + (record.enabled !== false && record.muted !== true ? 0 : 1);
		};
		for (const route of routes) {
			if (!isTarget(route)) continue;
			const keptId = keepByFrom.get(route.fromId);
			const kept = routes.find((candidate) => candidate.id === keptId);
			if (kept == null || rank(route) < rank(kept)) keepByFrom.set(route.fromId, route.id);
		}
		return routes.filter(
			(route) => !isTarget(route) || keepByFrom.get(route.fromId) === route.id,
		);
	};
	const routesFinal = dedupeMasterRoutes(
		dedupeMasterRoutes(
			canonicalRoutes,
			(route) => route.toId === MASTER_IN_ID && route.masterDestination !== 'local-monitor',
		),
		(route) => route.toId === MASTER_IN_ID && route.masterDestination === 'local-monitor',
	);
	// Audio-share destination/track-name choices were removed:
	// the designated output is shared as screen share (no video)
	// with a fixed track name; old fields are deleted above.
	// Audio share designated output (2026-12-15): audio share is
	// the designated output shared as screen share without video,
	// captured directly outside routing/master/PTT. Profiles from
	// before the designation inherit the first selected mixer
	// input as the designated output, so an enabled audio share
	// keeps sounding the same output; the mixer header selector
	// can then re-designate it independently of mixer inputs.
	{
		const designated = sanitizeShareInputSelection(cleanSettings.audioShareOutput);
		if (designated != null) {
			cleanSettings.audioShareOutput = designated;
		} else if ('audioShareOutput' in rawSettings) {
			// Explicitly cleared/invalid designation stays cleared.
			cleanSettings.audioShareOutput = null;
		} else {
			// Legacy profiles: inherit the first selected mixer
			// input (the migrated dawShare selection) so an enabled
			// audio share keeps sounding the same output.
			const first = gateMigrated.sources.find(
				(source) => source.kind === 'mixer-input' && (source.deviceId != null || source.targetProcessId != null),
			);
			cleanSettings.audioShareOutput = first == null
				? null
				: sanitizeShareInputSelection({
						id: first.targetProcessId != null
							? `process:${first.targetProcessId}:${first.targetProcessName ?? ''}`
							: first.deviceId,
						group: first.inputGroup ?? (first.targetProcessId != null ? 'process-loopback' : first.inputKind === 'wasapi-loopback' ? 'render-loopback' : 'capture'),
						inputKind: first.inputKind ?? 'hardware-loopback',
						name: first.deviceName ?? first.name,
						deviceId: first.deviceId,
						targetProcessId: first.targetProcessId ?? null,
						targetProcessName: first.targetProcessName ?? null,
						channelPairStart: first.channelPairStart,
					});
		}
		cleanSettings.audioShareEnabled = cleanSettings.audioShareEnabled === true;
	}
	cleanSettings.masterInMigrated = true;
	// Settings are a closed record: only the StudioSettings fields
	// survive, whatever a hand-edited/legacy profile carried.
	const SETTINGS_ALLOWLIST = new Set([
		'latencyCompensationMs', 'gateInsertMigrated', 'inputVolumeMigratedToFixedTrackV1',
		'masterGainDb', 'masterMuted',
		'masterSoloSafe', 'voiceInputChannel', 'mixerNarrow', 'mixerPeakHold',
		'mixerPanelHeightPx', 'mixerBottomCollapsed', 'mixerWideMeters',
		'masterInMigrated', 'mixerFrozenInsertEnabled', 'mixerPresets',
		'screenShareRegionEnabled', 'screenShareRegionX', 'screenShareRegionY',
		'screenShareRegionWidth', 'screenShareRegionHeight', 'screenShareRegionDisplayId',
		'screenShareRegionScaleFactor', 'screenShareRegionNormalized',
		'audioShareEnabled', 'audioShareOutput', 'qualityTier', 'qualityTierLocked',
		'heavyEffectsOff', 'pluginEditorAlwaysOnTop', 'pluginEditorPositions', 'uiState',
	]);
	for (const key of Object.keys(cleanSettings)) {
		if (!SETTINGS_ALLOWLIST.has(key) || cleanSettings[key] === undefined) {
			delete cleanSettings[key];
		}
	}
	// Factory-name rename (2026-12-15): the initial mixer is Mic,
	// then generic Bus1..BusN. Buses carry no fixed internal
	// meaning, so factory-named legacy buses (Live/声/Mix/Discord/
	// モニター/録音, incl. the mysterious mono 声 bus) become
	// BusN; user-renamed tracks keep their names and all routing
	// (ids unchanged). Voice Mic -> Mic, 入力 -> InN likewise.
	const FACTORY_BUS_NAMES: Record<string, string> = {
		'live-bus': 'Live',
		'voice-bus': '声',
		'mix-bus': 'Mix',
		'discord-bus': 'Discord',
		'monitor-bus': 'モニター',
		'record-bus': '録音',
	};
	const usedBusNames = new Set(
		gateMigrated.buses
			.filter((bus) => FACTORY_BUS_NAMES[bus.id] !== bus.name)
			.map((bus) => bus.name),
	);
	const renamedBuses = gateMigrated.buses.map((bus) => {
		if (FACTORY_BUS_NAMES[bus.id] !== bus.name) return bus;
		let n = 1;
		while (usedBusNames.has(`Bus${n}`)) n += 1;
		usedBusNames.add(`Bus${n}`);
		return {...bus, name: `Bus${n}`};
	});
	let inputIndex = 0;
	const renamedSources = gateMigrated.sources.map((source) => {
		if (source.kind === 'voice-mic' && source.name === 'Voice Mic') {
			return {...source, name: 'Mic'};
		}
		if (source.kind === 'mixer-input') {
			inputIndex += 1;
			if (source.name === '入力' || source.name === `入力 ${inputIndex}`) {
				return {...source, name: `In${inputIndex}`};
			}
		}
		return source;
	});
	return {
		...gateMigrated,
		sources: renamedSources,
		buses: renamedBuses,
		strips: migratedStrips,
		settings: cleanSettings as unknown as StudioProfile['settings'],
		routes: clampToCap(routesFinal, MAX_ROUTES, 'routes') as unknown as StudioProfile['routes'],
		vst3Blacklist,
		vst3CrashStrikes: crashStrikes,
		discord: discord as unknown as StudioProfile['discord'],
	} as StudioProfile;
}

/**
 * Partial profile update: deep-merge plain objects, replace arrays
 * and scalars wholesale, ignore unknown top-level keys and the
 * revision/version fields (main owns them). This is what lets the
 * settings tab, mixer panel, Discord settings and share picker edit
 * the same profile concurrently: each surface sends only the fields
 * it changed (diffed against its base revision), so a stale surface
 * can no longer revert another surface's save with a whole-profile
 * overwrite. The result still goes through migrateStudioProfile.
 */
let knownProfileKeys: Set<string> | null = null;

export function applyProfilePatch(current: StudioProfile, patch: unknown): StudioProfile {
	if (!isRecord(patch)) throw new Error('Studio profile patch is not an object');
	// The default profile's key set is static; rebuilding the whole
	// default profile just to list its keys taxed every patch save.
	knownProfileKeys ??= new Set(Object.keys(defaultStudioProfile()));
	const known = knownProfileKeys;
	const merge = (base: unknown, change: unknown): unknown => {
		if (isRecord(base) && isRecord(change)) {
			const out: Record<string, unknown> = {...base};
			for (const [key, value] of Object.entries(change)) {
				if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
				out[key] = merge(base[key], value);
			}
			return out;
		}
		return change;
	};
	const merged: Record<string, unknown> = {...(current as unknown as Record<string, unknown>)};
	for (const [key, value] of Object.entries(patch)) {
		if (!known.has(key) || key === 'revision' || key === 'version') continue;
		merged[key] = merge(merged[key], value);
	}
	return migrateStudioProfile(merged);
}

function readProfileFile(file: string): {profile: StudioProfile; hints: ReturnType<typeof legacyProfileHints>} {
	const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
	return {profile: migrateStudioProfile(raw), hints: legacyProfileHints(raw)};
}

/**
 * Plugin paths are stored portable-relative to the data directory.
 * Built-in slots have no file: their path stays '' in both directions
 * (absolutizing '' would invent a bogus path inside the data folder).
 */
function relativizePaths(profile: StudioProfile, dataBase: string): StudioProfile {
	const mapSlots = (slots: ReadonlyArray<Vst3PluginSlot>) =>
		slots.map((slot) =>
			isBuiltinSlot(slot)
				? {...slot, path: ''}
				: {...slot, path: toPortableRelative(slot.path, dataBase)},
		);
	return {
		...profile,
		voiceFx: {...profile.voiceFx, vst3Slots: mapSlots(profile.voiceFx.vst3Slots)},
		strips: profile.strips.map((strip) =>
			strip.inserts == null ? strip : {...strip, inserts: mapSlots(strip.inserts)},
		),
		buses: profile.buses.map((bus) =>
			bus.inserts == null ? bus : {...bus, inserts: mapSlots(bus.inserts)},
		),
		masterInserts: mapSlots(profile.masterInserts ?? []),
	};
}

function absolutizePaths(profile: StudioProfile, dataBase: string): StudioProfile {
	const mapSlots = (slots: ReadonlyArray<Vst3PluginSlot>) =>
		slots.map((slot) =>
			isBuiltinSlot(slot)
				? {...slot, path: ''}
				: {...slot, path: fromPortableRelative(slot.path, dataBase)},
		);
	return {
		...profile,
		voiceFx: {...profile.voiceFx, vst3Slots: mapSlots(profile.voiceFx.vst3Slots)},
		strips: profile.strips.map((strip) =>
			strip.inserts == null ? strip : {...strip, inserts: mapSlots(strip.inserts)},
		),
		buses: profile.buses.map((bus) =>
			bus.inserts == null ? bus : {...bus, inserts: mapSlots(bus.inserts)},
		),
		masterInserts: mapSlots(profile.masterInserts ?? []),
	};
}

/**
 * Load cache keyed by file fingerprint (mtime+size): settings, mixer,
 * Discord and scan surfaces all read the profile, and re-reading +
 * JSON-parsing + migrating it on every IPC call was pure waste (the
 * scan catalog alone loaded it once per plug-in). A stat is the only
 * cost on a hit; any external edit changes mtime/size and reloads.
 * Cached profiles are shared — callers must treat them as immutable
 * (all current callers spread-copy before changing anything).
 */
interface ProfileCacheEntry {
	mtimeMs: number;
	size: number;
	contents: string | null;
	result: ProfileLoadResult;
}
const profileCache = new Map<string, ProfileCacheEntry>();

/**
 * Byte equality of two serialized profiles ignoring the revision
 * value, without copying either string (plug-in stateBase64 can
 * make the file hundreds of KB; the old regex-replace copied both
 * sides on every save). Only the first `"revision": <digits>`
 * occurrence is the main-owned field — it is serialized before any
 * plug-in state, and state is base64, which cannot contain the
 * quoted key. Anything unexpected falls back to strict equality.
 */
export function profileContentsEqualSansRevision(a: string, b: string): boolean {
	if (a === b) return true;
	const marker = '"revision": ';
	const aAt = a.indexOf(marker);
	const bAt = b.indexOf(marker);
	if (aAt < 0 || bAt < 0 || aAt !== bAt) return false;
	let aEnd = aAt + marker.length;
	let bEnd = bAt + marker.length;
	while (aEnd < a.length && a[aEnd] >= '0' && a[aEnd] <= '9') aEnd += 1;
	while (bEnd < b.length && b[bEnd] >= '0' && b[bEnd] <= '9') bEnd += 1;
	if (aEnd === aAt + marker.length || bEnd === bAt + marker.length) return false;
	return a.slice(0, aAt) === b.slice(0, bAt) && a.slice(aEnd) === b.slice(bEnd);
}

/**
 * Revision from serialized profile contents without JSON-parsing
 * the whole file (same first-occurrence reasoning as above).
 * Returns 0 when absent/invalid, matching migrateStudioProfile.
 */
export function profileRevisionFromContents(contents: string): number {
	const match = /"revision": (\d+)/.exec(contents);
	if (match == null) return 0;
	const revision = Number(match[1]);
	return Number.isInteger(revision) && revision > 0 ? revision : 0;
}

function cacheProfileResult(file: string, contents: string | null, result: ProfileLoadResult): void {
	try {
		const stat = fs.statSync(file);
		profileCache.set(file, {
			mtimeMs: stat.mtimeMs,
			size: stat.size,
			contents,
			result,
		});
	} catch {
		profileCache.delete(file);
	}
}

/**
 * Session-boundary audio-share initialization. The enabled
 * flag is a live send intent, not a durable preference:
 * restoring a persisted ON at app start displayed "sharing"
 * while nothing was sharing, and auto-shared on the next
 * call join without a fresh user action. At each app-session
 * boundary the flag initializes OFF; the designated output
 * selection (and every other setting) is preserved exactly,
 * so re-starting the share is one explicit toggle. Pure:
 * returns the same profile when already OFF.
 */
export function initializeAudioShareForSession(profile: StudioProfile): {
	profile: StudioProfile;
	reset: boolean;
} {
	if (profile.settings.audioShareEnabled !== true) return {profile, reset: false};
	return {
		profile: {...profile, settings: {...profile.settings, audioShareEnabled: false}},
		reset: true,
	};
}

export function loadStudioProfile(dataBase: string): ProfileLoadResult {
	const file = studioProfilePath(dataBase);
	try {
		const stat = fs.statSync(file);
		const cached = profileCache.get(file);
		if (cached != null && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
			return cached.result;
		}
		const contents = fs.readFileSync(file, 'utf8');
		const raw: unknown = JSON.parse(contents);
		const result: ProfileLoadResult = {
			profile: absolutizePaths(migrateStudioProfile(raw), dataBase),
			source: 'profile',
			error: null,
			...legacyProfileHints(raw),
		};
		profileCache.set(file, {
			mtimeMs: stat.mtimeMs,
			size: stat.size,
			contents,
			result,
		});
		return result;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		try {
			const backup = readProfileFile(`${file}.bak`);
			return {profile: absolutizePaths(backup.profile, dataBase), source: 'backup', error: message, ...backup.hints};
		} catch {
			return {profile: defaultStudioProfile(), source: 'default', error: message};
		}
	}
}

const FSYNC_UNSUPPORTED = new Set(['EPERM', 'EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);

/**
 * Best-effort fsync. Some filesystems (removable / network / Windows
 * volumes) reject fsync with EPERM/EINVAL/ENOTSUP even though the write
 * itself succeeded; durability is a nice-to-have, so that must never
 * fail the save. Returns whether the fsync actually happened.
 */
export function tryFsyncSync(fd: number, fsync: (fd: number) => void = fs.fsyncSync): boolean {
	try {
		fsync(fd);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | null)?.code;
		if (code != null && FSYNC_UNSUPPORTED.has(code)) return false;
		throw error;
	}
}

let saveCounter = 0;

const ensuredDirs = new Set<string>();

export function saveStudioProfile(
	dataBase: string,
	profile: StudioProfile,
	options: {preMigrated?: boolean} = {},
): StudioProfile {
	if (!ensuredDirs.has(dataBase)) {
		fs.mkdirSync(dataBase, {recursive: true});
		ensuredDirs.add(dataBase);
	}
	const file = studioProfilePath(dataBase);
	// Callers that just ran migrateStudioProfile/applyProfilePatch on
	// this exact profile (the save IPC) pass preMigrated so the save
	// does not migrate a second time; only path relativization (which
	// migration does not undo) still applies. Default stays safe for
	// callers handing over an unvalidated profile.
	const migrated = options.preMigrated
		? relativizePaths(profile, dataBase)
		: migrateStudioProfile(relativizePaths(profile, dataBase));
	// Revision is main-owned and monotonic: every persisted change
	// bumps it past both the caller's base and what is on disk, so
	// surfaces can tell their snapshot is stale.
	const onDiskRevision = (() => {
		const cachedEntry = profileCache.get(file);
		if (cachedEntry?.contents != null) {
			try {
				const stat = fs.statSync(file);
				if (stat.mtimeMs === cachedEntry.mtimeMs && stat.size === cachedEntry.size) {
					return cachedEntry.result.profile.revision ?? 0;
				}
			} catch {
				// Fall through to a direct read.
			}
		}
		try {
			// Revision only; parsing the whole profile (plug-in state
			// included) just for this number taxed every cache miss.
			return profileRevisionFromContents(fs.readFileSync(file, 'utf8'));
		} catch {
			return 0;
		}
	})();
	const safeProfile: StudioProfile = {
		...migrated,
		revision: Math.max(migrated.revision ?? 0, onDiskRevision) + 1,
	};
	const contents = `${JSON.stringify(safeProfile, null, '\t')}\n`;
	// Identical save (debounced mixer/settings surfaces can resend the
	// same profile): the file already holds exactly this, so skip the
	// write + fsync + backup rotation entirely.
	const cached = profileCache.get(file);
	if (cached?.contents != null) {
		// Identical apart from the revision bump: nothing to persist,
		// keep the on-disk revision instead of churning it.
		if (profileContentsEqualSansRevision(cached.contents, contents)) {
			try {
				const stat = fs.statSync(file);
				if (stat.mtimeMs === cached.mtimeMs && stat.size === cached.size) {
					return absolutizePaths(cached.result.profile, dataBase);
				}
			} catch {
				// File vanished externally; fall through and rewrite it.
			}
		}
	}
	let lastError: unknown = null;
	let firstError: unknown = null;
	// Directory fsync only matters for the very first creation:
	// replacing an existing profile, a power loss can at worst
	// revert the directory entry to the previous profile/.bak,
	// both loadable. The temp file itself is still fsynced before
	// every rename, so the new contents are durable either way.
	const existedBefore = fs.existsSync(file);
	// One retry: a transient lock/antivirus scan on Windows can fail the
	// first rename while the file itself is perfectly writable.
	for (let attempt = 0; attempt < 2; attempt += 1) {
		saveCounter += 1;
		const temp = `${file}.tmp-${process.pid}-${saveCounter}`;
		try {
			// Write through an open fd so fsync runs on a writable handle
			// (fsync on a read-only fd is EPERM on Windows — the original
			// mixer save failure).
			const fd = fs.openSync(temp, 'w', 0o600);
			try {
				fs.writeFileSync(fd, contents, {encoding: 'utf8'});
				tryFsyncSync(fd);
			} finally {
				fs.closeSync(fd);
			}
			if (fs.existsSync(file)) {
				// Fast rotation: the current file is byte-identical to
				// what this process last loaded/saved (fingerprint
				// match), so it is known-good — rotate it to .bak by
				// rename instead of re-reading/parsing it and copying
				// + fsyncing the backup on every save. A crash between
				// the two renames leaves .bak as the previous profile,
				// which loadStudioProfile already falls back to.
				const known = profileCache.get(file);
				let rotated = false;
				if (known?.contents != null) {
					try {
						const stat = fs.statSync(file);
						if (stat.mtimeMs === known.mtimeMs && stat.size === known.size) {
							fs.rmSync(`${file}.bak`, {force: true});
							fs.renameSync(file, `${file}.bak`);
							rotated = true;
						}
					} catch {
						rotated = false;
					}
				}
				if (!rotated) try {
					// Never overwrite a good .bak with a corrupt/newer
					// main file: quarantine the unreadable original so
					// it stays recoverable, keep .bak untouched.
					readProfileFile(file);
					// Atomic .bak replace (temp + fsync + rename): an
					// in-place copy truncates the only backup first,
					// so a crash mid-copy could destroy both copies.
					const bakTemp = `${file}.bak.tmp-${process.pid}-${saveCounter}`;
					fs.copyFileSync(file, bakTemp);
					const bakFd = fs.openSync(bakTemp, 'r+');
					try {
						tryFsyncSync(bakFd);
					} finally {
						fs.closeSync(bakFd);
					}
					fs.renameSync(bakTemp, `${file}.bak`);
				} catch {
					try {
						fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
					} catch {
						// Best-effort; the save itself still proceeds.
					}
				}
			}
			try {
				fs.renameSync(temp, file);
				if (!existedBefore) {
					// First creation: best-effort directory fsync so
					// the new directory entry itself survives power
					// loss (unsupported on some volumes; never a
					// save failure).
					try {
						const dirFd = fs.openSync(dataBase, 'r');
						try {
							tryFsyncSync(dirFd);
						} finally {
							fs.closeSync(dirFd);
						}
					} catch {
						// Durability gravy only.
					}
				}
			} catch (renameError) {
				// Rename can fail where direct write works (cross-device
				// quirks, locked destination): fall back to writing the
				// profile file directly, then clean up the temp. If the
				// fallback also fails, keep the rename failure as the
				// cause so the reported reason is the original one.
				try {
					fs.writeFileSync(file, contents, {encoding: 'utf8', mode: 0o600});
				} catch (writeError) {
					throw new Error(
						`profile save failed: rename: ${renameError instanceof Error ? renameError.message : String(renameError)}; direct write: ${writeError instanceof Error ? writeError.message : String(writeError)}`,
						{cause: renameError},
					);
				}
				fs.rmSync(temp, {force: true});
			}
			cacheProfileResult(file, contents, {
				profile: absolutizePaths(safeProfile, dataBase),
				source: 'profile',
				error: null,
			});
			return absolutizePaths(safeProfile, dataBase);
		} catch (error) {
			if (firstError == null) firstError = error;
			lastError = error;
			ensuredDirs.delete(dataBase);
			try {
				fs.mkdirSync(dataBase, {recursive: true});
				ensuredDirs.add(dataBase);
			} catch {
				// The retry surfaces the real error.
			}
			try {
				fs.rmSync(temp, {force: true});
			} catch {
				// Ignore cleanup failure; the retry uses a fresh temp name.
			}
		}
	}
	// Preserve both failure reasons: the retry's error is thrown,
	// the first attempt's rides as its cause when they differ.
	if (lastError instanceof Error) {
		if (firstError != null && firstError !== lastError && lastError.cause == null) {
			lastError.cause = firstError;
		}
		throw lastError;
	}
	throw new Error(String(lastError), firstError != null ? {cause: firstError} : undefined);
}
