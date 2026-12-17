// SPDX-License-Identifier: AGPL-3.0-or-later

import {spawn} from 'node:child_process';
import {parseStudioEngineStdinCounters} from '@fluxer/desktop_ipc/src/StudioEngineStdinContract';
import {describe, expect, it} from 'vitest';

import {
	STUDIO_STDIN_EDITOR_CAP,
	StudioEngineStdinWriter,
	type StudioEngineStdinWriteResult,
} from '@electron/main/StudioEngineStdin';

/** Scripted sink: `results` are consumed per write, then `rest`. */
function fakeSink(results: Array<StudioEngineStdinWriteResult> = [], rest: StudioEngineStdinWriteResult = 'written') {
	const lines: Array<string> = [];
	return {
		lines,
		labels: () => lines.map((line) => (JSON.parse(line) as {label: string}).label),
		write: (line: string): StudioEngineStdinWriteResult => {
			const result = results.shift() ?? rest;
			// 'failed' means the stream never accepted the line.
			if (result !== 'failed') lines.push(line);
			return result;
		},
	};
}

const cmd = (label: string, pad = 0) => JSON.stringify({label, ...(pad > 0 ? {pad: 'x'.repeat(pad)} : {})});

describe('StudioEngineStdinWriter', () => {
	it('passes commands straight through in offer order while the engine keeps up', () => {
		const sink = fakeSink();
		const writer = new StudioEngineStdinWriter();
		writer.attach(sink);
		expect(writer.offer('configure', cmd('cfg'))).toBe(true);
		expect(writer.offer('activity', cmd('act'))).toBe(true);
		expect(writer.offer('editor', cmd('open-a'), 'a')).toBe(true);
		expect(writer.offer('ping', cmd('ping'))).toBe(true);
		expect(sink.labels()).toEqual(['cfg', 'act', 'open-a', 'ping']);
		expect(sink.lines.every((line) => line.endsWith('\n'))).toBe(true);
		expect(writer.snapshot()).toMatchObject({linesWritten: 4, pendingNow: 0, blockedNow: false});
	});

	it('holds only the latest snapshot per kind while blocked and flushes configure -> activity -> editors -> always-on-top -> ping on drain', () => {
		const sink = fakeSink(['backpressured']);
		const writer = new StudioEngineStdinWriter();
		writer.attach(sink);
		writer.offer('configure', cmd('cfg-0'));
		// Drag ticks + gate churn + toggles behind a wedged pipe,
		// offered in scrambled order: flush order is the contract,
		// not arrival order.
		writer.offer('ping', cmd('ping-1'));
		writer.offer('ping', cmd('ping-2'));
		writer.offer('editor', cmd('open-a'), 'a');
		writer.offer('activity', cmd('act-1'));
		writer.offer('configure', cmd('cfg-1'));
		writer.offer('editor-always-on-top', cmd('aot-1'));
		writer.offer('activity', cmd('act-2'));
		writer.offer('configure', cmd('cfg-2'));
		writer.offer('editor-always-on-top', cmd('aot-2'));
		expect(sink.labels()).toEqual(['cfg-0']);
		expect(writer.snapshot()).toMatchObject({
			blockedNow: true,
			pendingNow: 5,
			configureCoalesced: 1,
			activityCoalesced: 1,
			alwaysOnTopCoalesced: 1,
			pingCoalesced: 1,
			backpressureEvents: 1,
		});
		writer.drain();
		expect(sink.labels()).toEqual(['cfg-0', 'cfg-2', 'act-2', 'open-a', 'aot-2', 'ping-2']);
		expect(writer.snapshot()).toMatchObject({pendingNow: 0, blockedNow: false, drainRecoveries: 1});
	});

	it('bounds a drag flood to one pending configure however long the engine stops reading', () => {
		const sink = fakeSink(['backpressured']);
		const writer = new StudioEngineStdinWriter();
		writer.attach(sink);
		writer.offer('configure', cmd('cfg-0', 10_000));
		for (let i = 1; i <= 10_000; i += 1) writer.offer('configure', cmd(`cfg-${i}`, 10_000));
		const snapshot = writer.snapshot();
		expect(snapshot.pendingNow).toBe(1);
		expect(snapshot.pendingCharsNow).toBeLessThan(11_000);
		expect(snapshot.configureCoalesced).toBe(9_999);
		expect(sink.lines).toHaveLength(1);
		writer.drain();
		expect(sink.labels()).toEqual(['cfg-0', 'cfg-10000']);
	});

	it('keeps per-slot editor final intent in final-intent order', () => {
		const sink = fakeSink(['backpressured']);
		const writer = new StudioEngineStdinWriter();
		writer.attach(sink);
		writer.offer('configure', cmd('cfg'));
		writer.offer('editor', cmd('open-a'), 'a');
		writer.offer('editor', cmd('open-b'), 'b');
		writer.offer('editor', cmd('close-a'), 'a'); // close cancels the pending open
		writer.offer('editor', cmd('close-c'), 'c');
		writer.offer('editor', cmd('open-c'), 'c'); // reopen is the final intent
		writer.drain();
		expect(sink.labels()).toEqual(['cfg', 'open-b', 'close-a', 'open-c']);
		expect(writer.snapshot().editorCoalesced).toBe(2);
	});

	it('rejects a new editor slot at the cap (counted) but always accepts a held slot', () => {
		const sink = fakeSink(['backpressured']);
		const writer = new StudioEngineStdinWriter();
		writer.attach(sink);
		writer.offer('configure', cmd('cfg'));
		for (let i = 0; i < STUDIO_STDIN_EDITOR_CAP; i += 1) {
			expect(writer.offer('editor', cmd(`open-${i}`), `slot-${i}`)).toBe(true);
		}
		expect(writer.offer('editor', cmd('open-extra'), 'slot-extra')).toBe(false);
		expect(writer.offer('editor', cmd('close-0'), 'slot-0')).toBe(true);
		expect(writer.snapshot()).toMatchObject({
			editorOverflowRejected: 1,
			pendingNow: STUDIO_STDIN_EDITOR_CAP,
		});
		writer.drain();
		expect(sink.labels()).not.toContain('open-extra');
		expect(sink.labels()).toContain('close-0');
	});

	it('stops mid-flush on renewed backpressure and resumes the remainder on the next drain', () => {
		const sink = fakeSink(['backpressured', 'backpressured']);
		const writer = new StudioEngineStdinWriter();
		writer.attach(sink);
		writer.offer('configure', cmd('cfg-0'));
		writer.offer('configure', cmd('cfg-1'));
		writer.offer('activity', cmd('act'));
		writer.offer('editor', cmd('open-a'), 'a');
		writer.drain(); // cfg-1 accepted but backpressures again
		expect(sink.labels()).toEqual(['cfg-0', 'cfg-1']);
		expect(writer.snapshot()).toMatchObject({blockedNow: true, pendingNow: 2, backpressureEvents: 2});
		// A newer activity still supersedes the held one.
		writer.offer('activity', cmd('act-2'));
		writer.drain();
		expect(sink.labels()).toEqual(['cfg-0', 'cfg-1', 'act-2', 'open-a']);
		expect(writer.snapshot().drainRecoveries).toBe(2);
	});

	it('shutdown bypasses a blocked queue, discards the pending tail counted, and is terminal', () => {
		const sink = fakeSink(['backpressured']);
		const writer = new StudioEngineStdinWriter();
		writer.attach(sink);
		writer.offer('configure', cmd('cfg-0'));
		writer.offer('configure', cmd('cfg-1'));
		writer.offer('activity', cmd('act'));
		writer.offer('editor', cmd('open-a'), 'a');
		expect(writer.offer('shutdown', cmd('shutdown'))).toBe(true);
		expect(sink.labels()).toEqual(['cfg-0', 'shutdown']);
		expect(writer.offer('configure', cmd('cfg-2'))).toBe(false);
		expect(writer.offer('editor', cmd('close-a'), 'a')).toBe(false);
		writer.drain(); // nothing may flush after the terminal line
		expect(sink.labels()).toEqual(['cfg-0', 'shutdown']);
		expect(writer.snapshot()).toMatchObject({
			pendingDiscardedOnShutdown: 3,
			rejectedAfterShutdown: 2,
			pendingNow: 0,
		});
	});

	it('pending commands die with their generation and are never replayed into the next process', () => {
		const first = fakeSink(['backpressured']);
		const writer = new StudioEngineStdinWriter();
		writer.attach(first);
		writer.offer('configure', cmd('cfg-old-0'));
		writer.offer('configure', cmd('cfg-old-1'));
		writer.offer('activity', cmd('act-old'));
		writer.offer('editor', cmd('open-old'), 'a');
		writer.detach(); // engine exited while wedged
		expect(writer.offer('configure', cmd('cfg-gone'))).toBe(false);
		const second = fakeSink();
		writer.attach(second);
		writer.drain(); // a stale drain must not resurrect anything
		writer.offer('configure', cmd('cfg-new'));
		writer.offer('activity', cmd('act-new'));
		expect(second.labels()).toEqual(['cfg-new', 'act-new']);
		expect(writer.snapshot()).toMatchObject({
			pendingDiscardedOnGenerationEnd: 3,
			rejectedWithoutEngine: 1,
			// Cumulative across generations, never reset.
			backpressureEvents: 1,
			linesWritten: 3,
		});
	});

	it('a synchronous write failure keeps the line pending and the next offer retries without a drain', () => {
		const sink = fakeSink(['failed']);
		const writer = new StudioEngineStdinWriter();
		writer.attach(sink);
		// Held, not lost: the caller may record dedupe.
		expect(writer.offer('configure', cmd('cfg'))).toBe(true);
		expect(writer.snapshot()).toMatchObject({writeFailures: 1, pendingNow: 1, blockedNow: false});
		expect(sink.lines).toHaveLength(0);
		writer.offer('activity', cmd('act'));
		expect(sink.labels()).toEqual(['cfg', 'act']);
	});

	it('a failed shutdown write is reported false and counted (kill timer owns recovery)', () => {
		const sink = fakeSink([], 'failed');
		const writer = new StudioEngineStdinWriter();
		writer.attach(sink);
		expect(writer.offer('shutdown', cmd('shutdown'))).toBe(false);
		expect(writer.snapshot().writeFailures).toBe(1);
	});
});

