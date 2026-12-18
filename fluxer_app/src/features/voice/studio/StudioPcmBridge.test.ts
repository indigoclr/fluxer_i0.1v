// SPDX-License-Identifier: AGPL-3.0-or-later
import {afterEach, describe, expect, it} from 'vitest';
import {
	advanceStudioBridgeFakeTime,
	installStudioBridgeFakeTime,
	pumpStudioBridgePromise,
	restoreStudioBridgeRealTime,
	waitForPublish,
} from '../../../../test/studio-bridge-fake-time';
import {registerAudioShareSelfStreamSync} from './StudioBridgeTracks';
import {
	applyStudioMasterSendActive,
	isStudioPublicationLiveInParticipant,
	findStudioPublicationByTrack,
	evaluateStudioSenderProof,
	masterSenderProofAdvanced,
	computeMeasuredBitrateBps,
	evaluateStudioShareContextRecovery,
	parseMasterSenderStats,
	parseStudioWorkletProofStats,
	planStudioTrackPublish,
	runStudioContextRegenerationAttempt,
	shouldBypassStudioPublishGate,
	startStudioPcmBridge,
	studioActivationBlockedByAbsentPcm,
	studioActiveDesiredRecheck,
	studioAudioShareEffectiveEnabled,
	studioAudioShareIntentEnabled,
	studioPlaceholderWanted,
	STUDIO_ACTIVATION_RESTART_AFTER_FAILURES,
	STUDIO_PUBLISH_GATE_BYPASS_MS,
	studioShareDesignationKey,
	studioWorkletReportAgeMs,
	StudioCoalescedTransitionQueue,
	type StudioMasterSenderProof,
} from './StudioPcmBridge';
import {emptyStudioPcmContentCounters} from './StudioPcmContent';
import {
	STUDIO_MASTER_CONTEXT_MAX_REGENERATIONS_SINCE_HEALTHY,
	STUDIO_MASTER_CONTEXT_REGEN_MIN_INTERVAL_MS,
} from './StudioMasterSendIntegrity';

describe('planStudioTrackPublish', () => {
	it('Gate 0 never publishes Master, so the standard mic cannot double-send', () => {
		const plan = planStudioTrackPublish({}, 0);
		expect(plan.publishMaster).toBe(false);
		expect(plan.voiceSend).toBe('standard');
		expect(plan.publishShareDirect).toBe(false);
	});

	it('Gate 0 still publishes only the designated direct audio-share track', () => {
		const plan = planStudioTrackPublish(
			{audioShare: {enabled: true, destination: 'both', trackName: 'Share', outputName: 'Speakers'}},
			0,
		);
		expect(plan.publishMaster).toBe(false);
		expect(plan.voiceSend).toBe('standard');
		expect(plan.publishShareDirect).toBe(true);
		// Black placeholder video rides with the share audio:
		// peers require a ScreenShare video publication.
		expect(plan.publishShareDirectVideo).toBe(true);
		expect(plan.shareDirectName).toBe('音声共有: Speakers');
		expect(
			planStudioTrackPublish({audioShare: {enabled: true, destination: 'both', trackName: 'Share'}}, 0)
				.publishShareDirect,
		).toBe(false);
	});

	it('production Gate 1 publishes Master as the single studio send', () => {
		const plan = planStudioTrackPublish({});
		expect(plan.publishMaster).toBe(true);
		expect(plan.masterName).toBe('Master');
		expect(plan.voiceSend).toBe('master');
		expect(plan.publishShareDirect).toBe(false);
	});

	it('legacy separate/cap/fallback settings cannot split or suppress Master from Gate 1', () => {
		const plan = planStudioTrackPublish(
			{
				publishSeparateTracks: true,
				maxTracks: 1,
				trackFallback: 'none',
			},
			1,
		);
		expect(plan.publishMaster).toBe(true);
	});

	it('nothing routed to Master publishes no Master track from Gate 1', () => {
		const plan = planStudioTrackPublish({masterRouted: false}, 1);
		expect(plan.publishMaster).toBe(false);
		const shareOnly = planStudioTrackPublish(
			{
				masterRouted: false,
				audioShare: {enabled: true, destination: 'both', trackName: 'Share', outputName: 'Speakers'},
			},
			1,
		);
		expect(shareOnly.publishMaster).toBe(false);
		expect(shareOnly.publishShareDirect).toBe(true);
	});

	it('proof-blocked: audio off fail-closed, placeholder card on fail-open (intent vs effective)', () => {
		// Main sends intentEnabled=true (saved intent) with
		// enabled=false (separation proof blocked). The old
		// single enabled dropped the card + self_stream with
		// the audio.
		const blocked = {
			audioShare: {
				enabled: false,
				intentEnabled: true,
				destination: 'both' as const,
				trackName: 'Share',
				outputName: 'Speakers',
			},
		};
		const plan = planStudioTrackPublish(blocked, 1);
		expect(plan.publishShareDirect).toBe(false);
		expect(plan.audioShareToFluxer).toBe(false);
		expect(plan.publishShareDirectVideo).toBe(true);
		expect(studioAudioShareIntentEnabled(blocked)).toBe(true);
		expect(studioAudioShareEffectiveEnabled(blocked)).toBe(false);
		// Intent off never sounds/presents, even if an
		// inconsistent snapshot claims effective on.
		const intentOff = {audioShare: {...blocked.audioShare, enabled: true, intentEnabled: false}};
		expect(planStudioTrackPublish(intentOff, 1).publishShareDirect).toBe(false);
		expect(planStudioTrackPublish(intentOff, 1).publishShareDirectVideo).toBe(false);
		// Screen-share direct audio still suppresses both:
		// the real share owns the card.
		const suppressed = planStudioTrackPublish({...blocked, screenShareAudioDirect: true}, 1);
		expect(suppressed.publishShareDirect).toBe(false);
		expect(suppressed.publishShareDirectVideo).toBe(false);
		// Old main (no intent field): intent falls back to
		// effective enable, unchanged behaviour.
		const legacy = {audioShare: {enabled: true, destination: 'both' as const, trackName: 'Share', outputName: 'Speakers'}};
		expect(studioAudioShareIntentEnabled(legacy)).toBe(true);
		expect(planStudioTrackPublish(legacy, 1).publishShareDirectVideo).toBe(true);
	});

	it('screen-share direct audio live suppresses the silent audio-share track', () => {
		const plan = planStudioTrackPublish(
			{
				audioShare: {enabled: true, destination: 'both', trackName: 'Share', outputName: 'Speakers'},
				screenShareAudioDirect: true,
			},
			1,
		);
		expect(plan.publishShareDirect).toBe(false);
		expect(plan.publishShareDirectVideo).toBe(false);
		expect(plan.publishMaster).toBe(true);
	});
});

describe('studioShareDesignationKey (same name is not same output)', () => {
	const base = {
		audioShare: {
			enabled: true,
			destination: 'both' as const,
			trackName: 'Share',
			outputName: 'Speakers',
			outputId: '{a}',
			outputGroup: 'render',
			channelPairStart: 0,
		},
	};
	it('identity/group/pair changes flip the key, identical settings do not', () => {
		expect(studioShareDesignationKey(base)).toBe(studioShareDesignationKey(structuredClone(base)));
		const otherId = structuredClone(base);
		otherId.audioShare.outputId = '{b}';
		expect(studioShareDesignationKey(otherId)).not.toBe(studioShareDesignationKey(base));
		const otherPair = structuredClone(base);
		otherPair.audioShare.channelPairStart = 2;
		expect(studioShareDesignationKey(otherPair)).not.toBe(studioShareDesignationKey(base));
	});

	it('proof block/resume is not a redesignation: key follows intent, not effective', () => {
		const proven = {...base, audioShare: {...base.audioShare, intentEnabled: true}};
		const blocked = {...base, audioShare: {...base.audioShare, enabled: false, intentEnabled: true}};
		expect(studioShareDesignationKey(blocked)).toBe(studioShareDesignationKey(proven));
		const intentOff = {...base, audioShare: {...base.audioShare, enabled: false, intentEnabled: false}};
		expect(studioShareDesignationKey(intentOff)).not.toBe(studioShareDesignationKey(proven));
	});
});

