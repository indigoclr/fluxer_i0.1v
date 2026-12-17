// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Renderer consumption of the main-process low-spec quality tier.
 *
 * Main (QualityTier.ts) is the single controller: it resolves the
 * effective tier (manual choice, machine detection, auto-degradation,
 * software-encode cap) and publishes the caps in bridge state
 * (`settings.lowSpec`). This module subscribes once, caches the latest
 * hooks, and exposes them to the actual encode paths (screen share,
 * camera) and UI so the tier is a real ceiling, not a display value:
 * user settings above the cap are capped at use time and never
 * rewritten in the profile.
 */

export interface LowSpecHooks {
	readonly tier: string;
	readonly effectiveTier: string;
	readonly softwareCapped: boolean;
	readonly videoWidth: number;
	readonly videoHeight: number;
	readonly videoFps: number;
	readonly videoBitrateKbps: number;
	readonly meterFps: number;
	readonly previewFps: number;
	readonly animationsEnabled: boolean;
	readonly decorativeEffects: boolean;
	readonly simulcastLayers: number;
	readonly thumbnailCacheCapMB: number;
	readonly pcmQueueCapFrames: number;
	readonly maxPluginsWarn: number;
	readonly heavyEffectsOff: boolean;
}

interface BridgeStateLike {
	settings?: {lowSpec?: unknown};
}

interface StudioPcmGlobal {
	getState?: () => Promise<BridgeStateLike>;
	onState?: (callback: (state: BridgeStateLike) => void) => () => void;
}

const num = (value: unknown, fallback: number): number =>
	typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;

export function parseLowSpecHooks(raw: unknown): LowSpecHooks | null {
	if (raw == null || typeof raw !== 'object') return null;
	const record = raw as Record<string, unknown>;
	if (typeof record.effectiveTier !== 'string') return null;
	return {
		tier: typeof record.tier === 'string' ? record.tier : record.effectiveTier,
		effectiveTier: record.effectiveTier,
		softwareCapped: record.softwareCapped === true,
		videoWidth: num(record.videoWidth, 1920),
		videoHeight: num(record.videoHeight, 1080),
		videoFps: num(record.videoFps, 30),
		videoBitrateKbps: num(record.videoBitrateKbps, 6000),
		meterFps: num(record.meterFps, 30),
		previewFps: num(record.previewFps, 15),
		animationsEnabled: record.animationsEnabled !== false,
		decorativeEffects: record.decorativeEffects !== false,
		simulcastLayers: Math.max(1, Math.floor(num(record.simulcastLayers, 1))),
		thumbnailCacheCapMB: num(record.thumbnailCacheCapMB, 64),
		pcmQueueCapFrames: num(record.pcmQueueCapFrames, 40),
		maxPluginsWarn: num(record.maxPluginsWarn, 12),
		heavyEffectsOff: record.heavyEffectsOff === true,
	};
}

let current: LowSpecHooks | null = null;
let subscribed = false;
const listeners = new Set<(hooks: LowSpecHooks | null) => void>();

function applyState(state: BridgeStateLike | null | undefined): void {
	const next = parseLowSpecHooks(state?.settings?.lowSpec);
	if (JSON.stringify(next) === JSON.stringify(current)) return;
	current = next;
	applyDocumentEffects(next);
	for (const listener of listeners) listener(next);
}

/** Decorative/animation shedding is visible app-wide, not per surface. */
function applyDocumentEffects(hooks: LowSpecHooks | null): void {
	try {
		const root = document.documentElement;
		if (hooks != null && !hooks.animationsEnabled) root.classList.add('low-spec-reduced-motion');
		else root.classList.remove('low-spec-reduced-motion');
		if (hooks != null && !hooks.decorativeEffects) root.dataset.lowSpecDecorative = 'off';
		else delete root.dataset.lowSpecDecorative;
	} catch {
		// Non-DOM context (tests): caps still apply to encode paths.
	}
}

function ensureSubscribed(): void {
	if (subscribed) return;
	subscribed = true;
	try {
		const globalPcm = (window as unknown as {fluxerStudioPcm?: StudioPcmGlobal}).fluxerStudioPcm;
		if (globalPcm == null) return;
		// A pushed state is newer than the snapshot getState was
		// already fetching: letting the late snapshot land after
		// it rewound the caps (e.g. an auto-degradation pushed
		// during startup was overwritten by the pre-degradation
		// snapshot, and stayed wrong until the next push).
		let pushed = false;
		globalPcm.onState?.((state) => {
			pushed = true;
			applyState(state);
		});
		void globalPcm
			.getState?.()
			.then((state) => {
				if (!pushed) applyState(state);
			})
			.catch(() => undefined);
	} catch {
		// Web build: no desktop bridge, no tier cap.
	}
}

/** Latest tier caps, or null on web / before the first bridge state. */
export function getLowSpecHooks(): LowSpecHooks | null {
	ensureSubscribed();
	return current;
}

export function subscribeLowSpecHooks(listener: (hooks: LowSpecHooks | null) => void): () => void {
	ensureSubscribed();
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/** Test seam: inject hooks without a desktop bridge. */
export function setLowSpecHooksForTest(hooks: LowSpecHooks | null): void {
	current = hooks;
	applyDocumentEffects(hooks);
	for (const listener of listeners) listener(hooks);
}

export interface VideoCapsLike {
	screenShareMaxHeight: number;
	screenShareMaxFrameRate: number;
	cameraMaxHeight: number;
}

/** Tier as a ceiling over entitlement/instance caps (min of both). */
export function capVideoQualityCaps<T extends VideoCapsLike>(caps: T, hooks: LowSpecHooks | null): T {
	if (hooks == null) return caps;
	return {
		...caps,
		screenShareMaxHeight: Math.min(caps.screenShareMaxHeight, hooks.videoHeight),
		screenShareMaxFrameRate: Math.min(caps.screenShareMaxFrameRate, hooks.videoFps),
		cameraMaxHeight: Math.min(caps.cameraMaxHeight, hooks.videoHeight),
	};
}

export function capBitrateBps(ceilingBps: number, hooks: LowSpecHooks | null): number {
	if (hooks == null) return ceilingBps;
	return Math.min(ceilingBps, hooks.videoBitrateKbps * 1000);
}

/** Fit capture dimensions inside the tier box, preserving aspect. */
export function capCaptureDimensions(
	dimensions: {width: number; height: number; frameRate: number},
	hooks: LowSpecHooks | null,
): {width: number; height: number; frameRate: number} {
	if (hooks == null) return dimensions;
	const scale = Math.min(1, hooks.videoWidth / dimensions.width, hooks.videoHeight / dimensions.height);
	const even = (value: number) => Math.max(2, Math.round(value / 2) * 2);
	return {
		width: even(dimensions.width * scale),
		height: even(dimensions.height * scale),
		frameRate: Math.min(dimensions.frameRate, hooks.videoFps),
	};
}
