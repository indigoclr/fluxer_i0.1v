// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Low-spec operation: quality tiers and the degradation ladder.
 *
 * Pure module (no Electron, no I/O). Machine detection, pressure sampling
 * and applying the caps to capture/encode/metering are wiring concerns for
 * the caller; everything decidable from plain values lives here so it can
 * be unit tested.
 *
 * Priority order (2026-12-14): stability > portability > features >
 * lightweight/low CPU+memory. Under resource pressure load is shed in the
 * DEGRADATION_ORDER sequence; voice audio, mixer control and call
 * stability are protected and are never dropped silently to save load.
 */

export type QualityTier = 'high' | 'balanced' | 'low' | 'minimum';

/** Best to worst. Index arithmetic steps one tier down/up this list. */
export const QUALITY_TIER_ORDER: ReadonlyArray<QualityTier> = Object.freeze([
	'high',
	'balanced',
	'low',
	'minimum',
]);

export const QUALITY_TIER_LABELS: Readonly<Record<QualityTier, string>> = Object.freeze({
	high: '高',
	balanced: 'バランス',
	low: '低',
	minimum: '最低',
});

/**
 * One coherent set of choices per tier; values move together instead of
 * being scattered toggles. Scene values align with LIVE_SHARE_PRESETS in
 * Scenes.ts (high-quality / standard / low-latency) plus a minimum floor.
 */
export interface TierSettings {
	readonly sceneWidth: number;
	readonly sceneHeight: number;
	readonly sceneFps: number;
	readonly videoBitrateKbps: number;
	readonly meterFps: number;
	readonly animationsEnabled: boolean;
	readonly decorativeEffects: boolean;
	readonly previewFps: number;
	readonly simulcastLayers: number;
	readonly thumbnailCacheCapMB: number;
	/** Bounded drop-oldest PCM queue, in 20 ms frames (50 = 1 s). */
	readonly pcmQueueCapFrames: number;
	/**
	 * Warning threshold only: above this many VST3 slots the UI warns.
	 * It never blocks or unloads plugins by itself (10+ slots stay usable).
	 */
	readonly maxPluginsWarn: number;
	/** Tier's full caps assume a hardware encoder (see applyTierToSettings). */
	readonly hwEncodeRequired: boolean;
	readonly hwEncodePreferred: boolean;
}

export const TIER_SETTINGS: Readonly<Record<QualityTier, TierSettings>> = Object.freeze({
	high: Object.freeze({
		sceneWidth: 1920,
		sceneHeight: 1080,
		sceneFps: 60,
		videoBitrateKbps: 12000,
		// Mixer meters run at display rate on the high tier (2026-12-14):
		// transform-only DOM updates coalesced to rAF in the renderer,
		// so 60 fps is cheap; lower tiers step down as the CPU guard.
		meterFps: 60,
		animationsEnabled: true,
		decorativeEffects: true,
		previewFps: 30,
		simulcastLayers: 3,
		thumbnailCacheCapMB: 128,
		pcmQueueCapFrames: 50,
		maxPluginsWarn: 16,
		hwEncodeRequired: true,
		hwEncodePreferred: true,
	}),
	balanced: Object.freeze({
		sceneWidth: 1920,
		sceneHeight: 1080,
		sceneFps: 30,
		videoBitrateKbps: 6000,
		meterFps: 30,
		animationsEnabled: true,
		decorativeEffects: true,
		previewFps: 15,
		simulcastLayers: 2,
		thumbnailCacheCapMB: 64,
		pcmQueueCapFrames: 40,
		maxPluginsWarn: 12,
		hwEncodeRequired: false,
		hwEncodePreferred: true,
	}),
	low: Object.freeze({
		sceneWidth: 1280,
		sceneHeight: 720,
		sceneFps: 30,
		videoBitrateKbps: 2500,
		meterFps: 20,
		animationsEnabled: false,
		decorativeEffects: false,
		previewFps: 10,
		simulcastLayers: 1,
		thumbnailCacheCapMB: 32,
		pcmQueueCapFrames: 25,
		maxPluginsWarn: 8,
		hwEncodeRequired: false,
		hwEncodePreferred: true,
	}),
	minimum: Object.freeze({
		sceneWidth: 854,
		sceneHeight: 480,
		sceneFps: 15,
		videoBitrateKbps: 1200,
		meterFps: 10,
		animationsEnabled: false,
		decorativeEffects: false,
		previewFps: 5,
		simulcastLayers: 1,
		thumbnailCacheCapMB: 16,
		pcmQueueCapFrames: 15,
		maxPluginsWarn: 4,
		hwEncodeRequired: false,
		hwEncodePreferred: true,
	}),
});

