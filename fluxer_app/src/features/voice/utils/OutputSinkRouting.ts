// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Effective playback-sink resolution and routing shared by
 * Discord receive / Monitor (StudioLocalMonitor), the mic-test
 * return and every other local playback that must follow the
 * standard playback output.
 *
 * The stored selection is never rewritten here. When it names
 * a device the current enumeration no longer contains, the
 * effective sink is the default route (''), matching the
 * selectors' STALE_OUTPUT_DEVICE_NOTICE wording; when the
 * device reconnects, resolving again yields the stored id, so
 * callers that re-resolve (poll / restart) re-apply it without
 * the user reselecting. A sink that vanishes between
 * enumeration and start (setSinkId NotFoundError) likewise
 * falls back to the default route instead of starting silent
 * or failing the whole player. Any other routing failure
 * stays explicit: playing on the wrong device silently is
 * worse than not claiming the selected device.
 */

import {isSinkDeviceMissingError, resolveEffectiveOutputSinkId} from '@app/features/voice/utils/DeviceOptionModel';

/**
 * Effective sink for a stored output selection, resolved
 * against the current enumeration. Uses the device manager's
 * cached state (kept current by its devicechange listener)
 * and only enumerates when nothing is known yet, so polling
 * callers do not re-enumerate. A failed or empty enumeration
 * resolves a specific stored selection to the default route
 * (not-detected; selection preserved, selectors show
 * STALE_OUTPUT_DEVICE_NOTICE): returning the stored id there
 * pinned the player to a possibly stale sink — start fell
 * back to the default route while the requested id stayed the
 * stale one, so a later reconnect resolved to that same id
 * and never restarted onto the device. Resolving to '' while
 * undetected makes the reconnect a visible change again.
 */
let lastEmptyEnumerationAtMs = 0;

export async function resolveStoredOutputSinkId(storedDeviceId: string): Promise<string> {
	if (!storedDeviceId || storedDeviceId === 'default') return '';
	try {
		const {voiceDeviceManager} = await import('@app/features/voice/utils/VoiceDeviceManager');
		let {outputDevices} = voiceDeviceManager.getState();
		// Polling callers (250 ms) must not re-enumerate against
		// a legitimately empty output list; devicechange keeps
		// the cached state current once devices exist.
		if (outputDevices.length === 0 && Date.now() - lastEmptyEnumerationAtMs >= 2000) {
			lastEmptyEnumerationAtMs = Date.now();
			outputDevices = (await voiceDeviceManager.ensureDevices({requestPermissions: false})).outputDevices;
		}
		return resolveEffectiveOutputSinkId(storedDeviceId, outputDevices);
	} catch {
		// Enumeration outright failed: the stored device is
		// not detected, so the effective sink is the default
		// route (selection preserved). Never hand back the
		// stored id as if it were enumerated — that is the
		// stale-sink pinning described above. A later poll /
		// devicechange re-resolves and re-applies the stored
		// device once enumeration contains it again.
		return storedDeviceId === 'communications' ? storedDeviceId : '';
	}
}

export interface RoutedOutputSink {
	/** Sink actually in effect ('' = default route). Differs
	 * from the requested sink only after a missing-device
	 * fallback to the default route. */
	effectiveSinkId: string;
	element: HTMLAudioElement | null;
	elementDestination: MediaStreamAudioDestinationNode | null;
}

/**
 * Connect `source` to the requested sink: AudioContext
 * setSinkId when offered, otherwise a media-element route,
 * otherwise ('' sink) the context destination. A
 * missing-device failure on either route falls back to the
 * default route and reports effectiveSinkId ''; the stored
 * selection is untouched. Throws when a specific device was
 * requested but no routing mechanism exists or routing fails
 * for a non-missing reason, so callers surface the failure
 * instead of silently playing elsewhere.
 */
export async function routeOutputToSink(options: {
	context: AudioContext;
	source: AudioNode;
	sinkId: string;
}): Promise<RoutedOutputSink> {
	const {context, source, sinkId} = options;
	if (sinkId === '') {
		source.connect(context.destination);
		return {effectiveSinkId: '', element: null, elementDestination: null};
	}
	const sinkable = context as AudioContext & {setSinkId?: (id: string) => Promise<void>};
	if (typeof sinkable.setSinkId === 'function') {
		try {
			await sinkable.setSinkId(sinkId);
			source.connect(context.destination);
			return {effectiveSinkId: sinkId, element: null, elementDestination: null};
		} catch (error) {
			if (isSinkDeviceMissingError(error)) {
				// Vanished between enumeration and start: the
				// fresh context destination is still the default
				// route, so play there (selection preserved).
				source.connect(context.destination);
				return {effectiveSinkId: '', element: null, elementDestination: null};
			}
			// Non-missing failure: try the media-element route
			// before giving up, as the players did before.
		}
	}
	const elementDestination = context.createMediaStreamDestination();
	elementDestination.channelCount = 2;
	elementDestination.channelCountMode = 'explicit';
	elementDestination.channelInterpretation = 'speakers';
	const element = new Audio();
	element.autoplay = true;
	element.muted = false;
	element.volume = 1;
	element.srcObject = elementDestination.stream;
	try {
		if (typeof element.setSinkId !== 'function') throw new Error('setSinkId unavailable');
		await element.setSinkId(sinkId);
		source.connect(elementDestination);
		await element.play();
		return {effectiveSinkId: sinkId, element, elementDestination};
	} catch (error) {
		element.pause();
		element.srcObject = null;
		elementDestination.stream.getTracks().forEach((track) => track.stop());
		if (isSinkDeviceMissingError(error)) {
			source.connect(context.destination);
			return {effectiveSinkId: '', element: null, elementDestination: null};
		}
		throw error;
	}
}
