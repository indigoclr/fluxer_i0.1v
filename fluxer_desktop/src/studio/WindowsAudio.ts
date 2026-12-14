// SPDX-License-Identifier: AGPL-3.0-or-later

import type {DawShareInputKind, Route, ShareInputGroup, ShareInputSelection, StudioProfile, StudioSource} from './Types';

/**
 * Windows-first DAW Share input handling.
 *
 * The user's setup: DAW Master/Bus output is routed into the
 * virtual mixer and shared as its own stereo source. On Windows the
 * practical capture endpoints are, in preference order:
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
 * This module classifies the capture endpoints Windows reports, ranks
 * them for DAW use, and applies the "DAW出力共有" preset to a
 * profile. Capture itself reuses the existing native audio plumbing;
 * everything here is pure and testable.
 */

export interface WindowsCaptureEndpoint {
	readonly id: string;
	readonly name: string;
	/** Channel count reported by the endpoint; stereo needs >= 2. */
	readonly channels: number;
}

export type WindowsEndpointKind = 'asio-loopback' | 'virtual-device' | 'wasapi-loopback' | 'microphone' | 'other';

export interface ClassifiedEndpoint extends WindowsCaptureEndpoint {
	readonly kind: WindowsEndpointKind;
	readonly inputKind: DawShareInputKind;
	/** True when this endpoint can hear a DAW running on exclusive ASIO. */
	readonly hearsExclusiveDaw: boolean;
	readonly stereo: boolean;
	readonly note: string;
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
			inputKind: hearsExclusiveDaw ? 'asio-loopback' : 'wasapi-loopback',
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
			inputKind: 'wasapi-loopback',
			hearsExclusiveDaw: false,
			note: 'WASAPI loopback (shared mode only). Cannot hear DAW on exclusive ASIO.',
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
	return {
		...base,
		kind: 'other',
		inputKind: 'hardware-loopback',
		hearsExclusiveDaw: false,
		note: INTERFACE_BRAND_PATTERN.test(name)
			? 'Audio interface input (brand match only). Pick the loopback pair in the interface mixer; a plain line/mic input will not hear exclusive ASIO.'
			: 'Unclassified input. Verify it carries the DAW output before sharing.',
	};
}

const KIND_RANK: Record<WindowsEndpointKind, number> = {
	'asio-loopback': 0,
	'wasapi-loopback': 1,
	'virtual-device': 4,
	other: 2,
	microphone: 3,
};

