// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Bus-2 share gate and Discord send-tap hop evidence
 * (06 deep-audit H-6/H-7/D-2).
 *
 * Bus 2 used to drop proven share PCM behind ONE counter for
 * five different conditions, so "share does not arrive" could
 * not be localized in a single build. Each condition is now
 * counted individually (every failing condition of a frame,
 * not only the first), beside the proof verdict/age/episode/
 * capture state StudioIpc puts in the same debug body.
 * Placeholder publication and peer-card arrival are
 * renderer/peer owned: main reports them as null with the
 * owner named, never as fabricated proof.
 *
 * The Discord send tap (engine bus 253 Master-only, plus the
 * Master+share variant the engine marks 252 main-side; the
 * renderer bus 252 is Discord RECEIVE) likewise had only a
 * not-sending counter. Generated, deferred, gate-dropped,
 * adapter-accepted/rejected are separate hops; actual Opus
 * dispatch stays the adapter's proof, joined by StudioIpc.
 */

export interface Bus2GateConditions {
	readonly inCallOrSharing: boolean;
	readonly audioShareEnabled: boolean;
	readonly outputDesignated: boolean;
	readonly proofProven: boolean;
	readonly screenDirectAbsent: boolean;
}

export const BUS2_GATE_CONDITION_KEYS = [
	'inCallOrSharing',
	'audioShareEnabled',
	'outputDesignated',
	'proofProven',
	'screenDirectAbsent',
] as const;

export class Bus2ShareGate {
	private evaluatedFrames = 0;
	private passedFrames = 0;
	private droppedFrames = 0;
	private readonly failedFrames: Record<(typeof BUS2_GATE_CONDITION_KEYS)[number], number> = {
		inCallOrSharing: 0,
		audioShareEnabled: 0,
		outputDesignated: 0,
		proofProven: 0,
		screenDirectAbsent: 0,
	};
	private lastConditions: Bus2GateConditions | null = null;
	private lastEvaluatedAtMs: number | null = null;
	private lastPassedAtMs: number | null = null;

	/** True when the frame may forward. Every failing condition
	 * is counted, so two simultaneous causes both stay visible. */
	evaluate(conditions: Bus2GateConditions, nowMs: number): boolean {
		this.evaluatedFrames += 1;
		this.lastConditions = conditions;
		this.lastEvaluatedAtMs = nowMs;
		let passed = true;
		for (const key of BUS2_GATE_CONDITION_KEYS) {
			if (!conditions[key]) {
				this.failedFrames[key] += 1;
				passed = false;
			}
		}
		if (passed) {
			this.passedFrames += 1;
			this.lastPassedAtMs = nowMs;
		} else {
			this.droppedFrames += 1;
		}
		return passed;
	}

	snapshot(nowMs: number): unknown {
		return {
			evaluatedFrames: this.evaluatedFrames,
			passedFrames: this.passedFrames,
			droppedFrames: this.droppedFrames,
			failedFramesByCondition: {...this.failedFrames},
			lastConditions: this.lastConditions,
			lastFailingConditions:
				this.lastConditions == null
					? null
					: BUS2_GATE_CONDITION_KEYS.filter((key) => !this.lastConditions?.[key]),
			lastEvaluatedAgeMs:
				this.lastEvaluatedAtMs == null ? null : Math.max(0, nowMs - this.lastEvaluatedAtMs),
			lastPassedAgeMs:
				this.lastPassedAtMs == null ? null : Math.max(0, nowMs - this.lastPassedAtMs),
		};
	}
}

export class DiscordSendTapCounters {
	private generatedFrames = 0;
	private generatedMasterOnlyFrames = 0;
	private generatedWithShareFrames = 0;
	private deferredCapDroppedFrames = 0;
	private droppedGateClosedFrames = 0;
	private droppedActivityOffFrames = 0;
	private adapterPushAttemptedFrames = 0;
	private adapterAcceptedFrames = 0;
	private adapterRejectedFrames = 0;
	private lastGeneratedAtMs: number | null = null;
	private lastAcceptedAtMs: number | null = null;
	/** Join-episode hops, aligned with the adapter's per-join
	 * sentFrames reset (cumulative hops above stay cumulative). */
	private episodeGeneratedFrames = 0;
	private episodeAdapterPushAttemptedFrames = 0;
	private episodeAdapterAcceptedFrames = 0;

