// SPDX-License-Identifier: AGPL-3.0-or-later

import type {CaptureInputKind, ShareInputGroup} from './Types';

/**
 * Windows-first mixer capture-input handling.
 *
 * Any capture endpoint (interface loopback pair, output-device
 * loopback, app process loopback) can feed a mixer input strip.
 * On Windows the practical capture endpoints are, in preference
 * order:
 *
 * 1. Interface loopback input pair captured via WASAPI (RME TotalMix,
 *    MOTU, Focusrite, UAD Console…) — hears the DAW even in exclusive
 *    ASIO mode. This is the supported ASIO-DAW path.
 * 2. WASAPI process loopback of the DAW process — shared mode only;
 *    it cannot hear a DAW on exclusive ASIO (blind spot, silence
 *    warning required).
 * Virtual audio devices/drivers are NOT used or recommended
 * (mandatory requirement); if one is already installed it is only
 * classified so the UI can mark it unsupported.
 *
 * This module classifies the capture endpoints Windows reports and
 * ranks them as share/mixer inputs. Capture itself reuses the
 * existing native audio plumbing; everything here is pure and
 * testable.
 */

export interface WindowsCaptureEndpoint {
	readonly id: string;
	readonly name: string;
	/** Channel count reported by the endpoint; stereo needs >= 2. */
	readonly channels: number;
	/** True when this endpoint is the current default for its flow. */
	readonly isDefault?: boolean;
}

export type WindowsEndpointKind = 'asio-loopback' | 'virtual-device' | 'wasapi-loopback' | 'microphone' | 'other';

export interface ClassifiedEndpoint extends WindowsCaptureEndpoint {
	readonly kind: WindowsEndpointKind;
	readonly inputKind: CaptureInputKind;
	/** True when this endpoint can hear a DAW running on exclusive ASIO. */
	readonly hearsExclusiveDaw: boolean;
	readonly stereo: boolean;
	readonly note: string;
	/** 04 ruling: brand-unknown stereo capture stays a
	 * share candidate WITH this warning (proof/silence gates
	 * still apply); only impossible endpoints (mic-named,
	 * virtual, mono) are excluded fail-closed. */
	readonly shareCandidateWarning?: string;
}

// Interface-brand hints require a word boundary: bare substrings
// ('volt', 'id4', 'rme') matched unrelated device names.
const INTERFACE_BRAND_PATTERN =
	/\b(rme|motu|focusrite|scarlett|clarett|universal audio|apollo|steinberg|antelope|presonus|arturia|audient)\b|\b(ur22|ur44|id4|id14|id24)\b|\bvolt \d|\bquantum \d/iu;

/**
 * DAW process detection by normalized exact/word-boundary name.
 * Substring hints ('live', 'logic', 'reason', 'obs') promoted
 * unrelated apps ("Alive", "Logical", ...) to the top of the list.
 */
const DAW_PROCESS_NAMES = new Set([
	'cubase', 'cubase12', 'cubase13', 'cubase14', 'nuendo', 'protools', 'pro tools',
	'studio one', 'studioone', 'reaper', 'ableton live', 'live', 'logic pro x', 'logic pro',
	'fl studio', 'fl64', 'fl', 'bitwig studio', 'bitwig', 'reason', 'cakewalk', 'sonar',
	'samplitude', 'waveform', 'audition', 'adobe audition', 'wavelab', 'sound forge',
	'vegas pro', 'vegas', 'premiere pro', 'adobe premiere pro', 'davinci resolve', 'resolve',
	'obs64', 'obs', 'mixbus', 'ardour', 'digital performer', 'performer', 'harrison mixbus',
]);
export function isLikelyDawProcessName(name: string): boolean {
	const normalized = name
		.toLowerCase()
		.replace(/\.exe$/u, '')
		.replace(/[_-]+/gu, ' ')
		.replace(/\s+/gu, ' ')
		.trim();
	if (DAW_PROCESS_NAMES.has(normalized)) return true;
	// Versioned executables: "Cubase 14", "Studio One 6", "REAPER 7".
	const withoutVersion = normalized.replace(/\s+v?\d+(\.\d+)*$/u, '').trim();
	return DAW_PROCESS_NAMES.has(withoutVersion);
}
const VIRTUAL_HINTS = ['vb-cable', 'vb-audio', 'voicemeeter', 'virtual cable', 'virtual audio', 'cable output'];
const MIC_HINTS = ['microphone', 'mic in', 'マイク'];

