// SPDX-License-Identifier: AGPL-3.0-or-later

import {ClientInfo} from '@app/features/app/components/dialogs/components/ClientInfo';
import {
	dispatchSettingsSectionOpen,
	settingsPendingSectionReachOwner,
	findReachableSettingsSectionElement,
	isSettingsSectionInScrollView,
	type SettingsSectionReachGate,
	SETTINGS_SECTION_REACH_DEADLINE_MS,
	SETTINGS_SECTION_REACH_INTERVAL_MS,
	settingsSectionReachDeadlinePassed,
	settingsSectionReachFailureText,
} from '@app/features/app/components/dialogs/components/SettingsSectionReach';
import {LogoutModal} from '@app/features/app/components/dialogs/components/LogoutModal';
import styles from '@app/features/app/components/dialogs/components/MobileSettingsView.module.css';
import {
	MobileHeader,
	MobileHeaderWithBanner,
	MobileSettingsDangerItem,
} from '@app/features/app/components/dialogs/shared/MobileSettingsComponents';
import {SettingsCurrentTabProvider} from '@app/features/app/components/dialogs/shared/SettingsCurrentTabContext';
import {settingsModalStyles} from '@app/features/app/components/dialogs/shared/SettingsModalLayout';
import {SETTINGS_FADE_VARIANTS} from '@app/features/app/components/dialogs/shared/SettingsTransitions';
import {LongPressable} from '@app/features/app/components/LongPressable';
import {usePressable} from '@app/features/app/hooks/usePressable';
import {
	OPENS_IN_BROWSER_DESCRIPTOR,
	SETTINGS_DESCRIPTOR,
	SIGN_OUT_DESCRIPTOR,
} from '@app/features/i18n/utils/CommonMessageDescriptors';
import {isKeyboardActivationKey} from '@app/features/input/utils/KeyboardUtils';
import {activateLatestServiceWorker} from '@app/features/platform/types/Versioning';
import {Logger} from '@app/features/platform/utils/AppLogger';
import * as ModalCommands from '@app/features/ui/commands/ModalCommands';
import {modal} from '@app/features/ui/commands/ModalCommands';
import * as TextCopyCommands from '@app/features/ui/commands/TextCopyCommands';
import {NotificationDot} from '@app/features/ui/components/NotificationDot';
import {Scroller, type ScrollerHandle} from '@app/features/ui/components/Scroller';
import {Spinner} from '@app/features/ui/components/Spinner';
import {StatusAwareAvatar} from '@app/features/ui/components/StatusAwareAvatar';
import {ArrowLeftIcon} from '@app/features/ui/icons/DirectionalIcons';
import {useToastAnchor} from '@app/features/ui/toast/ToastAnchor';
import ApplicationsTabState from '@app/features/user/components/modals/tabs/applications_tab/ApplicationsTabState';
import userSettingsStyles from '@app/features/user/components/modals/UserSettingsModal.module.css';
import {getSettingsTabComponent} from '@app/features/user/components/settings_utils/DesktopSettingsTabs';
import type {SettingsTab} from '@app/features/user/components/settings_utils/SettingsConstants';
import {
	getCategoryLabel,
	getUserSettingsTabLabel,
	PRIVACY_REVIEW_NEEDED_DESCRIPTOR,
} from '@app/features/user/components/settings_utils/SettingsConstants';
import {isSettingsItemNew} from '@app/features/user/components/settings_utils/SettingsMetadata';
import {
	PRIMARY_SETTINGS_NAV_HIDDEN_TAB_TYPES,
	PROFILE_SETTINGS_TAB,
} from '@app/features/user/components/settings_utils/SettingsNavigationGroups';
import {getAdvancedSettingItems} from '@app/features/user/components/settings_utils/SettingsSearchIndex';
import type {UserSettingsTabType} from '@app/features/user/components/settings_utils/SettingsSectionRegistry';
import {SettingsStatusBadge} from '@app/features/user/components/settings_utils/SettingsStatusBadge';
import {buildUserSettingsDeepLink} from '@app/features/user/components/settings_utils/UserSettingsDeepLinks';
import type {MobileNavigationState} from '@app/features/user/hooks/useMobileNavigation';
import {useSettingsContentKey} from '@app/features/user/hooks/useSettingsContentKey';
import {useUnsavedChangesFlash} from '@app/features/user/hooks/useUnsavedChangesFlash';
import UserSettings from '@app/features/user/state/UserSettings';
import Users from '@app/features/user/state/Users';
import {msg} from '@lingui/core/macro';
import {useLingui} from '@lingui/react/macro';
import {
	ArrowClockwiseIcon,
	ArrowSquareOutIcon,
	type IconWeight,
	SignOutIcon,
} from '@phosphor-icons/react';
import {clsx} from 'clsx';
import {AnimatePresence, motion} from 'framer-motion';
import {observer} from 'mobx-react-lite';
import React, {type UIEvent, useCallback, useEffect, useMemo, useRef, useState} from 'react';

