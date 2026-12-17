// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it, vi} from 'vitest';
import {
	addDiscordUnread,
	canDeleteDiscordMessage,
	canEditDiscordMessage,
	discordMessageContentError,
	discordMessageEditDisabledReason,
	DiscordMessageSendTracker,
	DiscordMessageSendTimeoutError,
	withDiscordMessageSendDeadline,
	discordDmDraftKey,
	discordDmHistoryKey,
	mergeDiscordOverview,
	formatDiscordNotificationLedgerDiagnostics,
	resolveDiscordDmSendTarget,
	applyDiscordNotificationUnread,
	clearDiscordDmUnread,
	clearDiscordUnread,
	clearDiscordVoiceUnread,
	discordDmUnread,
	discordDmUnreadAuthors,
	discordGuildUnread,
	discordThreadsByParent,
	discordUnreadTotal,
	groupDiscordMembers,
	setDiscordLru,
	splitDiscordEmoji,
	touchDiscordLru,
	type DiscordUnreadMap,
} from './DiscordChatModel';

describe('groupDiscordMembers (Fluxer role groups)', () => {
	const roles = [
		{id: 'everyone', name: '@everyone', position: 0},
		{id: 'mod', name: 'モデレーター', position: 5, hoist: true, color: 0xff0000},
		{id: 'member', name: 'メンバー', position: 1, hoist: false},
	];
	it('groups by hoisted role, then online, then offline', () => {
		const groups = groupDiscordMembers(
			[
				{id: '1', displayName: 'あ', roleIds: ['member', 'everyone'], status: 'online'},
				{id: '2', displayName: 'い', roleIds: ['mod', 'member'], status: 'online'},
				{id: '3', displayName: 'う', roleIds: ['mod'], status: 'offline'},
				{id: '4', displayName: 'え', roleIds: [], status: null},
			],
			roles,
		);
		expect(groups.map((g) => [g.name, g.members.map((m) => m.id)])).toEqual([
			['モデレーター', ['2']],
			['オンライン', ['1', '4']],
			['オフライン', ['3']],
		]);
	});
	it('falls back to highest role when nothing is hoisted', () => {
		const groups = groupDiscordMembers(
			[{id: '1', displayName: 'あ', roleIds: ['member'], status: 'online'}],
			roles.map((r) => ({...r, hoist: false})),
		);
		expect(groups[0].name).toBe('メンバー');
	});
});

describe('unread badge placement', () => {
	it('aggregates channel unread onto guild rail and DM row, clears per destination', () => {
		let unread = addDiscordUnread(new Map(), 'ch1', 'g1', 'u1');
		unread = addDiscordUnread(unread, 'ch1', 'g1', 'u1');
		unread = addDiscordUnread(unread, 'ch2', 'g2', 'u2');
		unread = addDiscordUnread(unread, 'dm1', null, 'u9');
		expect(discordGuildUnread(unread, 'g1')).toBe(2);
		expect(discordGuildUnread(unread, 'g2')).toBe(1);
		expect(discordDmUnread(unread, 'u9')).toBe(1);
		expect(discordDmUnread(unread, 'u1')).toBe(0);
		unread = clearDiscordUnread(unread, 'ch1');
		expect(discordGuildUnread(unread, 'g1')).toBe(0);
		unread = clearDiscordDmUnread(unread, 'u9');
		expect(discordDmUnread(unread, 'u9')).toBe(0);
	});
});

describe('threads and emoji', () => {
	it('attaches threads to parent channels only', () => {
		const map = discordThreadsByParent([
			{id: 't1', kind: 'thread', threadParentId: 'c1'},
			{id: 'c1', kind: 'text', threadParentId: null},
			{id: 't2', kind: 'thread', threadParentId: null},
		]);
		expect(map.get('c1')?.map((t) => t.id)).toEqual(['t1']);
		expect(map.size).toBe(1);
	});
	it('splits custom emoji tokens keeping surrounding markdown/newlines', () => {
		expect(splitDiscordEmoji('やあ <:wave:123>\n<a:dance:456> !')).toEqual([
			{kind: 'text', text: 'やあ '},
			{kind: 'emoji', name: 'wave', id: '123', animated: false},
			{kind: 'text', text: '\n'},
			{kind: 'emoji', name: 'dance', id: '456', animated: true},
			{kind: 'text', text: ' !'},
		]);
	});
});

describe('center panel opens for every explicit action whose result lives there', () => {
	it('opens for row clicks, context menu, notification, history fetch and the manual toggle', async () => {
		const {shouldOpenDiscordCenter} = await import('./DiscordChatModel');
		for (const trigger of ['text-channel-row', 'thread-row', 'voice-channel-row', 'dm-row', 'context-menu', 'notification', 'history-fetch', 'manual-toggle'] as const) {
			expect(shouldOpenDiscordCenter(trigger)).toBe(true);
		}
	});
	it('never opens for entry/guild/keyboard/settings/programmatic triggers alone', async () => {
		const {shouldOpenDiscordCenter} = await import('./DiscordChatModel');
		for (const trigger of [
			'entry', 'guild-switch', 'keyboard-nav', 'composer-focus',
			'member-double-click', 'settings-select', 'programmatic',
		] as const) {
			expect(shouldOpenDiscordCenter(trigger)).toBe(false);
		}
	});
});

