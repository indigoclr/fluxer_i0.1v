// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Discord mode: a dedicated full-screen view for operating the
 * official Discord Bot, reached from the prominent 「Discordモード」
 * button in the user area. All Discord settings (token paste,
 * invite/intents, notifications, bridge, gain) live in this mode's
 * settings screen (gear); operation (login/status, servers/channels/
 * members, voice join/leave/send/receive, messages, moderation,
 * channel management, invites/emoji/events/webhooks, Bot DM) lives
 * here. 「Fluxer」 returns to the normal UI; the mixer and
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

import {TooltipWithKeybind} from '@app/features/ui/keybind_hint/KeybindHint';
import {Tooltip} from '@app/features/ui/tooltip/Tooltip';
import styles from '@app/features/voice/components/discord/DiscordMode.module.css';
import {groupDiscordChannels, groupUnreadCount} from '@app/features/voice/components/discord/DiscordChannelGroups';
import {isStudioMixerOpen, StudioMixerButton} from '@app/features/voice/components/mixer/StudioMixerPanel';
import {observeDocumentDynamicDisplay} from '@app/features/voice/studio/DynamicDisplayVisibility';
import {saveProfilePatch} from '@app/features/voice/studio/ProfilePatch';
import {getStudioUiState, loadStudioUiState, patchStudioUiState} from '@app/features/voice/studio/StudioUiState';
import {ArrowLeftIcon, ChatCircleDotsIcon, GearIcon} from '@phosphor-icons/react';
import {clsx} from 'clsx';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import type {KeyboardEvent as ReactKeyboardEvent} from 'react';
import {createPortal} from 'react-dom';

// Layout is user state: profile uiState is authoritative,
// localStorage is the synchronous startup cache/mirror.
function persistedDetailsOpen(key: string): boolean {
	const fromProfile = getStudioUiState()?.discordDetailsOpen?.[key];
	if (typeof fromProfile === 'boolean') return fromProfile;
	try {return window.localStorage.getItem(`fluxer-discord-details-${key}`) === '1';} catch {return false;}
}
function persistDetailsOpen(key: string, event: {currentTarget: HTMLDetailsElement}): void {
	patchStudioUiState({discordDetailsOpen: {[key]: event.currentTarget.open}});
	try {window.localStorage.setItem(`fluxer-discord-details-${key}`, event.currentTarget.open ? '1' : '0');} catch { /* layout persistence is best-effort */ }
}

// Display rule: names everywhere; raw IDs only inside the collapsed
// direct-ID detail inputs and in tooltips. User rows follow the
// Discord/Fluxer shape: avatar + display name + @username/status.
function Avatar({url, name, large = false}: {url?: string | null; name: string; large?: boolean}) {
	if (url) return <img className={large ? styles.avatarLarge : styles.avatarImg} src={url} alt="" loading="lazy" data-flx="discord.mode.avatar" />;
	return <span className={large ? styles.avatarLarge : styles.avatar} aria-hidden="true" data-flx="discord.mode.avatar-fallback">{name.slice(0, 1) || '?'}</span>;
}
function statusLabel(status: string | null | undefined): string | null {
	switch (status) {
		case 'online': return 'オンライン';
		case 'idle': return '退席中';
		case 'dnd': return '取り込み中';
		case 'offline': return 'オフライン';
		default: return null;
	}
}
function memberSubline(member: DiscordMemberInfo): string {
	const parts: Array<string> = [];
	if (member.username) parts.push(`@${member.username}`);
	const status = statusLabel(member.status);
	if (status) parts.push(status);
	else if (member.voiceChannelName) parts.push(`🔊 ${member.voiceChannelName}`);
	if (member.bot) parts.push('Bot');
	if (member.isOwner) parts.push('所有者');
	return parts.join(' ・ ');
}
function UserText({name, sub}: {name: string; sub?: string}) {
	return (
		<span className={styles.userText} data-flx="discord.mode.user-text">
			<span className={styles.userName}>{name}</span>
			{sub ? <span className={styles.userSub}>{sub}</span> : null}
		</span>
	);
}

interface DiscordActionResult<T> {
	ok: boolean;
	error?: string;
	data?: T;
}
interface DiscordBotStateInfo {
	loggedIn: boolean;
	botTag: string | null;
	botDisplayName?: string | null;
	botUsername?: string | null;
	botAvatarUrl?: string | null;
	botId?: string | null;
	applicationId?: string | null;
	guildCount?: number;
	presence?: string;
	voiceGuildId: string | null;
	voiceChannelId: string | null;
	voiceStatus?: 'idle' | 'connecting' | 'ready' | 'disconnected' | 'error';
	voiceError?: string | null;
	memberSync?: 'gateway' | 'rest';
	sending: boolean;
	receiving?: boolean;
	receivedBytes?: number;
	lastSpeakerId?: string | null;
	error: string | null;
}
interface DiscordGuildInfo {
	id: string;
	name: string;
	iconUrl?: string | null;
	memberCount: number | null;
}
interface DiscordChannelInfo {
	id: string;
	name: string;
	kind: 'text' | 'voice' | 'category' | 'other';
	topic?: string | null;
	slowmodeSeconds?: number | null;
	parentId?: string | null;
	position?: number | null;
}
interface DiscordMemberInfo {
	id: string;
	displayName: string;
	username?: string | null;
	avatarUrl?: string | null;
	status?: string | null;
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
	authorUsername?: string | null;
	authorAvatarUrl?: string | null;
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
	events: Array<{id: string; name: string; startsAt: string | null; channelId: string | null; channelName?: string | null}>;
	webhooks: Array<{id: string; name: string; channelId: string | null; channelName?: string | null}>;
	webhooksError: string | null;
	invites: Array<{code: string; channelId: string | null; channelName?: string | null; uses: number | null; expiresAt: string | null}>;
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
interface StudioProfileLike {
	discord: {
		applicationId: string | null;
		guildId: string | null;
		voiceChannelId: string | null;
		tokenSecretName: string;
		gainDb: number;
		notificationsEnabled?: boolean;
		autoLoginEnabled?: boolean;
	};
	revision?: number;
	[key: string]: unknown;
}
interface DiscordModeApi {
	getProfile(): Promise<{profile: StudioProfileLike} | StudioProfileLike>;
	saveProfile(profile: StudioProfileLike): Promise<{ok: boolean; error?: string; profile?: StudioProfileLike}>;
	updateProfile?(patch: unknown): Promise<unknown>;
	setDiscordToken(token: string): Promise<{ok: boolean; error?: string}>;
	clearDiscordToken(): Promise<unknown>;
	discordStatus(): Promise<{hasToken: boolean; decryptable: boolean; notificationsEnabled?: boolean; autoLoginEnabled?: boolean}>;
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
	settings?: boolean;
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
			settings: target.settings ?? false,
		};
	}
	unreadCount = 0;
	toast = null;
	emit();
}

export function openDiscordModeSettings(): void {
	openDiscordMode({settings: true});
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
				// Notifications that arrived before this renderer
				// subscribed (startup auto-login) count as unread and
				// toast like live ones; pushNotification dedupes ids
				// already received live.
				for (const entry of [...recent].reverse()) pushNotification(entry);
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
		<Tooltip
			text={() => (
				<TooltipWithKeybind label="Discordモード" action="studio_toggle_discord_mode" data-flx="discord.mode-button.tooltip" />
			)}
			data-flx="discord.mode-button.tooltip-wrap"
		>
		<button
			type="button"
			className={clsx(styles.modeButton, className)}
			onClick={() => (open ? closeDiscordMode() : openDiscordMode())}
			aria-label={`Discordモード${unread > 0 ? `（未読通知${unread}件）` : ''}`}
			aria-pressed={open}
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
		</Tooltip>
	);
}

