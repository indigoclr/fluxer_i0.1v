// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict';
import {
	getVoiceConnectionContextFromMediaEngine,
	syncLocalVoiceStateWithServer,
} from '@app/features/voice/engine/VoiceMediaEngineBridge';
import LocalVoiceState from '@app/features/voice/state/LocalVoiceState';
import {registerAudioShareSelfStreamSync} from '@app/features/voice/studio/StudioBridgeTracks';

type VoiceScreenShareStateReason = 'user' | 'server';

export interface VoiceScreenShareStateOptions {
	forceSync?: boolean;
	reason: VoiceScreenShareStateReason;
	sendUpdate?: boolean;
}

export function applyVoiceEngineV2AppScreenShareState(enabled: boolean, options: VoiceScreenShareStateOptions): void {
	assert.equal(typeof enabled, 'boolean', 'screen-share state must be a boolean');
	assert.ok(
		typeof options.forceSync === 'boolean' || options.forceSync === undefined,
		'screen-share state forceSync must be a boolean when present',
	);
	const {forceSync = false, sendUpdate = true} = options;
	const changed = LocalVoiceState.getSelfStream() !== enabled;
	if (changed) {
		LocalVoiceState.updateSelfStream(enabled);
	}
	if (!sendUpdate || (!changed && !forceSync)) return;
	const connection = getVoiceConnectionContextFromMediaEngine();
	if (!connection || connection.disconnecting || !connection.channelId || !connection.connectionId) return;
	syncLocalVoiceStateWithServer({self_stream: enabled});
}

/**
 * Audio-share self_stream owner: the studio bridge publishes
 * the black placeholder ScreenShare track outside the real
 * screen-share rituals, so it must force-sync the gateway
 * voice state exactly like a real share does (peers gate the
 * LIVE/card on self_stream; the LocalTrackPublished sync is
 * suppression-eaten after a disconnect/reset and dropped
 * before the connection context is ready). Returns false
 * when no syncable connection exists yet, so the bridge
 * reconcile retries instead of claiming the card signal sent.
 */
registerAudioShareSelfStreamSync((enabled) => {
	const connection = getVoiceConnectionContextFromMediaEngine();
	if (!connection || connection.disconnecting || !connection.channelId || !connection.connectionId) {
		return false;
	}
	applyVoiceEngineV2AppScreenShareState(enabled, {forceSync: true, reason: 'user', sendUpdate: true});
	return true;
});
