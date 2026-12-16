// SPDX-License-Identifier: AGPL-3.0-or-later

import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';
import {runSequentialStartupImports, STARTUP_IMPORT_HEARTBEAT_MS} from './StartupImportDiagnostics';

function harness() {
	const lines: string[] = [];
	const errors: string[] = [];
	let clock = 1000;
	let heartbeatCallback: (() => void) | null = null;
	let heartbeatMs: number | null = null;
	let cleared = false;
	return {
		lines,
		errors,
		advance: (ms: number) => {
			clock += ms;
		},
		fireHeartbeat: () => heartbeatCallback?.(),
		get heartbeatMs() {
			return heartbeatMs;
		},
		get cleared() {
			return cleared;
		},
		options: {
			log: (message: string) => lines.push(message),
			errorLog: (message: string) => errors.push(message),
			now: () => clock,
			setIntervalFn: (callback: () => void, ms: number) => {
				heartbeatCallback = callback;
				heartbeatMs = ms;
				return 'heartbeat-handle';
			},
			clearIntervalFn: () => {
				cleared = true;
			},
		},
	};
}

describe('runSequentialStartupImports', () => {
	it('loads steps strictly one at a time and marks start/done with elapsed ms', async () => {
		const h = harness();
		const order: string[] = [];
		let releaseFirst: () => void = () => {};
		const first = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		const run = runSequentialStartupImports(
			[
				{
					name: 'first',
					load: async () => {
						order.push('first-start');
						await first;
						order.push('first-end');
					},
				},
				{
					name: 'second',
					load: async () => {
						order.push('second-start');
					},
				},
			],
			h.options,
		);
		await Promise.resolve();
		expect(order).toEqual(['first-start']);
		h.advance(120);
		releaseFirst();
		await run;
		expect(order).toEqual(['first-start', 'first-end', 'second-start']);
		expect(h.lines).toEqual([
			'[startup-stage] import-start:first elapsedMs=0',
			'[startup-stage] import-done:first elapsedMs=120 durationMs=120',
			'[startup-stage] import-start:second elapsedMs=120',
			'[startup-stage] import-done:second elapsedMs=120 durationMs=0',
		]);
		expect(h.cleared).toBe(true);
	});

	it('heartbeats every 5s naming the pending import, then clears on settle', async () => {
		const h = harness();
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const run = runSequentialStartupImports(
			[
				{name: 'done-first', load: async () => {}},
				{name: 'stuck', load: () => gate},
			],
			h.options,
		);
		await Promise.resolve();
		await Promise.resolve();
		expect(h.heartbeatMs).toBe(STARTUP_IMPORT_HEARTBEAT_MS);
		expect(STARTUP_IMPORT_HEARTBEAT_MS).toBe(5000);
		h.advance(5000);
		h.fireHeartbeat();
		h.advance(5000);
		h.fireHeartbeat();
		expect(h.lines).toContain('[startup-stage] import-heartbeat pending=stuck elapsedMs=5000 completed=1/2 ticks=1');
		expect(h.lines).toContain('[startup-stage] import-heartbeat pending=stuck elapsedMs=10000 completed=1/2 ticks=2');
		expect(h.cleared).toBe(false);
		release();
		await run;
		expect(h.cleared).toBe(true);
	});

	it('names a rejected import, stops later steps, and rethrows', async () => {
		const h = harness();
		const order: string[] = [];
		await expect(
			runSequentialStartupImports(
				[
					{
						name: 'broken',
						load: async () => {
							order.push('broken');
							throw new Error('evaluation failed');
						},
					},
					{
						name: 'never',
						load: async () => {
							order.push('never');
						},
					},
				],
				h.options,
			),
		).rejects.toThrow('evaluation failed');
		expect(order).toEqual(['broken']);
		expect(h.errors).toEqual(['[startup-stage] import-rejected:broken: evaluation failed elapsedMs=0']);
		expect(h.cleared).toBe(true);
	});
});

