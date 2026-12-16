// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared data model for the portable "studio" feature set: a
 * virtual stereo mixer with routing, direct-input insert chain,
 * generic mixer inputs and the Discord Bot. No scene system and
 * no dedicated DAW-share structure exist.
 *
 * Everything here is plain serializable data. The profile that holds it is
 * stored in the portable data directory (see ProfileStore.ts), never in a
 * host OS location, and secrets are referenced by name only — a bot token
 * or plugin licence must never be written into the profile as plain text.
 */

import {
	BUILTIN_PLUGIN_DISPLAY_NAMES,
	STEREO_BUS_DISPLAY_NAME,
} from '@fluxer/desktop_ipc/src/DesktopLabels';
import type {QualityTier} from '@electron/studio/QualityTier';

export const STUDIO_PROFILE_VERSION = 1;

/**
 * Profile caps, aligned with the native engine's measured limits
 * (config.rs: voice slots 16, strips/buses 64,
 * routes 256, blacklist 1024, mixer inputs 8) so nothing the UI
 * shows is silently ignored by the engine. ProfileStore clamps to
 * these and validateRouting warns at the cap; the scan cache cap
 * (4096, Vst3Host) and editor-position cap (512) live with their
 * owners. Presets/state caps bound profile size: an oversized
 * plugin state is dropped to null (slot kept), never truncated
 * mid-base64.
 */
export const VOICE_INSERT_CAPACITY = 16;
export const MAX_MIXER_INPUTS = 8;
export const MAX_SOURCES = 64;
export const MAX_STRIPS = 64;
export const MAX_BUSES = 64;
export const MAX_ROUTES = 256;
export const MAX_BLACKLIST_ENTRIES = 1024;
export const MAX_PLUGIN_STATE_BASE64_CHARS = 16 * 1024 * 1024;

export type StudioSourceKind =
	'voice-mic' | 'mixer-input' | 'display' | 'window' | 'application-audio' | 'system-audio' | 'camera' | 'microphone';

/**
 * The one transmitted routing destination is Master (a route to
 * MASTER_IN_ID with no masterDestination). The only label a
 * MasterIN route may carry is the legacy local Monitor route:
 * not an OUT system and not a cue send -- it only switches
 * local playback of Master OUT itself on, and carries no
 * signal. Legacy Voice/Live/Discord labels canonicalize to
 * Master in ProfileStore.
 */
export type MasterDestinationId = 'local-monitor';
/** Legacy destination ids, read once by migration only. */
export type StudioDestinationId = MasterDestinationId | 'fluxer-voice' | 'fluxer-live' | 'discord-bot';

/**
 * Master input node: the one gathering point and the only
 * transmitted OUT destination. The master strip's IN is fixed
 * to this node; every strip/bus main OUT and send offers buses
 * plus Master. Only Master routes enter the master stage
 * (master mute/fader -> master inserts A-E -> Master OUT, one
 * instance). Master OUT is ONE stereo signal: it is published
 * to Fluxer as a single stereo track (no Voice/Mix split, so
 * nothing is heard twice), sent to Discord voice, and listened
 * to locally by Monitor playback, the mic test and the master
 * meter. A legacy Monitor route only switches that local
 * listening on. Screen/app share audio is the sole exempt path.
 */
export const MASTER_IN_ID = 'master-in';

export interface StudioSource {
	readonly id: string;
	readonly kind: StudioSourceKind;
	readonly name: string;
	readonly enabled: boolean;
	/** Device / window / application identifier, when the kind needs one. */
	readonly deviceId: string | null;
	readonly channelPairStart: number;
	/** How this mixer input is captured (device / output loopback /
	 * app output). The source itself is the single record: there is
	 * no separate DAW-share structure. */
	readonly inputKind?: CaptureInputKind;
	readonly inputGroup?: ShareInputGroup;
	readonly targetProcessId?: number | null;
	readonly targetProcessName?: string | null;
	/** Last selected capture device display name (device identity only;
	 * never the strip display name nor the publish track name). */
	readonly deviceName?: string | null;
	// Legacy per-source trackName/trackEnabled/latencyCompensationMs
	// are read once by ProfileStore migration (trackName only to
	// unwind a device label into deviceName) and never re-saved:
	// the publish track is the single Master OUT track and
	// latency compensation is the single settings value.
}

