// SPDX-License-Identifier: AGPL-3.0-or-later

import '@app/features/app/components/dialogs/components/SettingsSearchHighlight.css';
import styles from '@app/features/app/components/dialogs/components/AllSettingsRenderer.module.css';
import {
	dispatchSettingsSectionOpen,
	findReachableSettingsSectionElement,
	isSettingsSectionInScrollView,
	SETTINGS_SECTION_REACH_DEADLINE_MS,
	SETTINGS_SECTION_REACH_INTERVAL_MS,
	settingsPendingSectionReachOwner,
	settingsSearchReachOwner,
	settingsSectionReachFailureText,
} from '@app/features/app/components/dialogs/components/SettingsSectionReach';
import {FavoritesSettingsInlineContent} from '@app/features/favorites/components/FavoritesSettings';
import {
	clearHighlights,
	createRangesForSection,
	setHighlightRanges,
} from '@app/features/messaging/utils/CSSHighlightSearch';
import {remFromPx} from '@app/features/theme/layout/RemFromPx';
import {ThemesInlineContent} from '@app/features/theme_settings/ThemesTab';
import {CaretRightIcon} from '@app/features/ui/icons/DirectionalIcons';
import {AccessibilityInlineContent} from '@app/features/user/components/modals/tabs/AccessibilityTab';
import {AdvancedSettingsInlineContent} from '@app/features/user/components/modals/tabs/AdvancedSettingsTab';
import {AppearanceInlineContent} from '@app/features/user/components/modals/tabs/AppearanceTab';
import {AccountSecurityInlineTab} from '@app/features/user/components/modals/tabs/account_security_tab/AccountSecurityTabInline';
import ApplicationsTab from '@app/features/user/components/modals/tabs/applications_tab';
import {ChatSettingsInlineContent} from '@app/features/user/components/modals/tabs/ChatSettingsTab';
import DesktopSettingsTab from '@app/features/user/components/modals/tabs/DesktopSettingsTab';
import KeybindsTab from '@app/features/user/components/modals/tabs/KeybindsTab';
import LanguageTab from '@app/features/user/components/modals/tabs/LanguageTab';
import LinkedAccountsTab from '@app/features/user/components/modals/tabs/LinkedAccountsTab';
import MyProfileTab from '@app/features/user/components/modals/tabs/MyProfileTab';
import {NotificationsInlineContent} from '@app/features/user/components/modals/tabs/NotificationsTab';
import {PrivacyDashboardContent} from '@app/features/user/components/modals/tabs/privacy_safety_tab/PrivacySafetyTabInline';
import {StudioInlineContent} from '@app/features/user/components/modals/tabs/StudioSettingsTab';
import {getSettingsTabComponent} from '@app/features/user/components/settings_utils/DesktopSettingsTabs';
import type {SettingsTab} from '@app/features/user/components/settings_utils/SettingsConstants';
import {
	ACCOUNT_SETTINGS_TAB,
	getAccountSectionForLegacySection,
	getAccountSectionForNestedTab,
} from '@app/features/user/components/settings_utils/SettingsNavigationGroups';
import type {SettingsSearchResult} from '@app/features/user/components/settings_utils/SettingsSearchIndex';
import type {
	SearchableSettingItem,
	UserSettingsTabType,
} from '@app/features/user/components/settings_utils/SettingsSectionRegistry';
import {SettingsItemStatusBadges} from '@app/features/user/components/settings_utils/SettingsStatusBadge';
import Users from '@app/features/user/state/Users';
import {Plural, Trans} from '@lingui/react/macro';
import {clsx} from 'clsx';
import {observer} from 'mobx-react-lite';
import React, {useCallback, useEffect, useRef, useState} from 'react';

