// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Discord mode: a dedicated full-screen view for operating the
 * official Discord Bot, reached from the prominent 「Discordモード」
 * button in the user area. All Discord settings (token paste,
 * invite/intents, notifications, bridge, gain) live in this mode's
 * settings screen (user-panel gear), including the operation panel (login,
 * moderation, channel management, invites/emoji/events/webhooks,
 * thread creation, diagnostics) under 設定＞操作; the main screen is
 * pure chat (rail/sidebar, selected channel, voice tiles, messages
 * with reactions/embeds, composer, right member list). 「Fluxer」 returns to the normal UI.
 * Gate display scope: Gate 4 wires Discord voice send from the
 * same Master OUT as Fluxer (plus designated-output direct
 * audio share), so the send controls/gain are displayed; an
 * engine/Master failure while sending is shown explicitly as
 * no-send, never a raw-microphone bypass. Chat, settings,
 * voice join/leave and receive remain displayed because they
 * are wired, and connection lifecycle never depends on the
 * audio graph.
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

import Accessibility from '@app/features/accessibility/state/Accessibility';
import {useRovingFocusList} from '@app/features/app/hooks/useRovingFocusList';
import {SafeMarkdown} from '@app/features/messaging/components/markdown';
import {MarkdownContext} from '@app/features/messaging/components/markdown/renderers/RendererTypes';
import markupStyles from '@app/features/theme/styles/Markup.module.css';
import {TooltipWithKeybind} from '@app/features/ui/keybind_hint/KeybindHint';
import {Tooltip} from '@app/features/ui/tooltip/Tooltip';
import styles from '@app/features/voice/components/discord/DiscordMode.module.css';
import {discordChannelKindLabel, groupDiscordChannels, groupUnreadCount, isDiscordForumLike} from '@app/features/voice/components/discord/DiscordChannelGroups';
import {
	applyDiscordNotificationUnread, canDeleteDiscordMessage, clearDiscordDmUnreadThrough,
	clearDiscordUnread, clearDiscordUnreadThrough, clearDiscordVoiceUnread, discordHistoryProofsMatch,
	discordDmDraftKey, discordDmHistoryKey, discordDmUnread, mergeDiscordOverview, resolveDiscordDmSendTarget,
	discordDmUnreadAuthors, discordEmojiUrl, discordGuildUnread, discordMemberRoleColor,
	discordThreadsByParent, discordUnreadTotal, groupDiscordMembers, setDiscordLru,
	DiscordHistoryFlight, discordContextMenuItemAriaLabel, discordHistoryErrorPlacement,
	discordHistoryFailureBackoffUntilMs, discordHistoryPollDelayMs,
	discordHistoryProofState, discordHistoryQuietWaitMs, isDiscordHistoryGenerationCurrent,
	canEditDiscordMessage, discordMessageContentError, discordMessageEditDisabledReason,
	DISCORD_MESSAGE_MAX_LENGTH, DiscordMessageSendTracker, withDiscordMessageSendDeadline,
	normalizeDiscordContextMenuItems, formatDiscordNotificationLedgerDiagnostics,
	shouldShowDiscordMessageContentNote, splitDiscordEmoji, touchDiscordLru,
	type DiscordHistoryFetchProof, type DiscordHistoryRenderProof,
	type DiscordUnreadMap,
} from '@app/features/voice/components/discord/DiscordChatModel';
import {DiscordPushToTalkToggle} from '@app/features/voice/components/discord/DiscordPushToTalkToggle';
import {resolveDiscordVoiceActivation, resolveDiscordVoiceChatOpen, type DiscordVoiceGesture} from '@app/features/voice/components/discord/DiscordVoiceJoinBehavior';
import {
	DISCORD_RECEIVE_VOLUME_MAX, DISCORD_RECEIVE_VOLUME_STEP, DISCORD_RECEIVE_VOLUMES_STORAGE_KEY,
	discordReceiveVolumeFor, parseDiscordReceiveVolumes, serializeDiscordReceiveVolumes,
	setDiscordReceiveVolume, type DiscordReceiveVolumes,
} from '@app/features/voice/components/discord/DiscordReceiveVolume';
import {discordSendGateClosedText, discordSendUnavailableText} from '@app/features/voice/components/discord/DiscordVoiceSendState';
import {isStudioMixerOpen, StudioMixerButton} from '@app/features/voice/components/mixer/StudioMixerPanel';
import {isExplicitStudioVoiceMuted} from '@app/features/voice/engine/StudioVoiceGate';
import {
	isOverallVoiceMutedFromAppState, isPushToTalkGateKnownFromAppState, isPushToTalkGatedFromAppState, reportStudioVoiceGateState,
} from '@app/features/voice/engine/VoiceAudioControls';
import {getEffectiveAudioState} from '@app/features/voice/engine/VoiceEffectiveAudioState';
import {observeDocumentDynamicDisplay} from '@app/features/voice/studio/DynamicDisplayVisibility';
import {ensureFixedTrackInputVolumeMigrated} from '@app/features/voice/studio/FixedInputVolume';
import {
	getStandardMicSyncState, onStandardMicSyncChange, verifyStandardMicSync,
} from '@app/features/voice/studio/MicDeviceSync';
import {saveProfilePatch} from '@app/features/voice/studio/ProfilePatch';
import {getStudioUiState, loadStudioUiState, patchStudioUiState} from '@app/features/voice/studio/StudioUiState';
import {isDiscordVoiceSendUiVisible, isStudioMixerUiVisible} from '@app/features/voice/studio/StudioSendPolicy';
import {
	ArrowLeftIcon,
	BroadcastIcon,
	ChatCircleDotsIcon,
	ChatTeardropIcon,
	GearIcon,
	HashIcon,
	MicrophoneSlashIcon,
	PaperPlaneRightIcon,
	PencilIcon,
	PhoneDisconnectIcon,
	PushPinIcon,
	SmileyIcon,
	SpeakerHighIcon,
	SpeakerSlashIcon,
	TrashIcon,
	XIcon,
} from '@phosphor-icons/react';
import {clsx} from 'clsx';
import {useCallback, useEffect, useMemo, useRef, useState, type CSSProperties} from 'react';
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
function Avatar({url, name, large = false, status, speaking = false}: {url?: string | null; name: string; large?: boolean; status?: string | null; speaking?: boolean}) {
	const img = url
		? <img className={large ? styles.avatarLarge : styles.avatarImg} src={url} alt="" loading="lazy" data-flx="discord.mode.avatar" />
		: <span className={large ? styles.avatarLarge : styles.avatar} aria-hidden="true" data-flx="discord.mode.avatar-fallback">{name.slice(0, 1) || '?'}</span>;
	if (status == null && !speaking) return img;
	const dotClass = status === 'online' ? styles.presenceOnline : status === 'idle' ? styles.presenceIdle : status === 'dnd' ? styles.presenceDnd : styles.presenceOffline;
	return (
		<span className={`${styles.avatarWrap}${speaking ? ` ${styles.avatarSpeaking}` : ''}`} data-flx="discord.mode.avatar-wrap">
			{img}
			{status != null ? <span className={`${styles.presenceDot} ${dotClass}`} aria-hidden="true" /> : null}
		</span>
	);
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
	else if (member.voiceChannelName) parts.push(member.voiceChannelName);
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
	/** Named degradation alongside data (hidden-by-unknown channels). */
	warning?: string;
	data?: T;
	/** History: Discord 429 wait to honour before refetching. */
	retryAfterMs?: number;
	/** History freshness proof from main (SWR entry time). */
	historyFetchedAt?: number | null;
	historyFromCache?: boolean;
	historyStale?: boolean;
	historySessionGeneration?: number;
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
	messageContentEnabled?: boolean;
	guildMembersEnabled?: boolean;
	sending: boolean;
	/** Opus egress proof; '中' is claimed only when proven. */
	sendProof?: 'idle' | 'awaiting-opus' | 'proven' | 'failed';
	opusPacketsSent?: number;
	lastOpusSentAtMs?: number | null;
	daveTransitionId?: number | null;
	receiving?: boolean;
	receivedBytes?: number;
	receivedPcmBytes?: number;
	decodedPcmBytes?: number;
	receiveSinkFrames?: number;
	lastReceiveSinkAtMs?: number | null;
	lastDecodedPcmAtMs?: number | null;
	receiveRendererSinkFrames?: number;
	lastReceiveRendererSinkAtMs?: number | null;
	receiveRendererContextState?: string | null;
	receivePlaybackProof?: 'idle' | 'awaiting-sink' | 'proven' | 'stalled' | 'sink-failed' | 'deafened';
	receivePlaybackError?: string | null;
	receiveSinkFailures?: number;
	/** DM recipient-resolution proof counters from main, incl.
	 * failures per Discord REST code ('none' = no REST code). */
	dmResolveAttempts?: number;
	dmResolveSuccesses?: number;
	dmResolveFailures?: number;
	dmResolveFailuresByCode?: Record<string, number>;
	dmResolveProbeFailures?: number;
	dmResolveProbeFailuresByCode?: Record<string, number>;
	dmResolveLastFailureStage?: string | null;
	dmResolveLastFailureCode?: number | null;
	historyDegradedMessages?: number;
	historyDegradedFieldsByField?: Record<string, number>;
	historyGlobalRateLimitEvents?: number;
	globalRateLimitRemainingMs?: number;
	globalRateLimitBlockedSends?: number;
	/** Main-process channel prefetch counters (queue cap /
	 * session discards and warming failures, never silent). */
	prefetchQueuedCount?: number;
	prefetchDiscardedCount?: number;
	prefetchFailureCount?: number;
	/** History gate retained failure rows + cap evictions;
	 * collapsed active-429 rows are not GLOBAL 429 events. */
	historyFailureRowsRetained?: number;
	historyFailureRowsEvicted?: number;
	historyRateLimitRowsCollapsed?: number;
	swrBackgroundRefreshFailures?: number;
	sentPcmBytes?: number;
	playerStatus?: string | null;
	lastSpeakerId?: string | null;
	sentFrames?: number;
	sendPeakDb?: number;
	droppedSendBytes?: number;
	receivedPackets?: number;
	decodedPackets?: number;
	decodeErrors?: number;
	receivedLostPackets?: number;
	receivedReorderedPackets?: number;
	receivedLatePackets?: number;
	receivedPlcFrames?: number;
	receivePeakDb?: number;
	receiveUdpPackets?: number;
	receiveUdpReleasedPackets?: number;
	receiveSpeakingStarts?: number;
	receiveSubscriptions?: number;
	receiveReorderResyncs?: number;
	receiveUnknownSsrcPackets?: number;
	receiveUnknownSsrcHeldPackets?: number;
	receiveUnknownSsrcRecoveredPackets?: number;
	receiveUnknownSsrcExpiredPackets?: number;
	receiveFecRecoveredFrames?: number;
	receiveFecUnavailableFrames?: number;
	receiveFecPlcFrames?: number;
	receiveWorkletUnderrunFrames?: number;
	receiveWorkletReprimes?: number;
	receiveWorkletOverflowFrames?: number;
	receiveWorkletTrimmedFrames?: number;
	receiveWorkletNonFiniteSamples?: number;
	receiveContractFailure?: string | null;
	receiveDtxGapFrames?: number;
	receiveDeclaredLostFrames?: number;
	receiveAdaptiveWindowMs?: number;
	receiveJitterP95Ms?: number;
	receiveOpusPlcCapable?: boolean | null;
	receiveOpusPlcFrames?: number;
	receiveOpusPlcFallbackFrames?: number;
	receiveNackAvailable?: boolean;
	receiveRtcpPackets?: number;
	receiveUnrecoverableLostFrames?: number;
	receiveSanitizedNonFiniteSamples?: number;
	receiveSanitizedClippedSamples?: number;
	receiveArrivalStage?: string;
	receiveUserVolumes?: Record<string, number>;
	notificationLedger?: Record<string, number>;
	connectionStatus?: string;
	rejoinAttempts?: number;
	botSelfMute?: boolean;
	botSelfDeaf?: boolean;
	botServerMute?: boolean;
	botServerDeaf?: boolean;
	error: string | null;
}
/** Compact per-code counter text: '50007×2・none×1' or 'なし'. */
function formatDmResolveByCode(byCode: Record<string, number> | undefined): string {
	const entries = Object.entries(byCode ?? {});
	return entries.length === 0 ? 'なし' : entries.map(([code, count]) => `${code}×${count}`).join('・');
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
	kind: 'text' | 'voice' | 'category' | 'thread' | 'forum' | 'media' | 'other';
	channelType?: number | null;
	threadParentId?: string | null;
	messageCount?: number | null;
	topic?: string | null;
	slowmodeSeconds?: number | null;
	parentId?: string | null;
	position?: number | null;
	/** False when the Bot lacks ViewChannel (incl. overwrites): the
	 * channel must not appear at all (Fluxer/Discord convention). The
	 * adapter excludes these; the renderer also filters defensively. */
	viewable?: boolean;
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
interface DiscordEmbedInfo {
	title?: string | null;
	description?: string | null;
	url?: string | null;
	color?: number | null;
	authorName?: string | null;
	authorUrl?: string | null;
	authorIconUrl?: string | null;
	footerText?: string | null;
	footerIconUrl?: string | null;
	imageUrl?: string | null;
	thumbnailUrl?: string | null;
	fields?: Array<{name: string; value: string; inline?: boolean}>;
	timestamp?: string | null;
}
interface DiscordAttachmentInfo {
	name: string;
	url: string;
	contentType?: string | null;
	size?: number | null;
}
interface DiscordReactionInfo {
	emojiId: string | null;
	emojiName: string;
	animated: boolean;
	count: number;
	me: boolean;
}
interface DiscordMessageInfo {
	id: string;
	author: string;
	authorUsername?: string | null;
	authorAvatarUrl?: string | null;
	authorId?: string | null;
	own?: boolean;
	edited?: boolean;
	replyTo?: {author: string; content: string} | null;
	pinned?: boolean;
	content: string;
	createdAt: string;
	reactions?: Array<DiscordReactionInfo>;
	thread?: {id: string; name: string; messageCount: number | null} | null;
	embeds?: Array<DiscordEmbedInfo>;
	attachments?: Array<DiscordAttachmentInfo>;
	stickers?: Array<string>;
	/** Sub-fields degraded (unreadable/dropped) in main; shown
	 * on the row so empty never silently means unreadable. */
	degradedFields?: Array<string>;
}
const DISCORD_DEGRADED_FIELD_LABELS: Record<string, string> = {
	reactions: 'リアクション', attachments: '添付ファイル', embeds: '埋め込み',
	stickers: 'スタンプ', thread: 'スレッド', reply: '返信先',
	author: '投稿者', content: '本文', createdAt: '投稿時刻',
};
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
	roles: Array<{id: string; name: string; position: number; hoist?: boolean; color?: number | null; memberCount: number | null; managed: boolean}>;
	emojis: Array<{id: string; name: string; animated: boolean; url?: string}>;
	full?: boolean;
	events: Array<{id: string; name: string; startsAt: string | null; channelId: string | null; channelName?: string | null}>;
	eventsError?: string | null;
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
	authorId?: string | null;
	/** Voice notices only: join badges live, leave clears it. */
	voiceAction?: 'join' | 'leave' | null;
	voicePreviousChannelId?: string | null;
	createdAt: string;
	/** Persisted read/unread judgment (mention/DM/guild only;
	 * voice notices are non-retained and never carry it). */
	read?: boolean;
}
interface StudioProfileLike {
	discord: {
		applicationId: string | null;
		guildId: string | null;
		voiceChannelId: string | null;
		tokenSecretName: string;
		gainDb: number;
		notificationsEnabled?: boolean;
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
	discordStatus(): Promise<{hasToken: boolean; decryptable: boolean; notificationsEnabled?: boolean}>;
	discordInviteUrl(applicationId: string): Promise<{ok: boolean; url?: string; error?: string}>;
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
	discordMessages(channelId: string, limit: number, force?: boolean, explicit?: boolean): Promise<DiscordActionResult<Array<DiscordMessageInfo>>>;
	discordOverview(guildId: string, full?: boolean): Promise<DiscordActionResult<DiscordOverviewInfo>>;
	discordAction(action: string, payload: unknown): Promise<DiscordActionResult<Record<string, unknown>>>;
	discordSetReceiving(enabled: boolean): Promise<DiscordActionResult<DiscordBotStateInfo>>;
	discordNotifications(): Promise<Array<DiscordNotificationInfo>>;
	discordNotificationsMarkRead?(selector: {
		ids?: Array<string>; channelId?: string | null; authorId?: string | null; guildId?: string | null;
	}): Promise<{markedRead: number}>;
	engineStatus?(): Promise<{
		running?: boolean;
		ready?: boolean;
		lastError?: string | null;
		fixedInputError?: string | null;
	}>;
	onDiscordNotification(callback: (notification: DiscordNotificationInfo) => void): () => void;
	onDiscordMessageActivity?(callback: (channelId: unknown) => void): () => void;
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
	/** DM author for kind='dm' jumps (a DM has no guild to select). */
	authorId?: string | null;
	settings?: boolean;
}

const listeners = new Set<() => void>();
let modeOpen = false;
let modeTarget: DiscordModeTarget = {guildId: null, channelId: null, kind: null};
let notifications: Array<DiscordNotificationInfo> = [];
/**
 * Location badges live in the module store, not component state:
 * closing/reopening Discord mode (screen unmount) must retain
 * server/category/channel/DM badges until that exact target is
 * opened. Voice (VC) badges are non-retained: live only, never
 * replayed from history, cleared on voice leave / bot
 * leave/disconnect, and never persisted to disk, localStorage
 * or the profile (this map is renderer memory only). Opening
 * the mode alone clears nothing.
 */
let unreadByChannel: DiscordUnreadMap = new Map();
/** Destination currently open on screen (badge suppression).
 * Suppression requires the history actually painted (render
 * proof matching fetch proof) or, for voice notices, the
 * sidebar on screen; selection alone suppresses nothing. */
let openDestination: {
	channelId: string | null; dmAuthorId: string | null; voiceChannelId: string | null;
	historyVisible: boolean; sidebarVisible: boolean;
	renderedChannelId: string | null; renderedDmAuthorId: string | null;
} = {
	channelId: null,
	dmAuthorId: null,
	voiceChannelId: null,
	historyVisible: false,
	sidebarVisible: false,
	renderedChannelId: null,
	renderedDmAuthorId: null,
};
let toast: DiscordNotificationInfo | null = null;
/** Notifications toggle as last known by this renderer. History
 * replay must not resurrect badges/toasts while it is OFF, even
 * if main still holds pre-OFF history. Unknown = enabled (main
 * gates delivery/history authoritatively). */
let discordNotificationsEnabled = true;
function setDiscordNotificationsEnabled(enabled: boolean): void {
	discordNotificationsEnabled = enabled;
	if (!enabled) {
		// Turning OFF clears what is on screen too; saved settings
		// and the notification history itself are untouched.
		unreadByChannel = new Map();
		notifications = [];
		toast = null;
		if (toastTimer != null) window.clearTimeout(toastTimer);
		toastTimer = null;
		emit();
	}
}

function totalUnreadCount(): number {
	return discordUnreadTotal(unreadByChannel);
}

/** Report opened/on-screen targets to main's persisted
 * read/unread ledger so replay after restart/re-login never
 * re-badges what was already seen. Fire-and-forget: a failed
 * report only risks a stale badge, never blocks the UI. */
function reportDiscordNotificationsRead(selector: {
	ids?: Array<string>; channelId?: string | null; authorId?: string | null; guildId?: string | null;
}): void {
	// Flip the local list rows too, so ［未読］ matches the badge
	// in this session without waiting for a replay.
	const ids = selector.ids != null ? new Set(selector.ids) : null;
	let flipped = false;
	notifications = notifications.map((notice) => {
		if (notice.kind === 'voice' || notice.read === true) return notice;
		const match =
			(ids != null && ids.has(notice.id)) ||
			(selector.channelId != null && notice.channelId === selector.channelId) ||
			(selector.authorId != null && notice.kind === 'dm' && notice.authorId === selector.authorId) ||
			(selector.guildId != null && notice.kind === 'guild' && notice.guildId === selector.guildId);
		if (!match) return notice;
		flipped = true;
		return {...notice, read: true};
	});
	if (flipped) emit();
	try {
		void getDiscordModeApi()?.discordNotificationsMarkRead?.(selector)?.catch(() => null);
	} catch {
		// Bridge absence must never break badge clearing.
	}
}
/** Clear only the opened channel/voice/thread badge. */
function clearChannelBadge(channelId: string): void {
	reportDiscordNotificationsRead({channelId});
	const next = clearDiscordUnread(unreadByChannel, channelId);
	if (next !== unreadByChannel) {
		unreadByChannel = next;
		emit();
	}
}
/** Render-proof badge clear bounded by the fetch landing time
 * (see clearDiscordUnreadThrough): returns true only when no
 * badge for the destination remains, so the caller keeps its
 * pending clear armed for a newer proof when a post-snapshot
 * notice kept the badge. */
function clearChannelBadgeThrough(channelId: string, throughMs: number | null): boolean {
	const next = clearDiscordUnreadThrough(unreadByChannel, channelId, throughMs);
	if (next !== unreadByChannel) {
		unreadByChannel = next;
		emit();
		reportDiscordNotificationsRead({channelId});
	}
	return !unreadByChannel.has(channelId);
}
function clearDmBadgeThrough(authorId: string, throughMs: number | null): boolean {
	const next = clearDiscordDmUnreadThrough(unreadByChannel, authorId, throughMs);
	if (next !== unreadByChannel) {
		unreadByChannel = next;
		emit();
		reportDiscordNotificationsRead({authorId});
	}
	return discordDmUnread(unreadByChannel, authorId) === 0;
}
/** Clear only the guild-level (server added) badge for a guild. */
function clearGuildBadge(guildId: string): void {
	reportDiscordNotificationsRead({guildId});
	clearChannelBadge(`guild:${guildId}`);
}
/** Bot voice leave/disconnect: drop live voice badges (one
 * channel, or all when null) so none reappears stale; mention
 * badges on the same channel keep their own count. */
function clearVoiceBadges(channelId: string | null = null): void {
	const next = clearDiscordVoiceUnread(unreadByChannel, channelId);
	if (next !== unreadByChannel) {
		unreadByChannel = next;
		emit();
	}
}
/** Session clear. Default (logout/disconnect/login failure):
 * mention/DM/guild read/unread judgment is retained — badges
 * and the notice list survive the logged-out period, matching
 * main's persisted ledger; only live voice badges and the
 * toast go (VC non-retention). `full` (token deletion / Bot
 * identity change) drops everything, as main's ledger was
 * cleared with the token. */
function clearAllDiscordBadges(full: boolean = false): void {
	if (full) {
		unreadByChannel = new Map();
		notifications = [];
		seenNotificationIds.clear();
	} else {
		unreadByChannel = clearDiscordVoiceUnread(unreadByChannel);
	}
	toast = null;
	if (toastTimer != null) window.clearTimeout(toastTimer);
	toastTimer = null;
	emit();
}
function setOpenDestination(
	channelId: string | null,
	dmAuthorId: string | null,
	voiceChannelId: string | null = null,
	visibility: {
		historyVisible?: boolean; sidebarVisible?: boolean;
		renderedChannelId?: string | null; renderedDmAuthorId?: string | null;
	} = {},
): void {
	openDestination = {
		channelId, dmAuthorId, voiceChannelId,
		historyVisible: visibility.historyVisible === true,
		sidebarVisible: visibility.sidebarVisible === true,
		renderedChannelId: visibility.renderedChannelId ?? null,
		renderedDmAuthorId: visibility.renderedDmAuthorId ?? null,
	};
}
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
			authorId: target.authorId ?? modeTarget.authorId ?? null,
			settings: target.settings ?? false,
		};
	}
	// Opening the mode clears no badge. A jump target's badge is
	// cleared by the screen only once that exact channel/DM/guild
	// is actually selected (data may still be loading, or the
	// target may be unreachable); every other location badge is
	// retained until its own target is opened.
	toast = null;
	emit();
}

export function openDiscordModeSettings(): void {
	openDiscordMode({settings: true});
}

export function isDiscordModeOpen(): boolean {
	return modeOpen;
}

// Assigned navigation/focus keybinds (standard shortcuts ship unassigned;
// the user builds their own) act on Discord mode while it is open instead
// of navigating the Fluxer UI hidden behind it. The screen registers the
// handler; defaultHandlers consults it first.
export type DiscordNavAction =
	| 'nav_channel_next' | 'nav_channel_prev'
	| 'nav_guild_next' | 'nav_guild_prev'
	| 'nav_unread_next' | 'nav_unread_prev'
	| 'nav_mention_next' | 'nav_mention_prev'
	| 'focus_composer' | 'open_context_menu';
let discordNavHandler: ((action: DiscordNavAction) => boolean) | null = null;
export function requestDiscordNav(action: DiscordNavAction): boolean {
	if (!modeOpen || discordNavHandler == null) return false;
	try { return discordNavHandler(action); } catch { return false; }
}

export function closeDiscordMode(): void {
	modeOpen = false;
	emit();
}

/** Ids already badged (live or startup history). Kept apart from
 * the capped notification list so a replayed history entry whose
 * list row was evicted cannot badge twice. Bounded FIFO. */
const seenNotificationIds = new Set<string>();
const SEEN_NOTIFICATION_CAP = 200;

function pushNotification(notification: DiscordNotificationInfo, replayedHistory: boolean = false): void {
	if (!discordNotificationsEnabled) return;
	if (seenNotificationIds.has(notification.id)) return;
	seenNotificationIds.add(notification.id);
	while (seenNotificationIds.size > SEEN_NOTIFICATION_CAP) {
		const oldest = seenNotificationIds.values().next().value as string;
		seenNotificationIds.delete(oldest);
	}
	// Voice notices are non-retained: a history replay (renderer
	// restart / late subscription) must not resurrect a VC badge,
	// list row or toast. The id stays in the seen set above so a
	// repeated replay cannot revive it either.
	if (replayedHistory && notification.kind === 'voice') return;
	// A notice already judged read in main's ledger (seen
	// before logout/restart) is listed for reference but never
	// re-badges or toasts.
	const alreadyRead = notification.kind !== 'voice' && notification.read === true;
	notifications = [notification, ...notifications].slice(0, 50);
	// Mention/DM/guild live events and startup history badge
	// identically: a notice that arrived while Discord mode was
	// closed (or before this renderer subscribed, replayed from
	// main-process history) must show at its
	// server/category/channel/DM location and stay until that
	// target is opened. Only the destination already open on
	// screen is suppressed. Live voice notices badge only while
	// relevant (see DiscordChatModel non-retention rules).
	const authorName =
		notification.kind === 'dm'
			? notification.title.replace(/^Discord DM:\s*/, '') || null
			: null;
	const beforeUnread = unreadByChannel;
	unreadByChannel = applyDiscordNotificationUnread(
		unreadByChannel,
		{...notification, authorName, replayedHistory},
		{modeOpen, ...openDestination},
	);
	if (!alreadyRead && notification.kind !== 'voice' && unreadByChannel === beforeUnread) {
		// Arrived while its target was already on screen: judged
		// read immediately so it cannot badge after a restart.
		reportDiscordNotificationsRead({ids: [notification.id]});
	}
	if (!modeOpen && !alreadyRead) {
		toast = notification;
		if (toastTimer != null) window.clearTimeout(toastTimer);
		toastTimer = window.setTimeout(() => {
			toast = null;
			emit();
		}, 9000);
	}
	emit();
}