describe('applyStudioMasterSendActive (publication mute/unmute failure)', () => {
	it('unmute success enables the track', async () => {
		const track = {enabled: false};
		let unmutes = 0;
		await applyStudioMasterSendActive(
			{
				track,
				publication: {
					mute: async () => undefined,
					unmute: async () => {
						unmutes += 1;
					},
				},
			},
			true,
		);
		expect(unmutes).toBe(1);
		expect(track.enabled).toBe(true);
	});

	it('unmute failure rejects and disables the track (no false Master claim)', async () => {
		const track = {enabled: false};
		await expect(
			applyStudioMasterSendActive(
				{
					track,
					publication: {
						mute: async () => undefined,
						unmute: async () => {
							throw new Error('unmute rejected');
						},
					},
				},
				true,
			),
		).rejects.toThrow('unmute rejected');
		expect(track.enabled).toBe(false);
	});

	it('missing Master publication rejects activation instead of silently claiming send', async () => {
		const track = {enabled: false};
		await expect(applyStudioMasterSendActive({track, publication: null}, true)).rejects.toThrow(
			'Master publication missing',
		);
		expect(track.enabled).toBe(false);
		// Deactivation with nothing published is a no-op.
		await expect(applyStudioMasterSendActive({track, publication: null}, false)).resolves.toBeUndefined();
	});

	it('mute failure rejects but the track is already disabled (silence holds)', async () => {
		const track = {enabled: true};
		await expect(
			applyStudioMasterSendActive(
				{
					track,
					publication: {
						mute: async () => {
							throw new Error('mute rejected');
						},
						unmute: async () => undefined,
					},
				},
				false,
			),
		).rejects.toThrow('mute rejected');
		expect(track.enabled).toBe(false);
	});

	it('a superseded late unmute success does not leave the track enabled', async () => {
		const track = {enabled: true};
		await applyStudioMasterSendActive(
			{track, publication: {mute: async () => undefined, unmute: async () => undefined}},
			true,
			() => false,
		);
		expect(track.enabled).toBe(false);
	});

	it('a superseded unmute failure does not disable a newer activation', async () => {
		const track = {enabled: true};
		await expect(
			applyStudioMasterSendActive(
				{
					track,
					publication: {
						mute: async () => undefined,
						unmute: async () => {
							throw new Error('stale unmute rejected');
						},
					},
				},
				true,
				() => false,
			),
		).rejects.toThrow('stale unmute rejected');
		expect(track.enabled).toBe(true);
	});
});

describe('applyStudioMasterSendActive ordering (A-1 unmuted window)', () => {
	it('activation never enables the track before the unmute lands', async () => {
		const track = {enabled: false};
		let enabledDuringUnmute: boolean | null = null;
		await applyStudioMasterSendActive(
			{
				track,
				publication: {
					mute: async () => undefined,
					unmute: async () => {
						enabledDuringUnmute = track.enabled;
					},
				},
			},
			true,
		);
		expect(enabledDuringUnmute).toBe(false);
		expect(track.enabled).toBe(true);
	});
});

