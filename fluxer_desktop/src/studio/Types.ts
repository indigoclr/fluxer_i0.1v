// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared data model for the portable "studio" feature set: OBS-style
 * scenes/sources, a virtual stereo mixer with routing, Voice FX, DAW
 * Share and the Discord Bot bridge.
 *
 * Everything here is plain serializable data. The profile that holds it is
 * stored in the portable data directory (see ProfileStore.ts), never in a
 * host OS location, and secrets are referenced by name only — a bot token
 * or plugin licence must never be written into the profile as plain text.
 */

import type {QualityTier} from '@electron/studio/QualityTier';

export const STUDIO_PROFILE_VERSION = 1;

/** Master insert capacity: exactly 5 slots (display and engine). */
export const MASTER_INSERT_CAPACITY = 5;

export type StudioSourceKind =
	'voice-mic' | 'daw-share' | 'display' | 'window' | 'application-audio' | 'system-audio' | 'camera' | 'microphone';

/** Master subsets an Out route can join. Discord is not a
 * subset: it always receives the whole Master OUT. */
export type MasterDestinationId = 'fluxer-voice' | 'fluxer-live' | 'local-monitor';
/** Derived/legacy destination ids (discord-bot = Master OUT). */
export type StudioDestinationId = MasterDestinationId | 'discord-bot';

/**
 * Master input node: the one gathering point. The master strip's
 * IN is fixed to this node and is not displayed; every non-share
 * track/bus output candidate offers it as Out·Voice /
 * Out·Live / Out·Monitor. Only tracks routed here enter
 * the master stage (master mute/fader -> master inserts A-E ->
 * Master OUT). Master OUT exits to BOTH voice outputs at once:
 * the Fluxer voice channel (Voice + Live separate tracks, fixed
 * ON) and Discord voice, and the mic-test return / master meter
 * are exactly that Master OUT signal. There is no direct
 * Discord/Monitor bypass; screen/app share audio is the sole
 * exempt path and never enters this routing.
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
	readonly mono: boolean;
	/** Fixed silence threshold (-70 dB), migration backup only. */
	readonly legacySilenceThresholdDb?: number;
	readonly latencyCompensationMs: number;
	/** How this source is captured (DAW/app share inputs). */
	readonly inputKind?: DawShareInputKind;
	readonly targetProcessId?: number | null;
	readonly targetProcessName?: string | null;
	/** Last selected capture device display name (device identity only;
	 * never the strip display name nor the publish track name). */
	readonly deviceName?: string | null;
	/** Legacy per-source publish name/enable, preserved unapplied:
	 * publish tracks are the fixed Voice/Live Master OUT tracks,
	 * so a source name/enable must not rename or suppress them. */
	readonly trackName: string;
	readonly trackEnabled: boolean;
}

export interface ChannelStrip {
	readonly sourceId: string;
	readonly gainDb: number;
	readonly muted: boolean;
	readonly solo: boolean;
	/** Mono pan / legacy stereo balance: -1..0..1. For stereo strips
	 * with panLeft/panRight this is the preserved legacy balance trim
	 * applied after the dual pans, so migrating an old profile (dual
	 * defaults L100/R100) sounds identical and is reversible. */
	readonly pan: number;
	/** Dual pan (stereo only): L channel position -1 (L100)..1 (R100). */
	readonly panLeft?: number;
	/** Dual pan (stereo only): R channel position -1 (L100)..1 (R100). */
	readonly panRight?: number;
	/** Pan depth the legacy balance was migrated under (preserves
	 * centre attenuation of old profiles); absent = 0 dB balance law
	 * so new dual defaults L100/R100 are unity. */
	readonly legacyPanDepthDb?: number;
	/** Legacy dead editors, migration source only: monitor/busAssignment
	 * are converted to routes (local-monitor / main-output route) by
	 * ProfileStore and dropped. Live state is `routes` only. */
	readonly monitor?: boolean;
	readonly monitorGainDb?: number;
	readonly busAssignment?: 'voice' | 'mix' | 'discord' | 'monitor';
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
	/** Removed output preamp, migration backup only (never applied). */
	readonly legacyOutputPreampPercent?: number;
	/**
	 * Legacy per-strip gate enable, kept only as the migration source
	 * for the gate insert (see ProfileStore.ts). Ignored after
	 * migration; new profiles do not set it.
	 */
	readonly gateEnabled?: boolean;
	/** Removed VCA group, migration backup only (never applied). */
	readonly legacyGroupId?: string | null;
	/** Track colour (palette hex); absent/null = kind default. */
	readonly color?: string | null;
	/** Track off/inactive: no voice, capture/processing released, state preserved. Distinct from mute. */
	readonly inactive?: boolean;
}

