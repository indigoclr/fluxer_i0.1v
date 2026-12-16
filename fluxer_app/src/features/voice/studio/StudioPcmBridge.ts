// SPDX-License-Identifier: AGPL-3.0-or-later

import {audioShareTrackName} from '@app/features/voice/components/mixer/AudioShareOutput';
import {
	buildStudioMasterPublishOptions,
	buildStudioMixPublishOptions,
	type StudioMixPublishSettings,
} from '@app/features/voice/utils/AudioPublishOptions';
import {
	recordStudioContextLatency,
	recordStudioPcmReceipt,
	recordStudioWorkletStats,
	studioLatencyPathForBus,
} from '@app/features/voice/studio/LatencyDiagnostics';
import {registerStudioBridgeTrack} from '@app/features/voice/studio/StudioBridgeTracks';
import {
	evaluateStudioAudioContextProof,
	evaluateStudioPublishGate,
	isStudioPcmProofCurrent,
	STUDIO_PCM_SAMPLE_RATE,
	StudioPcmContentMeter,
	studioPcmContentAdvanceReason,
	type StudioPcmContentCounters,
} from '@app/features/voice/studio/StudioPcmContent';
import {VOICE_SEND_GATE} from '@app/features/voice/studio/StudioSendPolicy';
import type {StudioVoiceGateAckSnapshot} from '@app/features/voice/engine/StudioVoiceGate';
import {studioRingWorkletSource} from '@app/features/voice/studio/StudioWorkletSource';
import {type LocalParticipant, type LocalTrackPublication} from 'livekit-client';

export {isStudioBridgeTrack} from '@app/features/voice/studio/StudioBridgeTracks';
export type {StudioPcmContentCounters} from '@app/features/voice/studio/StudioPcmContent';

/**
 * Engine PCM -> LiveKit bridge (renderer side).
 *
 * Main process forwards native-engine PCM frames (bus 1 =
 * Master OUT stereo, bus 2 = direct audio-share, 48 kHz f32)
 * over IPC. Each bus feeds an AudioWorklet ring buffer ->
 * MediaStreamDestination track. Master OUT publishes as ONE
 * stereo track (Microphone source, forceStereo, DTX off, music
 * preset, APM off): there is no Voice/Mix split. The old split
 * published a mono Microphone track plus a stereo
 * ScreenShareAudio track; peers never subscribe ScreenShareAudio
 * outside a watched stream, so the stereo half was inaudible in
 * a plain call and the mono half depended on the mute/unmute
 * handoff. One Microphone-source stereo track is subscribed
 * like any mic and heard exactly once.
 *
 * Gate 0: the standard Fluxer microphone is the only voice
 * send, so this bridge never publishes Master; it exists only
 * for the existing direct audio-share track. From Gate 1 the
 * Master track publishes muted and becomes the audible send
 * only after engine PCM actually arrives (see
 * StudioBridgeLifecycle); if it never does, nothing sends and
 * the state is shown explicitly, with no raw-mic bypass. When
 * no route reaches Master (`masterRouted: false`) the Master
 * track is not published at all; an audio-share-only bridge
 * still publishes its share track. Once active, the Master
 * track is never publication-muted: call mute and PTT both
 * gate the whole Master OUT after the master stage in the
 * engine. The direct share track is exempt from both.
 *
 * The AudioContext must actually be running at a real
 * 48 kHz before anything publishes, and a track publishes
 * only after its own bus PCM is proven fresh at a valid
 * measured rate (evaluateStudioPublishGate): publishing
 * first put a silent mic/share tile in front of peers and
 * claimed a send that might never carry content. Proof
 * flips (routing, screen-share suppression, share
 * designation) are applied per track through updateSettings
 * — unpublish/republish of that track only — never by
 * restarting the whole bridge and dropping the other send.
 */

export interface StudioPcmFrame {
	readonly bus: number;
	readonly channels: number;
	readonly sampleRate: number;
	readonly samples: Float32Array;
	/** Main-process epoch stamp (Date.now) for PCM transfer measurement. */
	readonly sentAtMs?: number;
}

interface StudioPcmGlobal {
	subscribe(callback: (frame: StudioPcmFrame) => void): () => void;
}

const WORKLET_SOURCE = studioRingWorkletSource({
	processorName: 'fluxer-studio-pcm',
	defaultChannels: 2,
});

export interface StudioAudioShareSettings {
	readonly enabled: boolean;
	readonly destination: 'fluxer' | 'discord' | 'both';
	readonly trackName: string;
	/** Designated output name; absent/empty = not designated,
	 * so no silent audio-share track is published. */
	readonly outputName?: string | null;
	/** Designated output identity (endpoint/process id + group +
	 * IF channel pair): part of the bridge restart key, so
	 * re-designating to a same-named output or another pair
	 * restarts instead of silently keeping the old capture. */
	readonly outputId?: string | null;
	readonly outputGroup?: string | null;
	readonly channelPairStart?: number | null;
	/** Engine separation-proof verdict (owner: native engine,
	 * mirrored by main). Blocked = direct share stopped. */
	readonly proofShareable?: boolean | null;
	readonly proofCode?: string | null;
	readonly proofReason?: string | null;
	/** Cumulative separation-proof counters across engine
	 * generations (main-owned offsets): external evidence
	 * that re-evaluation actually happens. */
	readonly proofCounters?: {
		readonly evaluations: number | null;
		readonly blockedEvents: number | null;
		readonly resumedEvents: number | null;
		readonly proofAgeMs: number | null;
		readonly staleEvents: number | null;
		readonly spawnAttempts: number | null;
		readonly spawnFailures: number | null;
		/** Proof generation the verdict is bound to. */
		readonly generation: number | null;
		/** Verdicts discarded for generation mismatch. */
		readonly discardedEvents: number | null;
		/** Designated-output capture actually established. */
		readonly captureLive?: boolean | null;
		/** Live captures actually stopped on proof loss. */
		readonly proofStopEvents?: number | null;
		/** Proof episode the verdict/PCM stamps are bound to. */
		readonly episode?: number | null;
		/** Stop requested but capture thread not yet joined. */
		readonly captureStopping?: boolean | null;
		readonly incompleteReportsDiscarded?: number | null;
		readonly shareDirectPcmDroppedEvents?: number | null;
		readonly discordSharePcmDroppedEvents?: number | null;
	} | null;
	readonly proofEngineGeneration?: number | null;
	/**
	 * Same-output suppression snapshot (owner: native engine,
	 * mirrored by main): which additional inputs are excluded
	 * from Bus/Master while a direct track sounds, the measured
	 * would-be peaks/routes, and the verdict. 'unproven' means
	 * identity cannot prove the additional input is a different
	 * output (doubling possible) and must never read as proven;
	 * stale=true means the snapshot is old evidence, not
	 * current proof.
	 */
	readonly suppression?: {
		readonly screenShareDirect: boolean;
		readonly audioShareWanted: boolean;
		readonly audioShareWantedState?: 'wanted' | 'idle' | 'unknown' | null;
		readonly audioShareWantedSeq?: number | null;
		readonly audioShareWantedGeneration?: number | null;
		readonly audioShareNotEvaluatedAgeMs?: number | null;
		readonly audioShareNotEvaluatedEpisodes?: number | null;
		readonly audioShareNotEvaluatedExpiries?: number | null;
		readonly audioShareDirectLive: boolean;
		readonly audioShareSuppressed: boolean;
		readonly suppressedSourceIds: ReadonlyArray<string>;
		readonly suppressedPeakDb: number;
		readonly suppressedEpisodePeakDb: number | null;
		readonly suppressedRoutes: number;
		readonly verdict: 'none' | 'structural' | 'signal-proven' | 'unproven' | null;
		readonly reason: string | null;
		readonly generation: number | null;
		readonly reportSeq: number | null;
		readonly startedEvents: number | null;
		readonly releasedEvents: number | null;
		readonly unprovenEvents: number | null;
		readonly overlapExcluded?: boolean | null;
		readonly overlapExcludedStartedEvents?: number | null;
		readonly overlapExcludedReleasedEvents?: number | null;
		readonly staleReportsDiscarded: number | null;
		readonly incompleteReportsDiscarded?: number | null;
		readonly captureLive?: boolean | null;
		readonly proofStopEvents?: number | null;
		readonly captureStopping?: boolean | null;
		readonly proofEpisode?: number | null;
		readonly shareDirectPcmDroppedEvents?: number | null;
		readonly discordSharePcmDroppedEvents?: number | null;
		readonly engineGeneration: number | null;
		readonly atMs: number;
		readonly stale: boolean | null;
	} | null;
}

