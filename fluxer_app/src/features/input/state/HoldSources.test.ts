// SPDX-License-Identifier: AGPL-3.0-or-later
import {afterEach, describe, expect, it, vi} from 'vitest';
import {HoldSources} from './HoldSources';

describe('HoldSources reload release', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it('release of an unseen press (held across reload) closes the gate', () => {
		vi.useFakeTimers();
		const sources = new HoldSources(() => 0);
		const onReleased = vi.fn();
		sources.release('voice_push_to_talk', 'global:ptt', onReleased);
		vi.advanceTimersByTime(0);
		expect(onReleased).toHaveBeenCalledTimes(1);
	});

	it('unseen release does not close while a tracked source is held', () => {
		vi.useFakeTimers();
		const sources = new HoldSources(() => 0);
		expect(sources.press('voice_push_to_talk', 'local:ptt')).toBe(true);
		const onReleased = vi.fn();
		sources.release('voice_push_to_talk', 'global:ptt', onReleased);
		vi.advanceTimersByTime(0);
		expect(onReleased).not.toHaveBeenCalled();
		sources.release('voice_push_to_talk', 'local:ptt', onReleased);
		vi.advanceTimersByTime(0);
		expect(onReleased).toHaveBeenCalledTimes(1);
	});

	it('push-to-mute unseen release also lands', () => {
		const sources = new HoldSources(() => 0);
		const onReleased = vi.fn();
		sources.release('voice_push_to_mute', 'global:ptm', onReleased);
		expect(onReleased).toHaveBeenCalledTimes(1);
	});
});
