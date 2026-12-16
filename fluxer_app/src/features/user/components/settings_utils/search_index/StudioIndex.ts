// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	BUILTIN_PLUGIN_DISPLAY_NAMES,
	STEREO_BUS_DISPLAY_NAME,
} from '@fluxer/desktop_ipc/src/DesktopLabels';
import NativePermission from '@app/features/permissions/system/state/NativePermission';
import {isDesktop} from '@app/features/ui/utils/NativeUtils';
import type {SearchableSettingDescriptor} from '@app/features/user/components/settings_utils/search_index/SearchIndexTypes';
import {isStudioSettingsSectionVisible} from '@app/features/voice/studio/StudioSendPolicy';

// Control-level search entries for the studio tab. Section-level
// entries come from the registry (StudioSections); these point at the
// same registered section ids so search lands on the real control.
// Discord settings themselves live in the Discord mode settings
// screen; studio-discord is only the entry link, and the labels say so.
function studioItem(
	id: string,
	sectionId: string,
	label: string,
	keywords: Array<string>,
	description: string,
	extraVisible?: () => boolean,
): SearchableSettingDescriptor {
	return {
		id,
		tabType: 'studio',
		sectionId,
		label,
		keywords,
		description,
		audience: 'primary',
		tags: ['voice', 'desktop'],
		// Search must not list a control whose section is not
		// displayed: the entry follows the same gate as the
		// section itself. Deleted functions have no search
		// entry or keywords here.
		isVisible: () => isDesktop() && isStudioSettingsSectionVisible(sectionId) && (extraVisible?.() ?? true),
	};
}

export const studioIndex: Array<SearchableSettingDescriptor> = [
	studioItem(
		'studio-mixer-reset',
		'studio-mixer',
		'ミキサー初期化',
		['初期化', 'リセット', 'reset', '既定値', 'フリーズ', 'バイパス'],
		'レベル・パン・ミュート・フリーズ・バイパスを既定へ。名前・色・順序・ルーティング・インサート保持。',
	),
	studioItem(
		'studio-vst3-scan',
		'studio-vst3',
		'プラグイン読み込み・スキャン',
		['VST3', 'プラグイン', 'plugin', 'スキャン', 'scan', 'WaveShell', 'Waves', 'ブラックリスト'],
		'スキャン・認可・ブラックリスト。',
	),
	studioItem(
		'studio-chain-bypass',
		'studio-mixer',
		'インサートチェーン全体バイパス',
		['バイパス', 'bypass', ...Object.values(BUILTIN_PLUGIN_DISPLAY_NAMES), 'EQ', 'コンプ', 'リミッター', 'ゲート'],
		'固定トラックのインサートチェーン全体バイパス。',
	),
	studioItem(
		'studio-discord-token',
		'studio-discord',
		'Discord Botトークン・接続テスト・切断',
		['Discord', 'Bot', 'トークン', 'token', '接続テスト', '切断', 'ログイン'],
		'Discordモード設定への入口。設定はDiscordモード側が正。',
	),
	studioItem(
		'studio-discord-bot-invite',
		'studio-discord',
		'Discord Bot招待URL',
		['Discord', 'Bot招待', '招待URL', 'invite'],
		'Botをサーバーへ追加するURL。Discordモード設定への入口。',
	),
	studioItem(
		'studio-discord-notifications-auto-login',
		'studio-discord',
		'Discord通知・自動ログイン',
		['Discord', '通知', '自動ログイン', 'auto login', 'メンション', '常時受信'],
		'通知と起動時自動ログインは同じ設定。Discordモード設定への入口。',
	),
	studioItem(
		'studio-low-spec-preset',
		'studio-low-spec',
		'低スペックプリセット・品質ティア',
		['低スペック', 'low spec', '品質ティア', 'quality tier', '自動降格'],
		'品質ティア・自動降格。',
	),
	studioItem(
		'studio-channel-pair',
		'studio-mixer-inputs',
		'チャンネルペア開始番号',
		['チャンネルペア', 'channel pair', 'IFループバック', 'ASIO', '入力'],
		'ミキサー入力毎のIFループバック開始チャンネル。入力選択はミキサーI/O。',
	),
	studioItem(
		'studio-plugin-editor-always-on-top',
		'studio-vst3',
		'プラグインポップアップを常に手前に表示',
		['常に手前', 'always on top', 'ポップアップ', 'エディタ', 'プラグイン'],
		'プラグインエディタの前面表示。位置はスロット毎に保存。',
	),
	studioItem(
		'studio-blacklist-clear',
		'studio-vst3',
		'ブラックリストを解除',
		['ブラックリスト', 'blacklist', '解除', 'クラッシュ', 'プラグイン'],
		'確認済みクラッシュで登録されたプラグインの解除。',
	),
	studioItem(
		'studio-mixer-open',
		'studio-mixer',
		'ミキサーを開く',
		['ミキサー', 'mixer', 'ストリップ', 'フェーダー', 'センド', 'ルーティング', 'メーター', 'ピークホールド'],
		'音声チェック上のミキサーで直接編集（通話ミキサーと同一状態）。',
	),
	studioItem(
		'studio-latency-compensation',
		'studio-tracks',
		'レイテンシ補正 ms',
		['レイテンシ補正', 'latency', '補正', 'ms', 'ズレ'],
		`追加入力を遅らせて固定チェーンと揃える補正（${STEREO_BUS_DISPLAY_NAME}経路の時間差は表示のみ）。`,
	),
	studioItem(
		'studio-screen-share-region',
		'studio-screen-share',
		'画面共有ピッカー・範囲指定',
		['画面共有', 'screen share', '範囲', 'region', 'ドラッグ枠', 'ピッカー'],
		'開始はピッカー、範囲はドラッグ枠で指定。',
		// Wayland: drag-region cannot start (portal owns source
		// selection); do not offer it in search either.
		() => !NativePermission.isLinuxWaylandDesktop,
	),
	studioItem(
		'studio-bridge-diagnostics',
		'studio-bridge-diagnostics',
		'音声ブリッジ診断',
		['診断', 'diagnostics', 'ブリッジ', 'bridge', 'reconcile', 'probe', 'publish', 'gate', '証明', '分離証明', '滞留', '期限満了', '世代破棄'],
		'reconcile滞留・probe・publish・gate開放証明・分離証明の実カウンタ（1秒更新）。',
	),
	studioItem(
		'studio-quality-lock-heavy',
		'studio-low-spec',
		'ティア固定・重い演出オフ',
		['ティア固定', '自動降格', '演出オフ', '重い演出', 'heavy effects', '品質ティア'],
		'手動ロックと演出オフは維持される設定。',
	),
];
