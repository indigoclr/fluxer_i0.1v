// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Gate 2/3 minimal mixer view: fixed track + one stereo
 * additional-input track + one stereo Bus + Master (meter only).
 * Gate 3 adds the three tracks' insert chains to the view.
 *
 * The saved profile may still carry the old many-track/many-bus
 * structure. Those assignments are preserved in the profile but
 * are neither displayed nor routed (their inserts included):
 * this module selects the one
 * additional input (first mixer-input strip) and the one Bus
 * (first non-reserved bus), synthesizing defaults when the
 * profile has none yet, and normalizes the only routes Gate 2
 * wires:
 *
 *   fixed --main--> Master        fixed --send--> Bus (post-fader,
 *   additional --main--> Master | Bus | OFF   starts silent)
 *   Bus --main--> Master
 *
 * The main process applies the identical selection in
 * fluxer_desktop/src/studio/RuntimeProfile.ts; the two must move
 * together so what is displayed is what sounds.
 */

import {STEREO_BUS_DISPLAY_NAME} from '@fluxer/desktop_ipc/src/DesktopLabels';
import {canonicalAudioShareOutputKind} from '@app/features/voice/components/mixer/AudioShareOutput';
import {MASTER_IN_ID} from '@app/features/voice/components/mixer/MixerDestinations';

export {STEREO_BUS_DISPLAY_NAME};

/**
 * Warning text for the selected additional input, or null in the
 * normal state. Every enumerated input carries an informational
 * note (what it is, the ASIO blind spot, pair guidance); that
 * note is not a fault, and putting it in the strip warnings lit
 * the ! badge permanently for every normal selection. Only an
 * unsupported selection (virtual device: never captured) is a
 * warning. Actual silence / capture failure arrive as engine
 * silence warnings with their own reasons.
 */
export function selectedInputWarning(input: {
	inputKind?: string | null;
	note?: string | null;
} | null | undefined): string | null {
	if (input == null) return null;
	if (input.inputKind === 'virtual-device') {
		return input.note ?? '仮想デバイスは非対応です。IFループバック入力ペアかアプリ出力を選んでください。';
	}
	return null;
}


// Structural profile shapes (subset of ChannelStrip's
// MixerProfileLike), declared here so this module stays
// unit-testable without importing the strip component.
export interface MixerSourceLike {
	id: string;
	kind: string;
	name: string;
	enabled: boolean;
	deviceId?: string | null;
	inputKind?: string;
	inputGroup?: string;
	targetProcessId?: number | null;
	targetProcessName?: string | null;
	deviceName?: string | null;
	channelPairStart?: number;
}

export interface MixerInsertSlotLike {
	id: string;
	name: string;
	enabled: boolean;
	bypassed: boolean;
	classId?: string | null;
	path?: string;
	stateBase64?: string | null;
	builtinKind?: 'gate' | 'eq' | 'compressor' | 'gain' | null;
	builtinParams?: Record<string, number | boolean>;
	empty?: boolean;
}

export interface MixerStripLike {
	sourceId: string;
	gainDb: number;
	muted: boolean;
	solo: boolean;
	pan: number;
	panLeft?: number;
	panRight?: number;
	preampPercent?: number;
	soloSafe?: boolean;
	color?: string | null;
	inactive?: boolean;
	/** Gate 3 insert chain (additional track; fixed uses voiceFx). */
	inserts?: Array<MixerInsertSlotLike>;
}

export interface MixerBusLike {
	id: string;
	name: string;
	gainDb: number;
	muted: boolean;
	solo: boolean;
	pan: number;
	panLeft?: number;
	panRight?: number;
	soloSafe?: boolean;
	preampPercent?: number;
	color?: string | null;
	inactive?: boolean;
	/** Gate 3 insert chain. */
	inserts?: Array<MixerInsertSlotLike>;
}

export interface MixerRouteLike {
	id: string;
	fromId: string;
	toId: string;
	enabled: boolean;
	gainDb: number;
	followMainPan?: boolean;
	pan?: number;
	muted?: boolean;
	mainOutput?: boolean;
	masterDestination?: string;
}

