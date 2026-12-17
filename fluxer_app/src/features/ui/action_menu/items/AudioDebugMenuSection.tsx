// SPDX-License-Identifier: AGPL-3.0-or-later

import {getFinalOutputMonitorDiagnostics} from '@app/features/user/components/modals/tabs/hooks/StudioFinalOutputMonitor';
import {getAudioShareArrivalCounters} from '@app/features/voice/components/AudioShareArrivalProof';
import {getVoiceInputLevelReasonCounters} from '@app/features/voice/components/VoiceInputLevelReason';
import {getMixerMeterProofCounters} from '@app/features/voice/components/mixer/MixerMeterProof';
import {getSettingsRenderCounters} from '@app/features/voice/components/mixer/MixerRenderStability';
import {getRegionCropDiagnostics} from '@app/features/voice/engine/voice_screen_share_manager/RegionCrop';
import {getStudioVoiceGateAckState, getStudioVoiceGateKnownState} from '@app/features/voice/engine/StudioVoiceGate';
import {
	formatAudioDebug,
	type AudioDebugReadState,
	type AudioDebugSection,
} from '@app/features/voice/studio/AudioDebugFormat';
import {getStudioLatencySnapshot} from '@app/features/voice/studio/LatencyDiagnostics';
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
import {getStudioUiStateDiagnostics} from '@app/features/voice/studio/StudioUiState';
import {getNativeAudioCaptureDiagnosticState} from '@app/features/voice/utils/NativeAudioCaptureBridge';
import {readVoiceInputDiagnostics} from '@app/features/voice/utils/VoiceInputRuntime';
import {useEffect, useState} from 'react';

/**
 * Non-interactive full audio-path debug block rendered
 * directly under the developer-mode "Debug user" entry
 * (2026-12-17 user proposal, expanded same day: every
 * problem counter, no omissions). It only exists while the
 * menu is open, refreshes at 1 Hz, scrolls inside its own
 * box, and shows no personal/auth data (the formatter
 * sanitizes every owner snapshot). Engine and Discord
 * state ride side-effect-free preload reads (engineStatus;
 * discordDebugState — never the claim-moving discordState
 * poll, never the secret-decrypting discordStatus), each
 * with one in-flight read, a 2 s deadline, a generation
 * token and read counters, so a hung IPC neither stacks
 * reads nor keeps stale state looking fresh.
 */
const TICK_MS = 1_000;
const READ_DEADLINE_MS = 2_000;

function safeSection(title: string, read: () => unknown): AudioDebugSection {
	try {
		return {title, value: read()};
	} catch {
		return {title, value: {readFailed: true}};
	}
}

const INITIAL_READ: AudioDebugReadState = {
	read: 'pending',
	attempts: 0,
	failures: 0,
	timeouts: 0,
	discardedLate: 0,
	absentChecks: 0,
	lastReadAtMs: null,
};

type StudioReadApi = {
	engineStatus?: () => Promise<unknown>;
	discordDebugState?: () => Promise<unknown>;
};

function useDiagnosticRead(method: 'engineStatus' | 'discordDebugState'): AudioDebugReadState {
	const [state, setState] = useState<AudioDebugReadState>(INITIAL_READ);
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
				if (cancelled || own !== generation) return;
				generation += 1;
				inFlight = false;
				setState((prev) => ({...prev, read: 'timeout', timeouts: prev.timeouts + 1}));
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
						if (!cancelled) {
							setState((prev) => ({...prev, discardedLate: prev.discardedLate + 1}));
						}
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
						snapshot,
					}));
				},
				() => {
					window.clearTimeout(deadline);
					if (cancelled || own !== generation) {
						if (!cancelled) {
							setState((prev) => ({...prev, discardedLate: prev.discardedLate + 1}));
						}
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

export function AudioDebugMenuSection(): React.ReactElement {
	const [, setTick] = useState(0);
	const engine = useDiagnosticRead('engineStatus');
	const discord = useDiagnosticRead('discordDebugState');
	useEffect(() => {
		const timer = window.setInterval(() => setTick((value) => value + 1), TICK_MS);
		return () => window.clearInterval(timer);
	}, []);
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
	const sections: Array<AudioDebugSection> = [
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
		safeSection('Monitor再生', getStudioMonitorState),
		safeSection('標準入力同期', () => ({
			state: getStandardMicSyncState(),
			reportCounters: getStandardMicSyncReportCounters(),
			mixerGuard: getMixerSelectionGuard(),
			standardGuard: getStandardSelectionGuard(),
		})),
		safeSection('入力レベル理由', getVoiceInputLevelReasonCounters),
		safeSection('標準入力グラフ', readVoiceInputDiagnostics),
		safeSection('メーター証明', getMixerMeterProofCounters),
		safeSection('設定画面描画（がたつき）', getSettingsRenderCounters),
		safeSection('経路レイテンシ', getStudioLatencySnapshot),
		safeSection('UI状態保存', getStudioUiStateDiagnostics),
	];
	return (
		<div
			data-flx="ui.action-menu.items.audio-debug-menu-section"
			aria-label="音声デバッグ"
			style={{
				whiteSpace: 'pre-line',
				fontSize: 11,
				lineHeight: 1.5,
				fontVariantNumeric: 'tabular-nums',
				padding: '4px 12px 8px',
				maxWidth: 340,
				minWidth: 0,
				maxHeight: '55vh',
				overflowY: 'auto',
				overflowWrap: 'anywhere',
				opacity: 0.9,
				userSelect: 'text',
			}}
		>
			{formatAudioDebug({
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
			})}
		</div>
	);
}
