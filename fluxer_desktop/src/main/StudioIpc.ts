// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import {createChildLogger} from '@electron/common/Logger';
import {getConfiguredUserDataPaths, isPortableMode} from '@electron/common/UserDataPath';
import {localMonitorPlaybackEnabled, validateRouting} from '@electron/studio/Mixer';
import {isDiscordVoiceSendGateOpen, isPluginGateOpen, isRoutingGateOpen} from '@electron/studio/Gate';
import {fixedTrackRoutedToMaster, projectRuntimeProfile} from '@electron/studio/RuntimeProfile';
import {applyProfilePatch, initializeAudioShareForSession, legacyProfileHints, loadStudioProfile, migrateStudioProfile, saveStudioProfile, type ProfileLoadResult} from '@electron/studio/ProfileStore';
import {DeferredProfileSave} from '@electron/studio/DeferredProfileSave';
import {discordInviteUrl, isPlausibleApplicationId, isPlausibleBotToken} from '@electron/studio/DiscordSetup';
import {
	expandScannedPluginClasses,
	isWaveShellModule,
	parseVst3ScanOutput,
	emptyVst3ScanCache,
	loadVst3ScanCache,
	mergeVst3ScanCaches,
	saveVst3ScanCache,
	scanVst3FoldersAsync,
	shouldRestartPendingVst3Scan,
	standardVst3Folders,
	storeVst3ScanCache,
	VST3_SCAN_HARD_TIMEOUT_MS,
	VST3_SCAN_RESTARTED_ERROR,
	VST3_SCAN_TIMEOUT_ERROR,
	vst3ScanTreeKillCommand,
	vst3BlacklistKey,
	vst3CatalogDecision,
	vst3ModuleFingerprint,
	vst3RepointedPath,
	withAuthorizationInfo,
	type DiscoveredPlugin,
} from '@electron/studio/Vst3Host';
import {
	AutoTierController,
	lowSpecHooks,
	resolveQualityTier,
	type MachineSpec,
	type QualityTier,
} from '@electron/studio/QualityTier';
import {
	captureShareInput,
	isLikelyDawProcessName,
	processLoopbackShareInput,
	rankShareInputEndpoints,
	renderLoopbackShareInput,
	type ShareInput,
	type WindowsCaptureEndpoint,
} from '@electron/studio/WindowsAudio';
import {clearStudioSecret, getStudioSecret, hasStudioSecret, setStudioSecret} from '@electron/main/StudioSecrets';
import {selectScreenRegion} from '@electron/main/RegionSelectOverlay';
import {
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
	markDiscordNotificationsRead,
	clearDiscordNotificationLedger,
	loginDiscordBot,
	pushDiscordPcm,
	flushDiscordShareBacklog,
	scaleDiscordSendPcm,
	setDiscordMessageActivitySink,
	setDiscordNotificationSink,
	setDiscordNotificationsEnabled,
	setDiscordReceivePcmSink,
	noteDiscordReceivePlaybackReport,
	setDiscordVoiceStateSink,
	validateDiscordToken,
	sendDiscordMessage,
	setDiscordSending,
	pauseDiscordSendingForGate,
	pauseDiscordSendingForGateAckFailure,
	resumeDiscordSendingIfIntent,
	setDiscordSendRetryGuard,
} from '@electron/main/DiscordBotAdapter';
import {audioShareEffectiveEnabled, audioShareProofProvenState, locateStudioEngineBinary, mergePluginStateIntoProfile, StudioEngine, suppressionMaterialKeyOf} from '@electron/main/StudioEngine';
import {execFile, type ExecFileOptionsWithStringEncoding} from 'node:child_process';
import * as os from 'node:os';
import {ActivityAggregator, IDLE_ACTIVITY, PowerManager, ScreenReportLease, type ActivityReport, type ActivityState} from '@electron/studio/Activity';
import {forgetKindOwnedCreditLanes, PCM_CREDIT_EXPIRY_MS, PcmCreditGate} from '@electron/studio/PcmCreditGate';
import {PcmTargetClaim, ShareOnlyVoiceClaim, type PcmHubDestinations, type PcmTargetClaimKind, type PcmTargetClaimResult, type PcmTargetClaimStatus} from '@electron/studio/PcmTargetClaim';
import {executePcmClaimRecovery, normalizePcmAckOutcome, PcmConsumerLease, type PcmExplicitOperation, type PcmKindActivity, type PcmLeaseEvent} from '@electron/studio/PcmConsumerLease';
import {Bus2ShareGate, DiscordSendTapCounters, EventLoopStallCounters, scopedFirstZeroHops} from '@electron/studio/PcmChainDiagnostics';
import {DiscordPcmDeferredQueue, handleDeferredDiscordPcmFrame, type DiscordPcmFrameDeps} from '@electron/studio/DiscordPcmDeferredQueue';
import type {StudioPcmRoutingSnapshot} from '@fluxer/desktop_ipc/src/StudioPcmRoutingContract';
import type {MasterPcmStamp} from '@electron/studio/MasterPcmStamp';
import {
	allInsertSlots, defaultStudioProfile, FIXED_STUDIO_SETTINGS, isBuiltinSlot, type StudioProfile} from '@electron/studio/Types';
import {app, BrowserWindow, ipcMain, powerMonitor} from 'electron';

const logger = createChildLogger('StudioIpc');

/**
 * IPC surface for the studio feature set (mixer/routing, Voice FX,
 * mixer inputs, Discord configuration). The profile lives in the
 * configured data directory — the portable folder in portable mode — and
 * every save is validated before it touches disk. Audio itself never
 * crosses this boundary; it stays in the realtime paths.
 */
export const STUDIO_IPC_CHANNELS = Object.freeze({
	getProfile: 'fluxer-studio:get-profile',
	saveProfile: 'fluxer-studio:save-profile',
	updateProfile: 'fluxer-studio:update-profile',
	scanVst3: 'fluxer-studio:scan-vst3',
	discordStatus: 'fluxer-studio:discord-status',
	discordSetToken: 'fluxer-studio:discord-set-token',
	discordClearToken: 'fluxer-studio:discord-clear-token',
	discordInviteUrl: 'fluxer-studio:discord-invite-url',
	discordDisconnect: 'fluxer-studio:discord-disconnect',
	discordLogin: 'fluxer-studio:discord-login',
	discordState: 'fluxer-studio:discord-state',
	discordDebugState: 'fluxer-studio:discord-debug-state',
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
	discordReceivePlayback: 'fluxer-studio:discord-receive-playback',
	discordValidate: 'fluxer-studio:discord-validate',
	discordNotifications: 'fluxer-studio:discord-notifications',
	discordNotificationsMarkRead: 'fluxer-studio:discord-notifications-mark-read',
	updateActivity: 'fluxer-studio:update-activity',
	recoverPcmClaim: 'fluxer-studio:recover-pcm-claim',
	powerPlan: 'fluxer-studio:power-plan',
	clearBlacklist: 'fluxer-studio:clear-blacklist',
	clearBlacklistEntry: 'fluxer-studio:clear-blacklist-entry',
	engineStatus: 'fluxer-studio:engine-status',
	openEditor: 'fluxer-studio:open-editor',
	closeEditor: 'fluxer-studio:close-editor',
	bridgeState: 'fluxer-studio:bridge-state',
	machineInfo: 'fluxer-studio:machine-info',
	listShareInputs: 'fluxer-studio:list-share-inputs',
	selectScreenRegion: 'fluxer-studio:select-screen-region',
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
	/**
	 * Pressure CPU percent for auto-tier: max(whole-system CPU,
	 * normalized app-tree CPU). Main-process-only sampling missed
	 * renderer/GPU/engine/plugin load and other apps entirely.
	 */
	cpuPercent: number;
	systemCpuPercent: number;
	appTreeCpuPercent: number;
	mainCpuPercent: number;
	/** 0..1, 1 - free/total system memory. */
	memoryPressure01: number;
	rssMB: number;
}

const GIB = 1024 * 1024 * 1024;
const round1 = (value: number): number => Math.round(value * 10) / 10;

/**
 * Generic capture-selection problems surfaced on save: a virtual
 * device is unsupported wherever it is selected (mixer input strip
 * or the designated audio-share output), and a process-loopback
 * selection without a target process can never capture. The
 * assignment itself is kept; these are warnings for the UI.
 */
function captureSelectionProblems(profile: StudioProfile): Array<string> {
	const problems: Array<string> = [];
	const check = (label: string, inputKind: string | undefined, targetProcessId: number | null | undefined): void => {
		if (inputKind === 'virtual-device') {
			problems.push(
				`${label}は仮想デバイスのため非対応です。IFループバック入力ペアかアプリ出力（プロセスループバック）を選んでください。`,
			);
		}
		if (inputKind === 'wasapi-process-loopback' && targetProcessId == null) {
			problems.push(`${label}はプロセスループバックですが対象アプリが未選択です。`);
		}
	};
	// Only the displayed additional input can sound; hidden
	// saved inputs must not surface as current faults.
	for (const source of isRoutingGateOpen() ? projectRuntimeProfile(profile).sources : []) {
		if (source.kind !== 'mixer-input' || !source.enabled) continue;
		check(`入力「${source.name}」`, source.inputKind, source.targetProcessId);
	}
	const output = profile.settings.audioShareOutput;
	if (profile.settings.audioShareEnabled === true && output != null) {
		check(
			`音声共有の出力「${output.name}」`,
			output.group === 'process-loopback' ? 'wasapi-process-loopback' : output.inputKind,
			output.targetProcessId,
		);
	}
	return problems;
}

let machineInfoCache: Promise<StudioMachineInfo> | null = null;
/**
 * Runtime-only low-spec state: machine detection and the current
 * tier reason live here, never in the profile (a portable folder
 * moved to another PC re-detects instead of reusing stale facts).
 * A legacy profile's stored detection only seeds this until the
 * first real detection of the current PC lands.
 */
let detectedMachine: MachineSpec | null = null;
let currentTierReason = '';
/** Legacy screenShareAppAudio awaiting the share picker (runtime). */
let pendingLegacyScreenShareAppAudio: boolean | undefined;
let legacyScreenShareAppAudioConsumed = false;

function noteLegacyHints(hints: Pick<ProfileLoadResult, 'legacyScreenShareAppAudio' | 'legacyMachineDetection'>): void {
	if (detectedMachine == null && hints.legacyMachineDetection != null) {
		detectedMachine = hints.legacyMachineDetection;
		studioEngine.setMachineSpec(detectedMachine);
	}
	if (!legacyScreenShareAppAudioConsumed && typeof hints.legacyScreenShareAppAudio === 'boolean') {
		pendingLegacyScreenShareAppAudio = hints.legacyScreenShareAppAudio;
	}
}

async function machineInfo(): Promise<StudioMachineInfo> {
	// Hardware identity is static for the session; only free RAM moves.
	// Cache the GPU probe instead of re-running it per settings open.
	if (machineInfoCache == null) machineInfoCache = detectMachineInfo();
	const info = await machineInfoCache;
	if (info.cores > 0 && info.totalRamGB > 0) {
		const spec: MachineSpec = {
			cores: info.cores,
			totalRamGB: info.totalRamGB,
			gpuName: info.gpuName,
			hwEncoder: info.hwEncoder,
		};
		const changed = JSON.stringify(spec) !== JSON.stringify(detectedMachine);
		detectedMachine = spec;
		studioEngine.setMachineSpec(spec);
		if (changed) broadcastBridgeState();
	}
	return {...info, freeRamGB: round1(os.freemem() / GIB)};
}

/** Detect the current PC once in the background (auto tier). */
function ensureMachineDetection(): void {
	void machineInfo().catch(() => {
		// Detection failure leaves the conservative low tier.
	});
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

let lastCpuTimes: {idle: number; total: number} | null = null;
let machineLoadCache: {at: number; load: StudioMachineLoad} | null = null;

function machineLoad(): StudioMachineLoad {
	// CPU percentages are deltas since the previous sample; the 1 s
	// power-plan poll and the 2 s auto-tier sampler would otherwise
	// skew each other. One shared sample per ~900 ms.
	const now = Date.now();
	if (machineLoadCache != null && now - machineLoadCache.at < 900) return machineLoadCache.load;
	try {
		const mainCpuPercent = Math.max(0, round1(process.getCPUUsage().percentCPUUsage));
		// Whole-system CPU from os.cpus() time deltas.
		let idle = 0;
		let totalTime = 0;
		for (const cpu of os.cpus()) {
			idle += cpu.times.idle;
			totalTime += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq;
		}
		let systemCpuPercent = 0;
		if (lastCpuTimes != null && totalTime > lastCpuTimes.total) {
			const idleDelta = idle - lastCpuTimes.idle;
			const totalDelta = totalTime - lastCpuTimes.total;
			systemCpuPercent = Math.max(0, Math.min(100, round1((1 - idleDelta / totalDelta) * 100)));
		}
		lastCpuTimes = {idle, total: totalTime};
		// App-tree CPU: every Electron process (renderer, GPU,
		// utility/engine helpers), normalized by core count.
		const cores = Math.max(1, os.cpus().length);
		let appTreeCpuPercent = mainCpuPercent;
		try {
			const tree = app
				.getAppMetrics()
				.reduce((sum, metric) => sum + (metric.cpu?.percentCPUUsage ?? 0), 0);
			appTreeCpuPercent = Math.max(0, Math.min(100, round1(tree / cores)));
		} catch {
			// Metrics unavailable: main-process value is the floor.
		}
		const total = os.totalmem();
		const memoryPressure01 =
			total > 0 ? Math.min(1, Math.max(0, Math.round((1 - os.freemem() / total) * 1000) / 1000)) : 0;
		const load: StudioMachineLoad = {
			cpuPercent: Math.max(systemCpuPercent, appTreeCpuPercent),
			systemCpuPercent,
			appTreeCpuPercent,
			mainCpuPercent,
			memoryPressure01,
			rssMB: round1(process.memoryUsage().rss / (1024 * 1024)),
		};
		machineLoadCache = {at: now, load};
		return load;
	} catch {
		return {cpuPercent: 0, systemCpuPercent: 0, appTreeCpuPercent: 0, mainCpuPercent: 0, memoryPressure01: 0, rssMB: 0};
	}
}

/**
 * Main-process debug evidence for the 音声デバッグ copy (.95:
 * main forwards every PCM frame and runs the Discord receive
 * tick, yet no counter watched main itself, its load, or which
 * main session a long-term log entry came from). Counting
 * only, read by engineStatus alone: a 100 ms unref timer
 * (main already wakes per PCM frame in a call), suspend/resume
 * counts so a sleep is not read as a stall, and the process
 * start stamp as session identity without an id. The machine
 * load is the EXISTING sampler's cache with its age, never a
 * fresh sample here: process.getCPUUsage deltas belong to the
 * auto-tier sampler and a debug read must not steal its window.
 */
const MAIN_STARTED_AT_MS = Math.round(Date.now() - process.uptime() * 1000);
const MAIN_LOOP_SAMPLE_MS = 100;
const mainLoopStalls = new EventLoopStallCounters();
let mainLoopTimer: NodeJS.Timeout | null = null;
let mainSuspends = 0;
let mainResumes = 0;
let mainLastSuspendAtMs: number | null = null;
let mainLastResumeAtMs: number | null = null;

function ensureMainLoopDebug(): void {
	if (mainLoopTimer != null) return;
	let expectedMonoMs = performance.now() + MAIN_LOOP_SAMPLE_MS;
	mainLoopTimer = setInterval(() => {
		const nowMonoMs = performance.now();
		mainLoopStalls.note(nowMonoMs - expectedMonoMs, Date.now());
		expectedMonoMs = nowMonoMs + MAIN_LOOP_SAMPLE_MS;
	}, MAIN_LOOP_SAMPLE_MS);
	mainLoopTimer.unref?.();
	try {
		powerMonitor.on('suspend', () => {
			mainSuspends += 1;
			mainLastSuspendAtMs = Date.now();
		});
		powerMonitor.on('resume', () => {
			mainResumes += 1;
			mainLastResumeAtMs = Date.now();
		});
	} catch {
		// No power monitor on this platform: counts stay 0 and
		// the stall positions still stand on their own.
	}
}

function mainProcessDebug(): Record<string, unknown> {
	const memory = process.memoryUsage();
	const mb = (bytes: number): number => round1(bytes / (1024 * 1024));
	return {
		mainStartedAtMs: MAIN_STARTED_AT_MS,
		mainUptimeMs: Math.round(process.uptime() * 1000),
		eventLoop: mainLoopStalls.snapshot(MAIN_LOOP_SAMPLE_MS),
		suspends: mainSuspends,
		resumes: mainResumes,
		lastSuspendAtMs: mainLastSuspendAtMs,
		lastResumeAtMs: mainLastResumeAtMs,
		// Cached auto-tier load sample + age (null until the
		// sampler first runs); memory is read fresh, it has no
		// delta window to steal.
		machineLoad: machineLoadCache?.load ?? null,
		machineLoadAgeMs: machineLoadCache == null ? null : Math.max(0, Date.now() - machineLoadCache.at),
		memoryRssMb: mb(memory.rss),
		memoryHeapUsedMb: mb(memory.heapUsed),
		memoryHeapTotalMb: mb(memory.heapTotal),
		memoryExternalMb: mb(memory.external),
		systemMemoryTotalMb: Math.round(os.totalmem() / (1024 * 1024)),
		systemMemoryFreeMb: Math.round(os.freemem() / (1024 * 1024)),
		cpuCores: os.cpus().length,
	};
}

let registered = false;
let lastEncodeOverload = false;
const powerManager = new PowerManager();
const activityAggregator = new ActivityAggregator();
// Gate-report ordering is owned by main StudioEngine's
// monotonic wait token, never by renderer gateSeq: that seq
// restarts at 1 on renderer reload and differs per window,
// so comparing it here wedged every post-reload report as
// "superseded" behind the pre-reload high-water mark.
let lastActivity: ActivityState = IDLE_ACTIVITY;

/**
 * Apply an activity report from one surface (voice connection, mixer,
 * settings, screen share, Discord) and drive the engine. Transitions
 * are logged with their owners so "engine stopped in a call" is
 * diagnosable from the log/status instead of silent. Never throws:
 * a profile that cannot be loaded yet falls back to the cached or
 * default profile so joining a call still starts the engine.
 */
let lastAppliedActivityProfile: StudioProfile | null = null;

function applyActivityReport(reportInput: ActivityReport, profile?: StudioProfile, windowId: number | null = null): ActivityState {
	// Gate < 4: Discord voice send is hidden/unwired. Stale bot
	// state and direct IPC reports cannot
	// turn it on in the aggregated activity.
	const report: ActivityReport = isDiscordVoiceSendGateOpen()
		? reportInput
		: {...reportInput, discordSending: false};
	if (typeof report.encodeOverload === 'boolean') lastEncodeOverload = report.encodeOverload;
	if (report.source === 'screen' && report.liveSharing === false) lastEncodeOverload = false;
	const previous = lastActivity;
	lastActivity = activityAggregator.update(report, windowId);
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
				configured != null ? latestProfile(configured.base) : defaultStudioProfile();
			cachedProfile = effectiveProfile;
		} catch (error) {
			logger.warn('Studio profile unavailable for activity; using defaults', {
				message: error instanceof Error ? error.message : String(error),
			});
			effectiveProfile = defaultStudioProfile();
		}
	}
	// Duplicate report (same aggregated flags, same immutable
	// profile): engine configure/activity and the bridge broadcast
	// would all dedupe, but only after stringifying the profile and
	// bridge state. Surfaces re-report on polls/visibility echoes.
	// Exception: a live call/share whose engine is NOT running is
	// exactly the renderer's 1 s self-recovery re-report; deduping
	// it away meant recovery ticked forever without re-driving the
	// one hop that was actually dead (engine spawn/activity).
	const engineNeedsRedrive =
		(lastActivity.inCall || lastActivity.liveSharing) && !studioEngine.isRunning();
	// Explicit self-recovery re-drive: PCM absent/stale in a
	// live call while main/engine dedupe says inCall already
	// applied. Replaying the deduped intent cannot heal a
	// desynced engine activity; force re-apply + re-send.
	const forceRedrive =
		report.forceActivityRedrive === true && report.source === 'voice' && lastActivity.inCall;
	if (!changed && effectiveProfile === lastAppliedActivityProfile && !engineNeedsRedrive && !forceRedrive) {
		return lastActivity;
	}
	if (engineNeedsRedrive || forceRedrive) {
		logger.warn('Studio activity re-report re-driving engine during live call/share', {
			activity: lastActivity,
			forceRedrive,
		});
	}
	lastAppliedActivityProfile = effectiveProfile;
	studioEngine.setActivity(lastActivity, effectiveProfile, forceRedrive);
	ensureAutoTierSampler();
	broadcastBridgeState();
	return lastActivity;
}
/** Screen suppression report lease (single owner in main):
 * renderer owner re-reports periodically, reports are bound
 * to the reporting window, and expiry/destruction clears
 * the screen contribution with named counters. */
const screenReportLease = new ScreenReportLease();
const screenLeaseBoundWindows = new Set<number>();
function clearScreenReportContribution(reason: string): void {
	logger.warn('Studio screen report cleared', {reason});
	const destinationsBeforeClear = pcmTargetClaim.destinations();
	const shareOnlyReleased = shareOnlyVoiceClaim.noteShareEnded();
	if (shareOnlyReleased != null && !lastActivity.inCall) {
		// C-4: go through the release helper, never a raw
		// claim release: the raw path bypassed lane forget,
		// so up to PCM_CREDIT_QUEUE_FRAMES (4) queued frames
		// per displaced lane could stale-flush on the next
		// ack / re-claim after the share episode ended.
		releasePcmTargetClaim('voice', shareOnlyReleased);
	}
	// The screen episode is over even when the voice claim
	// stays for a live call: queued direct-share (bus 2)
	// frames are stale screen audio and must not flush into
	// the next episode (max 4 queued, counted by the gate).
	// Bus 1 Master / bus 252 lanes of a continuing call are
	// untouched.
	if (destinationsBeforeClear.bus2.webContentsId != null) {
		pcmCreditGate.forgetLane(destinationsBeforeClear.bus2.webContentsId, 2);
	}
	studioEngine.noteScreenReportSeq(screenReportLease.snapshot(leaseNowMs()).seq);
	applyActivityReport({
		source: 'screen',
		liveSharing: false,
		screenShareAudioDirect: false,
		screenShareAudioOutput: null,
	});
	broadcastBridgeState();
}
function screenReportBridgeSnapshot(): unknown {
	const lease = screenReportLease.snapshot(leaseNowMs());
	return {
		ownerWindowId: lease.ownerWindowId,
		seq: lease.seq,
		liveSharing: lease.liveSharing,
		screenShareAudioDirect: lease.screenShareAudioDirect,
		lastFailure: lease.lastFailure,
		counters: {
			...lease.counters,
			engineAck: studioEngine.getScreenAckCounters(),
		},
	};
}