export interface ChannelStrip {
	readonly sourceId: string;
	readonly gainDb: number;
	readonly muted: boolean;
	readonly solo: boolean;
	/** Solo Safe: stays audible while other strips are soloed. */
	readonly soloSafe?: boolean;
	/** Mono pan / stereo balance trim: -1..0..1. For stereo strips
	 * with panLeft/panRight this balance trim applies after the dual
	 * pans under the 0 dB balance law; migration folds any legacy
	 * pan-depth attenuation into this trim + gainDb, so old profiles
	 * sound identical with no legacy backup field. */
	readonly pan: number;
	/** Dual pan (stereo only): L channel position -1 (L100)..1 (R100). */
	readonly panLeft?: number;
	/** Dual pan (stereo only): R channel position -1 (L100)..1 (R100). */
	readonly panRight?: number;
	// Live output state is `routes` only; legacy monitor/
	// busAssignment editors are read once by migration, then deleted.
	/**
	 * Built-in input preamp (always present, not removable): linear
	 * gain 0-398%, default/unity 100% (50%=-6.0 dB, 150%=+3.5 dB,
	 * 200%=+6.0 dB, 398%=+12.0 dB, 0%=silence), at the strip input
	 * before inserts. It is the only always-on strip processor; the
	 * gate is an optional built-in insert (builtinKind 'gate') that
	 * can sit anywhere in the insert chain. Signal order: input ->
	 * input preamp -> inserts -> mute -> fader -> sends (fixed
	 * post-fader) -> output. There is no output preamp.
	 */
	readonly preampPercent?: number;
	/** Track colour (palette hex); absent/null = kind default. */
	readonly color?: string | null;
	/** Track off/inactive: no voice, capture/processing released, state preserved. Distinct from mute. */
	readonly inactive?: boolean;
	/** Insert chain (Gate 3): built-in + VST3 mixed, capacity 16.
	 * The fixed track's chain lives in voiceFx.vst3Slots for
	 * profile compatibility; the additional track uses this field.
	 * Hidden extra strips keep theirs saved but unrouted. */
	readonly inserts?: ReadonlyArray<Vst3PluginSlot>;
}

export interface StereoBus {
	readonly id: string;
	readonly name: string;
	readonly gainDb: number;
	readonly muted: boolean;
	readonly solo: boolean;
	/** Balance trim (see ChannelStrip.pan); dual pans below. */
	readonly pan: number;
	readonly panLeft?: number;
	readonly panRight?: number;
	/** Solo Safe: stays audible while other strips are soloed. */
	readonly soloSafe?: boolean;
	/** Built-in input preamp percent 0-398 (+12.0 dB max; unity 100). */
	readonly preampPercent?: number;
	readonly color?: string | null;
	readonly inactive?: boolean;
	/** Insert chain (Gate 3): built-in + VST3 mixed, capacity 16. */
	readonly inserts?: ReadonlyArray<Vst3PluginSlot>;
}

/**
 * A single send: source or bus -> bus or destination.
 * Send semantics follow the mixer UI: a newly created send starts at
 * -inf (gainDb <= -60). Every send is fixed post-fader (after mute,
 * fader and pan; Pre/Post switching was removed 2026-12-15 because
 * all audio passes through the mixer); send pan may follow main pan.
 */
export interface Route {
	readonly id: string;
	readonly fromId: string;
	readonly toId: string;
	readonly enabled: boolean;
	readonly gainDb: number;
	readonly followMainPan?: boolean;
	/** -1 (full left) .. 0 (centre) .. 1 (full right). */
	readonly pan?: number;
	readonly muted?: boolean;
	/** True for the strip/bus main-output assignment (I/O selector).
	 * Sends are routes without this flag; at most one per fromId. */
	readonly mainOutput?: boolean;
	/**
	 * Only for routes to MASTER_IN_ID: absent = Master, the one
	 * transmitted OUT. 'local-monitor' = legacy Monitor route:
	 * local Master OUT playback switch, carries no signal and
	 * never transmits. No other label exists.
	 */
	readonly masterDestination?: MasterDestinationId;
}

/**
 * Optional built-in insert plugins: four kinds —
 * an EQ of exactly three sections (each selectable HP / peaking / LP,
 * defaulting HP -> peaking -> LP), a soft-knee compressor, a gate
 * (threshold / attack / hold / release / range, stereo-linked,
 * usable at any position in the chain) and a gain (-inf to +48 dB)
 * with an integrated limiter section (off by default; ceiling /
 * threshold / release after the gain stage, optional true-peak
 * (TP) inter-sample detection). The former standalone
 * limiter and its upward compression were removed 2026-12-15;
 * existing limiter slots migrate to gain with the limiter on. The -90 dB bottom of the gate range
 * and of the gain knob is the -inf sentinel: exact silence in the
 * engine, displayed as -∞ (BUILTIN_MINUS_INF_DB). They
 * share the insert chain with VST3 slots (max 16 slots total), need
 * no plugin file, add zero latency (minimum-phase IIR / feedforward
 * dynamics, no lookahead) and can never crash or be blacklisted.
 * They are direct DSP nodes, not VST3 modules: no scan, helper
 * process, classId or blacklist path. Distinct from the always-on
 * strip preamps, which are not inserts.
 */
/** -inf sentinel for gate range / gain: exact silence, shown as -∞. */
export const BUILTIN_MINUS_INF_DB = -90;

export type BuiltinPluginKind = 'eq' | 'compressor' | 'gate' | 'gain';

export type BuiltinPluginParams = Readonly<Record<string, number | boolean>>;

export interface BuiltinPluginDef {
	readonly kind: BuiltinPluginKind;
	/** Display name used as the slot name. */
	readonly label: string;
	readonly description: string;
	/** Built-ins are zero-latency by construction. */
	readonly latencySamples: 0;
}

