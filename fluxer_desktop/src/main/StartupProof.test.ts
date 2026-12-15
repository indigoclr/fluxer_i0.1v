// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it, vi} from 'vitest';

vi.mock('electron', () => ({app: {getAppMetrics: () => []}, BrowserWindow: class {}}));
vi.mock('@electron/common/Logger', () => ({
	createChildLogger: () => ({info: vi.fn(), warn: vi.fn(), error: vi.fn()}),
}));
vi.mock('@electron/main/ModuleBootHandoff', () => ({
	observeRendererLaunchConfirmed: () => () => {},
	onMainWindowReady: () => {},
}));

import {
	buildStartupProofPayload,
	hasNoSandboxSwitch,
	rendererSandboxedFromMetrics,
	startupProofSatisfied,
} from './StartupProof';

describe('startup proof hops', () => {
	const full = {
		windowReady: true,
		rendererConfirmed: true,
		noSandboxSwitch: false,
		proofRenderer: true,
		rendererSandboxed: true,
	};
	it('requires every hop', () => {
		expect(startupProofSatisfied(full)).toBe(true);
		expect(startupProofSatisfied({...full, windowReady: false})).toBe(false);
		expect(startupProofSatisfied({...full, rendererConfirmed: false})).toBe(false);
		expect(startupProofSatisfied({...full, proofRenderer: false})).toBe(false);
		expect(startupProofSatisfied({...full, rendererSandboxed: false})).toBe(false);
		expect(startupProofSatisfied({...full, noSandboxSwitch: true})).toBe(false);
	});
	it('writes every field the CI verifier requires', () => {
		// Mirrors the required dict in portable-linux.yml: a field
		// required there but missing here makes CI proof unsatisfiable.
		const payload = buildStartupProofPayload(
			[
				{type: 'Tab', sandboxed: true},
				{type: 'Tab', sandboxed: false},
				{type: 'GPU', sandboxed: true},
			],
			'linux',
			'2026-12-16T00:00:00.000Z',
		);
		expect(payload).toMatchObject({
			proof: 'fluxer-startup-proof/v1',
			windowReady: true,
			rendererConfirmed: true,
			rendererSandboxed: true,
			proofRenderer: true,
			noSandboxSwitch: false,
		});
		expect(payload.sandboxedProcessTypes).toEqual(['GPU', 'Tab']);
	});
	it('detects --no-sandbox switch forms', () => {
		expect(hasNoSandboxSwitch(['fluxer', '--no-sandbox'])).toBe(true);
		expect(hasNoSandboxSwitch(['fluxer', '--no-sandbox=true'])).toBe(true);
		expect(hasNoSandboxSwitch(['fluxer'])).toBe(false);
	});
	it('only a Tab reporting sandboxed=true proves sandboxing', () => {
		expect(rendererSandboxedFromMetrics([{type: 'Tab', sandboxed: true}])).toBe(true);
		expect(rendererSandboxedFromMetrics([{type: 'Tab', sandboxed: false}])).toBe(false);
		expect(rendererSandboxedFromMetrics([{type: 'Tab'}])).toBe(false);
		expect(rendererSandboxedFromMetrics([{type: 'Browser', sandboxed: true}])).toBe(false);
		expect(rendererSandboxedFromMetrics([])).toBe(false);
	});
});