describe('LiveKit Master sender proof', () => {
	const content = (seq: number) => ({
		...emptyStudioPcmContentCounters(),
		frames: seq,
		samplesPerChannel: seq * 960,
		silentFrames: 0,
		nonSilentFrames: seq,
		audibleFrames: seq,
		lastAudibleFrameAtMs: seq * 20,
		peakBuckets: [0, 0, seq, 0, 0],
		recentPeak: 0.5,
		consecutiveInvalidRateWindows: 0,
		seqGaps: 0,
		seqDuplicates: 0,
		seqResets: 0,
		lastNonSilentFrameAtMs: seq * 20,
		nonFiniteSamples: 0,
		peak: 0.5,
		lastFrameAtMs: seq * 20,
		maxGapMs: 5,
		gapsOver50Ms: 0,
		lastGapMs: 5,
		invalidJitterGaps: 0,
		jitterValid: true as boolean | null,
		measuredRateHz: 48000,
		rateWindows: 1,
		invalidRateWindows: 0,
		rateValid: true as boolean | null,
		windowCompletedAtMs: seq * 20,
	});
	const worklet = (seq: number) => ({
		processFrames: seq * 960,
		drawnFrames: seq * 960,
		drawnNonSilentFrames: seq * 960,
		drawnAudibleFrames: seq * 960,
		drawnPeak: 0.5,
		renderedFrames: seq * 960,
		renderedNonSilentFrames: seq * 960,
		renderedAudibleFrames: seq * 960,
		renderedPeak: 0.5,
		renderedPeakSinceReport: 0.5,
		underrunFrames: 0,
		lastReportAtMs: seq * 20,
	});
	const proof = (over: Partial<StudioMasterSenderProof> = {}): StudioMasterSenderProof => ({
		publicationPresent: true,
		senderPresent: true,
		publicationMuted: false,
		senderTrackState: 'live',
		localEgressBytesSent: 1000,
		localEgressPacketsSent: 10,
		localEgressStatsTimestampMs: 1000,
		localEgressStatsAgeMs: 0,
		atMs: 1,
		contextState: 'running',
		contextSampleRate: 48000,
		contextCurrentTimeSec: 1,
		destinationTrackState: 'live',
		destinationTrackMuted: false,
		trackEnabled: true,
		content: content(1),
		worklet: worklet(1),
		audioEnergy: null,
		samplesDurationSec: null,
		error: null,
		...over,
	});
	const advanced = (over: Partial<StudioMasterSenderProof> = {}) =>
		proof({
			localEgressBytesSent: 2000,
			localEgressPacketsSent: 20,
			localEgressStatsTimestampMs: 1040,
			atMs: 40,
			contextCurrentTimeSec: 1.04,
			content: content(2),
			worklet: worklet(2),
			...over,
		});

	it('parses audio outbound-rtp counters and ignores other reports', () => {
		const entries = [
			{type: 'outbound-rtp', kind: 'audio', bytesSent: 500, packetsSent: 5, timestamp: 1234},
			{type: 'outbound-rtp', kind: 'video', bytesSent: 9999, packetsSent: 99},
			{type: 'inbound-rtp', kind: 'audio', bytesSent: 777, packetsSent: 7},
			{type: 'candidate-pair', bytesSent: 123},
			{
				type: 'media-source',
				kind: 'audio',
				totalAudioEnergy: 0.25,
				totalSamplesDuration: 12.5,
			},
			{type: 'media-source', kind: 'video', totalAudioEnergy: 99},
		];
		// RTCStats bytesSent is renamed local egress: it is
		// not an SFU ack / peer receipt.
		expect(parseMasterSenderStats({forEach: (cb) => entries.forEach(cb)})).toEqual({
			localEgressBytesSent: 500,
			localEgressPacketsSent: 5,
			localEgressStatsTimestampMs: 1234,
			audioEnergy: 0.25,
			samplesDurationSec: 12.5,
			channelCount: null,
			negotiatedMimeType: null,
			redNegotiated: null,
		});
		expect(parseMasterSenderStats({forEach: () => undefined})).toEqual({
			localEgressBytesSent: null,
			localEgressPacketsSent: null,
			localEgressStatsTimestampMs: null,
			audioEnergy: null,
			samplesDurationSec: null,
			channelCount: null,
			negotiatedMimeType: null,
			redNegotiated: null,
		});
		expect(parseMasterSenderStats(null)).toEqual({
			localEgressBytesSent: null,
			localEgressPacketsSent: null,
			localEgressStatsTimestampMs: null,
			audioEnergy: null,
			samplesDurationSec: null,
			channelCount: null,
			negotiatedMimeType: null,
			redNegotiated: null,
		});
	});

	it('0-byte / unchanged counters never prove sending', () => {
		expect(
			masterSenderProofAdvanced(proof({localEgressBytesSent: 0, localEgressPacketsSent: 0}), proof({localEgressBytesSent: 0, localEgressPacketsSent: 0})),
		).toBe(false);
		expect(masterSenderProofAdvanced(proof(), proof())).toBe(false);
		expect(masterSenderProofAdvanced(null, proof({localEgressBytesSent: 99999}))).toBe(false);
	});

	it('increased local-egress bytes or packets with live unmuted sender/destination and advancing rendered content proves sending', () => {
		expect(masterSenderProofAdvanced(proof(), advanced({localEgressBytesSent: 1001}))).toBe(true);
		expect(masterSenderProofAdvanced(proof(), advanced({localEgressBytesSent: 1000, localEgressPacketsSent: 11}))).toBe(true);
	});

	it('sender counters without content proof never prove sending', () => {
		// Bytes advance, PCM content does not (dead feed /
		// starved ring emitting DTX-off silence packets).
		expect(masterSenderProofAdvanced(proof(), proof({localEgressBytesSent: 99999}))).toBe(false);
		expect(masterSenderProofAdvanced(proof(), advanced({content: null}))).toBe(false);
		// Wrong-rate content, non-finite samples, disabled
		// track, suspended or wrong-rate context all void it.
		expect(masterSenderProofAdvanced(proof(), advanced({content: {...content(2), rateValid: false}}))).toBe(false);
		expect(masterSenderProofAdvanced(proof(), advanced({content: {...content(2), nonFiniteSamples: 3}}))).toBe(false);
		expect(masterSenderProofAdvanced(proof(), advanced({trackEnabled: false}))).toBe(false);
		expect(masterSenderProofAdvanced(proof(), advanced({contextState: 'suspended'}))).toBe(false);
		expect(masterSenderProofAdvanced(proof(), advanced({contextSampleRate: 44100}))).toBe(false);
		expect(masterSenderProofAdvanced(proof(), advanced({contextSampleRate: null}))).toBe(false);
	});

	it('missing sender, muted publication, or ended track never proves sending', () => {
		expect(masterSenderProofAdvanced(proof(), advanced({senderPresent: false}))).toBe(false);
		expect(masterSenderProofAdvanced(proof(), advanced({publicationMuted: true}))).toBe(false);
		expect(masterSenderProofAdvanced(proof(), advanced({publicationMuted: null}))).toBe(false);
		expect(masterSenderProofAdvanced(proof(), advanced({senderTrackState: 'ended'}))).toBe(false);
		expect(masterSenderProofAdvanced(proof(), proof({localEgressBytesSent: null, localEgressPacketsSent: null}))).toBe(false);
	});

	it('a proof error voids increasing counters (suspended context emits DTX-off silence)', () => {
		expect(masterSenderProofAdvanced(proof(), advanced({error: 'Master AudioContext not running (suspended)'}))).toBe(
			false,
		);
	});

	it('quiet-but-live proves liveness; audible proof is separate; undrawn/unmeasured fail by name', () => {
		const silentContent = {...content(2), nonSilentFrames: 1, audibleFrames: 1, silentFrames: 1};
		// All-silence PCM drawn as silence with advancing
		// counters is a live quiet path, not a dead send.
		expect(
			evaluateStudioSenderProof(
				proof(),
				advanced({
					content: silentContent,
					worklet: {...worklet(2), drawnNonSilentFrames: 960, drawnAudibleFrames: 960},
				}),
			),
		).toEqual({advanced: true, reason: 'sender-proven'});
		// Audible proof explicitly required: silence fails by name.
		expect(
			evaluateStudioSenderProof(proof(), advanced({content: silentContent}), {requireAudible: true}),
		).toEqual({
			advanced: false,
			reason: 'content-silent',
		});
		// Residue-only PCM (non-silent advances, audible does
		// not) names itself under requireAudible, and a
		// worklet report without drawnAudibleFrames never
		// falls back to drawn non-silence as audible proof.
		const residueContent = {...content(2), audibleFrames: 1};
		expect(
			evaluateStudioSenderProof(proof(), advanced({content: residueContent}), {requireAudible: true}),
		).toEqual({advanced: false, reason: 'content-residue-silent'});
		const noDrawnAudible = {...worklet(2)};
		delete noDrawnAudible.drawnAudibleFrames;
		expect(evaluateStudioSenderProof(proof(), advanced({worklet: noDrawnAudible}))).toEqual({
			advanced: false,
			reason: 'worklet-content-silent',
		});
		expect(evaluateStudioSenderProof(proof(), advanced({worklet: worklet(1)}))).toEqual({
			advanced: false,
			reason: 'worklet-not-drawing',
		});
		expect(evaluateStudioSenderProof(proof(), advanced({worklet: null}))).toEqual({
			advanced: false,
			reason: 'worklet-not-drawing',
		});
		expect(evaluateStudioSenderProof(proof(), advanced({worklet: {...worklet(2), drawnNonSilentFrames: 960, drawnAudibleFrames: 960}}))).toEqual(
			{advanced: false, reason: 'worklet-content-silent'},
		);
		expect(evaluateStudioSenderProof(proof(), advanced({content: {...content(2), rateValid: null}}))).toEqual({
			advanced: false,
			reason: 'pcm-rate-unmeasured',
		});
		expect(evaluateStudioSenderProof(proof(), advanced({content: {...content(2), jitterValid: null}}))).toEqual({
			advanced: false,
			reason: 'pcm-jitter-unmeasured',
		});
		expect(evaluateStudioSenderProof(proof(), advanced({content: {...content(2), jitterValid: false}}))).toEqual({
			advanced: false,
			reason: 'pcm-jitter-invalid',
		});
		// Master reachability: drawn+bytes+content prove
		// arrival despite jitter (quality evidence only).
		expect(
			evaluateStudioSenderProof(proof(), advanced({content: {...content(2), jitterValid: false}}), {
				allowJitterInvalid: true,
			}),
		).toEqual({advanced: true, reason: 'sender-proven'});
		expect(
			evaluateStudioSenderProof(proof(), advanced({content: {...content(2), jitterValid: null}}), {
				allowJitterInvalid: true,
			}),
		).toEqual({advanced: true, reason: 'sender-proven'});
		// Rate invalid still fails even with jitter allowed.
		expect(
			evaluateStudioSenderProof(proof(), advanced({content: {...content(2), rateValid: false}}), {
				allowJitterInvalid: true,
			}),
		).toEqual({advanced: false, reason: 'pcm-rate-invalid'});
	});

	it('rendered/destination/clock hops fail by name (drawn alone is not audible)', () => {
		// Drawn advances, rendered output does not.
		expect(
			evaluateStudioSenderProof(
				proof(),
				advanced({worklet: {...worklet(2), renderedFrames: 960, renderedAudibleFrames: 1920}}),
			),
		).toEqual({advanced: false, reason: 'worklet-not-rendering'});
		// Drawn non-silence renders below audible level.
		expect(
			evaluateStudioSenderProof(
				proof(),
				advanced({worklet: {...worklet(2), renderedAudibleFrames: 960, renderedPeak: 0.00001}}),
			),
		).toEqual({advanced: false, reason: 'worklet-rendered-silent'});
		// Destination muted/ended or unknown: rendered frames
		// never reach the sender track.
		expect(evaluateStudioSenderProof(proof(), advanced({destinationTrackMuted: true}))).toEqual({
			advanced: false,
			reason: 'destination-track-muted',
		});
		expect(evaluateStudioSenderProof(proof(), advanced({destinationTrackMuted: null}))).toEqual({
			advanced: false,
			reason: 'destination-track-muted',
		});
		expect(evaluateStudioSenderProof(proof(), advanced({destinationTrackState: 'ended'}))).toEqual({
			advanced: false,
			reason: 'destination-track-ended',
		});
		// Running state string, frozen render clock.
		expect(evaluateStudioSenderProof(proof(), advanced({contextCurrentTimeSec: 1}))).toEqual({
			advanced: false,
			reason: 'context-clock-stalled',
		});
		expect(evaluateStudioSenderProof(proof(), advanced({contextCurrentTimeSec: null}))).toEqual({
			advanced: false,
			reason: 'context-clock-stalled',
		});
	});

	it('counter resets and stale stats re-baseline instead of stalling forever', () => {
		// Sender replacement: local-egress counters restart
		// below the baseline and can never cross it again.
		expect(
			evaluateStudioSenderProof(
				proof(),
				advanced({localEgressBytesSent: 10, localEgressPacketsSent: 1}),
			),
		).toEqual({advanced: false, reason: 'sender-counters-reset', rebaseline: true});
		// Fresh worklet after bus restart.
		expect(
			evaluateStudioSenderProof(
				proof(),
				advanced({
					worklet: {
						...worklet(2),
						processFrames: 100,
						drawnFrames: 100,
						renderedFrames: 100,
					},
				}),
			),
		).toEqual({advanced: false, reason: 'worklet-counters-reset', rebaseline: true});
		// Cached/replayed stats report: timestamp did not
		// advance, or the report is already aged at read.
		expect(evaluateStudioSenderProof(proof(), advanced({localEgressStatsTimestampMs: 1000}))).toEqual({
			advanced: false,
			reason: 'sender-stats-stale',
			rebaseline: true,
		});
		expect(evaluateStudioSenderProof(proof(), advanced({localEgressStatsAgeMs: 5000}))).toEqual({
			advanced: false,
			reason: 'sender-stats-stale',
			rebaseline: true,
		});
		expect(evaluateStudioSenderProof(proof(), advanced({localEgressStatsAgeMs: null}))).toEqual({
			advanced: false,
			reason: 'sender-stats-stale',
			rebaseline: true,
		});
		// Recovery: re-baselined to the reset proof, the next
		// advance proves again.
		const reset = advanced({localEgressBytesSent: 10, localEgressPacketsSent: 1});
		expect(
			masterSenderProofAdvanced(reset, {
				...reset,
				localEgressBytesSent: 110,
				localEgressPacketsSent: 2,
				localEgressStatsTimestampMs: 1080,
				atMs: 80,
				contextCurrentTimeSec: 1.08,
				content: content(3),
				worklet: worklet(3),
			}),
		).toBe(true);
	});

	it('parses worklet proof stats; malformed is unknown, not zero proof', () => {
		expect(
			parseStudioWorkletProofStats(
				{
					type: 'studio-latency-stats',
					processFrames: 4800,
					drawnFrames: 4700,
					drawnNonSilentFrames: 4600,
					renderedFrames: 4800,
					renderedNonSilentFrames: 4650,
					renderedAudibleFrames: 4600,
					renderedPeak: 0.5,
					renderedPeakSinceReport: 0.25,
					underrunFrames: 100,
				},
				1234,
				567,
			),
		).toEqual({
			processFrames: 4800,
			drawnFrames: 4700,
			drawnNonSilentFrames: 4600,
			renderedFrames: 4800,
			renderedNonSilentFrames: 4650,
			renderedAudibleFrames: 4600,
			renderedPeak: 0.5,
			renderedPeakSinceReport: 0.25,
			underrunFrames: 100,
			lastReportAtMs: 1234,
			lastReportMonoMs: 567,
			gateEpoch: null,
		});
		// Missing rendered counters = unknown, never zero proof.
		expect(
			parseStudioWorkletProofStats(
				{
					type: 'studio-latency-stats',
					processFrames: 4800,
					drawnFrames: 4700,
					drawnNonSilentFrames: 4600,
					underrunFrames: 100,
				},
				1234,
			),
		).toBeNull();
		expect(parseStudioWorkletProofStats({type: 'studio-latency-stats'})).toBeNull();
		expect(parseStudioWorkletProofStats(null)).toBeNull();
	});

	it('stats energy/duration/channelCount: absent proves nothing, conclusive negatives fail by name', () => {
		// Channel count parsed from audio stats when reported;
		// the minimum wins (a mono hop anywhere is mono).
		const entries = [
			{type: 'outbound-rtp', kind: 'audio', bytesSent: 1, packetsSent: 1, timestamp: 1, channelCount: 2},
			{type: 'media-source', kind: 'audio', totalAudioEnergy: 1, totalSamplesDuration: 2, channelCount: 1},
			{type: 'media-source', kind: 'video', channelCount: 8},
		];
		expect(parseMasterSenderStats({forEach: (cb) => entries.forEach(cb)}).channelCount).toBe(1);
		// Reported mono fails even with every counter advancing.
		expect(evaluateStudioSenderProof(proof(), advanced({channelCount: 1}))).toEqual({
			advanced: false,
			reason: 'sender-channel-count-invalid',
		});
		expect(evaluateStudioSenderProof(proof(), advanced({channelCount: 2})).advanced).toBe(true);
		const later = (over: Partial<StudioMasterSenderProof>) =>
			advanced({atMs: 2000, worklet: {...worklet(2), lastReportAtMs: 2000}, ...over});
		// Duration frozen across a full second of claimed sending.
		expect(
			evaluateStudioSenderProof(
				proof({samplesDurationSec: 10, audioEnergy: 1}),
				later({samplesDurationSec: 10, audioEnergy: 2}),
			),
		).toEqual({advanced: false, reason: 'sender-duration-stalled'});
		// Zero energy advance across a second of required-audible.
		expect(
			evaluateStudioSenderProof(
				proof({samplesDurationSec: 10, audioEnergy: 1}),
				later({samplesDurationSec: 11, audioEnergy: 1}),
				{requireAudible: true},
			),
		).toEqual({advanced: false, reason: 'sender-energy-silent'});
		// Same frozen energy without audible requirement is a
		// quiet-but-live path, and short windows are granularity.
		expect(
			evaluateStudioSenderProof(
				proof({samplesDurationSec: 10, audioEnergy: 1}),
				later({samplesDurationSec: 11, audioEnergy: 1}),
			).advanced,
		).toBe(true);
		expect(
			evaluateStudioSenderProof(
				proof({samplesDurationSec: 10, audioEnergy: 1}),
				advanced({samplesDurationSec: 10, audioEnergy: 1}),
				{requireAudible: true},
			).advanced,
		).toBe(true);
		// Decreases are a stats epoch reset: re-baseline, not stall.
		expect(
			evaluateStudioSenderProof(
				proof({samplesDurationSec: 10, audioEnergy: 5}),
				later({samplesDurationSec: 1, audioEnergy: 0.1}),
			),
		).toEqual({advanced: false, reason: 'sender-energy-reset', rebaseline: true});
	});
});

