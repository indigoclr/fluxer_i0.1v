// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Same-window PCM subscriber identity binding (preload).
 *
 * One window hosts several PCM subscribers at once: the
 * voice bridge (bus 1/2 publish), the mic-test monitor
 * (bus 1 return) and the local monitor (bus 252 Discord
 * receive + flagged bus-1 Monitor playback). The ack used
 * to be "accepted" when ANY subscriber returned true, so a
 * live Monitor/mic-test player fabricated consumer proof
 * for a dead voice bridge (and vice versa), and a stale
 * superseded bridge subscriber could ack for its
 * replacement. Consumer proof must come from the consumer
 * the frame was routed for.
 *
 * Binding: each subscriber declares a role at subscribe
 * time; a newer subscriber of the same role permanently
 * supersedes older ones for ack purposes (delivery still
 * reaches everyone, as before, so diagnostics counters do
 * not change). The frame's claimKind (stamped by main at
 * routing) names the expected role; only a live,
 * non-superseded subscriber of that role can produce an
 * accepted/rejected/exception outcome. Wrong-role and
 * superseded acceptances are counted in the ack batch as
 * evidence, never as proof. A legacy subscriber with no
 * identity can only make the outcome unprovenVoid.
 */

export type PcmSubscriberRole = 'voice-bridge' | 'mic-test' | 'local-monitor';

export interface PcmSubscriberIdentity {
	readonly role: PcmSubscriberRole;
}

export type PcmAckOutcomeKind =
	| 'accepted'
	| 'unprovenVoid'
	| 'noSubscriber'
	| 'allExceptions'
	| 'allRejected';

export interface PcmDispatchResult {
	readonly outcome: PcmAckOutcomeKind;
	readonly subscriberExceptions: number;
	/** True returns that were NOT proof, by cause. */
	readonly wrongRoleAccepted: number;
	readonly supersededAccepted: number;
	readonly unboundAccepted: number;
}

interface SubscriberEntry {
	readonly id: number;
	readonly role: PcmSubscriberRole | null;
	readonly callback: (frame: unknown) => unknown;
	superseded: boolean;
}

const ROLES: ReadonlySet<string> = new Set(['voice-bridge', 'mic-test', 'local-monitor']);

/** The subscriber role a frame was routed for, or null when
 * the frame carries no binding main can prove against. */
export function expectedPcmSubscriberRole(frame: unknown): PcmSubscriberRole | null {
	if (frame == null || typeof frame !== 'object') return null;
	const {bus, claimKind, localMonitor} = frame as {
		bus?: unknown;
		claimKind?: unknown;
		localMonitor?: unknown;
	};
	if (bus === 252) return 'local-monitor';
	if (bus === 2) return 'voice-bridge';
	if (bus !== 1) return null;
	if (claimKind === 'voice') return 'voice-bridge';
	if (claimKind === 'mic-test') return 'mic-test';
	if (claimKind === 'monitor') return 'local-monitor';
	// Unstamped bus-1: only the Monitor flag binds a role;
	// voice vs mic-test is ambiguous and proves nothing.
	if (claimKind == null && localMonitor === true) return 'local-monitor';
	return null;
}

export class PcmSubscriberRegistry {
	private readonly entries = new Set<SubscriberEntry>();
	private nextId = 1;

	subscribe(
		callback: (frame: unknown) => unknown,
		identity?: PcmSubscriberIdentity | null,
	): () => void {
		const role =
			identity != null && ROLES.has(identity.role) ? identity.role : null;
		if (role != null) {
			for (const entry of this.entries) {
				if (entry.role === role) entry.superseded = true;
			}
		}
		const entry: SubscriberEntry = {id: this.nextId++, role, callback, superseded: false};
		this.entries.add(entry);
		return () => {
			this.entries.delete(entry);
		};
	}

	/** Deliver to every subscriber; judge the ack outcome
	 * only from the identity-bound consumer for this frame. */
	dispatch(frame: unknown): PcmDispatchResult {
		const expected = expectedPcmSubscriberRole(frame);
		let boundAccepted = false;
		let boundVoid = false;
		let boundRejected = false;
		let boundCount = 0;
		let boundExceptions = 0;
		let sawUnbound = false;
		let exceptions = 0;
		let wrongRoleAccepted = 0;
		let supersededAccepted = 0;
		let unboundAccepted = 0;
		for (const entry of [...this.entries]) {
			let result: unknown;
			try {
				result = entry.callback(frame);
			} catch {
				// One consumer must not starve the others or
				// the ack, but the exception is counted.
				exceptions += 1;
				if (expected != null && entry.role === expected && !entry.superseded) {
					boundCount += 1;
					boundExceptions += 1;
				}
				continue;
			}
			if (entry.role == null) {
				sawUnbound = true;
				if (result === true) unboundAccepted += 1;
				continue;
			}
			if (expected == null || entry.role !== expected) {
				if (result === true) wrongRoleAccepted += 1;
				continue;
			}
			if (entry.superseded) {
				if (result === true) supersededAccepted += 1;
				continue;
			}
			boundCount += 1;
			if (result === true) boundAccepted = true;
			else if (result === false) boundRejected = true;
			else boundVoid = true;
		}
		const outcome: PcmAckOutcomeKind =
			boundCount === 0
				? sawUnbound || expected == null
					? this.entries.size === 0
						? 'noSubscriber'
						: 'unprovenVoid'
					: 'noSubscriber'
				: boundAccepted
					? 'accepted'
					: boundExceptions === boundCount
						? 'allExceptions'
						: boundRejected && !boundVoid
							? 'allRejected'
							: 'unprovenVoid';
		return {
			outcome,
			subscriberExceptions: exceptions,
			wrongRoleAccepted,
			supersededAccepted,
			unboundAccepted,
		};
	}
}
