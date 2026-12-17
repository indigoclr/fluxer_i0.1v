// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Main-owned Master PCM stamp (bus 1 only).
 *
 * The native engine already sequences each bus (u32) and
 * main owns the engine generation, but neither crossed the
 * main -> renderer hop: the publish bridge could not tell a
 * duplicate from the next frame, a respawned engine from
 * its predecessor, or pre-mute audio standing in its ring
 * from current audio. Every Master frame now carries the
 * engine sequence, the engine generation and this gate
 * epoch.
 *
 * The epoch bumps on every effective gate tuple change
 * (call mute, PTT, Master block incl. fixed-input failure
 * and the gate-ack latch), detected both when activity is
 * sent to the engine and when a frame is stamped, so a
 * latch that flips between activity sends still moves the
 * epoch before the next frame sounds. The renderer flushes
 * its publish ring on an epoch change and never feeds
 * samples stamped gate-closed.
 *
 * Honest limit: the stamp is applied in main at parse /
 * forward time. The engine does not stamp gate state into
 * FXP2, so a frame produced just before a transition but
 * parsed just after it carries the new epoch. Gate-closed
 * stamps make that safe for closing transitions (samples
 * are discarded renderer-side); a reopening transition can
 * at worst admit the few in-flight milliseconds between
 * engine production and main parse, which the engine had
 * already gated at production time.
 */

export interface MasterGateValues {
	readonly voiceSendMuted: boolean;
	readonly pushToTalkGated: boolean;
	/** Effective block: renderer block OR fixed-input
	 * failure OR gate-ack latch (incl. its provisional
	 * lift, which unblocks the wire only to obtain proof
	 * while every snapshot still reports failed). */
	readonly masterSendBlocked: boolean;
}

export interface MasterPcmStamp {
	readonly seq: number;
	readonly engineGeneration: number;
	readonly gateEpoch: number;
	readonly gateOpen: boolean;
}

export class MasterGateEpochTracker {
	private epoch = 0;
	private key: string | null = null;
	private open = true;

	/** Note the current effective gate; returns the epoch
	 * and open state frames must carry right now. */
	public note(values: MasterGateValues): {gateEpoch: number; gateOpen: boolean} {
		const key = `${values.voiceSendMuted ? 1 : 0}${values.pushToTalkGated ? 1 : 0}${
			values.masterSendBlocked ? 1 : 0
		}`;
		if (key !== this.key) {
			this.key = key;
			this.epoch += 1;
			this.open = !values.voiceSendMuted && !values.pushToTalkGated && !values.masterSendBlocked;
		}
		return {gateEpoch: this.epoch, gateOpen: this.open};
	}

	public get gateEpoch(): number {
		return this.epoch;
	}
}
