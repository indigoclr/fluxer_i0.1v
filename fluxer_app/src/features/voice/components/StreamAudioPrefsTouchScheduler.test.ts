// SPDX-License-Identifier: AGPL-3.0-or-later

import {afterEach, describe, expect, it, vi} from 'vitest';
import StreamAudioPrefs from '@app/features/voice/state/StreamAudioPrefs';
import {registerStreamAudioPrefsTouch} from './StreamAudioPrefsTouchScheduler';

describe('registerStreamAudioPrefsTouch', () => {
	afterEach(() => {
		StreamAudioPrefs.entries = {};
		vi.unstubAllGlobals();
	});

	it('a throwing first touch rolls the registration back', () => {
		StreamAudioPrefs.entries = {
			'stream-a': {volume: 50, muted: false, lastAccessed: 0},
		};
		let failInterval = true;
		const clearInterval = vi.fn();
		vi.stubGlobal('window', {
			setInterval: () => {
				if (failInterval) throw new Error('interval denied');
				return 7;
			},
			clearInterval,
		});
		expect(() => registerStreamAudioPrefsTouch('stream-a')).toThrow();
		// No leaked ref: a retry registers cleanly and its
		// dispose stops the sweep interval.
		failInterval = false;
		StreamAudioPrefs.entries['stream-a'].lastAccessed = Date.now();
		const dispose = registerStreamAudioPrefsTouch('stream-a');
		dispose();
		expect(clearInterval).toHaveBeenCalledWith(7);
	});
});
