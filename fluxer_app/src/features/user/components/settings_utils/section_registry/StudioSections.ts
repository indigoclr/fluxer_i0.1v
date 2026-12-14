// SPDX-License-Identifier: AGPL-3.0-or-later

import {isDesktop} from '@app/features/ui/utils/NativeUtils';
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
		isVisible: isDesktop,
		tags: ['voice', 'desktop'],
		addedAt: '2026-12-14',
	};
}

export const studioSections: ReadonlyArray<SectionDefinition> = [
	studioSection(
		'studio-audio-share',
		msg({message: 'DAW・アプリ入力', comment: 'Studio settings section label.'}),
		msg({message: 'DAW・アプリ音声の入力。', comment: 'Settings section description. One-line summary.'}),
		['DAW', 'オーディオ共有', 'audio share', 'ループバック', 'loopback', 'ASIO', 'アプリ音声'],
	),
	studioSection(
		'studio-shared-inputs',
		msg({message: '共有インプット', comment: 'Studio settings section label.'}),
		msg({message: '入力毎の形式・無音・DAWペア。', comment: 'Settings section description. One-line summary.'}),
		['共有インプット', 'shared input', 'チャンネルペア', 'レイテンシ', '無音'],
	),
	studioSection(
		'studio-vst3',
		msg({message: 'プラグイン読み込み', comment: 'Studio settings section label.'}),
		msg({message: 'スキャン・認可・ブラックリスト。', comment: 'Settings section description. One-line summary.'}),
		['VST3', 'プラグイン', 'plugin', 'WaveShell', 'Waves', 'インサート', 'insert', 'EQ', 'ゲート', 'gate'],
	),
	studioSection(
		'studio-mixer',
		msg({message: 'ミキサー', comment: 'Studio settings section label.'}),
		msg({message: '通話ミキサーと共通設定。', comment: 'Settings section description. One-line summary.'}),
		['ミキサー', 'mixer', 'フェーダー', 'パン', 'センド', 'send', 'ルーティング', 'プリアンプ'],
	),
	studioSection(
		'studio-routing',
		msg({message: 'ルーティング', comment: 'Studio settings section label.'}),
		msg({message: '入力×出力の俯瞰。バス音量はミキサー。', comment: 'Settings section description. One-line summary.'}),
		['ルーティング', 'routing', 'マトリクス', 'matrix', 'バス', 'bus'],
	),
	studioSection(
		'studio-quality',
		msg({message: '音声出力', comment: 'Studio settings section label.'}),
		msg({message: '音声ビットレート。', comment: 'Settings section description. One-line summary.'}),
		['音声出力', 'audio output', 'ビットレート', 'bitrate', 'シーン画質'],
	),
	studioSection(
		'studio-tracks',
		msg({message: '出力・トラック割当', comment: 'Studio settings section label.'}),
		msg({message: '共有先・トラック・送信。', comment: 'Settings section description. One-line summary.'}),
		['出力', 'output', 'トラック', 'track', 'オーディオ共有', 'audio share', '共有先', 'ステレオ確認', 'stereo'],
	),
	studioSection(
		'studio-discord',
		msg({message: 'Discord', comment: 'Studio settings section label.'}),
		msg({message: 'Discord出力・設定への入口。', comment: 'Settings section description. One-line summary.'}),
		['Discord', 'Bot', 'トークン', 'token', '招待', '通知'],
	),
	studioSection(
		'studio-test',
		msg({message: 'テスト', comment: 'Studio settings section label.'}),
		msg({message: 'セルフ／ステレオ確認。', comment: 'Settings section description. One-line summary.'}),
		['テスト', 'test', 'セルフテスト', 'self test', 'ステレオ', 'トーン'],
	),
	studioSection(
		'studio-screen-share',
		msg({message: '画面共有', comment: 'Studio settings section label.'}),
		msg({message: '開始はピッカー。範囲・シーン。', comment: 'Settings section description. One-line summary.'}),
		['画面共有', 'screen share', 'キャプチャ', 'capture', '範囲', 'region', 'カメラ'],
	),
	studioSection(
		'studio-scene',
		msg({message: 'シーン', comment: 'Studio settings section label.'}),
		msg({message: 'シーン編集とソース配置。', comment: 'Settings section description. One-line summary.'}),
		['シーン', 'scene', 'ソース', 'source', '通話テスト', '配信'],
	),
	studioSection(
		'studio-low-spec',
		msg({message: '低スペック', comment: 'Studio settings section label.'}),
		msg({message: '品質ティア・自動降格。', comment: 'Settings section description. One-line summary.'}),
		['低スペック', 'low spec', '品質ティア', 'quality tier', '負荷'],
	),
];