const UPDATE_SERVICE_WORKER_DESCRIPTOR = msg({
	message: 'Update service worker',
	comment: 'Short label in the settings dialog mobile settings view.',
});
const DEBUG_DESCRIPTOR = msg({
	message: 'Debug',
	comment: 'Short label in the settings dialog mobile settings view.',
});
const APPLICATION_DETAILS_DESCRIPTOR = msg({
	message: 'Application details',
	comment: 'Settings content title shown while a developer application detail page is loading.',
});
const logger = new Logger('MobileSettingsView');
const LONG_PRESS_CLICK_SUPPRESS_MS = 750;

type SettingsPageLongPressEvent = React.PointerEvent<HTMLElement> | React.TouchEvent<HTMLElement>;

function useSettingsPageDeepLinkLongPress(tabType: UserSettingsTabType): {
	handleLongPressCopy: (event: SettingsPageLongPressEvent) => void;
	consumeSuppressedClick: (event: React.MouseEvent<HTMLElement>) => boolean;
} {
	const {i18n} = useLingui();
	const suppressNextClickRef = useRef(false);
	const suppressClickTimeoutRef = useRef<NodeJS.Timeout | null>(null);
	const clearSuppressedClick = useCallback(() => {
		suppressNextClickRef.current = false;
		if (suppressClickTimeoutRef.current) {
			clearTimeout(suppressClickTimeoutRef.current);
			suppressClickTimeoutRef.current = null;
		}
	}, []);
	const suppressNextClick = useCallback(() => {
		suppressNextClickRef.current = true;
		if (suppressClickTimeoutRef.current) {
			clearTimeout(suppressClickTimeoutRef.current);
		}
		suppressClickTimeoutRef.current = setTimeout(() => {
			suppressNextClickRef.current = false;
			suppressClickTimeoutRef.current = null;
		}, LONG_PRESS_CLICK_SUPPRESS_MS);
	}, []);
	useEffect(() => clearSuppressedClick, [clearSuppressedClick]);
	const handleLongPressCopy = useCallback(
		(event: SettingsPageLongPressEvent) => {
			event.preventDefault();
			event.stopPropagation();
			suppressNextClick();
			void TextCopyCommands.copy(i18n, buildUserSettingsDeepLink(tabType));
		},
		[i18n, suppressNextClick, tabType],
	);
	const consumeSuppressedClick = useCallback(
		(event: React.MouseEvent<HTMLElement>) => {
			if (!suppressNextClickRef.current) return false;
			event.preventDefault();
			event.stopPropagation();
			clearSuppressedClick();
			return true;
		},
		[clearSuppressedClick],
	);
	return {handleLongPressCopy, consumeSuppressedClick};
}

interface MobileSettingsViewProps {
	groupedSettingsTabs: Record<string, Array<SettingsTab>>;
	currentTab: SettingsTab | undefined;
	mobileNav: MobileNavigationState;
	onBack: () => void;
	onTabSelect: (tab: string, title: string) => void;
	initialGuildId?: string;
	initialSubtab?: string;
	pendingSection?: string | null;
	onPendingSectionConsumed?: () => void;
}

interface PressableSettingsItemProps {
	tab: SettingsTab;
	onSelect: () => void;
	badge?: React.ReactNode;
	attention?: string;
}

const PressableSettingsItem: React.FC<PressableSettingsItemProps> = observer(({tab, onSelect, badge, attention}) => {
	const {isPressed, pressableProps} = usePressable();
	const {handleLongPressCopy, consumeSuppressedClick} = useSettingsPageDeepLinkLongPress(tab.type);
	const handleClick = useCallback(
		(event: React.MouseEvent<HTMLElement>) => {
			if (consumeSuppressedClick(event)) return;
			onSelect();
		},
		[consumeSuppressedClick, onSelect],
	);
	const IconComponent = tab.icon;
	return (
		<LongPressable
			className={clsx(styles.settingsItem, isPressed && styles.settingsItemPressed)}
			role="button"
			tabIndex={0}
			onClick={handleClick}
			onLongPress={handleLongPressCopy}
			onKeyDown={(event) => {
				if (!isKeyboardActivationKey(event.key)) return;
				event.preventDefault();
				onSelect();
			}}
			data-flx="app.mobile-settings-view.pressable-settings-item.settings-item.select"
			{...pressableProps}
		>
			<IconComponent
				className={styles.settingsItemIcon}
				weight={tab.iconWeight ?? 'fill'}
				data-flx="app.mobile-settings-view.pressable-settings-item.settings-item-icon"
			/>
			<div
				className={styles.settingsItemContent}
				data-flx="app.mobile-settings-view.pressable-settings-item.settings-item-content"
			>
				<div
					className={styles.settingsItemLabelContainer}
					data-flx="app.mobile-settings-view.pressable-settings-item.settings-item-label-container"
				>
					<span
						className={styles.settingsItemLabel}
						data-flx="app.mobile-settings-view.pressable-settings-item.settings-item-label"
					>
						{tab.label}
					</span>
					{badge}
				</div>
			</div>
			{attention && (
				<NotificationDot label={attention} data-flx="app.mobile-settings-view.pressable-settings-item.attention-dot" />
			)}
			<ArrowLeftIcon
				className={styles.settingsItemArrow}
				data-flx="app.mobile-settings-view.pressable-settings-item.settings-item-arrow"
			/>
		</LongPressable>
	);
});