export const BUILTIN_PLUGIN_DEFS: Readonly<Record<BuiltinPluginKind, BuiltinPluginDef>> = {
	eq: {
		kind: 'eq',
		label: BUILTIN_PLUGIN_DISPLAY_NAMES.eq,
		description: '3セクションEQ（各セクションHP／ピーキング／LP切替、既定HP→ピーキング→LP）。追加レイテンシなし。',
		latencySamples: 0,
	},
	compressor: {
		kind: 'compressor',
		label: BUILTIN_PLUGIN_DISPLAY_NAMES.compressor,
		description: 'ソフトニー・コンプレッサー（ピーク/RMS検出）。追加レイテンシなし。',
		latencySamples: 0,
	},
	gate: {
		kind: 'gate',
		label: BUILTIN_PLUGIN_DISPLAY_NAMES.gate,
		description: 'ステレオリンク・ゲート（しきい値／アタック／ホールド／リリース／レンジ、レンジ下限は-∞で完全無音、開閉GR表示、チャタリング防止）。チェーン内任意位置に置ける。追加レイテンシなし。',
		latencySamples: 0,
	},
	gain: {
		kind: 'gain',
		label: BUILTIN_PLUGIN_DISPLAY_NAMES.gain,
		description: 'ゲイン（-∞〜+48dB、既定0dBで透明、下限-∞は完全無音）＋リミッター統合（既定オフ、シーリング／しきい値／アタック最短0.01ms・リリース最短1ms、GR・クリップ表示）。チェーン内任意位置に置ける。追加レイテンシなし。',
		latencySamples: 0,
	},
};

/**
 * Neutral defaults: EQ / compressor / gain are transparent at
 * their defaults (EQ flat with sections 1/3 off and the peaking
 * section 2 at 0 dB, compressor below typical voice level with no
 * makeup, gain 0 dB with its limiter section off; limiter ceiling
 * -1 dBFS / threshold -3 dB / attack 0 us / release 100000 us
 * (100 ms) once enabled). The gate defaults are the former strip
 * gate's defaults (threshold -45 dB, range -60 dB closed attenuation),
 * so a migrated gate sounds the same as before.
 * EQ: exactly 3 sections, each type-selectable via sectionNType
 * (0 = HP, 1 = peaking, 2 = LP), defaulting HP -> peaking -> LP.
 * Gain/Q apply to peaking sections, slope (12/24 dB/oct) to HP/LP.
 */
export const DEFAULT_BUILTIN_PARAMS: Readonly<Record<BuiltinPluginKind, BuiltinPluginParams>> = {
	eq: Object.freeze({
		section1Type: 0,
		section1Enabled: false,
		section1Freq: 80,
		section1GainDb: 0,
		section1Q: 0.707,
		section1Slope: 12,
		section2Type: 1,
		section2Enabled: true,
		section2Freq: 1000,
		section2GainDb: 0,
		section2Q: 0.707,
		section2Slope: 12,
		section3Type: 2,
		section3Enabled: false,
		section3Freq: 18000,
		section3GainDb: 0,
		section3Q: 0.707,
		section3Slope: 12,
		outputTrimDb: 0,
	}),
	compressor: Object.freeze({
		rms: false,
		thresholdDb: -18,
		ratio: 3,
		kneeDb: 6,
		attackMs: 10,
		releaseMs: 120,
		makeupDb: 0,
	}),
	gate: Object.freeze({
		thresholdDb: -45,
		attackMs: 2,
		holdMs: 100,
		releaseMs: 150,
		rangeDb: -60,
	}),
	gain: Object.freeze({
		gainDb: 0,
		limiterEnabled: false,
		limiterCeilingDb: -1,
		limiterThresholdDb: -3,
		limiterAttackMs: 0.01,
		limiterReleaseMs: 100,
	}),
};

/** Inclusive [min, max] ranges; section types snap to 0/1/2, slopes to 12/24. */
export const BUILTIN_PARAM_RANGES: Readonly<Record<BuiltinPluginKind, Readonly<Record<string, readonly [number, number]>>>> = {
	eq: {
		section1Freq: [20, 20000],
		section1GainDb: [-15, 15],
		section1Q: [0.3, 10],
		section2Freq: [20, 20000],
		section2GainDb: [-15, 15],
		section2Q: [0.3, 10],
		section3Freq: [20, 20000],
		section3GainDb: [-15, 15],
		section3Q: [0.3, 10],
		outputTrimDb: [-12, 12],
	},
	compressor: {
		thresholdDb: [-60, 0],
		ratio: [1, 20],
		kneeDb: [0, 24],
		attackMs: [1, 300],
		releaseMs: [1, 1000],
		makeupDb: [-12, 24],
	},
	gate: {
		// Editor knob + Rust GateParams::sanitized ranges (the
		// threshold knob already reached -90 while this clamp
		// stopped at -80, so the bottom never took effect).
		thresholdDb: [-90, 0],
		attackMs: [0.1, 500],
		holdMs: [0, 2000],
		releaseMs: [1, 2000],
		// Closed-state attenuation; 0 dB = gate never attenuates,
		// BUILTIN_MINUS_INF_DB (-90) = -inf, exact silence. The
		// editor knob already reached -90 while this clamp stopped
		// at -80, so the bottom of the knob never took effect.
		rangeDb: [BUILTIN_MINUS_INF_DB, 0],
	},
	gain: {
		// BUILTIN_MINUS_INF_DB (-90) = -inf, exact silence.
		gainDb: [BUILTIN_MINUS_INF_DB, 48],
		limiterCeilingDb: [-12, 0],
		limiterThresholdDb: [-24, 0],
		// Milliseconds only (Gate 3): attack 0.01..100 ms,
		// release 1..1000 ms. Legacy microsecond values migrate
		// in normalizeBuiltinParams.
		limiterAttackMs: [0.01, 100],
		limiterReleaseMs: [1, 1000],
	},
};

