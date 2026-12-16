// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Test-only runtime shim for `@lingui/core/macro`.
 *
 * Production builds compile macro imports away with
 * `@lingui/swc-plugin` (rspack), so the macro module itself is
 * never loaded. Vitest has no lingui transform: importing any
 * module that transitively imports the macro loads
 * `@lingui/core/macro/index.mjs`, which imports the optional
 * peer `babel-plugin-macros` (not installed, by design) and
 * whose exported shims throw when called outside compilation.
 * That made whole suites fail at import (e.g.
 * FixedInputVolume.test.ts, whose pure functions sit in a
 * module that also imports voice settings).
 *
 * This shim implements the macro's runtime semantics closely
 * enough for tests: `msg`/`defineMessage` produce a message
 * descriptor `{id, message, values}` that the real
 * `@lingui/core` i18n formats from the source message, `t`
 * formats immediately, `ph` names a placeholder, and
 * `plural`/`select`/`selectOrdinal` produce the ICU message
 * the compiler would emit. It is wired only through the
 * vitest alias in `vitest.config.ts`; rspack never sees it.
 */

import {i18n} from '@lingui/core';

export interface MacroMessageDescriptor {
	id: string;
	message: string;
	values?: Record<string, unknown>;
	comment?: string;
	context?: string;
}

interface Placeholder {
	readonly __linguiPlaceholder: string;
	readonly value: unknown;
}

function isPlaceholder(value: unknown): value is Placeholder {
	return (
		value != null &&
		typeof value === 'object' &&
		typeof (value as Placeholder).__linguiPlaceholder === 'string'
	);
}

/** `ph({name: value})` names the placeholder for a value. */
export function ph(values: Record<string, unknown>): Placeholder {
	const entries = Object.entries(values);
	if (entries.length !== 1) {
		throw new Error(`ph() expects exactly one named value, got ${entries.length}`);
	}
	const [name, value] = entries[0] as [string, unknown];
	return {__linguiPlaceholder: name, value};
}

function descriptorFromTemplate(
	strings: TemplateStringsArray,
	expressions: ReadonlyArray<unknown>,
): MacroMessageDescriptor {
	let message = '';
	const values: Record<string, unknown> = {};
	strings.forEach((part, index) => {
		message += part;
		if (index >= expressions.length) return;
		const expression = expressions[index];
		if (isPlaceholder(expression)) {
			message += `{${expression.__linguiPlaceholder}}`;
			values[expression.__linguiPlaceholder] = expression.value;
		} else if (
			expression != null &&
			typeof expression === 'object' &&
			'message' in expression &&
			typeof (expression as MacroMessageDescriptor).message === 'string'
		) {
			// Nested descriptor (e.g. plural inside msg): inline
			// its ICU message and merge its values.
			const nested = expression as MacroMessageDescriptor;
			message += nested.message;
			Object.assign(values, nested.values ?? {});
		} else {
			message += `{${index}}`;
			values[String(index)] = expression;
		}
	});
	return {id: message, message, ...(Object.keys(values).length > 0 ? {values} : {})};
}

type DescriptorInput = Partial<MacroMessageDescriptor> & {message: string};

export function msg(
	strings: TemplateStringsArray | DescriptorInput | string,
	...expressions: Array<unknown>
): MacroMessageDescriptor {
	if (typeof strings === 'string') return {id: strings, message: strings};
	if (Array.isArray(strings)) return descriptorFromTemplate(strings as TemplateStringsArray, expressions);
	const descriptor = strings as DescriptorInput;
	return {...descriptor, id: descriptor.id ?? descriptor.message};
}

export function defineMessage(descriptor: DescriptorInput): MacroMessageDescriptor {
	return msg(descriptor);
}

export function t(
	strings: TemplateStringsArray | DescriptorInput | string,
	...expressions: Array<unknown>
): string {
	return i18n._(msg(strings as TemplateStringsArray, ...expressions));
}

function icuDescriptor(
	kind: 'plural' | 'select' | 'selectOrdinal',
	value: unknown,
	cases: Record<string, string>,
): MacroMessageDescriptor {
	// Macro form is plural({count}, {...}): the single-entry
	// object names the ICU argument. A bare value is named
	// after the kind, matching the compiler's fallback.
	let name: string = kind === 'select' ? 'value' : 'count';
	let argument: unknown = value;
	if (value != null && typeof value === 'object' && !Array.isArray(value)) {
		const entries = Object.entries(value as Record<string, unknown>);
		if (entries.length === 1) {
			[name, argument] = entries[0] as [string, unknown];
		}
	}
	const body = Object.entries(cases)
		.map(([key, text]) => `${key} {${text}}`)
		.join(' ');
	const message = `{${name}, ${kind === 'selectOrdinal' ? 'selectordinal' : kind}, ${body}}`;
	return {id: message, message, values: {[name]: argument}};
}

export function plural(
	value: unknown,
	cases: Record<string, string>,
): MacroMessageDescriptor {
	return icuDescriptor('plural', value, cases);
}

export function select(
	value: unknown,
	cases: Record<string, string>,
): MacroMessageDescriptor {
	return icuDescriptor('select', value, cases);
}

export function selectOrdinal(
	value: unknown,
	cases: Record<string, string>,
): MacroMessageDescriptor {
	return icuDescriptor('selectOrdinal', value, cases);
}

export default msg;
