// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Region (crop) capture for screen share.
 *
 * The region is framed screenshot-style: the user drags a frame on
 * the actual display (RegionSelectOverlay) and the settings carry
 * that rectangle as native px plus normalized display fractions.
 * When enabled,
 * the captured display track is drawn through a canvas cropped to
 * that region and the canvas stream is what gets published, so
 * receivers only ever see the selected area. This fails closed: if
 * the region is enabled but cannot be applied (settings unreadable,
 * region outside the captured surface, canvas unavailable), capture
 * throws instead of silently sharing the full screen.
 *
 * Normalized fractions are preferred: they map the framed visual
 * area onto whatever frame size the capture delivers (DPI scaling,
 * quality downscale). Legacy numeric-only regions are captured-frame
 * pixels. Either way the region is clamped to the frame and an
 * empty intersection is an error, never a full-frame fallback.
 *
 * Mid-share, the crop can become unapplicable without the source
 * ending (display removed/resized, window moved offscreen, frame
 * shrinks under a legacy-pixel region). The canvas must then paint
 * black, never keep emitting the last cropped frame: a frozen
 * picture both leaks stale screen content and looks live to
 * receivers. The share itself stays up (black frame, named state
 * `black-crop-invalid` / `black-source-unavailable`, transition
 * log + counters via getRegionCropDiagnostics, a sender badge
 * once black is sustained, and a fixed diagnostics line) and
 * recovers by itself when a valid crop applies again. Only a
 * truly ended
 * source ends the cropped track, explicitly.
 */

export interface StudioRegionCropSettings {
	readonly enabled: boolean;
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
	readonly normalized?: CroppedRegion | null;
}

export interface CroppedRegion {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

interface StudioProfileGlobal {
	getProfile?: () => Promise<unknown>;
}

/** Clamp a requested region to the captured frame; null when empty. */
export function clampRegionToFrame(
	region: StudioRegionCropSettings,
	frameWidth: number,
	frameHeight: number,
): CroppedRegion | null {
	if (!Number.isFinite(frameWidth) || !Number.isFinite(frameHeight) || frameWidth <= 0 || frameHeight <= 0) {
		return null;
	}
	const normalized = region.normalized;
	if (
		normalized != null &&
		[normalized.x, normalized.y, normalized.width, normalized.height].every(Number.isFinite) &&
		normalized.width > 0 &&
		normalized.height > 0
	) {
		return clampRegionToFrame(
			{
				enabled: true,
				x: normalized.x * frameWidth,
				y: normalized.y * frameHeight,
				width: normalized.width * frameWidth,
				height: normalized.height * frameHeight,
			},
			frameWidth,
			frameHeight,
		);
	}
	if (![region.x, region.y, region.width, region.height].every(Number.isFinite)) {
		// NaN < 16 is false, so without this the minimum check
		// below passed a NaN rectangle as a valid crop.
		return null;
	}
	// True intersection with the frame, on every side: clamping
	// a negative origin to 0 while keeping the full width
	// shifted the crop into area the user never framed (and a
	// region entirely off-frame to the left became a full-size
	// region pinned to the edge instead of failing closed).
	const x = Math.max(0, Math.floor(region.x));
	const y = Math.max(0, Math.floor(region.y));
	const width = Math.min(Math.floor(region.x + region.width), Math.floor(frameWidth)) - x;
	const height = Math.min(Math.floor(region.y + region.height), Math.floor(frameHeight)) - y;
	// Even dimensions keep H.264 encoders from rescaling odd sizes.
	const evenWidth = width - (width % 2);
	const evenHeight = height - (height % 2);
	if (evenWidth < 16 || evenHeight < 16) return null;
	return {x, y, width: evenWidth, height: evenHeight};
}

/** Named per-frame state of a region-cropped share. */
export type RegionCropFrameState =
	| 'live'
	| 'black-crop-invalid'
	| 'black-source-unavailable'
	| 'ended-source'
	| 'stopped';

export interface RegionCropDiagnostics {
	readonly state: RegionCropFrameState;
	/** How long the current state has held (volatile). The
	 * sender badge waits for a sustained black state so the
	 * start transient / a one-frame resize cannot flash it. */
	readonly stateAgeMs: number;
	readonly liveFrameCount: number;
	/** Frames painted black instead of a frozen/unselected picture. */
	readonly blackFrameCount: number;
	/** Entries into black-crop-invalid (not per-frame). */
	readonly invalidEntryCount: number;
	/** Black -> live returns after having been live once. */
	readonly recoveryCount: number;
	readonly sourceEndedCount: number;
	readonly lastInvalidReason: 'crop-out-of-frame' | 'source-frame-unavailable' | null;
}

export interface RegionCropFrameDecision {
	readonly action: 'draw' | 'black';
	readonly state: RegionCropFrameState;
	/** True only on the frame the state changed (log/surface then). */
	readonly transition: boolean;
}

/**
 * Fail-closed frame gate for one cropped share. Pure state machine
 * (no DOM) so every adjacent entry — start, mid-share invalid,
 * persistent invalid, recovery, source end, stop during invalid —
 * is unit-testable. A null crop or an unavailable source frame
 * decides 'black'; it never decides "keep the previous picture".
 */
export class RegionCropFrameGate {
	private state: RegionCropFrameState = 'black-source-unavailable';
	private stateSinceMs: number;
	private hadLive = false;
	private liveFrameCount = 0;
	private blackFrameCount = 0;
	private invalidEntryCount = 0;
	private recoveryCount = 0;
	private sourceEndedCount = 0;
	private lastInvalidReason: RegionCropDiagnostics['lastInvalidReason'] = null;

