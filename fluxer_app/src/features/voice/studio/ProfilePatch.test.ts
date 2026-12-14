// SPDX-License-Identifier: AGPL-3.0-or-later

import {flushDeferredProfileSave, saveProfilePatch} from '@app/features/voice/studio/ProfilePatch';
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
