// SPDX-License-Identifier: AGPL-3.0-or-later
import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';
import {
	parsePcmClaimRecoveryState,
	pcmClaimRecoveryBadgeText,
	pcmClaimRecoveryFailureText,
	pcmClaimRecoveryReplyClaimed,
	pcmClaimRecoveryTitle,
} from './PcmClaimRecovery';

describe('PcmClaimRecovery badge state', () => {
	it('parses sender-scoped disqualification and names the reason only', () => {
		const state = parsePcmClaimRecoveryState({
			pcmClaimRecovery: {
				kinds: [
					{
						kind: 'voice',
						reason: 'consumer-not-consuming-any-bus',
						ageMs: 833_000,
						provisional: false,
						recoverable: true,
						claimantServing: false,
						standbyServing: false,
					},
				],
				automaticClaimRefusals: 378,
				explicitClaimRecoveries: 0,
				preProofDroppedFrames: 0,
				noTargetDroppedFrames: 74_959,
			},
		});
		expect(state?.kinds[0]?.recoverable).toBe(true);
		expect(pcmClaimRecoveryBadgeText(state)).toContain('通話送信 停止中');
		expect(pcmClaimRecoveryTitle(state!)).toContain('consumer-not-consuming-any-bus');
		// 04 ruling A: reason name + state only; age and every
		// counter stay in 音声デバッグ (same snapshot).
		expect(pcmClaimRecoveryTitle(state!)).toBe('通話送信: consumer-not-consuming-any-bus・クリックで回復');
		expect(pcmClaimRecoveryTitle(state!)).not.toMatch(/378|74959|\d秒|\d回|\d枠|証明/);
	});

	it('badge reply releases the renderer latch only on an actual claim for that kind', () => {
		// Claimed provisional episode: latch may release,
		// proof still decides validity in main.
		expect(
			pcmClaimRecoveryReplyClaimed(
				{ok: true, pcmClaim: {claimed: true, kind: 'voice', provisional: true}},
				'voice',
			),
		).toBe(true);
		// Audit residual shape: ok:true beside claimed:false
		// must never release the latch.
		expect(
			pcmClaimRecoveryReplyClaimed(
				{ok: true, pcmClaim: {claimed: false, kind: 'voice', reason: 'pcm-target-voice-priority'}},
				'voice',
			),
		).toBe(false);
		expect(
			pcmClaimRecoveryReplyClaimed(
				{ok: false, error: 'pcm-target-voice-priority', pcmClaim: {claimed: false, kind: 'mic-test'}},
				'mic-test',
			),
		).toBe(false);
		// ok:false, another kind's claim, and missing/unknown
		// shapes all keep the latch.
		expect(pcmClaimRecoveryReplyClaimed({ok: false, pcmClaim: {claimed: true, kind: 'voice'}}, 'voice')).toBe(false);
		expect(pcmClaimRecoveryReplyClaimed({ok: true, pcmClaim: {claimed: true, kind: 'discord'}}, 'voice')).toBe(false);
		expect(pcmClaimRecoveryReplyClaimed({ok: true}, 'voice')).toBe(false);
		expect(pcmClaimRecoveryReplyClaimed(null, 'voice')).toBe(false);
	});

	it('denied badge reply names its failure reason for the normal UI', () => {
		expect(
			pcmClaimRecoveryFailureText(
				{ok: false, error: 'pcm-target-voice-priority', rolledBack: true, pcmClaim: {claimed: false, kind: 'mic-test', reason: 'pcm-target-voice-priority'}},
				'mic-test',
			),
		).toBe('マイクテスト回復失敗: pcm-target-voice-priority（仮回復を巻戻し・再試行可）');
		// Not-recoverable / IPC failures are named too, and a
		// claimed reply has no failure text.
		expect(pcmClaimRecoveryFailureText({ok: false, error: 'claim-recovery-not-recoverable'}, 'voice')).toContain(
			'claim-recovery-not-recoverable',
		);
		expect(pcmClaimRecoveryFailureText({ok: false, error: 'claim-recovery-ipc-error'}, 'discord')).toContain(
			'claim-recovery-ipc-error',
		);
		expect(
			pcmClaimRecoveryFailureText({ok: true, pcmClaim: {claimed: true, kind: 'voice', provisional: true}}, 'voice'),
		).toBeNull();
		expect(pcmClaimRecoveryFailureText(null, 'voice')).toContain('claim-recovery-not-claimed');
	});

	it('badge chip click wires claimed to latch release and denial to failure display', () => {
		const source = readFileSync(new URL('./PcmClaimRecoveryChip.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
		expect(source).toContain('api.recoverPcmClaim!(entry.kind)');
		expect(source).toContain('notifyStudioPcmClaimExplicitRecovery(entry.kind);');
		expect(source).toContain('pcmClaimRecoveryFailureText(reply, entry.kind)');
		const bar = readFileSync(new URL('./VoiceControlBar.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
		expect(bar).toContain('<PcmClaimRecoveryChip');
	});

	it('unknown shapes produce no badge', () => {
		expect(parsePcmClaimRecoveryState(null)).toBeNull();
		expect(parsePcmClaimRecoveryState({pcmClaimRecovery: {kinds: 'voice'}})).toBeNull();
		expect(pcmClaimRecoveryBadgeText(parsePcmClaimRecoveryState({pcmClaimRecovery: {kinds: []}}))).toBeNull();
	});
});
