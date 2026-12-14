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
	const x = Math.max(0, Math.floor(region.x));
	const y = Math.max(0, Math.floor(region.y));
	const width = Math.min(Math.floor(region.width), Math.floor(frameWidth) - x);
	const height = Math.min(Math.floor(region.height), Math.floor(frameHeight) - y);
	// Even dimensions keep H.264 encoders from rescaling odd sizes.
	const evenWidth = width - (width % 2);
	const evenHeight = height - (height % 2);
	if (evenWidth < 16 || evenHeight < 16) return null;
	return {x, y, width: evenWidth, height: evenHeight};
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
	const fps = frameRate != null && Number.isFinite(frameRate) && frameRate > 0 ? Math.min(frameRate, 60) : 30;
	const stream = canvas.captureStream(fps);
	const croppedTrack = stream.getVideoTracks()[0];
	if (croppedTrack == null) {
		throw new Error('範囲取り込みを適用できません: canvas ストリームを作成できませんでした。');
	}
	croppedTrack.contentHint = sourceTrack.contentHint;
	let raf = 0;
	let stopped = false;
	const draw = (): void => {
		if (stopped) return;
		if (video.readyState >= 2 && video.videoWidth > 0) {
			// Re-clamp per frame: the source may resize (window drag,
			// display switch) under a fixed region.
			const live = clampRegionToFrame(region, video.videoWidth, video.videoHeight);
			if (live != null) {
				if (canvas.width !== live.width || canvas.height !== live.height) {
					canvas.width = live.width;
					canvas.height = live.height;
				}
				context.drawImage(video, live.x, live.y, live.width, live.height, 0, 0, live.width, live.height);
			}
		}
		raf = requestAnimationFrame(draw);
	};
	void video.play().catch(() => undefined);
	raf = requestAnimationFrame(draw);
	const stopAll = (): void => {
		if (stopped) return;
		stopped = true;
		cancelAnimationFrame(raf);
		video.pause();
		video.srcObject = null;
		if (sourceTrack.readyState === 'live') sourceTrack.stop();
	};
	sourceTrack.addEventListener('ended', () => {
		stopAll();
		if (croppedTrack.readyState === 'live') {
			croppedTrack.stop();
			croppedTrack.dispatchEvent(new Event('ended'));
		}
	});
	const originalStop = croppedTrack.stop.bind(croppedTrack);
	croppedTrack.stop = (): void => {
		stopAll();
		originalStop();
	};
	return croppedTrack;
}
