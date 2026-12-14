// SPDX-License-Identifier: AGPL-3.0-or-later

import {SettingsSection} from '@app/features/app/components/dialogs/shared/SettingsSection';
import {SettingsTabContainer} from '@app/features/app/components/dialogs/shared/SettingsTabLayout';
import {Accordion} from '@app/features/ui/accordion/Accordion';
import {
	FEEDBACK_LOOP_GAIN_CAP_DB,
	feedbackLoopPath,
	MixerStripBank,
	MixerViewControls,
} from '@app/features/voice/components/mixer/ChannelStrip';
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
import {openDiscordModeSettings} from '@app/features/voice/components/discord/DiscordMode';
import {getSectionDefinition} from '@app/features/user/components/settings_utils/SettingsSectionRegistry';
import {useLingui} from '@lingui/react/macro';
import {observeDynamicDisplay} from '@app/features/voice/studio/DynamicDisplayVisibility';
import {applyProfilePatch, profilePatch, saveProfilePatch} from '@app/features/voice/studio/ProfilePatch';
import {loadStudioUiState, patchStudioUiState} from '@app/features/voice/studio/StudioUiState';
import type React from 'react';
import {useCallback, useEffect, useId, useRef, useState} from 'react';

/**
 * スタジオ settings tab (unified settings, 2026-12-14).
 *
 * Migrated 1:1 from the retired separate Electron studio window
 * (fluxer_desktop/src/main/StudioWindow.ts): engine status / silence /
 * latency, self-test + stereo test, DAW output share inputs, mixer,
 * routing matrix, shared-input settings, direct-input-only insert chain (built-in + VST3; DAW/app/bus/master have no processing), scenes,
 * call-test (feature enable) panel, audio/publish + scene quality
 * + track assignment settings, Discord Bot and portable status.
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
	mono: boolean;
	silenceThresholdDb: number;
	latencyCompensationMs: number;
	shareDestination: 'fluxer-mix' | 'discord' | 'both' | 'none';
	/** Publish track name; '' falls back to display name. */
	trackName: string;
	/** Capture device label only. */
	deviceName?: string | null;
	targetProcessName?: string | null;
	trackEnabled: boolean;
}

interface ChannelStrip {
	sourceId: string;
	gainDb: number;
	muted: boolean;
	solo: boolean;
	pan: number;
	panLeft?: number;
	panRight?: number;
	legacyPanDepthDb?: number;
	preampPercent?: number;
	legacyOutputPreampPercent?: number;
	groupId?: string | null;
	soloSafe?: boolean;
	color?: string | null;
	inactive?: boolean;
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
	legacyPanDepthDb?: number;
	soloSafe?: boolean;
	preampPercent?: number;
	legacyOutputPreampPercent?: number;
	color?: string | null;
	inactive?: boolean;
}

interface Route {
	id: string;
	fromId: string;
	toId: string;
	enabled: boolean;
	gainDb: number;
	preFader?: boolean;
	followMainPan?: boolean;
	pan?: number;
	muted?: boolean;
	mainOutput?: boolean;
}

interface ScenePlacement {
	sourceId: string;
	visible: boolean;
	x: number;
	y: number;
	width: number;
	height: number;
}

interface Scene {
	id: string;
	name: string;
	placements: Array<ScenePlacement>;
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
	builtinKind?: 'gate' | 'eq' | 'compressor' | 'limiter' | null;
	/** Built-in insert parameters (saved in profile/presets). */
	builtinParams?: Record<string, number | boolean>;
	/** Empty well placeholder: position kept, engine skips it. */
	empty?: boolean;
}

interface StudioSettings {
	/** Legacy, preserved only; never generated. */
	deviceSampleRate?: 'auto' | 44100 | 48000 | 96000;
	publishSeparateTracks: boolean;
	musicPreset: boolean;
	latencyCompensationMs: number;
	silenceWarningEnabled: boolean;
	silenceThresholdDb: number;
	silenceWarnAfterMs: number;
	powerGraceMs: number;
	meterFps: number;
	sceneWidth: number;
	sceneHeight: number;
	sceneFps: number;
	videoBitrateKbps: number;
	audioBitrateKbps: number;
	dawChannelPairStart: number;
	masterGainDb: number;
	masterMuted: boolean;
	/** Removed master pan, migration backup only (never applied). */
	legacyMasterPan?: number;
	masterSoloSafe: boolean;
	legacyMasterOutputPreampPercent?: number;
	voiceInputChannel?: 'left' | 'right' | 'stereo';
	mixerShowInserts?: boolean;
	mixerShowSends?: boolean;
	mixerShowIo?: boolean;
	mixerShowState?: boolean;
	mixerNarrow: boolean;
	mixerMeterMode: 'pre' | 'post';
	mixerPeakHold: '3s' | 'infinite' | 'none';
	mixerPanelHeightPx?: number;
	mixerBottomCollapsed?: boolean;
	mixerWideMeters?: boolean;
	mixerWindowConfigs?: Array<unknown>;
	panDepthDb?: number;
	mixerVcaGainDb?: Record<string, number>;
	mixerFrozenInsertEnabled?: Record<string, boolean> | null;
	mixerPresets: Array<{name: string; stripsJson: string; mixerJson?: string}>;
	maxTracks: number;
	trackFallback: 'mix' | 'none';
	stereoTestLeftHz: number;
	stereoTestRightHz: number;
	stereoTestLevel: number;
	stereoSeparationDb: number;
	screenShareRegionEnabled: boolean;
	screenShareRegionX: number;
	screenShareRegionY: number;
	screenShareRegionWidth: number;
	screenShareRegionHeight: number;
	/** Legacy mirror, preserved only; never generated. */
	screenShareAppAudio?: boolean;
	screenShareSceneSource: boolean;
	audioShareEnabled: boolean;
	audioShareDestination: 'fluxer' | 'discord' | 'both';
	audioShareTrackName: string;
	/** Low-spec quality tier (mirror fluxer_desktop/src/studio/Types.ts; optional for old profiles). */
	qualityTier?: 'auto' | 'high' | 'balanced' | 'low' | 'minimum';
	qualityTierLocked?: boolean;
	heavyEffectsOff?: boolean;
	detectedCores?: number;
	detectedRamGB?: number;
	detectedGpu?: string;
	detectedHwEncoder?: boolean;
	machineDetected?: boolean;
	currentTierReason?: string;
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
	scenes: Array<Scene>;
	activeSceneId: string | null;
	masterInserts?: Array<Vst3Slot>;
	voiceFx: {
		inputDeviceId?: string | null;
		processors?: Array<{id: string; kind: string; enabled: boolean; params: Record<string, number>}>;
		vst3Slots: Array<Vst3Slot>;
		dryWet: number;
		bypassed: boolean;
	};
	dawShare: {
		inputKind: string;
		deviceId: string | null;
		inputDeviceIds: Array<string>;
		channelPair: [number, number];
		targetProcessId?: number | null;
		targetProcessName?: string | null;
		inputs?: Array<unknown>;
	};
	discord: {
		applicationId: string | null;
		guildId: string | null;
		voiceChannelId: string | null;
		tokenSecretName: string;
		gainDb: number;
		notificationsEnabled?: boolean;
	};
	/** Legacy, preserved only; never generated. */
	sampleRate?: number;
	vst3Blacklist: Array<string>;
	settings: StudioSettings;
}

interface ClassifiedEndpoint {
	id: string;
	name: string;
	channels?: number;
	hearsExclusiveDaw?: boolean;
	note?: string;
	/** capture = 入力デバイス, render-loopback = 出力デバイスのループバック,
	 * process-loopback = アプリ出力 (DAW app via WASAPI process loopback). */
	group?: 'capture' | 'render-loopback' | 'process-loopback';
	targetProcessId?: number | null;
	targetProcessName?: string | null;
	[key: string]: unknown;
}

interface ShareInputLists {
	capture: Array<ClassifiedEndpoint>;
	render: Array<ClassifiedEndpoint>;
	processes: Array<ClassifiedEndpoint>;
	error: string | null;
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
	levels?: {
		sources?: Array<{sourceId: string; leftDb: number; rightDb: number; state: string}>;
		buses?: Array<{busId: string; leftDb: number; rightDb: number}>;
		voiceDb: number;
		liveLeftDb: number;
		liveRightDb: number;
		/** Per built-in-slot gain reduction, when the engine reports it. */
		builtinGr?: Array<{slotId: string; grDb: number; clip: boolean; upwardGainDb?: number; gateOpen?: boolean | null; inDb?: number; outDb?: number}>;
		chainSlots?: Array<{slotId: string; loaded: boolean; bypassed: boolean; failed: boolean; processed: boolean; inDb: number; outDb: number}>;
	} | null;
	silenceWarning?: {silent: boolean; message?: string} | null;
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
			compensationMs: number;
			workletMs: number;
			estimatedVoiceMs: number;
			estimatedLiveMs: number;
		} | null;
		slots: Array<{failed?: boolean}>;
	} | null;
}