/**
 * Load is shed in this order, least user impact first:
 * decorative animation/effects, then preview/meter refresh, then share
 * fps/resolution, then optional processing.
 */
export type DegradationStep =
	| 'decorative-animation-effects'
	| 'preview-meter-refresh'
	| 'share-fps-resolution'
	| 'optional-processing';

export const DEGRADATION_ORDER: ReadonlyArray<DegradationStep> = Object.freeze([
	'decorative-animation-effects',
	'preview-meter-refresh',
	'share-fps-resolution',
	'optional-processing',
]);

/**
 * Shed last, and never silently: if these cannot be kept the user is told
 * rather than the call degrading without explanation.
 */
export type ProtectedSubsystem = 'voice-audio' | 'mixer-control' | 'call-stability';

export const PROTECTED_FROM_DEGRADATION: ReadonlyArray<ProtectedSubsystem> = Object.freeze([
	'voice-audio',
	'mixer-control',
	'call-stability',
]);

export interface MachineSpec {
	/** Logical CPU cores; 0/unknown when detection failed. */
	readonly cores: number;
	/** Total RAM in GiB; 0/unknown when detection failed. */
	readonly totalRamGB: number;
	readonly gpuName: string;
	/** A hardware video encoder (NVENC/QuickSync/VAAPI/VideoToolbox...) exists. */
	readonly hwEncoder: boolean;
}

/** GPUs too weak to assume smooth compositing + encode at higher tiers. */
const WEAK_GPU_PATTERN =
	/hd graphics|uhd graphics 6|llvmpipe|swiftshader|microsoft basic|mali-g[0-5]|adreno \(tm\) [0-5]/i;

/** Discrete GPUs that justify the high tier on an otherwise mid machine. */
const DISCRETE_GPU_PATTERN = /geforce|rtx|gtx|radeon rx|radeon pro|intel arc|quadro/i;

/**
 * Starting tier from first-run machine detection. Thresholds are numeric
 * and deliberately conservative (stability first): unknown values start
 * low rather than assuming a fast machine, and the user can override in
 * settings where the detected values are shown.
 */
export function detectInitialTier(spec: MachineSpec): QualityTier {
	const cores = Number.isFinite(spec.cores) ? spec.cores : 0;
	const ramGB = Number.isFinite(spec.totalRamGB) ? spec.totalRamGB : 0;
	if (cores <= 0 || ramGB <= 0) return 'low';
	if (cores <= 2 || ramGB < 4) return 'minimum';
	if (cores <= 4 || ramGB < 8) return 'low';
	const weakGpu = WEAK_GPU_PATTERN.test(spec.gpuName);
	if (spec.hwEncoder && !weakGpu && ramGB >= 16 && (cores >= 8 || DISCRETE_GPU_PATTERN.test(spec.gpuName))) {
		return 'high';
	}
	// Software-only encoding on a mid machine saturates cores; start low
	// and let applyTierToSettings cap one step further for the encode.
	if (!spec.hwEncoder && (cores < 8 || ramGB < 16)) return 'low';
	if (weakGpu) return 'low';
	return 'balanced';
}

export interface PressureSample {
	/** Whole-machine or app CPU use, 0-100. */
	readonly cpuPercent: number;
	/** Memory pressure, 0 (none) .. 1 (exhausted). */
	readonly memoryPressure01: number;
	/** Encoder cannot keep up (encode time overruns frame budget). */
	readonly encodeOverload: boolean;
}

export interface TierDecision {
	readonly tier: QualityTier;
	/** User-visible reason for the current tier / this decision. */
	readonly reason: string;
	readonly changed: boolean;
}