export interface StudioBridgeSettings extends StudioMixPublishSettings {
	/** Legacy fixed-setting mirrors, ignored. */
	readonly publishSeparateTracks?: boolean;
	readonly maxTracks?: number;
	readonly trackFallback?: 'mix' | 'none';
	/**
	 * False when no source route reaches Master: do not publish
	 * the Master track; from Gate 1 the send is unavailable
	 * (explicit no-send, no raw fallback). Absent = routed.
	 */
	readonly masterRouted?: boolean;
	/** Fixed-track capture failure from main, or null. While set
	 * the lifecycle keeps Master inactive (explicit no-send). */
	readonly fixedInputError?: string | null;
	/** Gate-ack latch owner snapshot from main (sole owner);
	 * renderer mirrors it, never decides the latch itself. */
	readonly gateAck?: StudioVoiceGateAckSnapshot | null;
	/** Audio share: designated output as screen share without
	 * video, direct, bypassing routing/master/PTT. */
	readonly audioShare?: StudioAudioShareSettings;
	/** Screen-share direct audio is live (unmuted): the audio-share
	 * direct track does not publish alongside it (main suppresses
	 * its PCM, so it would be a silent coexisting track). */
	readonly screenShareAudioDirect?: boolean;
}

export interface StudioTrackPublishPlan {
	/** Publish the one Master OUT stereo track. False only when
	 * nothing is routed to Master. */
	readonly publishMaster: boolean;
	readonly masterName: 'Master';
	/** Audio share with a designated output: screen-share
	 * audio-only track (bus 2, ScreenShareAudio source, no
	 * video track), bypassing routing/master/PTT. Peers present
	 * it as a screen-share tile via its track name marker. */
	readonly publishShareDirect: boolean;
	readonly shareDirectName: string;
	/** Back-compat alias for publishShareDirect. */
	readonly audioShareToFluxer: boolean;
	readonly voiceSend: 'standard' | 'master';
}

/**
 * Pure publish plan. Gate 0 never publishes Master (the
 * standard mic is the foundation send) and only carries the
 * direct audio-share track. From Gate 1, Master OUT publishes
 * as one stereo track unless nothing reaches Master; audio
 * share publishes the designated output as its own
 * screen-share audio-only track bypassing routing/master/PTT.
 */
export function planStudioTrackPublish(
	settings: StudioBridgeSettings,
	gate: number = VOICE_SEND_GATE,
): StudioTrackPublishPlan {
	const publishMaster = gate > 0 && settings.masterRouted !== false;
	const outputName = settings.audioShare?.outputName?.trim() ?? '';
	const publishShareDirect =
		settings.audioShare?.enabled === true && outputName !== '' && settings.screenShareAudioDirect !== true;
	return {
		publishMaster,
		masterName: 'Master',
		publishShareDirect,
		shareDirectName: audioShareTrackName(outputName),
		audioShareToFluxer: publishShareDirect,
		voiceSend: gate > 0 ? 'master' : 'standard',
	};
}

/** Designated share-output identity key: same display name
 * is not the same output. A change is a proof flip — the
 * old output's PCM verdict/claim must not publish or prove
 * the newly designated output. */
export function studioShareDesignationKey(settings: StudioBridgeSettings): string {
	const share = settings.audioShare;
	return [
		share?.enabled === true ? '1' : '0',
		share?.outputName?.trim() ?? '',
		share?.outputId ?? '',
		share?.outputGroup ?? '',
		share?.channelPairStart ?? '',
	].join('|');
}

export interface StudioBridgeHandle {
	stop(): Promise<void>;
	readonly voiceSend: StudioTrackPublishPlan['voiceSend'];
	/** False in Gate 0, or when nothing reaches Master. */
	readonly publishMaster: boolean;
	/**
	 * Resolves true when the first Master PCM frame (bus 1)
	 * actually arrives; false when the bridge stops first. The
	 * lifecycle uses this to activate Master as the send, or
	 * stay in explicit unavailable no-send.
	 */
	readonly firstMasterPcm: Promise<boolean>;
	/** Date.now() of the latest Master PCM frame, or 0. The
	 * lifecycle watchdog uses this to show explicit no-send if
	 * PCM stops mid-call instead of leaving a dead Master track
	 * looking live. */
	readonly lastMasterPcmAtMs: () => number;
	/**
	 * Activate/deactivate the Master track as the audible send.
	 * Activation (lifecycle confirmed PCM) enables
	 * + unmutes it regardless of call mute; mute/PTT are
	 * post-master engine gates, never a publication mute.
	 * Rejects when the publication mute/unmute fails (or the
	 * Master publication is missing): the lifecycle must
	 * surface that as explicit no-send, never claim Master is
	 * live. A superseded call resolves; the latest desired
	 * state owns the outcome.
	 */
	setSendActive(active: boolean): Promise<void>;
	/**
	 * LiveKit sender proof for the Master publication: the
	 * RTCRtpSender exists, its track is the Master track and
	 * live, the publication is unmuted, and outbound-rtp
	 * bytes/packets actually sent so far. A published-but-
	 * 0-byte track is NOT sending; the lifecycle only claims
	 * Master after these counters increase past a baseline.
	 * Never rejects: absence/failure is reported in the proof.
	 */
	probeMasterSender(): Promise<StudioMasterSenderProof>;
	/** Direct audio-share (bus 2) publication planned/present.
	 * False while screen-share direct audio wins (suppressed)
	 * or no output is designated. */
	readonly publishShareDirect: boolean;
	/** Date.now() of the latest bus-2 PCM frame, or 0. The
	 * share watchdog requires fresh PCM: a published share
	 * track fed by a dead engine path is not sending audio. */
	readonly lastShareDirectPcmAtMs: () => number;
	/** Bus-2 PCM frames received by this bridge (proof counter,
	 * distinct from Master bus-1 frames). */
	readonly shareDirectPcmFrames: () => number;
	/**
	 * LiveKit sender proof for the direct-share publication,
	 * same contract as probeMasterSender but for bus 2 only:
	 * Master counters never prove the share, and vice versa.
	 * Never rejects.
	 */
	probeShareDirectSender(): Promise<StudioMasterSenderProof>;
	/**
	 * Apply a settings/proof flip in place: routing,
	 * screen-share suppression and share designation changes
	 * unpublish/republish only the affected track (after its
	 * PCM is re-proven fresh), never restart the bridge or
	 * drop the other send. Rejects when an unpublish fails
	 * (the old track may still be live: explicit failure,
	 * never a silent double publish).
	 */
	updateSettings(settings: StudioBridgeSettings): Promise<void>;
	/**
	 * Activate/deactivate the direct-share track, same
	 * contract as setSendActive: activation first proves
	 * bus-2 PCM fresh and publishes (muted), then enables +
	 * unmutes; the lifecycle claims sharing only after
	 * sender+content proof. Deactivation disables now.
	 */
	setShareDirectActive(active: boolean): Promise<void>;
	/** Actual publication presence (desired != published:
	 * nothing publishes before its PCM proof). */
	masterPublished(): boolean;
	shareDirectPublished(): boolean;
	/** Per-bus PCM content/rate/jitter counters (proof). */
	masterContentCounters(): StudioPcmContentCounters;
	shareDirectContentCounters(): StudioPcmContentCounters;
	/** Per-bus worklet drawn-frame counters, or null before
	 * the processor first reports (unknown, never proof).
	 * External evidence for gate-open drawn-content proof
	 * and diagnostics; sender probes carry the same data. */
	masterWorkletCounters(): StudioWorkletProofCounters | null;
	shareDirectWorkletCounters(): StudioWorkletProofCounters | null;
	/** Actual AudioContext sampleRate/state (proof, not the
	 * requested 48 kHz). */
	contextSampleRate(): number;
	contextState(): string;
	/** Publish/unpublish evidence counters. */
	publishCounters(): StudioBridgePublishCounters;
}