describe('StudioCoalescedTransitionQueue (send-active latest intent)', () => {
	it('churn behind a hung transition coalesces to running + latest only', async () => {
		const queue = new StudioCoalescedTransitionQueue();
		const runs: Array<number> = [];
		let release: () => void = () => undefined;
		const first = queue.enqueue(async () => {
			runs.push(0);
			await new Promise<void>((resolve) => {
				release = resolve;
			});
		});
		const waiters: Array<Promise<void>> = [];
		for (let i = 1; i <= 20; i += 1) {
			waiters.push(
				queue.enqueue(async () => {
					runs.push(i);
				}),
			);
		}
		expect(queue.coalesced).toBe(19);
		release();
		await first;
		await Promise.all(waiters);
		// Stale transitions never replay: only the hung
		// first and the latest intent ran.
		expect(runs).toEqual([0, 20]);
	});

	it('a hung transition is abandoned at its deadline and the latest intent still runs', async () => {
		const queue = new StudioCoalescedTransitionQueue(20);
		const runs: Array<string> = [];
		const hung = queue.enqueue(async () => {
			runs.push('hung');
			await new Promise<void>(() => undefined);
		});
		const latest = queue.enqueue(async () => {
			runs.push('latest');
		});
		await expect(hung).rejects.toThrow('timed out');
		await latest;
		expect(runs).toEqual(['hung', 'latest']);
		expect(queue.timeouts).toBe(1);
	});
});