export function isBuiltinPluginKind(value: unknown): value is BuiltinPluginKind {
	return value === 'eq' || value === 'compressor' || value === 'gate' || value === 'gain';
}

/**
 * Fill missing/invalid params from the defaults, clamp numerics to their
 * safe ranges (section type snaps to 0/1/2, HP/LP slope to 12 or
 * 24 dB/oct) and drop unknown
 * keys, so a hand-edited or older profile can never destabilize the DSP.
 */
export function normalizeBuiltinParams(
	kind: BuiltinPluginKind,
	params: Readonly<Record<string, unknown>> | null | undefined,
): BuiltinPluginParams {
	const defaults = DEFAULT_BUILTIN_PARAMS[kind];
	const ranges = BUILTIN_PARAM_RANGES[kind];
	// Legacy gain limiter times were microseconds
	// (limiterAttackUs / limiterReleaseUs, Gate 2 and earlier);
	// convert to milliseconds once. limiterTruePeak is dropped
	// (TP mode removed 2026-12-15).
	const source: Readonly<Record<string, unknown>> | null | undefined =
		kind === 'gain' && params != null
			? {
					...params,
					...(typeof params.limiterAttackMs === 'number' &&
					Number.isFinite(params.limiterAttackMs)
						? {}
						: typeof params.limiterAttackUs === 'number' &&
								Number.isFinite(params.limiterAttackUs)
							? {limiterAttackMs: params.limiterAttackUs / 1000}
							: {}),
					...(typeof params.limiterReleaseMs === 'number' &&
					Number.isFinite(params.limiterReleaseMs)
						? {}
						: typeof params.limiterReleaseUs === 'number' &&
								Number.isFinite(params.limiterReleaseUs)
							? {limiterReleaseMs: params.limiterReleaseUs / 1000}
							: {}),
				}
			: params;
	const normalized: Record<string, number | boolean> = {};
	for (const [key, fallback] of Object.entries(defaults)) {
		const value = source?.[key];
		if (typeof fallback === 'boolean') {
			normalized[key] = typeof value === 'boolean' ? value : fallback;
		} else if (typeof value === 'number' && Number.isFinite(value)) {
			if (/^section[123]Type$/.test(key)) {
				normalized[key] = Math.min(2, Math.max(0, Math.round(value)));
			} else if (/^section[123]Slope$/.test(key)) {
				normalized[key] = value >= 24 ? 24 : 12;
			} else {
				const range = ranges[key];
				normalized[key] = range == null ? value : Math.min(range[1], Math.max(range[0], value));
			}
		} else {
			normalized[key] = fallback;
		}
	}
	return normalized;
}

export interface Vst3PluginSlot {
	readonly id: string;
	/** VST3 class id when known; survives the plugin folder moving. Null for built-ins. */
	readonly classId: string | null;
	readonly name: string;
	/** Last known path. May be stale after moving the portable folder. '' for built-ins. */
	readonly path: string;
	readonly enabled: boolean;
	readonly bypassed: boolean;
	/** Opaque plugin state, base64. Never contains licence secrets. Null for built-ins. */
	readonly stateBase64: string | null;
	/**
	 * Set when this insert is a built-in plugin instead of a VST3 plugin.
	 * Built-in slots have path '', classId/stateBase64 null, zero latency,
	 * and are excluded from scanning, editors and the crash blacklist.
	 * Absent/null = VST3 slot.
	 */
	readonly builtinKind?: BuiltinPluginKind | null;
	/** Built-in parameters (see DEFAULT_BUILTIN_PARAMS); only for built-in slots. */
	readonly builtinParams?: BuiltinPluginParams;
	/** Empty well placeholder: insert position kept, engine skips it. */
	readonly empty?: boolean;
}

export function isBuiltinSlot(
	slot: Pick<Vst3PluginSlot, 'builtinKind'> | null | undefined,
): slot is {readonly builtinKind: BuiltinPluginKind} {
	return slot != null && isBuiltinPluginKind(slot.builtinKind);
}

/** A fresh built-in insert slot with neutral default parameters. */
export function createBuiltinSlot(kind: BuiltinPluginKind, id: string): Vst3PluginSlot {
	return {
		id,
		classId: null,
		name: BUILTIN_PLUGIN_DEFS[kind].label,
		path: '',
		enabled: true,
		bypassed: false,
		stateBase64: null,
		builtinKind: kind,
		builtinParams: {...DEFAULT_BUILTIN_PARAMS[kind]},
	};
}

interface BiquadCoeffs {
	readonly b0: number;
	readonly b1: number;
	readonly b2: number;
	readonly a1: number;
	readonly a2: number;
}

/**
 * RBJ Audio EQ Cookbook biquad coefficients (a0 normalized to 1), the
 * same formulas the native engine uses, so the UI curve is a view of the
 * DSP rather than a separate approximation. Only the three EQ section
 * types exist: high-pass, peaking and low-pass.
 */
