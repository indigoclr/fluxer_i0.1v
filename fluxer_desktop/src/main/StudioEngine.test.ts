// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it, vi} from 'vitest';

vi.mock('electron', () => ({app: {getAppPath: () => '/tmp'}}));
vi.mock('@electron/common/Logger', () => ({
	createChildLogger: () => ({info: () => undefined, warn: () => undefined}),
}));

import {parseEngineEvent} from '@electron/main/StudioEngine';

describe('parseEngineEvent editor diagnostics', () => {
	it('parses editor-opened with visibility and stage diagnostics', () => {
		expect(
			parseEngineEvent(
				JSON.stringify({
					type: 'editor-opened',
					slotId: 'slot-1',
					name: 'Synth EQ',
					hwnd: 123,
					visible: true,
					diagnostics: 'stage=attached separated=true attached=0 size=800x600',
				}),
			),
		).toEqual({
			type: 'editor-opened',
			slotId: 'slot-1',
			name: 'Synth EQ',
			visible: true,
			diagnostics: 'stage=attached separated=true attached=0 size=800x600',
		});
	});

	it('parses editor-failed with its stage, never silently', () => {
		expect(
			parseEngineEvent(
				JSON.stringify({
					type: 'editor-failed',
					slotId: 'slot-1',
					stage: 'create-view',
					message: 'editor failed (stage=create-view): createView returned null',
				}),
			),
		).toEqual({
			type: 'editor-failed',
			slotId: 'slot-1',
			stage: 'create-view',
			message: 'editor failed (stage=create-view): createView returned null',
		});
	});

	it('parses the whole-path latency budget, not just plugin latency', () => {
		const event = parseEngineEvent(
			JSON.stringify({
				type: 'latency',
				totalSamples: 0,
				totalMs: 0,
				path: {
					captureRingMs: 15,
					engineBlockMs: 10,
					pluginMs: 0,
					compensationMs: 0,
					bridgeMs: 0,
					workletMs: 30,
					estimatedVoiceMs: 55,
					estimatedLiveMs: 55,
				},
				slots: [],
			}),
		);
		expect(event).toMatchObject({type: 'latency', path: {estimatedLiveMs: 55, bridgeMs: 0}});
	});

	it('keeps slotId on plain error events when present', () => {
		expect(parseEngineEvent(JSON.stringify({type: 'error', slotId: 's', message: 'm'}))).toEqual({
			type: 'error',
			message: 'm',
			slotId: 's',
		});
	});
});
