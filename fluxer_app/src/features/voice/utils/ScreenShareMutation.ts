// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Screen-share mutation scheduler: the single owner of
 * start / switch / stop / settings-push ordering.
 *
 * Reachability contract (functional assurance):
 * - Every mutation carries a monotonic generation token and a
 *   deadline measured from the user action (queue wait counts).
 * - Mutations run one at a time; only the latest pending
 *   intent is kept. A superseded pending intent settles
 *   explicitly as superseded, never silently as success.
 * - On deadline expiry the mutation settles as a named
 *   timeout failure and stops blocking newer intents. The
 *   underlying operation cannot be cancelled, so it is
 *   abandoned: when it settles late, its result is discarded
 *   and, if it actually started a share while the latest
 *   intent is "stopped", the share is rolled back (stopped)
 *   so a late start can never overwrite a stop or share
 *   behind the user's back.
 * - A late result never resolves its caller as success after
 *   the deadline, and never overwrites a newer intent's
 *   committed state.
 */

export type ScreenShareMutationKind = 'start' | 'switch' | 'stop' | 'settings';

export class ScreenShareMutationTimeoutError extends Error {
	readonly kind: ScreenShareMutationKind;
	readonly generation: number;
	constructor(kind: ScreenShareMutationKind, generation: number, timeoutMs: number) {
		super(`画面共有の${kind === 'stop' ? '停止' : kind === 'switch' ? '切替' : '開始'}が時間内に完了しませんでした（${Math.round(timeoutMs / 1000)}秒）。もう一度お試しください。`);
		this.name = 'ScreenShareMutationTimeoutError';
		this.kind = kind;
		this.generation = generation;
	}
}

export class ScreenShareMutationSupersededError extends Error {
	readonly kind: ScreenShareMutationKind;
	readonly generation: number;
	constructor(kind: ScreenShareMutationKind, generation: number) {
		super('新しい共有操作に置き換えられたため、この操作は実行されませんでした。');
		this.name = 'ScreenShareMutationSupersededError';
		this.kind = kind;
		this.generation = generation;
	}
}

export function isScreenShareMutationTimeoutError(
	error: unknown,
): error is ScreenShareMutationTimeoutError {
	return error instanceof ScreenShareMutationTimeoutError;
}

export function isScreenShareMutationSupersededError(
	error: unknown,
): error is ScreenShareMutationSupersededError {
	return error instanceof ScreenShareMutationSupersededError;
}

export interface ScreenShareMutationOptions {
	kind: ScreenShareMutationKind;
	/** Total deadline from the user action, queue wait included. */
	timeoutMs: number;
	/**
	 * Rollback for an abandoned start/switch that settles late
	 * with success while the latest intent is stopped. Must
	 * stop the share; failures are reported via onRollbackError.
	 */
	rollbackLateStart?: () => Promise<void>;
	onRollbackError?: (error: unknown) => void;
}

interface MutationRequest {
	generation: number;
	kind: ScreenShareMutationKind;
	execute: (generation: number) => Promise<boolean>;
	rollbackLateStart?: () => Promise<void>;
	onRollbackError?: (error: unknown) => void;
	resolve: (result: boolean) => void;
	reject: (error: unknown) => void;
	timer: ReturnType<typeof setTimeout> | null;
	settled: boolean;
	abandoned: boolean;
}

export class ScreenShareMutationScheduler {
	private generationCounter = 0;
	private active: MutationRequest | null = null;
	private pending: MutationRequest | null = null;
	/** Latest user intent: sharing (start/switch/settings) or stopped. */
	private latestDesiredSharing: boolean | null = null;
	private latestGeneration = 0;

	get generation(): number {
		return this.generationCounter;
	}

	isLatestGeneration(generation: number): boolean {
		return generation === this.latestGeneration;
	}

	get busy(): boolean {
		return this.active != null || this.pending != null;
	}

