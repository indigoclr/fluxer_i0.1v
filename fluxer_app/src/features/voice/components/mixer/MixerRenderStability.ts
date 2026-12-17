// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Settings/mixer render-stability gate (がたつき / jitter fix).
 *
 * Named redraw source: the settings tab polls engine status at
 * 1 Hz, and its change key used to include volatile measured
 * diagnostics (latencyDiagnostics at 0.1 ms resolution, the
 * latency snapshot's pcmIpc/workletStanding/underrun values,
 * droppedPcmFrames) plus the raw power-plan load sample. Those
 * numbers move on essentially every poll while the engine runs,
 * so the whole settings tab (audio + video sections + embedded
 * strip bank) re-rendered 1-2x/s, and the layout-affecting text
 * above the scroll position (engine status line with Master dB,
 * latency diagnostic lines keyed by their own text, silence
 * notes, load sample) changed height/wrap under a scroller with
 * overflow-anchor: none — the visible content shook.
 *
 * Structural rule: a poll may re-render the tab only when a
 * MATERIAL field changed (running/ready, silence, slot faults,
 * declared plug-in latency, quality tier, ...). Volatile
 * measured numbers are diagnostics text only; they refresh on a
 * bounded cadence (VOLATILE_REFRESH_MS) instead of every poll,
 * inside fixed-geometry containers, so they can never move
 * layout at poll rate. Live meters never used this poll: they
 * arrive via the push feed and draw by transform (ChannelStrip).
 *
 * The counters below are the render-count proof: polls,
 * material applies, volatile refreshes and suppressed polls are
 * counted separately, so "the tab re-rendered N times while
 * nothing material changed" is a measurable regression, not a
 * feeling. The guard test drives 60 volatile-only polls and
 * asserts the apply count stays at the cadence bound.
 */

export const VOLATILE_REFRESH_MS = 10_000;

export interface EngineStatusMaterialLike {
	running?: boolean;
	ready?: boolean;
	version?: string | null;
	platform?: string | null;
	restartCount?: number;
	stopReason?: string | null;
	monitorMode?: boolean;
	binaryPath?: string | null;
	lastError?: string | null;
	fixedInputError?: string | null;
	silenceWarning?: { source?: string; silent?: boolean; message?: string; kind?: string } | null;
	silenceWarnings?: ReadonlyArray<{ source: string; silent?: boolean; message?: string; kind?: string }>;
	slotFaults?: ReadonlyArray<{ slotId: string; reason: string }>;
	loadingSlotIds?: ReadonlyArray<string>;
	activeSources?: ReadonlyArray<string>;
	activity?: { inCall?: boolean; liveSharing?: boolean; discordSending?: boolean } | null;
	levels?: {
		sources?: ReadonlyArray<{ sourceId: string; state: string }>;
		builtinGr?: ReadonlyArray<{ slotId: string; clip: boolean; gateOpen?: boolean | null }>;
		chainSlots?: ReadonlyArray<{
			slotId: string;
			loaded: boolean;
			bypassed: boolean;
			failed: boolean;
			processed: boolean;
		}>;
	} | null;
	latency?: {
		totalMs: number;
		slots: ReadonlyArray<{
			slotId: string;
			latencySamples?: number;
			failed?: boolean;
			bypassed?: boolean;
			loading?: boolean;
		}>;
	} | null;
}

/**
 * Material identity of an engine-status snapshot: everything the
 * settings tab renders as state, excluding volatile measured
 * numbers (levels dB, latencyDiagnostics, dropped frames, ring/
 * worklet measurements). Declared plug-in latency (totalMs,
 * per-slot samples) is material: it changes only on chain edits.
 * Keys here are JSON structure, never delimiter-joined text: ids,
 * reasons and messages are free text, and ["a,b"] versus
 * ["a","b"] collided into one key, suppressing a material fault
 * change until the volatile cadence happened to apply it.
 */
