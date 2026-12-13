// SPDX-License-Identifier: AGPL-3.0-or-later

import type {DawShareInputKind, Route, StudioProfile, StudioSource} from './Types';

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

const ASIO_LOOPBACK_HINTS = [
	'loopback',
	'totalmix',
	'rme',
	'motu',
	'focusrite',
	' scarlett',
	'clarett',
	'universal audio',
	'apollo',
	'volt',
	'steinberg',
	'ur22',
	'ur44',
	'antelope',
	'presonus',
	'quantum',
	'arturia',
	'audient',
	'id4',
	'id14',
	'id24',
];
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
			hearsExclusiveDaw: true,
			note: 'Virtual cable. Route a DAW aux send (or second playback engine) into it.',
		};
	}
	if (ASIO_LOOPBACK_HINTS.some((hint) => name.includes(hint)) && !MIC_HINTS.some((hint) => name.includes(hint))) {
		return {
			...base,
			kind: 'asio-loopback',
			inputKind: 'asio-loopback',
			hearsExclusiveDaw: true,
			note: 'Audio interface loopback. Enable loopback in the interface mixer and pick the loopback pair.',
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
		note: 'Unclassified input. Verify it carries the DAW output before sharing.',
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
				Number(b.hearsExclusiveDaw) - Number(a.hearsExclusiveDaw) ||
				Number(b.stereo) - Number(a.stereo) ||
				KIND_RANK[a.kind] - KIND_RANK[b.kind] ||
				a.name.localeCompare(b.name),
		);
}

export const DAW_SHARE_SOURCE_ID = 'daw-share';

/**
 * Apply the DAW出力共有 preset: the chosen endpoint becomes the DAW
 * Share source, routed into the live bus (Fluxer Live Share + Discord)
 * and never into the voice-mic destination. Idempotent.
 */
export function applyDawSharePreset(profile: StudioProfile, endpoint: ClassifiedEndpoint): StudioProfile {
	const source: StudioSource = {
		id: DAW_SHARE_SOURCE_ID,
		kind: 'daw-share',
		name: 'DAW出力共有',
		enabled: true,
		deviceId: endpoint.id,
		channelPairStart: 0,
		mono: false,
		silenceThresholdDb: -70,
		latencyCompensationMs: 0,
		shareDestination: 'both',
		trackName: endpoint.name,
		trackEnabled: true,
	};
	const sources = profile.sources.some((s) => s.id === DAW_SHARE_SOURCE_ID)
		? profile.sources.map((s) => (s.id === DAW_SHARE_SOURCE_ID ? source : s))
		: [...profile.sources, source];
	const strips = profile.strips.some((s) => s.sourceId === DAW_SHARE_SOURCE_ID)
		? profile.strips
		: [...profile.strips, {sourceId: DAW_SHARE_SOURCE_ID, gainDb: 0, muted: false, solo: false, pan: 0, monitor: false, monitorGainDb: 0, busAssignment: 'mix'}];
	const liveBusId = profile.buses[0]?.id ?? 'live-bus';
	const wanted: Array<Route> = [
		{id: 'route-daw-live', fromId: DAW_SHARE_SOURCE_ID, toId: liveBusId, enabled: true, gainDb: 0},
		{id: 'route-live-fluxer', fromId: liveBusId, toId: 'fluxer-live', enabled: true, gainDb: 0},
		{id: 'route-live-discord', fromId: liveBusId, toId: 'discord-bot', enabled: true, gainDb: 0},
	];
	const routes = [
		// Drop any route that would put DAW audio into the call mic path.
		...profile.routes.filter(
			(r) => !(r.fromId === DAW_SHARE_SOURCE_ID && r.toId === 'fluxer-voice') && !wanted.some((w) => w.id === r.id),
		),
		...wanted,
	];
	return {
		...profile,
		sources,
		strips,
		routes,
		dawShare: {inputKind: endpoint.inputKind, deviceId: endpoint.id, inputDeviceIds: [endpoint.id], channelPair: [0, 1]},
	};
}

export const DAW_SHARE_SETUP_GUIDE_JA: ReadonlyArray<string> = [
	'DAWのオーディオ設定で使用中のオーディオIF（ASIO）を確認します。',
	'IFにループバックがある場合: IFのミキサー（TotalMix / Focusrite Control 等）で、DAW の出力ペア（通常 Out 1-2）をループバック入力へ送ります。',
	'ループバックが無い場合: 仮想ケーブル等のドライバは使いません。IFの出力ペアを空き入力ペアへケーブルで戻す（ハードウェア・ループバック）か、ループバック搭載IFの入力ペアを選んでください。',
	'この画面の「DAW出力共有」入力で、そのループバック入力のステレオペアを選びます。',
	'WASAPIループバック（ステレオミキサー）は共有モードのみで、排他ASIO中のDAWは聞こえません。無音の場合はここが原因です。',
	'DAW Shareは通話マイクとは独立経路です。ゲート・ノイズ処理・エコー除去・AGCはかかりません。',
];

/** Apply multiple simultaneously selected DAW/app inputs as mixer sources. */
export function applyMultipleShareInputs(
	profile: StudioProfile,
	endpoints: ReadonlyArray<ClassifiedEndpoint>,
): StudioProfile {
	let next = profile;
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
			deviceId: endpoint.id,
		};
		const sources = next.sources.some((src) => src.id === sourceId)
			? next.sources.map((src) => (src.id === sourceId ? source : src))
			: [...next.sources, source];
		const strips = next.strips.some((strip) => strip.sourceId === sourceId)
			? next.strips
			: [...next.strips, {sourceId, gainDb: 0, muted: false, solo: false, pan: 0, monitor: false, monitorGainDb: 0, busAssignment: 'mix'}];
		const liveBusId = next.buses[0]?.id ?? 'live-bus';
		const routeId = `route-${sourceId}-live`;
		const routes = [
			...next.routes.filter((r) => r.id !== routeId && !(r.fromId === sourceId && r.toId === 'fluxer-voice')),
			{id: routeId, fromId: sourceId, toId: liveBusId, enabled: true, gainDb: 0},
		];
		next = {...next, sources, strips, routes};
	}
	return {
		...next,
		dawShare: {
			...next.dawShare,
			inputDeviceIds: endpoints.map((endpoint) => endpoint.id),
			deviceId: endpoints[0]?.id ?? next.dawShare.deviceId,
		},
	};
}