export interface AutoTierOptions {
	/** Consecutive pressure samples before stepping down. Default 3. */
	readonly pressureSamplesToDegrade?: number;
	/** Consecutive clear samples before stepping back up. Default 10. */
	readonly clearSamplesToRecover?: number;
	/** Manual lock: pressure never changes the tier while locked. */
	readonly locked?: boolean;
}

const PRESSURE_CPU_PERCENT = 85;
const PRESSURE_MEMORY_01 = 0.85;
const CLEAR_CPU_PERCENT = 60;
const CLEAR_MEMORY_01 = 0.7;

function stepTier(tier: QualityTier, delta: number): QualityTier {
	const index = QUALITY_TIER_ORDER.indexOf(tier);
	const next = Math.min(QUALITY_TIER_ORDER.length - 1, Math.max(0, index + delta));
	return QUALITY_TIER_ORDER[next];
}

/**
 * Automatic degradation state machine. Sustained pressure steps the tier
 * down one step at a time (never straight to minimum); recovery steps
 * back up only after a clear period and never above the starting/manual
 * ceiling. A manual lock blocks all automatic changes. The caller feeds
 * samples at a fixed cadence and shows {tier, reason} to the user.
 */
export class AutoTierController {
	private tier: QualityTier;
	private ceiling: QualityTier;
	private locked: boolean;
	private pressureStreak = 0;
	private clearStreak = 0;
	private readonly pressureSamplesToDegrade: number;
	private readonly clearSamplesToRecover: number;

	constructor(initialTier: QualityTier, options: AutoTierOptions = {}) {
		this.tier = initialTier;
		this.ceiling = initialTier;
		this.locked = options.locked ?? false;
		this.pressureSamplesToDegrade = Math.max(1, options.pressureSamplesToDegrade ?? 3);
		this.clearSamplesToRecover = Math.max(1, options.clearSamplesToRecover ?? 10);
	}

	getTier(): QualityTier {
		return this.tier;
	}

	isLocked(): boolean {
		return this.locked;
	}

	setLocked(locked: boolean): void {
		this.locked = locked;
		// Do not let streaks built up while locked fire on unlock.
		this.pressureStreak = 0;
		this.clearStreak = 0;
	}

	/** Manual tier choice; also becomes the recovery ceiling. */
	setTierManual(tier: QualityTier): TierDecision {
		const changed = tier !== this.tier;
		this.tier = tier;
		this.ceiling = tier;
		this.pressureStreak = 0;
		this.clearStreak = 0;
		return {tier, reason: `手動で品質「${QUALITY_TIER_LABELS[tier]}」に設定しました`, changed};
	}

	sample(sample: PressureSample): TierDecision {
		if (this.locked) {
			this.pressureStreak = 0;
			this.clearStreak = 0;
			return {tier: this.tier, reason: '品質は手動ロック中です', changed: false};
		}
		const pressureCause = sample.encodeOverload
			? '映像エンコードが追いついていない'
			: sample.cpuPercent >= PRESSURE_CPU_PERCENT
				? 'CPU負荷が高い状態が続いている'
				: sample.memoryPressure01 >= PRESSURE_MEMORY_01
					? 'メモリ圧迫が続いている'
					: null;
		if (pressureCause != null) {
			this.clearStreak = 0;
			this.pressureStreak += 1;
			if (this.pressureStreak >= this.pressureSamplesToDegrade) {
				this.pressureStreak = 0;
				const next = stepTier(this.tier, 1);
				if (next === this.tier) {
					return {
						tier: this.tier,
						reason: `${pressureCause}ため最低品質で維持しています（音声・通話は保護）`,
						changed: false,
					};
				}
				this.tier = next;
				return {
					tier: next,
					reason: `${pressureCause}ため品質を「${QUALITY_TIER_LABELS[next]}」に下げました`,
					changed: true,
				};
			}
			return {tier: this.tier, reason: `${pressureCause}ため様子を見ています`, changed: false};
		}
		this.pressureStreak = 0;
		const clear =
			sample.cpuPercent < CLEAR_CPU_PERCENT && sample.memoryPressure01 < CLEAR_MEMORY_01 && !sample.encodeOverload;
		if (!clear) {
			this.clearStreak = 0;
			return {tier: this.tier, reason: '負荷は中程度のため品質を維持しています', changed: false};
		}
		this.clearStreak += 1;
		if (this.clearStreak >= this.clearSamplesToRecover) {
			this.clearStreak = 0;
			if (QUALITY_TIER_ORDER.indexOf(this.tier) <= QUALITY_TIER_ORDER.indexOf(this.ceiling)) {
				return {tier: this.tier, reason: '負荷が下がりましたが、設定した品質の上限に達しています', changed: false};
			}
			const next = stepTier(this.tier, -1);
			this.tier = next;
			return {
				tier: next,
				reason: `負荷が下がったため品質を「${QUALITY_TIER_LABELS[next]}」に戻しました`,
				changed: true,
			};
		}
		return {tier: this.tier, reason: '負荷が下がっており、回復を待っています', changed: false};
	}
}

