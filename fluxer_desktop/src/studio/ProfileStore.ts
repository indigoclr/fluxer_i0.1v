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
	MASTER_INSERT_CAPACITY,
	normalizeBuiltinParams,
	STUDIO_PROFILE_VERSION,
	type StudioProfile,
	type Vst3PluginSlot,
} from '@electron/studio/Types';
import {fromPortableRelative, toPortableRelative} from '@electron/studio/AudioPolicy';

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
}

const PROFILE_FILE = 'studio-profile.json';

/**
 * Normalize one insert slot on load. Built-in slots get their parameter
 * defaults filled and clamped, and always keep path '' with null
 * classId/state. An unknown builtinKind (newer/foreign profile) is
 * dropped to null but the slot itself is kept, so nothing silently
 * disappears from the chain.
 */
function migratePluginSlot(slot: Vst3PluginSlot): Vst3PluginSlot {
	if (slot.empty === true) return {...slot, name: '', path: '', classId: null, stateBase64: null, builtinKind: null, enabled: false, bypassed: true};
	if (isBuiltinPluginKind(slot.builtinKind)) {
		const kind = slot.builtinKind;
		return {
			...slot,
			name: typeof slot.name === 'string' && slot.name.length > 0 ? slot.name : BUILTIN_PLUGIN_DEFS[kind].label,
			path: '',
			classId: null,
			stateBase64: null,
			builtinKind: kind,
			builtinParams: normalizeBuiltinParams(kind, isRecord(slot.builtinParams) ? slot.builtinParams : null),
		};
	}
	if (slot.builtinKind != null) {
		const {builtinParams: _droppedParams, ...rest} = slot;
		return {...rest, builtinKind: null};
	}
	return slot;
}


/** Normalize an insert slot list (voice or master) on load. */
function migrateSlotList(raw: unknown, capacity: number): Array<Vst3PluginSlot> {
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
	).slice(0, capacity + 16) as unknown as Array<Vst3PluginSlot>;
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

const SHARE_INPUT_GROUPS = ['capture', 'render-loopback', 'process-loopback'] as const;
const DAW_INPUT_KINDS = [
	'asio-loopback',
	'wasapi-process-loopback',
	'wasapi-loopback',
	'screen-capture-kit',
	'pipewire-monitor',
	'jack',
	'virtual-device',
	'hardware-loopback',
	'daw-send-plugin',
] as const;

