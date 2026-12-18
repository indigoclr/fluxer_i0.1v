// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	audioShareTrackName,
	hasRealScreenShareVideoPublication,
} from '@app/features/voice/components/mixer/AudioShareOutput';
import {
	buildStudioMasterPublishOptions,
	buildStudioMixPublishOptions,
	resolveStudioPublishPlan,
	type StudioMixPublishSettings,
	type StudioPublishPlan,
} from '@app/features/voice/utils/AudioPublishOptions';
import {
	recordStudioContextLatency,
	recordStudioPcmReceipt,
	claimStudioWorkletPath,
	recordStudioWorkletStats,
	releaseStudioWorkletPath,
	studioLatencyPathForBus,
} from '@app/features/voice/studio/LatencyDiagnostics';
import {
	buildAudioSharePlaceholderPublishOptions,
	createAudioSharePlaceholderVideo,
	type AudioSharePlaceholderVideo,
} from '@app/features/voice/studio/AudioSharePlaceholderVideo';
import {
	registerAudioSharePlaceholderOwner,
	registerStudioBridgeTrack,
	syncAudioShareSelfStream,
} from '@app/features/voice/studio/StudioBridgeTracks';
import {
	evaluateStudioAudioContextProof,
	evaluateStudioPublishGate,
	isStudioPcmProofCurrent,
	STUDIO_PCM_FRESH_MS,
	STUDIO_PCM_SAMPLE_RATE,
	StudioPcmContentMeter,
	studioPcmContentAdvanceReason,
	studioPcmFirstZeroHop,
	type StudioPcmContentCounters,
	type StudioPublishGateReason,
} from '@app/features/voice/studio/StudioPcmContent';
import {VOICE_SEND_GATE} from '@app/features/voice/studio/StudioSendPolicy';
import type {StudioVoiceGateAckSnapshot} from '@app/features/voice/engine/StudioVoiceGate';
import {
	STUDIO_WORKLET_PUBLISH_REPRIME_UNDERRUN_FRAMES,
	studioRingWorkletSource,
} from '@app/features/voice/studio/StudioWorkletSource';
import {
	evaluateStudioMasterContextHealth,
	studioContextHealthyProven,
	STUDIO_MASTER_CONTEXT_REGEN_MIN_INTERVAL_MS,
	StudioMasterFeedGate,
	StudioShareFeedGate,
	type StudioMasterContextHealth,
	type StudioMasterFeedCounters,
	type StudioShareFeedCounters,
} from '@app/features/voice/studio/StudioMasterSendIntegrity';
import {LocalAudioTrack, type LocalParticipant, type LocalTrackPublication} from 'livekit-client';

/**
 * Decision clock in this bridge (06 audit 2026-12-18):
 * PCM freshness, proof episodes, gate-refusal duration,
 * retry/backoff deadlines, context-health stall timing and
 * stale-publication throttles all read performance.now()
 * (monotonic), so a wall-clock step can neither expire a
 * live feed nor freeze a dead one as fresh. The only wall
 * reads left stamp display/fallback ages: the worklet
 * report wall base beside its mono stamp, the sender-proof
 * atMs beside monoAtMs, and lastMasterPublishAttemptAtMs.
 */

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
	/** Master (bus 1) integrity stamp from main: native
	 * engine per-bus sequence, engine generation, main
	 * gate epoch and effective gate state. Unstamped Master
	 * frames never enter the publish ring. */
	readonly seq?: number;
	readonly engineGeneration?: number;
	readonly gateEpoch?: number;
	readonly gateOpen?: boolean;
}

interface StudioPcmGlobal {
	/** Truthful PCM ack (H-2): the callback return is the
	 * preload ack outcome. true = this live bridge handled
	 * the frame (intentional gate/muted/not-desired drops
	 * included); false = not this bridge's bus, or the
	 * bridge is stopped. Void is legacy-unproven and must
	 * never be returned: it cannot expire a dead bridge. */
	subscribe(
		callback: (frame: StudioPcmFrame) => boolean,
		identity?: {readonly role: 'voice-bridge' | 'mic-test' | 'local-monitor'},
	): () => void;
}

const WORKLET_SOURCE = studioRingWorkletSource({
	processorName: 'fluxer-studio-pcm',
	defaultChannels: 2,
});

