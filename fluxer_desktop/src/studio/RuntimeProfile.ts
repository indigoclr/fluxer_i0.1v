// SPDX-License-Identifier: AGPL-3.0-or-later

import {STEREO_BUS_DISPLAY_NAME} from '@fluxer/desktop_ipc/src/DesktopLabels';
import {VOICE_SEND_GATE} from './Gate';
import {canonicalCaptureSelection} from './WindowsAudio';
import {
	MASTER_IN_ID,
	type ChannelStrip,
	type Route,
	type StereoBus,
	type StudioProfile,
	type StudioSource,
} from './Types';

/**
 * Runtime projection of the saved profile for the current gate.
 *
 * The saved profile is never rewritten by a gate: assignments for
 * later gates stay stored for when their wiring lands. What the
 * engine receives, however, is only what the current gate
 * displays and wires. Gate 1 is exactly:
 *
 *   standard input device -> fixed track (centre-monoized at
 *   entry in the engine) -> Master OUT
 *
 * Gate 2 adds the minimal configuration around that seam:
 *
 *   fixed --main--> Master, fixed --send--> Bus (post-fader,
 *   starts silent), additional input (stereo) --main-->
 *   Master | Bus | OFF, Bus --main--> Master
 *
 * Gate 3 wires the plugin chains of exactly those three tracks
 * (fixed voiceFx slots, additional strip inserts, Bus inserts)
 * plus latency compensation and insert freeze. Gate 4 keeps
 * exactly that minimal graph and returns Discord voice send
 * from the same Master OUT; only then may the displayed
 * Discord send gain (applied in main after Master OUT plus
 * direct audio share) shape the Discord copy. Gate 5 keeps
 * exactly that minimal graph for the combined screen /
 * region / audio-share acceptance; advancing the gate must
 * never revive the saved legacy graph. Master inserts
 * and Master gain/mute/Solo Safe still cannot affect the
 * audible result: Master is meter-only. Saved extra
 * tracks/buses/routes and
 * their inserts stay preserved but unrouted. The renderer
 * applies the identical selection for display
 * (MinimalMixer.ts); the two must move together.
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


export const ADDITIONAL_INPUT_ID = 'input-1';
export const STEREO_BUS_ID = 'bus-1';
export const FIXED_BUS_SEND_ROUTE_ID = 'route-fixed-bus-send';
/** New sends start silent (-inf sentinel in route gain). */
export const SEND_SILENT_GAIN_DB = -60;

export type AdditionalOutput = 'master' | 'bus' | 'off';

/** The one additional-input source: first mixer-input strip. */
export function findAdditionalInputSource(
	profile: Pick<StudioProfile, 'sources' | 'strips'>,
): StudioSource | null {
	const strip = profile.strips.find((candidate) => {
		const source = profile.sources.find((entry) => entry.id === candidate.sourceId);
		return source?.kind === 'mixer-input';
	});
	if (strip != null) {
		return profile.sources.find((source) => source.id === strip.sourceId) ?? null;
	}
	return profile.sources.find((source) => source.kind === 'mixer-input') ?? null;
}

/** The additional track's one main output, as displayed/wired. */
export function resolveAdditionalOutput(
	routes: ReadonlyArray<Route>,
	additionalId: string,
	busId: string,
): AdditionalOutput {
	const main = routes.find((route) => route.fromId === additionalId && route.mainOutput === true);
	if (main == null || !main.enabled || main.muted === true) return 'off';
	if (main.toId === busId) return 'bus';
	if (main.toId === MASTER_IN_ID && main.masterDestination !== 'local-monitor') return 'master';
	// A saved main route to a hidden bus/destination is preserved
	// in the profile but sounds nowhere in Gate 2: OFF.
	return 'off';
}

/** Bus ids the engine reserves for other nodes; never the Bus. */
export const RESERVED_BUS_IDS = new Set([
	'voice-mic',
	MASTER_IN_ID,
	'local-monitor',
	'fluxer-voice',
	'fluxer-live',
	'discord-bot',
]);

