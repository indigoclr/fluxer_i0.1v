// SPDX-License-Identifier: AGPL-3.0-or-later
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
	beginMixerMicExplicitSelection,
	beginMixerMicNoneExplicitSelection,
	BROWSER_ENUMERATION_TIMEOUT_MS,
	deviceNamesMatch,
	failMixerMicExplicitSelection,
	failStandardMicExplicitChange,
	getMixerSelectionGuard,
	getStandardMicSyncReportCounters,
	getStandardMicSyncState,
	getStandardSelectionGuard,
	matchDeviceByName,
	normalizeDeviceName,
	noteStandardMicExplicitChange,
	PROVISIONAL_GUARD_WATCHDOG_MS,
	STANDARD_MIC_VERIFY_TIMEOUT_MS,
	syncStudioMicNoneToStandard,
	syncStudioMicToStandard,
	verifyStandardMicSync,
} from './MicDeviceSync';

// Controllable standard-settings side: MicDeviceSync dynamically
// imports these two modules, so mocking them pins the standard
// selection and lets tests inject write failures / stale races.
const voiceSettingsMock = vi.hoisted(() => ({inputDeviceId: 'default'}));
const updateMock = vi.hoisted(() => vi.fn());
vi.mock('@app/features/voice/state/VoiceSettings', () => ({default: voiceSettingsMock}));
vi.mock('@app/features/voice/commands/VoiceSettingsCommands', () => ({update: updateMock}));

const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

function setBrowserInputs(enumerateDevices: () => Promise<Array<Record<string, unknown>>>): void {
	Object.defineProperty(globalThis, 'navigator', {
		value: {mediaDevices: {enumerateDevices}},
		configurable: true,
	});
}

function browserInput(deviceId: string, label: string): Record<string, unknown> {
	return {kind: 'audioinput', deviceId, label, groupId: `group-${deviceId}`};
}

/** Bridge whose profile already agrees with the given WASAPI
 * device, so verification resolves without a profile write. */
function setSuccessBridge(wasapiId: string, wasapiName: string) {
	const bridge = {
		listShareInputs: vi.fn(async () => ({
			capture: [{id: wasapiId, name: wasapiName}],
			render: [],
			processes: [],
		})),
		getProfile: vi.fn(async () => ({
			profile: {
				revision: 1,
				voiceFx: {inputDeviceId: wasapiId},
				sources: [{id: 'voice-mic', kind: 'voice-mic', deviceId: wasapiId, deviceName: wasapiName}],
			},
		})),
		updateProfile: vi.fn(async () => undefined),
		updateActivity: vi.fn(async () => undefined),
		saveProfile: vi.fn(async () => undefined),
	};
	(globalThis as {window?: unknown}).window = {fluxerStudio: bridge};
	return bridge;
}

async function flushMicrotasks(): Promise<void> {
	// Dynamic imports through the test module runner need
	// macrotask turns, not just microtasks (setImmediate is
	// not faked by the watchdog tests).
	for (let i = 0; i < 10; i += 1) {
		await Promise.resolve();
		await new Promise((resolve) => setImmediate(resolve));
	}
}

beforeEach(() => {
	voiceSettingsMock.inputDeviceId = 'default';
	updateMock.mockReset();
	updateMock.mockImplementation((patch: {inputDeviceId?: string}) => {
		if (patch.inputDeviceId != null) voiceSettingsMock.inputDeviceId = patch.inputDeviceId;
	});
});

afterEach(() => {
	vi.useRealTimers();
	delete (globalThis as {window?: unknown}).window;
	if (originalNavigator != null) {
		Object.defineProperty(globalThis, 'navigator', originalNavigator);
	} else {
		delete (globalThis as {navigator?: unknown}).navigator;
	}
});

const RME = 'Analog (1+2) (RME Babyface Pro)';

describe('normalizeDeviceName', () => {
	it('strips English and Japanese role prefixes and wrappers', () => {
		expect(normalizeDeviceName(`Default - ${RME}`)).toBe(normalizeDeviceName(RME));
		expect(normalizeDeviceName(`Communications - ${RME}`)).toBe(normalizeDeviceName(RME));
		expect(normalizeDeviceName(`既定 - ${RME}`)).toBe(normalizeDeviceName(RME));
		expect(normalizeDeviceName(`通信 - ${RME}`)).toBe(normalizeDeviceName(RME));
		expect(normalizeDeviceName(`default (${RME})`)).toBe(normalizeDeviceName(RME));
	});
	it('strips the USB VID:PID suffix the settings UI hides', () => {
		expect(normalizeDeviceName(`${RME} (2a39:3fd9)`)).toBe(normalizeDeviceName(RME));
	});
});

describe('deviceNamesMatch', () => {
	it('matches the same RME endpoint across namespaces', () => {
		expect(deviceNamesMatch(`既定 - ${RME} (2a39:3fd9)`, RME)).toBe(true);
		expect(deviceNamesMatch(RME, 'Analog (1+2)')).toBe(true);
	});
	it('does not collapse different endpoints', () => {
		expect(deviceNamesMatch(RME, 'Analog (3+4) (RME Babyface Pro)')).toBe(false);
		expect(deviceNamesMatch('マイク (Realtek(R) Audio)', 'マイク (USB Audio)')).toBe(false);
	});
	it('stem rule is asymmetric: differing driver suffixes are different devices', () => {
		// Long shared stem must not collapse distinct drivers.
		expect(deviceNamesMatch('Microphone Array (Realtek Audio)', 'Microphone Array (USB Audio)')).toBe(false);
		expect(deviceNamesMatch('マイクアレイ (Realtek Audio)', 'マイクアレイ (USB Audio)')).toBe(false);
		// Channel pair inside the suffix identifies the endpoint.
		expect(deviceNamesMatch('Babyface Pro (Analog 1+2)', 'Babyface Pro (Analog 3+4)')).toBe(false);
		// Same pair, different model suffix.
		expect(deviceNamesMatch(RME, 'Analog (1+2) (RME Babyface Pro FS)')).toBe(false);
		// Duplicate-instance number is identity, not a driver.
		expect(deviceNamesMatch('マイク (USB Audio) (2)', 'マイク (USB Audio)')).toBe(false);
	});
	it('bare stem matches stem + driver suffix only when the stem identifies', () => {
		expect(deviceNamesMatch('Analog (1+2)', RME)).toBe(true);
		expect(deviceNamesMatch('USB Microphone', 'USB Microphone (Generic)')).toBe(true);
		// Short generic stem: never guess.
		expect(deviceNamesMatch('マイク', 'マイク (USB Audio)')).toBe(false);
		expect(deviceNamesMatch('Headset', 'Headset (USB Audio)')).toBe(false);
		// Bare names that merely differ never match.
		expect(deviceNamesMatch('Analog (1+2)', 'Analog (3+4)')).toBe(false);
	});
});

describe('matchDeviceByName', () => {
	it('collapses default/communications/physical rows of one endpoint (real-device regression)', () => {
		const match = matchDeviceByName(RME, [
			{id: 'default', name: `Default - ${RME}`, groupId: 'g1'},
			{id: 'communications', name: `Communications - ${RME}`, groupId: 'g1'},
			{id: 'hash-physical', name: RME, groupId: 'g1'},
			{id: 'hash-other', name: 'Analog (3+4) (RME Babyface Pro)', groupId: 'g1'},
		]);
		expect(match).toEqual({kind: 'unique', device: {id: 'hash-physical', name: RME, groupId: 'g1'}});
	});
	it('resolves a Japanese default label against WASAPI names', () => {
		const match = matchDeviceByName(`既定 - ${RME}`, [{id: 'wasapi-1', name: RME}]);
		expect(match.kind).toBe('unique');
	});
	it('keeps distinct same-name physical endpoints ambiguous', () => {
		const match = matchDeviceByName('マイク (USB Audio)', [
			{id: 'default', name: 'Default - マイク (USB Audio)', groupId: 'g1'},
			{id: 'hash-a', name: 'マイク (USB Audio)', groupId: 'g1'},
			{id: 'hash-b', name: 'マイク (USB Audio)', groupId: 'g2'},
		]);
		expect(match).toEqual({kind: 'ambiguous', count: 2});
	});
	it('bare stem against two driver variants stays ambiguous, never guessed', () => {
		const match = matchDeviceByName('Microphone Array', [
			{id: 'wasapi-realtek', name: 'Microphone Array (Realtek Audio)'},
			{id: 'wasapi-usb', name: 'Microphone Array (USB Audio)'},
		]);
		expect(match).toEqual({kind: 'ambiguous', count: 2});
	});
	it('falls back to a single pseudo row when no physical row exists', () => {
		const match = matchDeviceByName(RME, [
			{id: 'communications', name: `Communications - ${RME}`},
			{id: 'default', name: `Default - ${RME}`},
		]);
		expect(match.kind).toBe('unique');
		if (match.kind === 'unique') expect(match.device.id).toBe('default');
	});
});

describe('selection generation / guard', () => {
	it('standard explicit change clears an old mixer guard', async () => {
		// No navigator.mediaDevices in this environment: the mixer
		// selection fails and sets the guard.
		await syncStudioMicToStandard(RME, 'wasapi-1');
		expect(getMixerSelectionGuard()?.name).toBe(RME);
		expect(getMixerSelectionGuard()?.provisional).toBe(false);
		noteStandardMicExplicitChange();
		expect(getMixerSelectionGuard()).toBeNull();
	});
	it('mixer provisional guard is raised synchronously, before any async sync', async () => {
		const generation = beginMixerMicExplicitSelection(RME, 'wasapi-1');
		// No await yet: the guard and explicit no-send already hold,
		// so a verification triggered by the profile edit cannot
		// revert this selection to the old standard device.
		expect(getMixerSelectionGuard()).toMatchObject({name: RME, provisional: true});
		expect(getStandardMicSyncState().unresolved).toBe(true);
		const state = await verifyStandardMicSync();
		expect(state.unresolved).toBe(true);
		expect(state.message).toContain('同期しています');
		expect(getMixerSelectionGuard()?.provisional).toBe(true);
		// The owning sync resolves the guard (fails here: no
		// navigator.mediaDevices in this environment).
		await syncStudioMicToStandard(RME, 'wasapi-1', generation);
		expect(getMixerSelectionGuard()).toMatchObject({name: RME, provisional: false});
		noteStandardMicExplicitChange('browser-1');
	});
	it('mixer none provisional guard blocks verification until resolved', async () => {
		beginMixerMicNoneExplicitSelection();
		expect(getMixerSelectionGuard()?.provisional).toBe(true);
		const state = await verifyStandardMicSync();
		expect(state.unresolved).toBe(true);
		noteStandardMicExplicitChange('default');
		expect(getMixerSelectionGuard()).toBeNull();
	});
	it('standard provisional guard stops send at once and supersedes mixer guard', () => {
		beginMixerMicExplicitSelection(RME, 'wasapi-1');
		noteStandardMicExplicitChange('browser-2');
		expect(getMixerSelectionGuard()).toBeNull();
		expect(getStandardSelectionGuard()?.deviceId).toBe('browser-2');
		expect(getStandardMicSyncState().unresolved).toBe(true);
	});
	it('concurrent verifications of one generation share a single run', async () => {
		noteStandardMicExplicitChange('browser-3');
		const first = verifyStandardMicSync();
		const second = verifyStandardMicSync();
		expect(second).toBe(first);
		await first;
		// Verification failed (no bridge/navigator here), so the
		// guard is demoted but PERSISTS for this selection id:
		// a later periodic re-verify must not passively fall
		// back to the previously synced device.
		expect(getStandardSelectionGuard()).toMatchObject({deviceId: 'browser-3', provisional: false});
	});
	it('a stale mixer sync cannot overwrite a newer standard selection', async () => {
		// Mixer sync starts (provisional guard + generation), then
		// the user picks in standard settings before it resolves:
		// the mixer sync must abandon instead of writing back.
		const generation = beginMixerMicExplicitSelection(RME, 'wasapi-1');
		noteStandardMicExplicitChange('browser-4');
		const match = await syncStudioMicToStandard(RME, 'wasapi-1', generation);
		// syncStudioMicToStandard re-raises its own guard only when
		// called as a fresh explicit selection; with a superseded
		// provisional generation it must not resurrect the mixer
		// choice over the standard one.
		expect(match).toBeNull();
		expect(getStandardSelectionGuard()?.deviceId).toBe('browser-4');
	});
});

