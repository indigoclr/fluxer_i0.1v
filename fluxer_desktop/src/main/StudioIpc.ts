// SPDX-License-Identifier: AGPL-3.0-or-later

import {createChildLogger} from '@electron/common/Logger';
import {getConfiguredUserDataPaths, isPortableMode} from '@electron/common/UserDataPath';
import {dawShareOptionsForPlatform, validateDawShareConfig} from '@electron/studio/DawShare';
import {validateRouting} from '@electron/studio/Mixer';
import {loadStudioProfile, migrateStudioProfile, saveStudioProfile} from '@electron/studio/ProfileStore';
import {discordInviteUrl, isPlausibleApplicationId, isPlausibleBotToken} from '@electron/studio/DiscordSetup';
import {
	expandScannedPluginClasses,
	scanVst3Folders,
	standardVst3Folders,
	vst3BlacklistKey,
	type DiscoveredPlugin,
} from '@electron/studio/Vst3Host';
import {
	applyMultipleShareInputs,
	applyDawSharePreset,
	captureShareInput,
	processLoopbackShareInput,
	renderLoopbackShareInput,
	type ClassifiedEndpoint,
	rankEndpointsForDawShare,
	type ShareInput,
	type WindowsCaptureEndpoint,
} from '@electron/studio/WindowsAudio';
import {clearStudioSecret, getStudioSecret, hasStudioSecret, setStudioSecret} from '@electron/main/StudioSecrets';
import {
	connectDiscordBot,
	disconnectDiscordBot,
	getDiscordBotState,
	joinDiscordVoice,
	leaveDiscordVoice,
	listDiscordChannels,
	listDiscordGuilds,
	listDiscordMembers,
	listDiscordMessages,
	getDiscordGuildOverview,
	performDiscordAction,
	setDiscordReceiving,
	getDiscordNotifications,
	loginDiscordBot,
	pushDiscordPcm,
	setDiscordNotificationSink,
	validateDiscordToken,
	sendDiscordMessage,
	setDiscordSending,
} from '@electron/main/DiscordBotAdapter';
import {locateStudioEngineBinary, StudioEngine} from '@electron/main/StudioEngine';
import {execFile} from 'node:child_process';
import * as os from 'node:os';
import {openStudioWindow} from '@electron/main/StudioWindow';
import {ActivityAggregator, IDLE_ACTIVITY, PowerManager, type ActivityReport, type ActivityState} from '@electron/studio/Activity';
import {dbToGain} from '@electron/studio/Mixer';
import {defaultStudioProfile, isBuiltinSlot, type StudioProfile} from '@electron/studio/Types';
import {app, BrowserWindow, ipcMain} from 'electron';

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
	applyDawSharePreset: 'fluxer-studio:apply-daw-preset',
	openWindow: 'fluxer-studio:open-window',
	discordConnect: 'fluxer-studio:discord-connect',
	discordDisconnect: 'fluxer-studio:discord-disconnect',
	discordLogin: 'fluxer-studio:discord-login',
	discordState: 'fluxer-studio:discord-state',
	discordGuilds: 'fluxer-studio:discord-guilds',
	discordChannels: 'fluxer-studio:discord-channels',
	discordMembers: 'fluxer-studio:discord-members',
	discordJoinVoice: 'fluxer-studio:discord-join-voice',
	discordLeaveVoice: 'fluxer-studio:discord-leave-voice',
	discordSetSending: 'fluxer-studio:discord-set-sending',
	discordSendMessage: 'fluxer-studio:discord-send-message',
	discordMessages: 'fluxer-studio:discord-messages',
	discordOverview: 'fluxer-studio:discord-overview',
	discordAction: 'fluxer-studio:discord-action',
	discordSetReceiving: 'fluxer-studio:discord-set-receiving',
	discordValidate: 'fluxer-studio:discord-validate',
	discordNotifications: 'fluxer-studio:discord-notifications',
	updateActivity: 'fluxer-studio:update-activity',
	powerPlan: 'fluxer-studio:power-plan',
	clearBlacklist: 'fluxer-studio:clear-blacklist',
	engineStatus: 'fluxer-studio:engine-status',
	openEditor: 'fluxer-studio:open-editor',
	bridgeState: 'fluxer-studio:bridge-state',
	applyInputs: 'fluxer-studio:apply-inputs',
	selfTest: 'fluxer-studio:self-test',
	machineInfo: 'fluxer-studio:machine-info',
	machineLoad: 'fluxer-studio:machine-load',
	listShareInputs: 'fluxer-studio:list-share-inputs',
});

