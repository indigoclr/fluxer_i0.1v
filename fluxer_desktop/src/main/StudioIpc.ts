// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import {createChildLogger} from '@electron/common/Logger';
import {getConfiguredUserDataPaths, isPortableMode} from '@electron/common/UserDataPath';
import {dawShareOptionsForPlatform, validateDawShareConfig} from '@electron/studio/DawShare';
import {validateRouting} from '@electron/studio/Mixer';
import {loadStudioProfile, migrateStudioProfile, saveStudioProfile} from '@electron/studio/ProfileStore';
import {discordInviteUrl, isPlausibleApplicationId, isPlausibleBotToken} from '@electron/studio/DiscordSetup';
import {
	expandScannedPluginClasses,
	isWaveShellModule,
	parseVst3ScanOutput,
	emptyVst3ScanCache,
	loadVst3ScanCache,
	lookupVst3ScanCache,
	saveVst3ScanCache,
	scanVst3Folders,
	standardVst3Folders,
	storeVst3ScanCache,
	vst3BlacklistKey,
	vst3ModuleFingerprint,
	withAuthorizationInfo,
	type DiscoveredPlugin,
} from '@electron/studio/Vst3Host';
import {
	AutoTierController,
	lowSpecHooks,
	resolveQualityTier,
	type QualityTier,
} from '@electron/studio/QualityTier';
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
	closeEditor: 'fluxer-studio:close-editor',
	focusEditor: 'fluxer-studio:focus-editor',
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

let machineInfoCache: Promise<StudioMachineInfo> | null = null;
async function machineInfo(): Promise<StudioMachineInfo> {
	// Hardware identity is static for the session; only free RAM moves.
	// Cache the GPU probe instead of re-running it per settings open.
	if (machineInfoCache == null) machineInfoCache = detectMachineInfo();
	const info = await machineInfoCache;
	return {...info, freeRamGB: round1(os.freemem() / GIB)};
}

async function detectMachineInfo(): Promise<StudioMachineInfo> {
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
let lastEncodeOverload = false;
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
	if (typeof report.encodeOverload === 'boolean') lastEncodeOverload = report.encodeOverload;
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
	ensureAutoTierSampler();
	broadcastBridgeState();
	return lastActivity;
}
/**
 * Low-spec auto-degradation sampling (main process): while a call /
 * live share is active, sample machine load every 2 s and drive the
 * AutoTierController. A tier change is applied immediately (engine
 * meter throttling + bridge hooks for encode/preview), persisted
 * once as currentTierReason, and never locks out a manual tier.
 * Idle stops sampling (zero idle cost). encodeOverload only comes
 * from the share surface's activity reports; it is never invented.
 */
let autoTierController: AutoTierController | null = null;
let autoTierKey = '';
let autoTierTimer: ReturnType<typeof setInterval> | null = null;

function sampleAutoTier(): void {
	const profile = cachedProfile;
	if (profile == null) return;
	const settings = profile.settings;
	const active = lastActivity.inCall || lastActivity.liveSharing || lastActivity.discordSending;
	if (!active || settings.qualityTier !== 'auto') {
		if (studioEngine.getTierOverride() != null) {
			studioEngine.setTierOverride(null);
			broadcastBridgeState();
		}
		return;
	}
	const key = `${settings.qualityTierLocked}|${resolveQualityTier(settings)}`;
	if (autoTierController == null || key !== autoTierKey) {
		autoTierKey = key;
		autoTierController = new AutoTierController(resolveQualityTier(settings), {
			locked: settings.qualityTierLocked,
		});
	}
	const load = machineLoad();
	const result = autoTierController.sample({
		cpuPercent: load.cpuPercent,
		memoryPressure01: load.memoryPressure01,
		encodeOverload: lastEncodeOverload,
	});
	if (!result.changed) return;
	const tier: QualityTier = result.tier;
	studioEngine.setTierOverride(tier);
	const updated: StudioProfile = {
		...profile,
		settings: {...settings, currentTierReason: result.reason},
	};
	cachedProfile = updated;
	try {
		const configured = getConfiguredUserDataPaths();
		if (configured != null) saveStudioProfile(configured.base, updated);
	} catch {
		// Persisting the reason is best-effort; the tier still applies.
	}
	logger.info('Studio quality tier changed', {tier, reason: result.reason});
	broadcastBridgeState();
}