const OTHER = 'Other Mic (USB Audio)';

describe('provisional guard exception demotion', () => {
	it('profile-edit failure demotes the mixer guard; standard same-device pick recovers', async () => {
		const stale = beginMixerMicExplicitSelection(RME, 'wasapi-1');
		const generation = beginMixerMicExplicitSelection(OTHER, 'wasapi-2');
		// A stale generation must not demote the newer guard.
		failMixerMicExplicitSelection(stale, 'stale failure');
		expect(getMixerSelectionGuard()?.provisional).toBe(true);
		// The caller's profile edit threw before sync could run.
		failMixerMicExplicitSelection(
			generation,
			'入力デバイスの変更に失敗しました。送信は停止しています。標準設定でも同じ機器を選んでください',
		);
		expect(getMixerSelectionGuard()).toMatchObject({name: OTHER, provisional: false});
		expect(getStandardMicSyncState().unresolved).toBe(true);
		expect(getStandardMicSyncState().message).toContain('同じ機器');
		// Recovery: picking the same device on the standard side
		// supersedes the guard and verification resolves.
		setSuccessBridge('wasapi-2', OTHER);
		setBrowserInputs(async () => [browserInput('browser-other', OTHER)]);
		voiceSettingsMock.inputDeviceId = 'browser-other';
		noteStandardMicExplicitChange('browser-other');
		const state = await verifyStandardMicSync();
		expect(state.unresolved).toBe(false);
		expect(getMixerSelectionGuard()).toBeNull();
	});

	it('settings-write failure demotes the standard guard; stale generation is a no-op', () => {
		const stale = noteStandardMicExplicitChange('browser-a');
		const generation = noteStandardMicExplicitChange('browser-b');
		failStandardMicExplicitChange(stale, 'stale failure');
		expect(getStandardSelectionGuard()?.deviceId).toBe('browser-b');
		failStandardMicExplicitChange(
			generation,
			'入力デバイスの変更に失敗しました。送信は停止しています。入力デバイスを選び直してください',
		);
		// Demoted, never cleared: the persistent guard blocks
		// the agreed-profile fallback for this selection id.
		expect(getStandardSelectionGuard()).toMatchObject({deviceId: 'browser-b', provisional: false});
		expect(getStandardMicSyncState().unresolved).toBe(true);
		expect(getStandardMicSyncState().message).toContain('選び直してください');
	});

	it('sync exception (settings write throws) demotes instead of leaving the provisional guard', async () => {
		setBrowserInputs(async () => [browserInput('browser-rme', RME)]);
		updateMock.mockImplementationOnce(() => {
			throw new Error('settings write failed');
		});
		const match = await syncStudioMicToStandard(RME, 'wasapi-1');
		expect(match).toBeNull();
		expect(getMixerSelectionGuard()).toMatchObject({name: RME, provisional: false});
		expect(getStandardMicSyncState().unresolved).toBe(true);
		expect(getStandardMicSyncState().message).toContain('settings write failed');
		noteStandardMicExplicitChange('browser-rme');
	});
});

describe('provisional guard watchdog (sync never called / hangs)', () => {
	it('mixer selection whose sync never runs demotes with a recovery message, then recovers', async () => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
		// Standard side settled on OTHER first (deterministic
		// guard snapshot), then the mixer picks RME but the sync
		// is never called (caller died between edit and sync).
		setSuccessBridge('wasapi-2', OTHER);
		setBrowserInputs(async () => [browserInput('browser-other', OTHER), browserInput('browser-rme', RME)]);
		voiceSettingsMock.inputDeviceId = 'browser-other';
		noteStandardMicExplicitChange('browser-other');
		await verifyStandardMicSync();
		expect(getStandardMicSyncState().unresolved).toBe(false);
		beginMixerMicExplicitSelection(RME, 'wasapi-1');
		expect(getMixerSelectionGuard()?.provisional).toBe(true);
		await vi.advanceTimersByTimeAsync(PROVISIONAL_GUARD_WATCHDOG_MS);
		// Not provisional forever, not silently resolved:
		// explicit no-send naming the recovery.
		expect(getMixerSelectionGuard()).toMatchObject({name: RME, provisional: false});
		expect(getStandardMicSyncState().unresolved).toBe(true);
		expect(getStandardMicSyncState().message).toContain('同じ機器を選んでください');
		// Recovery by picking the same device on the standard side.
		setSuccessBridge('wasapi-1', RME);
		voiceSettingsMock.inputDeviceId = 'browser-rme';
		noteStandardMicExplicitChange('browser-rme');
		const state = await verifyStandardMicSync();
		expect(state.unresolved).toBe(false);
		expect(getMixerSelectionGuard()).toBeNull();
	});

	it('none selection whose sync never runs demotes; standard default pick recovers', async () => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
		setSuccessBridge('wasapi-1', RME);
		setBrowserInputs(async () => [browserInput('default', `Default - ${RME}`), browserInput('browser-rme', RME)]);
		voiceSettingsMock.inputDeviceId = 'browser-rme';
		noteStandardMicExplicitChange('browser-rme');
		await verifyStandardMicSync();
		beginMixerMicNoneExplicitSelection();
		await vi.advanceTimersByTimeAsync(PROVISIONAL_GUARD_WATCHDOG_MS);
		expect(getMixerSelectionGuard()?.provisional).toBe(false);
		expect(getStandardMicSyncState().unresolved).toBe(true);
		expect(getStandardMicSyncState().message).toContain('既定を選んでください');
		voiceSettingsMock.inputDeviceId = 'default';
		noteStandardMicExplicitChange('default');
		const state = await verifyStandardMicSync();
		expect(state.unresolved).toBe(false);
		expect(getMixerSelectionGuard()).toBeNull();
	});

	it('standard selection whose verify never runs is proven by the watchdog verify', async () => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
		setSuccessBridge('wasapi-1', RME);
		setBrowserInputs(async () => [browserInput('browser-rme', RME)]);
		voiceSettingsMock.inputDeviceId = 'browser-rme';
		noteStandardMicExplicitChange('browser-rme');
		expect(getStandardSelectionGuard()?.deviceId).toBe('browser-rme');
		expect(getStandardMicSyncState().unresolved).toBe(true);
		// No verify call at all: the watchdog demotes the
		// provisional guard and verifies the actual selection
		// instead of leaving permanent no-send; success then
		// clears the guard.
		await vi.advanceTimersByTimeAsync(PROVISIONAL_GUARD_WATCHDOG_MS);
		expect(getStandardSelectionGuard()).toBeNull();
		expect(getStandardMicSyncState().unresolved).toBe(false);
	});

	it('a sync arriving after watchdog demotion still resolves its own selection', async () => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
		setBrowserInputs(async () => [browserInput('browser-rme', RME)]);
		const generation = beginMixerMicExplicitSelection(RME, 'wasapi-1');
		await vi.advanceTimersByTimeAsync(PROVISIONAL_GUARD_WATCHDOG_MS);
		expect(getMixerSelectionGuard()?.provisional).toBe(false);
		const match = await syncStudioMicToStandard(RME, 'wasapi-1', generation);
		expect(match?.kind).toBe('unique');
		expect(getMixerSelectionGuard()).toBeNull();
		// (No bridge in this test, so the re-verify kicked by
		// the sync reports the bridge explicitly; the guard
		// itself is resolved, which is the point here.)
		await flushMicrotasks();
		setSuccessBridge('wasapi-1', RME);
		voiceSettingsMock.inputDeviceId = 'browser-rme';
		noteStandardMicExplicitChange('browser-rme');
		await verifyStandardMicSync();
		expect(getStandardMicSyncState().unresolved).toBe(false);
	});

	it('hung browser enumeration times out into a demoted explicit guard', async () => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
		const enumerateDevices = vi.fn(() => new Promise<Array<Record<string, unknown>>>(() => undefined));
		setBrowserInputs(enumerateDevices);
		const pending = syncStudioMicToStandard(RME, 'wasapi-1');
		await flushMicrotasks();
		expect(enumerateDevices).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(BROWSER_ENUMERATION_TIMEOUT_MS);
		const match = await pending;
		expect(match).toBeNull();
		expect(getMixerSelectionGuard()).toMatchObject({name: RME, provisional: false});
		expect(getStandardMicSyncState().unresolved).toBe(true);
		expect(getStandardMicSyncState().message).toContain('タイムアウト');
		noteStandardMicExplicitChange('browser-rme');
	});
});

