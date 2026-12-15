// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Audio share designated output.
 *
 * Audio share means: share the designated output as a screen
 * share with no video (ScreenShareAudio track only). The
 * designated output is one app output (process loopback) or
 * one IF/TotalMix loopback input pair carrying a DAW output
 * (裁定). An output-device (render) loopback is never a
 * candidate: it cannot separate Fluxer's own playback, so it
 * is not shared at all (no attenuated resend). It is captured
 * directly and bypasses mixer routing, strip controls, the
 * master and PTT.
 */

export type AudioShareOutputGroup = 'capture' | 'render-loopback' | 'process-loopback';

/**
 * Published track name marker for the audio-only share. Peers
 * use it to present the ScreenShareAudio-only publication as a
 * screen-share tile despite no video track (and to tell it
 * apart from a real share's audio / extra studio tracks).
 */
export const AUDIO_SHARE_TRACK_NAME_PREFIX = '音声共有: ';
export const AUDIO_SHARE_TRACK_FALLBACK_NAME = 'オーディオ共有';

export function audioShareTrackName(outputName: string | null | undefined): string {
	const name = outputName?.trim() ?? '';
	return name === '' ? AUDIO_SHARE_TRACK_FALLBACK_NAME : `${AUDIO_SHARE_TRACK_NAME_PREFIX}${name}`;
}

export interface AudioSharePublicationLike {
	readonly source?: unknown;
	readonly trackName?: string | null;
	readonly isMuted?: boolean;
}

/**
 * Audio-only share presentation: share audio publication with
 * no screen-share video. Peers synthesize a placeholder
 * screen-share tile; a real video share wins.
 */
export function isAudioShareOnlyPublications(
	publications: Iterable<AudioSharePublicationLike>,
): boolean {
	let hasAudioShare = false;
	for (const publication of publications) {
		if (publication.source === 'screen_share' && publication.isMuted !== true) return false;
		if (
			publication.source === 'screen_share_audio' &&
			publication.isMuted !== true &&
			isAudioShareTrackName(publication.trackName)
		) {
			hasAudioShare = true;
		}
	}
	return hasAudioShare;
}

export function isAudioShareTrackName(trackName: string | null | undefined): boolean {
	return (
		trackName === AUDIO_SHARE_TRACK_FALLBACK_NAME ||
		(trackName?.startsWith(AUDIO_SHARE_TRACK_NAME_PREFIX) ?? false)
	);
}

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
	/** Endpoint channel count when enumeration reports it; capture
	 * candidates expand into one selectable pair per 2 channels. */
	channelCount?: number;
}

/** Normalize an IF channel-pair start: even, 0..62. */
export function normalizeChannelPairStart(value: unknown): number {
	const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : 0;
	return Math.min(62, Math.max(0, n - (n % 2)));
}

/**
 * Highest selectable pair start on this platform. Windows
 * WASAPI endpoints go to 64 channels (pair start 62); the
 * Linux Pulse/PipeWire capture caps a stream at 32 channels
 * (PA_CHANNELS_MAX), so pair starts above 30 are explicit
 * capture errors there. Display surfaces limit to this
 * instead of offering a pair that can only fail; a saved
 * value above the Linux limit is kept untouched (it is valid
 * on Windows) and the engine error names the limit.
 */
export function maxChannelPairStartForPlatform(platform: string | null | undefined): number {
	return platform === 'linux' ? 30 : 62;
}

const GROUP_INPUT_KIND_FALLBACK: Record<AudioShareOutputGroup, string> = {
	capture: 'hardware-loopback',
	'render-loopback': 'wasapi-loopback',
	'process-loopback': 'wasapi-process-loopback',
};

