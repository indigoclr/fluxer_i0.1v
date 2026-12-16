// SPDX-License-Identifier: AGPL-3.0-or-later

import type {HoldAction} from '@app/features/app/keybindings/utils/RuntimeKeybinds';

export class HoldSources {
	private readonly pttSources = new Set<string>();
	private readonly prioritySources = new Set<string>();
	private readonly ptmSources = new Set<string>();
	private releaseTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(private readonly getReleaseDelay: () => number) {}

	get prioritySpeakerHeld(): boolean {
		return this.prioritySources.size > 0;
	}

	press(action: HoldAction, sourceId: string): boolean {
		switch (action) {
			case 'voice_push_to_talk':
			case 'voice_push_to_talk_priority': {
				if (this.pttSources.has(sourceId)) return false;
				const wasEmpty = this.pttSources.size === 0;
				this.pttSources.add(sourceId);
				if (action === 'voice_push_to_talk_priority') this.prioritySources.add(sourceId);
				this.clearReleaseTimer();
				return wasEmpty;
			}
			case 'voice_push_to_mute':
				return this.addSource(this.ptmSources, sourceId);
		}
	}

	release(action: HoldAction, sourceId: string, onReleased?: () => void): void {
		switch (action) {
			case 'voice_push_to_talk':
			case 'voice_push_to_talk_priority': {
				if (!this.pttSources.delete(sourceId)) {
					// Release of a press this page lifetime never
					// saw (PTT held across renderer reload): with
					// no tracked source held, the release is proof
					// the key is up and must close the gate, not
					// be discarded leaving it open fixed. A tracked
					// source still held keeps the gate open.
					if (this.pttSources.size === 0) {
						this.prioritySources.delete(sourceId);
						this.clearReleaseTimer();
						this.releaseTimer = setTimeout(() => {
							this.releaseTimer = null;
							onReleased?.();
						}, this.getReleaseDelay());
					}
					return;
				}
				this.prioritySources.delete(sourceId);
				if (this.pttSources.size > 0) return;
				this.clearReleaseTimer();
				this.releaseTimer = setTimeout(() => {
					this.releaseTimer = null;
					onReleased?.();
				}, this.getReleaseDelay());
				return;
			}
			case 'voice_push_to_mute':
				// Same reload rule as PTT: an unseen press's
				// release with nothing tracked held still lands.
				if (this.removeSource(this.ptmSources, sourceId) || this.ptmSources.size === 0) {
					onReleased?.();
				}
				return;
		}
	}

	resetPushToTalk(): void {
		this.pttSources.clear();
		this.prioritySources.clear();
		this.clearReleaseTimer();
	}

	resetPushToMute(): void {
		this.ptmSources.clear();
	}

	private addSource(sources: Set<string>, sourceId: string): boolean {
		if (sources.has(sourceId)) return false;
		sources.add(sourceId);
		return sources.size === 1;
	}

	private removeSource(sources: Set<string>, sourceId: string): boolean {
		if (!sources.delete(sourceId)) return false;
		return sources.size === 0;
	}

	private clearReleaseTimer(): void {
		if (this.releaseTimer === null) return;
		clearTimeout(this.releaseTimer);
		this.releaseTimer = null;
	}
}
