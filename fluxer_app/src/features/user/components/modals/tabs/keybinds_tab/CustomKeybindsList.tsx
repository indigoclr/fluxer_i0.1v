// SPDX-License-Identifier: AGPL-3.0-or-later

import {ConfirmModal} from '@app/features/app/components/dialogs/ConfirmModal';
import Keybind, {type KeybindCommand} from '@app/features/input/state/InputKeybind';
import {resolveKeybindCommand} from '@app/features/input/state/input_keybind/KeybindCommands';
import {findKeybindConflicts, isBuiltinDisableMarker} from '@app/features/input/state/KeybindResolution';
import {remFromPx} from '@app/features/theme/layout/RemFromPx';
import {RetryIcon} from '@app/features/ui/action_menu/ContextMenuIcons';
import {Button} from '@app/features/ui/button/Button';
import * as ModalCommands from '@app/features/ui/commands/ModalCommands';
import {modal} from '@app/features/ui/commands/ModalCommands';
import {Switch} from '@app/features/ui/components/form/FormSwitch';
import styles from '@app/features/user/components/modals/tabs/KeybindsTab.module.css';
import {getCustomKeybindActionLabelMap} from '@app/features/user/components/modals/tabs/keybinds_tab/AssignableActionOptions';
import {CustomKeybindRow} from '@app/features/user/components/modals/tabs/keybinds_tab/CustomKeybindRow';
import {comboMatchesQuery, normalizeQuery} from '@app/features/user/components/modals/tabs/keybinds_tab/shared';
import {
	CUSTOM_SHORTCUTS_DESCRIPTOR,
	SYNC_SHORTCUTS_DESCRIPTOR as SYNC_SHORTCUTS_ACROSS_DEVICES_DESCRIPTOR,
} from '@app/features/user/utils/UserMessageDescriptors';
import {isKeybindActionVisible} from '@app/features/voice/studio/StudioSendPolicy';
import {msg} from '@lingui/core/macro';
import {Trans, useLingui} from '@lingui/react/macro';
import {PlusIcon} from '@phosphor-icons/react';
import {observer} from 'mobx-react-lite';
import type React from 'react';
import {useMemo} from 'react';

const UNASSIGNED_2_DESCRIPTOR = msg({
	message: '(unassigned)',
	comment: 'Short label in the keybinds tab. Keep it concise.',
});
const CLEAR_ALL_ASSIGNMENTS_DESCRIPTOR = msg({
	message: 'Clear all assignments?',
	comment: 'Confirmation prompt in the keybinds tab.',
});
const THIS_REMOVES_EVERY_ASSIGNMENT_DESCRIPTOR = msg({
	message: 'This removes every keybind assignment. All actions become unassigned. This cannot be undone.',
	comment: 'Confirmation description in the keybinds tab. Keep the tone plain and specific.',
});
const CLEAR_ALL_DESCRIPTOR = msg({
	message: 'Clear all',
	comment: 'Button label in the keybinds tab. Clears every keybind assignment.',
});

const SHORTCUTS_ARE_PAUSED_WHILE_RECORDING_DESCRIPTOR = msg({
	message: 'Keybinds are paused while recording.',
	comment: 'Short helper text in the keybinds tab.',
});
function resolveActionLabel(labelByAction: ReadonlyMap<KeybindCommand, string>, action: string | null): string | null {
	const resolved = resolveKeybindCommand(action);
	if (resolved === null) {
		return action;
	}
	return labelByAction.get(resolved) ?? resolved;
}