/** Sanitize a designated-output / share-input selection. */
function sanitizeShareInputSelection(raw: unknown): Record<string, unknown> | null {
	if (!isRecord(raw)) return null;
	if (typeof raw.id !== 'string' || raw.id === '') return null;
	if (!SHARE_INPUT_GROUPS.includes(raw.group as (typeof SHARE_INPUT_GROUPS)[number])) return null;
	if (!DAW_INPUT_KINDS.includes(raw.inputKind as (typeof DAW_INPUT_KINDS)[number])) return null;
	return {
		id: raw.id,
		group: raw.group,
		inputKind: raw.inputKind,
		name: typeof raw.name === 'string' && raw.name !== '' ? raw.name : raw.id,
		deviceId: typeof raw.deviceId === 'string' && raw.deviceId !== '' ? raw.deviceId : null,
		targetProcessId:
			typeof raw.targetProcessId === 'number' && Number.isInteger(raw.targetProcessId) && raw.targetProcessId > 0
				? raw.targetProcessId
				: null,
		targetProcessName:
			typeof raw.targetProcessName === 'string' && raw.targetProcessName !== '' ? raw.targetProcessName : null,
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
	const knownRaw: Record<string, unknown> = {};
	for (const key of Object.keys(defaults)) {
		if (key in raw) knownRaw[key] = raw[key];
	}
	// Legacy top-level fields no longer generated by defaults are
	// preserved verbatim when an existing profile carries them
	// (settings/voiceFx legacy fields ride their raw spreads below).
	if ('sampleRate' in raw) knownRaw.sampleRate = raw.sampleRate;
	const rawSettingsEarly = isRecord(raw.settings) ? raw.settings : {};
	const merged: StudioProfile = {
		...defaults,
		...(knownRaw as Partial<StudioProfile>),
		version: STUDIO_PROFILE_VERSION,
		revision:
			typeof raw.revision === 'number' && Number.isInteger(raw.revision) && raw.revision > 0
				? raw.revision
				: 0,
		voiceFx: {...defaults.voiceFx, ...(isRecord(raw.voiceFx) ? raw.voiceFx : {})},
		dawShare: {...defaults.dawShare, ...(isRecord(raw.dawShare) ? raw.dawShare : {})},
		discord: {
			...defaults.discord,
			...(isRecord(raw.discord) ? raw.discord : {}),
			// One toggle: notifications is primary. Legacy autoLoginEnabled
			// is only a fallback when notifications was never stored.
			...(isRecord(raw.discord) && typeof raw.discord.notificationsEnabled !== 'boolean' && typeof raw.discord.autoLoginEnabled === 'boolean'
				? {notificationsEnabled: raw.discord.autoLoginEnabled}
				: {}),
		},
		// Existing profiles without panDepthDb keep the legacy 0 dB
		// balance law (no silent level change); new profiles get -3.
		settings: (() => {
			const rawSettings = isRecord(raw.settings) ? raw.settings : {};
			const fixedKeys = [...FIXED_STUDIO_SETTING_KEYS, 'sceneWidth', 'sceneHeight', 'sceneFps', 'screenShareSceneSource'] as const;
			const legacyFixedSettings: Record<string, unknown> = {
				...(isRecord(rawSettings.legacyFixedSettings) ? rawSettings.legacyFixedSettings : {}),
			};
			const liveSettings: Record<string, unknown> = {...rawSettings};
			for (const key of fixedKeys) {
				if (key in liveSettings && !(key in legacyFixedSettings)) {
					legacyFixedSettings[key] = liveSettings[key];
				}
				delete liveSettings[key];
			}
			return {
				...defaults.settings,
				...liveSettings,
				...(Object.keys(legacyFixedSettings).length > 0 ? {legacyFixedSettings} : {}),
				...(!('panDepthDb' in rawSettings) ? {panDepthDb: 0} : {}),
			};
		})(),
	};
	// Fill fields added after profile v1 so old profiles keep loading.
	const withDefaults: StudioProfile = {
		...merged,
		sources: dedupeById(((Array.isArray(merged.sources) ? merged.sources : defaults.sources) as unknown as Array<Record<string, unknown>>).filter(isRecord).map((source) => {
			// trackName split: display name (`name`), publish name
			// (`trackName`, '' = display name) and device label
			// (`deviceName`) are three different things. Legacy writers
			// stored the device/rename label into trackName; unwind the
			// two recognizable cases without changing what receivers see.
			const trackName = typeof source.trackName === 'string' ? source.trackName : '';
			const deviceName =
				typeof source.deviceName === 'string' && source.deviceName !== ''
					? source.deviceName
					: source.kind === 'daw-share' && trackName !== '' && trackName === source.targetProcessName
						? trackName
						: null;
			const {silenceThresholdDb: legacySilenceThresholdDb, ...liveSource} = source as typeof source & {silenceThresholdDb?: unknown};
			return {
				channelPairStart: 0,
				mono: false,
				latencyCompensationMs: 0,
				trackEnabled: true,
				...liveSource,
				...(typeof legacySilenceThresholdDb === 'number' && Number.isFinite(legacySilenceThresholdDb) ? {legacySilenceThresholdDb} : {}),
				deviceName,
				trackName: deviceName != null && trackName === deviceName && source.deviceName == null
					? ''
					: trackName !== '' && trackName === source.name
						? ''
						: trackName,
			};
		})) as unknown as StudioProfile['sources'],
		strips: (dedupeById(
			((Array.isArray(merged.strips) ? merged.strips : defaults.strips) as unknown as Array<Record<string, unknown>>)
				.filter(isRecord)
				.map((strip) => ({id: strip.sourceId, ...strip})),
		) as Array<Record<string, unknown>>).map(
			({id: _dedupeId, monitor: _legacyMonitor, monitorGainDb: _legacyMonitorGain, busAssignment: _legacyBus, outputPreampPercent: _legacyOutputPreamp, ...strip}) => ({
			// Legacy strip gateEnabled is preserved if present (it is the
			// gate-insert migration source below) but never filled in:
			// after migration it is ignored.
			...strip,
			gainDb: finiteClamped(strip.gainDb, 0, -60, 12),
			pan: finiteClamped(strip.pan, 0, -1, 1),
			// Dual-pan migration: stereo strips gain L100/R100 defaults;
			// legacy pan stays as balance trim, so sound is preserved
			// exactly and resetting the knobs (Alt-click) returns to it.
			// Voice (mono) keeps a single pan and no dual fields.
			...(strip.sourceId === 'voice-mic'
				? {panLeft: undefined, panRight: undefined}
				: {
						panLeft: finiteClamped(strip.panLeft, -1, -1, 1),
						panRight: finiteClamped(strip.panRight, 1, -1, 1),
						// First migration under a pan depth: keep that depth
						// for the legacy balance so centre level is preserved.
						legacyPanDepthDb: finiteClamped(
							strip.legacyPanDepthDb,
							strip.panLeft == null && (merged.settings.panDepthDb ?? 0) < 0 ? (merged.settings.panDepthDb as number) : 0,
							-6,
							0,
						),
					}),
			muted: strip.muted === true,
			solo: strip.solo === true,
			inactive: strip.inactive === true,
			preampPercent: finiteClamped(strip.preampPercent, 100, 0, 398),
			// Output preamp removed: preserve the old value verbatim
			// (clamped to its former range) as a legacy backup only;
			// it is never applied. Existing legacy wins.
			...(strip.legacyOutputPreampPercent != null || _legacyOutputPreamp != null
				? {legacyOutputPreampPercent: finiteClamped(strip.legacyOutputPreampPercent ?? _legacyOutputPreamp, 100, 0, 200)}
				: {}),
			}),
		) as unknown as StudioProfile['strips'],
		buses: dedupeById(((Array.isArray(merged.buses) ? merged.buses : defaults.buses) as unknown as Array<Record<string, unknown>>).filter(isRecord)).map(({outputPreampPercent: _legacyBusOutputPreamp, ...bus}) => ({
			...bus,
			gainDb: finiteClamped(bus.gainDb, 0, -60, 12),
			pan: finiteClamped(bus.pan, 0, -1, 1),
			panLeft: finiteClamped(bus.panLeft, -1, -1, 1),
			panRight: finiteClamped(bus.panRight, 1, -1, 1),
			legacyPanDepthDb: finiteClamped(
				bus.legacyPanDepthDb,
				bus.panLeft == null && (merged.settings.panDepthDb ?? 0) < 0 ? (merged.settings.panDepthDb as number) : 0,
				-6,
				0,
			),
			muted: bus.muted === true,
			solo: bus.solo === true,
			soloSafe: bus.soloSafe === true,
			inactive: bus.inactive === true,
			preampPercent: finiteClamped(bus.preampPercent, 100, 0, 398),
			...(bus.legacyOutputPreampPercent != null || _legacyBusOutputPreamp != null
				? {legacyOutputPreampPercent: finiteClamped(bus.legacyOutputPreampPercent ?? _legacyBusOutputPreamp, 100, 0, 200)}
				: {}),
		})) as unknown as StudioProfile['buses'],
		dawShare: {
			...merged.dawShare,
			channelPair: [
				finiteClamped(merged.settings.dawChannelPairStart, 0, 0, 62),
				finiteClamped(merged.settings.dawChannelPairStart, 0, 0, 62) + 1,
			] as [number, number],
		},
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
		voiceFx: {
			...merged.voiceFx,
			// Single field: voiceFx.bypassed (what the engine reads).
			// The legacy settings.voiceFxBypassed copy was the
			// effective value when present; it wins once and is
			// dropped from settings (below). Voice-chain Dry/Wet was
			// removed (2026-12-15): the old effective value
			// (settings.voiceFxDryWet, else voiceFx.dryWet) is kept
			// only as voiceFx.legacyDryWet backup and never applied;
			// the live dryWet field is deleted below.
			bypassed:
				'voiceFxBypassed' in rawSettingsEarly
					? rawSettingsEarly.voiceFxBypassed === true
					: merged.voiceFx.bypassed === true,
			...(() => {
				const legacyDryWet =
					merged.voiceFx.legacyDryWet ??
					('voiceFxDryWet' in rawSettingsEarly
						? rawSettingsEarly.voiceFxDryWet
						: (merged.voiceFx as {dryWet?: unknown}).dryWet);
				return typeof legacyDryWet === 'number' && Number.isFinite(legacyDryWet)
					? {legacyDryWet: Math.min(1, Math.max(0, legacyDryWet))}
					: {};
			})(),
			vst3Slots: migrateSlotList(merged.voiceFx.vst3Slots, 1024),
		},
	};
	delete (withDefaults.voiceFx as {dryWet?: unknown}).dryWet;
	// Master inserts: absent in older profiles -> empty chain.
	// Occupied capacity is exactly 5; empty wells keep positions,
	// so keep at most 5 wells total in the stored list.
	(withDefaults as {masterInserts: ReadonlyArray<Vst3PluginSlot>}).masterInserts = migrateSlotList(
		(merged as {masterInserts?: unknown}).masterInserts,
		MASTER_INSERT_CAPACITY,
	).slice(0, MASTER_INSERT_CAPACITY);
	// Master pan removal migration: preserve a legacy
	// settings.masterPan as settings.legacyMasterPan (backup only,
	// never applied; sound neutralized) and drop the live field.
	{
		const settings = withDefaults.settings as unknown as Record<string, unknown>;
		if (typeof settings.masterPan === 'number' && Number.isFinite(settings.masterPan)) {
			if (typeof settings.legacyMasterPan !== 'number') {
				settings.legacyMasterPan = Math.min(1, Math.max(-1, settings.masterPan));
			}
		}
		delete settings.masterPan;
		// Output preamp removal migration: preserve the legacy
		// settings.masterOutputPreampPercent as a backup only
		// (never applied) and drop the live field.
		if (typeof settings.masterOutputPreampPercent === 'number' && Number.isFinite(settings.masterOutputPreampPercent)) {
			if (typeof settings.legacyMasterOutputPreampPercent !== 'number') {
				settings.legacyMasterOutputPreampPercent = Math.min(200, Math.max(0, settings.masterOutputPreampPercent));
			}
		}
		delete settings.masterOutputPreampPercent;
	}
	// Gate-as-insert migration (2026-12-14 final): the gate used to be
	// an always-on strip processor (settings.gate* params, per-strip
	// gateEnabled); it is now an optional built-in insert. An existing
	// profile (gateInsertMigrated absent/false — read from the raw
	// settings, since the defaults merge would mask its absence) with
	// no gate insert yet gets one appended at the END of the chain,
	// carrying the legacy settings.gate* params (rangeDb takes the new
	// -60 dB default), so the sound is preserved. The slot is enabled
	// and bypassed exactly when the old voice-strip gate was off
	// (absent gateEnabled on the voice strip means the old default:
	// on; no voice strip falls back to settings.gateEnabled). The flag
	// is then set true, so the gate is never re-added — deleting the
	// insert later stays deleted, and strip/settings gateEnabled is
	// legacy data that is ignored from here on. A profile that already
	// has a gate insert is only marked migrated, never duplicated.
	const rawSettings = isRecord(raw.settings) ? raw.settings : {};
	const gateAlreadyMigrated = rawSettings.gateInsertMigrated === true;
	const slots = withDefaults.voiceFx.vst3Slots;
	const hasGateInsert = slots.some((slot) => slot.builtinKind === 'gate');
	let migratedSlots = slots;
	if (!gateAlreadyMigrated && !hasGateInsert) {
		const voiceStrip = withDefaults.strips.find((strip) => strip.sourceId === 'voice-mic');
		const legacyGateOn =
			voiceStrip != null ? voiceStrip.gateEnabled !== false : withDefaults.settings.gateEnabled !== false;
		const takenIds = new Set(slots.map((slot) => slot.id));
		let gateId = 'builtin-gate-migrated';
		for (let suffix = 2; takenIds.has(gateId); suffix += 1) {
			gateId = `builtin-gate-migrated-${suffix}`;
		}
		const settings = withDefaults.settings;
		migratedSlots = [
			...slots,
			{
				...createBuiltinSlot('gate', gateId),
				enabled: true,
				bypassed: !legacyGateOn,
				builtinParams: normalizeBuiltinParams('gate', {
					thresholdDb: settings.gateThresholdDb,
					attackMs: settings.gateAttackMs,
					holdMs: settings.gateHoldMs,
					releaseMs: settings.gateReleaseMs,
					rangeDb: -60,
				}),
			},
		];
	}
	const gateMigrated: StudioProfile = {
		...withDefaults,
		voiceFx: {...withDefaults.voiceFx, vst3Slots: migratedSlots},
		settings: {...withDefaults.settings, gateInsertMigrated: true},
	};
	// A token must never ride along in the profile, even if a hand-edited
	// or imported file contains one.
	const discord = {...gateMigrated.discord} as Record<string, unknown>;
	delete discord.token;
	delete discord.botToken;
	// Discord-Fluxer bridge was removed (2026-12-14): a legacy
	// profile's mappings are ignored and dropped on load/save.
	delete discord.bridgeMappings;
	// Notification delivery + startup auto-login are one toggle;
	// notificationsEnabled is primary, legacy autoLoginEnabled dropped.
	delete discord.autoLoginEnabled;
	if (typeof discord.notificationsEnabled !== 'boolean') {
		discord.notificationsEnabled = true;
	}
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
					Object.entries(gateMigrated.vst3CrashStrikes as Record<string, unknown>).filter(
						(entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]),
					),
				)
			: {};
	const strikesByLowerKey = new Map(
		Object.entries(crashStrikes).map(([key, count]) => [key.toLowerCase(), count]),
	);
	const vst3Blacklist = (Array.isArray(gateMigrated.vst3Blacklist)
		? gateMigrated.vst3Blacklist.filter((entry): entry is string => typeof entry === 'string')
		: []
	).filter((entry) => (strikesByLowerKey.get(entry.toLowerCase()) ?? 0) >= 2);
	// --- Duplicate-state unwind (single source of truth per field) ---
	// Settings: drop legacy copies whose canonical field lives
	// elsewhere (discord.gainDb, voiceFx.bypassed; removed Dry/Wet
	// survives only as voiceFx.legacyDryWet backup).
	const cleanSettings = {...gateMigrated.settings} as Record<string, unknown>;
	delete cleanSettings.discordGainDb;
	delete cleanSettings.voiceFxDryWet;
	delete cleanSettings.voiceFxBypassed;
	// Scene feature removed (2026-12-15): legacy scenes/activeSceneId/
	// screenShareSceneSource and scene* caps are ignored on load and
	// never re-saved (top-level scene keys are not known profile keys;
	// settings scene* values ride legacyFixedSettings backup only).
	// Pre/Post switching removed (2026-12-15): meters are fixed
	// post-fader; the old tap is backup-only, in settings and in
	// saved window configs alike.
	if (cleanSettings.mixerMeterMode === 'pre' || cleanSettings.mixerMeterMode === 'post') {
		cleanSettings.legacyMixerMeterMode = cleanSettings.mixerMeterMode;
	}
	delete cleanSettings.mixerMeterMode;
	if (Array.isArray(cleanSettings.mixerWindowConfigs)) {
		cleanSettings.mixerWindowConfigs = cleanSettings.mixerWindowConfigs.map((config) => {
			if (!isRecord(config)) return config;
			const {meterMode, ...rest} = config;
			return meterMode === 'pre' || meterMode === 'post'
				? {...rest, legacyMeterMode: meterMode}
				: rest;
		});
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
			Object.entries(rawFreeze).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean'),
		);
	}
	cleanSettings.mixerFrozenInsertEnabled = frozen;
	// VCA removed (2026-12-15): fold the effective offset into each
	// member's gainDb once, then keep group/offset only as legacy
	// backup (never applied again). Two old save shapes exist:
	// - mixerVcaOffsetMigrated=true: gainDb is the member base and the
	//   engine added the offset, so folding adds it.
	// - absent/false (double-save): gainDb already includes the offset,
	//   so folding leaves it unchanged.
	// A profile already carrying only the legacy backup was folded by
	// this migration; do not fold again.
	const liveVcaGainDb: Record<string, number> = isRecord(cleanSettings.mixerVcaGainDb)
		? Object.fromEntries(
				Object.entries(cleanSettings.mixerVcaGainDb as Record<string, unknown>)
					.filter((entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]))
					.map(([group, gain]) => [group, finiteClamped(gain, 0, -60, 12)]),
			)
		: {};
	const legacyVcaGainDb: Record<string, number> = isRecord(cleanSettings.legacyMixerVcaGainDb)
		? Object.fromEntries(
				Object.entries(cleanSettings.legacyMixerVcaGainDb as Record<string, unknown>)
					.filter((entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]))
					.map(([group, gain]) => [group, finiteClamped(gain, 0, -60, 12)]),
			)
		: {};
	const hasLiveVca = 'mixerVcaGainDb' in cleanSettings || 'mixerVcaOffsetMigrated' in cleanSettings;
	const vcaOffsetWasSeparate = rawSettings.mixerVcaOffsetMigrated === true;
	const migratedStrips = gateMigrated.strips.map((strip) => {
		const rawStrip = strip as typeof strip & {groupId?: string | null};
		const groupId = typeof rawStrip.groupId === 'string' && rawStrip.groupId !== '' ? rawStrip.groupId : null;
		const {groupId: _removedGroupId, ...rest} = rawStrip;
		const legacyGroupId = groupId ?? rest.legacyGroupId ?? null;
		const offset = hasLiveVca && groupId != null && vcaOffsetWasSeparate ? (liveVcaGainDb[groupId] ?? 0) : 0;
		return {
			...rest,
			gainDb: finiteClamped(rest.gainDb + offset, 0, -60, 12),
			...(legacyGroupId != null ? {legacyGroupId} : {}),
		};
	});
	delete cleanSettings.mixerVcaGainDb;
	delete cleanSettings.mixerVcaOffsetMigrated;
	const backupVcaGainDb = {...legacyVcaGainDb, ...liveVcaGainDb};
	if (Object.keys(backupVcaGainDb).length > 0) cleanSettings.legacyMixerVcaGainDb = backupVcaGainDb;
	else delete cleanSettings.legacyMixerVcaGainDb;
	if (hasLiveVca) cleanSettings.legacyMixerVcaOffsetMigrated = vcaOffsetWasSeparate;
	// Routes are the only output assignment. Legacy dead busAssignment /
	// monitor editors never reached the engine, so migration must not
	// invent audible routes from them: it only flags an EXISTING route
	// to the mapped target as the main output (I/O selector), plus the
	// known default routes. At most one mainOutput per fromId.
	const legacyBusByStrip = new Map<string, string>();
	if (Array.isArray(raw.strips)) {
		for (const strip of raw.strips) {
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
	const DEFAULT_MAIN_ROUTE_IDS = new Set(['route-voice-mic-call', 'route-daw-live', 'route-live-fluxer']);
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
			.map((route) => ({
				...route,
				enabled: route.enabled !== false,
				muted: route.muted === true,
				// Pre/Post switching removed (2026-12-15): sends are
				// fixed post-fader; the old tap is backup-only.
				preFader: undefined,
				...(route.preFader === true || route.legacyPreFader === true
					? {legacyPreFader: true}
					: {legacyPreFader: undefined}),
				followMainPan: route.followMainPan === true,
				gainDb: finiteClamped(route.gainDb, 0, -60, 12),
				pan: finiteClamped(route.pan, 0, -1, 1),
				mainOutput: route.mainOutput === true,
				// MasterIN routes keep a valid master subset;
				// legacy discord-bot joins Live (Discord always
				// receives the whole Master OUT). Missing/invalid
				// stays unset (Out·未設定, sends nowhere) — never
				// a source-kind default.
				...(route.toId === MASTER_IN_ID
					? {
							masterDestination: (
								['fluxer-voice', 'fluxer-live', 'local-monitor'].includes(
									route.masterDestination as string,
								)
									? route.masterDestination
									: route.masterDestination === 'discord-bot'
										? 'fluxer-live'
										: undefined
							) as string | undefined,
						}
					: {masterDestination: undefined}),
			})),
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
	const routesWithMain = normalizedRoutes.map((route) => ({
		...route,
		mainOutput: mainRouteIdByFrom.get(route.fromId) === route.id,
	}));
	// MasterIN canonicalization (always): every non-share track
	// gathers at MasterIN and Master OUT exits to Fluxer+Discord
	// at once. Legacy direct destination routes therefore become
	// Out routes (Discord joins the Live subset, since Discord
	// receives the whole Master OUT); no direct bypass remains.
	// A Discord route converted next to an existing Live route
	// from the same node would double that node into both voice
	// outputs, so the converted duplicate is dropped (the Live
	// route already reaches Discord via Master OUT).
	const convertedDiscordIds = new Set<string>();
	const canonicalRoutes = routesWithMain.map((route) => {
		if (route.toId === 'discord-bot') {
			convertedDiscordIds.add(route.id);
			return {...route, toId: MASTER_IN_ID, masterDestination: 'fluxer-live'};
		}
		if (['fluxer-voice', 'fluxer-live', 'local-monitor'].includes(route.toId)) {
			return {...route, toId: MASTER_IN_ID, masterDestination: route.toId};
		}
		return route;
	});
	const routesFinal = canonicalRoutes.filter((route) => {
		if (!convertedDiscordIds.has(route.id)) return true;
		return !canonicalRoutes.some(
			(other) =>
				other.id !== route.id &&
				other.fromId === route.fromId &&
				other.toId === MASTER_IN_ID &&
				other.masterDestination === 'fluxer-live',
		);
	});
	// Audio-share destination choice removed: mixer audio exits
	// via Master OUT to both. Preserve the old choice unapplied.
	if (
		cleanSettings.audioShareDestination !== 'both' &&
		cleanSettings.legacyAudioShareDestination == null
	) {
		cleanSettings.legacyAudioShareDestination = cleanSettings.audioShareDestination;
	}
	cleanSettings.audioShareDestination = 'both';
	// Audio share designated output (2026-12-15): audio share is
	// the designated output shared as screen share without video,
	// captured directly outside routing/master/PTT. Profiles from
	// before the designation inherit the first selected DAW/app
	// output as the designated output, so an enabled audio share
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
			const daw = gateMigrated.dawShare;
			const firstInput = Array.isArray(daw.inputs)
				? daw.inputs.map(sanitizeShareInputSelection).find((entry) => entry != null)
				: null;
			cleanSettings.audioShareOutput =
				firstInput ??
				(daw.targetProcessId != null
					? {
							id: `process:${daw.targetProcessId}:${daw.targetProcessName ?? ''}`,
							group: 'process-loopback',
							inputKind: daw.inputKind,
							name: daw.targetProcessName ?? `PID ${daw.targetProcessId}`,
							deviceId: null,
							targetProcessId: daw.targetProcessId,
							targetProcessName: daw.targetProcessName ?? null,
						}
					: daw.deviceId != null && daw.deviceId !== ''
						? {
								id: daw.deviceId,
								group: daw.inputKind === 'wasapi-loopback' ? 'render-loopback' : 'capture',
								inputKind: daw.inputKind,
								name: daw.deviceId,
								deviceId: daw.deviceId,
								targetProcessId: null,
								targetProcessName: null,
							}
						: null);
		}
		cleanSettings.audioShareEnabled = cleanSettings.audioShareEnabled === true;
	}
	cleanSettings.masterInMigrated = true;
	return {
		...gateMigrated,
		strips: migratedStrips,
		settings: cleanSettings as unknown as StudioProfile['settings'],
		routes: routesFinal as unknown as StudioProfile['routes'],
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

function readProfileFile(file: string): StudioProfile {
	return migrateStudioProfile(JSON.parse(fs.readFileSync(file, 'utf8')));
}

/**
 * Plugin paths are stored portable-relative to the data directory.
 * Built-in slots have no file: their path stays '' in both directions
 * (absolutizing '' would invent a bogus path inside the data folder).
 */
function relativizePaths(profile: StudioProfile, dataBase: string): StudioProfile {
	return {
		...profile,
		voiceFx: {
			...profile.voiceFx,
			vst3Slots: profile.voiceFx.vst3Slots.map((slot) =>
				isBuiltinSlot(slot) ? {...slot, path: ''} : {...slot, path: toPortableRelative(slot.path, dataBase)},
			),
		},
		masterInserts: (profile.masterInserts ?? []).map((slot) =>
			isBuiltinSlot(slot) ? {...slot, path: ''} : {...slot, path: toPortableRelative(slot.path, dataBase)},
		),
	};
}

function absolutizePaths(profile: StudioProfile, dataBase: string): StudioProfile {
	return {
		...profile,
		voiceFx: {
			...profile.voiceFx,
			vst3Slots: profile.voiceFx.vst3Slots.map((slot) =>
				isBuiltinSlot(slot) ? {...slot, path: ''} : {...slot, path: fromPortableRelative(slot.path, dataBase)},
			),
		},
		masterInserts: (profile.masterInserts ?? []).map((slot) =>
			isBuiltinSlot(slot) ? {...slot, path: ''} : {...slot, path: fromPortableRelative(slot.path, dataBase)},
		),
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

export function loadStudioProfile(dataBase: string): ProfileLoadResult {
	const file = studioProfilePath(dataBase);
	try {
		const stat = fs.statSync(file);
		const cached = profileCache.get(file);
		if (cached != null && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
			return cached.result;
		}
		const contents = fs.readFileSync(file, 'utf8');
		const result: ProfileLoadResult = {
			profile: absolutizePaths(migrateStudioProfile(JSON.parse(contents)), dataBase),
			source: 'profile',
			error: null,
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
			return {profile: absolutizePaths(readProfileFile(`${file}.bak`), dataBase), source: 'backup', error: message};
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
