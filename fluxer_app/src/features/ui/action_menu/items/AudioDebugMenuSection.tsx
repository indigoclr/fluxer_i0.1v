// SPDX-License-Identifier: AGPL-3.0-or-later

import AccountEngineStore from '@app/features/account_engine/state/AccountEngine';
import Config from '@app/features/app/config/Config';
import {getFinalOutputMonitorDiagnostics} from '@app/features/user/components/modals/tabs/hooks/StudioFinalOutputMonitor';
import {getAudioShareArrivalCounters} from '@app/features/voice/components/AudioShareArrivalProof';
import {getVoiceInputLevelReasonCounters} from '@app/features/voice/components/VoiceInputLevelReason';
import {
	getMixerMeterProofCounters,
	mixerMeterProofDebugSection,
} from '@app/features/voice/components/mixer/MixerMeterProof';
import {getSettingsRenderCounters} from '@app/features/voice/components/mixer/MixerRenderStability';
import {getRegionCropDiagnostics} from '@app/features/voice/engine/voice_screen_share_manager/RegionCrop';
import {getStudioVoiceGateAckState, getStudioVoiceGateKnownState} from '@app/features/voice/engine/StudioVoiceGate';
import {getLocalSpeakingDiagnostics} from '@app/features/voice/engine/VoiceLocalSpeakingEvidence';
import {
	audioDebugAgeNowMs,
	audioDebugDiscordChainColumns,
	audioDebugEngineUpstreamColumns,
	audioDebugWindowIdentity,
	formatAudioDebug,
	type AudioDebugHopColumn,
	type AudioDebugReadState,
	type AudioDebugSection,
} from '@app/features/voice/studio/AudioDebugFormat';
import {
	getMixerSelectionGuard,
	getStandardMicSyncReportCounters,
	getStandardMicSyncState,
	getStandardSelectionGuard,
} from '@app/features/voice/studio/MicDeviceSync';
import {
	getStudioBridgePublishCounters,
	getStudioBridgeReconcileCounters,
	getStudioMasterActivationCounters,
	getStudioMasterGateOpenProofCounters,
	getStudioScreenShareReportState,
	getStudioShareActivationCounters,
	getStudioShareDirectState,
	getStudioVoiceHopCounters,
	getStudioVoiceSendState,
} from '@app/features/voice/studio/StudioBridgeLifecycle';
import {getStudioMonitorState} from '@app/features/voice/studio/StudioLocalMonitor';
import {
	getAudioDebugSessionDiagnostics,
	recordAudioDebugFormat,
	startAudioDebugSession,
} from '@app/features/voice/studio/AudioDebugSession';
import {getEffectiveAudioState} from '@app/features/voice/engine/VoiceEffectiveAudioState';
import MediaEngine from '@app/features/voice/engine/MediaEngineFacade';
import {voiceConnectionDebugSection} from '@app/features/voice/studio/VoiceConnectionDebugSection';
import {getStudioUiStateDiagnostics} from '@app/features/voice/studio/StudioUiState';
import {getNativeAudioCaptureDiagnosticState} from '@app/features/voice/utils/NativeAudioCaptureBridge';
import {readVoiceInputDiagnostics} from '@app/features/voice/utils/VoiceInputRuntime';
import * as Modal from '@app/features/app/components/dialogs/Modal';
import {Button} from '@app/features/ui/button/Button';
import * as ModalCommands from '@app/features/ui/commands/ModalCommands';
import {modal} from '@app/features/ui/commands/ModalCommands';
import {writeClipboardText} from '@app/features/ui/commands/TextCopyCommands';
import {getElectronAPI} from '@app/features/ui/utils/NativeUtils';
import {getDiscordRendererDiagnostics} from '@app/features/voice/components/discord/DiscordRendererDiagnostics';
import {
	observeStudioAudioShareNotEvaluated,
	studioAudioShareProofDebugSection,
	type StudioAudioShareProofState,
} from '@app/features/voice/studio/StudioBridgeDiagnosticsFormat';
import {studioWorkletCounterDebugSection} from '@app/features/voice/studio/LatencyDiagnostics';
import {readStudioEngineStdin} from '@app/features/voice/studio/StudioEngineStdinDiagnostics';
import {readStudioPcmRouting} from '@app/features/voice/studio/StudioPcmRoutingDiagnostics';
import {createBackgroundRecorder} from '@app/features/voice/studio/AudioDebugBackgroundRecorder';
import {
	getNonAudioDebugDiagnostics,
	installDebugErrorCounters,
	refreshDebugStorageEstimate,
} from '@app/features/voice/studio/NonAudioDebugDiagnostics';
import {useEffect, useRef, useState} from 'react';