export const CustomKeybindsList: React.FC<{searchQuery: string}> = observer(({searchQuery}) => {
	const {i18n} = useLingui();
	const allCustomKeybinds = Keybind.getCustomKeybinds();
	const customKeybinds = useMemo(
		() =>
			allCustomKeybinds.filter((entry) => {
				if (isBuiltinDisableMarker(entry)) return false;
				const action = resolveKeybindCommand(entry.action);
				// Hidden gate assignments stay saved, just not shown.
				// A saved legacy track-move assignment is the exception:
				// track order is fixed and it does nothing, so it is
				// listed (labelled unavailable) for individual removal
				// instead of being silently kept forever.
				return action == null || isKeybindActionVisible(action) || action === 'studio_mixer_track_move';
			}),
		[allCustomKeybinds],
	);
	const syncAcrossDevices = Keybind.getSyncAcrossDevices();
	const labelByAction = getCustomKeybindActionLabelMap(i18n, Keybind.getDefaults());
	const normalized = normalizeQuery(searchQuery);
	const filteredKeybinds = useMemo(() => {
		if (!normalized) return customKeybinds;
		return customKeybinds.filter((entry) => {
			const label = resolveActionLabel(labelByAction, entry.action) ?? '';
			if (label.toLowerCase().includes(normalized)) return true;
			return comboMatchesQuery(i18n, entry.combo, normalized);
		});
	}, [customKeybinds, labelByAction, normalized, i18n, i18n.locale]);
	const conflictLabels = useMemo(
		() =>
			// All custom entries, including disable markers and
			// hidden-action assignments: a marker suppresses its
			// default (no false conflict) and a hidden assignment
			// still really conflicts with a visible one.
			findKeybindConflicts(allCustomKeybinds, Keybind.getDefaults(), (action) =>
				resolveActionLabel(labelByAction, action) ?? i18n._(UNASSIGNED_2_DESCRIPTOR),
			),
		[allCustomKeybinds, labelByAction, i18n],
	);
	const handleAdd = () => {
		Keybind.addCustomKeybind();
	};
	const handleResetAll = () => {
		ModalCommands.push(
			modal(() => (
				<ConfirmModal
					title={i18n._(CLEAR_ALL_ASSIGNMENTS_DESCRIPTOR)}
					description={i18n._(THIS_REMOVES_EVERY_ASSIGNMENT_DESCRIPTOR)}
					primaryText={i18n._(CLEAR_ALL_DESCRIPTOR)}
					primaryVariant="danger"
					onPrimary={() => {
						// Clear all means all: every custom assignment
						// (including hidden-action and legacy ones) is
						// removed and every default assignment is
						// recorded unassigned, exactly as confirmed.
						Keybind.resetCustomKeybinds();
					}}
					data-flx="user.keybinds-tab.handle-reset-all.confirm-modal"
				/>
			)),
		);
	};
	const hasAnyAssignments =
		allCustomKeybinds.some((entry) => !isBuiltinDisableMarker(entry)) ||
		Keybind.getDefaults().some(
			(config) =>
				!config.informationalOnly &&
				Keybind.hasDefaultAssignment(config.action) &&
				!Keybind.isDefaultAssignmentCleared(config.action),
		);
	let customList: React.ReactNode;
	if (customKeybinds.length === 0) {
		customList = (
			<div className={styles.emptyState} data-flx="user.keybinds-tab.custom-keybinds-list.empty-state">
				<Trans>No keybinds assigned yet. Add one to build your own.</Trans>
			</div>
		);
	} else if (filteredKeybinds.length === 0) {
		customList = (
			<div className={styles.emptyState} data-flx="user.keybinds-tab.custom-keybinds-list.empty-state--2">
				<Trans>No custom keybinds match that search.</Trans>
			</div>
		);
	} else {
		customList = filteredKeybinds.map((entry) => (
			<CustomKeybindRow
				key={entry.id}
				entry={entry}
				conflictLabel={conflictLabels.get(entry.id) ?? null}
				onRemove={() => Keybind.removeCustomKeybind(entry.id)}
				data-flx="user.keybinds-tab.custom-keybinds-list.custom-keybind-row"
			/>
		));
	}
	return (
		<div className={styles.customSection} data-flx="user.keybinds-tab.custom-keybinds-list.custom-section">
			<div className={styles.customHeader} data-flx="user.keybinds-tab.custom-keybinds-list.custom-header">
				<div className={styles.customHeaderText} data-flx="user.keybinds-tab.custom-keybinds-list.custom-header-text">
					<h3 className={styles.customTitle} data-flx="user.keybinds-tab.custom-keybinds-list.custom-title">
						{i18n._(CUSTOM_SHORTCUTS_DESCRIPTOR)}
					</h3>
					<p className={styles.customSubtitle} data-flx="user.keybinds-tab.custom-keybinds-list.custom-subtitle">
						{i18n._(SHORTCUTS_ARE_PAUSED_WHILE_RECORDING_DESCRIPTOR)}
					</p>
				</div>
				<div
					className={styles.customHeaderActions}
					data-flx="user.keybinds-tab.custom-keybinds-list.custom-header-actions"
				>
					{hasAnyAssignments ? (
						<Button
							variant="secondary"
							small
							type="button"
							onClick={handleResetAll}
							leftIcon={<RetryIcon size={14} data-flx="user.keybinds-tab.custom-keybinds-list.retry-icon" />}
							data-flx="user.keybinds-tab.custom-keybinds-list.button.reset-all"
						>
							<Trans>Clear all assignments</Trans>
						</Button>
					) : null}
					<Button
						variant="primary"
						small
						type="button"
						onClick={handleAdd}
						leftIcon={
							<PlusIcon
								size={remFromPx(14)}
								weight="bold"
								data-flx="user.keybinds-tab.custom-keybinds-list.plus-icon"
							/>
						}
						data-flx="user.keybinds-tab.custom-keybinds-list.button.add"
					>
						<Trans>Add keybind</Trans>
					</Button>
				</div>
			</div>
			<div className={styles.shortcutOptions} data-flx="user.keybinds-tab.custom-keybinds-list.shortcut-options">
				<Switch
					className={styles.shortcutOption}
					label={i18n._(SYNC_SHORTCUTS_ACROSS_DEVICES_DESCRIPTOR)}
					value={syncAcrossDevices}
					onChange={(value) => Keybind.setSyncAcrossDevices(value)}
					compact
					data-flx="user.keybinds-tab.custom-keybinds-list.switch.set-sync-across-devices"
				/>
			</div>
			<div className={styles.customList} data-flx="user.keybinds-tab.custom-keybinds-list.custom-list">
				{customList}
			</div>
		</div>
	);
});