function ensureAutoTierSampler(): void {
	if (autoTierTimer != null) return;
	autoTierTimer = setInterval(sampleAutoTier, 2000);
	autoTierTimer.unref?.();
}

/** Last known profile, so the realtime PCM path never touches disk. */
let cachedProfile: StudioProfile | null = null;

/**
 * Native engine owner. Live-bus PCM goes to the Discord Bot adapter
 * (with the Discord send gain applied) while Discord sending is active.
 * Voice/live PCM is forwarded to the renderer immediately
 * for LiveKit separate-track publish; see StudioPcmBridge in fluxer_app.
 */
/**
 * Engine PCM -> renderer bridge for LiveKit publish.
 * Immediate forward, no batching (2026-12-14 latency redesign):
 * the previous 20 ms batch timer added 0-20 ms (avg 10 ms) plus a
 * drop-oldest queue that could hold 150-500 ms of standing PCM
 * after a main-thread stall. Realtime audio is never queued here:
 * each 10 ms engine frame goes straight to the renderer worklet,
 * whose bounded ring trims any backlog oldest-first. If no window
 * is available the frame is dropped, never stored for later.
 * Forwarding only happens while the studio activity flags say a
 * call/live share is active, so the existing mic path is untouched
 * when the engine is idle.
 */
const PCM_FORWARD_CHANNEL = 'fluxer-studio:pcm';
let pcmTargetWindow: BrowserWindow | null = null;
function queuePcmForRenderer(bus: 0 | 1 | 255, channels: number, samples: Float32Array): void {
	if (pcmTargetWindow == null || pcmTargetWindow.isDestroyed()) {
		pcmTargetWindow =
			BrowserWindow.getAllWindows().find(
				(win) => !win.isDestroyed() && win.getTitle() !== 'Fluxer Studio 設定',
			) ?? null;
	}
	pcmTargetWindow?.webContents.send(PCM_FORWARD_CHANNEL, {
		bus,
		channels,
		sampleRate: 48000,
		samples,
	});
}

function bridgeState(): unknown {
	const settings = cachedProfile?.settings;
	const sources = cachedProfile?.sources ?? [];
	const assignmentFor = (kind: string, bus: number, channels: 1 | 2) => {
		const source = sources.find((candidate) => candidate.kind === kind);
		if (source == null) return null;
		return {
			bus,
			name: source.trackName.trim() !== '' ? source.trackName : source.name,
			channels,
			enabled: source.enabled && source.trackEnabled,
		};
	};
	return {
		activity: {inCall: lastActivity.inCall, liveSharing: lastActivity.liveSharing},
		settings: {
			publishSeparateTracks: settings?.publishSeparateTracks ?? true,
			musicPreset: settings?.musicPreset ?? true,
			audioBitrateKbps: settings?.audioBitrateKbps ?? null,
			maxTracks: settings?.maxTracks ?? 8,
			trackFallback: settings?.trackFallback ?? 'mix',
			audioShare: {
				enabled: settings?.audioShareEnabled ?? false,
				destination: settings?.audioShareDestination ?? 'fluxer',
				trackName: settings?.audioShareTrackName ?? 'オーディオ共有',
			},
			// Bus 0/1 naming from the profile sources. Extra per-input
			// buses (2+) are not forwarded by the engine yet, so no
			// silent extra tracks are promised here.
			trackAssignments: [
				assignmentFor('voice-mic', 0, 1),
				assignmentFor('daw-share', 1, 2),
			].filter((assignment) => assignment != null),
			// Low-spec hooks for encode/preview/meter consumers:
			// tier-capped scene/fps/bitrate, preview + meter
			// throttling, simulcast layers, thumbnail cap and
			// animation/decorative switches. Consumers apply
			// these caps; voice audio is never capped.
			lowSpec:
				settings != null
					? lowSpecHooks(settings, studioEngine.getTierOverride() ?? undefined)
					: null,
			currentTierReason: settings?.currentTierReason ?? '',
		},
	};
}

