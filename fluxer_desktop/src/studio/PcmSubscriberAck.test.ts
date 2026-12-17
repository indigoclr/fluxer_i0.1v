// SPDX-License-Identifier: AGPL-3.0-or-later

import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {describe, expect, it} from 'vitest';

import {expectedPcmSubscriberRole, PcmSubscriberRegistry} from '@electron/studio/PcmSubscriberAck';

const voiceFrame = {bus: 1, claimKind: 'voice'};
const micTestFrame = {bus: 1, claimKind: 'mic-test'};
const monitorFrame = {bus: 1, claimKind: 'monitor', localMonitor: true};
const shareFrame = {bus: 2, claimKind: 'voice'};
const discordFrame = {bus: 252, claimKind: 'discord'};

describe('same-window subscriber identity binding', () => {
	it('expected role follows claimKind/bus, ambiguous bus-1 binds nothing', () => {
		expect(expectedPcmSubscriberRole(voiceFrame)).toBe('voice-bridge');
		expect(expectedPcmSubscriberRole(micTestFrame)).toBe('mic-test');
		expect(expectedPcmSubscriberRole(monitorFrame)).toBe('local-monitor');
		expect(expectedPcmSubscriberRole(shareFrame)).toBe('voice-bridge');
		expect(expectedPcmSubscriberRole(discordFrame)).toBe('local-monitor');
		expect(expectedPcmSubscriberRole({bus: 252, claimKind: 'voice'})).toBe('local-monitor');
		expect(expectedPcmSubscriberRole({bus: 1})).toBeNull();
		expect(expectedPcmSubscriberRole({bus: 1, localMonitor: true})).toBe('local-monitor');
		expect(expectedPcmSubscriberRole({bus: 1, claimKind: 'discord'})).toBeNull();
		expect(expectedPcmSubscriberRole(null)).toBeNull();
	});

	it('wrong-role acceptance is evidence, never proof (monitor/mic-test cannot prove voice)', () => {
		const registry = new PcmSubscriberRegistry();
		registry.subscribe(() => false, {role: 'voice-bridge'}); // dead bridge rejects
		registry.subscribe(() => true, {role: 'local-monitor'}); // live Monitor player
		registry.subscribe(() => true, {role: 'mic-test'}); // live mic-test return
		const result = registry.dispatch(voiceFrame);
		expect(result.outcome).toBe('allRejected');
		expect(result.wrongRoleAccepted).toBe(2);
		// And the bridge cannot prove the mic test / monitor.
		expect(registry.dispatch(micTestFrame).outcome).toBe('accepted');
		const deadMic = new PcmSubscriberRegistry();
		deadMic.subscribe(() => true, {role: 'voice-bridge'});
		deadMic.subscribe(() => false, {role: 'mic-test'});
		expect(deadMic.dispatch(micTestFrame)).toMatchObject({
			outcome: 'allRejected',
			wrongRoleAccepted: 1,
		});
		expect(deadMic.dispatch(monitorFrame)).toMatchObject({
			outcome: 'noSubscriber',
			wrongRoleAccepted: 1,
		});
	});

	it('superseded same-role subscriber cannot ack for its replacement', () => {
		const registry = new PcmSubscriberRegistry();
		const stale = registry.subscribe(() => true, {role: 'voice-bridge'});
		registry.subscribe(() => false, {role: 'voice-bridge'}); // replacement, dead
		expect(registry.dispatch(voiceFrame)).toMatchObject({
			outcome: 'allRejected',
			supersededAccepted: 1,
		});
		expect(registry.dispatch(shareFrame).outcome).toBe('allRejected');
		// Unsubscribing the stale entry changes nothing; the
		// replacement alone decides once it accepts.
		stale();
		const live = new PcmSubscriberRegistry();
		live.subscribe(() => true, {role: 'mic-test'});
		const off = live.subscribe(() => true, {role: 'mic-test'});
		expect(live.dispatch(micTestFrame)).toMatchObject({
			outcome: 'accepted',
			supersededAccepted: 1,
		});
		off();
		// Replacement gone: the superseded subscriber stays
		// stale, it does not regain ack authority.
		expect(live.dispatch(micTestFrame)).toMatchObject({
			outcome: 'noSubscriber',
			supersededAccepted: 1,
		});
	});

	it('unbound legacy subscriber is unproven only; bound outcomes keep H-2 classes', () => {
		const legacy = new PcmSubscriberRegistry();
		legacy.subscribe(() => true);
		expect(legacy.dispatch(voiceFrame)).toMatchObject({
			outcome: 'unprovenVoid',
			unboundAccepted: 1,
		});
		const empty = new PcmSubscriberRegistry();
		expect(empty.dispatch(voiceFrame).outcome).toBe('noSubscriber');
		const throwing = new PcmSubscriberRegistry();
		throwing.subscribe(
			() => {
				throw new Error('dead');
			},
			{role: 'local-monitor'},
		);
		throwing.subscribe(() => true, {role: 'voice-bridge'});
		expect(throwing.dispatch(discordFrame)).toMatchObject({
			outcome: 'allExceptions',
			subscriberExceptions: 1,
			wrongRoleAccepted: 1,
		});
		const voidBound = new PcmSubscriberRegistry();
		voidBound.subscribe(() => undefined, {role: 'voice-bridge'});
		expect(voidBound.dispatch(voiceFrame).outcome).toBe('unprovenVoid');
	});

	it('preload + renderer wiring: identity declared at every subscribe site', () => {
		const here = dirname(fileURLToPath(import.meta.url));
		const preload = readFileSync(join(here, '../preload/index.ts'), 'utf8').replace(/\r\n/g, '\n');
		expect(preload).toContain('new PcmSubscriberRegistry()');
		expect(preload).toContain('studioPcmSubscribers.dispatch(frame)');
		expect(preload).toContain('batch.wrongRoleAccepted += result.wrongRoleAccepted');
		const app = join(here, '../../../fluxer_app/src');
		expect(
			readFileSync(join(app, 'features/voice/studio/StudioPcmBridge.ts'), 'utf8').replace(/\r\n/g, '\n'),
		).toContain("{role: 'voice-bridge'}");
		expect(
			readFileSync(join(app, 'features/voice/studio/StudioLocalMonitor.ts'), 'utf8').replace(/\r\n/g, '\n'),
		).toContain("{role: 'local-monitor'}");
		expect(
			readFileSync(
				join(app, 'features/user/components/modals/tabs/hooks/StudioFinalOutputMonitor.ts'),
				'utf8',
			).replace(/\r\n/g, '\n'),
		).toContain("{role: 'mic-test'}");
	});
});
