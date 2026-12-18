// SPDX-License-Identifier: AGPL-3.0-or-later

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({
	get: vi.fn(),
}));

vi.mock('@app/features/app/state/RuntimeConfig', () => ({
	default: {
		customBadgesVersion: '1',
		guildBadges: [],
		revalidateDiscovery: vi.fn(async () => undefined),
	},
}));

vi.mock('@app/features/platform/transport/RestTransport', () => ({
	http: {get: mocks.get},
}));

import GuildBadgeDefinitions from './GuildBadgeDefinitions';

describe('GuildBadgeDefinitions retain disposal', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.clearAllMocks();
		mocks.get.mockResolvedValue({ok: false, body: null});
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('disposing one retain twice does not release another retainer', async () => {
		const releaseA = GuildBadgeDefinitions.retain(['123']);
		const releaseB = GuildBadgeDefinitions.retain(['123']);
		releaseA();
		releaseA();
		// First lookup fails and defers a retry; the retry is
		// armed only for ids still retained (releaseB's).
		await vi.advanceTimersByTimeAsync(50);
		expect(mocks.get).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(30_000 + 150);
		expect(mocks.get).toHaveBeenCalledTimes(2);
		releaseB();
	});
});
