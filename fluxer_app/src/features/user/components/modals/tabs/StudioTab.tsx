// SPDX-License-Identifier: AGPL-3.0-or-later

import {SettingsTabContainer} from '@app/features/app/components/dialogs/shared/SettingsTabLayout';
import styles from '@app/features/user/components/modals/tabs/StudioTab.module.css';
import type React from 'react';
import {useCallback, useEffect, useRef, useState} from 'react';

/**
 * スタジオ settings tab (unified settings, 2026-12-14).
 *
 * Migrated 1:1 from the retired separate Electron studio window
 * (fluxer_desktop/src/main/StudioWindow.ts): engine status / silence /
 * latency, self-test + stereo test, DAW output share inputs, mixer,
 * routing matrix, shared-input settings, VST3 scan + chain, scenes,
 * call-test (feature enable) panel, audio/publish + gate + scene quality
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
}

interface StereoBus {
	id: string;
	name: string;
	gainDb: number;
	muted: boolean;
	solo: boolean;
	pan: number;
}

interface Route {
	id: string;
	fromId: string;
	toId: string;
	enabled: boolean;
	gainDb: number;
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
	gateEnabled: boolean;
	gateThresholdDb: number;
	gateAttackMs: number;
	gateHoldMs: number;
	gateReleaseMs: number;
	masterGainDb: number;
	masterMuted: boolean;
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
	dawShare: {inputKind: string; deviceId: string | null; inputDeviceIds: Array<string>; channelPair: [number, number]};
	discord: {
		applicationId: string | null;
		guildId: string | null;
		voiceChannelId: string | null;
		tokenSecretName: string;
		gainDb: number;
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
	[key: string]: unknown;
}

interface FoundPlugin {
	name: string;
	path: string;
	classId?: string | null;
	scanError?: string | null;
}

interface EngineStatus {
	binaryPath: string | null;
	running: boolean;
	ready?: boolean;
	version?: string | null;
	platform?: string | null;
	restartCount?: number;
	lastError?: string | null;
	levels?: {voiceDb: number; liveLeftDb: number; liveRightDb: number} | null;
	silenceWarning?: {silent: boolean; message?: string} | null;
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

interface FluxerStudioApi {
	getProfile(): Promise<{profile: StudioProfile} | StudioProfile>;
	saveProfile(profile: StudioProfile): Promise<SaveResult>;
	discordStatus(): Promise<{hasToken: boolean; decryptable: boolean}>;
	setDiscordToken(token: string): Promise<{ok: boolean; error?: string}>;
	clearDiscordToken(): Promise<unknown>;
	discordInviteUrl(applicationId: string): Promise<{ok: boolean; url?: string; error?: string}>;
	classifyEndpoints(endpoints: unknown): Promise<Array<ClassifiedEndpoint>>;
	applyDawSharePreset(endpoint: unknown): Promise<{profile: StudioProfile}>;
	applyInputs(endpoints: unknown): Promise<{profile: StudioProfile}>;
	portableStatus(): Promise<{portable: boolean}>;
	discordConnect(): Promise<{connected: boolean; error?: string}>;
	discordDisconnect(): Promise<unknown>;
	scanVst3(folders: Array<string>): Promise<Array<FoundPlugin>>;
	updateActivity(activity: unknown): Promise<PowerPlan>;
	powerPlan(): Promise<PowerPlan>;
	clearBlacklist(): Promise<{profile: StudioProfile}>;
	engineStatus(): Promise<EngineStatus>;
	openEditor(slotId: string): Promise<{ok: boolean; error?: string}>;
	selfTest(): Promise<{checks: Array<{name: string; ok: boolean; detail: string}>}>;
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
	'WASAPIループバック（ステレオミキサー）は共有モードのみで、排他ASIO中のDAWは聞こえません。無音の場合はここが原因です。',
	'DAW Shareは通話マイクとは独立経路です。ゲート・ノイズ処理・エコー除去・AGCはかかりません。',
];

const DISCORD_SETUP_GUIDE_JA: ReadonlyArray<string> = [
	'Discord Developer Portal で New Application を作成します。',
	'Bot タブで Add Bot し、Reset Token でトークンを発行してコピーします。',
	'この画面にトークンを貼り付けます（暗号化してポータブルフォルダ内に保存され、平文では残りません）。',
	'Application ID を入力すると招待URLが生成されます。ブラウザで開いて、対象サーバーへBotを招待します（権限はチャンネル表示・接続・発言のみ）。',
	'Discordの設定で開発者モードをONにし、サーバーとボイスチャンネルを右クリックしてIDをコピーし、ここに入力します。',
	'接続テストでBotがボイスチャンネルへ入れることを確認してから、送信を有効にします。',
];

const STUDIO_SEEN_KEY = 'fluxer-studio-tab-seen';

// ---- Small form primitives (plain inputs, theme CSS variables) ----

function Section(props: {title: string; id?: string; defaultOpen?: boolean; children: React.ReactNode}): React.ReactElement {
	return (
		<details id={props.id} className={styles.section} open={props.defaultOpen ?? false}>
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
	onChange: (checked: boolean) => void;
}): React.ReactElement {
	return (
		<label className={styles.checkLabel}>
			<input type="checkbox" checked={props.checked} onChange={(e) => props.onChange(e.target.checked)} />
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
	onChange: (value: number) => void;
}): React.ReactElement {
	return (
		<label className={styles.label}>
			{props.label}
			<input
				className={styles.numberInput}
				type="number"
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
}): React.ReactElement {
	return (
		<button
			type="button"
			aria-label={props.ariaLabel}
			className={props.big ? `${styles.button} ${styles.bigButton}` : styles.button}
			onClick={props.onClick}
		>
			{props.children}
		</button>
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
	// DAW inputs
	const [endpoints, setEndpoints] = useState<Array<ClassifiedEndpoint>>([]);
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
	const [scanStatus, setScanStatus] = useState('未スキャン');
	// Scenes
	const [newSceneName, setNewSceneName] = useState('');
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
	const [dirty, setDirty] = useState(false);
	const [savedText, setSavedText] = useState('');
	const [peaks, setPeaks] = useState<{voice: number; left: number; right: number} | null>(null);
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

	const update = useCallback(
		(mutate: (draft: StudioProfile) => void) => {
			versionRef.current += 1;
			setDirty(true);
			setProfile((prev) => {
				if (!prev) return prev;
				const next = structuredClone(prev);
				mutate(next);
				profileRef.current = next;
				return next;
			});
			scheduleAutosave();
		},
		[scheduleAutosave],
	);

	useEffect(
		() => () => {
			if (autosaveTimer.current != null) window.clearTimeout(autosaveTimer.current);
		},
		[],
	);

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
									setDirty(false);
					profileRef.current = result.profile;
					setDirty(false);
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
					? `音声エンジン: ${engine.ready ? '動作中' : '起動中…'}${engine.version ? ` v${engine.version}` : ''}${
							engine.platform ? ` (${engine.platform})` : ''
						}${engine.restartCount ? ` / 再起動 ${engine.restartCount} 回` : ''}${
							engine.levels
								? ` / レベル 声 ${engine.levels.voiceDb.toFixed(1)}dB Live L ${engine.levels.liveLeftDb.toFixed(1)}dB R ${engine.levels.liveRightDb.toFixed(1)}dB`
								: ''
						}`
					: '音声エンジン: 停止中（通話・共有・Discord送信で自動起動、通話外はCPU/メモリを占有しません）';
	const engineIsError = engineError || (engine != null && !engine.binaryPath) || (engine?.lastError != null && !engine.ready);
	const latencyText = engine?.latency
		? `VST3合計レイテンシ: ${engine.latency.totalMs.toFixed(2)}ms（${engine.latency.totalSamples} samples）${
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
		try {
			const s = await navigator.mediaDevices.getUserMedia({audio: true});
			s.getTracks().forEach((t) => t.stop());
		} catch {
			// Labels may stay blank without permission; classification still runs.
		}
		const devices = await navigator.mediaDevices.enumerateDevices();
		const inputs = devices
			.filter((d) => d.kind === 'audioinput')
			.map((d) => ({id: d.deviceId, name: d.label || '（名称不明の入力）', channels: 2}));
		const classified = await api.classifyEndpoints(inputs);
		setEndpoints(classified);
		setEndpointIndex(0);
		setMultiChecked(classified.map(() => false));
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
			const plan = await api.updateActivity({...next, studioUiVisible: true});
			setPowerText(powerPlanText(plan));
		} catch (error) {
			setPowerText(`電源プラン取得失敗: ${String(error)}`);
		}
	};

	const saveSettings = async (): Promise<void> => {
		const next = structuredClone(profile);
		next.voiceFx.bypassed = next.settings.voiceFxBypassed;
		next.voiceFx.dryWet = next.settings.voiceFxDryWet;
		next.voiceFx.processors = [
			{
				id: 'gate',
				kind: 'gate',
				enabled: next.settings.gateEnabled,
				params: {
					thresholdDb: next.settings.gateThresholdDb,
					attackMs: next.settings.gateAttackMs,
					holdMs: next.settings.gateHoldMs,
					releaseMs: next.settings.gateReleaseMs,
				},
			},
		];
		next.dawShare.channelPair = [next.settings.dawChannelPairStart, next.settings.dawChannelPairStart + 1];
		next.discord.gainDb = next.settings.discordGainDb;
		setProfile(next);
		await saveProfileNow('settings', next);
	};

	const resetSettings = async (): Promise<void> => {
		const next = structuredClone(profile);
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
		};
		setProfile(next);
		await saveProfileNow('settings', next);
	};

	const setSetting = <K extends keyof StudioSettings>(key: K, value: StudioSettings[K]): void => {
		update((draft) => {
			draft.settings[key] = value;
		});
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

	return (
		<SettingsTabContainer data-flx="user.studio-tab.settings-tab-container">
			<div className={styles.root}>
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
								別ウィンドウは廃止されました。DAW出力共有・ミキサー・VST3チェーン・シーン・Discord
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
						['VST3', 'studio-vst3'],
						['ゲート', 'studio-gate'],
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
						③ Application ID から招待URLを生成してサーバーへBotを追加 → ④ サーバーID／ボイスチャンネルIDを入力して保存 →
						⑤ 接続テスト。
					</Note>
					<p className={styles.note} role="status">
						接続状態: {discordConn}
						{tokenStatus ? ` ／ ${tokenStatus.text}` : ''}
					</p>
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
					<div className={styles.row}>
						<Btn
							onClick={() => {
								void api.discordInviteUrl(appId).then((result) => {
									setInviteUrl(result.ok ? (result.url ?? '') : (result.error ?? ''));
								});
							}}
						>
							招待URLを表示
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
						サーバーID
						<input className={styles.input} inputMode="numeric" value={guildId} onChange={(e) => setGuildId(e.target.value)} />
					</label>
					<label className={styles.label}>
						ボイスチャンネルID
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
									setDiscordConn('未接続（切断済み）');
									setMsg('discord', '切断しました。');
								});
							}}
						>
							切断
						</Btn>
					</div>
					{msg('discord')}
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
						<Btn onClick={() => void scanEndpoints()}>入力デバイスを検出</Btn>
					</div>
					<label className={styles.label}>
						DAW の出力を受け取る入力（単一選択プリセット）
						<select
							className={styles.select}
							value={endpointIndex}
							onChange={(e) => setEndpointIndex(Number(e.target.value))}
						>
							{endpoints.map((endpoint, i) => (
								<option key={endpoint.id + i} value={i}>
									{endpoint.name}
									{endpoint.hearsExclusiveDaw ? ' ★DAW対応' : ''}
								</option>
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
									setDirty(false);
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
					<Note>複数入力を同時に使う場合は下でチェックして適用してください。各入力がミキサーのソースになります。</Note>
					{endpoints.map((endpoint, i) => (
						<Check
							key={endpoint.id + i}
							label={`${endpoint.name}${endpoint.hearsExclusiveDaw ? ' ★DAW対応' : ''}`}
							checked={multiChecked[i] ?? false}
							onChange={(checked) =>
								setMultiChecked((prev) => prev.map((v, j) => (j === i ? checked : v)))
							}
						/>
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
									setDirty(false);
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
					<Note>既存の画面共有をベースに、範囲取り込みとアプリケーション音声取り込みを組み合わせます。シーンのソース配置は下の「シーン」で編集します。</Note>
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
					<Check label="アプリケーション音声を取り込む（プロセスループバック・自プロセス除外）" checked={settings.screenShareAppAudio ?? true} onChange={(v) => setSetting('screenShareAppAudio', v)} />
					<Check label="シーン合成を画面共有ソースにする" checked={settings.screenShareSceneSource ?? false} onChange={(v) => setSetting('screenShareSceneSource', v)} />
				</Section>

				<Section title="オーディオ共有（画面共有とは別枠）" defaultOpen>
					<Note>画面共有とは別枠の音声専用共有です。単独でも画面共有と同時でも使えます。入力は下のDAW出力共有・共有インプットで複数選択します。</Note>
					<Check label="オーディオ共有を有効化" checked={settings.audioShareEnabled ?? false} onChange={(v) => setSetting('audioShareEnabled', v)} />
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
						ソース毎のゲイン（数値表示）／パン／ミュート／ソロ／モニター／バス割当。変更は保存で即時エンジンへ反映されます。
					</Note>
					{profile.strips.map((strip, i) => {
						const src = profile.sources.find((s) => s.id === strip.sourceId);
						const patchStrip = (patch: Partial<ChannelStrip>): void =>
							update((draft) => {
								Object.assign(draft.strips[i]!, patch);
							});
						return (
							<div key={strip.sourceId + i} className={styles.card}>
								<strong>{src ? src.name : strip.sourceId}</strong>
								<label className={styles.label}>
									ゲイン dB
									<span className={styles.row}>
										<input
											className={styles.range}
											type="range"
											min={-60}
											max={12}
											step={0.5}
											value={strip.gainDb}
											onChange={(e) => patchStrip({gainDb: Number(e.target.value)})}
										/>
										<input
											className={styles.numberInput}
											type="number"
											min={-60}
											max={12}
											step={0.5}
											value={strip.gainDb}
											onChange={(e) => patchStrip({gainDb: Number(e.target.value)})}
										/>
									</span>
								</label>
								<RangeField
									label="パン"
									value={strip.pan}
									min={-1}
									max={1}
									step={0.05}
									valueLabel={Number(strip.pan).toFixed(2)}
									onChange={(v) => patchStrip({pan: v})}
								/>
								<div className={styles.row}>
									<Check label="ミュート" checked={strip.muted} onChange={(v) => patchStrip({muted: v})} />
									<Check label="ソロ" checked={strip.solo} onChange={(v) => patchStrip({solo: v})} />
									<Check label="モニター" checked={strip.monitor} onChange={(v) => patchStrip({monitor: v})} />
								</div>
								<RangeField
									label="モニター音量 dB"
									value={strip.monitorGainDb ?? 0}
									min={-60}
									max={12}
									step={0.5}
									valueLabel={`${strip.monitorGainDb ?? 0} dB`}
									onChange={(v) => patchStrip({monitorGainDb: v})}
								/>
								<label className={styles.label}>
									バス割当
									<select
										className={styles.select}
										value={strip.busAssignment}
										onChange={(e) =>
											patchStrip({busAssignment: e.target.value as ChannelStrip['busAssignment']})
										}
									>
										<option value="voice">声</option>
										<option value="mix">Mix</option>
										<option value="discord">Discord</option>
										<option value="monitor">モニター</option>
									</select>
								</label>
							</div>
						);
					})}
					<label className={styles.label}>
						マスター音量 dB
						<span className={styles.row}>
							<input
								className={styles.range}
								type="range"
								min={-60}
								max={12}
								step={0.5}
								value={settings.masterGainDb ?? 0}
								onChange={(e) => setSetting('masterGainDb', Number(e.target.value))}
							/>
							<input
								className={styles.numberInput}
								type="number"
								min={-60}
								max={12}
								step={0.5}
								value={settings.masterGainDb ?? 0}
								onChange={(e) => setSetting('masterGainDb', Number(e.target.value))}
							/>
						</span>
					</label>
					<Check
						label="マスター ミュート"
						checked={settings.masterMuted ?? false}
						onChange={(v) => setSetting('masterMuted', v)}
					/>
					<Note>内蔵処理はゲートのみのため、マスター リミッターはありません（必要ならVST3で）。</Note>
					<div className={styles.row}>
						<Btn onClick={() => void saveProfileNow('mixer')}>ミキサーを保存（即時反映）</Btn>
						<Btn
							onClick={() => {
								const next = structuredClone(profile);
								for (const strip of next.strips) {
									strip.gainDb = 0;
									strip.pan = 0;
									strip.muted = false;
									strip.solo = false;
									strip.monitor = false;
									strip.monitorGainDb = 0;
								}
								next.settings.masterGainDb = 0;
								next.settings.masterMuted = false;
								setProfile(next);
							profileRef.current = next;
								profileRef.current = next;
								void saveProfileNow('mixer', next);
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
								const next = structuredClone(profile);
								const name =
									presetName.trim() || `プリセット ${(next.settings.mixerPresets || []).length + 1}`;
								next.settings.mixerPresets = [
									...(next.settings.mixerPresets || []),
									{name, stripsJson: JSON.stringify(next.strips)},
								];
								setProfile(next);
							profileRef.current = next;
								profileRef.current = next;
								void saveProfileNow('mixer', next);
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
									const next = structuredClone(profile);
									next.strips = JSON.parse(preset.stripsJson) as Array<ChannelStrip>;
									setProfile(next);
							profileRef.current = next;
								profileRef.current = next;
									void saveProfileNow('mixer', next);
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

				<Section id="studio-vst3" title="VST3チェーン（最大16段）" defaultOpen>
					<Note>
						通話していない時は全プラグインがバイパス＋アンロードされ、CPU/メモリを占有しません。クラッシュしたプラグインはブラックリスト化され、その段だけバイパスされます。
					</Note>
					<div className={styles.scanCard}>
						<strong>VST3プラグイン スキャン</strong>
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
						<select
							className={styles.select}
							size={6}
							value={foundIndex}
							onChange={(e) => setFoundIndex(Number(e.target.value))}
						>
							{foundPlugins.map((plugin, i) => (
								<option key={plugin.path + i} value={i}>
									{plugin.name}
									{plugin.scanError ? `（エラー: ${plugin.scanError}）` : ''}
								</option>
							))}
						</select>
						<div className={styles.row}>
							<Btn
								onClick={() => {
									const found = foundPlugins[foundIndex];
									if (!found) return;
									if (profile.voiceFx.vst3Slots.length >= 16) {
										setMsg('vst3', '最大16段までです。', false);
										return;
									}
									update((draft) => {
										draft.voiceFx.vst3Slots.push({
											id: `slot-${Date.now()}`,
											classId: found.classId ?? null,
											name: found.name,
											path: found.path,
											enabled: true,
											bypassed: false,
											stateBase64: null,
										});
									});
								}}
							>
								選択したプラグインをチェーンに追加
							</Btn>
						</div>
					</div>
					{profile.voiceFx.vst3Slots.length ? (
						profile.voiceFx.vst3Slots.map((slot, i) => (
							<div key={slot.id + i} className={styles.card}>
								<div>
									{i + 1}. <strong>{slot.name}</strong> <span className={styles.note}>{slot.path}</span>
								</div>
								<div className={styles.row}>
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
									<Btn
										onClick={() =>
											update((draft) => {
												draft.voiceFx.vst3Slots[i]!.bypassed = !draft.voiceFx.vst3Slots[i]!.bypassed;
											})
										}
									>
										{slot.bypassed ? 'バイパス解除' : 'バイパス'}
									</Btn>
									<Btn
										ariaLabel={`${slot.name} を上へ移動`}
										onClick={() =>
											update((draft) => {
												if (i <= 0) return;
												const slots = draft.voiceFx.vst3Slots;
												[slots[i - 1], slots[i]] = [slots[i]!, slots[i - 1]!];
											})
										}
									>
										↑
									</Btn>
									<Btn
										ariaLabel={`${slot.name} を下へ移動`}
										onClick={() =>
											update((draft) => {
												const slots = draft.voiceFx.vst3Slots;
												if (i >= slots.length - 1) return;
												[slots[i + 1], slots[i]] = [slots[i]!, slots[i + 1]!];
											})
										}
									>
										↓
									</Btn>
									<Btn
										onClick={() => {
											if (profile.voiceFx.vst3Slots.length >= 16) {
												setMsg('vst3', '最大16段までです。', false);
												return;
											}
											update((draft) => {
												const copy = structuredClone(draft.voiceFx.vst3Slots[i]!);
												copy.id = `slot-${Date.now()}`;
												draft.voiceFx.vst3Slots.splice(i + 1, 0, copy);
											});
										}}
									>
										複製
									</Btn>
									<Btn
										onClick={() =>
											update((draft) => {
												draft.voiceFx.vst3Slots.splice(i, 1);
											})
										}
									>
										削除
									</Btn>
								</div>
							</div>
						))
					) : (
						<Note>プラグイン未追加</Note>
					)}
					<Note>
						{engine?.latency
							? `合計レイテンシ: ${engine.latency.totalMs.toFixed(2)}ms（${engine.latency.totalSamples} samples @48kHz）。Mix/画面共有とのズレ補正に使われます。`
							: '合計レイテンシはネイティブ音声エンジン接続時に申告・表示され、Mix/画面共有とのズレ補正に使われます。'}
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
									setDirty(false);
									profileRef.current = result.profile;
									setDirty(false);
								})
							}
						>
							ブラックリストを解除
						</Btn>
						<Btn onClick={() => void saveProfileNow('vst3')}>VST3チェーンを保存</Btn>
					</div>
					{msg('vst3')}
				</Section>

				<Section title="ルーティングマトリクス（入力→出力割当）">
					<Note>
						単一ユーザーの複数トラック／複数接続を活用し、入力ごとに個別トラックとして割り当てられます。出力バスを別の入力として再割当（サブミックス）も可能です。循環（フィードバック）経路は保存時に警告され無効化してください。
					</Note>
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
											if (input.id === output.id) return <td key={output.id}>—</td>;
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
														onChange={(e) =>
															upsertRoute(input.id, output.id, {
																enabled: true,
																gainDb: Number(e.target.value),
															})
														}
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
						テスト時は各機能を有効化して動作確認できます。有効化すると電源プランが切り替わり、VST3チェーン・DAWキャプチャ・Discord送信がアクティブになります。
					</Note>
					<Check
						label="通話中（VST3チェーン・Voice FX 有効）"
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
						デバイス サンプルレート（内部処理は常時48kHzステレオ）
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

				<Section id="studio-gate" title="ゲート設定（内蔵音声処理はゲートのみ）">
					<Note>
						ゲイン・HPF・EQ・コンプレッサー・リミッターは軽量化のため削除しました。それ以上はVST3チェーンで処理してください。
					</Note>
					<Check label="ゲート有効" checked={settings.gateEnabled} onChange={(v) => setSetting('gateEnabled', v)} />
					<NumField label="しきい値 dB" value={settings.gateThresholdDb} min={-80} max={0} onChange={(v) => setSetting('gateThresholdDb', v)} />
					<NumField label="アタック ms" value={settings.gateAttackMs} min={0} max={100} onChange={(v) => setSetting('gateAttackMs', v)} />
					<NumField label="ホールド ms" value={settings.gateHoldMs} min={0} max={1000} step={10} onChange={(v) => setSetting('gateHoldMs', v)} />
					<NumField label="リリース ms" value={settings.gateReleaseMs} min={10} max={2000} step={10} onChange={(v) => setSetting('gateReleaseMs', v)} />
					<Check
						label="ゲートをバイパス"
						checked={settings.voiceFxBypassed}
						onChange={(v) => setSetting('voiceFxBypassed', v)}
					/>
					<RangeField
						label="Dry/Wet"
						value={settings.voiceFxDryWet}
						min={0}
						max={1}
						step={0.05}
						valueLabel={settings.voiceFxDryWet.toFixed(2)}
						onChange={(v) => setSetting('voiceFxDryWet', v)}
					/>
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
