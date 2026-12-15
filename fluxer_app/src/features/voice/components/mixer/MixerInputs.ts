// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Adding mixer input strips and buses.
 *
 * Multiple inputs are first-class: each mixer input owns its
 * source, strip and routes (engine cap MAX_MIXER_INPUTS = 8).
 * A new input strip's main OUT is Master, so choosing its IN
 * (device / output loopback / app output) sounds immediately;
 * rerouting to a bus is one OUT change. Buses are generic and
 * identical: a new bus starts empty with no route in or out.
 * Structural types only, unit-testable without the strip UI.
 */

export const MAX_MIXER_INPUTS = 8;
export const MAX_MIXER_BUSES = 64;

export interface MixerInputSourceLike {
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

export interface MixerInputStripLike {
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
}

export interface MixerInputBusLike {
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
}

export interface MixerInputRouteLike {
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

export interface MixerInputsProfileLike {
	sources: Array<MixerInputSourceLike>;
	strips: Array<MixerInputStripLike>;
	buses: Array<MixerInputBusLike>;
	routes: Array<MixerInputRouteLike>;
}

export function mixerInputCount(profile: MixerInputsProfileLike): number {
	return profile.sources.filter((source) => source.kind === 'mixer-input').length;
}

function nextNumberedId(existing: ReadonlySet<string>, prefix: string): number {
	let n = 1;
	while (existing.has(`${prefix}-${n}`)) n += 1;
	return n;
}

function nextFreeName(existing: ReadonlySet<string>, base: string): string {
	if (!existing.has(base)) return base;
	let n = 2;
	while (existing.has(`${base} ${n}`)) n += 1;
	return `${base} ${n}`;
}

/**
 * Append a mixer input strip (InN) after the Mic strip, main
 * OUT = Master. Returns the new source id, or null at the cap.
 * The IN device is chosen afterwards in the strip I/O selector;
 * until then the strip is silent but routed, never dead-ended.
 */
export function addMixerInput(profile: MixerInputsProfileLike): string | null {
	if (mixerInputCount(profile) >= MAX_MIXER_INPUTS) return null;
	const ids = new Set([
		...profile.sources.map((source) => source.id),
		...profile.buses.map((bus) => bus.id),
	]);
	const n = nextNumberedId(ids, 'input');
	const id = `input-${n}`;
	const names = new Set(profile.sources.map((source) => source.name));
	const name = nextFreeName(names, `In${n}`);
	const source: MixerInputSourceLike = {
		id,
		kind: 'mixer-input',
		name,
		enabled: true,
		deviceId: null,
		inputKind: 'wasapi-loopback',
		inputGroup: 'render-loopback',
		targetProcessId: null,
		targetProcessName: null,
		deviceName: null,
		channelPairStart: 0,
	};
	const strip: MixerInputStripLike = {
		sourceId: id,
		gainDb: 0,
		muted: false,
		solo: false,
		pan: 0,
		panLeft: -1,
		panRight: 1,
		preampPercent: 100,
	};
	// Insert after the voice strip (leftmost Mic), keeping any
	// existing input order; sources mirror strip order.
	const voiceIndex = profile.strips.findIndex((candidate) => {
		const kind = profile.sources.find((s) => s.id === candidate.sourceId)?.kind;
		return kind === 'voice-mic' || kind === 'microphone';
	});
	let insertAt = profile.strips.length;
	if (voiceIndex >= 0) {
		insertAt = voiceIndex + 1;
		while (
			insertAt < profile.strips.length &&
			profile.sources.find((s) => s.id === profile.strips[insertAt]?.sourceId)?.kind ===
				'mixer-input'
		) {
			insertAt += 1;
		}
	}
	profile.strips.splice(insertAt, 0, strip);
	const sourceInsertAt =
		insertAt < profile.strips.length - 1
			? profile.sources.findIndex((s) => s.id === profile.strips[insertAt + 1]?.sourceId)
			: profile.sources.length;
	profile.sources.splice(sourceInsertAt < 0 ? profile.sources.length : sourceInsertAt, 0, source);
	profile.routes.push({
		id: `route-${id}-master`,
		fromId: id,
		toId: 'master-in',
		enabled: true,
		gainDb: 0,
		followMainPan: true,
		pan: 0,
		muted: false,
		mainOutput: true,
	});
	return id;
}

/**
 * Append a generic bus (BusN), empty, no routes. Returns the
 * new bus id, or null at the cap.
 */
export function addMixerBus(profile: MixerInputsProfileLike): string | null {
	if (profile.buses.length >= MAX_MIXER_BUSES) return null;
	const ids = new Set([
		...profile.sources.map((source) => source.id),
		...profile.buses.map((bus) => bus.id),
	]);
	const n = nextNumberedId(ids, 'bus');
	const id = `bus-${n}`;
	const names = new Set(profile.buses.map((bus) => bus.name));
	profile.buses.push({
		id,
		name: nextFreeName(names, `Bus${n}`),
		gainDb: 0,
		muted: false,
		solo: false,
		pan: 0,
		panLeft: -1,
		panRight: 1,
		preampPercent: 100,
	});
	return id;
}