/**
 * Full audio-path debug popup opened without developer
 * mode from the 音声デバッグ entry in user / voice-participant
 * context menus and in the Discord-mode header (2026-12-17
 * user proposal, expanded same day: every problem counter,
 * no omissions; developer mode gates only record debug). It only exists while the
 * popup is open, refreshes at 1 Hz (pausable), copies
 * exactly the shown text, and shows no personal/auth data (the formatter
 * sanitizes every owner snapshot). Engine and Discord
 * state ride side-effect-free preload reads (engineStatus;
 * discordDebugState — never the claim-moving discordState
 * poll, never the secret-decrypting discordStatus), each
 * with one in-flight read, a 2 s deadline, a generation
 * token and read counters, so a hung IPC neither stacks
 * reads nor keeps stale state looking fresh.
 */
const TICK_MS = 1_000;
/** Age-clock anchor, taken at module load: displayed ages
 * advance by performance.now() difference only, so a wall
 * step while the popup is open (or before it opens) moves
 * no age. The 取得時刻 stamp itself stays wall time. */
const AUDIO_DEBUG_CLOCK_ANCHOR = {wallMs: Date.now(), monoMs: performance.now()};
const READ_DEADLINE_MS = 2_000;

function safeSection(title: string, read: () => unknown): AudioDebugSection {
	try {
		return {title, value: read()};
	} catch {
		return {title, value: {readFailed: true}};
	}
}

type Hop = readonly [string, number | null, boolean?];

/**
 * Rendered-non-silent is a broken hop only when audible
 * content was accepted (gate-closed Master / quiet share is
 * silence by construction). The bus owner already judged
 * that for its firstZeroHop; reuse its verdict instead of
 * re-deriving audibility here: the hop counts in the column
 * only when it moved or the owner named it first-zero.
 */
function renderedNonSilentHop(
	value: number | null | undefined,
	ownerFirstZeroHop: string | null | undefined,
): Hop {
	const shown =
		value != null && (value > 0 || ownerFirstZeroHop === 'worklet-rendered-non-silent')
			? value
			: null;
	return ['worklet-rendered-non-silent', shown];
}

interface BridgeBusHops {
	readonly subscriberFrames: number;
	readonly acceptedFrames: number;
	readonly consumedFrames: number;
	readonly workletDrawnFrames: number | null;
	readonly workletRenderedNonSilentFrames: number | null;
	readonly firstZeroHop: string | null;
}

function bridgeBusColumn(label: string, bus: BridgeBusHops | undefined): AudioDebugHopColumn {
	if (bus == null) {
		return {
			label,
			hops: [
				['subscriber', null],
				['accepted', null],
				['consumed', null],
				['worklet-drawn', null],
				['worklet-rendered-non-silent', null],
			],
		};
	}
	return {
		label,
		hops: [
			['subscriber', bus.subscriberFrames, bus.firstZeroHop === 'subscriber'],
			['accepted', bus.acceptedFrames],
			['consumed', bus.consumedFrames],
			['worklet-drawn', bus.workletDrawnFrames],
			renderedNonSilentHop(bus.workletRenderedNonSilentFrames, bus.firstZeroHop),
		],
	};
}

interface PlayerBusHops {
	readonly subscriberFrames: number;
	readonly acceptedFrames: number;
	readonly consumedFrames: number;
	readonly workletDrawnFrames: number;
	readonly workletRenderedNonSilentFrames: number;
	readonly workletReports: number;
	readonly firstZeroHop: string | null;
}