describe('generation: stale async results never rewind newer selections', () => {
	it('stale mixer sync enumeration cannot overwrite a newer standard selection', async () => {
		let resolveEnumeration: (devices: Array<Record<string, unknown>>) => void = () => undefined;
		const enumerateDevices = vi.fn(
			() =>
				new Promise<Array<Record<string, unknown>>>((resolve) => {
					resolveEnumeration = resolve;
				}),
		);
		setBrowserInputs(enumerateDevices);
		voiceSettingsMock.inputDeviceId = 'browser-old';
		const generation = beginMixerMicExplicitSelection(RME, 'wasapi-1');
		const pending = syncStudioMicToStandard(RME, 'wasapi-1', generation);
		await flushMicrotasks();
		expect(enumerateDevices).toHaveBeenCalledTimes(1);
		// Newer explicit standard selection while the mixer sync
		// is still enumerating.
		noteStandardMicExplicitChange('browser-new');
		resolveEnumeration([browserInput('browser-rme', RME)]);
		const match = await pending;
		expect(match).toBeNull();
		expect(updateMock).not.toHaveBeenCalled();
		expect(getMixerSelectionGuard()).toBeNull();
		expect(getStandardSelectionGuard()?.deviceId).toBe('browser-new');
	});

	it('stale standard verification cannot overwrite a newer mixer selection', async () => {
		let resolveList: (value: unknown) => void = () => undefined;
		const bridge = {
			listShareInputs: vi.fn(
				() =>
					new Promise<unknown>((resolve) => {
						resolveList = resolve;
					}),
			),
			getProfile: vi.fn(async () => ({
				profile: {
					revision: 1,
					voiceFx: {inputDeviceId: 'wasapi-1'},
					sources: [{id: 'voice-mic', kind: 'voice-mic', deviceId: 'wasapi-1', deviceName: RME}],
				},
			})),
			updateProfile: vi.fn(async () => undefined),
			saveProfile: vi.fn(async () => undefined),
		};
		(globalThis as {window?: unknown}).window = {fluxerStudio: bridge};
		setBrowserInputs(async () => [browserInput('browser-rme', RME), browserInput('browser-other', OTHER)]);
		voiceSettingsMock.inputDeviceId = 'browser-rme';
		noteStandardMicExplicitChange('browser-rme');
		const pendingVerify = verifyStandardMicSync();
		await flushMicrotasks();
		expect(bridge.listShareInputs).toHaveBeenCalledTimes(1);
		// Newer explicit mixer selection while verification is
		// still enumerating WASAPI endpoints.
		const generation = beginMixerMicExplicitSelection(OTHER, 'wasapi-2');
		resolveList({capture: [{id: 'wasapi-1', name: RME}], render: [], processes: []});
		await pendingVerify;
		// The stale verification wrote nothing and did not clear
		// or resolve the newer mixer guard.
		expect(bridge.updateProfile).not.toHaveBeenCalled();
		expect(getMixerSelectionGuard()).toMatchObject({name: OTHER, provisional: true});
		expect(getStandardMicSyncState().unresolved).toBe(true);
		expect(getStandardMicSyncState().message).toContain(OTHER);
		// The owning mixer sync then resolves normally.
		const match = await syncStudioMicToStandard(OTHER, 'wasapi-2', generation);
		expect(match?.kind).toBe('unique');
		expect(updateMock).toHaveBeenCalledWith({inputDeviceId: 'browser-other'});
		expect(getMixerSelectionGuard()).toBeNull();
		await flushMicrotasks();
	});

	it('stale none sync cannot overwrite a newer standard selection', async () => {
		const generation = beginMixerMicNoneExplicitSelection();
		noteStandardMicExplicitChange('browser-new');
		await syncStudioMicNoneToStandard(generation);
		expect(updateMock).not.toHaveBeenCalled();
		expect(getMixerSelectionGuard()).toBeNull();
		expect(getStandardSelectionGuard()?.deviceId).toBe('browser-new');
		// Clean up the provisional standard guard.
		setSuccessBridge('wasapi-1', RME);
		setBrowserInputs(async () => [browserInput('browser-rme', RME)]);
		voiceSettingsMock.inputDeviceId = 'browser-rme';
		noteStandardMicExplicitChange('browser-rme');
		await verifyStandardMicSync();
		expect(getStandardMicSyncState().unresolved).toBe(false);
	});
});

describe('verify hang timeout / in-flight release', () => {
	function hungProfileBridge() {
		let resolveHung: (value: unknown) => void = () => undefined;
		const agreeing = {
			profile: {
				revision: 1,
				voiceFx: {inputDeviceId: 'wasapi-1'},
				sources: [{id: 'voice-mic', kind: 'voice-mic', deviceId: 'wasapi-1', deviceName: RME}],
			},
		};
		const bridge = {
			listShareInputs: vi.fn(async () => ({capture: [{id: 'wasapi-1', name: RME}], render: [], processes: []})),
			getProfile: vi
				.fn()
				.mockImplementationOnce(
					() =>
						new Promise<unknown>((resolve) => {
							resolveHung = resolve;
						}),
				)
				.mockResolvedValue(agreeing),
			updateProfile: vi.fn(async () => undefined),
			saveProfile: vi.fn(async () => undefined),
		};
		(globalThis as {window?: unknown}).window = {fluxerStudio: bridge};
		return {bridge, agreeing, resolveHung: () => resolveHung(agreeing)};
	}

	it('hung verify times out, demotes the guard, stays inert late, and recovers on re-verify', async () => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
		const {bridge, agreeing, resolveHung} = hungProfileBridge();
		setBrowserInputs(async () => [browserInput('browser-rme', RME)]);
		voiceSettingsMock.inputDeviceId = 'browser-rme';
		noteStandardMicExplicitChange('browser-rme');
		const pending = verifyStandardMicSync();
		// Same generation joins the one flight while it runs.
		expect(verifyStandardMicSync()).toBe(pending);
		await flushMicrotasks();
		expect(bridge.getProfile).toHaveBeenCalledTimes(1);
		// The watchdog re-run after the timeout also hangs, so
		// the timeout state is observable before recovery.
		let resolveRetry: (value: unknown) => void = () => undefined;
		bridge.getProfile.mockImplementationOnce(
			() =>
				new Promise<unknown>((resolve) => {
					resolveRetry = resolve;
				}),
		);
		await vi.advanceTimersByTimeAsync(STANDARD_MIC_VERIFY_TIMEOUT_MS);
		const timedOut = await pending;
		await flushMicrotasks();
		// Explicit no-send, provisional guard demoted, flight
		// released and a fresh attempt started by the watchdog.
		expect(timedOut.unresolved).toBe(true);
		expect(timedOut.message).toContain('タイムアウト');
		// Timeout demotes but never clears the persistent
		// guard: the fresh attempt must resolve by name, not
		// by passive fallback to the old agreed device.
		expect(getStandardSelectionGuard()).toMatchObject({deviceId: 'browser-rme', provisional: false});
		expect(bridge.getProfile).toHaveBeenCalledTimes(2);
		// The hung attempt resolving late must not resolve the
		// state or write the profile over the timeout demotion.
		resolveHung();
		await flushMicrotasks();
		expect(getStandardMicSyncState().unresolved).toBe(true);
		expect(getStandardMicSyncState().message).toContain('タイムアウト');
		expect(bridge.updateProfile).not.toHaveBeenCalled();
		// Recovery: the fresh attempt resolves the selection.
		resolveRetry(agreeing);
		await flushMicrotasks();
		expect(getStandardMicSyncState().unresolved).toBe(false);
	});


	it('hung profile write resolving late after the timeout does not resolve the state', async () => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
		const resolvers: Array<() => void> = [];
		const bridge = {
			listShareInputs: vi.fn(async () => ({capture: [{id: 'wasapi-1', name: RME}], render: [], processes: []})),
			getProfile: vi.fn(async () => ({
				profile: {
					revision: 1,
					voiceFx: {inputDeviceId: 'wasapi-other'},
					sources: [{id: 'voice-mic', kind: 'voice-mic', deviceId: 'wasapi-other', deviceName: OTHER}],
				},
			})),
			updateProfile: vi.fn(
				() =>
					new Promise<undefined>((resolve) => {
						resolvers.push(() => resolve(undefined));
					}),
			),
			saveProfile: vi.fn(async () => undefined),
		};
		(globalThis as {window?: unknown}).window = {fluxerStudio: bridge};
		setBrowserInputs(async () => [browserInput('browser-rme', RME)]);
		voiceSettingsMock.inputDeviceId = 'browser-rme';
		noteStandardMicExplicitChange('browser-rme');
		const pending = verifyStandardMicSync();
		await flushMicrotasks();
		expect(bridge.updateProfile).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(STANDARD_MIC_VERIFY_TIMEOUT_MS);
		expect((await pending).message).toContain('タイムアウト');
		await flushMicrotasks();
		// Watchdog re-run started a fresh attempt (second write).
		expect(bridge.updateProfile).toHaveBeenCalledTimes(2);
		// First (timed-out) write landing late stays inert.
		resolvers[0]?.();
		await flushMicrotasks();
		expect(getStandardMicSyncState().unresolved).toBe(true);
		expect(getStandardMicSyncState().message).toContain('タイムアウト');
		// Fresh attempt's write resolves the selection.
		resolvers[1]?.();
		await flushMicrotasks();
		expect(getStandardMicSyncState().unresolved).toBe(false);
	});

	it('watchdog re-runs verification after a hung flight times out', async () => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
		const {bridge} = hungProfileBridge();
		setBrowserInputs(async () => [browserInput('browser-rme', RME)]);
		voiceSettingsMock.inputDeviceId = 'browser-rme';
		noteStandardMicExplicitChange('browser-rme');
		const pending = verifyStandardMicSync();
		await flushMicrotasks();
		expect(bridge.getProfile).toHaveBeenCalledTimes(1);
		// Watchdog demotes the provisional guard while the verify
		// is still hung; it must not merely join that flight.
		await vi.advanceTimersByTimeAsync(PROVISIONAL_GUARD_WATCHDOG_MS);
		// Demoted but persistent while the verify is hung.
		expect(getStandardSelectionGuard()).toMatchObject({deviceId: 'browser-rme', provisional: false});
		expect(getStandardMicSyncState().unresolved).toBe(true);
		// Verify timeout releases the flight, then the watchdog's
		// re-run verifies afresh and recovers without re-picking.
		await vi.advanceTimersByTimeAsync(STANDARD_MIC_VERIFY_TIMEOUT_MS - PROVISIONAL_GUARD_WATCHDOG_MS);
		expect((await pending).unresolved).toBe(true);
		await flushMicrotasks();
		expect(bridge.getProfile).toHaveBeenCalledTimes(2);
		expect(getStandardMicSyncState().unresolved).toBe(false);
		// Name-resolution success is what clears the guard.
		expect(getStandardSelectionGuard()).toBeNull();
	});

	it('bridge-missing early return demotes but keeps the persistent standard guard', async () => {
		delete (globalThis as {window?: unknown}).window;
		noteStandardMicExplicitChange('browser-rme');
		const state = await verifyStandardMicSync();
		expect(state.unresolved).toBe(true);
		expect(getStandardSelectionGuard()).toMatchObject({deviceId: 'browser-rme', provisional: false});
		// A second (periodic) verify still cannot fall back.
		const second = await verifyStandardMicSync();
		expect(second.unresolved).toBe(true);
		expect(getStandardSelectionGuard()).toMatchObject({deviceId: 'browser-rme', provisional: false});
	});

	it('enumeration failure detail is not repeated in the sync message (Master I/O detect owns it)', async () => {
		const bridge = {
			listShareInputs: vi.fn(async () => {
				throw new Error('engine down detail');
			}),
			getProfile: vi.fn(async () => ({profile: {revision: 1, voiceFx: {}, sources: []}})),
			updateProfile: vi.fn(async () => undefined),
			saveProfile: vi.fn(async () => undefined),
		};
		(globalThis as {window?: unknown}).window = {fluxerStudio: bridge};
		setBrowserInputs(async () => [browserInput('browser-rme', RME)]);
		voiceSettingsMock.inputDeviceId = 'browser-rme';
		noteStandardMicExplicitChange('browser-rme');
		const state = await verifyStandardMicSync();
		expect(state.unresolved).toBe(true);
		expect(state.message).toContain('Master I/O検出');
		expect(state.message).not.toContain('engine down detail');
		expect(getStandardSelectionGuard()).toMatchObject({deviceId: 'browser-rme', provisional: false});
	});

	it('synchronously throwing browser enumeration does not poison later syncs', async () => {
		setSuccessBridge('wasapi-1', RME);
		const enumerateDevices = vi
			.fn()
			.mockImplementationOnce(() => {
				throw new Error('enumerateDevices sync failure');
			})
			.mockResolvedValue([browserInput('browser-rme', RME)]);
		setBrowserInputs(enumerateDevices);
		const failed = await syncStudioMicToStandard(RME, 'wasapi-1');
		expect(failed).toBeNull();
		expect(getMixerSelectionGuard()?.provisional).toBe(false);
		const recovered = await syncStudioMicToStandard(RME, 'wasapi-1');
		expect(recovered?.kind).toBe('unique');
		expect(getMixerSelectionGuard()).toBeNull();
		await flushMicrotasks();
	});
});

