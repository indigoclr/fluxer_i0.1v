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
		setLevel(0);
		setPeakLevel(0);
	}, []);
	const start = useCallback(async () => {
		if (isStartingRef.current) return;
		if (micExplicitlyDenied) {
			handleMediaPermissionBlocked('microphone');
			return;
		}
		stop();
		setSendUnavailable(false);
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
					logger.warn('Mic test: standard input device unresolved; Master OUT unavailable');
					setSendUnavailable(true);
					return;
				}
			}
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
							outputGain: (await currentLocalPlaybackDeafened()) ? 0 : boostedVoiceVolumePercentToTrackVolume(settings.outputVolume),
							delaySeconds: MIC_TEST_MONITOR_DELAY_SECONDS,
							outputDeviceId: settings.outputDeviceId,
							// Post-ready stall (frames/context/render
							// stopped) shows Master unavailable;
							// recovery clears it. Testing continues
							// so recovery is possible without restart.
							onPlaybackState: (stalled) => {
								if (isCurrent()) setSendUnavailable(stalled);
							},
						});
			if (!isCurrent()) {
				finalMonitor?.stop();
				return;
			}
			if (finalMonitor == null || !(await finalMonitor.ready)) {
				finalMonitor?.stop();
				if (!isCurrent()) return;
				logger.warn(
					VOICE_SEND_GATE <= 0
						? 'Mic test: standard input unavailable'
						: 'Mic test: Master OUT unavailable (engine down or nothing routed to Master)',
				);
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
			setSendUnavailable(true);
		} finally {
			if (isCurrent()) {
				isStartingRef.current = false;
				setIsStarting(false);
			}
		}
	}, [captureSignature, settings, updateLevel, stop, micExplicitlyDenied]);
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
		void start();
	}, [captureSignature, isTesting, start]);
	useEffect(() => {
		return () => {
			stop();
		};
	}, [stop]);
	return {
		isTesting,
		isStarting,
		sendUnavailable,
		level,
		peakLevel,
		monitorDelayMs: Math.round(MIC_TEST_MONITOR_DELAY_SECONDS * 1000),
		start,
		stop,
	};
};
