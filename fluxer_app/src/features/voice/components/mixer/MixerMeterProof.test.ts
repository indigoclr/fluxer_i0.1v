// SPDX-License-Identifier: AGPL-3.0-or-later

import {readFileSync} from 'node:fs';
import {beforeEach, describe, expect, it} from 'vitest';
import {formatAudioDebugValue} from '../../studio/AudioDebugFormat';
import {
	getMixerMeterProofCounters,
	mixerMeterProofDebugSection,
	mixerMeterProofHop,
	noteMixerLevelsReceived,
	noteMixerMeterAccepted,
	noteMixerMeterDroppedInvisible,
	noteMixerMeterRendered,
	noteMixerMeterUnmounted,
	noteMixerMeterVisibility,
	resetMixerMeterProofCountersForTest,
} from './MixerMeterProof';

describe('mixer meter proof counters (per surface)', () => {
	beforeEach(() => resetMixerMeterProofCountersForTest());

	it('counts each hop separately for settings vs call', () => {
		noteMixerLevelsReceived('settings', true, 1000);
		noteMixerLevelsReceived('settings', false, 1001);
		noteMixerMeterAccepted('settings', 'push', 1002);
		noteMixerMeterAccepted('settings', 'poll', 1003);
		noteMixerMeterDroppedInvisible('settings', 1003);
		noteMixerMeterRendered('settings', -12.5, 1004);
		noteMixerMeterRendered('settings', -20, 1005);
		noteMixerLevelsReceived('call', true, 1006);

		const counters = getMixerMeterProofCounters();
		expect(counters.settings).toEqual({
			levelsReceived: 2,
			levelsInvalid: 1,
			pushAccepted: 1,
			pollAccepted: 1,
			droppedInvisible: 1,
			framesRendered: 2,
			lastReceivedAtMs: 1001,
			lastPushAcceptedAtMs: 1002,
			lastRenderedAtMs: 1005,
			maxRenderedPeakDb: -12.5,
			lastDroppedInvisibleAtMs: 1003,
			mountedStrips: 0,
			visibleStrips: 0,
			hiddenStrips: 0,
			visibleTransitions: 0,
			hiddenTransitions: 0,
			lastVisibleAtMs: null,
			lastHiddenAtMs: null,
		});
		// Call surface untouched by settings activity.
		expect(counters.call.levelsReceived).toBe(1);
		expect(counters.call.pushAccepted).toBe(0);
		expect(counters.call.framesRendered).toBe(0);
		expect(counters.call.maxRenderedPeakDb).toBeNull();
	});

	it('returns copies, not live counter objects', () => {
		noteMixerLevelsReceived('settings', true, 1);
		const snapshot = getMixerMeterProofCounters();
		snapshot.settings.levelsReceived = 999;
		expect(getMixerMeterProofCounters().settings.levelsReceived).toBe(1);
	});

	it('hop judgment stays readable through the debug sanitizer, never other', () => {
		// Executing the aggregation destination path: the old
		// preformatted Japanese line collapsed to `other` here.
		noteMixerLevelsReceived('settings', true, 1);
		noteMixerMeterAccepted('settings', 'push', 2);
		noteMixerMeterRendered('settings', -6, 3);
		noteMixerLevelsReceived('call', true, 4);
		noteMixerMeterAccepted('call', 'poll', 5);
		const counters = getMixerMeterProofCounters();
		expect(mixerMeterProofHop(counters.settings)).toBe('rendered');
		// Poll acceptance alone never proves the push path.
		expect(mixerMeterProofHop(counters.call)).toBe('poll-only');
		const text = formatAudioDebugValue(mixerMeterProofDebugSection(counters), 6_000);
		expect(text).toContain('settingsHop=rendered');
		expect(text).toContain('callHop=poll-only');
		expect(text).toContain('levelsReceived=1');
		expect(text).toContain('framesRendered=1');
		expect(text).toContain('maxRenderedPeakDb=-6');
		expect(text).not.toContain('=other');
	});

	it('hop judgment names each broken hop', () => {
		const base = getMixerMeterProofCounters().settings;
		expect(mixerMeterProofHop(base)).toBe('no-receipt');
		expect(mixerMeterProofHop({...base, levelsReceived: 1})).toBe('received-not-accepted');
		expect(mixerMeterProofHop({...base, levelsReceived: 1, pushAccepted: 1})).toBe(
			'accepted-not-rendered',
		);
	});
});

