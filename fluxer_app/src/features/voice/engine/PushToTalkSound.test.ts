// SPDX-License-Identifier: AGPL-3.0-or-later
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {waitForStudioFakeTime} from '../../../../test/studio-bridge-fake-time';
import {
	clampPushToTalkSoundVolumePercent,
	PUSH_TO_TALK_SOUND_DEFAULT_VOLUME_PERCENT,
	PUSH_TO_TALK_TONES,
	PushToTalkSoundPlayer,
	type PushToTalkSoundSettings,
	pushToTalkSoundPeakGain,
} from './PushToTalkSound';

class FakeAudioParam {
	value = 0;
	readonly setValueAtTime = vi.fn((value: number) => {
		this.value = value;
	});
	readonly linearRampToValueAtTime = vi.fn();
	readonly exponentialRampToValueAtTime = vi.fn();
	readonly cancelScheduledValues = vi.fn();
}

class FakeOscillator {
	type = '';
	readonly frequency = new FakeAudioParam();
	readonly connect = vi.fn();
	readonly disconnect = vi.fn();
	readonly start = vi.fn();
	readonly stop = vi.fn();
	onended: (() => void) | null = null;
}

class FakeGain {
	readonly gain = new FakeAudioParam();
	readonly connect = vi.fn();
	readonly disconnect = vi.fn();
}

class FakeAudioContext {
	state: AudioContextState = 'running';
	currentTime = 10;
	readonly destination = {kind: 'destination'};
	readonly oscillators: Array<FakeOscillator> = [];
	readonly gains: Array<FakeGain> = [];
	readonly resume = vi.fn(async () => {
		this.state = 'running';
	});
	readonly setSinkId = vi.fn(async (_sinkId: string) => undefined);

	createOscillator(): FakeOscillator {
		const oscillator = new FakeOscillator();
		this.oscillators.push(oscillator);
		return oscillator;
	}

	createGain(): FakeGain {
		const gain = new FakeGain();
		this.gains.push(gain);
		return gain;
	}
}

function makePlayer(settings: PushToTalkSoundSettings, configureContext?: (context: FakeAudioContext) => void) {
	const contexts: Array<FakeAudioContext> = [];
	const player = new PushToTalkSoundPlayer({
		createContext: () => {
			const context = new FakeAudioContext();
			configureContext?.(context);
			contexts.push(context);
			return context as unknown as AudioContext;
		},
		getSettings: () => settings,
	});
	return {player, contexts};
}

const enabledSettings = (): PushToTalkSoundSettings => ({
	enabled: true,
	volumePercent: PUSH_TO_TALK_SOUND_DEFAULT_VOLUME_PERCENT,
	outputDeviceId: 'default',
});

