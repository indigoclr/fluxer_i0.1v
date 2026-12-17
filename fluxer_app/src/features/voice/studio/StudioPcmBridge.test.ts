// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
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
	shouldBypassStudioPublishGate,
	studioActivationBlockedByAbsentPcm,
	studioActiveDesiredRecheck,
	studioPlaceholderWanted,
	STUDIO_ACTIVATION_RESTART_AFTER_FAILURES,
	STUDIO_PUBLISH_GATE_BYPASS_MS,
	studioShareDesignationKey,
	StudioCoalescedTransitionQueue,
	type StudioMasterSenderProof,
} from './StudioPcmBridge';
import {STUDIO_MASTER_CONTEXT_REGEN_MIN_INTERVAL_MS} from './StudioMasterSendIntegrity';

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
		frames: seq,
		samplesPerChannel: seq * 960,
		silentFrames: 0,
		nonSilentFrames: seq,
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
		const silentContent = {...content(2), nonSilentFrames: 1, silentFrames: 1};
		// All-silence PCM drawn as silence with advancing
		// counters is a live quiet path, not a dead send.
		expect(
			evaluateStudioSenderProof(
				proof(),
				advanced({
					content: silentContent,
					worklet: {...worklet(2), drawnNonSilentFrames: 960},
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
		expect(evaluateStudioSenderProof(proof(), advanced({worklet: worklet(1)}))).toEqual({
			advanced: false,
			reason: 'worklet-not-drawing',
		});
		expect(evaluateStudioSenderProof(proof(), advanced({worklet: null}))).toEqual({
			advanced: false,
			reason: 'worklet-not-drawing',
		});
		expect(evaluateStudioSenderProof(proof(), advanced({worklet: {...worklet(2), drawnNonSilentFrames: 960}}))).toEqual(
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
	it('desired-active drift reactivates: missing/muted/disabled/placeholder', () => {
		expect(studioActiveDesiredRecheck({...live, publicationPresent: false, publicationMuted: null})).toBe('activate');
		expect(studioActiveDesiredRecheck({...live, publicationMuted: true})).toBe('activate');
		expect(studioActiveDesiredRecheck({...live, trackEnabled: false})).toBe('activate');
		expect(studioActiveDesiredRecheck({...live, placeholderMissing: true})).toBe('activate');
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
