// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Discord Bot capability model (pure, unit-tested).
 *
 * Hard boundary: a bot is not the user. No friends, no Group DMs, no
 * user DMs, no self-bot. The bot acts only in guilds it joined, only
 * with granted permissions, and never above its role hierarchy.
 * Everything else is classified honestly instead of faked:
 * bot-possible / oauth2-assisted / approval-required / impossible.
 */

export type DiscordCapabilityClass = 'bot' | 'oauth2' | 'approval' | 'impossible';

/** Discord permission bits (docs.discord.com/topics/permissions). */
export const DISCORD_PERMISSIONS = {
	CreateInstantInvite: 1n << 0n,
	KickMembers: 1n << 1n,
	BanMembers: 1n << 2n,
	Administrator: 1n << 3n,
	ManageChannels: 1n << 4n,
	ManageGuild: 1n << 5n,
	AddReactions: 1n << 6n,
	ViewChannel: 1n << 10n,
	SendMessages: 1n << 11n,
	ManageMessages: 1n << 13n,
	ReadMessageHistory: 1n << 16n,
	Connect: 1n << 20n,
	Speak: 1n << 21n,
	MuteMembers: 1n << 22n,
	MoveMembers: 1n << 24n,
	ManageNicknames: 1n << 27n,
	ManageRoles: 1n << 28n,
	ManageWebhooks: 1n << 29n,
	ManageEmojisAndStickers: 1n << 30n,
	ModerateMembers: 1n << 40n,
	CreatePublicThreads: 1n << 35n,
	ManageEvents: 1n << 33n,
	// Split from ManageMessages; required to pin/unpin since 2026-02-23
	// (Discord change log 2025-11-24). ManageMessages alone no longer pins.
	PinMessages: 1n << 51n,
} as const;

export type DiscordPermissionName = keyof typeof DISCORD_PERMISSIONS;

export const DISCORD_PERMISSION_LABELS_JA: Record<DiscordPermissionName, string> = {
	CreateInstantInvite: '招待を作成',
	KickMembers: 'メンバーをキック',
	BanMembers: 'メンバーをBAN',
	Administrator: '管理者',
	ManageChannels: 'チャンネルの管理',
	ManageGuild: 'サーバーの管理',
	AddReactions: 'リアクションの追加',
	ViewChannel: 'チャンネルを見る',
	SendMessages: 'メッセージを送信',
	ManageMessages: 'メッセージの管理',
	ReadMessageHistory: 'メッセージ履歴を読む',
	Connect: '接続',
	Speak: '発言',
	MuteMembers: 'メンバーをミュート',
	MoveMembers: 'メンバーを移動',
	ManageNicknames: 'ニックネームの管理',
	ManageRoles: 'ロールの管理',
	ManageWebhooks: 'ウェブフックの管理',
	ManageEmojisAndStickers: '絵文字・スタンプの管理',
	ModerateMembers: 'メンバーをタイムアウト',
	CreatePublicThreads: '公開スレッドの作成',
	ManageEvents: 'イベントの管理',
	PinMessages: 'メッセージのピン留め',
};

/**
 * Fixed basic least-privilege invite permissions. There is no invite
 * preset selection: extra powers are granted later in Discord's role
 * settings when the user chooses to enable those actions.
 * Administrator is never included.
 */
export const DISCORD_BASIC_INVITE_PERMISSIONS = [
	'ViewChannel',
	'SendMessages',
	'ReadMessageHistory',
	'Connect',
	'Speak',
] as const satisfies ReadonlyArray<DiscordPermissionName>;

export function discordBasicInvitePermissions(): bigint {
	return DISCORD_BASIC_INVITE_PERMISSIONS.reduce(
		(sum, name) => sum | DISCORD_PERMISSIONS[name],
		0n,
	);
}