/** Resolve one standard selection by name so the module holds
 * a last-resolved baseline (and no standing guard) for it.
 * Passive-fallback tests must start from this proven state:
 * the fallback requires the selection id to be unchanged
 * from the last resolved verification. */
async function establishResolvedBaseline(
	browserId = 'browser-rme',
	wasapiId = 'wasapi-1',
	name = RME,
	label = name,
) {
	const bridge = setSuccessBridge(wasapiId, name);
	setBrowserInputs(async () => [browserInput(browserId, label), browserInput('browser-other', OTHER)]);
	voiceSettingsMock.inputDeviceId = browserId;
	noteStandardMicExplicitChange(browserId);
	const state = await verifyStandardMicSync();
	expect(state.unresolved).toBe(false);
	expect(getStandardSelectionGuard()).toBeNull();
	expect(getMixerSelectionGuard()).toBeNull();
	return bridge;
}

/** Bridge whose profile agrees on agreedId while WASAPI
 * capture lists the given devices. A fresh bridge object
 * bypasses the enumeration owner's settled-result cache. */
function setAgreedBridge(
	agreedId: string,
	agreedName: string,
	capture: Array<{id: string; name: string}>,
	proof?: {standardDeviceId: string; studioDeviceId: string; groupId: string | null} | null,
) {
	const bridge = {
		listShareInputs: vi.fn(async () => ({capture, render: [], processes: []})),
		getProfile: vi.fn(async () => ({
			profile: {
				revision: 1,
				voiceFx: {inputDeviceId: agreedId, ...(proof !== undefined ? {standardMicSync: proof} : {})},
				sources: [{id: 'voice-mic', kind: 'voice-mic', deviceId: agreedId, deviceName: agreedName}],
			},
		})),
		updateProfile: vi.fn(async () => undefined),
		saveProfile: vi.fn(async () => undefined),
	};
	(globalThis as {window?: unknown}).window = {fluxerStudio: bridge};
	return bridge;
}

describe('passive verify keeps an already-synced send (real-device .39)', () => {
	it('empty browser labels do not kill the send when the selection is unchanged and the profile agrees', async () => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'Date']});
		await establishResolvedBaseline('default', 'wasapi-1', RME, `Default - ${RME}`);
		// No mic permission yet: labels are empty. The Master
		// path never captures through the browser. The standard
		// selection id is unchanged from the resolved baseline.
		setBrowserInputs(async () => [browserInput('default', ''), browserInput('browser-rme', '')]);
		// Expire the 5 s verified-success cache so verification
		// actually re-runs instead of returning the cached state.
		await vi.advanceTimersByTimeAsync(6_000);
		const state = await verifyStandardMicSync();
		expect(state.unresolved).toBe(false);
	});

	it('enumeration failure does not kill the send when the selection is unchanged and the profile agrees', async () => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'Date']});
		const bridge = await establishResolvedBaseline();
		bridge.listShareInputs.mockRejectedValue(new Error('engine warming up'));
		setBrowserInputs(async () => [browserInput('browser-rme', RME)]);
		await vi.advanceTimersByTimeAsync(6_000);
		const state = await verifyStandardMicSync();
		expect(state.unresolved).toBe(false);
	});

	it('explicit standard change still fails explicitly (no silent old-device send)', async () => {
		await establishResolvedBaseline();
		setSuccessBridge('wasapi-1', RME);
		setBrowserInputs(async () => [browserInput('default', ''), browserInput('browser-rme', '')]);
		voiceSettingsMock.inputDeviceId = 'browser-rme';
		noteStandardMicExplicitChange('browser-rme');
		const state = await verifyStandardMicSync();
		expect(state.unresolved).toBe(true);
		// The periodic re-verify of the same selection id must
		// not turn the failed explicit selection passive.
		const second = await verifyStandardMicSync();
		expect(second.unresolved).toBe(true);
		expect(getStandardSelectionGuard()).toMatchObject({deviceId: 'browser-rme', provisional: false});
	});

	it('disagreeing profile records still fail explicitly on empty labels', async () => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'Date']});
		const bridge = await establishResolvedBaseline('default', 'wasapi-1', RME, `Default - ${RME}`);
		bridge.getProfile.mockResolvedValue({
			profile: {
				revision: 1,
				voiceFx: {inputDeviceId: 'wasapi-other'},
				sources: [{id: 'voice-mic', kind: 'voice-mic', deviceId: 'wasapi-1', deviceName: RME}],
			},
		});
		setBrowserInputs(async () => [browserInput('default', '')]);
		await vi.advanceTimersByTimeAsync(6_000);
		const state = await verifyStandardMicSync();
		expect(state.unresolved).toBe(true);
	});
});

describe('persistent explicit-selection guard (audit high: periodic re-verify)', () => {
	it('explicit standard failure stays unresolved on the 2nd verify and recovers when name resolution works', async () => {
		await establishResolvedBaseline();
		// Explicitly pick OTHER while its label is unreadable:
		// profile still agrees on the old RME device.
		let bridge = setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}]);
		setBrowserInputs(async () => [browserInput('browser-rme', ''), browserInput('browser-other', '')]);
		voiceSettingsMock.inputDeviceId = 'browser-other';
		noteStandardMicExplicitChange('browser-other');
		const first = await verifyStandardMicSync();
		expect(first.unresolved).toBe(true);
		expect(getStandardSelectionGuard()).toMatchObject({deviceId: 'browser-other', provisional: false});
		// 2nd verify = StudioBridgeLifecycle's 5 s periodic
		// re-verify. The guard must not have evaporated into a
		// passive fallback resolving the old agreed device.
		const second = await verifyStandardMicSync();
		expect(second.unresolved).toBe(true);
		expect(getStandardSelectionGuard()).toMatchObject({deviceId: 'browser-other', provisional: false});
		expect(bridge.updateProfile).not.toHaveBeenCalled();
		// Label readable now, but no WASAPI endpoint matches:
		// still explicit no-send, never the old device.
		bridge = setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}]);
		setBrowserInputs(async () => [browserInput('browser-rme', RME), browserInput('browser-other', OTHER)]);
		const third = await verifyStandardMicSync();
		expect(third.unresolved).toBe(true);
		expect(getStandardSelectionGuard()).toMatchObject({deviceId: 'browser-other', provisional: false});
		// Name resolution becomes possible: periodic re-verify
		// recovers, writes the new device, clears the guard.
		bridge = setAgreedBridge('wasapi-1', RME, [
			{id: 'wasapi-1', name: RME},
			{id: 'wasapi-2', name: OTHER},
		]);
		const recovered = await verifyStandardMicSync();
		expect(recovered.unresolved).toBe(false);
		expect(getStandardSelectionGuard()).toBeNull();
		expect(bridge.updateProfile).toHaveBeenCalledWith(
			expect.objectContaining({
				patch: expect.objectContaining({
					voiceFx: {
						inputDeviceId: 'wasapi-2',
						// Name resolution persists the restart proof
						// binding this selection to the synced device.
						standardMicSync: {
							standardDeviceId: 'browser-other',
							studioDeviceId: 'wasapi-2',
							groupId: 'group-browser-other',
						},
					},
				}),
			}),
		);
	});

	it('a different explicit selection replaces the persistent guard', async () => {
		await establishResolvedBaseline();
		setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}]);
		setBrowserInputs(async () => [browserInput('browser-rme', RME), browserInput('browser-other', '')]);
		voiceSettingsMock.inputDeviceId = 'browser-other';
		noteStandardMicExplicitChange('browser-other');
		expect((await verifyStandardMicSync()).unresolved).toBe(true);
		expect(getStandardSelectionGuard()).toMatchObject({deviceId: 'browser-other', provisional: false});
		// Picking a different device explicitly supersedes the
		// failed selection instead of being blocked by it.
		voiceSettingsMock.inputDeviceId = 'browser-rme';
		noteStandardMicExplicitChange('browser-rme');
		expect(getStandardSelectionGuard()).toMatchObject({deviceId: 'browser-rme', provisional: true});
		const state = await verifyStandardMicSync();
		expect(state.unresolved).toBe(false);
		expect(getStandardSelectionGuard()).toBeNull();
	});

	it('watchdog demotion keeps the guard: re-verify still cannot fall back, name resolution recovers', async () => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'Date']});
		await establishResolvedBaseline();
		setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}]);
		setBrowserInputs(async () => [browserInput('browser-rme', ''), browserInput('browser-other', '')]);
		voiceSettingsMock.inputDeviceId = 'browser-other';
		// Verify is never called by the caller; the watchdog
		// demotes and re-verifies, which must fail explicitly
		// (empty label + standing guard), not fall back.
		noteStandardMicExplicitChange('browser-other');
		await vi.advanceTimersByTimeAsync(PROVISIONAL_GUARD_WATCHDOG_MS);
		expect(getStandardMicSyncState().unresolved).toBe(true);
		expect(getStandardSelectionGuard()).toMatchObject({deviceId: 'browser-other', provisional: false});
		const second = await verifyStandardMicSync();
		expect(second.unresolved).toBe(true);
		// Recovery once the name resolves.
		setAgreedBridge('wasapi-1', RME, [
			{id: 'wasapi-1', name: RME},
			{id: 'wasapi-2', name: OTHER},
		]);
		setBrowserInputs(async () => [browserInput('browser-rme', RME), browserInput('browser-other', OTHER)]);
		const recovered = await verifyStandardMicSync();
		expect(recovered.unresolved).toBe(false);
		expect(getStandardSelectionGuard()).toBeNull();
	});

	it('passive verify with a changed selection id (no explicit guard) never falls back', async () => {
		await establishResolvedBaseline();
		// Selection changed behind the sync's back (another
		// surface): no noteStandardMicExplicitChange, profile
		// still agrees on the old device, labels unreadable.
		// Profile agreement alone must not prove "unchanged".
		setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}]);
		setBrowserInputs(async () => [browserInput('browser-rme', ''), browserInput('browser-other', '')]);
		voiceSettingsMock.inputDeviceId = 'browser-other';
		expect(getStandardSelectionGuard()).toBeNull();
		const first = await verifyStandardMicSync();
		expect(first.unresolved).toBe(true);
		// The detected change is now guarded, so the 2nd
		// periodic verify cannot treat it as passive either.
		expect(getStandardSelectionGuard()).toMatchObject({deviceId: 'browser-other', provisional: false});
		const second = await verifyStandardMicSync();
		expect(second.unresolved).toBe(true);
		// Name resolution recovers the changed selection.
		setAgreedBridge('wasapi-1', RME, [
			{id: 'wasapi-1', name: RME},
			{id: 'wasapi-2', name: OTHER},
		]);
		setBrowserInputs(async () => [browserInput('browser-rme', RME), browserInput('browser-other', OTHER)]);
		const recovered = await verifyStandardMicSync();
		expect(recovered.unresolved).toBe(false);
		expect(getStandardSelectionGuard()).toBeNull();
	});

	it('mixer explicit failure does not resolve from the agreed profile while standard may differ', async () => {
		await establishResolvedBaseline();
		// Mixer profile edit already landed (profile agrees on
		// the mixer-chosen OTHER), but the standard selection
		// is still browser-rme and labels are unreadable, so
		// standard agreement is unproven.
		setSuccessBridge('wasapi-2', OTHER);
		setBrowserInputs(async () => [browserInput('browser-rme', ''), browserInput('browser-other', '')]);
		const failed = await syncStudioMicToStandard(OTHER, 'wasapi-2');
		expect(failed).toEqual({kind: 'none'});
		expect(getMixerSelectionGuard()).toMatchObject({name: OTHER, provisional: false});
		// Periodic re-verify: agreed == mixer device must NOT
		// resolve while the standard side may still differ.
		const first = await verifyStandardMicSync();
		expect(first.unresolved).toBe(true);
		expect(first.message).toContain(OTHER);
		const second = await verifyStandardMicSync();
		expect(second.unresolved).toBe(true);
		expect(getMixerSelectionGuard()).toMatchObject({name: OTHER, provisional: false});
		// Recovery: pick the same device on the standard side.
		setBrowserInputs(async () => [browserInput('browser-rme', RME), browserInput('browser-other', OTHER)]);
		voiceSettingsMock.inputDeviceId = 'browser-other';
		noteStandardMicExplicitChange('browser-other');
		const recovered = await verifyStandardMicSync();
		expect(recovered.unresolved).toBe(false);
		expect(getMixerSelectionGuard()).toBeNull();
		expect(getStandardSelectionGuard()).toBeNull();
	});

	it('verify observing the old id before the explicit write lands does not resolve the new selection', async () => {
		await establishResolvedBaseline();
		setAgreedBridge('wasapi-1', RME, [
			{id: 'wasapi-1', name: RME},
			{id: 'wasapi-2', name: OTHER},
		]);
		setBrowserInputs(async () => [browserInput('browser-rme', RME), browserInput('browser-other', OTHER)]);
		// Guard raised for browser-other, settings write has
		// not landed yet (still browser-rme): a reconcile
		// verify must not resolve the old device and clear it.
		noteStandardMicExplicitChange('browser-other');
		const early = await verifyStandardMicSync();
		expect(early.unresolved).toBe(true);
		expect(getStandardSelectionGuard()).toMatchObject({deviceId: 'browser-other'});
		// Write lands; verification of the selected id recovers.
		voiceSettingsMock.inputDeviceId = 'browser-other';
		const recovered = await verifyStandardMicSync();
		expect(recovered.unresolved).toBe(false);
		expect(getStandardSelectionGuard()).toBeNull();
	});

	it('profile-write failure after a unique name match does not fall back to the disproven agreed device', async () => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'Date']});
		await establishResolvedBaseline();
		// Passive re-verify, selection unchanged, but the
		// profile now agrees on OTHER while the standard label
		// uniquely proves RME and the corrective write fails:
		// resolving OTHER would send from the wrong device.
		const bridge = setAgreedBridge('wasapi-2', OTHER, [
			{id: 'wasapi-1', name: RME},
			{id: 'wasapi-2', name: OTHER},
		]);
		bridge.updateProfile.mockRejectedValue(new Error('profile write failed'));
		setBrowserInputs(async () => [browserInput('browser-rme', RME), browserInput('browser-other', OTHER)]);
		await vi.advanceTimersByTimeAsync(6_000);
		const state = await verifyStandardMicSync();
		expect(state.unresolved).toBe(true);
		expect(state.message).toContain('profile write failed');
	});
});