/**
 * Audio-share slot -> engine activity. Enabling the slot (from the
 * settings tab or the mixer panel toggle, both save the profile)
 * wakes the engine's live capture even without screen share;
 * disabling releases only the share-owned flag.
 */
function syncAudioShareActivity(profile: StudioProfile): void {
	const enabled = profile.settings.audioShareEnabled === true;
	applyActivityReport({source: 'share', liveSharing: enabled}, profile);
}

let lastBridgeStateJson = '';
function broadcastBridgeState(): void {
	// Activity reports and profile saves broadcast repeatedly with the
	// same payload (a save broadcasts twice via audio-share sync);
	// identical state is not re-sent, so renderers do not re-render.
	const state = bridgeState();
	const json = JSON.stringify(state);
	if (json === lastBridgeStateJson) return;
	lastBridgeStateJson = json;
	for (const win of BrowserWindow.getAllWindows()) {
		if (!win.isDestroyed() && win.getTitle() !== 'Fluxer Studio 設定') {
			win.webContents.send('fluxer-studio:bridge-state-changed', state);
		}
	}
}

const studioEngine = new StudioEngine({
	onVoicePcm: (samples) => {
		if (lastActivity.inCall) queuePcmForRenderer(0, 1, samples);
	},
	onMonitorPcm: (samples) => {
		// Mic-test final-output monitor (bus 255): forwarded only
		// while the test runs; the publish bridge ignores bus 255.
		if (lastActivity.micTestMonitor) queuePcmForRenderer(255, 2, samples);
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
		if (event.type === 'levels' && lastActivity.metersVisible === true) {
			// Meter push (2026-12-14): levels go straight to visible
			// windows at the engine's tier-capped rate (high 60 fps)
			// instead of waiting for the renderer's 250 ms status
			// poll, which capped meters at ~4 fps. Hidden/minimized
			// windows and stored/off-screen meter surfaces get
			// nothing (engine also stops emitting); audio/PCM paths
			// above are unaffected. The renderer coalesces to rAF and
			// drops intermediates, so this never queues up.
			for (const win of BrowserWindow.getAllWindows()) {
				if (!win.isDestroyed() && win.isVisible() && !win.isMinimized()) {
					win.webContents.send('fluxer-studio:levels', event);
				}
			}
		}
		if (event.type === 'editor-opened' || event.type === 'editor-failed') {
			for (const win of BrowserWindow.getAllWindows()) {
				if (!win.isDestroyed()) win.webContents.send('fluxer-studio:editor-event', event);
			}
		}
		if (event.type === 'editor-closed' && event.x != null && event.y != null && cachedProfile != null) {
			// Remember popup position per slot for next open.
			const updated: StudioProfile = {...cachedProfile, settings: {...cachedProfile.settings,
				pluginEditorPositions: {...(cachedProfile.settings.pluginEditorPositions ?? {}), [event.slotId]: {x: event.x, y: event.y}}}};
			cachedProfile = updated;
			try { const c = getConfiguredUserDataPaths(); if (c != null) saveStudioProfile(c.base, updated); } catch { /* best-effort */ }
		}
		if (event.type === 'silence-warning' && event.silent) {
			logger.warn('Studio engine silence warning', {source: event.source, message: event.message});
		}
	},
});

/**
 * Append confirmed-crashed slots to the persisted blacklist (keyed by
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
		const strikes: Record<string, number> = {...(current.vst3CrashStrikes ?? {})};
		let changed = false;
		for (const slotId of slotIds) {
			const slot = current.voiceFx.vst3Slots.find((candidate) => candidate.id === slotId);
			// Built-in inserts are never blacklisted (no file, cannot crash).
			if (slot == null || isBuiltinSlot(slot)) continue;
			const key = vst3BlacklistKey(slot);
			// Only REPEATED confirmed crashes blacklist (deep-hosting):
			// first crash records a strike and retries once; crash,
			// popup-waiting and unauthorized are distinct states and
			// the latter two never reach this path.
			strikes[key] = (strikes[key] ?? 0) + 1;
			changed = true;
			if (strikes[key] >= 2 && !blacklist.has(key)) {
				blacklist.add(key);
			}
		}
		if (!changed) {
			cachedProfile = current;
			return current;
		}
		const profile: StudioProfile = {...current, vst3Blacklist: [...blacklist], vst3CrashStrikes: strikes};
		saveStudioProfile(configured.base, profile);
		cachedProfile = profile;
		logger.warn('Recorded studio plugin crash strike / blacklist', {slotIds, reason, strikes});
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


/**
 * Explicit editor open/focus is a user retry: clear this slot's
 * blacklist entries (per-plugin key, legacy classId, legacy path for
 * non-shell) and reconfigure, so a false-positive entry can never
 * block the editor. Returns the profile + whether anything cleared.
 */