export interface DiscordCapability {
	readonly id: string;
	readonly labelJa: string;
	readonly klass: DiscordCapabilityClass;
	/** Primary permission the bot needs in that guild/channel, when bot-possible. */
	readonly permission?: DiscordPermissionName;
	/** Every permission required (all must be granted); defaults to [permission]. */
	readonly permissions?: ReadonlyArray<DiscordPermissionName>;
	/** Privileged gateway intent note, when relevant. */
	readonly intentJa?: string;
	readonly noteJa: string;
	readonly remedyJa: string;
}

/**
 * The honest matrix shown in docs/UI. Scope is the narrowed set the
 * user confirmed sufficient; anything outside stays classified here
 * rather than silently promised.
 */
export const DISCORD_CAPABILITY_MATRIX: ReadonlyArray<DiscordCapability> = [
	{id: 'enumerate', labelJa: 'チャンネル／メンバー／ロール／ボイス状態の一覧', klass: 'bot',
		intentJa: 'GuildMembers／MessageContentは段階フォールバックで要求し、Portalで承認された組み合わせだけ有効化される（状態のguildMembersEnabled／messageContentEnabledに表示）。未承認時はREST同期・本文空表示。GuildPresencesは要求しない。',
		noteJa: 'Botが参加したサーバーのみ。見えないチャンネルは出ない。',
		remedyJa: 'Botを招待し、対象チャンネルの表示権限を与える。'},
	{id: 'message-send', labelJa: 'メッセージ送信', klass: 'bot', permission: 'SendMessages', permissions: ['ViewChannel', 'SendMessages'],
		noteJa: 'Botとして投稿する。', remedyJa: '招待時に「メッセージを送信」を許可する。'},
	{id: 'message-edit', labelJa: 'メッセージ編集', klass: 'bot',
		noteJa: 'Bot自身のメッセージだけ編集できる。他人のメッセージは権限があっても編集できない。',
		remedyJa: '編集はBot自身のメッセージを選んでください。'},
	{id: 'message-delete', labelJa: 'メッセージ削除', klass: 'bot', permission: 'ManageMessages',
		noteJa: '自分のメッセージは権限なしで削除可。他人のものはメッセージ管理権限が必要。',
		remedyJa: 'Discord側でBotのロールに権限を足す。'},
	{id: 'message-pin', labelJa: 'ピン留め／解除', klass: 'bot', permission: 'PinMessages', permissions: ['ViewChannel', 'PinMessages'],
		noteJa: '2026-02-23以降、ピン留めは専用のピン留め権限（PIN_MESSAGES）が必要で、メッセージ管理権限だけでは不可。', remedyJa: 'Discord側でBotのロールに不足権限を足す。'},
	{id: 'message-react', labelJa: 'リアクション追加／解除', klass: 'bot', permission: 'AddReactions', permissions: ['ViewChannel', 'AddReactions', 'ReadMessageHistory'],
		noteJa: 'Botとしてリアクションする。既存リアクションの表示は履歴権限のみ。', remedyJa: 'Discord側でBotのロールに「リアクションの追加」を足す。'},
	{id: 'thread-create', labelJa: 'スレッド作成', klass: 'bot', permission: 'CreatePublicThreads', permissions: ['ViewChannel', 'SendMessages', 'CreatePublicThreads'],
		noteJa: 'メッセージから、またはチャンネルに作成。', remedyJa: '同上。'},
	{id: 'kick', labelJa: 'キック', klass: 'bot', permission: 'KickMembers',
		noteJa: 'Botの最上位ロールより下のメンバーのみ。サーバー所有者は不可。',
		remedyJa: 'Botのロールを対象より上に置く。'},
	{id: 'ban', labelJa: 'BAN', klass: 'bot', permission: 'BanMembers',
		noteJa: '同上。理由は監査ログに残る。', remedyJa: '同上。'},
	{id: 'timeout', labelJa: 'タイムアウト', klass: 'bot', permission: 'ModerateMembers',
		noteJa: '最大28日。解除も可。', remedyJa: '同上。'},
	{id: 'role-assign', labelJa: 'ロール付与／剥奪', klass: 'bot', permission: 'ManageRoles',
		noteJa: 'Botの最上位ロールより下のロール・メンバーのみ。', remedyJa: 'Botのロール位置を上げる。'},
	{id: 'channel-manage', labelJa: 'チャンネル作成／編集／削除・低速モード', klass: 'bot', permission: 'ManageChannels',
		noteJa: 'サーバー単位の権限表示。チャンネル毎の権限上書きは実行時に再確認し、不足時は理由を返す。', remedyJa: 'Discord側でBotのロールに権限を足す。'},
	{id: 'invite-create', labelJa: 'チャンネル招待リンク作成', klass: 'bot', permission: 'CreateInstantInvite', permissions: ['ViewChannel', 'CreateInstantInvite'],
		noteJa: '有効期限・使用回数を指定できる。', remedyJa: '同上。'},
	{id: 'emoji-list', labelJa: '絵文字一覧', klass: 'bot',
		noteJa: '一覧は権限不要。追加／削除は絵文字管理権限が必要（本アプリは一覧のみ）。',
		remedyJa: '—'},
	{id: 'event-list', labelJa: 'イベント一覧', klass: 'bot',
		noteJa: '一覧表示のみ。作成／編集はイベント管理権限が必要（本アプリは一覧のみ）。',
		remedyJa: '—'},
	{id: 'webhook-manage', labelJa: 'ウェブフック一覧／作成／削除', klass: 'bot', permission: 'ManageWebhooks',
		noteJa: '作成したURLは秘密情報として扱い、画面表示のみで保存しない。',
		remedyJa: 'Discord側でBotのロールに権限を足す。'},
	{id: 'voice-join-send', labelJa: 'ボイス参加＋音声送信（DAVE）', klass: 'bot', permission: 'Connect', permissions: ['ViewChannel', 'Connect', 'Speak'],
		noteJa: '発言権限も必要。明示操作でのみ参加・送信。', remedyJa: '接続・発言を許可する。'},
	{id: 'voice-receive', labelJa: 'ボイス受信（発言検知・受信量）', klass: 'bot', permission: 'Connect', permissions: ['ViewChannel', 'Connect'],
		noteJa: '公式ボイスゲートウェイ経由で受信する。本アプリでは発言者と受信量の表示までで、再生経路へは流さない。',
		remedyJa: '接続を許可する。'},
	{id: 'member-move', labelJa: 'メンバー移動／切断', klass: 'bot', permission: 'MoveMembers',
		noteJa: 'ボイス参加中のメンバーのみ。', remedyJa: 'Discord側でBotのロールにメンバー移動権限を足す。'},
	{id: 'server-mute', labelJa: 'サーバーミュート／解除', klass: 'bot', permission: 'MuteMembers',
		noteJa: 'ボイス参加中のメンバーのみ。', remedyJa: '同上。'},
	{id: 'dm-same-server', labelJa: '1:1 DM（Bot→同じサーバーのユーザー）', klass: 'bot',
		noteJa: '専用サーバーは不要。Botとして送るため相手にはBotからのDMとして届く。相手がDMを閉じていると届かない。',
		remedyJa: '相手と共通サーバーにBotがいること。ユーザーID手入力でも共通サーバー所属を確認してから送る。'},
	{id: 'user-guild-list', labelJa: '自分のサーバー一覧（未参加含む）', klass: 'oauth2',
		noteJa: 'ユーザーOAuth2のguildsスコープで取得でき、Bot参加済み表示＋未参加への招待リンクに使える。本アプリは未実装（クライアントシークレットとリダイレクト登録が必要なため）。',
		remedyJa: '当面はBot参加済みサーバー一覧＋招待URLで代替する。'},
	{id: 'friend-list', labelJa: 'フレンド一覧', klass: 'approval',
		noteJa: 'relationships.readはSocial SDKでDiscordの承認と規約同意が必要。承認なしでは公式経路で取得できない。',
		remedyJa: '代替: 同じサーバーのメンバー一覧＋ユーザーID手入力。フレンド一覧があるふりはしない。'},
	{id: 'group-dm', labelJa: 'グループDM参加／作成', klass: 'impossible',
		noteJa: 'BotはグループDMに参加できない。', remedyJa: '代替は用意しない（ユーザー決定）。1:1はBot DMのみ。'},
	{id: 'user-dm', labelJa: '自分のDMの読み書き', klass: 'impossible',
		noteJa: 'Botはアカウント所有者のDMを見られない（dm_channels.readはパートナー限定）。self-botは禁止で実装しない。',
		remedyJa: '代替: BotからのDM。'},
	{id: 'non-joined-server', labelJa: 'Bot未参加サーバーでの操作', klass: 'impossible',
		noteJa: 'Botがメンバーでないサーバーでは何もできない。', remedyJa: '招待URLからBotを追加する。'},
	{id: 'above-hierarchy', labelJa: 'Botより上位ロールへの操作', klass: 'impossible',
		noteJa: 'ロール階層より上・サーバー所有者にはキック／BAN／ロール操作できない。',
		remedyJa: 'Discord側でBotのロールを上げる。'},
];