describe('restart: first passive verify needs persisted proof (audit input-sync)', () => {
	/** A fresh module instance = app restart: no in-memory
	 * last-resolved baseline, no guards, initial state. */
	async function freshSync() {
		vi.resetModules();
		return import('./MicDeviceSync');
	}

	const proofForRme = {standardDeviceId: 'browser-rme', studioDeviceId: 'wasapi-1', groupId: 'group-browser-rme'};

	it('selection changed while closed: empty labels stay explicit no-send, name resolution recovers', async () => {
		const sync = await freshSync();
		// Profile agrees on RME and the proof binds the OLD
		// selection; the stored standard selection is now OTHER
		// (changed while the app was closed) and labels are
		// unreadable. Sending from RME would be the old device.
		setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], proofForRme);
		setBrowserInputs(async () => [browserInput('browser-rme', ''), browserInput('browser-other', '')]);
		voiceSettingsMock.inputDeviceId = 'browser-other';
		const pending = sync.verifyStandardMicSync();
		// Unproven from the moment verification starts, so a
		// caller bounding its wait cannot publish the old device.
		expect(sync.getStandardMicSyncState().unresolved).toBe(true);
		const state = await pending;
		expect(state.unresolved).toBe(true);
		expect(state.message).toContain('選び直してください');
		// Periodic re-verify must not turn passive either.
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
		// Labels readable: name resolution syncs OTHER and
		// rewrites the proof for the new selection.
		const bridge = setAgreedBridge(
			'wasapi-1',
			RME,
			[
				{id: 'wasapi-1', name: RME},
				{id: 'wasapi-2', name: OTHER},
			],
			proofForRme,
		);
		setBrowserInputs(async () => [browserInput('browser-rme', RME), browserInput('browser-other', OTHER)]);
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(false);
		expect(bridge.updateProfile).toHaveBeenCalledWith(
			expect.objectContaining({
				patch: expect.objectContaining({
					voiceFx: {
						inputDeviceId: 'wasapi-2',
						standardMicSync: {
							standardDeviceId: 'browser-other',
							studioDeviceId: 'wasapi-2',
							groupId: 'group-browser-other',
						},
					},
				}),
			}),
		);
	});

	it('proof matching the current selection keeps the .39 empty-label send after restart', async () => {
		const sync = await freshSync();
		setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], proofForRme);
		setBrowserInputs(async () => [browserInput('browser-rme', ''), browserInput('browser-other', '')]);
		voiceSettingsMock.inputDeviceId = 'browser-rme';
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(false);
	});

	it('legacy profile without proof: empty labels are explicit no-send until name resolution writes the proof', async () => {
		const sync = await freshSync();
		setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}]);
		setBrowserInputs(async () => [browserInput('browser-rme', '')]);
		voiceSettingsMock.inputDeviceId = 'browser-rme';
		const state = await sync.verifyStandardMicSync();
		expect(state.unresolved).toBe(true);
		expect(state.message).toContain('選び直してください');
		const bridge = setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}]);
		setBrowserInputs(async () => [browserInput('browser-rme', RME)]);
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(false);
		// Already-agreed device, but the missing proof is
		// written so the next restart can fall back honestly.
		expect(bridge.updateProfile).toHaveBeenCalledWith(
			expect.objectContaining({
				patch: expect.objectContaining({
					voiceFx: {inputDeviceId: 'wasapi-1', standardMicSync: proofForRme},
				}),
			}),
		);
	});

	it('stale stored id (effective display is the default route) never falls back, even with a matching proof', async () => {
		const sync = await freshSync();
		setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], proofForRme);
		// browser-rme is gone; the settings UI effectively
		// shows the default route, whose label is unreadable.
		setBrowserInputs(async () => [browserInput('default', ''), browserInput('browser-other', '')]);
		voiceSettingsMock.inputDeviceId = 'browser-rme';
		const state = await sync.verifyStandardMicSync();
		expect(state.unresolved).toBe(true);
		expect(state.message).toContain('保存された入力デバイスが見つかりません');
		expect(state.message).toContain('選び直してください');
	});

	it('default route after restart: same group keeps sending, repointed route does not', async () => {
		const proof = {standardDeviceId: 'default', studioDeviceId: 'wasapi-1', groupId: 'group-default'};
		let sync = await freshSync();
		setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], proof);
		setBrowserInputs(async () => [browserInput('default', ''), browserInput('browser-rme', '')]);
		voiceSettingsMock.inputDeviceId = 'default';
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(false);

		sync = await freshSync();
		setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], proof);
		// OS default repointed at another endpoint while closed:
		// same 'default' id, different group, labels unreadable.
		setBrowserInputs(async () => [
			{kind: 'audioinput', deviceId: 'default', label: '', groupId: 'group-other-endpoint'},
			browserInput('browser-other', ''),
		]);
		voiceSettingsMock.inputDeviceId = 'default';
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
	});

	it('enumeration failure after restart: specific selection with proof sends, default route stays unproven', async () => {
		let sync = await freshSync();
		setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], proofForRme);
		setBrowserInputs(async () => {
			throw new Error('enumeration warming up');
		});
		voiceSettingsMock.inputDeviceId = 'browser-rme';
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(false);

		sync = await freshSync();
		setAgreedBridge(
			'wasapi-1',
			RME,
			[{id: 'wasapi-1', name: RME}],
			{standardDeviceId: 'default', studioDeviceId: 'wasapi-1', groupId: 'group-default'},
		);
		setBrowserInputs(async () => {
			throw new Error('enumeration warming up');
		});
		voiceSettingsMock.inputDeviceId = 'default';
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
	});

	it('name resolution without a group does not downgrade a group-bearing proof', async () => {
		const sync = await freshSync();
		const proof = {standardDeviceId: 'default', studioDeviceId: 'wasapi-1', groupId: 'group-default'};
		const bridge = setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], proof);
		// Label readable, but the browser row carries no
		// group this time (permission warming up): resolving
		// the same device must keep the stored group, not
		// overwrite the proof with groupId: null (which would
		// break the default-route restart fallback) and not
		// treat the stored proof as disproven.
		setBrowserInputs(async () => [
			{kind: 'audioinput', deviceId: 'default', label: `Default - ${RME}`, groupId: ''},
			browserInput('browser-rme', RME),
		]);
		voiceSettingsMock.inputDeviceId = 'default';
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(false);
		// Proof re-proved as-is: no downgrade write at all.
		expect(bridge.updateProfile).not.toHaveBeenCalled();
		// And the group-bearing proof still authorizes the
		// empty-label restart fallback afterwards.
		const restarted = await freshSync();
		setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], proof);
		setBrowserInputs(async () => [browserInput('default', ''), browserInput('browser-rme', '')]);
		voiceSettingsMock.inputDeviceId = 'default';
		expect((await restarted.verifyStandardMicSync()).unresolved).toBe(false);
	});

	it('a null-group proof is weak: it cannot authorize the default-route restart fallback', async () => {
		const sync = await freshSync();
		// Written by a resolution that observed no group: the
		// route endpoint identity is unproven, so empty labels
		// after restart stay explicit no-send (never send from
		// a possibly repointed route on a weak proof).
		setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], {
			standardDeviceId: 'default',
			studioDeviceId: 'wasapi-1',
			groupId: null,
		});
		setBrowserInputs(async () => [browserInput('default', ''), browserInput('browser-rme', '')]);
		voiceSettingsMock.inputDeviceId = 'default';
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
		// Functional recovery: once the label resolves by name
		// with a group, the proof is upgraded and sending
		// resumes.
		const bridge = setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], {
			standardDeviceId: 'default',
			studioDeviceId: 'wasapi-1',
			groupId: null,
		});
		setBrowserInputs(async () => [
			{kind: 'audioinput', deviceId: 'default', label: `Default - ${RME}`, groupId: 'group-default'},
			browserInput('browser-rme', RME),
		]);
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(false);
		expect(bridge.updateProfile).toHaveBeenCalledWith(
			expect.objectContaining({
				patch: expect.objectContaining({
					voiceFx: {
						inputDeviceId: 'wasapi-1',
						standardMicSync: {
							standardDeviceId: 'default',
							studioDeviceId: 'wasapi-1',
							groupId: 'group-default',
						},
					},
				}),
			}),
		);
	});

	it('proof naming a different studio device disproves the agreed profile after restart', async () => {
		const sync = await freshSync();
		// Profile was changed behind the sync's back: it now
		// agrees on OTHER while the proof for the current
		// selection names RME.
		setAgreedBridge('wasapi-2', OTHER, [{id: 'wasapi-2', name: OTHER}], proofForRme);
		setBrowserInputs(async () => [browserInput('browser-rme', '')]);
		voiceSettingsMock.inputDeviceId = 'browser-rme';
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
	});
});