export interface TierCappableSettings {
	readonly sceneWidth: number;
	readonly sceneHeight: number;
	readonly sceneFps: number;
	readonly videoBitrateKbps: number;
	readonly meterFps: number;
}

export interface AppliedTierSettings extends TierCappableSettings {
	/** Tier actually applied after the software-encode cap, if any. */
	readonly effectiveTier: QualityTier;
	/** True when software-only encoding capped the tier one step lower. */
	readonly softwareCapped: boolean;
	readonly tierSettings: TierSettings;
}

/**
 * Caps user scene values at the tier's coherent set. User values
 * below the cap are kept (the tier is a ceiling, not a forced preset).
 * Software-only encoding (hwEncoder=false) preemptively caps one tier
 * lower instead of saturating every core; at 'minimum' there is no lower
 * step, so the minimum caps apply as-is.
 *
 * Meter fps is the exception (2026-12-14): it is tier-owned, not a
 * user value (the manual editor was removed), so the tier's rate
 * applies directly — a stored value from an older, slower tier table
 * must not pin the meters — and it is NOT stepped down by the
 * software-encode cap, because meter drawing is transform-only and
 * unrelated to encode load. The tier itself (incl. auto-degradation
 * under CPU pressure) remains the CPU guard.
 */
export function applyTierToSettings(
	settings: TierCappableSettings,
	tier: QualityTier,
	options: {hwEncoder: boolean},
): AppliedTierSettings {
	const effectiveTier = options.hwEncoder ? tier : stepTier(tier, 1);
	const caps = TIER_SETTINGS[effectiveTier];
	// Fit inside the cap box preserving aspect; encoders want even sizes.
	const scale = Math.min(
		1,
		caps.sceneWidth / Math.max(1, settings.sceneWidth),
		caps.sceneHeight / Math.max(1, settings.sceneHeight),
	);
	const evenWithin = (value: number, cap: number) =>
		Math.min(Math.floor(cap / 2) * 2, Math.max(2, Math.round(value / 2) * 2));
	return {
		sceneWidth: evenWithin(settings.sceneWidth * scale, caps.sceneWidth),
		sceneHeight: evenWithin(settings.sceneHeight * scale, caps.sceneHeight),
		sceneFps: Math.min(settings.sceneFps, caps.sceneFps),
		videoBitrateKbps: Math.min(settings.videoBitrateKbps, caps.videoBitrateKbps),
		meterFps: TIER_SETTINGS[tier].meterFps,
		effectiveTier,
		softwareCapped: effectiveTier !== tier,
		tierSettings: caps,
	};
}

/**
 * One-click low-spec preset values for the settings profile: low tier,
 * heavy effects off. Locking is left to the user (auto-degrade may still
 * step down to minimum under pressure, which protects the call).
 */
export function lowSpecPreset(): {qualityTier: QualityTier; heavyEffectsOff: boolean} {
	return {qualityTier: 'low', heavyEffectsOff: true};
}

/**
 * Warning when the VST3 chain grows past what the tier expects. Warning
 * only: plugins are never blocked, bypassed or unloaded by this check.
 */
