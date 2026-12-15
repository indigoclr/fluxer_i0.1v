// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Single owner of `listShareInputs` enumeration.
 *
 * The strip I/O selectors, the audio-share candidate list and
 * the mic device sync all read the same capture / render /
 * process lists. When each surface enumerated on its own, one
 * bridge failure surfaced as several independent errors (fixed
 * strip, additional strip, Master I/O detect) and concurrent
 * or sequential mounts raced separate enumerations. All
 * callers now share this owner's one in-flight enumeration,
 * one normalized error and one short-lived result:
 *
 * - Concurrent callers share the in-flight enumeration.
 * - A settled result is reused briefly (success 2 s, matching
 *   the main-process cache; outright failure 5 s) so sequential
 *   mounts neither re-enumerate nor re-report the same failure
 *   per surface. The TTLs are short enough that a newly
 *   plugged device appears on the next mount after expiry,
 *   and an explicit I/O detect (`force`) always re-enumerates
 *   immediately, cache or not.
 * - A hung bridge call times out into the one normalized
 *   error instead of poisoning the single flight forever;
 *   the late result is generation-checked and can never
 *   overwrite a newer enumeration's result.
 *
 * Display ownership stays with the caller (the mixer shows
 * the error once, on the Master I/O detect line).
 */

export interface ShareInputsEnumeration {
	/** Raw bridge payload, null when enumeration failed outright. */
	raw: Record<string, unknown> | null;
	/** Normalized failure detail, null on success. A payload may
	 * carry both lists and an error (partial failure): callers
	 * that can use the lists do, and the error is still reported
	 * once by the display owner. */
	error: string | null;
}

export interface ShareInputsEnumerationOptions {
	/** Explicit I/O detect: bypass the settled-result cache and
	 * re-enumerate now. An enumeration already in flight is
	 * fresh enough and is joined instead of duplicated. */
	force?: boolean;
}

/** Success reuse window; matches the main-process 2 s cache so
 * a newly plugged device is missed for at most this long
 * (explicit I/O detect bypasses it entirely). */
export const SHARE_INPUTS_SUCCESS_CACHE_MS = 2_000;
/** Outright-failure reuse window: sequential mounts share the
 * one failure instead of re-enumerating (and re-failing) per
 * surface. Explicit I/O detect bypasses it. */
export const SHARE_INPUTS_FAILURE_CACHE_MS = 5_000;
/** Hung-enumeration timeout. The main process bounds the
 * engine `list-audio` exec at 15 s; this sits above that so a
 * slow-but-legit enumeration is not cut off, while a truly
 * hung bridge still resolves into the normalized error. */
export const SHARE_INPUTS_ENUMERATION_TIMEOUT_MS = 20_000;

interface ShareInputsBridge {
	listShareInputs(): Promise<unknown>;
}

function shareInputsBridge(): ShareInputsBridge | null {
	try {
		const api = (window as unknown as {fluxerStudio?: Partial<ShareInputsBridge>}).fluxerStudio;
		if (api != null && typeof api.listShareInputs === 'function') {
			return api as ShareInputsBridge;
		}
	} catch {
		// Bridge access must never break device selection.
	}
	return null;
}

let inFlight: {bridge: ShareInputsBridge; promise: Promise<ShareInputsEnumeration>} | null = null;
let settled: {
	bridge: ShareInputsBridge | null;
	result: ShareInputsEnumeration;
	atMs: number;
	ttlMs: number;
} | null = null;
/** Enumeration generation: only the newest enumeration may
 * publish its result as the settled one. A timed-out call
 * resolving late must not overwrite a newer result. */
let enumerationGeneration = 0;

function cacheTtlMs(result: ShareInputsEnumeration): number {
	// Partial failure (lists + error) is cached like a success:
	// the lists are usable and a retry may complete them.
	return result.error != null && result.raw == null ? SHARE_INPUTS_FAILURE_CACHE_MS : SHARE_INPUTS_SUCCESS_CACHE_MS;
}

