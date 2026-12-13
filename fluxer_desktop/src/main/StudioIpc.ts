// SPDX-License-Identifier: AGPL-3.0-or-later

import {createChildLogger} from '@electron/common/Logger';
import {getConfiguredUserDataPaths, isPortableMode} from '@electron/common/UserDataPath';
import {dawShareOptionsForPlatform, validateDawShareConfig} from '@electron/studio/DawShare';
import {validateRouting} from '@electron/studio/Mixer';
import {loadStudioProfile, migrateStudioProfile, saveStudioProfile} from '@electron/studio/ProfileStore';
import {scanVst3Folders, standardVst3Folders} from '@electron/studio/Vst3Host';
import {ipcMain} from 'electron';

const logger = createChildLogger('StudioIpc');

/**
 * IPC surface for the studio feature set (scenes, mixer/routing, Voice FX,
 * DAW Share, Discord bridge configuration). The profile lives in the
 * configured data directory — the portable folder in portable mode — and
 * every save is validated before it touches disk. Audio itself never
 * crosses this boundary; it stays in the realtime paths.
 */
export const STUDIO_IPC_CHANNELS = Object.freeze({
	getProfile: 'fluxer-studio:get-profile',
	saveProfile: 'fluxer-studio:save-profile',
	validateRouting: 'fluxer-studio:validate-routing',
	scanVst3: 'fluxer-studio:scan-vst3',
	dawShareOptions: 'fluxer-studio:daw-share-options',
	portableStatus: 'fluxer-studio:portable-status',
});

let registered = false;

export function registerStudioIpcHandlers(): void {
	if (registered) return;
	registered = true;
	const dataBase = (): string => {
		const configured = getConfiguredUserDataPaths();
		if (configured == null) throw new Error('User data path is not configured yet');
		return configured.base;
	};

	ipcMain.handle(STUDIO_IPC_CHANNELS.getProfile, () => loadStudioProfile(dataBase()));
	ipcMain.handle(STUDIO_IPC_CHANNELS.saveProfile, (_event, raw: unknown) => {
		const profile = migrateStudioProfile(raw);
		const problems = [
			...validateRouting(profile).map((problem) => problem.message),
			...validateDawShareConfig(profile.dawShare, process.platform).map((problem) => problem.message),
		];
		saveStudioProfile(dataBase(), profile);
		if (problems.length > 0) {
			logger.warn('Saved studio profile with routing problems for the UI to surface', {problems});
		}
		return {profile, problems};
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.validateRouting, (_event, raw: unknown) =>
		validateRouting(migrateStudioProfile(raw)),
	);
	ipcMain.handle(STUDIO_IPC_CHANNELS.scanVst3, (_event, extraFolders: unknown) => {
		const folders = [
			...standardVst3Folders(),
			...(Array.isArray(extraFolders)
				? extraFolders.filter((folder): folder is string => typeof folder === 'string')
				: []),
		];
		return scanVst3Folders(folders);
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.dawShareOptions, () => dawShareOptionsForPlatform(process.platform));
	ipcMain.handle(STUDIO_IPC_CHANNELS.portableStatus, () => {
		const configured = getConfiguredUserDataPaths();
		return {
			portable: isPortableMode(),
			dataBase: configured?.base ?? null,
			tempPath: configured?.tempPath ?? null,
			usedStandardFallback: configured?.usedStandardFallback ?? false,
			portableIssue: configured?.portableIssue ?? null,
		};
	});
	logger.info('Studio IPC handlers registered', {portable: isPortableMode()});
}
