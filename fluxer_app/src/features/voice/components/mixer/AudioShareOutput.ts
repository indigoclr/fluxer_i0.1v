// SPDX-License-Identifier: AGPL-3.0-or-later

import {isStudioBridgeTrack} from '@app/features/voice/studio/StudioBridgeTracks';

/**
 * Audio share designated output.
 *
 * Audio share means: share the designated output as a screen
 * share whose picture is a black placeholder video track
 * (ScreenShare source, ~0 fps) beside the ScreenShareAudio
 * track, so peers that require a ScreenShare video
 * publication to present/watch a stream show the card. The
 * designated output is one app output (process loopback), one
 * IF/TotalMix loopback input pair carrying a DAW output, or one
 * output device (render loopback, 2026-12-16). A Stereo Mix
 * style capture endpoint mirrors a render device's whole mix,
 * own playback included, and which render device it mirrors
 * cannot be proven from the designation, so it is never
 * shareable as a direct share (named block, no attenuated
 * resend); it stays usable as a mixer additional input. An
 * output device is selectable, but it is shareable only when
 * separation from Fluxer's own playback is proven: playback follows the default
 * route AND the designated endpoint is enumerated as not the
 * default render endpoint. Otherwise it is stopped with the
 * reason shown (no attenuated resend of own playback). It is
 * captured directly and bypasses mixer routing, strip controls,
 * the master and PTT.
 */

export type AudioShareOutputGroup = 'capture' | 'render-loopback' | 'process-loopback';

/**
 * Published track name marker for the audio share. Both the
 * ScreenShareAudio track and its black placeholder
 * ScreenShare video track publish under this name; peers use
 * it to tell the placeholder video apart from a real share's
 * video (real video wins, never a duplicate card) and the
 * share audio apart from a real share's audio.
 */
export const AUDIO_SHARE_TRACK_NAME_PREFIX = '音声共有: ';
export const AUDIO_SHARE_TRACK_FALLBACK_NAME = 'オーディオ共有';

export function audioShareTrackName(outputName: string | null | undefined): string {
	const name = outputName?.trim() ?? '';
	return name === '' ? AUDIO_SHARE_TRACK_FALLBACK_NAME : `${AUDIO_SHARE_TRACK_NAME_PREFIX}${name}`;
}

/**
 * Black placeholder picture size. Deliberately NOT a standard
 * capture size (320x180): the dimensions are the structural
 * peer-side signal that separates the placeholder from a real
 * share when the marker track name does not survive the
 * publish path verbatim. Peer judgment must never hinge on
 * the marker name alone.
 */
export const AUDIO_SHARE_PLACEHOLDER_WIDTH = 320;
export const AUDIO_SHARE_PLACEHOLDER_HEIGHT = 182;

export interface AudioSharePublicationLike {
	readonly source?: unknown;
	readonly trackName?: string | null;
	readonly trackSid?: string | null;
	readonly isMuted?: boolean;
	/** Published video dimensions (LiveKit TrackInfo), when
	 * the peer's publication carries them. */
	readonly dimensions?: {readonly width?: number; readonly height?: number} | null;
	/** Local track identity, when the publication carries one:
	 * bridge ownership is the authoritative local evidence. */
	readonly track?: {readonly mediaStreamTrack?: MediaStreamTrack | null} | null;
	readonly videoTrack?: {readonly mediaStreamTrack?: MediaStreamTrack | null} | null;
}

/** Source spellings peers may observe for the same LiveKit
 * sources (proto enum names, camelCase, legacy labels). The
 * presentation decision must not hinge on one exact string. */
const SCREEN_SHARE_VIDEO_SOURCES: ReadonlySet<unknown> = new Set(['screen_share', 'screenshare']);
const SCREEN_SHARE_AUDIO_SOURCES: ReadonlySet<unknown> = new Set([
	'screen_share_audio',
	'screenshareAudio',
	'screenshare_audio',
	'screen_audio',
	'system_audio',
]);

export function isScreenShareVideoSource(source: unknown): boolean {
	return SCREEN_SHARE_VIDEO_SOURCES.has(source);
}