describe('in-session stale selection', () => {
	it('selection device disappearing (stale id, default route shown) stops the fallback send', async () => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'Date']});
		await establishResolvedBaseline();
		setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], {
			standardDeviceId: 'browser-rme',
			studioDeviceId: 'wasapi-1',
			groupId: 'group-browser-rme',
		});
		setBrowserInputs(async () => [browserInput('default', ''), browserInput('browser-other', '')]);
		voiceSettingsMock.inputDeviceId = 'browser-rme';
		await vi.advanceTimersByTimeAsync(6_000);
		const state = await verifyStandardMicSync();
		expect(state.unresolved).toBe(true);
		expect(state.message).toContain('保存された入力デバイスが見つかりません');
	});
});

describe('stale-id proof contamination (audit: old-device send)', () => {
	async function freshSync() {
		vi.resetModules();
		return import('./MicDeviceSync');
	}

	it('stale id resolving the effective default route clears the proof and sets no baseline', async () => {
		const sync = await freshSync();
		// Stored selection is gone; the effective display is
		// the default route (RME). The profile still agrees on
		// OTHER with a proof binding the stale id to it.
		const bridge = setAgreedBridge(
			'wasapi-2',
			OTHER,
			[
				{id: 'wasapi-1', name: RME},
				{id: 'wasapi-2', name: OTHER},
			],
			{standardDeviceId: 'browser-stale', studioDeviceId: 'wasapi-2', groupId: 'group-other'},
		);
		setBrowserInputs(async () => [browserInput('default', `Default - ${RME}`), browserInput('browser-other', OTHER)]);
		voiceSettingsMock.inputDeviceId = 'browser-stale';
		// Readable effective label: name-resolve the route
		// device (the one the screen shows) and send.
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(false);
		// But the proof must NOT bind the stale id to the
		// route device: it is cleared in the same write.
		expect(bridge.updateProfile).toHaveBeenCalledWith(
			expect.objectContaining({
				patch: expect.objectContaining({
					voiceFx: {inputDeviceId: 'wasapi-1', standardMicSync: null},
				}),
			}),
		);
		// Next verification cannot enumerate: with no proof
		// and no in-session baseline for the stale id, the
		// agreed route device must not keep sending.
		setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], null);
		setBrowserInputs(async () => {
			throw new Error('enumeration warming up');
		});
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
	});

	it('contaminated proof for a stale id is purged on sight, then enumeration failure stays no-send', async () => {
		const sync = await freshSync();
		// Proof written by the old build: stale id bound to
		// the then-default device with the route's group.
		const bridge = setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], {
			standardDeviceId: 'browser-stale',
			studioDeviceId: 'wasapi-1',
			groupId: 'group-default',
		});
		setBrowserInputs(async () => [browserInput('default', ''), browserInput('browser-other', '')]);
		voiceSettingsMock.inputDeviceId = 'browser-stale';
		const state = await sync.verifyStandardMicSync();
		expect(state.unresolved).toBe(true);
		expect(state.message).toContain('保存された入力デバイスが見つかりません');
		// The disproven proof is purged from the profile so
		// it cannot authorize a later fallback.
		expect(bridge.updateProfile).toHaveBeenCalledWith(
			expect.objectContaining({
				patch: expect.objectContaining({voiceFx: {standardMicSync: null}}),
			}),
		);
		setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], null);
		setBrowserInputs(async () => {
			throw new Error('enumeration warming up');
		});
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
	});

	it('stale id with no default row never resolves an arbitrary first input', async () => {
		const sync = await freshSync();
		const bridge = setAgreedBridge('wasapi-1', RME, [
			{id: 'wasapi-1', name: RME},
			{id: 'wasapi-2', name: OTHER},
		]);
		// No 'default' row: the first enumerated row is not
		// the effective display and must not be resolved
		// (or bound to the stale id) by position.
		setBrowserInputs(async () => [browserInput('browser-other', OTHER)]);
		voiceSettingsMock.inputDeviceId = 'browser-stale';
		const state = await sync.verifyStandardMicSync();
		expect(state.unresolved).toBe(true);
		expect(state.message).toContain('保存された入力デバイスが見つかりません');
		expect(bridge.updateProfile).not.toHaveBeenCalled();
	});

	it('group contradiction disproves the proof and purges it (reconnected stale device)', async () => {
		const sync = await freshSync();
		// The stale device reconnected under its old id, but
		// the proof carries the default route's group from
		// the contamination: labels are empty, so only the
		// group can tell the proof names a different device.
		const bridge = setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], {
			standardDeviceId: 'browser-rme',
			studioDeviceId: 'wasapi-1',
			groupId: 'group-default-route',
		});
		setBrowserInputs(async () => [
			{kind: 'audioinput', deviceId: 'browser-rme', label: '', groupId: 'group-reconnected'},
		]);
		voiceSettingsMock.inputDeviceId = 'browser-rme';
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
		expect(bridge.updateProfile).toHaveBeenCalledWith(
			expect.objectContaining({
				patch: expect.objectContaining({voiceFx: {standardMicSync: null}}),
			}),
		);
		setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], null);
		setBrowserInputs(async () => {
			throw new Error('enumeration warming up');
		});
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
	});

	it('in-session: device disappears, effective route resolves, later enumeration failure does not fall back', async () => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'Date']});
		await establishResolvedBaseline();
		const bridge = setAgreedBridge(
			'wasapi-1',
			RME,
			[
				{id: 'wasapi-1', name: RME},
				{id: 'wasapi-2', name: OTHER},
			],
			{standardDeviceId: 'browser-rme', studioDeviceId: 'wasapi-1', groupId: 'group-browser-rme'},
		);
		// browser-rme disappeared; default route is OTHER
		// with a readable label.
		setBrowserInputs(async () => [browserInput('default', `Default - ${OTHER}`), browserInput('browser-other', OTHER)]);
		await vi.advanceTimersByTimeAsync(6_000);
		expect((await verifyStandardMicSync()).unresolved).toBe(false);
		expect(bridge.updateProfile).toHaveBeenCalledWith(
			expect.objectContaining({
				patch: expect.objectContaining({
					voiceFx: {inputDeviceId: 'wasapi-2', standardMicSync: null},
				}),
			}),
		);
		// Enumeration now fails: neither the cleared proof
		// nor a stale-id baseline may keep OTHER sending.
		setAgreedBridge('wasapi-2', OTHER, [{id: 'wasapi-2', name: OTHER}], null);
		setBrowserInputs(async () => {
			throw new Error('enumeration warming up');
		});
		await vi.advanceTimersByTimeAsync(6_000);
		expect((await verifyStandardMicSync()).unresolved).toBe(true);
	});
});

