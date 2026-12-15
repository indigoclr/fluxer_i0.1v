// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Wayland xdg-desktop-portal display-media resolution.
 *
 * Reachability contract: the portal owns source selection, so
 * this hop has exactly three named outcomes — a chosen source,
 * an empty/error answer, or the deadline. The deadline sits
 * just inside the renderer's 90 s start/switch mutation
 * deadline (ScreenShareStartFlow) so a hung or abandoned
 * portal dialog fails here with a named reason instead of
 * settling late behind the renderer's timeout message; a
 * source that arrives after the deadline is discarded, never
 * shared. The surface preference is bound to the next request
 * only and expires, so a start that dies before reaching
 * getDisplayMedia cannot leak its window/monitor preference
 * into a later, unrelated share.
 */

export type DisplayMediaPortalSurfacePreference = 'window' | 'monitor';

export type WaylandPortalUnavailableReason = 'empty' | 'error' | 'timeout';

export const WAYLAND_PORTAL_TIMEOUT_MS = 85_000;
export const WAYLAND_PORTAL_PREFERENCE_TTL_MS = 15_000;

export class WaylandPortalPreferenceSlot {
	private preference: DisplayMediaPortalSurfacePreference | null = null;
	private expiresAtMs = 0;

	set(preference: DisplayMediaPortalSurfacePreference, nowMs: number = Date.now()): void {
		this.preference = preference;
		this.expiresAtMs = nowMs + WAYLAND_PORTAL_PREFERENCE_TTL_MS;
	}

	consume(nowMs: number = Date.now()): DisplayMediaPortalSurfacePreference | null {
		const preference = this.preference;
		this.preference = null;
		if (preference === null || nowMs > this.expiresAtMs) return null;
		return preference;
	}
}

export interface WaylandPortalResolutionContext<Source> {
	readonly requestId: string;
	readonly preference: DisplayMediaPortalSurfacePreference | null;
	readonly getSources: (
		preference: DisplayMediaPortalSurfacePreference | null,
	) => Promise<ReadonlyArray<Source>>;
	readonly notifyUnavailable: (requestId: string, reason: WaylandPortalUnavailableReason) => void;
	readonly timeoutMs?: number;
	readonly log?: (message: string, detail: Record<string, unknown>) => void;
}

export async function resolveWaylandPortalDisplayMedia<Source>(
	context: WaylandPortalResolutionContext<Source>,
): Promise<{video: Source} | null> {
	const {requestId, preference, getSources, notifyUnavailable} = context;
	const timeoutMs = context.timeoutMs ?? WAYLAND_PORTAL_TIMEOUT_MS;
	let timer: ReturnType<typeof setTimeout> | null = null;
	const deadline = new Promise<'timeout'>((resolve) => {
		timer = setTimeout(() => resolve('timeout'), timeoutMs);
		// The portal wait must never keep the app process alive.
		(timer as {unref?: () => void}).unref?.();
	});
	let sources: ReadonlyArray<Source> | 'timeout';
	try {
		sources = await Promise.race([getSources(preference), deadline]);
	} catch (error) {
		context.log?.('[DisplayMedia] xdg-desktop-portal picker failed', {requestId, preference, error});
		notifyUnavailable(requestId, 'error');
		return null;
	} finally {
		if (timer !== null) clearTimeout(timer);
	}
	if (sources === 'timeout') {
		context.log?.('[DisplayMedia] xdg-desktop-portal picker timed out', {requestId, preference, timeoutMs});
		notifyUnavailable(requestId, 'timeout');
		return null;
	}
	const video = sources[0] ?? null;
	if (!video) {
		context.log?.('[DisplayMedia] xdg-desktop-portal returned no source', {requestId, preference});
		notifyUnavailable(requestId, 'empty');
		return null;
	}
	return {video};
}