/**
 * The one stereo Bus, mirroring the engine selection: first
 * saved bus whose id is not reserved and not the additional
 * input's id; synthesized bus-1 (bus-2 when the additional
 * input already owns bus-1) when none qualifies. The runtime
 * copy always carries the unified display name
 * (STEREO_BUS_DISPLAY_NAME, shared with the frontend) so the
 * engine, logs and diagnostics use the same Bus1 notation as
 * the mixer display. The saved profile's bus name and id are
 * preserved untouched.
 */
export function selectStereoBus(
	buses: ReadonlyArray<StereoBus>,
	additionalId: string,
): StereoBus {
	const saved = buses.find((bus) => !RESERVED_BUS_IDS.has(bus.id) && bus.id !== additionalId);
	if (saved != null) return {...saved, name: STEREO_BUS_DISPLAY_NAME};
	return {
		id: additionalId === STEREO_BUS_ID ? 'bus-2' : STEREO_BUS_ID,
		name: STEREO_BUS_DISPLAY_NAME,
		gainDb: 0,
		muted: false,
		solo: false,
		pan: 0,
		panLeft: -1,
		panRight: 1,
		preampPercent: 100,
	};
}

function isMonitorRoute(route: Route): boolean {
	return (
		route.toId === 'local-monitor' ||
		(route.toId === MASTER_IN_ID && route.masterDestination === 'local-monitor')
	);
}

function monitorSwitchRoute(profile: StudioProfile, fromId: string): Route | null {
	const route = profile.routes.find(
		(candidate) =>
			candidate.fromId === fromId && isMonitorRoute(candidate) && candidate.mainOutput !== true,
	);
	// The switch carries no signal, but the displayed Monitor
	// state is enabled && !muted: a muted saved switch is OFF
	// on screen and must stay off in the engine copy too.
	return route != null && route.enabled && route.muted !== true
		? {...route, toId: MASTER_IN_ID, masterDestination: 'local-monitor' as const, gainDb: 0, muted: false, mainOutput: false}
		: null;
}

function neutralSettings(
	profile: StudioProfile,
	gate: number,
): StudioProfile['settings'] {
	const designated = profile.settings.audioShareOutput;
	const canonicalDesignated =
		designated == null
			? null
			: {
					...designated,
					...(() => {
						const canonical = canonicalCaptureSelection({
							inputKind: designated.inputKind,
							inputGroup: designated.group,
							targetProcessId: designated.targetProcessId,
							name: designated.name,
						});
						return {inputKind: canonical.inputKind, group: canonical.inputGroup};
					})(),
					// Keep exe name WITH PID: engine process-loopback
					// validation requires it (PID-reuse check) and refused
					// every spawn without it (app-output share 100% fail).
					// Engine suppression is PID-only when both PIDs exist.
					targetProcessName: designated.targetProcessName,
				};
	return {
		...profile.settings,
		audioShareOutput: canonicalDesignated,
		// Master is meter-only in the redesign: no hidden
		// Master gain/mute/Solo Safe may shape Master OUT.
		masterGainDb: 0,
		masterMuted: false,
		masterSoloSafe: false,
		// Fixed-track entry is centre-monoized in the engine;
		// the legacy channel selector is not a gate control.
		voiceInputChannel: 'stereo',
		// Plugin-latency compensation and insert freeze are
		// Gate 3 controls: before Gate 3 they have no displayed
		// effect and must not shape audio.
		latencyCompensationMs: gate >= 3 ? profile.settings.latencyCompensationMs : 0,
		mixerFrozenInsertEnabled:
			gate >= 3 ? profile.settings.mixerFrozenInsertEnabled : null,
	};
}

function fixedTrack(profile: StudioProfile): {source: StudioSource; strip: ChannelStrip} {
	const savedSource = findFixedTrackSource(profile);
	const source: StudioSource = {
		...(savedSource ?? {
			id: FIXED_TRACK_SOURCE_ID,
			kind: 'voice-mic' as const,
			name: 'Mic',
			enabled: true,
			deviceId: profile.voiceFx.inputDeviceId ?? null,
			channelPairStart: 0,
		}),
		// The fixed track has no displayed on/off or input-kind
		// selector: a hidden saved disabled state must not
		// silently block the only send.
		enabled: true,
		channelPairStart: 0,
		inputKind: undefined,
		inputGroup: undefined,
		targetProcessId: null,
		targetProcessName: null,
	};
	const savedStrip = findFixedTrackStrip(profile);
	const strip: ChannelStrip = {
		...(savedStrip ?? {
			sourceId: source.id,
			gainDb: 0,
			muted: false,
			solo: false,
			pan: 0,
			preampPercent: 100,
		}),
		sourceId: source.id,
		// The fixed chain is voiceFx.vst3Slots; a strip-level
		// inserts field on the fixed strip is never a second chain.
		inserts: undefined,
		// Track OFF is not displayed for the fixed track.
		inactive: false,
		// Fixed track is mono (centre-monoized at entry): single
		// pan only, no hidden dual-pan state.
		panLeft: undefined,
		panRight: undefined,
	};
	return {source, strip};
}

