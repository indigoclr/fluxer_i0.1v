// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import {BUILD_CHANNEL, type BuildChannel} from '@electron/common/BuildChannel';
import {IS_OFFLINE_BUILD} from '@electron/common/OfflineBuild';
import {
	checkPortableDataDirectory,
	cleanupStalePortableTemp,
	type PortableDataDecision,
	type PortableDataIssue,
	PortableDataUnavailableError,
	portableTempEnv,
	resolvePortableDataOverride,
	resolvePortablePaths,
} from '@electron/common/PortableData';
import {app} from 'electron';

export interface UserDataPaths {
	readonly channel: BuildChannel;
	readonly directoryName: string;
	readonly base: string;
	readonly portable: boolean;
	/** Portable temp directory, or null for a standard install. */
	readonly tempPath: string | null;
	/** Issue the user chose to continue past (for example low free space). */
	readonly portableIssue: PortableDataIssue | null;
	/** True when the user explicitly chose the standard data folder. */
	readonly usedStandardFallback: boolean;
}

export interface ConfigureUserDataPathOptions {
	/**
	 * Asked when the portable data directory cannot be used as-is. Without a
	 * handler, configureUserDataPath throws PortableDataUnavailableError
	 * instead of silently falling back to the standard data directory.
	 */
	readonly onPortableDataIssue?: (issue: PortableDataIssue, standardBase: string) => PortableDataDecision;
}

type ChannelStorageDirectoryMap = Record<BuildChannel, string>;

const channelStorageDirectoryMap: ChannelStorageDirectoryMap = {
	stable: 'fluxer',
	canary: 'fluxercanary',
	development: 'fluxerdevelopment',
};

let portableMode = false;
let configuredPaths: UserDataPaths | null = null;

function getPortableBasePath(): string {
	let appDir: string;
	if (process.platform === 'darwin') {
		const match = process.execPath.match(/^(.+?)\.app\//);
		appDir = match ? path.dirname(`${match[1]}.app`) : path.dirname(process.execPath);
	} else if (process.env.APPIMAGE) {
		appDir = path.dirname(process.env.APPIMAGE);
	} else {
		appDir = path.dirname(process.execPath);
	}
	return path.join(appDir, 'data');
}

/**
 * Portable detection that works before configureUserDataPath() has run, for
 * early startup code that must not write to the host in portable mode.
 */
export function detectPortableMode(): boolean {
	if (process.argv.includes('--fluxer-portable')) return true;
	if (resolvePortableDataOverride() != null) return true;
	const envValue = process.env.FLUXER_PORTABLE;
	if (envValue && ['1', 'true', 'yes', 'on'].includes(envValue.trim().toLowerCase())) return true;
	const markerLocations = [path.join(path.dirname(process.execPath), '.portable')];
	if (process.platform === 'darwin') {
		const match = process.execPath.match(/^(.+?)\.app\//);
		if (match) {
			markerLocations.push(path.join(path.dirname(`${match[1]}.app`), '.portable'));
		}
	}
	if (process.env.APPIMAGE) {
		markerLocations.push(path.join(path.dirname(process.env.APPIMAGE), '.portable'));
	}
	return markerLocations.some((location) => {
		try {
			return fs.existsSync(location);
		} catch {
			return false;
		}
	});
}

function portableMinFreeBytes(): number | undefined {
	const raw = Number.parseFloat(process.env.FLUXER_PORTABLE_MIN_FREE_MB ?? '');
	return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw * 1024 * 1024) : undefined;
}

export function isPortableMode(): boolean {
	return portableMode;
}

export function getConfiguredUserDataPaths(): UserDataPaths | null {
	return configuredPaths;
}

interface ResolvedBase {
	readonly base: string;
	readonly portableIssue: PortableDataIssue | null;
	readonly usedStandardFallback: boolean;
}

function resolvePortableBase(
	directoryName: string,
	standardBase: string,
	options: ConfigureUserDataPathOptions,
): ResolvedBase {
	const override = resolvePortableDataOverride();
	let base = path.join(override ?? getPortableBasePath(), directoryName);
	// The user may pick a replacement folder; allow a few rounds so a bad
	// pick can be corrected, but never loop forever.
	for (let attempt = 0; attempt < 4; attempt += 1) {
		const check = checkPortableDataDirectory(base, {minFreeBytes: portableMinFreeBytes()});
		if (check.ok) {
			return {base, portableIssue: null, usedStandardFallback: false};
		}
		const decision = options.onPortableDataIssue?.(check.issue, standardBase);
		if (decision == null || decision.action === 'quit') {
			throw new PortableDataUnavailableError(check.issue);
		}
		if (decision.action === 'continue') {
			// Continuing is only safe when the folder is writable but tight
			// on space. Anything else would fail later, less clearly.
			if (check.issue.kind !== 'insufficient-space') {
				throw new PortableDataUnavailableError(check.issue);
			}
			return {base, portableIssue: check.issue, usedStandardFallback: false};
		}
		if (decision.action === 'standard') {
			return {base: standardBase, portableIssue: check.issue, usedStandardFallback: true};
		}
		base = path.basename(decision.base) === directoryName ? decision.base : path.join(decision.base, directoryName);
	}
	throw new PortableDataUnavailableError({
		kind: 'unknown',
		base,
		code: null,
		freeBytes: null,
		message: 'No usable portable data directory was chosen',
	});
}

export function configureUserDataPath(options: ConfigureUserDataPathOptions = {}): UserDataPaths {
	if (configuredPaths != null) {
		return configuredPaths;
	}
	const channel = BUILD_CHANNEL;
	const directoryName = IS_OFFLINE_BUILD
		? `${channelStorageDirectoryMap[channel]}-distro`
		: channelStorageDirectoryMap[channel];
	const portable = detectPortableMode();
	const standardBase = path.join(app.getPath('appData'), directoryName);
	const resolved: ResolvedBase = portable
		? resolvePortableBase(directoryName, standardBase, options)
		: {base: standardBase, portableIssue: null, usedStandardFallback: false};
	const {base} = resolved;
	portableMode = portable;
	app.setPath('userData', base);
	let tempPath: string | null = null;
	if (portable) {
		// Keep every writable location inside the chosen data directory,
		// including temp files, so the host OS is left untouched.
		const paths = resolvePortablePaths(base);
		tempPath = paths.temp;
		for (const [name, dir] of [
			['sessionData', paths.session],
			['logs', paths.logs],
			['crashDumps', paths.crashDumps],
			['temp', paths.temp],
		] as const) {
			try {
				fs.mkdirSync(dir, {recursive: true});
				app.setPath(name, dir);
			} catch {}
		}
		Object.assign(process.env, portableTempEnv(paths.temp));
		cleanupStalePortableTemp(paths.temp);
	}
	configuredPaths = {
		channel,
		directoryName,
		base,
		portable,
		tempPath,
		portableIssue: resolved.portableIssue,
		usedStandardFallback: resolved.usedStandardFallback,
	};
	return configuredPaths;
}
