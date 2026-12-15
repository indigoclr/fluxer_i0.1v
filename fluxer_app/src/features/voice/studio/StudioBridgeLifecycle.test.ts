// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it, vi} from 'vitest';
import {
	getStudioVoiceSendState,
	isStandardVoiceSendActive,
	isStudioVoiceSendActive,
	notifyStudioRoomConnected,
	notifyStudioRoomDisconnected,
	studioBridgeKey,
	studioBridgeRetryDelayMs,
	withStudioBridgeTimeout,
} from './StudioBridgeLifecycle';

describe('studioBridgeKey (restart identity)', () => {
	const base = {
		audioShare: {
			enabled: true,
			destination: 'fluxer' as const,
			trackName: 'Share',
			outputName: 'IF Loopback',
			outputId: '{if-1}',
			outputGroup: 'capture',
			channelPairStart: 0,
		},
	};
	it('same shape keeps the same key (no mid-call restart)', () => {
		expect(studioBridgeKey(base)).toBe(studioBridgeKey(structuredClone(base)));
	});
	it('masterRouted is part of the key (fixing routing live republishes Master)', () => {
		expect(studioBridgeKey({...base, masterRouted: false})).not.toBe(studioBridgeKey(base));
		expect(studioBridgeKey({...base, masterRouted: true})).toBe(studioBridgeKey(base));
	});
	it('output identity and channel pair are part of the key', () => {
		const otherPair = structuredClone(base);
		otherPair.audioShare.channelPairStart = 2;
		expect(studioBridgeKey(otherPair)).not.toBe(studioBridgeKey(base));
		const otherDevice = structuredClone(base);
		otherDevice.audioShare.outputId = '{if-2}'; // same display name
		expect(studioBridgeKey(otherDevice)).not.toBe(studioBridgeKey(base));
		const otherGroup = structuredClone(base);
		otherGroup.audioShare.outputGroup = 'render-loopback';
		expect(studioBridgeKey(otherGroup)).not.toBe(studioBridgeKey(base));
	});
});

describe('bridge retry backoff', () => {
	it('backs off 1s/2s/4s/8s capped at 15s', () => {
		expect([0, 1, 2, 3, 4, 10].map(studioBridgeRetryDelayMs)).toEqual([
			1000, 2000, 4000, 8000, 15000, 15000,
		]);
	});
});

describe('bridge start/stop timeout', () => {
	it('rejects a hung operation and stops a late resolve', async () => {
		let lateStopped = false;
		let resolveLate: (value: {stop: () => Promise<void>}) => void = () => undefined;
		const hung = new Promise<{stop: () => Promise<void>}>((resolve) => {
			resolveLate = resolve;
		});
		await expect(
			withStudioBridgeTimeout(hung, 10, 'start', (late) => void late.stop()),
		).rejects.toThrow('timed out');
		resolveLate({
			stop: async () => {
				lateStopped = true;
			},
		});
		await Promise.resolve();
		await Promise.resolve();
		expect(lateStopped).toBe(true);
	});
});

describe('Gate 1 Master lifecycle', () => {
	it('is explicit no-send when the studio bridge is absent (no raw bypass)', () => {
		notifyStudioRoomConnected({} as never);
		expect(getStudioVoiceSendState()).toEqual({mode: 'unavailable', reason: 'bridge-unavailable'});
		expect(isStandardVoiceSendActive()).toBe(false);
		expect(isStudioVoiceSendActive()).toBe(false);
	});

	it('disconnect is idempotent and clears the send state', () => {
		notifyStudioRoomDisconnected();
		notifyStudioRoomDisconnected();
		expect(getStudioVoiceSendState().mode).toBe('inactive');
		expect(isStandardVoiceSendActive()).toBe(false);
	});
});

describe('batch A: hung initial getState', () => {
	it('times out into explicit unavailable no-send', async () => {
		vi.useFakeTimers();
		try {
			(globalThis as Record<string, unknown>).window = {
				fluxerStudioPcm: {
					getState: () => new Promise(() => undefined),
					onState: () => () => undefined,
				},
			};
			notifyStudioRoomConnected({} as never);
			await vi.advanceTimersByTimeAsync(5_000);
			expect(getStudioVoiceSendState()).toEqual({
				mode: 'unavailable',
				reason: 'bridge-state-timeout',
			});
			expect(isStandardVoiceSendActive()).toBe(false);
		} finally {
			notifyStudioRoomDisconnected();
			delete (globalThis as Record<string, unknown>).window;
			vi.useRealTimers();
		}
	});
});
