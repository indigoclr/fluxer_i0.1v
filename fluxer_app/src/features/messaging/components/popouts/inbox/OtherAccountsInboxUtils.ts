// SPDX-License-Identifier: AGPL-3.0-or-later

import AccountEngine from '@app/features/account_engine/state/AccountEngine';
import {
	ACCOUNT_DETAILS_UNAVAILABLE_DESCRIPTOR,
	getAccountDisplayLabels,
	resolveAccountInstanceKey,
} from '@app/features/auth/AccountDisplayUtils';
import {getAccountKey} from '@app/features/auth/state/AccountStorageKey';
import {switchToSavedAccount} from '@app/features/auth/utils/AccountSwitcherModalUtils';
import * as RouterUtils from '@app/features/navigation/utils/RouterUtils';
import type {Account} from '@app/features/platform/state/AuthSession';
import {formatNameForStreamerMode, getDisplayName} from '@app/features/user/utils/NicknameUtils';
import type {
	AccountEngineChannelActivity,
	AccountEngineUser,
} from '@fluxer/desktop_ipc/src/AccountEngineContract';
import type {I18n} from '@lingui/core';
import {msg} from '@lingui/core/macro';

const UNNAMED_CHANNEL_DESCRIPTOR = msg({
	message: 'Unnamed channel',
	comment: 'Fallback name for a channel on another account when its name is not known yet.',
});

export function accountsSpanSeveralInstances(accounts: ReadonlyArray<Account>): boolean {
	const instanceKeys = new Set<string>();
	for (const account of accounts) {
		const instanceKey = resolveAccountInstanceKey(account);
		if (instanceKey != null) instanceKeys.add(instanceKey);
		if (instanceKeys.size > 1) return true;
	}
	return false;
}

export function otherAccountDisplayName(account: Account, i18n: I18n): string {
	const labels = getAccountDisplayLabels(account);
	if (labels.available) return labels.displayLabel;
	const user = AccountEngine.getSummary(getAccountKey(account))?.user ?? null;
	if (user != null) return getDisplayName(user);
	return i18n._(ACCOUNT_DETAILS_UNAVAILABLE_DESCRIPTOR);
}

function userName(user: AccountEngineUser): string {
	return formatNameForStreamerMode(
		user.globalName != null && user.globalName.length > 0 ? user.globalName : user.username,
	);
}

export function accountChannelTitle(channel: AccountEngineChannelActivity, i18n: I18n): string {
	if (channel.name != null && channel.name.length > 0) return channel.name;
	if (channel.recipients.length > 0) return channel.recipients.map(userName).join(', ');
	return i18n._(UNNAMED_CHANNEL_DESCRIPTOR);
}

export async function switchToOtherAccount(accountKey: string, redirectAfterSwitch?: string): Promise<void> {
	await switchToSavedAccount({
		accountKey,
		redirectAfterSwitch,
		onSelectCurrent: redirectAfterSwitch === undefined ? null : () => RouterUtils.transitionTo(redirectAfterSwitch),
	});
}
