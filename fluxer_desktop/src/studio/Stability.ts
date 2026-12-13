// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Stability helpers shared by the studio paths. The design rule: a
 * failing optional path (Discord, VST3 helper, DAW capture) must never
 * take the Fluxer call down, and retries must back off instead of
 * hammering. Everything here is pure and unit-tested.
 */

/** Exponential backoff with cap and jitter, for reconnect attempts. */
export function reconnectDelayMs(attempt: number, options: {baseMs?: number; maxMs?: number; jitter?: number} = {}): number {
	const base = options.baseMs ?? 1000;
	const max = options.maxMs ?? 60000;
	const jitter = options.jitter ?? 0.2;
	const exponential = Math.min(max, base * 2 ** Math.max(0, attempt));
	// Deterministic jitter from the attempt count keeps tests stable;
	// callers may pass their own random source via jitter=0.
	const factor = 1 + jitter * (((attempt * 37) % 10) / 10 - 0.5) * 2;
	return Math.round(exponential * factor);
}

/** Circuit breaker: opens after repeated failures, half-opens after cooldown. */
export class CircuitBreaker {
	private failures = 0;
	private openedAt: number | null = null;
	private readonly threshold: number;
	private readonly cooldownMs: number;

	public constructor(options: {threshold?: number; cooldownMs?: number} = {}) {
		this.threshold = options.threshold ?? 3;
		this.cooldownMs = options.cooldownMs ?? 30000;
	}

	public canAttempt(now: number): boolean {
		if (this.openedAt == null) return true;
		return now - this.openedAt >= this.cooldownMs;
	}

	public recordSuccess(): void {
		this.failures = 0;
		this.openedAt = null;
	}

	public recordFailure(now: number): void {
		this.failures++;
		if (this.failures >= this.threshold) {
			this.openedAt = now;
		}
	}

	public get isOpen(): boolean {
		return this.openedAt != null;
	}
}

/**
 * Watchdog for realtime helpers: if no heartbeat arrives within the
 * window, the path is considered dead and the caller falls back
 * (dry bypass / silence-free mute) instead of hanging.
 */
export class HeartbeatWatchdog {
	private lastBeat: number;
	private readonly windowMs: number;

	public constructor(windowMs = 3000, now = 0) {
		this.windowMs = windowMs;
		this.lastBeat = now;
	}

	public beat(now: number): void {
		this.lastBeat = now;
	}

	public isAlive(now: number): boolean {
		return now - this.lastBeat <= this.windowMs;
	}
}