/**
 * Enumerate share inputs through the single owner. See the
 * module comment for the sharing / cache / force contract.
 */
export function enumerateShareInputs(options: ShareInputsEnumerationOptions = {}): Promise<ShareInputsEnumeration> {
	const api = shareInputsBridge();
	// A different bridge object is a different enumeration
	// source (bridge injected/replaced): never serve it the
	// previous bridge's result or join its flight. The same
	// holds when the bridge disappears (api null): the old
	// flight is superseded, so drop it from the single-flight
	// slot at once. Leaving it there let a later call with the
	// same bridge object rejoin the superseded flight — and,
	// once that flight settled under an older generation,
	// join its settled promise forever, so even an explicit
	// I/O detect never re-enumerated. Callers already holding
	// the old promise still receive its result; its late
	// settle is generation-checked below and cannot publish
	// over, or clear, a newer flight.
	if (inFlight != null && (api == null || inFlight.bridge !== api)) inFlight = null;
	if (inFlight != null && api != null && inFlight.bridge === api) return inFlight.promise;
	if (
		options.force !== true &&
		settled != null &&
		settled.bridge === api &&
		Date.now() - settled.atMs < settled.ttlMs
	) {
		return Promise.resolve(settled.result);
	}
	const generation = ++enumerationGeneration;
	if (api == null) {
		const result: ShareInputsEnumeration = {
			raw: null,
			error: '入力一覧APIを利用できません（デスクトップ版のみ）。現在の入力は保持されます。',
		};
		settled = {bridge: null, result, atMs: Date.now(), ttlMs: cacheTtlMs(result)};
		return Promise.resolve(result);
	}
	const promise = (async (): Promise<ShareInputsEnumeration> => {
		let timeout: ReturnType<typeof setTimeout> | null = null;
		try {
			const raw = (await Promise.race([
				api.listShareInputs(),
				new Promise<never>((_resolve, reject) => {
					timeout = setTimeout(() => {
						reject(
							new Error(
								`入力一覧の取得が${Math.round(SHARE_INPUTS_ENUMERATION_TIMEOUT_MS / 1000)}秒でタイムアウトしました`,
							),
						);
					}, SHARE_INPUTS_ENUMERATION_TIMEOUT_MS);
					// A pending enumeration must not keep a
					// headless/test process alive on its own.
					(timeout as {unref?: () => void}).unref?.();
				}),
			])) as Record<string, unknown> | null;
			if (raw == null || typeof raw !== 'object') {
				return {raw: null, error: '入力一覧を取得できませんでした（現在の入力は保持されます）'};
			}
			return {
				raw,
				error: typeof raw.error === 'string' && raw.error !== '' ? raw.error : null,
			};
		} catch (loadError) {
			return {
				raw: null,
				error: `入力一覧を取得できませんでした: ${loadError instanceof Error ? loadError.message : String(loadError)}（現在の入力は保持されます）`,
			};
		} finally {
			if (timeout != null) clearTimeout(timeout);
		}
	})().then((result) => {
		// Release the single-flight slot whenever this flight
		// is still the one occupying it, even if a newer
		// generation superseded it (bridge replaced / api
		// null): gating the release on the generation left a
		// settled superseded flight in the slot, and every
		// later call with that bridge joined it instead of
		// enumerating. The promise identity check keeps a
		// late settle from clearing a newer flight.
		if (inFlight?.promise === promise) inFlight = null;
		// Publish only if still the newest enumeration: a
		// timed-out flight resolving late (its race already
		// settled, so this runs for the timeout result) or a
		// superseded bridge's flight must not rewind the
		// settled result.
		if (generation === enumerationGeneration) {
			settled = {bridge: api, result, atMs: Date.now(), ttlMs: cacheTtlMs(result)};
		}
		return result;
	});
	inFlight = {bridge: api, promise};
	return promise;
}