/** Rank endpoints for DAW sharing: exclusive-ASIO capable, stereo first. */
export function rankEndpointsForDawShare(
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

export function toSelection(input: ShareInput): ShareInputSelection {
	return {
		id: input.id,
		group: input.group,
		inputKind: input.inputKind,
		name: input.name,
		deviceId: input.group === 'process-loopback' ? null : input.id,
		targetProcessId: input.targetProcessId,
		targetProcessName: input.targetProcessName,
	};
}

export const DAW_SHARE_SOURCE_ID = 'daw-share';

/**
 * Apply the DAW出力共有 preset: the chosen endpoint becomes the DAW
 * Share source, routed into the live bus (Fluxer Live Share + Discord)
 * and never into the voice-mic destination. Idempotent.
 */
export function applyDawSharePreset(
	profile: StudioProfile,
	endpoint: ClassifiedEndpoint & Partial<Pick<ShareInput, 'group' | 'targetProcessId' | 'targetProcessName'>>,
): StudioProfile {
	const input: ShareInput = {
		...endpoint,
		group: endpoint.group ?? 'capture',
		targetProcessId: endpoint.targetProcessId ?? null,
		targetProcessName: endpoint.targetProcessName ?? null,
	};
	const source: StudioSource = {
		id: DAW_SHARE_SOURCE_ID,
		kind: 'daw-share',
		name: profile.sources.find((s) => s.id === DAW_SHARE_SOURCE_ID)?.name ?? 'DAW出力共有',
		enabled: true,
		deviceId: input.group === 'process-loopback' ? null : endpoint.id,
		inputKind: endpoint.inputKind,
		targetProcessId: input.targetProcessId,
		targetProcessName: input.targetProcessName,
		channelPairStart: 0,
		mono: false,
		latencyCompensationMs: 0,
		// Device label only; display/publish names survive re-selection.
		deviceName: endpoint.name,
		trackName: profile.sources.find((s) => s.id === DAW_SHARE_SOURCE_ID)?.trackName ?? '',
		trackEnabled: true,
	};
	const sources = profile.sources.some((s) => s.id === DAW_SHARE_SOURCE_ID)
		? profile.sources.map((s) => (s.id === DAW_SHARE_SOURCE_ID ? source : s))
		: [...profile.sources, source];
	const strips = profile.strips.some((s) => s.sourceId === DAW_SHARE_SOURCE_ID)
		? profile.strips
		: [...profile.strips, {sourceId: DAW_SHARE_SOURCE_ID, gainDb: 0, muted: false, solo: false, pan: 0, panLeft: -1, panRight: 1}];
	const liveBusId = profile.buses.find((bus) => bus.id === 'live-bus')?.id ?? profile.buses[0]?.id ?? 'live-bus';
	const wanted: Array<Route> = [
		{id: 'route-daw-live', fromId: DAW_SHARE_SOURCE_ID, toId: liveBusId, enabled: true, gainDb: 0, mainOutput: true},
		// Live bus main output is MasterIN ("Out") feeding Fluxer Mix
		// through the master; the Discord send likewise via master.
		{id: 'route-live-fluxer', fromId: liveBusId, toId: 'master-in', masterDestination: 'fluxer-live', enabled: true, gainDb: 0, mainOutput: true},
		{id: 'route-live-discord', fromId: liveBusId, toId: 'master-in', masterDestination: 'discord-bot', enabled: true, gainDb: 0},
	];
	const routes = [
		// Drop any route that would put DAW audio into the call mic path,
		// and dedupe by (from,to): a custom route for the same pair is
		// replaced by the preset route, never shadowed alongside it.
		...profile.routes.filter(
			(r) =>
				!(
					r.fromId === DAW_SHARE_SOURCE_ID &&
					(r.toId === 'fluxer-voice' ||
						(r.toId === 'master-in' && r.masterDestination === 'fluxer-voice'))
				) &&
				!wanted.some(
					(w) =>
						w.id === r.id ||
						(w.fromId === r.fromId &&
							w.toId === r.toId &&
							(w.masterDestination ?? null) === (r.masterDestination ?? null)),
				),
		),
		// Preserve a deliberate disable/gain on the Discord route
		// (including a pre-MasterIN direct discord-bot route).
		...wanted.map((w) => {
			const existing = profile.routes.find(
				(r) =>
					r.fromId === w.fromId &&
					(r.toId === w.toId
						? (r.masterDestination ?? null) === (w.masterDestination ?? null)
						: w.masterDestination != null && r.toId === w.masterDestination),
			);
			return w.masterDestination === 'discord-bot' && existing != null
				? {...w, enabled: existing.enabled, gainDb: existing.gainDb, muted: existing.muted}
				: w;
		}),
	];
	return {
		...profile,
		sources,
		strips,
		routes,
		dawShare: {
			inputKind: endpoint.inputKind,
			deviceId: input.group === 'process-loopback' ? null : endpoint.id,
			inputDeviceIds: [endpoint.id],
			channelPair: [0, 1],
			targetProcessId: input.targetProcessId,
			targetProcessName: input.targetProcessName,
			inputs: [toSelection(input)],
		},
	};
}

export const DAW_SHARE_SETUP_GUIDE_JA: ReadonlyArray<string> = [
	'DAWのオーディオ設定で使用中のオーディオIF（ASIO）を確認します。',
	'IFにループバックがある場合: IFのミキサー（TotalMix / Focusrite Control 等）で、DAW の出力ペア（通常 Out 1-2）をループバック入力へ送ります。',
	'ループバックが無い場合: 仮想ケーブル等のドライバは使いません。IFの出力ペアを空き入力ペアへケーブルで戻す（ハードウェア・ループバック）か、ループバック搭載IFの入力ペアを選んでください。',
	'この画面の「DAW出力共有」入力で、そのループバック入力のステレオペアを選びます。',
	'DAWの出力そのものを入力にできます: 「アプリ出力」でDAWアプリを選ぶ（プロセスループバック）か、「出力デバイスのループバック」でDAWの出力先デバイスを選んでください。',
	'ただしWASAPIループバックは共有モードのみで、排他ASIO中のDAWは聞こえません。無音警告が出たらIFループバック入力ペアへ切り替えてください。',
	'DAW Shareは通話マイクとは独立経路です。ゲート・ノイズ処理・エコー除去・AGCはかかりません。',
];

/** Apply multiple simultaneously selected DAW/app inputs as mixer sources. */
export function applyMultipleShareInputs(
	profile: StudioProfile,
	endpoints: ReadonlyArray<ClassifiedEndpoint & Partial<Pick<ShareInput, 'group' | 'targetProcessId' | 'targetProcessName'>>>,
): StudioProfile {
	let next = profile;
	// Prune daw-share-N sources/strips/routes beyond the new selection
	// so shrinking/clearing the selection stops old captures.
	{
		const keepIds = new Set(endpoints.map((_, i) => (i === 0 ? DAW_SHARE_SOURCE_ID : `daw-share-${i + 1}`)));
		const stale = (id: string) => /^daw-share(-\d+)?$/.test(id) && !keepIds.has(id);
		next = {
			...next,
			sources: next.sources.filter((src) => !stale(src.id)),
			strips: next.strips.filter((strip) => !stale(strip.sourceId)),
			routes: next.routes.filter((r) => !stale(r.fromId) && !stale(r.toId)),
		};
		if (endpoints.length === 0) {
			return {
				...next,
				dawShare: {...next.dawShare, deviceId: null, targetProcessId: null, targetProcessName: null, inputDeviceIds: [], inputs: []},
			};
		}
	}
	for (const [index, endpoint] of endpoints.entries()) {
		if (index === 0) {
			next = applyDawSharePreset(next, endpoint);
			continue;
		}
		const sourceId = `daw-share-${index + 1}`;
		const source: StudioSource = {
			id: sourceId,
			kind: 'daw-share',
			name: endpoint.name,
			enabled: true,
			deviceId: endpoint.group === 'process-loopback' ? null : endpoint.id,
			inputKind: endpoint.inputKind,
			targetProcessId: endpoint.targetProcessId ?? null,
			targetProcessName: endpoint.targetProcessName ?? null,
			channelPairStart: 0,
			mono: false,
				latencyCompensationMs: 0,
			deviceName: endpoint.name,
			trackName: next.sources.find((src) => src.id === sourceId)?.trackName ?? '',
			trackEnabled: true,
		};
		const sources = next.sources.some((src) => src.id === sourceId)
			? next.sources.map((src) => (src.id === sourceId ? source : src))
			: [...next.sources, source];
		const strips = next.strips.some((strip) => strip.sourceId === sourceId)
			? next.strips
			: [...next.strips, {sourceId, gainDb: 0, muted: false, solo: false, pan: 0, panLeft: -1, panRight: 1}];
		const liveBusId = next.buses.find((bus) => bus.id === 'live-bus')?.id ?? next.buses[0]?.id ?? 'live-bus';
		const routeId = `route-${sourceId}-live`;
		const routes = [
			...next.routes.filter(
				(r) =>
					r.id !== routeId &&
					!(
						r.fromId === sourceId &&
						(r.toId === 'fluxer-voice' ||
							(r.toId === 'master-in' && r.masterDestination === 'fluxer-voice'))
					),
			),
			{id: routeId, fromId: sourceId, toId: liveBusId, enabled: true, gainDb: 0, mainOutput: true},
		];
		next = {...next, sources, strips, routes};
	}
	return {
		...next,
		dawShare: {
			...next.dawShare,
			inputDeviceIds: endpoints.map((endpoint) => endpoint.id),
			deviceId:
				endpoints[0]?.group === 'process-loopback' ? null : (endpoints[0]?.id ?? next.dawShare.deviceId),
			inputKind: endpoints[0]?.inputKind ?? next.dawShare.inputKind,
			targetProcessId: endpoints.find((e) => e.targetProcessId != null)?.targetProcessId ?? null,
			targetProcessName: endpoints.find((e) => e.targetProcessName != null)?.targetProcessName ?? null,
			inputs: endpoints.map((endpoint) =>
				toSelection({
					...endpoint,
					group: endpoint.group ?? 'capture',
					targetProcessId: endpoint.targetProcessId ?? null,
					targetProcessName: endpoint.targetProcessName ?? null,
				}),
			),
		},
	};
}
