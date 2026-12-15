// SPDX-License-Identifier: AGPL-3.0-or-later

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

/**
 * Real-component path for the new-device prompt switch: device
 * state change -> prompt candidate -> ConfirmModal onPrimary.
 * Only the module boundaries are mocked (settings store, mic sync
 * guard/verify, modal stack, device permission feed); candidate
 * selection and the prompt component itself run for real, so the
 * explicit-selection order guard -> write -> verify is pinned
 * where the user actually triggers it.
 */
const h = vi.hoisted(() => ({
	order: [] as Array<string>,
	modalRender: null as (() => unknown) | null,
	deviceStateCallback: null as ((state: unknown) => void) | null,
	inputDeviceId: 'mic-old',
	outputDeviceId: 'spk-old',
	updateSettings: vi.fn(),
	noteGuard: vi.fn(),
	failGuard: vi.fn(),
	verify: vi.fn(),
}));

vi.mock('@app/features/app/components/dialogs/ConfirmModal', () => ({
	ConfirmModal: () => null,
}));
vi.mock('@app/features/app/domain_migration/DomainMigrationDeviceRemap', () => ({
	remapMigratedDeviceIds: (ids: Array<string>) => ids,
}));
vi.mock('@app/features/app/state/RuntimeConfig', () => ({default: {productName: 'Fluxer'}}));
vi.mock('@app/features/auth/commands/AccountSwitcherModalCommands', () => ({
	isAccountSwitcherModalOpen: () => false,
}));
vi.mock('./NewDeviceMonitoring.module.css', () => ({default: {ignoreDeviceLink: 'ignore'}}));
vi.mock('@app/features/platform/utils/AppLogger', () => ({
	Logger: class {
		debug(): void {}
		info(): void {}
		warn(): void {}
		error(): void {}
	},
}));
vi.mock('@app/features/platform/utils/MobXPersistence', () => ({
	makePersistent: async () => undefined,
}));
vi.mock('@app/features/ui/commands/ModalCommands', () => ({
	modal: (render: () => unknown) => render,
	pushWithKey: (render: () => unknown) => {
		h.modalRender = render;
	},
	popWithKey: () => undefined,
}));
vi.mock('@app/features/voice/engine/VoiceDevicePermissionState', () => ({
	default: {
		subscribe: (callback: (state: unknown) => void) => {
			h.deviceStateCallback = callback;
			return () => undefined;
		},
		ensureDevices: async () => undefined,
	},
}));
vi.mock('@app/features/voice/state/VoiceSettings', () => ({
	default: {
		getInputDeviceId: () => h.inputDeviceId,
		getOutputDeviceId: () => h.outputDeviceId,
		updateSettings: (patch: {inputDeviceId?: string; outputDeviceId?: string}) => h.updateSettings(patch),
	},
}));
vi.mock('@app/features/voice/studio/MicDeviceSync', () => ({
	noteStandardMicExplicitChange: (deviceId: string) => h.noteGuard(deviceId),
	failStandardMicExplicitChange: (generation: number, message: string) => h.failGuard(generation, message),
	verifyStandardMicSync: () => h.verify(),
}));
vi.mock('@app/features/voice/utils/VoiceDeviceManager', () => ({
	getVoiceAudioDeviceMetadata: () => null,
	resolveEffectiveDeviceId: (selectedId: string, devices: ReadonlyArray<{deviceId: string}>) =>
		devices.some((device) => device.deviceId === selectedId)
			? selectedId
			: (devices.find((device) => device.deviceId === 'default')?.deviceId ?? null),
}));
vi.mock('@lingui/core/macro', () => ({
	msg: (descriptor: unknown) => descriptor,
	ph: (value: unknown) => value,
}));
vi.mock('@lingui/react/macro', () => ({
	Trans: ({children}: {children?: unknown}) => children ?? null,
}));

import monitoring from './NewDeviceMonitoring';

interface PromptProps {
	onPrimary: (dontAskAgain: boolean) => void;
	onSecondary: (dontAskAgain: boolean) => void;
}

function device(deviceId: string, label: string, groupId: string, kind: string): MediaDeviceInfo {
	return {deviceId, label, groupId, kind, toJSON: () => ({deviceId})} as MediaDeviceInfo;
}

function deviceState(inputDevices: Array<MediaDeviceInfo>, outputDevices: Array<MediaDeviceInfo>): unknown {
	return {permissionStatus: {audio: 'granted'}, inputDevices, outputDevices};
}

const micOld = device('mic-old', 'Old Mic', 'group-old', 'audioinput');
const spkOld = device('spk-old', 'Old Speaker', 'group-old-out', 'audiooutput');

/** Start monitoring, seed the known devices, then present the new
 * devices and return the shown prompt's handlers. */
async function promptFor(
	newInputs: Array<MediaDeviceInfo>,
	newOutputs: Array<MediaDeviceInfo>,
): Promise<PromptProps> {
	await monitoring.start();
	const callback = h.deviceStateCallback;
	expect(callback).not.toBeNull();
	callback!(deviceState([micOld], [spkOld]));
	expect(h.modalRender).toBeNull();
	callback!(deviceState([micOld, ...newInputs], [spkOld, ...newOutputs]));
	expect(h.modalRender).not.toBeNull();
	const element = h.modalRender!() as {props: PromptProps};
	return element.props;
}

