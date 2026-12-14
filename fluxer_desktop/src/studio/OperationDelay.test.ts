// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DeferredProfileSave} from '@electron/studio/DeferredProfileSave';
import {
	loadStudioProfile,
	profileContentsEqualSansRevision,
	profileRevisionFromContents,
	saveStudioProfile,
	studioProfilePath,
} from '@electron/studio/ProfileStore';
import {defaultStudioProfile, type StudioProfile} from '@electron/studio/Types';
import {
	emptyVst3ScanCache,
	storeVst3ScanCache,
	vst3CatalogDecision,
	type DiscoveredPlugin,
} from '@electron/studio/Vst3Host';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

/**
 * Operation-delay fixes: drag edits must not write+fsync the
 * profile per tick, the scan cache is authoritative until an
 * explicit rescan, and save failure reasons survive thinning.
 */

describe('DeferredProfileSave', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it('coalesces a continuous drag into one save after the quiet period', () => {
		const persisted: Array<number> = [];
		const saver = new DeferredProfileSave<number>({
			delayMs: 700,
			maxWaitMs: 30_000,
			persist: (value) => {
				persisted.push(value);
				return value;
			},
		});
		// Drag ticks every 80 ms for ~2 s: no save mid-drag.
		for (let tick = 0; tick < 25; tick += 1) {
			saver.schedule(tick);
			vi.advanceTimersByTime(80);
		}
		expect(persisted).toEqual([]);
		expect(saver.pending).toBe(24);
		// Drag end: one save with the final value.
		vi.advanceTimersByTime(700);
		expect(persisted).toEqual([24]);
		expect(saver.pending).toBeNull();
	});

	it('flush persists immediately and only once', () => {
		const persist = vi.fn((value: number) => value * 10);
		const saver = new DeferredProfileSave<number>({delayMs: 700, maxWaitMs: 30_000, persist});
		saver.schedule(3);
		expect(saver.flush()).toBe(30);
		expect(saver.flush()).toBeNull();
		vi.advanceTimersByTime(5000);
		expect(persist).toHaveBeenCalledTimes(1);
	});

	it('max wait bounds deferral during an unbroken edit stream', () => {
		const persisted: Array<number> = [];
		const saver = new DeferredProfileSave<number>({
			delayMs: 700,
			maxWaitMs: 2000,
			persist: (value) => {
				persisted.push(value);
				return value;
			},
		});
		for (let tick = 0; tick < 30; tick += 1) {
			saver.schedule(tick);
			vi.advanceTimersByTime(100);
		}
		expect(persisted.length).toBeGreaterThanOrEqual(1);
	});

	it('keeps pending profile and original error after a failed persist', () => {
		const failure = new Error('EPERM: operation not permitted, rename');
		let fail = true;
		const onError = vi.fn();
		const saver = new DeferredProfileSave<number>({
			delayMs: 700,
			maxWaitMs: 30_000,
			persist: (value) => {
				if (fail) throw failure;
				return value;
			},
			onError,
		});
		saver.schedule(7);
		vi.advanceTimersByTime(700);
		expect(onError).toHaveBeenCalledWith(failure);
		expect(saver.pending).toBe(7);
		expect(saver.lastError).toBe(failure);
		// Explicit flush surfaces the same original reason...
		expect(() => saver.flush()).toThrow(failure);
		expect(saver.pending).toBe(7);
		// ...and succeeds once the cause is gone.
		fail = false;
		expect(saver.flush()).toBe(7);
		expect(saver.pending).toBeNull();
		expect(saver.lastError).toBeNull();
	});

	it('adoptPersisted drops the deferred write an external save included', () => {
		const persist = vi.fn((value: number) => value);
		const saver = new DeferredProfileSave<number>({delayMs: 700, maxWaitMs: 30_000, persist});
		saver.schedule(1);
		saver.adoptPersisted();
		vi.advanceTimersByTime(5000);
		expect(persist).not.toHaveBeenCalled();
		expect(saver.pending).toBeNull();
	});
});

describe('profile contents helpers', () => {
	it('compares serialized profiles ignoring only the revision value', () => {
		const a = '{\n\t"version": 1,\n\t"revision": 9,\n\t"name": "x"\n}\n';
		const b = '{\n\t"version": 1,\n\t"revision": 10,\n\t"name": "x"\n}\n';
		const c = '{\n\t"version": 1,\n\t"revision": 10,\n\t"name": "y"\n}\n';
		expect(profileContentsEqualSansRevision(a, b)).toBe(true);
		expect(profileContentsEqualSansRevision(a, c)).toBe(false);
		expect(profileContentsEqualSansRevision(a, a)).toBe(true);
		expect(profileContentsEqualSansRevision(a, '{}')).toBe(false);
	});

	it('extracts the revision without a full parse', () => {
		expect(profileRevisionFromContents('{"revision": 42, "x": 1}')).toBe(42);
		expect(profileRevisionFromContents('{"x": 1}')).toBe(0);
		expect(profileRevisionFromContents('not json')).toBe(0);
	});
});

