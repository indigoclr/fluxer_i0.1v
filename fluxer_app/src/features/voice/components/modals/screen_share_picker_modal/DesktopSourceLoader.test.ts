// SPDX-License-Identifier: AGPL-3.0-or-later

import {afterEach, describe, expect, it, vi} from 'vitest';

const getDesktopSources = vi.fn();
const isLinuxWaylandDesktopSession = vi.fn(async () => false);

vi.mock('@app/features/ui/utils/NativeUtils', () => ({
	getElectronAPI: () => ({getDesktopSources}),
	isLinuxWaylandDesktopSession: () => isLinuxWaylandDesktopSession(),
}));
vi.mock('@app/features/voice/components/modals/screen_share_picker_modal/shared', () => ({
	DESKTOP_SOURCE_PRELOAD_TTL_MS: 2_500,
	normaliseDesktopSource: (source: unknown) => source,
}));

const source = (id: string) => ({id, name: id});

async function freshLoader() {
	vi.resetModules();
	return import('./DesktopSourceLoader');
}

describe('desktop source loader latch', () => {
	afterEach(() => {
		vi.useRealTimers();
		getDesktopSources.mockReset();
		isLinuxWaylandDesktopSession.mockReset();
		isLinuxWaylandDesktopSession.mockResolvedValue(false);
	});

	it('a hung load times out named and does not latch later loads', async () => {
		vi.useFakeTimers();
		const loader = await freshLoader();
		getDesktopSources.mockReturnValueOnce(new Promise(() => undefined));
		const hung = loader.loadScreenShareDesktopSources();
		const hungAssertion = expect(hung).rejects.toThrow(/timed out/);
		await vi.advanceTimersByTimeAsync(loader.DESKTOP_SOURCE_LOAD_TIMEOUT_MS);
		await hungAssertion;
		// The next load starts a fresh IPC call instead of joining
		// the hung promise for the rest of the session.
		getDesktopSources.mockResolvedValueOnce([source('screen:0')]);
		await expect(loader.loadScreenShareDesktopSources()).resolves.toEqual([source('screen:0')]);
		expect(getDesktopSources).toHaveBeenCalledTimes(2);
	});

	it('a hung listOnly poll times out instead of latching the poll', async () => {
		vi.useFakeTimers();
		const loader = await freshLoader();
		getDesktopSources.mockReturnValueOnce(new Promise(() => undefined));
		const hung = loader.loadScreenShareDesktopSourceList();
		const hungAssertion = expect(hung).rejects.toThrow(/timed out/);
		await vi.advanceTimersByTimeAsync(loader.DESKTOP_SOURCE_LOAD_TIMEOUT_MS);
		await hungAssertion;
		getDesktopSources.mockResolvedValueOnce([source('window:1')]);
		await expect(loader.loadScreenShareDesktopSourceList()).resolves.toEqual([source('window:1')]);
	});

	it('force supersedes an in-flight load and its late result cannot overwrite the cache', async () => {
		const loader = await freshLoader();
		let resolveStale: (value: Array<unknown>) => void = () => undefined;
		getDesktopSources.mockReturnValueOnce(
			new Promise((resolve) => {
				resolveStale = resolve;
			}),
		);
		const stale = loader.loadScreenShareDesktopSources();
		getDesktopSources.mockResolvedValueOnce([source('window:new')]);
		await expect(loader.loadScreenShareDesktopSources({force: true})).resolves.toEqual([
			source('window:new'),
		]);
		expect(getDesktopSources).toHaveBeenCalledTimes(2);
		// The superseded load settling late returns to its own
		// caller but must not replace the forced load's cache.
		resolveStale([source('window:old')]);
		await expect(stale).resolves.toEqual([source('window:old')]);
		await expect(loader.loadScreenShareDesktopSources()).resolves.toEqual([source('window:new')]);
		expect(getDesktopSources).toHaveBeenCalledTimes(2);
	});

	it('non-force loads still join one in-flight load', async () => {
		const loader = await freshLoader();
		let resolveLoad: (value: Array<unknown>) => void = () => undefined;
		getDesktopSources.mockReturnValueOnce(
			new Promise((resolve) => {
				resolveLoad = resolve;
			}),
		);
		const first = loader.loadScreenShareDesktopSources();
		const second = loader.loadScreenShareDesktopSources();
		resolveLoad([source('screen:0')]);
		await expect(first).resolves.toEqual([source('screen:0')]);
		await expect(second).resolves.toEqual([source('screen:0')]);
		expect(getDesktopSources).toHaveBeenCalledTimes(1);
	});
});
