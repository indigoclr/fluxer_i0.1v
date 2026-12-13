// SPDX-License-Identifier: AGPL-3.0-or-later

import {Logger} from '@app/features/platform/utils/AppLogger';
import {getClientInfo} from '@app/features/platform/utils/ClientInfo';
import {initializeStore} from '@app/features/platform/utils/StoreInitialization';
import {isElectron} from '@app/features/ui/utils/NativeUtils';
import {makeAutoObservable, runInAction} from 'mobx';

const logger = new Logger('Updater');

export interface UpdateInfo {
	native: {available: boolean; version: string | null};
	web: {available: boolean; version: string | null};
}

const NO_UPDATE: UpdateInfo = {
	native: {available: false, version: null},
	web: {available: false, version: null},
};

/**
 * Official update mechanism removed (2026-12-14).
 *
 * This store is intentionally inert: it never checks for updates (no
 * native updater IPC, no /version.json fetch, no background/focus/online
 * polling, no update modals) and never applies one. It only retains the
 * installed desktop version/channel for display. Portable updates are
 * manual ZIP replacement with data/ preserved. The public shape is kept
 * so existing callers (updater icon, versioning, settings) compile and
 * simply observe "no update available" forever.
 */
class Updater {
	currentVersion: string | null = null;
	channel: string | null = null;
	private isNative: boolean;

	constructor() {
		makeAutoObservable(this, {}, {autoBind: true});
		this.isNative = isElectron();
		initializeStore(this, () => this.bootstrap());
	}

	get updateInfo(): UpdateInfo {
		return NO_UPDATE;
	}

	get lastCheckedAt(): number | null {
		return null;
	}

	get nativeUnsupported(): {
		reason: 'platform' | 'unpackaged' | 'managed-package';
		downloadUrl: string | null;
	} | null {
		return null;
	}

	get nativeManualDownloadUrl(): string | null {
		return null;
	}

	get nativeManualDownloadSha256(): string | null {
		return null;
	}

	get desktopUpdateInProgress(): boolean {
		return false;
	}

	get desktopUpdateAvailable(): boolean {
		return false;
	}

	get desktopUpdateReplacesShell(): boolean {
		return false;
	}

	get hasUpdate(): boolean {
		return false;
	}

	get hasManualNativeDownload(): boolean {
		return false;
	}

	get nativeManualUpdateAvailable(): boolean {
		return false;
	}

	get nativeManualUpdateIndicated(): boolean {
		return false;
	}

	get isChecking(): boolean {
		return false;
	}

	get displayVersion(): string | null {
		return this.currentVersion;
	}

	private async bootstrap(): Promise<void> {
		if (!this.isNative) return;
		try {
			const info = await getClientInfo();
			runInAction(() => {
				this.currentVersion = info.desktopVersion ?? null;
				this.channel = info.desktopChannel ?? null;
			});
		} catch (error) {
			logger.warn('Failed to read desktop version info', error);
		}
	}

	/** No-op: update checks were removed; kept for caller compatibility. */
	async checkForUpdates(_force = false, _userInitiated = false): Promise<void> {}

	/** No-op: there is no in-app update to apply. */
	async applyUpdate(): Promise<void> {}

	dispose(): void {}
}

export default new Updater();
