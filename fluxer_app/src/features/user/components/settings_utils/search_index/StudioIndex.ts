// SPDX-License-Identifier: AGPL-3.0-or-later

import {isDesktop} from '@app/features/ui/utils/NativeUtils';
import type {SearchableSettingDescriptor} from '@app/features/user/components/settings_utils/search_index/SearchIndexTypes';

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
		isVisible: isDesktop,
	};
}

export const studioIndex: Array<SearchableSettingDescriptor> = [
	studioItem(
		'studio-mixer-preset',
		'studio-mixer',
		'ミキサープリセット保存・読込',
		['プリセット', 'preset', 'ミキサー保存', 'VCA', 'フリーズ', 'freeze', 'バイパス', 'bypass'],
		'ストリップ・バス・ルーティング・マスター・VCA・フリーズ・バイパスを含む。',
	),
	studioItem(
		'studio-mixer-reset',
		'studio-mixer',
		'ミキサー初期化',
		['初期化', 'リセット', 'reset', '既定値', 'VCA', 'フリーズ', 'バイパス'],
		'レベル・パン・ミュート・VCA・フリーズ・バイパスを既定へ。名前・色・順序・ルーティング・インサート保持。',
	),
	studioItem(
		'studio-routing-matrix',
		'studio-routing',
		'ルーティングマトリクス',
		['ルーティング', 'routing', 'マトリクス', 'matrix', 'センド', 'send', '並行ルート', '循環', 'フィードバック'],
		'入力×出力の俯瞰。並行ルートとミュート状態を表示。',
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
		['バイパス', 'bypass', 'Dry', 'Wet', '内蔵プラグイン', 'EQ', 'コンプ', 'リミッター', 'ゲート'],
		'直接入力専用チェーンの全体バイパス。',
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
		['Discord', 'Bot招待', '招待URL', 'invite', '権限プリセット'],
		'Botをサーバーへ追加するURL。Discordモード設定への入口。',
	),
	studioItem(
		'studio-discord-notifications-auto-login',
		'studio-discord',
		'Discord通知・自動ログイン',
		['Discord', '通知', '自動ログイン', 'auto login', 'メンション', '常時受信'],
		'通知と起動時自動ログインは別設定。Discordモード設定への入口。',
	),
	studioItem(
		'studio-low-spec-preset',
		'studio-low-spec',
		'低スペックプリセット・品質ティア',
		['低スペック', 'low spec', '品質ティア', 'quality tier', '自動降格'],
		'品質ティア・自動降格。',
	),
];
