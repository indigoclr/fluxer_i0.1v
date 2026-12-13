// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import {defaultStudioProfile, STUDIO_PROFILE_VERSION, type StudioProfile} from '@electron/studio/Types';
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

export function studioProfilePath(dataBase: string): string {
	return path.join(dataBase, PROFILE_FILE);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value != null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Validates and migrates a parsed profile. Unknown/newer versions are
 * rejected rather than guessed at; missing fields fall back to defaults
 * so older profiles keep loading.
 */
export function migrateStudioProfile(raw: unknown): StudioProfile {
	if (!isRecord(raw)) throw new Error('Studio profile is not an object');
	const version = raw.version;
	if (typeof version !== 'number' || version > STUDIO_PROFILE_VERSION) {
		throw new Error(`Unsupported studio profile version: ${String(version)}`);
	}
	const defaults = defaultStudioProfile();
	const merged: StudioProfile = {
		...defaults,
		...(raw as Partial<StudioProfile>),
		version: STUDIO_PROFILE_VERSION,
		voiceFx: {...defaults.voiceFx, ...(isRecord(raw.voiceFx) ? raw.voiceFx : {})},
		dawShare: {...defaults.dawShare, ...(isRecord(raw.dawShare) ? raw.dawShare : {})},
		discord: {...defaults.discord, ...(isRecord(raw.discord) ? raw.discord : {})},
		// Gate only: legacy non-gate processors are dropped on load.
		settings: {...defaults.settings, ...(isRecord(raw.settings) ? raw.settings : {})},
	};
	// Fill fields added after profile v1 so old profiles keep loading.
	const withDefaults: StudioProfile = {
		...merged,
		sources: merged.sources.map((source) => ({
			channelPairStart: 0,
			mono: false,
			silenceThresholdDb: -70,
			latencyCompensationMs: 0,
			shareDestination: 'both' as const,
			trackName: '',
			trackEnabled: true,
			...source,
		})),
		strips: merged.strips.map((strip) => ({
			monitorGainDb: 0,
			busAssignment: 'mix' as const,
			preampPercent: 100,
			outputPreampPercent: 100,
			// Gate defaults on for the voice strip only (DAW/music stays ungated).
			gateEnabled: strip.sourceId === 'voice-mic',
			...strip,
		})),
		buses: merged.buses.map((bus) => ({
			soloSafe: false,
			gateEnabled: false,
			preampPercent: 100,
			outputPreampPercent: 100,
			...bus,
		})),
	};
	// A token must never ride along in the profile, even if a hand-edited
	// or imported file contains one.
	const discord = {...withDefaults.discord} as Record<string, unknown>;
	delete discord.token;
	delete discord.botToken;
	return {...withDefaults, discord: discord as unknown as StudioProfile['discord']};
}

function readProfileFile(file: string): StudioProfile {
	return migrateStudioProfile(JSON.parse(fs.readFileSync(file, 'utf8')));
}

/** Plugin paths are stored portable-relative to the data directory. */
function relativizePaths(profile: StudioProfile, dataBase: string): StudioProfile {
	return {
		...profile,
		voiceFx: {
			...profile.voiceFx,
			vst3Slots: profile.voiceFx.vst3Slots.map((slot) => ({...slot, path: toPortableRelative(slot.path, dataBase)})),
		},
	};
}

function absolutizePaths(profile: StudioProfile, dataBase: string): StudioProfile {
	return {
		...profile,
		voiceFx: {
			...profile.voiceFx,
			vst3Slots: profile.voiceFx.vst3Slots.map((slot) => ({...slot, path: fromPortableRelative(slot.path, dataBase)})),
		},
	};
}

export function loadStudioProfile(dataBase: string): ProfileLoadResult {
	const file = studioProfilePath(dataBase);
	try {
		return {profile: absolutizePaths(readProfileFile(file), dataBase), source: 'profile', error: null};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		try {
			return {profile: absolutizePaths(readProfileFile(`${file}.bak`), dataBase), source: 'backup', error: message};
		} catch {
			return {profile: defaultStudioProfile(), source: 'default', error: message};
		}
	}
}

export function saveStudioProfile(dataBase: string, profile: StudioProfile): void {
	fs.mkdirSync(dataBase, {recursive: true});
	const file = studioProfilePath(dataBase);
	const temp = `${file}.tmp-${process.pid}`;
	fs.writeFileSync(temp, `${JSON.stringify(relativizePaths(profile, dataBase), null, '\t')}\n`, {encoding: 'utf8', mode: 0o600});
	const fd = fs.openSync(temp, 'r');
	try {
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	if (fs.existsSync(file)) {
		fs.copyFileSync(file, `${file}.bak`);
	}
	fs.renameSync(temp, file);
}
