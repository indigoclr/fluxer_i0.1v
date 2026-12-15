// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Single owner of `listShareInputs` enumeration.
 *
 * The strip I/O selectors, the audio-share candidate list and
 * the mic device sync all read the same capture / render /
 * process lists. When each surface enumerated on its own, one
 * bridge failure surfaced as several independent errors (fixed
 * strip, additional strip, Master I/O detect) and concurrent
 * mounts raced separate enumerations. Concurrent callers now
 * share one in-flight enumeration and one normalized error;
 * display ownership stays with the caller (the mixer shows the
 * error once, on the Master I/O detect line).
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

let inFlight: Promise<ShareInputsEnumeration> | null = null;

/**
 * Enumerate share inputs, sharing one in-flight call between
 * concurrent callers. There is no result cache: a later mount
 * or an explicit I/O detect re-enumerates so newly plugged
 * devices appear; an enumeration already in flight is fresh
 * enough for every concurrent caller.
 */
export function enumerateShareInputs(): Promise<ShareInputsEnumeration> {
	if (inFlight != null) return inFlight;
	const api = shareInputsBridge();
	if (api == null) {
		return Promise.resolve({
			raw: null,
			error: '入力一覧APIを利用できません（デスクトップ版のみ）。現在の入力は保持されます。',
		});
	}
	inFlight = (async (): Promise<ShareInputsEnumeration> => {
		try {
			const raw = (await api.listShareInputs()) as Record<string, unknown> | null;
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
			inFlight = null;
		}
	})();
	return inFlight;
}