export interface StudioBridgePublishCounters {
	readonly masterPublishes: number;
	readonly masterUnpublishes: number;
	readonly sharePublishes: number;
	readonly shareUnpublishes: number;
	/** Publish attempts refused by the PCM/context gate. */
	readonly gateRefusals: number;
	readonly publishFailures: number;
	/** Publish/unpublish/active operations that missed their
	 * deadline and were abandoned (late settles cleaned up,
	 * never claimed). A hung publishTrack used to latch
	 * publishInFlight forever: no retry, no unpublish, no
	 * stop, no recovery for the rest of the call. */
	readonly publishTimeouts: number;
	readonly unpublishTimeouts: number;
	readonly activeTimeouts: number;
	/** Settings flips coalesced latest-wins behind an
	 * in-flight flip instead of racing it. */
	readonly flipCoalesced: number;
	readonly lastPublishFailureReason: string | null;
	/** Send-active transitions coalesced latest-wins
	 * instead of queueing behind a hung mute/unmute. */
	readonly activeCoalesced: number;
	readonly lastGateReason: string | null;
	/** Publish-gate refusals by `label:reason` (episode-deduped
	 * like gateRefusals): which hop refused, not just how many. */
	readonly gateRefusalsByReason?: Readonly<Record<string, number>>;
	/** Publications found stale (absent from the participant)
	 * and cleared for republish instead of trusted forever. */
	readonly staleRepublishes?: number;
	/** Bus-1 (Master) PCM frames received by this bridge. */
	readonly bus1Frames?: number;
}

/**
 * Is this publication actually live in the participant?
 * True: present by identity or track sid. False: the
 * participant's publication map is readable and it is not
 * there — the publication is stale (unpublished externally,
 * reconnect/hot-swap, standard-mic removal sweep) and must
 * be cleared + republished, never trusted as the send.
 * Null: presence unknown (no readable map); callers keep
 * the publication rather than churn on absent evidence.
 * Pure, exported for tests.
 */
export function isStudioPublicationLiveInParticipant(
	participant: {
		readonly trackPublications?: {
			values(): Iterable<{readonly trackSid?: string | null}>;
		} | null;
	} | null | undefined,
	publication: {readonly trackSid?: string | null} | null | undefined,
): boolean | null {
	if (publication == null) return false;
	const publications = participant?.trackPublications;
	if (publications == null || typeof publications.values !== 'function') return null;
	try {
		for (const candidate of publications.values()) {
			if (candidate === publication) return true;
			if (
				publication.trackSid != null &&
				publication.trackSid !== '' &&
				candidate?.trackSid === publication.trackSid
			) {
				return true;
			}
		}
	} catch {
		return null;
	}
	return false;
}

export interface StudioWorkletProofCounters {
	readonly processFrames: number;
	readonly drawnFrames: number;
	readonly drawnNonSilentFrames: number;
	readonly underrunFrames: number;
	readonly lastReportAtMs: number;
}

/** Parse one worklet stats message into proof counters.
 * Pure, exported for tests; malformed/absent fields are
 * unknown (null), never zero-filled proof. */
export function parseStudioWorkletProofStats(
	data: unknown,
	nowMs: number = Date.now(),
): StudioWorkletProofCounters | null {
	if (data == null || typeof data !== 'object') return null;
	const record = data as Record<string, unknown>;
	if (record.type !== 'studio-latency-stats') return null;
	const fields = ['processFrames', 'drawnFrames', 'drawnNonSilentFrames', 'underrunFrames'] as const;
	for (const field of fields) {
		const value = record[field];
		if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
	}
	return {
		processFrames: record.processFrames as number,
		drawnFrames: record.drawnFrames as number,
		drawnNonSilentFrames: record.drawnNonSilentFrames as number,
		underrunFrames: record.underrunFrames as number,
		lastReportAtMs: nowMs,
	};
}

export interface StudioMasterSenderProof {
	/** Publication found for the Master track. */
	readonly publicationPresent: boolean;
	/** RTCRtpSender exists and carries the Master track. */
	readonly senderPresent: boolean;
	/** Publication muted flag (null = unknown/no publication). */
	readonly publicationMuted: boolean | null;
	/** Sender track readyState ('live' expected), or null. */
	readonly senderTrackState: string | null;
	/** outbound-rtp bytesSent for audio, or null when stats
	 * are unavailable / carry no audio outbound report. */
	readonly bytesSent: number | null;
	readonly packetsSent: number | null;
	readonly atMs: number;
	/** Actual bridge AudioContext state/sampleRate at probe
	 * time: counters from a suspended or wrong-rate context
	 * are silence/wrong-pitch packets, never proof. */
	readonly contextState: string | null;
	readonly contextSampleRate: number | null;
	/** Sender track enabled flag (a disabled track sends
	 * silence frames whose counters still advance). */
	readonly trackEnabled: boolean | null;
	/** PCM content counters for this bus at probe time: the
	 * claim requires content to advance with the counters. */
	readonly content: StudioPcmContentCounters | null;
	/** Worklet drawn-frame counters for this bus at probe
	 * time: PCM reaching the bridge is not proof the ring
	 * was drawn into the track. Null = no worklet report
	 * yet (unknown, never proof). */
	readonly worklet: StudioWorkletProofCounters | null;
	/** media-source stats when the browser reports them
	 * (diagnostic content evidence; absence is not proof
	 * either way and never substitutes for PCM content). */
	readonly audioEnergy: number | null;
	readonly samplesDurationSec: number | null;
	/** Why proof is incomplete, or null when fully readable. */
	readonly error: string | null;
}

interface SenderStatsEntry {
	readonly type?: string;
	readonly kind?: string;
	readonly mediaType?: string;
	readonly bytesSent?: number;
	readonly packetsSent?: number;
	readonly totalAudioEnergy?: number;
	readonly totalSamplesDuration?: number;
}

export interface StudioSenderStats {
	readonly bytesSent: number | null;
	readonly packetsSent: number | null;
	readonly audioEnergy: number | null;
	readonly samplesDurationSec: number | null;
}

/**
 * Extract audio outbound-rtp counters from an RTCStatsReport
 * (Map-like with forEach). Pure, exported for tests. Returns
 * nulls when no audio outbound report exists — the caller
 * must treat that as unproven, never as sending.
 */
export function parseMasterSenderStats(
	report:
		| {
				forEach(callback: (entry: SenderStatsEntry) => void): void;
		  }
		| null
		| undefined,
): StudioSenderStats {
	let bytesSent: number | null = null;
	let packetsSent: number | null = null;
	let audioEnergy: number | null = null;
	let samplesDurationSec: number | null = null;
	try {
		report?.forEach((entry) => {
			const kind = entry?.kind ?? entry?.mediaType;
			if (kind != null && kind !== 'audio') return;
			if (entry?.type === 'outbound-rtp') {
				if (typeof entry.bytesSent === 'number' && Number.isFinite(entry.bytesSent)) {
					bytesSent = (bytesSent ?? 0) + entry.bytesSent;
				}
				if (typeof entry.packetsSent === 'number' && Number.isFinite(entry.packetsSent)) {
					packetsSent = (packetsSent ?? 0) + entry.packetsSent;
				}
			} else if (entry?.type === 'media-source') {
				if (typeof entry.totalAudioEnergy === 'number' && Number.isFinite(entry.totalAudioEnergy)) {
					audioEnergy = (audioEnergy ?? 0) + entry.totalAudioEnergy;
				}
				if (typeof entry.totalSamplesDuration === 'number' && Number.isFinite(entry.totalSamplesDuration)) {
					samplesDurationSec = (samplesDurationSec ?? 0) + entry.totalSamplesDuration;
				}
			}
		});
	} catch {
		return {bytesSent: null, packetsSent: null, audioEnergy: null, samplesDurationSec: null};
	}
	return {bytesSent, packetsSent, audioEnergy, samplesDurationSec};
}

export type StudioSenderProofReason =
	| 'sender-proven'
	| 'sender-proof-error'
	| 'sender-missing'
	| 'sender-muted'
	| 'sender-track-ended'
	| 'sender-track-disabled'
	| 'context-not-running'
	| 'context-sample-rate-mismatch'
	| 'context-unknown'
	| 'content-missing'
	| 'content-stalled'
	| 'content-invalid'
	| 'pcm-rate-unmeasured'
	| 'pcm-rate-invalid'
	| 'pcm-jitter-unmeasured'
	| 'pcm-jitter-invalid'
	| 'content-silent'
	| 'worklet-not-drawing'
	| 'worklet-content-silent'
	| 'sender-counters-stalled'
	| 'sender-baseline-missing';

/** Worklet report older than this is not a live render path
 * (reports land every 100 ms of processed audio). */
export const STUDIO_WORKLET_PROOF_FRESH_MS = 750;
/** Drawn frames that must advance with the sender counters
 * (10 ms at 48 kHz, mirroring the PCM content minimum). */
