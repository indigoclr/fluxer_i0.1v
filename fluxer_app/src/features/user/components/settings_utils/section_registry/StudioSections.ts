// SPDX-License-Identifier: AGPL-3.0-or-later

import {isDesktop} from '@app/features/ui/utils/NativeUtils';
import {BUILTIN_PLUGIN_DISPLAY_NAMES} from '@fluxer/desktop_ipc/src/DesktopLabels';
import {isStudioSettingsSectionVisible} from '@app/features/voice/studio/StudioSendPolicy';
import type {SectionDefinition} from '@app/features/user/components/settings_utils/section_registry/SectionRegistryTypes';
import type {MessageDescriptor} from '@lingui/core';
import {msg} from '@lingui/core/macro';

// Studio settings live in the main settings modal as the スタジオ tab, which
// also hosts the standard audio/video sections (audio / video /
// in-call-behavior, registered in VoiceVideoSections). Every top-level
// studio section is registered here, in audio input-to-output then
// video source-to-output content order, so the original
// settings rules apply uniformly: sidebar sub-items, scroll-spy, settings
// search and section deep links all resolve through this registry instead
// of a parallel in-content navigation. Desktop-only: the tab talks to the
// main process through the `fluxerStudio` preload bridge. Discord settings
// themselves are aggregated in the Discord mode settings screen; the
// studio-discord section is only the entry link to it.
function studioSection(
	id: string,
	label: MessageDescriptor,
	description: MessageDescriptor,
	keywords: ReadonlyArray<string>,
): SectionDefinition {
	return {
		id,
		tabType: 'studio',
		label,
		description,
		keywords: ['スタジオ', 'studio', ...keywords],
		// Primary audience: search results stay in the studio tab instead of
		// being remapped to the advanced tab. Collapsibility is a display
		// choice made by the section component, not this flag.
		isAdvanced: false,
		audience: 'primary',
		// Gate display scope: unusable sections are not shown in
		// sidebar/search/deep links at all (not greyed out).
		isVisible: () => isDesktop() && isStudioSettingsSectionVisible(id),
		tags: ['voice', 'desktop'],
		addedAt: '2026-12-14',
	};
}

export const studioSections: ReadonlyArray<SectionDefinition> = [
	// One rendered section (StudioTab "ミキサー入力"): DAW/app input
	// choice lives in the mixer I/O; this section holds the
	// per-input channel-pair setting. Registering separate
	// audio-share/shared-inputs ids left sidebar/search entries with
	// no anchor to land on.
	studioSection(
		'studio-mixer-inputs',
		msg({message: 'ミキサー入力', comment: 'Studio settings section label.'}),
		msg({message: '入力毎のチャンネルペア・無音警告。', comment: 'Settings section description. One-line summary.'}),
		[
			'DAW',
			'オーディオ共有',
			'audio share',
			'ループバック',
			'loopback',
			'ASIO',
			'アプリ音声',
			'共有インプット',
			'shared input',
			'チャンネルペア',
			'channel pair',
			'IFループバック',
			'無音',
		],
	),
	studioSection(
		'studio-vst3',
		msg({message: 'プラグイン読み込み', comment: 'Studio settings section label.'}),
		msg({message: 'スキャン・認可・ブラックリスト。', comment: 'Settings section description. One-line summary.'}),
		['VST3', 'プラグイン', 'plugin', 'WaveShell', 'Waves', 'インサート', 'insert', 'EQ', 'コンプ', 'リミッター', 'ゲート', 'ゲイン', ...Object.values(BUILTIN_PLUGIN_DISPLAY_NAMES), 'ブラックリスト', 'オーソライズ', '常に手前'],
	),
	studioSection(
		'studio-mixer',
		msg({message: 'ミキサー', comment: 'Studio settings section label.'}),
		msg({message: '音声チェック上のミキサーで直接編集（通話ミキサーと同一状態）。', comment: 'Settings section description. One-line summary.'}),
		['ミキサー', 'mixer', 'フェーダー', 'パン', 'センド', 'send', 'ルーティング', 'プリアンプ', 'フリーズ', 'freeze', '初期化', 'メーター', 'ピークホールド'],
	),
	studioSection(
		'studio-tracks',
		msg({message: '出力（Master OUT）', comment: 'Studio settings section label.'}),
		msg({message: 'Master OUTの出力設定。', comment: 'Settings section description. One-line summary.'}),
		['出力', 'output', 'トラック', 'track', 'オーディオ共有', 'audio share', 'Master', 'Master OUT', 'Discord', 'レイテンシ補正', 'latency'],
	),
	studioSection(
		'studio-discord',
		msg({message: 'Discord', comment: 'Studio settings section label.'}),
		msg({message: 'Discord出力・設定への入口。', comment: 'Settings section description. One-line summary.'}),
		['Discord', 'Bot', 'トークン', 'token', '招待', '通知'],
	),
	studioSection(
		'studio-screen-share',
		msg({message: '画面共有', comment: 'Studio settings section label.'}),
		msg({message: '開始はピッカー。範囲はドラッグ枠指定、確定で開始。', comment: 'Settings section description. One-line summary.'}),
		['画面共有', 'screen share', 'キャプチャ', 'capture', '範囲', 'region', 'ドラッグ枠', 'ピッカー', 'カメラ'],
	),
	studioSection(
		'studio-low-spec',
		msg({message: '低スペック', comment: 'Studio settings section label.'}),
		msg({message: '品質ティア・自動降格。', comment: 'Settings section description. One-line summary.'}),
		['低スペック', 'low spec', '品質ティア', 'quality tier', '負荷', 'ティア固定', '演出オフ', '重い演出', '再検出', 'プリセット'],
	),
	// Bridge diagnostics are always visible (no gate): the
	// reconcile/probe/publish/gate/separation-proof counters
	// are the evidence needed exactly when a send path stalls,
	// including before any mixer surface is wired. Without
	// this registration + STUDIO_SECTION_ORDER entry the
	// rendered section had no sidebar item, no search hit and
	// no deep link, so it was undiscoverable in normal use.
	studioSection(
		'studio-bridge-diagnostics',
		msg({message: '音声ブリッジ診断', comment: 'Studio settings section label.'}),
		msg({message: 'reconcile滞留・probe・publish・gate開放証明・分離証明の実カウンタ（1秒更新）。', comment: 'Settings section description. One-line summary.'}),
		['診断', 'diagnostics', 'ブリッジ', 'bridge', 'reconcile', 'probe', 'publish', 'gate', '証明', '分離証明', '滞留', '期限満了', '世代破棄', '音声共有停止'],
	),
];
