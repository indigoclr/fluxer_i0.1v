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
	linuxSandboxProbeSatisfied,
	parseProcStatusSandbox,
	probeLinuxRendererSandbox,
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
	it('linux proof requires pid+net namespace isolation and seccomp filter', () => {
		// ProcessMetric.sandboxed is darwin/win32-only in Electron, so
		// Linux proof comes from /proc namespace + seccomp evidence.
		const sandboxed = {
			pidNamespaceIsolated: true,
			netNamespaceIsolated: true,
			userNamespaceIsolated: true,
			seccomp: 2,
			noNewPrivs: 1,
		};
		expect(linuxSandboxProbeSatisfied(sandboxed)).toBe(true);
		// SUID path keeps the initial user namespace; still proof.
		expect(linuxSandboxProbeSatisfied({...sandboxed, userNamespaceIsolated: false})).toBe(true);
		expect(linuxSandboxProbeSatisfied({...sandboxed, pidNamespaceIsolated: false})).toBe(false);
		expect(linuxSandboxProbeSatisfied({...sandboxed, netNamespaceIsolated: false})).toBe(false);
		expect(linuxSandboxProbeSatisfied({...sandboxed, seccomp: 0})).toBe(false);
		expect(linuxSandboxProbeSatisfied({...sandboxed, seccomp: null})).toBe(false);
		expect(linuxSandboxProbeSatisfied(null)).toBe(false);
	});
	it('probes linux renderer sandbox from /proc evidence', () => {
		const links: Record<string, string> = {
			'/proc/4242/ns/pid': 'pid:[4026533001]',
			'/proc/self/ns/pid': 'pid:[4026531836]',
			'/proc/4242/ns/net': 'net:[4026533002]',
			'/proc/self/ns/net': 'net:[4026531833]',
			'/proc/4242/ns/user': 'user:[4026533000]',
			'/proc/self/ns/user': 'user:[4026531837]',
		};
		const probe = probeLinuxRendererSandbox(
			4242,
			(path) => links[path],
			() => 'Name:\tfluxer\nNoNewPrivs:\t1\nSeccomp:\t2\n',
		);
		expect(probe).toEqual({
			pidNamespaceIsolated: true,
			netNamespaceIsolated: true,
			userNamespaceIsolated: true,
			seccomp: 2,
			noNewPrivs: 1,
		});
		expect(linuxSandboxProbeSatisfied(probe)).toBe(true);
		// Unreadable evidence and invalid pid are unknown, never proof.
		expect(
			probeLinuxRendererSandbox(
				4242,
				() => {
					throw new Error('ENOENT');
				},
				() => '',
			),
		).toBeNull();
		expect(probeLinuxRendererSandbox(0)).toBeNull();
		expect(parseProcStatusSandbox('Seccomp:\t0\n')).toEqual({seccomp: 0, noNewPrivs: null});
	});
	it('linux payload records probe evidence and Tab type', () => {
		const payload = buildStartupProofPayload([], 'linux', '2026-12-16T00:00:00.000Z', {
			pidNamespaceIsolated: true,
			netNamespaceIsolated: true,
			userNamespaceIsolated: true,
			seccomp: 2,
			noNewPrivs: 1,
		});
		expect(payload).toMatchObject({rendererSandboxed: true, proofRenderer: true});
		expect(payload.sandboxedProcessTypes).toEqual(['Tab']);
		expect(payload.linuxSandbox).toMatchObject({seccomp: 2, pidNamespaceIsolated: true});
	});
	it('only a Tab reporting sandboxed=true proves sandboxing', () => {
		expect(rendererSandboxedFromMetrics([{type: 'Tab', sandboxed: true}])).toBe(true);
		expect(rendererSandboxedFromMetrics([{type: 'Tab', sandboxed: false}])).toBe(false);
		expect(rendererSandboxedFromMetrics([{type: 'Tab'}])).toBe(false);
		expect(rendererSandboxedFromMetrics([{type: 'Browser', sandboxed: true}])).toBe(false);
		expect(rendererSandboxedFromMetrics([])).toBe(false);
	});
});