export interface MixerProfileLike {
	sources: Array<MixerSourceLike>;
	strips: Array<MixerStripLike>;
	buses: Array<MixerBusLike>;
	routes: Array<MixerRouteLike>;
	voiceFx: {inputDeviceId?: string | null; vst3Slots?: Array<MixerInsertSlotLike>; bypassed?: boolean};
}

export const FIXED_TRACK_SOURCE_ID = 'voice-mic';
export const ADDITIONAL_INPUT_ID = 'input-1';
export const STEREO_BUS_ID = 'bus-1';
export const FIXED_BUS_SEND_ROUTE_ID = 'route-fixed-bus-send';
/** New sends start silent (-inf sentinel in route gain). */
export const SEND_SILENT_GAIN_DB = -60;


export type AdditionalOutput = 'master' | 'bus' | 'off';

/**
 * Whether the fixed -> Bus1 send actually reaches Master OUT
 * audibly (so Master-direct and Bus1 copies really sum). The
 * doubling warning must not light when any leg is silent in
 * the real state: send / fixed strip / Bus1 muted, at -60 dB
 * or inactive, a 0% input preamp on the fixed strip or Bus1,
 * the fixed source disabled, or solo-in-place gating the
 * fixed track (another audible solo while the fixed track is
 * neither soloed nor Solo Safe; a soloed Bus1 still receives
 * the send but the Master-direct copy is gated, so the two
 * copies do not sum). Lighting the ! badge for a state that
 * cannot sound is the always-on warning this guards against.
 */
export function fixedSendAudible(selection: MinimalMixerSelection): boolean {
	const {fixedSend, fixedSource, fixedStrip, additionalSource, additionalStrip, additionalOutput, bus} = selection;
	const legsAudible =
		fixedSend.enabled &&
		fixedSend.muted !== true &&
		fixedSend.gainDb > SEND_SILENT_GAIN_DB &&
		fixedSource.enabled &&
		!fixedStrip.muted &&
		fixedStrip.gainDb > SEND_SILENT_GAIN_DB &&
		fixedStrip.inactive !== true &&
		(fixedStrip.preampPercent ?? 100) > 0 &&
		!bus.muted &&
		bus.gainDb > SEND_SILENT_GAIN_DB &&
		bus.inactive !== true &&
		(bus.preampPercent ?? 100) > 0;
	if (!legsAudible) return false;
	if (fixedStrip.solo || fixedStrip.soloSafe === true) return true;
	const busSoloAudible = bus.solo && !bus.muted && bus.inactive !== true;
	const additionalSoloAudible =
		additionalStrip.solo &&
		!additionalStrip.muted &&
		additionalStrip.inactive !== true &&
		additionalStrip.gainDb > SEND_SILENT_GAIN_DB &&
		additionalOutput !== 'off' &&
		additionalSource.enabled;
	return !busSoloAudible && !additionalSoloAudible;
}


export interface MinimalMixerSelection {
	fixedSource: MixerSourceLike;
	fixedStrip: MixerStripLike;
	additionalSource: MixerSourceLike;
	additionalStrip: MixerStripLike;
	bus: MixerBusLike;
	/** Fixed -> Bus send route (saved, or synthesized silent). */
	fixedSend: MixerRouteLike;
	additionalOutput: AdditionalOutput;
}

function isFixedSource(source: MixerSourceLike): boolean {
	return source.kind === 'voice-mic' || source.kind === 'microphone';
}

export function defaultAdditionalSource(): MixerSourceLike {
	return {
		id: ADDITIONAL_INPUT_ID,
		kind: 'mixer-input',
		name: 'In1',
		enabled: true,
		// Unassigned: no device and no kind/group. Inventing a
		// render-loopback selection here made the engine open
		// the default output loopback (deviceId null) from the
		// start, so In1 looked routed before any selection.
		deviceId: null,
		targetProcessId: null,
		targetProcessName: null,
		deviceName: null,
		channelPairStart: 0,
	};
}

