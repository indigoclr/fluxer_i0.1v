// SPDX-License-Identifier: AGPL-3.0-or-later

import {SettingsTabContainer} from '@app/features/app/components/dialogs/shared/SettingsTabLayout';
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
import type React from 'react';
import {useCallback, useEffect, useRef, useState} from 'react';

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
	trackName: string;
	trackEnabled: boolean;
}

interface ChannelStrip {
	sourceId: string;
	gainDb: number;
	muted: boolean;
	solo: boolean;
	pan: number;
	monitor: boolean;
	monitorGainDb: number;
	busAssignment: 'voice' | 'mix' | 'discord' | 'monitor';
	preampPercent?: number;
	outputPreampPercent?: number;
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
	soloSafe?: boolean;
	preampPercent?: number;
	outputPreampPercent?: number;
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
	deviceSampleRate: 'auto' | 44100 | 48000 | 96000;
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
	discordGainDb: number;
	voiceFxDryWet: number;
	voiceFxBypassed: boolean;
	masterGainDb: number;
	masterMuted: boolean;
	masterPan: number;
	masterSoloSafe: boolean;
	masterOutputPreampPercent: number;
	mixerShowInserts: boolean;
	mixerShowSends: boolean;
	mixerShowIo: boolean;
	mixerShowState: boolean;
	mixerNarrow: boolean;
	mixerMeterMode: 'pre' | 'post';
	mixerPeakHold: '3s' | 'infinite' | 'none';
	mixerPanelHeightPx?: number;
	mixerBottomCollapsed?: boolean;
	mixerWideMeters?: boolean;
	mixerWindowConfigs?: Array<unknown>;
	mixerVcaGainDb?: Record<string, number>;
	mixerFrozenInsertEnabled?: Array<boolean> | null;
	mixerPresets: Array<{name: string; stripsJson: string}>;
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
	screenShareAppAudio: boolean;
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
	memoryPressure01: number;
	rssMB: number;
}

interface StudioProfile {
	version: number;
	sources: Array<StudioSource>;
	strips: Array<ChannelStrip>;
	buses: Array<StereoBus>;
	routes: Array<Route>;
	scenes: Array<Scene>;
	activeSceneId: string | null;
	voiceFx: {
		inputDeviceId: string | null;
		processors: Array<{id: string; kind: string; enabled: boolean; params: Record<string, number>}>;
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
	sampleRate: number;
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
	scanError?: string | null;
	blacklistCandidate?: boolean;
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
		voiceDb: number;
		liveLeftDb: number;
		liveRightDb: number;
		/** Per built-in-slot gain reduction, when the engine reports it. */
		builtinGr?: Array<{slotId: string; grDb: number; clip: boolean; upwardGainDb?: number; gateOpen?: boolean}>;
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
		slots: Array<{failed?: boolean}>;
	} | null;
}

interface PowerPlan {
	vst3Active: boolean;
	dawCaptureActive: boolean;
	meterFps: number;
	[key: string]: unknown;
}

interface SaveResult {
	profile: StudioProfile;
	problems: Array<string>;
}

interface DiscordActionResult<T> {
	ok: boolean;
	error?: string;
	data?: T;
}
interface DiscordBotStateInfo {
	loggedIn: boolean;
	botTag: string | null;
	botId?: string | null;
	applicationId?: string | null;
	guildCount?: number;
	presence?: string;
	voiceGuildId: string | null;
	voiceChannelId: string | null;
	sending: boolean;
	receiving?: boolean;
	receivedBytes?: number;
	lastSpeakerId?: string | null;
	error: string | null;
}
interface DiscordGuildInfo {
	id: string;
	name: string;
	memberCount: number | null;
}
interface DiscordChannelInfo {
	id: string;
	name: string;
	kind: 'text' | 'voice' | 'other';
	topic?: string | null;
	slowmodeSeconds?: number | null;
}
interface DiscordRoleInfo {
	id: string;
	name: string;
	position: number;
	memberCount: number | null;
	managed: boolean;
}
interface DiscordCapabilityInfo {
	id: string;
	labelJa: string;
	klass: 'bot' | 'oauth2' | 'approval' | 'impossible';
	available: boolean;
	reasonJa: string;
}
interface DiscordOverviewInfo {
	guildId: string;
	botPermissions: Array<string>;
	capabilities: Array<DiscordCapabilityInfo>;
	roles: Array<DiscordRoleInfo>;
	emojis: Array<{id: string; name: string; animated: boolean}>;
	events: Array<{id: string; name: string; startsAt: string | null; channelId: string | null}>;
	webhooks: Array<{id: string; name: string; channelId: string | null}>;
	webhooksError: string | null;
	invites: Array<{code: string; channelId: string | null; uses: number | null; expiresAt: string | null}>;
	invitesError: string | null;
}
interface DiscordMemberInfo {
	id: string;
	displayName: string;
	nickname?: string | null;
	bot: boolean;
	roleIds?: Array<string>;
	isOwner?: boolean;
	timeoutUntil?: string | null;
	voiceChannelId: string | null;
	voiceChannelName: string | null;
	selfMute: boolean;
	selfDeaf: boolean;
	serverMute?: boolean;
}
interface DiscordMessageInfo {
	id: string;
	author: string;
	authorId?: string | null;
	own?: boolean;
	pinned?: boolean;
	content: string;
	createdAt: string;
}

interface FluxerStudioApi {
	getProfile(): Promise<{profile: StudioProfile} | StudioProfile>;
	saveProfile(profile: StudioProfile): Promise<SaveResult>;
	discordStatus(): Promise<{hasToken: boolean; decryptable: boolean; notificationsEnabled?: boolean}>;
	discordValidate(): Promise<DiscordActionResult<DiscordBotStateInfo & {guildNames: Array<string>}>>;
	setDiscordToken(token: string): Promise<{ok: boolean; error?: string}>;
	clearDiscordToken(): Promise<unknown>;
	discordInviteUrl(applicationId: string, preset?: string): Promise<{ok: boolean; url?: string; error?: string}>;
	classifyEndpoints(endpoints: unknown): Promise<Array<ClassifiedEndpoint>>;
	applyDawSharePreset(endpoint: unknown): Promise<{profile: StudioProfile}>;
	applyInputs(endpoints: unknown): Promise<{profile: StudioProfile}>;
	portableStatus(): Promise<{portable: boolean}>;
	discordConnect(): Promise<{connected: boolean; error?: string}>;
	discordDisconnect(): Promise<unknown>;
	discordLogin(): Promise<DiscordActionResult<DiscordBotStateInfo>>;
	discordState(): Promise<DiscordBotStateInfo>;
	discordGuilds(): Promise<DiscordActionResult<Array<DiscordGuildInfo>>>;
	discordChannels(guildId: string): Promise<DiscordActionResult<Array<DiscordChannelInfo>>>;
	discordMembers(guildId: string): Promise<DiscordActionResult<Array<DiscordMemberInfo>>>;
	discordJoinVoice(guildId: string, channelId: string): Promise<DiscordActionResult<DiscordBotStateInfo>>;
	discordLeaveVoice(): Promise<DiscordActionResult<DiscordBotStateInfo>>;
	discordSetSending(enabled: boolean): Promise<DiscordActionResult<DiscordBotStateInfo>>;
	discordSendMessage(channelId: string, content: string): Promise<DiscordActionResult<{messageId: string}>>;
	discordMessages(channelId: string, limit: number): Promise<DiscordActionResult<Array<DiscordMessageInfo>>>;
	discordOverview(guildId: string): Promise<DiscordActionResult<DiscordOverviewInfo>>;
	discordAction(action: string, payload: unknown): Promise<DiscordActionResult<Record<string, unknown>>>;
	discordSetReceiving(enabled: boolean): Promise<DiscordActionResult<DiscordBotStateInfo>>;
	scanVst3(folders: Array<string>): Promise<Array<FoundPlugin>>;
	updateActivity(activity: unknown): Promise<PowerPlan>;
	powerPlan(): Promise<PowerPlan>;
	clearBlacklist(): Promise<{profile: StudioProfile}>;
	engineStatus(): Promise<EngineStatus>;
	openEditor(slotId: string): Promise<{ok: boolean; error?: string}>;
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
	'DAWのオーディオ設定で使用中のオーディオIF（ASIO）を確認します。',
	'IFにループバックがある場合: IFのミキサー（TotalMix / Focusrite Control 等）で、DAW の出力ペア（通常 Out 1-2）をループバック入力へ送ります。',
	'ループバックが無い場合: 仮想ケーブル等のドライバは使いません。IFの出力ペアを空き入力ペアへケーブルで戻す（ハードウェア・ループバック）か、ループバック搭載IFの入力ペアを選んでください。',
	'この画面の「DAW出力共有」入力で、そのループバック入力のステレオペアを選びます。',
	'DAWの出力そのものを入力にできます: 「アプリ出力」でDAWアプリを選ぶ（プロセスループバック）か、「出力デバイスのループバック」でDAWの出力先デバイスを選んでください。',
	'ただしWASAPIループバックは共有モードのみで、排他ASIO中のDAWは聞こえません。無音警告が出たらIFループバック入力ペアへ切り替えてください。',
	'DAW Shareは通話マイクとは独立経路です。音声処理（内蔵インサート＋VST3チェーン）は直接入力（声）専用なので、DAW Shareにはゲート・EQ・コンプレッサー・リミッター・VST3・ノイズ処理・エコー除去・AGCは一切かかりません（ミキサーのプリアンプ・フェーダー・パン・ミュート・ソロ・ルーティング・センドのみ）。',
];

const DISCORD_SETUP_GUIDE_JA: ReadonlyArray<string> = [
	'Discord Developer Portal で New Application を作成します。',
	'Bot タブで Add Bot し、Reset Token でトークンを発行してコピーします。',
	'この画面にトークンを貼り付けます（暗号化してポータブルフォルダ内に保存され、平文では残りません）。',
	'Application ID を入力すると招待URLが生成されます。ブラウザで開いて、対象サーバーへBotを招待します（基本権限はチャンネル表示・メッセージ送信／履歴表示・接続・発言のみ。モデレーション／管理操作は招待プリセットで必要権限だけ追加。管理者権限は要求しません）。',
	'接続テストでトークンを検証するとBot情報と参加サーバーが読み取れ、招待URLは検証済みClient IDから生成できます（Application ID手入力も可）。サーバー／チャンネルIDの手入力は任意です。',
	'Bot操作は左下の「Discordモード」ボタンから専用画面へ遷移して行います。通知（メンション／Bot DM／ボイス参加）はDiscordモード外でも常時受け取れます。Botは常時オフライン表示（不可視・アクティビティなし、設定不可）で、オンラインはこのアプリ起動中のみです（ホスティングなし）。',
	'特権インテント（GuildMembers／GuildPresences／MessageContent）は要求しません。未許可で要求するとログイン自体が失敗するため、メンバー全件・プレゼンス・本文が取得できない機能は理由付きで無効化／注記されます。必要な場合はDeveloper PortalのBot設定で有効化してください。',
	'Botはフレンド一覧や自分のDM・グループDMは扱えません（1:1は同じサーバーのユーザーへのBot DMのみ）。自分のサーバー一覧（OAuth2 guilds）は必須ではなく将来の任意機能です。',
];

const STUDIO_SEEN_KEY = 'fluxer-studio-tab-seen';

// ---- Low-spec quality tiers (mirror fluxer_desktop/src/studio/QualityTier.ts) ----
// Renderer cannot import desktop studio modules, so the tier table and the
// detection thresholds are mirrored here; keep both in sync. Degradation
// only ever touches scene/video/meter values — audio and mixer settings
// are never changed by tier logic (audio continuity outranks visuals).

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
	high: {sceneWidth: 1920, sceneHeight: 1080, sceneFps: 60, videoBitrateKbps: 12000, meterFps: 30, pluginWarnAbove: 16},
	balanced: {sceneWidth: 1920, sceneHeight: 1080, sceneFps: 30, videoBitrateKbps: 6000, meterFps: 20, pluginWarnAbove: 12},
	low: {sceneWidth: 1280, sceneHeight: 720, sceneFps: 30, videoBitrateKbps: 2500, meterFps: 15, pluginWarnAbove: 8},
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

const SECTION_ACCENTS: Record<string, string> = {
	'studio-discord': 'purple',
	'studio-test': 'success',
	'studio-audio-share': 'info',
	'studio-screen-share': 'purple',
	'studio-mixer': 'primary',
	'studio-vst3': 'primary',
	'studio-scene': 'purple',
	'studio-low-spec': 'success',
};

function sectionAccent(props: {title: string; id?: string}): string {
	if (props.id != null && SECTION_ACCENTS[props.id] != null) return SECTION_ACCENTS[props.id] as string;
	if (/ルーティング|共有インプット|オーディオ共有/.test(props.title)) return 'info';
	if (/シーン|画質/.test(props.title)) return 'purple';
	if (/テスト|低スペック/.test(props.title)) return 'success';
	if (/音声・配信|トラック割当/.test(props.title)) return 'warning';
	return 'primary';
}

