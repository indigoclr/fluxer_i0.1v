// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {isIoDetectErrorResponse, masterIoDetectLine, retainPreviousOnIoDetectError} from './MasterIoDetect';

describe('master I/O detection status', () => {
	it('shows input/output/app counts in wide and compact form', () => {
		const line = masterIoDetectLine({loading: false, counts: {inputs: 6, outputs: 4, apps: 12}, error: null});
		expect(line.full).toBe('IN6 OUT4 APP12');
		expect(line.compact).toBe('6/4/12');
		expect(line.detail).toContain('入力デバイス6件');
		expect(line.detail).toContain('アプリ出力12件');
		expect(line.isError).toBe(false);
	});

	it('shows detecting and undetected states without counts', () => {
		expect(masterIoDetectLine({loading: true, counts: null, error: null}).full).toBe('検出中…');
		expect(masterIoDetectLine(null).full).toBe('未検出');
		expect(masterIoDetectLine(undefined).detail).toContain('I/O検出');
	});

	it('keeps previous counts visible on error and flags it', () => {
		const line = masterIoDetectLine({loading: false, counts: {inputs: 2, outputs: 1, apps: 0}, error: '列挙失敗'});
		expect(line.full).toBe('! IN2 OUT1 APP0');
		expect(line.compact).toBe('! 2/1/0');
		expect(line.detail).toContain('列挙失敗');
		expect(line.detail).toContain('現在の入力は保持');
		expect(line.isError).toBe(true);
		expect(masterIoDetectLine({loading: false, counts: null, error: '列挙失敗'}).full).toBe('! エラー');
	});
});

describe('IO detect retains previous on error/empty-error response', () => {
	it('error payload with empty lists is an error response; success replaces', () => {
		expect(isIoDetectErrorResponse({capture: [], render: [], processes: [], error: 'engine down'}, 0)).toBe(true);
		expect(isIoDetectErrorResponse(null, 0)).toBe(true);
		expect(isIoDetectErrorResponse({error: null}, 3)).toBe(false);
		expect(isIoDetectErrorResponse({error: 'partial'}, 3)).toBe(false);
		const previous = ['a', 'b'];
		expect(retainPreviousOnIoDetectError(previous, null)).toBe(previous);
		expect(retainPreviousOnIoDetectError(previous, ['c'])).toEqual(['c']);
		expect(retainPreviousOnIoDetectError(null, null)).toBeNull();
	});
});
