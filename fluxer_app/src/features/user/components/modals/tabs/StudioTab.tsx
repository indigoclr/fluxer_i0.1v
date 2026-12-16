// SPDX-License-Identifier: AGPL-3.0-or-later

import {SettingsSection} from '@app/features/app/components/dialogs/shared/SettingsSection';
import {SettingsTabContainer} from '@app/features/app/components/dialogs/shared/SettingsTabLayout';
import {Accordion} from '@app/features/ui/accordion/Accordion';
import {
	historyCoalesceKey,
	ProfileHistory,
	shouldRecordHistory,
} from '@app/features/voice/components/mixer/MixerHistory';
import styles from '@app/features/user/components/modals/tabs/StudioTab.module.css';
import {
	AudioSettingsSection,
	InCallSettingsSection,
	VideoSettingsSection,
} from '@app/features/user/components/modals/tabs/VoiceVideoTab';
import * as ModalCommands from '@app/features/ui/commands/ModalCommands';
import * as VoiceSettingsCommands from '@app/features/voice/commands/VoiceSettingsCommands';
import {openDiscordModeSettings} from '@app/features/voice/components/discord/DiscordMode';
import {maxChannelPairStartForPlatform} from '@app/features/voice/components/mixer/AudioShareOutput';
import {MixerStripBank, MixerViewControls} from '@app/features/voice/components/mixer/ChannelStrip';
import {unfreezeDisplayedInserts} from '@app/features/voice/components/mixer/MixerFreeze';
import {
	countExternalVst3Slots,
	ensureMinimalMixerEntities,
	selectMinimalMixer,
	STEREO_BUS_DISPLAY_NAME,
} from '@app/features/voice/components/mixer/MinimalMixer';
import {setStudioMixerOpen} from '@app/features/voice/components/mixer/StudioMixerPanel';
import {BUILTIN_PLUGIN_DISPLAY_NAMES_LABEL} from '@fluxer/desktop_ipc/src/DesktopLabels';
import {getSectionDefinition} from '@app/features/user/components/settings_utils/SettingsSectionRegistry';
import {useLingui} from '@lingui/react/macro';
import {createDynamicDisplayRef} from '@app/features/voice/studio/DynamicDisplayVisibility';
import {MixerMeterProofLine} from '@app/features/voice/components/mixer/MixerMeterProof';
import {
	formatStudioLatencyDiagnostics,
	getStudioLatencySnapshot,
} from '@app/features/voice/studio/LatencyDiagnostics';
import {applyProfilePatch, flushDeferredProfileSave, PROFILE_SAVED_EVENT, profilePatch, saveProfilePatch} from '@app/features/voice/studio/ProfilePatch';
import {
	isDiscordVoiceSendUiVisible,
	isStudioMixerUiVisible,
	isStudioPluginUiVisible,
	isStudioSettingsSectionVisible,
} from '@app/features/voice/studio/StudioSendPolicy';
import {ensureFixedTrackInputVolumeMigrated} from '@app/features/voice/studio/FixedInputVolume';
import {StudioBridgeDiagnostics} from '@app/features/voice/studio/StudioBridgeDiagnostics';
import {getNativePlatformSync, isLinuxWaylandDesktopSession} from '@app/features/ui/utils/NativeUtils';
import type React from 'react';
import {useCallback, useEffect, useId, useMemo, useRef, useState} from 'react';

/**
 * スタジオ settings tab (unified settings, 2026-12-14).
 *
 * Gate display scope is absolute: sections/controls that are
 * not wired in the current gate are not rendered at all (not
 * greyed out), while displayed UI keeps its current appearance.
 * Gate 0 therefore shows standard audio/video/in-call settings,
 * the Discord entry, screen-share entry and low-spec controls;
 * mixer/routing/plugin/Master surfaces return only
 * at their wired gates. The mic test follows the actual send:
 * standard input in Gate 0, Master OUT from Gate 1.
 *
 * Talks to the main process through the `fluxerStudio` preload bridge
 * (same IPC channels as the old window). Settings persist via
 * api.saveProfile, which also reflects them into the native engine
 * immediately. UI strings are Japanese literals, as in the old window.
 */

// ---- Profile / API types (mirror fluxer_desktop/src/studio/Types.ts) ----

interface StudioSource {
	id: string;
	kind: string;
	name: string;
	enabled: boolean;
	deviceId: string | null;
	channelPairStart: number;
	/** Capture device label only. */
	deviceName?: string | null;
	inputKind?: string;
	inputGroup?: string;
	targetProcessId?: number | null;
	targetProcessName?: string | null;
}

interface ChannelStrip {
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
	inserts?: Array<Vst3Slot>;
}

interface StereoBus {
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
	inserts?: Array<Vst3Slot>;
}

