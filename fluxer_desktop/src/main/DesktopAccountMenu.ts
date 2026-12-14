// SPDX-License-Identifier: AGPL-3.0-or-later

import {createChildLogger} from '@electron/common/Logger';
import type {AccountMenuActionPayload, AccountMenuRuntimeStatePayload} from '@electron/common/Types';
import {getAccountEngineLabels, getAccountEngineSummaries} from '@electron/main/AccountEngineHost';
import {buildAccountMenuEntries, buildAccountMenuItems} from '@electron/main/AccountMenu';
import {t} from '@electron/main/MainI18n';
import {app, type BrowserWindow} from 'electron';

/**
 * Account-switcher menu controller (macOS dock menu + jump-list /
 * deep-link account switcher). The portable build has no system
 * tray: close always quits, and there are no tray settings. This
 * module only owns the account menu items, the renderer action
 * bridge for switch/open-account-switcher, the streamer's
 * hide-personal-information flag that labels those items, and the
 * File > Exit quit path.
 */

const logger = createChildLogger('DesktopAccountMenu');

interface DesktopAccountMenuController {
	createWindow: () => BrowserWindow;
	getMainWindow: () => BrowserWindow | null;
	setQuitting: (quitting: boolean) => void;
	showWindow: () => void;
}

let controller: DesktopAccountMenuController | null = null;
let pendingActionFlush: NodeJS.Timeout | null = null;
let actionBridgeWebContentsId: number | null = null;
let forcedExitTimer: NodeJS.Timeout | null = null;
let pendingActions: Array<AccountMenuActionPayload> = [];
let hidePersonalInformation = false;

const MAX_PENDING_ACTIONS = 16;
const FORCED_EXIT_DELAY_MS = 5000;
const LINUX_MENU_ACTION_DELAY_MS = 25;

const privacyListeners = new Set<() => void>();

export function onAccountMenuPrivacyChange(listener: () => void): () => void {
	privacyListeners.add(listener);
	return () => privacyListeners.delete(listener);
}

export function updateAccountMenuRuntimeState(
	update: Partial<AccountMenuRuntimeStatePayload>,
	webContentsId?: number,
): void {
	if (webContentsId !== undefined) {
		actionBridgeWebContentsId = webContentsId;
	}
	if (
		typeof update.hidePersonalInformation === 'boolean' &&
		update.hidePersonalInformation !== hidePersonalInformation
	) {
		hidePersonalInformation = update.hidePersonalInformation;
		for (const listener of Array.from(privacyListeners)) listener();
	}
	schedulePendingActionFlush();
}

function schedulePendingActionFlush(): void {
	if (pendingActionFlush) return;
	pendingActionFlush = setTimeout(() => {
		pendingActionFlush = null;
		flushPendingActions();
	}, 0);
	pendingActionFlush.unref?.();
}

function getLiveMainWindow(): BrowserWindow | null {
	const mainWindow = controller?.getMainWindow();
	if (!mainWindow || mainWindow.isDestroyed()) {
		return null;
	}
	return mainWindow;
}

function canSendAction(mainWindow: BrowserWindow): boolean {
	const {webContents} = mainWindow;
	return (
		!webContents.isDestroyed() &&
		actionBridgeWebContentsId === webContents.id &&
		!webContents.isLoadingMainFrame() &&
		Boolean(webContents.getURL())
	);
}

function sendAction(mainWindow: BrowserWindow, payload: AccountMenuActionPayload): boolean {
	try {
		mainWindow.webContents.send('account-menu-action', payload);
		return true;
	} catch (error) {
		logger.warn('Failed to send account menu action to renderer', {action: payload.action, error});
		return false;
	}
}

function queueAction(payload: AccountMenuActionPayload): void {
	pendingActions.push(payload);
	if (pendingActions.length > MAX_PENDING_ACTIONS) {
		const dropped = pendingActions.shift();
		logger.warn('Dropped oldest pending account menu action because the renderer bridge is not ready', {
			action: dropped?.action,
			limit: MAX_PENDING_ACTIONS,
		});
	}
	const mainWindow = getLiveMainWindow();
	if (!mainWindow) {
		ensureMainWindowVisible();
		return;
	}
	mainWindow.webContents.once('did-finish-load', schedulePendingActionFlush);
}

function flushPendingActions(): void {
	if (pendingActions.length === 0) return;
	const mainWindow = getLiveMainWindow();
	if (!mainWindow || !canSendAction(mainWindow)) return;
	const actions = pendingActions;
	pendingActions = [];
	for (let index = 0; index < actions.length; index += 1) {
		const action = actions[index];
		if (!sendAction(mainWindow, action)) {
			pendingActions.unshift(...actions.slice(index));
			return;
		}
	}
}

function dispatchAction(payload: AccountMenuActionPayload): void {
	const mainWindow = getLiveMainWindow();
	if (!mainWindow || !canSendAction(mainWindow)) {
		logger.debug('Queueing account menu action until the renderer bridge is ready', {action: payload.action});
		queueAction(payload);
		return;
	}
	if (!sendAction(mainWindow, payload)) {
		queueAction(payload);
	}
}

function ensureMainWindowVisible(): void {
	if (!controller) return;
	const mainWindow = controller.getMainWindow();
	if (!mainWindow || mainWindow.isDestroyed()) {
		controller.createWindow();
	}
	controller.showWindow();
}

function requestAccountSwitch(accountKey: string): void {
	ensureMainWindowVisible();
	dispatchAction({action: 'switch-account', accountKey});
}

export function requestAccountSwitcher(): void {
	ensureMainWindowVisible();
	dispatchAction({action: 'open-account-switcher'});
}

function runMenuAction(action: () => void): void {
	const run = (): void => {
		try {
			action();
		} catch (error) {
			logger.error('Account menu action failed', {error});
		}
	};
	if (process.platform !== 'linux') {
		run();
		return;
	}
	const timeout = setTimeout(run, LINUX_MENU_ACTION_DELAY_MS);
	timeout.unref?.();
}

export function buildAccountSwitchMenuItems(): Array<Electron.MenuItemConstructorOptions> {
	const entries = buildAccountMenuEntries(getAccountEngineLabels(), getAccountEngineSummaries(), t, {
		hidePersonalInformation,
	});
	return buildAccountMenuItems(
		entries,
		{
			switchAccount: (accountKey) => runMenuAction(() => requestAccountSwitch(accountKey)),
			openAccountSwitcher: () => runMenuAction(requestAccountSwitcher),
		},
		t,
	);
}

function armForcedExit(): void {
	if (forcedExitTimer) return;
	forcedExitTimer = setTimeout(() => {
		logger.warn('Quit did not complete before the forced-exit timeout', {
			timeoutMs: FORCED_EXIT_DELAY_MS,
		});
		app.exit(0);
	}, FORCED_EXIT_DELAY_MS);
	forcedExitTimer.unref?.();
}

/** File > Exit: quit for real (no tray residence to hide into). */
export function quitFromMenu(): void {
	controller?.setQuitting(true);
	destroyDesktopAccountMenu();
	app.quit();
	armForcedExit();
}

export function initializeDesktopAccountMenu(nextController: DesktopAccountMenuController): void {
	controller = nextController;
}

export function destroyDesktopAccountMenu(): void {
	controller = null;
	actionBridgeWebContentsId = null;
	pendingActions = [];
	if (pendingActionFlush) {
		clearTimeout(pendingActionFlush);
		pendingActionFlush = null;
	}
}
