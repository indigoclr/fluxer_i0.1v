// SPDX-License-Identifier: AGPL-3.0-or-later

import type {DawShareConfig, DawShareInputKind} from '@electron/studio/Types';

/**
 * DAW Share input selection.
 *
 * DAW Master/Bus audio reaches us through the OS or the audio
 * driver, never by inserting DAW into the voice mic path and never
 * by assuming one capture method works everywhere:
 *
 * - Windows: WASAPI loopback only hears shared-mode rendering. DAW
 *   on an exclusive ASIO driver is inaudible to it; the ASIO driver's own
 *   loopback input channels (when it offers them) or a hardware
 *   loopback are the working routes. Fluxer only ever opens shared-mode
 *   streams: it never takes the device exclusively from a running DAW
 *   and never changes the DAW's sample rate.
 * - macOS: ScreenCaptureKit can capture an app's audio on supported OS
 *   versions with screen-recording permission. CoreAudio alone does not
 *   loop back another app; otherwise use a hardware loopback.
 * - Linux: PipeWire sink monitors or JACK ports.
 *
 * A VST3 "DAW send" plugin is an optional extra for VST3 hosts.
 * Hosting the same plug-in in Fluxer while the DAW runs it can consume
 * an extra licence seat; scanning only runs on explicit user action so
 * it never competes with DAW work uninvited.
 */

export interface DawShareInputOption {
	readonly kind: DawShareInputKind;
	readonly label: string;
	readonly platforms: ReadonlyArray<NodeJS.Platform>;
	/** True when this route can hear an exclusive-mode DAW output. */
	readonly hearsExclusiveDaw: boolean;
	readonly note: string;
}

export const DAW_SHARE_INPUT_OPTIONS: ReadonlyArray<DawShareInputOption> = Object.freeze([
	{
		kind: 'asio-loopback',
		label: 'ASIO driver loopback input',
		platforms: ['win32'],
		hearsExclusiveDaw: true,
		note: 'First choice on Windows when the interface driver exposes loopback input channels. Multi-client behaviour depends on the driver.',
	},
	{
		kind: 'wasapi-loopback',
		label: 'WASAPI loopback (shared mode)',
		platforms: ['win32'],
		hearsExclusiveDaw: false,
		note: 'Hears shared-mode Windows audio only. It cannot hear DAW running on an exclusive ASIO driver.',
	},
	{
		kind: 'screen-capture-kit',
		label: 'ScreenCaptureKit app audio',
		platforms: ['darwin'],
		hearsExclusiveDaw: true,
		note: 'Captures the DAW app audio on supported macOS versions; needs screen-recording permission.',
	},
	{
		kind: 'pipewire-monitor',
		label: 'PipeWire sink monitor',
		platforms: ['linux'],
		hearsExclusiveDaw: true,
		note: 'Capture the DAW output node monitor in the PipeWire graph. No virtual device is installed.',
	},
	{
		kind: 'jack',
		label: 'JACK port connection',
		platforms: ['linux'],
		hearsExclusiveDaw: true,
		note: 'Connect the DAW output ports to the Fluxer input ports.',
	},
	{
		kind: 'hardware-loopback',
		label: 'Hardware loopback',
		platforms: ['win32', 'darwin', 'linux'],
		hearsExclusiveDaw: true,
		note: 'Cable or interface loopback from an output pair back into an input pair.',
	},
	{
		kind: 'daw-send-plugin',
		label: 'DAW send plugin (VST3 hosts only)',
		platforms: ['win32', 'darwin', 'linux'],
		hearsExclusiveDaw: true,
		note: 'Optional extra for VST3-capable DAWs. Note: running the same plug-in in Fluxer and the DAW at once can consume an extra licence seat.',
	},
]);

export function dawShareOptionsForPlatform(platform: NodeJS.Platform): Array<DawShareInputOption> {
	return DAW_SHARE_INPUT_OPTIONS.filter((option) => option.platforms.includes(platform));
}

/** Recommended first choice per platform, before user configuration. */
export function defaultDawShareInputKind(platform: NodeJS.Platform): DawShareInputKind {
	switch (platform) {
		case 'win32':
			return 'asio-loopback';
		case 'darwin':
			return 'screen-capture-kit';
		default:
			return 'pipewire-monitor';
	}
}

export interface DawShareConfigProblem {
	readonly message: string;
}

export function validateDawShareConfig(
	config: DawShareConfig,
	platform: NodeJS.Platform,
): Array<DawShareConfigProblem> {
	const problems: Array<DawShareConfigProblem> = [];
	const option = DAW_SHARE_INPUT_OPTIONS.find((candidate) => candidate.kind === config.inputKind);
	if (option == null || !option.platforms.includes(platform)) {
		problems.push({message: `Input kind ${config.inputKind} is not available on ${platform}`});
	}
	if (config.channelPair[0] === config.channelPair[1]) {
		problems.push({message: 'DAW Share needs two different channels for stereo; the same channel twice is mono'});
	}
	if (config.channelPair.some((channel) => channel < 0 || channel > 63)) {
		problems.push({message: 'DAW Share channel numbers must be between 0 and 63'});
	}
	return problems;
}