describe('isStudioPublicationLiveInParticipant (stale publication verification)', () => {
	it('present by identity or sid is live; absent is stale; unreadable is unknown', () => {
		const publication = {trackSid: 'TR_master'};
		const participant = {trackPublications: new Map([['TR_master', publication]])};
		expect(isStudioPublicationLiveInParticipant(participant, publication)).toBe(true);
		// Same sid under a replaced publication object is still live.
		expect(
			isStudioPublicationLiveInParticipant(participant, {trackSid: 'TR_master'}),
		).toBe(true);
		// Externally unpublished: stale, must clear + republish.
		expect(
			isStudioPublicationLiveInParticipant({trackPublications: new Map()}, publication),
		).toBe(false);
		expect(
			isStudioPublicationLiveInParticipant(
				{trackPublications: new Map([['TR_other', {trackSid: 'TR_other'}]])},
				publication,
			),
		).toBe(false);
		// No readable map: unknown, never churn on absent evidence.
		expect(isStudioPublicationLiveInParticipant(null, publication)).toBeNull();
		expect(isStudioPublicationLiveInParticipant({}, publication)).toBeNull();
		expect(isStudioPublicationLiveInParticipant(participant, null)).toBe(false);
	});
});

describe('findStudioPublicationByTrack (signal-restart adopt)', () => {
	it('adopts republished publication with same MST, new sid', () => {
		const mst = {};
		const adopted = {trackSid: 'TR_new', track: {mediaStreamTrack: mst}};
		const participant = {trackPublications: new Map([['a', adopted]])};
		expect(findStudioPublicationByTrack(participant, mst)).toBe(adopted);
		expect(findStudioPublicationByTrack(participant, {})).toBeNull();
	});
});
describe('shouldBypassStudioPublishGate (sustained refusal, fresh PCM)', () => {
	const base = {
		reason: 'pcm-jitter-invalid' as const,
		desired: true,
		suppressed: false,
		pcmAgeMs: 5,
		refusedForMs: STUDIO_PUBLISH_GATE_BYPASS_MS,
	};
	it('bypasses only after the sustained interval with fresh PCM', () => {
		expect(shouldBypassStudioPublishGate(base)).toBe(true);
		expect(
			shouldBypassStudioPublishGate({...base, refusedForMs: STUDIO_PUBLISH_GATE_BYPASS_MS - 1}),
		).toBe(false);
		for (const reason of [
			'pcm-proof-stale',
			'pcm-rate-unmeasured',
			'pcm-rate-invalid',
			'pcm-jitter-unmeasured',
			'context-not-running',
			'context-sample-rate-mismatch',
		] as const) {
			expect(shouldBypassStudioPublishGate({...base, reason})).toBe(true);
		}
	});
	it('M1: Master sustained PCM absence publishes muted for existence; share does not', () => {
		for (const reason of ['pcm-not-proven', 'pcm-stale'] as const) {
			expect(
				shouldBypassStudioPublishGate({...base, reason, bus: 1, pcmAgeMs: null}),
			).toBe(true);
			expect(
				shouldBypassStudioPublishGate({...base, reason, bus: 2, pcmAgeMs: null}),
			).toBe(false);
			expect(
				shouldBypassStudioPublishGate({
					...base,
					reason,
					bus: 1,
					pcmAgeMs: null,
					refusedForMs: STUDIO_PUBLISH_GATE_BYPASS_MS - 1,
				}),
			).toBe(false);
		}
	});
	it('M1 gate order: proof-stale with PCM absent/stale bypasses for Master only', () => {
		// evaluateStudioPublishGate returns pcm-proof-stale
		// before pcm-not-proven/pcm-stale for the whole
		// pre-PCM episode; that arm must reach M1.
		for (const pcmAgeMs of [null, 10_000]) {
			expect(
				shouldBypassStudioPublishGate({...base, reason: 'pcm-proof-stale', bus: 1, pcmAgeMs}),
			).toBe(true);
			expect(
				shouldBypassStudioPublishGate({...base, reason: 'pcm-proof-stale', bus: 2, pcmAgeMs}),
			).toBe(false);
		}
		// Intent/suppression still never bypass, even for M1.
		expect(
			shouldBypassStudioPublishGate({
				...base,
				reason: 'pcm-proof-stale',
				bus: 1,
				pcmAgeMs: null,
				desired: false,
			}),
		).toBe(false);
		expect(
			shouldBypassStudioPublishGate({
				...base,
				reason: 'pcm-proof-stale',
				bus: 1,
				pcmAgeMs: null,
				suppressed: true,
			}),
		).toBe(false);
		// Sustained interval still required.
		expect(
			shouldBypassStudioPublishGate({
				...base,
				reason: 'pcm-proof-stale',
				bus: 1,
				pcmAgeMs: null,
				refusedForMs: STUDIO_PUBLISH_GATE_BYPASS_MS - 1,
			}),
		).toBe(false);
	});
	it('never bypasses intent, suppression, or absent/stale PCM', () => {
		expect(shouldBypassStudioPublishGate({...base, desired: false})).toBe(false);
		expect(shouldBypassStudioPublishGate({...base, suppressed: true})).toBe(false);
		expect(shouldBypassStudioPublishGate({...base, pcmAgeMs: null})).toBe(false);
		expect(shouldBypassStudioPublishGate({...base, pcmAgeMs: 10_000})).toBe(false);
		for (const reason of ['not-desired', 'suppressed', 'pcm-not-proven', 'pcm-stale'] as const) {
			expect(shouldBypassStudioPublishGate({...base, reason})).toBe(false);
		}
	});
});

describe('studioActivationBlockedByAbsentPcm (M1 existence is not activation)', () => {
	it('blocks unmute only while PCM absent/stale, not on fresh-PCM refusals', () => {
		for (const reason of ['pcm-not-proven', 'pcm-stale', 'pcm-proof-stale'] as const) {
			expect(studioActivationBlockedByAbsentPcm(reason, null)).toBe(true);
			expect(studioActivationBlockedByAbsentPcm(reason, 10_000)).toBe(true);
			expect(studioActivationBlockedByAbsentPcm(reason, 5)).toBe(false);
		}
		expect(studioActivationBlockedByAbsentPcm('pcm-jitter-invalid', null)).toBe(false);
		expect(studioActivationBlockedByAbsentPcm('publish-allowed', null)).toBe(false);
	});
});

describe('studioActiveDesiredRecheck (desired-vs-actual drift)', () => {
	const live = {
		activeDesired: true,
		desired: true,
		suppressed: false,
		publicationPresent: true,
		publicationMuted: false,
		trackEnabled: true,
		consecutiveActivationFailures: 0,
	};
	it('matched desired/actual needs no correction', () => {
		expect(studioActiveDesiredRecheck(live)).toBe('none');
		expect(
			studioActiveDesiredRecheck({...live, activeDesired: false, publicationMuted: true, trackEnabled: false}),
		).toBe('none');
		expect(
			studioActiveDesiredRecheck({...live, activeDesired: false, publicationPresent: false, publicationMuted: null, trackEnabled: null}),
		).toBe('none');
	});
	it('placeholder wanted from designation alone, before PCM/unmute', () => {
		// No PCM/publication/active fields exist in this
		// decision: designated+enabled presents the card first.
		expect(studioPlaceholderWanted({stopped: false, desired: true, suppressed: false})).toBe(true);
		expect(studioPlaceholderWanted({stopped: false, desired: false, suppressed: false})).toBe(false);
		expect(studioPlaceholderWanted({stopped: false, desired: true, suppressed: true})).toBe(false);
		expect(studioPlaceholderWanted({stopped: true, desired: true, suppressed: false})).toBe(false);
	});
	it('desired-active drift reactivates: missing/muted/disabled (not placeholder)', () => {
		expect(studioActiveDesiredRecheck({...live, publicationPresent: false, publicationMuted: null})).toBe('activate');
		expect(studioActiveDesiredRecheck({...live, publicationMuted: true})).toBe('activate');
		expect(studioActiveDesiredRecheck({...live, trackEnabled: false})).toBe('activate');
		// 04: missing card retries alone, never re-activates audio.
		expect(studioActiveDesiredRecheck({...live, placeholderMissing: true})).toBe('none');
	});
	it('constant activation failure escalates to bus restart, not another same unmute', () => {
		expect(
			studioActiveDesiredRecheck({
				...live,
				publicationMuted: true,
				consecutiveActivationFailures: STUDIO_ACTIVATION_RESTART_AFTER_FAILURES,
			}),
		).toBe('restart-bus');
		expect(
			studioActiveDesiredRecheck({
				...live,
				publicationMuted: true,
				consecutiveActivationFailures: STUDIO_ACTIVATION_RESTART_AFTER_FAILURES - 1,
			}),
		).toBe('activate');
	});
	it('live track behind deactivation/suppression is deactivated', () => {
		expect(studioActiveDesiredRecheck({...live, activeDesired: false})).toBe('deactivate');
		expect(studioActiveDesiredRecheck({...live, suppressed: true})).toBe('deactivate');
		expect(studioActiveDesiredRecheck({...live, desired: false, publicationMuted: true})).toBe('deactivate');
	});
});


