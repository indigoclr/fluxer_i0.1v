// SPDX-License-Identifier: AGPL-3.0-or-later

import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {describe, expect, it} from 'vitest';

import {
	micTestGateClosedWording,
	micTestUnavailableWording,
	type MicTestUnavailableReason,
} from './MicTestUnavailableReason';

const here = dirname(fileURLToPath(import.meta.url));

describe('mic-test unavailable reasons', () => {
	it('unresolved and ready-deadline expiry have distinct wording', () => {
		const unresolved = micTestUnavailableWording(
			'mic-test-standard-input-unresolved',
		);
		const deadline = micTestUnavailableWording(
			'mic-test-ready-deadline-expired',
		);
		expect(unresolved).toContain('標準入力デバイス未解決');
		expect(deadline).toContain('期限内にPCM未到達');
		expect(unresolved).not.toBe(deadline);
	});

	it('every named reason has its own wording', () => {
		const reasons: Array<MicTestUnavailableReason> = [
			'mic-test-standard-input-unresolved',
			'mic-test-standard-input-unavailable',
			'mic-test-bridge-unavailable',
			'mic-test-context-not-running',
			'mic-test-output-route-failed',
			'mic-test-monitor-start-failed',
			'mic-test-ready-deadline-expired',
			'mic-test-stopped-before-ready',
			'mic-test-pcm-stopped',
			'mic-test-render-stopped',
			'mic-test-start-failed',
		];
		const wordings = reasons.map((reason) => micTestUnavailableWording(reason));
		expect(new Set(wordings).size).toBe(reasons.length);
		// Gate 1+ wordings all state no raw-mic fallback; the
		// Gate 0 standard-input wording is the exception.
		for (const wording of wordings.filter((_, i) => reasons[i] !== 'mic-test-standard-input-unavailable')) {
			expect(wording).toContain('標準マイクで代替しません');
		}
	});

	it('gate-closed warning says an audible return does not mean the call sends, naming each reason', () => {
		expect(micTestGateClosedWording([])).toBeNull();
		expect(micTestGateClosedWording(['muted'])).toBe(
			'返しが聞こえても通話には送信されません（ミュート中）',
		);
		expect(micTestGateClosedWording(['push-to-talk'])).toContain('PTT未押下');
		expect(micTestGateClosedWording(['master-send-blocked'])).toContain('送信ブロック中');
		expect(micTestGateClosedWording(['gate-ack-failed'])).toContain('ゲート未確認');
		expect(micTestGateClosedWording(['muted', 'gate-ack-failed'])).toBe(
			'返しが聞こえても通話には送信されません（ミュート中・ゲート未確認）',
		);
	});

	it('ready deadline exceeds the engine cold-start timeout', () => {
		const monitor = readFileSync(join(here, 'StudioFinalOutputMonitor.ts'), 'utf8').replace(/\r\n/g, '\n');
		const match = monitor.match(/FINAL_OUTPUT_READY_DEADLINE_MS = ([\d_]+)/);
		expect(match).not.toBeNull();
		const deadlineMs = Number(match?.[1].replaceAll('_', ''));
		// Main engine startup timeout is 15 s; 2.5 s expired
		// during a healthy cold spawn.
		expect(deadlineMs).toBeGreaterThan(15_000);
		expect(monitor).toContain("'mic-test-ready-deadline-expired'");
		expect(monitor).toContain('framesRejectedWrongBusOrFormat');
		expect(monitor).toContain('firstFrameWaitMs');
	});

	it('useMicTest names unresolved separately from deadline expiry', () => {
		const hook = readFileSync(join(here, 'useMicTest.tsx'), 'utf8').replace(/\r\n/g, '\n');
		expect(hook).toContain("'mic-test-standard-input-unresolved'");
		expect(hook).toContain('readyReason');
		expect(hook).toContain('hopCounters');
		expect(hook).not.toContain('engine down or nothing routed to Master');
	});
});
