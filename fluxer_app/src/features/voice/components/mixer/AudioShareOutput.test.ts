// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {
	AUDIO_SHARE_OUTPUT_GROUPS,
	audioShareCandidateLabel,
	audioShareIsActive,
	audioShareOutputCandidates,
	audioShareOutputValue,
	isAudioShareOutputShareable,
	maxChannelPairStartForPlatform,
	parseAudioShareOutput,
	planRegionShareAudio,
	toAudioShareOutputSelection,
} from './AudioShareOutput';

describe('audio share designated output', () => {
	it('offers app outputs and IF loopback pairs only, never output-device loopback', () => {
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
			'process-loopback:process:200:DAW.exe',
			'capture:{if-loop}',
			'capture:{mix}',
		]);
		expect(AUDIO_SHARE_OUTPUT_GROUPS.map(([group]) => group)).toEqual(['process-loopback', 'capture']);
		const app = candidates[0];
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

	it('expands IF capture endpoints into selectable channel pairs persisted in the value', () => {
		const candidates = audioShareOutputCandidates({
			capture: [{id: '{if-8ch}', name: 'IF Loopback', inputKind: 'asio-loopback', channels: 8}],
			render: [],
			processes: [],
		});
		expect(candidates.map((c) => c.channelPairStart)).toEqual([0, 2, 4, 6]);
		expect(candidates.map((c) => audioShareOutputValue(c))).toEqual([
			'capture:{if-8ch}@0', 'capture:{if-8ch}@2', 'capture:{if-8ch}@4', 'capture:{if-8ch}@6',
		]);
		expect(audioShareCandidateLabel(candidates[1]!)).toContain('Ch 3-4');
		const selection = toAudioShareOutputSelection(candidates[2]!);
		expect(selection.channelPairStart).toBe(4);
		expect('channelCount' in selection).toBe(false);
		// Saved pair round-trips to the same select value.
		expect(audioShareOutputValue(parseAudioShareOutput(selection))).toBe('capture:{if-8ch}@4');
		// Odd pair starts normalize to the pair below.
		expect(parseAudioShareOutput({id: '{if-8ch}', group: 'capture', name: 'IF', channelPairStart: 3})?.channelPairStart).toBe(2);
	});

	it('limits pair candidates to the platform channel maximum (Linux 32ch)', () => {
		expect(maxChannelPairStartForPlatform('linux')).toBe(30);
		expect(maxChannelPairStartForPlatform('windows')).toBe(62);
		expect(maxChannelPairStartForPlatform(null)).toBe(62);
		const raw = {
			capture: [{id: '{if-64ch}', name: 'IF Loopback', inputKind: 'asio-loopback', channels: 64}],
			render: [],
			processes: [],
		};
		const linux = audioShareOutputCandidates(raw, maxChannelPairStartForPlatform('linux'));
		expect(linux.map((c) => c.channelPairStart)).toEqual(
			Array.from({length: 16}, (_, i) => i * 2),
		);
		const windows = audioShareOutputCandidates(raw, maxChannelPairStartForPlatform('windows'));
		expect(windows[windows.length - 1]?.channelPairStart).toBe(62);
	});

	it('is active only when enabled with a shareable designated output (picker and mixer share this state)', () => {
		const output = {id: 'process:200:DAW.exe', group: 'process-loopback', name: 'DAW', targetProcessId: 200};
		expect(audioShareIsActive({audioShareEnabled: true, audioShareOutput: output})).toBe(true);
		expect(audioShareIsActive({audioShareEnabled: true, audioShareOutput: null})).toBe(false);
		expect(audioShareIsActive({audioShareEnabled: false, audioShareOutput: output})).toBe(false);
		expect(audioShareIsActive(null)).toBe(false);
		expect(audioShareIsActive(undefined)).toBe(false);
	});

	it('region share audio: chosen app rides the direct path only, never display audio', () => {
		const app = {
			id: 'process:200:DAW.exe',
			group: 'process-loopback',
			name: 'DAW',
			targetProcessId: 200,
			targetProcessName: 'DAW.exe',
		};
		// Selecting/arming the app enables direct share at region start.
		expect(planRegionShareAudio({audioShareEnabled: false, audioShareOutput: app}, true)).toEqual({
			audioShareEnabled: true,
			designated: expect.objectContaining({name: 'DAW', group: 'process-loopback'}),
			includeDisplayAudio: false,
		});
		// Toggle off: region video only, direct share stopped, still
		// no display/system audio sneaking in as a second path.
		expect(
			planRegionShareAudio({audioShareEnabled: true, audioShareOutput: app}, false).audioShareEnabled,
		).toBe(false);
		// No explicit toggle: follow the running direct-share state.
		expect(planRegionShareAudio({audioShareEnabled: true, audioShareOutput: app}, null).audioShareEnabled).toBe(true);
		expect(planRegionShareAudio({audioShareEnabled: false, audioShareOutput: app}, null).audioShareEnabled).toBe(false);
		// A saved render-loopback designation is undesignated: armed
	// region audio publishes nothing through it.
		const render = {id: '{spk}', group: 'render-loopback', name: 'Speakers'};
		expect(planRegionShareAudio({audioShareEnabled: true, audioShareOutput: render}, true)).toEqual({
			audioShareEnabled: false,
			designated: null,
			includeDisplayAudio: false,
		});
		expect(isAudioShareOutputShareable(parseAudioShareOutput(render))).toBe(false);
		expect(audioShareIsActive({audioShareEnabled: true, audioShareOutput: render})).toBe(false);
		// Armed without a designated source publishes nothing.
		expect(planRegionShareAudio({audioShareEnabled: false, audioShareOutput: null}, true)).toEqual({
			audioShareEnabled: false,
			designated: null,
			includeDisplayAudio: false,
		});
	});
});

describe('batch A: saved designated-output canonicalization', () => {
	it('group-only process and capture-group legacy kind open correctly', () => {
		expect(
			parseAudioShareOutput({id: 'process:42:DAW.exe', group: 'process-loopback', targetProcessId: 42}),
		).toMatchObject({group: 'process-loopback', inputKind: 'wasapi-process-loopback'});
		expect(
			parseAudioShareOutput({id: '{lb}', group: 'capture', inputKind: 'wasapi-loopback', name: 'Loopback 1-2'}),
		).toMatchObject({group: 'capture', inputKind: 'hardware-loopback'});
		expect(
			parseAudioShareOutput({id: '{mix}', inputKind: 'wasapi-loopback', name: 'Stereo Mix'}),
		).toMatchObject({group: 'capture', inputKind: 'hardware-loopback'});
		expect(
			parseAudioShareOutput({id: '{spk}', inputKind: 'wasapi-loopback', name: 'Speakers'}),
		).toMatchObject({group: 'render-loopback', inputKind: 'wasapi-loopback'});
		// Japanese capture-endpoint name / deviceName-only hint.
		expect(
			parseAudioShareOutput({id: '{mix2}', inputKind: 'wasapi-loopback', name: 'ステレオ ミキサー'}),
		).toMatchObject({group: 'capture', inputKind: 'hardware-loopback'});
	});
});
