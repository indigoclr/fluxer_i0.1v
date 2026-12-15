// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Strip tooltip text that must match the real signal path.
 *
 * Meter taps (engine, studio-engine main loop):
 * - fixed / additional: source level measured after the
 *   input preamp + insert chain (pre-fader); the strip UI
 *   adds the fader gain and cuts it on mute. Pan, solo
 *   gating and the output destination are NOT in the
 *   displayed value, so it is not the exact contribution
 *   to Master OUT.
 * - Bus1: the bus node output level (post bus chain /
 *   fader / pan / mute), measured in the engine.
 * - Master: the post-gate Master OUT level (overall mute /
 *   PTT / send-blocked gate and final clamp included),
 *   i.e. exactly what is sent while a send is live.
 *
 * The old tooltip claimed every strip was a "bus
 * measurement, approximate", which was wrong for all four.
 */
export type MixerMeterKind = 'voice' | 'input' | 'bus' | 'master';

export function mixerMeterTapLabel(kind: MixerMeterKind): string {
	switch (kind) {
		case 'master':
			return 'Master OUT実測（ミュート/PTTゲート後）';
		case 'bus':
			return 'Bus1出力の実測';
		case 'voice':
		case 'input':
			return 'プリアンプ・インサート後＋フェーダー（ミュート反映、パン・ソロ未反映）';
	}
}

/**
 * Track-name title. Freeze is a right-click on the track
 * name (all displayed insert chains, one snapshot); that
 * gesture was previously undiscoverable — the title only
 * mentioned rename, and non-renameable strips (Bus1)
 * showed just the name. The title now names every gesture
 * the name actually accepts, including the frozen state.
 */
export function mixerTrackNameTitle(
	name: string,
	options: {readonly renameable: boolean; readonly freezeable: boolean; readonly frozen?: boolean},
): string {
	const gestures: Array<string> = [];
	if (options.renameable) gestures.push('ダブルクリック/F2で改名');
	if (options.freezeable) {
		gestures.push(
			options.frozen === true
				? '右クリックでインサートのフリーズ解除'
				: '右クリックでインサートをフリーズ',
		);
	}
	return gestures.length === 0 ? name : `${name}（${gestures.join('、')}）`;
}