function playerBusColumn(label: string, bus: PlayerBusHops | undefined): AudioDebugHopColumn {
	if (bus == null) {
		return {
			label,
			hops: [
				['subscriber', null],
				['accepted', null],
				['consumed', null],
				['worklet-drawn', null],
				['worklet-rendered-non-silent', null],
			],
		};
	}
	return {
		label,
		hops: [
			['subscriber', bus.subscriberFrames, bus.firstZeroHop === 'subscriber'],
			['accepted', bus.acceptedFrames],
			['consumed', bus.consumedFrames],
			// No worklet report yet: drawn is unknown, not zero.
			['worklet-drawn', bus.workletReports > 0 ? bus.workletDrawnFrames : null],
			renderedNonSilentHop(
				bus.workletReports > 0 ? bus.workletRenderedNonSilentFrames : null,
				bus.firstZeroHop,
			),
		],
	};
}

const INITIAL_READ: AudioDebugReadState = {
	read: 'pending',
	attempts: 0,
	failures: 0,
	timeouts: 0,
	discardedLate: 0,
	absentChecks: 0,
	lastReadAtMs: null,
	lastReadMonoMs: null,
};

type StudioReadApi = {
	engineStatus?: () => Promise<unknown>;
	discordDebugState?: () => Promise<unknown>;
};

/** Read counters survive popup close: reopening used to
 * reset attempts/failures/timeouts to 0, erasing the evidence
 * the popup exists to copy. Module owner per method. */
const persistedDiagnosticReads = new Map<string, AudioDebugReadState>();

function useDiagnosticRead(method: 'engineStatus' | 'discordDebugState'): AudioDebugReadState {
	const [state, setStateRaw] = useState<AudioDebugReadState>(
		() => persistedDiagnosticReads.get(method) ?? INITIAL_READ,
	);
	const setState = (update: (prev: AudioDebugReadState) => AudioDebugReadState): void => {
		const next = update(persistedDiagnosticReads.get(method) ?? INITIAL_READ);
		persistedDiagnosticReads.set(method, next);
		setStateRaw(next);
	};
	useEffect(() => {
		let cancelled = false;
		let generation = 0;
		let inFlight = false;
		const refresh = (): void => {
			if (inFlight) return;
			const api = (window as unknown as {fluxerStudio?: StudioReadApi}).fluxerStudio;
			const read = api?.[method];
			if (typeof read !== 'function') {
				setState((prev) => ({
					...prev,
					read: 'absent-bridge',
					absentChecks: prev.absentChecks + 1,
				}));
				return;
			}
			inFlight = true;
			const own = ++generation;
			setState((prev) => ({...prev, attempts: prev.attempts + 1}));
			const deadline = window.setTimeout(() => {
				// No generation guard here: cleanup bumps the
				// generation, and guarding on it left a read that
				// hung past popup close with attempts but no
				// terminal (timeout uncounted, and discardedLate
				// only if it ever settled). The timer is cleared
				// on settle, so firing is itself the timeout
				// terminal; a later settle still counts
				// discardedLate via the generation check there.
				const superseded = own !== generation;
				generation += 1;
				inFlight = false;
				// Count always; only a still-current read may
				// move the shown state (a reopened popup's newer
				// success must not regress to this timeout).
				setState((prev) => ({
					...prev,
					...(superseded ? {} : {read: 'timeout' as const}),
					timeouts: prev.timeouts + 1,
				}));
			}, READ_DEADLINE_MS);
			let result: Promise<unknown>;
			try {
				result = Promise.resolve(read());
			} catch (error) {
				result = Promise.reject(error);
			}
			void result.then(
				(snapshot) => {
					window.clearTimeout(deadline);
					if (cancelled || own !== generation) {
						setState((prev) => ({...prev, discardedLate: prev.discardedLate + 1}));
						return;
					}
					inFlight = false;
					if (snapshot == null || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
						setState((prev) => ({...prev, read: 'failed', failures: prev.failures + 1}));
						return;
					}
					setState((prev) => ({
						...prev,
						read: 'ok',
						lastReadAtMs: Date.now(),
						lastReadMonoMs: performance.now(),
						snapshot,
					}));
				},
				() => {
					window.clearTimeout(deadline);
					if (cancelled || own !== generation) {
						setState((prev) => ({...prev, discardedLate: prev.discardedLate + 1}));
						return;
					}
					inFlight = false;
					setState((prev) => ({...prev, read: 'failed', failures: prev.failures + 1}));
				},
			);
		};
		refresh();
		const timer = window.setInterval(refresh, TICK_MS);
		return () => {
			cancelled = true;
			generation += 1;
			window.clearInterval(timer);
		};
	}, [method]);
	return state;
}

