// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Deterministic clock for the bridge integration tests.
 *
 * Those tests feed 5 ms PCM frames from a real setInterval
 * and the publish gate rightly refuses a feed whose measured
 * inter-frame gaps are sustained/severe jitter (>50 ms gaps,
 * 5 per 500 ms window, or one >250 ms gap). On a CPU-starved
 * runner the feeder itself is starved, so the gate refusal is
 * correct product behaviour against a broken test feed — the
 * suite flakes with pcm-jitter-invalid even though nothing
 * regressed. Faking the whole decision clock (timers, Date,
 * performance) makes the feeder deliver frames exactly 5 ms
 * apart in fake time regardless of host load, while every
 * product threshold stays exactly as shipped. Real-time
 * behaviour of the gate itself is covered by the pure meter
 * tests (StudioPcmContent.test.ts) with injected timestamps.
 *
 * Waits become fake-time pumps: advance in steps until the
 * condition holds or the fake budget is spent. A step may
 * span several feeder periods; fake timers fire at their
 * exact scheduled fake times, so frame gaps stay 5 ms.
 */
import {vi} from 'vitest';

const PUMP_STEP_MS = 50;

/** Install the fake decision clock. Starts away from 0 so
 * the bridge's 0 = never sentinels stay distinct (fake
 * performance.now() starts at exactly 0). */
export function installStudioBridgeFakeTime(): void {
	vi.useFakeTimers({
		now: 1_000_000,
		toFake: [
			'setTimeout',
			'clearTimeout',
			'setInterval',
			'clearInterval',
			'setImmediate',
			'clearImmediate',
			'Date',
			'performance',
		],
	});
	vi.advanceTimersByTime(60_000);
}

export function restoreStudioBridgeRealTime(): void {
	vi.useRealTimers();
}

/** Advance fake time by ms, flushing microtasks between
 * timer firings (feeder frames, retry ticks, publish
 * timeouts all land at their scheduled fake times). */
export async function advanceStudioBridgeFakeTime(ms: number): Promise<void> {
	await vi.advanceTimersByTimeAsync(ms);
}

/**
 * Pump fake time until assertion passes or the fake budget
 * (timeout, default 1 s like vi.waitFor) is spent. The
 * timeout failure names the internal publish state (06
 * condition): a bare assertion timeout cannot tell
 * rate-invalid refusal from a dead bridge, so the failure
 * message carries the full publishCounters snapshot.
 */
export async function waitForPublish(
	handle: {publishCounters(): unknown},
	assertion: () => void,
	options?: {timeout?: number; interval?: number},
): Promise<void> {
	await pumpUntil(assertion, options?.timeout ?? 1_000, () =>
		`publishCounters=${JSON.stringify(handle.publishCounters())}`,
	);
}

/**
 * Pump fake time until assertion passes or the fake budget
 * (timeout, default 1 s like vi.waitFor) is spent, for the
 * lifecycle/sound tests whose product timers (proof poll,
 * watchdog, backoff, debounce) are the decision clock.
 * Unlike vi.waitFor under fake timers — which ticks on real
 * timers and advances fake time one interval per real tick,
 * so a CPU-starved runner coalesces ticks and the fake
 * budget still expires in wall time — this never waits on
 * the wall clock: the budget is exactly the nominal product
 * time the assertion may take, so a failure means the
 * product missed its own deadline, not that the host was
 * busy. `state` is snapshotted into the failure message.
 * Not for waits on real I/O (dynamic import, IPC): fake
 * time racing ahead of a real load can fire product
 * deadlines the load would have beaten.
 */
export async function waitForStudioFakeTime(
	assertion: () => void,
	options?: {timeout?: number; state?: () => unknown},
): Promise<void> {
	await pumpUntil(
		assertion,
		options?.timeout ?? 1_000,
		options?.state == null ? null : () => `state=${JSON.stringify(options.state?.())}`,
	);
}

async function pumpUntil(
	assertion: () => void,
	timeout: number,
	failureDetail: (() => string) | null,
): Promise<void> {
	let elapsed = 0;
	for (;;) {
		try {
			assertion();
			return;
		} catch (error) {
			if (elapsed >= timeout) {
				const detail = error instanceof Error ? error.message : String(error);
				throw new Error(
					failureDetail == null ? detail : `${detail}\n${failureDetail()}`,
					{cause: error},
				);
			}
		}
		const step = Math.min(PUMP_STEP_MS, timeout - elapsed);
		await vi.advanceTimersByTimeAsync(step);
		elapsed += step;
	}
}

/**
 * Pump fake time until promise settles, then return/throw
 * its result. Directly awaiting a bridge call under fake
 * timers deadlocks whenever the call waits on a timer
 * (publish timeout, activation retry spacing); pumping is
 * the fake-time equivalent of letting wall time pass.
 * Returns the fake milliseconds spent pumping so callers
 * can bound how long a call took in decision-clock time.
 */
export async function pumpStudioBridgePromise<T>(
	promise: Promise<T>,
	timeoutMs = 30_000,
): Promise<{value: T; elapsedMs: number}> {
	let settled = false;
	let value: T | undefined;
	let failure: unknown;
	void promise.then(
		(result) => {
			settled = true;
			value = result;
		},
		(error: unknown) => {
			settled = true;
			failure = error;
		},
	);
	let elapsed = 0;
	while (!settled) {
		if (elapsed >= timeoutMs) {
			throw new Error(`pumpStudioBridgePromise: not settled within ${timeoutMs} ms fake time`);
		}
		const step = Math.min(PUMP_STEP_MS, timeoutMs - elapsed);
		await vi.advanceTimersByTimeAsync(step);
		elapsed += step;
	}
	if (failure !== undefined) throw failure;
	return {value: value as T, elapsedMs: elapsed};
}