describe('history proof separates fetch, store and render', () => {
	it('never claims loaded from intent and distinguishes empty/blocked/unrendered/rendered', async () => {
		const {discordHistoryProofState} = await import('./DiscordChatModel');
		const base = {historyKey: 'c1', centerOpen: false, loading: false, error: null, proof: null, renderProof: null};
		expect(discordHistoryProofState(base).kind).toBe('unknown');
		expect(discordHistoryProofState({...base, loading: true}).kind).toBe('loading');
		expect(discordHistoryProofState({...base, error: 'Botに権限「メッセージ履歴を読む」がありません。'}).kind).toBe('blocked');
		const proof = {channelId: 'c1', count: 3, newestId: 'm3', fetchedAt: 0};
		expect(discordHistoryProofState({...base, proof}).kind).toBe('fetched-unrendered');
		// Opening the panel alone is not render proof.
		expect(discordHistoryProofState({...base, proof, centerOpen: true}).kind).toBe('fetched-unrendered');
		const renderProof = {channelId: 'c1', count: 3, newestId: 'm3', renderedAt: 1};
		expect(discordHistoryProofState({...base, proof, centerOpen: true, renderProof}).kind).toBe('rendered');
		// Painted rows that do not match count/newest id are named
		// as a mismatch with retry, never claimed as rendered.
		const mismatch = discordHistoryProofState({
			...base, proof, centerOpen: true,
			renderProof: {channelId: 'c1', count: 2, newestId: 'm2', renderedAt: 1},
		});
		expect(mismatch.kind).toBe('fetched-unrendered');
		expect(mismatch.showRetry).toBe(true);
		expect(mismatch.text).toContain('一致していません');
		expect(discordHistoryProofState({...base, proof: {...proof, count: 0, newestId: null}}).kind).toBe('empty');
		// Another channel's proof never proves this channel.
		expect(discordHistoryProofState({...base, proof: {...proof, channelId: 'c2'}}).kind).toBe('unknown');
		// A previous session/guild generation's proof is unknown here.
		expect(
			discordHistoryProofState({...base, proof: {...proof, sessionGeneration: 1}, sessionGeneration: 2}).kind,
		).toBe('unknown');
	});
	it('stale SWR cache is reported as cache with its original fetch time, never as a new fetch', async () => {
		const {discordHistoryProofState} = await import('./DiscordChatModel');
		const base = {historyKey: 'c1', centerOpen: false, loading: false, error: null, renderProof: null};
		const stale = discordHistoryProofState({
			...base,
			proof: {channelId: 'c1', count: 3, newestId: 'm3', fetchedAt: 0, fromCache: true, stale: true},
		});
		expect(stale.kind).toBe('stale');
		expect(stale.showRetry).toBe(true);
		expect(stale.text).toContain('キャッシュ');
		expect(stale.text).toContain('最新ではない可能性があります');
		// Even painted, stale stays stale (rendered cache, retry offered).
		const staleRendered = discordHistoryProofState({
			...base, centerOpen: true,
			proof: {channelId: 'c1', count: 3, newestId: 'm3', fetchedAt: 0, fromCache: true, stale: true},
			renderProof: {channelId: 'c1', count: 3, newestId: 'm3', renderedAt: 1},
		});
		expect(staleRendered.kind).toBe('stale');
		expect(staleRendered.text).toContain('表示中');
		// Fresh cache copy is labelled cache; unknown time claims no freshness.
		const freshCache = discordHistoryProofState({
			...base,
			proof: {channelId: 'c1', count: 1, newestId: 'm1', fetchedAt: 0, fromCache: true},
		});
		expect(freshCache.text).toContain('キャッシュ');
		const unknownTime = discordHistoryProofState({
			...base,
			proof: {channelId: 'c1', count: 1, newestId: 'm1', fetchedAt: null},
		});
		expect(unknownTime.text).toContain('取得時刻不明');
	});
	it('context menu disabled items always carry a visible reason', async () => {
		const {normalizeDiscordContextMenuItems, discordContextMenuItemAriaLabel} =
			await import('./DiscordChatModel');
		const items = normalizeDiscordContextMenuItems([
			{label: '開く'},
			{label: '削除', disabled: true},
			{label: '招待', disabled: true, disabledReason: 'Botに権限「招待を作成」がありません。'},
			{label: 'コピー', disabled: true, disabledReason: '  '},
		]);
		// Nothing is omitted; every disabled item has a reason.
		expect(items).toHaveLength(4);
		for (const item of items) {
			if (item.disabled) expect(item.disabledReason?.trim()).toBeTruthy();
		}
		expect(discordContextMenuItemAriaLabel(items[2]!)).toContain('招待を作成');
		expect(discordContextMenuItemAriaLabel(items[0]!)).toBe('開く');
	});
	it('quiet backoff never re-issues inside a 429 retry_after', async () => {
		const {discordHistoryFailureBackoffUntilMs, isDiscordHistoryGenerationCurrent} =
			await import('./DiscordChatModel');
		expect(discordHistoryFailureBackoffUntilMs(1_000, 1, 45_000)).toBe(46_000);
		expect(discordHistoryFailureBackoffUntilMs(1_000, 1, 500)).toBe(21_000);
		expect(discordHistoryFailureBackoffUntilMs(1_000, 0, null)).toBe(11_000);
		expect(isDiscordHistoryGenerationCurrent(2, 2)).toBe(true);
		expect(isDiscordHistoryGenerationCurrent(1, 2)).toBe(false);
	});
});