	schedule(
		execute: (generation: number) => Promise<boolean>,
		options: ScreenShareMutationOptions,
	): Promise<boolean> {
		const generation = ++this.generationCounter;
		this.latestGeneration = generation;
		if (options.kind === 'stop') this.latestDesiredSharing = false;
		else if (options.kind === 'start' || options.kind === 'switch') {
			this.latestDesiredSharing = true;
		}
		let resolveRequest!: (result: boolean) => void;
		let rejectRequest!: (error: unknown) => void;
		const promise = new Promise<boolean>((resolve, reject) => {
			resolveRequest = resolve;
			rejectRequest = reject;
		});
		const request: MutationRequest = {
			generation,
			kind: options.kind,
			execute,
			rollbackLateStart: options.rollbackLateStart,
			onRollbackError: options.onRollbackError,
			resolve: resolveRequest,
			reject: rejectRequest,
			timer: null,
			settled: false,
			abandoned: false,
		};
		request.timer = setTimeout(() => this.expire(request, options.timeoutMs), options.timeoutMs);
		if (this.active == null) {
			this.run(request);
		} else {
			if (this.pending != null) {
				this.settle(this.pending, () =>
					this.pending?.reject(
						new ScreenShareMutationSupersededError(this.pending.kind, this.pending.generation),
					),
				);
			}
			this.pending = request;
		}
		return promise;
	}

	private settle(request: MutationRequest, apply: () => void): void {
		if (request.settled) return;
		request.settled = true;
		if (request.timer != null) {
			clearTimeout(request.timer);
			request.timer = null;
		}
		apply();
	}

	private expire(request: MutationRequest, timeoutMs: number): void {
		if (request.settled) return;
		request.abandoned = true;
		const wasActive = this.active === request;
		if (this.pending === request) this.pending = null;
		if (wasActive) this.active = null;
		this.settle(request, () =>
			request.reject(new ScreenShareMutationTimeoutError(request.kind, request.generation, timeoutMs)),
		);
		// A timed-out start/switch with no newer intent means the
		// user was told it failed: a late success must not leave
		// a share running behind that failure message.
		if (
			(request.kind === 'start' || request.kind === 'switch') &&
			request.generation === this.latestGeneration
		) {
			this.latestDesiredSharing = false;
		}
		if (wasActive) this.runPending();
	}

	private runPending(): void {
		if (this.active != null || this.pending == null) return;
		const next = this.pending;
		this.pending = null;
		if (next.settled) return;
		this.run(next);
	}

	private run(request: MutationRequest): void {
		this.active = request;
		let execution: Promise<boolean>;
		try {
			execution = request.execute(request.generation);
		} catch (error) {
			execution = Promise.reject(error);
		}
		void execution.then(
			(result) => this.onExecutionSettled(request, result, null),
			(error: unknown) => this.onExecutionSettled(request, null, error),
		);
	}

	private onExecutionSettled(
		request: MutationRequest,
		result: boolean | null,
		error: unknown,
	): void {
		const wasActive = this.active === request;
		if (wasActive) this.active = null;
		if (request.abandoned || request.settled) {
			// Late settle after deadline: discard the result. If a
			// start/switch actually began sharing while the latest
			// intent is stopped, roll it back so the stop (or the
			// timeout failure shown to the user) wins.
			if (
				error == null &&
				result === true &&
				(request.kind === 'start' || request.kind === 'switch') &&
				this.latestDesiredSharing === false
			) {
				if (request.rollbackLateStart == null) {
					// A late start with no rollback path may still be
					// sharing behind a stop/failure message: that is
					// a named failure for the caller to surface,
					// never a silent success.
					request.onRollbackError?.(
						new Error('遅れて開始した画面共有を停止する経路がありません。共有が続いている可能性があります。'),
					);
				} else {
					void request.rollbackLateStart().catch((rollbackError: unknown) => {
						request.onRollbackError?.(rollbackError);
					});
				}
			}
			if (wasActive) this.runPending();
			return;
		}
		this.settle(request, () => {
			if (error != null) request.reject(error);
			else request.resolve(result === true);
		});
		if (wasActive) this.runPending();
	}
}

/**
 * Deadline for one hop of a share flow (region selection,
 * profile patch, flag restore). Late settlement is observed
 * so it cannot become an unhandled rejection, and its result
 * is discarded by the caller that already timed out.
 */
export async function withScreenShareDeadline<T>(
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
		void promise.catch(() => undefined);
	}
}