describe('A-7 sender diagnostics: measured bitrate + negotiated RED', () => {
	it('measured bitrate is bytes delta over time delta; resets are null', () => {
		expect(computeMeasuredBitrateBps({bytesSent: 1000, atMs: 0}, {bytesSent: 13000, atMs: 1000})).toBe(96000);
		expect(computeMeasuredBitrateBps(null, {bytesSent: 13000, atMs: 1000})).toBeNull();
		expect(computeMeasuredBitrateBps({bytesSent: 13000, atMs: 1000}, {bytesSent: 100, atMs: 2000})).toBeNull();
		expect(computeMeasuredBitrateBps({bytesSent: 1000, atMs: 1000}, {bytesSent: 2000, atMs: 1000})).toBeNull();
	});

	it('mimeType audio/red is RED really negotiated; audio/opus is not', () => {
		const red = parseMasterSenderStats({
			forEach: (cb) =>
				[
					{type: 'outbound-rtp', kind: 'audio', mimeType: 'audio/opus', bytesSent: 10, packetsSent: 1},
					{type: 'outbound-rtp', kind: 'audio', mimeType: 'audio/red', bytesSent: 10, packetsSent: 1},
				].forEach(cb),
		});
		expect(red.negotiatedMimeType).toBe('audio/red');
		expect(red.redNegotiated).toBe(true);
		const opus = parseMasterSenderStats({
			forEach: (cb) =>
				[{type: 'outbound-rtp', kind: 'audio', mimeType: 'audio/opus', bytesSent: 10, packetsSent: 1}].forEach(cb),
		});
		expect(opus.redNegotiated).toBe(false);
	});
});

describe('evaluateStudioShareContextRecovery (bus-2 context health, mirrors Master)', () => {
	const base = {
		state: 'running',
		sampleRate: 48000,
		everRan: true,
		nonRunningForMs: 0,
		clockStalledForMs: 0,
		rateRegenerations: 0,
		nowMs: 100_000,
		lastRegenAtMs: 0,
	};
	it('healthy running share context needs no recovery', () => {
		expect(evaluateStudioShareContextRecovery(base)).toEqual({action: 'none', reason: 'ok'});
		expect(evaluateStudioShareContextRecovery({...base, clockStalledForMs: 999})).toEqual({
			action: 'none',
			reason: 'ok',
		});
	});
	it('closed, clock-frozen, and grace-expired suspended/interrupted regenerate', () => {
		expect(evaluateStudioShareContextRecovery({...base, state: 'closed'})).toEqual({
			action: 'regenerate',
			reason: 'regenerate-closed',
		});
		expect(evaluateStudioShareContextRecovery({...base, clockStalledForMs: 1000})).toEqual({
			action: 'regenerate',
			reason: 'regenerate-clock-stalled',
		});
		expect(
			evaluateStudioShareContextRecovery({...base, state: 'suspended', nonRunningForMs: 1500}),
		).toEqual({action: 'regenerate', reason: 'regenerate-suspended'});
		expect(
			evaluateStudioShareContextRecovery({...base, state: 'interrupted', nonRunningForMs: 1500}),
		).toEqual({action: 'regenerate', reason: 'regenerate-interrupted'});
	});
	it('never-ran suspended (autoplay) and in-grace suspension only resume, never regenerate', () => {
		expect(
			evaluateStudioShareContextRecovery({
				...base,
				state: 'suspended',
				everRan: false,
				nonRunningForMs: 60_000,
			}),
		).toEqual({action: 'resume', reason: 'resume'});
		expect(
			evaluateStudioShareContextRecovery({...base, state: 'suspended', nonRunningForMs: 100}),
		).toEqual({action: 'resume', reason: 'resume'});
	});
	it('wrong rate: one regeneration, then explicit no-send (never wrong pitch)', () => {
		expect(evaluateStudioShareContextRecovery({...base, sampleRate: 44100})).toEqual({
			action: 'regenerate',
			reason: 'regenerate-rate',
		});
		expect(
			evaluateStudioShareContextRecovery({...base, sampleRate: 44100, rateRegenerations: 1}),
		).toEqual({action: 'no-send-rate', reason: 'no-send-rate'});
	});
	it('regeneration is bounded by the minimum interval, then allowed again', () => {
		const lastRegenAtMs = base.nowMs - STUDIO_MASTER_CONTEXT_REGEN_MIN_INTERVAL_MS + 1;
		expect(
			evaluateStudioShareContextRecovery({...base, state: 'closed', lastRegenAtMs}),
		).toEqual({action: 'wait-min-interval', reason: 'regenerate-closed'});
		expect(
			evaluateStudioShareContextRecovery({
				...base,
				state: 'closed',
				lastRegenAtMs: base.nowMs - STUDIO_MASTER_CONTEXT_REGEN_MIN_INTERVAL_MS,
			}),
		).toEqual({action: 'regenerate', reason: 'regenerate-closed'});
	});
});

describe('runStudioContextRegenerationAttempt (A-3 exception accounting)', () => {
	it('exceptions during regeneration count toward the finite limit and end in named no-send', async () => {
		// Mirror the bridge accounting: begin() is the finite
		// cap bookkeeping, failed() is the failure count +
		// named no-send reason. Every attempt throws (sync
		// constructor throw, async unpublish/republish
		// rejection): none may escape as an unhandled
		// rejection, skip the cap, or skip the named reason.
		let regenerationsSinceHealthy = 0;
		let regenFailures = 0;
		let lastFailureReason: string | null = null;
		const begin = (): void => {
			regenerationsSinceHealthy += 1;
		};
		const failed = (): void => {
			regenFailures += 1;
			lastFailureReason = 'Master-context-regeneration-failed';
		};
		const throwingAttempts: Array<() => Promise<void>> = [
			() => {
				throw new Error('new AudioContext failed');
			},
			async () => {
				throw new Error('unpublish rejected');
			},
			async () => {
				throw new Error('reconcilePlaceholder failed');
			},
		];
		for (const attempt of throwingAttempts) {
			await expect(runStudioContextRegenerationAttempt({begin, attempt, failed})).resolves.toBe(false);
		}
		expect(regenerationsSinceHealthy).toBe(STUDIO_MASTER_CONTEXT_MAX_REGENERATIONS_SINCE_HEALTHY);
		expect(regenFailures).toBe(STUDIO_MASTER_CONTEXT_MAX_REGENERATIONS_SINCE_HEALTHY);
		expect(lastFailureReason).toBe('Master-context-regeneration-failed');
		// At the cap the health verdict is the named terminal
		// no-send, for both the Master verdict and the share
		// decision that mirrors it.
		expect(
			evaluateStudioShareContextRecovery({
				state: 'closed',
				sampleRate: 48000,
				everRan: true,
				nonRunningForMs: 0,
				clockStalledForMs: 0,
				rateRegenerations: 0,
				regenerationsSinceHealthy,
				nowMs: 1_000_000,
				lastRegenAtMs: 0,
			}),
		).toEqual({action: 'no-send-regeneration-exhausted', reason: 'no-send-regeneration-exhausted'});
	});
	it('begin runs before the attempt, success never calls failed, a throwing failed handler is swallowed', async () => {
		const order: Array<string> = [];
		await expect(
			runStudioContextRegenerationAttempt({
				begin: () => order.push('begin'),
				attempt: async () => {
					order.push('attempt');
				},
				failed: () => order.push('failed'),
			}),
		).resolves.toBe(true);
		expect(order).toEqual(['begin', 'attempt']);
		await expect(
			runStudioContextRegenerationAttempt({
				begin: () => undefined,
				attempt: async () => {
					throw new Error('boom');
				},
				failed: () => {
					throw new Error('accounting boom');
				},
			}),
		).resolves.toBe(false);
	});
});