describe('history single flight (slow results are never discarded)', () => {
	function deferred<T>() {
		let resolve: (value: T) => void = () => undefined;
		let reject: (error: unknown) => void = () => undefined;
		const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
		return {promise, resolve, reject};
	}
	it('a quiet force refresh behind a slow fetch queues one trailing fetch instead of discarding it', async () => {
		const {DiscordHistoryFlight} = await import('./DiscordChatModel');
		const flight = new DiscordHistoryFlight<string>();
		const calls: Array<boolean> = [];
		const gates = [deferred<string>(), deferred<string>()];
		const loader = (force: boolean) => { calls.push(force); return gates[calls.length - 1]!.promise; };
		const explicit = flight.request('c1', true, loader);
		const quietPoll = flight.request('c1', true, loader);
		const activity = flight.request('c1', true, loader);
		// No parallel fetch, and the queued forces coalesce into one.
		expect(calls).toEqual([true]);
		gates[0]!.resolve('slow-but-correct');
		const first = await explicit;
		// The slow result is delivered, not discarded, and the
		// trailing retry is exposed for loading/error deferral.
		expect(first.result).toBe('slow-but-correct');
		expect(first.attempt).toBe(1);
		expect(first.retry).not.toBeNull();
		expect(calls).toEqual([true, true]);
		gates[1]!.resolve('newer');
		expect((await quietPoll).result).toBe('newer');
		expect((await activity).result).toBe('newer');
		expect((await first.retry!).result).toBe('newer');
		expect(flight.isPending('c1')).toBe(false);
	});
	it('explicit force behind a slow plain open reaches Discord only after it settles, with force set', async () => {
		const {DiscordHistoryFlight} = await import('./DiscordChatModel');
		const flight = new DiscordHistoryFlight<string>();
		const calls: Array<boolean> = [];
		const gates = [deferred<string>(), deferred<string>(), deferred<string>()];
		const loader = (force: boolean) => { calls.push(force); return gates[calls.length - 1]!.promise; };
		const open = flight.request('c1', false, loader);
		const joined = flight.request('c1', false, loader);
		const explicit = flight.request('c1', true, loader);
		expect(calls).toEqual([false]);
		gates[0]!.resolve('opened');
		expect((await open).result).toBe('opened');
		expect((await joined).result).toBe('opened');
		// The explicit fetch starts now, forced, snapshot after click.
		expect(calls).toEqual([false, true]);
		// A force arriving while the trailing fetch runs queues the next.
		const activity = flight.request('c1', true, loader);
		gates[1]!.resolve('explicit');
		expect((await explicit).result).toBe('explicit');
		expect(calls).toEqual([false, true, true]);
		gates[2]!.resolve('after-new-message');
		const last = await activity;
		expect(last.result).toBe('after-new-message');
		expect(last.attempt).toBe(3);
		expect(last.retry).toBeNull();
	});
	it('channels are independent and a settled flight leaves no state behind', async () => {
		const {DiscordHistoryFlight} = await import('./DiscordChatModel');
		const flight = new DiscordHistoryFlight<string>();
		const gateA = deferred<string>();
		const a = flight.request('a', true, () => gateA.promise);
		expect(await flight.request('b', true, async () => 'b-history')).toMatchObject({result: 'b-history', attempt: 1});
		expect(flight.isPending('a')).toBe(true);
		expect(flight.isPending('b')).toBe(false);
		gateA.resolve('a-history');
		expect((await a).result).toBe('a-history');
		// Switching back after settle starts a fresh flight.
		expect(await flight.request('a', false, async () => 'a-again')).toMatchObject({result: 'a-again', attempt: 1});
	});
	it('failure outcomes expose the queued retry and count attempts so repeats surface', async () => {
		const {DiscordHistoryFlight} = await import('./DiscordChatModel');
		type Result = {ok: boolean; error?: string};
		const flight = new DiscordHistoryFlight<Result>();
		const gates = [deferred<Result>(), deferred<Result>(), deferred<Result>()];
		let calls = 0;
		const loader = () => gates[calls++]!.promise;
		const explicit = flight.request('c1', true, loader);
		const quiet = flight.request('c1', true, loader);
		gates[0]!.resolve({ok: false, error: 'timeout'});
		const first = await explicit;
		expect(first).toMatchObject({result: {ok: false}, attempt: 1});
		expect(first.retry).not.toBeNull();
		const poll = flight.request('c1', true, loader);
		gates[1]!.resolve({ok: false, error: 'timeout again'});
		const second = await quiet;
		// attempt > 1: the caller surfaces this failure even though
		// another retry is queued behind it.
		expect(second).toMatchObject({result: {ok: false}, attempt: 2});
		expect(second.retry).not.toBeNull();
		gates[2]!.resolve({ok: true});
		expect((await poll).result.ok).toBe(true);
	});
	it('a hung loader times out, frees the flight, and its late result is marked abandoned', async () => {
		const {DiscordHistoryFlight} = await import('./DiscordChatModel');
		const flight = new DiscordHistoryFlight<string>(20);
		const gate = deferred<string>();
		let abandonedProbe: (() => boolean) | null = null;
		let calls = 0;
		const loader = (_force: boolean, isAbandoned: () => boolean) => {
			calls++;
			if (calls === 1) {
				abandonedProbe = isAbandoned;
				return gate.promise;
			}
			return Promise.resolve('recovered');
		};
		const hung = flight.request('c1', true, loader);
		const trailing = flight.request('c1', true, loader);
		await expect(hung).rejects.toThrow(/timed out/);
		// The trailing fetch runs instead of wedging behind the hang.
		expect((await trailing).result).toBe('recovered');
		expect(calls).toBe(2);
		expect(flight.isPending('c1')).toBe(false);
		// The abandoned loader can tell its late result is stale,
		// so the caller skips painting/caching it.
		expect(abandonedProbe!()).toBe(true);
		gate.resolve('too-late');
		// A fresh request after abandonment starts a new flight.
		expect((await flight.request('c1', false, async () => 'fresh')).result).toBe('fresh');
	});
	it('total deadline frees a flight chained by perpetual force queueing behind hangs', async () => {
		const {DiscordHistoryFlight} = await import('./DiscordChatModel');
		// Per-fetch 100 ms, total 160 ms: fetch 1 times out at 100, the
		// trailing fetch runs (its own deadline would be 200), another
		// force queues behind it — without a total the chain would
		// continue fetch after fetch; the total cuts it at 160.
		const flight = new DiscordHistoryFlight<string>(100, 160);
		const gates = [deferred<string>(), deferred<string>(), deferred<string>()];
		let calls = 0;
		const loader = () => gates[calls++]!.promise;
		const first = flight.request('c1', true, loader);
		const trailing = flight.request('c1', true, loader);
		await expect(first).rejects.toThrow(/timed out/);
		expect(calls).toBe(2);
		const queued = flight.request('c1', true, loader);
		// Total deadline: running and queued waiters both reject
		// with the timeout error and the flight is freed.
		await expect(trailing).rejects.toThrow(/timed out/);
		await expect(queued).rejects.toThrow(/timed out/);
		expect(calls).toBe(2); // queued fetch dropped unissued
		expect(flight.isPending('c1')).toBe(false);
		gates[0]!.resolve('too-late');
		gates[1]!.resolve('also-too-late');
		// A fresh request starts a new flight at attempt 1.
		expect(await flight.request('c1', true, async () => 'fresh')).toMatchObject({result: 'fresh', attempt: 1});
	});
	it('a slow success inside the total deadline is still delivered', async () => {
		const {DiscordHistoryFlight, DISCORD_HISTORY_FLIGHT_TIMEOUT_MS, DISCORD_HISTORY_FLIGHT_TOTAL_DEADLINE_MS} =
			await import('./DiscordChatModel');
		// Production total = running fetch + one trailing retry.
		expect(DISCORD_HISTORY_FLIGHT_TOTAL_DEADLINE_MS).toBe(2 * DISCORD_HISTORY_FLIGHT_TIMEOUT_MS);
		const flight = new DiscordHistoryFlight<string>(100, 150);
		const gate = deferred<string>();
		const pending = flight.request('c1', true, () => gate.promise);
		setTimeout(() => gate.resolve('slow-but-correct'), 30);
		expect((await pending).result).toBe('slow-but-correct');
		expect(flight.isPending('c1')).toBe(false);
	});
	it('abandon() rejects current and queued waiters and frees the channel', async () => {
		const {DiscordHistoryFlight} = await import('./DiscordChatModel');
		const flight = new DiscordHistoryFlight<string>(60_000);
		const gate = deferred<string>();
		const current = flight.request('c1', true, () => gate.promise);
		const queued = flight.request('c1', true, async () => 'queued');
		expect(flight.abandon('c1')).toBe(true);
		await expect(current).rejects.toThrow(/abandoned/);
		await expect(queued).rejects.toThrow(/abandoned/);
		expect(flight.isPending('c1')).toBe(false);
		expect(flight.abandon('c1')).toBe(false);
		gate.resolve('too-late');
		expect((await flight.request('c1', false, async () => 'fresh')).result).toBe('fresh');
	});
	it('abandonAll() drops every channel flight for a session/guild switch', async () => {
		const {DiscordHistoryFlight} = await import('./DiscordChatModel');
		const flight = new DiscordHistoryFlight<string>(60_000);
		const gateA = deferred<string>();
		const gateB = deferred<string>();
		const a = flight.request('a', true, () => gateA.promise);
		const b = flight.request('b', true, () => gateB.promise);
		expect(flight.abandonAll()).toBe(2);
		await expect(a).rejects.toThrow(/abandoned/);
		await expect(b).rejects.toThrow(/abandoned/);
		expect(flight.isPending('a')).toBe(false);
		expect(flight.isPending('b')).toBe(false);
		expect(flight.abandonAll()).toBe(0);
		gateA.resolve('too-late');
		gateB.resolve('too-late');
	});
	it('a request arriving after the total deadline expires the dead flight instead of joining it', async () => {
		const {DiscordHistoryFlight} = await import('./DiscordChatModel');
		// Background throttling / a blocked event loop can delay the
		// deadline timer past expiry. The next request must enforce
		// the deadline synchronously: old waiters get the timeout
		// error (never indefinite loading) and the new request
		// starts a fresh flight instead of queueing behind the
		// corpse until the late timer fires.
		vi.useFakeTimers();
		try {
			vi.setSystemTime(1_000_000);
			const flight = new DiscordHistoryFlight<string>(1_000, 2_000);
			const gate = deferred<string>();
			const hung = flight.request('c1', true, () => gate.promise);
			const queued = flight.request('c1', true, async () => 'queued');
			// Wall clock jumps past the total deadline; timers have
			// not fired (setSystemTime does not run them).
			vi.setSystemTime(1_000_000 + 2_500);
			const fresh = flight.request('c1', true, async () => 'fresh');
			await expect(hung).rejects.toThrow(/timed out/);
			await expect(queued).rejects.toThrow(/timed out/);
			expect(await fresh).toMatchObject({result: 'fresh', attempt: 1});
			expect(flight.isPending('c1')).toBe(false);
			gate.resolve('too-late');
		} finally {
			vi.useRealTimers();
		}
	});
	it('a request arriving after the per-fetch deadline abandons the hung fetch and starts the trailing one', async () => {
		const {DiscordHistoryFlight} = await import('./DiscordChatModel');
		vi.useFakeTimers();
		try {
			vi.setSystemTime(2_000_000);
			const flight = new DiscordHistoryFlight<string>(1_000, 10_000);
			const gate = deferred<string>();
			let calls = 0;
			const loader = () => (++calls === 1 ? gate.promise : Promise.resolve('trailing'));
			const hung = flight.request('c1', true, loader);
			const queued = flight.request('c1', true, loader);
			// Past the 1 s abandonment deadline, inside the total:
			// the arriving request abandons the hung fetch at once
			// (trailing starts) instead of coalescing behind it
			// until the delayed timer fires.
			vi.setSystemTime(2_000_000 + 1_500);
			const joined = flight.request('c1', false, loader);
			await expect(hung).rejects.toThrow(/timed out/);
			expect((await queued).result).toBe('trailing');
			expect((await joined).result).toBe('trailing');
			expect(calls).toBe(2);
			expect(flight.isPending('c1')).toBe(false);
			gate.resolve('too-late');
		} finally {
			vi.useRealTimers();
		}
	});
	it('a plain join re-entering from inside the loader joins the running fetch, not a placeholder', async () => {
		const {DiscordHistoryFlight} = await import('./DiscordChatModel');
		const flight = new DiscordHistoryFlight<string>();
		const gate = deferred<string>();
		let joined: Promise<{result: string; attempt: number}> | null = null;
		const first = flight.request('c1', true, () => {
			// Synchronous re-entry while the loader runs: this join
			// must wait for the real fetch outcome.
			joined = flight.request('c1', false, async () => 'must-not-run');
			return gate.promise;
		});
		gate.resolve('real-history');
		expect((await first).result).toBe('real-history');
		expect(await joined!).toMatchObject({result: 'real-history', attempt: 1});
		expect(flight.isPending('c1')).toBe(false);
	});
	it('explicit fetch queued near the total deadline is not dropped unissued', async () => {
		const {DiscordHistoryFlight} = await import('./DiscordChatModel');
		// Per-fetch 100 ms, total 160 ms, explicit window 100 ms.
		// Fetch 1 hangs (abandoned at 100), the quiet trailing fetch
		// hangs too, and the explicit click queues at ~130 ms —
		// 30 ms before the inherited total deadline. Without the
		// explicit extension the total deadline would drop the
		// explicit fetch unissued; with it, the explicit fetch
		// issues after the trailing fetch abandons and answers.
		const flight = new DiscordHistoryFlight<string>(100, 160, 100);
		const gates = [deferred<string>(), deferred<string>(), deferred<string>()];
		const explicitFlags: Array<boolean> = [];
		let calls = 0;
		const loader = (_force: boolean, _abandoned: () => boolean, explicit: boolean) => {
			explicitFlags.push(explicit);
			return gates[calls++]!.promise;
		};
		const first = flight.request('c1', true, loader);
		const quiet = flight.request('c1', true, loader);
		await expect(first).rejects.toThrow(/timed out/);
		expect(calls).toBe(2);
		await new Promise((resolve) => setTimeout(resolve, 30));
		const explicit = flight.request('c1', true, loader, true);
		await expect(quiet).rejects.toThrow(/timed out/);
		// The explicit fetch actually issued, flagged explicit.
		expect(calls).toBe(3);
		expect(explicitFlags).toEqual([false, false, true]);
		gates[2]!.resolve('explicit-history');
		expect((await explicit).result).toBe('explicit-history');
		expect(flight.isPending('c1')).toBe(false);
		gates[0]!.resolve('too-late');
		gates[1]!.resolve('also-too-late');
	});
	it('explicit click coalesced into a quiet trailing fetch upgrades it, never downgrades', async () => {
		const {DiscordHistoryFlight, DISCORD_HISTORY_EXPLICIT_TIMEOUT_MS} = await import('./DiscordChatModel');
		// Production explicit window covers main abandon (45 s) +
		// main waiter timeout (15 s) with margin.
		expect(DISCORD_HISTORY_EXPLICIT_TIMEOUT_MS).toBeGreaterThanOrEqual(60_000);
		const flight = new DiscordHistoryFlight<string>();
		const gates = [deferred<string>(), deferred<string>()];
		const explicitFlags: Array<boolean> = [];
		let calls = 0;
		const loader = (_force: boolean, _abandoned: () => boolean, explicit: boolean) => {
			explicitFlags.push(explicit);
			return gates[calls++]!.promise;
		};
		const open = flight.request('c1', false, loader);
		const quietPoll = flight.request('c1', true, loader);
		const explicit = flight.request('c1', true, loader, true);
		const activity = flight.request('c1', true, loader);
		expect(calls).toBe(1);
		gates[0]!.resolve('opened');
		expect((await open).result).toBe('opened');
		// One coalesced trailing fetch, snapshot after the click,
		// running as explicit despite quiet waiters sharing it.
		expect(calls).toBe(2);
		expect(explicitFlags).toEqual([false, true]);
		gates[1]!.resolve('after-click');
		expect((await explicit).result).toBe('after-click');
		expect((await quietPoll).result).toBe('after-click');
		expect((await activity).result).toBe('after-click');
	});
	it('a fresh explicit fetch gets its full window, not the quiet total deadline', async () => {
		const {DiscordHistoryFlight} = await import('./DiscordChatModel');
		// Per-fetch 50 ms, total 80 ms, explicit window 150 ms: a
		// slow explicit answer at ~120 ms (main queueing behind a
		// hung load) must still land and paint.
		const flight = new DiscordHistoryFlight<string>(50, 80, 150);
		const pending = flight.request(
			'c1',
			true,
			() => new Promise<string>((resolve) => setTimeout(() => resolve('slow-explicit'), 120)),
			true,
		);
		expect((await pending).result).toBe('slow-explicit');
		expect(flight.isPending('c1')).toBe(false);
	});
	it('explicit trailing behind a running explicit fetch keeps its full window', async () => {
		const {DiscordHistoryFlight} = await import('./DiscordChatModel');
		// Per-fetch 50 ms, total 80 ms, explicit window 150 ms.
		// The running explicit fetch hangs to its 150 ms
		// abandonment; the explicit click coalesced into the
		// trailing fetch at ~0 ms must not lose its window to a
		// total deadline computed from the quiet 50 ms window
		// (which would cut it at 200 ms, mid-fetch).
		const flight = new DiscordHistoryFlight<string>(50, 80, 150);
		const gates = [deferred<string>(), deferred<string>()];
		let calls = 0;
		const loader = () => gates[calls++]!.promise;
		const first = flight.request('c1', true, loader, true);
		const quiet = flight.request('c1', true, loader);
		const explicit = flight.request('c1', true, loader, true);
		await expect(first).rejects.toThrow(/timed out/);
		expect(calls).toBe(2);
		setTimeout(() => gates[1]!.resolve('trailing-explicit'), 70);
		expect((await explicit).result).toBe('trailing-explicit');
		expect((await quiet).result).toBe('trailing-explicit');
		gates[0]!.resolve('too-late');
	});
	it('poll delay backs off exponentially to a cap; quiet wait honours spacing and backoff', async () => {
		const {discordHistoryPollDelayMs, discordHistoryQuietWaitMs} = await import('./DiscordChatModel');
		expect(discordHistoryPollDelayMs(0)).toBe(10_000);
		expect(discordHistoryPollDelayMs(1)).toBe(20_000);
		expect(discordHistoryPollDelayMs(2)).toBe(40_000);
		expect(discordHistoryPollDelayMs(3)).toBe(80_000);
		expect(discordHistoryPollDelayMs(9)).toBe(120_000);
		expect(discordHistoryQuietWaitMs(10_000, 0, 0)).toBe(0);
		expect(discordHistoryQuietWaitMs(10_000, 9_500, 0)).toBe(500);
		expect(discordHistoryQuietWaitMs(10_000, 0, 30_000)).toBe(20_000);
		expect(discordHistoryQuietWaitMs(10_000, 9_500, 30_000)).toBe(20_000);
	});
	it('a loader rejection reaches its waiters and does not strand the trailing fetch', async () => {
		const {DiscordHistoryFlight} = await import('./DiscordChatModel');
		const flight = new DiscordHistoryFlight<string>();
		const gate = deferred<string>();
		let calls = 0;
		const loader = () => (++calls === 1 ? gate.promise : Promise.resolve('recovered'));
		const first = flight.request('c1', true, loader);
		const trailing = flight.request('c1', true, loader);
		gate.reject(new Error('ipc down'));
		await expect(first).rejects.toThrow('ipc down');
		expect((await trailing).result).toBe('recovered');
		expect(flight.isPending('c1')).toBe(false);
	});
});
describe('history load application guard', () => {
	it('MessageContent note shows for the loaded channel whenever the intent is off', async () => {
		const {shouldShowDiscordMessageContentNote} = await import('./DiscordChatModel');
		expect(shouldShowDiscordMessageContentNote(false, 'c1', 'c1')).toBe(true);
		expect(shouldShowDiscordMessageContentNote(true, 'c1', 'c1')).toBe(false);
		expect(shouldShowDiscordMessageContentNote(undefined, 'c1', 'c1')).toBe(false);
		expect(shouldShowDiscordMessageContentNote(false, 'c2', 'c1')).toBe(false);
		expect(shouldShowDiscordMessageContentNote(false, '', '')).toBe(false);
	});
	it('history error is never silent: empty state or banner over stale list', async () => {
		const {discordHistoryErrorPlacement} = await import('./DiscordChatModel');
		expect(discordHistoryErrorPlacement(null, 0)).toBeNull();
		expect(discordHistoryErrorPlacement(null, 3)).toBeNull();
		expect(discordHistoryErrorPlacement('失敗', 0)).toBe('empty');
		expect(discordHistoryErrorPlacement('失敗', 3)).toBe('banner');
	});
});