/** Full counter snapshot text, shared by the popup (1 Hz display)
 * and the background long-term recorder (60 s, popup closed too,
 * 2026-12-18 21:42 JST user instruction): one builder, so the
 * recorded evidence can never drift from what the popup shows. */
function buildAudioDebugSnapshotText(
	engine: AudioDebugReadState,
	discord: AudioDebugReadState,
): {text: string; formatCostMs: number} {
	const voice = safeSection('voice', getStudioVoiceSendState).value as
		| ReturnType<typeof getStudioVoiceSendState>
		| {readFailed: true};
	const share = safeSection('share', getStudioShareDirectState).value as
		| ReturnType<typeof getStudioShareDirectState>
		| {readFailed: true};
	const hop = safeSection('hop', getStudioVoiceHopCounters).value as
		| ReturnType<typeof getStudioVoiceHopCounters>
		| {readFailed: true};
	const publish = safeSection('publish', getStudioBridgePublishCounters).value as
		| ReturnType<typeof getStudioBridgePublishCounters>
		| {readFailed: true};
	const activation = safeSection('activation', getStudioMasterActivationCounters).value as
		| ReturnType<typeof getStudioMasterActivationCounters>
		| {readFailed: true};
	const voiceState = 'mode' in voice ? voice : null;
	const shareState = 'mode' in share ? share : null;
	const hopCounters = 'bus1Frames' in hop ? hop : null;
	const publishCounters = publish != null && 'masterPublishes' in publish ? publish : null;
	const activationCounters = 'attempts' in activation ? activation : null;
	const monitor = safeSection('monitor', getStudioMonitorState).value as
		| ReturnType<typeof getStudioMonitorState>
		| {readFailed: true};
	const monitorState = 'mode' in monitor ? monitor : null;
	const routingRead = readStudioPcmRouting(
		(engine.snapshot as {pcmRouting?: unknown} | undefined)?.pcmRouting,
	);
	// claim=activity=consumer for the voice window, compared
	// as booleans only; the window ids never enter the text.
	// A mic-test-owned bus-1 destination is not the voice
	// consumer, so that pair stays unknown, not mismatch.
	const routing = routingRead.kind === 'ok' ? routingRead.snapshot : null;
	const windowIdentity =
		routing == null
			? null
			: audioDebugWindowIdentity({
					claimWindowId: routing.voiceClaimantId,
					activityWindowId: routing.activityOwners.voiceOwnerWindowId,
					consumerWindowId:
						routing.destinations.bus1.kind === 'voice'
							? routing.destinations.bus1.webContentsId
							: null,
				});
	// Capture / engine-main upstream and Discord main-side
	// chains ride the engine snapshot; both builders are
	// scope-pure per column (episode never mixed with
	// cumulative) and absent/malformed hops stay null
	// (unknown), so their columns read 不明, never zero.
	const firstZeroColumns: Array<AudioDebugHopColumn> = [
		...audioDebugEngineUpstreamColumns(engine.snapshot),
		bridgeBusColumn('Master送信', publishCounters?.pcmBuses?.bus1),
		bridgeBusColumn('共有送信', publishCounters?.pcmBuses?.bus2),
		playerBusColumn('Monitor再生', monitorState?.pcmBuses?.bus1),
		playerBusColumn('Discord受信再生', monitorState?.pcmBuses?.bus252),
		...audioDebugDiscordChainColumns(engine.snapshot),
	];
	const sections: Array<AudioDebugSection> = [
		// Upstream connection details aggregated here (04
		// ruling 2026-12-18 01:57 JST ruling 1): the separate
		// connection-details popout is abolished, normal UI
		// shows a short state only, and ping/bitrate/loss/
		// jitter live in this section (ping/jitter are the one
		// explicit latency exception in the sanitizer).
		safeSection('接続詳細（ping/bitrate/ロス/jitter）', () =>
			voiceConnectionDebugSection({
				connected: MediaEngine.connected,
				connecting: MediaEngine.connecting,
				currentLatencyMs: MediaEngine.currentLatency,
				averageLatencyMs: MediaEngine.averageLatency,
				voiceStats: MediaEngine.voiceStats,
				publisherTransport: MediaEngine.publisherTransport,
				subscriberTransport: MediaEngine.subscriberTransport,
				perTrackStats: MediaEngine.perTrackStats,
				reconnectionCount: MediaEngine.reconnectionCount,
			}),
		),
		{title: '送信状態（全項目）', value: voice},
		{title: '共有状態（全項目）', value: share},
		{title: 'ホップ計数 join/activity/bridge/PCM/gate', value: hop},
		{title: 'publish計数（全項目）', value: publish},
		{title: 'Master活性化計数', value: activation},
		safeSection('共有活性化計数', getStudioShareActivationCounters),
		safeSection('reconcile計数', getStudioBridgeReconcileCounters),
		safeSection('gate開放証明計数', getStudioMasterGateOpenProofCounters),
		safeSection('gate ack（renderer+owner）', getStudioVoiceGateAckState),
		safeSection('gate希望値・既知フラグ', getStudioVoiceGateKnownState),
		safeSection('画面共有報告・lease', getStudioScreenShareReportState),
		safeSection('範囲共有', getRegionCropDiagnostics),
		safeSection('共有相手到達', getAudioShareArrivalCounters),
		safeSection('ネイティブ画面共有音声捕捉', getNativeAudioCaptureDiagnosticState),
		safeSection('マイクテスト返し', getFinalOutputMonitorDiagnostics),
		{title: 'Monitor再生', value: monitor},
		safeSection('標準入力同期', () => ({
			state: getStandardMicSyncState(),
			reportCounters: getStandardMicSyncReportCounters(),
			mixerGuard: getMixerSelectionGuard(),
			standardGuard: getStandardSelectionGuard(),
		})),
		safeSection('入力レベル理由', getVoiceInputLevelReasonCounters),
		safeSection('標準入力グラフ', readVoiceInputDiagnostics),
		// Proof readouts moved off the active mixer/settings
		// surfaces (2026-12-18 user instruction); counting and
		// verdicts unchanged, this popup is their only home.
		// Structured verdict/counters only: preformatted proof
		// lines are Japanese prose and the sanitizer below
		// collapsed them to `other`, hiding the judgment at
		// its aggregation destination.
		safeSection('メーター証明', () => mixerMeterProofDebugSection(getMixerMeterProofCounters())),
		safeSection('分離証明・抑止', () => {
			const suppression = (engine.snapshot as {suppression?: StudioAudioShareProofState | null} | undefined)
				?.suppression;
			// Freshness on the monotonic clock: a wall step
			// must not resurrect or pre-expire the proof report.
			const snapshotAgeMs =
				engine.lastReadMonoMs == null
					? Number.POSITIVE_INFINITY
					: Math.max(0, performance.now() - engine.lastReadMonoMs);
			const pending = observeStudioAudioShareNotEvaluated(suppression, performance.now());
			return studioAudioShareProofDebugSection(suppression, snapshotAgeMs, pending);
		}),
		// Local green = post-send evidence (04 ruling): SFU and
		// local verdict separated, counter delta/peak/thresholds
		// beside them, counts and labels only.
		safeSection('localSpeaking 緑点灯（送信後段証拠）', getLocalSpeakingDiagnostics),
		safeSection('設定画面描画（がたつき）', getSettingsRenderCounters),
		safeSection('UI状態保存', getStudioUiStateDiagnostics),
		// Typed hop reads (absent/malformed stay named), moved
		// from the deleted settings diagnostics panel.
		{title: 'PCMルーティング判定', value: routingRead},
		safeSection('エンジンstdin背圧判定', () =>
			readStudioEngineStdin(
				(engine.snapshot as {stdinBackpressure?: unknown} | undefined)?.stdinBackpressure,
			),
		),
		safeSection('Discord画面側計数', getDiscordRendererDiagnostics),
		safeSection('Gatewayハンドラ失敗（切断再接続・04裁定）', () =>
			Array.from(AccountEngineStore.summaries.values()).map((summary) => ({
				state: summary.state,
				gatewayHandlerFailures: summary.gatewayHandlerFailures ?? null,
				gatewayHandlerFailureReason: summary.gatewayHandlerFailureReason ?? null,
				nextRetryAt: summary.nextRetryAt,
			})),
		),
		safeSection('ワークレット計数（経路別 underrun/破棄/再プライム）', studioWorkletCounterDebugSection),
		safeSection('実効ミュート・デフ', () => getEffectiveAudioState()),
		safeSection('デバッグ計測（完全性優先）', () => getAudioDebugSessionDiagnostics()),
		// Non-audio entanglement (2026-12-18 21:44 JST): renderer
		// errors, visibility, heap, storage pressure — counts and
		// sizes only, no names/ids/URLs/message text.
		safeSection('非音声（エラー・可視・ヒープ・ストレージ）', getNonAudioDebugDiagnostics),
		safeSection('音声共有未評価期限', () =>
			observeStudioAudioShareNotEvaluated(
				(engine.snapshot as {suppression?: StudioAudioShareProofState | null} | undefined)?.suppression,
				performance.now(),
			),
		),
	];
	const formatStartedAt = performance.now();
	const text = formatAudioDebug({
				voiceMode: voiceState?.mode ?? 'unknown',
				voiceReason: voiceState?.reason ?? 'state-read-failed',
				voicePublishedAtMs: voiceState?.publishedAtMs ?? null,
				masterPublicationPresent:
					hopCounters?.masterPublicationPresent ?? publishCounters?.masterPublicationPresent ?? null,
				bus1Frames: hopCounters?.bus1Frames ?? publishCounters?.bus1Frames ?? voiceState?.pcmFrames ?? null,
				masterPublishAttempts:
					hopCounters?.masterPublishAttempts ?? publishCounters?.masterPublishAttempts ?? null,
				masterPublishes: publishCounters?.masterPublishes ?? null,
				gateRefusals: publishCounters?.gateRefusals ?? null,
				lastGateReason: publishCounters?.lastGateReason ?? null,
				gateRefusalsByReason:
					hopCounters?.gateRefusalsByReason ?? publishCounters?.gateRefusalsByReason ?? null,
				activationAttempts: activationCounters?.attempts ?? voiceState?.activationCounters?.attempts ?? null,
				activationProofs: activationCounters?.proofs ?? voiceState?.activationCounters?.proofs ?? null,
				activationFailures: activationCounters?.failures ?? voiceState?.activationCounters?.failures ?? null,
				senderLocalEgressBytesSent: voiceState?.senderLocalEgressBytesSent ?? null,
				senderLocalEgressPacketsSent: voiceState?.senderLocalEgressPacketsSent ?? null,
				senderProofAtMs: voiceState?.senderProofAtMs ?? null,
				shareMode: shareState?.mode ?? 'unknown',
				shareReason: shareState?.reason ?? 'state-read-failed',
				sharePublishedAtMs: shareState?.publishedAtMs ?? null,
				sharePcmFrames: shareState?.pcmFrames ?? null,
				sharePublishes: publishCounters?.sharePublishes ?? null,
				shareVideoPublishes: publishCounters?.shareVideoPublishes ?? null,
				shareSenderLocalEgressBytesSent: shareState?.senderLocalEgressBytesSent ?? null,
				shareSenderLocalEgressPacketsSent: shareState?.senderLocalEgressPacketsSent ?? null,
				shareProofAtMs: shareState?.proofAtMs ?? null,
				engine,
				discord,
				sections,
				nowMs: Date.now(),
				nowMonoMs: performance.now(),
				ageNowMs: audioDebugAgeNowMs(AUDIO_DEBUG_CLOCK_ANCHOR, performance.now()),
				buildVersion: Config.BUILD_VERSION,
				sourceSha: Config.BUILD_SOURCE_SHA,
				firstZeroColumns,
				windowIdentity,
			});
	const formatCostMs = performance.now() - formatStartedAt;
	return {text, formatCostMs};
}


