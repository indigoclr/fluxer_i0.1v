// SPDX-License-Identifier: AGPL-3.0-or-later

import type {EngineClock, EngineTimer} from '@electron/engine/EngineClock';
import type {AccountEngineAccountSummary} from '@fluxer/desktop_ipc/src/AccountEngineContract';

const SUMMARY_PERSIST_DEBOUNCE_MS = 2_000;

interface SummaryPublisherOptions {
	readonly clock: EngineClock;
	readonly coalesceMs: number;
	readonly emit: (summaries: ReadonlyArray<AccountEngineAccountSummary>) => void;
	readonly persist: (summary: AccountEngineAccountSummary) => void;
}

export class SummaryPublisher {
	private readonly options: SummaryPublisherOptions;
	private readonly summaries = new Map<string, AccountEngineAccountSummary>();
	private readonly changed = new Set<string>();
	private readonly unpersisted = new Set<string>();
	private emitTimer: EngineTimer | null = null;
	private persistTimer: EngineTimer | null = null;

	constructor(options: SummaryPublisherOptions) {
		this.options = options;
	}

	seed(summary: AccountEngineAccountSummary): void {
		this.summaries.set(summary.accountKey, summary);
	}

	update(summary: AccountEngineAccountSummary): void {
		this.summaries.set(summary.accountKey, summary);
		this.changed.add(summary.accountKey);
		this.unpersisted.add(summary.accountKey);
		if (this.emitTimer === null) {
			this.emitTimer = this.options.clock.setTimeout(() => this.emitNow(), this.options.coalesceMs);
		}
		if (this.persistTimer === null) {
			this.persistTimer = this.options.clock.setTimeout(() => this.persistNow(), SUMMARY_PERSIST_DEBOUNCE_MS);
		}
	}

	remove(accountKey: string): void {
		this.summaries.delete(accountKey);
		this.changed.delete(accountKey);
		this.unpersisted.delete(accountKey);
	}

	private emitNow(): void {
		if (this.emitTimer !== null) {
			this.options.clock.clearTimeout(this.emitTimer);
			this.emitTimer = null;
		}
		if (this.changed.size === 0) {
			return;
		}
		// Snapshot before emitting: an update reentered from
		// emit() lands in the fresh set with its own timer and
		// is never wiped by this batch's bookkeeping.
		const keys = [...this.changed];
		this.changed.clear();
		const batch: Array<AccountEngineAccountSummary> = [];
		for (const accountKey of keys) {
			const summary = this.summaries.get(accountKey);
			if (summary !== undefined) {
				batch.push(summary);
			}
		}
		if (batch.length === 0) {
			return;
		}
		try {
			this.options.emit(batch);
		} catch (error) {
			// Nothing was delivered: the batch stays changed
			// (under any newer update) and retries on the
			// coalesce timer instead of being silently lost.
			for (const accountKey of keys) {
				if (this.summaries.has(accountKey)) this.changed.add(accountKey);
			}
			if (this.emitTimer === null) {
				this.emitTimer = this.options.clock.setTimeout(() => this.emitNow(), this.options.coalesceMs);
			}
			throw error;
		}
	}

	persistNow(): void {
		if (this.persistTimer !== null) {
			this.options.clock.clearTimeout(this.persistTimer);
			this.persistTimer = null;
		}
		// Snapshot before persisting: an update reentered from
		// persist() lands in the fresh set with its own timer
		// and is never wiped by this batch's clear.
		const keys = [...this.unpersisted];
		this.unpersisted.clear();
		let firstError: unknown = null;
		for (const accountKey of keys) {
			const summary = this.summaries.get(accountKey);
			if (summary === undefined) {
				continue;
			}
			try {
				this.options.persist(summary);
			} catch (error) {
				// One failed persist must not drop the rest of
				// the batch, and the failed entry stays
				// unpersisted for the retry timer below.
				firstError ??= error;
				this.unpersisted.add(accountKey);
			}
		}
		if (this.unpersisted.size > 0 && this.persistTimer === null) {
			this.persistTimer = this.options.clock.setTimeout(
				() => this.persistNow(),
				SUMMARY_PERSIST_DEBOUNCE_MS,
			);
		}
		if (firstError !== null) throw firstError;
	}
}