describe('saveStudioProfile thinning', () => {
	let dir: string;
	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fluxer-opdelay-'));
	});
	afterEach(() => {
		fs.rmSync(dir, {recursive: true, force: true});
	});

	it('identical save skips the write and keeps the revision', () => {
		const profile = defaultStudioProfile();
		const first = saveStudioProfile(dir, profile);
		const file = studioProfilePath(dir);
		const before = fs.statSync(file);
		const second = saveStudioProfile(dir, first);
		expect(second.revision).toBe(first.revision);
		expect(fs.statSync(file).mtimeMs).toBe(before.mtimeMs);
		expect(fs.existsSync(`${file}.bak`)).toBe(false);
	});

	it('changed save bumps revision once and rotates the previous copy to .bak', () => {
		const first = saveStudioProfile(dir, defaultStudioProfile());
		const changed: StudioProfile = {
			...first,
			settings: {...first.settings, masterGainDb: -3},
		};
		const second = saveStudioProfile(dir, changed);
		expect(second.revision).toBe((first.revision ?? 0) + 1);
		const file = studioProfilePath(dir);
		const bak = JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8')) as StudioProfile;
		expect(bak.revision).toBe(first.revision);
		expect(loadStudioProfile(dir).profile.settings.masterGainDb).toBe(-3);
	});

	it('preserves the original failure reason when saving is impossible', () => {
		// A regular file where the data directory should be: mkdir
		// and every write fail; the thrown error must carry the
		// real OS reason, not a generic wrapper.
		const blocker = path.join(dir, 'blocker');
		fs.writeFileSync(blocker, 'x');
		let thrown: unknown = null;
		try {
			saveStudioProfile(path.join(blocker, 'data'), defaultStudioProfile());
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(Error);
		expect((thrown as Error).message).toMatch(/ENOTDIR|EEXIST|not a directory/i);
	});
});

describe('vst3CatalogDecision (cache authoritative)', () => {
	const plugin = (overrides: Partial<DiscoveredPlugin> = {}): DiscoveredPlugin =>
		({
			name: 'CLA-2A',
			path: 'C:/VST3/CLA-2A.vst3',
			classId: 'AABB',
			...overrides,
		}) as DiscoveredPlugin;
	const fingerprint = {size: 1000, mtimeMs: 42};

	it('catalog mode serves complete cache entries without scanning', () => {
		const cache = storeVst3ScanCache(emptyVst3ScanCache(), 'C:/VST3/CLA-2A.vst3', fingerprint, [plugin()]);
		const decision = vst3CatalogDecision(cache, 'C:/VST3/CLA-2A.vst3', fingerprint, 'catalog');
		expect(decision.action).toBe('cache');
	});

	it('catalog mode placeholders misses and changed modules instead of scanning', () => {
		const empty = emptyVst3ScanCache();
		expect(vst3CatalogDecision(empty, 'C:/VST3/CLA-2A.vst3', fingerprint, 'catalog')).toMatchObject({
			action: 'placeholder',
		});
		const cache = storeVst3ScanCache(empty, 'C:/VST3/CLA-2A.vst3', fingerprint, [plugin()]);
		const changed = vst3CatalogDecision(
			cache,
			'C:/VST3/CLA-2A.vst3',
			{size: 2000, mtimeMs: 99},
			'catalog',
		);
		expect(changed).toMatchObject({action: 'placeholder'});
		if (changed.action === 'placeholder') expect(changed.reason).toContain('更新');
	});

	it('only explicit/force modes scan; force ignores even a good cache', () => {
		const cache = storeVst3ScanCache(emptyVst3ScanCache(), 'C:/VST3/CLA-2A.vst3', fingerprint, [plugin()]);
		expect(vst3CatalogDecision(cache, 'C:/VST3/CLA-2A.vst3', fingerprint, 'explicit').action).toBe('cache');
		expect(vst3CatalogDecision(emptyVst3ScanCache(), 'C:/VST3/CLA-2A.vst3', fingerprint, 'explicit').action).toBe('scan');
		expect(vst3CatalogDecision(cache, 'C:/VST3/CLA-2A.vst3', fingerprint, 'force').action).toBe('scan');
	});

	it('shell-only cache is never served; catalog placeholders it, explicit rescans', () => {
		const shell = plugin({name: 'WaveShell', path: 'C:/VST3/WaveShell.vst3', classId: 'CCDD'});
		const cache = storeVst3ScanCache(emptyVst3ScanCache(), shell.path, fingerprint, [shell]);
		expect(vst3CatalogDecision(cache, shell.path, fingerprint, 'catalog').action).toBe('placeholder');
		expect(vst3CatalogDecision(cache, shell.path, fingerprint, 'explicit').action).toBe('scan');
	});
});