export function isScreenShareAudioSource(source: unknown): boolean {
	return SCREEN_SHARE_AUDIO_SOURCES.has(source);
}

export function isAudioShareTrackName(trackName: string | null | undefined): boolean {
	return (
		trackName === AUDIO_SHARE_TRACK_FALLBACK_NAME ||
		(trackName?.startsWith(AUDIO_SHARE_TRACK_NAME_PREFIX) ?? false)
	);
}

/** Placeholder dimensions exactly as published (structural
 * signal, independent of the marker name). */
export function hasAudioSharePlaceholderDimensions(
	publication: AudioSharePublicationLike | null | undefined,
): boolean {
	return (
		publication?.dimensions?.width === AUDIO_SHARE_PLACEHOLDER_WIDTH &&
		publication.dimensions.height === AUDIO_SHARE_PLACEHOLDER_HEIGHT
	);
}

/**
 * THE single real-screen-share definition (06 audit,
 * 2026-12-18: at least seven spellings had drifted apart —
 * bridge-ownership only, marker name only because dimensions
 * were stripped before judging, name-or-dimensions, name-or-
 * dimensions-or-legacy-pairing, muted counted, muted not
 * counted, raw LiveKit flag). Every real-share active /
 * actual / enabled / presenting decision reads this
 * classifier; no consumer re-derives it from source, track
 * name, dimensions or bridge ownership on its own. Source
 * spellings here ('screen_share' | 'screenshare') are exactly
 * the set asVoiceTrackSource normalizes to ScreenShare.
 *
 * A ScreenShare video publication is the audio share's black
 * placeholder — never a real share — when:
 *  - its local track is studio-bridge owned (authoritative;
 *    the bridge registers the placeholder before publishing), or
 *  - peer evidence says so: the marker track name, OR the
 *    distinctive 320x182 published dimensions, OR (legacy
 *    320x180 publishers whose video name was rewritten)
 *    placeholder size beside a marker-named share audio.
 * Locality is evidence availability, not a second definition:
 * for a LOCAL publication whose track is present and not
 * bridge owned, ownership decides and name/dimensions must
 * not veto it (a real 320x182 region share, or a window
 * titled like the marker, stays real and stoppable); a local
 * publication with no track left (unpublish event) falls back
 * to the peer evidence. Peers have no ownership, so peer
 * evidence is all there is.
 *
 * Muted is the one genuine use difference, named at every
 * call site, never defaulted: 'any' = the share exists /
 * occupies the source (enabled, active, controls, cleanup,
 * suppression, restore — raw LiveKit semantics minus the
 * placeholder); 'live-only' = presenting a picture now
 * (audio-share card priority, PiP). Subscription, card and
 * stats plumbing that deliberately carries the placeholder
 * as a stream is not a real-share decision and does not
 * read this.
 */
export type ScreenShareLocality = 'local' | 'peer';

export interface RealScreenShareVideoOptions {
	readonly muted: 'any' | 'live-only';
	readonly locality?: ScreenShareLocality;
}

function publicationMediaStreamTrack(
	publication: AudioSharePublicationLike,
): MediaStreamTrack | null {
	return publication.track?.mediaStreamTrack ?? publication.videoTrack?.mediaStreamTrack ?? null;
}

/** The black placeholder video publication of an audio share,
 * judged alone (see the single definition above; the legacy
 * marker-audio pairing needs the participant's publications,
 * so it lives in classifyScreenShareVideoPublications). */
export function isAudioSharePlaceholderVideoPublication(
	publication: AudioSharePublicationLike | null | undefined,
	options?: {readonly locality?: ScreenShareLocality},
): boolean {
	if (publication == null || !isScreenShareVideoSource(publication.source)) return false;
	const mediaStreamTrack = publicationMediaStreamTrack(publication);
	if (isStudioBridgeTrack(mediaStreamTrack)) return true;
	if (options?.locality === 'local' && mediaStreamTrack != null) return false;
	return isAudioShareTrackName(publication.trackName) || hasAudioSharePlaceholderDimensions(publication);
}

