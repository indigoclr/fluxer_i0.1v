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

function studioGlobal(): StudioPcmGlobal | null {
	try {
		return (window as unknown as {fluxerStudioPcm?: StudioPcmGlobal}).fluxerStudioPcm ?? null;
	} catch {
		return null;
	}
}

/**
 * The bridge should run while in a call / live sharing, or while the
 * audio-share slot targets Fluxer (its Mix track is published by this
 * bridge even without screen share).
 */
function bridgeWanted(state: StudioBridgeState | null): boolean {
	if (state == null) return false;
	if (state.activity.inCall || state.activity.liveSharing) return true;
	const share = state.settings.audioShare;
	return share?.enabled === true && share.destination !== 'discord';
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

/** Report real screen-share publish state (source 'screen'). */
export function notifyStudioScreenShareActive(active: boolean): void {
	try {
		const api = (window as unknown as {fluxerStudio?: StudioActivityGlobal}).fluxerStudio;
		void api?.updateActivity?.({liveSharing: active, source: 'screen'}).catch(() => undefined);
	} catch {
		// Desktop bridge absent (web).
	}
}

let participant: LocalParticipant | null = null;
let handle: StudioBridgeHandle | null = null;
let handleKey: string | null = null;
let handleParticipant: LocalParticipant | null = null;
let generation = 0;
let unsubscribeState: (() => void) | null = null;
// Reconciles are serialized: a stop fully completes before a start,
// and the latest desired state always wins (activity-off arriving
// during a start stops the just-started bridge instead of leaking it).
let reconcileChain: Promise<void> = Promise.resolve();
let latestState: StudioBridgeState | null = null;

function bridgeKey(state: StudioBridgeState): string {
	try {
		return JSON.stringify(state.settings);
	} catch {
		return '';
	}
}

async function reconcileNow(): Promise<void> {
	const state = latestState;
	const gen = generation;
	const want = participant != null && bridgeWanted(state);
	if (!want || state == null || participant == null) {
		if (handle != null) {
			const current = handle;
			handle = null;
			handleKey = null;
			handleParticipant = null;
			await current.stop().catch(() => undefined);
		}
		return;
	}
	const key = bridgeKey(state);
	if (handle != null && handleKey === key && handleParticipant === participant) return;
	if (handle != null) {
		// Settings or participant changed: restart with the new shape.
		const current = handle;
		handle = null;
		handleKey = null;
		handleParticipant = null;
		await current.stop().catch(() => undefined);
	}
	const target = participant;
	try {
		const started = await startStudioPcmBridge(target, state.settings);
		const stillWanted =
			gen === generation &&
			participant === target &&
			bridgeWanted(latestState) &&
			bridgeKey(latestState) === key;
		if (!stillWanted) {
			await started.stop().catch(() => undefined);
			// A newer desired state arrived while starting; apply it now.
			void reconcile(latestState);
			return;
		}
		handle = started;
		handleKey = key;
		handleParticipant = target;
	} catch (error) {
		// Contained: studio bridge failure must not affect the call,
		// but it must be visible in logs instead of silently dead.
		console.warn('[studio] PCM bridge start failed', error);
	}
}

function reconcile(state: StudioBridgeState | null): Promise<void> {
	latestState = state;
	reconcileChain = reconcileChain.then(reconcileNow, reconcileNow);
	return reconcileChain;
}

export function notifyStudioRoomConnected(localParticipant: LocalParticipant): void {
	participant = localParticipant;
	generation++;
	const gen = generation;
	reportCallActivity(true);
	const globalPcm = studioGlobal();
	if (globalPcm?.getState == null) return;
	unsubscribeState?.();
	unsubscribeState =
		globalPcm.onState?.((state) => {
			// Ignore state pushes for a superseded room (hot-swap /
			// reconnect): only the latest participant drives the bridge.
			if (gen === generation && participant === localParticipant) void reconcile(state);
		}) ?? null;
	void globalPcm
		.getState()
		.then((state) => {
			if (gen === generation && participant === localParticipant) return reconcile(state);
			return undefined;
		})
		.catch(() => undefined);
}

export function notifyStudioRoomDisconnected(): void {
	participant = null;
	generation++;
	reportCallActivity(false);
	notifyStudioScreenShareActive(false);
	unsubscribeState?.();
	unsubscribeState = null;
	void reconcile(null);
}