/**
 * Low-spec machine detection / load sampling (2026-12-14). Both handlers
 * are defensive and never throw: on any failure they return neutral
 * values (cores/totalRamGB 0 = detection failed) so the settings UI can
 * say so instead of crashing or pretending.
 */
export interface StudioMachineInfo {
	cores: number;
	cpuModel: string;
	totalRamGB: number;
	freeRamGB: number;
	gpuName: string;
	/** True only when Chromium reports hardware video encode enabled. */
	hwEncoder: boolean;
	platform: string;
	osRelease: string;
}

export interface StudioMachineLoad {
	/** Main-process CPU percent since the previous sample (getCPUUsage delta). */
	cpuPercent: number;
	/** 0..1, 1 - free/total system memory. */
	memoryPressure01: number;
	rssMB: number;
}

const GIB = 1024 * 1024 * 1024;
const round1 = (value: number): number => Math.round(value * 10) / 10;

async function machineInfo(): Promise<StudioMachineInfo> {
	const fallback: StudioMachineInfo = {
		cores: 0,
		cpuModel: 'unknown',
		totalRamGB: 0,
		freeRamGB: 0,
		gpuName: 'unknown',
		hwEncoder: false,
		platform: process.platform,
		osRelease: '',
	};
	try {
		const cpus = os.cpus();
		let gpuName = 'unknown';
		try {
			const raw = (await app.getGPUInfo('basic')) as {
				gpuDevice?: ReadonlyArray<{
					active?: boolean;
					vendorId?: number;
					deviceId?: number;
					deviceString?: string;
				}>;
			};
			const devices = raw.gpuDevice ?? [];
			const device = devices.find((candidate) => candidate.active === true) ?? devices[0];
			if (device != null) {
				gpuName =
					device.deviceString?.trim() ||
					`vendor 0x${(device.vendorId ?? 0).toString(16)} / device 0x${(device.deviceId ?? 0).toString(16)}`;
			}
		} catch {
			// GPU name is display-only; keep 'unknown'.
		}
		let hwEncoder = false;
		try {
			// 'enabled' / 'enabled_on' / 'enabled_force' all mean the
			// hardware encoder is engaged; anything else (disabled_*,
			// unavailable_software, ...) is software-only.
			hwEncoder = String(app.getGPUFeatureStatus().video_encode ?? '').startsWith('enabled');
		} catch {
			hwEncoder = false;
		}
		return {
			cores: cpus.length,
			cpuModel: cpus[0]?.model?.trim() || 'unknown',
			totalRamGB: round1(os.totalmem() / GIB),
			freeRamGB: round1(os.freemem() / GIB),
			gpuName,
			hwEncoder,
			platform: process.platform,
			osRelease: os.release(),
		};
	} catch (error) {
		logger.warn('Machine detection failed', {
			message: error instanceof Error ? error.message : String(error),
		});
		return fallback;
	}
}

function machineLoad(): StudioMachineLoad {
	try {
		// Electron's getCPUUsage reports the delta since the previous call.
		const cpuPercent = Math.max(0, round1(process.getCPUUsage().percentCPUUsage));
		const total = os.totalmem();
		const memoryPressure01 =
			total > 0 ? Math.min(1, Math.max(0, Math.round((1 - os.freemem() / total) * 1000) / 1000)) : 0;
		return {cpuPercent, memoryPressure01, rssMB: round1(process.memoryUsage().rss / (1024 * 1024))};
	} catch {
		return {cpuPercent: 0, memoryPressure01: 0, rssMB: 0};
	}
}

let registered = false;
const powerManager = new PowerManager();
const activityAggregator = new ActivityAggregator();
let lastActivity: ActivityState = IDLE_ACTIVITY;

/**
 * Apply an activity report from one surface (voice connection, mixer,
 * settings, manual test, Discord) and drive the engine. Transitions
 * are logged with their owners so "engine stopped in a call" is
 * diagnosable from the log/status instead of silent. Never throws:
 * a profile that cannot be loaded yet falls back to the cached or
 * default profile so joining a call still starts the engine.
 */
