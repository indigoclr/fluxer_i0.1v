// SPDX-License-Identifier: AGPL-3.0-or-later
import {describe, expect, it, vi} from 'vitest';

vi.mock('@app/features/favorites/state/FavoritesRollout', () => ({
	default: {enabled: false},
}));
vi.mock('@app/features/ui/utils/AppProtocol', () => ({
	APP_PROTOCOL_PREFIX: 'fluxer://',
}));
vi.mock(
	'@app/features/user/components/modals/tabs/advanced_settings_tab/AdvancedSettingsCategories',
	() => ({
		isAdvancedSettingsCategorySectionId: (sectionId: string) =>
			sectionId.startsWith('advanced-settings-'),
	}),
);
vi.mock('@app/features/user/components/settings_utils/SettingsNavigationGroups', () => ({
	ACCOUNT_SETTINGS_TAB: 'account',
	getAccountSectionForLegacySection: () => null,
	getAccountSectionForNestedTab: () => null,
	isAccountNestedSettingsTab: () => false,
}));
vi.mock('@app/features/user/components/settings_utils/SettingsSectionRegistry', () => ({
	getAllSectionDefinitions: () => [{id: 'developer-mode', tabType: 'client_developer_settings'}],
	isSectionIdValid: (sectionId: string, tabType?: string) =>
		sectionId === 'developer-mode' && tabType === 'client_developer_settings',
}));

import {
	buildUserSettingsDeepLink,
	getUserSettingsSectionDeepLinkTarget,
	parseUserSettingsDeepLinkPath,
} from './UserSettingsDeepLinks';

describe('client_developer_settings deep link', () => {
	it('lands in Advanced settings developer category, not a missing tab', () => {
		expect(parseUserSettingsDeepLinkPath('/settings/user?tab=client_developer_settings')).toEqual({
			tab: 'advanced_settings',
			section: 'advanced-settings-developer',
		});
		expect(
			parseUserSettingsDeepLinkPath('/settings/user?tab=client_developer_settings&section=developer-mode'),
		).toEqual({tab: 'advanced_settings', section: 'advanced-settings-developer'});
	});

	it('builds and resolves section targets to the same landing', () => {
		expect(buildUserSettingsDeepLink('client_developer_settings')).toContain(
			'tab=advanced_settings&section=advanced-settings-developer',
		);
		expect(getUserSettingsSectionDeepLinkTarget('developer-mode')).toEqual({
			tab: 'advanced_settings',
			section: 'advanced-settings-developer',
		});
		expect(getUserSettingsSectionDeepLinkTarget('developer-mode', 'client_developer_settings')).toEqual({
			tab: 'advanced_settings',
			section: 'advanced-settings-developer',
		});
	});
});
