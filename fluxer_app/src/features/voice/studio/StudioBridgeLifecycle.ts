// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	startStudioPcmBridge,
	type StudioBridgeHandle,
	type StudioBridgeSettings,
} from '@app/features/voice/studio/StudioPcmBridge';
import type {LocalParticipant} from 'livekit-client';

/**
 * Room-lifecycle hook for the studio PCM bridge.
 *
 * The voice engine calls notifyStudioRoomConnected/Disconnected from its
 * connection state transitions. Connecting REPORTS inCall to the main
 * process (source 'voice'), which starts the native studio engine;
 * disconnecting clears only that flag. (Before 2026-12-14 nothing
 * reported inCall on join, so the engine stayed stopped in calls
 * unless the manual test toggle or monitor mode happened to run it.)
 * The PCM bridge then starts while a room is connected; activity
 * changes while connected start/stop it live.
 * All failures are contained: a bridge error never breaks the call.
 */

interface StudioBridgeState {
	readonly activity: {readonly inCall: boolean; readonly liveSharing: boolean};
	readonly settings: StudioBridgeSettings;
}

interface StudioPcmGlobal {
	getState?: () => Promise<StudioBridgeState>;
	onState?: (callback: (state: StudioBridgeState) => void) => () => void;
}

interface StudioActivityGlobal {
	updateActivity?: (activity: unknown) => Promise<unknown>;
}

/** Report call activity to main; contained so it can never break a call. */
function reportCallActivity(inCall: boolean): void {
	try {
		const api = (window as unknown as {fluxerStudio?: StudioActivityGlobal}).fluxerStudio;
		void api?.updateActivity?.({inCall, source: 'voice'}).catch(() => undefined);
	} catch {
		// Desktop bridge absent (web): nothing to start.
	}
}

let participant: LocalParticipant | null = null;
let handle: StudioBridgeHandle | null = null;
let starting = false;
let generation = 0;
let unsubscribeState: (() => void) | null = null;

function studioGlobal(): StudioPcmGlobal | null {
	if (typeof window === 'undefined') return null;
	return (window as unknown as {fluxerStudioPcm?: StudioPcmGlobal}).fluxerStudioPcm ?? null;
}

async function reconcile(state: StudioBridgeState | null): Promise<void> {
	const gen = generation;
	const want = participant != null && state != null && (state.activity.inCall || state.activity.liveSharing);
	if (!want) {
		if (handle != null) {
			const current = handle;
			handle = null;
			await current.stop().catch(() => undefined);
		}
		return;
	}
	if (handle != null || starting || participant == null || state == null) return;
	starting = true;
	try {
		const started = await startStudioPcmBridge(participant, state.settings);
		if (gen !== generation) {
			await started.stop().catch(() => undefined);
			return;
		}
		handle = started;
	} catch {
		// Contained: studio bridge failure must not affect the call.
	} finally {
		starting = false;
	}
}

export function notifyStudioRoomConnected(localParticipant: LocalParticipant): void {
	participant = localParticipant;
	generation++;
	reportCallActivity(true);
	const globalPcm = studioGlobal();
	if (globalPcm?.getState == null) return;
	unsubscribeState?.();
	unsubscribeState = globalPcm.onState?.((state) => void reconcile(state)) ?? null;
	void globalPcm.getState().then(reconcile).catch(() => undefined);
}

export function notifyStudioRoomDisconnected(): void {
	participant = null;
	generation++;
	reportCallActivity(false);
	unsubscribeState?.();
	unsubscribeState = null;
	void reconcile(null);
}