export const STUDIO_WORKLET_MIN_DRAWN_ADVANCE_FRAMES = 480;

/**
 * Evaluate sender content proof with its named failure.
 * True (`sender-proven`) only when bytes/packets actually
 * left after `baseline` AND every hop carried real signal:
 * sender present/unmuted/live/enabled, context running at a
 * real 48 kHz, PCM content advanced at a measured-valid
 * rate and jitter with non-silent frames (unless silence is
 * proven intentional by the caller), and the worklet
 * actually drew those frames into the track. All-silence,
 * an undrawn ring and an unmeasured rate each fail with
 * their own name instead of passing on DTX-off silence
 * packets whose counters advance regardless. Pure.
 */
export function evaluateStudioSenderProof(
	baseline: StudioMasterSenderProof | null,
	current: StudioMasterSenderProof,
	options?: {readonly allowSilence?: boolean; readonly requireAudible?: boolean},
): {advanced: boolean; reason: StudioSenderProofReason} {
	const fail = (reason: StudioSenderProofReason) => ({advanced: false, reason});
	// Any proof error (stats unreadable, sender track mismatch,
	// bridge AudioContext not running) voids the counters.
	if (current.error != null) return fail('sender-proof-error');
	if (!current.publicationPresent || !current.senderPresent) return fail('sender-missing');
	if (current.publicationMuted !== false) return fail('sender-muted');
	if (current.senderTrackState !== 'live') return fail('sender-track-ended');
	if (current.trackEnabled !== true) return fail('sender-track-disabled');
	const context = evaluateStudioAudioContextProof({
		state: current.contextState,
		sampleRate: current.contextSampleRate,
	});
	if (!context.ok) {
		return fail(context.reason === 'context-ok' ? 'context-unknown' : context.reason);
	}
	if (baseline == null) return fail('sender-baseline-missing');
	const contentReason = studioPcmContentAdvanceReason(baseline.content, current.content, {
		requireAudible: options?.requireAudible,
	});
	if (contentReason != null) return fail(contentReason);
	if (
		baseline.worklet == null ||
		current.worklet == null ||
		current.atMs - current.worklet.lastReportAtMs > STUDIO_WORKLET_PROOF_FRESH_MS ||
		current.worklet.drawnFrames - baseline.worklet.drawnFrames < STUDIO_WORKLET_MIN_DRAWN_ADVANCE_FRAMES
	) {
		return fail('worklet-not-drawing');
	}
	// Drawn silence is a failure only when the PCM itself
	// carried non-silent content that never reached the
	// track (starved/wrong ring). PCM silence drawn as
	// silence is a quiet-but-live path (empty-but-valid):
	// failing it dropped a healthy send 2 s after gate open
	// and demanded speech before any recovery.
	const pcmNonSilentAdvanced =
		baseline.content != null &&
		current.content != null &&
		current.content.nonSilentFrames > baseline.content.nonSilentFrames;
	if (
		(pcmNonSilentAdvanced || options?.requireAudible === true) &&
		current.worklet.drawnNonSilentFrames <= baseline.worklet.drawnNonSilentFrames
	) {
		return fail('worklet-content-silent');
	}
	const bytesAdvanced =
		baseline.bytesSent != null && current.bytesSent != null && current.bytesSent > baseline.bytesSent;
	const packetsAdvanced =
		baseline.packetsSent != null && current.packetsSent != null && current.packetsSent > baseline.packetsSent;
	if (!bytesAdvanced && !packetsAdvanced) return fail('sender-counters-stalled');
	return {advanced: true, reason: 'sender-proven'};
}

/** Audible drawn content advanced past the baseline: PCM
 * non-silent frames AND worklet drawn non-silent frames.
 * Separate from liveness — a quiet path is live without
 * this, and this is what gate-open re-proof tracks. */
export function studioSenderProofAudible(
	baseline: StudioMasterSenderProof | null,
	current: StudioMasterSenderProof,
): boolean {
	return (
		baseline?.content != null &&
		current.content != null &&
		current.content.nonSilentFrames > baseline.content.nonSilentFrames &&
		baseline.worklet != null &&
		current.worklet != null &&
		current.worklet.drawnNonSilentFrames > baseline.worklet.drawnNonSilentFrames
	);
}

export function masterSenderProofAdvanced(
	baseline: StudioMasterSenderProof | null,
	current: StudioMasterSenderProof,
	options?: {readonly allowSilence?: boolean; readonly requireAudible?: boolean},
): boolean {
	return evaluateStudioSenderProof(baseline, current, options).advanced;
}

/** Generic sender-proof aliases (Master and direct share). */
export type StudioSenderProof = StudioMasterSenderProof;
export const parseSenderStats = parseMasterSenderStats;
export const senderProofAdvanced = masterSenderProofAdvanced;

export interface StudioMasterSendActiveTarget {
	readonly track: {enabled: boolean};
	readonly publication: {
		mute(): Promise<unknown>;
		unmute(): Promise<unknown>;
	} | null;
}

/**
 * Apply one Master send-active transition. Track enable is
 * immediate for deactivation (silence even if publication
 * mute then fails). Activation failure disables the track
 * again so nothing claims to send. When superseded by a
 * newer transition (`isCurrent` false) the newer call owns
 * the track flag; a late unmute success must not leave the
 * track enabled behind a deactivation.
 */
export async function applyStudioMasterSendActive(
	target: StudioMasterSendActiveTarget,
	active: boolean,
	isCurrent: () => boolean = () => true,
): Promise<void> {
	if (isCurrent()) target.track.enabled = active;
	if (target.publication == null) {
		if (!active) return;
		if (isCurrent()) target.track.enabled = false;
		throw new Error('Master publication missing; cannot activate send');
	}
	try {
		await (active ? target.publication.unmute() : target.publication.mute());
	} catch (error) {
		if (active && isCurrent()) target.track.enabled = false;
		throw error;
	}
	if (active && !isCurrent()) target.track.enabled = false;
}

/** Publish-path deadlines. Every LiveKit/worklet operation
 * on the publish path is bounded: a hung publishTrack,
 * mute/unmute or unpublish must surface as a counted,
 * named failure with a retry path, never latch the track
 * (and with it activation, flips and stop) forever. */
export const STUDIO_PUBLISH_TIMEOUT_MS = 2_500;
export const STUDIO_UNPUBLISH_TIMEOUT_MS = 2_500;
export const STUDIO_TRACK_ACTIVE_TIMEOUT_MS = 2_500;
export const STUDIO_WORKLET_READY_TIMEOUT_MS = 2_500;

export async function withStudioPublishTimeout<T>(
	promise: Promise<T>,
	timeoutMs: number,
	label: string,
	onLateResolve?: (value: T) => void,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | null = null;
	let timedOut = false;
	try {
		return await Promise.race([
			promise.then((value) => {
				if (timedOut) onLateResolve?.(value);
				return value;
			}),
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => {
					timedOut = true;
					reject(new Error(`studio ${label} timed out after ${timeoutMs}ms`));
				}, timeoutMs);
			}),
		]);
	} finally {
		if (timer != null) clearTimeout(timer);
	}
}

const workletReadyByContext = new WeakMap<AudioContext, Promise<void>>();

/**
 * Register the worklet processor exactly once per AudioContext.
 * Registering the same processor name twice on one context
 * throws NotSupportedError (Web Audio spec).
 */
function ensureWorklet(context: AudioContext): Promise<void> {
	let ready = workletReadyByContext.get(context);
	if (ready == null) {
		const blob = new Blob([WORKLET_SOURCE], {type: 'application/javascript'});
		const url = URL.createObjectURL(blob);
		ready = context.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url));
		workletReadyByContext.set(context, ready);
	}
	return ready;
}

/**
 * Standing jitter prebuffer for the publish rings (Master OUT
 * and direct share). Engine PCM arrives as 5 ms IPC frames
 * through the renderer main thread; a zero-standing ring
 * underruns on any main-thread/IPC stall longer than the
 * current frame phase and, input then arriving at exactly
 * realtime rate, never rebuilds standing fill — the same
 * perpetual-choppiness defect the Discord receive prebuffer
 * fixed. 40 ms absorbs those stalls; function/stability win
 * over the added send latency.
 */
export const STUDIO_PUBLISH_JITTER_MS = 40;

