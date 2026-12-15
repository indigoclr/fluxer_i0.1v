// SPDX-License-Identifier: AGPL-3.0-or-later

import {SettingsSection} from '@app/features/app/components/dialogs/shared/SettingsSection';
import {SettingsTabContainer} from '@app/features/app/components/dialogs/shared/SettingsTabLayout';
import RuntimeConfig from '@app/features/app/state/RuntimeConfig';
import {MacPermissionsSettingsRow} from '@app/features/permissions/system/components/MacPermissionsSettingsRow';
import {
	getAutostartStatus,
	getCachedAutostartStatus,
	getCachedPortableStatus,
	refreshPortableStatus,
	setAutostartEnabled,
} from '@app/features/platform/utils/Autostart';
import {Switch} from '@app/features/ui/components/form/FormSwitch';
import {
	getCachedDesktopWindowBehaviorSettings,
	getDesktopWindowBehaviorSettings,
	setDesktopWindowBehaviorSettings,
} from '@app/features/ui/utils/DesktopWindowBehaviorUtils';
import {getNativePlatformSync, isDesktop, isNativeLinux, isNativeMacOS, isNativeWindows} from '@app/features/ui/utils/NativeUtils';
import {ClearHttpCacheControl} from '@app/features/user/components/modals/tabs/advanced_settings_tab/AdvancedDesktopControls';
import {LAUNCH_AT_LOGIN_DESCRIPTOR as LAUNCH_PRODUCT_AT_LOGIN_DESCRIPTOR} from '@app/features/user/utils/UserMessageDescriptors';
import type {DesktopWindowBehaviorSettings} from '@app/types/electron.d';
import {msg} from '@lingui/core/macro';
import {Trans, useLingui} from '@lingui/react/macro';
import {observer} from 'mobx-react-lite';
import type React from 'react';
import {useLayoutEffect, useState} from 'react';

// Portable build (2026-12-14): no system-tray residence. The tray icon,
// minimize-to-tray, close-to-tray and start-minimized (start-in-tray)
// settings were removed; closing the window always quits the app.

const USE_DARK_TASKBAR_BADGE_DESCRIPTOR = msg({
	message: 'Use dark taskbar badge',
	comment:
		'Desktop setting toggle label on Windows. Switches the unread badge drawn over the taskbar button from red to dark gray.',
});

const USE_DARK_TASKBAR_BADGE_DESCRIPTION_DESCRIPTOR = msg({
	message: 'Draw the unread badge on the {productName} taskbar button in dark gray instead of red.',
	comment: 'Desktop setting description under the dark taskbar badge toggle on Windows.',
});

const SHOW_UNREAD_LAUNCHER_BADGE_DESCRIPTOR = msg({
	message: 'Badge the app icon for unread messages',
	comment:
		'Desktop setting toggle label on Linux. Controls whether unread messages without mentions put a badge on the app icon in the taskbar or dock.',
});

const SHOW_UNREAD_LAUNCHER_BADGE_DESCRIPTION_DESCRIPTOR = msg({
	message:
		'Linux taskbars can only show a number, so unread messages without mentions show as 1. Mentions always show their count.',
	comment: 'Desktop setting description under the Linux unread app icon badge toggle.',
});

