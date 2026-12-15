// SPDX-License-Identifier: AGPL-3.0-or-later

import {VOICE_SEND_GATE} from './Gate';
import {
	MASTER_IN_ID,
	type ChannelStrip,
	type Route,
	type StudioProfile,
	type StudioSource,
} from './Types';

/**
 * Runtime projection of the saved profile for the current gate.
 *
 * The saved profile is never rewritten by a gate: assignments for
 * later gates stay stored for when their wiring lands. What the
 * engine receives, however, is only what the current gate
 * displays and wires. In Gate 1 that is exactly:
 *
 *   standard input device -> fixed track (centre-monoized at
 *   entry in the engine) -> Master OUT
 *
 * plus the designated direct audio-share capture, which bypasses
 * the mixer/Master by design. Saved additional inputs, buses,
 * routes, voice/master inserts, Master gain/mute/Solo Safe,
 * latency compensation and Discord send gain cannot affect the
 * audible result while their controls are hidden.
 */

export const FIXED_TRACK_SOURCE_ID = 'voice-mic';

export function findFixedTrackSource(
	profile: Pick<StudioProfile, 'sources'>,
): StudioSource | null {
	return (
		profile.sources.find((source) => source.id === FIXED_TRACK_SOURCE_ID) ??
		profile.sources.find((source) => source.kind === 'voice-mic' || source.kind === 'microphone') ??
		null
	);
}

export function findFixedTrackStrip(
	profile: Pick<StudioProfile, 'sources' | 'strips'>,
): ChannelStrip | null {
	const source = findFixedTrackSource(profile);
	if (source == null) return null;
	return profile.strips.find((strip) => strip.sourceId === source.id) ?? null;
}

/**
 * Gate 1 always synthesizes the canonical fixed-track -> Master
 * main-output route in the runtime projection, so a saved route
 * that is missing, disabled, muted, retargeted or at -inf cannot
 * silently dead-end the only displayed track. The saved routes
 * themselves are preserved untouched for Gate 2.
 */
export function fixedTrackRoutedToMaster(gate: number = VOICE_SEND_GATE): boolean {
	return gate >= 1;
}

export function projectRuntimeProfile(
	profile: StudioProfile,
	gate: number = VOICE_SEND_GATE,
): StudioProfile {
	if (gate !== 1) return profile;
	const savedSource = findFixedTrackSource(profile);
	const fixedSource: StudioSource = {
		...(savedSource ?? {
			id: FIXED_TRACK_SOURCE_ID,
			kind: 'voice-mic' as const,
			name: 'Mic',
			enabled: true,
			deviceId: profile.voiceFx.inputDeviceId ?? null,
			channelPairStart: 0,
		}),
		// The fixed track has no displayed on/off or input-kind
		// selector in Gate 1: a hidden saved disabled state must
		// not silently block the only send.
		enabled: true,
		channelPairStart: 0,
		inputKind: undefined,
		inputGroup: undefined,
		targetProcessId: null,
		targetProcessName: null,
	};
	const savedStrip = findFixedTrackStrip(profile);
	const fixedStrip: ChannelStrip = {
		...(savedStrip ?? {
			sourceId: fixedSource.id,
			gainDb: 0,
			muted: false,
			solo: false,
			pan: 0,
			preampPercent: 100,
		}),
		sourceId: fixedSource.id,
		// Track OFF and Solo Safe are not displayed in Gate 1.
		inactive: false,
		soloSafe: false,
		// Fixed track is mono (centre-monoized at entry): single
		// pan only, no hidden dual-pan state.
		panLeft: undefined,
		panRight: undefined,
	};
	const routes: Array<Route> = [
		{
			id: 'route-mic-master',
			fromId: fixedSource.id,
			toId: MASTER_IN_ID,
			enabled: true,
			gainDb: 0,
			mainOutput: true,
		},
	];
	// Local Monitor switch: carries no signal, only switches
	// local Master OUT playback. Projected only for the fixed
	// track (its displayed Monitor button); a saved switch on a
	// hidden strip/bus cannot produce unexplained local audio.
	const monitorRoute = profile.routes.find(
		(route) =>
			route.fromId === fixedSource.id &&
			route.toId === MASTER_IN_ID &&
			route.masterDestination === 'local-monitor' &&
			route.enabled,
	);
	if (monitorRoute != null) {
		routes.push({...monitorRoute, gainDb: 0, muted: false, mainOutput: false});
	}
	return {
		...profile,
		sources: [fixedSource],
		strips: [fixedStrip],
		buses: [],
		routes,
		voiceFx: {
			inputDeviceId: fixedSource.deviceId ?? profile.voiceFx.inputDeviceId ?? null,
			vst3Slots: [],
			bypassed: true,
		},
		masterInserts: [],
		discord: {...profile.discord, gainDb: 0},
		settings: {
			...profile.settings,
			// Master is meter-only in the redesign: no hidden
			// Master gain/mute/Solo Safe may shape Master OUT.
			masterGainDb: 0,
			masterMuted: false,
			masterSoloSafe: false,
			// Fixed-track entry is centre-monoized in the engine;
			// the legacy channel selector is not a Gate 1 control.
			voiceInputChannel: 'stereo',
			// Plugin-latency compensation has no displayed effect
			// while inserts are hidden.
			latencyCompensationMs: 0,
			mixerFrozenInsertEnabled: null,
		},
	};
}
