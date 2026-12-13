// SPDX-License-Identifier: AGPL-3.0-or-later

import {initializeStore} from '@app/features/platform/utils/StoreInitialization';
import {makeSyncedField} from '@app/features/user/state/SyncedField';
import {DismissedUpsellsSchema} from '@fluxer/schema/src/gen/fluxer/user/preferences/v1/preferences_pb';
import {makeAutoObservable} from 'mobx';

// Retained only for the favorites-intro flag, which shares the dismissedUpsells
// synced preference. The picker premium upsell dismissal was removed with the
// Plutonium upsell UI.
class DismissedUpsell {
	favoritesIntroSeen = false;

	constructor() {
		makeAutoObservable(this, {}, {autoBind: true});
		initializeStore(this, () => this.initPersistence());
	}

	private async initPersistence(): Promise<void> {
		await makeSyncedField(this, {
			field: 'dismissedUpsells',
			schema: DismissedUpsellsSchema,
			persist: ['favoritesIntroSeen'],
			toMessage: (s) => ({pickerPremium: false, favoritesIntro: s.favoritesIntroSeen}),
			applyMessage: (s, m) => {
				s.favoritesIntroSeen = m.favoritesIntro;
			},
		});
	}

	markFavoritesIntroSeen(): void {
		this.favoritesIntroSeen = true;
	}
}

export default new DismissedUpsell();
