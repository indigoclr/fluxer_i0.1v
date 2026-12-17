// SPDX-License-Identifier: AGPL-3.0-or-later

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import StreamAudioPrefs, {STREAM_AUDIO_PREFS_MAX_ENTRIES} from './StreamAudioPrefs';

describe('StreamAudioPrefs bounds', () => {
	beforeEach(() => {
		vi.stubGlobal('window', {
			setInterval: () => 1,
			clearInterval: () => undefined,
		});
		StreamAudioPrefs.entries = {};
	});
	afterEach(() => {
		StreamAudioPrefs.entries = {};
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	// 600 synchronous setters, each spreading/sorting the
	// 512-entry map once over cap: bounded work, but the
	// default 5 s test timeout flakes under CPU load.
	it('caps entries, evicting least recently accessed first', () => {
		for (let i = 0; i < STREAM_AUDIO_PREFS_MAX_ENTRIES + 88; i++) {
			StreamAudioPrefs.setVolume(`stream-${i}`, 50);
		}
		const keys = Object.keys(StreamAudioPrefs.entries);
		expect(keys.length).toBeLessThanOrEqual(STREAM_AUDIO_PREFS_MAX_ENTRIES);
		expect(StreamAudioPrefs.hasEntry('stream-0')).toBe(false);
		expect(
			StreamAudioPrefs.hasEntry(`stream-${STREAM_AUDIO_PREFS_MAX_ENTRIES + 87}`),
		).toBe(true);
	}, 30_000);

	it('a throwing listener does not block later listeners or the setter', () => {
		const after = vi.fn();
		const disposeThrow = StreamAudioPrefs.subscribe(() => {
			throw new Error('listener boom');
		});
		const disposeAfter = StreamAudioPrefs.subscribe(after);
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
		try {
			expect(() => StreamAudioPrefs.setVolume('stream-x', 40)).not.toThrow();
		} finally {
			errorSpy.mockRestore();
			disposeThrow();
			disposeAfter();
		}
		expect(after).toHaveBeenCalled();
		expect(StreamAudioPrefs.getVolume('stream-x')).toBe(40);
	});
});