describe('startup/live notification badges (module store)', () => {
	const closed = {modeOpen: false, channelId: null, dmAuthorId: null, voiceChannelId: null};
	it('history replay badges exact locations and survives mode opening', () => {
		// Mention/DM/guild notifications that arrived while Discord
		// mode was closed / at startup, replayed from main-process
		// history (the voice entry below is a live notice; replayed
		// voice notices never badge — see non-retention test).
		let unread: DiscordUnreadMap = new Map();
		unread = applyDiscordNotificationUnread(unread, {kind: 'mention', guildId: 'g1', channelId: 'ch1', authorId: 'u1'}, closed);
		unread = applyDiscordNotificationUnread(unread, {kind: 'voice', guildId: 'g1', channelId: 'vc1'}, closed);
		unread = applyDiscordNotificationUnread(unread, {kind: 'dm', guildId: null, channelId: 'dm1', authorId: 'u9', authorName: '相手'}, closed);
		unread = applyDiscordNotificationUnread(unread, {kind: 'guild', guildId: 'g2', channelId: null}, closed);
		expect(unread.get('ch1')?.count).toBe(1);
		expect(unread.get('vc1')?.count).toBe(1);
		expect(discordGuildUnread(unread, 'g1')).toBe(2); // server rail
		expect(discordGuildUnread(unread, 'g2')).toBe(1);
		expect(discordDmUnread(unread, 'u9')).toBe(1); // DM row
		expect(discordDmUnreadAuthors(unread)).toEqual([{id: 'u9', displayName: '相手'}]);
		expect(discordUnreadTotal(unread)).toBe(4); // mode button
		// Opening the mode (no target opened) clears nothing: the
		// store simply keeps the map. Clearing is per target only.
		unread = clearDiscordUnread(unread, 'ch1');
		expect(discordUnreadTotal(unread)).toBe(3);
		expect(unread.get('vc1')?.count).toBe(1);
		unread = clearDiscordDmUnread(unread, 'u9');
		expect(discordUnreadTotal(unread)).toBe(2);
		unread = clearDiscordUnread(unread, 'guild:g2');
		expect(discordGuildUnread(unread, 'g2')).toBe(0);
		expect(discordUnreadTotal(unread)).toBe(1); // voice badge remains
	});
	it('suppresses only the destination already open on screen', () => {
		const open = {modeOpen: true, channelId: 'ch1', dmAuthorId: 'u9', voiceChannelId: 'vc1'};
		let unread: DiscordUnreadMap = new Map();
		unread = applyDiscordNotificationUnread(unread, {kind: 'mention', guildId: 'g1', channelId: 'ch1'}, open);
		unread = applyDiscordNotificationUnread(unread, {kind: 'dm', guildId: null, channelId: 'dm1', authorId: 'u9'}, open);
		unread = applyDiscordNotificationUnread(unread, {kind: 'voice', guildId: 'g1', channelId: 'vc1'}, open);
		expect(discordUnreadTotal(unread)).toBe(0);
		// Other locations still badge while the mode is open, and a
		// mention in the joined voice channel's text chat badges.
		unread = applyDiscordNotificationUnread(unread, {kind: 'mention', guildId: 'g1', channelId: 'ch2'}, open);
		unread = applyDiscordNotificationUnread(unread, {kind: 'mention', guildId: 'g1', channelId: 'vc1'}, open);
		expect(discordUnreadTotal(unread)).toBe(2);
		// Mode closed: even the last-open destination badges again.
		unread = applyDiscordNotificationUnread(unread, {kind: 'mention', guildId: 'g1', channelId: 'ch1'}, {...open, modeOpen: false});
		expect(unread.get('ch1')?.count).toBe(1);
	});
	it('read judgment: read notices never re-badge, unread (incl. logged-out catch-up) do', () => {
		let unread: DiscordUnreadMap = new Map();
		// Seen before logout/restart: replayed read notice lists
		// only, no badge — judgment survives the logged-out span.
		unread = applyDiscordNotificationUnread(unread,
			{kind: 'mention', guildId: 'g1', channelId: 'ch1', read: true, replayedHistory: true}, closed);
		unread = applyDiscordNotificationUnread(unread,
			{kind: 'dm', guildId: null, channelId: 'dm1', authorId: 'u9', read: true, replayedHistory: true}, closed);
		expect(discordUnreadTotal(unread)).toBe(0);
		// Arrived while logged out, found by catch-up as unread:
		// badges at its exact location until opened.
		unread = applyDiscordNotificationUnread(unread,
			{kind: 'mention', guildId: 'g1', channelId: 'ch1', read: false, replayedHistory: true}, closed);
		unread = applyDiscordNotificationUnread(unread,
			{kind: 'guild', guildId: 'g2', channelId: null, read: false, replayedHistory: true}, closed);
		expect(unread.get('ch1')?.count).toBe(1);
		expect(discordGuildUnread(unread, 'g2')).toBe(1);
		// Voice non-retention is separate: a read flag never
		// resurrects or retains a VC badge.
		unread = applyDiscordNotificationUnread(unread,
			{kind: 'voice', guildId: 'g1', channelId: 'vc1', read: false, replayedHistory: true}, closed);
		expect(unread.has('vc1')).toBe(false);
	});
	it('DM without a channel id still badges its DM row', () => {
		const unread = applyDiscordNotificationUnread(new Map(), {kind: 'dm', guildId: null, channelId: null, authorId: 'u7', authorName: '七'}, closed);
		expect(discordDmUnread(unread, 'u7')).toBe(1);
		expect(clearDiscordDmUnread(unread, 'u7').size).toBe(0);
	});
	it('voice (VC) badges are non-retained: live only, cleared on leave/disconnect', () => {
		const voiceJoin = {kind: 'voice', guildId: 'g1', channelId: 'vc1', voiceAction: 'join' as const};
		// Restart / late subscription: history replay never badges,
		// while a replayed mention still does.
		let unread = applyDiscordNotificationUnread(new Map(), {...voiceJoin, replayedHistory: true}, closed);
		expect(discordUnreadTotal(unread)).toBe(0);
		unread = applyDiscordNotificationUnread(unread, {kind: 'mention', guildId: 'g1', channelId: 'ch1', replayedHistory: true}, closed);
		expect(discordUnreadTotal(unread)).toBe(1);
		// Live voice join badges while relevant.
		unread = applyDiscordNotificationUnread(unread, voiceJoin, closed);
		unread = applyDiscordNotificationUnread(unread, {kind: 'voice', guildId: 'g1', channelId: 'vc2', voiceAction: 'join'}, closed);
		expect(unread.get('vc1')?.count).toBe(1);
		expect(discordUnreadTotal(unread)).toBe(3);
		// A mention in the same VC text chat shares the entry; the
		// voice leave clears only the voice portion.
		unread = applyDiscordNotificationUnread(unread, {kind: 'mention', guildId: 'g1', channelId: 'vc1'}, closed);
		expect(unread.get('vc1')?.count).toBe(2);
		unread = applyDiscordNotificationUnread(unread, {kind: 'voice', guildId: 'g1', channelId: 'vc1', voiceAction: 'leave'}, closed);
		expect(unread.get('vc1')?.count).toBe(1); // mention survives
		expect(unread.get('vc2')?.count).toBe(1);
		// Bot leave of one channel clears only that channel's voice
		// badge; disconnect (null) clears every voice badge and
		// leaves mention/DM/guild badges untouched.
		unread = clearDiscordVoiceUnread(unread, 'vc2');
		expect(unread.has('vc2')).toBe(false);
		unread = applyDiscordNotificationUnread(unread, voiceJoin, closed);
		unread = clearDiscordVoiceUnread(unread, null);
		expect(unread.get('vc1')?.count).toBe(1);
		expect(discordUnreadTotal(unread)).toBe(2); // ch1 + vc1 mentions
		// No voice badge present: same map back (no spurious emit).
		expect(clearDiscordVoiceUnread(unread, null)).toBe(unread);
		// A voice move clears the previous channel's voice badge
		// and badges the new channel live.
		let moved = applyDiscordNotificationUnread(new Map(), voiceJoin, closed);
		moved = applyDiscordNotificationUnread(moved, {kind: 'voice', guildId: 'g1', channelId: 'vc2', voiceAction: 'join', voicePreviousChannelId: 'vc1'}, closed);
		expect(moved.has('vc1')).toBe(false);
		expect(moved.get('vc2')?.count).toBe(1);
		// Voice notice without a channel never becomes a retained
		// guild badge.
		expect(discordUnreadTotal(applyDiscordNotificationUnread(new Map(), {kind: 'voice', guildId: 'g1', channelId: null}, closed))).toBe(0);
	});
});

