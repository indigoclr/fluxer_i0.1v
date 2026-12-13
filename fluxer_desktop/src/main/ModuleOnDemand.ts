// SPDX-License-Identifier: AGPL-3.0-or-later

import type {DesktopModuleEnsureResult} from '@fluxer/desktop_ipc/src/ModuleContract';
import {DesktopModuleEnsureStatus, isDesktopModuleName} from '@fluxer/desktop_ipc/src/ModuleContract';

// On-demand module downloads were removed with the official update system
// (2026-12-14). The IPC contract stays so renderer callers (fonts, camera
// effects, source maps) degrade to "unavailable" instead of erroring, but
// nothing is ever fetched: only bundled/installed local modules can load.

class UnknownDesktopModuleRequestError extends Error {
	public constructor() {
		super('The renderer requested a module with an unusable name');
		this.name = 'UnknownDesktopModuleRequestError';
	}
}

export async function ensureDesktopModule(moduleName: unknown): Promise<DesktopModuleEnsureResult> {
	if (!isDesktopModuleName(moduleName)) {
		throw new UnknownDesktopModuleRequestError();
	}
	return {module: moduleName, status: DesktopModuleEnsureStatus.DISABLED};
}