/** Split one participant's ScreenShare video publications
 * into real and audio-share placeholder, with the legacy
 * marker-audio pairing in scope. Muted publications are
 * classified, not dropped; muted policy is the caller's
 * named choice in realScreenShareVideoPublications. */
export function classifyScreenShareVideoPublications<T extends AudioSharePublicationLike>(
	publications: Iterable<T>,
	options?: {readonly locality?: ScreenShareLocality},
): {real: Array<T>; placeholder: Array<T>} {
	const list = [...publications];
	let liveAudio: T | null = null;
	let mutedAudio: T | null = null;
	for (const publication of list) {
		if (!isScreenShareAudioSource(publication.source)) continue;
		if (publication.isMuted === true) mutedAudio ??= publication;
		else liveAudio ??= publication;
	}
	const audioMarkerPaired =
		options?.locality !== 'local' &&
		((liveAudio != null && isAudioShareTrackName(liveAudio.trackName)) ||
			(mutedAudio != null && isAudioShareTrackName(mutedAudio.trackName)));
	const real: Array<T> = [];
	const placeholder: Array<T> = [];
	for (const publication of list) {
		if (!isScreenShareVideoSource(publication.source)) continue;
		const placeholderSized =
			(publication.dimensions?.width ?? Number.POSITIVE_INFINITY) <= AUDIO_SHARE_PLACEHOLDER_WIDTH &&
			(publication.dimensions?.height ?? Number.POSITIVE_INFINITY) <= AUDIO_SHARE_PLACEHOLDER_HEIGHT;
		if (
			isAudioSharePlaceholderVideoPublication(publication, options) ||
			(audioMarkerPaired && placeholderSized)
		) {
			placeholder.push(publication);
		} else {
			real.push(publication);
		}
	}
	return {real, placeholder};
}

export function realScreenShareVideoPublications<T extends AudioSharePublicationLike>(
	publications: Iterable<T>,
	options: RealScreenShareVideoOptions,
): Array<T> {
	const {real} = classifyScreenShareVideoPublications(publications, options);
	return options.muted === 'any' ? real : real.filter((publication) => publication.isMuted !== true);
}

export function hasRealScreenShareVideoPublication(
	publications: Iterable<AudioSharePublicationLike>,
	options: RealScreenShareVideoOptions,
): boolean {
	return realScreenShareVideoPublications(publications, options).length > 0;
}


export interface AudioSharePresentation {
	/** ScreenShareAudio publication of the share, or null
	 * while only the placeholder video has published (audio
	 * still PCM-gated on the sender: the card/black picture
	 * must already show, the sound follows). */
	readonly audio: AudioSharePublicationLike | null;
	/** True only while the share audio itself is live
	 * (unmuted). Presentation (card) and audible send are
	 * separate states; never claim one from the other. */
	readonly audioLive: boolean;
	/** Live black placeholder ScreenShare video, or null for
	 * a legacy audio-only publisher (card synthesized). */
	readonly video: AudioSharePublicationLike | null;
}

/**
 * Audio-share presentation (peer judgment). The placeholder
 * video publishes BEFORE the share audio unmutes (sender
 * side), so the card/black picture shows even while PCM is
 * absent and the audio is still muted or unpublished:
 * a live placeholder video alone IS the presentation, and
 * a muted ScreenShareAudio beside it does not cancel it.
 * Without a placeholder, only live (unmuted) share audio
 * presents (legacy audio-only publisher; a muted audio
 * publication alone is muted existence, not a share).
 * A live REAL screen-share video wins over both (no
 * duplicate card, placeholder withdrawn sender-side).
 *
 * No part of this judgment hinges on the marker name alone:
 * audio presents from source + liveness, and the
 * placeholder video is told apart from real video by the
 * marker name OR its distinctive dimensions OR pairing with
 * a marker-named share audio at placeholder size (legacy
 * 320x180 publishers whose video name was rewritten).
 */