describe('renderer cache LRU with pins', () => {
	it('evicts LRU beyond cap but never pinned (selected/voice/unread)', () => {
		const map = new Map<string, number>();
		const pinned = new Set(['sel', 'unread-ch']);
		const isPinned = (key: string) => pinned.has(key);
		setDiscordLru(map, 'sel', 1, 3, isPinned);
		setDiscordLru(map, 'unread-ch', 2, 3, isPinned);
		setDiscordLru(map, 'a', 3, 3, isPinned);
		expect(touchDiscordLru(map, 'a')).toBe(3);
		setDiscordLru(map, 'b', 4, 3, isPinned); // evicts LRU unpinned = a? a was touched, sel/unread pinned
		expect([...map.keys()].sort()).toEqual(['b', 'sel', 'unread-ch']);
		setDiscordLru(map, 'c', 5, 3, isPinned);
		expect(map.has('sel')).toBe(true);
		expect(map.has('unread-ch')).toBe(true);
		expect(map.size).toBe(3);
	});
	it('all-pinned overflow is bounded by the pin set, not eviction', () => {
		const map = new Map<string, number>();
		for (const key of ['p1', 'p2', 'p3']) setDiscordLru(map, key, 1, 2, () => true);
		expect(map.size).toBe(3);
	});
});