export function engineMaterialKey(status: EngineStatusMaterialLike | null | undefined): string {
	if (status == null) return "null";
	return JSON.stringify([
		status.running,
		status.ready,
		status.version,
		status.platform,
		status.restartCount,
		status.stopReason,
		status.monitorMode,
		status.binaryPath,
		status.lastError,
		status.fixedInputError,
		status.silenceWarning?.silent,
		status.silenceWarning?.source,
		status.silenceWarning?.kind,
		status.silenceWarning?.message,
		(status.silenceWarnings ?? []).map((w) => [w.source, w.silent ? 1 : 0, w.kind ?? "", w.message ?? ""]),
		(status.slotFaults ?? []).map((f) => [f.slotId, f.reason]),
		status.loadingSlotIds ?? [],
		status.activeSources ?? [],
		status.activity?.inCall,
		status.activity?.liveSharing,
		status.activity?.discordSending,
		(status.levels?.sources ?? []).map((s) => [s.sourceId, s.state]),
		// Slot identity only: clip is a per-block snapshot and
		// gateOpen follows speech pauses, so either in the key
		// made the 1 Hz poll material on essentially every poll
		// while talking. The live strip draws both from the push
		// feed; this snapshot refreshes on the volatile cadence.
		(status.levels?.builtinGr ?? []).map((g) => g.slotId),
		(status.levels?.chainSlots ?? []).map((s) => [s.slotId, s.loaded ? 1 : 0, s.bypassed ? 1 : 0, s.failed ? 1 : 0, s.processed ? 1 : 0]),
		status.latency == null ? "" : Math.round(status.latency.totalMs),
		(status.latency?.slots ?? []).map((s) => [s.slotId, s.latencySamples ?? "", s.failed ? 1 : 0, s.bypassed ? 1 : 0, s.loading ? 1 : 0]),
	]);
}

export interface PowerPlanMaterialLike {
	quality?: unknown;
	load?: {
		cpuPercent?: number;
		systemCpuPercent?: number | null;
		appTreeCpuPercent?: number | null;
		memoryPressure01?: number;
		rssMB?: number;
	} | null;
}

const bucket = (value: number | null | undefined, size: number): string =>
	value == null || !Number.isFinite(value) ? "" : String(Math.floor(value / size));

/**
 * Material identity of a power plan: the quality controller
 * output verbatim, plus the load sample bucketed to the
 * resolution a human can act on (CPU 5 %, memory pressure 5 %,
 * RSS 16 MB). The raw sample used to be JSON-compared, so the
 * load line re-rendered the whole tab every second.
 */
export function powerMaterialKey(plan: PowerPlanMaterialLike | null | undefined): string {
	if (plan == null) return "null";
	const load = plan.load;
	return JSON.stringify([
		plan.quality ?? null,
		bucket(load?.cpuPercent, 5),
		bucket(load?.systemCpuPercent, 5),
		bucket(load?.appTreeCpuPercent, 5),
		bucket(load?.memoryPressure01 == null ? null : load.memoryPressure01 * 100, 5),
		bucket(load?.rssMB, 16),
	]);
}

/** Volatile diagnostics text refresh: material change, or cadence.
 * A wall clock that stepped backwards (Date.now) is due at once:
 * otherwise diagnostics froze until the clock re-passed the old
 * stamp, which a large NTP/manual step makes hours. */
export function volatileRefreshDue(lastAppliedMs: number, nowMs: number): boolean {
	return lastAppliedMs <= 0 || nowMs < lastAppliedMs || nowMs - lastAppliedMs >= VOLATILE_REFRESH_MS;
}

export interface MixerLevelsMaterialLike {
	voiceDb: number;
	liveLeftDb: number;
	liveRightDb: number;
	masterLeftDb?: number;
	masterRightDb?: number;
	sources?: ReadonlyArray<{ sourceId: string; leftDb: number; rightDb: number; state: string }>;
	buses?: ReadonlyArray<{ busId: string; leftDb: number; rightDb: number }>;
	builtinGr?: ReadonlyArray<{
		slotId: string;
		grDb: number;
		clip: boolean;
		gateOpen?: boolean | null;
		inDb?: number;
		outDb?: number;
	}>;
}

