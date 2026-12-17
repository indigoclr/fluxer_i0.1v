// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it} from 'vitest';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {executePcmClaimRecovery, pcmClaimRecoveryReply, PcmConsumerLease, PCM_CONSUMER_LEASE_MS, PCM_PROVISIONAL_DEADLINE_MS, type PcmAckOutcome, type PcmRendererBus} from '@electron/studio/PcmConsumerLease';
import {PcmTargetClaim} from '@electron/studio/PcmTargetClaim';
const LEASE = PCM_CONSUMER_LEASE_MS;
function outcome(p: Partial<PcmAckOutcome> & {count: number}): PcmAckOutcome {
	return {accepted: 0, unprovenVoid: 0, noSubscriber: 0, allExceptions: 0, allRejected: 0, subscriberExceptions: 0, ...p};
}
function feed(l: PcmConsumerLease, id: number, bus: PcmRendererBus, kind: 'accepted' | 'noSubscriber', start: number, span: number, frames = 30): void {
	for (let i = 0; i < frames; i++) {
		const at = start + Math.floor((span * i) / Math.max(1, frames - 1));
		l.noteOffered(bus, at); l.noteIpcSent(id, bus, at);
		l.noteAck(id, bus, outcome({count: 1, [kind]: 1}), at);
	}
}
describe('.88 sole-consumer explicit recovery (378 refusals, no automatic recovery)', () => {
	it('automatic re-assert stays refused; one-click explicit starts probe-only provisional', () => {
		const hub = new PcmTargetClaim(); const lease = new PcmConsumerLease(hub);
		hub.claim('voice', 20);
		feed(lease, 20, 1, 'noSubscriber', 0, LEASE);
		lease.evaluate(LEASE);
		expect(lease.isDisqualified('voice', 20)).toBe(true);
		expect(hub.claimantId('voice')).toBeNull();
		lease.noteAutomaticClaimRefused('voice', 20, LEASE + 999);
		expect(lease.isProvisional('voice', 20)).toBe(false);
		expect(lease.recoveryStateForWindow(20, LEASE + 999)).toMatchObject({kinds: [{kind: 'voice', recoverable: true}], automaticClaimRefusals: 1});
		expect(lease.beginExplicitClaimRecovery('voice', 20, LEASE + 1000)).toMatchObject({operation: 'claim-recovery', provisional: true});
		expect(lease.isDisqualified('voice', 20)).toBe(true); // wiring is not proof
		hub.claim('voice', 20);
		expect(lease.forwardingDecision(1, 'voice', 20, LEASE + 1000)).toBe('probe');
		expect(lease.forwardingDecision(1, 'voice', 20, LEASE + 1010)).toBe('drop-pre-proof');
		lease.noteIpcSent(20, 1, LEASE + 1000, {probe: true});
		lease.noteAck(20, 1, outcome({count: 1, accepted: 1}), LEASE + 1001);
		expect(lease.isDisqualified('voice', 20)).toBe(false);
		expect(lease.forwardingDecision(1, 'voice', 20, LEASE + 1002)).toBe('forward');
		expect(lease.snapshot(LEASE + 1002)).toMatchObject({explicitClaimRecoveries: 1});
	});
	it('a serving standby blocks explicit recovery (no steal)', () => {
		const hub = new PcmTargetClaim(); const lease = new PcmConsumerLease(hub);
		hub.claim('voice', 20); hub.claim('voice', 21);
		feed(lease, 20, 1, 'noSubscriber', 0, LEASE);
		lease.evaluate(LEASE);
		expect(hub.claimantId('voice')).toBe(21);
		expect(lease.beginExplicitClaimRecovery('voice', 20, LEASE + 1000)).toBeNull();
	});
	it('bad streaks stitched across an idle gap do not disqualify at join', () => {
		const hub = new PcmTargetClaim(); const lease = new PcmConsumerLease(hub);
		hub.claim('voice', 20);
		feed(lease, 20, 1, 'noSubscriber', 0, 4000); // < lease span
		feed(lease, 20, 1, 'noSubscriber', 600_000, 900); // next join start-up
		expect(lease.evaluate(600_900)).toEqual([]);
		expect(hub.claimantId('voice')).toBe(20);
	});
	it('continuous bad evidence still expires (gap reset is not amnesty)', () => {
		const hub = new PcmTargetClaim(); const lease = new PcmConsumerLease(hub);
		hub.claim('voice', 20);
		feed(lease, 20, 1, 'noSubscriber', 600_000, LEASE);
		expect(lease.evaluate(600_000 + LEASE).length).toBeGreaterThan(0);
	});
	it('automatic refusal is a named claimed:false result, counted once per episode', () => {
		const hub = new PcmTargetClaim(); const lease = new PcmConsumerLease(hub);
		hub.claim('voice', 20);
		feed(lease, 20, 1, 'noSubscriber', 0, LEASE);
		lease.evaluate(LEASE);
		const refusal = lease.automaticClaimRefusal('voice', 20, LEASE + 10);
		expect(refusal).toMatchObject({
			claimed: false,
			reason: 'pcm-target-consumer-disqualified',
			kind: 'voice',
			requestedWebContentsId: 20,
			ownerWebContentsId: null,
			consumerDisqualified: true,
			disqualifiedReason: 'consumer-not-consuming-any-bus',
			provisional: false,
			recoverable: true,
			explicitRecoveryRequired: true,
			denialRepeated: false,
		});
		// Periodic poll/renewal repeats: same named result,
		// denialRepeated, count does not inflate per tick.
		const repeat = lease.automaticClaimRefusal('voice', 20, LEASE + 1010);
		expect(repeat).toMatchObject({claimed: false, denialRepeated: true, recoverable: true});
		expect(lease.snapshot(LEASE + 1010)).toMatchObject({
			automaticClaimRefusals: 1,
			automaticClaimRefusalRepeats: 1,
		});
		// Refresh after reconcile does not count again.
		lease.automaticClaimRefusal('voice', 20, LEASE + 1020, {countAttempt: false});
		expect(lease.snapshot(LEASE + 1020)).toMatchObject({
			automaticClaimRefusals: 1,
			automaticClaimRefusalRepeats: 1,
		});
		// Disqualified non-provisional destination: zero real
		// audio at the forwarding gate, counted pre-proof.
		expect(lease.forwardingDecision(1, 'voice', 20, LEASE + 1030)).toBe('drop-pre-proof');
	});
	it('automatic refusal with a serving standby is not recoverable (no steal)', () => {
		const hub = new PcmTargetClaim(); const lease = new PcmConsumerLease(hub);
		hub.claim('voice', 20); hub.claim('voice', 21);
		feed(lease, 20, 1, 'noSubscriber', 0, LEASE);
		lease.evaluate(LEASE);
		expect(hub.claimantId('voice')).toBe(21);
		expect(lease.automaticClaimRefusal('voice', 20, LEASE + 10)).toMatchObject({
			claimed: false,
			ownerWebContentsId: 21,
			recoverable: false,
			provisional: false,
		});
	});
	it('provisional deadline: expiry ends episode, keeps disqualification, badge recoverable, new explicit proves', () => {
		const hub = new PcmTargetClaim(); const lease = new PcmConsumerLease(hub);
		hub.claim('voice', 20);
		feed(lease, 20, 1, 'noSubscriber', 0, LEASE);
		lease.evaluate(LEASE);
		const start = LEASE + 1000;
		expect(lease.beginExplicitClaimRecovery('voice', 20, start)).toMatchObject({
			provisional: true,
			episode: 1,
		});
		hub.claim('voice', 20);
		expect(lease.recoveryStateForWindow(20, start)).toMatchObject({
			kinds: [{provisional: true, recoverable: false, provisionalDeadlineRemainingMs: PCM_PROVISIONAL_DEADLINE_MS}],
		});
		// Before deadline: no expiry, probe may cross.
		expect(lease.evaluate(start + PCM_PROVISIONAL_DEADLINE_MS - 1)).toEqual([]);
		expect(lease.isProvisional('voice', 20)).toBe(true);
		// At deadline forwarding stops probing even before
		// the watchdog formalizes expiry.
		expect(lease.forwardingDecision(1, 'voice', 20, start + PCM_PROVISIONAL_DEADLINE_MS)).toBe('drop-pre-proof');
		const events = lease.evaluate(start + PCM_PROVISIONAL_DEADLINE_MS);
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			scope: 'kind',
			kind: 'voice',
			bus: 1,
			webContentsId: 20,
			reason: 'explicit-episode-provisional-deadline-expired',
			promotedWebContentsId: null,
		});
		expect(lease.isProvisional('voice', 20)).toBe(false);
		expect(lease.isDisqualified('voice', 20)).toBe(true); // no auto clear
		expect(hub.claimantId('voice')).toBeNull();
		expect(lease.recoveryStateForWindow(20, start + PCM_PROVISIONAL_DEADLINE_MS)).toMatchObject({
			kinds: [{provisional: false, recoverable: true}],
			provisionalDeadlineExpirations: 1,
		});
		expect(lease.snapshot(start + PCM_PROVISIONAL_DEADLINE_MS)).toMatchObject({
			provisionalDeadlineMs: PCM_PROVISIONAL_DEADLINE_MS,
			provisionalDeadlineExpirations: 1,
			lastProvisionalDeadlineExpiry: {
				kind: 'voice',
				operation: 'claim-recovery',
				episode: 1,
			},
		});
		// Real audio still zero; only a NEW explicit episode
		// re-elects + probes, and proof validates.
		expect(lease.forwardingDecision(1, 'voice', 20, start + PCM_PROVISIONAL_DEADLINE_MS + 1)).toBe('drop-pre-proof');
		const retry = start + PCM_PROVISIONAL_DEADLINE_MS + 1000;
		expect(lease.beginExplicitClaimRecovery('voice', 20, retry)).toMatchObject({
			provisional: true,
			episode: 2,
		});
		hub.claim('voice', 20);
		expect(lease.forwardingDecision(1, 'voice', 20, retry)).toBe('probe');
		lease.noteIpcSent(20, 1, retry, {probe: true});
		lease.noteAck(20, 1, outcome({count: 1, accepted: 1}), retry + 1);
		expect(lease.isDisqualified('voice', 20)).toBe(false);
		expect(lease.forwardingDecision(1, 'voice', 20, retry + 2)).toBe('forward');
	});
	it('provisional deadline promotes the standby and keeps the expired window disqualified', () => {
		const hub = new PcmTargetClaim(); const lease = new PcmConsumerLease(hub);
		hub.claim('voice', 20); hub.claim('voice', 21);
		feed(lease, 20, 1, 'noSubscriber', 0, LEASE);
		lease.evaluate(LEASE);
		expect(hub.claimantId('voice')).toBe(21);
		const start = LEASE + 1000;
		// Explicit voice join re-elects provisionally over
		// the promoted standby (reconcile forceClaim shape).
		expect(lease.beginExplicitEpisode('voice', 20, 'voice-join', start)).toMatchObject({provisional: true});
		hub.forceClaim('voice', 20);
		expect(hub.claimantId('voice')).toBe(20);
		const events = lease.evaluate(start + PCM_PROVISIONAL_DEADLINE_MS);
		expect(events[0]).toMatchObject({
			reason: 'explicit-episode-provisional-deadline-expired',
			promotedWebContentsId: 21,
		});
		expect(hub.claimantId('voice')).toBe(21);
		expect(lease.isDisqualified('voice', 20)).toBe(true);
		expect(lease.recoveryStateForWindow(20, start + PCM_PROVISIONAL_DEADLINE_MS)).toMatchObject({
			kinds: [{provisional: false, recoverable: false, claimantServing: true}],
		});
		// No steal back by explicit recovery while standby serves.
		expect(lease.beginExplicitClaimRecovery('voice', 20, start + PCM_PROVISIONAL_DEADLINE_MS + 1)).toBeNull();
	});

	it('badge recovery reply: claimed:false is ok:false with the named reason, never ok:true', () => {
		const hub = new PcmTargetClaim(); const lease = new PcmConsumerLease(hub);
		// Mic test disqualified sole, then another window's
		// voice takes bus 1: the badge episode may open
		// (mic-test claimant is free) but the claim itself is
		// denied by voice priority.
		hub.claim('mic-test', 20);
		feed(lease, 20, 1, 'noSubscriber', 0, LEASE);
		lease.evaluate(LEASE);
		expect(lease.isDisqualified('mic-test', 20)).toBe(true);
		expect(hub.claim('voice', 99).claimed).toBe(true);
		const episode = lease.beginExplicitClaimRecovery('mic-test', 20, LEASE + 1000);
		expect(episode).toMatchObject({operation: 'claim-recovery', provisional: true});
		const denied = hub.claim('mic-test', 20);
		expect(denied).toMatchObject({claimed: false, reason: 'pcm-target-voice-priority'});
		// Denial rollback (handler sequence): the provisional
		// was pre-started before the claim result, so without
		// rollback the badge proof-waits until the deadline
		// for a claim that can never prove itself. Rollback
		// is conditional on THIS episode: a wrong episode
		// number leaves the provisional untouched.
		expect(lease.isProvisional('mic-test', 20)).toBe(true);
		expect(lease.rollbackExplicitClaimRecovery('mic-test', 20, episode!.episode + 1)).toBe(false);
		expect(lease.isProvisional('mic-test', 20)).toBe(true);
		expect(lease.rollbackExplicitClaimRecovery('mic-test', 20, episode!.episode)).toBe(true);
		expect(lease.isProvisional('mic-test', 20)).toBe(false);
		expect(lease.isDisqualified('mic-test', 20)).toBe(true); // rollback is not amnesty
		// Reply snapshot already shows the retryable state,
		// and a second click may start at once (no 15 s lock).
		expect(lease.recoveryStateForWindow(20, LEASE + 1000)).toMatchObject({
			kinds: [{kind: 'mic-test', provisional: false, recoverable: true}],
			explicitClaimRecoveryRollbacks: 1,
		});
		const reply = pcmClaimRecoveryReply(episode!, denied, lease.recoveryStateForWindow(20, LEASE + 1000), true);
		expect(reply.ok).toBe(false);
		expect(reply.error).toBe('pcm-target-voice-priority');
		expect(reply.pcmClaim?.claimed).toBe(false);
		expect(reply.rolledBack).toBe(true);
		// Rolled-back episode cannot be rolled back twice;
		// the next explicit click starts a fresh episode.
		expect(lease.rollbackExplicitClaimRecovery('mic-test', 20, episode!.episode)).toBe(false);
		const retry = lease.beginExplicitClaimRecovery('mic-test', 20, LEASE + 1001);
		expect(retry).toMatchObject({operation: 'claim-recovery', provisional: true});
		expect(retry!.episode).toBe(episode!.episode + 1);
		// Once voice releases bus 1 the retry claims and is
		// NOT rolled back: provisional proof-waiting stands.
		hub.release('voice', 99);
		expect(hub.claim('mic-test', 20).claimed).toBe(true);
		expect(lease.isProvisional('mic-test', 20)).toBe(true);
		// A claimed provisional reply is ok:true with no
		// error (proof still pending, named by provisional).
		const claimed = pcmClaimRecoveryReply(
			episode!,
			{...denied, claimed: true, reason: 'pcm-target-claimed', provisional: true},
			null,
		);
		expect(claimed.ok).toBe(true);
		expect(claimed).not.toHaveProperty('error');
		expect(claimed.rolledBack).toBe(false);
		// No claim result at all is also not ok.
		expect(pcmClaimRecoveryReply(episode!, null, null)).toMatchObject({
			ok: false,
			error: 'claim-recovery-not-claimed',
			pcmClaim: null,
		});
	});

	it('StudioIpc wiring: refusal carried named, final reply never re-claims it, watchdog owns deadline', () => {
		const here = dirname(fileURLToPath(import.meta.url));
		const ipc = readFileSync(join(here, '../main/StudioIpc.ts'), 'utf8').replace(/\r\n/g, '\n');
		expect(ipc).toContain('pcmConsumerLease.automaticClaimRefusal(');
		expect(ipc).toContain("pcmClaim.reason === 'pcm-target-consumer-disqualified'");
		expect(ipc).toContain('{countAttempt: false}');
		// Watchdog evaluate formalizes provisional deadline
		// expiry (broadcast + lane forget via lease events).
		expect(ipc).toContain('applyPcmLeaseEvents(pcmConsumerLease.evaluate(leaseNowMs()));');
		// Lease decisions are monotonic: no lease call reads the wall clock.
		expect(ipc).toContain('function leaseNowMs(): number {\n\treturn performance.now();');
		expect(ipc).not.toMatch(/pcmConsumerLease\.[A-Za-z]+\([^)]*Date\.now\(\)/);
		expect(ipc).not.toMatch(/screenReportLease\.[A-Za-z]+\([^)]*Date\.now\(\)/);
		const registerAt = ipc.indexOf('function registerStudioWindow');
		const registerBody = ipc.slice(registerAt, ipc.indexOf('function releasePcmTargetClaim', registerAt));
		expect(registerBody).toContain('return refusal;');
		expect(registerBody).not.toContain('noteAutomaticClaimRefused');
		// Badge recovery: ok follows claimed via the reply
		// builder, never an unconditional ok:true beside a
		// denied claim.
		expect(ipc).not.toContain('return {ok: true, episode, pcmClaim');
		// Exception-safe attempt wiring: the handler delegates
		// the whole episode -> claim -> denial/exception rollback
		// sequence to executePcmClaimRecovery (behavior-tested
		// above), never an inline sequence a throw can strand.
		const handlerAt = ipc.indexOf('STUDIO_IPC_CHANNELS.recoverPcmClaim');
		const handler = ipc.slice(handlerAt, ipc.indexOf('STUDIO_IPC_CHANNELS.powerPlan', handlerAt));
		expect(handler).toContain('executePcmClaimRecovery({');
		expect(handler).toContain('onException:');
		expect(handler).not.toContain('beginExplicitClaimRecovery');
		// Non-badge explicit entries roll back an episode they
		// started on denial or throw (registerStudioWindow).
		expect(registerBody).toContain('rollbackProvisionalEpisode(claimKind, webContentsId, startedProvisionalEpisode)');
		expect(registerBody).toContain('throw error;');
	});

	it('claim exception: named failure, provisional rolled back, disqualification kept, immediate retry claims', () => {
		const hub = new PcmTargetClaim(); const lease = new PcmConsumerLease(hub);
		hub.claim('voice', 20);
		feed(lease, 20, 1, 'noSubscriber', 0, LEASE);
		lease.evaluate(LEASE);
		expect(lease.isDisqualified('voice', 20)).toBe(true);
		const errors: Array<unknown> = [];
		// Integration shape of the IPC handler: episode opens,
		// the claim wiring claims and then THROWS (reconcile /
		// broadcast fault). The old handler let it propagate
		// with the provisional open: badge proof-waiting,
		// non-clickable, for the fixed 15 s.
		const reply = executePcmClaimRecovery({
			lease, kind: 'voice', webContentsId: 20, nowMs: LEASE + 1000,
			claim: () => { hub.claim('voice', 20); throw new Error('reconcile broadcast fault'); },
			onException: (error) => errors.push(error),
		});
		expect(errors).toHaveLength(1);
		expect(reply).toMatchObject({ok: false, error: 'claim-recovery-exception', pcmClaim: null, rolledBack: true});
		// Reply snapshot already retryable; no auto clear.
		expect(reply?.pcmClaimRecovery).toMatchObject({
			kinds: [{kind: 'voice', provisional: false, recoverable: true}],
			claimRecoveryExceptions: 1,
			explicitClaimRecoveryRollbacks: 1,
		});
		expect(lease.isProvisional('voice', 20)).toBe(false);
		expect(lease.isDisqualified('voice', 20)).toBe(true);
		expect(lease.forwardingDecision(1, 'voice', 20, LEASE + 1001)).toBe('drop-pre-proof');
		// Immediate retry (no deadline wait) claims provisionally
		// and consumer proof validates.
		const retry = executePcmClaimRecovery({
			lease, kind: 'voice', webContentsId: 20, nowMs: LEASE + 1002,
			claim: () => hub.claim('voice', 20),
		});
		expect(retry).toMatchObject({ok: true, rolledBack: false});
		expect(retry?.episode.episode).toBe((reply?.episode.episode ?? 0) + 1);
		expect(lease.isProvisional('voice', 20)).toBe(true);
		expect(lease.forwardingDecision(1, 'voice', 20, LEASE + 1002)).toBe('probe');
		lease.noteIpcSent(20, 1, LEASE + 1002, {probe: true});
		lease.noteAck(20, 1, outcome({count: 1, accepted: 1}), LEASE + 1003);
		expect(lease.isDisqualified('voice', 20)).toBe(false);
	});

	it('refreshDenied exception and non-badge denial rollback also stay retryable', () => {
		const hub = new PcmTargetClaim(); const lease = new PcmConsumerLease(hub);
		hub.claim('mic-test', 20);
		feed(lease, 20, 1, 'noSubscriber', 0, LEASE);
		lease.evaluate(LEASE);
		hub.claim('voice', 99);
		// Denied claim, then the re-enrich throws: the denial
		// rollback already ran, the exception path must not
		// resurrect or strand the provisional.
		const reply = executePcmClaimRecovery({
			lease, kind: 'mic-test', webContentsId: 20, nowMs: LEASE + 1000,
			claim: () => hub.claim('mic-test', 20),
			refreshDenied: () => { throw new Error('enrich fault'); },
		});
		expect(reply).toMatchObject({ok: false, error: 'claim-recovery-exception', rolledBack: true});
		expect(lease.isProvisional('mic-test', 20)).toBe(false);
		expect(lease.isDisqualified('mic-test', 20)).toBe(true);
		expect(lease.recoveryStateForWindow(20, LEASE + 1000)).toMatchObject({
			kinds: [{kind: 'mic-test', provisional: false, recoverable: true}],
		});
		// Non-badge explicit entry (mic-test start) denied by
		// voice priority: conditional rollback by episode.
		const episode = lease.beginExplicitEpisode('mic-test', 20, 'mic-test-start', LEASE + 2000);
		expect(episode).toMatchObject({provisional: true, started: true});
		expect(lease.rollbackProvisionalEpisode('mic-test', 20, episode.episode + 1)).toBe(false);
		expect(lease.rollbackProvisionalEpisode('mic-test', 20, episode.episode)).toBe(true);
		expect(lease.isProvisional('mic-test', 20)).toBe(false);
		expect(lease.isDisqualified('mic-test', 20)).toBe(true);
		expect(lease.snapshot(LEASE + 2000)).toMatchObject({explicitEpisodeRollbacks: 1, claimRecoveryExceptions: 1});
	});

	it('every exception exit settles: throwing logger/snapshot/rollback cannot strand or undo', () => {
		// 06 audit 2026-12-18: onException ran before the
		// rollback, a snapshot fault after a claimed claim
		// rolled the claimed episode back, and a rollback
		// fault itself had no retry.
		const setup = () => {
			const hub = new PcmTargetClaim(); const lease = new PcmConsumerLease(hub);
			hub.claim('voice', 20);
			feed(lease, 20, 1, 'noSubscriber', 0, LEASE);
			lease.evaluate(LEASE);
			return {hub, lease};
		};
		// Throwing onException (logger) still rolls back.
		{
			const {hub, lease} = setup();
			const reply = executePcmClaimRecovery({
				lease, kind: 'voice', webContentsId: 20, nowMs: LEASE + 1000,
				claim: () => { hub.claim('voice', 20); throw new Error('reconcile fault'); },
				onException: () => { throw new Error('logger fault'); },
			});
			expect(reply).toMatchObject({ok: false, error: 'claim-recovery-exception', rolledBack: true});
			expect(lease.isProvisional('voice', 20)).toBe(false);
			expect(lease.isDisqualified('voice', 20)).toBe(true);
		}
		// Snapshot fault after a CLAIMED claim: claim stands,
		// provisional stays for proof, reply still ok.
		{
			const {hub, lease} = setup();
			lease.recoveryStateForWindow = () => { throw new Error('snapshot fault'); };
			const reply = executePcmClaimRecovery({
				lease, kind: 'voice', webContentsId: 20, nowMs: LEASE + 1000,
				claim: () => hub.claim('voice', 20),
			});
			expect(reply).toMatchObject({ok: true, rolledBack: false, pcmClaimRecovery: null});
			expect(lease.isProvisional('voice', 20)).toBe(true);
		}
		// Rollback throws once, retry settles it.
		{
			const {hub, lease} = setup();
			const real = lease.rollbackExplicitClaimRecovery.bind(lease);
			let calls = 0;
			lease.rollbackExplicitClaimRecovery = (kind, id, episode) => {
				calls += 1;
				if (calls === 1) throw new Error('rollback fault');
				return real(kind, id, episode);
			};
			const reply = executePcmClaimRecovery({
				lease, kind: 'voice', webContentsId: 20, nowMs: LEASE + 1000,
				claim: () => { hub.claim('voice', 20); throw new Error('reconcile fault'); },
			});
			expect(calls).toBe(2);
			expect(reply).toMatchObject({ok: false, rolledBack: true});
			expect(lease.isProvisional('voice', 20)).toBe(false);
		}
	});

});