export interface StereoBus {
	readonly id: string;
	readonly name: string;
	readonly gainDb: number;
	readonly muted: boolean;
	readonly solo: boolean;
	/** Legacy balance trim (see ChannelStrip.pan); dual pans below. */
	readonly pan: number;
	readonly panLeft?: number;
	readonly panRight?: number;
	readonly legacyPanDepthDb?: number;
	/** Solo Safe: stays audible while other strips are soloed. */
	readonly soloSafe?: boolean;
	/** Legacy per-bus gate enable; ignored after gate-insert migration. */
	readonly gateEnabled?: boolean;
	/** Built-in input preamp percent 0-398 (+12.0 dB max; unity 100). */
	readonly preampPercent?: number;
	/** Removed output preamp, migration backup only (never applied). */
	readonly legacyOutputPreampPercent?: number;
	readonly color?: string | null;
	readonly inactive?: boolean;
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
	/** Removed Pre/Post send tap, migration backup only (never applied). */
	readonly legacyPreFader?: boolean;
	readonly followMainPan?: boolean;
	/** -1 (full left) .. 0 (centre) .. 1 (full right). */
	readonly pan?: number;
	readonly muted?: boolean;
	/** True for the strip/bus main-output assignment (I/O selector).
	 * Sends are routes without this flag; at most one per fromId. */
	readonly mainOutput?: boolean;
	/**
	 * Only for routes to MASTER_IN_ID ("Out"): which master subset
	 * this route joins (Fluxer Voice track, Fluxer Live track, or
	 * local Monitor cue). Voice/Live also reach Discord + mic test
	 * via Master OUT. Absent/invalid = unset: shown as Out·未設定
	 * and sends nowhere; no source-kind default is ever assumed.
	 */
	readonly masterDestination?: MasterDestinationId;
}

export interface SceneSourcePlacement {
	readonly sourceId: string;
	readonly visible: boolean;
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

export interface Scene {
	readonly id: string;
	readonly name: string;
	readonly placements: ReadonlyArray<SceneSourcePlacement>;
}

/**
 * Legacy always-on processor list. The only always-on strip processors
 * is now the input preamp; the gate is an optional built-in
 * insert (builtinKind 'gate', below) like the EQ / compressor /
 * limiter. This list is retained so older profiles keep loading and
 * round-trip unchanged; new profiles do not generate it at all.
 */
export type VoiceFxProcessorKind = 'gate';

export interface VoiceFxProcessor {
	readonly id: string;
	readonly kind: VoiceFxProcessorKind;
	readonly enabled: boolean;
	readonly params: Readonly<Record<string, number>>;
}

/**
 * Optional built-in insert plugins (2026-12-14, final): four kinds —
 * an EQ of exactly three sections (each selectable HP / peaking / LP,
 * defaulting HP -> peaking -> LP), a soft-knee compressor, a limiter
 * with upward compression (signal below upwardThresholdDb is raised
 * by up to upwardMaxBoostDb (0-18 dB) without raising peaks, so it can
 * be used as a maximizer; upwardMaxBoostDb 0 dB is a protective
 * limiter only) and a gate (threshold / attack / hold / release /
 * range, stereo-linked, usable at any position in the chain). They
 * share the insert chain with VST3 slots (max 16 slots total), need
 * no plugin file, add zero latency (minimum-phase IIR / feedforward
 * dynamics, no lookahead) and can never crash or be blacklisted.
 * They are direct DSP nodes, not VST3 modules: no scan, helper
 * process, classId or blacklist path. Distinct from the always-on
 * strip preamps, which are not inserts.
 */
export type BuiltinPluginKind = 'eq' | 'compressor' | 'limiter' | 'gate';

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
		label: '内蔵EQ',
		description: '3セクションEQ（各セクションHP／ピーキング／LP切替、既定HP→ピーキング→LP）。追加レイテンシなし。',
		latencySamples: 0,
	},
	compressor: {
		kind: 'compressor',
		label: '内蔵コンプレッサー',
		description: 'ソフトニー・コンプレッサー（ピーク/RMS検出）。追加レイテンシなし。',
		latencySamples: 0,
	},
	limiter: {
		kind: 'limiter',
		label: '内蔵リミッター',
		description: 'アップワードコンプ: しきい値下を持ち上げ、ピークを上げず音量感を出すゼロレイテンシ・ピークリミッター（最大ブースト0〜18dB、0dBで保護用リミッター。シーリング／クリップ表示付き）。',
		latencySamples: 0,
	},
	gate: {
		kind: 'gate',
		label: '内蔵ゲート',
		description: 'ステレオリンク・ゲート（しきい値／アタック／ホールド／リリース／レンジ、開閉GR表示、チャタリング防止）。チェーン内任意位置に置ける。追加レイテンシなし。',
		latencySamples: 0,
	},
};