async function createBusTrack(
	context: AudioContext,
	bus: number,
	channels: number,
	onWorkletStats: (stats: StudioWorkletProofCounters) => void,
): Promise<{track: MediaStreamTrack; node: AudioWorkletNode}> {
	await ensureWorklet(context);
	const node = new AudioWorkletNode(context, 'fluxer-studio-pcm', {
		numberOfInputs: 0,
		numberOfOutputs: 1,
		outputChannelCount: [channels],
		processorOptions: {channels, jitterBufferMs: STUDIO_PUBLISH_JITTER_MS},
	});
	const path = studioLatencyPathForBus(bus);
	node.port.onmessage = (event) => {
		recordStudioWorkletStats(path, event.data);
		const proof = parseStudioWorkletProofStats(event.data);
		if (proof != null) onWorkletStats(proof);
	};
	recordStudioContextLatency(path, context);
	const destination = context.createMediaStreamDestination();
	node.connect(destination);
	const track = destination.stream.getAudioTracks()[0];
	if (track == null) throw new Error('studio PCM destination produced no track');
	return {track, node};
}

/**
 * Latest-intent transition queue: at most one running and
 * one pending transition. The previous per-track promise
 * chain appended every mute/unmute behind a hung lower
 * operation (publication mute/unmute, publish), so retries
 * accumulated without bound and stale transitions replayed
 * in order when the hang cleared. Here a newer intent
 * replaces the pending one (counted); superseded waiters
 * settle with the latest transition, whose own sequence
 * check owns the outcome. Track.enabled is still applied
 * synchronously by the caller, so deactivation silences
 * immediately even while a transition is hung.
 */
export class StudioCoalescedTransitionQueue {
	coalesced = 0;
	/** Transitions abandoned at the deadline (waiters
	 * rejected, queue moved on to the latest intent). */
	timeouts = 0;
	private running = false;
	constructor(private readonly transitionTimeoutMs: number = 0) {}
	private pending: {
		run: () => Promise<void>;
		waiters: Array<{
			resolve: () => void;
			reject: (error: unknown) => void;
		}>;
	} | null = null;

	enqueue(run: () => Promise<void>): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			if (this.pending != null) {
				this.coalesced += 1;
				this.pending.run = run;
				this.pending.waiters.push({resolve, reject});
			} else {
				this.pending = {run, waiters: [{resolve, reject}]};
			}
			if (this.running) return;
			this.running = true;
			void (async () => {
				try {
					while (this.pending != null) {
						const current = this.pending;
						this.pending = null;
						try {
							if (this.transitionTimeoutMs > 0) {
								await withStudioPublishTimeout(
									current.run(),
									this.transitionTimeoutMs,
									'send-active-transition',
								);
							} else {
								await current.run();
							}
							for (const waiter of current.waiters) waiter.resolve();
						} catch (error) {
							if (error instanceof Error && error.message.includes('timed out')) {
								this.timeouts += 1;
							}
							for (const waiter of current.waiters) waiter.reject(error);
						}
					}
				} finally {
					this.running = false;
				}
			})();
		});
	}
}

