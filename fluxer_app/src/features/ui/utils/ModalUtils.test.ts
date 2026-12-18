// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it, vi} from 'vitest';
vi.mock('@app/features/accessibility/state/Accessibility', () => ({default: {useReducedMotion: false}}));
vi.mock('@app/features/ui/commands/ModalCommands', () => ({pop: vi.fn(), popWithKey: vi.fn()}));
vi.mock('@app/features/ui/overlay/PortalHostContext', () => ({usePortalHost: () => null}));
vi.mock('@app/features/ui/state/LayerManager', () => ({default: {addLayer: vi.fn(), removeLayer: vi.fn()}}));
vi.mock('@app/features/ui/state/MobileLayout', () => ({default: {enabled: false}}));
vi.mock('@app/features/ui/state/Modal', () => ({default: {getKeyAtStackIndex: () => null}}));

import {watchBackdropActivation} from './ModalUtils';

describe('watchBackdropActivation disposal', () => {
	it('disposing one watcher twice does not detach another watcher', () => {
		const ownerDocument = {
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
		} as unknown as Document;
		const releaseA = watchBackdropActivation(ownerDocument);
		const releaseB = watchBackdropActivation(ownerDocument);
		expect(ownerDocument.addEventListener).toHaveBeenCalledTimes(4);
		releaseA();
		releaseA();
		expect(ownerDocument.removeEventListener).not.toHaveBeenCalled();
		releaseB();
		expect(ownerDocument.removeEventListener).toHaveBeenCalledTimes(4);
	});
});
