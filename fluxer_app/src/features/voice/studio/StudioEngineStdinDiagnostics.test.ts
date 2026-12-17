// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	STUDIO_ENGINE_STDIN_COUNTER_KEYS,
	STUDIO_STDIN_PENDING_MAX,
	type StudioEngineStdinCounters,
} from '@fluxer/desktop_ipc/src/StudioEngineStdinContract';
import {describe, expect, it} from 'vitest';

import {engineMaterialKey} from '@app/features/voice/components/mixer/MixerRenderStability';
import {
	formatStudioEngineStdinDiagnostics,
	readStudioEngineStdin,
} from '@app/features/voice/studio/StudioEngineStdinDiagnostics';

function counters(
	overrides: Partial<StudioEngineStdinCounters> = {},
): StudioEngineStdinCounters {
	return {
		...(Object.fromEntries(
			STUDIO_ENGINE_STDIN_COUNTER_KEYS.map((key) => [key, 0]),
		) as Record<(typeof STUDIO_ENGINE_STDIN_COUNTER_KEYS)[number], number>),
		blockedNow: false,
		...overrides,
	};
}

/** A wedged engine mid-fader-drag: one backpressure episode,
 * latest configure held, stale snapshots coalesced away. */
function wedged(): StudioEngineStdinCounters {
	return counters({
		linesWritten: 412,
		backpressureEvents: 2,
		drainRecoveries: 1,
		configureCoalesced: 137,
		activityCoalesced: 3,
		editorCoalesced: 2,
		pendingNow: 2,
		pendingCharsNow: 18_204,
		blockedNow: true,
	});
}

describe('readStudioEngineStdin', () => {
	it('absent, malformed and ok stay distinct', () => {
		expect(readStudioEngineStdin(undefined)).toEqual({kind: 'absent'});
		expect(readStudioEngineStdin(null)).toEqual({kind: 'malformed'});
		expect(readStudioEngineStdin([])).toEqual({kind: 'malformed'});
		expect(readStudioEngineStdin({})).toEqual({kind: 'malformed'});
		expect(readStudioEngineStdin(counters()).kind).toBe('ok');
		expect(readStudioEngineStdin(wedged()).kind).toBe('ok');
	});

	it('every counter is required: a dropped or renamed one is malformed, never zero-filled', () => {
		for (const key of [...STUDIO_ENGINE_STDIN_COUNTER_KEYS, 'blockedNow']) {
			const missing = {...wedged()} as Record<string, unknown>;
			delete missing[key];
			expect(readStudioEngineStdin(missing).kind, key).toBe('malformed');
		}
		const renamed = {...wedged()} as Record<string, unknown>;
		renamed.configureDropped = renamed.configureCoalesced;
		delete renamed.configureCoalesced;
		expect(readStudioEngineStdin(renamed).kind).toBe('malformed');
	});

	it('negative, NaN, fractional, string and non-boolean blocked are malformed', () => {
		for (const bad of [
			counters({linesWritten: -1}),
			counters({configureCoalesced: Number.NaN}),
			counters({pendingCharsNow: 1.5, pendingNow: 1}),
			{...counters(), linesWritten: '412'},
			{...counters(), blockedNow: 'yes'},
			{...counters(), blockedNow: 1},
		]) {
			expect(readStudioEngineStdin(bad).kind).toBe('malformed');
		}
	});

	it('writer-impossible states are malformed; adjacent legal rows stay ok', () => {
		// Pending past the hard bound (4 snapshots + editor cap).
		expect(
			readStudioEngineStdin(
				counters({pendingNow: STUDIO_STDIN_PENDING_MAX + 1, pendingCharsNow: 100}),
			).kind,
		).toBe('malformed');
		expect(
			readStudioEngineStdin(
				counters({pendingNow: STUDIO_STDIN_PENDING_MAX, pendingCharsNow: 100}),
			).kind,
		).toBe('ok');
		// Chars are zero exactly when the tail is empty.
		expect(readStudioEngineStdin(counters({pendingCharsNow: 10})).kind).toBe('malformed');
		expect(readStudioEngineStdin(counters({pendingNow: 1})).kind).toBe('malformed');
		// A write failure keeps a line pending while unblocked: legal.
		expect(
			readStudioEngineStdin(counters({pendingNow: 1, pendingCharsNow: 10, writeFailures: 1}))
				.kind,
		).toBe('ok');
		// Drain only closes a counted episode; blocked is an open one.
		expect(
			readStudioEngineStdin(counters({backpressureEvents: 1, drainRecoveries: 2})).kind,
		).toBe('malformed');
		expect(readStudioEngineStdin(counters({blockedNow: true})).kind).toBe('malformed');
		expect(
			readStudioEngineStdin(
				counters({backpressureEvents: 1, drainRecoveries: 1, blockedNow: true}),
			).kind,
		).toBe('malformed');
		// Blocked with an empty tail (the backpressured line was the
		// last one) and a detach-cleared episode are both legal.
		expect(readStudioEngineStdin(counters({backpressureEvents: 1, blockedNow: true})).kind).toBe(
			'ok',
		);
		expect(readStudioEngineStdin(counters({backpressureEvents: 2, drainRecoveries: 1})).kind).toBe(
			'ok',
		);
	});

	it('extra future fields do not break the read', () => {
		expect(readStudioEngineStdin({...wedged(), futureCounter: 7}).kind).toBe('ok');
	});
});