export function selectAudioSharePresentation(
	publications: Iterable<AudioSharePublicationLike>,
	options?: {readonly locality?: ScreenShareLocality},
): AudioSharePresentation | null {
	const list = [...publications];
	let liveAudio: AudioSharePublicationLike | null = null;
	let mutedAudio: AudioSharePublicationLike | null = null;
	for (const publication of list) {
		if (!isScreenShareAudioSource(publication.source)) continue;
		if (publication.isMuted === true) mutedAudio ??= publication;
		else liveAudio ??= publication;
	}
	// The single real-share definition, presenting variant:
	// a live real video wins (no audio-share card); the card
	// video is the first live placeholder.
	const classified = classifyScreenShareVideoPublications(list, options);
	if (classified.real.some((publication) => publication.isMuted !== true)) return null;
	const video = classified.placeholder.find((publication) => publication.isMuted !== true) ?? null;
	if (video != null) {
		return {audio: liveAudio ?? mutedAudio, audioLive: liveAudio != null, video};
	}
	return liveAudio === null ? null : {audio: liveAudio, audioLive: true, video: null};
}

export function isAudioShareOnlyPublications(
	publications: Iterable<AudioSharePublicationLike>,
	options?: {readonly locality?: ScreenShareLocality},
): boolean {
	return selectAudioSharePresentation(publications, options) !== null;
}

/** The live audio-share publication driving the card, or
 * null when a live real video share wins / none is live. */
export function selectAudioShareOnlyPublication(
	publications: Iterable<AudioSharePublicationLike>,
): AudioSharePublicationLike | null {
	return selectAudioSharePresentation(publications)?.audio ?? null;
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
	/** Endpoint identity name when the display name is generic
	 * (legacy 'In1'): separation decisions read both names, so
	 * a Stereo Mix endpoint cannot hide behind a track name. */
	deviceName?: string | null;
}

export interface AudioShareOutputCandidate extends AudioShareOutputSelection {
	hearsExclusiveDaw: boolean;
	/** Render candidates only: true when enumeration proves this
	 * endpoint is the current default render endpoint, false when
	 * it proves it is not, absent when enumeration did not say. */
	isDefaultRenderEndpoint?: boolean;
	/** Endpoint channel count when enumeration reports it; capture
	 * candidates expand into one selectable pair per 2 channels. */
	channelCount?: number;
	/** Brand-unknown IF candidate warning from main (04). */
	shareCandidateWarning?: string;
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
		if (
			group === 'capture' &&
			inputKind !== 'asio-loopback' &&
			inputKind !== 'wasapi-loopback' &&
			!(inputKind === 'hardware-loopback' && record.kind === 'wasapi-loopback') &&
			// 04: brand-unknown stereo IF candidate, warning-
			// bearing only (mic/virtual/mono carry none).
			!(inputKind === 'hardware-loopback' && record.kind === 'other' && typeof record.shareCandidateWarning === 'string' && record.shareCandidateWarning !== '')
		) continue;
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
			...(group === 'render-loopback' && typeof record.isDefault === 'boolean'
				? {isDefaultRenderEndpoint: record.isDefault}
				: {}),
			...(channelCount != null ? {channelCount} : {}),
			...(typeof record.shareCandidateWarning === 'string' && record.shareCandidateWarning !== ''
				? {shareCandidateWarning: record.shareCandidateWarning}
				: {}),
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
	// Output devices are offered after app outputs and IF
	// loopback pairs (the TotalMix path stays first-class);
	// shareability is decided per designation, see
	// audioShareOutputShareability.
	return [
		...parseCandidates(lists.processes, 'process-loopback', maxPairStart),
		...parseCandidates(lists.capture, 'capture', maxPairStart),
		...parseCandidates(lists.render, 'render-loopback', maxPairStart),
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
		...(typeof record.deviceName === 'string' && record.deviceName !== ''
			? {deviceName: record.deviceName}
			: {}),
		...(typeof record.channelPairStart === 'number' && Number.isFinite(record.channelPairStart)
			? {channelPairStart: normalizeChannelPairStart(record.channelPairStart)}
			: {}),
	};
}