interface PowerPlan {
	vst3Active: boolean;
	dawCaptureActive: boolean;
	meterFps: number;
	/** Main-process quality controller output (the only controller). */
	quality?: {
		effectiveTier: QualityTierName;
		sceneWidth: number;
		sceneHeight: number;
		sceneFps: number;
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
	classifyEndpoints(endpoints: unknown): Promise<Array<ClassifiedEndpoint>>;
	applyDawSharePreset(endpoint: unknown): Promise<{profile: StudioProfile}>;
	applyInputs(endpoints: unknown): Promise<{profile: StudioProfile}>;
	portableStatus(): Promise<{portable: boolean}>;
	scanVst3(folders: Array<string>, force?: boolean): Promise<Array<FoundPlugin>>;
	updateActivity(activity: unknown): Promise<PowerPlan>;
	powerPlan(): Promise<PowerPlan>;
	clearBlacklist(): Promise<{profile: StudioProfile}>;
	engineStatus(): Promise<EngineStatus>;
	openEditor(slotId: string): Promise<{ok: boolean; error?: string}>;
	closeEditor(slotId: string): Promise<{ok: boolean; error?: string}>;
	focusEditor(slotId: string): Promise<{ok: boolean; error?: string}>;
	selfTest(): Promise<{checks: Array<{name: string; ok: boolean; detail: string}>}>;
	machineInfo(): Promise<MachineInfo>;
	machineLoad(): Promise<MachineLoad>;
	listShareInputs(): Promise<ShareInputLists>;
}

function getStudioApi(): FluxerStudioApi | null {
	if (typeof window === 'undefined') return null;
	return (window as unknown as {fluxerStudio?: FluxerStudioApi}).fluxerStudio ?? null;
}

// Setup guides copied from fluxer_desktop/src/studio/WindowsAudio.ts and
// DiscordSetup.ts (renderer cannot import desktop studio modules).
const DAW_SHARE_SETUP_GUIDE_JA: ReadonlyArray<string> = [
	'DAWで使用中のIF（ASIO）を確認。',
	'ループバック有り: DAW出力（通常Out 1-2）をIFミキサーでループバック入力へ。',
	'無し: 出力を空き入力へケーブルで戻す。仮想ケーブルは不使用。',
	'下でループバック入力のステレオペアを選択。',
	'または「アプリ出力／出力ループバック」でDAW出力を直接選択。',
	'排他ASIOはWASAPIで取得不可。無音時はIFループバックへ。',
	'処理は声のみ。DAWはミキサー操作のみ。',
];

const STUDIO_SEEN_KEY = 'fluxer-studio-tab-seen';

// ---- Low-spec quality tiers ----
// SINGLE CONTROLLER: the main process (QualityTier.ts +
// AutoTierController in StudioIpc) resolves the effective tier and caps
// scene/video/meter values. This renderer only writes the user's tier
// selection / lock / heavy-effects choice and detected machine facts,
// and displays main's effective tier from powerPlan().quality. It must
// never sample load to degrade/recover, nor write scene/meter fields:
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
	{sceneWidth: number; sceneHeight: number; sceneFps: number; videoBitrateKbps: number; meterFps: number; pluginWarnAbove: number}
> = {
	high: {sceneWidth: 1920, sceneHeight: 1080, sceneFps: 60, videoBitrateKbps: 12000, meterFps: 60, pluginWarnAbove: 16},
	balanced: {sceneWidth: 1920, sceneHeight: 1080, sceneFps: 30, videoBitrateKbps: 6000, meterFps: 30, pluginWarnAbove: 12},
	low: {sceneWidth: 1280, sceneHeight: 720, sceneFps: 30, videoBitrateKbps: 2500, meterFps: 20, pluginWarnAbove: 8},
	minimum: {sceneWidth: 854, sceneHeight: 480, sceneFps: 15, videoBitrateKbps: 1200, meterFps: 10, pluginWarnAbove: 4},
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

/** dB level meter with colour zones + numeric readout (never colour-only). */
function LevelMeter(props: {label: string; db: number; peakDb?: number}): React.ReactElement {
	const pct = Math.max(0, Math.min(100, ((props.db + 60) / 60) * 100));
	const state = props.db <= -50 ? '無音' : props.db >= -3 ? '警告: 大きすぎます' : '入力あり';
	return (
		<div className={styles.row}>
			<span>
				{props.label}: {props.db.toFixed(1)} dB（{state}）
				{props.peakDb != null ? ` / ピーク ${props.peakDb.toFixed(1)} dB` : ''}
			</span>
			<span className={styles.meterTrack} role="meter" aria-label={`${props.label} ${props.db.toFixed(1)} dB`} aria-valuemin={-60} aria-valuemax={0} aria-valuenow={Math.round(props.db)}>
				<span className={styles.meterFill} style={{width: `${pct}%`}} />
			</span>
		</div>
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
			<input
				className={styles.numberInput}
				type="number"
				disabled={props.disabled}
				value={props.value}
				min={props.min}
				max={props.max}
				step={props.step ?? 1}
				onChange={(e) => props.onChange(Number(e.target.value))}
			/>
		</label>
	);
}

function RangeField(props: {
	label: string;
	value: number;
	min: number;
	max: number;
	step: number;
	valueLabel?: string;
	disabled?: boolean;
	onChange: (value: number) => void;
}): React.ReactElement {
	return (
		<label className={styles.label}>
			{props.label}
			<span className={styles.row}>
				<input
					className={styles.range}
					type="range"
					aria-label={props.label}
					disabled={props.disabled}
					value={props.value}
					min={props.min}
					max={props.max}
					step={props.step}
					onChange={(e) => props.onChange(Number(e.target.value))}
				/>
				<input
					className={styles.numberInput}
					type="number"
					aria-label={`${props.label} 数値`}
					disabled={props.disabled}
					value={props.value}
					min={props.min}
					max={props.max}
					step={props.step}
					onChange={(e) => props.onChange(Number(e.target.value))}
				/>
				{props.valueLabel != null && <span>{props.valueLabel}</span>}
			</span>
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
	/** Insert kind for colour coding; the button label always names the kind. */
	insertKind?: string;
}): React.ReactElement {
	return (
		<button
			type="button"
			aria-label={props.ariaLabel}
			disabled={props.disabled}
			title={props.title}
			data-insert-kind={props.insertKind}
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
	const [portableText, setPortableText] = useState('');
	const [engine, setEngine] = useState<EngineStatus | null>(null);
	const [engineError, setEngineError] = useState(false);
	const [messages, setMessages] = useState<Record<string, SectionMessage>>({});
	const [showGuide, setShowGuide] = useState<boolean>(() => {
		try {
			return window.localStorage.getItem(STUDIO_SEEN_KEY) !== '1';
		} catch {
			return true;
		}
	});
	// Self-test / stereo test
	const [selfTestRows, setSelfTestRows] = useState<Array<{name: string; ok: boolean; detail: string}> | null>(null);
	const [stereoMeters, setStereoMeters] = useState<{leftDb: number; rightDb: number} | null>(null);
	const [stereoLines, setStereoLines] = useState<Array<{text: string; ok?: boolean}> | null>(null);
	// DAW inputs (three groups: capture / render loopback / app output)
	const [endpoints, setEndpoints] = useState<Array<ClassifiedEndpoint>>([]);
	const [shareListError, setShareListError] = useState<string | null>(null);
	const [endpointIndex, setEndpointIndex] = useState(0);
	const [multiChecked, setMultiChecked] = useState<Array<boolean>>([]);
	const [deviceInfo, setDeviceInfo] = useState('デバイス未列挙');
	// Mixer presets
	const [presetName, setPresetName] = useState('');
	const [presetIndex, setPresetIndex] = useState(0);
	// VST3
	const [vst3Folder, setVst3Folder] = useState('');
	const [foundPlugins, setFoundPlugins] = useState<Array<FoundPlugin>>([]);
	const [foundIndex, setFoundIndex] = useState(0);
	const [pluginFilter, setPluginFilter] = useState('');
	const [scanStatus, setScanStatus] = useState('未スキャン');
	// Scenes
	const [newSceneName, setNewSceneName] = useState('');
	// Call test panel
	const [activity, setActivity] = useState({inCall: false, liveSharing: false, discordSending: false});
	const [powerText, setPowerText] = useState('');
	const [dirty, setDirty] = useState(false);
	const [savedText, setSavedText] = useState('');
	const [peaks, setPeaks] = useState<{voice: number; left: number; right: number} | null>(null);
	const [machineNotice, setMachineNotice] = useState<string | null>(null);
	const [mainQuality, setMainQuality] = useState<PowerPlan['quality'] | null>(null);
	const [loadSample, setLoadSample] = useState<MachineLoad | null>(null);
	const detectStartedRef = useRef(false);
	const baseProfileRef = useRef<StudioProfile | null>(null);
	const profileRef = useRef<StudioProfile | null>(null);
	const versionRef = useRef(0);
	const autosaveTimer = useRef<number | null>(null);
	const saveRef = useRef<((section: string, override?: StudioProfile) => Promise<SaveResult | null>) | null>(null);

	const setMsg = useCallback((section: string, text: string, ok = true) => {
		setMessages((prev) => ({...prev, [section]: {text, ok}}));
	}, []);

	const scheduleAutosave = useCallback(() => {
		if (autosaveTimer.current != null) window.clearTimeout(autosaveTimer.current);
		autosaveTimer.current = window.setTimeout(() => {
			void saveRef.current?.('autosave');
		}, 900);
	}, []);

	const historyRef = useRef(new ProfileHistory<StudioProfile>());
	const lastEditAtRef = useRef(0);
	const lastEditKeyRef = useRef<string | null>(null);
	const rootRef = useRef<HTMLDivElement | null>(null);
	const [displayVisible, setDisplayVisible] = useState(true);
	useEffect(() => observeDynamicDisplay(rootRef.current, setDisplayVisible), []);
	const dirtyRef = useRef(false);
	const [, setHistoryTick] = useState(0);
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
			setHistoryTick((t) => t + 1);
			versionRef.current += 1;
			dirtyRef.current = true;
			setDirty(true);
			profileRef.current = next;
			setProfile(next);
			scheduleAutosave();
		},
		[scheduleAutosave],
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
		setHistoryTick((t) => t + 1);
		scheduleAutosave();
	}, [scheduleAutosave]);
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

	useEffect(
		() => () => {
			if (autosaveTimer.current != null) window.clearTimeout(autosaveTimer.current);
			if (dirtyRef.current) void saveRef.current?.('autosave');
		},
		[],
	);

	// Monitor mode while studio settings are open: capture runs
	// outside a call (no publish) and keeps running while the window
	// is minimized/background or settings are stored behind another
	// modal; only meters/dynamic display stop (metersVisible).
	useEffect(() => {
		if (!api) return;
		void api.updateActivity({studioUiVisible: true, metersVisible: displayVisible, source: 'settings'}).catch(() => undefined);
	}, [api, displayVisible]);
	useEffect(() => () => {
		if (!api) return;
		void api.updateActivity({studioUiVisible: false, metersVisible: false, source: 'settings'}).catch(() => undefined);
		// Test toggles must not outlive the settings tab: clear the manual
		// test flags too, or the engine keeps running after close.
		void api.updateActivity({inCall: false, liveSharing: false, discordSending: false, source: 'test'}).catch(() => undefined);
	}, [api]);

	// Peak-hold for engine level meters.
	useEffect(() => {
		const levels = engine?.levels;
		if (!levels) return;
		setPeaks((prev) => ({
			voice: Math.max(prev?.voice ?? -Infinity, levels.voiceDb),
			left: Math.max(prev?.left ?? -Infinity, levels.liveLeftDb),
			right: Math.max(prev?.right ?? -Infinity, levels.liveRightDb),
		}));
	}, [engine]);

