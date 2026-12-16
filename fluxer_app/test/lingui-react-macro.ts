// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Test-only runtime shim for `@lingui/react/macro`; see
 * `lingui-core-macro.ts` for why vitest needs it. `useLingui`
 * returns the real `@lingui/core` i18n (source-message
 * fallback formatting), and the components render their
 * message/children without catalog lookup.
 */

import {i18n} from '@lingui/core';
import {createElement, Fragment, type ReactNode} from 'react';

export function useLingui(): {i18n: typeof i18n} {
	return {i18n};
}

interface TransProps {
	id?: string;
	message?: string;
	values?: Record<string, unknown>;
	children?: ReactNode;
	[key: string]: unknown;
}

export function Trans(props: TransProps): ReactNode {
	if (props.message != null) {
		return createElement(
			Fragment,
			null,
			i18n._({id: props.id ?? props.message, message: props.message, values: props.values}),
		);
	}
	return createElement(Fragment, null, props.children ?? props.id ?? null);
}

interface PluralProps {
	value?: unknown;
	one?: string;
	other?: string;
	children?: ReactNode;
	[key: string]: unknown;
}

export function Plural(props: PluralProps): ReactNode {
	const text = props.value === 1 || props.value === '1' ? props.one : props.other;
	return createElement(
		Fragment,
		null,
		text != null ? text.replaceAll('#', String(props.value ?? '')) : (props.children ?? null),
	);
}

export function Select(props: PluralProps): ReactNode {
	return createElement(Fragment, null, props.other ?? props.children ?? null);
}

export function SelectOrdinal(props: PluralProps): ReactNode {
	return Plural(props);
}

export default Trans;