interface MobileSettingsActionItemProps {
	icon: React.ComponentType<{className?: string; weight?: IconWeight}>;
	label: React.ReactNode;
	onClick: () => void;
	isLoading?: boolean;
	iconWeight?: IconWeight;
	showArrow?: boolean;
	external?: boolean;
}

const MobileSettingsActionItem: React.FC<MobileSettingsActionItemProps> = observer(
	({icon: IconComponent, label, onClick, isLoading = false, iconWeight, showArrow = true, external = false}) => {
		const {i18n} = useLingui();
		const {isPressed, pressableProps} = usePressable();
		return (
			<LongPressable
				className={clsx(styles.settingsItem, isPressed && styles.settingsItemPressed)}
				role="button"
				tabIndex={0}
				onClick={onClick}
				onKeyDown={(event) => {
					if (!isKeyboardActivationKey(event.key)) return;
					event.preventDefault();
					onClick();
				}}
				data-flx="app.mobile-settings-view.mobile-settings-action-item.settings-item.click"
				{...pressableProps}
			>
				<IconComponent
					className={styles.settingsItemIcon}
					weight={iconWeight ?? 'regular'}
					data-flx="app.mobile-settings-view.mobile-settings-action-item.settings-item-icon"
				/>
				<div
					className={styles.settingsItemContent}
					data-flx="app.mobile-settings-view.mobile-settings-action-item.settings-item-content"
				>
					<div
						className={styles.settingsItemLabelContainer}
						data-flx="app.mobile-settings-view.mobile-settings-action-item.settings-item-label-container"
					>
						<span
							className={styles.settingsItemLabel}
							data-flx="app.mobile-settings-view.mobile-settings-action-item.settings-item-label"
						>
							{label}
						</span>
						{external && (
							<span
								className={settingsModalStyles.srOnly}
								data-flx="app.mobile-settings-view.mobile-settings-action-item.external-hint"
							>
								{i18n._(OPENS_IN_BROWSER_DESCRIPTOR)}
							</span>
						)}
						{isLoading && (
							<Spinner
								size="small"
								className={styles.settingsItemSpinner}
								data-flx="app.mobile-settings-view.mobile-settings-action-item.settings-item-spinner"
							/>
						)}
					</div>
				</div>
				{external ? (
					<ArrowSquareOutIcon
						className={styles.settingsItemExternalIcon}
						weight="bold"
						aria-hidden="true"
						data-flx="app.mobile-settings-view.mobile-settings-action-item.settings-item-external-icon"
					/>
				) : (
					showArrow && (
						<ArrowLeftIcon
							className={styles.settingsItemArrow}
							data-flx="app.mobile-settings-view.mobile-settings-action-item.settings-item-arrow"
						/>
					)
				)}
			</LongPressable>
		);
	},
);
const ServiceWorkerUpdateButton = observer(() => {
	const {i18n} = useLingui();
	const [isUpdating, setIsUpdating] = useState(false);
	const handleUpdateServiceWorker = async () => {
		if (isUpdating) return;
		setIsUpdating(true);
		try {
			await activateLatestServiceWorker();
			window.location.reload();
		} catch (error) {
			logger.error('Failed to update service worker:', error);
		} finally {
			setIsUpdating(false);
		}
	};
	return (
		<MobileSettingsActionItem
			icon={ArrowClockwiseIcon}
			iconWeight="bold"
			label={i18n._(UPDATE_SERVICE_WORKER_DESCRIPTOR)}
			onClick={handleUpdateServiceWorker}
			isLoading={isUpdating}
			showArrow={false}
			data-flx="app.mobile-settings-view.service-worker-update-button.mobile-settings-action-item.update-service-worker"
		/>
	);
});
const MOBILE_HIDDEN_TAB_TYPES = new Set<UserSettingsTabType>(['keybinds', ...PRIMARY_SETTINGS_NAV_HIDDEN_TAB_TYPES]);

interface MobileProfileSettingsItemProps {
	onSelect: () => void;
}