describe('disproven proof tombstone (audit: purge failure)', () => {
	async function freshSync() {
		vi.resetModules();
		return import('./MicDeviceSync');
	}

	it('stale id: failed purge write leaves the proof in the profile, but enumeration failure still stays no-send', async () => {
		const sync = await freshSync();
		const proof = {standardDeviceId: 'browser-stale', studioDeviceId: 'wasapi-1', groupId: 'group-default'};
		const bridge = setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], proof);
		// The purge (profile write) fails: the disproven proof
		// survives in the profile exactly as getProfile keeps
		// returning it below.
		bridge.updateProfile.mockRejectedValue(new Error('profile write failed'));
		setBrowserInputs(async () => [browserInput('default', ''), browserInput('browser-other', '')]);
		voiceSettingsMock.inputDeviceId = 'browser-stale';
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
		expect(bridge.updateProfile).toHaveBeenCalledWith(
			expect.objectContaining({
				patch: expect.objectContaining({voiceFx: {standardMicSync: null}}),
			}),
		);
		// Later verification cannot enumerate at all: the
		// unpurged proof must not authorize sending from the
		// old device (explicit no-send, no raw-mic bypass).
		setBrowserInputs(async () => {
			throw new Error('enumeration warming up');
		});
		const state = await sync.verifyStandardMicSync();
		expect(state.unresolved).toBe(true);
		expect(state.message).toContain('送信は停止しています');
		// Empty labels with the stale id absent stay no-send too.
		setBrowserInputs(async () => [browserInput('default', ''), browserInput('browser-other', '')]);
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
	});

	it('group contradiction: failed purge write does not let a later enumeration failure fall back', async () => {
		const sync = await freshSync();
		const bridge = setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], {
			standardDeviceId: 'browser-rme',
			studioDeviceId: 'wasapi-1',
			groupId: 'group-default-route',
		});
		bridge.updateProfile.mockRejectedValue(new Error('profile write failed'));
		setBrowserInputs(async () => [
			{kind: 'audioinput', deviceId: 'browser-rme', label: '', groupId: 'group-reconnected'},
		]);
		voiceSettingsMock.inputDeviceId = 'browser-rme';
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
		setBrowserInputs(async () => {
			throw new Error('enumeration warming up');
		});
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
	});

	it('purge profile-read failure: the unseen proof still cannot authorize a later fallback', async () => {
		const sync = await freshSync();
		const bridge = setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], {
			standardDeviceId: 'browser-stale',
			studioDeviceId: 'wasapi-1',
			groupId: 'group-default',
		});
		// The purge cannot even read the profile, so it never
		// sees (or clears) the disproven proof.
		bridge.getProfile.mockRejectedValueOnce(new Error('profile read failed'));
		setBrowserInputs(async () => [browserInput('default', ''), browserInput('browser-other', '')]);
		voiceSettingsMock.inputDeviceId = 'browser-stale';
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
		// Profile readable again, enumeration failing: the
		// surviving proof must stay unusable.
		setBrowserInputs(async () => {
			throw new Error('enumeration warming up');
		});
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
	});

	it('failed proof replacement after name resolution tombstones the disproven stored proof', async () => {
		const sync = await freshSync();
		// Stored proof binds the selection to OTHER; the
		// readable label proves RME, but writing the fresh
		// proof (and device sync) fails.
		const bridge = setAgreedBridge(
			'wasapi-2',
			OTHER,
			[
				{id: 'wasapi-1', name: RME},
				{id: 'wasapi-2', name: OTHER},
			],
			{standardDeviceId: 'browser-rme', studioDeviceId: 'wasapi-2', groupId: 'group-browser-rme'},
		);
		bridge.updateProfile.mockRejectedValue(new Error('profile write failed'));
		setBrowserInputs(async () => [browserInput('browser-rme', RME), browserInput('browser-other', OTHER)]);
		voiceSettingsMock.inputDeviceId = 'browser-rme';
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
		// Enumeration failure afterwards must not fall back on
		// the surviving OTHER proof.
		setBrowserInputs(async () => {
			throw new Error('enumeration warming up');
		});
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
	});

	it('tombstone survives a restart via the localStorage mirror when the purge write failed', async () => {
		const store = new Map<string, string>();
		const localStorage = {
			getItem: (key: string) => store.get(key) ?? null,
			setItem: (key: string, value: string) => void store.set(key, value),
			removeItem: (key: string) => void store.delete(key),
		};
		const proof = {standardDeviceId: 'browser-stale', studioDeviceId: 'wasapi-1', groupId: 'group-default'};
		let sync = await freshSync();
		let bridge = setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], proof);
		(window as {localStorage?: unknown}).localStorage = localStorage;
		bridge.updateProfile.mockRejectedValue(new Error('profile write failed'));
		setBrowserInputs(async () => [browserInput('default', ''), browserInput('browser-other', '')]);
		voiceSettingsMock.inputDeviceId = 'browser-stale';
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
		expect(store.size).toBe(1);
		// Restart: fresh module (no in-memory tombstone or
		// baseline), same localStorage, proof still unpurged
		// in the profile, and the first verification cannot
		// enumerate to re-observe the contradiction.
		sync = await freshSync();
		bridge = setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], proof);
		(window as {localStorage?: unknown}).localStorage = localStorage;
		setBrowserInputs(async () => {
			throw new Error('enumeration warming up');
		});
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
	});

	it('explicit re-pick writing a fresh proof clears the tombstone', async () => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'Date']});
		const sync = await freshSync();
		const oldProof = {standardDeviceId: 'browser-stale', studioDeviceId: 'wasapi-1', groupId: 'group-default'};
		const bridge = setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], oldProof);
		bridge.updateProfile.mockRejectedValue(new Error('profile write failed'));
		setBrowserInputs(async () => [browserInput('default', ''), browserInput('browser-other', '')]);
		voiceSettingsMock.inputDeviceId = 'browser-stale';
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
		// The device reconnects and the user explicitly picks
		// it again; name resolution writes a fresh proof.
		const recoveredBridge = setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], oldProof);
		setBrowserInputs(async () => [browserInput('browser-stale', RME), browserInput('browser-other', OTHER)]);
		sync.noteStandardMicExplicitChange('browser-stale');
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(false);
		const newProof = {
			standardDeviceId: 'browser-stale',
			studioDeviceId: 'wasapi-1',
			groupId: 'group-browser-stale',
		};
		expect(recoveredBridge.updateProfile).toHaveBeenCalledWith(
			expect.objectContaining({
				patch: expect.objectContaining({
					voiceFx: {inputDeviceId: 'wasapi-1', standardMicSync: newProof},
				}),
			}),
		);
		// Tombstone cleared: a later enumeration failure may
		// fall back on the fresh proof again.
		setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], newProof);
		setBrowserInputs(async () => {
			throw new Error('enumeration warming up');
		});
		await vi.advanceTimersByTimeAsync(6_000);
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(false);
	});

	it('explicit re-pick re-proving the already-stored proof clears the tombstone without a write', async () => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'Date']});
		const sync = await freshSync();
		const bridge = setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], {
			standardDeviceId: 'browser-rme',
			studioDeviceId: 'wasapi-1',
			groupId: 'group-old-endpoint',
		});
		bridge.updateProfile.mockRejectedValue(new Error('profile write failed'));
		setBrowserInputs(async () => [
			{kind: 'audioinput', deviceId: 'browser-rme', label: '', groupId: 'group-browser-rme'},
		]);
		voiceSettingsMock.inputDeviceId = 'browser-rme';
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
		// The profile now already holds exactly the proof the
		// readable label re-proves: no write is needed, and
		// the tombstone lifts with the re-proof.
		const proof = {standardDeviceId: 'browser-rme', studioDeviceId: 'wasapi-1', groupId: 'group-browser-rme'};
		const recoveredBridge = setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], proof);
		setBrowserInputs(async () => [browserInput('browser-rme', RME)]);
		sync.noteStandardMicExplicitChange('browser-rme');
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(false);
		expect(recoveredBridge.updateProfile).not.toHaveBeenCalled();
		setBrowserInputs(async () => {
			throw new Error('enumeration warming up');
		});
		await vi.advanceTimersByTimeAsync(6_000);
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(false);
	});
});

