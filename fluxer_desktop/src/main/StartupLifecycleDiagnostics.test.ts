// SPDX-License-Identifier: AGPL-3.0-or-later

import {EventEmitter} from 'node:events';
import {describe, expect, it} from 'vitest';
import {
	installStartupLifecycleDiagnostics,
	STARTUP_LIFECYCLE_EVENTS,
	type StartupLifecycleWebContents,
} from '@electron/main/StartupLifecycleDiagnostics';

function fakeWebContents(overrides: Partial<StartupLifecycleWebContents> = {}) {
	const emitter = new EventEmitter();
	const webContents: StartupLifecycleWebContents = {
		on: (event, listener) => emitter.on(event, listener),
		isDestroyed: () => false,
		isLoading: () => true,
		isLoadingMainFrame: () => true,
		getURL: () => 'fluxer-app://app/',
		...overrides,
	};
	const records: Array<{level: string; message: string; detail?: Record<string, unknown>}> = [];
	const logger = {
		info: (message: string, detail?: Record<string, unknown>) => records.push({level: 'info', message, detail}),
		warn: (message: string, detail?: Record<string, unknown>) => records.push({level: 'warn', message, detail}),
	};
	return {emitter, webContents, logger, records};
}

describe('installStartupLifecycleDiagnostics', () => {
	it('records every lifecycle event with URL and loading state', () => {
		const {emitter, webContents, logger, records} = fakeWebContents();
		installStartupLifecycleDiagnostics(webContents, logger);
		emitter.emit('did-start-loading');
		emitter.emit('did-start-navigation', {}, 'fluxer-app://app/', false, true, 7, 1);
		emitter.emit('did-navigate', {}, 'fluxer-app://app/', 200, 'OK');
		emitter.emit('dom-ready');
		emitter.emit('did-finish-load');
		expect(records.map((record) => record.message)).toEqual([
			'[startup-lifecycle] did-start-loading',
			'[startup-lifecycle] did-start-navigation',
			'[startup-lifecycle] did-navigate',
			'[startup-lifecycle] dom-ready',
			'[startup-lifecycle] did-finish-load',
		]);
		expect(records[1].detail).toMatchObject({
			url: 'fluxer-app://app/',
			isSameDocument: false,
			isMainFrame: true,
			isLoading: true,
			isLoadingMainFrame: true,
			currentUrl: 'fluxer-app://app/',
		});
		expect(records[2].detail).toMatchObject({httpResponseCode: 200, httpStatusText: 'OK'});
	});

	it('records load failures at warn level with the error code', () => {
		const {emitter, webContents, logger, records} = fakeWebContents();
		installStartupLifecycleDiagnostics(webContents, logger);
		emitter.emit('did-fail-load', {}, -2, 'ERR_FAILED', 'fluxer-app://app/', true);
		expect(records).toHaveLength(1);
		expect(records[0].level).toBe('warn');
		expect(records[0].detail).toMatchObject({errorCode: -2, errorDescription: 'ERR_FAILED', isMainFrame: true});
	});

	it('covers the navigation commit path events', () => {
		const events = STARTUP_LIFECYCLE_EVENTS.map((spec) => spec.event);
		for (const required of [
			'did-start-loading',
			'did-start-navigation',
			'did-navigate',
			'did-finish-load',
			'did-fail-load',
		]) {
			expect(events).toContain(required);
		}
	});

	it('never throws when the webContents is destroyed or getters throw', () => {
		const destroyed = fakeWebContents({isDestroyed: () => true});
		installStartupLifecycleDiagnostics(destroyed.webContents, destroyed.logger);
		expect(() => destroyed.emitter.emit('did-finish-load')).not.toThrow();
		expect(destroyed.records[0].detail).toMatchObject({destroyed: true});

		const throwing = fakeWebContents({
			getURL: () => {
				throw new Error('gone');
			},
		});
		installStartupLifecycleDiagnostics(throwing.webContents, throwing.logger);
		expect(() => throwing.emitter.emit('did-finish-load')).not.toThrow();
		expect(throwing.records[0].detail).toMatchObject({stateError: 'gone'});
	});
});