/**
 * Neutral defaults: EQ / compressor / limiter are transparent at
 * their defaults (EQ flat with sections 1/3 off and the peaking
 * section 2 at 0 dB, compressor below typical voice level with no
 * makeup, limiter ceiling -1 dBFS with upward max boost 0 dB, i.e. a
 * protective limiter only). The gate defaults are the former strip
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
	limiter: Object.freeze({
		ceilingDb: -1,
		thresholdDb: -3,
		releaseMs: 100,
		upwardThresholdDb: -24,
		upwardMaxBoostDb: 0,
		upwardAttackMs: 100,
		upwardReleaseMs: 300,
	}),
	gate: Object.freeze({
		thresholdDb: -45,
		attackMs: 2,
		holdMs: 100,
		releaseMs: 150,
		rangeDb: -60,
	}),
};

/** Inclusive [min, max] ranges; section types snap to 0/1/2, slopes to 12/24. */
const BUILTIN_PARAM_RANGES: Readonly<Record<BuiltinPluginKind, Readonly<Record<string, readonly [number, number]>>>> = {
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
		attackMs: [0.1, 300],
		releaseMs: [10, 1000],
		makeupDb: [-12, 24],
	},
	limiter: {
		ceilingDb: [-12, 0],
		thresholdDb: [-24, 0],
		releaseMs: [10, 1000],
		upwardThresholdDb: [-60, 0],
		// 0 dB = protective limiter only; above that, below-threshold
		// signal is raised by at most this much, peaks unchanged.
		upwardMaxBoostDb: [0, 18],
		upwardAttackMs: [1, 1000],
		upwardReleaseMs: [10, 2000],
	},
	gate: {
		// Same ranges the legacy strip-gate settings UI offered, so
		// migrated settings.gate* values are preserved as-is.
		thresholdDb: [-80, 0],
		attackMs: [0, 100],
		holdMs: [0, 1000],
		releaseMs: [10, 2000],
		// Closed-state attenuation; 0 dB = gate never attenuates.
		rangeDb: [-80, 0],
	},
};