/**
 * Subscribe to main-process Gateway notifications exactly once.
 * The resident auto-login in main feeds this store before Discord
 * mode is first opened: the button/host mount with the user area
 * at startup, live events arrive over IPC, and history replay
 * covers anything emitted before this renderer subscribed. If
 * the bridge or the history fetch is not ready yet, retry a
 * bounded number of times instead of silently losing startup
 * badges for the whole session.
 */
let subscriptionAttempts = 0;
function ensureNotificationSubscription(): void {
	if (subscribed) return;
	const api = getDiscordModeApi();
	if (api == null || typeof api.onDiscordNotification !== 'function') {
		subscriptionAttempts += 1;
		if (subscriptionAttempts <= 30) {
			window.setTimeout(ensureNotificationSubscription, 1000);
		}
		return;
	}
	// Latch only after subscribing succeeds: a throwing bridge
	// must fall into the same bounded retry as a missing one,
	// not silently lose live badges for the whole session.
	try {
		api.onDiscordNotification((notification) => {
			if (notification != null && typeof notification.id === 'string') pushNotification(notification);
		});
	} catch {
		subscriptionAttempts += 1;
		if (subscriptionAttempts <= 30) {
			window.setTimeout(ensureNotificationSubscription, 1000);
		}
		return;
	}
	subscribed = true;
	const loadHistory = (attempt: number): void => {
		void api
			.discordStatus()
			.then((status) => {
				if (status != null && typeof status.notificationsEnabled === 'boolean') {
					setDiscordNotificationsEnabled(status.notificationsEnabled);
				}
				return discordNotificationsEnabled ? api.discordNotifications() : [];
			})
			.then((recent) => {
				if (Array.isArray(recent)) {
					// Oldest first so counts/toast end at the newest;
					// pushNotification dedupes ids already received live.
					for (const entry of [...recent].reverse()) pushNotification(entry, true);
				}
			})
			.catch(() => {
				if (attempt < 5) window.setTimeout(() => loadHistory(attempt + 1), 1000 * (attempt + 1));
			});
	};
	loadHistory(0);
}