// Mechanical wiring checks: the settings root appears after the
// profile loads, so visibility must bind through the callback ref
// on every root branch — a mount-effect bind over ref.current is
// the exact latch that killed the settings meter.
describe('settings/call meter visibility wiring', () => {
	const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
	const studioTab = () => read('../../../user/components/modals/tabs/StudioTab.tsx');
	const panel = () => read('./StudioMixerPanel.tsx');
	const channelStrip = () => read('./ChannelStrip.tsx');
	const debugPopup = () => read('../../../ui/action_menu/items/AudioDebugMenuSection.tsx');

	it('settings tab binds visibility via callback ref on all roots, never a mount effect', () => {
		const source = studioTab();
		expect(source).toContain('createDynamicDisplayRef(setDisplayVisible)');
		expect(source).not.toContain('observeDynamicDisplay(rootRef.current');
		// Loading / error / no-api / loaded roots all carry the ref.
		expect(source.match(/ref=\{rootCallbackRef\}/g)?.length).toBe(4);
		// Fail-closed until first observation, then metersVisible
		// follows the observed visibility of the visible tab.
		expect(source).toContain('useState(false)');
		expect(source).toContain('metersVisible: mixerVisible && displayVisible');
		// Proof readout off the active surface (2026-12-18 user
		// instruction); the debug popup is its only home.
		expect(source).not.toContain('MixerMeterProofLine');
	});

	it('call panel uses the same callback-ref binding, proof labels off-surface', () => {
		const source = panel();
		expect(source).toContain('createDynamicDisplayRef(setDisplayVisible)');
		expect(source).not.toContain('observeDynamicDisplay(panelRef.current');
		expect(source).toContain('ref={panelCallbackRef}');
		expect(source).toContain('metersVisible: displayVisible');
		expect(source).not.toContain('MixerMeterProofLine');
		expect(source).not.toContain('voice.mixer.audio-share-proof-status');
		expect(source).not.toContain('studioAudioShareProofChipText');
		const debug = debugPopup();
		expect(debug).toContain("safeSection('メーター証明'");
		expect(debug).toContain("safeSection('分離証明・抑止'");
		// Structured sections only: preformatted proof lines
		// sanitize to `other` at the destination.
		expect(debug).toContain('mixerMeterProofDebugSection');
		expect(debug).toContain('studioAudioShareProofDebugSection');
		expect(debug).not.toContain('formatMixerMeterProofCounters');
		expect(debug).not.toContain('formatStudioAudioShareProof');
		expect(debug).not.toContain('formatStudioSuppression');
		expect(debug).not.toContain('studioAudioShareProofChipText');
	});

	it('strip bank counts received payloads and meters count accept/drop/render per surface', () => {
		const source = channelStrip();
		expect(source).toContain('noteMixerLevelsReceived(meterSurface, publishMixerLevels(raw))');
		expect(source).toContain("accept(select(levels), 'push')");
		expect(source).toContain("accept(levelsDb, 'poll')");
		expect(source).toContain('noteMixerMeterDroppedInvisible(surface)');
		expect(source).toContain('noteMixerMeterRendered(');
		expect(source).toContain("surface={props.popoverSurface ?? 'call'}");
	});
});