describe('push-to-talk sound', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(1_000_000);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('clamps volume and maps it to a modest peak gain', () => {
		expect(clampPushToTalkSoundVolumePercent(-5)).toBe(0);
		expect(clampPushToTalkSoundVolumePercent(250)).toBe(100);
		expect(clampPushToTalkSoundVolumePercent(Number.NaN)).toBe(PUSH_TO_TALK_SOUND_DEFAULT_VOLUME_PERCENT);
		expect(pushToTalkSoundPeakGain(0)).toBe(0);
		expect(pushToTalkSoundPeakGain(100)).toBeCloseTo(0.6);
		// Default volume peaks around -18 dBFS.
		expect(pushToTalkSoundPeakGain(PUSH_TO_TALK_SOUND_DEFAULT_VOLUME_PERCENT)).toBeGreaterThan(0.1);
		expect(pushToTalkSoundPeakGain(PUSH_TO_TALK_SOUND_DEFAULT_VOLUME_PERCENT)).toBeLessThan(0.15);
	});

	it('plays distinct rising on and falling off tones to the local destination only', () => {
		const {player, contexts} = makePlayer(enabledSettings());
		player.play('on');
		vi.advanceTimersByTime(200);
		player.play('off');

		expect(contexts).toHaveLength(1);
		const [onOsc, offOsc] = contexts[0].oscillators;
		expect(onOsc.frequency.setValueAtTime).toHaveBeenCalledWith(PUSH_TO_TALK_TONES.on.startHz, 10);
		expect(onOsc.frequency.exponentialRampToValueAtTime).toHaveBeenCalledWith(
			PUSH_TO_TALK_TONES.on.endHz,
			10 + PUSH_TO_TALK_TONES.on.durationMs / 1000,
		);
		expect(PUSH_TO_TALK_TONES.on.endHz).toBeGreaterThan(PUSH_TO_TALK_TONES.on.startHz);
		expect(offOsc.frequency.setValueAtTime).toHaveBeenCalledWith(PUSH_TO_TALK_TONES.off.startHz, 10);
		expect(PUSH_TO_TALK_TONES.off.endHz).toBeLessThan(PUSH_TO_TALK_TONES.off.startHz);
		// Master output gain connects straight to the hardware destination.
		expect(contexts[0].gains[0].connect).toHaveBeenCalledWith(contexts[0].destination);
		expect(onOsc.start).toHaveBeenCalledTimes(1);
		expect(offOsc.start).toHaveBeenCalledTimes(1);
	});

	it('stays silent when disabled or at zero volume, and stops a sounding tone', () => {
		const settings = enabledSettings();
		const {player, contexts} = makePlayer(settings);
		settings.enabled = false;
		player.play('on');
		expect(contexts).toHaveLength(0);

		settings.enabled = true;
		settings.volumePercent = 0;
		player.play('on');
		expect(contexts).toHaveLength(0);

		settings.volumePercent = 50;
		player.play('on');
		expect(contexts[0].oscillators).toHaveLength(1);
		const sounding = contexts[0].oscillators[0];
		sounding.stop.mockClear();
		settings.enabled = false;
		player.play('off');
		expect(sounding.stop).toHaveBeenCalled();
		expect(contexts[0].oscillators).toHaveLength(1);
	});

	it('ignores same-state repeats while held, but a forced preview replaces the voice', () => {
		const {player, contexts} = makePlayer(enabledSettings());
		player.play('on');
		player.play('on');
		vi.advanceTimersByTime(50);
		player.play('on');
		expect(contexts[0].oscillators).toHaveLength(1);

		player.play('on', {force: true});
		expect(contexts[0].oscillators).toHaveLength(2);
		// Previous voice was stopped before the replacement started.
		expect(contexts[0].oscillators[0].stop.mock.calls.length).toBeGreaterThan(1);
	});

	it('debounces rapid toggling to the latest state with a single voice', () => {
		const {player, contexts} = makePlayer(enabledSettings());
		player.play('on');
		vi.advanceTimersByTime(10);
		player.play('off');
		// Not yet: inside the retrigger window.
		expect(contexts[0].oscillators).toHaveLength(1);
		vi.advanceTimersByTime(30);
		expect(contexts[0].oscillators).toHaveLength(2);
		expect(contexts[0].oscillators[1].frequency.setValueAtTime).toHaveBeenCalledWith(
			PUSH_TO_TALK_TONES.off.startHz,
			10,
		);
		// The on tone was faded/stopped when the off tone replaced it.
		expect(contexts[0].oscillators[0].stop.mock.calls.length).toBeGreaterThan(1);
	});

	it('cancels a pending opposite tone when flipping back to the sounding state', () => {
		const {player, contexts} = makePlayer(enabledSettings());
		player.play('on');
		vi.advanceTimersByTime(10);
		player.play('off');
		vi.advanceTimersByTime(10);
		player.play('on');
		vi.advanceTimersByTime(200);
		expect(contexts[0].oscillators).toHaveLength(1);
	});

	it('routes to the selected output device and back to default', () => {
		const settings = enabledSettings();
		settings.outputDeviceId = 'headphones-1';
		const {player, contexts} = makePlayer(settings);
		player.prepare();
		expect(contexts).toHaveLength(1);
		expect(contexts[0].setSinkId).toHaveBeenCalledWith('headphones-1');

		player.play('on');
		expect(contexts[0].setSinkId).toHaveBeenCalledTimes(1);

		settings.outputDeviceId = 'speakers-2';
		vi.advanceTimersByTime(200);
		player.play('off');
		expect(contexts[0].setSinkId).toHaveBeenLastCalledWith('speakers-2');

		settings.outputDeviceId = 'default';
		vi.advanceTimersByTime(200);
		player.play('on');
		expect(contexts[0].setSinkId).toHaveBeenLastCalledWith('');
	});

	it('falls back to the default route for a stale sink and retries it after reconnect', async () => {
		const settings = enabledSettings();
		settings.outputDeviceId = 'unplugged-1';
		const notFound = new Error('gone');
		notFound.name = 'NotFoundError';
		const {player, contexts} = makePlayer(settings, (context) => {
			context.setSinkId.mockImplementation(async (sinkId: string) => {
				if (sinkId === 'unplugged-1') throw notFound;
			});
		});
		// First tone: stored sink refuses, tone sink drops to the
		// default route (same effective sink as receive/Monitor).
		player.play('on');
		// Fake-time pump, not vi.waitFor (which ticks on real
		// timers even under fake timers): the fallback is a
		// rejected-promise microtask, no wall clock involved.
		await waitForStudioFakeTime(() => expect(contexts[0].setSinkId).toHaveBeenLastCalledWith(''));
		// Device reconnects: the next tone retries the stored
		// device by itself, without reselection.
		contexts[0].setSinkId.mockImplementation(async () => undefined);
		vi.advanceTimersByTime(200);
		player.play('off');
		expect(contexts[0].setSinkId).toHaveBeenLastCalledWith('unplugged-1');
	});

	it('reuses one context and resumes it when suspended', () => {
		const {player, contexts} = makePlayer(enabledSettings());
		player.play('on');
		contexts[0].state = 'suspended';
		vi.advanceTimersByTime(200);
		player.play('off');
		expect(contexts).toHaveLength(1);
		expect(contexts[0].resume).toHaveBeenCalled();
	});
});