describe('formatStudioEngineStdinDiagnostics', () => {
	it('unknowns are named, not zeros', () => {
		expect(formatStudioEngineStdinDiagnostics(undefined)).toContain('未読込');
		expect(formatStudioEngineStdinDiagnostics({kind: 'absent'})).toContain('未取得（mainが未対応）');
		expect(formatStudioEngineStdinDiagnostics({kind: 'malformed'})).toContain('応答不正');
	});

	it('idle zeros show the core hop and hide rare sub-counters', () => {
		const text = formatStudioEngineStdinDiagnostics({kind: 'ok', counters: counters()});
		expect(text).toContain('送信0行・詰まり0・回復0・現在 待機0件（0文字）・正常');
		expect(text).toContain('最新のみ保持 設定0・活動0・エディタ0・最前面0・ping0');
		expect(text).not.toContain('拒否');
		expect(text).not.toContain('破棄');
		expect(text).not.toContain('書込失敗');
		expect(text).not.toContain('古い取得値');
	});

	it('a wedged engine names pending, unread and per-kind coalescing', () => {
		const text = formatStudioEngineStdinDiagnostics({kind: 'ok', counters: wedged()}, true);
		expect(text).toContain('古い取得値');
		expect(text).toContain('送信412行・詰まり2・回復1・現在 待機2件（18204文字）・engine未読');
		expect(text).toContain('最新のみ保持 設定137・活動3・エディタ2');
	});

	it('moved refusals, failures and discards all name themselves', () => {
		const text = formatStudioEngineStdinDiagnostics({
			kind: 'ok',
			counters: counters({
				editorOverflowRejected: 2,
				writeFailures: 3,
				pendingDiscardedOnShutdown: 4,
				pendingDiscardedOnGenerationEnd: 5,
				rejectedAfterShutdown: 6,
				rejectedWithoutEngine: 7,
			}),
		});
		for (const label of [
			'エディタ上限拒否2',
			'書込失敗3',
			'終了時破棄4',
			'世代終了破棄5',
			'終了後拒否6',
			'engineなし拒否7',
		]) {
			expect(text).toContain(label);
		}
	});

	it('volatile pending/blocked motion keeps the same line count (がたつき)', () => {
		// Pending and blocked flip at tick rate while an engine
		// wedges and recovers; both fields are always present in
		// the same position, so the block never gains or loses a
		// logical line. Cumulative sub-counters only ever appear once.
		const lineCounts = [counters(), wedged(), counters({linesWritten: 500, backpressureEvents: 2, drainRecoveries: 2, configureCoalesced: 137})].map(
			(value) => formatStudioEngineStdinDiagnostics({kind: 'ok', counters: value}).split('\n').length,
		);
		expect(new Set(lineCounts).size).toBe(1);
	});

	it('moving stdin counters never move the settings material key (がたつき)', () => {
		// stdinBackpressure rides engine status, which the settings
		// tab also polls: the material key is an explicit field
		// list, so per-second counter motion cannot re-render the tab.
		const base = {running: true, ready: true};
		const a = {...base, stdinBackpressure: counters()};
		const b = {...base, stdinBackpressure: wedged()};
		expect(engineMaterialKey(a)).toBe(engineMaterialKey(b));
	});
});