describe('truthful PCM ack (H-2 subscribe return)', () => {
	it('bus 1/2 handled frames ack true, bus 252/other ack false, stopped bridge acks false', async () => {
		class FakeAudioContext {
			state = 'running';
			sampleRate = 48000;
			currentTime = 0;
			destination = {};
			audioWorklet = {addModule: async () => undefined};
			addEventListener(): void {}
			removeEventListener(): void {}
			async resume(): Promise<void> {}
			async close(): Promise<void> {
				this.state = 'closed';
			}
			createMediaStreamDestination(): unknown {
				return {
					stream: {
						getAudioTracks: () => [{enabled: true, muted: false, readyState: 'live', stop: () => undefined}],
					},
				};
			}
		}
		class FakeAudioWorkletNode {
			port = {onmessage: null, postMessage: () => undefined};
			connect(): void {}
			disconnect(): void {}
		}
		type Frame = {
			bus: number;
			channels: number;
			sampleRate: number;
			samples: Float32Array;
			seq?: number;
			engineGeneration?: number;
			gateEpoch?: number;
			gateOpen?: boolean;
		};
		let callback: ((frame: Frame) => boolean) | null = null;
		const globals = globalThis as Record<string, unknown>;
		const previous = {window: globals.window, AudioContext: globals.AudioContext, AudioWorkletNode: globals.AudioWorkletNode};
		globals.window = {
			addEventListener: () => undefined,
			removeEventListener: () => undefined,
			fluxerStudioPcm: {
				subscribe: (next: (frame: Frame) => boolean) => {
					callback = next;
					return () => undefined;
				},
			},
		};
		globals.AudioContext = FakeAudioContext;
		globals.AudioWorkletNode = FakeAudioWorkletNode;
		const samples = new Float32Array(480).fill(0.25);
		const master = (seq: number): Frame => ({
			bus: 1,
			channels: 2,
			sampleRate: 48000,
			samples,
			seq,
			engineGeneration: 1,
			gateEpoch: 1,
			gateOpen: true,
		});
		try {
			// Nothing desired: valid bus-1/2 frames are
			// intentional not-desired drops by the live
			// bridge, so they ack true; 252 belongs to the
			// player consumer and bus 0 to nobody.
			const idle = await startStudioPcmBridge({} as never, {masterRouted: false});
			expect(callback).not.toBeNull();
			expect(callback?.(master(1))).toBe(true);
			expect(callback?.({bus: 2, channels: 2, sampleRate: 48000, samples})).toBe(true);
			expect(callback?.({bus: 252, channels: 2, sampleRate: 48000, samples})).toBe(false);
			expect(callback?.({bus: 0, channels: 2, sampleRate: 48000, samples})).toBe(false);
			// Malformed / unstamped on our bus: handled,
			// counted drops by the live bridge.
			expect(callback?.({bus: 2, channels: 1, sampleRate: 48000, samples})).toBe(true);
			expect(callback?.({bus: 1, channels: 2, sampleRate: 48000, samples})).toBe(true);
			await idle.stop();
			// Stopped bridge: a frame that still reaches the
			// old callback is proven non-consumption.
			expect(callback?.({bus: 2, channels: 2, sampleRate: 48000, samples})).toBe(false);
			expect(callback?.(master(2))).toBe(false);

			// Desired Master with no track yet: the frame is
			// handled (proof + publish retry), ack true.
			const desired = await startStudioPcmBridge({} as never, {});
			expect(callback?.(master(1))).toBe(true);
			await desired.stop();
			expect(callback?.(master(2))).toBe(false);
		} finally {
			for (const [key, value] of Object.entries(previous)) {
				if (value === undefined) delete globals[key];
				else globals[key] = value;
			}
		}
	});
});