interface AllSettingsRendererProps {
	searchQuery: string;
	searchResults: Array<SettingsSearchResult>;
	groupedSettingsTabs: Record<string, Array<SettingsTab>>;
	initialGuildId?: string;
	/** A live pending-section intent (sidebar/deep link) owns
	 * the scroll landing: search still proves every matched
	 * section expanded, but must not scroll-fight the pending
	 * owner. Landing is still proven, never assumed: search
	 * claims reached only when the first match is actually in
	 * the scroll viewport (landed by whichever owner). */
	pendingSectionId?: string | null;
}

interface SettingsSectionProps {
	tab: SettingsTab;
	matchedItems: Array<SearchableSettingItem>;
	searchQuery: string;
	initialGuildId?: string;
	isExpanded: boolean;
	onToggleExpand: (tabType: UserSettingsTabType) => void;
}

const INLINE_TAB_COMPONENTS: Partial<Record<UserSettingsTabType, React.ComponentType<Record<string, unknown>>>> = {
	my_profile: MyProfileTab,
	account_security: AccountSecurityInlineTab,
	privacy_safety: PrivacyDashboardContent,
	authorized_apps: AccountSecurityInlineTab,
	blocked_users: AccountSecurityInlineTab,
	devices: AccountSecurityInlineTab,
	appearance: AppearanceInlineContent,
	themes: ThemesInlineContent,
	accessibility: AccessibilityInlineContent,
	chat_settings: ChatSettingsInlineContent,
	favorites: FavoritesSettingsInlineContent,
	studio: StudioInlineContent,
	notifications: NotificationsInlineContent,
	language: LanguageTab,
	desktop_settings: DesktopSettingsTab,
	applications: ApplicationsTab,
	keybinds: KeybindsTab,
	linked_accounts: LinkedAccountsTab,
	advanced_settings: AdvancedSettingsInlineContent,
};
const getInlineTabComponent = (tab: SettingsTab): React.ComponentType<Record<string, unknown>> | null => {
	const inlineComponent = INLINE_TAB_COMPONENTS[tab.type as UserSettingsTabType];
	return inlineComponent ?? getSettingsTabComponent(tab.type) ?? null;
};

function getAccountSearchTargetSection(matchedItems: Array<SearchableSettingItem>): string | null {
	const targetSections = new Set<string>();
	for (const item of matchedItems) {
		const sourceTabType = item.sourceTabType ?? item.tabType;
		const targetSection =
			getAccountSectionForNestedTab(sourceTabType) ??
			getAccountSectionForLegacySection(item.sourceSectionId ?? item.sectionId);
		if (targetSection) {
			targetSections.add(targetSection);
		}
	}
	return targetSections.size === 1 ? (Array.from(targetSections)[0] ?? null) : null;
}

/**
 * Changed-section-only redraw: search results are rebuilt as fresh
 * objects by the parent, so identity comparison never bails out.
 * Compare the rendered content instead; toggling one section (or a
 * setting changing inside another) then re-renders only sections
 * whose own props actually changed. MobX-observed state inside a
 * section still updates it through `observer`.
 */
export function settingsSectionPropsEqual(
	prev: SettingsSectionProps,
	next: SettingsSectionProps,
): boolean {
	return (
		prev.tab.type === next.tab.type &&
		prev.tab.label === next.tab.label &&
		prev.tab.icon === next.tab.icon &&
		prev.tab.iconWeight === next.tab.iconWeight &&
		prev.searchQuery === next.searchQuery &&
		prev.initialGuildId === next.initialGuildId &&
		prev.isExpanded === next.isExpanded &&
		prev.onToggleExpand === next.onToggleExpand &&
		prev.matchedItems.length === next.matchedItems.length &&
		prev.matchedItems.every((item, index) => {
			const other = next.matchedItems[index];
			return other != null && item.id === other.id && item.label === other.label;
		})
	);
}

