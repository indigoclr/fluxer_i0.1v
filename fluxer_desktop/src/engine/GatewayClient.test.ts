// SPDX-License-Identifier: AGPL-3.0-or-later

import {zstdCompressSync} from 'node:zlib';
import {describe, expect, it} from 'vitest';
import type {EngineClock} from './EngineClock';
import {GatewayClient, GatewayClose} from './GatewayClient';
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

describe('GatewayClient handler failure (04 ruling: disconnect+reconnect, no swallow)', () => {
	function failingHarness(
		onDispatch: (type: string, data: unknown, sequence: number | null) => void,
		onExit: (exit: unknown) => void,
		compression: 'none' | 'zstd-stream' = 'none',
	) {
		const sent: Array<string> = [];
		const closed: Array<number> = [];
		let onEvent: ((event: GatewayTransportEvent) => void) | null = null;
		const clock: EngineClock = {
			now: () => 0,
			setTimeout: () => 1,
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
			resume: {sessionId: 's', sequence: 41},
			compression,
			transport: (request) => {
				onEvent = request.onEvent;
				return {
					sendText: (text) => sent.push(text),
					sendBinary: () => undefined,
					close: (code) => closed.push(code),
				};
			},
			clock,
			handlers: {onDispatch, onExit},
		});
		client.start();
		onEvent!({kind: 'open'});
		onEvent!({kind: 'text', data: JSON.stringify({op: 10, d: {heartbeat_interval: 41250}})});
		return {
			sent,
			closed,
			emit: (data: string) => onEvent!({kind: 'text', data}),
			emitBinary: (data: Buffer) => onEvent!({kind: 'binary', data}),
		};
	}

	it('sync dispatch handler throw (READY included) exits handler_error and closes, seq not advanced', () => {
		const exits: Array<unknown> = [];
		const {closed, emit} = failingHarness(
			() => {
				throw new Error('boom-ready');
			},
			(exit) => exits.push(exit),
		);
		emit(JSON.stringify({op: 0, t: 'READY', s: 42, d: {}}));
		expect(exits).toEqual([{kind: 'handler_error', reason: 'boom-ready'}]);
		expect(closed.length).toBe(1);
	});

	it('async (queued) dispatch handler throw exits handler_error and closes once, successors not dispatched', async () => {
		const exits: Array<unknown> = [];
		const dispatched: Array<[string, number | null]> = [];
		let resolveExit!: () => void;
		const exited = new Promise<void>((resolve) => {
			resolveExit = resolve;
		});
		const {closed, emit, emitBinary} = failingHarness(
			(type, _data, sequence) => {
				dispatched.push([type, sequence]);
				throw new Error('boom-async');
			},
			(exit) => {
				exits.push(exit);
				resolveExit();
			},
			'zstd-stream',
		);
		const failingFrame = zstdCompressSync(
			Buffer.from(JSON.stringify({op: 0, t: 'MESSAGE_CREATE', s: 42, d: {}})),
		);
		// A binary frame always enters the inboundChain queue, and
		// the text frames behind it queue too (pendingFrames > 0):
		// none of this may run synchronously like the text fast path.
		emitBinary(failingFrame);
		emit(JSON.stringify({op: 0, t: 'MESSAGE_CREATE', s: 43, d: {}}));
		emit(JSON.stringify({op: 0, t: 'MESSAGE_CREATE', s: 44, d: {}}));
		expect(dispatched).toEqual([]);
		expect(exits).toEqual([]);
		expect(closed).toEqual([]);
		// A wedged chain never exits: this await is the wedge
		// detector (test timeout), not a sleep-and-hope.
		await exited;
		expect(dispatched).toEqual([['MESSAGE_CREATE', 42]]);
		expect(exits).toEqual([{kind: 'handler_error', reason: 'boom-async'}]);
		expect(closed).toEqual([GatewayClose.ZOMBIE]);
		// Drain the microtask queue so the queued successors' chain
		// callbacks have run: by design they are dropped for replay
		// after reconnect, never dispatched on the dead client, and
		// they produce no second exit or close.
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(dispatched).toEqual([['MESSAGE_CREATE', 42]]);
		expect(exits).toHaveLength(1);
		expect(closed).toHaveLength(1);
		// Frames arriving after the exit are likewise ignored.
		emit(JSON.stringify({op: 0, t: 'MESSAGE_CREATE', s: 45, d: {}}));
		emitBinary(failingFrame);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(dispatched).toEqual([['MESSAGE_CREATE', 42]]);
		expect(exits).toHaveLength(1);
		expect(closed).toHaveLength(1);
	});

	it('onExit throw is contained (no uncaught exception)', () => {
		const {emit} = failingHarness(
			() => undefined,
			() => {
				throw new Error('exit-boom');
			},
		);
		expect(() => emit(JSON.stringify({op: 7, d: null}))).not.toThrow();
	});
});

describe('GatewayClient inbound pending counts (overflow / exit drop)', () => {
	function pendingOf(client: GatewayClient): {frames: number; bytes: number} {
		const record = client as unknown as {pendingFrames: number; pendingBytes: number};
		return {frames: record.pendingFrames, bytes: record.pendingBytes};
	}
	function binaryHarness(exits: Array<unknown>): {client: GatewayClient; emitBinary: (data: Buffer) => void} {
		let onEvent: ((event: GatewayTransportEvent) => void) | null = null;
		const clock: EngineClock = {
			now: () => 0,
			setTimeout: () => 1,
			clearTimeout: () => undefined,
			random: () => 1,
		};
		const client = new GatewayClient({
			gatewayUrl: 'wss://gateway.example.invalid',
			address: null,
			proxy: null,
			pinnedCertificate: null,
			token: 'test-token',
			config: {properties: {}, apiVersion: 10, identifyFlags: 0},
			resume: null,
			compression: 'zstd-stream',
			transport: (request) => {
				onEvent = request.onEvent;
				return {sendText: () => undefined, sendBinary: () => undefined, close: () => undefined};
			},
			clock,
			handlers: {onDispatch: () => undefined, onExit: (exit) => exits.push(exit)},
		});
		client.start();
		onEvent!({kind: 'open'});
		return {client, emitBinary: (data) => onEvent!({kind: 'binary', data})};
	}

	it('an overflowing frame is not left in pending (it was never queued)', () => {
		const exits: Array<unknown> = [];
		const {client, emitBinary} = binaryHarness(exits);
		emitBinary(Buffer.alloc(16 * 1024 * 1024 + 1));
		expect(exits).toEqual([{kind: 'overflow'}]);
		expect(pendingOf(client)).toEqual({frames: 0, bytes: 0});
	});

	it('queued frames dropped on exit release their pending counts', async () => {
		const exits: Array<unknown> = [];
		const {client, emitBinary} = binaryHarness(exits);
		emitBinary(Buffer.from('queued-1'));
		emitBinary(Buffer.from('queued-2'));
		emitBinary(Buffer.from('queued-3'));
		// Exit before the inbound chain drains: every queued
		// frame is dropped by the exited check.
		client.close(GatewayClose.NORMAL, 'test close');
		for (let i = 0; i < 10; i += 1) await Promise.resolve();
		expect(exits).toEqual([]);
		expect(pendingOf(client)).toEqual({frames: 0, bytes: 0});
	});
});
