// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it} from 'vitest';
import type {EngineClock} from './EngineClock';
import {GatewayClient} from './GatewayClient';
import type {GatewayTransportEvent} from './GatewayTransport';

function harness(heartbeatInterval: number): {delays: Array<number>; sent: Array<string>} {
	const delays: Array<number> = [];
	const sent: Array<string> = [];
	let onEvent: ((event: GatewayTransportEvent) => void) | null = null;
	let nextTimer = 1;
	const clock: EngineClock = {
		now: () => 0,
		setTimeout: (_callback, delayMs) => {
			delays.push(delayMs);
			return nextTimer++;
		},
		clearTimeout: () => undefined,
		random: () => 1,
	};
	const client = new GatewayClient({
		gatewayUrl: 'wss://gateway.example.invalid',
		address: null,
		proxy: null,
		pinnedCertificate: null,
		token: 'token',
		config: {properties: {}, apiVersion: 10, identifyFlags: 0},
		resume: null,
		compression: 'none',
		transport: (request) => {
			onEvent = request.onEvent;
			return {
				sendText: (text) => sent.push(text),
				sendBinary: () => undefined,
				close: () => undefined,
			};
		},
		clock,
		handlers: {onDispatch: () => undefined, onExit: () => undefined},
	});
	client.start();
	onEvent!({kind: 'open'});
	onEvent!({kind: 'text', data: JSON.stringify({op: 10, d: {heartbeat_interval: heartbeatInterval}})});
	return {delays, sent};
}

describe('GatewayClient heartbeat interval bounds', () => {
	it('clamps a near-zero server heartbeat interval instead of flooding heartbeats', () => {
		const {delays} = harness(1);
		// connect timeout, hello timeout, first heartbeat
		expect(delays[2]).toBeGreaterThanOrEqual(1_000);
	});

	it('clamps an overflowing server heartbeat interval instead of wrapping to ~1ms', () => {
		const {delays} = harness(10 ** 12);
		expect(delays[2]).toBeLessThanOrEqual(300_000);
		expect(delays[2]).toBeGreaterThanOrEqual(1_000);
	});

	it('keeps a normal heartbeat interval unchanged', () => {
		const {delays} = harness(41_250);
		expect(delays[2]).toBe(41_250);
	});
});