describe('startup diagnostic step list (index.tsx)', () => {
	// 2026.1216.59: a diagnostic step dynamically importing
	// @lingui/core/macro never settled on either architecture,
	// because macros are compile-time transforms with no runtime
	// module to evaluate. Macro, type-only and other
	// compile-time-only imports must never become diagnostic
	// steps; this check keeps them out mechanically.
	const indexSource = readFileSync(new URL('../index.tsx', import.meta.url), 'utf8');
	const stepSpecifiers = [...indexSource.matchAll(/import\(\/\* webpackMode: "eager" \*\/ '([^']+)'\)/g)].map(
		(match) => match[1],
	);
	const stepNames = [...indexSource.matchAll(/name: '([^']+)'/g)].map((match) => match[1]);

	it('contains no macro or compile-time-only import steps', () => {
		expect(stepSpecifiers.length).toBeGreaterThan(0);
		for (const specifier of stepSpecifiers) {
			expect(specifier).not.toMatch(/(^|\/)macro(\/|$)/);
			expect(specifier).not.toMatch(/\.d\.(ts|mts|cts)$/);
		}
		for (const name of stepNames) {
			expect(name).not.toMatch(/macro/i);
		}
	});

	it('keeps RestTransport body markers in evaluation order', () => {
		// 2026.1216.60: all 14 value-import steps completed on arm64
		// and evaluation stopped inside the RestTransport body. The
		// body markers separate compilation/code-cache generation
		// (body-start never prints) from top-level execution (last
		// marker printed names the blocking point).
		const bodySource = readFileSync(
			new URL('../features/platform/transport/RestTransport.ts', import.meta.url),
			'utf8',
		);
		const markers = [...bodySource.matchAll(/\[startup-stage\] (rest-transport-[a-z-]+)/g)].map(
			(match) => match[1],
		);
		expect(markers).toEqual([
			'rest-transport-body-start',
			'rest-transport-class-defined',
			'rest-transport-http-generated',
			'rest-transport-body-end',
		]);
	});

	it('keeps the eager-compile preamble out of the desktop bundle', () => {
		// 2026.1216.61: arm64 stopped before RestTransport body-start
		// printed, so evaluation never began; compilation/code-cache
		// generation is the blocking side. Of the three coexisting
		// factors (bypassHeatCheck, protocol codeCache privilege,
		// eager-compile preamble) only the preamble forces V8 to
		// compile every function in the chunk before evaluation;
		// the other two merely permit cache generation. Removing
		// the preamble is the structural fix; this check keeps it out.
		const rspackSource = readFileSync(new URL('../../rspack.config.mjs', import.meta.url), 'utf8');
		expect(rspackSource).not.toContain('allFunctionsCalledOnLoad');
	});

	it('keeps bypassHeatCheck out of the shared web preferences', () => {
		// 2026.1216.62: removing the eager-compile preamble alone did
		// not move the arm64 stop (body-start still absent), so the
		// preamble-as-main-cause claim was rejected. Next single
		// variable: bypassHeatCheck, which forces code-cache
		// generation on first load. The product specification is the
		// default heat-check behaviour ('code'); this check keeps
		// bypassHeatCheck from returning without a one-variable
		// measurement.
		const windowSource = readFileSync(
			new URL('../../../fluxer_desktop/src/main/Window.ts', import.meta.url),
			'utf8',
		);
		expect(windowSource).not.toContain("'bypassHeatCheck'");
	});

	it('keeps the codeCache protocol privilege out of LocalAppProtocol', () => {
		// 2026.1216.63: bypassHeatCheck removal also did not move the
		// arm64 stop (body-start still absent), so that hypothesis was
		// rejected too. Next single variable: the protocol codeCache
		// privilege. If body-start still does not print, all three
		// cache factors are rejected and the next step is chunk
		// splitting / CDP profiling, not another cache toggle.
		const protocolSource = readFileSync(
			new URL('../../../fluxer_desktop/src/main/LocalAppProtocol.ts', import.meta.url),
			'utf8',
		);
		expect(protocolSource).not.toContain('codeCache: true');
	});

	it('keeps the 14 RestTransport value-import steps in static import order', () => {
		expect(stepNames.filter((name) => name.startsWith('RestTransport/'))).toEqual([
			'RestTransport/AccountRestriction',
			'RestTransport/DesktopLocalAppRuntime',
			'RestTransport/AccountScopedWork',
			'RestTransport/EndpointError',
			'RestTransport/URLOriginUtils',
			'RestTransport/AppLogger',
			'RestTransport/NativeUtils',
			'RestTransport/ApiErrorCodes',
			'RestTransport/Headers',
			'RestTransport/HttpConstants',
			'RestTransport/DateConstants',
			'RestTransport/LocalAppRouteContract',
			'RestTransport/RecordGuards',
			'RestTransport/lingui-core',
		]);
	});
});

describe('chunk bisection diagnostic (2026.1216.65)', () => {
	it('splits RestTransport out of the initial chunk as a diagnostic only', () => {
		const rspackSource = readFileSync(new URL('../../rspack.config.mjs', import.meta.url), 'utf8');
		expect(rspackSource).toContain('restTransportBisect');
		expect(rspackSource).toContain('diagnostic only, never a');
	});

	it('splits RestTransport initialization into its own chunk (2026.1216.66)', () => {
		// .66: bisection showed the stop follows RestTransport's own
		// chunk. Internal bisection: initialization half (msg/Logger/
		// constants/Sets) in its own chunk with init markers, class/
		// helper/http half keeps body markers. Heartbeat ticks, CDP
		// and body-start are recorded in the same artifact.
		const rspackSource = readFileSync(new URL('../../rspack.config.mjs', import.meta.url), 'utf8');
		expect(rspackSource).toContain('restTransportInitBisect');
		const initSource = readFileSync(
			new URL('../features/platform/transport/RestTransportInit.ts', import.meta.url),
			'utf8',
		);
		const markers = [...initSource.matchAll(/\[startup-stage\] (rest-transport-[a-z-]+)/g)].map(
			(match) => match[1],
		);
		expect(markers).toEqual(['rest-transport-init-start', 'rest-transport-init-end']);
		expect(initSource).toContain('Diagnostic only, never a shipped fix');
	});

	it('bisects initialization into constants/Set and msg/Logger halves (2026.1216.67)', () => {
		// .67: init-start never printed; stop follows initialization
		// half. Constants/Sets stay in RestTransportInit, msg/Logger
		// move to RestTransportInitMsg, each own chunk with markers.
		const rspackSource = readFileSync(new URL('../../rspack.config.mjs', import.meta.url), 'utf8');
		expect(rspackSource).toContain('restTransportInitMsgBisect');
		const msgSource = readFileSync(
			new URL('../features/platform/transport/RestTransportInitMsg.ts', import.meta.url),
			'utf8',
		);
		const markers = [...msgSource.matchAll(/\[startup-stage\] (rest-transport-[a-z-]+)/g)].map(
			(match) => match[1],
		);
		expect(markers).toEqual(['rest-transport-init-msg-start', 'rest-transport-init-msg-end']);
		expect(msgSource).toContain('Diagnostic only, never a shipped fix');
	});
});