export interface StudioAudioShareSettings {
	/** Effective audio enable: saved intent AND the engine
	 * separation proof not blocked (main-owned). Gates the
	 * bus-2 audio publication/activation only. */
	readonly enabled: boolean;
	/** Saved user intent, proof-independent. The black
	 * placeholder card + gateway self_stream follow intent
	 * (fail-open black picture while proof is blocked);
	 * audio PCM stays proof-gated fail-closed in main and
	 * by `enabled` here. Absent (old main) = `enabled`. */
	readonly intentEnabled?: boolean;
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
	/** Audio share: designated output as screen share (black
	 * placeholder video + direct audio), bypassing
	 * routing/master/PTT. */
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
	 * audio track (bus 2, ScreenShareAudio source), bypassing
	 * routing/master/PTT. */
	readonly publishShareDirect: boolean;
	/** Black placeholder ScreenShare video published beside
	 * the share audio: peers require a ScreenShare video
	 * publication to present/watch the stream at all.
	 * Follows saved intent, NOT effective enable: a blocked
	 * separation proof stops the audio (fail-closed) but
	 * must not drop the card/black picture (fail-open).
	 * A live real video share suppresses it at publish time
	 * (priority, one ScreenShare source). */
	readonly publishShareDirectVideo: boolean;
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
 * screen-share audio track plus black placeholder video,
 * bypassing routing/master/PTT.
 */
export function planStudioTrackPublish(
	settings: StudioBridgeSettings,
	gate: number = VOICE_SEND_GATE,
): StudioTrackPublishPlan {
	const publishMaster = gate > 0 && settings.masterRouted !== false;
	const outputName = settings.audioShare?.outputName?.trim() ?? '';
	const publishShareDirect =
		studioAudioShareEffectiveEnabled(settings) && outputName !== '' && settings.screenShareAudioDirect !== true;
	const publishShareDirectVideo =
		studioAudioShareIntentEnabled(settings) && outputName !== '' && settings.screenShareAudioDirect !== true;
	return {
		publishMaster,
		masterName: 'Master',
		publishShareDirect,
		publishShareDirectVideo,
		shareDirectName: audioShareTrackName(outputName),
		audioShareToFluxer: publishShareDirect,
		voiceSend: gate > 0 ? 'master' : 'standard',
	};
}

/** Designated share-output identity key: same display name
 * is not the same output. A change is a proof flip — the
 * old output's PCM verdict/claim must not publish or prove
 * the newly designated output. */
/** Saved audio-share intent (proof-independent); absent
 * intent field (old main) falls back to effective enable. */
export function studioAudioShareIntentEnabled(settings: StudioBridgeSettings): boolean {
	const share = settings.audioShare;
	return (share?.intentEnabled ?? share?.enabled) === true;
}

/** Effective bus-2 audio enable: proof-unblocked AND
 * intent on (an inconsistent enabled=true/intent=false
 * snapshot must never sound against the user's intent). */
export function studioAudioShareEffectiveEnabled(settings: StudioBridgeSettings): boolean {
	return settings.audioShare?.enabled === true && studioAudioShareIntentEnabled(settings);
}

export function studioShareDesignationKey(settings: StudioBridgeSettings): string {
	const share = settings.audioShare;
	return [
		// Intent, not effective enable: a proof block/resume
		// is not a redesignation and must not reset the
		// claim/placeholder episode as one.
		studioAudioShareIntentEnabled(settings) ? '1' : '0',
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
	/** performance.now() of the latest Master PCM frame, or 0. The
	 * lifecycle watchdog uses this to show explicit no-send if
	 * PCM stops mid-call instead of leaving a dead Master track
	 * looking live. */
	readonly lastMasterPcmMonoMs: () => number;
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
	 * local-egress bytes/packets so far. Local egress is
	 * what this sender handed to the transport; it is NOT
	 * an SFU acknowledgement and never proves a peer heard
	 * anything. A published-but-0-byte track is NOT sending;
	 * the lifecycle only claims Master after these counters
	 * increase past a baseline together with every content
	 * hop. Never rejects: absence/failure is in the proof.
	 */
	probeMasterSender(): Promise<StudioMasterSenderProof>;
	/** Direct audio-share (bus 2) publication planned/present.
	 * False while screen-share direct audio wins (suppressed)
	 * or no output is designated. */
	readonly publishShareDirect: boolean;
	/** performance.now() of the latest bus-2 PCM frame, or 0. The
	 * share watchdog requires fresh PCM: a published share
	 * track fed by a dead engine path is not sending audio. */
	readonly lastShareDirectPcmMonoMs: () => number;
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
	 * contract as setSendActive: the black placeholder video
	 * already presents from designation (bridge start/flip,
	 * before PCM); activation proves bus-2 PCM fresh,
	 * publishes (muted), then enables + unmutes (unless a
	 * real video share already occupies the ScreenShare
	 * source, which suppresses the placeholder); the
	 * lifecycle claims sharing only after sender+content
	 * proof. Placeholder publish failure rejects activation
	 * (audio peers cannot present is not sharing).
	 * Deactivation disables the audio now; the placeholder
	 * withdraws only when the share itself is unwanted.
	 */
	setShareDirectActive(active: boolean): Promise<void>;
	/** Actual publication presence (desired != published:
	 * nothing publishes before its PCM proof). */
	masterPublished(): boolean;
	shareDirectPublished(): boolean;
	/** Black placeholder video actually published + live in
	 * the participant (sender-side videoPublished proof).
	 * True from designation, before PCM/audio activation;
	 * false while a real video share wins or share unwanted. */
	shareDirectVideoPublished(): boolean;
	/** Per-bus PCM content/rate/jitter counters (proof). */
	masterContentCounters(): StudioPcmContentCounters;
	masterFedContentCounters?(): StudioPcmContentCounters;
	shareDirectFedContentCounters?(): StudioPcmContentCounters;
	shareDirectContentCounters(): StudioPcmContentCounters;
	/** Per-bus worklet drawn + rendered-output counters, or
	 * null before the processor first reports (unknown,
	 * never proof). External evidence for gate-open audible
	 * proof and diagnostics; sender probes carry the same. */
	masterWorkletCounters(): StudioWorkletProofCounters | null;
	shareDirectWorkletCounters(): StudioWorkletProofCounters | null;
	/** Actual AudioContext sampleRate/state (proof, not the
	 * requested 48 kHz). */
	contextSampleRate(): number;
	contextState(): string;
	/** Actual AudioContext render clock (seconds): a running
	 * state string with a frozen clock renders nothing. */
	contextCurrentTimeSec(): number;
	/** Master destination track muted flag (true = the
	 * MediaStreamDestination source is not delivering, so
	 * rendered frames never reach the sender track), or
	 * null before the track exists. */
	masterDestinationTrackMuted(): boolean | null;
	/** Publish/unpublish evidence counters. */
	publishCounters(): StudioBridgePublishCounters;
	/** Acoustic stop evidence for the lifecycle orphan
	 * deadline: stopped + unsubscribed + every track disabled
	 * or ended means this handle cannot sound, whatever a
	 * hung unpublish still claims. Optional for test fakes. */
	stopEvidence?: () => {
		readonly stopped: boolean;
		readonly subscribed: boolean;
		readonly tracksSilent: boolean;
		readonly contextsClosed: boolean;
		/** Every tracked publication ended or proven absent
		 * from the participant (disabled-but-published is
		 * NOT silence evidence). */
		readonly publicationsEndedOrAbsent: boolean;
		readonly feedsClosed: boolean;
	};
}

export interface StudioBridgePublishCounters {
	readonly masterPublishes: number;
	readonly masterUnpublishes: number;
	readonly sharePublishes: number;
	readonly shareUnpublishes: number;
	/** Black placeholder video publish/unpublish evidence:
	 * publishes>0 with peer videoPublished=0 names the
	 * receive hop; publishes=0 while share audio publishes
	 * names this sender hop. */
	readonly shareVideoPublishes?: number;
	readonly shareVideoUnpublishes?: number;
	readonly shareVideoPublishFailures?: number;
	/** 04 ruling: placeholder failures (create / publish /
	 * timeout / backoff / cleanup) seen at activation while
	 * proven share audio KEPT flowing; card retry is owned
	 * by the placeholder reconcile timer + backoff. */
	readonly placeholderFailuresAudioKept?: number;
	readonly lastPlaceholderFailureReason?: string | null;
	/** Worklet flush postMessage failures (feed closed
	 * fail-closed, never a sounding tail). */
	readonly ringFlushFailures?: number;
	/** Activations/reconciles where a live real video share
	 * occupied the ScreenShare source, so the placeholder
	 * correctly stayed unpublished (priority). */
	readonly shareVideoSuppressedByRealShare?: number;
	/** Placeholder publishes that landed BEFORE the share
	 * audio was active/unmuted (card-first evidence: peers
	 * see the black screen-share card even with PCM absent).
	 * Zero while shareVideoPublishes>0 names the old
	 * placeholder-after-unmute ordering. */
	readonly shareVideoPublishesBeforeAudioActive?: number;
	/** Gateway self_stream force-syncs actually sent for the
	 * placeholder (peers gate LIVE/card on the voice state,
	 * not the LiveKit publication alone; a real share
	 * force-syncs, the audio share used to rely on the
	 * suppression-eaten LocalTrackPublished handler).
	 * shareVideoPublishes>0 with syncs=0 names this hop. */
	readonly shareSelfStreamSyncs?: number;
	readonly shareSelfStreamSyncAttempts?: number;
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
	/** Master->publish arrival proof: publishTrack attempts
	 * actually issued for Master (gate refusals excluded), so
	 * bus1Frames>0 with masterPublishAttempts=0 names the
	 * gate hop, and attempts>0 with masterPublishes=0 names
	 * the LiveKit publish hop. */
	readonly masterPublishAttempts?: number;
	/** Internal publish-retry timer ticks that re-drove a
	 * desired-but-unpublished bus without waiting for a PCM
	 * frame / settings flip (both dedupe away when nothing
	 * changed, which latched no-publication). */
	readonly publishRetryTicks?: number;
	/** Muted publications issued after a sustained gate
	 * refusal with fresh PCM (existence only; activation
	 * still requires full sender/content proof). */
	readonly gateBypassPublishes?: number;
	/** publishTrack resolved but the publication was absent
	 * from the participant map (room/participant identity
	 * mismatch): counted and retried, never claimed. */
	readonly participantAbsentPublishes?: number;
	/** AudioContext resume attempts from the retry timer. */
	readonly contextResumeAttempts?: number;
	/** performance.now() of the latest Master publish attempt, 0 none. */
	readonly lastMasterPublishAttemptAtMs?: number;
	/** Master publication verified present in the participant
	 * at counter-read time (null = presence unknown). */
	readonly masterPublicationPresent?: boolean | null;
	/** Bridge-start publish kicks (Connected-first: Master
	 * publish generation starts at bridge start, not only
	 * on a later PCM frame / settings flip). */
	readonly bridgeStartPublishKicks?: number;
	/** Worklet registration failures at bridge start; the
	 * bridge still starts (PCM subscription + retry timer)
	 * instead of latching no-publication. */
	readonly workletReadyFailures?: number;
	/** Activation (unmute) attempts/failures across buses.
	 * No equation is claimed for this pair and
	 * attempts - failures is NOT inProgress: attempts count
	 * every accepted setActive(true) call (coalesced and
	 * later-superseded calls included), failures count only
	 * a current-sequence activation that rejected, and a
	 * successful activation has no terminal counter here.
	 * The positive difference after settling is therefore
	 * successes plus superseded/coalesced calls; it can
	 * never go negative, because a failure is counted only
	 * inside the rejection handler of a call that already
	 * counted its attempt. The attempts = proofs + failures
	 * + aborts + inProgress equation belongs to the
	 * lifecycle activationCounters, not to this pair. */
	readonly activationAttempts?: number;
	readonly activationFailures?: number;
	/** Timer-driven activation retries from the
	 * activeDesired recheck (drift: desired active but
	 * publication missing/muted/track disabled). */
	readonly activationRetries?: number;
	/** Internal bus restarts after constant activation
	 * failure: fresh track + muted republish. M1 muted
	 * existence must not stop self-recovery — lifecycle
	 * bridge-restart escalation keys on no-publication,
	 * which a muted M1 publication defeats. */
	readonly activationRestarts?: number;
	readonly lastActivationFailureReason?: string | null;
	/** activeDesired-vs-actual rechecks that found drift
	 * and corrected it (activate or deactivate). */
	readonly activeDesiredRechecks?: number;
	readonly activeDesiredDriftCorrections?: number;
	readonly masterActiveDesired?: boolean;
	readonly shareActiveDesired?: boolean;
	readonly masterActivationFailuresConsecutive?: number;
	readonly shareActivationFailuresConsecutive?: number;
	/** PCM frames dropped at the bridge door (wrong rate /
	 * channels / bus / empty): bus1Frames=0 with this >0
	 * names the IPC frame shape, not the engine. */
	readonly malformedPcmFrames?: number;
	/** AudioContext resume attempts from a user gesture
	 * (autoplay policy: timer resume() alone may stay
	 * pending forever without one). */
	readonly contextGestureResumes?: number;
	/** Master feed-gate evidence: pre-mute drops, silence
	 * substitutions, seq/generation/epoch counters. */
	readonly masterFeed?: StudioMasterFeedCounters;
	/** Direct-share feed-gate evidence: publish-window
	 * drops, muted silence substitutions, fed frames. */
	readonly shareFeed?: StudioShareFeedCounters;
	/** Share publishes issued from a pre-muted
	 * LocalAudioTrack (AddTrack muted:true), like Master. */
	readonly sharePreMutedPublishes?: number;
	/** Share publishes whose muted state could not be
	 * verified after publish (failed closed, never fed). */
	readonly shareMuteConfirmFailures?: number;
	/** Master publishes issued from a pre-muted
	 * LocalAudioTrack (AddTrack muted:true). */
	readonly masterPreMutedPublishes?: number;
	/** Publishes whose muted state could not be verified
	 * after publish (failed closed, never fed). */
	readonly masterMuteConfirmFailures?: number;
	/** Dedicated Master AudioContext recovery evidence. */
	readonly masterContextRegenerations?: number;
	readonly masterContextRegenFailures?: number;
	readonly masterContextStateChanges?: number;
	readonly masterDeviceChanges?: number;
	readonly masterContextLastRegenReason?: string | null;
	/** Dedicated share (bus 2) AudioContext recovery
	 * evidence, mirroring Master: a suspended/wrong-rate/
	 * clock-frozen share context otherwise refuses the
	 * publish gate (context-not-running) forever, the
	 * bypass publishes muted, and activation never claims. */
	readonly shareContextRegenerations?: number;
	readonly shareContextRegenFailures?: number;
	readonly shareContextLastRegenReason?: string | null;
	/** Per-bus PCM hop counters (D-2): subscriber -> accepted
	 * -> consumed (posted to the worklet ring) -> worklet
	 * drawn/rendered, drops separated by reason, so the first
	 * zero names the broken hop instead of one frame total. */
	readonly pcmBuses?: {
		readonly bus1: StudioPcmBusHopCounters;
		readonly bus2: StudioPcmBusHopCounters;
	};
	/** Stops that ended tracks by force after a repeated
	 * unpublish failure (finite orphan resolution). */
	readonly forcedStopTrackEnds?: number;
	readonly stopCleanupAttempts?: number;
}

export interface StudioPcmBusHopCounters {
	readonly subscriberFrames: number;
	readonly acceptedFrames: number;
	readonly consumedFrames: number;
	readonly droppedByReason: Readonly<Record<string, number>>;
	readonly workletDrawnFrames: number | null;
	readonly workletRenderedFrames: number | null;
	readonly workletRenderedNonSilentFrames: number | null;
	/** Ring health (.88 underrun total alone could not separate
	 * one outage from perpetual zero-standing crackle, and
	 * reprime/trim/overflow/ASRC never left the worklet). */
	readonly workletUnderrunFrames?: number | null;
	readonly workletUnderrunEpisodes?: number | null;
	readonly workletMaxContinuousUnderrunFrames?: number | null;
	readonly workletReprimes?: number | null;
	/** Reprime premise label ('burst-gap-unverified' on the
	 * Master ring until a real-device copy decides it) plus
	 * the burst-vs-sustained evidence counters: completed
	 * underrun-episode lengths, input chunk shape, and
	 * unprimed frames spent rebuilding after a reprime. */
	readonly workletReprimePremise?: string | null;
	readonly workletReprimeThresholdFrames?: number | null;
	readonly workletPrebufferFrameCount?: number | null;
	readonly workletCurrentContinuousUnderrunFrames?: number | null;
	readonly workletUnderrunEpisodesCompleted?: number | null;
	readonly workletLastCompletedUnderrunFrames?: number | null;
	readonly workletUnderrunEpisodesOver480Frames?: number | null;
	readonly workletUnderrunEpisodesOver2880Frames?: number | null;
	readonly workletUnderrunEpisodesOver14400Frames?: number | null;
	readonly workletInputChunks?: number | null;
	readonly workletLastInputChunkFrames?: number | null;
	readonly workletMaxInputChunkFrames?: number | null;
	readonly workletInputChunksOver960Frames?: number | null;
	readonly workletMaxFramesBetweenInputChunks?: number | null;
	readonly workletInputGapsOver480Frames?: number | null;
	readonly workletUnprimedFramesAfterReprime?: number | null;
	readonly workletMaxUnprimedFramesAfterReprime?: number | null;
	readonly workletLastUnprimedFramesAfterReprime?: number | null;
	readonly workletTrimmedFrames?: number | null;
	readonly workletOverflowFrames?: number | null;
	readonly workletAsrcPpm?: number | null;
	/** Parsed worklet evidence that never left this module
	 * (.95): the ASRC integral is the LEARNED signed crystal
	 * offset (drift sign+magnitude, where the instantaneous
	 * ppm above is mostly standing error), flush/epoch drops
	 * separate gate flushes from ring loss, and the report
	 * stamp dates every worklet counter beside it. */
	readonly workletAsrcIntegralPpm?: number | null;
	readonly workletAsrcInputFrames?: number | null;
	readonly workletFlushes?: number | null;
	readonly workletFlushedFrames?: number | null;
	readonly workletStaleEpochFrames?: number | null;
	readonly workletLastReportAtMs?: number | null;
	/** Full content meter, not the selected pcm* fields of the
	 * send/share state: rate-window counts, seq gaps and the
	 * gap/rate/jitter change points existed internally and
	 * reached no debug copy, so a jitter/rate failure could
	 * not be named from the copy alone. */
	readonly pcmContent?: StudioPcmContentCounters;
	/** Real samples actually posted to this bus's ring.
	 * Intentional non-feed intervals (gate closed, muted
	 * silence, not desired/suppressed, no track) break its
	 * continuity instead of charging their seq/gap/jitter
	 * to this bus as loss. */
	readonly pcmFedContent?: StudioPcmContentCounters;
	/** First hop still at zero ('subscriber' when nothing
	 * ever arrived), or null when every hop moved. */
	readonly firstZeroHop: string | null;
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
export function findStudioPublicationByTrack<T extends {readonly track?: {readonly mediaStreamTrack?: unknown} | null}>(
	participant: {readonly trackPublications?: {values(): Iterable<T>} | null} | null | undefined,
	track: unknown,
): T | null {
	if (track == null) return null;
	try {
		for (const candidate of participant?.trackPublications?.values() ?? []) {
			if (candidate?.track?.mediaStreamTrack === track) return candidate;
		}
	} catch { return null; }
	return null;
}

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

/** How long a publish-gate refusal may persist with fresh
 * PCM before the track publishes MUTED anyway. Publication
 * existence is not a send claim: activation (unmute) still
 * requires the full rate/jitter/context/sender proof, so a
 * sustained refusal (jitter-invalid under main-thread load,
 * rate window never completing, context suspended) must not
 * also erase the publication itself — that pinned the call
 * at no-publication with PCM flowing and no recovery hop
 * left to move. */
export const STUDIO_PUBLISH_GATE_BYPASS_MS = 5_000;
/** Publish-retry timer period: re-drives desired-but-
 * unpublished buses and stale-publication verification
 * without depending on PCM frames or settings flips. */
export const STUDIO_PUBLISH_RETRY_INTERVAL_MS = 250;

const STUDIO_PUBLISH_BYPASSABLE_REASONS: ReadonlySet<StudioPublishGateReason> = new Set([
	'pcm-proof-stale',
	'pcm-rate-unmeasured',
	'pcm-rate-invalid',
	'pcm-jitter-unmeasured',
	'pcm-jitter-invalid',
	'context-not-running',
	'context-sample-rate-mismatch',
	'context-unknown',
]);

/**
 * May a sustained gate refusal be bypassed to publish the
 * track muted? Only when the bus is desired, unsuppressed
 * and its PCM is actually fresh: not-desired / suppressed /
 * PCM absent-or-stale never bypass (nothing to publish, or
 * publishing would claim a feed that does not exist).
 * Pure, exported for tests.
 */
export function shouldBypassStudioPublishGate(input: {
	readonly reason: StudioPublishGateReason;
	readonly desired: boolean;
	readonly suppressed: boolean;
	/** Bus 1 = Master OUT. Sustained PCM absence on Master
	 * still publishes MUTED for existence (M1): the track
	 * must ride the voice channel so PCM arrival only has
	 * to activate it, instead of the call sitting at
	 * 送信トラックがありません forever when the PCM hop is
	 * the broken one. Activation remains proof-gated, so
	 * existence never claims audio is sending. Share (bus
	 * 2) keeps requiring fresh PCM. */
	readonly bus?: 1 | 2;
	/** Age of latest PCM frame; null = none yet. */
	readonly pcmAgeMs: number | null;
	/** How long this refusal episode has persisted. */
	readonly refusedForMs: number;
}): boolean {
	if (!input.desired || input.suppressed) return false;
	if (input.refusedForMs < STUDIO_PUBLISH_GATE_BYPASS_MS) return false;
	if (
		input.bus === 1 &&
		(input.reason === 'pcm-not-proven' ||
			input.reason === 'pcm-stale' ||
			// Gate order: evaluateStudioPublishGate reports
			// 'pcm-proof-stale' BEFORE pcm-not-proven/pcm-stale,
			// and proof is stale for the whole pre-PCM episode
			// (resetProofEpisode). Without this arm the M1
			// muted pre-publish was unreachable exactly when
			// PCM was absent — the case it exists for — because
			// the generic arm below demands fresh PCM.
			(input.reason === 'pcm-proof-stale' &&
				(input.pcmAgeMs == null || input.pcmAgeMs > STUDIO_PCM_FRESH_MS)))
	) {
		return true;
	}
	if (!STUDIO_PUBLISH_BYPASSABLE_REASONS.has(input.reason)) return false;
	if (input.pcmAgeMs == null || input.pcmAgeMs > STUDIO_PCM_FRESH_MS) return false;
	return true;
}

/** Consecutive activation (unmute/placeholder) failures
 * before the bus restarts internally (fresh track, muted
 * republish). Constant activation failure with a wedged
 * publication/track otherwise retries the same unmute
 * forever: M1 muted existence makes masterPublished true,
 * so lifecycle no-publication restart escalation never
 * fires and self-recovery stops. */
export const STUDIO_ACTIVATION_RESTART_AFTER_FAILURES = 3;
/** Base spacing for timer-driven activation retries. */
export const STUDIO_ACTIVATION_RETRY_MS = 1_000;
/** Minimum spacing between internal bus restarts. */
export const STUDIO_ACTIVATION_RESTART_MIN_INTERVAL_MS = 5_000;

export type StudioShareContextRecoveryAction =
	| 'none'
	| 'resume'
	| 'regenerate'
	| 'no-send-rate'
	| 'no-send-regeneration-exhausted'
	| 'wait-min-interval';

export interface StudioShareContextRecoveryDecision {
	readonly action: StudioShareContextRecoveryAction;
	/** Underlying health verdict (the regeneration reason
	 * when action is 'regenerate' / 'wait-min-interval'). */
	readonly reason: StudioMasterContextHealth;
}

/**
 * Share-bus (bus 2) AudioContext recovery decision: the
 * same health verdicts and bounds as Master (closed,
 * interrupted/suspended past the resume grace after
 * having run, running with a frozen clock, one
 * wrong-sample-rate regeneration then explicit no-send,
 * never-ran suspended stays with gesture resume), plus
 * the same minimum regeneration spacing. Pure, exported
 * for tests; the bridge owns the unpublish-first
 * regeneration itself and never touches the Master bus.
 */
export function evaluateStudioShareContextRecovery(input: {
	readonly state: string;
	readonly sampleRate: number;
	readonly everRan: boolean;
	readonly nonRunningForMs: number;
	readonly clockStalledForMs: number;
	readonly rateRegenerations: number;
	readonly regenerationsSinceHealthy?: number;
	readonly nowMs: number;
	readonly lastRegenAtMs: number;
}): StudioShareContextRecoveryDecision {
	const reason = evaluateStudioMasterContextHealth({
		state: input.state,
		sampleRate: input.sampleRate,
		requiredSampleRate: STUDIO_PCM_SAMPLE_RATE,
		everRan: input.everRan,
		nonRunningForMs: input.nonRunningForMs,
		clockStalledForMs: input.clockStalledForMs,
		rateRegenerations: input.rateRegenerations,
		regenerationsSinceHealthy: input.regenerationsSinceHealthy,
	});
	if (reason === 'ok') return {action: 'none', reason};
	if (reason === 'resume') return {action: 'resume', reason};
	if (reason === 'no-send-rate') return {action: 'no-send-rate', reason};
	if (reason === 'no-send-regeneration-exhausted') {
		return {action: 'no-send-regeneration-exhausted', reason};
	}
	if (
		input.lastRegenAtMs > 0 &&
		input.nowMs - input.lastRegenAtMs < STUDIO_MASTER_CONTEXT_REGEN_MIN_INTERVAL_MS
	) {
		return {action: 'wait-min-interval', reason};
	}
	return {action: 'regenerate', reason};
}

/**
 * One context-regeneration attempt with finite accounting
 * (A-3 exception hole). `begin` runs synchronously before
 * the attempt and owns the finite-limit bookkeeping
 * (last-regen spacing, regenerations-since-healthy, rate
 * count), so an exception ANYWHERE in the attempt — feed
 * close, unpublish, `new AudioContext`, health reset,
 * republish, placeholder reconcile — has already counted
 * toward the cap before it can throw. Any throw/rejection
 * is routed to `failed` exactly once (regen-failure count
 * + named no-send reason, track disabled fail-closed) and
 * swallowed: the health watch retries after the spacing
 * and ends in named regeneration-exhausted at the cap,
 * instead of an unhandled rejection with no failure count
 * and no named reason. A `failed` handler that itself
 * throws cannot resurrect the rejection. Exported for
 * tests; both Master and share regeneration run through it.
 */
export async function runStudioContextRegenerationAttempt(input: {
	readonly begin: () => void;
	readonly attempt: () => Promise<void>;
	readonly failed: (error: unknown) => void;
}): Promise<boolean> {
	try {
		input.begin();
		await input.attempt();
		return true;
	} catch (error) {
		try {
			input.failed(error);
		} catch {
			// Failure accounting must never throw back into
			// the health watch / publish chain.
		}
		return false;
	}
}

/**
 * Activation must not unmute an M1 muted-existence track
 * while its PCM is absent/stale: existence is not a send,
 * and unmuting silence packets is not activation proof.
 * Fresh-PCM refusals (rate/jitter/context) do not block
 * here — sender+content proof gates the claim. Pure.
 */
export function studioActivationBlockedByAbsentPcm(
	reason: StudioPublishGateReason,
	pcmAgeMs: number | null,
): boolean {
	if (pcmAgeMs != null && pcmAgeMs <= STUDIO_PCM_FRESH_MS) return false;
	return reason === 'pcm-not-proven' || reason === 'pcm-stale' || reason === 'pcm-proof-stale';
}

/**
 * Placeholder (black ScreenShare video) wanted: the share
 * intent is designated+enabled (proof-independent) and not
 * suppressed by a real screen share's direct audio.
 * Deliberately NOT gated on separation proof, PCM,
 * audio publication, unmute or activation: publishing the
 * placeholder only after audio unmute meant no PCM => no
 * placeholder => peers never judged a screen share at all.
 * The card/black picture presents first; the audio track
 * stays muted until its own PCM/sender proof. Pure.
 */
export function studioPlaceholderWanted(input: {
	readonly stopped: boolean;
	readonly desired: boolean;
	readonly suppressed: boolean;
}): boolean {
	return !input.stopped && input.desired && !input.suppressed;
}

export type StudioActiveDesiredRecheckAction = 'none' | 'activate' | 'deactivate' | 'restart-bus';

/**
 * Recheck desired-vs-actual activation state. activeDesired
 * alone was never re-verified: a failed/drifted activation
 * (publication externally muted or stale-absent, track
 * disabled, placeholder missing) stayed desired-but-dead
 * until an unrelated flip, and a drifted unmute stayed
 * live behind a deactivation. Pure, exported for tests.
 */
export function studioActiveDesiredRecheck(input: {
	readonly activeDesired: boolean;
	readonly desired: boolean;
	readonly suppressed: boolean;
	readonly publicationPresent: boolean;
	readonly publicationMuted: boolean | null;
	readonly trackEnabled: boolean | null;
	readonly placeholderMissing?: boolean;
	readonly consecutiveActivationFailures: number;
}): StudioActiveDesiredRecheckAction {
	const driftedLive =
		input.publicationPresent && (input.publicationMuted === false || input.trackEnabled === true);
	if (!input.activeDesired || !input.desired || input.suppressed) {
		return driftedLive ? 'deactivate' : 'none';
	}
	// placeholderMissing deliberately NOT here (04 ruling):
	// the card retries on the placeholder reconcile timer;
	// re-activating proven audio every recheck for a missing
	// black card churned unmute and, before this fix, muted
	// the audio on each placeholder failure.
	void input.placeholderMissing;
	const needsActivation =
		!input.publicationPresent ||
		input.publicationMuted === true ||
		input.trackEnabled === false;
	if (!needsActivation) return 'none';
	return input.consecutiveActivationFailures >= STUDIO_ACTIVATION_RESTART_AFTER_FAILURES
		? 'restart-bus'
		: 'activate';
}

export interface StudioWorkletProofCounters {
	readonly processFrames: number;
	readonly drawnFrames: number;
	readonly drawnNonSilentFrames: number;
	readonly drawnAudibleFrames?: number;
	readonly drawnPeak?: number;
	readonly drawnPeakSinceReport?: number;
	/** Frames actually written to the worklet output
	 * (drawn + underrun fade + unprimed silence): the last
	 * renderer hop before the destination track. */
	readonly renderedFrames: number;
	/** Rendered frames whose output peak was non-zero
	 * (after fade shaping, so fade residue counts here). */
	readonly renderedNonSilentFrames: number;
	/** Rendered frames whose output peak reached audible
	 * level (>= STUDIO_WORKLET_RENDERED_AUDIBLE_PEAK). */
	readonly renderedAudibleFrames: number;
	/** Cumulative rendered output peak (linear, 1 = 0 dBFS). */
	readonly renderedPeak: number;
	/** Rendered output peak since the previous report. */
	readonly renderedPeakSinceReport: number;
	readonly underrunFrames: number;
	/** Wall-clock receipt stamp (display / debug age only). */
	readonly lastReportAtMs: number;
	/** Monotonic receipt stamp (performance.now()): the clock
	 * every worklet-freshness DECISION reads. Wall freshness
	 * extended a dead worklet's proof by a backwards clock
	 * step and staled a live one on a forwards step. Absent
	 * only on hand-built older fixtures (wall fallback). */
	readonly lastReportMonoMs?: number;
	/** Master clock-servo state (0/absent on integer-read
	 * paths): current and learned crystal offset, and
	 * input frames actually consumed. */
	readonly asrcPpm?: number;
	readonly asrcIntegralPpm?: number;
	readonly asrcInputFrames?: number;
	/** Gate-epoch flush evidence (Master envelope path). */
	readonly flushes?: number;
	readonly flushedFrames?: number;
	readonly staleEpochFrames?: number;
	readonly gateEpoch?: number | null;
	readonly standingMs?: number;
	readonly trimmedFrames?: number;
	readonly reprimes?: number;
	readonly overflowFrames?: number;
	readonly underrunEpisodes?: number;
	readonly maxContinuousUnderrunFrames?: number;
	readonly reprimePremise?: string;
	readonly reprimeThresholdFrames?: number;
	readonly prebufferFrameCount?: number;
	readonly currentContinuousUnderrunFrames?: number;
	readonly underrunEpisodesCompleted?: number;
	readonly lastCompletedUnderrunFrames?: number;
	readonly underrunEpisodesOver480Frames?: number;
	readonly underrunEpisodesOver2880Frames?: number;
	readonly underrunEpisodesOver14400Frames?: number;
	readonly inputChunks?: number;
	readonly lastInputChunkFrames?: number;
	readonly maxInputChunkFrames?: number;
	readonly inputChunksOver960Frames?: number;
	readonly maxFramesBetweenInputChunks?: number;
	readonly inputGapsOver480Frames?: number;
	readonly unprimedFramesAfterReprime?: number;
	readonly maxUnprimedFramesAfterReprime?: number;
	readonly lastUnprimedFramesAfterReprime?: number;
}

/** Parse one worklet stats message into proof counters.
 * Pure, exported for tests; malformed/absent fields are
 * unknown (null), never zero-filled proof. */
export function parseStudioWorkletProofStats(
	data: unknown,
	nowMs: number = Date.now(),
	monoNowMs: number = performance.now(),
): StudioWorkletProofCounters | null {
	if (data == null || typeof data !== 'object') return null;
	const record = data as Record<string, unknown>;
	if (record.type !== 'studio-latency-stats') return null;
	const fields = [
		'processFrames',
		'drawnFrames',
		'drawnNonSilentFrames',
		'renderedFrames',
		'renderedNonSilentFrames',
		'renderedAudibleFrames',
		'renderedPeak',
		'renderedPeakSinceReport',
		'underrunFrames',
	] as const;
	for (const field of fields) {
		const value = record[field];
		if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
	}
	return {
		processFrames: record.processFrames as number,
		drawnFrames: record.drawnFrames as number,
		drawnNonSilentFrames: record.drawnNonSilentFrames as number,
		renderedFrames: record.renderedFrames as number,
		renderedNonSilentFrames: record.renderedNonSilentFrames as number,
		renderedAudibleFrames: record.renderedAudibleFrames as number,
		renderedPeak: record.renderedPeak as number,
		renderedPeakSinceReport: record.renderedPeakSinceReport as number,
		underrunFrames: record.underrunFrames as number,
		lastReportAtMs: nowMs,
		lastReportMonoMs: monoNowMs,
		...Object.fromEntries(
			(
				[
					'asrcPpm',
					'asrcIntegralPpm',
					'asrcInputFrames',
					'flushes',
					'flushedFrames',
					'staleEpochFrames',
					'standingMs',
					'trimmedFrames',
					'reprimes',
					'overflowFrames',
					'underrunEpisodes',
					'maxContinuousUnderrunFrames',
					'reprimeThresholdFrames',
					'prebufferFrameCount',
					'currentContinuousUnderrunFrames',
					'underrunEpisodesCompleted',
					'lastCompletedUnderrunFrames',
					'underrunEpisodesOver480Frames',
					'underrunEpisodesOver2880Frames',
					'underrunEpisodesOver14400Frames',
					'inputChunks',
					'lastInputChunkFrames',
					'maxInputChunkFrames',
					'inputChunksOver960Frames',
					'maxFramesBetweenInputChunks',
					'inputGapsOver480Frames',
					'unprimedFramesAfterReprime',
					'maxUnprimedFramesAfterReprime',
					'lastUnprimedFramesAfterReprime',
					'drawnAudibleFrames',
					'drawnPeak',
					'drawnPeakSinceReport',
				] as const
			)
				.filter((field) => typeof record[field] === 'number' && Number.isFinite(record[field]))
				.map((field) => [field, record[field]]),
		),
		gateEpoch: typeof record.gateEpoch === 'number' ? record.gateEpoch : null,
		...(typeof record.reprimePremise === 'string'
			? {reprimePremise: record.reprimePremise}
			: {}),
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
	/** outbound-rtp bytesSent for audio, renamed for what
	 * it is: LOCAL egress from this sender into the
	 * transport. It is not an SFU ack, not peer receipt,
	 * and advancing local egress over silent content is
	 * exactly the DTX-off silence-packet failure. Null
	 * when stats are unavailable / carry no audio report. */
	readonly localEgressBytesSent: number | null;
	readonly localEgressPacketsSent: number | null;
	/** outbound-rtp report timestamp (performance timeline,
	 * ms) and its age at probe read: a replayed/cached
	 * stats report is stale evidence even when its byte
	 * counters look larger than the baseline. */
	readonly localEgressStatsTimestampMs: number | null;
	readonly localEgressStatsAgeMs: number | null;
	readonly atMs: number;
	/** Monotonic probe stamp beside the wall atMs: freshness
	 * and elapsed-window decisions read this when present. */
	readonly monoAtMs?: number;
	/** Actual bridge AudioContext state/sampleRate/render
	 * clock at probe time: counters from a suspended,
	 * wrong-rate or clock-frozen context are silence /
	 * wrong-pitch packets, never proof. */
	readonly contextState: string | null;
	readonly contextSampleRate: number | null;
	readonly contextCurrentTimeSec: number | null;
	/** Destination (MediaStreamDestination) track state:
	 * rendered frames only reach the sender while this
	 * track is live and unmuted. Null = no track yet. */
	readonly destinationTrackState: string | null;
	readonly destinationTrackMuted: boolean | null;
	/** Sender track enabled flag (a disabled track sends
	 * silence frames whose counters still advance). */
	readonly trackEnabled: boolean | null;
	/** PCM content counters for this bus at probe time: the
	 * claim requires content to advance with the counters. */
	readonly content: StudioPcmContentCounters | null;
	/** Worklet drawn + rendered-output counters for this
	 * bus at probe time: PCM reaching the bridge is not
	 * proof the ring was drawn, and drawn non-silence is
	 * not proof audible samples were rendered to the
	 * destination. Null = no worklet report yet. */
	readonly worklet: StudioWorkletProofCounters | null;
	/** media-source stats when the browser reports them
	 * (diagnostic content evidence; absence is not proof
	 * either way and never substitutes for PCM content). */
	readonly audioEnergy: number | null;
	readonly samplesDurationSec: number | null;
	/** Channel count from sender stats when the browser
	 * reports one (media-source / outbound-rtp); null when
	 * unavailable, which proves nothing either way. A
	 * reported count other than 2 is a mono send wearing a
	 * stereo publication and fails proof by name. */
	readonly channelCount?: number | null;
	/** A-7 publish plan actually in force for this bus
	 * (desired/cap/maxBitrate/RED/stereo/degradation), resolved
	 * from current settings at probe time. */
	readonly publishPlan?: StudioPublishPlan | null;
	/** Measured local-egress bitrate between the last two
	 * probes of this bus (bytes delta / time delta); null
	 * until two advancing samples exist. Real wire rate incl.
	 * RED redundancy and RTP overhead as counted by
	 * outbound-rtp, never the configured maxBitrate. */
	readonly measuredBitrateBps?: number | null;
	/** Negotiated codec from outbound-rtp mimeType:
	 * 'audio/red' means RED is really on the wire,
	 * 'audio/opus' means it is not, whatever was requested.
	 * Null when stats carry no mimeType. */
	readonly negotiatedMimeType?: string | null;
	readonly redNegotiated?: boolean | null;
	/** Sender encoding maxBitrate actually applied
	 * (RTCRtpSender.getParameters), null when unreadable. */
	readonly senderEncodingMaxBitrateBps?: number | null;
	/** Why proof is incomplete, or null when fully readable. */
	readonly error: string | null;
}

interface SenderStatsEntry {
	readonly type?: string;
	readonly kind?: string;
	readonly mediaType?: string;
	/** RTCStats field names (kept verbatim at this seam). */
	readonly bytesSent?: number;
	readonly packetsSent?: number;
	readonly timestamp?: number;
	readonly totalAudioEnergy?: number;
	readonly totalSamplesDuration?: number;
	readonly channelCount?: number;
	readonly mimeType?: string;
}

export interface StudioSenderStats {
	/** Local egress only (see StudioMasterSenderProof). */
	readonly localEgressBytesSent: number | null;
	readonly localEgressPacketsSent: number | null;
	readonly localEgressStatsTimestampMs: number | null;
	readonly audioEnergy: number | null;
	readonly samplesDurationSec: number | null;
	readonly channelCount: number | null;
	readonly negotiatedMimeType: string | null;
	readonly redNegotiated: boolean | null;
}

/**
 * Measured bitrate between two local-egress samples. Null
 * when either sample is missing, time did not advance, or
 * counters reset (sender replacement) — a reset is a new
 * epoch, never a negative or fabricated rate. Pure.
 */
export function computeMeasuredBitrateBps(
	previous: {readonly bytesSent: number; readonly atMs: number} | null,
	current: {readonly bytesSent: number | null; readonly atMs: number},
): number | null {
	if (previous == null || current.bytesSent == null) return null;
	const deltaMs = current.atMs - previous.atMs;
	const deltaBytes = current.bytesSent - previous.bytesSent;
	if (deltaMs <= 0 || deltaBytes < 0) return null;
	return Math.round((deltaBytes * 8 * 1000) / deltaMs);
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
	let localEgressBytesSent: number | null = null;
	let localEgressPacketsSent: number | null = null;
	let localEgressStatsTimestampMs: number | null = null;
	let audioEnergy: number | null = null;
	let samplesDurationSec: number | null = null;
	let channelCount: number | null = null;
	let negotiatedMimeType: string | null = null;
	try {
		report?.forEach((entry) => {
			const kind = entry?.kind ?? entry?.mediaType;
			if (kind != null && kind !== 'audio') return;
			if (
				(entry?.type === 'outbound-rtp' || entry?.type === 'media-source') &&
				typeof entry.channelCount === 'number' &&
				Number.isInteger(entry.channelCount) &&
				entry.channelCount > 0
			) {
				channelCount = channelCount == null ? entry.channelCount : Math.min(channelCount, entry.channelCount);
			}
			if (entry?.type === 'outbound-rtp') {
				if (typeof entry.mimeType === 'string' && entry.mimeType.length > 0) {
					// RED wins over opus when both reports exist:
					// the redundant stream is what is on the wire.
					if (negotiatedMimeType == null || entry.mimeType.toLowerCase() === 'audio/red') {
						negotiatedMimeType = entry.mimeType;
					}
				}
				if (typeof entry.bytesSent === 'number' && Number.isFinite(entry.bytesSent)) {
					localEgressBytesSent = (localEgressBytesSent ?? 0) + entry.bytesSent;
				}
				if (typeof entry.packetsSent === 'number' && Number.isFinite(entry.packetsSent)) {
					localEgressPacketsSent = (localEgressPacketsSent ?? 0) + entry.packetsSent;
				}
				if (typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp)) {
					localEgressStatsTimestampMs =
						localEgressStatsTimestampMs == null
							? entry.timestamp
							: Math.max(localEgressStatsTimestampMs, entry.timestamp);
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
		return {
			localEgressBytesSent: null,
			localEgressPacketsSent: null,
			localEgressStatsTimestampMs: null,
			audioEnergy: null,
			samplesDurationSec: null,
			channelCount: null,
			negotiatedMimeType: null,
			redNegotiated: null,
		};
	}
	return {
		localEgressBytesSent,
		localEgressPacketsSent,
		localEgressStatsTimestampMs,
		audioEnergy,
		samplesDurationSec,
		channelCount,
		negotiatedMimeType,
		redNegotiated:
			negotiatedMimeType == null ? null : negotiatedMimeType.toLowerCase() === 'audio/red',
	};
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
	| 'worklet-not-rendering'
	| 'worklet-rendered-silent'
	| 'destination-track-muted'
	| 'destination-track-ended'
	| 'context-clock-stalled'
	| 'sender-counters-stalled'
	| 'sender-counters-reset'
	| 'worklet-counters-reset'
	| 'sender-stats-stale'
	| 'sender-baseline-missing'
	| 'sender-channel-count-invalid'
	| 'sender-duration-stalled'
	| 'sender-energy-silent'
	| 'sender-energy-reset';

/** Worklet report age on the DECISION clock: monotonic when
 * both the report and the read carry mono stamps, wall only
 * as the older-fixture fallback. A negative age (clock fault)
 * is unmeasurable, returned as Infinity so freshness fails
 * closed instead of reading fresh-forever. */
export function studioWorkletReportAgeMs(
	worklet: Pick<StudioWorkletProofCounters, 'lastReportAtMs' | 'lastReportMonoMs'>,
	wallNowMs: number,
	monoNowMs?: number | null,
): number {
	const age =
		worklet.lastReportMonoMs != null && monoNowMs != null
			? monoNowMs - worklet.lastReportMonoMs
			: wallNowMs - worklet.lastReportAtMs;
	return age < 0 ? Number.POSITIVE_INFINITY : age;
}

/** Worklet report older than this is not a live render path
 * (reports land every 100 ms of processed audio). */
export const STUDIO_WORKLET_PROOF_FRESH_MS = 750;
/** Drawn frames that must advance with the sender counters
 * (10 ms at 48 kHz, mirroring the PCM content minimum). */
export const STUDIO_WORKLET_MIN_DRAWN_ADVANCE_FRAMES = 480;
/** Rendered output frames that must advance likewise: drawn
 * frames that never render to the destination are not a
 * send, however fresh the ring counters look. */
export const STUDIO_WORKLET_MIN_RENDERED_ADVANCE_FRAMES = 480;
/** outbound-rtp report older than this at probe read is a
 * cached/replayed stats snapshot, not current local egress.
 * getStats gathers fresh counters; 2 s is far past gather
 * latency and inside the sender-stall deadline. */
export const STUDIO_SENDER_STATS_FRESH_MS = 2_000;
/** Media-source duration/energy negatives need this much
 * claimed sending between probes: shorter windows are
 * stats granularity, not evidence. */
export const STUDIO_SENDER_STATS_CONTENT_MIN_MS = 1_000;

/**
 * Evaluate sender content proof with its named failure.
 * True (`sender-proven`) only when local-egress bytes/
 * packets actually left this sender after `baseline` AND
 * every renderer hop carried real signal: sender present/
 * unmuted/live/enabled, context running at a real 48 kHz
 * with an advancing render clock, destination track live
 * and unmuted, PCM content advanced at a measured-valid
 * rate and jitter with non-silent frames (unless silence is
 * proven intentional by the caller), the worklet drew those
 * frames, and audible samples were actually rendered to
 * the output when the PCM carried audible content.
 * All-silence, an undrawn/unrendered ring and an unmeasured
 * rate each fail with their own name instead of passing on
 * DTX-off silence packets whose local-egress counters
 * advance regardless. Local egress is never an SFU ack:
 * this proof ends at this sender's transport.
 *
 * Counter resets (sender/ICE replacement, bus restart with
 * a fresh worklet) fail as `*-counters-reset` with
 * `rebaseline: true`: the old baseline can never be crossed
 * again, so callers must re-baseline to `current` and
 * re-prove from there instead of waiting out a stall
 * deadline against a dead baseline. A stats report whose
 * timestamp did not advance, or that is already stale at
 * read time, fails as `sender-stats-stale` likewise.
 * Pure.
 */
export function evaluateStudioSenderProof(
	baseline: StudioMasterSenderProof | null,
	current: StudioMasterSenderProof,
	options?: {
		readonly allowSilence?: boolean;
		readonly requireAudible?: boolean;
		readonly allowJitterInvalid?: boolean;
	},
): {advanced: boolean; reason: StudioSenderProofReason; rebaseline?: true} {
	const fail = (reason: StudioSenderProofReason) => ({advanced: false, reason});
	const rebaseline = (reason: StudioSenderProofReason) => ({advanced: false, reason, rebaseline: true as const});
	// Any proof error (stats unreadable, sender track mismatch,
	// bridge AudioContext not running) voids the counters.
	if (current.error != null) return fail('sender-proof-error');
	if (!current.publicationPresent || !current.senderPresent) return fail('sender-missing');
	if (current.publicationMuted !== false) return fail('sender-muted');
	if (current.senderTrackState !== 'live') return fail('sender-track-ended');
	if (current.trackEnabled !== true) return fail('sender-track-disabled');
	// Destination hop: rendered frames reach the sender only
	// while the MediaStreamDestination track is live and its
	// source is delivering (unmuted). Unknown is not proof.
	if (current.destinationTrackState !== 'live') return fail('destination-track-ended');
	if (current.destinationTrackMuted !== false) return fail('destination-track-muted');
	const context = evaluateStudioAudioContextProof({
		state: current.contextState,
		sampleRate: current.contextSampleRate,
	});
	if (!context.ok) {
		return fail(context.reason === 'context-ok' ? 'context-unknown' : context.reason);
	}
	if (baseline == null) return fail('sender-baseline-missing');
	// Render clock: 'running' with a frozen currentTime
	// renders nothing into the destination. A clock that
	// went backwards is a new context: re-baseline.
	if (baseline.contextCurrentTimeSec != null && current.contextCurrentTimeSec != null) {
		if (current.contextCurrentTimeSec < baseline.contextCurrentTimeSec) {
			return rebaseline('context-clock-stalled');
		}
		if (current.contextCurrentTimeSec <= baseline.contextCurrentTimeSec) {
			return fail('context-clock-stalled');
		}
	} else if (current.contextCurrentTimeSec == null) {
		return fail('context-clock-stalled');
	}
	const contentReason = studioPcmContentAdvanceReason(baseline.content, current.content, {
		requireAudible: options?.requireAudible,
		allowJitterInvalid: options?.allowJitterInvalid,
	});
	if (contentReason != null) return fail(contentReason);
	if (
		baseline.worklet != null &&
		current.worklet != null &&
		(current.worklet.drawnFrames < baseline.worklet.drawnFrames ||
			current.worklet.renderedFrames < baseline.worklet.renderedFrames ||
			current.worklet.processFrames < baseline.worklet.processFrames)
	) {
		// Fresh worklet (bus restart): cumulative counters
		// restarted below the baseline and can never cross it.
		return rebaseline('worklet-counters-reset');
	}
	if (
		baseline.worklet == null ||
		current.worklet == null ||
		studioWorkletReportAgeMs(current.worklet, current.atMs, current.monoAtMs) > STUDIO_WORKLET_PROOF_FRESH_MS ||
		current.worklet.drawnFrames - baseline.worklet.drawnFrames < STUDIO_WORKLET_MIN_DRAWN_ADVANCE_FRAMES
	) {
		return fail('worklet-not-drawing');
	}
	if (
		current.worklet.renderedFrames - baseline.worklet.renderedFrames <
		STUDIO_WORKLET_MIN_RENDERED_ADVANCE_FRAMES
	) {
		return fail('worklet-not-rendering');
	}
	// Drawn/rendered silence is a failure only when the PCM
	// itself carried non-silent content that never reached
	// the track (starved/wrong ring, fade-only residue).
	// PCM silence rendered as silence is a quiet-but-live
	// path (empty-but-valid): failing it dropped a healthy
	// send 2 s after gate open and demanded speech before
	// any recovery.
	const pcmAudibleAdvanced =
		baseline.content != null &&
		current.content != null &&
		current.content.audibleFrames > baseline.content.audibleFrames;
	// No non-silent fallback: a worklet report without the
	// audible counter is unproven audible (named failure
	// below), never residue counted as audible proof.
	const drawnAudible = (worklet: StudioWorkletProofCounters): number =>
		worklet.drawnAudibleFrames ?? 0;
	if (
		(pcmAudibleAdvanced || options?.requireAudible === true) &&
		drawnAudible(current.worklet) <= drawnAudible(baseline.worklet)
	) {
		return fail('worklet-content-silent');
	}
	if (
		(pcmAudibleAdvanced || options?.requireAudible === true) &&
		current.worklet.renderedAudibleFrames <= baseline.worklet.renderedAudibleFrames
	) {
		// Drawn non-silence that renders below audible level
		// (fade residue, near-zero samples) is not audible
		// proof, however the drawn counters look.
		return fail('worklet-rendered-silent');
	}
	// Stats content, when the browser reports it. Absence
	// proves nothing; presence is held to conclusive
	// negatives only, so stats granularity cannot fail a
	// live send: a reported mono channel count, a media
	// duration frozen across a full second of claimed
	// sending, or zero audio-energy advance across a full
	// second of required-audible content. Decreases are a
	// stats epoch reset (re-baseline), never a stall.
	if (current.channelCount != null && current.channelCount !== 2) {
		return fail('sender-channel-count-invalid');
	}
	if (
		(baseline.samplesDurationSec != null &&
			current.samplesDurationSec != null &&
			current.samplesDurationSec < baseline.samplesDurationSec) ||
		(baseline.audioEnergy != null &&
			current.audioEnergy != null &&
			current.audioEnergy < baseline.audioEnergy)
	) {
		return rebaseline('sender-energy-reset');
	}
	const probeElapsedMs =
		current.monoAtMs != null && baseline.monoAtMs != null
			? current.monoAtMs - baseline.monoAtMs
			: current.atMs - baseline.atMs;
	if (probeElapsedMs >= STUDIO_SENDER_STATS_CONTENT_MIN_MS) {
		if (
			baseline.samplesDurationSec != null &&
			current.samplesDurationSec != null &&
			current.samplesDurationSec <= baseline.samplesDurationSec
		) {
			return fail('sender-duration-stalled');
		}
		if (
			options?.requireAudible === true &&
			baseline.audioEnergy != null &&
			current.audioEnergy != null &&
			current.audioEnergy <= baseline.audioEnergy
		) {
			return fail('sender-energy-silent');
		}
	}
	// Local-egress counters: a decrease is a sender/stats
	// epoch reset, not a stall; a non-advancing or aged
	// stats timestamp is a stale report, not current egress.
	if (
		(baseline.localEgressBytesSent != null &&
			current.localEgressBytesSent != null &&
			current.localEgressBytesSent < baseline.localEgressBytesSent) ||
		(baseline.localEgressPacketsSent != null &&
			current.localEgressPacketsSent != null &&
			current.localEgressPacketsSent < baseline.localEgressPacketsSent) ||
		(baseline.localEgressStatsTimestampMs != null &&
			current.localEgressStatsTimestampMs != null &&
			current.localEgressStatsTimestampMs < baseline.localEgressStatsTimestampMs)
	) {
		return rebaseline('sender-counters-reset');
	}
	if (
		current.localEgressStatsAgeMs == null ||
		current.localEgressStatsAgeMs > STUDIO_SENDER_STATS_FRESH_MS ||
		(baseline.localEgressStatsTimestampMs != null &&
			current.localEgressStatsTimestampMs != null &&
			current.localEgressStatsTimestampMs <= baseline.localEgressStatsTimestampMs)
	) {
		return rebaseline('sender-stats-stale');
	}
	const bytesAdvanced =
		baseline.localEgressBytesSent != null &&
		current.localEgressBytesSent != null &&
		current.localEgressBytesSent > baseline.localEgressBytesSent;
	const packetsAdvanced =
		baseline.localEgressPacketsSent != null &&
		current.localEgressPacketsSent != null &&
		current.localEgressPacketsSent > baseline.localEgressPacketsSent;
	if (!bytesAdvanced && !packetsAdvanced) return fail('sender-counters-stalled');
	return {advanced: true, reason: 'sender-proven'};
}

/** Audible rendered content advanced past the baseline:
 * PCM non-silent frames AND worklet drawn non-silent frames
 * AND rendered audible frames (output peak at audible
 * level after fade shaping). Separate from liveness — a
 * quiet path is live without this, and this is what
 * gate-open re-proof tracks. Drawn-only advance (fade
 * residue, near-zero output) is not audible. */
export function studioSenderProofAudible(
	baseline: StudioMasterSenderProof | null,
	current: StudioMasterSenderProof,
): boolean {
	return (
		baseline?.content != null &&
		current.content != null &&
		current.content.audibleFrames > baseline.content.audibleFrames &&
		baseline.worklet != null &&
		current.worklet != null &&
		current.worklet.drawnAudibleFrames != null &&
		baseline.worklet.drawnAudibleFrames != null &&
		current.worklet.drawnAudibleFrames > baseline.worklet.drawnAudibleFrames &&
		current.worklet.renderedAudibleFrames > baseline.worklet.renderedAudibleFrames
	);
}

export function masterSenderProofAdvanced(
	baseline: StudioMasterSenderProof | null,
	current: StudioMasterSenderProof,
	options?: {
		readonly allowSilence?: boolean;
		readonly requireAudible?: boolean;
		readonly allowJitterInvalid?: boolean;
	},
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
	// Deactivation disables NOW. Activation never enables
	// before the unmute: an enabled track behind a muted
	// publication is exactly the unmuted-sender window
	// this ordering exists to close (LiveKit's own unmute
	// enables the track as it unmutes).
	if (!active && isCurrent()) target.track.enabled = false;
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
	if (active) target.track.enabled = isCurrent();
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
		// A rejected registration must not poison this
		// context forever: every later createBusTrack joined
		// the same cached rejection, so publish could never
		// recover. Evict on failure; the next attempt
		// re-registers. A pending (slow) registration stays
		// cached and is joined, never double-registered.
		void ready.catch(() => {
			if (workletReadyByContext.get(context) === ready) {
				workletReadyByContext.delete(context);
			}
		});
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
/** Master ring only (.88: 7 arrival gaps >50 ms in ~23 s, so a
 * 40 ms prebuffer underran on every one by construction).
 * 60 ms covers the inferred gap class and equals the credit
 * gate's max recovery burst (8 in flight + 4 queued 5 ms
 * frames), so IF recovery arrives as that burst a re-prime
 * refills at once instead of adding a prebuffer of silence.
 * The burst premise is unverified on device (see
 * StudioWorkletSource): the worklet counters and the
 * burst-gap-unverified label ride every Master report until
 * a real-device copy with reprimes decides it. Share ring
 * unchanged. */
export const STUDIO_MASTER_JITTER_MS = 60;

async function createBusTrack(
	context: AudioContext,
	bus: number,
	channels: number,
	onWorkletStats: (stats: StudioWorkletProofCounters) => void,
): Promise<{
	track: MediaStreamTrack;
	node: AudioWorkletNode;
	destination: MediaStreamAudioDestinationNode;
	/** Node-identity token: stats/proof from this node are
	 * honoured only while it is the state's current node. */
	workletToken: object;
	/** Disconnect + port release + path release (.94: a
	 * replaced node kept rendering/writing stats). */
	disposeWorklet: () => void;
}> {
	await ensureWorklet(context);
	const node = new AudioWorkletNode(context, 'fluxer-studio-pcm', {
		numberOfInputs: 0,
		numberOfOutputs: 1,
		outputChannelCount: [channels],
		processorOptions: {
				channels,
				jitterBufferMs: bus === 1 ? STUDIO_MASTER_JITTER_MS : STUDIO_PUBLISH_JITTER_MS,
				...(bus === 1
					? {
							reprimeUnderrunFrames: STUDIO_WORKLET_PUBLISH_REPRIME_UNDERRUN_FRAMES,
							reprimePremiseUnverified: true,
						}
					: {}),
				// Clock servo for the Master ring only: the
				// engine capture crystal vs this context's.
				asrc: bus === 1,
			},
	});
	const path = studioLatencyPathForBus(bus);
	const workletToken = claimStudioWorkletPath(path);
	node.port.onmessage = (event) => {
		recordStudioWorkletStats(path, event.data, Date.now(), workletToken);
		const proof = parseStudioWorkletProofStats(event.data);
		if (proof != null) onWorkletStats(proof);
	};
	recordStudioContextLatency(path, context);
	const destination = context.createMediaStreamDestination();
	node.connect(destination);
	const track = destination.stream.getAudioTracks()[0];
	if (track == null) throw new Error('studio PCM destination produced no track');
	// Destination retained: sender proof reads its track
	// state/muted flag (rendered frames reach the sender
	// only while this hop is live and delivering).
	let disposed = false;
	const disposeWorklet = (): void => {
		if (disposed) return;
		disposed = true;
		releaseStudioWorkletPath(path, workletToken);
		try { node.port.onmessage = null; } catch { /* already closed */ }
		try { node.disconnect(); } catch { /* already disconnected */ }
		try { destination.disconnect(); } catch { /* already disconnected */ }
	};
	return {track, node, destination, workletToken, disposeWorklet};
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
	// Each bus owns a dedicated AudioContext: a single
	// shared context was a point of failure neither bus
	// could regenerate without dropping the other. Master
	// recovery (below) regenerates its context + worklet
	// track and republishes muted, leaving the share bus
	// and its clock untouched; share recovery mirrors it
	// for bus 2 and never touches Master.
	let masterContext = new AudioContext({sampleRate: STUDIO_PCM_SAMPLE_RATE, latencyHint: 'interactive'});
	let shareContext = new AudioContext({sampleRate: STUDIO_PCM_SAMPLE_RATE, latencyHint: 'interactive'});
	const contextForBus = (bus: number): AudioContext => (bus === 1 ? masterContext : shareContext);
	/** Master publish-ring feed gate (pre-mute drop, muted/
	 * gate-closed silence, stamp/epoch validation). */
	const masterFeed = new StudioMasterFeedGate();
	/** Direct-share publish-ring feed gate (pre-mute drop,
	 * muted silence; bus-2 PCM is unstamped, main proof-
	 * gates its forwarding). Mirrors Master so the share
	 * publish window cannot ring samples before the mute. */
	const shareFeed = new StudioShareFeedGate();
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
	// Autoplay policy: a context created after the join
	// click's async connect may start suspended, and
	// timer-driven resume() without a gesture can stay
	// pending forever (the shared voice context already
	// resumes on gesture; this bridge context did not).
	// Any later gesture re-drives resume until running.
	const resumeContextOnGesture = (): void => {
		if (stopped) return;
		for (const ctx of [masterContext, shareContext]) {
			if (ctx.state === 'running' || ctx.state === 'closed') continue;
			publishCounters.contextGestureResumes += 1;
			void ctx.resume().catch(() => undefined);
		}
	};
	try {
		window.addEventListener('pointerdown', resumeContextOnGesture, {capture: true});
		window.addEventListener('keydown', resumeContextOnGesture, {capture: true});
	} catch {
		// Non-DOM test host: timer resume still applies.
	}
	let publishRetryTimer: ReturnType<typeof setInterval> | null = null;
	const publications: Array<LocalTrackPublication> = [];
	const publishCounters = {
		masterPublishes: 0,
		masterUnpublishes: 0,
		sharePublishes: 0,
		shareUnpublishes: 0,
		shareVideoPublishes: 0,
		shareVideoUnpublishes: 0,
		shareVideoPublishFailures: 0,
		placeholderFailuresAudioKept: 0,
		lastPlaceholderFailureReason: null as string | null,
		ringFlushFailures: 0,
		shareVideoSuppressedByRealShare: 0,
		shareVideoPublishesBeforeAudioActive: 0,
		shareSelfStreamSyncs: 0,
		shareSelfStreamSyncAttempts: 0,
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
		lastGateReasonByBus: {} as Record<string, string>,
		staleRepublishes: 0,
		masterPublishAttempts: 0,
		publishRetryTicks: 0,
		gateBypassPublishes: 0,
		participantAbsentPublishes: 0,
		contextResumeAttempts: 0,
		lastMasterPublishAttemptAtMs: 0,
		bridgeStartPublishKicks: 0,
		workletReadyFailures: 0,
		activationAttempts: 0,
		activationFailures: 0,
		activationRetries: 0,
		activationRestarts: 0,
		lastActivationFailureReason: null as string | null,
		activeDesiredRechecks: 0,
		activeDesiredDriftCorrections: 0,
		malformedPcmFrames: 0,
		contextGestureResumes: 0,
		masterPreMutedPublishes: 0,
		masterMuteConfirmFailures: 0,
		sharePreMutedPublishes: 0,
		shareMuteConfirmFailures: 0,
		masterContextRegenerations: 0,
		masterContextRegenFailures: 0,
		masterContextStateChanges: 0,
		masterDeviceChanges: 0,
		masterContextLastRegenReason: null as string | null,
		shareContextRegenerations: 0,
		shareContextRegenFailures: 0,
		shareContextLastRegenReason: null as string | null,
		forcedStopTrackEnds: 0,
		stopCleanupAttempts: 0,
	};
	const pcmBusHops = {
		1: {subscriberFrames: 0, acceptedFrames: 0, consumedFrames: 0, droppedByReason: {} as Record<string, number>},
		2: {subscriberFrames: 0, acceptedFrames: 0, consumedFrames: 0, droppedByReason: {} as Record<string, number>},
	};
	const dropPcmBus = (bus: 1 | 2, reason: string): void => {
		const hops = pcmBusHops[bus];
		hops.droppedByReason[reason] = (hops.droppedByReason[reason] ?? 0) + 1;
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
		created: {
			track: MediaStreamTrack;
			node: AudioWorkletNode;
			destination: MediaStreamAudioDestinationNode;
			workletToken: object;
			disposeWorklet: () => void;
		} | null;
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
		readonly fedMeter: StudioPcmContentMeter;
		/** Latest worklet drawn-frame proof for this bus;
		 * null until the processor first reports. */
		worklet: StudioWorkletProofCounters | null;
		/** Last local-egress sample for measured bitrate. */
		lastSenderSample: {readonly bytesSent: number; readonly atMs: number} | null;
		/** Current publish-proof episode: publish requires
		 * frames + a measured window AFTER this instant.
		 * Reset on every desired/suppression/name flip and
		 * every unpublish, so a verdict measured while
		 * undesired/suppressed (meter keeps counting, ring
		 * gets nothing) or before a republish flip can
		 * never publish the track on old PCM. */
		proofStartMonoMs: number;
		framesAtProofStart: number;
		lastPcmMonoMs: number;
		nextPublishRetryAtMs: number;
		/** Send-active transitions are serialized and sequenced
		 * per track: a rapid activate/deactivate/activate cannot
		 * let an older mute/unmute land last. */
		activeSeq: number;
		activeQueue: StudioCoalescedTransitionQueue;
		/** Last stale-publication verification (frame throttle). */
		lastStaleCheckAtMs: number;
		/** When the current publish-gate refusal episode began
		 * (0 = gate allowed / no refusal). A refusal sustained
		 * past STUDIO_PUBLISH_GATE_BYPASS_MS with fresh PCM
		 * publishes muted instead of latching no-publication. */
		gateRefusedSinceMonoMs: number;
		/** Consecutive counted activation failures (unmute/
		 * placeholder, not PCM-absent gate refusals). NOT
		 * reset by deactivation — the lifecycle force-
		 * disables after each failure, which must not erase
		 * the constant-failure evidence. Reset on success,
		 * intent flip, or internal bus restart. */
		activationFailuresConsecutive: number;
		nextActivationRetryAtMs: number;
		activationPending: boolean;
		activationPendingSeq: number;
		/** Bumped only by explicit setActive intent (and
		 * flip/stop): an internal restart restores
		 * activeDesired only if no newer intent superseded
		 * the activation that kept failing. */
		activeIntentVersion: number;
		restartInFlight: Promise<void> | null;
		lastActivationRestartAtMs: number;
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
		fedMeter: new StudioPcmContentMeter(),
		worklet: null,
		lastSenderSample: null,
		proofStartMonoMs: performance.now(),
		framesAtProofStart: 0,
		lastPcmMonoMs: 0,
		nextPublishRetryAtMs: 0,
		activeSeq: 0,
		activeQueue: new StudioCoalescedTransitionQueue(STUDIO_PUBLISH_TIMEOUT_MS + STUDIO_TRACK_ACTIVE_TIMEOUT_MS + 1_000),
		lastStaleCheckAtMs: 0,
		gateRefusedSinceMonoMs: 0,
		activationFailuresConsecutive: 0,
		nextActivationRetryAtMs: 0,
		activationPending: false,
		activationPendingSeq: 0,
		activeIntentVersion: 0,
		restartInFlight: null,
		lastActivationRestartAtMs: 0,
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
		fedMeter: new StudioPcmContentMeter(),
		worklet: null,
		lastSenderSample: null,
		proofStartMonoMs: performance.now(),
		framesAtProofStart: 0,
		lastPcmMonoMs: 0,
		nextPublishRetryAtMs: 0,
		activeSeq: 0,
		activeQueue: new StudioCoalescedTransitionQueue(STUDIO_PUBLISH_TIMEOUT_MS + STUDIO_TRACK_ACTIVE_TIMEOUT_MS + 1_000),
		lastStaleCheckAtMs: 0,
		gateRefusedSinceMonoMs: 0,
		activationFailuresConsecutive: 0,
		nextActivationRetryAtMs: 0,
		activationPending: false,
		activationPendingSeq: 0,
		activeIntentVersion: 0,
		restartInFlight: null,
		lastActivationRestartAtMs: 0,
	};
	// Share desired means designated+effectively enabled
	// (proof not blocked); suppression is a separate flip so
	// lifting it republishes without restart. The placeholder
	// card follows intent instead (shareIntentDesignated):
	// proof-blocked audio must not drop the card/self_stream.
	shareState.desired =
		studioAudioShareEffectiveEnabled(currentSettings) &&
		(currentSettings.audioShare?.outputName?.trim() ?? '') !== '';
	let shareIntentDesignated =
		studioAudioShareIntentEnabled(currentSettings) &&
		(currentSettings.audioShare?.outputName?.trim() ?? '') !== '';
	// The gate-refusal episode starts at bridge start, not
	// at the first ensurePublished call: a Connected-first
	// bridge with PCM absent must reach the M1 muted
	// pre-publish on schedule even if no frame/flip ever
	// drives ensurePublished before the retry timer.
	for (const state of [masterState, shareState]) {
		if (state.desired && !state.suppressed) state.gateRefusedSinceMonoMs = state.proofStartMonoMs;
	}

	/**
	 * Black placeholder ScreenShare video beside the share
	 * audio. Published as soon as the share intent is
	 * designated+enabled (bridge start / settings flip /
	 * retry timer), BEFORE separation proof, PCM proof and
	 * audio unmute, so peers judge a
	 * screen share and show the card/black picture even
	 * while the audio is still muted or unpublished; the
	 * audio claim itself stays proof/PCM/sender gated.
	 * Withdrawn on intent disable/rename/suppression/stop
	 * (not on a proof block, audio unpublish/restart, or a
	 * PCM-failure deactivation while intent still wants it), and
	 * withdrawn before a real share publishes its own
	 * ScreenShare track (one publication per source; real
	 * video has priority and the placeholder republishes
	 * from the reconcile once the real share ends and the
	 * audio share is still wanted).
	 */
	const placeholder = {
		created: null as AudioSharePlaceholderVideo | null,
		publication: null as LocalTrackPublication | null,
		publishedName: null as string | null,
		publishInFlight: null as Promise<'published' | 'suppressed' | 'not-wanted'> | null,
		unpublishInFlight: null as Promise<void> | null,
		generation: 0,
		nextRetryAtMs: 0,
		lastReconcileAtMs: 0,
		suppressedCounted: false,
		selfStreamSynced: false,
	};
	let unregisterPlaceholderOwner: (() => void) | null = null;

	function realScreenShareVideoPresent(): boolean {
		try {
			// The single real-share definition (AudioShareOutput),
			// local, muted included: a real share occupies the
			// source either way and wins over the placeholder.
			return hasRealScreenShareVideoPublication(Array.from(participant.trackPublications.values()), {
				muted: 'any',
				locality: 'local',
			});
		} catch {
			return false;
		}
	}

	function placeholderWanted(): boolean {
		// Intent, not effective enable: proof-blocked audio
		// keeps the card + self_stream (black, silent).
		return studioPlaceholderWanted({
			stopped,
			desired: shareIntentDesignated,
			suppressed: shareState.suppressed,
		});
	}

	function placeholderPublished(): boolean {
		return (
			placeholder.publication != null &&
			isStudioPublicationLiveInParticipant(participant, placeholder.publication) !== false
		);
	}

	/** Force-sync gateway self_stream for the published
	 * placeholder, retrying from reconcile until the engine
	 * handler reports it sent (connection context may not be
	 * ready at publish). Never claimed from the publication. */
	function syncPlaceholderSelfStream(): void {
		if (placeholder.selfStreamSynced || placeholder.publication == null) return;
		publishCounters.shareSelfStreamSyncAttempts += 1;
		if (syncAudioShareSelfStream(true)) {
			placeholder.selfStreamSynced = true;
			publishCounters.shareSelfStreamSyncs += 1;
		}
	}

	async function withdrawPlaceholder(fromPublish = false): Promise<void> {
		placeholder.generation += 1;
		placeholder.suppressedCounted = false;
		if (placeholder.created != null) placeholder.created.track.enabled = false;
		// A publish landing after its withdraw unpublishes
		// itself via fromPublish: joining the outer withdraw
		// (which awaits this publish) would deadlock.
		if (!fromPublish && placeholder.unpublishInFlight != null) return placeholder.unpublishInFlight;
		const run = (async (): Promise<void> => {
			if (!fromPublish && placeholder.publishInFlight != null) {
				await placeholder.publishInFlight.catch(() => undefined);
			}
			const publication = placeholder.publication;
			if (publication?.track != null) {
				// Failure keeps the publication registered so a
				// retry/stop/real-share start can finish it: a
				// real ScreenShare publish must never proceed
				// beside a live placeholder.
				try {
					await withStudioPublishTimeout(
						participant.unpublishTrack(publication.track),
						STUDIO_UNPUBLISH_TIMEOUT_MS,
						'Direct share placeholder video unpublish',
					);
				} catch (error) {
					if (error instanceof Error && error.message.includes('timed out')) {
						publishCounters.unpublishTimeouts += 1;
						publishCounters.lastPublishFailureReason = 'Direct share placeholder video-unpublish-timeout';
					}
					throw error;
				}
				const index = publications.indexOf(publication);
				if (index >= 0) publications.splice(index, 1);
				publishCounters.shareVideoUnpublishes += 1;
			}
			const wasPublished = publication != null;
			placeholder.publication = null;
			placeholder.publishedName = null;
			placeholder.selfStreamSynced = false;
			placeholder.created?.stop();
			placeholder.created = null;
			if (wasPublished && !realScreenShareVideoPresent()) {
				// No real share owns the stream: clear the
				// gateway LIVE signal we set. A real share
				// withdrawing us keeps/sets its own.
				syncAudioShareSelfStream(false);
			}
		})();
		placeholder.unpublishInFlight = run.finally(() => {
			placeholder.unpublishInFlight = null;
		});
		return placeholder.unpublishInFlight;
	}

	function ensurePlaceholderPublished(): Promise<'published' | 'suppressed' | 'not-wanted'> {
		if (placeholder.publication != null) {
			if (placeholderPublished() && placeholder.publishedName === shareState.name) {
				return Promise.resolve('published');
			}
			// Stale (absent from participant) or renamed by a
			// designation flip: clear and republish fresh.
			const index = publications.indexOf(placeholder.publication);
			if (index >= 0) publications.splice(index, 1);
			placeholder.publication = null;
			placeholder.publishedName = null;
			placeholder.selfStreamSynced = false;
			placeholder.created?.stop();
			placeholder.created = null;
		}
		if (placeholder.publishInFlight != null) return placeholder.publishInFlight;
		if (!placeholderWanted()) return Promise.resolve('not-wanted');
		if (realScreenShareVideoPresent()) {
			// Priority: the real share's tile already presents
			// the stream; a second ScreenShare source would
			// duplicate/conflict. Counted once per episode.
			if (!placeholder.suppressedCounted) {
				placeholder.suppressedCounted = true;
				publishCounters.shareVideoSuppressedByRealShare += 1;
			}
			return Promise.resolve('suppressed');
		}
		if (performance.now() < placeholder.nextRetryAtMs) {
			return Promise.reject(
				new Error('Direct share placeholder video publish backing off after failure; not sharing'),
			);
		}
		const generation = placeholder.generation;
		const publishName = shareState.name;
		const run = (async (): Promise<'published' | 'suppressed' | 'not-wanted'> => {
			// Exactly-once publish terminal: a throw after the
			// publish landed (requestFrame, withdraw of a
			// superseded card) is not also a publish failure.
			let publishCounted = false;
			try {
				const created = createAudioSharePlaceholderVideo();
				registerStudioBridgeTrack(created.track);
				created.track.enabled = true;
				placeholder.created = created;
				const publication = await withStudioPublishTimeout(
					participant.publishTrack(
						created.track,
						buildAudioSharePlaceholderPublishOptions(publishName),
					),
					STUDIO_PUBLISH_TIMEOUT_MS,
					'Direct share placeholder video publish',
					(late) => {
						if (late?.track != null) {
							void participant.unpublishTrack(late.track).catch(() => undefined);
						}
					},
				);
				publications.push(publication);
				placeholder.publication = publication;
				placeholder.publishedName = publishName;
				publishCounted = true;
				publishCounters.shareVideoPublishes += 1;
				if (
					!shareState.activeDesired ||
					shareState.publication == null ||
					shareState.publication.isMuted === true
				) {
					// Card-first publish: placeholder landed
					// before the audio was active/unmuted.
					publishCounters.shareVideoPublishesBeforeAudioActive += 1;
				}
				placeholder.suppressedCounted = false;
				created.requestFrame();
				if (generation !== placeholder.generation || !placeholderWanted() || realScreenShareVideoPresent()) {
					// Withdraw/flip/real-share landed while
					// publishing: the landed black track belongs
					// to the old episode and unpublishes itself.
					await withdrawPlaceholder(true);
					return realScreenShareVideoPresent() ? 'suppressed' : 'not-wanted';
				}
				syncPlaceholderSelfStream();
				return 'published';
			} catch (error) {
				if (!publishCounted) {
					publishCounters.shareVideoPublishFailures += 1;
					publishCounters.publishFailures += 1;
				}
				if (!publishCounted && error instanceof Error && error.message.includes('timed out')) {
					publishCounters.publishTimeouts += 1;
					publishCounters.lastPublishFailureReason = 'Direct share placeholder video-publish-timeout';
				} else {
					publishCounters.lastPublishFailureReason =
						error instanceof Error ? error.message : String(error);
				}
				placeholder.nextRetryAtMs = performance.now() + 1_000;
				const publication = placeholder.publication;
				if (publication?.track != null) {
					const removed = await withStudioPublishTimeout(
						participant.unpublishTrack(publication.track),
						STUDIO_UNPUBLISH_TIMEOUT_MS,
						'Direct share placeholder video publish-cleanup-unpublish',
					).then(
						() => true,
						() => false,
					);
					if (!removed) {
						// May still be live: keep it registered
						// (track disabled) so withdraw/stop can
						// finish it and nothing double-publishes.
						if (placeholder.created != null) placeholder.created.track.enabled = false;
						throw error;
					}
					const index = publications.indexOf(publication);
					if (index >= 0) publications.splice(index, 1);
				}
				placeholder.publication = null;
				placeholder.publishedName = null;
				placeholder.created?.stop();
				placeholder.created = null;
				throw error;
			}
		})();
		placeholder.publishInFlight = run.finally(() => {
			placeholder.publishInFlight = null;
		});
		return placeholder.publishInFlight;
	}

	/**
	 * Placeholder reconcile, driven by the retry timer, bus-2
	 * PCM frames, bridge start and settings flips (throttled
	 * unless forced): publishes before PCM/unmute,
	 * republishes after a real share ends, withdraws if a
	 * real share somehow published beside it or the share
	 * stopped being wanted, and retries a failed publish
	 * after its backoff. Activation itself awaits
	 * ensurePlaceholderPublished directly.
	 */
	function reconcilePlaceholder(force = false): void {
		const nowMs = performance.now();
		if (!force && nowMs - placeholder.lastReconcileAtMs < 250) return;
		placeholder.lastReconcileAtMs = nowMs;
		if (placeholder.publication != null && (!placeholderWanted() || realScreenShareVideoPresent())) {
			void withdrawPlaceholder().catch((error: unknown) => {
				console.warn('[studio] Direct share placeholder video withdraw failed', error);
			});
			return;
		}
		if (placeholderWanted() && placeholder.publication != null) syncPlaceholderSelfStream();
		if (placeholderWanted() && placeholder.publication == null && placeholder.publishInFlight == null) {
			void ensurePlaceholderPublished().catch((error: unknown) => {
				console.warn('[studio] Direct share placeholder video publish failed; audio unaffected, card retries', error);
			});
		}
	}

	/** Start a fresh publish-proof episode for one bus:
	 * only PCM frames and a measured window after now can
	 * publish it. Cumulative counters keep counting (they
	 * are lifetime evidence); the episode baseline is what
	 * separates current proof from old PCM. */
	const resetProofEpisode = (state: BusState): void => {
		state.proofStartMonoMs = performance.now();
		state.framesAtProofStart = state.meter.snapshot().frames;
		// The measured window must contain only post-flip
		// frames, freshness must be re-earned by post-flip
		// PCM, and drawn-frame evidence belongs to the old
		// track/ring: none of it may prove the flipped track.
		state.meter.resetEpisode();
		state.fedMeter.resetEpisode();
		state.lastPcmMonoMs = 0;
		state.worklet = null;
		// Episode start is the refusal start for a desired,
		// unsuppressed bus: sustained PCM absence reaches
		// the M1 bypass STUDIO_PUBLISH_GATE_BYPASS_MS after
		// the flip/start even if ensurePublished is first
		// driven later. Gate-allowed publishes clear it.
		state.gateRefusedSinceMonoMs =
			state.desired && !state.suppressed ? state.proofStartMonoMs : 0;
	};

	const publishGate = (state: BusState) => {
		const context = contextForBus(state.bus);
		const content = state.meter.snapshot();
		return evaluateStudioPublishGate({
			desired: state.desired,
			suppressed: state.suppressed,
			pcmAgeMs: state.lastPcmMonoMs > 0 ? performance.now() - state.lastPcmMonoMs : null,
			rateValid: content.rateValid,
			jitterValid: content.jitterValid,
			proofCurrent: isStudioPcmProofCurrent(content, state.proofStartMonoMs, state.framesAtProofStart),
			contextState: context.state,
			contextSampleRate: context.sampleRate,
		});
	};

	function flushMasterRing(
		gateEpoch: number | null = masterFeed.currentGateEpoch(),
		force = false,
	): boolean {
		try {
			masterState.created?.node.port.postMessage({type: 'studio-flush', gateEpoch, force});
		} catch {
			// A-4: a flush that cannot be delivered must not
			// leave an ACTIVE feed sounding the pre-transition
			// tail (the old comment assumed closed; epoch /
			// gate transitions flush while active). Close
			// fail-closed + count; track disabled so the ring
			// tail cannot reach the sender, recheck/context
			// recovery owns re-activation on a live track.
			publishCounters.ringFlushFailures += 1;
			masterFeed.close();
			if (masterState.created != null) masterState.created.track.enabled = false;
			return false;
		}
		return true;
	}

	/** Close the Master feed and flush its ring together:
	 * either alone leaves a tail (ringed audio) or a refill
	 * (frames accepted behind an unconfirmed mute). */
	function closeMasterFeed(): void {
		masterFeed.close();
		flushMasterRing();
	}

	function flushShareRing(): boolean {
		try {
			shareState.created?.node.port.postMessage({type: 'studio-flush', force: true});
		} catch {
			publishCounters.ringFlushFailures += 1;
			shareFeed.close();
			if (shareState.created != null) shareState.created.track.enabled = false;
			return false;
		}
		return true;
	}

	/** Close the share feed and flush its ring together,
	 * mirroring Master: no ringed tail, no refill behind an
	 * unconfirmed mute / proof-blocked episode. */
	function closeShareFeed(): void {
		shareFeed.close();
		flushShareRing();
	}

	async function unpublishState(state: BusState, fromPublish = false): Promise<void> {
		if (state.unpublishInFlight != null) {
			// The in-flight unpublish is already waiting for
			// this publish: joining it from inside the publish
			// would deadlock. It unpublishes the landed track.
			return fromPublish ? Promise.resolve() : state.unpublishInFlight;
		}
		const run = (async (): Promise<void> => {
			if (state.bus === 1) closeMasterFeed();
			if (state.bus === 2) closeShareFeed();
			state.generation += 1;
			state.activeDesired = false;
			// The placeholder follows intent, not the audio
			// publication: an audio unpublish for proof block /
			// restart / context regen keeps the card; only an
			// unwanted (intent-off/suppressed/stopped) share
			// withdraws it here.
			if (state.bus === 2 && !placeholderWanted()) await withdrawPlaceholder();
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
			state.created?.disposeWorklet();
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

	function ensurePublished(
		state: BusState,
		fromRestart = false,
		fromShareContextRegen = false,
	): Promise<LocalTrackPublication | null> {
		if (stopped) return Promise.resolve(state.publication);
		// Never publish beside a retiring track: chain after
		// an in-flight unpublish / internal bus restart and
		// re-evaluate intent+gate on the fresh episode.
		if (!fromRestart && state.restartInFlight != null) {
			return state.restartInFlight.then(() => ensurePublished(state));
		}
		if (!fromRestart && state.bus === 1 && masterContextRegenInFlight != null) {
			// No track may be minted on the retiring context.
			return masterContextRegenInFlight.then(() => ensurePublished(state));
		}
		if (!fromShareContextRegen && state.bus === 2 && shareContextRegenInFlight != null) {
			// Same for the share bus, including an activation
			// bus-restart's republish (fromRestart): minting on
			// the retiring share context would leave a muted
			// publication whose clock never renders. Only the
			// regeneration's own republish proceeds, and
			// fromRestart survives the chain so a restart
			// waiting here cannot chain on itself.
			return shareContextRegenInFlight.then(() => ensurePublished(state, fromRestart));
		}
		if (state.unpublishInFlight != null) {
			return state.unpublishInFlight
				.catch(() => undefined)
				.then(() => ensurePublished(state, fromRestart, fromShareContextRegen));
		}
		if (state.publication != null) {
			// Verify, never trust: a publication the participant
			// no longer holds (external unpublish, reconnect,
			// removal sweep) is stale. Returning it forever
			// pinned the call at no-publication while every
			// local flag said published. Clear it and fall
			// through to republish on the still-proven PCM
			// episode (same bus feed; no intent flip happened).
			state.lastStaleCheckAtMs = performance.now();
			const trackEnded = state.created?.track.readyState === 'ended';
			if (!trackEnded && isStudioPublicationLiveInParticipant(participant, state.publication) !== false) {
				return Promise.resolve(state.publication);
			}
			if (!trackEnded && state.created != null) {
				// LiveKit signal-restart/E2EE republish: same MST,
				// new publication object. Adopt it; stopping the
				// track here killed the republished Master and
				// created a duplicate ended publication.
				const adopted = findStudioPublicationByTrack(participant, state.created.track) as LocalTrackPublication | null;
				if (adopted != null) {
					state.publication = adopted;
					// The republished sender's mute state is
					// the feed's owner now (both buses): muted
					// carries silence, unmuted+desired-active
					// keeps sounding, unmuted without intent
					// is closed+flushed until the recheck
					// deactivates it.
					const feed = state.bus === 1 ? masterFeed : shareFeed;
					if (adopted.isMuted === true) feed.noteMutedConfirmed();
					else if (state.activeDesired) feed.noteActive();
					else if (state.bus === 1) closeMasterFeed();
					else closeShareFeed();
					return Promise.resolve(adopted);
				}
			}
			if (state.bus === 1) closeMasterFeed();
			if (state.bus === 2) closeShareFeed();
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
				state.created.disposeWorklet();
				state.created = null;
				state.worklet = null;
				// Replacement node is a new proof episode.
				state.generation += 1;
			}
		}
		if (state.publishInFlight != null) return state.publishInFlight;
		if (performance.now() < state.nextPublishRetryAtMs) return Promise.resolve(null);
		const gate = publishGate(state);
		let gateBypass = false;
		if (!gate.allowed) {
			// Count each distinct refusal reason once per
			// episode, not once per 5 ms PCM frame.
			const key = `${state.label}:${gate.reason}`;
			if (publishCounters.lastGateReasonByBus[state.label] !== key) {
				publishCounters.gateRefusals += 1;
				publishCounters.gateRefusalsByReason[key] =
					(publishCounters.gateRefusalsByReason[key] ?? 0) + 1;
				publishCounters.lastGateReasonByBus[state.label] = key;
				publishCounters.lastGateReason = key;
			}
			const nowMs = performance.now();
			if (state.gateRefusedSinceMonoMs === 0) state.gateRefusedSinceMonoMs = nowMs;
			gateBypass = shouldBypassStudioPublishGate({
				reason: gate.reason,
				desired: state.desired,
				suppressed: state.suppressed,
				bus: state.bus,
				pcmAgeMs: state.lastPcmMonoMs > 0 ? nowMs - state.lastPcmMonoMs : null,
				refusedForMs: nowMs - state.gateRefusedSinceMonoMs,
			});
			if (!gateBypass) return Promise.resolve(null);
			// Sustained refusal with fresh PCM: publish MUTED
			// for existence; activation still requires the
			// full proof, so nothing claims to send.
			publishCounters.gateBypassPublishes += 1;
			console.warn(
				`[studio] ${state.label} publish gate refused (${gate.reason}) for ${nowMs - state.gateRefusedSinceMonoMs}ms; publishing muted, activation still proof-gated`,
			);
		} else {
			state.gateRefusedSinceMonoMs = 0;
		}
		const generation = state.generation;
		const pendingWorkletToken: {current: object | null} = {current: null};
		const publishName = state.name;
		const publishIdentity = state.identity;
		const run = (async (): Promise<LocalTrackPublication | null> => {
			// Exactly-once publish terminal, as placeholder:
			// a superseded publish whose self-unpublish throws
			// already counted its publish, never also a
			// publish failure for the same attempt.
			let publishCounted = false;
			try {
				if (state.created == null) {
					state.worklet = null;
					const created = await withStudioPublishTimeout(
						createBusTrack(contextForBus(state.bus), state.bus, 2, (stats) => {
							// Stats from a superseded track/ring
							// never prove the current episode:
							// generation AND node identity (a
							// replacement within one generation
							// previously overwrote proof).
							if (
								generation === state.generation &&
								state.created != null &&
								state.created.workletToken === pendingWorkletToken.current
							) {
								state.worklet = stats;
							}
						}),
						STUDIO_WORKLET_READY_TIMEOUT_MS,
						`${state.label} track-create`,
						(late) => { late.track.stop(); late.disposeWorklet(); },
					);
					pendingWorkletToken.current = created.workletToken;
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
				// A gate-bypass publish re-checks only intent +
				// PCM freshness (the sustained refusal is the
				// reason it exists); activation proof is unchanged.
				const gateNow = publishGate(state);
				if (
					stopped ||
					generation !== state.generation ||
					(!gateNow.allowed &&
						!(
							gateBypass &&
							shouldBypassStudioPublishGate({
								reason: gateNow.reason,
								desired: state.desired,
								suppressed: state.suppressed,
								bus: state.bus,
								pcmAgeMs: state.lastPcmMonoMs > 0 ? performance.now() - state.lastPcmMonoMs : null,
								refusedForMs: STUDIO_PUBLISH_GATE_BYPASS_MS,
							})
						))
				) {
					return null;
				}
				const publishingTrack = state.created.track;
				if (state.bus === 1) {
					publishCounters.masterPublishAttempts += 1;
					publishCounters.lastMasterPublishAttemptAtMs = Date.now();
				}
				// A-1, both buses: never hand LiveKit a raw
				// track. Its LocalTrack starts isMuted=false
				// and its async setup re-enables the
				// MediaStreamTrack, so enabled=false -> publish
				// -> mute() sent AddTrack muted:false with a
				// live sender for the whole publish window
				// (bus 2 kept this window after Master was
				// fixed). Pre-mute a user-provided
				// LocalAudioTrack instead (AddTrack muted:true,
				// sender disabled from creation), and keep the
				// ring feed closed until the publication's
				// mute is verified: either layer alone is not
				// the guarantee.
				if (state.bus === 1) closeMasterFeed();
				else closeShareFeed();
				const local = new LocalAudioTrack(publishingTrack, undefined, true);
				await withStudioPublishTimeout(
					local.mute(),
					STUDIO_TRACK_ACTIVE_TIMEOUT_MS,
					`${state.label} pre-publish-mute`,
				);
				publishingTrack.enabled = false;
				if (local.isMuted !== true) {
					if (state.bus === 1) publishCounters.masterMuteConfirmFailures += 1;
					else publishCounters.shareMuteConfirmFailures += 1;
					throw new Error(`${state.label} track could not be muted before publish; not publishing`);
				}
				const publishTarget: LocalAudioTrack = local;
				const publication = await withStudioPublishTimeout(
					participant.publishTrack(publishTarget, {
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
				// Muted is verified, not assumed (both buses):
				// an unmuted or re-enabled sender fails closed
				// into the cleanup unpublish, and the feed
				// never opened, so no samples existed to
				// leak. Only now may the ring carry silence.
				if (publication.isMuted !== true || publishingTrack.enabled) {
					if (state.bus === 1) publishCounters.masterMuteConfirmFailures += 1;
					else publishCounters.shareMuteConfirmFailures += 1;
					publishingTrack.enabled = false;
					throw new Error(`${state.label} publication mute not confirmed after publish; no-send`);
				}
				if (state.bus === 1) {
					publishCounters.masterPreMutedPublishes += 1;
					masterFeed.noteMutedConfirmed();
				} else {
					publishCounters.sharePreMutedPublishes += 1;
					shareFeed.noteMutedConfirmed();
				}
				// Arrival proof: a resolved publishTrack whose
				// publication is absent from the participant map
				// (room/participant identity mismatch, removal
				// sweep) is not a publication the UI/peers can
				// see. Count it and fail into the retry path
				// instead of registering a phantom send.
				if (isStudioPublicationLiveInParticipant(participant, publication) === false) {
					publishCounters.participantAbsentPublishes += 1;
					throw new Error(`${state.label} publication absent from participant after publish`);
				}
				publishCounted = true;
				if (state.bus === 1) publishCounters.masterPublishes += 1;
				else publishCounters.sharePublishes += 1;
				publishCounters.lastGateReason = null;
				state.gateRefusedSinceMonoMs = 0;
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
				if (state.bus === 1) closeMasterFeed();
				if (state.bus === 2) closeShareFeed();
				if (!publishCounted) publishCounters.publishFailures += 1;
				if (!publishCounted && error instanceof Error && error.message.includes('timed out')) {
					publishCounters.publishTimeouts += 1;
					publishCounters.lastPublishFailureReason = `${state.label}-publish-timeout`;
				} else {
					publishCounters.lastPublishFailureReason =
						error instanceof Error ? error.message : String(error);
				}
				// Backoff, then PCM frames / activation retry
				// with a FRESH track: recovery never depends
				// on the hung operation settling.
				state.nextPublishRetryAtMs = performance.now() + 1_000;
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
				state.created?.disposeWorklet();
				state.created = null;
				state.worklet = null;
				state.generation += 1;
				// Proof re-earns on fresh PCM, but the gate-
				// refusal episode survives a publish failure:
				// resetting it here made every bypass retry
				// wait another full bypass interval.
				const gateRefusedSinceMonoMs = state.gateRefusedSinceMonoMs;
				resetProofEpisode(state);
				state.gateRefusedSinceMonoMs = gateRefusedSinceMonoMs;
				throw error;
			}
		})();
		state.publishInFlight = run.finally(() => {
			state.publishInFlight = null;
		});
		return state.publishInFlight;
	}

	/**
	 * Internal bus restart after constant activation
	 * failure: unpublish the wedged track/publication,
	 * republish muted on a fresh track, and let the
	 * activeDesired recheck (or the lifecycle's own retry)
	 * reactivate. This is the self-recovery M1 muted
	 * existence otherwise stops: masterPublished stays
	 * true, so no-publication restart escalation upstream
	 * never fires while the same unmute fails forever.
	 * Bounded by restart spacing; never rejects.
	 */
	function restartBusForActivation(state: BusState): Promise<void> {
		if (stopped || state.restartInFlight != null) {
			return state.restartInFlight ?? Promise.resolve();
		}
		const nowMs = performance.now();
		if (
			state.lastActivationRestartAtMs > 0 &&
			nowMs - state.lastActivationRestartAtMs < STUDIO_ACTIVATION_RESTART_MIN_INTERVAL_MS
		) {
			state.nextActivationRetryAtMs =
				state.lastActivationRestartAtMs + STUDIO_ACTIVATION_RESTART_MIN_INTERVAL_MS;
			return Promise.resolve();
		}
		state.lastActivationRestartAtMs = nowMs;
		publishCounters.activationRestarts += 1;
		const intentVersion = state.activeIntentVersion;
		const wantedActive = state.activeDesired;
		const gateRefusedSinceMonoMs = state.gateRefusedSinceMonoMs;
		console.warn(
			`[studio] ${state.label} activation failed ${state.activationFailuresConsecutive} times consecutively; restarting bus (fresh track, muted republish)`,
		);
		const run = (async (): Promise<void> => {
			try {
				await unpublishState(state);
			} catch (error) {
				// Old publication may still be live and stays
				// registered; the recheck/lifecycle retry
				// re-attempts activation and, on further
				// counted failures, another spaced restart.
				console.warn(`[studio] ${state.label} bus-restart unpublish failed`, error);
				state.nextActivationRetryAtMs = performance.now() + STUDIO_ACTIVATION_RETRY_MS;
				return;
			}
			// Fresh episode, but the PCM-absence clock
			// survives: restarting must not push the M1
			// muted pre-publish another full bypass interval.
			if (gateRefusedSinceMonoMs > 0) state.gateRefusedSinceMonoMs = gateRefusedSinceMonoMs;
			state.activationFailuresConsecutive = 0;
			state.nextActivationRetryAtMs = performance.now() + STUDIO_ACTIVATION_RETRY_MS;
			if (state.desired && !state.suppressed && !stopped) {
				await ensurePublished(state, true).catch((error: unknown) => {
					console.warn(`[studio] ${state.label} bus-restart republish failed; explicit no-send`, error);
				});
			}
			// Restore activation intent only if no newer
			// explicit intent (lifecycle force-disable,
			// flip, stop) superseded the failing activation;
			// the timer recheck then reactivates on the
			// fresh publication.
			if (wantedActive && state.activeIntentVersion === intentVersion && !stopped) {
				state.activeDesired = true;
			}
		})();
		state.restartInFlight = run.finally(() => {
			if (state.restartInFlight != null) state.restartInFlight = null;
		});
		return state.restartInFlight;
	}

	/**
	 * Dedicated Master AudioContext recovery. Choice,
	 * recorded: regenerate context + worklet track and
	 * republish muted (activation re-proves sender+content),
	 * rather than a MediaStreamTrackGenerator rewrite of the
	 * proven worklet path. Triggers are statechange,
	 * devicechange (check only — any USB change must not
	 * drop the call) and the 250 ms timer's clock watch:
	 * closed, interrupted/suspended past the resume grace
	 * after having run, 'running' with a frozen currentTime,
	 * or one wrong-sample-rate attempt. Never-ran suspended
	 * stays with gesture resume (autoplay), and a second
	 * wrong rate is explicit no-send, never wrong pitch.
	 */
	let masterContextEverRan = false;
	let masterContextNonRunningSinceMs = 0;
	let masterClockLastTimeSec = 0;
	let masterClockLastAdvanceAtMs = performance.now();
	let masterContextRegenInFlight: Promise<void> | null = null;
	let masterContextLastRegenAtMs = 0;
	let masterContextRateRegenerations = 0;
	let masterContextRegenerationsSinceHealthy = 0;
	/** Activation intent captured by a regeneration attempt
	 * that has not yet restored it. unpublishState clears
	 * activeDesired, so a failed attempt (e.g. the fresh
	 * AudioContext constructor throws) would otherwise make
	 * the spaced retry recapture wantedActive=false and the
	 * muted republish would never reactivate. Cleared on
	 * restore, explicit deactivation, and intent flips. */
	let masterContextRegenWantedActive = false;
	/** Clock baseline of THIS context instance (A-3). */
	let masterClockBaselineSec = 0;
	let masterDeviceChangeHandler: (() => void) | null = null;

	function resetMasterContextHealth(): void {
		masterContextEverRan = masterContext.state === 'running';
		masterContextNonRunningSinceMs = masterContextEverRan ? 0 : performance.now();
		masterClockLastTimeSec = masterContext.currentTime;
		masterClockBaselineSec = masterContext.currentTime;
		masterClockLastAdvanceAtMs = performance.now();
	}

	function attachMasterContextStateListener(ctx: AudioContext): void {
		try {
			ctx.addEventListener('statechange', () => {
				if (ctx !== masterContext || stopped) return;
				publishCounters.masterContextStateChanges += 1;
				checkMasterContextHealth();
			});
		} catch {
			// Timer clock watch still owns recovery.
		}
	}

	function attachMasterContextMonitoring(): void {
		resetMasterContextHealth();
		attachMasterContextStateListener(masterContext);
		try {
			masterDeviceChangeHandler = () => {
				if (stopped) return;
				publishCounters.masterDeviceChanges += 1;
				// Default-device loss can interrupt or freeze
				// the destination clock; check (and resume
				// within grace) instead of blind regeneration.
				checkMasterContextHealth();
			};
			navigator.mediaDevices?.addEventListener('devicechange', masterDeviceChangeHandler);
		} catch {
			masterDeviceChangeHandler = null;
		}
	}

	function detachMasterContextMonitoring(): void {
		try {
			if (masterDeviceChangeHandler != null) {
				navigator.mediaDevices?.removeEventListener('devicechange', masterDeviceChangeHandler);
			}
		} catch {
			// Non-DOM host.
		}
		masterDeviceChangeHandler = null;
	}

	function checkMasterContextHealth(): void {
		if (stopped || masterContextRegenInFlight != null) return;
		const ctx = masterContext;
		const nowMs = performance.now();
		if (ctx.state === 'running') {
			masterContextEverRan = true;
			if (masterContextNonRunningSinceMs > 0) {
				// Just resumed: the clock legitimately stood
				// still while suspended; stall timing restarts.
				masterClockLastTimeSec = ctx.currentTime;
				masterClockLastAdvanceAtMs = nowMs;
			}
			masterContextNonRunningSinceMs = 0;
			if (ctx.currentTime > masterClockLastTimeSec) {
				masterClockLastTimeSec = ctx.currentTime;
				masterClockLastAdvanceAtMs = nowMs;
			}
		} else if (masterContextNonRunningSinceMs === 0) {
			masterContextNonRunningSinceMs = nowMs;
		}
		const verdict = evaluateStudioMasterContextHealth({
			state: ctx.state,
			sampleRate: ctx.sampleRate,
			requiredSampleRate: STUDIO_PCM_SAMPLE_RATE,
			everRan: masterContextEverRan,
			nonRunningForMs:
				masterContextNonRunningSinceMs > 0 ? nowMs - masterContextNonRunningSinceMs : 0,
			clockStalledForMs: ctx.state === 'running' ? nowMs - masterClockLastAdvanceAtMs : 0,
			rateRegenerations: masterContextRateRegenerations,
			regenerationsSinceHealthy: masterContextRegenerationsSinceHealthy,
		});
		if (verdict === 'ok') {
			// A-3: 'ok' right after regeneration is stall-0
			// by construction, not health. Only sustained
			// proven clock advance resets the finite cap.
			if (studioContextHealthyProven({state: ctx.state, clockAdvanceSec: ctx.currentTime - masterClockBaselineSec, clockStalledForMs: nowMs - masterClockLastAdvanceAtMs})) {
				masterContextRegenerationsSinceHealthy = 0;
			}
			return;
		}
		if (verdict === 'resume') {
			publishCounters.contextResumeAttempts += 1;
			// resume() can also throw synchronously; that must
			// not kill the health timer tick (the other bus's
			// check and the publish retry ride the same tick).
			try {
				void ctx.resume().catch(() => undefined);
			} catch {
				// Counted above; grace expiry regenerates.
			}
			return;
		}
		if (verdict === 'no-send-rate') {
			publishCounters.lastPublishFailureReason = 'Master-context-sample-rate-mismatch';
			return;
		}
		if (verdict === 'no-send-regeneration-exhausted') {
			publishCounters.lastPublishFailureReason = 'Master-context-regeneration-exhausted';
			return;
		}
		if (
			masterContextLastRegenAtMs > 0 &&
			nowMs - masterContextLastRegenAtMs < STUDIO_MASTER_CONTEXT_REGEN_MIN_INTERVAL_MS
		) {
			return;
		}
		void regenerateMasterContext(verdict);
	}

	function regenerateMasterContext(reason: string): Promise<void> {
		if (masterContextRegenInFlight != null) return masterContextRegenInFlight;
		const wantedActive = masterState.activeDesired || masterContextRegenWantedActive;
		if (wantedActive) masterContextRegenWantedActive = true;
		const intentVersion = masterState.activeIntentVersion;
		const gateRefusedSinceMonoMs = masterState.gateRefusedSinceMonoMs;
		const run = runStudioContextRegenerationAttempt({
			begin: () => {
				masterContextLastRegenAtMs = performance.now();
				masterContextRegenerationsSinceHealthy += 1;
				if (reason === 'regenerate-rate') masterContextRateRegenerations += 1;
				publishCounters.masterContextLastRegenReason = reason;
				console.warn(`[studio] Master AudioContext ${reason}; regenerating context + track, muted republish`);
			},
			failed: (error) => {
				publishCounters.masterContextRegenFailures += 1;
				publishCounters.lastPublishFailureReason = 'Master-context-regeneration-failed';
				try {
					if (masterState.created != null) masterState.created.track.enabled = false;
				} catch {
					// Named no-send stands even if disabling throws.
				}
				console.warn('[studio] Master context regen failed; explicit no-send', error);
			},
			attempt: async (): Promise<void> => {
				closeMasterFeed();
				try {
					await unpublishState(masterState);
				} catch (error) {
					// Old publication may still be live: never
					// double-publish beside it. The health watch
					// retries after the regen spacing.
					publishCounters.masterContextRegenFailures += 1;
					publishCounters.lastPublishFailureReason = 'Master-context-regeneration-failed';
					console.warn('[studio] Master context regen unpublish failed; explicit no-send', error);
					return;
				}
				if (stopped) return;
				const old = masterContext;
				masterContext = new AudioContext({
					sampleRate: STUDIO_PCM_SAMPLE_RATE,
					latencyHint: 'interactive',
				});
				resetMasterContextHealth();
				attachMasterContextStateListener(masterContext);
				try {
					void old.close().catch(() => undefined);
				} catch {
					// Retiring-context close is best-effort; a
					// synchronous throw must not kill the fresh
					// context's republish.
				}
				publishCounters.masterContextRegenerations += 1;
				if (masterContext.state !== 'running' && masterContext.state !== 'closed') {
					try {
						await withStudioPublishTimeout(
							masterContext.resume(),
							STUDIO_WORKLET_READY_TIMEOUT_MS,
							'Master context-regen-resume',
						);
					} catch {
						// Sync throw or timeout: health watch owns
						// the verdict on the fresh context.
					}
				}
				if (gateRefusedSinceMonoMs > 0) masterState.gateRefusedSinceMonoMs = gateRefusedSinceMonoMs;
				if (masterState.desired && !masterState.suppressed && !stopped) {
					await ensurePublished(masterState, true).catch((error: unknown) => {
						publishCounters.masterContextRegenFailures += 1;
						publishCounters.lastPublishFailureReason = 'Master-context-regeneration-failed';
						console.warn('[studio] Master context regen republish failed; explicit no-send', error);
					});
				}
				if (wantedActive && masterState.activeIntentVersion === intentVersion && !stopped) {
					// Timer recheck reactivates on the fresh track;
					// sender+content proof re-earns the claim
					// (worklet counters reset re-baselines).
					masterState.activeDesired = true;
					masterState.nextActivationRetryAtMs = 0;
					masterContextRegenWantedActive = false;
				}
			},
		}).then(() => undefined);
		masterContextRegenInFlight = run.finally(() => {
			masterContextRegenInFlight = null;
		});
		return masterContextRegenInFlight;
	}

	/**
	 * Dedicated share (bus 2) AudioContext recovery,
	 * mirroring Master: the share context used to be const
	 * with resume() retries only, so a closed / wrong-rate /
	 * suspended-after-running / clock-frozen share context
	 * refused the publish gate (context-not-running /
	 * context-sample-rate-mismatch) forever — the bypass
	 * published muted, activation never claimed, and no hop
	 * could heal it. Regeneration unpublishes the old share
	 * first (placeholder follows intent and stays), swaps
	 * context + worklet track, republishes muted through
	 * ensurePublished, reconciles the placeholder, and
	 * restores activation intent for the timer recheck to
	 * re-prove. Bounded exactly like Master: resume grace,
	 * one wrong-rate attempt then explicit no-send, minimum
	 * regeneration spacing. The Master bus is never touched.
	 */
	let shareContextEverRan = false;
	let shareContextNonRunningSinceMs = 0;
	let shareClockLastTimeSec = 0;
	let shareClockLastAdvanceAtMs = performance.now();
	let shareContextRegenInFlight: Promise<void> | null = null;
	let shareContextLastRegenAtMs = 0;
	let shareContextRateRegenerations = 0;
	let shareContextRegenerationsSinceHealthy = 0;
	/** Share mirror of masterContextRegenWantedActive. */
	let shareContextRegenWantedActive = false;
	/** Clock baseline of THIS context instance (A-3). */
	let shareClockBaselineSec = 0;
	let shareDeviceChangeHandler: (() => void) | null = null;

	function resetShareContextHealth(): void {
		shareContextEverRan = shareContext.state === 'running';
		shareContextNonRunningSinceMs = shareContextEverRan ? 0 : performance.now();
		shareClockLastTimeSec = shareContext.currentTime;
		shareClockBaselineSec = shareContext.currentTime;
		shareClockLastAdvanceAtMs = performance.now();
	}

	function attachShareContextStateListener(ctx: AudioContext): void {
		try {
			ctx.addEventListener('statechange', () => {
				if (ctx !== shareContext || stopped) return;
				checkShareContextHealth();
			});
		} catch {
			// Timer clock watch still owns recovery.
		}
	}

	function attachShareContextMonitoring(): void {
		resetShareContextHealth();
		attachShareContextStateListener(shareContext);
		try {
			shareDeviceChangeHandler = () => {
				if (stopped) return;
				// Default-device loss can interrupt or freeze
				// the share destination clock too; check (and
				// resume within grace) instead of blind
				// regeneration.
				checkShareContextHealth();
			};
			navigator.mediaDevices?.addEventListener('devicechange', shareDeviceChangeHandler);
		} catch {
			shareDeviceChangeHandler = null;
		}
	}

	function detachShareContextMonitoring(): void {
		try {
			if (shareDeviceChangeHandler != null) {
				navigator.mediaDevices?.removeEventListener('devicechange', shareDeviceChangeHandler);
			}
		} catch {
			// Non-DOM host.
		}
		shareDeviceChangeHandler = null;
	}

	function checkShareContextHealth(): void {
		if (stopped || shareContextRegenInFlight != null) return;
		const ctx = shareContext;
		const nowMs = performance.now();
		if (ctx.state === 'running') {
			shareContextEverRan = true;
			if (shareContextNonRunningSinceMs > 0) {
				// Just resumed: the clock legitimately stood
				// still while suspended; stall timing restarts.
				shareClockLastTimeSec = ctx.currentTime;
				shareClockLastAdvanceAtMs = nowMs;
			}
			shareContextNonRunningSinceMs = 0;
			if (ctx.currentTime > shareClockLastTimeSec) {
				shareClockLastTimeSec = ctx.currentTime;
				shareClockLastAdvanceAtMs = nowMs;
			}
		} else if (shareContextNonRunningSinceMs === 0) {
			shareContextNonRunningSinceMs = nowMs;
		}
		const decision = evaluateStudioShareContextRecovery({
			state: ctx.state,
			sampleRate: ctx.sampleRate,
			everRan: shareContextEverRan,
			nonRunningForMs:
				shareContextNonRunningSinceMs > 0 ? nowMs - shareContextNonRunningSinceMs : 0,
			clockStalledForMs: ctx.state === 'running' ? nowMs - shareClockLastAdvanceAtMs : 0,
			rateRegenerations: shareContextRateRegenerations,
			regenerationsSinceHealthy: shareContextRegenerationsSinceHealthy,
			nowMs,
			lastRegenAtMs: shareContextLastRegenAtMs,
		});
		if (decision.action === 'none') {
			if (studioContextHealthyProven({state: ctx.state, clockAdvanceSec: ctx.currentTime - shareClockBaselineSec, clockStalledForMs: nowMs - shareClockLastAdvanceAtMs})) {
				shareContextRegenerationsSinceHealthy = 0;
			}
			return;
		}
		if (decision.action === 'wait-min-interval') return;
		if (decision.action === 'resume') {
			publishCounters.contextResumeAttempts += 1;
			// resume() can also throw synchronously; that must
			// not kill the health timer tick (the other bus's
			// check and the publish retry ride the same tick).
			try {
				void ctx.resume().catch(() => undefined);
			} catch {
				// Counted above; grace expiry regenerates.
			}
			return;
		}
		if (decision.action === 'no-send-rate') {
			publishCounters.lastPublishFailureReason = 'Direct share-context-sample-rate-mismatch';
			return;
		}
		if (decision.action === 'no-send-regeneration-exhausted') {
			publishCounters.lastPublishFailureReason = 'Direct share-context-regeneration-exhausted';
			return;
		}
		void regenerateShareContext(decision.reason);
	}

	function regenerateShareContext(reason: string): Promise<void> {
		if (shareContextRegenInFlight != null) return shareContextRegenInFlight;
		const wantedActive = shareState.activeDesired || shareContextRegenWantedActive;
		if (wantedActive) shareContextRegenWantedActive = true;
		const intentVersion = shareState.activeIntentVersion;
		const gateRefusedSinceMonoMs = shareState.gateRefusedSinceMonoMs;
		const run = runStudioContextRegenerationAttempt({
			begin: () => {
				shareContextLastRegenAtMs = performance.now();
				shareContextRegenerationsSinceHealthy += 1;
				if (reason === 'regenerate-rate') shareContextRateRegenerations += 1;
				publishCounters.shareContextLastRegenReason = reason;
				console.warn(
					`[studio] Direct share AudioContext ${reason}; regenerating context + track, muted republish`,
				);
			},
			failed: (error) => {
				publishCounters.shareContextRegenFailures += 1;
				publishCounters.lastPublishFailureReason = 'Direct share-context-regeneration-failed';
				try {
					if (shareState.created != null) shareState.created.track.enabled = false;
				} catch {
					// Named no-share stands even if disabling throws.
				}
				console.warn('[studio] Direct share context regen failed; explicit no-share', error);
			},
			attempt: async (): Promise<void> => {
				closeShareFeed();
				try {
					// Unpublish the old share first (placeholder
					// follows intent and stays): a replacement must never
					// double-publish beside a live old track, and
					// no track may be minted on the retiring
					// context (ensurePublished chains on this
					// regeneration for bus 2).
					await unpublishState(shareState);
				} catch (error) {
					// Old publication may still be live: never
					// double-publish beside it. The health watch
					// retries after the regen spacing; the timer
					// placeholder reconcile re-presents the card
					// meanwhile if the share is still wanted.
					publishCounters.shareContextRegenFailures += 1;
					publishCounters.lastPublishFailureReason = 'Direct share-context-regeneration-failed';
					console.warn('[studio] Direct share context regen unpublish failed; explicit no-share', error);
					return;
				}
				if (stopped) return;
				const old = shareContext;
				shareContext = new AudioContext({
					sampleRate: STUDIO_PCM_SAMPLE_RATE,
					latencyHint: 'interactive',
				});
				resetShareContextHealth();
				attachShareContextStateListener(shareContext);
				try {
					void old.close().catch(() => undefined);
				} catch {
					// Retiring-context close is best-effort; a
					// synchronous throw must not kill the fresh
					// context's republish.
				}
				publishCounters.shareContextRegenerations += 1;
				if (shareContext.state !== 'running' && shareContext.state !== 'closed') {
					try {
						await withStudioPublishTimeout(
							shareContext.resume(),
							STUDIO_WORKLET_READY_TIMEOUT_MS,
							'Direct share context-regen-resume',
						);
					} catch {
						// Sync throw or timeout: health watch owns
						// the verdict on the fresh context.
					}
				}
				if (stopped) {
					// Stop raced the swap: cleanup may already
					// have closed the retiring context only.
					try {
						void shareContext.close().catch(() => undefined);
					} catch {
						// Best-effort cleanup on stop.
					}
					return;
				}
				if (gateRefusedSinceMonoMs > 0) shareState.gateRefusedSinceMonoMs = gateRefusedSinceMonoMs;
				if (shareState.desired && !shareState.suppressed) {
					// Muted republish on the fresh context +
					// worklet track; the publish gate re-proves
					// on current-episode PCM, so a refusal here
					// is retried by PCM frames / the timer, never
					// claimed.
					await ensurePublished(shareState, true, true).catch((error: unknown) => {
						publishCounters.shareContextRegenFailures += 1;
						publishCounters.lastPublishFailureReason = 'Direct share-context-regeneration-failed';
						console.warn('[studio] Direct share context regen republish failed; explicit no-share', error);
					});
				}
				// Card stays intent-owned across the regen;
				// reconcile re-presents/syncs it even while the
				// audio is still re-proving PCM / muted.
				reconcilePlaceholder(true);
				if (wantedActive && shareState.activeIntentVersion === intentVersion && !stopped) {
					// Timer recheck reactivates on the fresh
					// track; sender+content proof re-earns the
					// claim (worklet counters reset re-baselines).
					shareState.activeDesired = true;
					shareState.nextActivationRetryAtMs = 0;
					shareContextRegenWantedActive = false;
				}
			},
		}).then(() => undefined);
		shareContextRegenInFlight = run.finally(() => {
			shareContextRegenInFlight = null;
		});
		return shareContextRegenInFlight;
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
		state.activeIntentVersion += 1;
		state.activeDesired = active;
		if (!active) {
			// Explicit deactivation supersedes any activation
			// intent a failed context regeneration is holding
			// for its spaced retry.
			if (state.bus === 1) masterContextRegenWantedActive = false;
			else shareContextRegenWantedActive = false;
		}
		state.activationPending = true;
		state.activationPendingSeq = seq;
		if (active) publishCounters.activationAttempts += 1;
		// Immediate flag: deactivation silences now, even while
		// an earlier unmute/publish is still in flight.
		// Activation does NOT enable here (either bus): the
		// track enables only as the verified unmute lands,
		// and the feed opens after it. Deactivation
		// closes+flushes the feed first, so a failing mute
		// has no samples.
		if (!active && state.bus === 1) closeMasterFeed();
		if (!active && state.bus === 2) closeShareFeed();
		if (!active && state.created != null) {
			state.created.track.enabled = false;
		}
		if (state.bus === 2 && !active && !placeholderWanted() && placeholder.created != null) {
			// Deactivation while intent still wants the share
			// (proof block / PCM failure) keeps the card/black
			// placeholder presenting; only an unwanted share
			// disables it.
			placeholder.created.track.enabled = false;
		}
		const run = async (): Promise<void> => {
			if (active) {
				const publication = await ensurePublished(state);
				if (publication == null || state.created == null) {
					throw new Error(`${state.label} PCM/context not proven (${publishGate(state).reason}); not publishing`);
				}
				// M1 muted existence is not activation: never
				// unmute while PCM is absent/stale. The muted
				// track rides the channel; activation waits
				// for PCM and is retried by the recheck /
				// lifecycle watchdog. 'not proven' keeps the
				// upstream no-latch PCM-refusal handling.
				const gateNow = publishGate(state);
				const pcmAgeMs = state.lastPcmMonoMs > 0 ? performance.now() - state.lastPcmMonoMs : null;
				if (studioActivationBlockedByAbsentPcm(gateNow.reason, pcmAgeMs)) {
					if (seq === state.activeSeq && state.created != null) {
						state.created.track.enabled = false;
					}
					throw new Error(
						`${state.label} PCM not proven (${gateNow.reason}); muted publication kept, not unmuting`,
					);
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
				if (state.bus === 1 && seq === state.activeSeq && !stopped) {
					// Feed opens only after a verified unmute. A
					// timed-out unmute that lands late finds the
					// feed still muted/closed, never samples.
					if (publication.isMuted !== false) {
						state.created.track.enabled = false;
						throw new Error('Master unmute not confirmed; no-send');
					}
					// A-4: no activation over an unflushed ring
					// (muted/closed-era tail); a dead port fails
					// activation by name toward bus restart.
					if (!flushMasterRing()) throw new Error('Master ring flush failed; no-send');
					masterFeed.noteActive();
				}
				if (state.bus === 2 && seq === state.activeSeq && !stopped) {
					// Feed opens after a verified unmute; the
					// placeholder is attempted but never gates it. A timed-out
					// unmute that lands late finds the feed
					// still muted/closed, never samples.
					if (publication.isMuted !== false) {
						state.created.track.enabled = false;
						throw new Error('Direct share unmute not confirmed; no-send');
					}
					// 04 ruling: placeholder failure must NEVER stop
					// proven audio. Audio proof is fail-closed
					// (above: PCM gate + verified unmute); the card
					// is fail-open black/0fps and retries on its own
					// reconcile timer + 1 s backoff. Every failure
					// kind (canvas/create throw, publish reject,
					// publish timeout, backoff refusal, cleanup
					// unpublish failure) lands in this one catch:
					// named + counted, feed still opens below, and
					// it never counts toward activation failure /
					// bus restart.
					if (seq === state.activeSeq && !stopped) {
						if (!flushShareRing()) throw new Error('Direct share ring flush failed; no-send');
						shareFeed.noteActive();
					}
					// Non-blocking: even a 2.5 s placeholder publish
					// timeout cannot delay/stop the opened feed.
					void ensurePlaceholderPublished().catch((error: unknown) => {
						publishCounters.placeholderFailuresAudioKept += 1;
						publishCounters.lastPlaceholderFailureReason =
							error instanceof Error ? error.message : String(error);
						console.warn('[studio] Direct share placeholder failed; proven audio kept, card retries', error);
					});
				}
			} else if (state.bus === 2 && !active) {
				// Withdraw the placeholder only when intent no
				// longer wants the share (disabled/suppressed/
				// stopped, incl. when the audio publication is
				// already gone). A proof-block / PCM-failure
				// deactivation keeps the card presenting while
				// the audio re-proves.
				if (!placeholderWanted()) await withdrawPlaceholder();
				if (state.created != null && state.publication != null) {
					await withStudioPublishTimeout(
						applyStudioMasterSendActive(
							{track: state.created.track, publication: state.publication},
							false,
							() => seq === state.activeSeq && !stopped,
						),
						STUDIO_TRACK_ACTIVE_TIMEOUT_MS,
						`${state.label} mute`,
					);
					if (
						seq === state.activeSeq &&
						!stopped &&
						state.publication.isMuted === true &&
						!state.created.track.enabled
					) {
						// Confirmed mute: silence may keep the
						// ring clock. An unconfirmed/failed mute
						// leaves the feed closed (no samples).
						shareFeed.noteMutedConfirmed();
					}
				}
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
				if (
					state.bus === 1 &&
					seq === state.activeSeq &&
					!stopped &&
					state.publication.isMuted === true &&
					!state.created.track.enabled
				) {
					// Confirmed mute: silence may keep the ring
					// clock. An unconfirmed/failed mute leaves
					// the feed closed (no-send, no samples).
					masterFeed.noteMutedConfirmed();
				}
			}
		};
		const result = state.activeQueue.enqueue(run).then(
			() => {
				if (state.activationPendingSeq === seq) state.activationPending = false;
				if (active && seq === state.activeSeq) {
					state.activationFailuresConsecutive = 0;
					state.nextActivationRetryAtMs = 0;
				}
			},
			(error: unknown) => {
				if (state.activationPendingSeq === seq) state.activationPending = false;
				// Superseded: the newer transition owns the outcome.
				if (seq !== state.activeSeq) return;
				if (error instanceof Error && error.message.includes('timed out')) {
					publishCounters.activeTimeouts += 1;
					publishCounters.lastPublishFailureReason = `${state.label}-active-timeout`;
				}
				if (active) {
					publishCounters.activationFailures += 1;
					publishCounters.lastActivationFailureReason =
						error instanceof Error ? error.message : String(error);
					// PCM-absent gate refusals are not a wedged
					// publication: restarting the bus cannot fix
					// the PCM hop and would churn the M1 muted
					// track. Only unmute/placeholder failures
					// count toward the internal bus restart.
					const pcmGateRefusal =
						error instanceof Error && error.message.includes('not proven');
					if (!pcmGateRefusal) {
						state.activationFailuresConsecutive += 1;
						const backoffMs = Math.min(
							STUDIO_ACTIVATION_RETRY_MS *
								2 ** Math.max(0, state.activationFailuresConsecutive - 1),
							8_000,
						);
						state.nextActivationRetryAtMs = performance.now() + backoffMs;
						if (
							state.activationFailuresConsecutive >=
							STUDIO_ACTIVATION_RESTART_AFTER_FAILURES
						) {
							// Constant failure: restart the bus
							// even though M1 existence keeps
							// masterPublished true upstream.
							void restartBusForActivation(state);
						}
					} else {
						state.nextActivationRetryAtMs = performance.now() + STUDIO_ACTIVATION_RETRY_MS;
					}
				}
				throw error;
			},
		);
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
		if (state.bus === 1) closeMasterFeed();
		if (state.bus === 2) closeShareFeed();
		state.generation += 1;
		state.activeSeq += 1;
		state.activeIntentVersion += 1;
		state.activeDesired = false;
		if (state.bus === 1) masterContextRegenWantedActive = false;
		else shareContextRegenWantedActive = false;
		state.activationFailuresConsecutive = 0;
		state.nextActivationRetryAtMs = 0;
		if (state.created != null) state.created.track.enabled = false;
		// Assign intent before any await so PCM frames and
		// publish gates already see the new episode.
		state.desired = intent.desired;
		state.suppressed = intent.suppressed;
		state.name = intent.name;
		state.identity = intent.identity;
		resetProofEpisode(state);
		// Placeholder follows saved intent, not this audio
		// flip: a proof block (desired off, intent on) keeps
		// the card + self_stream; intent-off/suppression or
		// a designation rename withdraws it (reconcile
		// republishes under the new name) even when the
		// audio track itself was never published.
		if (
			state.bus === 2 &&
			(!placeholderWanted() ||
				(placeholder.publication != null && placeholder.publishedName !== intent.name))
		) {
			await withdrawPlaceholder();
		}
		if (state.publication != null || state.publishInFlight != null) {
			await unpublishState(state);
			// unpublishState reset the episode at its start;
			// frames that landed during the unpublish belong
			// to the old designation, so reset once more.
			resetProofEpisode(state);
		} else if (state.created != null) {
			state.created.track.stop();
			state.created.disposeWorklet();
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

	function pcmBusSnapshot(bus: 1 | 2, state: BusState): StudioPcmBusHopCounters {
		const hops = pcmBusHops[bus];
		return {
			subscriberFrames: hops.subscriberFrames,
			acceptedFrames: hops.acceptedFrames,
			consumedFrames: hops.consumedFrames,
			droppedByReason: {...hops.droppedByReason},
			workletDrawnFrames: state.worklet?.drawnFrames ?? null,
			workletRenderedFrames: state.worklet?.renderedFrames ?? null,
			workletRenderedNonSilentFrames: state.worklet?.renderedNonSilentFrames ?? null,
			workletUnderrunFrames: state.worklet?.underrunFrames ?? null,
			workletUnderrunEpisodes: state.worklet?.underrunEpisodes ?? null,
			workletMaxContinuousUnderrunFrames: state.worklet?.maxContinuousUnderrunFrames ?? null,
			workletReprimes: state.worklet?.reprimes ?? null,
			workletReprimePremise: state.worklet?.reprimePremise ?? null,
			workletReprimeThresholdFrames: state.worklet?.reprimeThresholdFrames ?? null,
			workletPrebufferFrameCount: state.worklet?.prebufferFrameCount ?? null,
			workletCurrentContinuousUnderrunFrames: state.worklet?.currentContinuousUnderrunFrames ?? null,
			workletUnderrunEpisodesCompleted: state.worklet?.underrunEpisodesCompleted ?? null,
			workletLastCompletedUnderrunFrames: state.worklet?.lastCompletedUnderrunFrames ?? null,
			workletUnderrunEpisodesOver480Frames: state.worklet?.underrunEpisodesOver480Frames ?? null,
			workletUnderrunEpisodesOver2880Frames: state.worklet?.underrunEpisodesOver2880Frames ?? null,
			workletUnderrunEpisodesOver14400Frames: state.worklet?.underrunEpisodesOver14400Frames ?? null,
			workletInputChunks: state.worklet?.inputChunks ?? null,
			workletLastInputChunkFrames: state.worklet?.lastInputChunkFrames ?? null,
			workletMaxInputChunkFrames: state.worklet?.maxInputChunkFrames ?? null,
			workletInputChunksOver960Frames: state.worklet?.inputChunksOver960Frames ?? null,
			workletMaxFramesBetweenInputChunks: state.worklet?.maxFramesBetweenInputChunks ?? null,
			workletInputGapsOver480Frames: state.worklet?.inputGapsOver480Frames ?? null,
			workletUnprimedFramesAfterReprime: state.worklet?.unprimedFramesAfterReprime ?? null,
			workletMaxUnprimedFramesAfterReprime: state.worklet?.maxUnprimedFramesAfterReprime ?? null,
			workletLastUnprimedFramesAfterReprime: state.worklet?.lastUnprimedFramesAfterReprime ?? null,
			workletTrimmedFrames: state.worklet?.trimmedFrames ?? null,
			workletOverflowFrames: state.worklet?.overflowFrames ?? null,
			workletAsrcPpm: state.worklet?.asrcPpm ?? null,
			workletAsrcIntegralPpm: state.worklet?.asrcIntegralPpm ?? null,
			workletAsrcInputFrames: state.worklet?.asrcInputFrames ?? null,
			workletFlushes: state.worklet?.flushes ?? null,
			workletFlushedFrames: state.worklet?.flushedFrames ?? null,
			workletStaleEpochFrames: state.worklet?.staleEpochFrames ?? null,
			workletLastReportAtMs: state.worklet?.lastReportAtMs ?? null,
			pcmContent: state.meter.snapshot(),
			pcmFedContent: state.fedMeter.snapshot(),
			firstZeroHop: studioPcmFirstZeroHop({
				subscriberFrames: hops.subscriberFrames,
				acceptedFrames: hops.acceptedFrames,
				consumedFrames: hops.consumedFrames,
				drawnFrames: state.worklet?.drawnFrames ?? null,
				renderedNonSilentFrames: state.worklet?.renderedNonSilentFrames ?? null,
				// Gate-closed/muted buses are silence by
				// construction: only real fed samples make
				// rendered-non-silent a broken hop.
				nonSilentAccepted:
					bus === 1 ? masterFeed.counters().fedFrames > 0 : shareFeed.counters().fedFrames > 0,
				expected: state.desired && !state.suppressed,
			}),
		};
	}

	const cleanup = async (): Promise<void> => {
		publishCounters.stopCleanupAttempts += 1;
		try {
			window.removeEventListener('pointerdown', resumeContextOnGesture, {capture: true});
			window.removeEventListener('keydown', resumeContextOnGesture, {capture: true});
		} catch {
			// Non-DOM test host.
		}
		if (publishRetryTimer != null) clearInterval(publishRetryTimer);
		publishRetryTimer = null;
		unsubscribe?.();
		unsubscribe = null;
		// Unpublish failures are surfaced, not swallowed: the
		// lifecycle must not publish a replacement bridge while
		// these tracks may still be live (double publish).
		const failures: Array<unknown> = [];
		try {
			await withdrawPlaceholder();
		} catch (error) {
			failures.push(error);
		}
		for (const state of [masterState, shareState]) {
			try {
				await unpublishState(state);
			} catch (error) {
				failures.push(error);
			}
		}
		detachMasterContextMonitoring();
		detachShareContextMonitoring();
		for (const ctx of [masterContext, shareContext]) {
			await withStudioPublishTimeout(ctx.close(), STUDIO_UNPUBLISH_TIMEOUT_MS, 'context-close').catch(
				() => undefined,
			);
		}
		if (failures.length > 0 && publishCounters.stopCleanupAttempts < 2) {
			throw new Error(`studio bridge unpublish failed for ${failures.length} track(s)`);
		}
		if (failures.length > 0) {
			// Finite resolution: unpublish failed twice, but the
			// feed is closed, PCM unsubscribed, tracks disabled
			// since stop start and both contexts closed above.
			// Ending the tracks makes silence structural; a
			// lingering ended publication cannot sound beside a
			// replacement, while throwing forever bound the
			// whole call (orphan gate) to one hung unpublish.
			for (const state of [masterState, shareState]) {
				if (state.created != null) {
					state.created.track.enabled = false;
					state.created.track.stop();
					state.created.disposeWorklet();
					publishCounters.forcedStopTrackEnds += 1;
					state.generation += 1;
					state.created = null;
					state.worklet = null;
				}
				state.publication = null;
				state.publishedName = null;
				state.publishedIdentity = null;
			}
			placeholder.created?.stop();
			placeholder.created = null;
			placeholder.publication = null;
			console.warn('[studio] bridge unpublish failed twice; tracks ended by force, explicit stop');
		}
		unregisterPlaceholderOwner?.();
		unregisterPlaceholderOwner = null;
	};

	try {
		for (const ctx of [masterContext, shareContext]) {
			if (ctx.state !== 'running' && ctx.state !== 'closed') {
				await withStudioPublishTimeout(ctx.resume(), STUDIO_WORKLET_READY_TIMEOUT_MS, 'context-resume').catch(
					() => undefined,
				);
			}
		}
		attachMasterContextMonitoring();
		attachShareContextMonitoring();
		const contextProof = evaluateStudioAudioContextProof({
			state: masterContext.state,
			sampleRate: masterContext.sampleRate,
		});
		if (!contextProof.ok) {
			// A suspended context renders silence and a
			// wrong-rate context renders 48 kHz PCM at the
			// wrong speed/pitch: neither may ever be CLAIMED
			// (activation/sender proof still refuse both by
			// name). But throwing here latched the whole call
			// at no-publication: every start retry minted a
			// fresh context in the same state, PCM frames had
			// no bridge to land in, and no hop could recover
			// (a suspended context can resume on gesture; the
			// retry timer keeps asking). Start the bridge,
			// subscribe PCM, publish muted only, and let
			// activation proof name the block until the
			// context actually runs at 48 kHz.
			console.warn(
				`[studio] AudioContext proof not ok at bridge start (${contextProof.reason}, state=${masterContext.state}, sampleRate=${masterContext.sampleRate}); bridge starts muted-only, activation remains proof-gated`,
			);
			publishCounters.lastPublishFailureReason =
				contextProof.reason === 'context-sample-rate-mismatch'
					? `Master-context-sample-rate-mismatch`
					: `Master-context-not-running`;
		}
		// Worklet registration failure/timeout must not kill
		// the bridge (Connected-first: context created after
		// join, possibly suspended without a gesture).
		// Throwing here left no PCM subscription, no retry
		// timer and no Master at all. Start muted-only like
		// the context-proof path: subscribe PCM, run the
		// retry/recheck timer, and let publish attempts
		// re-register the worklet (cache evicted on failure).
		await withStudioPublishTimeout(ensureWorklet(masterContext), STUDIO_WORKLET_READY_TIMEOUT_MS, 'worklet-ready').catch(
			(error: unknown) => {
				publishCounters.workletReadyFailures += 1;
				publishCounters.lastPublishFailureReason = 'Master-worklet-not-ready';
				console.warn(
					'[studio] AudioWorklet not ready at bridge start; bridge starts muted-only, publish retries re-register',
					error,
				);
			},
		);
		unsubscribe = globalPcm.subscribe((frame) => {
			// Wrong-rate or malformed frames are not content:
			// they must not refresh freshness or reach a ring.
			// Bus 252 is Discord receive playback (another
			// consumer on this subscription), never malformed.
			// Ack false: not this bridge's bus (the player
			// consumer answers for 252, or nobody does).
			if (frame.bus === 252) return false;
			if (frame.bus === 1 || frame.bus === 2) pcmBusHops[frame.bus].subscriberFrames += 1;
			if (
				frame.sampleRate !== STUDIO_PCM_SAMPLE_RATE ||
				frame.samples == null ||
				frame.samples.length === 0 ||
				frame.channels !== 2 ||
				(frame.bus !== 1 && frame.bus !== 2)
			) {
				publishCounters.malformedPcmFrames += 1;
				if (frame.bus === 1 || frame.bus === 2) dropPcmBus(frame.bus, 'malformed');
				// A malformed frame on our bus was handled by
				// this live bridge (counted drop); a frame on
				// any other bus is not ours to ack. A stopped
				// bridge acks nothing.
				return !stopped && (frame.bus === 1 || frame.bus === 2);
			}
			// Master stamp/feed decision BEFORE proof: invalid
			// frames refresh nothing; valid closed-feed frames
			// still prove the engine path for the publish gate.
			const masterDecision = frame.bus === 1 ? masterFeed.decide(frame) : null;
			if (masterDecision != null && !masterDecision.valid) {
				dropPcmBus(1, masterDecision.reason ?? 'stamp-invalid');
				if (masterDecision.flushGateEpoch != null) {
					flushMasterRing(masterDecision.flushGateEpoch, masterDecision.flushForce);
				}
				// Stamp-invalid is a handled, counted drop by
				// this live bridge, not a dead consumer.
				return !stopped;
			}
			// A-4: deliver the gate flush for EVERY valid
			// decision before any desired/suppressed/stopped
			// early return; the old order dropped the epoch
			// flush exactly when the bus flipped undesired,
			// leaving the ring tail for the next episode.
			if (masterDecision?.flushGateEpoch != null) {
				flushMasterRing(masterDecision.flushGateEpoch, masterDecision.flushForce);
			}
			pcmBusHops[frame.bus as 1 | 2].acceptedFrames += 1;
			recordStudioPcmReceipt(frame.bus, frame.sentAtMs);
			const state = frame.bus === 1 ? masterState : shareState;
			const nowMs = performance.now();
			state.meter.note(frame.samples, frame.channels, nowMs, frame.seq);
			state.lastPcmMonoMs = nowMs;
			if (frame.bus === 1 && !firstMasterPcmSeen) {
				firstMasterPcmSeen = true;
				resolveFirstMasterPcm(true);
			}
			// Placeholder reconcile rides bus-2 frames even
			// while suppressed/undesired, so a real share
			// ending (republish) or starting (withdraw) is
			// followed without a settings flip.
			if (frame.bus === 2) reconcilePlaceholder();
			if (!state.desired || state.suppressed || stopped) {
				state.fedMeter.noteNotFed();
				dropPcmBus(state.bus, stopped ? 'bridge-stopped' : state.suppressed ? 'suppressed' : 'not-desired');
				// Not-desired/suppressed is an intentional
				// drop by the live bridge (ack true, like a
				// gate/muted drop); stopped is a dead
				// consumer main may expire (ack false).
				return !stopped;
			}
			if (masterDecision != null) {
				if (masterDecision.action === 'drop') {
					dropPcmBus(1, masterDecision.reason ?? 'feed-closed');
				} else if (state.created == null) {
					dropPcmBus(1, 'no-track');
				}
				if (masterDecision.action !== 'drop' && state.created != null) {
					pcmBusHops[1].consumedFrames += 1;
					state.created.node.port.postMessage({
						type: 'studio-pcm-frame',
						// Silence is same-duration, never the
						// samples: muted/gate-closed energy is
						// zero by construction, while the ring
						// clock and drawn proof keep moving.
						samples:
							masterDecision.action === 'feed'
								? frame.samples
								: new Float32Array(frame.samples.length),
						gateEpoch: frame.gateEpoch,
					});
					// Fed only once the ring post succeeded;
					// silence/drop/no-track breaks continuity
					// instead of charging the interval here.
					if (masterDecision.action === 'feed') {
						state.fedMeter.note(frame.samples, frame.channels, nowMs, frame.seq);
					} else {
						state.fedMeter.noteNotFed();
					}
				} else {
					state.fedMeter.noteNotFed();
				}
			} else {
				// Share feed gate, mirroring Master: publish-
				// window / unconfirmed-mute PCM is dropped,
				// never injected into the ring; verified-muted
				// PCM is same-duration silence; only verified-
				// active PCM feeds samples.
				const shareDecision = shareFeed.decide();
				if (shareDecision.action === 'drop') {
					dropPcmBus(2, shareDecision.reason ?? 'feed-closed');
				} else if (state.created == null) {
					dropPcmBus(2, 'no-track');
				} else {
					pcmBusHops[2].consumedFrames += 1;
					state.created.node.port.postMessage(
						shareDecision.action === 'feed'
							? frame.samples
							: new Float32Array(frame.samples.length),
					);
					if (shareDecision.action === 'feed') {
						state.fedMeter.note(frame.samples, frame.channels, nowMs, frame.seq);
					} else {
						state.fedMeter.noteNotFed();
					}
				}
				if (shareDecision.action === 'drop' || state.created == null) {
					state.fedMeter.noteNotFed();
				}
			}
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
			// Fed the ring, fed silence for a closed/muted
			// gate, or handled while no track exists yet
			// (publish retry above): the live bridge
			// consumed this frame.
			return !stopped;
		}, {role: 'voice-bridge'});
		// Publish-retry timer: publication generation must not
		// depend solely on PCM frames / settings flips. Both
		// dedupe away when nothing changed, so a publish
		// timeout backoff expiring, a gate refusal clearing, a
		// context resuming, or a stale publication with PCM
		// stopped had no trigger left and latched
		// no-publication for the whole call. This timer
		// re-drives ensurePublished (gate still enforced,
		// bypass only as documented) and context resume.
		publishRetryTimer = setInterval(() => {
			if (stopped) return;
			reconcilePlaceholder();
			// Per-bus clock health: resume within grace, then
			// regenerate a dead/interrupted/frozen context
			// instead of retrying resume() for the whole call.
			// Share mirrors Master; neither touches the other.
			checkShareContextHealth();
			checkMasterContextHealth();
			for (const state of [masterState, shareState]) {
				if (!state.desired || state.suppressed || state.publishInFlight != null) continue;
				const needsPublish = state.publication == null;
				const needsStaleCheck =
					state.publication != null && performance.now() - state.lastStaleCheckAtMs >= 1_000;
				if (!needsPublish && !needsStaleCheck) continue;
				publishCounters.publishRetryTicks += 1;
				void ensurePublished(state).catch((error: unknown) => {
					console.warn(`[studio] ${state.label} publish retry failed; explicit no-send`, error);
				});
			}
			// External mute/disable drift: samples must not keep
			// entering a ring whose sender is no longer verified
			// unmuted. Reactivation re-opens the feed only after
			// its own verified unmute.
			if (
				masterFeed.phase === 'active' &&
				!masterState.activationPending &&
				masterState.publication != null &&
				(masterState.publication.isMuted === true || masterState.created?.track.enabled === false)
			) {
				closeMasterFeed();
			}
			if (
				shareFeed.phase === 'active' &&
				!shareState.activationPending &&
				shareState.publication != null &&
				(shareState.publication.isMuted === true || shareState.created?.track.enabled === false)
			) {
				closeShareFeed();
			}
			// activeDesired recheck: desired activation is
			// re-verified against actual publication/track/
			// placeholder state, not trusted from the last
			// setActive call. Drift (externally muted/stale
			// publication, disabled track, missing
			// placeholder, or a live track behind a
			// deactivation) is corrected here; constant
			// counted failure escalates to a bus restart.
			for (const state of [masterState, shareState]) {
				if (
					state.activationPending ||
					state.restartInFlight != null ||
					state.unpublishInFlight != null ||
					state.publishInFlight != null
				) {
					continue;
				}
				const publicationPresent =
					state.publication != null &&
					isStudioPublicationLiveInParticipant(participant, state.publication) !== false;
				const action = studioActiveDesiredRecheck({
					activeDesired: state.activeDesired,
					desired: state.desired,
					suppressed: state.suppressed,
					publicationPresent,
					publicationMuted: publicationPresent ? (state.publication?.isMuted ?? null) : null,
					trackEnabled: state.created?.track.enabled ?? null,
					placeholderMissing:
						state.bus === 2 &&
						placeholderWanted() &&
						!realScreenShareVideoPresent() &&
						!placeholderPublished() &&
						placeholder.publishInFlight == null,
					consecutiveActivationFailures: state.activationFailuresConsecutive,
				});
				if (action === 'none') continue;
				if (action !== 'deactivate' && performance.now() < state.nextActivationRetryAtMs) continue;
				publishCounters.activeDesiredRechecks += 1;
				publishCounters.activeDesiredDriftCorrections += 1;
				if (action === 'restart-bus') {
					void restartBusForActivation(state);
				} else if (action === 'activate') {
					publishCounters.activationRetries += 1;
					void setActive(state, true).catch((error: unknown) => {
						console.warn(`[studio] ${state.label} activation retry failed; explicit no-send`, error);
					});
				} else {
					void setActive(state, false).catch((error: unknown) => {
						console.warn(`[studio] ${state.label} deactivation drift correction failed`, error);
					});
				}
			}
		}, STUDIO_PUBLISH_RETRY_INTERVAL_MS);
		(publishRetryTimer as {unref?: () => void}).unref?.();
		// Real-share flows withdraw the placeholder through
		// this owner before publishing their ScreenShare
		// track; unregistered on cleanup success.
		unregisterPlaceholderOwner = registerAudioSharePlaceholderOwner({
			withdraw: () => withdrawPlaceholder(),
			isPresenting: () => placeholderWanted() || placeholder.publication != null,
		});
		// Connected-first kick: Master (and share) publish
		// generation starts NOW at bridge start. Waiting for
		// the first PCM frame / settings flip / timer tick
		// left a bridge that was started after Connected
		// with PCM absent unpublished and its gate episode
		// unstarted. Gate/bypass rules still apply; this
		// publishes muted only until activation proof.
		// The placeholder goes first, before any PCM gate:
		// peers see the screen-share card/black picture even
		// if bus-2 PCM never arrives.
		reconcilePlaceholder(true);
		for (const state of [masterState, shareState]) {
			if (!state.desired || state.suppressed) continue;
			publishCounters.bridgeStartPublishKicks += 1;
			void ensurePublished(state).catch((error: unknown) => {
				console.warn(`[studio] ${state.label} bridge-start publish failed; explicit no-send`, error);
			});
		}
	} catch (error) {
		await cleanup().catch(() => undefined);
		throw error;
	}

	// One sender-proof reader for both publications; the track
	// identity is the separation: Master counters can never
	// prove the direct share and share counters never prove
	// Master.
	const probeSender = async (state: BusState): Promise<StudioMasterSenderProof> => {
		const context = contextForBus(state.bus);
		const atMs = Date.now();
		const monoAtMs = performance.now();
		const content = state.meter.snapshot();
		const absent = (error: string): StudioMasterSenderProof => ({
			publicationPresent: false,
			senderPresent: false,
			publicationMuted: null,
			senderTrackState: null,
			localEgressBytesSent: null,
			localEgressPacketsSent: null,
			localEgressStatsTimestampMs: null,
			localEgressStatsAgeMs: null,
			atMs,
			monoAtMs,
			contextState: context.state,
			contextSampleRate: context.sampleRate,
			contextCurrentTimeSec: context.currentTime,
			destinationTrackState: state.created?.destination.stream.getAudioTracks()[0]?.readyState ?? null,
			destinationTrackMuted: state.created?.destination.stream.getAudioTracks()[0]?.muted ?? null,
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
		const destinationTrack = state.created.destination.stream.getAudioTracks()[0] ?? null;
		const publishPlan = resolveStudioPublishPlan(currentSettings);
		let senderEncodingMaxBitrateBps: number | null = null;
		try {
			const encoding = sender?.getParameters?.().encodings?.[0];
			if (typeof encoding?.maxBitrate === 'number' && Number.isFinite(encoding.maxBitrate)) {
				senderEncodingMaxBitrateBps = encoding.maxBitrate;
			}
		} catch {
			senderEncodingMaxBitrateBps = null;
		}
		const base: StudioMasterSenderProof = {
			publicationPresent: true,
			senderPresent: sender != null && sender.track === track,
			publicationMuted: publication.isMuted ?? null,
			senderTrackState: sender?.track?.readyState ?? null,
			localEgressBytesSent: null,
			localEgressPacketsSent: null,
			localEgressStatsTimestampMs: null,
			localEgressStatsAgeMs: null,
			atMs,
			monoAtMs,
			contextState: context.state,
			contextSampleRate: context.sampleRate,
			contextCurrentTimeSec: context.currentTime,
			// Destination identity: the destination stream must
			// still carry exactly the published track.
			destinationTrackState: destinationTrack === track ? destinationTrack.readyState : null,
			destinationTrackMuted: destinationTrack === track ? destinationTrack.muted : null,
			trackEnabled: track.enabled,
			content,
			worklet: state.worklet,
			audioEnergy: null,
			samplesDurationSec: null,
			publishPlan,
			measuredBitrateBps: null,
			negotiatedMimeType: null,
			redNegotiated: null,
			senderEncodingMaxBitrateBps,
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
			if (context.state !== 'running' && context.state !== 'closed') {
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
			// Stats age on the performance timeline (the
			// RTCStats timestamp origin), read after gather:
			// a cached report is stale local-egress evidence.
			// Context/destination are re-read after the await
			// so a suspension during gather voids this proof
			// instead of riding the pre-gather snapshot.
			const statsAgeMs =
				stats.localEgressStatsTimestampMs == null
					? null
					: Math.max(0, performance.now() - stats.localEgressStatsTimestampMs);
			const liveDestinationTrack = state.created.destination.stream.getAudioTracks()[0] ?? null;
			const measuredBitrateBps = computeMeasuredBitrateBps(state.lastSenderSample, {
				bytesSent: stats.localEgressBytesSent,
				atMs,
				monoAtMs,
			});
			if (stats.localEgressBytesSent != null) {
				state.lastSenderSample = {bytesSent: stats.localEgressBytesSent, atMs};
			}
			return {
				...base,
				...stats,
				measuredBitrateBps,
				localEgressStatsAgeMs: statsAgeMs,
				contextState: context.state,
				contextSampleRate: context.sampleRate,
				contextCurrentTimeSec: context.currentTime,
				destinationTrackState: liveDestinationTrack === track ? liveDestinationTrack.readyState : null,
				destinationTrackMuted: liveDestinationTrack === track ? liveDestinationTrack.muted : null,
				error:
					stats.localEgressBytesSent == null && stats.localEgressPacketsSent == null
						? `${state.label} sender stats carry no audio outbound-rtp local-egress counters`
						: context.state !== 'running'
							? `${state.label} AudioContext not running (${context.state})`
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
		lastMasterPcmMonoMs: () => masterState.lastPcmMonoMs,
		setSendActive(active: boolean): Promise<void> {
			return setActive(masterState, active);
		},
		probeMasterSender(): Promise<StudioMasterSenderProof> {
			return probeSender(masterState);
		},
		get publishShareDirect() {
			return shareState.desired && !shareState.suppressed;
		},
		lastShareDirectPcmMonoMs: () => shareState.lastPcmMonoMs,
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
					studioAudioShareEffectiveEnabled(next) && (next.audioShare?.outputName?.trim() ?? '') !== '';
				// Intent assigned before the flips so the
				// placeholder decision inside flipBusIntent
				// already sees the new card ownership: proof
				// block (effective off, intent on) keeps it.
				shareIntentDesignated =
					studioAudioShareIntentEnabled(next) && (next.audioShare?.outputName?.trim() ?? '') !== '';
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
				// Placeholder first on a flip-on, before the
				// proof/PCM-gated audio publish attempt: the
				// card presents even while proof is blocked
				// or bus-2 PCM is absent.
				reconcilePlaceholder(true);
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
				reconcilePlaceholder(true);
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
			masterState.created?.track.readyState !== 'ended' &&
			isStudioPublicationLiveInParticipant(participant, masterState.publication) !== false,
		shareDirectPublished: () =>
			shareState.publication != null &&
			isStudioPublicationLiveInParticipant(participant, shareState.publication) !== false,
		shareDirectVideoPublished: () => placeholderPublished(),
		masterContentCounters: () => masterState.meter.snapshot(),
		masterFedContentCounters: () => masterState.fedMeter.snapshot(),
		shareDirectFedContentCounters: () => shareState.fedMeter.snapshot(),
		shareDirectContentCounters: () => shareState.meter.snapshot(),
		masterWorkletCounters: () => (masterState.worklet == null ? null : {...masterState.worklet}),
		shareDirectWorkletCounters: () => (shareState.worklet == null ? null : {...shareState.worklet}),
		contextSampleRate: () => masterContext.sampleRate,
		contextState: () => masterContext.state,
		contextCurrentTimeSec: () => masterContext.currentTime,
		masterDestinationTrackMuted: () =>
			masterState.created?.destination.stream.getAudioTracks()[0]?.muted ?? null,
		publishCounters: () => ({
			...publishCounters,
			gateRefusalsByReason: {...publishCounters.gateRefusalsByReason},
			bus1Frames: masterState.meter.snapshot().frames,
			masterPublicationPresent:
				masterState.publication == null
					? false
					: isStudioPublicationLiveInParticipant(participant, masterState.publication),
			masterActiveDesired: masterState.activeDesired,
			shareActiveDesired: shareState.activeDesired,
			masterActivationFailuresConsecutive: masterState.activationFailuresConsecutive,
			shareActivationFailuresConsecutive: shareState.activationFailuresConsecutive,
			masterFeed: masterFeed.counters(),
			shareFeed: shareFeed.counters(),
			pcmBuses: {
				bus1: pcmBusSnapshot(1, masterState),
				bus2: pcmBusSnapshot(2, shareState),
			},
		}),
		stopEvidence: () => ({
			stopped,
			subscribed: unsubscribe != null,
			tracksSilent:
				[masterState, shareState].every(
					(state) =>
						state.created == null ||
						!state.created.track.enabled ||
						state.created.track.readyState === 'ended',
				) &&
				// Placeholder video is a published track too: an
				// orphan whose placeholder still shows is not
				// silent evidence.
				(placeholder.created == null ||
					!placeholder.created.track.enabled ||
					placeholder.created.track.readyState === 'ended'),
			contextsClosed: masterContext.state === 'closed' && shareContext.state === 'closed',
			// Current created tracks alone were insufficient:
			// a late/old publication still in the participant
			// (disabled at stop start, unpublish hung, contexts
				// still open) read as silent and a replacement
			// could double-publish beside it. Unknown
			// participant state (null) is not proof.
			publicationsEndedOrAbsent: [
				...publications,
				masterState.publication,
				shareState.publication,
				placeholder.publication,
			].every((publication) => {
				if (publication == null) return true;
				const mst = publication.track?.mediaStreamTrack ?? null;
				return mst?.readyState === 'ended' || isStudioPublicationLiveInParticipant(participant, publication) === false;
			}),
			feedsClosed: masterFeed.phase === 'closed' && shareFeed.phase === 'closed',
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
			closeMasterFeed();
			closeShareFeed();
			for (const state of [masterState, shareState]) {
				state.activeSeq += 1;
				state.activeIntentVersion += 1;
				state.activeDesired = false;
				if (state.created != null) state.created.track.enabled = false;
			}
			if (placeholder.created != null) placeholder.created.track.enabled = false;
			if (!firstMasterPcmSeen) resolveFirstMasterPcm(false);
			stopPromise = cleanup().catch((error: unknown) => {
				stopPromise = null;
				throw error;
			});
			return stopPromise;
		},
	};
}