describe('disproven proof resurrection routes (audit: tombstone revival)', () => {
	async function freshSync() {
		vi.resetModules();
		return import('./MicDeviceSync');
	}

	function memoryLocalStorage() {
		const store = new Map<string, string>();
		const localStorage = {
			getItem: (key: string) => store.get(key) ?? null,
			setItem: (key: string, value: string) => void store.set(key, value),
			removeItem: (key: string) => void store.delete(key),
		};
		return {store, localStorage};
	}

	it('group contradiction with both profile reads failing: pending check judges the proof at the next fallback', async () => {
		const sync = await freshSync();
		const bridge = setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], {
			standardDeviceId: 'browser-rme',
			studioDeviceId: 'wasapi-1',
			groupId: 'group-default-route',
		});
		// Purge read AND agreed-state read both fail while the
		// enumerated group contradicts the stored proof: the
		// contradiction cannot be judged yet, but must not be
		// forgotten.
		bridge.getProfile
			.mockRejectedValueOnce(new Error('profile read failed'))
			.mockRejectedValueOnce(new Error('profile read failed'));
		setBrowserInputs(async () => [
			{kind: 'audioinput', deviceId: 'browser-rme', label: '', groupId: 'group-reconnected'},
		]);
		voiceSettingsMock.inputDeviceId = 'browser-rme';
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
		// Next verification cannot enumerate; the profile is
		// readable again and the proof still contradicts the
		// observed group: no fallback on the disproven proof.
		setBrowserInputs(async () => {
			throw new Error('enumeration warming up');
		});
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
		// Recovery only by name resolution writing a fresh proof.
		setBrowserInputs(async () => [
			{kind: 'audioinput', deviceId: 'browser-rme', label: RME, groupId: 'group-reconnected'},
		]);
		sync.noteStandardMicExplicitChange('browser-rme');
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(false);
	});

	it('pending group check consistent with the proof keeps the empty-label send', async () => {
		const sync = await freshSync();
		const bridge = setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], {
			standardDeviceId: 'browser-rme',
			studioDeviceId: 'wasapi-1',
			groupId: 'group-browser-rme',
		});
		bridge.getProfile
			.mockRejectedValueOnce(new Error('profile read failed'))
			.mockRejectedValueOnce(new Error('profile read failed'));
		setBrowserInputs(async () => [browserInput('browser-rme', '')]);
		voiceSettingsMock.inputDeviceId = 'browser-rme';
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
		// Enumeration fails next, but the proof group matches
		// the observed group: the pending check clears and the
		// legitimate proof keeps sending (.39 continuity).
		setBrowserInputs(async () => {
			throw new Error('enumeration warming up');
		});
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(false);
	});

	it('name proof with profile-read failure: pending name proof blocks the old proof at the next fallback', async () => {
		const sync = await freshSync();
		const bridge = setAgreedBridge(
			'wasapi-2',
			OTHER,
			[
				{id: 'wasapi-1', name: RME},
				{id: 'wasapi-2', name: OTHER},
			],
			{standardDeviceId: 'browser-rme', studioDeviceId: 'wasapi-2', groupId: 'group-browser-rme'},
		);
		// Label uniquely proves RME, but reading the profile to
		// replace the OTHER proof fails.
		bridge.getProfile.mockRejectedValueOnce(new Error('profile read failed'));
		setBrowserInputs(async () => [browserInput('browser-rme', RME), browserInput('browser-other', OTHER)]);
		voiceSettingsMock.inputDeviceId = 'browser-rme';
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
		// Enumeration failure afterwards: the surviving OTHER
		// proof must not authorize sending from OTHER.
		setBrowserInputs(async () => {
			throw new Error('enumeration warming up');
		});
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
	});

	it('name proof with write failure and no stored proof: baseline does not resurrect the old agreed device', async () => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'Date']});
		await establishResolvedBaseline();
		// Profile now agrees on OTHER with no proof; the label
		// proves RME but the corrective write fails.
		const bridge = setAgreedBridge('wasapi-2', OTHER, [
			{id: 'wasapi-1', name: RME},
			{id: 'wasapi-2', name: OTHER},
		]);
		bridge.updateProfile.mockRejectedValue(new Error('profile write failed'));
		setBrowserInputs(async () => [browserInput('browser-rme', RME), browserInput('browser-other', OTHER)]);
		await vi.advanceTimersByTimeAsync(6_000);
		expect((await verifyStandardMicSync()).unresolved).toBe(true);
		setBrowserInputs(async () => {
			throw new Error('enumeration warming up');
		});
		expect((await verifyStandardMicSync()).unresolved).toBe(true);
	});

	it('presence-unknown proof clearing write failure tombstones the surviving binding', async () => {
		const sync = await freshSync();
		const bridge = setAgreedBridge(
			'wasapi-2',
			OTHER,
			[
				{id: 'wasapi-1', name: RME},
				{id: 'wasapi-2', name: OTHER},
			],
			{standardDeviceId: 'browser-rme', studioDeviceId: 'wasapi-2', groupId: 'group-browser-rme'},
		);
		bridge.updateProfile.mockRejectedValue(new Error('profile write failed'));
		voiceSettingsMock.inputDeviceId = 'browser-rme';
		// Presence unknown: no fresh proof may be bound, the
		// write clears the stored proof — and that clearing
		// write fails, leaving the OTHER binding in place.
		const match = await sync.syncStandardMicToStudio(RME, undefined, undefined, 'browser-rme', {
			present: null,
		});
		expect(match).toBeNull();
		expect(sync.getStandardMicSyncState().unresolved).toBe(true);
		setBrowserInputs(async () => {
			throw new Error('enumeration warming up');
		});
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
	});

	it('proof naming a different device than the agreed profile tombstones against profile reload', async () => {
		const sync = await freshSync();
		const proof = {standardDeviceId: 'browser-rme', studioDeviceId: 'wasapi-1', groupId: 'group-browser-rme'};
		setAgreedBridge('wasapi-2', OTHER, [{id: 'wasapi-2', name: OTHER}], proof);
		setBrowserInputs(async () => [browserInput('browser-rme', '')]);
		voiceSettingsMock.inputDeviceId = 'browser-rme';
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
		// Profile reload restores agreement with the proof's
		// device: the binding must not resurrect without a
		// fresh name-resolution proof.
		setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], proof);
		setBrowserInputs(async () => {
			throw new Error('enumeration warming up');
		});
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
		setBrowserInputs(async () => [browserInput('browser-rme', RME)]);
		sync.noteStandardMicExplicitChange('browser-rme');
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(false);
	});

	it('stale selection resolving the effective route is not ridden by the 5s verified cache', async () => {
		const sync = await freshSync();
		setAgreedBridge(
			'wasapi-2',
			OTHER,
			[
				{id: 'wasapi-1', name: RME},
				{id: 'wasapi-2', name: OTHER},
			],
			{standardDeviceId: 'browser-stale', studioDeviceId: 'wasapi-2', groupId: 'group-other'},
		);
		setBrowserInputs(async () => [browserInput('default', `Default - ${RME}`), browserInput('browser-other', OTHER)]);
		voiceSettingsMock.inputDeviceId = 'browser-stale';
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(false);
		// Immediately afterwards enumeration fails: no cache
		// hit may keep the route device sending under the
		// stale selection.
		setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], null);
		setBrowserInputs(async () => {
			throw new Error('enumeration warming up');
		});
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
	});

	it('mirror clear-write failure does not resurrect a legitimately cleared tombstone', async () => {
		vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'Date']});
		const {store, localStorage} = memoryLocalStorage();
		let failMirrorWrites = false;
		const flakyStorage = {
			getItem: localStorage.getItem,
			setItem: (key: string, value: string) => {
				if (failMirrorWrites) throw new Error('mirror write failed');
				localStorage.setItem(key, value);
			},
			removeItem: (key: string) => {
				if (failMirrorWrites) throw new Error('mirror write failed');
				localStorage.removeItem(key);
			},
		};
		const sync = await freshSync();
		const oldProof = {standardDeviceId: 'browser-stale', studioDeviceId: 'wasapi-1', groupId: 'group-default'};
		const bridge = setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], oldProof);
		(window as {localStorage?: unknown}).localStorage = flakyStorage;
		bridge.updateProfile.mockRejectedValue(new Error('profile write failed'));
		setBrowserInputs(async () => [browserInput('default', ''), browserInput('browser-other', '')]);
		voiceSettingsMock.inputDeviceId = 'browser-stale';
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
		expect(store.size).toBe(1);
		// Reconnect + explicit re-pick writes a fresh proof,
		// but the mirror write clearing the tombstone fails:
		// the stale mirror entry must not re-add it.
		const newProof = {
			standardDeviceId: 'browser-stale',
			studioDeviceId: 'wasapi-1',
			groupId: 'group-browser-stale',
		};
		setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], oldProof);
		(window as {localStorage?: unknown}).localStorage = flakyStorage;
		setBrowserInputs(async () => [browserInput('browser-stale', RME), browserInput('browser-other', OTHER)]);
		failMirrorWrites = true;
		sync.noteStandardMicExplicitChange('browser-stale');
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(false);
		setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], newProof);
		(window as {localStorage?: unknown}).localStorage = flakyStorage;
		setBrowserInputs(async () => {
			throw new Error('enumeration warming up');
		});
		await vi.advanceTimersByTimeAsync(6_000);
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(false);
	});

	it('mirror record-write failure heals on next access and survives restart', async () => {
		const {store, localStorage} = memoryLocalStorage();
		let failMirrorWrites = true;
		const flakyStorage = {
			getItem: localStorage.getItem,
			setItem: (key: string, value: string) => {
				if (failMirrorWrites) throw new Error('mirror write failed');
				localStorage.setItem(key, value);
			},
			removeItem: localStorage.removeItem,
		};
		const proof = {standardDeviceId: 'browser-stale', studioDeviceId: 'wasapi-1', groupId: 'group-default'};
		let sync = await freshSync();
		const bridge = setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], proof);
		(window as {localStorage?: unknown}).localStorage = flakyStorage;
		bridge.updateProfile.mockRejectedValue(new Error('profile write failed'));
		setBrowserInputs(async () => [browserInput('default', ''), browserInput('browser-other', '')]);
		voiceSettingsMock.inputDeviceId = 'browser-stale';
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
		expect(store.size).toBe(0);
		// Next access re-persists the in-memory tombstone.
		failMirrorWrites = false;
		setBrowserInputs(async () => {
			throw new Error('enumeration warming up');
		});
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
		expect(store.size).toBe(1);
		// Restart with the healed mirror: still no-send.
		sync = await freshSync();
		setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], proof);
		(window as {localStorage?: unknown}).localStorage = flakyStorage;
		setBrowserInputs(async () => {
			throw new Error('enumeration warming up');
		});
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
	});

	it('tombstones are not evicted by count: the oldest disproof still blocks its proof', async () => {
		const {store, localStorage} = memoryLocalStorage();
		const seeded = ['browser-oldest', ...Array.from({length: 39}, (_, i) => `browser-other-${i}`)];
		store.set('fluxer-standard-mic-sync-proof-tombstones-v1', JSON.stringify(seeded));
		const sync = await freshSync();
		// One more disproof (stale id) must not evict the
		// oldest tombstone, whose proof may still sit unpurged
		// in the single proof slot.
		const bridge = setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], {
			standardDeviceId: 'browser-stale',
			studioDeviceId: 'wasapi-1',
			groupId: 'group-default',
		});
		(window as {localStorage?: unknown}).localStorage = localStorage;
		bridge.updateProfile.mockRejectedValue(new Error('profile write failed'));
		setBrowserInputs(async () => [browserInput('default', ''), browserInput('browser-other', '')]);
		voiceSettingsMock.inputDeviceId = 'browser-stale';
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
		// Selection returns to the oldest id; its unpurged
		// proof must not authorize an enumeration-failure send.
		setAgreedBridge('wasapi-1', RME, [{id: 'wasapi-1', name: RME}], {
			standardDeviceId: 'browser-oldest',
			studioDeviceId: 'wasapi-1',
			groupId: 'group-browser-oldest',
		});
		(window as {localStorage?: unknown}).localStorage = localStorage;
		setBrowserInputs(async () => {
			throw new Error('enumeration warming up');
		});
		voiceSettingsMock.inputDeviceId = 'browser-oldest';
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
	});
});

describe('pending proof check mirror precedence', () => {
	it('stale mirror pending check does not revert a newer in-session name proof', async () => {
		vi.resetModules();
		const sync = await import('./MicDeviceSync');
		const store = new Map<string, string>();
		// Mirror holds an older pending check naming OTHER as
		// the proven device; mirror writes now fail, so it
		// cannot be updated in place.
		store.set(
			'fluxer-standard-mic-sync-proof-tombstones-v1',
			JSON.stringify([{id: 'browser-rme', provenDeviceId: 'wasapi-2'}]),
		);
		const flakyStorage = {
			getItem: (key: string) => store.get(key) ?? null,
			setItem: () => {
				throw new Error('mirror write failed');
			},
			removeItem: () => {
				throw new Error('mirror write failed');
			},
		};
		const bridge = setAgreedBridge(
			'wasapi-2',
			OTHER,
			[
				{id: 'wasapi-1', name: RME},
				{id: 'wasapi-2', name: OTHER},
			],
			{standardDeviceId: 'browser-rme', studioDeviceId: 'wasapi-2', groupId: 'group-browser-rme'},
		);
		(window as {localStorage?: unknown}).localStorage = flakyStorage;
		bridge.updateProfile.mockRejectedValue(new Error('profile write failed'));
		// Label now proves RME; replacing the OTHER proof fails.
		setBrowserInputs(async () => [browserInput('browser-rme', RME), browserInput('browser-other', OTHER)]);
		voiceSettingsMock.inputDeviceId = 'browser-rme';
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
		// Enumeration failure: loading the stale mirror must
		// not revert the pending name proof to OTHER and let
		// the OTHER proof authorize the send.
		setBrowserInputs(async () => {
			throw new Error('enumeration warming up');
		});
		expect((await sync.verifyStandardMicSync()).unresolved).toBe(true);
	});
});

describe('screen-independent Master no-send report', () => {
	it('explicit guard reports masterSendBlocked at once; resolution clears it', async () => {
		const bridge = setSuccessBridge('wasapi-1', RME);
		setBrowserInputs(async () => [browserInput('browser-rme', RME)]);
		voiceSettingsMock.inputDeviceId = 'browser-rme';
		// No Discord mode / call surface involved: the sync-state
		// owner itself reports the block synchronously, so a live
		// Discord send stops its Master portion even with the
		// mode closed, and never sends from the old device.
		const countersBefore = getStandardMicSyncReportCounters();
		noteStandardMicExplicitChange('browser-rme');
		// The gate report carries its sequence and the explicit
		// unknown-PTT marker alongside the block: a partial
		// report must never be mistaken for a known-open gate.
		expect(bridge.updateActivity).toHaveBeenCalledWith(
			expect.objectContaining({
				source: 'voice',
				masterSendBlocked: true,
				pushToTalkGateKnown: false,
				gateSeq: expect.any(Number),
			}),
		);
		// Counter evidence: the explicit guard forced a report
		// even if the visible unresolved text was unchanged.
		expect(getStandardMicSyncReportCounters().forcedReports).toBe(countersBefore.forcedReports + 1);
		expect(getStandardMicSyncReportCounters().reports).toBeGreaterThan(countersBefore.reports);
		const state = await verifyStandardMicSync();
		expect(state.unresolved).toBe(false);
		expect(bridge.updateActivity).toHaveBeenLastCalledWith(
			expect.objectContaining({source: 'voice', masterSendBlocked: false}),
		);
	});

	it('mixer explicit selection also blocks Master synchronously', async () => {
		const bridge = setSuccessBridge('wasapi-1', RME);
		setBrowserInputs(async () => [browserInput('browser-rme', RME)]);
		voiceSettingsMock.inputDeviceId = 'browser-rme';
		noteStandardMicExplicitChange('browser-rme');
		await verifyStandardMicSync();
		bridge.updateActivity.mockClear();
		const countersBefore = getStandardMicSyncReportCounters();
		beginMixerMicExplicitSelection(RME, 'wasapi-1');
		expect(bridge.updateActivity).toHaveBeenCalledWith(
			expect.objectContaining({
				source: 'voice',
				masterSendBlocked: true,
				pushToTalkGateKnown: false,
				gateSeq: expect.any(Number),
			}),
		);
		expect(getStandardMicSyncReportCounters().forcedReports).toBe(countersBefore.forcedReports + 1);
		// Leave resolved state for other tests.
		noteStandardMicExplicitChange('browser-rme');
		await verifyStandardMicSync();
		expect(getStandardMicSyncState().unresolved).toBe(false);
	});
});
