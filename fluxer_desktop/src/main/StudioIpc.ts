// SPDX-License-Identifier: AGPL-3.0-or-later

import {createChildLogger} from '@electron/common/Logger';
import {getConfiguredUserDataPaths, isPortableMode} from '@electron/common/UserDataPath';
import {dawShareOptionsForPlatform, validateDawShareConfig} from '@electron/studio/DawShare';
import {validateRouting} from '@electron/studio/Mixer';
import {loadStudioProfile, migrateStudioProfile, saveStudioProfile} from '@electron/studio/ProfileStore';
import {discordInviteUrl, isPlausibleApplicationId, isPlausibleBotToken} from '@electron/studio/DiscordSetup';
import {scanVst3Folders, standardVst3Folders} from '@electron/studio/Vst3Host';
import {
	applyProToolsSharePreset,
	type ClassifiedEndpoint,
	rankEndpointsForProTools,
	type WindowsCaptureEndpoint,
} from '@electron/studio/WindowsAudio';
import {clearStudioSecret, getStudioSecret, hasStudioSecret, setStudioSecret} from '@electron/main/StudioSecrets';
import {connectDiscordBot, disconnectDiscordBot} from '@electron/main/DiscordBotAdapter';
import {openStudioWindow} from '@electron/main/StudioWindow';
import {IDLE_ACTIVITY, PowerManager, type ActivityState} from '@electron/studio/Activity';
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
	discordStatus: 'fluxer-studio:discord-status',
	discordSetToken: 'fluxer-studio:discord-set-token',
	discordClearToken: 'fluxer-studio:discord-clear-token',
	discordInviteUrl: 'fluxer-studio:discord-invite-url',
	classifyEndpoints: 'fluxer-studio:classify-endpoints',
	applyProToolsPreset: 'fluxer-studio:apply-protools-preset',
	openWindow: 'fluxer-studio:open-window',
	discordConnect: 'fluxer-studio:discord-connect',
	discordDisconnect: 'fluxer-studio:discord-disconnect',
	updateActivity: 'fluxer-studio:update-activity',
	powerPlan: 'fluxer-studio:power-plan',
	clearBlacklist: 'fluxer-studio:clear-blacklist',
});

let registered = false;
const powerManager = new PowerManager();
let lastActivity: ActivityState = IDLE_ACTIVITY;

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
	const tokenName = (): string => loadStudioProfile(dataBase()).profile.discord.tokenSecretName;
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordStatus, () => ({
		hasToken: hasStudioSecret(dataBase(), tokenName()),
		decryptable: getStudioSecret(dataBase(), tokenName()) != null,
	}));
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordSetToken, (_event, raw: unknown) => {
		if (typeof raw !== 'string' || !isPlausibleBotToken(raw)) {
			return {ok: false, error: 'トークンの形式が正しくありません。Developer Portalで発行したBotトークンを貼り付けてください。'};
		}
		try {
			setStudioSecret(dataBase(), tokenName(), raw.trim());
			return {ok: true};
		} catch (error) {
			return {ok: false, error: error instanceof Error ? error.message : '保存に失敗しました。'};
		}
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordClearToken, () => {
		clearStudioSecret(dataBase(), tokenName());
		return {ok: true};
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordInviteUrl, (_event, raw: unknown) => {
		if (typeof raw !== 'string' || !isPlausibleApplicationId(raw)) {
			return {ok: false, error: 'Application ID（17〜20桁の数字）を入力してください。'};
		}
		return {ok: true, url: discordInviteUrl(raw)};
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.classifyEndpoints, (_event, raw: unknown) => {
		const endpoints = (Array.isArray(raw) ? raw : []).filter(
			(e): e is WindowsCaptureEndpoint =>
				e != null && typeof e === 'object' && typeof (e as WindowsCaptureEndpoint).id === 'string',
		);
		return rankEndpointsForProTools(endpoints);
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.applyProToolsPreset, (_event, raw: unknown) => {
		const endpoint = raw as ClassifiedEndpoint;
		const current = loadStudioProfile(dataBase()).profile;
		const profile = applyProToolsSharePreset(current, endpoint);
		saveStudioProfile(dataBase(), profile);
		logger.info('Applied Pro Tools Share preset', {inputKind: endpoint.inputKind});
		return {profile, problems: validateRouting(profile).map((problem) => problem.message)};
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordConnect, () => connectDiscordBot());
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordDisconnect, () => {
		disconnectDiscordBot();
		return {ok: true};
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.updateActivity, (_event, raw: unknown) => {
		const a = (raw ?? {}) as Partial<ActivityState>;
		lastActivity = {
			inCall: a.inCall === true,
			liveSharing: a.liveSharing === true,
			discordSending: a.discordSending === true,
			studioUiVisible: a.studioUiVisible === true,
		};
		return powerManager.update(lastActivity, Date.now());
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.powerPlan, () => powerManager.update(lastActivity, Date.now()));
	ipcMain.handle(STUDIO_IPC_CHANNELS.clearBlacklist, () => {
		const current = loadStudioProfile(dataBase()).profile;
		const profile = {...current, vst3Blacklist: []};
		saveStudioProfile(dataBase(), profile);
		return {profile};
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.openWindow, () => {
		openStudioWindow();
		return {ok: true};
	});
	// Studio settings open by default; --fluxer-studio is accepted for
	// compatibility but no longer required.
	openStudioWindow();
	logger.info('Studio IPC handlers registered', {portable: isPortableMode()});
}