function applyActivityReport(report: ActivityReport, profile?: StudioProfile): ActivityState {
	const previous = lastActivity;
	lastActivity = activityAggregator.update(report);
	const changed = JSON.stringify(previous) !== JSON.stringify(lastActivity);
	if (changed) {
		logger.info('Studio activity changed', {
			source: report.source ?? 'legacy',
			activity: lastActivity,
			activeSources: activityAggregator.activeSources(),
		});
	}
	powerManager.update(lastActivity, Date.now());
	let effectiveProfile = profile ?? cachedProfile;
	if (effectiveProfile == null) {
		try {
			const configured = getConfiguredUserDataPaths();
			effectiveProfile =
				configured != null ? loadStudioProfile(configured.base).profile : defaultStudioProfile();
			cachedProfile = effectiveProfile;
		} catch (error) {
			logger.warn('Studio profile unavailable for activity; using defaults', {
				message: error instanceof Error ? error.message : String(error),
			});
			effectiveProfile = defaultStudioProfile();
		}
	}
	studioEngine.setActivity(lastActivity, effectiveProfile);
	broadcastBridgeState();
	return lastActivity;
}
/** Last known profile, so the realtime PCM path never touches disk. */
let cachedProfile: StudioProfile | null = null;

/**
 * Native engine owner. Live-bus PCM goes to the Discord Bot adapter
 * (with the Discord send gain applied) while Discord sending is active.
 * Voice/live PCM is forwarded to the renderer (batched, drop-oldest)
 * for LiveKit separate-track publish; see StudioPcmBridge in fluxer_app.
 */
/**
 * Engine PCM -> renderer bridge for LiveKit publish.
 * Batched (20 ms), bounded queue with drop-oldest backpressure; the
 * engine is never blocked. Forwarding only happens while the studio
 * activity flags say a call/live share is active, so the existing mic
 * path is untouched when the engine is idle.
 */
const PCM_FORWARD_CHANNEL = 'fluxer-studio:pcm';
interface PcmBatch {bus: 0 | 1; channels: number; samples: Float32Array}
const pcmQueue: Array<PcmBatch> = [];
let pcmTimer: ReturnType<typeof setTimeout> | null = null;
function queuePcmForRenderer(bus: 0 | 1, channels: number, samples: Float32Array): void {
	pcmQueue.push({bus, channels, samples});
	while (pcmQueue.length > 50) pcmQueue.shift(); // drop oldest, ~500 ms max
	if (pcmTimer != null) return;
	pcmTimer = setTimeout(() => {
		pcmTimer = null;
		const batch = pcmQueue.splice(0, pcmQueue.length);
		const target = BrowserWindow.getAllWindows().find(
			(win) => !win.isDestroyed() && win.getTitle() !== 'Fluxer Studio 設定',
		);
		if (target == null || batch.length === 0) return;
		for (const item of batch) {
			target.webContents.send(PCM_FORWARD_CHANNEL, {
				bus: item.bus,
				channels: item.channels,
				sampleRate: 48000,
				samples: item.samples,
			});
		}
	}, 20);
}

function bridgeState(): unknown {
	const settings = cachedProfile?.settings;
	return {
		activity: {inCall: lastActivity.inCall, liveSharing: lastActivity.liveSharing},
		settings: {
			publishSeparateTracks: settings?.publishSeparateTracks ?? true,
			musicPreset: settings?.musicPreset ?? true,
			audioBitrateKbps: settings?.audioBitrateKbps ?? null,
		},
	};
}

function broadcastBridgeState(): void {
	for (const win of BrowserWindow.getAllWindows()) {
		if (!win.isDestroyed() && win.getTitle() !== 'Fluxer Studio 設定') {
			win.webContents.send('fluxer-studio:bridge-state-changed', bridgeState());
		}
	}
}

