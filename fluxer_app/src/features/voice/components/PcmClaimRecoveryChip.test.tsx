// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment happy-dom

import {act} from 'react';
import {createRoot, type Root} from 'react-dom/client';
import {afterEach, describe, expect, it, vi} from 'vitest';

/**
 * Click integration for the recovery badge: real chip
 * component, real click. Only the module boundaries are
 * mocked (studio API, latch notify, tooltip, CSS); badge
 * state parsing, failure naming and the click handler run
 * for real. Denied claim (main rolled the provisional back)
 * must name the reason on the badge, keep the latch, and
 * stay retryable; a claimed retry releases the latch,
 * clears the failure and shows proof-waiting.
 */
const h = vi.hoisted(() => ({
	engineStatus: vi.fn(),
	recoverPcmClaim: vi.fn(),
	notify: vi.fn(),
}));

vi.mock('@app/features/ui/tooltip/Tooltip', () => ({
	Tooltip: ({children}: {children: unknown}) => children,
}));
vi.mock('@app/features/voice/components/mixer/StudioMixerPanel', () => ({
	getStudioApi: () => ({engineStatus: h.engineStatus, recoverPcmClaim: h.recoverPcmClaim}),
}));
vi.mock('@app/features/voice/components/VoiceControlBar.module.css', () => ({
	default: {button: 'button', bypassButton: 'bypass', buttonUnmuted: 'unmuted'},
}));
vi.mock('@app/features/voice/studio/StudioBridgeLifecycle', () => ({
	notifyStudioPcmClaimExplicitRecovery: (kind: string) => h.notify(kind),
}));

import {PcmClaimRecoveryChip} from './PcmClaimRecoveryChip';

