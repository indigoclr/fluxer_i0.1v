// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {formatLatencyMs0, formatLatencyMs1, masterLatencyLines} from './MasterLatency';

describe('master latency readout', () => {
	it('keeps fixed-width digits so values do not shift layout', () => {
		expect(formatLatencyMs0(9)).toBe('  9');
		expect(formatLatencyMs0(35)).toBe(' 35');
		expect(formatLatencyMs0(null)).toBe('---');
		expect(formatLatencyMs1(0)).toBe('  0.0');
		expect(formatLatencyMs1(7.54)).toBe('  7.5');
		expect(formatLatencyMs1(undefined)).toBe(' --.-');
	});

	it('shows estimate, plugin/compensation and measured capture concisely', () => {
		const lines = masterLatencyLines({
			estimatedMs: 35.4,
			pluginMs: 2.7,
			compensationMs: 2.7,
			measuredCaptureMs: 7.5,
			tickLateMs: 0.4,
			captureMs: 10,
			engineBlockMs: 5,
			workletMs: 20,
			pluginBreakdown: 'EQ 2.7ms',
		});
		expect(lines.headline).toBe('約 35ms');
		expect(lines.pluginLine).toBe('PLG   2.7 補正   2.7');
		expect(lines.measuredLine).toBe('実測 CAP   7.5ms');
		// Narrow variants keep the same fixed-width digits.
		expect(lines.pluginLineCompact).toBe('P  2.7 C  2.7');
		expect(lines.measuredLineCompact).toBe('CAP  7.5ms');
		expect(lines.rows).toEqual([
			{label: 'PLG', value: '2.7ms'},
			{label: '補正', value: '2.7ms'},
			{label: 'CAP実測', value: '7.5ms'},
			{label: 'ティック遅れ', value: '0.4ms'},
			{label: 'CAP推定', value: '10.0ms'},
			{label: 'ブロック', value: '5.0ms'},
			{label: '再生', value: '20.0ms'},
		]);
		expect(lines.detail).toContain('プラグイン内訳 EQ 2.7ms');
		expect(lines.detail).toContain('ティック遅れ最大0.4ms');
	});

	it('renders placeholders before the engine reports', () => {
		const lines = masterLatencyLines(null);
		expect(lines.headline).toBe('約---ms');
		expect(lines.measuredLine).toContain('--.-');
		expect(lines.pluginLineCompact).toBe('P --.- C --.-');
		expect(lines.measuredLineCompact).toBe('CAP --.-ms');
		expect(lines.detail).toContain('未取得');
	});
});
