// SPDX-License-Identifier: AGPL-3.0-or-later

import {openAccountSwitcherModal} from '@app/features/auth/commands/AccountSwitcherModalCommands';
import {switchToSavedAccount} from '@app/features/auth/utils/AccountSwitcherModalUtils';
import StreamerMode from '@app/features/streamer_mode/state/StreamerMode';
import {getElectronAPI, isDesktop} from '@app/features/ui/utils/NativeUtils';
import {reaction} from 'mobx';

/**
 * Renderer side of the desktop account menu (macOS dock menu +
 * jump-list account switcher). The portable build has no system
 * tray, so this bridge only reports the streamer's
 * hide-personal-information flag (it labels the account items)
 * and handles switch-account / open-account-switcher actions.
 */
export function initializeDesktopAccountMenuBridge(): (() => void) | null {
	if (!isDesktop()) return null;
	const electronApi = getElectronAPI();
	if (!electronApi?.setAccountMenuRuntimeState || !electronApi.onAccountMenuAction) return null;
	const pushState = () => {
		electronApi.setAccountMenuRuntimeState?.({
			hidePersonalInformation: StreamerMode.shouldHidePersonalInformation,
		});
	};
	const disposeReaction = reaction(
		() => StreamerMode.shouldHidePersonalInformation,
		pushState,
		{fireImmediately: true, name: 'DesktopAccountMenuBridge-state'},
	);
	const disposeAction = electronApi.onAccountMenuAction((payload) => {
		switch (payload.action) {
			case 'switch-account': {
				void switchToSavedAccount({accountKey: payload.accountKey});
				break;
			}
			case 'open-account-switcher': {
				openAccountSwitcherModal();
				break;
			}
		}
	});
	return () => {
		disposeReaction();
		disposeAction?.();
	};
}
