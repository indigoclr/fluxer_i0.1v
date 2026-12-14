// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Audio share designated output.
 *
 * Audio share means: share the designated output as a screen
 * share with no video (ScreenShareAudio track only). The
 * designated output is one output-device loopback, one app
 * output (process loopback), or one IF loopback input pair
 * carrying a DAW output. It is captured directly and bypasses
 * mixer routing, strip controls, the master and PTT.
 */

export type AudioShareOutputGroup = 'capture' | 'render-loopback' | 'process-loopback';

export interface AudioShareOutputSelection {
	id: string;
	group: AudioShareOutputGroup;
	inputKind: string;
	name: string;
	deviceId: string | null;
	targetProcessId: number | null;
	targetProcessName: string | null;
	/** IF loopback pair start; absent = pair 1-2. */
	channelPairStart?: number;
}

export interface AudioShareOutputCandidate extends AudioShareOutputSelection {
	hearsExclusiveDaw: boolean;
}

const GROUP_INPUT_KIND_FALLBACK: Record<AudioShareOutputGroup, string> = {
	capture: 'hardware-loopback',
	'render-loopback': 'wasapi-loopback',
	'process-loopback': 'wasapi-process-loopback',
};

function parseCandidates(raw: unknown, group: AudioShareOutputGroup): Array<AudioShareOutputCandidate> {
	if (!Array.isArray(raw)) return [];
	const out: Array<AudioShareOutputCandidate> = [];
	for (const entry of raw) {
		if (entry == null || typeof entry !== 'object') continue;
		const record = entry as Record<string, unknown>;
		if (typeof record.id !== 'string' || record.id === '') continue;
		const inputKind =
			typeof record.inputKind === 'string' && record.inputKind !== ''
				? record.inputKind
				: GROUP_INPUT_KIND_FALLBACK[group];
		// Capture endpoints are only designated outputs when they
		// carry an output back in (IF loopback pair / stereo-mix
		// style loopback); plain mic/line inputs are not outputs.
		if (group === 'capture' && inputKind !== 'asio-loopback' && inputKind !== 'wasapi-loopback') continue;
		out.push({
			id: record.id,
			group,
			inputKind,
			name: typeof record.name === 'string' && record.name !== '' ? record.name : record.id,
			deviceId: group === 'process-loopback' ? null : record.id,
			targetProcessId: typeof record.targetProcessId === 'number' ? record.targetProcessId : null,
			targetProcessName: typeof record.targetProcessName === 'string' ? record.targetProcessName : null,
			hearsExclusiveDaw: record.hearsExclusiveDaw === true,
		});
	}
	return out;
}

/** Designated-output candidates from a listShareInputs payload. */
export function audioShareOutputCandidates(raw: unknown): Array<AudioShareOutputCandidate> {
	if (raw == null || typeof raw !== 'object') return [];
	const lists = raw as Record<string, unknown>;
	return [
		...parseCandidates(lists.render, 'render-loopback'),
		...parseCandidates(lists.processes, 'process-loopback'),
		...parseCandidates(lists.capture, 'capture'),
	];
}

export function parseAudioShareOutput(raw: unknown): AudioShareOutputSelection | null {
	if (raw == null || typeof raw !== 'object') return null;
	const record = raw as Record<string, unknown>;
	if (typeof record.id !== 'string' || record.id === '') return null;
	const group: AudioShareOutputGroup =
		record.group === 'render-loopback' || record.group === 'process-loopback' ? record.group : 'capture';
	return {
		id: record.id,
		group,
		inputKind:
			typeof record.inputKind === 'string' && record.inputKind !== ''
				? record.inputKind
				: GROUP_INPUT_KIND_FALLBACK[group],
		name: typeof record.name === 'string' && record.name !== '' ? record.name : record.id,
		deviceId: typeof record.deviceId === 'string' ? record.deviceId : null,
		targetProcessId: typeof record.targetProcessId === 'number' ? record.targetProcessId : null,
		targetProcessName: typeof record.targetProcessName === 'string' ? record.targetProcessName : null,
		...(typeof record.channelPairStart === 'number' && Number.isFinite(record.channelPairStart)
			? {channelPairStart: Math.min(62, Math.max(0, Math.floor(record.channelPairStart)))}
			: {}),
	};
}

export function audioShareOutputValue(selection: AudioShareOutputSelection | null): string {
	return selection == null ? '' : `${selection.group}:${selection.id}`;
}

export function toAudioShareOutputSelection(
	candidate: AudioShareOutputCandidate,
): AudioShareOutputSelection {
	const {hearsExclusiveDaw: _hearsExclusiveDaw, ...selection} = candidate;
	return selection;
}

export interface AudioShareSettingsState {
	audioShareEnabled?: unknown;
	audioShareOutput?: unknown;
}

/**
 * The single shared audio-share state: enabled in the profile
 * AND an output designated. Enabled without a designation never
 * publishes a silent track, on either surface.
 */
export function audioShareIsActive(settings: AudioShareSettingsState | null | undefined): boolean {
	return settings?.audioShareEnabled === true && parseAudioShareOutput(settings.audioShareOutput) != null;
}

export const AUDIO_SHARE_OUTPUT_GROUPS: ReadonlyArray<readonly [AudioShareOutputGroup, string]> = [
	['render-loopback', '出力デバイス'],
	['process-loopback', 'アプリ出力'],
	['capture', 'IFループバック入力'],
];

export interface RegionShareAudioPlan {
	/** Direct-share state to write when the region share starts. */
	audioShareEnabled: boolean;
	/** Chosen app/output source, or null when none is designated. */
	designated: AudioShareOutputSelection | null;
	/**
	 * The cropped display capture itself never carries audio:
	 * region audio rides only the direct designated-output path
	 * (bus 2), so the same app/output can never arrive twice
	 * (display/system audio + direct share, or direct + master).
	 */
	includeDisplayAudio: false;
}

/**
 * Region-share audio plan. The source is the same designated
 * output the audio-only share and the mixer header edit (one
 * state, no region-only copy): choosing an app output in the
 * region section arms it, and starting the region share enables
 * the direct share path for exactly that source. `armed` is the
 * region section's toggle; null/undefined follows the current
 * direct-share state, so an already-running audio share keeps
 * sounding with the region video and an idle one stays off
 * until the user selects/arms a source.
 */
export function planRegionShareAudio(
	settings: AudioShareSettingsState | null | undefined,
	armed: boolean | null | undefined,
): RegionShareAudioPlan {
	const designated = parseAudioShareOutput(settings?.audioShareOutput);
	const want = armed ?? audioShareIsActive(settings);
	return {
		audioShareEnabled: want && designated != null,
		designated,
		includeDisplayAudio: false,
	};
}