function rbjBiquad(
	type: 'highpass' | 'peaking' | 'lowpass',
	freqHz: number,
	q: number,
	gainDb: number,
	sampleRate: number,
): BiquadCoeffs {
	const freq = Math.min(Math.max(freqHz, 10), sampleRate / 2 - 10);
	const w0 = (2 * Math.PI * freq) / sampleRate;
	const cosW0 = Math.cos(w0);
	const alpha = Math.sin(w0) / (2 * Math.max(q, 0.01));
	const a = 10 ** (gainDb / 40);
	let b0: number;
	let b1: number;
	let b2: number;
	let a0: number;
	let a1: number;
	let a2: number;
	switch (type) {
		case 'highpass':
			b0 = (1 + cosW0) / 2;
			b1 = -(1 + cosW0);
			b2 = (1 + cosW0) / 2;
			a0 = 1 + alpha;
			a1 = -2 * cosW0;
			a2 = 1 - alpha;
			break;
		case 'lowpass':
			b0 = (1 - cosW0) / 2;
			b1 = 1 - cosW0;
			b2 = (1 - cosW0) / 2;
			a0 = 1 + alpha;
			a1 = -2 * cosW0;
			a2 = 1 - alpha;
			break;
		case 'peaking':
			b0 = 1 + alpha * a;
			b1 = -2 * cosW0;
			b2 = 1 - alpha * a;
			a0 = 1 + alpha / a;
			a1 = -2 * cosW0;
			a2 = 1 - alpha / a;
			break;
	}
	return {b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0};
}

/** Magnitude response in dB of one biquad at `freqHz`. */
function biquadResponseDb(coeffs: BiquadCoeffs, freqHz: number, sampleRate: number): number {
	const w = (2 * Math.PI * freqHz) / sampleRate;
	const cosW = Math.cos(w);
	const sinW = Math.sin(w);
	const cos2W = Math.cos(2 * w);
	const sin2W = Math.sin(2 * w);
	const numRe = coeffs.b0 + coeffs.b1 * cosW + coeffs.b2 * cos2W;
	const numIm = -(coeffs.b1 * sinW + coeffs.b2 * sin2W);
	const denRe = 1 + coeffs.a1 * cosW + coeffs.a2 * cos2W;
	const denIm = -(coeffs.a1 * sinW + coeffs.a2 * sin2W);
	const magnitude = Math.hypot(numRe, numIm) / Math.max(Math.hypot(denRe, denIm), 1e-12);
	return 20 * Math.log10(Math.max(magnitude, 1e-9));
}

/**
 * Combined magnitude response (dB) of the built-in EQ at `freqHz`, in
 * signal order sections 1 -> 2 -> 3 (each HP cascade, peaking or LP
 * cascade per its type; 12 dB/oct = one Butterworth biquad, 24 dB/oct
 * = two cascaded), then the output trim, from the same RBJ
 * coefficients as the audio path. For the UI response curve.
 */
export function eqResponseDb(
	params: Readonly<Record<string, unknown>> | null | undefined,
	freqHz: number,
	sampleRate = 48000,
): number {
	const p = normalizeBuiltinParams('eq', params);
	const freq = Math.min(Math.max(freqHz, 1), sampleRate / 2 - 1);
	const num = (key: string): number => p[key] as number;
	let totalDb = num('outputTrimDb');
	const sections: Array<BiquadCoeffs> = [];
	// Butterworth cascade Qs: 12 dB/oct = [0.7071], 24 dB/oct = [0.5412, 1.3065].
	const cascadeQs = (slope: number): Array<number> => (slope >= 24 ? [0.5412, 1.3065] : [0.7071]);
	for (const n of [1, 2, 3]) {
		if (p[`section${n}Enabled`] !== true) continue;
		const type = num(`section${n}Type`);
		if (type === 1) {
			sections.push(
				rbjBiquad('peaking', num(`section${n}Freq`), num(`section${n}Q`), num(`section${n}GainDb`), sampleRate),
			);
		} else {
			for (const q of cascadeQs(num(`section${n}Slope`))) {
				sections.push(rbjBiquad(type === 2 ? 'lowpass' : 'highpass', num(`section${n}Freq`), q, 0, sampleRate));
			}
		}
	}
	for (const section of sections) {
		totalDb += biquadResponseDb(section, freq, sampleRate);
	}
	return totalDb;
}

/**
 * Persisted proof that a standard-settings input selection
 * (browser deviceId) was resolved by name to a studio WASAPI
 * device. The renderer writes it in the same profile write
 * that syncs the fixed device; after a restart it is the only
 * evidence that the current standard selection and the agreed
 * profile device correspond, so the passive agreed-profile
 * fallback requires it (see MicDeviceSync). groupId is the
 * browser group of the resolved row — the endpoint identity
 * behind a 'default'/'communications' route selection.
 */
export interface StandardMicSyncProof {
	readonly standardDeviceId: string;
	readonly studioDeviceId: string;
	readonly groupId: string | null;
}

