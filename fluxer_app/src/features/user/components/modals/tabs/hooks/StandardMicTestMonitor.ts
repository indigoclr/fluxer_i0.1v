// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Gate 0 mic-test monitor: the standard input device itself,
 * matching the standard foundation send (AEC/NS/AGC off,
 * stereo only when the standard setting says so), delayed and
 * played to the selected standard output device. From Gate 1
 * the mic test returns to listening to Master OUT itself.
 */

export interface StandardMicTestMonitor {
	analyser: AnalyserNode;
	outputGain: GainNode;
	ready: Promise<boolean>;
	stop(): void;
}

export function buildStandardMicTestConstraints(options: {
	inputDeviceId?: string;
	stereoMicrophone?: boolean;
}): MediaTrackConstraints {
	const deviceId = options.inputDeviceId?.trim() ?? '';
	return {
		...(deviceId !== '' && deviceId !== 'default' ? {deviceId: {exact: deviceId}} : {}),
		echoCancellation: false,
		noiseSuppression: false,
		autoGainControl: false,
		...(options.stereoMicrophone === true ? {channelCount: {ideal: 2}} : {}),
	};
}

export async function startStandardMicTestMonitor(options: {
	inputDeviceId?: string;
	outputDeviceId?: string;
	stereoMicrophone?: boolean;
	outputGain: number;
	delaySeconds: number;
}): Promise<StandardMicTestMonitor | null> {
	let stream: MediaStream | null = null;
	let context: AudioContext | null = null;
	let element: HTMLAudioElement | null = null;
	let elementDestination: MediaStreamAudioDestinationNode | null = null;
	try {
		stream = await navigator.mediaDevices.getUserMedia({
			audio: buildStandardMicTestConstraints(options),
		});
		context = new AudioContext({latencyHint: 'interactive'});
		const source = context.createMediaStreamSource(stream);
		const analyser = context.createAnalyser();
		analyser.fftSize = 2048;
		analyser.smoothingTimeConstant = 0.2;
		const delay = context.createDelay(Math.max(1, options.delaySeconds + 0.25));
		delay.delayTime.value = options.delaySeconds;
		const gain = context.createGain();
		gain.gain.value = options.outputGain;
		source.connect(analyser);
		analyser.connect(delay);
		delay.connect(gain);

		const sinkId =
			options.outputDeviceId == null || options.outputDeviceId === 'default' ? '' : options.outputDeviceId;
		let routed = false;
		if (sinkId !== '') {
			const sinkable = context as AudioContext & {setSinkId?: (id: string) => Promise<void>};
			if (typeof sinkable.setSinkId === 'function') {
				try {
					await sinkable.setSinkId(sinkId);
					routed = true;
				} catch {
					routed = false;
				}
			}
			if (!routed) {
				elementDestination = context.createMediaStreamDestination();
				elementDestination.channelCount = 2;
				elementDestination.channelCountMode = 'explicit';
				elementDestination.channelInterpretation = 'speakers';
				element = new Audio();
				element.autoplay = true;
				element.muted = false;
				element.volume = 1;
				element.srcObject = elementDestination.stream;
				if (typeof element.setSinkId !== 'function') throw new Error('setSinkId unavailable');
				await element.setSinkId(sinkId);
				gain.connect(elementDestination);
				await element.play();
				routed = true;
			}
		}
		if (!routed) gain.connect(context.destination);
		if (context.state === 'suspended') await context.resume().catch(() => undefined);
		if (context.state !== 'running') throw new Error(`AudioContext not running (${context.state})`);
		if (stream.getAudioTracks().every((track) => track.readyState !== 'live')) {
			throw new Error('standard microphone track is not live');
		}

		let stopped = false;
		const activeStream = stream;
		const activeContext = context;
		return {
			analyser,
			outputGain: gain,
			ready: Promise.resolve(true),
			stop(): void {
				if (stopped) return;
				stopped = true;
				source.disconnect();
				analyser.disconnect();
				delay.disconnect();
				gain.disconnect();
				activeStream.getTracks().forEach((track) => track.stop());
				if (element != null) {
					element.pause();
					element.srcObject = null;
					element = null;
				}
				if (elementDestination != null) {
					elementDestination.disconnect();
					elementDestination.stream.getTracks().forEach((track) => track.stop());
					elementDestination = null;
				}
				void activeContext.close().catch(() => undefined);
			},
		};
	} catch {
		stream?.getTracks().forEach((track) => track.stop());
		if (element != null) {
			element.pause();
			element.srcObject = null;
		}
		if (elementDestination != null) {
			elementDestination.disconnect();
			elementDestination.stream.getTracks().forEach((track) => track.stop());
		}
		if (context != null) await context.close().catch(() => undefined);
		return null;
	}
}