	const refreshEngine = useCallback(async () => {
		if (!api) return;
		try {
			setEngine(await api.engineStatus());
			const plan = await api.powerPlan().catch(() => null);
			if (plan?.quality) setMainQuality(plan.quality);
			if (plan?.load) setLoadSample(plan.load);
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
				const status = await api.portableStatus();
				if (!cancelled) {
					setPortableText(
						status.portable
							? 'ポータブル: 設定・暗号化トークンはフォルダ内。'
							: '通常モードで動作中です。',
					);
				}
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
				if (!cancelled) setLoadError(`プロファイル読み込みに失敗しました: ${String(error)}`);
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

	const saveProfileNow = useCallback(
		async (section: string, override?: StudioProfile): Promise<SaveResult | null> => {
			if (!api) return null;
			const target = override ?? profileRef.current ?? profile;
			if (!target) return null;
			const base = baseProfileRef.current ?? target;
			const versionAtSave = versionRef.current;
			try {
				// Partial update against the last main-confirmed profile:
				// whole-profile saves let stale surfaces revert each other.
				const result = await saveProfilePatch(api, base, target);
				if (result == null) {
					if (versionRef.current === versionAtSave) {
						setDirty(false); dirtyRef.current = false;
					}
					return {ok: true, profile: base, problems: []};
				}
				if (!result.ok) {
					setMsg(section, `保存に失敗しました: ${result.error ?? '競合'}`, false);
					return result;
				}
				baseProfileRef.current = result.profile;
				if (versionRef.current === versionAtSave) {
					setProfile(result.profile);
					profileRef.current = result.profile;
					setDirty(false); dirtyRef.current = false;
					setSavedText(`保存・反映しました（${new Date().toLocaleTimeString()}）`);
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
				return result;
			} catch (error) {
				setMsg(section, `保存に失敗しました: ${String(error)}`, false);
				return null;
			}
		},
		[api, profile, scheduleAutosave, setMsg],
	);
	saveRef.current = saveProfileNow;

	// ---- Low-spec quality tier: detection facts only ----
	// Main resolves/applies the effective tier (single controller).
	// Detection writes detected* facts; tier selection writes only
	// qualityTier/lock/heavyEffectsOff. Scene/meter fields are never
	// written here.
	const detectMachine = useCallback(
		async (initial: boolean): Promise<void> => {
			if (!api) return;
			try {
				const info = await api.machineInfo();
				if (!info || !(info.cores > 0) || !(info.totalRamGB > 0)) {
					throw new Error('検出結果が不正です');
				}
				update((draft) => {
					draft.settings.detectedCores = info.cores;
					draft.settings.detectedRamGB = info.totalRamGB;
					draft.settings.detectedGpu = info.gpuName;
					draft.settings.detectedHwEncoder = info.hwEncoder;
					draft.settings.machineDetected = true;
				});
				setMachineNotice(
					`このPCを検出しました: ${info.cpuModel}（${info.cores}コア） / RAM ${info.totalRamGB}GB / GPU ${info.gpuName} / HWエンコード ${
						info.hwEncoder ? '有効' : '無効（ソフトウェア）'
					}。${initial ? '有効ティアは自動で決まります。' : ''}`,
				);
				setMsg('low-spec', 'マシン検出を保存しました。');
			} catch (error) {
				setMsg('low-spec', `マシン検出に失敗しました: ${String(error)}。ティアは手動で選べます。`, false);
			}
		},
		[api, setMsg, update],
	);
	const detectMachineRef = useRef(detectMachine);
	detectMachineRef.current = detectMachine;

	// First load: detect once if never detected. Effective-tier display
	// comes from main via powerPlan().quality (refreshEngine).
	useEffect(() => {
		if (!profile || detectStartedRef.current) return;
		detectStartedRef.current = true;
		if (!profile.settings.machineDetected) void detectMachineRef.current(true);
	}, [profile]);

	useEffect(() => {
		void loadStudioUiState().then((state) => {
			if (state.studioSeen === true) setShowGuide(false);
		});
	}, []);

	const dismissGuide = useCallback(() => {
		setShowGuide(false);
		patchStudioUiState({studioSeen: true});
		try {
			window.localStorage.setItem(STUDIO_SEEN_KEY, '1');
		} catch {
			// Guidance dismissal is best-effort only.
		}
	}, []);

	if (!api) {
		return (
			<SettingsTabContainer data-flx="user.studio-tab.settings-tab-container">
				<div className={styles.root}>
					<p className={styles.err}>スタジオ未読込。標準の音声・ビデオ設定は使用できます。</p>
					<AudioSettingsSection data-flx="user.studio-tab.audio-settings-section" />
					<VideoSettingsSection data-flx="user.studio-tab.video-settings-section" />
					<InCallSettingsSection data-flx="user.studio-tab.in-call-settings-section" />
				</div>
			</SettingsTabContainer>
		);
	}
	if (loadError) {
		return (
			<SettingsTabContainer data-flx="user.studio-tab.settings-tab-container">
				<div className={styles.root}>
					<p className={styles.err}>{loadError}</p>
					<AudioSettingsSection data-flx="user.studio-tab.audio-settings-section" />
					<VideoSettingsSection data-flx="user.studio-tab.video-settings-section" />
					<InCallSettingsSection data-flx="user.studio-tab.in-call-settings-section" />
				</div>
			</SettingsTabContainer>
		);
	}
	if (!profile) {
		return (
			<SettingsTabContainer data-flx="user.studio-tab.settings-tab-container">
				<div className={styles.root}>
					<Note>スタジオ読み込み中…</Note>
					<AudioSettingsSection data-flx="user.studio-tab.audio-settings-section" />
					<VideoSettingsSection data-flx="user.studio-tab.video-settings-section" />
					<InCallSettingsSection data-flx="user.studio-tab.in-call-settings-section" />
				</div>
			</SettingsTabContainer>
		);
	}

	const settings = profile.settings;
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
								? ` / レベル 声 ${engine.levels.voiceDb.toFixed(1)}dB Live L ${engine.levels.liveLeftDb.toFixed(1)}dB R ${engine.levels.liveRightDb.toFixed(1)}dB`
								: ''
						}`
					: `音声エンジン: 停止中（${engine.stopReason ?? '通話・共有・Discord送信で自動起動'}）${
							engine.activeSources != null && engine.activeSources.length > 0
								? ` / 起動要因: ${engine.activeSources.join(', ')}`
								: ''
						}`;
	const engineIsError = engineError || (engine != null && !engine.binaryPath) || (engine?.lastError != null && !engine.ready);
	const latencyPath = engine?.latency?.path;
	const latencyText = engine?.latency
		? `レイテンシ推定: 声 約${(latencyPath?.estimatedVoiceMs ?? engine.latency.totalMs).toFixed(0)}ms / Mix 約${(latencyPath?.estimatedLiveMs ?? engine.latency.totalMs).toFixed(0)}ms（キャプチャ約${(latencyPath?.captureRingMs ?? 0).toFixed(0)}＋ブロック${(latencyPath?.engineBlockMs ?? 5).toFixed(0)}＋インサート${engine.latency.totalMs.toFixed(2)}＋補正約${(latencyPath?.compensationMs ?? 0).toFixed(1)}＋再生約${(latencyPath?.workletMs ?? 0).toFixed(0)}ms。ネットワーク／Opus／受信側除く）${engine.levels?.tickLateMs != null ? ` / 実測 ティック遅れ最大${engine.levels.tickLateMs.toFixed(1)}ms・キャプチャ滞留${(engine.levels.captureRingMs ?? 0).toFixed(1)}ms` : ''}${
				engine.latency.slots.some((slot) => slot.failed)
					? ` / 読み込み失敗スロット: ${engine.latency.slots.filter((slot) => slot.failed).length} 件（バイパス中）`
					: ''
			}`
		: '';

	// ---- actions ----
	const playTone = async (pan: number, freq: number, gainValue: number, ms: number): Promise<void> => {
		const ctx = new AudioContext({sampleRate: 48000});
		const osc = ctx.createOscillator();
		const gain = ctx.createGain();
		const panner = ctx.createStereoPanner();
		osc.frequency.value = freq;
		gain.gain.value = gainValue;
		panner.pan.value = pan;
		osc.connect(gain).connect(panner).connect(ctx.destination);
		osc.start();
		await new Promise((r) => setTimeout(r, ms));
		osc.stop();
		await ctx.close();
	};
	const playLeftRightTones = async (): Promise<void> => {
		await playTone(-1, 440, 0.15, 700);
		await playTone(1, 660, 0.15, 700);
	};

	const runSelfTest = async (): Promise<void> => {
		setSelfTestRows(null);
		try {
			const devices = await navigator.mediaDevices.enumerateDevices().catch(() => [] as Array<MediaDeviceInfo>);
			const inputCount = devices.filter((d) => d.kind === 'audioinput').length;
			const result = await api.selfTest();
			setSelfTestRows([
				...result.checks,
				{
					name: '入力デバイス列挙',
					ok: inputCount > 0,
					detail: `${inputCount} 件（名称表示にはマイク許可が必要な場合があります）`,
				},
			]);
		} catch (error) {
			setSelfTestRows([{name: 'セルフテスト', ok: false, detail: `失敗: ${String(error)}`}]);
		}
		await refreshEngine();
	};

	const measureStereoPhase = async (
		ctx: AudioContext,
		freq: number,
		pan: number,
		analyserL: AnalyserNode,
		analyserR: AnalyserNode,
	): Promise<{leftDb: number; rightDb: number; engineLiveLeftDb: number | null; engineLiveRightDb: number | null}> => {
		const osc = ctx.createOscillator();
		const gain = ctx.createGain();
		const panner = ctx.createStereoPanner();
		osc.frequency.value = freq;
		gain.gain.value = settings.stereoTestLevel || 0.2;
		panner.pan.value = pan;
		osc.connect(gain).connect(panner).connect(ctx.destination);
		osc.start();
		let peakL = 0;
		let peakR = 0;
		const bufL = new Float32Array(analyserL.fftSize);
		const bufR = new Float32Array(analyserR.fftSize);
		const started = Date.now();
		while (Date.now() - started < 900) {
			analyserL.getFloatTimeDomainData(bufL);
			analyserR.getFloatTimeDomainData(bufR);
			for (const v of bufL) peakL = Math.max(peakL, Math.abs(v));
			for (const v of bufR) peakR = Math.max(peakR, Math.abs(v));
			setStereoMeters({leftDb: 20 * Math.log10(peakL + 1e-9), rightDb: 20 * Math.log10(peakR + 1e-9)});
			await new Promise((r) => setTimeout(r, 50));
		}
		osc.stop();
		const engineNow = await api.engineStatus().catch(() => null);
		return {
			leftDb: 20 * Math.log10(peakL + 1e-9),
			rightDb: 20 * Math.log10(peakR + 1e-9),
			engineLiveLeftDb: engineNow?.levels ? engineNow.levels.liveLeftDb : null,
			engineLiveRightDb: engineNow?.levels ? engineNow.levels.liveRightDb : null,
		};
	};

	const runStereoTest = async (): Promise<void> => {
		setStereoLines([{text: 'ステレオ確認中…'}]);
		let stream: MediaStream | null = null;
		try {
			stream = await navigator.mediaDevices.getUserMedia({
				audio: {
					echoCancellation: false,
					noiseSuppression: false,
					autoGainControl: false,
					channelCount: 2,
					sampleRate: 48000,
				},
			});
			const ctx = new AudioContext({sampleRate: 48000});
			const source = ctx.createMediaStreamSource(stream);
			const splitter = ctx.createChannelSplitter(2);
			const analyserL = ctx.createAnalyser();
			const analyserR = ctx.createAnalyser();
			source.connect(splitter);
			splitter.connect(analyserL, 0);
			splitter.connect(analyserR, 1);
			const leftHz = settings.stereoTestLeftHz ?? 440;
			const rightHz = settings.stereoTestRightHz ?? 660;
			const left = await measureStereoPhase(ctx, leftHz, -1, analyserL, analyserR);
			const right = await measureStereoPhase(ctx, rightHz, 1, analyserL, analyserR);
			const both = await measureStereoPhase(ctx, 550, 0, analyserL, analyserR);
			await ctx.close();
			const leftSeparation = left.leftDb - left.rightDb;
			const rightSeparation = right.rightDb - right.leftDb;
			const heard = Math.max(left.leftDb, right.rightDb) > -50;
			const sepThreshold = settings.stereoSeparationDb ?? 6;
			const stereoOk = heard && leftSeparation > sepThreshold && rightSeparation > sepThreshold;
			const monoSuspect = heard && leftSeparation <= 3 && rightSeparation <= 3;
			const lines: Array<{text: string; ok?: boolean}> = [
				{
					text: `Lのみ${leftHz}Hz: L ${left.leftDb.toFixed(1)} dB / R ${left.rightDb.toFixed(1)} dB（分離 ${leftSeparation.toFixed(1)} dB）`,
				},
				{
					text: `Rのみ${rightHz}Hz: L ${right.leftDb.toFixed(1)} dB / R ${right.rightDb.toFixed(1)} dB（分離 ${rightSeparation.toFixed(1)} dB）`,
				},
				{text: `両方550Hz: L ${both.leftDb.toFixed(1)} dB / R ${both.rightDb.toFixed(1)} dB`},
			];
			if (left.engineLiveLeftDb !== null && left.engineLiveRightDb !== null) {
				lines.push({
					text: `エンジンLive出力（L再生時）: L ${left.engineLiveLeftDb.toFixed(1)} dB / R ${left.engineLiveRightDb.toFixed(1)} dB`,
				});
			}
			lines.push({
				text: `送信設定: forceStereo ${settings.musicPreset ? '有効（音楽プリセット）' : '設定を確認'} / 2ch / 48kHz / 別トラック ${
					settings.publishSeparateTracks ? '有効' : '無効（単一バス）'
				}`,
			});
			if (stereoOk) {
				lines.push({text: '✓ ステレオOK: L/Rが分離して届いています。', ok: true});
			} else if (monoSuspect) {
				lines.push({
					text: '✗ モノラル疑い: ステレオ設定・ペア・送信を確認。',
					ok: false,
				});
			} else if (!heard) {
				lines.push({
					text: '✗ トーン未検出。マイク／IFループバック入力を選択。',
					ok: false,
				});
			} else {
				lines.push({
					text: `△ 分離不足（L ${leftSeparation.toFixed(1)} / R ${rightSeparation.toFixed(1)} dB）。入力を確認して再実行。`,
					ok: false,
				});
			}
			setStereoLines(lines);
		} catch (error) {
			setStereoLines([{text: `ステレオ確認失敗: ${String(error)}`, ok: false}]);
		} finally {
			stream?.getTracks().forEach((t) => t.stop());
		}
	};

	const scanEndpoints = async (): Promise<void> => {
		// Engine enumeration gives real WASAPI ids for capture AND render
		// (output) endpoints plus running apps, so DAW outputs are
		// selectable as inputs. Chromium enumeration is capture-only and
		// is only a fallback when the engine is unavailable.
		let lists: ShareInputLists | null = null;
		try {
			lists = await api.listShareInputs();
		} catch {
			lists = null;
		}
		let capture = lists?.capture ?? [];
		if (capture.length === 0) {
			try {
				const s = await navigator.mediaDevices.getUserMedia({audio: true});
				s.getTracks().forEach((track) => track.stop());
			} catch {
				// Labels may stay blank without permission.
			}
			const devices = await navigator.mediaDevices.enumerateDevices();
			const inputs = devices
				.filter((d) => d.kind === 'audioinput')
				.map((d) => ({id: d.deviceId, name: d.label || '（名称不明の入力）', channels: 2}));
			capture = (await api.classifyEndpoints(inputs)).map((endpoint) => ({
				...endpoint,
				group: 'capture' as const,
			}));
		}
		const all = [...capture, ...(lists?.render ?? []), ...(lists?.processes ?? [])];
		setEndpoints(all);
		setShareListError(lists?.error ?? null);
		setEndpointIndex(0);
		setMultiChecked(all.map(() => false));
	};
	const rescanDevices = async (): Promise<void> => {
		setDeviceInfo('列挙中…');
		try {
			try {
				const s = await navigator.mediaDevices.getUserMedia({audio: true});
				s.getTracks().forEach((t) => t.stop());
			} catch {
				// Continue with whatever labels are available.
			}
			const devices = await navigator.mediaDevices.enumerateDevices();
			const inputs = devices.filter((d) => d.kind === 'audioinput');
			const ctx = new AudioContext();
			setDeviceInfo(
				`入力 ${inputs.length} 件: ${inputs.map((d) => d.label || '（名称不明）').join(' / ')} ｜ 実測サンプルレート ${ctx.sampleRate}Hz ｜ バッファ ${
					ctx.baseLatency ? `${(ctx.baseLatency * 1000).toFixed(1)}ms` : '不明'
				}（内部処理は48kHzステレオ）`,
			);
			await ctx.close();
		} catch (error) {
			setDeviceInfo(`列挙失敗: ${String(error)}`);
		}
	};

	const applyActivity = async (next: typeof activity): Promise<void> => {
		setActivity(next);
		try {
			const plan = await api.updateActivity({...next, studioUiVisible: true, metersVisible: displayVisible, source: 'test'});
			setPowerText(powerPlanText(plan));
		} catch (error) {
			setPowerText(`電源プラン取得失敗: ${String(error)}`);
		}
	};

	const resetSettings = async (): Promise<void> => {
		if (!window.confirm('送信・無音警告・テストトーン・マスター・ミキサー表示設定を初期化しますか？ プリセット・シーン・画質・Discord・品質ティア・ルーティングは保持。Ctrl+Z可。')) return;
		update((next) => {
		next.settings = {
			...next.settings,
			publishSeparateTracks: true,
			musicPreset: true,
			latencyCompensationMs: 0,
			silenceWarningEnabled: true,
			silenceThresholdDb: -70,
			silenceWarnAfterMs: 3000,
			powerGraceMs: 10000,
			meterFps: 60,
			maxTracks: 8,
			trackFallback: 'mix',
			stereoTestLeftHz: 440,
			stereoTestRightHz: 660,
			stereoTestLevel: 0.2,
			stereoSeparationDb: 6,
			masterGainDb: 0,
			masterMuted: false,
			masterSoloSafe: true,
			voiceInputChannel: 'left',
			mixerNarrow: false,
			mixerMeterMode: 'post',
			mixerPeakHold: '3s',
		};
		}, true);
	};

	const setSetting = <K extends keyof StudioSettings>(key: K, value: StudioSettings[K]): void => {
		update((draft) => {
			draft.settings[key] = value;
		});
	};

	const tierSelection: QualityTierSetting = settings.qualityTier ?? 'auto';
	// Main is the controller; local estimate only until its first reply.
	const displayedTier: QualityTierName =
		mainQuality?.effectiveTier ??
		capTierForSoftware(
			tierSelection === 'auto'
				? baseTierForMachine(
						settings.detectedCores ?? 0,
						settings.detectedRamGB ?? 0,
						settings.detectedGpu ?? '',
						settings.detectedHwEncoder ?? false,
					)
				: tierSelection,
			settings.detectedHwEncoder,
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
	const vst3SlotCount = profile.voiceFx.vst3Slots.filter((slot) => slot.empty !== true).length;
	const pluginWarnAbove = mainQuality?.pluginWarnAbove ?? TIER_TABLE[displayedTier].pluginWarnAbove;
	const onTierSelectionChange = (value: QualityTierSetting): void => {
		// Selection only: main resolves caps/degrade from this + detected
		// facts. Writing scene/meter fields here was the second controller.
		update((draft) => {
			draft.settings.qualityTier = value;
		});
		if (value === 'auto' && !settings.machineDetected) void detectMachine(false);
	};
	const applyLowSpecPreset = (): void => {
		update((draft) => {
			draft.settings.qualityTier = 'low';
			draft.settings.heavyEffectsOff = true;
		});
		setMsg('low-spec', '低スペックプリセットを適用しました。');
	};

	const matrixInputs = [
		...profile.sources.map((src) => ({id: src.id, name: src.name})),
		...profile.buses.map((bus) => ({id: bus.id, name: `バス: ${bus.name}`})),
	];
	const matrixOutputs = [
		...profile.buses.map((bus) => ({id: bus.id, name: bus.name})),
		{id: 'fluxer-voice', name: 'Fluxer声'},
		{id: 'fluxer-live', name: 'Fluxer Mix'},
		{id: 'discord-bot', name: 'Discord'},
		{id: 'local-monitor', name: 'モニター出力'},
	];
	// Overview semantics: the matrix shows every route (parallel routes
	// included, with count/mute/main-output badges); bus volume/mute
	// live on the mixer strips. Edits address routes by id, and a gain
	// edit never enables a disabled route or unmutes a muted one.
	const routesFor = (fromId: string, toId: string): Array<Route> =>
		profile.routes.filter((r) => r.fromId === fromId && r.toId === toId);
	const patchRoute = (routeId: string, patch: Partial<Route>): void => {
		update((draft) => {
			const route = draft.routes.find((r) => r.id === routeId);
			if (route) Object.assign(route, patch);
		});
	};
	const addRoute = (fromId: string, toId: string): void => {
		update((draft) => {
			if (draft.routes.some((r) => r.fromId === fromId && r.toId === toId)) return;
			draft.routes.push({id: `route-${fromId}-${toId}`, fromId, toId, enabled: true, gainDb: 0});
		}, true);
	};
	// Exception: outputs are legitimate inputs. Only routes that actually
	// close a feedback loop are warned about (path shown, effective gain
	// capped, one-click mute); the assignment is kept, never auto-disabled.
	const matrixNameOf = (id: string): string =>
		profile.sources.find((src) => src.id === id)?.name ??
		profile.buses.find((bus) => bus.id === id)?.name ??
		matrixOutputs.find((output) => output.id === id)?.name ??
		id;
	const loopRoutes = profile.routes.flatMap((route) => {
		if (!route.enabled || route.muted) return [];
		const loop = feedbackLoopPath(
			profile.routes.filter((candidate) => candidate.id !== route.id),
			route.fromId,
			route.toId,
		);
		return loop == null ? [] : [{route, path: loop.map(matrixNameOf).join(' → ')}];
	});

	return (
		<SettingsTabContainer data-flx="user.studio-tab.settings-tab-container">
			<div className={styles.root} ref={rootRef}>
				<div>
					{props.embedded ? null : <h2 className={styles.sectionTitle}>スタジオ</h2>}
					<Note>{portableText}</Note>
					<p className={engineIsError ? styles.err : styles.note}>{engineText}</p>
					{engine?.silenceWarning?.silent && (
						<p className={styles.alert}>
							⚠ 無音警告:{' '}
							{engine.silenceWarning.message ||
								'無音。ASIO DAWはIFループバックを選択。'}
						</p>
					)}
					{latencyText && <Note>{latencyText}</Note>}
					<p className={dirty ? styles.note : styles.ok} role="status">
						{dirty ? '未保存の変更があります（自動で保存・即時反映します）' : savedText || '保存済み'}
					</p>
					{engine?.levels && (
						<div>
							<LevelMeter label="声レベル" db={engine.levels.voiceDb} peakDb={peaks?.voice} />
							<LevelMeter label="Live L" db={engine.levels.liveLeftDb} peakDb={peaks?.left} />
							<LevelMeter label="Live R" db={engine.levels.liveRightDb} peakDb={peaks?.right} />
							{(engine.levels.chainSlots ?? []).map((diag) => {
								const slot = profile.voiceFx.vst3Slots.find((s) => s.id === diag.slotId);
								const state = diag.failed ? '処理失敗（ドライ通過）' : diag.bypassed ? 'バイパス中' : !diag.loaded ? '未ロード（ドライ通過）' : diag.processed ? '処理中' : '待機中';
								return (
									<p key={diag.slotId} className={styles.note} role="status">
										{`外部プラグイン ${slot?.name || diag.slotId}: ${state} / 入力 ${diag.inDb.toFixed(1)}dB → 出力 ${diag.outDb.toFixed(1)}dB`}
									</p>
								);
							})}
							<Btn ariaLabel="ピーク表示をリセット" onClick={() => setPeaks(null)}>
								ピーク リセット
							</Btn>
						</div>
					)}
				</div>

				{showGuide && (
					<div className={styles.banner}>
						<div>
							<strong>オーディオは入力→出力、ビデオは入力→画質の順。</strong>
							<Note>
								追加機能も各段階に組み込み済み。
							</Note>
						</div>
						<Btn onClick={dismissGuide}>閉じる</Btn>
					</div>
				)}

				<AudioSettingsSection
					data-flx="user.studio-tab.audio-settings-section"
					inputExtras={<>
				<Section id="studio-audio-share" title="DAW・アプリ入力">
					<ol className={styles.guide}>
						{DAW_SHARE_SETUP_GUIDE_JA.map((item, i) => (
							<li key={i}>{item}</li>
						))}
					</ol>
					<div className={styles.row}>
						<Btn onClick={() => void scanEndpoints()}>入力・出力・アプリを検出</Btn>
					</div>
					{shareListError && <Note>⚠ {shareListError}</Note>}
					<Note>
						複数選択可。①入力（ASIO対応）②出力③アプリ（自除外）。②③共有のみ、排他ASIOは①。
					</Note>
					{engine?.silenceWarning?.silent && (
						<Note>
							⚠ 無音。ASIO DAWは①IFループバックを選択。
						</Note>
					)}
					<label className={styles.label}>
						DAW の出力を受け取る入力（単一選択プリセット）
						<select
							className={styles.select}
							value={endpointIndex}
							onChange={(e) => setEndpointIndex(Number(e.target.value))}
						>
							{(
								[
									['capture', '① 入力デバイス'],
									['render-loopback', '② 出力デバイスのループバック'],
									['process-loopback', '③ アプリ出力（DAWアプリを選ぶ）'],
								] as const
							).map(([group, label]) => (
								<optgroup key={group} label={label}>
									{endpoints.map((endpoint, i) =>
										(endpoint.group ?? 'capture') === group ? (
											<option key={endpoint.id + i} value={i}>
												{endpoint.name}
												{endpoint.hearsExclusiveDaw ? ' ★ASIO DAW対応' : ''}
											</option>
										) : null,
									)}
								</optgroup>
							))}
						</select>
					</label>
					{endpoints[endpointIndex]?.note && <Note>{endpoints[endpointIndex]?.note}</Note>}
					<div className={styles.row}>
						<Btn
							onClick={() => {
								const endpoint = endpoints[endpointIndex];
								if (!endpoint) return;
								void api.applyDawSharePreset(endpoint).then((result) => {
									setProfile(result.profile);
									profileRef.current = result.profile;
									baseProfileRef.current = result.profile;
									setDirty(false); dirtyRef.current = false;
									setMsg(
										'preset',
										'設定済み。Live／Discordへ送信。マイクには混ざりません。',
									);
								});
							}}
						>
							この入力で共有を設定
						</Btn>
					</div>
					<Note>複数入力はチェックして適用。各入力がミキサーソースになります。</Note>
					{(
						[
							['capture', '① 入力デバイス'],
							['render-loopback', '② 出力デバイスのループバック'],
							['process-loopback', '③ アプリ出力（DAWアプリを選ぶ）'],
						] as const
					).map(([group, label]) => (
						<div key={group}>
							<Note>{label}</Note>
							{endpoints.map((endpoint, i) =>
								(endpoint.group ?? 'capture') === group ? (
									<Check
										key={endpoint.id + i}
										label={`${endpoint.name}${endpoint.hearsExclusiveDaw ? ' ★ASIO DAW対応' : ''}`}
										checked={multiChecked[i] ?? false}
										onChange={(checked) =>
											setMultiChecked((prev) => prev.map((v, j) => (j === i ? checked : v)))
									}
									/>
								) : null,
							)}
							{endpoints.every((endpoint) => (endpoint.group ?? 'capture') !== group) && (
								<Note>（未検出。「入力・出力・アプリを検出」を押してください）</Note>
							)}
						</div>
					))}
					<div className={styles.row}>
						<Btn
							onClick={() => {
								const selected = endpoints.filter((_, i) => multiChecked[i]);
								if (!selected.length) {
									setMsg('preset', '入力を1つ以上チェックしてください。', false);
									return;
								}
								void api.applyInputs(selected).then((result) => {
									setProfile(result.profile);
									profileRef.current = result.profile;
									baseProfileRef.current = result.profile;
									setDirty(false); dirtyRef.current = false;
									setMsg(
										'preset',
										`${selected.length}件を適用。ミキサーソースに追加済み。`,
									);
								});
							}}
						>
							チェックした入力をすべて適用
						</Btn>
					</div>
					{msg('preset')}
				</Section>
				<Section id="studio-shared-inputs" title="共有インプット">
					<Note>入力毎モノ／ステレオ。無音・DAWペアは全体値。共有先はルーティング。</Note>
					<div className={styles.row}>
						<Btn onClick={() => void rescanDevices()}>デバイス再スキャン</Btn>
					</div>
					<Note>{deviceInfo}</Note>
					{profile.sources.map((src, i) => {
						const patchSource = (patch: Partial<StudioSource>): void =>
							update((draft) => {
								Object.assign(draft.sources[i]!, patch);
							});
						return (
							<div key={src.id} className={styles.card}>
								<strong>{src.name}</strong>
								<Note>
									{src.kind} / {src.deviceId || 'デバイス未選択'}
								</Note>
								<Check
									label="モノラル（外すとステレオ）"
									checked={src.mono}
									onChange={(v) => patchSource({mono: v})}
								/>
							</div>
						);
					})}
					<div className={styles.row}>
					</div>
					{msg('inputs')}
					<Check
						label="無音警告（ASIO盲点）を表示"
						checked={settings.silenceWarningEnabled}
						onChange={(v) => setSetting('silenceWarningEnabled', v)}
					/>
					<NumField label="無音警告までの時間 ms" value={settings.silenceWarnAfterMs} min={500} max={30000} step={500} onChange={(v) => setSetting('silenceWarnAfterMs', v)} />
					<NumField label="無音しきい値 dB（全体・エンジン実効）" value={settings.silenceThresholdDb} min={-90} max={-30} onChange={(v) => setSetting('silenceThresholdDb', v)} />
					<NumField label="DAW入力チャンネルペア開始番号（全体）" value={settings.dawChannelPairStart} min={0} max={62} step={2} onChange={(v) => setSetting('dawChannelPairStart', v)} />
				</Section>
				</>}
					processingExtras={<>
				<Section id="studio-vst3" title="プラグイン読み込み">
					<Note>
						スキャン・読み込み管理のみ。編集はミキサー。
					</Note>
					<div className={styles.scanCard} data-insert-kind="vst3">
						<strong>VST3スキャン</strong>
						<label className={styles.label}>
							追加フォルダ（任意、空欄で標準フォルダのみ）
							<input
								className={styles.input}
								type="text"
								placeholder="C:\Program Files\Common Files\VST3"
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
											const summary = `${found.length} 件見つかりました（Waves個別 ${waves} 件、エラー／認証待ち ${failed} 件）。`;
											setScanStatus(summary);
											setMsg('vst3', summary);
										})
										.catch((error: unknown) => {
											setScanStatus(`スキャン失敗: ${String(error)}`);
										});
								}}
							>
								🔍 VST3をスキャン
							</Btn>
						</div>
						<Note>{scanStatus}</Note>
						<Note>成功のみキャッシュ。失敗は再試行。</Note>
						<Note>WaveShell内は個別・複数可。ライセンス等は範囲外。未認証も選択可。認証後は再スキャン。パスワード入力禁止。</Note>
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
								: 'スキャンするとプラグイン一覧が表示されます。'}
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
					<strong>プラグインポップアップ</strong>
					{profile.voiceFx.vst3Slots.filter((slot) => slot.builtinKind == null && !slot.empty).map((slot) => (
						<div key={slot.id} className={styles.row}>
							<span>{slot.name}</span>
							<Btn onClick={() => void api.openEditor(slot.id)}>開く</Btn>
							<Btn onClick={() => void api.focusEditor(slot.id)}>前面へ</Btn>
							<Btn onClick={() => void api.closeEditor(slot.id)}>閉じる</Btn>
						</div>
					))}
					<Note>複数表示可。位置はスロット毎に保存。</Note>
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
					<Note>声: 入力→入力プリアンプ→チェーン→Pre→ミュート→フェーダー→Post→出力。処理は声＋マスター（5段）。マスター順序: フェーダー→インサート→出力。入力プリアンプ0〜398%（最大+12.0 dB・既定100%）。出力プリアンプなし。自動保存・即時反映。</Note>
					<Note>警告は「!」。インサート位置保持（A〜J・16）。内蔵編集はミキサー。Ctrl=クラッチ。ステレオ=デュアルパン、声=単一、マスター=パン無し。</Note>
					<div className={styles.row}>
						<label>Pan Depth（中央減衰）
							<select value={String(profile.settings.panDepthDb ?? 0)} onChange={(e) => update((draft) => {draft.settings.panDepthDb = Number(e.target.value);}, true)}>
								<option value="-2.5">-2.5 dB</option>
								<option value="-3">-3 dB（新規既定）</option>
								<option value="-4.5">-4.5 dB</option>
								<option value="-6">-6 dB</option>
								<option value="0">0 dB（旧バランス則）</option>
							</select>
						</label>
					</div>
					<div className={styles.row}><Btn onClick={undo} disabled={!historyRef.current.canUndo}>↩ 元に戻す (Ctrl+Z)</Btn><Btn onClick={redo} disabled={!historyRef.current.canRedo}>↪ やり直す (Ctrl+Y)</Btn></div>
					<MixerViewControls profile={profile} onEdit={update} />
					<MixerStripBank
						profile={profile}
						levels={engine?.levels ?? null}
						engineRunning={engine == null ? null : engine.running}
						silenceSilent={engine?.silenceWarning?.silent === true}
						latencyMs={engine?.latency?.totalMs ?? null}
						onEdit={update}
					/>
					<Note>内蔵4種は声・マスター共用・レイテンシ0。プリセット範囲: ストリップ・バス・ルーティング・マスター・VCA・フリーズ・バイパス（インサート構成・パラメータ保持）。</Note>
					<div className={styles.row}>
						<Btn
							onClick={() => {
								if (!window.confirm('ミキサー初期化？ レベル・パン・ミュート・ソロ・プリアンプ・VCA・フリーズ・バイパスを既定へ。名前・色・順序・ルーティング割当・インサート構成保持。Ctrl+Z可。')) return;
								update((next) => {
									for (const strip of next.strips) {
										strip.gainDb = 0; strip.pan = 0; if (strip.panLeft != null) strip.panLeft = -1; if (strip.panRight != null) strip.panRight = 1; strip.legacyPanDepthDb = 0; strip.muted = false; strip.solo = false;
																				strip.preampPercent = 100;
										strip.groupId = null; strip.inactive = false; strip.soloSafe = false;
									}
									for (const bus of next.buses) {
										bus.gainDb = 0; bus.pan = 0; bus.panLeft = -1; bus.panRight = 1; bus.legacyPanDepthDb = 0; bus.muted = false; bus.solo = false;
										bus.soloSafe = false; bus.preampPercent = 100;
										bus.inactive = false;
									}
									next.settings.masterGainDb = 0; next.settings.masterMuted = false;
									next.settings.masterSoloSafe = true;
									// VCA / freeze / bypass are part of initialization:
									// clear VCA offsets, unfreeze (restoring slot
									// enabled state), and clear chain+slot bypass.
									next.settings.mixerVcaGainDb = {};
									const frozen = next.settings.mixerFrozenInsertEnabled;
									if (frozen != null) {
										next.voiceFx.vst3Slots.forEach((slot) => {
											const saved = frozen[slot.id];
											if (typeof saved === 'boolean') slot.enabled = saved;
										});
										next.settings.mixerFrozenInsertEnabled = null;
									}
									next.voiceFx.bypassed = false;
									next.voiceFx.dryWet = 1;
									for (const slot of next.voiceFx.vst3Slots) {
										if (slot.empty !== true) slot.bypassed = false;
									}
									for (const slot of next.masterInserts ?? []) {
										if (slot.empty !== true) slot.bypassed = false;
									}
								}, true);
							}}
						>
							ミキサー初期化
						</Btn>
					</div>
					<label className={styles.label}>
						プリセット名
						<input
							className={styles.input}
							type="text"
							value={presetName}
							onChange={(e) => setPresetName(e.target.value)}
						/>
					</label>
					<div className={styles.row}>
						<Btn
							onClick={() => {
								update((next) => {
									const name = presetName.trim() || `プリセット ${(next.settings.mixerPresets || []).length + 1}`;
									// Complete mixer scope (v2): strips, buses, routes,
									// master, VCA, freeze snapshot and bypass state.
									// stripsJson stays for downgrade compatibility.
									const mixerJson = JSON.stringify({
										version: 2,
										strips: next.strips,
										buses: next.buses,
										routes: next.routes,
										master: {
											gainDb: next.settings.masterGainDb,
											muted: next.settings.masterMuted,
										insertSlots: (next.masterInserts ?? []).map((slot) => ({id: slot.id, enabled: slot.enabled, bypassed: slot.bypassed})),
											soloSafe: next.settings.masterSoloSafe,
										},
										vcaGainDb: next.settings.mixerVcaGainDb ?? {},
										frozenInsertEnabled: next.settings.mixerFrozenInsertEnabled ?? null,
										voiceFx: {
											bypassed: next.voiceFx.bypassed,
											dryWet: next.voiceFx.dryWet,
											slots: next.voiceFx.vst3Slots.map((slot) => ({
												id: slot.id,
												enabled: slot.enabled,
												bypassed: slot.bypassed,
											})),
										},
									});
									next.settings.mixerPresets = [
										...(next.settings.mixerPresets || []),
										{name, stripsJson: JSON.stringify(next.strips), mixerJson},
									];
								}, true);
								setMsg('mixer', 'プリセットを保存しました（バス・ルーティング・マスター・VCA・フリーズ・バイパス含む）。');
							}}
						>
							プリセット保存
						</Btn>
						<select
							className={styles.select}
							value={presetIndex}
							onChange={(e) => setPresetIndex(Number(e.target.value))}
						>
							{(settings.mixerPresets || []).map((preset, i) => (
								<option key={i} value={i}>
									{preset.name}
								</option>
							))}
						</select>
						<Btn
							onClick={() => {
								const preset = (settings.mixerPresets || [])[presetIndex];
								if (!preset) return;
								try {
									// Legacy presets only stored strips; say so instead
									// of pretending the whole mixer was restored.
									const full = preset.mixerJson != null ? JSON.parse(preset.mixerJson) : null;
									const presetStrips = (full?.strips ?? JSON.parse(preset.stripsJson)) as Array<ChannelStrip>;
									if (!Array.isArray(presetStrips)) throw new Error('invalid preset');
									update((next) => {
										const byId = new Map(presetStrips.map((strip) => [strip.sourceId, strip]));
										const ordered = presetStrips
											.map((saved) => next.strips.find((strip) => strip.sourceId === saved.sourceId))
											.filter((strip): strip is ChannelStrip => strip != null)
											.map((strip) => {
										const {outputPreampPercent: legacyOut, ...saved} = (byId.get(strip.sourceId) ?? {}) as ChannelStrip & {outputPreampPercent?: number};
										return {...strip, ...saved, ...(legacyOut != null && saved.legacyOutputPreampPercent == null ? {legacyOutputPreampPercent: legacyOut} : {}), sourceId: strip.sourceId};
									});
										const rest = next.strips.filter((strip) => !byId.has(strip.sourceId));
										next.strips = [...ordered, ...rest];
										if (full != null && full.version === 2) {
											if (Array.isArray(full.buses)) {
												const busById = new Map(
													(full.buses as Array<StereoBus>).map((bus) => [bus.id, bus]),
												);
												next.buses = next.buses.map((bus) => {
													const saved = busById.get(bus.id);
													if (saved == null) return bus;
												const {outputPreampPercent: legacyOut, ...rest} = saved as StereoBus & {outputPreampPercent?: number};
												return {...bus, ...rest, ...(legacyOut != null && rest.legacyOutputPreampPercent == null ? {legacyOutputPreampPercent: legacyOut} : {}), id: bus.id};
												});
											}
											// Master insert enabled/bypass state (composition kept).
											if (Array.isArray(full.master?.insertSlots)) {
												const masterById = new Map<string, {enabled: boolean; bypassed: boolean}>(
													full.master.insertSlots.map(
														(slot: {id: string; enabled: boolean; bypassed: boolean}) => [slot.id, slot] as const,
													),
												);
												for (const slot of next.masterInserts ?? []) {
													const saved = masterById.get(slot.id);
													if (saved != null) {
														slot.enabled = saved.enabled === true;
														slot.bypassed = saved.bypassed === true;
													}
												}
											}
											if (Array.isArray(full.routes)) next.routes = full.routes as Array<Route>;
											if (full.master != null) {
												next.settings.masterGainDb = full.master.gainDb ?? 0;
												next.settings.masterMuted = full.master.muted === true;
												// Legacy preset master pan: backup only, never applied.
												if (typeof full.master.pan === 'number') next.settings.legacyMasterPan = full.master.pan;
												next.settings.masterSoloSafe = full.master.soloSafe !== false;
												// Legacy preset output preamp: backup only, never applied.
											if (typeof full.master.outputPreampPercent === 'number') next.settings.legacyMasterOutputPreampPercent = full.master.outputPreampPercent;
											}
											next.settings.mixerVcaGainDb =
												full.vcaGainDb != null && typeof full.vcaGainDb === 'object' ? full.vcaGainDb : {};
											// Freeze snapshot keyed by slotId; convert legacy positional
										// arrays against current slot order.
										next.settings.mixerFrozenInsertEnabled = Array.isArray(full.frozenInsertEnabled)
											? Object.fromEntries(
													next.voiceFx.vst3Slots.map((slot, index) => [slot.id, full.frozenInsertEnabled[index] === true]),
											  )
											: (full.frozenInsertEnabled ?? null);
											if (full.voiceFx != null) {
												next.voiceFx.bypassed = full.voiceFx.bypassed === true;
												if (typeof full.voiceFx.dryWet === 'number') {
													next.voiceFx.dryWet = Math.min(1, Math.max(0, full.voiceFx.dryWet));
												}
												// Insert chain/params are kept; only the
												// enabled/bypass state per slot is restored.
												const slotById = new Map<string, {id: string; enabled: boolean; bypassed: boolean}>(
													(Array.isArray(full.voiceFx.slots) ? full.voiceFx.slots : []).map(
														(slot: {id: string; enabled: boolean; bypassed: boolean}) => [slot.id, slot] as const,
													),
												);
												for (const slot of next.voiceFx.vst3Slots) {
													const saved = slotById.get(slot.id);
													if (saved != null) {
														slot.enabled = saved.enabled === true;
														slot.bypassed = saved.bypassed === true;
													}
												}
											}
										}
									}, true);
									setMsg(
										'mixer',
										full != null
											? 'プリセットを読み込みました（バス・ルーティング・マスター・VCA・フリーズ・バイパス含む。インサート構成・パラメータ保持）。'
											: '旧プリセットを読み込みました（ストリップのみ。バス・ルーティング・マスター・VCA・フリーズ・バイパスは現状保持）。',
									);
								} catch {
									setMsg('mixer', 'プリセットの読み込みに失敗しました。', false);
								}
							}}
						>
							プリセット読込
						</Btn>
					</div>
					{msg('mixer')}
					<Note>全体バイパス／Dry・Wetは声専用（マスターはスロット単位）。ゲートはチェーンへ追加し並替可。内蔵4種はレイテンシ0。</Note>
					<Check
						label="直接入力専用インサートチェーン全体をバイパス"
						checked={profile.voiceFx.bypassed}
						onChange={(v) => update((draft) => { draft.voiceFx.bypassed = v; })}
					/>
					<RangeField
						label="Dry/Wet（声チェーン）"
						value={Math.round(profile.voiceFx.dryWet * 100)}
						min={0}
						max={100}
						step={1}
						valueLabel={`${Math.round(profile.voiceFx.dryWet * 100)}% Wet`}
						onChange={(v) => update((draft) => { draft.voiceFx.dryWet = Math.min(1, Math.max(0, v / 100)); })}
					/>
					<NumField
						label="Dry/Wet %（数値）"
						value={Math.round(profile.voiceFx.dryWet * 100)}
						min={0}
						max={100}
						step={1}
						onChange={(v) => update((draft) => { draft.voiceFx.dryWet = Math.min(1, Math.max(0, v / 100)); })}
					/>
				</Section>
				<Section id="studio-routing" title="ルーティング">
					<Note>俯瞰表示。並行ルートは全て表示し、ゲイン編集で有効化・ミュート解除しない。出力→入力割当は正規。循環時のみ警告し実効ゲイン-12dB上限。割当保持。自アプリ音は除外。</Note>
					{loopRoutes.map(({route, path}) => (
						<p key={route.id} className={styles.alert} role="alert">
							⚠ フィードバック循環: {path}（割当保持・実効ゲイン上限{FEEDBACK_LOOP_GAIN_CAP_DB}dB、保存値{' '}
							{route.gainDb}dB）{' '}
							<Btn onClick={() => patchRoute(route.id, {muted: true})}>
								ワンクリックでミュート
							</Btn>
						</p>
					))}
					<div className={styles.matrixWrap}>
						<table className={styles.matrix}>
							<thead>
								<tr>
									<th>入力＼出力</th>
									{matrixOutputs.map((output) => (
										<th key={output.id}>{output.name}</th>
									))}
								</tr>
							</thead>
							<tbody>
								{matrixInputs.map((input) => (
									<tr key={input.id}>
										<td>{input.name}</td>
										{matrixOutputs.map((output) => {
											const cellRoutes = routesFor(input.id, output.id);
											return (
												<td key={output.id}>
													{cellRoutes.length === 0 ? (
														<label className={styles.checkLabel}>
															<input
																type="checkbox"
																checked={false}
																onChange={(e) => { if (e.target.checked) addRoute(input.id, output.id); }}
															/>
															送る
														</label>
													) : (
														<>
															{cellRoutes.length > 1 && (
																<span className={styles.matrixBadge} title="並行ルート">×{cellRoutes.length}</span>
															)}
															{cellRoutes.map((route) => (
																<div key={route.id} className={styles.matrixRoute}>
																	<label className={styles.checkLabel}>
																		<input
																			type="checkbox"
																			checked={route.enabled}
																			onChange={(e) => patchRoute(route.id, {enabled: e.target.checked})}
																		/>
																		送る
																	</label>
																	{route.mainOutput && <span className={styles.matrixBadge}>主出力</span>}
																	{route.preFader && <span className={styles.matrixBadge}>Pre</span>}
																	<button
																		type="button"
																		className={styles.matrixMuteBtn}
																		aria-pressed={route.muted === true}
																		title={route.muted ? 'ミュート解除' : 'ミュート'}
																		onClick={() => patchRoute(route.id, {muted: route.muted !== true})}
																	>
																		{route.muted ? 'M ミュート中' : 'M'}
																	</button>
																	<input
																		className={styles.matrixGain}
																		type="number"
																		min={-60}
																		max={12}
																		step={0.5}
																		value={route.gainDb}
																		aria-label={`${input.name} → ${output.name} ゲイン dB`}
																		onChange={(e) => {
																			const gainDb = Number.parseFloat(e.target.value);
																			if (!Number.isFinite(gainDb)) return;
																			// Gain only: never enable/unmute as a side effect.
																			patchRoute(route.id, {gainDb: Math.min(12, Math.max(-60, gainDb))});
																		}}
																	/>
																</div>
															))}
														</>
													)}
												</td>
											);
										})}
									</tr>
								))}
							</tbody>
						</table>
					</div>
					{profile.sources.map((src, i) => (
						<div key={src.id} className={styles.row}>
							<label className={styles.label}>
								{src.name} 公開トラック名（空欄=表示名{src.deviceName ? `／デバイス: ${src.deviceName}` : ''}）
								<input
									className={styles.input}
									type="text"
									placeholder={src.name}
									value={src.trackName}
									onChange={(e) =>
										update((draft) => {
											draft.sources[i]!.trackName = e.target.value;
										})
									}
								/>
							</label>
							<Check
								label="個別トラックとしてpublish"
								checked={src.trackEnabled !== false}
								onChange={(v) =>
									update((draft) => {
										draft.sources[i]!.trackEnabled = v;
									})
								}
							/>
						</div>
					))}
					<div className={styles.row}>
					</div>
					{msg('matrix')}
				</Section>
				</>}
					outputExtras={<>
				<Section id="studio-quality" title="音声出力">
					<Note>送信音声のビットレート。</Note>
					<NumField label="音声ビットレート kbps" value={settings.audioBitrateKbps} min={64} max={510} step={16} onChange={(v) => setSetting('audioBitrateKbps', v)} />
				</Section>
				<Section id="studio-tracks" title="出力・トラック割当">
					<Note>オーディオ共有は単独開始可。ミキサーのAudioでも切替可。</Note>
					<Check label={settings.audioShareEnabled ? 'オーディオ共有 ● 開始中' : 'オーディオ共有を開始'} checked={settings.audioShareEnabled ?? false} onChange={(v) => setSetting('audioShareEnabled', v)} />
					<label className={styles.label}>
						共有先
						<select className={styles.select} value={settings.audioShareDestination ?? 'fluxer'} onChange={(e) => setSetting('audioShareDestination', e.target.value as StudioSettings['audioShareDestination'])}>
							<option value="fluxer">Fluxer</option>
							<option value="discord">Discord</option>
							<option value="both">両方</option>
						</select>
					</label>
					<label className={styles.label}>
						トラック名（受信側表示）
						<input className={styles.numberInput} type="text" value={settings.audioShareTrackName ?? 'オーディオ共有'} onChange={(e) => setSetting('audioShareTrackName', e.target.value)} />
					</label>
					<NumField label="個別トラック上限" value={settings.maxTracks ?? 8} min={1} max={16} onChange={(v) => setSetting('maxTracks', v)} />
					<Note>超過分はフォールバック先へ集約。</Note>
					<label className={styles.label}>
						上限超過時のフォールバック
						<select
							className={styles.select}
							value={settings.trackFallback ?? 'mix'}
							onChange={(e) => setSetting('trackFallback', e.target.value as StudioSettings['trackFallback'])}
						>
							<option value="mix">Mixへ集約</option>
							<option value="none">集約しない</option>
						</select>
					</label>
					<Note>AEC常時無効。自アプリ音の除外は維持。</Note>
					<Note>レートはデバイス追従（内部48kHz）。デバイス・音量は音声設定。</Note>
					<label className={styles.label}>
						音声入力チャンネル（モノラル）
						<select
							className={styles.select}
							value={settings.voiceInputChannel ?? 'left'}
							onChange={(e) => setSetting('voiceInputChannel', e.target.value as StudioSettings['voiceInputChannel'])}
						>
							<option value="left">Ch1（L）を左右へ複製</option>
							<option value="right">Ch2（R）を左右へ複製</option>
							<option value="stereo">ステレオのまま</option>
						</select>
					</label>
					<Note>モノラル音声はパン前に左右へ複製（左だけにならない）。</Note>
					<Check
						label="声（モノ）とMix（ステレオ）を別トラックで送信"
						checked={settings.publishSeparateTracks}
						onChange={(v) => setSetting('publishSeparateTracks', v)}
					/>
					<Check
						label="音楽用高音質プリセット（forceStereo・DTX無効）"
						checked={settings.musicPreset}
						onChange={(v) => setSetting('musicPreset', v)}
					/>
					<NumField label="電源管理の停止猶予 ms" value={settings.powerGraceMs} min={0} max={60000} step={1000} onChange={(v) => setSetting('powerGraceMs', v)} />
					<NumField label="レイテンシ補正 ms（全体・エンジン実効）" value={settings.latencyCompensationMs} min={0} max={1000} onChange={(v) => setSetting('latencyCompensationMs', v)} />
					<div className={styles.row}>
						<Btn onClick={() => void resetSettings()}>送信・マスター・表示設定を初期化</Btn>
					</div>
					{msg('settings')}
				</Section>
<Section id="studio-discord" title="Discord">
					<Note>トークン・招待・通知・送信ゲインはDiscord設定へ。</Note>
					<div className={styles.row}>
						<Btn onClick={() => { openDiscordModeSettings(); ModalCommands.popByModalType('user-settings'); }}>Discordモードの設定を開く</Btn>
					</div>
				</Section>
				</>}
					testExtras={<>
				<Section id="studio-test" title="テスト">
					<Note>この画面で主要機能を確認可。</Note>
					<Note>有効化でチェーン・DAWキャプチャ・Discord送信が動作。DAW自体に処理なし。</Note>
					<Check
						label="通話中（直接入力専用インサートチェーン・Voice FX 有効）"
						checked={activity.inCall}
						onChange={(v) => void applyActivity({...activity, inCall: v})}
					/>
					<Check
						label="Live共有中（DAWキャプチャ・シーン合成 有効）"
						checked={activity.liveSharing}
						onChange={(v) => void applyActivity({...activity, liveSharing: v})}
					/>
					<Check
						label="Discord送信中（Botアダプタ 有効）"
						checked={activity.discordSending}
						onChange={(v) => void applyActivity({...activity, discordSending: v})}
					/>
					<div className={styles.row}>
						<Btn
							onClick={() => void applyActivity({inCall: true, liveSharing: true, discordSending: true})}
						>
							全機能を有効化
						</Btn>
						<Btn
							onClick={() =>
								void applyActivity({inCall: false, liveSharing: false, discordSending: false})
							}
						>
							全て無効化（通話外・低CPU）
						</Btn>
					</div>
					{powerText && <Note>{powerText}</Note>}
					<NumField label="ステレオ確認 Lトーン Hz" value={settings.stereoTestLeftHz ?? 440} min={50} max={8000} step={10} onChange={(v) => setSetting('stereoTestLeftHz', v)} />
					<NumField label="ステレオ確認 Rトーン Hz" value={settings.stereoTestRightHz ?? 660} min={50} max={8000} step={10} onChange={(v) => setSetting('stereoTestRightHz', v)} />
					<RangeField
						label="ステレオ確認 レベル"
						value={settings.stereoTestLevel ?? 0.2}
						min={0.01}
						max={0.5}
						step={0.01}
						valueLabel={(settings.stereoTestLevel ?? 0.2).toFixed(2)}
						onChange={(v) => setSetting('stereoTestLevel', v)}
					/>
					<NumField label="ステレオ判定 分離しきい値 dB" value={settings.stereoSeparationDb ?? 6} min={1} max={30} onChange={(v) => setSetting('stereoSeparationDb', v)} />
					<div className={styles.row}>
						<Btn onClick={() => void runSelfTest()}>セルフテストを実行</Btn>
						<Btn onClick={() => void playLeftRightTones()}>左右トーン確認（L→R）</Btn>
						<Btn onClick={() => void runStereoTest()}>ステレオ確認テスト（L/R実測）</Btn>
					</div>
					<Note>L→R→両方を再生しL/R実測。スピーカー音を入力で拾う構成で確認。</Note>
					{stereoMeters && (
						<div>
							<LevelMeter label="L" db={stereoMeters.leftDb} />
							<LevelMeter label="R" db={stereoMeters.rightDb} />
						</div>
					)}
					{stereoLines?.map((line, i) => (
						<p key={i} className={line.ok === undefined ? styles.note : line.ok ? styles.ok : styles.err}>
							{line.text}
						</p>
					))}
					{selfTestRows?.map((row, i) => (
						<p key={i} className={row.ok ? styles.ok : styles.err}>
							{row.ok ? '✓' : '✗'} {row.name}: {row.detail}
						</p>
					))}
				</Section>
				</>}
				/>
				<VideoSettingsSection
					data-flx="user.studio-tab.video-settings-section"
					sourceExtras={<>
								<Section id="studio-screen-share" title="画面共有" defaultOpen>
					<Note>開始・停止はピッカー。範囲・シーンのみ。</Note>
					<div className={styles.row}>
						<Btn big onClick={() => { void import('@app/features/voice/components/modals/ScreenSharePickerModal').then((m) => m.openScreenSharePickerModal()); }}>画面共有ピッカーを開く</Btn>
					</div>
					<Check label="範囲取り込み（リージョンクロップ）を有効化" checked={settings.screenShareRegionEnabled ?? false} onChange={(v) => setSetting('screenShareRegionEnabled', v)} />
					<div className={styles.row}>
						<Btn onClick={() => { setSetting('screenShareRegionWidth', 1920); setSetting('screenShareRegionHeight', 1080); }}>プリセット 1920×1080</Btn>
						<Btn onClick={() => { setSetting('screenShareRegionWidth', 1280); setSetting('screenShareRegionHeight', 720); }}>プリセット 1280×720</Btn>
						<Btn onClick={() => { setSetting('screenShareRegionWidth', 854); setSetting('screenShareRegionHeight', 480); }}>プリセット 854×480</Btn>
					</div>
					<NumField label="範囲 X px" value={settings.screenShareRegionX ?? 0} min={0} max={7680} onChange={(v) => setSetting('screenShareRegionX', v)} />
					<NumField label="範囲 Y px" value={settings.screenShareRegionY ?? 0} min={0} max={4320} onChange={(v) => setSetting('screenShareRegionY', v)} />
					<NumField label="範囲 幅 px" value={settings.screenShareRegionWidth ?? 1280} min={16} max={7680} step={2} onChange={(v) => setSetting('screenShareRegionWidth', v)} />
					<NumField label="範囲 高さ px" value={settings.screenShareRegionHeight ?? 720} min={16} max={4320} step={2} onChange={(v) => setSetting('screenShareRegionHeight', v)} />
					<Check label="シーン合成を共有ソースにする（未配線・保存のみ）" checked={settings.screenShareSceneSource ?? false} onChange={(v) => setSetting('screenShareSceneSource', v)} />
				</Section>
				<Section id="studio-scene" title="シーン">
					{profile.scenes.length ? (
						profile.scenes.map((scene, si) => (
							<div key={scene.id} className={styles.card}>
								<div className={styles.row}>
									<span>{profile.activeSceneId === scene.id ? '●' : '○'}</span>
									<input
										className={styles.input}
										type="text"
										value={scene.name}
										onChange={(e) =>
											update((draft) => {
												draft.scenes[si]!.name = e.target.value;
											})
										}
									/>
									<Btn
										onClick={() =>
											update((draft) => {
												draft.activeSceneId = draft.scenes[si]!.id;
											})
										}
									>
										アクティブにする
									</Btn>
									<Btn
										onClick={() =>
											update((draft) => {
												const removed = draft.scenes.splice(si, 1)[0]!;
												if (draft.activeSceneId === removed.id) {
													draft.activeSceneId = draft.scenes.length ? draft.scenes[0]!.id : null;
												}
											})
										}
									>
										シーン削除
									</Btn>
								</div>
								{scene.placements.length ? (
									scene.placements.map((placement, pi) => (
										<div key={pi} className={styles.row}>
											<Check
												label="表示"
												checked={placement.visible}
												onChange={(v) =>
													update((draft) => {
														draft.scenes[si]!.placements[pi]!.visible = v;
													})
												}
											/>
											<select
												className={styles.select}
												value={placement.sourceId}
												onChange={(e) =>
													update((draft) => {
														draft.scenes[si]!.placements[pi]!.sourceId = e.target.value;
													})
												}
											>
												{profile.sources.map((src) => (
													<option key={src.id} value={src.id}>
														{src.name} ({src.kind})
													</option>
												))}
											</select>
											<Btn
												onClick={() =>
													update((draft) => {
														draft.scenes[si]!.placements.splice(pi, 1);
													})
												}
											>
												ソース削除
											</Btn>
										</div>
									))
								) : (
									<Note>ソース未配置</Note>
								)}
								<div className={styles.row}>
									<Btn
										onClick={() =>
											update((draft) => {
												const draftScene = draft.scenes[si]!;
												const source =
													draft.sources.find(
														(src) => !draftScene.placements.some((pl) => pl.sourceId === src.id),
													) || draft.sources[0];
												if (!source) return;
												draftScene.placements.push({
													sourceId: source.id,
													visible: true,
													x: 0,
													y: 0,
													width: draft.settings.sceneWidth || 1920,
													height: draft.settings.sceneHeight || 1080,
												});
											})
										}
									>
										ソースを追加
									</Btn>
								</div>
							</div>
						))
					) : (
						<Note>シーン未作成</Note>
					)}
					<label className={styles.label}>
						新しいシーン名
						<input
							className={styles.input}
							type="text"
							placeholder="シーン名"
							value={newSceneName}
							onChange={(e) => setNewSceneName(e.target.value)}
						/>
					</label>
					<div className={styles.row}>
						<Btn
							onClick={() => {
								const name = newSceneName.trim() || `シーン ${profile.scenes.length + 1}`;
								update((draft) => {
									draft.scenes.push({id: `scene-${Date.now()}`, name, placements: []});
								});
								setNewSceneName('');
							}}
						>
							シーンを追加
						</Btn>
					</div>
					{msg('scenes')}
				</Section>
				</>}
					qualityExtras={<>
				<Section id="studio-low-spec" title="低スペック">
					<Note>ティア変更は映像・メーターのみ。音声・ミキサー不変。</Note>
					{machineNotice && (
						<p className={styles.ok} role="status">
							{machineNotice}
						</p>
					)}
					<p className={styles.note}>
						検出スペック:{' '}
						{settings.machineDetected
							? `${settings.detectedCores ?? '?'}コア / RAM ${settings.detectedRamGB ?? '?'}GB / GPU ${settings.detectedGpu || '不明'} / HWエンコード ${
									settings.detectedHwEncoder ? '有効' : '無効（ソフトウェア）'
								}`
							: '未検出'}
					</p>
					<div className={styles.row}>
						<Btn onClick={() => void detectMachine(false)}>再検出</Btn>
					</div>
					{settings.machineDetected && settings.detectedHwEncoder === false && (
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
						label="重い演出をオフ（シーン演出・アニメーション等）"
						checked={settings.heavyEffectsOff ?? false}
						onChange={(v) => setSetting('heavyEffectsOff', v)}
					/>
					<p className={styles.note} role="status">
						現在の有効ティア: {TIER_LABELS[displayedTier]}（
						{mainQuality?.sceneWidth ?? settings.sceneWidth}x{mainQuality?.sceneHeight ?? settings.sceneHeight} /{' '}
						{mainQuality?.sceneFps ?? settings.sceneFps}fps / {mainQuality?.videoBitrateKbps ?? settings.videoBitrateKbps}kbps /
						メーター{mainQuality?.meterFps ?? settings.meterFps}fps）
						{mainQuality?.reason || settings.currentTierReason
							? ` — 理由: ${mainQuality?.reason || settings.currentTierReason}`
							: ''}
					</p>
					<Note>
						上限として適用: 画面共有・カメラ {mainQuality?.sceneWidth ?? settings.sceneWidth}x
						{mainQuality?.sceneHeight ?? settings.sceneHeight} / {mainQuality?.sceneFps ?? settings.sceneFps}fps /{' '}
						{mainQuality?.videoBitrateKbps ?? settings.videoBitrateKbps}kbps、プレビュー{mainQuality?.previewFps ?? '-'}fps、
						simulcast {mainQuality?.simulcastLayers ?? '-'}層、アニメーション
						{mainQuality?.animationsEnabled === false ? 'オフ' : 'オン'}（設定値は書き換えず、使用時に上限で抑えます）
					</Note>
					{loadSample && tierSelection === 'auto' && !settings.qualityTierLocked && (
						<Note>
							負荷サンプル: CPU {loadSample.cpuPercent}%（システム全体 {loadSample.systemCpuPercent ?? '-'}% / アプリ全体{' '}
							{loadSample.appTreeCpuPercent ?? '-'}%）/ メモリ圧迫{' '}
							{Math.round(loadSample.memoryPressure01 * 100)}% / RSS {loadSample.rssMB}MB（自動降格・回復は本体側で判定）
						</Note>
					)}
					<div className={styles.row}>
						<Btn big onClick={applyLowSpecPreset}>
							低スペックプリセットを適用
						</Btn>
					</div>
					<Note>プリセット: 低ティア＋演出オフ＋メーター上限。未使用部は自動停止。</Note>
					{vst3SlotCount > pluginWarnAbove && (
						<p className={styles.alert}>
							⚠ VST3 {vst3SlotCount}段（目安{pluginWarnAbove}段）。不安定なら削減。自動無効化なし。
						</p>
					)}
					{msg('low-spec')}
				</Section>
				</>}
				/>
				<InCallSettingsSection data-flx="user.studio-tab.in-call-settings-section" />
			</div>
		</SettingsTabContainer>
	);
}

function powerPlanText(plan: PowerPlan): string {
	return `現在の電源プラン: VST3 ${plan.vst3Active ? '有効' : '全バイパス（通話外）'} / DAWキャプチャ ${
		plan.dawCaptureActive ? '有効' : '停止'
	} / メーター ${plan.meterFps}fps`;
}