/** Popup-open count: while open, the popup's own 60 s append is
 * the long-term cadence and the background recorder skips. */
let audioDebugPopupOpenCount = 0;

async function readDiagnosticOnce(method: 'engineStatus' | 'discordDebugState'): Promise<AudioDebugReadState> {
	const prev = persistedDiagnosticReads.get(method) ?? INITIAL_READ;
	const api = (window as unknown as {fluxerStudio?: StudioReadApi}).fluxerStudio;
	const read = api?.[method];
	if (typeof read !== 'function') {
		const next = {...prev, read: 'absent-bridge' as const, absentChecks: prev.absentChecks + 1};
		persistedDiagnosticReads.set(method, next);
		return next;
	}
	const attempts = prev.attempts + 1;
	let snapshot: unknown;
	try {
		snapshot = await Promise.race([
			Promise.resolve(read()),
			new Promise<never>((_resolve, reject) =>
				window.setTimeout(() => reject(new Error('read-deadline')), READ_DEADLINE_MS),
			),
		]);
	} catch (error) {
		const timedOut = error instanceof Error && error.message === 'read-deadline';
		const next: AudioDebugReadState = {
			...prev,
			attempts,
			read: timedOut ? 'timeout' : 'failed',
			timeouts: prev.timeouts + (timedOut ? 1 : 0),
			failures: prev.failures + (timedOut ? 0 : 1),
		};
		persistedDiagnosticReads.set(method, next);
		return next;
	}
	if (snapshot == null || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
		const next: AudioDebugReadState = {...prev, attempts, read: 'failed', failures: prev.failures + 1};
		persistedDiagnosticReads.set(method, next);
		return next;
	}
	const next: AudioDebugReadState = {
		...prev,
		attempts,
		read: 'ok',
		lastReadAtMs: Date.now(),
		lastReadMonoMs: performance.now(),
		snapshot,
	};
	persistedDiagnosticReads.set(method, next);
	return next;
}

