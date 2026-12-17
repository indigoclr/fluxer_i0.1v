// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {
	AUDIO_SHARE_OUTPUT_GROUPS,
	audioShareCandidateLabel,
	audioShareIsActive,
	audioShareOutputShareability,
	audioShareOutputCandidates,
	audioShareOutputValue,
	audioShareStatusLabel,
	isAudioShareOutputShareable,
	maxChannelPairStartForPlatform,
	parseAudioShareOutput,
	planRegionShareAudio,
	toAudioShareOutputSelection,
} from './AudioShareOutput';

describe('audio share designated output', () => {
	it('offers app outputs, IF loopback pairs and output devices', () => {
		const candidates = audioShareOutputCandidates({
			capture: [
				{id: '{if-loop}', name: 'Loopback In 1-2', inputKind: 'asio-loopback', hearsExclusiveDaw: true},
				{id: '{mic}', name: 'Microphone', inputKind: 'hardware-loopback'},
				{id: '{mix}', name: 'Stereo Mix', inputKind: 'wasapi-loopback'},
			],
			render: [{id: '{spk}', name: 'Speakers', inputKind: 'wasapi-loopback', isDefault: false}],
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
			'render-loopback:{spk}',
		]);
		expect(AUDIO_SHARE_OUTPUT_GROUPS.map(([group]) => group)).toEqual([
			'process-loopback',
			'capture',
			'render-loopback',
		]);
		// The render candidate carries its default-endpoint proof;
		// the persisted selection does not (it is volatile).
		const renderCandidate = candidates[3]!;
		expect(renderCandidate.isDefaultRenderEndpoint).toBe(false);
		expect('isDefaultRenderEndpoint' in toAudioShareOutputSelection(renderCandidate)).toBe(false);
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

	it('status label claims 共有中 only on proven send, never on enabled intent', () => {
		expect(audioShareStatusLabel({active: false, mode: 'proven', outputName: 'DAW'})).toBe('');
		expect(audioShareStatusLabel({active: true, mode: 'proven', outputName: 'DAW'})).toBe('共有中: DAW');
		for (const mode of ['proving', 'inactive', null, undefined]) {
			const label = audioShareStatusLabel({active: true, mode, outputName: 'DAW'});
			expect(label).toContain('共有開始待ち');
			expect(label).not.toContain('共有中');
		}
		expect(audioShareStatusLabel({active: true, mode: 'failed', outputName: 'DAW'})).toContain(
			'共有できていません',
		);
		expect(audioShareStatusLabel({active: true, mode: 'suppressed', outputName: 'DAW'})).toContain(
			'優先中',
		);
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
		// An unproven output-device designation is undesignated:
		// armed region audio publishes nothing through it.
		const render = {id: '{spk}', group: 'render-loopback', name: 'Speakers'};
		expect(planRegionShareAudio({audioShareEnabled: true, audioShareOutput: render}, true)).toEqual({
			audioShareEnabled: false,
			designated: null,
			includeDisplayAudio: false,
		});
		expect(isAudioShareOutputShareable(parseAudioShareOutput(render))).toBe(false);
		expect(audioShareIsActive({audioShareEnabled: true, audioShareOutput: render})).toBe(false);
		// Proven separation (default playback route + enumerated
		// non-default endpoint) shares through the same path.
		const candidates = audioShareOutputCandidates({
			capture: [],
			render: [{id: '{spk}', name: 'Speakers', inputKind: 'wasapi-loopback', isDefault: false}],
			processes: [],
		});
		const proven = {playbackRoute: 'default' as const, candidates};
		expect(isAudioShareOutputShareable(parseAudioShareOutput(render), proven)).toBe(true);
		expect(audioShareIsActive({audioShareEnabled: true, audioShareOutput: render}, proven)).toBe(true);
		expect(
			planRegionShareAudio({audioShareEnabled: false, audioShareOutput: render}, true, proven)
				.audioShareEnabled,
		).toBe(true);
		// Armed without a designated source publishes nothing.
		expect(planRegionShareAudio({audioShareEnabled: false, audioShareOutput: null}, true)).toEqual({
			audioShareEnabled: false,
			designated: null,
			includeDisplayAudio: false,
		});
	});
	it('output device shareability needs proven separation, with explicit reasons', () => {
		const render = parseAudioShareOutput({id: '{out-2}', group: 'render-loopback', name: 'IF Out 3-4'});
		const candidate = (isDefault?: boolean) =>
			audioShareOutputCandidates({
				capture: [],
				render: [
					{
						id: '{out-2}',
						name: 'IF Out 3-4',
						inputKind: 'wasapi-loopback',
						...(isDefault == null ? {} : {isDefault}),
					},
				],
				processes: [],
			});
		// Proven: default playback route + non-default endpoint.
		expect(
			audioShareOutputShareability(render, {playbackRoute: 'default', candidates: candidate(false)}),
		).toEqual({shareable: true, reason: null});
		expect(audioShareCandidateLabel(candidate(false)[0]!, {playbackRoute: 'default'})).toContain(
			'出力・再生先と別',
		);
		// Same as default endpoint: blocked, reason named.
		const same = audioShareOutputShareability(render, {
			playbackRoute: 'default',
			candidates: candidate(true),
		});
		expect(same.shareable).toBe(false);
		expect(same.reason).toContain('既定出力（再生先）そのもの');
		// Explicit playback device: identity unprovable, blocked.
		const explicit = audioShareOutputShareability(render, {
			playbackRoute: 'explicit',
			candidates: candidate(false),
		});
		expect(explicit.shareable).toBe(false);
		expect(explicit.reason).toContain('証明できません');
		expect(audioShareCandidateLabel(candidate(false)[0]!, {playbackRoute: 'explicit'})).toContain(
			'出力・共有不可',
		);
		// Missing enumeration / missing default flag: blocked.
		expect(
			audioShareOutputShareability(render, {playbackRoute: 'default', candidates: []}).shareable,
		).toBe(false);
		expect(
			audioShareOutputShareability(render, {playbackRoute: 'default', candidates: candidate()})
				.shareable,
		).toBe(false);
		// App output / IF pair need no such proof.
		expect(
			audioShareOutputShareability(
				parseAudioShareOutput({id: '{if}', group: 'capture', name: 'Loopback'}),
			).shareable,
		).toBe(true);
	});

	it('Stereo Mix capture has no separation proof and never shares direct', () => {
		// Stereo Mix mirrors a render mix (own playback included):
		// blocked on every playback route, by name, including
		// behind a generic display name (deviceName identity).
		for (const raw of [
			{id: '{mix}', group: 'capture', inputKind: 'wasapi-loopback', name: 'Stereo Mix (Realtek)'},
			{id: '{mix}', group: 'capture', inputKind: 'wasapi-loopback', name: 'ステレオ ミキサー'},
			{id: '{mix}', group: 'capture', inputKind: 'wasapi-loopback', name: 'What U Hear'},
			{id: '{mix}', group: 'capture', inputKind: 'wasapi-loopback', name: 'In1', deviceName: 'Stereo Mix (Realtek)'},
			{id: '{mix}', inputKind: 'wasapi-loopback', name: 'Stereo Mix'},
		]) {
			const selection = parseAudioShareOutput(raw);
			expect(selection?.group).toBe('capture');
			for (const playbackRoute of ['default', 'explicit', 'unknown'] as const) {
				const verdict = audioShareOutputShareability(selection, {playbackRoute});
				expect(verdict.shareable).toBe(false);
				expect(verdict.reason).toContain('分離を証明できず');
			}
			expect(audioShareIsActive({audioShareEnabled: true, audioShareOutput: raw})).toBe(false);
			expect(
				planRegionShareAudio({audioShareEnabled: true, audioShareOutput: raw}, true).designated,
			).toBeNull();
		}
		// deviceName identity round-trips through parse.
		expect(
			parseAudioShareOutput({id: '{mix}', group: 'capture', name: 'In1', deviceName: 'Stereo Mix'})?.deviceName,
		).toBe('Stereo Mix');
		// Candidate label names it unshareable up front.
		const candidates = audioShareOutputCandidates({
			capture: [
				{id: '{mix}', name: 'Stereo Mix', inputKind: 'wasapi-loopback'},
				{id: '{if}', name: 'Loopback 1-2 (TotalMix)', inputKind: 'wasapi-loopback'},
			],
			render: [],
			processes: [],
		});
		expect(audioShareCandidateLabel(candidates[0]!)).toContain('共有不可・分離証明なし');
		expect(audioShareCandidateLabel(candidates[1]!)).not.toContain('共有不可');
		// Named IF/TotalMix pair still shares (user routing).
		expect(
			audioShareOutputShareability(
				parseAudioShareOutput({id: '{if}', group: 'capture', name: 'Loopback 1-2 (TotalMix)'}),
			).shareable,
		).toBe(true);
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

describe('TotalMix ordinary-name IF pair candidate', () => {
	it('keeps the 2ch RME pair (hardware-loopback + wasapi-loopback kind) shareable', () => {
		// Exact shape classifyWindowsEndpoint+captureShareInput
		// now emit for 'Analog 1+2 (RME Fireface UCX)': TotalMix
		// loopback does not rename the WDM endpoint.
		const candidates = audioShareOutputCandidates({
			capture: [
				{
					id: '{rme-an12}',
					name: 'Analog 1+2 (RME Fireface UCX)',
					channels: 2,
					kind: 'wasapi-loopback',
					inputKind: 'hardware-loopback',
					group: 'capture',
				},
			],
			render: [],
			processes: [],
		});
		expect(candidates).toHaveLength(1);
		expect(isAudioShareOutputShareable(toAudioShareOutputSelection(candidates[0]!))).toBe(true);
	});
});

describe('brand-unknown IF candidate (04)', () => {
	it('warning-bearing other is selectable+labelled; unwarned other excluded', () => {
		const candidates = audioShareOutputCandidates({capture: [
			{id: '{xyz}', name: 'Analog 1+2 (XYZ)', channels: 2, kind: 'other', inputKind: 'hardware-loopback', group: 'capture', shareCandidateWarning: 'ブランド不明・IF側Loopback要確認'},
			{id: '{mono}', name: 'Analog 1 (XYZ)', channels: 1, kind: 'other', inputKind: 'hardware-loopback', group: 'capture'},
		], render: [], processes: []});
		expect(candidates.map((c) => c.id)).toEqual(['{xyz}']);
		expect(audioShareCandidateLabel(candidates[0]!)).toContain('⚠ブランド不明');
		// Proof gate unchanged: capture shareability as before,
		// engine proof/capture/silence still decide sounding.
		expect(isAudioShareOutputShareable(toAudioShareOutputSelection(candidates[0]!))).toBe(true);
		expect(toAudioShareOutputSelection(candidates[0]!)).not.toHaveProperty('shareCandidateWarning');
	});
});
