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
	resetMixerMeterProofCountersForTest,
} from './MixerMeterProof';

describe('mixer meter proof counters (per surface)', () => {
	beforeEach(() => resetMixerMeterProofCountersForTest());

	it('counts each hop separately for settings vs call', () => {
		noteMixerLevelsReceived('settings', true, 1000);
		noteMixerLevelsReceived('settings', false, 1001);
		noteMixerMeterAccepted('settings', 'push', 1002);
		noteMixerMeterAccepted('settings', 'poll', 1003);
		noteMixerMeterDroppedInvisible('settings');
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
