// SPDX-License-Identifier: AGPL-3.0-or-later

import {Tooltip} from '@app/features/ui/tooltip/Tooltip';
import {getStudioApi} from '@app/features/voice/components/mixer/StudioMixerPanel';
import {
	parsePcmClaimRecoveryState,
	pcmClaimRecoveryBadgeText,
	pcmClaimRecoveryFailureText,
	pcmClaimRecoveryReplyClaimed,
	pcmClaimRecoveryTitle,
	type PcmClaimRecoveryKind,
	type PcmClaimRecoveryState,
} from '@app/features/voice/components/PcmClaimRecovery';
import styles from '@app/features/voice/components/VoiceControlBar.module.css';
import {notifyStudioPcmClaimExplicitRecovery} from '@app/features/voice/studio/StudioBridgeLifecycle';
import {clsx} from 'clsx';
import type React from 'react';
import {useEffect, useState} from 'react';

type StudioApiWithRecovery =
	| (ReturnType<typeof getStudioApi> & {recoverPcmClaim?: (kind: string) => Promise<unknown>})
	| null;

/**
 * Consumer-disqualified PCM claim on the always-visible bar.
 * Automatic recovery is forbidden (04 ruling): this badge is
 * the one-click explicit operation. It polls the sender-scoped
 * engine-status snapshot at 1 Hz and re-renders only on a
 * material state change; the title/aria carry the reason
 * name only (04 ruling), counters live in 音声デバッグ.
 * A click that does not claim (denied in main, not
 * recoverable, or IPC failure) shows its named reason on
 * the badge itself: main rolls the pre-started provisional
 * episode back on denial, so the badge returns to the
 * retryable state with the failure named, never silently
 * proof-waiting until the deadline.
 */
export const PcmClaimRecoveryChip: React.FC = () => {
	const [state, setState] = useState<PcmClaimRecoveryState | null>(null);
	const [recovering, setRecovering] = useState(false);
	// Failures are per kind: one click recovers every
	// recoverable kind in parallel, and a single slot let the
	// last denial overwrite (hide) the other kinds' reasons.
	const [failures, setFailures] = useState<ReadonlyMap<PcmClaimRecoveryKind, string>>(new Map());
	useEffect(() => {
		let cancelled = false;
		let lastKey = '';
		const check = async (): Promise<void> => {
			const api = getStudioApi() as StudioApiWithRecovery;
			if (api == null) return;
			try {
				const next = parsePcmClaimRecoveryState(await api.engineStatus());
				if (cancelled) return;
				const key = JSON.stringify(next?.kinds ?? []);
				if (key !== lastKey) {
					lastKey = key;
					setState(next);
				} else if (next != null) {
					setState((prev) => (prev == null ? next : {...next, kinds: prev.kinds}));
				}
			} catch {
				// Status failure is named by existing surfaces.
			}
		};
		void check();
		const timer = window.setInterval(() => void check(), 1000);
		return () => {
			cancelled = true;
			window.clearInterval(timer);
		};
	}, []);
	const text = pcmClaimRecoveryBadgeText(state);
	if (state == null || text == null) return null;
	const recoverable = state.kinds.filter((entry) => entry.recoverable && !entry.provisional);
	const title = pcmClaimRecoveryTitle(state);
	// A failure for a kind that has since left the badge
	// (recovered / episode ended) is not shown stale; every
	// still-present kind's failure is named, none overwrites
	// another.
	const presentFailures = state.kinds
		.map((entry) => failures.get(entry.kind))
		.filter((text): text is string => text != null);
	const failureText = presentFailures.length > 0 ? presentFailures.join('／') : null;
	const label = failureText == null ? text : `${text}・${failureText}`;
	if (recoverable.length === 0) {
		return (
			<Tooltip
				text={failureText == null ? title : `${title}。${failureText}`}
				data-flx="voice.voice-control-bar.pcm-claim-recovery.tooltip"
			>
				<span
					className={clsx(styles.button, styles.bypassButton, styles.buttonUnmuted)}
					role="status"
					aria-label={failureText == null ? title : `${title}。${failureText}`}
					data-flx="voice.voice-control-bar.pcm-claim-recovery"
				>
					{label}
				</span>
			</Tooltip>
		);
	}
	return (
		<Tooltip text={`${title}。クリックで回復`} data-flx="voice.voice-control-bar.pcm-claim-recovery.tooltip">
			<button
				type="button"
				className={clsx(styles.button, styles.bypassButton, styles.buttonUnmuted)}
				disabled={recovering}
				aria-label={`${title}。クリックで回復${failureText == null ? '' : `。${failureText}`}`}
				data-flx="voice.voice-control-bar.pcm-claim-recovery"
				onClick={() => {
					const api = getStudioApi() as StudioApiWithRecovery;
					if (api?.recoverPcmClaim == null || recovering) return;
					setRecovering(true);
					// Only the kinds this click retries lose their
					// old failure; another kind's reason stays.
					setFailures((prev) => {
						const next = new Map(prev);
						for (const entry of recoverable) next.delete(entry.kind);
						return next;
					});
					void Promise.all(
						recoverable.map(async (entry) => {
							try {
								const reply = await api.recoverPcmClaim!(entry.kind);
								// Adopt main's post-click snapshot at
								// once: a claimed provisional shows
								// proof-waiting, a denied+rolled-back
								// reply shows the retryable state,
								// without waiting for the 1 Hz poll.
								const next = parsePcmClaimRecoveryState(reply);
								if (next != null && next.kinds.length > 0) setState(next);
								// Release the renderer refusal latch
								// only once main actually claimed
								// this kind (provisional proof still
								// decides validity); without this
								// the badge started recovery in main
								// while self-recovery stayed
								// suppressed in the renderer. A
								// denied claim keeps the latch and
								// names its reason on the badge.
								if (pcmClaimRecoveryReplyClaimed(reply, entry.kind)) {
									notifyStudioPcmClaimExplicitRecovery(entry.kind);
								} else {
									const failureForKind = pcmClaimRecoveryFailureText(reply, entry.kind);
									if (failureForKind != null) {
										setFailures((prev) => new Map(prev).set(entry.kind, failureForKind));
									}
								}
							} catch {
								setFailures((prev) =>
									new Map(prev).set(
										entry.kind,
										pcmClaimRecoveryFailureText(
											{ok: false, error: 'claim-recovery-ipc-error'},
											entry.kind,
										) as string,
									),
								);
							}
						}),
					).finally(() => setRecovering(false));
				}}
			>
				{recovering ? '回復開始中…' : `${label}・クリックで回復`}
			</button>
		</Tooltip>
	);
};
