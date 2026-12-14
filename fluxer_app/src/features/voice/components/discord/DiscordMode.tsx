// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Discord mode: a dedicated full-screen view for operating the
 * official Discord Bot, reached from the prominent 「Discordモード」
 * button in the user area (not buried in settings). Token entry stays
 * in 設定＞スタジオ; everything else (login/status, servers/channels/
 * members, voice join/leave/send/receive, messages, moderation,
 * channel management, invites/emoji/events/webhooks, Bot DM) lives
 * here. 「← Fluxer」 returns to the normal UI; the mixer and
 * settings are untouched.
 *
 * Notifications are always-on while the app runs: the main process
 * logs the bot into the Gateway when a token is saved (fixed
 * invisible/offline presence, no activity, not a setting; token-only,
 * no hosting — closing the app takes the bot offline) and broadcasts
 * mention / Bot DM / voice events. The host below subscribes once,
 * badges the Discordモード button, toasts outside the mode, and a
 * click opens Discord mode at the relevant guild/channel.
 *
 * On web (bridge absent) the button/host render nothing.
 */

import styles from '@app/features/voice/components/discord/DiscordMode.module.css';
import {isStudioMixerOpen, StudioMixerButton} from '@app/features/voice/components/mixer/StudioMixerPanel';
import {ArrowLeftIcon, ChatCircleDotsIcon} from '@phosphor-icons/react';
import {clsx} from 'clsx';
import {useCallback, useEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';

// Layout is user state: section collapse choices persist across restarts.
function persistedDetailsOpen(key: string): boolean {
	try {return window.localStorage.getItem(`fluxer-discord-details-${key}`) === '1';} catch {return false;}
}
function persistDetailsOpen(key: string, event: {currentTarget: HTMLDetailsElement}): void {
	try {window.localStorage.setItem(`fluxer-discord-details-${key}`, event.currentTarget.open ? '1' : '0');} catch { /* layout persistence is best-effort */ }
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
interface DiscordMemberInfo {
	id: string;
	displayName: string;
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
	own?: boolean;
	pinned?: boolean;
	content: string;
	createdAt: string;
}
interface DiscordOverviewInfo {
	guildId: string;
	botPermissions: Array<string>;
	capabilities: Array<{
		id: string;
		labelJa: string;
		klass: string;
		available: boolean;
		reasonJa: string;
	}>;
	roles: Array<{id: string; name: string; position: number; memberCount: number | null; managed: boolean}>;
	emojis: Array<{id: string; name: string; animated: boolean}>;
	events: Array<{id: string; name: string; startsAt: string | null; channelId: string | null}>;
	webhooks: Array<{id: string; name: string; channelId: string | null}>;
	webhooksError: string | null;
	invites: Array<{code: string; channelId: string | null; uses: number | null; expiresAt: string | null}>;
	invitesError: string | null;
}
export interface DiscordNotificationInfo {
	id: string;
	kind: 'mention' | 'dm' | 'voice' | 'guild';
	title: string;
	body: string;
	guildId: string | null;
	channelId: string | null;
	createdAt: string;
}
interface DiscordModeApi {
	discordStatus(): Promise<{hasToken: boolean; decryptable: boolean; notificationsEnabled?: boolean}>;
	discordInviteUrl(applicationId: string, preset?: string): Promise<{ok: boolean; url?: string; error?: string}>;
	discordDisconnect(): Promise<unknown>;
	discordLogin(): Promise<DiscordActionResult<DiscordBotStateInfo>>;
	discordValidate(): Promise<DiscordActionResult<DiscordBotStateInfo & {guildNames: Array<string>}>>;
	discordState(): Promise<DiscordBotStateInfo>;
	discordGuilds(): Promise<DiscordActionResult<Array<DiscordGuildInfo>>>;
	discordChannels(guildId: string): Promise<DiscordActionResult<Array<DiscordChannelInfo>>>;
	discordMembers(guildId: string): Promise<DiscordActionResult<Array<DiscordMemberInfo>>>;
	discordJoinVoice(guildId: string, channelId: string): Promise<DiscordActionResult<DiscordBotStateInfo>>;
	discordLeaveVoice(): Promise<DiscordActionResult<DiscordBotStateInfo>>;
	discordSetSending(enabled: boolean): Promise<DiscordActionResult<DiscordBotStateInfo>>;
	discordSendMessage(channelId: string, content: string): Promise<DiscordActionResult<{messageId: string}>>;
	discordMessages(channelId: string, limit: number): Promise<DiscordActionResult<Array<DiscordMessageInfo>>>;
	discordOverview(guildId: string, full?: boolean): Promise<DiscordActionResult<DiscordOverviewInfo>>;
	discordAction(action: string, payload: unknown): Promise<DiscordActionResult<Record<string, unknown>>>;
	discordSetReceiving(enabled: boolean): Promise<DiscordActionResult<DiscordBotStateInfo>>;
	discordNotifications(): Promise<Array<DiscordNotificationInfo>>;
	onDiscordNotification(callback: (notification: DiscordNotificationInfo) => void): () => void;
}

export function getDiscordModeApi(): DiscordModeApi | null {
	try {
		const api = (window as unknown as {fluxerStudio?: Partial<DiscordModeApi>}).fluxerStudio;
		if (api != null && typeof api.discordState === 'function' && typeof api.discordGuilds === 'function') {
			return api as DiscordModeApi;
		}
	} catch {
		// Bridge access must never break the main UI.
	}
	return null;
}

// ---------------------------------------------------------------------------
// Module store: open state, jump target, notifications + unread badge.
// ---------------------------------------------------------------------------

interface DiscordModeTarget {
	guildId: string | null;
	channelId: string | null;
	kind: string | null;
}

const listeners = new Set<() => void>();
let modeOpen = false;
let modeTarget: DiscordModeTarget = {guildId: null, channelId: null, kind: null};
let notifications: Array<DiscordNotificationInfo> = [];
let unreadCount = 0;
let toast: DiscordNotificationInfo | null = null;
let toastTimer: number | null = null;
let subscribed = false;

function emit(): void {
	for (const listener of listeners) listener();
}

export function openDiscordMode(target?: Partial<DiscordModeTarget>): void {
	modeOpen = true;
	if (target != null) {
		modeTarget = {
			guildId: target.guildId ?? modeTarget.guildId,
			channelId: target.channelId ?? modeTarget.channelId,
			kind: target.kind ?? modeTarget.kind,
		};
	}
	unreadCount = 0;
	toast = null;
	emit();
}

export function isDiscordModeOpen(): boolean {
	return modeOpen;
}

export function closeDiscordMode(): void {
	modeOpen = false;
	emit();
}

function pushNotification(notification: DiscordNotificationInfo): void {
	if (notifications.some((entry) => entry.id === notification.id)) return;
	notifications = [notification, ...notifications].slice(0, 50);
	if (!modeOpen) {
		unreadCount += 1;
		toast = notification;
		if (toastTimer != null) window.clearTimeout(toastTimer);
		toastTimer = window.setTimeout(() => {
			toast = null;
			emit();
		}, 9000);
	}
	emit();
}

/** Subscribe to main-process Gateway notifications exactly once. */
function ensureNotificationSubscription(): void {
	if (subscribed) return;
	const api = getDiscordModeApi();
	if (api == null || typeof api.onDiscordNotification !== 'function') return;
	subscribed = true;
	api.onDiscordNotification((notification) => {
		if (notification != null && typeof notification.id === 'string') pushNotification(notification);
	});
	void api
		.discordNotifications()
		.then((recent) => {
			if (Array.isArray(recent)) {
				for (const entry of [...recent].reverse()) {
					if (!notifications.some((existing) => existing.id === entry.id)) {
						notifications = [entry, ...notifications].slice(0, 50);
					}
				}
				emit();
			}
		})
		.catch(() => undefined);
}

function useDiscordModeStore(): {
	open: boolean;
	target: DiscordModeTarget;
	notifications: Array<DiscordNotificationInfo>;
	unread: number;
	toast: DiscordNotificationInfo | null;
} {
	const [, setTick] = useState(0);
	useEffect(() => {
		const listener = () => setTick((tick) => tick + 1);
		listeners.add(listener);
		return () => {
			listeners.delete(listener);
		};
	}, []);
	return {open: modeOpen, target: modeTarget, notifications, unread: unreadCount, toast};
}

// ---------------------------------------------------------------------------
// Button (user area): prominent, labelled, with unread badge.
// ---------------------------------------------------------------------------

export function DiscordModeButton({className}: {className?: string}) {
	const {open, unread} = useDiscordModeStore();
	useEffect(() => {
		ensureNotificationSubscription();
	}, []);
	if (getDiscordModeApi() == null) return null;
	return (
		<button
			type="button"
			className={clsx(styles.modeButton, className)}
			onClick={() => (open ? closeDiscordMode() : openDiscordMode())}
			aria-label={`Discordモード${unread > 0 ? `（未読通知${unread}件）` : ''}`}
			aria-pressed={open}
			title="Discord Botを操作する画面へ移動します（通知は常時受け取ります）"
			data-flx="discord.mode-button"
		>
			<ChatCircleDotsIcon weight="bold" className={styles.modeButtonIcon} data-flx="discord.mode-button.icon" />
			<span data-flx="discord.mode-button.label">Discordモード</span>
			{unread > 0 && (
				<span className={styles.badge} data-flx="discord.mode-button.badge">
					{unread > 99 ? '99+' : unread}
				</span>
			)}
		</button>
	);
}

// ---------------------------------------------------------------------------
// Screen
// ---------------------------------------------------------------------------

// Renderer SWR: per-guild/channel instant display + background refresh.
const guildCache=new Map<string,{channels:Array<DiscordChannelInfo>;members:Array<DiscordMemberInfo>;overview:DiscordOverviewInfo|null}>();
const historyCache=new Map<string,Array<DiscordMessageInfo>>();
const inflight=new Map<string,Promise<unknown>>();
function dedupe<T>(key:string,fn:()=>Promise<T>):Promise<T>{const e=inflight.get(key) as Promise<T>|undefined;if(e)return e;const pr=fn().finally(()=>inflight.delete(key));inflight.set(key,pr);return pr;}
function capAvailable(overview: DiscordOverviewInfo | null, id: string): boolean {
	if (overview == null) return true;
	return overview.capabilities.find((cap) => cap.id === id)?.available ?? true;
}
function capReason(overview: DiscordOverviewInfo | null, id: string): string {
	return overview?.capabilities.find((cap) => cap.id === id)?.reasonJa ?? '';
}

function DiscordModeScreen() {
	const api = getDiscordModeApi();
	const {target, notifications: noticeList} = useDiscordModeStore();
	const [bot, setBot] = useState<DiscordBotStateInfo | null>(null);
	const [hasToken, setHasToken] = useState<boolean | null>(null);
	const [guilds, setGuilds] = useState<Array<DiscordGuildInfo>>([]);
	const [channels, setChannels] = useState<Array<DiscordChannelInfo>>([]);
	const [members, setMembers] = useState<Array<DiscordMemberInfo>>([]);
	const [overview, setOverview] = useState<DiscordOverviewInfo | null>(null);
	const [selGuild, setSelGuild] = useState('');
	const [selVoice, setSelVoice] = useState('');
	const [selText, setSelText] = useState('');
	const [selMember, setSelMember] = useState('');
	const [selRole, setSelRole] = useState('');
	const [selMessage, setSelMessage] = useState('');
	const [history, setHistory] = useState<Array<DiscordMessageInfo>>([]);
	const [draft, setDraft] = useState('');
	const [dmDraft, setDmDraft] = useState('');
	const [manualUserId, setManualUserId] = useState('');
	const [threadName, setThreadName] = useState('');
	const [newChannelName, setNewChannelName] = useState('');
	const [newChannelKind, setNewChannelKind] = useState<'text' | 'voice'>('text');
	const [timeoutMinutes, setTimeoutMinutes] = useState(10);
	const [slowmode, setSlowmode] = useState(0);
	const [invitePreset, setInvitePreset] = useState('basic');
	const [inviteUrl, setInviteUrl] = useState('');
	const [output, setOutput] = useState('');
	const [message, setMessage] = useState<{text: string; ok: boolean} | null>(null);
	const appliedTargetRef = useRef<string>('');

	const say = useCallback((text: string, ok = true) => setMessage({text, ok}), []);

	const refreshGuild = useCallback(
		async (guildId: string, fullOverview = false) => {
			if (api == null || !guildId) return;
			const cached = guildCache.get(guildId);
			if (cached) { setChannels(cached.channels); setMembers(cached.members); setOverview(cached.overview); }
			// Channels+members first (chat skeleton), overview core in
			// parallel; webhooks/invites/events only when fullOverview.
			const [nextChannels, nextMembers, nextOverview] = await dedupe(`guild:${guildId}:${fullOverview}`, () => Promise.all([
				api.discordChannels(guildId), api.discordMembers(guildId), api.discordOverview(guildId, fullOverview),
			]));
			const entry = {channels: nextChannels.ok ? nextChannels.data ?? [] : cached?.channels ?? [], members: nextMembers.ok ? nextMembers.data ?? [] : cached?.members ?? [], overview: nextOverview.ok ? nextOverview.data ?? null : cached?.overview ?? null};
			guildCache.set(guildId, entry);
			setChannels(entry.channels); setMembers(entry.members); setOverview(entry.overview);
			if (!nextChannels.ok && !cached) say(nextChannels.error ?? 'チャンネル取得に失敗しました。', false);
		},
		[api, say],
	);

	const refreshAll = useCallback(async () => {
		if (api == null) return;
		const [status, state] = await Promise.all([
			api.discordStatus().catch(() => null),
			api.discordState().catch(() => null),
		]);
		if (status != null) setHasToken(status.hasToken && status.decryptable);
		if (state != null) setBot(state);
		if (state?.loggedIn) {
			const nextGuilds = await api.discordGuilds();
			if (nextGuilds.ok) setGuilds(nextGuilds.data ?? []);
		}
	}, [api]);

	useEffect(() => {
		void refreshAll();
		const timer = window.setInterval(() => {
			void api
				?.discordState()
				.then(setBot)
				.catch(() => undefined);
		}, 3000);
		return () => window.clearInterval(timer);
	}, [api, refreshAll]);

	// Notification click target: select guild/channel once data allows.
	useEffect(() => {
		const key = `${target.guildId ?? ''}|${target.channelId ?? ''}|${target.kind ?? ''}`;
		if (key === '||' || appliedTargetRef.current === key) return;
		if (target.guildId != null && guilds.some((guild) => guild.id === target.guildId)) {
			appliedTargetRef.current = key;
			setSelGuild(target.guildId);
			void refreshGuild(target.guildId).then(() => {
				if (target.channelId != null) {
					setSelText(target.channelId);
					setSelVoice(target.channelId);
					void api
						?.discordMessages(target.channelId, 20)
						.then((result) => {
							if (result.ok) setHistory(result.data ?? []);
						})
						.catch(() => undefined);
				}
			});
		}
	}, [api, guilds, refreshGuild, target]);

	const loadHistory = useCallback(async (channelId: string) => {
		if (api == null || !channelId) return;
		const cached = historyCache.get(channelId);
		if (cached) setHistory(cached);
		const result = await dedupe(`history:${channelId}`, () => api.discordMessages(channelId, 20));
		if (result.ok) { historyCache.set(channelId, result.data ?? []); setHistory(result.data ?? []); }
	}, [api]);
	useEffect(() => { if (selText) void loadHistory(selText); }, [loadHistory, selText]);
	const runAction = useCallback(
		async (
			action: string,
			payload: Record<string, unknown>,
			confirmText: string | null,
			successText: string,
		): Promise<void> => {
			if (api == null) return;
			if (confirmText != null && !window.confirm(confirmText)) return;
			const result = await api.discordAction(action, payload);
			if (result.ok) {
				say(successText);
				const url = result.data?.url;
				setOutput(typeof url === 'string' ? url : '');
				if (selGuild) await refreshGuild(selGuild);
			} else {
				say(result.error ?? 'Botアクションに失敗しました。', false);
			}
		},
		[api, refreshGuild, say, selGuild],
	);

	if (api == null) return null;
	const textChannels = channels.filter((channel) => channel.kind === 'text');
	const voiceChannels = channels.filter((channel) => channel.kind === 'voice');
	const memberName = members.find((member) => member.id === selMember)?.displayName ?? selMember;
	const roleName = overview?.roles.find((role) => role.id === selRole)?.name ?? selRole;
	const channelName = channels.find((channel) => channel.id === selText)?.name ?? selText;
	const loggedIn = bot?.loggedIn ?? false;

	const actionButton = (
		label: string,
		capId: string,
		onClick: () => void,
		disabledExtra = false,
	) => {
		const available = capAvailable(overview, capId);
		return (
			<button
				type="button"
				className={styles.button}
				disabled={!available || disabledExtra}
				title={available ? label : capReason(overview, capId)}
				onClick={onClick}
				data-flx={`discord.mode.action.${capId}`}
			>
				{label}
			</button>
		);
	};

	return (
		<div className={styles.screen} role="dialog" aria-label="Discordモード" data-flx="discord.mode.screen">
			<header className={styles.header} data-flx="discord.mode.header">
				<button
					type="button"
					className={styles.backButton}
					onClick={closeDiscordMode}
					data-flx="discord.mode.back"
				>
					<ArrowLeftIcon weight="bold" data-flx="discord.mode.back.icon" />
					← Fluxer
				</button>
				<h2 className={styles.title} data-flx="discord.mode.title">
					Discord
				</h2>
				<StudioMixerButton className={styles.mixerButton} activeClassName={styles.mixerButtonActive} iconClassName={styles.mixerButtonIcon} />
				<span className={styles.status} role="status" data-flx="discord.mode.status">
					{loggedIn
						? `● ${bot?.botTag ?? 'Bot'}`
						: hasToken === false
							? '○'
							: '○'}
				</span>
			</header>
			<div className={styles.layout} data-flx="discord.mode.layout">
				<nav className={styles.rail} aria-label="サーバー" data-flx="discord.mode.rail">
					{guilds.map((guild) => (
						<button key={guild.id} type="button" title={guild.name} aria-label={guild.name} aria-current={selGuild === guild.id || undefined}
							className={selGuild === guild.id ? `${styles.railIcon} ${styles.railActive}` : styles.railIcon}
							onClick={() => { setSelGuild(guild.id); void refreshGuild(guild.id); }} data-flx="discord.mode.rail.guild">
							{guild.name.slice(0, 2)}
						</button>
					))}
				</nav>
				<aside className={styles.sidebar} aria-label="チャンネル" data-flx="discord.mode.sidebar">
					<div className={styles.sidebarHead}>{guilds.find((g) => g.id === selGuild)?.name ?? 'Discord'}</div>
					<div className={styles.category}>テキスト</div>
					{textChannels.map((channel) => (
						<button key={channel.id} type="button" title={channel.name} aria-current={selText === channel.id || undefined}
							className={selText === channel.id ? `${styles.channelRow} ${styles.channelActive}` : styles.channelRow}
							onClick={() => setSelText(channel.id)} data-flx="discord.mode.sidebar.text"># {channel.name}</button>
					))}
					<div className={styles.category}>ボイス</div>
					{voiceChannels.map((channel) => (
						<div key={channel.id}>
							<button type="button" title={channel.name} aria-current={selVoice === channel.id || undefined}
								className={selVoice === channel.id ? `${styles.channelRow} ${styles.channelActive}` : styles.channelRow}
								onClick={() => setSelVoice(channel.id)} data-flx="discord.mode.sidebar.voice">🔊 {channel.name}</button>
							{members.filter((m) => m.voiceChannelId === channel.id).map((m) => (
								<div key={m.id} className={styles.voiceMember} title={m.displayName}>
									<span className={styles.avatar}>{m.displayName.slice(0, 1)}</span>{m.displayName}
									{m.selfMute || m.serverMute ? <span aria-label="ミュート">🔇</span> : null}
									{m.selfDeaf ? <span aria-label="スピーカーミュート">🎧</span> : null}
								</div>
							))}
						</div>
					))}
					<div className={styles.userPanel} data-flx="discord.mode.user-panel">{loggedIn ? `● ${bot?.botTag ?? 'Bot'}` : '○ Bot'}</div>
			</aside>
			<div className={styles.body} data-flx="discord.mode.body">
				<div className={styles.channelHeader} data-flx="discord.mode.channel-header">
					<strong>{selText ? `# ${channelName}` : selVoice ? `🔊 ${voiceChannels.find((c)=>c.id===selVoice)?.name ?? ''}` : guilds.find((g)=>g.id===selGuild)?.name ?? 'Discord'}</strong>
					<span className={styles.note}>{bot?.voiceChannelId ? 'ボイス参加中' : ''}</span>
				</div>
				{bot?.voiceChannelId && (
					<div className={styles.callBar} data-flx="discord.mode.call-bar">
						{members.filter((m)=>m.voiceChannelId===bot.voiceChannelId).map((m)=>(<span key={m.id} className={styles.tile}><span className={styles.avatar}>{m.displayName.slice(0,1)}</span>{m.displayName}</span>))}
					</div>
				)}
				{history.length>0 && (
					<div className={styles.messageList} data-flx="discord.mode.message-list">
						{history.map((entry,i)=>(
							<div key={entry.id} className={styles.messageRow} onClick={()=>setSelMessage(entry.id)}>
								{(i===0||history[i-1]?.author!==entry.author)&&<div className={styles.messageAuthor}>{entry.author} <span className={styles.note}>{entry.createdAt?.slice(11,16)}</span></div>}
								<div>{entry.pinned?'📌 ':''}{entry.content||'（本文表示不可）'}</div>
							</div>))}
					</div>
				)}
				{message != null && (
					<p className={message.ok ? styles.ok : styles.error} role="status" data-flx="discord.mode.message">
						{message.text}
					</p>
				)}
				<section className={styles.card} data-flx="discord.mode.connection">
					<h3 className={styles.cardTitle}>接続</h3>
					<div className={styles.row}>
						<button
							type="button"
							className={styles.button}
							onClick={() =>
								void api.discordValidate().then(async (result) => {
									if (result.ok && result.data != null) {
										setBot(result.data);
										say(
											`接続テスト成功: ${result.data.botTag ?? 'Bot'}／参加サーバー${result.data.guildCount ?? 0}件${
												result.data.guildNames.length > 0 ? `（${result.data.guildNames.join('、')}）` : ''
											}`,
										);
										await refreshAll();
									} else {
										say(result.error ?? '接続テストに失敗しました。', false);
									}
								})
							}
							data-flx="discord.mode.validate"
						>
							テスト
						</button>
						<button
							type="button"
							className={`${styles.button} ${styles.primary}`}
							onClick={() =>
								void api.discordLogin().then(async (result) => {
									if (result.ok) {
										setBot(result.data ?? null);
										say('ログインしました。');
										await refreshAll();
									} else say(result.error ?? 'ログインに失敗しました。', false);
								})
							}
							data-flx="discord.mode.login"
						>
							ログイン
						</button>
						<button
							type="button"
							className={styles.button}
							onClick={() =>
								void api.discordDisconnect().then(() => {
									setBot(null);
									setGuilds([]);
									setChannels([]);
									setMembers([]);
									setOverview(null);
									say('切断しました（通知停止）。');
								})
							}
							data-flx="discord.mode.disconnect"
						>
							切断
						</button>
						<button type="button" className={styles.button} onClick={() => void refreshAll()} data-flx="discord.mode.refresh">
							更新
						</button>
					</div>
					<div className={styles.row}>
						<label className={styles.label}>
							招待
							<select
								className={styles.select}
								value={invitePreset}
								onChange={(event) => setInvitePreset(event.target.value)}
								data-flx="discord.mode.invite-preset"
							>
								<option value="basic">基本</option>
								<option value="moderation">モデレーション</option>
								<option value="management">管理</option>
							</select>
						</label>
						<button
							type="button"
							className={styles.button}
							onClick={() =>
								void api.discordInviteUrl(bot?.applicationId ?? '', invitePreset).then((result) => {
									if (result.ok) setInviteUrl(result.url ?? '');
									else say(result.error ?? '招待URLを生成できません。先に接続テストしてください。', false);
								})
							}
							data-flx="discord.mode.invite-url"
						>
							招待URL
						</button>
					</div>
					{inviteUrl !== '' && (
						<div className={styles.row}>
							<span className={styles.mono} data-flx="discord.mode.invite-url-text">
								{inviteUrl}
							</span>
							<button
								type="button"
								className={styles.button}
								onClick={() =>
									void navigator.clipboard
										.writeText(inviteUrl)
										.then(() => say('コピーしました。'))
										.catch(() => say('コピーに失敗しました。手動でコピーしてください。', false))
								}
								data-flx="discord.mode.invite-copy"
							>
								コピー
							</button>
						</div>
					)}
				</section>

				{noticeList.length > 0 && (
					<section className={styles.card} data-flx="discord.mode.notifications">
						<h3 className={styles.cardTitle}>通知</h3>
						<ul className={styles.list}>
							{noticeList.slice(0, 10).map((notice) => (
								<li key={notice.id}>
									<button
										type="button"
										className={styles.listButton}
										onClick={() =>
											openDiscordMode({guildId: notice.guildId, channelId: notice.channelId, kind: notice.kind})
										}
										data-flx="discord.mode.notification"
									>
										{notice.title}: {notice.body}
									</button>
								</li>
							))}
						</ul>
					</section>
				)}

				<section className={styles.card} data-flx="discord.mode.guild">
					<h3 className={styles.cardTitle}>サーバー</h3>
					{guilds.length === 0 ? (
						<p className={styles.note}>
							{loggedIn
								? 'サーバーなし（招待URLから追加）'
								: '未ログイン'}
						</p>
					) : (
						<label className={styles.label}>
							サーバー
							<select
								className={styles.select}
								value={selGuild}
								onChange={(event) => {
									const next = event.target.value;
									setSelGuild(next);
									setSelVoice('');
									setSelText('');
									setSelMember('');
									setHistory([]);
									if (next) void refreshGuild(next);
								}}
								data-flx="discord.mode.guild-select"
							>
								<option value="">—</option>
								{guilds.map((guild) => (
									<option key={guild.id} value={guild.id}>
										{guild.name}
										{guild.memberCount != null ? `（メンバー約${guild.memberCount}人）` : ''}
									</option>
								))}
							</select>
						</label>
					)}
					{members.length > 0 && (
						<details className={styles.details} open={persistedDetailsOpen('members')} onToggle={(e) => persistDetailsOpen('members', e)} data-flx="discord.mode.members-details"><summary>メンバー {members.length}</summary>
						<p className={styles.note} data-flx="discord.mode.members">
							メンバー:{' '}
							{members
								.slice(0, 30)
								.map(
									(member) =>
										`${member.displayName}${member.bot ? ' [Bot]' : ''}${
											member.voiceChannelName ? ` @${member.voiceChannelName}` : ''
										}${member.selfMute ? '（ミュート）' : ''}${member.serverMute ? '（サーバーミュート）' : ''}`,
								)
								.join('、')}
						</p></details>
					)}
					{overview != null && (
						<details className={styles.details} open={persistedDetailsOpen('overview')} onToggle={(e) => { persistDetailsOpen('overview', e); if (e.currentTarget.open && selGuild) void refreshGuild(selGuild, true); }}><summary>ロール・絵文字・招待</summary>
							<p className={styles.note} data-flx="discord.mode.overview">
								ロール: {overview.roles.map((role) => role.name).join('、') || 'なし'} ／ 絵文字:{' '}
								{overview.emojis.map((emoji) => emoji.name).join('、') || 'なし'} ／ イベント:{' '}
								{overview.events.map((event) => event.name).join('、') || 'なし'} ／ ウェブフック:{' '}
								{overview.webhooksError ?? (overview.webhooks.map((hook) => hook.name).join('、') || 'なし')} ／ 招待:{' '}
								{overview.invitesError ??
									(overview.invites.map((invite) => invite.code).join('、') || 'なし')}
							</p>
						</details>
					)}
				</section>

				{selGuild !== '' && (
					<>
						<section className={styles.card} data-flx="discord.mode.voice">
							<h3 className={styles.cardTitle}>ボイス</h3>
							<label className={styles.label}>
								ボイス
								<select
									className={styles.select}
									value={selVoice}
									onChange={(event) => setSelVoice(event.target.value)}
									data-flx="discord.mode.voice-select"
								>
									<option value="">—</option>
									{voiceChannels.map((channel) => (
										<option key={channel.id} value={channel.id}>
											{channel.name}
										</option>
									))}
								</select>
							</label>
							<p className={styles.note} role="status">
								参加中: {bot?.voiceChannelId ?? 'なし'} ／ Mix送信: {bot?.sending ? '中' : '停止'} ／ 受信:{' '}
								{bot?.receiving ? `中（${bot.receivedBytes ?? 0} bytes）` : '停止'}
							</p>
							<div className={styles.row}>
								<button
									type="button"
									className={styles.button}
									disabled={!selVoice}
									onClick={() => {
										const name = voiceChannels.find((channel) => channel.id === selVoice)?.name ?? selVoice;
										if (!window.confirm(`ボイスチャンネル「${name}」へBotが参加しますか？`)) return;
										void api.discordJoinVoice(selGuild, selVoice).then((result) => {
											if (result.ok) {
												setBot(result.data ?? null);
												say('参加しました（送信停止中）。');
											} else say(result.error ?? '参加に失敗しました。', false);
										});
									}}
									data-flx="discord.mode.voice-join"
								>
									参加
								</button>
								<button
									type="button"
									className={styles.button}
									onClick={() =>
										void api.discordLeaveVoice().then((result) => {
											setBot(result.data ?? null);
											say('ボイスから退出しました。');
										})
									}
									data-flx="discord.mode.voice-leave"
								>
									退出
								</button>
								<button
									type="button"
									className={styles.button}
									onClick={() => {
										const next = !(bot?.sending ?? false);
										if (next && !window.confirm('Mix音声の送信を開始しますか？')) return;
										void api.discordSetSending(next).then((result) => {
											if (result.ok) {
												setBot(result.data ?? null);
												say(next ? 'Mix音声送信を開始しました。' : 'Mix音声送信を停止しました。');
											} else say(result.error ?? '送信切替に失敗しました。', false);
										});
									}}
									data-flx="discord.mode.voice-send"
								>
									{bot?.sending ? 'Mix送信を停止' : 'Mix送信を開始'}
								</button>
								<button
									type="button"
									className={styles.button}
									onClick={() =>
										void api.discordSetReceiving(!(bot?.receiving ?? false)).then((result) => {
											if (result.ok) setBot(result.data ?? null);
											else say(result.error ?? '受信切替に失敗しました。', false);
										})
									}
									data-flx="discord.mode.voice-receive"
								>
									{bot?.receiving ? '受信 停止' : '受信'}
								</button>
							</div>
						</section>

						<section className={styles.card} data-flx="discord.mode.messages">
							<h3 className={styles.cardTitle}>メッセージ</h3>
							<label className={styles.label}>
								テキスト
								<select
									className={styles.select}
									value={selText}
									onChange={(event) => setSelText(event.target.value)}
									data-flx="discord.mode.text-select"
								>
									<option value="">—</option>
									{textChannels.map((channel) => (
										<option key={channel.id} value={channel.id}>
											#{channel.name}
											{channel.topic ? ` — ${channel.topic}` : ''}
										</option>
									))}
								</select>
							</label>
							<div className={styles.row}>
								<button
									type="button"
									className={styles.button}
									disabled={!selText}
									onClick={() =>
										void api.discordMessages(selText, 20).then((result) => {
											if (result.ok) {
												setHistory(result.data ?? []);
												say('履歴を取得しました。');
											} else say(result.error ?? '履歴取得に失敗しました。', false);
										})
									}
									data-flx="discord.mode.messages-load"
								>
									履歴
								</button>
							</div>
							{history.length > 0 && (
								<label className={styles.label}>
									対象
									<select
										className={styles.select}
										value={selMessage}
										onChange={(event) => setSelMessage(event.target.value)}
										data-flx="discord.mode.message-select"
									>
										<option value="">—</option>
										{history.map((entry) => (
											<option key={entry.id} value={entry.id}>
												{entry.pinned ? '📌 ' : ''}
												{entry.author}: {entry.content || '（本文表示不可）'}
											</option>
										))}
									</select>
								</label>
							)}
							<div className={styles.row}>
								{actionButton(
									'削除',
									'message-delete',
									() =>
										void runAction(
											'message-delete',
											{guildId: selGuild, channelId: selText, messageId: selMessage},
											'選択したメッセージを削除しますか？',
											'メッセージを削除しました。',
										),
									!selMessage,
								)}
								{actionButton(
									'ピン留め',
									'message-pin',
									() =>
										void runAction(
											'message-pin',
											{guildId: selGuild, channelId: selText, messageId: selMessage},
											null,
											'ピン留めしました。',
										),
									!selMessage,
								)}
								{actionButton(
									'ピン解除',
									'message-pin',
									() =>
										void runAction(
											'message-unpin',
											{guildId: selGuild, channelId: selText, messageId: selMessage},
											null,
											'ピンを解除しました。',
										),
									!selMessage,
								)}
							</div>
							<div className={styles.row}>
								<label className={styles.label}>
									スレッド名
									<input
										className={styles.input}
										value={threadName}
										onChange={(event) => setThreadName(event.target.value)}
										data-flx="discord.mode.thread-name"
									/>
								</label>
								{actionButton(
									'作成',
									'thread-create',
									() =>
										void runAction(
											'thread-create',
											{
												guildId: selGuild,
												channelId: selText,
												messageId: selMessage || undefined,
												name: threadName,
											},
											null,
											'スレッドを作成しました。',
										),
									!selText || !threadName,
								)}
							</div>
							<label className={styles.label}>
								本文
								<textarea
									className={styles.input}
									value={draft}
									maxLength={2000}
									onChange={(event) => setDraft(event.target.value)}
									data-flx="discord.mode.draft"
								/>
							</label>
							<button
								type="button"
								className={styles.button}
								disabled={!selText || draft.trim() === ''}
								onClick={() => {
									if (!window.confirm(`#${channelName} へBotとして投稿しますか？`)) return;
									void api.discordSendMessage(selText, draft).then((result) => {
										if (result.ok) {
											setDraft('');
											say('メッセージを送信しました。');
										} else say(result.error ?? '送信に失敗しました。', false);
									});
								}}
								data-flx="discord.mode.send"
							>
								送信
							</button>
						</section>

						<details className={styles.details} open={persistedDetailsOpen('moderation')} onToggle={(e) => persistDetailsOpen('moderation', e)} data-flx="discord.mode.moderation">
							<summary className={styles.cardTitle}>メンバー</summary>
							<label className={styles.label}>
								メンバー
								<select
									className={styles.select}
									value={selMember}
									onChange={(event) => setSelMember(event.target.value)}
									data-flx="discord.mode.member-select"
								>
									<option value="">—</option>
									{members.map((member) => (
										<option key={member.id} value={member.id}>
											{member.displayName}
											{member.isOwner ? '（所有者）' : ''}
											{member.voiceChannelName ? ` @${member.voiceChannelName}` : ''}
										</option>
									))}
								</select>
							</label>
							<label className={styles.label}>
								ロール
								<select
									className={styles.select}
									value={selRole}
									onChange={(event) => setSelRole(event.target.value)}
									data-flx="discord.mode.role-select"
								>
									<option value="">—</option>
									{(overview?.roles ?? []).map((role) => (
										<option key={role.id} value={role.id}>
											{role.name}
										</option>
									))}
								</select>
							</label>
							<div className={styles.row}>
								{actionButton(
									'キック',
									'kick',
									() =>
										void runAction(
											'member-kick',
											{guildId: selGuild, memberId: selMember},
											`「${memberName}」をキックしますか？`,
											'キックしました。',
										),
									!selMember,
								)}
								{actionButton(
									'BAN',
									'ban',
									() =>
										void runAction(
											'member-ban',
											{guildId: selGuild, memberId: selMember},
											`「${memberName}」をBANしますか？`,
											'BANしました。',
										),
									!selMember,
								)}
								<label className={styles.label}>
									分（0=解除）
									<input
										className={styles.input}
										type="number"
										min={0}
										max={40320}
										value={timeoutMinutes}
										onChange={(event) => setTimeoutMinutes(Number(event.target.value))}
										data-flx="discord.mode.timeout-minutes"
									/>
								</label>
								{actionButton(
									'適用',
									'timeout',
									() =>
										void runAction(
											'member-timeout',
											{guildId: selGuild, memberId: selMember, minutes: timeoutMinutes},
											`「${memberName}」へタイムアウト${timeoutMinutes}分を適用しますか？`,
											'タイムアウトを適用しました。',
										),
									!selMember,
								)}
							</div>
							<div className={styles.row}>
								{actionButton(
									'ロール付与',
									'role-assign',
									() =>
										void runAction(
											'role-add',
											{guildId: selGuild, memberId: selMember, roleId: selRole},
											`「${memberName}」へロール「${roleName}」を付与しますか？`,
											'ロールを付与しました。',
										),
									!selMember || !selRole,
								)}
								{actionButton(
									'ロール剥奪',
									'role-assign',
									() =>
										void runAction(
											'role-remove',
											{guildId: selGuild, memberId: selMember, roleId: selRole},
											`「${memberName}」からロール「${roleName}」を剥奪しますか？`,
											'ロールを剥奪しました。',
										),
									!selMember || !selRole,
								)}
								{actionButton(
									'移動',
									'member-move',
									() =>
										void runAction(
											'member-move',
											{guildId: selGuild, memberId: selMember, destinationChannelId: selVoice},
											`「${memberName}」を選択ボイスチャンネルへ移動しますか？`,
											'メンバーを移動しました。',
										),
									!selMember || !selVoice,
								)}
								{actionButton(
									'ボイス切断',
									'member-move',
									() =>
										void runAction(
											'member-disconnect',
											{guildId: selGuild, memberId: selMember},
											`「${memberName}」をボイスから切断しますか？`,
											'ボイスから切断しました。',
										),
									!selMember,
								)}
								{actionButton(
									'サーバーミュート',
									'server-mute',
									() => {
										const current = members.find((member) => member.id === selMember)?.serverMute ?? false;
										void runAction(
											'member-server-mute',
											{guildId: selGuild, memberId: selMember, muted: !current},
											`「${memberName}」のサーバーミュートを${current ? '解除' : '適用'}しますか？`,
											'サーバーミュートを切り替えました。',
										);
									},
									!selMember,
								)}
							</div>
						</details>

						<details className={styles.details} open={persistedDetailsOpen('channels')} onToggle={(e) => persistDetailsOpen('channels', e)} data-flx="discord.mode.channels">
							<summary className={styles.cardTitle}>チャンネル</summary>
							<div className={styles.row}>
								<label className={styles.label}>
									名前
									<input
										className={styles.input}
										value={newChannelName}
										onChange={(event) => setNewChannelName(event.target.value)}
										data-flx="discord.mode.new-channel-name"
									/>
								</label>
								<label className={styles.label}>
									種別
									<select
										className={styles.select}
										value={newChannelKind}
										onChange={(event) => setNewChannelKind(event.target.value as 'text' | 'voice')}
										data-flx="discord.mode.new-channel-kind"
									>
										<option value="text">テキスト</option>
										<option value="voice">ボイス</option>
									</select>
								</label>
								{actionButton(
									'作成',
									'channel-manage',
									() =>
										void runAction(
											'channel-create',
											{guildId: selGuild, name: newChannelName, kind: newChannelKind},
											null,
											'チャンネルを作成しました。',
										),
									!newChannelName,
								)}
							</div>
							<div className={styles.row}>
								<label className={styles.label}>
									低速（秒）
									<input
										className={styles.input}
										type="number"
										min={0}
										max={21600}
										value={slowmode}
										onChange={(event) => setSlowmode(Number(event.target.value))}
										data-flx="discord.mode.slowmode"
									/>
								</label>
								{actionButton(
									'適用',
									'channel-manage',
									() =>
										void runAction(
											'channel-edit',
											{guildId: selGuild, channelId: selText, slowmodeSeconds: slowmode},
											null,
											'チャンネルを編集しました。',
										),
									!selText,
								)}
								{actionButton(
									'削除',
									'channel-manage',
									() =>
										void runAction(
											'channel-delete',
											{guildId: selGuild, channelId: selText || selVoice},
											'選択したチャンネルを削除しますか？（取り消せません）',
											'チャンネルを削除しました。',
										),
									!selText && !selVoice,
								)}
								{actionButton(
									'招待',
									'invite-create',
									() =>
										void runAction(
											'invite-create',
											{guildId: selGuild, channelId: selText || selVoice},
											null,
											'招待リンクを作成しました（下に表示）。',
										),
									!selText && !selVoice,
								)}
								{actionButton(
									'Webhook',
									'webhook-manage',
									() =>
										void runAction(
											'webhook-create',
											{guildId: selGuild, channelId: selText, name: 'Fluxer'},
											'ウェブフックを作成しますか？URLは一度だけ表示されます。',
											'ウェブフックを作成しました（URLは下に一度だけ表示）。',
										),
									!selText,
								)}
							</div>
							{(overview?.webhooks ?? []).length > 0 && (
								<div className={styles.row}>
									{(overview?.webhooks ?? []).map((hook) => (
										<button
											key={hook.id}
											type="button"
											className={styles.button}
											disabled={!capAvailable(overview, 'webhook-manage')}
											title={capReason(overview, 'webhook-manage') || `ウェブフック「${hook.name}」を削除`}
											onClick={() =>
												void runAction(
													'webhook-delete',
													{guildId: selGuild, webhookId: hook.id},
													`ウェブフック「${hook.name}」を削除しますか？`,
													'ウェブフックを削除しました。',
												)
											}
											data-flx="discord.mode.webhook-delete"
										>
											ウェブフック削除: {hook.name}
										</button>
									))}
								</div>
							)}
							{output !== '' && (
								<p className={styles.mono} data-flx="discord.mode.output">
									{output}
								</p>
							)}
						</details>

						<details className={styles.details} open={persistedDetailsOpen('dm')} onToggle={(e) => persistDetailsOpen('dm', e)} data-flx="discord.mode.dm">
							<summary className={styles.cardTitle}>DM</summary>
							<label className={styles.label}>
								ユーザーID
								<input
									className={styles.input}
									inputMode="numeric"
									value={manualUserId}
									onChange={(event) => setManualUserId(event.target.value)}
									data-flx="discord.mode.dm-user-id"
								/>
							</label>
							<label className={styles.label}>
								本文
								<textarea
									className={styles.input}
									value={dmDraft}
									maxLength={2000}
									onChange={(event) => setDmDraft(event.target.value)}
									data-flx="discord.mode.dm-draft"
								/>
							</label>
							<button
								type="button"
								className={styles.button}
								disabled={(!selMember && !manualUserId) || dmDraft.trim() === ''}
								onClick={() => {
									const targetId = manualUserId || selMember;
									if (!window.confirm(`ユーザー ${targetId} へBot DMを送りますか？`)) return;
									void runAction(
										'dm-send',
										{guildId: selGuild, userId: targetId, content: dmDraft},
										null,
										'Bot DMを送信しました。',
									).then(() => setDmDraft(''));
								}}
								data-flx="discord.mode.dm-send"
							>
								送信
							</button>
						</details>
					</>
				)}
				<details className={styles.card} open={persistedDetailsOpen('bridge')} onToggle={(e) => persistDetailsOpen('bridge', e)} data-flx="discord.mode.bridge">
					<summary className={styles.cardTitle}>ブリッジ</summary>
					<div className={styles.row}>
						<input className={styles.input} placeholder="DiscordチャンネルID" id="bridge-discord" />
						<input className={styles.input} placeholder="FluxerチャンネルID" id="bridge-fluxer" />
						<select className={styles.input} id="bridge-kind"><option value="text">テキスト</option><option value="voice">ボイス</option></select>
						<button type="button" className={styles.button} onClick={() => {
							const d=(document.getElementById('bridge-discord') as HTMLInputElement)?.value.trim();
							const f=(document.getElementById('bridge-fluxer') as HTMLInputElement)?.value.trim();
							const k=(document.getElementById('bridge-kind') as HTMLSelectElement)?.value;
							if(!d||!f){say('両方のIDが必要です',false);return;}
							const key='fluxer-bridge-mappings'; const cur=JSON.parse(localStorage.getItem(key)??'[]');
							cur.push({id:`bridge-${Date.now()}`,discordGuildId:selGuild??'',discordChannelId:d,fluxerChannelId:f,kind:k,enabled:true,direction:'both'});
							localStorage.setItem(key,JSON.stringify(cur)); say('対応付けを追加しました');
						}}>追加</button>
					</div>
					<textarea className={styles.input} placeholder='テンプレートJSON [{"discordChannelId":"...","fluxerChannelId":"..."}]' id="bridge-template" rows={3} />
					<button type="button" className={styles.button} onClick={() => {
						try{const v=(document.getElementById('bridge-template') as HTMLTextAreaElement)?.value; const list=JSON.parse(v); const arr=Array.isArray(list)?list:list.mappings;
						localStorage.setItem('fluxer-bridge-mappings',JSON.stringify(arr.map((m:any)=>({...m,enabled:false})))); say('取り込みました（無効状態）');}catch{say('JSONが不正です',false);}
					}}>取り込み</button>
				</details>
			</div>
			<aside className={styles.memberList} aria-label="メンバー" data-flx="discord.mode.member-list">
				<div className={styles.category}>メンバー — {members.length}</div>
				{members.map((m) => (
					<button key={m.id} type="button" title={m.displayName} aria-current={selMember === m.id || undefined}
						className={selMember === m.id ? `${styles.memberRow} ${styles.memberActive}` : styles.memberRow}
						onClick={() => setSelMember(m.id)} data-flx="discord.mode.member">
						<span className={styles.avatar}>{m.displayName.slice(0, 1)}</span>
						<span>{m.displayName}</span>
						{m.voiceChannelId ? <span className={styles.presence} aria-label="ボイス参加中" /> : null}
					</button>
				))}
			</aside>
			</div>
		</div>
	);
}

// ---------------------------------------------------------------------------
// Host: mounted once (user area). Portal screen + outside-mode toast.
// ---------------------------------------------------------------------------

export function DiscordModeHost() {
	const {open, toast: currentToast} = useDiscordModeStore();
	useEffect(() => {
		ensureNotificationSubscription();
	}, []);
	useEffect(() => {
		if (!open) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === 'Escape' && !isStudioMixerOpen()) closeDiscordMode();
		};
		window.addEventListener('keydown', onKeyDown);
		return () => window.removeEventListener('keydown', onKeyDown);
	}, [open]);
	if (getDiscordModeApi() == null) return null;
	return (
		<>
			{open && createPortal(<DiscordModeScreen data-flx="discord.mode.portal" />, document.body)}
			{!open &&
				currentToast != null &&
				createPortal(
					<button
						type="button"
						className={styles.toast}
						onClick={() =>
							openDiscordMode({
								guildId: currentToast.guildId,
								channelId: currentToast.channelId,
								kind: currentToast.kind,
							})
						}
						data-flx="discord.mode.toast"
					>
						<strong>{currentToast.title}</strong>
						<span>{currentToast.body}</span>
							</button>,
					document.body,
				)}
		</>
	);
}
