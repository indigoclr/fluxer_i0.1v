// SPDX-License-Identifier: AGPL-3.0-or-later

import {spawn, type ChildProcessWithoutNullStreams} from 'node:child_process';
import {existsSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {createChildLogger} from '@electron/common/Logger';
import {IDLE_ACTIVITY, type ActivityState, type ScreenShareAudioOutputIdentity} from '@electron/studio/Activity';
import {isDiscordVoiceSendGateOpen, isPluginGateOpen} from '@electron/studio/Gate';
import {MasterGateEpochTracker, type MasterPcmStamp} from '@electron/studio/MasterPcmStamp';
import {projectRuntimeProfile} from '@electron/studio/RuntimeProfile';
import {allInsertSlots, isBuiltinSlot, type StudioProfile} from '@electron/studio/Types';
import {vst3BlacklistKey} from '@electron/studio/Vst3Host';
import {lowSpecHooks, type MachineSpec, type QualityTier} from '@electron/studio/QualityTier';
import {builtinPluginDisplayName} from '@fluxer/desktop_ipc/src/DesktopLabels';
import {app} from 'electron';
import {
	StudioEngineStdinWriter,
	type StudioEngineStdinCounters,
	type StudioEngineStdinKind,
} from '@electron/main/StudioEngineStdin';

const logger = createChildLogger('StudioEngine');

/**
 * Electron-side owner of the native studio engine (`studio-engine`).
 *
 * The engine is a separate process on purpose: VST3 plugins, WASAPI
 * process-loopback capture and the mixer never run inside Electron, so a
 * plugin crash can at worst kill this child — never the call. Electron
 * owns power: the engine is spawned on activation (call / live share /
 * Discord send) and sent `shutdown` after the profile grace period when
 * activity goes idle, which returns all plugin CPU/memory to the OS.
 *
 * Wire protocol (must match the Rust crate exactly):
 * - stdin: JSON-lines commands (`configure`, `activity`, `open-editor`,
 *   `ping`, `shutdown`).
 * - stderr: JSON-lines events (`ready`, `levels`, `silence-warning`,
 *   `latency`, `latency-diagnostics`, `load-failed`, `error`, `pong`).
 *   A native plugin crash kills this process, so no event can name
 *   it; crash identification happens on unexpected exit (below).
 *   Anything non-JSON on stderr is treated as a plain log line.
 * - stdout: binary PCM frames at 48 kHz — magic `FXP2`, bus u8
 *   (0 = voice mono, 1 = live stereo), channels u8, frames u16 LE,
 *   seq u32 LE, then `frames * channels` interleaved f32 LE samples.
 *
 * A missing binary is a status, not an exception: the app keeps running
 * and the studio UI shows the build hint.
 */

/** Gain reduction of one built-in dynamics insert (compressor/gate/gain limiter). */
export interface StudioEngineBuiltinGr {
	readonly slotId: string;
	/** Gain reduction in dB (<= 0; 0 = no reduction). */
	readonly grDb: number;
	/** Gain limiter clip indication, separate from limiting. */
	readonly clip: boolean;
	/** Gate open state; present only for gate slots. */
	readonly gateOpen?: boolean;
	/** Held input/output peak dB since the previous report
	 * (editor operating point and in/out meters). */
	readonly inDb?: number;
	readonly outDb?: number;
}

export interface StudioEngineSourceLevel {
	readonly sourceId: string;
	readonly leftDb: number;
	readonly rightDb: number;
	readonly state: 'signal' | 'silent' | 'unrouted' | 'no-input' | 'muted' | 'inactive' | 'capture-stalled';
	readonly clip?: boolean;
}
export interface StudioEngineBusLevel {
	readonly busId: string;
	readonly leftDb: number;
	readonly rightDb: number;
	readonly clip?: boolean;
}
export interface StudioEngineLevels {
	readonly sources?: ReadonlyArray<StudioEngineSourceLevel>;
	readonly buses?: ReadonlyArray<StudioEngineBusLevel>;
	readonly voiceDb: number;
	readonly liveLeftDb: number;
	readonly liveRightDb: number;
	/** Post-master call tap levels (master strip meter). */
	readonly masterLeftDb?: number;
	readonly masterRightDb?: number;
	readonly voiceClip?: boolean;
	readonly liveClip?: boolean;
	/** Per-slot built-in GR, when the engine reports it. */
	readonly builtinGr?: ReadonlyArray<StudioEngineBuiltinGr>;
	/** External-slot wet/dry diagnostics from the engine. */
	readonly chainSlots?: ReadonlyArray<StudioEngineChainSlotDiag>;
	/** Measured worst 5 ms tick lateness since the previous diagnostic report (1 Hz). */
	readonly tickLateMs?: number;
	/** Measured capture-ring standing fill at report time. */
	readonly captureRingMs?: number;
	/** Measured mic capture-ring standing fill. */
	readonly captureRingMicMs?: number;
	/** Measured worst mixer-input capture-ring standing fill. */
	readonly captureRingInputMs?: number;
	/** Measured worst engine tick process time in the window. */
	readonly engineProcessMsMax?: number;
	readonly pcmWriterDroppedBlocks?: number;
	readonly pcmWriterDroppedBytes?: number;
	readonly hopPeaks?: Record<string, {
		readonly peakDb: number;
		readonly recentPeakDb: number;
		readonly audibleFrames: number;
		readonly recentAudibleFrames: number;
		readonly frames: number;
		readonly peakBuckets: ReadonlyArray<number>;
	}>;
}

/** Engine single send-gate verdict (ShareSendGate in the
 * native engine): live only for needed && separation-proven
 * && capture-established; every other tuple is rejected
 * under one of these named codes. Main never re-derives live
 * from the legs (that would be a second judgment beside the
 * engine's): it takes the reported gate/live as the verdict
 * and rejects a report whose legs/wanted/direct-live/
 * suppressed fields contradict it (see
 * audioShareSendGateRejection). */
export type AudioShareSendGateCode =
	| 'live'
	| 'proven-without-established'
	| 'established-without-proven'
	| 'neither-proven-nor-established'
	| 'established-without-need'
	| 'proven-without-need'
	| 'share-not-needed';

/** Measured 1 Hz latency diagnostics from the native engine. */
export interface StudioEngineLatencyDiagnostics {
	readonly tickLateMs: number;
	/** Cumulative late-tick loss since engine start (tickLateMs
	 * above stays the per-second maximum): resynced late ticks,
	 * their total lateness, and whole 5 ms ticks contained in it.
	 * Absent on old engines; never a window value. */
	readonly tickLateCount?: number;
	readonly tickLateTotalMs?: number;
	readonly tickLateLostTicks?: number;
	/** Bounded editor load-attempt latch: current size (not
	 * cumulative) and cumulative evictions since engine start. */
	readonly editorLoadAttempts?: number;
	readonly editorLoadAttemptEvictions?: number;
	readonly captureRingMs: number;
	readonly captureRingMicMs: number;
	readonly captureRingInputMs: number;
	readonly engineProcessMsMax: number;
	/** Fixed-track capture proof: frames delivered, age of the
	 * last frame advance, stalled latch (frame absence, not
	 * silent samples). Absent on old engines. */
	readonly fixedCaptureFrames?: number;
	readonly fixedCaptureAgeMs?: number | null;
	readonly fixedCaptureStalled?: boolean;
	/** Additional-input capture proof, same counters; the
	 * stalled latch only ever sets for an endpoint selection
	 * (monitor / app-output frame absence is idle silence). */
	readonly additionalCaptureFrames?: number;
	readonly additionalCaptureAgeMs?: number | null;
	readonly additionalCaptureStalled?: boolean;
	/** Direct-share capture proof counters (diagnostics). */
	readonly shareCaptureFrames?: number;
	readonly shareCaptureAgeMs?: number | null;
	/** Retiring capture evidence: captures asked to stop but
	 * not yet join-proven (share + mic/mixer), cumulative
	 * retiring joins actually reaped, and how long the oldest
	 * share-capture stop has been pending (null = none). A
	 * wedged capture thread reads as a growing pending age,
	 * never as a proven stop. */
	readonly retiringCaptureCount?: number;
	readonly retiringCaptureReapedEvents?: number;
	readonly shareCaptureStopPendingMs?: number | null;
	/** Oldest retiring stop pending across share + mic/mixer
	 * captures (null = none): a wedged mic/mixer thread was
	 * previously only a count, with its requested-at stamp
	 * stored natively but never reported. */
	readonly retiringCapturePendingMs?: number | null;
	/** Oldest retiring source name, named no-send sources
	 * (replacement withheld behind unproven join), and
	 * episode/expiry/recovery/discarded-event counters. */
	readonly retiringCaptureSource?: string | null;
	readonly retiringNoSendSources?: ReadonlyArray<string>;
	readonly retiringEpisodeEvents?: number;
	readonly retiringExpiryEvents?: number;
	readonly retiringRecoveryEvents?: number;
	readonly retiringDiscardedEvents?: number;
	/** Suppression proof: would-be peak kept out of Bus/Master.
	 * The 1 Hz diagnostics carry the FULL suppression snapshot
	 * (ids, wanted, verdict, generation, counters), so main can
	 * replace its state from diagnostics alone when a
	 * suppression-state event was lost. */
	readonly suppressedPeakDb?: number;
	readonly suppressedEpisodePeakDb?: number;
	readonly suppressedRoutes?: number;
	readonly screenShareDirect?: boolean;
	readonly audioShareWanted?: boolean;
	readonly audioShareDirectLive?: boolean;
	readonly audioShareSuppressed?: boolean;
	readonly suppressedSourceIds?: ReadonlyArray<string>;
	readonly suppressionVerdict?: StudioSuppressionVerdict;
	readonly suppressionReason?: string;
	readonly suppressionGeneration?: number;
	readonly suppressionReportSeq?: number;
	readonly suppressionStartedEvents?: number;
	readonly suppressionReleasedEvents?: number;
	readonly suppressionUnprovenEvents?: number;
	/** Overlap-unproven exclusion (additional input excluded
	 * before graph evaluation because separation from a live
	 * direct track is unproven) + started/released counters. */
	readonly overlapExcluded?: boolean;
	readonly overlapExcludedStartedEvents?: number;
	readonly overlapExcludedReleasedEvents?: number;
	readonly audioShareProofReason?: string;
	/** Separation-proof verdict + counters at 1 Hz (the
	 * suppression-state event fires only on verdict change,
	 * so evaluations would otherwise never leave the engine). */
	readonly audioShareProofShareable?: boolean;
	readonly audioShareProofCode?: string;
	readonly audioShareProofEvaluations?: number;
	readonly audioShareProofBlockedEvents?: number;
	readonly audioShareProofResumedEvents?: number;
	readonly audioShareProofAgeMs?: number | null;
	readonly audioShareProofStaleEvents?: number;
	readonly audioShareCeilingBlocks?: number;
	readonly audioShareCeilingOverSamples?: number;
	readonly audioShareCeilingPrePeakMax?: number;
	/** Native proof generation the verdict is bound to +
	 * verdicts discarded for generation mismatch (cumulative). */
	readonly audioShareProofGeneration?: number;
	readonly audioShareProofDiscardedEvents?: number;
	readonly audioShareSpawnAttempts?: number;
	readonly audioShareSpawnFailures?: number;
	/** Spawn-layer classification (kind-unresolved /
	 * thread-not-started / thread-finished): the three sum
	 * to audioShareSpawnFailures. Cumulative across engine
	 * generations in main-owned state, like attempts. */
	readonly audioShareSpawnKindUnresolved?: number;
	readonly audioShareSpawnThreadNotStarted?: number;
	readonly audioShareSpawnThreadFinished?: number;
	readonly audioShareSpawnLastFailureReason?: string;
	/** Wanted definitions, mutually explicit: engine intent
	 * (enabled+designated+live send, screen-direct priority
	 * NOT excluded) vs engine capture need (intent &&
	 * !screen-direct; main's wanted definition). Legacy
	 * audioShareWanted is intent in engine reports and
	 * main wanted after main transport overwrites it. */
	readonly audioShareEngineWantedIntent?: boolean;
	readonly audioShareEngineCaptureNeeded?: boolean;
	/** WASAPI open layer below spawn (a started thread
	 * retrying open inside itself): stage counts sum to
	 * the total; last stage/code are label-shaped. */
	readonly audioShareWasapiOpenFailures?: number;
	readonly audioShareWasapiOpenTargetIdentity?: number;
	readonly audioShareWasapiOpenDeviceResolve?: number;
	readonly audioShareWasapiOpenClientActivate?: number;
	readonly audioShareWasapiOpenMixFormat?: number;
	readonly audioShareWasapiOpenStreamInitialize?: number;
	readonly audioShareWasapiOpenCaptureService?: number;
	readonly audioShareWasapiOpenStreamStart?: number;
	readonly audioShareWasapiOpenLastStage?: string;
	readonly audioShareWasapiOpenLastErrorCode?: string;
	/** Designated-output capture handle actually established. */
	readonly audioShareCaptureLive?: boolean;
	/** Capture stop requested but not yet proven (thread join
	 * not returned): captureLive stays true meanwhile and no
	 * replacement capture spawns beside it. */
	readonly audioShareCaptureStopping?: boolean;
	/** Separation proof and capture establishment are
	 * separate states; direct-live/suppression/display
	 * require BOTH. Activity names opening/opened/running/
	 * retrying/terminal/none. Identity-refusal breakdown
	 * counts by kind (sum = total) + last kind/HRESULT. */
	readonly audioShareSeparationProven?: boolean;
	readonly audioShareCaptureEstablished?: boolean;
	/** Engine send-gate verdict + live flag (the single
	 * needed && proven && established judgment, engine-owned)
	 * and this report's named main-side rejection when the
	 * tuple contradicts it (null = consistent). */
	readonly audioShareSendGate?: AudioShareSendGateCode;
	readonly audioShareSendGateLive?: boolean;
	readonly audioShareSendGateRejection?: string | null;
	readonly audioShareCaptureActivity?: string;
	readonly identityRefusals?: number;
	readonly identityRefusalNotSelected?: number;
	readonly identityRefusalExited?: number;
	readonly identityRefusalPidReused?: number;
	readonly identityRefusalOwnTree?: number;
	readonly identityRefusalUnverified?: number;
	readonly identityRefusalNameMismatch?: number;
	readonly identityRefusalNameMissing?: number;
	readonly identityRefusalOther?: number;
	readonly identityRefusalLastKind?: string;
	readonly identityRefusalLastErrorCode?: string;
	/** Identity-probe sub-stages + engine-held fixed fader/send values and measured send peak (diagnostics only). */
	readonly identityProbeOk?: number;
	readonly identityProbeSyncFallback?: number;
	readonly identityProbeOpenProcess?: number;
	readonly identityProbeWait?: number;
	readonly identityProbeExitCode?: number;
	readonly identityProbeProcessTimes?: number;
	readonly identityProbeCreationMissing?: number;
	readonly identityProbeImageQuery?: number;
	readonly identityProbeImageMissing?: number;
	readonly identityProbeOwnPidMissing?: number;
	readonly identityProbeNoSnapshot?: number;
	readonly fixedFaderGainDb?: number;
	readonly fixedSendGainDb?: number;
	readonly fixedSendEffectiveGainDb?: number;
	readonly busFaderGainDb?: number;
	readonly fixedSendRecentPeakDb?: number;
	readonly fixedSendPeakDb?: number;
	readonly identityProbeLastStage?: string;
	readonly fixedStripMuted?: boolean;
	readonly additionalToBus?: boolean;
	readonly busMuted?: boolean;
	readonly additionalSendGainDb?: number;
	readonly additionalSendPeakDb?: number;
	readonly additionalSendRecentPeakDb?: number;
	readonly additionalSendRecentWindowMs?: number;
	readonly discordMasterOnlyFallbackFrames?: number;
	readonly fixedSendRecentWindowMs?: number;
	/** Send-diag freshness (06 re-audit Bus recent / fallback
	 * window): wall stamp of the last diagFresh fold that
	 * actually brought send-diag values, its read-time age and
	 * stale flag. Carryover never re-stamps; the windowed
	 * recent peak drops when stale, cumulative fallback/gain
	 * state stays readable beside the explicit age. */
	readonly sendDiagAtMs?: number;
	readonly sendDiagAgeMs?: number | null;
	readonly sendDiagStale?: boolean;
	readonly suppressionDiscardReasonCounts?: Readonly<Record<string, number>>;
	readonly suppressionDiscardLastReason?: string | null;
	readonly suppressionDiscardLastAtMs?: number | null;
	readonly suppressionConsecutiveDiscards?: number;
	readonly suppressionAnchorResyncEvents?: number;
	readonly suppressionAnchorResyncLastAtMs?: number | null;
	readonly hopPeaks?: unknown;
	readonly pcmWriterDroppedBlocks?: number;
	readonly pcmWriterDroppedBytes?: number;
	readonly eventWriterDropped?: number;
	/** Live captures actually stopped (join returned) because
	 * separation proof was not Proven while still needed. */
	readonly audioShareProofStopEvents?: number;
	/** Effective-verdict episode (bumps on every Proven /
	 * Blocked / not-evaluated transition, proof-stale expiry
	 * included). Bus-2/252 PCM frames carry this stamp; main
	 * forwards only frames of the current Proven episode. */
	readonly audioShareProofEpisode?: number;
	/** Engine wall-clock emission time of this snapshot.
	 * Display only: freshness DECIDES on the monotonic stamp
	 * below (a wall step must not lock snapshot acceptance
	 * or age a young proof stale). */
	readonly suppressionReportEmittedAtMs?: number;
	/** Engine monotonic emission stamp (ms since the engine
	 * process first stamped a report; std::time::Instant, so
	 * it cannot step). Absent only on an engine build that
	 * predates it, where the wall stamp is the stated
	 * fallback base. */
	readonly suppressionReportEmittedMonoMs?: number;
	/** True only when every suppression/proof field of the
	 * complete snapshot is present and well-typed. A partial
	 * report is discarded whole, never default-filled. */
	readonly suppressionReportComplete?: boolean;
	/** Any suppression/proof field present at all. */
	readonly suppressionReportPresent?: boolean;
}

/**
 * What the engine can prove about same-output doubling:
 * signal-proven (audible excluded signal measured), structural
 * (exclusion in force, no audible proof this episode),
 * unproven (direct track sounds and identity cannot prove the
 * additional input is a different output: doubling possible),
 * none (no direct suppression in force). Unproven must never
 * be displayed as proven.
 */
export type StudioSuppressionVerdict = 'none' | 'structural' | 'signal-proven' | 'unproven';

/** Direct-share suppression proof state (engine, on change). */
export interface StudioSuppressionState {
	readonly screenShareDirect: boolean;
	readonly audioShareWanted: boolean;
	readonly audioShareDirectLive: boolean;
	/** Audio-share direct output is actually stopped because
	 * screen-share direct audio wins (one direct track). */
	readonly audioShareSuppressed: boolean;
	/** Same-output additional inputs excluded from Bus/Master. */
	readonly suppressedSourceIds: ReadonlyArray<string>;
	/** Would-be peak (dB) measured on the excluded routes in
	 * the last diagnostics window; -120 = suppressed source
	 * silent in that window (structural only). */
	readonly suppressedPeakDb: number;
	/** Would-be peak since the current suppression generation
	 * began; the signal proof behind a signal-proven verdict. */
	readonly suppressedEpisodePeakDb?: number;
	readonly suppressedRoutes: number;
	readonly suppressionVerdict?: StudioSuppressionVerdict;
	/** Named verdict reason (e.g. direct-identity-incomplete). */
	readonly suppressionReason?: string;
	/** Engine suppression generation (identity/route episode). */
	readonly suppressionGeneration?: number;
	/** Monotonic engine report sequence within one engine
	 * generation; regressing reports are discarded as stale. */
	readonly suppressionReportSeq?: number;
	/** Cumulative episode counters across engine generations
	 * (main-owned offsets): suppression starts, releases and
	 * unproven episodes. */
	readonly suppressionStartedEvents?: number;
	readonly suppressionReleasedEvents?: number;
	readonly suppressionUnprovenEvents?: number;
	/** Overlap-unproven exclusion state + cumulative
	 * started/released counters (main-owned offsets). */
	readonly overlapExcluded?: boolean;
	readonly overlapExcludedStartedEvents?: number;
	readonly overlapExcludedReleasedEvents?: number;
	/** Retiring capture evidence (diagnostics-carried):
	 * source/count/reaped/pending, named no-send sources,
	 * episode/expiry/recovery/discarded counters. */
	readonly retiringCaptureCount?: number;
	readonly retiringCaptureReapedEvents?: number;
	readonly retiringCapturePendingMs?: number | null;
	readonly retiringCaptureSource?: string | null;
	readonly retiringNoSendSources?: ReadonlyArray<string>;
	readonly retiringEpisodeEvents?: number;
	readonly retiringExpiryEvents?: number;
	readonly retiringRecoveryEvents?: number;
	readonly retiringDiscardedEvents?: number;
	/** Reports discarded for sequence regression (main-owned). */
	readonly suppressionStaleReportsDiscarded?: number;
	/** Age of this snapshot when read (main-computed). */
	readonly suppressionAgeMs?: number;
	/** True when no fresh snapshot arrived within the deadline
	 * while the engine runs: the verdict is stale evidence,
	 * not current proof. */
	readonly suppressionStale?: boolean;
	/** Separation-proof owner verdict (engine): false while
	 * the designated output cannot be proven separate from
	 * own playback; the direct share is stopped then, with
	 * audioShareProofReason naming why. Counters prove
	 * re-evaluation (default-output switch, route change). */
	readonly audioShareProofShareable?: boolean;
	readonly audioShareProofCode?: string;
	readonly audioShareProofReason?: string;
	readonly audioShareProofEvaluations?: number;
	readonly audioShareProofBlockedEvents?: number;
	readonly audioShareProofResumedEvents?: number;
	readonly audioShareProofAgeMs?: number | null;
	readonly audioShareProofStaleEvents?: number;
	readonly audioShareCeilingBlocks?: number;
	readonly audioShareCeilingOverSamples?: number;
	readonly audioShareCeilingPrePeakMax?: number;
	/** Native proof generation the verdict is bound to +
	 * verdicts discarded for generation mismatch (cumulative). */
	readonly audioShareProofGeneration?: number;
	readonly audioShareProofDiscardedEvents?: number;
	readonly audioShareSpawnAttempts?: number;
	readonly audioShareSpawnFailures?: number;
	/** Spawn-layer classification (kind-unresolved /
	 * thread-not-started / thread-finished): the three sum
	 * to audioShareSpawnFailures. Cumulative across engine
	 * generations in main-owned state, like attempts. */
	readonly audioShareSpawnKindUnresolved?: number;
	readonly audioShareSpawnThreadNotStarted?: number;
	readonly audioShareSpawnThreadFinished?: number;
	readonly audioShareSpawnLastFailureReason?: string;
	/** Wanted definitions, mutually explicit: engine intent
	 * (enabled+designated+live send, screen-direct priority
	 * NOT excluded) vs engine capture need (intent &&
	 * !screen-direct; main's wanted definition). Legacy
	 * audioShareWanted is intent in engine reports and
	 * main wanted after main transport overwrites it. */
	readonly audioShareEngineWantedIntent?: boolean;
	readonly audioShareEngineCaptureNeeded?: boolean;
	/** WASAPI open layer below spawn (a started thread
	 * retrying open inside itself): stage counts sum to
	 * the total; last stage/code are label-shaped. */
	readonly audioShareWasapiOpenFailures?: number;
	readonly audioShareWasapiOpenTargetIdentity?: number;
	readonly audioShareWasapiOpenDeviceResolve?: number;
	readonly audioShareWasapiOpenClientActivate?: number;
	readonly audioShareWasapiOpenMixFormat?: number;
	readonly audioShareWasapiOpenStreamInitialize?: number;
	readonly audioShareWasapiOpenCaptureService?: number;
	readonly audioShareWasapiOpenStreamStart?: number;
	readonly audioShareWasapiOpenLastStage?: string;
	readonly audioShareWasapiOpenLastErrorCode?: string;
	/** Main-owned wanted-but-unevaluated continuity (see
	 * createShareProofNotEvaluatedTracker): episode age at
	 * read time (null = no episode), cumulative episode and
	 * deadline-expiry counters. Main observes every accepted
	 * report, so the age is correct even when no renderer
	 * surface was open while the share sat unevaluated. */
	readonly audioShareNotEvaluatedAgeMs?: number | null;
	readonly audioShareNotEvaluatedEpisodes?: number;
	readonly audioShareNotEvaluatedExpiries?: number;
	/** Main single-owner wanted snapshot identity (designated
	 * + enabled + live surface): seq orders transitions,
	 * generation binds to the engine generation, state keeps
	 * measured idle distinct from unknown. */
	readonly audioShareWantedSeq?: number;
	readonly audioShareWantedGeneration?: number;
	readonly audioShareWantedState?: 'wanted' | 'idle' | 'unknown';
	/** Designated-output capture actually established (engine).
	 * False + a named blocked code is the stop proof for a
	 * share that never captured; audioShareProofStopEvents
	 * counts live captures actually stopped on proof loss. */
	readonly audioShareCaptureLive?: boolean;
	/** Stop requested, join not yet returned (see diagnostics). */
	readonly audioShareCaptureStopping?: boolean;
	/** Separation proof and capture establishment are
	 * separate states; direct-live/suppression/display
	 * require BOTH. Activity names opening/opened/running/
	 * retrying/terminal/none. Identity-refusal breakdown
	 * counts by kind (sum = total) + last kind/HRESULT. */
	readonly audioShareSeparationProven?: boolean;
	readonly audioShareCaptureEstablished?: boolean;
	/** Engine send-gate verdict + live flag: send, suppression
	 * and direct-live display all derive from this one
	 * reported judgment, never from either leg alone. Absent
	 * gate code + gateLive=false is the main-synthesized
	 * false side (no accepted engine verdict). The rejection
	 * fields are main-owned: cumulative contradictory-report
	 * count + last named rejection, overlaid at read time so a
	 * discarded report is visible immediately. */
	readonly audioShareSendGate?: AudioShareSendGateCode;
	readonly audioShareSendGateLive?: boolean;
	readonly audioShareSendGateRejection?: string | null;
	readonly audioShareSendGateRejectedEvents?: number;
	readonly audioShareSendGateLastRejection?: string | null;
	readonly audioShareCaptureActivity?: string;
	readonly identityRefusals?: number;
	readonly identityRefusalNotSelected?: number;
	readonly identityRefusalExited?: number;
	readonly identityRefusalPidReused?: number;
	readonly identityRefusalOwnTree?: number;
	readonly identityRefusalUnverified?: number;
	readonly identityRefusalNameMismatch?: number;
	readonly identityRefusalNameMissing?: number;
	readonly identityRefusalOther?: number;
	readonly identityRefusalLastKind?: string;
	readonly identityRefusalLastErrorCode?: string;
	/** Identity-probe sub-stages + engine-held fixed fader/send values and measured send peak (diagnostics only). */
	readonly identityProbeOk?: number;
	readonly identityProbeSyncFallback?: number;
	readonly identityProbeOpenProcess?: number;
	readonly identityProbeWait?: number;
	readonly identityProbeExitCode?: number;
	readonly identityProbeProcessTimes?: number;
	readonly identityProbeCreationMissing?: number;
	readonly identityProbeImageQuery?: number;
	readonly identityProbeImageMissing?: number;
	readonly identityProbeOwnPidMissing?: number;
	readonly identityProbeNoSnapshot?: number;
	readonly fixedFaderGainDb?: number;
	readonly fixedSendGainDb?: number;
	readonly fixedSendEffectiveGainDb?: number;
	readonly busFaderGainDb?: number;
	readonly fixedSendRecentPeakDb?: number;
	readonly fixedSendPeakDb?: number;
	readonly identityProbeLastStage?: string;
	readonly fixedStripMuted?: boolean;
	readonly additionalToBus?: boolean;
	readonly hopPeaks?: unknown;
	readonly pcmWriterDroppedBlocks?: number;
	readonly pcmWriterDroppedBytes?: number;
	readonly eventWriterDropped?: number;
	readonly audioShareProofStopEvents?: number;
	/** Effective-verdict episode, cumulative across engine
	 * generations for display; PCM stamps compare against the
	 * current process's raw episode (owner-internal). */
	readonly audioShareProofEpisode?: number;
	/** Engine wall-clock emission time (display only; the
	 * freshness age anchors to the monotonic stamp). */
	readonly suppressionReportEmittedAtMs?: number;
	readonly suppressionReportEmittedMonoMs?: number;
	/** Partial/malformed suppression reports discarded whole
	 * (main-owned): a partial report must not fabricate an
	 * idle/proven state or refresh freshness. */
	readonly suppressionIncompleteReportsDiscarded?: number;
	/** Named discard reason counts (main-owned, .94: a single
	 * incomplete counter hid which clause locked acceptance
	 * out for 1600+ reports). Sum = stale + incomplete. */
	readonly suppressionDiscardReasonCounts?: Readonly<Record<string, number>>;
	readonly suppressionDiscardLastReason?: string | null;
	readonly suppressionDiscardLastAtMs?: number | null;
	readonly suppressionConsecutiveDiscards?: number;
	readonly suppressionAnchorResyncEvents?: number;
	readonly suppressionAnchorResyncLastAtMs?: number | null;
	readonly busMuted?: boolean;
	readonly additionalSendGainDb?: number;
	readonly additionalSendPeakDb?: number;
	readonly additionalSendRecentPeakDb?: number;
	readonly additionalSendRecentWindowMs?: number;
	readonly discordMasterOnlyFallbackFrames?: number;
	readonly fixedSendRecentWindowMs?: number;
	/** Bus-2 frames dropped in main because separation proof
	 * was blocked/expired when the frame arrived (in-flight
	 * frames generated before the flip). */
	readonly shareDirectPcmDroppedEvents?: number;
	/** Retained last audio-share engine error + count (main-owned;
	 * lastError cleared on recovery erased spawn-refusal evidence). */
	readonly audioShareLastError?: string | null;
	readonly audioShareErrorEvents?: number;
	/** Main wanted (capture-need definition: intent &&
	 * !screen-direct), transported beside the engine
	 * intent/needed fields so the two definitions can be
	 * told apart in one snapshot/copy. */
	readonly audioShareMainWanted?: boolean;
	/** Label-shaped halves of audioShareLastError (classified
	 * kind / WASAPI open stage / HRESULT): the free-text
	 * message itself never renders in the debug copy
	 * (it became `other` and can carry device/process
	 * names), these name the failure instead. */
	readonly audioShareLastErrorStage?: string | null;
	readonly audioShareLastErrorOpenStage?: string | null;
	readonly audioShareLastErrorCode?: string | null;
	/** Bus-252 (Discord mix containing direct share) frames
	 * dropped whole in main for the same reason; Master-only
	 * bus 253 is never dropped by this gate. */
	readonly discordSharePcmDroppedEvents?: number;
	/** PCM chunks dropped whole because they arrived from a
	 * dead engine process after a respawn (main-owned): old
	 * Master/share audio must never ride the new generation,
	 * whose proof episode numbering restarts and could
	 * collide with the dead process's stamps. */
	readonly staleEnginePcmChunksDropped?: number;
	/** Parse-time completeness of the snapshot this state came
	 * from (event reports only; stored states are complete or
	 * a named main-synthesized discard placeholder). */
	readonly suppressionReportComplete?: boolean;
	/** Engine generation that produced this verdict. A verdict
	 * from a dead generation is discarded (blocked/unknown),
	 * never carried into the next process; counters are
	 * cumulative across generations (main-owned offsets). */
	readonly engineGeneration?: number;
	readonly atMs: number;
}
export interface StudioEngineChainSlotDiag {
	readonly slotId: string;
	readonly loaded: boolean;
	readonly bypassed: boolean;
	readonly failed: boolean;
	readonly processed: boolean;
	readonly inDb: number;
	readonly outDb: number;
}

export interface StudioEngineSilenceWarning {
	readonly source: string;
	readonly silent: boolean;
	readonly message: string;
	/** Capture fault kind: capture-stalled (frames stopped,
	 * distinct from silent samples; fixed track = Master
	 * no-send, additional endpoint = that strip only) /
	 * capture-missing / recovered / capture-stalled-cleared
	 * (display gate change, not a frame recovery). Absent for
	 * plain silence warnings. */
	readonly kind?: string;
	readonly framesCaptured?: number;
	readonly lastFrameAgeMs?: number | null;
}

export interface StudioEngineLatencySlot {
	readonly slotId: string;
	/** Plug-in-declared latency (not an acoustic measurement). */
	readonly latencySamples: number;
	readonly failed: boolean;
	readonly bypassed?: boolean;
	readonly chain?: string;
	/** External VST3 load/reload in flight (track silent, not
	 * dry-passed; distinct from failed). */
	readonly loading?: boolean;
}

export interface StudioEngineLatencyPath {
	readonly captureRingMs: number;
	readonly engineBlockMs: number;
	readonly pluginMs: number;
	readonly voicePluginMs?: number;
	readonly masterPluginMs?: number;
	readonly compensationMs: number;
	readonly bridgeMs: number;
	readonly workletMs: number;
	readonly estimatedVoiceMs: number;
	readonly estimatedLiveMs: number;
}

export interface StudioEngineLatency {
	readonly totalSamples: number;
	readonly totalMs: number;
	/** Whole-path budget estimate (design values); null on old engines. */
	readonly path: StudioEngineLatencyPath | null;
	readonly slots: ReadonlyArray<StudioEngineLatencySlot>;
}

export type StudioEngineEvent =
	| {readonly type: 'ready'; readonly version: string; readonly platform: string}
	| ({readonly type: 'levels'} & StudioEngineLevels)
	| ({readonly type: 'silence-warning'} & StudioEngineSilenceWarning)
	| ({readonly type: 'latency'} & StudioEngineLatency)
	| ({readonly type: 'latency-diagnostics'} & StudioEngineLatencyDiagnostics)
	| {readonly type: 'load-failed'; readonly slotId: string; readonly reason: string}
	| {readonly type: 'plugin-loaded'; readonly slotId: string; readonly name: string; readonly classId: string; readonly path: string; readonly diagnostics: string}
	| {readonly type: 'error'; readonly message: string; readonly slotId?: string; readonly source?: string; readonly stage?: string; readonly openStage?: string | null; readonly errorCode?: string}
	| {readonly type: 'capture-recovered'; readonly source: string}
	| ({readonly type: 'suppression-state'} & Omit<StudioSuppressionState, 'atMs'>)
	| {readonly type: 'editor-opened'; readonly slotId: string; readonly name: string; readonly visible: boolean; readonly diagnostics: string}
	| {readonly type: 'editor-failed'; readonly slotId: string; readonly stage: string; readonly message: string}
	| {readonly type: 'editor-closed'; readonly slotId: string; readonly x?: number; readonly y?: number}
	| {readonly type: 'plugin-loading'; readonly slotId: string}
	| {readonly type: 'editor-opening'; readonly slotId: string}
	| {readonly type: 'plugin-state'; readonly slotId: string; readonly stateBase64: string}
	| {
			readonly type: 'activity-ack';
			readonly gateSeq: number;
			readonly voiceSendMuted: boolean;
			readonly pushToTalkGated: boolean;
			readonly masterSendBlocked: boolean;
			readonly playbackRoute: 'default' | 'explicit' | 'unknown';
			readonly screenSeq: number;
			readonly liveSharing: boolean;
			readonly screenShareAudioDirect: boolean;
			readonly screenShareAudioOutput: ScreenShareAudioOutputIdentity | null;
	  }
	| {readonly type: 'pong'};

/** Desired Master OUT gate values a gate report must ack.
 * playbackRoute rides the same acked hop: the engine
 * separation-proof owner consumes it, so an ack that does
 * not echo the route proves nothing about the route. */
export interface StudioGateValues {
	readonly voiceSendMuted: boolean;
	readonly pushToTalkGated: boolean;
	readonly masterSendBlocked: boolean;
	readonly playbackRoute: 'default' | 'explicit' | 'unknown';
}

/** Screen-share suppression tuple a screen report must ack:
 * the engine echoes it (with the main seq) only after the
 * tuple is stored in the shared state suppression reads.
 * Publish of a direct track waits for this ack, so doubling
 * cannot precede suppression. */
export interface StudioScreenValues {
	readonly liveSharing: boolean;
	readonly screenShareAudioDirect: boolean;
	readonly screenShareAudioOutput: ScreenShareAudioOutputIdentity | null;
}

export interface StudioScreenAckCounters {
	/** attempts = successes + failures + engineStopped
	 * (+ in-flight): every wait resolves exactly once. */
	readonly attempts: number;
	/** Attempts the engine acked applying the tuple. */
	readonly successes: number;
	/** Attempts that hit the ack deadline. */
	readonly failures: number;
	/** Attempts resolved because the engine was stopped
	 * (no Master audio; tuple ships on spawn). Counted
	 * apart from successes: ok:true here is not an ack. */
	readonly engineStopped: number;
	readonly staleEngineAcks: number;
}

export interface StudioScreenAckResult {
	readonly ok: boolean;
	/** False with ok:true means the engine is stopped (no
	 * Master audio exists; the stored tuple ships on spawn
	 * before any PCM). */
	readonly engineAcked: boolean;
	readonly error: string | null;
	readonly seq: number;
	readonly echo: StudioScreenValues | null;
	readonly counters: StudioScreenAckCounters;
}

/** Identity echo match: every field the intent named must
 * echo exactly; an unnamed deviceName may echo freely. */
export function screenIdentityEchoMatches(
	desired: ScreenShareAudioOutputIdentity | null,
	echo: ScreenShareAudioOutputIdentity | null,
): boolean {
	if (desired == null || echo == null) return desired == null && echo == null;
	return (
		desired.inputKind === echo.inputKind &&
		(desired.inputGroup ?? null) === (echo.inputGroup ?? null) &&
		desired.deviceId === echo.deviceId &&
		desired.targetProcessId === echo.targetProcessId &&
		desired.targetProcessName === echo.targetProcessName &&
		desired.channelPairStart === echo.channelPairStart
	);
}

export interface StudioGateAckResult {
	readonly ok: boolean;
	/** True only when the native engine itself acked applying
	 * the gate. False with ok:true means the engine is stopped
	 * (no Master audio exists; the stored gate is sent on
	 * spawn before any PCM). */
	readonly engineAcked: boolean;
	readonly error: string | null;
	/** Owner latch state after this attempt (see snapshot).
	 * True during a provisional lift: recovery is unproven
	 * until the unblocked gate itself is acked. */
	readonly failed: boolean;
	/** True when a newer gate wait owned the outcome; this
	 * attempt neither proved nor latched the gate. */
	readonly superseded: boolean;
	readonly counters: StudioGateAckCounters;
}

/** Proof counters for the gate-ack hop (main -> engine). */
export interface StudioGateAckCounters {
	/** waitForGateAck calls, incl. owner self-recovery.
	 * attempts = successes + failures + superseded +
	 * coalescedReports + engineStopped (+ in-flight). */
	readonly attempts: number;
	/** Attempts the engine acked applying the desired gate. */
	readonly successes: number;
	/** Attempts that timed out and (re-)latched fail-closed. */
	readonly failures: number;
	/** Attempts resolved because the engine was stopped
	 * (accepted unlatched, or latch held failed): neither
	 * an engine ack nor a timeout, never left as residue
	 * indistinguishable from an in-flight wait. */
	readonly engineStopped: number;
	/** Latch true -> false transitions proven by an engine ack
	 * of the unblocked desired gate (never by engine stop). */
	readonly recoveries: number;
	/** Attempts abandoned because a newer gate report owns
	 * the outcome; they never flip the latch. */
	readonly superseded: number;
	/** Provisional lifts rolled back unproven (superseded,
	 * timed out, or engine stopped mid-lift). */
	readonly provisionalRollbacks: number;
	/** Engine acks discarded as stale/future/regressing seq;
	 * they never prove the current gate. */
	readonly staleEngineAcks: number;
	/** Renderer gateSeq values behind the highest seen (page
	 * reload, second window): ordering is owned by the main
	 * wait token, so a regressed seq is evidence, not a wedge. */
	readonly gateSeqRegressions: number;
	/** Identical desired-gate reports that joined the pending
	 * proof instead of superseding it / resetting its deadline. */
	readonly coalescedReports: number;
	/** Proof epochs that hit their anchored deadline (churn
	 * cannot extend an epoch; expiry latches fail-closed). */
	readonly deadlineExpirations: number;
	/** Engine generations whose gate/share proof was discarded
	 * on exit/spawn failure while a send needed the engine. */
	readonly proofDiscards: number;
	/** Spawn failures (binary missing / spawn error): retried
	 * at capped backoff while wanted, never budget-stopped. */
	readonly spawnFailures: number;
	readonly spawnRetries: number;
}

/**
 * The gate-ack failure latch has exactly ONE owner: this
 * main-process StudioEngine, the hop that can prove the
 * native engine applied the gate. The renderer keeps only a
 * mirror of this snapshot (plus its own IPC-transport proof)
 * and never sets/clears the latch from its retry count.
 * The latch survives renderer reload and engine restart;
 * recovery is proven here (two-phase: blocked ack, then an
 * ack of the unblocked desired gate) and broadcast, so a
 * stopped engine or a reloaded renderer can neither fix the
 * call into silent no-send nor falsely claim recovery.
 */
export interface StudioGateAckSnapshot {
	readonly failed: boolean;
	/** Gate values main currently holds for the engine. */
	readonly desired: StudioGateValues;
	readonly lastEngineAckAtMs: number | null;
	readonly lastEngineAck: StudioGateValues | null;
	readonly lastError: string | null;
	readonly counters: StudioGateAckCounters;
	/** Current engine generation; acks/verdicts from older
	 * generations are discarded, never applied. */
	readonly engineGeneration: number;
}

export interface StudioEngineStatus {
	readonly running: boolean;
	readonly ready: boolean;
	readonly binaryPath: string | null;
	readonly version: string | null;
	readonly platform: string | null;
	readonly levels: StudioEngineLevels | null;
	readonly silenceWarning: StudioEngineSilenceWarning | null;
	/** Every active per-source silence warning (never hidden). */
	readonly silenceWarnings: ReadonlyArray<StudioEngineSilenceWarning>;
	/** Per-slot fault reasons (load failure / crash isolation). */
	readonly slotFaults: ReadonlyArray<{readonly slotId: string; readonly reason: string}>;
	/** External slots currently loading/reloading: slot face
	 * shows 読込中, track silent (never dry-passed). */
	readonly loadingSlotIds: ReadonlyArray<string>;
	readonly latency: StudioEngineLatency | null;
	/** Latest measured capture/engine diagnostics (1 Hz), or null. */
	readonly latencyDiagnostics: StudioEngineLatencyDiagnostics | null;
	/** Latest suppression proof state, or null before the
	 * engine first reports it. */
	readonly suppression: StudioSuppressionState | null;
	readonly lastError: string | null;
	/** Fixed-track (standard input) capture failure, or null.
	 * While set, Master OUT is explicit no-send in Gate 1. */
	readonly fixedInputError: string | null;
	readonly restartCount: number;
	/** Crash restarts scheduled after the fast budget was
	 * exhausted (capped-delay retries while wanted). */
	readonly restartBudgetRetries: number;
	/** PCM frames dropped because a sequence gap was observed. */
	readonly droppedPcmFrames: number;
	/** Bus-253 (Discord Master-only) frames dropped in main's
	 * parser (empty, non-stereo, duplicate/out-of-order seq):
	 * the one live bus whose parser drops were silent. */
	readonly discordMasterPcmDroppedFrames: number;
	/** Corrupt FXP header events (channels/frames out of range)
	 * that forced a 1-byte resync; renderer malformedPcmFrames
	 * counts IPC frame shape and can never see these. */
	readonly pcmCorruptHeaderResyncs: number;
	/** Bytes discarded while resyncing (garbage before a magic,
	 * no-magic chunks beyond a partial-magic tail, corrupt skip). */
	readonly pcmResyncDiscardedBytes: number;
	/** Well-framed frames on unknown/retired buses, ignored. */
	readonly pcmUnknownBusFrames: number;
	/** PCM consumer callbacks that threw (frame consumed, seq
	 * already advanced, parser continued). Discord's deferred
	 * handler runs later and has its own StudioIpc counter. */
	readonly pcmCallbackExceptions: number;
	readonly activity: ActivityState;
	readonly monitorMode: boolean;
	/** True while activity demands the engine (call/live/Discord/UI). */
	readonly desiredRunning: boolean;
	/** Slots fault-isolated after repeated unknown crashes:
	 * their track is silent (never dry-passed), runtime only,
	 * never written to the profile. */
	readonly isolatedSlotIds: ReadonlyArray<string>;
	/** Why the engine is not running, or null while running/starting. */
	readonly stopReason: string | null;
	/** Gate ack owner snapshot: latch + proof counters. */
	readonly gateAck: StudioGateAckSnapshot;
	readonly engineGeneration: number;
	readonly spawnFailures: number;
	readonly spawnRetries: number;
	/** stdin backpressure hop: coalesced/dropped commands and
	 * the pending tail while the engine stops reading (see
	 * StudioEngineStdin). Cumulative across generations;
	 * pendingNow/blockedNow are current. */
	readonly stdinBackpressure: StudioEngineStdinCounters;
}

export interface StudioEngineCallbacks {
	/** Gate-ack latch transition (owner -> renderer mirror). */
	readonly onGateAckChange?: (snapshot: StudioGateAckSnapshot) => void;
	/** Master OUT PCM (bus 1): interleaved stereo float32,
	 * 48 kHz. The one signal: published as a single stereo
	 * track and listened to locally by Monitor playback and
	 * the mic test. There is no Voice/Mix split bus and no
	 * Monitor cue / mic-test bus. */
	/** Stamp: engine seq + generation + main gate epoch/open
	 * (MasterPcmStamp), so the publish bridge can drop
	 * duplicates, previous-engine tails and gate-closed
	 * samples instead of trusting arrival order. */
	readonly onMasterPcm?: (samples: Float32Array, stamp: MasterPcmStamp) => void;
	/**
	 * Direct share-audio PCM (bus 2): share-origin capture with
	 * strip preamp/fader/pan only, bypassing mixer routing and
	 * the master. Published as its own ScreenShareAudio track.
	 */
	readonly onShareDirectPcm?: (samples: Float32Array) => void;
	/**
	 * Discord PCM (bus 253 Master-only, bus 252 Master+direct
	 * share): interleaved stereo float32, 48 kHz. Bus 252 is
	 * dropped whole in main while separation proof is
	 * blocked/expired, so in-flight share audio generated
	 * before a proof flip never reaches Discord.
	 */
	readonly onDiscordPcm?: (samples: Float32Array, containsShare: boolean) => void;
	/** Every parsed engine event, for UI/logging. */
	readonly onEvent?: (event: StudioEngineEvent) => void;
	/**
	 * Record a crash strike for an unambiguously identified culprit
	 * slot (see identifyCrashCulprit). The callback persists strikes
	 * and blacklists only on repeated crashes; return the updated
	 * profile so a restart configures with it.
	 */
	readonly onBlacklistSlots?: (
		slotIds: ReadonlyArray<string>,
		reason: string,
	) => StudioProfile | null | undefined;
}

const PCM_MAGIC = Buffer.from('FXP2', 'ascii');
/** Legacy framing without the proof-episode stamp: Master /
 * Master-only Discord frames still parse, but share-containing
 * frames (bus 2/252) are dropped+counted — their generating
 * verdict episode cannot be proven. */
const PCM_MAGIC_LEGACY = Buffer.from('FXP1', 'ascii');
const PCM_HEADER_BYTES = 16; // magic(4) + bus(1) + channels(1) + frames u16 + seq u32 + proof-episode u32
const PCM_HEADER_BYTES_LEGACY = 12;
const PCM_BUS_MASTER = 1;
const PCM_BUS_SHARE_DIRECT = 2;
/** Reserved dedicated Discord destination bus (same Master OUT). */
const PCM_BUS_DISCORD = 253;
/** Discord mix containing direct-share audio (proof-gated). */
const PCM_BUS_DISCORD_WITH_SHARE = 252;
/** FXP samples are f32 LE. On a little-endian host an aligned
 * payload copies as one Float32Array slice instead of a
 * readFloatLE call per sample (480 per 5 ms stereo frame, the
 * parser's measured hot spot); anything else keeps the exact
 * per-sample decode. */
const HOST_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const MAX_PCM_CHANNELS = 8;
const MAX_PCM_FRAMES_PER_PACKET = 48000; // 1 s at 48 kHz; anything larger is corruption
const MAX_RESTARTS = 5;
const RESTART_BASE_DELAY_MS = 500;
const RESTART_MAX_DELAY_MS = 30000;
/** Ready for this long counts as stable and resets the restart budget. */
const STABLE_AFTER_MS = 30000;
const SHUTDOWN_KILL_AFTER_MS = 2000;
/** Editor sessions hold the engine at least this long while otherwise idle. */
const EDITOR_HOLD_MIN_MS = 120000;
/** No `ready` event within this long = hung startup; kill + restart. */
const STARTUP_TIMEOUT_MS = 15000;
/**
 * No PCM frame for this long while a destination is live (call /
 * share / Discord / mic test, where the engine emits every 5 ms) =
 * wedged audio loop; kill + restart instead of silent dead air.
 */
const PCM_WATCHDOG_MS = 5000;
/**
 * Deadline for one editor-creation attempt to produce
 * editor-opened / editor-failed, measured from creation
 * start (the editor-opening breadcrumb), not from the open
 * request. This is the single owner of the deadline (native
 * mirrors the value as EDITOR_OPEN_TIMEOUT_SECS in vst3.rs):
 * neither platform editor path had one (Windows only had the
 * state-capture watchdog), so a hung vendor
 * createView/attached left the slot "opening" forever. The
 * plug-in load phase before creation has its own named
 * loading state and 60 s native preload deadline, so while
 * the slot is loading the editor deadline is disarmed -- a
 * slow WaveShell load (or an authorization popup during
 * load) must not consume the creation budget and fault the
 * editor before creation even starts. On expiry a named
 * editor-failed (stage=editor-open-timeout) is surfaced, the
 * pending claim is cleared so the user can retry, and the
 * engine stays held for that slot: vendor GUI creation
 * cannot be killed in-process and an authorization popup
 * must never be timed out on the user, so a late
 * editor-opened still recovers, and a retry while creation
 * is still in flight coalesces natively instead of queueing
 * a second creation behind the popup. Audio/call never stop
 * for an editor hang; a timeout is never a blacklist strike.
 */
const EDITOR_OPEN_TIMEOUT_MS = 30000;

export interface StudioEngineOptions {
	/** Test seam; production uses STARTUP_TIMEOUT_MS. */
	readonly startupTimeoutMs?: number;
	/** Test seam; production uses PCM_WATCHDOG_MS. */
	readonly pcmWatchdogMs?: number;
	/** Test seam; production grace is fixed at 10 s (not a setting). */
	readonly powerGraceMs?: number;
	/** Test seam; production uses EDITOR_OPEN_TIMEOUT_MS. */
	readonly editorOpenTimeoutMs?: number;
	/** Test seam; production self-recovery deadline is 2 s. */
	readonly gateAckRecoveryTimeoutMs?: number;
	/** Test seam; production uses RESTART_MAX_DELAY_MS. */
	readonly restartMaxDelayMs?: number;
}

export const ENGINE_NOT_FOUND_ERROR =
	'engine binary not found: studio-engine が見つかりません。' +
	'`pnpm --filter fluxer_desktop build:studio-engine` でビルドするか、' +
	'FLUXER_STUDIO_ENGINE 環境変数でパスを指定してください。';

function engineBinaryName(): string {
	return process.platform === 'win32' ? 'studio-engine.exe' : 'studio-engine';
}

function appPath(): string | null {
	try {
		return app.getAppPath();
	} catch {
		return null;
	}
}

/**
 * Locate the engine binary, in priority order: explicit env override,
 * packaged extraResources, next to the portable executable, then dev
 * build outputs. Returns null when absent (never throws).
 */
let locateCache: {key: string; at: number; path: string | null} | null = null;

export function locateStudioEngineBinary(): string | null {
	// getStatus() is polled every 250 ms while the mixer is open and
	// the engine is stopped; probing ~7 candidate paths with
	// existsSync each poll is pure filesystem traffic (worse on a
	// portable USB stick). Cache briefly, keyed by the inputs that
	// can change the answer.
	const cacheKey = `${process.env.FLUXER_STUDIO_ENGINE ?? ''}|${process.resourcesPath ?? ''}|${process.execPath}`;
	const now = Date.now();
	if (locateCache != null && locateCache.key === cacheKey && now - locateCache.at < 2000) {
		return locateCache.path;
	}
	const name = engineBinaryName();
	const candidates: Array<string> = [];
	const fromEnv = process.env.FLUXER_STUDIO_ENGINE;
	if (fromEnv != null && fromEnv.length > 0) candidates.push(fromEnv);
	if (typeof process.resourcesPath === 'string' && process.resourcesPath.length > 0) {
		candidates.push(join(process.resourcesPath, 'studio-engine', name));
	}
	// Portable folder: binary dropped next to the app executable.
	const execDir = dirname(process.execPath);
	candidates.push(join(execDir, 'studio-engine', name), join(execDir, name));
	const base = appPath();
	if (base != null) {
		candidates.push(
			join(base, 'native', 'studio-engine', 'dist-bin', name),
			join(base, 'native', 'studio-engine', 'target', 'release', name),
			// Dev: app path may be dist/ or the repo subdir layout.
			join(base, '..', 'native', 'studio-engine', 'dist-bin', name),
			join(base, '..', 'native', 'studio-engine', 'target', 'release', name),
		);
	}
	const found = candidates.find((candidate) => existsSync(candidate)) ?? null;
	locateCache = {key: cacheKey, at: now, path: found};
	return found;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value != null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Levels events carry slow diagnostics (chainSlots / tickLateMs /
 * captureRingMs) at most once per second, while meters and
 * built-in GR arrive at the full tier rate. Preserve the last
 * reported diagnostics across meter-only events so consumers never
 * see them flicker away; a fresh report always replaces them.
 * Exported for tests.
 */
export function mergeLevelsDiagnostics(
	previous: StudioEngineLevels | null,
	event: StudioEngineLevels,
): StudioEngineLevels {
	return {
		voiceDb: event.voiceDb,
		liveLeftDb: event.liveLeftDb,
		liveRightDb: event.liveRightDb,
		masterLeftDb: event.masterLeftDb,
		masterRightDb: event.masterRightDb,
		voiceClip: event.voiceClip,
		liveClip: event.liveClip,
		...(event.sources != null ? {sources: event.sources} : {}),
		...(event.buses != null ? {buses: event.buses} : {}),
		...(event.builtinGr != null ? {builtinGr: event.builtinGr} : {}),
		...(event.chainSlots != null
			? {chainSlots: event.chainSlots}
			: previous?.chainSlots != null
				? {chainSlots: previous.chainSlots}
				: {}),
		...(event.tickLateMs != null
			? {tickLateMs: event.tickLateMs}
			: previous?.tickLateMs != null
				? {tickLateMs: previous.tickLateMs}
				: {}),
		...(event.captureRingMs != null
			? {captureRingMs: event.captureRingMs}
			: previous?.captureRingMs != null
				? {captureRingMs: previous.captureRingMs}
				: {}),
		...(event.captureRingMicMs != null
			? {captureRingMicMs: event.captureRingMicMs}
			: previous?.captureRingMicMs != null
				? {captureRingMicMs: previous.captureRingMicMs}
				: {}),
		...(event.captureRingInputMs != null
			? {captureRingInputMs: event.captureRingInputMs}
			: previous?.captureRingInputMs != null
				? {captureRingInputMs: previous.captureRingInputMs}
				: {}),
		...(event.engineProcessMsMax != null
			? {engineProcessMsMax: event.engineProcessMsMax}
			: previous?.engineProcessMsMax != null
				? {engineProcessMsMax: previous.engineProcessMsMax}
				: {}),
	};
}

/** Suppressed peak dB: absent/invalid is silence (-120),
 * never 0 dB. Defaulting a missing peak to 0 fabricated a
 * full-scale measured signal and made an incomplete report
 * look signal-proven. */
function parseSuppressedPeakDb(value: unknown): number {
	return typeof value === 'number' && Number.isFinite(value)
		? Math.min(24, Math.max(-120, value))
		: -120;
}

/** Non-negative integer counter/route count, else null. */
function parseSuppressionCount(value: unknown): number | null {
	return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function parseSuppressionVerdict(value: unknown): StudioSuppressionVerdict | null {
	return value === 'none' || value === 'structural' || value === 'signal-proven' || value === 'unproven'
		? value
		: null;
}

/**
 * Verdict for a report that carries none (old engine or a
 * malformed event): any claimed suppression without a verdict
 * is unproven, never proven; a fully idle report is none.
 */
function deriveSuppressionVerdict(input: {
	screenShareDirect: boolean;
	audioShareWanted: boolean;
	audioShareDirectLive: boolean;
	audioShareSuppressed: boolean;
	suppressedSourceIds: ReadonlyArray<string>;
}): {verdict: StudioSuppressionVerdict; reason: string} {
	if (
		input.suppressedSourceIds.length > 0 ||
		input.audioShareSuppressed ||
		input.audioShareDirectLive ||
		(input.screenShareDirect && input.audioShareWanted)
	) {
		return {verdict: 'unproven', reason: 'suppression-report-incomplete'};
	}
	return {verdict: 'none', reason: 'no-direct-suppression'};
}

/**
 * Cross-check a reported verdict against the signal evidence
 * in the same report. The verdict word alone is not proof:
 * signal-proven requires suppressed ids, at least one
 * would-have-sounded route and an audible episode peak
 * (> -70 dB, the silence-detector threshold; a -100 dB dither
 * peak kept out proves nothing audible); structural requires
 * an actual exclusion (ids or the audio share stopped by
 * screen priority); none must not coexist with excluded ids
 * or a suppressed share. Any inconsistency downgrades to
 * unproven with a named reason, never to proven.
 */
export function reconcileSuppressionVerdict(input: {
	verdict: StudioSuppressionVerdict;
	reason: string;
	screenShareDirect: boolean;
	audioShareWanted?: boolean;
	audioShareDirectLive: boolean;
	audioShareSuppressed: boolean;
	/** Stop in progress: direct already left the mix, but the
	 * episode evidence is the stop proof, not a contradiction. */
	audioShareCaptureStopping?: boolean;
	suppressedSourceIds: ReadonlyArray<string>;
	suppressedRoutes: number;
	suppressedPeakDb?: number;
	suppressedEpisodePeakDb: number;
}): {verdict: StudioSuppressionVerdict; reason: string} {
	const inconsistent = {verdict: 'unproven' as const, reason: 'suppression-report-inconsistent'};
	// Both direct tracks live is accepted as the named
	// unproven state it is (never discarded whole, never
	// proven): the PCM gate stays stopped because the proven
	// tuple requires screen/suppressed false.
	if (input.screenShareDirect && input.audioShareDirectLive) {
		return {verdict: 'unproven', reason: 'both-direct-tracks-live'};
	}
	// Direct-state contradictions poison every verdict word:
	// both direct tracks live, a share simultaneously live and
	// suppressed, suppression without screen priority or
	// without a wanted share, a live share nobody wanted, and
	// an episode peak below the window peak it must contain.
	if (
		(input.audioShareSuppressed && input.audioShareDirectLive) ||
		(input.audioShareSuppressed && !input.screenShareDirect) ||
		(input.audioShareSuppressed && input.audioShareWanted === false) ||
		(input.audioShareDirectLive && input.audioShareWanted === false) ||
		(input.suppressedPeakDb != null &&
			input.suppressedEpisodePeakDb < input.suppressedPeakDb - 0.01) ||
		(input.suppressedRoutes > 0 && input.suppressedSourceIds.length === 0)
	) {
		return inconsistent;
	}
	switch (input.verdict) {
		case 'signal-proven':
			return input.suppressedSourceIds.length > 0 &&
				input.suppressedRoutes > 0 &&
				input.suppressedEpisodePeakDb > -70 &&
				(input.screenShareDirect ||
					input.audioShareDirectLive ||
					input.audioShareCaptureStopping === true)
				? {verdict: input.verdict, reason: input.reason}
				: inconsistent;
		case 'structural':
			// Exclusion must be in force for a live direct track:
			// ids with no direct track, or routes/peaks without
			// excluded ids, are not structural proof.
			return (input.screenShareDirect ||
				input.audioShareDirectLive ||
				input.audioShareSuppressed ||
				input.audioShareCaptureStopping === true) &&
				(input.suppressedSourceIds.length > 0 || input.audioShareSuppressed) &&
				(input.suppressedSourceIds.length > 0 || input.suppressedRoutes === 0)
				? {verdict: input.verdict, reason: input.reason}
				: inconsistent;
		case 'none':
			// Both direct tracks sounding, a suppressed share,
			// excluded ids/routes, or an audible would-be peak
			// can never be "none": each is suppression evidence
			// the verdict word denies.
			return input.suppressedSourceIds.length === 0 &&
				!input.audioShareSuppressed &&
				!(input.screenShareDirect && input.audioShareDirectLive) &&
				input.suppressedRoutes === 0 &&
				input.suppressedEpisodePeakDb <= -70 &&
				(input.suppressedPeakDb == null || input.suppressedPeakDb <= -70)
				? {verdict: input.verdict, reason: input.reason}
				: inconsistent;
		case 'unproven':
			return {verdict: input.verdict, reason: input.reason};
	}
}

/** Suppression snapshots arrive on change and at 1 Hz via
 * diagnostics; older than this while read, the snapshot is
 * stale evidence, not current proof. */
export const SUPPRESSION_FRESH_MS = 2500;

/** Engine separation-proof deadline (SHARE_PROOF_MAX_AGE_MS in
 * the native engine): a Proven verdict is honoured at most
 * this long after its evaluation started. The engine already
 * expires it to proof-stale; main mirrors the deadline so a
 * malformed / merged / report-stalled Proven cannot read as
 * current proof in the bridge gate or the UI. */
export const SHARE_PROOF_MAX_AGE_MS = 1000;

/** How long a wanted share may stay not-evaluated before it
 * is the named proof-not-evaluated-timeout failure (mirrors
 * STUDIO_SHARE_PROOF_NOT_EVALUATED_DEADLINE_MS in the
 * renderer). Generation churn restarts the episode clock but
 * expiry is capped at twice this from the start of the
 * continuous wanted-but-unevaluated stretch, so restarts
 * cannot postpone the failure forever. */
export const SHARE_PROOF_NOT_EVALUATED_DEADLINE_MS = 2500;

export interface ShareProofNotEvaluatedSnapshot {
	readonly ageMs: number | null;
	readonly episodes: number;
	readonly expiries: number;
	readonly expired: boolean;
	readonly wantedState: 'wanted' | 'idle' | 'unknown';
	readonly wantedSeq: number;
	readonly wantedGeneration: number;
}

/** The one wanted definition, owned by main: designated
 * output + enabled + a live send surface (call / live share
 * / Discord sending). wanted=null is unknown (no profile
 * yet), never idle. receivedMonoMs is the monotonic receipt
 * time; seq orders snapshots within a generation. */
export interface ShareProofWantedSnapshot {
	readonly wanted: boolean | null;
	readonly generation: number;
	readonly seq: number;
	readonly receivedMonoMs: number;
}

/**
 * Single owner of the wanted-but-unevaluated deadline in
 * main. The renderer tracker alone started its clock at
 * first surface observation: a share stuck unevaluated while
 * the mixer and settings were closed read as freshly pending
 * when a surface finally opened, and its expiry was never
 * counted. Main observes every accepted suppression report
 * (on change and 1 Hz), so continuity is measured whether
 * or not any surface is watching. Unknown states (incomplete
 * report / discarded generation placeholders) keep the
 * clock; an evaluated verdict or an explicitly unwanted
 * share ends the episode; idle not-evaluated never expires.
 */
export function createShareProofNotEvaluatedTracker(): {
	observe: (
		state: StudioSuppressionState | null,
		/** Monotonic clock (performance.now in main). */
		nowMs: number,
		wantedSnapshot?: ShareProofWantedSnapshot,
	) => void;
	snapshot: (nowMs: number) => ShareProofNotEvaluatedSnapshot;
} {
	let episodeKey: string | null = null;
	let firstSeenAtMs: number | null = null;
	let continuousSinceMs: number | null = null;
	let expiryCounted = false;
	let episodes = 0;
	let expiries = 0;
	/** Emission time of the last applied observation: an
	 * older report (queued pipe snapshot, wall-clock step in
	 * the engine) arriving after a newer one is stale
	 * evidence and must not end, restart or pre-expire the
	 * episode the newer report owns. */
	let lastObservedAtMs: number | null = null;
	let idleLatched = false;
	let wantedState: 'wanted' | 'idle' | 'unknown' = 'unknown';
	let wantedSeq = 0;
	let wantedGeneration = 0;
	let lastWantedSeq: number | null = null;
	let lastWantedGeneration: number | null = null;
	const deadlineAtMs = (): number | null =>
		firstSeenAtMs == null
			? null
			: Math.min(
					firstSeenAtMs + SHARE_PROOF_NOT_EVALUATED_DEADLINE_MS,
					(continuousSinceMs ?? firstSeenAtMs) + 2 * SHARE_PROOF_NOT_EVALUATED_DEADLINE_MS,
				);
	const countExpiryIfDue = (nowMs: number): void => {
		const deadline = deadlineAtMs();
		if (
			firstSeenAtMs != null &&
			!expiryCounted &&
			(!Number.isFinite(nowMs) || nowMs < firstSeenAtMs || (deadline != null && nowMs > deadline))
		) {
			expiryCounted = true;
			expiries += 1;
		}
	};
	const endEpisode = (nowMs: number): void => {
		countExpiryIfDue(nowMs);
		episodeKey = null;
		firstSeenAtMs = null;
		continuousSinceMs = null;
		expiryCounted = false;
	};
	return {
		observe: (state, nowMs, wantedSnapshot) => {
			if (!Number.isFinite(nowMs)) {
				return;
			}
			// Wanted-snapshot ordering: a duplicate/older seq in
			// the same generation only advances expiry counting.
			if (wantedSnapshot != null) {
				// Seq is main-owned and monotonic across engine
				// generations (it never resets on respawn), so an
				// older seq from a previous generation is stale
				// evidence exactly like a same-generation replay:
				// requiring generation equality let a held
				// pre-restart snapshot end/restart the episode
				// the new generation owns.
				if (lastWantedSeq != null && wantedSnapshot.seq <= lastWantedSeq) {
					countExpiryIfDue(nowMs);
					return;
				}
				lastWantedSeq = wantedSnapshot.seq;
				lastWantedGeneration = wantedSnapshot.generation;
				wantedSeq = wantedSnapshot.seq;
				wantedGeneration = wantedSnapshot.generation;
				// The snapshot is the single wanted owner: its
				// state is current on every observation, evaluated
				// verdicts included. Updating it only in the
				// pending/idle branches left a directly-proven
				// wanted share reading unknown (and an evaluated
				// idle share reading wanted) in the transported
				// snapshot that overwrites the engine boolean.
				wantedState =
					wantedSnapshot.wanted === true
						? 'wanted'
						: wantedSnapshot.wanted === false
							? 'idle'
							: 'unknown';
				if (wantedSnapshot.wanted === false) idleLatched = true;
				else if (wantedSnapshot.wanted === true) idleLatched = false;
			}
			const snapshotWanted = wantedSnapshot?.wanted;
			if (state == null) {
				// No report: initial unknown / wanted-unknown
				// starts the named-deadline episode (settings
				// diagnostics alone must not read 不明 forever);
				// measured idle ends and latches it, so idle
				// stopping never expires as a timeout. A running
				// episode is kept, never reset by the interlude.
				if (snapshotWanted === false) {
					idleLatched = true;
					wantedState = 'idle';
					endEpisode(nowMs);
					return;
				}
				if (snapshotWanted === true) {
					idleLatched = false;
					wantedState = 'wanted';
				} else if (idleLatched) {
					countExpiryIfDue(nowMs);
					return;
				} else {
					wantedState = 'unknown';
				}
				if (firstSeenAtMs == null) {
					episodeKey = null;
					firstSeenAtMs = nowMs;
					continuousSinceMs = nowMs;
					expiryCounted = false;
					episodes += 1;
				}
				countExpiryIfDue(nowMs);
				return;
			}
			if (lastObservedAtMs != null && nowMs < lastObservedAtMs) return;
			lastObservedAtMs = nowMs;
			const code = state.audioShareProofCode;
			const effectiveWanted = snapshotWanted !== undefined ? snapshotWanted : state.audioShareWanted;
			if (effectiveWanted === false) {
				idleLatched = true;
				wantedState = 'idle';
				// Explicit idle ends the episode even when the
				// code is an unknown placeholder: checking the
				// placeholder first kept the clock running
				// through idle, pre-expiring the next episode.
				endEpisode(nowMs);
				return;
			}
			const unknownCode =
				code === 'suppression-report-incomplete' || code === 'engine-proof-discarded';
			if (code != null && code !== '' && code !== 'not-evaluated' && !unknownCode) {
				endEpisode(nowMs); // evaluated verdict landed
				return;
			}
			if (code === 'not-evaluated' && state.audioShareProofAgeMs != null) {
				// Not-evaluated carries no evaluation timestamp; a
				// measured age beside it is the blocked
				// contradiction (renderer verdict agrees), not a
				// pending state expiring underneath the warning.
				endEpisode(nowMs);
				return;
			}
			if (state.audioShareProofShareable === true) {
				if (code === 'not-evaluated' || unknownCode) {
					// Named blocked contradiction, not pending.
					endEpisode(nowMs);
				}
				// Absent/empty code beside shareable=true is a
				// partial tuple: unknown evidence that keeps a
				// running clock and starts none (the renderer
				// verdict agrees). Ending here reset the main
				// deadline on alternating partial reports while
				// the renderer kept measuring, splitting the
				// episode/expiry counter evidence.
				return;
			}
			// Wanted with no evaluated verdict — not-evaluated,
			// a missing/empty code, or an unknown placeholder
			// (incomplete/discarded) — is one pending state
			// with one deadline. Keeping the clock without
			// ever starting it on placeholders let a wanted
			// share stuck incomplete expire never: age read
			// null and the expiry counter never moved,
			// although nothing was shared.
			if (
				code !== 'not-evaluated' &&
				code != null &&
				code !== '' &&
				!unknownCode
			) {
				return;
			}
			if (effectiveWanted !== true) {
				// Wanted absent/unknown is not measured idle:
				// it starts/continues the unknown episode with
				// the same named deadline (initial unknown must
				// not read 不明 forever), unless measured idle
				// latched. Alternating present/absent wanted
				// never resets a running clock.
				if (idleLatched) return;
				wantedState = 'unknown';
				if (firstSeenAtMs == null) {
					episodeKey = null;
					firstSeenAtMs = nowMs;
					continuousSinceMs = nowMs;
					expiryCounted = false;
					episodes += 1;
				}
				countExpiryIfDue(nowMs);
				return;
			}
			idleLatched = false;
			wantedState = 'wanted';
			// A null/no-report unknown anchor must not advance
			// the ordering token past a real report stamped
			// earlier: re-anchor to the report, same episode.
			if (firstSeenAtMs != null && nowMs < firstSeenAtMs) {
				firstSeenAtMs = nowMs;
				continuousSinceMs = nowMs;
				expiryCounted = false;
			}
			const part = (value: number | undefined): string | null =>
				value != null && Number.isInteger(value) && value >= 0 ? String(value) : null;
			const enginePart = part(state.engineGeneration);
			const proofPart = part(state.audioShareProofGeneration);
			const key = enginePart != null && proofPart != null ? `${enginePart}:${proofPart}` : null;
			if (firstSeenAtMs == null) {
				episodeKey = key;
				firstSeenAtMs = nowMs;
				continuousSinceMs = nowMs;
				expiryCounted = false;
				episodes += 1;
			} else if (key != null && episodeKey != null && episodeKey !== key) {
				countExpiryIfDue(nowMs);
				episodeKey = key;
				firstSeenAtMs = nowMs;
				expiryCounted = false;
				episodes += 1;
			} else if (key != null) {
				// Same or previously-unknown generation: adopt
				// without restarting (alternating present/absent
				// generations must not reset the clock).
				episodeKey = key;
			}
			countExpiryIfDue(nowMs);
		},
		snapshot: (nowMs) => {
			countExpiryIfDue(nowMs);
			const deadline = deadlineAtMs();
			return {
				ageMs:
					firstSeenAtMs == null
						? null
						: !Number.isFinite(nowMs) || nowMs < firstSeenAtMs
							? Number.POSITIVE_INFINITY
							: nowMs - firstSeenAtMs,
				episodes,
				expiries,
				expired:
					deadline != null &&
					(!Number.isFinite(nowMs) ||
						(firstSeenAtMs != null && nowMs < firstSeenAtMs) ||
						nowMs > deadline),
				wantedState,
				wantedSeq,
				wantedGeneration,
			};
		},
	};
}

export function withSuppressionFreshness(
	state: StudioSuppressionState | null,
	nowMs: number,
	staleReportsDiscarded?: number,
	overlays?: {
		readonly incompleteReportsDiscarded?: number;
		readonly shareDirectPcmDroppedEvents?: number;
		readonly audioShareLastError?: string | null;
		readonly audioShareLastErrorStage?: string | null;
		readonly audioShareLastErrorOpenStage?: string | null;
		readonly audioShareLastErrorCode?: string | null;
		readonly audioShareErrorEvents?: number;
		readonly discordSharePcmDroppedEvents?: number;
		readonly staleEnginePcmChunksDropped?: number;
		readonly sendGateRejectedEvents?: number;
		readonly sendGateLastRejection?: string | null;
		readonly discardReasonCounts?: Readonly<Record<string, number>>;
		readonly discardLastReason?: string | null;
		readonly discardLastAtMs?: number | null;
		readonly consecutiveDiscards?: number;
		readonly anchorResyncEvents?: number;
		readonly anchorResyncLastAtMs?: number | null;
		readonly notEvaluated?: ShareProofNotEvaluatedSnapshot;
	},
): StudioSuppressionState | null {
	if (state == null) {
		// No engine report yet: the main-owned wanted /
		// not-evaluated episode must still be transported, or
		// initial unknown / wanted-with-no-report sat in main
		// forever while every surface read suppression null
		// (no episode, no deadline, no counters). Synthesize
		// the named not-evaluated placeholder from the single
		// wanted snapshot; report age stays unmeasured (absent
		// suppressionAgeMs) because no engine report exists,
		// and nothing here claims capture/suppression proof.
		if (overlays?.notEvaluated == null) return null;
		const notEvaluated = overlays.notEvaluated;
		return {
			screenShareDirect: false,
			audioShareWanted: notEvaluated.wantedState === 'wanted',
			audioShareDirectLive: false,
			audioShareSuppressed: false,
			suppressedSourceIds: [],
			suppressedPeakDb: -120,
			suppressedEpisodePeakDb: -120,
			suppressedRoutes: 0,
			suppressionVerdict: 'none',
			suppressionReason: 'suppression-report-missing',
			suppressionStaleReportsDiscarded: staleReportsDiscarded,
			suppressionIncompleteReportsDiscarded: overlays.incompleteReportsDiscarded,
			suppressionDiscardReasonCounts: overlays.discardReasonCounts,
			suppressionDiscardLastReason: overlays.discardLastReason ?? null,
			suppressionDiscardLastAtMs: overlays.discardLastAtMs ?? null,
			suppressionConsecutiveDiscards: overlays.consecutiveDiscards,
			suppressionAnchorResyncEvents: overlays.anchorResyncEvents,
			suppressionAnchorResyncLastAtMs: overlays.anchorResyncLastAtMs ?? null,
			shareDirectPcmDroppedEvents: overlays.shareDirectPcmDroppedEvents,
			audioShareLastError: overlays.audioShareLastError,
			audioShareLastErrorStage: overlays.audioShareLastErrorStage ?? null,
			audioShareLastErrorOpenStage: overlays.audioShareLastErrorOpenStage ?? null,
			audioShareLastErrorCode: overlays.audioShareLastErrorCode ?? null,
			audioShareErrorEvents: overlays.audioShareErrorEvents,
			audioShareMainWanted: notEvaluated.wantedState === 'wanted',
			discordSharePcmDroppedEvents: overlays.discordSharePcmDroppedEvents,
			staleEnginePcmChunksDropped: overlays.staleEnginePcmChunksDropped,
			audioShareProofShareable: false,
			audioShareProofCode: 'not-evaluated',
			audioShareProofAgeMs: null,
			// No engine gate verdict exists: gate code stays
			// absent (never fabricated) and live reads false.
			audioShareSeparationProven: false,
			audioShareSendGateLive: false,
			audioShareSendGateRejectedEvents: overlays.sendGateRejectedEvents,
			audioShareSendGateLastRejection: overlays.sendGateLastRejection ?? null,
			audioShareNotEvaluatedAgeMs: notEvaluated.ageMs,
			audioShareNotEvaluatedEpisodes: notEvaluated.episodes,
			audioShareNotEvaluatedExpiries: notEvaluated.expiries,
			audioShareWantedSeq: notEvaluated.wantedSeq,
			audioShareWantedGeneration: notEvaluated.wantedGeneration,
			audioShareWantedState: notEvaluated.wantedState,
			atMs: nowMs,
		};
	}
	// A read time before the snapshot stamp (wall clock
	// stepped back) makes the age unmeasurable, never zero:
	// clamping to 0 kept a Proven fresh until the clock
	// caught up with its own stamp. Unmeasurable is stale.
	const ageMs =
		nowMs < state.atMs ? SUPPRESSION_FRESH_MS + 1 : nowMs - state.atMs;
	const suppressionStale = ageMs > SUPPRESSION_FRESH_MS;
	// The reported proof age was measured when the snapshot
	// was taken; by read time the proof is that much older.
	// Present the EFFECTIVE age (reported + snapshot age) so
	// every downstream gate/chip expires Proven at the real
	// deadline, not up to a freshness window after it.
	const effectiveProofAgeMs =
		state.audioShareProofAgeMs == null || state.audioShareProofAgeMs < 0
			? null
			: state.audioShareProofAgeMs + ageMs;
	// A Proven tuple whose proof age is unmeasured, past the
	// engine deadline, or carried by a report older than the
	// freshness window is expired evidence, not proof: present
	// it as the named proof-stale block (fail-closed in the
	// bridge enable, the PCM gate and the chip alike) while
	// keeping the reported age/generation/counters as evidence.
	// Blocked / not-evaluated verdicts pass through; their
	// staleness stays readable via suppressionStale.
	const proofExpired =
		state.audioShareProofShareable === true &&
		state.audioShareProofCode === 'proven' &&
		(effectiveProofAgeMs == null ||
			effectiveProofAgeMs < 0 ||
			effectiveProofAgeMs > SHARE_PROOF_MAX_AGE_MS ||
			suppressionStale);
	return {
		...state,
		...(proofExpired
			? {
					audioShareProofShareable: false,
					audioShareProofCode: 'proof-stale',
					audioShareProofReason:
						'音声共有の分離証明が期限切れのため直接音声共有を停止しました。再証明でき次第、自動で再開します。',
					// Expired proof falls to the false side on
					// every surface, not only the PCM gate: the
					// transported direct-live / suppressed /
					// gate-live claims must not outlive the
					// proof they were judged under. The gate
					// code drops to absent rather than reading
					// 'live' beside gateLive=false.
					audioShareDirectLive: false,
					audioShareSuppressed: false,
					audioShareSeparationProven: false,
					audioShareSendGate: undefined,
					audioShareSendGateLive: false,
				}
			: {}),
		// The discard counter is main-owned and moves exactly
		// when a report is rejected, i.e. when no new snapshot
		// is stored: overlay the live count so a discarded
		// stale report is visible immediately, not only after
		// the next accepted report (which may never come).
		...(staleReportsDiscarded != null
			? {suppressionStaleReportsDiscarded: staleReportsDiscarded}
			: {}),
		...(overlays?.incompleteReportsDiscarded != null
			? {suppressionIncompleteReportsDiscarded: overlays.incompleteReportsDiscarded}
			: {}),
		...(overlays?.discardReasonCounts != null
			? {
					suppressionDiscardReasonCounts: overlays.discardReasonCounts,
					suppressionDiscardLastReason: overlays.discardLastReason ?? null,
					suppressionDiscardLastAtMs: overlays.discardLastAtMs ?? null,
					suppressionConsecutiveDiscards: overlays.consecutiveDiscards,
					suppressionAnchorResyncEvents: overlays.anchorResyncEvents,
					suppressionAnchorResyncLastAtMs: overlays.anchorResyncLastAtMs ?? null,
				}
			: {}),
		...(overlays?.shareDirectPcmDroppedEvents != null
			? {shareDirectPcmDroppedEvents: overlays.shareDirectPcmDroppedEvents}
			: {}),
		...(overlays?.audioShareErrorEvents != null
			? {audioShareLastError: overlays.audioShareLastError ?? null, audioShareLastErrorStage: overlays.audioShareLastErrorStage ?? null, audioShareLastErrorOpenStage: overlays.audioShareLastErrorOpenStage ?? null, audioShareLastErrorCode: overlays.audioShareLastErrorCode ?? null, audioShareErrorEvents: overlays.audioShareErrorEvents}
			: {}),
		...(overlays?.discordSharePcmDroppedEvents != null
			? {discordSharePcmDroppedEvents: overlays.discordSharePcmDroppedEvents}
			: {}),
		...(overlays?.staleEnginePcmChunksDropped != null
			? {staleEnginePcmChunksDropped: overlays.staleEnginePcmChunksDropped}
			: {}),
		// Send-gate rejection count/last reason are main-owned
		// and move exactly when a contradictory report is
		// discarded (no new snapshot stored): overlay them so
		// the named rejection is visible immediately.
		...(overlays?.sendGateRejectedEvents != null
			? {
					audioShareSendGateRejectedEvents: overlays.sendGateRejectedEvents,
					audioShareSendGateLastRejection: overlays.sendGateLastRejection ?? null,
				}
			: {}),
		...(overlays?.notEvaluated != null
			? {
					// Transported wanted is overwritten by the main
					// single snapshot, never the engine-computed
					// boolean riding the report: settings/activity
					// lag (or a stopped engine serving its last
					// report) split main and renderer wanted, so
					// the deadline, chip and PCM gate judged
					// different shares. Unknown overwrites to
					// false (fail-closed); audioShareWantedState
					// keeps unknown distinct from measured idle.
					audioShareWanted: overlays.notEvaluated.wantedState === 'wanted',
					// Same value under its explicit definition
					// name, beside the engine intent/needed
					// fields retained from the report.
					audioShareMainWanted: overlays.notEvaluated.wantedState === 'wanted',
					audioShareNotEvaluatedAgeMs: overlays.notEvaluated.ageMs,
					audioShareNotEvaluatedEpisodes: overlays.notEvaluated.episodes,
					audioShareNotEvaluatedExpiries: overlays.notEvaluated.expiries,
					audioShareWantedSeq: overlays.notEvaluated.wantedSeq,
					audioShareWantedGeneration: overlays.notEvaluated.wantedGeneration,
					audioShareWantedState: overlays.notEvaluated.wantedState,
				}
			: {}),
		audioShareProofAgeMs: effectiveProofAgeMs,
		suppressionAgeMs: ageMs,
		suppressionStale,
	};
}



/** Closed send-gate code set, mirroring ShareSendGate. */
const AUDIO_SHARE_SEND_GATE_CODES: ReadonlyArray<AudioShareSendGateCode> = [
	'live',
	'proven-without-established',
	'established-without-proven',
	'neither-proven-nor-established',
	'established-without-need',
	'proven-without-need',
	'share-not-needed',
];

/**
 * Named main-side rejection for a raw engine share report
 * whose send-gate tuple contradicts itself, or null when the
 * tuple is consistent. The engine owns the single judgment
 * (needed && separation-proven && capture-established);
 * main takes the reported gate/live as that verdict and
 * never grants send/suppression/live from the legs itself.
 * This check only compares the reported verdict against the
 * legs/wanted/direct-live/suppressed fields riding the same
 * report: a contradictory tuple (proven alone claiming
 * direct-live, live=true beside a rejected gate, wanted or
 * suppressed shapes the gate cannot produce, missing or
 * malformed gate/leg fields) is rejected whole under a
 * named reason and counted, and every consumer falls to
 * the false side. A consistent rejected gate (e.g.
 * proven-without-established with direct-live and
 * suppressed both false) is accepted as that named stopped
 * state: it sends, suppresses and displays live as false.
 */
export function audioShareSendGateRejection(
	report: Record<string, unknown>,
): string | null {
	const gate = report.audioShareSendGate;
	const gateLive = report.audioShareSendGateLive;
	if (gate === undefined || gateLive === undefined) return 'send-gate-missing';
	if (
		typeof gate !== 'string' ||
		!AUDIO_SHARE_SEND_GATE_CODES.includes(gate as AudioShareSendGateCode) ||
		typeof gateLive !== 'boolean'
	) {
		return 'send-gate-malformed';
	}
	const legs = [
		report.audioShareEngineCaptureNeeded,
		report.audioShareSeparationProven,
		report.audioShareCaptureEstablished,
	];
	if (legs.some((leg) => leg === undefined)) return 'send-gate-legs-missing';
	if (legs.some((leg) => typeof leg !== 'boolean')) return 'send-gate-legs-malformed';
	const tuple = [
		report.audioShareWanted,
		report.audioShareEngineWantedIntent,
		report.screenShareDirect,
		report.audioShareDirectLive,
		report.audioShareSuppressed,
		report.audioShareProofShareable,
		report.audioShareCaptureLive,
		report.audioShareCaptureStopping,
	];
	if (tuple.some((field) => field === undefined)) return 'send-gate-tuple-missing';
	if (tuple.some((field) => typeof field !== 'boolean')) return 'send-gate-tuple-malformed';
	const needed = report.audioShareEngineCaptureNeeded as boolean;
	const proven = report.audioShareSeparationProven as boolean;
	const established = report.audioShareCaptureEstablished as boolean;
	const wanted = report.audioShareWanted as boolean;
	const intent = report.audioShareEngineWantedIntent as boolean;
	const screenDirect = report.screenShareDirect as boolean;
	const directLive = report.audioShareDirectLive as boolean;
	const suppressed = report.audioShareSuppressed as boolean;
	if (gateLive !== (gate === 'live')) return 'send-gate-live-mismatch';
	if (directLive !== gateLive) return 'send-gate-direct-live-mismatch';
	// Consistency comparison only: the expected code is never
	// used to grant live, only to refuse a verdict word that
	// its own legs contradict.
	const expected: AudioShareSendGateCode = needed
		? proven
			? established
				? 'live'
				: 'proven-without-established'
			: established
				? 'established-without-proven'
				: 'neither-proven-nor-established'
		: established
			? 'established-without-need'
			: proven
				? 'proven-without-need'
				: 'share-not-needed';
	if (gate !== expected) return 'send-gate-legs-mismatch';
	if (proven !== (report.audioShareProofShareable as boolean)) {
		return 'send-gate-proven-mismatch';
	}
	// Raw engine wanted is intent; capture need is intent
	// without screen-direct priority. (Transported state
	// overwrites wanted with main's need definition, so this
	// raw-tuple check runs at parse/accept time, not on the
	// transported snapshot.)
	if (wanted !== intent || needed !== (intent && !screenDirect)) {
		return 'send-gate-wanted-mismatch';
	}
	if (suppressed !== (intent && screenDirect && !directLive)) {
		return 'send-gate-suppressed-mismatch';
	}
	if (
		(established && report.audioShareCaptureLive !== true) ||
		(gateLive &&
			(report.audioShareCaptureLive !== true ||
				report.audioShareCaptureStopping === true))
	) {
		return 'send-gate-capture-mismatch';
	}
	return null;
}

/**
 * The one main-side live judgment for a transported
 * suppression state: the engine-reported gate must say
 * live AND every leg/field it was judged from must still
 * read true beside it. Legs alone never grant live (a
 * rejected or absent gate stays false however proven and
 * established read), and a live gate word beside a false
 * leg, a suppressed/screen-priority share, a stopping
 * capture or a main-unwanted share stays false too.
 */
export function audioShareSendGateLiveState(
	state: StudioSuppressionState | null | undefined,
): boolean {
	return (
		state?.audioShareSendGate === 'live' &&
		state.audioShareSendGateLive === true &&
		state.audioShareDirectLive === true &&
		state.audioShareEngineCaptureNeeded === true &&
		state.audioShareEngineWantedIntent === true &&
		state.audioShareSeparationProven === true &&
		state.audioShareCaptureEstablished === true &&
		state.audioShareProofShareable === true &&
		state.audioShareWanted === true &&
		state.screenShareDirect !== true &&
		state.audioShareSuppressed !== true &&
		state.audioShareCaptureLive === true &&
		state.audioShareCaptureStopping !== true
	);
}

/**
 * Whether the separation-proof verdict blocks the direct
 * share. Any named blocked code blocks even if the shareable
 * flag disagrees (a partial/merged report must not resurrect
 * an old shareable=true over a new blocked code, or the
 * reverse); only a fresh proven tuple does not block.
 * 'not-evaluated' and no verdict are not a block verdict,
 * but they are not proof either: effective enable below
 * requires the proven tuple, so unevaluated intent alone
 * never reads enabled=true.
 */
export function audioShareProofBlockedState(
	proof: StudioSuppressionState | null | undefined,
): boolean {
	if (proof == null) return false;
	const code = proof.audioShareProofCode;
	if (code == null || code === '' || code === 'not-evaluated') return false;
	if (proof.audioShareProofShareable === true && code === 'proven') {
		return (
			proof.audioShareProofAgeMs == null ||
			proof.audioShareProofAgeMs < 0 ||
			proof.audioShareProofAgeMs > SHARE_PROOF_MAX_AGE_MS ||
			proof.suppressionStale === true
		);
	}
	return true;
}

/**
 * PCM-hop proof gate: only a fresh Proven tuple forwards
 * direct-share PCM. Blocked, expired, not-evaluated and
 * unknown (no report yet / partial report discarded) all
 * drop: the engine should not emit bus 2/252 in those
 * states, so a frame arriving then is in-flight or stray
 * evidence, never a reason to send. Bridge publish intent
 * is separate (muted until PCM proof); this gate is the
 * actual transfer stop.
 */
export function audioShareProofProvenState(
	proof: StudioSuppressionState | null | undefined,
): boolean {
	// The whole direct tuple, not the proof word alone: a
	// Proven verdict beside an unwanted / suppressed /
	// screen-priority / not-actually-capturing share must not
	// forward share PCM (stray or in-flight frames included).
	return (
		// The engine send gate is the single live judgment:
		// a fresh Proven tuple whose gate is rejected, absent
		// or contradicted by a leg forwards nothing, however
		// proven it reads on its own.
		audioShareSendGateLiveState(proof) &&
		proof?.audioShareProofShareable === true &&
		proof.audioShareProofCode === 'proven' &&
		proof.audioShareWanted === true &&
		proof.audioShareDirectLive === true &&
		proof.audioShareCaptureLive === true &&
		proof.audioShareCaptureStopping !== true &&
		proof.screenShareDirect !== true &&
		proof.audioShareSuppressed !== true &&
		!audioShareProofBlockedState(proof)
	);
}

/**
 * Effective audio-share enable for the bridge:
 * enabled = intent AND proven. Intent alone (saved toggle,
 * proof not yet evaluated / no verdict yet) must not read
 * enabled=true: the renderer would publish the direct
 * audio track before separation is proven. The placeholder
 * card / self_stream follow intentEnabled separately, and
 * the engine evaluates proof from activity intent, so
 * enabled=false while unevaluated cannot deadlock proof;
 * the proven tuple flips enabled on and republishes audio
 * beside the still-present card. Blocked, stale,
 * not-evaluated and unknown all stay disabled.
 */
export function audioShareEffectiveEnabled(
	intentEnabled: boolean,
	proof: StudioSuppressionState | null | undefined,
): boolean {
	return intentEnabled && audioShareProofProvenState(proof);
}

/**
 * Material identity of a suppression/proof snapshot for
 * bridge broadcasts: suppression verdict/ids/routes/counters
 * AND the separation-proof verdict tuple, generation and
 * discard/stale counters. The old key omitted every proof
 * field, so a proof flip healed by the 1 Hz diagnostics
 * snapshot (lost suppression-state event, suppression verdict
 * unchanged) never reached the renderer: bridge enable and
 * generation/discard counters stayed stale indefinitely.
 * Evaluations/age churn is deliberately excluded.
 */
export function suppressionMaterialKeyOf(
	suppression: StudioSuppressionState | null | undefined,
): string {
	if (suppression == null) return 'null';
	// Material only: verdict/proof/capture/wanted state.
	// Counters, ages and episode tallies are diagnostics
	// (1 Hz poll / debug copy), never a broadcast trigger:
	// counter churn drove reconcile into the thousands and
	// main load amplified itself (reconcile storm loop).
	return [
		suppression.screenShareDirect,
		suppression.audioShareWanted,
		suppression.audioShareWantedState ?? '',
		suppression.audioShareDirectLive,
		suppression.audioShareSuppressed,
		JSON.stringify(suppression.suppressedSourceIds),
		suppression.suppressedRoutes,
		suppression.suppressionVerdict ?? '',
		suppression.suppressionReason ?? '',
		suppression.suppressionGeneration ?? '',
		suppression.overlapExcluded ?? '',
		suppression.engineGeneration ?? '',
		suppression.suppressionStale ?? '',
		suppression.audioShareProofShareable ?? '',
		suppression.audioShareProofCode ?? '',
		suppression.audioShareProofReason ?? '',
		suppression.audioShareProofGeneration ?? '',
		suppression.audioShareCaptureLive ?? '',
		suppression.audioShareCaptureStopping ?? '',
		suppression.audioShareCaptureEstablished ?? '',
		suppression.audioShareCaptureActivity ?? '',
		suppression.audioShareSeparationProven ?? '',
		suppression.audioShareSendGate ?? '',
		suppression.audioShareSendGateLive ?? '',
		suppression.audioShareSendGateLastRejection ?? '',
		suppression.audioShareProofEpisode ?? '',
		suppression.audioShareSpawnLastFailureReason ?? '',
		suppression.audioShareEngineWantedIntent ?? '',
		suppression.audioShareEngineCaptureNeeded ?? '',
		suppression.audioShareMainWanted ?? '',
		suppression.audioShareWasapiOpenLastStage ?? '',
		suppression.audioShareWasapiOpenLastErrorCode ?? '',
		suppression.identityRefusalLastKind ?? '',
		suppression.audioShareLastErrorStage ?? '',
		suppression.audioShareLastErrorOpenStage ?? '',
		suppression.audioShareLastErrorCode ?? '',
	].join('|');
}

/** Every field of the complete suppression/proof snapshot.
 * The engine emits all of them in both suppression-state and
 * the 1 Hz latency-diagnostics snapshot; anything less is a
 * partial report and must be discarded whole (default-filling
 * missing flags/ids/verdict fabricated an idle "none" state
 * that cleared a live suppression and refreshed freshness). */
const SUPPRESSION_SNAPSHOT_FIELDS = [
	'screenShareDirect',
	'audioShareWanted',
	'audioShareDirectLive',
	'audioShareSuppressed',
	'suppressedSourceIds',
	'suppressedPeakDb',
	'suppressedEpisodePeakDb',
	'suppressedRoutes',
	'suppressionVerdict',
	'suppressionReason',
	'suppressionGeneration',
	'suppressionReportSeq',
	'suppressionStartedEvents',
	'suppressionReleasedEvents',
	'suppressionUnprovenEvents',
	'audioShareProofShareable',
	'audioShareProofCode',
	'audioShareProofReason',
	'audioShareProofEvaluations',
	'audioShareProofBlockedEvents',
	'audioShareProofResumedEvents',
	'audioShareProofAgeMs',
	'audioShareProofStaleEvents',
	'audioShareProofGeneration',
	'audioShareProofDiscardedEvents',
	'audioShareSpawnAttempts',
	'audioShareSpawnFailures',
	'audioShareCaptureLive',
	'audioShareCaptureStopping',
	// Send-gate tuple: the verdict, its live flag and every
	// leg/wanted field it was judged from. Any one present
	// makes the report a share snapshot (present check), and
	// completeness requires the whole tuple consistent.
	'audioShareSendGate',
	'audioShareSendGateLive',
	'audioShareSeparationProven',
	'audioShareCaptureEstablished',
	'audioShareEngineWantedIntent',
	'audioShareEngineCaptureNeeded',
	'audioShareProofStopEvents',
	'audioShareProofEpisode',
	'suppressionReportEmittedAtMs',
] as const;

export function suppressionSnapshotPresent(raw: Record<string, unknown>): boolean {
	return SUPPRESSION_SNAPSHOT_FIELDS.some((field) => field in raw);
}

/** Complete = every field present and well-typed, ids all
 * non-empty strings, verdict/code/reason named, counters
 * non-negative integers, proof age null or finite >= 0, and
 * the proof tuple internally consistent (shareable exactly
 * when code is proven; proven needs a measured in-deadline
 * age at report time). */
export function suppressionSnapshotComplete(raw: Record<string, unknown>): boolean {
	const bool = (v: unknown): boolean => typeof v === 'boolean';
	const count = (v: unknown): boolean => parseSuppressionCount(v) != null;
	const peak = (v: unknown): boolean =>
		typeof v === 'number' && Number.isFinite(v) && v >= -120 && v <= 24;
	if (
		!bool(raw.screenShareDirect) ||
		!bool(raw.audioShareWanted) ||
		!bool(raw.audioShareDirectLive) ||
		!bool(raw.audioShareSuppressed) ||
		!bool(raw.audioShareCaptureLive) ||
		!bool(raw.audioShareCaptureStopping) ||
		!Array.isArray(raw.suppressedSourceIds) ||
		raw.suppressedSourceIds.length > 64 ||
		!raw.suppressedSourceIds.every(
			(id) => typeof id === 'string' && id !== '' && id.length <= 256,
		) ||
		new Set(raw.suppressedSourceIds).size !== raw.suppressedSourceIds.length ||
		!peak(raw.suppressedPeakDb) ||
		!peak(raw.suppressedEpisodePeakDb) ||
		!count(raw.suppressedRoutes) ||
		parseSuppressionVerdict(raw.suppressionVerdict) == null ||
		typeof raw.suppressionReason !== 'string' ||
		raw.suppressionReason === '' ||
		!count(raw.suppressionGeneration) ||
		!count(raw.suppressionReportSeq) ||
		!count(raw.suppressionStartedEvents) ||
		!count(raw.suppressionReleasedEvents) ||
		!count(raw.suppressionUnprovenEvents) ||
		!bool(raw.audioShareProofShareable) ||
		typeof raw.audioShareProofCode !== 'string' ||
		raw.audioShareProofCode === '' ||
		typeof raw.audioShareProofReason !== 'string' ||
		!count(raw.audioShareProofEvaluations) ||
		!count(raw.audioShareProofBlockedEvents) ||
		!count(raw.audioShareProofResumedEvents) ||
		!count(raw.audioShareProofStaleEvents) ||
		!count(raw.audioShareProofGeneration) ||
		!count(raw.audioShareProofDiscardedEvents) ||
		!count(raw.audioShareSpawnAttempts) ||
		!count(raw.audioShareSpawnFailures) ||
		!count(raw.audioShareProofStopEvents) ||
		!count(raw.audioShareProofEpisode) ||
		!count(raw.suppressionReportEmittedAtMs) ||
		(raw.suppressionReportEmittedAtMs as number) <= 0 ||
		// Monotonic stamp: absent = older engine (wall fallback),
		// present-but-malformed = incomplete, never half-trusted.
		(raw.suppressionReportEmittedMonoMs !== undefined &&
			!count(raw.suppressionReportEmittedMonoMs)) ||
		!(
			raw.audioShareProofAgeMs === null ||
			(typeof raw.audioShareProofAgeMs === 'number' &&
				Number.isFinite(raw.audioShareProofAgeMs) &&
				raw.audioShareProofAgeMs >= 0)
		)
	) {
		return false;
	}
	const proven = raw.audioShareProofCode === 'proven';
	// Both direct tracks live, named unproven by the engine:
	// accepted as that named state (PCM gate stays stopped:
	// the proven tuple requires screen/suppressed false),
	// never discarded whole and never folded as proven. Any
	// other verdict word beside both-direct is contradictory.
	const bothDirect =
		raw.screenShareDirect === true &&
		raw.audioShareDirectLive === true &&
		raw.suppressionVerdict === 'unproven' &&
		raw.suppressionReason === 'both-direct-tracks-live';
	if ((raw.audioShareProofShareable === true) !== proven) return false;
	// Send-gate tuple: missing/malformed gate or legs, a
	// live flag contradicting the gate code, direct-live or
	// suppressed claiming what the gate rejected (proven
	// alone, established alone, both-direct), or wanted/
	// needed shapes the gate cannot produce are contradictory
	// evidence, discarded whole and counted under the named
	// rejection (audioShareSendGateRejection). Main never
	// re-derives live from the legs to rescue such a report.
	if (audioShareSendGateRejection(raw) != null) return false;
	// Proof codes are a closed set mirroring the engine
	// verdict construction: an unknown code word is not a
	// named blocked state main may fold (it read as blocked
	// for the PCM gate but reached the display as an
	// unrecognised reason, and its counter/age relations
	// were never the ones checked below).
	if (
		![
			'proven',
			'not-evaluated',
			'proof-stale',
			'undesignated',
			'unknown-system-audio',
			'stereo-mix-unproven',
			'playback-explicit',
			'playback-route-unknown',
			'designated-is-default',
			'default-unprovable',
			'designated-identity-incomplete',
		].includes(raw.audioShareProofCode as string)
	) {
		return false;
	}
	if (
		proven &&
		(typeof raw.audioShareProofAgeMs !== 'number' ||
			raw.audioShareProofAgeMs > SHARE_PROOF_MAX_AGE_MS)
	) {
		return false;
	}
	// Identity binding: the engine evaluates proof only for a
	// wanted share with no screen-direct priority, and clears
	// the verdict in the same lock acquisition that flips
	// either input. Any evaluated verdict (Proven or blocked)
	// beside an unwanted / suppressed / screen-priority share
	// is therefore stale designation evidence, not a current
	// verdict: discard whole (downgrading any stored Proven)
	// instead of letting it satisfy the bridge enable until
	// its age expires, or folding a blocked word the engine
	// had already cleared to not-evaluated.
	if (
		!bothDirect &&
		raw.audioShareProofCode !== 'not-evaluated' &&
		(raw.audioShareWanted !== true ||
			raw.screenShareDirect === true ||
			raw.audioShareSuppressed === true)
	) {
		return false;
	}
	// Evaluated verdicts require an evaluation, and a live (or
	// proof-stopped) capture requires a spawn attempt: the
	// engine counts both by construction, so a verdict/capture
	// claim with zero behind it is fabricated evidence.
	if (
		(raw.audioShareProofCode !== 'not-evaluated' &&
			(raw.audioShareProofEvaluations as number) < 1) ||
		((raw.audioShareCaptureLive === true ||
			(raw.audioShareProofStopEvents as number) > 0) &&
			(raw.audioShareSpawnAttempts as number) < 1) ||
		(raw.suppressionGeneration as number) < 1 ||
		(raw.suppressionReportSeq as number) < 1
	) {
		return false;
	}
	// A blocked verdict must name its reason, and proven /
	// not-evaluated carry exactly none (the engine emits the
	// empty string for both): a reasonless stop cannot reach
	// the display as a named state, and a reason riding a
	// Proven/not-evaluated tuple is a verdict word paired
	// with another verdict's evidence. Blocked code/reason
	// pairing is closed too, mirroring the engine verdict
	// construction: a code carrying another code's guidance
	// (e.g. designated-is-default with the Stereo Mix text)
	// is contradictory evidence, not a label to display.
	const proofReasons: Record<string, string> = {
		proven: '',
		'not-evaluated': '',
		'proof-stale':
			'音声共有の分離証明が期限切れのため直接音声共有を停止しました。再証明でき次第、自動で再開します。',
		undesignated: '音声共有のアウトプットが未指定のため直接音声共有を停止しました。',
		'unknown-system-audio':
			'指定された音声の正体を確認できず、自再生音が乗っていないことを証明できないため直接音声共有を停止しました。アプリ出力かIFのループバック入力ペア（TotalMix等）を選択してください。',
		'stereo-mix-unproven':
			'Stereo Mix（ステレオ ミキサー）は再生デバイス全体のミックスで自再生音（相手の声）が乗るため、分離を証明できず直接音声共有を停止しました。アプリ出力かIFのループバック入力ペア（TotalMix等）を選択してください。',
		'playback-explicit':
			'再生先（標準出力）に個別デバイスが選ばれているため、選んだ出力に自再生音が乗っていないことを証明できません。直接音声共有を停止しました。再生先を既定経路にするか、アプリ出力かIFのループバック入力ペア（TotalMix等）を選択してください。',
		'playback-route-unknown':
			'再生先（標準出力）の経路を確認できないため、選んだ出力に自再生音が乗っていないことを証明できません。直接音声共有を停止しました。',
		'designated-is-default':
			'選んだ出力は既定出力（再生先）そのもので、自再生音（相手の声）を分離できません。直接音声共有を停止しました。既定でない出力、アプリ出力かIFのループバック入力ペア（TotalMix等）を選択してください。',
		'default-unprovable':
			'既定出力を現在の一覧で確認できないため、選んだ出力に自再生音が乗っていないことを証明できません。直接音声共有を停止しました。',
		'designated-identity-incomplete':
			'指定された音声の正体（プロセス／デバイス）を特定できず、自再生音が乗っていないことを証明できないため直接音声共有を停止しました。アプリ出力かIFのループバック入力ペア（TotalMix等）を選び直してください。',
	};
	if (proofReasons[raw.audioShareProofCode as string] !== raw.audioShareProofReason) {
		return false;
	}
	// Generation/episode are bounded by the report sequence
	// by construction: a suppression-generation change and
	// an effective-verdict episode change each force a
	// suppression-state emission (both are in the emission
	// key), and every emission increments the seq in the
	// same tick. A generation or episode ahead of the seq
	// is a tuple the engine cannot emit (fabricated identity
	// riding a small seq, which would then poison the
	// generation/episode regression checks for real reports).
	if (
		(raw.suppressionGeneration as number) > (raw.suppressionReportSeq as number) ||
		(raw.audioShareProofEpisode as number) > (raw.suppressionReportSeq as number)
	) {
		return false;
	}
	// Direct-state tuple: one direct track only; a live share
	// is wanted, capturing, not stopping, not suppressed and
	// under a Proven verdict. A live capture under a blocked
	// verdict is NOT contradictory by itself — it is a stop
	// in progress (stopping=true, direct-live=false) and the
	// report carrying it is the stop evidence; discarding it
	// hid exactly that state. Stopping without a live capture
	// is contradictory.
	if (
		(!bothDirect &&
			raw.screenShareDirect === true &&
			raw.audioShareDirectLive === true) ||
		(!bothDirect &&
			raw.audioShareSuppressed === true &&
			raw.audioShareDirectLive === true) ||
		(raw.audioShareSuppressed === true && raw.screenShareDirect !== true) ||
		(raw.audioShareSuppressed === true && raw.audioShareWanted !== true) ||
		(raw.audioShareDirectLive === true &&
			(raw.audioShareWanted !== true ||
				raw.audioShareCaptureLive !== true ||
				raw.audioShareCaptureStopping === true ||
				!proven)) ||
		(raw.audioShareCaptureStopping === true && raw.audioShareCaptureLive !== true)
	) {
		return false;
	}
	// A live capture that is NOT stopping exists only as the
	// current Proven direct capture: the engine state machine
	// retires it in the same tick proof is lost, the share
	// becomes unwanted/suppressed, or screen direct wins, so
	// live + not-stopping beside any of those is a capture
	// that escaped the unproven stop, not a state to fold
	// (accepting it kept the direct claim readable while the
	// capture kept running unproven).
	if (
		!bothDirect &&
		raw.audioShareCaptureLive === true &&
		raw.audioShareCaptureStopping !== true &&
		(!proven ||
			raw.audioShareWanted !== true ||
			raw.audioShareSuppressed === true ||
			raw.screenShareDirect === true ||
			raw.audioShareDirectLive !== true)
	) {
		return false;
	}
	// Proof age/code relation: not-evaluated carries no
	// evaluation timestamp (age null); a blocked verdict was
	// evaluated at a measured time, except proof-stale, which
	// is exactly the unmeasured/over-age Proven expiry.
	if (
		(raw.audioShareProofCode === 'not-evaluated' && raw.audioShareProofAgeMs !== null) ||
		(!proven &&
			raw.audioShareProofCode !== 'not-evaluated' &&
			raw.audioShareProofCode !== 'proof-stale' &&
			raw.audioShareProofAgeMs === null) ||
		// Proof-stale is exactly the expiry of a Proven whose
		// age was unmeasured or past the deadline: a measured
		// in-deadline age beside proof-stale is a tuple the
		// engine cannot emit (it would still be Proven).
		(raw.audioShareProofCode === 'proof-stale' &&
			typeof raw.audioShareProofAgeMs === 'number' &&
			raw.audioShareProofAgeMs <= SHARE_PROOF_MAX_AGE_MS)
	) {
		return false;
	}
	// Verdict/evidence tuple, mirroring the engine verdict
	// construction: signal-proven needs excluded ids, a
	// would-have-sounded route and an audible episode peak;
	// structural needs an exclusion in force; none denies
	// every exclusion and any audible would-be peak; routes
	// and peaks exist only for excluded ids, and the episode
	// peak contains the window peak. A verdict word that
	// contradicts its own evidence is discarded whole (and
	// downgrades any stored Proven; see acceptSuppressionReport)
	// instead of being folded with a reconciled label while
	// its proof tuple still forwards PCM.
	const verdictIds = raw.suppressedSourceIds as Array<string>;
	const episodePeakDb = raw.suppressedEpisodePeakDb as number;
	const windowPeakDb = raw.suppressedPeakDb as number;
	// Verdict/reason pairing is closed, mirroring the engine
	// verdict construction: a verdict word carrying another
	// verdict's reason is contradictory evidence, not a
	// label to reconcile downstream.
	const verdictReasons: Record<string, ReadonlyArray<string>> = {
		'signal-proven': ['same-output-excluded-signal'],
		structural: [
			'same-output-excluded-structural',
			'audio-share-suppressed-by-screen-direct',
			'direct-overlap-unproven-excluded',
		],
		unproven: [
			'both-direct-tracks-live',
			'screen-direct-identity-unknown',
			'direct-identity-incomplete',
			'suppression-report-inconsistent',
		],
		none: ['no-direct-suppression'],
	};
	if (
		!verdictReasons[raw.suppressionVerdict as string]?.includes(
			raw.suppressionReason as string,
		)
	) {
		return false;
	}
	const directInForce =
		raw.screenShareDirect === true ||
		raw.audioShareDirectLive === true ||
		raw.audioShareSuppressed === true;
	if (
		episodePeakDb < windowPeakDb - 0.01 ||
		((raw.suppressedRoutes as number) > 0 && verdictIds.length === 0) ||
		(verdictIds.length === 0 && (episodePeakDb > -70 || windowPeakDb > -70)) ||
		// Capture-stopping is NOT direct-in-force for the
		// verdict: the engine verdict construction never reads
		// it, and a stop-in-progress snapshot (blocked + live
		// + stopping, direct already out of the mix) carries
		// no excluded ids and verdict none. Accepting
		// signal-proven/structural on stopping alone folded a
		// tuple the engine cannot emit.
		(raw.suppressionVerdict === 'signal-proven' &&
			(verdictIds.length === 0 ||
				(raw.suppressedRoutes as number) === 0 ||
				episodePeakDb <= -70 ||
				!directInForce)) ||
		(raw.suppressionVerdict === 'structural' &&
			(!directInForce ||
				(verdictIds.length === 0 && raw.audioShareSuppressed !== true) ||
				// Excluded ids + a would-have-sounded route + an
				// audible episode peak is signal-proven in the
				// engine construction, never structural --
				// except the overlap exclusion, where
				// separation is unproven and signal-proven
				// must never be claimed however audible the
				// excluded signal was.
				(raw.suppressionReason !== 'direct-overlap-unproven-excluded' &&
					verdictIds.length > 0 &&
					(raw.suppressedRoutes as number) > 0 &&
					episodePeakDb > -70))) ||
		// Unproven has exactly two shapes in the engine
		// construction: a direct track sounds with no excluded
		// ids (identity unknown/incomplete), or excluded ids
		// exist with no direct track in force (inconsistent
		// report). Unproven beside excluded ids AND a direct
		// track is signal/structural evidence wearing the
		// wrong word.
		(raw.suppressionVerdict === 'unproven' &&
			!(bothDirect ||
				(verdictIds.length === 0 &&
					(raw.screenShareDirect === true || raw.audioShareDirectLive === true)) ||
				(verdictIds.length > 0 && !directInForce))) ||
		(raw.suppressionVerdict === 'none' &&
			(verdictIds.length > 0 ||
				raw.audioShareSuppressed === true ||
				(raw.suppressedRoutes as number) > 0 ||
				episodePeakDb > -70 ||
				windowPeakDb > -70)) ||
		// Reason/shape pairing within a verdict, same mirror:
		// the suppressed-by-screen reason exists only with no
		// excluded ids, the same-output reason only with ids,
		// and each unproven reason names its own shape.
		(raw.suppressionReason === 'audio-share-suppressed-by-screen-direct' &&
			(verdictIds.length > 0 || raw.audioShareSuppressed !== true)) ||
		(raw.suppressionReason === 'same-output-excluded-structural' &&
			verdictIds.length === 0) ||
		(raw.suppressionReason === 'both-direct-tracks-live' &&
			(raw.screenShareDirect !== true || raw.audioShareDirectLive !== true)) ||
		(raw.suppressionReason === 'screen-direct-identity-unknown' &&
			(raw.screenShareDirect !== true || verdictIds.length > 0)) ||
		(raw.suppressionReason === 'direct-identity-incomplete' &&
			((raw.screenShareDirect !== true && raw.audioShareDirectLive !== true) ||
				verdictIds.length > 0)) ||
		(raw.suppressionReason === 'suppression-report-inconsistent' &&
			(verdictIds.length === 0 || directInForce))
	) {
		return false;
	}
	// Overlap-exclusion tuple: absent entirely (old engine)
	// stays unknown; any field present makes all required,
	// counters balance (started == released, or one open
	// exclusion), and the named reason exists exactly while
	// the exclusion is in force (both-direct outranks it).
	const overlapPresent =
		raw.overlapExcluded !== undefined ||
		raw.overlapExcludedStartedEvents !== undefined ||
		raw.overlapExcludedReleasedEvents !== undefined;
	if (overlapPresent) {
		if (
			typeof raw.overlapExcluded !== 'boolean' ||
			!count(raw.overlapExcludedStartedEvents) ||
			!count(raw.overlapExcludedReleasedEvents) ||
			(raw.overlapExcludedStartedEvents as number) <
				(raw.overlapExcludedReleasedEvents as number) ||
			(raw.overlapExcludedStartedEvents as number) >
				(raw.overlapExcludedReleasedEvents as number) + 1 ||
			(raw.overlapExcluded === true
				? (raw.overlapExcludedStartedEvents as number) !==
					(raw.overlapExcludedReleasedEvents as number) + 1
				: (raw.overlapExcludedStartedEvents as number) !==
					(raw.overlapExcludedReleasedEvents as number)) ||
			(raw.suppressionReason === 'direct-overlap-unproven-excluded' &&
				(raw.overlapExcluded !== true || verdictIds.length === 0 || !directInForce)) ||
			(raw.overlapExcluded === true &&
				raw.suppressionReason !== 'direct-overlap-unproven-excluded' &&
				!bothDirect)
		) {
			return false;
		}
	} else if (raw.suppressionReason === 'direct-overlap-unproven-excluded') {
		return false;
	}
	// Counter relations the engine maintains by construction;
	// a report breaking one is contradictory evidence, not a
	// state to fold: spawn failures are a subset of attempts,
	// resumes follow blocks, blocked+resumed transitions are
	// evaluations, and suppression episodes balance
	// (started == released, or one open episode).
	const started = raw.suppressionStartedEvents as number;
	const released = raw.suppressionReleasedEvents as number;
	if (
		(raw.audioShareSpawnFailures as number) > (raw.audioShareSpawnAttempts as number) ||
		// Every proof-loss stop joins a capture that was
		// spawned, so stops are a subset of spawn attempts.
		(raw.audioShareProofStopEvents as number) >
			(raw.audioShareSpawnAttempts as number) ||
		// A live (or stopping) capture is a spawn that
		// succeeded, and every proof-loss stop joins one
		// successful spawn: attempts minus failures is the
		// successful-spawn count (kind/thread failures and
		// the self-finished phantom attempt each count as
		// attempt+failure). Live capture with every attempt
		// failed, or more stops than successful spawns, is
		// stop/liveness proof the engine cannot emit.
		((raw.audioShareCaptureLive === true ||
			raw.audioShareDirectLive === true ||
			raw.audioShareCaptureStopping === true) &&
			(raw.audioShareSpawnAttempts as number) <=
				(raw.audioShareSpawnFailures as number)) ||
		(raw.audioShareProofStopEvents as number) >
			(raw.audioShareSpawnAttempts as number) -
				(raw.audioShareSpawnFailures as number) ||
		// A live capture is one successful spawn not yet
		// counted as a proof-loss stop (current or retiring):
		// stops plus the live capture cannot exceed the
		// successful spawns. Attempts=1, failures=0,
		// proofStops=1 beside a live direct capture claimed
		// the one spawn both stopped-proven and sounding.
		(raw.audioShareProofStopEvents as number) +
			(raw.audioShareCaptureLive === true ? 1 : 0) >
			(raw.audioShareSpawnAttempts as number) -
				(raw.audioShareSpawnFailures as number) ||
		// Each proof-stale expiry expires a Proven verdict an
		// evaluation applied, and re-proving after an expiry
		// is another evaluation: stale expiries cannot
		// outnumber evaluations.
		(raw.audioShareProofStaleEvents as number) >
			(raw.audioShareProofEvaluations as number) ||
		(raw.audioShareProofResumedEvents as number) >
			(raw.audioShareProofBlockedEvents as number) ||
		(raw.audioShareProofEvaluations as number) <
			(raw.audioShareProofBlockedEvents as number) +
				(raw.audioShareProofResumedEvents as number) ||
		// The episode advances on every effective verdict
		// transition (blocked/resumed included) and on proof
		// generation change, so it covers blocked+resumed and
		// is at least 1 once any verdict was evaluated.
		(raw.audioShareProofEpisode as number) <
			(raw.audioShareProofBlockedEvents as number) +
				(raw.audioShareProofResumedEvents as number) ||
		(raw.audioShareProofCode !== 'not-evaluated' &&
			(raw.audioShareProofEpisode as number) < 1) ||
		// A current blocked verdict was counted when it
		// landed (proof-stale in its own counter, every other
		// blocked code in blocked events); a current unproven
		// suppression verdict was counted on entry.
		(raw.audioShareProofCode === 'proof-stale' &&
			(raw.audioShareProofStaleEvents as number) < 1) ||
		(!proven &&
			raw.audioShareProofCode !== 'not-evaluated' &&
			raw.audioShareProofCode !== 'proof-stale' &&
			(raw.audioShareProofBlockedEvents as number) < 1) ||
		(raw.suppressionVerdict === 'unproven' &&
			(raw.suppressionUnprovenEvents as number) < 1) ||
		started < released ||
		started > released + 1 ||
		(raw.suppressionVerdict === 'none' ? started !== released : started !== released + 1)
	) {
		return false;
	}
	// Spawn classification + WASAPI open + wanted-definition
	// tuple: absent entirely (old engine) stays unknown; any
	// field present makes all required. Spawn shapes sum to
	// spawn failures and the last reason names a shape that
	// actually happened (empty exactly when none did); open
	// stages sum to the open total with the same last-stage
	// pairing (HRESULT present except target-identity, which
	// has none); wanted intent is the legacy audioShareWanted
	// and capture-needed is intent && !screen-direct, with
	// suppressed/direct-live following those definitions.
	const spawnOpenFields = [
		'audioShareSpawnKindUnresolved',
		'audioShareSpawnThreadNotStarted',
		'audioShareSpawnThreadFinished',
		'audioShareSpawnLastFailureReason',
		// Wanted intent / capture need are send-gate tuple
		// fields (required + consistency-checked there), not
		// spawn-tuple presence markers.
		'audioShareWasapiOpenFailures',
		'audioShareWasapiOpenTargetIdentity',
		'audioShareWasapiOpenDeviceResolve',
		'audioShareWasapiOpenClientActivate',
		'audioShareWasapiOpenMixFormat',
		'audioShareWasapiOpenStreamInitialize',
		'audioShareWasapiOpenCaptureService',
		'audioShareWasapiOpenStreamStart',
		'audioShareWasapiOpenLastStage',
		'audioShareWasapiOpenLastErrorCode',
	] as const;
	if (spawnOpenFields.some((field) => raw[field] !== undefined)) {
		const spawnShapes: Record<string, unknown> = {
			'kind-unresolved': raw.audioShareSpawnKindUnresolved,
			'thread-not-started': raw.audioShareSpawnThreadNotStarted,
			'thread-finished': raw.audioShareSpawnThreadFinished,
		};
		const openStages: Record<string, unknown> = {
			'target-identity': raw.audioShareWasapiOpenTargetIdentity,
			'device-resolve': raw.audioShareWasapiOpenDeviceResolve,
			'client-activate': raw.audioShareWasapiOpenClientActivate,
			'mix-format': raw.audioShareWasapiOpenMixFormat,
			'stream-initialize': raw.audioShareWasapiOpenStreamInitialize,
			'capture-service': raw.audioShareWasapiOpenCaptureService,
			'stream-start': raw.audioShareWasapiOpenStreamStart,
		};
		const sum = (values: ReadonlyArray<unknown>): number =>
			values.reduce<number>((total, value) => total + (value as number), 0);
		if (
			spawnOpenFields.some(
				(field) =>
					field.endsWith('Intent') || field.endsWith('Needed')
						? typeof raw[field] !== 'boolean'
						: field.endsWith('Reason') ||
								field.endsWith('LastStage') ||
								field.endsWith('LastErrorCode')
							? typeof raw[field] !== 'string'
							: !count(raw[field]),
			) ||
			sum(Object.values(spawnShapes)) !== (raw.audioShareSpawnFailures as number) ||
			sum(Object.values(openStages)) !== (raw.audioShareWasapiOpenFailures as number) ||
			((raw.audioShareSpawnFailures as number) === 0
				? raw.audioShareSpawnLastFailureReason !== ''
				: !((spawnShapes[raw.audioShareSpawnLastFailureReason as string] as number) > 0)) ||
			((raw.audioShareWasapiOpenFailures as number) === 0
				? raw.audioShareWasapiOpenLastStage !== '' ||
					raw.audioShareWasapiOpenLastErrorCode !== ''
				: !((openStages[raw.audioShareWasapiOpenLastStage as string] as number) > 0) ||
					(raw.audioShareWasapiOpenLastStage === 'target-identity'
						? raw.audioShareWasapiOpenLastErrorCode !== ''
						: !/^0x[0-9a-f]{8}$/.test(raw.audioShareWasapiOpenLastErrorCode as string))) ||
			raw.audioShareEngineWantedIntent !== raw.audioShareWanted ||
			raw.audioShareEngineCaptureNeeded !==
				(raw.audioShareEngineWantedIntent === true && raw.screenShareDirect !== true) ||
			raw.audioShareSuppressed !==
				(raw.audioShareEngineWantedIntent === true &&
					raw.screenShareDirect === true &&
					raw.audioShareDirectLive !== true) ||
			(raw.audioShareDirectLive === true && raw.audioShareEngineCaptureNeeded !== true)
		) {
			return false;
		}
	}
	return true;
}

/**
 * Retiring-capture evidence riding the 1 Hz diagnostics
 * snapshot, judged as one tuple: count is every retiring
 * handle (finished-but-unreaped included), pending ages
 * cover only unfinished threads, the share pending age is
 * present exactly while a share stop is unproven
 * (captureStopping), and the all-source oldest pending age
 * never reads younger than the share one it contains. Any
 * retiring field present makes all of them required: a
 * partial tuple (count without pending, pending without
 * count, stopping without a pending age) previously folded
 * beside a fresh Proven snapshot, so the deadline warning
 * and join evidence could contradict the proof tuple they
 * rode in on. Absent entirely (old engine) stays unknown.
 */
export function retiringDiagnosticsConsistent(report: {
	readonly retiringCaptureCount?: number;
	readonly retiringCaptureReapedEvents?: number;
	readonly shareCaptureStopPendingMs?: number | null;
	readonly retiringCapturePendingMs?: number | null;
	readonly retiringCaptureSource?: string | null;
	readonly retiringNoSendSources?: ReadonlyArray<string>;
	readonly retiringEpisodeEvents?: number;
	readonly retiringExpiryEvents?: number;
	readonly retiringRecoveryEvents?: number;
	readonly retiringDiscardedEvents?: number;
	readonly audioShareCaptureStopping?: boolean;
	readonly audioShareProofStopEvents?: number;
}): boolean {
	const present =
		report.retiringCaptureCount !== undefined ||
		report.retiringCaptureReapedEvents !== undefined ||
		report.shareCaptureStopPendingMs !== undefined ||
		report.retiringCapturePendingMs !== undefined;
	if (!present) return true;
	if (
		report.retiringCaptureCount === undefined ||
		report.retiringCaptureReapedEvents === undefined ||
		report.shareCaptureStopPendingMs === undefined ||
		report.retiringCapturePendingMs === undefined ||
		report.audioShareCaptureStopping === undefined
	) {
		return false;
	}
	const count = report.retiringCaptureCount;
	const sharePending = report.shareCaptureStopPendingMs;
	const oldestPending = report.retiringCapturePendingMs;
	// Value shapes: counts are non-negative integers and
	// pending ages are null or finite non-negative; a
	// negative/fractional/NaN tuple is not join evidence.
	const pendingOk = (value: number | null): boolean =>
		value === null || (Number.isFinite(value) && value >= 0);
	if (
		parseSuppressionCount(count) == null ||
		parseSuppressionCount(report.retiringCaptureReapedEvents) == null ||
		!pendingOk(sharePending) ||
		!pendingOk(oldestPending)
	) {
		return false;
	}
	// Proof-loss stops are a subset of reaped joins: the
	// engine increments share_proof_stop_events only from
	// the reap that also increments retiring_reaped_events
	// for the same handle. More proof stops than joins is
	// stop proof without a join behind it.
	if (
		report.audioShareProofStopEvents !== undefined &&
		(parseSuppressionCount(report.audioShareProofStopEvents) == null ||
			report.audioShareProofStopEvents >
				(report.retiringCaptureReapedEvents as number))
	) {
		return false;
	}
	// Extended retiring tuple: any field present makes all
	// required (old engine absent entirely stays unknown).
	const extendedPresent =
		report.retiringCaptureSource !== undefined ||
		report.retiringNoSendSources !== undefined ||
		report.retiringEpisodeEvents !== undefined ||
		report.retiringExpiryEvents !== undefined ||
		report.retiringRecoveryEvents !== undefined ||
		report.retiringDiscardedEvents !== undefined;
	if (extendedPresent) {
		if (
			report.retiringCaptureSource === undefined ||
			report.retiringNoSendSources === undefined ||
			parseSuppressionCount(report.retiringEpisodeEvents) == null ||
			parseSuppressionCount(report.retiringExpiryEvents) == null ||
			parseSuppressionCount(report.retiringRecoveryEvents) == null ||
			parseSuppressionCount(report.retiringDiscardedEvents) == null ||
			!Array.isArray(report.retiringNoSendSources) ||
			report.retiringNoSendSources.some(
				(source) => typeof source !== 'string' || source.length === 0,
			) ||
			(report.retiringCaptureSource !== null &&
				(typeof report.retiringCaptureSource !== 'string' ||
					report.retiringCaptureSource.length === 0))
		) {
			return false;
		}
		// Source named exactly when a stop is pending; no-send
		// sources exist only beside a pending retiring stop.
		if ((oldestPending !== null) !== (report.retiringCaptureSource !== null)) {
			return false;
		}
		if (report.retiringNoSendSources.length > 0 && count < 1) return false;
		if (
			(report.retiringRecoveryEvents as number) >
			(report.retiringExpiryEvents as number)
		) {
			return false;
		}
	}
	if (count === 0 && (sharePending !== null || oldestPending !== null)) return false;
	if (oldestPending !== null && count < 1) return false;
	if ((sharePending !== null) !== (report.audioShareCaptureStopping === true)) {
		return false;
	}
	if (
		sharePending !== null &&
		(oldestPending === null || oldestPending < sharePending || count < 1)
	) {
		return false;
	}
	return true;
}

/** Exported for synthetic editor-event tests. */
function parseScreenIdentity(raw: unknown): ScreenShareAudioOutputIdentity | null {
	if (raw == null || typeof raw !== 'object') return null;
	const value = raw as Record<string, unknown>;
	const strOrNull = (v: unknown): string | null =>
		typeof v === 'string' && v.length > 0 ? v : null;
	const inputKind = strOrNull(value.inputKind);
	if (inputKind == null) return null;
	return {
		inputKind,
		inputGroup: strOrNull(value.inputGroup),
		deviceId: strOrNull(value.deviceId),
		targetProcessId:
			typeof value.targetProcessId === 'number' && Number.isFinite(value.targetProcessId)
				? value.targetProcessId
				: null,
		targetProcessName: strOrNull(value.targetProcessName),
		channelPairStart:
			typeof value.channelPairStart === 'number' && Number.isFinite(value.channelPairStart)
				? value.channelPairStart
				: null,
	};
}

/** Separation/established/identity-refusal fields shared by
 * suppression-state and latency-diagnostics parses. Absence
 * stays absent (old engine = unknown). */
function parseSeparationFields(raw: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const field of ['audioShareSeparationProven', 'audioShareCaptureEstablished'] as const) {
		if (typeof raw[field] === 'boolean') out[field] = raw[field];
	}
	// Send-gate verdict: a closed-set code + boolean live
	// flag only; malformed values stay absent here and are
	// named by the rejection below (completeness judges the
	// raw tuple, so a dropped malformed field cannot read
	// as a consistent absent one).
	if (
		typeof raw.audioShareSendGate === 'string' &&
		AUDIO_SHARE_SEND_GATE_CODES.includes(raw.audioShareSendGate as AudioShareSendGateCode)
	) {
		out.audioShareSendGate = raw.audioShareSendGate;
	}
	if (typeof raw.audioShareSendGateLive === 'boolean') {
		out.audioShareSendGateLive = raw.audioShareSendGateLive;
	}
	// Named rejection for this report, computed on the raw
	// tuple at parse time so accept/count/display all name
	// the same reason. A latency-only diagnostics report
	// (no share snapshot fields at all) carries no gate
	// judgment and is not a rejected share report.
	if (raw.type === 'suppression-state' || suppressionSnapshotPresent(raw)) {
		out.audioShareSendGateRejection = audioShareSendGateRejection(raw);
	}
	if (typeof raw.audioShareCaptureActivity === 'string') {
		out.audioShareCaptureActivity = raw.audioShareCaptureActivity;
	}
	for (const field of [
		'identityRefusals', 'identityRefusalNotSelected', 'identityRefusalExited',
		'identityRefusalPidReused', 'identityRefusalOwnTree', 'identityRefusalUnverified',
		'identityRefusalNameMismatch', 'identityRefusalNameMissing', 'identityRefusalOther',
		'identityProbeOk',
		'identityProbeSyncFallback',
		'identityProbeOpenProcess',
		'identityProbeWait',
		'identityProbeExitCode',
		'identityProbeProcessTimes',
		'identityProbeCreationMissing',
		'identityProbeImageQuery',
		'identityProbeImageMissing',
		'identityProbeOwnPidMissing',
		'identityProbeNoSnapshot',
		'discordMasterOnlyFallbackFrames',
	] as const) {
		const value = parseSuppressionCount(raw[field]);
		if (value != null) out[field] = value;
	}
	for (const field of ['identityRefusalLastKind', 'identityRefusalLastErrorCode', 'identityProbeLastStage'] as const) {
		if (typeof raw[field] === 'string') out[field] = raw[field];
	}
	// Engine-held fader/send values (dB, may be negative) and
	// route/mute flags: absence stays absent.
	for (const field of [
		'fixedFaderGainDb',
		'fixedSendGainDb',
		'fixedSendEffectiveGainDb',
		'busFaderGainDb',
		'fixedSendRecentPeakDb',
		'fixedSendPeakDb',
		'additionalSendGainDb',
		'additionalSendPeakDb',
		'additionalSendRecentPeakDb',
		'additionalSendRecentWindowMs',
		'fixedSendRecentWindowMs',
	] as const) {
		if (typeof raw[field] === 'number' && Number.isFinite(raw[field])) out[field] = raw[field];
	}
	for (const field of ['fixedStripMuted', 'additionalToBus', 'busMuted'] as const) {
		if (typeof raw[field] === 'boolean') out[field] = raw[field];
	}
	return out;
}

export function parseEngineEvent(line: string): StudioEngineEvent | null {
	let raw: unknown;
	try {
		raw = JSON.parse(line);
	} catch {
		return null;
	}
	if (!isRecord(raw) || typeof raw.type !== 'string') return null;
	const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
	const str = (value: unknown): string => (typeof value === 'string' ? value : '');
	switch (raw.type) {
		case 'ready':
			return {type: 'ready', version: str(raw.version), platform: str(raw.platform)};
		case 'levels':
			return {
				type: 'levels',
				voiceDb: num(raw.voiceDb),
				liveLeftDb: num(raw.liveLeftDb),
				liveRightDb: num(raw.liveRightDb),
				masterLeftDb: num(raw.masterLeftDb),
				masterRightDb: num(raw.masterRightDb),
				voiceClip: raw.voiceClip === true,
				liveClip: raw.liveClip === true,
				...(typeof raw.tickLateMs === 'number' && Number.isFinite(raw.tickLateMs) ? {tickLateMs: raw.tickLateMs} : {}),
				...(typeof raw.captureRingMs === 'number' && Number.isFinite(raw.captureRingMs) ? {captureRingMs: raw.captureRingMs} : {}),
				...(typeof raw.captureRingMicMs === 'number' && Number.isFinite(raw.captureRingMicMs) ? {captureRingMicMs: raw.captureRingMicMs} : {}),
				...(typeof raw.captureRingInputMs === 'number' && Number.isFinite(raw.captureRingInputMs) ? {captureRingInputMs: raw.captureRingInputMs} : {}),
				...(typeof raw.engineProcessMsMax === 'number' && Number.isFinite(raw.engineProcessMsMax) ? {engineProcessMsMax: raw.engineProcessMsMax} : {}),
				...(Array.isArray(raw.sources) ? {sources: raw.sources.filter(isRecord).map((e) => ({
					sourceId: str(e.sourceId), leftDb: num(e.leftDb), rightDb: num(e.rightDb),
					state: (['signal','silent','unrouted','no-input','muted','inactive','capture-stalled'].includes(str(e.state)) ? str(e.state) : 'silent') as StudioEngineSourceLevel['state'], clip: e.clip === true,
				}))} : {}),
				...(Array.isArray(raw.buses) ? {buses: raw.buses.filter(isRecord).map((e) => ({
					busId: str(e.busId), leftDb: num(e.leftDb), rightDb: num(e.rightDb), clip: e.clip === true,
				}))} : {}),
				...(Array.isArray(raw.chainSlots)
					? {
							chainSlots: raw.chainSlots.filter(isRecord).map((entry) => ({
								slotId: str(entry.slotId),
								loaded: entry.loaded === true,
								bypassed: entry.bypassed === true,
								failed: entry.failed === true,
								processed: entry.processed === true,
								inDb: num(entry.inDb),
								outDb: num(entry.outDb),
							})),
						}
					: {}),
				...(Array.isArray(raw.builtinGr)
					? {
							builtinGr: raw.builtinGr.filter(isRecord).map((entry) => ({
								slotId: str(entry.slotId),
								grDb: num(entry.grDb),
								clip: entry.clip === true,
								// Gate lamp + editor in/out meters: preserve exactly
								// what the engine reported (absent stays absent).
								...(typeof entry.gateOpen === 'boolean' ? {gateOpen: entry.gateOpen} : {}),
								...(typeof entry.inDb === 'number' && Number.isFinite(entry.inDb) ? {inDb: entry.inDb} : {}),
								...(typeof entry.outDb === 'number' && Number.isFinite(entry.outDb) ? {outDb: entry.outDb} : {}),
							})),
						}
					: {}),
			};
		case 'silence-warning':
			return {
				type: 'silence-warning',
				source: str(raw.source),
				silent: raw.silent === true,
				message: str(raw.message),
				...(str(raw.kind) ? {kind: str(raw.kind)} : {}),
				...(typeof raw.framesCaptured === 'number' && Number.isFinite(raw.framesCaptured)
					? {framesCaptured: raw.framesCaptured}
					: {}),
				...(raw.lastFrameAgeMs === null ||
				(typeof raw.lastFrameAgeMs === 'number' && Number.isFinite(raw.lastFrameAgeMs))
					? {lastFrameAgeMs: raw.lastFrameAgeMs as number | null}
					: {}),
			};
		case 'suppression-state': {
			const suppressedSourceIds = Array.isArray(raw.suppressedSourceIds)
				? raw.suppressedSourceIds.filter(
						(id): id is string => typeof id === 'string' && id !== '',
					)
				: [];
			const flags = {
				screenShareDirect: raw.screenShareDirect === true,
				audioShareWanted: raw.audioShareWanted === true,
				audioShareDirectLive: raw.audioShareDirectLive === true,
				audioShareSuppressed: raw.audioShareSuppressed === true,
				suppressedSourceIds,
			};
			const parsedVerdict = parseSuppressionVerdict(raw.suppressionVerdict);
			const derived = deriveSuppressionVerdict(flags);
			return {
				type: 'suppression-state',
				...flags,
				suppressedPeakDb: parseSuppressedPeakDb(raw.suppressedPeakDb),
				suppressedEpisodePeakDb: parseSuppressedPeakDb(raw.suppressedEpisodePeakDb),
				suppressedRoutes: parseSuppressionCount(raw.suppressedRoutes) ?? 0,
				suppressionVerdict: parsedVerdict ?? derived.verdict,
				suppressionReason:
					typeof raw.suppressionReason === 'string' && raw.suppressionReason !== ''
						? raw.suppressionReason
						: derived.reason,
				...(parseSuppressionCount(raw.suppressionGeneration) != null
					? {suppressionGeneration: parseSuppressionCount(raw.suppressionGeneration) as number}
					: {}),
				...(parseSuppressionCount(raw.suppressionReportSeq) != null
					? {suppressionReportSeq: parseSuppressionCount(raw.suppressionReportSeq) as number}
					: {}),
				...(parseSuppressionCount(raw.suppressionStartedEvents) != null
					? {suppressionStartedEvents: parseSuppressionCount(raw.suppressionStartedEvents) as number}
					: {}),
				...(parseSuppressionCount(raw.suppressionReleasedEvents) != null
					? {suppressionReleasedEvents: parseSuppressionCount(raw.suppressionReleasedEvents) as number}
					: {}),
				...(parseSuppressionCount(raw.suppressionUnprovenEvents) != null
					? {suppressionUnprovenEvents: parseSuppressionCount(raw.suppressionUnprovenEvents) as number}
					: {}),
				...(typeof raw.overlapExcluded === 'boolean'
					? {overlapExcluded: raw.overlapExcluded}
					: {}),
				...(parseSuppressionCount(raw.overlapExcludedStartedEvents) != null
					? {overlapExcludedStartedEvents: parseSuppressionCount(raw.overlapExcludedStartedEvents) as number}
					: {}),
				...(parseSuppressionCount(raw.overlapExcludedReleasedEvents) != null
					? {overlapExcludedReleasedEvents: parseSuppressionCount(raw.overlapExcludedReleasedEvents) as number}
					: {}),
				// Proof fields preserve absence (unknown), like the
				// latency-diagnostics parse: defaulting an absent
				// verdict to shareable=false and absent counters /
				// generation to 0 fabricated a measured blocked
				// state the engine never reported.
				...(typeof raw.audioShareProofShareable === 'boolean'
					? {audioShareProofShareable: raw.audioShareProofShareable}
					: {}),
				...(typeof raw.audioShareProofCode === 'string'
					? {audioShareProofCode: raw.audioShareProofCode}
					: {}),
				...(typeof raw.audioShareProofReason === 'string'
					? {audioShareProofReason: raw.audioShareProofReason}
					: {}),
				...(parseSuppressionCount(raw.audioShareProofEvaluations) != null
					? {audioShareProofEvaluations: parseSuppressionCount(raw.audioShareProofEvaluations) as number}
					: {}),
				...(parseSuppressionCount(raw.audioShareProofBlockedEvents) != null
					? {audioShareProofBlockedEvents: parseSuppressionCount(raw.audioShareProofBlockedEvents) as number}
					: {}),
				...(parseSuppressionCount(raw.audioShareProofResumedEvents) != null
					? {audioShareProofResumedEvents: parseSuppressionCount(raw.audioShareProofResumedEvents) as number}
					: {}),
				audioShareProofAgeMs: raw.audioShareProofAgeMs === null || (typeof raw.audioShareProofAgeMs === 'number' && Number.isFinite(raw.audioShareProofAgeMs) && raw.audioShareProofAgeMs >= 0) ? raw.audioShareProofAgeMs as number | null : null,
				...(parseSuppressionCount(raw.audioShareProofStaleEvents) != null
					? {audioShareProofStaleEvents: parseSuppressionCount(raw.audioShareProofStaleEvents) as number}
					: {}),
				...(parseSuppressionCount(raw.audioShareProofGeneration) != null
					? {audioShareProofGeneration: parseSuppressionCount(raw.audioShareProofGeneration) as number}
					: {}),
				...(parseSuppressionCount(raw.audioShareProofDiscardedEvents) != null
					? {audioShareProofDiscardedEvents: parseSuppressionCount(raw.audioShareProofDiscardedEvents) as number}
					: {}),
				...(parseSuppressionCount(raw.audioShareSpawnAttempts) != null
					? {audioShareSpawnAttempts: parseSuppressionCount(raw.audioShareSpawnAttempts) as number}
					: {}),
				...(parseSuppressionCount(raw.audioShareSpawnFailures) != null
					? {audioShareSpawnFailures: parseSuppressionCount(raw.audioShareSpawnFailures) as number}
					: {}),
				...(parseSuppressionCount(raw.audioShareSpawnKindUnresolved) != null ? {audioShareSpawnKindUnresolved: parseSuppressionCount(raw.audioShareSpawnKindUnresolved) as number} : {}),
				...(parseSuppressionCount(raw.audioShareSpawnThreadNotStarted) != null ? {audioShareSpawnThreadNotStarted: parseSuppressionCount(raw.audioShareSpawnThreadNotStarted) as number} : {}),
				...(parseSuppressionCount(raw.audioShareSpawnThreadFinished) != null ? {audioShareSpawnThreadFinished: parseSuppressionCount(raw.audioShareSpawnThreadFinished) as number} : {}),
				...(typeof raw.audioShareSpawnLastFailureReason === 'string' ? {audioShareSpawnLastFailureReason: raw.audioShareSpawnLastFailureReason} : {}),
				...(typeof raw.audioShareEngineWantedIntent === 'boolean' ? {audioShareEngineWantedIntent: raw.audioShareEngineWantedIntent} : {}),
				...(typeof raw.audioShareEngineCaptureNeeded === 'boolean' ? {audioShareEngineCaptureNeeded: raw.audioShareEngineCaptureNeeded} : {}),
				...(parseSuppressionCount(raw.audioShareWasapiOpenFailures) != null ? {audioShareWasapiOpenFailures: parseSuppressionCount(raw.audioShareWasapiOpenFailures) as number} : {}),
				...(parseSuppressionCount(raw.audioShareWasapiOpenTargetIdentity) != null ? {audioShareWasapiOpenTargetIdentity: parseSuppressionCount(raw.audioShareWasapiOpenTargetIdentity) as number} : {}),
				...(parseSuppressionCount(raw.audioShareWasapiOpenDeviceResolve) != null ? {audioShareWasapiOpenDeviceResolve: parseSuppressionCount(raw.audioShareWasapiOpenDeviceResolve) as number} : {}),
				...(parseSuppressionCount(raw.audioShareWasapiOpenClientActivate) != null ? {audioShareWasapiOpenClientActivate: parseSuppressionCount(raw.audioShareWasapiOpenClientActivate) as number} : {}),
				...(parseSuppressionCount(raw.audioShareWasapiOpenMixFormat) != null ? {audioShareWasapiOpenMixFormat: parseSuppressionCount(raw.audioShareWasapiOpenMixFormat) as number} : {}),
				...(parseSuppressionCount(raw.audioShareWasapiOpenStreamInitialize) != null ? {audioShareWasapiOpenStreamInitialize: parseSuppressionCount(raw.audioShareWasapiOpenStreamInitialize) as number} : {}),
				...(parseSuppressionCount(raw.audioShareWasapiOpenCaptureService) != null ? {audioShareWasapiOpenCaptureService: parseSuppressionCount(raw.audioShareWasapiOpenCaptureService) as number} : {}),
				...(parseSuppressionCount(raw.audioShareWasapiOpenStreamStart) != null ? {audioShareWasapiOpenStreamStart: parseSuppressionCount(raw.audioShareWasapiOpenStreamStart) as number} : {}),
				...(typeof raw.audioShareWasapiOpenLastStage === 'string' ? {audioShareWasapiOpenLastStage: raw.audioShareWasapiOpenLastStage} : {}),
				...(typeof raw.audioShareWasapiOpenLastErrorCode === 'string' ? {audioShareWasapiOpenLastErrorCode: raw.audioShareWasapiOpenLastErrorCode} : {}),
				...(typeof raw.audioShareCaptureLive === 'boolean'
					? {audioShareCaptureLive: raw.audioShareCaptureLive}
					: {}),
				...(typeof raw.audioShareCaptureStopping === 'boolean'
					? {audioShareCaptureStopping: raw.audioShareCaptureStopping}
					: {}),
				...(parseSuppressionCount(raw.audioShareProofStopEvents) != null
					? {audioShareProofStopEvents: parseSuppressionCount(raw.audioShareProofStopEvents) as number}
					: {}),
				...(parseSuppressionCount(raw.audioShareProofEpisode) != null
					? {audioShareProofEpisode: parseSuppressionCount(raw.audioShareProofEpisode) as number}
					: {}),
				...(parseSuppressionCount(raw.audioShareCeilingOverSamples) != null ? {audioShareCeilingOverSamples: parseSuppressionCount(raw.audioShareCeilingOverSamples) as number} : {}),
				...(typeof raw.audioShareCeilingPrePeakMax === 'number' && Number.isFinite(raw.audioShareCeilingPrePeakMax) && raw.audioShareCeilingPrePeakMax >= 0 ? {audioShareCeilingPrePeakMax: raw.audioShareCeilingPrePeakMax} : {}),
				...(parseSuppressionCount(raw.audioShareCeilingBlocks) != null ? {audioShareCeilingBlocks: parseSuppressionCount(raw.audioShareCeilingBlocks) as number} : {}),
				...(parseSuppressionCount(raw.suppressionReportEmittedAtMs) != null
					? {suppressionReportEmittedAtMs: parseSuppressionCount(raw.suppressionReportEmittedAtMs) as number}
					: {}),
				...(parseSuppressionCount(raw.suppressionReportEmittedMonoMs) != null
					? {suppressionReportEmittedMonoMs: parseSuppressionCount(raw.suppressionReportEmittedMonoMs) as number}
					: {}),
				...parseSeparationFields(raw),
				suppressionReportComplete: suppressionSnapshotComplete(raw),
			};
		}
		case 'latency': {
			const path = isRecord(raw.path) ? raw.path : null;
			return {
				type: 'latency',
				totalSamples: num(raw.totalSamples),
				totalMs: num(raw.totalMs),
				path:
					path == null
						? null
						: {
								captureRingMs: num(path.captureRingMs),
								engineBlockMs: num(path.engineBlockMs),
								pluginMs: num(path.pluginMs),
								...(typeof path.voicePluginMs === 'number' && Number.isFinite(path.voicePluginMs) ? {voicePluginMs: path.voicePluginMs} : {}),
								...(typeof path.masterPluginMs === 'number' && Number.isFinite(path.masterPluginMs) ? {masterPluginMs: path.masterPluginMs} : {}),
								compensationMs: num(path.compensationMs),
								bridgeMs: num(path.bridgeMs),
								workletMs: num(path.workletMs),
								estimatedVoiceMs: num(path.estimatedVoiceMs),
								estimatedLiveMs: num(path.estimatedLiveMs),
							},
				slots: (Array.isArray(raw.slots) ? raw.slots : [])
					.filter(isRecord)
					.map((slot) => ({
						slotId: str(slot.slotId),
						latencySamples: num(slot.latencySamples),
						failed: slot.failed === true,
						bypassed: slot.bypassed === true,
						loading: slot.loading === true,
						...(str(slot.chain) ? {chain: str(slot.chain)} : {}),
					})),
			};
		}
		case 'latency-diagnostics':
			return {
				type: 'latency-diagnostics',
				tickLateMs: num(raw.tickLateMs),
				captureRingMs: num(raw.captureRingMs),
				captureRingMicMs: num(raw.captureRingMicMs),
				captureRingInputMs: num(raw.captureRingInputMs),
				engineProcessMsMax: num(raw.engineProcessMsMax),
				...parseSeparationFields(raw),
				...(parseSuppressionCount(raw.pcmWriterDroppedBlocks) != null ? {pcmWriterDroppedBlocks: parseSuppressionCount(raw.pcmWriterDroppedBlocks) as number} : {}),
				...(parseSuppressionCount(raw.pcmWriterDroppedBytes) != null ? {pcmWriterDroppedBytes: parseSuppressionCount(raw.pcmWriterDroppedBytes) as number} : {}),
				...(isRecord(raw.hopPeaks) ? {hopPeaks: raw.hopPeaks as StudioEngineLatencyDiagnostics['hopPeaks']} : {}),
				// Cumulative-since-engine-start counters preserve
				// absence (old engine = unknown, never fabricated 0);
				// fractional / negative / non-finite counts are
				// malformed and dropped, total ms may be fractional.
				...(parseSuppressionCount(raw.tickLateCount) != null
					? {tickLateCount: parseSuppressionCount(raw.tickLateCount) as number}
					: {}),
				...(typeof raw.tickLateTotalMs === 'number' &&
				Number.isFinite(raw.tickLateTotalMs) &&
				raw.tickLateTotalMs >= 0
					? {tickLateTotalMs: raw.tickLateTotalMs}
					: {}),
				...(parseSuppressionCount(raw.tickLateLostTicks) != null
					? {tickLateLostTicks: parseSuppressionCount(raw.tickLateLostTicks) as number}
					: {}),
				...(parseSuppressionCount(raw.editorLoadAttempts) != null
					? {editorLoadAttempts: parseSuppressionCount(raw.editorLoadAttempts) as number}
					: {}),
				...(parseSuppressionCount(raw.editorLoadAttemptEvictions) != null
					? {
							editorLoadAttemptEvictions: parseSuppressionCount(
								raw.editorLoadAttemptEvictions,
							) as number,
						}
					: {}),
				...(typeof raw.fixedCaptureFrames === 'number' &&
				Number.isFinite(raw.fixedCaptureFrames)
					? {fixedCaptureFrames: raw.fixedCaptureFrames}
					: {}),
				...(raw.fixedCaptureAgeMs === null ||
				(typeof raw.fixedCaptureAgeMs === 'number' &&
					Number.isFinite(raw.fixedCaptureAgeMs))
					? {fixedCaptureAgeMs: raw.fixedCaptureAgeMs as number | null}
					: {}),
				...(typeof raw.fixedCaptureStalled === 'boolean'
					? {fixedCaptureStalled: raw.fixedCaptureStalled}
					: {}),
				...(typeof raw.additionalCaptureFrames === 'number' &&
				Number.isFinite(raw.additionalCaptureFrames)
					? {additionalCaptureFrames: raw.additionalCaptureFrames}
					: {}),
				...(raw.additionalCaptureAgeMs === null ||
				(typeof raw.additionalCaptureAgeMs === 'number' &&
					Number.isFinite(raw.additionalCaptureAgeMs))
					? {additionalCaptureAgeMs: raw.additionalCaptureAgeMs as number | null}
					: {}),
				...(typeof raw.additionalCaptureStalled === 'boolean'
					? {additionalCaptureStalled: raw.additionalCaptureStalled}
					: {}),
				...(typeof raw.shareCaptureFrames === 'number' &&
				Number.isFinite(raw.shareCaptureFrames)
					? {shareCaptureFrames: raw.shareCaptureFrames}
					: {}),
				...(raw.shareCaptureAgeMs === null ||
				(typeof raw.shareCaptureAgeMs === 'number' &&
					Number.isFinite(raw.shareCaptureAgeMs))
					? {shareCaptureAgeMs: raw.shareCaptureAgeMs as number | null}
					: {}),
				...(parseSuppressionCount(raw.retiringCaptureCount) != null
					? {retiringCaptureCount: parseSuppressionCount(raw.retiringCaptureCount) as number}
					: {}),
				...(parseSuppressionCount(raw.retiringCaptureReapedEvents) != null
					? {
							retiringCaptureReapedEvents: parseSuppressionCount(
								raw.retiringCaptureReapedEvents,
							) as number,
						}
					: {}),
				...(raw.shareCaptureStopPendingMs === null ||
				(typeof raw.shareCaptureStopPendingMs === 'number' &&
					Number.isFinite(raw.shareCaptureStopPendingMs) &&
					raw.shareCaptureStopPendingMs >= 0)
					? {shareCaptureStopPendingMs: raw.shareCaptureStopPendingMs as number | null}
					: {}),
				...(raw.retiringCapturePendingMs === null ||
				(typeof raw.retiringCapturePendingMs === 'number' &&
					Number.isFinite(raw.retiringCapturePendingMs) &&
					raw.retiringCapturePendingMs >= 0)
					? {retiringCapturePendingMs: raw.retiringCapturePendingMs as number | null}
					: {}),
				...(raw.retiringCaptureSource === null ||
				(typeof raw.retiringCaptureSource === 'string' &&
					raw.retiringCaptureSource.length > 0)
					? {retiringCaptureSource: raw.retiringCaptureSource as string | null}
					: {}),
				...(Array.isArray(raw.retiringNoSendSources) &&
				raw.retiringNoSendSources.every(
					(source) => typeof source === 'string' && source.length > 0,
				)
					? {retiringNoSendSources: raw.retiringNoSendSources as Array<string>}
					: {}),
				...(parseSuppressionCount(raw.retiringEpisodeEvents) != null
					? {retiringEpisodeEvents: parseSuppressionCount(raw.retiringEpisodeEvents) as number}
					: {}),
				...(parseSuppressionCount(raw.retiringExpiryEvents) != null
					? {retiringExpiryEvents: parseSuppressionCount(raw.retiringExpiryEvents) as number}
					: {}),
				...(parseSuppressionCount(raw.retiringRecoveryEvents) != null
					? {retiringRecoveryEvents: parseSuppressionCount(raw.retiringRecoveryEvents) as number}
					: {}),
				...(parseSuppressionCount(raw.retiringDiscardedEvents) != null
					? {retiringDiscardedEvents: parseSuppressionCount(raw.retiringDiscardedEvents) as number}
					: {}),
				...(typeof raw.suppressedPeakDb === 'number' &&
				Number.isFinite(raw.suppressedPeakDb)
					? {suppressedPeakDb: parseSuppressedPeakDb(raw.suppressedPeakDb)}
					: {}),
				...(typeof raw.suppressedEpisodePeakDb === 'number' &&
				Number.isFinite(raw.suppressedEpisodePeakDb)
					? {suppressedEpisodePeakDb: parseSuppressedPeakDb(raw.suppressedEpisodePeakDb)}
					: {}),
				...(parseSuppressionCount(raw.suppressedRoutes) != null
					? {suppressedRoutes: parseSuppressionCount(raw.suppressedRoutes) as number}
					: {}),
				...(typeof raw.screenShareDirect === 'boolean'
					? {screenShareDirect: raw.screenShareDirect}
					: {}),
				...(typeof raw.audioShareWanted === 'boolean'
					? {audioShareWanted: raw.audioShareWanted}
					: {}),
				...(typeof raw.audioShareDirectLive === 'boolean'
					? {audioShareDirectLive: raw.audioShareDirectLive}
					: {}),
				...(typeof raw.audioShareSuppressed === 'boolean'
					? {audioShareSuppressed: raw.audioShareSuppressed}
					: {}),
				...(Array.isArray(raw.suppressedSourceIds)
					? {
							suppressedSourceIds: raw.suppressedSourceIds.filter(
								(id): id is string => typeof id === 'string' && id !== '',
							),
						}
					: {}),
				...(parseSuppressionVerdict(raw.suppressionVerdict) != null
					? {suppressionVerdict: parseSuppressionVerdict(raw.suppressionVerdict) as StudioSuppressionVerdict}
					: {}),
				...(typeof raw.suppressionReason === 'string' && raw.suppressionReason !== ''
					? {suppressionReason: raw.suppressionReason}
					: {}),
				...(parseSuppressionCount(raw.suppressionGeneration) != null
					? {suppressionGeneration: parseSuppressionCount(raw.suppressionGeneration) as number}
					: {}),
				...(parseSuppressionCount(raw.suppressionReportSeq) != null
					? {suppressionReportSeq: parseSuppressionCount(raw.suppressionReportSeq) as number}
					: {}),
				...(parseSuppressionCount(raw.suppressionStartedEvents) != null
					? {suppressionStartedEvents: parseSuppressionCount(raw.suppressionStartedEvents) as number}
					: {}),
				...(parseSuppressionCount(raw.suppressionReleasedEvents) != null
					? {suppressionReleasedEvents: parseSuppressionCount(raw.suppressionReleasedEvents) as number}
					: {}),
				...(parseSuppressionCount(raw.suppressionUnprovenEvents) != null
					? {suppressionUnprovenEvents: parseSuppressionCount(raw.suppressionUnprovenEvents) as number}
					: {}),
				...(typeof raw.overlapExcluded === 'boolean'
					? {overlapExcluded: raw.overlapExcluded}
					: {}),
				...(parseSuppressionCount(raw.overlapExcludedStartedEvents) != null
					? {overlapExcludedStartedEvents: parseSuppressionCount(raw.overlapExcludedStartedEvents) as number}
					: {}),
				...(parseSuppressionCount(raw.overlapExcludedReleasedEvents) != null
					? {overlapExcludedReleasedEvents: parseSuppressionCount(raw.overlapExcludedReleasedEvents) as number}
					: {}),
				...(typeof raw.audioShareProofShareable === 'boolean'
					? {audioShareProofShareable: raw.audioShareProofShareable}
					: {}),
				...(str(raw.audioShareProofCode)
					? {audioShareProofCode: str(raw.audioShareProofCode)}
					: {}),
				...(typeof raw.audioShareProofReason === 'string'
					? {audioShareProofReason: raw.audioShareProofReason}
					: {}),
				...(parseSuppressionCount(raw.audioShareProofEvaluations) != null
					? {audioShareProofEvaluations: parseSuppressionCount(raw.audioShareProofEvaluations) as number}
					: {}),
				...(parseSuppressionCount(raw.audioShareProofBlockedEvents) != null
					? {audioShareProofBlockedEvents: parseSuppressionCount(raw.audioShareProofBlockedEvents) as number}
					: {}),
				...(parseSuppressionCount(raw.audioShareProofResumedEvents) != null
					? {audioShareProofResumedEvents: parseSuppressionCount(raw.audioShareProofResumedEvents) as number}
					: {}),
				...(raw.audioShareProofAgeMs === null ||
				(typeof raw.audioShareProofAgeMs === 'number' &&
					Number.isFinite(raw.audioShareProofAgeMs) &&
					raw.audioShareProofAgeMs >= 0)
					? {audioShareProofAgeMs: raw.audioShareProofAgeMs as number | null}
					: {}),
				...(parseSuppressionCount(raw.audioShareProofStaleEvents) != null
					? {audioShareProofStaleEvents: parseSuppressionCount(raw.audioShareProofStaleEvents) as number}
					: {}),
				...(parseSuppressionCount(raw.audioShareProofGeneration) != null
					? {audioShareProofGeneration: parseSuppressionCount(raw.audioShareProofGeneration) as number}
					: {}),
				...(parseSuppressionCount(raw.audioShareProofDiscardedEvents) != null
					? {audioShareProofDiscardedEvents: parseSuppressionCount(raw.audioShareProofDiscardedEvents) as number}
					: {}),
				...(parseSuppressionCount(raw.audioShareSpawnAttempts) != null
					? {audioShareSpawnAttempts: parseSuppressionCount(raw.audioShareSpawnAttempts) as number}
					: {}),
				...(parseSuppressionCount(raw.audioShareSpawnFailures) != null
					? {audioShareSpawnFailures: parseSuppressionCount(raw.audioShareSpawnFailures) as number}
					: {}),
				...(parseSuppressionCount(raw.audioShareSpawnKindUnresolved) != null ? {audioShareSpawnKindUnresolved: parseSuppressionCount(raw.audioShareSpawnKindUnresolved) as number} : {}),
				...(parseSuppressionCount(raw.audioShareSpawnThreadNotStarted) != null ? {audioShareSpawnThreadNotStarted: parseSuppressionCount(raw.audioShareSpawnThreadNotStarted) as number} : {}),
				...(parseSuppressionCount(raw.audioShareSpawnThreadFinished) != null ? {audioShareSpawnThreadFinished: parseSuppressionCount(raw.audioShareSpawnThreadFinished) as number} : {}),
				...(typeof raw.audioShareSpawnLastFailureReason === 'string' ? {audioShareSpawnLastFailureReason: raw.audioShareSpawnLastFailureReason} : {}),
				...(typeof raw.audioShareEngineWantedIntent === 'boolean' ? {audioShareEngineWantedIntent: raw.audioShareEngineWantedIntent} : {}),
				...(typeof raw.audioShareEngineCaptureNeeded === 'boolean' ? {audioShareEngineCaptureNeeded: raw.audioShareEngineCaptureNeeded} : {}),
				...(parseSuppressionCount(raw.audioShareWasapiOpenFailures) != null ? {audioShareWasapiOpenFailures: parseSuppressionCount(raw.audioShareWasapiOpenFailures) as number} : {}),
				...(parseSuppressionCount(raw.audioShareWasapiOpenTargetIdentity) != null ? {audioShareWasapiOpenTargetIdentity: parseSuppressionCount(raw.audioShareWasapiOpenTargetIdentity) as number} : {}),
				...(parseSuppressionCount(raw.audioShareWasapiOpenDeviceResolve) != null ? {audioShareWasapiOpenDeviceResolve: parseSuppressionCount(raw.audioShareWasapiOpenDeviceResolve) as number} : {}),
				...(parseSuppressionCount(raw.audioShareWasapiOpenClientActivate) != null ? {audioShareWasapiOpenClientActivate: parseSuppressionCount(raw.audioShareWasapiOpenClientActivate) as number} : {}),
				...(parseSuppressionCount(raw.audioShareWasapiOpenMixFormat) != null ? {audioShareWasapiOpenMixFormat: parseSuppressionCount(raw.audioShareWasapiOpenMixFormat) as number} : {}),
				...(parseSuppressionCount(raw.audioShareWasapiOpenStreamInitialize) != null ? {audioShareWasapiOpenStreamInitialize: parseSuppressionCount(raw.audioShareWasapiOpenStreamInitialize) as number} : {}),
				...(parseSuppressionCount(raw.audioShareWasapiOpenCaptureService) != null ? {audioShareWasapiOpenCaptureService: parseSuppressionCount(raw.audioShareWasapiOpenCaptureService) as number} : {}),
				...(parseSuppressionCount(raw.audioShareWasapiOpenStreamStart) != null ? {audioShareWasapiOpenStreamStart: parseSuppressionCount(raw.audioShareWasapiOpenStreamStart) as number} : {}),
				...(typeof raw.audioShareWasapiOpenLastStage === 'string' ? {audioShareWasapiOpenLastStage: raw.audioShareWasapiOpenLastStage} : {}),
				...(typeof raw.audioShareWasapiOpenLastErrorCode === 'string' ? {audioShareWasapiOpenLastErrorCode: raw.audioShareWasapiOpenLastErrorCode} : {}),
				...(typeof raw.audioShareCaptureLive === 'boolean'
					? {audioShareCaptureLive: raw.audioShareCaptureLive}
					: {}),
				...(typeof raw.audioShareCaptureStopping === 'boolean'
					? {audioShareCaptureStopping: raw.audioShareCaptureStopping}
					: {}),
				...(parseSuppressionCount(raw.audioShareProofStopEvents) != null
					? {audioShareProofStopEvents: parseSuppressionCount(raw.audioShareProofStopEvents) as number}
					: {}),
				...(parseSuppressionCount(raw.audioShareProofEpisode) != null
					? {audioShareProofEpisode: parseSuppressionCount(raw.audioShareProofEpisode) as number}
					: {}),
				...(parseSuppressionCount(raw.audioShareCeilingOverSamples) != null ? {audioShareCeilingOverSamples: parseSuppressionCount(raw.audioShareCeilingOverSamples) as number} : {}),
				...(typeof raw.audioShareCeilingPrePeakMax === 'number' && Number.isFinite(raw.audioShareCeilingPrePeakMax) && raw.audioShareCeilingPrePeakMax >= 0 ? {audioShareCeilingPrePeakMax: raw.audioShareCeilingPrePeakMax} : {}),
				...(parseSuppressionCount(raw.audioShareCeilingBlocks) != null ? {audioShareCeilingBlocks: parseSuppressionCount(raw.audioShareCeilingBlocks) as number} : {}),
				...(parseSuppressionCount(raw.suppressionReportEmittedAtMs) != null
					? {suppressionReportEmittedAtMs: parseSuppressionCount(raw.suppressionReportEmittedAtMs) as number}
					: {}),
				...(parseSuppressionCount(raw.suppressionReportEmittedMonoMs) != null
					? {suppressionReportEmittedMonoMs: parseSuppressionCount(raw.suppressionReportEmittedMonoMs) as number}
					: {}),
				suppressionReportComplete: suppressionSnapshotComplete(raw),
				suppressionReportPresent: suppressionSnapshotPresent(raw),
			};
		case 'load-failed':
			return {type: 'load-failed', slotId: str(raw.slotId), reason: str(raw.reason)};
		case 'plugin-loaded':
			return {type: 'plugin-loaded', slotId: str(raw.slotId), name: str(raw.name), classId: str(raw.classId), path: str(raw.path),
				diagnostics: `path=${str(raw.path)} inputBuses=${num(raw.inputBuses)} outputBuses=${num(raw.outputBuses)} inChannels=${num(raw.inChannels)} outChannels=${num(raw.outChannels)} latencySamples=${num(raw.latencySamples)} hostContext=${str(raw.hostContext)}`};
		case 'error': {
			const label = (value: unknown): string | undefined =>
				typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9:_-]{0,63}$/.test(value)
					? value
					: undefined;
			return {type: 'error', message: str(raw.message),
				...(str(raw.slotId) ? {slotId: str(raw.slotId)} : {}),
				...(str(raw.source) ? {source: str(raw.source)} : {}),
				...(label(raw.stage) ? {stage: label(raw.stage)} : {}),
				...(raw.openStage === null || label(raw.openStage)
					? {openStage: raw.openStage === null ? null : label(raw.openStage)}
					: {}),
				...(label(raw.errorCode) ? {errorCode: label(raw.errorCode)} : {})};
		}
		case 'capture-recovered':
			return {type: 'capture-recovered', source: str(raw.source)};
		case 'editor-opened':
			return {type: 'editor-opened', slotId: str(raw.slotId), name: str(raw.name),
				visible: raw.visible === true, diagnostics: str(raw.diagnostics)};
		case 'editor-failed':
			return {type: 'editor-failed', slotId: str(raw.slotId),
				stage: str(raw.stage) || 'unknown', message: str(raw.message)};
		case 'editor-closed':
			return {type: 'editor-closed', slotId: str(raw.slotId),
				...(typeof raw.x === 'number' ? {x: raw.x} : {}),
				...(typeof raw.y === 'number' ? {y: raw.y} : {})};
		case 'plugin-loading':
			return {type: 'plugin-loading', slotId: str(raw.slotId)};
		case 'editor-opening':
			return {type: 'editor-opening', slotId: str(raw.slotId)};
		case 'plugin-state': {
			const state = str(raw.stateBase64);
			// Size validation before it can reach the profile:
			// 16 MiB binary cap => ~22.4M base64 chars.
			if (state.length === 0 || state.length > 23_000_000 || !/^[A-Za-z0-9+/=\s]+$/.test(state)) {
				return null;
			}
			return {type: 'plugin-state', slotId: str(raw.slotId), stateBase64: state};
		}
		case 'activity-ack':
			return {
				type: 'activity-ack',
				gateSeq: num(raw.gateSeq),
				voiceSendMuted: raw.voiceSendMuted === true,
				pushToTalkGated: raw.pushToTalkGated === true,
				masterSendBlocked: raw.masterSendBlocked === true,
				playbackRoute:
					raw.playbackRoute === 'default' || raw.playbackRoute === 'explicit'
						? raw.playbackRoute
						: 'unknown',
				screenSeq: num(raw.screenSeq),
				liveSharing: raw.liveSharing === true,
				screenShareAudioDirect: raw.screenShareAudioDirect === true,
				screenShareAudioOutput: parseScreenIdentity(raw.screenShareAudioOutput),
			};
		case 'pong':
			return {type: 'pong'};
		default:
			return null;
	}
}

export interface CrashSuspectState {
	readonly loadedSlotIds: ReadonlySet<string>;
	readonly loadingSlotIds: ReadonlySet<string>;
	readonly editorOpeningSlotIds: ReadonlySet<string>;
	readonly openEditorSlotIds: ReadonlySet<string>;
	readonly failedSlotIds: ReadonlySet<string>;
	/** Latest chain diagnostics by slot id, when reported. */
	readonly diagBySlotId?: ReadonlyMap<string, {loaded: boolean; bypassed: boolean; failed: boolean}>;
}

/**
 * Crash culprit by elimination + breadcrumbs. Suspects are
 * enabled, non-empty, external, non-bypassed, non-blacklisted,
 * non-failed slots that are actually loaded / loading / opening
 * an editor / editor-open in this engine process. A single
 * editor-opening or loading breadcrumb names the culprit (crash
 * during that operation); otherwise only a sole suspect is
 * named. Anything else is unknown — never guess.
 */
export function identifyCrashCulprit(
	profile: StudioProfile | null,
	state: CrashSuspectState,
): {culprit: string | null; suspects: Array<string>} {
	if (profile == null) return {culprit: null, suspects: []};
	const blacklist = new Set(profile.vst3Blacklist.map((entry) => entry.toLowerCase()));
	const suspects = allInsertSlots(profile)
		.filter((slot) => {
			if (!slot.enabled || slot.empty === true || isBuiltinSlot(slot) || slot.bypassed) return false;
			const key = vst3BlacklistKey(slot).toLowerCase();
			if (blacklist.has(key)) return false;
			if (slot.classId != null && blacklist.has(slot.classId.toLowerCase())) return false;
			if (slot.classId == null && blacklist.has(slot.path.toLowerCase())) return false;
			if (state.failedSlotIds.has(slot.id)) return false;
			const diag = state.diagBySlotId?.get(slot.id);
			if (diag != null && (diag.bypassed || diag.failed)) return false;
			return (
				state.loadedSlotIds.has(slot.id) ||
				state.loadingSlotIds.has(slot.id) ||
				state.editorOpeningSlotIds.has(slot.id) ||
				state.openEditorSlotIds.has(slot.id) ||
				diag?.loaded === true
			);
		})
		.map((slot) => slot.id);
	const opening = suspects.filter((id) => state.editorOpeningSlotIds.has(id));
	if (opening.length === 1) return {culprit: opening[0] ?? null, suspects};
	const loading = suspects.filter((id) => state.loadingSlotIds.has(id));
	if (loading.length === 1) return {culprit: loading[0] ?? null, suspects};
	if (suspects.length === 1) return {culprit: suspects[0] ?? null, suspects};
	return {culprit: null, suspects};
}

/**
 * Merge captured external plug-in state into a profile copy.
 * Returns null when the slot is unknown/built-in/empty, the
 * state is oversize/invalid, or it is unchanged (no save, no
 * configure, no rebuild loop).
 */
export function mergePluginStateIntoProfile(
	profile: StudioProfile,
	slotId: string,
	stateBase64: string,
): StudioProfile | null {
	if (
		stateBase64.length === 0 ||
		stateBase64.length > 23_000_000 ||
		!/^[A-Za-z0-9+/=\s]+$/.test(stateBase64)
	) {
		return null;
	}
	const slot = allInsertSlots(profile).find((candidate) => candidate.id === slotId);
	if (slot == null || slot.empty === true || isBuiltinSlot(slot)) return null;
	if (slot.stateBase64 === stateBase64) return null;
	const replace = (slots: StudioProfile['voiceFx']['vst3Slots']) =>
		slots.map((candidate) =>
			candidate.id === slotId ? {...candidate, stateBase64} : candidate,
		);
	return {
		...profile,
		voiceFx: {...profile.voiceFx, vst3Slots: replace(profile.voiceFx.vst3Slots)},
		strips: profile.strips.map((strip) =>
			strip.inserts == null ? strip : {...strip, inserts: replace(strip.inserts)},
		),
		buses: profile.buses.map((bus) =>
			bus.inserts == null ? bus : {...bus, inserts: replace(bus.inserts)},
		),
		masterInserts: replace(profile.masterInserts ?? []),
	};
}

/**
 * Runtime-only blacklist keys for crash-isolated slots. The
 * engine treats a blacklisted slot as a fault: that track is
 * silent (manual bypass excepted), other tracks continue.
 * Isolation must never rewrite a slot to bypassed (dry pass)
 * and never touch the saved profile blacklist.
 */
export function runtimeIsolationBlacklist(
	profile: StudioProfile,
	isolatedSlotIds: ReadonlySet<string>,
): Array<string> {
	if (isolatedSlotIds.size === 0) return [...profile.vst3Blacklist];
	const keys = new Set(profile.vst3Blacklist);
	for (const slot of allInsertSlots(profile)) {
		if (!isolatedSlotIds.has(slot.id)) continue;
		if (!slot.enabled || slot.empty === true || isBuiltinSlot(slot)) continue;
		keys.add(vst3BlacklistKey(slot));
	}
	return [...keys];
}

export const CRASH_ISOLATION_REASON =
	'繰り返しクラッシュの疑いで隔離中です（このトラックは無音。エディタを開くと再試行します）';

export class StudioEngine {
	private readonly callbacks: StudioEngineCallbacks;
	private child: ChildProcessWithoutNullStreams | null = null;
	/** Bounded stdin writer (latest-only coalescing + drain);
	 * attached per child, counters cumulative. */
	private readonly stdinWriter = new StudioEngineStdinWriter();
	private binaryPath: string | null = null;
	private ready = false;
	private version: string | null = null;
	private platform: string | null = null;
	private levels: StudioEngineLevels | null = null;
	// Silence warnings are per source (mixer input aggregate,
	// audio-share direct): one path recovering must not clear
	// another path's ASIO blind-spot warning.
	private silenceWarnings = new Map<string, StudioEngineSilenceWarning>();
	private latency: StudioEngineLatency | null = null;
	private latencyDiagnostics: StudioEngineLatencyDiagnostics | null = null;
	private suppression: StudioSuppressionState | null = null;
	/** Monotonic freshness anchor for the stored snapshot:
	 * its age at receipt plus elapsed monotonic time. Wall
	 * clock alone let a clock step backwards extend a
	 * Proven verdict (and PCM forwarding) by the step size,
	 * and a step forwards could not be distinguished from
	 * a genuinely old snapshot. */
	private suppressionAnchor: {readonly ageAtReceiptMs: number; readonly monoAtReceiptMs: number} | null =
		null;
	/** Main-owned not-evaluated deadline tracker: observes
	 * every stored suppression state so continuity does not
	 * depend on a renderer surface being open. */
	private readonly notEvaluatedTracker = createShareProofNotEvaluatedTracker();
	private wantedSnapshotSeq = 0;
	/** The single wanted snapshot (main owner): designated +
	 * enabled + live send surface. No profile yet = unknown,
	 * never idle. Seq increments per snapshot so duplicate
	 * polls cannot re-apply transitions in either tracker. */
	/** The one wanted definition (designated + enabled + live
	 * send surface; no profile = unknown, never idle). Every
	 * main-side wanted read goes through here: placeholder
	 * synthesis used to re-derive it from activity flags, so
	 * a lagging activity report split the placeholder from
	 * the snapshot the renderer consumes. */
	/** Main wanted = the CAPTURE-NEED definition (intent &&
	 * !screen-direct), equal to the engine's
	 * audioShareEngineCaptureNeeded. It is NOT the engine
	 * intent definition (audioShareEngineWantedIntent),
	 * which keeps a screen-suppressed share wanted. */
	private computeShareMainWanted(): boolean | null {
		const settings = this.profile?.settings;
		return settings == null
			? null
			: settings.audioShareEnabled === true &&
					settings.audioShareOutput != null &&
					// Screen-direct wins (one direct track);
					// wanted without this sat not-evaluated
					// and expired.
					this.activity.screenShareAudioDirect !== true &&
					(this.activity.inCall ||
						this.activity.liveSharing ||
						this.activity.discordSending);
	}
	private nextWantedSnapshot(): ShareProofWantedSnapshot {
		this.wantedSnapshotSeq += 1;
		const wanted = this.computeShareMainWanted();
		return {
			wanted,
			generation: this.engineGeneration,
			seq: this.wantedSnapshotSeq,
			receivedMonoMs: performance.now(),
		};
	}
	private observeWantedSnapshot(): void {
		const snapshot = this.nextWantedSnapshot();
		this.notEvaluatedTracker.observe(this.suppression, snapshot.receivedMonoMs, snapshot);
	}
	private setSuppression(
		state: StudioSuppressionState | null,
		monoAgeAtReceiptMs?: number | null,
	): void {
		this.suppression = state;
		this.suppressionAnchor =
			state == null
				? null
				: {
						// Monotonic-measured age when the report
						// carried the engine mono stamp; the wall
						// difference is only the older-engine /
						// main-synthesized-state fallback (synthesized
						// states stamp atMs=now, so age zero either way).
						ageAtReceiptMs:
							monoAgeAtReceiptMs != null
								? Math.max(0, monoAgeAtReceiptMs)
								: Math.max(0, Date.now() - state.atMs),
						monoAtReceiptMs: performance.now(),
					};
		const wantedSnapshot = this.nextWantedSnapshot();
		this.notEvaluatedTracker.observe(state, wantedSnapshot.receivedMonoMs, wantedSnapshot);
	}
	private lastLatencyLogAtMs = 0;
	/** Measured engine->main PCM inter-arrival gaps per bus. */
	private lastPcmAtByBus = new Map<number, number>();
	private pcmGapMaxMsByBus = new Map<number, number>();
	private lastError: string | null = null;
	/** Source/slot that raised lastError, so its recovery event
	 * (capture-recovered / plugin-loaded / editor-opened) clears
	 * the warning instead of leaving it displayed forever. */
	private lastErrorSource: string | null = null;
	private fixedInputError: string | null = null;
	private restartCount = 0;
	private restartBudgetRetries = 0;
	private droppedPcmFrames = 0;
	/** Bus-1 frames dropped in main's parser (non-stereo,
	 * duplicate/out-of-order seq): share drops were counted,
	 * Master drops were silent, so engine-emitted vs
	 * renderer-received could not be reconciled. */
	private masterPcmDroppedFrames = 0;
	/** Bus-253 counterpart of masterPcmDroppedFrames. */
	private discordMasterPcmDroppedFrames = 0;
	private pcmCorruptHeaderResyncs = 0;
	private pcmResyncDiscardedBytes = 0;
	private pcmUnknownBusFrames = 0;
	private pcmCallbackExceptions = 0;

	private profile: StudioProfile | null = null;
	private activity: ActivityState = IDLE_ACTIVITY;
	/** True while activity demands the engine (call/live/Discord). */
	private desiredRunning = false;
	private intentionalStop = false;
	/** Child already sent `shutdown` but not yet exited (stopping race). */
	private stoppingChild: ChildProcessWithoutNullStreams | null = null;
	/** Explicit teardown (app quit): never respawn, even for editors. */
	private teardownRequested = false;
	private shutdownTimer: NodeJS.Timeout | null = null;
	private restartTimer: NodeJS.Timeout | null = null;
	private stableTimer: NodeJS.Timeout | null = null;
	private killTimer: NodeJS.Timeout | null = null;
	private startupTimer: NodeJS.Timeout | null = null;
	private pcmWatchdogTimer: NodeJS.Timeout | null = null;
	private lastPcmAtMs = 0;
	/** Why the watchdog/startup timer killed the child, for status. */
	private killReason: string | null = null;
	/** Editor hold deadline; idle shutdown must not kill open editors. */
	private editorHoldUntilMs = 0;
	/** Editors confirmed open: they hold the engine indefinitely. */
	private openEditorSlotIds = new Set<string>();
	/** Editor opens queued for the next engine process (stopping/restart). */
	private pendingEditorSlotIds = new Set<string>();
	/** Per-slot editor-open deadline timers (see EDITOR_OPEN_TIMEOUT_MS). */
	private editorOpenTimers = new Map<string, NodeJS.Timeout>();
	/**
	 * Slots whose editor-open attempt timed out while creation
	 * may still be running in the engine. They hold the engine
	 * (a late editor-opened / editor-failed / editor-closed or
	 * an explicit close releases the hold) so an idle shutdown
	 * never kills a vendor authorization popup mid-wait.
	 */
	private timedOutEditorSlotIds = new Set<string>();
	private readonly startupTimeoutMs: number;
	private readonly pcmWatchdogMs: number;
	private readonly powerGraceMs: number;
	private readonly editorOpenTimeoutMs: number;
	private readonly restartMaxDelayMs: number;

	private stderrBuffer = '';
	private pcmBuffer: Buffer = Buffer.alloc(0);
	private lastSeqByBus = new Map<number, number>();
	private lastConfigureJson: string | null = null;
	/**
	 * Identity of the profile object last sent as configure (+ tier
	 * override at the time). Profiles are immutable snapshots (every
	 * save replaces the object), so the same reference can never need
	 * a re-send — this skips stringifying the whole profile (plugin
	 * state included) on every activity report / save echo.
	 */
	private lastConfigureProfile: StudioProfile | null = null;
	private lastConfigureTier: QualityTier | null = null;
	/** Monotonic configure sequence, separate from the persisted
	 * profile revision: deferred drag edits configure before the
	 * disk write bumps revision, and the engine graph plan keys
	 * on this sequence so drags are audible immediately. */
	private configureSequence = 0;
	private lastConfigureFingerprint: string | null = null;
	/** Crash-suspect tracking for this engine process. */
	private loadedSlotIds = new Set<string>();
	private loadingSlotIds = new Set<string>();
	private editorOpeningSlotIds = new Set<string>();
	private failedSlotIds = new Set<string>();
	private slotFaultReasons = new Map<string, string>();
	private diagBySlotId = new Map<string, {loaded: boolean; bypassed: boolean; failed: boolean}>();
	/** Repeated unknown crashes isolate suspects at runtime. */
	private unknownCrashCount = 0;
	private isolatedSlotIds = new Set<string>();
	private isolationVersion = 0;
	private lastConfigureIsolationVersion = -1;
	/** Async spawn failure (ENOENT/EACCES) for the current child. */
	private spawnFailed = false;
	/** Auto-degraded tier from main-process pressure sampling. */
	private tierOverride: QualityTier | null = null;
	/** Runtime machine detection (main process); never persisted. */
	private machineSpec: MachineSpec | null = null;
	/** Gate ack: monotonic seq stamped on each activity send;
	 * the engine echoes it in activity-ack after applying. */
	private gateSeqCounter = 0;
	private lastSentGateSeq = 0;
	private lastEngineGateAck: (StudioGateValues & {gateSeq: number; atMs: number}) | null = null;
	private gateAckWaiters = new Set<() => void>();
	/** Screen suppression ack: main seq assigned by the
	 * StudioIpc lease owner per accepted screen report; the
	 * engine echoes it with the applied tuple. */
	private screenReportSeq = 0;
	private lastEngineScreenAck:
		| (StudioScreenValues & {seq: number; atMs: number})
		| null = null;
	private screenAckWaiters = new Set<() => void>();
	private screenAckCounters = {attempts: 0, successes: 0, failures: 0, engineStopped: 0, staleEngineAcks: 0};
	/** Ack failure latch (sole owner): OR-ed into
	 * masterSendBlocked so an unacknowledged gate change
	 * fails closed in the engine until recovery is proven
	 * by an ack of the unblocked desired gate. */
	private gateAckFailed = false;
	private gateAckLastError: string | null = null;
	private gateAckCounters = {
		attempts: 0,
		successes: 0,
		failures: 0,
		engineStopped: 0,
		recoveries: 0,
		superseded: 0,
		provisionalRollbacks: 0,
		staleEngineAcks: 0,
		gateSeqRegressions: 0,
		coalescedReports: 0,
		deadlineExpirations: 0,
		proofDiscards: 0,
		spawnFailures: 0,
		spawnRetries: 0,
	};
	/** Engine process generation (spawn/exit bump it). Gate
	 * acks and share-proof verdicts are valid only for the
	 * generation that produced them. */
	private engineGeneration = 0;
	/** Main-owned Master gate epoch for PCM stamps. */
	private readonly masterGateEpochTracker = new MasterGateEpochTracker();
	/** Anchored gate-proof epoch deadline: the FIRST unproven
	 * report sets it; churn (identical or alternating gate
	 * reports) joins the epoch and can never extend it, so a
	 * dead engine latches fail-closed by this deadline instead
	 * of being deferred forever by report churn. Cleared on
	 * proven ack / stopped-engine acceptance / latch expiry
	 * (the next bounded recovery attempt opens a new epoch). */
	private gateProofEpochDeadlineMs: number | null = null;
	/** Pending gate proof for coalescing identical reports. */
	private pendingGateWait: {
		readonly key: string;
		readonly promise: Promise<StudioGateAckResult>;
	} | null = null;
	/** Cumulative share-proof counters across engine
	 * generations: native counters reset per process, so main
	 * (the external owner) keeps offsets and never lets the
	 * published counters go backwards or vanish on exit. */
	private shareProofCounterBase = {evaluations: 0, blocked: 0, resumed: 0, stale: 0, spawnAttempts: 0, spawnFailures: 0, spawnKindUnresolved: 0, spawnThreadNotStarted: 0, spawnThreadFinished: 0, wasapiOpenFailures: 0, wasapiOpenTargetIdentity: 0, wasapiOpenDeviceResolve: 0, wasapiOpenClientActivate: 0, wasapiOpenMixFormat: 0, wasapiOpenStreamInitialize: 0, wasapiOpenCaptureService: 0, wasapiOpenStreamStart: 0, discarded: 0, proofStops: 0, episode: 0};
	/** Which proof counters any accepted report has actually
	 * carried: a never-reported counter is unknown (undefined),
	 * never a fabricated measured 0. Once seen, the cumulative
	 * value is retained across reports/generations as evidence. */
	private shareProofCounterSeen = {evaluations: false, blocked: false, resumed: false, stale: false, spawnAttempts: false, spawnFailures: false, spawnKindUnresolved: false, spawnThreadNotStarted: false, spawnThreadFinished: false, wasapiOpenFailures: false, wasapiOpenTargetIdentity: false, wasapiOpenDeviceResolve: false, wasapiOpenClientActivate: false, wasapiOpenMixFormat: false, wasapiOpenStreamInitialize: false, wasapiOpenCaptureService: false, wasapiOpenStreamStart: false, discarded: false, proofStops: false, episode: false};
	private shareProofCounterRaw = {evaluations: 0, blocked: 0, resumed: 0, stale: 0, spawnAttempts: 0, spawnFailures: 0, spawnKindUnresolved: 0, spawnThreadNotStarted: 0, spawnThreadFinished: 0, wasapiOpenFailures: 0, wasapiOpenTargetIdentity: 0, wasapiOpenDeviceResolve: 0, wasapiOpenClientActivate: 0, wasapiOpenMixFormat: 0, wasapiOpenStreamInitialize: 0, wasapiOpenCaptureService: 0, wasapiOpenStreamStart: 0, discarded: 0, proofStops: 0, episode: 0};
	/** Cumulative suppression episode counters (started /
	 * released / unproven), same main-owned offset scheme. */
	private suppressionCounterBase = {started: 0, released: 0, unproven: 0, overlapStarted: 0, overlapReleased: 0};
	private suppressionCounterRaw = {started: 0, released: 0, unproven: 0, overlapStarted: 0, overlapReleased: 0};
	private suppressionCounterSeen = {started: false, released: false, unproven: false, overlapStarted: false, overlapReleased: false};
	/** Last accepted engine suppression report sequence in the
	 * current engine generation; regressing reports are stale
	 * evidence and are discarded whole, counted here. */
	private lastSuppressionReportSeq: number | null = null;
	/** Highest report seq seen (accepted or discarded) in
	 * this engine generation. The engine increments seq on
	 * every state/diagnostics emission and the pipe delivers
	 * them in order, so an accepted seq must be exactly the
	 * next one: a forward jump means reports were lost (or
	 * the seq was fabricated, poisoning every later real
	 * report into regression-discard until restart). A gap
	 * report is discarded whole and resyncs this tracker,
	 * so the next consecutive report recovers. */
	private lastSuppressionSeenSeq: number | null = null;
	/** Last accepted suppression generation in the current
	 * engine generation; a regressing generation is stale
	 * evidence even when its seq happens to be newer. */
	private lastSuppressionGeneration: number | null = null;
	/** Last accepted separation-proof generation in the current
	 * engine generation; a regressing proof generation is a
	 * superseded verdict and is discarded whole. */
	private lastShareProofGeneration: number | null = null;
	/** Raw effective-verdict episode of the current engine
	 * process: bus-2/252 PCM stamps must equal it (under a
	 * fresh Proven tuple) to forward. Reset per generation. */
	private lastShareProofEpisodeRaw: number | null = null;
	/** Emission stamp of the last accepted report in this
	 * engine generation; a newer seq carrying an older stamp
	 * is contradictory ordering (queued/duplicated evidence),
	 * discarded as stale so freshness never moves backwards
	 * onto an older tuple. */
	private lastSuppressionEmittedAtMs: number | null = null;
	/** Monotonic entrance state (current engine generation):
	 * last accepted engine-mono stamp, the smallest
	 * receipt-minus-emission offset seen (pipe transit
	 * calibration: a queued snapshot's offset exceeds it by
	 * exactly its queue delay), the proof-evaluation anchor on
	 * the mono timeline, and the last accepted report's
	 * mono-measured age at receipt for setSuppression. The
	 * first report of a generation calibrates transit as zero
	 * (its true transit is unmeasurable cross-process; stated
	 * limit, bounded by spawn-to-first-report pipe time). */
	private lastSuppressionEmittedMonoMs: number | null = null;
	private suppressionMonoMinOffsetMs: number | null = null;
	private lastShareProofEvalAnchorMonoMs: number | null = null;
	private lastAcceptedSuppressionAgeAtReceiptMs: number | null = null;
	/** Material fingerprint + proof code of the last accepted
	 * report: a duplicate seq carrying different content is
	 * not a replay but contradictory evidence under the same
	 * sequence number, and a proof-code change without an
	 * episode advance is a verdict flip the episode stamp
	 * cannot distinguish for in-flight PCM. */
	private lastSuppressionReportFingerprint: string | null = null;
	private lastShareProofCode: string | null = null;
	/** Verdict / capture liveness of the last accepted
	 * report: transition counter relations (a verdict flip
	 * must move its named counter) are checked against
	 * these, not only within the arriving tuple. */
	private lastSuppressionVerdict: string | null = null;
	private lastOverlapExcluded: boolean | null = null;
	private lastShareCaptureLive: boolean | null = null;
	private lastShareCaptureStopping: boolean | null = null;
	/** Proof-stop / reaped counters at the last accepted
	 * diagnostics snapshot: each proof-loss stop increments
	 * both in the same reap, so between diagnostics the
	 * proof-stop delta cannot exceed the reaped delta. The
	 * within-tuple subset check alone let proofStops jump
	 * into slack an earlier mic reap had left in reaped,
	 * fabricating join-proven stops no reap produced. */
	private lastDiagProofStops: number | null = null;
	private lastDiagRetiringReaped: number | null = null;
	/** Pending-age anchors (pending age minus monotonic
	 * receipt time) for the oldest retiring stop and the
	 * share stop, fixed while no join is reaped: a pending
	 * stop only gets older, so its anchor must not move
	 * forward (a younger pending age with the reaped
	 * counter unmoved resets the unproven-stop deadline
	 * evidence). A reaped join may surface the next-oldest
	 * stop, which re-anchors; 500 ms covers pipe-queue
	 * jitter between diagnostics receipts. */
	private lastDiagRetiringPendingAnchorMs: number | null = null;
	private lastDiagSharePendingAnchorMs: number | null = null;
	/** Evaluation-instant anchor (emission stamp minus proof
	 * age) of the last accepted report, fixed while the
	 * evaluations counter does not move: without a new
	 * evaluation the age is measured from the same instant,
	 * so the anchor must not drift forward (see the
	 * transition relations in acceptSuppressionReport). */
	private lastShareProofEvalAnchorMs: number | null = null;
	private suppressionStaleReportsDiscarded = 0;
	private suppressionIncompleteReportsDiscarded = 0;
	/** .94 lockout: every discard names its clause here.
	 * Consecutive discards of complete, seq-advancing reports
	 * re-baseline the continuity anchors (never the proof:
	 * the resync report itself stays discarded and share
	 * stays fail-closed until a later report passes every
	 * clause against the new anchor). Without this, one
	 * unfunded transition (generation advance with verdict
	 * already None in the engine, so discarded never moved)
	 * discarded every later report forever: hopPeaks, send
	 * diagnostics and proof evaluations froze in main while
	 * the engine ran, and bus-252 Master audio was dropped
	 * whole as unproven. */
	private suppressionDiscardReasonCounts: Record<string, number> = {};
	private suppressionDiscardLastReason: string | null = null;
	private suppressionDiscardLastAtMs: number | null = null;
	private suppressionConsecutiveDiscards = 0;
	private suppressionAnchorResyncEvents = 0;
	private suppressionAnchorResyncLastAtMs: number | null = null;
	/** Last diagFresh send-diag fold (wall display + mono age). */
	private sendDiagFoldAtMs: number | null = null;
	private sendDiagFoldMonoMs: number | null = null;
	/** Last latency-diagnostics seq whose DIAGNOSTIC fields
	 * (hopPeaks / capture frames / send diag) were folded.
	 * Diagnostics fold on seq advance alone, independent of
	 * suppression acceptance, so a proof lockout can never
	 * freeze capture/send evidence again. */
	private lastDiagFoldSeq: number | null = null;
	/** Proof episode main has ACCEPTED as Proven (null =
	 * none). Reported to the engine on the activity wire:
	 * while it does not match the engine's current episode,
	 * Discord PCM is Master-only bus 253, so a share-proof
	 * lockout stops only the share component, never Master
	 * (.94: bus-252 mix dropped whole, Master with it). */
	private mainProofEpisode: number | null = null;
	/** Contradictory send-gate reports discarded whole
	 * (main-owned, cumulative across engine generations) +
	 * last named rejection. A gate contradiction is counted
	 * here in addition to the incomplete-report counter, so
	 * the reason a share fell to the false side is named,
	 * never a silent discard. */
	private audioShareSendGateRejectedEvents = 0;
	private audioShareSendGateLastRejection: string | null = null;
	/** Cumulative retiring-capture reaped (join-proven) count:
	 * the native counter resets per engine process, so main
	 * folds it like the proof counters; publishing the raw
	 * per-process value made stop evidence go backwards (or
	 * vanish with the diagnostics snapshot) on every restart. */
	private retiringReapedBase = 0;
	private retiringReapedRaw = 0;
	private retiringReapedSeen = false;
	private shareDirectPcmDroppedEvents = 0;
	private audioShareLastError: string | null = null;
	private audioShareLastErrorStage: string | null = null;
	private audioShareLastErrorOpenStage: string | null = null;
	private audioShareLastErrorCode: string | null = null;
	private audioShareErrorEvents = 0;
	private discordSharePcmDroppedEvents = 0;
	private staleEnginePcmChunksDropped = 0;
	/** Spawn-failure retry backoff count (separate from the
	 * crash restart budget: no plug-in ran, so recovery must
	 * not stop while the engine is wanted). */
	private spawnRetryCount = 0;
	/** Phase-2 lift in progress, owned by the single active
	 * gate wait. The wire block is lifted to obtain proof,
	 * but every snapshot still reports failed until the
	 * unblocked ack lands; rollback re-latches. */
	private gateAckProvisionalLift = false;
	/** Main-owned monotonic gate-wait token: the ONLY report
	 * ordering. Renderer gateSeq restarts on page reload and
	 * differs per window, so it can never order reports. */
	private gateWaitCounter = 0;
	private latestGateWaitToken = 0;
	private maxRendererGateSeq = 0;
	/** Serializes gate waits: one active wait owns the latch
	 * and any provisional lift; queued waits are superseded
	 * by newer tokens and never flip the latch. */
	private gateAckQueue: Promise<unknown> = Promise.resolve();
	private gateAckRecoveryInFlight = false;
	private gateAckWaitsInFlight = 0;
	private gateAckRecoveryAtMs = 0;
	private readonly gateAckRecoveryTimeoutMs: number;

	/** Apply runtime machine detection and reconfigure if caps move. */
	public setMachineSpec(spec: MachineSpec | null): void {
		const same =
			(this.machineSpec == null && spec == null) ||
			(this.machineSpec != null && spec != null &&
				this.machineSpec.cores === spec.cores &&
				this.machineSpec.totalRamGB === spec.totalRamGB &&
				this.machineSpec.gpuName === spec.gpuName &&
				this.machineSpec.hwEncoder === spec.hwEncoder);
		if (same) return;
		this.machineSpec = spec;
		this.lastConfigureProfile = null;
		if (this.child != null) this.sendConfigure();
	}

	/** Apply an auto-degraded tier (meter throttling) and reconfigure. */
	public setTierOverride(tier: QualityTier | null): void {
		if (tier === this.tierOverride) return;
		this.tierOverride = tier;
		if (this.child != null) this.sendConfigure();
	}

	public getFixedInputError(): string | null {
		return this.fixedInputError;
	}

	public getTierOverride(): QualityTier | null {
		return this.tierOverride;
	}
	private lastActivityJson: string | null = null;

	public constructor(callbacks: StudioEngineCallbacks = {}, options: StudioEngineOptions = {}) {
		this.callbacks = callbacks;
		this.startupTimeoutMs = options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS;
		this.pcmWatchdogMs = options.pcmWatchdogMs ?? PCM_WATCHDOG_MS;
		this.powerGraceMs = options.powerGraceMs ?? 10000;
		this.editorOpenTimeoutMs = options.editorOpenTimeoutMs ?? EDITOR_OPEN_TIMEOUT_MS;
		this.gateAckRecoveryTimeoutMs = options.gateAckRecoveryTimeoutMs ?? 2_000;
		this.restartMaxDelayMs = options.restartMaxDelayMs ?? RESTART_MAX_DELAY_MS;
	}

	/** Activity, an open editor, or a queued editor all demand the engine. */
	private wantsEngine(): boolean {
		return (
			!this.teardownRequested &&
			(this.desiredRunning ||
				this.openEditorSlotIds.size > 0 ||
				this.pendingEditorSlotIds.size > 0 ||
				this.timedOutEditorSlotIds.size > 0)
		);
	}

	private audioDestinationLive(): boolean {
		return (
			this.activity.inCall ||
			this.activity.liveSharing ||
			this.activity.discordSending ||
			this.activity.micTestMonitor === true
		);
	}

	/** Latest engine suppression / separation-proof state,
	 * with snapshot age/staleness computed at read time so a
	 * hung engine's last verdict cannot read as current proof. */
	public getSuppressionState(): StudioSuppressionState | null {
		// Wanted is read from the current profile/activity,
		// not only from the last report/activity transition:
		// a settings save or surface change that reached
		// main without an engine report must move the single
		// snapshot (and the deadline) at read time instead
		// of serving the previous wanted until the next
		// report. Observe only on a category change so the
		// PCM gate's per-frame reads do not churn seq.
		const wantedNow = this.computeShareMainWanted();
		const wantedStateNow =
			wantedNow === true ? 'wanted' : wantedNow === false ? 'idle' : 'unknown';
		if (this.notEvaluatedTracker.snapshot(performance.now()).wantedState !== wantedStateNow) {
			this.observeWantedSnapshot();
		}
		// Effective read time from the monotonic anchor, so
		// wall-clock steps neither extend nor shorten proof.
		const effectiveNowMs =
			this.suppression != null && this.suppressionAnchor != null
				? this.suppression.atMs +
					this.suppressionAnchor.ageAtReceiptMs +
					Math.max(0, performance.now() - this.suppressionAnchor.monoAtReceiptMs)
				: Date.now();
		return withSuppressionFreshness(
			this.suppression,
			effectiveNowMs,
			this.suppressionStaleReportsDiscarded,
			{
				incompleteReportsDiscarded: this.suppressionIncompleteReportsDiscarded,
				discardReasonCounts: {...this.suppressionDiscardReasonCounts},
				discardLastReason: this.suppressionDiscardLastReason,
				discardLastAtMs: this.suppressionDiscardLastAtMs,
				consecutiveDiscards: this.suppressionConsecutiveDiscards,
				anchorResyncEvents: this.suppressionAnchorResyncEvents,
				anchorResyncLastAtMs: this.suppressionAnchorResyncLastAtMs,
				sendGateRejectedEvents: this.audioShareSendGateRejectedEvents,
				sendGateLastRejection: this.audioShareSendGateLastRejection,
				shareDirectPcmDroppedEvents: this.shareDirectPcmDroppedEvents,
				audioShareLastError: this.audioShareLastError,
				audioShareLastErrorStage: this.audioShareLastErrorStage,
				audioShareLastErrorOpenStage: this.audioShareLastErrorOpenStage,
				audioShareLastErrorCode: this.audioShareLastErrorCode,
				audioShareErrorEvents: this.audioShareErrorEvents,
				discordSharePcmDroppedEvents: this.discordSharePcmDroppedEvents,
				staleEnginePcmChunksDropped: this.staleEnginePcmChunksDropped,
				// Same monotonic effective clock as the
				// suppression freshness above: wall-clock steps
				// must neither extend nor pre-expire the
				// not-evaluated deadline.
				notEvaluated: this.notEvaluatedTracker.snapshot(performance.now()),
			},
		);
	}

	/** Latest 1 Hz latency/retiring diagnostics snapshot. */
	public getLatencyDiagnostics(): StudioEngineLatencyDiagnostics | null {
		const diag = this.latencyDiagnostics;
		if (diag == null) return null;
		// Read-time freshness window (06 re-audit): the
		// windowed Bus recent peak (and its window length)
		// expire past SUPPRESSION_FRESH_MS without a fresh
		// fold instead of reading as current forever;
		// cumulative fallback frames / gains stay as evidence
		// beside the explicit age + stale flag.
		const ageMs =
			this.sendDiagFoldMonoMs == null
				? null
				: Math.max(0, performance.now() - this.sendDiagFoldMonoMs);
		const stale = ageMs == null || ageMs > SUPPRESSION_FRESH_MS;
		return {
			...diag,
			sendDiagAgeMs: ageMs == null ? null : Math.round(ageMs),
			sendDiagStale: stale,
			...(stale
				? {fixedSendRecentPeakDb: undefined, fixedSendRecentWindowMs: undefined, additionalSendRecentPeakDb: undefined, additionalSendRecentWindowMs: undefined}
				: {}),
		};
	}

	/** Cheap liveness for activity re-drive decisions (no
	 * binary locate / status assembly on the 1 s recovery path). */
	public isRunning(): boolean {
		return this.child != null;
	}

	/** Bus-1 parser drops (hop evidence for pcmRouting). */
	public getMasterPcmDroppedFrames(): number {
		return this.masterPcmDroppedFrames;
	}

	/** Bus-253 parser drops (hop evidence, like bus 1). */
	public getDiscordMasterPcmDroppedFrames(): number {
		return this.discordMasterPcmDroppedFrames;
	}

	/** Parser corruption/consumer counters (hop evidence for
	 * pcmRouting; same values status reports). */
	public getPcmParserCounters(): {
		pcmCorruptHeaderResyncs: number;
		pcmResyncDiscardedBytes: number;
		pcmUnknownBusFrames: number;
		pcmCallbackExceptions: number;
	} {
		return {
			pcmCorruptHeaderResyncs: this.pcmCorruptHeaderResyncs,
			pcmResyncDiscardedBytes: this.pcmResyncDiscardedBytes,
			pcmUnknownBusFrames: this.pcmUnknownBusFrames,
			pcmCallbackExceptions: this.pcmCallbackExceptions,
		};
	}

	/** Count one parser drop under its bus's named counter;
	 * every live bus has one, so no drop is silent. */
	private countPcmParserDrop(bus: number): void {
		if (bus === PCM_BUS_MASTER) this.masterPcmDroppedFrames += 1;
		else if (bus === PCM_BUS_SHARE_DIRECT) this.shareDirectPcmDroppedEvents += 1;
		else if (bus === PCM_BUS_DISCORD_WITH_SHARE) this.discordSharePcmDroppedEvents += 1;
		else if (bus === PCM_BUS_DISCORD) this.discordMasterPcmDroppedFrames += 1;
	}

	public getStatus(): StudioEngineStatus {
		const binaryPath = this.child != null ? this.binaryPath : locateStudioEngineBinary();
		return {
			running: this.child != null,
			ready: this.ready,
			binaryPath,
			version: this.version,
			platform: this.platform,
			levels: this.levels,
			silenceWarning: this.silenceWarnings.values().next().value ?? null,
			silenceWarnings: [...this.silenceWarnings.values()],
			slotFaults: [
				...[...this.slotFaultReasons].map(([slotId, reason]) => ({slotId, reason})),
				...[...this.isolatedSlotIds]
					.filter((slotId) => !this.slotFaultReasons.has(slotId))
					.map((slotId) => ({slotId, reason: CRASH_ISOLATION_REASON})),
			],
			loadingSlotIds: [...this.loadingSlotIds],
			latency: this.latency,
			latencyDiagnostics: this.getLatencyDiagnostics(),
			suppression: this.getSuppressionState(),
			lastError: binaryPath == null ? (this.lastError ?? ENGINE_NOT_FOUND_ERROR) : this.lastError,
			fixedInputError: this.fixedInputError,
			restartCount: this.restartCount,
			restartBudgetRetries: this.restartBudgetRetries,
			droppedPcmFrames: this.droppedPcmFrames,
			discordMasterPcmDroppedFrames: this.discordMasterPcmDroppedFrames,
			...this.getPcmParserCounters(),
			activity: this.activity,
			monitorMode: this.activity.studioUiVisible && !this.activity.inCall && !this.activity.liveSharing && !this.activity.discordSending,
			desiredRunning: this.desiredRunning,
			isolatedSlotIds: [...this.isolatedSlotIds],
			gateAck: this.getGateAckSnapshot(),
			engineGeneration: this.engineGeneration,
			spawnFailures: this.gateAckCounters.spawnFailures,
			spawnRetries: this.gateAckCounters.spawnRetries,
			stdinBackpressure: this.stdinWriter.snapshot(),
			stopReason:
				this.child != null
					? null
					: binaryPath == null
						? (this.lastError ?? ENGINE_NOT_FOUND_ERROR)
						: this.wantsEngine()
							? (this.lastError ?? '起動待ち（再起動バックオフ中、または起動失敗）')
							: isDiscordVoiceSendGateOpen() ? '通話・共有・Discord送信・スタジオUI表示のいずれも無いため停止中' : '通話・共有・スタジオUI表示のいずれも無いため停止中',
		};
	}

	/**
	 * Activity integration: activation spawns immediately; going idle
	 * sends the activity update (engine stops capture / unloads plugins)
	 * and shuts the process down after the profile grace period.
	 */
	public setActivity(activityInput: ActivityState, profile: StudioProfile, forceRedrive = false): void {
		// Gate < 4: Discord voice send is not wired, so a stale
		// bot state / direct IPC report must
		// not start Discord sending or hold the engine for it.
		const activity: ActivityState = isDiscordVoiceSendGateOpen()
			? activityInput
			: {...activityInput, discordSending: false};
		const activityChanged = JSON.stringify(activity) !== JSON.stringify(this.activity);
		if (activityChanged) {
			logger.info('Studio engine activity', {activity});
		}
		// Duplicate report (same flags, same immutable profile) while
		// the engine is running: configure/activity would both dedupe
		// downstream, but only after stringifying the whole profile.
		// Surfaces re-report on visibility/poll echoes, so skip here.
		// A stopped/stopping engine never takes this path — spawn and
		// restart logic below must still run for it.
		if (
			!forceRedrive &&
			!activityChanged &&
			profile === this.profile &&
			this.child != null &&
			this.stoppingChild !== this.child
		) {
			if (activity.metersVisible !== true) this.levels = null;
			return;
		}
		this.activity = activity;
		// No stale level snapshot may resurface on resume.
		if (activity.metersVisible !== true) this.levels = null;
		this.profile = profile;
		// Wanted transitions (live surface on/off) reach the
		// not-evaluated owner even with no engine report yet.
		this.observeWantedSnapshot();
		const active = activity.inCall || activity.liveSharing || activity.discordSending || activity.studioUiVisible || activity.micTestMonitor === true; // monitor mode
		if (active) {
			const wasDesired = this.desiredRunning;
			this.desiredRunning = true;
			this.teardownRequested = false;
			this.clearShutdownTimer();
			// PCM watchdog grace starts at activation, not at the
			// last frame of a previous call.
			if (!wasDesired) this.lastPcmAtMs = Date.now();
			if (this.child == null) {
				// Budget resets only on idle->active; repeated reports
				// during a crash loop must not defeat backoff/limit.
				if (!wasDesired) this.restartCount = 0;
				// No budget stop here either: an activity report
				// while wanted with no child and no pending
				// restart timer is a recovery drive (renderer
				// self-recovery re-report), not crash churn —
				// the timer/backoff paths own churn bounding.
				if (this.restartTimer == null) this.spawnEngine();
			} else if (this.stoppingChild === this.child) {
				// Re-activated while the old process is shutting
				// down: configure/activity sent to it would be lost
				// with the process. handleExit respawns immediately
				// (wantsEngine) and the new process gets the latest
				// profile/activity on spawn.
			} else {
				this.sendConfigure();
				// Forced re-drive resends activity even when the
				// JSON dedupe matches: the engine's applied
				// activity is the suspect hop (PCM absent in a
				// live call), not the renderer's intent.
				if (forceRedrive) this.lastActivityJson = null;
				this.sendActivity();
			}
			return;
		}
		this.desiredRunning = false;
		if (this.child != null && this.stoppingChild !== this.child) {
			this.sendActivity();
			// An open editor holds the engine indefinitely; the
			// editor-closed event schedules the idle shutdown.
			if (
				this.openEditorSlotIds.size === 0 &&
				this.pendingEditorSlotIds.size === 0 &&
				this.timedOutEditorSlotIds.size === 0
			) {
				const holdRemaining = Math.max(0, this.editorHoldUntilMs - Date.now());
				this.scheduleShutdown(Math.max(0, this.powerGraceMs, holdRemaining));
			}
		}
	}

	/**
	 * Adopt a profile as the restart configure source without
	 * sending configure (plug-in state capture: the running
	 * engine already holds the live state, and reconfiguring
	 * would only rebuild the graph plan; a restart must still
	 * restore the captured state).
	 */
	public adoptProfile(profile: StudioProfile): void {
		this.profile = profile;
		this.observeWantedSnapshot();
	}

	/** Profile saved: reconfigure a running engine; never spawn just for a save. */
	public configure(profile: StudioProfile): void {
		const previousAlwaysOnTop = this.profile?.settings.pluginEditorAlwaysOnTop === true;
		this.profile = profile;
		this.observeWantedSnapshot();
		if (this.child != null && this.stoppingChild !== this.child) {
			this.sendConfigure();
			// The always-on-top checkbox must reach already-open
			// editor popups, not only the next open (Windows
			// topmost / Linux EWMH _NET_WM_STATE_ABOVE alike).
			const alwaysOnTop = profile.settings.pluginEditorAlwaysOnTop === true;
			if (alwaysOnTop !== previousAlwaysOnTop) {
				this.setEditorAlwaysOnTop(alwaysOnTop);
			}
		} else if (this.child == null && this.wantsEngine() && this.restartTimer == null) {
			// A save is user intervention: an exhausted restart budget
			// must not lock the engine dead while activity stays on.
			if (this.restartCount >= MAX_RESTARTS) this.restartCount = 0;
			// During restart backoff a save must not respawn immediately
			// (crash-loop); the pending restart picks up this profile.
			// An exhausted restart budget is not reset by saving either.
			this.spawnEngine();
		}
	}

	/**
	 * Open a plugin editor. Spawns the engine if needed (holding it for at
	 * least EDITOR_HOLD_MIN_MS while otherwise idle) and queues commands
	 * on stdin in order: configure, activity, open-editor.
	 */
	public openEditor(slotId: string, profile?: StudioProfile): {ok: boolean; error: string | null} {
		if (!isPluginGateOpen()) {
			// Plugin invocation is Gate 3: hidden UI must not be
			// reachable through stale state or direct IPC, and
			// must not spawn/hold the engine before Gate 3.
			return {ok: false, error: 'プラグイン呼び出しは現在の門では表示されていません。'};
		}
		if (profile != null) this.profile = profile;
		// Built-in inserts are edited in the app UI; they have no editor window.
		// Only displayed chains (fixed/additional/Bus in the
		// runtime projection) are editor-reachable: preserved
		// Master inserts and hidden extra tracks stay saved but
		// cannot be invoked while they are not displayed.
		const visibleProfile =
			this.profile != null ? projectRuntimeProfile(this.profile) : null;
		const slot =
			visibleProfile != null
				? allInsertSlots(visibleProfile).find((candidate) => candidate.id === slotId)
				: undefined;
		if (slot == null) {
			const known =
				visibleProfile != null
					? allInsertSlots(visibleProfile).map((candidate) => candidate.id)
					: [];
			logger.warn('Studio plugin editor requested for unknown slot', {slotId, knownSlotIds: known});
			return {ok: false, error: `スロット ${slotId} が現在のプロファイルにありません（既知スロット: ${known.length > 0 ? known.join(', ') : 'なし'}）。ミキサーを開き直して再保存してから開いてください。`};
		}
		logger.info('Studio plugin editor requested', {slotId, name: builtinPluginDisplayName(slot.builtinKind) ?? slot.name, path: slot.path, classId: slot.classId, enabled: slot.enabled, bypassed: slot.bypassed});
		if (isBuiltinSlot(slot)) {
			return {
				ok: false,
				error: `${builtinPluginDisplayName(slot.builtinKind)}には外部エディタがありません。アプリ内で編集してください。`,
			};
		}
		if (slot != null && !slot.enabled) {
			return {
				ok: false,
				error: 'このスロットは無効化（アンロード）されています。再有効化してからエディタを開いてください。',
			};
		}
		// Explicit editor open is a user retry: a blacklist entry must
		// never block it (StudioIpc clears the entry + reconfigures
		// before this call; a stale entry here is ignored for the
		// editor path and the engine loads the slot on demand).
		this.teardownRequested = false;
		if (this.isolatedSlotIds.delete(slotId)) this.isolationVersion += 1;
		this.editorHoldUntilMs = Date.now() + EDITOR_HOLD_MIN_MS;
		// Pending until editor-opened/editor-failed: if this process
		// dies (or is already stopping) the request is replayed on
		// the next one instead of being silently lost.
		this.pendingEditorSlotIds.add(slotId);
		this.clearShutdownTimer();
		if (this.child != null && this.stoppingChild === this.child) {
			// Stopping race: the shutdown command is already sent and
			// cannot be unsent. Queue the open; handleExit respawns
			// immediately because an editor is pending.
			return {ok: true, error: null};
		}
		if (this.child == null) {
			if (this.restartTimer != null) {
				// Restart backoff: queue, the restart replays it.
				return {ok: true, error: null};
			}
			this.restartCount = 0;
			if (!this.spawnEngine()) {
				this.pendingEditorSlotIds.delete(slotId);
				return {ok: false, error: this.lastError ?? ENGINE_NOT_FOUND_ERROR};
			}
			// spawnEngine replayed the pending open-editor.
			return {ok: true, error: null};
		}
		// A running engine may hold stale config (just-inserted slot,
		// coalesced save): configure/activity first, dedupe makes it
		// cheap when nothing changed.
		this.sendConfigure();
		this.sendActivity();
		this.sendOpenEditor(slotId);
		return {ok: true, error: null};
	}
	/** Close one editor popup; other popups stay open. */
	public closeEditor(slotId: string): {ok: boolean; error: string | null} {
		this.pendingEditorSlotIds.delete(slotId);
		this.clearEditorOpenTimer(slotId);
		this.timedOutEditorSlotIds.delete(slotId);
		if (this.child == null) {
			this.openEditorSlotIds.delete(slotId);
			return {ok: true, error: null};
		}
		// The open set is cleared by the editor-closed event, so a
		// plugin that ignores the close keeps holding the engine
		// exactly as long as its window is actually open.
		this.send({type: 'close-editor', slotId}, 'editor', slotId);
		return {ok: true, error: null};
	}

	private sendOpenEditor(slotId: string, restartDeadline = false): void {
		const position = this.profile?.settings.pluginEditorPositions?.[slotId];
		this.send({
			type: 'open-editor',
			slotId,
			alwaysOnTop: this.profile?.settings.pluginEditorAlwaysOnTop === true,
			...(position != null ? {x: position.x, y: position.y} : {}),
		}, 'editor', slotId);
		// Arm from the request as a backstop (a wedged engine
		// that never starts creation still faults by deadline),
		// unless the slot is already known to be loading: the
		// load phase owns its own deadline and the creation
		// deadline re-arms at plugin-loaded / editor-opening.
		// The backstop budget is startup + creation, not the
		// creation budget alone: until the first breadcrumb
		// (plugin-loading / editor-opening) the request may
		// still be queued behind engine spawn, and measuring
		// creation from the click would fault a slow load
		// before its loading signal can disarm the deadline
		// (Windows spawn through the test .cmd wrapper made
		// exactly that race fire). editor-opening re-arms
		// with the creation budget alone.
		if (!this.loadingSlotIds.has(slotId)) {
			this.armEditorOpenDeadline(
				slotId,
				restartDeadline,
				this.startupTimeoutMs + this.editorOpenTimeoutMs,
			);
		}
	}

	/**
	 * Arm the editor-creation deadline. The request send arms
	 * it as a backstop; editor-opening (creation actually
	 * starting, after any plug-in load) re-arms it so the
	 * 30 s measures creation, not load. A repeat click while
	 * creation is in flight does not extend it (native
	 * coalesces the retry); a replay on a fresh engine
	 * process restarts it. Queued requests
	 * (stopping/restart backoff) arm only when actually sent.
	 */
	private armEditorOpenDeadline(
		slotId: string,
		restart: boolean,
		budgetMs: number = this.editorOpenTimeoutMs,
	): void {
		if (this.editorOpenTimers.has(slotId) && !restart) return;
		this.clearEditorOpenTimer(slotId);
		const timer = setTimeout(() => {
			this.editorOpenTimers.delete(slotId);
			if (!this.pendingEditorSlotIds.has(slotId)) return;
			// Named failure through the same event path as a
			// native editor-failed: status, mixer ! badge and
			// pending/opening state all update, and the user
			// can retry. Creation may still complete late
			// (authorization popup); editor-opened recovers.
			this.applyEngineEvent({
				type: 'editor-failed',
				slotId,
				stage: 'editor-open-timeout',
				message:
					`editor failed (stage=editor-open-timeout): エディタ作成が` +
					`${Math.round(budgetMs / 1000)}秒以内に完了しませんでした。` +
					'認証ポップアップ待ちの場合は完了後に開きます。' +
					'音声・通話は継続しています。作成が終わればもう一度開けます。',
			});
		}, budgetMs);
		timer.unref?.();
		this.editorOpenTimers.set(slotId, timer);
	}

	private clearEditorOpenTimer(slotId: string): void {
		const timer = this.editorOpenTimers.get(slotId);
		if (timer != null) clearTimeout(timer);
		this.editorOpenTimers.delete(slotId);
	}

	private clearAllEditorOpenDeadlines(): void {
		for (const timer of this.editorOpenTimers.values()) clearTimeout(timer);
		this.editorOpenTimers.clear();
		this.timedOutEditorSlotIds.clear();
	}
	/** Apply always-on-top to all open popups immediately. */
	public setEditorAlwaysOnTop(alwaysOnTop: boolean): void {
		this.send({type: 'editor-always-on-top', alwaysOnTop}, 'editor-always-on-top');
	}
	public ping(): void {
		this.send({type: 'ping'}, 'ping');
	}

	/** Immediate stop (app quit / explicit teardown). No restart, no blacklist. */
	public shutdownNow(): void {
		this.desiredRunning = false;
		this.teardownRequested = true;
		this.openEditorSlotIds.clear();
		this.pendingEditorSlotIds.clear();
		this.clearAllEditorOpenDeadlines();
		this.clearShutdownTimer();
		this.clearRestartTimer();
		this.stopChild();
	}

	private scheduleShutdown(delayMs: number): void {
		this.clearShutdownTimer();
		this.shutdownTimer = setTimeout(() => {
			this.shutdownTimer = null;
			// Re-check at fire time: an editor opened (or queued)
			// after this timer was armed holds the engine, however
			// long it stays open. editor-closed reschedules.
			if (!this.wantsEngine()) this.stopChild();
		}, delayMs);
		this.shutdownTimer.unref?.();
	}

	private clearShutdownTimer(): void {
		if (this.shutdownTimer != null) clearTimeout(this.shutdownTimer);
		this.shutdownTimer = null;
	}

	private clearRestartTimer(): void {
		if (this.restartTimer != null) clearTimeout(this.restartTimer);
		this.restartTimer = null;
	}

	private send(command: Record<string, unknown>, kind: StudioEngineStdinKind, editorSlotId?: string): boolean {
		return this.sendRaw(JSON.stringify(command), kind, editorSlotId);
	}

	/** Offer an already-serialized command line (configure/activity
	 * dedupe on the JSON, so serializing twice was pure waste) to
	 * the bounded stdin writer: written now, or held as the latest
	 * pending intent while the engine is not reading. True means
	 * written-or-held, so dedupe state may be recorded; a rejected
	 * command stays retryable. See StudioEngineStdin for the
	 * per-kind coalescing and flush-order contract. */
	private sendRaw(json: string, kind: StudioEngineStdinKind, editorSlotId?: string): boolean {
		const child = this.child;
		if (child == null || child.stdin.destroyed || !child.stdin.writable) return false;
		return this.stdinWriter.offer(kind, json, editorSlotId);
	}

	private sendConfigure(): void {
		if (this.profile == null) return;
		if (
			this.child != null &&
			this.profile === this.lastConfigureProfile &&
			this.tierOverride === this.lastConfigureTier &&
			this.isolationVersion === this.lastConfigureIsolationVersion
		) {
			return;
		}
		// ownProcessId: engine excludes Fluxer's own process tree
		// from process-loopback capture (echo prevention).
		// Low-spec real application: the engine receives the
		// tier-capped meter fps and the resolved effective tier
		// (auto-degradation included), never the raw user value
		// alone. The stored profile is not mutated. Runtime
		// isolation (repeated unknown crashes) faults suspect
		// slots via runtime-only blacklist keys in this copy:
		// their track is silent, never dry-passed, and the
		// saved profile/blacklist stay untouched.
		const hooks = lowSpecHooks(this.profile.settings, this.tierOverride ?? undefined, this.machineSpec);
		// Only the current gate's wired surface reaches the
		// engine; saved later-gate assignments stay in the
		// profile but cannot sound while hidden (Gate 3:
		// minimal fixed/additional/Bus chains -> Master OUT +
		// direct audio share; Master inserts never routed).
		const runtimeProfile = projectRuntimeProfile(this.profile);
		const profileForEngine = {
			...runtimeProfile,
			ownProcessId: process.pid,
			vst3Blacklist: runtimeIsolationBlacklist(runtimeProfile, this.isolatedSlotIds),
			settings: {
				...runtimeProfile.settings,
				meterFps: hooks.meterFps,
				effectiveQualityTier: hooks.effectiveTier,
			},
		};
		// Fingerprint = the configure content without the
		// sequence. A changed fingerprint (drag tick, flush,
		// isolation change) bumps the monotonic sequence, so the
		// engine graph plan rebuilds even while the persisted
		// revision is unchanged during deferPersist.
		const fingerprint = JSON.stringify(profileForEngine);
		if (fingerprint === this.lastConfigureFingerprint && this.lastConfigureJson != null) {
			this.lastConfigureProfile = this.profile;
			this.lastConfigureTier = this.tierOverride;
			this.lastConfigureIsolationVersion = this.isolationVersion;
			return;
		}
		this.configureSequence += 1;
		const json = JSON.stringify({
			type: 'configure',
			configureSequence: this.configureSequence,
			profile: profileForEngine,
		});
		// Only remember it once written-or-held by the stdin
		// writer: a rejected command (engine dying/gone) must not
		// dedupe the retry on the next process/report. A held
		// configure is the latest intent and flushes on drain;
		// exit resets this dedupe before the respawn re-send.
		if (this.sendRaw(json, 'configure')) {
			this.lastConfigureJson = json;
			this.lastConfigureFingerprint = fingerprint;
			this.lastConfigureProfile = this.profile;
			this.lastConfigureTier = this.tierOverride;
			this.lastConfigureIsolationVersion = this.isolationVersion;
		}
	}

	/** Effective Master gate right now, noted into the PCM
	 * gate epoch. Same OR as sendActivity PLUS the
	 * provisional gate-ack lift: the lift unblocks the wire
	 * only to obtain proof and every snapshot still reports
	 * failed, so frames parsed during it must stamp closed
	 * in the latched epoch. Stamping them open fed unproven
	 * samples and spent the epoch change before the ack,
	 * leaving no ring flush when proof actually landed. */
	private noteMasterGateEpoch(): {gateEpoch: number; gateOpen: boolean} {
		return this.masterGateEpochTracker.note({
			voiceSendMuted: this.activity.voiceSendMuted === true,
			pushToTalkGated: this.activity.pushToTalkGated === true,
			masterSendBlocked:
				this.activity.masterSendBlocked === true ||
				this.fixedInputError != null ||
				this.gateAckFailed ||
				this.gateAckProvisionalLift,
		});
	}

	private sendActivity(): void {
		// Fixed-input capture failure is a Master no-send
		// condition owned here in main: OR it into the
		// renderer-reported block so a live Discord send
		// (mode screen open or closed) stops its Master OUT
		// portion instead of continuing from the other
		// strips, and resumes on capture recovery. The
		// designated-output direct share is added after the
		// Master gate in the engine and is not gated. The
		// gate-ack failure latch ORs in the same way: an
		// unacknowledged mute/PTT/block change fails closed.
		const effective: ActivityState = {
			...this.activity,
			masterSendBlocked:
				this.activity.masterSendBlocked === true ||
				this.fixedInputError != null ||
				this.gateAckFailed,
		};
		// Gate epoch moves with the effective tuple even if
		// no PCM frame is in flight to observe it.
		this.noteMasterGateEpoch();
		const baseJson = JSON.stringify({
			type: 'activity',
			screenSeq: this.screenReportSeq,
			...effective,
			mainShareProofEpisode: this.mainProofEpisode,
		});
		if (baseJson === this.lastActivityJson) return;
		this.gateSeqCounter += 1;
		const gateSeq = this.gateSeqCounter;
		const json = JSON.stringify({
			type: 'activity',
			gateSeq,
			screenSeq: this.screenReportSeq,
			...effective,
			mainShareProofEpisode: this.mainProofEpisode,
		});
		if (this.sendRaw(json, 'activity')) {
			this.lastActivityJson = baseJson;
			this.lastSentGateSeq = gateSeq;
		}
	}

	/** Owner snapshot: the only latch state anyone may read. */
	public getGateAckSnapshot(): StudioGateAckSnapshot {
		return {
			failed: this.gateAckFailed || this.gateAckProvisionalLift,
			desired: {
				voiceSendMuted: this.activity.voiceSendMuted === true,
				pushToTalkGated: this.activity.pushToTalkGated === true,
				masterSendBlocked: this.activity.masterSendBlocked === true,
				playbackRoute: this.activity.playbackRoute ?? 'unknown',
			},
			lastEngineAckAtMs: this.lastEngineGateAck?.atMs ?? null,
			lastEngineAck:
				this.lastEngineGateAck == null
					? null
					: {
							voiceSendMuted: this.lastEngineGateAck.voiceSendMuted,
							pushToTalkGated: this.lastEngineGateAck.pushToTalkGated,
							masterSendBlocked: this.lastEngineGateAck.masterSendBlocked,
							playbackRoute: this.lastEngineGateAck.playbackRoute,
						},
			lastError: this.gateAckLastError,
			counters: {...this.gateAckCounters},
			engineGeneration: this.engineGeneration,
		};
	}

	private notifyGateAckChange(): void {
		try {
			this.callbacks.onGateAckChange?.(this.getGateAckSnapshot());
		} catch {
			// A listener fault must not break gate proof.
		}
	}

	private gateAckResult(
		ok: boolean,
		engineAcked: boolean,
		error: string | null,
		superseded = false,
	): StudioGateAckResult {
		return {
			ok,
			engineAcked,
			error,
			failed: this.gateAckFailed || this.gateAckProvisionalLift,
			superseded,
			counters: {...this.gateAckCounters},
		};
	}

	private wakeGateAckWaiters(): void {
		for (const waiter of [...this.gateAckWaiters]) waiter();
	}

	/** Stamp the main screen-report seq and put the current
	 * activity (with the seq) on the wire even when the
	 * tuple itself is unchanged (periodic lease re-report
	 * must re-prove engine application). */
	public noteScreenReportSeq(seq: number): void {
		if (seq > this.screenReportSeq) this.screenReportSeq = seq;
		this.sendActivity();
	}

	public getScreenAckCounters(): StudioScreenAckCounters {
		return {...this.screenAckCounters};
	}

	/**
	 * Deadline-bound wait for the engine to ack applying a
	 * screen suppression tuple under the main seq. Publish
	 * of a direct track is withheld until this resolves ok;
	 * expiry is a named failure with a counter, never a
	 * silent proceed.
	 */
	public async waitForScreenAck(
		desired: StudioScreenValues,
		seq: number,
		timeoutMs: number,
	): Promise<StudioScreenAckResult> {
		this.screenAckCounters.attempts += 1;
		const result = (
			ok: boolean,
			engineAcked: boolean,
			error: string | null,
			echo: StudioScreenValues | null,
		): StudioScreenAckResult => ({
			ok,
			engineAcked,
			error,
			seq,
			echo,
			counters: {...this.screenAckCounters},
		});
		if (this.child == null || this.stoppingChild === this.child) {
			// No engine, no Master audio: the stored tuple
			// ships on spawn before any PCM.
			this.screenAckCounters.engineStopped += 1;
			return result(true, false, null, desired);
		}
		this.sendActivity();
		const deadline = Date.now() + Math.max(0, timeoutMs);
		for (;;) {
			const ack = this.lastEngineScreenAck;
			if (
				ack != null &&
				ack.seq >= seq &&
				ack.liveSharing === desired.liveSharing &&
				ack.screenShareAudioDirect === desired.screenShareAudioDirect &&
				screenIdentityEchoMatches(
					desired.screenShareAudioOutput,
					ack.screenShareAudioOutput,
				)
			) {
				this.screenAckCounters.successes += 1;
				return result(true, true, null, {
					liveSharing: ack.liveSharing,
					screenShareAudioDirect: ack.screenShareAudioDirect,
					screenShareAudioOutput: ack.screenShareAudioOutput,
				});
			}
			const remaining = deadline - Date.now();
			if (remaining <= 0) {
				this.screenAckCounters.failures += 1;
				return result(false, false, 'screen-suppression-ack-timeout', null);
			}
			if (this.child == null || this.stoppingChild === this.child) {
				this.screenAckCounters.engineStopped += 1;
				return result(true, false, null, desired);
			}
			await new Promise<void>((resolve) => {
				const timer = setTimeout(() => {
					this.screenAckWaiters.delete(onAck);
					resolve();
				}, Math.min(remaining, 250));
				const onAck = () => {
					clearTimeout(timer);
					this.screenAckWaiters.delete(onAck);
					resolve();
				};
				this.screenAckWaiters.add(onAck);
			});
		}
	}

	/** Roll back an unproven provisional lift (active wait
	 * only, under the queue): re-latch fail-closed and put
	 * the block back on the wire. Snapshot failed was true
	 * throughout the lift, so no mirror transition is owed. */
	private rollbackProvisionalLift(): void {
		if (!this.gateAckProvisionalLift) return;
		this.gateAckProvisionalLift = false;
		this.gateAckFailed = true;
		this.gateAckCounters.provisionalRollbacks += 1;
		this.sendActivity();
	}

	/** Effective engine block for a desired gate. The latch is
	 * one OR term owned here; fixed-input failure is another. */
	private effectiveMasterSendBlocked(desired: StudioGateValues, includeLatch: boolean): boolean {
		return (
			desired.masterSendBlocked ||
			this.fixedInputError != null ||
			(includeLatch && this.gateAckFailed)
		);
	}

	/** Engine ack proves the effective gate only on an exact
	 * echo: mute/PTT identical, block identical to the effective block, and playbackRoute identical (separation-proof owner input; an ack without the route echo proves nothing about it). Block identical to the
	 * effective block that was on the wire. A blocked ack
	 * never proves an unblocked desired gate (false recovery). */
	private engineGateAckMatches(desired: StudioGateValues, includeLatch: boolean): boolean {
		const ack = this.lastEngineGateAck;
		if (ack == null || ack.gateSeq < this.lastSentGateSeq) return false;
		return (
			ack.voiceSendMuted === desired.voiceSendMuted &&
			ack.pushToTalkGated === desired.pushToTalkGated &&
			ack.masterSendBlocked === this.effectiveMasterSendBlocked(desired, includeLatch) &&
			ack.playbackRoute === (desired.playbackRoute ?? 'unknown')
		);
	}

	private waitGateAckWake(remainingMs: number): Promise<void> {
		return new Promise<void>((resolve) => {
			const timer = setTimeout(() => {
				this.gateAckWaiters.delete(onAck);
				resolve();
			}, remainingMs);
			const onAck = (): void => {
				clearTimeout(timer);
				this.gateAckWaiters.delete(onAck);
				resolve();
			};
			this.gateAckWaiters.add(onAck);
		});
	}

	/**
	 * Wait until the native engine acks applying the desired
	 * gate (deadline-bounded), as the latch's sole owner.
	 *
	 * Engine stopped: no Master audio exists and the stored
	 * gate ships on spawn before PCM, so an unlatched gate is
	 * accepted without an engine ack — but a set latch is NOT
	 * cleared by the stop (that was false recovery: the next
	 * spawn shipped the latch block while the renderer
	 * claimed acked). It stays failed/explicit until spawn +
	 * ack proves recovery here and broadcasts the snapshot.
	 *
	 * Latched recovery is two-phase within the deadline: an
	 * ack of the blocked effective gate proves the engine is
	 * responsive with mute/PTT applied, then the latch is
	 * provisionally lifted, the unblocked desired gate is
	 * sent, and only its ack counts as recovery. Timeout in
	 * either phase (re-)latches fail-closed. A superseded
	 * attempt never flips the latch; a provisional lift is
	 * rolled back before returning.
	 */
	public async waitForGateAck(
		desiredInput: StudioGateValues,
		timeoutMs = 2_000,
		isLatest: () => boolean = () => true,
		rendererGateSeq?: unknown,
	): Promise<StudioGateAckResult> {
		const desired: StudioGateValues = {
			...desiredInput,
			playbackRoute: desiredInput.playbackRoute ?? this.activity.playbackRoute ?? 'unknown',
		};
		this.gateAckCounters.attempts += 1;
		// Identical-report churn joins the pending proof: it
		// must neither supersede the active wait nor reset
		// the proof deadline (a flapping reporter could
		// otherwise defer the fail-closed latch forever
		// against a dead engine).
		const pendingKey = JSON.stringify(desired);
		if (this.pendingGateWait?.key === pendingKey) {
			this.gateAckCounters.coalescedReports += 1;
			return this.pendingGateWait.promise;
		}
		this.gateAckWaitsInFlight += 1;
		// Main-owned generation token. A renderer gateSeq that
		// regressed (reload/second window/missing) is counted
		// as evidence but never orders or wedges reports: this
		// token, assigned in arrival order here, is the order.
		const token = ++this.gateWaitCounter;
		this.latestGateWaitToken = token;
		if (typeof rendererGateSeq === 'number' && Number.isFinite(rendererGateSeq)) {
			if (rendererGateSeq < this.maxRendererGateSeq) {
				this.gateAckCounters.gateSeqRegressions += 1;
			} else {
				this.maxRendererGateSeq = rendererGateSeq;
			}
		}
		// Wake the active wait at once: if this report
		// supersedes it, it rolls back any provisional lift
		// and frees the queue instead of holding the latch
		// (lifted) until its deadline.
		this.wakeGateAckWaiters();
		// Anchored proof epoch: alternating churn supersedes
		// individual waits, but the epoch deadline set by the
		// first unproven report bounds them all. Only a proven
		// ack (or the latch expiring, after which recovery is
		// throttled) opens a new epoch.
		const nowMs = Date.now();
		if (this.gateProofEpochDeadlineMs == null || this.gateProofEpochDeadlineMs <= nowMs) {
			this.gateProofEpochDeadlineMs = nowMs + timeoutMs;
		}
		const deadlineMs = Math.min(nowMs + timeoutMs, this.gateProofEpochDeadlineMs);
		const run = this.gateAckQueue.then(() =>
			this.waitForGateAckOnce(
				desired,
				timeoutMs,
				deadlineMs,
				() => token === this.latestGateWaitToken && isLatest(),
			),
		);
		// Keep the queue alive across a faulting wait; the
		// caller still receives that wait's own rejection.
		this.gateAckQueue = run.catch(() => undefined);
		this.pendingGateWait = {key: pendingKey, promise: run};
		try {
			return await run;
		} finally {
			if (this.pendingGateWait?.promise === run) this.pendingGateWait = null;
			this.gateAckWaitsInFlight -= 1;
		}
	}

	private async waitForGateAckOnce(
		desired: StudioGateValues,
		timeoutMs: number,
		deadlineMs: number,
		isLatest: () => boolean,
	): Promise<StudioGateAckResult> {
		if (!isLatest()) {
			this.gateAckCounters.superseded += 1;
			return this.gateAckResult(false, false, 'superseded by a newer gate report', true);
		}
		if (this.child == null || this.stoppingChild === this.child) {
			if (!this.gateAckFailed && !this.gateAckProvisionalLift) {
				this.gateProofEpochDeadlineMs = null;
			}
			this.gateAckCounters.engineStopped += 1;
			return this.gateAckFailed || this.gateAckProvisionalLift
				? this.gateAckResult(false, false, this.gateAckLastError)
				: this.gateAckResult(true, false, null);
		}
		// Make sure the latest activity (with this gate) is on
		// the wire before waiting; dedupe makes this free when
		// setActivity already sent it.
		this.sendActivity();
		let provisionalLift = false;
		for (;;) {
			if (!isLatest()) {
				// A newer gate report superseded this one: its
				// outcome owns the latch, never this stale wait.
				// Roll the lift back BEFORE the newer wait runs
				// (queue), so it can never clobber a recovery the
				// newer wait already proved.
				if (provisionalLift) this.rollbackProvisionalLift();
				this.gateAckCounters.superseded += 1;
				return this.gateAckResult(false, false, 'superseded by a newer gate report', true);
			}
			if (!provisionalLift && this.engineGateAckMatches(desired, true)) {
				if (!this.gateAckFailed) {
					this.gateAckCounters.successes += 1;
					this.gateAckLastError = null;
					this.gateProofEpochDeadlineMs = null;
					return this.gateAckResult(true, true, null);
				}
				if (
					this.effectiveMasterSendBlocked(desired, false) ===
					this.effectiveMasterSendBlocked(desired, true)
				) {
					// Desired/fixed-input block already equals the
					// acked block: clearing the latch changes
					// nothing on the wire, so this ack is proof.
					this.gateAckFailed = false;
					this.gateAckCounters.successes += 1;
					this.gateAckCounters.recoveries += 1;
					this.gateAckLastError = null;
					this.gateProofEpochDeadlineMs = null;
					this.notifyGateAckChange();
					return this.gateAckResult(true, true, null);
				}
				// Phase 2: lift provisionally (mirror still shows
				// failed), send the unblocked desired gate, and
				// require its own ack before claiming recovery.
				provisionalLift = true;
				this.gateAckProvisionalLift = true;
				this.gateAckFailed = false;
				this.sendActivity();
			} else if (provisionalLift && this.engineGateAckMatches(desired, false)) {
				this.gateAckProvisionalLift = false;
				this.gateAckCounters.successes += 1;
				this.gateAckCounters.recoveries += 1;
				this.gateAckLastError = null;
				this.gateProofEpochDeadlineMs = null;
				this.notifyGateAckChange();
				return this.gateAckResult(true, true, null);
			}
			if (this.child == null) {
				if (provisionalLift) {
					this.gateAckLastError =
						'音声エンジンがゲート回復確認中に停止しました。無送信にしています。';
					this.rollbackProvisionalLift();
				}
				this.gateAckCounters.engineStopped += 1;
				return this.gateAckFailed
					? this.gateAckResult(false, false, this.gateAckLastError)
					: this.gateAckResult(true, false, null);
			}
			const remainingMs = deadlineMs - Date.now();
			if (remainingMs <= 0) break;
			await this.waitGateAckWake(remainingMs);
		}
		if (!isLatest()) {
			if (provisionalLift) this.rollbackProvisionalLift();
			this.gateAckCounters.superseded += 1;
			return this.gateAckResult(false, false, 'superseded by a newer gate report', true);
		}
		const wasFailed = this.gateAckFailed || provisionalLift;
		if (provisionalLift) this.rollbackProvisionalLift();
		this.gateAckFailed = true;
		this.gateAckCounters.failures += 1;
		this.gateAckCounters.deadlineExpirations += 1;
		this.gateProofEpochDeadlineMs = null;
		this.gateAckLastError = `gate-ack-deadline-expired: 音声エンジンがミュート／PTTゲートと再生経路（${desired.playbackRoute}）の適用を確認しませんでした（証明期限${timeoutMs}ms）。無送信にしています。`;
		this.sendActivity();
		if (!wasFailed) this.notifyGateAckChange();
		logger.warn('Studio engine gate ack timed out; Master portion fail-closed', {
			desired,
			counters: {...this.gateAckCounters},
		});
		return this.gateAckResult(false, false, this.gateAckLastError);
	}

	/**
	 * Owner self-recovery: an engine activity-ack while
	 * latched (e.g. first ack after a respawn that shipped
	 * the latch block) re-proves the stored desired gate
	 * here, without needing a renderer gate report — a
	 * reloaded renderer or a stopped-then-respawned engine
	 * cannot fix the call into no-send. Throttled; the
	 * two-phase proof in waitForGateAck decides the outcome
	 * and broadcasts it to the renderer mirror.
	 */
	private recoverGateAckLatch(): void {
		if (!this.gateAckFailed || this.gateAckProvisionalLift || this.gateAckRecoveryInFlight || this.gateAckWaitsInFlight > 0) return;
		const nowMs = Date.now();
		if (nowMs - this.gateAckRecoveryAtMs < 5_000) return;
		this.gateAckRecoveryAtMs = nowMs;
		this.gateAckRecoveryInFlight = true;
		const desired: StudioGateValues = {
			voiceSendMuted: this.activity.voiceSendMuted === true,
			pushToTalkGated: this.activity.pushToTalkGated === true,
			masterSendBlocked: this.activity.masterSendBlocked === true,
			playbackRoute: this.activity.playbackRoute ?? 'unknown',
		};
		void this.waitForGateAck(desired, this.gateAckRecoveryTimeoutMs)
			.catch(() => undefined)
			.finally(() => {
				this.gateAckRecoveryInFlight = false;
			});
	}

	/** Cumulative share-proof counters: native counters reset
	 * per process; a raw value behind the last seen raw means
	 * a new generation, so the previous raw folds into the
	 * main-owned base. Published counters never go backwards
	 * and never vanish on engine exit. */
	/** Raw spawn-classification + WASAPI-open counters from
	 * one engine report, keyed for cumulativeShareProofCounters
	 * (classification sums to spawn failures and open stages
	 * sum to the open total in the raw tuple, and folding
	 * every part keeps both sums cumulative too). */
	private shareSpawnOpenCounterRaw(report: {
		readonly audioShareSpawnKindUnresolved?: number;
		readonly audioShareSpawnThreadNotStarted?: number;
		readonly audioShareSpawnThreadFinished?: number;
		readonly audioShareWasapiOpenFailures?: number;
		readonly audioShareWasapiOpenTargetIdentity?: number;
		readonly audioShareWasapiOpenDeviceResolve?: number;
		readonly audioShareWasapiOpenClientActivate?: number;
		readonly audioShareWasapiOpenMixFormat?: number;
		readonly audioShareWasapiOpenStreamInitialize?: number;
		readonly audioShareWasapiOpenCaptureService?: number;
		readonly audioShareWasapiOpenStreamStart?: number;
	}): Record<string, number | undefined> {
		return {
			spawnKindUnresolved: report.audioShareSpawnKindUnresolved,
			spawnThreadNotStarted: report.audioShareSpawnThreadNotStarted,
			spawnThreadFinished: report.audioShareSpawnThreadFinished,
			wasapiOpenFailures: report.audioShareWasapiOpenFailures,
			wasapiOpenTargetIdentity: report.audioShareWasapiOpenTargetIdentity,
			wasapiOpenDeviceResolve: report.audioShareWasapiOpenDeviceResolve,
			wasapiOpenClientActivate: report.audioShareWasapiOpenClientActivate,
			wasapiOpenMixFormat: report.audioShareWasapiOpenMixFormat,
			wasapiOpenStreamInitialize: report.audioShareWasapiOpenStreamInitialize,
			wasapiOpenCaptureService: report.audioShareWasapiOpenCaptureService,
			wasapiOpenStreamStart: report.audioShareWasapiOpenStreamStart,
		};
	}

	/** Cumulative spawn-classification + open fields for a
	 * stored snapshot; last reason/stage/code are retained
	 * evidence (a fresh engine generation reporting empty
	 * must not erase the previous generation's last failure
	 * while its counters remain in the cumulative totals). */
	private shareSpawnOpenCounterFields(
		counters: Readonly<Record<string, number | undefined>>,
		last: {
			readonly audioShareSpawnLastFailureReason?: string;
			readonly audioShareWasapiOpenLastStage?: string;
			readonly audioShareWasapiOpenLastErrorCode?: string;
		},
	): Record<string, number | string | undefined> {
		return {
			audioShareSpawnKindUnresolved: counters.spawnKindUnresolved,
			audioShareSpawnThreadNotStarted: counters.spawnThreadNotStarted,
			audioShareSpawnThreadFinished: counters.spawnThreadFinished,
			audioShareSpawnLastFailureReason: last.audioShareSpawnLastFailureReason,
			audioShareWasapiOpenFailures: counters.wasapiOpenFailures,
			audioShareWasapiOpenTargetIdentity: counters.wasapiOpenTargetIdentity,
			audioShareWasapiOpenDeviceResolve: counters.wasapiOpenDeviceResolve,
			audioShareWasapiOpenClientActivate: counters.wasapiOpenClientActivate,
			audioShareWasapiOpenMixFormat: counters.wasapiOpenMixFormat,
			audioShareWasapiOpenStreamInitialize: counters.wasapiOpenStreamInitialize,
			audioShareWasapiOpenCaptureService: counters.wasapiOpenCaptureService,
			audioShareWasapiOpenStreamStart: counters.wasapiOpenStreamStart,
			audioShareWasapiOpenLastStage: last.audioShareWasapiOpenLastStage,
			audioShareWasapiOpenLastErrorCode: last.audioShareWasapiOpenLastErrorCode,
		};
	}

	private shareSpawnOpenLast(
		report: {
			readonly audioShareSpawnLastFailureReason?: string;
			readonly audioShareWasapiOpenLastStage?: string;
			readonly audioShareWasapiOpenLastErrorCode?: string;
		},
		previous: {
			readonly audioShareSpawnLastFailureReason?: string;
			readonly audioShareWasapiOpenLastStage?: string;
			readonly audioShareWasapiOpenLastErrorCode?: string;
		} | null | undefined,
	): {
		audioShareSpawnLastFailureReason?: string;
		audioShareWasapiOpenLastStage?: string;
		audioShareWasapiOpenLastErrorCode?: string;
	} {
		return {
			audioShareSpawnLastFailureReason:
				report.audioShareSpawnLastFailureReason ||
				previous?.audioShareSpawnLastFailureReason,
			...(report.audioShareWasapiOpenLastStage
				? {
						audioShareWasapiOpenLastStage: report.audioShareWasapiOpenLastStage,
						audioShareWasapiOpenLastErrorCode:
							report.audioShareWasapiOpenLastErrorCode ?? '',
					}
				: {
						audioShareWasapiOpenLastStage: previous?.audioShareWasapiOpenLastStage,
						audioShareWasapiOpenLastErrorCode:
							previous?.audioShareWasapiOpenLastErrorCode,
					}),
		};
	}

	private cumulativeShareProofCounters(raw: {
		evaluations?: number;
		blocked?: number;
		resumed?: number;
		stale?: number;
		spawnAttempts?: number;
		spawnFailures?: number;
		spawnKindUnresolved?: number;
		spawnThreadNotStarted?: number;
		spawnThreadFinished?: number;
		wasapiOpenFailures?: number;
		wasapiOpenTargetIdentity?: number;
		wasapiOpenDeviceResolve?: number;
		wasapiOpenClientActivate?: number;
		wasapiOpenMixFormat?: number;
		wasapiOpenStreamInitialize?: number;
		wasapiOpenCaptureService?: number;
		wasapiOpenStreamStart?: number;
		discarded?: number;
		proofStops?: number;
		episode?: number;
	}): {evaluations: number | undefined; blocked: number | undefined; resumed: number | undefined; stale: number | undefined; spawnAttempts: number | undefined; spawnFailures: number | undefined; spawnKindUnresolved: number | undefined; spawnThreadNotStarted: number | undefined; spawnThreadFinished: number | undefined; wasapiOpenFailures: number | undefined; wasapiOpenTargetIdentity: number | undefined; wasapiOpenDeviceResolve: number | undefined; wasapiOpenClientActivate: number | undefined; wasapiOpenMixFormat: number | undefined; wasapiOpenStreamInitialize: number | undefined; wasapiOpenCaptureService: number | undefined; wasapiOpenStreamStart: number | undefined; discarded: number | undefined; proofStops: number | undefined; episode: number | undefined} {
		type Key = keyof typeof this.shareProofCounterRaw;
		const fold = (key: Key, value: number | undefined): number | undefined => {
			if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
				this.shareProofCounterSeen[key] = true;
				// Regression within one engine generation is
				// discarded whole by acceptSuppressionReport
				// before folding; generation resets are folded
				// into the base by discardEngineProof. Never
				// fold a regression here (that double-counted).
				this.shareProofCounterRaw[key] = Math.max(this.shareProofCounterRaw[key], value);
			}
			return this.shareProofCounterSeen[key]
				? this.shareProofCounterBase[key] + this.shareProofCounterRaw[key]
				: undefined;
		};
		return {
			evaluations: fold('evaluations', raw.evaluations),
			blocked: fold('blocked', raw.blocked),
			resumed: fold('resumed', raw.resumed),
			stale: fold('stale', raw.stale),
			spawnAttempts: fold('spawnAttempts', raw.spawnAttempts),
			spawnFailures: fold('spawnFailures', raw.spawnFailures),
			spawnKindUnresolved: fold('spawnKindUnresolved', raw.spawnKindUnresolved),
			spawnThreadNotStarted: fold('spawnThreadNotStarted', raw.spawnThreadNotStarted),
			spawnThreadFinished: fold('spawnThreadFinished', raw.spawnThreadFinished),
			wasapiOpenFailures: fold('wasapiOpenFailures', raw.wasapiOpenFailures),
			wasapiOpenTargetIdentity: fold('wasapiOpenTargetIdentity', raw.wasapiOpenTargetIdentity),
			wasapiOpenDeviceResolve: fold('wasapiOpenDeviceResolve', raw.wasapiOpenDeviceResolve),
			wasapiOpenClientActivate: fold('wasapiOpenClientActivate', raw.wasapiOpenClientActivate),
			wasapiOpenMixFormat: fold('wasapiOpenMixFormat', raw.wasapiOpenMixFormat),
			wasapiOpenStreamInitialize: fold('wasapiOpenStreamInitialize', raw.wasapiOpenStreamInitialize),
			wasapiOpenCaptureService: fold('wasapiOpenCaptureService', raw.wasapiOpenCaptureService),
			wasapiOpenStreamStart: fold('wasapiOpenStreamStart', raw.wasapiOpenStreamStart),
			discarded: fold('discarded', raw.discarded),
			proofStops: fold('proofStops', raw.proofStops),
			episode: fold('episode', raw.episode),
		};
	}

	private cumulativeSuppressionCounters(raw: {
		started?: number;
		released?: number;
		unproven?: number;
		overlapStarted?: number;
		overlapReleased?: number;
	}): {
		started: number | undefined;
		released: number | undefined;
		unproven: number | undefined;
		overlapStarted: number | undefined;
		overlapReleased: number | undefined;
	} {
		type Key = keyof typeof this.suppressionCounterRaw;
		const fold = (key: Key, value: number | undefined): number | undefined => {
			if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
				this.suppressionCounterSeen[key] = true;
				this.suppressionCounterRaw[key] = Math.max(this.suppressionCounterRaw[key], value);
			}
			// Never-reported is unknown, never a fabricated 0.
			return this.suppressionCounterSeen[key]
				? this.suppressionCounterBase[key] + this.suppressionCounterRaw[key]
				: undefined;
		};
		return {
			started: fold('started', raw.started),
			released: fold('released', raw.released),
			unproven: fold('unproven', raw.unproven),
			overlapStarted: fold('overlapStarted', raw.overlapStarted),
			overlapReleased: fold('overlapReleased', raw.overlapReleased),
		};
	}

	/**
	 * Accept a suppression report only as a complete snapshot
	 * in sequence order within the current engine generation.
	 * Partial/malformed reports are discarded whole (counted
	 * separately) and never default-filled into an idle/proven
	 * state; regressing/duplicate seq, suppression generation,
	 * proof generation, or any cumulative counter is stale or
	 * contradictory evidence and is likewise discarded whole
	 * before any counter folding (folding a regression
	 * double-counted episodes). Discards never refresh the
	 * stored snapshot's freshness.
	 */
	/** Fingerprint of a complete snapshot for duplicate-seq
	 * content comparison: EVERY snapshot field, peaks, proof
	 * age and emission stamp included. The engine never
	 * re-emits a seq (state and diagnostics each increment
	 * it), so a duplicate seq differing in any field is two
	 * contradictory tuples under one sequence number; the
	 * old material-only fingerprint let a duplicate carrying
	 * an older proof age / different peaks be discarded as
	 * a replay while the stored Proven kept its younger age
	 * and forwarded past the real deadline. */
	// Ids are JSON-encoded in the fingerprint/material key:
	// join(',') made ["a,b","c"] and ["a","b,c"] identical,
	// so a duplicate seq carrying different excluded ids
	// read as a replay instead of contradictory evidence.
	private suppressionReportFingerprint(report: {
		readonly screenShareDirect?: boolean;
		readonly audioShareWanted?: boolean;
		readonly audioShareDirectLive?: boolean;
		readonly audioShareSuppressed?: boolean;
		readonly suppressedSourceIds?: ReadonlyArray<string>;
		readonly suppressedPeakDb?: number;
		readonly suppressedEpisodePeakDb?: number;
		readonly suppressedRoutes?: number;
		readonly suppressionVerdict?: string;
		readonly suppressionReason?: string;
		readonly suppressionGeneration?: number;
		readonly suppressionStartedEvents?: number;
		readonly suppressionReleasedEvents?: number;
		readonly suppressionUnprovenEvents?: number;
		readonly overlapExcluded?: boolean;
		readonly overlapExcludedStartedEvents?: number;
		readonly overlapExcludedReleasedEvents?: number;
		readonly audioShareProofShareable?: boolean;
		readonly audioShareProofCode?: string;
		readonly audioShareProofReason?: string;
		readonly audioShareProofEvaluations?: number;
		readonly audioShareProofBlockedEvents?: number;
		readonly audioShareProofResumedEvents?: number;
		readonly audioShareProofStaleEvents?: number;
	readonly audioShareCeilingBlocks?: number;
	readonly audioShareCeilingOverSamples?: number;
	readonly audioShareCeilingPrePeakMax?: number;
		readonly audioShareProofGeneration?: number;
		readonly audioShareProofDiscardedEvents?: number;
		readonly audioShareSpawnAttempts?: number;
		readonly audioShareSpawnFailures?: number;
		readonly audioShareSpawnKindUnresolved?: number;
		readonly audioShareSpawnThreadNotStarted?: number;
		readonly audioShareSpawnThreadFinished?: number;
		readonly audioShareSpawnLastFailureReason?: string;
		readonly audioShareEngineWantedIntent?: boolean;
		readonly audioShareEngineCaptureNeeded?: boolean;
		readonly audioShareWasapiOpenFailures?: number;
		readonly audioShareWasapiOpenTargetIdentity?: number;
		readonly audioShareWasapiOpenDeviceResolve?: number;
		readonly audioShareWasapiOpenClientActivate?: number;
		readonly audioShareWasapiOpenMixFormat?: number;
		readonly audioShareWasapiOpenStreamInitialize?: number;
		readonly audioShareWasapiOpenCaptureService?: number;
		readonly audioShareWasapiOpenStreamStart?: number;
		readonly audioShareWasapiOpenLastStage?: string;
		readonly audioShareWasapiOpenLastErrorCode?: string;
		readonly audioShareCaptureLive?: boolean;
		readonly audioShareCaptureStopping?: boolean;
		readonly audioShareSeparationProven?: boolean;
		readonly audioShareCaptureEstablished?: boolean;
		readonly audioShareSendGate?: string;
		readonly audioShareSendGateLive?: boolean;
		readonly audioShareProofStopEvents?: number;
		readonly audioShareProofEpisode?: number;
		readonly audioShareProofAgeMs?: number | null;
		readonly suppressionReportEmittedAtMs?: number;
		readonly retiringCaptureCount?: number;
		readonly retiringCaptureReapedEvents?: number;
		readonly shareCaptureStopPendingMs?: number | null;
		readonly retiringCapturePendingMs?: number | null;
	}): string {
		return [
			report.screenShareDirect,
			report.audioShareWanted,
			report.audioShareDirectLive,
			report.audioShareSuppressed,
			JSON.stringify(report.suppressedSourceIds ?? null),
			report.suppressedPeakDb,
			report.suppressedEpisodePeakDb,
			report.suppressedRoutes,
			report.suppressionVerdict,
			report.suppressionReason,
			report.suppressionGeneration,
			report.suppressionStartedEvents,
			report.suppressionReleasedEvents,
			report.suppressionUnprovenEvents,
			report.overlapExcluded,
			report.overlapExcludedStartedEvents,
			report.overlapExcludedReleasedEvents,
			report.audioShareProofShareable,
			report.audioShareProofCode,
			report.audioShareProofReason,
			report.audioShareProofEvaluations,
			report.audioShareProofBlockedEvents,
			report.audioShareProofResumedEvents,
			report.audioShareProofStaleEvents,
			report.audioShareProofGeneration,
			report.audioShareProofDiscardedEvents,
			report.audioShareSpawnAttempts,
			report.audioShareSpawnFailures,
			report.audioShareSpawnKindUnresolved,
			report.audioShareSpawnThreadNotStarted,
			report.audioShareSpawnThreadFinished,
			report.audioShareSpawnLastFailureReason,
			report.audioShareEngineWantedIntent,
			report.audioShareEngineCaptureNeeded,
			report.audioShareWasapiOpenFailures,
			report.audioShareWasapiOpenTargetIdentity,
			report.audioShareWasapiOpenDeviceResolve,
			report.audioShareWasapiOpenClientActivate,
			report.audioShareWasapiOpenMixFormat,
			report.audioShareWasapiOpenStreamInitialize,
			report.audioShareWasapiOpenCaptureService,
			report.audioShareWasapiOpenStreamStart,
			report.audioShareWasapiOpenLastStage,
			report.audioShareWasapiOpenLastErrorCode,
			report.audioShareCaptureLive,
			report.audioShareCaptureStopping,
			// Send-gate tuple: a duplicate seq differing only
			// in a leg or the gate verdict is two contradictory
			// judgments under one seq, not a replay.
			report.audioShareSeparationProven,
			report.audioShareCaptureEstablished,
			report.audioShareSendGate,
			report.audioShareSendGateLive,
			report.audioShareProofStopEvents,
			report.audioShareProofEpisode,
			report.audioShareProofAgeMs,
			report.suppressionReportEmittedAtMs,
			// Retiring evidence rides the diagnostics snapshot
			// under the same seq: a duplicate seq differing
			// only there is still two contradictory tuples,
			// not a replay (it previously read as identical
			// and kept the stored Proven undowngraded).
			report.retiringCaptureCount,
			report.retiringCaptureReapedEvents,
			report.shareCaptureStopPendingMs,
			report.retiringCapturePendingMs,
		].join('|');
	}

	private acceptSuppressionReport(report: {
		readonly complete: boolean;
		/** Named send-gate rejection for this report (parse
		 * time, raw tuple); non-null discards whole + counts. */
		readonly sendGateRejection?: string | null;
		/** Named parse-time incompleteness (retiring tuple etc). */
		readonly incompleteReason?: string | null;
		readonly seq?: number;
		readonly generation?: number;
		readonly proofGeneration?: number;
		readonly proofEpisode?: number;
		readonly proofCode?: string;
		readonly verdict?: string;
		readonly captureLive?: boolean;
		readonly captureStopping?: boolean;
		readonly directLive?: boolean;
		readonly overlapExcluded?: boolean;
		readonly retiringReaped?: number;
		readonly retiringPendingMs?: number | null;
		readonly sharePendingMs?: number | null;
		readonly proofAgeMs?: number | null;
		readonly fingerprint?: string;
		readonly emittedAtMs?: number;
		readonly emittedMonoMs?: number;
		readonly counters: ReadonlyArray<readonly [number | undefined, number]>;
		readonly counterValues: {
			readonly started?: number;
			readonly released?: number;
			readonly unproven?: number;
			readonly overlapStarted?: number;
			readonly overlapReleased?: number;
			readonly evaluations?: number;
			readonly blocked?: number;
			readonly resumed?: number;
			readonly stale?: number;
			readonly discarded?: number;
			readonly spawnAttempts?: number;
			readonly spawnFailures?: number;
			readonly proofStops?: number;
		};
	}): boolean {
		const receiptMonoMs = performance.now();
		const emittedMonoMs = report.emittedMonoMs ?? null;
		// Entrance clock: with the engine monotonic stamp, NO
		// wall-clock gate decides acceptance. The old future-
		// stamp gate (emittedAtMs > Date.now()) plus the wall
		// regression check below locked acceptance for the
		// whole size of a backwards clock step (every later
		// report regressed against the pre-step stamp) and a
		// forwards step aged a young snapshot stale at receipt.
		// Instant cannot step: ordering is the mono regression
		// check, age is transit-calibrated mono, wall is
		// display. The future-stamp gate survives ONLY as the
		// older-engine fallback (no mono stamp): same machine,
		// same wall clock, both stamps truncate to ms, so a
		// genuine emission never reads after its receipt.
		if (
			!report.complete ||
			report.sendGateRejection != null ||
			report.seq == null ||
			report.generation == null ||
			report.proofGeneration == null ||
			report.proofEpisode == null ||
			report.emittedAtMs == null ||
			(emittedMonoMs == null && report.emittedAtMs > Date.now())
		) {
			if (
				report.seq != null &&
				(this.lastSuppressionSeenSeq == null || report.seq > this.lastSuppressionSeenSeq)
			) {
				this.lastSuppressionSeenSeq = report.seq;
			}
			this.suppressionIncompleteReportsDiscarded += 1;
			if (report.sendGateRejection != null) {
				this.audioShareSendGateRejectedEvents += 1;
				this.audioShareSendGateLastRejection = report.sendGateRejection;
			}
			this.noteSuppressionDiscard(
				report.sendGateRejection != null
					? 'send-gate-rejection'
					: (report.incompleteReason ??
						(!report.complete
							? 'report-incomplete'
							: report.seq == null ||
								  report.generation == null ||
								  report.proofGeneration == null ||
								  report.proofEpisode == null ||
								  report.emittedAtMs == null
								? 'report-missing-fields'
								: 'future-emission-stamp')),
				report,
				false,
			);
			return false;
		}
		// Forward seq gap: reports between the last seen seq
		// and this one never arrived (lost line, cleared
		// stderr buffer) or the seq was fabricated. Either
		// way this tuple's predecessors are unknown, so it
		// cannot prove continuity: discard whole, downgrade
		// any stored Proven, and resync the seen tracker so
		// the next consecutive report (<=1 Hz diagnostics)
		// recovers instead of every later real report
		// regressing against a poisoned seq until restart.
		if (
			this.lastSuppressionSeenSeq != null &&
			report.seq > this.lastSuppressionSeenSeq + 1
		) {
			this.lastSuppressionSeenSeq = report.seq;
			this.suppressionStaleReportsDiscarded += 1;
			this.noteSuppressionDiscard('seq-gap', report, false);
			return false;
		}
		// A report from a process already asked to stop is
		// old-generation evidence: its proof was discarded at
		// stop request, and accepting it would resurrect a
		// fresh Proven (and bridge enable) from a dying
		// process while its PCM is already being dropped.
		if (this.stoppingChild != null && this.stoppingChild === this.child) {
			this.suppressionIncompleteReportsDiscarded += 1;
			this.noteSuppressionDiscard('stopping-engine', report, false);
			return false;
		}
		// Duplicate seq, different material content: not a
		// replay (an identical re-emission changes nothing)
		// but two contradictory tuples under one sequence
		// number. Discarding it while keeping the stored
		// Proven fresh forwarded PCM on evidence the engine
		// just contradicted under the same seq.
		if (
			this.lastSuppressionReportSeq != null &&
			report.seq === this.lastSuppressionReportSeq &&
			report.fingerprint != null &&
			this.lastSuppressionReportFingerprint != null &&
			report.fingerprint !== this.lastSuppressionReportFingerprint
		) {
			this.suppressionStaleReportsDiscarded += 1;
			this.noteSuppressionDiscard('duplicate-seq-contradiction', report, false);
			return false;
		}
		const regresses =
			(this.lastSuppressionReportSeq != null && report.seq <= this.lastSuppressionReportSeq) ||
			(this.lastSuppressionGeneration != null && report.generation < this.lastSuppressionGeneration) ||
			(this.lastShareProofGeneration != null && report.proofGeneration < this.lastShareProofGeneration) ||
			(emittedMonoMs != null
				? this.lastSuppressionEmittedMonoMs != null &&
					emittedMonoMs < this.lastSuppressionEmittedMonoMs
				: this.lastSuppressionEmittedAtMs != null &&
					report.emittedAtMs < this.lastSuppressionEmittedAtMs) ||
			report.counters.some(([value, raw]) => value != null && value < raw);
		if (regresses) {
			this.suppressionStaleReportsDiscarded += 1;
			const regressReason =
				this.lastSuppressionReportSeq != null && report.seq <= this.lastSuppressionReportSeq
					? 'seq-regression'
					: this.lastSuppressionGeneration != null &&
						  report.generation < this.lastSuppressionGeneration
						? 'suppression-generation-regression'
						: this.lastShareProofGeneration != null &&
							  report.proofGeneration < this.lastShareProofGeneration
							? 'proof-generation-regression'
							: report.counters.some(([value, raw]) => value != null && value < raw)
								? 'counter-regression'
								: 'emission-stamp-regression';
			// A regressing report whose seq still ADVANCES is
			// newer contradictory evidence (generation, episode,
			// a cumulative counter or the emission stamp moved
			// backwards inside one engine generation): discarding
			// it while keeping the stored Proven fresh forwarded
			// share PCM on evidence the engine just contradicted,
			// until the proof-age deadline happened to expire.
			// Downgrade at once, like an incomplete report. An
			// identical duplicate / older seq is a replay and
			// changes nothing (the stored tuple already
			// supersedes it; a duplicate seq with different
			// content is handled above).
			this.noteSuppressionDiscard(
				regressReason,
				report,
				false,
				this.lastSuppressionReportSeq == null ||
					report.seq > this.lastSuppressionReportSeq,
			);
			if (
				this.lastSuppressionSeenSeq == null ||
				report.seq > this.lastSuppressionSeenSeq
			) {
				this.lastSuppressionSeenSeq = report.seq;
			}
			return false;
		}
		// A proof-generation advance without an episode advance
		// is contradictory newer evidence: identity changed, so
		// frames stamped with the old episode must not ride the
		// new designation. The engine bumps the episode on
		// generation change even when the verdict word stays
		// Proven; a report that does not is discarded whole and
		// downgrades any stored Proven immediately. The same
		// holds for a proof-code change without an episode
		// advance: the episode stamp is the only thing telling
		// in-flight PCM which verdict generated it.
		if (
			(this.lastShareProofGeneration != null &&
				report.proofGeneration > this.lastShareProofGeneration &&
				this.lastShareProofEpisodeRaw != null &&
				report.proofEpisode <= this.lastShareProofEpisodeRaw) ||
			(report.proofCode != null &&
				this.lastShareProofCode != null &&
				report.proofCode !== this.lastShareProofCode &&
				this.lastShareProofEpisodeRaw != null &&
				report.proofEpisode <= this.lastShareProofEpisodeRaw &&
				this.lastSuppressionReportSeq != null &&
				report.seq > this.lastSuppressionReportSeq)
		) {
			if (
				this.lastSuppressionSeenSeq == null ||
				report.seq > this.lastSuppressionSeenSeq
			) {
				this.lastSuppressionSeenSeq = report.seq;
			}
			this.suppressionIncompleteReportsDiscarded += 1;
			this.noteSuppressionDiscard(
				this.lastShareProofGeneration != null &&
					report.proofGeneration > this.lastShareProofGeneration
					? 'proof-generation-without-episode-advance'
					: 'proof-code-without-episode-advance',
				report,
				true,
			);
			return false;
		}
		// Transition counter relations: within-tuple checks
		// only proved a current blocked/unproven verdict was
		// counted at least once in history, so a flip whose
		// named counter never moved (blocked -> proven with
		// resumed/evaluations unchanged, none -> structural
		// with started unchanged, capture appearing with no
		// spawn attempt, failures rising faster than
		// attempts) folded as fresh evidence and forwarded
		// PCM under the new episode. The engine moves the
		// named counter in the same tick as the transition;
		// discarded interim reports only make the delta
		// larger, never smaller, so each required delta is
		// at least one against the last accepted raw value.
		if (this.lastSuppressionReportSeq != null) {
			const values = report.counterValues;
			const delta = (value: number | undefined, raw: number): number =>
				value == null ? -1 : value - raw;
			const evaluationsDelta = delta(
				values.evaluations,
				this.shareProofCounterRaw.evaluations,
			);
			const blockedDelta = delta(values.blocked, this.shareProofCounterRaw.blocked);
			const resumedDelta = delta(values.resumed, this.shareProofCounterRaw.resumed);
			const staleDelta = delta(values.stale, this.shareProofCounterRaw.stale);
			const discardedDelta = delta(
				values.discarded,
				this.shareProofCounterRaw.discarded,
			);
			const attemptsDelta = delta(
				values.spawnAttempts,
				this.shareProofCounterRaw.spawnAttempts,
			);
			const failuresDelta = delta(
				values.spawnFailures,
				this.shareProofCounterRaw.spawnFailures,
			);
			const prevCode = this.lastShareProofCode;
			const code = report.proofCode ?? null;
			const codeChanged = prevCode != null && code != null && code !== prevCode;
			const prevEvaluated = prevCode != null && prevCode !== 'not-evaluated';
			const codeEvaluated = code != null && code !== 'not-evaluated';
			const generationAdvanced =
				this.lastShareProofGeneration != null &&
				report.proofGeneration > this.lastShareProofGeneration;
			const prevVerdict = this.lastSuppressionVerdict;
			const verdict = report.verdict ?? null;
			// Named clauses (.94): the first broken clause is
			// the discard reason code, counted and displayed;
			// a bare boolean hid which invariant locked out.
			const transitionClauses: ReadonlyArray<readonly [string, boolean]> = [
				['transition-evaluated-without-evaluation', (codeChanged && codeEvaluated && code !== 'proof-stale' && evaluationsDelta < 1)],
				['transition-blocked-resumed-exceed-evaluations', blockedDelta + resumedDelta > evaluationsDelta],
				['transition-stale-exceeds-evaluations', staleDelta > evaluationsDelta + 1],
				['transition-blocked-without-blocked-counter', (codeChanged && codeEvaluated && code !== 'proven' && code !== 'proof-stale' && blockedDelta < 1)],
				['transition-proof-stale-without-stale-counter', (codeChanged && code === 'proof-stale' && staleDelta < 1)],
				['transition-resumed-without-resumed-counter', (prevCode != null && prevCode !== 'proven' && prevCode !== 'not-evaluated' && prevCode !== 'proof-stale' && code === 'proven' && resumedDelta < 1)],
				['transition-generation-advance-unfunded-discarded', (((codeChanged && code === 'not-evaluated') || generationAdvanced) && prevEvaluated && discardedDelta < 1)],
				['transition-generation-advance-without-evaluation', (generationAdvanced && codeEvaluated && evaluationsDelta < 1)],
				['transition-started-without-started-counter', (prevVerdict === 'none' && verdict != null && verdict !== 'none' && delta(values.started, this.suppressionCounterRaw.started) < 1)],
				['transition-released-without-released-counter', (prevVerdict != null && prevVerdict !== 'none' && verdict === 'none' && delta(values.released, this.suppressionCounterRaw.released) < 1)],
				['transition-unproven-without-unproven-counter', (prevVerdict != null && prevVerdict !== 'unproven' && verdict === 'unproven' && delta(values.unproven, this.suppressionCounterRaw.unproven) < 1)],
				['transition-overlap-started-without-counter', (this.lastOverlapExcluded === false && report.overlapExcluded === true && delta(values.overlapStarted, this.suppressionCounterRaw.overlapStarted) < 1)],
				['transition-overlap-released-without-counter', (this.lastOverlapExcluded === true && report.overlapExcluded === false && delta(values.overlapReleased, this.suppressionCounterRaw.overlapReleased) < 1)],
				['transition-suppression-churn-without-generation', ((delta(values.started, this.suppressionCounterRaw.started) > 0 || delta(values.released, this.suppressionCounterRaw.released) > 0) && this.lastSuppressionGeneration != null && report.generation <= this.lastSuppressionGeneration)],
				['transition-capture-live-without-spawn-attempt', (this.lastShareCaptureLive === false && report.captureLive === true && attemptsDelta < 1)],
				['transition-direct-live-after-stopping-without-spawn', (this.lastShareCaptureStopping === true && report.directLive === true && attemptsDelta < 1)],
				['transition-episode-advance-unfunded', (report.proofEpisode > (this.lastShareProofEpisodeRaw ?? report.proofEpisode) && !codeChanged && !generationAdvanced && blockedDelta <= 0 && resumedDelta <= 0 && staleDelta <= 0 && discardedDelta <= 0)],
				['transition-proof-stops-exceed-reaped', (report.retiringReaped != null && this.lastDiagRetiringReaped != null && this.lastDiagProofStops != null && values.proofStops != null && values.proofStops - this.lastDiagProofStops > report.retiringReaped - this.lastDiagRetiringReaped)],
				['transition-spawn-failures-exceed-attempts', failuresDelta > attemptsDelta],
				['transition-retiring-pending-rejuvenated', (report.retiringReaped != null && this.lastDiagRetiringReaped != null && report.retiringReaped <= this.lastDiagRetiringReaped && ((report.retiringPendingMs != null && this.lastDiagRetiringPendingAnchorMs != null && report.retiringPendingMs - performance.now() < this.lastDiagRetiringPendingAnchorMs - 500) || (report.sharePendingMs != null && this.lastDiagSharePendingAnchorMs != null && report.sharePendingMs - performance.now() < this.lastDiagSharePendingAnchorMs - 500)))],
				['transition-proof-age-rejuvenated', (evaluationsDelta <= 0 && report.proofAgeMs != null && (emittedMonoMs != null ? this.lastShareProofEvalAnchorMonoMs != null && emittedMonoMs - report.proofAgeMs > this.lastShareProofEvalAnchorMonoMs + 10 : this.lastShareProofEvalAnchorMs != null && report.emittedAtMs - report.proofAgeMs > this.lastShareProofEvalAnchorMs + 10))],
				['transition-episode-jump-exceeds-funding', report.proofEpisode - (this.lastShareProofEpisodeRaw ?? report.proofEpisode) > blockedDelta + resumedDelta + 2 * staleDelta + 2 * (report.proofGeneration - (this.lastShareProofGeneration ?? report.proofGeneration)) + (prevCode === 'not-evaluated' || prevCode === 'proof-stale' ? 1 : 0)],
			];
			const transitionBrokenClause = transitionClauses.find(([, broken]) => broken)?.[0] ?? null;
			const transitionBroken = transitionBrokenClause != null;
			if (transitionBroken) {
				if (
					this.lastSuppressionSeenSeq == null ||
					report.seq > this.lastSuppressionSeenSeq
				) {
					this.lastSuppressionSeenSeq = report.seq;
				}
				this.suppressionIncompleteReportsDiscarded += 1;
				this.noteSuppressionDiscard(transitionBrokenClause ?? 'transition-broken', report, true);
				return false;
			}
		}
		this.suppressionConsecutiveDiscards = 0;
		this.lastSuppressionReportSeq = report.seq;
		this.lastSuppressionSeenSeq = report.seq;
		this.lastSuppressionGeneration = report.generation;
		this.lastShareProofGeneration = report.proofGeneration;
		this.lastShareProofEpisodeRaw = report.proofEpisode;
		this.lastSuppressionEmittedAtMs = report.emittedAtMs;
		if (emittedMonoMs != null) {
			this.lastSuppressionEmittedMonoMs = emittedMonoMs;
			const offsetMs = receiptMonoMs - emittedMonoMs;
			this.suppressionMonoMinOffsetMs =
				this.suppressionMonoMinOffsetMs == null
					? offsetMs
					: Math.min(this.suppressionMonoMinOffsetMs, offsetMs);
			// Queue delay past the fastest transit seen this
			// generation: a snapshot queued behind a stalled
			// main loop / full pipe is exactly this old, on a
			// clock no system step can move.
			this.lastAcceptedSuppressionAgeAtReceiptMs =
				offsetMs - this.suppressionMonoMinOffsetMs;
		} else {
			this.lastAcceptedSuppressionAgeAtReceiptMs = null;
		}
		this.lastSuppressionReportFingerprint = report.fingerprint ?? null;
		this.lastShareProofCode = report.proofCode ?? null;
		this.lastSuppressionVerdict = report.verdict ?? null;
		this.lastOverlapExcluded = report.overlapExcluded ?? null;
		this.lastShareCaptureLive = report.captureLive ?? null;
		this.lastShareCaptureStopping = report.captureStopping ?? null;
		if (report.retiringReaped != null && report.counterValues.proofStops != null) {
			const reapedAdvanced =
				this.lastDiagRetiringReaped == null ||
				report.retiringReaped > this.lastDiagRetiringReaped;
			this.lastDiagRetiringReaped = report.retiringReaped;
			this.lastDiagProofStops = report.counterValues.proofStops;
			// Re-anchor pending ages only when a join was
			// reaped (next-oldest may surface), the pending
			// stop cleared, or no anchor exists yet; while
			// the same stop pends the anchor stays fixed so
			// slow rejuvenation cannot accumulate.
			if (report.retiringPendingMs !== undefined) {
				this.lastDiagRetiringPendingAnchorMs =
					report.retiringPendingMs == null
						? null
						: reapedAdvanced || this.lastDiagRetiringPendingAnchorMs == null
							? report.retiringPendingMs - performance.now()
							: this.lastDiagRetiringPendingAnchorMs;
			}
			if (report.sharePendingMs !== undefined) {
				this.lastDiagSharePendingAnchorMs =
					report.sharePendingMs == null
						? null
						: reapedAdvanced || this.lastDiagSharePendingAnchorMs == null
							? report.sharePendingMs - performance.now()
							: this.lastDiagSharePendingAnchorMs;
			}
		}
		// A new evaluation (or the first measured age) sets a
		// fresh anchor; an unmoved evaluations counter keeps
		// the fixed anchor so drift cannot accumulate. A
		// cleared verdict (age null) drops the anchor.
		if (report.proofAgeMs == null) {
			this.lastShareProofEvalAnchorMs = null;
			this.lastShareProofEvalAnchorMonoMs = null;
		} else if (
			(emittedMonoMs != null
				? this.lastShareProofEvalAnchorMonoMs == null
				: this.lastShareProofEvalAnchorMs == null) ||
			report.counterValues.evaluations == null ||
			report.counterValues.evaluations > this.shareProofCounterRaw.evaluations
		) {
			if (emittedMonoMs != null) {
				this.lastShareProofEvalAnchorMonoMs = emittedMonoMs - report.proofAgeMs;
			} else {
				this.lastShareProofEvalAnchorMs = report.emittedAtMs - report.proofAgeMs;
			}
		}
		// Discord fallback contract: only an ACCEPTED Proven
		// episode authorizes the engine's bus-252 share mix;
		// anything else keeps Discord on Master-only 253.
		const nextMainProofEpisode = report.proofCode === 'proven' ? report.proofEpisode : null;
		if (nextMainProofEpisode !== this.mainProofEpisode) {
			this.mainProofEpisode = nextMainProofEpisode;
			this.sendActivity();
		}
		return true;
	}

	/** Count one named discard, downgrade stored proof
	 * (fail-closed), and after 3 consecutive discards of
	 * complete seq-advancing reports re-baseline ONLY the
	 * continuity anchors. The resync report itself is not
	 * accepted and proves nothing; the next report must
	 * pass every clause against the new anchor. */
	private noteSuppressionDiscard(
		reason: string,
		report: {
			readonly complete: boolean;
			readonly seq?: number;
			readonly generation?: number;
			readonly proofGeneration?: number;
			readonly proofEpisode?: number;
			readonly proofCode?: string;
			readonly verdict?: string;
			readonly captureLive?: boolean;
			readonly captureStopping?: boolean;
			readonly overlapExcluded?: boolean;
			readonly retiringReaped?: number;
			readonly fingerprint?: string;
			readonly emittedAtMs?: number;
			readonly emittedMonoMs?: number;
			readonly counterValues: {
				readonly started?: number; readonly released?: number; readonly unproven?: number;
				readonly overlapStarted?: number; readonly overlapReleased?: number;
				readonly evaluations?: number; readonly blocked?: number; readonly resumed?: number;
				readonly stale?: number; readonly discarded?: number;
				readonly spawnAttempts?: number; readonly spawnFailures?: number; readonly proofStops?: number;
			};
		},
		resyncEligible: boolean,
		downgrade = true,
	): void {
		this.suppressionDiscardReasonCounts[reason] =
			(this.suppressionDiscardReasonCounts[reason] ?? 0) + 1;
		this.suppressionDiscardLastReason = reason;
		this.suppressionDiscardLastAtMs = Date.now();
		this.suppressionConsecutiveDiscards += 1;
		if (downgrade) this.noteIncompleteSuppressionReport();
		if (
			!resyncEligible ||
			this.suppressionConsecutiveDiscards < 3 ||
			!report.complete ||
			report.seq == null ||
			report.generation == null ||
			report.proofGeneration == null ||
			report.proofEpisode == null ||
			report.emittedAtMs == null ||
			(this.lastSuppressionSeenSeq != null && report.seq !== this.lastSuppressionSeenSeq)
		) {
			return;
		}
		this.suppressionAnchorResyncEvents += 1;
		this.suppressionAnchorResyncLastAtMs = Date.now();
		this.suppressionConsecutiveDiscards = 0;
		this.lastSuppressionReportSeq = report.seq;
		this.lastSuppressionGeneration = report.generation;
		this.lastShareProofGeneration = report.proofGeneration;
		this.lastShareProofEpisodeRaw = report.proofEpisode;
		this.lastSuppressionEmittedAtMs = report.emittedAtMs;
		if (report.emittedMonoMs != null) this.lastSuppressionEmittedMonoMs = report.emittedMonoMs;
		this.lastSuppressionReportFingerprint = report.fingerprint ?? null;
		this.lastShareProofCode = report.proofCode ?? null;
		this.lastSuppressionVerdict = report.verdict ?? null;
		this.lastOverlapExcluded = report.overlapExcluded ?? null;
		this.lastShareCaptureLive = report.captureLive ?? null;
		this.lastShareCaptureStopping = report.captureStopping ?? null;
		this.lastDiagProofStops = report.counterValues.proofStops ?? null;
		this.lastDiagRetiringReaped = report.retiringReaped ?? null;
		this.lastDiagRetiringPendingAnchorMs = null;
		this.lastDiagSharePendingAnchorMs = null;
		this.lastShareProofEvalAnchorMs = null;
		this.lastShareProofEvalAnchorMonoMs = null;
		const v = report.counterValues;
		const setRaw = <T extends Record<string, number>>(
			raw: T, seen: Record<string, boolean>, key: string, value: number | undefined,
		): void => {
			if (value != null) { (raw as Record<string, number>)[key] = value; seen[key] = true; }
		};
		setRaw(this.suppressionCounterRaw, this.suppressionCounterSeen, 'started', v.started);
		setRaw(this.suppressionCounterRaw, this.suppressionCounterSeen, 'released', v.released);
		setRaw(this.suppressionCounterRaw, this.suppressionCounterSeen, 'unproven', v.unproven);
		setRaw(this.suppressionCounterRaw, this.suppressionCounterSeen, 'overlapStarted', v.overlapStarted);
		setRaw(this.suppressionCounterRaw, this.suppressionCounterSeen, 'overlapReleased', v.overlapReleased);
		setRaw(this.shareProofCounterRaw, this.shareProofCounterSeen, 'evaluations', v.evaluations);
		setRaw(this.shareProofCounterRaw, this.shareProofCounterSeen, 'blocked', v.blocked);
		setRaw(this.shareProofCounterRaw, this.shareProofCounterSeen, 'resumed', v.resumed);
		setRaw(this.shareProofCounterRaw, this.shareProofCounterSeen, 'stale', v.stale);
		setRaw(this.shareProofCounterRaw, this.shareProofCounterSeen, 'discarded', v.discarded);
		setRaw(this.shareProofCounterRaw, this.shareProofCounterSeen, 'spawnAttempts', v.spawnAttempts);
		setRaw(this.shareProofCounterRaw, this.shareProofCounterSeen, 'spawnFailures', v.spawnFailures);
		setRaw(this.shareProofCounterRaw, this.shareProofCounterSeen, 'proofStops', v.proofStops);
		setRaw(this.shareProofCounterRaw, this.shareProofCounterSeen, 'episode', report.proofEpisode);
		if (report.retiringReaped != null) {
			this.retiringReapedRaw = report.retiringReaped;
			this.retiringReapedSeen = true;
		}
		// Proof stays fail-closed: no accepted episode.
		if (this.mainProofEpisode != null) {
			this.mainProofEpisode = null;
			this.sendActivity();
		}
	}

	/** Counter pairs (reported, last raw) for regression checks. */
	private suppressionCounterPairs(report: {
		readonly suppressionStartedEvents?: number;
		readonly suppressionReleasedEvents?: number;
		readonly suppressionUnprovenEvents?: number;
		readonly overlapExcludedStartedEvents?: number;
		readonly overlapExcludedReleasedEvents?: number;
		readonly audioShareProofEvaluations?: number;
		readonly audioShareProofBlockedEvents?: number;
		readonly audioShareProofResumedEvents?: number;
		readonly audioShareProofStaleEvents?: number;
	readonly audioShareCeilingBlocks?: number;
	readonly audioShareCeilingOverSamples?: number;
	readonly audioShareCeilingPrePeakMax?: number;
		readonly audioShareProofDiscardedEvents?: number;
		readonly audioShareSpawnAttempts?: number;
		readonly audioShareSpawnFailures?: number;
		readonly audioShareSpawnKindUnresolved?: number;
		readonly audioShareSpawnThreadNotStarted?: number;
		readonly audioShareSpawnThreadFinished?: number;
		readonly audioShareWasapiOpenFailures?: number;
		readonly audioShareWasapiOpenTargetIdentity?: number;
		readonly audioShareWasapiOpenDeviceResolve?: number;
		readonly audioShareWasapiOpenClientActivate?: number;
		readonly audioShareWasapiOpenMixFormat?: number;
		readonly audioShareWasapiOpenStreamInitialize?: number;
		readonly audioShareWasapiOpenCaptureService?: number;
		readonly audioShareWasapiOpenStreamStart?: number;
		readonly audioShareProofStopEvents?: number;
		readonly audioShareProofEpisode?: number;
		readonly retiringCaptureReapedEvents?: number;
	}): ReadonlyArray<readonly [number | undefined, number]> {
		return [
			[report.suppressionStartedEvents, this.suppressionCounterRaw.started],
			[report.suppressionReleasedEvents, this.suppressionCounterRaw.released],
			[report.suppressionUnprovenEvents, this.suppressionCounterRaw.unproven],
			[report.overlapExcludedStartedEvents, this.suppressionCounterRaw.overlapStarted],
			[report.overlapExcludedReleasedEvents, this.suppressionCounterRaw.overlapReleased],
			[report.audioShareProofEvaluations, this.shareProofCounterRaw.evaluations],
			[report.audioShareProofBlockedEvents, this.shareProofCounterRaw.blocked],
			[report.audioShareProofResumedEvents, this.shareProofCounterRaw.resumed],
			[report.audioShareProofStaleEvents, this.shareProofCounterRaw.stale],
			[report.audioShareProofDiscardedEvents, this.shareProofCounterRaw.discarded],
			[report.audioShareSpawnAttempts, this.shareProofCounterRaw.spawnAttempts],
			[report.audioShareSpawnFailures, this.shareProofCounterRaw.spawnFailures],
			[report.audioShareSpawnKindUnresolved, this.shareProofCounterRaw.spawnKindUnresolved],
			[report.audioShareSpawnThreadNotStarted, this.shareProofCounterRaw.spawnThreadNotStarted],
			[report.audioShareSpawnThreadFinished, this.shareProofCounterRaw.spawnThreadFinished],
			[report.audioShareWasapiOpenFailures, this.shareProofCounterRaw.wasapiOpenFailures],
			[report.audioShareWasapiOpenTargetIdentity, this.shareProofCounterRaw.wasapiOpenTargetIdentity],
			[report.audioShareWasapiOpenDeviceResolve, this.shareProofCounterRaw.wasapiOpenDeviceResolve],
			[report.audioShareWasapiOpenClientActivate, this.shareProofCounterRaw.wasapiOpenClientActivate],
			[report.audioShareWasapiOpenMixFormat, this.shareProofCounterRaw.wasapiOpenMixFormat],
			[report.audioShareWasapiOpenStreamInitialize, this.shareProofCounterRaw.wasapiOpenStreamInitialize],
			[report.audioShareWasapiOpenCaptureService, this.shareProofCounterRaw.wasapiOpenCaptureService],
			[report.audioShareWasapiOpenStreamStart, this.shareProofCounterRaw.wasapiOpenStreamStart],
			[report.audioShareProofStopEvents, this.shareProofCounterRaw.proofStops],
			[report.audioShareProofEpisode, this.shareProofCounterRaw.episode],
			// Retiring reaped joins are cumulative evidence:
			// a regressing diagnostics value is contradictory
			// newer evidence (discard + downgrade), not a
			// value to silently max() over while the rest of
			// the tuple folds as fresh.
			[report.retiringCaptureReapedEvents, this.retiringReapedRaw],
		];
	}

	/** Named counter values for transition relations. */
	private suppressionCounterValues(report: {
		readonly suppressionStartedEvents?: number;
		readonly suppressionReleasedEvents?: number;
		readonly suppressionUnprovenEvents?: number;
		readonly overlapExcludedStartedEvents?: number;
		readonly overlapExcludedReleasedEvents?: number;
		readonly audioShareProofEvaluations?: number;
		readonly audioShareProofBlockedEvents?: number;
		readonly audioShareProofResumedEvents?: number;
		readonly audioShareProofStaleEvents?: number;
	readonly audioShareCeilingBlocks?: number;
	readonly audioShareCeilingOverSamples?: number;
	readonly audioShareCeilingPrePeakMax?: number;
		readonly audioShareProofDiscardedEvents?: number;
		readonly audioShareSpawnAttempts?: number;
		readonly audioShareSpawnFailures?: number;
		readonly audioShareProofStopEvents?: number;
	}): {
		started?: number;
		released?: number;
		unproven?: number;
		overlapStarted?: number;
		overlapReleased?: number;
		evaluations?: number;
		blocked?: number;
		resumed?: number;
		stale?: number;
		discarded?: number;
		spawnAttempts?: number;
		spawnFailures?: number;
		proofStops?: number;
	} {
		return {
			started: report.suppressionStartedEvents,
			released: report.suppressionReleasedEvents,
			unproven: report.suppressionUnprovenEvents,
			overlapStarted: report.overlapExcludedStartedEvents,
			overlapReleased: report.overlapExcludedReleasedEvents,
			evaluations: report.audioShareProofEvaluations,
			blocked: report.audioShareProofBlockedEvents,
			resumed: report.audioShareProofResumedEvents,
			stale: report.audioShareProofStaleEvents,
			discarded: report.audioShareProofDiscardedEvents,
			spawnAttempts: report.audioShareSpawnAttempts,
			spawnFailures: report.audioShareSpawnFailures,
			proofStops: report.audioShareProofStopEvents,
		};
	}

	/**
	 * A partial/contradictory report must read as a named
	 * unproven/blocked state (with the discard counter
	 * reachable), never as unknown-but-shareable. With no
	 * stored snapshot it synthesizes that state when a send
	 * needs it. With a stored snapshot that still claims
	 * Proven (or a wanted/not-yet-evaluated share), the
	 * stored claim is downgraded at once: discarding the
	 * contradictory report while keeping the previous Proven
	 * fresh forwarded share PCM on evidence the engine just
	 * contradicted, until the proof-age deadline happened to
	 * expire. An already-blocked stored state is untouched
	 * (only the counter moves; its freshness is not refreshed).
	 * Counter/generation evidence from the stored state is
	 * preserved in the downgrade; capture liveness becomes
	 * unknown (absent), never a fabricated stop proof.
	 */
	private noteIncompleteSuppressionReport(): void {
		if (this.mainProofEpisode != null) {
			this.mainProofEpisode = null;
			this.sendActivity();
		}
		const previous = this.suppression;
		if (
			previous != null &&
			previous.audioShareProofShareable !== true &&
			previous.audioShareProofCode !== 'not-evaluated' &&
			previous.audioShareProofCode != null &&
			previous.audioShareProofCode !== ''
		) {
			return;
		}
		const screenDirect =
			previous?.screenShareDirect ?? this.activity.screenShareAudioDirect === true;
		const shareWanted = this.computeShareMainWanted() === true;
		if (previous == null && !screenDirect && !shareWanted && !this.audioDestinationLive()) return;
		if (
			previous != null &&
			!shareWanted &&
			!screenDirect &&
			!previous.audioShareDirectLive &&
			previous.audioShareProofShareable !== true
		) {
			return;
		}
		const counters = this.cumulativeShareProofCounters({});
		const suppressionCounters = this.cumulativeSuppressionCounters({});
		this.setSuppression({
			screenShareDirect: screenDirect,
			audioShareWanted: shareWanted,
			audioShareDirectLive: false,
			audioShareSuppressed: false,
			suppressedSourceIds: [],
			suppressedPeakDb: -120,
			suppressedEpisodePeakDb: -120,
			suppressedRoutes: 0,
			suppressionVerdict: 'unproven',
			suppressionReason: 'suppression-report-incomplete',
			suppressionGeneration: previous?.suppressionGeneration,
			suppressionReportSeq: previous?.suppressionReportSeq,
			suppressionStartedEvents: suppressionCounters.started,
			suppressionReleasedEvents: suppressionCounters.released,
			suppressionUnprovenEvents: suppressionCounters.unproven,
			overlapExcluded: previous?.overlapExcluded,
		overlapExcludedStartedEvents: suppressionCounters.overlapStarted,
			overlapExcludedReleasedEvents: suppressionCounters.overlapReleased,
			suppressionStaleReportsDiscarded: this.suppressionStaleReportsDiscarded,
			suppressionIncompleteReportsDiscarded: this.suppressionIncompleteReportsDiscarded,
			audioShareProofShareable: false,
			audioShareProofCode: 'suppression-report-incomplete',
			audioShareProofReason:
				'画面共有抑止／分離証明の報告が不完全なため直接音声共有を停止しました。完全な報告で再証明でき次第、自動で再開します。',
			audioShareProofEvaluations: counters.evaluations,
			audioShareProofBlockedEvents: counters.blocked,
			audioShareProofResumedEvents: counters.resumed,
			audioShareProofAgeMs: null,
			audioShareProofStaleEvents: counters.stale,
			audioShareProofGeneration: previous?.audioShareProofGeneration,
			audioShareProofDiscardedEvents: counters.discarded,
			audioShareSpawnAttempts: counters.spawnAttempts,
			audioShareSpawnFailures: counters.spawnFailures,
			...this.shareSpawnOpenCounterFields(counters, this.shareSpawnOpenLast({}, previous)),
			audioShareEngineWantedIntent: previous?.audioShareEngineWantedIntent,
			audioShareEngineCaptureNeeded: previous?.audioShareEngineCaptureNeeded,
			// False side: no accepted gate verdict stands
			// behind this placeholder, so gate code is absent
			// and live/suppression/direct-live all read false
			// (direct-live/suppressed are set false above).
			audioShareSeparationProven: false,
			audioShareSendGateLive: false,
			audioShareSendGateRejectedEvents: this.audioShareSendGateRejectedEvents,
			audioShareSendGateLastRejection: this.audioShareSendGateLastRejection,
			audioShareMainWanted: shareWanted,
			// Capture liveness is unknown here (the engine is
			// alive, its report was partial): claiming stopped
			// fabricated stop proof. Absent = unknown.
			audioShareProofStopEvents: counters.proofStops,
			audioShareProofEpisode: counters.episode,
			engineGeneration: this.engineGeneration,
			atMs: Date.now(),
		});
	}

	/**
	 * Discard proof produced by a dead engine generation.
	 * The gate ack and the share separation verdict must
	 * never carry into the next process: while a send needs
	 * the engine the gate latch re-sets (explicit no-send,
	 * named reason) and a wanted share verdict becomes
	 * blocked/unknown until the new generation re-proves.
	 * Counters are evidence and are retained cumulatively.
	 * Idle teardown does not latch the gate (no send exists;
	 * the stored gate ships on spawn and is acked there).
	 */
	private discardEngineProof(reason: string): void {
		this.engineGeneration += 1;
		// Report sequence is per engine process; the new
		// generation starts its own sequence.
		this.lastSuppressionReportSeq = null;
		this.lastSuppressionSeenSeq = null;
		this.lastSuppressionGeneration = null;
		this.lastShareProofGeneration = null;
		this.lastShareProofEpisodeRaw = null;
		this.lastSuppressionEmittedAtMs = null;
		this.lastSuppressionEmittedMonoMs = null;
		this.suppressionMonoMinOffsetMs = null;
		this.lastShareProofEvalAnchorMonoMs = null;
		this.lastAcceptedSuppressionAgeAtReceiptMs = null;
		this.lastSuppressionReportFingerprint = null;
		this.lastShareProofCode = null;
		this.lastSuppressionVerdict = null;
		this.lastOverlapExcluded = null;
		this.lastShareCaptureLive = null;
		this.lastShareCaptureStopping = null;
		this.lastDiagProofStops = null;
		this.lastDiagRetiringReaped = null;
		this.lastDiagRetiringPendingAnchorMs = null;
		this.lastDiagSharePendingAnchorMs = null;
		this.lastShareProofEvalAnchorMs = null;
		this.suppressionConsecutiveDiscards = 0;
		this.lastDiagFoldSeq = null;
		this.mainProofEpisode = null;
		// Fold the dead generation's raw counters into the
		// cumulative base NOW. Regression detection alone
		// undercounts when the new process's first accepted
		// report already exceeds the old raw value (episodes
		// between spawn and the first 1 Hz snapshot): base+raw
		// would drop the whole previous generation. Folding
		// here is idempotent across exit+spawn (raw is 0 on
		// the second call).
		for (const key of Object.keys(this.shareProofCounterRaw) as Array<
			keyof typeof this.shareProofCounterRaw
		>) {
			this.shareProofCounterBase[key] += this.shareProofCounterRaw[key];
			this.shareProofCounterRaw[key] = 0;
		}
		for (const key of Object.keys(this.suppressionCounterRaw) as Array<
			keyof typeof this.suppressionCounterRaw
		>) {
			this.suppressionCounterBase[key] += this.suppressionCounterRaw[key];
			this.suppressionCounterRaw[key] = 0;
		}
		this.retiringReapedBase += this.retiringReapedRaw;
		this.retiringReapedRaw = 0;
		const hadProof =
			this.lastEngineGateAck != null ||
			(this.suppression != null &&
				this.suppression.audioShareProofCode != null &&
				this.suppression.audioShareProofCode !== 'not-evaluated' &&
				this.suppression.audioShareProofCode !== 'engine-proof-discarded');
		this.lastEngineGateAck = null;
		this.lastEngineScreenAck = null;
		this.gateProofEpochDeadlineMs = null;
		const live = this.audioDestinationLive();
		let latched = false;
		if (live && !this.gateAckFailed) {
			this.gateAckFailed = true;
			latched = true;
		}
		if (live) {
			this.gateAckLastError =
				`engine-proof-discarded: 音声エンジン世代が変わったためゲート／再生経路の証明を破棄しました（${reason}）。` +
				'再証明まで無送信にしています。';
		}
		if (hadProof || latched) this.gateAckCounters.proofDiscards += 1;
		const previous = this.suppression;
		const activityScreenDirect = this.activity.screenShareAudioDirect === true;
		const activityShareWanted = this.computeShareMainWanted() === true;
		if (
			(previous != null && (previous.audioShareWanted || live)) ||
			(previous == null && (activityScreenDirect || activityShareWanted))
		) {
			const counters = this.cumulativeShareProofCounters({});
			const suppressionCounters = this.cumulativeSuppressionCounters({});
			this.setSuppression({
				screenShareDirect: previous?.screenShareDirect ?? activityScreenDirect,
				audioShareWanted: activityShareWanted,
				audioShareDirectLive: false,
				audioShareSuppressed: false,
				suppressedSourceIds: [],
				suppressedPeakDb: -120,
				suppressedEpisodePeakDb: -120,
				suppressedRoutes: 0,
				// The discarded generation's suppression claim is
				// dead: until the new process re-reports, doubling
				// prevention is unproven, never carried as proven.
				suppressionVerdict: 'unproven',
				suppressionReason: 'engine-proof-discarded',
				suppressionGeneration: previous?.suppressionGeneration,
				suppressionStartedEvents: suppressionCounters.started,
				suppressionReleasedEvents: suppressionCounters.released,
				suppressionUnprovenEvents: suppressionCounters.unproven,
				overlapExcluded: previous?.overlapExcluded,
			overlapExcludedStartedEvents: suppressionCounters.overlapStarted,
				overlapExcludedReleasedEvents: suppressionCounters.overlapReleased,
				suppressionStaleReportsDiscarded: this.suppressionStaleReportsDiscarded,
				audioShareProofShareable: false,
				audioShareProofCode: 'engine-proof-discarded',
				audioShareProofReason:
					'音声エンジンが再起動したため分離証明を破棄しました。再証明まで直接音声共有を停止しています。',
				audioShareProofEvaluations: counters.evaluations,
				audioShareProofBlockedEvents: counters.blocked,
				audioShareProofResumedEvents: counters.resumed,
				audioShareProofAgeMs: null,
				audioShareProofStaleEvents: counters.stale,
				// Keep the discarded verdict's generation as
				// evidence (with the bumped engineGeneration and
				// the engine-proof-discarded code naming it dead);
				// dropping it made the generation read unknown
				// exactly at the discard the UI must show.
				audioShareProofGeneration: previous?.audioShareProofGeneration,
				audioShareProofDiscardedEvents: counters.discarded,
				audioShareSpawnAttempts: counters.spawnAttempts,
				audioShareSpawnFailures: counters.spawnFailures,
				...this.shareSpawnOpenCounterFields(counters, this.shareSpawnOpenLast({}, previous)),
				audioShareEngineWantedIntent: previous?.audioShareEngineWantedIntent,
				audioShareEngineCaptureNeeded: previous?.audioShareEngineCaptureNeeded,
				// Dead generation's gate verdict is discarded
				// with its proof: absent code, live false.
				audioShareSeparationProven: false,
				audioShareSendGateLive: false,
				audioShareSendGateRejectedEvents: this.audioShareSendGateRejectedEvents,
				audioShareSendGateLastRejection: this.audioShareSendGateLastRejection,
				audioShareMainWanted: activityShareWanted,
				audioShareCaptureLive: false,
				audioShareCaptureStopping: false,
				audioShareProofStopEvents: counters.proofStops,
				audioShareProofEpisode: counters.episode,
				engineGeneration: this.engineGeneration,
				atMs: Date.now(),
			});
		} else {
			this.setSuppression(null);
		}
		if (latched) this.notifyGateAckChange();
	}

	private spawnEngine(): boolean {
		if (this.child != null) return true;
		const binaryPath = locateStudioEngineBinary();
		this.binaryPath = binaryPath;
		if (binaryPath == null) {
			this.lastError = ENGINE_NOT_FOUND_ERROR;
			this.gateAckCounters.spawnFailures += 1;
			logger.warn('Studio engine binary not found; studio audio unavailable');
			this.discardEngineProof('engine binary not found');
			this.scheduleSpawnRetry();
			return false;
		}
		let child: ChildProcessWithoutNullStreams;
		try {
			// windowsHide MUST stay false: it maps to CREATE_NO_WINDOW +
			// STARTF_USESHOWWINDOW/SW_HIDE, and Windows applies that
			// SW_HIDE to the child's first ShowWindow. The engine owns
			// VST3 editor windows and vendor popups, so hiding the
			// spawn hid every editor (created but never visible). The
			// engine is a GUI-subsystem binary, so no console appears.
			// A .cmd/.bat path can only arrive via the explicit
			// FLUXER_STUDIO_ENGINE override (a wrapper script, e.g.
			// the fake engine in tests); Node refuses to spawn batch
			// files without a shell, so route exactly those through
			// one. The packaged studio-engine.exe spawns directly.
			if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(binaryPath)) {
				if (binaryPath.includes('"')) {
					throw new Error(`batch engine path must not contain a quote: ${binaryPath}`);
				}
				child = spawn(`"${binaryPath}"`, [], {
					stdio: ['pipe', 'pipe', 'pipe'],
					windowsHide: false,
					shell: true,
				});
			} else {
				child = spawn(binaryPath, [], {stdio: ['pipe', 'pipe', 'pipe'], windowsHide: false});
			}
		} catch (error) {
			this.lastError = `studio-engine の起動に失敗しました: ${error instanceof Error ? error.message : String(error)}`;
			this.gateAckCounters.spawnFailures += 1;
			logger.warn('Failed to spawn studio engine', {binaryPath, message: this.lastError});
			this.discardEngineProof('engine spawn failed');
			this.scheduleSpawnRetry();
			return false;
		}
		this.child = child;
		this.intentionalStop = false;
		this.stoppingChild = null;
		this.killReason = null;
		this.ready = false;
		this.fixedInputError = null;
		this.lastPcmAtMs = Date.now();
		this.latencyDiagnostics = null;
		// New generation: any verdict from the previous
		// process is discarded (blocked/unknown if a share
		// was wanted), counters retained cumulatively.
		this.discardEngineProof('engine spawned');
		this.lastPcmAtByBus.clear();
		this.pcmGapMaxMsByBus.clear();
		this.stderrBuffer = '';
		this.pcmBuffer = Buffer.alloc(0);
		this.lastSeqByBus.clear();
		this.lastConfigureJson = null;
		this.lastConfigureProfile = null;
		this.lastConfigureFingerprint = null;
		this.lastActivityJson = null;
		this.lastEngineGateAck = null;
		this.lastEngineScreenAck = null;
		// gateSeqCounter/lastSentGateSeq are NOT reset: they
		// are main-owned and monotonic across engine restarts,
		// so an ack from the previous process can never match
		// the new process's gate proof by seq collision.
		// Latch itself survives the restart (owner state); only
		// the self-recovery throttle resets so the first ack
		// from the new process re-proves immediately.
		this.gateAckRecoveryAtMs = 0;
		this.spawnFailed = false;
		this.loadedSlotIds.clear();
		this.loadingSlotIds.clear();
		this.editorOpeningSlotIds.clear();
		this.failedSlotIds.clear();
		this.slotFaultReasons.clear();
		this.diagBySlotId.clear();
		child.stdout.on('data', (chunk: Buffer) => this.handlePcmChunk(chunk, child));
		child.stderr.on('data', (chunk: Buffer) => this.handleStderrChunk(chunk, child));
		child.stdin.on('error', () => undefined); // EPIPE on engine death is expected
		// Bounded stdin for THIS generation: write() returning
		// false means Node accepted the line and the engine is
		// behind; the writer then holds only the latest intent
		// per kind until 'drain'. A stale child's drain can never
		// flush the new generation's tail.
		this.stdinWriter.attach({
			write: (line) => {
				try {
					return child.stdin.write(line) ? 'written' : 'backpressured';
				} catch (error) {
					logger.warn('Failed to write studio engine command', {
						message: error instanceof Error ? error.message : String(error),
					});
					return 'failed';
				}
			},
		});
		child.stdin.on('drain', () => {
			if (this.child === child) this.stdinWriter.drain();
		});
		child.on('error', (error) => {
			// Spawn failure (ENOENT/EACCES/wrong arch) before
			// ready: no plug-in ran, so no crash strike may be
			// recorded for an innocent slot.
			if (this.child === child && !this.ready) this.spawnFailed = true;
			this.lastError = `studio-engine エラー: ${error.message}`;
			logger.warn('Studio engine process error', {message: error.message});
		});
		child.on('exit', (code, signal) => this.handleExit(child, code, signal));
		// Spawn failure (ENOENT/EACCES/wrong arch) emits 'error'+'close'
		// but no 'exit'; without this the dead child blocks respawn.
		child.on('close', (code, signal) => this.handleExit(child, code, signal));
		logger.info('Studio engine spawned', {binaryPath, pid: child.pid});
		// stdin order is owned by the writer: configure/activity land
		// before any editor even if the engine is still starting up
		// or the configure itself backpressures the pipe.
		this.sendConfigure();
		this.sendActivity();
		// Replay editor opens that were queued while the previous
		// process was stopping/restarting, and reopen editors that
		// were open when it died: their windows died with it.
		for (const slotId of new Set([...this.openEditorSlotIds, ...this.pendingEditorSlotIds])) {
			this.pendingEditorSlotIds.add(slotId);
			this.sendOpenEditor(slotId, true);
		}
		this.armStartupTimer(child);
		this.armPcmWatchdog(child);
		return true;
	}

	/** Hung startup (no ready event) must not wedge the engine forever. */
	private armStartupTimer(child: ChildProcessWithoutNullStreams): void {
		if (this.startupTimer != null) clearTimeout(this.startupTimer);
		this.startupTimer = setTimeout(() => {
			this.startupTimer = null;
			if (this.child !== child || this.ready || this.stoppingChild === child) return;
			this.killReason =
				`studio-engine が起動しませんでした（${Math.round(this.startupTimeoutMs / 1000)}秒以内に ready がありません）。再起動します。`;
			this.lastError = this.killReason;
			logger.warn('Studio engine startup timeout', {timeoutMs: this.startupTimeoutMs});
			try {
				child.kill();
			} catch {
				// Already gone; handleExit still runs.
			}
		}, this.startupTimeoutMs);
		this.startupTimer.unref?.();
	}

	/**
	 * PCM watchdog: while a destination is live the engine emits a
	 * frame every 5 ms, so a multi-second gap means a wedged audio
	 * loop (deadlocked plugin, hung capture) that would otherwise
	 * present as silent dead air with a green "running" status.
	 * Kill it; handleExit restarts with backoff. Monitor-only
	 * (studio UI visible, no destination) emits no PCM and is exempt.
	 */
	private armPcmWatchdog(child: ChildProcessWithoutNullStreams): void {
		if (this.pcmWatchdogTimer != null) clearInterval(this.pcmWatchdogTimer);
		const intervalMs = Math.max(50, Math.min(1000, Math.floor(this.pcmWatchdogMs / 2)));
		this.pcmWatchdogTimer = setInterval(() => {
			if (this.child !== child || !this.ready || this.stoppingChild === child) return;
			if (!this.audioDestinationLive()) return;
			if (Date.now() - this.lastPcmAtMs <= this.pcmWatchdogMs) return;
			this.killReason =
				'studio-engine から音声フレームが途絶えました（PCM watchdog）。再起動します。';
			this.lastError = this.killReason;
			logger.warn('Studio engine PCM watchdog fired', {
				silentMs: Date.now() - this.lastPcmAtMs,
				watchdogMs: this.pcmWatchdogMs,
			});
			if (this.pcmWatchdogTimer != null) clearInterval(this.pcmWatchdogTimer);
			this.pcmWatchdogTimer = null;
			try {
				child.kill();
			} catch {
				// Already gone; handleExit still runs.
			}
		}, intervalMs);
		this.pcmWatchdogTimer.unref?.();
	}

	private stopChild(): void {
		const child = this.child;
		if (child == null || this.stoppingChild === child) return;
		this.intentionalStop = true;
		this.stoppingChild = child;
		// Proof dies at stop request, not at exit: until the
		// process actually ends (kill timer if it hangs) its
		// stored Proven would otherwise stay fresh, its PCM
		// keep forwarding, and a late suppression report
		// resurrect the bridge enable from a dying process.
		this.discardEngineProof('engine stopping');
		this.send({type: 'shutdown'}, 'shutdown');
		if (this.killTimer != null) clearTimeout(this.killTimer);
		this.killTimer = setTimeout(() => {
			this.killTimer = null;
			if (this.child === child) {
				try {
					child.kill();
				} catch {
					// Already gone.
				}
			}
		}, SHUTDOWN_KILL_AFTER_MS);
		this.killTimer.unref?.();
	}

	private crashSuspects(): {culprit: string | null; suspects: Array<string>} {
		return identifyCrashCulprit(this.profile, {
			loadedSlotIds: this.loadedSlotIds,
			loadingSlotIds: this.loadingSlotIds,
			editorOpeningSlotIds: this.editorOpeningSlotIds,
			openEditorSlotIds: this.openEditorSlotIds,
			failedSlotIds: this.failedSlotIds,
			diagBySlotId: this.diagBySlotId,
		});
	}

	/**
	 * Restart with exponential backoff. The fast budget
	 * (MAX_RESTARTS) bounds crash-loop churn, but exhausting
	 * it must not latch a live call at permanent no-send
	 * until rejoin: while the engine is still wanted, retries
	 * continue at the capped delay (counted), exactly like
	 * spawn-failure retry. Function over stability: a wedged
	 * plugin crash-looping every 30 s with explicit no-send
	 * between attempts still recovers the moment the cause
	 * clears, instead of never.
	 */
	private scheduleRestart(reason: string): void {
		if (this.restartCount >= MAX_RESTARTS) {
			this.restartBudgetRetries += 1;
			this.lastError = `${reason} 再起動上限（${MAX_RESTARTS}回）到達後も上限間隔で再試行中です（${this.restartBudgetRetries}回目）。`;
			logger.warn('Studio engine restart budget exhausted; capped retry continues while wanted', {
				restartBudgetRetries: this.restartBudgetRetries,
			});
			this.openEditorSlotIds.clear();
			this.pendingEditorSlotIds.clear();
			this.clearAllEditorOpenDeadlines();
			this.clearRestartTimer();
			this.restartTimer = setTimeout(() => {
				this.restartTimer = null;
				if (this.wantsEngine() && this.child == null) this.spawnEngine();
			}, this.restartMaxDelayMs);
			this.restartTimer.unref?.();
			return;
		}
		this.restartCount += 1;
		const delay = Math.min(RESTART_BASE_DELAY_MS * 2 ** (this.restartCount - 1), this.restartMaxDelayMs);
		this.clearRestartTimer();
		this.restartTimer = setTimeout(() => {
			this.restartTimer = null;
			if (this.wantsEngine() && this.child == null) this.spawnEngine();
		}, delay);
		this.restartTimer.unref?.();
	}

	/**
	 * Spawn-failure retry: capped backoff, NO budget stop and
	 * no strike. No plug-in ran, so exhausting the crash
	 * restart budget here would fix a live call into
	 * permanent no-send for a transient missing/locked
	 * binary; while the engine is wanted, recovery keeps
	 * trying at the cap and picks the binary up when it
	 * appears. Crash restarts stay budget-bounded.
	 */
	private scheduleSpawnRetry(): void {
		if (!this.wantsEngine() || this.child != null || this.restartTimer != null) return;
		this.spawnRetryCount += 1;
		this.gateAckCounters.spawnRetries += 1;
		const delay = Math.min(
			RESTART_BASE_DELAY_MS * 2 ** Math.min(this.spawnRetryCount - 1, 6),
			RESTART_MAX_DELAY_MS,
		);
		this.restartTimer = setTimeout(() => {
			this.restartTimer = null;
			if (this.wantsEngine() && this.child == null) this.spawnEngine();
		}, delay);
		this.restartTimer.unref?.();
	}

	private handleExit(child: ChildProcessWithoutNullStreams, code: number | null, signal: string | null): void {
		if (this.child !== child) return;
		this.child = null;
		// Pending stdin dies with its generation (counted); the
		// next process gets the latest profile/activity/editor
		// opens re-sent from owner state below, dedupe reset.
		this.stdinWriter.detach();
		// Partial PCM frame / stderr line from the dead process
		// must not be completed by the next process's bytes.
		this.pcmBuffer = Buffer.alloc(0);
		this.stderrBuffer = '';
		this.ready = false;
		this.levels = null;
		this.latency = null;
		this.latencyDiagnostics = null;
		this.discardEngineProof('engine exited');
		this.silenceWarnings.clear();
		this.lastConfigureJson = null;
		this.lastConfigureProfile = null;
		this.lastConfigureFingerprint = null;
		this.lastActivityJson = null;
		this.lastEngineGateAck = null;
		this.lastEngineScreenAck = null;
		this.wakeGateAckWaiters();
		if (this.stableTimer != null) clearTimeout(this.stableTimer);
		this.stableTimer = null;
		if (this.killTimer != null) clearTimeout(this.killTimer);
		this.killTimer = null;
		if (this.startupTimer != null) clearTimeout(this.startupTimer);
		this.startupTimer = null;
		if (this.pcmWatchdogTimer != null) clearInterval(this.pcmWatchdogTimer);
		this.pcmWatchdogTimer = null;
		this.clearAllEditorOpenDeadlines();
		if (this.stoppingChild === child) this.stoppingChild = null;
		const killReason = this.killReason;
		this.killReason = null;
		if (this.intentionalStop || !this.wantsEngine()) {
			logger.info('Studio engine stopped', {code, signal});
			if (this.wantsEngine()) {
				// Re-activated (or an editor opened) while the old
				// process was shutting down: respawn immediately and
				// replay the latest profile/activity/editor opens,
				// or the engine would stay stopped in-call and the
				// editor request would be lost with the old process.
				this.intentionalStop = false;
				this.spawnEngine();
			} else {
				this.openEditorSlotIds.clear();
				this.pendingEditorSlotIds.clear();
			}
			return;
		}
		// Unexpected exit while wanted. Identification is by
		// elimination + breadcrumbs only (identifyCrashCulprit):
		// loaded/non-bypassed/non-blacklisted/active suspects, a
		// single editor-opening/loading breadcrumb, or a sole
		// suspect. Watchdog/startup kills, clean exit 0 and spawn
		// failures never strike. Repeated UNKNOWN crashes isolate
		// the suspects at runtime (fault via runtime-only
		// blacklist keys in configure, never in the profile):
		// their track is silent with a ! badge, the call survives;
		// explicit editor open or 30 s stable clears isolation.
		const spawnFailed = this.spawnFailed;
		this.spawnFailed = false;
		const cleanExit = code === 0 && signal == null;
		const reason =
			killReason ??
			(spawnFailed
				? (this.lastError ?? 'studio-engine の起動に失敗しました。')
				: `studio-engine が予期せず終了しました (code=${code ?? 'null'}, signal=${signal ?? 'null'})`);
		if (killReason == null && !spawnFailed && !cleanExit) {
			const {culprit, suspects} = this.crashSuspects();
			if (culprit != null) {
				this.unknownCrashCount = 0;
				const strikeReason = `プラグインのクラッシュと特定しました（スロット ${culprit}）: ${reason}`;
				logger.warn('Studio engine crash culprit identified', {slotId: culprit, code, signal});
				const updated = this.callbacks.onBlacklistSlots?.([culprit], strikeReason);
				if (updated != null) this.profile = updated;
			} else if (suspects.length > 1) {
				this.unknownCrashCount += 1;
				logger.warn('Studio engine crash culprit unknown', {
					suspects,
					unknownCrashCount: this.unknownCrashCount,
				});
				if (this.unknownCrashCount >= 2) {
					for (const slotId of suspects) this.isolatedSlotIds.add(slotId);
					this.isolationVersion += 1;
					logger.warn('Isolating crash suspects at runtime (not blacklisted)', {
						isolatedSlotIds: [...this.isolatedSlotIds],
					});
				}
			}
		}
		this.lastError = reason;
		logger.warn('Studio engine exited unexpectedly', {code, signal, restartCount: this.restartCount});
		if (spawnFailed) {
			this.gateAckCounters.spawnFailures += 1;
			this.scheduleSpawnRetry();
		} else {
			this.scheduleRestart(reason);
		}
	}

	private handleStderrChunk(chunk: Buffer, child?: ChildProcessWithoutNullStreams): void {
		// Events from a previous engine process (buffered pipe
		// data delivered after respawn) prove nothing about
		// the current process: drop them whole.
		if (child != null && this.child !== child) return;
		this.stderrBuffer += chunk.toString('utf8');
		let newline = this.stderrBuffer.indexOf('\n');
		while (newline >= 0) {
			const line = this.stderrBuffer.slice(0, newline).trim();
			this.stderrBuffer = this.stderrBuffer.slice(newline + 1);
			if (line.length > 0) this.handleEventLine(line);
			newline = this.stderrBuffer.indexOf('\n');
		}
		// Guard against an engine spewing newline-free garbage.
		if (this.stderrBuffer.length > 1024 * 1024) this.stderrBuffer = '';
	}

	private handleEventLine(line: string): void {
		const event = parseEngineEvent(line);
		if (event == null) {
			logger.debug('Studio engine log', {line});
			return;
		}
		this.applyEngineEvent(event);
	}

	private applyEngineEvent(event: StudioEngineEvent): void {
		switch (event.type) {
			case 'ready': {
				this.ready = true;
				this.spawnRetryCount = 0;
				this.version = event.version;
				this.platform = event.platform;
				this.lastError = null;
				this.lastErrorSource = null;
				this.lastPcmAtMs = Date.now();
				if (this.startupTimer != null) clearTimeout(this.startupTimer);
				this.startupTimer = null;
				if (this.stableTimer != null) clearTimeout(this.stableTimer);
				this.stableTimer = setTimeout(() => {
					this.stableTimer = null;
					this.restartCount = 0;
					this.unknownCrashCount = 0;
					if (this.isolatedSlotIds.size > 0) {
						this.isolatedSlotIds.clear();
						this.isolationVersion += 1;
						this.sendConfigure();
					}
				}, STABLE_AFTER_MS);
				this.stableTimer.unref?.();
				logger.info('Studio engine ready', {version: event.version, platform: event.platform});
				break;
			}
			case 'levels':
				this.levels = mergeLevelsDiagnostics(this.levels, event);
				if (event.chainSlots != null) {
					for (const diag of event.chainSlots) {
						this.diagBySlotId.set(diag.slotId, {
							loaded: diag.loaded,
							bypassed: diag.bypassed,
							failed: diag.failed,
						});
						if (diag.loaded) this.loadedSlotIds.add(diag.slotId);
						if (diag.failed) {
							this.failedSlotIds.add(diag.slotId);
							if (!this.slotFaultReasons.has(diag.slotId) && !this.isolatedSlotIds.has(diag.slotId)) {
								this.slotFaultReasons.set(
									diag.slotId,
									'プラグインが故障状態です（このトラックは無音。再試行できます）',
								);
							}
						}
					}
				}
				break;
			case 'silence-warning':
				if (event.silent) {
					this.silenceWarnings.set(event.source, {
						source: event.source,
						silent: true,
						message: event.message,
						...(event.kind != null ? {kind: event.kind} : {}),
						...(event.framesCaptured != null
							? {framesCaptured: event.framesCaptured}
							: {}),
						...(event.lastFrameAgeMs !== undefined
							? {lastFrameAgeMs: event.lastFrameAgeMs}
							: {}),
					});
				} else {
					this.silenceWarnings.delete(event.source);
				}
				// Fixed-track capture fault (missing or frame-
				// stalled) is Master explicit no-send, not a mere
				// silence badge: latch fixedInputError so the
				// activity block ORs masterSendBlocked and the
				// bridge state deactivates Master. The engine
				// also emits error/capture-recovered for the
				// same transition; this keeps the latch correct
				// even if only the warning arrives. Recovery
				// (frames advancing again) clears it.
				if (
					event.source === 'voice-mic' &&
					(event.kind === 'capture-stalled' ||
						event.kind === 'capture-missing' ||
						event.kind === 'recovered')
				) {
					const nextError = event.silent ? event.message : null;
					if (this.fixedInputError !== nextError) {
						this.fixedInputError = nextError;
						this.sendActivity();
					}
				}
				break;
			case 'suppression-state': {
				if (
					!this.acceptSuppressionReport({
						complete: event.suppressionReportComplete === true,
						sendGateRejection: event.audioShareSendGateRejection ?? null,
						seq: event.suppressionReportSeq,
						generation: event.suppressionGeneration,
						proofGeneration: event.audioShareProofGeneration,
						proofEpisode: event.audioShareProofEpisode,
						proofCode: event.audioShareProofCode,
						verdict: event.suppressionVerdict,
						captureLive: event.audioShareCaptureLive,
						captureStopping: event.audioShareCaptureStopping,
						directLive: event.audioShareDirectLive,
						overlapExcluded: event.overlapExcluded,
						proofAgeMs: event.audioShareProofAgeMs ?? null,
						fingerprint: this.suppressionReportFingerprint(event),
						emittedAtMs: event.suppressionReportEmittedAtMs, emittedMonoMs: event.suppressionReportEmittedMonoMs,
						counters: this.suppressionCounterPairs(event),
						counterValues: this.suppressionCounterValues(event),
					})
				) {
					break;
				}
				const reconciled = reconcileSuppressionVerdict({
					verdict: event.suppressionVerdict ?? 'unproven',
					reason: event.suppressionReason ?? 'suppression-report-incomplete',
					screenShareDirect: event.screenShareDirect,
					audioShareWanted: event.audioShareWanted,
					audioShareDirectLive: event.audioShareDirectLive,
					audioShareSuppressed: event.audioShareSuppressed,
					audioShareCaptureStopping: event.audioShareCaptureStopping,
					suppressedSourceIds: event.suppressedSourceIds,
					suppressedRoutes: event.suppressedRoutes,
					suppressedPeakDb: event.suppressedPeakDb,
					suppressedEpisodePeakDb: event.suppressedEpisodePeakDb ?? -120,
				});
				const suppressionCounters = this.cumulativeSuppressionCounters({
					started: event.suppressionStartedEvents,
					released: event.suppressionReleasedEvents,
					unproven: event.suppressionUnprovenEvents,
					overlapStarted: event.overlapExcludedStartedEvents,
					overlapReleased: event.overlapExcludedReleasedEvents,
				});
				const proofCounters = this.cumulativeShareProofCounters({
					evaluations: event.audioShareProofEvaluations,
					blocked: event.audioShareProofBlockedEvents,
					resumed: event.audioShareProofResumedEvents,
					stale: event.audioShareProofStaleEvents,
					discarded: event.audioShareProofDiscardedEvents,
					spawnAttempts: event.audioShareSpawnAttempts,
					spawnFailures: event.audioShareSpawnFailures,
					...this.shareSpawnOpenCounterRaw(event),
					proofStops: event.audioShareProofStopEvents,
					episode: event.audioShareProofEpisode,
				});
				this.setSuppression({
					screenShareDirect: event.screenShareDirect,
					audioShareWanted: event.audioShareWanted,
					audioShareDirectLive: event.audioShareDirectLive,
					audioShareSuppressed: event.audioShareSuppressed,
					suppressedSourceIds: event.suppressedSourceIds,
					suppressedPeakDb: event.suppressedPeakDb,
					suppressedEpisodePeakDb: event.suppressedEpisodePeakDb ?? -120,
					suppressedRoutes: event.suppressedRoutes,
					suppressionVerdict: reconciled.verdict,
					suppressionReason: reconciled.reason,
					suppressionGeneration: event.suppressionGeneration,
					suppressionReportSeq: event.suppressionReportSeq,
					suppressionStartedEvents: suppressionCounters.started,
					suppressionReleasedEvents: suppressionCounters.released,
					suppressionUnprovenEvents: suppressionCounters.unproven,
					overlapExcluded: event.overlapExcluded,
					overlapExcludedStartedEvents: suppressionCounters.overlapStarted,
					overlapExcludedReleasedEvents: suppressionCounters.overlapReleased,
					suppressionStaleReportsDiscarded: this.suppressionStaleReportsDiscarded,
					audioShareProofShareable: event.audioShareProofShareable,
					audioShareProofCode: event.audioShareProofCode,
					audioShareProofReason: event.audioShareProofReason,
					audioShareProofEvaluations: proofCounters.evaluations,
					audioShareProofBlockedEvents: proofCounters.blocked,
					audioShareProofResumedEvents: proofCounters.resumed,
					audioShareProofAgeMs: event.audioShareProofAgeMs ?? null,
					audioShareProofStaleEvents: proofCounters.stale,
					audioShareProofGeneration: event.audioShareProofGeneration,
					audioShareProofDiscardedEvents: proofCounters.discarded,
					audioShareSpawnAttempts: proofCounters.spawnAttempts,
					audioShareSpawnFailures: proofCounters.spawnFailures,
					...this.shareSpawnOpenCounterFields(
						proofCounters,
						this.shareSpawnOpenLast(event, this.suppression),
					),
					audioShareEngineWantedIntent: event.audioShareEngineWantedIntent,
					audioShareEngineCaptureNeeded: event.audioShareEngineCaptureNeeded,
					audioShareCaptureLive: event.audioShareCaptureLive,
					audioShareCaptureStopping: event.audioShareCaptureStopping,
					audioShareSeparationProven: event.audioShareSeparationProven,
					audioShareCaptureEstablished: event.audioShareCaptureEstablished,
					audioShareSendGate: event.audioShareSendGate,
					audioShareSendGateLive: event.audioShareSendGateLive,
					audioShareSendGateRejection: event.audioShareSendGateRejection ?? null,
					audioShareSendGateRejectedEvents: this.audioShareSendGateRejectedEvents,
					audioShareSendGateLastRejection: this.audioShareSendGateLastRejection,
					audioShareCaptureActivity: event.audioShareCaptureActivity,
					identityRefusals: event.identityRefusals,
					identityRefusalNotSelected: event.identityRefusalNotSelected,
					identityRefusalExited: event.identityRefusalExited,
					identityRefusalPidReused: event.identityRefusalPidReused,
					identityRefusalOwnTree: event.identityRefusalOwnTree,
					identityRefusalUnverified: event.identityRefusalUnverified,
					identityRefusalNameMismatch: event.identityRefusalNameMismatch,
					identityRefusalNameMissing: event.identityRefusalNameMissing,
					identityRefusalOther: event.identityRefusalOther,
					identityRefusalLastKind: event.identityRefusalLastKind,
					identityRefusalLastErrorCode: event.identityRefusalLastErrorCode,
					identityProbeOk: event.identityProbeOk,
					identityProbeSyncFallback: event.identityProbeSyncFallback,
					identityProbeOpenProcess: event.identityProbeOpenProcess,
					identityProbeWait: event.identityProbeWait,
					identityProbeExitCode: event.identityProbeExitCode,
					identityProbeProcessTimes: event.identityProbeProcessTimes,
					identityProbeCreationMissing: event.identityProbeCreationMissing,
					identityProbeImageQuery: event.identityProbeImageQuery,
					identityProbeImageMissing: event.identityProbeImageMissing,
					identityProbeOwnPidMissing: event.identityProbeOwnPidMissing,
					identityProbeNoSnapshot: event.identityProbeNoSnapshot,
					identityProbeLastStage: event.identityProbeLastStage,
					fixedFaderGainDb: event.fixedFaderGainDb,
					fixedSendGainDb: event.fixedSendGainDb,
					fixedSendEffectiveGainDb: event.fixedSendEffectiveGainDb,
					busFaderGainDb: event.busFaderGainDb,
					fixedSendRecentPeakDb: event.fixedSendRecentPeakDb,
					fixedSendPeakDb: event.fixedSendPeakDb,
					fixedStripMuted: event.fixedStripMuted,
					additionalToBus: event.additionalToBus,
					busMuted: event.busMuted,
					additionalSendGainDb: event.additionalSendGainDb,
					additionalSendPeakDb: event.additionalSendPeakDb,
					additionalSendRecentPeakDb: event.additionalSendRecentPeakDb,
					additionalSendRecentWindowMs: event.additionalSendRecentWindowMs,
					discordMasterOnlyFallbackFrames: event.discordMasterOnlyFallbackFrames,
					fixedSendRecentWindowMs: event.fixedSendRecentWindowMs,
					audioShareProofStopEvents: proofCounters.proofStops,
					audioShareProofEpisode: proofCounters.episode,
					suppressionReportEmittedAtMs: event.suppressionReportEmittedAtMs,
					suppressionReportEmittedMonoMs: event.suppressionReportEmittedMonoMs,
					engineGeneration: this.engineGeneration,
					// Freshness anchors to engine emission, not
					// pipe receipt: a queued snapshot is as old
					// as its emission stamp says.
					// Wall stamp is display; age decides on mono.
					atMs: Math.min(event.suppressionReportEmittedAtMs ?? Date.now(), Date.now()),
				}, this.lastAcceptedSuppressionAgeAtReceiptMs);
				break;
			}
			case 'latency':
				// Engine chain state is authoritative for loading
				// placeholders (plugin-loading events only cover
				// preload requests): sync so the 読込中 badge
				// cannot stick or miss a reload.
				this.loadingSlotIds = new Set(
					event.slots.filter((slot) => slot.loading === true).map((slot) => slot.slotId),
				);
				this.latency = {
					totalSamples: event.totalSamples,
					totalMs: event.totalMs,
					path: event.path,
					slots: event.slots,
				};
				// Log the declared/estimated breakdown whenever it
				// changes (chain rebuild, plug-in latency change,
				// compensation setting). Compensation method itself
				// is unchanged; this is diagnostics only.
				logger.info('Studio latency path (plug-in-declared + design estimate, not measured total)', {
					pluginTotalMs: event.totalMs,
					voicePluginMs: event.path?.voicePluginMs ?? null,
					masterPluginMs: event.path?.masterPluginMs ?? null,
					compensationMs: event.path?.compensationMs ?? null,
					estimatedVoiceMs: event.path?.estimatedVoiceMs ?? null,
					estimatedLiveMs: event.path?.estimatedLiveMs ?? null,
					slots: event.slots.map((slot) => ({
						slotId: slot.slotId,
						chain: slot.chain ?? null,
						latencyMs: slot.latencySamples / 48,
						latencySamples: slot.latencySamples,
						failed: slot.failed,
						bypassed: slot.bypassed ?? false,
					})),
				});
				break;
			case 'latency-diagnostics': {
				// Order first, fold second: a stale (seq/generation
				// regressing) diagnostics report must not fold its
				// proof counters (regression folding would double
				// count) nor replace the suppression snapshot.
				// A report carrying no suppression identity at all
				// (old engine) is latency-only and always accepted
				// as such; it never touches suppression state.
				const suppressionReportPresent = event.suppressionReportPresent === true;
				// Diagnostic fold is independent of suppression
				// acceptance (.94): hopPeaks / capture frames /
				// send diagnostics / counter displays fold on
				// seq advance alone, so a proof lockout cannot
				// freeze them. Proof/suppression fields below
				// still require reportAccepted, and anchor
				// counter raws never move here (transition
				// funding deltas stay against accepted raws).
				const diagSeq = event.suppressionReportSeq;
				const diagFresh =
					!suppressionReportPresent ||
					(diagSeq != null &&
						(this.lastDiagFoldSeq == null || diagSeq > this.lastDiagFoldSeq));
				if (diagFresh && diagSeq != null) this.lastDiagFoldSeq = diagSeq;
				// Freshness stamp moves only on a diagFresh fold
				// that actually carries send-diag values; a
				// discarded/carryover report never re-stamps the
				// retained Bus recent / fallback values as fresh.
				if (
					diagFresh &&
					(event.fixedSendRecentPeakDb != null ||
						event.additionalSendRecentPeakDb != null ||
						event.discordMasterOnlyFallbackFrames != null ||
						event.busFaderGainDb != null)
				) {
					this.sendDiagFoldAtMs = Date.now();
					this.sendDiagFoldMonoMs = performance.now();
				}
				const reportAccepted =
					!suppressionReportPresent ||
					this.acceptSuppressionReport({
						// Retiring evidence rides this snapshot:
						// a partial/contradictory retiring tuple
						// makes the whole report incomplete
						// (discard + downgrade), never fresh
						// proof beside broken stop evidence.
						complete:
							event.suppressionReportComplete === true &&
							retiringDiagnosticsConsistent(event),
						incompleteReason:
							event.suppressionReportComplete === true &&
							!retiringDiagnosticsConsistent(event)
								? 'retiring-diagnostics-inconsistent'
								: null,
						sendGateRejection: event.audioShareSendGateRejection ?? null,
						seq: event.suppressionReportSeq,
						generation: event.suppressionGeneration,
						proofGeneration: event.audioShareProofGeneration,
						proofEpisode: event.audioShareProofEpisode,
						proofCode: event.audioShareProofCode,
						verdict: event.suppressionVerdict,
						captureLive: event.audioShareCaptureLive,
						captureStopping: event.audioShareCaptureStopping,
						directLive: event.audioShareDirectLive,
						overlapExcluded: event.overlapExcluded,
						retiringReaped: event.retiringCaptureReapedEvents,
						retiringPendingMs: event.retiringCapturePendingMs,
						sharePendingMs: event.shareCaptureStopPendingMs,
						proofAgeMs: event.audioShareProofAgeMs ?? null,
						fingerprint: this.suppressionReportFingerprint(event),
						emittedAtMs: event.suppressionReportEmittedAtMs, emittedMonoMs: event.suppressionReportEmittedMonoMs,
						counters: this.suppressionCounterPairs(event),
						counterValues: this.suppressionCounterValues(event),
					});
				const proofCounters = this.cumulativeShareProofCounters(
					reportAccepted
						? {
								evaluations: event.audioShareProofEvaluations,
								blocked: event.audioShareProofBlockedEvents,
								resumed: event.audioShareProofResumedEvents,
								stale: event.audioShareProofStaleEvents,
								discarded: event.audioShareProofDiscardedEvents,
								spawnAttempts: event.audioShareSpawnAttempts,
								spawnFailures: event.audioShareSpawnFailures,
								...this.shareSpawnOpenCounterRaw(event),
								proofStops: event.audioShareProofStopEvents,
								episode: event.audioShareProofEpisode,
							}
						: {},
				);
				const suppressionDiagCounters =
					suppressionReportPresent && reportAccepted
						? this.cumulativeSuppressionCounters({
								started: event.suppressionStartedEvents,
								released: event.suppressionReleasedEvents,
								unproven: event.suppressionUnprovenEvents,
								overlapStarted: event.overlapExcludedStartedEvents,
								overlapReleased: event.overlapExcludedReleasedEvents,
							})
						: this.cumulativeSuppressionCounters({});
				// Counter/state fields riding the diagnostics
				// snapshot obey the same acceptance as the
				// suppression tuple: a discarded (stale /
				// incomplete / contradictory) report must not
				// move capture-frame or retiring counters
				// backwards, resurrect a stop-pending age, or
				// make the reaped evidence vanish. Capture
				// age/stalled latches obey the same acceptance:
				// they previously escaped it, so a discarded
				// contradictory diagnostics report could still
				// flip a stall latch or age. The reaped
				// count is cumulative across engine processes
				// (base folded on discard, raw never regresses).
				const prevDiag = this.latencyDiagnostics;
				if (diagFresh && event.retiringCaptureReapedEvents != null && reportAccepted) {
					this.retiringReapedSeen = true;
					this.retiringReapedRaw = Math.max(
						this.retiringReapedRaw,
						event.retiringCaptureReapedEvents,
					);
				}
				const retiringReapedEvents = Math.max(
					prevDiag?.retiringCaptureReapedEvents ?? 0,
					this.retiringReapedSeen ? this.retiringReapedBase + this.retiringReapedRaw : 0,
					diagFresh && event.retiringCaptureReapedEvents != null
						? this.retiringReapedBase + event.retiringCaptureReapedEvents
						: 0,
				) || undefined;
				this.latencyDiagnostics = {
					tickLateMs: event.tickLateMs,
					captureRingMs: event.captureRingMs,
					captureRingMicMs: event.captureRingMicMs,
					captureRingInputMs: event.captureRingInputMs,
					engineProcessMsMax: event.engineProcessMsMax,
					...(diagFresh && event.hopPeaks != null ? {hopPeaks: event.hopPeaks} : prevDiag?.hopPeaks != null ? {hopPeaks: prevDiag.hopPeaks} : {}),
					...(diagFresh && event.pcmWriterDroppedBlocks != null ? {pcmWriterDroppedBlocks: event.pcmWriterDroppedBlocks} : prevDiag?.pcmWriterDroppedBlocks != null ? {pcmWriterDroppedBlocks: prevDiag.pcmWriterDroppedBlocks} : {}),
					...(diagFresh && event.pcmWriterDroppedBytes != null ? {pcmWriterDroppedBytes: event.pcmWriterDroppedBytes} : prevDiag?.pcmWriterDroppedBytes != null ? {pcmWriterDroppedBytes: prevDiag.pcmWriterDroppedBytes} : {}),
					// Cumulative counters obey the same acceptance as
					// capture counters: a discarded report must not
					// move them backwards or make them vanish.
					...(diagFresh && event.tickLateCount != null
						? {tickLateCount: event.tickLateCount}
						: prevDiag?.tickLateCount != null
							? {tickLateCount: prevDiag.tickLateCount}
							: {}),
					...(diagFresh && event.tickLateTotalMs != null
						? {tickLateTotalMs: event.tickLateTotalMs}
						: prevDiag?.tickLateTotalMs != null
							? {tickLateTotalMs: prevDiag.tickLateTotalMs}
							: {}),
					...(diagFresh && event.tickLateLostTicks != null
						? {tickLateLostTicks: event.tickLateLostTicks}
						: prevDiag?.tickLateLostTicks != null
							? {tickLateLostTicks: prevDiag.tickLateLostTicks}
							: {}),
					...(diagFresh && event.editorLoadAttempts != null
						? {editorLoadAttempts: event.editorLoadAttempts}
						: prevDiag?.editorLoadAttempts != null
							? {editorLoadAttempts: prevDiag.editorLoadAttempts}
							: {}),
					...(diagFresh && event.editorLoadAttemptEvictions != null
						? {editorLoadAttemptEvictions: event.editorLoadAttemptEvictions}
						: prevDiag?.editorLoadAttemptEvictions != null
							? {editorLoadAttemptEvictions: prevDiag.editorLoadAttemptEvictions}
							: {}),
					...(diagFresh && event.fixedCaptureFrames != null
						? {fixedCaptureFrames: Math.max(prevDiag?.fixedCaptureFrames ?? 0, event.fixedCaptureFrames)}
						: prevDiag?.fixedCaptureFrames != null
							? {fixedCaptureFrames: prevDiag.fixedCaptureFrames}
							: {}),
					...(diagFresh && event.fixedCaptureAgeMs !== undefined
						? {fixedCaptureAgeMs: event.fixedCaptureAgeMs}
						: prevDiag?.fixedCaptureAgeMs !== undefined
							? {fixedCaptureAgeMs: prevDiag.fixedCaptureAgeMs}
							: {}),
					...(diagFresh && event.fixedCaptureStalled != null
						? {fixedCaptureStalled: event.fixedCaptureStalled}
						: prevDiag?.fixedCaptureStalled != null
							? {fixedCaptureStalled: prevDiag.fixedCaptureStalled}
							: {}),
					...(diagFresh && event.additionalCaptureFrames != null
						? {additionalCaptureFrames: Math.max(prevDiag?.additionalCaptureFrames ?? 0, event.additionalCaptureFrames)}
						: prevDiag?.additionalCaptureFrames != null
							? {additionalCaptureFrames: prevDiag.additionalCaptureFrames}
							: {}),
					...(diagFresh && event.additionalCaptureAgeMs !== undefined
						? {additionalCaptureAgeMs: event.additionalCaptureAgeMs}
						: prevDiag?.additionalCaptureAgeMs !== undefined
							? {additionalCaptureAgeMs: prevDiag.additionalCaptureAgeMs}
							: {}),
					...(diagFresh && event.additionalCaptureStalled != null
						? {additionalCaptureStalled: event.additionalCaptureStalled}
						: prevDiag?.additionalCaptureStalled != null
							? {additionalCaptureStalled: prevDiag.additionalCaptureStalled}
							: {}),
					...(diagFresh && event.shareCaptureFrames != null
						? {shareCaptureFrames: Math.max(prevDiag?.shareCaptureFrames ?? 0, event.shareCaptureFrames)}
						: prevDiag?.shareCaptureFrames != null
							? {shareCaptureFrames: prevDiag.shareCaptureFrames}
							: {}),
					...(diagFresh && event.shareCaptureAgeMs !== undefined
						? {shareCaptureAgeMs: event.shareCaptureAgeMs}
						: prevDiag?.shareCaptureAgeMs !== undefined
							? {shareCaptureAgeMs: prevDiag.shareCaptureAgeMs}
							: {}),
					...(diagFresh && event.retiringCaptureCount != null
						? {retiringCaptureCount: event.retiringCaptureCount}
						: prevDiag?.retiringCaptureCount != null
							? {retiringCaptureCount: prevDiag.retiringCaptureCount}
							: {}),
					...(retiringReapedEvents != null
						? {retiringCaptureReapedEvents: retiringReapedEvents}
						: {}),
					...(reportAccepted && event.shareCaptureStopPendingMs !== undefined
						? {shareCaptureStopPendingMs: event.shareCaptureStopPendingMs}
						: prevDiag?.shareCaptureStopPendingMs !== undefined
							? {shareCaptureStopPendingMs: prevDiag.shareCaptureStopPendingMs}
							: {}),
					...(reportAccepted && event.retiringCapturePendingMs !== undefined
						? {retiringCapturePendingMs: event.retiringCapturePendingMs}
						: prevDiag?.retiringCapturePendingMs !== undefined
							? {retiringCapturePendingMs: prevDiag.retiringCapturePendingMs}
							: {}),
					...(diagFresh && event.retiringCaptureSource !== undefined
						? {retiringCaptureSource: event.retiringCaptureSource}
						: prevDiag?.retiringCaptureSource !== undefined
							? {retiringCaptureSource: prevDiag.retiringCaptureSource}
							: {}),
					...(diagFresh && event.retiringNoSendSources != null
						? {retiringNoSendSources: event.retiringNoSendSources}
						: prevDiag?.retiringNoSendSources != null
							? {retiringNoSendSources: prevDiag.retiringNoSendSources}
							: {}),
					...(diagFresh && event.retiringEpisodeEvents != null
						? {retiringEpisodeEvents: event.retiringEpisodeEvents}
						: prevDiag?.retiringEpisodeEvents != null
							? {retiringEpisodeEvents: prevDiag.retiringEpisodeEvents}
							: {}),
					...(diagFresh && event.retiringExpiryEvents != null
						? {retiringExpiryEvents: event.retiringExpiryEvents}
						: prevDiag?.retiringExpiryEvents != null
							? {retiringExpiryEvents: prevDiag.retiringExpiryEvents}
							: {}),
					...(diagFresh && event.retiringRecoveryEvents != null
						? {retiringRecoveryEvents: event.retiringRecoveryEvents}
						: prevDiag?.retiringRecoveryEvents != null
							? {retiringRecoveryEvents: prevDiag.retiringRecoveryEvents}
							: {}),
					...(diagFresh && event.retiringDiscardedEvents != null
						? {retiringDiscardedEvents: event.retiringDiscardedEvents}
						: prevDiag?.retiringDiscardedEvents != null
							? {retiringDiscardedEvents: prevDiag.retiringDiscardedEvents}
							: {}),
					...(reportAccepted && event.suppressedPeakDb != null
						? {suppressedPeakDb: event.suppressedPeakDb}
						: {}),
					...(reportAccepted && event.suppressedRoutes != null
						? {suppressedRoutes: event.suppressedRoutes}
						: {}),
					...(reportAccepted && event.screenShareDirect != null
						? {screenShareDirect: event.screenShareDirect}
						: {}),
					...(reportAccepted && event.audioShareDirectLive != null
						? {audioShareDirectLive: event.audioShareDirectLive}
						: {}),
					...(reportAccepted && event.audioShareSuppressed != null
						? {audioShareSuppressed: event.audioShareSuppressed}
						: {}),
					...(reportAccepted && event.suppressedEpisodePeakDb != null
						? {suppressedEpisodePeakDb: event.suppressedEpisodePeakDb}
						: {}),
					...(reportAccepted && event.audioShareWanted != null
						? {audioShareWanted: event.audioShareWanted}
						: {}),
					...(reportAccepted && event.audioShareEngineWantedIntent != null
						? {audioShareEngineWantedIntent: event.audioShareEngineWantedIntent}
						: prevDiag?.audioShareEngineWantedIntent != null
							? {audioShareEngineWantedIntent: prevDiag.audioShareEngineWantedIntent}
							: {}),
					...(reportAccepted && event.audioShareEngineCaptureNeeded != null
						? {audioShareEngineCaptureNeeded: event.audioShareEngineCaptureNeeded}
						: prevDiag?.audioShareEngineCaptureNeeded != null
							? {audioShareEngineCaptureNeeded: prevDiag.audioShareEngineCaptureNeeded}
							: {}),
					...(reportAccepted && event.suppressedSourceIds != null
						? {suppressedSourceIds: event.suppressedSourceIds}
						: {}),
					...(reportAccepted && event.suppressionVerdict != null
						? {suppressionVerdict: event.suppressionVerdict}
						: {}),
					...(reportAccepted && event.suppressionReason != null
						? {suppressionReason: event.suppressionReason}
						: {}),
					...(reportAccepted && event.suppressionGeneration != null
						? {suppressionGeneration: event.suppressionGeneration}
						: {}),
					...(reportAccepted && event.suppressionReportSeq != null
						? {suppressionReportSeq: event.suppressionReportSeq}
						: {}),
					suppressionStartedEvents: diagFresh && event.suppressionStartedEvents != null ? Math.max(prevDiag?.suppressionStartedEvents ?? 0, suppressionDiagCounters.started ?? 0, event.suppressionStartedEvents) : suppressionDiagCounters.started,
					suppressionReleasedEvents: diagFresh && event.suppressionReleasedEvents != null ? Math.max(prevDiag?.suppressionReleasedEvents ?? 0, suppressionDiagCounters.released ?? 0, event.suppressionReleasedEvents) : suppressionDiagCounters.released,
					suppressionUnprovenEvents: diagFresh && event.suppressionUnprovenEvents != null ? Math.max(prevDiag?.suppressionUnprovenEvents ?? 0, suppressionDiagCounters.unproven ?? 0, event.suppressionUnprovenEvents) : suppressionDiagCounters.unproven,
					...(reportAccepted && event.overlapExcluded != null
						? {overlapExcluded: event.overlapExcluded}
						: {}),
					overlapExcludedStartedEvents: suppressionDiagCounters.overlapStarted,
					overlapExcludedReleasedEvents: suppressionDiagCounters.overlapReleased,
					...(reportAccepted && event.audioShareProofReason != null
						? {audioShareProofReason: event.audioShareProofReason}
						: {}),
					...(reportAccepted && event.audioShareProofShareable != null
						? {audioShareProofShareable: event.audioShareProofShareable}
						: {}),
					...(reportAccepted && event.audioShareProofCode != null
						? {audioShareProofCode: event.audioShareProofCode}
						: {}),
					audioShareProofEvaluations: diagFresh && event.audioShareProofEvaluations != null ? Math.max(prevDiag?.audioShareProofEvaluations ?? 0, proofCounters.evaluations ?? 0, event.audioShareProofEvaluations) : proofCounters.evaluations,
					audioShareProofBlockedEvents: diagFresh && event.audioShareProofBlockedEvents != null ? Math.max(prevDiag?.audioShareProofBlockedEvents ?? 0, proofCounters.blocked ?? 0, event.audioShareProofBlockedEvents) : proofCounters.blocked,
					audioShareProofResumedEvents: diagFresh && event.audioShareProofResumedEvents != null ? Math.max(prevDiag?.audioShareProofResumedEvents ?? 0, proofCounters.resumed ?? 0, event.audioShareProofResumedEvents) : proofCounters.resumed,
					audioShareProofAgeMs: reportAccepted
						? event.audioShareProofAgeMs
						: this.latencyDiagnostics?.audioShareProofAgeMs,
					audioShareProofStaleEvents: diagFresh && event.audioShareProofStaleEvents != null ? Math.max(prevDiag?.audioShareProofStaleEvents ?? 0, proofCounters.stale ?? 0, event.audioShareProofStaleEvents) : proofCounters.stale,
					audioShareProofGeneration: reportAccepted
						? event.audioShareProofGeneration
						: this.latencyDiagnostics?.audioShareProofGeneration,
					audioShareProofDiscardedEvents: diagFresh && event.audioShareProofDiscardedEvents != null ? Math.max(prevDiag?.audioShareProofDiscardedEvents ?? 0, proofCounters.discarded ?? 0, event.audioShareProofDiscardedEvents) : proofCounters.discarded,
					audioShareSpawnAttempts: diagFresh && event.audioShareSpawnAttempts != null ? Math.max(prevDiag?.audioShareSpawnAttempts ?? 0, proofCounters.spawnAttempts ?? 0, event.audioShareSpawnAttempts) : proofCounters.spawnAttempts,
					audioShareSpawnFailures: diagFresh && event.audioShareSpawnFailures != null ? Math.max(prevDiag?.audioShareSpawnFailures ?? 0, proofCounters.spawnFailures ?? 0, event.audioShareSpawnFailures) : proofCounters.spawnFailures,
					...this.shareSpawnOpenCounterFields(
						proofCounters,
						this.shareSpawnOpenLast(reportAccepted ? event : {}, prevDiag),
					),
					...(reportAccepted && event.audioShareCaptureLive != null
						? {audioShareCaptureLive: event.audioShareCaptureLive}
						: {}),
					// Gate verdict rides diagnostics only from an
					// accepted report: a rejected tuple must not
					// leave a retained 'live' gate in diagnostics
					// while suppression fell to the false side.
					...(reportAccepted && event.audioShareSeparationProven != null
						? {audioShareSeparationProven: event.audioShareSeparationProven}
						: {}),
					...(reportAccepted && event.audioShareCaptureEstablished != null
						? {audioShareCaptureEstablished: event.audioShareCaptureEstablished}
						: {}),
					...(reportAccepted && event.audioShareSendGate != null
						? {audioShareSendGate: event.audioShareSendGate}
						: {}),
					...(reportAccepted && event.audioShareSendGateLive != null
						? {audioShareSendGateLive: event.audioShareSendGateLive}
						: {}),
					...(event.audioShareSendGateRejection !== undefined
						? {audioShareSendGateRejection: event.audioShareSendGateRejection}
						: {}),
					...(reportAccepted && event.audioShareCaptureStopping != null
						? {audioShareCaptureStopping: event.audioShareCaptureStopping}
						: {}),
					audioShareProofStopEvents: diagFresh && event.audioShareProofStopEvents != null ? Math.max(prevDiag?.audioShareProofStopEvents ?? 0, proofCounters.proofStops ?? 0, event.audioShareProofStopEvents) : proofCounters.proofStops,
					audioShareProofEpisode: diagFresh && event.audioShareProofEpisode != null ? Math.max(prevDiag?.audioShareProofEpisode ?? 0, proofCounters.episode ?? 0, event.audioShareProofEpisode) : proofCounters.episode,
					...(reportAccepted && event.suppressionReportEmittedAtMs != null
						? {suppressionReportEmittedAtMs: event.suppressionReportEmittedAtMs}
						: {}),
					// Send diagnostics separated from suppression
					// acceptance (.94 send tap was hostage to the
					// proof lockout): fold on diagFresh alone.
					...(diagFresh && event.fixedFaderGainDb != null ? {fixedFaderGainDb: event.fixedFaderGainDb} : prevDiag?.fixedFaderGainDb != null ? {fixedFaderGainDb: prevDiag.fixedFaderGainDb} : {}),
					...(diagFresh && event.fixedSendGainDb != null ? {fixedSendGainDb: event.fixedSendGainDb} : prevDiag?.fixedSendGainDb != null ? {fixedSendGainDb: prevDiag.fixedSendGainDb} : {}),
					...(diagFresh && event.fixedSendEffectiveGainDb != null ? {fixedSendEffectiveGainDb: event.fixedSendEffectiveGainDb} : prevDiag?.fixedSendEffectiveGainDb != null ? {fixedSendEffectiveGainDb: prevDiag.fixedSendEffectiveGainDb} : {}),
					...(diagFresh && event.busFaderGainDb != null ? {busFaderGainDb: event.busFaderGainDb} : prevDiag?.busFaderGainDb != null ? {busFaderGainDb: prevDiag.busFaderGainDb} : {}),
					...(diagFresh && event.fixedSendRecentPeakDb != null ? {fixedSendRecentPeakDb: event.fixedSendRecentPeakDb} : prevDiag?.fixedSendRecentPeakDb != null ? {fixedSendRecentPeakDb: prevDiag.fixedSendRecentPeakDb} : {}),
					...(diagFresh && event.fixedSendPeakDb != null ? {fixedSendPeakDb: event.fixedSendPeakDb} : prevDiag?.fixedSendPeakDb != null ? {fixedSendPeakDb: prevDiag.fixedSendPeakDb} : {}),
					...(diagFresh && event.fixedStripMuted != null ? {fixedStripMuted: event.fixedStripMuted} : prevDiag?.fixedStripMuted != null ? {fixedStripMuted: prevDiag.fixedStripMuted} : {}),
					...(diagFresh && event.busMuted != null ? {busMuted: event.busMuted} : prevDiag?.busMuted != null ? {busMuted: prevDiag.busMuted} : {}),
					...(diagFresh && event.additionalToBus != null ? {additionalToBus: event.additionalToBus} : prevDiag?.additionalToBus != null ? {additionalToBus: prevDiag.additionalToBus} : {}),
					...(diagFresh && event.additionalSendGainDb != null ? {additionalSendGainDb: event.additionalSendGainDb} : prevDiag?.additionalSendGainDb != null ? {additionalSendGainDb: prevDiag.additionalSendGainDb} : {}),
					...(diagFresh && event.additionalSendPeakDb != null ? {additionalSendPeakDb: event.additionalSendPeakDb} : prevDiag?.additionalSendPeakDb != null ? {additionalSendPeakDb: prevDiag.additionalSendPeakDb} : {}),
					...(diagFresh && event.additionalSendRecentPeakDb != null ? {additionalSendRecentPeakDb: event.additionalSendRecentPeakDb} : prevDiag?.additionalSendRecentPeakDb != null ? {additionalSendRecentPeakDb: prevDiag.additionalSendRecentPeakDb} : {}),
					...(diagFresh && event.additionalSendRecentWindowMs != null ? {additionalSendRecentWindowMs: event.additionalSendRecentWindowMs} : prevDiag?.additionalSendRecentWindowMs != null ? {additionalSendRecentWindowMs: prevDiag.additionalSendRecentWindowMs} : {}),
					...(diagFresh && event.discordMasterOnlyFallbackFrames != null ? {discordMasterOnlyFallbackFrames: event.discordMasterOnlyFallbackFrames} : prevDiag?.discordMasterOnlyFallbackFrames != null ? {discordMasterOnlyFallbackFrames: prevDiag.discordMasterOnlyFallbackFrames} : {}),
					...(diagFresh && event.fixedSendRecentWindowMs != null ? {fixedSendRecentWindowMs: event.fixedSendRecentWindowMs} : prevDiag?.fixedSendRecentWindowMs != null ? {fixedSendRecentWindowMs: prevDiag.fixedSendRecentWindowMs} : {}),
					...(this.sendDiagFoldAtMs != null ? {sendDiagAtMs: this.sendDiagFoldAtMs} : {}),
					suppressionDiscardReasonCounts: {...this.suppressionDiscardReasonCounts},
					suppressionDiscardLastReason: this.suppressionDiscardLastReason,
					suppressionDiscardLastAtMs: this.suppressionDiscardLastAtMs,
					suppressionConsecutiveDiscards: this.suppressionConsecutiveDiscards,
					suppressionAnchorResyncEvents: this.suppressionAnchorResyncEvents,
					suppressionAnchorResyncLastAtMs: this.suppressionAnchorResyncLastAtMs,
					suppressionReportComplete: event.suppressionReportComplete,
					suppressionReportPresent,
				};
				// The 1 Hz diagnostics carry the FULL suppression
				// snapshot: replace, never merge-prefer-previous.
				// The old merge kept previous ids/peak/routes/live
				// flags and refreshed atMs every second, so a lost
				// release event left a stale suppression displayed
				// as fresh forever. Only a COMPLETE snapshot
				// (every suppression/proof field present and
				// well-typed, in seq/generation/counter order)
				// replaces state: a partial report must not
				// fabricate a fresh idle state from defaulted
				// flags and clear a live suppression/unproven
				// verdict, nor refresh its freshness timestamp.
				if (suppressionReportPresent && reportAccepted) {
					const suppressionCounters = suppressionDiagCounters;
					const flags = {
						screenShareDirect: event.screenShareDirect ?? false,
						audioShareWanted: event.audioShareWanted ?? false,
						audioShareDirectLive: event.audioShareDirectLive ?? false,
						audioShareSuppressed: event.audioShareSuppressed ?? false,
						suppressedSourceIds: event.suppressedSourceIds ?? [],
					};
					const derived = deriveSuppressionVerdict(flags);
					const reconciled = reconcileSuppressionVerdict({
						verdict: event.suppressionVerdict ?? derived.verdict,
						reason: event.suppressionReason ?? derived.reason,
						screenShareDirect: flags.screenShareDirect,
						audioShareWanted: flags.audioShareWanted,
						audioShareDirectLive: flags.audioShareDirectLive,
						audioShareSuppressed: flags.audioShareSuppressed,
						audioShareCaptureStopping: event.audioShareCaptureStopping,
						suppressedSourceIds: flags.suppressedSourceIds,
						suppressedRoutes: event.suppressedRoutes ?? 0,
						suppressedPeakDb: event.suppressedPeakDb ?? -120,
						suppressedEpisodePeakDb: event.suppressedEpisodePeakDb ?? -120,
					});
					this.setSuppression({
						...flags,
						suppressedPeakDb: event.suppressedPeakDb ?? -120,
						suppressedEpisodePeakDb: event.suppressedEpisodePeakDb ?? -120,
						suppressedRoutes: event.suppressedRoutes ?? 0,
						suppressionVerdict: reconciled.verdict,
						suppressionReason: reconciled.reason,
						suppressionGeneration: event.suppressionGeneration,
						suppressionReportSeq: event.suppressionReportSeq,
						suppressionStartedEvents: suppressionCounters.started,
						suppressionReleasedEvents: suppressionCounters.released,
						suppressionUnprovenEvents: suppressionCounters.unproven,
						overlapExcluded: event.overlapExcluded,
						overlapExcludedStartedEvents: suppressionCounters.overlapStarted,
						overlapExcludedReleasedEvents: suppressionCounters.overlapReleased,
						retiringCaptureCount: event.retiringCaptureCount,
						retiringCaptureReapedEvents: event.retiringCaptureReapedEvents,
						retiringCapturePendingMs: event.retiringCapturePendingMs,
						retiringCaptureSource: event.retiringCaptureSource,
						retiringNoSendSources: event.retiringNoSendSources,
						retiringEpisodeEvents: event.retiringEpisodeEvents,
						retiringExpiryEvents: event.retiringExpiryEvents,
						retiringRecoveryEvents: event.retiringRecoveryEvents,
						retiringDiscardedEvents: event.retiringDiscardedEvents,
						suppressionStaleReportsDiscarded: this.suppressionStaleReportsDiscarded,
						// The proof tuple is atomic and generation-bound:
						// a report omitting shareable/code/reason/
						// generation/age leaves them unknown, never
						// carried from the previous snapshot. Carry-over
						// paired an old Proven (or its generation/age)
						// with a new generation and refreshed atMs, so
						// expired proof read as current indefinitely.
						audioShareProofShareable: event.audioShareProofShareable,
						audioShareProofCode: event.audioShareProofCode,
						audioShareProofReason: event.audioShareProofReason,
						audioShareProofEvaluations: proofCounters.evaluations,
						audioShareProofBlockedEvents: proofCounters.blocked,
						audioShareProofResumedEvents: proofCounters.resumed,
						// Explicit null age = unmeasured; absent age is
						// likewise unmeasured here, never the previous
						// snapshot's age refreshed as current.
						audioShareProofAgeMs: event.audioShareProofAgeMs ?? null,
						audioShareProofStaleEvents: proofCounters.stale,
						audioShareProofGeneration: event.audioShareProofGeneration,
						audioShareProofDiscardedEvents: proofCounters.discarded,
						audioShareSpawnAttempts: proofCounters.spawnAttempts,
						audioShareSpawnFailures: proofCounters.spawnFailures,
						...this.shareSpawnOpenCounterFields(
							proofCounters,
							this.shareSpawnOpenLast(event, this.suppression),
						),
						audioShareEngineWantedIntent: event.audioShareEngineWantedIntent,
						audioShareEngineCaptureNeeded: event.audioShareEngineCaptureNeeded,
						audioShareCaptureLive: event.audioShareCaptureLive,
						audioShareCaptureStopping: event.audioShareCaptureStopping,
						audioShareSeparationProven: event.audioShareSeparationProven,
						audioShareCaptureEstablished: event.audioShareCaptureEstablished,
						audioShareSendGate: event.audioShareSendGate,
						audioShareSendGateLive: event.audioShareSendGateLive,
						audioShareSendGateRejection: event.audioShareSendGateRejection ?? null,
						audioShareSendGateRejectedEvents: this.audioShareSendGateRejectedEvents,
						audioShareSendGateLastRejection: this.audioShareSendGateLastRejection,
						audioShareCaptureActivity: event.audioShareCaptureActivity,
						identityRefusals: event.identityRefusals,
						identityRefusalNotSelected: event.identityRefusalNotSelected,
						identityRefusalExited: event.identityRefusalExited,
						identityRefusalPidReused: event.identityRefusalPidReused,
						identityRefusalOwnTree: event.identityRefusalOwnTree,
						identityRefusalUnverified: event.identityRefusalUnverified,
						identityRefusalNameMismatch: event.identityRefusalNameMismatch,
						identityRefusalNameMissing: event.identityRefusalNameMissing,
						identityRefusalOther: event.identityRefusalOther,
						identityRefusalLastKind: event.identityRefusalLastKind,
						identityRefusalLastErrorCode: event.identityRefusalLastErrorCode,
						identityProbeOk: event.identityProbeOk,
						identityProbeSyncFallback: event.identityProbeSyncFallback,
						identityProbeOpenProcess: event.identityProbeOpenProcess,
						identityProbeWait: event.identityProbeWait,
						identityProbeExitCode: event.identityProbeExitCode,
						identityProbeProcessTimes: event.identityProbeProcessTimes,
						identityProbeCreationMissing: event.identityProbeCreationMissing,
						identityProbeImageQuery: event.identityProbeImageQuery,
						identityProbeImageMissing: event.identityProbeImageMissing,
						identityProbeOwnPidMissing: event.identityProbeOwnPidMissing,
						identityProbeNoSnapshot: event.identityProbeNoSnapshot,
						identityProbeLastStage: event.identityProbeLastStage,
						fixedFaderGainDb: event.fixedFaderGainDb,
						fixedSendGainDb: event.fixedSendGainDb,
						fixedSendEffectiveGainDb: event.fixedSendEffectiveGainDb,
						busFaderGainDb: event.busFaderGainDb,
						fixedSendRecentPeakDb: event.fixedSendRecentPeakDb,
						fixedSendPeakDb: event.fixedSendPeakDb,
						fixedStripMuted: event.fixedStripMuted,
						additionalToBus: event.additionalToBus,
						busMuted: event.busMuted,
						additionalSendGainDb: event.additionalSendGainDb,
						additionalSendPeakDb: event.additionalSendPeakDb,
						additionalSendRecentPeakDb: event.additionalSendRecentPeakDb,
						additionalSendRecentWindowMs: event.additionalSendRecentWindowMs,
						discordMasterOnlyFallbackFrames: event.discordMasterOnlyFallbackFrames,
						fixedSendRecentWindowMs: event.fixedSendRecentWindowMs,
						audioShareProofStopEvents: proofCounters.proofStops,
						audioShareProofEpisode: proofCounters.episode,
						suppressionReportEmittedAtMs: event.suppressionReportEmittedAtMs,
						suppressionReportEmittedMonoMs: event.suppressionReportEmittedMonoMs,
						engineGeneration: this.engineGeneration,
						atMs: Math.min(event.suppressionReportEmittedAtMs ?? Date.now(), Date.now()),
					}, this.lastAcceptedSuppressionAgeAtReceiptMs);
				}
				const nowMs = Date.now();
				if (nowMs - this.lastLatencyLogAtMs >= 10000) {
					this.lastLatencyLogAtMs = nowMs;
					logger.info('Studio latency measured (capture/engine/PCM)', {
						tickLateMsMax: event.tickLateMs,
						captureRingMs: event.captureRingMs,
						captureRingMicMs: event.captureRingMicMs,
						captureRingInputMs: event.captureRingInputMs,
						engineProcessMsMax: event.engineProcessMsMax,
						fixedCaptureFrames: event.fixedCaptureFrames ?? null,
						fixedCaptureAgeMs: event.fixedCaptureAgeMs ?? null,
						fixedCaptureStalled: event.fixedCaptureStalled ?? null,
						additionalCaptureFrames: event.additionalCaptureFrames ?? null,
						additionalCaptureAgeMs: event.additionalCaptureAgeMs ?? null,
						additionalCaptureStalled: event.additionalCaptureStalled ?? null,
						shareCaptureFrames: event.shareCaptureFrames ?? null,
						shareCaptureAgeMs: event.shareCaptureAgeMs ?? null,
						suppressedPeakDb: event.suppressedPeakDb ?? null,
						pcmGapMaxMsByBus: Object.fromEntries(this.pcmGapMaxMsByBus),
						droppedPcmFrames: this.droppedPcmFrames,
					});
					this.pcmGapMaxMsByBus.clear();
				}
				break;
			}
			case 'plugin-loading':
				this.loadingSlotIds.add(event.slotId);
				// Load phase owns its own deadline (60 s native
				// preload): disarm the editor-creation deadline
				// so a slow load cannot fault the editor before
				// creation starts. plugin-loaded / editor-opening
				// re-arms it; a load failure surfaces as
				// editor-failed (editor-load) for a pending editor.
				if (this.pendingEditorSlotIds.has(event.slotId)) {
					this.clearEditorOpenTimer(event.slotId);
				}
				break;
			case 'editor-opening':
				this.editorOpeningSlotIds.add(event.slotId);
				// Creation actually starts now (after any load):
				// the 30 s deadline measures from here.
				if (this.pendingEditorSlotIds.has(event.slotId)) {
					this.armEditorOpenDeadline(event.slotId, true);
				}
				break;
			case 'plugin-state':
				// Persisted by StudioIpc via onEvent; no engine
				// state changes here (and no rebuild loop: the
				// chain key excludes stateBase64).
				break;
			case 'load-failed': {
				this.loadingSlotIds.delete(event.slotId);
				this.failedSlotIds.add(event.slotId);
				// Load/scan/licence failure is not a confirmed crash:
				// the slot faults (its track is silent, ! badge with
				// this reason) and stays selectable/retryable.
				// Never blacklist from here, never dry-pass.
				const reason = `プラグインの読み込みに失敗しました: ${event.reason}（再試行できます）`;
				this.slotFaultReasons.set(event.slotId, reason);
				// A pending editor for this slot must fail named
				// (native editor-load); re-arm the deadline as a
				// backstop so the pending claim can never stick
				// with the creation deadline disarmed for load.
				if (this.pendingEditorSlotIds.has(event.slotId)) {
					this.armEditorOpenDeadline(event.slotId, true);
				}
				this.lastError = reason;
				this.lastErrorSource = event.slotId;
				logger.warn('Studio engine plugin load failed (not blacklisted)', {slotId: event.slotId, reason: event.reason});
				break;
			}
			case 'plugin-loaded':
				if (this.lastErrorSource === event.slotId) {
					this.lastError = null;
					this.lastErrorSource = null;
				}
				this.loadingSlotIds.delete(event.slotId);
				this.failedSlotIds.delete(event.slotId);
				this.slotFaultReasons.delete(event.slotId);
				this.loadedSlotIds.add(event.slotId);
				// Load finished with an editor pending: creation
				// follows immediately; arm its deadline (the
				// editor-opening breadcrumb re-arms from the
				// exact creation start).
				if (this.pendingEditorSlotIds.has(event.slotId)) {
					this.armEditorOpenDeadline(event.slotId, true);
				}
				logger.info('Studio engine plugin loaded', {slotId: event.slotId, name: event.name, classId: event.classId, path: event.path, diagnostics: event.diagnostics});
				break;
			case 'error':
				this.lastError = event.message;
				this.lastErrorSource = event.source ?? event.slotId ?? null;
				if (event.source === 'audio-share') { this.audioShareLastError = event.message; this.audioShareLastErrorStage = event.stage ?? null; this.audioShareLastErrorOpenStage = event.openStage ?? null; this.audioShareLastErrorCode = event.errorCode ?? null; this.audioShareErrorEvents += 1; }
				if (event.source === 'voice-mic' && this.fixedInputError !== event.message) {
					this.fixedInputError = event.message;
					this.sendActivity();
				}
				logger.warn('Studio engine error event', {message: event.message, source: event.source ?? null});
				break;
			case 'capture-recovered':
				if (event.source === 'voice-mic' && this.fixedInputError != null) {
					this.fixedInputError = null;
					this.sendActivity();
				}
				if (
					this.lastErrorSource === event.source ||
					(this.lastError != null && this.lastError.includes(`capture '${event.source}'`))
				) {
					this.lastError = null;
					this.lastErrorSource = null;
				}
				logger.info('Studio capture recovered', {source: event.source});
				break;
			case 'editor-opened':
				if (this.lastErrorSource === event.slotId) {
					this.lastError = null;
					this.lastErrorSource = null;
				}
				logger.info('Studio plugin editor opened', {slotId: event.slotId, name: event.name, visible: event.visible, diagnostics: event.diagnostics});
				// An open editor holds the engine indefinitely, not
				// for a fixed window: idle shutdown must not kill a
				// window the user is still looking at after two
				// minutes. editor-closed releases the hold.
				this.pendingEditorSlotIds.delete(event.slotId);
				this.editorOpeningSlotIds.delete(event.slotId);
				this.clearEditorOpenTimer(event.slotId);
				this.timedOutEditorSlotIds.delete(event.slotId);
				this.openEditorSlotIds.add(event.slotId);
				this.editorHoldUntilMs = Date.now() + EDITOR_HOLD_MIN_MS;
				this.clearShutdownTimer();
				break;
			case 'editor-closed':
				this.openEditorSlotIds.delete(event.slotId);
				this.editorOpeningSlotIds.delete(event.slotId);
				this.pendingEditorSlotIds.delete(event.slotId);
				this.clearEditorOpenTimer(event.slotId);
				this.timedOutEditorSlotIds.delete(event.slotId);
				if (!this.wantsEngine() && this.child != null) {
					this.scheduleShutdown(this.powerGraceMs);
				}
				break;
			case 'editor-failed':
				// Stage-named editor failure: visible in status and
				// broadcast to the mixer warning badge, never silent.
				// Not retried automatically (no popup loop); the user
				// reopens explicitly.
				this.pendingEditorSlotIds.delete(event.slotId);
				this.clearEditorOpenTimer(event.slotId);
				if (event.stage === 'editor-open-timeout') {
					// Creation may still be running (vendor
					// popup): keep the opening breadcrumb for
					// crash attribution and hold the engine
					// until a late opened/failed/closed or an
					// explicit close. The pending claim is
					// cleared above, so retry is possible.
					this.timedOutEditorSlotIds.add(event.slotId);
				} else {
					this.editorOpeningSlotIds.delete(event.slotId);
					this.timedOutEditorSlotIds.delete(event.slotId);
				}
				this.lastError = event.message;
				this.lastErrorSource = event.slotId;
				logger.warn('Studio plugin editor failed', {slotId: event.slotId, stage: event.stage, message: event.message});
				if (!this.wantsEngine() && this.child != null) {
					this.scheduleShutdown(this.powerGraceMs);
				}
				break;
			case 'activity-ack': {
				// Monotonic proof only: a regressing, zero, or
				// never-sent (future) gateSeq is stale evidence
				// from another process/report and must not
				// overwrite the stored ack or prove this gate.
				const storedSeq = this.lastEngineGateAck?.gateSeq ?? 0;
				if (
					(this.stoppingChild != null && this.stoppingChild === this.child) ||
					!Number.isInteger(event.gateSeq) ||
					event.gateSeq <= 0 ||
					event.gateSeq > this.gateSeqCounter ||
					event.gateSeq < storedSeq
				) {
					this.gateAckCounters.staleEngineAcks += 1;
					break;
				}
				this.lastEngineGateAck = {
					gateSeq: event.gateSeq,
					voiceSendMuted: event.voiceSendMuted,
					pushToTalkGated: event.pushToTalkGated,
					masterSendBlocked: event.masterSendBlocked,
					playbackRoute: event.playbackRoute,
					atMs: Date.now(),
				};
				if (
					Number.isInteger(event.screenSeq) &&
					event.screenSeq >= (this.lastEngineScreenAck?.seq ?? 0) &&
					event.screenSeq <= this.screenReportSeq
				) {
					this.lastEngineScreenAck = {
						seq: event.screenSeq,
						liveSharing: event.liveSharing,
						screenShareAudioDirect: event.screenShareAudioDirect,
						screenShareAudioOutput: event.screenShareAudioOutput,
						atMs: Date.now(),
					};
					for (const waiter of [...this.screenAckWaiters]) waiter();
				} else if (event.screenSeq > this.screenReportSeq) {
					this.screenAckCounters.staleEngineAcks += 1;
				}
				this.wakeGateAckWaiters();
				// Latched + engine acking again (respawn shipped the
				// latch block): owner re-proves recovery itself.
				this.recoverGateAckLatch();
				break;
			}
			case 'pong':
				break;
		}
		try {
			this.callbacks.onEvent?.(event);
		} catch (error) {
			logger.warn('Studio engine event callback failed', {
				message: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/**
	 * Incremental FXP2 frame parser; tolerates arbitrary chunk
	 * splits. FXP2 stamps the separation-proof episode that
	 * generated each frame. Legacy FXP1 frames (no stamp) parse
	 * for Master / Master-only Discord, but share-containing
	 * bus-2/252 legacy frames are dropped+counted: which verdict
	 * generated them cannot be proven.
	 */
	private handlePcmChunk(chunk: Buffer, child?: ChildProcessWithoutNullStreams): void {
		// PCM from a dead engine process (buffered pipe data
		// delivered after respawn) proves nothing about the
		// current process and must not mix into its frame
		// buffer: proof-episode numbering restarts per process,
		// so an old share frame's stamp can collide with the
		// new generation's Proven episode, and old Master audio
		// would sound as current. Drop whole, counted.
		if (
			child != null &&
			(this.child !== child || this.stoppingChild === child)
		) {
			this.staleEnginePcmChunksDropped += 1;
			return;
		}
		this.pcmBuffer = this.pcmBuffer.length === 0 ? chunk : Buffer.concat([this.pcmBuffer, chunk]);
		for (;;) {
			// Steady state is magic-at-0. Searching both magics
			// per packet scanned the whole remaining chunk for
			// the absent legacy magic every frame (quadratic in
			// a coalesced pipe chunk); only a buffer that does
			// not start with a magic pays the resync search.
			const head = this.pcmBuffer;
			const magicAtHead =
				head.length >= 4 &&
				head[0] === 0x46 && head[1] === 0x58 && head[2] === 0x50 &&
				(head[3] === 0x32 || head[3] === 0x31);
			const magicAt2 = magicAtHead ? 0 : this.pcmBuffer.indexOf(PCM_MAGIC);
			const magicAt1 = magicAtHead ? 0 : this.pcmBuffer.indexOf(PCM_MAGIC_LEGACY);
			const magicAt = magicAtHead
				? 0
				: magicAt2 < 0 ? magicAt1 : magicAt1 < 0 ? magicAt2 : Math.min(magicAt1, magicAt2);
			if (magicAt < 0) {
				// Keep a possible partial magic at the tail; the
				// rest is discarded corruption, counted once here
				// (a retained tail counts only if it later falls out).
				const kept = Math.min(PCM_MAGIC.length - 1, this.pcmBuffer.length);
				this.pcmResyncDiscardedBytes += this.pcmBuffer.length - kept;
				this.pcmBuffer = this.pcmBuffer.subarray(this.pcmBuffer.length - kept);
				return;
			}
			if (magicAt > 0) {
				this.pcmResyncDiscardedBytes += magicAt;
				this.pcmBuffer = this.pcmBuffer.subarray(magicAt);
			}
			const stamped = this.pcmBuffer.subarray(0, 4).equals(PCM_MAGIC);
			const headerBytes = stamped ? PCM_HEADER_BYTES : PCM_HEADER_BYTES_LEGACY;
			if (this.pcmBuffer.length < headerBytes) return;
			const bus = this.pcmBuffer[4]!;
			const channels = this.pcmBuffer[5]!;
			const frames = this.pcmBuffer.readUInt16LE(6);
			const seq = this.pcmBuffer.readUInt32LE(8);
			const proofEpisode = stamped ? this.pcmBuffer.readUInt32LE(12) : null;
			if (channels === 0 || channels > MAX_PCM_CHANNELS || frames > MAX_PCM_FRAMES_PER_PACKET) {
				// Corrupt header: skip one byte and resync on the
				// next magic, counted (was silent, so a corrupt
				// stream looked like plain PCM absence).
				this.pcmCorruptHeaderResyncs += 1;
				this.pcmResyncDiscardedBytes += 1;
				this.pcmBuffer = this.pcmBuffer.subarray(1);
				continue;
			}
			const sampleBytes = frames * channels * 4;
			if (this.pcmBuffer.length < headerBytes + sampleBytes) return;
			const payloadOffset = this.pcmBuffer.byteOffset + headerBytes;
			const samples =
				HOST_LITTLE_ENDIAN && payloadOffset % 4 === 0
					? new Float32Array(this.pcmBuffer.buffer, payloadOffset, frames * channels).slice()
					: (() => {
							const decoded = new Float32Array(frames * channels);
							for (let i = 0; i < decoded.length; i++) {
								decoded[i] = this.pcmBuffer.readFloatLE(headerBytes + i * 4);
							}
							return decoded;
						})();
			this.pcmBuffer = this.pcmBuffer.subarray(headerBytes + sampleBytes);
			const knownBus =
				bus === PCM_BUS_MASTER ||
				bus === PCM_BUS_SHARE_DIRECT ||
				bus === PCM_BUS_DISCORD ||
				bus === PCM_BUS_DISCORD_WITH_SHARE;
			if (!knownBus || frames === 0) {
				// Unknown/retired buses (incl. Monitor cue 254 /
				// mic-test 255) are ignored and, crucially, do not
				// refresh the PCM watchdog: stray frames must not
				// mask a wedged Master path as a live engine. An
				// empty share-containing frame is still a dropped
				// share frame and counts as one.
				if (!knownBus) this.pcmUnknownBusFrames += 1;
				else if (frames === 0) this.countPcmParserDrop(bus);
				continue;
			}
			if (channels !== 2) {
				// Every live bus is stereo. A non-stereo frame
				// is dropped+counted, never forwarded mis-shaped.
				this.countPcmParserDrop(bus);
				continue;
			}
			// 252/253 are one Discord stream whose bus id marks
			// share content; seq/gap tracking is joint so a
			// proof flip does not fabricate dropped frames.
			const seqBus = bus === PCM_BUS_DISCORD_WITH_SHARE ? PCM_BUS_DISCORD : bus;
			const lastSeq = this.lastSeqByBus.get(seqBus);
			if (lastSeq != null) {
				// Signed u32 difference: duplicates and out-of-order
				// frames are dropped (never replayed into the bridge),
				// and sequence wrap does not wedge the tracker.
				const diff = ((seq - lastSeq + 0x80000000) >>> 0) - 0x80000000;
				if (diff <= 0) {
					// Duplicate/out-of-order frames drop counted
					// on every bus: an uncounted replay hole
					// understated the stop evidence.
					this.countPcmParserDrop(bus);
					continue;
				}
				if (diff > 1) this.droppedPcmFrames += diff - 1;
			}
			this.lastSeqByBus.set(seqBus, seq);
			const pcmNowMs = Date.now();
			this.lastPcmAtMs = pcmNowMs;
			const lastPcmAtMs = this.lastPcmAtByBus.get(seqBus);
			if (lastPcmAtMs != null) {
				const gapMs = pcmNowMs - lastPcmAtMs;
				// Gaps over 1 s mean the path was inactive, not a
				// stall in a flowing stream; do not report them as
				// measured transfer latency.
				if (gapMs <= 1000) {
					this.pcmGapMaxMsByBus.set(
						seqBus,
						Math.max(this.pcmGapMaxMsByBus.get(seqBus) ?? 0, gapMs),
					);
				}
			}
			this.lastPcmAtByBus.set(seqBus, pcmNowMs);
			// Share-containing frames forward only under the
			// exact fresh Proven episode that generated them:
			// stdout PCM and stderr reports have no cross-stream
			// ordering, so a frame from a superseded episode can
			// arrive after the flip (or after a re-prove under a
			// new designation) and must drop+count, not ride the
			// new verdict.
			const shareFrameProven =
				proofEpisode != null &&
				this.lastShareProofEpisodeRaw != null &&
				proofEpisode === (this.lastShareProofEpisodeRaw >>> 0) &&
				audioShareProofProvenState(this.getSuppressionState());
			try {
				if (bus === PCM_BUS_MASTER) {
					this.callbacks.onMasterPcm?.(samples, {
						seq,
						engineGeneration: this.engineGeneration,
						...this.noteMasterGateEpoch(),
					});
				}
				else if (bus === PCM_BUS_SHARE_DIRECT) {
					if (!shareFrameProven) {
						this.shareDirectPcmDroppedEvents += 1;
					} else {
						this.callbacks.onShareDirectPcm?.(samples);
					}
				} else if (bus === PCM_BUS_DISCORD) this.callbacks.onDiscordPcm?.(samples, false);
				else if (bus === PCM_BUS_DISCORD_WITH_SHARE) {
					if (!shareFrameProven) {
						this.discordSharePcmDroppedEvents += 1;
					} else {
						this.callbacks.onDiscordPcm?.(samples, true);
					}
				}
			} catch (error) {
				// Frame is consumed (seq advanced); count it so
				// consumer faults are hop evidence, not only a log.
				this.pcmCallbackExceptions += 1;
				logger.warn('Studio engine PCM callback failed', {
					bus,
					message: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

}
