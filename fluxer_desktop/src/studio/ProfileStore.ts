// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import {
	BUILTIN_PLUGIN_DEFS,
	createBuiltinSlot,
	defaultStudioProfile,
	isBuiltinPluginKind,
	isBuiltinSlot,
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

function dedupeById<T extends {readonly id: string}>(items: ReadonlyArray<T>): Array<T> {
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
function uniqueIds<T extends {readonly id: string}>(items: ReadonlyArray<T>): Array<T> {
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
	const merged: StudioProfile = {
		...defaults,
		...(knownRaw as Partial<StudioProfile>),
		version: STUDIO_PROFILE_VERSION,
		voiceFx: {...defaults.voiceFx, ...(isRecord(raw.voiceFx) ? raw.voiceFx : {})},
		dawShare: {...defaults.dawShare, ...(isRecord(raw.dawShare) ? raw.dawShare : {})},
		discord: {...defaults.discord, ...(isRecord(raw.discord) ? raw.discord : {})},
		// Existing profiles without panDepthDb keep the legacy 0 dB
		// balance law (no silent level change); new profiles get -3.
		settings: {...defaults.settings, ...(isRecord(raw.settings) ? raw.settings : {}), ...(isRecord(raw.settings) && !('panDepthDb' in raw.settings) ? {panDepthDb: 0} : {})},
	};
	// Fill fields added after profile v1 so old profiles keep loading.
	const withDefaults: StudioProfile = {
		...merged,
		sources: dedupeById((Array.isArray(merged.sources) ? merged.sources : defaults.sources).filter(isRecord).map((source) => ({
			channelPairStart: 0,
			mono: false,
			silenceThresholdDb: -70,
			latencyCompensationMs: 0,
			shareDestination: 'both' as const,
			trackName: '',
			trackEnabled: true,
			...source,
		}) as StudioProfile['sources'][number])),
		strips: dedupeById(
			(Array.isArray(merged.strips) ? merged.strips : defaults.strips)
				.filter(isRecord)
				.map((strip) => ({id: strip.sourceId, ...strip})),
		).map(({id: _dedupeId, ...strip}) => ({
			monitorGainDb: 0,
			busAssignment: 'mix' as const,
			preampPercent: 100,
			outputPreampPercent: 100,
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
			preampPercent: finiteClamped(strip.preampPercent, 100, 0, 200),
			outputPreampPercent: finiteClamped(strip.outputPreampPercent, 100, 0, 200),
		}) as StudioProfile['strips'][number]),
		buses: dedupeById((Array.isArray(merged.buses) ? merged.buses : defaults.buses).filter(isRecord)).map((bus) => ({
			soloSafe: false,
			preampPercent: 100,
			outputPreampPercent: 100,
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
			preampPercent: finiteClamped(bus.preampPercent, 100, 0, 200),
			outputPreampPercent: finiteClamped(bus.outputPreampPercent, 100, 0, 200),
		}) as StudioProfile['buses'][number]),
		dawShare: {
			...merged.dawShare,
			channelPair: [
				finiteClamped(merged.settings.dawChannelPairStart, 0, 0, 62),
				finiteClamped(merged.settings.dawChannelPairStart, 0, 0, 62) + 1,
			] as [number, number],
		},
		discord: {
			...merged.discord,
			gainDb: finiteClamped(merged.settings.discordGainDb, 0, -60, 12),
		},
		voiceFx: {
			...merged.voiceFx,
			// settings.voiceFxBypassed is the single source of truth;
			// the voiceFx mirror must never desync (unchecking bypass
			// in settings left every insert bypassed in the engine).
			bypassed: merged.settings.voiceFxBypassed === true,
			dryWet: finiteClamped(merged.settings.voiceFxDryWet, 1, 0, 1),
			vst3Slots: uniqueIds(
				(Array.isArray(merged.voiceFx.vst3Slots) ? merged.voiceFx.vst3Slots : [])
					.filter(isRecord)
					.map((slot) =>
						migratePluginSlot({
							...(slot as Vst3PluginSlot),
							name: typeof slot.name === 'string' ? slot.name : '',
							path: typeof slot.path === 'string' ? slot.path : '',
							classId: typeof slot.classId === 'string' ? slot.classId : null,
							enabled: slot.enabled !== false,
							bypassed: slot.bypassed === true,
						}),
					),
			),
		},
	};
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
	return {
		...gateMigrated,
		routes: uniqueIds(
			(Array.isArray(gateMigrated.routes) ? gateMigrated.routes : defaults.routes)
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
					preFader: route.preFader === true,
					followMainPan: route.followMainPan === true,
					gainDb: finiteClamped(route.gainDb, 0, -60, 12),
					pan: finiteClamped(route.pan, 0, -1, 1),
				})),
		) as StudioProfile['routes'],
		scenes: Array.isArray(gateMigrated.scenes) ? gateMigrated.scenes.filter(isRecord) : defaults.scenes,
		vst3Blacklist,
		vst3CrashStrikes: crashStrikes,
		discord: discord as unknown as StudioProfile['discord'],
	} as StudioProfile;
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

function cacheProfileResult(file: string, contents: string | null, result: ProfileLoadResult): void {
	try {
		const stat = fs.statSync(file);
		profileCache.set(file, {mtimeMs: stat.mtimeMs, size: stat.size, contents, result});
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
		profileCache.set(file, {mtimeMs: stat.mtimeMs, size: stat.size, contents, result});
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

export function saveStudioProfile(dataBase: string, profile: StudioProfile): void {
	if (!ensuredDirs.has(dataBase)) {
		fs.mkdirSync(dataBase, {recursive: true});
		ensuredDirs.add(dataBase);
	}
	const file = studioProfilePath(dataBase);
	const safeProfile = migrateStudioProfile(relativizePaths(profile, dataBase));
	const contents = `${JSON.stringify(safeProfile, null, '\t')}\n`;
	// Identical save (debounced mixer/settings surfaces can resend the
	// same profile): the file already holds exactly this, so skip the
	// write + fsync + backup rotation entirely.
	const cached = profileCache.get(file);
	if (cached?.contents === contents) {
		try {
			const stat = fs.statSync(file);
			if (stat.mtimeMs === cached.mtimeMs && stat.size === cached.size) return;
		} catch {
			// File vanished externally; fall through and rewrite it.
		}
	}
	let lastError: unknown = null;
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
				// Best-effort directory fsync so the rename itself
				// survives power loss (unsupported on some volumes).
				try {
					const dirFd = fs.openSync(dataBase, 'r');
					try {
						tryFsyncSync(dirFd);
					} finally {
						fs.closeSync(dirFd);
					}
				} catch {
					// Directory fsync is durability gravy, never a
					// save failure.
				}
			} catch {
				// Rename can fail where direct write works (cross-device
				// quirks, locked destination): fall back to writing the
				// profile file directly, then clean up the temp.
				fs.writeFileSync(file, contents, {encoding: 'utf8', mode: 0o600});
				fs.rmSync(temp, {force: true});
			}
			cacheProfileResult(file, contents, {
				profile: absolutizePaths(safeProfile, dataBase),
				source: 'profile',
				error: null,
			});
			return;
		} catch (error) {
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
	throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
