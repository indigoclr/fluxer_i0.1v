// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Bounded teardown for the Gate 0 standard voice lifecycle.
 *
 * Disconnect must always finish: a screen-share stop, room
 * teardown or studio cleanup that rejects, throws or hangs
 * must not leave the UI stuck connected/connecting. The final
 * state clear runs exactly once, after completion, failure or
 * timeout. A late teardown completion is observed (so it
 * cannot become an unhandled rejection) but cannot resurrect
 * the cleared state.
 */
export type BoundedTeardownResult = 'completed' | 'failed' | 'timeout';

export interface BoundedTeardownOptions {
	readonly timeoutMs: number;
	readonly teardown: () => Promise<void> | void;
	readonly clear: () => void;
	readonly onError?: (error: unknown) => void;
	readonly onTimeout?: () => void;
}

export async function runBoundedTeardown(options: BoundedTeardownOptions): Promise<BoundedTeardownResult> {
	let timer: ReturnType<typeof setTimeout> | null = null;
	let result: BoundedTeardownResult = 'completed';
	try {
		const teardown = Promise.resolve()
			.then(options.teardown)
			.then(
				() => 'completed' as const,
				(error: unknown) => {
					options.onError?.(error);
					return 'failed' as const;
				},
			);
		const timeout = new Promise<'timeout'>((resolve) => {
			timer = setTimeout(() => resolve('timeout'), Math.max(0, options.timeoutMs));
		});
		result = await Promise.race([teardown, timeout]);
		if (result === 'timeout') options.onTimeout?.();
	} catch (error) {
		// Defensive: teardown rejection is handled above, but a
		// throwing error/timeout callback must not skip clearing.
		result = 'failed';
		try {
			options.onError?.(error);
		} catch {
			// Clearing below is the invariant.
		}
	} finally {
		if (timer != null) clearTimeout(timer);
		options.clear();
	}
	return result;
}

/** Reject with a timeout error; late settlement is observed. */
export async function withVoiceTimeout<T>(
	promise: Promise<T>,
	timeoutMs: number,
	message: string,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | null = null;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => reject(new Error(message)), Math.max(0, timeoutMs));
			}),
		]);
	} finally {
		if (timer != null) clearTimeout(timer);
		// If the timeout won, a late rejection must not surface
		// as an unhandled rejection.
		void promise.catch(() => undefined);
	}
}