export async function startStudioPcmBridge(
	participant: LocalParticipant,
	settings: StudioBridgeSettings = {},
): Promise<StudioBridgeHandle> {
	const globalPcm = (window as unknown as {fluxerStudioPcm?: StudioPcmGlobal}).fluxerStudioPcm;
	if (globalPcm == null) throw new Error('studio PCM bridge unavailable (not desktop)');
	const context = new AudioContext({sampleRate: STUDIO_PCM_SAMPLE_RATE, latencyHint: 'interactive'});
	let currentSettings = settings;
	let plan = planStudioTrackPublish(currentSettings);
	let resolveFirstMasterPcm: (value: boolean) => void = () => undefined;
	const firstMasterPcm = new Promise<boolean>((resolve) => {
		resolveFirstMasterPcm = resolve;
	});
	let firstMasterPcmSeen = false;
	let stopped = false;
	let stopPromise: Promise<void> | null = null;
	let unsubscribe: (() => void) | null = null;
	const publications: Array<LocalTrackPublication> = [];
	const publishCounters = {
		masterPublishes: 0,
		masterUnpublishes: 0,
		sharePublishes: 0,
		shareUnpublishes: 0,
		gateRefusals: 0,
		publishFailures: 0,
		publishTimeouts: 0,
		unpublishTimeouts: 0,
		activeTimeouts: 0,
		flipCoalesced: 0,
		lastPublishFailureReason: null as string | null,
		activeCoalesced: 0,
		lastGateReason: null as string | null,
		gateRefusalsByReason: {} as Record<string, number>,
		staleRepublishes: 0,
	};

	/**
	 * One track's publish state. Desired/suppressed are intent
	 * (settings/proof flips); publication is evidence. A flip
	 * touches only its own track: Master never falls because
	 * share suppression flipped, and share never falls because
	 * Master routing flipped.
	 */
	interface BusState {
		readonly bus: 1 | 2;
		readonly label: string;
		desired: boolean;
		suppressed: boolean;
		name: string;
		/** Share designation identity (bus 2); '' for Master. */
		identity: string;
		created: {track: MediaStreamTrack; node: AudioWorkletNode} | null;
		publication: LocalTrackPublication | null;
		/** Name/identity the live publication was published
		 * under; a mismatch with current intent means a flip
		 * unpublish failed and must be retried, never that
		 * the old track proves the new designation. */
		publishedName: string | null;
		publishedIdentity: string | null;
		activeDesired: boolean;
		publishInFlight: Promise<LocalTrackPublication | null> | null;
		unpublishInFlight: Promise<void> | null;
		/** Bumped on every unpublish/flip-off: a publish that
		 * lands after its flip must unpublish itself, never
		 * resurrect the superseded track. */
		generation: number;
		readonly meter: StudioPcmContentMeter;
		/** Latest worklet drawn-frame proof for this bus;
		 * null until the processor first reports. */
		worklet: StudioWorkletProofCounters | null;
		/** Current publish-proof episode: publish requires
		 * frames + a measured window AFTER this instant.
		 * Reset on every desired/suppression/name flip and
		 * every unpublish, so a verdict measured while
		 * undesired/suppressed (meter keeps counting, ring
		 * gets nothing) or before a republish flip can
		 * never publish the track on old PCM. */
		proofStartMs: number;
		framesAtProofStart: number;
		lastPcmAtMs: number;
		nextPublishRetryAtMs: number;
		/** Send-active transitions are serialized and sequenced
		 * per track: a rapid activate/deactivate/activate cannot
		 * let an older mute/unmute land last. */
		activeSeq: number;
		activeQueue: StudioCoalescedTransitionQueue;
		/** Last stale-publication verification (frame throttle). */
		lastStaleCheckAtMs: number;
	}
	const masterState: BusState = {
		bus: 1,
		label: 'Master',
		desired: plan.publishMaster,
		suppressed: false,
		name: plan.masterName,
		identity: '',
		created: null,
		publication: null,
		publishedName: null,
		publishedIdentity: null,
		activeDesired: false,
		publishInFlight: null,
		unpublishInFlight: null,
		generation: 0,
		meter: new StudioPcmContentMeter(),
		worklet: null,
		proofStartMs: Date.now(),
		framesAtProofStart: 0,
		lastPcmAtMs: 0,
		nextPublishRetryAtMs: 0,
		activeSeq: 0,
		activeQueue: new StudioCoalescedTransitionQueue(STUDIO_PUBLISH_TIMEOUT_MS + STUDIO_TRACK_ACTIVE_TIMEOUT_MS + 1_000),
		lastStaleCheckAtMs: 0,
	};
	const shareState: BusState = {
		bus: 2,
		label: 'Direct share',
		desired: plan.publishShareDirect || currentSettings.screenShareAudioDirect === true,
		suppressed: currentSettings.screenShareAudioDirect === true,
		name: plan.shareDirectName,
		identity: studioShareDesignationKey(currentSettings),
		created: null,
		publication: null,
		publishedName: null,
		publishedIdentity: null,
		activeDesired: false,
		publishInFlight: null,
		unpublishInFlight: null,
		generation: 0,
		meter: new StudioPcmContentMeter(),
		worklet: null,
		proofStartMs: Date.now(),
		framesAtProofStart: 0,
		lastPcmAtMs: 0,
		nextPublishRetryAtMs: 0,
		activeSeq: 0,
		activeQueue: new StudioCoalescedTransitionQueue(STUDIO_PUBLISH_TIMEOUT_MS + STUDIO_TRACK_ACTIVE_TIMEOUT_MS + 1_000),
		lastStaleCheckAtMs: 0,
	};
	// Share desired means designated+enabled; suppression is a
	// separate flip so lifting it republishes without restart.
	shareState.desired =
		currentSettings.audioShare?.enabled === true && (currentSettings.audioShare.outputName?.trim() ?? '') !== '';

	/** Start a fresh publish-proof episode for one bus:
	 * only PCM frames and a measured window after now can
	 * publish it. Cumulative counters keep counting (they
	 * are lifetime evidence); the episode baseline is what
	 * separates current proof from old PCM. */
	const resetProofEpisode = (state: BusState): void => {
		state.proofStartMs = Date.now();
		state.framesAtProofStart = state.meter.snapshot().frames;
		// The measured window must contain only post-flip
		// frames, freshness must be re-earned by post-flip
		// PCM, and drawn-frame evidence belongs to the old
		// track/ring: none of it may prove the flipped track.
		state.meter.resetEpisode();
		state.lastPcmAtMs = 0;
		state.worklet = null;
	};

	const publishGate = (state: BusState) => {
		const content = state.meter.snapshot();
		return evaluateStudioPublishGate({
			desired: state.desired,
			suppressed: state.suppressed,
			pcmAgeMs: state.lastPcmAtMs > 0 ? Date.now() - state.lastPcmAtMs : null,
			rateValid: content.rateValid,
			jitterValid: content.jitterValid,
			proofCurrent: isStudioPcmProofCurrent(content, state.proofStartMs, state.framesAtProofStart),
			contextState: context.state,
			contextSampleRate: context.sampleRate,
		});
	};

	async function unpublishState(state: BusState, fromPublish = false): Promise<void> {
		if (state.unpublishInFlight != null) {
			// The in-flight unpublish is already waiting for
			// this publish: joining it from inside the publish
			// would deadlock. It unpublishes the landed track.
			return fromPublish ? Promise.resolve() : state.unpublishInFlight;
		}
		const run = (async (): Promise<void> => {
			state.generation += 1;
			state.activeDesired = false;
			state.activeSeq += 1;
			// Republish must re-prove on PCM after this
			// unpublish, never on the verdict that published
			// the retiring track.
			resetProofEpisode(state);
			if (state.created != null) state.created.track.enabled = false;
			// A publish landing after its flip unpublishes
			// itself via fromPublish: awaiting its own
			// publishInFlight there would deadlock.
			if (!fromPublish && state.publishInFlight != null) {
				await state.publishInFlight.catch(() => null);
			}
			const publication = state.publication;
			if (publication?.track != null) {
				// Failure keeps the publication registered so a
				// retry/stop can finish it: a replacement must
				// never double-publish beside a live old track.
				// Bounded: a hung unpublish releases the caller
				// (counted) and a later retry/stop re-attempts
				// instead of latching unpublishInFlight forever.
				try {
					await withStudioPublishTimeout(
						participant.unpublishTrack(publication.track),
						STUDIO_UNPUBLISH_TIMEOUT_MS,
						`${state.label} unpublish`,
					);
				} catch (error) {
					if (error instanceof Error && error.message.includes('timed out')) {
						publishCounters.unpublishTimeouts += 1;
						publishCounters.lastPublishFailureReason = `${state.label}-unpublish-timeout`;
					}
					throw error;
				}
				const index = publications.indexOf(publication);
				if (index >= 0) publications.splice(index, 1);
				if (state.bus === 1) publishCounters.masterUnpublishes += 1;
				else publishCounters.shareUnpublishes += 1;
			}
			state.publication = null;
			state.publishedName = null;
			state.publishedIdentity = null;
			state.created?.track.stop();
			state.created = null;
			state.worklet = null;
		})();
		state.unpublishInFlight = run.finally(() => {
			if (state.unpublishInFlight === run || state.unpublishInFlight != null) {
				state.unpublishInFlight = null;
			}
		});
		return state.unpublishInFlight;
	}

	function ensurePublished(state: BusState): Promise<LocalTrackPublication | null> {
		if (stopped) return Promise.resolve(state.publication);
		if (state.publication != null) {
			// Verify, never trust: a publication the participant
			// no longer holds (external unpublish, reconnect,
			// removal sweep) is stale. Returning it forever
			// pinned the call at no-publication while every
			// local flag said published. Clear it and fall
			// through to republish on the still-proven PCM
			// episode (same bus feed; no intent flip happened).
			state.lastStaleCheckAtMs = Date.now();
			if (isStudioPublicationLiveInParticipant(participant, state.publication) !== false) {
				return Promise.resolve(state.publication);
			}
			publishCounters.staleRepublishes += 1;
			console.warn(`[studio] ${state.label} publication stale (absent from participant); republishing`);
			const index = publications.indexOf(state.publication);
			if (index >= 0) publications.splice(index, 1);
			state.publication = null;
			state.publishedName = null;
			state.publishedIdentity = null;
			if (state.created != null) {
				state.created.track.enabled = false;
				state.created.track.stop();
				state.created = null;
				state.worklet = null;
			}
		}
		if (state.publishInFlight != null) return state.publishInFlight;
		const gate = publishGate(state);
		if (!gate.allowed) {
			// Count each distinct refusal reason once per
			// episode, not once per 5 ms PCM frame.
			if (publishCounters.lastGateReason !== `${state.label}:${gate.reason}`) {
				publishCounters.gateRefusals += 1;
				const key = `${state.label}:${gate.reason}`;
				publishCounters.gateRefusalsByReason[key] =
					(publishCounters.gateRefusalsByReason[key] ?? 0) + 1;
				publishCounters.lastGateReason = key;
			}
			return Promise.resolve(null);
		}
		if (Date.now() < state.nextPublishRetryAtMs) return Promise.resolve(null);
		const generation = state.generation;
		const publishName = state.name;
		const publishIdentity = state.identity;
		const run = (async (): Promise<LocalTrackPublication | null> => {
			try {
				if (state.created == null) {
					state.worklet = null;
					const created = await withStudioPublishTimeout(
						createBusTrack(context, state.bus, 2, (stats) => {
							// Stats from a superseded track/ring
							// never prove the current episode.
							if (generation === state.generation) state.worklet = stats;
						}),
						STUDIO_WORKLET_READY_TIMEOUT_MS,
						`${state.label} track-create`,
						(late) => late.track.stop(),
					);
					registerStudioBridgeTrack(created.track);
					if (state.bus === 1) {
						try {
							created.track.contentHint = 'music';
						} catch {
							// Content hint is advisory only.
						}
					}
					created.track.enabled = false;
					state.created = created;
				}
				// Re-prove at the publish instant: PCM/context
				// may have gone stale while the track was made,
				// and a flip may have superseded this publish.
				if (stopped || generation !== state.generation || !publishGate(state).allowed) {
					return null;
				}
				const publishingTrack = state.created.track;
				const publication = await withStudioPublishTimeout(
					participant.publishTrack(publishingTrack, {
						...(state.bus === 1
							? buildStudioMasterPublishOptions(currentSettings)
							: buildStudioMixPublishOptions(currentSettings)),
						name: publishName,
					}),
					STUDIO_PUBLISH_TIMEOUT_MS,
					`${state.label} publish`,
					// A publish landing after its deadline is
					// unpublished immediately: it must not
					// resurrect beside the retry's fresh track.
					(late) => {
						if (late?.track != null) {
							void participant.unpublishTrack(late.track).catch(() => undefined);
						}
					},
				);
				publications.push(publication);
				state.publication = publication;
				state.publishedName = publishName;
				state.publishedIdentity = publishIdentity;
				// Starts muted (track disabled + publication
				// muted): nothing sends until the lifecycle
				// activates and sender+content proof lands.
				// Mute failure is surfaced, not swallowed.
				await withStudioPublishTimeout(
					publication.mute(),
					STUDIO_TRACK_ACTIVE_TIMEOUT_MS,
					`${state.label} publish-mute`,
				);
				if (state.bus === 1) publishCounters.masterPublishes += 1;
				else publishCounters.sharePublishes += 1;
				publishCounters.lastGateReason = null;
				if (
					stopped ||
					generation !== state.generation ||
					!state.desired ||
					state.suppressed ||
					state.name !== publishName ||
					state.identity !== publishIdentity
				) {
					// Flip landed while publishing (incl. a
					// same-desired designation change): the
					// landed track belongs to the old
					// episode and unpublishes itself.
					await unpublishState(state, true);
					return null;
				}
				return publication;
			} catch (error) {
				publishCounters.publishFailures += 1;
				if (error instanceof Error && error.message.includes('timed out')) {
					publishCounters.publishTimeouts += 1;
					publishCounters.lastPublishFailureReason = `${state.label}-publish-timeout`;
				} else {
					publishCounters.lastPublishFailureReason =
						error instanceof Error ? error.message : String(error);
				}
				// Backoff, then PCM frames / activation retry
				// with a FRESH track: recovery never depends
				// on the hung operation settling.
				state.nextPublishRetryAtMs = Date.now() + 1_000;
				const publication = state.publication;
				if (publication?.track != null) {
					const removed = await withStudioPublishTimeout(
						participant.unpublishTrack(publication.track),
						STUDIO_UNPUBLISH_TIMEOUT_MS,
						`${state.label} publish-cleanup-unpublish`,
					).then(
						() => true,
						() => false,
					);
					if (!removed) {
						// Old publication may still be live:
						// keep it registered (track disabled)
						// so stop/retry can finish it and no
						// replacement double-publishes.
						if (state.created != null) state.created.track.enabled = false;
						throw error;
					}
					const index = publications.indexOf(publication);
					if (index >= 0) publications.splice(index, 1);
				}
				state.publication = null;
				state.publishedName = null;
				state.publishedIdentity = null;
				state.created?.track.stop();
				state.created = null;
				state.worklet = null;
				resetProofEpisode(state);
				throw error;
			}
		})();
		state.publishInFlight = run.finally(() => {
			state.publishInFlight = null;
		});
		return state.publishInFlight;
	}

	function setActive(state: BusState, active: boolean): Promise<void> {
		if (stopped) {
			return active
				? Promise.reject(new Error(`${state.label} bridge stopped; cannot activate send`))
				: Promise.resolve();
		}
		if (active && (!state.desired || state.suppressed)) {
			return Promise.reject(
				new Error(
					`${state.label} track not ${state.suppressed ? 'available (suppressed)' : 'routed/designated'}; cannot activate send`,
				),
			);
		}
		const seq = ++state.activeSeq;
		state.activeDesired = active;
		// Immediate flag: deactivation silences now, even while
		// an earlier unmute/publish is still in flight.
		if (state.created != null) state.created.track.enabled = active;
		const run = async (): Promise<void> => {
			if (active) {
				const publication = await ensurePublished(state);
				if (publication == null || state.created == null) {
					throw new Error(`${state.label} PCM/context not proven (${publishGate(state).reason}); not publishing`);
				}
				await withStudioPublishTimeout(
					applyStudioMasterSendActive(
						{track: state.created.track, publication},
						true,
						() => seq === state.activeSeq && !stopped,
					),
					STUDIO_TRACK_ACTIVE_TIMEOUT_MS,
					`${state.label} unmute`,
				);
			} else if (state.created != null && state.publication != null) {
				await withStudioPublishTimeout(
					applyStudioMasterSendActive(
						{track: state.created.track, publication: state.publication},
						false,
						() => seq === state.activeSeq && !stopped,
					),
					STUDIO_TRACK_ACTIVE_TIMEOUT_MS,
					`${state.label} mute`,
				);
			}
		};
		const result = state.activeQueue.enqueue(run).catch((error: unknown) => {
			// Superseded: the newer transition owns the outcome.
			if (seq !== state.activeSeq) return;
			if (error instanceof Error && error.message.includes('timed out')) {
				publishCounters.activeTimeouts += 1;
				publishCounters.lastPublishFailureReason = `${state.label}-active-timeout`;
			}
			throw error;
		});
		publishCounters.activeCoalesced = masterState.activeQueue.coalesced + shareState.activeQueue.coalesced;
		return result;
	}

	/**
	 * Apply one bus's intent flip. Any desired/suppressed/
	 * name/identity change is a new episode: generation and
	 * activation sequence bump (in-flight publish/activation
	 * from the old episode can never land as current), the
	 * old publication unpublishes, an unpublished old track
	 * is stopped so its ring PCM cannot draw into the new
	 * publication, and proof/freshness/worklet evidence
	 * resets. The other bus is untouched. An unpublish
	 * failure keeps the old publication registered under
	 * its published identity and throws; the next flip
	 * retry sees the published/intent mismatch and retries
	 * the unpublish instead of claiming the old track.
	 */
	async function flipBusIntent(
		state: BusState,
		intent: {desired: boolean; suppressed: boolean; name: string; identity: string},
	): Promise<void> {
		const intentChanged =
			state.desired !== intent.desired ||
			state.suppressed !== intent.suppressed ||
			state.name !== intent.name ||
			state.identity !== intent.identity;
		const publishedMismatch =
			state.publication != null &&
			(state.publishedName !== intent.name ||
				state.publishedIdentity !== intent.identity ||
				!intent.desired ||
				intent.suppressed);
		if (!intentChanged && !publishedMismatch) return;
		state.generation += 1;
		state.activeSeq += 1;
		state.activeDesired = false;
		if (state.created != null) state.created.track.enabled = false;
		// Assign intent before any await so PCM frames and
		// publish gates already see the new episode.
		state.desired = intent.desired;
		state.suppressed = intent.suppressed;
		state.name = intent.name;
		state.identity = intent.identity;
		resetProofEpisode(state);
		if (state.publication != null || state.publishInFlight != null) {
			await unpublishState(state);
			// unpublishState reset the episode at its start;
			// frames that landed during the unpublish belong
			// to the old designation, so reset once more.
			resetProofEpisode(state);
		} else if (state.created != null) {
			state.created.track.stop();
			state.created = null;
			state.worklet = null;
		}
	}

	/** Settings flips serialize latest-wins: concurrent
	 * updateSettings calls (reconcile retry behind a slow
	 * flip) must not interleave intent assignment. */
	const updateQueue = new StudioCoalescedTransitionQueue(
		STUDIO_UNPUBLISH_TIMEOUT_MS + STUDIO_PUBLISH_TIMEOUT_MS + 3_000,
	);

	const cleanup = async (): Promise<void> => {
		unsubscribe?.();
		unsubscribe = null;
		// Unpublish failures are surfaced, not swallowed: the
		// lifecycle must not publish a replacement bridge while
		// these tracks may still be live (double publish).
		const failures: Array<unknown> = [];
		for (const state of [masterState, shareState]) {
			try {
				await unpublishState(state);
			} catch (error) {
				failures.push(error);
			}
		}
		await withStudioPublishTimeout(context.close(), STUDIO_UNPUBLISH_TIMEOUT_MS, 'context-close').catch(
			() => undefined,
		);
		if (failures.length > 0) {
			throw new Error(`studio bridge unpublish failed for ${failures.length} track(s)`);
		}
	};

	try {
		if (context.state === 'suspended') {
			await withStudioPublishTimeout(context.resume(), STUDIO_WORKLET_READY_TIMEOUT_MS, 'context-resume').catch(
				() => undefined,
			);
		}
		const contextProof = evaluateStudioAudioContextProof({
			state: context.state,
			sampleRate: context.sampleRate,
		});
		if (!contextProof.ok) {
			// A suspended context renders silence and a
			// wrong-rate context renders 48 kHz PCM at the
			// wrong speed/pitch: publishing either would claim
			// the send with a dead/distorted track. Fail named
			// so the lifecycle shows explicit no-send + retries.
			throw new Error(
				contextProof.reason === 'context-sample-rate-mismatch'
					? `studio AudioContext sampleRate mismatch (actual ${context.sampleRate}, required ${STUDIO_PCM_SAMPLE_RATE})`
					: `studio AudioContext not running (${context.state})`,
			);
		}
		await withStudioPublishTimeout(ensureWorklet(context), STUDIO_WORKLET_READY_TIMEOUT_MS, 'worklet-ready');
		unsubscribe = globalPcm.subscribe((frame) => {
			// Wrong-rate or malformed frames are not content:
			// they must not refresh freshness or reach a ring.
			if (frame.sampleRate !== STUDIO_PCM_SAMPLE_RATE || frame.samples.length === 0) return;
			if (frame.channels !== 2 || (frame.bus !== 1 && frame.bus !== 2)) return;
			recordStudioPcmReceipt(frame.bus, frame.sentAtMs);
			const state = frame.bus === 1 ? masterState : shareState;
			const nowMs = Date.now();
			state.meter.note(frame.samples, frame.channels, nowMs);
			state.lastPcmAtMs = nowMs;
			if (frame.bus === 1 && !firstMasterPcmSeen) {
				firstMasterPcmSeen = true;
				resolveFirstMasterPcm(true);
			}
			if (!state.desired || state.suppressed || stopped) return;
			state.created?.node.port.postMessage(frame.samples);
			if (
				state.publishInFlight == null &&
				(state.publication == null || nowMs - state.lastStaleCheckAtMs >= 250)
			) {
				// PCM just proved this bus: publish (muted) now.
				// A live publication is re-verified against the
				// participant at most every 250 ms so an external
				// unpublish is cleared + republished by the frame
				// stream itself. Failure backs off inside
				// ensurePublished and the lifecycle watchdog
				// names the no-send.
				void ensurePublished(state).catch((error: unknown) => {
					console.warn(`[studio] ${state.label} publish failed; explicit no-send`, error);
				});
			}
			// Bus 0 (legacy Voice mono fold) is dropped, never folded in.
		});
	} catch (error) {
		await cleanup().catch(() => undefined);
		throw error;
	}

	// One sender-proof reader for both publications; the track
	// identity is the separation: Master counters can never
	// prove the direct share and share counters never prove
	// Master.
	const probeSender = async (state: BusState): Promise<StudioMasterSenderProof> => {
		const atMs = Date.now();
		const content = state.meter.snapshot();
		const absent = (error: string): StudioMasterSenderProof => ({
			publicationPresent: false,
			senderPresent: false,
			publicationMuted: null,
			senderTrackState: null,
			bytesSent: null,
			packetsSent: null,
			atMs,
			contextState: context.state,
			contextSampleRate: context.sampleRate,
			trackEnabled: state.created?.track.enabled ?? null,
			content,
			worklet: state.worklet,
			audioEnergy: null,
			samplesDurationSec: null,
			error,
		});
		if (stopped || state.created == null || state.publication == null) {
			return absent(`${state.label} track not published`);
		}
		const track = state.created.track;
		const publication = state.publication;
		if (publication.track?.mediaStreamTrack !== track) {
			return absent(`${state.label} publication missing`);
		}
		if (isStudioPublicationLiveInParticipant(participant, publication) === false) {
			return absent(`${state.label} publication stale (absent from participant)`);
		}
		const sender = publication.track?.sender ?? null;
		const base: StudioMasterSenderProof = {
			publicationPresent: true,
			senderPresent: sender != null && sender.track === track,
			publicationMuted: publication.isMuted ?? null,
			senderTrackState: sender?.track?.readyState ?? null,
			bytesSent: null,
			packetsSent: null,
			atMs,
			contextState: context.state,
			contextSampleRate: context.sampleRate,
			trackEnabled: track.enabled,
			content,
			worklet: state.worklet,
			audioEnergy: null,
			samplesDurationSec: null,
			error: null,
		};
		if (sender == null) return {...base, error: `${state.label} sender missing`};
		if (sender.track !== track) {
			return {...base, error: `${state.label} sender carries a different track`};
		}
		const contextProof = evaluateStudioAudioContextProof({
			state: context.state,
			sampleRate: context.sampleRate,
		});
		if (!contextProof.ok) {
			// A context that suspended (or changed rate) after
			// bridge start renders silence/wrong-pitch into the
			// destination while DTX-off packets keep flowing:
			// counters alone would claim a live Master that
			// sends nothing. Void the proof and try to resume.
			if (context.state === 'suspended') {
				void context.resume().catch(() => undefined);
			}
			return {
				...base,
				error:
					contextProof.reason === 'context-sample-rate-mismatch'
						? `${state.label} AudioContext sampleRate mismatch (actual ${context.sampleRate}, required ${STUDIO_PCM_SAMPLE_RATE})`
						: `${state.label} AudioContext not running (${context.state})`,
			};
		}
		try {
			const report = await sender.getStats();
			const stats = parseMasterSenderStats(report);
			return {
				...base,
				...stats,
				error:
					stats.bytesSent == null && stats.packetsSent == null
						? `${state.label} sender stats carry no audio outbound-rtp counters`
						: null,
			};
		} catch (error) {
			return {
				...base,
				error: `${state.label} sender stats failed: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	};

	return {
		get voiceSend() {
			return plan.voiceSend;
		},
		get publishMaster() {
			return masterState.desired;
		},
		firstMasterPcm,
		lastMasterPcmAtMs: () => masterState.lastPcmAtMs,
		setSendActive(active: boolean): Promise<void> {
			return setActive(masterState, active);
		},
		probeMasterSender(): Promise<StudioMasterSenderProof> {
			return probeSender(masterState);
		},
		get publishShareDirect() {
			return shareState.desired && !shareState.suppressed;
		},
		lastShareDirectPcmAtMs: () => shareState.lastPcmAtMs,
		shareDirectPcmFrames: () => shareState.meter.snapshot().frames,
		probeShareDirectSender(): Promise<StudioMasterSenderProof> {
			return probeSender(shareState);
		},
		updateSettings(next: StudioBridgeSettings): Promise<void> {
			if (stopped) return Promise.resolve();
			const run = async (): Promise<void> => {
				if (stopped) return;
				currentSettings = next;
				plan = planStudioTrackPublish(next);
				const shareDesignated =
					next.audioShare?.enabled === true && (next.audioShare.outputName?.trim() ?? '') !== '';
				const shareSuppressed = next.screenShareAudioDirect === true;
				const shareIdentity = studioShareDesignationKey(next);
				// Flip per track only, in parallel: the other
				// track's publication, claim and counters are
				// untouched, and one track's slow unpublish
				// never delays the other's flip. Failures are
				// surfaced after both were attempted.
				const flips = await Promise.allSettled([
					flipBusIntent(masterState, {
						desired: plan.publishMaster,
						suppressed: false,
						name: plan.masterName,
						identity: '',
					}),
					flipBusIntent(shareState, {
						desired: shareDesignated,
						suppressed: shareSuppressed,
						name: plan.shareDirectName,
						identity: shareIdentity,
					}),
				]);
				const flipFailure = flips.find(
					(result): result is PromiseRejectedResult => result.status === 'rejected',
				);
				if (flipFailure != null) throw flipFailure.reason;
				// Flip-on publishes only through the PCM gate on
				// current-episode proof; until frames + a measured
				// window land after the flip, PCM frames retry.
				// Both tracks attempt in parallel so a hung share
				// publish cannot block Master (each is bounded).
				const publishes = await Promise.allSettled([
					ensurePublished(masterState),
					ensurePublished(shareState),
				]);
				const publishFailure = publishes.find(
					(result): result is PromiseRejectedResult => result.status === 'rejected',
				);
				if (publishFailure != null) throw publishFailure.reason;
			};
			const result = updateQueue.enqueue(run);
			publishCounters.flipCoalesced = updateQueue.coalesced;
			return result;
		},
		setShareDirectActive(active: boolean): Promise<void> {
			return setActive(shareState, active);
		},
		masterPublished: () =>
			masterState.publication != null &&
			isStudioPublicationLiveInParticipant(participant, masterState.publication) !== false,
		shareDirectPublished: () =>
			shareState.publication != null &&
			isStudioPublicationLiveInParticipant(participant, shareState.publication) !== false,
		masterContentCounters: () => masterState.meter.snapshot(),
		shareDirectContentCounters: () => shareState.meter.snapshot(),
		masterWorkletCounters: () => (masterState.worklet == null ? null : {...masterState.worklet}),
		shareDirectWorkletCounters: () => (shareState.worklet == null ? null : {...shareState.worklet}),
		contextSampleRate: () => context.sampleRate,
		contextState: () => context.state,
		publishCounters: () => ({
			...publishCounters,
			gateRefusalsByReason: {...publishCounters.gateRefusalsByReason},
			bus1Frames: masterState.meter.snapshot().frames,
		}),
		stop(): Promise<void> {
			if (stopPromise != null) return stopPromise;
			// Fail closed at stop START, not after cleanup:
			// disable both tracks immediately so an unmute
			// landing during unpublish cannot re-enable a
			// retiring track. Concurrent stops join one
			// cleanup; a failed cleanup may be retried
			// (stopped stays true, so the handle can never be
			// reactivated meanwhile).
			stopped = true;
			for (const state of [masterState, shareState]) {
				state.activeSeq += 1;
				state.activeDesired = false;
				if (state.created != null) state.created.track.enabled = false;
			}
			if (!firstMasterPcmSeen) resolveFirstMasterPcm(false);
			stopPromise = cleanup().catch((error: unknown) => {
				stopPromise = null;
				throw error;
			});
			return stopPromise;
		},
	};
}