	constructor(private now: () => number = () => performance.now()) {
		this.stateSinceMs = this.now();
	}

	private setState(next: RegionCropFrameState): void {
		this.state = next;
		this.stateSinceMs = this.now();
	}

	observe(crop: CroppedRegion | null, sourceReady: boolean): RegionCropFrameDecision {
		if (this.state === 'ended-source' || this.state === 'stopped') {
			return {action: 'black', state: this.state, transition: false};
		}
		const next: RegionCropFrameState =
			crop != null && sourceReady ? 'live' : sourceReady ? 'black-crop-invalid' : 'black-source-unavailable';
		const transition = next !== this.state;
		if (transition) {
			if (next === 'black-crop-invalid') this.invalidEntryCount += 1;
			if (next === 'live' && this.hadLive) this.recoveryCount += 1;
			this.setState(next);
		}
		if (next === 'live') {
			this.hadLive = true;
			this.liveFrameCount += 1;
			return {action: 'draw', state: next, transition};
		}
		this.blackFrameCount += 1;
		this.lastInvalidReason = next === 'black-crop-invalid' ? 'crop-out-of-frame' : 'source-frame-unavailable';
		return {action: 'black', state: next, transition};
	}

	markSourceEnded(): boolean {
		if (this.state === 'ended-source' || this.state === 'stopped') return false;
		this.setState('ended-source');
		this.sourceEndedCount += 1;
		return true;
	}

	markStopped(): boolean {
		if (this.state === 'ended-source' || this.state === 'stopped') return false;
		this.setState('stopped');
		return true;
	}