describe('Discord fix regressions (function first)', () => {
	it('own message deletes without ManageMessages; others need it; DM others never', () => {
		expect(canDeleteDiscordMessage(true, false)).toBe(true);
		expect(canDeleteDiscordMessage(true, false, true)).toBe(true);
		expect(canDeleteDiscordMessage(false, false)).toBe(false);
		expect(canDeleteDiscordMessage(false, true)).toBe(true);
		expect(canDeleteDiscordMessage(false, true, true)).toBe(false);
		expect(canDeleteDiscordMessage(undefined, false)).toBe(false);
	});
	it('manual DM id never hijacks the open DM; draft/history keys unify per user', () => {
		const base = {activeDm: '111111111111111111', manualUserId: '222222222222222222', selMember: '333333333333333333'};
		expect(resolveDiscordDmSendTarget({...base, manualEntry: false})).toBe(base.activeDm);
		expect(resolveDiscordDmSendTarget({...base, manualEntry: true})).toBe(base.manualUserId);
		expect(resolveDiscordDmSendTarget({...base, manualUserId: '  ', manualEntry: true})).toBe(base.selMember);
		expect(discordDmDraftKey(base.activeDm)).toBe(`dm:${base.activeDm}`);
		expect(discordDmHistoryKey('444444444444444444', base.activeDm)).toBe(`dm:444444444444444444:${base.activeDm}`);
		expect(discordDmHistoryKey('', base.activeDm)).toBe(`dm::${base.activeDm}`);
	});
	it('core overview never downgrades full sections to not-fetched', () => {
		const full = {full: true, events: [{id: 'e'}], eventsError: null, webhooks: [{id: 'w'}], webhooksError: null, invites: [], invitesError: null, roles: []};
		const core = {full: false, events: [], eventsError: '未取得', webhooks: [], webhooksError: '未取得', invites: [], invitesError: '未取得', roles: [{id: 'r'}]};
		const merged = mergeDiscordOverview(full, core);
		expect(merged.full).toBe(true);
		expect(merged.events).toEqual(full.events);
		expect(merged.webhooks).toEqual(full.webhooks);
		expect(merged.roles).toEqual(core.roles);
		expect(mergeDiscordOverview(core, full)).toBe(full);
		expect(mergeDiscordOverview(null, core)).toBe(core);
	});
});

