// SPDX-License-Identifier: AGPL-3.0-or-later

export type PcmClaimRecoveryKind = 'voice' | 'discord' | 'mic-test';

export interface PcmClaimRecoveryEntry {
	kind: PcmClaimRecoveryKind;
	reason: string;
	ageMs: number;
	provisional: boolean;
	recoverable: boolean;
	claimantServing: boolean;
	standbyServing: boolean;
}

export interface PcmClaimRecoveryState {
	kinds: Array<PcmClaimRecoveryEntry>;
	automaticClaimRefusals: number;
	explicitClaimRecoveries: number;
	explicitClaimRecoveryRollbacks: number;
	preProofDroppedFrames: number;
	noTargetDroppedFrames: number;
}

const KIND_LABELS: Record<PcmClaimRecoveryKind, string> = {
	voice: '通話送信',
	discord: 'Discord受信',
	'mic-test': 'マイクテスト',
};

function record(value: unknown): Record<string, unknown> | null {
	return value != null && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

function count(value: unknown): number {
	return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** Defensive parse of the sender-scoped main snapshot. Unknown
 * shapes yield no badge rather than a fabricated recovery. */
export function parsePcmClaimRecoveryState(raw: unknown): PcmClaimRecoveryState | null {
	const root = record(raw);
	const recovery = record(root?.pcmClaimRecovery) ?? root;
	if (recovery == null || !Array.isArray(recovery.kinds)) return null;
	const kinds: Array<PcmClaimRecoveryEntry> = [];
	for (const item of recovery.kinds) {
		const entry = record(item);
		const kind = entry?.kind;
		if (kind !== 'voice' && kind !== 'discord' && kind !== 'mic-test') continue;
		kinds.push({
			kind,
			reason: typeof entry.reason === 'string' && entry.reason !== '' ? entry.reason : 'consumer-disqualified',
			ageMs: count(entry.ageMs),
			provisional: entry.provisional === true,
			recoverable: entry.recoverable === true,
			claimantServing: entry.claimantServing === true,
			standbyServing: entry.standbyServing === true,
		});
	}
	return {
		kinds,
		automaticClaimRefusals: count(recovery.automaticClaimRefusals),
		explicitClaimRecoveries: count(recovery.explicitClaimRecoveries),
		explicitClaimRecoveryRollbacks: count(recovery.explicitClaimRecoveryRollbacks),
		preProofDroppedFrames: count(recovery.preProofDroppedFrames),
		noTargetDroppedFrames: count(recovery.noTargetDroppedFrames),
	};
}

/** Whether a badge-recovery reply actually claimed this
 * kind, so the click may release the renderer's
 * consumer-disqualified latch and resume self-recovery.
 * `ok:true` alone is not enough (a denied claim must never
 * release the latch), and a reply for another kind must
 * not release this kind's latch. A claimed provisional
 * reply still awaits consumer proof in main; releasing
 * the latch only resumes automatic re-assert. */
export function pcmClaimRecoveryReplyClaimed(reply: unknown, kind: PcmClaimRecoveryKind): boolean {
	const root = record(reply);
	const claim = record(root?.pcmClaim);
	return (
		root?.ok === true &&
		claim?.claimed === true &&
		(claim.kind === undefined || claim.kind === kind)
	);
}

/** Named failure for a badge click that did not claim:
	* the denial reason must reach the normal UI, not only
	* the main log. A claimed reply has no failure text.
	* rolledBack names that the pre-started provisional
	* episode was undone, so the badge is retryable now
	* instead of proof-waiting until the deadline. */
export function pcmClaimRecoveryFailureText(reply: unknown, kind: PcmClaimRecoveryKind): string | null {
	if (pcmClaimRecoveryReplyClaimed(reply, kind)) return null;
	const root = record(reply);
	const claim = record(root?.pcmClaim);
	const reason =
		typeof root?.error === 'string' && root.error !== ''
			? root.error
			: typeof claim?.reason === 'string' && claim.reason !== ''
				? claim.reason
				: 'claim-recovery-not-claimed';
	return `${KIND_LABELS[kind]}回復失敗: ${reason}${root?.rolledBack === true ? '（仮回復を巻戻し・再試行可）' : ''}`;
}

export function pcmClaimRecoveryBadgeText(state: PcmClaimRecoveryState | null): string | null {
	if (state == null || state.kinds.length === 0) return null;
	const labels = state.kinds.map((entry) => KIND_LABELS[entry.kind]).join('・');
	return state.kinds.some((entry) => entry.provisional)
		? `! ${labels} 回復確認中（無送信）`
		: `! ${labels} 停止中（無送信）`;
}

/** Normal-UI title (04 ruling 2026-12-18): reason name and
 * state only, in the tooltip and aria-label alike. Age,
 * refusal/recovery/rollback/drop counters and proof detail
 * live only in 音声デバッグ, whose engine snapshot carries
 * this same pcmClaimRecovery state verbatim. */
export function pcmClaimRecoveryTitle(state: PcmClaimRecoveryState): string {
	return state.kinds
		.map(
			(entry) =>
				`${KIND_LABELS[entry.kind]}: ${entry.reason}・${
					entry.provisional
						? '回復確認中（無送信）'
						: entry.recoverable
							? 'クリックで回復'
							: '別ウィンドウが処理中'
				}`,
		)
		.join('／');
}
