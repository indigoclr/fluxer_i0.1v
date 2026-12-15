// SPDX-License-Identifier: AGPL-3.0-or-later

import {spawn, type ChildProcessWithoutNullStreams} from 'node:child_process';
import {existsSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {createChildLogger} from '@electron/common/Logger';
import {IDLE_ACTIVITY, type ActivityState} from '@electron/studio/Activity';
import {isDiscordVoiceSendGateOpen, isPluginGateOpen} from '@electron/studio/Gate';
import {projectRuntimeProfile} from '@electron/studio/RuntimeProfile';
import {allInsertSlots, isBuiltinSlot, type StudioProfile} from '@electron/studio/Types';
import {vst3BlacklistKey} from '@electron/studio/Vst3Host';
import {lowSpecHooks, type MachineSpec, type QualityTier} from '@electron/studio/QualityTier';
import {app} from 'electron';

const logger = createChildLogger('StudioEngine');

/**
 * Electron-side owner of the native studio engine (`studio-engine`).
 *
 * The engine is a separate process on purpose: VST3 plugins, WASAPI
 * process-loopback capture and the mixer never run inside Electron, so a
 * plugin crash can at worst kill this child — never the call. Electron
 * owns power: the engine is spawned on activation (call / live share /
 * Discord send) and sent `shutdown` after the profile grace period when
 * activity goes idle, which returns all plugin CPU/memory to the OS.
 *
 * Wire protocol (must match the Rust crate exactly):
 * - stdin: JSON-lines commands (`configure`, `activity`, `open-editor`,
 *   `ping`, `shutdown`).
 * - stderr: JSON-lines events (`ready`, `levels`, `silence-warning`,
 *   `latency`, `latency-diagnostics`, `load-failed`, `error`, `pong`).
 *   A native plugin crash kills this process, so no event can name
 *   it; crash identification happens on unexpected exit (below).
 *   Anything non-JSON on stderr is treated as a plain log line.
 * - stdout: binary PCM frames at 48 kHz — magic `FXP1`, bus u8
 *   (0 = voice mono, 1 = live stereo), channels u8, frames u16 LE,
 *   seq u32 LE, then `frames * channels` interleaved f32 LE samples.
 *
 * A missing binary is a status, not an exception: the app keeps running
 * and the studio UI shows the build hint.
 */

/** Gain reduction of one built-in dynamics insert (compressor/gate/gain limiter). */
export interface StudioEngineBuiltinGr {
	readonly slotId: string;
	/** Gain reduction in dB (<= 0; 0 = no reduction). */
	readonly grDb: number;
	/** Gain limiter clip indication, separate from limiting. */
	readonly clip: boolean;
	/** Gate open state; present only for gate slots. */
	readonly gateOpen?: boolean;
	/** Held input/output peak dB since the previous report
	 * (editor operating point and in/out meters). */
	readonly inDb?: number;
	readonly outDb?: number;
}

export interface StudioEngineSourceLevel {
	readonly sourceId: string;
	readonly leftDb: number;
	readonly rightDb: number;
	readonly state: 'signal' | 'silent' | 'unrouted' | 'no-input' | 'muted' | 'inactive' | 'capture-stalled';
	readonly clip?: boolean;
}
export interface StudioEngineBusLevel {
	readonly busId: string;
	readonly leftDb: number;
	readonly rightDb: number;
	readonly clip?: boolean;
}
export interface StudioEngineLevels {
	readonly sources?: ReadonlyArray<StudioEngineSourceLevel>;
	readonly buses?: ReadonlyArray<StudioEngineBusLevel>;
	readonly voiceDb: number;
	readonly liveLeftDb: number;
	readonly liveRightDb: number;
	/** Post-master call tap levels (master strip meter). */
	readonly masterLeftDb?: number;
	readonly masterRightDb?: number;
	readonly voiceClip?: boolean;
	readonly liveClip?: boolean;
	/** Per-slot built-in GR, when the engine reports it. */
	readonly builtinGr?: ReadonlyArray<StudioEngineBuiltinGr>;
	/** External-slot wet/dry diagnostics from the engine. */
	readonly chainSlots?: ReadonlyArray<StudioEngineChainSlotDiag>;
	/** Measured worst 5 ms tick lateness since the previous diagnostic report (1 Hz). */
	readonly tickLateMs?: number;
	/** Measured capture-ring standing fill at report time. */
	readonly captureRingMs?: number;
	/** Measured mic capture-ring standing fill. */
	readonly captureRingMicMs?: number;
	/** Measured worst mixer-input capture-ring standing fill. */
	readonly captureRingInputMs?: number;
	/** Measured worst engine tick process time in the window. */
	readonly engineProcessMsMax?: number;
}

/** Measured 1 Hz latency diagnostics from the native engine. */
export interface StudioEngineLatencyDiagnostics {
	readonly tickLateMs: number;
	readonly captureRingMs: number;
	readonly captureRingMicMs: number;
	readonly captureRingInputMs: number;
	readonly engineProcessMsMax: number;
	/** Fixed-track capture proof: frames delivered, age of the
	 * last frame advance, stalled latch (frame absence, not
	 * silent samples). Absent on old engines. */
	readonly fixedCaptureFrames?: number;
	readonly fixedCaptureAgeMs?: number | null;
	readonly fixedCaptureStalled?: boolean;
	/** Additional-input capture proof, same counters; the
	 * stalled latch only ever sets for an endpoint selection
	 * (monitor / app-output frame absence is idle silence). */
	readonly additionalCaptureFrames?: number;
	readonly additionalCaptureAgeMs?: number | null;
	readonly additionalCaptureStalled?: boolean;
	/** Direct-share capture proof counters (diagnostics). */
	readonly shareCaptureFrames?: number;
	readonly shareCaptureAgeMs?: number | null;
	/** Suppression proof: would-be peak kept out of Bus/Master. */
	readonly suppressedPeakDb?: number;
	readonly suppressedRoutes?: number;
	readonly screenShareDirect?: boolean;
	readonly audioShareDirectLive?: boolean;
	readonly audioShareSuppressed?: boolean;
}

/** Direct-share suppression proof state (engine, on change). */
export interface StudioSuppressionState {
	readonly screenShareDirect: boolean;
	readonly audioShareWanted: boolean;
	readonly audioShareDirectLive: boolean;
	/** Audio-share direct output is actually stopped because
	 * screen-share direct audio wins (one direct track). */
	readonly audioShareSuppressed: boolean;
	/** Same-output additional inputs excluded from Bus/Master. */
	readonly suppressedSourceIds: ReadonlyArray<string>;
	/** Would-be peak (dB) measured on the excluded routes;
	 * -120 = suppressed source silent (structural only). */
	readonly suppressedPeakDb: number;
	readonly suppressedRoutes: number;
	readonly atMs: number;
}
export interface StudioEngineChainSlotDiag {
	readonly slotId: string;
	readonly loaded: boolean;
	readonly bypassed: boolean;
	readonly failed: boolean;
	readonly processed: boolean;
	readonly inDb: number;
	readonly outDb: number;
}

export interface StudioEngineSilenceWarning {
	readonly source: string;
	readonly silent: boolean;
	readonly message: string;
	/** Capture fault kind: capture-stalled (frames stopped,
	 * distinct from silent samples; fixed track = Master
	 * no-send, additional endpoint = that strip only) /
	 * capture-missing / recovered / capture-stalled-cleared
	 * (display gate change, not a frame recovery). Absent for
	 * plain silence warnings. */
	readonly kind?: string;
	readonly framesCaptured?: number;
	readonly lastFrameAgeMs?: number | null;
}

export interface StudioEngineLatencySlot {
	readonly slotId: string;
	/** Plug-in-declared latency (not an acoustic measurement). */
	readonly latencySamples: number;
	readonly failed: boolean;
	readonly bypassed?: boolean;
	readonly chain?: string;
	/** External VST3 load/reload in flight (track silent, not
	 * dry-passed; distinct from failed). */
	readonly loading?: boolean;
}

export interface StudioEngineLatencyPath {
	readonly captureRingMs: number;
	readonly engineBlockMs: number;
	readonly pluginMs: number;
	readonly voicePluginMs?: number;
	readonly masterPluginMs?: number;
	readonly compensationMs: number;
	readonly bridgeMs: number;
	readonly workletMs: number;
	readonly estimatedVoiceMs: number;
	readonly estimatedLiveMs: number;
}

export interface StudioEngineLatency {
	readonly totalSamples: number;
	readonly totalMs: number;
	/** Whole-path budget estimate (design values); null on old engines. */
	readonly path: StudioEngineLatencyPath | null;
	readonly slots: ReadonlyArray<StudioEngineLatencySlot>;
}

export type StudioEngineEvent =
	| {readonly type: 'ready'; readonly version: string; readonly platform: string}
	| ({readonly type: 'levels'} & StudioEngineLevels)
	| ({readonly type: 'silence-warning'} & StudioEngineSilenceWarning)
	| ({readonly type: 'latency'} & StudioEngineLatency)
	| ({readonly type: 'latency-diagnostics'} & StudioEngineLatencyDiagnostics)
	| {readonly type: 'load-failed'; readonly slotId: string; readonly reason: string}
	| {readonly type: 'plugin-loaded'; readonly slotId: string; readonly name: string; readonly classId: string; readonly path: string; readonly diagnostics: string}
	| {readonly type: 'error'; readonly message: string; readonly slotId?: string; readonly source?: string}
	| {readonly type: 'capture-recovered'; readonly source: string}
	| ({readonly type: 'suppression-state'} & Omit<StudioSuppressionState, 'atMs'>)
	| {readonly type: 'editor-opened'; readonly slotId: string; readonly name: string; readonly visible: boolean; readonly diagnostics: string}
	| {readonly type: 'editor-failed'; readonly slotId: string; readonly stage: string; readonly message: string}
	| {readonly type: 'editor-closed'; readonly slotId: string; readonly x?: number; readonly y?: number}
	| {readonly type: 'plugin-loading'; readonly slotId: string}
	| {readonly type: 'editor-opening'; readonly slotId: string}
	| {readonly type: 'plugin-state'; readonly slotId: string; readonly stateBase64: string}
	| {
			readonly type: 'activity-ack';
			readonly gateSeq: number;
			readonly voiceSendMuted: boolean;
			readonly pushToTalkGated: boolean;
			readonly masterSendBlocked: boolean;
	  }
	| {readonly type: 'pong'};

/** Desired Master OUT gate values a gate report must ack. */
export interface StudioGateValues {
	readonly voiceSendMuted: boolean;
	readonly pushToTalkGated: boolean;
	readonly masterSendBlocked: boolean;
}

export interface StudioGateAckResult {
	readonly ok: boolean;
	/** True only when the native engine itself acked applying
	 * the gate. False with ok:true means the engine is stopped
	 * (no Master audio exists; the stored gate is sent on
	 * spawn before any PCM). */
	readonly engineAcked: boolean;
	readonly error: string | null;
}

export interface StudioEngineStatus {
	readonly running: boolean;
	readonly ready: boolean;
	readonly binaryPath: string | null;
	readonly version: string | null;
	readonly platform: string | null;
	readonly levels: StudioEngineLevels | null;
	readonly silenceWarning: StudioEngineSilenceWarning | null;
	/** Every active per-source silence warning (never hidden). */
	readonly silenceWarnings: ReadonlyArray<StudioEngineSilenceWarning>;
	/** Per-slot fault reasons (load failure / crash isolation). */
	readonly slotFaults: ReadonlyArray<{readonly slotId: string; readonly reason: string}>;
	/** External slots currently loading/reloading: slot face
	 * shows 読込中, track silent (never dry-passed). */
	readonly loadingSlotIds: ReadonlyArray<string>;
	readonly latency: StudioEngineLatency | null;
	/** Latest measured capture/engine diagnostics (1 Hz), or null. */
	readonly latencyDiagnostics: StudioEngineLatencyDiagnostics | null;
	/** Latest suppression proof state, or null before the
	 * engine first reports it. */
	readonly suppression: StudioSuppressionState | null;
	readonly lastError: string | null;
	/** Fixed-track (standard input) capture failure, or null.
	 * While set, Master OUT is explicit no-send in Gate 1. */
	readonly fixedInputError: string | null;
	readonly restartCount: number;
	/** PCM frames dropped because a sequence gap was observed. */
	readonly droppedPcmFrames: number;
	readonly activity: ActivityState;
	readonly monitorMode: boolean;
	/** True while activity demands the engine (call/live/Discord/UI). */
	readonly desiredRunning: boolean;
	/** Slots fault-isolated after repeated unknown crashes:
	 * their track is silent (never dry-passed), runtime only,
	 * never written to the profile. */
	readonly isolatedSlotIds: ReadonlyArray<string>;
	/** Why the engine is not running, or null while running/starting. */
	readonly stopReason: string | null;
	/** Gate ack diagnostics: failure latch + last engine ack. */
	readonly gateAck: {
		readonly failed: boolean;
		readonly lastEngineAckAtMs: number | null;
		readonly lastEngineAck: StudioGateValues | null;
	};
}

export interface StudioEngineCallbacks {
	/** Master OUT PCM (bus 1): interleaved stereo float32,
	 * 48 kHz. The one signal: published as a single stereo
	 * track and listened to locally by Monitor playback and
	 * the mic test. There is no Voice/Mix split bus and no
	 * Monitor cue / mic-test bus. */
	readonly onMasterPcm?: (samples: Float32Array) => void;
	/**
	 * Direct share-audio PCM (bus 2): share-origin capture with
	 * strip preamp/fader/pan only, bypassing mixer routing and
	 * the master. Published as its own ScreenShareAudio track.
	 */
	readonly onShareDirectPcm?: (samples: Float32Array) => void;
	/**
	 * Discord PCM (reserved bus 253): interleaved stereo
	 * float32, 48 kHz. The same Master OUT as bus 1.
	 */
	readonly onDiscordPcm?: (samples: Float32Array) => void;
	/** Every parsed engine event, for UI/logging. */
	readonly onEvent?: (event: StudioEngineEvent) => void;
	/**
	 * Record a crash strike for an unambiguously identified culprit
	 * slot (see identifyCrashCulprit). The callback persists strikes
	 * and blacklists only on repeated crashes; return the updated
	 * profile so a restart configures with it.
	 */
	readonly onBlacklistSlots?: (
		slotIds: ReadonlyArray<string>,
		reason: string,
	) => StudioProfile | null | undefined;
}

const PCM_MAGIC = Buffer.from('FXP1', 'ascii');
const PCM_HEADER_BYTES = 12; // magic(4) + bus(1) + channels(1) + frames u16 + seq u32
const PCM_BUS_MASTER = 1;
const PCM_BUS_SHARE_DIRECT = 2;
/** Reserved dedicated Discord destination bus (same Master OUT). */
const PCM_BUS_DISCORD = 253;
const MAX_PCM_CHANNELS = 8;
const MAX_PCM_FRAMES_PER_PACKET = 48000; // 1 s at 48 kHz; anything larger is corruption
const MAX_RESTARTS = 5;
const RESTART_BASE_DELAY_MS = 500;
const RESTART_MAX_DELAY_MS = 30000;
/** Ready for this long counts as stable and resets the restart budget. */
const STABLE_AFTER_MS = 30000;
const SHUTDOWN_KILL_AFTER_MS = 2000;
/** Editor sessions hold the engine at least this long while otherwise idle. */
const EDITOR_HOLD_MIN_MS = 120000;
/** No `ready` event within this long = hung startup; kill + restart. */
const STARTUP_TIMEOUT_MS = 15000;
/**
 * No PCM frame for this long while a destination is live (call /
 * share / Discord / mic test, where the engine emits every 5 ms) =
 * wedged audio loop; kill + restart instead of silent dead air.
 */
const PCM_WATCHDOG_MS = 5000;
/**
 * Deadline for one editor-creation attempt to produce
 * editor-opened / editor-failed, measured from creation
 * start (the editor-opening breadcrumb), not from the open
 * request. This is the single owner of the deadline (native
 * mirrors the value as EDITOR_OPEN_TIMEOUT_SECS in vst3.rs):
 * neither platform editor path had one (Windows only had the
 * state-capture watchdog), so a hung vendor
 * createView/attached left the slot "opening" forever. The
 * plug-in load phase before creation has its own named
 * loading state and 60 s native preload deadline, so while
 * the slot is loading the editor deadline is disarmed -- a
 * slow WaveShell load (or an authorization popup during
 * load) must not consume the creation budget and fault the
 * editor before creation even starts. On expiry a named
 * editor-failed (stage=editor-open-timeout) is surfaced, the
 * pending claim is cleared so the user can retry, and the
 * engine stays held for that slot: vendor GUI creation
 * cannot be killed in-process and an authorization popup
 * must never be timed out on the user, so a late
 * editor-opened still recovers, and a retry while creation
 * is still in flight coalesces natively instead of queueing
 * a second creation behind the popup. Audio/call never stop
 * for an editor hang; a timeout is never a blacklist strike.
 */
const EDITOR_OPEN_TIMEOUT_MS = 30000;

export interface StudioEngineOptions {
	/** Test seam; production uses STARTUP_TIMEOUT_MS. */
	readonly startupTimeoutMs?: number;
	/** Test seam; production uses PCM_WATCHDOG_MS. */
	readonly pcmWatchdogMs?: number;
	/** Test seam; production grace is fixed at 10 s (not a setting). */
	readonly powerGraceMs?: number;
	/** Test seam; production uses EDITOR_OPEN_TIMEOUT_MS. */
	readonly editorOpenTimeoutMs?: number;
}

export const ENGINE_NOT_FOUND_ERROR =
	'engine binary not found: studio-engine が見つかりません。' +
	'`pnpm --filter fluxer_desktop build:studio-engine` でビルドするか、' +
	'FLUXER_STUDIO_ENGINE 環境変数でパスを指定してください。';

function engineBinaryName(): string {
	return process.platform === 'win32' ? 'studio-engine.exe' : 'studio-engine';
}

function appPath(): string | null {
	try {
		return app.getAppPath();
	} catch {
		return null;
	}
}

/**
 * Locate the engine binary, in priority order: explicit env override,
 * packaged extraResources, next to the portable executable, then dev
 * build outputs. Returns null when absent (never throws).
 */
let locateCache: {key: string; at: number; path: string | null} | null = null;

export function locateStudioEngineBinary(): string | null {
	// getStatus() is polled every 250 ms while the mixer is open and
	// the engine is stopped; probing ~7 candidate paths with
	// existsSync each poll is pure filesystem traffic (worse on a
	// portable USB stick). Cache briefly, keyed by the inputs that
	// can change the answer.
	const cacheKey = `${process.env.FLUXER_STUDIO_ENGINE ?? ''}|${process.resourcesPath ?? ''}|${process.execPath}`;
	const now = Date.now();
	if (locateCache != null && locateCache.key === cacheKey && now - locateCache.at < 2000) {
		return locateCache.path;
	}
	const name = engineBinaryName();
	const candidates: Array<string> = [];
	const fromEnv = process.env.FLUXER_STUDIO_ENGINE;
	if (fromEnv != null && fromEnv.length > 0) candidates.push(fromEnv);
	if (typeof process.resourcesPath === 'string' && process.resourcesPath.length > 0) {
		candidates.push(join(process.resourcesPath, 'studio-engine', name));
	}
	// Portable folder: binary dropped next to the app executable.
	const execDir = dirname(process.execPath);
	candidates.push(join(execDir, 'studio-engine', name), join(execDir, name));
	const base = appPath();
	if (base != null) {
		candidates.push(
			join(base, 'native', 'studio-engine', 'dist-bin', name),
			join(base, 'native', 'studio-engine', 'target', 'release', name),
			// Dev: app path may be dist/ or the repo subdir layout.
			join(base, '..', 'native', 'studio-engine', 'dist-bin', name),
			join(base, '..', 'native', 'studio-engine', 'target', 'release', name),
		);
	}
	const found = candidates.find((candidate) => existsSync(candidate)) ?? null;
	locateCache = {key: cacheKey, at: now, path: found};
	return found;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value != null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Levels events carry slow diagnostics (chainSlots / tickLateMs /
 * captureRingMs) at most once per second, while meters and
 * built-in GR arrive at the full tier rate. Preserve the last
 * reported diagnostics across meter-only events so consumers never
 * see them flicker away; a fresh report always replaces them.
 * Exported for tests.
 */
export function mergeLevelsDiagnostics(
	previous: StudioEngineLevels | null,
	event: StudioEngineLevels,
): StudioEngineLevels {
	return {
		voiceDb: event.voiceDb,
		liveLeftDb: event.liveLeftDb,
		liveRightDb: event.liveRightDb,
		masterLeftDb: event.masterLeftDb,
		masterRightDb: event.masterRightDb,
		voiceClip: event.voiceClip,
		liveClip: event.liveClip,
		...(event.sources != null ? {sources: event.sources} : {}),
		...(event.buses != null ? {buses: event.buses} : {}),
		...(event.builtinGr != null ? {builtinGr: event.builtinGr} : {}),
		...(event.chainSlots != null
			? {chainSlots: event.chainSlots}
			: previous?.chainSlots != null
				? {chainSlots: previous.chainSlots}
				: {}),
		...(event.tickLateMs != null
			? {tickLateMs: event.tickLateMs}
			: previous?.tickLateMs != null
				? {tickLateMs: previous.tickLateMs}
				: {}),
		...(event.captureRingMs != null
			? {captureRingMs: event.captureRingMs}
			: previous?.captureRingMs != null
				? {captureRingMs: previous.captureRingMs}
				: {}),
		...(event.captureRingMicMs != null
			? {captureRingMicMs: event.captureRingMicMs}
			: previous?.captureRingMicMs != null
				? {captureRingMicMs: previous.captureRingMicMs}
				: {}),
		...(event.captureRingInputMs != null
			? {captureRingInputMs: event.captureRingInputMs}
			: previous?.captureRingInputMs != null
				? {captureRingInputMs: previous.captureRingInputMs}
				: {}),
		...(event.engineProcessMsMax != null
			? {engineProcessMsMax: event.engineProcessMsMax}
			: previous?.engineProcessMsMax != null
				? {engineProcessMsMax: previous.engineProcessMsMax}
				: {}),
	};
}

/** Exported for synthetic editor-event tests. */
export function parseEngineEvent(line: string): StudioEngineEvent | null {
	let raw: unknown;
	try {
		raw = JSON.parse(line);
	} catch {
		return null;
	}
	if (!isRecord(raw) || typeof raw.type !== 'string') return null;
	const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
	const str = (value: unknown): string => (typeof value === 'string' ? value : '');
	switch (raw.type) {
		case 'ready':
			return {type: 'ready', version: str(raw.version), platform: str(raw.platform)};
		case 'levels':
			return {
				type: 'levels',
				voiceDb: num(raw.voiceDb),
				liveLeftDb: num(raw.liveLeftDb),
				liveRightDb: num(raw.liveRightDb),
				masterLeftDb: num(raw.masterLeftDb),
				masterRightDb: num(raw.masterRightDb),
				voiceClip: raw.voiceClip === true,
				liveClip: raw.liveClip === true,
				...(typeof raw.tickLateMs === 'number' && Number.isFinite(raw.tickLateMs) ? {tickLateMs: raw.tickLateMs} : {}),
				...(typeof raw.captureRingMs === 'number' && Number.isFinite(raw.captureRingMs) ? {captureRingMs: raw.captureRingMs} : {}),
				...(typeof raw.captureRingMicMs === 'number' && Number.isFinite(raw.captureRingMicMs) ? {captureRingMicMs: raw.captureRingMicMs} : {}),
				...(typeof raw.captureRingInputMs === 'number' && Number.isFinite(raw.captureRingInputMs) ? {captureRingInputMs: raw.captureRingInputMs} : {}),
				...(typeof raw.engineProcessMsMax === 'number' && Number.isFinite(raw.engineProcessMsMax) ? {engineProcessMsMax: raw.engineProcessMsMax} : {}),
				...(Array.isArray(raw.sources) ? {sources: raw.sources.filter(isRecord).map((e) => ({
					sourceId: str(e.sourceId), leftDb: num(e.leftDb), rightDb: num(e.rightDb),
					state: (['signal','silent','unrouted','no-input','muted','inactive','capture-stalled'].includes(str(e.state)) ? str(e.state) : 'silent') as StudioEngineSourceLevel['state'], clip: e.clip === true,
				}))} : {}),
				...(Array.isArray(raw.buses) ? {buses: raw.buses.filter(isRecord).map((e) => ({
					busId: str(e.busId), leftDb: num(e.leftDb), rightDb: num(e.rightDb), clip: e.clip === true,
				}))} : {}),
				...(Array.isArray(raw.chainSlots)
					? {
							chainSlots: raw.chainSlots.filter(isRecord).map((entry) => ({
								slotId: str(entry.slotId),
								loaded: entry.loaded === true,
								bypassed: entry.bypassed === true,
								failed: entry.failed === true,
								processed: entry.processed === true,
								inDb: num(entry.inDb),
								outDb: num(entry.outDb),
							})),
						}
					: {}),
				...(Array.isArray(raw.builtinGr)
					? {
							builtinGr: raw.builtinGr.filter(isRecord).map((entry) => ({
								slotId: str(entry.slotId),
								grDb: num(entry.grDb),
								clip: entry.clip === true,
								// Gate lamp + editor in/out meters: preserve exactly
								// what the engine reported (absent stays absent).
								...(typeof entry.gateOpen === 'boolean' ? {gateOpen: entry.gateOpen} : {}),
								...(typeof entry.inDb === 'number' && Number.isFinite(entry.inDb) ? {inDb: entry.inDb} : {}),
								...(typeof entry.outDb === 'number' && Number.isFinite(entry.outDb) ? {outDb: entry.outDb} : {}),
							})),
						}
					: {}),
			};
		case 'silence-warning':
			return {
				type: 'silence-warning',
				source: str(raw.source),
				silent: raw.silent === true,
				message: str(raw.message),
				...(str(raw.kind) ? {kind: str(raw.kind)} : {}),
				...(typeof raw.framesCaptured === 'number' && Number.isFinite(raw.framesCaptured)
					? {framesCaptured: raw.framesCaptured}
					: {}),
				...(raw.lastFrameAgeMs === null ||
				(typeof raw.lastFrameAgeMs === 'number' && Number.isFinite(raw.lastFrameAgeMs))
					? {lastFrameAgeMs: raw.lastFrameAgeMs as number | null}
					: {}),
			};
		case 'suppression-state':
			return {
				type: 'suppression-state',
				screenShareDirect: raw.screenShareDirect === true,
				audioShareWanted: raw.audioShareWanted === true,
				audioShareDirectLive: raw.audioShareDirectLive === true,
				audioShareSuppressed: raw.audioShareSuppressed === true,
				suppressedSourceIds: Array.isArray(raw.suppressedSourceIds)
					? raw.suppressedSourceIds.filter(
							(id): id is string => typeof id === 'string' && id !== '',
						)
					: [],
				suppressedPeakDb: num(raw.suppressedPeakDb),
				suppressedRoutes: num(raw.suppressedRoutes),
			};
		case 'latency': {
			const path = isRecord(raw.path) ? raw.path : null;
			return {
				type: 'latency',
				totalSamples: num(raw.totalSamples),
				totalMs: num(raw.totalMs),
				path:
					path == null
						? null
						: {
								captureRingMs: num(path.captureRingMs),
								engineBlockMs: num(path.engineBlockMs),
								pluginMs: num(path.pluginMs),
								...(typeof path.voicePluginMs === 'number' && Number.isFinite(path.voicePluginMs) ? {voicePluginMs: path.voicePluginMs} : {}),
								...(typeof path.masterPluginMs === 'number' && Number.isFinite(path.masterPluginMs) ? {masterPluginMs: path.masterPluginMs} : {}),
								compensationMs: num(path.compensationMs),
								bridgeMs: num(path.bridgeMs),
								workletMs: num(path.workletMs),
								estimatedVoiceMs: num(path.estimatedVoiceMs),
								estimatedLiveMs: num(path.estimatedLiveMs),
							},
				slots: (Array.isArray(raw.slots) ? raw.slots : [])
					.filter(isRecord)
					.map((slot) => ({
						slotId: str(slot.slotId),
						latencySamples: num(slot.latencySamples),
						failed: slot.failed === true,
						bypassed: slot.bypassed === true,
						loading: slot.loading === true,
						...(str(slot.chain) ? {chain: str(slot.chain)} : {}),
					})),
			};
		}
		case 'latency-diagnostics':
			return {
				type: 'latency-diagnostics',
				tickLateMs: num(raw.tickLateMs),
				captureRingMs: num(raw.captureRingMs),
				captureRingMicMs: num(raw.captureRingMicMs),
				captureRingInputMs: num(raw.captureRingInputMs),
				engineProcessMsMax: num(raw.engineProcessMsMax),
				...(typeof raw.fixedCaptureFrames === 'number' &&
				Number.isFinite(raw.fixedCaptureFrames)
					? {fixedCaptureFrames: raw.fixedCaptureFrames}
					: {}),
				...(raw.fixedCaptureAgeMs === null ||
				(typeof raw.fixedCaptureAgeMs === 'number' &&
					Number.isFinite(raw.fixedCaptureAgeMs))
					? {fixedCaptureAgeMs: raw.fixedCaptureAgeMs as number | null}
					: {}),
				...(typeof raw.fixedCaptureStalled === 'boolean'
					? {fixedCaptureStalled: raw.fixedCaptureStalled}
					: {}),
				...(typeof raw.additionalCaptureFrames === 'number' &&
				Number.isFinite(raw.additionalCaptureFrames)
					? {additionalCaptureFrames: raw.additionalCaptureFrames}
					: {}),
				...(raw.additionalCaptureAgeMs === null ||
				(typeof raw.additionalCaptureAgeMs === 'number' &&
					Number.isFinite(raw.additionalCaptureAgeMs))
					? {additionalCaptureAgeMs: raw.additionalCaptureAgeMs as number | null}
					: {}),
				...(typeof raw.additionalCaptureStalled === 'boolean'
					? {additionalCaptureStalled: raw.additionalCaptureStalled}
					: {}),
				...(typeof raw.shareCaptureFrames === 'number' &&
				Number.isFinite(raw.shareCaptureFrames)
					? {shareCaptureFrames: raw.shareCaptureFrames}
					: {}),
				...(raw.shareCaptureAgeMs === null ||
				(typeof raw.shareCaptureAgeMs === 'number' &&
					Number.isFinite(raw.shareCaptureAgeMs))
					? {shareCaptureAgeMs: raw.shareCaptureAgeMs as number | null}
					: {}),
				...(typeof raw.suppressedPeakDb === 'number' &&
				Number.isFinite(raw.suppressedPeakDb)
					? {suppressedPeakDb: raw.suppressedPeakDb}
					: {}),
				...(typeof raw.suppressedRoutes === 'number' &&
				Number.isFinite(raw.suppressedRoutes)
					? {suppressedRoutes: raw.suppressedRoutes}
					: {}),
				...(typeof raw.screenShareDirect === 'boolean'
					? {screenShareDirect: raw.screenShareDirect}
					: {}),
				...(typeof raw.audioShareDirectLive === 'boolean'
					? {audioShareDirectLive: raw.audioShareDirectLive}
					: {}),
				...(typeof raw.audioShareSuppressed === 'boolean'
					? {audioShareSuppressed: raw.audioShareSuppressed}
					: {}),
			};
		case 'load-failed':
			return {type: 'load-failed', slotId: str(raw.slotId), reason: str(raw.reason)};
		case 'plugin-loaded':
			return {type: 'plugin-loaded', slotId: str(raw.slotId), name: str(raw.name), classId: str(raw.classId), path: str(raw.path),
				diagnostics: `path=${str(raw.path)} inputBuses=${num(raw.inputBuses)} outputBuses=${num(raw.outputBuses)} inChannels=${num(raw.inChannels)} outChannels=${num(raw.outChannels)} latencySamples=${num(raw.latencySamples)} hostContext=${str(raw.hostContext)}`};
		case 'error':
			return {type: 'error', message: str(raw.message),
				...(str(raw.slotId) ? {slotId: str(raw.slotId)} : {}),
				...(str(raw.source) ? {source: str(raw.source)} : {})};
		case 'capture-recovered':
			return {type: 'capture-recovered', source: str(raw.source)};
		case 'editor-opened':
			return {type: 'editor-opened', slotId: str(raw.slotId), name: str(raw.name),
				visible: raw.visible === true, diagnostics: str(raw.diagnostics)};
		case 'editor-failed':
			return {type: 'editor-failed', slotId: str(raw.slotId),
				stage: str(raw.stage) || 'unknown', message: str(raw.message)};
		case 'editor-closed':
			return {type: 'editor-closed', slotId: str(raw.slotId),
				...(typeof raw.x === 'number' ? {x: raw.x} : {}),
				...(typeof raw.y === 'number' ? {y: raw.y} : {})};
		case 'plugin-loading':
			return {type: 'plugin-loading', slotId: str(raw.slotId)};
		case 'editor-opening':
			return {type: 'editor-opening', slotId: str(raw.slotId)};
		case 'plugin-state': {
			const state = str(raw.stateBase64);
			// Size validation before it can reach the profile:
			// 16 MiB binary cap => ~22.4M base64 chars.
			if (state.length === 0 || state.length > 23_000_000 || !/^[A-Za-z0-9+/=\s]+$/.test(state)) {
				return null;
			}
			return {type: 'plugin-state', slotId: str(raw.slotId), stateBase64: state};
		}
		case 'activity-ack':
			return {
				type: 'activity-ack',
				gateSeq: num(raw.gateSeq),
				voiceSendMuted: raw.voiceSendMuted === true,
				pushToTalkGated: raw.pushToTalkGated === true,
				masterSendBlocked: raw.masterSendBlocked === true,
			};
		case 'pong':
			return {type: 'pong'};
		default:
			return null;
	}
}

export interface CrashSuspectState {
	readonly loadedSlotIds: ReadonlySet<string>;
	readonly loadingSlotIds: ReadonlySet<string>;
	readonly editorOpeningSlotIds: ReadonlySet<string>;
	readonly openEditorSlotIds: ReadonlySet<string>;
	readonly failedSlotIds: ReadonlySet<string>;
	/** Latest chain diagnostics by slot id, when reported. */
	readonly diagBySlotId?: ReadonlyMap<string, {loaded: boolean; bypassed: boolean; failed: boolean}>;
}

/**
 * Crash culprit by elimination + breadcrumbs. Suspects are
 * enabled, non-empty, external, non-bypassed, non-blacklisted,
 * non-failed slots that are actually loaded / loading / opening
 * an editor / editor-open in this engine process. A single
 * editor-opening or loading breadcrumb names the culprit (crash
 * during that operation); otherwise only a sole suspect is
 * named. Anything else is unknown — never guess.
 */
export function identifyCrashCulprit(
	profile: StudioProfile | null,
	state: CrashSuspectState,
): {culprit: string | null; suspects: Array<string>} {
	if (profile == null) return {culprit: null, suspects: []};
	const blacklist = new Set(profile.vst3Blacklist.map((entry) => entry.toLowerCase()));
	const suspects = allInsertSlots(profile)
		.filter((slot) => {
			if (!slot.enabled || slot.empty === true || isBuiltinSlot(slot) || slot.bypassed) return false;
			const key = vst3BlacklistKey(slot).toLowerCase();
			if (blacklist.has(key)) return false;
			if (slot.classId != null && blacklist.has(slot.classId.toLowerCase())) return false;
			if (slot.classId == null && blacklist.has(slot.path.toLowerCase())) return false;
			if (state.failedSlotIds.has(slot.id)) return false;
			const diag = state.diagBySlotId?.get(slot.id);
			if (diag != null && (diag.bypassed || diag.failed)) return false;
			return (
				state.loadedSlotIds.has(slot.id) ||
				state.loadingSlotIds.has(slot.id) ||
				state.editorOpeningSlotIds.has(slot.id) ||
				state.openEditorSlotIds.has(slot.id) ||
				diag?.loaded === true
			);
		})
		.map((slot) => slot.id);
	const opening = suspects.filter((id) => state.editorOpeningSlotIds.has(id));
	if (opening.length === 1) return {culprit: opening[0] ?? null, suspects};
	const loading = suspects.filter((id) => state.loadingSlotIds.has(id));
	if (loading.length === 1) return {culprit: loading[0] ?? null, suspects};
	if (suspects.length === 1) return {culprit: suspects[0] ?? null, suspects};
	return {culprit: null, suspects};
}

/**
 * Merge captured external plug-in state into a profile copy.
 * Returns null when the slot is unknown/built-in/empty, the
 * state is oversize/invalid, or it is unchanged (no save, no
 * configure, no rebuild loop).
 */
export function mergePluginStateIntoProfile(
	profile: StudioProfile,
	slotId: string,
	stateBase64: string,
): StudioProfile | null {
	if (
		stateBase64.length === 0 ||
		stateBase64.length > 23_000_000 ||
		!/^[A-Za-z0-9+/=\s]+$/.test(stateBase64)
	) {
		return null;
	}
	const slot = allInsertSlots(profile).find((candidate) => candidate.id === slotId);
	if (slot == null || slot.empty === true || isBuiltinSlot(slot)) return null;
	if (slot.stateBase64 === stateBase64) return null;
	const replace = (slots: StudioProfile['voiceFx']['vst3Slots']) =>
		slots.map((candidate) =>
			candidate.id === slotId ? {...candidate, stateBase64} : candidate,
		);
	return {
		...profile,
		voiceFx: {...profile.voiceFx, vst3Slots: replace(profile.voiceFx.vst3Slots)},
		strips: profile.strips.map((strip) =>
			strip.inserts == null ? strip : {...strip, inserts: replace(strip.inserts)},
		),
		buses: profile.buses.map((bus) =>
			bus.inserts == null ? bus : {...bus, inserts: replace(bus.inserts)},
		),
		masterInserts: replace(profile.masterInserts ?? []),
	};
}

/**
 * Runtime-only blacklist keys for crash-isolated slots. The
 * engine treats a blacklisted slot as a fault: that track is
 * silent (manual bypass excepted), other tracks continue.
 * Isolation must never rewrite a slot to bypassed (dry pass)
 * and never touch the saved profile blacklist.
 */
export function runtimeIsolationBlacklist(
	profile: StudioProfile,
	isolatedSlotIds: ReadonlySet<string>,
): Array<string> {
	if (isolatedSlotIds.size === 0) return [...profile.vst3Blacklist];
	const keys = new Set(profile.vst3Blacklist);
	for (const slot of allInsertSlots(profile)) {
		if (!isolatedSlotIds.has(slot.id)) continue;
		if (!slot.enabled || slot.empty === true || isBuiltinSlot(slot)) continue;
		keys.add(vst3BlacklistKey(slot));
	}
	return [...keys];
}

export const CRASH_ISOLATION_REASON =
	'繰り返しクラッシュの疑いで隔離中です（このトラックは無音。エディタを開くと再試行します）';

export class StudioEngine {
	private readonly callbacks: StudioEngineCallbacks;
	private child: ChildProcessWithoutNullStreams | null = null;
	private binaryPath: string | null = null;
	private ready = false;
	private version: string | null = null;
	private platform: string | null = null;
	private levels: StudioEngineLevels | null = null;
	// Silence warnings are per source (mixer input aggregate,
	// audio-share direct): one path recovering must not clear
	// another path's ASIO blind-spot warning.
	private silenceWarnings = new Map<string, StudioEngineSilenceWarning>();
	private latency: StudioEngineLatency | null = null;
	private latencyDiagnostics: StudioEngineLatencyDiagnostics | null = null;
	private suppression: StudioSuppressionState | null = null;
	private lastLatencyLogAtMs = 0;
	/** Measured engine->main PCM inter-arrival gaps per bus. */
	private lastPcmAtByBus = new Map<number, number>();
	private pcmGapMaxMsByBus = new Map<number, number>();
	private lastError: string | null = null;
	/** Source/slot that raised lastError, so its recovery event
	 * (capture-recovered / plugin-loaded / editor-opened) clears
	 * the warning instead of leaving it displayed forever. */
	private lastErrorSource: string | null = null;
	private fixedInputError: string | null = null;
	private restartCount = 0;
	private droppedPcmFrames = 0;

	private profile: StudioProfile | null = null;
	private activity: ActivityState = IDLE_ACTIVITY;
	/** True while activity demands the engine (call/live/Discord). */
	private desiredRunning = false;
	private intentionalStop = false;
	/** Child already sent `shutdown` but not yet exited (stopping race). */
	private stoppingChild: ChildProcessWithoutNullStreams | null = null;
	/** Explicit teardown (app quit): never respawn, even for editors. */
	private teardownRequested = false;
	private shutdownTimer: NodeJS.Timeout | null = null;
	private restartTimer: NodeJS.Timeout | null = null;
	private stableTimer: NodeJS.Timeout | null = null;
	private killTimer: NodeJS.Timeout | null = null;
	private startupTimer: NodeJS.Timeout | null = null;
	private pcmWatchdogTimer: NodeJS.Timeout | null = null;
	private lastPcmAtMs = 0;
	/** Why the watchdog/startup timer killed the child, for status. */
	private killReason: string | null = null;
	/** Editor hold deadline; idle shutdown must not kill open editors. */
	private editorHoldUntilMs = 0;
	/** Editors confirmed open: they hold the engine indefinitely. */
	private openEditorSlotIds = new Set<string>();
	/** Editor opens queued for the next engine process (stopping/restart). */
	private pendingEditorSlotIds = new Set<string>();
	/** Per-slot editor-open deadline timers (see EDITOR_OPEN_TIMEOUT_MS). */
	private editorOpenTimers = new Map<string, NodeJS.Timeout>();
	/**
	 * Slots whose editor-open attempt timed out while creation
	 * may still be running in the engine. They hold the engine
	 * (a late editor-opened / editor-failed / editor-closed or
	 * an explicit close releases the hold) so an idle shutdown
	 * never kills a vendor authorization popup mid-wait.
	 */
	private timedOutEditorSlotIds = new Set<string>();
	private readonly startupTimeoutMs: number;
	private readonly pcmWatchdogMs: number;
	private readonly powerGraceMs: number;
	private readonly editorOpenTimeoutMs: number;

	private stderrBuffer = '';
	private pcmBuffer: Buffer = Buffer.alloc(0);
	private lastSeqByBus = new Map<number, number>();
	private lastConfigureJson: string | null = null;
	/**
	 * Identity of the profile object last sent as configure (+ tier
	 * override at the time). Profiles are immutable snapshots (every
	 * save replaces the object), so the same reference can never need
	 * a re-send — this skips stringifying the whole profile (plugin
	 * state included) on every activity report / save echo.
	 */
	private lastConfigureProfile: StudioProfile | null = null;
	private lastConfigureTier: QualityTier | null = null;
	/** Monotonic configure sequence, separate from the persisted
	 * profile revision: deferred drag edits configure before the
	 * disk write bumps revision, and the engine graph plan keys
	 * on this sequence so drags are audible immediately. */
	private configureSequence = 0;
	private lastConfigureFingerprint: string | null = null;
	/** Crash-suspect tracking for this engine process. */
	private loadedSlotIds = new Set<string>();
	private loadingSlotIds = new Set<string>();
	private editorOpeningSlotIds = new Set<string>();
	private failedSlotIds = new Set<string>();
	private slotFaultReasons = new Map<string, string>();
	private diagBySlotId = new Map<string, {loaded: boolean; bypassed: boolean; failed: boolean}>();
	/** Repeated unknown crashes isolate suspects at runtime. */
	private unknownCrashCount = 0;
	private isolatedSlotIds = new Set<string>();
	private isolationVersion = 0;
	private lastConfigureIsolationVersion = -1;
	/** Async spawn failure (ENOENT/EACCES) for the current child. */
	private spawnFailed = false;
	/** Auto-degraded tier from main-process pressure sampling. */
	private tierOverride: QualityTier | null = null;
	/** Runtime machine detection (main process); never persisted. */
	private machineSpec: MachineSpec | null = null;
	/** Gate ack: monotonic seq stamped on each activity send;
	 * the engine echoes it in activity-ack after applying. */
	private gateSeqCounter = 0;
	private lastSentGateSeq = 0;
	private lastEngineGateAck: (StudioGateValues & {gateSeq: number; atMs: number}) | null = null;
	private gateAckWaiters = new Set<() => void>();
	/** Ack failure latch: OR-ed into masterSendBlocked so an
	 * unacknowledged gate change fails closed in the engine
	 * until a later gate report acks. */
	private gateAckFailed = false;

	/** Apply runtime machine detection and reconfigure if caps move. */
	public setMachineSpec(spec: MachineSpec | null): void {
		const same =
			(this.machineSpec == null && spec == null) ||
			(this.machineSpec != null && spec != null &&
				this.machineSpec.cores === spec.cores &&
				this.machineSpec.totalRamGB === spec.totalRamGB &&
				this.machineSpec.gpuName === spec.gpuName &&
				this.machineSpec.hwEncoder === spec.hwEncoder);
		if (same) return;
		this.machineSpec = spec;
		this.lastConfigureProfile = null;
		if (this.child != null) this.sendConfigure();
	}

	/** Apply an auto-degraded tier (meter throttling) and reconfigure. */
	public setTierOverride(tier: QualityTier | null): void {
		if (tier === this.tierOverride) return;
		this.tierOverride = tier;
		if (this.child != null) this.sendConfigure();
	}

	public getFixedInputError(): string | null {
		return this.fixedInputError;
	}

	public getTierOverride(): QualityTier | null {
		return this.tierOverride;
	}
	private lastActivityJson: string | null = null;

	public constructor(callbacks: StudioEngineCallbacks = {}, options: StudioEngineOptions = {}) {
		this.callbacks = callbacks;
		this.startupTimeoutMs = options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS;
		this.pcmWatchdogMs = options.pcmWatchdogMs ?? PCM_WATCHDOG_MS;
		this.powerGraceMs = options.powerGraceMs ?? 10000;
		this.editorOpenTimeoutMs = options.editorOpenTimeoutMs ?? EDITOR_OPEN_TIMEOUT_MS;
	}

	/** Activity, an open editor, or a queued editor all demand the engine. */
	private wantsEngine(): boolean {
		return (
			!this.teardownRequested &&
			(this.desiredRunning ||
				this.openEditorSlotIds.size > 0 ||
				this.pendingEditorSlotIds.size > 0 ||
				this.timedOutEditorSlotIds.size > 0)
		);
	}

	private audioDestinationLive(): boolean {
		return (
			this.activity.inCall ||
			this.activity.liveSharing ||
			this.activity.discordSending ||
			this.activity.micTestMonitor === true
		);
	}

	public getStatus(): StudioEngineStatus {
		const binaryPath = this.child != null ? this.binaryPath : locateStudioEngineBinary();
		return {
			running: this.child != null,
			ready: this.ready,
			binaryPath,
			version: this.version,
			platform: this.platform,
			levels: this.levels,
			silenceWarning: this.silenceWarnings.values().next().value ?? null,
			silenceWarnings: [...this.silenceWarnings.values()],
			slotFaults: [
				...[...this.slotFaultReasons].map(([slotId, reason]) => ({slotId, reason})),
				...[...this.isolatedSlotIds]
					.filter((slotId) => !this.slotFaultReasons.has(slotId))
					.map((slotId) => ({slotId, reason: CRASH_ISOLATION_REASON})),
			],
			loadingSlotIds: [...this.loadingSlotIds],
			latency: this.latency,
			latencyDiagnostics: this.latencyDiagnostics,
			suppression: this.suppression,
			lastError: binaryPath == null ? (this.lastError ?? ENGINE_NOT_FOUND_ERROR) : this.lastError,
			fixedInputError: this.fixedInputError,
			restartCount: this.restartCount,
			droppedPcmFrames: this.droppedPcmFrames,
			activity: this.activity,
			monitorMode: this.activity.studioUiVisible && !this.activity.inCall && !this.activity.liveSharing && !this.activity.discordSending,
			desiredRunning: this.desiredRunning,
			isolatedSlotIds: [...this.isolatedSlotIds],
			gateAck: {
				failed: this.gateAckFailed,
				lastEngineAckAtMs: this.lastEngineGateAck?.atMs ?? null,
				lastEngineAck:
					this.lastEngineGateAck == null
						? null
						: {
								voiceSendMuted: this.lastEngineGateAck.voiceSendMuted,
								pushToTalkGated: this.lastEngineGateAck.pushToTalkGated,
								masterSendBlocked: this.lastEngineGateAck.masterSendBlocked,
							},
			},
			stopReason:
				this.child != null
					? null
					: binaryPath == null
						? (this.lastError ?? ENGINE_NOT_FOUND_ERROR)
						: this.wantsEngine()
							? (this.lastError ?? '起動待ち（再起動バックオフ中、または起動失敗）')
							: isDiscordVoiceSendGateOpen() ? '通話・共有・Discord送信・スタジオUI表示のいずれも無いため停止中' : '通話・共有・スタジオUI表示のいずれも無いため停止中',
		};
	}

	/**
	 * Activity integration: activation spawns immediately; going idle
	 * sends the activity update (engine stops capture / unloads plugins)
	 * and shuts the process down after the profile grace period.
	 */
	public setActivity(activityInput: ActivityState, profile: StudioProfile): void {
		// Gate < 4: Discord voice send is not wired, so a stale
		// bot state / direct IPC report must
		// not start Discord sending or hold the engine for it.
		const activity: ActivityState = isDiscordVoiceSendGateOpen()
			? activityInput
			: {...activityInput, discordSending: false};
		const activityChanged = JSON.stringify(activity) !== JSON.stringify(this.activity);
		if (activityChanged) {
			logger.info('Studio engine activity', {activity});
		}
		// Duplicate report (same flags, same immutable profile) while
		// the engine is running: configure/activity would both dedupe
		// downstream, but only after stringifying the whole profile.
		// Surfaces re-report on visibility/poll echoes, so skip here.
		// A stopped/stopping engine never takes this path — spawn and
		// restart logic below must still run for it.
		if (
			!activityChanged &&
			profile === this.profile &&
			this.child != null &&
			this.stoppingChild !== this.child
		) {
			if (activity.metersVisible !== true) this.levels = null;
			return;
		}
		this.activity = activity;
		// No stale level snapshot may resurface on resume.
		if (activity.metersVisible !== true) this.levels = null;
		this.profile = profile;
		const active = activity.inCall || activity.liveSharing || activity.discordSending || activity.studioUiVisible || activity.micTestMonitor === true; // monitor mode
		if (active) {
			const wasDesired = this.desiredRunning;
			this.desiredRunning = true;
			this.teardownRequested = false;
			this.clearShutdownTimer();
			// PCM watchdog grace starts at activation, not at the
			// last frame of a previous call.
			if (!wasDesired) this.lastPcmAtMs = Date.now();
			if (this.child == null) {
				// Budget resets only on idle->active; repeated reports
				// during a crash loop must not defeat backoff/limit.
				if (!wasDesired) this.restartCount = 0;
				if (this.restartTimer == null && this.restartCount < MAX_RESTARTS) this.spawnEngine();
			} else if (this.stoppingChild === this.child) {
				// Re-activated while the old process is shutting
				// down: configure/activity sent to it would be lost
				// with the process. handleExit respawns immediately
				// (wantsEngine) and the new process gets the latest
				// profile/activity on spawn.
			} else {
				this.sendConfigure();
				this.sendActivity();
			}
			return;
		}
		this.desiredRunning = false;
		if (this.child != null && this.stoppingChild !== this.child) {
			this.sendActivity();
			// An open editor holds the engine indefinitely; the
			// editor-closed event schedules the idle shutdown.
			if (
				this.openEditorSlotIds.size === 0 &&
				this.pendingEditorSlotIds.size === 0 &&
				this.timedOutEditorSlotIds.size === 0
			) {
				const holdRemaining = Math.max(0, this.editorHoldUntilMs - Date.now());
				this.scheduleShutdown(Math.max(0, this.powerGraceMs, holdRemaining));
			}
		}
	}

	/**
	 * Adopt a profile as the restart configure source without
	 * sending configure (plug-in state capture: the running
	 * engine already holds the live state, and reconfiguring
	 * would only rebuild the graph plan; a restart must still
	 * restore the captured state).
	 */
	public adoptProfile(profile: StudioProfile): void {
		this.profile = profile;
	}

	/** Profile saved: reconfigure a running engine; never spawn just for a save. */
	public configure(profile: StudioProfile): void {
		const previousAlwaysOnTop = this.profile?.settings.pluginEditorAlwaysOnTop === true;
		this.profile = profile;
		if (this.child != null && this.stoppingChild !== this.child) {
			this.sendConfigure();
			// The always-on-top checkbox must reach already-open
			// editor popups, not only the next open (Windows
			// topmost / Linux EWMH _NET_WM_STATE_ABOVE alike).
			const alwaysOnTop = profile.settings.pluginEditorAlwaysOnTop === true;
			if (alwaysOnTop !== previousAlwaysOnTop) {
				this.setEditorAlwaysOnTop(alwaysOnTop);
			}
		} else if (this.child == null && this.wantsEngine() && this.restartTimer == null) {
			// A save is user intervention: an exhausted restart budget
			// must not lock the engine dead while activity stays on.
			if (this.restartCount >= MAX_RESTARTS) this.restartCount = 0;
			// During restart backoff a save must not respawn immediately
			// (crash-loop); the pending restart picks up this profile.
			// An exhausted restart budget is not reset by saving either.
			this.spawnEngine();
		}
	}

	/**
	 * Open a plugin editor. Spawns the engine if needed (holding it for at
	 * least EDITOR_HOLD_MIN_MS while otherwise idle) and queues commands
	 * on stdin in order: configure, activity, open-editor.
	 */
	public openEditor(slotId: string, profile?: StudioProfile): {ok: boolean; error: string | null} {
		if (!isPluginGateOpen()) {
			// Plugin invocation is Gate 3: hidden UI must not be
			// reachable through stale state or direct IPC, and
			// must not spawn/hold the engine before Gate 3.
			return {ok: false, error: 'プラグイン呼び出しは現在の門では表示されていません。'};
		}
		if (profile != null) this.profile = profile;
		// Built-in inserts are edited in the app UI; they have no editor window.
		// Only displayed chains (fixed/additional/Bus in the
		// runtime projection) are editor-reachable: preserved
		// Master inserts and hidden extra tracks stay saved but
		// cannot be invoked while they are not displayed.
		const visibleProfile =
			this.profile != null ? projectRuntimeProfile(this.profile) : null;
		const slot =
			visibleProfile != null
				? allInsertSlots(visibleProfile).find((candidate) => candidate.id === slotId)
				: undefined;
		if (slot == null) {
			const known =
				visibleProfile != null
					? allInsertSlots(visibleProfile).map((candidate) => candidate.id)
					: [];
			logger.warn('Studio plugin editor requested for unknown slot', {slotId, knownSlotIds: known});
			return {ok: false, error: `スロット ${slotId} が現在のプロファイルにありません（既知スロット: ${known.length > 0 ? known.join(', ') : 'なし'}）。ミキサーを開き直して再保存してから開いてください。`};
		}
		logger.info('Studio plugin editor requested', {slotId, name: slot.name, path: slot.path, classId: slot.classId, enabled: slot.enabled, bypassed: slot.bypassed});
		if (isBuiltinSlot(slot)) {
			return {ok: false, error: '内蔵プラグインには外部エディタがありません。アプリ内で編集してください。'};
		}
		if (slot != null && !slot.enabled) {
			return {
				ok: false,
				error: 'このスロットは無効化（アンロード）されています。再有効化してからエディタを開いてください。',
			};
		}
		// Explicit editor open is a user retry: a blacklist entry must
		// never block it (StudioIpc clears the entry + reconfigures
		// before this call; a stale entry here is ignored for the
		// editor path and the engine loads the slot on demand).
		this.teardownRequested = false;
		if (this.isolatedSlotIds.delete(slotId)) this.isolationVersion += 1;
		this.editorHoldUntilMs = Date.now() + EDITOR_HOLD_MIN_MS;
		// Pending until editor-opened/editor-failed: if this process
		// dies (or is already stopping) the request is replayed on
		// the next one instead of being silently lost.
		this.pendingEditorSlotIds.add(slotId);
		this.clearShutdownTimer();
		if (this.child != null && this.stoppingChild === this.child) {
			// Stopping race: the shutdown command is already sent and
			// cannot be unsent. Queue the open; handleExit respawns
			// immediately because an editor is pending.
			return {ok: true, error: null};
		}
		if (this.child == null) {
			if (this.restartTimer != null) {
				// Restart backoff: queue, the restart replays it.
				return {ok: true, error: null};
			}
			this.restartCount = 0;
			if (!this.spawnEngine()) {
				this.pendingEditorSlotIds.delete(slotId);
				return {ok: false, error: this.lastError ?? ENGINE_NOT_FOUND_ERROR};
			}
			// spawnEngine replayed the pending open-editor.
			return {ok: true, error: null};
		}
		// A running engine may hold stale config (just-inserted slot,
		// coalesced save): configure/activity first, dedupe makes it
		// cheap when nothing changed.
		this.sendConfigure();
		this.sendActivity();
		this.sendOpenEditor(slotId);
		return {ok: true, error: null};
	}
	/** Close one editor popup; other popups stay open. */
	public closeEditor(slotId: string): {ok: boolean; error: string | null} {
		this.pendingEditorSlotIds.delete(slotId);
		this.clearEditorOpenTimer(slotId);
		this.timedOutEditorSlotIds.delete(slotId);
		if (this.child == null) {
			this.openEditorSlotIds.delete(slotId);
			return {ok: true, error: null};
		}
		// The open set is cleared by the editor-closed event, so a
		// plugin that ignores the close keeps holding the engine
		// exactly as long as its window is actually open.
		this.send({type: 'close-editor', slotId});
		return {ok: true, error: null};
	}

	private sendOpenEditor(slotId: string, restartDeadline = false): void {
		const position = this.profile?.settings.pluginEditorPositions?.[slotId];
		this.send({
			type: 'open-editor',
			slotId,
			alwaysOnTop: this.profile?.settings.pluginEditorAlwaysOnTop === true,
			...(position != null ? {x: position.x, y: position.y} : {}),
		});
		// Arm from the request as a backstop (a wedged engine
		// that never starts creation still faults by deadline),
		// unless the slot is already known to be loading: the
		// load phase owns its own deadline and the creation
		// deadline re-arms at plugin-loaded / editor-opening.
		if (!this.loadingSlotIds.has(slotId)) {
			this.armEditorOpenDeadline(slotId, restartDeadline);
		}
	}

	/**
	 * Arm the editor-creation deadline. The request send arms
	 * it as a backstop; editor-opening (creation actually
	 * starting, after any plug-in load) re-arms it so the
	 * 30 s measures creation, not load. A repeat click while
	 * creation is in flight does not extend it (native
	 * coalesces the retry); a replay on a fresh engine
	 * process restarts it. Queued requests
	 * (stopping/restart backoff) arm only when actually sent.
	 */
	private armEditorOpenDeadline(slotId: string, restart: boolean): void {
		if (this.editorOpenTimers.has(slotId) && !restart) return;
		this.clearEditorOpenTimer(slotId);
		const timer = setTimeout(() => {
			this.editorOpenTimers.delete(slotId);
			if (!this.pendingEditorSlotIds.has(slotId)) return;
			// Named failure through the same event path as a
			// native editor-failed: status, mixer ! badge and
			// pending/opening state all update, and the user
			// can retry. Creation may still complete late
			// (authorization popup); editor-opened recovers.
			this.applyEngineEvent({
				type: 'editor-failed',
				slotId,
				stage: 'editor-open-timeout',
				message:
					`editor failed (stage=editor-open-timeout): エディタ作成が` +
					`${Math.round(this.editorOpenTimeoutMs / 1000)}秒以内に完了しませんでした。` +
					'認証ポップアップ待ちの場合は完了後に開きます。' +
					'音声・通話は継続しています。作成が終わればもう一度開けます。',
			});
		}, this.editorOpenTimeoutMs);
		timer.unref?.();
		this.editorOpenTimers.set(slotId, timer);
	}

	private clearEditorOpenTimer(slotId: string): void {
		const timer = this.editorOpenTimers.get(slotId);
		if (timer != null) clearTimeout(timer);
		this.editorOpenTimers.delete(slotId);
	}

	private clearAllEditorOpenDeadlines(): void {
		for (const timer of this.editorOpenTimers.values()) clearTimeout(timer);
		this.editorOpenTimers.clear();
		this.timedOutEditorSlotIds.clear();
	}
	/** Apply always-on-top to all open popups immediately. */
	public setEditorAlwaysOnTop(alwaysOnTop: boolean): void {
		this.send({type: 'editor-always-on-top', alwaysOnTop});
	}
	public ping(): void {
		this.send({type: 'ping'});
	}

	/** Immediate stop (app quit / explicit teardown). No restart, no blacklist. */
	public shutdownNow(): void {
		this.desiredRunning = false;
		this.teardownRequested = true;
		this.openEditorSlotIds.clear();
		this.pendingEditorSlotIds.clear();
		this.clearAllEditorOpenDeadlines();
		this.clearShutdownTimer();
		this.clearRestartTimer();
		this.stopChild();
	}

	private scheduleShutdown(delayMs: number): void {
		this.clearShutdownTimer();
		this.shutdownTimer = setTimeout(() => {
			this.shutdownTimer = null;
			// Re-check at fire time: an editor opened (or queued)
			// after this timer was armed holds the engine, however
			// long it stays open. editor-closed reschedules.
			if (!this.wantsEngine()) this.stopChild();
		}, delayMs);
		this.shutdownTimer.unref?.();
	}

	private clearShutdownTimer(): void {
		if (this.shutdownTimer != null) clearTimeout(this.shutdownTimer);
		this.shutdownTimer = null;
	}

	private clearRestartTimer(): void {
		if (this.restartTimer != null) clearTimeout(this.restartTimer);
		this.restartTimer = null;
	}

	private send(command: Record<string, unknown>): boolean {
		return this.sendRaw(JSON.stringify(command));
	}

	/** Write an already-serialized command line (configure/activity
	 * dedupe on the JSON, so serializing twice was pure waste). */
	private sendRaw(json: string): boolean {
		const child = this.child;
		if (child == null || child.stdin.destroyed || !child.stdin.writable) return false;
		try {
			child.stdin.write(`${json}\n`);
			return true;
		} catch (error) {
			logger.warn('Failed to write studio engine command', {
				message: error instanceof Error ? error.message : String(error),
			});
			return false;
		}
	}

	private sendConfigure(): void {
		if (this.profile == null) return;
		if (
			this.child != null &&
			this.profile === this.lastConfigureProfile &&
			this.tierOverride === this.lastConfigureTier &&
			this.isolationVersion === this.lastConfigureIsolationVersion
		) {
			return;
		}
		// ownProcessId: engine excludes Fluxer's own process tree
		// from process-loopback capture (echo prevention).
		// Low-spec real application: the engine receives the
		// tier-capped meter fps and the resolved effective tier
		// (auto-degradation included), never the raw user value
		// alone. The stored profile is not mutated. Runtime
		// isolation (repeated unknown crashes) faults suspect
		// slots via runtime-only blacklist keys in this copy:
		// their track is silent, never dry-passed, and the
		// saved profile/blacklist stay untouched.
		const hooks = lowSpecHooks(this.profile.settings, this.tierOverride ?? undefined, this.machineSpec);
		// Only the current gate's wired surface reaches the
		// engine; saved later-gate assignments stay in the
		// profile but cannot sound while hidden (Gate 3:
		// minimal fixed/additional/Bus chains -> Master OUT +
		// direct audio share; Master inserts never routed).
		const runtimeProfile = projectRuntimeProfile(this.profile);
		const profileForEngine = {
			...runtimeProfile,
			ownProcessId: process.pid,
			vst3Blacklist: runtimeIsolationBlacklist(runtimeProfile, this.isolatedSlotIds),
			settings: {
				...runtimeProfile.settings,
				meterFps: hooks.meterFps,
				effectiveQualityTier: hooks.effectiveTier,
			},
		};
		// Fingerprint = the configure content without the
		// sequence. A changed fingerprint (drag tick, flush,
		// isolation change) bumps the monotonic sequence, so the
		// engine graph plan rebuilds even while the persisted
		// revision is unchanged during deferPersist.
		const fingerprint = JSON.stringify(profileForEngine);
		if (fingerprint === this.lastConfigureFingerprint && this.lastConfigureJson != null) {
			this.lastConfigureProfile = this.profile;
			this.lastConfigureTier = this.tierOverride;
			this.lastConfigureIsolationVersion = this.isolationVersion;
			return;
		}
		this.configureSequence += 1;
		const json = JSON.stringify({
			type: 'configure',
			configureSequence: this.configureSequence,
			profile: profileForEngine,
		});
		// Only remember it once actually written: a failed write
		// (engine dying) must not dedupe the retry on the next
		// process/report.
		if (this.sendRaw(json)) {
			this.lastConfigureJson = json;
			this.lastConfigureFingerprint = fingerprint;
			this.lastConfigureProfile = this.profile;
			this.lastConfigureTier = this.tierOverride;
			this.lastConfigureIsolationVersion = this.isolationVersion;
		}
	}

	private sendActivity(): void {
		// Fixed-input capture failure is a Master no-send
		// condition owned here in main: OR it into the
		// renderer-reported block so a live Discord send
		// (mode screen open or closed) stops its Master OUT
		// portion instead of continuing from the other
		// strips, and resumes on capture recovery. The
		// designated-output direct share is added after the
		// Master gate in the engine and is not gated. The
		// gate-ack failure latch ORs in the same way: an
		// unacknowledged mute/PTT/block change fails closed.
		const effective: ActivityState = {
			...this.activity,
			masterSendBlocked:
				this.activity.masterSendBlocked === true ||
				this.fixedInputError != null ||
				this.gateAckFailed,
		};
		const baseJson = JSON.stringify({type: 'activity', ...effective});
		if (baseJson === this.lastActivityJson) return;
		this.gateSeqCounter += 1;
		const gateSeq = this.gateSeqCounter;
		const json = JSON.stringify({type: 'activity', gateSeq, ...effective});
		if (this.sendRaw(json)) {
			this.lastActivityJson = baseJson;
			this.lastSentGateSeq = gateSeq;
		}
	}

	/** Engine ack matches desired gate when mute/PTT echo
	 * exactly and the engine block is at least the desired
	 * block (main ORs fixed-input failure / ack latch in). */
	private engineGateAckMatches(desired: StudioGateValues): boolean {
		const ack = this.lastEngineGateAck;
		if (ack == null || ack.gateSeq < this.lastSentGateSeq) return false;
		return (
			ack.voiceSendMuted === desired.voiceSendMuted &&
			ack.pushToTalkGated === desired.pushToTalkGated &&
			(!desired.masterSendBlocked || ack.masterSendBlocked)
		);
	}

	/**
	 * Wait until the native engine acks applying the desired
	 * gate (deadline-bounded). Engine stopped: ok without an
	 * engine ack — no Master audio exists and the stored gate
	 * is sent on spawn before PCM. Timeout/mismatch sets the
	 * fail-closed latch (Master portion blocked in-engine)
	 * and returns ok:false; the caller must not claim the
	 * gate applied. A later acked report clears the latch.
	 */
	public async waitForGateAck(
		desired: StudioGateValues,
		timeoutMs = 2_000,
		isLatest: () => boolean = () => true,
	): Promise<StudioGateAckResult> {
		if (this.child == null || this.stoppingChild === this.child) {
			return {ok: true, engineAcked: false, error: null};
		}
		// Make sure the latest activity (with this gate) is on
		// the wire before waiting; dedupe makes this free when
		// setActivity already sent it.
		this.sendActivity();
		const deadlineMs = Date.now() + timeoutMs;
		for (;;) {
			if (!isLatest()) {
				// A newer gate report superseded this one: its
				// outcome owns the latch, never this stale wait.
				return {ok: false, engineAcked: false, error: 'superseded by a newer gate report'};
			}
			if (this.engineGateAckMatches(desired)) {
				if (this.gateAckFailed) {
					this.gateAckFailed = false;
					this.sendActivity();
				}
				return {ok: true, engineAcked: true, error: null};
			}
			if (this.child == null) return {ok: true, engineAcked: false, error: null};
			const remainingMs = deadlineMs - Date.now();
			if (remainingMs <= 0) break;
			await new Promise<void>((resolve) => {
				const timer = setTimeout(() => {
					this.gateAckWaiters.delete(onAck);
					resolve();
				}, remainingMs);
				const onAck = (): void => {
					clearTimeout(timer);
					this.gateAckWaiters.delete(onAck);
					resolve();
				};
				this.gateAckWaiters.add(onAck);
			});
		}
		if (!isLatest()) {
			return {ok: false, engineAcked: false, error: 'superseded by a newer gate report'};
		}
		this.gateAckFailed = true;
		this.sendActivity();
		logger.warn('Studio engine gate ack timed out; Master portion fail-closed', {desired});
		return {
			ok: false,
			engineAcked: false,
			error: `音声エンジンがミュート／PTTゲート適用を確認しませんでした（${timeoutMs}ms）。無送信にしています。`,
		};
	}

	private spawnEngine(): boolean {
		if (this.child != null) return true;
		const binaryPath = locateStudioEngineBinary();
		this.binaryPath = binaryPath;
		if (binaryPath == null) {
			this.lastError = ENGINE_NOT_FOUND_ERROR;
			logger.warn('Studio engine binary not found; studio audio unavailable');
			this.scheduleSpawnRetry();
			return false;
		}
		let child: ChildProcessWithoutNullStreams;
		try {
			// windowsHide MUST stay false: it maps to CREATE_NO_WINDOW +
			// STARTF_USESHOWWINDOW/SW_HIDE, and Windows applies that
			// SW_HIDE to the child's first ShowWindow. The engine owns
			// VST3 editor windows and vendor popups, so hiding the
			// spawn hid every editor (created but never visible). The
			// engine is a GUI-subsystem binary, so no console appears.
			child = spawn(binaryPath, [], {stdio: ['pipe', 'pipe', 'pipe'], windowsHide: false});
		} catch (error) {
			this.lastError = `studio-engine の起動に失敗しました: ${error instanceof Error ? error.message : String(error)}`;
			logger.warn('Failed to spawn studio engine', {binaryPath, message: this.lastError});
			this.scheduleSpawnRetry();
			return false;
		}
		this.child = child;
		this.intentionalStop = false;
		this.stoppingChild = null;
		this.killReason = null;
		this.ready = false;
		this.fixedInputError = null;
		this.lastPcmAtMs = Date.now();
		this.latencyDiagnostics = null;
		this.suppression = null;
		this.lastPcmAtByBus.clear();
		this.pcmGapMaxMsByBus.clear();
		this.stderrBuffer = '';
		this.pcmBuffer = Buffer.alloc(0);
		this.lastSeqByBus.clear();
		this.lastConfigureJson = null;
		this.lastConfigureProfile = null;
		this.lastConfigureFingerprint = null;
		this.lastActivityJson = null;
		this.lastEngineGateAck = null;
		this.lastSentGateSeq = 0;
		this.spawnFailed = false;
		this.loadedSlotIds.clear();
		this.loadingSlotIds.clear();
		this.editorOpeningSlotIds.clear();
		this.failedSlotIds.clear();
		this.slotFaultReasons.clear();
		this.diagBySlotId.clear();
		child.stdout.on('data', (chunk: Buffer) => this.handlePcmChunk(chunk));
		child.stderr.on('data', (chunk: Buffer) => this.handleStderrChunk(chunk));
		child.stdin.on('error', () => undefined); // EPIPE on engine death is expected
		child.on('error', (error) => {
			// Spawn failure (ENOENT/EACCES/wrong arch) before
			// ready: no plug-in ran, so no crash strike may be
			// recorded for an innocent slot.
			if (this.child === child && !this.ready) this.spawnFailed = true;
			this.lastError = `studio-engine エラー: ${error.message}`;
			logger.warn('Studio engine process error', {message: error.message});
		});
		child.on('exit', (code, signal) => this.handleExit(child, code, signal));
		// Spawn failure (ENOENT/EACCES/wrong arch) emits 'error'+'close'
		// but no 'exit'; without this the dead child blocks respawn.
		child.on('close', (code, signal) => this.handleExit(child, code, signal));
		logger.info('Studio engine spawned', {binaryPath, pid: child.pid});
		// stdin is an ordered pipe: configure/activity land before any
		// later command even if the engine is still starting up.
		this.sendConfigure();
		this.sendActivity();
		// Replay editor opens that were queued while the previous
		// process was stopping/restarting, and reopen editors that
		// were open when it died: their windows died with it.
		for (const slotId of new Set([...this.openEditorSlotIds, ...this.pendingEditorSlotIds])) {
			this.pendingEditorSlotIds.add(slotId);
			this.sendOpenEditor(slotId, true);
		}
		this.armStartupTimer(child);
		this.armPcmWatchdog(child);
		return true;
	}

	/** Hung startup (no ready event) must not wedge the engine forever. */
	private armStartupTimer(child: ChildProcessWithoutNullStreams): void {
		if (this.startupTimer != null) clearTimeout(this.startupTimer);
		this.startupTimer = setTimeout(() => {
			this.startupTimer = null;
			if (this.child !== child || this.ready || this.stoppingChild === child) return;
			this.killReason =
				`studio-engine が起動しませんでした（${Math.round(this.startupTimeoutMs / 1000)}秒以内に ready がありません）。再起動します。`;
			this.lastError = this.killReason;
			logger.warn('Studio engine startup timeout', {timeoutMs: this.startupTimeoutMs});
			try {
				child.kill();
			} catch {
				// Already gone; handleExit still runs.
			}
		}, this.startupTimeoutMs);
		this.startupTimer.unref?.();
	}

	/**
	 * PCM watchdog: while a destination is live the engine emits a
	 * frame every 5 ms, so a multi-second gap means a wedged audio
	 * loop (deadlocked plugin, hung capture) that would otherwise
	 * present as silent dead air with a green "running" status.
	 * Kill it; handleExit restarts with backoff. Monitor-only
	 * (studio UI visible, no destination) emits no PCM and is exempt.
	 */
	private armPcmWatchdog(child: ChildProcessWithoutNullStreams): void {
		if (this.pcmWatchdogTimer != null) clearInterval(this.pcmWatchdogTimer);
		const intervalMs = Math.max(50, Math.min(1000, Math.floor(this.pcmWatchdogMs / 2)));
		this.pcmWatchdogTimer = setInterval(() => {
			if (this.child !== child || !this.ready || this.stoppingChild === child) return;
			if (!this.audioDestinationLive()) return;
			if (Date.now() - this.lastPcmAtMs <= this.pcmWatchdogMs) return;
			this.killReason =
				'studio-engine から音声フレームが途絶えました（PCM watchdog）。再起動します。';
			this.lastError = this.killReason;
			logger.warn('Studio engine PCM watchdog fired', {
				silentMs: Date.now() - this.lastPcmAtMs,
				watchdogMs: this.pcmWatchdogMs,
			});
			if (this.pcmWatchdogTimer != null) clearInterval(this.pcmWatchdogTimer);
			this.pcmWatchdogTimer = null;
			try {
				child.kill();
			} catch {
				// Already gone; handleExit still runs.
			}
		}, intervalMs);
		this.pcmWatchdogTimer.unref?.();
	}

	private stopChild(): void {
		const child = this.child;
		if (child == null || this.stoppingChild === child) return;
		this.intentionalStop = true;
		this.stoppingChild = child;
		this.send({type: 'shutdown'});
		if (this.killTimer != null) clearTimeout(this.killTimer);
		this.killTimer = setTimeout(() => {
			this.killTimer = null;
			if (this.child === child) {
				try {
					child.kill();
				} catch {
					// Already gone.
				}
			}
		}, SHUTDOWN_KILL_AFTER_MS);
		this.killTimer.unref?.();
	}

	private crashSuspects(): {culprit: string | null; suspects: Array<string>} {
		return identifyCrashCulprit(this.profile, {
			loadedSlotIds: this.loadedSlotIds,
			loadingSlotIds: this.loadingSlotIds,
			editorOpeningSlotIds: this.editorOpeningSlotIds,
			openEditorSlotIds: this.openEditorSlotIds,
			failedSlotIds: this.failedSlotIds,
			diagBySlotId: this.diagBySlotId,
		});
	}

	/** Restart with exponential backoff, bounded by the budget. */
	private scheduleRestart(reason: string): void {
		if (this.restartCount >= MAX_RESTARTS) {
			this.lastError = `${reason} 再起動上限（${MAX_RESTARTS}回）に達したため停止しました。通話・共有を再開すると再試行します。`;
			logger.warn('Studio engine restart budget exhausted');
			this.openEditorSlotIds.clear();
			this.pendingEditorSlotIds.clear();
			this.clearAllEditorOpenDeadlines();
			return;
		}
		this.restartCount += 1;
		const delay = Math.min(RESTART_BASE_DELAY_MS * 2 ** (this.restartCount - 1), RESTART_MAX_DELAY_MS);
		this.clearRestartTimer();
		this.restartTimer = setTimeout(() => {
			this.restartTimer = null;
			if (this.wantsEngine() && this.child == null) this.spawnEngine();
		}, delay);
		this.restartTimer.unref?.();
	}

	/** Spawn failure retry: same backoff/budget, no strike. */
	private scheduleSpawnRetry(): void {
		if (!this.wantsEngine() || this.child != null || this.restartTimer != null) return;
		this.scheduleRestart(this.lastError ?? 'studio-engine の起動に失敗しました。');
	}

	private handleExit(child: ChildProcessWithoutNullStreams, code: number | null, signal: string | null): void {
		if (this.child !== child) return;
		this.child = null;
		this.ready = false;
		this.levels = null;
		this.latency = null;
		this.latencyDiagnostics = null;
		this.suppression = null;
		this.silenceWarnings.clear();
		this.lastConfigureJson = null;
		this.lastConfigureProfile = null;
		this.lastConfigureFingerprint = null;
		this.lastActivityJson = null;
		if (this.stableTimer != null) clearTimeout(this.stableTimer);
		this.stableTimer = null;
		if (this.killTimer != null) clearTimeout(this.killTimer);
		this.killTimer = null;
		if (this.startupTimer != null) clearTimeout(this.startupTimer);
		this.startupTimer = null;
		if (this.pcmWatchdogTimer != null) clearInterval(this.pcmWatchdogTimer);
		this.pcmWatchdogTimer = null;
		this.clearAllEditorOpenDeadlines();
		if (this.stoppingChild === child) this.stoppingChild = null;
		const killReason = this.killReason;
		this.killReason = null;
		if (this.intentionalStop || !this.wantsEngine()) {
			logger.info('Studio engine stopped', {code, signal});
			if (this.wantsEngine()) {
				// Re-activated (or an editor opened) while the old
				// process was shutting down: respawn immediately and
				// replay the latest profile/activity/editor opens,
				// or the engine would stay stopped in-call and the
				// editor request would be lost with the old process.
				this.intentionalStop = false;
				this.spawnEngine();
			} else {
				this.openEditorSlotIds.clear();
				this.pendingEditorSlotIds.clear();
			}
			return;
		}
		// Unexpected exit while wanted. Identification is by
		// elimination + breadcrumbs only (identifyCrashCulprit):
		// loaded/non-bypassed/non-blacklisted/active suspects, a
		// single editor-opening/loading breadcrumb, or a sole
		// suspect. Watchdog/startup kills, clean exit 0 and spawn
		// failures never strike. Repeated UNKNOWN crashes isolate
		// the suspects at runtime (fault via runtime-only
		// blacklist keys in configure, never in the profile):
		// their track is silent with a ! badge, the call survives;
		// explicit editor open or 30 s stable clears isolation.
		const spawnFailed = this.spawnFailed;
		this.spawnFailed = false;
		const cleanExit = code === 0 && signal == null;
		const reason =
			killReason ??
			(spawnFailed
				? (this.lastError ?? 'studio-engine の起動に失敗しました。')
				: `studio-engine が予期せず終了しました (code=${code ?? 'null'}, signal=${signal ?? 'null'})`);
		if (killReason == null && !spawnFailed && !cleanExit) {
			const {culprit, suspects} = this.crashSuspects();
			if (culprit != null) {
				this.unknownCrashCount = 0;
				const strikeReason = `プラグインのクラッシュと特定しました（スロット ${culprit}）: ${reason}`;
				logger.warn('Studio engine crash culprit identified', {slotId: culprit, code, signal});
				const updated = this.callbacks.onBlacklistSlots?.([culprit], strikeReason);
				if (updated != null) this.profile = updated;
			} else if (suspects.length > 1) {
				this.unknownCrashCount += 1;
				logger.warn('Studio engine crash culprit unknown', {
					suspects,
					unknownCrashCount: this.unknownCrashCount,
				});
				if (this.unknownCrashCount >= 2) {
					for (const slotId of suspects) this.isolatedSlotIds.add(slotId);
					this.isolationVersion += 1;
					logger.warn('Isolating crash suspects at runtime (not blacklisted)', {
						isolatedSlotIds: [...this.isolatedSlotIds],
					});
				}
			}
		}
		this.lastError = reason;
		logger.warn('Studio engine exited unexpectedly', {code, signal, restartCount: this.restartCount});
		this.scheduleRestart(reason);
	}

	private handleStderrChunk(chunk: Buffer): void {
		this.stderrBuffer += chunk.toString('utf8');
		let newline = this.stderrBuffer.indexOf('\n');
		while (newline >= 0) {
			const line = this.stderrBuffer.slice(0, newline).trim();
			this.stderrBuffer = this.stderrBuffer.slice(newline + 1);
			if (line.length > 0) this.handleEventLine(line);
			newline = this.stderrBuffer.indexOf('\n');
		}
		// Guard against an engine spewing newline-free garbage.
		if (this.stderrBuffer.length > 1024 * 1024) this.stderrBuffer = '';
	}

	private handleEventLine(line: string): void {
		const event = parseEngineEvent(line);
		if (event == null) {
			logger.debug('Studio engine log', {line});
			return;
		}
		this.applyEngineEvent(event);
	}

	private applyEngineEvent(event: StudioEngineEvent): void {
		switch (event.type) {
			case 'ready': {
				this.ready = true;
				this.version = event.version;
				this.platform = event.platform;
				this.lastError = null;
				this.lastErrorSource = null;
				this.lastPcmAtMs = Date.now();
				if (this.startupTimer != null) clearTimeout(this.startupTimer);
				this.startupTimer = null;
				if (this.stableTimer != null) clearTimeout(this.stableTimer);
				this.stableTimer = setTimeout(() => {
					this.stableTimer = null;
					this.restartCount = 0;
					this.unknownCrashCount = 0;
					if (this.isolatedSlotIds.size > 0) {
						this.isolatedSlotIds.clear();
						this.isolationVersion += 1;
						this.sendConfigure();
					}
				}, STABLE_AFTER_MS);
				this.stableTimer.unref?.();
				logger.info('Studio engine ready', {version: event.version, platform: event.platform});
				break;
			}
			case 'levels':
				this.levels = mergeLevelsDiagnostics(this.levels, event);
				if (event.chainSlots != null) {
					for (const diag of event.chainSlots) {
						this.diagBySlotId.set(diag.slotId, {
							loaded: diag.loaded,
							bypassed: diag.bypassed,
							failed: diag.failed,
						});
						if (diag.loaded) this.loadedSlotIds.add(diag.slotId);
						if (diag.failed) {
							this.failedSlotIds.add(diag.slotId);
							if (!this.slotFaultReasons.has(diag.slotId) && !this.isolatedSlotIds.has(diag.slotId)) {
								this.slotFaultReasons.set(
									diag.slotId,
									'プラグインが故障状態です（このトラックは無音。再試行できます）',
								);
							}
						}
					}
				}
				break;
			case 'silence-warning':
				if (event.silent) {
					this.silenceWarnings.set(event.source, {
						source: event.source,
						silent: true,
						message: event.message,
						...(event.kind != null ? {kind: event.kind} : {}),
						...(event.framesCaptured != null
							? {framesCaptured: event.framesCaptured}
							: {}),
						...(event.lastFrameAgeMs !== undefined
							? {lastFrameAgeMs: event.lastFrameAgeMs}
							: {}),
					});
				} else {
					this.silenceWarnings.delete(event.source);
				}
				// Fixed-track capture fault (missing or frame-
				// stalled) is Master explicit no-send, not a mere
				// silence badge: latch fixedInputError so the
				// activity block ORs masterSendBlocked and the
				// bridge state deactivates Master. The engine
				// also emits error/capture-recovered for the
				// same transition; this keeps the latch correct
				// even if only the warning arrives. Recovery
				// (frames advancing again) clears it.
				if (
					event.source === 'voice-mic' &&
					(event.kind === 'capture-stalled' ||
						event.kind === 'capture-missing' ||
						event.kind === 'recovered')
				) {
					const nextError = event.silent ? event.message : null;
					if (this.fixedInputError !== nextError) {
						this.fixedInputError = nextError;
						this.sendActivity();
					}
				}
				break;
			case 'suppression-state':
				this.suppression = {
					screenShareDirect: event.screenShareDirect,
					audioShareWanted: event.audioShareWanted,
					audioShareDirectLive: event.audioShareDirectLive,
					audioShareSuppressed: event.audioShareSuppressed,
					suppressedSourceIds: event.suppressedSourceIds,
					suppressedPeakDb: event.suppressedPeakDb,
					suppressedRoutes: event.suppressedRoutes,
					atMs: Date.now(),
				};
				break;
			case 'latency':
				// Engine chain state is authoritative for loading
				// placeholders (plugin-loading events only cover
				// preload requests): sync so the 読込中 badge
				// cannot stick or miss a reload.
				this.loadingSlotIds = new Set(
					event.slots.filter((slot) => slot.loading === true).map((slot) => slot.slotId),
				);
				this.latency = {
					totalSamples: event.totalSamples,
					totalMs: event.totalMs,
					path: event.path,
					slots: event.slots,
				};
				// Log the declared/estimated breakdown whenever it
				// changes (chain rebuild, plug-in latency change,
				// compensation setting). Compensation method itself
				// is unchanged; this is diagnostics only.
				logger.info('Studio latency path (plug-in-declared + design estimate, not measured total)', {
					pluginTotalMs: event.totalMs,
					voicePluginMs: event.path?.voicePluginMs ?? null,
					masterPluginMs: event.path?.masterPluginMs ?? null,
					compensationMs: event.path?.compensationMs ?? null,
					estimatedVoiceMs: event.path?.estimatedVoiceMs ?? null,
					estimatedLiveMs: event.path?.estimatedLiveMs ?? null,
					slots: event.slots.map((slot) => ({
						slotId: slot.slotId,
						chain: slot.chain ?? null,
						latencyMs: slot.latencySamples / 48,
						latencySamples: slot.latencySamples,
						failed: slot.failed,
						bypassed: slot.bypassed ?? false,
					})),
				});
				break;
			case 'latency-diagnostics': {
				this.latencyDiagnostics = {
					tickLateMs: event.tickLateMs,
					captureRingMs: event.captureRingMs,
					captureRingMicMs: event.captureRingMicMs,
					captureRingInputMs: event.captureRingInputMs,
					engineProcessMsMax: event.engineProcessMsMax,
					...(event.fixedCaptureFrames != null
						? {fixedCaptureFrames: event.fixedCaptureFrames}
						: {}),
					...(event.fixedCaptureAgeMs !== undefined
						? {fixedCaptureAgeMs: event.fixedCaptureAgeMs}
						: {}),
					...(event.fixedCaptureStalled != null
						? {fixedCaptureStalled: event.fixedCaptureStalled}
						: {}),
					...(event.additionalCaptureFrames != null
						? {additionalCaptureFrames: event.additionalCaptureFrames}
						: {}),
					...(event.additionalCaptureAgeMs !== undefined
						? {additionalCaptureAgeMs: event.additionalCaptureAgeMs}
						: {}),
					...(event.additionalCaptureStalled != null
						? {additionalCaptureStalled: event.additionalCaptureStalled}
						: {}),
					...(event.shareCaptureFrames != null
						? {shareCaptureFrames: event.shareCaptureFrames}
						: {}),
					...(event.shareCaptureAgeMs !== undefined
						? {shareCaptureAgeMs: event.shareCaptureAgeMs}
						: {}),
					...(event.suppressedPeakDb != null
						? {suppressedPeakDb: event.suppressedPeakDb}
						: {}),
					...(event.suppressedRoutes != null
						? {suppressedRoutes: event.suppressedRoutes}
						: {}),
					...(event.screenShareDirect != null
						? {screenShareDirect: event.screenShareDirect}
						: {}),
					...(event.audioShareDirectLive != null
						? {audioShareDirectLive: event.audioShareDirectLive}
						: {}),
					...(event.audioShareSuppressed != null
						? {audioShareSuppressed: event.audioShareSuppressed}
						: {}),
				};
				const nowMs = Date.now();
				if (nowMs - this.lastLatencyLogAtMs >= 10000) {
					this.lastLatencyLogAtMs = nowMs;
					logger.info('Studio latency measured (capture/engine/PCM)', {
						tickLateMsMax: event.tickLateMs,
						captureRingMs: event.captureRingMs,
						captureRingMicMs: event.captureRingMicMs,
						captureRingInputMs: event.captureRingInputMs,
						engineProcessMsMax: event.engineProcessMsMax,
						fixedCaptureFrames: event.fixedCaptureFrames ?? null,
						fixedCaptureAgeMs: event.fixedCaptureAgeMs ?? null,
						fixedCaptureStalled: event.fixedCaptureStalled ?? null,
						additionalCaptureFrames: event.additionalCaptureFrames ?? null,
						additionalCaptureAgeMs: event.additionalCaptureAgeMs ?? null,
						additionalCaptureStalled: event.additionalCaptureStalled ?? null,
						shareCaptureFrames: event.shareCaptureFrames ?? null,
						shareCaptureAgeMs: event.shareCaptureAgeMs ?? null,
						suppressedPeakDb: event.suppressedPeakDb ?? null,
						pcmGapMaxMsByBus: Object.fromEntries(this.pcmGapMaxMsByBus),
						droppedPcmFrames: this.droppedPcmFrames,
					});
					this.pcmGapMaxMsByBus.clear();
				}
				break;
			}
			case 'plugin-loading':
				this.loadingSlotIds.add(event.slotId);
				// Load phase owns its own deadline (60 s native
				// preload): disarm the editor-creation deadline
				// so a slow load cannot fault the editor before
				// creation starts. plugin-loaded / editor-opening
				// re-arms it; a load failure surfaces as
				// editor-failed (editor-load) for a pending editor.
				if (this.pendingEditorSlotIds.has(event.slotId)) {
					this.clearEditorOpenTimer(event.slotId);
				}
				break;
			case 'editor-opening':
				this.editorOpeningSlotIds.add(event.slotId);
				// Creation actually starts now (after any load):
				// the 30 s deadline measures from here.
				if (this.pendingEditorSlotIds.has(event.slotId)) {
					this.armEditorOpenDeadline(event.slotId, true);
				}
				break;
			case 'plugin-state':
				// Persisted by StudioIpc via onEvent; no engine
				// state changes here (and no rebuild loop: the
				// chain key excludes stateBase64).
				break;
			case 'load-failed': {
				this.loadingSlotIds.delete(event.slotId);
				this.failedSlotIds.add(event.slotId);
				// Load/scan/licence failure is not a confirmed crash:
				// the slot faults (its track is silent, ! badge with
				// this reason) and stays selectable/retryable.
				// Never blacklist from here, never dry-pass.
				const reason = `プラグインの読み込みに失敗しました: ${event.reason}（再試行できます）`;
				this.slotFaultReasons.set(event.slotId, reason);
				// A pending editor for this slot must fail named
				// (native editor-load); re-arm the deadline as a
				// backstop so the pending claim can never stick
				// with the creation deadline disarmed for load.
				if (this.pendingEditorSlotIds.has(event.slotId)) {
					this.armEditorOpenDeadline(event.slotId, true);
				}
				this.lastError = reason;
				this.lastErrorSource = event.slotId;
				logger.warn('Studio engine plugin load failed (not blacklisted)', {slotId: event.slotId, reason: event.reason});
				break;
			}
			case 'plugin-loaded':
				if (this.lastErrorSource === event.slotId) {
					this.lastError = null;
					this.lastErrorSource = null;
				}
				this.loadingSlotIds.delete(event.slotId);
				this.failedSlotIds.delete(event.slotId);
				this.slotFaultReasons.delete(event.slotId);
				this.loadedSlotIds.add(event.slotId);
				// Load finished with an editor pending: creation
				// follows immediately; arm its deadline (the
				// editor-opening breadcrumb re-arms from the
				// exact creation start).
				if (this.pendingEditorSlotIds.has(event.slotId)) {
					this.armEditorOpenDeadline(event.slotId, true);
				}
				logger.info('Studio engine plugin loaded', {slotId: event.slotId, name: event.name, classId: event.classId, path: event.path, diagnostics: event.diagnostics});
				break;
			case 'error':
				this.lastError = event.message;
				this.lastErrorSource = event.source ?? event.slotId ?? null;
				if (event.source === 'voice-mic' && this.fixedInputError !== event.message) {
					this.fixedInputError = event.message;
					this.sendActivity();
				}
				logger.warn('Studio engine error event', {message: event.message, source: event.source ?? null});
				break;
			case 'capture-recovered':
				if (event.source === 'voice-mic' && this.fixedInputError != null) {
					this.fixedInputError = null;
					this.sendActivity();
				}
				if (
					this.lastErrorSource === event.source ||
					(this.lastError != null && this.lastError.includes(`capture '${event.source}'`))
				) {
					this.lastError = null;
					this.lastErrorSource = null;
				}
				logger.info('Studio capture recovered', {source: event.source});
				break;
			case 'editor-opened':
				if (this.lastErrorSource === event.slotId) {
					this.lastError = null;
					this.lastErrorSource = null;
				}
				logger.info('Studio plugin editor opened', {slotId: event.slotId, name: event.name, visible: event.visible, diagnostics: event.diagnostics});
				// An open editor holds the engine indefinitely, not
				// for a fixed window: idle shutdown must not kill a
				// window the user is still looking at after two
				// minutes. editor-closed releases the hold.
				this.pendingEditorSlotIds.delete(event.slotId);
				this.editorOpeningSlotIds.delete(event.slotId);
				this.clearEditorOpenTimer(event.slotId);
				this.timedOutEditorSlotIds.delete(event.slotId);
				this.openEditorSlotIds.add(event.slotId);
				this.editorHoldUntilMs = Date.now() + EDITOR_HOLD_MIN_MS;
				this.clearShutdownTimer();
				break;
			case 'editor-closed':
				this.openEditorSlotIds.delete(event.slotId);
				this.editorOpeningSlotIds.delete(event.slotId);
				this.pendingEditorSlotIds.delete(event.slotId);
				this.clearEditorOpenTimer(event.slotId);
				this.timedOutEditorSlotIds.delete(event.slotId);
				if (!this.wantsEngine() && this.child != null) {
					this.scheduleShutdown(this.powerGraceMs);
				}
				break;
			case 'editor-failed':
				// Stage-named editor failure: visible in status and
				// broadcast to the mixer warning badge, never silent.
				// Not retried automatically (no popup loop); the user
				// reopens explicitly.
				this.pendingEditorSlotIds.delete(event.slotId);
				this.clearEditorOpenTimer(event.slotId);
				if (event.stage === 'editor-open-timeout') {
					// Creation may still be running (vendor
					// popup): keep the opening breadcrumb for
					// crash attribution and hold the engine
					// until a late opened/failed/closed or an
					// explicit close. The pending claim is
					// cleared above, so retry is possible.
					this.timedOutEditorSlotIds.add(event.slotId);
				} else {
					this.editorOpeningSlotIds.delete(event.slotId);
					this.timedOutEditorSlotIds.delete(event.slotId);
				}
				this.lastError = event.message;
				this.lastErrorSource = event.slotId;
				logger.warn('Studio plugin editor failed', {slotId: event.slotId, stage: event.stage, message: event.message});
				if (!this.wantsEngine() && this.child != null) {
					this.scheduleShutdown(this.powerGraceMs);
				}
				break;
			case 'activity-ack':
				this.lastEngineGateAck = {
					gateSeq: event.gateSeq,
					voiceSendMuted: event.voiceSendMuted,
					pushToTalkGated: event.pushToTalkGated,
					masterSendBlocked: event.masterSendBlocked,
					atMs: Date.now(),
				};
				for (const waiter of [...this.gateAckWaiters]) waiter();
				break;
			case 'pong':
				break;
		}
		try {
			this.callbacks.onEvent?.(event);
		} catch (error) {
			logger.warn('Studio engine event callback failed', {
				message: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/** Incremental FXP1 frame parser; tolerates arbitrary chunk splits. */
	private handlePcmChunk(chunk: Buffer): void {
		this.pcmBuffer = this.pcmBuffer.length === 0 ? chunk : Buffer.concat([this.pcmBuffer, chunk]);
		for (;;) {
			const magicAt = this.pcmBuffer.indexOf(PCM_MAGIC);
			if (magicAt < 0) {
				// Keep a possible partial magic at the tail.
				this.pcmBuffer = this.pcmBuffer.subarray(Math.max(0, this.pcmBuffer.length - (PCM_MAGIC.length - 1)));
				return;
			}
			if (magicAt > 0) this.pcmBuffer = this.pcmBuffer.subarray(magicAt);
			if (this.pcmBuffer.length < PCM_HEADER_BYTES) return;
			const bus = this.pcmBuffer[4]!;
			const channels = this.pcmBuffer[5]!;
			const frames = this.pcmBuffer.readUInt16LE(6);
			const seq = this.pcmBuffer.readUInt32LE(8);
			if (channels === 0 || channels > MAX_PCM_CHANNELS || frames > MAX_PCM_FRAMES_PER_PACKET) {
				// Corrupt header: skip one byte and resync on the next magic.
				this.pcmBuffer = this.pcmBuffer.subarray(1);
				continue;
			}
			const sampleBytes = frames * channels * 4;
			if (this.pcmBuffer.length < PCM_HEADER_BYTES + sampleBytes) return;
			const samples = new Float32Array(frames * channels);
			for (let i = 0; i < samples.length; i++) {
				samples[i] = this.pcmBuffer.readFloatLE(PCM_HEADER_BYTES + i * 4);
			}
			this.pcmBuffer = this.pcmBuffer.subarray(PCM_HEADER_BYTES + sampleBytes);
			if ((bus === PCM_BUS_MASTER || bus === PCM_BUS_DISCORD) && channels !== 2) continue;
			if (frames === 0) continue;
			const lastSeq = this.lastSeqByBus.get(bus);
			if (lastSeq != null) {
				// Signed u32 difference: duplicates and out-of-order
				// frames are dropped (never replayed into the bridge),
				// and sequence wrap does not wedge the tracker.
				const diff = ((seq - lastSeq + 0x80000000) >>> 0) - 0x80000000;
				if (diff <= 0) continue;
				if (diff > 1) this.droppedPcmFrames += diff - 1;
			}
			this.lastSeqByBus.set(bus, seq);
			const pcmNowMs = Date.now();
			this.lastPcmAtMs = pcmNowMs;
			const lastPcmAtMs = this.lastPcmAtByBus.get(bus);
			if (lastPcmAtMs != null) {
				const gapMs = pcmNowMs - lastPcmAtMs;
				// Gaps over 1 s mean the path was inactive, not a
				// stall in a flowing stream; do not report them as
				// measured transfer latency.
				if (gapMs <= 1000) {
					this.pcmGapMaxMsByBus.set(
						bus,
						Math.max(this.pcmGapMaxMsByBus.get(bus) ?? 0, gapMs),
					);
				}
			}
			this.lastPcmAtByBus.set(bus, pcmNowMs);
			try {
				// Bus 0 (legacy Voice mono fold) is never emitted
				// and never forwarded: Master OUT is bus 1 only.
				if (bus === PCM_BUS_MASTER) this.callbacks.onMasterPcm?.(samples);
				else if (bus === PCM_BUS_SHARE_DIRECT) this.callbacks.onShareDirectPcm?.(samples);
				else if (bus === PCM_BUS_DISCORD) this.callbacks.onDiscordPcm?.(samples);
				// Any other bus (incl. retired Monitor cue 254 /
				// mic-test 255 from an older engine) is ignored:
				// Monitor and mic test listen to bus 1 itself.
			} catch (error) {
				logger.warn('Studio engine PCM callback failed', {
					message: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}
}
