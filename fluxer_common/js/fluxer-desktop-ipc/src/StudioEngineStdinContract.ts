// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Wire contract for main's engine-stdin backpressure evidence
 * (`stdinBackpressure` on engine status).
 *
 * One shared type, both sides: main (StudioEngineStdin) produces
 * {@link StudioEngineStdinCounters} directly, so a renamed or
 * dropped counter is a compile error there, and the renderer
 * parses the untyped IPC reply through
 * {@link parseStudioEngineStdinCounters} instead of re-declaring
 * the shape with casts. Cumulative counters run since main start
 * (never reset per engine generation), so "configure coalesced
 * growing while the fader moves" names a wedged engine rather
 * than a lost UI edit; pendingNow / pendingCharsNow / blockedNow
 * are current state. A malformed or partial reply parses to null
 * (unknown), never to zeros: zeros are measured evidence.
 *
 * Producer: engine status only. The settings diagnostics already
 * read it at 1 Hz, so the counters reach the UI without a second
 * poll and without bridge state's studio-window registration
 * side effect.
 */

/** Displayed inserts are at most 3 chains x 16; headroom for
 * closes of just-removed slots, still a hard bound. Owned here
 * so the writer's cap and the parser's pending bound cannot
 * drift apart. */
export const STUDIO_STDIN_EDITOR_CAP = 64;

/** Hard pending bound: one configure, one activity, one
 * always-on-top, one ping, plus the editor cap. Shutdown is
 * never pending (terminal, written immediately). */
export const STUDIO_STDIN_PENDING_MAX = 4 + STUDIO_STDIN_EDITOR_CAP;

export const STUDIO_ENGINE_STDIN_COUNTER_KEYS = [
	/** Lines handed to the stream (written or backpressured). */
	'linesWritten',
	/** Writes that returned false: the engine stopped keeping up. */
	'backpressureEvents',
	/** 'drain' recoveries that resumed flushing. */
	'drainRecoveries',
	/** Pending snapshots superseded by a newer one, per kind. */
	'configureCoalesced',
	'activityCoalesced',
	'editorCoalesced',
	'alwaysOnTopCoalesced',
	'pingCoalesced',
	/** New distinct editor slots rejected at the pending cap. */
	'editorOverflowRejected',
	/** Pending commands discarded because shutdown superseded them. */
	'pendingDiscardedOnShutdown',
	/** Pending commands that died with their engine generation. */
	'pendingDiscardedOnGenerationEnd',
	/** Offers after the terminal shutdown line. */
	'rejectedAfterShutdown',
	/** Offers with no engine attached. */
	'rejectedWithoutEngine',
	/** Synchronous stream write failures (line kept pending,
	 * except shutdown, whose kill timer owns recovery). */
	'writeFailures',
	/** Current state, not cumulative. */
	'pendingNow',
	'pendingCharsNow',
] as const;

export interface StudioEngineStdinCounters
	extends Record<(typeof STUDIO_ENGINE_STDIN_COUNTER_KEYS)[number], number> {
	/** Current: the stream asked us to wait for 'drain' (the
	 * engine is not reading stdin fast enough). */
	readonly blockedNow: boolean;
}

export function parseStudioEngineStdinCounters(
	raw: unknown,
): StudioEngineStdinCounters | null {
	if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const record = raw as Record<string, unknown>;
	const out = {} as Record<(typeof STUDIO_ENGINE_STDIN_COUNTER_KEYS)[number], number>;
	for (const key of STUDIO_ENGINE_STDIN_COUNTER_KEYS) {
		const value = record[key];
		// Whole commands/events/chars: safe integers, never
		// negative. Anything else (absent, NaN, string, negative,
		// fractional) is a malformed reply, not measured evidence.
		if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return null;
		out[key] = value;
	}
	if (typeof record.blockedNow !== 'boolean') return null;
	// Writer invariants (StudioEngineStdin): a reply violating
	// them was not produced by the bounded writer, so none of it
	// may render as stdin evidence.
	// - The pending tail is hard-bounded, and its chars are zero
	//   exactly when it is empty (every command line is non-empty
	//   JSON).
	if (out.pendingNow > STUDIO_STDIN_PENDING_MAX) return null;
	if ((out.pendingNow === 0) !== (out.pendingCharsNow === 0)) return null;
	// - Drain only resumes a counted backpressure episode, and a
	//   currently blocked stream is an episode no drain has
	//   closed yet (attach/detach clear blocked, never mint it).
	if (out.drainRecoveries > out.backpressureEvents) return null;
	if (record.blockedNow && out.backpressureEvents <= out.drainRecoveries) return null;
	return {...out, blockedNow: record.blockedNow};
}