(globalThis as {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true;

const recoverableSnapshot = {
	pcmClaimRecovery: {
		kinds: [
			{
				kind: 'mic-test',
				reason: 'consumer-not-consuming-any-bus',
				ageMs: 5000,
				provisional: false,
				recoverable: true,
				claimantServing: false,
				standbyServing: false,
			},
		],
		automaticClaimRefusals: 3,
		explicitClaimRecoveries: 0,
		explicitClaimRecoveryRollbacks: 0,
		preProofDroppedFrames: 0,
		noTargetDroppedFrames: 0,
	},
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function renderChip(): Promise<HTMLButtonElement> {
	container = document.createElement('div');
	document.body.appendChild(container);
	root = createRoot(container);
	await act(async () => {
		root!.render(<PcmClaimRecoveryChip />);
	});
	const button = container.querySelector('button');
	expect(button).not.toBeNull();
	return button as HTMLButtonElement;
}

async function click(button: HTMLButtonElement): Promise<void> {
	await act(async () => {
		button.click();
	});
}

afterEach(async () => {
	if (root != null) {
		await act(async () => {
			root!.unmount();
		});
	}
	root = null;
	container?.remove();
	container = null;
	vi.clearAllMocks();
});

describe('PcmClaimRecoveryChip click integration', () => {
	it('denied click names the reason, keeps the latch, stays retryable; claimed retry clears it', async () => {
		h.engineStatus.mockResolvedValue(recoverableSnapshot);
		h.recoverPcmClaim
			.mockResolvedValueOnce({
				ok: false,
				error: 'pcm-target-voice-priority',
				rolledBack: true,
				pcmClaim: {claimed: false, kind: 'mic-test', reason: 'pcm-target-voice-priority', provisional: false},
				pcmClaimRecovery: {
					...recoverableSnapshot.pcmClaimRecovery,
					explicitClaimRecoveries: 1,
					explicitClaimRecoveryRollbacks: 1,
				},
			})
			.mockResolvedValueOnce({
				ok: true,
				rolledBack: false,
				pcmClaim: {claimed: true, kind: 'mic-test', provisional: true},
				pcmClaimRecovery: {
					...recoverableSnapshot.pcmClaimRecovery,
					kinds: [{...recoverableSnapshot.pcmClaimRecovery.kinds[0], provisional: true, recoverable: false}],
					explicitClaimRecoveries: 2,
					explicitClaimRecoveryRollbacks: 1,
				},
			});
		const button = await renderChip();
		expect(button.textContent).toContain('マイクテスト 停止中（無送信）・クリックで回復');

		await click(button);
		expect(h.recoverPcmClaim).toHaveBeenCalledWith('mic-test');
		// Failure reason is displayed on the badge itself,
		// the latch is NOT released, and the rolled-back
		// state is retryable at once (button enabled, not
		// proof-waiting until the deadline).
		expect(button.textContent).toContain('マイクテスト回復失敗: pcm-target-voice-priority（仮回復を巻戻し・再試行可）');
		expect(button.textContent).toContain('クリックで回復');
		expect(button.textContent).not.toContain('回復確認中');
		expect(button.disabled).toBe(false);
		expect(h.notify).not.toHaveBeenCalled();

		await click(button);
		expect(h.recoverPcmClaim).toHaveBeenCalledTimes(2);
		expect(h.notify).toHaveBeenCalledWith('mic-test');
		expect(container!.textContent).toContain('回復確認中（無送信）');
		expect(container!.textContent).not.toContain('回復失敗');
	});

	it('IPC failure click names claim-recovery-ipc-error and keeps the latch', async () => {
		h.engineStatus.mockResolvedValue(recoverableSnapshot);
		h.recoverPcmClaim.mockRejectedValueOnce(new Error('ipc gone'));
		const button = await renderChip();
		await click(button);
		expect(button.textContent).toContain('マイクテスト回復失敗: claim-recovery-ipc-error');
		expect(button.disabled).toBe(false);
		expect(h.notify).not.toHaveBeenCalled();
	});
	it('parallel multi-kind denials keep every kind reason; a claimed kind clears only its own', async () => {
		const kind = (k: string) => ({
			kind: k, reason: 'consumer-not-consuming-any-bus', ageMs: 5000,
			provisional: false, recoverable: true, claimantServing: false, standbyServing: false,
		});
		h.engineStatus.mockResolvedValue({
			pcmClaimRecovery: {
				kinds: [kind('voice'), kind('discord'), kind('mic-test')],
				automaticClaimRefusals: 9, explicitClaimRecoveries: 0,
				explicitClaimRecoveryRollbacks: 0, preProofDroppedFrames: 0, noTargetDroppedFrames: 0,
			},
		});
		// One click, three parallel denials with distinct
		// reasons: the old single failure slot kept only the
		// last one to resolve.
		h.recoverPcmClaim.mockImplementation(async (k: string) => ({
			ok: false, error: `denied-${k}`, rolledBack: true,
			pcmClaim: {claimed: false, kind: k, reason: `denied-${k}`},
		}));
		const button = await renderChip();
		await click(button);
		expect(button.textContent).toContain('通話送信回復失敗: denied-voice');
		expect(button.textContent).toContain('Discord受信回復失敗: denied-discord');
		expect(button.textContent).toContain('マイクテスト回復失敗: denied-mic-test');
		expect(h.notify).not.toHaveBeenCalled();
		// Retry: voice claims, the others deny again. Only the
		// claimed kind's failure clears.
		h.recoverPcmClaim.mockImplementation(async (k: string) =>
			k === 'voice'
				? {ok: true, pcmClaim: {claimed: true, kind: k, provisional: true}}
				: {ok: false, error: `still-${k}`, rolledBack: true, pcmClaim: {claimed: false, kind: k, reason: `still-${k}`}},
		);
		await click(button);
		expect(h.notify).toHaveBeenCalledWith('voice');
		expect(container!.textContent).not.toContain('denied-voice');
		expect(container!.textContent).toContain('Discord受信回復失敗: still-discord');
		expect(container!.textContent).toContain('マイクテスト回復失敗: still-mic-test');
	});
});