const SettingsSection: React.FC<SettingsSectionProps> = React.memo(
	observer(
	({tab, matchedItems, searchQuery, initialGuildId, isExpanded, onToggleExpand}) => {
		const contentRef = useRef<HTMLDivElement>(null);
		const matchCount = matchedItems.length;
		const currentUserCreatedAt = Users.currentUser?.createdAt ?? null;
		useEffect(() => {
			if (contentRef.current) {
				contentRef.current.setAttribute('data-settings-section', tab.type);
			}
		}, [tab.type]);
		const InlineComponent = getInlineTabComponent(tab);
		if (!InlineComponent) {
			return null;
		}
		const accountTargetSection = tab.type === ACCOUNT_SETTINGS_TAB ? getAccountSearchTargetSection(matchedItems) : null;
		const settingsTabType = tab.type;
		return (
			<div
				ref={contentRef}
				className={styles.settingsSection}
				data-has-matches="true"
				data-flx="app.all-settings-renderer.settings-section.settings-section"
			>
				<button
					type="button"
					className={styles.sectionHeader}
					onClick={() => onToggleExpand(tab.type as UserSettingsTabType)}
					data-flx="app.all-settings-renderer.settings-section.section-header.toggle-expand.button"
				>
					<div
						className={styles.sectionTitleRow}
						data-flx="app.all-settings-renderer.settings-section.section-title-row"
					>
						<tab.icon
							className={styles.sectionIcon}
							weight={tab.iconWeight ?? 'fill'}
							data-flx="app.all-settings-renderer.settings-section.section-icon"
						/>
						<h2 className={styles.sectionTitle} data-flx="app.all-settings-renderer.settings-section.section-title">
							{tab.label}
						</h2>
						<span className={styles.matchCount} data-flx="app.all-settings-renderer.settings-section.match-count">
							<Plural
								value={matchCount}
								one="# match"
								other="# matches"
								data-flx="app.all-settings-renderer.settings-section.plural"
							/>
						</span>
						<CaretRightIcon
							size={remFromPx(16)}
							weight="bold"
							className={clsx(styles.expandIcon, isExpanded && styles.expandIconExpanded)}
							data-flx="app.all-settings-renderer.settings-section.expand-icon"
						/>
					</div>
					<div
						className={styles.matchedItemsPreview}
						data-flx="app.all-settings-renderer.settings-section.matched-items-preview"
					>
						{matchedItems.slice(0, 3).map((item) => (
							<span
								key={item.id}
								className={styles.matchPreviewChip}
								data-flx="app.all-settings-renderer.settings-section.match-preview-chip"
							>
								<span data-flx="app.all-settings-renderer.settings-section.match-preview-label">{item.label}</span>
								<SettingsItemStatusBadges
									item={item}
									userCreatedAt={currentUserCreatedAt}
									data-flx="app.all-settings-renderer.settings-section.match-preview-badges"
								/>
							</span>
						))}
						{matchCount > 3 && (
							<span
								className={styles.matchPreviewMore}
								data-flx="app.all-settings-renderer.settings-section.match-preview-more"
							>
								+{matchCount - 3}
							</span>
						)}
					</div>
				</button>
				{isExpanded && (
					<div className={styles.sectionContent} data-flx="app.all-settings-renderer.settings-section.section-content">
						{React.createElement(InlineComponent, {
							settingsTabType,
							searchQuery,
							...(accountTargetSection ? {initialSubtab: accountTargetSection} : {}),
							...(initialGuildId ? {initialGuildId} : {}),
						} as Record<string, unknown>)}
					</div>
				)}
			</div>
		);
	}),
	settingsSectionPropsEqual,
);
export const AllSettingsRenderer: React.FC<AllSettingsRendererProps> = observer(
	({searchQuery, searchResults, initialGuildId, pendingSectionId = null}) => {
		const containerRef = useRef<HTMLDivElement>(null);
		const [expandedTabs, setExpandedTabs] = useState<Set<UserSettingsTabType>>(new Set());
		const previousQueryRef = useRef<string>('');
		const [sectionReachFailure, setSectionReachFailure] = useState<string | null>(null);
		const pendingSectionIdRef = useRef(pendingSectionId);
		pendingSectionIdRef.current = pendingSectionId;
		const isSearchActive = searchQuery.trim().length > 0;
		useEffect(() => {
			if (searchQuery !== previousQueryRef.current) {
				setExpandedTabs(new Set(searchResults.map((r) => r.tab.type)));
				previousQueryRef.current = searchQuery;
			}
		}, [searchQuery, searchResults]);
		// Search reach: every matched collapsible section must
		// open (its children are unmounted while collapsed, so
		// the matched control neither highlights nor updates)
		// and the first match must land in view. Reach is
		// proven only when every matched section exists in the
		// results container and is expanded — proving only the
		// first left later matched sections collapsed with no
		// failure named, and stopping the open dispatch at
		// first proof meant a late-mounting section never even
		// received it. Retry until the deadline (tab expansion,
		// profile load), then show a named failure for the
		// first unreached section. Once proven the loop stops,
		// so a later manual collapse is not fought. The intent
		// is owned by the shared search owner (module scope):
		// clearing the query or crossing the breakpoint
		// unmounts this renderer, and a private gate/clock here
		// restarted the deadline and zeroed the counters on
		// every remount.
		const matchedSectionIds = searchResults.flatMap((result) =>
			result.matchedItems.flatMap((item) => (item.sectionId ? [item.sectionId] : [])),
		);
		const matchedSectionKey = [...new Set(matchedSectionIds)].join('\u0000');
		const hadSearchQueryRef = useRef(false);
		const searchGenerationRef = useRef(0);
		useEffect(() => {
			const owner = settingsSearchReachOwner();
			if (!searchQuery.trim()) {
				// Clear only on this instance's own
				// non-empty -> empty transition: mounting with
				// an empty query (breakpoint switch, a retained
				// duplicate copy) settled the shared intent
				// another surface was still proving, resetting
				// its deadline and counters.
				if (hadSearchQueryRef.current && searchGenerationRef.current !== 0) {
					// Scoped to this surface's generation: a
					// newer query another surface began must
					// not be settled by this empty transition.
					owner.clear(Date.now(), searchGenerationRef.current);
					setSectionReachFailure(null);
				}
				hadSearchQueryRef.current = false;
				return;
			}
			hadSearchQueryRef.current = true;
			if (matchedSectionKey === '') {
				const churned = owner.peek();
				if (churned != null && churned.query !== searchQuery) {
					// New query with no matched sections: the old
					// intent ends (expired if past its deadline,
					// else superseded) and its failure alert must
					// not stay up over the new query's results.
					owner.clear(Date.now(), churned.generation);
					setSectionReachFailure(null);
					return;
				}
				// Matched set churned to empty under the same
				// query (async index/profile load): keep the
				// intent and its deadline. The deadline timer
				// must survive the empty segment too: cleanup
				// cleared the previous segment's timer, so
				// matches that never returned left the intent
				// live forever with no named failure and no
				// expiry counter.
				if (churned == null || !owner.isLive(churned.generation)) return;
				const churnGeneration = churned.generation;
				searchGenerationRef.current = churnGeneration;
				let deadlineTimer = 0;
				const armChurnDeadline = (deadlineAtMs: number): void => {
					deadlineTimer = window.setTimeout(
						() => {
							// A duplicate surface may have extended
							// the deadline (never-seen sections)
							// after this segment armed: expiring on
							// the stale snapshot defeated the
							// extension and counted a false expiry.
							const current = owner.peek();
							if (
								current?.generation === churnGeneration &&
								owner.isLive(churnGeneration) &&
								current.deadlineAtMs > Date.now()
							) {
								armChurnDeadline(current.deadlineAtMs);
								return;
							}
							if (!owner.claim(churnGeneration, 'expired', Date.now())) return;
							setSectionReachFailure(
								settingsSectionReachFailureText(
									current?.lastSectionIds[0] ??
										churned.lastSectionIds[0] ??
										searchQuery,
									Math.max(churned.attempts, current?.attempts ?? 0),
									owner.counters(),
								),
							);
						},
						Math.max(0, deadlineAtMs - Date.now()),
					);
				};
				armChurnDeadline(churned.deadlineAtMs);
				return () => window.clearTimeout(deadlineTimer);
			}
			const sectionIds = matchedSectionKey.split('\u0000');
			const intent = owner.beginOrResume(searchQuery, sectionIds, Date.now());
			searchGenerationRef.current = intent.generation;
			if (!intent.resumed) setSectionReachFailure(null);
			if (!owner.isLive(intent.generation)) {
				// Terminated generation with the same matched
				// set (remount after a reach/expiry): nothing
				// owes proof. Re-show a settled expiry instead
				// of arming a loop whose every tick reads
				// 'reached' against a dead generation.
				if (intent.outcome === 'expired') {
					setSectionReachFailure(
						settingsSectionReachFailureText(
							sectionIds[0] ?? searchQuery,
							intent.attempts,
							owner.counters(),
							),
					);
				} else if (intent.outcome === 'reached') {
					setSectionReachFailure(null);
				}
				return;
			}
			const generation = intent.generation;
			const firstId = sectionIds[0] as string;
			let unreachedId = firstId;
			let attempts = intent.attempts;
			const finish = (expired: boolean): void => {
				// A late landing past the generation deadline is
				// an expiry, not a reach (owner.claim converts).
				const claimed = owner.claim(
					generation,
					expired ? 'expired' : 'reached',
					Date.now(),
				);
				// Stop this surface's loop even when another
				// surface claimed the generation: returning
				// with the interval armed ticked tryReach ->
				// 'reached' -> finish forever.
				window.clearInterval(timer);
				window.clearTimeout(deadlineTimer);
				if (!claimed) {
					// Another surface settled this generation:
					// mirror its outcome instead of leaving this
					// copy's stale alert (or missing failure)
					// up after the claiming surface unmounts.
					const settled = owner.peek();
					if (settled?.generation === generation && settled.outcome === 'expired') {
						setSectionReachFailure(
							settingsSectionReachFailureText(
								unreachedId,
								Math.max(attempts, settled.attempts),
								owner.counters(),
							),
						);
					} else if (settled?.generation === generation && settled.outcome === 'reached') {
						setSectionReachFailure(null);
					}
					return;
				}
				// The owner may have extended the deadline
				// (never-seen sections from a duplicate
				// surface) after this segment's snapshot:
				// judge expiry by the owner's current
				// deadline, not the stale snapshot, or a
				// reach inside the extension showed the
				// failure alert beside a reached counter.
				const currentDeadlineAtMs =
					owner.peek()?.generation === generation
						? (owner.peek()?.deadlineAtMs ?? intent.deadlineAtMs)
						: intent.deadlineAtMs;
				const actuallyExpired =
					expired || Date.now() > currentDeadlineAtMs + SETTINGS_SECTION_REACH_INTERVAL_MS;
				if (actuallyExpired) {
					setSectionReachFailure(
						settingsSectionReachFailureText(unreachedId, attempts, owner.counters()),
					);
				} else {
					// A later churn segment reaching the sections
					// clears an earlier segment's expiry alert:
					// leaving it up claimed failure for a section
					// now proven on screen.
					setSectionReachFailure(null);
				}
			};
			// 'unlanded' (all expanded, first match not in the
			// viewport) is distinct from 'unexpanded': while a
			// pending-section intent owns the scroll, landing is
			// that owner's job and the search deadline must not
			// expire as a false failure for a scroll it was
			// forbidden to perform.
			// The pending prop alone is not ownership proof:
			// once that intent settled (claimed/invalidated)
			// and no live pending intent owns the scroll, a
			// stale prop must not defer search landing to the
			// cap and expire it. A not-yet-begun intent (no
			// settled record) still owns the wait.
			const pendingOwnsScroll = (): boolean => {
				const pendingId = pendingSectionIdRef.current;
				if (pendingId == null) return false;
				const pendingOwner = settingsPendingSectionReachOwner();
				return (
					pendingOwner.hasLiveIntent() ||
					!pendingOwner.hasSettledSectionIntent(pendingId)
				);
			};
			const tryReach = (): 'reached' | 'unexpanded' | 'unlanded' => {
				if (!owner.isLive(generation)) return 'reached';
				attempts = owner.recordAttempt(generation, Date.now());
				for (const sectionId of sectionIds) dispatchSettingsSectionOpen(sectionId);
				let firstElement: HTMLElement | null = null;
				for (const sectionId of sectionIds) {
					// Reachable copy, scanning past hidden duplicates
					// of the same section in other result tabs.
					const element = findReachableSettingsSectionElement(containerRef.current, sectionId);
					if (!element) {
						unreachedId = sectionId;
						return 'unexpanded';
					}
					if (sectionId === firstId) firstElement = element;
				}
				if (firstElement == null) return 'unexpanded';
				if (pendingOwnsScroll()) {
					// A live pending-section intent owns the
					// scroll: do not scroll-fight it, but do not
					// claim landing on expansion alone either.
					// Proof is the first match actually in the
					// viewport; until then keep retrying, and
					// once the pending intent lands/consumes,
					// the next tick scrolls and proves here.
					if (!isSettingsSectionInScrollView(firstElement)) {
						unreachedId = firstId;
						return 'unlanded';
					}
					return 'reached';
				}
				const scroller = firstElement.closest('[data-settings-scroll-container]');
				if (scroller instanceof HTMLElement) {
					const top =
						scroller.scrollTop +
						(firstElement.getBoundingClientRect().top -
							scroller.getBoundingClientRect().top) -
						24;
					scroller.scrollTo({top: Math.max(0, top), behavior: 'auto'});
				} else {
					firstElement.scrollIntoView({behavior: 'auto', block: 'start'});
				}
				// Landing proof, not scroll intent: the first match
				// heading must be inside the viewport after scrolling.
				if (!isSettingsSectionInScrollView(firstElement)) {
					unreachedId = firstId;
					return 'unlanded';
				}
				return 'reached';
			};
			const frame = window.requestAnimationFrame(() => {
				if (tryReach() === 'reached') finish(false);
			});
			const timer = window.setInterval(() => {
				if (tryReach() === 'reached') finish(false);
			}, SETTINGS_SECTION_REACH_INTERVAL_MS);
			// Deadline, with a bounded wait while the pending
			// owner holds the scroll: recheck each interval
			// until it consumes or the intent cap
			// (anchor + 2*deadline) passes, then expire by name.
			// Expiring at the first deadline while forbidden to
			// scroll named a failure the search never had a
			// chance to prevent; waiting unbounded would let a
			// stuck pending intent postpone it forever.
			let deadlineTimer = 0;
			const armDeadline = (delayMs: number): void => {
				deadlineTimer = window.setTimeout(() => {
					// Deadline extension by a duplicate surface
					// (never-seen sections) after this segment
					// armed: re-arm to the owner's current
					// deadline instead of expiring inside the
					// extension on the stale snapshot.
					const current = owner.peek();
					if (
						current?.generation === generation &&
						owner.isLive(generation) &&
						current.deadlineAtMs > Date.now() + SETTINGS_SECTION_REACH_INTERVAL_MS
					) {
						armDeadline(current.deadlineAtMs - Date.now());
						return;
					}
					const outcome = tryReach();
					if (outcome === 'reached') {
						finish(false);
						return;
					}
					const capAtMs =
						intent.startedAtMs + 2 * SETTINGS_SECTION_REACH_DEADLINE_MS;
					if (outcome === 'unlanded' && pendingOwnsScroll() && Date.now() < capAtMs) {
						armDeadline(SETTINGS_SECTION_REACH_INTERVAL_MS);
						return;
					}
					finish(true);
				}, delayMs);
			};
			armDeadline(Math.max(0, intent.deadlineAtMs - Date.now()));
			return () => {
				window.cancelAnimationFrame(frame);
				window.clearInterval(timer);
				window.clearTimeout(deadlineTimer);
				// No abandonment on unmount/churn: the shared
				// owner keeps the intent, anchor and counters for
				// the next segment/surface. Query clear and query
				// change settle it in the owner.
			};
		}, [searchQuery, matchedSectionKey]);
		useEffect(() => {
			if (!searchQuery.trim() || !containerRef.current) {
				clearHighlights();
				return;
			}
			const timer = setTimeout(() => {
				if (!containerRef.current) return;
				const allRanges: Array<Range> = [];
				const sections = containerRef.current.querySelectorAll('[data-settings-section]');
				for (const section of sections) {
					if (!(section instanceof HTMLElement)) continue;
					const ranges = createRangesForSection(section, searchQuery);
					if (ranges.length > 0) {
						allRanges.push(...ranges);
					}
				}
				setHighlightRanges(allRanges);
			}, 50);
			return () => {
				clearTimeout(timer);
				clearHighlights();
			};
		}, [searchQuery, expandedTabs]);
		const handleToggleExpand = useCallback((tabType: UserSettingsTabType) => {
			setExpandedTabs((prev) => {
				const next = new Set(prev);
				if (next.has(tabType)) {
					next.delete(tabType);
				} else {
					next.add(tabType);
				}
				return next;
			});
		}, []);
		if (!isSearchActive) {
			return null;
		}
		if (searchResults.length === 0) {
			return (
				<div className={styles.emptyState} data-flx="app.all-settings-renderer.empty-state">
					<div className={styles.emptyStateContent} data-flx="app.all-settings-renderer.empty-state-content">
						<div className={styles.emptyStateTitle} data-flx="app.all-settings-renderer.empty-state-title">
							<Trans>No settings found</Trans>
						</div>
						<p className={styles.emptyStateDescription} data-flx="app.all-settings-renderer.empty-state-description">
							<Trans>Try searching for something like "theme", "notifications", or "privacy"</Trans>
						</p>
					</div>
				</div>
			);
		}
		const resultCount = searchResults.reduce((acc, result) => acc + result.matchedItems.length, 0);
		const categoryCount = searchResults.length;
		return (
			<div
				ref={containerRef}
				className={styles.searchResultsContainer}
				data-flx="app.all-settings-renderer.search-results-container"
			>
				{sectionReachFailure != null && (
				<p role="alert" data-flx="app.all-settings-renderer.section-reach-failure">
					{sectionReachFailure}
				</p>
			)}
			<div className={styles.resultsHeader} data-flx="app.all-settings-renderer.results-header">
					<Trans>
						Found{' '}
						<Plural value={resultCount} one="# result" other="# results" data-flx="app.all-settings-renderer.plural" />{' '}
						in{' '}
						<Plural
							value={categoryCount}
							one="# category"
							other="# categories"
							data-flx="app.all-settings-renderer.plural--2"
						/>
					</Trans>
				</div>
				{searchResults.map((result) => (
					<SettingsSection
						key={result.tab.type}
						tab={result.tab}
						matchedItems={result.matchedItems}
						searchQuery={searchQuery}
						initialGuildId={initialGuildId}
						isExpanded={expandedTabs.has(result.tab.type)}
						onToggleExpand={handleToggleExpand}
						data-flx="app.all-settings-renderer.settings-section"
					/>
				))}
			</div>
		);
	},
);