	resetEpisode(): void {
		this.episodeGeneratedFrames = 0;
		this.episodeAdapterPushAttemptedFrames = 0;
		this.episodeAdapterAcceptedFrames = 0;
	}

	noteGenerated(containsShare: boolean, nowMs: number): void {
		this.generatedFrames += 1;
		this.episodeGeneratedFrames += 1;
		if (containsShare) this.generatedWithShareFrames += 1;
		else this.generatedMasterOnlyFrames += 1;
		this.lastGeneratedAtMs = nowMs;
	}

	noteDeferredCapDropped(): void {
		this.deferredCapDroppedFrames += 1;
	}

	/** Not-sending split: the shared mute/PTT/block gate being
	 * closed is a different fault from discordSending activity
	 * never turning on, and one counter hid which. */
	noteDroppedNotSending(gateOpen: boolean, activitySending: boolean): void {
		if (!gateOpen) this.droppedGateClosedFrames += 1;
		if (!activitySending) this.droppedActivityOffFrames += 1;
	}

	noteAdapterPush(accepted: boolean, nowMs: number): void {
		this.adapterPushAttemptedFrames += 1;
		this.episodeAdapterPushAttemptedFrames += 1;
		if (accepted) {
			this.adapterAcceptedFrames += 1;
			this.episodeAdapterAcceptedFrames += 1;
			this.lastAcceptedAtMs = nowMs;
		} else {
			this.adapterRejectedFrames += 1;
		}
	}

	snapshot(nowMs: number): {
		generatedFrames: number;
		generatedMasterOnlyFrames: number;
		generatedWithShareFrames: number;
		deferredCapDroppedFrames: number;
		droppedGateClosedFrames: number;
		droppedActivityOffFrames: number;
		adapterPushAttemptedFrames: number;
		adapterAcceptedFrames: number;
		adapterRejectedFrames: number;
		lastGeneratedAgeMs: number | null;
		lastAcceptedAgeMs: number | null;
		episode: {
			generatedFrames: number;
			adapterPushAttemptedFrames: number;
			adapterAcceptedFrames: number;
		};
	} {
		return {
			generatedFrames: this.generatedFrames,
			generatedMasterOnlyFrames: this.generatedMasterOnlyFrames,
			generatedWithShareFrames: this.generatedWithShareFrames,
			deferredCapDroppedFrames: this.deferredCapDroppedFrames,
			droppedGateClosedFrames: this.droppedGateClosedFrames,
			droppedActivityOffFrames: this.droppedActivityOffFrames,
			adapterPushAttemptedFrames: this.adapterPushAttemptedFrames,
			adapterAcceptedFrames: this.adapterAcceptedFrames,
			adapterRejectedFrames: this.adapterRejectedFrames,
			lastGeneratedAgeMs:
				this.lastGeneratedAtMs == null ? null : Math.max(0, nowMs - this.lastGeneratedAtMs),
			lastAcceptedAgeMs:
				this.lastAcceptedAtMs == null ? null : Math.max(0, nowMs - this.lastAcceptedAtMs),
			episode: {
				generatedFrames: this.episodeGeneratedFrames,
				adapterPushAttemptedFrames: this.episodeAdapterPushAttemptedFrames,
				adapterAcceptedFrames: this.episodeAdapterAcceptedFrames,
			},
		};
	}
}

/**
 * First hop that is zero in an ordered chain, so one debug body
 * names where audio stopped. Null hops (unknown / other owner)
 * are skipped, never read as zero; null result = every known
 * hop carried frames.
 */
export function firstZeroHop(
	hops: ReadonlyArray<readonly [string, number | null, boolean?]>,
): string | null {
	// Strict (.94): first-hop zero needs expected evidence,
	// downstream zero needs sustained upstream (>=5).
	let upstream: number | null = null;
	for (const [name, value, expected] of hops) {
		if (value == null) continue;
		if (value === 0) {
			if (upstream == null) return expected === true ? name : null;
			return upstream >= 5 ? name : null;
		}
		upstream = value;
	}
	return null;
}