export interface VoiceFxChain {
	/** Legacy mic endpoint mirror: preserved when present (the mixer
	 * I/O selector still reads/writes it), absent in new profiles
	 * until a device is explicitly selected. */
	readonly inputDeviceId?: string | null;
	/** Restart proof for the fixed-device sync; absent until a
	 * name resolution writes it, null when explicitly cleared. */
	readonly standardMicSync?: StandardMicSyncProof | null;
	readonly vst3Slots: ReadonlyArray<Vst3PluginSlot>;
	readonly bypassed: boolean;
}

export type CaptureInputKind =
	// Interface loopback input pair captured via WASAPI (the supported
	// path for an ASIO-output DAW).
	| 'asio-loopback'
	// WASAPI process loopback of a target app (children included, own
	// process tree always excluded). Cannot hear exclusive-ASIO DAWs.
	| 'wasapi-process-loopback'
	| 'wasapi-loopback'
	| 'screen-capture-kit'
	| 'pipewire-monitor'
	| 'jack'
	// Detected only so the UI can mark it unsupported; never recommended or required.
	| 'virtual-device'
	| 'hardware-loopback';

export type ShareInputGroup = 'capture' | 'render-loopback' | 'process-loopback';

/** One selectable device/output/app taken as a mixer input or
 * designated as the audio-share output. */
export interface ShareInputSelection {
	/** Stable selection id: WASAPI endpoint id, or `process:<pid>:<exe>`. */
	readonly id: string;
	readonly group: ShareInputGroup;
	readonly inputKind: CaptureInputKind;
	readonly name: string;
	/** WASAPI endpoint id for capture / render-loopback; null for process. */
	readonly deviceId: string | null;
	/** Target pid for WASAPI process loopback (children included). */
	readonly targetProcessId: number | null;
	readonly targetProcessName: string | null;
	/** IF loopback channel pair start (0-based, even); absent = pair 1-2.
	 * The designated audio-share output must keep the pair the
	 * mixer input was set to, or it captures the wrong pair. */
	readonly channelPairStart?: number;
	/** Endpoint identity name when `name` is generic (legacy
	 * 'In1'): the separation proof reads both, so a Stereo Mix
	 * endpoint cannot hide behind a track name. */
	readonly deviceName?: string | null;
}

export interface DiscordBotConfig {
	readonly applicationId: string | null;
	// Legacy guildId/voiceChannelId are read-and-dropped by
	// ProfileStore: the bot's guild/voice target is runtime state
	// chosen in Discord mode, never a stored profile field.
	/** Name of the secret in the OS credential store / encrypted backup. */
	readonly tokenSecretName: string;
	readonly gainDb: number;
	/**
	 * Notifications + startup auto-login are one toggle (default true):
	 * with a saved token the bot logs into the Gateway at app start
	 * (invisible presence) so notifications arrive outside Discord mode.
	 * OFF stops both delivery and auto-login; manual login still works.
	 * Token-only, no hosting: it is online only while the app runs.
	 * Presence itself is fixed invisible and is NOT a setting.
	 */
	readonly notificationsEnabled?: boolean;
}

/**
 * Settings removed as user controls and fixed in code
 * (2026-12-15). Old profile values are preserved only under
 * deleted on migration; these constants are the single source.
 */
export const FIXED_STUDIO_SETTINGS = {
	publishSeparateTracks: false,
	musicPreset: true,
	silenceWarningEnabled: true,
	silenceThresholdDb: -70,
	silenceWarnAfterMs: 3000,
	powerGraceMs: 10000,
	audioBitrateKbps: 320,
	maxTracks: 8,
	trackFallback: 'mix',
	/** Pan depth (centre attenuation), fixed; not a profile field. */
	panDepthDb: -3,
} as const;

/** Fixed caps owned by the quality tier, never profile settings. */
export const TIER_OWNED_FIXED_SETTING_KEYS = [
	'meterFps',
	'videoWidth',
	'videoHeight',
	'videoFps',
	'videoBitrateKbps',
] as const;

/** Every removed-as-setting fixed key (10 fixed + 5 tier-owned). */
export const FIXED_STUDIO_SETTING_KEYS = [
	...Object.keys(FIXED_STUDIO_SETTINGS),
	...TIER_OWNED_FIXED_SETTING_KEYS,
] as const;

