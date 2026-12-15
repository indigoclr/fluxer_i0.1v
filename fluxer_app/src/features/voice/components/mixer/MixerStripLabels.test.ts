// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {mixerMeterTapLabel, mixerTrackNameTitle} from './MixerStripLabels';

describe('mixer meter tooltip (real tap per strip)', () => {
	it('never claims a bus measurement on non-bus strips', () => {
		for (const kind of ['voice', 'input', 'master'] as const) {
			expect(mixerMeterTapLabel(kind)).not.toContain('バス計測');
		}
		expect(mixerMeterTapLabel('bus')).toContain('Bus1出力');
	});

	it('names the actual tap: post-chain+fader, bus output, post-gate Master OUT', () => {
		expect(mixerMeterTapLabel('voice')).toContain('プリアンプ・インサート後＋フェーダー');
		expect(mixerMeterTapLabel('input')).toContain('パン・ソロ未反映');
		expect(mixerMeterTapLabel('master')).toContain('Master OUT実測');
		expect(mixerMeterTapLabel('master')).toContain('ゲート後');
	});
});

describe('track name title (freeze discoverability)', () => {
	it('renameable + freezeable strip names both gestures', () => {
		const title = mixerTrackNameTitle('Mic', {renameable: true, freezeable: true});
		expect(title).toContain('ダブルクリック/F2で改名');
		expect(title).toContain('右クリックでインサートをフリーズ');
	});

	it('non-renameable Bus1 still advertises freeze, and frozen state flips the gesture', () => {
		expect(mixerTrackNameTitle('Bus1', {renameable: false, freezeable: true})).toBe(
			'Bus1（右クリックでインサートをフリーズ）',
		);
		expect(mixerTrackNameTitle('Bus1', {renameable: false, freezeable: true, frozen: true})).toContain(
			'フリーズ解除',
		);
	});

	it('Master (no rename, no freeze) is just the name', () => {
		expect(mixerTrackNameTitle('Master', {renameable: false, freezeable: false})).toBe('Master');
	});
});
