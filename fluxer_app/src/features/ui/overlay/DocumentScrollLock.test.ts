// SPDX-License-Identifier: AGPL-3.0-or-later

import {describe, expect, it, vi} from 'vitest';
import {acquireDocumentScrollLock, getDocumentScrollLockCount} from './DocumentScrollLock';

interface FakeStyle {
	overflow: string;
	position: string;
	top: string;
	width: string;
	paddingLeft: string;
	paddingRight: string;
	overscrollBehavior: string;
	properties: Map<string, string>;
	getPropertyValue: (name: string) => string;
	setProperty: (name: string, value: string) => void;
	removeProperty: (name: string) => void;
}

function fakeStyle(): FakeStyle {
	const properties = new Map<string, string>();
	return {
		overflow: '',
		position: '',
		top: '',
		width: '',
		paddingLeft: '',
		paddingRight: '',
		overscrollBehavior: '',
		properties,
		getPropertyValue: (name) => properties.get(name) ?? '',
		setProperty: (name, value) => {
			properties.set(name, value);
		},
		removeProperty: (name) => {
			properties.delete(name);
		},
	};
}

function fakeDocument({scrollbarWidth = 15, scrollY = 0, dir = ''} = {}) {
	const scrollTo = vi.fn();
	const doc = {
		dir,
		body: {style: fakeStyle()},
		documentElement: {style: fakeStyle(), clientWidth: 1000 - scrollbarWidth},
		defaultView: {innerWidth: 1000, scrollY, scrollTo},
	};
	return {doc: doc as unknown as Document, body: doc.body.style, root: doc.documentElement.style, scrollTo};
}

describe('DocumentScrollLock single owner', () => {
	it('locks body and documentElement and restores originals on last release', () => {
		const {doc, body, root} = fakeDocument();
		body.overflow = 'auto';
		const release = acquireDocumentScrollLock(doc);
		expect(body.overflow).toBe('hidden');
		expect(root.overflow).toBe('hidden');
		expect(root.overscrollBehavior).toBe('none');
		expect(body.paddingRight).toBe('15px');
		expect(getDocumentScrollLockCount(doc)).toBe(1);
		release();
		expect(body.overflow).toBe('auto');
		expect(root.overflow).toBe('');
		expect(root.overscrollBehavior).toBe('');
		expect(body.paddingRight).toBe('');
		expect(getDocumentScrollLockCount(doc)).toBe(0);
	});

	it('sheet first, settings modal above, sheet closes: modal lock survives', () => {
		// Regression: each surface used to save/restore on its own, so the
		// sheet closing restored the pre-sheet unlocked styles over the
		// still-open settings modal and nothing re-applied the lock.
		const {doc, body, root} = fakeDocument({scrollY: 120});
		const releaseSheet = acquireDocumentScrollLock(doc, {pinBody: true});
		expect(body.position).toBe('fixed');
		expect(body.top).toBe('-120px');
		const releaseSettings = acquireDocumentScrollLock(doc);
		releaseSheet();
		// Unpinned, but still locked by the settings modal hold.
		expect(body.position).toBe('');
		expect(body.top).toBe('');
		expect(body.overflow).toBe('hidden');
		expect(root.overflow).toBe('hidden');
		expect(getDocumentScrollLockCount(doc)).toBe(1);
		releaseSettings();
		expect(body.overflow).toBe('');
		expect(root.overflow).toBe('');
	});

	it('modal first, media viewer above, viewer closes: modal lock survives', () => {
		const {doc, body, root} = fakeDocument();
		const releaseModal = acquireDocumentScrollLock(doc);
		const releaseMedia = acquireDocumentScrollLock(doc);
		releaseMedia();
		expect(body.overflow).toBe('hidden');
		expect(root.overflow).toBe('hidden');
		releaseModal();
		expect(body.overflow).toBe('');
	});

	it('release tokens are idempotent and cannot drop another hold', () => {
		const {doc, body} = fakeDocument();
		const releaseA = acquireDocumentScrollLock(doc);
		const releaseB = acquireDocumentScrollLock(doc);
		releaseA();
		releaseA();
		expect(getDocumentScrollLockCount(doc)).toBe(1);
		expect(body.overflow).toBe('hidden');
		releaseB();
		releaseB();
		expect(getDocumentScrollLockCount(doc)).toBe(0);
		expect(body.overflow).toBe('');
	});

	it('pinned hold restores scroll position only when the last pin releases', () => {
		const {doc, body, scrollTo} = fakeDocument({scrollY: 300});
		const releaseSheetA = acquireDocumentScrollLock(doc, {pinBody: true});
		const releaseSheetB = acquireDocumentScrollLock(doc, {pinBody: true});
		releaseSheetA();
		expect(body.position).toBe('fixed');
		expect(scrollTo).not.toHaveBeenCalled();
		releaseSheetB();
		expect(body.position).toBe('');
		expect(scrollTo).toHaveBeenCalledWith(0, 300);
	});

	it('locks are independent per document (popout window vs main)', () => {
		const main = fakeDocument();
		const popout = fakeDocument();
		const releasePopout = acquireDocumentScrollLock(popout.doc);
		expect(popout.body.overflow).toBe('hidden');
		expect(main.body.overflow).toBe('');
		expect(getDocumentScrollLockCount(main.doc)).toBe(0);
		releasePopout();
		expect(popout.body.overflow).toBe('');
	});

	it('re-asserts styles on acquire after an external writer cleared them', () => {
		// React Aria popovers restore the documentElement overflow they
		// captured; if that capture predates our lock, their close can
		// clear our inline style while holders remain. The next acquire
		// (e.g. a modal becoming interactive again) re-applies it.
		const {doc, body, root} = fakeDocument();
		const releaseModal = acquireDocumentScrollLock(doc);
		root.overflow = '';
		body.overflow = '';
		const releaseNext = acquireDocumentScrollLock(doc);
		expect(root.overflow).toBe('hidden');
		expect(body.overflow).toBe('hidden');
		releaseNext();
		releaseModal();
		expect(body.overflow).toBe('');
	});

	it('uses left padding compensation in RTL documents', () => {
		const {doc, body} = fakeDocument({dir: 'rtl'});
		const release = acquireDocumentScrollLock(doc);
		expect(body.paddingLeft).toBe('15px');
		expect(body.paddingRight).toBe('');
		release();
		expect(body.paddingLeft).toBe('');
	});
});