function Section(props: {title: string; id?: string; defaultOpen?: boolean; children: React.ReactNode}): React.ReactElement {
	return (
		<details id={props.id} className={styles.section} data-accent={sectionAccent(props)} open={props.defaultOpen ?? false}>
			<summary className={styles.sectionSummary}>
				<span className={styles.sectionTitle}>{props.title}</span>
			</summary>
			<div className={styles.sectionBody}>{props.children}</div>
		</details>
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

function capAvailable(overview: DiscordOverviewInfo | null, id: string): boolean {
	return overview?.capabilities.find((cap) => cap.id === id)?.available ?? false;
}
function capReason(overview: DiscordOverviewInfo | null, id: string): string {
	const cap = overview?.capabilities.find((entry) => entry.id === id);
	if (cap == null) return 'サーバーを選ぶと権限を確認できます。';
	return cap.available ? cap.labelJa : cap.reasonJa;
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


// ---- Built-in insert plugins (gate / EQ / compressor / limiter) ----
// Default inserts that need no VST3 scan, add zero latency and save their
// parameters in the shared profile (settings tab and mixer edit one profile).

type BuiltinKind = 'gate' | 'eq' | 'compressor' | 'limiter';

const BUILTIN_BADGES: Record<BuiltinKind, string> = {
	gate: '内蔵・ゲート',
	eq: '内蔵・EQ',
	compressor: '内蔵・コンプ',
	limiter: '内蔵・リミッター',
};

const BUILTIN_NAMES: Record<BuiltinKind, string> = {
	gate: '内蔵ゲート',
	eq: '内蔵EQ',
	compressor: '内蔵コンプレッサー',
	limiter: '内蔵リミッター',
};

function builtinDefaults(kind: BuiltinKind): Record<string, number | boolean> {
	if (kind === 'gate') {
		return {
			thresholdDb: -45,
			attackMs: 2,
			holdMs: 100,
			releaseMs: 150,
			rangeDb: -60,
		};
	}
	if (kind === 'eq') {
		// 3 sections; type 0 = HP, 1 = peaking, 2 = LP (any combination).
		// Defaults: HP (off, 80 Hz) -> peaking (on, 1000 Hz) -> LP (off, 18000 Hz).
		return {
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
		};
	}
	if (kind === 'compressor') {
		return {
			rms: false,
			thresholdDb: -18,
			ratio: 3,
			kneeDb: 6,
			attackMs: 10,
			releaseMs: 120,
			makeupDb: 0,
		};
	}
	// limiter
	return {
		ceilingDb: -1,
		thresholdDb: -3,
		releaseMs: 100,
		upwardThresholdDb: -24,
		upwardMaxBoostDb: 0,
		upwardAttackMs: 100,
		upwardReleaseMs: 300,
	};
}

function builtinNum(params: Record<string, number | boolean>, key: string, fallback: number): number {
	const value = params[key];
	return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function builtinBool(params: Record<string, number | boolean>, key: string, fallback: boolean): boolean {
	const value = params[key];
	return typeof value === 'boolean' ? value : fallback;
}

interface BuiltinGr {
	slotId: string;
	grDb: number;
	clip: boolean;
	/** Gate open state, when the engine reports it (gate slots). */
	gateOpen?: boolean;
	/** Upward-compression boost currently applied (limiter only, when reported). */
	upwardGainDb?: number;
}

/**
 * Gain-reduction meter; '—' until the engine reports builtinGr.
 * Upward gain, limiting GR and clip are always shown separately.
 */
function BuiltinGrMeter(props: {
	gr?: BuiltinGr;
	grLabel?: string;
	showUpwardGain?: boolean;
	showClip?: boolean;
	/** Full-scale GR magnitude in dB (gate range can exceed the 24 dB default). */
	grScaleDb?: number;
}): React.ReactElement {
	const grScaleDb = Math.max(1, props.grScaleDb ?? 24);
	const grLabel = props.grLabel ?? 'GR';
	if (props.gr == null) {
		return (
			<>
				{props.showUpwardGain && (
					<p className={styles.note} role="status">
						アップワードゲイン: —（エンジン未報告）
					</p>
				)}
				<p className={styles.note} role="status">
					{grLabel}: —（エンジン未報告）
				</p>
				{props.showClip && (
					<p className={styles.note} role="status">
						クリップ: —（エンジン未報告）
					</p>
				)}
			</>
		);
	}
	const pct = Math.max(0, Math.min(100, (Math.abs(props.gr.grDb) / grScaleDb) * 100));
	const upwardGainDb =
		typeof props.gr.upwardGainDb === 'number' && Number.isFinite(props.gr.upwardGainDb)
			? props.gr.upwardGainDb
			: null;
	const upwardPct = upwardGainDb == null ? 0 : Math.max(0, Math.min(100, (upwardGainDb / 18) * 100));
	return (
		<>
			{props.showUpwardGain &&
				(upwardGainDb == null ? (
					<p className={styles.note} role="status">
						アップワードゲイン: —（エンジン未報告）
					</p>
				) : (
					<div className={styles.row} role="status">
						<span>
							アップワードゲイン: {upwardGainDb >= 0 ? '+' : ''}
							{upwardGainDb.toFixed(1)} dB
						</span>
						<span
							className={styles.meterTrack}
							role="meter"
							aria-label={`アップワードゲイン ${upwardGainDb.toFixed(1)} dB`}
							aria-valuemin={0}
							aria-valuemax={18}
							aria-valuenow={Math.round(upwardGainDb)}
						>
							<span className={styles.upwardFill} style={{width: `${upwardPct}%`}} />
						</span>
					</div>
				))}
			<div className={styles.row} role="status">
				<span>
					{grLabel}: {props.gr.grDb.toFixed(1)} dB
				</span>
				<span
					className={styles.meterTrack}
					role="meter"
					aria-label={`${grLabel} ${props.gr.grDb.toFixed(1)} dB`}
						aria-valuemin={-grScaleDb}
					aria-valuemax={0}
					aria-valuenow={Math.round(props.gr.grDb)}
				>
					<span className={styles.grFill} style={{width: `${pct}%`}} />
				</span>
			</div>
			{props.showClip && (
				<p className={props.gr.clip ? styles.clipOn : styles.clipOff} role="status">
					クリップ: {props.gr.clip ? 'あり' : 'なし'}（アップワードゲイン・{grLabel}とは別の表示）
				</p>
			)}
		</>
	);
}

// RBJ Audio EQ Cookbook biquads (normalized a0 = 1). The response curve is
// computed from these same coefficients, never a separate approximation.
interface BiquadCoeffs {
	b0: number;
	b1: number;
	b2: number;
	a1: number;
	a2: number;
}

function rbjBiquad(
	type: 'highpass' | 'lowpass' | 'peaking',
	freqHz: number,
	q: number,
	gainDb: number,
	sampleRate: number,
): BiquadCoeffs {
	const freq = Math.min(Math.max(freqHz, 10), sampleRate * 0.49);
	const safeQ = Math.min(Math.max(q, 0.1), 18);
	const w = (2 * Math.PI * freq) / sampleRate;
	const cosW = Math.cos(w);
	const alpha = Math.sin(w) / (2 * safeQ);
	const a = Math.pow(10, gainDb / 40);
	let b0 = 1;
	let b1 = 0;
	let b2 = 0;
	let a0 = 1;
	let a1 = 0;
	let a2 = 0;
	if (type === 'highpass') {
		b0 = (1 + cosW) / 2;
		b1 = -(1 + cosW);
		b2 = (1 + cosW) / 2;
		a0 = 1 + alpha;
		a1 = -2 * cosW;
		a2 = 1 - alpha;
	} else if (type === 'lowpass') {
		b0 = (1 - cosW) / 2;
		b1 = 1 - cosW;
		b2 = (1 - cosW) / 2;
		a0 = 1 + alpha;
		a1 = -2 * cosW;
		a2 = 1 - alpha;
	} else if (type === 'peaking') {
		b0 = 1 + alpha * a;
		b1 = -2 * cosW;
		b2 = 1 - alpha * a;
		a0 = 1 + alpha / a;
		a1 = -2 * cosW;
		a2 = 1 - alpha / a;
	}
	return {b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0};
}

function biquadResponseDb(coeffs: BiquadCoeffs, freqHz: number, sampleRate: number): number {
	const w = (2 * Math.PI * freqHz) / sampleRate;
	const cos1 = Math.cos(w);
	const sin1 = Math.sin(w);
	const cos2 = Math.cos(2 * w);
	const sin2 = Math.sin(2 * w);
	const numRe = coeffs.b0 + coeffs.b1 * cos1 + coeffs.b2 * cos2;
	const numIm = -(coeffs.b1 * sin1 + coeffs.b2 * sin2);
	const denRe = 1 + coeffs.a1 * cos1 + coeffs.a2 * cos2;
	const denIm = -(coeffs.a1 * sin1 + coeffs.a2 * sin2);
	const magnitude = Math.sqrt((numRe * numRe + numIm * numIm) / Math.max(denRe * denRe + denIm * denIm, 1e-18));
	return 20 * Math.log10(Math.max(magnitude, 1e-9));
}

/** Combined EQ response curve (log frequency 20 Hz-20 kHz, dB grid). */
function BuiltinEqCurve(props: {
	params: Record<string, number | boolean>;
	sampleRate: number;
}): React.ReactElement {
	const params = props.params;
	const sampleRate = props.sampleRate > 0 ? props.sampleRate : 48000;
	const sections: Array<BiquadCoeffs> = [];
	const sectionDefaults = [
		{type: 0, enabled: false, freq: 80},
		{type: 1, enabled: true, freq: 1000},
		{type: 2, enabled: false, freq: 18000},
	] as const;
	for (let section = 1; section <= 3; section += 1) {
		const defaults = sectionDefaults[section - 1] as (typeof sectionDefaults)[number];
		if (!builtinBool(params, `section${section}Enabled`, defaults.enabled)) continue;
		const typeRaw = Math.round(builtinNum(params, `section${section}Type`, defaults.type));
		const type = typeRaw === 0 || typeRaw === 1 || typeRaw === 2 ? typeRaw : defaults.type;
		const freq = builtinNum(params, `section${section}Freq`, defaults.freq);
		const q = builtinNum(params, `section${section}Q`, 0.707);
		const gainDb = type === 1 ? builtinNum(params, `section${section}GainDb`, 0) : 0;
		const stages = type !== 1 && builtinNum(params, `section${section}Slope`, 12) >= 24 ? 2 : 1;
		const rbjType = type === 0 ? 'highpass' : type === 2 ? 'lowpass' : 'peaking';
		for (let stage = 0; stage < stages; stage += 1) {
			sections.push(rbjBiquad(rbjType, freq, q, gainDb, sampleRate));
		}
	}
	const trimDb = builtinNum(params, 'outputTrimDb', 0);
	const width = 640;
	const height = 220;
	const left = 44;
	const right = 12;
	const top = 10;
	const bottom = 26;
	const dbMax = 30;
	const xFor = (freq: number) =>
		left + ((Math.log10(freq) - Math.log10(20)) / (Math.log10(20000) - Math.log10(20))) * (width - left - right);
	const yFor = (db: number) =>
		top + ((dbMax - Math.max(-dbMax, Math.min(dbMax, db))) / (2 * dbMax)) * (height - top - bottom);
	const points: Array<string> = [];
	for (let i = 0; i <= 160; i += 1) {
		const freq = 20 * Math.pow(1000, i / 160);
		let db = trimDb;
		for (const section of sections) db += biquadResponseDb(section, freq, sampleRate);
		points.push(`${xFor(freq).toFixed(1)},${yFor(db).toFixed(1)}`);
	}
	const freqGrid = [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000];
	const dbGrid = [-24, -12, 0, 12, 24];
	return (
		<svg
			className={styles.eqCurve}
			viewBox={`0 0 ${width} ${height}`}
			role="img"
			aria-label={`内蔵EQ 周波数応答カーブ（出力トリム ${trimDb.toFixed(1)} dB）`}
		>
			{dbGrid.map((db) => (
				<g key={`db-${db}`}>
					<line
						x1={left}
						x2={width - right}
						y1={yFor(db)}
						y2={yFor(db)}
						stroke="currentColor"
						strokeOpacity={db === 0 ? 0.55 : 0.18}
					/>
					<text x={left - 6} y={yFor(db) + 4} textAnchor="end" fontSize="11" fill="currentColor">
						{db > 0 ? `+${db}` : db}
					</text>
				</g>
			))}
			{freqGrid.map((freq) => (
				<g key={`hz-${freq}`}>
					<line
						x1={xFor(freq)}
						x2={xFor(freq)}
						y1={top}
						y2={height - bottom}
						stroke="currentColor"
						strokeOpacity={0.12}
					/>
					<text x={xFor(freq)} y={height - 8} textAnchor="middle" fontSize="11" fill="currentColor">
						{freq >= 1000 ? `${freq / 1000}k` : freq}
					</text>
				</g>
			))}
			<polyline
				points={points.join(' ')}
				fill="none"
				strokeWidth="2"
				style={{stroke: 'var(--accent-info)'}}
			/>
		</svg>
	);
}

/** Inline editor for one built-in slot; writes via the shared update() path. */
function BuiltinEditor(props: {
	kind: BuiltinKind;
	params: Record<string, number | boolean>;
	sampleRate: number;
	gr?: BuiltinGr;
	bypassed?: boolean;
	onParam: (key: string, value: number | boolean) => void;
}): React.ReactElement {
	const params = props.params;
	const num = (key: string, fallback: number) => builtinNum(params, key, fallback);
	const bool = (key: string, fallback: boolean) => builtinBool(params, key, fallback);
	const set = props.onParam;
	if (props.kind === 'eq') {
		const sectionDefaults = [
			{type: 0, enabled: false, freq: 80},
			{type: 1, enabled: true, freq: 1000},
			{type: 2, enabled: false, freq: 18000},
		] as const;
		return (
			<div className={styles.builtinEditor}>
				<BuiltinEqCurve params={params} sampleRate={props.sampleRate} />
				{[1, 2, 3].map((section) => {
					const defaults = sectionDefaults[section - 1] as (typeof sectionDefaults)[number];
					const typeRaw = Math.round(num(`section${section}Type`, defaults.type));
					const type = typeRaw === 0 || typeRaw === 1 || typeRaw === 2 ? typeRaw : defaults.type;
					const enabled = bool(`section${section}Enabled`, defaults.enabled);
					return (
						<div key={section} className={styles.builtinSection}>
							<div className={styles.row}>
								<Check
									label={`セクション${section} 有効`}
									checked={enabled}
									onChange={(v) => set(`section${section}Enabled`, v)}
								/>
								<label className={styles.label}>
									{`セクション${section} タイプ`}
									<select
										className={styles.select}
										value={type}
										disabled={!enabled}
										onChange={(e) => set(`section${section}Type`, Number(e.target.value))}
									>
										<option value={0}>HP（ハイパス）</option>
										<option value={1}>ピーキング</option>
										<option value={2}>LP（ローパス）</option>
									</select>
								</label>
							</div>
							<NumField
								label={`セクション${section} 周波数 Hz`}
								value={num(`section${section}Freq`, defaults.freq)}
								min={20}
								max={20000}
								step={10}
								disabled={!enabled}
								onChange={(v) => set(`section${section}Freq`, v)}
							/>
							{type === 1 && (
								<RangeField
									label={`セクション${section} ゲイン dB`}
									value={num(`section${section}GainDb`, 0)}
									min={-15}
									max={15}
									step={0.1}
									valueLabel={`${num(`section${section}GainDb`, 0).toFixed(1)} dB`}
									disabled={!enabled}
									onChange={(v) => set(`section${section}GainDb`, v)}
								/>
							)}
							<RangeField
								label={`セクション${section} Q`}
								value={num(`section${section}Q`, 0.707)}
								min={0.3}
								max={10}
								step={0.01}
								valueLabel={num(`section${section}Q`, 0.707).toFixed(2)}
								disabled={!enabled}
								onChange={(v) => set(`section${section}Q`, v)}
							/>
							{type !== 1 && (
								<label className={styles.label}>
									{`セクション${section} 傾斜 dB/oct`}
									<select
										className={styles.select}
										value={num(`section${section}Slope`, 12) >= 24 ? 24 : 12}
										disabled={!enabled}
										onChange={(e) => set(`section${section}Slope`, Number(e.target.value))}
									>
										<option value={12}>12</option>
										<option value={24}>24</option>
									</select>
								</label>
							)}
						</div>
					);
				})}
				<RangeField
					label="出力トリム dB"
					value={num('outputTrimDb', 0)}
					min={-12}
					max={12}
					step={0.1}
					valueLabel={`${num('outputTrimDb', 0).toFixed(1)} dB`}
					onChange={(v) => set('outputTrimDb', v)}
				/>
			</div>
		);
	}
	if (props.kind === 'gate') {
		const rangeDb = num('rangeDb', -60);
		// Open/GR come from the engine builtinGr report: grDb is the current
		// gate gain (0 dB = open, rangeDb = closed). Prefer an explicit
		// gateOpen flag when reported; otherwise derive from grDb.
		const gateState =
			props.bypassed === true
				? 'バイパス中'
				: props.gr == null
					? '開閉: —（エンジン未報告）'
					: props.gr.gateOpen != null
						? props.gr.gateOpen
							? '開'
							: '閉'
						: props.gr.grDb > -0.5
							? '開'
							: props.gr.grDb <= rangeDb + 0.5
								? '閉'
								: '開閉中';
		return (
			<div className={styles.builtinEditor}>
				<Note>
					内蔵ゲートは直接入力（声）専用チェーンのインサートです（DAW共有／アプリ音声／バス／マスターにはかかりません）。チェーン内の任意の位置に置け、複数段も使えます。しきい値はこの段の入力レベル基準です（フェーダーや出力プリアンプの影響を受けません）。
				</Note>
				<p className={styles.note} role="status">
					ゲート状態: {gateState}
					{props.gr != null && props.bypassed !== true ? `（GR ${props.gr.grDb.toFixed(1)} dB）` : ''}
				</p>
				<RangeField label="しきい値 dB" value={num('thresholdDb', -45)} min={-90} max={0} step={0.5} valueLabel={`${num('thresholdDb', -45).toFixed(1)} dB`} onChange={(v) => set('thresholdDb', v)} />
				<NumField label="アタック ms" value={num('attackMs', 2)} min={0.1} max={500} step={0.1} onChange={(v) => set('attackMs', v)} />
				<NumField label="ホールド ms" value={num('holdMs', 100)} min={0} max={2000} step={10} onChange={(v) => set('holdMs', v)} />
				<NumField label="リリース ms" value={num('releaseMs', 150)} min={1} max={2000} step={10} onChange={(v) => set('releaseMs', v)} />
				<RangeField label="レンジ dB（閉じた時の減衰量）" value={rangeDb} min={-90} max={0} step={1} valueLabel={`${rangeDb.toFixed(0)} dB`} onChange={(v) => set('rangeDb', v)} />
				<BuiltinGrMeter gr={props.gr} grLabel="ゲートGR" grScaleDb={Math.max(24, Math.abs(rangeDb))} />
			</div>
		);
	}
	if (props.kind === 'compressor') {
		return (
			<div className={styles.builtinEditor}>
				<label className={styles.label}>
					検出方式
					<select
						className={styles.select}
						value={bool('rms', false) ? 'rms' : 'peak'}
						onChange={(e) => set('rms', e.target.value === 'rms')}
					>
						<option value="peak">ピーク</option>
						<option value="rms">RMS</option>
					</select>
				</label>
				<RangeField label="アタック ms" value={num('attackMs', 10)} min={0.1} max={300} step={0.1} valueLabel={`${num('attackMs', 10).toFixed(1)} ms`} onChange={(v) => set('attackMs', v)} />
				<RangeField label="リリース ms" value={num('releaseMs', 120)} min={10} max={1000} step={5} valueLabel={`${Math.round(num('releaseMs', 120))} ms`} onChange={(v) => set('releaseMs', v)} />
				<RangeField label="しきい値 dB" value={num('thresholdDb', -18)} min={-60} max={0} step={0.5} valueLabel={`${num('thresholdDb', -18).toFixed(1)} dB`} onChange={(v) => set('thresholdDb', v)} />
				<RangeField label="レシオ" value={num('ratio', 3)} min={1} max={20} step={0.1} valueLabel={`${num('ratio', 3).toFixed(1)}:1`} onChange={(v) => set('ratio', v)} />
				<RangeField label="ニー dB" value={num('kneeDb', 6)} min={0} max={24} step={0.5} valueLabel={`${num('kneeDb', 6).toFixed(1)} dB`} onChange={(v) => set('kneeDb', v)} />
				<RangeField label="メイクアップ dB" value={num('makeupDb', 0)} min={-12} max={24} step={0.5} valueLabel={`${num('makeupDb', 0).toFixed(1)} dB`} onChange={(v) => set('makeupDb', v)} />
				<BuiltinGrMeter gr={props.gr} />
			</div>
		);
	}
	return (
		<div className={styles.builtinEditor}>
			<Note>
				アップワード圧縮: アップワードしきい値より小さい音だけを持ち上げ、ピーク（最大音量）は上げません。シーリングを超える部分はリミッターが抑えます。
			</Note>
			<RangeField label="シーリング dBFS" value={num('ceilingDb', -1)} min={-12} max={0} step={0.1} valueLabel={`${num('ceilingDb', -1).toFixed(1)} dBFS`} onChange={(v) => set('ceilingDb', v)} />
			<RangeField label="リミッターしきい値 dB" value={num('thresholdDb', -3)} min={-24} max={0} step={0.1} valueLabel={`${num('thresholdDb', -3).toFixed(1)} dB`} onChange={(v) => set('thresholdDb', v)} />
			<RangeField label="リミッターリリース ms" value={num('releaseMs', 100)} min={10} max={1000} step={5} valueLabel={`${Math.round(num('releaseMs', 100))} ms`} onChange={(v) => set('releaseMs', v)} />
			<RangeField label="アップワードしきい値 dB" value={num('upwardThresholdDb', -24)} min={-60} max={0} step={0.5} valueLabel={`${num('upwardThresholdDb', -24).toFixed(1)} dB`} onChange={(v) => set('upwardThresholdDb', v)} />
			<RangeField label="最大ブースト dB" value={num('upwardMaxBoostDb', 0)} min={0} max={18} step={0.5} valueLabel={`${num('upwardMaxBoostDb', 0).toFixed(1)} dB（0〜18 dB）`} onChange={(v) => set('upwardMaxBoostDb', v)} />
			<Note>最大ブースト 0 dB = 通常の保護用リミッター（持ち上げなし）。</Note>
			<RangeField label="アップワードアタック ms" value={num('upwardAttackMs', 100)} min={1} max={1000} step={1} valueLabel={`${Math.round(num('upwardAttackMs', 100))} ms`} onChange={(v) => set('upwardAttackMs', v)} />
			<RangeField label="アップワードリリース ms" value={num('upwardReleaseMs', 300)} min={10} max={2000} step={5} valueLabel={`${Math.round(num('upwardReleaseMs', 300))} ms`} onChange={(v) => set('upwardReleaseMs', v)} />
			<Note>
				持ち上げ量には最大ブーストの上限があるため、無音やノイズフロアが際限なく大きくなることはありません（上限までは持ち上がる場合があります）。
			</Note>
			<BuiltinGrMeter gr={props.gr} grLabel="リミットGR" showUpwardGain showClip />
		</div>
	);
}

type SectionMessage = {text: string; ok: boolean};

export default function StudioTab(): React.ReactElement {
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
	const [dragSlotIndex, setDragSlotIndex] = useState<number | null>(null);
	const [dropSlotIndex, setDropSlotIndex] = useState<number | null>(null);
	// Scenes
	const [newSceneName, setNewSceneName] = useState('');
	// Capture sharing (画面/ウィンドウ/アプリ/カメラ/範囲/シーン) + audio share
	const [captureTab, setCaptureTab] = useState<'screen' | 'window' | 'app' | 'camera' | 'region' | 'scene'>('screen');
	const [captureSources, setCaptureSources] = useState<Array<{id: string; name: string; thumbnailDataUrl?: string; nativeWidth?: number; nativeHeight?: number; isOwnWindow?: boolean}>>([]);
	const [captureCameras, setCaptureCameras] = useState<Array<{deviceId: string; label: string}>>([]);
	const [captureSelected, setCaptureSelected] = useState<string>('');
	const [captureStatus, setCaptureStatus] = useState('未取得');
	const [captureBusy, setCaptureBusy] = useState(false);
	const refreshCaptureSources = useCallback(async () => {
		setCaptureBusy(true);
		try {
			const {loadScreenShareDesktopSources} = await import('@app/features/voice/components/modals/screen_share_picker_modal/DesktopSourceLoader');
			const sources = await loadScreenShareDesktopSources({force: true});
			setCaptureSources(sources);
			const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
			setCaptureCameras(devices.filter((d) => d.kind === 'videoinput').map((d, i) => ({deviceId: d.deviceId, label: d.label || `カメラ ${i + 1}`})));
			setCaptureStatus(`画面 ${sources.filter((s) => s.id.startsWith('screen:')).length} / ウィンドウ ${sources.filter((s) => s.id.startsWith('window:')).length}`);
		} catch (error) {
			setCaptureStatus(`取得失敗: ${error instanceof Error ? error.message : String(error)}`);
		} finally { setCaptureBusy(false); }
	}, []);
	useEffect(() => { void refreshCaptureSources(); }, [refreshCaptureSources]);
	const startCaptureShare = useCallback(async () => {
		setCaptureBusy(true);
		try {
			const flow = await import('@app/features/voice/utils/ScreenShareStartFlow');
			let ok = false;
			if (captureTab === 'camera') {
				if (!captureSelected) { setCaptureStatus('カメラを選択してください'); return; }
				ok = await flow.startConfiguredDeviceScreenShare(captureSelected);
			} else {
				const source = captureSources.find((s) => s.id === captureSelected);
				if (!source) { setCaptureStatus('取り込み元を選択してください'); return; }
				ok = await flow.startConfiguredDisplayScreenShare(source.id, {
					sourceDimensions: source.nativeWidth && source.nativeHeight ? {width: source.nativeWidth, height: source.nativeHeight} : undefined,
					preferredDisplaySurface: source.id.startsWith('window:') ? 'window' : 'monitor',
					isOwnWindow: source.isOwnWindow === true,
				});
			}
			setCaptureStatus(ok ? '● 共有中' : '開始できませんでした（通話接続中か確認）');
		} catch (error) {
			setCaptureStatus(`開始失敗: ${error instanceof Error ? error.message : String(error)}`);
		} finally { setCaptureBusy(false); }
	}, [captureTab, captureSelected, captureSources]);
	const stopCaptureShare = useCallback(async () => {
		const {stopActiveScreenShare} = await import('@app/features/voice/components/ActiveScreenShareMenu');
		await stopActiveScreenShare().catch(() => undefined);
		setCaptureStatus('停止');
	}, []);
	// Call test panel
	const [activity, setActivity] = useState({inCall: false, liveSharing: false, discordSending: false});
	const [powerText, setPowerText] = useState('');
	// Discord (token is write-only: never read back into the UI)
	const [token, setToken] = useState('');
	const [tokenStatus, setTokenStatus] = useState<{text: string; ok: boolean} | null>(null);
	const [appId, setAppId] = useState('');
	const [guildId, setGuildId] = useState('');
	const [channelId, setChannelId] = useState('');
	const [inviteUrl, setInviteUrl] = useState('');
	const [discordConn, setDiscordConn] = useState('未接続／未確認');
	// Discord Bot actions (guild/channel/member lists are read-only;
	// join/send/message run only on explicit clicks with confirmation)
	const [discordBot, setDiscordBot] = useState<DiscordBotStateInfo | null>(null);
	const [discordGuilds, setDiscordGuilds] = useState<Array<DiscordGuildInfo>>([]);
	const [discordChannels, setDiscordChannels] = useState<Array<DiscordChannelInfo>>([]);
	const [discordMembers, setDiscordMembers] = useState<Array<DiscordMemberInfo>>([]);
	const [discordSelGuild, setDiscordSelGuild] = useState('');
	const [discordSelVoice, setDiscordSelVoice] = useState('');
	const [discordSelText, setDiscordSelText] = useState('');
	const [discordDraft, setDiscordDraft] = useState('');
	const [discordHistory, setDiscordHistory] = useState<Array<DiscordMessageInfo>>([]);
	const [discordOverview, setDiscordOverview] = useState<DiscordOverviewInfo | null>(null);
	const [discordSelMember, setDiscordSelMember] = useState('');
	const [discordSelRole, setDiscordSelRole] = useState('');
	const [discordSelMessage, setDiscordSelMessage] = useState('');
	const [discordManualUserId, setDiscordManualUserId] = useState('');
	const [discordDmDraft, setDiscordDmDraft] = useState('');
	const [discordNewChannelName, setDiscordNewChannelName] = useState('');
	const [discordNewChannelKind, setDiscordNewChannelKind] = useState<'text' | 'voice'>('text');
	const [discordThreadName, setDiscordThreadName] = useState('');
	const [discordTimeoutMinutes, setDiscordTimeoutMinutes] = useState(10);
	const [discordSlowmode, setDiscordSlowmode] = useState(0);
	const [discordInvitePreset, setDiscordInvitePreset] = useState('basic');
	const [discordActionOutput, setDiscordActionOutput] = useState('');
	const [dirty, setDirty] = useState(false);
	const [savedText, setSavedText] = useState('');
	const [peaks, setPeaks] = useState<{voice: number; left: number; right: number} | null>(null);
	const [machineNotice, setMachineNotice] = useState<string | null>(null);
	const [effectiveTier, setEffectiveTier] = useState<QualityTierName | null>(null);
	const [loadSample, setLoadSample] = useState<MachineLoad | null>(null);
	const detectStartedRef = useRef(false);
	const loadCountersRef = useRef({hot: 0, clear: 0});
	const effectiveTierRef = useRef<QualityTierName | null>(null);
	const profileRef = useRef<StudioProfile | null>(null);
	const versionRef = useRef(0);
	const autosaveTimer = useRef<number | null>(null);
	const saveRef = useRef<((section: string, override?: StudioProfile) => Promise<SaveResult | null>) | null>(null);

	const setMsg = useCallback((section: string, text: string, ok = true) => {
		setMessages((prev) => ({...prev, [section]: {text, ok}}));
	}, []);

	// Discord Bot action runner: destructive actions confirm with the
	// target named; the adapter re-checks permission + hierarchy.
	const runDiscordAction = useCallback(
		async (
			action: string,
			payload: Record<string, unknown>,
			confirmText: string | null,
			successText: string,
		): Promise<void> => {
			const api = getStudioApi();
			if (api == null) return;
			if (confirmText != null && !window.confirm(confirmText)) return;
			const result = await api.discordAction(action, payload);
			if (result.ok) {
				setMsg('discord', successText);
				const url = result.data?.url;
				setDiscordActionOutput(typeof url === 'string' ? url : '');
				if (typeof payload.guildId === 'string') {
					const [channels, members, overview] = await Promise.all([
						api.discordChannels(payload.guildId),
						api.discordMembers(payload.guildId),
						api.discordOverview(payload.guildId),
					]);
					if (channels.ok) setDiscordChannels(channels.data ?? []);
					if (members.ok) setDiscordMembers(members.data ?? []);
					if (overview.ok) setDiscordOverview(overview.data ?? null);
				}
			} else {
				setMsg('discord', result.error ?? 'Botアクションに失敗しました。', false);
			}
		},
		[setMsg],
	);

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

	// Monitor mode while studio settings are open: capture+meters run
	// outside a call so input/routing changes show on meters (no publish).
	useEffect(() => {
		if (!api) return;
		void api.updateActivity({studioUiVisible: true, source: 'settings'}).catch(() => undefined);
		return () => { void api.updateActivity({studioUiVisible: false, source: 'settings'}).catch(() => undefined); };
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
			setEngineError(false);
		} catch {
			setEngineError(true);
		}
	}, [api]);

	const refreshTokenStatus = useCallback(async () => {
		if (!api) return;
		const s = await api.discordStatus();
		setTokenStatus({
			text: s.hasToken
				? `トークン保存済み（このPCで復号可能: ${s.decryptable ? 'はい' : 'いいえ。再入力してください'}）`
				: 'トークン未保存',
			ok: s.hasToken && s.decryptable,
		});
	}, [api]);

	useEffect(() => {
		if (!api) return;
		let cancelled = false;
		void (async () => {
			try {
				const status = await api.portableStatus();
				if (!cancelled) {
					setPortableText(
						status.portable
							? 'ポータブルモード: 設定と暗号化トークンはポータブルフォルダ内に保存されます。'
							: '通常モードで動作中です。',
					);
				}
				const loaded = await api.getProfile();
				const loadedProfile = ('profile' in loaded ? loaded.profile : loaded) as StudioProfile;
				if (cancelled) return;
				setProfile(loadedProfile);
				profileRef.current = loadedProfile;
				setAppId(loadedProfile.discord.applicationId ?? '');
				setGuildId(loadedProfile.discord.guildId ?? '');
				setChannelId(loadedProfile.discord.voiceChannelId ?? '');
				await refreshTokenStatus();
				const plan = await api.powerPlan().catch(() => null);
				if (plan && !cancelled) setPowerText(powerPlanText(plan));
			} catch (error) {
				if (!cancelled) setLoadError(`プロファイル読み込みに失敗しました: ${String(error)}`);
			}
		})();
		void refreshEngine();
		const timer = window.setInterval(() => void refreshEngine(), 1000);
		return () => {
			cancelled = true;
			window.clearInterval(timer);
		};
	}, [api, refreshEngine, refreshTokenStatus]);

	const saveProfileNow = useCallback(
		async (section: string, override?: StudioProfile): Promise<SaveResult | null> => {
			if (!api) return null;
			const target = override ?? profileRef.current ?? profile;
			if (!target) return null;
			const versionAtSave = versionRef.current;
			try {
				const result = await api.saveProfile(target);
				if (versionRef.current === versionAtSave) {
					setProfile(result.profile);
									profileRef.current = result.profile;
									setDirty(false); dirtyRef.current = false;
					profileRef.current = result.profile;
					setDirty(false); dirtyRef.current = false;
					setSavedText(`保存・反映しました（${new Date().toLocaleTimeString()}）`);
				} else {
					// Edited while saving: keep local edits and save again.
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

	// ---- Low-spec quality tier (detection, apply, auto degrade) ----
	// Applying a tier writes only sceneWidth/Height/Fps, videoBitrateKbps
	// and meterFps plus currentTierReason. Audio/mixer settings are never
	// touched here.
	const applyEffectiveTier = useCallback(
		(tier: QualityTierName, reason: string, extra?: (settings: StudioSettings) => void) => {
			effectiveTierRef.current = tier;
			setEffectiveTier(tier);
			update((draft) => {
				const table = TIER_TABLE[tier];
				draft.settings.sceneWidth = table.sceneWidth;
				draft.settings.sceneHeight = table.sceneHeight;
				draft.settings.sceneFps = table.sceneFps;
				draft.settings.videoBitrateKbps = table.videoBitrateKbps;
				draft.settings.meterFps = table.meterFps;
				draft.settings.currentTierReason = reason;
				extra?.(draft.settings);
			});
		},
		[update],
	);

	const applyRequestedTier = useCallback(
		(
			requested: QualityTierName,
			reason: string,
			hwEncoder: boolean | undefined,
			extra?: (settings: StudioSettings) => void,
		) => {
			const capped = capTierForSoftware(requested, hwEncoder);
			const fullReason =
				capped !== requested
					? `${reason}（HWエンコード無効・ソフトウェアのため「${TIER_LABELS[requested]}」から1段下げて適用）`
					: reason;
			applyEffectiveTier(capped, fullReason, extra);
		},
		[applyEffectiveTier],
	);

	const detectMachine = useCallback(
		async (initial: boolean): Promise<void> => {
			if (!api) return;
			try {
				const info = await api.machineInfo();
				if (!info || !(info.cores > 0) || !(info.totalRamGB > 0)) {
					throw new Error('検出結果が不正です');
				}
				const selection = profileRef.current?.settings.qualityTier ?? 'auto';
				update((draft) => {
					draft.settings.detectedCores = info.cores;
					draft.settings.detectedRamGB = info.totalRamGB;
					draft.settings.detectedGpu = info.gpuName;
					draft.settings.detectedHwEncoder = info.hwEncoder;
					draft.settings.machineDetected = true;
				});
				const base = baseTierForMachine(info.cores, info.totalRamGB, info.gpuName, info.hwEncoder);
				if (initial || selection === 'auto') {
					applyRequestedTier(
						selection === 'auto' ? base : selection,
						initial
							? `初回検出: ${info.cores}コア / RAM ${info.totalRamGB}GB から初期ティアを設定`
							: `再検出: ${info.cores}コア / RAM ${info.totalRamGB}GB から自動ティアを設定`,
						info.hwEncoder,
					);
				} else {
					const eff = capTierForSoftware(selection, info.hwEncoder);
					effectiveTierRef.current = eff;
					setEffectiveTier(eff);
				}
				setMachineNotice(
					`このPCを検出しました: ${info.cpuModel}（${info.cores}コア） / RAM ${info.totalRamGB}GB / GPU ${info.gpuName} / HWエンコード ${
						info.hwEncoder ? '有効' : '無効（ソフトウェア）'
					}。${initial ? '初期品質ティアを自動設定しました。変更はこのセクションでできます。' : ''}`,
				);
				setMsg('low-spec', 'マシン検出を保存しました。');
			} catch (error) {
				setMsg('low-spec', `マシン検出に失敗しました: ${String(error)}。ティアは手動で選べます。`, false);
			}
		},
		[api, applyRequestedTier, setMsg, update],
	);
	const detectMachineRef = useRef(detectMachine);
	detectMachineRef.current = detectMachine;

	// First load: detect once and set the initial tier; afterwards just
	// restore the effective-tier display from persisted settings.
	useEffect(() => {
		if (!profile || detectStartedRef.current) return;
		detectStartedRef.current = true;
		const s = profile.settings;
		if (s.machineDetected) {
			const selection = s.qualityTier ?? 'auto';
			const requested =
				selection === 'auto'
					? baseTierForMachine(s.detectedCores ?? 0, s.detectedRamGB ?? 0, s.detectedGpu ?? '', s.detectedHwEncoder ?? false)
					: selection;
			const eff = capTierForSoftware(requested, s.detectedHwEncoder);
			effectiveTierRef.current = eff;
			setEffectiveTier(eff);
		} else {
			void detectMachineRef.current(true);
		}
	}, [profile]);

	// Auto degrade/recover under sustained load (auto + unlocked only).
	const pollMachineLoad = useCallback(async (): Promise<void> => {
		if (!api) return;
		const load = await api.machineLoad().catch(() => null);
		if (!load) return;
		setLoadSample(load);
		const s = profileRef.current?.settings;
		if (!s || (s.qualityTier ?? 'auto') !== 'auto' || s.qualityTierLocked) return;
		const current = effectiveTierRef.current;
		if (!current) return;
		const counters = loadCountersRef.current;
		const hot = load.cpuPercent >= 85 || load.memoryPressure01 >= 0.85;
		if (hot) {
			counters.clear = 0;
			counters.hot += 1;
			if (counters.hot >= 3) {
				counters.hot = 0;
				const lower = stepTier(current, -1);
				if (lower !== current) {
					applyEffectiveTier(
						lower,
						`自動降格: CPU ${load.cpuPercent}% / メモリ圧迫 ${Math.round(load.memoryPressure01 * 100)}% が続いたため「${TIER_LABELS[current]}」→「${TIER_LABELS[lower]}」（映像・メーターのみ、音声は不変）`,
					);
				}
			}
		} else if (load.cpuPercent < 60 && load.memoryPressure01 < 0.7) {
			counters.hot = 0;
			counters.clear += 1;
			if (counters.clear >= 10) {
				counters.clear = 0;
				const ceiling = capTierForSoftware(
					baseTierForMachine(s.detectedCores ?? 0, s.detectedRamGB ?? 0, s.detectedGpu ?? '', s.detectedHwEncoder ?? false),
					s.detectedHwEncoder,
				);
				const higher = stepTier(current, 1);
				if (TIER_ORDER.indexOf(current) < TIER_ORDER.indexOf(ceiling) && higher !== current) {
					applyEffectiveTier(
						higher,
						`自動回復: 負荷が下がったため「${TIER_LABELS[current]}」→「${TIER_LABELS[higher]}」`,
					);
				}
			}
		} else {
			// Moderate load: hold tier, reset streaks (AutoTierController).
			counters.hot = 0;
			counters.clear = 0;
		}
	}, [api, applyEffectiveTier]);
	const pollMachineLoadRef = useRef(pollMachineLoad);
	pollMachineLoadRef.current = pollMachineLoad;

	const autoDegradeActive =
		profile != null &&
		(profile.settings.qualityTier ?? 'auto') === 'auto' &&
		!profile.settings.qualityTierLocked &&
		profile.settings.machineDetected === true;
	useEffect(() => {
		if (!autoDegradeActive) return;
		loadCountersRef.current = {hot: 0, clear: 0};
		const timer = window.setInterval(() => void pollMachineLoadRef.current(), 5000);
		return () => window.clearInterval(timer);
	}, [autoDegradeActive]);

	const dismissGuide = useCallback(() => {
		setShowGuide(false);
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
					<h2 className={styles.sectionTitle}>スタジオ</h2>
					<p className={styles.err}>
						エラー: スタジオ用ブリッジ（preload）が読み込めていません。デスクトップ版で開くか、再起動しても直らない場合はこの表示を報告してください。
					</p>
				</div>
			</SettingsTabContainer>
		);
	}
	if (loadError) {
		return (
			<SettingsTabContainer data-flx="user.studio-tab.settings-tab-container">
				<div className={styles.root}>
					<h2 className={styles.sectionTitle}>スタジオ</h2>
					<p className={styles.err}>{loadError}</p>
				</div>
			</SettingsTabContainer>
		);
	}
	if (!profile) {
		return (
			<SettingsTabContainer data-flx="user.studio-tab.settings-tab-container">
				<div className={styles.root}>
					<h2 className={styles.sectionTitle}>スタジオ</h2>
					<Note>読み込み中…</Note>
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
					: `音声エンジン: 停止中（${engine.stopReason ?? '通話・共有・Discord送信で自動起動、通話外はCPU/メモリを占有しません'}）${
							engine.activeSources != null && engine.activeSources.length > 0
								? ` / 起動要因: ${engine.activeSources.join(', ')}`
								: ''
						}`;
	const engineIsError = engineError || (engine != null && !engine.binaryPath) || (engine?.lastError != null && !engine.ready);
	const latencyText = engine?.latency
		? `直接入力（声）専用インサート合計レイテンシ: ${engine.latency.totalMs.toFixed(2)}ms（${engine.latency.totalSamples} samples、内蔵ゲート／EQ／コンプレッサー／リミッターは0ms）${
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
					text: '✗ モノラル化の疑い: L/Rが同レベルです。入力デバイスのステレオ設定・チャンネルペア・送信設定を確認してください。',
					ok: false,
				});
			} else if (!heard) {
				lines.push({
					text: '✗ トーンを検出できませんでした。スピーカー再生を拾える入力（マイク／IFループバック）を選んでください。ASIO出力DAWの無音盲点にも注意。',
					ok: false,
				});
			} else {
				lines.push({
					text: `△ 判定保留: 分離が不十分です（L ${leftSeparation.toFixed(1)} dB / R ${rightSeparation.toFixed(1)} dB）。音量・入力ペアを確認して再実行してください。`,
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
			const plan = await api.updateActivity({...next, studioUiVisible: true, source: 'test'});
			setPowerText(powerPlanText(plan));
		} catch (error) {
			setPowerText(`電源プラン取得失敗: ${String(error)}`);
		}
	};

	const saveSettings = async (): Promise<void> => {
		const next = structuredClone(profile);
		next.voiceFx.bypassed = next.settings.voiceFxBypassed;
		next.voiceFx.dryWet = next.settings.voiceFxDryWet;
		// The gate is a built-in insert (builtinKind 'gate') in the chain,
		// not a fixed strip processor; never resurrect the legacy entry.
		next.voiceFx.processors = [];
		next.dawShare.channelPair = [next.settings.dawChannelPairStart, next.settings.dawChannelPairStart + 1];
		next.discord.gainDb = next.settings.discordGainDb;
		setProfile(next);
		await saveProfileNow('settings', next);
	};

	const resetSettings = async (): Promise<void> => {
		if (!window.confirm('設定を初期化しますか？（Ctrl+Zで戻せます）')) return;
		update((next) => {
		next.settings = {
			...next.settings,
			deviceSampleRate: 'auto',
			publishSeparateTracks: true,
			musicPreset: true,
			latencyCompensationMs: 0,
			silenceWarningEnabled: true,
			silenceThresholdDb: -70,
			silenceWarnAfterMs: 3000,
			powerGraceMs: 10000,
			meterFps: 30,
			maxTracks: 8,
			trackFallback: 'mix',
			stereoTestLeftHz: 440,
			stereoTestRightHz: 660,
			stereoTestLevel: 0.2,
			stereoSeparationDb: 6,
			masterGainDb: 0,
			masterMuted: false,
			masterPan: 0,
			masterSoloSafe: true,
			masterOutputPreampPercent: 100,
			mixerShowInserts: true,
			mixerShowSends: true,
			mixerShowIo: true,
			mixerShowState: true,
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
	const displayedTier: QualityTierName =
		effectiveTier ??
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
			return [plugin.name, plugin.moduleName ?? '', plugin.path, plugin.category ?? '']
				.join(' ')
				.toLowerCase()
				.includes(query);
		});
	const vst3SlotCount = profile.voiceFx.vst3Slots.filter((slot) => slot.empty !== true).length;
	const addBuiltinInsert = (kind: BuiltinKind): void => {
		if (vst3SlotCount >= 16) {
			setMsg('vst3', '最大16段までです。', false);
			return;
		}
		update((draft) => {
			if (draft.voiceFx.vst3Slots.filter((slot) => slot.empty !== true).length >= 16) return;
			const newSlot = {
				id: `slot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
				classId: null,
				name: BUILTIN_NAMES[kind],
				path: '',
				enabled: true,
				bypassed: false,
				stateBase64: null,
				builtinKind: kind,
				builtinParams: builtinDefaults(kind),
			};
			const emptyAt = draft.voiceFx.vst3Slots.findIndex((slot) => slot.empty === true);
			if (emptyAt >= 0) draft.voiceFx.vst3Slots[emptyAt] = newSlot;
			else draft.voiceFx.vst3Slots.push(newSlot);
		});
	};
	// Reorder moves the whole slot object, so built-in params / VST3 state
	// are preserved exactly; the autosave reconfigures the engine, which
	// recalculates and re-reports the total latency (built-ins are 0 ms).
	const moveSlot = (from: number, to: number): void => {
		const count = profile.voiceFx.vst3Slots.length;
		const target = Math.max(0, Math.min(count - 1, to));
		if (from === target || from < 0 || from >= count) return;
		update((draft) => {
			const slots = draft.voiceFx.vst3Slots;
			const clamped = Math.max(0, Math.min(slots.length - 1, target));
			if (from === clamped || from >= slots.length) return;
			const moved = slots[from]!;
			slots[from] = slots[clamped]!;
			slots[clamped] = moved;
			while (slots.length > 0 && slots[slots.length - 1]?.empty === true) slots.pop();
		});
		setMsg('vst3', '直接入力（声）専用インサートを並び替えました。パラメータは保持され、合計レイテンシは再計算されます（内蔵は0ms）。');
	};
	const pluginWarnAbove = TIER_TABLE[displayedTier].pluginWarnAbove;
	const onTierSelectionChange = (value: QualityTierSetting): void => {
		loadCountersRef.current = {hot: 0, clear: 0};
		update((draft) => {
			draft.settings.qualityTier = value;
		});
		if (value === 'auto') {
			if (settings.machineDetected) {
				applyRequestedTier(
					baseTierForMachine(settings.detectedCores ?? 0, settings.detectedRamGB ?? 0, settings.detectedGpu ?? '', settings.detectedHwEncoder ?? false),
					'自動（検出スペック基準）',
					settings.detectedHwEncoder,
				);
			} else {
				void detectMachine(false);
			}
		} else {
			applyRequestedTier(value, '手動選択', settings.detectedHwEncoder);
		}
	};
	const applyLowSpecPreset = (): void => {
		loadCountersRef.current = {hot: 0, clear: 0};
		const previousMeterFps = settings.meterFps;
		update((draft) => {
			draft.settings.qualityTier = 'low';
		});
		applyRequestedTier('low', '低スペックプリセット', settings.detectedHwEncoder, (s) => {
			s.heavyEffectsOff = true;
			s.meterFps = Math.min(previousMeterFps, TIER_TABLE.low.meterFps);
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
	const routeFor = (fromId: string, toId: string): Route | undefined =>
		profile.routes.find((r) => r.fromId === fromId && r.toId === toId);
	const upsertRoute = (fromId: string, toId: string, patch: Partial<Route>): void => {
		update((draft) => {
			let route = draft.routes.find((r) => r.fromId === fromId && r.toId === toId);
			if (!route) {
				route = {id: `route-${fromId}-${toId}`, fromId, toId, enabled: true, gainDb: 0};
				draft.routes.push(route);
			}
			Object.assign(route, patch);
		});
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
					<h2 className={styles.sectionTitle}>Fluxer Studio 設定</h2>
					<Note>{portableText}</Note>
					<p className={engineIsError ? styles.err : styles.note}>{engineText}</p>
					{engine?.silenceWarning?.silent && (
						<p className={styles.alert}>
							⚠ 無音警告:{' '}
							{engine.silenceWarning.message ||
								'DAW Share入力が無音です。ASIO出力のDAWはWASAPIループバックで取得できません。IFのループバック入力ペアを選んでください。'}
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
							<Btn ariaLabel="ピーク表示をリセット" onClick={() => setPeaks(null)}>
								ピーク リセット
							</Btn>
						</div>
					)}
				</div>

				{showGuide && (
					<div className={styles.banner}>
						<div>
							<strong>スタジオ設定はここ（設定 ＞ スタジオ）に統合されました。</strong>
							<Note>
								別ウィンドウは廃止されました。DAW出力共有・ミキサー・直接入力（声）専用インサートチェーン（内蔵＋VST3）・シーン・Discord
								Botなどの設定はこのタブで行えます。まず下の「セルフテスト」と「DAW出力共有」から確認してください。
							</Note>
						</div>
						<Btn onClick={dismissGuide}>閉じる</Btn>
					</div>
				)}

								<nav aria-label="スタジオ設定ナビゲーション" className={styles.row}>
					{[
						['Discord', 'studio-discord'],
						['画面共有・シーン', 'studio-screen-share'],
						['オーディオ共有', 'studio-audio-share'],
						['ミキサー', 'studio-mixer'],
						['インサート（声専用）', 'studio-vst3'],
						['低スペック', 'studio-low-spec'],
						['テスト', 'studio-test'],
					].map(([label, id]) => (
						<button key={id} type="button" className={styles.button} onClick={() => document.getElementById(id)?.scrollIntoView({behavior: 'smooth'})}>
							{label}
						</button>
					))}
				</nav>
<Section id="studio-discord" title="Discord Bot 連携（APIトークン入力はここ）" defaultOpen>
					<Note>
						手順: ① Discord Developer Portal で Bot を作成 → ② Botトークンを下に入力して保存 →
						③ 接続テスト（トークン検証＋Bot情報＋参加サーバー読み取り）→ ④ 検証済みClient IDから招待URLを生成してサーバーへBotを追加。サーバー／チャンネルID手入力は任意（旧・保存済みIDへの直接参加用）です。
					</Note>
					<p className={styles.note} role="status">
						接続状態: {discordConn}
						{tokenStatus ? ` ／ ${tokenStatus.text}` : ''}
					</p>
					<Note>
						Bot操作の主経路は左下の「Discordモード」ボタンからの専用画面です（下にも同じ操作パネルがあり、同一IPC・同一状態を使います。トークン入力はここ）。
						Botは常時オフライン表示（不可視・アクティビティなし）で、これは設定では変更できません。
						オンラインはこのアプリ起動中のみです（外部ホスティングなし）。トークンはsafeStorageで暗号化保存され、
						平文・ログ・外部送信はされません。
					</Note>
					<label className={styles.label}>
						<input
							type="checkbox"
							checked={profile.discord.notificationsEnabled !== false}
							onChange={(e) =>
								update((draft) => {
									draft.discord = {...draft.discord, notificationsEnabled: e.target.checked};
								})
							}
						/>{' '}
						通知を常時受け取る（トークン保存時はアプリ起動中に自動ログインし、メンション／Bot
						DM／ボイス参加をDiscordモード外でも通知。ボイス参加・送信・投稿は明示操作のみ）
					</label>
					<div className={styles.row}>
						<Btn
							onClick={() => {
								setMsg('discord', '接続テスト中…');
								void api.discordValidate().then((result) => {
									if (result.ok && result.data != null) {
										setDiscordBot(result.data);
										setDiscordConn(`ログイン済み（${result.data.botTag ?? 'Bot'}）`);
										if (result.data.applicationId) setAppId(result.data.applicationId);
										setMsg(
											'discord',
											`接続テスト成功: ${result.data.botTag ?? 'Bot'}／参加サーバー${result.data.guildCount ?? 0}件${
												result.data.guildNames.length > 0 ? `（${result.data.guildNames.join('、')}）` : ''
											}。招待URLは検証済みClient IDから生成できます。`,
										);
									} else {
										setMsg('discord', result.error ?? '接続テストに失敗しました。', false);
									}
								});
							}}
						>
							接続テスト（トークン検証）
						</Btn>
					</div>
					<ol className={styles.guide}>
						{DISCORD_SETUP_GUIDE_JA.map((item, i) => (
							<li key={i}>{item}</li>
						))}
					</ol>
					<label className={styles.label}>
						Botトークン（暗号化保存・再表示されません）
						<input
							className={styles.input}
							type="password"
							autoComplete="off"
							placeholder="トークンを貼り付け"
							value={token}
							onChange={(e) => setToken(e.target.value)}
						/>
					</label>
					<div className={styles.row}>
						<Btn
							onClick={() => {
								void api.setDiscordToken(token).then(async (result) => {
									setToken('');
									setTokenStatus({text: result.ok ? '保存しました。' : (result.error ?? '保存に失敗しました。'), ok: result.ok});
									if (result.ok) await refreshTokenStatus();
								});
							}}
						>
							トークンを保存
						</Btn>
						<Btn
							onClick={() => {
								void api.clearDiscordToken().then(() => refreshTokenStatus());
							}}
						>
							トークンを削除
						</Btn>
					</div>
					{tokenStatus && <p className={tokenStatus.ok ? styles.ok : styles.note}>{tokenStatus.text}</p>}
					<label className={styles.label}>
						Application ID
						<input className={styles.input} inputMode="numeric" value={appId} onChange={(e) => setAppId(e.target.value)} />
					</label>
					<label className={styles.label}>
						招待プリセット（最小権限。管理者は要求しません）
						<select
							className={styles.select}
							value={discordInvitePreset}
							onChange={(e) => setDiscordInvitePreset(e.target.value)}
						>
							<option value="basic">基本（表示・送信・履歴・接続・発言）</option>
							<option value="moderation">モデレーション（＋削除／ピン／スレッド／キック／BAN／タイムアウト／ロール／移動／ミュート／招待）</option>
							<option value="management">管理（＋チャンネル／ウェブフック／絵文字／イベント管理）</option>
						</select>
					</label>
					<div className={styles.row}>
						<Btn
							onClick={() => {
								void api.discordInviteUrl(appId, discordInvitePreset).then((result) => {
									setInviteUrl(result.ok ? (result.url ?? '') : (result.error ?? ''));
								});
							}}
						>
							招待URLを表示（検証済みClient IDでも可）
						</Btn>
					</div>
					{inviteUrl && (
						<div className={styles.row}>
							<Note>{inviteUrl}</Note>
							<Btn
								ariaLabel="招待URLをコピー"
								onClick={() => {
									void navigator.clipboard
										.writeText(inviteUrl)
										.then(() => setMsg('discord', '招待URLをコピーしました。ブラウザで開いてBotをサーバーへ追加してください。'))
										.catch(() => setMsg('discord', 'コピーに失敗しました。URLを手動でコピーしてください。', false));
								}}
							>
								招待URLをコピー
							</Btn>
						</div>
					)}
					<label className={styles.label}>
						サーバーID（任意・直接参加用）
						<input className={styles.input} inputMode="numeric" value={guildId} onChange={(e) => setGuildId(e.target.value)} />
					</label>
					<label className={styles.label}>
						ボイスチャンネルID（任意・直接参加用）
						<input className={styles.input} inputMode="numeric" value={channelId} onChange={(e) => setChannelId(e.target.value)} />
					</label>
					<div className={styles.row}>
						<Btn
							onClick={() => {
								const next = structuredClone(profile);
								next.discord = {
									...next.discord,
									applicationId: appId || null,
									guildId: guildId || null,
									voiceChannelId: channelId || null,
								};
								setProfile(next);
							profileRef.current = next;
								profileRef.current = next;
								void saveProfileNow('discord', next);
							}}
						>
							Discord設定を保存
						</Btn>
						<Btn
							onClick={() => {
								setMsg('discord', '接続中…');
								setDiscordConn('接続中…');
								void api.discordConnect().then((result) => {
									setDiscordConn(result.connected ? '接続済み（Liveバス送信中）' : '未接続（接続エラー）');
									setMsg(
										'discord',
										result.connected
											? '接続しました。Liveバスの音声がDiscordへ送られます。'
											: (result.error ?? '接続に失敗しました。'),
										result.connected,
									);
								});
							}}
						>
							接続テスト（ボイスチャンネルへ参加）
						</Btn>
						<Btn
							onClick={() => {
								void api.discordDisconnect().then(() => {
									setDiscordBot(null);
									setDiscordGuilds([]);
									setDiscordChannels([]);
									setDiscordMembers([]);
									setDiscordHistory([]);
									setDiscordConn('未接続（切断済み）');
									setMsg('discord', '切断しました。');
								});
							}}
						>
							切断
						</Btn>
					</div>
					{msg('discord')}
					<Note>
						Bot操作: ログインすると招待済みサーバー／チャンネル／メンバー／ロールを一覧でき、ボイス参加・音声送受信・メッセージ・
						モデレーション・チャンネル管理・招待・ウェブフック・Bot DMをこの画面から操作できます。
						Botはフレンド一覧や自分のDM・グループDMは扱えません。1:1は同じサーバーのユーザーへのBot DMのみで、専用／一時サーバーやチャンネルは作りません。
						権限が無い操作は無効化され理由と対処が表示されます。破壊的操作は対象名を確認してから実行されます。
					</Note>
					<div className={styles.row}>
						<Btn
							onClick={() => {
								void (async () => {
									const login = await api.discordLogin();
									if (!login.ok) {
										setMsg('discord', login.error ?? 'ログインに失敗しました。', false);
										return;
									}
									setDiscordBot(login.data ?? null);
									setDiscordConn(`ログイン済み（${login.data?.botTag ?? 'Bot'}）`);
									const guilds = await api.discordGuilds();
									if (guilds.ok) {
										setDiscordGuilds(guilds.data ?? []);
										setMsg(
											'discord',
											(guilds.data ?? []).length > 0
												? 'サーバー一覧を取得しました。サーバーを選んでください。'
												: '招待済みサーバーがありません。招待URLからBotを追加してください。',
										);
									} else {
										setMsg('discord', guilds.error ?? 'サーバー一覧の取得に失敗しました。', false);
									}
								})();
							}}
						>
							Botにログインしてサーバー一覧
						</Btn>
						<Btn
							onClick={() => {
								void api.discordState().then((state) => {
									setDiscordBot(state);
									setMsg(
										'discord',
										state.loggedIn
											? `ログイン中: ${state.botTag ?? 'Bot'}／ボイス: ${state.voiceChannelId ?? '未参加'}／送信: ${state.sending ? '中' : '停止'}`
											: '未ログインです。',
									);
								});
							}}
						>
							状態を更新
						</Btn>
					</div>
					{discordGuilds.length > 0 && (
						<>
							<label className={styles.label}>
								サーバー（Bot招待済み）
								<select
									className={styles.select}
									value={discordSelGuild}
									onChange={(e) => {
										const nextGuild = e.target.value;
										setDiscordSelGuild(nextGuild);
										setDiscordSelVoice('');
										setDiscordSelText('');
										setDiscordHistory([]);
										if (!nextGuild) return;
										void (async () => {
											const [channels, members] = await Promise.all([
												api.discordChannels(nextGuild),
												api.discordMembers(nextGuild),
											]);
											if (channels.ok) setDiscordChannels(channels.data ?? []);
											else setMsg('discord', channels.error ?? 'チャンネル取得に失敗しました。', false);
											if (members.ok) setDiscordMembers(members.data ?? []);
										})();
									}}
								>
									<option value="">選択してください</option>
									{discordGuilds.map((guild) => (
										<option key={guild.id} value={guild.id}>
											{guild.name}
											{guild.memberCount != null ? `（メンバー約${guild.memberCount}人）` : ''}
										</option>
									))}
								</select>
							</label>
							{discordMembers.length > 0 && (
								<Note>
									メンバー（ボイス参加中を先に表示。特権インテント未使用のため全員分ではない場合があります）:{' '}
									{discordMembers
										.slice(0, 30)
										.map(
											(member) =>
												`${member.displayName}${member.bot ? ' [Bot]' : ''}${
													member.voiceChannelName ? ` @${member.voiceChannelName}` : ''
												}${member.selfMute ? '（ミュート）' : ''}${member.selfDeaf ? '（スピーカーミュート）' : ''}`,
										)
										.join('、')}
								</Note>
							)}
							<label className={styles.label}>
								ボイスチャンネル
								<select
									className={styles.select}
									value={discordSelVoice}
									onChange={(e) => setDiscordSelVoice(e.target.value)}
								>
									<option value="">選択してください</option>
									{discordChannels
										.filter((channel) => channel.kind === 'voice')
										.map((channel) => (
											<option key={channel.id} value={channel.id}>
												{channel.name}
											</option>
										))}
								</select>
							</label>
							<div className={styles.row}>
								<Btn
									onClick={() => {
										if (!discordSelGuild || !discordSelVoice) {
											setMsg('discord', 'サーバーとボイスチャンネルを選択してください。', false);
											return;
										}
										const name =
											discordChannels.find((channel) => channel.id === discordSelVoice)?.name ?? discordSelVoice;
										if (!window.confirm(`Botをボイスチャンネル「${name}」に参加させますか？`)) return;
										void api.discordJoinVoice(discordSelGuild, discordSelVoice).then((result) => {
											if (result.ok) {
												setDiscordBot(result.data ?? null);
												setDiscordConn('ボイス参加中（送信は停止中）');
												setMsg('discord', '参加しました。音声を送るには「Mix音声の送信を開始」を押してください。');
											} else {
												setMsg('discord', result.error ?? '参加に失敗しました。', false);
											}
										});
									}}
								>
									ボイスチャンネルに参加
								</Btn>
								<Btn
									onClick={() => {
										void api.discordLeaveVoice().then((result) => {
											setDiscordBot(result.data ?? null);
											setDiscordConn('ログイン済み（ボイス未参加）');
											setMsg('discord', 'ボイスチャンネルから退出しました。');
										});
									}}
								>
									退出
								</Btn>
								<Btn
									onClick={() => {
										const nextSending = !(discordBot?.sending ?? false);
										if (
											nextSending &&
											!window.confirm('Mix（Liveバス）音声のDiscordへの送信を開始しますか？')
										) {
											return;
										}
										void api.discordSetSending(nextSending).then((result) => {
											if (result.ok) {
												setDiscordBot(result.data ?? null);
												setMsg('discord', nextSending ? 'Mix音声を送信中です。' : '送信を停止しました。');
											} else {
												setMsg('discord', result.error ?? '送信切替に失敗しました。', false);
											}
										});
									}}
								>
									{discordBot?.sending ? 'Mix音声の送信を停止' : 'Mix音声の送信を開始'}
								</Btn>
							</div>
							<label className={styles.label}>
								テキストチャンネル
								<select
									className={styles.select}
									value={discordSelText}
									onChange={(e) => setDiscordSelText(e.target.value)}
								>
									<option value="">選択してください</option>
									{discordChannels
										.filter((channel) => channel.kind === 'text')
										.map((channel) => (
											<option key={channel.id} value={channel.id}>
												#{channel.name}
											</option>
										))}
								</select>
							</label>
							<label className={styles.label}>
								Botとして送信するメッセージ
								<input
									className={styles.input}
									value={discordDraft}
									maxLength={2000}
									placeholder="メッセージを入力"
									onChange={(e) => setDiscordDraft(e.target.value)}
								/>
							</label>
							<div className={styles.row}>
								<Btn
									onClick={() => {
										if (!discordSelText || !discordDraft.trim()) {
											setMsg('discord', 'テキストチャンネルとメッセージを入力してください。', false);
											return;
										}
										const name =
											discordChannels.find((channel) => channel.id === discordSelText)?.name ?? discordSelText;
										if (!window.confirm(`#${name} にBotとして送信しますか？\n\n${discordDraft}`)) return;
										void api.discordSendMessage(discordSelText, discordDraft).then((result) => {
											if (result.ok) {
												setDiscordDraft('');
												setMsg('discord', 'メッセージを送信しました。');
											} else {
												setMsg('discord', result.error ?? '送信に失敗しました。', false);
											}
										});
									}}
								>
									メッセージを送信
								</Btn>
								<Btn
									onClick={() => {
										if (!discordSelText) {
											setMsg('discord', 'テキストチャンネルを選択してください。', false);
											return;
										}
										void api.discordMessages(discordSelText, 20).then((result) => {
											if (result.ok) {
												setDiscordHistory(result.data ?? []);
												setMsg(
													'discord',
													'直近メッセージを取得しました（本文が空の場合はMessageContent特権インテント未許可のためです）。',
												);
											} else {
												setMsg('discord', result.error ?? '履歴取得に失敗しました。', false);
											}
										});
									}}
								>
									直近メッセージを表示
								</Btn>
							</div>
							{discordHistory.length > 0 && (
								<Note>
									{discordHistory
										.map((message) => `${message.author}: ${message.content || '（本文なし）'}`)
										.join(' ／ ')}
								</Note>
							)}
							{discordOverview && (
								<>
									<Note>
										Bot権限: {discordOverview.botPermissions.join(', ') || '（取得できません）'}
										／ロール: {discordOverview.roles.map((role) => `${role.name}(${role.position})`).join('、')}
									</Note>
									<Note>
										絵文字: {discordOverview.emojis.map((emoji) => emoji.name).join('、') || 'なし'}／イベント:{' '}
										{discordOverview.events
											.map((event) => `${event.name}${event.startsAt ? ` ${event.startsAt}` : ''}`)
											.join('、') || 'なし'}
										／ウェブフック:{' '}
										{discordOverview.webhooksError ??
											(discordOverview.webhooks.map((hook) => hook.name).join('、') || 'なし')}
										／招待:{' '}
										{discordOverview.invitesError ??
											(discordOverview.invites.map((invite) => invite.code).join('、') || 'なし')}
									</Note>
									<Note>
										能力マトリクス:{' '}
										{discordOverview.capabilities
											.map(
												(cap) =>
													`${cap.available ? '✓' : '✗'}${cap.labelJa}${
														cap.klass === 'bot' ? '' : `（${cap.klass}）`
													}`,
											)
											.join(' ／ ')}
									</Note>
								</>
							)}
							<label className={styles.label}>
								対象メンバー（同じサーバー。フレンド一覧は取得できません）
								<select
									className={styles.select}
									value={discordSelMember}
									onChange={(e) => setDiscordSelMember(e.target.value)}
								>
									<option value="">選択してください</option>
									{discordMembers.map((member) => (
										<option key={member.id} value={member.id}>
											{member.displayName}
											{member.bot ? ' [Bot]' : ''}
											{member.isOwner ? ' [所有者]' : ''}
											{member.voiceChannelName ? ` @${member.voiceChannelName}` : ''}
											{member.serverMute ? '（サーバーミュート）' : ''}
											{member.timeoutUntil ? '（タイムアウト中）' : ''}
										</option>
									))}
								</select>
							</label>
							<label className={styles.label}>
								対象ロール
								<select
									className={styles.select}
									value={discordSelRole}
									onChange={(e) => setDiscordSelRole(e.target.value)}
								>
									<option value="">選択してください</option>
									{(discordOverview?.roles ?? []).map((role) => (
										<option key={role.id} value={role.id}>
											{role.name}（位置{role.position}）
										</option>
									))}
								</select>
							</label>
							<div className={styles.row}>
								<Btn
									disabled={!capAvailable(discordOverview, 'role-assign') || !discordSelMember || !discordSelRole}
									title={capReason(discordOverview, 'role-assign')}
									onClick={() =>
										void runDiscordAction(
											'role-add',
											{guildId: discordSelGuild, memberId: discordSelMember, roleId: discordSelRole},
											`「${discordMembers.find((m) => m.id === discordSelMember)?.displayName}」にロール「${discordOverview?.roles.find((r) => r.id === discordSelRole)?.name}」を付与しますか？`,
											'ロールを付与しました。',
										)
									}
								>
									ロール付与
								</Btn>
								<Btn
									disabled={!capAvailable(discordOverview, 'role-assign') || !discordSelMember || !discordSelRole}
									title={capReason(discordOverview, 'role-assign')}
									onClick={() =>
										void runDiscordAction(
											'role-remove',
											{guildId: discordSelGuild, memberId: discordSelMember, roleId: discordSelRole},
											`「${discordMembers.find((m) => m.id === discordSelMember)?.displayName}」からロール「${discordOverview?.roles.find((r) => r.id === discordSelRole)?.name}」を剥奪しますか？`,
											'ロールを剥奪しました。',
										)
									}
								>
									ロール剥奪
								</Btn>
								<Btn
									disabled={!capAvailable(discordOverview, 'kick') || !discordSelMember}
									title={capReason(discordOverview, 'kick')}
									onClick={() =>
										void runDiscordAction(
											'member-kick',
											{guildId: discordSelGuild, memberId: discordSelMember},
											`「${discordMembers.find((m) => m.id === discordSelMember)?.displayName}」をキックしますか？`,
											'キックしました。',
										)
									}
								>
									キック
								</Btn>
								<Btn
									disabled={!capAvailable(discordOverview, 'ban') || !discordSelMember}
									title={capReason(discordOverview, 'ban')}
									onClick={() =>
										void runDiscordAction(
											'member-ban',
											{guildId: discordSelGuild, memberId: discordSelMember},
											`「${discordMembers.find((m) => m.id === discordSelMember)?.displayName}」をBANしますか？`,
											'BANしました。',
										)
									}
								>
								BAN
								</Btn>
							</div>
							<label className={styles.label}>
								タイムアウト（分。0で解除、最大40320）
								<input
									className={styles.input}
									type="number"
									min={0}
									max={40320}
									value={discordTimeoutMinutes}
									onChange={(e) => setDiscordTimeoutMinutes(Number(e.target.value))}
								/>
							</label>
							<div className={styles.row}>
								<Btn
									disabled={!capAvailable(discordOverview, 'timeout') || !discordSelMember}
									title={capReason(discordOverview, 'timeout')}
									onClick={() =>
										void runDiscordAction(
											'member-timeout',
											{guildId: discordSelGuild, memberId: discordSelMember, minutes: discordTimeoutMinutes},
											`「${discordMembers.find((m) => m.id === discordSelMember)?.displayName}」を${discordTimeoutMinutes}分タイムアウトしますか？`,
											'タイムアウトを設定しました。',
										)
									}
								>
									タイムアウト
								</Btn>
								<Btn
									disabled={!capAvailable(discordOverview, 'member-move') || !discordSelMember || !discordSelVoice}
									title={capReason(discordOverview, 'member-move')}
									onClick={() =>
										void runDiscordAction(
											'member-move',
											{
												guildId: discordSelGuild,
												memberId: discordSelMember,
												destinationChannelId: discordSelVoice,
											},
											`「${discordMembers.find((m) => m.id === discordSelMember)?.displayName}」を選択中ボイスチャンネルへ移動しますか？`,
											'メンバーを移動しました。',
										)
									}
								>
									ボイス移動
								</Btn>
								<Btn
									disabled={!capAvailable(discordOverview, 'member-move') || !discordSelMember}
									title={capReason(discordOverview, 'member-move')}
									onClick={() =>
										void runDiscordAction(
											'member-disconnect',
											{guildId: discordSelGuild, memberId: discordSelMember},
											`「${discordMembers.find((m) => m.id === discordSelMember)?.displayName}」をボイスから切断しますか？`,
											'ボイスから切断しました。',
										)
									}
								>
									ボイス切断
								</Btn>
								<Btn
									disabled={!capAvailable(discordOverview, 'server-mute') || !discordSelMember}
									title={capReason(discordOverview, 'server-mute')}
									onClick={() => {
										const member = discordMembers.find((m) => m.id === discordSelMember);
										void runDiscordAction(
											'member-server-mute',
											{guildId: discordSelGuild, memberId: discordSelMember, muted: !(member?.serverMute ?? false)},
											`「${member?.displayName}」をサーバー${member?.serverMute ? 'ミュート解除' : 'ミュート'}しますか？`,
											'サーバーミュートを切り替えました。',
										);
									}}
								>
									サーバーミュート切替
								</Btn>
								<Btn
									onClick={() => {
										const nextReceiving = !(discordBot?.receiving ?? false);
										void api.discordSetReceiving(nextReceiving).then((result) => {
											if (result.ok) {
												setDiscordBot(result.data ?? null);
												setMsg(
													'discord',
													nextReceiving
														? 'ボイス受信中です（発言者と受信量を表示。再生経路へは流しません）。'
														: 'ボイス受信を停止しました。',
												);
											} else {
												setMsg('discord', result.error ?? '受信切替に失敗しました。', false);
											}
										});
									}}
								>
									{discordBot?.receiving ? 'ボイス受信を停止' : 'ボイス受信を開始'}
								</Btn>
							</div>
							{discordBot?.receiving && (
								<Note>
									受信中: {discordBot.receivedBytes ?? 0} bytes／直近の発言者:{' '}
									{discordMembers.find((m) => m.id === discordBot.lastSpeakerId)?.displayName ??
										discordBot.lastSpeakerId ??
										'（まだ発言なし）'}
								</Note>
							)}
							<label className={styles.label}>
								対象メッセージ（直近メッセージ取得後に選択）
								<select
									className={styles.select}
									value={discordSelMessage}
									onChange={(e) => setDiscordSelMessage(e.target.value)}
								>
									<option value="">選択してください</option>
									{discordHistory.map((message) => (
										<option key={message.id} value={message.id}>
											{message.author}: {(message.content || '（本文なし）').slice(0, 60)}
											{message.pinned ? ' [ピン]' : ''}
										</option>
									))}
								</select>
							</label>
							<div className={styles.row}>
								<Btn
									disabled={!discordSelText || !discordSelMessage}
									title={capReason(discordOverview, 'message-delete')}
									onClick={() =>
										void runDiscordAction(
											'message-delete',
											{guildId: discordSelGuild, channelId: discordSelText, messageId: discordSelMessage},
											'選択したメッセージを削除しますか？',
											'メッセージを削除しました。',
										)
									}
								>
									メッセージ削除
								</Btn>
								<Btn
									disabled={!capAvailable(discordOverview, 'message-pin') || !discordSelText || !discordSelMessage}
									title={capReason(discordOverview, 'message-pin')}
									onClick={() =>
										void runDiscordAction(
											'message-pin',
											{guildId: discordSelGuild, channelId: discordSelText, messageId: discordSelMessage},
											null,
											'ピン留めしました。',
										)
									}
								>
									ピン留め
								</Btn>
								<Btn
									disabled={!capAvailable(discordOverview, 'message-pin') || !discordSelText || !discordSelMessage}
									title={capReason(discordOverview, 'message-pin')}
									onClick={() =>
										void runDiscordAction(
											'message-unpin',
											{guildId: discordSelGuild, channelId: discordSelText, messageId: discordSelMessage},
											null,
											'ピン留めを解除しました。',
										)
									}
								>
									ピン解除
								</Btn>
							</div>
							<label className={styles.label}>
								スレッド名
								<input
									className={styles.input}
									value={discordThreadName}
									maxLength={100}
									onChange={(e) => setDiscordThreadName(e.target.value)}
								/>
							</label>
							<div className={styles.row}>
								<Btn
									disabled={!capAvailable(discordOverview, 'thread-create') || !discordSelText || !discordThreadName.trim()}
									title={capReason(discordOverview, 'thread-create')}
									onClick={() =>
										void runDiscordAction(
											'thread-create',
											{
												guildId: discordSelGuild,
												channelId: discordSelText,
												messageId: discordSelMessage || undefined,
												name: discordThreadName,
											},
											null,
											'スレッドを作成しました。',
										)
									}
								>
									スレッド作成
								</Btn>
								<Btn
									disabled={!capAvailable(discordOverview, 'invite-create') || !discordSelText}
									title={capReason(discordOverview, 'invite-create')}
									onClick={() =>
										void runDiscordAction(
											'invite-create',
											{guildId: discordSelGuild, channelId: discordSelText, maxAgeHours: 24, maxUses: 0},
											null,
											'招待リンクを作成しました（下に表示）。',
										)
									}
								>
									招待リンク作成（24時間）
								</Btn>
								<Btn
									disabled={!capAvailable(discordOverview, 'webhook-manage') || !discordSelText}
									title={capReason(discordOverview, 'webhook-manage')}
									onClick={() =>
										void runDiscordAction(
											'webhook-create',
											{guildId: discordSelGuild, channelId: discordSelText, name: 'Fluxer'},
											'選択中テキストチャンネルにウェブフックを作成しますか？URLは秘密情報です。',
											'ウェブフックを作成しました（URLは下に一度だけ表示、保存されません）。',
										)
									}
								>
									ウェブフック作成
								</Btn>
							</div>
							{(discordOverview?.webhooks ?? []).length > 0 && (
								<div className={styles.row}>
									{discordOverview?.webhooks.map((hook) => (
										<Btn
											key={hook.id}
											disabled={!capAvailable(discordOverview, 'webhook-manage')}
											title={capReason(discordOverview, 'webhook-manage')}
											onClick={() =>
												void runDiscordAction(
													'webhook-delete',
													{guildId: discordSelGuild, webhookId: hook.id},
													`ウェブフック「${hook.name}」を削除しますか？`,
													'ウェブフックを削除しました。',
												)
											}
										>
											ウェブフック削除: {hook.name}
										</Btn>
									))}
								</div>
							)}
							{discordActionOutput && <Note>{discordActionOutput}</Note>}
							<label className={styles.label}>
								新規チャンネル名
								<input
									className={styles.input}
									value={discordNewChannelName}
									maxLength={100}
									onChange={(e) => setDiscordNewChannelName(e.target.value)}
								/>
							</label>
							<label className={styles.label}>
								新規チャンネル種別
								<select
									className={styles.select}
									value={discordNewChannelKind}
									onChange={(e) => setDiscordNewChannelKind(e.target.value as 'text' | 'voice')}
								>
									<option value="text">テキスト</option>
									<option value="voice">ボイス</option>
								</select>
							</label>
							<label className={styles.label}>
								低速モード（秒。選択中テキストチャンネルへ適用、0で無効）
								<input
									className={styles.input}
									type="number"
									min={0}
									max={21600}
									value={discordSlowmode}
									onChange={(e) => setDiscordSlowmode(Number(e.target.value))}
								/>
							</label>
							<div className={styles.row}>
								<Btn
									disabled={!capAvailable(discordOverview, 'channel-manage') || !discordNewChannelName.trim()}
									title={capReason(discordOverview, 'channel-manage')}
									onClick={() =>
										void runDiscordAction(
											'channel-create',
											{guildId: discordSelGuild, name: discordNewChannelName, kind: discordNewChannelKind},
											`チャンネル「${discordNewChannelName}」を作成しますか？`,
											'チャンネルを作成しました。',
										)
									}
								>
									チャンネル作成
								</Btn>
								<Btn
									disabled={!capAvailable(discordOverview, 'channel-manage') || !discordSelText}
									title={capReason(discordOverview, 'channel-manage')}
									onClick={() =>
										void runDiscordAction(
											'channel-edit',
											{
												guildId: discordSelGuild,
												channelId: discordSelText,
												name: discordNewChannelName.trim() || undefined,
												slowmodeSeconds: discordSlowmode,
											},
											null,
											'チャンネルを編集しました（名前は入力時のみ変更）。',
										)
									}
								>
									チャンネル編集／低速モード
								</Btn>
								<Btn
									disabled={!capAvailable(discordOverview, 'channel-manage') || !(discordSelText || discordSelVoice)}
									title={capReason(discordOverview, 'channel-manage')}
									onClick={() => {
										const targetId = discordSelText || discordSelVoice;
										const targetName = discordChannels.find((c) => c.id === targetId)?.name ?? targetId;
										void runDiscordAction(
											'channel-delete',
											{guildId: discordSelGuild, channelId: targetId},
											`チャンネル「${targetName}」を削除しますか？元に戻せません。`,
											'チャンネルを削除しました。',
										);
									}}
								>
									チャンネル削除
								</Btn>
							</div>
							<Note>
								1:1 DM: Botから同じサーバーのユーザーへ直接送ります（専用サーバー・一時チャンネルは作りません）。
								相手にはBotからのDMとして届き、相手がDMを閉じていると届きません。ユーザーID手入力でも共通サーバー所属を確認します。
							</Note>
							<label className={styles.label}>
								DM宛先ユーザーID（手入力。空なら対象メンバー）
								<input
									className={styles.input}
									inputMode="numeric"
									value={discordManualUserId}
									onChange={(e) => setDiscordManualUserId(e.target.value)}
								/>
							</label>
							<label className={styles.label}>
								DM本文
								<input
									className={styles.input}
									value={discordDmDraft}
									maxLength={2000}
									onChange={(e) => setDiscordDmDraft(e.target.value)}
								/>
							</label>
							<div className={styles.row}>
								<Btn
									disabled={!(discordManualUserId.trim() || discordSelMember) || !discordDmDraft.trim()}
									onClick={() => {
										const targetId = discordManualUserId.trim() || discordSelMember;
										const targetName =
											discordMembers.find((m) => m.id === targetId)?.displayName ?? targetId;
										void runDiscordAction(
											'dm-send',
											{guildId: discordSelGuild, userId: targetId, content: discordDmDraft},
											`「${targetName}」へBotとしてDMを送りますか？\n\n${discordDmDraft}`,
											'DMを送信しました。',
										).then(() => setDiscordDmDraft(''));
									}}
								>
									Bot DMを送信
								</Btn>
							</div>
						</>
					)}
				</Section>
				<Section id="studio-test" title="セルフテスト" defaultOpen>
					<Note>テスト環境が無くても、この画面だけで主要機能を確認できます。</Note>
					<div className={styles.row}>
						<Btn onClick={() => void runSelfTest()}>セルフテストを実行</Btn>
						<Btn onClick={() => void playLeftRightTones()}>左右トーン確認（L→R）</Btn>
						<Btn onClick={() => void runStereoTest()}>ステレオ確認テスト（L/R実測）</Btn>
					</div>
					<Note>
						Lのみ{settings.stereoTestLeftHz}Hz → Rのみ{settings.stereoTestRightHz}Hz →
						両方、の順に再生し、キャプチャ経路とエンジン出力のL/Rレベルを実測します。スピーカー再生をマイク／ループバック入力で拾う構成で確認してください。
					</Note>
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

				<Section id="studio-audio-share" title="DAW出力共有（仮想ミキサー入力・複数選択可）" defaultOpen>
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
						DAWの出力は入力として受け取れます。下の3グループから選んでください（複数選択可）:
						①入力デバイス（IFループバック入力ペア等。ASIO出力DAWでも聞こえる唯一の経路）
						②出力デバイスのループバック（その出力へ再生される音を取り込む）
						③アプリ出力（DAWアプリ自体をプロセスループバック、子プロセス含む・自プロセス除外）。
						②③はWASAPI共有モードのみで、DAWがASIO排他出力だと無音になります。その場合は無音警告が出るので①へ切り替えてください（取得できているふりはしません）。
					</Note>
					{engine?.silenceWarning?.silent && (
						<Note>
							⚠ 選択中の入力が無音です。DAWがASIO出力の場合、出力／アプリのループバックでは取得できません。IFのループバック入力ペア（①）を選んでください。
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
									setDirty(false); dirtyRef.current = false;
									setMsg(
										'preset',
										'設定しました。DAW出力共有 → Liveバス → Fluxer Live / Discord へ送られます（通話マイクには混ざりません）。',
									);
								});
							}}
						>
							この入力で共有を設定
						</Btn>
					</div>
					<Note>複数入力を同時に使う場合はグループをまたいでチェックして適用してください。各入力がミキサーのソースになり、エンジンが全入力を同時に取り込んで合算します。</Note>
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
									setDirty(false); dirtyRef.current = false;
									setMsg(
										'preset',
										`${selected.length} 件の入力を適用しました。各入力がミキサーのソースになっています。`,
									);
								});
							}}
						>
							チェックした入力をすべて適用
						</Btn>
					</div>
					{msg('preset')}
				</Section>

								<Section id="studio-screen-share" title="画面共有・シーン（OBS型取り込み統合）" defaultOpen>
					<Note>取り込み式共有: 画面／ウィンドウ／アプリ／カメラ／範囲／シーンから選んで開始します。通話中は通話画面の画面共有ボタンでも同じピッカーが開きます。アプリ音声は下のトグルで連動し、オーディオ共有は画面共有とは別枠で単独開始できます。</Note>
					<div className={styles.row} role="tablist" aria-label="取り込み種別">
						{([['screen','画面'],['window','ウィンドウ'],['app','アプリ'],['camera','カメラ'],['region','範囲'],['scene','シーン']] as const).map(([key,label]) => (
							<Btn key={key} ariaLabel={label} onClick={() => { setCaptureTab(key); setCaptureSelected(''); if (key === 'region') setSetting('screenShareRegionEnabled', true); }}>{captureTab === key ? `● ${label}` : label}</Btn>
						))}
						<Btn disabled={captureBusy} onClick={() => void refreshCaptureSources()}>更新</Btn>
						<span role="status">{captureStatus}</span>
					</div>
					{captureTab === 'camera' ? (
						<div className={styles.row}>
							{captureCameras.length === 0 ? <Note>カメラなし</Note> : captureCameras.map((cam) => (
								<Btn key={cam.deviceId} onClick={() => setCaptureSelected(cam.deviceId)}>{captureSelected === cam.deviceId ? `● ${cam.label}` : cam.label}</Btn>
							))}
						</div>
					) : captureTab === 'scene' ? (
						<div className={styles.row}>
							{profile.scenes.length === 0 ? <Note>シーンなし（下のシーンで作成）</Note> : profile.scenes.map((scene) => (
								<Btn key={scene.id} onClick={() => update((draft) => { draft.activeSceneId = scene.id; draft.settings.screenShareSceneSource = true; })}>{profile.activeSceneId === scene.id ? `● ${scene.name}` : scene.name}</Btn>
							))}
						</div>
					) : (
						<div className={styles.row}>
							{captureSources.filter((s) => captureTab === 'screen' || captureTab === 'region' ? s.id.startsWith('screen:') : s.id.startsWith('window:')).slice(0, 24).map((source) => (
								<button key={source.id} type="button" className={styles.card} aria-pressed={captureSelected === source.id} title={source.name} onClick={() => setCaptureSelected(source.id)}>
									{source.thumbnailDataUrl ? <img src={source.thumbnailDataUrl} alt="" style={{width: 160, height: 90, objectFit: 'cover', display: 'block'}} /> : null}
									<span>{captureSelected === source.id ? '● ' : ''}{source.name}</span>
								</button>
							))}
						</div>
					)}
					{captureSelected && captureTab !== 'camera' && captureTab !== 'scene' && (() => { const sel = captureSources.find((s) => s.id === captureSelected); return sel?.thumbnailDataUrl ? <img src={sel.thumbnailDataUrl} alt={sel.name} style={{maxWidth: 480, width: '100%', display: 'block'}} /> : null; })()}
					<div className={styles.row}>
						<Btn big disabled={captureBusy || captureTab === 'scene'} title={captureTab === 'scene' ? 'シーン合成publishは未配線: シーン選択のみ保存' : undefined} onClick={() => void startCaptureShare()}>共有開始</Btn>
						<Btn disabled={captureBusy} onClick={() => void stopCaptureShare()}>停止</Btn>
						<Btn onClick={() => { void import('@app/features/voice/components/modals/ScreenSharePickerModal').then((m) => m.openScreenSharePickerModal()); }}>ピッカー</Btn>
					</div>
					<Check label="アプリケーション音声を取り込む" checked={settings.screenShareAppAudio ?? true} onChange={(v) => setSetting('screenShareAppAudio', v)} />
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
					<Check label="シーン合成を画面共有ソースにする（未配線: 選択保存のみ、合成publish未反映）" checked={settings.screenShareSceneSource ?? false} onChange={(v) => setSetting('screenShareSceneSource', v)} />
					<Note>オーディオ共有（別枠・独立開始）: 画面共有なしでも開始でき、通話画面ミキサーの Audio ボタンでも開始/停止できます。</Note>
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
				</Section>

				<Section id="studio-mixer" title="ミキサー" defaultOpen>
					<Note>
						通話画面下部ミキサーと同一プロファイル・同一ストリップです。信号順序（直接入力＝声ストリップのみ）: 入力→入力プリアンプ→インサートチェーン（内蔵/VST3混在）→Preセンド→ミュート→フェーダー→Postセンド→出力プリアンプ→出力。音声処理（内蔵インサート＋VST3チェーン）は直接入力（声）専用で、DAW共有／アプリ音声／バス／マスターには処理チェーンも処理設定もありません（プリアンプ・フェーダー・パン・ミュート・ソロ・ルーティング・センド、マスターはトリムのみ。インサート欄自体が表示されません）。プリアンプは内蔵・常設（0〜200%、100%がユニティ。入力/バスは入出力両方、マスターは出力のみ）で、出力プリアンプはメイン出力のみをトリムしセンドレベルは変わりません。ゲートは常設ではなく直接入力専用チェーンの内蔵インサートです。下の直接入力（声）専用インサートチェーンで内蔵ゲートを追加し、任意の位置へ並び替えて使います。変更は自動保存で即時エンジンへ反映されます。メーターは声バス／Liveバス（L/R）計測による近似です。
					</Note>
					<Note>説明はこの設定内だけに集約しています。通話画面・Discordモード・ミキサー等のアクティブUIはラベル・値・状態のみで、警告は「!」バッジ（件数付き）に格納され、開いたときだけ本文が読めます（レイアウトは圧迫されません）。インサートはクリックしたスロット位置（A〜J、容量16）にそのまま入り、最上部へ勝手に移動しません。外す（No Insert）と空きウェルが残り、位置は保持されます。内蔵プラグイン（EQ／コンプ／リミッター／ゲート）のパラメータはミキサー内でスロットをクリックして編集でき、保存・Undo対象です。VST3はミキサーからエディタ起動・バイパス・無効化ができます。グループフェーダーはオフセット保持で連動し、限界では全体が止まります。Ctrlを押しながら操作するとクラッチ（そのフェーダーのみ）になります。Preセンドは青表示、FMPはFollow Main Panです。</Note>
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
					<Note>内蔵インサート（ゲート／EQ／コンプレッサー／リミッターの4種）は直接入力（声）専用で、下の直接入力（声）専用インサートチェーンで追加・編集できます（レイテンシ0、スキャン不要）。DAW共有／アプリ音声／バス／マスター用の処理設定はありません。プリセットは入出力プリアンプを含むストリップ設定を保存します。</Note>
					<div className={styles.row}>
						<Btn onClick={() => void saveProfileNow('mixer')}>ミキサーを保存（即時反映）</Btn>
						<Btn
							onClick={() => {
								if (!window.confirm('ミキサーを初期化しますか？レベル/パン/ミュート/ソロ/OFF/プリアンプを既定に戻します（名前・色・並び順・ルーティング・インサートは保持、Ctrl+Zで戻せます）')) return;
								update((next) => {
									for (const strip of next.strips) {
										strip.gainDb = 0; strip.pan = 0; strip.muted = false; strip.solo = false;
										strip.monitor = false; strip.monitorGainDb = 0;
										strip.preampPercent = 100; strip.outputPreampPercent = 100;
										strip.groupId = null; strip.inactive = false;
									}
									for (const bus of next.buses) {
										bus.gainDb = 0; bus.pan = 0; bus.muted = false; bus.solo = false;
										bus.soloSafe = false; bus.preampPercent = 100;
										bus.outputPreampPercent = 100; bus.inactive = false;
									}
									next.settings.masterGainDb = 0; next.settings.masterMuted = false;
									next.settings.masterPan = 0; next.settings.masterSoloSafe = true;
									next.settings.masterOutputPreampPercent = 100;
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
									next.settings.mixerPresets = [...(next.settings.mixerPresets || []), {name, stripsJson: JSON.stringify(next.strips)}];
								}, true);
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
									const presetStrips = JSON.parse(preset.stripsJson) as Array<ChannelStrip>;
									if (!Array.isArray(presetStrips)) throw new Error('invalid preset');
									update((next) => {
										const byId = new Map(presetStrips.map((strip) => [strip.sourceId, strip]));
										next.strips = next.strips.map((strip) => {
											const saved = byId.get(strip.sourceId);
											return saved == null ? strip : {...strip, ...saved, sourceId: strip.sourceId};
										});
									}, true);
								} catch {
									setMsg('mixer', 'プリセットの読み込みに失敗しました。', false);
								}
							}}
						>
							プリセット読込
						</Btn>
					</div>
					{msg('mixer')}
				</Section>

				<Section id="studio-vst3" title="直接入力（声）専用インサートチェーン（内蔵＋VST3、最大16段）" defaultOpen>
					<Note>
						このチェーンは直接入力（声）専用です。DAW共有／アプリ音声／バス／マスターには音声処理（内蔵インサート・VST3とも）も処理設定もなく、ミキサー操作のみです。内蔵プラグイン（ゲート／EQ／コンプレッサー／リミッターの4種）はスキャン不要でレイテンシ0、複数段・並び替え・複製・バイパス・削除がVST3と同じようにできます。ゲートも常設ではなくこの直接入力専用チェーンのインサートで、任意の位置に置けます。並び替えは各段のドラッグハンドル（⠿）のドラッグ、↑↓ボタン、または段にフォーカスしてAlt+↑／Alt+↓でできます。パラメータは並び替えで保持され、合計レイテンシは再計算されます。パラメータはこの画面で直接編集し、プロファイル／プリセットに保存されます。通話していない時はVST3プラグインがバイパス＋アンロードされ、CPU/メモリを占有しません。クラッシュしたVST3プラグインはブラックリスト化され、その段だけバイパスされます。
					</Note>
					<div className={styles.scanCard}>
						<strong>内蔵プラグイン（直接入力専用）</strong>
						<Note>追加するとチェーン末尾に入ります。編集は各段のインラインエディタで行います。</Note>
						<div className={styles.row}>
							{(['gate', 'eq', 'compressor', 'limiter'] as const).map((kind) => (
								<Btn key={kind} insertKind={kind} onClick={() => addBuiltinInsert(kind)}>
									＋ {BUILTIN_NAMES[kind]}を追加
								</Btn>
							))}
						</div>
					</div>
					<div className={styles.scanCard} data-insert-kind="vst3">
						<strong>VST3プラグイン スキャン（直接入力専用）</strong>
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
									setScanStatus('スキャン中…（プラグイン毎に使い捨てプロセスで確認します）');
									const folder = vst3Folder.trim();
									void api
										.scanVst3(folder ? [folder] : [])
										.then((found) => {
											setFoundPlugins(found);
											setFoundIndex(0);
											setScanStatus(`${found.length} 件見つかりました。`);
											setMsg('vst3', `${found.length} 件見つかりました。`);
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
						<Note>
							Waves WaveShellは1ファイルに多数のプラグインを含むため、スキャン結果には中のプラグインが個別に表示されます。同じWaveShellから異なるプラグインを複数スロットへ追加できます。Wavesのライセンス認証・AppData利用はプラグイン側の仕様で、ポータブル範囲外です。
						</Note>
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
										return key === plugin.path.toLowerCase() || (plugin.classId != null && (key === plugin.classId.toLowerCase() || key === `${plugin.classId}|${base}`.toLowerCase()));
									});
									return (
										<option key={`${plugin.path}|${plugin.classId ?? plugin.name}`} value={index} disabled={genericShell || plugin.scanError != null || blacklisted}>
											{plugin.name}
											{plugin.isWaveShell ? `（WaveShell: ${plugin.moduleName ?? ''}）` : ''}
											{genericShell ? '（WaveShellファイル自体は挿入不可。個別プラグインを選んでください）' : ''}
											{blacklisted ? '（ブラックリスト）' : ''}
											{plugin.scanError ? `（エラー: ${plugin.scanError}）` : ''}
										</option>
									);
								})}
						</select>
						<div className={styles.row}>
							<Btn
								onClick={() => {
									const found = foundPlugins[foundIndex];
									if (!found) return;
									if (found.isWaveShell && found.classId == null) { setMsg('vst3', 'WaveShellファイル自体は挿入できません。シェル内の個別プラグインを選んでください。', false); return; }
									if (found.scanError) { setMsg('vst3', `スキャンエラーのプラグインは追加できません: ${found.scanError}`, false); return; }
									if (vst3SlotCount >= 16) {
										setMsg('vst3', '最大16段までです。', false);
										return;
									}
									update((draft) => {
										const newSlot = {
											id: `slot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
											classId: found.classId ?? null,
											name: found.name,
											path: found.path,
											enabled: true,
											bypassed: false,
											stateBase64: null,
										};
										const emptyAt = draft.voiceFx.vst3Slots.findIndex((slot) => slot.empty === true);
										if (emptyAt >= 0) draft.voiceFx.vst3Slots[emptyAt] = newSlot;
										else draft.voiceFx.vst3Slots.push(newSlot);
									});
								}}
							>
								選択したプラグインをチェーンに追加
							</Btn>
						</div>
					</div>
					{profile.voiceFx.vst3Slots.length ? (
						profile.voiceFx.vst3Slots.map((slot, i) => {
							if (slot.empty === true) return (
								<div key={slot.id} className={styles.card} data-flx="studio.insert-empty">
									{i + 1}. <span className={styles.note}>—（空き）</span>
								</div>
							);
							const builtinKind = slot.builtinKind ?? null;
							const builtinGr = engine?.levels?.builtinGr?.find((entry) => entry.slotId === slot.id);
							const slotLabel = builtinKind != null ? BUILTIN_NAMES[builtinKind] : slot.name;
							return (
							<div
								key={slot.id}
								className={`${styles.card}${dragSlotIndex === i ? ` ${styles.cardDragging}` : ''}${dropSlotIndex === i && dragSlotIndex !== i ? ` ${styles.cardDropTarget}` : ''}`}
							data-insert-kind={builtinKind ?? 'vst3'}
								tabIndex={0}
								aria-label={`${i + 1}段目 ${slotLabel}（Alt+上下キーで並び替え）`}
								onDragOver={(event) => {
									if (dragSlotIndex == null) return;
									event.preventDefault();
									event.dataTransfer.dropEffect = 'move';
									setDropSlotIndex(i);
								}}
								onDragLeave={() => setDropSlotIndex((prev) => (prev === i ? null : prev))}
								onDrop={(event) => {
									event.preventDefault();
									const from = dragSlotIndex;
									setDragSlotIndex(null);
									setDropSlotIndex(null);
									if (from != null) moveSlot(from, i);
								}}
								onKeyDown={(event) => {
									if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
									const target = event.target as HTMLElement;
									if (target.tagName === 'INPUT' || target.tagName === 'SELECT' || target.tagName === 'TEXTAREA') return;
									event.preventDefault();
									moveSlot(i, i + (event.key === 'ArrowUp' ? -1 : 1));
								}}
							>
								<div>
									<span
										className={styles.dragHandle}
										draggable
										aria-hidden="true"
										title="ドラッグして並び替え（パラメータは保持されます）"
										onDragStart={(event) => {
											setDragSlotIndex(i);
											event.dataTransfer.effectAllowed = 'move';
											event.dataTransfer.setData('text/plain', slot.id);
										}}
										onDragEnd={() => {
											setDragSlotIndex(null);
											setDropSlotIndex(null);
										}}
									>
										⠿
									</span>{' '}
									{i + 1}. <strong>{slotLabel}</strong>{' '}
									{builtinKind != null ? (
										<>
											<span className={styles.badge} data-insert-kind={builtinKind}>
												{BUILTIN_BADGES[builtinKind]}
											</span>{' '}
											<span className={styles.note}>レイテンシ 0 samples（0ms）</span>
										</>
									) : (
										<>
											<span className={styles.badge} data-insert-kind="vst3">
												VST3
											</span>{' '}
											<span className={styles.note}>{slot.path}</span>
										</>
									)}
									{slot.bypassed && <span className={`${styles.badge} ${styles.badgeBypass}`}>バイパス中</span>}
									{!slot.enabled && <span className={`${styles.badge} ${styles.badgeBypass}`}>無効化中（アンロード済み）</span>}
								</div>
								<div className={styles.row}>
									{builtinKind == null && (
									<Btn
										onClick={() => {
											setMsg('vst3', 'エディタを開いています…（エンジン未起動の場合は起動します）');
											void api.openEditor(slot.id).then((result) => {
												setMsg(
													'vst3',
													result.ok ? 'エディタを開きました。' : (result.error ?? 'エディタを開けませんでした。'),
													result.ok,
												);
											});
										}}
									>
										エディタを開く
									</Btn>
									)}
									<Btn
										onClick={() =>
											update((draft) => {
												draft.voiceFx.vst3Slots[i]!.bypassed = !draft.voiceFx.vst3Slots[i]!.bypassed;
											}, true)
										}
									>
										{slot.bypassed ? 'バイパス解除' : 'バイパス'}
									</Btn>
							<Btn title={slot.enabled ? '無効化: アンロードしてCPUを解放（設定保持、バイパスとは別）' : '有効化: 設定を保持したまま再ロード'} onClick={() => update((draft) => { draft.voiceFx.vst3Slots[i]!.enabled = !draft.voiceFx.vst3Slots[i]!.enabled; }, true)}>
								{slot.enabled ? '無効化（アンロード）' : '有効化（再ロード）'}
							</Btn>
									<Btn ariaLabel={`${slotLabel} を上へ移動`} onClick={() => moveSlot(i, i - 1)}>
										↑
									</Btn>
									<Btn ariaLabel={`${slotLabel} を下へ移動`} onClick={() => moveSlot(i, i + 1)}>
										↓
									</Btn>
									<Btn
										onClick={() => {
											if (vst3SlotCount >= 16) {
												setMsg('vst3', '最大16段までです。', false);
												return;
											}
											update((draft) => {
												const copy = structuredClone(draft.voiceFx.vst3Slots[i]!);
												copy.id = `slot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
												const emptyAt = draft.voiceFx.vst3Slots.findIndex((slot, at) => at > i && slot.empty === true);
												if (emptyAt >= 0) draft.voiceFx.vst3Slots[emptyAt] = copy;
												else draft.voiceFx.vst3Slots.splice(i + 1, 0, copy);
											});
										}}
									>
										複製
									</Btn>
									<Btn
										onClick={() =>
											update((draft) => {
												draft.voiceFx.vst3Slots[i] = {id: `empty-${Date.now()}`, classId: null, name: '', path: '', enabled: false, bypassed: true, stateBase64: null, builtinKind: null, empty: true};
												while (draft.voiceFx.vst3Slots.length > 0 && draft.voiceFx.vst3Slots[draft.voiceFx.vst3Slots.length - 1]?.empty === true) draft.voiceFx.vst3Slots.pop();
											})
										}
									>
										削除
									</Btn>
								</div>
								{builtinKind != null && (
									<BuiltinEditor
										kind={builtinKind}
										params={{...builtinDefaults(builtinKind), ...slot.builtinParams}}
										sampleRate={profile.sampleRate || 48000}
										gr={builtinGr}
										bypassed={slot.bypassed || !slot.enabled}
										onParam={(key, value) =>
											update((draft) => {
												const target = draft.voiceFx.vst3Slots[i];
												if (target == null || target.builtinKind == null) return;
												const defaults = builtinDefaults(target.builtinKind);
												const merged = {...defaults, ...target.builtinParams, [key]: value};
												target.builtinParams = Object.fromEntries(
													Object.entries(merged).filter(([paramKey]) => paramKey in defaults),
												);
											})
										}
									/>
								)}
							</div>
							);
						})
					) : (
						<Note>直接入力（声）専用インサート未追加（内蔵プラグインまたはVST3を追加してください）</Note>
					)}
					<Note>
						{engine?.latency
							? `合計レイテンシ: ${engine.latency.totalMs.toFixed(2)}ms（${engine.latency.totalSamples} samples @48kHz。内蔵${profile.voiceFx.vst3Slots.filter((slot) => slot.builtinKind != null).length}段は0ms、VST3${profile.voiceFx.vst3Slots.filter((slot) => slot.builtinKind == null && slot.empty !== true).length}段分）。並び替え・追加・削除・バイパスのたびに再計算され、Mix/画面共有とのズレ補正に使われます。`
							: '合計レイテンシはネイティブ音声エンジン接続時に申告・表示され、Mix/画面共有とのズレ補正に使われます。内蔵プラグイン（ゲート／EQ／コンプレッサー／リミッター）のレイテンシは0で、合計はVST3分のみです。並び替え後は再計算されます。'}
					</Note>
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
									setDirty(false); dirtyRef.current = false;
									profileRef.current = result.profile;
									setDirty(false); dirtyRef.current = false;
								})
							}
						>
							ブラックリストを解除
						</Btn>
						<Btn onClick={() => void saveProfileNow('vst3')}>直接入力専用インサートチェーンを保存</Btn>
					</div>
					{msg('vst3')}
				</Section>

				<Section title="ルーティングマトリクス（入力→出力割当）">
					<Note>
						単一ユーザーの複数トラック／複数接続を活用し、入力ごとに個別トラックとして割り当てられます。出力（出力デバイスのループバック／アプリ出力／バス出力）を入力として割り当てることは正規の使い方で、出力であることを理由に拒否されません。実際にフィードバック循環になる割当だけ、経路を表示して警告し、実効ゲインを-12dBに制限します。割当自体は保持され自動無効化されません（止める場合はワンクリックでミュート）。自アプリ再生音のキャプチャ除外は維持されます。
					</Note>
					{loopRoutes.map(({route, path}) => (
						<p key={route.id} className={styles.alert} role="alert">
							⚠ フィードバック循環: {path}（割当保持・実効ゲイン上限{FEEDBACK_LOOP_GAIN_CAP_DB}dB、保存値{' '}
							{route.gainDb}dB）{' '}
							<Btn onClick={() => upsertRoute(route.fromId, route.toId, {muted: true})}>
								ワンクリックでミュート
							</Btn>
						</p>
					))}
					{profile.buses.map((bus, i) => (
						<div key={bus.id} className={styles.row}>
							<RangeField
								label={`バス「${bus.name}」マスター dB`}
								value={bus.gainDb}
								min={-60}
								max={12}
								step={0.5}
								valueLabel={`${bus.gainDb}`}
								onChange={(v) =>
									update((draft) => {
										draft.buses[i]!.gainDb = v;
									})
								}
							/>
							<Check
								label="ミュート"
								checked={bus.muted}
								onChange={(v) =>
									update((draft) => {
										draft.buses[i]!.muted = v;
									})
								}
							/>
						</div>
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
												const route = routeFor(input.id, output.id);
											return (
												<td key={output.id}>
													<label className={styles.checkLabel}>
														<input
															type="checkbox"
															checked={route?.enabled ?? false}
															onChange={(e) =>
																upsertRoute(input.id, output.id, {enabled: e.target.checked})
															}
														/>
														送る
													</label>
													<input
														className={styles.matrixGain}
														type="number"
														min={-60}
											max={12}
														step={0.5}
											value={route ? route.gainDb : 0}
											onChange={(e) => {
												const gainDb = Number.parseFloat(e.target.value);
												if (!Number.isFinite(gainDb)) return;
												upsertRoute(input.id, output.id, {enabled: true, gainDb: Math.min(12, Math.max(-60, gainDb))});
											}}
													/>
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
								{src.name} トラック名
								<input
									className={styles.input}
									type="text"
									value={src.trackName || src.name}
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
						<Btn onClick={() => void saveProfileNow('matrix')}>マトリクスを保存（即時反映）</Btn>
					</div>
					{msg('matrix')}
				</Section>

				<Section title="共有インプット設定">
					<Note>入力毎の種別・デバイス・チャンネルペア・ゲイン・パン・モノ/ステレオ・無音しきい値・レイテンシ補正・共有先。</Note>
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
								<NumField
									label="チャンネルペア開始"
									value={src.channelPairStart ?? 0}
									min={0}
									max={62}
									step={2}
									onChange={(v) => patchSource({channelPairStart: v})}
								/>
								<Check
									label="モノラル（外すとステレオ）"
									checked={src.mono}
									onChange={(v) => patchSource({mono: v})}
								/>
								<NumField
									label="無音警告しきい値 dB"
									value={src.silenceThresholdDb ?? -70}
									min={-90}
									max={-30}
									onChange={(v) => patchSource({silenceThresholdDb: v})}
								/>
								<NumField
									label="レイテンシ補正 ms"
									value={src.latencyCompensationMs ?? 0}
									min={0}
									max={1000}
									onChange={(v) => patchSource({latencyCompensationMs: v})}
								/>
								<label className={styles.label}>
									共有先
									<select
										className={styles.select}
										value={src.shareDestination}
										onChange={(e) =>
											patchSource({
												shareDestination: e.target.value as StudioSource['shareDestination'],
											})
										}
									>
										<option value="fluxer-mix">Fluxer Mix</option>
										<option value="discord">Discord</option>
										<option value="both">両方</option>
										<option value="none">なし</option>
									</select>
								</label>
							</div>
						);
					})}
					<div className={styles.row}>
						<Btn onClick={() => void saveProfileNow('inputs')}>共有インプット設定を保存（即時反映）</Btn>
					</div>
					{msg('inputs')}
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
						<Btn onClick={() => void saveProfileNow('scenes')}>シーンを保存</Btn>
					</div>
					{msg('scenes')}
				</Section>

				<Section title="通話テスト（機能有効化）" defaultOpen>
					<Note>
						テスト時は各機能を有効化して動作確認できます。有効化すると電源プランが切り替わり、直接入力（声）専用インサートチェーン（内蔵＋VST3）・DAWキャプチャ・Discord送信がアクティブになります（DAWキャプチャ自体に処理はかかりません）。
					</Note>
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
						<Btn onClick={() => void playLeftRightTones()}>左右テストトーン再生（L→R）</Btn>
					</div>
					{powerText && <Note>{powerText}</Note>}
				</Section>

				<Section title="音声・配信設定">
					<label className={styles.label}>
						デバイス サンプルレート（内部処理は常時48kHzステレオ。現行エンジンはデバイスレート追従固定で、この選択は未配線です）
						<select
							className={styles.select}
							value={String(settings.deviceSampleRate)}
							onChange={(e) =>
								setSetting(
									'deviceSampleRate',
									e.target.value === 'auto'
										? 'auto'
										: (Number(e.target.value) as StudioSettings['deviceSampleRate']),
								)
							}
						>
							<option value="auto">自動（デバイス追従）</option>
							<option value="44100">44.1kHz</option>
							<option value="48000">48kHz</option>
							<option value="96000">96kHz</option>
						</select>
					</label>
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
					<NumField label="レイテンシ補正 ms" value={settings.latencyCompensationMs} min={0} max={1000} onChange={(v) => setSetting('latencyCompensationMs', v)} />
					<Check
						label="無音警告（ASIO盲点）を表示"
						checked={settings.silenceWarningEnabled}
						onChange={(v) => setSetting('silenceWarningEnabled', v)}
					/>
					<NumField label="無音しきい値 dB" value={settings.silenceThresholdDb} min={-90} max={-30} onChange={(v) => setSetting('silenceThresholdDb', v)} />
					<NumField label="無音警告までの時間 ms" value={settings.silenceWarnAfterMs} min={500} max={30000} step={500} onChange={(v) => setSetting('silenceWarnAfterMs', v)} />
					<NumField label="電源管理の停止猶予 ms" value={settings.powerGraceMs} min={0} max={60000} step={1000} onChange={(v) => setSetting('powerGraceMs', v)} />
					<NumField label="メーター fps" value={settings.meterFps} min={0} max={60} onChange={(v) => setSetting('meterFps', v)} />
					<NumField label="DAW入力チャンネルペア開始番号" value={settings.dawChannelPairStart} min={0} max={62} step={2} onChange={(v) => setSetting('dawChannelPairStart', v)} />
					<NumField label="Discord送信ゲイン dB" value={settings.discordGainDb} min={-60} max={12} step={0.5} onChange={(v) => setSetting('discordGainDb', v)} />
				</Section>

				<Section title="直接入力（声）専用インサートチェーン全体（バイパス／Dry・Wet）">
					<Note>
						この全体バイパス／Dry・Wetも直接入力（声）専用で、DAW共有／アプリ音声／バス／マスターには影響しません（処理自体がありません）。ゲートは常設段ではなく、直接入力専用チェーンへ追加する内蔵ゲートです。上の直接入力（声）専用インサートチェーンで「＋ 内蔵ゲートを追加」し、ドラッグ／↑↓／Alt+↑↓で任意の位置へ並び替えてください。しきい値・アタック・ホールド・リリース・レンジは各内蔵ゲート段のインラインエディタで個別に設定でき、開閉とGRもそこで表示されます。内蔵ゲート／EQ／コンプレッサー／リミッターはすべて「内蔵」表示でVST3ではなく、レイテンシは0です。
					</Note>
					<Check
						label="直接入力専用インサートチェーン全体をバイパス"
						checked={settings.voiceFxBypassed}
						onChange={(v) => setSetting('voiceFxBypassed', v)}
					/>
					<RangeField
						label="直接入力 Dry/Wet（未配線: 保存のみ、エンジン未反映）"
						value={settings.voiceFxDryWet}
						min={0}
						max={1}
						step={0.05}
						valueLabel={settings.voiceFxDryWet.toFixed(2)}
						onChange={(v) => setSetting('voiceFxDryWet', v)}
					/>
				</Section>

				<Section id="studio-low-spec" title="低スペック・品質ティア" defaultOpen>
					<Note>
						低スペックPCでも安定動作させるための品質ティアです。ティア変更・自動降格で変わるのは映像解像度・fps・ビットレート・メーター更新のみで、音声・ミキサー設定は変更しません（音声の継続を最優先します）。
					</Note>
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
							⚠ HWエンコードが無効（ソフトウェアエンコード）のため、CPU負荷を抑える目的で適用ティアは選択より1段下げられます。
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
						現在の有効ティア: {TIER_LABELS[displayedTier]}（{settings.sceneWidth}x{settings.sceneHeight} /{' '}
						{settings.sceneFps}fps / {settings.videoBitrateKbps}kbps / メーター{settings.meterFps}fps）
						{settings.currentTierReason ? ` — 理由: ${settings.currentTierReason}` : ''}
					</p>
					{loadSample && tierSelection === 'auto' && !settings.qualityTierLocked && (
						<Note>
							負荷サンプル: CPU {loadSample.cpuPercent}% / メモリ圧迫{' '}
							{Math.round(loadSample.memoryPressure01 * 100)}% / RSS {loadSample.rssMB}MB（5秒毎に測定。CPU
							85%以上またはメモリ圧迫85%以上が3回続くと1段降格、負荷が下がった状態が10回続くと1段回復します）
						</Note>
					)}
					<div className={styles.row}>
						<Btn big onClick={applyLowSpecPreset}>
							低スペックプリセットを適用
						</Btn>
					</div>
					<Note>
						プリセット: ティア「低」＋重い演出オフ＋メーターfps上限。未使用のサブシステム（通話外のVST3・DAWキャプチャ・シーン合成・メーター）は既存の電源管理で自動停止し、CPU/メモリを占有しません。
					</Note>
					{vst3SlotCount > pluginWarnAbove && (
						<p className={styles.alert}>
							⚠ VST3スロットが{vst3SlotCount}段あります。現在のティア「{TIER_LABELS[displayedTier]}
							」の目安は{pluginWarnAbove}
							段までです。プラグイン負荷で音声が不安定になる場合は段数を減らしてください（自動では無効化しません）。
						</p>
					)}
					{msg('low-spec')}
				</Section>

				<Section title="シーン・画質設定">
					<NumField label="幅 px" value={settings.sceneWidth} min={320} max={3840} step={2} onChange={(v) => setSetting('sceneWidth', v)} />
					<NumField label="高さ px" value={settings.sceneHeight} min={240} max={2160} step={2} onChange={(v) => setSetting('sceneHeight', v)} />
					<NumField label="fps" value={settings.sceneFps} min={1} max={60} onChange={(v) => setSetting('sceneFps', v)} />
					<NumField label="映像ビットレート kbps" value={settings.videoBitrateKbps} min={500} max={20000} step={100} onChange={(v) => setSetting('videoBitrateKbps', v)} />
					<NumField label="音声ビットレート kbps" value={settings.audioBitrateKbps} min={64} max={510} step={16} onChange={(v) => setSetting('audioBitrateKbps', v)} />
				</Section>

				<Section title="トラック割当・テスト設定">
					<NumField label="個別トラック上限" value={settings.maxTracks ?? 8} min={1} max={16} onChange={(v) => setSetting('maxTracks', v)} />
					<Note>入力数分の個別トラックpublish上限。超過分はフォールバック先へ集約されます。</Note>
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
					<Note>
						エコー除去（AEC）は削除済みで常時無効です。自プロセス再生音の除外によるエコーバック防止は維持されます。
					</Note>
					<div className={styles.row}>
						<Btn onClick={() => void saveSettings()}>設定を保存（即時反映）</Btn>
						<Btn onClick={() => void resetSettings()}>設定を初期化</Btn>
					</div>
					{msg('settings')}
				</Section>


			</div>
		</SettingsTabContainer>
	);
}

function powerPlanText(plan: PowerPlan): string {
	return `現在の電源プラン: VST3 ${plan.vst3Active ? '有効' : '全バイパス（通話外）'} / DAWキャプチャ ${
		plan.dawCaptureActive ? '有効' : '停止'
	} / メーター ${plan.meterFps}fps`;
}
