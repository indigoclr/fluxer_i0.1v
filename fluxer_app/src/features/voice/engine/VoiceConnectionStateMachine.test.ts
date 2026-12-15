// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {
	createVoiceConnectionSnapshot,
	getVoiceConnectionFailedTarget,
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
		snapshot = transitionVoiceConnectionSnapshot(snapshot, {type: 'connection.failed', reason: 'error'});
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
});