function parseCandidates(raw: unknown, group: AudioShareOutputGroup, maxPairStart = 62): Array<AudioShareOutputCandidate> {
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
		if (group === 'capture' && inputKind !== 'asio-loopback' && inputKind !== 'wasapi-loopback' && !(inputKind === 'hardware-loopback' && record.kind === 'wasapi-loopback')) continue;
		const channelCount =
			typeof record.channels === 'number' && Number.isFinite(record.channels)
				? Math.max(0, Math.floor(record.channels))
				: typeof record.channelCount === 'number' && Number.isFinite(record.channelCount)
					? Math.max(0, Math.floor(record.channelCount))
					: undefined;
		const base: AudioShareOutputCandidate = {
			id: record.id,
			group,
			inputKind,
			name: typeof record.name === 'string' && record.name !== '' ? record.name : record.id,
			deviceId: group === 'process-loopback' ? null : record.id,
			targetProcessId: typeof record.targetProcessId === 'number' ? record.targetProcessId : null,
			targetProcessName: typeof record.targetProcessName === 'string' ? record.targetProcessName : null,
			hearsExclusiveDaw: record.hearsExclusiveDaw === true,
			...(channelCount != null ? {channelCount} : {}),
		};
		if (group === 'capture' && channelCount != null && channelCount > 2) {
			// One selectable candidate per IF pair (1-2, 3-4, ...):
			// the pair rides in the candidate value and persists in
			// the selection, instead of pair 1-2 being assumed.
			for (let pair = 0; pair + 1 < channelCount && pair <= maxPairStart; pair += 2) {
				out.push({...base, channelPairStart: pair});
			}
		} else if (group === 'capture') {
			out.push({...base, channelPairStart: normalizeChannelPairStart(record.channelPairStart)});
		} else {
			out.push(base);
		}
	}
	return out;
}

/** Designated-output candidates from a listShareInputs payload.
 * `maxPairStart` is the platform pair limit (Linux 30, else 62;
 * see maxChannelPairStartForPlatform). */
export function audioShareOutputCandidates(raw: unknown, maxPairStart = 62): Array<AudioShareOutputCandidate> {
	if (raw == null || typeof raw !== 'object') return [];
	const lists = raw as Record<string, unknown>;
	// Render-loopback endpoints are deliberately not offered:
	// own playback cannot be separated from them (裁定).
	return [
		...parseCandidates(lists.processes, 'process-loopback', maxPairStart),
		...parseCandidates(lists.capture, 'capture', maxPairStart),
	];
}

/**
 * Canonical (group, inputKind) for a saved designated output.
 * Group wins when present; a group-only process save and a
 * capture-group legacy 'wasapi-loopback' must open as what
 * they are, never as render loopback.
 */
export function canonicalAudioShareOutputKind(input: {
	group?: unknown;
	inputKind?: unknown;
	targetProcessId?: unknown;
	name?: unknown;
	deviceName?: unknown;
}): {group: AudioShareOutputGroup; inputKind: string} {
	const group =
		input.group === 'capture' || input.group === 'render-loopback' || input.group === 'process-loopback'
			? input.group
			: null;
	const kind = typeof input.inputKind === 'string' && input.inputKind !== '' ? input.inputKind : null;
	const name = `${typeof input.deviceName === 'string' ? input.deviceName : ''} ${typeof input.name === 'string' ? input.name : ''}`.toLowerCase();
	const captureNameHint =
		name.includes('loopback') || name.includes('stereo mix') || name.includes('totalmix') ||
		name.includes('ステレオ ミキサー') || name.includes('what u hear');
	if (group === 'process-loopback' || kind === 'wasapi-process-loopback' ||
		(group == null && kind == null && typeof input.targetProcessId === 'number')) {
		return {group: 'process-loopback', inputKind: 'wasapi-process-loopback'};
	}
	if (group === 'render-loopback') return {group, inputKind: 'wasapi-loopback'};
	if (group === 'capture') {
		return {group, inputKind: kind === 'asio-loopback' ? kind : 'hardware-loopback'};
	}
	if (kind === 'wasapi-loopback') {
		return captureNameHint
			? {group: 'capture', inputKind: 'hardware-loopback'}
			: {group: 'render-loopback', inputKind: 'wasapi-loopback'};
	}
	return {group: 'capture', inputKind: kind ?? GROUP_INPUT_KIND_FALLBACK.capture};
}