/** Stereo Mix style capture endpoint: mirrors a render
 * device's whole mix (own playback included). Unlike an
 * IF/TotalMix loopback pair, whose routing the user controls,
 * separation from own playback cannot be proven for it from
 * the designation (no render-endpoint identity to compare),
 * so direct share blocks it by name on every playback route. */
export function isStereoMixCaptureName(name: string | null | undefined): boolean {
	const lower = (name ?? '').toLowerCase();
	return (
		lower.includes('stereo mix') ||
		lower.includes('ステレオ ミキサー') ||
		lower.includes('what u hear')
	);
}

export const AUDIO_SHARE_STEREO_MIX_REASON =
	'Stereo Mix（ステレオ ミキサー）は再生デバイス全体のミックスで自再生音（相手の声）が乗るため、分離を証明できず共有できません。アプリ出力かIFループバック入力ペア（TotalMix等）を選んでください';

/** Why a render-loopback designation cannot be shared as-is. */
export const AUDIO_SHARE_RENDER_LOOPBACK_REASON =
	'出力デバイス共有は、再生先（標準出力）が既定経路で、選んだ出力が既定出力でない場合だけ共有できます（自再生音を分離できない経路は止めます）。再生先を既定にするか、アプリ出力かIFループバック入力ペアを選んでください';

/**
 * Proof context for an output-device designation. Own playback
 * is separable from a render endpoint only when both facts are
 * proven at decision time: Fluxer playback follows the default
 * route (so own playback lands on the default render endpoint)
 * and current enumeration proves the designated endpoint is not
 * that default endpoint. An explicitly chosen playback device
 * cannot be matched to a WASAPI endpoint id from the renderer
 * (different id namespaces; name matching is not identity), so
 * it never proves separation.
 */
export interface AudioShareShareabilityContext {
	readonly playbackRoute?: 'default' | 'explicit' | 'unknown';
	readonly candidates?: ReadonlyArray<AudioShareOutputCandidate> | null;
}

export interface AudioShareShareability {
	readonly shareable: boolean;
	/** Explicit reason when not shareable; null when shareable. */
	readonly reason: string | null;
}

export function audioShareOutputShareability(
	selection: AudioShareOutputSelection | null | undefined,
	context: AudioShareShareabilityContext = {},
): AudioShareShareability {
	if (selection == null) return {shareable: false, reason: '共有するアウトプットを指定してください'};
	if (
		selection.group === 'capture' &&
		(isStereoMixCaptureName(selection.name) || isStereoMixCaptureName(selection.deviceName))
	) {
		return {shareable: false, reason: AUDIO_SHARE_STEREO_MIX_REASON};
	}
	if (selection.group !== 'render-loopback') return {shareable: true, reason: null};
	if (context.playbackRoute === 'explicit') {
		return {
			shareable: false,
			reason:
				'再生先（標準出力）に個別デバイスが選ばれているため、選んだ出力に自再生音が乗っていないことを証明できません。再生先を既定経路にするか、アプリ出力かIFループバック入力ペアを選んでください',
		};
	}
	if (context.playbackRoute !== 'default') {
		return {shareable: false, reason: AUDIO_SHARE_RENDER_LOOPBACK_REASON};
	}
	const candidate = context.candidates?.find(
		(entry) => entry.group === 'render-loopback' && entry.id === selection.id,
	);
	if (candidate == null) {
		return {
			shareable: false,
			reason:
				'選んだ出力デバイスが現在の一覧で確認できないため、自再生音が乗っていないことを証明できません。一覧を再検出するか、アプリ出力かIFループバック入力ペアを選んでください',
		};
	}
	if (candidate.isDefaultRenderEndpoint === true) {
		return {
			shareable: false,
			reason:
				'選んだ出力は既定出力（再生先）そのもので、自再生音（相手の声）を分離できません。既定でない出力、アプリ出力、またはIFループバック入力ペアを選んでください',
		};
	}
	if (candidate.isDefaultRenderEndpoint !== false) {
		return {shareable: false, reason: AUDIO_SHARE_RENDER_LOOPBACK_REASON};
	}
	return {shareable: true, reason: null};
}

/**
 * Whether a designation may actually be shared. Without a proof
 * context an output-device designation is not shareable: it
 * never starts a silent/attenuated resend of own playback.
 */