const DesktopSettingsTab: React.FC = observer(() => {
	const {i18n} = useLingui();
	const cachedAutostart = getCachedAutostartStatus();
	const cachedWindowBehavior = getCachedDesktopWindowBehaviorSettings();
	const [autostartEnabled, setAutostartEnabledState] = useState(cachedAutostart ?? false);
	// Portable build: autostart does not work, so the toggle is
	// shown only once the build is known to be non-portable.
	const [portable, setPortable] = useState<boolean | null>(getCachedPortableStatus());
	const [autostartBusy, setAutostartBusy] = useState(cachedAutostart === null);
	const [desktopWindowBehavior, setDesktopWindowBehaviorState] = useState<DesktopWindowBehaviorSettings | null>(
		cachedWindowBehavior,
	);
	const [desktopWindowBehaviorBusy, setDesktopWindowBehaviorBusy] = useState(cachedWindowBehavior === null);
	const platform = getNativePlatformSync();
	const isMac = isNativeMacOS(platform);
	const isLinux = isNativeLinux(platform);
	const isWindows = isNativeWindows(platform);
	useLayoutEffect(() => {
		let mounted = true;
		const initDesktopSettings = async () => {
			if (!isDesktop()) {
				if (mounted) {
					setAutostartBusy(false);
					setDesktopWindowBehaviorBusy(false);
				}
				return;
			}
			void refreshPortableStatus().then((value) => {
				if (mounted) setPortable(value);
			});
			const needsAutostart = getCachedAutostartStatus() === null;
			const needsWindowBehavior = getCachedDesktopWindowBehaviorSettings() === null;
			if (!needsAutostart && !needsWindowBehavior) return;
			const [enabled, windowBehavior] = await Promise.all([
				needsAutostart ? getAutostartStatus() : Promise.resolve(getCachedAutostartStatus()),
				needsWindowBehavior
					? getDesktopWindowBehaviorSettings()
					: Promise.resolve(getCachedDesktopWindowBehaviorSettings()),
			]);
			if (!mounted) return;
			if (enabled !== null) {
				setAutostartEnabledState(enabled);
			}
			if (windowBehavior !== null) {
				setDesktopWindowBehaviorState(windowBehavior);
			}
			setAutostartBusy(false);
			setDesktopWindowBehaviorBusy(false);
		};
		void initDesktopSettings();
		return () => {
			mounted = false;
		};
	}, []);
	const handleAutostartChange = async (value: boolean) => {
		setAutostartBusy(true);
		const nextState = await setAutostartEnabled(value);
		if (nextState !== null) {
			setAutostartEnabledState(nextState);
		}
		setAutostartBusy(false);
	};
	const handleDesktopWindowBehaviorChange = async (settings: Partial<DesktopWindowBehaviorSettings>) => {
		setDesktopWindowBehaviorBusy(true);
		const nextSettings = await setDesktopWindowBehaviorSettings(settings);
		if (nextSettings !== null) {
			setDesktopWindowBehaviorState(nextSettings);
		}
		setDesktopWindowBehaviorBusy(false);
	};
	return (
		<SettingsTabContainer data-flx="user.desktop-settings-tab.settings-tab-container">
			<SettingsSection
				id="desktop-window"
				title={<Trans>Desktop window</Trans>}
				data-flx="user.desktop-settings-tab.settings-tab-section"
			>
				{isDesktop() && portable === false && (
					<Switch
						label={i18n._(LAUNCH_PRODUCT_AT_LOGIN_DESCRIPTOR, {productName: RuntimeConfig.productName})}
						value={autostartEnabled}
						disabled={autostartBusy}
						onChange={handleAutostartChange}
						data-flx="user.desktop-settings-tab.switch.autostart-change"
					/>
				)}
				{isDesktop() && desktopWindowBehavior && (
					<>
						<Switch
							label={<Trans>Remember window size and position</Trans>}
							value={desktopWindowBehavior.rememberWindowState}
							disabled={desktopWindowBehaviorBusy}
							onChange={(value) => handleDesktopWindowBehaviorChange({rememberWindowState: value})}
							data-flx="user.desktop-settings-tab.switch.desktop-window-behavior-change"
						/>
						{isLinux && desktopWindowBehavior.unreadLauncherBadge !== undefined && (
							<Switch
								label={i18n._(SHOW_UNREAD_LAUNCHER_BADGE_DESCRIPTOR)}
								description={i18n._(SHOW_UNREAD_LAUNCHER_BADGE_DESCRIPTION_DESCRIPTOR)}
								value={desktopWindowBehavior.unreadLauncherBadge}
								disabled={desktopWindowBehaviorBusy}
								onChange={(value) => handleDesktopWindowBehaviorChange({unreadLauncherBadge: value})}
								data-flx="user.desktop-settings-tab.switch.unread-launcher-badge-change"
							/>
						)}
						{isWindows && desktopWindowBehavior.darkTaskbarBadge !== undefined && (
							<Switch
								label={i18n._(USE_DARK_TASKBAR_BADGE_DESCRIPTOR)}
								description={i18n._(USE_DARK_TASKBAR_BADGE_DESCRIPTION_DESCRIPTOR, {
									productName: RuntimeConfig.productName,
								})}
								value={desktopWindowBehavior.darkTaskbarBadge}
								disabled={desktopWindowBehaviorBusy}
								onChange={(value) => handleDesktopWindowBehaviorChange({darkTaskbarBadge: value})}
								data-flx="user.desktop-settings-tab.switch.dark-taskbar-badge-change"
							/>
						)}
					</>
				)}
				{isDesktop() && (
					<div data-flx="user.desktop-settings-tab.cache-row">
						<div>
							<Trans>Clear cached images and emoji</Trans>
						</div>
						<div>
							<Trans>Delete re-downloadable cached images and emoji. Sign-in and settings are kept.</Trans>
						</div>
						<ClearHttpCacheControl data-flx="user.desktop-settings-tab.clear-http-cache-control" />
					</div>
				)}
			</SettingsSection>
			{isMac && (
				<SettingsSection
					id="macos-permissions"
					title={<Trans>macOS permissions</Trans>}
					data-flx="user.desktop-settings-tab.macos-permissions-section"
				>
					<MacPermissionsSettingsRow data-flx="user.desktop-settings-tab.macos-permissions-row" />
				</SettingsSection>
			)}
		</SettingsTabContainer>
	);
});

export default DesktopSettingsTab;