describe('badge clear generation (render proof vs post-snapshot notices)', () => {
	it('a notice applied after the fetched snapshot keeps its badge; an older one clears', async () => {
		const {clearDiscordUnreadThrough, clearDiscordDmUnreadThrough} = await import('./DiscordChatModel');
		// Notice applied at t=100, snapshot landed at t=200: covered.
		let unread = applyDiscordNotificationUnread(
			new Map(), {kind: 'mention', guildId: 'g1', channelId: 'ch1'},
			{modeOpen: false, channelId: null, dmAuthorId: null}, 100,
		);
		expect(clearDiscordUnreadThrough(unread, 'ch1', 200).has('ch1')).toBe(false);
		// Same badge, snapshot landed at t=50 (stale cache copy taken
		// before the notice): the older proof must not erase it.
		expect(clearDiscordUnreadThrough(unread, 'ch1', 50)).toBe(unread);
		// Unknown landing time never clears.
		expect(clearDiscordUnreadThrough(unread, 'ch1', null)).toBe(unread);
		// A newer notice after the snapshot revives/keeps the badge
		// even though an earlier clear would have removed it.
		unread = applyDiscordNotificationUnread(
			unread, {kind: 'mention', guildId: 'g1', channelId: 'ch1'},
			{modeOpen: false, channelId: null, dmAuthorId: null}, 300,
		);
		expect(clearDiscordUnreadThrough(unread, 'ch1', 200)).toBe(unread);
		expect(clearDiscordUnreadThrough(unread, 'ch1', 400).has('ch1')).toBe(false);
		// DM entries follow the same generation rule per author.
		const dm = applyDiscordNotificationUnread(
			new Map(), {kind: 'dm', guildId: null, channelId: 'dm1', authorId: 'u9'},
			{modeOpen: false, channelId: null, dmAuthorId: null}, 300,
		);
		expect(clearDiscordDmUnreadThrough(dm, 'u9', 200)).toBe(dm);
		expect(clearDiscordDmUnreadThrough(dm, 'u9', 400).size).toBe(0);
	});
	it('suppression requires painted history, not mere selection', async () => {
		const base = {modeOpen: true, channelId: 'ch1', dmAuthorId: 'u9', voiceChannelId: 'vc1'};
		const mention = {kind: 'mention', guildId: 'g1', channelId: 'ch1'};
		// Center collapsed / settings view: selected channel badges.
		expect(discordUnreadTotal(applyDiscordNotificationUnread(new Map(), mention, {...base, historyVisible: false, renderedChannelId: 'ch1'}))).toBe(1);
		// Center open but render proof not yet matching: badges.
		expect(discordUnreadTotal(applyDiscordNotificationUnread(new Map(), mention, {...base, historyVisible: true, renderedChannelId: null}))).toBe(1);
		// Painted and proof-matched: suppressed.
		expect(discordUnreadTotal(applyDiscordNotificationUnread(new Map(), mention, {...base, historyVisible: true, renderedChannelId: 'ch1'}))).toBe(0);
		// DM likewise; voice notices need the sidebar on screen.
		const dm = {kind: 'dm', guildId: null, channelId: 'dm1', authorId: 'u9'};
		expect(discordUnreadTotal(applyDiscordNotificationUnread(new Map(), dm, {...base, historyVisible: true, renderedDmAuthorId: null}))).toBe(1);
		expect(discordUnreadTotal(applyDiscordNotificationUnread(new Map(), dm, {...base, historyVisible: true, renderedDmAuthorId: 'u9'}))).toBe(0);
		const voice = {kind: 'voice', guildId: 'g1', channelId: 'vc1'};
		expect(discordUnreadTotal(applyDiscordNotificationUnread(new Map(), voice, {...base, sidebarVisible: false}))).toBe(1);
		expect(discordUnreadTotal(applyDiscordNotificationUnread(new Map(), voice, {...base, sidebarVisible: true}))).toBe(0);
	});
});