export interface StudioSettings {
	readonly latencyCompensationMs: number;
	// Discord send gain lives only in discord.gainDb; chain bypass
	// only in voiceFx.bypassed. Removed Dry/Wet and legacy settings
	// copies are read once by migration, then deleted.
	/**
	 * True once the legacy strip gate has been migrated to a gate
	 * insert (or the profile was created after that change, with no
	 * gate). Absent/false in an existing profile triggers the one-time
	 * migration in ProfileStore.ts; once true the gate insert is never
	 * re-added, so deleting it stays deleted.
	 */
	readonly gateInsertMigrated?: boolean;
	/** True once legacy standard input volume was folded into the fixed-track preamp (same save). */
	readonly inputVolumeMigratedToFixedTrackV1?: boolean;
	// Pan depth is fixed at -3 dB (FIXED_STUDIO_SETTINGS.panDepthDb);
	// a legacy settings.panDepthDb is ignored and deleted on migration.
	readonly masterGainDb: number;
	readonly masterMuted: boolean;
	/** Master Solo Safe: master stays audible while strips are soloed. */
	readonly masterSoloSafe: boolean;
	/**
	 * Mono voice input channel: 'left' (ch1) / 'right' (ch2) is
	 * duplicated to L/R before preamp/inserts/pan so voice is
	 * never left-only; 'stereo' keeps the device image as-is.
	 */
	readonly voiceInputChannel: 'left' | 'right' | 'stereo';
	/** Saved legacy value, preserved unwired (never displayed). */
	readonly mixerNarrow: boolean;
	// Meters are fixed post-fader (what the output receives);
	// the removed Pre/Post tap is deleted on migration.
	readonly mixerPeakHold: '3s' | 'infinite' | 'none';
	/** Mixer panel height in px (drag top edge / arrow keys); 0 = default. */
	readonly mixerPanelHeightPx: number;
	/** Mixer bottom explanation/settings collapsed (default true). */
	readonly mixerBottomCollapsed: boolean;
	/** Saved legacy value, preserved unwired (meters are fixed size). */
	readonly mixerWideMeters: boolean;
	// Removed VCA: ProfileStore folds a live legacy offset into
	// member gainDb once on migration, then deletes group/offset.
	/**
	 * True once legacy destination routes have been converted to
	 * MasterIN ("Out") routes (or the profile was created after
	 * that change). Absent/false triggers the one-time conversion
	 * in ProfileStore; direct destination routes are always
	 * canonicalized into MasterIN (no master bypass exists).
	 */
	readonly masterInMigrated?: boolean;
	/** Freeze snapshot keyed by slotId (reorder-safe); null = not frozen. */
	readonly mixerFrozenInsertEnabled: Readonly<Record<string, boolean>> | null;
	/** Saved legacy data, preserved exactly as stored, unwired. */
	readonly mixerPresets: ReadonlyArray<{name: string; stripsJson: string; mixerJson?: string}>;
	/** Screen share region: screenshot-style drag frame on one
	 * display (RegionSelectOverlay). X/Y/Width/Height are native
	 * frame px; DisplayId/ScaleFactor record where it was framed
	 * and Normalized (fractions of that display) is what the crop
	 * applies, so DPI and capture downscaling keep the same visual
	 * area. Normalized absent = legacy numeric region, applied in
	 * frame px. */
	readonly screenShareRegionEnabled: boolean;
	readonly screenShareRegionX: number;
	readonly screenShareRegionY: number;
	readonly screenShareRegionWidth: number;
	readonly screenShareRegionHeight: number;
	readonly screenShareRegionDisplayId?: string | null;
	readonly screenShareRegionScaleFactor?: number;
	readonly screenShareRegionNormalized?: {
		readonly x: number;
		readonly y: number;
		readonly width: number;
		readonly height: number;
	} | null;
	// App audio: standard shareAppAudio is the single source. A
	// legacy screenShareAppAudio OFF is handed to the share picker
	// once at load (runtime only) and never stored again.
	/** Audio share: the designated output below, shared as a
	 * screen share with no video (ScreenShareAudio track only).
	 * It is captured directly and bypasses mixer routing, strip
	 * controls, the master and PTT; while it sounds, the same
	 * output routed into the mixer is kept out of Master OUT
	 * (no double). Other audio exits via Master OUT. Legacy
	 * destination/track-name unapplied. */
	readonly audioShareEnabled: boolean;
	/** Designated output for audio share: an output-device
	 * loopback, an app output (process loopback), or an IF
	 * loopback input pair. Null = not
	 * designated yet; enabling without one publishes nothing. */
	readonly audioShareOutput: ShareInputSelection | null;
	/**
	 * Low-spec operation (QualityTier.ts): 'auto' = detected tier with
	 * automatic degradation under pressure; a fixed tier is the ceiling.
	 */
	readonly qualityTier: 'auto' | QualityTier;
	/** Manual lock: automatic degradation never changes the tier. */
	readonly qualityTierLocked: boolean;
	/** Low-spec preset: decorative/heavy effects off regardless of tier. */
	readonly heavyEffectsOff: boolean;
	// Machine detection and the current tier reason are runtime
	// state in the main process, never profile fields: a portable
	// folder moved to another PC must re-detect, not reuse facts.
	/** Plugin editor popup: keep above other windows. */
	readonly pluginEditorAlwaysOnTop?: boolean;
	/** Remembered popup position per slot id. */
	readonly pluginEditorPositions?: Readonly<Record<string, {x: number; y: number}>>;
	/**
	 * UI layout state migrated from renderer localStorage so it
	 * travels with the portable profile. localStorage remains only
	 * the synchronous startup cache/mirror.
	 */
	readonly uiState?: {
		readonly mixerOpen?: boolean;
		readonly discordCollapsedCategories?: ReadonlyArray<string>;
		readonly discordDetailsOpen?: Readonly<Record<string, boolean>>;
	};
}