let backgroundRecorderStarted = false;

/** Start closed-popup long-term recording (2026-12-18 21:42 JST).
 * Called once after app boot via lazy import so startup never
 * waits on the debug surface; failure to load leaves the popup
 * path untouched. Full snapshot every 60 s, unchanged snapshots
 * heartbeat-thinned, storage bounds main-side. */
export function startAudioDebugBackgroundRecording(): void {
	if (backgroundRecorderStarted) return;
	backgroundRecorderStarted = true;
	installDebugErrorCounters();
	// Sampled measurements (event-loop stall etc.) run from boot,
	// not only while the popup is open: closed-window stalls are
	// exactly what the long-term log must be able to name.
	startAudioDebugSession();
	const recorder = createBackgroundRecorder({
		isPopupOpen: () => audioDebugPopupOpenCount > 0,
		buildSnapshot: async () => {
			void refreshDebugStorageEstimate();
			const [engine, discord] = await Promise.all([
				readDiagnosticOnce('engineStatus'),
				readDiagnosticOnce('discordDebugState'),
			]);
			return buildAudioDebugSnapshotText(engine, discord).text;
		},
		append: async (text) =>
			(await getElectronAPI()?.debugLogAppend?.(text, 'background').catch(() => false)) ?? false,
	});
	recorder.start();
}