/**
 * Low-spec auto-degradation sampling (main process): while a call /
 * live share is active, sample machine load every 2 s and drive the
 * AutoTierController. A tier change is applied immediately (engine
 * meter throttling + bridge hooks for encode/preview); the reason
 * is runtime state shown in settings, never persisted, and a
 * manual tier is never locked out. Idle stops sampling (zero idle
 * cost). encodeOverload only comes from the share surface's
 * activity reports; it is never invented.
 */
let autoTierController: AutoTierController | null = null;
let autoTierKey = '';
let autoTierTimer: ReturnType<typeof setInterval> | null = null;

function sampleAutoTier(): void {
	const profile = cachedProfile;
	if (profile == null) return;
	const settings = profile.settings;
	const active =
		lastActivity.inCall || lastActivity.liveSharing || lastActivity.discordSending || lastActivity.studioUiVisible;
	if (!active || settings.qualityTier !== 'auto') {
		let changed = false;
		if (studioEngine.getTierOverride() != null) {
			studioEngine.setTierOverride(null);
			changed = true;
		}
		if (currentTierReason !== '') {
			currentTierReason = '';
			changed = true;
		}
		// Fresh controller on re-entry: a degraded tier from a
		// previous call/manual period must not silently resume.
		autoTierController = null;
		autoTierKey = '';
		if (changed) broadcastBridgeState();
		return;
	}
	const baseTier = resolveQualityTier(settings, detectedMachine);
	if (autoTierController == null) {
		autoTierKey = baseTier;
		autoTierController = new AutoTierController(baseTier, {
			locked: settings.qualityTierLocked,
		});
	} else {
		// Keep ONE controller across lock/base changes. Recreating
		// it on a lock toggle used to strand the degraded tier
		// override forever (locked sample() reports no change, so
		// the override was never cleared): locking after a
		// degradation now restores the ceiling via setLocked, and
		// unlocking resumes automatic adjustment from there.
		if (autoTierKey !== baseTier) {
			autoTierKey = baseTier;
			autoTierController.setTierManual(baseTier);
		}
		if (autoTierController.isLocked() !== settings.qualityTierLocked) {
			autoTierController.setLocked(settings.qualityTierLocked);
		}
	}
	const load = machineLoad();
	const result = autoTierController.sample({
		cpuPercent: load.cpuPercent,
		memoryPressure01: load.memoryPressure01,
		encodeOverload: lastEncodeOverload,
	});
	// Sync the override with the controller tier even when this
	// sample itself changed nothing (lock restore, base change):
	// override null means "base tier", anything else is explicit.
	const desiredOverride: QualityTier | null = result.tier === baseTier ? null : result.tier;
	if (studioEngine.getTierOverride() === desiredOverride) {
		if (!result.changed) return;
	} else {
		studioEngine.setTierOverride(desiredOverride);
	}
	currentTierReason = result.reason;
	logger.info('Studio quality tier changed', {tier: result.tier, reason: result.reason});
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
 * Deferred profile persistence: continuous drag edits configure the
 * engine immediately from memory (signal unchanged) but coalesce
 * the disk write into one save after a 700 ms quiet period (drag
 * end), instead of write+fsync+backup rotation every 80/150 ms
 * tick. Discrete edits, screen transitions (getProfile/unmount
 * flush) and app exit flush at once. The pending profile carries
 * the last persisted revision; revision bumps only on persist.
 * While a profile is pending it is authoritative over the stale
 * on-disk copy for every main-process reader/writer below.
 */
const deferredProfileSave = new DeferredProfileSave<StudioProfile>({
	delayMs: 700,
	maxWaitMs: 30_000,
	persist: (profile) => {
		const configured = getConfiguredUserDataPaths();
		if (configured == null) throw new Error('User data path is not configured yet');
		return saveStudioProfile(configured.base, profile, {preMigrated: true});
	},
	onPersisted: (profile) => {
		cachedProfile = profile;
	},
	onError: (error) => {
		logger.warn('Deferred studio profile save failed; pending edit retained for next flush/exit', {
			message: error instanceof Error ? error.message : String(error),
		});
	},
});

/**
 * Audio-share session-boundary initialization, once per
 * main-process (app) session: a persisted audioShareEnabled
 * ON initializes OFF (output selection preserved) on the
 * first profile load, persisted back so picker, mixer,
 * bridge state and engine all agree. Any in-session profile
 * save marks the boundary consumed, so an explicit toggle
 * ON is never reverted by a later load. Counters are the
 * external evidence the reset actually ran.
 */
let audioShareSessionInitialized = false;
const audioShareSessionInitCounters = {
	resets: 0,
	lastResetAtMs: null as number | null,
	outputPreservedResets: 0,
	saveFailures: 0,
};

function ensureAudioShareSessionInit(profile: StudioProfile, dataBase: string): StudioProfile {
	if (audioShareSessionInitialized) return profile;
	audioShareSessionInitialized = true;
	const {profile: resetProfile, reset} = initializeAudioShareForSession(profile);
	if (!reset) return profile;
	audioShareSessionInitCounters.resets += 1;
	audioShareSessionInitCounters.lastResetAtMs = Date.now();
	if (resetProfile.settings.audioShareOutput != null) {
		audioShareSessionInitCounters.outputPreservedResets += 1;
	}
	let effective = resetProfile;
	try {
		effective = saveStudioProfile(dataBase, resetProfile, {preMigrated: true});
		deferredProfileSave.adoptPersisted();
	} catch (error) {
		// In-memory OFF is authoritative for this session even
		// if the reset cannot persist yet; deferred retry
		// lands it, and the next session re-initializes anyway.
		audioShareSessionInitCounters.saveFailures += 1;
		deferredProfileSave.schedule(resetProfile);
		logger.warn('Audio-share session reset could not persist; retained OFF in memory', {
			message: error instanceof Error ? error.message : String(error),
		});
	}
	cachedProfile = effective;
	logger.info('Audio share initialized OFF for this session (output selection preserved)', {
		outputName: effective.settings.audioShareOutput?.name ?? null,
	});
	return effective;
}

/** Pending deferred profile if any, else the on-disk profile. */
function latestProfile(dataBase: string): StudioProfile {
	if (deferredProfileSave.pending != null) return deferredProfileSave.pending;
	const loaded = loadStudioProfile(dataBase);
	noteLegacyHints(loaded);
	return ensureAudioShareSessionInit(loaded.profile, dataBase);
}

/**
 * Persist any deferred edit now. Returns the persisted profile or
 * null when disk was already current. Throws the original save
 * error (pending retained) so callers can surface the real reason.
 */
function flushDeferredProfileSave(): StudioProfile | null {
	const persisted = deferredProfileSave.flush();
	if (persisted != null) cachedProfile = persisted;
	return persisted;
}

/**
 * Native engine owner. Master OUT is one stereo signal: bus 1
 * to the renderer (single Fluxer track, local Monitor playback
 * and mic-test return all listen to it), bus 253 (same signal)
 * to the Discord Bot adapter with the Discord send gain while
 * Discord sending is active. See StudioPcmBridge in fluxer_app.
 */
/**
 * Engine PCM -> renderer bridge for LiveKit publish.
 * Immediate forward, no batching (2026-12-14 latency redesign),
 * bounded by the A-9 credit gate: at most 8 unacked frames per
 * (window, bus) enter the Electron IPC queue, beyond that a
 * 4-deep drop-oldest queue holds only the newest frames, so a
 * renderer stall can never accumulate a 150-500 ms backlog to
 * burst into the worklet ring on recovery. If no window is
 * available the frame is dropped, never stored for later.
 * Forwarding happens while a Master OUT listener is live
 * (call/share publish, Monitor switch, mic test), so the
 * existing mic path is untouched when the engine is idle.
 */
const PCM_FORWARD_CHANNEL = 'fluxer-studio:pcm';
const PCM_ACK_CHANNEL = 'fluxer-studio:pcm-ack';
/**
 * A-9 renderer backpressure: credit + drop-oldest at the IPC
 * boundary (PcmCreditGate). The preload acks each frame after
 * renderer subscribers consumed it; a renderer stall drops
 * the oldest queued frames (counted in pcmRouting.pcmCredit)
 * instead of accumulating an unbounded IPC backlog that
 * bursts into the worklet ring on recovery.
 */
interface PcmForwardPayload {
	readonly bus: 1 | 2 | 252;
	readonly channels: number;
	readonly sampleRate: number;
	readonly samples: Float32Array;
	readonly localMonitor?: boolean;
	/** C-2 silent explicit-recovery probe: samples are zeroed,
	 * localMonitor stripped, and forwarded counters exclude it.
	 * Only its accepted ack (consumer proof) opens forwarding. */
	readonly preProofProbe?: boolean;
	readonly sentAtMs: number;
	/** Monotonic queue stamp for the credit-stale DECISION.
	 * sentAtMs stays the wall-clock epoch the renderer latency
	 * diagnostics measure transfer against (display only); a
	 * wall step must not stale-flush or immortalize queued PCM. */
	readonly queuedMonoMs: number;
	readonly [key: string]: unknown;
}
const pcmCreditGate = new PcmCreditGate<PcmForwardPayload>();
/**
 * Window targeting by registered sender, never by title guess:
 * the renderer that reports activity / asks for bridge state is
 * the window that publishes PCM and shows meters. Title matching
 * could pick devtools/auxiliary/stale windows.
 */
/**
 * PCM target claim owner (PcmTargetClaim), entry matrix
 * per-bus hub: bus1 voice>mic-test>monitor(non-claim fallback),
 * bus2 voice, bus252 discord>voice;
 * discord (join/receiving owner) claims next so Discord-only
 * receive (bus 252, no Fluxer call) has a destination instead
 * of dropping every frame, and a mic test or a Fluxer voice
 * exit restoring a mic test cannot steal bus 252; mic test
 * claims only when neither holds the target, so mic test
 * alone receives Master OUT (A8/B5 regression). Settings/DM/
 * auxiliary and bridgeState registrations never claim
 * (M2/D5/A8/B5: they stole Master + Discord-receive PCM into
 * a window with no bridge/worklet). No title-guess fallback.
 * Monitor alone (mixer/settings Monitor surface open, no
 * call/mic-test) registers only the non-claim bus-1 fallback:
 * localMonitor-flagged frames arrive there, it cannot steal
 * from voice/mic-test or absorb bus 2/252, and voice return
 * (leave/stop) hands bus 1 back to it automatically.
 */
const pcmTargetClaim = new PcmTargetClaim();
const shareOnlyVoiceClaim = new ShareOnlyVoiceClaim();
/** C-4: a destination transition must not leave the displaced
 * window's credit lane queued: its next ack would flush stale
 * frames to a window that no longer owns the bus. Forget every
 * lane whose destination window changed (same-window kind
 * changes keep the lane: the window still owns the bus). */
function forgetDisplacedPcmLanes(before: PcmHubDestinations): void {
	const after = pcmTargetClaim.destinations();
	const pairs = [
		[1, before.bus1, after.bus1],
		[2, before.bus2, after.bus2],
		[252, before.bus252, after.bus252],
	] as const;
	for (const [bus, previous, current] of pairs) {
		if (previous.webContentsId != null && previous.webContentsId !== current.webContentsId) {
			pcmCreditGate.forgetLane(previous.webContentsId, bus);
		}
	}
}
/** H-1/H-2/H-3: real consumer proof (truthful preload acks),
 * lease expiry with standby promotion, and claim/activity
 * binding. Claim decisions stay in PcmTargetClaim; evidence
 * and deadlines live here. */
const pcmConsumerLease = new PcmConsumerLease(pcmTargetClaim);
/** The one clock every lease decision in main reads:
 * MONOTONIC, never Date.now(). Consumer-lease spans, the
 * stale-claim and screen-report deadlines, probe throttles
 * and the 15 s provisional deadline were wall-clock, so a
 * clock step backwards extended a dead consumer's lease /
 * a provisional lock by the step size and a step forwards
 * expired live ones early. Wall clock stays display-only
 * (logs, snapshot stamps outside the leases). */
function leaseNowMs(): number {
	return performance.now();
}
/** H-6: bus-2 five conditions counted individually. */
const bus2ShareGate = new Bus2ShareGate();
/** H-7: Discord send tap hops (generated -> gate -> adapter). */
const discordSendTap = new DiscordSendTapCounters();
/** PCM routing hop evidence: frames forwarded, frames
 * dropped with no live target. Master bus 1 and Discord
 * receive bus 252 share this destination, so a steal or an
 * unclaimed target silences both with no error anywhere. */
let pcmForwardedFrames = 0;
let pcmDroppedNoTargetFrames = 0;
/** Bus-1 (Master) hop counters, split from share/receive:
 * engine emitted -> forwarded (by claim kind) /
 * dropped-no-target (incl. while mic test is the live
 * listener) / dropped-activity-gate. bus1Forwarded>0 with
 * renderer bus1Frames=0 names the IPC/window hop;
 * activity-gate drops name main's activity aggregate, not
 * the engine; dropped-no-target while micTestMonitor names
 * the claim hop. */
let bus1ForwardedFrames = 0;
let bus1ForwardedVoiceTargetFrames = 0;
let bus1ForwardedMicTestTargetFrames = 0;
let bus1ForwardedMonitorTargetFrames = 0;
let bus1DroppedNoTargetFrames = 0;
let bus1DroppedNoTargetWhileMicTestFrames = 0;
let bus1DroppedActivityGateFrames = 0;
/** Bus-252 (Discord receive) hop counters, split from bus 1:
 * sink frames -> forwarded (by claim kind) / dropped
 * no-target / dropped target-destroyed. Forwarded to a
 * mic-test target while a discord claimant exists names a
 * steal; dropped-no-target while receiving names the claim
 * hop (Discord-only receive had no claimant and dropped
 * everything). */
let bus252ForwardedFrames = 0;
let bus252ForwardedVoiceTargetFrames = 0;
let bus252ForwardedDiscordTargetFrames = 0;
let bus252ForwardedMicTestTargetFrames = 0;
let bus252DroppedNoTargetFrames = 0;
let bus252DroppedTargetDestroyedFrames = 0;
let bus1ForwardedDiscordTargetFrames = 0;
let bus2ForwardedFrames = 0;
let bus2DroppedNoTargetFrames = 0;
/** Bus-2 proven frames main's gate re-check dropped (not in
 * call/share, share disabled/unselected, screen direct won,
 * proof no longer Proven): was silent, unlike bus 1. */
let bus2DroppedGateFrames = 0;
/** Bus-253/252 frames arriving while Discord sending is off. */
let discordPcmDroppedNotSendingFrames = 0;
/** Fluxer-priority order proof: Discord send-tap frames
 * deferred one microtask behind same-chunk bus1/2 frames
 * (DiscordPcmDeferredQueue owns cap/order/exception isolation;
 * a throwing frame never loses the rest of the flush, and the
 * parser try/catch cannot see these exceptions because
 * onDiscordPcm only queues the microtask). */
const discordPcmDeferred = new DiscordPcmDeferredQueue({
	onException: (error) => {
		logger.warn('Discord PCM deferred handler failed', {
			message: error instanceof Error ? error.message : String(error),
		});
	},
});
function deferDiscordPcm(frame: () => void): void {
	if (!discordPcmDeferred.defer(frame)) discordSendTap.noteDeferredCapDropped();
}
const registeredWindowIds = new Set<number>();
const metersVisibleByWindow = new Map<number, Map<string, boolean>>();

const pcmLifecycleBoundIds = new Set<number>();

/** Reload / renderer-crash evidence for the consumer lease.
 * A reload keeps the webContents id and the claim, so without
 * this the lease could not tell "page re-running" from "dead
 * consumer"; a gone renderer can consume nothing at all. */
function bindPcmWindowLifecycle(webContentsId: number): void {
	if (pcmLifecycleBoundIds.has(webContentsId)) return;
	const win = windowByWebContentsId(webContentsId);
	if (win == null) return;
	pcmLifecycleBoundIds.add(webContentsId);
	win.webContents.on(
		'did-start-navigation',
		(_event: Electron.Event, _url: string, isSameDoc: boolean, isMainFrame: boolean) => {
			if (isMainFrame && !isSameDoc) {
				pcmConsumerLease.noteReload(webContentsId, leaseNowMs());
				// The Monitor surface that registered the non-claim
				// fallback is gone until the reloaded page reopens
				// it and re-reports; a stale registration would
				// absorb Monitor frames into a page with no player.
				pcmTargetClaim.clearMonitorDestinations(webContentsId);
				// C-4: the preload that owed the acks is gone;
				// stale in-flight/queued credit must not flush
				// old audio into the reloaded page.
				pcmCreditGate.forget(webContentsId);
			}
		},
	);
	win.webContents.on('render-process-gone', () => {
		const monitorCleared = pcmTargetClaim.clearMonitorDestinations(webContentsId);
		const events = pcmConsumerLease.noteRendererGone(webContentsId, leaseNowMs());
		pcmCreditGate.forget(webContentsId);
		pcmConsumerLease.forgetWindow(webContentsId);
		if (activityAggregator.windowDestroyed(webContentsId)) {
			lastActivity = activityAggregator.state;
			studioEngine.setActivity(lastActivity, cachedProfile ?? defaultStudioProfile(), true);
		}
		if (events.length > 0 || monitorCleared) {
			logger.warn('Studio PCM consumer renderer gone; claims expired', {webContentsId});
			broadcastBridgeState();
		}
	});
	win.webContents.once('destroyed', () => {
		pcmLifecycleBoundIds.delete(webContentsId);
		// Monitor fallback of a destroyed window must promote
		// the next registered Monitor window at once, not on
		// the next dropped frame.
		if (pcmTargetClaim.clearMonitorDestinations(webContentsId)) {
			pcmCreditGate.forgetLane(webContentsId, 1);
		}
	});
}

/** Attach consumer-lease truth to a claim result: a
 * claimed:true provisional re-election is not valid yet,
 * and a disqualified claimant is named, never 'granted'. */
function enrichPcmClaimResult(
	result: PcmTargetClaimResult,
	webContentsId: number,
): PcmTargetClaimResult {
	const claimant = pcmTargetClaim.claimantId(result.kind);
	const provisional = pcmConsumerLease.isProvisional(result.kind, webContentsId);
	return {
		...result,
		consumerDisqualified: pcmConsumerLease.isDisqualified(result.kind, webContentsId),
		provisional,
		recoverable:
			pcmConsumerLease.isDisqualified(result.kind, webContentsId) &&
			!provisional &&
			(claimant == null || claimant === webContentsId),
		explicitRecoveryRequired:
			pcmConsumerLease.isDisqualified(result.kind, webContentsId) && !provisional,
	};
}

/** Same lease truth on read-only claim status replies
 * (Discord poll/join failure): owner alone is not validity. */
function enrichPcmClaimStatus(
	status: PcmTargetClaimStatus,
	webContentsId: number,
): PcmTargetClaimStatus {
	const provisional = pcmConsumerLease.isProvisional(status.kind, webContentsId);
	const disqualified = pcmConsumerLease.isDisqualified(status.kind, webContentsId);
	return {
		...status,
		consumerDisqualified: disqualified,
		provisional,
		recoverable:
			disqualified &&
			!provisional &&
			(status.ownerWebContentsId == null || status.ownerWebContentsId === webContentsId),
		explicitRecoveryRequired: disqualified && !provisional,
	};
}

function registerStudioWindow(
	webContentsId: number,
	claimKind: PcmTargetClaimKind | null = null,
	options?: {readonly explicitOperation?: PcmExplicitOperation},
): PcmTargetClaimResult | null {
	registeredWindowIds.add(webContentsId);
	bindPcmWindowLifecycle(webContentsId);
	if (claimKind != null) {
		// C-2: consumer-disqualified windows must not undo a
		// lease expiry through an automatic re-assert
		// (activity report, retry, re-election request,
		// Discord state poll): that looped expiry -> reclaim
		// -> dead bus forever with no standby. Only an
		// explicit user operation bound to this kind+window
		// (voice join, mic-test start, share start, Discord
		// join / receiving on) opens a new episode. It does
		// NOT clear the disqualification: the window is
		// re-elected provisionally, real forwarding stays
		// zero (counted) behind silent probes, and primary-
		// bus accepted proof is what makes it valid again.
		let startedProvisionalEpisode: number | null = null;
		if (options?.explicitOperation != null) {
			const episode = pcmConsumerLease.beginExplicitEpisode(
				claimKind,
				webContentsId,
				options.explicitOperation,
				leaseNowMs(),
			);
			if (episode.provisional && episode.started) startedProvisionalEpisode = episode.episode;
			if (episode.provisional) {
				// Guarded: this log sits between the episode
				// opening and the claim try below, so a logger
				// fault here used to strand the provisional
				// with no rollback owner (06 audit 2026-12-18).
				try {
					logger.warn('Studio PCM explicit episode awaiting consumer proof', {
						claimKind,
						webContentsId,
						operation: episode.operation,
						episode: episode.episode,
					});
				} catch {
					// Logging must never strand an episode.
				}
			}
		} else if (
			pcmConsumerLease.isDisqualified(claimKind, webContentsId) &&
			!pcmConsumerLease.isProvisional(claimKind, webContentsId) &&
			pcmTargetClaim.claimantId(claimKind) !== webContentsId
		) {
			// 04 ruling: automatic reports NEVER recover a
			// disqualified consumer, even as sole consumer.
			// The normal UI badge offers one-click explicit
			// recovery; until then refusal is named/counted
			// AND carried to the renderer as claimed:false
			// (never pcmClaim:null, which read as 'unverified'
			// and kept the 1 s self-recovery re-assert loop
			// spinning). Logged once per episode; periodic
			// poll/renewal repeats return the same named
			// result with denialRepeated:true.
			const refusal = pcmConsumerLease.automaticClaimRefusal(
				claimKind,
				webContentsId,
				leaseNowMs(),
			);
			if (!refusal.denialRepeated) {
				logger.warn('Studio PCM automatic claim refused: consumer-disqualified', {
					claimKind,
					webContentsId,
					disqualifiedReason: refusal.disqualifiedReason,
					recoverable: refusal.recoverable,
				});
			}
			return refusal;
		}
		let settledClaimed = false;
		try {
			const destinationsBeforeClaim = pcmTargetClaim.destinations();
			const result = pcmTargetClaim.claim(claimKind, webContentsId);
			settledClaimed = result.claimed;
			// Voice/mic-test/discord arrival displaces the Monitor
			// fallback (or mic-test / voice fallback): the displaced
			// window keeps no queued lane to stale-flush on ack.
			forgetDisplacedPcmLanes(destinationsBeforeClaim);
			// Once per denial episode: activity reports re-assert
			// claims and a truthful denial must not warn per report.
			if (!result.claimed && !result.denialRepeated) {
				logger.warn('Studio PCM target claim denied', {
					claimKind,
					webContentsId,
					reason: result.reason,
					targetWebContentsId: result.targetWebContentsId,
					targetKind: result.targetKind,
				});
			}
			if (!result.claimed && startedProvisionalEpisode != null) {
				// Denied explicit episode (another window owns the
				// kind, voice priority): roll the provisional this
				// call started back at once instead of proof-waiting
				// out the 15 s deadline on a bus it cannot prove
				// itself on. Disqualification kept; an episode that
				// was already open (badge attempt) is not ours.
				pcmConsumerLease.rollbackProvisionalEpisode(claimKind, webContentsId, startedProvisionalEpisode);
			}
			// H-1: the refusal (owner, reason, standby) is returned
			// to the claimant through its IPC reply, not only logged.
			return enrichPcmClaimResult(result, webContentsId);
		} catch (error) {
			// Claim wiring threw after the provisional opened
			// (lane forgetting, logging): the episode this call
			// started must not lock the window proof-waiting
			// until the deadline. Roll it back (disqualification
			// kept, retryable at once), then let the failure
			// surface -- never swallow it into a fake claim.
			// A claim that already settled claimed is never
			// rolled back by a later wiring fault (enrich /
			// lane forgetting): only an unclaimed episode
			// this call started is undone.
			if (!settledClaimed && startedProvisionalEpisode != null) {
				pcmConsumerLease.rollbackProvisionalEpisode(claimKind, webContentsId, startedProvisionalEpisode);
			}
			throw error;
		}
	}
	pcmTargetClaim.noteNonClaimantRegistration(webContentsId);
	return null;
}

/** Release a voice / mic-test PCM claim (leave / test stop). */
function releasePcmTargetClaim(kind: PcmTargetClaimKind, webContentsId: number): void {
	const before = pcmTargetClaim.destinations();
	pcmTargetClaim.release(kind, webContentsId);
	// Voice return: bus 1 hands back to mic-test/Monitor; the
	// released window's queued lane is forgotten, not flushed.
	forgetDisplacedPcmLanes(before);
}

/** Global episode end (Discord leave/disconnect/off): release
 * the kind even from a non-claimant window. */
function releasePcmTargetClaimKind(kind: PcmTargetClaimKind): void {
	const before = pcmTargetClaim.destinations();
	pcmTargetClaim.releaseKind(kind);
	pcmConsumerLease.endExplicitEpisodesForKind(kind);
	forgetDisplacedPcmLanes(before);
}

/**
 * Window lookup cache: PCM forwarding (200 frames/s/bus) and meter
 * pushes (up to 60/s) resolved the target via getAllWindows().find()
 * on every frame. Cache the BrowserWindow per webContents id and
 * validate it cheaply; a destroyed/replaced window misses and
 * re-resolves once.
 */
const windowByIdCache = new Map<number, BrowserWindow>();

function windowByWebContentsId(id: number): BrowserWindow | null {
	const cached = windowByIdCache.get(id);
	if (cached != null && !cached.isDestroyed() && cached.webContents.id === id) return cached;
	windowByIdCache.delete(id);
	const found =
		BrowserWindow.getAllWindows().find((win) => !win.isDestroyed() && win.webContents.id === id) ?? null;
	if (found != null) windowByIdCache.set(id, found);
	return found;
}

let lastPruneAtMs = 0;

/** Prune at most once a second on hot paths (meter pushes). */
function pruneRegisteredWindowsThrottled(): void {
	const now = Date.now();
	if (now - lastPruneAtMs < 1000) return;
	lastPruneAtMs = now;
	pruneRegisteredWindows();
}

function pruneRegisteredWindows(): void {
	for (const id of [...registeredWindowIds]) {
		if (windowByWebContentsId(id) == null) {
			registeredWindowIds.delete(id);
			metersVisibleByWindow.delete(id);
			pcmTargetClaim.windowDestroyed(id);
			pcmCreditGate.forget(id);
			if (activityAggregator.windowDestroyed(id)) {
				// Owner window gone: its inCall/mic-test flags
				// clear in the aggregate; re-drive the engine
				// so a dead window cannot hold the circuit.
				lastActivity = activityAggregator.state;
				studioEngine.setActivity(lastActivity, cachedProfile ?? defaultStudioProfile(), true);
				broadcastBridgeState();
			}
		}
	}
}

function notePcmDroppedNoTarget(bus: 1 | 2 | 252, targetDestroyed: boolean): void {
	pcmDroppedNoTargetFrames += 1;
	pcmConsumerLease.noteDrop(bus, targetDestroyed ? 'target-destroyed' : 'no-target');
	if (bus === 1) {
		bus1DroppedNoTargetFrames += 1;
		if (lastActivity.micTestMonitor === true) {
			bus1DroppedNoTargetWhileMicTestFrames += 1;
		}
	} else if (bus === 2) {
		bus2DroppedNoTargetFrames += 1;
	} else if (bus === 252) {
		bus252DroppedNoTargetFrames += 1;
		if (targetDestroyed) bus252DroppedTargetDestroyedFrames += 1;
	}
}

/** H-2: "forwarded" counts only after webContents.send actually
 * returned for that frame (queued credit-gate frames count when
 * they flush, dropped-oldest never count). It used to increment
 * before the credit offer, so a wedged consumer dropping most
 * frames still read as fully forwarded. */
function sendPcmFrame(target: BrowserWindow, frame: PcmForwardPayload): void {
	const bus = frame.bus;
	const kind = frame.claimKind;
	try {
		target.webContents.send(PCM_FORWARD_CHANNEL, frame);
	} catch {
		pcmConsumerLease.noteDrop(bus, 'ipc-send-exception');
		return;
	}
	pcmConsumerLease.noteIpcSent(target.webContents.id, bus, leaseNowMs(), {
		probe: frame.preProofProbe === true,
	});
	// C-2: a silent pre-proof probe is not audio forwarding;
	// forwarded counters stay zero until consumer proof.
	if (frame.preProofProbe === true) return;
	pcmForwardedFrames += 1;
	if (bus === 1) {
		bus1ForwardedFrames += 1;
		if (kind === 'mic-test') {
			bus1ForwardedMicTestTargetFrames += 1;
		} else if (kind === 'voice') {
			bus1ForwardedVoiceTargetFrames += 1;
		} else if (kind === 'monitor') {
			// Monitor-alone arrival evidence: flagged Master
			// frames actually sent to the non-claim fallback.
			bus1ForwardedMonitorTargetFrames += 1;
		} else if (kind === 'discord') {
			// Hub invariant: never happens (discord claim does
			// not decide bus 1); counted so a regression names
			// itself instead of silently absorbing Fluxer PCM.
			bus1ForwardedDiscordTargetFrames += 1;
		}
	} else if (bus === 2) {
		bus2ForwardedFrames += 1;
	} else if (bus === 252) {
		bus252ForwardedFrames += 1;
		if (kind === 'voice') {
			bus252ForwardedVoiceTargetFrames += 1;
		} else if (kind === 'discord') {
			bus252ForwardedDiscordTargetFrames += 1;
		} else if (kind === 'mic-test') {
			bus252ForwardedMicTestTargetFrames += 1;
		}
	}
}

/** A credit-queued frame older than the credit lease is
 * stale audio from a displaced/paused lane (a live stall
 * keeps offering, so its newest queued frames stay young).
 * Dropping it counted beats flushing episode-old audio when
 * the lane's window becomes destination again. */
function isStaleCreditFrame(frame: PcmForwardPayload): boolean {
	return leaseNowMs() - frame.queuedMonoMs > PCM_CREDIT_EXPIRY_MS;
}

function queuePcmForRenderer(
	bus: 1 | 2 | 252,
	channels: number,
	samples: Float32Array,
	options?: {readonly localMonitor?: boolean; readonly masterStamp?: MasterPcmStamp; readonly offeredAlreadyCounted?: boolean},
): boolean {
	if (options?.offeredAlreadyCounted !== true) pcmConsumerLease.noteOffered(bus, leaseNowMs());
	const destination = pcmTargetClaim.destinationFor(bus);
	if (destination.kind === 'monitor' && options?.localMonitor !== true) {
		// The non-claim Monitor fallback receives ONLY
		// localMonitor-flagged Master frames. Unflagged bus-1
		// frames (publish/share while the voice claim is
		// missing/disqualified) drop counted as no-target:
		// Monitor must never absorb the publish circuit.
		notePcmDroppedNoTarget(bus, false);
		return false;
	}
	const targetId = destination.webContentsId;
	let target = targetId != null ? windowByWebContentsId(targetId) : null;
	if (target == null && targetId != null) {
		// Claimed window is gone: clear its claims (restoring
		// the other claimant) and drop this frame rather than
		// retargeting audio to an arbitrary window.
		pcmTargetClaim.windowDestroyed(targetId);
		pcmCreditGate.forget(targetId);
		notePcmDroppedNoTarget(bus, true);
		return false;
	}
	// A8/B5: no title-guess fallback. An unclaimed target drops
	// counted below; guessing the first non-settings window
	// could deliver Master/Discord PCM to a window without the
	// bridge, which is indistinguishable from silence. Mic
	// test alone claims via its activity report, so a drop
	// here while micTestMonitor is live names the claim hop.
	if (target == null) {
		notePcmDroppedNoTarget(bus, false);
		return false;
	}
	// C-2 explicit-episode gate: a provisional (re-elected but
	// unproven) destination gets ZERO real audio forwarding.
	// Withheld frames drop counted ('pre-proof' in the lease
	// snapshot); one throttled primary-bus frame crosses as a
	// silent probe whose accepted ack is the proof that opens
	// forwarding. Non-primary buses (share, Discord-receive
	// fallback) stay at zero until that proof.
	const forwarding = pcmConsumerLease.forwardingDecision(bus, destination.kind, target.webContents.id, leaseNowMs());
	if (forwarding === 'drop-pre-proof') return false;
	const probe = forwarding === 'probe';
	const payload: PcmForwardPayload = {
		bus,
		// Claim kind at routing time, so a credit-queued frame
		// flushed later is still charged to its own destination.
		claimKind: destination.kind,
		channels,
		sampleRate: 48000,
		// Probe samples are zeroed: consumer proof must not
		// leak pre-proof audio into publish/playback.
		samples: probe ? new Float32Array(samples.length) : samples,
		...(probe ? {preProofProbe: true} : {}),
		// Master OUT frames only: true while a Monitor switch
		// route is on, so the renderer local-monitor player
		// plays this same bus-1 signal (publish/mic-test
		// consumers ignore the flag). No separate monitor bus.
		// A probe strips localMonitor: the Monitor player must
		// not ack-accept it in place of the bridge/mic-test/
		// Discord consumer that has to prove itself.
		...(!probe && options?.localMonitor === true ? {localMonitor: true} : {}),
		// Master integrity stamp (bus 1 only): engine seq +
		// generation + main gate epoch/open. The publish
		// bridge drops unstamped/duplicate/stale-epoch Master
		// frames and flushes its ring on epoch changes;
		// local-monitor/mic-test consumers ignore it.
		...(options?.masterStamp != null ? {...options.masterStamp} : {}),
		// Epoch stamp so the renderer can measure main->renderer
		// PCM transfer time for latency diagnostics. Diagnostics
		// only: forwarding timing/buffering is unchanged.
		sentAtMs: Date.now(),
		queuedMonoMs: leaseNowMs(),
	};
	for (const frame of pcmCreditGate.offer(target.webContents.id, bus, payload, leaseNowMs())) {
		// Credit-lease reset can flush up to queueFrames
		// previously queued frames here: recheck consumer
		// proof/disqualification at flush time, not only
		// the offer-time decision for the current payload.
		if (!creditFlushAllowed(target, bus, frame)) continue;
		sendPcmFrame(target, frame);
	}
	return true;
}

/** Flush-time gate for credit-queued frames: stale age plus
 * consumer proof/disqualification/destination recheck
 * (PcmConsumerLease.creditFlushDecision, drops counted
 * there). Offer-time approval never carries to flush. */
function creditFlushAllowed(
	target: BrowserWindow,
	bus: 1 | 2 | 252,
	frame: PcmForwardPayload,
): boolean {
	if (isStaleCreditFrame(frame)) {
		pcmConsumerLease.noteDrop(bus, 'stale-credit-flush');
		return false;
	}
	return (
		pcmConsumerLease.creditFlushDecision(bus, frame, target.webContents.id) === 'send'
	);
}

/** Preload acked PCM frames: release credit (the IPC queue
 * drained, whatever the outcome) and flush the drop-oldest
 * queue in order, while consumer health follows the truthful
 * outcome in the ack, never the ack alone. Sender id is the
 * lane identity; acks from a window with no lane are counted
 * over-ack by the gate. */
function handlePcmAck(senderId: number, raw: unknown): void {
	if (typeof raw !== 'object' || raw == null) return;
	const {bus, count} = raw as {bus?: unknown; count?: unknown};
	if (bus !== 1 && bus !== 2 && bus !== 252) return;
	if (typeof count !== 'number' || !Number.isFinite(count) || count <= 0) return;
	const target = windowByWebContentsId(senderId);
	if (target == null) {
		pcmCreditGate.forget(senderId);
		return;
	}
	pcmConsumerLease.noteAck(senderId, bus, normalizePcmAckOutcome(raw, count), leaseNowMs());
	// Evaluate BEFORE flushing the credit queue: this ack may
	// be the one that expires/disqualifies the consumer, and
	// flushing first leaked up to queueFrames real frames to
	// it with no proof recheck. Lease events forget the dead
	// lane (queued counted dropped); survivors are rechecked
	// per frame below.
	applyPcmLeaseEvents(pcmConsumerLease.evaluate(leaseNowMs()));
	if (pcmTargetClaim.destinationFor(bus).webContentsId !== senderId) {
		// Stale-send barrier (C-4): the acking window no longer
		// owns this bus (expired/released/preempted/Monitor
		// displaced by voice). Its queued frames are stale
		// audio for a dead destination: forget the lane (queued
		// frames counted dropped by the gate) instead of
		// flushing them to that window.
		const queued = pcmCreditGate
			.laneCounters()
			.find((lane) => lane.webContentsId === senderId && lane.bus === bus)?.queuedNow ?? 0;
		for (let i = 0; i < queued; i++) pcmConsumerLease.noteDrop(bus, 'no-target');
		pcmCreditGate.forgetLane(senderId, bus);
	} else {
		for (const frame of pcmCreditGate.ack(senderId, bus, count, leaseNowMs())) {
			if (!creditFlushAllowed(target, bus, frame)) continue;
			sendPcmFrame(target, frame);
		}
	}
}

/** Apply lease/binding changes: log by name, drop the expired
 * window's credit lanes, and broadcast so renderers re-read the
 * destination instead of assuming they still publish. */
function applyPcmLeaseEvents(events: ReadonlyArray<PcmLeaseEvent>): void {
	if (events.length === 0) return;
	for (const event of events) {
		logger.warn('Studio PCM consumer lease event', {...event});
		if (event.scope === 'window' && event.webContentsId != null) {
			pcmCreditGate.forget(event.webContentsId);
			// Window proven consuming nothing on any bus: its
			// Monitor fallback is dead too and must not absorb
			// flagged frames or block the next Monitor window.
			pcmTargetClaim.clearMonitorDestinations(event.webContentsId);
		} else if (event.scope === 'kind' && event.webContentsId != null && event.kind != null) {
			// C-4 residual: kind expiry forgets EVERY lane the
			// kind owned (voice: bus 1+2+252), not only the dead
			// bus that tripped the lease; a residual bus-2/252
			// lane stale-flushed on the expired window's ack.
			// Lanes the same window still owns under another
			// kind are kept (forgetKindOwnedCreditLanes).
			forgetKindOwnedCreditLanes(
				pcmCreditGate,
				event.kind,
				event.webContentsId,
				{
					1: pcmTargetClaim.destinationFor(1),
					2: pcmTargetClaim.destinationFor(2),
					252: pcmTargetClaim.destinationFor(252),
				},
			);
		} else if (event.scope === 'binding' && event.displacedWebContentsId != null) {
			// C-4: displaced claimant (now standby) keeps no stale lane.
			for (const bus of [1, 2, 252] as const) {
				if (pcmTargetClaim.destinationFor(bus).webContentsId !== event.displacedWebContentsId) {
					pcmCreditGate.forgetLane(event.displacedWebContentsId, bus);
				}
			}
		} else if (event.scope === 'stale' && event.webContentsId != null && event.kind != null) {
			// Same kind-owned all-bus forget as kind expiry;
			// a lane another live kind of the same window owns
			// is kept.
			forgetKindOwnedCreditLanes(pcmCreditGate, event.kind, event.webContentsId, {
				1: pcmTargetClaim.destinationFor(1),
				2: pcmTargetClaim.destinationFor(2),
				252: pcmTargetClaim.destinationFor(252),
			});
		}
	}
	broadcastBridgeState();
}

let pcmDiscordLiveCache: {atMs: number; live: boolean} | null = null;
function pcmKindActivity(): Readonly<Record<PcmTargetClaimKind, PcmKindActivity>> {
	const owners = activityAggregator.activityOwners();
	// Activity reports can be frequent; Discord liveness changes
	// on join/leave, not per report.
	if (pcmDiscordLiveCache == null || leaseNowMs() - pcmDiscordLiveCache.atMs > 500) {
		const discord = getDiscordBotState();
		pcmDiscordLiveCache = {
			atMs: leaseNowMs(),
			live:
				discord.receiving ||
				discord.voiceStatus === 'ready' ||
				discord.voiceStatus === 'connecting',
		};
	}
	const discordLive = pcmDiscordLiveCache.live;
	return {
		voice: {
			// Share-only liveSharing keeps its destination too;
			// with no voice owner it reads live-main-owned.
			live: lastActivity.inCall || lastActivity.liveSharing,
			ownerKnown: true,
			ownerWebContentsId: owners.voiceOwnerWindowId,
		},
		'mic-test': {
			live: lastActivity.micTestMonitor === true,
			ownerKnown: true,
			ownerWebContentsId: owners.micTestOwnerWindowId,
		},
		discord: {
			live: discordLive,
			ownerKnown: false,
			ownerWebContentsId: null,
		},
	};
}

/** Finite deadlines need a clock even when frames stop: ack
 * spans are frame-measured, but stale-claim and binding repair
 * must run without traffic. 1 Hz, unref'd, no audio work. */
let pcmConsumerWatchdog: ReturnType<typeof setInterval> | null = null;
function armPcmConsumerWatchdog(): void {
	if (pcmConsumerWatchdog != null) return;
	pcmConsumerWatchdog = setInterval(() => {
		try {
			applyPcmLeaseEvents(pcmConsumerLease.evaluate(leaseNowMs()));
			applyPcmLeaseEvents(pcmConsumerLease.reconcile(pcmKindActivity(), leaseNowMs()));
		} catch (error) {
			logger.warn('Studio PCM consumer watchdog failed', {
				message: error instanceof Error ? error.message : String(error),
			});
		}
	}, 1000);
	pcmConsumerWatchdog.unref?.();
}

/**
 * One debug body for the whole PCM chain (engineStatus; the
 * renderer debug popup dumps every field). Per bus: offered /
 * IPC sent / preload acked / consumer accepted / dropped by
 * reason, credit per (window, bus), lease and binding state,
 * bus-2 gate conditions beside proof verdict/age/episode/
 * capture, and both Discord chains with the first zero hop
 * named. Numeric counters, enums and opaque small window ints
 * only: no device names, titles, ids of people or proof reason
 * strings (which can carry a device name).
 */
function pcmConsumerDebugSnapshot(
	discord: ReturnType<typeof getDiscordBotState> = getDiscordBotState(),
): unknown {
	const nowMs = Date.now();
	const lease = pcmConsumerLease.snapshot(leaseNowMs()) as {
		bus252Receive: Record<string, unknown>;
		[key: string]: unknown;
	};
	const suppression = studioEngine.getSuppressionState();
	const tap = discordSendTap.snapshot(leaseNowMs());
	const receive = lease.bus252Receive;
	// Every hop names its counter scope; firstZeroHop is the
	// EPISODE chain only (adapter hops reset per join /
	// receiving enable, lease/tap episode hops reset with
	// them). Cumulative hops live in firstZeroByScope and can
	// no longer mask this episode's zero.
	const receiveEpisode = receive.episode as Record<string, number>;
	const receiveHops: Array<readonly [string, number | null, string, boolean?]> = [
		['udpPackets', discord.receiveUdpPackets, 'episode', (discord.receiveSpeakingUsers ?? 0) > 0],
		['reorderReleasedPackets', discord.receiveUdpReleasedPackets, 'episode'],
		['decodedPackets', discord.decodedPackets, 'episode'],
		['mainSinkFrames', discord.receiveSinkFrames, 'episode'],
		['bus252RoutingOffered', receiveEpisode.routingOfferedFrames ?? null, 'episode'],
		['bus252IpcSent', receiveEpisode.ipcSentFrames ?? null, 'episode'],
		['bus252PreloadAcked', receiveEpisode.preloadAckedFrames ?? null, 'episode'],
		['bus252ConsumerAccepted', receiveEpisode.consumerAcceptedFrames ?? null, 'episode'],
		['rendererWorkletSinkFrames', discord.receiveRendererSinkFrames, 'episode'],
		['bus252RoutingOfferedCumulative', receive.routingOfferedFrames as number, 'cumulative-main', discord.decodedPackets >= 5],
		['bus252ConsumerAcceptedCumulative', receive.consumerAcceptedFrames as number, 'cumulative-main'],
	];
	const sendHops: Array<readonly [string, number | null, string, boolean?]> = [
		['engineTapGenerated', tap.episode.generatedFrames, 'episode', lastActivity.discordSending === true],
		['adapterPushAttempted', tap.episode.adapterPushAttemptedFrames, 'episode'],
		['adapterAccepted', tap.episode.adapterAcceptedFrames, 'episode'],
		['adapterSentFrames', discord.sentFrames, 'episode'],
		['opusPacketsSent', discord.opusPacketsSent, 'connection-cumulative', tap.episode.adapterAcceptedFrames >= 5],
		['engineTapGeneratedCumulative', tap.generatedFrames, 'cumulative-main', lastActivity.discordSending === true],
		['adapterAcceptedCumulative', tap.adapterAcceptedFrames, 'cumulative-main'],
	];
	return {
		...lease,
		bus252Receive: {
			...receive,
			// The one worklet-consumption report main actually has.
			workletConsumedFrames: discord.receiveRendererSinkFrames,
			workletConsumedSource: 'renderer-discord-receive-playback-report',
		},
		creditLanes: pcmCreditGate.laneCounters(),
		bus2Share: {
			gate: bus2ShareGate.snapshot(leaseNowMs()),
			proof: {
				code: suppression?.audioShareProofCode ?? null,
				shareable: suppression?.audioShareProofShareable ?? null,
				ageMs: suppression?.audioShareProofAgeMs ?? null,
				episode: suppression?.audioShareProofEpisode ?? null,
				generation: suppression?.audioShareProofGeneration ?? null,
				engineGeneration: suppression?.engineGeneration ?? null,
				evaluations: suppression?.audioShareProofEvaluations ?? null,
				blockedEvents: suppression?.audioShareProofBlockedEvents ?? null,
				resumedEvents: suppression?.audioShareProofResumedEvents ?? null,
				staleEvents: suppression?.audioShareProofStaleEvents ?? null,
				stopEvents: suppression?.audioShareProofStopEvents ?? null,
				discardedEvents: suppression?.audioShareProofDiscardedEvents ?? null,
				wantedState: suppression?.audioShareWantedState ?? null,
				directLive: suppression?.audioShareDirectLive ?? null,
				// Engine send gate (single needed && proven &&
				// established judgment) + main named rejection
				// evidence: a contradictory tuple reads here as
				// gateLive/directLive false with the reason named.
				sendGate: suppression?.audioShareSendGate ?? null,
				sendGateLive: suppression?.audioShareSendGateLive ?? null,
				sendGateRejectedEvents: suppression?.audioShareSendGateRejectedEvents ?? null,
				sendGateLastRejection: suppression?.audioShareSendGateLastRejection ?? null,
			},
			capture: {
				live: suppression?.audioShareCaptureLive ?? null,
				stopping: suppression?.audioShareCaptureStopping ?? null,
				screenShareDirect: suppression?.screenShareDirect ?? null,
				shareDirectPcmDroppedEvents: suppression?.shareDirectPcmDroppedEvents ?? null,
			},
			activity: {
				inCall: lastActivity.inCall,
				liveSharing: lastActivity.liveSharing,
				screenShareAudioDirect: lastActivity.screenShareAudioDirect === true,
				audioShareEnabled: cachedProfile?.settings.audioShareEnabled === true,
				outputDesignated: cachedProfile?.settings.audioShareOutput != null,
				...shareOnlyVoiceClaim.counters(),
			},
			// Renderer/peer owned hops. Null with the owner named:
			// main must not fabricate a placeholder or peer card.
			placeholderPublished: null,
			placeholderOwner: 'renderer-bridge-not-reported-to-main',
			peerCardArrival: null,
			peerCardOwner: 'peer-real-device-evidence-required',
		},
		discordChain: {
			voiceStatus: discord.voiceStatus,
			receiving: discord.receiving,
			sending: discord.sending,
			activityDiscordSending: lastActivity.discordSending,
			sendGateOpen: isDiscordVoiceSendGateOpen(),
			receive: {
				udpPackets: discord.receiveUdpPackets,
				reorderReleasedPackets: discord.receiveUdpReleasedPackets,
				reorderDroppedPackets: discord.receiveReorderDroppedPackets,
				receivedPackets: discord.receivedPackets,
				decodedPackets: discord.decodedPackets,
				decodeErrors: discord.decodeErrors,
				lostPackets: discord.receivedLostPackets,
				plcFrames: discord.receivedPlcFrames,
				mainSinkFrames: discord.receiveSinkFrames,
				mainSinkDroppedFrames: discord.receiveSinkDroppedFrames,
				sinkFailures: discord.receiveSinkFailures,
				rendererWorkletSinkFrames: discord.receiveRendererSinkFrames,
				speakingUsers: discord.receiveSpeakingUsers ?? null,
				subscriptionsActive: discord.receiveSubscriptionsActive ?? null,
				speakersActive: discord.receiveSpeakersActive ?? null,
				stallClassification: discord.receiveStallClassification ?? null,
				tickSilenceFadeFrames: discord.receiveTickSilenceFadeFrames ?? null,
				lastRtpAgeMs:
					discord.lastReceiveRtpAtMs == null ? null : Math.max(0, nowMs - discord.lastReceiveRtpAtMs),
				lastTickAgeMs:
					discord.lastReceiveTickAtMs == null ? null : Math.max(0, nowMs - discord.lastReceiveTickAtMs),
				lastSinkAgeMs:
					discord.lastReceiveSinkAtMs == null ? null : Math.max(0, nowMs - discord.lastReceiveSinkAtMs),
				rendererContextState: discord.receiveRendererContextState,
				playbackProof: discord.receivePlaybackProof,
				arrivalStage: discord.receiveArrivalStage,
				claim: pcmTargetClaim.status('discord', -1),
				firstZeroHop: scopedFirstZeroHops(receiveHops).episode ?? null,
				firstZeroByScope: scopedFirstZeroHops(receiveHops),
				firstZeroNote:
					'episode scope; strict first-zero: first hop needs expected evidence (speaking/discordSending), downstream needs sustained upstream>=5; cumulative in firstZeroByScope only',
			},
			sendBus253: {
				...tap,
				droppedNotSendingFrames: discordPcmDroppedNotSendingFrames,
				adapterSentFrames: discord.sentFrames,
				adapterSentPcmBytes: discord.sentPcmBytes,
				adapterDroppedSendBytes: discord.droppedSendBytes,
				opusPacketsSent: discord.opusPacketsSent,
				lastOpusSentAgeMs:
					discord.lastOpusSentAtMs == null ? null : Math.max(0, nowMs - discord.lastOpusSentAtMs),
				sendProof: discord.sendProof,
				ipcSentFrames: null,
				preloadAckedFrames: null,
				transportNote: 'main-side tap: no renderer IPC; adapterAccepted -> opusPacketsSent is consumption',
				playerStatus: discord.playerStatus,
				firstZeroHop: scopedFirstZeroHops(sendHops).episode ?? null,
				firstZeroByScope: scopedFirstZeroHops(sendHops),
			},
		},
	};
}

/**
 * Same-output suppression snapshot for the renderer bridge:
 * verdict (signal-proven / structural / unproven / none),
 * suppressed ids, measured peaks, routes, generation and
 * episode counters, with snapshot time + staleness. Without
 * this hop the bridge consumer only saw separation-proof
 * counters and could not tell proven suppression from an
 * unproven doubling risk.
 */
function suppressionBridgeSnapshot(): unknown {
	const suppression = studioEngine.getSuppressionState();
	if (suppression == null) return null;
	// Retiring-capture evidence rides the 1 Hz diagnostics,
	// not the suppression snapshot: without this hop the
	// count / reaped joins / oldest pending stop never
	// reached the renderer, so a wedged capture thread was
	// invisible where the user looks.
	const diag = studioEngine.getLatencyDiagnostics();
	return {
		screenShareDirect: suppression.screenShareDirect,
		// Wanted as overwritten by main's single snapshot,
		// with its state/seq/generation and the not-evaluated
		// episode counters (transported even when the engine
		// has not reported: suppression is the main placeholder).
		audioShareWanted: suppression.audioShareWanted,
		// The two wanted definitions beside the legacy field:
		// main wanted / engine capture-needed exclude
		// screen-direct priority; engine intent does not
		// (a screen-suppressed share is intent=true,
		// needed/main=false).
		audioShareMainWanted: suppression.audioShareMainWanted ?? null,
		audioShareEngineWantedIntent: suppression.audioShareEngineWantedIntent ?? null,
		audioShareEngineCaptureNeeded: suppression.audioShareEngineCaptureNeeded ?? null,
		// Spawn classification (sums to spawn failures) +
		// WASAPI open stages (sum to open failures) + last
		// label-shaped reasons: previously parsed in main
		// and dropped before this hop, so the copy could
		// not name why a share never spawned/opened.
		audioShareSpawnKindUnresolved: suppression.audioShareSpawnKindUnresolved ?? null,
		audioShareSpawnThreadNotStarted: suppression.audioShareSpawnThreadNotStarted ?? null,
		audioShareSpawnThreadFinished: suppression.audioShareSpawnThreadFinished ?? null,
		audioShareSpawnLastFailureReason: suppression.audioShareSpawnLastFailureReason ?? null,
		audioShareWasapiOpenFailures: suppression.audioShareWasapiOpenFailures ?? null,
		audioShareWasapiOpenTargetIdentity: suppression.audioShareWasapiOpenTargetIdentity ?? null,
		audioShareWasapiOpenDeviceResolve: suppression.audioShareWasapiOpenDeviceResolve ?? null,
		audioShareWasapiOpenClientActivate: suppression.audioShareWasapiOpenClientActivate ?? null,
		audioShareWasapiOpenMixFormat: suppression.audioShareWasapiOpenMixFormat ?? null,
		audioShareWasapiOpenStreamInitialize: suppression.audioShareWasapiOpenStreamInitialize ?? null,
		audioShareWasapiOpenCaptureService: suppression.audioShareWasapiOpenCaptureService ?? null,
		audioShareWasapiOpenStreamStart: suppression.audioShareWasapiOpenStreamStart ?? null,
		audioShareWasapiOpenLastStage: suppression.audioShareWasapiOpenLastStage ?? null,
		audioShareWasapiOpenLastErrorCode: suppression.audioShareWasapiOpenLastErrorCode ?? null,
		audioShareLastErrorStage: suppression.audioShareLastErrorStage ?? null,
		audioShareLastErrorOpenStage: suppression.audioShareLastErrorOpenStage ?? null,
		audioShareLastErrorCode: suppression.audioShareLastErrorCode ?? null,
		audioShareWantedState: suppression.audioShareWantedState ?? null,
		audioShareWantedSeq: suppression.audioShareWantedSeq ?? null,
		audioShareWantedGeneration: suppression.audioShareWantedGeneration ?? null,
		audioShareNotEvaluatedAgeMs: suppression.audioShareNotEvaluatedAgeMs ?? null,
		audioShareNotEvaluatedEpisodes: suppression.audioShareNotEvaluatedEpisodes ?? null,
		audioShareNotEvaluatedExpiries: suppression.audioShareNotEvaluatedExpiries ?? null,
		audioShareDirectLive: suppression.audioShareDirectLive,
		audioShareSuppressed: suppression.audioShareSuppressed,
		suppressedSourceIds: [...suppression.suppressedSourceIds],
		suppressedPeakDb: suppression.suppressedPeakDb,
		suppressedEpisodePeakDb: suppression.suppressedEpisodePeakDb ?? null,
		suppressedRoutes: suppression.suppressedRoutes,
		verdict: suppression.suppressionVerdict ?? null,
		reason: suppression.suppressionReason ?? null,
		generation: suppression.suppressionGeneration ?? null,
		reportSeq: suppression.suppressionReportSeq ?? null,
		startedEvents: suppression.suppressionStartedEvents ?? null,
		releasedEvents: suppression.suppressionReleasedEvents ?? null,
		unprovenEvents: suppression.suppressionUnprovenEvents ?? null,
		overlapExcluded: suppression.overlapExcluded ?? null,
		overlapExcludedStartedEvents: suppression.overlapExcludedStartedEvents ?? null,
		overlapExcludedReleasedEvents: suppression.overlapExcludedReleasedEvents ?? null,
		staleReportsDiscarded: suppression.suppressionStaleReportsDiscarded ?? null,
		incompleteReportsDiscarded: suppression.suppressionIncompleteReportsDiscarded ?? null,
		captureLive: suppression.audioShareCaptureLive ?? null,
		audioShareSeparationProven: suppression.audioShareSeparationProven ?? null,
		audioShareCaptureEstablished: suppression.audioShareCaptureEstablished ?? null,
		// Engine send-gate verdict: direct-live/suppressed
		// above derive from this one judgment; a rejected or
		// absent gate beside proven/established legs is a
		// stopped share, and contradictory reports are named
		// + counted here instead of reading live.
		audioShareSendGate: suppression.audioShareSendGate ?? null,
		audioShareSendGateLive: suppression.audioShareSendGateLive ?? null,
		audioShareSendGateRejection: suppression.audioShareSendGateRejection ?? null,
		audioShareSendGateRejectedEvents: suppression.audioShareSendGateRejectedEvents ?? null,
		audioShareSendGateLastRejection: suppression.audioShareSendGateLastRejection ?? null,
		audioShareCaptureActivity: suppression.audioShareCaptureActivity ?? null,
		identityRefusals: suppression.identityRefusals ?? null,
		identityRefusalNotSelected: suppression.identityRefusalNotSelected ?? null,
		identityRefusalExited: suppression.identityRefusalExited ?? null,
		identityRefusalPidReused: suppression.identityRefusalPidReused ?? null,
		identityRefusalOwnTree: suppression.identityRefusalOwnTree ?? null,
		identityRefusalUnverified: suppression.identityRefusalUnverified ?? null,
		identityRefusalNameMismatch: suppression.identityRefusalNameMismatch ?? null,
		identityRefusalNameMissing: suppression.identityRefusalNameMissing ?? null,
		identityRefusalOther: suppression.identityRefusalOther ?? null,
		identityRefusalLastKind: suppression.identityRefusalLastKind ?? null,
		identityRefusalLastErrorCode: suppression.identityRefusalLastErrorCode ?? null,
		hopPeaks: diag?.hopPeaks ?? null,
		pcmWriterDroppedBlocks: diag?.pcmWriterDroppedBlocks ?? null,
		pcmWriterDroppedBytes: diag?.pcmWriterDroppedBytes ?? null,
		captureStopping: suppression.audioShareCaptureStopping ?? null,
		proofStopEvents: suppression.audioShareProofStopEvents ?? null,
		proofEpisode: suppression.audioShareProofEpisode ?? null,
		shareDirectPcmDroppedEvents: suppression.shareDirectPcmDroppedEvents ?? null,
		discordSharePcmDroppedEvents: suppression.discordSharePcmDroppedEvents ?? null,
		staleEnginePcmChunksDropped: suppression.staleEnginePcmChunksDropped ?? null,
		engineGeneration: suppression.engineGeneration ?? null,
		retiringCaptureCount: diag?.retiringCaptureCount ?? null,
		retiringCaptureReapedEvents: diag?.retiringCaptureReapedEvents ?? null,
		shareCaptureStopPendingMs: diag?.shareCaptureStopPendingMs ?? null,
		retiringCapturePendingMs: diag?.retiringCapturePendingMs ?? null,
		retiringCaptureSource: diag?.retiringCaptureSource ?? null,
		retiringNoSendSources: diag?.retiringNoSendSources ?? null,
		retiringEpisodeEvents: diag?.retiringEpisodeEvents ?? null,
		retiringExpiryEvents: diag?.retiringExpiryEvents ?? null,
		retiringRecoveryEvents: diag?.retiringRecoveryEvents ?? null,
		retiringDiscardedEvents: diag?.retiringDiscardedEvents ?? null,
		atMs: suppression.atMs,
		stale: suppression.suppressionStale ?? null,
	};
}

/** Material suppression identity for bridge broadcasts:
 * verdict/ids/routes/counters/generation changes push at
 * once (including via the 1 Hz diagnostics snapshot when a
 * state event was lost); peak/age churn does not. */
function suppressionMaterialKey(): string {
	// Shared material key (StudioEngine owner) includes the
	// separation-proof tuple/generation/discard counters, so a
	// proof flip healed by diagnostics broadcasts at once.
	// Retiring count/reaped and the pending-stop deadline
	// crossing are material too (pending age itself churns
	// every second and stays out of the key).
	const diag = studioEngine.getLatencyDiagnostics();
	const retiringKey = [
		diag?.retiringCaptureCount ?? '',
		diag?.retiringCaptureSource ?? '',
		(diag?.retiringNoSendSources ?? []).join(','),
		(diag?.retiringCapturePendingMs ?? 0) > 5000 ? 'retiring-stop-overdue' : '',
	].join('|');
	return `${suppressionMaterialKeyOf(studioEngine.getSuppressionState())}|${retiringKey}`;
}

/** PCM routing hop evidence, one producer for bridge state
 * and engine status. The settings diagnostics read engine
 * status at 1 Hz; riding that read (instead of a bridge-state
 * poll) keeps a settings window from registering itself as a
 * studio window just to look at counters. Typed by the shared
 * contract, so a dropped/renamed counter fails compilation
 * here rather than silently vanishing from the UI. */
function pcmRoutingSnapshot(): StudioPcmRoutingSnapshot {
	const pcmParser = studioEngine.getPcmParserCounters();
	const claim = pcmTargetClaim.snapshot();
	const deferred = discordPcmDeferred.counters();
	return {
		...claim,
		forwardedFrames: pcmForwardedFrames,
		droppedNoTargetFrames: pcmDroppedNoTargetFrames,
		targetStealsPrevented: claim.counters.targetStealsPrevented,
		targetClaims: claim.counters.targetClaims,
		bus1ForwardedFrames,
		bus1ForwardedVoiceTargetFrames,
		bus1ForwardedMicTestTargetFrames,
		bus1ForwardedMonitorTargetFrames,
		bus1DroppedNoTargetFrames,
		bus1DroppedNoTargetWhileMicTestFrames,
		bus1DroppedActivityGateFrames,
		bus1ForwardedDiscordTargetFrames,
		bus252ForwardedFrames,
		bus252ForwardedVoiceTargetFrames,
		bus252ForwardedDiscordTargetFrames,
		bus252ForwardedMicTestTargetFrames,
		bus252DroppedNoTargetFrames,
		bus252DroppedTargetDestroyedFrames,
		bus2ForwardedFrames,
		bus2DroppedNoTargetFrames,
		bus2DroppedGateFrames,
		discordPcmDroppedNotSendingFrames,
		discordPcmDeferredFrames: deferred.deferredFrames,
		discordPcmDeferredFlushes: deferred.flushes,
		discordPcmDeferredDroppedFrames: deferred.droppedCapFrames,
		discordPcmDeferredExceptions: deferred.exceptions,
		activityOwners: activityAggregator.activityOwners(),
		engineMasterDroppedFrames: studioEngine.getMasterPcmDroppedFrames(),
		engineDiscordMasterDroppedFrames: studioEngine.getDiscordMasterPcmDroppedFrames(),
		enginePcmCorruptHeaderResyncs: pcmParser.pcmCorruptHeaderResyncs,
		enginePcmResyncDiscardedBytes: pcmParser.pcmResyncDiscardedBytes,
		enginePcmUnknownBusFrames: pcmParser.pcmUnknownBusFrames,
		enginePcmCallbackExceptions: pcmParser.pcmCallbackExceptions,
		pcmCredit: pcmCreditGate.snapshot(),
	};
}

function bridgeState(): unknown {
	const settings = cachedProfile?.settings;
	const diag = studioEngine.getLatencyDiagnostics();
	return {
		activity: {inCall: lastActivity.inCall, liveSharing: lastActivity.liveSharing},
		pcmRouting: pcmRoutingSnapshot(),
		bridgeStateVolatileBroadcastsSuppressed,
		// Retiring capture evidence at top level (renderer
		// reach): source, count, reaped, pending age, named
		// no-send sources, episode/expiry/recovery/discarded
		// counters. Null = not yet reported (unknown).
		retiring: {
			source: diag?.retiringCaptureSource ?? null,
			count: diag?.retiringCaptureCount ?? null,
			reapedEvents: diag?.retiringCaptureReapedEvents ?? null,
			pendingMs: diag?.retiringCapturePendingMs ?? null,
			noSendSources: diag?.retiringNoSendSources ?? null,
			episodeEvents: diag?.retiringEpisodeEvents ?? null,
			expiryEvents: diag?.retiringExpiryEvents ?? null,
			recoveryEvents: diag?.retiringRecoveryEvents ?? null,
			discardedEvents: diag?.retiringDiscardedEvents ?? null,
		},
		settings: {
			publishSeparateTracks: FIXED_STUDIO_SETTINGS.publishSeparateTracks,
			// Gate 1 synthesizes the canonical fixed-track ->
			// Master route in the runtime projection, so Master
			// is routed by gate alone. Depending on cachedProfile
			// made desired=false whenever bridge state was read
			// before any profile/activity IPC landed (join race),
			// latching no-publication until an unrelated profile
			// event. A fixed-input capture failure is explicit
			// no-send, never a silent standard mic
			// (audio-share-only may still publish its direct
			// share track); PCM absence still gates publish.
			masterRouted: fixedTrackRoutedToMaster(),
			fixedInputError: studioEngine.getFixedInputError(),
			// Gate-ack latch owner snapshot (StudioEngine is the
			// sole owner; renderer mirrors this, incl. after a
			// renderer reload or engine respawn recovery).
			gateAck: studioEngine.getGateAckSnapshot(),
			// Screen suppression report lease + ack counters:
			// named failure evidence reaches the renderer
			// (diagnostics/mixer) instead of vanishing.
			screenReport: screenReportBridgeSnapshot(),
			// Screen-share direct audio is live: the audio-share
			// direct track must not also publish (it would be
			// silent, main suppresses its PCM). Part of the
			// bridge restart key renderer-side.
			screenShareAudioDirect: lastActivity.screenShareAudioDirect === true,
			musicPreset: FIXED_STUDIO_SETTINGS.musicPreset,
			audioBitrateKbps: FIXED_STUDIO_SETTINGS.audioBitrateKbps,
			maxTracks: FIXED_STUDIO_SETTINGS.maxTracks,
			trackFallback: FIXED_STUDIO_SETTINGS.trackFallback,
			// Audio share is the designated output shared as
			// screen share without video, direct, bypassing
			// routing/master/PTT; other audio exits via Master
			// OUT. No destination/track-name choice.
			audioShare: {
				// Intent vs effective are separate fields: a
				// single enabled made a blocked proof drop the
				// placeholder card + self_stream with the audio.
				// intentEnabled = saved intent (card/self_stream
				// follow it, fail-open black). enabled =
				// effective audio enable = intent AND the engine
				// send gate live (needed && proven && established,
				// audioShareEffectiveEnabled): unevaluated /
				// no-verdict intent never reads enabled=true, so
				// the direct audio track cannot publish before
				// separation proof. Blocked/stale proof likewise
				// unpublishes/mutes it instead of sending own
				// playback, bus-2 PCM forwarding stays proof-gated
				// fail-closed (onShareDirectPcm), and the proven
				// tuple republishes audio beside the card. Proof
				// evaluation is activity-driven, so disabled-while-
				// unevaluated cannot deadlock it.
				intentEnabled: settings?.audioShareEnabled ?? false,
				enabled: audioShareEffectiveEnabled(
					settings?.audioShareEnabled ?? false,
					studioEngine.getSuppressionState(),
				),
				// Session-boundary init evidence: resets>0 with
				// enabled=false at app start names the persisted-ON
				// reset; outputPreservedResets proves the
				// designation survived it.
				sessionInit: {...audioShareSessionInitCounters},
				proofShareable: studioEngine.getSuppressionState()?.audioShareProofShareable ?? null,
				proofCode: studioEngine.getSuppressionState()?.audioShareProofCode ?? null,
				proofReason: studioEngine.getSuppressionState()?.audioShareProofReason ?? null,
				// Separation-proof counters, cumulative across
				// engine generations (main-owned): the external
				// evidence that re-evaluation actually happens.
				proofCounters: {
					evaluations:
						studioEngine.getSuppressionState()?.audioShareProofEvaluations ?? null,
					blockedEvents:
						studioEngine.getSuppressionState()?.audioShareProofBlockedEvents ?? null,
					resumedEvents:
						studioEngine.getSuppressionState()?.audioShareProofResumedEvents ?? null,
					proofAgeMs:
						studioEngine.getSuppressionState()?.audioShareProofAgeMs ?? null,
					staleEvents:
						studioEngine.getSuppressionState()?.audioShareProofStaleEvents ?? null,
					spawnAttempts:
						studioEngine.getSuppressionState()?.audioShareSpawnAttempts ?? null,
					spawnFailures:
						studioEngine.getSuppressionState()?.audioShareSpawnFailures ?? null,
					spawnKindUnresolved:
						studioEngine.getSuppressionState()?.audioShareSpawnKindUnresolved ?? null,
					spawnThreadNotStarted:
						studioEngine.getSuppressionState()?.audioShareSpawnThreadNotStarted ?? null,
					spawnThreadFinished:
						studioEngine.getSuppressionState()?.audioShareSpawnThreadFinished ?? null,
					spawnLastFailureReason:
						studioEngine.getSuppressionState()?.audioShareSpawnLastFailureReason ?? null,
					wasapiOpenFailures:
						studioEngine.getSuppressionState()?.audioShareWasapiOpenFailures ?? null,
					wasapiOpenLastStage:
						studioEngine.getSuppressionState()?.audioShareWasapiOpenLastStage ?? null,
					wasapiOpenLastErrorCode:
						studioEngine.getSuppressionState()?.audioShareWasapiOpenLastErrorCode ?? null,
					// Proof generation the verdict is bound to +
					// verdicts discarded for generation mismatch:
					// without these the renderer could not show
					// that stale-generation proof was thrown away.
					generation:
						studioEngine.getSuppressionState()?.audioShareProofGeneration ?? null,
					discardedEvents:
						studioEngine.getSuppressionState()?.audioShareProofDiscardedEvents ?? null,
					captureLive: studioEngine.getSuppressionState()?.audioShareCaptureLive ?? null,
					proofStopEvents:
						studioEngine.getSuppressionState()?.audioShareProofStopEvents ?? null,
					episode:
						studioEngine.getSuppressionState()?.audioShareProofEpisode ?? null,
					captureStopping:
						studioEngine.getSuppressionState()?.audioShareCaptureStopping ?? null,
					incompleteReportsDiscarded:
						studioEngine.getSuppressionState()?.suppressionIncompleteReportsDiscarded ?? null,
					sendGate: studioEngine.getSuppressionState()?.audioShareSendGate ?? null,
					sendGateLive: studioEngine.getSuppressionState()?.audioShareSendGateLive ?? null,
					sendGateRejectedEvents:
						studioEngine.getSuppressionState()?.audioShareSendGateRejectedEvents ?? null,
					sendGateLastRejection:
						studioEngine.getSuppressionState()?.audioShareSendGateLastRejection ?? null,
					shareDirectPcmDroppedEvents:
						studioEngine.getSuppressionState()?.shareDirectPcmDroppedEvents ?? null,
					discordSharePcmDroppedEvents:
						studioEngine.getSuppressionState()?.discordSharePcmDroppedEvents ?? null,
					staleEnginePcmChunksDropped:
						studioEngine.getSuppressionState()?.staleEnginePcmChunksDropped ?? null,
				},
				proofEngineGeneration:
					studioEngine.getSuppressionState()?.engineGeneration ?? null,
				suppression: suppressionBridgeSnapshot(),
				destination: 'both',
				trackName: 'オーディオ共有',
				outputName: settings?.audioShareOutput?.name ?? null,
				outputId: settings?.audioShareOutput?.id ?? null,
				outputGroup: settings?.audioShareOutput?.group ?? null,
				channelPairStart: settings?.audioShareOutput?.channelPairStart ?? null,
			},
			// Bus 1 is Master OUT (one stereo track); bus 2 is
			// direct share audio. No other bus is published.
			// Low-spec hooks for encode/preview/meter consumers:
			// tier-capped video size/fps/bitrate, preview + meter
			// throttling, simulcast layers, thumbnail cap and
			// animation/decorative switches. Consumers apply
			// these caps; voice audio is never capped.
			lowSpec:
				settings != null
					? lowSpecHooks(settings, studioEngine.getTierOverride() ?? undefined, detectedMachine)
					: null,
			currentTierReason,
		},
	};
}

/**
 * Audio share -> engine activity. Enabled + designated is
 * direct-share state, not a live send by itself: outside a
 * call / screen share / Discord sending it captures and
 * publishes nothing. The engine starts the designated-output
 * capture when a real send goes live (and stops it with it).
 */
function syncAudioShareActivity(profile: StudioProfile): void {
	const enabled =
		profile.settings.audioShareEnabled === true && profile.settings.audioShareOutput != null;
	applyActivityReport({source: 'share', shareAudioDirect: enabled}, profile);
}

let lastBridgeStateJson = '';
let lastSuppressionMaterialKey = '';
let bridgeStateVolatileBroadcastsSuppressed = 0;
/** Material key: counters/ages/peaks/routing tallies
 * excluded; verdicts, ids, routes, retiring source/count
 * and screen-report ownership stay material. Volatile-only
 * changes are diagnostics (1 Hz status read), never a
 * broadcast: they drove renderer reconcile into the
 * thousands and main load amplified itself. */
const BRIDGE_VOLATILE_KEY =
	/(?:Counters|counters|AgeMs|AtMs|Events|Evaluations|Episodes|Expiries|PeakDb|Seq)$|^(?:pcmRouting|sessionInit|proofCounters|hopPeaks|pendingMs|audioShareWantedGeneration|identityRefusals|bridgeStateVolatileBroadcastsSuppressed)$|^identityRefusal(?!Last)|^identityProbe(?!Last)|^(?:fixedFaderGainDb|fixedSendGainDb|fixedSendEffectiveGainDb|busFaderGainDb)$|^pcmWriterDropped|^audioShareWasapiOpen(?:Failures|TargetIdentity|DeviceResolve|ClientActivate|MixFormat|StreamInitialize|CaptureService|StreamStart)$/;
export function bridgeStateMaterialKey(state: unknown): string {
	return JSON.stringify(state, (key, value) =>
		BRIDGE_VOLATILE_KEY.test(key) ? undefined : value,
	);
}
function broadcastBridgeState(): void {
	const state = bridgeState();
	const json = bridgeStateMaterialKey(state);
	if (json === lastBridgeStateJson) {
		bridgeStateVolatileBroadcastsSuppressed += 1;
		return;
	}
	lastBridgeStateJson = json;
	pruneRegisteredWindows();
	const targets =
		registeredWindowIds.size > 0
			? [...registeredWindowIds]
					.map((id) => windowByWebContentsId(id))
					.filter((win): win is BrowserWindow => win != null)
			: BrowserWindow.getAllWindows().filter(
					(win) => !win.isDestroyed() && win.getTitle() !== 'Fluxer Studio 設定',
				);
	for (const win of targets) {
		win.webContents.send('fluxer-studio:bridge-state-changed', state);
	}
}

/**
 * Proof-expiry / stale-report watchdog: suppression verdicts
 * arrive on change + 1 Hz diagnostics, but if the engine
 * hangs after a Proven verdict no event ever arrives to
 * unpublish the direct track. Re-read the material key at
 * 250 ms; when freshness expiry (proof-stale) or a PCM-drop
 * counter moves it, broadcast so renderer bridge enable
 * follows the named stop without waiting for an event that
 * may never come. Recovery is the next fresh complete
 * report, which broadcasts through the event path.
 */
let suppressionExpiryTimer: ReturnType<typeof setInterval> | null = null;
function armSuppressionExpiryWatchdog(): void {
	if (suppressionExpiryTimer != null) return;
	suppressionExpiryTimer = setInterval(() => {
		if (screenReportLease.expireIfStale(leaseNowMs())) {
			clearScreenReportContribution('screen-report-lease-expired');
		}
		if (
			lastDiscordPcmContainedShare &&
			!audioShareProofProvenState(studioEngine.getSuppressionState())
		) {
			// Share left the proven state for any reason
			// (blocked, expired, not-evaluated after unwanted /
			// screen-priority, capture stopping): the queued
			// share-containing backlog must not play out.
			flushDiscordShareBacklog();
			lastDiscordPcmContainedShare = false;
		}
		const key = suppressionMaterialKey();
		if (key !== lastSuppressionMaterialKey) {
			lastSuppressionMaterialKey = key;
			broadcastBridgeState();
		}
	}, 250);
	suppressionExpiryTimer.unref?.();
}

/** Last forwarded Discord frame contained direct share:
 * its departure (252 -> 253, or a blocked proof report)
 * flushes the queued share-containing send backlog. */
let lastDiscordPcmContainedShare = false;

/** Flush the queued share-containing Discord backlog under
 * its share counter and clear the flag. Every send-ending
 * path (proof flip, gate close, leave, disconnect, token
 * clear/replace) must run this BEFORE the adapter stop
 * drains the rest, or the share bytes vanish into the
 * generic dropped counter and the stale flag charges the
 * next send episode's Master backlog to the share counter. */
function flushQueuedDiscordShareBacklog(): void {
	if (!lastDiscordPcmContainedShare) return;
	flushDiscordShareBacklog();
	lastDiscordPcmContainedShare = false;
}
// Decision (flush-time sending recheck, share-backlog flush,
// accepted-only flag) lives in DiscordPcmDeferredQueue so it is
// behavior-testable; this wiring only supplies main's state and
// effects (closures read the live lets; one deps object, no
// per-frame allocation). Only the displayed Discord send gain
// applies on top of the tap.
const discordPcmFrameDeps: DiscordPcmFrameDeps = {
	isSending: () => isDiscordVoiceSendGateOpen() && lastActivity.discordSending,
	flushQueuedShareBacklog: flushQueuedDiscordShareBacklog,
	flushShareBacklog: flushDiscordShareBacklog,
	lastContainedShare: () => lastDiscordPcmContainedShare,
	setLastContainedShare: (value) => {
		lastDiscordPcmContainedShare = value;
	},
	push: (frame, share) => {
		const accepted = pushDiscordPcm(
			scaleDiscordSendPcm(frame, cachedProfile?.discord.gainDb ?? 0),
			share,
		);
		discordSendTap.noteAdapterPush(accepted, leaseNowMs());
		return accepted;
	},
	noteDroppedNotSending: () => {
		discordPcmDroppedNotSendingFrames += 1;
		discordSendTap.noteDroppedNotSending(
			isDiscordVoiceSendGateOpen(),
			lastActivity.discordSending,
		);
	},
};
function handleDiscordPcm(samples: Float32Array, containsShare: boolean): void {
	handleDeferredDiscordPcmFrame(samples, containsShare, discordPcmFrameDeps);
}
const studioEngine = new StudioEngine({
	// Latch transitions reach the renderer mirror immediately,
	// even when recovery was proven owner-side after a respawn
	// with no renderer gate report in flight.
	onGateAckChange: () => broadcastBridgeState(),
	onMasterPcm: (samples, stamp) => {
		// Master OUT (bus 1) is the one signal for the Fluxer
		// track, local Monitor playback and the mic-test return.
		// Forward while any of those listeners is live; the
		// localMonitor flag tells the renderer monitor player
		// (subscribed always) that this frame is for local
		// playback too, while publish-only frames stay unflagged
		// so monitoring never starts by itself in a call.
		// While the mic test runs its own player renders Master
		// OUT (with test gain/delay); suppress the Monitor flag
		// so the same signal is not played twice locally.
		pcmConsumerLease.noteOffered(1, leaseNowMs());
		const localMonitor =
			lastActivity.micTestMonitor !== true &&
			cachedProfile != null &&
			localMonitorPlaybackEnabled(projectRuntimeProfile(cachedProfile).routes);
		if (
			lastActivity.liveSharing ||
			lastActivity.inCall ||
			lastActivity.micTestMonitor === true ||
			localMonitor
		) {
			queuePcmForRenderer(1, 2, samples, {localMonitor, masterStamp: stamp, offeredAlreadyCounted: true});
		} else {
			// Engine emitted Master PCM but main's activity
			// aggregate has no live listener: counted, never
			// silent — this drop was indistinguishable from
			// engine PCM absence in every counter.
			bus1DroppedActivityGateFrames += 1;
			pcmConsumerLease.noteDrop(1, 'activity-gate');
		}
	},
	onShareDirectPcm: (samples) => {
		// Designated-output audio share (bus 2), bypassing
		// routing/master/PTT. Screen-share direct wins: never
		// forward both directs. Fresh Proven tuple required
		// (not merely unblocked): not-evaluated / unknown
		// proof forwards nothing.
		// H-6: same five conditions, each counted individually
		// (Bus2ShareGate) instead of one all-stop counter.
		pcmConsumerLease.noteOffered(2, leaseNowMs());
		if (
			bus2ShareGate.evaluate(
				{
					inCallOrSharing: lastActivity.liveSharing || lastActivity.inCall,
					audioShareEnabled: cachedProfile?.settings.audioShareEnabled === true,
					outputDesignated: cachedProfile?.settings.audioShareOutput != null,
					proofProven: audioShareProofProvenState(studioEngine.getSuppressionState()),
					screenDirectAbsent: lastActivity.screenShareAudioDirect !== true,
				},
				leaseNowMs(),
			)
		) {
			queuePcmForRenderer(2, 2, samples, {offeredAlreadyCounted: true});
		} else {
			bus2DroppedGateFrames += 1;
			pcmConsumerLease.noteDrop(2, 'share-gate');
		}
	},
	onDiscordPcm: (samples, containsShare) => {
		// Fluxer priority: bus1/2 already forwarded
		// synchronously in this chunk; Discord tap queues
		// one microtask later, order preserved, Master not
		// duplicated (same engine master stage, gain only).
		discordSendTap.noteGenerated(containsShare, leaseNowMs());
		deferDiscordPcm(() => handleDiscordPcm(samples, containsShare));
	},
	onBlacklistSlots: (slotIds, reason) => persistBlacklistedSlots(slotIds, reason),
	onEvent: (event) => {
		if (
			(event.type === 'suppression-state' || event.type === 'latency-diagnostics') &&
			lastDiscordPcmContainedShare &&
			!audioShareProofProvenState(studioEngine.getSuppressionState())
		) {
			flushDiscordShareBacklog();
			lastDiscordPcmContainedShare = false;
		}
		if (event.type === 'suppression-state' || event.type === 'latency-diagnostics') {
			armSuppressionExpiryWatchdog();
			// Separation-proof / suppression verdict changed:
			// bridge effective audio-share enable and the
			// suppression snapshot follow immediately. The 1 Hz
			// diagnostics snapshot heals a lost state event;
			// material-key gating keeps peak/age churn from
			// pushing bridge state every second.
			const key = suppressionMaterialKey();
			if (event.type === 'suppression-state' || key !== lastSuppressionMaterialKey) {
				lastSuppressionMaterialKey = key;
				broadcastBridgeState();
			}
		}
		if (
			(event.type === 'error' && event.source === 'voice-mic') ||
			(event.type === 'capture-recovered' && event.source === 'voice-mic')
		) {
			broadcastBridgeState();
		}
		if (event.type === 'levels' && lastActivity.metersVisible === true) {
			// Meter push (2026-12-14): levels go straight to visible
			// windows at the engine's tier-capped rate (high 60 fps)
			// instead of waiting for the renderer's 250 ms status
			// poll, which capped meters at ~4 fps. Hidden/minimized
			// windows and stored/off-screen meter surfaces get
			// nothing (engine also stops emitting); audio/PCM paths
			// above are unaffected. The renderer coalesces to rAF and
			// drops intermediates, so this never queues up.
			pruneRegisteredWindowsThrottled();
			const meterWindowIds = [...metersVisibleByWindow.entries()]
				.filter(([, bySource]) => [...bySource.values()].some(Boolean))
				.map(([id]) => id);
			// Only windows that reported a visible meter surface get
			// levels; fallback to visible windows only when no surface
			// has registered yet (legacy/internal reports).
			const targets =
				meterWindowIds.length > 0
					? meterWindowIds
							.map((id) => windowByWebContentsId(id))
							.filter((win): win is BrowserWindow => win != null)
					: BrowserWindow.getAllWindows();
			for (const win of targets) {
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
		if (
			event.type === 'editor-closed' &&
			typeof event.x === 'number' && Number.isFinite(event.x) &&
			typeof event.y === 'number' && Number.isFinite(event.y)
		) {
			// Remember popup position per slot for next open. Merge onto
			// the LATEST profile (deferred drag edit included): basing
			// this on cachedProfile and adopting it as persisted used
			// to silently discard a pending mixer edit.
			try {
				const c = getConfiguredUserDataPaths();
				const base = c != null ? latestProfile(c.base) : (deferredProfileSave.pending ?? cachedProfile);
				if (base != null) {
					const updated: StudioProfile = {...base, settings: {...base.settings,
						pluginEditorPositions: {...(base.settings.pluginEditorPositions ?? {}), [event.slotId]: {x: event.x, y: event.y}}}};
					try {
						cachedProfile = c != null ? saveStudioProfile(c.base, updated) : updated;
						deferredProfileSave.adoptPersisted();
					} catch {
						cachedProfile = updated;
						deferredProfileSave.schedule(updated);
						/* best-effort; deferred flush retries */
					}
				}
			} catch {
				/* position memory is best-effort; never break the engine event path */
			}
		}
		if (event.type === 'plugin-state') {
			// External VST3 state capture (editor close / endEdit
			// debounce / unload, incl. controller state in the
			// blob). Merge onto the LATEST profile (pending drag
			// edit included) and persist via the deferred save
			// (backoff retry on failure). No engine configure:
			// the live instance already holds this state and the
			// chain key excludes stateBase64, so no rebuild loop;
			// adoptProfile keeps a restart restoring it.
			try {
				const c = getConfiguredUserDataPaths();
				const base = c != null ? latestProfile(c.base) : (deferredProfileSave.pending ?? cachedProfile);
				if (base != null) {
					const merged = mergePluginStateIntoProfile(base, event.slotId, event.stateBase64);
					if (merged != null) {
						cachedProfile = merged;
						deferredProfileSave.schedule(merged);
						studioEngine.adoptProfile(merged);
					}
				}
			} catch (error) {
				logger.warn('Failed to merge plug-in state', {
					slotId: event.slotId,
					message: error instanceof Error ? error.message : String(error),
				});
			}
		}
		if (event.type === 'silence-warning' && event.silent) {
			logger.warn('Studio engine silence warning', {source: event.source, message: event.message});
		}
	},
});

/**
 * Record a crash strike for an identified culprit slot and, on a
 * repeat, append it to the persisted blacklist (keyed by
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
	let unsaved: StudioProfile | null = null;
	try {
		const configured = getConfiguredUserDataPaths();
		const current =
			configured != null
				? latestProfile(configured.base)
				: (deferredProfileSave.pending ?? cachedProfile ?? defaultStudioProfile());
		const blacklist = new Set(current.vst3Blacklist);
		const strikes: Record<string, number> = {...(current.vst3CrashStrikes ?? {})};
		let changed = false;
		for (const slotId of slotIds) {
			const slot = allInsertSlots(current).find((candidate) => candidate.id === slotId);
			// Built-in inserts are never blacklisted (no file, cannot crash).
			if (slot == null || isBuiltinSlot(slot)) continue;
			const key = vst3BlacklistKey(slot);
			// Only REPEATED identified crashes blacklist (deep-hosting):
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
		unsaved = {...current, vst3Blacklist: [...blacklist], vst3CrashStrikes: strikes};
		if (configured == null) throw new Error('User data path is not configured yet');
		const profile = saveStudioProfile(configured.base, unsaved);
		deferredProfileSave.adoptPersisted();
		cachedProfile = profile;
		logger.warn('Recorded studio plugin crash strike / blacklist', {slotIds, reason, strikes});
		return profile;
	} catch (error) {
		// Strike save failure must not lose the strike: keep it
		// in memory as the pending deferred profile (backoff
		// retry) and return it so the restart already
		// configures with the strike/blacklist applied.
		logger.warn('Failed to persist studio plugin blacklist; strike retained in memory', {
			message: error instanceof Error ? error.message : String(error),
		});
		if (unsaved != null) {
			cachedProfile = unsaved;
			deferredProfileSave.schedule(unsaved);
			return unsaved;
		}
		return null;
	}
}

/**
 * App-quit teardown: stop the native studio engine immediately and
 * disconnect the Discord Bot. Registered from index.ts will-quit so
 * close-to-quit never leaves the engine/Bot running (2026-12-14).
 */
export function shutdownStudio(): void {
	// Exit flush: a drag edit still inside its debounce window must
	// reach disk before teardown. Failure is logged with its real
	// reason; teardown proceeds either way.
	try {
		flushDeferredProfileSave();
	} catch (error) {
		logger.warn('Failed to flush deferred studio profile save on exit', {
			message: error instanceof Error ? error.message : String(error),
		});
	}
	lastActivity = activityAggregator.reset();
	flushQueuedDiscordShareBacklog();
	studioEngine.shutdownNow();
	disconnectDiscordBot();
	releasePcmTargetClaimKind('discord');
}


/**
 * Explicit editor open/focus is a user retry: clear this slot's
 * blacklist entries (per-plugin key, legacy classId, legacy path for
 * non-shell) and reconfigure, so a false-positive entry can never
 * block the editor. Returns the profile + whether anything cleared.
 */
function clearBlacklistForPlugin(
	pluginPath: string,
	classId: string | null,
): {profile: StudioProfile; cleared: boolean} {
	const configured = getConfiguredUserDataPaths();
	const current = configured != null ? latestProfile(configured.base) : (cachedProfile ?? defaultStudioProfile());
	const base = pluginPath.split(/[\\/]/).pop()?.toLowerCase() ?? '';
	const key = `${classId ?? ''}|${base}`.toLowerCase();
	const isShell = /waveshell/iu.test(pluginPath);
	const matches = (entry: string): boolean => {
		const e = entry.toLowerCase();
		if (classId != null && (e === key || e === classId.toLowerCase())) return true;
		if (!isShell && e === pluginPath.toLowerCase()) return true;
		return false;
	};
	const kept = current.vst3Blacklist.filter((entry) => !matches(entry));
	const strikes = Object.fromEntries(
		Object.entries(current.vst3CrashStrikes ?? {}).filter(([entryKey]) => !matches(entryKey)),
	);
	const strikesCleared = Object.keys(strikes).length !== Object.keys(current.vst3CrashStrikes ?? {}).length;
	if (kept.length === current.vst3Blacklist.length && !strikesCleared) return {profile: current, cleared: false};
	const unsaved: StudioProfile = {...current, vst3Blacklist: kept, vst3CrashStrikes: strikes};
	let profile: StudioProfile;
	try {
		profile = configured != null ? saveStudioProfile(configured.base, unsaved) : unsaved;
		deferredProfileSave.adoptPersisted();
	} catch (error) {
		// Explicit retry must not fail on a save error: keep the
		// cleared state in memory and retry persistence deferred.
		logger.warn('Failed to persist blacklist clear; retained in memory', {
			message: error instanceof Error ? error.message : String(error),
		});
		profile = unsaved;
		deferredProfileSave.schedule(unsaved);
	}
	cachedProfile = profile;
	studioEngine.configure(profile);
	logger.info('Cleared blacklist entry for explicit retry', {pluginPath, classId});
	return {profile, cleared: true};
}

function clearBlacklistForSlot(slotId: string): {profile: StudioProfile; cleared: boolean} {
	const configured = getConfiguredUserDataPaths();
	const current = configured != null ? latestProfile(configured.base) : (cachedProfile ?? defaultStudioProfile());
	const slot = allInsertSlots(current).find((candidate) => candidate.id === slotId);
	if (slot == null || isBuiltinSlot(slot)) {
		return {profile: current, cleared: false};
	}
	return clearBlacklistForPlugin(slot.path, slot.classId);
}

export function registerStudioIpcHandlers(): void {
	if (registered) return;
	registered = true;
	ensureMainLoopDebug();
	const dataBase = (): string => {
		const configured = getConfiguredUserDataPaths();
		if (configured == null) throw new Error('User data path is not configured yet');
		return configured.base;
	};

	const currentProfile = (): StudioProfile => {
		const profile = latestProfile(dataBase());
		cachedProfile = profile;
		setDiscordNotificationsEnabled(profile.discord.notificationsEnabled !== false);
		return profile;
	};

	// Startup order: load the profile before the notification sink
	// and auto-login exist, so a disabled-notifications setting is
	// known before the first Gateway event can arrive. If the data
	// path is not configured yet, the sink retries the load and
	// fails closed until the setting is known.
	try {
		currentProfile();
	} catch {
		// Retried lazily by the sink / auto-login.
	}
	// Adapter-level switch: while OFF, notifications neither
	// accumulate nor deliver (no OFF-period history revival).
	// Unknown profile fails closed until a save/load resolves it.
	setDiscordNotificationsEnabled(cachedProfile?.discord.notificationsEnabled !== false && cachedProfile != null);
	// Machine detection is runtime state: detect the current PC once
	// so the auto tier is right without opening settings, and never
	// reuse facts stored by a legacy profile on another PC.
	ensureMachineDetection();

	// Discord always-on notifications: Gateway events broadcast to every
	// window so the renderer can badge/toast outside Discord mode and
	// open Discord mode at the relevant channel on click.
	// Message activity (channel id only) wakes an open Discord
	// channel immediately; it is data refresh, not a
	// notification, so the notifications toggle does not gate it.
	setDiscordMessageActivitySink((channelId) => {
		for (const win of BrowserWindow.getAllWindows()) {
			if (!win.isDestroyed()) {
				win.webContents.send('fluxer-studio:discord-message-activity', channelId);
			}
		}
	});
	setDiscordNotificationSink((notification) => {
		// Notifications OFF stops delivery too, not only auto-login.
		// Unknown (profile not loadable yet) fails closed instead of
		// leaking a notification the user may have disabled.
		if (cachedProfile == null) {
			try {
				currentProfile();
			} catch {
				return;
			}
		}
		if (cachedProfile?.discord.notificationsEnabled === false) return;
		for (const win of BrowserWindow.getAllWindows()) {
			if (!win.isDestroyed()) {
				win.webContents.send('fluxer-studio:discord-notification', notification);
			}
		}
	});
	// Token-only, no hosting: with a saved token + notifications/auto-login enabled the bot logs in at app
	// start (fixed invisible presence) and is online only while the
	// app runs. Explicit disconnect suppresses auto-login until the
	// user logs in / validates again.
	let discordAutoLoginSuppressed = false;
	const maybeAutoLoginDiscord = (reason: string, knownProfile?: StudioProfile): void => {
		if (discordAutoLoginSuppressed || getDiscordBotState().loggedIn) return;
		try {
			const profile = knownProfile ?? currentProfile();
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

	ipcMain.on(PCM_ACK_CHANNEL, (event, raw: unknown) => handlePcmAck(event.sender.id, raw));
	armPcmConsumerWatchdog();

	ipcMain.handle(STUDIO_IPC_CHANNELS.getProfile, () => {
		// Screen transition flush: a surface opening (settings tab,
		// mixer panel) first lands any deferred drag edit, so it
		// loads the persisted revision instead of a stale snapshot.
		// A flush failure must not block the surface: it loads the
		// pending profile and sees the original failure reason.
		if (deferredProfileSave.pending != null) {
			try {
				flushDeferredProfileSave();
			} catch (error) {
				const pending = deferredProfileSave.pending as StudioProfile;
				cachedProfile = pending;
				return {
					profile: pending,
					source: 'profile',
					error: null,
					persisted: false,
					persistError: error instanceof Error ? error.message : String(error),
				};
			}
		}
		const loaded = loadStudioProfile(dataBase());
		noteLegacyHints(loaded);
		// Session boundary: first load initializes a persisted
		// audio-share ON to OFF (output preserved), so the
		// surface never displays sharing that is not happening.
		const profile = ensureAudioShareSessionInit(loaded.profile, dataBase());
		cachedProfile = profile;
		const result = {...loaded, profile};
		return pendingLegacyScreenShareAppAudio === undefined
			? result
			: {...result, legacyScreenShareAppAudio: pendingLegacyScreenShareAppAudio};
	});
	// One save contract for every surface: {ok, profile, problems,
	// revision} on success, {ok:false, error, profile, problems,
	// revision} on a stale whole-profile conflict. Partial updates
	// ({patch, baseRevision}) merge only the changed fields onto the
	// current profile, so settings/mixer/Discord/share surfaces can
	// no longer revert each other with whole-profile overwrites.
	const handleSaveProfile = (raw: unknown): unknown => {
		const record = raw != null && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
		// Legacy fields in a save payload are migration input only:
		// capture their runtime hints, never persist them. The share
		// picker consumes the app-audio hint by patching it to null.
		if (record != null) {
			const patchRecord = record.patch != null && typeof record.patch === 'object'
				? (record.patch as Record<string, unknown>)
				: null;
			if (
				record.legacyScreenShareAppAudio === null ||
				patchRecord?.legacyScreenShareAppAudio === null ||
				(patchRecord?.settings != null && typeof patchRecord.settings === 'object' &&
					(patchRecord.settings as Record<string, unknown>).screenShareAppAudio === null)
			) {
				legacyScreenShareAppAudioConsumed = true;
				pendingLegacyScreenShareAppAudio = undefined;
			} else {
				noteLegacyHints(legacyProfileHints(patchRecord ?? record));
			}
			// Hint-consumption-only payload (the share picker's
			// {legacyScreenShareAppAudio: null} updateProfile
			// call): acknowledge with the current profile. It is
			// NOT a whole-profile save; migrating it would
			// overwrite the profile with defaults.
			if (
				record.legacyScreenShareAppAudio === null &&
				record.patch == null &&
				record.profile == null &&
				record.settings == null &&
				record.voiceFx == null
			) {
				const profile = deferredProfileSave.pending ?? latestProfile(dataBase());
				cachedProfile = profile;
				return {ok: true, profile, problems: [], revision: profile.revision ?? 0, persisted: true};
			}
		}
		const isPatch =
			record != null &&
			'patch' in record &&
			record.patch != null &&
			typeof record.patch === 'object';
		// Explicit commit of deferred drag edits (drag end / unmount /
		// screen transition): persist whatever is pending, no patch.
		if (record?.flush === true && !isPatch) {
			try {
				const persisted = flushDeferredProfileSave();
				const profile = persisted ?? latestProfile(dataBase());
				cachedProfile = profile;
				return {ok: true, profile, problems: [], revision: profile.revision ?? 0, persisted: true};
			} catch (error) {
				const profile = deferredProfileSave.pending ?? latestProfile(dataBase());
				return {
					ok: false,
					error: error instanceof Error ? error.message : String(error),
					profile,
					problems: [],
					revision: profile.revision ?? 0,
					persisted: false,
				};
			}
		}
		// Continuous drag edits defer only the disk write; discrete
		// edits and whole-profile saves persist immediately, in the
		// original save-then-configure order.
		const deferPersist = isPatch && record?.deferPersist === true;
		let onDisk = (() => { try { return loadStudioProfile(dataBase()).profile; } catch { return null; } })();
		let migrated: StudioProfile;
		if (isPatch) {
			// Merge onto the latest profile: while a drag edit is
			// deferred, the on-disk copy is stale and merging onto it
			// would revert the pending edit.
			const base = deferredProfileSave.pending ?? onDisk;
			if (base == null) throw new Error('Studio profile is not available for a partial update');
			migrated = applyProfilePatch(base, record.patch);
		} else {
			migrated = migrateStudioProfile(raw);
			// A whole-profile save must never silently overwrite a
			// deferred edit: land the pending edit first, then the
			// revision check below judges this save against it.
			if (deferredProfileSave.pending != null) {
				try {
					onDisk = flushDeferredProfileSave() ?? onDisk;
				} catch (error) {
					const pending = deferredProfileSave.pending as StudioProfile;
					return {
						ok: false,
						error: error instanceof Error ? error.message : String(error),
						profile: pending,
						problems: [],
						revision: pending.revision ?? 0,
						persisted: false,
					};
				}
			}
			const rawRevision = typeof record?.revision === 'number' ? record.revision : null;
			if (onDisk != null && rawRevision != null && rawRevision < (onDisk.revision ?? 0)) {
				logger.warn('Rejected stale whole-profile save', {rawRevision, currentRevision: onDisk.revision});
				return {
					ok: false,
					error: 'conflict: profile was changed by another surface; reload before saving',
					profile: onDisk,
					problems: [],
					revision: onDisk.revision ?? 0,
				};
			}
		}
		// Blacklist + crash strikes are main-owned: recorded by the
		// engine crash path, cleared only via explicit main IPC
		// (editor retry / picker retry / clear-all). Renderer-supplied
		// values are ignored on every save, so a stale draft can
		// neither resurrect a cleared entry nor roll back strikes.
		// While deferred, the pending profile already carries the
		// main-owned values (crash recording merges into it too).
		const mainOwnedBase = deferredProfileSave.pending ?? onDisk;
		const profile = mainOwnedBase == null ? migrated : {
			...migrated,
			vst3Blacklist: mainOwnedBase.vst3Blacklist,
			vst3CrashStrikes: mainOwnedBase.vst3CrashStrikes ?? {},
		};
		// Only the current gate's audible surface can raise a
		// current problem; hidden later-gate assignments are
		// preserved without being reported as live faults.
		const problems = [
			...validateRouting(projectRuntimeProfile(profile)).map((problem) => problem.message),
			...captureSelectionProblems(profile),
		];
		let saved: StudioProfile;
		if (deferPersist) {
			// Engine first from memory so the drag is audible exactly
			// as before; the disk write coalesces into one save at
			// drag end. Revision stays at the last persisted value
			// until that save lands.
			saved = profile;
			cachedProfile = saved;
			deferredProfileSave.schedule(saved);
			studioEngine.configure(saved);
		} else {
			// Already migrated above (patch or whole-profile): don't
			// migrate a second time inside the save. Save-then-
			// configure order is preserved for immediate saves.
			try {
				saved = saveStudioProfile(dataBase(), profile, {preMigrated: true});
			} catch (error) {
				// Keep the edit audible and retryable instead of
				// dropping it: it becomes the pending deferred
				// profile, and the caller still sees the original
				// failure reason.
				cachedProfile = profile;
				deferredProfileSave.schedule(profile);
				studioEngine.configure(profile);
				throw error;
			}
			deferredProfileSave.adoptPersisted();
			cachedProfile = saved;
			studioEngine.configure(saved);
		}
		// An in-session save is explicit user state: the
		// session-boundary audio-share initialization must
		// never revert it on a later load.
		audioShareSessionInitialized = true;
		// Broadcasts bridge state itself; a second broadcast here
		// only re-stringified the same state.
		syncAudioShareActivity(saved);
		setDiscordNotificationsEnabled(saved.discord.notificationsEnabled !== false);
		// Auto-login only when this save could change its outcome
		// (enabled flag / token slot). Every mixer/settings save used
		// to re-read + DPAPI-decrypt the secret just to discover the
		// bot was already logged in or still tokenless. App-start and
		// token-save paths call maybeAutoLoginDiscord directly.
		const discordLoginInputsChanged =
			mainOwnedBase == null ||
			mainOwnedBase.discord.notificationsEnabled !== saved.discord.notificationsEnabled ||
			mainOwnedBase.discord.tokenSecretName !== saved.discord.tokenSecretName;
		if (discordLoginInputsChanged && saved.discord.notificationsEnabled === false) {
			// OFF stops delivery AND the session: a bot left logged in
			// (invisible) after the toggle goes off is not "off".
			// Manual login remains available afterwards.
			discordAutoLoginSuppressed = true;
			flushQueuedDiscordShareBacklog();
			disconnectDiscordBot();
			releasePcmTargetClaimKind('discord');
			if (lastActivity.discordSending) {
				applyActivityReport({source: 'discord', discordSending: false}, saved);
			}
		} else if (discordLoginInputsChanged && saved.discord.notificationsEnabled !== false) {
			discordAutoLoginSuppressed = false;
			maybeAutoLoginDiscord('profile-save', saved);
		}
		if (problems.length > 0) {
			logger.warn('Saved studio profile with routing problems for the UI to surface', {problems});
		}
		const persistError = deferredProfileSave.lastError;
		return {
			ok: true,
			profile: saved,
			problems,
			revision: saved.revision ?? 0,
			persisted: !deferPersist,
			...(persistError != null
				? {persistError: persistError instanceof Error ? persistError.message : String(persistError)}
				: {}),
		};
	};
	ipcMain.handle(STUDIO_IPC_CHANNELS.saveProfile, (_event, raw: unknown) => handleSaveProfile(raw));
	ipcMain.handle(STUDIO_IPC_CHANNELS.updateProfile, (_event, raw: unknown) => handleSaveProfile(raw));
	ipcMain.handle(STUDIO_IPC_CHANNELS.bridgeState, (event) => {
		registerStudioWindow(event.sender.id);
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
	// the process keeps running in the background and its result
	// lands in the cache. It is not immortal, though: a hard
	// timeout kills a hung process, and an explicit/force retry
	// after the restart threshold kills and respawns it, so a
	// hang is always recoverable (see Vst3Host). Keyed by module
	// path + fingerprint: a module replaced on disk while an old
	// scan is pending must not inherit its result.
	interface PendingScan {
		readonly promise: Promise<Array<DiscoveredPlugin & {scanError?: string; blacklistCandidate?: boolean}>>;
		readonly startedAtMs: number;
		readonly path: string;
		/** Kill the process tree and settle the scan with an
		 * explicit retryable error at once (a late completion
		 * callback is discarded, so it cannot overwrite the
		 * respawned scan's cache entry). */
		readonly kill: () => void;
		/** Resolves when the scan process itself has exited, so a
		 * respawn does not run two scans of one module at once. */
		readonly exited: Promise<void>;
	}
	const pendingScans = new Map<string, PendingScan>();
	// Scan generations: a force rescan supersedes (cancels) every
	// earlier scan. Superseded scans stop spawning new module scans
	// and their cache/profile writes are discarded; their scan
	// processes are left to the hard timeout / retry restart
	// above, only their results are dropped. Non-force scans
	// never cancel each other.
	let scanGeneration = 0;
	let forceScanGeneration = 0;
	ipcMain.handle(STUDIO_IPC_CHANNELS.scanVst3, async (_event, extraFolders: unknown, forceRescan?: unknown) => {
		if (!isPluginGateOpen()) return [];
		// Scan cache is authoritative: a plain catalog request
		// (picker opening) never spawns a scan process. Only an
		// explicit rescan does: 'explicit' (mixer ↻ / retry click)
		// rescans misses/errors/changed modules, true (settings
		// 強制再スキャン) discards the cache and rescans everything.
		const scanMode = forceRescan === true ? 'force' : forceRescan === 'explicit' ? 'explicit' : 'catalog';
		const force = scanMode === 'force';
		// Catalog requests neither supersede nor are superseded:
		// they only read the cache.
		const generation = scanMode === 'catalog' ? scanGeneration : ++scanGeneration;
		if (force) forceScanGeneration = generation;
		const isCurrentGeneration = (): boolean => generation >= forceScanGeneration;
		const folders = [
			...standardVst3Folders(),
			...(Array.isArray(extraFolders)
				? extraFolders.filter((folder): folder is string => typeof folder === 'string' && folder.length > 0)
					.map((folder) => path.resolve(folder))
				: []),
		];
		// One entry per module file here; a WaveShell module expands to
		// one entry per contained Waves plugin after the engine scan.
		const modules = await scanVst3FoldersAsync(folders);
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
		// Throwaway-process scan per module: a crashing or hanging
		// module cannot take down the app; the failure stays a
		// visible, retryable scan error on that module only and
		// never blacklists it.
		type ScannedPlugin = DiscoveredPlugin & {scanError?: string; blacklistCandidate?: boolean};
		// Scan cache (path+size+mtime): unchanged modules never
		// re-run the throwaway scan process; a changed module
		// (including a WaveShell update) rescans exactly once.
		// Parallelism is bounded so a large plugin folder cannot
		// saturate a low-spec machine.
		let scanCache = force ? emptyVst3ScanCache() : loadVst3ScanCache(dataBase());
		let forceCacheClearFailed = false;
		let scanCacheSaveFailed = false;
		if (force) {
			// Discard the old cache up front, in the file as well as
			// memory: a background scan from before the force must
			// not resurrect discarded entries when it completes
			// (its generation is stale, so its writes are dropped),
			// and merging this scan's entries over the file must not
			// bring the old entries back either.
			forceCacheClearFailed = !saveVst3ScanCache(dataBase(), scanCache);
			if (forceCacheClearFailed) {
				logger.warn('VST3 scan cache force-clear could not be written; this scan will not merge the discarded file back');
			}
		}
		// Entries this scan actually produced. Saves merge only these
		// over the file's current contents, so a concurrent scan's
		// entries are never erased by this scan's stale snapshot.
		let dirtyScanCache = emptyVst3ScanCache();
		const persistScanCache = (): void => {
			if (!isCurrentGeneration()) return;
			// A failed force-clear left discarded entries in the
			// file: merging over it would resurrect them, so the
			// first successful write is this scan's entries only.
			const saved = saveVst3ScanCache(
				dataBase(),
				mergeVst3ScanCaches(
					forceCacheClearFailed ? emptyVst3ScanCache() : loadVst3ScanCache(dataBase()),
					dirtyScanCache,
				),
			);
			if (saved) forceCacheClearFailed = false;
			if (!saved && !scanCacheSaveFailed) {
				logger.warn('VST3 scan cache could not be written (read-only data folder?); scanning continues, cache stays in memory');
			}
			scanCacheSaveFailed = !saved;
		};
		// Coalesce cache persistence: each finished module used to
		// reload + rewrite the whole cache file (O(n²) on a large
		// folder). Update memory immediately, write once after a
		// short quiet period; the catalog end also saves.
		let scanCacheSaveTimer: ReturnType<typeof setTimeout> | null = null;
		const scheduleScanCacheSave = (): void => {
			if (scanCacheSaveTimer != null) return;
			scanCacheSaveTimer = setTimeout(() => {
				scanCacheSaveTimer = null;
				persistScanCache();
			}, 500);
			scanCacheSaveTimer.unref?.();
		};
		const storeScanResult = (
			plugin: DiscoveredPlugin,
			fingerprint: ReturnType<typeof vst3ModuleFingerprint>,
			result: Array<ScannedPlugin>,
		): void => {
			// Cache successes only; errors retry next scan. A
			// superseded generation writes nothing.
			if (!isCurrentGeneration()) return;
			if (fingerprint == null || result.length === 0) return;
			if (!result.every((entry) => entry.scanError == null && entry.classId != null)) return;
			scanCache = storeVst3ScanCache(scanCache, plugin.path, fingerprint, result);
			dirtyScanCache = storeVst3ScanCache(dirtyScanCache, plugin.path, fingerprint, result);
			scheduleScanCacheSave();
		};
		const runScan = (plugin: DiscoveredPlugin): PendingScan => {
			const startedAtMs = Date.now();
			let killScan: () => void = () => undefined;
			let resolveExited: () => void = () => undefined;
			const exited = new Promise<void>((resolve) => {
				resolveExited = resolve;
			});
			const promise = new Promise<Array<ScannedPlugin>>((resolve) => {
				const isShell = isWaveShellModule(plugin.path);
				let settled = false;
				let processExited = false;
				const settle = (result: Array<ScannedPlugin>): void => {
					if (settled) return;
					settled = true;
					clearTimeout(hardTimer);
					resolve(result);
				};
				const errorResult = (scanError: string): Array<ScannedPlugin> => {
					const entries = moduleEntries.get(plugin.path) ?? [plugin];
					return entries.map((entry) => withAuthorizationInfo({
						...entry,
						isWaveShell: isShell || entry.isWaveShell,
						scanError,
						blacklistCandidate: false /* scan failure never blacklists */,
						scanDiagnostics: `shell=${plugin.path}; scan=ended-by-host ${Date.now() - startedAtMs}ms; failedStage=scan-process`,
					}));
				};
				// WaveShell: do not hide the scan process window.
				// First run may show the vendor plug-ins-folder /
				// licence dialog; hidden, no Waves plugin is ever
				// listed. The engine detaches its console in scan
				// mode, so no console remains. The hard timeout is
				// generous (licence dialogs wait on the user) but
				// finite: a hung process is killed and reported as
				// a retryable timeout instead of wedging the module.
				// POSIX scans run in their own process group so the
				// whole vendor helper tree can be killed; Windows
				// uses taskkill /T (see vst3ScanTreeKillCommand).
				// detached is a spawn option execFile forwards at
				// runtime but its option type omits; POSIX scans need
				// their own process group for the tree kill above.
				const scanOptions: ExecFileOptionsWithStringEncoding & {detached: boolean} = {
					encoding: 'utf8',
					timeout: VST3_SCAN_HARD_TIMEOUT_MS,
					killSignal: 'SIGKILL',
					maxBuffer: 16 * 1024 * 1024,
					windowsHide: false,
					detached: process.platform !== 'win32',
				};
				const child = execFile(binary, ['scan', plugin.path], scanOptions, (error, stdout) => {
					let result: Array<ScannedPlugin>;
					const parsed = parseVst3ScanOutput(stdout);
					const diag = parsed?.diagnostics;
					const diagText = `shell=${plugin.path}; countClasses=${String(diag?.countClasses ?? '不明')}; audioModule=${String(diag?.audioModuleCount ?? '不明')}; enumerated=${String(diag?.enumeratedClasses ?? parsed?.classes?.length ?? 0)}; method=${String(diag?.enumerationMethod ?? 'factory enumerate')}; hostContext=${String(diag?.hostContext ?? '不明')}; cache=${force ? 'force-rescan(old discarded)' : 'miss'}; scan=${error ? 'failed/timeout' : 'success'} ${Date.now() - startedAtMs}ms; failedStage=${String(diag?.failedStage || (error ? 'scan-process' : 'none'))}${error ? `; error=${error.message}` : ''}`;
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
						// hides the module's other plug-ins. Every
						// failure is an explicit, retryable scan
						// error; none of them blacklists.
						const errorCode = (error as {code?: unknown} | null)?.code;
						const entries = moduleEntries.get(plugin.path) ?? [plugin];
						result = entries.map((entry) => withAuthorizationInfo({
							...entry,
							isWaveShell: isShell || entry.isWaveShell,
							scanError: parsed?.error ?? (error != null
								? errorCode === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
									? 'プラグインスキャンの出力が大きすぎるため中止しました。再スキャンしてください。'
									: (error as {killed?: boolean}).killed === true
										? VST3_SCAN_TIMEOUT_ERROR
										: `プラグインスキャンが失敗しました。再スキャンしてください。（${error.message}）`
								: 'プラグインスキャンが失敗しました。再スキャンしてください。'),
							blacklistCandidate: false /* scan failure never blacklists */,
						}));
					}
					result = result.map((entry) => ({...entry, scanDiagnostics: diagText}));
					// No cache write here: the consuming scan stores
					// the result under its own generation, so a force
					// rescan reusing this still-running process can
					// cache it while a superseded scan cannot. If the
					// host already ended this scan (hard timeout /
					// retry restart), settle() discards this late
					// result so it cannot overwrite a newer entry.
					settle(result);
				});
				child.once('exit', () => {
					processExited = true;
					resolveExited();
				});
				child.once('error', () => {
					processExited = true;
					resolveExited();
				});
				const killTree = (): void => {
					// Never signal a pid the OS may have reused.
					if (processExited) return;
					const pid = child.pid;
					const command = pid != null ? vst3ScanTreeKillCommand(pid) : null;
					if (command != null) {
						// taskkill walks the tree from the still-live
						// parent; killing the child first would orphan
						// the helpers it must find.
						execFile(command.file, [...command.args], {windowsHide: true}, (killError) => {
							if (killError != null && !processExited) {
								try {
									child.kill('SIGKILL');
								} catch {
									// Already exited; the callback settles.
								}
							}
						});
						return;
					}
					if (pid != null && process.platform !== 'win32') {
						try {
							process.kill(-pid, 'SIGKILL');
							return;
						} catch {
							// Group already gone; fall through.
						}
					}
					try {
						child.kill('SIGKILL');
					} catch {
						// Already exited; the callback settles the scan.
					}
				};
				// Own hard timer, not only execFile's timeout: the
				// execFile callback waits for stdio to close, so a
				// vendor helper inheriting stdout could delay it
				// past the deadline and wedge the pending entry.
				// This settles the scan with the explicit timeout
				// error and tree-kills regardless.
				const hardTimer = setTimeout(() => {
					logger.warn('VST3 scan hard timeout; killing scan process tree', {path: plugin.path});
					killTree();
					settle(errorResult(VST3_SCAN_TIMEOUT_ERROR));
				}, VST3_SCAN_HARD_TIMEOUT_MS);
				hardTimer.unref?.();
				killScan = () => {
					killTree();
					settle(errorResult(VST3_SCAN_RESTARTED_ERROR));
				};
			});
			return {promise, startedAtMs, path: plugin.path, kill: () => killScan(), exited};
		};
		// End a pending scan and wait (bounded) for its process to
		// actually exit before respawning, so two scans of one
		// module (and two vendor popups) never run at once. An
		// unkillable process does not block the retry forever.
		const endPendingScan = async (key: string, entry: PendingScan): Promise<void> => {
			entry.kill();
			if (pendingScans.get(key) === entry) pendingScans.delete(key);
			let graceTimer: ReturnType<typeof setTimeout> | undefined;
			const exitedInTime = await Promise.race([
				entry.exited.then(() => true),
				new Promise<boolean>((resolve) => {
					graceTimer = setTimeout(() => resolve(false), 5000);
				}),
			]);
			if (graceTimer != null) clearTimeout(graceTimer);
			if (!exitedInTime) {
				logger.warn('VST3 scan process did not exit after kill; respawning anyway', {path: entry.path});
			}
		};
		const scanOne = async (plugin: DiscoveredPlugin): Promise<Array<ScannedPlugin>> => {
			const fingerprint = vst3ModuleFingerprint(plugin.path);
			const decision = vst3CatalogDecision(scanCache, plugin.path, fingerprint, scanMode);
			if (decision.action === 'cache') {
				return decision.entry.plugins.map((entry) => ({...entry, scanDiagnostics: `shell=${plugin.path}; cache=hit; entries=${decision.entry.plugins.length}; scan=not-run(cached)`}));
			}
			if (decision.action === 'placeholder') {
				// Catalog mode, nothing servable cached: visible
				// unscanned placeholder (click = explicit rescan),
				// never a hidden module and never a scan process.
				return [withAuthorizationInfo({
					...plugin,
					isWaveShell: isWaveShellModule(plugin.path),
					classId: null,
					scanError: decision.reason,
					blacklistCandidate: false,
					scanDiagnostics: `shell=${plugin.path}; cache=authoritative-miss; scan=not-run(explicit rescan required)`,
				})];
			}
			// Popup wait is bounded for the catalog: after 25s the
			// module shows as 認証待ち and the scan continues in the
			// background (no duplicate spawn). This applies to every
			// vendor, not only WaveShell: a hidden first-run/licence
			// dialog makes authorized plugins vanish from the
			// catalog. Recovery: an explicit/force retry that finds
			// the pending scan older than the restart threshold
			// kills and respawns it instead of rejoining a possibly
			// hung process; the hard timeout bounds it regardless.
			const pendingKey = `${plugin.path}|${fingerprint?.size ?? 'none'}|${fingerprint?.mtimeMs ?? 'none'}`;
			// Acquire the pending scan. Ending a stale/superseded
			// scan awaits its process exit, which yields: another
			// concurrent explicit scan may spawn meanwhile, so
			// re-check after every await and only spawn when the
			// slot is still empty (check-and-set stays synchronous,
			// so one module never gets two concurrent scans).
			let pendingEntry = pendingScans.get(pendingKey);
			for (let pass = 0; pass < 8; pass += 1) {
				if (
					pendingEntry != null &&
					shouldRestartPendingVst3Scan({startedAtMs: pendingEntry.startedAtMs, nowMs: Date.now(), mode: scanMode})
				) {
					logger.warn('Restarting stale pending VST3 scan on explicit retry', {path: plugin.path});
					await endPendingScan(pendingKey, pendingEntry);
					pendingEntry = pendingScans.get(pendingKey);
					continue;
				}
				if (pendingEntry != null) break;
				// Same module, different fingerprint: the file was
				// replaced while an old scan is pending. End the
				// old scan instead of running both and letting the
				// stale result race the new cache entry.
				const superseded = [...pendingScans].filter(
					([key, entry]) => entry.path === plugin.path && key !== pendingKey,
				);
				if (superseded.length > 0) {
					for (const [key, entry] of superseded) await endPendingScan(key, entry);
					pendingEntry = pendingScans.get(pendingKey);
					continue;
				}
				const started = runScan(plugin);
				const entry: PendingScan = {
					...started,
					promise: started.promise.finally(() => {
						// Only clear our own entry: a retry restart may
						// already have replaced it with a fresh scan.
						if (pendingScans.get(pendingKey) === entry) pendingScans.delete(pendingKey);
					}),
				};
				pendingScans.set(pendingKey, entry);
				pendingEntry = entry;
				break;
			}
			if (pendingEntry == null) {
				// Acquisition kept losing races; join whatever is
				// pending now or report explicitly instead of
				// spawning a duplicate.
				pendingEntry = pendingScans.get(pendingKey);
				if (pendingEntry == null) {
					return [withAuthorizationInfo({...plugin, isWaveShell: isWaveShellModule(plugin.path), scanError: 'プラグインスキャンを開始できませんでした。再スキャンしてください。', blacklistCandidate: false})];
				}
			}
			const pending = pendingEntry.promise;
			// Store on completion even when the catalog wait below
			// times out (popup-pending): the background result lands
			// in the cache unless a force rescan superseded us.
			void pending.then((result) => storeScanResult(plugin, fingerprint, result));
			let waitTimer: ReturnType<typeof setTimeout> | undefined;
			const waited = await Promise.race([
				pending,
				new Promise<null>((resolve) => {
					waitTimer = setTimeout(() => resolve(null), 25000);
				}),
			]);
			if (waitTimer != null) clearTimeout(waitTimer);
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
					// Cancelled by a newer force rescan: stop
					// spawning scan processes for the remaining
					// modules; the force scan covers them. Catalog
					// reads spawn nothing and are never cancelled.
					if (scanMode !== 'catalog' && !isCurrentGeneration()) return;
					const plugin = queue.shift();
					if (plugin == null) return;
					scanned.push(await scanOne(plugin));
				}
			}),
		);
		// Catalog mode stored nothing; only an explicit/force scan
		// writes the cache or re-points saved slots (a picker opening
		// must not persist the profile as a side effect).
		if (scanMode !== 'catalog') persistScanCache();
		const seen = new Set<string>();
		const hints = [
			...(fs.existsSync('C:\\Program Files\\Waves\\Waves Central\\Waves Central.exe') || fs.existsSync('/Applications/Waves Central.app') ? ['Waves Central 検出'] : []),
			...(fs.existsSync('C:\\Program Files\\iLok License Manager\\iLok License Manager.exe') || fs.existsSync('/Applications/iLok License Manager.app') ? ['iLok License Manager 検出'] : []),
		];
		const catalog = scanned.flat();
		// A renamed WaveShell / moved plug-in folder must not strand
		// saved slots: re-point them by classId to the scanned path.
		// A superseded scan must not rewrite the profile from its
		// stale catalog; the force scan that replaced it will.
		if (scanMode !== 'catalog' && isCurrentGeneration()) try {
			const current = currentProfile();
			let changed = false;
			const repoint = <T extends {classId: string | null; path: string}>(slot: T): T => {
				// Duplicate classId copies: a slot whose own path
				// is still catalogued is never moved (Vst3Host).
				const repointed = vst3RepointedPath(slot, catalog);
				if (repointed == null) return slot;
				changed = true;
				return {...slot, path: repointed};
			};
			const slots = current.voiceFx.vst3Slots.map(repoint);
			const strips = current.strips.map((strip) =>
				strip.inserts == null ? strip : {...strip, inserts: strip.inserts.map(repoint)},
			);
			const buses = current.buses.map((bus) =>
				bus.inserts == null ? bus : {...bus, inserts: bus.inserts.map(repoint)},
			);
			const masterInserts = (current.masterInserts ?? []).map(repoint);
			if (changed) {
				const updated = {
					...current,
					voiceFx: {...current.voiceFx, vst3Slots: slots},
					strips,
					buses,
					masterInserts,
				};
				const saved = saveStudioProfile(dataBase(), updated);
				deferredProfileSave.adoptPersisted();
				cachedProfile = saved;
				studioEngine.configure(saved);
			}
		} catch (error) {
			// Best-effort for the catalog, but a failed profile
			// save here must not vanish: slots keep the old path
			// and the log names why.
			logger.warn('VST3 slot re-pointing after scan failed', {
				message: error instanceof Error ? error.message : String(error),
			});
		}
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
	const tokenName = (): string => currentProfile().discord.tokenSecretName;
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordStatus, () => {
		// One profile read + one secret decrypt per status call
		// (previously three profile loads and two secret reads).
		const profile = currentProfile();
		const name = profile.discord.tokenSecretName;
		// Decrypt first: a decryptable secret is also present, so the
		// existence read only runs to distinguish absent vs
		// undecryptable-on-this-machine.
		const decryptable = getStudioSecret(dataBase(), name) != null;
		return {
		hasToken: decryptable || hasStudioSecret(dataBase(), name),
		decryptable,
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
			// Replace any session using the old token, including a
			// login still in flight; the token itself is only written
			// to encrypted storage, never logged/returned.
			flushQueuedDiscordShareBacklog();
			disconnectDiscordBot();
			clearDiscordNotificationLedger();
			releasePcmTargetClaimKind('discord');
			setStudioSecret(dataBase(), tokenName(), raw.trim());
			discordAutoLoginSuppressed = false;
			maybeAutoLoginDiscord('token-saved');
			return {ok: true};
		} catch (error) {
			return {ok: false, error: error instanceof Error ? error.message : '保存に失敗しました。'};
		}
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordClearToken, () => {
		flushQueuedDiscordShareBacklog();
		disconnectDiscordBot();
		clearDiscordNotificationLedger();
		releasePcmTargetClaimKind('discord');
		discordAutoLoginSuppressed = true;
		clearStudioSecret(dataBase(), tokenName());
		return {ok: true};
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordInviteUrl, (_event, raw: unknown) => {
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
		return {ok: true, url: discordInviteUrl(applicationId), applicationId};
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordDisconnect, () => {
		discordAutoLoginSuppressed = true;
		flushQueuedDiscordShareBacklog();
		disconnectDiscordBot();
		releasePcmTargetClaimKind('discord');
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
		// Async voice end (disconnect/player error/destroyed):
		// the discord PCM claim ends with the episode, restoring
		// a remembered mic test. Deafen (receiving off, voice
		// ready) keeps the claim for auto-resume.
		const discordStateNow = getDiscordBotState();
		if (
			!discordStateNow.receiving &&
			discordStateNow.voiceStatus !== 'ready' &&
			discordStateNow.voiceStatus !== 'connecting'
		) {
			releasePcmTargetClaimKind('discord');
		}
		if (!isDiscordVoiceSendGateOpen() && getDiscordBotState().sending) {
			// Gate closed (mute/PTT/block): flush the queued
			// share-containing backlog under its share counter
			// before the adapter stop drains the rest.
			if (lastDiscordPcmContainedShare) {
				flushDiscordShareBacklog();
				lastDiscordPcmContainedShare = false;
			}
			pauseDiscordSendingForGate();
		}
		if (isDiscordVoiceSendGateOpen()) resumeDiscordSendingIfIntent();
		const sendingNow = isDiscordVoiceSendGateOpen() && getDiscordBotState().sending;
		if (!sendingNow && lastActivity.discordSending && lastDiscordPcmContainedShare) {
			// Sending ended by any path (leave, disconnect,
			// player error, async disconnect): the queued
			// share-containing backlog must not survive into
			// the next send episode, and the share flag must
			// not stay set to charge the next stream's Master
			// backlog to the share counter. Adapter stops
			// already drained; this flush then counts 0 and
			// only clears the flag.
			flushDiscordShareBacklog();
			lastDiscordPcmContainedShare = false;
		}
		if (sendingNow !== lastActivity.discordSending) {
			applyActivityReport({source: 'discord', discordSending: sendingNow}, currentProfile());
		}
		// Overall mute is shared state: Discord sending outside a
		// Fluxer call stays gated while the user is muted. The
		// renderer reports the current value on Discord start.
	};
	// Async disconnect / player error / destroyed also sync engine
	// activity, not only join/leave/set-sending IPC replies.
	setDiscordVoiceStateSink(syncDiscordActivity);
	// Auto-retry guard: gate open, gate ack proven, and
	// consumer claim not disqualified. Retry never releases
	// disqualification; explicit recovery only. The ack
	// condition is what makes intent retention on ack
	// failure safe: the capped-backoff retry can only
	// restart once the mute/PTT/block gate is proven again,
	// never into the unproven gate that stopped the send.
	setDiscordSendRetryGuard(() => {
		if (!isDiscordVoiceSendGateOpen()) return false;
		if (studioEngine.getGateAckSnapshot().failed) return false;
		const owner = pcmTargetClaim.status('discord', -1).ownerWebContentsId;
		return owner == null || !pcmConsumerLease.isDisqualified('discord', owner);
	});
	// Discord receive playback: decoded peer audio on reserved
	// bus 252, rendered on the selected output device by the
	// same player module as local Monitor playback (separate
	// instance, so monitor + Discord receive sum at the OS,
	// never time-multiplex). No engine involvement: receiving
	// works with the mixer closed and no Fluxer call.
	setDiscordReceivePcmSink((samples) => queuePcmForRenderer(252, 2, samples));
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordLogin, async () => {
		discordAutoLoginSuppressed = false;
		return loginDiscordBot();
	});
	// Connection test: token validation + bot info + joined servers.
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordValidate, async () => {
		discordAutoLoginSuppressed = false;
		return validateDiscordToken();
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordNotifications, () => {
		// History replay follows the same toggle as live delivery:
		// OFF must not resurrect badges/toasts from pre-OFF history
		// on a fresh renderer. Unknown profile fails closed, like
		// the notification sink above.
		if (cachedProfile == null) {
			try { currentProfile(); } catch { return []; }
		}
		return cachedProfile?.discord.notificationsEnabled === false ? [] : getDiscordNotifications();
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordNotificationsMarkRead, (_event, raw: unknown) => {
		// Read/unread judgment lives in main's persisted ledger;
		// the renderer reports "this target was opened / already
		// on screen" and main flips those notices to read so a
		// later replay (restart, re-login) never re-badges them.
		if (raw == null || typeof raw !== 'object') return {markedRead: 0};
		const selector = raw as Record<string, unknown>;
		const ids = Array.isArray(selector.ids)
			? selector.ids.filter((id): id is string => typeof id === 'string').slice(0, 100)
			: undefined;
		const text = (value: unknown): string | null =>
			typeof value === 'string' && value.length > 0 && value.length <= 64 ? value : null;
		return {
			markedRead: markDiscordNotificationsRead({
				ids,
				channelId: text(selector.channelId),
				authorId: text(selector.authorId),
				guildId: text(selector.guildId),
			}),
		};
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordState, (event) => {
		const state = getDiscordBotState();
		// Self-recovery: RECEIVING with no discord claimant
		// (owner window destroyed, claim released by an async
		// path) reclaims from the Discord surface polling
		// state. Only when unclaimed (a poll never steals a
		// held claim), only while actually receiving (a
		// ready-but-not-receiving poll claiming bus 252 stole
		// it from the voice fallback player), and never for a
		// consumer-disqualified poller (registerStudioWindow
		// refuses automatic claims; explicit join/receiving
		// is the fresh attempt).
		let refusal: PcmTargetClaimResult | null = null;
		if (state.receiving && pcmTargetClaim.claimantId('discord') == null) {
			const attempt = registerStudioWindow(event.sender.id, 'discord');
			// Automatic poll refusal is carried named, not
			// collapsed to an anonymous not-owner status: the
			// poll itself continues for Discord state, but
			// main counts/logs the refusal once per episode.
			if (attempt != null && !attempt.claimed) refusal = attempt;
		}
		// H-1/H-7: who actually receives bus 252, in the poll reply.
		return {
			...state,
			pcmClaim:
				refusal ??
				enrichPcmClaimStatus(pcmTargetClaim.status('discord', event.sender.id), event.sender.id),
		};
	});
	// Audio-debug read: state only, with none of the
	// discordState poll's PCM-claim self-recovery side effect
	// and none of discordStatus's secret decrypt. Opening a
	// debug menu must never move a claim or touch auth.
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordDebugState, () => getDiscordBotState());
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordGuilds, async () => listDiscordGuilds());
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordChannels, async (_event, guildId: unknown) =>
		listDiscordChannels(guildId),
	);
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordMembers, async (_event, guildId: unknown) =>
		listDiscordMembers(guildId),
	);
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordJoinVoice, async (event, guildId: unknown, channelId: unknown) => {
		// Claim before joining: auto-receive starts inside the
		// join, so bus-252 frames need a destination from the
		// first keepalive/utterance, not after the IPC reply.
		const pcmClaim = registerStudioWindow(event.sender.id, 'discord', {explicitOperation: 'discord-join'});
		// Episode scopes reset BEFORE the join so auto-receive
		// keepalive/utterance frames land in the new episode.
		pcmConsumerLease.resetBusEpisode(252);
		discordSendTap.resetEpisode();
		let result: Awaited<ReturnType<typeof joinDiscordVoice>>;
		try {
			result = await joinDiscordVoice(guildId, channelId);
		} catch (error) {
			// Join threw after the explicit claim/provisional:
			// same stranded-15 s lock as a returned failure
			// without its cleanup. Release + end the episode
			// (disqualification kept), then surface the throw.
			releasePcmTargetClaim('discord', event.sender.id);
			pcmConsumerLease.endExplicitEpisode('discord', event.sender.id);
			throw error;
		}
		if (!result.ok) {
			releasePcmTargetClaim('discord', event.sender.id);
			pcmConsumerLease.endExplicitEpisode('discord', event.sender.id);
		}
		syncDiscordActivity();
		return {
			...result,
			pcmClaim: result.ok
				? pcmClaim
				: enrichPcmClaimStatus(pcmTargetClaim.status('discord', event.sender.id), event.sender.id),
		};
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordLeaveVoice, () => {
		flushQueuedDiscordShareBacklog();
		const state = leaveDiscordVoice();
		releasePcmTargetClaimKind('discord');
		syncDiscordActivity();
		return {ok: true, data: state};
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordSetSending, (_event, enabled: unknown) => {
		if (enabled !== true && lastDiscordPcmContainedShare) {
			flushDiscordShareBacklog();
			lastDiscordPcmContainedShare = false;
		}
		if (enabled === true && studioEngine.getStatus().gateAck.failed) {
			// Unacknowledged mute/PTT/block gate: fail closed
			// instead of starting a send whose gate is
			// unproven — but keep the explicit start intent
			// and capped-backoff retry it once the ack is
			// proven again (guard-enforced). Erasing the
			// intent here (the old setDiscordSending(false))
			// silently dropped the user's send on a transient
			// proof failure.
			pauseDiscordSendingForGateAckFailure();
			syncDiscordActivity();
			return {
				ok: false,
				error: 'ミュート／PTTゲートの適用を確認できないためMix送信を開始できません（無送信）。',
			};
		}
		if (enabled === true && !isDiscordVoiceSendGateOpen()) {
			// Hidden feature gate: refuse the start without
			// erasing any pre-existing intent either; intent
			// ends only on explicit stop/leave/destroyed.
			pauseDiscordSendingForGate();
			syncDiscordActivity();
			return {ok: false, error: 'DiscordへのMix送信は現在の門では表示されていません。'};
		}
		const result = setDiscordSending(enabled);
		syncDiscordActivity();
		return result;
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordSendMessage, async (_event, channelId: unknown, content: unknown) =>
		sendDiscordMessage(channelId, content),
	);
	ipcMain.handle(
		STUDIO_IPC_CHANNELS.discordMessages,
		async (_event, channelId: unknown, limit: unknown, force?: unknown, explicit?: unknown) =>
			listDiscordMessages(channelId, limit, force === true, explicit === true),
	);
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordOverview, async (_event, guildId: unknown, full?: unknown) =>
		getDiscordGuildOverview(guildId, full === true),
	);
	// Destructive actions are confirmed in the UI with the target named;
	// the adapter re-checks permission + hierarchy before calling Discord.
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordAction, async (_event, action: unknown, payload: unknown) =>
		performDiscordAction(action, payload),
	);
	ipcMain.handle(STUDIO_IPC_CHANNELS.discordSetReceiving, (event, enabled: unknown) => {
		if (enabled === true) {
			// Claim before enabling so the silence keepalive and
			// first utterance have a bus-252 destination. On
			// failure restore the previous claimant (deafen
			// auto-resume owner) instead of losing it.
			const previousDiscordClaimant = pcmTargetClaim.claimantId('discord');
			const pcmClaim = registerStudioWindow(event.sender.id, 'discord', {explicitOperation: 'discord-receiving-on'});
			pcmConsumerLease.resetBusEpisode(252);
			let result: ReturnType<typeof setDiscordReceiving>;
			try {
				result = setDiscordReceiving(enabled);
			} catch (error) {
				releasePcmTargetClaim('discord', event.sender.id);
				pcmConsumerLease.endExplicitEpisode('discord', event.sender.id);
				throw error;
			}
			if (!result.ok) {
				releasePcmTargetClaim('discord', event.sender.id);
				pcmConsumerLease.endExplicitEpisode('discord', event.sender.id);
				if (previousDiscordClaimant != null && previousDiscordClaimant !== event.sender.id) {
					// C-2: restoring another window is not that
						// window's explicit user action; a
						// disqualified previous claimant stays refused.
						registerStudioWindow(previousDiscordClaimant, 'discord');
				}
			}
			return {
				...result,
				pcmClaim: result.ok
					? pcmClaim
					: enrichPcmClaimStatus(pcmTargetClaim.status('discord', event.sender.id), event.sender.id),
			};
		}
		const result = setDiscordReceiving(enabled);
		if (result.ok) releasePcmTargetClaimKind('discord');
		return result;
	});
	// Renderer worklet sink proof for Discord receive playback
	// (frames accepted + AudioContext state + start failure).
	// Fire-and-forget, throttled renderer-side; validated in
	// the adapter. Without it, main-sink delivery alone would
	// be claimed as playback.
	ipcMain.on(STUDIO_IPC_CHANNELS.discordReceivePlayback, (_event, report: unknown) => {
		noteDiscordReceivePlaybackReport(report);
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.updateActivity, async (event, raw: unknown) => {
		// Per-source ownership (ActivityAggregator): the voice
		// connection owns inCall, mixer/settings own their UI
		// visibility, unknown sources are ignored.
		const report = (raw ?? {}) as ActivityReport;
		// PCM target claims (voice priority, mic test alone
		// claims): the in-call voice owner and the live mic
		// test owner claim BEFORE activity drives the engine,
		// so first frames are not dropped unclaimed. Gate-only
		// voice reports (mute/PTT/block, no inCall) never
		// claim: any window running the gate module
		// (settings/DM/popout) otherwise reroutes Master PCM
		// away from the bridge window on a mute toggle. Leave
		// (inCall false) releases only the voice claim and
		// restores a still-running mic test, else the Monitor
		// fallback (voice return); mic-test stop releases only
		// the mic-test claim, likewise returning to Monitor.
		let pcmClaim: PcmTargetClaimResult | null = null;
		// Monitor-alone destination (non-claim): the mixer panel
		// and the settings embedded mixer report studioUiVisible
		// per source; while either surface is open its window is
		// the bus-1 Monitor fallback, so flagged Master frames
		// are audible with no voice/mic-test claim. Registration
		// never steals (voice/mic-test keep bus 1, first Monitor
		// window wins) and closing the surface unregisters only
		// that source. BEFORE activity drives the engine, so the
		// first Monitor frames are not dropped no-target.
		if (
			(report.source === 'mixer' || report.source === 'settings') &&
			typeof report.studioUiVisible === 'boolean'
		) {
			const destinationsBeforeMonitor = pcmTargetClaim.destinations();
			if (report.studioUiVisible) {
				pcmTargetClaim.registerMonitorDestination(event.sender.id, report.source);
			} else {
				pcmTargetClaim.unregisterMonitorDestination(event.sender.id, report.source);
			}
			forgetDisplacedPcmLanes(destinationsBeforeMonitor);
		}
		if (report.source === 'voice' && report.inCall === true) {
			shareOnlyVoiceClaim.noteInCall(event.sender.id);
			// C-2 explicit binding: only the join operation
			// itself (never retry / re-election / self-recovery
			// re-reports, which carry no explicitOperation) and
			// only from the voice activity owner (or unowned)
			// may open a provisional recovery episode.
			const voiceOwner = activityAggregator.activityOwners().voiceOwnerWindowId;
			pcmClaim = registerStudioWindow(event.sender.id, 'voice', {
				explicitOperation:
					report.explicitOperation === 'voice-join' &&
					(voiceOwner == null || voiceOwner === event.sender.id)
						? 'voice-join'
						: undefined,
			});
		} else if (report.source === 'mic-test' && report.micTestMonitor === true) {
			const micTestOwner = activityAggregator.activityOwners().micTestOwnerWindowId;
			pcmClaim = registerStudioWindow(event.sender.id, 'mic-test', {
				explicitOperation:
					report.explicitOperation === 'mic-test-start' &&
					(micTestOwner == null || micTestOwner === event.sender.id)
						? 'mic-test-start'
						: undefined,
			});
		} else {
			registerStudioWindow(event.sender.id);
			if (report.source === 'voice' && report.inCall === false) {
				// Share-only continuation: a still-live share
				// keeps (and adopts) the bus-1/2 destination.
				if (lastActivity.liveSharing) {
					shareOnlyVoiceClaim.noteLiveSharing(event.sender.id, pcmTargetClaim.claimantId('voice'), false);
				}
				if (!shareOnlyVoiceClaim.holdsDespiteLeave(event.sender.id, lastActivity.liveSharing)) {
					releasePcmTargetClaim('voice', event.sender.id);
				}
			}
			if (report.source === 'mic-test' && report.micTestMonitor === false) {
				releasePcmTargetClaim('mic-test', event.sender.id);
			}
		}
		if (typeof report.metersVisible === 'boolean') {
			const bySource = metersVisibleByWindow.get(event.sender.id) ?? new Map<string, boolean>();
			bySource.set(report.source ?? 'legacy', report.metersVisible);
			metersVisibleByWindow.set(event.sender.id, bySource);
		}
		// Screen suppression reports (source 'screen' with a
		// liveSharing claim) go through the lease owner:
		// window-bound, main seq assigned, applied, then
		// acked only after the engine echoes the complete
		// tuple (liveSharing/screenShareAudioDirect/
		// identity/main seq) within the deadline. Publish
		// waits for this ack renderer-side; expiry/failure
		// is named + counted, never swallowed.
		const isScreenReport =
			report.source === 'screen' && typeof report.liveSharing === 'boolean';
		if (isScreenReport) {
			armSuppressionExpiryWatchdog();
			if (!screenLeaseBoundWindows.has(event.sender.id)) {
				screenLeaseBoundWindows.add(event.sender.id);
				event.sender.once('destroyed', () => {
					screenLeaseBoundWindows.delete(event.sender.id);
					if (screenReportLease.windowDestroyed(event.sender.id)) {
						clearScreenReportContribution(
							'screen-report-window-destroyed',
						);
					}
				});
			}
			const seq = screenReportLease.accept(
				event.sender.id,
				report.liveSharing === true,
				report.screenShareAudioDirect === true,
				leaseNowMs(),
			);
			const plan = powerManager.update(lastActivity, Date.now());
			if (seq == null) {
				broadcastBridgeState();
				return {
					...plan,
					pcmClaim,
					screenAck: {
						ok: false,
						engineAcked: false,
						error: 'screen-report-owner-conflict',
						seq: screenReportLease.snapshot(leaseNowMs()).seq,
						liveSharing: lastActivity.liveSharing === true,
						screenShareAudioDirect:
							lastActivity.screenShareAudioDirect === true,
						screenShareAudioOutput:
							lastActivity.screenShareAudioOutput ?? null,
						counters: screenReportLease.snapshot(leaseNowMs()).counters,
						engineAckCounters: studioEngine.getScreenAckCounters(),
					},
				};
			}
			// Share-only entry (04): lease-accepted liveSharing
			// claims bus 1/2 BEFORE activity drives the engine,
			// only when no voice claimant exists; bus-2 proof
			// still gates sounding. Monitor never claims (non-claim fallback only).
			if (report.liveSharing === true) {
				// C-2 explicit binding: share start (transition
				// only, never the 1 s lease renewal) from the
				// screen-lease owner opens a provisional voice
				// recovery episode when disqualified, whether
				// share-only claiming or already the in-call
				// voice claimant. Another window's live voice
				// claim is never stolen by a share start.
				const shareExplicit =
					report.explicitOperation === 'share-start' ? ('share-start' as const) : undefined;
				if (shareOnlyVoiceClaim.noteLiveSharing(event.sender.id, pcmTargetClaim.claimantId('voice'), lastActivity.inCall)) {
					pcmClaim = registerStudioWindow(event.sender.id, 'voice', {explicitOperation: shareExplicit});
					if (pcmClaim?.claimed !== true) shareOnlyVoiceClaim.noteShareEnded(event.sender.id);
				} else if (shareExplicit != null && pcmTargetClaim.claimantId('voice') === event.sender.id) {
					pcmClaim = registerStudioWindow(event.sender.id, 'voice', {explicitOperation: shareExplicit});
				}
			}
			studioEngine.noteScreenReportSeq(seq);
			applyActivityReport(report, undefined, event.sender.id);
			if (report.liveSharing === false && !lastActivity.inCall) {
				const released = shareOnlyVoiceClaim.noteShareEnded(event.sender.id);
				if (released != null) releasePcmTargetClaim('voice', released);
			}
			const desired = {
				liveSharing: lastActivity.liveSharing === true,
				screenShareAudioDirect:
					lastActivity.screenShareAudioDirect === true,
				screenShareAudioOutput:
					lastActivity.screenShareAudioOutput ?? null,
			};
			const ack = await studioEngine.waitForScreenAck(desired, seq, 2_000);
			if (!ack.ok) {
				screenReportLease.noteAckFailure(
					ack.error ?? 'screen-suppression-ack-timeout',
				);
				logger.warn('Studio screen suppression ack failed', {
					error: ack.error,
					seq,
				});
			}
			broadcastBridgeState();
			return {
				...plan,
				pcmClaim,
				screenAck: {
					ok: ack.ok,
					engineAcked: ack.engineAcked,
					error: ack.error,
					seq,
					...(ack.echo ?? desired),
					counters: screenReportLease.snapshot(leaseNowMs()).counters,
					engineAckCounters: ack.counters,
				},
			};
		}
		applyActivityReport(report, undefined, event.sender.id);
		// H-3: claim and activity are bound in the same report,
		// not left to drift until frames drop. A live activity
		// owner gets the claim unless consumer-disqualified; the
		// reply below then carries the FINAL claim truth.
		applyPcmLeaseEvents(pcmConsumerLease.reconcile(pcmKindActivity(), leaseNowMs()));
		if (pcmClaim != null && pcmClaim.reason === 'pcm-target-consumer-disqualified') {
			// Refresh owner/standby truth after reconcile
			// WITHOUT re-claiming: claim() here would undo
			// the automatic refusal and re-elect the
			// disqualified consumer by wiring alone.
			pcmClaim = pcmConsumerLease.automaticClaimRefusal(
				pcmClaim.kind,
				event.sender.id,
				leaseNowMs(),
				{countAttempt: false},
			);
		} else if (pcmClaim != null) {
			pcmClaim = enrichPcmClaimResult(
				pcmTargetClaim.claim(pcmClaim.kind, event.sender.id),
				event.sender.id,
			);
		}
		const plan = powerManager.update(lastActivity, Date.now());
		// Gate reports (mute/PTT/masterSendBlocked, source
		// 'voice') are acked only after main applied them and
		// the native engine acked the activity command (or is
		// stopped, when no Master audio exists and the stored
		// gate ships on spawn). The renderer must not claim a
		// gate applied without this echo; on failure main has
		// already latched the Master portion fail-closed in
		// the engine, and a live Discord send is stopped here
		// too (its PCM tap is main-gated) instead of trusting
		// a hung engine to honor the block — stopped, not
		// intent-erased: the send intent survives and the
		// capped-backoff retry restarts it once the ack is
		// proven again. Direct audio share is a separate
		// path and is not stopped.
		// Playback-route-only reports (module-load autorun
		// after reload, gate fields still unknown there) are
		// acked too: the reply snapshot is how the reloaded
		// renderer adopts main's preserved mute/block instead
		// of overwriting them with initial values.
		const isGateReport =
			report.source === 'voice' &&
			(typeof report.voiceSendMuted === 'boolean' ||
				typeof report.pushToTalkGated === 'boolean' ||
				typeof report.masterSendBlocked === 'boolean' ||
				report.playbackRoute === 'default' ||
				report.playbackRoute === 'explicit' ||
				report.playbackRoute === 'unknown');
		if (!isGateReport) return {...plan, pcmClaim};
		const desired = {
			voiceSendMuted: lastActivity.voiceSendMuted === true,
			pushToTalkGated: lastActivity.pushToTalkGated === true,
			masterSendBlocked: lastActivity.masterSendBlocked === true,
			playbackRoute: lastActivity.playbackRoute ?? 'unknown',
		};
		const ack = await studioEngine.waitForGateAck(
			desired,
			2_000,
			() => true,
			report.gateSeq,
		);
		// Only the latest (non-superseded) failed proof stops a
		// live Discord send; a superseded attempt's outcome is
		// owned by the newer report that replaced it. The stop
		// keeps the send intent + capped-backoff retry (the
		// retry guard requires a proven ack), so a transient
		// ack failure no longer erases the user's send.
		if (!ack.ok && !ack.superseded && getDiscordBotState().sending) {
			flushQueuedDiscordShareBacklog();
			pauseDiscordSendingForGateAckFailure();
			syncDiscordActivity();
		}
		return {
			...plan,
			pcmClaim,
			gateAck: {
				ok: ack.ok,
				engineAcked: ack.engineAcked,
				error: ack.error,
				...desired,
				// Owner latch snapshot: renderer mirrors failed/
				// counters from here, never decides them itself.
				failed: ack.failed,
				counters: {
					...ack.counters,
					gateOverwritePrevented: activityAggregator.gateOverwritePrevented,
					pttGateOverwritePrevented: activityAggregator.pttGateOverwritePrevented,
				},
				snapshot: studioEngine.getGateAckSnapshot(),
			},
		};
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.recoverPcmClaim, (event, rawKind: unknown) => {
		const kind = rawKind === 'voice' || rawKind === 'discord' || rawKind === 'mic-test' ? rawKind : null;
		if (kind == null) return {ok: false, error: 'claim-recovery-kind-invalid', pcmClaimRecovery: pcmConsumerLease.recoveryStateForWindow(event.sender.id, leaseNowMs())};
		// Exception-safe attempt (executePcmClaimRecovery owns
		// the sequence): ok follows the claim, not the episode;
		// a denial AND a throw from the claim/reconcile wiring
		// roll THAT provisional episode back (disqualification
		// kept) and name the failure in the reply, so the badge
		// is retryable at once instead of proof-waiting out the
		// 15 s deadline -- the exception path used to re-create
		// exactly that fixed lock.
		const reply = executePcmClaimRecovery({
			lease: pcmConsumerLease,
			kind,
			webContentsId: event.sender.id,
			nowMs: leaseNowMs(),
			claim: () => {
				const pcmClaim = registerStudioWindow(event.sender.id, kind, {explicitOperation: 'claim-recovery'});
				applyPcmLeaseEvents(pcmConsumerLease.reconcile(pcmKindActivity(), leaseNowMs()));
				return pcmClaim;
			},
			refreshDenied: (pcmClaim) => enrichPcmClaimResult(pcmClaim, event.sender.id),
			onException: (error) => {
				logger.warn('Studio PCM explicit claim recovery threw; provisional rolled back', {
					claimKind: kind,
					webContentsId: event.sender.id,
					message: error instanceof Error ? error.message : String(error),
				});
			},
		});
		if (reply == null) return {ok: false, error: 'claim-recovery-not-recoverable', pcmClaimRecovery: pcmConsumerLease.recoveryStateForWindow(event.sender.id, leaseNowMs())};
		if (reply.ok) {
			logger.warn('Studio PCM explicit claim recovery awaiting consumer proof', {claimKind: kind, webContentsId: event.sender.id, episode: reply.episode.episode});
		} else {
			logger.warn('Studio PCM explicit claim recovery not claimed', {claimKind: kind, webContentsId: event.sender.id, episode: reply.episode.episode, error: reply.error, rolledBack: reply.rolledBack});
		}
		return reply;
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.powerPlan, () => {
		const plan = powerManager.update(lastActivity, Date.now());
		// Main is the single quality-tier controller: the renderer only
		// writes qualityTier/locked/heavyEffectsOff and reads
		// the effective tier + caps from here (no destructive rewrite of
		// video/meter fields, no second load sampler in the renderer).
		const settings = cachedProfile?.settings;
		const hooks = settings != null ? lowSpecHooks(settings, studioEngine.getTierOverride() ?? undefined, detectedMachine) : null;
		return {
			...plan,
			quality: hooks == null ? null : {
				effectiveTier: hooks.effectiveTier,
				videoWidth: hooks.videoWidth,
				videoHeight: hooks.videoHeight,
				videoFps: hooks.videoFps,
				videoBitrateKbps: hooks.videoBitrateKbps,
				meterFps: hooks.meterFps,
				previewFps: hooks.previewFps,
				simulcastLayers: hooks.simulcastLayers,
				animationsEnabled: hooks.animationsEnabled,
				decorativeEffects: hooks.decorativeEffects,
				thumbnailCacheCapMB: hooks.thumbnailCacheCapMB,
				pluginWarnAbove: hooks.maxPluginsWarn,
				reason: currentTierReason,
			},
			load: machineLoad(),
		};
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.clearBlacklist, () => {
		if (!isPluginGateOpen()) return {ok: false, error: 'プラグイン設定は現在の門では表示されていません。'};
		const current = latestProfile(dataBase());
		const profile = saveStudioProfile(dataBase(), {...current, vst3Blacklist: [], vst3CrashStrikes: {}});
		deferredProfileSave.adoptPersisted();
		cachedProfile = profile;
		studioEngine.configure(profile);
		return {ok: true, profile, problems: [], revision: profile.revision ?? 0};
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.clearBlacklistEntry, (_event, raw: unknown) => {
		if (!isPluginGateOpen()) return {ok: false, error: 'プラグイン設定は現在の門では表示されていません。'};
		const record = raw != null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
		const pluginPath = typeof record.path === 'string' ? record.path : '';
		const classId = typeof record.classId === 'string' && record.classId !== '' ? record.classId : null;
		if (pluginPath === '') return {ok: false, error: 'プラグインが指定されていません。'};
		const {profile, cleared} = clearBlacklistForPlugin(pluginPath, classId);
		return {ok: true, cleared, profile, problems: [], revision: profile.revision ?? 0};
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.engineStatus, (event) => {
		// One Discord state read per engineStatus: the consumer
		// debug body and the receive-latency values below judge
		// the same instant, and the snapshot build is not paid
		// twice at 1 Hz.
		const discord = getDiscordBotState();
		return {
			...studioEngine.getStatus(),
			activeSources: activityAggregator.activeSources(),
			gateOverwritePrevented: activityAggregator.gateOverwritePrevented,
			pttGateOverwritePrevented: activityAggregator.pttGateOverwritePrevented,
			// Same hop evidence bridge state carries: the settings
			// diagnostics already read this at 1 Hz, so the counters
			// reach the UI without a second poll or a window
			// registration side effect.
			pcmRouting: pcmRoutingSnapshot(),
		bridgeStateVolatileBroadcastsSuppressed,
			// H-1/H-2/H-3/H-6/H-7/D-2: whole-chain consumer proof in
			// the same body the debug popup already dumps.
			pcmConsumerDebug: pcmConsumerDebugSnapshot(discord),
			// Discord receive latency values (04 ruling
			// 2026-12-18 01:57 JST ruling 2): adaptive window /
			// jitter p95 display in the settings latency lines,
			// never in 音声デバッグ (its sanitizer strips
			// adaptiveWindowMs / jitterP95Ms from this body;
			// receiving / voiceStatus state stays readable).
			discordReceiveLatency: {
				adaptiveWindowMs: discord.receiveAdaptiveWindowMs,
				jitterP95Ms: discord.receiveJitterP95Ms,
				receiving: discord.receiving,
				voiceStatus: discord.voiceStatus,
			},
			pcmClaimRecovery: pcmConsumerLease.recoveryStateForWindow(event.sender.id, leaseNowMs()),
			// Main loop stalls / load cache / memory / session
			// stamp (see ensureMainLoopDebug): the debug popup
			// dumps this body, settings ignore the field.
			mainProcess: mainProcessDebug(),
		};
	});
	ipcMain.handle(STUDIO_IPC_CHANNELS.openEditor, (_event, raw: unknown) => {
		if (!isPluginGateOpen()) {
			return {ok: false, error: 'プラグイン呼び出しは現在の門では表示されていません。'};
		}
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

	// Enumerate capture endpoints, render (output) endpoints and running
	// apps via the native engine (`list-audio`), so app outputs can be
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
		// Ancestors of Fluxer are equally forbidden targets:
		// process loopback includes the target's whole tree, so an
		// ancestor's tree contains Fluxer and would echo the other
		// party. (The engine revalidates at capture time, including
		// PID reuse via the saved exe name.)
		const ownAncestors = new Set<number>();
		{
			let current: number | undefined = parentOf.get(process.pid);
			for (let depth = 0; depth < 32 && current != null && current !== 0; depth += 1) {
				if (ownAncestors.has(current)) break;
				ownAncestors.add(current);
				current = parentOf.get(current);
			}
		}
		const apps = processes
			.filter((proc) => proc.pid !== process.pid && !inOwnTree(proc.pid) && !ownAncestors.has(proc.pid))
			.sort((a, b) => {
				const hint = (name: string): number => (isLikelyDawProcessName(name) ? 0 : 1);
				return hint(a.name) - hint(b.name) || a.name.localeCompare(b.name);
			})
			.map((proc) => processLoopbackShareInput({pid: proc.pid, name: proc.name}));
		return {
			capture: rankShareInputEndpoints(parsed.capture ?? []).map(captureShareInput),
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
	ipcMain.handle(STUDIO_IPC_CHANNELS.selectScreenRegion, () => selectScreenRegion());
	ipcMain.handle(STUDIO_IPC_CHANNELS.machineInfo, () => machineInfo());
	// Startup does NOT auto-open studio settings (2026-12-14 speed
	// pass): rendering the settings tab + its profile/input/machine
	// loads on every launch taxed startup for a surface the user did
	// not ask for. Settings open on explicit action (settings UI,
	// shortcut). Re-launching only focuses the existing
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