export function classifyWindowsEndpoint(endpoint: WindowsCaptureEndpoint): ClassifiedEndpoint {
	const name = endpoint.name.toLowerCase();
	const stereo = endpoint.channels >= 2;
	const base = {...endpoint, stereo};
	if (VIRTUAL_HINTS.some((hint) => name.includes(hint))) {
		return {
			...base,
			kind: 'virtual-device',
			inputKind: 'virtual-device',
			hearsExclusiveDaw: false,
			note: '仮想デバイスは非対応です（推奨・既定にしません）。IFループバック入力ペアかプロセスループバックを選んでください。',
		};
	}
	const isTotalMix = name.includes('totalmix');
	const hasLoopbackHint = name.includes('loopback') || isTotalMix;
	if (hasLoopbackHint && !MIC_HINTS.some((hint) => name.includes(hint))) {
		// Only TotalMix / a loopback on a known interface brand is
		// claimed to hear exclusive ASIO. A plain "Loopback" endpoint
		// may be a software/shared-mode loopback; saying otherwise
		// sends the user to a silent input with false confidence.
		const hearsExclusiveDaw = isTotalMix || INTERFACE_BRAND_PATTERN.test(name);
		return {
			...base,
			kind: hearsExclusiveDaw ? 'asio-loopback' : 'wasapi-loopback',
			// Capture endpoint: opened as plain WASAPI capture
			// with its channel pair, never render loopback.
			inputKind: hearsExclusiveDaw ? 'asio-loopback' : 'hardware-loopback',
			hearsExclusiveDaw,
			note: hearsExclusiveDaw
				? 'Audio interface loopback. Enable loopback in the interface mixer and pick the loopback pair.'
				: 'Loopback endpoint (brand不明). 排他ASIOのDAWが聞こえるか無音で確認してください。聞こえない場合はIFのループバック入力ペアを選んでください。',
		};
	}
	if (name.includes('stereo mix') || name.includes('ステレオ ミキサー') || name.includes('what u hear')) {
		return {
			...base,
			kind: 'wasapi-loopback',
			inputKind: 'hardware-loopback',
			hearsExclusiveDaw: false,
			note: 'Capture-endpoint loopback (Stereo Mix style, shared mode only). Cannot hear DAW on exclusive ASIO.',
		};
	}
	if (MIC_HINTS.some((hint) => name.includes(hint))) {
		return {
			...base,
			kind: 'microphone',
			inputKind: 'hardware-loopback',
			hearsExclusiveDaw: false,
			note: 'Microphone input. Only suitable with a hardware loopback cable.',
		};
	}
	// Name-independent IF evidence: a capture endpoint reporting
	// >= 4 channels is a multichannel interface pair surface, not
	// an ordinary mic/line input. It becomes a selectable IF
	// loopback-pair candidate (channel pair applies); a mic-named
	// endpoint never reaches here, so ordinary microphones are
	// not promoted to designated outputs.
	// Known interface brand, ordinary pair name: TotalMix (and
	// MOTU/Focusrite/...) loopback does NOT rename the WDM
	// endpoint -- enabling Loopback in TotalMix feeds the same
	// stereo input pair (e.g. 'Analog 1+2 (RME Fireface UCX)',
	// 2 ch, no 'loopback' in the name). Classifying it 'other'
	// dropped it from the audio-share candidates entirely
	// (renderer capture filter), leaving the user only the
	// proof-blocked default output or an ASIO-silent app
	// process. It is a selectable IF loopback-pair candidate;
	// the note says loopback must be enabled interface-side.
	if (INTERFACE_BRAND_PATTERN.test(name)) {
		return {
			...base,
			kind: 'wasapi-loopback',
			inputKind: 'hardware-loopback',
			hearsExclusiveDaw: false,
			note: 'IF入力ペア（TotalMix等のループバックはこの通常名の入力ペアに現れます）。IFミキサー側でこのペアのLoopbackを有効にしてください。有効でない場合は通常の入力音が共有されます。',
		};
	}
	if (endpoint.channels >= 4) {
		return {
			...base,
			kind: 'wasapi-loopback',
			inputKind: 'hardware-loopback',
			hearsExclusiveDaw: false,
			note: `マルチチャンネル入力（${endpoint.channels}ch）。IFのループバック入力ペアの候補です。チャンネルペア開始番号でペアを選んでください。`,
		};
	}
	// 04 ruling: a brand-unknown IF (ordinary pair name, 2ch,
	// no 'loopback') is indistinguishable by name from a line
	// input, so excluding it removed legitimate IFs entirely.
	// Stereo non-mic capture stays a candidate with an explicit
	// warning; separation proof, capture-established and
	// silence warning still gate the actual share. Mono is
	// impossible for the stereo direct track: no warning
	// flag, excluded fail-closed. (Known-brand ordinary pairs
	// returned above; mic/virtual never reach here.)
	return {
		...base,
		kind: 'other',
		inputKind: 'hardware-loopback',
		hearsExclusiveDaw: false,
		note: 'ブランド不明の入力ペア。IFループバック入力の可能性があります。IFミキサー側でLoopbackを有効にし、意図した出力が乗るか無音警告で確認してください。有効でない場合は通常の入力音が共有されます。',
		...(stereo
			? {shareCandidateWarning: 'ブランド不明・IF側Loopback要確認'}
			: {}),
	};
}

const KIND_RANK: Record<WindowsEndpointKind, number> = {
	'asio-loopback': 0,
	'wasapi-loopback': 1,
	'virtual-device': 4,
	other: 2,
	microphone: 3,
};