function clearBlacklistForSlot(slotId: string): {profile: StudioProfile; cleared: boolean} {
	const configured = getConfiguredUserDataPaths();
	const current = configured != null ? loadStudioProfile(configured.base).profile : (cachedProfile as StudioProfile);
	const slot = current.voiceFx.vst3Slots.find((candidate) => candidate.id === slotId);
	if (slot == null || isBuiltinSlot(slot)) {
		return {profile: current, cleared: false};
	}
	const key = vst3BlacklistKey(slot).toLowerCase();
	const base = slot.path.split(/[\\/]/).pop()?.toLowerCase() ?? '';
	const kept = current.vst3Blacklist.filter((entry) => {
		const e = entry.toLowerCase();
		if (e === key) return false;
		if (slot.classId != null && (e === slot.classId.toLowerCase() || e === `${slot.classId}|${base}`.toLowerCase())) return false;
		if (!/waveshell/iu.test(slot.path) && e === slot.path.toLowerCase()) return false;
		return true;
	});
	// Also reset the crash strikes for this plugin: an explicit retry
	// must not re-blacklist on the very next failure.
	const strikes = Object.fromEntries(
		Object.entries(current.vst3CrashStrikes ?? {}).filter(([entryKey]) => {
			const e = entryKey.toLowerCase();
			if (e === key) return false;
			if (slot.classId != null && (e === slot.classId.toLowerCase() || e === `${slot.classId}|${base}`.toLowerCase())) return false;
			if (!/waveshell/iu.test(slot.path) && e === slot.path.toLowerCase()) return false;
			return true;
		}),
	);
	const strikesCleared = Object.keys(strikes).length !== Object.keys(current.vst3CrashStrikes ?? {}).length;
	if (kept.length === current.vst3Blacklist.length && !strikesCleared) return {profile: current, cleared: false};
	const profile: StudioProfile = {...current, vst3Blacklist: kept, vst3CrashStrikes: strikes};
	if (configured != null) saveStudioProfile(configured.base, profile);
	cachedProfile = profile;
	studioEngine.configure(profile);
	logger.info('Cleared blacklist entry for editor retry', {slotId});
	return {profile, cleared: true};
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
		// Notifications OFF stops delivery too, not only auto-login
		// (cachedProfile is refreshed on every profile save/load).
		if (cachedProfile?.discord.notificationsEnabled === false) return;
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
		const migrated = migrateStudioProfile(raw);
		// Blacklist clears happen main-side (editor retry) and in the
		// picker draft; a stale renderer profile must not resurrect a
		// cleared entry on its next save. Intersection keeps a clear
		// from either side and drops entries only one side still has.
		const onDisk = (() => { try { return loadStudioProfile(dataBase()).profile; } catch { return null; } })();
		const profile = onDisk == null ? migrated : {
			...migrated,
			vst3Blacklist: migrated.vst3Blacklist.filter((entry) =>
				onDisk.vst3Blacklist.some((kept) => kept.toLowerCase() === entry.toLowerCase())),
		};
		const problems = [
			...validateRouting(profile).map((problem) => problem.message),
			...validateDawShareConfig(profile.dawShare, process.platform).map((problem) => problem.message),
		];
		saveStudioProfile(dataBase(), profile);
		cachedProfile = profile;
		studioEngine.configure(profile);
		syncAudioShareActivity(profile);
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
	// WaveShell scans that outlive the catalog wait (vendor popup):
	// the process is never killed for waiting on the user; it keeps
	// running in the background and its result lands in the cache.
	const pendingScans = new Map<string, Promise<Array<DiscoveredPlugin & {scanError?: string; blacklistCandidate?: boolean}>>>();
	ipcMain.handle(STUDIO_IPC_CHANNELS.scanVst3, async (_event, extraFolders: unknown, forceRescan?: unknown) => {
		const force = forceRescan === true;
		const folders = [
			...standardVst3Folders(),
			...(Array.isArray(extraFolders)
				? extraFolders.filter((folder): folder is string => typeof folder === 'string' && folder.length > 0)
					.map((folder) => path.resolve(folder))
				: []),
		];
		// One entry per module file here; a WaveShell module expands to
		// one entry per contained Waves plugin after the engine scan.
		const modules = scanVst3Folders(folders);
		const byModule = new Map<string, DiscoveredPlugin>();
		const moduleEntries = new Map<string, Array<DiscoveredPlugin>>();
		for (const plugin of modules) {
			if (!byModule.has(plugin.path)) byModule.set(plugin.path, plugin);
			const entries = moduleEntries.get(plugin.path) ?? [];
			entries.push(plugin);
			moduleEntries.set(plugin.path, entries);
		}
		const found = [...byModule.values()];
		const binary = locateStudioEngineBinary();
		if (binary == null) {
			// Folder/moduleinfo fallback. A WaveShell without moduleinfo
			// would be a single generic entry with no classId and no
			// error, which the picker hides: attach the reason so the
			// shell stays visible with a retry path instead.
			return modules.map((plugin) =>
				isWaveShellModule(plugin.path) && plugin.classId == null
					? withAuthorizationInfo({...plugin, isWaveShell: true, scanError: '音声エンジンが見つからないためWaveShell内の個別プラグインを列挙できません。再スキャンしてください。', blacklistCandidate: false})
					: withAuthorizationInfo(plugin),
			);
		}
		// Throwaway-process scan per module: a crashing module cannot
		// take down the app; crash/timeout marks a blacklist candidate
		// for that module entry only.
		type ScannedPlugin = DiscoveredPlugin & {scanError?: string; blacklistCandidate?: boolean};
		// Scan cache (path+size+mtime): unchanged modules never
		// re-run the throwaway scan process; a changed module
		// (including a WaveShell update) rescans exactly once.
		// Parallelism is bounded so a large plugin folder cannot
		// saturate a low-spec machine.
		let scanCache = force ? emptyVst3ScanCache() : loadVst3ScanCache(dataBase());
		// Coalesce cache persistence: each finished module used to
		// reload + rewrite the whole cache file (O(n²) on a large
		// folder). Update memory immediately, write once after a
		// short quiet period; the catalog end also saves.
		let scanCacheSaveTimer: ReturnType<typeof setTimeout> | null = null;
		const scheduleScanCacheSave = (): void => {
			if (scanCacheSaveTimer != null) return;
			scanCacheSaveTimer = setTimeout(() => {
				scanCacheSaveTimer = null;
				// Merge entries a concurrent scan persisted meanwhile
				// (force-rescan intentionally discards the old cache).
				const merged = force
					? scanCache
					: {version: 3 as const, entries: {...loadVst3ScanCache(dataBase()).entries, ...scanCache.entries}};
				saveVst3ScanCache(dataBase(), merged);
			}, 500);
			scanCacheSaveTimer.unref?.();
		};
		const runScan = (plugin: DiscoveredPlugin, fingerprint: ReturnType<typeof vst3ModuleFingerprint>): Promise<Array<ScannedPlugin>> =>
			new Promise<Array<ScannedPlugin>>((resolve) => {
				const isShell = isWaveShellModule(plugin.path);
				// WaveShell: do not hide the scan process window and do
				// not time out the user. First run may show the vendor
				// plug-ins-folder / licence dialog; hidden or killed,
				// no Waves plugin is ever listed. The engine detaches
				// its console in scan mode, so no console remains.
				const startedAt = Date.now();
				execFile(binary, ['scan', plugin.path], {timeout: 0, maxBuffer: 16 * 1024 * 1024, windowsHide: false}, (error, stdout) => {
					let result: Array<ScannedPlugin>;
					const parsed = parseVst3ScanOutput(stdout);
					const diag = parsed?.diagnostics;
					const diagText = `shell=${plugin.path}; countClasses=${String(diag?.countClasses ?? '不明')}; audioModule=${String(diag?.audioModuleCount ?? '不明')}; enumerated=${String(diag?.enumeratedClasses ?? parsed?.classes?.length ?? 0)}; method=${String(diag?.enumerationMethod ?? 'factory enumerate')}; hostContext=${String(diag?.hostContext ?? '不明')}; cache=${force ? 'force-rescan(old discarded)' : 'miss'}; scan=${error ? 'failed/timeout' : 'success'} ${Date.now() - startedAt}ms; failedStage=${String(diag?.failedStage || (error ? 'scan-process' : 'none'))}${error ? `; error=${error.message}` : ''}`;
					logger.info('VST3 scan diagnostics', {path: plugin.path, diagnostics: diag ?? null, diagText});
					if (parsed != null && (parsed.classes?.length ?? 0) > 0) {
						result = expandScannedPluginClasses(plugin, parsed.classes);
						if (result.length === 1 && result[0]?.classId == null) {
							result = [withAuthorizationInfo({...result[0], scanError: 'このモジュールからオーディオプラグインを列挙できませんでした。再スキャンしてください。', blacklistCandidate: false})];
						}
					} else if (isShell && parsed != null && parsed.error == null) {
						// Zero classes from the gateway shell: likely
						// unlicensed, not a broken module.
						result = [withAuthorizationInfo({...plugin, isWaveShell: true, scanError: 'WaveShellがプラグインを1件も返しませんでした（zero classes）。ライセンス有効な場合はホスト側列挙の問題です。診断を確認してください。', blacklistCandidate: false})];
					} else {
						// Keep every moduleinfo-expanded class visible
						// with the scan error; collapsing to one entry
						// hides the module's other plug-ins.
						const entries = moduleEntries.get(plugin.path) ?? [plugin];
						result = entries.map((entry) => withAuthorizationInfo({
							...entry,
							isWaveShell: isShell || entry.isWaveShell,
							scanError: parsed?.error ?? (error != null ? error.message : 'scan failed'),
							blacklistCandidate: false /* scan failure never blacklists */,
						}));
					}
					result = result.map((entry) => ({...entry, scanDiagnostics: diagText}));
					// Cache successes only; errors retry next scan. A
					// background shell scan that finishes after the
					// catalog returned still lands in the cache file.
					if (fingerprint != null && result.length > 0 && result.every((entry) => entry.scanError == null && entry.classId != null)) {
						scanCache = storeVst3ScanCache(scanCache, plugin.path, fingerprint, result);
						scheduleScanCacheSave();
					}
					resolve(result);
				});
			});
		const scanOne = async (plugin: DiscoveredPlugin): Promise<Array<ScannedPlugin>> => {
			const fingerprint = vst3ModuleFingerprint(plugin.path);
			const cached = force ? null : lookupVst3ScanCache(scanCache, plugin.path, fingerprint);
			// Old shell-only / incomplete cache is discarded, never served.
			const shellOnlyCache = cached != null && isWaveShellModule(plugin.path) && cached.plugins.length <= 1;
			if (!shellOnlyCache && cached != null && cached.plugins.length > 0 && cached.plugins.every((entry) => entry.scanError == null && entry.classId != null)) return cached.plugins.map((entry) => ({...entry, scanDiagnostics: `shell=${plugin.path}; cache=hit; entries=${cached.plugins.length}; scan=not-run(cached)`}));
			// Popup wait is indefinite for the process, bounded for the
			// catalog: after 25s the module shows as 認証待ち and the scan
			// continues in the background (no duplicate spawn). This
			// applies to every vendor, not only WaveShell: a hidden or
			// killed first-run/licence dialog makes authorized plugins
			// vanish from the catalog.
			let pending = pendingScans.get(plugin.path);
			if (pending == null) {
				pending = runScan(plugin, fingerprint).finally(() => pendingScans.delete(plugin.path));
				pendingScans.set(plugin.path, pending);
			}
			const waited = await Promise.race([
				pending,
				new Promise<null>((resolve) => setTimeout(() => resolve(null), 25000)),
			]);
			if (waited != null) return waited;
			return [withAuthorizationInfo({...plugin, isWaveShell: isWaveShellModule(plugin.path), scanError: 'popup-pending: プラグインスキャン継続中。ポップアップが表示されている場合は完了し、しばらくして再スキャンしてください。', blacklistCandidate: false, scanDiagnostics: `shell=${plugin.path}; cache=${force ? 'force-rescan' : 'miss'}; scan=catalog-timeout-25s(background continues); failedStage=catalog-wait`})];
		};
		const scanned: Array<Array<ScannedPlugin>> = [];
		// WaveShell first: it is the slowest scan and the one users
		// wait for; starting it last behind dozens of small modules
		// (and their failures) delays every Waves entry.
		const queue = [...found].sort((a, b) => Number(isWaveShellModule(b.path)) - Number(isWaveShellModule(a.path)));
		await Promise.all(
			Array.from({length: Math.min(4, queue.length)}, async () => {
				for (;;) {
					const plugin = queue.shift();
					if (plugin == null) return;
					scanned.push(await scanOne(plugin));
				}
			}),
		);
		saveVst3ScanCache(dataBase(), scanCache);
		const seen = new Set<string>();
		const hints = [
			...(fs.existsSync('C:\\Program Files\\Waves\\Waves Central\\Waves Central.exe') || fs.existsSync('/Applications/Waves Central.app') ? ['Waves Central 検出'] : []),
			...(fs.existsSync('C:\\Program Files\\iLok License Manager\\iLok License Manager.exe') || fs.existsSync('/Applications/iLok License Manager.app') ? ['iLok License Manager 検出'] : []),
		];
		const catalog = scanned.flat();
		// A renamed WaveShell / moved plug-in folder must not strand
		// saved slots: re-point them by classId to the scanned path.
		try {
			const current = currentProfile();
			let changed = false;
			const slots = current.voiceFx.vst3Slots.map((slot) => {
				if (slot.classId == null || slot.path === '') return slot;
				const match = catalog.find((plugin) => plugin.classId != null && plugin.classId.toLowerCase() === slot.classId!.toLowerCase());
				if (match == null || match.path === slot.path) return slot;
				changed = true;
				return {...slot, path: match.path};
			});
			if (changed) {
				const updated = {...current, voiceFx: {...current.voiceFx, vst3Slots: slots}};
				saveStudioProfile(dataBase(), updated);
				cachedProfile = updated;
				studioEngine.configure(updated);
			}
		} catch { /* re-resolution is best-effort */ }
		// Blacklist read once for the whole catalog (this used to load
		// + migrate the profile once per plug-in — hundreds of times
		// with WaveShell expanded).
		const blacklistKeys = new Set(
			(() => { try { return currentProfile().vst3Blacklist ?? []; } catch { return []; } })()
				.map((entry) => entry.toLowerCase()),
		);
		return catalog
			.filter((plugin) => {
				const key = `${plugin.path}|${plugin.classId ?? plugin.name}`;
				if (seen.has(key)) return false;
				seen.add(key);
				return true;
			})
			.map((plugin) => {
				const base = plugin.path.split(/[\\/]/).pop()?.toLowerCase() ?? '';
				const hidden = plugin.classId == null ? 0
					: Number(blacklistKeys.has(plugin.classId.toLowerCase()))
						+ Number(blacklistKeys.has(`${plugin.classId}|${base}`.toLowerCase()));
				const withDiag = plugin.isWaveShell ? {...plugin, scanDiagnostics: `${plugin.scanDiagnostics ?? `shell=${plugin.path}`}; blacklistMatching=${hidden} (not hidden, retryable)`} : plugin;
				return withDiag.authorization ? {...withDiag, authorization: {...withDiag.authorization, checkedAt: new Date().toISOString(), method: 'enumeration/instantiation', hints}} : withDiag;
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
	const tokenName = (): string => currentProfile().discord.tokenSecretName;
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordStatus, () => {
		// One profile read + one secret decrypt per status call
		// (previously three profile loads and two secret reads).
		const profile = currentProfile();
		const name = profile.discord.tokenSecretName;
		return {
		hasToken: hasStudioSecret(dataBase(), name),
		decryptable: getStudioSecret(dataBase(), name) != null,
		notificationsEnabled: profile.discord.notificationsEnabled !== false,
		// Fixed invisible presence, app-running only. Not settings.
		presence: 'invisible' as const,
		onlineOnlyWhileAppRuns: true,
		state: getDiscordBotState(),
		};
	});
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
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordOverview, async (_event, guildId: unknown, full?: unknown) =>
		getDiscordGuildOverview(guildId, full === true),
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
		const profile = {...current, vst3Blacklist: [], vst3CrashStrikes: {}};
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
		const {profile, cleared} = clearBlacklistForSlot(raw);
		const result = studioEngine.openEditor(raw, profile);
		return cleared && result.ok
			? {...result, note: 'ブラックリストを解除してエディタを再試行しました。'}
			: result;
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.closeEditor, (_event, raw: unknown) =>
		typeof raw === 'string' && raw ? studioEngine.closeEditor(raw) : {ok: false, error: 'スロットIDが指定されていません。'});
	ipcMain.handle(STUDIO_IPC_CHANNELS.focusEditor, (_event, raw: unknown) => {
		if (typeof raw !== 'string' || !raw) return {ok: false, error: 'スロットIDが指定されていません。'};
		const {profile, cleared} = clearBlacklistForSlot(raw);
		const result = studioEngine.focusEditor(raw, profile);
		return cleared && result.ok
			? {...result, note: 'ブラックリストを解除してエディタを再試行しました。'}
			: result;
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
	// Input enumeration spawns the engine; settings + every mixer
	// strip I/O menu ask for it. Dedupe concurrent calls and reuse a
	// 2 s result (devices/apps do not change faster than a menu open;
	// reopening after 2 s re-enumerates, so nothing goes stale).
	let shareInputsCache: {at: number; value: unknown} | null = null;
	let shareInputsInFlight: Promise<unknown> | null = null;
	ipcMain.handle(STUDIO_IPC_CHANNELS.listShareInputs, async () => {
		if (shareInputsCache != null && Date.now() - shareInputsCache.at < 2000) return shareInputsCache.value;
		if (shareInputsInFlight != null) return shareInputsInFlight;
		shareInputsInFlight = (async () => {
		const empty = {capture: [] as Array<ShareInput>, render: [] as Array<ShareInput>, processes: [] as Array<ShareInput>, error: null as string | null};
		const binary = locateStudioEngineBinary();
		if (binary == null) {
			return {...empty, error: '音声エンジンが見つからないため出力・アプリを列挙できません。入力デバイスのみ表示します。'};
		}
		const raw = await new Promise<string>((resolve) => {
			// GUI-subsystem engine: no console to hide, and windowsHide
			// would SW_HIDE any vendor popup this process might show.
			execFile(binary, ['list-audio'], {timeout: 15000, windowsHide: false, maxBuffer: 4 * 1024 * 1024}, (_error, stdout) =>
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
		})().then((value) => {
			shareInputsCache = {at: Date.now(), value};
			return value;
		}).finally(() => {
			shareInputsInFlight = null;
		});
		return shareInputsInFlight;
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
	// Startup does NOT auto-open studio settings (2026-12-14 speed
	// pass): rendering the settings tab + its profile/input/machine
	// loads on every launch taxed startup for a surface the user did
	// not ask for. Settings open on explicit action (openWindow IPC,
	// settings UI, shortcut). Re-launching only focuses the existing
	// window, per the portable spec.
	app.on('second-instance', () => {
		const main = BrowserWindow.getAllWindows().find((win) => !win.isDestroyed());
		if (main == null) return;
		if (main.isMinimized()) main.restore();
		main.show();
		main.focus();
	});
	logger.info('Studio IPC handlers registered', {portable: isPortableMode()});
}