describe('meter visibility positions (.95)', () => {
	beforeEach(() => resetMixerMeterProofCountersForTest());
	it('hidden after last render with no visible since reads as hidden, not stuck', () => {
		noteMixerMeterVisibility('call', 'strip-a', true, 1000);
		noteMixerMeterRendered('call', -12, 2000);
		noteMixerMeterVisibility('call', 'strip-a', false, 3000);
		noteMixerMeterDroppedInvisible('call', 9000);
		const counters = getMixerMeterProofCounters().call;
		expect(counters).toMatchObject({
			mountedStrips: 1, visibleStrips: 0, hiddenStrips: 1,
			visibleTransitions: 1, hiddenTransitions: 1,
			lastVisibleAtMs: 1000, lastHiddenAtMs: 3000,
			lastRenderedAtMs: 2000, lastDroppedInvisibleAtMs: 9000,
		});
		const strip = readFileSync(new URL('./ChannelStrip.tsx', import.meta.url), 'utf8');
		expect(strip).toContain('noteMixerMeterVisibility(surface, stripId, visible)');
		expect(strip).toContain('noteMixerMeterUnmounted(stripId)');
		// The gate observer binds before the synchronous poll
		// accept, so a strip mounted hidden cannot count a poll
		// acceptance/render before its first visibility report.
		expect(strip.indexOf('observeDynamicDisplay(rootRef.current')).toBeLessThan(
			strip.indexOf("accept(levelsDb, 'poll')"),
		);
	});

	it('one strip hiding does not stamp the surface hidden while others stay visible', () => {
		// Regression: raw per-strip transitions summed per surface
		// stamped lastHiddenAtMs after the last render here, so a
		// surface with a visible strip read as simply hidden.
		noteMixerMeterVisibility('call', 'strip-a', true, 1000);
		noteMixerMeterVisibility('call', 'strip-b', true, 1000);
		noteMixerMeterRendered('call', -12, 2000);
		noteMixerMeterVisibility('call', 'strip-a', false, 3000);
		expect(getMixerMeterProofCounters().call).toMatchObject({
			mountedStrips: 2, visibleStrips: 1, hiddenStrips: 1,
			visibleTransitions: 1, hiddenTransitions: 0,
			lastVisibleAtMs: 1000, lastHiddenAtMs: null,
		});
		// Only the last visible strip hiding flips the surface.
		noteMixerMeterVisibility('call', 'strip-b', false, 4000);
		expect(getMixerMeterProofCounters().call).toMatchObject({
			visibleStrips: 0, hiddenStrips: 2,
			hiddenTransitions: 1, lastHiddenAtMs: 4000,
		});
	});

	it('unmounting the last visible strip stamps hidden; hidden unmount does not', () => {
		// Regression: unmount reported nothing, so closing a
		// visible surface left lastVisibleAtMs after the last
		// render with no hidden stamp — the stuck reading.
		noteMixerMeterVisibility('settings', 'strip-a', true, 1000);
		noteMixerMeterVisibility('settings', 'strip-b', false, 1000);
		noteMixerMeterRendered('settings', -12, 2000);
		noteMixerMeterUnmounted('strip-b', 3000);
		expect(getMixerMeterProofCounters().settings).toMatchObject({
			mountedStrips: 1, visibleStrips: 1, hiddenStrips: 0,
			hiddenTransitions: 0, lastHiddenAtMs: null,
		});
		noteMixerMeterUnmounted('strip-a', 4000);
		expect(getMixerMeterProofCounters().settings).toMatchObject({
			mountedStrips: 0, visibleStrips: 0, hiddenStrips: 0,
			hiddenTransitions: 1, lastHiddenAtMs: 4000,
		});
		// Unknown / double unmount is a no-op, not a transition.
		noteMixerMeterUnmounted('strip-a', 5000);
		expect(getMixerMeterProofCounters().settings.hiddenTransitions).toBe(1);
	});

	it('duplicate initial reports and surface moves do not invent transitions', () => {
		// Effect re-runs (channel-count/surface change) create a
		// fresh observer that re-reports the initial state.
		noteMixerMeterVisibility('call', 'strip-a', true, 1000);
		noteMixerMeterVisibility('call', 'strip-a', true, 2000);
		expect(getMixerMeterProofCounters().call).toMatchObject({
			mountedStrips: 1, visibleStrips: 1,
			visibleTransitions: 1, lastVisibleAtMs: 1000,
		});
		// Moving surfaces deregisters from the old one.
		noteMixerMeterVisibility('settings', 'strip-a', true, 3000);
		expect(getMixerMeterProofCounters().call).toMatchObject({
			mountedStrips: 0, visibleStrips: 0,
			hiddenTransitions: 1, lastHiddenAtMs: 3000,
		});
		expect(getMixerMeterProofCounters().settings).toMatchObject({
			mountedStrips: 1, visibleStrips: 1,
			visibleTransitions: 1, lastVisibleAtMs: 3000,
		});
	});

	it('a surface mounted fully hidden reads hidden from counts, without transitions', () => {
		noteMixerMeterVisibility('call', 'strip-a', false, 1000);
		noteMixerMeterVisibility('call', 'strip-b', false, 1000);
		expect(getMixerMeterProofCounters().call).toMatchObject({
			mountedStrips: 2, visibleStrips: 0, hiddenStrips: 2,
			visibleTransitions: 0, hiddenTransitions: 0,
			lastVisibleAtMs: null, lastHiddenAtMs: null,
		});
		noteMixerMeterVisibility('call', 'strip-b', true, 2000);
		expect(getMixerMeterProofCounters().call).toMatchObject({
			visibleStrips: 1, hiddenStrips: 1,
			visibleTransitions: 1, lastVisibleAtMs: 2000,
		});
	});
});