export function projectRuntimeProfile(
	profile: StudioProfile,
	gate: number = VOICE_SEND_GATE,
): StudioProfile {
	if (gate < 1) return profile;
	const fixed = fixedTrack(profile);
	const fixedMain: Route = {
		id: 'route-mic-master',
		fromId: fixed.source.id,
		toId: MASTER_IN_ID,
		enabled: true,
		gainDb: 0,
		mainOutput: true,
	};
	const pluginsWired = gate >= 3;
	const base = {
		...profile,
		voiceFx: {
			inputDeviceId: fixed.source.deviceId ?? profile.voiceFx.inputDeviceId ?? null,
			// Gate 3: the fixed track's displayed chain is the
			// voiceFx slot list, exactly as shown. Before Gate 3
			// hidden inserts must not sound.
			vst3Slots: pluginsWired ? profile.voiceFx.vst3Slots.slice(0, 16) : [],
			bypassed: pluginsWired ? profile.voiceFx.bypassed : true,
		},
		// Master has no plugin mechanism in the redesign: saved
		// Master inserts are preserved in the profile, never
		// displayed and never routed.
		masterInserts: [],
		discord: {
			...profile.discord,
			gainDb: gate >= 4 ? Math.max(-60, Math.min(12, profile.discord.gainDb || 0)) : 0,
		},
		settings: neutralSettings(profile, gate),
	};
	if (gate === 1) {
		const routes: Array<Route> = [fixedMain];
		// Local Monitor switch projected only for the fixed
		// track (its displayed Monitor button); a saved switch
		// on a hidden strip/bus cannot produce unexplained
		// local audio.
		const monitor = monitorSwitchRoute(profile, fixed.source.id);
		if (monitor != null) routes.push(monitor);
		return {
			...base,
			sources: [fixed.source],
			strips: [{...fixed.strip, soloSafe: false}],
			buses: [],
			routes,
		};
	}
	// Gate 2+ minimal configuration. Selection mirrors the
	// renderer display (MinimalMixer.ts): first mixer-input
	// strip is the additional track, first bus is the stereo
	// Bus; defaults are synthesized when absent so the engine
	// graph matches the displayed strips before any edit
	// materializes them into the saved profile.
	const savedAdditional = findAdditionalInputSource(profile);
	// Unassigned additional input (no device, no target app)
	// stays unassigned: inventing a render-loopback selection
	// made the engine capture the default output from the
	// start. Canonical kind+group only for a real selection.
	const additionalAssigned =
		(savedAdditional?.deviceId != null && savedAdditional.deviceId !== '') ||
		savedAdditional?.targetProcessId != null;
	const canonicalAdditional = additionalAssigned
		? canonicalCaptureSelection({
				inputKind: savedAdditional?.inputKind ?? null,
				inputGroup: savedAdditional?.inputGroup ?? null,
				targetProcessId: savedAdditional?.targetProcessId ?? null,
				name: savedAdditional?.name ?? null,
				deviceName: savedAdditional?.deviceName ?? null,
			})
		: null;
	const additionalSource: StudioSource = {
		...(savedAdditional ?? {
			id: ADDITIONAL_INPUT_ID,
			kind: 'mixer-input' as const,
			name: 'In1',
			enabled: true,
			deviceId: null,
			channelPairStart: 0,
			// Unassigned (see above): no kind/group invented.
			targetProcessId: null,
			targetProcessName: null,
			deviceName: null,
		}),
		// No In on/off control is displayed for the additional
		// track (output OFF / mute / track-off are the visible
		// silences), so a saved enabled=false must not be a
		// hidden silence factor: the displayed additional input
		// is treated as enabled, matching the display selection
		// (MinimalMixer.ts). The saved value is preserved in
		// the profile; only this runtime copy is normalized.
		enabled: true,
		// Canonical kind+group pair so the engine opens the
		// displayed capture (group-only process, capture-group
		// legacy kind) instead of guessing from one half.
		// Unassigned carries neither: the engine captures
		// nothing until the user selects an input.
		inputKind: canonicalAdditional?.inputKind,
		inputGroup: canonicalAdditional?.inputGroup,
		// Keep exe name WITH PID (engine validation requires
		// it; suppression PID-only when both PIDs exist).
		targetProcessName: savedAdditional?.targetProcessName ?? null,
	};
	const savedAdditionalStrip = profile.strips.find(
		(strip) => strip.sourceId === additionalSource.id,
	);
	const additionalStrip: ChannelStrip = {
		...(savedAdditionalStrip ?? {
			sourceId: additionalSource.id,
			gainDb: 0,
			muted: false,
			solo: false,
			pan: 0,
			preampPercent: 100,
		}),
		sourceId: additionalSource.id,
		// Stereo track: the legacy single pan is not displayed
		// (dual pan is), so it must not shape audio as a hidden
		// balance. Saved value is preserved in the profile.
		pan: 0,
		inserts: pluginsWired
			? (savedAdditionalStrip?.inserts ?? []).slice(0, 16)
			: undefined,
		// Stereo track: dual pan defaults L100/R100.
		panLeft: savedAdditionalStrip?.panLeft ?? -1,
		panRight: savedAdditionalStrip?.panRight ?? 1,
	};
	const bus: StereoBus = selectStereoBus(profile.buses, additionalSource.id);
	const normalizedBus: StereoBus = {
		...bus,
		// Same hidden-balance neutralization as the additional
		// track: Bus pan is dual pan only.
		pan: 0,
		inserts: pluginsWired ? (bus.inserts ?? []).slice(0, 16) : undefined,
		panLeft: bus.panLeft ?? -1,
		panRight: bus.panRight ?? 1,
	};
	// Fixed -> Bus send: the one saved send route, or a
	// synthesized silent send. Extra saved sends from the
	// fixed track are preserved in the profile, not routed.
	const savedSend = profile.routes.find(
		(route) =>
			route.fromId === fixed.source.id &&
			route.toId === bus.id &&
			route.mainOutput !== true &&
			!isMonitorRoute(route),
	);
	const fixedSend: Route = savedSend ?? {
		id: FIXED_BUS_SEND_ROUTE_ID,
		fromId: fixed.source.id,
		toId: bus.id,
		enabled: true,
		gainDb: SEND_SILENT_GAIN_DB,
		followMainPan: false,
		pan: 0,
		muted: false,
	};
	const routes: Array<Route> = [fixedMain, fixedSend];
	// Additional main output: exactly Master, Bus or OFF.
	// Route gain/pan are not displayed controls, so they are
	// normalized; the strip fader/pan shape the level.
	const additionalOutput = resolveAdditionalOutput(profile.routes, additionalSource.id, bus.id);
	if (additionalOutput !== 'off') {
		routes.push({
			id: `route-${additionalSource.id}-main`,
			fromId: additionalSource.id,
			toId: additionalOutput === 'bus' ? bus.id : MASTER_IN_ID,
			enabled: true,
			gainDb: 0,
			followMainPan: true,
			pan: 0,
			muted: false,
			mainOutput: true,
		});
	}
	// Bus output is fixed to Master.
	routes.push({
		id: `route-${bus.id}-master`,
		fromId: bus.id,
		toId: MASTER_IN_ID,
		enabled: true,
		gainDb: 0,
		mainOutput: true,
	});
	for (const fromId of [fixed.source.id, additionalSource.id, bus.id]) {
		const monitor = monitorSwitchRoute(profile, fromId);
		if (monitor != null) routes.push(monitor);
	}
	return {
		...base,
		sources: [fixed.source, additionalSource],
		strips: [fixed.strip, additionalStrip],
		buses: [normalizedBus],
		routes,
	};
}