// ---------------------------------------------------------------------------
// Screen
// ---------------------------------------------------------------------------

// Renderer SWR: per-guild/channel instant display + background refresh.
// Channels render first; members/overview load lazily behind them and
// never block the channel list. Fresh entries skip IPC entirely.
interface GuildCacheEntry {channels:Array<DiscordChannelInfo>;members:Array<DiscordMemberInfo>;overview:DiscordOverviewInfo|null;channelsAt:number;metaAt:number}
const guildCache=new Map<string,GuildCacheEntry>();
const CHANNEL_FRESH_MS=30_000;
const historyCache=new Map<string,Array<DiscordMessageInfo>>();
const historyGeneration=new Map<string,number>();
const inflight=new Map<string,Promise<unknown>>();
function dedupe<T>(key:string,fn:()=>Promise<T>):Promise<T>{const e=inflight.get(key) as Promise<T>|undefined;if(e)return e;const pr=fn().finally(()=>{if(inflight.get(key)===pr)inflight.delete(key);});inflight.set(key,pr);return pr;}
function capAvailable(overview: DiscordOverviewInfo | null, id: string): boolean {
	// Fail closed: unknown capability (overview not loaded yet, or id
	// absent from the matrix) must not enable destructive actions.
	if (overview == null) return false;
	return overview.capabilities.find((cap) => cap.id === id)?.available ?? false;
}
function capReason(overview: DiscordOverviewInfo | null, id: string): string {
	return overview?.capabilities.find((cap) => cap.id === id)?.reasonJa ?? '権限を確認中です。サーバーを選択して更新してください。';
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
	const [activeDm, setActiveDm] = useState('');
	const [contextMenu, setContextMenu] = useState<{x: number; y: number; messageId: string; pinned: boolean} | null>(null);
	const composerRef = useRef<HTMLTextAreaElement | null>(null);
	const messageListRef = useRef<HTMLDivElement | null>(null);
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
	// Settings screen (all Discord settings aggregate here).
	const [view, setView] = useState<'main' | 'settings'>('main');
	// Center operation/message panel is stored away by default on every
	// entry; selecting a channel/DM/voice (below) or the header toggle
	// opens it when needed. Manual collapse stays until the next selection.
	const [centerOpen, setCenterOpen] = useState(false);
	const [channelsLoading, setChannelsLoading] = useState(false);
	// Dynamic-display gate: while minimized/background, speaking/
	// status/member polls stop; Bot voice send/receive and Gateway
	// notifications keep running in main. Resume refreshes at once.
	const [displayVisible, setDisplayVisible] = useState(true);
	useEffect(() => observeDocumentDynamicDisplay(setDisplayVisible), []);
	const [dmExpanded, setDmExpanded] = useState(false);
	const [unreadByChannel, setUnreadByChannel] = useState<ReadonlyMap<string, number>>(new Map());
	const [collapsedCats, setCollapsedCats] = useState<ReadonlySet<string>>(() => {
		try { return new Set(JSON.parse(window.localStorage.getItem('fluxer-discord-collapsed-categories') ?? '[]') as Array<string>); } catch { return new Set(); }
	});
	useEffect(() => {
		void loadStudioUiState().then((state) => {
			if (Array.isArray(state.discordCollapsedCategories)) {
				setCollapsedCats(new Set(state.discordCollapsedCategories));
			}
		});
	}, []);
	const selGuildRef = useRef('');
	const seenNoticeIdsRef = useRef<Set<string> | null>(null);
	const [settingsCategory, setSettingsCategory] = useState<'connection' | 'invite' | 'notifications' | 'guide'>('connection');
	const [settingsSearch, setSettingsSearch] = useState('');
	const [tokenDraft, setTokenDraft] = useState('');
	const [tokenDecryptable, setTokenDecryptable] = useState<boolean | null>(null);
	const [appId, setAppId] = useState('');
	const [notificationsEnabled, setNotificationsEnabled] = useState(true);
	const [autoLoginEnabled, setAutoLoginEnabled] = useState(true);
	const [discordGainDb, setDiscordGainDb] = useState(0);
	const profileRef = useRef<StudioProfileLike | null>(null);

	useEffect(() => { if (target.settings) setView('settings'); else if (target.guildId != null || target.channelId != null) setView('main'); }, [target.settings, target.guildId, target.channelId]);
	useEffect(() => {
		if (view !== 'settings') return;
		const onKey = (event: KeyboardEvent) => {
			if (event.key === 'Escape') { event.stopPropagation(); setView('main'); }
		};
		window.addEventListener('keydown', onKey, true);
		return () => window.removeEventListener('keydown', onKey, true);
	}, [view]);

	const saveDiscordSettings = useCallback(async (mutate: (profile: StudioProfileLike) => void): Promise<boolean> => {
		if (api == null) return false;
		if (profileRef.current == null) {
			const loaded = await api.getProfile().catch(() => null);
			const profile = loaded != null && 'profile' in loaded ? loaded.profile : loaded;
			if (profile == null) { say('設定を読み込めませんでした。', false); return false; }
			profileRef.current = profile as StudioProfileLike;
		}
		const base = profileRef.current;
		const next = structuredClone(base);
		mutate(next);
		// Partial update + the one save contract ({ok, profile, ...}):
		// main used to return {profile, problems} with no ok, so every
		// Discord settings save reported failure and kept a stale base.
		const result = await saveProfilePatch(api, base, next).catch(() => null);
		if (result == null) return true;
		if (result.ok) { profileRef.current = result.profile; return true; }
		say(result.error ?? '保存に失敗しました。', false);
		return false;
	}, [api, say]);

	const loadDiscordSettings = useCallback(async () => {
		if (api == null) return;
		const [status, loaded] = await Promise.all([
			api.discordStatus().catch(() => null),
			api.getProfile().catch(() => null),
		]);
		if (status != null) { setHasToken(status.hasToken); setTokenDecryptable(status.decryptable); }
		const profile = (loaded != null && 'profile' in loaded ? loaded.profile : loaded) as StudioProfileLike | null;
		if (profile == null) return;
		profileRef.current = profile;
		setAppId(profile.discord.applicationId ?? '');
		setNotificationsEnabled(profile.discord.notificationsEnabled !== false);
		setAutoLoginEnabled(profile.discord.autoLoginEnabled !== false);
		setDiscordGainDb(profile.discord.gainDb ?? 0);
	}, [api, saveDiscordSettings]);
	useEffect(() => { if (view === 'settings') void loadDiscordSettings(); }, [loadDiscordSettings, view]);


	const refreshGuild = useCallback(
		async (guildId: string, fullOverview = false, force = false) => {
			if (api == null || !guildId) return;
			selGuildRef.current = guildId;
			const cached = guildCache.get(guildId);
			if (cached) { setChannels(cached.channels); setMembers(cached.members); setOverview(cached.overview); }
			const now = Date.now();
			// 1) Channels first and alone: the list must not wait for the
			// member list (REST pagination) or the overview. Fresh cache
			// skips IPC entirely; stale cache shows instantly (SWR).
			if (force || cached == null || now - cached.channelsAt > CHANNEL_FRESH_MS) {
				if (cached == null) setChannelsLoading(true);
				try {
					const nextChannels = await dedupe(`channels:${guildId}`, () => api.discordChannels(guildId));
					const entry: GuildCacheEntry = {
						channels: nextChannels.ok ? nextChannels.data ?? [] : cached?.channels ?? [],
						members: cached?.members ?? [],
						overview: cached?.overview ?? null,
						channelsAt: nextChannels.ok ? Date.now() : cached?.channelsAt ?? 0,
						metaAt: cached?.metaAt ?? 0,
					};
					guildCache.set(guildId, entry);
					if (selGuildRef.current === guildId) setChannels(entry.channels);
					if (!nextChannels.ok && cached == null) say(nextChannels.error ?? 'チャンネル取得に失敗しました。', false);
				} finally {
					if (selGuildRef.current === guildId) setChannelsLoading(false);
				}
			}
			// 2) Members + overview lazily in the background (deduped).
			const meta = guildCache.get(guildId);
			if (force || fullOverview || meta == null || Date.now() - meta.metaAt > CHANNEL_FRESH_MS) {
				void dedupe(`guild-meta:${guildId}:${fullOverview}`, async () => {
					const [nextMembers, nextOverview] = await Promise.all([
						api.discordMembers(guildId), api.discordOverview(guildId, fullOverview),
					]);
					const current = guildCache.get(guildId);
					const entry: GuildCacheEntry = {
						channels: current?.channels ?? [],
						members: nextMembers.ok ? nextMembers.data ?? [] : current?.members ?? [],
						overview: nextOverview.ok ? nextOverview.data ?? null : current?.overview ?? null,
						channelsAt: current?.channelsAt ?? 0,
						// Failure is not fresh for 30 s: retry after
						// ~3 s instead of serving the failure window.
						metaAt: nextMembers.ok && nextOverview.ok ? Date.now() : Date.now() - (CHANNEL_FRESH_MS - 3000),
					};
					guildCache.set(guildId, entry);
					if (selGuildRef.current === guildId) { setMembers(entry.members); setOverview(entry.overview); }
				}).catch(() => undefined);
			}
		},
		[api, say],
	);

	// Hover/focus prefetch on the server rail: warm the channel cache
	// before the click, without touching the visible selection.
	const prefetchGuild = useCallback((guildId: string) => {
		if (api == null || !guildId) return;
		const cached = guildCache.get(guildId);
		if (cached != null && Date.now() - cached.channelsAt <= CHANNEL_FRESH_MS) return;
		void dedupe(`channels:${guildId}`, () => api.discordChannels(guildId)).then((next) => {
			if (!next.ok) return;
			const current = guildCache.get(guildId);
			guildCache.set(guildId, {
				channels: next.data ?? [], members: current?.members ?? [],
				overview: current?.overview ?? null, channelsAt: Date.now(), metaAt: current?.metaAt ?? 0,
			});
		}).catch(() => undefined);
	}, [api]);

	// Member sync: gateway events invalidate the main-process cache;
	// this periodic refresh (channels stay fresh-skipped) picks the
	// changes up while the mode is open, REST mode included.
	useEffect(() => {
		if (!selGuild || !displayVisible) return;
		void refreshGuild(selGuild);
		const timer = window.setInterval(() => { void refreshGuild(selGuild); }, 30_000);
		return () => window.clearInterval(timer);
	}, [refreshGuild, selGuild, displayVisible]);

	// Unread per channel from live notifications (Fluxer bold + dot +
	// mention badge). History loaded at startup is not counted.
	useEffect(() => {
		if (seenNoticeIdsRef.current == null) {
			seenNoticeIdsRef.current = new Set(noticeList.map((notice) => notice.id));
			return;
		}
		const fresh = noticeList.filter((notice) => !seenNoticeIdsRef.current!.has(notice.id));
		for (const notice of fresh) seenNoticeIdsRef.current.add(notice.id);
		const counted = fresh.filter((notice) => notice.channelId != null && notice.channelId !== selText && notice.kind !== 'voice');
		if (counted.length === 0) return;
		setUnreadByChannel((previous) => {
			const next = new Map(previous);
			for (const notice of counted) next.set(notice.channelId!, (next.get(notice.channelId!) ?? 0) + 1);
			return next;
		});
	}, [noticeList, selText]);
	const clearUnread = useCallback((channelId: string) => {
		setUnreadByChannel((previous) => {
			if (!previous.has(channelId)) return previous;
			const next = new Map(previous);
			next.delete(channelId);
			return next;
		});
	}, []);
	const toggleCategory = useCallback((guildId: string, categoryId: string) => {
		setCollapsedCats((previous) => {
			const next = new Set(previous);
			const key = `${guildId}:${categoryId}`;
			if (next.has(key)) next.delete(key); else next.add(key);
			patchStudioUiState({discordCollapsedCategories: [...next]});
			try { window.localStorage.setItem('fluxer-discord-collapsed-categories', JSON.stringify([...next])); } catch { /* layout persistence is best-effort */ }
			return next;
		});
	}, []);

	const refreshAll = useCallback(async () => {
		if (api == null) return;
		const [status, state] = await Promise.all([
			api.discordStatus().catch(() => null),
			api.discordState().catch(() => null),
		]);
		if (status != null) { setHasToken(status.hasToken); setTokenDecryptable(status.decryptable); }
		if (state != null) setBot(state);
		if (state?.loggedIn) {
			const nextGuilds = await api.discordGuilds();
			if (nextGuilds.ok) setGuilds(nextGuilds.data ?? []);
		}
	}, [api]);

	useEffect(() => {
		if (!displayVisible) return;
		void refreshAll();
		const timer = window.setInterval(() => {
			void api
				?.discordState()
				.then(setBot)
				.catch(() => undefined);
		}, 3000);
		return () => window.clearInterval(timer);
	}, [api, refreshAll, displayVisible]);

	// Notification click target: select guild/channel once data allows.
	useEffect(() => {
		const key = `${target.guildId ?? ''}|${target.channelId ?? ''}|${target.kind ?? ''}`;
		if (key === '||' || appliedTargetRef.current === key) return;
		if (target.guildId != null && guilds.some((guild) => guild.id === target.guildId)) {
			appliedTargetRef.current = key;
			setSelGuild(target.guildId);
			void refreshGuild(target.guildId).then(() => {
				if (target.channelId != null) {
					const targetChannel = guildCache.get(target.guildId!)?.channels.find((c) => c.id === target.channelId);
					if (targetChannel?.kind === 'voice') setSelVoice(target.channelId);
					else setSelText(target.channelId);
					clearUnread(target.channelId);
					void api
						?.discordMessages(target.channelId, 20)
						.then((result) => {
							if (result.ok) setHistory(result.data ?? []);
						})
						.catch(() => undefined);
				}
			});
		}
	}, [api, clearUnread, guilds, refreshGuild, target]);

	const loadHistory = useCallback(async (channelId: string, force = false) => {
		if (api == null || !channelId) return;
		if (force) {
			historyCache.delete(channelId);
			historyGeneration.set(channelId, (historyGeneration.get(channelId) ?? 0) + 1);
		}
		const generation = historyGeneration.get(channelId) ?? 0;
		const cached = historyCache.get(channelId);
		if (cached) setHistory(cached);
		const result = await dedupe(`history:${channelId}:${generation}`, () => api.discordMessages(channelId, 20));
		if (result.ok && (historyGeneration.get(channelId) ?? 0) === generation) {
			historyCache.set(channelId, result.data ?? []);
			setHistory(result.data ?? []);
		}
	}, [api]);
	useEffect(() => { if (selText) void loadHistory(selText); }, [loadHistory, selText]);
	// Open the stored center panel when a destination is chosen (sidebar,
	// DM list, member double-click via openDm, or notification target).
	useEffect(() => { if (selText || selVoice || activeDm) setCenterOpen(true); }, [selText, selVoice, activeDm]);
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
				if (selGuild) {
					// Mutation: renderer cache must not serve the
					// pre-action state (main cache is invalidated
					// adapter-side; force past the fresh window).
					guildCache.delete(selGuild);
					await refreshGuild(selGuild, false, true);
				}
				if (action.startsWith('message-') && selText) {
					await loadHistory(selText, true);
				}
			} else {
				say(result.error ?? 'Botアクションに失敗しました。', false);
			}
		},
		[api, loadHistory, refreshGuild, say, selGuild, selText],
	);

	const sendChannel = useCallback(() => {
		if (api == null || !selText || draft.trim() === '') return;
		const content = draft;
		setDraft('');
		void api.discordSendMessage(selText, content).then((result) => {
			if (result.ok) { say('メッセージを送信しました。'); void loadHistory(selText, true); }
			else { setDraft(content); say(result.error ?? '送信に失敗しました。', false); }
		});
	}, [api, draft, loadHistory, say, selText]);
	const sendDm = useCallback(() => {
		const targetId = manualUserId || activeDm || selMember;
		if (!targetId || dmDraft.trim() === '') return;
		const content = dmDraft;
		setDmDraft('');
		void runAction('dm-send', {guildId: selGuild, userId: targetId, content}, null, 'Bot DMを送信しました。')
			.then(() => undefined)
			.catch(() => setDmDraft(content));
	}, [activeDm, dmDraft, manualUserId, runAction, selGuild, selMember]);
	// Fluxer composer feel: Enter sends, Shift+Enter newline, IME
	// composition Enter never sends (Japanese input safety).
	const composerKeyDown = (send: () => void) => (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
		if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
			event.preventDefault();
			send();
		}
	};
	const openDm = useCallback((memberId: string) => {
		setCenterOpen(true);
		setSelMember(memberId);
		setActiveDm(memberId);
		requestAnimationFrame(() => composerRef.current?.focus());
	}, []);
	// Arrow-key navigation like Fluxer lists (rail / sidebar / members).
	const navKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
		if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
		const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[data-nav="true"]'));
		const index = items.indexOf(document.activeElement as HTMLElement);
		if (index < 0) return;
		event.preventDefault();
		const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
			: Math.min(items.length - 1, Math.max(0, index + (event.key === 'ArrowDown' ? 1 : -1)));
		items[next]?.focus();
	};
	// Stick to the newest message like the Fluxer message list.
	useEffect(() => {
		const list = messageListRef.current;
		if (list != null) list.scrollTop = list.scrollHeight;
	}, [history, selText]);
	// Context menu closes on outside click / Esc (before mode Esc).
	useEffect(() => {
		if (contextMenu == null) return;
		const close = () => setContextMenu(null);
		const onKey = (event: KeyboardEvent) => {
			if (event.key === 'Escape') { event.stopPropagation(); close(); }
		};
		document.addEventListener('mousedown', close);
		window.addEventListener('keydown', onKey, true);
		return () => { document.removeEventListener('mousedown', close); window.removeEventListener('keydown', onKey, true); };
	}, [contextMenu]);

	if (api == null) return null;
	const textChannels = channels.filter((channel) => channel.kind === 'text');
	const voiceChannels = channels.filter((channel) => channel.kind === 'voice');
	const dmMember = members.find((member) => member.id === (activeDm || selMember));
	const memberName = dmMember?.displayName ?? members.find((member) => member.id === selMember)?.displayName ?? 'メンバー';
	const roleName = overview?.roles.find((role) => role.id === selRole)?.name ?? 'ロール';
	const channelName = channels.find((channel) => channel.id === selText)?.name ?? 'チャンネル';
	const voiceName = voiceChannels.find((channel) => channel.id === selVoice)?.name ?? 'ボイスチャンネル';
	const guildName = guilds.find((guild) => guild.id === selGuild)?.name ?? 'サーバー';
	const joinedVoiceName = channels.find((channel) => channel.id === bot?.voiceChannelId)?.name ?? 'ボイスチャンネル';
	const botName = bot?.botDisplayName ?? bot?.botUsername ?? 'Bot';
	const botSubline = [bot?.botUsername ? `@${bot.botUsername}` : null, 'オフライン表示'].filter(Boolean).join(' ・ ');
	const loggedIn = bot?.loggedIn ?? false;
	// Fluxer channel grouping: root, then categories in Discord
	// position order, exact position order inside each group.
	const channelGroups = useMemo(() => groupDiscordChannels(channels), [channels]);
	const membersByVoice = useMemo(() => {
		const map = new Map<string, Array<DiscordMemberInfo>>();
		for (const member of members) {
			if (member.voiceChannelId == null) continue;
			const list = map.get(member.voiceChannelId) ?? [];
			list.push(member);
			map.set(member.voiceChannelId, list);
		}
		return map;
	}, [members]);
	// DM list is capped for render speed on large servers; the active
	// DM always stays visible.
	const dmMembers = useMemo(() => {
		if (dmExpanded || members.length <= 20) return members;
		const head = members.slice(0, 20);
		const active = members.find((m) => m.id === activeDm);
		return active != null && !head.some((m) => m.id === active.id) ? [...head, active] : head;
	}, [activeDm, dmExpanded, members]);
	const renderChannelRow = (channel: DiscordChannelInfo) => {
		if (channel.kind === 'voice') {
			const occupants = membersByVoice.get(channel.id) ?? [];
			const joined = bot?.voiceChannelId === channel.id;
			return (
				<div key={channel.id}>
					<button type="button" title={channel.name} aria-current={selVoice === channel.id || undefined}
						aria-label={`ボイスチャンネル ${channel.name}${joined ? '（参加中）' : ''}${occupants.length > 0 ? `（${occupants.length}人）` : ''}`}
						className={selVoice === channel.id ? `${styles.channelRow} ${styles.channelActive}` : styles.channelRow}
						onClick={() => setSelVoice(channel.id)} data-nav="true" data-flx="discord.mode.sidebar.voice">
						<span className={styles.channelIcon} aria-hidden="true">🔊</span>
						<span className={styles.channelName}>{channel.name}</span>
						{joined ? <span className={styles.joinedBadge}>参加中</span> : occupants.length > 0 ? <span className={styles.occupantCount}>{occupants.length}</span> : null}
					</button>
					{occupants.map((m) => (
						<div key={m.id} className={styles.voiceMember} title={memberSubline(m) ? `${m.displayName}（${memberSubline(m)}）` : m.displayName}>
							<Avatar url={m.avatarUrl} name={m.displayName} />
							<UserText name={m.displayName} sub={m.username ? `@${m.username}` : undefined} />
							{m.selfMute || m.serverMute ? <span aria-label="ミュート">🔇</span> : null}
							{m.selfDeaf ? <span aria-label="スピーカーミュート">🎧</span> : null}
						</div>
					))}
				</div>
			);
		}
		const unread = unreadByChannel.get(channel.id) ?? 0;
		return (
			<button key={channel.id} type="button" title={channel.topic ? `${channel.name} — ${channel.topic}` : channel.name}
				aria-current={selText === channel.id || undefined}
				aria-label={`テキストチャンネル ${channel.name}${unread > 0 ? `（未読${unread}件）` : ''}`}
				className={`${styles.channelRow}${selText === channel.id ? ` ${styles.channelActive}` : ''}${unread > 0 && selText !== channel.id ? ` ${styles.channelUnread}` : ''}`}
				onClick={() => { setSelText(channel.id); setActiveDm(''); clearUnread(channel.id); }} data-nav="true" data-flx="discord.mode.sidebar.text">
				{unread > 0 && selText !== channel.id ? <span className={styles.unreadDot} aria-hidden="true" /> : null}
				<span className={styles.channelIcon} aria-hidden="true">#</span>
				<span className={styles.channelName}>{channel.name}</span>
				{unread > 0 ? <span className={styles.mentionBadge}>{unread > 99 ? '99+' : unread}</span> : null}
			</button>
		);
	};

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

	const settingsCategories = [
		{id: 'connection' as const, label: '接続', keywords: 'トークン API 貼り付け 保存 削除 テスト ID ゲイン'},
		{id: 'invite' as const, label: 'Bot招待', keywords: 'Bot招待 招待 URL 権限 プリセット サーバーへ追加'},
		{id: 'notifications' as const, label: '通知・自動ログイン', keywords: '通知 メンション DM ボイス 常時 自動ログイン 起動時ログイン'},
		{id: 'guide' as const, label: '案内', keywords: '手順 インテント Developer Portal 制限'},
	].filter((category) => settingsSearch.trim() === '' || `${category.label} ${category.keywords}`.includes(settingsSearch.trim()));
	// Search behaves like the main settings search: the visible category
	// follows the first match, and no match shows an empty state instead
	// of a category the search filtered out.
	useEffect(() => {
		if (settingsSearch.trim() === '') return;
		const first = settingsCategories[0];
		if (first != null && !settingsCategories.some((category) => category.id === settingsCategory)) {
			setSettingsCategory(first.id);
		}
	}, [settingsCategories, settingsCategory, settingsSearch]);

	const settingsScreen = (
		<div className={styles.settingsLayout} data-flx="discord.settings.layout">
			<nav className={styles.settingsNav} aria-label="Discord設定" data-flx="discord.settings.nav">
				<button type="button" className={styles.settingsBack} onClick={() => setView('main')} data-flx="discord.settings.back">
					<ArrowLeftIcon weight="bold" /> 戻る
				</button>
				<input className={styles.input} type="search" placeholder="設定を検索" aria-label="設定を検索"
					value={settingsSearch} onChange={(event) => setSettingsSearch(event.target.value)} data-flx="discord.settings.search" />
				<div className={styles.category}>Discord Bot</div>
				{settingsCategories.map((category) => (
					<button key={category.id} type="button" aria-current={settingsCategory === category.id || undefined}
						className={settingsCategory === category.id ? `${styles.channelRow} ${styles.channelActive}` : styles.channelRow}
						onClick={() => setSettingsCategory(category.id)} data-flx={`discord.settings.nav.${category.id}`}>
						{category.label}
					</button>
				))}
				<div className={styles.userPanel}><Avatar url={bot?.botAvatarUrl} name={botName} /><UserText name={loggedIn ? botName : 'Bot'} sub={loggedIn ? botSubline : '未ログイン'} /></div>
			</nav>
			<div className={styles.settingsBody} data-flx="discord.settings.body">
				{message != null && <p className={message.ok ? styles.ok : styles.error} role="status">{message.text}</p>}
				{settingsCategory === 'connection' && (
					<section className={styles.card} data-flx="discord.settings.connection">
						<h3 className={styles.settingsTitle}>接続</h3>
						<p className={styles.note} role="status">
							{hasToken ? (tokenDecryptable === false ? 'トークン保存済み（復号不可。再入力してください）' : 'トークン保存済み') : 'トークン未保存'}
							{loggedIn ? ` ／ ログイン中: ${botName}${bot?.botUsername ? `（@${bot.botUsername}）` : ''}` : ' ／ 未ログイン'}
						</p>
						<p className={styles.note}>トークンは暗号化保存。再表示・平文・ログなし。表示はオフライン固定。</p>
						<label className={styles.label}>Botトークン
							<input className={styles.input} type="password" autoComplete="off" placeholder="トークンを貼り付け"
								value={tokenDraft} onChange={(event) => setTokenDraft(event.target.value)} data-flx="discord.settings.token" />
						</label>
						<div className={styles.row}>
							<button type="button" className={`${styles.button} ${styles.primary}`} disabled={tokenDraft.trim() === ''}
								onClick={() => void api.setDiscordToken(tokenDraft.trim()).then(async (result) => {
									setTokenDraft('');
									if (result.ok) { say('トークンを保存しました。'); await loadDiscordSettings(); await refreshAll(); }
									else say(result.error ?? '保存に失敗しました。', false);
								})} data-flx="discord.settings.token-save">保存</button>
							<button type="button" className={styles.button} disabled={!hasToken}
								onClick={() => { if (!window.confirm('保存済みトークンを削除しますか？')) return;
									void api.clearDiscordToken().then(async () => { say('トークンを削除しました。'); await loadDiscordSettings(); await refreshAll(); });
								}} data-flx="discord.settings.token-delete">削除</button>
							<button type="button" className={styles.button}
								onClick={() => void api.discordValidate().then(async (result) => {
									if (result.ok && result.data != null) {
										setBot(result.data);
										if (result.data.applicationId) {
											setAppId(result.data.applicationId);
											await saveDiscordSettings((draft) => { draft.discord.applicationId = result.data?.applicationId ?? null; });
										}
										say(`接続テスト成功: ${result.data.botDisplayName ?? result.data.botUsername ?? 'Bot'}／参加サーバー${result.data.guildCount ?? 0}件`);
										await refreshAll();
									} else say(result.error ?? '接続テストに失敗しました。', false);
								})} data-flx="discord.settings.validate">接続テスト</button>
							<button type="button" className={styles.button}
								onClick={() => void api.discordDisconnect().then(async () => { setBot(null); setGuilds([]); setChannels([]); setMembers([]); setOverview(null); say('切断しました（自動ログイン抑制・通知停止）。'); await refreshAll(); })}
								data-flx="discord.settings.disconnect">切断</button>
						</div>
						<details className={styles.details} data-flx="discord.settings.direct-ids">
							<summary>詳細（Bot招待用ID）</summary>
							<p className={styles.note}>通常不要。サーバー／ボイスは一覧から名前で選択して参加。アプリIDは接続テストで自動保存。</p>
							<label className={styles.label}>アプリケーションID（Bot招待URL用・通常は自動）
								<input className={styles.input} inputMode="numeric" value={appId} onChange={(event) => setAppId(event.target.value)} data-flx="discord.settings.app-id" />
							</label>
						</details>
						<div className={styles.row}>
							<button type="button" className={styles.button}
								onClick={() => void saveDiscordSettings((draft) => {
									draft.discord.applicationId = appId.trim() || null;
								}).then((ok) => { if (ok) say('保存しました。'); })} data-flx="discord.settings.ids-save">アプリIDを保存</button>
						</div>
						<label className={styles.label}>Discord送信ゲイン（dB）
							<input className={styles.input} type="number" min={-60} max={12} step={0.5} value={discordGainDb}
								onChange={(event) => {
									const value = Math.max(-60, Math.min(12, Number(event.target.value) || 0));
									setDiscordGainDb(value);
									void saveDiscordSettings((draft) => { draft.discord.gainDb = value; });
								}} data-flx="discord.settings.gain" />
						</label>
					</section>
				)}
				{settingsCategory === 'invite' && (
					<section className={styles.card} data-flx="discord.settings.invite">
						<h3 className={styles.settingsTitle}>Bot招待</h3>
						<p className={styles.note}>Botをサーバーへ追加するURL。最小権限・管理者権限なし。チャンネル招待リンクは操作画面で作成。</p>
						<label className={styles.label}>プリセット
							<select className={styles.select} value={invitePreset} onChange={(event) => setInvitePreset(event.target.value)} data-flx="discord.settings.invite-preset">
								<option value="basic">基本（表示・送信・履歴・接続・発言）</option>
								<option value="moderation">モデレーション（＋削除／ピン／キック／BAN等）</option>
								<option value="management">管理（＋チャンネル／ウェブフック等）</option>
							</select>
						</label>
						<div className={styles.row}>
							<button type="button" className={styles.button}
								onClick={() => void api.discordInviteUrl(appId || bot?.applicationId || '', invitePreset).then((result) => {
									if (result.ok) setInviteUrl(result.url ?? '');
									else say(result.error ?? '生成不可。先に接続テスト。', false);
								})} data-flx="discord.settings.invite-url">Bot招待URLを表示</button>
							{inviteUrl !== '' && (
								<button type="button" className={styles.button}
									onClick={() => void navigator.clipboard.writeText(inviteUrl).then(() => say('コピーしました。')).catch(() => say('コピーに失敗しました。', false))}
									data-flx="discord.settings.invite-copy">コピー</button>
							)}
						</div>
						{inviteUrl !== '' && <p className={styles.mono}>{inviteUrl}</p>}
					</section>
				)}
				{settingsCategory === 'notifications' && (
					<section className={styles.card} data-flx="discord.settings.notifications">
						<h3 className={styles.settingsTitle}>通知・自動ログイン</h3>
						<label className={styles.label}>
							<span><input type="checkbox" checked={notificationsEnabled}
								onChange={(event) => {
									setNotificationsEnabled(event.target.checked);
									void saveDiscordSettings((draft) => { draft.discord.notificationsEnabled = event.target.checked; })
										.then((ok) => { if (ok) say(event.target.checked ? '通知を受け取ります。' : '通知を止めました。'); });
								}} data-flx="discord.settings.notifications-toggle" /> 通知を受け取る（バッジ・トースト）</span>
						</label>
						<label className={styles.label}>
							<span><input type="checkbox" checked={autoLoginEnabled}
								onChange={(event) => {
									setAutoLoginEnabled(event.target.checked);
									void saveDiscordSettings((draft) => { draft.discord.autoLoginEnabled = event.target.checked; })
										.then((ok) => { if (ok) say(event.target.checked ? '起動時に自動ログインします。' : '自動ログインを止めました（手動ログインは可）。'); });
								}} data-flx="discord.settings.auto-login-toggle" /> 起動時に自動ログイン</span>
						</label>
						<p className={styles.note}>通知と自動ログインは別設定。通知OFFでも自動ログインは止まらず、自動ログインOFFでも手動ログイン中は通知。参加・送信・投稿は明示操作のみ。切断で自動ログイン抑制。</p>
					</section>
				)}
				{settingsCategory === 'guide' && (
					<section className={styles.card} data-flx="discord.settings.guide">
						<h3 className={styles.settingsTitle}>案内</h3>
						<ol className={styles.guide}>
							<li>Developer Portalでアプリ作成。</li>
							<li>Bot追加→Reset Tokenをコピー。</li>
							<li>「接続」に貼付・保存・テスト。</li>
							<li>「Bot招待」URLでBotをサーバーへ追加。</li>
							<li>特権インテントは未要求（未承認要求はログイン失敗）。必要ならPortalで有効化。</li>
							<li>フレンド・自分のDM・グループDM不可。1:1は同サーバーへのBot DMのみ。</li>
							<li>一時チャット／サーバーなし。操作は参加＋権限のあるサーバー内のみ。</li>
						</ol>
					</section>
				)}
			</div>
		</div>
	);

	return (
		<div className={styles.screen} role="dialog" aria-label="Discordモード" data-flx="discord.mode.screen">
			<header className={styles.header} data-flx="discord.mode.header">
				<button
					type="button"
					className={styles.backButton}
					title="Fluxerへ戻る (Esc)"
					onClick={closeDiscordMode}
					data-flx="discord.mode.back"
				>
					<ArrowLeftIcon weight="bold" data-flx="discord.mode.back.icon" />
					Fluxer
				</button>
				<h2 className={styles.title} data-flx="discord.mode.title">
					Discord
				</h2>
				<Tooltip text={() => <TooltipWithKeybind label="Discord設定" action="studio_open_discord_settings" data-flx="discord.mode.settings-tooltip" />} data-flx="discord.mode.settings-tooltip-wrap">
					<button type="button" className={styles.mixerButton} aria-label="Discord設定"
						aria-pressed={view === 'settings'} onClick={() => setView(view === 'settings' ? 'main' : 'settings')} data-flx="discord.mode.settings-button">
						<GearIcon weight="bold" className={styles.mixerButtonIcon} />
					</button>
				</Tooltip>
				<Tooltip text={() => <TooltipWithKeybind label="ミキサー" action="studio_toggle_mixer" data-flx="discord.mode.mixer-tooltip" />} data-flx="discord.mode.mixer-tooltip-wrap">
					<StudioMixerButton className={styles.mixerButton} activeClassName={styles.mixerButtonActive} iconClassName={styles.mixerButtonIcon} />
				</Tooltip>
				<span className={styles.status} role="status" data-flx="discord.mode.status">
					{loggedIn ? `● ${botName}` : '○ 未ログイン'}
				</span>
			</header>
			{view === 'settings' ? settingsScreen : (
			<div className={centerOpen ? styles.layout : `${styles.layout} ${styles.layoutCenterCollapsed}`} data-flx="discord.mode.layout">
				<nav className={styles.rail} aria-label="サーバー" onKeyDown={navKeyDown} data-flx="discord.mode.rail">
					{guilds.map((guild) => (
						<button key={guild.id} type="button" title={guild.name} aria-label={guild.name} aria-current={selGuild === guild.id || undefined}
							className={selGuild === guild.id ? `${styles.railIcon} ${styles.railActive}` : styles.railIcon}
							onMouseEnter={() => prefetchGuild(guild.id)} onFocus={() => prefetchGuild(guild.id)}
							onClick={() => { setSelGuild(guild.id); setActiveDm(''); void refreshGuild(guild.id); }} data-nav="true" data-flx="discord.mode.rail.guild">
							{guild.iconUrl ? <img className={styles.railImg} src={guild.iconUrl} alt="" loading="lazy" /> : guild.name.slice(0, 2)}
						</button>
					))}
				</nav>
				<aside className={styles.sidebar} aria-label="チャンネル" onKeyDown={navKeyDown} data-flx="discord.mode.sidebar">
					<div className={styles.sidebarHead}>{guilds.find((g) => g.id === selGuild)?.name ?? 'Discord'}</div>
					<div className={styles.sidebarScroll} data-flx="discord.mode.sidebar.scroll">
					<div className={styles.category}>ダイレクトメッセージ</div>
					{dmMembers.map((m) => (
						<button key={`dm-${m.id}`} type="button" title={`${m.displayName}へBot DM`} aria-label={`${m.displayName}へBot DM`} aria-current={activeDm === m.id || undefined}
							className={activeDm === m.id ? `${styles.dmRow} ${styles.channelActive}` : styles.dmRow}
							onClick={() => openDm(m.id)} data-nav="true" data-flx="discord.mode.sidebar.dm">
							<Avatar url={m.avatarUrl} name={m.displayName} large />
							<UserText name={m.displayName} sub={memberSubline(m) || undefined} />
						</button>
					))}
					{members.length > 20 && (
						<button type="button" className={styles.channelRow} aria-expanded={dmExpanded}
							onClick={() => setDmExpanded((open) => !open)} data-flx="discord.mode.sidebar.dm-expand">
							{dmExpanded ? 'DM一覧を畳む' : `他${members.length - dmMembers.length}人を表示`}
						</button>
					)}
					{channelsLoading && channels.length === 0 ? (
						<div aria-label="チャンネル読み込み中" data-flx="discord.mode.sidebar.loading">
							{[0, 1, 2, 3, 4, 5].map((index) => <div key={index} className={styles.channelSkeleton} aria-hidden="true" />)}
						</div>
					) : channelGroups.map((group) => {
						const collapsed = group.id !== '' && collapsedCats.has(`${selGuild}:${group.id}`);
						const groupUnread = groupUnreadCount(group, unreadByChannel);
						const visible = collapsed
							? group.channels.filter((channel) =>
								channel.id === selText || channel.id === selVoice || channel.id === bot?.voiceChannelId || (unreadByChannel.get(channel.id) ?? 0) > 0)
							: group.channels;
						if (group.id === '' && group.channels.length === 0) return null;
						return (
							<div key={group.id || 'root'} data-flx="discord.mode.sidebar.group">
								{group.name != null && (
									<button type="button" className={styles.categoryHeader} aria-expanded={!collapsed}
										aria-label={`カテゴリ ${group.name}${collapsed ? '（折りたたみ中）' : ''}${groupUnread > 0 ? `（未読${groupUnread}件）` : ''}`}
										onClick={() => toggleCategory(selGuild, group.id)} data-nav="true" data-flx="discord.mode.sidebar.category">
										<span className={styles.categoryChevron} aria-hidden="true">{collapsed ? '▸' : '▾'}</span>
										<span className={styles.channelName}>{group.name}</span>
										{collapsed && groupUnread > 0 ? <span className={styles.mentionBadge}>{groupUnread > 99 ? '99+' : groupUnread}</span> : null}
									</button>
								)}
								{visible.map(renderChannelRow)}
							</div>
						);
					})}
					{selGuild !== '' && !channelsLoading && channels.length === 0 && (
						<p className={styles.note} data-flx="discord.mode.sidebar.empty">チャンネルがありません（Botの権限で見えない場合があります）。</p>
					)}
					</div>
					<div className={styles.userPanel} data-flx="discord.mode.user-panel"><Avatar url={bot?.botAvatarUrl} name={botName} /><UserText name={loggedIn ? botName : 'Bot'} sub={loggedIn ? botSubline : '未ログイン'} /><button type="button" className={styles.userPanelGear} aria-label="Discord設定" title="Discord設定" onClick={() => setView('settings')} data-flx="discord.mode.user-panel.settings"><GearIcon weight="bold" className={styles.mixerButtonIcon} /></button></div>
			</aside>
			<div className={centerOpen ? styles.body : `${styles.body} ${styles.bodyCollapsed}`} data-flx="discord.mode.body">
				<div className={styles.channelHeader} data-flx="discord.mode.channel-header">
					<strong>{activeDm ? `@ ${memberName}` : selText ? `# ${channelName}` : selVoice ? `🔊 ${voiceName}` : selGuild ? guildName : 'Discord'}</strong>
					<span className={styles.note}>{bot?.voiceChannelId ? `🔊 ${joinedVoiceName} に参加中` : ''}</span>
					<button type="button" className={`${styles.button} ${styles.centerToggle}`}
						aria-expanded={centerOpen} aria-controls="discord-mode-center"
						aria-label={centerOpen ? '中央の操作表示を格納' : '中央の操作表示を開く'}
						title={centerOpen ? '中央の操作表示を格納' : '中央の操作表示を開く'}
						onClick={() => setCenterOpen((open) => !open)} data-flx="discord.mode.center-toggle">
						{centerOpen ? '格納' : '操作を開く'}
					</button>
				</div>
				{message != null && (
					<p className={message.ok ? styles.ok : styles.error} role="status" data-flx="discord.mode.message">
						{message.text}
					</p>
				)}
				<div id="discord-mode-center" className={styles.centerContent} hidden={!centerOpen} data-flx="discord.mode.center">
				{bot?.voiceChannelId && (
					<div className={styles.callBar} data-flx="discord.mode.call-bar">
						{members.filter((m)=>m.voiceChannelId===bot.voiceChannelId).map((m)=>(<span key={m.id} className={styles.tile} title={memberSubline(m)}><Avatar url={m.avatarUrl} name={m.displayName} large /><UserText name={m.displayName} sub={memberSubline(m) || undefined} /></span>))}
					</div>
				)}
				{history.length>0 && (
					<div ref={messageListRef} className={styles.messageList} role="listbox" aria-label="メッセージ" data-flx="discord.mode.message-list">
						{history.map((entry,i)=>(
							<div key={entry.id} role="option" aria-selected={selMessage === entry.id} tabIndex={0}
								className={selMessage === entry.id ? `${styles.messageRow} ${styles.messageSelected}` : styles.messageRow}
								onClick={()=>setSelMessage(entry.id)}
								onKeyDown={(event) => {
									if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setSelMessage(entry.id); }
									if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
										event.preventDefault();
										const rows = Array.from(messageListRef.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? []);
										const index = rows.indexOf(event.currentTarget);
										rows[Math.min(rows.length - 1, Math.max(0, index + (event.key === 'ArrowDown' ? 1 : -1)))]?.focus();
									}
								}}
								onContextMenu={(event) => { event.preventDefault(); setSelMessage(entry.id); setContextMenu({x: event.clientX, y: event.clientY, messageId: entry.id, pinned: entry.pinned ?? false}); }}>
								<span className={styles.messageActions}>
									<button type="button" className={styles.messageAction} title={entry.pinned ? 'ピン解除' : 'ピン留め'} aria-label={entry.pinned ? 'ピン解除' : 'ピン留め'}
										disabled={!capAvailable(overview, 'message-pin')}
										onClick={(event) => { event.stopPropagation(); void runAction(entry.pinned ? 'message-unpin' : 'message-pin', {guildId: selGuild, channelId: selText, messageId: entry.id}, null, entry.pinned ? 'ピンを解除しました。' : 'ピン留めしました。'); }}>📌</button>
									<button type="button" className={styles.messageAction} title="削除" aria-label="削除"
										disabled={!capAvailable(overview, 'message-delete')}
										onClick={(event) => { event.stopPropagation(); void runAction('message-delete', {guildId: selGuild, channelId: selText, messageId: entry.id}, '選択したメッセージを削除しますか？', 'メッセージを削除しました。'); }}>🗑</button>
								</span>
								{(i===0||history[i-1]?.author!==entry.author)&&<div className={styles.messageAuthor}><Avatar url={entry.authorAvatarUrl} name={entry.author} /><span>{entry.author}</span>{entry.authorUsername&&entry.authorUsername!==entry.author?<span className={styles.userSub}>@{entry.authorUsername}</span>:null} <span className={styles.note}>{entry.createdAt?.slice(11,16)}</span></div>}
								<div>{entry.pinned?'📌 ':''}{entry.content||'（本文表示不可）'}</div>
							</div>))}
					</div>
				)}
				<section className={styles.card} data-flx="discord.mode.connection">
					<h3 className={styles.cardTitle}>接続</h3>
					<div className={styles.row}>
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
						<button type="button" className={styles.button} onClick={() => void refreshAll()} data-flx="discord.mode.refresh">
							更新
						</button>
						<button type="button" className={styles.button} onClick={() => { setSettingsCategory('connection'); setView('settings'); }} data-flx="discord.mode.connection-settings">
							接続設定（テスト・切断）
						</button>
					</div>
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
								? 'サーバーなし（設定＞Bot招待URLから追加）'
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
										`${member.displayName}${member.username ? `（@${member.username}）` : ''}${member.bot ? ' [Bot]' : ''}${
											member.voiceChannelName ? ` 🔊${member.voiceChannelName}` : ''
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
								{overview.events.map((event) => event.channelName ? `${event.name}（🔊 ${event.channelName}）` : event.name).join('、') || 'なし'} ／ ウェブフック:{' '}
								{overview.webhooksError ?? (overview.webhooks.map((hook) => hook.channelName ? `${hook.name}（#${hook.channelName}）` : hook.name).join('、') || 'なし')} ／ 招待:{' '}
								{overview.invitesError ??
									(overview.invites.map((invite) => `${invite.channelName ? `#${invite.channelName}` : 'チャンネル'}の招待${invite.uses != null ? `（${invite.uses}回使用）` : ''}`).join('、') || 'なし')}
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
								{bot?.voiceStatus === 'connecting' ? 'ボイス接続中…' : bot?.voiceStatus === 'ready' && bot?.voiceChannelId ? `参加中: 🔊 ${joinedVoiceName}` : bot?.voiceStatus === 'disconnected' ? 'ボイス切断（再接続中）' : '参加中: なし'} ／ Mix送信: {bot?.sending ? '中' : '停止'} ／ 受信:{' '}
								{bot?.receiving ? `中（${bot.receivedBytes ?? 0} bytes）` : '停止'}
							</p>
							{bot?.voiceError ? <p className={styles.error} role="alert" data-flx="discord.mode.voice-error">{bot.voiceError}</p> : null}
							<div className={styles.row}>
								<button
									type="button"
									className={styles.button}
									disabled={!selVoice || bot?.voiceStatus === 'connecting'}
									onClick={() => {
										const name = voiceName;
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
											{member.username ? `（@${member.username}）` : ''}
											{member.isOwner ? '（所有者）' : ''}
											{member.voiceChannelName ? ` 🔊${member.voiceChannelName}` : ''}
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
											{role.memberCount != null ? `（${role.memberCount}人）` : ''}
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
											`「${selText ? `# ${channelName}` : `🔊 ${voiceName}`}」を削除しますか？（取り消せません）`,
											'チャンネルを削除しました。',
										),
									!selText && !selVoice,
								)}
								{actionButton(
									'チャンネル招待リンク',
									'invite-create',
									() =>
										void runAction(
											'invite-create',
											{guildId: selGuild, channelId: selText || selVoice},
											null,
											'チャンネル招待リンクを作成しました（下に表示）。',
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
											ウェブフック削除: {hook.name}{hook.channelName ? `（#${hook.channelName}）` : ''}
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

						<details className={styles.details} open={persistedDetailsOpen('dm') || activeDm !== ''} onToggle={(e) => persistDetailsOpen('dm', e)} data-flx="discord.mode.dm">
							<summary className={styles.cardTitle}>DM</summary>
							{activeDm || selMember ? (
								<div className={styles.dmRecipient} data-flx="discord.mode.dm-recipient">
									<Avatar url={dmMember?.avatarUrl} name={memberName} large />
									<UserText name={memberName} sub={dmMember ? memberSubline(dmMember) || undefined : undefined} />
								</div>
							) : <p className={styles.note}>左のDM一覧かメンバー一覧で相手を選んでください</p>}
							<details className={styles.details}>
								<summary className={styles.note}>詳細（IDを直接指定）</summary>
								<label className={styles.label}>
									ユーザーID（任意・直接入力が優先）
									<input className={styles.input} inputMode="numeric" value={manualUserId}
										onChange={(event) => setManualUserId(event.target.value)} data-flx="discord.mode.dm-user-id" />
								</label>
							</details>
						</details>
					</>
				)}
				<div className={styles.composer} data-flx="discord.mode.composer">
					<textarea ref={composerRef} className={styles.composerInput} rows={Math.min(6, Math.max(1, (activeDm ? dmDraft : draft).split('\n').length))}
						value={activeDm ? dmDraft : draft} maxLength={2000}
						placeholder={activeDm ? `@${memberName}へメッセージを送信` : selText ? `#${channelName}へメッセージを送信` : 'チャンネルを選んでください'}
						aria-label={activeDm ? `${memberName}へのDM` : selText ? `#${channelName}へのメッセージ` : 'メッセージ'}
						disabled={!activeDm && !selText}
						onChange={(event) => (activeDm ? setDmDraft(event.target.value) : setDraft(event.target.value))}
						onKeyDown={composerKeyDown(activeDm ? sendDm : sendChannel)} data-flx="discord.mode.composer-input" />
					{(activeDm ? dmDraft : draft).length > 1800 && <span className={styles.charCount}>{(activeDm ? dmDraft : draft).length}/2000</span>}
					<button type="button" className={`${styles.button} ${styles.primary}`} title="送信（Enter）" aria-label="送信"
						disabled={(activeDm ? dmDraft : draft).trim() === '' || (!activeDm && !selText)}
						onClick={activeDm ? sendDm : sendChannel} data-flx="discord.mode.composer-send">送信</button>
				</div>
				</div>
			</div>
			<aside className={styles.memberList} aria-label="メンバー" onKeyDown={navKeyDown} data-flx="discord.mode.member-list">
				<div className={styles.category}>メンバー — {members.length}{bot?.memberSync === 'gateway' ? '（同期中）' : '（REST同期・ステータスは取得できた場合のみ）'}</div>
				{members.map((m) => (
					<button key={m.id} type="button" title={`${m.displayName}${memberSubline(m) ? `（${memberSubline(m)}）` : ''}`} aria-label={`${m.displayName}${memberSubline(m) ? `、${memberSubline(m)}` : ''}`} aria-current={selMember === m.id || undefined}
						className={selMember === m.id ? `${styles.memberRow} ${styles.memberActive}` : styles.memberRow}
						onClick={() => setSelMember(m.id)} onDoubleClick={() => openDm(m.id)} data-nav="true" data-flx="discord.mode.member">
						<Avatar url={m.avatarUrl} name={m.displayName} large />
						<UserText name={m.displayName} sub={memberSubline(m) || undefined} />
						{m.voiceChannelId ? <span className={styles.presence} aria-label="ボイス参加中" /> : m.status === 'online' ? <span className={styles.presence} aria-label="オンライン" /> : null}
					</button>
				))}
			</aside>
			</div>
			)}
			{contextMenu != null && (
				<div className={styles.contextMenu} role="menu" aria-label="メッセージ操作"
					style={{left: Math.min(contextMenu.x, window.innerWidth - 180), top: Math.min(contextMenu.y, window.innerHeight - 140)}}
					onMouseDown={(event) => event.stopPropagation()} data-flx="discord.mode.context-menu">
					<button type="button" role="menuitem" className={styles.contextMenuItem} autoFocus
						disabled={!capAvailable(overview, 'message-pin')}
						onClick={() => { const m = contextMenu; setContextMenu(null); void runAction(m.pinned ? 'message-unpin' : 'message-pin', {guildId: selGuild, channelId: selText, messageId: m.messageId}, null, m.pinned ? 'ピンを解除しました。' : 'ピン留めしました。'); }}>
						{contextMenu.pinned ? '📌 ピン解除' : '📌 ピン留め'}
					</button>
					<button type="button" role="menuitem" className={`${styles.contextMenuItem} ${styles.contextMenuDanger}`}
						disabled={!capAvailable(overview, 'message-delete')}
						onClick={() => { const m = contextMenu; setContextMenu(null); void runAction('message-delete', {guildId: selGuild, channelId: selText, messageId: m.messageId}, '選択したメッセージを削除しますか？', 'メッセージを削除しました。'); }}>
						🗑 削除
					</button>
				</div>
			)}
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
