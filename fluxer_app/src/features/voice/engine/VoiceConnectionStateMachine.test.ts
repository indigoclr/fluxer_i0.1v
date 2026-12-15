// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {
	createVoiceConnectionSnapshot,
	getVoiceConnectionFailedTarget,
	getVoiceConnectionFailureReason,
	isVoiceConnectionFailed,
	transitionVoiceConnectionSnapshot,
} from './VoiceConnectionStateMachine';

describe('voice connection failure and rejoin', () => {
	it('voice-server timeout leaves connecting, retains the failed target, and can start again', () => {
		let snapshot = createVoiceConnectionSnapshot();
		snapshot = transitionVoiceConnectionSnapshot(snapshot, {
			type: 'connection.start',
			guildId: 'guild-1',
			channelId: 'channel-1',
		});
		expect(snapshot.value).toBe('connecting');
		snapshot = transitionVoiceConnectionSnapshot(snapshot, {
			type: 'voiceServer.timeout',
			guildId: 'guild-1',
			channelId: 'channel-1',
		});
		expect(snapshot.value).toBe('failed');
		expect(snapshot.context.connecting).toBe(false);
		expect(isVoiceConnectionFailed(snapshot)).toBe(true);
		expect(getVoiceConnectionFailureReason(snapshot)).toBe('voice-server-timeout');
		expect(getVoiceConnectionFailedTarget(snapshot)).toEqual({guildId: 'guild-1', channelId: 'channel-1'});

		snapshot = transitionVoiceConnectionSnapshot(snapshot, {
			type: 'connection.start',
			guildId: 'guild-1',
			channelId: 'channel-1',
		});
		expect(snapshot.value).toBe('connecting');
		expect(snapshot.context.connecting).toBe(true);
		expect(getVoiceConnectionFailedTarget(snapshot)).toBeNull();
	});

	it('transport failure is explicit and dismiss/reset clears it', () => {
		let snapshot = createVoiceConnectionSnapshot();
		snapshot = transitionVoiceConnectionSnapshot(snapshot, {
			type: 'connection.start',
			guildId: null,
			channelId: 'dm-channel',
		});
		snapshot = transitionVoiceConnectionSnapshot(snapshot, {type: 'connection.failed', reason: 'transport'});
		expect(snapshot.value).toBe('failed');
		expect(getVoiceConnectionFailedTarget(snapshot)).toEqual({guildId: null, channelId: 'dm-channel'});
		snapshot = transitionVoiceConnectionSnapshot(snapshot, {type: 'connection.reset'});
		expect(snapshot.value).toBe('disconnected');
		expect(snapshot.context.connecting).toBe(false);
		expect(getVoiceConnectionFailedTarget(snapshot)).toBeNull();
	});

	it('user disconnect from connecting clears channel and connecting state', () => {
		let snapshot = createVoiceConnectionSnapshot();
		snapshot = transitionVoiceConnectionSnapshot(snapshot, {
			type: 'connection.start',
			guildId: 'guild-1',
			channelId: 'channel-1',
		});
		snapshot = transitionVoiceConnectionSnapshot(snapshot, {type: 'connection.disconnected', reason: 'user'});
		expect(snapshot.value).toBe('disconnected');
		expect(snapshot.context.channelId).toBeNull();
		expect(snapshot.context.connecting).toBe(false);
		expect(snapshot.context.connected).toBe(false);
	});

	it('never claims connected before the connected proof event', () => {
		let snapshot = createVoiceConnectionSnapshot();
		snapshot = transitionVoiceConnectionSnapshot(snapshot, {
			type: 'connection.start',
			guildId: 'guild-1',
			channelId: 'channel-1',
		});
		expect(snapshot.context.connected).toBe(false);
		snapshot = transitionVoiceConnectionSnapshot(snapshot, {
			type: 'voiceServer.accepted',
			guildId: 'guild-1',
			channelId: 'channel-1',
			endpoint: 'wss://example.invalid',
			connectionId: 'conn-1',
			isChannelMove: false,
		});
		expect(snapshot.context.connected).toBe(false);
		expect(snapshot.context.connecting).toBe(true);
		snapshot = transitionVoiceConnectionSnapshot(snapshot, {
			type: 'connection.roomReady',
			room: {},
			attemptId: snapshot.context.connectionAttemptId,
		});
		expect(snapshot.context.connected).toBe(false);
		snapshot = transitionVoiceConnectionSnapshot(snapshot, {type: 'connection.connected'});
		expect(snapshot.value).toBe('connected');
		expect(snapshot.context.connected).toBe(true);
		expect(getVoiceConnectionFailureReason(snapshot)).toBeNull();
	});

	it('keeps the named failure reason and latest reason wins while failed', () => {
		let snapshot = createVoiceConnectionSnapshot();
		snapshot = transitionVoiceConnectionSnapshot(snapshot, {
			type: 'connection.start',
			guildId: 'guild-1',
			channelId: 'channel-1',
		});
		snapshot = transitionVoiceConnectionSnapshot(snapshot, {
			type: 'connection.failed',
			reason: 'permission-denied',
		});
		expect(snapshot.value).toBe('failed');
		expect(getVoiceConnectionFailureReason(snapshot)).toBe('permission-denied');
		expect(getVoiceConnectionFailedTarget(snapshot)).toEqual({guildId: 'guild-1', channelId: 'channel-1'});
		snapshot = transitionVoiceConnectionSnapshot(snapshot, {
			type: 'connection.failed',
			reason: 'gateway-error',
		});
		expect(snapshot.value).toBe('failed');
		expect(getVoiceConnectionFailureReason(snapshot)).toBe('gateway-error');
	});
});