interface Route {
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

interface Vst3Slot {
	id: string;
	classId: string | null;
	name: string;
	path: string;
	enabled: boolean;
	bypassed: boolean;
	stateBase64: string | null;
	/** Built-in insert kind; absent/null for VST3 slots. */
	builtinKind?: 'gate' | 'eq' | 'compressor' | 'gain' | null;
	/** Built-in insert parameters (saved in profile). */
	builtinParams?: Record<string, number | boolean>;
	/** Empty well placeholder: position kept, engine skips it. */
	empty?: boolean;
}

interface StudioSettings {
	latencyCompensationMs: number;
	masterGainDb: number;
	masterMuted: boolean;
	masterSoloSafe: boolean;
	voiceInputChannel?: 'left' | 'right' | 'stereo';
	mixerPeakHold: '3s' | 'infinite' | 'none';
	mixerPanelHeightPx?: number;
	mixerBottomCollapsed?: boolean;
	mixerFrozenInsertEnabled?: Record<string, boolean> | null;
	// Saved legacy mixer display/preset data is preserved in
	// the profile by the backend, never displayed or wired.
	screenShareRegionEnabled: boolean;
	screenShareRegionX: number;
	screenShareRegionY: number;
	screenShareRegionWidth: number;
	screenShareRegionHeight: number;
	screenShareRegionDisplayId?: string | null;
	screenShareRegionScaleFactor?: number;
	screenShareRegionNormalized?: {x: number; y: number; width: number; height: number} | null;
	audioShareEnabled: boolean;
	/** Designated output shared as screen share without video. */
	audioShareOutput?: {name: string; [key: string]: unknown} | null;
	/** Low-spec quality tier (mirror fluxer_desktop/src/studio/Types.ts; optional for old profiles). */
	qualityTier?: 'auto' | 'high' | 'balanced' | 'low' | 'minimum';
	qualityTierLocked?: boolean;
	heavyEffectsOff?: boolean;
	pluginEditorAlwaysOnTop?: boolean;
	pluginEditorPositions?: Record<string, {x: number; y: number}>;
}

interface MachineInfo {
	cores: number;
	cpuModel: string;
	totalRamGB: number;
	freeRamGB: number;
	gpuName: string;
	hwEncoder: boolean;
	platform: string;
	osRelease: string;
}

interface MachineLoad {
	cpuPercent: number;
	systemCpuPercent?: number;
	appTreeCpuPercent?: number;
	memoryPressure01: number;
	rssMB: number;
}

interface StudioProfile {
	version: number;
	revision?: number;
	sources: Array<StudioSource>;
	strips: Array<ChannelStrip>;
	buses: Array<StereoBus>;
	routes: Array<Route>;
	masterInserts?: Array<Vst3Slot>;
	voiceFx: {
		inputDeviceId?: string | null;
		vst3Slots: Array<Vst3Slot>;
		bypassed: boolean;
	};
	discord: {
		applicationId: string | null;
		tokenSecretName: string;
		gainDb: number;
		notificationsEnabled?: boolean;
	};
	vst3Blacklist: Array<string>;
	settings: StudioSettings;
}

interface FoundPlugin {
	name: string;
	path: string;
	classId?: string | null;
	category?: string | null;
	moduleName?: string;
	isWaveShell?: boolean;
	vendor?: string | null;
	version?: string | null;
	subCategories?: string | null;
	sdkVersion?: string | null;
	authorization?: {status: string; source: string; detail: string; guidance: string};
	scanError?: string | null;
	blacklistCandidate?: boolean;
	scanDiagnostics?: string;
}

interface EngineStatus {
	binaryPath: string | null;
	running: boolean;
	ready?: boolean;
	version?: string | null;
	platform?: string | null;
	restartCount?: number;
	lastError?: string | null;
	fixedInputError?: string | null;
	levels?: {
		sources?: Array<{sourceId: string; leftDb: number; rightDb: number; state: string}>;
		buses?: Array<{busId: string; leftDb: number; rightDb: number}>;
		voiceDb: number;
		liveLeftDb: number;
		liveRightDb: number;
		masterLeftDb?: number;
		masterRightDb?: number;
		/** Per built-in-slot gain reduction, when the engine reports it. */
		builtinGr?: Array<{slotId: string; grDb: number; clip: boolean; gateOpen?: boolean | null; inDb?: number; outDb?: number}>;
		chainSlots?: Array<{slotId: string; loaded: boolean; bypassed: boolean; failed: boolean; processed: boolean; inDb: number; outDb: number}>;
		tickLateMs?: number;
		captureRingMs?: number;
		captureRingMicMs?: number;
		captureRingInputMs?: number;
		engineProcessMsMax?: number;
	} | null;
	/** Measured 1 Hz capture/engine diagnostics (independent of meters). */
	latencyDiagnostics?: {
		tickLateMs: number;
		captureRingMs: number;
		captureRingMicMs: number;
		captureRingInputMs: number;
		engineProcessMsMax: number;
	} | null;
	droppedPcmFrames?: number;
	silenceWarning?: {source?: string; silent: boolean; message?: string; kind?: string} | null;
	silenceWarnings?: Array<{source: string; silent: boolean; message: string; kind?: string}>;
	slotFaults?: Array<{slotId: string; reason: string}>;
	loadingSlotIds?: Array<string>;
	desiredRunning?: boolean;
	stopReason?: string | null;
	activeSources?: Array<string>;
	activity?: {inCall: boolean; liveSharing: boolean; discordSending: boolean; studioUiVisible: boolean};
	monitorMode?: boolean;
	latency?: {
		totalMs: number;
		totalSamples: number;
		path?: {
			captureRingMs: number;
			engineBlockMs?: number;
			pluginMs?: number;
			voicePluginMs?: number;
			masterPluginMs?: number;
			compensationMs: number;
			bridgeMs?: number;
			workletMs: number;
			estimatedVoiceMs: number;
			estimatedLiveMs: number;
		} | null;
		slots: Array<{
			slotId: string;
			latencySamples?: number;
			failed?: boolean;
			bypassed?: boolean;
			chain?: string;
			loading?: boolean;
		}>;
	} | null;
}

interface PowerPlan {
	vst3Active: boolean;
	inputCaptureActive: boolean;
	meterFps: number;
	/** Main-process quality controller output (the only controller). */
	quality?: {
		effectiveTier: QualityTierName;
		videoWidth: number;
		videoHeight: number;
		videoFps: number;
		videoBitrateKbps: number;
		meterFps: number;
		previewFps?: number;
		simulcastLayers?: number;
		animationsEnabled?: boolean;
		decorativeEffects?: boolean;
		pluginWarnAbove: number;
		reason: string;
	};
	load?: MachineLoad;
	[key: string]: unknown;
}

interface SaveResult {
	ok: boolean;
	profile: StudioProfile;
	problems: Array<string>;
	revision?: number;
	error?: string;
}

interface FluxerStudioApi {
	getProfile(): Promise<{profile: StudioProfile} | StudioProfile>;
	saveProfile(profile: StudioProfile): Promise<SaveResult>;
	updateProfile?(patch: unknown): Promise<unknown>;
	scanVst3(folders: Array<string>, force?: boolean): Promise<Array<FoundPlugin>>;
	updateActivity(activity: unknown): Promise<PowerPlan>;
	powerPlan(): Promise<PowerPlan>;
	clearBlacklist(): Promise<{profile: StudioProfile}>;
	engineStatus(): Promise<EngineStatus>;
	machineInfo(): Promise<MachineInfo>;
}

// ---- Mixer initialization: minimal configuration only ----
//
// Mixer presets were abolished 2026-12-15 (deletion decision):
// no preset UI, save, load or list. The saved preset data is
// preserved untouched in the profile, neither displayed nor
// wired. Initialization touches exactly the displayed minimal
// configuration; hidden legacy state stays preserved.

/** Initialize only the displayed minimal configuration. */
function resetMinimalMixer(next: StudioProfile): void {
	ensureMinimalMixerEntities(next);
	const selection = selectMinimalMixer(next);
	for (const strip of next.strips) {
		if (strip.sourceId !== selection.fixedSource.id && strip.sourceId !== selection.additionalSource.id) continue;
		strip.gainDb = 0;
		strip.pan = 0;
		// Dual pan is displayed only on the stereo additional
		// track; the fixed track's hidden dual-pan values and
		// every hidden strip stay preserved.
		if (strip.sourceId === selection.additionalSource.id) {
			strip.panLeft = -1;
			strip.panRight = 1;
		}
		strip.muted = false;
		strip.solo = false;
		strip.preampPercent = 100;
		strip.inactive = false;
		strip.soloSafe = false;
	}
	for (const bus of next.buses) {
		if (bus.id !== selection.bus.id) continue;
		bus.gainDb = 0;
		bus.pan = 0;
		bus.panLeft = -1;
		bus.panRight = 1;
		bus.muted = false;
		bus.solo = false;
		bus.soloSafe = false;
		bus.preampPercent = 100;
		bus.inactive = false;
	}
	// Unfreeze the displayed chains only, restoring their
	// saved enabled state; hidden freeze entries are kept
	// (same MixerFreeze model as the mixer toggle).
	next.settings.mixerFrozenInsertEnabled = unfreezeDisplayedInserts(
		[
			...next.voiceFx.vst3Slots,
			...(selection.additionalStrip.inserts ?? []),
			...(selection.bus.inserts ?? []),
		],
		next.settings.mixerFrozenInsertEnabled,
	);
	next.voiceFx.bypassed = false;
	for (const slot of [
		...next.voiceFx.vst3Slots,
		...(selection.additionalStrip.inserts ?? []),
		...(selection.bus.inserts ?? []),
	]) {
		if (slot.empty !== true) slot.bypassed = false;
	}
}

function getStudioApi(): FluxerStudioApi | null {
	if (typeof window === 'undefined') return null;
	return (window as unknown as {fluxerStudio?: FluxerStudioApi}).fluxerStudio ?? null;
}

// ---- Low-spec quality tiers ----
// SINGLE CONTROLLER: the main process (QualityTier.ts +
// AutoTierController in StudioIpc) resolves the effective tier and caps
// video/meter values. This renderer only writes the user's tier
// selection / lock / heavy-effects choice (machine detection is
// runtime state in main, never stored in the profile),
// and displays main's effective tier from powerPlan().quality. It must
// never sample load to degrade/recover, nor write video/meter fields:
// two controllers used to fight over the same settings. The table below
// is a display fallback until the first powerPlan reply arrives.

type QualityTierName = 'high' | 'balanced' | 'low' | 'minimum';
type QualityTierSetting = 'auto' | QualityTierName;

const TIER_ORDER: ReadonlyArray<QualityTierName> = ['minimum', 'low', 'balanced', 'high'];
const TIER_LABELS: Record<QualityTierSetting, string> = {
	auto: '自動',
	high: '高',
	balanced: 'バランス',
	low: '低',
	minimum: '最低',
};
const TIER_TABLE: Record<
	QualityTierName,
	{videoWidth: number; videoHeight: number; videoFps: number; videoBitrateKbps: number; meterFps: number; pluginWarnAbove: number}
> = {
	high: {videoWidth: 1920, videoHeight: 1080, videoFps: 60, videoBitrateKbps: 12000, meterFps: 60, pluginWarnAbove: 16},
	balanced: {videoWidth: 1920, videoHeight: 1080, videoFps: 30, videoBitrateKbps: 6000, meterFps: 30, pluginWarnAbove: 12},
	low: {videoWidth: 1280, videoHeight: 720, videoFps: 30, videoBitrateKbps: 2500, meterFps: 20, pluginWarnAbove: 8},
	minimum: {videoWidth: 854, videoHeight: 480, videoFps: 15, videoBitrateKbps: 1200, meterFps: 10, pluginWarnAbove: 4},
};

const WEAK_GPU_PATTERN = /hd graphics|uhd graphics 6|llvmpipe|swiftshader|microsoft basic|mali-g[0-5]|adreno \(tm\) [0-5]/i;
const DISCRETE_GPU_PATTERN = /geforce|rtx|gtx|radeon rx|radeon pro|intel arc|quadro/i;

/** Mirror of detectInitialTier in QualityTier.ts (keep thresholds in sync). */
function baseTierForMachine(cores: number, ramGB: number, gpuName: string, hwEncoder: boolean): QualityTierName {
	if (cores <= 0 || ramGB <= 0) return 'low';
	if (cores <= 2 || ramGB < 4) return 'minimum';
	if (cores <= 4 || ramGB < 8) return 'low';
	const weakGpu = WEAK_GPU_PATTERN.test(gpuName);
	if (hwEncoder && !weakGpu && ramGB >= 16 && (cores >= 8 || DISCRETE_GPU_PATTERN.test(gpuName))) return 'high';
	if (!hwEncoder && (cores < 8 || ramGB < 16)) return 'low';
	if (weakGpu) return 'low';
	return 'balanced';
}

function stepTier(tier: QualityTierName, delta: number): QualityTierName {
	const index = TIER_ORDER.indexOf(tier);
	return TIER_ORDER[Math.min(TIER_ORDER.length - 1, Math.max(0, index + delta))] ?? tier;
}

/** Software-only encode caps the applied tier one step lower. */
function capTierForSoftware(tier: QualityTierName, hwEncoder: boolean | undefined): QualityTierName {
	return hwEncoder === false ? stepTier(tier, -1) : tier;
}

// ---- Small form primitives (plain inputs, theme CSS variables) ----

// Section descriptions have a single source: the registry
// (StudioSections.ts). Headings, sidebar and search all read it.

// Top-level sections use the original SettingsSection (collapsible
// Accordion form) with registry ids, so sidebar sub-items, scroll-spy,
// search and heading deep links work exactly like other settings tabs.
// Nested subsections use the compact Accordion and are not registered.
function Section(props: {title: string; id?: string; defaultOpen?: boolean; children: React.ReactNode}): React.ReactElement {
	const {i18n} = useLingui();
	const nestedId = useId().replace(/[^A-Za-z0-9_-]/g, '');
	const registryDescription =
		props.id != null
			? (() => {
					const def = getSectionDefinition(props.id, 'studio');
					return def != null && 'description' in def ? def.description : undefined;
				})()
			: undefined;
	if (props.id != null) {
		return (
			<SettingsSection
				id={props.id}
				tabType="studio"
				title={props.title}
				description={registryDescription != null ? i18n._(registryDescription) : undefined}
				isAdvanced
				defaultExpanded={props.defaultOpen ?? false}
				data-flx="user.studio-tab.section"
			>
				{props.children}
			</SettingsSection>
		);
	}
	return (
		<Accordion
			id={`studio-subsection-${nestedId}`}
			title={props.title}
			defaultExpanded={props.defaultOpen ?? false}
			compact
			className={styles.subsection}
			data-flx="user.studio-tab.subsection"
		>
			{props.children}
		</Accordion>
	);
}

function Note(props: {children: React.ReactNode}): React.ReactElement {
	return <p className={styles.note}>{props.children}</p>;
}

function Check(props: {
	label: string;
	checked: boolean;
	disabled?: boolean;
	onChange: (checked: boolean) => void;
}): React.ReactElement {
	return (
		<label className={styles.checkLabel}>
			<input
				type="checkbox"
				checked={props.checked}
				disabled={props.disabled}
				onChange={(e) => props.onChange(e.target.checked)}
			/>
			{props.label}
		</label>
	);
}

/**
 * Numeric entry commits on blur/Enter (Fluxer settings convention),
 * not per keystroke: clearing the field used to apply 0 immediately
 * and every intermediate digit cost a whole-profile edit + save.
 * Esc cancels back to the committed value. Range sliders stay live.
 */
function NumberInput(props: {
	ariaLabel: string;
	value: number;
	min?: number;
	max?: number;
	step?: number;
	disabled?: boolean;
	onChange: (value: number) => void;
}): React.ReactElement {
	const [text, setText] = useState<string | null>(null);
	const commit = () => {
		if (text == null) return;
		const parsed = Number(text);
		setText(null);
		if (text.trim() === '' || !Number.isFinite(parsed)) return;
		const clamped = Math.min(props.max ?? parsed, Math.max(props.min ?? parsed, parsed));
		if (clamped !== props.value) props.onChange(clamped);
	};
	return (
		<input
			className={styles.numberInput}
			type="number"
			aria-label={props.ariaLabel}
			disabled={props.disabled}
			value={text ?? props.value}
			min={props.min}
			max={props.max}
			step={props.step ?? 1}
			onChange={(e) => setText(e.target.value)}
			onBlur={commit}
			onKeyDown={(e) => {
				if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
				else if (e.key === 'Escape') { e.stopPropagation(); setText(null); (e.target as HTMLInputElement).blur(); }
			}}
		/>
	);
}

function NumField(props: {
	label: string;
	value: number;
	min?: number;
	max?: number;
	step?: number;
	disabled?: boolean;
	onChange: (value: number) => void;
}): React.ReactElement {
	return (
		<label className={styles.label}>
			{props.label}
			<NumberInput ariaLabel={props.label} value={props.value} min={props.min} max={props.max} step={props.step} disabled={props.disabled} onChange={props.onChange} />
		</label>
	);
}

function Btn(props: {
	children: React.ReactNode;
	onClick: () => void;
	big?: boolean;
	ariaLabel?: string;
	disabled?: boolean;
	title?: string;
}): React.ReactElement {
	return (
		<button
			type="button"
			aria-label={props.ariaLabel}
			disabled={props.disabled}
			title={props.title}
			className={props.big ? `${styles.button} ${styles.bigButton}` : styles.button}
			onClick={props.onClick}
		>
			{props.children}
		</button>
	);
}

type SectionMessage = {text: string; ok: boolean};

export default function StudioTab(props: {embedded?: boolean} = {}): React.ReactElement {
	const apiRef = useRef<FluxerStudioApi | null>(getStudioApi());
	const api = apiRef.current;
	const [profile, setProfile] = useState<StudioProfile | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [engine, setEngine] = useState<EngineStatus | null>(null);
	const [engineError, setEngineError] = useState(false);
	const [messages, setMessages] = useState<Record<string, SectionMessage>>({});
	// VST3
	const [vst3Folder, setVst3Folder] = useState('');
	const [foundPlugins, setFoundPlugins] = useState<Array<FoundPlugin>>([]);
	const [foundIndex, setFoundIndex] = useState(0);
	const [pluginFilter, setPluginFilter] = useState('');
	const [scanStatus, setScanStatus] = useState('未スキャン');
	const [powerText, setPowerText] = useState('');
	const [dirty, setDirty] = useState(false);
	const [savedText, setSavedText] = useState('');
	const [machineNotice, setMachineNotice] = useState<string | null>(null);
	const [machineInfoState, setMachineInfoState] = useState<MachineInfo | null>(null);
	const [mainQuality, setMainQuality] = useState<PowerPlan['quality'] | null>(null);
	const [loadSample, setLoadSample] = useState<MachineLoad | null>(null);
	const detectStartedRef = useRef(false);
	const baseProfileRef = useRef<StudioProfile | null>(null);
	const profileRef = useRef<StudioProfile | null>(null);
	const versionRef = useRef(0);
	const autosaveTimer = useRef<number | null>(null);
	// Drag-end commit timer + whether main currently holds a
	// deferred (engine-applied, not yet persisted) edit of ours.
	const commitTimer = useRef<number | null>(null);
	const deferredRef = useRef(false);
	const saveRef = useRef<((section: string, override?: StudioProfile, deferPersist?: boolean) => Promise<SaveResult | null>) | null>(null);

	const setMsg = useCallback((section: string, text: string, ok = true) => {
		setMessages((prev) => ({...prev, [section]: {text, ok}}));
	}, []);

	const scheduleAutosave = useCallback((immediate = false) => {
		if (immediate) {
			// Discrete ops (mute/solo/routing/undo) used to wait out
			// the full 900 ms debounce before the engine heard them.
			if (autosaveTimer.current != null) window.clearTimeout(autosaveTimer.current);
			autosaveTimer.current = null;
			if (commitTimer.current != null) window.clearTimeout(commitTimer.current);
			commitTimer.current = null;
			void saveRef.current?.('autosave');
			return;
		}
		// Drag-end commit debounce (reset per edit): continuous
		// edits defer the disk write in main; one save lands here,
		// 700 ms after the last edit, instead of one per tick.
		if (commitTimer.current != null) window.clearTimeout(commitTimer.current);
		commitTimer.current = window.setTimeout(() => {
			commitTimer.current = null;
			void saveRef.current?.('autosave');
		}, 700);
		// Continuous drags: throttle with max wait, not a resetting
		// debounce (which starved the engine until the pointer paused
		// for 900 ms). First edit arms the timer; later edits ride it.
		// Only persistence is deferred; the engine hears every tick.
		if (autosaveTimer.current != null) return;
		autosaveTimer.current = window.setTimeout(() => {
			autosaveTimer.current = null;
			void saveRef.current?.('autosave', undefined, true);
		}, 150);
	}, []);

	const historyRef = useRef(new ProfileHistory<StudioProfile>());
	const lastEditAtRef = useRef(0);
	const lastEditKeyRef = useRef<string | null>(null);
	const rootRef = useRef<HTMLDivElement | null>(null);
	// Visibility is observed through a callback ref, never a mount
	// effect over rootRef.current: this tab first renders a loading
	// placeholder (profile == null) whose root is a different
	// element, so a mount-effect bind saw null, latched
	// displayVisible=false forever, reported metersVisible=false
	// to main, and the visibly-open settings mixer never received
	// a levels push (meters dead in settings only; the call panel
	// root exists at mount, so it worked). The callback ref is
	// attached to every root branch below and rebinds on swap.
	// Starts false (fail-closed) until the first real observation.
	const [displayVisible, setDisplayVisible] = useState(false);
	const displayRef = useMemo(() => createDynamicDisplayRef(setDisplayVisible), []);
	const rootCallbackRef = useCallback(
		(element: HTMLDivElement | null) => {
			rootRef.current = element;
			displayRef(element);
		},
		[displayRef],
	);
	// Wayland: the portal owns source selection and drag-region
	// capture cannot start, so region guidance/preview is not
	// shown (same gate as the picker). Saved region values are
	// kept untouched. Unknown until read: show nothing region-
	// specific rather than claim a control that may not work.
	const [waylandSession, setWaylandSession] = useState<boolean | null>(null);
	useEffect(() => {
		let mounted = true;
		void isLinuxWaylandDesktopSession().then((value) => {
			if (mounted) setWaylandSession(value);
		});
		return () => {
			mounted = false;
		};
	}, []);
	const vst3FolderPlaceholder =
		getNativePlatformSync() === 'linux'
			? '/usr/lib/vst3'
			: getNativePlatformSync() === 'macos'
				? '/Library/Audio/Plug-Ins/VST3'
				: 'C:\\Program Files\\Common Files\\VST3';
	const dirtyRef = useRef(false);
	const savingRef = useRef(false);
	const [, setHistoryTick] = useState(0);
	const historyFlagsRef = useRef('');
	const syncHistoryTick = useCallback(() => {
		const flags = `${historyRef.current.canUndo}/${historyRef.current.canRedo}`;
		if (flags !== historyFlagsRef.current) {
			historyFlagsRef.current = flags;
			setHistoryTick((t) => t + 1);
		}
	}, []);
	const update = useCallback(
		(mutate: (draft: StudioProfile) => void, immediate = false) => {
			const prev = profileRef.current;
			if (prev == null) return;
			const next = structuredClone(prev);
			mutate(next);
			const key = historyCoalesceKey(prev, next);
			if (key == null) return;
			const now = Date.now();
			if (
				shouldRecordHistory({
					immediate,
					key,
					lastKey: lastEditKeyRef.current,
					lastAtMs: lastEditAtRef.current,
					nowMs: now,
				})
			) {
				historyRef.current.push(prev);
			}
			lastEditAtRef.current = now;
			lastEditKeyRef.current = immediate ? null : key;
			syncHistoryTick();
			versionRef.current += 1;
			dirtyRef.current = true;
			setDirty(true);
			profileRef.current = next;
			setProfile(next);
			scheduleAutosave(immediate);
		},
		[scheduleAutosave, syncHistoryTick],
	);

	const applyHistory = useCallback((next: StudioProfile | null) => {
		if (next == null) return;
		lastEditAtRef.current = 0;
		lastEditKeyRef.current = null;
		versionRef.current += 1;
		dirtyRef.current = true;
		setDirty(true);
		profileRef.current = next;
		setProfile(next);
		syncHistoryTick();
		scheduleAutosave(true);
	}, [scheduleAutosave, syncHistoryTick]);
	const undo = useCallback(() => { const cur = profileRef.current; if (cur) applyHistory(historyRef.current.undo(cur)); }, [applyHistory]);
	const redo = useCallback(() => { const cur = profileRef.current; if (cur) applyHistory(historyRef.current.redo(cur)); }, [applyHistory]);
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			const target = e.target as HTMLElement | null;
			if (target == null || rootRef.current == null || !rootRef.current.contains(target)) return;
			if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable) return;
			if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); }
			else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); }
		};
		window.addEventListener('keydown', onKey);
		return () => window.removeEventListener('keydown', onKey);
	}, [undo, redo]);

	// Cross-surface sync: adopt a confirmed save from another
	// surface (mixer panel, picker, Discord settings) while this
	// tab has no unsaved edits, instead of showing the stale
	// loaded profile (whose next array patch would revert it).
	// Adopting clears undo history (snapshots predate the edit).
	useEffect(() => {
		const onProfileSaved = (event: Event) => {
			if (dirtyRef.current || savingRef.current) return;
			const detail = (event as CustomEvent<{profile?: StudioProfile; source?: string}>).detail;
			if (detail?.source === 'settings' || detail?.profile == null) return;
			const confirmed = detail.profile;
			if ((confirmed.revision ?? 0) <= (baseProfileRef.current?.revision ?? profileRef.current?.revision ?? 0)) return;
			profileRef.current = confirmed;
			baseProfileRef.current = confirmed;
			setProfile(confirmed);
			historyRef.current.clear();
			lastEditAtRef.current = 0;
			lastEditKeyRef.current = null;
			syncHistoryTick();
		};
		window.addEventListener(PROFILE_SAVED_EVENT, onProfileSaved);
		return () => window.removeEventListener(PROFILE_SAVED_EVENT, onProfileSaved);
	}, [syncHistoryTick]);

	// Commit deferred drag edits on unmount (screen transition)
	// and when the window is hidden/minimized.
	useEffect(
		() => () => {
			if (autosaveTimer.current != null) window.clearTimeout(autosaveTimer.current);
			if (commitTimer.current != null) window.clearTimeout(commitTimer.current);
			if (dirtyRef.current || deferredRef.current) void saveRef.current?.('autosave');
		},
		[],
	);
	useEffect(() => {
		const onVisibility = () => {
			if (document.visibilityState === 'hidden' && (dirtyRef.current || deferredRef.current)) {
				void saveRef.current?.('autosave');
			}
		};
		document.addEventListener('visibilitychange', onVisibility);
		return () => document.removeEventListener('visibilitychange', onVisibility);
	}, []);

	// Monitor mode while studio settings are open: capture runs
	// outside a call (no publish) and keeps running while the window
	// is minimized/background or settings are stored behind another
	// modal; only meters/dynamic display stop (metersVisible).
	useEffect(() => {
		if (!api) return;
		// Gate 0 settings must not start hidden mixer capture/meters.
		const mixerVisible = isStudioMixerUiVisible();
		void api
			.updateActivity({
				studioUiVisible: mixerVisible,
				metersVisible: mixerVisible && displayVisible,
				source: 'settings',
			})
			.catch(() => undefined);
	}, [api, displayVisible]);
	useEffect(() => () => {
		if (!api) return;
		void api.updateActivity({studioUiVisible: false, metersVisible: false, source: 'settings'}).catch(() => undefined);
	}, [api]);

	const engineKeyRef = useRef('');
	const planKeyRef = useRef('');
	const refreshEngine = useCallback(async () => {
		if (!api) return;
		try {
			const status = await api.engineStatus();
			// Skip the whole-tab re-render when nothing displayed
			// changed (levels compared at the displayed 0.1 dB).
			const lv = status?.levels;
			const key = status == null ? 'null' : [
				status.running, status.ready, status.version, status.platform,
				status.restartCount, status.stopReason, status.monitorMode,
				status.binaryPath, status.lastError,
				status.silenceWarning?.silent, status.silenceWarning?.message,
				(status.silenceWarnings ?? []).map((w) => `${w.source}:${w.kind ?? ''}:${w.message}`).join(','),
				(status.slotFaults ?? []).map((f) => `${f.slotId}:${f.reason}`).join(','),
			(status.loadingSlotIds ?? []).join(','),
				(status.activeSources ?? []).join(','),
				status.activity?.inCall, status.activity?.liveSharing, status.activity?.discordSending,
				status.latency == null ? '' : [status.latency.totalMs, status.latency.path?.estimatedVoiceMs ?? 0, status.latency.path?.estimatedLiveMs ?? 0, status.latency.path?.captureRingMs ?? 0, status.latency.path?.compensationMs ?? 0, status.latency.path?.workletMs ?? 0].map((v) => Math.round(v)).join(','),
				(status.latency?.slots ?? []).map((slot) => `${slot.slotId}:${slot.latencySamples ?? ''}:${slot.failed ? 1 : 0}:${slot.bypassed ? 1 : 0}`).join(','),
				(() => { const d = status.latencyDiagnostics ?? lv; return d == null ? '' : [d.tickLateMs, d.captureRingMs, d.captureRingMicMs, d.captureRingInputMs, d.engineProcessMsMax].map((v) => (v == null ? '' : Math.round(v * 10))).join(','); })(),
				status.droppedPcmFrames ?? '',
				getStudioLatencySnapshot().map((entry) => `${entry.path}:${entry.pcmIpcMs == null ? '' : Math.round(entry.pcmIpcMs)}:${entry.workletStandingMs == null ? '' : Math.round(entry.workletStandingMs)}:${entry.underrunFrames ?? ''}`).join(','),
			].join('|');
			if (key !== engineKeyRef.current) {
				engineKeyRef.current = key;
				setEngine(status);
			}
			const plan = await api.powerPlan().catch(() => null);
			const planKey = JSON.stringify([plan?.quality ?? null, plan?.load ?? null]);
			if (planKey !== planKeyRef.current) {
				planKeyRef.current = planKey;
				if (plan?.quality) setMainQuality(plan.quality);
				if (plan?.load) setLoadSample(plan.load);
			}
			setEngineError(false);
		} catch {
			setEngineError(true);
		}
	}, [api]);

	// Profile load: once per mount. Visibility toggles must never
	// reload the profile over dirty edits racing the autosave.
	useEffect(() => {
		if (!api) return;
		let cancelled = false;
		const versionAtLoad = versionRef.current;
		void (async () => {
			try {
				await ensureFixedTrackInputVolumeMigrated();
				const loaded = await api.getProfile();
				const loadedProfile = ('profile' in loaded ? loaded.profile : loaded) as StudioProfile;
				if (cancelled) return;
				if (dirtyRef.current || versionRef.current !== versionAtLoad) {
					// Edited while loading: local edits win; only the
					// confirmed base moves so the patch diff stays sane.
					baseProfileRef.current = loadedProfile;
				} else {
					setProfile(loadedProfile);
					profileRef.current = loadedProfile;
					baseProfileRef.current = loadedProfile;
				}
				const plan = await api.powerPlan().catch(() => null);
				if (plan && !cancelled) {
					setPowerText(powerPlanText(plan));
					if (plan.quality) setMainQuality(plan.quality);
					if (plan.load) setLoadSample(plan.load);
				}
			} catch (error) {
				if (!cancelled) setLoadError(`プロファイル読込失敗: ${String(error)}`);
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [api]);

	// Engine/power polling only; never touches the profile.
	useEffect(() => {
		if (!api) return;
		void refreshEngine();
		if (!displayVisible) return;
		const timer = window.setInterval(() => void refreshEngine(), 1000);
		return () => window.clearInterval(timer);
	}, [api, refreshEngine, displayVisible]);

	const saveInnerRef = useRef<((section: string, override?: StudioProfile, deferPersist?: boolean) => Promise<SaveResult | null>) | null>(null);
	const saveProfileNow = useCallback(
		async (section: string, override?: StudioProfile, deferPersist = false): Promise<SaveResult | null> => {
			if (!api || saveInnerRef.current == null) return null;
			savingRef.current = true;
			try {
				return await saveInnerRef.current(section, override, deferPersist);
			} finally {
				savingRef.current = false;
			}
		},
		[api],
	);
	const saveProfileNowInner = useCallback(
		async (section: string, override?: StudioProfile, deferPersist = false): Promise<SaveResult | null> => {
			if (!api) return null;
			const target = override ?? profileRef.current ?? profile;
			if (!target) return null;
			const base = baseProfileRef.current ?? target;
			const versionAtSave = versionRef.current;
			try {
				// Partial update against the last main-confirmed profile:
				// whole-profile saves let stale surfaces revert each other.
				const result = await saveProfilePatch(api, base, target, {deferPersist, source: 'settings'});
				if (result == null) {
					// Nothing new to send; a commit still has to land
					// any edit main deferred during the drag.
					if (!deferPersist && deferredRef.current) {
						const flushed = await flushDeferredProfileSave(api, base, 'settings');
						if (flushed != null && !flushed.ok) {
							setMsg(section, `保存に失敗しました: ${flushed.error ?? '競合'}`, false);
							return flushed;
						}
						if (flushed != null) baseProfileRef.current = flushed.profile;
						deferredRef.current = false;
						if (versionRef.current === versionAtSave) {
							setSavedText(`保存・反映しました（${new Date().toLocaleTimeString()}）`);
						}
					}
					if (versionRef.current === versionAtSave && !deferredRef.current) {
						setDirty(false); dirtyRef.current = false;
					}
					return {ok: true, profile: baseProfileRef.current ?? base, problems: []};
				}
				if (!result.ok) {
					setMsg(section, `保存に失敗しました: ${result.error ?? '競合'}`, false);
					return result;
				}
				baseProfileRef.current = result.profile;
				deferredRef.current = result.persisted === false;
				if (result.persistError != null) {
					setMsg(section, `保存に失敗しました: ${result.persistError}`, false);
				}
				if (versionRef.current === versionAtSave) {
					setProfile(result.profile);
					profileRef.current = result.profile;
					// Deferred ack: engine applied, disk write lands
					// at drag end — stay dirty until the commit.
					if (!deferredRef.current) {
						setDirty(false); dirtyRef.current = false;
						setSavedText(`保存・反映しました（${new Date().toLocaleTimeString()}）`);
					}
				} else {
					// Edited while saving: rebase those edits onto the
					// confirmed profile, then save again.
					const newer = profileRef.current;
					if (newer) {
						const localPatch = profilePatch(target, newer);
						const rebased = localPatch ? applyProfilePatch(result.profile, localPatch) : result.profile;
						profileRef.current = rebased;
						setProfile(rebased);
					}
					scheduleAutosave();
				}
				if (!deferredRef.current && result.persistError == null) {
					if (section === 'autosave' && result.problems.length) {
						setSavedText(`保存・反映しました（警告: ${result.problems.join(' / ')}）`);
					}
					setMsg(
						section,
						result.problems.length
							? `保存・反映しました（警告: ${result.problems.join(' / ')}）`
							: '保存・反映しました。',
						true,
					);
				}
				return result;
			} catch (error) {
				setMsg(section, `保存に失敗しました: ${String(error)}`, false);
				return null;
			}
		},
		[api, profile, scheduleAutosave, setMsg],
	);
	saveInnerRef.current = saveProfileNowInner;
	saveRef.current = saveProfileNow;

	// ---- Low-spec quality tier: runtime detection only ----
	// Main resolves/applies the effective tier (single controller) and
	// owns machine detection; this tab only displays the current PC
	// and writes qualityTier/lock/heavyEffectsOff. Detection facts are
	// never stored in the profile.
	const detectMachine = useCallback(
		async (initial: boolean): Promise<void> => {
			if (!api) return;
			try {
				const info = await api.machineInfo();
				if (!info || !(info.cores > 0) || !(info.totalRamGB > 0)) {
					throw new Error('検出結果が不正です');
				}
				setMachineInfoState(info);
				setMachineNotice(
					`このPCを検出しました: ${info.cpuModel}（${info.cores}コア） / RAM ${info.totalRamGB}GB / GPU ${info.gpuName} / HWエンコード ${
						info.hwEncoder ? '有効' : '無効（ソフトウェア）'
					}。${initial ? '有効ティアは自動で決まります。' : ''}`,
				);
			} catch (error) {
				setMsg('low-spec', `マシン検出失敗: ${String(error)}。ティアは手動選択可。`, false);
			}
		},
		[api, setMsg],
	);
	const detectMachineRef = useRef(detectMachine);
	detectMachineRef.current = detectMachine;

	// First load: detect the current PC once (runtime only).
	// Effective-tier display comes from main via powerPlan().quality.
	useEffect(() => {
		if (!profile || detectStartedRef.current) return;
		detectStartedRef.current = true;
		void detectMachineRef.current(true);
	}, [profile]);

	// Diagnostics render in every branch (no api / load error /
	// loading / normal) and start expanded: they are the
	// evidence for exactly the failures that land the user in
	// the error branches, and a collapsed accordion does not
	// mount its children, so the 1 s counter read never ran
	// until a click the user had no reason to make.
	const bridgeDiagnosticsSection = (
		<Section id="studio-bridge-diagnostics" title="音声ブリッジ診断" defaultOpen>
			<StudioBridgeDiagnostics />
		</Section>
	);
	if (!api) {
		return (
			<SettingsTabContainer data-flx="user.studio-tab.settings-tab-container">
				<div className={styles.root} ref={rootCallbackRef}>
					<p className={styles.err}>スタジオ未読込。標準の音声・ビデオ設定は使用可。</p>
					<AudioSettingsSection data-flx="user.studio-tab.audio-settings-section" />
					<VideoSettingsSection data-flx="user.studio-tab.video-settings-section" />
					{bridgeDiagnosticsSection}
					<InCallSettingsSection data-flx="user.studio-tab.in-call-settings-section" />
				</div>
			</SettingsTabContainer>
		);
	}
	if (loadError) {
		return (
			<SettingsTabContainer data-flx="user.studio-tab.settings-tab-container">
				<div className={styles.root} ref={rootCallbackRef}>
					<p className={styles.err}>{loadError}</p>
					<AudioSettingsSection data-flx="user.studio-tab.audio-settings-section" />
					<VideoSettingsSection data-flx="user.studio-tab.video-settings-section" />
					{bridgeDiagnosticsSection}
					<InCallSettingsSection data-flx="user.studio-tab.in-call-settings-section" />
				</div>
			</SettingsTabContainer>
		);
	}
	if (!profile) {
		return (
			<SettingsTabContainer data-flx="user.studio-tab.settings-tab-container">
				<div className={styles.root} ref={rootCallbackRef}>
					<Note>スタジオ読み込み中…</Note>
					<AudioSettingsSection data-flx="user.studio-tab.audio-settings-section" />
					<VideoSettingsSection data-flx="user.studio-tab.video-settings-section" />
					{bridgeDiagnosticsSection}
					<InCallSettingsSection data-flx="user.studio-tab.in-call-settings-section" />
				</div>
			</SettingsTabContainer>
		);
	}

	const settings = profile.settings;
	const showMixerInputs = isStudioSettingsSectionVisible('studio-mixer-inputs');
	const showPluginSettings = isStudioPluginUiVisible();
	const showMixerSettings = isStudioSettingsSectionVisible('studio-mixer');
	const showTracksSettings = isStudioSettingsSectionVisible('studio-tracks');
	const showEmbeddedMixer = isStudioMixerUiVisible();
	const showEngineStatus = showEmbeddedMixer || showPluginSettings || showMixerSettings;
	const msg = (section: string): React.ReactElement | null => {
		const m = messages[section];
		if (!m) return null;
		return <p className={m.ok ? styles.ok : styles.err}>{m.text}</p>;
	};

	// ---- engine status text (same wording as the old window) ----
	const engineText = engineError
		? '音声エンジン: 状態を取得できませんでした。'
		: !engine
			? '音声エンジン: 状態を確認中…'
			: !engine.binaryPath
				? `音声エンジン: ${engine.lastError || 'バイナリが見つかりません'}`
				: engine.running
					? `音声エンジン: ${engine.ready ? '動作中' : '起動中…'}${engine.activity?.inCall ? '（通話接続中）' : engine.monitorMode ? '（モニター）' : ''}${engine.version ? ` v${engine.version}` : ''}${
							engine.platform ? ` (${engine.platform})` : ''
						}${engine.restartCount ? ` / 再起動 ${engine.restartCount} 回` : ''}${
							engine.levels
								? ` / Master L ${(engine.levels.masterLeftDb ?? engine.levels.liveLeftDb).toFixed(1)}dB R ${(engine.levels.masterRightDb ?? engine.levels.liveRightDb).toFixed(1)}dB`
								: ''
						}`
					: `音声エンジン: 停止中（${engine.stopReason ?? '通話・共有・Discord送信で自動起動'}）${
							engine.activeSources != null && engine.activeSources.length > 0
								? ` / 起動要因: ${engine.activeSources.join(', ')}`
								: ''
						}`;
	const engineIsError = engineError || (engine != null && !engine.binaryPath) || (engine?.lastError != null && !engine.ready) || engine?.fixedInputError != null;
	const fixedInputText = engine?.fixedInputError ? `入力を取得できません（無送信）: ${engine.fixedInputError}` : null;
	// Per-path latency diagnostics: measured fragments (capture
	// ring, engine tick/process, PCM transfer, worklet standing)
	// are labelled 実測, plug-in latency 申告, and the total stays
	// a design estimate. See LatencyDiagnostics for the rules.
	const latencyLines: ReadonlyArray<string> = engine?.latency
		? formatStudioLatencyDiagnostics({
				latency: engine.latency,
				measured: engine.latencyDiagnostics ?? engine.levels ?? null,
				snapshot: getStudioLatencySnapshot(),
				slotNameFor: (slotId) =>
					[...(profile?.voiceFx.vst3Slots ?? []), ...(profile?.strips.flatMap((strip) => strip.inserts ?? []) ?? []), ...(profile?.buses.flatMap((bus) => bus.inserts ?? []) ?? [])].find(
						(slot) => slot.id === slotId,
					)?.name,
				droppedPcmFrames: engine.droppedPcmFrames,
			})
		: [];

	// ---- actions ----
	const resetSettings = async (): Promise<void> => {
		if (!window.confirm('レイテンシ補正・表示設定を初期化？ 画質・Discord・品質ティア・ルーティング・非表示の旧設定は保持。Ctrl+Z可。')) return;
		// Displayed settings only: hidden legacy Master gain/
		// mute/Solo Safe and the legacy input-channel value are
		// preserved saved data, never rewritten by initialization.
		update((next) => {
			next.settings = {
				...next.settings,
				latencyCompensationMs: 0,
				mixerPeakHold: '3s',
			};
		}, true);
	};

	const setSetting = <K extends keyof StudioSettings>(key: K, value: StudioSettings[K]): void => {
		update((draft) => {
			draft.settings[key] = value;
		});
		// voiceInputChannel is the desktop source; keep the standard
		// capture preference derived from it (its switch is hidden).
		if (key === 'voiceInputChannel') {
			VoiceSettingsCommands.update({stereoMicrophone: value === 'stereo'});
		}
	};

	const tierSelection: QualityTierSetting = settings.qualityTier ?? 'auto';
	// Main is the controller; local estimate only until its first reply.
	const displayedTier: QualityTierName =
		mainQuality?.effectiveTier ??
		capTierForSoftware(
			tierSelection === 'auto'
				? baseTierForMachine(
						machineInfoState?.cores ?? 0,
						machineInfoState?.totalRamGB ?? 0,
						machineInfoState?.gpuName ?? '',
						machineInfoState?.hwEncoder ?? false,
					)
				: tierSelection,
			machineInfoState?.hwEncoder,
		);
	const filteredPlugins = foundPlugins
		.map((plugin, index) => ({plugin, index}))
		.filter(({plugin}) => {
			const query = pluginFilter.trim().toLowerCase();
			if (!query) return true;
			return [plugin.name, plugin.moduleName ?? '', plugin.path, plugin.category ?? '', plugin.vendor ?? '', plugin.scanError ?? '', plugin.isWaveShell ? 'Waves WaveShell' : '']
				.join(' ')
				.toLowerCase()
				.includes(query);
		});
	const vst3SlotCount = countExternalVst3Slots(profile);
	const pluginWarnAbove = mainQuality?.pluginWarnAbove ?? TIER_TABLE[displayedTier].pluginWarnAbove;
	const onTierSelectionChange = (value: QualityTierSetting): void => {
		// Selection only: main resolves caps/degrade from this + runtime
		// detection. Writing video/meter fields here was the second controller.
		update((draft) => {
			draft.settings.qualityTier = value;
		});
		if (value === 'auto' && machineInfoState == null) void detectMachine(false);
	};
	const applyLowSpecPreset = (): void => {
		update((draft) => {
			draft.settings.qualityTier = 'low';
			draft.settings.heavyEffectsOff = true;
		});
		setMsg('low-spec', '低スペックプリセットを適用しました。');
	};

	return (
		<SettingsTabContainer data-flx="user.studio-tab.settings-tab-container">
			<div className={styles.root} ref={rootCallbackRef}>
				<div>
					{props.embedded ? null : <h2 className={styles.sectionTitle}>スタジオ</h2>}
					{showEngineStatus && <p className={engineIsError ? styles.err : styles.note}>{engineText}</p>}
					{showEngineStatus && fixedInputText && <p className={styles.err}>{fixedInputText}</p>}
					{showEngineStatus && (showPluginSettings || showMixerSettings) &&
						latencyLines.map((line) => <Note key={line}>{line}</Note>)}
					<p className={dirty ? styles.note : styles.ok} role="status">
						{dirty ? '未保存（自動保存・即時反映）' : savedText || '保存済み'}
					</p>
				</div>

				<AudioSettingsSection
					data-flx="user.studio-tab.audio-settings-section"
					inputExtras={showMixerInputs ? <>
				<Section id="studio-mixer-inputs" title="ミキサー入力">
					<Note>追加入力の選択（デバイス／ループバック／アプリ）と出力先（Master／{STEREO_BUS_DISPLAY_NAME}／OFF）はミキサーI/O。ここはチャンネルペア開始番号のみ。音声共有の出力はピッカー／ミキサーAudioで選択。</Note>
					{(engine?.silenceWarnings ?? (engine?.silenceWarning ? [engine.silenceWarning] : []))
						.filter((warning) => warning.silent)
						.map((warning, index) => (
							<Note key={index}>{warning.kind === 'capture-stalled' ? `⚠ キャプチャ停滞。${warning.message}` : `⚠ 無音。${warning.message} ASIO排他出力はミキサーI/OでIFループバックを選択。`}</Note>
						))}
					{(() => {
						const additional = selectMinimalMixer(profile).additionalSource;
						const maxPairStart = maxChannelPairStartForPlatform(getNativePlatformSync());
						return (
							<div key={additional.id} className={styles.card}>
								<strong>{additional.name}</strong>
								<Note>
									{additional.deviceName || additional.targetProcessName || additional.deviceId || '未選択'}
								</Note>
								{additional.inputGroup === 'capture' && (<>
								<NumField label={`${additional.name} チャンネルペア開始番号`} value={additional.channelPairStart ?? 0} min={0} max={maxPairStart} step={2} onChange={(v) => update((draft) => {
									ensureMinimalMixerEntities(draft);
									const target = draft.sources.find((candidate) => candidate.id === additional.id);
									if (target) target.channelPairStart = v;
								})} />
								{(additional.channelPairStart ?? 0) > maxPairStart && (
									<Note>⚠ 保存値 {additional.channelPairStart} はLinuxの上限（32ch、開始{maxPairStart}まで）を超えるため、この入力は明示エラーで無音です。保存値は保持され、Windowsではそのまま使えます。</Note>
								)}
								</>)}
							</div>
						);
					})()}
					{msg('inputs')}
				</Section>
				</> : undefined}
					processingExtras={showPluginSettings && showMixerSettings ? <>
				<Section id="studio-vst3" title="プラグイン読み込み">
					<Note>
						スキャン・読み込み管理。編集・開閉は音声チェック上の実ミキサーのスロットから（通話ミキサーと同一状態）。
					</Note>
					<div className={styles.scanCard} data-insert-kind="vst3">
						<strong>VST3スキャン</strong>
						<label className={styles.label}>
							追加フォルダ（任意、空欄で標準フォルダのみ）
							<input
								className={styles.input}
								type="text"
								placeholder={vst3FolderPlaceholder}
								value={vst3Folder}
								onChange={(e) => setVst3Folder(e.target.value)}
							/>
						</label>
						<div className={styles.row}>
							<Btn
								big
								onClick={() => {
									setScanStatus('スキャン中…');
									const folder = vst3Folder.trim();
									void api
										.scanVst3(folder ? [folder] : [], true)
										.then((found) => {
											setFoundPlugins(found);
											setFoundIndex(0);
											const waves = found.filter((plugin) => plugin.isWaveShell && plugin.classId != null).length;
											const failed = found.filter((plugin) => plugin.scanError != null).length;
											const summary = `${found.length} 件（Waves個別 ${waves} 件、エラー／認証待ち ${failed} 件）。`;
											setScanStatus(summary);
											setMsg('vst3', summary);
										})
										.catch((error: unknown) => {
											setScanStatus(`スキャン失敗: ${String(error)}`);
										});
								}}
							>
								🔍 強制再スキャン（追加フォルダ含む）
							</Btn>
						</div>
						<Note>{scanStatus}</Note>
						<Note>成功のみキャッシュ。失敗は再試行。</Note>
						<Note>WaveShell内は個別に複数選択可。未認証も選択可（認証後は再スキャン）。ライセンスは範囲外。パスワード入力禁止。</Note>
						<label className={styles.label}>
							プラグイン検索（名前・モジュール名）
							<input
								className={styles.input}
								type="text"
								placeholder="例: CLA-2A / WaveShell"
								value={pluginFilter}
								onChange={(e) => setPluginFilter(e.target.value)}
							/>
						</label>
						<Note>
							{foundPlugins.length
								? `${filteredPlugins.length} / ${foundPlugins.length} 件を表示中`
								: 'スキャンで一覧表示。'}
						</Note>
						<select
							className={styles.select}
							size={8}
							value={foundIndex}
							onChange={(e) => setFoundIndex(Number(e.target.value))}
						>
								{filteredPlugins.map(({plugin, index}) => {
									const genericShell = plugin.isWaveShell === true && plugin.classId == null;
									const blacklisted = (profile.vst3Blacklist ?? []).some((entry) => {
										const key = entry.toLowerCase();
										const base = plugin.path.split(/[\\/]/).pop()?.toLowerCase() ?? '';
										return (!plugin.isWaveShell && key === plugin.path.toLowerCase()) || (plugin.classId != null && (key === plugin.classId.toLowerCase() || key === `${plugin.classId}|${base}`.toLowerCase()));
									});
									return (
										<option key={`${plugin.path}|${plugin.classId ?? plugin.name}`} value={index}>
											{plugin.name}
											{plugin.isWaveShell ? `（WaveShell: ${plugin.moduleName ?? ''}）` : ''}
											{genericShell ? '（個別プラグインを選択）' : ''}
											{blacklisted ? '（ブラックリスト・再試行可）' : ''}
											{plugin.authorization?.status === 'unauthorized' ? '（未認証・選択可）' : ''}{plugin.scanError ? `（エラー: ${plugin.scanError}）` : ''}
										</option>
									);
								})}
						</select>
					</div>
					{(() => { const sel = foundPlugins[foundIndex]; if (sel == null) return null; const auth = sel.authorization; return (
						<div>
							<strong>オーソライズ情報: {sel.name}</strong>
							<Note>メーカー: {sel.vendor || '不明'} / バージョン: {sel.version || '不明'} / 分類: {sel.subCategories || sel.category || '不明'}{sel.sdkVersion ? ` / SDK: ${sel.sdkVersion}` : ''}</Note>
							<Note>認証状態: {auth?.status ?? 'unknown'}（{auth?.source ?? '未取得'}）</Note>
							<Note>{auth?.detail ?? ''} {auth?.guidance ?? ''}</Note>{sel.scanDiagnostics ? <Note>診断: {sel.scanDiagnostics}{sel.classId ? `; resolvedClassId=${sel.classId}` : ''}</Note> : null}
						</div>); })()}
					<div className={styles.row}>
						<label className={styles.label}>
							<input type="checkbox" checked={profile.settings.pluginEditorAlwaysOnTop === true}
								onChange={(e) => update((next) => { next.settings.pluginEditorAlwaysOnTop = e.target.checked; }, true)} />
							プラグインポップアップを常に手前に表示
						</label>
					</div>
					<Note>位置はスロット毎に保存。</Note>
					<Note>
						{profile.vst3Blacklist?.length
							? `ブラックリスト: ${profile.vst3Blacklist.join(', ')}`
							: 'ブラックリスト: なし'}
					</Note>
					<div className={styles.row}>
						<Btn
							onClick={() =>
								void api.clearBlacklist().then((result) => {
									setProfile(result.profile);
									profileRef.current = result.profile;
									baseProfileRef.current = result.profile;
									setDirty(false); dirtyRef.current = false;
								})
							}
						>
							ブラックリストを解除
						</Btn>
					</div>
					{msg('vst3')}
				</Section>
				<Section id="studio-mixer" title="ミキサー" defaultOpen>
					<Note>下のミキサー（音声チェック上）で直接編集できます。通話ミキサーと同一状態です。</Note>
					<div className={styles.row}>
						<Btn onClick={() => { setStudioMixerOpen(true); ModalCommands.popByModalType('user-settings'); }}>ミキサーを開く</Btn>
					</div>
					<Note>{BUILTIN_PLUGIN_DISPLAY_NAMES_LABEL}は固定・追加入力・{STEREO_BUS_DISPLAY_NAME}共用、レイテンシ0。Masterにプラグインなし。</Note>
					<div className={styles.row}>
						<Btn
							onClick={() => {
								if (!window.confirm(`ミキサー初期化？ 表示中の固定・追加入力・${STEREO_BUS_DISPLAY_NAME}のレベル／パン／ミュート／ソロ／プリアンプ／フリーズ／バイパスを既定へ。名前・色・順序・割当・インサートと非表示の旧構成は保持。Ctrl+Z可。`)) return;
								update((next) => resetMinimalMixer(next), true);
							}}
						>
							ミキサー初期化
						</Btn>
					</div>
					{msg('mixer')}
					<Note>全体バイパスは固定のみ（追加入力・{STEREO_BUS_DISPLAY_NAME}はスロット単位）。iGATEは追加・並替可。</Note>
					<Note>フリーズ: トラック名（固定・追加入力・{STEREO_BUS_DISPLAY_NAME}）を右クリックで表示中のインサートを一括無効化。もう一度右クリックで元の状態へ。Master・非表示の旧構成は対象外。</Note>
					<Check
						label="固定トラックのインサートチェーン全体をバイパス"
						checked={profile.voiceFx.bypassed}
						onChange={(v) => update((draft) => { draft.voiceFx.bypassed = v; })}
					/>
				</Section>
				</> : undefined}
					outputExtras={<>
				{showTracksSettings && (
				<Section id="studio-tracks" title="出力（Master OUT）">
					<Note>固定・追加入力・{STEREO_BUS_DISPLAY_NAME}はMaster OUT（ステレオ1本）へ。マイクテスト返しも同じ音。音声共有は指定出力を直接共有（開始・指定はピッカー／ミキサーAudio、同一状態）。</Note>
					<Note>AECは常時無効。自アプリ音は除外。</Note>
					<Note>レートはデバイス追従（内部48kHz）。デバイス・音量は音声設定。</Note>
					<Note>固定トラック入口でセンターモノラル化（左右同量）。</Note>
					{showPluginSettings && (
						<>
							<NumField label="レイテンシ補正 ms（追加入力を遅らせて固定に揃える）" value={settings.latencyCompensationMs} min={0} max={1000} onChange={(v) => setSetting('latencyCompensationMs', v)} />
							<div className={styles.row}>
								<Btn onClick={() => void resetSettings()}>レイテンシ補正・表示設定を初期化</Btn>
							</div>
						</>
					)}
					{msg('settings')}
				</Section>
				)}
<Section id="studio-discord" title="Discord">
					<Note>{isDiscordVoiceSendUiVisible() ? 'トークン・招待・通知・送信ゲインはDiscord設定へ。' : 'トークン・招待・通知はDiscord設定へ。'}</Note>
					<div className={styles.row}>
						<Btn onClick={() => { openDiscordModeSettings(); ModalCommands.popByModalType('user-settings'); }}>Discordモードの設定を開く</Btn>
					</div>
				</Section>
				</>}
					mixerExtras={showEmbeddedMixer ? (
						<section className={styles.embeddedMixer} aria-label="ミキサー" data-flx="user.studio-tab.embedded-mixer">
							<div className={styles.embeddedMixerHeader} data-flx="user.studio-tab.embedded-mixer-header">
								<strong data-flx="user.studio-tab.embedded-mixer-title">ミキサー</strong>
								<MixerMeterProofLine surface="settings" />
								<MixerViewControls profile={profile} onEdit={update} />
							</div>
							<MixerStripBank
								popoverSurface="settings"
								profile={profile}
								levels={engine?.levels ?? null}
								engineRunning={engine == null ? null : engine.running === true}
								silenceSources={(engine?.silenceWarnings ?? [])
								.filter((warning) => warning.silent)
								.map((warning) => warning.source)}
								captureStallSources={(engine?.silenceWarnings ?? [])
								.filter((warning) => warning.silent && warning.kind === 'capture-stalled')
								.map((warning) => warning.source)}
								latency={engine?.latency == null && (engine?.slotFaults?.length ?? 0) === 0 && (engine?.loadingSlotIds?.length ?? 0) === 0 ? null : {
									estimatedMs: engine?.latency?.path?.estimatedLiveMs ?? engine?.latency?.totalMs ?? null,
									pluginMs: engine?.latency?.path?.pluginMs ?? engine?.latency?.totalMs ?? null,
									compensationMs: engine?.latency?.path?.compensationMs ?? null,
									measuredCaptureMs: engine?.levels?.captureRingMs ?? null,
									tickLateMs: engine?.levels?.tickLateMs ?? null,
									captureMs: engine?.latency?.path?.captureRingMs ?? null,
									engineBlockMs: engine?.latency?.path?.engineBlockMs ?? null,
									workletMs: engine?.latency?.path?.workletMs ?? null,
									pluginSlots: (() => {
										const faults = new Map((engine?.slotFaults ?? []).map((f) => [f.slotId, f.reason]));
										const loadingIds = new Set(engine?.loadingSlotIds ?? []);
										const slots = (engine?.latency?.slots ?? []).map((slot) => ({slotId: slot.slotId, latencySamples: slot.latencySamples ?? 0, failed: slot.failed || faults.has(slot.slotId), reason: faults.get(slot.slotId), loading: slot.loading === true || loadingIds.has(slot.slotId)}));
										for (const [slotId, reason] of faults) {
											if (!slots.some((slot) => slot.slotId === slotId)) slots.push({slotId, latencySamples: 0, failed: true, reason, loading: false});
										}
										for (const slotId of loadingIds) {
											if (!slots.some((slot) => slot.slotId === slotId)) slots.push({slotId, latencySamples: 0, failed: false, reason: undefined, loading: true});
										}
										return slots;
									})(),
								}}
								onEdit={update}
							/>
						</section>
					) : undefined}
					/>
				<VideoSettingsSection
					data-flx="user.studio-tab.video-settings-section"
					sourceExtras={<>
								<Section id="studio-screen-share" title="画面共有" defaultOpen>
					<Note>{waylandSession === true
						? '開始・停止はピッカーのスタジオタブ。Waylandではシステムの選択画面（ポータル）で画面・ウィンドウを選びます。'
						: '開始・停止はピッカーのスタジオタブ。範囲指定は画面上をドラッグして枠を描き、確定で開始（キャンセルでは共有しない）。'}</Note>
					<div className={styles.row}>
						<Btn big onClick={() => { void import('@app/features/voice/components/modals/ScreenSharePickerModal').then((m) => m.openScreenSharePickerModal()); }}>画面共有ピッカーを開く</Btn>
					</div>
					{waylandSession === false && (
						<Note>
							{settings.screenShareRegionNormalized
								? `前回の範囲: ${settings.screenShareRegionWidth} × ${settings.screenShareRegionHeight} px`
								: '範囲未指定。'}
						</Note>
					)}
				</Section>
				</>}
					qualityExtras={<>
				<Section id="studio-low-spec" title="低スペック">
					<Note>ティアは映像・メーターのみ変更。音声は不変。</Note>
					{machineNotice && (
						<p className={styles.ok} role="status">
							{machineNotice}
						</p>
					)}
					<p className={styles.note}>
						検出スペック:{' '}
						{machineInfoState != null
							? `${machineInfoState.cores}コア / RAM ${machineInfoState.totalRamGB}GB / GPU ${machineInfoState.gpuName || '不明'} / HWエンコード ${
									machineInfoState.hwEncoder ? '有効' : '無効（ソフトウェア）'
								}`
							: '未検出'}
					</p>
					<div className={styles.row}>
						<Btn onClick={() => void detectMachine(false)}>再検出</Btn>
					</div>
					{machineInfoState != null && machineInfoState.hwEncoder === false && (
						<p className={styles.alert}>
							⚠ HWエンコード無効。ティアを1段下げます。
						</p>
					)}
					<label className={styles.label}>
						品質ティア
						<select
							className={styles.select}
							value={tierSelection}
							onChange={(e) => onTierSelectionChange(e.target.value as QualityTierSetting)}
						>
							<option value="auto">自動（検出スペック＋負荷で調整）</option>
							<option value="high">高（1920x1080 / 60fps / 12000kbps）</option>
							<option value="balanced">バランス（1920x1080 / 30fps / 6000kbps）</option>
							<option value="low">低（1280x720 / 30fps / 2500kbps）</option>
							<option value="minimum">最低（854x480 / 15fps / 1200kbps）</option>
						</select>
					</label>
					<Check
						label="ティアを固定（自動降格しない）"
						checked={settings.qualityTierLocked ?? false}
						onChange={(v) => setSetting('qualityTierLocked', v)}
					/>
					<Check
						label="重い演出をオフ（アニメーション等）"
						checked={settings.heavyEffectsOff ?? false}
						onChange={(v) => setSetting('heavyEffectsOff', v)}
					/>
					<p className={styles.note} role="status">
						現在の有効ティア: {TIER_LABELS[displayedTier]}（
						{mainQuality?.videoWidth ?? TIER_TABLE[displayedTier].videoWidth}x{mainQuality?.videoHeight ?? TIER_TABLE[displayedTier].videoHeight} /{' '}
						{mainQuality?.videoFps ?? TIER_TABLE[displayedTier].videoFps}fps / {mainQuality?.videoBitrateKbps ?? TIER_TABLE[displayedTier].videoBitrateKbps}kbps /
						メーター{mainQuality?.meterFps ?? TIER_TABLE[displayedTier].meterFps}fps）
						{mainQuality?.reason ? ` — 理由: ${mainQuality.reason}` : ''}
					</p>
					<Note>
						上限として適用: 画面共有・カメラ {mainQuality?.videoWidth ?? TIER_TABLE[displayedTier].videoWidth}x
						{mainQuality?.videoHeight ?? TIER_TABLE[displayedTier].videoHeight} / {mainQuality?.videoFps ?? TIER_TABLE[displayedTier].videoFps}fps /{' '}
						{mainQuality?.videoBitrateKbps ?? TIER_TABLE[displayedTier].videoBitrateKbps}kbps、プレビュー{mainQuality?.previewFps ?? '-'}fps、
						simulcast {mainQuality?.simulcastLayers ?? '-'}層、アニメーション
						{mainQuality?.animationsEnabled === false ? 'オフ' : 'オン'}（設定値は保持、上限のみ適用）
					</Note>
					{loadSample && tierSelection === 'auto' && !settings.qualityTierLocked && (
						<Note>
							負荷サンプル: CPU {loadSample.cpuPercent}%（システム全体 {loadSample.systemCpuPercent ?? '-'}% / アプリ全体{' '}
							{loadSample.appTreeCpuPercent ?? '-'}%）/ メモリ圧迫{' '}
							{Math.round(loadSample.memoryPressure01 * 100)}% / RSS {loadSample.rssMB}MB（降格・回復は自動判定）
						</Note>
					)}
					<div className={styles.row}>
						<Btn big onClick={applyLowSpecPreset}>
							低スペックプリセットを適用
						</Btn>
					</div>
					<Note>プリセット: 低ティア＋演出オフ＋メーター上限。</Note>
					{showPluginSettings && vst3SlotCount > pluginWarnAbove && (
						<p className={styles.alert}>
							⚠ VST3 {vst3SlotCount}段（目安{pluginWarnAbove}段）。不安定なら削減。自動無効化なし。
						</p>
					)}
					{msg('low-spec')}
				</Section>
				</>}
				/>
				{bridgeDiagnosticsSection}
				<InCallSettingsSection data-flx="user.studio-tab.in-call-settings-section" />
			</div>
		</SettingsTabContainer>
	);
}

function powerPlanText(plan: PowerPlan): string {
	return `現在の電源プラン: VST3 ${plan.vst3Active ? '有効' : '全バイパス（通話外）'} / 入力キャプチャ ${
		plan.inputCaptureActive ? '有効' : '停止'
	} / メーター ${plan.meterFps}fps`;
}