const dbBucket = (value: number | null | undefined): string =>
	value == null || !Number.isFinite(value) ? "" : String(Math.round(value * 2));

/**
 * Strip-bank levels identity at displayed resolution (0.5 dB,
 * the same step that already gates the numeric aria readout).
 * The bank's `levels` prop is only the slow-poll fallback/aria
 * snapshot — live bars draw from the push feed by transform —
 * so a sub-0.5 dB snapshot wobble must not re-render every
 * strip. State/clip stay exact; gateOpen is speech-rate
 * volatile and push-fed, so it stays out.
 */
export function mixerLevelsMaterialKey(levels: MixerLevelsMaterialLike | null | undefined): string {
	if (levels == null) return "null";
	return JSON.stringify([
		dbBucket(levels.voiceDb),
		dbBucket(levels.liveLeftDb),
		dbBucket(levels.liveRightDb),
		dbBucket(levels.masterLeftDb),
		dbBucket(levels.masterRightDb),
		(levels.sources ?? []).map((s) => [s.sourceId, s.state, dbBucket(s.leftDb), dbBucket(s.rightDb)]),
		(levels.buses ?? []).map((b) => [b.busId, dbBucket(b.leftDb), dbBucket(b.rightDb)]),
		// gateOpen excluded (speech-rate volatile, push-fed);
		// clip stays: it is the latch the aria snapshot reports.
		(levels.builtinGr ?? []).map((g) => [g.slotId, dbBucket(g.grDb), g.clip ? 1 : 0, dbBucket(g.inDb), dbBucket(g.outDb)]),
	]);
}


export interface MixerPanelStatusMaterialLike {
	running?: boolean;
	ready?: boolean;
	version?: string | null;
	restartCount?: number;
	desiredRunning?: boolean;
	stopReason?: string | null;
	monitorMode?: boolean;
	lastError?: string | null;
	fixedInputError?: string | null;
	silenceWarning?: {source?: string; silent?: boolean; message?: string; kind?: string} | null;
	silenceWarnings?: ReadonlyArray<{source: string; silent?: boolean; message?: string; kind?: string}>;
	slotFaults?: ReadonlyArray<{slotId: string; reason: string}>;
	loadingSlotIds?: ReadonlyArray<string>;
	activeSources?: ReadonlyArray<string>;
	latency?: {
		totalMs: number;
		path?: {compensationMs?: number} | null;
	} | null;
	suppression?: {
		screenShareDirect?: boolean;
		audioShareWantedState?: string;
		audioShareWanted?: boolean;
		audioShareSuppressed?: boolean;
		audioShareDirectLive?: boolean;
		suppressedSourceIds?: ReadonlyArray<string>;
		audioShareProofShareable?: boolean;
		audioShareProofCode?: string;
		audioShareProofReason?: string;
		suppressionVerdict?: string;
		suppressionReason?: string;
		suppressedRoutes?: number;
		overlapExcluded?: boolean;
		retiringCaptureCount?: number;
		retiringCaptureSource?: string | null;
		retiringNoSendSources?: ReadonlyArray<string>;
		suppressionStale?: boolean;
		audioShareCaptureLive?: boolean;
		audioShareCaptureStopping?: boolean;
	} | null;
}

