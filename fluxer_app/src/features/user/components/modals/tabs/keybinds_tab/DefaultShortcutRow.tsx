// SPDX-License-Identifier: AGPL-3.0-or-later

import GlobalShortcuts from '@app/features/input/state/GlobalShortcuts';
import Keybind, {type KeybindCommand, type KeybindConfig} from '@app/features/input/state/InputKeybind';
import {CheckboxItem} from '@app/features/ui/action_menu/ContextMenu';
import {EditSimpleIcon, MoreOptionsVerticalIcon, RetryIcon} from '@app/features/ui/action_menu/ContextMenuIcons';
import {MenuGroup} from '@app/features/ui/action_menu/MenuGroup';
import {MenuItem} from '@app/features/ui/action_menu/MenuItem';
import * as ContextMenuCommands from '@app/features/ui/commands/ContextMenuCommands';
import styles from '@app/features/user/components/modals/tabs/KeybindsTab.module.css';
import {getCustomKeybindActionLabel} from '@app/features/user/components/modals/tabs/keybinds_tab/AssignableActionOptions';
import {DefaultShortcutChipList} from '@app/features/user/components/modals/tabs/keybinds_tab/DefaultShortcutChipList';
import {SystemShortcutRowHint} from '@app/features/user/components/modals/tabs/keybinds_tab/SystemShortcutRowHint';
import {
	chipsForDefaultEntry,
	getRowActions,
	isShortcutMergePair,
	type ShortcutRowModel,
} from '@app/features/user/components/modals/tabs/keybinds_tab/shared';
import {msg} from '@lingui/core/macro';
import {useLingui} from '@lingui/react/macro';
import type React from 'react';
import {useCallback} from 'react';

const SET_KEYBIND_DESCRIPTOR = msg({
	message: 'Set keybind',
	comment: 'Short label in the keybinds tab. Keep it concise.',
});
const CLEAR_ASSIGNMENT_DESCRIPTOR = msg({
	message: 'Clear assignment',
	comment: 'Button or menu action label in the keybinds tab. Removes the assignment, leaving it unassigned.',
});
const ADD_ANOTHER_KEYBIND_DESCRIPTOR = msg({
	message: 'Add another keybind',
	comment: 'Button or menu action label in the keybinds tab. Keep it concise.',
});
const CLEAR_ASSIGNMENT_FOR_DESCRIPTOR = msg({
	message: 'Clear assignment for "{label}"',
	comment: 'Button or menu action label in the keybinds tab. Preserve {label}; it is inserted by code.',
});
const SET_KEYBIND_FOR_DESCRIPTOR = msg({
	message: 'Set keybind for "{label}"',
	comment: 'Label in the keybinds tab. Preserve {label}; it is inserted by code.',
});
const MORE_OPTIONS_DESCRIPTOR = msg({
	message: 'More keybind options',
	comment: 'Short label in the keybinds tab. Keep it concise.',
});
const GLOBAL_DESCRIPTOR = msg({
	message: 'Global keybind',
	comment: 'Toggle in the keybinds tab. When on, the shortcut works even when Fluxer is not focused.',
});
const RESTORE_DEFAULT_DESCRIPTOR = msg({
	message: 'Restore default keybind',
	comment: 'Button or menu action label in the keybinds tab. Brings back the default assignment.',
});