describe('bus-2 muted publish + proof-blocked card (integration, fake participant)', () => {
	// Fake decision clock must never leak into other tests,
	// even when setup throws before the test's own finally.
	afterEach(() => {
		restoreStudioBridgeRealTime();
	});
	it('pre-muted publish, window PCM not injected, card/self_stream follow intent', async () => {
		// Deterministic decision clock: the 5 ms feeder must
		// not starve under host CPU load and trip the
		// (correct) jitter gate. See
		// test/studio-bridge-fake-time.ts.
		installStudioBridgeFakeTime();
		class FakeTrack extends EventTarget {
			enabled = true;
			muted = false;
			readyState = 'live';
			contentHint = '';
			constructor(
				readonly kind: string,
				readonly id: string,
			) {
				super();
			}
			readonly label = 'fake';
			getConstraints(): MediaTrackConstraints {
				return {};
			}
			getSettings(): MediaTrackSettings {
				return {channelCount: 2, sampleRate: 48000};
			}
			requestFrame(): void {}
			stop(): void {
				this.readyState = 'ended';
			}
			clone(): FakeTrack {
				return new FakeTrack(this.kind, `${this.id}-clone`);
			}
		}
		const posts: Array<unknown> = [];
		const startedAt = Date.now();
		let trackSeq = 0;
		class FakeAudioContext {
			state = 'running';
			sampleRate = 48000;
			destination = {};
			audioWorklet = {addModule: async () => undefined};
			get currentTime(): number {
				return (Date.now() - startedAt) / 1000;
			}
			addEventListener(): void {}
			removeEventListener(): void {}
			async resume(): Promise<void> {}
			async close(): Promise<void> {
				this.state = 'closed';
			}
			createMediaStreamDestination(): unknown {
				const track = new FakeTrack('audio', `audio-${++trackSeq}`);
				return {stream: {getAudioTracks: () => [track]}};
			}
		}
		class FakeAudioWorkletNode {
			port = {onmessage: null, postMessage: (message: unknown) => posts.push(message)};
			connect(): void {}
			disconnect(): void {}
		}
		type Frame = {bus: number; channels: number; sampleRate: number; samples: Float32Array};
		let pcmCallback: ((frame: Frame) => boolean) | null = null;
		const videoTrack = new FakeTrack('video', 'placeholder-video');
		const globals = globalThis as Record<string, unknown>;
		class FakeMediaStream {
			constructor(private readonly tracks: Array<FakeTrack> = []) {}
			getTracks(): Array<FakeTrack> {
				return [...this.tracks];
			}
			getAudioTracks(): Array<FakeTrack> {
				return this.tracks.filter((track) => track.kind === 'audio');
			}
			getVideoTracks(): Array<FakeTrack> {
				return this.tracks.filter((track) => track.kind === 'video');
			}
		}
		const previous = {
			window: globals.window,
			document: globals.document,
			AudioContext: globals.AudioContext,
			AudioWorkletNode: globals.AudioWorkletNode,
			MediaStream: globals.MediaStream,
		};
		globals.MediaStream = FakeMediaStream;
		globals.window = {
			addEventListener: () => undefined,
			removeEventListener: () => undefined,
			fluxerStudioPcm: {
				subscribe: (next: (frame: Frame) => boolean) => {
					pcmCallback = next;
					return () => undefined;
				},
			},
		};
		globals.document = {
			createElement: () => ({
				width: 0,
				height: 0,
				getContext: () => ({fillStyle: '', fillRect: () => undefined}),
				captureStream: () => ({getVideoTracks: () => [videoTrack]}),
			}),
		};
		globals.AudioContext = FakeAudioContext;
		globals.AudioWorkletNode = FakeAudioWorkletNode;

		const selfStreamCalls: Array<boolean> = [];
		registerAudioShareSelfStreamSync((enabled) => {
			selfStreamCalls.push(enabled);
			return true;
		});
		// Fake participant: placeholder video publishes at
		// once; the share-audio publish is held open so the
		// publish window can be fed PCM.
		const publications = new Map<string, Record<string, unknown>>();
		let audioCapture: {track: {isMuted: boolean; mediaStreamTrack: FakeTrack}; isMutedAtPublish: boolean; mstEnabledAtPublish: boolean} | null =
			null;
		let releaseAudioPublish: () => void = () => undefined;
		const audioPublishGate = new Promise<void>((resolve) => {
			releaseAudioPublish = resolve;
		});
		let sidSeq = 0;
		const participant = {
			trackPublications: publications,
			publishTrack: async (track: never, options: {source?: unknown}) => {
				const local = track as unknown as {
					kind?: string;
					isMuted?: boolean;
					mediaStreamTrack?: FakeTrack;
					mute?: () => Promise<void>;
					unmute?: () => Promise<void>;
				};
				const isVideo = local.kind === 'video';
				if (!isVideo) {
					audioCapture = {
						track: local as never,
						isMutedAtPublish: local.isMuted === true,
						mstEnabledAtPublish: local.mediaStreamTrack?.enabled === true,
					};
					await audioPublishGate;
				}
				const sid = `TR_${++sidSeq}`;
				const publication: Record<string, unknown> = {
					trackSid: sid,
					source: options.source,
					track: isVideo ? {mediaStreamTrack: track} : track,
					mute: async () => {
						await local.mute?.();
					},
					unmute: async () => {
						await local.unmute?.();
					},
				};
				Object.defineProperty(publication, 'isMuted', {
					get: () => (isVideo ? false : local.isMuted === true),
				});
				publications.set(sid, publication);
				return publication;
			},
			unpublishTrack: async (track: unknown) => {
				for (const [sid, publication] of publications) {
					if (publication.track === track) publications.delete(sid);
				}
			},
		};
		const shareSettings = (enabled: boolean, intentEnabled: boolean) => ({
			masterRouted: false,
			audioShare: {
				enabled,
				intentEnabled,
				destination: 'both' as const,
				trackName: 'Share',
				outputName: 'Speakers',
				outputId: '{a}',
			},
		});
		const loud = new Float32Array(480).fill(0.5);
		// Catch-up feeder: send every frame due by the
		// (fake) clock, so manual feedFrame() calls and
		// interval firings together hold exact realtime
		// rate. Under the fake decision clock the interval
		// fires exactly every 5 ms; catch-up only absorbs
		// manual calls.
		let feedStartMs = 0;
		let fedFrames = 0;
		const feedFrame = (): void => {
			if (feedStartMs === 0) feedStartMs = Date.now();
			// At least one per call; extras self-correct via due.
		const due = Math.max(Math.floor((Date.now() - feedStartMs) / 5) + 1, fedFrames + 1);
			while (fedFrames < due) {
				fedFrames += 1;
				pcmCallback?.({bus: 2, channels: 2, sampleRate: 48000, samples: loud});
			}
		};
		const loudPosts = (): number =>
			posts.filter((post) => post instanceof Float32Array && post.some((value) => value !== 0)).length;
		let feedTimer: ReturnType<typeof setInterval> | null = null;
		try {
			const handle = (await pumpStudioBridgePromise(startStudioPcmBridge(participant as never, shareSettings(true, true)))).value;
			try {
				await waitForPublish(handle, () => expect(handle.shareDirectVideoPublished()).toBe(true));
				expect(selfStreamCalls).toEqual([true]);
				// Feed bus-2 PCM at realtime until the publish
				// gate proves the window and publish starts.
				feedTimer = setInterval(feedFrame, 5);
				await waitForPublish(handle, () => expect(audioCapture).not.toBeNull(), {timeout: 4_000, interval: 20});
				// Publish window: pre-muted LocalAudioTrack,
				// MST disabled, and window PCM not injected.
				expect(audioCapture?.isMutedAtPublish).toBe(true);
				expect(audioCapture?.mstEnabledAtPublish).toBe(false);
				await advanceStudioBridgeFakeTime(120);
				expect(loudPosts()).toBe(0);
				expect(handle.publishCounters().shareFeed?.droppedClosedFrames ?? 0).toBeGreaterThan(0);
				releaseAudioPublish();
				await waitForPublish(handle, () => expect(handle.shareDirectPublished()).toBe(true));
				if (feedTimer != null) clearInterval(feedTimer);
				feedTimer = null;
				expect(handle.publishCounters().sharePreMutedPublishes).toBe(1);
				expect(handle.publishCounters().shareFeed?.phase).toBe('muted');
				// Verified-muted: PCM becomes same-duration
				// silence in the ring, never samples.
				feedFrame();
				const lastPost = posts.at(-1);
				expect(lastPost).toBeInstanceOf(Float32Array);
				expect((lastPost as Float32Array).every((value) => value === 0)).toBe(true);
				expect(loudPosts()).toBe(0);
				// Activation: verified unmute opens the feed.
				feedTimer = setInterval(feedFrame, 5);
				await pumpStudioBridgePromise(handle.setShareDirectActive(true));
				expect(handle.publishCounters().shareFeed?.phase).toBe('active');
				// Settled success leaves attempts - failures
				// positive by design: this pair claims no
				// equation and success has no terminal counter
				// here (the lifecycle activationCounters own
				// attempts = proofs + failures + aborts +
				// inProgress). It is not an inProgress residue.
				expect(handle.publishCounters().activationFailures).toBe(0);
				expect(
					(handle.publishCounters().activationAttempts ?? 0) -
						(handle.publishCounters().activationFailures ?? 0),
				).toBeGreaterThan(0);
				feedFrame();
				expect(loudPosts()).toBeGreaterThan(0);
				if (feedTimer != null) clearInterval(feedTimer);
				feedTimer = null;
				// Proof blocked: audio unpublishes fail-closed,
				// card + self_stream stay (intent on).
				await pumpStudioBridgePromise(handle.updateSettings(shareSettings(false, true)));
				expect(handle.publishShareDirect).toBe(false);
				expect(handle.shareDirectPublished()).toBe(false);
				expect(handle.shareDirectVideoPublished()).toBe(true);
				expect(selfStreamCalls).not.toContain(false);
				const loudBefore = loudPosts();
				feedFrame();
				expect(loudPosts()).toBe(loudBefore);
				// Intent off: card withdraws, self_stream clears.
				await pumpStudioBridgePromise(handle.updateSettings(shareSettings(false, false)));
				expect(handle.shareDirectVideoPublished()).toBe(false);
				expect(selfStreamCalls.at(-1)).toBe(false);
			} finally {
				if (feedTimer != null) clearInterval(feedTimer);
				await pumpStudioBridgePromise(handle.stop()).catch(() => undefined);
			}
		} finally {
			restoreStudioBridgeRealTime();
			registerAudioShareSelfStreamSync(null);
			for (const [key, value] of Object.entries(previous)) {
				if (value === undefined) delete globals[key];
				else globals[key] = value;
			}
		}
	}, 15_000);
});

describe('worklet freshness decision clock (wall steps)', () => {
	it('step backwards cannot extend a dead worklet; step forwards cannot stale a live one', () => {
		const worklet = {lastReportAtMs: 1_000_000, lastReportMonoMs: 10_000};
		// Wall stepped back 1 h, mono says the report is 5 s old.
		expect(studioWorkletReportAgeMs(worklet, 1_000_000 - 3_600_000, 15_000)).toBe(5_000);
		// Wall stepped forwards 1 h, mono says 100 ms old.
		expect(studioWorkletReportAgeMs(worklet, 1_000_000 + 3_600_000, 10_100)).toBe(100);
		// Negative mono age is unmeasurable: fail closed.
		expect(studioWorkletReportAgeMs(worklet, 1_000_000, 9_000)).toBe(Number.POSITIVE_INFINITY);
		// No mono stamp: stated wall fallback.
		expect(studioWorkletReportAgeMs({lastReportAtMs: 1_000}, 1_400)).toBe(400);
	});
});