beforeEach(() => {
	h.order = [];
	h.modalRender = null;
	h.deviceStateCallback = null;
	h.inputDeviceId = 'mic-old';
	h.outputDeviceId = 'spk-old';
	h.updateSettings.mockReset();
	h.noteGuard.mockReset();
	h.failGuard.mockReset();
	h.verify.mockReset();
	h.noteGuard.mockImplementation((deviceId: string) => {
		h.order.push(`guard:${deviceId}`);
		return 7;
	});
	h.updateSettings.mockImplementation((patch: {inputDeviceId?: string; outputDeviceId?: string}) => {
		h.order.push(`write:${JSON.stringify(patch)}`);
		if (patch.inputDeviceId != null) h.inputDeviceId = patch.inputDeviceId;
		if (patch.outputDeviceId != null) h.outputDeviceId = patch.outputDeviceId;
	});
	h.verify.mockImplementation(() => {
		h.order.push('verify');
		return Promise.resolve({unresolved: false, message: null});
	});
	h.failGuard.mockImplementation((generation: number, message: string) => {
		h.order.push(`fail:${generation}:${message}`);
	});
	monitoring.knownDeviceIds = [];
	monitoring.ignoredDeviceIds = [];
	monitoring.suppressAlerts = false;
	monitoring.setI18n({_: (descriptor: {message: string}) => descriptor.message} as never);
});

afterEach(() => {
	monitoring.dispose();
});

describe('new-device prompt switch (explicit selection guard -> write -> verify)', () => {
	it('input switch raises the guard before the write and verifies after it', async () => {
		const prompt = await promptFor([device('mic-new', 'New Mic', 'group-new', 'audioinput')], []);
		prompt.onPrimary(false);
		expect(h.order).toEqual(['guard:mic-new', 'write:{"inputDeviceId":"mic-new"}', 'verify']);
		expect(h.failGuard).not.toHaveBeenCalled();
		expect(h.inputDeviceId).toBe('mic-new');
	});

	it('input+output device writes both in one settings update under the input guard', async () => {
		const prompt = await promptFor(
			[device('mic-new', 'New Headset', 'group-headset', 'audioinput')],
			[device('spk-new', 'New Headset', 'group-headset', 'audiooutput')],
		);
		prompt.onPrimary(true);
		expect(h.order).toEqual([
			'guard:mic-new',
			'write:{"inputDeviceId":"mic-new","outputDeviceId":"spk-new"}',
			'verify',
		]);
		expect(monitoring.ignoredDeviceIds).toEqual(expect.arrayContaining(['mic-new', 'spk-new']));
	});

	it('output-only switch does not touch the mic sync guard or verification', async () => {
		const prompt = await promptFor([], [device('spk-new', 'New Speaker', 'group-new-out', 'audiooutput')]);
		prompt.onPrimary(false);
		expect(h.order).toEqual(['write:{"outputDeviceId":"spk-new"}']);
		expect(h.noteGuard).not.toHaveBeenCalled();
		expect(h.verify).not.toHaveBeenCalled();
		expect(h.outputDeviceId).toBe('spk-new');
	});

	it('a failed settings write demotes the guard to explicit no-send and never verifies', async () => {
		h.updateSettings.mockImplementation(() => {
			h.order.push('write:throws');
			throw new Error('settings store unavailable');
		});
		const prompt = await promptFor([device('mic-new', 'New Mic', 'group-new', 'audioinput')], []);
		expect(() => prompt.onPrimary(false)).toThrow('settings store unavailable');
		expect(h.order[0]).toBe('guard:mic-new');
		expect(h.order[1]).toBe('write:throws');
		expect(h.order[2]).toContain('fail:7:');
		expect(h.order[2]).toContain('選び直してください');
		expect(h.verify).not.toHaveBeenCalled();
	});

	it('a verification that throws demotes the guard at once instead of leaving it syncing', async () => {
		h.verify.mockImplementation(() => {
			h.order.push('verify');
			return Promise.reject(new Error('enumeration exploded'));
		});
		const prompt = await promptFor([device('mic-new', 'New Mic', 'group-new', 'audioinput')], []);
		prompt.onPrimary(false);
		await Promise.resolve();
		await Promise.resolve();
		expect(h.order.slice(0, 3)).toEqual(['guard:mic-new', 'write:{"inputDeviceId":"mic-new"}', 'verify']);
		expect(h.order[3]).toContain('fail:7:');
		expect(h.order[3]).toContain('同期確認に失敗');
		expect(h.order[3]).toContain('選び直してください');
	});

	it('dismissing the prompt writes nothing and raises no guard', async () => {
		const prompt = await promptFor([device('mic-new', 'New Mic', 'group-new', 'audioinput')], []);
		prompt.onSecondary(false);
		expect(h.order).toEqual([]);
		expect(h.inputDeviceId).toBe('mic-old');
	});
});
