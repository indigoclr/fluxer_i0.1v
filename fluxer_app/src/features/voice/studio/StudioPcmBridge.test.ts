// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {
	applyStudioMasterSendActive,
	masterSenderProofAdvanced,
	parseMasterSenderStats,
	planStudioTrackPublish,
	type StudioMasterSenderProof,
} from './StudioPcmBridge';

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
		expect(plan.shareDirectName).toBe('音声共有: Speakers');
		expect(
			planStudioTrackPublish(
				{audioShare: {enabled: true, destination: 'both', trackName: 'Share'}},
				0,
			).publishShareDirect,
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
		expect(plan.publishMaster).toBe(true);
	});
});

describe('applyStudioMasterSendActive (publication mute/unmute failure)', () => {
	it('unmute success enables the track', async () => {
		const track = {enabled: false};
		let unmutes = 0;
		await applyStudioMasterSendActive(
			{track, publication: {mute: async () => undefined, unmute: async () => { unmutes += 1; }}},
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
						unmute: async () => { throw new Error('unmute rejected'); },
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
						mute: async () => { throw new Error('mute rejected'); },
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
						unmute: async () => { throw new Error('stale unmute rejected'); },
					},
				},
				true,
				() => false,
			),
		).rejects.toThrow('stale unmute rejected');
		expect(track.enabled).toBe(true);
	});
});

describe('LiveKit Master sender proof', () => {
	const proof = (over: Partial<StudioMasterSenderProof> = {}): StudioMasterSenderProof => ({
		publicationPresent: true,
		senderPresent: true,
		publicationMuted: false,
		senderTrackState: 'live',
		bytesSent: 1000,
		packetsSent: 10,
		atMs: 1,
		error: null,
		...over,
	});

	it('parses audio outbound-rtp counters and ignores other reports', () => {
		const entries = [
			{type: 'outbound-rtp', kind: 'audio', bytesSent: 500, packetsSent: 5},
			{type: 'outbound-rtp', kind: 'video', bytesSent: 9999, packetsSent: 99},
			{type: 'inbound-rtp', kind: 'audio', bytesSent: 777, packetsSent: 7},
			{type: 'candidate-pair', bytesSent: 123},
		];
		expect(parseMasterSenderStats({forEach: (cb) => entries.forEach(cb)})).toEqual({
			bytesSent: 500,
			packetsSent: 5,
		});
		expect(parseMasterSenderStats({forEach: () => undefined})).toEqual({
			bytesSent: null,
			packetsSent: null,
		});
		expect(parseMasterSenderStats(null)).toEqual({bytesSent: null, packetsSent: null});
	});

	it('0-byte / unchanged counters never prove sending', () => {
		expect(masterSenderProofAdvanced(proof({bytesSent: 0, packetsSent: 0}), proof({bytesSent: 0, packetsSent: 0}))).toBe(false);
		expect(masterSenderProofAdvanced(proof(), proof())).toBe(false);
		expect(masterSenderProofAdvanced(null, proof({bytesSent: 99999}))).toBe(false);
	});

	it('increased bytes or packets with live unmuted sender proves sending', () => {
		expect(masterSenderProofAdvanced(proof(), proof({bytesSent: 1001}))).toBe(true);
		expect(masterSenderProofAdvanced(proof(), proof({packetsSent: 11}))).toBe(true);
	});

	it('missing sender, muted publication, or ended track never proves sending', () => {
		expect(masterSenderProofAdvanced(proof(), proof({bytesSent: 2000, senderPresent: false}))).toBe(false);
		expect(masterSenderProofAdvanced(proof(), proof({bytesSent: 2000, publicationMuted: true}))).toBe(false);
		expect(masterSenderProofAdvanced(proof(), proof({bytesSent: 2000, publicationMuted: null}))).toBe(false);
		expect(masterSenderProofAdvanced(proof(), proof({bytesSent: 2000, senderTrackState: 'ended'}))).toBe(false);
		expect(masterSenderProofAdvanced(proof(), proof({bytesSent: null, packetsSent: null}))).toBe(false);
	});
});