export function defaultAdditionalStrip(sourceId: string): MixerStripLike {
	return {
		sourceId,
		gainDb: 0,
		muted: false,
		solo: false,
		pan: 0,
		panLeft: -1,
		panRight: 1,
		preampPercent: 100,
	};
}

export function defaultStereoBus(id: string = STEREO_BUS_ID): MixerBusLike {
	return {
		id,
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

export function defaultFixedSend(fixedId: string, busId: string): MixerRouteLike {
	return {
		id: FIXED_BUS_SEND_ROUTE_ID,
		fromId: fixedId,
		toId: busId,
		enabled: true,
		gainDb: SEND_SILENT_GAIN_DB,
		followMainPan: false,
		pan: 0,
		muted: false,
	};
}

function isMonitorRoute(route: MixerRouteLike): boolean {
	return (
		route.toId === 'local-monitor' ||
		(route.toId === MASTER_IN_ID && route.masterDestination === 'local-monitor')
	);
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
 * The one stereo Bus, mirroring the engine/RuntimeProfile
 * selection: first saved bus whose id is not reserved and not
 * the additional input's id; synthesized bus-1 (bus-2 when the
 * additional input already owns bus-1) when none qualifies.
 * The returned copy always carries the unified display name
 * (STEREO_BUS_DISPLAY_NAME): the Bus strip IN row, send
 * destination and output choice all read this name, so they
 * agree with the backend notation. The saved bus name and id
 * in the profile are preserved untouched; only this display
 * copy is renamed.
 */
export function selectStereoBus(
	buses: ReadonlyArray<MixerBusLike>,
	additionalId: string,
): MixerBusLike {
	const saved = buses.find((bus) => !RESERVED_BUS_IDS.has(bus.id) && bus.id !== additionalId);
	if (saved != null) return {...saved, name: STEREO_BUS_DISPLAY_NAME};
	return defaultStereoBus(additionalId === STEREO_BUS_ID ? 'bus-2' : STEREO_BUS_ID);
}

/**
 * Apply the additional track's main output (Master/Bus/OFF) to
 * draft routes. Exactly one main route remains: extras are
 * demoted (preserved as disabled sends), the selected route is
 * enabled AND unmuted (a legacy muted main must not leave the
 * selector dead), and OFF disables every main so none revives.
 */
export function applyAdditionalOutput(
	routes: Array<MixerRouteLike>,
	additionalId: string,
	destId: string | null,
): void {
	const mains = routes.filter((route) => route.fromId === additionalId && route.mainOutput === true);
	if (destId == null) {
		// OFF keeps exactly one (disabled) main; extras are
		// demoted+disabled so a saved profile never retains
		// several main routes that could revive the track.
		mains.forEach((main, index) => {
			if (index > 0) main.mainOutput = false;
			main.enabled = false;
			main.muted = true;
		});
		return;
	}
	const [first, ...extras] = mains;
	for (const extra of extras) {
		extra.mainOutput = false;
		extra.enabled = false;
	}
	if (first != null) {
		first.toId = destId;
		first.enabled = true;
		first.muted = false;
		first.gainDb = 0;
		first.followMainPan = true;
		first.pan = 0;
		delete first.masterDestination;
		return;
	}
	const send = routes.find(
		(route) => route.fromId === additionalId && route.toId === destId && !isMonitorRoute(route),
	);
	if (send != null) {
		send.mainOutput = true;
		send.enabled = true;
		send.muted = false;
		send.gainDb = 0;
		send.followMainPan = true;
		send.pan = 0;
		delete send.masterDestination;
		return;
	}
	routes.push({
		id: `route-${additionalId}-main`,
		fromId: additionalId,
		toId: destId,
		enabled: true,
		gainDb: 0,
		followMainPan: true,
		pan: 0,
		muted: false,
		mainOutput: true,
	});
}

/** The additional track's one main output, as displayed/wired. */
export function resolveAdditionalOutput(
	routes: ReadonlyArray<MixerRouteLike>,
	additionalId: string,
	busId: string,
): AdditionalOutput {
	const main = routes.find((route) => route.fromId === additionalId && route.mainOutput === true);
	if (main == null || !main.enabled || main.muted === true) return 'off';
	if (main.toId === busId) return 'bus';
	if (main.toId === MASTER_IN_ID && main.masterDestination !== 'local-monitor') return 'master';
	// A saved main route to a hidden bus/destination is preserved
	// in the profile but sounds nowhere: display OFF.
	return 'off';
}

export function selectMinimalMixer(profile: MixerProfileLike): MinimalMixerSelection {
	const savedFixedSource =
		profile.sources.find((source) => source.id === FIXED_TRACK_SOURCE_ID) ??
		profile.sources.find(isFixedSource) ?? {
			id: FIXED_TRACK_SOURCE_ID,
			kind: 'voice-mic',
			name: 'Mic',
			enabled: true,
			deviceId: profile.voiceFx.inputDeviceId ?? null,
			channelPairStart: 0,
		};
	// Display copy only (see additionalSource below): no In
	// on/off is displayed, so enabled=false never silences the
	// displayed fixed track; the saved value is preserved.
	const fixedSource = {...savedFixedSource, enabled: true};
	const fixedStrip =
		profile.strips.find((strip) => strip.sourceId === fixedSource.id) ?? {
			sourceId: fixedSource.id,
			gainDb: 0,
			muted: false,
			solo: false,
			pan: 0,
			preampPercent: 100,
		};
	const additionalStripSaved = profile.strips.find((strip) => {
		const source = profile.sources.find((candidate) => candidate.id === strip.sourceId);
		return source?.kind === 'mixer-input';
	});
	const savedAdditionalSource =
		(additionalStripSaved != null
			? profile.sources.find((source) => source.id === additionalStripSaved.sourceId)
			: undefined) ??
		profile.sources.find((source) => source.kind === 'mixer-input') ??
		defaultAdditionalSource();
	// No In on/off control is displayed for the minimal tracks
	// (output OFF / mute / track-off are the visible silences),
	// so a saved enabled=false must not be a hidden silence
	// factor: the displayed additional input is treated as
	// enabled, exactly as the runtime projection treats it
	// (RuntimeProfile.ts) and as the engine captures it. The
	// saved value itself is preserved untouched in the profile;
	// only this display selection copy is normalized. The
	// fixed track follows the same rule.
	const additionalSource = {...savedAdditionalSource, enabled: true};
	const additionalStrip =
		profile.strips.find((strip) => strip.sourceId === additionalSource.id) ??
		defaultAdditionalStrip(additionalSource.id);
	const bus = selectStereoBus(profile.buses, additionalSource.id);
	const fixedSend =
		profile.routes.find(
			(route) =>
				route.fromId === fixedSource.id &&
				route.toId === bus.id &&
				route.mainOutput !== true &&
				!isMonitorRoute(route),
		) ?? defaultFixedSend(fixedSource.id, bus.id);
	return {
		fixedSource,
		fixedStrip,
		additionalSource,
		additionalStrip,
		bus,
		fixedSend,
		additionalOutput: resolveAdditionalOutput(profile.routes, additionalSource.id, bus.id),
	};
}

/**
 * Display profile for the strip bank: only the minimal tracks
 * and the routes the minimal configuration wires. Edits still land on the saved
 * profile draft (see ensureMinimalMixerEntities), so hidden
 * assignments survive untouched.
 */
export function minimalMixerProfileView<P extends MixerProfileLike>(profile: P): P {
	const selection = selectMinimalMixer(profile);
	const routes: Array<MixerRouteLike> = [
		{
			id: 'route-mic-master',
			fromId: selection.fixedSource.id,
			toId: MASTER_IN_ID,
			enabled: true,
			gainDb: 0,
			mainOutput: true,
		},
		selection.fixedSend,
	];
	if (selection.additionalOutput !== 'off') {
		routes.push({
			id: `route-${selection.additionalSource.id}-main`,
			fromId: selection.additionalSource.id,
			toId: selection.additionalOutput === 'bus' ? selection.bus.id : MASTER_IN_ID,
			enabled: true,
			gainDb: 0,
			followMainPan: true,
			pan: 0,
			muted: false,
			mainOutput: true,
		});
	}
	routes.push({
		id: `route-${selection.bus.id}-master`,
		fromId: selection.bus.id,
		toId: MASTER_IN_ID,
		enabled: true,
		gainDb: 0,
		mainOutput: true,
	});
	// Local Monitor switches for the displayed tracks only.
	for (const fromId of [selection.fixedSource.id, selection.additionalSource.id, selection.bus.id]) {
		const monitor = profile.routes.find(
			(route) => route.fromId === fromId && isMonitorRoute(route) && route.mainOutput !== true,
		);
		if (monitor != null) routes.push(monitor);
	}
	return {
		...profile,
		sources: [selection.fixedSource, selection.additionalSource],
		strips: [selection.fixedStrip, selection.additionalStrip],
		buses: [selection.bus],
		routes,
	};
}

/**
 * Materialize the synthesized minimal entities into a profile
 * draft before an edit mutates them, so the first fader/input/
 * send change persists the additional track, Bus and fixed send
 * instead of editing a display-only copy. Existing entities and
 * hidden assignments are never retargeted or deleted here.
 */
export function ensureMinimalMixerEntities(draft: MixerProfileLike): MinimalMixerSelection {
	const selection = selectMinimalMixer(draft);
	if (!draft.sources.some((source) => source.id === selection.fixedSource.id)) {
		draft.sources.push({...selection.fixedSource});
	}
	if (!draft.strips.some((strip) => strip.sourceId === selection.fixedSource.id)) {
		draft.strips.push({...selection.fixedStrip});
	}
	if (!draft.sources.some((source) => source.id === selection.additionalSource.id)) {
		draft.sources.push({...selection.additionalSource});
	}
	if (!draft.strips.some((strip) => strip.sourceId === selection.additionalSource.id)) {
		draft.strips.push({...selection.additionalStrip});
	}
	if (!draft.buses.some((bus) => bus.id === selection.bus.id)) {
		draft.buses.push({...selection.bus});
	}
	if (!draft.routes.some((route) => route.id === selection.fixedSend.id)) {
		draft.routes.push({...selection.fixedSend});
	}
	return selection;
}

/**
 * True when the additional input captures a render endpoint and
 * reaches Master: Fluxer's own playback (remote voice, local
 * Monitor/mic-test return of Master OUT) is recaptured, closing
 * a self-capture feedback loop. The assignment stays; the
 * engine caps the effective gain and the UI warns with the path
 * and a one-click mute (the strip M button). Process loopback
 * excludes the own process tree and never self-captures.
 */
export function additionalSelfCaptures(selection: MinimalMixerSelection): boolean {
	const source = selection.additionalSource;
	// Canonical kind+group, same as capture opening: a legacy
	// group-less 'wasapi-loopback' on a capture endpoint
	// (Loopback / Stereo Mix / TotalMix name) is capture, not
	// render, and must not warn/cap as self-capture.
	const renderLoopback =
		canonicalAudioShareOutputKind({
			group: source.inputGroup,
			inputKind: source.inputKind,
			targetProcessId: source.targetProcessId,
			name: source.name,
			deviceName: source.deviceName,
		}).group === 'render-loopback';
	return (
		renderLoopback &&
		source.enabled &&
		source.deviceId != null &&
		source.deviceId !== '' &&
		selection.additionalOutput !== 'off' &&
		!selection.additionalStrip.muted &&
		selection.additionalStrip.inactive !== true
	);
}

/** Effective-gain cap for feedback / self-capture loops (dB).
 * Mirrors FEEDBACK_LOOP_GAIN_CAP_DB in BusInput.ts / Mixer.ts;
 * duplicated as a literal here to keep this module import-light
 * for the panel warning (the values must move together). */
export const SELF_CAPTURE_GAIN_CAP_DB = -12;

export interface SelfCaptureGain {
	/** Path gain before the cap: additional preamp + built-in
	 * insert gain + fader (+ Bus preamp + built-in insert gain
	 * + fader when routed through the Bus). Master is meter-only
	 * (0 dB), the minimal main route is unity, so neither adds
	 * a stage. External VST3 internal gain is not in the
	 * profile and is not in this number; the engine bounds it
	 * dynamically at the chain output (LoopGainGuard), so the
	 * effective value below still holds with external slots. */
	savedDb: number;
	/** Gain actually applied after the feedback cap. */
	effectiveDb: number;
	capDb: number;
	/** An enabled external VST3 slot sits on the loop path: its
	 * internal gain is measured/limited by the engine guard. */
	externalGuarded: boolean;
}

function preampDb(percent: number | undefined): number {
	const value = percent ?? 100;
	return value > 0 ? 20 * Math.log10(value / 100) : -60;
}

/** Worst-case built-in insert gain of one slot, mirroring
 * config.rs builtin_insert_gain_db: EQ output trim plus every
 * enabled peaking section's positive gain, compressor makeup,
 * iLIMIT gain, gate never above unity. External slots add 0
 * here (guarded dynamically in the engine). */
export function builtinInsertGainDb(slot: MixerInsertSlotLike): number {
	if (!slot.enabled || slot.bypassed || slot.builtinKind == null) return 0;
	const params = slot.builtinParams ?? {};
	const num = (key: string): number => {
		const value = params[key];
		return typeof value === 'number' && Number.isFinite(value) ? value : 0;
	};
	switch (slot.builtinKind) {
		case 'eq': {
			let total = num('outputTrimDb');
			for (const section of [1, 2, 3]) {
				if (params[`section${section}Enabled`] === true && num(`section${section}Type`) === 1) {
					total += Math.max(0, num(`section${section}GainDb`));
				}
			}
			return total;
		}
		case 'compressor':
			return num('makeupDb');
		case 'gain':
			return num('gainDb');
		case 'gate':
			return 0;
	}
}

function chainInsertGainDb(slots: Array<MixerInsertSlotLike> | undefined): number {
	return (slots ?? []).reduce((sum, slot) => sum + builtinInsertGainDb(slot), 0);
}

function chainHasEnabledExternal(slots: Array<MixerInsertSlotLike> | undefined): boolean {
	return (slots ?? []).some(
		(slot) => slot.enabled && !slot.bypassed && slot.builtinKind == null && slot.empty !== true,
	);
}

/**
 * Current self-capture path gain for the panel warning, or null
 * when the additional input does not self-capture. The engine
 * caps the whole loop at SELF_CAPTURE_GAIN_CAP_DB across every
 * gain stage, so the displayed effective value is the capped
 * total, never just the route gain.
 */
export function additionalSelfCaptureGain(selection: MinimalMixerSelection): SelfCaptureGain | null {
	if (!additionalSelfCaptures(selection)) return null;
	const strip = selection.additionalStrip;
	let savedDb =
		preampDb(strip.preampPercent) + chainInsertGainDb(strip.inserts) + strip.gainDb;
	let externalGuarded = chainHasEnabledExternal(strip.inserts);
	if (selection.additionalOutput === 'bus') {
		savedDb +=
			preampDb(selection.bus.preampPercent) +
			chainInsertGainDb(selection.bus.inserts) +
			selection.bus.gainDb;
		externalGuarded = externalGuarded || chainHasEnabledExternal(selection.bus.inserts);
	}
	return {
		savedDb,
		effectiveDb: Math.min(savedDb, SELF_CAPTURE_GAIN_CAP_DB),
		capDb: SELF_CAPTURE_GAIN_CAP_DB,
		externalGuarded,
	};
}
