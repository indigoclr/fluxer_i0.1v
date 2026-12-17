// SPDX-License-Identifier: AGPL-3.0-or-later

import {readFileSync} from 'node:fs';
import {describe, expect, it, vi} from 'vitest';
import {
	isSinkDeviceMissingError,
	isStoredDeviceIdStale,
	resolveEffectiveOutputSinkId,
	STALE_OUTPUT_DEVICE_NOTICE,
} from './DeviceOptionModel';
import {routeOutputToSink} from './OutputSinkRouting';

// Controllable device-manager state for resolveStoredOutputSinkId:
// cached enumeration plus the ensureDevices result / failure.
const deviceManagerMock = vi.hoisted(() => ({
	outputDevices: [] as Array<MediaDeviceInfo>,
	ensureDevices: vi.fn(),
}));
vi.mock('@app/features/voice/utils/VoiceDeviceManager', () => ({
	voiceDeviceManager: {
		getState: () => ({outputDevices: deviceManagerMock.outputDevices}),
		ensureDevices: deviceManagerMock.ensureDevices,
	},
}));

/**
 * Regression coverage for stale playback-output selections:
 * Discord receive / Monitor and the mic-test return must
 * start on the default route when the stored output device is
 * no longer enumerated (matching the selectors' not-detected
 * notice, selection preserved), re-apply the stored device
 * when it reconnects, and fall back to the default route —
 * never silence or a failed player — when the sink vanishes
 * between enumeration and start.
 */

function outputDevice(deviceId: string): MediaDeviceInfo {
	return {deviceId, label: deviceId, kind: 'audiooutput', groupId: `group-${deviceId}`} as MediaDeviceInfo;
}

const enumerated = [outputDevice('default'), outputDevice('{speakers}')];

describe('resolveEffectiveOutputSinkId', () => {
	it('starts a stale selection on the default route', () => {
		expect(resolveEffectiveOutputSinkId('{unplugged}', enumerated)).toBe('');
	});

	it('re-applies the stored device once it reconnects', () => {
		const reconnected = [...enumerated, outputDevice('{unplugged}')];
		expect(resolveEffectiveOutputSinkId('{unplugged}', reconnected)).toBe('{unplugged}');
	});

	it('keeps an enumerated selection and the role routes', () => {
		expect(resolveEffectiveOutputSinkId('{speakers}', enumerated)).toBe('{speakers}');
		expect(resolveEffectiveOutputSinkId('default', enumerated)).toBe('');
		expect(resolveEffectiveOutputSinkId('', enumerated)).toBe('');
		expect(resolveEffectiveOutputSinkId('communications', enumerated)).toBe('communications');
	});

	it('empty / failed enumeration is not-detected: default route, notice shown, selection preserved', () => {
		// Regression (audit: stale-sink pinning): resolving an
		// empty enumeration to the stored id pinned the player
		// to the stale sink — start fell back to the default
		// route while the requested id stayed stale, so the
		// reconnect resolved to that same id and never
		// restarted onto the device, and the not-detected
		// notice disappeared. Empty enumeration now means
		// not-detected everywhere: effective default route +
		// the shared notice, stored selection untouched, and
		// a later enumeration containing the device re-applies
		// it (the resolved id changes '' -> stored).
		expect(resolveEffectiveOutputSinkId('{speakers}', [])).toBe('');
		expect(isStoredDeviceIdStale('{speakers}', [])).toBe(true);
		expect(STALE_OUTPUT_DEVICE_NOTICE).toBe('選択した出力が未検出のため既定で再生中（選択は保持）');
		expect(resolveEffectiveOutputSinkId('{speakers}', enumerated)).toBe('{speakers}');
		expect(isStoredDeviceIdStale('{speakers}', enumerated)).toBe(false);
		// Roles are not specific devices, empty or not.
		expect(isStoredDeviceIdStale('default', [])).toBe(false);
		expect(isStoredDeviceIdStale('communications', [])).toBe(false);
		expect(isStoredDeviceIdStale('', [])).toBe(false);
	});
});

describe('isSinkDeviceMissingError', () => {
	it('recognizes only missing-device failures', () => {
		const notFound = new Error('device gone');
		notFound.name = 'NotFoundError';
		expect(isSinkDeviceMissingError(notFound)).toBe(true);
		expect(isSinkDeviceMissingError(new Error('sink not found'))).toBe(true);
		expect(isSinkDeviceMissingError(new Error('setSinkId unavailable'))).toBe(false);
		expect(isSinkDeviceMissingError('NotFoundError')).toBe(false);
	});
});

function fakeContext(setSinkId?: (id: string) => Promise<void>) {
	const destination = {kind: 'destination'};
	const context = {
		destination,
		...(setSinkId ? {setSinkId: vi.fn(setSinkId)} : {}),
		createMediaStreamDestination: vi.fn(() => {
			throw new Error('element route must not be reached');
		}),
	};
	const source = {connect: vi.fn()};
	return {
		context: context as unknown as AudioContext,
		source: source as unknown as AudioNode,
		destination,
		connect: source.connect,
		setSinkId: (context as {setSinkId?: ReturnType<typeof vi.fn>}).setSinkId,
	};
}