describe('history proof freshness, generation and exact render match', () => {
	it('ages into stale at display time and unknown time is never fresh', async () => {
		const {discordHistoryProofState} = await import('./DiscordChatModel');
		const proof = {channelId: 'c1', count: 2, newestId: 'm2', fetchedAt: 100_000, sessionGeneration: 3};
		const renderProof = {channelId: 'c1', count: 2, newestId: 'm2', renderedAt: 100_100, sessionGeneration: 3};
		const base = {historyKey: 'c1', centerOpen: true, loading: false, error: null, proof, renderProof, sessionGeneration: 3, historyChannelId: 'c1'};
		expect(discordHistoryProofState({...base, nowMs: 105_000}).kind).toBe('rendered');
		const aged = discordHistoryProofState({...base, nowMs: 120_000});
		expect(aged.kind).toBe('stale');
		expect(aged.showRetry).toBe(true);
		const unknown = discordHistoryProofState({...base, proof: {...proof, fetchedAt: null}, nowMs: 105_000});
		expect(unknown.kind).toBe('stale');
		expect(unknown.text).toContain('取得時刻不明');
	});
	it('generationless or old-generation proofs prove nothing in a named generation', async () => {
		const {discordHistoryProofState, discordHistoryProofsMatch} = await import('./DiscordChatModel');
		const base = {historyKey: 'c1', centerOpen: true, loading: false, error: null, sessionGeneration: 2, nowMs: 1_000, historyChannelId: 'c1'};
		const proof = {channelId: 'c1', count: 1, newestId: 'm1', fetchedAt: 900};
		const renderProof = {channelId: 'c1', count: 1, newestId: 'm1', renderedAt: 950};
		expect(discordHistoryProofState({...base, proof, renderProof}).kind).toBe('unknown');
		expect(discordHistoryProofState({...base, proof: {...proof, sessionGeneration: 2}, renderProof}).kind).not.toBe('rendered');
		expect(discordHistoryProofsMatch({...proof, sessionGeneration: 1}, {...renderProof, sessionGeneration: 1}, 2)).toBe(false);
	});
	it('same count/newest with different older rows is a mismatch, and a previous visit cannot claim current paint', async () => {
		const {discordHistoryProofState} = await import('./DiscordChatModel');
		const proof = {channelId: 'c1', count: 2, newestId: 'm2', messageIds: ['m1', 'm2'], fetchedAt: 900, sessionGeneration: 1};
		const base = {historyKey: 'c1', centerOpen: true, loading: false, error: null, proof, sessionGeneration: 1, nowMs: 1_000, historyChannelId: 'c1'};
		const mismatch = discordHistoryProofState({
			...base,
			renderProof: {channelId: 'c1', count: 2, newestId: 'm2', messageIds: ['m0', 'm2'], renderedAt: 950, sessionGeneration: 1},
		});
		expect(mismatch.kind).toBe('fetched-unrendered');
		expect(mismatch.showRetry).toBe(true);
		// Painted state still belongs to another channel (switch
		// back before repaint): no rendered claim.
		const notPainted = discordHistoryProofState({
			...base, historyChannelId: 'c2',
			renderProof: {channelId: 'c1', count: 2, newestId: 'm2', messageIds: ['m1', 'm2'], renderedAt: 950, sessionGeneration: 1},
		});
		expect(notPainted.kind).not.toBe('rendered');
	});
	it('enforceDeadlines ends an explicit fetch whose timers were throttled past expiry', async () => {
		const {DiscordHistoryFlight} = await import('./DiscordChatModel');
		vi.useFakeTimers();
		try {
			vi.setSystemTime(3_000_000);
			const flight = new DiscordHistoryFlight<string>(1_000, 2_000, 1_500);
			let resolveHung: (value: string) => void = () => undefined;
			const hung = flight.request('c1', true, () => new Promise<string>((resolve) => { resolveHung = resolve; }), true);
			// Wall clock jumps past the explicit window; no timer fired.
			vi.setSystemTime(3_000_000 + 5_000);
			expect(flight.enforceDeadlines()).toBe(1);
			await expect(hung).rejects.toThrow(/timed out/);
			expect(flight.isPending('c1')).toBe(false);
			resolveHung('too-late');
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('message edit eligibility', () => {
	it('own message with body is editable; others never are', () => {
		expect(canEditDiscordMessage({own: true, content: 'hi'})).toBe(true);
		expect(canEditDiscordMessage({own: false, content: 'hi'})).toBe(false);
		expect(canEditDiscordMessage({own: undefined, content: 'hi'})).toBe(false);
		expect(discordMessageEditDisabledReason({own: false, content: 'hi'})).toContain('他者');
		expect(discordMessageEditDisabledReason({own: false, content: 'hi'})).toContain('権限があっても');
	});
	it('empty body blocks blind overwrite, naming MessageContent when off', () => {
		expect(canEditDiscordMessage({own: true, content: '', messageContentEnabled: false})).toBe(false);
		expect(discordMessageEditDisabledReason({own: true, content: '', messageContentEnabled: false}))
			.toContain('MessageContent');
		expect(discordMessageEditDisabledReason({own: true, content: '', messageContentEnabled: true}))
			.toContain('本文が空');
	});
	it('content guard enforces empty and 2000 chars', () => {
		expect(discordMessageContentError('  ')).toContain('入力');
		expect(discordMessageContentError('x'.repeat(2000))).toBeNull();
		expect(discordMessageContentError('x'.repeat(2001))).toContain('2000文字');
	});
});

describe('message send deadline + generation (renderer)', () => {
	it('deadline rejects pending; late success cannot resolve the caller', async () => {
		vi.useFakeTimers();
		try {
			let resolveLate: (value: string) => void = () => undefined;
			const pending = withDiscordMessageSendDeadline(
				new Promise<string>((resolve) => { resolveLate = resolve; }),
				1000,
			);
			const assertion = expect(pending).rejects.toBeInstanceOf(DiscordMessageSendTimeoutError);
			await vi.advanceTimersByTimeAsync(1000);
			await assertion;
			resolveLate('late');
			await Promise.resolve();
		} finally {
			vi.useRealTimers();
		}
	});
	it('tracker refuses duplicates and stale generations cannot finish newer sends', () => {
		const tracker = new DiscordMessageSendTracker();
		const first = tracker.begin('text:c1');
		expect(first).not.toBeNull();
		expect(tracker.begin('text:c1')).toBeNull();
		expect(tracker.isPending('text:c1')).toBe(true);
		tracker.finish('text:c1', first!);
		const second = tracker.begin('text:c1');
		expect(second).toBeGreaterThan(first!);
		// Stale finish/isCurrent from the first send must not
		// release or paint over the second.
		tracker.finish('text:c1', first!);
		expect(tracker.isPending('text:c1')).toBe(true);
		expect(tracker.isCurrent('text:c1', first!)).toBe(false);
		expect(tracker.isCurrent('text:c1', second!)).toBe(true);
		tracker.finish('text:c1', second!);
		expect(tracker.isPending('text:c1')).toBe(false);
	});
});

describe('formatDiscordNotificationLedgerDiagnostics', () => {
	it('healthy/absent stays silent; moved counters name themselves', () => {
		expect(formatDiscordNotificationLedgerDiagnostics(undefined)).toBe('');
		expect(formatDiscordNotificationLedgerDiagnostics({loads: 1, saves: 9, loadFailures: 0})).toBe('');
		expect(formatDiscordNotificationLedgerDiagnostics({
			loadFailures: 1, saveFailures: 2, catchupSkippedCapChannels: 5,
			sinkExceptions: 3, catchupFailures: Number.NaN,
		})).toBe('通知台帳: 読込失敗1・保存失敗2・上限で未判定チャンネル5・配信例外3');
		// Ledger LRU evictions are named, never silent.
		expect(formatDiscordNotificationLedgerDiagnostics({
			watermarkEvictions: 4, dmChannelEvictions: 2,
		})).toBe('通知台帳: 上限で破棄した判定位置4・上限で破棄したDM位置2');
	});
});