	snapshot(): RegionCropDiagnostics {
		return {
			state: this.state,
			stateAgeMs: Math.max(0, this.now() - this.stateSinceMs),
			liveFrameCount: this.liveFrameCount,
			blackFrameCount: this.blackFrameCount,
			invalidEntryCount: this.invalidEntryCount,
			recoveryCount: this.recoveryCount,
			sourceEndedCount: this.sourceEndedCount,
			lastInvalidReason: this.lastInvalidReason,
		};
	}
}

let activeRegionCropGate: RegionCropFrameGate | null = null;
let lastRegionCropDiagnostics: RegionCropDiagnostics | null = null;

/**
 * Diagnostics of the current (or most recent) region-cropped
 * share. Counters are volatile per frame: any UI surfacing must
 * keep them out of its material/re-render key and refresh on a
 * cadence instead (がたつき防止), like the other diagnostics.
 */
export function getRegionCropDiagnostics(): RegionCropDiagnostics | null {
	return activeRegionCropGate?.snapshot() ?? lastRegionCropDiagnostics;
}

/** Sustained-black threshold for the sender badge: the gate
 * starts black-source-unavailable until the first live frame,
 * and a display resize can blacken a frame or two; neither may
 * flash a warning. A black state held this long is what
 * receivers are actually seeing. */
export const REGION_CROP_BLACK_BADGE_AFTER_MS = 1_000;

/**
 * Sender-visible badge text for a sustained black region share,
 * or null when there is nothing to warn about (no region share,
 * live, ended/stopped, or black only transiently). The text is
 * state-only — volatile counters/age stay out of it, so a UI
 * refreshing on its existing cadence does not reflow per frame;
 * counters belong in the title/diagnostics line.
 */
export function regionCropBlackBadgeText(
	diagnostics: RegionCropDiagnostics | null,
): string | null {
	if (diagnostics == null) return null;
	if (diagnostics.stateAgeMs < REGION_CROP_BLACK_BADGE_AFTER_MS) return null;
	if (diagnostics.state === 'black-crop-invalid') return '範囲共有 黒画面（範囲外）';
	if (diagnostics.state === 'black-source-unavailable') return '範囲共有 黒画面（映像なし）';
	return null;
}

/**
 * One fixed diagnostics line (settings 音声ブリッジ診断): the
 * row exists in every state — never conducted, live, black,
 * ended — so its appearance cannot shift the rows around it.
 * Counters are volatile; the host refreshes on its tick and
 * keeps them out of any material key.
 */
export function formatRegionCropDiagnostics(
	diagnostics: RegionCropDiagnostics | null,
): string {
	if (diagnostics == null) return '範囲共有: 未実施';
	const stateText =
		diagnostics.state === 'live'
			? '正常'
			: diagnostics.state === 'black-crop-invalid'
				? '黒画面（範囲外）'
				: diagnostics.state === 'black-source-unavailable'
					? '黒画面（映像なし）'
					: diagnostics.state === 'ended-source'
						? '終了（ソース終了）'
						: '停止';
	return (
		`範囲共有: ${stateText}（${diagnostics.state}）` +
		`／黒画面${diagnostics.blackFrameCount}フレーム・範囲外遷移${diagnostics.invalidEntryCount}回` +
		`・復帰${diagnostics.recoveryCount}回・ソース終了${diagnostics.sourceEndedCount}回`
	);
}

function parseRegionSettings(raw: unknown): StudioRegionCropSettings | null {
	if (raw == null || typeof raw !== 'object') return null;
	const profile = (raw as {profile?: unknown}).profile ?? raw;
	if (profile == null || typeof profile !== 'object') return null;
	const settings = (profile as {settings?: Record<string, unknown>}).settings;
	if (settings == null || typeof settings !== 'object') return null;
	const num = (value: unknown, fallback: number): number =>
		typeof value === 'number' && Number.isFinite(value) ? value : fallback;
	const rawNormalized = settings.screenShareRegionNormalized;
	const normalized =
		rawNormalized != null && typeof rawNormalized === 'object'
			? {
					x: num((rawNormalized as Record<string, unknown>).x, Number.NaN),
					y: num((rawNormalized as Record<string, unknown>).y, Number.NaN),
					width: num((rawNormalized as Record<string, unknown>).width, Number.NaN),
					height: num((rawNormalized as Record<string, unknown>).height, Number.NaN),
				}
			: null;
	return {
		enabled: settings.screenShareRegionEnabled === true,
		x: num(settings.screenShareRegionX, 0),
		y: num(settings.screenShareRegionY, 0),
		width: num(settings.screenShareRegionWidth, 1280),
		height: num(settings.screenShareRegionHeight, 720),
		normalized:
			normalized != null && Object.values(normalized).every(Number.isFinite) ? normalized : null,
	};
}

/**
 * Read the region settings from the studio profile (desktop only).
 * Returns null when the desktop bridge is absent (web) or the profile
 * cannot be read; callers that must fail closed distinguish "bridge
 * absent" via hasStudioProfileBridge().
 */
export function hasStudioProfileBridge(): boolean {
	try {
		const api = (window as unknown as {fluxerStudio?: StudioProfileGlobal}).fluxerStudio;
		return typeof api?.getProfile === 'function';
	} catch {
		return false;
	}
}

export async function loadStudioRegionCropSettings(): Promise<StudioRegionCropSettings | null> {
	if (!hasStudioProfileBridge()) return null;
	const api = (window as unknown as {fluxerStudio?: StudioProfileGlobal}).fluxerStudio;
	const raw = await api?.getProfile?.();
	return parseRegionSettings(raw);
}

/**
 * Wrap a captured display track in a cropped canvas track.
 * Stopping the returned track stops the source capture and the draw
 * loop; the source ending ends the returned track.
 */
export function createRegionCroppedTrack(
	sourceTrack: MediaStreamTrack,
	region: StudioRegionCropSettings,
	frameRate: number | undefined,
): MediaStreamTrack {
	const settings = sourceTrack.getSettings();
	const frameWidth = settings.width ?? 0;
	const frameHeight = settings.height ?? 0;
	const crop = clampRegionToFrame(region, frameWidth, frameHeight);
	if (crop == null) {
		throw new Error(
			`範囲取り込みを適用できません: 指定範囲 (${region.x},${region.y} ${region.width}x${region.height}) がキャプチャ画面 (${frameWidth}x${frameHeight}) の外です。範囲設定を確認してください（全画面共有にはフォールバックしません）。`,
		);
	}
	const video = document.createElement('video');
	video.muted = true;
	video.playsInline = true;
	video.srcObject = new MediaStream([sourceTrack]);
	const canvas = document.createElement('canvas');
	canvas.width = crop.width;
	canvas.height = crop.height;
	const context = canvas.getContext('2d', {alpha: false});
	if (context == null) {
		throw new Error('範囲取り込みを適用できません: canvas 2d コンテキストを作成できませんでした。');
	}
	// First published frame is black until a real cropped frame
	// lands; never a transparent or stale picture.
	context.fillStyle = '#000000';
	context.fillRect(0, 0, canvas.width, canvas.height);
	const fps = frameRate != null && Number.isFinite(frameRate) && frameRate > 0 ? Math.min(frameRate, 60) : 30;
	const stream = canvas.captureStream(fps);
	const croppedTrack = stream.getVideoTracks()[0];
	if (croppedTrack == null) {
		throw new Error('範囲取り込みを適用できません: canvas ストリームを作成できませんでした。');
	}
	croppedTrack.contentHint = sourceTrack.contentHint;
	const gate = new RegionCropFrameGate();
	activeRegionCropGate = gate;
	let raf = 0;
	let stopped = false;
	const paintBlack = (): void => {
		// Keep the last valid crop size: receivers see an explicit
		// black picture at the shared geometry, not a resize, a
		// frozen frame, or unselected area.
		context.fillStyle = '#000000';
		context.fillRect(0, 0, canvas.width, canvas.height);
	};
	const noteTransition = (decision: RegionCropFrameDecision): void => {
		if (!decision.transition) return;
		const snapshot = gate.snapshot();
		// Named state on transitions only: no per-frame log spam,
		// no UI flicker; counters live in getRegionCropDiagnostics.
		// The first live frame of a normal start is not an event.
		if (decision.state === 'live' && snapshot.recoveryCount === 0) return;
		console.warn('[region-crop] frame state changed', snapshot);
	};
	const originalStop = croppedTrack.stop.bind(croppedTrack);
	const stopAll = (): void => {
		if (stopped) return;
		stopped = true;
		cancelAnimationFrame(raf);
		video.pause();
		video.srcObject = null;
		if (sourceTrack.readyState === 'live') sourceTrack.stop();
		if (activeRegionCropGate === gate) activeRegionCropGate = null;
		lastRegionCropDiagnostics = gate.snapshot();
	};
	const handleSourceEnded = (): void => {
		if (stopped) return;
		gate.markSourceEnded();
		console.warn('[region-crop] source ended; ending region share explicitly', gate.snapshot());
		stopAll();
		if (croppedTrack.readyState === 'live') {
			originalStop();
			croppedTrack.dispatchEvent(new Event('ended'));
		}
	};
	const draw = (): void => {
		if (stopped) return;
		if (sourceTrack.readyState !== 'live') {
			// Source ended without (or before) its 'ended' event:
			// explicit end, same as the event path below.
			handleSourceEnded();
			return;
		}
		if (croppedTrack.readyState !== 'live') {
			// Published track ended outside stop(): release the
			// source capture instead of drawing into the void.
			gate.markStopped();
			stopAll();
			return;
		}
		const sourceReady =
			!sourceTrack.muted && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0;
		// Re-clamp per frame: the source may resize (window drag,
		// display switch) under a fixed region.
		const live = sourceReady ? clampRegionToFrame(region, video.videoWidth, video.videoHeight) : null;
		const decision = gate.observe(live, sourceReady);
		noteTransition(decision);
		if (decision.action === 'draw' && live != null) {
			if (canvas.width !== live.width || canvas.height !== live.height) {
				canvas.width = live.width;
				canvas.height = live.height;
			}
			context.drawImage(video, live.x, live.y, live.width, live.height, 0, 0, live.width, live.height);
		} else {
			// Crop null / source frame unavailable mid-share: paint
			// black every frame. Skipping the paint (the old code)
			// left the last cropped frame on the canvas and
			// captureStream kept publishing it as if live.
			paintBlack();
		}
		raf = requestAnimationFrame(draw);
	};
	sourceTrack.addEventListener('ended', handleSourceEnded);
	croppedTrack.stop = (): void => {
		if (!stopped) {
			gate.markStopped();
			stopAll();
		}
		originalStop();
	};
	void video.play().catch(() => undefined);
	raf = requestAnimationFrame(draw);
	return croppedTrack;
}
