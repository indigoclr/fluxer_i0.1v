// SPDX-License-Identifier: AGPL-3.0-or-later

import {msg} from '@lingui/core/macro';
import '@app/features/app/components/dialogs/components/SettingsSearchHighlight.css';
import {Routes} from '@app/app/Routes';
import Accessibility from '@app/features/accessibility/state/Accessibility';
import {AllSettingsRenderer} from '@app/features/app/components/dialogs/components/AllSettingsRenderer';
import {ClientInfo} from '@app/features/app/components/dialogs/components/ClientInfo';
import styles from '@app/features/app/components/dialogs/components/DesktopSettingsView.module.css';
import {LogoutModal} from '@app/features/app/components/dialogs/components/LogoutModal';
import {SettingsModalHeader} from '@app/features/app/components/dialogs/components/SettingsModalHeader';
import {SettingsSearch} from '@app/features/app/components/dialogs/components/SettingsSearch';
import {
	findReachableSettingsSectionElement,
	isSettingsSectionInScrollView,
	SETTINGS_SECTION_REACH_DEADLINE_MS,
	SETTINGS_SECTION_REACH_INTERVAL_MS,
	settingsPendingSectionReachOwner,
	settingsSearchReachOwner,
	settingsSectionReachDeadlinePassed,
	settingsSectionReachFailureText,
} from '@app/features/app/components/dialogs/components/SettingsSectionReach';
import {SettingsCurrentTabProvider} from '@app/features/app/components/dialogs/shared/SettingsCurrentTabContext';
import {
	SettingsModalDesktopContent,
	SettingsModalDesktopScroll,
	SettingsModalDesktopSidebar,
	SettingsModalSidebarCategory,
	SettingsModalSidebarCategoryTitle,
	SettingsModalSidebarFooter,
	SettingsModalSidebarItem,
	SettingsModalSidebarNav,
	SettingsModalSidebarSubItem,
	SettingsModalSidebarSubItems,
	SettingsTreeProvider,
	settingsModalStyles,
} from '@app/features/app/components/dialogs/shared/SettingsModalLayout';
import {
	BACK_TO_SETTINGS_DESCRIPTOR,
	SEARCH_SETTINGS_PLACEHOLDER_DESCRIPTOR,
	SIGN_OUT_DESCRIPTOR,
} from '@app/features/i18n/utils/CommonMessageDescriptors';
import {ComponentBus} from '@app/features/platform/utils/ComponentBus';
import {remFromPx} from '@app/features/theme/layout/RemFromPx';
import {Button} from '@app/features/ui/button/Button';
import * as ModalCommands from '@app/features/ui/commands/ModalCommands';
import {modal} from '@app/features/ui/commands/ModalCommands';
import {StatusAwareAvatar} from '@app/features/ui/components/StatusAwareAvatar';
import {ArrowLeftIcon, ArrowRightIcon, CaretRightIcon} from '@app/features/ui/icons/DirectionalIcons';
import SettingsSidebar from '@app/features/ui/state/SettingsSidebar';
import {
	ADVANCED_SETTINGS_TAG_LABELS,
	ADVANCED_SETTINGS_TAG_ORDER,
	getAdvancedSettingsCategory,
	getAdvancedSettingsCategorySectionId,
} from '@app/features/user/components/modals/tabs/advanced_settings_tab/AdvancedSettingsCategories';
import ApplicationsTabState from '@app/features/user/components/modals/tabs/applications_tab/ApplicationsTabState';
import userSettingsStyles from '@app/features/user/components/modals/UserSettingsModal.module.css';
import {getSettingsTabComponent} from '@app/features/user/components/settings_utils/DesktopSettingsTabs';
import type {SettingsTab} from '@app/features/user/components/settings_utils/SettingsConstants';
import {
	getCategoryLabel,
	getSectionIdsForTab,
	getSectionsForTab,
	getUserSettingsTabLabel,
	PRIVACY_REVIEW_NEEDED_DESCRIPTOR,
	tabHasMultipleLinkableSections,
	USER_SETTINGS_LABEL_DESCRIPTOR,
} from '@app/features/user/components/settings_utils/SettingsConstants';
import {
	isSettingsItemNew,
	type SettingsCategoryTag,
} from '@app/features/user/components/settings_utils/SettingsMetadata';
import {
	PRIMARY_SETTINGS_NAV_HIDDEN_TAB_TYPES,
	PROFILE_SETTINGS_TAB,
} from '@app/features/user/components/settings_utils/SettingsNavigationGroups';
import {getAdvancedSettingItems} from '@app/features/user/components/settings_utils/SettingsSearchIndex';
import type {
	SettingsSectionConfig,
	UserSettingsTabType,
} from '@app/features/user/components/settings_utils/SettingsSectionRegistry';
import {SettingsStatusBadge} from '@app/features/user/components/settings_utils/SettingsStatusBadge';
import {
	type FilteredSettingsResult,
	filterSettingsTabsByQuery,
} from '@app/features/user/components/settings_utils/SettingsTabFilters';
import {buildUserSettingsDeepLink} from '@app/features/user/components/settings_utils/UserSettingsDeepLinks';
import {useSettingsContentKey} from '@app/features/user/hooks/useSettingsContentKey';
import {useUnsavedChangesFlash} from '@app/features/user/hooks/useUnsavedChangesFlash';
import {ScrollSpyProvider, useScrollSpyContext} from '@app/features/user/state/ScrollSpyContext';
import UserSettings from '@app/features/user/state/UserSettings';
import Users from '@app/features/user/state/Users';
import {
	collapseSettingsTreeTab,
	expandSettingsTreeTab,
	type SettingsTreeApi,
	syncSettingsTreeExpansionToActiveTab,
	toggleSettingsTreeTab,
} from '@app/features/user/utils/SettingsModalLayoutUtils';
import type {I18n} from '@lingui/core';
import {Trans, useLingui} from '@lingui/react/macro';
import {
	PencilIcon,
	SignOutIcon,
} from '@phosphor-icons/react';
import {clsx} from 'clsx';
import {AnimatePresence, motion} from 'framer-motion';
import {observer} from 'mobx-react-lite';
import React, {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';

const BACK_TO_OVERRIDES_DESCRIPTOR = msg({
	message: 'Back to overrides',
	comment: 'Back-navigation label that returns from permission overrides to the main settings pane.',
});
const SEARCH_RESULTS_DESCRIPTOR = msg({
	message: 'Search results',
	comment: 'Settings content title shown above results for a settings search query.',
});
const APPLICATION_DETAILS_DESCRIPTOR = msg({
	message: 'Application details',
	comment: 'Settings content title shown while a developer application detail page is loading.',
});

interface DesktopSettingsViewProps {
	groupedSettingsTabs: Record<string, Array<SettingsTab>>;
	currentTab: SettingsTab | undefined;
	selectedTab: UserSettingsTabType | null;
	onTabSelect: (tab: UserSettingsTabType) => void;
	initialGuildId?: string;
	initialSubtab?: string;
	pendingSection?: string | null;
	onPendingSectionConsumed?: () => void;
}

const PendingSectionScroller: React.FC<{
	section: string | null;
	/** Tab identity of the intent: the same section id
	 * requested in a different tab is a new intent with its
	 * own deadline, not a continuation of the old tab's. */
	intentKey: string;
	onConsumed: (section: string) => void;
	onFailure: (message: string | null) => void;
}> = ({section, intentKey, onConsumed, onFailure}) => {
	const ctx = useScrollSpyContext();
	const ctxRef = useRef(ctx);
	ctxRef.current = ctx;
	const onConsumedRef = useRef(onConsumed);
	onConsumedRef.current = onConsumed;
	const onFailureRef = useRef(onFailure);
	onFailureRef.current = onFailure;
	const hadSectionRef = useRef(false);
	const generationRef = useRef(0);
	useEffect(() => {
		// Shared single owner across desktop/mobile surfaces:
		// crossing the mobile breakpoint unmounts this view,
		// and a private gate/clock here restarted the 5 s
		// deadline, reset counters and dropped the failure.
		const owner = settingsPendingSectionReachOwner();
		if (!section) {
			// Invalidate only on this surface's own
			// section -> cleared transition: mounting with
			// no section (breakpoint switch before the
			// pending prop lands, a duplicate copy) killed
			// the live intent another surface owned, and
			// the section arriving a tick later restarted
			// a fresh 5 s deadline with a superseded count.
			if (hadSectionRef.current) {
				// Scoped to this surface's generation: a newer
				// intent another surface began meanwhile must
				// not be killed by this cleared prop.
				owner.invalidate(Date.now(), generationRef.current);
			}
			hadSectionRef.current = false;
			return;
		}
		hadSectionRef.current = true;
		// Bounded retry with a named deadline and reach proof:
		// the target section may mount after the first frame
		// (tab switch, profile load, search clearing), and a
		// collapsible section must actually expand — scrolling
		// to a closed heading is not arrival. Expiry is shown
		// to the user, not only logged; consumption is once
		// per intent generation.
		const intent = owner.beginOrResume(section, Date.now(), intentKey);
		const generation = intent.generation;
		generationRef.current = generation;
		onFailureRef.current(null);
		let attempts = intent.attempts;
		const finish = (expired: boolean): void => {
			// A throttled tick landing long after the deadline
			// is an expiry, not a reach (see owner.claim).
			const actuallyExpired =
				expired || settingsSectionReachDeadlinePassed(intent.startedAtMs, Date.now());
			const claimed = owner.claim(
				generation,
				actuallyExpired ? 'expired' : 'reached',
				Date.now(),
			);
			// Stop this surface's loop even when the other
			// surface claimed the generation (breakpoint
			// switch): an armed interval ticked tryScroll ->
			// true -> finish forever.
			window.clearInterval(timer);
			window.clearTimeout(deadlineTimer);
			if (!claimed) {
				// Another surface settled this generation:
				// mirror its outcome and consume the stale
				// prop, or this copy hangs with no failure
				// shown after the claiming surface unmounts.
				const settled = owner.settledIntent(generation);
				if (settled != null && settled.outcome !== 'superseded' && !owner.hasLiveIntent()) {
					if (settled.outcome === 'expired') {
						onFailureRef.current(
							settingsSectionReachFailureText(
								section,
								Math.max(attempts, settled.attempts),
								owner.counters(),
							),
						);
					}
					onConsumedRef.current(section);
				}
				return;
			}
			expired = actuallyExpired;
			if (expired) {
				console.warn(`[settings] section navigation deadline expired: ${section}`);
				onFailureRef.current(
					settingsSectionReachFailureText(section, attempts, owner.counters()),
				);
			}
			onConsumedRef.current(section);
		};
		const tryScroll = (): boolean => {
			if (!owner.isLive(generation)) return true;
			attempts = owner.recordAttempt(generation);
			try {
				if (!(ctxRef.current?.scrollToSection(section) ?? false)) return false;
			} catch {
				// A throwing scroll hop is a failed attempt, not
				// a dead loop: the deadline below still names it.
				return false;
			}
			// Proof reads a reachable copy inside the settings
			// scroll container (scanning past hidden duplicates,
			// not the first duplicate in the document) whose
			// heading has actually landed in the container's
			// viewport: expanded-but-below-the-fold is not arrival.
			const element = findReachableSettingsSectionElement(
				document,
				section,
				(candidate) => candidate.closest('[data-settings-scroll-container]') != null,
			);
			return element != null && isSettingsSectionInScrollView(element);
		};
		const frame = window.requestAnimationFrame(() => {
			if (tryScroll()) finish(false);
		});
		const timer = window.setInterval(() => {
			if (tryScroll()) finish(false);
		}, SETTINGS_SECTION_REACH_INTERVAL_MS);
		// The deadline is its own timer: checking it only after
		// a failed interval tick let a throttled/throwing tick
		// postpone the named failure past the deadline.
		const deadlineTimer = window.setTimeout(
			() => {
				if (!tryScroll()) finish(true);
				else finish(false);
			},
			Math.max(0, intent.startedAtMs + SETTINGS_SECTION_REACH_DEADLINE_MS - Date.now()),
		);
		return () => {
			window.cancelAnimationFrame(frame);
			window.clearInterval(timer);
			window.clearTimeout(deadlineTimer);
			// No invalidate on unmount: a surface switch
			// (desktop<->mobile) remounts the other surface
			// with the same pending section, which resumes
			// this intent under the shared owner. Abandonment
			// is owned by the section clearing (above) or by
			// a newer intent superseding it in beginOrResume.
		};
	}, [section, intentKey]);
	return null;
};

const getSectionsGroupId = (tabType: UserSettingsTabType): string => `settings-tab-sections-${tabType}`;

function filterPrimarySidebarTabs(groupedTabs: Record<string, Array<SettingsTab>>): Record<string, Array<SettingsTab>> {
	const filtered: Record<string, Array<SettingsTab>> = {};
	for (const [category, tabs] of Object.entries(groupedTabs)) {
		const visibleTabs = tabs.filter((tab) => !PRIMARY_SETTINGS_NAV_HIDDEN_TAB_TYPES.has(tab.type));
		if (visibleTabs.length > 0) {
			filtered[category] = visibleTabs;
		}
	}
	return filtered;
}

function getAdvancedSettingsSections(i18n: I18n, currentUserCreatedAt: Date | null): Array<SettingsSectionConfig> {
	const presentTags = new Set<SettingsCategoryTag>();
	for (const item of getAdvancedSettingItems()) {
		if (isSettingsItemNew(item, Date.now(), currentUserCreatedAt)) {
			continue;
		}
		presentTags.add(getAdvancedSettingsCategory(item));
	}
	return ADVANCED_SETTINGS_TAG_ORDER.filter((tag) => presentTags.has(tag)).map((tag) => ({
		id: getAdvancedSettingsCategorySectionId(tag),
		label: i18n._(ADVANCED_SETTINGS_TAG_LABELS[tag]),
		isAdvanced: false,
	}));
}

function getAdvancedSettingsSectionIds(currentUserCreatedAt: Date | null): Array<string> {
	const presentTags = new Set<SettingsCategoryTag>();
	for (const item of getAdvancedSettingItems()) {
		if (isSettingsItemNew(item, Date.now(), currentUserCreatedAt)) {
			continue;
		}
		presentTags.add(getAdvancedSettingsCategory(item));
	}
	return ADVANCED_SETTINGS_TAG_ORDER.filter((tag) => presentTags.has(tag)).map(getAdvancedSettingsCategorySectionId);
}

function getSidebarSectionsForTab(
	tabType: UserSettingsTabType,
	i18n: I18n,
	currentUserCreatedAt: Date | null,
): Array<SettingsSectionConfig> {
	if (tabType === 'advanced_settings') {
		return getAdvancedSettingsSections(i18n, currentUserCreatedAt);
	}
	return getSectionsForTab(tabType, i18n);
}

function getSidebarSectionIdsForTab(tabType: UserSettingsTabType, currentUserCreatedAt: Date | null): Array<string> {
	if (tabType === 'advanced_settings') {
		return getAdvancedSettingsSectionIds(currentUserCreatedAt);
	}
	return getSectionIdsForTab(tabType);
}

function sidebarTabHasSections(tabType: UserSettingsTabType, currentUserCreatedAt: Date | null): boolean {
	if (tabType === 'advanced_settings') {
		return getAdvancedSettingsSectionIds(currentUserCreatedAt).length > 1;
	}
	return tabHasMultipleLinkableSections(tabType);
}

interface SidebarSectionsProps {
	tabType: UserSettingsTabType;
	tabId: string;
	isSelectedTab: boolean;
	expanded: boolean;
	currentUserCreatedAt: Date | null;
	onSectionNavigate?: () => void;
}

const SidebarSections: React.FC<SidebarSectionsProps> = observer(
	({tabType, tabId, isSelectedTab, expanded, currentUserCreatedAt, onSectionNavigate}) => {
		const {i18n} = useLingui();
		const scrollSpyContext = useScrollSpyContext();
		const sections = getSidebarSectionsForTab(tabType, i18n, currentUserCreatedAt);
		if (sections.length === 0) {
			return null;
		}
		const activeSectionId = isSelectedTab ? (scrollSpyContext?.activeSectionId ?? null) : null;
		const handleSectionClick = (sectionId: string) => {
			// Every sidebar section click goes through the
			// pending-section reach loop. The old same-tab fast
			// path returned on scrollToSection's boolean alone:
			// landing on a still-collapsed accordion (or a
			// hidden duplicate) counted as arrival with no
			// expansion proof, no deadline and no failure
			// display, and a stale failure alert from an earlier
			// intent stayed up after a successful click.
			onSectionNavigate?.();
			ComponentBus.dispatch('USER_SETTINGS_TAB_SELECT', {tab: tabType, section: sectionId});
		};
		return (
			<SettingsModalSidebarSubItems
				expanded={expanded}
				groupId={getSectionsGroupId(tabType)}
				labelledBy={tabId}
				data-flx="app.desktop-settings-view.sidebar-sections.settings-modal-sidebar-sub-items"
			>
				{sections.map((section: SettingsSectionConfig) => (
					<SettingsModalSidebarSubItem
						key={section.id}
						label={
							<span
								className={styles.sectionLabelWithBadge}
								data-flx="app.desktop-settings-view.section-label-with-badge"
							>
								<span data-flx="app.desktop-settings-view.section-label">{section.label}</span>
								{isSettingsItemNew(section, Date.now(), currentUserCreatedAt) && (
									<SettingsStatusBadge kind="new" data-flx="app.desktop-settings-view.section-new-badge" />
								)}
							</span>
						}
						sectionId={section.id}
						isActive={activeSectionId === section.id}
						onClick={() => handleSectionClick(section.id)}
						data-flx="app.desktop-settings-view.sidebar-sections.settings-modal-sidebar-sub-item.scroll-to-section"
					/>
				))}
			</SettingsModalSidebarSubItems>
		);
	},
);

interface BreadcrumbTitleProps {
	parentLabel: React.ReactNode;
	currentLabel: React.ReactNode;
	onParentClick: () => void;
	parentDataFlx: string;
}

const BreadcrumbTitle: React.FC<BreadcrumbTitleProps> = ({parentLabel, currentLabel, onParentClick, parentDataFlx}) => (
	<span className={styles.breadcrumbTitle} data-flx="app.desktop-settings-view.breadcrumb-title">
		<button type="button" className={styles.breadcrumbButton} onClick={onParentClick} data-flx={parentDataFlx}>
			{parentLabel}
		</button>
		<CaretRightIcon
			size={remFromPx(16)}
			weight="bold"
			className={styles.breadcrumbChevron}
			aria-hidden="true"
			data-flx="app.desktop-settings-view.breadcrumb-chevron"
		/>
		<span className={styles.breadcrumbCurrent} data-flx="app.desktop-settings-view.breadcrumb-current">
			{currentLabel}
		</span>
	</span>
);

export const DesktopSettingsView: React.FC<DesktopSettingsViewProps> = observer(
	({
		groupedSettingsTabs,
		currentTab,
		selectedTab,
		onTabSelect,
		initialGuildId,
		initialSubtab,
		pendingSection,
		onPendingSectionConsumed,
	}) => {
		const {i18n} = useLingui();
		const currentUser = Users.currentUser;
		const currentUserCreatedAt = currentUser?.createdAt ?? null;
		const prefersReducedMotion = Accessibility.useReducedMotion;
		const contentRef = useRef<HTMLDivElement>(null);
		const [scrollContainer, setScrollContainer] = useState<HTMLElement | null>(null);
		const focusContentPanel = useCallback(() => {
			contentRef.current?.focus();
		}, []);
		const {contentKey} = useSettingsContentKey();
		const sectionIds = useMemo(
			() => (selectedTab ? getSidebarSectionIdsForTab(selectedTab, currentUserCreatedAt) : []),
			[selectedTab, currentUserCreatedAt],
		);
		const hasSections = selectedTab ? sidebarTabHasSections(selectedTab, currentUserCreatedAt) : false;
		const activeExpandableTab = hasSections ? selectedTab : null;
		const [expandedTab, setExpandedTab] = useState<string | null>(() => activeExpandableTab);
		useLayoutEffect(() => {
			setExpandedTab((prev) => syncSettingsTreeExpansionToActiveTab(prev, activeExpandableTab));
		}, [activeExpandableTab]);
		const treeApi = useMemo<SettingsTreeApi>(
			() => ({
				isExpanded: (tabId) => expandedTab === tabId,
				expand: (tabId) => setExpandedTab((prev) => expandSettingsTreeTab(prev, tabId)),
				collapse: (tabId) => setExpandedTab((prev) => collapseSettingsTreeTab(prev, tabId)),
				toggle: (tabId) => setExpandedTab((prev) => toggleSettingsTreeTab(prev, tabId)),
			}),
			[expandedTab],
		);
		const [initialPendingSection, setInitialPendingSection] = useState<string | null>(() => initialSubtab ?? null);
		const [searchQuery, setSearchQuery] = useState('');
		const [debouncedSearchQuery, setDebouncedSearchQuery] = useState('');
		useEffect(() => {
			setInitialPendingSection(initialSubtab ?? null);
		}, [initialSubtab]);
		useEffect(() => {
			if (!searchQuery.trim()) {
				setDebouncedSearchQuery('');
				return;
			}
			const timer = setTimeout(() => {
				setDebouncedSearchQuery(searchQuery);
			}, 300);
			return () => clearTimeout(timer);
		}, [searchQuery]);
		const isSearchActive = debouncedSearchQuery.trim().length > 0;
		const wasSearchActiveRef = useRef(false);
		const lastSearchQueryRef = useRef('');
		useEffect(() => {
			// Clearing the query unmounts the search renderer
			// before its empty-query branch can run: settle the
			// shared search intent here (expired past its
			// deadline, else superseded; counters persist), so
			// retyping the same query starts a fresh intent
			// instead of inheriting the capped old anchor.
			// Only the active -> cleared transition settles
			// the intent: mounting inactive (breakpoint
			// switch, query state not yet restored) cleared
			// the shared search intent another surface was
			// proving and reset its deadline/counters.
			if (isSearchActive) lastSearchQueryRef.current = debouncedSearchQuery;
			if (!isSearchActive && wasSearchActiveRef.current) {
				// Scoped to the intent for the query this surface
				// cleared: a newer query another surface began
				// meanwhile must not be settled by this transition.
				const searchOwner = settingsSearchReachOwner();
				const current = searchOwner.peek();
				if (current != null && current.query === lastSearchQueryRef.current) {
					searchOwner.clear(Date.now(), current.generation);
				}
			}
			wasSearchActiveRef.current = isSearchActive;
		}, [isSearchActive, debouncedSearchQuery]);
		const {showUnsavedBanner, flashBanner, tabData, checkUnsavedChanges} = useUnsavedChangesFlash(
			selectedTab ?? undefined,
		);
		const handleLogout = () => {
			if (checkUnsavedChanges()) return;
			ModalCommands.push(modal(() => <LogoutModal data-flx="app.desktop-settings-view.handle-logout.logout-modal" />));
		};
		const handleApplicationsBreadcrumbClick = useCallback(() => {
			if (checkUnsavedChanges()) return;
			void ApplicationsTabState.navigateToList();
		}, [checkUnsavedChanges]);
		const handleClose = () => {
			if (checkUnsavedChanges()) return;
			ModalCommands.pop();
		};
		const pendingScrollSection = pendingSection ?? initialPendingSection;
		const [sectionReachFailure, setSectionReachFailure] = useState<string | null>(null);
		// A newer explicit intent supersedes the initial
		// deep-link section instead of queueing behind it (the
		// old consume cleared both, so the initial intent was
		// silently eaten; consuming only the landed one would
		// yank the user back to the stale section afterwards).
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
		const handleTabSelect = (tabType: UserSettingsTabType) => {
			if (checkUnsavedChanges()) return;
			// Manual tab navigation is the newest intent: it
			// supersedes a pending section intent (which would
			// otherwise hijack the scroll in the new tab or
			// expire as a spurious failure) and clears a stale
			// reach-failure alert from an earlier intent.
			if (pendingScrollSection != null) {
				handlePendingSectionConsumed(pendingScrollSection);
			}
			setSectionReachFailure(null);
			onTabSelect(tabType);
			setSearchQuery('');
		};
		const filterResult: FilteredSettingsResult = useMemo(() => {
			if (!isSearchActive) {
				return {groupedTabs: groupedSettingsTabs, searchResults: []};
			}
			return filterSettingsTabsByQuery(groupedSettingsTabs, debouncedSearchQuery);
		}, [groupedSettingsTabs, isSearchActive, debouncedSearchQuery]);
		const filteredGroupedTabs = filterResult.groupedTabs;
		const sidebarGroupedTabs = useMemo(() => filterPrimarySidebarTabs(filteredGroupedTabs), [filteredGroupedTabs]);
		const searchResults = filterResult.searchResults;
		const useOverride = SettingsSidebar.useOverride;
		const activeTabPanelId = selectedTab ? `settings-tabpanel-${selectedTab}` : undefined;
		const activeTabId = selectedTab ? `settings-tab-${selectedTab}` : undefined;
		const privacySetupPending = UserSettings.isPrivacySetupPending();
		const scrollKey = useMemo(() => {
			const subtabKey = contentKey ?? initialSubtab ?? 'root';
			if (isSearchActive) {
				return `user-settings-search-${subtabKey}`;
			}
			const tabKey = selectedTab ?? 'settings';
			return `user-settings-${tabKey}-${subtabKey}`;
		}, [contentKey, initialSubtab, isSearchActive, selectedTab]);
		const activeTabComponent = currentTab ? getSettingsTabComponent(currentTab.type) : null;
		const isApplicationsDetailTitle =
			selectedTab === 'applications' &&
			ApplicationsTabState.isDetailView &&
			ApplicationsTabState.selectedAppId !== null;
		const pageLinkHref =
			selectedTab && !isSearchActive && !isApplicationsDetailTitle ? buildUserSettingsDeepLink(selectedTab) : null;
		const applicationsTabLabel = getUserSettingsTabLabel(i18n, 'applications');
		const applicationDetailTitle =
			ApplicationsTabState.selectedApplication?.name ?? i18n._(APPLICATION_DETAILS_DESCRIPTOR);
		let desktopTitle: React.ReactNode;
		if (isSearchActive) {
			desktopTitle = i18n._(SEARCH_RESULTS_DESCRIPTOR);
		} else if (isApplicationsDetailTitle) {
			desktopTitle = (
				<BreadcrumbTitle
					parentLabel={applicationsTabLabel}
					currentLabel={applicationDetailTitle}
					onParentClick={handleApplicationsBreadcrumbClick}
					parentDataFlx="app.desktop-settings-view.breadcrumb-button.applications"
					data-flx="app.desktop-settings-view.breadcrumb-title"
				/>
			);
		} else {
			desktopTitle = currentTab?.label || i18n._(USER_SETTINGS_LABEL_DESCRIPTOR);
		}
		const termsUrl = Routes.terms();
		const privacyUrl = Routes.privacy();
		const sidebarFooter = (
			<AnimatePresence data-flx="app.desktop-settings-view.animate-presence">
				{!useOverride && (
					<motion.div
						initial={prefersReducedMotion ? {opacity: 1} : {opacity: 0}}
						animate={{opacity: 1}}
						exit={prefersReducedMotion ? {opacity: 1} : {opacity: 0}}
						transition={prefersReducedMotion ? {duration: 0} : {duration: 0.2, ease: 'easeOut'}}
						data-flx="app.desktop-settings-view.div"
					>
						<SettingsModalSidebarFooter data-flx="app.desktop-settings-view.settings-modal-sidebar-footer">
							<div className={styles.footerContent} data-flx="app.desktop-settings-view.footer-content">
								<ClientInfo data-flx="app.desktop-settings-view.client-info" />
								{termsUrl || privacyUrl ? (
									<div className={styles.legalLinks} data-flx="app.desktop-settings-view.legal-links">
										{termsUrl ? (
											<a
												href={termsUrl}
												target="_blank"
												rel="noopener noreferrer"
												className={styles.legalLink}
												data-flx="app.desktop-settings-view.legal-link"
											>
												<Trans>Terms of service</Trans>
											</a>
										) : null}
										{privacyUrl ? (
											<a
												href={privacyUrl}
												target="_blank"
												rel="noopener noreferrer"
												className={styles.legalLink}
												data-flx="app.desktop-settings-view.legal-link--2"
											>
												<Trans>Privacy policy</Trans>
											</a>
										) : null}
									</div>
								) : null}
								<div className={styles.footerSpacer} data-flx="app.desktop-settings-view.footer-spacer" />
							</div>
						</SettingsModalSidebarFooter>
					</motion.div>
				)}
			</AnimatePresence>
		);
		const sidebarHeader = (
			<>
				<div className={styles.searchContainer} data-flx="app.desktop-settings-view.search-container">
					<SettingsSearch
						value={searchQuery}
						onChange={setSearchQuery}
						placeholder={i18n._(SEARCH_SETTINGS_PLACEHOLDER_DESCRIPTOR)}
						className={styles.fullWidth}
						data-flx="app.desktop-settings-view.full-width.set-search-query"
					/>
				</div>
				<button
					type="button"
					className={clsx(
						userSettingsStyles.userProfile,
						selectedTab === PROFILE_SETTINGS_TAB && userSettingsStyles.userProfileSelected,
					)}
					onClick={() => handleTabSelect(PROFILE_SETTINGS_TAB)}
					data-flx="app.desktop-settings-view.user-profile.profile-tab-select"
				>
					<div className={userSettingsStyles.userProfileInfo} data-flx="app.desktop-settings-view.div--3">
						<StatusAwareAvatar size={40} user={currentUser!} data-flx="app.desktop-settings-view.status-aware-avatar" />
						<div className={userSettingsStyles.userProfileText} data-flx="app.desktop-settings-view.user-profile-text">
							<div className={userSettingsStyles.userProfileName} data-flx="app.desktop-settings-view.div--4">
								{currentUser?.displayName}
							</div>
							<div
								className={userSettingsStyles.userProfileHint}
								data-flx="app.desktop-settings-view.user-profile-hint"
							>
								<PencilIcon
									size={remFromPx(12)}
									weight="bold"
									className={userSettingsStyles.userProfileHintIcon}
									data-flx="app.desktop-settings-view.user-profile-hint-icon"
								/>
								<span
									className={userSettingsStyles.userProfileHintText}
									data-flx="app.desktop-settings-view.user-profile-hint-text"
								>
									<Trans>Edit your profile</Trans>
								</span>
							</div>
						</div>
					</div>
				</button>
			</>
		);
		const content = (
			<>
				<SettingsModalDesktopSidebar data-flx="app.desktop-settings-view.settings-modal-desktop-sidebar">
					<SettingsModalSidebarNav
						header={sidebarHeader}
						footer={sidebarFooter}
						data-flx="app.desktop-settings-view.settings-modal-sidebar-nav"
					>
						<AnimatePresence initial={false} data-flx="app.desktop-settings-view.animate-presence--2">
							{SettingsSidebar.hasOverride && useOverride ? (
								<motion.div
									key="custom"
									initial={prefersReducedMotion ? {opacity: 1} : {opacity: 0}}
									animate={{opacity: 1}}
									exit={prefersReducedMotion ? {opacity: 1} : {opacity: 0}}
									transition={prefersReducedMotion ? {duration: 0} : {duration: 0.2, ease: 'easeOut'}}
									data-flx="app.desktop-settings-view.div--5"
								>
									<div
										className={styles.backButtonContainer}
										data-flx="app.desktop-settings-view.back-button-container"
									>
										<Button
											variant="secondary"
											leftIcon={
												<ArrowLeftIcon className={styles.backIcon} data-flx="app.desktop-settings-view.back-icon" />
											}
											onClick={() => SettingsSidebar.setUseOverride(false)}
											data-flx="app.desktop-settings-view.button.set-use-override"
										>
											{i18n._(BACK_TO_SETTINGS_DESCRIPTOR)}
										</Button>
									</div>
									{SettingsSidebar.overrideContent}
								</motion.div>
							) : (
								<motion.div
									key="global"
									initial={prefersReducedMotion ? {opacity: 1} : {opacity: 0}}
									animate={{opacity: 1}}
									exit={prefersReducedMotion ? {opacity: 1} : {opacity: 0}}
									transition={prefersReducedMotion ? {duration: 0} : {duration: 0.2, ease: 'easeOut'}}
									data-flx="app.desktop-settings-view.div--6"
								>
									{SettingsSidebar.hasOverride && (
										<div
											className={styles.backButtonContainer}
											data-flx="app.desktop-settings-view.back-button-container--2"
										>
											<Button
												variant="secondary"
												rightIcon={
													<ArrowRightIcon
														className={styles.backIcon}
														data-flx="app.desktop-settings-view.back-icon--2"
													/>
												}
												onClick={() => SettingsSidebar.setUseOverride(true)}
												data-flx="app.desktop-settings-view.button.set-use-override--2"
											>
												{i18n._(BACK_TO_OVERRIDES_DESCRIPTOR)}
											</Button>
										</div>
									)}
									{isSearchActive && Object.keys(filteredGroupedTabs).length === 0 ? (
										<div className={styles.noResults} data-flx="app.desktop-settings-view.no-results">
											<Trans>No settings found</Trans>
										</div>
									) : (
										<>
											{Object.entries(sidebarGroupedTabs).map(([category, tabs]) => (
												<SettingsModalSidebarCategory
													key={category}
													category={category}
													data-flx="app.desktop-settings-view.settings-modal-sidebar-category"
												>
													<SettingsModalSidebarCategoryTitle data-flx="app.desktop-settings-view.settings-modal-sidebar-category-title">
														{getCategoryLabel(category as SettingsTab['category'])}
													</SettingsModalSidebarCategoryTitle>
													{tabs.map((tab) => {
														const tabId = `settings-tab-${tab.type}`;
														const panelId = `settings-tabpanel-${tab.type}`;
														const isSelected = tab.type === selectedTab;
														const hasTabSections = sidebarTabHasSections(tab.type, currentUserCreatedAt);
														return (
															<React.Fragment key={tab.type}>
																<SettingsModalSidebarItem
																	icon={tab.icon}
																	iconWeight={tab.iconWeight}
																	label={
																		<div className={styles.tabLabel} data-flx="app.desktop-settings-view.tab-label">
																			<span data-flx="app.desktop-settings-view.span">{tab.label}</span>
																		</div>
																	}
																	selected={isSelected}
																	attentionLabel={
																		tab.type === 'privacy_safety' && privacySetupPending
																			? i18n._(PRIVACY_REVIEW_NEEDED_DESCRIPTOR)
																			: undefined
																	}
																	onClick={() => handleTabSelect(tab.type)}
																	onRequestContentFocus={focusContentPanel}
																	id={tabId}
																	controlsId={panelId}
																	expandableId={hasTabSections ? tab.type : undefined}
																	sectionsGroupId={hasTabSections ? getSectionsGroupId(tab.type) : undefined}
																	data-flx="app.desktop-settings-view.settings-modal-sidebar-item.tab-select"
																/>
																{hasTabSections && (
																	<SidebarSections
																		tabType={tab.type}
																		tabId={tabId}
																		isSelectedTab={isSelected}
																		expanded={expandedTab === tab.type}
																		currentUserCreatedAt={currentUserCreatedAt}
																		data-flx="app.desktop-settings-view.sidebar-sections"
																	/>
																)}
															</React.Fragment>
														);
													})}
												</SettingsModalSidebarCategory>
											))}
											<SettingsModalSidebarItem
												icon={SignOutIcon}
												label={i18n._(SIGN_OUT_DESCRIPTOR)}
												danger={true}
												onClick={handleLogout}
												data-flx="app.desktop-settings-view.settings-modal-sidebar-item.logout"
											/>
										</>
									)}
								</motion.div>
							)}
						</AnimatePresence>
					</SettingsModalSidebarNav>
				</SettingsModalDesktopSidebar>
				<SettingsModalDesktopContent
					ref={contentRef}
					tabpanelId={activeTabPanelId}
					labelledBy={activeTabId}
					data-flx="app.desktop-settings-view.settings-modal-desktop-content"
				>
					<SettingsModalHeader
						title={desktopTitle}
						pageLinkHref={pageLinkHref}
						showUnsavedBanner={showUnsavedBanner}
						flashBanner={flashBanner}
						tabData={tabData}
						onClose={handleClose}
						data-flx="app.desktop-settings-view.settings-modal-header"
					/>
					{sectionReachFailure != null && (
						<p role="alert" data-flx="app.desktop-settings-view.section-reach-failure">
							{sectionReachFailure}
						</p>
					)}
					<SettingsModalDesktopScroll
						scrollKey={scrollKey}
						scrollerRef={setScrollContainer}
						data-flx="app.desktop-settings-view.settings-modal-desktop-scroll"
					>
						{isSearchActive ? (
							<AllSettingsRenderer
								searchQuery={debouncedSearchQuery}
								searchResults={searchResults}
								groupedSettingsTabs={filteredGroupedTabs}
								initialGuildId={initialGuildId}
								pendingSectionId={pendingScrollSection}
								data-flx="app.desktop-settings-view.all-settings-renderer"
							/>
						) : (
							currentTab &&
							activeTabComponent &&
							(() => {
								const tabType = selectedTab ?? currentTab.type;
								return (
									<SettingsCurrentTabProvider
										value={tabType}
										data-flx="app.desktop-settings-view.settings-current-tab-provider"
									>
										{React.createElement(activeTabComponent, {
											settingsTabType: tabType,
											...(initialGuildId ? {initialGuildId} : {}),
											...(initialSubtab ? {initialSubtab} : {}),
										} as Record<string, unknown>)}
									</SettingsCurrentTabProvider>
								);
							})()
						)}
					</SettingsModalDesktopScroll>
				</SettingsModalDesktopContent>
			</>
		);
		const scrollSpySectionIds = useMemo(
			() => (hasSections && !isSearchActive ? sectionIds : []),
			[hasSections, isSearchActive, sectionIds],
		);
		return (
			<ScrollSpyProvider
				sectionIds={scrollSpySectionIds}
				container={scrollContainer}
				data-flx="app.desktop-settings-view.scroll-spy-provider"
			>
				<SettingsTreeProvider value={treeApi} data-flx="app.desktop-settings-view.settings-tree-provider">
					{content}
				</SettingsTreeProvider>
				{/* Search no longer suspends the pending intent:
				    nulling the section stopped its deadline clock
				    with no failure display for as long as the
				    query stayed up. The reach loop proves the
				    section inside the scroll container (search
				    results included) or expires by name. */}
				<PendingSectionScroller
					section={pendingScrollSection}
					intentKey={selectedTab ?? ''}
					onConsumed={handlePendingSectionConsumed}
					onFailure={setSectionReachFailure}
					data-flx="app.desktop-settings-view.pending-section-scroller"
				/>
			</ScrollSpyProvider>
		);
	},
);