export function isAudioShareOutputShareable(
	selection: AudioShareOutputSelection | null | undefined,
	context: AudioShareShareabilityContext = {},
): selection is AudioShareOutputSelection {
	return audioShareOutputShareability(selection, context).shareable;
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
export function audioShareCandidateLabel(
	candidate: AudioShareOutputCandidate,
	context: AudioShareShareabilityContext = {},
): string {
	const pair = candidate.group === 'capture' ? normalizeChannelPairStart(candidate.channelPairStart) : null;
	const pairLabel =
		pair != null && (candidate.channelCount ?? 0) > 2 ? `（Ch ${pair + 1}-${pair + 2}）` : '';
	// Output devices carry their current shareability in the
	// label itself: selectable never reads as silently shareable.
	const renderLabel =
		candidate.group === 'render-loopback'
			? isAudioShareOutputShareable(candidate, {...context, candidates: [candidate]})
				? '（出力・再生先と別）'
				: '（出力・共有不可）'
			: candidate.group === 'capture' &&
					(isStereoMixCaptureName(candidate.name) || isStereoMixCaptureName(candidate.deviceName))
				? '（共有不可・分離証明なし）'
				: '';
	return `${candidate.name}${pairLabel}${renderLabel}${candidate.shareCandidateWarning != null ? `（⚠${candidate.shareCandidateWarning}）` : ''}${candidate.hearsExclusiveDaw ? ' ★' : ''}`;
}

export function toAudioShareOutputSelection(
	candidate: AudioShareOutputCandidate,
): AudioShareOutputSelection {
	const {
		hearsExclusiveDaw: _hearsExclusiveDaw,
		channelCount: _channelCount,
		isDefaultRenderEndpoint: _isDefaultRenderEndpoint,
		shareCandidateWarning: _shareCandidateWarning,
		...selection
	} = candidate;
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
export function audioShareIsActive(
	settings: AudioShareSettingsState | null | undefined,
	context: AudioShareShareabilityContext = {},
): boolean {
	return (
		settings?.audioShareEnabled === true &&
		isAudioShareOutputShareable(parseAudioShareOutput(settings.audioShareOutput), context)
	);
}

/**
 * Display label for the audio-share state. Enabled intent is
 * NOT sharing: only the sender proof mode 'proven' may read
 * 共有中. Enabled-but-unproven (PCM absent, placeholder/card
 * already presenting, audio not yet sending) reads as
 * waiting, failed/suppressed read as their reality, so the
 * display never claims a send that is not happening.
 */
export function audioShareStatusLabel(input: {
	readonly active: boolean;
	readonly mode?: string | null;
	readonly outputName?: string | null;
}): string {
	if (!input.active) return '';
	const name = input.outputName?.trim() ?? '';
	const suffix = name === '' ? '' : `: ${name}`;
	switch (input.mode) {
		case 'proven':
			return `共有中${suffix}`;
		case 'failed':
			return `共有できていません（再試行中）${suffix}`;
		case 'suppressed':
			return `画面共有の音声を優先中${suffix}`;
		default:
			// proving / inactive / unknown: card may already
			// present, audio send is not proven yet.
			return `共有開始待ち（音声確認中）${suffix}`;
	}
}

export const AUDIO_SHARE_OUTPUT_GROUPS: ReadonlyArray<readonly [AudioShareOutputGroup, string]> = [
	['process-loopback', 'アプリ出力'],
	['capture', 'IFループバック入力'],
	['render-loopback', '出力デバイス'],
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
	context: AudioShareShareabilityContext = {},
): RegionShareAudioPlan {
	const parsed = parseAudioShareOutput(settings?.audioShareOutput);
	// An unproven output-device designation is undesignated
	// here: region audio never rides it, silently or attenuated.
	const designated = isAudioShareOutputShareable(parsed, context) ? parsed : null;
	const want = armed ?? audioShareIsActive(settings, context);
	return {
		audioShareEnabled: want && designated != null,
		designated,
		includeDisplayAudio: false,
	};
}