export const DefaultShortcutRow: React.FC<{
	row: ShortcutRowModel;
	assignedActions: ReadonlySet<KeybindCommand>;
}> = ({row, assignedActions}) => {
	const {i18n} = useLingui();
	const actions = getRowActions(row);
	const assignable = actions.every((action) => !action.informationalOnly);
	const chipsFor = useCallback(
		(entry: KeybindConfig): Array<string> => {
			if (entry.informationalOnly) return chipsForDefaultEntry(i18n, entry);
			const combos = Keybind.getActiveCombosForAction(entry.action);
			return combos.length > 0 ? chipsForDefaultEntry(i18n, entry, combos) : [];
		},
		[i18n],
	);
	const openRowMenu = useCallback(
		(event: React.MouseEvent<HTMLButtonElement>) => {
			ContextMenuCommands.openFromEvent(event, ({onClose}) => {
				const perAction = actions.map((action) => ({
					action,
					label: getCustomKeybindActionLabel(i18n, action.action, action.label),
					hasCustomBinding: Keybind.getPrimaryCustomKeybind(action.action) !== null,
					hasDefaultAssignment: Keybind.hasDefaultAssignment(action.action),
					defaultCleared: Keybind.isDefaultAssignmentCleared(action.action),
				}));
				const globalAction =
					actions.length === 1 &&
					(perAction[0].hasCustomBinding ||
						(perAction[0].hasDefaultAssignment && !perAction[0].defaultCleared)) &&
					!GlobalShortcuts.isPortalBackend &&
					Keybind.isActionGlobalCapable(actions[0].action)
						? actions[0].action
						: null;
				return (
					<>
						{globalAction ? (
							<MenuGroup data-flx="user.keybinds-tab.open-row-menu.global-menu-group">
								<CheckboxItem
									checked={Keybind.isActionGlobal(globalAction)}
									onCheckedChange={(value) => Keybind.setActionGlobal(globalAction, value)}
									closeOnChange
									data-flx="user.keybinds-tab.open-row-menu.checkbox-item.global"
								>
									{i18n._(GLOBAL_DESCRIPTOR)}
								</CheckboxItem>
							</MenuGroup>
						) : null}
						{perAction.map(({action, label, hasCustomBinding, hasDefaultAssignment, defaultCleared}) => (
							<MenuGroup key={action.action} data-flx="user.keybinds-tab.open-row-menu.menu-group">
								<MenuItem
									icon={<EditSimpleIcon size={16} data-flx="user.keybinds-tab.open-row-menu.edit-icon" />}
									onClick={() => {
										onClose();
										Keybind.addCustomKeybindForAction(action.action);
									}}
									data-flx="user.keybinds-tab.open-row-menu.menu-item.set"
								>
									{perAction.length === 1
										? i18n._(hasCustomBinding ? ADD_ANOTHER_KEYBIND_DESCRIPTOR : SET_KEYBIND_DESCRIPTOR)
										: i18n._(SET_KEYBIND_FOR_DESCRIPTOR, {label})}
								</MenuItem>
								{hasCustomBinding || (hasDefaultAssignment && !defaultCleared) ? (
									<MenuItem
										icon={<RetryIcon size={16} data-flx="user.keybinds-tab.open-row-menu.retry-icon" />}
										danger
										onClick={() => {
											onClose();
											// Records the clear so a default
											// assignment stays unassigned.
											Keybind.clearKeybindAssignment(action.action);
										}}
										data-flx="user.keybinds-tab.open-row-menu.menu-item.clear"
									>
										{perAction.length === 1
											? i18n._(CLEAR_ASSIGNMENT_DESCRIPTOR)
											: i18n._(CLEAR_ASSIGNMENT_FOR_DESCRIPTOR, {label})}
									</MenuItem>
								) : null}
								{defaultCleared ? (
									<MenuItem
										icon={<RetryIcon size={16} data-flx="user.keybinds-tab.open-row-menu.retry-icon--2" />}
										onClick={() => {
											onClose();
											Keybind.removeCustomKeybindsForAction(action.action);
										}}
										data-flx="user.keybinds-tab.open-row-menu.menu-item.restore-default"
									>
										{i18n._(RESTORE_DEFAULT_DESCRIPTOR)}
									</MenuItem>
								) : null}
							</MenuGroup>
						))}
					</>
				);
			});
		},
		[actions, i18n],
	);
	const menuButton = assignable ? (
		<button
			type="button"
			className={styles.dotsButton}
			onClick={openRowMenu}
			aria-label={i18n._(MORE_OPTIONS_DESCRIPTOR)}
			data-flx="user.keybinds-tab.default-shortcut-row.dots-button.open-row-menu"
		>
			<MoreOptionsVerticalIcon size={18} data-flx="user.keybinds-tab.default-shortcut-row.more-options-icon" />
		</button>
	) : null;
	if (isShortcutMergePair(row)) {
		const [a, b] = row;
		return (
			<div className={styles.defaultRow} data-flx="user.keybinds-tab.default-shortcut-row.default-row">
				<div className={styles.defaultLabel} data-flx="user.keybinds-tab.default-shortcut-row.default-label">
					{a.label}
				</div>
				<div className={styles.defaultRowActions} data-flx="user.keybinds-tab.default-shortcut-row.actions">
					<div className={styles.defaultChipsMerged} data-flx="user.keybinds-tab.default-shortcut-row.chips-merged">
						<DefaultShortcutChipList
							chips={chipsFor(a)}
							overridden={false}
							disabled={!assignedActions.has(a.action)}
							data-flx="user.keybinds-tab.default-shortcut-row.chip-list"
						/>
						<DefaultShortcutChipList
							chips={chipsFor(b)}
							overridden={false}
							disabled={!assignedActions.has(b.action)}
							data-flx="user.keybinds-tab.default-shortcut-row.chip-list--2"
						/>
					</div>
					{menuButton}
				</div>
			</div>
		);
	}
	const entry = row;
	return (
		<div className={styles.defaultRow} data-flx="user.keybinds-tab.default-shortcut-row.default-row--2">
			<div className={styles.defaultLabel} data-flx="user.keybinds-tab.default-shortcut-row.default-label--2">
				{entry.label}
				<SystemShortcutRowHint action={entry.action} data-flx="user.keybinds-tab.default-shortcut-row.hint" />
			</div>
			<div className={styles.defaultRowActions} data-flx="user.keybinds-tab.default-shortcut-row.actions--2">
				<DefaultShortcutChipList
					chips={chipsFor(entry)}
					overridden={false}
					disabled={!entry.informationalOnly && !assignedActions.has(entry.action)}
					data-flx="user.keybinds-tab.default-shortcut-row.chip-list--3"
				/>
				{menuButton}
			</div>
		</div>
	);
};
