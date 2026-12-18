// SPDX-License-Identifier: AGPL-3.0-or-later
import {beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({
	playSound: vi.fn(),
	stopSound: vi.fn(),
	stopAllSounds: vi.fn(),
}));

vi.mock('@app/features/notification/utils/SoundUtils', () => ({
	BASE_SOUND_VOLUME: 0.4,
	SoundType: {
		Deaf: 'deaf',
		Undeaf: 'undeaf',
		Mute: 'mute',
		Unmute: 'unmute',
		Message: 'message',
		DirectMessage: 'direct-message',
		SameChannelMessage: 'same-channel-message',
		IncomingRing: 'incoming-ring',
		UserJoin: 'user-join',
		UserLeave: 'user-leave',
		UserMove: 'user-move',
		ViewerJoin: 'viewer-join',
		ViewerLeave: 'viewer-leave',
		VoiceDisconnect: 'voice-disconnect',
		CameraOn: 'camera-on',
		CameraOff: 'camera-off',
		ScreenShareStart: 'screen-share-start',
		ScreenShareStop: 'screen-share-stop',
	},
	playSound: mocks.playSound,
	stopSound: mocks.stopSound,
	stopAllSounds: mocks.stopAllSounds,
}));
vi.mock('@app/features/streamer_mode/state/StreamerMode', () => ({
	default: {shouldDisableSounds: false},
}));
vi.mock('@app/features/platform/utils/StoreInitialization', () => ({
	initializeStore: vi.fn(),
}));
vi.mock('@app/features/user/state/SyncedField', () => ({
	makeSyncedField: vi.fn(async () => undefined),
}));
vi.mock('@fluxer/schema/src/gen/fluxer/user/preferences/v1/pickers_pb', () => ({
	SoundSettingsSchema: {},
}));

import {SoundType} from '@app/features/notification/utils/SoundUtils';
import Sound from './Sound';

interface Deferred<T> {
	readonly promise: Promise<T>;
	resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return {promise, resolve};
}

async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe('Sound loop attempt ownership', () => {
	beforeEach(() => {
		Sound.stopAllSounds();
		vi.clearAllMocks();
		mocks.playSound.mockReturnValue(new Promise(() => undefined));
	});

	it('a stopped attempt settling late does not unmark or stop the newer attempt', async () => {
		const first = deferred<never>();
		const second = deferred<never>();
		mocks.playSound.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

		Sound.playSound(SoundType.IncomingRing, true);
		Sound.stopSound(SoundType.IncomingRing);
		Sound.playSound(SoundType.IncomingRing, true);
		expect(mocks.playSound).toHaveBeenCalledTimes(2);
		const stopsAfterPublicStop = mocks.stopSound.mock.calls.length;

		// The abandoned first attempt now reports success. It owns
		// neither the in-flight marker nor the audible loop: the
		// newer attempt is still in flight, so another play starts
		// nothing, and the util stop is not called against it.
		first.resolve({} as never);
		await flushMicrotasks();
		Sound.playSound(SoundType.IncomingRing, true);
		expect(mocks.playSound).toHaveBeenCalledTimes(2);
		expect(mocks.stopSound.mock.calls.length).toBe(stopsAfterPublicStop);
		expect(Sound.isPlayingSound(SoundType.IncomingRing)).toBe(false);

		second.resolve({} as never);
		await flushMicrotasks();
		expect(Sound.isPlayingSound(SoundType.IncomingRing)).toBe(true);
		expect(mocks.stopSound.mock.calls.length).toBe(stopsAfterPublicStop);
	});

	it('stopAllSounds does not recycle a loop token onto a later attempt', async () => {
		const first = deferred<never>();
		const second = deferred<never>();
		mocks.playSound.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

		Sound.playSound(SoundType.IncomingRing, true);
		Sound.stopAllSounds();
		Sound.playSound(SoundType.IncomingRing, true);

		// If the token counter restarted, the abandoned attempt
		// would look current and mark the sound playing before
		// the live attempt settles.
		first.resolve({} as never);
		await flushMicrotasks();
		expect(Sound.isPlayingSound(SoundType.IncomingRing)).toBe(false);

		second.resolve({} as never);
		await flushMicrotasks();
		expect(Sound.isPlayingSound(SoundType.IncomingRing)).toBe(true);
	});
});