/**
 * Material identity of the mixer panel's 250 ms engine-status
 * poll. The panel's old inline key was delimiter-joined text
 * (free-text ids/reasons could collide across boundaries,
 * suppressing a material change) and included volatile
 * counters and ages — proof/report/not-evaluated age in ms,
 * evaluation/event/report-seq counters, suppressed peaks,
 * capture-ring and tick-late measurements at 0.1 ms — which
 * move on essentially every poll, so setStatus re-rendered
 * the whole panel at 4 Hz (the settings-tab がたつき class,
 * one surface over). Only material state is keyed here:
 * running/faults/silence, declared latency (total and
 * compensation, whole ms), and the suppression/proof verdict
 * tuple the chips render. Volatile counters still refresh on
 * the panel's 1 s fallback apply, which also keeps the
 * snapshot receipt inside the report-freshness window.
 * `reportExpired` is computed by the caller (deadline math
 * lives with the diagnostics formatter) and stays material:
 * expiry must flip the chip at once, not at the fallback.
 */
export function mixerPanelStatusMaterialKey(
	status: MixerPanelStatusMaterialLike | null | undefined,
	reportExpired: boolean,
): string {
	if (status == null) return "null";
	const suppression = status.suppression;
	return JSON.stringify([
		status.running,
		status.ready,
		status.version,
		status.restartCount,
		status.desiredRunning,
		status.stopReason,
		status.monitorMode,
		status.lastError,
		status.fixedInputError,
		status.silenceWarning?.source,
		status.silenceWarning?.silent,
		status.silenceWarning?.kind,
		status.silenceWarning?.message,
		(status.silenceWarnings ?? []).map((w) => [w.source, w.silent ? 1 : 0, w.kind ?? "", w.message ?? ""]),
		(status.slotFaults ?? []).map((f) => [f.slotId, f.reason]),
		status.loadingSlotIds ?? [],
		status.activeSources ?? [],
		status.latency == null ? "" : Math.round(status.latency.totalMs),
		status.latency?.path?.compensationMs == null ? "" : Math.round(status.latency.path.compensationMs),
		suppression == null
			? null
			: [
					suppression.screenShareDirect,
					suppression.audioShareWantedState ?? suppression.audioShareWanted,
					suppression.audioShareSuppressed,
					suppression.audioShareDirectLive,
					suppression.suppressedSourceIds ?? [],
					suppression.audioShareProofShareable,
					suppression.audioShareProofCode,
					suppression.audioShareProofReason,
					suppression.suppressionVerdict,
					suppression.suppressionReason,
					suppression.suppressedRoutes,
					suppression.overlapExcluded,
					suppression.retiringCaptureCount,
					suppression.retiringCaptureSource,
					suppression.retiringNoSendSources ?? [],
					suppression.suppressionStale,
					suppression.audioShareCaptureLive,
					suppression.audioShareCaptureStopping,
				],
		reportExpired ? 1 : 0,
	]);
}

export interface SettingsRenderCounters {
	/** Engine-status polls executed while the tab is visible. */
	polls: number;
	/** Polls that applied state (material change or volatile cadence). */
	applies: number;
	/** Applies caused only by the volatile-diagnostics cadence. */
	volatileApplies: number;
	/** Polls suppressed because nothing material changed. */
	suppressed: number;
	/** StudioTab body renders (any cause). */
	tabRenders: number;
}

const counters: SettingsRenderCounters = { polls: 0, applies: 0, volatileApplies: 0, suppressed: 0, tabRenders: 0 };

export function noteSettingsPoll(applied: "material" | "volatile" | "suppressed"): void {
	counters.polls += 1;
	if (applied === "suppressed") {
		counters.suppressed += 1;
	} else {
		counters.applies += 1;
		if (applied === "volatile") counters.volatileApplies += 1;
	}
}

export function noteSettingsTabRender(): void {
	counters.tabRenders += 1;
}

export function getSettingsRenderCounters(): SettingsRenderCounters {
	return { ...counters };
}

/** Test-only: production counters are session-cumulative. */
export function resetSettingsRenderCountersForTest(): void {
	counters.polls = 0;
	counters.applies = 0;
	counters.volatileApplies = 0;
	counters.suppressed = 0;
	counters.tabRenders = 0;
}