function useDiscordModeStore(): {
	open: boolean;
	target: DiscordModeTarget;
	notifications: Array<DiscordNotificationInfo>;
	unread: number;
	unreadByChannel: DiscordUnreadMap;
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
	return {open: modeOpen, target: modeTarget, notifications, unread: totalUnreadCount(), unreadByChannel, toast};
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
interface GuildCacheEntry {channels:Array<DiscordChannelInfo>;channelsWarning?:string|null;members:Array<DiscordMemberInfo>;overview:DiscordOverviewInfo|null;channelsAt:number;metaAt:number}
// Entry-capped LRU (every guild/channel ever opened would
// otherwise accumulate for the session). Selected, joined-voice
// and unread locations are pinned and never evicted; the unread
// badge map itself is not a cache and is never capped.
const guildCache=new Map<string,GuildCacheEntry>();
const CHANNEL_FRESH_MS=5_000;
// Renderer history cache entries carry their fetch proof, so a
// cached paint reports the original fetch time as cache and
// never as a fetch that just happened.
interface HistoryCacheEntry {messages:Array<DiscordMessageInfo>;proof:DiscordHistoryFetchProof;warning?:string|null}
const historyCache=new Map<string,HistoryCacheEntry>();
// One sequential history flight per channel (see DiscordHistoryFlight):
// a slow fetch is never discarded because a poll/activity/explicit
// refresh started behind it; that refresh queues as one trailing
// force fetch and overwrites when it lands.
const historyFlight=new DiscordHistoryFlight<DiscordActionResult<Array<DiscordMessageInfo>>>();
const GUILD_CACHE_CAP=32;
const HISTORY_CACHE_CAP=64;
let pinnedGuildIds:ReadonlySet<string>=new Set();
let pinnedChannelIds:ReadonlySet<string>=new Set();
function guildCachePinned(guildId:string):boolean{
	if(pinnedGuildIds.has(guildId))return true;
	for(const entry of unreadByChannel.values())if(entry.guildId===guildId)return true;
	return false;
}
function channelCachePinned(channelId:string):boolean{
	return pinnedChannelIds.has(channelId)||unreadByChannel.has(channelId);
}
function getGuildCache(guildId:string):GuildCacheEntry|undefined{return touchDiscordLru(guildCache,guildId);}
function setGuildCache(guildId:string,entry:GuildCacheEntry):void{setDiscordLru(guildCache,guildId,entry,GUILD_CACHE_CAP,guildCachePinned);}
function getHistoryCache(channelId:string):HistoryCacheEntry|undefined{return touchDiscordLru(historyCache,channelId);}
function setHistoryCache(channelId:string,entry:HistoryCacheEntry):void{setDiscordLru(historyCache,channelId,entry,HISTORY_CACHE_CAP,channelCachePinned);}
// In-flight dedupe entries delete themselves on settle, so this
// map is bounded by concurrent loads, not by history.
const inflight=new Map<string,Promise<unknown>>();
// Hover/focus channel prefetch failures ({ok:false} or reject):
// warming stays best-effort and the click path still loads and
// surfaces its own error, but the discard is counted and shown
// in the diagnostics line instead of vanishing.
let hoverPrefetchFailureCount=0;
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

// Discord markdown rendered through Fluxer's own SafeMarkdown, with
// Discord mention syntax resolved to display names first (IDs never
// show): <@id> user, <#id> channel, <@&id> role, <:name:id> emoji,
// <t:unix:style> timestamp. Unresolvable mentions become generic names.
function escapeMarkdownName(name: string): string {
	return name.replace(/([\\`*_{}[\]()#+-.!|~>])/g, '\\$1');
}
function discordMarkdown(
	content: string,
	members: Array<DiscordMemberInfo>,
	channels: Array<DiscordChannelInfo>,
	roles: Array<{id: string; name: string}>,
): string {
	return content
		.replace(/<@&(\d+)>/g, (_m, id: string) => `@${escapeMarkdownName(roles.find((role) => role.id === id)?.name ?? 'ロール')}`)
		.replace(/<@!?(\d+)>/g, (_m, id: string) => `@${escapeMarkdownName(members.find((member) => member.id === id)?.displayName ?? 'メンバー')}`)
		.replace(/<#(\d+)>/g, (_m, id: string) => `#${escapeMarkdownName(channels.find((channel) => channel.id === id)?.name ?? 'チャンネル')}`)
		.replace(/<a?:([A-Za-z0-9_]+):\d+>/g, ':$1:')
		.replace(/<t:(\d+)(?::[a-zA-Z])?>/g, (_m, unix: string) => new Date(Number(unix) * 1000).toLocaleString('ja-JP'));
}
/**
 * Message/embed markdown: Fluxer SafeMarkdown for text (newlines and
 * markdown preserved), Discord custom emoji as inline images. Code
 * fences keep the plain path so emoji tokens inside code stay text.
 */
function DiscordMarkdown({content, members, channels, roles}: {
	content: string;
	members: Array<DiscordMemberInfo>;
	channels: Array<DiscordChannelInfo>;
	roles: Array<{id: string; name: string}>;
}) {
	if (content.includes('```')) {
		return <SafeMarkdown content={discordMarkdown(content, members, channels, roles)} options={{context: MarkdownContext.STANDARD_WITH_JUMBO}} />;
	}
	return (
		<>
			{splitDiscordEmoji(content).map((part, i) => part.kind === 'emoji'
				? <img key={i} className={styles.inlineEmoji} src={discordEmojiUrl(part.id, part.animated)} alt={`:${part.name}:`} title={`:${part.name}:`} loading="lazy" data-flx="discord.mode.custom-emoji" />
				: part.text !== ''
					? <SafeMarkdown key={i} content={discordMarkdown(part.text, members, channels, roles)} options={{context: MarkdownContext.STANDARD_WITH_JUMBO}} />
					: null)}
		</>
	);
}
// Fluxer-shaped embed card + attachments. Text fields go through
// the same SafeMarkdown + .markup wrapper as message bodies, so
// newlines/markdown in embed descriptions render like Fluxer.
function DiscordEmbeds({entry, members, channels, roles}: {
	entry: DiscordMessageInfo;
	members: Array<DiscordMemberInfo>;
	channels: Array<DiscordChannelInfo>;
	roles: Array<{id: string; name: string}>;
}) {
	const md = (text: string) => (
		<span className={markupStyles.markup} data-flx="discord.mode.embed-markup">
			<DiscordMarkdown content={text} members={members} channels={channels} roles={roles} />
		</span>
	);
	return (
		<>
			{(entry.embeds ?? []).map((embed, i) => (
				<div key={i} className={styles.embedCard} data-flx="discord.mode.embed"
					style={embed.color != null ? ({'--embed-accent': `#${embed.color.toString(16).padStart(6, '0')}`} as CSSProperties) : undefined}>
					{embed.authorName ? (
						<div className={styles.embedAuthor} data-flx="discord.mode.embed-author">
							{embed.authorIconUrl ? <img className={styles.embedAuthorIcon} src={embed.authorIconUrl} alt="" loading="lazy" /> : null}
							{embed.authorUrl
								? <a className={styles.embedLink} href={embed.authorUrl} target="_blank" rel="noreferrer">{embed.authorName}</a>
								: <span>{embed.authorName}</span>}
						</div>
					) : null}
					{embed.title ? (
						<div className={styles.embedTitle} data-flx="discord.mode.embed-title">
							{embed.url
								? <a className={styles.embedLink} href={embed.url} target="_blank" rel="noreferrer">{md(embed.title)}</a>
								: md(embed.title)}
						</div>
					) : null}
					{embed.description ? <div data-flx="discord.mode.embed-description">{md(embed.description)}</div> : null}
					{(embed.fields?.length ?? 0) > 0 ? (
						<div className={styles.embedFields} data-flx="discord.mode.embed-fields">
							{embed.fields!.map((field, j) => (
								<div key={j} className={field.inline ? `${styles.embedField} ${styles.embedFieldInline}` : styles.embedField}>
									<div className={styles.embedFieldName}>{md(field.name)}</div>
									<div>{md(field.value)}</div>
								</div>
							))}
						</div>
					) : null}
					{embed.thumbnailUrl && !embed.imageUrl ? <img className={styles.embedThumb} src={embed.thumbnailUrl} alt="" loading="lazy" data-flx="discord.mode.embed-thumbnail" /> : null}
					{embed.imageUrl ? <img className={styles.embedImage} src={embed.imageUrl} alt="" loading="lazy" data-flx="discord.mode.embed-image" /> : null}
					{embed.footerText || embed.timestamp ? (
						<div className={styles.embedFooter} data-flx="discord.mode.embed-footer">
							{embed.footerIconUrl ? <img className={styles.embedAuthorIcon} src={embed.footerIconUrl} alt="" loading="lazy" /> : null}
							<span>{[embed.footerText, embed.timestamp ? new Date(embed.timestamp).toLocaleString('ja-JP') : null].filter(Boolean).join(' ・ ')}</span>
						</div>
					) : null}
				</div>
			))}
			{(entry.attachments ?? []).map((attachment, i) => (
				attachment.contentType?.startsWith('image/')
					? <img key={i} className={styles.attachmentImage} src={attachment.url} alt={attachment.name} loading="lazy" data-flx="discord.mode.attachment-image" />
					: <a key={i} className={styles.attachmentFile} href={attachment.url} target="_blank" rel="noreferrer" data-flx="discord.mode.attachment-file">{attachment.name}</a>
			))}
			{(entry.stickers ?? []).map((name, i) => (
				<span key={i} className={styles.note} data-flx="discord.mode.sticker">スタンプ: {name}</span>
			))}
		</>
	);
}
function formatMessageTime(iso: string): string {
	const date = new Date(iso);
	return Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString('ja-JP', {hour: '2-digit', minute: '2-digit'});
}
function formatMessageDay(iso: string): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return '';
	const today = new Date();
	const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
	if (date.toDateString() === today.toDateString()) return '今日';
	if (date.toDateString() === yesterday.toDateString()) return '昨日';
	return date.toLocaleDateString('ja-JP', {year: 'numeric', month: 'long', day: 'numeric'});
}

function DiscordModeScreen() {
	const api = getDiscordModeApi();
	const {target, notifications: noticeList, unreadByChannel} = useDiscordModeStore();
	const [bot, setBot] = useState<DiscordBotStateInfo | null>(null);
	const [hasToken, setHasToken] = useState<boolean | null>(null);
	const [guilds, setGuilds] = useState<Array<DiscordGuildInfo>>([]);
	const [channels, setChannels] = useState<Array<DiscordChannelInfo>>([]);
	// Channels hidden because ViewChannel could not be judged
	// (fail-closed): named here, never a silently shorter list.
	const [channelsWarning, setChannelsWarning] = useState<string | null>(null);
	const [members, setMembers] = useState<Array<DiscordMemberInfo>>([]);
	const [overview, setOverview] = useState<DiscordOverviewInfo | null>(null);
	const [selGuild, setSelGuild] = useState('');
	const [selVoice, setSelVoice] = useState('');
	const [selText, setSelText] = useState('');
	const [selMember, setSelMember] = useState('');
	const [selRole, setSelRole] = useState('');
	const [selMessage, setSelMessage] = useState('');
	const [history, setHistory] = useState<Array<DiscordMessageInfo>>([]);
	// Which channel `history` belongs to, and the last load failure.
	// Without these the previous channel's messages (or a silent
	// failure rendered as "no messages") passed for this channel's
	// history — the invisible-history regression.
	const [historyChannelId, setHistoryChannelId] = useState('');
	const [historyError, setHistoryError] = useState<string | null>(null);
	// Named sub-field degradation alongside landed history
	// (result.warning): messages show, dropped parts are named.
	const [historyWarning, setHistoryWarning] = useState<string | null>(null);
	// Fetch/store proof for the last landed history result; the
	// header reports this, never the click intent, and a cache
	// answer keeps its original fetch time (see proof model).
	const [historyProof, setHistoryProof] = useState<DiscordHistoryFetchProof | null>(null);
	// Render proof: recorded only after the open center actually
	// painted rows (DOM count + newest id read back). Opening
	// the panel alone never sets it.
	const [historyRenderProof, setHistoryRenderProof] = useState<DiscordHistoryRenderProof | null>(null);
	// Session/guild generation for history: login, disconnect,
	// token change and guild switch bump it and abandon every
	// flight, so a late result/proof from the old session or
	// guild can never paint, cache or prove in the new one.
	const historyGenerationRef = useRef(0);
	const botIdentityRef = useRef<string | null>(null);
	// Fluxer keeps a draft per destination; switching channel/DM never
	// carries or loses another destination's text.
	const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({});
	const draftFor = useCallback((key: string) => drafts[key] ?? '', [drafts]);
	const setDraftFor = useCallback((key: string, value: string) => {
		setDrafts((previous) => (previous[key] === value ? previous : {...previous, [key]: value}));
	}, []);
	const [activeDm, setActiveDm] = useState('');
	// Message send/edit pending per destination key, with
	// generation: pending always ends at the deadline, a late
	// result for a superseded generation never paints success
	// or clears a newer draft, and duplicate sends are refused.
	const messageSendTrackerRef = useRef(new DiscordMessageSendTracker());
	const [messageSendPending, setMessageSendPending] = useState<Readonly<Record<string, boolean>>>({});
	const setSendPending = useCallback((key: string, pending: boolean) => {
		setMessageSendPending((previous) => {
			if ((previous[key] === true) === pending) return previous;
			const next = {...previous};
			if (pending) next[key] = true;
			else delete next[key];
			return next;
		});
	}, []);
	// Inline edit of the Bot's own message (context menu / hover
	// / operation panel entry). Error stays inline with the
	// editor open; success reflects into the row immediately.
	const [editingMessage, setEditingMessage] = useState<{
		messageId: string;
		historyKey: string;
		content: string;
		pending: boolean;
		error: string | null;
	} | null>(null);
	const [contextMenu, setContextMenu] = useState<{
		x: number; y: number; label: string;
		items: Array<{label: string; danger?: boolean; disabled?: boolean; disabledReason?: string; onSelect: () => void}>;
		returnFocus: HTMLElement | null;
	} | null>(null);
	const [historyLoading, setHistoryLoading] = useState(false);
	// Which load owns the loading flag: only that load may clear
	// it, so switching away mid-load (DM/guild) cannot leave the
	// fetch button disabled forever, an earlier load landing
	// behind a queued explicit fetch cannot clear that fetch's
	// flag, and a quiet trailing fetch never steals or drops it.
	const historyLoadingOwnerRef = useRef('');
	const historyLoadSeqRef = useRef(0);
	// Quiet-refresh backoff: consecutive history failures for the
	// open channel delay the poll/activity refresh exponentially
	// (10 s -> 20 s -> ... -> 120 s cap) instead of force-fetching
	// a failing endpoint every 10 s forever. Explicit fetch always
	// bypasses; success resets.
	const historyFailureRef = useRef<{channelId: string; count: number; backoffUntil: number}>({
		channelId: '', count: 0, backoffUntil: 0,
	});
	const lastQuietHistoryStartRef = useRef(0);
	// Joined waiters share one outcome object; record each actual
	// fetch's outcome once, not once per waiter.
	const recordedHistoryOutcomesRef = useRef(new WeakSet<object>());
	const [historyAtBottom, setHistoryAtBottom] = useState(true);
	const historyAtBottomRef = useRef(true);
	const [historyNewBelow, setHistoryNewBelow] = useState(false);
	// Roving focus (Fluxer list pattern): one tab stop per list,
	// arrows/Home/End move, selection is the entry point.
	const railRef = useRovingFocusList<HTMLElement>({focusableSelector: '[data-nav="true"]'});
	const sidebarRef = useRovingFocusList<HTMLElement>({focusableSelector: '[data-nav="true"]'});
	const memberListRef = useRovingFocusList<HTMLElement>({focusableSelector: '[data-nav="true"]'});
	const settingsNavRef = useRovingFocusList<HTMLElement>({focusableSelector: '[data-nav="true"]'});
	const composerRef = useRef<HTMLTextAreaElement | null>(null);
	// Same-channel join already in flight (bot state polls lag the IPC):
	// a double click must not issue a second join for one activation.
	const joiningVoiceRef = useRef<string | null>(null);
	const stoppingHiddenDiscordSendRef = useRef(false);
	const messageListRef = useRef<HTMLDivElement | null>(null);
	const [manualUserId, setManualUserId] = useState('');
	const [threadName, setThreadName] = useState('');
	// Per-user receive volume: persisted here, pushed to main
	// where it is applied as PCM gain before the mix. Loaded
	// synchronously so sliders never flash 100% then jump.
	const [receiveVolumes, setReceiveVolumes] = useState<DiscordReceiveVolumes>(() => {
		try { return parseDiscordReceiveVolumes(window.localStorage.getItem(DISCORD_RECEIVE_VOLUMES_STORAGE_KEY)); }
		catch { return {}; }
	});
	const receiveVolumesRef = useRef(receiveVolumes);
	// Reply target for the composer (message in the open
	// text/thread/voice-chat/DM destination).
	const [replyTarget, setReplyTarget] = useState<{
		messageId: string; author: string; content: string; historyKey: string;
	} | null>(null);
	const [newChannelName, setNewChannelName] = useState('');
	const [newChannelKind, setNewChannelKind] = useState<'text' | 'voice'>('text');
	const [timeoutMinutes, setTimeoutMinutes] = useState(10);
	const [slowmode, setSlowmode] = useState(0);
	const [editChannelName, setEditChannelName] = useState('');
	const [editChannelTopic, setEditChannelTopic] = useState('');
	const editChannelSyncRef = useRef('');
	const [overviewOpen, setOverviewOpen] = useState(() => persistedDetailsOpen('overview'));
	const [gateTick, setGateTick] = useState(0);
	// Badge clears only once the opened destination's history has
	// actually loaded (notification click included): a failed load
	// must not erase the unread marker for unread content.
	const pendingBadgeClearRef = useRef<{historyKey: string; channelId?: string; dmAuthorId?: string} | null>(null);
	const sessionClearedRef = useRef(false);
	const [inviteUrl, setInviteUrl] = useState('');
	const [output, setOutput] = useState('');
	const [message, setMessage] = useState<{text: string; ok: boolean} | null>(null);
	const appliedTargetRef = useRef<string>('');
	const say = useCallback((text: string, ok = true) => setMessage({text, ok}), []);
	// Push the persisted per-user volumes to main once per
	// mount (main restarts lose the map; the gain in force
	// must match the sliders before the first utterance).
	useEffect(() => {
		if (api == null) return;
		void api.discordAction('receive-user-volumes', {volumes: receiveVolumesRef.current}).catch(() => undefined);
	}, [api]);
	const changeReceiveVolume = useCallback((userId: string, percent: number) => {
		setReceiveVolumes((previous) => {
			const next = setDiscordReceiveVolume(previous, userId, percent);
			receiveVolumesRef.current = next;
			try { window.localStorage.setItem(DISCORD_RECEIVE_VOLUMES_STORAGE_KEY, serializeDiscordReceiveVolumes(next)); }
			catch { /* persistence is best-effort; main still gets the gain */ }
			return next;
		});
		if (api != null) {
			void api.discordAction('receive-user-volume', {userId, volumePercent: percent})
				.then((result) => { if (!result.ok) say(result.error ?? '音量を変更できませんでした。', false); })
				.catch(() => say('音量を変更できませんでした。再度お試しください。', false));
		}
	}, [api, say]);
	// Slider row for one voice member (sidebar occupants and
	// call tiles share it): display name + percent, real gain.
	const renderReceiveVolume = (member: DiscordMemberInfo) => {
		const percent = discordReceiveVolumeFor(receiveVolumes, member.id);
		return (
			<label className={styles.receiveVolume} data-flx="discord.mode.receive-volume">
				<span className={styles.receiveVolumeLabel}>{member.displayName}の音量</span>
				<input type="range" min={0} max={DISCORD_RECEIVE_VOLUME_MAX} step={DISCORD_RECEIVE_VOLUME_STEP}
					value={percent} aria-label={`${member.displayName}の受信音量`}
					onChange={(event) => changeReceiveVolume(member.id, Number(event.target.value))}
					onClick={(event) => event.stopPropagation()}
					data-flx="discord.mode.receive-volume-slider" />
				<span className={styles.receiveVolumeValue}>{percent}%</span>
			</label>
		);
	};
	// Settings screen (all Discord settings aggregate here).
	const [view, setView] = useState<'main' | 'settings'>('main');
	// Center chat is always expanded: there is no collapse
	// toggle or stored state, and every proof/badge gate below
	// treats the center as visible whenever the main view is.
	// DM list lives in its own in-app window, opened from the
	// user-panel DM button (never in the channel sidebar).
	const [dmWindowOpen, setDmWindowOpen] = useState(false);
	const dmButtonRef = useRef<HTMLButtonElement | null>(null);
	const [channelsLoading, setChannelsLoading] = useState(false);
	// Dynamic-display gate: while minimized/background, speaking/
	// status/member polls stop; Bot voice send/receive and Gateway
	// notifications keep running in main. Resume refreshes at once.
	const [displayVisible, setDisplayVisible] = useState(true);
	useEffect(() => observeDocumentDynamicDisplay(setDisplayVisible), []);
	const [dmExpanded, setDmExpanded] = useState(false);
	const unreadCounts = useMemo(() => new Map([...unreadByChannel].map(([id, entry]) => [id, entry.count])), [unreadByChannel]);
	const [emojiPicker, setEmojiPicker] = useState<{mode: 'insert' | 'react'; messageId?: string} | null>(null);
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
	const selTextRef = useRef('');
	// History target: text/thread channel, or the voice channel's own
	// text chat (Fluxer/Discord voice-channel chat view).
	useEffect(() => {
		selTextRef.current = activeDm ? discordDmHistoryKey(selGuild, activeDm) : selText || selVoice;
	}, [activeDm, selGuild, selText, selVoice]);
		const [settingsCategory, setSettingsCategory] = useState<'connection' | 'operation' | 'invite' | 'notifications' | 'guide'>('connection');
	const [settingsSearch, setSettingsSearch] = useState('');
	const [tokenDraft, setTokenDraft] = useState('');
	const [tokenDecryptable, setTokenDecryptable] = useState<boolean | null>(null);
	const [appId, setAppId] = useState('');
	const [notificationsEnabled, setNotificationsEnabled] = useState(true);
	const [discordGainDb, setDiscordGainDb] = useState(0);
	// Gate 4 failure display: while Mix sending is on, an
	// engine/Master failure is explicit no-send (the Bot stays
	// connected; recovery resumes the same Master OUT).
	const [discordSendUnavailable, setDiscordSendUnavailable] = useState<string | null>(null);
	const profileRef = useRef<StudioProfileLike | null>(null);
	const gainSaveTimerRef = useRef<number | null>(null);
	const discordSettingsSaveChainRef = useRef<Promise<boolean>>(Promise.resolve(true));

	useEffect(() => { if (target.settings) setView('settings'); else if (target.guildId != null || target.channelId != null) setView('main'); }, [target.settings, target.guildId, target.channelId]);
	useEffect(() => {
		if (view !== 'settings') return;
		const onKey = (event: KeyboardEvent) => {
			if (event.key === 'Escape') { event.stopPropagation(); setView('main'); }
		};
		window.addEventListener('keydown', onKey, true);
		return () => window.removeEventListener('keydown', onKey, true);
	}, [view]);

	const saveDiscordSettingsNow = useCallback(async (mutate: (profile: StudioProfileLike) => void): Promise<boolean> => {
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
		const result = await saveProfilePatch(api, base, next, {source: 'discord'}).catch(() => null);
		if (result == null) {
			// No silent success: a thrown/empty save is a failure
			// and callers roll their UI state back.
			say('保存失敗（設定は未変更）。', false);
			return false;
		}
		if (result.ok) { profileRef.current = result.profile; return true; }
		say(result.error ?? '保存に失敗しました。', false);
		return false;
	}, [api, say]);

	// Serialize settings saves: concurrent mutations diffed against
	// the same stale profileRef base could revert each other when
	// the slower save landed last.
	const saveDiscordSettings = useCallback(
		(mutate: (profile: StudioProfileLike) => void): Promise<boolean> => {
			const run = discordSettingsSaveChainRef.current.then(
				() => saveDiscordSettingsNow(mutate),
				() => saveDiscordSettingsNow(mutate),
			);
			discordSettingsSaveChainRef.current = run;
			return run;
		},
		[saveDiscordSettingsNow],
	);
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
		setDiscordNotificationsEnabled(profile.discord.notificationsEnabled !== false);
		setDiscordGainDb(profile.discord.gainDb ?? 0);
	}, [api, saveDiscordSettings]);
	useEffect(() => { if (view === 'settings') void loadDiscordSettings(); }, [loadDiscordSettings, view]);


	// Logout / token deletion / login failure: old guilds, channels,
	// members, overview, history, selection and URLs go. Mention/
	// DM/guild read/unread badges are retained across logout
	// (persisted ledger judgment); token deletion clears fully.
	// The history generation bumps and every flight is abandoned
	// first, so a late old-session result cannot repaint,
	// repopulate the cleared cache, or resurrect its proof.
	const clearDiscordSessionState = useCallback(() => {
		if (sessionClearedRef.current) return;
		sessionClearedRef.current = true;
		historyGenerationRef.current += 1;
		historyFlight.abandonAll();
		setGuilds([]); setChannels([]); setChannelsWarning(null); setMembers([]); setOverview(null);
		setSelGuild(''); setSelText(''); setSelVoice(''); setSelMember('');
		setSelRole(''); setSelMessage(''); setActiveDm(''); setManualUserId('');
		setHistory([]); setHistoryChannelId(''); setHistoryError(null); setHistoryWarning(null);
		setHistoryProof(null); setHistoryRenderProof(null);
		setHistoryLoading(false); historyLoadingOwnerRef.current = '';
		setOutput(''); setInviteUrl(''); setDiscordSendUnavailable(null);
		selGuildRef.current = ''; selTextRef.current = '';
		pendingBadgeClearRef.current = null;
		guildCache.clear(); historyCache.clear();
		clearAllDiscordBadges();
	}, []);
	// A new login (or a different Bot after token replace) is a
	// new history generation even when no clear ran in between:
	// identity change bumps the generation, abandons flights and
	// drops the old session's history/proof/cache. The first
	// identity seen on mount only records itself.
	const noteBotIdentity = useCallback((identity: string | null) => {
		if (identity == null) return;
		if (botIdentityRef.current == null) {
			botIdentityRef.current = identity;
			return;
		}
		if (botIdentityRef.current === identity) return;
		botIdentityRef.current = identity;
		sessionClearedRef.current = false;
		historyGenerationRef.current += 1;
		historyFlight.abandonAll();
		setHistory([]); setHistoryChannelId(''); setHistoryError(null); setHistoryWarning(null);
		setHistoryProof(null); setHistoryRenderProof(null);
		setHistoryLoading(false); historyLoadingOwnerRef.current = '';
		pendingBadgeClearRef.current = null;
		guildCache.clear(); historyCache.clear();
		// Different Bot: main cleared the old ledger with the
		// token, so old read/unread judgment goes too; the new
		// Bot's notices arrive live / by catch-up from here.
		clearAllDiscordBadges(true);
	}, []);

	const refreshGuild = useCallback(
		async (guildId: string, fullOverview = false, force = false) => {
			if (api == null || !guildId) return;
			selGuildRef.current = guildId;
			const cached = getGuildCache(guildId);
			if (cached) { setChannels(cached.channels); setChannelsWarning(cached.channelsWarning ?? null); setMembers(cached.members); setOverview(cached.overview); }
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
						channelsWarning: nextChannels.ok ? nextChannels.warning ?? null : cached?.channelsWarning ?? null,
						members: cached?.members ?? [],
						overview: cached?.overview ?? null,
						channelsAt: nextChannels.ok ? Date.now() : cached?.channelsAt ?? 0,
						metaAt: cached?.metaAt ?? 0,
					};
					setGuildCache(guildId, entry);
					if (selGuildRef.current === guildId) { setChannels(entry.channels); setChannelsWarning(entry.channelsWarning ?? null); }
					if (!nextChannels.ok && cached == null) say(nextChannels.error ?? 'チャンネル取得に失敗しました。', false);
				} catch {
					if (cached == null) say('チャンネル取得に失敗しました。再度更新してください。', false);
				} finally {
					if (selGuildRef.current === guildId) setChannelsLoading(false);
				}
			}
			// 2) Members + overview lazily in the background (deduped).
			const meta = getGuildCache(guildId);
			if (force || fullOverview || meta == null || Date.now() - meta.metaAt > CHANNEL_FRESH_MS) {
				void dedupe(`guild-meta:${guildId}:${fullOverview}`, async () => {
					const [nextMembers, nextOverview] = await Promise.all([
						api.discordMembers(guildId), api.discordOverview(guildId, fullOverview),
					]);
					const current = getGuildCache(guildId);
					const entry: GuildCacheEntry = {
						channels: current?.channels ?? [],
						channelsWarning: current?.channelsWarning ?? null,
						members: nextMembers.ok ? nextMembers.data ?? [] : current?.members ?? [],
						overview: nextOverview.ok && nextOverview.data != null
							? mergeDiscordOverview(current?.overview ?? null, nextOverview.data)
							: current?.overview ?? null,
						channelsAt: current?.channelsAt ?? 0,
						// Failure is not fresh for 30 s: retry after
						// ~3 s instead of serving the failure window.
						metaAt: nextMembers.ok && nextOverview.ok ? Date.now() : Date.now() - (CHANNEL_FRESH_MS - 3000),
					};
					setGuildCache(guildId, entry);
					if (selGuildRef.current === guildId) { setMembers(entry.members); setOverview(entry.overview); }
				}).catch(() => {
					if (selGuildRef.current === guildId) say('メンバー／概要の取得に失敗しました。再度更新してください。', false);
				});
			}
		},
		[api, say],
	);

	// Hover/focus prefetch on the server rail: warm the channel cache
	// before the click, without touching the visible selection.
	const prefetchGuild = useCallback((guildId: string) => {
		if (api == null || !guildId) return;
		const cached = getGuildCache(guildId);
		if (cached != null && Date.now() - cached.channelsAt <= CHANNEL_FRESH_MS) return;
		// A channels load already in flight (click refresh or an
		// earlier hover) owns the cache write; attaching a second
		// handler would double-count its failure.
		if (inflight.has(`channels:${guildId}`)) return;
		void dedupe(`channels:${guildId}`, () => api.discordChannels(guildId)).then((next) => {
			if (!next.ok) { hoverPrefetchFailureCount += 1; return; }
			const current = getGuildCache(guildId);
			setGuildCache(guildId, {
				channels: next.data ?? [], channelsWarning: next.warning ?? null, members: current?.members ?? [],
				overview: current?.overview ?? null, channelsAt: Date.now(), metaAt: current?.metaAt ?? 0,
			});
		}).catch(() => { hoverPrefetchFailureCount += 1; });
	}, [api]);

	// Member sync: gateway events invalidate the main-process cache;
	// this periodic refresh (channels stay fresh-skipped) picks the
	// changes up while the mode is open, REST mode included.
	useEffect(() => {
		if (!selGuild || !displayVisible) return;
		void refreshGuild(selGuild, overviewOpen);
		const timer = window.setInterval(() => { void refreshGuild(selGuild, overviewOpen); }, 10_000);
		return () => window.clearInterval(timer);
	}, [overviewOpen, refreshGuild, selGuild, displayVisible]);
	// Persisted-open overview (incl. after restart) fetches full
	// sections without waiting for a toggle that already happened.
	useEffect(() => {
		if (overviewOpen && selGuild) void refreshGuild(selGuild, true);
	}, [overviewOpen, refreshGuild, selGuild]);

	// Non-retained VC badges: a bot voice leave/disconnect seen
	// in polled state (incl. gateway drop clearing the joined
	// channel, or logout) drops live voice badges instead of
	// leaving them stale. The first loaded state only records
	// itself, so live voice badges that arrived while the mode
	// was closed are not erased by opening it.
	const prevBotVoiceRef = useRef<{channelId: string | null; loggedIn: boolean} | null>(null);
	useEffect(() => {
		if (bot == null) return;
		const prev = prevBotVoiceRef.current;
		prevBotVoiceRef.current = {channelId: bot.voiceChannelId ?? null, loggedIn: bot.loggedIn};
		if (prev == null) return;
		if (prev.channelId != null && prev.channelId !== bot.voiceChannelId) clearVoiceBadges(prev.channelId);
		if (prev.loggedIn && !bot.loggedIn) clearVoiceBadges(null);
	}, [bot]);
	// Location badges are module-store state (retained across
	// mode open/close, except non-retained voice badges);
	// opening a destination clears only it.
	// Tell the store which destination is open so live notices
	// for it do not badge the row the user is looking at — but
	// suppression requires the history actually painted (main
	// view, visible, render proof matching fetch proof for the
	// painted channel): a settings-view or not-yet-rendered
	// destination must badge,
	// or the unread marker is lost for unseen content.
	useEffect(() => {
		const historyKey = activeDm ? discordDmHistoryKey(selGuild, activeDm) : selText || selVoice;
		const rendered =
			view === 'main' && displayVisible && historyKey !== '' &&
			historyChannelId === historyKey &&
			discordHistoryProofsMatch(historyProof, historyRenderProof, historyGenerationRef.current);
		setOpenDestination(selText || selVoice || null, activeDm || null, bot?.voiceChannelId ?? null, {
			historyVisible: view === 'main' && displayVisible,
			sidebarVisible: view === 'main' && displayVisible,
			renderedChannelId: rendered && !activeDm ? selText || selVoice || null : null,
			renderedDmAuthorId: rendered && activeDm ? activeDm : null,
		});
		return () => setOpenDestination(null, null);
	}, [selText, selVoice, activeDm, bot?.voiceChannelId, view, displayVisible, selGuild, historyChannelId, historyProof, historyRenderProof]);
	// Cache pins: selected guild/channel, joined voice, unread
	// locations (the LRU helpers also pin unread directly).
	useEffect(() => {
		pinnedGuildIds = new Set([selGuild, bot?.voiceGuildId ?? ''].filter(Boolean));
		pinnedChannelIds = new Set([selText, selVoice, bot?.voiceChannelId ?? ''].filter(Boolean));
	}, [selGuild, selText, selVoice, bot?.voiceGuildId, bot?.voiceChannelId]);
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
		const [status, state, engine] = await Promise.all([
			api.discordStatus().catch(() => null),
			api.discordState().catch(() => null),
			api.engineStatus?.().catch(() => null) ?? Promise.resolve(null),
		]);
		setDiscordSendUnavailable(discordSendUnavailableText(state?.sending === true, engine));
		if (status != null) { setHasToken(status.hasToken); setTokenDecryptable(status.decryptable); }
		if (state != null) setBot(state);
		if (state?.loggedIn) {
			noteBotIdentity(state.botId ?? state.applicationId ?? null);
			sessionClearedRef.current = false;
			const nextGuilds = await api.discordGuilds().catch(() => null);
			if (nextGuilds?.ok) setGuilds(nextGuilds.data ?? []);
			else if (nextGuilds != null) say(nextGuilds.error ?? 'サーバー一覧の取得に失敗しました。', false);
			else say('サーバー一覧の取得に失敗しました。再度更新してください。', false);
		} else if (state != null && (status?.hasToken === false || state.error != null)) {
			// Definitively not logged in (no token, or auto/manual
			// login failed with lastError): old lists/history/badges
			// must not linger. A login still in flight (token saved,
			// no error yet) keeps startup badges.
			clearDiscordSessionState();
		}
	}, [api, clearDiscordSessionState, noteBotIdentity, say]);

	useEffect(() => {
		if (!displayVisible) return;
		void refreshAll();
		const timer = window.setInterval(() => {
			void Promise.all([
				api?.discordState().catch(() => null) ?? Promise.resolve(null),
				api?.engineStatus?.().catch(() => null) ?? Promise.resolve(null),
			]).then(async ([next, engine]) => {
				if (next != null) setDiscordSendUnavailable(discordSendUnavailableText(next.sending === true, engine));
				if (next == null) return;
				// Login completion and guildCreate/Delete/rename follow
				// without reopening the mode: the guild list is part of
				// the poll (main caches it), applied only on change.
				if (next.loggedIn) {
					noteBotIdentity(next.botId ?? next.applicationId ?? null);
					sessionClearedRef.current = false;
					const nextGuilds = await api?.discordGuilds().catch(() => null);
					if (nextGuilds?.ok) {
						setGuilds((prev) => (JSON.stringify(prev) === JSON.stringify(nextGuilds.data ?? []) ? prev : nextGuilds.data ?? []));
					}
				} else if (next.error != null) {
					clearDiscordSessionState();
				}
				// Idle polls return an identical state object shape;
				// keeping the previous reference avoids re-rendering
				// the whole screen (lists + history) every 3 s.
				setBot((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
			}).catch(() => undefined);
		}, 3000);
		return () => window.clearInterval(timer);
	}, [api, clearDiscordSessionState, noteBotIdentity, refreshAll, displayVisible]);

	// Notification click target: select guild/channel/DM once data
	// allows; the badge clears only when the target is selected.
	useEffect(() => {
		const key = `${target.guildId ?? ''}|${target.channelId ?? ''}|${target.kind ?? ''}|${target.authorId ?? ''}`;
		if (key === '|||' || appliedTargetRef.current === key) return;
		if (target.kind === 'dm' && target.authorId != null) {
			appliedTargetRef.current = key;
			// Badge clears only after DM history actually loads.
			pendingBadgeClearRef.current = {
				historyKey: discordDmHistoryKey(selGuildRef.current, target.authorId),
				dmAuthorId: target.authorId,
			};
			setSelMember(target.authorId);
			setActiveDm(target.authorId);
			setSelText('');
			setSelVoice('');
			setSelMessage('');
			selTextRef.current = discordDmHistoryKey(selGuildRef.current, target.authorId);
			return;
		}
		if (target.guildId != null && guilds.some((guild) => guild.id === target.guildId)) {
			appliedTargetRef.current = key;
			// Notification jump lands on its target in the
			// always-expanded center.
			// A jump to another guild is a guild switch like the
			// rail: bump the history generation and abandon old
			// flights, or the previous guild's late result/proof
			// lands in this guild (selectGuild already did this;
			// the jump path bypassed it).
			if (target.guildId !== selGuildRef.current) {
				historyGenerationRef.current += 1;
				historyFlight.abandonAll();
				setHistoryProof(null); setHistoryRenderProof(null);
				setHistoryLoading(false); historyLoadingOwnerRef.current = '';
				pendingBadgeClearRef.current = null;
			}
			const jumpGeneration = historyGenerationRef.current;
			setSelGuild(target.guildId);
			if (target.channelId == null) clearGuildBadge(target.guildId);
			void refreshGuild(target.guildId).then(() => {
				// Superseded by a later switch/jump: do not apply
				// this target's selection into the new guild.
				if (!isDiscordHistoryGenerationCurrent(jumpGeneration, historyGenerationRef.current)) return;
				if (target.channelId != null) {
					const targetChannel = getGuildCache(target.guildId!)?.channels.find((c) => c.id === target.channelId);
					// One current channel, like Fluxer: the notification
					// target replaces any text/voice/DM selection.
					setActiveDm('');
					if (targetChannel?.kind === 'voice') { setSelVoice(target.channelId); setSelText(''); }
					else { setSelText(target.channelId); setSelVoice(''); }
					// Synchronous ref + the selection effect loads
					// history; the old inline fetch raced the ref
					// effect and its result was discarded.
					selTextRef.current = target.channelId;
					setSelMessage('');
					pendingBadgeClearRef.current = {historyKey: target.channelId, channelId: target.channelId};
				}
			});
		}
	}, [api, guilds, refreshGuild, target]);

	const loadHistory = useCallback(async (channelId: string, force = false, quiet = false): Promise<boolean> => {
		if (api == null || !channelId) return false;
		// Session/guild generation token: every landing below
		// (paint, cache, proof, error, backoff) is checked
		// against it, so a result requested before a login /
		// disconnect / token change / guild switch is discarded
		// instead of mixing into the new session or guild.
		const generation = historyGenerationRef.current;
		const generationCurrent = () =>
			isDiscordHistoryGenerationCurrent(generation, historyGenerationRef.current);
		if (quiet) {
			// Failure backoff gate: a poll/activity refresh must not
			// hammer a failing history endpoint. The poll timer
			// reschedules from the same backoff state; explicit
			// fetch (quiet=false) always bypasses.
			const failure = historyFailureRef.current;
			if (failure.channelId === channelId && failure.backoffUntil - Date.now() > 250) return false;
			lastQuietHistoryStartRef.current = Date.now();
		}
		const recordOutcome = (ok: boolean, outcomeKey?: object, retryAfterMs?: number): void => {
			if (!generationCurrent()) return;
			if (outcomeKey != null) {
				if (recordedHistoryOutcomesRef.current.has(outcomeKey)) return;
				recordedHistoryOutcomesRef.current.add(outcomeKey);
			}
			const failure = historyFailureRef.current;
			if (ok) {
				if (failure.channelId === channelId) {
					historyFailureRef.current = {channelId, count: 0, backoffUntil: 0};
				}
				return;
			}
			const count = failure.channelId === channelId ? failure.count + 1 : 1;
			historyFailureRef.current = {
				channelId,
				count,
				// A 429 retry_after floors the quiet backoff: the
				// poll/activity refresh never re-issues inside it.
				// Explicit fetch still reaches the main gate, which
				// queues through the remaining wait or answers with
				// it named — it does not bypass retry_after.
				backoffUntil: discordHistoryFailureBackoffUntilMs(Date.now(), count, retryAfterMs),
			};
		};
		// Loading ownership is per load, not per channel generation:
		// a quiet poll/activity refresh queued behind this load must
		// neither clear its flag early nor leave it stuck, and an
		// explicit fetch queued behind a slow load owns the flag
		// from the click until its own trailing fetch lands.
		const loadingOwner = quiet ? '' : `${channelId}:${++historyLoadSeqRef.current}`;
		if (!quiet) {
			historyLoadingOwnerRef.current = loadingOwner;
			setHistoryLoading(true);
		}
		if (force) {
			// Invalidate at intent time, not when a queued trailing
			// fetch starts: a slow fetch already running may still
			// land successfully afterwards and repopulate the cache,
			// and the trailing fetch must not delete that result
			// before it has a newer one to replace it with.
			historyCache.delete(channelId);
		} else if (channelId === selTextRef.current) {
			const cached = getHistoryCache(channelId);
			// A cached proof without this generation (or from an
			// older one) never paints as this session's history.
			if (cached && cached.proof.sessionGeneration != null && isDiscordHistoryGenerationCurrent(cached.proof.sessionGeneration, generation)) {
				setHistory(cached.messages);
				setHistoryChannelId(channelId);
				setHistoryError(null);
				setHistoryWarning(cached.warning ?? null);
				// Cached paint, cached proof: original fetch time,
				// marked cache (stale past the main freshness
				// window), never a just-fetched claim.
				setHistoryProof({
					...cached.proof,
					fromCache: true,
					stale:
						cached.proof.stale === true ||
						cached.proof.fetchedAt == null ||
						Date.now() - cached.proof.fetchedAt > 10_000,
				});
			}
		}
		try {
			// Sequential single flight per channel: a plain open joins
			// the running fetch; force (explicit button, message
			// activity, quiet poll) queues one trailing force fetch
			// instead of superseding and discarding the running one.
			// force reaches main too, so the explicit fetch is never
			// answered with the SWR stale copy (an empty or failed
			// first load used to stick invisibly). The cache is
			// written inside the loader, once per actual fetch, so a
			// landed success reaches the cache even if every waiter
			// has since switched channel or unmounted; sequential
			// fetches mean it can never overwrite a newer result.
			// Explicit = user-asked force (history button / retry /
			// context menu / post-action refresh), never the quiet
			// poll/activity force. The flag travels renderer flight
			// -> IPC -> main gate so backoff, the total deadlines and
			// trailing coalescing cannot drop it unissued; the
			// loader receives the fetch's own explicit flag (a quiet
			// trailing fetch coalesced with an explicit click runs
			// as explicit, and vice versa never downgrades it).
			const outcome = await historyFlight.request(channelId, force, async (fetchForce, isAbandoned, fetchExplicit) => {
				try {
					const result = await api.discordMessages(channelId, 20, fetchForce, fetchExplicit);
					// An abandoned (timed-out) fetch landing late must
					// not overwrite a newer fetch's cache entry, and a
					// fetch from a previous session/guild generation
					// must not cache or prove anything in the new one.
					if (result.ok && !isAbandoned() && generationCurrent()) {
						const rows = result.data ?? [];
						// Fetch/store proof from main's freshness
						// metadata: a stale SWR answer keeps its
						// original landing time and cache/stale
						// flags; missing metadata is unknown time,
						// never "just fetched".
						const proof: DiscordHistoryFetchProof = {
							channelId,
							count: rows.length,
							newestId: rows[rows.length - 1]?.id ?? null,
							messageIds: rows.map((row) => row.id),
							fetchedAt: result.historyFetchedAt ?? null,
							fromCache: result.historyFromCache === true,
							stale: result.historyStale === true,
							sessionGeneration: generation,
						};
						setHistoryCache(channelId, {messages: rows, proof, warning: result.warning ?? null});
						// The header proof belongs to the channel on
						// screen: a background fetch landing after a
						// switch must not overwrite the new channel's
						// proof (its own proof restores from cache /
						// refetch on return). Cache write above is
						// per-channel and always safe.
						if (channelId === selTextRef.current) setHistoryProof(proof);
					}
					return result;
				} catch {
					return {ok: false, error: '履歴を取得できませんでした。'};
				}
			}, force && !quiet);
			const result = outcome.result;
			if (!generationCurrent()) return false;
			recordOutcome(result.ok, outcome, result.retryAfterMs);
			// Paint only the channel still on screen; switching away
			// and back joins the same flight (or its trailing fetch),
			// so the landed result is painted then, never lost.
			// The unread badge clears only on render proof (below),
			// not on fetch landing.
			if (channelId === selTextRef.current) {
				if (result.ok) {
					setHistory(result.data ?? []);
					setHistoryChannelId(channelId);
					setHistoryError(null);
					setHistoryWarning(result.warning ?? null);
				} else if (outcome.retry == null || outcome.attempt > 1) {
					// Never render a failure as an empty channel. A
					// first failure with a trailing retry already
					// queued defers to that retry instead of flashing
					// an error it is about to replace; a repeated
					// failure surfaces even if another retry queued.
					setHistoryError(result.error ?? '履歴を取得できませんでした。');
					setHistoryChannelId(channelId);
				}
			}
			if (!quiet && !result.ok && outcome.retry != null && outcome.attempt === 1) {
				// Hold the loading flag across the queued retry: the
				// retry caller may be quiet and own no flag, and
				// clearing here would re-enable the fetch button over
				// an empty list with no error shown yet. The retry
				// waiter paints its own result/error when it lands.
				await outcome.retry.catch(() => undefined);
			}
			return result.ok;
		} catch (error) {
			// Flight timeout/abandonment: the fetch never settled, so
			// there is no result to paint. Surface error + retry
			// explicitly instead of leaving loading/empty forever;
			// the flight is already freed for the next attempt. An
			// abandonment from a session/guild switch is discarded
			// silently here because the new surface owns the state;
			// it must not paint the old session's error either.
			if (!generationCurrent()) return false;
			recordOutcome(false, error instanceof Error ? error : undefined);
			if (channelId === selTextRef.current) {
				setHistoryError(
					error instanceof Error && error.name === 'DiscordHistoryFlightAbandonedError'
						? '履歴の取得を取り消しました（直近20件）。再取得してください。'
						: '履歴の取得が時間内に終わりませんでした（直近20件）。再取得してください。',
				);
				setHistoryChannelId(channelId);
			}
			return false;
		} finally {
			if (!quiet && historyLoadingOwnerRef.current === loadingOwner) {
				historyLoadingOwnerRef.current = '';
				setHistoryLoading(false);
			}
		}
	}, [api]);
	// Explicit history fetch always reveals its result: leave
	// settings before loading, so success and failure land on
	// the always-expanded center.
	const fetchHistoryExplicit = useCallback((key: string) => {
		if (!key) return;
		setView('main');
		// Explicit guarantee: even with no bridge the click ends
		// in an explicit error + retry on the history surface,
		// never a silent no-op over an empty/unknown proof line.
		if (api == null) {
			setHistoryError('履歴を取得できませんでした（直近20件）。再取得してください。');
			setHistoryChannelId(key);
			return;
		}
		void loadHistory(key, true);
	}, [api, loadHistory]);
	// Wall-clock deadline enforcement on display return: timers
	// throttled while background/minimized must not leave an
	// explicit fetch in loading past its deadline with no error.
	useEffect(() => {
		if (displayVisible) historyFlight.enforceDeadlines();
	}, [displayVisible]);
	useEffect(() => {
		const chatId = activeDm ? discordDmHistoryKey(selGuild, activeDm) : selText || selVoice;
		if (chatId) void loadHistory(chatId);
	}, [activeDm, loadHistory, selGuild, selText, selVoice]);
	// Open channel stays current: Gateway message activity
	// (every messageCreate/Update/Delete, channel id only)
	// refreshes the open channel immediately, coalesced so a
	// burst costs one fetch. The 10 s quiet poll remains only
	// as a fallback for a missed event / REST-only mode; it no
	// longer sets the normal new-message delay. Quiet = no
	// loading flicker; scroll handling in the history effect
	// keeps reading position / new-below pill.
	useEffect(() => {
		const chatId = activeDm ? discordDmHistoryKey(selGuild, activeDm) : selText || selVoice;
		if (!chatId || !displayVisible) return;
		// A different channel does not inherit this channel's
		// failure backoff.
		if (historyFailureRef.current.channelId !== chatId) {
			historyFailureRef.current = {channelId: chatId, count: 0, backoffUntil: 0};
		}
		let cancelled = false;
		let activityTimer: number | null = null;
		let pollTimer: number | null = null;
		const unsubscribe = api?.onDiscordMessageActivity?.((channelId) => {
			const dmActivity = activeDm !== '' && channelId === `dm:${activeDm}`;
			if ((channelId !== chatId && !dmActivity) || activityTimer != null) return;
			// Coalesce bursts, space quiet starts, and honour the
			// failure backoff: a busy/failing channel must not drive
			// back-to-back force fetches.
			const failure = historyFailureRef.current;
			const wait = Math.max(
				250,
				discordHistoryQuietWaitMs(
					Date.now(),
					lastQuietHistoryStartRef.current,
					failure.channelId === chatId ? failure.backoffUntil : 0,
				),
			);
			activityTimer = window.setTimeout(() => {
				activityTimer = null;
				void loadHistory(chatId, true, true);
			}, wait);
		});
		// Poll as a timeout chain scheduled after each load settles,
		// with exponential backoff on consecutive failures (cap
		// 120 s) instead of a fixed 10 s interval hammering a
		// failing endpoint. Success returns it to 10 s.
		const schedulePoll = (delayMs: number): void => {
			pollTimer = window.setTimeout(() => {
				void (async () => {
					await loadHistory(chatId, true, true);
					if (cancelled) return;
					const failure = historyFailureRef.current;
					schedulePoll(
						discordHistoryPollDelayMs(failure.channelId === chatId ? failure.count : 0),
					);
				})();
			}, delayMs);
		};
		schedulePoll(discordHistoryPollDelayMs(historyFailureRef.current.count));
		return () => {
			cancelled = true;
			if (pollTimer != null) window.clearTimeout(pollTimer);
			if (activityTimer != null) window.clearTimeout(activityTimer);
			unsubscribe?.();
		};
	}, [activeDm, api, displayVisible, loadHistory, selGuild, selText, selVoice]);
	// No auto-open effect: selection alone never opens the center
	// panel; only channel-row click handlers below do.
	const runAction = useCallback(
		async (
			action: string,
			payload: Record<string, unknown>,
			confirmText: string | null,
			successText: string,
		): Promise<boolean> => {
			if (api == null) return false;
			if (confirmText != null && !window.confirm(confirmText)) return false;
			// Message send/edit: bounded pending. A result landing
			// after the deadline is discarded here, so its success
			// side effects (say/history) can never paint late.
			const bounded = action === 'dm-send' || action === 'message-edit' || action === 'message-reply';
			let result: DiscordActionResult<Record<string, unknown>> | null;
			try {
				result = bounded
					? await withDiscordMessageSendDeadline(api.discordAction(action, payload))
					: await api.discordAction(action, payload);
			} catch (error) {
				say(error instanceof Error ? error.message : 'Botアクションに失敗しました。再度お試しください。', false);
				return false;
			}
			if (result == null) { say('Botアクションに失敗しました。再度お試しください。', false); return false; }
			if (result.ok) {
				say(successText);
				const url = result.data?.url;
				setOutput(typeof url === 'string' ? url : '');
				if (selGuild && !action.startsWith('message-')) {
					// Mutation: renderer cache must not serve the
					// pre-action state (main cache is invalidated
					// adapter-side; force past the fresh window).
					// Message actions only reload history below.
					guildCache.delete(selGuild);
					await refreshGuild(selGuild, false, true);
				}
				if (action.startsWith('message-')) {
					const historyKey = activeDm ? discordDmHistoryKey(selGuild, activeDm) : selText || selVoice;
					if (historyKey) await loadHistory(historyKey, true);
				}
				return true;
			}
			say(result.error ?? 'Botアクションに失敗しました。', false);
			return false;
		},
		[activeDm, api, loadHistory, refreshGuild, say, selGuild, selText, selVoice],
	);

	const startReply = useCallback((entry: DiscordMessageInfo, forHistoryKey: string) => {
		setSelMessage(entry.id);
		setReplyTarget({
			messageId: entry.id,
			author: entry.author,
			content: entry.content.slice(0, 120),
			historyKey: forHistoryKey,
		});
		requestAnimationFrame(() => composerRef.current?.focus());
	}, []);
	const sendChannel = useCallback(() => {
		const chatId = selText || selVoice;
		const key = `text:${chatId}`;
		const content = draftFor(key);
		if (api == null || !chatId || content.trim() === '') return;
		const contentError = discordMessageContentError(content);
		if (contentError != null) { say(contentError, false); return; }
		const generation = messageSendTrackerRef.current.begin(key);
		if (generation == null) { say('送信中です。完了するか時間切れになるまで待ってください。', false); return; }
		setSendPending(key, true);
		setDraftFor(key, '');
		const reply = replyTarget != null && replyTarget.historyKey === chatId ? replyTarget : null;
		const sendPromise = reply != null
			? api.discordAction('message-reply', {guildId: selGuild, channelId: chatId, messageId: reply.messageId, content})
			: api.discordSendMessage(chatId, content);
		void withDiscordMessageSendDeadline(sendPromise)
			.then((result) => {
				if (!messageSendTrackerRef.current.isCurrent(key, generation)) return;
				if (result.ok) {
					say(reply != null ? '返信を送信しました。' : 'メッセージを送信しました。');
					if (reply != null) setReplyTarget(null);
					void loadHistory(chatId, true);
				}
				else {
					// Restore only into an empty draft: text typed
					// while pending is newer intent, never clobbered.
					setDrafts((previous) => (previous[key] ? previous : {...previous, [key]: content}));
					say(result.error ?? '送信に失敗しました。', false);
				}
			})
			.catch((error: unknown) => {
				if (!messageSendTrackerRef.current.isCurrent(key, generation)) return;
				setDrafts((previous) => (previous[key] ? previous : {...previous, [key]: content}));
				say(error instanceof Error ? error.message : '送信に失敗しました。再度お試しください。', false);
			})
			.finally(() => {
				messageSendTrackerRef.current.finish(key, generation);
				setSendPending(key, false);
			});
	}, [api, draftFor, loadHistory, replyTarget, say, selGuild, selText, selVoice, setDraftFor, setSendPending]);
	// Composer sends only to the open DM; the manual-ID entry is a
	// separate explicit destination. Both share the per-user draft
	// key, so the same user never has two drafts, and a residual
	// manual ID can never hijack or empty the open DM's composer.
	const sendDm = useCallback((manualEntry = false) => {
		const targetId = resolveDiscordDmSendTarget({activeDm, manualUserId, selMember, manualEntry});
		const key = discordDmDraftKey(targetId);
		const content = draftFor(key);
		if (!targetId || content.trim() === '') return;
		// No selected guild is not a send blocker: a notification
		// DM has no guild of its own. selGuild travels only as a
		// resolution hint; main proves a shared guild (hint, else
		// probe) before sending, and names the failure if none.
		const contentError = discordMessageContentError(content);
		if (contentError != null) { say(contentError, false); return; }
		const generation = messageSendTrackerRef.current.begin(key);
		if (generation == null) { say('送信中です。完了するか時間切れになるまで待ってください。', false); return; }
		setSendPending(key, true);
		setDraftFor(key, '');
		const dmReply = !manualEntry && replyTarget != null &&
			replyTarget.historyKey === discordDmHistoryKey(selGuild, targetId) ? replyTarget : null;
		void (dmReply != null
			? runAction('message-reply', {guildId: selGuild, channelId: `dm:${targetId}`, messageId: dmReply.messageId, content}, null, '返信を送信しました。')
			: runAction('dm-send', {guildId: selGuild, userId: targetId, content}, null, 'Bot DMを送信しました。'))
			.then((ok) => {
				if (!messageSendTrackerRef.current.isCurrent(key, generation)) return;
				if (!ok) {
					setDrafts((previous) => (previous[key] ? previous : {...previous, [key]: content}));
				} else if (activeDm === targetId) {
					if (dmReply != null) setReplyTarget(null);
					void loadHistory(discordDmHistoryKey(selGuild, targetId), true);
				}
			})
			.catch(() => {
				if (!messageSendTrackerRef.current.isCurrent(key, generation)) return;
				setDrafts((previous) => (previous[key] ? previous : {...previous, [key]: content}));
			})
			.finally(() => {
				messageSendTrackerRef.current.finish(key, generation);
				setSendPending(key, false);
			});
	}, [activeDm, draftFor, loadHistory, manualUserId, replyTarget, runAction, say, selGuild, selMember, setDraftFor, setSendPending]);
	// Inline edit entry: Bot's own message only (reason shown for
	// others in the menu/hover/panel). Opens the editor in the row.
	const startEditMessage = useCallback((entry: DiscordMessageInfo, forHistoryKey: string) => {
		const reason = discordMessageEditDisabledReason({
			own: entry.own,
			content: entry.content,
			messageContentEnabled: bot?.messageContentEnabled,
		});
		if (reason != null) { say(reason, false); return; }
		setSelMessage(entry.id);
		setEditingMessage({messageId: entry.id, historyKey: forHistoryKey, content: entry.content, pending: false, error: null});
	}, [bot?.messageContentEnabled, say]);
	const submitEditMessage = useCallback(() => {
		const editing = editingMessage;
		if (editing == null || editing.pending) return;
		const contentError = discordMessageContentError(editing.content);
		if (contentError != null) {
			setEditingMessage({...editing, error: contentError});
			return;
		}
		const key = `edit:${editing.historyKey}:${editing.messageId}`;
		const generation = messageSendTrackerRef.current.begin(key);
		if (generation == null) {
			setEditingMessage({...editing, error: '編集中です。完了するか時間切れになるまで待ってください。'});
			return;
		}
		setSendPending(key, true);
		setEditingMessage({...editing, pending: true, error: null});
		const channelId = activeDm ? `dm:${activeDm}` : selText || selVoice;
		void runAction(
			'message-edit',
			{guildId: selGuild, channelId, messageId: editing.messageId, content: editing.content},
			null,
			'メッセージを編集しました。',
		)
			.then((ok) => {
				if (!messageSendTrackerRef.current.isCurrent(key, generation)) return;
				if (ok) {
					// Reflect immediately in the row (history reload
					// in runAction confirms from Discord; a stale
					// reload must not resurrect the old body here).
					setHistory((previous) =>
						historyChannelId === editing.historyKey
							? previous.map((entry) =>
									entry.id === editing.messageId
										? {...entry, content: editing.content, edited: true}
										: entry,
								)
							: previous,
					);
					setEditingMessage((current) =>
						current?.messageId === editing.messageId ? null : current,
					);
				} else {
					// Failure stays inline with the editor open;
					// runAction already said the named reason.
					setEditingMessage((current) =>
						current?.messageId === editing.messageId
							? {...current, pending: false, error: '編集に失敗しました。理由を確認して再試行してください。'}
							: current,
					);
				}
			})
			.catch(() => {
				if (!messageSendTrackerRef.current.isCurrent(key, generation)) return;
				setEditingMessage((current) =>
					current?.messageId === editing.messageId
						? {...current, pending: false, error: '編集に失敗しました。再度お試しください。'}
						: current,
				);
			})
			.finally(() => {
				messageSendTrackerRef.current.finish(key, generation);
				setSendPending(key, false);
			});
	}, [activeDm, editingMessage, historyChannelId, runAction, selGuild, selText, selVoice, setSendPending]);
	// Fluxer composer feel: Enter sends, Shift+Enter newline, IME
	// composition Enter never sends (Japanese input safety).
	const composerKeyDown = (send: () => void) => (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
		if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
			event.preventDefault();
			send();
		}
	};
	const openDm = useCallback((memberId: string, focusComposer = false) => {
		pendingBadgeClearRef.current = {
			historyKey: discordDmHistoryKey(selGuildRef.current, memberId),
			dmAuthorId: memberId,
		};
		// Selecting a DM closes the DM window: the conversation
		// itself lives in the always-expanded center.
		setDmWindowOpen(false);
		setSelMember(memberId);
		setActiveDm(memberId);
		setSelMessage('');
		// One current destination, like Fluxer: DM replaces any
		// text/voice selection (selectText already does the reverse).
		setSelText('');
		setSelVoice('');
		selTextRef.current = discordDmHistoryKey(selGuildRef.current, memberId);
		if (focusComposer) requestAnimationFrame(() => composerRef.current?.focus());
	}, []);
	// Render proof: after the center paints, read the rows
	// back from the DOM (count + newest message id, or the empty
	// marker). This — not selecting the row, not the fetch
	// landing — is what lets the UI claim "表示中", and the
	// unread badge clears only when the painted rows match the
	// fetch proof for this channel and generation.
	useEffect(() => {
		const historyKey = activeDm ? discordDmHistoryKey(selGuild, activeDm) : selText || selVoice;
		if (view !== 'main' || historyKey === '' || historyChannelId !== historyKey) return;
		const generation = historyGenerationRef.current;
		const frame = requestAnimationFrame(() => {
			if (!isDiscordHistoryGenerationCurrent(generation, historyGenerationRef.current)) return;
			const list = messageListRef.current;
			if (list == null || list.getClientRects().length === 0) return;
			const rows = Array.from(list.querySelectorAll<HTMLElement>('[data-discord-message-id]'));
			const emptyPainted = list.querySelector('[data-discord-history-empty="true"]') != null;
			if (rows.length === 0 && !emptyPainted) return;
			const renderProof: DiscordHistoryRenderProof = {
				channelId: historyKey,
				count: rows.length,
				newestId: rows[rows.length - 1]?.dataset.discordMessageId ?? null,
				messageIds: rows.map((row) => row.dataset.discordMessageId ?? ''),
				renderedAt: Date.now(),
				sessionGeneration: generation,
			};
			setHistoryRenderProof((previous) =>
				previous != null &&
				discordHistoryProofsMatch(
					{channelId: previous.channelId, count: previous.count, newestId: previous.newestId, messageIds: previous.messageIds, fetchedAt: null, sessionGeneration: previous.sessionGeneration},
					renderProof,
					generation,
				)
					? previous
					: renderProof,
			);
			const proof = historyProof;
			// A notice that badged while this destination was open
			// but not yet rendered (or after an earlier clear) has
			// no pending entry; the rendered proof for the open
			// destination itself is the clear authority, bounded
			// by the fetch landing time below.
			const pending = pendingBadgeClearRef.current ?? {
				historyKey,
				channelId: activeDm ? undefined : historyKey,
				dmAuthorId: activeDm || undefined,
			};
			if (
				pending.historyKey === historyKey &&
				proof != null &&
				proof.channelId === historyKey &&
				discordHistoryProofsMatch(proof, renderProof, generation)
			) {
				// Clear only notices applied at or before this
				// snapshot landed: a notice that arrived after the
				// fetch (or after a stale cache copy was taken)
				// keeps its badge, and the pending clear stays
				// armed so the next newer rendered proof — not
				// this older one — clears it.
				let cleared = true;
				if (pending.dmAuthorId) cleared = clearDmBadgeThrough(pending.dmAuthorId, proof.fetchedAt) && cleared;
				if (pending.channelId) cleared = clearChannelBadgeThrough(pending.channelId, proof.fetchedAt) && cleared;
				if (cleared) pendingBadgeClearRef.current = null;
			}
		});
		return () => cancelAnimationFrame(frame);
	}, [activeDm, history, historyChannelId, historyProof, selGuild, selText, selVoice, view]);
	// Stick to the newest message only while already at the bottom
	// (Fluxer message list); reading history is never yanked away,
	// a jump-to-present pill offers the way back instead.
	useEffect(() => {
		historyAtBottomRef.current = true;
		setHistoryAtBottom(true);
		setHistoryNewBelow(false);
	}, [selText, selVoice]);
	useEffect(() => {
		const list = messageListRef.current;
		if (list == null) return;
		if (historyAtBottomRef.current) {
			list.scrollTop = list.scrollHeight;
			setHistoryNewBelow(false);
		} else if (history.length > 0) {
			setHistoryNewBelow(true);
		}
	}, [history, selText, selVoice]);
	const jumpToPresent = useCallback(() => {
		const list = messageListRef.current;
		if (list != null) list.scrollTop = list.scrollHeight;
		historyAtBottomRef.current = true;
		setHistoryAtBottom(true);
		setHistoryNewBelow(false);
	}, []);
	// Context menu closes on outside click / Esc (before mode Esc).
	const closeContextMenu = useCallback(() => {
		setContextMenu((menu) => {
			menu?.returnFocus?.focus();
			return null;
		});
	}, []);
	useEffect(() => {
		if (contextMenu == null) return;
		const close = () => setContextMenu(null);
		const onKey = (event: KeyboardEvent) => {
			// Esc restores focus to the row that opened the menu
			// (Fluxer context-menu convention); outside click does not.
			if (event.key === 'Escape') { event.stopPropagation(); closeContextMenu(); }
		};
		document.addEventListener('mousedown', close);
		window.addEventListener('keydown', onKey, true);
		return () => { document.removeEventListener('mousedown', close); window.removeEventListener('keydown', onKey, true); };
	}, [closeContextMenu, contextMenu]);


	// DM window: Esc closes the window first, not Discord mode
	// (capture + stopPropagation beats the host's mode Esc).
	useEffect(() => {
		if (!dmWindowOpen) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.key === 'Escape') {
				event.stopPropagation();
				setDmWindowOpen(false);
				dmButtonRef.current?.focus();
			}
		};
		window.addEventListener('keydown', onKey, true);
		return () => window.removeEventListener('keydown', onKey, true);
	}, [dmWindowOpen]);

	// --- Call controls: one handler set for the sidebar connected panel,
	// the center call bar and context menus (same state everywhere).
	const joinVoice = useCallback((channelId: string, skipConfirm = false) => {
		if (api == null || !selGuild || !channelId || bot?.voiceStatus === 'connecting') return;
		if (bot?.voiceChannelId === channelId || joiningVoiceRef.current === channelId) return;
		// Fluxer default: joining needs no confirmation. Only the
		// Accessibility confirm-before-joining setting asks, and a
		// double click / context-menu join already counts as explicit.
		if (!skipConfirm && Accessibility.confirmBeforeJoiningVoiceChannels) {
			const name = channels.find((channel) => channel.id === channelId)?.name ?? 'ボイスチャンネル';
			if (!window.confirm(`ボイスチャンネル「${name}」へBotが参加しますか？`)) return;
		}
		joiningVoiceRef.current = channelId;
		void api.discordJoinVoice(selGuild, channelId).then((result) => {
			if (result.ok) { setBot(result.data ?? null); say('参加しました（受信中・送信停止中）。'); }
			else say(result.error ?? '参加に失敗しました。', false);
		}).catch(() => {
			// IPC-level failure (main timeout/restart): explicit and
			// retryable, never a silent stuck "joining" state.
			say('参加に失敗しました。再度参加してください。', false);
		}).finally(() => { if (joiningVoiceRef.current === channelId) joiningVoiceRef.current = null; });
	}, [api, bot?.voiceChannelId, bot?.voiceStatus, channels, say, selGuild]);
	// Voice row activation = Fluxer channel list: single click (and
	// Enter/Space, which fire the button click) selects AND joins,
	// unless the double-click accessibility setting is on. The
	// joined channel only opens; another channel moves the Bot.
	const activateVoice = useCallback((channelId: string, gesture: DiscordVoiceGesture) => {
		// Badge clears on render proof of this channel's history,
		// not on the click intent.
		pendingBadgeClearRef.current = {historyKey: channelId, channelId};
		setSelMessage('');
		setSelVoice(channelId);
		setSelText('');
		setActiveDm('');
		selTextRef.current = channelId;
		const activation = resolveDiscordVoiceActivation(gesture, {
			joined: bot?.voiceChannelId === channelId,
			connecting: bot?.voiceStatus === 'connecting' || joiningVoiceRef.current === channelId,
			requiresDoubleClick: Accessibility.voiceChannelJoinRequiresDoubleClick,
			confirmBeforeJoining: Accessibility.confirmBeforeJoiningVoiceChannels,
		});
		if (activation === 'join') joinVoice(channelId, true);
		else if (activation === 'confirm-join') joinVoice(channelId);
	}, [bot?.voiceChannelId, bot?.voiceStatus, joinVoice]);
	// Open a voice channel's in-chat WITHOUT joining voice:
	// selection becomes the chat destination (history +
	// composer already key off selVoice), the Bot's voice
	// connection is untouched wherever it is.
	const openVoiceChat = useCallback((channelId: string) => {
		const open = resolveDiscordVoiceChatOpen(channelId, bot?.voiceChannelId ?? null);
		if (open == null) return;
		pendingBadgeClearRef.current = {historyKey: open.chatChannelId, channelId: open.chatChannelId};
		setSelMessage('');
		setReplyTarget(null);
		setSelVoice(open.chatChannelId);
		setSelText('');
		setActiveDm('');
		selTextRef.current = open.chatChannelId;
		requestAnimationFrame(() => composerRef.current?.focus());
	}, [bot?.voiceChannelId]);
	const selectText = useCallback((channelId: string, focusComposer = false) => {
		setSelText(channelId);
		setSelVoice('');
		setActiveDm('');
		// Synchronous: a same-tick loadHistory (context-menu refresh)
		// must already see this channel as current.
		selTextRef.current = channelId;
		setSelMessage('');
		pendingBadgeClearRef.current = {historyKey: channelId, channelId};
		if (focusComposer) requestAnimationFrame(() => composerRef.current?.focus());
	}, []);
	// Guild switch = Fluxer rail: channel/member selection from the
	// previous guild never leaks into the next one. Returning to the
	// guild the Bot is connected in reselects the joined channel.
	const selectGuild = useCallback((guildId: string) => {
		clearGuildBadge(guildId);
		if (guildId === selGuild) { void refreshGuild(guildId); return; }
		// Guild switch is a new history generation: flights from
		// the previous guild are abandoned and their late results
		// / proofs cannot land in this guild (DM history keys are
		// guild-scoped; returning to a guild refetches).
		historyGenerationRef.current += 1;
		historyFlight.abandonAll();
		setHistoryProof(null); setHistoryRenderProof(null);
		setHistoryLoading(false); historyLoadingOwnerRef.current = '';
		setDmWindowOpen(false);
		setSelGuild(guildId);
		setActiveDm('');
		setSelText('');
		setSelMember('');
		setSelRole('');
		setSelMessage('');
		setOutput('');
		setInviteUrl('');
		setManualUserId('');
		pendingBadgeClearRef.current = null;
		setHistoryError(null); setHistoryWarning(null);
		const joinedVoice = bot?.voiceGuildId === guildId ? bot?.voiceChannelId ?? '' : '';
		if (joinedVoice) pendingBadgeClearRef.current = {historyKey: joinedVoice, channelId: joinedVoice};
		setSelVoice(joinedVoice);
		selTextRef.current = joinedVoice;
		void refreshGuild(guildId);
	}, [bot?.voiceChannelId, bot?.voiceGuildId, refreshGuild, selGuild]);
	const leaveVoice = useCallback(() => {
		if (api == null) return;
		const cancelling = bot?.voiceStatus === 'connecting';
		const leftChannelId = bot?.voiceChannelId ?? null;
		void api.discordLeaveVoice().then((result) => {
			// Non-retained VC badges: leaving drops the left
			// channel's voice badge (all voice badges when the
			// joined channel was unknown, e.g. cancelling a join).
			if (result.data?.voiceChannelId == null) clearVoiceBadges(leftChannelId);
			setBot(result.data ?? null);
			say(cancelling ? 'ボイス参加を取り消しました。' : 'ボイスから退出しました。');
		}).catch(() => say('退出に失敗しました。再度お試しください。', false));
	}, [api, bot?.voiceChannelId, bot?.voiceStatus, say]);
	const toggleSending = useCallback(() => {
		if (api == null || !isDiscordVoiceSendUiVisible()) return;
		const next = !(bot?.sending ?? false);
		// Call-control toggle: the click itself is the explicit
		// action (Fluxer mute/share toggles never confirm).
		void (async () => {
			if (next) {
				// Single post-master gate (overall + effective +
				// explicit mute, PTT) reported and landed before
				// sending starts, so Discord-only use never
				// inherits a stale or weaker gate.
				await reportStudioVoiceGateState();
				// Discord-only sending runs the same fixed-input
				// preparation as a Fluxer call (the bridge lifecycle
				// only runs it while a Fluxer room is joined):
				// one-time input-volume migration + standard-device
				// sync. Unresolved device = explicit Master OUT
				// no-send via the screen-independent engine gate
				// (MicDeviceSync reports it; no raw mic is
				// substituted and the old device never sends).
				// Sending still enables so the separate designated-
				// output direct audio share flows, and the Master
				// portion resumes by itself on resolution.
				await ensureFixedTrackInputVolumeMigrated().catch(() => null);
				const sync = await verifyStandardMicSync().catch(() => getStandardMicSyncState());
				if (sync.unresolved) {
					setDiscordSendUnavailable(`Master無送信（直接音声共有のみ）: ${sync.message ?? '標準入力デバイスを解決できません。'}`);
				}
			}
			const result = await api.discordSetSending(next);
			if (result.ok) { setBot(result.data ?? null); say(next ? 'Mix音声送信を開始しました。' : 'Mix音声送信を停止しました。'); }
			else say(result.error ?? '送信切替に失敗しました。', false);
			void refreshAll();
		})().catch(() => say('送信切替に失敗しました。再度お試しください。', false));
	}, [api, bot?.sending, refreshAll, say]);
	// Device becomes unresolved mid-send (Discord-only
	// included): display only here. The actual Master OUT
	// stop is screen-independent — MicDeviceSync reports the
	// block to the engine gate on every transition, so
	// closing this mode never resumes sending from the
	// previously synced device, the direct audio share keeps
	// flowing, and resolution resumes the Master portion of
	// the same send without a fresh toggle.
	const botSendingRef = useRef(false);
	useEffect(() => { botSendingRef.current = bot?.sending === true; }, [bot?.sending]);
	useEffect(() => onStandardMicSyncChange((sync) => {
		if (!botSendingRef.current) return;
		if (sync.unresolved) {
			say(`Master無送信（直接音声共有のみ）: ${sync.message ?? '標準入力デバイスを解決できません。'}`, false);
			setDiscordSendUnavailable(`Master無送信（直接音声共有のみ）: ${sync.message ?? '標準入力デバイスを解決できません。'}`);
		} else {
			setDiscordSendUnavailable(null);
		}
	}), [say]);
	const toggleReceiving = useCallback(() => {
		if (api == null) return;
		void api.discordSetReceiving(!(bot?.receiving ?? false)).then((result) => {
			if (result.ok) setBot(result.data ?? null);
			else say(result.error ?? '受信切替に失敗しました。', false);
		}).catch(() => say('受信切替に失敗しました。再度お試しください。', false));
	}, [api, bot?.receiving, say]);
	useEffect(() => {
		if (api == null || isDiscordVoiceSendUiVisible() || bot?.sending !== true) return;
		if (stoppingHiddenDiscordSendRef.current) return;
		stoppingHiddenDiscordSendRef.current = true;
		void api.discordSetSending(false).then((result) => {
			if (result.ok) setBot(result.data ?? null);
		}).catch(() => undefined).finally(() => {
			stoppingHiddenDiscordSendRef.current = false;
		});
	}, [api, bot?.sending]);

	// --- Context menus everywhere (Fluxer convention), one menu surface.
	type MenuItem = {label: string; danger?: boolean; disabled?: boolean; disabledReason?: string; onSelect: () => void};
	const openMenu = useCallback((event: {preventDefault: () => void; clientX: number; clientY: number; currentTarget: HTMLElement}, label: string, items: Array<MenuItem>) => {
		event.preventDefault();
		// Disabled items stay visible with their reason (inside
		// the item and in aria-label): omitting them made the
		// reason unreachable, and a menu whose items were all
		// disabled did not open at all. Normalization guarantees
		// no disabled item is ever reasonless.
		const normalized = normalizeDiscordContextMenuItems(items);
		if (normalized.length === 0) { setContextMenu(null); return; }
		setContextMenu({x: event.clientX, y: event.clientY, label, items: normalized, returnFocus: event.currentTarget});
	}, []);

	// --- Assigned keybinds act here while the mode is open.
	const navHandlerRef = useRef<(action: DiscordNavAction) => boolean>(() => false);
	useEffect(() => {
		navHandlerRef.current = (action) => {
			if (action === 'focus_composer') {
				// Consumed so Fluxer behind does not react.
				requestAnimationFrame(() => composerRef.current?.focus());
				return true;
			}
			if (action === 'open_context_menu') {
				const focused = document.activeElement as HTMLElement | null;
				const target = focused?.closest<HTMLElement>('[data-discord-context="true"]');
				if (target == null) return false;
				const rect = target.getBoundingClientRect();
				target.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, clientX: rect.left + 8, clientY: rect.bottom}));
				return true;
			}
			if (action === 'nav_guild_next' || action === 'nav_guild_prev') {
				if (guilds.length === 0) return true;
				const index = guilds.findIndex((guild) => guild.id === selGuild);
				const next = guilds[index < 0 ? (action === 'nav_guild_next' ? 0 : guilds.length - 1) : (index + (action === 'nav_guild_next' ? 1 : -1) + guilds.length) % guilds.length]!;
				selectGuild(next.id);
				requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-guild-id="${next.id}"]`)?.focus());
				return true;
			}
			const orderedText = groupDiscordChannels(channels).flatMap((group) => group.channels).filter((channel) => channel.kind === 'text');
			const threadChannels = channels.filter((channel) => channel.kind === 'thread' && channel.viewable !== false);
			const allText = [...orderedText, ...threadChannels];
			const pool = action.startsWith('nav_unread') || action.startsWith('nav_mention')
				? allText.filter((channel) => (unreadCounts.get(channel.id) ?? 0) > 0)
				: allText;
			if (pool.length === 0) return true;
			const index = pool.findIndex((channel) => channel.id === selText);
			const delta = action.endsWith('_next') ? 1 : -1;
			const next = pool[index < 0 ? (delta > 0 ? 0 : pool.length - 1) : (index + delta + pool.length) % pool.length]!;
			selectText(next.id);
			return true;
		};
	});
	useEffect(() => {
		discordNavHandler = (action) => navHandlerRef.current(action);
		return () => { discordNavHandler = null; };
	}, []);
	// Initial focus lands on the selected server (or back), never nowhere.
	useEffect(() => {
		const frame = requestAnimationFrame(() => {
			if (document.activeElement != null && document.activeElement !== document.body) return;
			const selected = document.querySelector<HTMLElement>('[data-flx="discord.mode.rail.guild"][aria-current="page"]');
			(selected ?? document.querySelector<HTMLElement>('[data-flx="discord.mode.back"]'))?.focus();
		});
		return () => cancelAnimationFrame(frame);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	// Master gate state (mute/PTT) changes outside React: tick
	// while sending so the no-send reason follows it promptly.
	useEffect(() => {
		if (bot?.sending !== true && !bot?.botServerMute && !bot?.botSelfMute) return;
		const timer = window.setInterval(() => setGateTick((tick) => tick + 1), 500);
		return () => window.clearInterval(timer);
	}, [bot?.botSelfMute, bot?.botServerMute, bot?.sending]);
	// Channel edit fields reflect the selected channel's current
	// name/topic/slowmode once per channel switch (never clobber
	// typing on a background refresh of the same channel).
	useEffect(() => {
		const chatId = activeDm ? '' : selText || selVoice;
		if (!chatId) { editChannelSyncRef.current = ''; return; }
		if (editChannelSyncRef.current === chatId) return;
		const channel = channels.find((entry) => entry.id === chatId);
		if (channel == null) return;
		editChannelSyncRef.current = chatId;
		setEditChannelName(channel.name);
		setEditChannelTopic(channel.topic ?? '');
		setSlowmode(channel.slowmodeSeconds ?? 0);
	}, [activeDm, channels, selText, selVoice]);

	if (api == null) return null;
	// Hidden channels (no ViewChannel) are invisible, categories with
	// no visible children included.
	const visibleChannels = useMemo(() => channels.filter((channel) => channel.viewable !== false), [channels]);
	const voiceChannels = visibleChannels.filter((channel) => channel.kind === 'voice');
	const dmMember = members.find((member) => member.id === (activeDm || selMember));
	const memberName = dmMember?.displayName ?? members.find((member) => member.id === selMember)?.displayName ?? 'メンバー';
	const roleName = overview?.roles.find((role) => role.id === selRole)?.name ?? 'ロール';
	const channelName = visibleChannels.find((channel) => channel.id === selText)?.name ?? 'チャンネル';
	const selTextChannel = visibleChannels.find((channel) => channel.id === selText);
	const voiceName = voiceChannels.find((channel) => channel.id === selVoice)?.name ?? 'ボイスチャンネル';
	const guildName = guilds.find((guild) => guild.id === selGuild)?.name ?? 'サーバー';
	const joinedVoiceName = visibleChannels.find((channel) => channel.id === bot?.voiceChannelId)?.name ?? 'ボイスチャンネル';
	const botName = bot?.botDisplayName ?? bot?.botUsername ?? 'Bot';
	const botSubline = [bot?.botUsername ? `@${bot.botUsername}` : null, 'オフライン表示'].filter(Boolean).join(' ・ ');
	const loggedIn = bot?.loggedIn ?? false;
	// Fluxer channel grouping: root, then categories in Discord
	// position order, exact position order inside each group.
	const channelGroups = useMemo(() => groupDiscordChannels(visibleChannels).filter((group) => group.id === '' || group.channels.length > 0), [visibleChannels]);
	const threadsByParent = useMemo(() => discordThreadsByParent(visibleChannels), [visibleChannels]);
	// Chat destination: text/thread, else voice channel's text chat.
	const chatChannelId = activeDm ? '' : selText || selVoice;
	// DM history target (adapter resolves the DM channel through
	// shared-guild membership); guild channels use their own id.
	const historyKey = activeDm ? discordDmHistoryKey(selGuild, activeDm) : chatChannelId;
	// Only this destination's history may paint; a stale list from
	// the previous channel/DM is treated as not-yet-loaded.
	const visibleHistory = historyKey !== '' && historyChannelId === historyKey ? history : [];
	const visibleHistoryError = historyKey !== '' && historyChannelId === historyKey ? historyError : null;
	const visibleHistoryWarning = historyKey !== '' && historyChannelId === historyKey ? historyWarning : null;
	// Master gate closed (overall/effective/explicit mute, PTT) or
	// Discord-side Bot mute: explicit no-send reason on this surface.
	void gateTick;
	const gateClosedText = (() => {
		try {
			const effective = getEffectiveAudioState();
			return discordSendGateClosedText(bot?.sending === true, {
				overallMuted: isOverallVoiceMutedFromAppState(),
				effectiveMute: effective.effectiveMute,
				serverMute: effective.serverMute,
				serverDeaf: effective.serverDeaf,
				explicitMuted: isExplicitStudioVoiceMuted(),
				pushToTalkGated: !isPushToTalkGateKnownFromAppState() || isPushToTalkGatedFromAppState(),
				botServerMute: bot?.botServerMute,
				botSelfMute: bot?.botSelfMute,
			});
		} catch {
			return discordSendGateClosedText(bot?.sending === true, {
				botServerMute: bot?.botServerMute, botSelfMute: bot?.botSelfMute,
			});
		}
	})();
	const sendUnavailableText = gateClosedText ?? discordSendUnavailable;
	const chatChannel = visibleChannels.find((channel) => channel.id === chatChannelId);
	const threadParent = selTextChannel?.kind === 'thread'
		? visibleChannels.find((channel) => channel.id === selTextChannel.threadParentId) : undefined;
	const memberGroups = useMemo(() => groupDiscordMembers(members, overview?.roles ?? []), [members, overview]);
	const connectedVoiceId = bot?.voiceChannelId ?? selVoice;
	const connectedMembers = connectedVoiceId ? members.filter((m) => m.voiceChannelId === connectedVoiceId) : [];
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
		const head = dmExpanded || members.length <= 20 ? members : members.slice(0, 20);
		const extra: Array<DiscordMemberInfo> = [];
		const seen = new Set(head.map((m) => m.id));
		const active = members.find((m) => m.id === activeDm);
		if (active != null && !seen.has(active.id)) { extra.push(active); seen.add(active.id); }
		// Unread DM authors outside the selected guild's member list
		// (e.g. startup DM) still get a row so their badge has a
		// location and a click target that clears it.
		for (const author of discordDmUnreadAuthors(unreadByChannel)) {
			if (seen.has(author.id)) continue;
			seen.add(author.id);
			extra.push({
				id: author.id, displayName: author.displayName ?? 'メンバー', username: null,
				avatarUrl: null, status: null, bot: false, roleIds: [],
				voiceChannelId: null, voiceChannelName: null, selfMute: false, selfDeaf: false,
			});
		}
		return extra.length > 0 ? [...extra, ...head] : head;
	}, [activeDm, dmExpanded, members, unreadByChannel]);
	const dmUnreadTotal = dmMembers.reduce((sum, m) => sum + discordDmUnread(unreadByChannel, m.id), 0);
	const renderChannelRow = (channel: DiscordChannelInfo) => {
		if (channel.kind === 'voice') {
			const occupants = membersByVoice.get(channel.id) ?? [];
			const joined = bot?.voiceChannelId === channel.id;
			return (
				<div key={channel.id}>
					<Tooltip text={joined ? `${channel.name}（参加中）` : Accessibility.voiceChannelJoinRequiresDoubleClick ? `${channel.name}（ダブルクリックで参加）` : `${channel.name}（クリックで参加）`} position="right" data-flx="discord.mode.sidebar.voice-tooltip">
					<button type="button" aria-current={selVoice === channel.id ? 'page' : undefined}
						aria-label={`ボイスチャンネル ${channel.name}${joined ? '（参加中）' : Accessibility.voiceChannelJoinRequiresDoubleClick ? '（ダブルクリックで参加）' : '（クリックで参加）'}${occupants.length > 0 ? `（${occupants.length}人）` : ''}`}
						className={selVoice === channel.id ? `${styles.channelRow} ${styles.channelActive}` : styles.channelRow}
						onClick={() => activateVoice(channel.id, 'primary')} onDoubleClick={() => activateVoice(channel.id, 'double')}
						onContextMenu={(event) => openMenu(event, `ボイスチャンネル ${channel.name}`, [
							{label: 'チャットを開く（参加しない）', onSelect: () => openVoiceChat(channel.id)},
							joined
								? {label: 'ボイスから退出', danger: true, onSelect: leaveVoice}
								: {label: 'ボイスに参加', onSelect: () => activateVoice(channel.id, 'context')},
							{label: 'チャンネル招待リンクを作成', disabled: !capAvailable(overview, 'invite-create'), disabledReason: capAvailable(overview, 'invite-create') ? undefined : capReason(overview, 'invite-create'), onSelect: () => void runAction('invite-create', {guildId: selGuild, channelId: channel.id}, null, 'チャンネル招待リンクを作成しました（設定＞操作に表示）。')},
						])}
						data-nav="true" data-discord-context="true" data-flx="discord.mode.sidebar.voice">
						<SpeakerHighIcon weight="bold" className={styles.channelIcon} aria-hidden="true" />
						<span className={styles.channelName}>{channel.name}</span>
						{(unreadCounts.get(channel.id) ?? 0) > 0 && selVoice !== channel.id ? (
						<span className={styles.mentionBadge} data-flx="discord.mode.sidebar.voice-badge">
							{(unreadCounts.get(channel.id) ?? 0) > 99 ? '99+' : unreadCounts.get(channel.id)}
						</span>
					) : null}
						{joined ? <span className={styles.joinedBadge}>参加中</span> : occupants.length > 0 ? <span className={styles.occupantCount}>{occupants.length}</span> : null}
					</button>
					</Tooltip>
					<button type="button" className={styles.threadRow}
						aria-label={`${channel.name}のチャットを開く（ボイスに参加しない）`}
						onClick={() => openVoiceChat(channel.id)}
						data-nav="true" data-flx="discord.mode.sidebar.voice-chat-open">
						<ChatCircleDotsIcon weight="bold" className={styles.channelIcon} aria-hidden="true" />
						<span className={styles.channelName}>チャットを開く</span>
					</button>
					{occupants.map((m) => (
						<div key={m.id}>
						<Tooltip text={memberSubline(m) ? `${m.displayName}（${memberSubline(m)}）` : m.displayName} position="right" data-flx="discord.mode.sidebar.voice-member-tooltip">
						<div className={styles.voiceMember}>
							<Avatar url={m.avatarUrl} name={m.displayName} speaking={bot?.lastSpeakerId === m.id} />
							<UserText name={m.displayName} sub={m.username ? `@${m.username}` : undefined} />
							{m.selfMute || m.serverMute ? <MicrophoneSlashIcon aria-label="ミュート" className={styles.stateIcon} /> : null}
							{m.selfDeaf ? <SpeakerSlashIcon aria-label="スピーカーミュート" className={styles.stateIcon} /> : null}
						</div>
						</Tooltip>
						{renderReceiveVolume(m)}
						</div>
					))}
				</div>
			);
		}
		const unread = unreadCounts.get(channel.id) ?? 0;
		const threads = threadsByParent.get(channel.id) ?? [];
		if (isDiscordForumLike(channel.kind)) {
			// Forum/media: no direct post/history on the channel
			// itself; its posts (threads) below are the readable
			// destinations. The row itself never opens a composer.
			return (
				<div key={channel.id}>
					<Tooltip text={`${discordChannelKindLabel(channel)}「${channel.name}」: 投稿（スレッド）を開いてください（チャンネル自体へは投稿できず履歴もありません）`} position="right" data-flx="discord.mode.sidebar.forum-tooltip">
						<div className={styles.channelRow} aria-label={`${discordChannelKindLabel(channel)} ${channel.name}（投稿スレッドを開いてください）`}
							onContextMenu={(event) => openMenu(event, `${discordChannelKindLabel(channel)} ${channel.name}`, [
								{label: '履歴を取得（直近20件）', disabled: true, disabledReason: 'フォーラム／メディアチャンネル自体には履歴がありません。投稿（スレッド）を開いてください。', onSelect: () => undefined},
								{label: '投稿する', disabled: true, disabledReason: 'フォーラム／メディアチャンネル自体へは投稿できません。投稿（スレッド）を開いてください。', onSelect: () => undefined},
							])}
							data-discord-context="true" data-flx="discord.mode.sidebar.forum">
							<HashIcon weight="bold" className={styles.channelIcon} aria-hidden="true" />
							<span className={styles.channelName}>{channel.name}</span>
							<span className={styles.occupantCount}>{discordChannelKindLabel(channel)}</span>
						</div>
					</Tooltip>
					{threads.map((thread) => {
						const threadUnread = unreadCounts.get(thread.id) ?? 0;
						return (
							<button key={thread.id} type="button" aria-current={selText === thread.id ? 'page' : undefined}
								aria-label={`投稿 ${thread.name}${threadUnread > 0 ? `（未読${threadUnread}件）` : ''}`}
								className={`${styles.threadRow}${selText === thread.id ? ` ${styles.channelActive}` : ''}${threadUnread > 0 && selText !== thread.id ? ` ${styles.channelUnread}` : ''}`}
								onClick={() => selectText(thread.id, true)}
								onContextMenu={(event) => openMenu(event, `投稿 ${thread.name}`, [
									{label: '開く', onSelect: () => selectText(thread.id)},
									{label: '履歴を更新（直近20件）', onSelect: () => { selectText(thread.id); fetchHistoryExplicit(thread.id); }},
								])}
								data-nav="true" data-discord-context="true" data-flx="discord.mode.sidebar.forum-thread">
								<ChatTeardropIcon weight="bold" className={styles.channelIcon} aria-hidden="true" />
								<span className={styles.channelName}>{thread.name}</span>
								{threadUnread > 0 ? <span className={styles.mentionBadge}>{threadUnread > 99 ? '99+' : threadUnread}</span> : null}
							</button>
						);
					})}
					{threads.length === 0 ? <p className={styles.note}>投稿はまだありません</p> : null}
				</div>
			);
		}
		return (
			<div key={channel.id}>
			<Tooltip text={channel.topic ? `${channel.name} — ${channel.topic}` : channel.name} position="right" data-flx="discord.mode.sidebar.text-tooltip">
			<button type="button"
				aria-current={selText === channel.id ? 'page' : undefined}
				aria-label={`${discordChannelKindLabel(channel)} ${channel.name}${unread > 0 ? `（未読${unread}件）` : ''}`}
				className={`${styles.channelRow}${selText === channel.id ? ` ${styles.channelActive}` : ''}${unread > 0 && selText !== channel.id ? ` ${styles.channelUnread}` : ''}`}
				onClick={() => selectText(channel.id, true)}
				onContextMenu={(event) => openMenu(event, `テキストチャンネル ${channel.name}`, [
					{label: '開く', onSelect: () => selectText(channel.id)},
					{label: '履歴を更新（直近20件）', onSelect: () => { selectText(channel.id); fetchHistoryExplicit(channel.id); }},
					{label: 'チャンネル招待リンクを作成', disabled: !capAvailable(overview, 'invite-create'), disabledReason: capAvailable(overview, 'invite-create') ? undefined : capReason(overview, 'invite-create'), onSelect: () => void runAction('invite-create', {guildId: selGuild, channelId: channel.id}, null, 'チャンネル招待リンクを作成しました（設定＞操作に表示）。')},
					{label: 'チャンネルを削除', danger: true, disabled: !capAvailable(overview, 'channel-manage'), disabledReason: capAvailable(overview, 'channel-manage') ? undefined : capReason(overview, 'channel-manage'), onSelect: () => void runAction('channel-delete', {guildId: selGuild, channelId: channel.id}, `「# ${channel.name}」を削除しますか？（取り消せません）`, 'チャンネルを削除しました。')},
				])}
				data-nav="true" data-discord-context="true" data-flx="discord.mode.sidebar.text">
				{unread > 0 && selText !== channel.id ? <span className={styles.unreadDot} aria-hidden="true" /> : null}
				<HashIcon weight="bold" className={styles.channelIcon} aria-hidden="true" />
				<span className={styles.channelName}>{channel.name}</span>
				{unread > 0 ? <span className={styles.mentionBadge}>{unread > 99 ? '99+' : unread}</span> : null}
			</button>
			</Tooltip>
			{threads.map((thread) => {
				const threadUnread = unreadCounts.get(thread.id) ?? 0;
				return (
					<Tooltip key={thread.id} text={`スレッド ${thread.name}`} position="right" data-flx="discord.mode.sidebar.thread-tooltip">
					<button type="button" aria-current={selText === thread.id ? 'page' : undefined}
						aria-label={`スレッド ${thread.name}${threadUnread > 0 ? `（未読${threadUnread}件）` : ''}`}
						className={`${styles.threadRow}${selText === thread.id ? ` ${styles.channelActive}` : ''}${threadUnread > 0 && selText !== thread.id ? ` ${styles.channelUnread}` : ''}`}
						onClick={() => selectText(thread.id, true)}
						onContextMenu={(event) => openMenu(event, `スレッド ${thread.name}`, [
							{label: '開く', onSelect: () => selectText(thread.id)},
							{label: '履歴を更新（直近20件）', onSelect: () => { selectText(thread.id); fetchHistoryExplicit(thread.id); }},
						])}
						data-nav="true" data-discord-context="true" data-flx="discord.mode.sidebar.thread">
						<ChatTeardropIcon weight="bold" className={styles.channelIcon} aria-hidden="true" />
						<span className={styles.channelName}>{thread.name}</span>
						{thread.messageCount != null && thread.messageCount > 0 ? <span className={styles.occupantCount}>{thread.messageCount}</span> : null}
						{threadUnread > 0 ? <span className={styles.mentionBadge}>{threadUnread > 99 ? '99+' : threadUnread}</span> : null}
					</button>
					</Tooltip>
				);
			})}
			</div>
		);
	};

	const actionButton = (
		label: string,
		capId: string,
		onClick: () => void,
		disabledExtra = false,
	) => {
		const available = capAvailable(overview, capId);
		const reason = available ? null : capReason(overview, capId);
		return (
			<Tooltip text={reason ?? label} data-flx={`discord.mode.action.${capId}.tooltip`}>
				<span className={styles.tooltipWrap}>
					<button
						type="button"
						className={styles.button}
						disabled={!available || disabledExtra}
						aria-label={reason != null ? `${label}（${reason}）` : label}
						onClick={onClick}
						data-flx={`discord.mode.action.${capId}`}
					>
						{label}
					</button>
				</span>
			</Tooltip>
		);
	};

	// Single-line forms submit on Enter (Fluxer form convention);
	// the buttons below call the same handlers.
	const saveToken = () => {
		if (tokenDraft.trim() === '') return;
		// Token change = session change: bump the history
		// generation and drop the old session before the IPC, so
		// no late old-session history can land under the new token.
		clearDiscordSessionState();
		void api.setDiscordToken(tokenDraft.trim()).then(async (result) => {
			setTokenDraft('');
			if (result.ok) { say('トークンを保存しました。'); await loadDiscordSettings(); await refreshAll(); }
			else say(result.error ?? '保存に失敗しました。', false);
		}).catch(() => say('トークン保存に失敗しました。再度お試しください。', false));
	};
	const createThread = () => {
		if (!chatChannelId || !threadName || !capAvailable(overview, 'thread-create')) return;
		void runAction('thread-create', {guildId: selGuild, channelId: chatChannelId, messageId: selMessage || undefined, name: threadName}, null, 'スレッドを作成しました。');
	};
	const createChannel = () => {
		if (!newChannelName || !capAvailable(overview, 'channel-manage')) return;
		void runAction('channel-create', {guildId: selGuild, name: newChannelName, kind: newChannelKind}, null, 'チャンネルを作成しました。');
	};
	const submitOnEnter = (submit: () => void) => (event: ReactKeyboardEvent<HTMLInputElement>) => {
		if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
			event.preventDefault();
			submit();
		}
	};

	const settingsCategories = [
		{id: 'connection' as const, label: '接続', keywords: 'トークン API 貼り付け 保存 削除 テスト ID ゲイン'},
		{id: 'operation' as const, label: '操作', keywords: '操作 モデレーション キック BAN タイムアウト ロール チャンネル作成 削除 低速 スレッド ピン Webhook 招待 絵文字 イベント 通知一覧 DM ボイス診断'},
		{id: 'invite' as const, label: 'Bot招待', keywords: 'Bot招待 招待 URL 権限 サーバーへ追加'},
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

	// Operation panel lives in settings (設定＞操作), not duplicated in
	// the chat center. Context selectors name the targets explicitly
	// since the rail/sidebar/member list are not visible here.
	const operationPanel = (
		<>
			<section className={styles.card} data-flx="discord.operation.context">
				<h3 className={styles.settingsTitle}>操作</h3>
				<div className={styles.row}>
					<label className={styles.label}>サーバー
						<select className={styles.select} value={selGuild} onChange={(event) => selectGuild(event.target.value)} data-flx="discord.operation.guild-select">
							<option value="">—</option>
							{guilds.map((guild) => <option key={guild.id} value={guild.id}>{guild.name}</option>)}
						</select>
					</label>
					<label className={styles.label}>テキスト／スレッド
						<select className={styles.select} value={selText} onChange={(event) => { setSelMessage(''); if (event.target.value) selectText(event.target.value); }} data-flx="discord.operation.text-select">
							<option value="">—</option>
							{visibleChannels.filter((c) => c.kind === 'text' || c.kind === 'thread').map((c) => <option key={c.id} value={c.id}>{c.kind === 'thread' ? `スレッド: ${c.name}` : `#${c.name}`}</option>)}
						</select>
					</label>
					<label className={styles.label}>ボイス
						<select className={styles.select} value={selVoice} onChange={(event) => { setSelMessage(''); setSelVoice(event.target.value); selTextRef.current = event.target.value; if (event.target.value) { setSelText(''); setActiveDm(''); pendingBadgeClearRef.current = {historyKey: event.target.value, channelId: event.target.value}; } }} data-flx="discord.operation.voice-select">
							<option value="">—</option>
							{voiceChannels.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
						</select>
					</label>
					<label className={styles.label}>メンバー
						<select className={styles.select} value={selMember} onChange={(event) => setSelMember(event.target.value)} data-flx="discord.operation.member-select">
							<option value="">—</option>
							{members.map((m) => <option key={m.id} value={m.id}>{m.displayName}{m.username ? `（@${m.username}）` : ''}</option>)}
						</select>
					</label>
				</div>
			</section>
				<section className={styles.card} data-flx="discord.mode.connection">
					<h3 className={styles.cardTitle}>接続</h3>
					<p className={styles.note} role="status">{loggedIn ? `ログイン中: ${botName}${bot?.botUsername ? `（@${bot.botUsername}）` : ''}・オフライン表示` : hasToken ? 'トークン保存済み・未ログイン' : 'トークン未保存（設定＞接続で貼り付け）'}</p>
					{!loggedIn && bot?.error ? <p className={styles.error} role="alert" data-flx="discord.mode.login-error">ログイン失敗: {bot.error}</p> : null}
					<div className={styles.row}>
						{!loggedIn && (
						<button
							type="button"
							className={`${styles.button} ${styles.primary}`}
							onClick={() =>
								(() => { clearDiscordSessionState(); return api.discordLogin(); })().then(async (result) => {
									if (result.ok) {
										setBot(result.data ?? null);
										say('ログインしました。');
										await refreshAll();
									} else say(result.error ?? 'ログインに失敗しました。', false);
								}).catch(() => say('ログインに失敗しました。再度お試しください。', false))
							}
							data-flx="discord.mode.login"
						>
							ログイン
						</button>
						)}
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
											openDiscordMode({guildId: notice.guildId, channelId: notice.channelId, kind: notice.kind, authorId: notice.authorId ?? null})
										}
										data-flx="discord.mode.notification"
									>
										{notice.kind !== 'voice' && notice.read !== true ? '［未読］' : ''}{notice.title}: {notice.body}
									</button>
								</li>
							))}
						</ul>
					</section>
				)}

				<section className={styles.card} data-flx="discord.mode.guild">
					<h3 className={styles.cardTitle}>サーバー</h3>
					<p className={styles.note} role="status">
						{guilds.length === 0
							? loggedIn ? 'サーバーなし（設定＞Bot招待URLから追加）' : '未ログイン'
							: selGuild ? `選択中: ${guildName}` : '上のサーバー選択から選んでください'}
					</p>
					{members.length > 0 && (
						<p className={styles.note} data-flx="discord.mode.members">メンバー {members.length}人（右のメンバー一覧にロール別表示）</p>
					)}
					{overview != null && (
						<details className={styles.details} open={overviewOpen} onToggle={(e) => { persistDetailsOpen('overview', e); setOverviewOpen(e.currentTarget.open); if (e.currentTarget.open && selGuild) void refreshGuild(selGuild, true); }}><summary>ロール・絵文字・イベント・ウェブフック・招待</summary>
							<div className={styles.category}>ロール — {overview.roles.length}</div>
							<div className={styles.chipRow} data-flx="discord.mode.roles">
								{overview.roles.map((role) => (
									<span key={role.id} className={styles.roleChip} style={role.color != null ? {color: `#${role.color.toString(16).padStart(6, '0')}`, borderColor: `#${role.color.toString(16).padStart(6, '0')}`} : undefined}>
										{role.name}{role.memberCount != null ? ` — ${role.memberCount}` : ''}
									</span>
								))}
							</div>
							<div className={styles.category}>絵文字 — {overview.emojis.length}</div>
							<div className={styles.emojiGrid} data-flx="discord.mode.emojis">
								{overview.emojis.map((emoji) => (
									<Tooltip key={emoji.id} text={`:${emoji.name}:`} data-flx="discord.mode.emoji-tooltip">
										<span className={styles.emojiCell}><img className={styles.emojiImg} src={emoji.url ?? discordEmojiUrl(emoji.id, emoji.animated)} alt={`:${emoji.name}:`} loading="lazy" /><span className={styles.userSub}>{emoji.name}</span></span>
									</Tooltip>
								))}
								{overview.emojis.length === 0 ? <span className={styles.note}>なし</span> : null}
							</div>
							<p className={styles.note} data-flx="discord.mode.overview">
								イベント: {overview.eventsError ?? (overview.events.map((event) => event.channelName ? `${event.name}（${event.channelName}）` : event.name).join('、') || (overview.full ? 'なし' : '未取得（概要を開くと取得）'))} ／ ウェブフック:{' '}
								{overview.webhooksError ?? (overview.webhooks.map((hook) => hook.channelName ? `${hook.name}（#${hook.channelName}）` : hook.name).join('、') || (overview.full ? 'なし' : '未取得'))} ／ 招待:{' '}
								{overview.invitesError ??
									(overview.invites.map((invite) => `${invite.channelName ? `#${invite.channelName}` : 'チャンネル'}の招待${invite.uses != null ? `（${invite.uses}回使用）` : ''}`).join('、') || (overview.full ? 'なし' : '未取得'))}
							</p>
						</details>
					)}
				</section>

				{selGuild !== '' && (
					<>
						<section className={styles.card} data-flx="discord.mode.voice">
							<h3 className={styles.cardTitle}>ボイス</h3>
							<p className={styles.note} role="status">
								{bot?.voiceStatus === 'connecting' ? 'ボイス接続中…' : bot?.voiceStatus === 'ready' && bot?.voiceChannelId ? `参加中: ${joinedVoiceName}` : bot?.voiceStatus === 'disconnected' ? 'ボイス切断（再接続中）' : selVoice ? `選択中: ${voiceName}（未参加）` : '上のボイス選択から選んでください'} {isDiscordVoiceSendUiVisible() ? `／ Mix送信: ${sendUnavailableText != null ? 'Master無送信' : bot?.sendProof === 'failed' ? '失敗（無送信）' : bot?.sending && bot?.sendProof === 'proven' ? '送信中（Opus送出確認済み）' : bot?.sending ? '証明待ち（Opus送出未確認）' : '停止'} ` : ''}／ 受信:{' '}
								{bot?.receiving ? `受信中（到達:${bot.receiveArrivalStage ?? '不明'} UDP${bot.receiveUdpPackets ?? 0}→解放${bot.receiveUdpReleasedPackets ?? 0}→発話${bot.receiveSpeakingStarts ?? 0}→購読${bot.receiveSubscriptions ?? 0}→${bot.receivedPackets ?? 0} pkt／復号${bot.decodedPackets ?? 0}／欠落${bot.receivedLostPackets ?? 0}（PLC${bot.receivedPlcFrames ?? 0}）／並替${bot.receivedReorderedPackets ?? 0}／遅延破棄${bot.receivedLatePackets ?? 0}／再同期${bot.receiveReorderResyncs ?? 0}／欠落frame${bot.receiveDeclaredLostFrames ?? 0}・DTX${bot.receiveDtxGapFrames ?? 0}／適応窓${bot.receiveAdaptiveWindowMs ?? 80}ms（jitter p95 ${bot.receiveJitterP95Ms ?? 0}ms）／OpusPLC${bot.receiveOpusPlcCapable === true ? '可' : bot.receiveOpusPlcCapable === false ? '不可' : '未判定'} ${bot.receiveOpusPlcFrames ?? 0}・代替${bot.receiveOpusPlcFallbackFrames ?? 0}／NACK${bot.receiveNackAvailable ? '可' : '不可'}・回復不能欠落${bot.receiveUnrecoverableLostFrames ?? 0}・RTCP${bot.receiveRtcpPackets ?? 0}／話者別浄化 非有限${bot.receiveSanitizedNonFiniteSamples ?? 0}・クリップ${bot.receiveSanitizedClippedSamples ?? 0}${bot.receiveContractFailure ? `／契約失敗: ${bot.receiveContractFailure}` : ''}／未知SSRC保留${bot.receiveUnknownSsrcHeldPackets ?? 0}→回復${bot.receiveUnknownSsrcRecoveredPackets ?? 0}／期限切れ${bot.receiveUnknownSsrcExpiredPackets ?? 0}／FEC回復${bot.receiveFecRecoveredFrames ?? 0}・不可${bot.receiveFecUnavailableFrames ?? 0}・PLC代替${bot.receiveFecPlcFrames ?? 0}／再生ring破棄 overflow${bot.receiveWorkletOverflowFrames ?? 0}・trim${bot.receiveWorkletTrimmedFrames ?? 0}・非有限${bot.receiveWorkletNonFiniteSamples ?? 0}・underrun${bot.receiveWorkletUnderrunFrames ?? 0}・再プライム${bot.receiveWorkletReprimes ?? 0}／エラー${bot.decodeErrors ?? 0}／ピーク${bot.receivePeakDb ?? -120}dB／再生証明: ${bot.receivePlaybackProof === 'proven' ? `sink到達 ${bot.receiveRendererSinkFrames ?? 0} frame（最終 ${bot.lastReceiveRendererSinkAtMs ? new Date(bot.lastReceiveRendererSinkAtMs).toLocaleTimeString('ja-JP') : '不明'}）` : bot.receivePlaybackProof === 'deafened' ? 'スピーカーミュート中のため無音（再生停止）' : bot.receivePlaybackProof === 'stalled' ? '停滞（sink未到達）' : bot.receivePlaybackProof === 'sink-failed' ? '再生sink失敗' : '証明待ち（sink未到達）'}／sink ${bot.receiveSinkFrames ?? 0} frame・${bot.receivedPcmBytes ?? 0} bytes）` : '停止'} {isDiscordVoiceSendUiVisible() ? `／ 送信PCM: ${bot?.sentPcmBytes ?? 0} bytes（${bot?.sentFrames ?? 0} frame／ピーク${bot?.sendPeakDb ?? -120}dB／破棄${bot?.droppedSendBytes ?? 0} bytes）／ Opus送出: ${bot?.opusPacketsSent ?? 0} pkt（DAVE遷移${bot?.daveTransitionId ?? '未'}）` : ''}{bot?.playerStatus ? ` ／ プレイヤー: ${bot.playerStatus}` : ''}{bot?.connectionStatus ? ` ／ 接続: ${bot.connectionStatus}（再接続${bot.rejoinAttempts ?? 0}）` : ''}{bot?.botServerMute || bot?.botSelfMute ? ' ／ Botミュート中' : ''}{bot?.botServerDeaf || bot?.botSelfDeaf ? ' ／ Botスピーカーミュート中' : ''}
							</p>
							{sendUnavailableText ? <p className={styles.error} role="alert" data-flx="discord.mode.send-unavailable">{sendUnavailableText}</p> : null}{bot?.receiving && bot.receivePlaybackError ? <p className={styles.error} role="alert" data-flx="discord.mode.receive-playback-error">{bot.receivePlaybackError}</p> : null}
							{bot?.voiceError ? <p className={styles.error} role="alert" data-flx="discord.mode.voice-error">{bot.voiceError}</p> : null}
						</section>

						<section className={styles.card} data-flx="discord.mode.messages">
							<h3 className={styles.cardTitle}>メッセージ</h3>
							<p className={styles.note} role="status">
								{activeDm ? `選択中: @${memberName}（DM）` : chatChannelId ? `選択中: ${chatChannel?.kind === 'voice' ? voiceName : `#${chatChannel?.name ?? channelName}`}` : '上のテキスト選択から選んでください'}
								{selMessage ? ` ／ 対象: ${visibleHistory.find((entry) => entry.id === selMessage)?.author ?? 'メッセージ'}` : visibleHistory.length > 0 ? ' ／ 対象はメッセージをクリック' : ''}
							</p>
							<div className={styles.row}>
								<Tooltip text="このチャンネルの直近20件の履歴をDiscordから取得し直す" data-flx="discord.mode.messages-load-tooltip">
								<button type="button" className={styles.button} disabled={!historyKey || historyLoading}
									aria-label={historyLoading ? '履歴を取得中' : '直近20件の履歴を取得'}
									onClick={() => fetchHistoryExplicit(historyKey)} data-flx="discord.mode.messages-load">
									{historyLoading ? '取得中…' : '履歴を更新'}
								</button>
								</Tooltip>
							</div>
							<div className={styles.row}>
								{(() => {
								const selected = visibleHistory.find((entry) => entry.id === selMessage);
								const canDelete = canDeleteDiscordMessage(selected?.own, capAvailable(overview, 'message-delete'), activeDm !== '');
								const editReason = selected == null
									? '対象メッセージを選択してください（Bot自身のメッセージのみ編集できます）。'
									: discordMessageEditDisabledReason({own: selected.own, content: selected.content, messageContentEnabled: bot?.messageContentEnabled});
								return (
									<>
									<Tooltip text={editReason ?? '編集'} data-flx="discord.mode.action.message-edit.tooltip">
										<span className={styles.tooltipWrap}>
											<button type="button" className={styles.button} disabled={selected == null || editReason != null}
												aria-label={editReason == null ? '編集' : `編集（${editReason}）`}
												onClick={() => { if (selected != null) { setView('main'); startEditMessage(selected, historyKey); } }}
												data-flx="discord.mode.action.message-edit">編集</button>
										</span>
									</Tooltip>
									<Tooltip text={canDelete ? '削除' : capReason(overview, 'message-delete')} data-flx="discord.mode.action.message-delete.tooltip">
										<span className={styles.tooltipWrap}>
											<button type="button" className={styles.button} disabled={!selMessage || !canDelete}
												aria-label={canDelete ? '削除' : `削除（${capReason(overview, 'message-delete')}）`}
												onClick={() => void runAction('message-delete', {guildId: selGuild, channelId: activeDm ? `dm:${activeDm}` : chatChannelId, messageId: selMessage}, '選択したメッセージを削除しますか？', 'メッセージを削除しました。')}
												data-flx="discord.mode.action.message-delete">削除</button>
										</span>
									</Tooltip>
									</>
								);
							})()}
								{actionButton(
									'ピン留め',
									'message-pin',
									() =>
										void runAction(
											'message-pin',
											{guildId: selGuild, channelId: activeDm ? `dm:${activeDm}` : chatChannelId, messageId: selMessage},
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
											{guildId: selGuild, channelId: activeDm ? `dm:${activeDm}` : chatChannelId, messageId: selMessage},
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
										onKeyDown={submitOnEnter(createThread)}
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
												channelId: chatChannelId,
												messageId: selMessage || undefined,
												name: threadName,
											},
											null,
											'スレッドを作成しました。',
										),
									!chatChannelId || !threadName,
								)}
							</div>
						</section>

						<details className={styles.details} open={persistedDetailsOpen('moderation')} onToggle={(e) => persistDetailsOpen('moderation', e)} data-flx="discord.mode.moderation">
							<summary className={styles.cardTitle}>メンバー</summary>
							<p className={styles.note} role="status">
								{selMember ? `対象: ${memberName}` : '上のメンバー選択で対象を選んでください'}
							</p>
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
										onKeyDown={submitOnEnter(createChannel)}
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
									選択チャンネル名
									<input className={styles.input} value={editChannelName} disabled={!chatChannelId}
										onChange={(event) => setEditChannelName(event.target.value)} data-flx="discord.mode.edit-channel-name" />
								</label>
								<label className={styles.label}>
									トピック
									<input className={styles.input} value={editChannelTopic} disabled={!chatChannelId || chatChannel?.kind !== 'text'}
										onChange={(event) => setEditChannelTopic(event.target.value)} data-flx="discord.mode.edit-channel-topic" />
								</label>
							</div>
							<div className={styles.row}>
								<label className={styles.label}>
									低速（秒・現在値）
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
									() => { editChannelSyncRef.current = ''; void runAction(
											'channel-edit',
											{guildId: selGuild, channelId: chatChannelId,
											...(editChannelName.trim() !== '' && editChannelName.trim() !== chatChannel?.name ? {name: editChannelName.trim()} : {}),
											...(chatChannel?.kind === 'text' && editChannelTopic !== (chatChannel.topic ?? '') ? {topic: editChannelTopic} : {}),
											...(slowmode !== (chatChannel?.slowmodeSeconds ?? 0) ? {slowmodeSeconds: slowmode} : {})},
											null,
											'チャンネルを編集しました。',
										); },
									!chatChannelId,
								)}
								{actionButton(
									'削除',
									'channel-manage',
									() =>
										void runAction(
											'channel-delete',
											{guildId: selGuild, channelId: chatChannelId},
											`「${chatChannel?.kind === 'voice' ? voiceName : `#${chatChannel?.name ?? channelName}`}」を削除しますか？（取り消せません）`,
											'チャンネルを削除しました。',
										),
									!chatChannelId,
								)}
								{actionButton(
									'チャンネル招待リンク',
									'invite-create',
									() =>
										void runAction(
											'invite-create',
											{guildId: selGuild, channelId: chatChannelId},
											null,
											'チャンネル招待リンクを作成しました（下に表示）。',
										),
									!chatChannelId,
								)}
								{actionButton(
									'Webhook',
									'webhook-manage',
									() =>
										void runAction(
											'webhook-create',
											{guildId: selGuild, channelId: chatChannelId, name: 'Fluxer'},
											'ウェブフックを作成しますか？URLは一度だけ表示されます。',
											'ウェブフックを作成しました（URLは下に一度だけ表示）。',
										),
									!chatChannelId || chatChannel?.kind !== 'text',
								)}
							</div>
							{(overview?.webhooks ?? []).length > 0 && (
								<div className={styles.row}>
									{(overview?.webhooks ?? []).map((hook) => (
										<Tooltip key={hook.id} text={capAvailable(overview, 'webhook-manage') ? `ウェブフック「${hook.name}」を削除` : capReason(overview, 'webhook-manage')} data-flx="discord.mode.webhook-delete-tooltip">
										<span className={styles.tooltipWrap}>
										<button
											type="button"
											className={styles.button}
											disabled={!capAvailable(overview, 'webhook-manage')}
											aria-label={`ウェブフック「${hook.name}」を削除`}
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
										</span>
										</Tooltip>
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
						<p className={styles.note} role="status" data-flx="discord.mode.dm-resolve-counters">
							宛先解決: 試行{bot?.dmResolveAttempts ?? 0}／成功{bot?.dmResolveSuccesses ?? 0}／失敗{bot?.dmResolveFailures ?? 0}（コード別 {formatDmResolveByCode(bot?.dmResolveFailuresByCode)}）／探査失敗{bot?.dmResolveProbeFailures ?? 0}（コード別 {formatDmResolveByCode(bot?.dmResolveProbeFailuresByCode)}）{bot?.dmResolveLastFailureStage ? `／最終失敗: ${bot.dmResolveLastFailureStage}${bot.dmResolveLastFailureCode != null ? `（${bot.dmResolveLastFailureCode}）` : ''}` : ''}／履歴劣化 {bot?.historyDegradedMessages ?? 0}件（{formatDmResolveByCode(bot?.historyDegradedFieldsByField)}）／全体レート制限 {bot?.historyGlobalRateLimitEvents ?? 0}回（残り{Math.ceil((bot?.globalRateLimitRemainingMs ?? 0) / 1000)}秒／送信遮断{bot?.globalRateLimitBlockedSends ?? 0}件）／先読み（main）待機{bot?.prefetchQueuedCount ?? 0}・破棄{bot?.prefetchDiscardedCount ?? 0}・失敗{bot?.prefetchFailureCount ?? 0}／先読み（画面）失敗{hoverPrefetchFailureCount}／履歴失敗保持行{bot?.historyFailureRowsRetained ?? 0}（破棄{bot?.historyFailureRowsEvicted ?? 0}・429全体統合{bot?.historyRateLimitRowsCollapsed ?? 0}）／SWR背景更新失敗{bot?.swrBackgroundRefreshFailures ?? 0}
						</p>
							{activeDm || selMember ? (
								<div className={styles.dmRecipient} data-flx="discord.mode.dm-recipient">
									<Avatar url={dmMember?.avatarUrl} name={memberName} large />
									<UserText name={memberName} sub={dmMember ? memberSubline(dmMember) || undefined : undefined} />
								</div>
							) : <p className={styles.note}>上のメンバー選択で相手を選んでください</p>}
							<details className={styles.details}>
								<summary className={styles.note}>詳細（IDを直接指定）</summary>
								<label className={styles.label}>
									ユーザーID（手入力送信先・共通サーバー確認あり）
									<input className={styles.input} inputMode="numeric" value={manualUserId}
										onChange={(event) => setManualUserId(event.target.value)} data-flx="discord.mode.dm-user-id" />
								</label>
									{(() => {
										const manualTarget = resolveDiscordDmSendTarget({activeDm, manualUserId, selMember, manualEntry: true});
										const manualKey = discordDmDraftKey(manualTarget);
										const manualDraft = manualTarget ? draftFor(manualKey) : '';
										const manualValid = manualUserId.trim() === '' || /^\d{17,20}$/.test(manualUserId.trim());
										const manualPending = messageSendPending[manualKey] === true;
										return (
											<>
												<label className={styles.label}>
													DM本文（手入力／選択メンバー宛）
													<textarea className={styles.composerInput} rows={3} maxLength={DISCORD_MESSAGE_MAX_LENGTH} value={manualDraft}
														disabled={!manualTarget}
														onChange={(event) => setDraftFor(manualKey, event.target.value)}
														data-flx="discord.mode.dm-manual-body" />
												</label>
												<div className={styles.row}>
													<button type="button" className={`${styles.button} ${styles.primary}`}
														disabled={!manualTarget || !manualValid || manualDraft.trim() === '' || manualPending} aria-label={manualPending ? 'Bot DMを送信中' : 'Bot DMを送信'}
														onClick={() => sendDm(true)} data-flx="discord.mode.dm-manual-send">{manualPending ? '送信中…' : 'Bot DMを送信'}</button>{manualPending ? <span className={styles.note} role="status">送信中…（時間切れで失敗表示になります）</span> : null}
													{!manualValid ? <span className={styles.error}>ユーザーIDは17〜20桁の数字です</span> : null}
												</div>
											</>
										);
									})()}
							</details>
						</details>
					</>
				)}
		</>
	);

	const settingsScreen = (
		<div className={styles.settingsLayout} data-flx="discord.settings.layout">
			<nav ref={settingsNavRef} className={styles.settingsNav} aria-label="Discord設定" data-flx="discord.settings.nav">
				<Tooltip text="戻る (Esc)" position="right" data-flx="discord.settings.back-tooltip">
				<button type="button" className={styles.settingsBack} onClick={() => setView('main')} data-nav="true" data-flx="discord.settings.back">
					<ArrowLeftIcon weight="bold" className={styles.mixerButtonIcon} /> 戻る
				</button>
				</Tooltip>
				<input className={styles.input} type="search" placeholder="設定を検索" aria-label="設定を検索" autoFocus
					value={settingsSearch} onChange={(event) => setSettingsSearch(event.target.value)}
					onKeyDown={(event) => { if (event.key === 'Escape' && settingsSearch !== '') { event.stopPropagation(); setSettingsSearch(''); } }}
					data-flx="discord.settings.search" />
				<div className={styles.category}>Discord Bot</div>
				{settingsCategories.map((category) => (
					<button key={category.id} type="button" aria-current={settingsCategory === category.id ? 'page' : undefined}
						className={settingsCategory === category.id ? `${styles.channelRow} ${styles.channelActive}` : styles.channelRow}
						onClick={() => setSettingsCategory(category.id)} data-nav="true" data-flx={`discord.settings.nav.${category.id}`}>
						{category.label}
					</button>
				))}
				<div className={styles.userPanel}><Avatar url={bot?.botAvatarUrl} name={botName} /><UserText name={loggedIn ? botName : 'Bot'} sub={loggedIn ? botSubline : '未ログイン'} /></div>
			</nav>
			<div className={styles.settingsBody} data-flx="discord.settings.body">
				{message != null && <p className={message.ok ? styles.ok : styles.error} role="status">{message.text}</p>}
				{settingsSearch.trim() !== '' && settingsCategories.length === 0 ? (
					<section className={styles.card} data-flx="discord.settings.search-empty">
						<p className={styles.note} role="status">「{settingsSearch.trim()}」に一致する設定はありません。</p>
						<button type="button" className={styles.button} onClick={() => setSettingsSearch('')} data-flx="discord.settings.search-clear">検索をクリア</button>
					</section>
				) : (<>
				{settingsCategory === 'operation' && operationPanel}
				{settingsCategory === 'connection' && (
					<section className={styles.card} data-flx="discord.settings.connection">
						<h3 className={styles.settingsTitle}>接続</h3>
						<p className={styles.note} role="status">
							{hasToken ? (tokenDecryptable === false ? 'トークン保存済み（復号不可。再入力してください）' : 'トークン保存済み') : 'トークン未保存'}
							{loggedIn ? ` ／ ログイン中: ${botName}${bot?.botUsername ? `（@${bot.botUsername}）` : ''}` : ' ／ 未ログイン'}
						</p>
						<p className={styles.note}>トークンは暗号化保存（再表示・平文・ログなし）。表示はオフライン固定。</p>
					{!loggedIn && bot?.error ? <p className={styles.error} role="alert" data-flx="discord.settings.login-error">ログイン失敗（自動ログイン含む）: {bot.error}</p> : null}
						<p className={styles.note} role="status" data-flx="discord.settings.intents">
							{loggedIn
								? `インテント: MessageContent ${bot?.messageContentEnabled ? '有効（本文表示可）' : '未許可（本文が空になる場合あり）'} ／ GuildMembers ${bot?.guildMembersEnabled ? '有効（メンバー同期）' : '未許可（REST同期）'}`
								: 'インテント: ログイン時にMessageContent＋GuildMembersを試行し、Portal承認分のみ有効化。'}
						</p>
						<label className={styles.label}>Botトークン
							<input className={styles.input} type="password" autoComplete="off" placeholder="トークンを貼り付け"
								value={tokenDraft} onChange={(event) => setTokenDraft(event.target.value)} onKeyDown={submitOnEnter(saveToken)} data-flx="discord.settings.token" />
						</label>
						<div className={styles.row}>
							<button type="button" className={`${styles.button} ${styles.primary}`} disabled={tokenDraft.trim() === ''}
								onClick={saveToken} data-flx="discord.settings.token-save">保存</button>
							<button type="button" className={styles.button} disabled={!hasToken}
								onClick={() => { if (!window.confirm('保存済みトークンを削除しますか？')) return;
									(() => { clearDiscordSessionState(); clearAllDiscordBadges(true); return api.clearDiscordToken(); })().then(async () => { setBot(null); setHasToken(false); say('トークンを削除しました。'); await loadDiscordSettings(); await refreshAll(); }).catch(() => say('トークン削除に失敗しました。再度お試しください。', false));
								}} data-flx="discord.settings.token-delete">削除</button>
							<button type="button" className={styles.button}
								onClick={() => void (() => { if (!loggedIn) clearDiscordSessionState(); return api.discordValidate(); })().then(async (result) => {
									if (result.ok && result.data != null) {
										setBot(result.data);
										if (result.data.applicationId) {
											setAppId(result.data.applicationId);
											const appIdSaved = await saveDiscordSettings((draft) => { draft.discord.applicationId = result.data?.applicationId ?? null; });
									if (!appIdSaved) setAppId(profileRef.current?.discord.applicationId ?? '');
										}
										say(`接続テスト成功: ${result.data.botDisplayName ?? result.data.botUsername ?? 'Bot'}／参加サーバー${result.data.guildCount ?? 0}件`);
										await refreshAll();
									} else say(result.error ?? '接続テストに失敗しました。', false);
								}).catch(() => say('接続テストに失敗しました。再度お試しください。', false))} data-flx="discord.settings.validate">接続テスト</button>
							<button type="button" className={styles.button}
								onClick={() => { clearDiscordSessionState(); void api.discordDisconnect().then(async () => { setBot(null); say('切断しました（自動ログイン抑制・通知停止）。'); await refreshAll(); }).catch(() => say('切断に失敗しました。再度お試しください。', false)); }}
								data-flx="discord.settings.disconnect">切断</button>
						</div>
						<details className={styles.details} data-flx="discord.settings.direct-ids">
							<summary>詳細（Bot招待用ID）</summary>
							<p className={styles.note}>通常不要。参加は一覧から名前で選択。アプリIDは接続テストで自動保存。</p>
							<label className={styles.label}>アプリケーションID（Bot招待URL用・通常は自動）
								<input className={styles.input} inputMode="numeric" value={appId} onChange={(event) => { setAppId(event.target.value); setInviteUrl(''); }} data-flx="discord.settings.app-id" />
							</label>
						</details>
						<div className={styles.row}>
							<button type="button" className={styles.button}
								onClick={() => void saveDiscordSettings((draft) => {
									draft.discord.applicationId = appId.trim() || null;
								}).then((ok) => { if (ok) say('保存しました。'); else setAppId(profileRef.current?.discord.applicationId ?? ''); })} data-flx="discord.settings.ids-save">アプリIDを保存</button>
						</div>
						{isDiscordVoiceSendUiVisible() && (
						<label className={styles.label}>Discord送信ゲイン（dB）
							<input className={styles.input} type="number" min={-60} max={12} step={0.5} value={discordGainDb}
								onChange={(event) => {
									const value = Math.max(-60, Math.min(12, Number(event.target.value) || 0));
									setDiscordGainDb(value);
									// Debounce the profile save: each save clones +
									// diffs the whole profile and reconfigures the
									// engine, so per-keystroke saves stalled typing.
									if (gainSaveTimerRef.current != null) window.clearTimeout(gainSaveTimerRef.current);
									gainSaveTimerRef.current = window.setTimeout(() => {
										gainSaveTimerRef.current = null;
										void saveDiscordSettings((draft) => { draft.discord.gainDb = value; }).then((ok) => { if (!ok) setDiscordGainDb(profileRef.current?.discord.gainDb ?? 0); });
									}, 400);
								}} data-flx="discord.settings.gain" />
						</label>
						)}
						{isDiscordVoiceSendUiVisible() && (
							<p className={styles.note}>Discord送信にだけ掛かる後段ゲイン（Master OUT＋指定出力の音声共有）。Fluxer送信・マイクテストには掛からない。</p>
						)}
					</section>
				)}
				{settingsCategory === 'invite' && (
					<section className={styles.card} data-flx="discord.settings.invite">
						<h3 className={styles.settingsTitle}>Bot招待</h3>
						<p className={styles.note}>Bot追加用URL。最小権限固定（表示・送信・履歴・接続・発言）、管理者権限なし。追加権限はDiscord側ロールで付与。チャンネル招待は設定＞操作。</p>
						<div className={styles.row}>
							<button type="button" className={styles.button}
								onClick={() => void api.discordInviteUrl(appId || bot?.applicationId || '').then((result) => {
									if (result.ok) setInviteUrl(result.url ?? '');
									else say(result.error ?? '生成不可。先に接続テスト。', false);
								}).catch(() => say('招待URL生成に失敗しました。再度お試しください。', false))} data-flx="discord.settings.invite-url">Bot招待URLを表示</button>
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
									const previousNotifications = notificationsEnabled;
									const nextNotifications = event.target.checked;
									setNotificationsEnabled(nextNotifications);
									void saveDiscordSettings((draft) => { draft.discord.notificationsEnabled = nextNotifications; })
										.then((ok) => { if (ok) { setDiscordNotificationsEnabled(nextNotifications); say(nextNotifications ? '通知・自動ログインを有効にしました。' : '通知・自動ログイン停止（手動ログイン可）。'); } else setNotificationsEnabled(previousNotifications); });
								}} data-flx="discord.settings.notifications-toggle" /> 通知・自動ログイン（バッジ・トースト／起動時ログイン）</span>
						</label>
						<p className={styles.note}>OFFで通知・自動ログインとも停止（手動ログイン可）。参加・送信・投稿は明示操作のみ。切断で自動ログイン抑制。</p>
					{formatDiscordNotificationLedgerDiagnostics(bot?.notificationLedger) !== '' && <p className={styles.note} role="status">{formatDiscordNotificationLedgerDiagnostics(bot?.notificationLedger)}</p>}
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
							<li>特権インテントはPortal承認分のみ有効（未承認でもログイン可）。状態は「接続」に表示。</li>
							<li>フレンド・自分のDM・グループDMは不可。1:1は同サーバーへのBot DMのみ。</li>
							<li>一時チャット／サーバーなし。操作は参加＋権限のあるサーバー内のみ。</li>
						</ol>
					</section>
				)}
				</>)}
			</div>
		</div>
	);

	return (
		<div className={styles.screen} role="dialog" aria-label="Discordモード" data-flx="discord.mode.screen">
			<header className={styles.header} data-flx="discord.mode.header">
				<Tooltip text="Fluxerへ戻る (Esc)" data-flx="discord.mode.back-tooltip">
				<button
					type="button"
					className={styles.backButton}
					aria-label="Fluxerへ戻る"
					onClick={closeDiscordMode}
					data-flx="discord.mode.back"
				>
					<ArrowLeftIcon weight="bold" className={styles.mixerButtonIcon} data-flx="discord.mode.back.icon" />
					Fluxer
				</button>
				</Tooltip>
				<h2 className={styles.title} data-flx="discord.mode.title">
					Discord
				</h2>
				<span className={styles.status} role="status" data-flx="discord.mode.status">
					{loggedIn ? `● ${botName}` : '○ 未ログイン'}
				</span>
			</header>
			{view === 'settings' ? settingsScreen : (
			<div className={styles.layout} data-flx="discord.mode.layout">
				<nav ref={railRef} className={styles.rail} aria-label="サーバー" data-flx="discord.mode.rail">
					{guilds.map((guild) => { const guildUnread = discordGuildUnread(unreadByChannel, guild.id); return (
						<Tooltip key={guild.id} text={guild.memberCount != null ? `${guild.name}（メンバー約${guild.memberCount}人）` : guild.name} position="right" data-flx="discord.mode.rail.tooltip">
						<button type="button" aria-label={`${guild.name}${guildUnread > 0 ? `（未読${guildUnread}件）` : ''}`} aria-current={selGuild === guild.id ? 'page' : undefined}
							className={selGuild === guild.id ? `${styles.railIcon} ${styles.railActive}` : styles.railIcon}
							onMouseEnter={() => prefetchGuild(guild.id)} onFocus={() => prefetchGuild(guild.id)}
							onClick={() => selectGuild(guild.id)}
							onContextMenu={(event) => openMenu(event, `サーバー ${guild.name}`, [
								{label: '開く', onSelect: () => selectGuild(guild.id)},
								{label: '更新', onSelect: () => { if (guild.id === selGuild) void refreshGuild(guild.id, false, true); else selectGuild(guild.id); }},
								{label: 'Discord設定', onSelect: () => setView('settings')},
							])}
							data-nav="true" data-discord-context="true" data-guild-id={guild.id} data-flx="discord.mode.rail.guild">
							{guild.iconUrl ? <img className={styles.railImg} src={guild.iconUrl} alt="" loading="lazy" /> : guild.name.slice(0, 2)}
							{guildUnread > 0 ? <span className={styles.railBadge} data-flx="discord.mode.rail.badge">{guildUnread > 99 ? '99+' : guildUnread}</span> : null}
						</button>
						</Tooltip>
					); })}
				</nav>
				<aside ref={sidebarRef} className={styles.sidebar} aria-label="チャンネル" data-flx="discord.mode.sidebar">
					<div className={styles.sidebarHead}>{guilds.find((g) => g.id === selGuild)?.name ?? 'Discord'}</div>
					{channelsWarning ? <p className={styles.error} role="alert" data-flx="discord.mode.channels-warning">{channelsWarning}</p> : null}
					<div className={styles.sidebarScroll} data-flx="discord.mode.sidebar.scroll">
					{channelsLoading && channels.length === 0 ? (
						<div aria-label="チャンネル読み込み中" data-flx="discord.mode.sidebar.loading">
							{[0, 1, 2, 3, 4, 5].map((index) => <div key={index} className={styles.channelSkeleton} aria-hidden="true" />)}
						</div>
					) : channelGroups.map((group) => {
						const collapsed = group.id !== '' && collapsedCats.has(`${selGuild}:${group.id}`);
						const groupUnread = groupUnreadCount(group, unreadCounts) + group.channels.reduce((sum, c) => sum + (threadsByParent.get(c.id) ?? []).reduce((t, thread) => t + (unreadCounts.get(thread.id) ?? 0), 0), 0);
						const visible = collapsed
							? group.channels.filter((channel) =>
								channel.id === selText || channel.id === selVoice || channel.id === bot?.voiceChannelId || (unreadCounts.get(channel.id) ?? 0) > 0
									|| (threadsByParent.get(channel.id) ?? []).some((thread) => thread.id === selText || (unreadCounts.get(thread.id) ?? 0) > 0))
							: group.channels;
						if (group.id === '' && group.channels.length === 0) return null;
						return (
							<div key={group.id || 'root'} data-flx="discord.mode.sidebar.group">
								{group.name != null && (
									<button type="button" className={styles.categoryHeader} aria-expanded={!collapsed}
										aria-label={`カテゴリ ${group.name}${collapsed ? '（折りたたみ中）' : ''}${groupUnread > 0 ? `（未読${groupUnread}件）` : ''}`}
										onClick={() => toggleCategory(selGuild, group.id)}
										onContextMenu={(event) => openMenu(event, `カテゴリ ${group.name}`, [
											{label: collapsed ? 'カテゴリを展開' : 'カテゴリを折りたたむ', onSelect: () => toggleCategory(selGuild, group.id)},
										])}
										data-nav="true" data-discord-context="true" data-flx="discord.mode.sidebar.category">
										<span className={styles.categoryChevron} aria-hidden="true">{collapsed ? '▸' : '▾'}</span>
										<span className={styles.channelName}>{group.name}</span>
										{groupUnread > 0 ? <span className={styles.mentionBadge} data-flx="discord.mode.sidebar.category-badge">{groupUnread > 99 ? '99+' : groupUnread}</span> : null}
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
					{bot?.voiceChannelId ? (
						<div className={styles.connectedPanel} data-flx="discord.mode.connected-panel">
							{sendUnavailableText ? <span className={styles.error} role="alert" data-flx="discord.mode.connected.send-unavailable">{sendUnavailableText}</span> : null}
						<span className={styles.connectedStatus} role="status">
								{bot.voiceStatus === 'connecting' ? 'ボイス接続中…' : bot.voiceStatus === 'disconnected' ? 'ボイス切断（再接続中）' : `${joinedVoiceName} に参加中`}
							</span>
							{isDiscordVoiceSendUiVisible() && (
							<Tooltip text={bot.sending ? 'Mix送信を停止' : 'Mix送信を開始'} data-flx="discord.mode.connected.send-tooltip">
								<button type="button" className={`${styles.callControl}${bot.sending ? ` ${styles.callControlActive}` : ''}`} aria-label={bot.sending ? 'Mix送信を停止' : 'Mix送信を開始'} aria-pressed={bot.sending} onClick={toggleSending} data-flx="discord.mode.connected.send">
									<BroadcastIcon weight="bold" className={styles.mixerButtonIcon} />
								</button>
							</Tooltip>
							)}
							<Tooltip text={bot.receiving ? '受信を停止' : '受信を開始'} data-flx="discord.mode.connected.receive-tooltip">
								<button type="button" className={`${styles.callControl}${bot.receiving ? ` ${styles.callControlActive}` : ''}`} aria-label={bot.receiving ? '受信を停止' : '受信を開始'} aria-pressed={bot.receiving ?? false} onClick={toggleReceiving} data-flx="discord.mode.connected.receive">
									<SpeakerHighIcon weight="bold" className={styles.mixerButtonIcon} />
								</button>
							</Tooltip>
							<Tooltip text="ボイスから退出" data-flx="discord.mode.connected.leave-tooltip">
								<button type="button" className={`${styles.callControl} ${styles.callControlDanger}`} aria-label="ボイスから退出" onClick={leaveVoice} data-flx="discord.mode.connected.leave">
									<PhoneDisconnectIcon weight="bold" className={styles.mixerButtonIcon} />
								</button>
							</Tooltip>
						</div>
					) : null}
					<div className={styles.userPanel} data-flx="discord.mode.user-panel">
						<Avatar url={bot?.botAvatarUrl} name={botName} />
						<UserText name={loggedIn ? botName : 'Bot'} sub={loggedIn ? botSubline : '未ログイン'} />
						<span className={styles.userPanelActions} data-flx="discord.mode.user-panel.actions">
							<DiscordPushToTalkToggle variant="user-panel" />
							{isStudioMixerUiVisible() && (
								<Tooltip text={() => <TooltipWithKeybind label="ミキサー" action="studio_toggle_mixer" data-flx="discord.mode.mixer-tooltip" />} data-flx="discord.mode.mixer-tooltip-wrap">
									<StudioMixerButton className={styles.userPanelGear} activeClassName={styles.mixerButtonActive} iconClassName={styles.mixerButtonIcon} />
								</Tooltip>
							)}
							{dmMembers.length > 0 && (
								<Tooltip text="ダイレクトメッセージ" data-flx="discord.mode.user-panel.dm-tooltip">
									<button type="button" ref={dmButtonRef} className={styles.userPanelGear}
										aria-label={`ダイレクトメッセージ${dmUnreadTotal > 0 ? `（未読${dmUnreadTotal}件）` : ''}`}
										aria-expanded={dmWindowOpen} aria-haspopup="dialog"
										onClick={() => setDmWindowOpen((open) => !open)} data-flx="discord.mode.user-panel.dm">
										<ChatCircleDotsIcon weight="bold" className={styles.mixerButtonIcon} />
										{dmUnreadTotal > 0 ? <span className={styles.dmButtonBadge} data-flx="discord.mode.user-panel.dm-badge">{dmUnreadTotal > 99 ? '99+' : dmUnreadTotal}</span> : null}
									</button>
								</Tooltip>
							)}
							<Tooltip text="Discord設定" data-flx="discord.mode.user-panel.settings-tooltip"><button type="button" className={styles.userPanelGear} aria-label="Discord設定" onClick={() => { setDmWindowOpen(false); setView('settings'); }} data-flx="discord.mode.user-panel.settings"><GearIcon weight="bold" className={styles.mixerButtonIcon} /></button></Tooltip>
						</span>
					</div>
			</aside>
			<div className={styles.body} data-flx="discord.mode.body">
				<div className={styles.channelHeader} data-flx="discord.mode.channel-header">
					<strong className={styles.channelHeaderTitle}>
						{activeDm ? `@ ${memberName}` : selTextChannel?.kind === 'thread' ? <><ChatTeardropIcon weight="bold" className={styles.channelIcon} aria-hidden="true" />{channelName}{threadParent ? <span className={styles.userSub}>#{threadParent.name}</span> : null}</> : selText ? <><HashIcon weight="bold" className={styles.channelIcon} aria-hidden="true" />{channelName}</> : selVoice ? <><SpeakerHighIcon weight="bold" className={styles.channelIcon} aria-hidden="true" />{voiceName}</> : selGuild ? guildName : 'Discord'}
					</strong>
					{!activeDm && selTextChannel?.topic ? (
						<span className={styles.channelTopic} data-flx="discord.mode.channel-topic">
							<DiscordMarkdown content={selTextChannel.topic} members={members} channels={visibleChannels} roles={overview?.roles ?? []} />
						</span>
					) : null}
					<span className={styles.note}>{bot?.voiceChannelId ? `${joinedVoiceName} に参加中` : ''}</span>
					<span className={styles.historyActions} data-flx="discord.mode.history-actions">
					{historyKey ? (
						<Tooltip text="直近20件の履歴をDiscordから取得し直す" data-flx="discord.mode.history-fetch-tooltip">
						<button type="button" className={styles.button}
							disabled={historyLoading}
							aria-label={historyLoading ? '履歴を取得中' : '直近20件の履歴を取得'}
							onClick={() => fetchHistoryExplicit(historyKey)} data-flx="discord.mode.history-fetch">
							{historyLoading ? '履歴取得中…' : visibleHistory.length > 0 ? '履歴を更新' : '履歴を取得'}
						</button>
						</Tooltip>
					) : null}
					</span>
				</div>
				{historyKey !== '' ? (() => {
					// Fetch/store/render proof line: stale cache
					// reads as cache with
					// its fetch time, "表示中" only on DOM render
					// proof matching count + newest id, and a
					// mismatched list is named with retry.
					// Blocked is already the banner in the list,
					// so it is not duplicated here.
					const proofState = discordHistoryProofState({
						historyKey, centerOpen: true, loading: historyLoading,
						error: visibleHistoryError, proof: historyProof,
						renderProof: historyRenderProof,
						sessionGeneration: historyGenerationRef.current,
						nowMs: Date.now(),
						historyChannelId,
					});
					if (proofState.kind === 'blocked') return null;
					return (
						<p className={styles.note} role="status"
							data-flx="discord.mode.history-proof">
							{proofState.text}
							{proofState.showRetry ? (
								<>{' '}<button type="button" className={styles.button} disabled={historyLoading}
									aria-label="直近20件の履歴を再取得"
									onClick={() => fetchHistoryExplicit(historyKey)} data-flx="discord.mode.history-retry-proof">履歴を再取得</button></>
							) : null}
						</p>
					);
				})() : null}
				{message != null && (
					<p className={message.ok ? styles.ok : styles.error} role="status" data-flx="discord.mode.message">
						{message.text}
					</p>
				)}
				<div id="discord-mode-center" className={styles.centerContent} data-flx="discord.mode.center">
				{(bot?.voiceChannelId || selVoice) && !activeDm && (
					<div className={styles.callBar} data-flx="discord.mode.call-bar">
						{sendUnavailableText ? <p className={styles.error} role="alert" data-flx="discord.mode.call.send-unavailable">{sendUnavailableText}</p> : null}
						<div className={styles.callHeader} data-flx="discord.mode.call-header">
							<SpeakerHighIcon weight="bold" className={styles.channelIcon} aria-hidden="true" />
							<strong>{joinedVoiceName !== 'ボイスチャンネル' && bot?.voiceChannelId ? joinedVoiceName : voiceName}</strong>
							<span className={styles.note}>{connectedMembers.length}人接続中{bot?.voiceChannelId ? '・Bot参加中' : '・未参加（チャットのみ表示中）'}</span>
						</div>
						<div className={styles.tileGrid} data-flx="discord.mode.call-tiles">
							{connectedMembers.length === 0 ? <p className={styles.note}>接続中のユーザーはいません</p> : null}
							{connectedMembers.map((m) => (
								<span key={m.id} className={`${styles.tile}${bot?.lastSpeakerId === m.id ? ` ${styles.tileSpeaking}` : ''}`}>
									<Avatar url={m.avatarUrl} name={m.displayName} large status={m.status ?? null} speaking={bot?.lastSpeakerId === m.id} />
									<span>
										<UserText name={m.displayName} sub={memberSubline(m) || undefined} />
										{renderReceiveVolume(m)}
									</span>
									{m.selfMute || m.serverMute ? <MicrophoneSlashIcon aria-label="ミュート" className={styles.stateIcon} /> : null}
									{m.selfDeaf ? <SpeakerSlashIcon aria-label="スピーカーミュート" className={styles.stateIcon} /> : null}
								</span>
							))}
						</div>
						<div className={styles.callControls} data-flx="discord.mode.call-controls">
							{bot?.voiceChannelId ? (
								<>
									<DiscordPushToTalkToggle variant="call-control" />
									{isDiscordVoiceSendUiVisible() && (
									<Tooltip text={bot.sending ? 'Mix送信を停止' : 'Mix送信を開始'} data-flx="discord.mode.call.send-tooltip">
										<button type="button" className={`${styles.callControl}${bot.sending ? ` ${styles.callControlActive}` : ''}`} aria-label={bot.sending ? 'Mix送信を停止' : 'Mix送信を開始'} aria-pressed={bot.sending} onClick={toggleSending} data-flx="discord.mode.call.send">
											<BroadcastIcon weight="bold" className={styles.mixerButtonIcon} />
										</button>
									</Tooltip>
									)}
									<Tooltip text={bot.receiving ? '受信を停止' : '受信を開始'} data-flx="discord.mode.call.receive-tooltip">
										<button type="button" className={`${styles.callControl}${bot.receiving ? ` ${styles.callControlActive}` : ''}`} aria-label={bot.receiving ? '受信を停止' : '受信を開始'} aria-pressed={bot.receiving ?? false} onClick={toggleReceiving} data-flx="discord.mode.call.receive">
											<SpeakerHighIcon weight="bold" className={styles.mixerButtonIcon} />
										</button>
									</Tooltip>
									<Tooltip text="ボイスから退出" data-flx="discord.mode.call.leave-tooltip">
										<button type="button" className={`${styles.callControl} ${styles.callControlDanger}`} aria-label="ボイスから退出" onClick={leaveVoice} data-flx="discord.mode.call.leave">
											<PhoneDisconnectIcon weight="bold" className={styles.mixerButtonIcon} />
										</button>
									</Tooltip>
								</>
							) : (
								<button type="button" className={`${styles.button} ${styles.primary}`} disabled={!selVoice && bot?.voiceStatus !== 'connecting'}
									onClick={() => (bot?.voiceStatus === 'connecting' ? leaveVoice() : activateVoice(selVoice, 'explicit'))} data-flx="discord.mode.call.join">
									{bot?.voiceStatus === 'connecting' ? '接続中…（取り消す）' : `「${voiceName}」に参加`}
								</button>
							)}
						</div>
					</div>
				)}
				{activeDm && dmMember && (
					<div className={styles.dmHeader} data-flx="discord.mode.dm-header">
						<Avatar url={dmMember.avatarUrl} name={memberName} large status={dmMember.status ?? null} />
						<UserText name={memberName} sub={memberSubline(dmMember) || undefined} />
						<span className={styles.note}>Bot DM（相手にはBotから届きます）</span>
					</div>
				)}
				{!activeDm && !chatChannelId && (
					<p className={styles.note} data-flx="discord.mode.chat-empty">{selGuild ? '左のチャンネルを選んでください' : '左のサーバーを選んでください'}</p>
				)}
				{historyKey !== '' && (
					<div className={styles.messageWrap} data-flx="discord.mode.message-wrap">
						<div ref={messageListRef} className={styles.messageList} role="listbox" aria-label="メッセージ"
							onScroll={(event) => {
								const list = event.currentTarget;
								const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 48;
								historyAtBottomRef.current = atBottom;
								setHistoryAtBottom(atBottom);
								if (atBottom) setHistoryNewBelow(false);
							}}
							data-flx="discord.mode.message-list">
							{!activeDm && shouldShowDiscordMessageContentNote(bot?.messageContentEnabled, historyChannelId, chatChannelId) ? (
								<p className={styles.note} role="status" data-flx="discord.mode.history-intent-note">MessageContent未許可のため本文が空になる場合があります（Developer Portalで有効化してください）。</p>
							) : null}
							{visibleHistoryWarning != null ? (
							<p className={styles.note} role="status" data-flx="discord.mode.history-degraded-warning">
								{visibleHistoryWarning}
							</p>
						) : null}
						{discordHistoryErrorPlacement(visibleHistoryError, visibleHistory.length) === 'banner' ? (
								<p className={styles.error} role="alert" data-flx="discord.mode.history-error-banner">
									{visibleHistoryError}
									{' '}
									<button type="button" className={styles.button} disabled={historyLoading}
										aria-label="直近20件の履歴を再取得"
										onClick={() => fetchHistoryExplicit(historyKey)} data-flx="discord.mode.history-retry-banner">
										履歴を再取得
									</button>
								</p>
							) : null}
							{historyLoading && visibleHistory.length === 0 ? (
								<p className={styles.note} role="status">履歴を読み込み中…</p>
							) : visibleHistoryError != null && visibleHistory.length === 0 ? (
								<p className={styles.error} role="alert" data-flx="discord.mode.history-error">
									{visibleHistoryError}
									{' '}
									<button type="button" className={styles.button} disabled={historyLoading}
										aria-label="直近20件の履歴を再取得"
										onClick={() => fetchHistoryExplicit(historyKey)} data-flx="discord.mode.history-retry">
										履歴を再取得
									</button>
								</p>
							) : visibleHistory.length === 0 ? (
								<p className={styles.note} data-discord-history-empty="true" data-flx="discord.mode.history-empty">
									まだメッセージがありません
									{' '}
									<button type="button" className={styles.button} disabled={historyLoading}
										aria-label="直近20件の履歴を取得"
										onClick={() => fetchHistoryExplicit(historyKey)} data-flx="discord.mode.history-fetch-empty">
										履歴を取得
									</button>
								</p>
							) : visibleHistory.map((entry, i) => {
								const previous = visibleHistory[i - 1];
								const day = formatMessageDay(entry.createdAt);
								const showDay = i === 0 || formatMessageDay(previous!.createdAt) !== day;
								const grouped = !showDay && previous != null && (previous.authorId ?? previous.author) === (entry.authorId ?? entry.author) && !entry.replyTo
									&& Math.abs(new Date(entry.createdAt).getTime() - new Date(previous.createdAt).getTime()) < 5 * 60_000;
								return (
									<div key={entry.id}>
										{showDay && day !== '' ? (
											<div className={styles.dateDivider} role="separator" aria-label={day}><span>{day}</span></div>
										) : null}
										<div role="option" aria-selected={selMessage === entry.id} tabIndex={0} data-discord-message-id={entry.id}
											className={selMessage === entry.id ? `${styles.messageRow} ${styles.messageSelected}` : styles.messageRow}
											onClick={() => setSelMessage(entry.id)}
											onKeyDown={(event) => {
												if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setSelMessage(entry.id); }
												if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
													event.preventDefault();
													const rows = Array.from(messageListRef.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? []);
													const index = rows.indexOf(event.currentTarget);
													const next = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1
														: Math.min(rows.length - 1, Math.max(0, index + (event.key === 'ArrowDown' ? 1 : -1)));
													rows[next]?.focus();
												}
											}}
											onContextMenu={(event) => {
												setSelMessage(entry.id);
												openMenu(event, 'メッセージ操作', [
												{label: '返信', onSelect: () => startReply(entry, historyKey)},
												{label: '編集', disabled: !canEditDiscordMessage({own: entry.own, content: entry.content, messageContentEnabled: bot?.messageContentEnabled}), disabledReason: discordMessageEditDisabledReason({own: entry.own, content: entry.content, messageContentEnabled: bot?.messageContentEnabled}) ?? undefined, onSelect: () => startEditMessage(entry, historyKey)},
													{label: entry.pinned ? 'ピン解除' : 'ピン留め', disabled: !activeDm && !capAvailable(overview, 'message-pin'), disabledReason: !activeDm && !capAvailable(overview, 'message-pin') ? capReason(overview, 'message-pin') : undefined, onSelect: () => void runAction(entry.pinned ? 'message-unpin' : 'message-pin', {guildId: selGuild, channelId: activeDm ? `dm:${activeDm}` : chatChannelId, messageId: entry.id}, null, entry.pinned ? 'ピンを解除しました。' : 'ピン留めしました。')},
													{label: 'リアクションを追加', disabled: !activeDm && !capAvailable(overview, 'message-react'), disabledReason: !activeDm && !capAvailable(overview, 'message-react') ? capReason(overview, 'message-react') : undefined, onSelect: () => setEmojiPicker({mode: 'react', messageId: entry.id})},
													{label: entry.thread ? 'スレッドを開く' : 'スレッドを作成（設定＞操作）', disabled: activeDm !== '' && !entry.thread, disabledReason: activeDm !== '' && !entry.thread ? 'DMではスレッドを作成できません。' : undefined, onSelect: () => { if (entry.thread) selectText(entry.thread.id); else { setSelMessage(entry.id); setSettingsCategory('operation'); setView('settings'); } }},
													{label: '本文をコピー', disabled: entry.content === '', disabledReason: entry.content === '' ? '本文が空のためコピーできません（MessageContent未許可の可能性があります）。' : undefined, onSelect: () => void navigator.clipboard.writeText(entry.content).then(() => say('コピーしました。')).catch(() => say('コピーに失敗しました。', false))},
													{label: '削除', danger: true, disabled: !canDeleteDiscordMessage(entry.own, capAvailable(overview, 'message-delete'), activeDm !== ''), disabledReason: canDeleteDiscordMessage(entry.own, capAvailable(overview, 'message-delete'), activeDm !== '') ? undefined : activeDm !== '' ? 'DMでは相手のメッセージを削除できません（Bot自身のメッセージだけ削除できます）。' : capReason(overview, 'message-delete'), onSelect: () => void runAction('message-delete', {guildId: selGuild, channelId: activeDm ? `dm:${activeDm}` : chatChannelId, messageId: entry.id}, '選択したメッセージを削除しますか？', 'メッセージを削除しました。')},
												]);
											}}
											data-discord-context="true">
											<span className={styles.messageActions}>
												<Tooltip text="返信" data-flx="discord.mode.message.reply-tooltip">
													<span className={styles.tooltipWrap}>
														<button type="button" className={styles.messageAction} aria-label="返信"
															onClick={(event) => { event.stopPropagation(); startReply(entry, historyKey); }}>
															<ChatCircleDotsIcon weight="bold" className={styles.stateIcon} />
														</button>
													</span>
												</Tooltip>
												{(activeDm !== '' || capAvailable(overview, 'message-react')) && (
												<Tooltip text="リアクションを追加" data-flx="discord.mode.message.react-tooltip">
													<span className={styles.tooltipWrap}>
														<button type="button" className={styles.messageAction} aria-label="リアクションを追加"
															onClick={(event) => { event.stopPropagation(); setEmojiPicker({mode: 'react', messageId: entry.id}); }}>
															<SmileyIcon weight="bold" className={styles.stateIcon} />
														</button>
													</span>
												</Tooltip>)}
												{(activeDm !== '' || capAvailable(overview, 'message-pin')) && (
												<Tooltip text={entry.pinned ? 'ピン解除' : 'ピン留め'} data-flx="discord.mode.message.pin-tooltip">
													<span className={styles.tooltipWrap}>
														<button type="button" className={styles.messageAction} aria-label={entry.pinned ? 'ピン解除' : 'ピン留め'}
															onClick={(event) => { event.stopPropagation(); void runAction(entry.pinned ? 'message-unpin' : 'message-pin', {guildId: selGuild, channelId: activeDm ? `dm:${activeDm}` : chatChannelId, messageId: entry.id}, null, entry.pinned ? 'ピンを解除しました。' : 'ピン留めしました。'); }}>
															<PushPinIcon weight={entry.pinned ? 'fill' : 'bold'} className={styles.stateIcon} />
														</button>
													</span>
												</Tooltip>)}
												{canEditDiscordMessage({own: entry.own, content: entry.content, messageContentEnabled: bot?.messageContentEnabled}) && (
										<Tooltip text="編集" data-flx="discord.mode.message.edit-tooltip">
											<span className={styles.tooltipWrap}>
												<button type="button" className={styles.messageAction} aria-label="編集"
													onClick={(event) => { event.stopPropagation(); startEditMessage(entry, historyKey); }}>
													<PencilIcon weight="bold" className={styles.stateIcon} />
												</button>
											</span>
										</Tooltip>)}
										{canDeleteDiscordMessage(entry.own, capAvailable(overview, 'message-delete'), activeDm !== '') && (
												<Tooltip text="削除" data-flx="discord.mode.message.delete-tooltip">
													<span className={styles.tooltipWrap}>
														<button type="button" className={styles.messageAction} aria-label="削除"
															onClick={(event) => { event.stopPropagation(); void runAction('message-delete', {guildId: selGuild, channelId: activeDm ? `dm:${activeDm}` : chatChannelId, messageId: entry.id}, '選択したメッセージを削除しますか？', 'メッセージを削除しました。'); }}>
															<TrashIcon weight="bold" className={styles.stateIcon} />
														</button>
													</span>
												</Tooltip>)}
											</span>
											{!grouped && (
												<div className={styles.messageAuthor}>
													<Avatar url={entry.authorAvatarUrl} name={entry.author} />
													<span>{entry.author}</span>
													{entry.authorUsername && entry.authorUsername !== entry.author ? <span className={styles.userSub}>@{entry.authorUsername}</span> : null}
													<time className={styles.note} dateTime={entry.createdAt}>{formatMessageTime(entry.createdAt)}</time>
												</div>
											)}
											{entry.replyTo && (
												<div className={styles.replyRow} data-flx="discord.mode.message-reply">
													<span aria-hidden="true">↩</span> <strong>@{entry.replyTo.author}</strong>
													{entry.replyTo.content ? <span className={styles.note}>{entry.replyTo.content}</span> : <span className={styles.note}>への返信</span>}
												</div>
											)}
											{editingMessage != null && editingMessage.messageId === entry.id && editingMessage.historyKey === historyKey ? (
										<div data-flx="discord.mode.message-editor">
											<textarea className={styles.composerInput} rows={Math.min(6, Math.max(2, editingMessage.content.split('\n').length))}
												value={editingMessage.content} maxLength={DISCORD_MESSAGE_MAX_LENGTH}
												aria-label="メッセージを編集" autoFocus disabled={editingMessage.pending}
												onClick={(event) => event.stopPropagation()}
												onChange={(event) => setEditingMessage({...editingMessage, content: event.target.value, error: null})}
												onKeyDown={(event) => {
													event.stopPropagation();
													if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
														event.preventDefault();
														submitEditMessage();
													}
													if (event.key === 'Escape' && !editingMessage.pending) setEditingMessage(null);
												}}
												data-flx="discord.mode.message-editor-input" />
											<div className={styles.row}>
												<button type="button" className={`${styles.button} ${styles.primary}`}
													disabled={editingMessage.pending || editingMessage.content.trim() === ''}
													aria-label={editingMessage.pending ? '編集中' : '編集を保存'}
													onClick={(event) => { event.stopPropagation(); submitEditMessage(); }}
													data-flx="discord.mode.message-editor-save">{editingMessage.pending ? '編集中…' : '保存'}</button>
												<button type="button" className={styles.button} disabled={editingMessage.pending}
													onClick={(event) => { event.stopPropagation(); setEditingMessage(null); }}
													data-flx="discord.mode.message-editor-cancel">キャンセル</button>
												{editingMessage.content.length > 1800 ? <span className={styles.charCount}>{editingMessage.content.length}/{DISCORD_MESSAGE_MAX_LENGTH}</span> : null}
												{editingMessage.pending ? <span className={styles.note} role="status">編集中…（時間切れで失敗表示になります）</span> : null}
											</div>
											{editingMessage.error ? <p className={styles.error} role="alert" data-flx="discord.mode.message-editor-error">{editingMessage.error}</p> : null}
										</div>
									) : (
									<div className={`${styles.messageBody} ${markupStyles.markup}`}>
												{entry.pinned ? <PushPinIcon weight="fill" aria-label="ピン留め" className={styles.stateIcon} /> : null}
												{entry.content
													? <DiscordMarkdown content={entry.content} members={members} channels={visibleChannels} roles={overview?.roles ?? []} />
													: (entry.embeds?.length ?? 0) + (entry.attachments?.length ?? 0) + (entry.stickers?.length ?? 0) === 0
														? <span className={styles.note}>（本文表示不可）</span>
														: null}
												{entry.edited ? <span className={styles.editedMark}>（編集済み）</span> : null}
											</div>
											)}
											<DiscordEmbeds entry={entry} members={members} channels={visibleChannels} roles={overview?.roles ?? []} />
											{(entry.degradedFields?.length ?? 0) > 0 ? (
												<p className={styles.note} role="status" data-flx="discord.mode.message-degraded">
													（一部表示不可: {entry.degradedFields!.map((field) => DISCORD_DEGRADED_FIELD_LABELS[field] ?? field).join('、')}）
												</p>
											) : null}
											{(entry.reactions?.length ?? 0) > 0 && (
												<div className={styles.reactionRow} data-flx="discord.mode.reactions">
													{entry.reactions!.map((reaction) => (
														<Tooltip key={`${reaction.emojiId ?? reaction.emojiName}`} text={!capAvailable(overview, 'message-react') ? `:${reaction.emojiName}:` : reaction.me ? `:${reaction.emojiName}:（Botのリアクションを解除）` : `:${reaction.emojiName}:`} data-flx="discord.mode.reaction-tooltip">
														<span className={styles.tooltipWrap}>
														<button type="button" aria-pressed={reaction.me}
															aria-label={`リアクション ${reaction.emojiName} ${reaction.count}件${reaction.me ? '（Bot済み）' : ''}`}
															className={`${styles.reactionChip}${reaction.me ? ` ${styles.reactionMe}` : ''}`}
															onClick={(event) => { event.stopPropagation(); if (!activeDm && !capAvailable(overview, 'message-react')) return; void runAction(reaction.me ? 'message-unreact' : 'message-react', {guildId: selGuild, channelId: activeDm ? `dm:${activeDm}` : chatChannelId, messageId: entry.id, emojiId: reaction.emojiId ?? undefined, emojiName: reaction.emojiName}, null, reaction.me ? 'リアクションを解除しました。' : 'リアクションを追加しました。'); }}
															data-flx="discord.mode.reaction">
															{reaction.emojiId
																? <img className={styles.reactionEmoji} src={discordEmojiUrl(reaction.emojiId, reaction.animated)} alt={`:${reaction.emojiName}:`} loading="lazy" />
																: <span aria-hidden="true">{reaction.emojiName}</span>}
															<span className={styles.reactionCount}>{reaction.count}</span>
														</button>
														</span>
														</Tooltip>
													))}
												</div>
											)}
											{entry.thread && (
												<button type="button" className={styles.threadLink} onClick={(event) => { event.stopPropagation(); selectText(entry.thread!.id); }} data-flx="discord.mode.message-thread">
													<ChatTeardropIcon weight="bold" className={styles.channelIcon} aria-hidden="true" />
													<span className={styles.channelName}>{entry.thread.name}</span>
													{entry.thread.messageCount != null ? <span className={styles.note}>{entry.thread.messageCount}件のメッセージ</span> : null}
												</button>
											)}
										</div>
									</div>
								);
							})}
						</div>
						{!historyAtBottom && historyNewBelow ? (
							<button type="button" className={styles.jumpPill} onClick={jumpToPresent} data-flx="discord.mode.jump-present">
								新しいメッセージ ↓
							</button>
						) : null}
					</div>
				)}
				{emojiPicker != null && (
					<div className={styles.emojiPicker} role="dialog" aria-label={emojiPicker.mode === 'react' ? 'リアクション絵文字' : '絵文字'} data-flx="discord.mode.emoji-picker">
						<div className={styles.category}>{emojiPicker.mode === 'react' ? 'リアクション' : '絵文字'}{guildName ? ` — ${guildName}` : ''}</div>
						<div className={styles.emojiGrid}>
							{['👍', '❤️', '😂', '🎉', '👀', '🔥'].map((emoji) => (
								<button key={emoji} type="button" className={styles.emojiButton} aria-label={emoji}
									onClick={() => {
										if (emojiPicker.mode === 'react' && emojiPicker.messageId) {
											void runAction('message-react', {guildId: selGuild, channelId: activeDm ? `dm:${activeDm}` : chatChannelId, messageId: emojiPicker.messageId, emojiName: emoji}, null, 'リアクションを追加しました。');
										} else {
											const key = activeDm ? discordDmDraftKey(activeDm) : `text:${chatChannelId}`;
											setDraftFor(key, `${draftFor(key)}${emoji}`);
											requestAnimationFrame(() => composerRef.current?.focus());
										}
										setEmojiPicker(null);
									}} data-flx="discord.mode.emoji-picker.unicode">{emoji}</button>
							))}
							{(overview?.emojis ?? []).map((emoji) => (
								<Tooltip key={emoji.id} text={`:${emoji.name}:`} data-flx="discord.mode.emoji-picker.tooltip">
								<button type="button" className={styles.emojiButton} aria-label={`:${emoji.name}:`}
									onClick={() => {
										if (emojiPicker.mode === 'react' && emojiPicker.messageId) {
											void runAction('message-react', {guildId: selGuild, channelId: activeDm ? `dm:${activeDm}` : chatChannelId, messageId: emojiPicker.messageId, emojiId: emoji.id, emojiName: emoji.name}, null, 'リアクションを追加しました。');
										} else {
											const key = activeDm ? discordDmDraftKey(activeDm) : `text:${chatChannelId}`;
											setDraftFor(key, `${draftFor(key)}<${emoji.animated ? 'a' : ''}:${emoji.name}:${emoji.id}>`);
											requestAnimationFrame(() => composerRef.current?.focus());
										}
										setEmojiPicker(null);
									}} data-flx="discord.mode.emoji-picker.custom">
									<img className={styles.emojiImg} src={emoji.url ?? discordEmojiUrl(emoji.id, emoji.animated)} alt="" loading="lazy" />
								</button>
								</Tooltip>
							))}
						</div>
						{(overview?.emojis.length ?? 0) === 0 ? <p className={styles.note}>サーバー絵文字はありません（概要の読み込み後に表示）</p> : null}
					</div>
				)}
				{replyTarget != null && replyTarget.historyKey === historyKey ? (
					<div className={styles.replyBanner} role="status" data-flx="discord.mode.reply-banner">
						<span>@{replyTarget.author} へ返信{replyTarget.content ? `: ${replyTarget.content}` : ''}</span>
						<button type="button" className={styles.button} aria-label="返信を取り消す"
							onClick={() => setReplyTarget(null)} data-flx="discord.mode.reply-cancel">
							取り消す
						</button>
					</div>
				) : null}
				<div className={styles.composer} data-flx="discord.mode.composer">
					{(() => {
						const draftKey = activeDm ? discordDmDraftKey(activeDm) : `text:${chatChannelId}`;
						const draftValue = draftFor(draftKey);
						const slowmodeSeconds = !activeDm ? chatChannel?.slowmodeSeconds ?? 0 : 0;
						const sendPending = messageSendPending[draftKey] === true;
						return (
							<>
								<textarea ref={composerRef} className={styles.composerInput} rows={Math.min(6, Math.max(1, draftValue.split('\n').length))}
									value={draftValue} maxLength={DISCORD_MESSAGE_MAX_LENGTH}
									placeholder={activeDm ? `@${memberName}へメッセージを送信` : selText ? `#${channelName}へメッセージを送信` : selVoice ? `${voiceName}へメッセージを送信` : 'チャンネルを選んでください'}
									aria-label={activeDm ? `${memberName}へのDM` : chatChannelId ? `${chatChannel?.name ?? channelName}へのメッセージ` : 'メッセージ'}
									disabled={!activeDm && !chatChannelId}
									onChange={(event) => setDraftFor(draftKey, event.target.value)}
									onKeyDown={composerKeyDown(() => (activeDm ? sendDm(false) : sendChannel()))} data-flx="discord.mode.composer-input" />
								{slowmodeSeconds > 0 ? <span className={styles.charCount} role="status">低速モード {slowmodeSeconds}秒</span> : null}
								{draftValue.length > 1800 && <span className={styles.charCount}>{draftValue.length}/{DISCORD_MESSAGE_MAX_LENGTH}</span>}{sendPending ? <span className={styles.charCount} role="status">送信中…</span> : null}
								<Tooltip text="絵文字" data-flx="discord.mode.composer-emoji-tooltip">
									<span className={styles.tooltipWrap}>
										<button type="button" className={styles.callControl} aria-label="絵文字" aria-expanded={emojiPicker != null}
											disabled={!activeDm && !chatChannelId}
											onClick={() => setEmojiPicker(emojiPicker?.mode === 'insert' ? null : {mode: 'insert'})} data-flx="discord.mode.composer-emoji">
											<SmileyIcon weight="bold" className={styles.mixerButtonIcon} />
										</button>
									</span>
								</Tooltip>
								<Tooltip text={sendPending ? '送信中…' : '送信 (Enter)'} data-flx="discord.mode.composer-send-tooltip">
									<span className={styles.tooltipWrap}>
										<button type="button" className={`${styles.callControl} ${styles.callControlPrimary}`} aria-label={sendPending ? '送信中' : '送信'}
											disabled={draftValue.trim() === '' || (!activeDm && !chatChannelId) || sendPending}
											onClick={() => (activeDm ? sendDm(false) : sendChannel())} data-flx="discord.mode.composer-send">
											<PaperPlaneRightIcon weight="bold" className={styles.mixerButtonIcon} />
										</button>
									</span>
								</Tooltip>
							</>
						);
					})()}
				</div>
				</div>
			</div>
			<aside ref={memberListRef} className={styles.memberList} aria-label="メンバー" data-flx="discord.mode.member-list">
				{/* Right side: selected channel display (Fluxer member-list
				    pane), connected voice users, then role groups. */}
				<div className={styles.rightHeader} data-flx="discord.mode.right-header">
					<strong className={styles.channelHeaderTitle}>
						{activeDm ? `@ ${memberName}` : selTextChannel?.kind === 'thread' ? <><ChatTeardropIcon weight="bold" className={styles.channelIcon} aria-hidden="true" />{channelName}</> : selText ? <><HashIcon weight="bold" className={styles.channelIcon} aria-hidden="true" />{channelName}</> : selVoice ? <><SpeakerHighIcon weight="bold" className={styles.channelIcon} aria-hidden="true" />{voiceName}</> : guildName}
					</strong>
					<span className={styles.note}>
						{activeDm ? 'ダイレクトメッセージ' : selTextChannel?.topic ? selTextChannel.topic : connectedVoiceId ? `${connectedMembers.length}人接続中` : selGuild ? `${guildName}・メンバー ${members.length}人` : 'サーバー未選択'}
					</span>
				</div>
				{activeDm && dmMember && (
					<div className={styles.profileCard} data-flx="discord.mode.dm-profile">
						<Avatar url={dmMember.avatarUrl} name={memberName} large status={dmMember.status ?? null} />
						<UserText name={memberName} sub={memberSubline(dmMember) || undefined} />
						{dmMember.voiceChannelName ? <span className={styles.note}>{dmMember.voiceChannelName} に接続中</span> : null}
						<div className={styles.chipRow}>
							{(overview?.roles ?? []).filter((role) => (dmMember.roleIds ?? []).includes(role.id)).map((role) => (
								<span key={role.id} className={styles.roleChip} style={role.color != null ? {color: `#${role.color.toString(16).padStart(6, '0')}`, borderColor: `#${role.color.toString(16).padStart(6, '0')}`} : undefined}>{role.name}</span>
							))}
						</div>
					</div>
				)}
				{connectedVoiceId && connectedMembers.length > 0 && (
					<>
						<div className={styles.memberGroupHeader} data-flx="discord.mode.connected-users-header">
							<span>接続中</span><span aria-hidden="true">—</span><span>{connectedMembers.length}</span>
						</div>
						{connectedMembers.map((m) => (
							<div key={`connected-${m.id}`}>
							<div className={styles.memberRow} data-flx="discord.mode.connected-user">
								<Avatar url={m.avatarUrl} name={m.displayName} large status={m.status ?? null} speaking={bot?.lastSpeakerId === m.id} />
								<UserText name={m.displayName} sub={m.username ? `@${m.username}` : undefined} />
								{m.selfMute || m.serverMute ? <MicrophoneSlashIcon aria-label="ミュート" className={styles.stateIcon} /> : null}
								{m.selfDeaf ? <SpeakerSlashIcon aria-label="スピーカーミュート" className={styles.stateIcon} /> : null}
							</div>
							{renderReceiveVolume(m)}
							</div>
						))}
					</>
				)}
				<div className={styles.category}>メンバー — {members.length}{bot?.memberSync === 'gateway' ? '（同期中）' : '（REST同期・ステータスは取得できた場合のみ）'}</div>
				{memberGroups.map((group) => (
					<div key={group.id} data-flx="discord.mode.member-group">
						<div className={styles.memberGroupHeader} role="heading" aria-level={3}
							style={group.color != null ? {color: `#${group.color.toString(16).padStart(6, '0')}`} : undefined}
							data-flx="discord.mode.member-group-header">
							<span>{group.name}</span><span aria-hidden="true">—</span><span>{group.members.length}</span>
						</div>
						{group.members.map((m) => {
							const roleColor = discordMemberRoleColor(m, overview?.roles ?? []);
							return (
							<Tooltip key={m.id} text={`${m.displayName}${memberSubline(m) ? `（${memberSubline(m)}）` : ''}（ダブルクリックでDM）`} position="left" data-flx="discord.mode.member-tooltip">
							<button type="button" aria-label={`${m.displayName}${memberSubline(m) ? `、${memberSubline(m)}` : ''}、ダブルクリックでDM`} aria-pressed={selMember === m.id}
								className={`${styles.memberRow}${selMember === m.id ? ` ${styles.memberActive}` : ''}${group.id === 'offline' ? ` ${styles.memberOffline}` : ''}`}
								onClick={() => setSelMember(m.id)} onDoubleClick={() => openDm(m.id)}
								onContextMenu={(event) => openMenu(event, m.displayName, [
									{label: 'DMを送る', onSelect: () => openDm(m.id)},
									{label: 'モデレーション（設定＞操作）', onSelect: () => { setSelMember(m.id); setSettingsCategory('operation'); setView('settings'); }},
								])}
								data-nav="true" data-discord-context="true" data-flx="discord.mode.member">
								<Avatar url={m.avatarUrl} name={m.displayName} large status={m.status ?? null} speaking={bot?.lastSpeakerId === m.id} />
								<span className={styles.userText}>
									<span className={styles.userName} style={roleColor != null ? {color: `#${roleColor.toString(16).padStart(6, '0')}`} : undefined}>{m.displayName}</span>
									{memberSubline(m) ? <span className={styles.userSub}>{memberSubline(m)}</span> : null}
								</span>
								{m.selfMute || m.serverMute ? <MicrophoneSlashIcon aria-label="ミュート" className={styles.stateIcon} /> : null}
								{m.selfDeaf ? <SpeakerSlashIcon aria-label="スピーカーミュート" className={styles.stateIcon} /> : null}
							</button>
							</Tooltip>
							);
						})}
					</div>
				))}
			</aside>
			</div>
			)}
			{view === 'main' && dmWindowOpen && dmMembers.length > 0 && (
				<section className={styles.dmWindow} role="dialog" aria-label="ダイレクトメッセージ" data-flx="discord.mode.dm-window">
					<div className={styles.dmWindowHead} data-flx="discord.mode.dm-window.head">
						<strong>ダイレクトメッセージ</strong>
						<Tooltip text="閉じる (Esc)" data-flx="discord.mode.dm-window.close-tooltip">
							<button type="button" className={styles.userPanelGear} aria-label="ダイレクトメッセージを閉じる" autoFocus
								onClick={() => { setDmWindowOpen(false); dmButtonRef.current?.focus(); }} data-flx="discord.mode.dm-window.close">
								<XIcon weight="bold" className={styles.mixerButtonIcon} />
							</button>
						</Tooltip>
					</div>
					<div className={styles.dmWindowList} data-flx="discord.mode.dm-window.list">
				{dmMembers.map((m) => { const dmUnread = discordDmUnread(unreadByChannel, m.id); return (
					<Tooltip key={`dm-${m.id}`} text={`${m.displayName}へBot DM`} position="right" data-flx="discord.mode.dm-window.dm-tooltip">
					<button type="button" aria-label={`${m.displayName}へBot DM${dmUnread > 0 ? `（未読${dmUnread}件）` : ''}`} aria-current={activeDm === m.id ? 'page' : undefined}
						className={activeDm === m.id ? `${styles.dmRow} ${styles.channelActive}` : styles.dmRow}
						onClick={() => openDm(m.id, true)}
						onContextMenu={(event) => openMenu(event, m.displayName, [
							{label: 'DMを開く', onSelect: () => openDm(m.id)},
							{label: 'モデレーション（設定＞操作）', onSelect: () => { setSelMember(m.id); setSettingsCategory('operation'); setView('settings'); }},
						])}
						data-nav="true" data-discord-context="true" data-flx="discord.mode.dm-window.dm">
						<Avatar url={m.avatarUrl} name={m.displayName} large status={m.status ?? null} />
						<UserText name={m.displayName} sub={memberSubline(m) || undefined} />
						{dmUnread > 0 && activeDm !== m.id ? <span className={styles.mentionBadge} data-flx="discord.mode.dm-window.dm-badge">{dmUnread > 99 ? '99+' : dmUnread}</span> : null}
					</button>
					</Tooltip>
				); })}
				{members.length > 20 && (
					<button type="button" className={styles.channelRow} aria-expanded={dmExpanded}
						onClick={() => setDmExpanded((open) => !open)} data-flx="discord.mode.dm-window.dm-expand">
						{dmExpanded ? 'DM一覧を畳む' : `他${members.length - dmMembers.length}人を表示`}
					</button>
				)}
					</div>
				</section>
			)}
			{contextMenu != null && (
				<div className={styles.contextMenu} role="menu" aria-label={contextMenu.label}
					style={{left: Math.max(8, Math.min(contextMenu.x, window.innerWidth - 220)), top: Math.max(8, Math.min(contextMenu.y, window.innerHeight - (contextMenu.items.reduce((sum, item) => sum + (item.disabled ? 72 : 36), 24))))}}
					onMouseDown={(event) => event.stopPropagation()}
					onKeyDown={(event) => {
						if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
						event.preventDefault();
						// Disabled items are focusable (aria-disabled)
						// so their reason is reachable by keyboard/SR.
						const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]'));
						const index = items.indexOf(document.activeElement as HTMLElement);
						const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
							: (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
						items[next]?.focus();
					}}
					data-flx="discord.mode.context-menu">
					{contextMenu.items.map((item, index) => (
						<button key={`${item.label}-${index}`} type="button" role="menuitem"
							className={`${styles.contextMenuItem}${item.danger ? ` ${styles.contextMenuDanger}` : ''}`}
							autoFocus={index === Math.max(0, contextMenu.items.findIndex((entry) => !entry.disabled))}
							aria-disabled={item.disabled === true}
							aria-label={discordContextMenuItemAriaLabel(item)}
							onClick={() => {
								if (item.disabled) return;
								const select = item.onSelect; closeContextMenu(); select();
							}}>
							<span>{item.label}</span>
							{item.disabled && item.disabledReason ? <span className={styles.contextMenuReason}>{item.disabledReason}</span> : null}
						</button>
					))}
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
	const wasOpenRef = useRef(false);
	useEffect(() => {
		if (wasOpenRef.current && !open) {
			document.querySelector<HTMLElement>('[data-flx="discord.mode-button"]')?.focus();
		}
		wasOpenRef.current = open;
	}, [open]);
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
								authorId: currentToast.authorId ?? null,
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