export function pluginLoadWarning(slotCount: number, tier: QualityTier): string | null {
	const threshold = TIER_SETTINGS[tier].maxPluginsWarn;
	if (slotCount <= threshold) return null;
	return (
		`VST3プラグインが${slotCount}段あります。品質「${QUALITY_TIER_LABELS[tier]}」では` +
		`${threshold}段までを目安としており、負荷で音声が不安定になる場合があります。` +
		'プラグインは自動では無効化されません。'
	);
}

/** Settings fields the low-spec hooks read (StudioSettings subset). */
export interface LowSpecSettingsLike {
	readonly qualityTier: 'auto' | QualityTier;
	readonly qualityTierLocked: boolean;
	readonly heavyEffectsOff: boolean;
	readonly detectedCores: number;
	readonly detectedRamGB: number;
	readonly detectedGpu: string;
	readonly detectedHwEncoder: boolean;
	readonly machineDetected: boolean;
}

/**
 * Resolve the tier in effect: a fixed choice wins; 'auto' uses the
 * first-run detection values, and undetected machines start low
 * (never assume a fast machine).
 */
export function resolveQualityTier(settings: LowSpecSettingsLike): QualityTier {
	if (settings.qualityTier !== 'auto') return settings.qualityTier;
	if (!settings.machineDetected) return 'low';
	return detectInitialTier({
		cores: settings.detectedCores,
		totalRamGB: settings.detectedRamGB,
		gpuName: settings.detectedGpu,
		hwEncoder: settings.detectedHwEncoder,
	});
}

/**
 * Everything a consumer needs to actually apply a tier, in one
 * object: encode caps (scene/fps/bitrate/simulcast), preview and
 * meter throttling, animation/decorative switches, thumbnail and
 * PCM queue caps. Main applies meter/PCM caps itself and exposes
 * the rest through bridge state for the share/preview consumers;
 * heavyEffectsOff forces the decorative step of the degradation
 * ladder regardless of tier. Voice audio is never capped here.
 */
export interface LowSpecHooks {
	readonly tier: QualityTier;
	readonly effectiveTier: QualityTier;
	readonly softwareCapped: boolean;
	readonly sceneWidth: number;
	readonly sceneHeight: number;
	readonly sceneFps: number;
	readonly videoBitrateKbps: number;
	readonly meterFps: number;
	readonly previewFps: number;
	readonly animationsEnabled: boolean;
	readonly decorativeEffects: boolean;
	readonly simulcastLayers: number;
	readonly thumbnailCacheCapMB: number;
	/** Drop-oldest PCM queue cap in 20 ms frames. */
	readonly pcmQueueCapFrames: number;
	/** Same cap in 10 ms engine batches (the main-process queue unit). */
	readonly pcmQueueCapBatches: number;
	readonly maxPluginsWarn: number;
	readonly heavyEffectsOff: boolean;
}

export function lowSpecHooks(
	settings: LowSpecSettingsLike,
	tierOverride?: QualityTier,
): LowSpecHooks {
	const tier = tierOverride ?? resolveQualityTier(settings);
	// Scene/meter values are tier-owned fixed caps, not profile settings.
	const applied = applyTierToSettings(TIER_SETTINGS.high, tier, {hwEncoder: settings.detectedHwEncoder});
	const caps = applied.tierSettings;
	return {
		tier,
		effectiveTier: applied.effectiveTier,
		softwareCapped: applied.softwareCapped,
		sceneWidth: applied.sceneWidth,
		sceneHeight: applied.sceneHeight,
		sceneFps: applied.sceneFps,
		videoBitrateKbps: applied.videoBitrateKbps,
		meterFps: applied.meterFps,
		previewFps: caps.previewFps,
		animationsEnabled: caps.animationsEnabled && !settings.heavyEffectsOff,
		decorativeEffects: caps.decorativeEffects && !settings.heavyEffectsOff,
		simulcastLayers: caps.simulcastLayers,
		thumbnailCacheCapMB: caps.thumbnailCacheCapMB,
		pcmQueueCapFrames: caps.pcmQueueCapFrames,
		pcmQueueCapBatches: Math.max(10, caps.pcmQueueCapFrames * 2),
		maxPluginsWarn: caps.maxPluginsWarn,
		heavyEffectsOff: settings.heavyEffectsOff,
	};
}