const studioEngine = new StudioEngine({
	onVoicePcm: (samples) => {
		if (lastActivity.inCall) queuePcmForRenderer(0, 1, samples);
	},
	onLivePcm: (samples) => {
		if (lastActivity.liveSharing || lastActivity.inCall) queuePcmForRenderer(1, 2, samples);
		if (!lastActivity.discordSending) return;
		const gainDb = cachedProfile?.settings.discordGainDb ?? cachedProfile?.discord.gainDb ?? 0;
		if (gainDb === 0) {
			pushDiscordPcm(samples);
			return;
		}
		const gain = dbToGain(gainDb);
		const scaled = new Float32Array(samples.length);
		for (let i = 0; i < samples.length; i++) scaled[i] = (samples[i] ?? 0) * gain;
		pushDiscordPcm(scaled);
	},
	onBlacklistSlots: (slotIds, reason) => persistBlacklistedSlots(slotIds, reason),
	onEvent: (event) => {
		if (event.type === 'silence-warning' && event.silent) {
			logger.warn('Studio engine silence warning', {source: event.source, message: event.message});
		}
	},
});

/**
 * Append crashed/failed slots to the persisted blacklist (keyed by
 * classId + module file name — same keying as Vst3Blacklist, so one
 * bad Waves plugin does not blacklist the whole WaveShell) and
 * return the updated profile so the engine reconfigures/restarts
 * without them. Returns null when nothing changed or persistence is
 * unavailable; never throws into the engine event path.
 */
function persistBlacklistedSlots(
	slotIds: ReadonlyArray<string>,
	reason: string,
): StudioProfile | null {
	try {
		const configured = getConfiguredUserDataPaths();
		if (configured == null) return null;
		const current = loadStudioProfile(configured.base).profile;
		const blacklist = new Set(current.vst3Blacklist);
		let changed = false;
		for (const slotId of slotIds) {
			const slot = current.voiceFx.vst3Slots.find((candidate) => candidate.id === slotId);
			// Built-in inserts are never blacklisted (no file, cannot crash).
			if (slot == null || isBuiltinSlot(slot)) continue;
			const key = vst3BlacklistKey(slot);
			if (!blacklist.has(key)) {
				blacklist.add(key);
				changed = true;
			}
		}
		if (!changed) {
			cachedProfile = current;
			return current;
		}
		const profile: StudioProfile = {...current, vst3Blacklist: [...blacklist]};
		saveStudioProfile(configured.base, profile);
		cachedProfile = profile;
		logger.warn('Blacklisted studio plugin slots', {slotIds, reason});
		return profile;
	} catch (error) {
		logger.warn('Failed to persist studio plugin blacklist', {
			message: error instanceof Error ? error.message : String(error),
		});
		return null;
	}
}

/**
 * App-quit teardown: stop the native studio engine immediately and
 * disconnect the Discord Bot. Registered from index.ts will-quit so
 * close-to-quit never leaves the engine/Bot running (2026-12-14).
 */
export function shutdownStudio(): void {
	lastActivity = activityAggregator.reset();
	studioEngine.shutdownNow();
	disconnectDiscordBot();
}

