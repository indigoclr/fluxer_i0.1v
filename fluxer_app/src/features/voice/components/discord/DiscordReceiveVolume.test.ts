// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import {
	discordReceiveVolumeFor,
	normalizeDiscordReceiveVolume,
	parseDiscordReceiveVolumes,
	serializeDiscordReceiveVolumes,
	setDiscordReceiveVolume,
} from './DiscordReceiveVolume';

const USER = '123456789012345678';

describe('Discord per-user receive volume', () => {
	it('defaults to 100% and clamps to 0-200%', () => {
		expect(normalizeDiscordReceiveVolume(undefined)).toBe(100);
		expect(normalizeDiscordReceiveVolume(Number.NaN)).toBe(100);
		expect(normalizeDiscordReceiveVolume(-10)).toBe(0);
		expect(normalizeDiscordReceiveVolume(250)).toBe(200);
		expect(normalizeDiscordReceiveVolume(149.6)).toBe(150);
		expect(discordReceiveVolumeFor({}, USER)).toBe(100);
	});

	it('setting default removes the entry; input is not mutated', () => {
		const before = {[USER]: 50};
		const after = setDiscordReceiveVolume(before, USER, 100);
		expect(after).toEqual({});
		expect(before).toEqual({[USER]: 50});
		expect(setDiscordReceiveVolume({}, USER, 0)).toEqual({[USER]: 0});
	});

	it('persisted map round-trips and drops invalid entries', () => {
		const volumes = {[USER]: 175};
		expect(parseDiscordReceiveVolumes(serializeDiscordReceiveVolumes(volumes))).toEqual(volumes);
		expect(parseDiscordReceiveVolumes(null)).toEqual({});
		expect(parseDiscordReceiveVolumes('not json')).toEqual({});
		expect(parseDiscordReceiveVolumes('[]')).toEqual({});
		expect(parseDiscordReceiveVolumes(JSON.stringify({
			[USER]: 999, bad: 10, '234567890123456789': 'loud', '345678901234567890': 100,
		}))).toEqual({[USER]: 200});
	});
});
