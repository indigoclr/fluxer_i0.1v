// SPDX-License-Identifier: AGPL-3.0-or-later

import {AppStorageKey} from '@app/features/platform/state/AppStorageKeys';
import {makePersistent} from '@app/features/platform/utils/MobXPersistence';
import {initializeStore} from '@app/features/platform/utils/StoreInitialization';
import {makeAutoObservable} from 'mobx';

class WindowsFontState {
	useFluxerSans = false;

	constructor() {
		makeAutoObservable(this, {}, {autoBind: true});
		initializeStore(this, () => this.initPersistence());
	}

	private async initPersistence(): Promise<void> {
		await makePersistent(this, AppStorageKey.WINDOWS_FONT, ['useFluxerSans'], {
			syncAcrossTabs: true,
		});
	}

	setUseFluxerSans(value: boolean): void {
		this.useFluxerSans = value;
	}
}

export default new WindowsFontState();