export function registerStudioIpcHandlers(): void {
	if (registered) return;
	registered = true;
	const dataBase = (): string => {
		const configured = getConfiguredUserDataPaths();
		if (configured == null) throw new Error('User data path is not configured yet');
		return configured.base;
	};

	const currentProfile = (): StudioProfile => {
		const profile = loadStudioProfile(dataBase()).profile;
		cachedProfile = profile;
		return profile;
	};

	// Discord always-on notifications: Gateway events broadcast to every
	// window so the renderer can badge/toast outside Discord mode and
	// open Discord mode at the relevant channel on click.
	setDiscordNotificationSink((notification) => {
		for (const win of BrowserWindow.getAllWindows()) {
			if (!win.isDestroyed()) {
				win.webContents.send('fluxer-studio:discord-notification', notification);
			}
		}
	});
	// Token-only, no hosting: with a saved token + notifications enabled
	// the bot logs in at app start (fixed invisible presence) and is
	// online only while the app runs. Explicit disconnect suppresses
	// auto-login until the user logs in / validates again.
	let discordAutoLoginSuppressed = false;
	const maybeAutoLoginDiscord = (reason: string): void => {
		if (discordAutoLoginSuppressed || getDiscordBotState().loggedIn) return;
		try {
			const profile = currentProfile();
			if (profile.discord.notificationsEnabled === false) return;
			if (getStudioSecret(dataBase(), profile.discord.tokenSecretName) == null) return;
		} catch {
			return;
		}
		void loginDiscordBot().then((result) => {
			if (result.ok) logger.info('Discord bot auto-login for notifications', {reason});
			else logger.warn('Discord bot auto-login failed', {reason, error: result.error});
		});
	};
	const autoLoginTimer = setTimeout(() => maybeAutoLoginDiscord('app-start'), 3000);
	autoLoginTimer.unref?.();

	ipcMain.handle(STUDIO_IPC_CHANNELS.getProfile, () => {
		const loaded = loadStudioProfile(dataBase());
		cachedProfile = loaded.profile;
		return loaded;
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.saveProfile, (_event, raw: unknown) => {
		const profile = migrateStudioProfile(raw);
		const problems = [
			...validateRouting(profile).map((problem) => problem.message),
			...validateDawShareConfig(profile.dawShare, process.platform).map((problem) => problem.message),
		];
		saveStudioProfile(dataBase(), profile);
		cachedProfile = profile;
		studioEngine.configure(profile);
		broadcastBridgeState();
		if (profile.discord.notificationsEnabled !== false) maybeAutoLoginDiscord('profile-save');
		if (problems.length > 0) {
			logger.warn('Saved studio profile with routing problems for the UI to surface', {problems});
		}
		return {profile, problems};
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.validateRouting, (_event, raw: unknown) =>
		validateRouting(migrateStudioProfile(raw)),
	);
	ipcMain.handle(STUDIO_IPC_CHANNELS.bridgeState, () => {
		if (cachedProfile == null) {
			try {
				currentProfile();
			} catch {
				// Profile unavailable yet; defaults apply.
			}
		}
		return bridgeState();
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.scanVst3, async (_event, extraFolders: unknown) => {
		const folders = [
			...standardVst3Folders(),
			...(Array.isArray(extraFolders)
				? extraFolders.filter((folder): folder is string => typeof folder === 'string')
				: []),
		];
		// One entry per module file here; a WaveShell module expands to
		// one entry per contained Waves plugin after the engine scan.
		const modules = scanVst3Folders(folders);
		const byModule = new Map<string, DiscoveredPlugin>();
		for (const plugin of modules) {
			if (!byModule.has(plugin.path)) byModule.set(plugin.path, plugin);
		}
		const found = [...byModule.values()];
		const binary = locateStudioEngineBinary();
		if (binary == null) return modules; // folder/moduleinfo fallback
		// Throwaway-process scan per module: a crashing module cannot
		// take down the app; crash/timeout marks a blacklist candidate
		// for that module entry only.
		type ScannedPlugin = DiscoveredPlugin & {scanError?: string; blacklistCandidate?: boolean};
		const scanned = await Promise.all(
			found.map(
				(plugin) =>
					new Promise<Array<ScannedPlugin>>((resolve) => {
						execFile(binary, ['scan', plugin.path], {timeout: 15000, windowsHide: true}, (error, stdout) => {
							try {
								const parsed = JSON.parse(stdout) as {
									classes?: Array<{
										cid?: string;
										classId?: string;
										name?: string;
										category?: string;
									}>;
									error?: string;
								};
								if (error == null && (parsed.classes?.length ?? 0) > 0) {
									resolve(expandScannedPluginClasses(plugin, parsed.classes));
										return;
									}
									resolve([
										{
											...plugin,
											scanError: parsed.error ?? (error != null ? error.message : 'scan failed'),
											blacklistCandidate: error != null,
										},
									]);
								} catch {
									resolve([
										{...plugin, scanError: 'scan output unreadable', blacklistCandidate: error != null},
									]);
								}
							});
						}),
			),
		);
		const seen = new Set<string>();
		return scanned
			.flat()
			.filter((plugin) => {
				const key = `${plugin.path}|${plugin.classId ?? plugin.name}`;
				if (seen.has(key)) return false;
				seen.add(key);
				return true;
			})
			.sort((a, b) => a.name.localeCompare(b.name));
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
		notificationsEnabled: currentProfile().discord.notificationsEnabled !== false,
		// Fixed invisible presence, app-running only. Not settings.
		presence: 'invisible' as const,
		onlineOnlyWhileAppRuns: true,
		state: getDiscordBotState(),
	}));
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordSetToken, (_event, raw: unknown) => {
		if (typeof raw !== 'string' || !isPlausibleBotToken(raw)) {
			return {ok: false, error: 'トークンの形式が正しくありません。Developer Portalで発行したBotトークンを貼り付けてください。'};
		}
		try {
			// Replace any session using the old token; the token itself is
			// only written to encrypted storage, never logged/returned.
			if (getDiscordBotState().loggedIn) disconnectDiscordBot();
			setStudioSecret(dataBase(), tokenName(), raw.trim());
			discordAutoLoginSuppressed = false;
			maybeAutoLoginDiscord('token-saved');
			return {ok: true};
		} catch (error) {
			return {ok: false, error: error instanceof Error ? error.message : '保存に失敗しました。'};
		}
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordClearToken, () => {
		disconnectDiscordBot();
		discordAutoLoginSuppressed = true;
		clearStudioSecret(dataBase(), tokenName());
		return {ok: true};
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordInviteUrl, (_event, raw: unknown, preset: unknown) => {
		// After token validation the client/application id is known from
		// the bot itself, so an empty input falls back to it.
		const fromBot = getDiscordBotState().applicationId;
		const applicationId =
			typeof raw === 'string' && isPlausibleApplicationId(raw) ? raw : fromBot;
		if (applicationId == null || !isPlausibleApplicationId(applicationId)) {
			return {
				ok: false,
				error: 'Application ID（17〜20桁の数字）を入力するか、先に接続テストでトークンを検証してください。',
			};
		}
		const chosen = preset === 'moderation' || preset === 'management' ? preset : 'basic';
		return {ok: true, url: discordInviteUrl(applicationId, chosen), applicationId};
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.classifyEndpoints, (_event, raw: unknown) => {
		const endpoints = (Array.isArray(raw) ? raw : []).filter(
			(e): e is WindowsCaptureEndpoint =>
				e != null && typeof e === 'object' && typeof (e as WindowsCaptureEndpoint).id === 'string',
		);
		return rankEndpointsForDawShare(endpoints);
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.applyDawSharePreset, (_event, raw: unknown) => {
		const endpoint = raw as ClassifiedEndpoint;
		const current = loadStudioProfile(dataBase()).profile;
		const profile = applyDawSharePreset(current, endpoint);
		saveStudioProfile(dataBase(), profile);
		cachedProfile = profile;
		studioEngine.configure(profile);
		logger.info('Applied DAW出力共有 preset', {inputKind: endpoint.inputKind});
		return {profile, problems: validateRouting(profile).map((problem) => problem.message)};
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordConnect, async () => {
		const status = await connectDiscordBot();
		if (status.connected) {
			// A connected Bot is a sending destination: wake the engine so
			// live-bus PCM actually flows to it.
			applyActivityReport({source: 'discord', discordSending: true}, currentProfile());
		}
		return status;
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordDisconnect, () => {
		discordAutoLoginSuppressed = true;
		disconnectDiscordBot();
		if (lastActivity.discordSending) {
			applyActivityReport({source: 'discord', discordSending: false}, currentProfile());
		}
		return {ok: true};
	});
	// Discord Bot actions (2026-12-14): login/list are read-only;
	// join/send/message run only from explicit UI clicks (the UI
	// confirms before joining voice and before posting). Failures
	// return {ok:false,error} and never touch the Fluxer call.
	const syncDiscordActivity = (): void => {
		const sendingNow = getDiscordBotState().sending;
		if (sendingNow !== lastActivity.discordSending) {
			applyActivityReport({source: 'discord', discordSending: sendingNow}, currentProfile());
		}
	};
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordLogin, async () => {
		discordAutoLoginSuppressed = false;
		return loginDiscordBot();
	});
	// Connection test: token validation + bot info + joined servers.
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordValidate, async () => {
		discordAutoLoginSuppressed = false;
		return validateDiscordToken();
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordNotifications, () => getDiscordNotifications());
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordState, () => getDiscordBotState());
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordGuilds, async () => listDiscordGuilds());
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordChannels, async (_event, guildId: unknown) =>
		listDiscordChannels(guildId),
	);
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordMembers, async (_event, guildId: unknown) =>
		listDiscordMembers(guildId),
	);
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordJoinVoice, async (_event, guildId: unknown, channelId: unknown) => {
		const result = await joinDiscordVoice(guildId, channelId);
		syncDiscordActivity();
		return result;
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordLeaveVoice, () => {
		const state = leaveDiscordVoice();
		syncDiscordActivity();
		return {ok: true, data: state};
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordSetSending, (_event, enabled: unknown) => {
		const result = setDiscordSending(enabled);
		syncDiscordActivity();
		return result;
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordSendMessage, async (_event, channelId: unknown, content: unknown) =>
		sendDiscordMessage(channelId, content),
	);
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordMessages, async (_event, channelId: unknown, limit: unknown) =>
		listDiscordMessages(channelId, limit),
	);
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordOverview, async (_event, guildId: unknown) =>
		getDiscordGuildOverview(guildId),
	);
	// Destructive actions are confirmed in the UI with the target named;
	// the adapter re-checks permission + hierarchy before calling Discord.
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordAction, async (_event, action: unknown, payload: unknown) =>
		performDiscordAction(action, payload),
	);
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordSetReceiving, (_event, enabled: unknown) =>
		setDiscordReceiving(enabled),
	);
	ipcMain.handle(STUDIO_IPC_CHANNELS.updateActivity, (_event, raw: unknown) => {
		// Per-source ownership (ActivityAggregator): the voice
		// connection owns inCall, mixer/settings own their UI
		// visibility, manual test toggles own the manual flags.
		applyActivityReport((raw ?? {}) as ActivityReport);
		return powerManager.update(lastActivity, Date.now());
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.powerPlan, () => powerManager.update(lastActivity, Date.now()));
	ipcMain.handle(STUDIO_IPC_CHANNELS.clearBlacklist, () => {
		const current = loadStudioProfile(dataBase()).profile;
		const profile = {...current, vst3Blacklist: []};
		saveStudioProfile(dataBase(), profile);
		cachedProfile = profile;
		studioEngine.configure(profile);
		return {profile};
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.engineStatus, () => ({
		...studioEngine.getStatus(),
		activeSources: activityAggregator.activeSources(),
	}));
	ipcMain.handle(STUDIO_IPC_CHANNELS.openEditor, (_event, raw: unknown) => {
		if (typeof raw !== 'string' || raw.length === 0) {
			return {ok: false, error: 'スロットIDが指定されていません。'};
		}
		return studioEngine.openEditor(raw, currentProfile());
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.applyInputs, (_event, raw: unknown) => {
		const endpoints = (Array.isArray(raw) ? raw : []) as Array<ClassifiedEndpoint>;
		const current = loadStudioProfile(dataBase()).profile;
		const profile = applyMultipleShareInputs(current, endpoints);
		saveStudioProfile(dataBase(), profile);
		cachedProfile = profile;
		studioEngine.configure(profile);
		return {profile, problems: validateRouting(profile).map((problem) => problem.message)};
	});

	// Enumerate capture endpoints, render (output) endpoints and running
	// apps via the native engine (`list-audio`), so DAW outputs can be
	// selected as mixer inputs: 入力デバイス / 出力デバイスのループバック /
	// アプリ出力 (process loopback). Fluxer's own process tree is removed
	// from the app list (echo prevention). Never throws.
	ipcMain.handle(STUDIO_IPC_CHANNELS.listShareInputs, async () => {
		const empty = {capture: [] as Array<ShareInput>, render: [] as Array<ShareInput>, processes: [] as Array<ShareInput>, error: null as string | null};
		const binary = locateStudioEngineBinary();
		if (binary == null) {
			return {...empty, error: '音声エンジンが見つからないため出力・アプリを列挙できません。入力デバイスのみ表示します。'};
		}
		const raw = await new Promise<string>((resolve) => {
			execFile(binary, ['list-audio'], {timeout: 15000, windowsHide: true, maxBuffer: 4 * 1024 * 1024}, (_error, stdout) =>
				resolve(stdout ?? ''),
			);
		});
		let parsed: {
			capture?: Array<WindowsCaptureEndpoint & {isDefault?: boolean}>;
			render?: Array<WindowsCaptureEndpoint & {isDefault?: boolean}>;
			processes?: Array<{pid: number; parentPid: number; name: string}>;
			error?: string | null;
		};
		try {
			parsed = JSON.parse(raw) as typeof parsed;
		} catch {
			return {...empty, error: '出力・アプリの列挙結果を読めませんでした。'};
		}
		const processes = parsed.processes ?? [];
		const parentOf = new Map(processes.map((proc) => [proc.pid, proc.parentPid]));
		const inOwnTree = (pid: number): boolean => {
			let current: number | undefined = pid;
			for (let depth = 0; depth < 32 && current != null && current !== 0; depth += 1) {
				if (current === process.pid) return true;
				current = parentOf.get(current);
			}
			return false;
		};
		const dawHints = ['cubase', 'nuendo', 'protools', 'pro tools', 'studio one', 'reaper', 'ableton', 'live', 'logic', 'fl studio', 'fl64', 'bitwig', 'reason', 'cakewalk', 'sonar', 'samplitude', 'waveform', 'audition', 'wavelab', 'sound forge', 'vegas', 'premiere', 'resolve', 'obs'];
		const apps = processes
			.filter((proc) => proc.pid !== process.pid && !inOwnTree(proc.pid))
			.sort((a, b) => {
				const hint = (name: string): number => (dawHints.some((h) => name.toLowerCase().includes(h)) ? 0 : 1);
				return hint(a.name) - hint(b.name) || a.name.localeCompare(b.name);
			})
			.map((proc) => processLoopbackShareInput({pid: proc.pid, name: proc.name}));
		return {
			capture: rankEndpointsForDawShare(parsed.capture ?? []).map(captureShareInput),
			render: (parsed.render ?? []).map(renderLoopbackShareInput),
			processes: apps,
			error: parsed.error ?? null,
		};
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.selfTest, async () => {
		const checks: Array<{name: string; ok: boolean; detail: string}> = [];
		const configured = getConfiguredUserDataPaths();
		checks.push({
			name: 'ポータブルデータ書き込み',
			ok: configured != null,
			detail: configured ? configured.base : 'データパス未設定',
		});
		const engine = studioEngine.getStatus();
		checks.push({
			name: '音声エンジン バイナリ',
			ok: engine.binaryPath != null,
			detail: engine.binaryPath ?? (engine.lastError ?? '見つかりません'),
		});
		checks.push({
			name: '音声エンジン 動作',
			ok: engine.running && engine.ready,
			detail: engine.running ? (engine.ready ? `動作中 v${engine.version ?? '?'}` : '起動中') : '停止中（全機能有効化で起動）',
		});
		let pluginCount = -1;
		try {
			pluginCount = scanVst3Folders(standardVst3Folders()).length;
		} catch {
			pluginCount = -1;
		}
		checks.push({
			name: 'VST3スキャン',
			ok: pluginCount >= 0,
			detail: pluginCount >= 0 ? `${pluginCount} 件検出（標準フォルダ）` : 'スキャン失敗',
		});
		checks.push({
			name: '無音検知',
			ok: true,
			detail: engine.silenceWarning?.silent ? '現在 無音警告中（ASIO盲点の可能性）' : '無音警告なし',
		});
		let hasToken = false;
		try {
			hasToken = hasStudioSecret(dataBase(), tokenName());
		} catch {
			hasToken = false;
		}
		checks.push({name: 'Discord Botトークン', ok: hasToken, detail: hasToken ? '保存済み' : '未保存'});
		return {checks};
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.machineInfo, () => machineInfo());
	ipcMain.handle(STUDIO_IPC_CHANNELS.machineLoad, () => machineLoad());
	ipcMain.handle(STUDIO_IPC_CHANNELS.openWindow, () => {
		openStudioWindow();
		return {ok: true};
	});
	// Studio settings open by default; --fluxer-studio is accepted for
	// compatibility but no longer required. Open now and again after a
	// short delay so the window is not lost behind the main window
	// during startup; openStudioWindow is idempotent (focus if open).
	openStudioWindow();
	setTimeout(() => openStudioWindow(), 3000);
	// Re-launching the app (second instance) reopens the studio window:
	// covers the case where it was closed or hidden behind the main window.
	app.on('second-instance', () => openStudioWindow());
	logger.info('Studio IPC handlers registered', {portable: isPortableMode()});
}