export function isBuiltinPluginKind(value: unknown): value is BuiltinPluginKind {
	return value === 'eq' || value === 'compressor' || value === 'limiter' || value === 'gate';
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
	const normalized: Record<string, number | boolean> = {};
	for (const [key, fallback] of Object.entries(defaults)) {
		const value = params?.[key];
		if (typeof fallback === 'boolean') {
			normalized[key] = typeof value === 'boolean' ? value : fallback;
		} else if (typeof value === 'number' && Number.isFinite(value)) {
			if (/^section[123]Type$/.test(key)) {
				normalized[key] = Math.min(2, Math.max(0, Math.round(value)));
			} else if (/^section[123]Slope$/.test(key)) {
				normalized[key] = value >= 18 ? 24 : 12;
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

export interface VoiceFxChain {
	/** Legacy mic endpoint mirror: preserved when present (the mixer
	 * I/O selector still reads/writes it), absent in new profiles
	 * until a device is explicitly selected. */
	readonly inputDeviceId?: string | null;
	/** Legacy always-on processors; preserved, never generated. */
	readonly processors?: ReadonlyArray<VoiceFxProcessor>;
	readonly vst3Slots: ReadonlyArray<Vst3PluginSlot>;
	/** Migration backup of removed voice-chain Dry/Wet; never applied. */
	readonly legacyDryWet?: number;
	readonly bypassed: boolean;
}

export type DawShareInputKind =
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
	| 'hardware-loopback'
	| 'daw-send-plugin';

export type ShareInputGroup = 'capture' | 'render-loopback' | 'process-loopback';

/** One selectable DAW/app output taken as a mixer input. */
export interface ShareInputSelection {
	/** Stable selection id: WASAPI endpoint id, or `process:<pid>:<exe>`. */
	readonly id: string;
	readonly group: ShareInputGroup;
	readonly inputKind: DawShareInputKind;
	readonly name: string;
	/** WASAPI endpoint id for capture / render-loopback; null for process. */
	readonly deviceId: string | null;
	/** Target pid for WASAPI process loopback (children included). */
	readonly targetProcessId: number | null;
	readonly targetProcessName: string | null;
}

export interface DawShareConfig {
	readonly inputKind: DawShareInputKind;
	readonly deviceId: string | null;
	/** All simultaneously selected DAW/app inputs (multi-select). */
	readonly inputDeviceIds: ReadonlyArray<string>;
	readonly channelPair: readonly [number, number];
	/** Primary process-loopback target (first selected app), if any. */
	readonly targetProcessId?: number | null;
	readonly targetProcessName?: string | null;
	/** Full multi-select across capture / render / process groups. */
	readonly inputs?: ReadonlyArray<ShareInputSelection>;
}

export interface DiscordBotConfig {
	readonly applicationId: string | null;
	readonly guildId: string | null;
	readonly voiceChannelId: string | null;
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
 * legacyFixedSettings; these constants are the single source.
 */
export const FIXED_STUDIO_SETTINGS = {
	publishSeparateTracks: true,
	musicPreset: true,
	silenceWarningEnabled: true,
	silenceThresholdDb: -70,
	silenceWarnAfterMs: 3000,
	powerGraceMs: 10000,
	audioBitrateKbps: 320,
	maxTracks: 8,
	trackFallback: 'mix',
	stereoTestLeftHz: 440,
	stereoTestRightHz: 660,
	stereoTestLevel: 0.2,
	stereoSeparationDb: 6,
} as const;

/** Fixed caps owned by the quality tier, never profile settings. */
export const TIER_OWNED_FIXED_SETTING_KEYS = [
	'meterFps',
	'sceneWidth',
	'sceneHeight',
	'sceneFps',
	'videoBitrateKbps',
] as const;

/** Every removed-as-setting fixed key (13 fixed + 5 tier-owned). */
export const FIXED_STUDIO_SETTING_KEYS = [
	...Object.keys(FIXED_STUDIO_SETTINGS),
	...TIER_OWNED_FIXED_SETTING_KEYS,
] as const;

export interface StudioSettings {
	/** Legacy device-rate preference. Internal processing is always
	 * 48 kHz stereo and the device rate is followed, so this is
	 * preserved for compatibility but never generated or read. */
	readonly deviceSampleRate?: 'auto' | 44100 | 48000 | 96000;
	readonly latencyCompensationMs: number;
	/** Removed fixed-value settings, migration backup only. */
	readonly legacyFixedSettings?: Readonly<Record<string, unknown>>;
	readonly dawChannelPairStart: number;
	// Discord send gain lives only in discord.gainDb and chain
	// Chain bypass only in voiceFx.bypassed; Dry/Wet was removed
	// (legacy value is voiceFx.legacyDryWet backup only).
	// (legacy settings.* copies are migrated and dropped).
	/**
	 * Legacy strip-gate settings, kept only as the migration source for
	 * the gate insert. Ignored once gateInsertMigrated is true; the
	 * gate insert's own builtinParams are authoritative from then on.
	 */
	readonly gateEnabled?: boolean;
	readonly gateThresholdDb?: number;
	readonly gateAttackMs?: number;
	readonly gateHoldMs?: number;
	readonly gateReleaseMs?: number;
	/**
	 * True once the legacy strip gate has been migrated to a gate
	 * insert (or the profile was created after that change, with no
	 * gate). Absent/false in an existing profile triggers the one-time
	 * migration in ProfileStore.ts; once true the gate insert is never
	 * re-added, so deleting it stays deleted.
	 */
	readonly gateInsertMigrated?: boolean;
	/** Pan depth (centre attenuation): -2.5/-3/-4.5/-6 dB, 0 = legacy balance law. New profiles -3; existing profiles keep 0. */
	readonly panDepthDb?: number;
	readonly masterGainDb: number;
	readonly masterMuted: boolean;
	/**
	 * Migration backup of the removed master pan. Master pan no
	 * longer exists in UI/settings/engine and this value is never
	 * applied (master image is always neutral); it is stored only
	 * so the removal stays reversible / auditable. Absent in new
	 * profiles.
	 */
	readonly legacyMasterPan?: number;
	/** Master Solo Safe: master stays audible while strips are soloed. */
	readonly masterSoloSafe: boolean;
	/** Removed master output preamp, migration backup only. */
	readonly legacyMasterOutputPreampPercent?: number;
	/**
	 * Mono voice input channel: 'left' (ch1) / 'right' (ch2) is
	 * duplicated to L/R before preamp/inserts/pan so voice is
	 * never left-only; 'stereo' keeps the device image as-is.
	 */
	readonly voiceInputChannel: 'left' | 'right' | 'stereo';
	/** Legacy mixerShow* section-visibility fields: preserved when
	 * present for profile compatibility and ignored (all sections
	 * always shown, bank scrolls); never generated. mixerNarrow is
	 * live, shared by panel and settings tab. */
	readonly mixerShowInserts?: boolean;
	readonly mixerShowSends?: boolean;
	readonly mixerShowIo?: boolean;
	readonly mixerShowState?: boolean;
	readonly mixerNarrow: boolean;
	/** Removed meter Pre/Post tap, migration backup only. Meters are
	 * fixed post-fader (what the output receives). */
	readonly legacyMixerMeterMode?: 'pre' | 'post';
	readonly mixerPeakHold: '3s' | 'infinite' | 'none';
	/** Mixer panel height in px (drag top edge / arrow keys); 0 = default. */
	readonly mixerPanelHeightPx: number;
	/** Mixer bottom explanation/settings collapsed (default true). */
	readonly mixerBottomCollapsed: boolean;
	readonly mixerWideMeters: boolean;
	readonly mixerWindowConfigs: ReadonlyArray<{narrow: boolean; wideMeters: boolean; legacyMeterMode?: 'pre'|'post'; peakHold: '3s'|'infinite'|'none'; heightPx: number; bottomCollapsed: boolean} | null>;
	/** Removed VCA offsets, migration backup only. ProfileStore folds
	 * the effective offset into member gainDb once; never applied. */
	readonly legacyMixerVcaGainDb?: Readonly<Record<string, number>>;
	/** Removed VCA migration marker, backup only (never applied). */
	readonly legacyMixerVcaOffsetMigrated?: boolean;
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
	readonly mixerPresets: ReadonlyArray<{name: string; stripsJson: string; mixerJson?: string}>;
	/** Screen share region: screenshot-style drag frame on one
	 * display (RegionSelectOverlay). X/Y/Width/Height are native
	 * frame px; DisplayId/ScaleFactor record where it was framed
	 * and Normalized (fractions of that display) is what the crop
	 * applies, so DPI and capture downscaling keep the same visual
	 * area. Normalized absent = legacy numeric region, applied in
	 * frame px. Scene selection lives in activeSceneId; scene
	 * composite publish is NOT yet wired. */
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
	/** Legacy app-audio mirror: the standard shareAppAudio setting is
	 * the single source. A legacy OFF is folded into it by the share
	 * picker and the field then dropped; never generated. */
	readonly screenShareAppAudio?: boolean;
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
	 * loopback input pair carrying a DAW output. Null = not
	 * designated yet; enabling without one publishes nothing. */
	readonly audioShareOutput: ShareInputSelection | null;
	readonly audioShareDestination: 'fluxer' | 'discord' | 'both';
	readonly audioShareTrackName: string;
	readonly legacyAudioShareDestination?: 'fluxer' | 'discord' | 'both';
	/**
	 * Low-spec operation (QualityTier.ts): 'auto' = detected tier with
	 * automatic degradation under pressure; a fixed tier is the ceiling.
	 */
	readonly qualityTier: 'auto' | QualityTier;
	/** Manual lock: automatic degradation never changes the tier. */
	readonly qualityTierLocked: boolean;
	/** Low-spec preset: decorative/heavy effects off regardless of tier. */
	readonly heavyEffectsOff: boolean;
	/** First-run machine detection, shown in settings; 0/'' = not detected. */
	readonly detectedCores: number;
	readonly detectedRamGB: number;
	readonly detectedGpu: string;
	readonly detectedHwEncoder: boolean;
	readonly machineDetected: boolean;
	/** Why the current tier is in effect (user-visible, may be ''). */
	readonly currentTierReason: string;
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
		readonly studioSeen?: boolean;
		readonly discordCollapsedCategories?: ReadonlyArray<string>;
		readonly discordDetailsOpen?: Readonly<Record<string, boolean>>;
	};
}

export const DEFAULT_STUDIO_SETTINGS: StudioSettings = {
	latencyCompensationMs: 0,
	dawChannelPairStart: 0,
	// Default false: settings alone do not claim the migration ran.
	// defaultStudioProfile() overrides this to true (new profile, no
	// gate), and ProfileStore sets it true after migrating an old one.
	gateInsertMigrated: false,
	panDepthDb: -3,
	masterGainDb: 0,
	masterMuted: false,
	masterSoloSafe: true,
	voiceInputChannel: 'left',
	mixerNarrow: false,
	mixerPeakHold: '3s',
	mixerPanelHeightPx: 0,
	mixerBottomCollapsed: true,
	mixerWideMeters: false,
	mixerWindowConfigs: [],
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
	audioShareDestination: 'both',
	audioShareTrackName: 'オーディオ共有',
	qualityTier: 'auto',
	qualityTierLocked: false,
	heavyEffectsOff: false,
	detectedCores: 0,
	detectedRamGB: 0,
	detectedGpu: '',
	detectedHwEncoder: false,
	machineDetected: false,
	currentTierReason: '',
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
	readonly scenes: ReadonlyArray<Scene>;
	readonly activeSceneId: string | null;
	readonly voiceFx: VoiceFxChain;
	/**
	 * Master insert chain: exactly 5 slots max (display and engine
	 * capacity), built-in + external VST3 mixed in the same insert
	 * system as the voice chain (picker / No Insert / bypass /
	 * deactivate / reorder / params / editor). Signal order per
	 * destination: strips/buses sends -> destination sum -> master
	 * mute/fader -> master inserts -> master output preamp ->
	 * output. Migrated profiles start empty.
	 */
	readonly masterInserts: ReadonlyArray<Vst3PluginSlot>;
	readonly dawShare: DawShareConfig;
	readonly discord: DiscordBotConfig;
	/** Legacy profile sample rate: internal processing is always
	 * 48 kHz; preserved when present, never generated or read. */
	readonly sampleRate?: number;
	/** Crashed-plugin blacklist (classId|module keys; legacy classId/path), persisted. */
	readonly vst3Blacklist: ReadonlyArray<string>;
	/** Confirmed-crash strike count per blacklist key. Only repeated
	 * crashes (>=2) blacklist; unauthorized/popup/timeout never do. */
	readonly vst3CrashStrikes?: Readonly<Record<string, number>>;
	readonly settings: StudioSettings;
}

/** Every insert slot (voice chain + master chain), for editor /
 * blacklist / crash handling that must not miss master slots. */
export function allInsertSlots(profile: Pick<StudioProfile, 'voiceFx' | 'masterInserts'>): Array<Vst3PluginSlot> {
	return [...profile.voiceFx.vst3Slots, ...(profile.masterInserts ?? [])];
}

export function defaultStudioProfile(): StudioProfile {
	const voiceMic: StudioSource = {
		id: 'voice-mic',
		kind: 'voice-mic',
		name: 'Voice Mic',
		enabled: true,
		deviceId: null,
		channelPairStart: 0,
		mono: false,
		latencyCompensationMs: 0,
		trackName: '',
		trackEnabled: true,
	};
	const dawShare: StudioSource = {
		id: 'daw-share',
		kind: 'daw-share',
		name: 'DAW Share',
		enabled: true,
		deviceId: null,
		channelPairStart: 0,
		mono: false,
		latencyCompensationMs: 0,
		trackName: '',
		trackEnabled: true,
	};
	const liveBus: StereoBus = {id: 'live-bus', name: 'Live', gainDb: 0, muted: false, solo: false, pan: 0, panLeft: -1, panRight: 1};
	const extraBuses: Array<StereoBus> = [
		{id: 'voice-bus', name: '声', gainDb: 0, muted: false, solo: false, pan: 0, panLeft: -1, panRight: 1},
		{id: 'mix-bus', name: 'Mix', gainDb: 0, muted: false, solo: false, pan: 0, panLeft: -1, panRight: 1},
		{id: 'discord-bus', name: 'Discord', gainDb: 0, muted: false, solo: false, pan: 0, panLeft: -1, panRight: 1},
		{id: 'monitor-bus', name: 'モニター', gainDb: 0, muted: false, solo: false, pan: 0, panLeft: -1, panRight: 1},
		{id: 'record-bus', name: '録音', gainDb: 0, muted: false, solo: false, pan: 0, panLeft: -1, panRight: 1},
	];
	return {
		version: STUDIO_PROFILE_VERSION,
		revision: 0,
		sources: [voiceMic, dawShare],
		strips: [
			{sourceId: voiceMic.id, gainDb: 0, muted: false, solo: false, pan: 0, preampPercent: 100},
			{sourceId: dawShare.id, gainDb: 0, muted: false, solo: false, pan: 0, panLeft: -1, panRight: 1, preampPercent: 100},
		],
		buses: [liveBus, ...extraBuses],
		// Initial routing only (changeable in the mixer): voice joins
		// the Voice subset, DAW gathers via the Live bus into the
		// Live subset. Master OUT feeds Fluxer Voice+Live and
		// Discord at once, so no separate Discord route exists.
		routes: [
			{id: 'route-voice-mic-call', fromId: voiceMic.id, toId: MASTER_IN_ID, masterDestination: 'fluxer-voice', enabled: true, gainDb: 0, mainOutput: true},
			{id: 'route-daw-live', fromId: dawShare.id, toId: liveBus.id, enabled: true, gainDb: 0, mainOutput: true},
			{id: 'route-live-fluxer', fromId: liveBus.id, toId: MASTER_IN_ID, masterDestination: 'fluxer-live', enabled: true, gainDb: 0, mainOutput: true},
		],
		scenes: [{id: 'scene-main', name: 'Main', placements: []}],
		activeSceneId: 'scene-main',
		voiceFx: {
			// New profiles have no gate: the gate is an optional insert
			// the user adds, not an always-on strip processor. Legacy
			// inputDeviceId/processors are not generated.
			vst3Slots: [],
			bypassed: false,
		},
		masterInserts: [],
		dawShare: {inputDeviceIds: [], inputKind: 'asio-loopback', deviceId: null, channelPair: [0, 1], targetProcessId: null, targetProcessName: null, inputs: []},
		discord: {applicationId: null, guildId: null, voiceChannelId: null, tokenSecretName: 'discord-bot-token', gainDb: 0, notificationsEnabled: true},
		vst3Blacklist: [],
		vst3CrashStrikes: {},
		// Born migrated: no legacy strip gate to convert, and the gate
		// insert must not be auto-added on first load.
		settings: {...DEFAULT_STUDIO_SETTINGS, gateInsertMigrated: true, masterInMigrated: true},
	};
}
