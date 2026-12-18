// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Debounced profile persistence (operation-delay fix).
 *
 * A continuous drag (fader / pan / preamp / built-in knob) edits the
 * profile every ~80-150 ms so the native engine tracks the pointer.
 * Persisting every one of those edits meant a full profile write +
 * fsync + backup rotation per tick, on the Electron main thread.
 * Now the engine is configured immediately from the in-memory
 * profile (signal path unchanged) and only the disk write is
 * deferred: edits coalesce, one save lands after a quiet period
 * (drag end), and explicit flushes (discrete edit, screen
 * transition, app exit) persist at once.
 *
 * Revision discipline is unchanged: the pending profile still
 * carries the last persisted revision; the revision only bumps
 * inside the actual persist, so a deferred ack never claims a
 * revision that is not on disk yet.
 *
 * Failure discipline: a failed persist keeps the pending profile
 * and the original error, and retries automatically with
 * exponential backoff (1 s, 2 s, 4 s, ... capped at 30 s) until
 * it lands; success clears the failure state. Scheduling a newer
 * edit while a retry is armed only replaces the pending profile
 * — it never cancels or shortens the backoff, so no save path
 * (panel drag ticks, settings, Discord, picker, plugin state,
 * editor position) can turn a failing write into a tight loop.
 * Nothing is silently dropped or replaced by a generic message.
 */

/** Exponential save-retry delay for attempt 1, 2, 3, ... */
export function saveRetryDelayMs(attempt: number): number {
	return Math.min(1000 * 2 ** Math.max(0, attempt - 1), 30_000);
}

export interface DeferredProfileSaveOptions<P> {
	/** Quiet period after the last edit before persisting. */
	readonly delayMs: number;
	/**
	 * Upper bound on deferral during one unbroken edit stream, so a
	 * marathon drag still reaches disk periodically instead of only
	 * at the very end. Far above any normal drag.
	 */
	readonly maxWaitMs: number;
	/** Persist now; returns the persisted profile (revision bumped). */
	readonly persist: (profile: P) => P;
	/** Called after a timer/flush persist succeeds. */
	readonly onPersisted?: (profile: P) => void;
	/** Called when a timer persist fails; pending is retained. */
	readonly onError?: (error: unknown) => void;
}

export class DeferredProfileSave<P> {
	private readonly options: DeferredProfileSaveOptions<P>;
	private pendingProfile: P | null = null;
	private timer: ReturnType<typeof setTimeout> | null = null;
	private firstPendingAtMs: number | null = null;
	private lastErrorValue: unknown = null;
	private retryAttempt = 0;
	private retryTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(options: DeferredProfileSaveOptions<P>) {
		this.options = options;
	}

	/** Latest not-yet-persisted profile, or null when disk is current. */
	get pending(): P | null {
		return this.pendingProfile;
	}

	/** Original error of the last failed persist, if any. */
	get lastError(): unknown {
		return this.lastErrorValue;
	}

	/** Consecutive failed persists since the last success. */
	get failureCount(): number {
		return this.retryAttempt;
	}

	private clearRetryTimer(): void {
		if (this.retryTimer != null) clearTimeout(this.retryTimer);
		this.retryTimer = null;
	}

	private armRetryTimer(): void {
		this.clearRetryTimer();
		if (this.pendingProfile == null) return;
		this.retryTimer = setTimeout(() => {
			this.retryTimer = null;
			try {
				this.flush();
			} catch (error) {
				this.options.onError?.(error);
			}
		}, saveRetryDelayMs(this.retryAttempt));
		this.retryTimer.unref?.();
	}

	/**
	 * Replace the pending profile and restart the quiet-period
	 * timer (debounce, not throttle: a continuous drag never
	 * persists mid-drag). The max-wait cap still bounds how long
	 * one unbroken stream can defer.
	 */
	schedule(profile: P): void {
		if (this.retryAttempt > 0) {
			// A persist already failed and the exponential-backoff
			// retry is armed: a newer edit only replaces the
			// pending profile, it must not cancel the backoff and
			// re-arm the short debounce. Drag ticks schedule every
			// ~80/150 ms, so cancelling here turned a failing disk
			// write into a full write+fsync attempt per tick once
			// maxWait had elapsed (wait computed as 0). The armed
			// retry flushes the latest pending profile; explicit
			// flush() (drag end / exit) still tries at once.
			this.pendingProfile = profile;
			if (this.timer != null) clearTimeout(this.timer);
			this.timer = null;
			if (this.retryTimer == null) this.armRetryTimer();
			return;
		}
		const now = Date.now();
		if (this.pendingProfile == null || this.firstPendingAtMs == null) {
			this.firstPendingAtMs = now;
		}
		this.pendingProfile = profile;
		if (this.timer != null) clearTimeout(this.timer);
		const elapsed = now - this.firstPendingAtMs;
		const wait = Math.max(0, Math.min(this.options.delayMs, this.options.maxWaitMs - elapsed));
		this.timer = setTimeout(() => {
			this.timer = null;
			try {
				this.flush();
			} catch (error) {
				// Pending + original error retained; flush()
				// already armed the exponential-backoff retry.
				this.options.onError?.(error);
			}
		}, wait);
		this.timer.unref?.();
	}

	/**
	 * Persist the pending profile now (drag end commit, discrete
	 * edit, screen transition, app exit). Returns the persisted
	 * profile, or null when nothing was pending. On failure the
	 * pending profile and original error are retained and the
	 * error is rethrown to the caller.
	 */
	flush(): P | null {
		if (this.timer != null) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		this.clearRetryTimer();
		const pending = this.pendingProfile;
		if (pending == null) return null;
		try {
			const persisted = this.options.persist(pending);
			this.lastErrorValue = null;
			this.retryAttempt = 0;
			if (this.pendingProfile === pending) {
				this.pendingProfile = null;
				this.firstPendingAtMs = null;
			} else if (this.pendingProfile != null && this.timer == null && this.retryTimer == null) {
				// persist() reentrantly scheduled a newer edit:
				// it is not on disk yet, so the outer success
				// must not wipe it. Its own schedule normally
				// armed a timer; re-arm only if none survived
				// (a schedule during a retry flush arms the
				// retry timer, which now flushes it as a
				// normal pending profile).
				this.schedule(this.pendingProfile);
			}
			this.options.onPersisted?.(persisted);
			return persisted;
		} catch (error) {
			this.lastErrorValue = error;
			this.retryAttempt += 1;
			this.armRetryTimer();
			throw error;
		}
	}

	/**
	 * An external save just persisted a profile that already
	 * includes the pending edits (its merge base was the pending
	 * profile), so the deferred write is no longer needed.
	 */
	adoptPersisted(): void {
		if (this.timer != null) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		this.clearRetryTimer();
		this.pendingProfile = null;
		this.firstPendingAtMs = null;
		this.lastErrorValue = null;
		this.retryAttempt = 0;
	}
}