describe('routeOutputToSink', () => {
	it('connects the default route directly for an empty sink', async () => {
		const fake = fakeContext(async () => undefined);
		const routed = await routeOutputToSink({context: fake.context, source: fake.source, sinkId: ''});
		expect(routed.effectiveSinkId).toBe('');
		expect(fake.connect).toHaveBeenCalledWith(fake.destination);
		expect(fake.setSinkId).not.toHaveBeenCalled();
	});

	it('routes to an enumerated device sink', async () => {
		const fake = fakeContext(async () => undefined);
		const routed = await routeOutputToSink({context: fake.context, source: fake.source, sinkId: '{speakers}'});
		expect(routed.effectiveSinkId).toBe('{speakers}');
		expect(fake.setSinkId).toHaveBeenCalledWith('{speakers}');
		expect(fake.connect).toHaveBeenCalledWith(fake.destination);
	});

	it('falls back to the default route when the sink vanished mid-start', async () => {
		const notFound = new Error('gone');
		notFound.name = 'NotFoundError';
		const fake = fakeContext(async () => {
			throw notFound;
		});
		const routed = await routeOutputToSink({context: fake.context, source: fake.source, sinkId: '{unplugged}'});
		// Audible on the default route, not a failed player;
		// effective '' is what the poll compares against, so a
		// reconnect (resolving back to the stored id) restarts.
		expect(routed.effectiveSinkId).toBe('');
		expect(fake.connect).toHaveBeenCalledWith(fake.destination);
		expect(routed.element).toBeNull();
	});
});

describe('resolveStoredOutputSinkId (enumeration failure must not pin the stale sink)', () => {
	async function freshRouting() {
		vi.resetModules();
		return import('./OutputSinkRouting');
	}

	it('stale selection on the default route stays default when enumeration then fails or empties', async () => {
		const {resolveStoredOutputSinkId} = await freshRouting();
		// Known stale: enumerated outputs do not contain the
		// stored device, playback is on the default route.
		deviceManagerMock.outputDevices = enumerated;
		expect(await resolveStoredOutputSinkId('{unplugged}')).toBe('');
		// Enumeration now fails outright (ensure throws) with
		// nothing cached: still the default route, never the
		// stale id handed back as if enumerated.
		deviceManagerMock.outputDevices = [];
		deviceManagerMock.ensureDevices.mockRejectedValue(new Error('enumeration failed'));
		expect(await resolveStoredOutputSinkId('{unplugged}')).toBe('');
		// Enumeration succeeds but empty: not-detected, same.
		const routing2 = await freshRouting();
		deviceManagerMock.ensureDevices.mockResolvedValue({outputDevices: []});
		expect(await routing2.resolveStoredOutputSinkId('{unplugged}')).toBe('');
		// Reconnect: an enumeration containing the device
		// resolves back to the stored id, so the player poll
		// sees '' -> stored and restarts onto it by itself.
		deviceManagerMock.outputDevices = [...enumerated, outputDevice('{unplugged}')];
		expect(await routing2.resolveStoredOutputSinkId('{unplugged}')).toBe('{unplugged}');
	});

	it('enumerated selection resolves to itself; role routes pass through', async () => {
		const {resolveStoredOutputSinkId} = await freshRouting();
		deviceManagerMock.outputDevices = enumerated;
		expect(await resolveStoredOutputSinkId('{speakers}')).toBe('{speakers}');
		expect(await resolveStoredOutputSinkId('default')).toBe('');
		expect(await resolveStoredOutputSinkId('')).toBe('');
		expect(await resolveStoredOutputSinkId('communications')).toBe('communications');
	});
});

describe('stale-sink wiring (Discord receive / Monitor / mic test)', () => {
	// CRLF-normalize: the negative assertion below embeds a
	// literal newline, so on a CRLF checkout it would never
	// match and pass vacuously (06 empty-run finding).
	const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

	it('StudioLocalMonitor resolves the effective sink and re-resolves on poll', () => {
		const source = read('../studio/StudioLocalMonitor.ts');
		// Both buses (Discord receive 252, Monitor 1) start
		// through the effective-sink resolution, never the raw
		// stored id.
		expect(source).toContain('resolveStoredOutputSinkId(VoiceSettings.getOutputDeviceId())');
		expect(source).toContain('routeOutputToSink({context, source: outputGain, sinkId})');
		expect(source).not.toContain("id === 'default' ? '' : id");
		// Reconnect re-application: the poll compares the newly
		// resolved sink against the effective one.
		expect(source).toContain('nextSinkId === current.sinkId');
		expect(source).toContain('requestedSinkId');
	});

	it('Fluxer receive sync never applies the stored sink on empty / failed enumeration', () => {
		const source = read('../engine/VoiceOutputDeviceSync.ts');
		// Empty enumeration resolves to the effective default
		// route (selection preserved); the stored id is only
		// applied once an enumeration contains it, and the
		// device-list signature watch re-applies on reconnect.
		expect(source).toContain('state.outputDevices.length === 0');
		expect(source).toContain("return 'default';");
		expect(source).not.toContain('if (state.outputDevices.length === 0) {\n\t\treturn deviceId;');
		expect(source).toContain('outputSignature');
	});

	it('mic-test returns resolve the effective sink before routing', () => {
		for (const relative of [
			'../../user/components/modals/tabs/hooks/StudioFinalOutputMonitor.ts',
			'../../user/components/modals/tabs/hooks/StandardMicTestMonitor.ts',
		]) {
			const source = read(relative);
			expect(source).toContain('resolveStoredOutputSinkId(options.outputDeviceId');
			expect(source).toContain('routeOutputToSink({context, source: gain, sinkId})');
		}
	});
});
