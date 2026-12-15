// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure device-selection model shared by the standard settings,
 * the voice menu and the mixer playback-output selector.
 *
 * Kept free of app imports (i18n descriptors, device manager,
 * platform code) so the option shaping and effective-id
 * resolution can be regression-tested directly; callers inject
 * the localized labels and the audio label formatter. The
 * device list itself arrives already shaped by
 * VoiceDeviceManager (default / communications rows folded),
 * so every surface shows the same rows in the same order.
 */

export type DeviceOptionKind = 'audioinput' | 'audiooutput' | 'videoinput';

export interface DeviceOption {
	value: string;
	label: string;
}

export interface DeviceLists {
	inputDevices: ReadonlyArray<MediaDeviceInfo>;
	outputDevices: ReadonlyArray<MediaDeviceInfo>;
	videoDevices: ReadonlyArray<MediaDeviceInfo>;
}

export interface DeviceOptionLabels {
	defaultLabel: string;
	cameraLabel: string;
	microphoneLabel: string;
	speakerLabel: string;
	/** Format one audio device label, using fallbackLabel when
	 * the OS reports no name for that device. */
	formatAudioLabel: (device: MediaDeviceInfo, fallbackLabel: string) => string;
}

/**
 * The device id a selector should show for a stored selection:
 * the stored id when it is still enumerated, otherwise the
 * first shaped row (the default route), or null when nothing
 * is enumerated (callers map that to the Default option).
 */
export function resolveEffectiveDeviceId(
	storedDeviceId: string,
	devices: ReadonlyArray<MediaDeviceInfo>,
): string | null {
	if (devices.length === 0) {
		return null;
	}
	const deviceExists = devices.some((d) => d.deviceId === storedDeviceId);
	if (deviceExists) {
		return storedDeviceId;
	}
	return devices[0].deviceId;
}

/**
 * Shared wording for a stored playback-output selection that is
 * no longer enumerated. Every surface (mixer selector, standard
 * settings, voice menu) shows this exact notice so the fallback
 * is explicit everywhere, never a silent rewrite to Default.
 */
export const STALE_OUTPUT_DEVICE_NOTICE = '選択した出力が未検出のため既定で再生中（選択は保持）';

/**
 * True when a stored selection names a specific device that the
 * current enumeration does not contain. The stored id is kept
 * (the device may reconnect); playback falls back to the default
 * route only as the effective sink. An empty enumeration counts
 * as not-detected too: it does not prove the device is gone
 * (permission / transient failure), but the selection is not
 * detected in it, so the selectors show the not-detected notice
 * and playback uses the default route until an enumeration
 * actually contains the device again. Treating an empty /
 * failed enumeration as "keep the stored sink" instead pinned
 * playback to a stale sink: the player fell back to the default
 * route at start yet recorded the stale id as requested, so
 * when the device reconnected the resolved id equalled the
 * requested id and nothing ever restarted onto it, while the
 * notice disappeared and the display claimed the stored device.
 * The default / communications routes are roles, not specific
 * devices, so neither counts as stale.
 */
export function isStoredDeviceIdStale(
	storedDeviceId: string,
	devices: ReadonlyArray<MediaDeviceInfo>,
): boolean {
	if (!storedDeviceId || storedDeviceId === 'default' || storedDeviceId === 'communications') {
		return false;
	}
	return !devices.some((d) => d.deviceId === storedDeviceId);
}

/**
 * The sink id playback should actually start on for a stored
 * selection ('' = default route, the browser setSinkId form).
 * A stale selection (specific device no longer enumerated)
 * resolves to the default route only as the effective sink:
 * the stored id itself is never rewritten, so the selectors
 * keep showing STALE_OUTPUT_DEVICE_NOTICE and the device takes
 * over again by itself when it reconnects. An empty / failed
 * enumeration is not-detected as well (see
 * isStoredDeviceIdStale): resolving to the stored id there
 * pinned the player to the stale sink and swallowed the later
 * reconnect, so the effective sink stays on the default route
 * until an enumeration contains the device. The default /
 * communications roles pass through unchanged (default in its
 * '' sink form).
 */
export function resolveEffectiveOutputSinkId(
	storedDeviceId: string,
	devices: ReadonlyArray<MediaDeviceInfo>,
): string {
	if (!storedDeviceId || storedDeviceId === 'default') {
		return '';
	}
	if (isStoredDeviceIdStale(storedDeviceId, devices)) {
		return '';
	}
	return storedDeviceId;
}

/**
 * True when a setSinkId failure means the sink device is gone
 * (unplugged between enumeration and start), as opposed to a
 * routing capability the browser does not offer. Only the
 * missing-device case may fall back to the default route;
 * anything else must stay explicit instead of silently
 * playing on the wrong device.
 */
export function isSinkDeviceMissingError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	if (error.name === 'NotFoundError') return true;
	return /not\s+found/i.test(error.message);
}

export function hasDeviceLabels(devices: ReadonlyArray<MediaDeviceInfo>): boolean {
	return devices.some((d) => d.label && d.label.trim().length > 0);
}

function devicesForKind(deviceLists: DeviceLists, kind: DeviceOptionKind): ReadonlyArray<MediaDeviceInfo> {
	switch (kind) {
		case 'audioinput':
			return deviceLists.inputDevices;
		case 'audiooutput':
			return deviceLists.outputDevices;
		case 'videoinput':
			return deviceLists.videoDevices;
	}
}

/**
 * Selector options for one device kind. With no devices, or
 * with every label empty (permission not granted yet), the
 * only honest option is the single Default row; otherwise the
 * shaped devices in order, each with its formatted label and
 * the per-kind fallback for a device the OS left unnamed.
 */
export function buildDeviceOptions(
	deviceLists: DeviceLists,
	kind: DeviceOptionKind,
	labels: DeviceOptionLabels,
): Array<DeviceOption> {
	const lockedFallback: Array<DeviceOption> = [{value: 'default', label: labels.defaultLabel}];
	const devices = devicesForKind(deviceLists, kind);
	if (devices.length === 0) {
		return lockedFallback;
	}
	if (kind === 'videoinput') {
		return devices.map((device) => ({
			value: device.deviceId,
			label: device.deviceId === 'default' ? labels.defaultLabel : device.label || labels.cameraLabel,
		}));
	}
	if (!hasDeviceLabels(devices)) {
		return lockedFallback;
	}
	const fallbackLabel = kind === 'audioinput' ? labels.microphoneLabel : labels.speakerLabel;
	return devices.map((device) => ({
		value: device.deviceId,
		label: labels.formatAudioLabel(device, fallbackLabel),
	}));
}