const MobileProfileSettingsItem: React.FC<MobileProfileSettingsItemProps> = observer(({onSelect}) => {
	const {isPressed, pressableProps} = usePressable();
	const {handleLongPressCopy, consumeSuppressedClick} = useSettingsPageDeepLinkLongPress(PROFILE_SETTINGS_TAB);
	const handleClick = useCallback(
		(event: React.MouseEvent<HTMLElement>) => {
			if (consumeSuppressedClick(event)) return;
			onSelect();
		},
		[consumeSuppressedClick, onSelect],
	);
	const currentUser = Users.currentUser;
	if (!currentUser) return null;
	return (
		<LongPressable
			className={clsx(styles.settingsItem, isPressed && styles.settingsItemPressed)}
			role="button"
			tabIndex={0}
			onClick={handleClick}
			onLongPress={handleLongPressCopy}
			onKeyDown={(event) => {
				if (!isKeyboardActivationKey(event.key)) return;
				event.preventDefault();
				onSelect();
			}}
			data-flx="app.mobile-settings-view.mobile-profile-settings-item.settings-item.select"
			{...pressableProps}
		>
			<StatusAwareAvatar
				size={32}
				user={currentUser}
				data-flx="app.mobile-settings-view.mobile-profile-settings-item.status-aware-avatar"
			/>
			<div
				className={styles.settingsItemContent}
				data-flx="app.mobile-settings-view.mobile-profile-settings-item.settings-item-content"
			>
				<div
					className={styles.settingsItemLabelContainer}
					data-flx="app.mobile-settings-view.mobile-profile-settings-item.settings-item-label-container"
				>
					<span
						className={styles.settingsItemLabel}
						data-flx="app.mobile-settings-view.mobile-profile-settings-item.settings-item-label"
					>
						{currentUser.displayName}
					</span>
				</div>
			</div>
			<ArrowLeftIcon
				className={styles.settingsItemArrow}
				data-flx="app.mobile-settings-view.mobile-profile-settings-item.settings-item-arrow"
			/>
		</LongPressable>
	);
});
const MobileSettingsList = observer(
	({
		groupedTabs,
		onTabSelect,
		scrollRef,
		onScroll,
	}: {
		groupedTabs: Record<string, Array<SettingsTab>>;
		onTabSelect: (tab: string, title: string) => void;
		scrollRef?: React.Ref<ScrollerHandle>;
		onScroll?: (event: UIEvent<HTMLDivElement>) => void;
	}) => {
		const {i18n} = useLingui();
		const currentUser = Users.currentUser;
		const privacySetupPending = UserSettings.isPrivacySetupPending();
		const advancedSettingsHasNew = useMemo(
			() =>
				getAdvancedSettingItems().some((item) => isSettingsItemNew(item, Date.now(), currentUser?.createdAt ?? null)),
			[currentUser?.createdAt],
		);
		const mobileVisibleTabs = useMemo(() => {
			const visibleTabs: Record<string, Array<SettingsTab>> = {};
			Object.entries(groupedTabs).forEach(([category, tabs]) => {
				const filteredCategoryTabs = tabs.filter((tab) => !MOBILE_HIDDEN_TAB_TYPES.has(tab.type));
				if (filteredCategoryTabs.length > 0) {
					visibleTabs[category] = filteredCategoryTabs;
				}
			});
			return visibleTabs;
		}, [groupedTabs]);
		const handleLogout = useCallback(() => {
			ModalCommands.push(modal(() => <LogoutModal data-flx="app.mobile-settings-view.handle-logout.logout-modal" />));
		}, []);
		const categories = Object.entries(mobileVisibleTabs);
		const lastCategoryIndex = categories.length - 1;
		return (
			<Scroller
				className={styles.scrollerContainer}
				key="mobile-settings-list-scroller"
				ref={scrollRef}
				onScroll={onScroll}
				data-flx="app.mobile-settings-view.mobile-settings-list.scroller-container"
			>
				<div className={styles.profileSection} data-flx="app.mobile-settings-view.mobile-settings-list.profile-section">
					<div className={styles.categoryList} data-flx="app.mobile-settings-view.mobile-settings-list.profile-list">
						<MobileProfileSettingsItem
							onSelect={() => onTabSelect(PROFILE_SETTINGS_TAB, getUserSettingsTabLabel(i18n, PROFILE_SETTINGS_TAB))}
							data-flx="app.mobile-settings-view.mobile-settings-list.mobile-profile-settings-item.profile-tab-select"
						/>
					</div>
				</div>
				{categories.map(([category, tabs], categoryIndex) => (
					<div
						key={category}
						className={styles.categorySection}
						data-category={category}
						data-flx="app.mobile-settings-view.mobile-settings-list.category-section"
					>
						<h2
							className={styles.categoryTitle}
							data-flx="app.mobile-settings-view.mobile-settings-list.category-title"
						>
							{getCategoryLabel(category as SettingsTab['category'])}
						</h2>
						<div className={styles.categoryList} data-flx="app.mobile-settings-view.mobile-settings-list.category-list">
							{tabs.map((tab, index) => {
								const isLastTab = index === tabs.length - 1;
								const isLastCategory = categoryIndex === lastCategoryIndex;
								let badge: React.ReactNode;
								if (tab.type === 'advanced_settings' && advancedSettingsHasNew) {
									badge = (
										<SettingsStatusBadge
											kind="new"
											data-flx="app.mobile-settings-view.mobile-settings-list.settings-status-badge"
										/>
									);
								}
								return (
									<div key={tab.type} data-flx="app.mobile-settings-view.mobile-settings-list.div">
										<PressableSettingsItem
											tab={tab}
											onSelect={() => onTabSelect(tab.type, tab.label)}
											badge={badge}
											attention={
												tab.type === 'privacy_safety' && privacySetupPending
													? i18n._(PRIVACY_REVIEW_NEEDED_DESCRIPTOR)
													: undefined
											}
											data-flx="app.mobile-settings-view.mobile-settings-list.pressable-settings-item.tab-select"
										/>
										{(!isLastTab || isLastCategory) && (
											<div
												className={styles.divider}
												data-flx="app.mobile-settings-view.mobile-settings-list.divider"
											/>
										)}
									</div>
								);
							})}
							{categoryIndex === lastCategoryIndex && (
								<MobileSettingsDangerItem
									icon={SignOutIcon}
									label={i18n._(SIGN_OUT_DESCRIPTOR)}
									onClick={handleLogout}
									data-flx="app.mobile-settings-view.mobile-settings-list.mobile-settings-danger-item.logout"
								/>
							)}
						</div>
					</div>
				))}
				<div
					className={styles.categorySection}
					data-flx="app.mobile-settings-view.mobile-settings-list.category-section--2"
				>
					<h2
						className={styles.categoryTitle}
						data-flx="app.mobile-settings-view.mobile-settings-list.category-title--2"
					>
						{i18n._(DEBUG_DESCRIPTOR)}
					</h2>
					<div
						className={styles.categoryList}
						data-flx="app.mobile-settings-view.mobile-settings-list.category-list--2"
					>
						<ServiceWorkerUpdateButton data-flx="app.mobile-settings-view.mobile-settings-list.service-worker-update-button" />
					</div>
				</div>
				<div
					className={styles.clientInfoContainer}
					data-flx="app.mobile-settings-view.mobile-settings-list.client-info-container"
				>
					<ClientInfo data-flx="app.mobile-settings-view.mobile-settings-list.client-info" />
				</div>
			</Scroller>
		);
	},
);
interface MobileContentWithScrollSpyProps {
	scrollKey: string;
	settingsTabType?: UserSettingsTabType;
	initialGuildId?: string;
	initialSubtab?: string;
	currentTabComponent: React.ComponentType<Record<string, unknown>> | null;
	pendingSection?: string | null;
	/** Wall-clock start of this intent, owned by the parent so
	 * root<->content transitions share one deadline instead
	 * of each surface restarting a fresh 5 s. */
	reachStartedAtMs?: number;
	/** Parent-owned gate + generation for this intent: root
	 * and content are two surfaces of one intent, so their
	 * counters and consume-once claim must not fragment into
	 * per-surface gates that reset on every transition. */
	reachGate?: SettingsSectionReachGate;
	reachGeneration?: number;
	onPendingSectionConsumed?: (section: string) => void;
	onSectionReachFailure?: (message: string | null) => void;
}