describe('StudioEngineStdinWriter against a real child that stops reading', () => {
	it('coalesces behind a full pipe and delivers only the latest intent on recovery', async () => {
		// The child does not touch stdin for 600 ms (wedged engine),
		// then reads every line and reports the labels it received.
		const script = `
			setTimeout(() => {
				let buffer = '';
				const labels = [];
				process.stdin.on('data', (chunk) => {
					buffer += chunk;
					let at;
					while ((at = buffer.indexOf('\\n')) >= 0) {
						const line = buffer.slice(0, at);
						buffer = buffer.slice(at + 1);
						if (line) labels.push(JSON.parse(line).label);
					}
					if (labels.includes('shutdown')) {
						process.stdout.write(JSON.stringify(labels));
						process.exit(0);
					}
				});
			}, 600);
		`;
		// Bounded child (12 s < 15 s test budget, drain deadline
		// 10 s inside it): a child that never exits is killed
		// instead of leaving `await received` unbounded.
		const child = spawn(process.execPath, ['-e', script], {
			stdio: ['pipe', 'pipe', 'pipe'],
			timeout: 12_000,
			killSignal: 'SIGTERM',
		});
		try {
			const writer = new StudioEngineStdinWriter();
			writer.attach({
				write: (line) => {
					try {
						return child.stdin.write(line) ? 'written' : 'backpressured';
					} catch {
						return 'failed';
					}
				},
			});
			child.stdin.on('drain', () => writer.drain());
			// One configure far past the pipe + Node high-water mark,
			// then a drag flood and gate churn while nobody reads.
			writer.offer('configure', cmd('cfg-0', 2_000_000));
			expect(writer.snapshot().blockedNow).toBe(true);
			for (let i = 1; i <= 500; i += 1) writer.offer('configure', cmd(`cfg-${i}`, 50_000));
			for (let i = 1; i <= 50; i += 1) writer.offer('activity', cmd(`act-${i}`));
			writer.offer('editor', cmd('open-a'), 'a');
			writer.offer('editor', cmd('close-a'), 'a');
			expect(writer.snapshot()).toMatchObject({
				pendingNow: 3,
				configureCoalesced: 499,
				activityCoalesced: 49,
				editorCoalesced: 1,
			});
			// Node's own buffer holds only the one accepted line.
			expect(child.stdin.writableLength).toBeLessThanOrEqual(2_100_000);
			const received = new Promise<Array<string>>((resolve, reject) => {
				let out = '';
				child.stdout.on('data', (chunk) => { out += chunk; });
				child.on('exit', () => {
					try { resolve(JSON.parse(out) as Array<string>); } catch (error) { reject(error as Error); }
				});
				child.on('error', reject);
			});
			// Wait for drain recovery to flush the tail, then stop it.
			const deadline = Date.now() + 10_000;
			while (writer.snapshot().pendingNow > 0) {
				if (Date.now() > deadline) throw new Error('stdin tail never drained');
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			expect(writer.snapshot().drainRecoveries).toBeGreaterThanOrEqual(1);
			writer.offer('shutdown', cmd('shutdown'));
			await expect(received).resolves.toEqual(['cfg-0', 'cfg-500', 'act-50', 'close-a', 'shutdown']);
		} finally {
			child.kill();
		}
	}, 15_000);
});

describe('StudioEngineStdinCounters wire contract', () => {
	it('real writer snapshots parse on the renderer side at every stage', () => {
		// Producer/consumer proof, not a hand-built fixture: if the
		// writer ever emits a state the shared parser calls
		// impossible (or a counter is renamed/dropped), the settings
		// diagnostics would read 応答不正 forever and this fails first.
		const sink = fakeSink(['backpressured'], 'written');
		const writer = new StudioEngineStdinWriter();
		const stages: Array<unknown> = [writer.snapshot()];
		writer.offer('configure', cmd('no-engine'));
		stages.push(writer.snapshot());
		writer.attach(sink);
		writer.offer('configure', cmd('cfg-0')); // backpressured, empty tail
		stages.push(writer.snapshot());
		writer.offer('configure', cmd('cfg-1'));
		writer.offer('configure', cmd('cfg-2')); // coalesced
		writer.offer('editor', cmd('open-a'), 'a');
		stages.push(writer.snapshot()); // blocked, pending tail
		writer.drain();
		stages.push(writer.snapshot()); // recovered
		writer.offer('shutdown', cmd('shutdown'));
		writer.offer('ping', cmd('late')); // rejected after shutdown
		stages.push(writer.snapshot());
		writer.detach();
		stages.push(writer.snapshot());
		for (const stage of stages) {
			// Through JSON, like the IPC reply actually travels.
			expect(parseStudioEngineStdinCounters(JSON.parse(JSON.stringify(stage)))).toEqual(stage);
		}
	});

	it('a write failure keeps an unblocked pending line the parser accepts', () => {
		const writer = new StudioEngineStdinWriter();
		writer.attach(fakeSink([], 'failed'));
		writer.offer('configure', cmd('cfg'));
		const snapshot = writer.snapshot();
		expect(snapshot).toMatchObject({pendingNow: 1, blockedNow: false, writeFailures: 1});
		expect(parseStudioEngineStdinCounters(snapshot)).toEqual(snapshot);
	});
});
