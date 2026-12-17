// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it, vi} from 'vitest';
import {createNativeGatewayPreloadAPI} from './NativeGatewayPreload';

const AVAILABLE_ARG = '--fluxer-native-gateway-available=1';

function fakeRenderer(invoke: (channel: string, ...args: Array<unknown>) => Promise<unknown>) {
	return {invoke: vi.fn(invoke), on: vi.fn(), removeListener: vi.fn()};
}

describe('NativeGatewayPreload availability probe', () => {
	it('does not latch a transient probe rejection as permanently unavailable', async () => {
		let probes = 0;
		const renderer = fakeRenderer(async (channel) => {
			if (channel.endsWith(':is-available') || probes === 0) {
				probes += 1;
				if (probes === 1) throw new Error('handler not registered yet');
				return true;
			}
			return {connectionId: 'c1'};
		});
		const api = createNativeGatewayPreloadAPI(renderer, [AVAILABLE_ARG]).nativeGatewayTransport;
		await expect(api.create({} as never)).rejects.toThrow('unavailable');
		await expect(api.create({} as never)).resolves.toEqual({connectionId: 'c1'});
	});

	it('does not latch a false probe answer', async () => {
		let probes = 0;
		const renderer = fakeRenderer(async () => {
			probes += 1;
			return probes === 1 ? false : probes === 2 ? true : {connectionId: 'c2'};
		});
		const api = createNativeGatewayPreloadAPI(renderer, [AVAILABLE_ARG]).nativeGatewayTransport;
		await expect(api.create({} as never)).rejects.toThrow('unavailable');
		await expect(api.create({} as never)).resolves.toEqual({connectionId: 'c2'});
	});

	it('still caches a true probe answer', async () => {
		let probes = 0;
		const renderer = fakeRenderer(async () => {
			probes += 1;
			return probes === 1 ? true : {connectionId: `c${probes}`};
		});
		const api = createNativeGatewayPreloadAPI(renderer, [AVAILABLE_ARG]).nativeGatewayTransport;
		await expect(api.create({} as never)).resolves.toEqual({connectionId: 'c2'});
		await expect(api.create({} as never)).resolves.toEqual({connectionId: 'c3'});
		expect(probes).toBe(3);
	});
});
