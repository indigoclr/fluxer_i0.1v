// SPDX-License-Identifier: AGPL-3.0-or-later

import {isDesktop} from '@app/features/ui/utils/NativeUtils';
import type {SectionDefinition} from '@app/features/user/components/settings_utils/section_registry/SectionRegistryTypes';
import type {MessageDescriptor} from '@lingui/core';
import {msg} from '@lingui/core/macro';

// Studio settings live in the main settings modal as the スタジオ tab, which
// also hosts the standard audio/video sections (audio / video /
// in-call-behavior, registered in VoiceVideoSections). Every top-level
// studio section is registered here, in content order, so the original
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
		'studio-discord',
		msg({message: 'Discord', comment: 'Studio settings section label.'}),
		msg({message: 'Discordモードの設定画面への入口。トークン・招待・通知はそちらに集約。', comment: 'Settings section description. One-line summary.'}),
		['Discord', 'Bot', 'トークン', 'token', '招待', '通知'],
	),
	studioSection(
		'studio-audio-share',
		msg({message: 'DAW出力・オーディオ共有', comment: 'Studio settings section label.'}),
		msg({message: 'DAW出力・アプリ音声・出力ループバックを入力として取り込み、共有する。', comment: 'Settings section description. One-line summary.'}),
		['DAW', 'オーディオ共有', 'audio share', 'ループバック', 'loopback', 'ASIO', 'アプリ音声'],
	),
	studioSection(
		'studio-screen-share',
		msg({message: '画面共有', comment: 'Studio settings section label.'}),
		msg({message: '開始は画面共有ピッカーへ一本化。ここでは範囲とオーディオ共有先を設定。', comment: 'Settings section description. One-line summary.'}),
		['画面共有', 'screen share', 'キャプチャ', 'capture', '範囲', 'region', 'カメラ'],
	),
	studioSection(
		'studio-mixer',
		msg({message: 'ミキサー', comment: 'Studio settings section label.'}),
		msg({message: '通話画面下部ミキサーと同一プロファイルのストリップ・センド・ルーティング設定。', comment: 'Settings section description. One-line summary.'}),
		['ミキサー', 'mixer', 'フェーダー', 'パン', 'センド', 'send', 'ルーティング', 'プリアンプ'],
	),
	studioSection(
		'studio-vst3',
		msg({message: 'プラグイン読み込み', comment: 'Studio settings section label.'}),
		msg({message: 'VST3・WaveShellのスキャン、内蔵インサート、ブラックリストと認可状態。', comment: 'Settings section description. One-line summary.'}),
		['VST3', 'プラグイン', 'plugin', 'WaveShell', 'Waves', 'インサート', 'insert', 'EQ', 'ゲート', 'gate'],
	),
	studioSection(
		'studio-routing',
		msg({message: 'ルーティング', comment: 'Studio settings section label.'}),
		msg({message: '入力×出力のマトリクス俯瞰。バス音量はミキサーが正。', comment: 'Settings section description. One-line summary.'}),
		['ルーティング', 'routing', 'マトリクス', 'matrix', 'バス', 'bus'],
	),
	studioSection(
		'studio-shared-inputs',
		msg({message: '共有インプット', comment: 'Studio settings section label.'}),
		msg({message: '入力毎のモノ/ステレオとデバイス再スキャン。', comment: 'Settings section description. One-line summary.'}),
		['共有インプット', 'shared input', 'チャンネルペア', 'レイテンシ', '無音'],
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
		msg({message: '品質ティアと自動降格、低スペック時の負荷設定。', comment: 'Settings section description. One-line summary.'}),
		['低スペック', 'low spec', '品質ティア', 'quality tier', '負荷'],
	),
	studioSection(
		'studio-quality',
		msg({message: 'シーン画質', comment: 'Studio settings section label.'}),
		msg({message: 'シーン合成の上限は品質ティアが正。通常共有画質はビデオ設定。音声ビットレートのみここ。', comment: 'Settings section description. One-line summary.'}),
		['画質', 'quality', 'ビットレート', 'bitrate', 'fps', '解像度'],
	),
	studioSection(
		'studio-tracks',
		msg({message: 'トラック割当', comment: 'Studio settings section label.'}),
		msg({message: '個別トラック上限、別トラック送信、無音警告と電源管理。', comment: 'Settings section description. One-line summary.'}),
		['トラック', 'track', 'ステレオ確認', 'stereo'],
	),
	studioSection(
		'studio-test',
		msg({message: 'テスト', comment: 'Studio settings section label.'}),
		msg({message: 'セルフテストと左右トーン／ステレオ確認テスト。', comment: 'Settings section description. One-line summary.'}),
		['テスト', 'test', 'セルフテスト', 'self test', 'ステレオ', 'トーン'],
	),
];
