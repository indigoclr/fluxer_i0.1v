// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	AUDIO_SHARE_PROFILE_EVENT,
	PROFILE_SAVED_EVENT,
	flushDeferredProfileSave,
	patchTouchesAudioShare,
	saveProfilePatch,
	saveRetryDelayMs,
} from '@app/features/voice/studio/ProfilePatch';
import {describe, expect, it, vi} from 'vitest';

/**
 * Operation-delay: continuous drag edits defer only the disk
 * write in main; the drag-end flush commits them and surfaces the
 * original failure reason when the write fails.
 */

interface Profile {
	revision: number;
	gainDb: number;
}

describe('saveProfilePatch deferPersist', () => {
	it('marks continuous edits deferPersist and reports persisted=false', async () => {
		const updateProfile = vi.fn(async (payload: unknown) => {
			expect(payload).toMatchObject({deferPersist: true, baseRevision: 5});
			return {ok: true, profile: {revision: 5, gainDb: -3}, problems: [], revision: 5, persisted: false};
		});
		const api = {saveProfile: vi.fn(), updateProfile};
		const result = await saveProfilePatch<Profile>(api, {revision: 5, gainDb: 0}, {revision: 5, gainDb: -3}, {
			deferPersist: true,
		});
		expect(result?.persisted).toBe(false);
		expect(result?.revision).toBe(5);
	});

	it('discrete edits persist immediately (no deferPersist flag)', async () => {
		const updateProfile = vi.fn(async (payload: unknown) => {
			expect(payload).not.toHaveProperty('deferPersist');
			return {ok: true, profile: {revision: 6, gainDb: -3}, problems: [], revision: 6, persisted: true};
		});
		const api = {saveProfile: vi.fn(), updateProfile};
		const result = await saveProfilePatch<Profile>(api, {revision: 5, gainDb: 0}, {revision: 5, gainDb: -3});
		expect(result?.persisted).toBe(true);
		expect(result?.revision).toBe(6);
	});

	it('flush commits deferred edits and preserves the failure reason', async () => {
		const okApi = {
			saveProfile: vi.fn(),
			updateProfile: vi.fn(async (payload: unknown) => {
				expect(payload).toEqual({flush: true});
				return {ok: true, profile: {revision: 6, gainDb: -3}, problems: [], revision: 6, persisted: true};
			}),
		};
		const flushed = await flushDeferredProfileSave<Profile>(okApi, {revision: 5, gainDb: -3});
		expect(flushed?.ok).toBe(true);
		expect(flushed?.revision).toBe(6);

		const failApi = {
			saveProfile: vi.fn(),
			updateProfile: vi.fn(async () => ({
				ok: false,
				error: 'EPERM: operation not permitted, rename',
				profile: {revision: 5, gainDb: -3},
				problems: [],
				revision: 5,
				persisted: false,
			})),
		};
		const failed = await flushDeferredProfileSave<Profile>(failApi, {revision: 5, gainDb: -3});
		expect(failed?.ok).toBe(false);
		expect(failed?.error).toContain('EPERM');
		expect(failed?.persisted).toBe(false);
	});
});


describe('audio share cross-surface sync', () => {
	it('recognizes patches that touch the shared audio-share fields only', () => {
		expect(patchTouchesAudioShare({settings: {audioShareEnabled: true}})).toBe(true);
		expect(patchTouchesAudioShare({settings: {audioShareOutput: null}})).toBe(true);
		expect(patchTouchesAudioShare({settings: {masterGainDb: -3}})).toBe(false);
		expect(patchTouchesAudioShare(null)).toBe(false);
	});

	it('announces the confirmed profile so the mixer follows picker start/stop', async () => {
		const seen: Array<unknown> = [];
		const listener = (event: Event) => seen.push((event as CustomEvent).detail);
		// Node test environment has no window; the save path only
		// needs an EventTarget to announce on.
		const hadWindow = 'window' in globalThis;
		if (!hadWindow) {
			(globalThis as {window?: EventTarget}).window = new EventTarget();
		}
		window.addEventListener(AUDIO_SHARE_PROFILE_EVENT, listener);
		try {
			const api = {
				saveProfile: vi.fn(),
				updateProfile: vi.fn(async () => ({
					ok: true,
					profile: {revision: 7, settings: {audioShareEnabled: true}},
					problems: [],
					revision: 7,
				})),
			};
			await saveProfilePatch(
				api,
				{revision: 6, settings: {audioShareEnabled: false}},
				{revision: 6, settings: {audioShareEnabled: true}},
			);
		} finally {
			window.removeEventListener(AUDIO_SHARE_PROFILE_EVENT, listener);
			if (!hadWindow) delete (globalThis as {window?: EventTarget}).window;
		}
		expect(seen).toEqual([{profile: {revision: 7, settings: {audioShareEnabled: true}}}]);
	});
	it('announces every confirmed save with its source for cross-surface adoption', async () => {
		const seen: Array<unknown> = [];
		const listener = (event: Event) => seen.push((event as CustomEvent).detail);
		const hadWindow = 'window' in globalThis;
		if (!hadWindow) {
			(globalThis as {window?: EventTarget}).window = new EventTarget();
		}
		window.addEventListener(PROFILE_SAVED_EVENT, listener);
		try {
			const api = {
				saveProfile: vi.fn(),
				updateProfile: vi.fn(async () => ({
					ok: true,
					profile: {revision: 8, settings: {masterGainDb: -3}},
					problems: [],
					revision: 8,
				})),
			};
			await saveProfilePatch(
				api,
				{revision: 7, settings: {masterGainDb: 0}},
				{revision: 7, settings: {masterGainDb: -3}},
				{source: 'mixer'},
			);
		} finally {
			window.removeEventListener(PROFILE_SAVED_EVENT, listener);
			if (!hadWindow) delete (globalThis as {window?: EventTarget}).window;
		}
		expect(seen).toEqual([{profile: {revision: 8, settings: {masterGainDb: -3}}, source: 'mixer'}]);
	});
});

describe('saveRetryDelayMs', () => {
	it('doubles per attempt and caps at 30 s', () => {
		expect(saveRetryDelayMs(1)).toBe(1000);
		expect(saveRetryDelayMs(2)).toBe(2000);
		expect(saveRetryDelayMs(3)).toBe(4000);
		expect(saveRetryDelayMs(6)).toBe(30_000);
	});
});
