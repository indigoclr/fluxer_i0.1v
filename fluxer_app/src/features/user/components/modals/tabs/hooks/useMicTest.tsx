// SPDX-License-Identifier: AGPL-3.0-or-later

import {handleMediaPermissionBlocked} from '@app/features/permissions/system/commands/MacPermissionsModalCommands';
import MediaPermission from '@app/features/permissions/system/state/MediaPermission';
import {ensureMacPermission} from '@app/features/permissions/system/utils/MacPermissionGate';
import {Logger} from '@app/features/platform/utils/AppLogger';
import {
	startStandardMicTestMonitor,
	type StandardMicTestMonitor,
} from '@app/features/user/components/modals/tabs/hooks/StandardMicTestMonitor';
import {startFinalOutputMonitor, type FinalOutputMonitor} from '@app/features/user/components/modals/tabs/hooks/StudioFinalOutputMonitor';
import {
	micTestGateClosedWording,
	type MicTestUnavailableReason,
} from '@app/features/user/components/modals/tabs/hooks/MicTestUnavailableReason';
import {
	getStudioVoiceGateKnownState,
	onStudioVoiceGateAckChange,
	onStudioVoiceGateDesiredChange,
} from '@app/features/voice/engine/StudioVoiceGate';
import {VOICE_SEND_GATE} from '@app/features/voice/studio/StudioSendPolicy';
import {ensureFixedTrackInputVolumeMigrated} from '@app/features/voice/studio/FixedInputVolume';
import {getStandardMicSyncState, verifyStandardMicSync} from '@app/features/voice/studio/MicDeviceSync';
import {currentLocalPlaybackDeafened} from '@app/features/voice/studio/StudioLocalMonitor';
import {boostedVoiceVolumePercentToTrackVolume} from '@app/features/voice/utils/VoiceVolumeUtils';
import {observeDocumentDynamicDisplay} from '@app/features/voice/studio/DynamicDisplayVisibility';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';

const logger = new Logger('useMicTest');

const MIC_TEST_MONITOR_DELAY_SECONDS = 0.9;

export interface MicTestSettings {
	inputDeviceId: string;
	outputDeviceId: string;
	inputVolume: number;
	outputVolume: number;
	stereoMicrophone: boolean;
}

/**
 * Mic test listens to the actual send. Gate 0: the standard
 * input device (same constraints as the standard foundation
 * send) delayed to the selected output. From Gate 1: Master
 * OUT itself; engine/Master failure then reports unavailable
 * instead of silently playing the raw microphone.
 */