/**
 * The one missing-permission sentence used on every surface
 * (capability matrix, context menus, history, voice, actions):
 * name the permission, then the same remedy. Prefixes name the
 * blocked feature; the permission claim itself never varies.
 */
export function discordMissingPermissionText(
	missing: ReadonlyArray<DiscordPermissionName>,
	prefix = '',
): string {
	const names = missing.map((name) => DISCORD_PERMISSION_LABELS_JA[name]).join('」「');
	return `${prefix}Botに権限「${names}」がありません。Discord側でBotのロール／チャンネルの権限上書きに権限を足してください。`;
}

export interface DiscordCapabilityState extends DiscordCapability {
	readonly available: boolean;
	readonly reasonJa: string;
}

/** Evaluate the matrix against the bot's granted permission names in one guild. */
export function evaluateDiscordCapabilities(
	granted: ReadonlyArray<string>,
): Array<DiscordCapabilityState> {
	const grantedSet = new Set(granted);
	const isAdmin = grantedSet.has('Administrator');
	return DISCORD_CAPABILITY_MATRIX.map((capability) => {
		if (capability.klass !== 'bot') {
			return {...capability, available: false, reasonJa: capability.noteJa};
		}
		const required = capability.permissions ?? (capability.permission != null ? [capability.permission] : []);
		const missing = isAdmin ? [] : required.filter((name) => !grantedSet.has(name));
		if (missing.length === 0) {
			return {...capability, available: true, reasonJa: capability.noteJa};
		}
		return {
			...capability,
			available: false,
			reasonJa: discordMissingPermissionText(missing),
		};
	});
}

/** Role-hierarchy guard: bot can act only strictly below its top role; owner immune. */
export function discordHierarchyAllows(input: {
	readonly botTopRolePosition: number;
	readonly targetTopRolePosition: number;
	readonly targetIsOwner: boolean;
	readonly targetIsBotSelf?: boolean;
}): {allowed: boolean; reasonJa: string} {
	if (input.targetIsBotSelf) return {allowed: false, reasonJa: 'Bot自身には操作できません。'};
	if (input.targetIsOwner) return {allowed: false, reasonJa: 'サーバー所有者には操作できません。'};
	if (input.targetTopRolePosition >= input.botTopRolePosition) {
		return {
			allowed: false,
			reasonJa: '対象のロールがBot以上です。Discord側でBotのロールを対象より上に置いてください。',
		};
	}
	return {allowed: true, reasonJa: ''};
}

export function isDiscordSnowflake(value: unknown): value is string {
	return typeof value === 'string' && /^\d{17,20}$/.test(value.trim());
}