export const DEFAULT_STUDIO_SETTINGS: StudioSettings = {
	latencyCompensationMs: 0,
	// Default false: settings alone do not claim the migration ran.
	// defaultStudioProfile() overrides this to true (new profile, no
	// gate), and ProfileStore sets it true after migrating an old one.
	gateInsertMigrated: false,
	masterGainDb: 0,
	masterMuted: false,
	masterSoloSafe: true,
	voiceInputChannel: 'left',
	mixerNarrow: false,
	mixerPeakHold: '3s',
	mixerPanelHeightPx: 0,
	mixerBottomCollapsed: true,
	mixerWideMeters: false,
	masterInMigrated: false,
	mixerFrozenInsertEnabled: null,
	mixerPresets: [],
	screenShareRegionEnabled: false,
	screenShareRegionX: 0,
	screenShareRegionY: 0,
	screenShareRegionWidth: 1280,
	screenShareRegionHeight: 720,
	audioShareEnabled: false,
	audioShareOutput: null,
	qualityTier: 'auto',
	qualityTierLocked: false,
	heavyEffectsOff: false,
	pluginEditorAlwaysOnTop: false,
	pluginEditorPositions: {},
};

export interface StudioProfile {
	readonly version: typeof STUDIO_PROFILE_VERSION;
	/** Monotonic save revision, bumped by the main process on every
	 * persisted change. Partial updates carry the base revision they
	 * diffed against; a stale whole-profile save is rejected instead
	 * of reverting another surface's edits. */
	readonly revision: number;
	readonly sources: ReadonlyArray<StudioSource>;
	readonly strips: ReadonlyArray<ChannelStrip>;
	readonly buses: ReadonlyArray<StereoBus>;
	readonly routes: ReadonlyArray<Route>;
	readonly voiceFx: VoiceFxChain;
	/**
	 * Legacy Master inserts: preserved in the profile but never
	 * displayed or routed in the redesign (Master is meter-only).
	 */
	readonly masterInserts: ReadonlyArray<Vst3PluginSlot>;
	readonly discord: DiscordBotConfig;
	/** Crashed-plugin blacklist (classId|module keys; legacy classId/path), persisted. */
	readonly vst3Blacklist: ReadonlyArray<string>;
	/** Confirmed-crash strike count per blacklist key. Only repeated
	 * crashes (>=2) blacklist; unauthorized/popup/timeout never do. */
	readonly vst3CrashStrikes?: Readonly<Record<string, number>>;
	readonly settings: StudioSettings;
}

/** Every insert slot (voice chain + master chain), for editor /
 * blacklist / crash handling that must not miss master slots. */
export function allInsertSlots(
	profile: Pick<StudioProfile, 'voiceFx' | 'masterInserts' | 'strips' | 'buses'>,
): Array<Vst3PluginSlot> {
	return [
		...profile.voiceFx.vst3Slots,
		...(profile.strips ?? []).flatMap((strip) => strip.inserts ?? []),
		...(profile.buses ?? []).flatMap((bus) => bus.inserts ?? []),
		...(profile.masterInserts ?? []),
	];
}

/** Insert capacity per displayed track (fixed/additional/Bus). */
export const TRACK_INSERT_CAPACITY = 16;

export function defaultStudioProfile(): StudioProfile {
	// Initial mixer, left to right: Mic (mono direct input), then
	// generic stereo buses Bus1..Bus6, then the pinned Master.
	// No bus has a fixed internal destination or meaning: every
	// bus is identical, starts empty (no route in or out), and is
	// routed by the user. Generic device/app inputs are added as
	// input strips (up to MAX_MIXER_INPUTS) from the mixer; a new
	// input strip's main OUT is Master so choosing its IN sounds.
	const mic: StudioSource = {
		id: 'voice-mic',
		kind: 'voice-mic',
		name: 'Mic',
		enabled: true,
		deviceId: null,
		channelPairStart: 0,
	};
	const buses: Array<StereoBus> = Array.from({length: 6}, (_, index) => ({
		id: `bus-${index + 1}`,
		// The displayed stereo Bus takes the shared display name;
		// the remaining saved buses are hidden legacy state.
		name: index === 0 ? STEREO_BUS_DISPLAY_NAME : `Bus${index + 1}`,
		gainDb: 0,
		muted: false,
		solo: false,
		pan: 0,
		panLeft: -1,
		panRight: 1,
	}));
	return {
		version: STUDIO_PROFILE_VERSION,
		revision: 0,
		sources: [mic],
		strips: [{sourceId: mic.id, gainDb: 0, muted: false, solo: false, pan: 0, preampPercent: 100}],
		buses,
		// Initial routing only (changeable in the mixer): Mic main
		// OUT is Master, so a fresh profile sounds in a call with
		// no routing setup. Every bus starts empty.
		routes: [
			{id: 'route-mic-master', fromId: mic.id, toId: MASTER_IN_ID, enabled: true, gainDb: 0, mainOutput: true},
		],
		voiceFx: {
			// New profiles have no gate: the gate is an optional insert
			// the user adds, not an always-on strip processor. Legacy
			// inputDeviceId is not generated until explicitly selected.
			vst3Slots: [],
			bypassed: false,
		},
		masterInserts: [],
		discord: {applicationId: null, tokenSecretName: 'discord-bot-token', gainDb: 0, notificationsEnabled: true},
		vst3Blacklist: [],
		vst3CrashStrikes: {},
		// Born migrated: no legacy strip gate to convert, and the gate
		// insert must not be auto-added on first load.
		settings: {...DEFAULT_STUDIO_SETTINGS, gateInsertMigrated: true, masterInMigrated: true},
	};
}