function AudioDebugPopup(): React.ReactElement {
	const [, setTick] = useState(0);
	const engine = useDiagnosticRead('engineStatus');
	const discord = useDiagnosticRead('discordDebugState');
	useEffect(() => {
		const timer = window.setInterval(() => setTick((value) => value + 1), TICK_MS);
		return () => window.clearInterval(timer);
	}, []);
	// Sampled measurements run only while this popup is
	// open (2026-12-18 user instruction); closing stops the
	// timer/observer/listener, counters freeze as evidence.
	useEffect(() => startAudioDebugSession(), []);
	useEffect(() => {
		audioDebugPopupOpenCount += 1;
		return () => {
			audioDebugPopupOpenCount -= 1;
		};
	}, []);
	const {text: liveText, formatCostMs} = buildAudioDebugSnapshotText(engine, discord);
	useEffect(() => {
		recordAudioDebugFormat(liveText.length, liveText.split('\n').length, formatCostMs);
	}, [liveText, formatCostMs]);
	const [frozenText, setFrozenText] = useState<string | null>(null);
	const [copyState, setCopyState] = useState<'idle' | 'copying' | 'copied' | 'failed'>('idle');
	const copyGeneration = useRef(0);
	const shownText = frozenText ?? liveText;
	// Long-term persistent log (2026-12-18 18:17/18:18 JST):
	// while the popup is open (e.g. left overnight), append a
	// full counter snapshot every 60 s so change points can be
	// traced later. Bounds/retention live main-side.
	// The persistent log records the LIVE counters, never the
	// frozen display: pausing the popup and leaving it open
	// overnight used to append the same frozen snapshot every
	// 60 s under fresh timestamps, so the log showed no change
	// points exactly when it was left running to capture them.
	const liveTextRef = useRef(liveText);
	liveTextRef.current = liveText;
	useEffect(() => {
		// The trigger rides along so the log header can tell the 60 s
		// cadence (and a stall in it) from an open or a copy.
		const append = (trigger: 'open' | 'periodic'): void => {
			void getElectronAPI()?.debugLogAppend?.(liveTextRef.current, trigger).catch(() => false);
		};
		append('open');
		const timer = window.setInterval(() => append('periodic'), 60_000);
		return () => window.clearInterval(timer);
	}, []);
	const clearLog = (): void => {
		void getElectronAPI()?.debugLogClear?.().catch(() => 0);
	};
	const copyShown = (): void => {
		// Copy exactly the string on screen at click time (the
		// 1 Hz tick must not swap counters mid-copy), through
		// the shared Electron/navigator/textarea clipboard
		// path. Failure is named in place; the text stays
		// selectable for manual copy.
		const own = ++copyGeneration.current;
		setCopyState('copying');
		void getElectronAPI()?.debugLogAppend?.(shownText, 'copy').catch(() => false);
		void writeClipboardText(shownText).then(
			() => { if (own === copyGeneration.current) setCopyState('copied'); },
			() => { if (own === copyGeneration.current) setCopyState('failed'); },
		);
	};
	return (
		<Modal.Root size="large" data-flx="ui.action-menu.items.audio-debug.popup">
			<Modal.Header title="音声デバッグ" data-flx="ui.action-menu.items.audio-debug.header" />
			<Modal.Content data-flx="ui.action-menu.items.audio-debug.content">
				<div style={{display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', paddingBottom: 8}}>
					<Button variant="primary" onClick={copyShown} disabled={copyState === 'copying'} data-flx="ui.action-menu.items.audio-debug.copy">
						{copyState === 'copying' ? 'コピー中…' : '全てコピー'}
					</Button>
					<Button variant="secondary" onClick={() => setFrozenText(frozenText == null ? liveText : null)} data-flx="ui.action-menu.items.audio-debug.freeze">
						{frozenText == null ? '更新を一時停止' : '更新を再開'}
					</Button>
					<Button variant="secondary" onClick={clearLog} data-flx="ui.action-menu.items.audio-debug.clear-log">
						保存ログ削除
					</Button>
					<span role="status" style={{fontSize: 12}}>
						{copyState === 'copied' ? 'コピーしました' : copyState === 'failed' ? 'コピー失敗（本文を選択して手動コピー可）' : frozenText != null ? '一時停止中（表示時刻の値）' : '1秒更新中'}
					</span>
				</div>
				<pre
					aria-label="音声デバッグ全情報"
					style={{
						whiteSpace: 'pre-wrap',
						overflowWrap: 'anywhere',
						fontSize: 11,
						lineHeight: 1.5,
						fontVariantNumeric: 'tabular-nums',
						userSelect: 'text',
						margin: 0,
					}}
				>
					{shownText}
				</pre>
			</Modal.Content>
		</Modal.Root>
	);
}

/**
 * Entry only: the counters themselves live in the popup
 * (2026-12-17 user instruction: popup + copy button, every
 * internal debug surface consolidated here except latency,
 * which stays in settings). Never developer-gated: context
 * menus and the Discord-mode header render it unconditionally
 * (record debug stays developer-only). A plain button works
 * in the context menu, the bottom sheet custom slot and the
 * Discord header (`inline`); opening goes through the shared
 * modal stack, so closing the menu cannot unmount the popup
 * and the modal (z 10000) sits above Discord mode (z 1100).
 */
export function AudioDebugMenuSection(
	{onClose, inline}: {onClose?: () => void; inline?: boolean} = {},
): React.ReactElement {
	const open = (): void => {
		const render = modal(() => <AudioDebugPopup data-flx="ui.action-menu.items.audio-debug.popup-render" />);
		if (onClose) ModalCommands.pushAfterBottomSheetClose(onClose, render);
		else ModalCommands.push(render);
	};
	return (
		<button
			type="button"
			onClick={open}
			data-flx="ui.action-menu.items.audio-debug-menu-section.open"
			style={{
				display: inline ? 'inline-block' : 'block',
				width: inline ? 'auto' : '100%',
				textAlign: 'left',
				padding: '6px 12px',
				background: 'none',
				border: 'none',
				color: 'inherit',
				font: 'inherit',
				cursor: 'pointer',
			}}
		>
			音声デバッグ
		</button>
	);
}