export const useMicTest = (settings: MicTestSettings) => {
	const [isTesting, setIsTesting] = useState(false);
	const [isStarting, setIsStarting] = useState(false);
	const [sendUnavailable, setSendUnavailable] = useState(false);
	const [unavailableReason, setUnavailableReason] =
		useState<MicTestUnavailableReason | null>(null);
	// Known-closed voice gate warning: the return stays
	// audible while a live send would be silent (engine gate
	// applies only to send_live), so name that divergence.
	const [gateWarning, setGateWarning] = useState<string | null>(null);
	const [level, setLevel] = useState(0);
	const [peakLevel, setPeakLevel] = useState(0);
	const finalMonitorRef = useRef<FinalOutputMonitor | StandardMicTestMonitor | null>(null);
	const animationFrameRef = useRef<number | null>(null);
	const timeDomainDataRef = useRef<Float32Array<ArrayBuffer> | null>(null);
	const peakLevelRef = useRef(0);
	const isStartingRef = useRef(false);
	const testingRef = useRef(false);
	const displayVisibleRef = useRef(true);
	const attemptRef = useRef(0);
	const activeCaptureSignatureRef = useRef<string | null>(null);
	const micExplicitlyDenied = MediaPermission.microphoneExplicitlyDenied;
	const captureSignature = useMemo(
		() =>
			JSON.stringify({
				inputDeviceId: settings.inputDeviceId,
				outputDeviceId: settings.outputDeviceId,
				stereoMicrophone: settings.stereoMicrophone,
			}),
		[settings.inputDeviceId, settings.outputDeviceId, settings.stereoMicrophone],
	);
	const updateLevel = useCallback(() => {
		// Display only: while minimized/background the level rAF
		// stops; monitor audio continues.
		if (!displayVisibleRef.current) {
			animationFrameRef.current = null;
			return;
		}
		const analyser = finalMonitorRef.current?.analyser;
		if (!analyser || !timeDomainDataRef.current) {
			animationFrameRef.current = requestAnimationFrame(updateLevel);
			return;
		}
		analyser.getFloatTimeDomainData(timeDomainDataRef.current);
		let sumOfSquares = 0;
		for (let i = 0; i < timeDomainDataRef.current.length; i++) {
			const sample = timeDomainDataRef.current[i];
			sumOfSquares += sample * sample;
		}
		const rms = Math.sqrt(sumOfSquares / timeDomainDataRef.current.length);
		const MIN_DB = -60;
		const MAX_DB = 0;
		const db = 20 * Math.log10(Math.max(rms, 1e-10));
		const normalized = Math.max(0, Math.min(1, (db - MIN_DB) / (MAX_DB - MIN_DB)));
		const nextPeak = Math.max(normalized, Math.max(0, peakLevelRef.current - 0.006));
		peakLevelRef.current = nextPeak;
		setLevel(normalized);
		setPeakLevel(nextPeak);
		animationFrameRef.current = requestAnimationFrame(updateLevel);
	}, []);
	useEffect(
		() =>
			observeDocumentDynamicDisplay((visible) => {
				displayVisibleRef.current = visible;
				if (!visible) {
					if (animationFrameRef.current !== null) cancelAnimationFrame(animationFrameRef.current);
					animationFrameRef.current = null;
					return;
				}
				if (testingRef.current && animationFrameRef.current === null) updateLevel();
			}),
		[updateLevel],
	);
	const stop = useCallback(() => {
		attemptRef.current++;
		isStartingRef.current = false;
		setIsStarting(false);
		if (animationFrameRef.current !== null) {
			cancelAnimationFrame(animationFrameRef.current);
			animationFrameRef.current = null;
		}
		finalMonitorRef.current?.stop();
		finalMonitorRef.current = null;
		timeDomainDataRef.current = null;
		peakLevelRef.current = 0;
		testingRef.current = false;
		setIsTesting(false);
		setSendUnavailable(false);
		setUnavailableReason(null);
		setLevel(0);
		setPeakLevel(0);
	}, []);
	const startInternal = useCallback(async (explicitStart: boolean) => {
		if (isStartingRef.current) return;
		if (micExplicitlyDenied) {
			handleMediaPermissionBlocked('microphone');
			return;
		}
		stop();
		setSendUnavailable(false);
		setUnavailableReason(null);
		const attempt = ++attemptRef.current;
		const isCurrent = () => attempt === attemptRef.current;
		isStartingRef.current = true;
		setIsStarting(true);
		try {
			const nativeResult = await ensureMacPermission('microphone', {behavior: 'interactive'});
			if (!isCurrent()) return;
			switch (nativeResult) {
				case 'granted':
				case 'unsupported-platform':
					break;
				case 'denied':
					MediaPermission.markMicrophoneExplicitlyDenied();
					handleMediaPermissionBlocked('microphone');
					return;
				default: {
					const exhaustive: never = nativeResult;
					return exhaustive;
				}
			}
			if (VOICE_SEND_GATE >= 1) {
				await ensureFixedTrackInputVolumeMigrated().catch(() => null);
				await verifyStandardMicSync().catch(() => getStandardMicSyncState());
				if (!isCurrent()) return;
				if (getStandardMicSyncState().unresolved) {
					// Named distinctly from a ready-deadline expiry:
					// the input hop broke, not engine/PCM delivery.
					logger.warn('Mic test unavailable', {
						reason: 'mic-test-standard-input-unresolved',
						message: getStandardMicSyncState().message,
					});
					setUnavailableReason('mic-test-standard-input-unresolved');
					setSendUnavailable(true);
					return;
				}
			}
			let startFailureReason: MicTestUnavailableReason | null = null;
			const finalMonitor =
				VOICE_SEND_GATE <= 0
					? await startStandardMicTestMonitor({
							inputDeviceId: settings.inputDeviceId,
							outputDeviceId: settings.outputDeviceId,
							stereoMicrophone: settings.stereoMicrophone,
							outputGain: (await currentLocalPlaybackDeafened()) ? 0 : boostedVoiceVolumePercentToTrackVolume(settings.outputVolume),
							delaySeconds: MIC_TEST_MONITOR_DELAY_SECONDS,
						})
					: await startFinalOutputMonitor({
							explicitStart,
							outputGain: (await currentLocalPlaybackDeafened()) ? 0 : boostedVoiceVolumePercentToTrackVolume(settings.outputVolume),
							delaySeconds: MIC_TEST_MONITOR_DELAY_SECONDS,
							outputDeviceId: settings.outputDeviceId,
							// Post-ready stall (frames/context/render
							// stopped) shows Master unavailable;
							// recovery clears it. Testing continues
							// so recovery is possible without restart.
							onPlaybackState: (stalled, reason) => {
								if (!isCurrent()) return;
								setSendUnavailable(stalled);
								setUnavailableReason(
									stalled ? (reason as MicTestUnavailableReason) : null,
								);
							},
							onStartFailure: (reason) => {
								startFailureReason = reason;
							},
						});
			if (!isCurrent()) {
				finalMonitor?.stop();
				return;
			}
			if (finalMonitor == null || !(await finalMonitor.ready)) {
				const readyReason =
					(finalMonitor as FinalOutputMonitor | null)?.readyReason?.() ?? null;
				const hopCounters =
					(finalMonitor as FinalOutputMonitor | null)?.hopCounters?.() ?? null;
				finalMonitor?.stop();
				if (!isCurrent()) return;
				const reason: MicTestUnavailableReason =
					VOICE_SEND_GATE <= 0
						? 'mic-test-standard-input-unavailable'
						: (startFailureReason ??
							(readyReason === 'mic-test-ready-deadline-expired' ||
							readyReason === 'mic-test-stopped-before-ready' ||
							readyReason === 'mic-test-claim-consumer-disqualified'
								? readyReason
								: 'mic-test-monitor-start-failed'));
				logger.warn('Mic test unavailable', {reason, hopCounters});
				setUnavailableReason(reason);
				setSendUnavailable(true);
				return;
			}
			if (!isCurrent()) {
				finalMonitor.stop();
				return;
			}
			finalMonitorRef.current = finalMonitor;
			timeDomainDataRef.current = new Float32Array(finalMonitor.analyser.fftSize);
			testingRef.current = true;
			setIsTesting(true);
			activeCaptureSignatureRef.current = captureSignature;
			updateLevel();
		} catch (error) {
			if (!isCurrent()) return;
			logger.error('Error starting mic test', error);
			if (error instanceof Error && (error.name === 'NotAllowedError' || error.name === 'PermissionDeniedError')) {
				MediaPermission.markMicrophoneExplicitlyDenied();
				handleMediaPermissionBlocked('microphone');
			}
			stop();
			setUnavailableReason('mic-test-start-failed');
			setSendUnavailable(true);
		} finally {
			if (isCurrent()) {
				isStartingRef.current = false;
				setIsStarting(false);
			}
		}
	}, [captureSignature, settings, updateLevel, stop, micExplicitlyDenied]);
	useEffect(() => {
		const refresh = (): void => {
			const next = micTestGateClosedWording(getStudioVoiceGateKnownState().closedReasons);
			setGateWarning((prev) => (prev === next ? prev : next));
		};
		refresh();
		// Desired/ack subscriptions cover gate flips; the poll
		// covers known-ness-only changes (owner adoption after
		// reload, adopted-open PTT expiry) that flip nothing.
		// Unknown fields never warn (no reload false alarm).
		const offDesired = onStudioVoiceGateDesiredChange(refresh);
		const offAck = onStudioVoiceGateAckChange(refresh);
		const timer = window.setInterval(refresh, 500);
		return () => {
			offDesired();
			offAck();
			window.clearInterval(timer);
		};
	}, []);
	useEffect(() => {
		if (!isTesting) return;
		// Mic-test return follows standard output volume AND
		// speaker-mute (deafen), like every other local playback:
		// Fluxer self/server deafen and Discord Bot self/server
		// deafen all silence it. Deafen has no change event here,
		// so poll while testing.
		const applyGain = (): void => {
			void currentLocalPlaybackDeafened().then((deafened) => {
				if (finalMonitorRef.current) {
					finalMonitorRef.current.outputGain.gain.value = deafened
						? 0
						: boostedVoiceVolumePercentToTrackVolume(settings.outputVolume);
				}
			});
		};
		applyGain();
		const timer = window.setInterval(applyGain, 500);
		return () => window.clearInterval(timer);
	}, [isTesting, settings.outputVolume]);
	useEffect(() => {
		if (!isTesting) {
			activeCaptureSignatureRef.current = captureSignature;
			return;
		}
		if (activeCaptureSignatureRef.current === captureSignature) return;
		activeCaptureSignatureRef.current = captureSignature;
		// Automatic restart on capture change: not the
		// user's explicit mic-test start (C-2).
		void startInternal(false);
	}, [captureSignature, isTesting, startInternal]);
	useEffect(() => {
		return () => {
			stop();
		};
	}, [stop]);
	return {
		isTesting,
		isStarting,
		sendUnavailable,
		unavailableReason,
		gateWarning,
		level,
		peakLevel,
		monitorDelayMs: Math.round(MIC_TEST_MONITOR_DELAY_SECONDS * 1000),
		// Button start is the explicit user operation.
		start: () => startInternal(true),
		stop,
	};
};
