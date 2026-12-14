// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {
	audioShareIsActive,
	audioShareOutputCandidates,
	audioShareOutputValue,
	parseAudioShareOutput,
	toAudioShareOutputSelection,
} from './AudioShareOutput';

describe('audio share designated output', () => {
	it('offers output devices, app outputs and IF loopback pairs only', () => {
		const candidates = audioShareOutputCandidates({
			capture: [
				{id: '{if-loop}', name: 'Loopback In 1-2', inputKind: 'asio-loopback', hearsExclusiveDaw: true},
				{id: '{mic}', name: 'Microphone', inputKind: 'hardware-loopback'},
				{id: '{mix}', name: 'Stereo Mix', inputKind: 'wasapi-loopback'},
			],
			render: [{id: '{spk}', name: 'Speakers', inputKind: 'wasapi-loopback'}],
			processes: [
				{
					id: 'process:200:DAW.exe',
					name: 'DAW',
					inputKind: 'wasapi-process-loopback',
					targetProcessId: 200,
					targetProcessName: 'DAW.exe',
				},
			],
		});
		expect(candidates.map((candidate) => `${candidate.group}:${candidate.id}`)).toEqual([
			'render-loopback:{spk}',
			'process-loopback:process:200:DAW.exe',
			'capture:{if-loop}',
			'capture:{mix}',
		]);
		const app = candidates[1];
		expect(app && toAudioShareOutputSelection(app)).toEqual({
			id: 'process:200:DAW.exe',
			group: 'process-loopback',
			inputKind: 'wasapi-process-loopback',
			name: 'DAW',
			deviceId: null,
			targetProcessId: 200,
			targetProcessName: 'DAW.exe',
		});
	});

	it('parses the saved designation and its select value', () => {
		const selection = parseAudioShareOutput({
			id: '{spk}',
			group: 'render-loopback',
			inputKind: 'wasapi-loopback',
			name: 'Speakers',
			deviceId: '{spk}',
			targetProcessId: null,
			targetProcessName: null,
		});
		expect(selection?.name).toBe('Speakers');
		expect(
			parseAudioShareOutput({id: '{if-1}', group: 'capture', name: 'IF', channelPairStart: 2})
				?.channelPairStart,
		).toBe(2);
		expect(audioShareOutputValue(selection)).toBe('render-loopback:{spk}');
		expect(parseAudioShareOutput(null)).toBeNull();
		expect(audioShareOutputValue(null)).toBe('');
	});

	it('is active only when enabled with a designated output (picker and mixer share this state)', () => {
		const output = {id: '{spk}', group: 'render-loopback', name: 'Speakers'};
		expect(audioShareIsActive({audioShareEnabled: true, audioShareOutput: output})).toBe(true);
		expect(audioShareIsActive({audioShareEnabled: true, audioShareOutput: null})).toBe(false);
		expect(audioShareIsActive({audioShareEnabled: false, audioShareOutput: output})).toBe(false);
		expect(audioShareIsActive(null)).toBe(false);
		expect(audioShareIsActive(undefined)).toBe(false);
	});
});