/** Rank share/mixer input endpoints: exclusive-ASIO capable, stereo first. */
export function rankShareInputEndpoints(
	endpoints: ReadonlyArray<WindowsCaptureEndpoint>,
): ReadonlyArray<ClassifiedEndpoint> {
	return endpoints
		.map(classifyWindowsEndpoint)
		.sort(
			(a, b) =>
				// Virtual devices are unsupported: always last.
				Number(a.kind === 'virtual-device') - Number(b.kind === 'virtual-device') ||
				Number(b.hearsExclusiveDaw) - Number(a.hearsExclusiveDaw) ||
				Number(b.stereo) - Number(a.stereo) ||
				KIND_RANK[a.kind] - KIND_RANK[b.kind] ||
				a.name.localeCompare(b.name),
		);
}

/** Unified selectable input across the three groups shown in the UI. */
export interface ShareInput extends ClassifiedEndpoint {
	readonly group: ShareInputGroup;
	readonly targetProcessId: number | null;
	readonly targetProcessName: string | null;
}

export function captureShareInput(endpoint: ClassifiedEndpoint): ShareInput {
	return {...endpoint, group: 'capture', targetProcessId: null, targetProcessName: null};
}

/** A render (output) endpoint taken as input via WASAPI loopback. */
export function renderLoopbackShareInput(endpoint: WindowsCaptureEndpoint): ShareInput {
	return {
		...endpoint,
		kind: 'wasapi-loopback',
		inputKind: 'wasapi-loopback',
		hearsExclusiveDaw: false,
		stereo: endpoint.channels >= 2,
		note: '出力デバイスのループバック（WASAPI共有モード）。この出力へ再生される音を取り込みます。ASIO排他出力のDAWは聞こえません（無音警告対象）。',
		group: 'render-loopback',
		targetProcessId: null,
		targetProcessName: null,
	};
}

export interface CaptureSelectionLike {
	readonly inputKind?: string | null;
	readonly inputGroup?: string | null;
	readonly targetProcessId?: number | null;
	readonly targetProcessName?: string | null;
	readonly name?: string | null;
	readonly deviceName?: string | null;
}

/**
 * Canonical (inputKind, inputGroup) for a saved capture selection.
 * Legacy saves may carry only one of the two, or a contradictory
 * pair (capture endpoint saved as 'wasapi-loopback'). The group
 * wins when present; a missing kind is inferred from the group
 * (a group-only process selection must still open as process
 * loopback, never as a capture endpoint). A group-less legacy
 * 'wasapi-loopback' whose name marks a capture-endpoint loopback
 * (Loopback / Stereo Mix / TotalMix) is capture, not render.
 */
export function canonicalCaptureSelection(selection: CaptureSelectionLike): {
	inputKind: CaptureInputKind;
	inputGroup: ShareInputGroup;
} {
	const kind = selection.inputKind ?? null;
	const group = selection.inputGroup ?? null;
	const name = `${selection.deviceName ?? ''} ${selection.name ?? ''}`.toLowerCase();
	const captureNameHint =
		name.includes('loopback') || name.includes('stereo mix') || name.includes('totalmix') ||
		name.includes('ステレオ ミキサー') || name.includes('what u hear');
	if (group === 'process-loopback' || kind === 'wasapi-process-loopback' ||
		(group == null && kind == null && selection.targetProcessId != null)) {
		return {inputKind: 'wasapi-process-loopback', inputGroup: 'process-loopback'};
	}
	if (group === 'render-loopback') {
		return {inputKind: 'wasapi-loopback', inputGroup: 'render-loopback'};
	}
	if (group === 'capture') {
		// 'wasapi-loopback' on a capture endpoint is the legacy
		// mislabel: it opens as plain capture, never render.
		return {
			inputKind: kind === 'asio-loopback' || kind === 'virtual-device' ? kind : 'hardware-loopback',
			inputGroup: 'capture',
		};
	}
	if (kind === 'wasapi-loopback') {
		return captureNameHint
			? {inputKind: 'hardware-loopback', inputGroup: 'capture'}
			: {inputKind: 'wasapi-loopback', inputGroup: 'render-loopback'};
	}
	if (kind === 'asio-loopback' || kind === 'hardware-loopback' || kind === 'virtual-device') {
		return {inputKind: kind, inputGroup: 'capture'};
	}
	return {inputKind: 'hardware-loopback', inputGroup: 'capture'};
}

/** A running app (e.g. the DAW) taken as input via process loopback. */
export function processLoopbackShareInput(process: {
	pid: number;
	name: string;
	title?: string;
}): ShareInput {
	const label = process.title ? `${process.title} (${process.name})` : process.name;
	return {
		id: `process:${process.pid}:${process.name}`,
		name: label,
		channels: 2,
		kind: 'wasapi-loopback',
		inputKind: 'wasapi-process-loopback',
		hearsExclusiveDaw: false,
		stereo: true,
		note: 'アプリ出力のプロセスループバック（子プロセス含む、自プロセスツリー除外）。DAWがASIO排他出力の場合は聞こえません（無音警告対象）。その場合はIFループバック入力ペアを選んでください。',
		group: 'process-loopback',
		targetProcessId: process.pid,
		targetProcessName: process.name,
	};
}