const MobileContentWithScrollSpy: React.FC<MobileContentWithScrollSpyProps> = observer(
	({
		scrollKey,
		settingsTabType,
		initialGuildId,
		initialSubtab,
		currentTabComponent,
		pendingSection,
		reachStartedAtMs,
		reachGate,
		reachGeneration,
		onPendingSectionConsumed,
		onSectionReachFailure,
	}) => {
		const onConsumedRef = useRef(onPendingSectionConsumed);
		onConsumedRef.current = onPendingSectionConsumed;
		const onFailureRef = useRef(onSectionReachFailure);
		onFailureRef.current = onSectionReachFailure;
		// No parent gate: fall back to the shared pending
		// owner, never a private gate whose counters/deadline
		// fragment from the desktop/mobile surfaces.
		const gate = reachGate ?? settingsPendingSectionReachOwner();
		useEffect(() => {
			if (!pendingSection) return;
			// Bounded retry with reach proof, same contract as
			// desktop: the section must exist inside the mobile
			// scroll container and a collapsible section must
			// actually expand. Expiry is a visible named
			// failure; consumption is once per generation.
			const generation =
				reachGeneration ??
				settingsPendingSectionReachOwner().beginOrResume(
					pendingSection,
					Date.now(),
					settingsTabType ?? '',
				).generation;
			onFailureRef.current?.(null);
			// Attempts carry across root<->content surfaces:
			// starting at 0 here under-reported the evidence
			// when the deadline fired before the first tick.
			let attempts = gate.attempts?.(generation) ?? 0;
			const finish = (expired: boolean): void => {
				const actuallyExpired =
					expired ||
					(reachStartedAtMs != null &&
						settingsSectionReachDeadlinePassed(reachStartedAtMs, Date.now()));
				const claimed = gate.claim(
					generation,
					actuallyExpired ? 'expired' : 'reached',
					Date.now(),
				);
				// Stop this surface's loop even when another
				// surface claimed the generation.
				window.clearInterval(timer);
				window.clearTimeout(deadlineTimer);
				if (!claimed) {
					// Mirror the settling surface's outcome and
					// consume the stale prop (see desktop).
					const owner = settingsPendingSectionReachOwner();
					const settled = owner.settledIntent(generation);
					if (settled != null && settled.outcome !== 'superseded' && !owner.hasLiveIntent()) {
						if (settled.outcome === 'expired') {
							onFailureRef.current?.(
								settingsSectionReachFailureText(
									pendingSection,
									Math.max(attempts, settled.attempts),
									gate.counters(),
								),
							);
						}
						onConsumedRef.current?.(pendingSection);
					}
					return;
				}
				expired = actuallyExpired;
				if (expired) {
					console.warn(
						`[settings] section navigation deadline expired: ${pendingSection}`,
					);
					onFailureRef.current?.(
						settingsSectionReachFailureText(pendingSection, attempts, gate.counters()),
					);
				}
				onConsumedRef.current?.(pendingSection);
			};
			const tryScroll = (): boolean => {
				if (!gate.isLive(generation)) return true;
				attempts = gate.recordAttempt?.(generation) ?? attempts + 1;
				// Open first (the event reaches every copy), then
				// prove a reachable copy inside the mobile scroll
				// container, scanning past hidden duplicates.
				dispatchSettingsSectionOpen(pendingSection);
				const element = findReachableSettingsSectionElement(
					document,
					pendingSection,
					(candidate) => candidate.closest('[data-settings-scroll-container]') != null,
				);
				if (!element) return false;
				element.scrollIntoView({behavior: 'auto', block: 'start'});
				// Landing proof: heading inside the viewport,
				// not merely expanded somewhere below the fold.
				return isSettingsSectionInScrollView(element);
			};
			const frame = window.requestAnimationFrame(() => {
				if (tryScroll()) finish(false);
			});
			const timer = window.setInterval(() => {
				if (tryScroll()) finish(false);
			}, SETTINGS_SECTION_REACH_INTERVAL_MS);
			// One deadline for the intent, started by the
			// parent when the intent arrived: time spent on the
			// root list counts against it, and the deadline is
			// its own timer rather than a check after a tick.
			const startedAtMs = reachStartedAtMs ?? Date.now();
			const deadlineTimer = window.setTimeout(
				() => finish(!tryScroll()),
				Math.max(0, startedAtMs + SETTINGS_SECTION_REACH_DEADLINE_MS - Date.now()),
			);
			return () => {
				window.cancelAnimationFrame(frame);
				window.clearInterval(timer);
				window.clearTimeout(deadlineTimer);
				// No invalidate here: root<->content transitions
				// unmount this surface while the parent-owned
				// intent is still live. Abandonment is owned by
				// the parent when the pending section clears or
				// is replaced.
			};
		}, [pendingSection, reachStartedAtMs, reachGeneration, gate, settingsTabType]);
		return (
			<Scroller
				className={styles.scrollerFlex}
				key={scrollKey}
				data-settings-scroll-container
				data-flx="app.mobile-settings-view.mobile-content-with-scroll-spy.scroller-flex"
			>
				<div
					className={styles.contentContainer}
					data-flx="app.mobile-settings-view.mobile-content-with-scroll-spy.content-container"
				>
					{currentTabComponent &&
						(settingsTabType ? (
							<SettingsCurrentTabProvider
								value={settingsTabType}
								data-flx="app.mobile-settings-view.mobile-content-with-scroll-spy.settings-current-tab-provider"
							>
								{React.createElement(currentTabComponent, {
									settingsTabType,
									...(initialGuildId ? {initialGuildId} : {}),
									...(initialSubtab ? {initialSubtab} : {}),
								} as Record<string, unknown>)}
							</SettingsCurrentTabProvider>
						) : (
							React.createElement(currentTabComponent, {
								...(initialGuildId ? {initialGuildId} : {}),
								...(initialSubtab ? {initialSubtab} : {}),
							} as Record<string, unknown>)
						))}
				</div>
			</Scroller>
		);
	},
);
export const MobileSettingsView: React.FC<MobileSettingsViewProps> = observer(
	({
		groupedSettingsTabs,
		currentTab,
		mobileNav,
		onBack,
		onTabSelect,
		initialGuildId,
		initialSubtab,
		pendingSection,
		onPendingSectionConsumed,
	}) => {
		const {i18n} = useLingui();
		const currentTabId = mobileNav.currentView?.tab;
		const {showUnsavedBanner, flashBanner, tabData, checkUnsavedChanges} = useUnsavedChangesFlash(currentTabId);
		const {contentKey} = useSettingsContentKey();
		const [initialPendingSection, setInitialPendingSection] = useState<string | null>(() => initialSubtab ?? null);
		useEffect(() => {
			setInitialPendingSection(initialSubtab ?? null);
		}, [initialSubtab]);
		const scrollKey = useMemo(() => {
			if (!currentTabId) {
				return 'user-settings-mobile-root';
			}
			const subtabKey = contentKey ?? initialSubtab ?? 'root';
			return `user-settings-${currentTabId}-${subtabKey}`;
		}, [contentKey, currentTabId, initialSubtab]);
		const pendingScrollSection = pendingSection ?? initialPendingSection;
		const [sectionReachFailure, setSectionReachFailure] = useState<string | null>(null);
		// A newer explicit intent supersedes the initial
		// deep-link section (see desktop): never queue it
		// behind, never silently eat it in the same consume.
		useEffect(() => {
			if (pendingSection && initialPendingSection && pendingSection !== initialPendingSection) {
				setInitialPendingSection(null);
			}
		}, [pendingSection, initialPendingSection]);
		const handlePendingSectionConsumed = useCallback(
			(section: string) => {
				if (pendingSection === section) {
					onPendingSectionConsumed?.();
				}
				if (initialPendingSection === section) {
					setInitialPendingSection(null);
				}
			},
			[initialPendingSection, onPendingSectionConsumed, pendingSection],
		);
		// Intent ownership, here in the parent: root list and
		// content are surfaces of ONE intent sharing one gate,
		// one generation and one 5 s deadline. Each surface
		// used to begin its own gate/clock (and the content
		// surface never even received the parent start time),
		// so flipping root<->content restarted the deadline,
		// fragmented the counters and could consume twice.
		// Shared single owner across desktop/mobile surfaces
		// (see SettingsSectionReach): a private gate/clock here
		// restarted the deadline and reset counters whenever
		// the window crossed the mobile breakpoint.
		const reachOwner = settingsPendingSectionReachOwner();
		const reachIntentRef = useRef<{
			section: string;
			scope: string;
			startedAtMs: number;
			generation: number;
		} | null>(null);
		// Abandonment (pending cleared) settles in an effect
		// below, never during render: a discarded render
		// (concurrent transition) invalidated the shared
		// intent while the committed tree kept the dead
		// generation in reachIntentRef, so the content loop
		// read isLive=false, claimed nothing, consumed
		// nothing and the pending section hung with no named
		// failure.
		if (
			pendingScrollSection != null &&
			(reachIntentRef.current?.section !== pendingScrollSection ||
			// Same section requested in a different tab is a new
			// intent (owner decides fresh vs resume; an unknown
			// root scope resumes and adopts the tab).
				(reachIntentRef.current.scope !== '' &&
					currentTabId != null &&
					reachIntentRef.current.scope !== currentTabId))
		) {
			const intent = reachOwner.beginOrResume(
				pendingScrollSection,
				Date.now(),
				currentTabId ?? '',
			);
			reachIntentRef.current = {
				section: pendingScrollSection,
				scope: intent.scope,
				startedAtMs: intent.startedAtMs,
				generation: intent.generation,
			};
		}
		const reachIntent = pendingScrollSection == null ? null : reachIntentRef.current;
		useEffect(() => {
			if (pendingScrollSection != null || reachIntentRef.current == null) return;
			// Cleared without a terminal claim (manual
			// navigation superseded it): counted, and late
			// surface ticks can no longer claim.
			reachOwner.invalidate(Date.now(), reachIntentRef.current.generation);
			reachIntentRef.current = null;
			// reachOwner is the module-scope shared owner.
			// eslint-disable-next-line react-hooks/exhaustive-deps
		}, [pendingScrollSection]);
		// Manual navigation is the newest intent: supersede a
		// pending section intent and clear a stale failure
		// alert instead of letting the old intent hijack the
		// scroll or expire spuriously on the new surface.
		const supersedePendingSection = useCallback(() => {
			if (pendingScrollSection != null) {
				handlePendingSectionConsumed(pendingScrollSection);
			}
			setSectionReachFailure(null);
		}, [handlePendingSectionConsumed, pendingScrollSection]);
		const handleBack = useCallback(() => {
			if (checkUnsavedChanges()) return;
			supersedePendingSection();
			if (currentTabId === 'applications' && ApplicationsTabState.isDetailView) {
				void ApplicationsTabState.navigateToList();
				return;
			}
			onBack();
		}, [checkUnsavedChanges, currentTabId, onBack, supersedePendingSection]);
		const handleTabSelect = useCallback(
			(tab: string, title: string) => {
				if (checkUnsavedChanges()) return;
				supersedePendingSection();
				onTabSelect(tab, title);
			},
			[checkUnsavedChanges, onTabSelect, supersedePendingSection],
		);
		const showMobileList = mobileNav.isRootView;
		useEffect(() => {
			if (!showMobileList || !pendingScrollSection || reachIntent == null) return;
			const generation = reachIntent.generation;
			setSectionReachFailure(null);
			let attempts = reachOwner.attempts(generation);
			const timer = window.setInterval(() => {
				attempts = reachOwner.recordAttempt(generation);
			}, SETTINGS_SECTION_REACH_INTERVAL_MS);
			const deadlineTimer = window.setTimeout(
				() => {
					window.clearInterval(timer);
					if (!reachOwner.claim(generation, 'expired', Date.now())) {
						// Another surface settled it: mirror the
						// outcome instead of ticking recordAttempt
						// against a dead generation forever.
						const settled = reachOwner.settledIntent(generation);
						if (settled != null && settled.outcome !== 'superseded' && !reachOwner.hasLiveIntent()) {
							if (settled.outcome === 'expired') {
								setSectionReachFailure(
									settingsSectionReachFailureText(
										pendingScrollSection,
										Math.max(attempts, settled.attempts),
										reachOwner.counters(),
									),
								);
							}
							handlePendingSectionConsumed(pendingScrollSection);
						}
						return;
					}
					console.warn(
						`[settings] section navigation deadline expired: ${pendingScrollSection}`,
					);
					setSectionReachFailure(
						settingsSectionReachFailureText(
							pendingScrollSection,
							Math.max(attempts, reachOwner.attempts(generation)),
							reachOwner.counters(),
						),
					);
					handlePendingSectionConsumed(pendingScrollSection);
				},
				Math.max(0, reachIntent.startedAtMs + SETTINGS_SECTION_REACH_DEADLINE_MS - Date.now()),
			);
			return () => {
				window.clearInterval(timer);
				window.clearTimeout(deadlineTimer);
				// Transition to content keeps the intent live;
				// abandonment is parent-owned (above).
			};
			// handlePendingSectionConsumed identity follows the
			// pending values already in deps.
			// eslint-disable-next-line react-hooks/exhaustive-deps
		}, [showMobileList, pendingScrollSection, reachIntent]);
		const showMobileContent = !mobileNav.isRootView;
		const mobileContentTitle =
			currentTabId === 'applications' && ApplicationsTabState.isDetailView
				? (ApplicationsTabState.selectedApplication?.name ?? i18n._(APPLICATION_DETAILS_DESCRIPTOR))
				: currentTab?.label || mobileNav.currentView?.title;
		const mobilePageLinkHref =
			currentTabId && !(currentTabId === 'applications' && ApplicationsTabState.isDetailView)
				? buildUserSettingsDeepLink(currentTabId)
				: null;
		const headerRef = useRef<HTMLDivElement>(null);
		useToastAnchor(headerRef);
		const listScrollPositionRef = useRef(0);
		const listScrollerRef = useRef<ScrollerHandle | null>(null);
		const handleListScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
			listScrollPositionRef.current = event.currentTarget.scrollTop;
		}, []);
		useEffect(() => {
			if (!showMobileList) return;
			const scroller = listScrollerRef.current;
			if (!scroller) return;
			const target = listScrollPositionRef.current;
			if (target === 0) return;
			scroller.scrollTo({to: target, animate: false});
		}, [showMobileList]);
		const currentTabComponent = currentTab ? getSettingsTabComponent(currentTab.type) : null;
		return (
			<div className={userSettingsStyles.mobileWrapper} data-flx="app.mobile-settings-view.div">
				<div
					ref={headerRef}
					className={userSettingsStyles.mobileHeaderContainer}
					data-flx="app.mobile-settings-view.div--2"
				>
					<AnimatePresence
						mode="wait"
						custom={mobileNav.direction}
						data-flx="app.mobile-settings-view.animate-presence"
					>
						{showMobileList && (
							<motion.div
								key="mobile-list-header"
								variants={SETTINGS_FADE_VARIANTS}
								initial="center"
								animate="center"
								exit="exit"
								transition={{duration: 0.08, ease: 'easeInOut'}}
								className={userSettingsStyles.mobileHeaderContent}
								data-flx="app.mobile-settings-view.div--3"
							>
								<MobileHeader
									title={i18n._(SETTINGS_DESCRIPTOR)}
									onBack={handleBack}
									data-flx="app.mobile-settings-view.mobile-header"
								/>
							</motion.div>
						)}
						{showMobileContent && currentTab && (
							<motion.div
								key={`mobile-content-header-${mobileNav.currentView?.tab}`}
								variants={SETTINGS_FADE_VARIANTS}
								initial="enter"
								animate="center"
								exit="exit"
								transition={{duration: 0.08, ease: 'easeInOut'}}
								className={userSettingsStyles.mobileHeaderContent}
								data-flx="app.mobile-settings-view.div--4"
							>
								<MobileHeaderWithBanner
									title={mobileContentTitle || currentTab.label}
									pageLinkHref={mobilePageLinkHref}
									onBack={handleBack}
									showUnsavedBanner={showUnsavedBanner}
									flashBanner={flashBanner}
									tabData={tabData}
									data-flx="app.mobile-settings-view.mobile-header-with-banner"
								/>
							</motion.div>
						)}
					</AnimatePresence>
				</div>
				{sectionReachFailure != null && (
				<p role="alert" data-flx="app.mobile-settings-view.section-reach-failure">
					{sectionReachFailure}
				</p>
			)}
			<div className={userSettingsStyles.mobileContentContainer} data-flx="app.mobile-settings-view.div--5">
					<AnimatePresence
						mode="wait"
						custom={mobileNav.direction}
						data-flx="app.mobile-settings-view.animate-presence--2"
					>
						{showMobileList && (
							<motion.div
								key="mobile-list-content"
								custom={mobileNav.direction}
								variants={SETTINGS_FADE_VARIANTS}
								initial="center"
								animate="center"
								exit="exit"
								transition={{duration: 0.15, ease: 'easeInOut'}}
								className={userSettingsStyles.mobileContentPane}
								data-flx="app.mobile-settings-view.div--6"
							>
								<MobileSettingsList
									groupedTabs={groupedSettingsTabs}
									onTabSelect={handleTabSelect}
									scrollRef={listScrollerRef}
									onScroll={handleListScroll}
									data-flx="app.mobile-settings-view.mobile-settings-list"
								/>
							</motion.div>
						)}
						{showMobileContent && currentTab && (
							<motion.div
								key={`mobile-content-${mobileNav.currentView?.tab}`}
								custom={mobileNav.direction}
								variants={SETTINGS_FADE_VARIANTS}
								initial="enter"
								animate="center"
								exit="exit"
								transition={{duration: 0.15, ease: 'easeInOut'}}
								className={userSettingsStyles.mobileContentPane}
								data-flx="app.mobile-settings-view.div--7"
							>
								<MobileContentWithScrollSpy
									scrollKey={scrollKey}
									settingsTabType={currentTab.type}
									initialGuildId={initialGuildId}
									initialSubtab={initialSubtab}
									currentTabComponent={currentTabComponent}
									pendingSection={pendingScrollSection}
									reachStartedAtMs={reachIntent?.startedAtMs}
									reachGate={reachOwner}
									reachGeneration={reachIntent?.generation}
									onPendingSectionConsumed={handlePendingSectionConsumed}
									onSectionReachFailure={setSectionReachFailure}
									data-flx="app.mobile-settings-view.mobile-content-with-scroll-spy"
								/>
							</motion.div>
						)}
					</AnimatePresence>
				</div>
			</div>
		);
	},
);
