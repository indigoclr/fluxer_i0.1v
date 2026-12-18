// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Single-owner lease for the legacy global key hook.
 *
 * Main keeps a per-window refcount (`starts` in
 * LegacyGlobalKeyHookIpc): every `global-key-hook-start`
 * acquires one reference and every `global-key-hook-stop`
 * releases one, because independent renderer owners (the
 * keybind manager and the keybind recorder capture) share
 * the window. This owner must therefore acquire exactly
 * once per started episode and release exactly once:
 *
 * - Concurrent starts join one flight. The old boolean flag
 *   was only set after the start IPC resolved, so two
 *   overlapping starts each acquired a main reference and
 *   each subscribed its own event listeners, while the
 *   single stop released one reference — the hook (and its
 *   raw key/mouse event stream) stayed wanted in main with
 *   no owner left to release it.
 * - A stop landing while a start is in flight (destroy
 *   during the start IPC) invalidates that flight by
 *   generation: when the start lands it releases the
 *   reference it just acquired and never subscribes, so a
 *   torn-down manager cannot resurrect the hook behind the
 *   stop. A start requested after that stop queues a fresh
 *   flight behind the abandoned one instead of joining it
 *   and inheriting its failure.
 * - `onStarted` runs only for a start that is still current
 *   when it lands; `onStopped` runs once per started
 *   episode, before the reference is released.
 */

export interface GlobalKeyHookLeaseDeps {
	/** Acquire one main reference; false = hook unavailable. */
	readonly start: () => Promise<boolean>;
	/** Release one main reference. */
	readonly stop: () => void | Promise<void>;
	/** Subscribe listeners for a landed, current start. */
	readonly onStarted?: () => void;
	/** Unsubscribe listeners for a started episode. */
	readonly onStopped?: () => void;
}

export class GlobalKeyHookLease {
	private readonly deps: GlobalKeyHookLeaseDeps;
	private started = false;
	private generation = 0;
	private flight: Promise<boolean> | null = null;
	private flightGeneration = -1;

	constructor(deps: GlobalKeyHookLeaseDeps) {
		this.deps = deps;
	}

	get isStarted(): boolean {
		return this.started;
	}

	start(): Promise<boolean> {
		if (this.started) return Promise.resolve(true);
		if (this.flight != null) {
			if (this.flightGeneration === this.generation) return this.flight;
			// The in-flight start was abandoned by a stop; a
			// fresh intent must not join it and inherit the
			// abandonment. Queue behind its release.
			return this.flight.then(() => this.start());
		}
		const generation = this.generation;
		this.flightGeneration = generation;
		const flight = (async (): Promise<boolean> => {
			let acquired = false;
			try {
				acquired = await this.deps.start();
			} catch {
				acquired = false;
			}
			if (!acquired) return false;
			if (generation !== this.generation) {
				// Stopped while starting: release the reference
				// this flight just acquired, exactly once, and
				// never subscribe listeners for a dead episode.
				await this.releaseReference();
				return false;
			}
			this.started = true;
			try {
				this.deps.onStarted?.();
			} catch {
				this.started = false;
				await this.releaseReference();
				return false;
			}
			// A stop issued reentrantly from onStarted already
			// released the episode; report its outcome, not
			// the start's.
			return this.started;
		})();
		this.flight = flight;
		void flight.finally(() => {
			if (this.flight === flight) this.flight = null;
		});
		return flight;
	}

	stop(): void {
		this.generation += 1;
		if (!this.started) return;
		this.started = false;
		this.deps.onStopped?.();
		void this.releaseReference();
	}

	private async releaseReference(): Promise<void> {
		try {
			await this.deps.stop();
		} catch {
			// Release is best-effort IPC; the window-destroy
			// detach in main is the backstop for a lost stop.
		}
	}
}