export function parseAudioShareOutput(raw: unknown): AudioShareOutputSelection | null {
	if (raw == null || typeof raw !== 'object') return null;
	const record = raw as Record<string, unknown>;
	if (typeof record.id !== 'string' || record.id === '') return null;
	const {group, inputKind} = canonicalAudioShareOutputKind(record);
	return {
		id: record.id,
		group,
		inputKind,
		name: typeof record.name === 'string' && record.name !== '' ? record.name : record.id,
		deviceId: typeof record.deviceId === 'string' ? record.deviceId : null,
		targetProcessId: typeof record.targetProcessId === 'number' ? record.targetProcessId : null,
		targetProcessName: typeof record.targetProcessName === 'string' ? record.targetProcessName : null,
		...(typeof record.channelPairStart === 'number' && Number.isFinite(record.channelPairStart)
			? {channelPairStart: normalizeChannelPairStart(record.channelPairStart)}
			: {}),
	};
}

/** Why a saved render-loopback designation cannot be shared. */
export const AUDIO_SHARE_RENDER_LOOPBACK_REASON =
	'出力デバイスの直接共有はできません（自再生音を分離できないため）。アプリ出力かIFループバック入力ペアを選び直してください';

/**
 * Whether a designation may actually be shared. A saved
 * render-loopback selection (from before the 裁定) parses so
 * the UI can show the reason, but it is treated as
 * undesignated: it never starts a silent/attenuated share.
 */
export function isAudioShareOutputShareable(
	selection: AudioShareOutputSelection | null | undefined,
): selection is AudioShareOutputSelection {
	return selection != null && selection.group !== 'render-loopback';
}

export function audioShareOutputValue(selection: AudioShareOutputSelection | null): string {
	if (selection == null) return '';
	// Capture identity includes the IF pair: pair 3-4 of one
	// endpoint is a different designation from pair 1-2.
	return selection.group === 'capture'
		? `${selection.group}:${selection.id}@${normalizeChannelPairStart(selection.channelPairStart)}`
		: `${selection.group}:${selection.id}`;
}

/** Candidate option label, with the pair when the endpoint has more. */
export function audioShareCandidateLabel(candidate: AudioShareOutputCandidate): string {
	const pair = candidate.group === 'capture' ? normalizeChannelPairStart(candidate.channelPairStart) : null;
	const pairLabel =
		pair != null && (candidate.channelCount ?? 0) > 2 ? `（Ch ${pair + 1}-${pair + 2}）` : '';
	return `${candidate.name}${pairLabel}${candidate.hearsExclusiveDaw ? ' ★' : ''}`;
}

export function toAudioShareOutputSelection(
	candidate: AudioShareOutputCandidate,
): AudioShareOutputSelection {
	const {hearsExclusiveDaw: _hearsExclusiveDaw, channelCount: _channelCount, ...selection} = candidate;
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
	return (
		settings?.audioShareEnabled === true &&
		isAudioShareOutputShareable(parseAudioShareOutput(settings.audioShareOutput))
	);
}

export const AUDIO_SHARE_OUTPUT_GROUPS: ReadonlyArray<readonly [AudioShareOutputGroup, string]> = [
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
	const parsed = parseAudioShareOutput(settings?.audioShareOutput);
	// A saved render-loopback designation is undesignated here:
	// region audio never rides it, silently or attenuated.
	const designated = isAudioShareOutputShareable(parsed) ? parsed : null;
	const want = armed ?? audioShareIsActive(settings);
	return {
		audioShareEnabled: want && designated != null,
		designated,
		includeDisplayAudio: false,
	};
}
