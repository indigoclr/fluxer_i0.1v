// SPDX-License-Identifier: AGPL-3.0-or-later

import {makeAutoObservable} from 'mobx';

// Runtime state for the custom voice-input graph only. There is no
// selectable processing backend: browser processing stays off and the
// user-configured custom/studio chain owns any further processing.
class VoiceInputRuntime {
	voiceInputGraphUnavailable = false;
	captureSettings: MediaTrackSettings | null = null;
	private runtimeOwner: object | null = null;
	private listeners = new Set<() => void>();

	constructor() {
		makeAutoObservable<this, 'listeners' | 'notifyListeners' | 'runtimeOwner'>(
			this,
			{listeners: false, notifyListeners: false, runtimeOwner: false},
			{autoBind: true},
		);
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	private notifyListeners(): void {
		for (const listener of [...this.listeners]) {
			listener();
		}
	}

	setVoiceInputRuntime(owner: object, captureSettings: MediaTrackSettings): void {
		this.runtimeOwner = owner;
		this.captureSettings = captureSettings;
	}

	clearVoiceInputRuntime(owner: object): void {
		if (this.runtimeOwner !== owner) return;
		this.runtimeOwner = null;
		this.captureSettings = null;
	}

	setVoiceInputGraphUnavailable(unavailable: boolean): void {
		if (this.voiceInputGraphUnavailable === unavailable) return;
		this.voiceInputGraphUnavailable = unavailable;
		this.notifyListeners();
	}
}

const voiceInputRuntime = new VoiceInputRuntime();

export function readVoiceInputDiagnostics() {
	const capture = voiceInputRuntime.captureSettings;
	return {
		// Readback of the actual capture setting; AEC is never requested.
		echoCancellation: capture?.echoCancellation === undefined ? false : Boolean(capture.echoCancellation),
		browserNoiseSuppression: capture?.noiseSuppression ?? false,
		// Automatic gain control is removed and never requested; the field
		// stays for the stats diagnostics shape, always false.
		autoGainControl: false,
		voiceInputGraphUnavailable: voiceInputRuntime.voiceInputGraphUnavailable,
		processingMode: 'custom' as const,
	};
}

export default voiceInputRuntime;