/**
 * First zero hop PER COUNTER SCOPE. A chain whose hops mix
 * scopes (episode-reset adapter counters beside cumulative
 * main counters beside connection-lifetime library counters)
 * has no single meaningful first zero: a cumulative hop that
 * carried frames in a previous episode masks this episode's
 * zero and shifts the blame downstream. Callers name each
 * hop's scope and read the verdict for the scope they mean.
 */
export function scopedFirstZeroHops(
	hops: ReadonlyArray<readonly [string, number | null, string, boolean?]>,
): Record<string, string | null> {
	const byScope: Record<string, string | null> = {};
	const upstreamByScope: Record<string, number | null> = {};
	const decided = new Set<string>();
	for (const [name, value, scope, expected] of hops) {
		if (!(scope in byScope)) {
			byScope[scope] = null;
			upstreamByScope[scope] = null;
		}
		if (decided.has(scope) || value == null) continue;
		if (value === 0) {
			const upstream = upstreamByScope[scope] ?? null;
			byScope[scope] =
				upstream == null
					? expected === true
						? name
						: null
					: upstream >= 5
						? name
						: null;
			decided.add(scope);
		} else {
			upstreamByScope[scope] = value;
		}
	}
	return byScope;
}

/**
 * Main-process event-loop stall evidence (.95 long run: PCM
 * gaps and Discord tick debt grew while the renderer loop,
 * engine tick-late and worklet counters could not say whether
 * MAIN itself stalled — it forwards every PCM frame and runs
 * the Discord receive tick, and no counter watched it). A
 * fixed-interval timer records how late each tick ran;
 * threshold counts plus first/last/max positions separate a
 * startup transient from stalls still running at copy time.
 * Pure counting only: the caller owns the timer and passes
 * monotonic-anchored wall stamps, and no product path reads
 * these counters back. A system sleep also lands here as one
 * huge delay; the caller's suspend/resume counters beside it
 * are what name that case.
 */
export class EventLoopStallCounters {
	private samples = 0;
	private over50 = 0;
	private over100 = 0;
	private over250 = 0;
	private over1000 = 0;
	private maxDelayMs = 0;
	private maxDelayAtMs: number | null = null;
	private firstOver50AtMs: number | null = null;
	private lastOver50AtMs: number | null = null;
	private lastDelayMs = 0;
	private totalDelayMs = 0;

	/** One timer tick: `delayMs` is lateness past the scheduled
	 * instant (never negative), `atMs` its wall stamp. */
	note(delayMs: number, atMs: number): void {
		if (!Number.isFinite(delayMs) || !Number.isFinite(atMs)) return;
		const delay = Math.max(0, delayMs);
		this.samples += 1;
		this.lastDelayMs = delay;
		this.totalDelayMs += delay;
		if (delay > 50) {
			this.over50 += 1;
			this.firstOver50AtMs ??= atMs;
			this.lastOver50AtMs = atMs;
		}
		if (delay > 100) this.over100 += 1;
		if (delay > 250) this.over250 += 1;
		if (delay > 1000) this.over1000 += 1;
		if (delay > this.maxDelayMs) {
			this.maxDelayMs = delay;
			this.maxDelayAtMs = atMs;
		}
	}

	snapshot(sampleIntervalMs: number): Record<string, unknown> {
		const round1 = (value: number): number => Math.round(value * 10) / 10;
		return {
			sampleIntervalMs,
			samples: this.samples,
			over50: this.over50,
			over100: this.over100,
			over250: this.over250,
			over1000: this.over1000,
			maxDelayMs: round1(this.maxDelayMs),
			maxDelayAtMs: this.maxDelayAtMs,
			firstOver50AtMs: this.firstOver50AtMs,
			lastOver50AtMs: this.lastOver50AtMs,
			lastDelayMs: round1(this.lastDelayMs),
			avgDelayMs: this.samples === 0 ? null : round1(this.totalDelayMs / this.samples),
		};
	}
}
