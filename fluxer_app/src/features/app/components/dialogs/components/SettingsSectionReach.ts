// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Settings section reach: one owner for the sidebar /
 * deep-link / search navigation contract on desktop, mobile
 * and in search results. A navigation intent is proven only
 * when the target section element exists inside its scroll
 * container AND a collapsible (Accordion) section is actually
 * expanded with its content mounted — landing on a closed
 * heading leaves the matched control unmounted, which is
 * exactly how diagnostics stayed undiscoverable. Every intent
 * has a deadline; expiry is a named, visible failure with
 * attempt/outcome counters, never a silent consume.
 * Consumption is once per intent generation: a late retry
 * tick must not consume a newer intent that arrived after
 * the first one landed.
 */
export const SETTINGS_SECTION_REACH_DEADLINE_MS = 5_000;
export const SETTINGS_SECTION_REACH_INTERVAL_MS = 100;
export const SETTINGS_SECTION_OPEN_EVENT = 'fluxer:settings-open-section';

export function dispatchSettingsSectionOpen(sectionId: string): void {
	window.dispatchEvent(new CustomEvent(SETTINGS_SECTION_OPEN_EVENT, {detail: sectionId}));
}

/**
 * Find a section element inside one surface root. Scanning
 * [id] instead of document.getElementById matters when the
 * same section id is mounted twice (search results beside a
 * tab, a hidden copy): getElementById returns the first in
 * the document, so the visible copy inside the caller's
 * container could never be proven and the intent timed out
 * although the section was on screen — or, worse, the hidden
 * copy proved a reach the user never saw.
 */
export function findSettingsSectionElement(
	root: ParentNode | null | undefined,
	sectionId: string,
	predicate?: (element: HTMLElement) => boolean,
): HTMLElement | null {
	if (root == null) return null;
	for (const candidate of root.querySelectorAll('[id]')) {
		if (candidate.id !== sectionId) continue;
		if (!(candidate instanceof HTMLElement)) continue;
		if (predicate != null && !predicate(candidate)) continue;
		return candidate;
	}
	return null;
}

/**
 * Find a copy of the section that is actually reachable
 * (expanded with visible content), scanning past duplicates.
 * Returning the first duplicate was a false negative whenever
 * a hidden/collapsed copy (another tab in search results, a
 * retained pane) preceded the visible expanded copy in the
 * document: the intent expired although the section was on
 * screen. The optional predicate scopes the surface (scroll
 * container) before the reach proof is applied.
 */
export function findReachableSettingsSectionElement(
	root: ParentNode | null | undefined,
	sectionId: string,
	predicate?: (element: HTMLElement) => boolean,
): HTMLElement | null {
	if (root == null) return null;
	let firstExpanded: HTMLElement | null = null;
	for (const candidate of root.querySelectorAll('[id]')) {
		if (candidate.id !== sectionId) continue;
		if (!(candidate instanceof HTMLElement)) continue;
		if (predicate != null && !predicate(candidate)) continue;
		if (!isSettingsSectionExpanded(candidate, sectionId)) continue;
		// Prefer a copy that has actually landed in its scroll
		// viewport: the first expanded copy can be the occluded
		// / off-canvas retained pane while a later duplicate is
		// the one on screen, and returning the first made the
		// landing proof fail (and the retry scroll the wrong
		// copy) although the section was visible.
		if (isSettingsSectionInScrollView(candidate)) return candidate;
		if (firstExpanded == null) firstExpanded = candidate;
	}
	return firstExpanded;
}

/**
 * Whether a section element's content is reachable: a plain
 * (non-collapsible) section is reachable as soon as it is
 * rendered; an Accordion section only once its toggle says
 * expanded AND the content node is mounted. Content alone is
 * not proof — AnimatePresence keeps it mounted through the
 * collapse exit animation while aria-expanded is already
 * false — and aria-expanded alone is not proof either, since
 * the children (the diagnostics read, the matched control)
 * mount a render later. A display:none element (hidden copy,
 * collapsed search tab) has no client rects and is not
 * reachable however its attributes read.
 *
 * Attribute values are compared by scanning, never by
 * interpolating the section id into a selector: a deep-link
 * id containing a quote/bracket made querySelector throw
 * inside every retry tick, so the deadline check after it
 * never ran and the intent hung with no named failure.
 */
/** Whether an element is rendered visibly: client rects with
 * real height, and not visibility/display suppressed. Rects
 * alone are not visibility — a visibility:hidden copy and the
 * height:0 content wrapper at the start of the expand spring
 * both have rects while the user sees nothing. */
/** Split on top-level whitespace: calc() arguments keep
 * their spaces inside parentheses, so a plain split tore
 * calc(100% - 0px) into undecidable fragments. */
function splitCssTokens(value: string): Array<string> {
	const tokens: Array<string> = [];
	let depth = 0;
	let current = '';
	for (const char of value.trim()) {
		if (char === '(') depth += 1;
		if (char === ')') depth -= 1;
		if (/\s/.test(char) && depth === 0) {
			if (current !== '') tokens.push(current);
			current = '';
		} else {
			current += char;
		}
	}
	if (current !== '') tokens.push(current);
	return tokens;
}

interface CssLength {
	readonly value: number;
	readonly unit: string;
}

/** Evaluate a decidable calc() expression: + - * / and
 * parentheses over number/unit terms. Mixed units combine
 * only when one side is zero (calc(100% - 0px) is 100%);
 * var()/env()/unknown functions stay undecidable (null),
 * never a guessed veto. */
function evaluateCalcExpression(source: string): CssLength | null {
	const tokens: Array<string> = [];
	let index = 0;
	while (index < source.length) {
		const rest = source.slice(index);
		const space = /^\s+/.exec(rest);
		if (space != null) {
			index += space[0].length;
			continue;
		}
		const number = /^(?:\d+(?:\.\d+)?|\.\d+)(?:%|[a-z]+)?/.exec(rest);
		if (number != null) {
			tokens.push(number[0]);
			index += number[0].length;
			continue;
		}
		const word = /^(?:calc|min|max|clamp)\(/.exec(rest);
		if (word != null) {
			tokens.push(word[0].slice(0, -1), '(');
			index += word[0].length;
			continue;
		}
		if ('+-*/(),'.includes(rest[0]!)) {
			tokens.push(rest[0]!);
			index += 1;
			continue;
		}
		return null;
	}
	let pos = 0;
	const peek = (): string | undefined => tokens[pos];
	const combine = (a: CssLength, b: CssLength, op: string): CssLength | null => {
		if (op === '+' || op === '-') {
			const sign = op === '+' ? 1 : -1;
			if (a.unit === b.unit) return {value: a.value + sign * b.value, unit: a.unit};
			if (b.value === 0) return a;
			if (a.value === 0) return {value: sign * b.value, unit: b.unit};
			return null;
		}
		if (op === '*') {
			if (a.unit !== '' && b.unit !== '') return null;
			return {value: a.value * b.value, unit: a.unit || b.unit};
		}
		if (b.value === 0) return null;
		if (b.unit === '') return {value: a.value / b.value, unit: a.unit};
		if (a.unit === b.unit) return {value: a.value / b.value, unit: ''};
		return null;
	};
	const parsePrimary = (): CssLength | null => {
		const token = peek();
		if (token == null) return null;
		if (token === '+' || token === '-') {
			pos += 1;
			const inner = parsePrimary();
			return inner == null ? null : {value: token === '-' ? -inner.value : inner.value, unit: inner.unit};
		}
		if (token === '(' || token === 'calc') {
			pos += token === 'calc' ? 2 : 1;
			const inner = parseSum();
			if (inner == null || peek() !== ')') return null;
			pos += 1;
			return inner;
		}
		if (token === 'min' || token === 'max' || token === 'clamp') {
			pos += 2;
			const args: Array<CssLength> = [];
			for (;;) {
				const arg = parseSum();
				if (arg == null) return null;
				args.push(arg);
				if (peek() === ',') {
					pos += 1;
					continue;
				}
				break;
			}
			if (peek() !== ')') return null;
			pos += 1;
			if (token === 'clamp' && args.length !== 3) return null;
			// Compare only same-unit (or zero) arguments.
			const unit = args.find((arg) => arg.unit !== '')?.unit ?? '';
			if (args.some((arg) => arg.unit !== unit && arg.value !== 0)) return null;
			const values = args.map((arg) => arg.value);
			const value =
				token === 'min'
					? Math.min(...values)
					: token === 'max'
						? Math.max(...values)
						: Math.min(Math.max(values[0]!, values[1]!), values[2]!);
			return {value, unit};
		}
		const match = /^(\d+(?:\.\d+)?|\.\d+)(%|[a-z]+)?$/.exec(token);
		if (match == null) return null;
		pos += 1;
		const value = Number.parseFloat(match[1]!);
		return Number.isFinite(value) ? {value, unit: match[2] ?? ''} : null;
	};
	const parseProduct = (): CssLength | null => {
		let left = parsePrimary();
		while (left != null && (peek() === '*' || peek() === '/')) {
			const op = tokens[pos]!;
			pos += 1;
			const right = parsePrimary();
			left = right == null ? null : combine(left, right, op);
		}
		return left;
	};
	const parseSum = (): CssLength | null => {
		let left = parseProduct();
		while (left != null && (peek() === '+' || peek() === '-')) {
			const op = tokens[pos]!;
			pos += 1;
			const right = parseProduct();
			left = right == null ? null : combine(left, right, op);
		}
		return left;
	};
	const result = parseSum();
	return result != null && pos === tokens.length && Number.isFinite(result.value) ? result : null;
}

/** A decidable length token: plain number/unit or a calc()
 * expression. Decimal-zero forms (0.0px), calc(0%) and
 * calc(100% - 0px) paint exactly as little as 0px / a full
 * inset, but the old integer-zero regexes passed them as
 * visible. */
function parseLengthToken(part: string): CssLength | null {
	const trimmed = part.trim();
	if (/^(?:calc|min|max|clamp)\(/.test(trimmed)) return evaluateCalcExpression(trimmed);
	const match = /^(-?(?:\d+(?:\.\d+)?|\.\d+))(%|[a-z]+)?$/.exec(trimmed);
	if (match == null) return null;
	const value = Number.parseFloat(match[1]!);
	if (!Number.isFinite(value)) return null;
	return {value, unit: match[2] ?? ''};
}

/** Resolve a length against a box axis (px, or % of the
 * axis); null when undecidable. */
function axisLength(token: string, box: number | undefined): number | null {
	const length = parseLengthToken(token);
	if (length == null) return null;
	if (length.value === 0) return 0;
	if (length.unit === '%') {
		return box != null && Number.isFinite(box) ? (length.value / 100) * box : null;
	}
	return length.unit === 'px' || length.unit === '' ? length.value : null;
}

/** Decidable <position> centre for circle/ellipse: centre
 * keywords, length/% pairs and keyword+offset pairs. A
 * shape centred entirely outside the box paints nothing
 * however large its radius reads. */
function clipPositionCentre(
	tokens: Array<string>,
	boxWidth: number | undefined,
	boxHeight: number | undefined,
): {x: number; y: number} | null {
	if (boxWidth == null || boxHeight == null || !Number.isFinite(boxWidth) || !Number.isFinite(boxHeight)) {
		return null;
	}
	if (tokens.length === 0) return {x: boxWidth / 2, y: boxHeight / 2};
	const keywordX = (token: string): number | null =>
		token === 'left' ? 0 : token === 'right' ? boxWidth : token === 'center' ? boxWidth / 2 : null;
	const keywordY = (token: string): number | null =>
		token === 'top' ? 0 : token === 'bottom' ? boxHeight : token === 'center' ? boxHeight / 2 : null;
	if (tokens.length === 1) {
		const token = tokens[0]!;
		const x = keywordX(token) ?? axisLength(token, boxWidth);
		const y = keywordY(token);
		if (x != null && (token === 'left' || token === 'right' || token === 'center')) {
			return {x, y: boxHeight / 2};
		}
		if (y != null) return {x: boxWidth / 2, y};
		return x == null ? null : {x, y: boxHeight / 2};
	}
	if (tokens.length === 2) {
		const [first, second] = tokens as [string, string];
		const firstX = keywordX(first);
		const secondY = keywordY(second);
		if (firstX != null && secondY != null && first !== 'center') return {x: firstX, y: secondY};
		const firstY = keywordY(first);
		const secondX = keywordX(second);
		if (firstY != null && secondX != null && first !== 'center') return {x: secondX, y: firstY};
		if (first === 'center' && secondY != null) return {x: boxWidth / 2, y: secondY};
		if (firstX != null && second === 'center') return {x: firstX, y: boxHeight / 2};
		const x = first === 'center' ? boxWidth / 2 : axisLength(first, boxWidth);
		const y = second === 'center' ? boxHeight / 2 : axisLength(second, boxHeight);
		return x == null || y == null ? null : {x, y};
	}
	if (tokens.length === 4) {
		let x: number | null = null;
		let y: number | null = null;
		for (let index = 0; index < 4; index += 2) {
			const keyword = tokens[index]!;
			const offsetToken = tokens[index + 1]!;
			if (keyword === 'left' || keyword === 'right') {
				const offset = axisLength(offsetToken, boxWidth);
				if (offset == null || x != null) return null;
				x = keyword === 'left' ? offset : boxWidth - offset;
			} else if (keyword === 'top' || keyword === 'bottom') {
				const offset = axisLength(offsetToken, boxHeight);
				if (offset == null || y != null) return null;
				y = keyword === 'top' ? offset : boxHeight - offset;
			} else {
				return null;
			}
		}
		return x == null || y == null ? null : {x, y};
	}
	return null;
}

function isFullyClipped(
	clipPath: string | undefined,
	boxWidth?: number,
	boxHeight?: number,
): boolean {
	if (clipPath == null || clipPath === '' || clipPath === 'none') return false;
	const trimmed = clipPath.trim();
	// A zero-radius circle/ellipse paints nothing while the
	// box keeps rects, visibility and opacity. An ellipse
	// with either radius zero is degenerate too:
	// ellipse(10px 0px) passed the first-radius-only check.
	// A shape centred entirely outside the box is equally
	// invisible at any radius.
	const circle = /^circle\(\s*(.*)\)$/.exec(trimmed);
	if (circle != null) {
		const [radiusPart, positionPart] = circle[1]!.split(/\s+at\s+/);
		const radiusToken = splitCssTokens(radiusPart!.trim())[0];
		const radius = radiusToken == null ? null : parseLengthToken(radiusToken);
		if (radius != null && radius.value <= 0) return true;
		if (
			radius != null &&
			boxWidth != null &&
			boxHeight != null &&
			Number.isFinite(boxWidth) &&
			Number.isFinite(boxHeight)
		) {
			const radiusPx =
				radius.unit === '%'
					? (radius.value / 100) * (Math.sqrt(boxWidth ** 2 + boxHeight ** 2) / Math.SQRT2)
					: radius.unit === 'px' || radius.unit === ''
						? radius.value
						: null;
			const centre = clipPositionCentre(
				positionPart == null ? [] : splitCssTokens(positionPart.trim()),
				boxWidth,
				boxHeight,
			);
			if (
				radiusPx != null &&
				centre != null &&
				(centre.x + radiusPx <= 0 ||
					centre.x - radiusPx >= boxWidth ||
					centre.y + radiusPx <= 0 ||
					centre.y - radiusPx >= boxHeight)
			) {
				return true;
			}
		}
	}
	const ellipse = /^ellipse\(\s*(.*)\)$/.exec(trimmed);
	if (ellipse != null) {
		const [radiiPart, positionPart] = ellipse[1]!.split(/\s+at\s+/);
		const radii = splitCssTokens(radiiPart!.trim());
		if (
			radii.length >= 2 &&
			radii.slice(0, 2).some((radius) => {
				const parsed = parseLengthToken(radius);
				return parsed != null && parsed.value <= 0;
			})
		) {
			return true;
		}
		if (radii.length >= 2 && boxWidth != null && boxHeight != null) {
			const radiusX = axisLength(radii[0]!, boxWidth);
			const radiusY = axisLength(radii[1]!, boxHeight);
			const centre = clipPositionCentre(
				positionPart == null ? [] : splitCssTokens(positionPart.trim()),
				boxWidth,
				boxHeight,
			);
			if (
				radiusX != null &&
				radiusY != null &&
				centre != null &&
				(centre.x + radiusX <= 0 ||
					centre.x - radiusX >= boxWidth ||
					centre.y + radiusY <= 0 ||
					centre.y - radiusY >= boxHeight)
			) {
				return true;
			}
		}
	}
	// Degenerate basic shapes paint nothing too: a polygon
	// whose points all coincide, rect()/xywh() with a zero
	// width or height. Computed style serializes these forms
	// verbatim, so the inset-only check passed them.
	const polygon = /^polygon\((.*)\)$/.exec(trimmed);
	if (polygon != null) {
		const points = splitCssList(polygon[1]!)
			.map((point) => point.trim().replace(/\s+/g, ' '))
			.filter((point) => point !== 'evenodd' && point !== 'nonzero');
		if (points.length > 0 && points.every((point) => point === points[0])) return true;
		// Fewer than three distinct points, or all points
		// collinear, enclose zero area: polygon(0 0, 100% 0,
		// 0 0) paints nothing while no two points need
		// coincide. Only same-form decidable coordinates
		// (px / % against the box) are vetoed.
		const coords: Array<[number, number]> = [];
		let decidable = points.length > 0;
		for (const point of points) {
			const parts = splitCssTokens(point);
			if (parts.length !== 2) {
				decidable = false;
				break;
			}
			const parsed = parts.map((part, axis) => {
				const length = parseLengthToken(part);
				if (length == null) return null;
				if (length.value === 0) return 0;
				if (length.unit === '%') {
					const box = axis === 0 ? boxWidth : boxHeight;
					return box != null && Number.isFinite(box) ? (length.value / 100) * box : null;
				}
				return length.unit === 'px' || length.unit === '' ? length.value : null;
			});
			if (parsed[0] == null || parsed[1] == null) {
				decidable = false;
				break;
			}
			coords.push([parsed[0], parsed[1]]);
		}
		if (decidable) {
			const distinct = new Set(coords.map(([x, y]) => `${x},${y}`));
			if (distinct.size < 3) return true;
			let twiceArea = 0;
			for (let index = 0; index < coords.length; index += 1) {
				const [x1, y1] = coords[index]!;
				const [x2, y2] = coords[(index + 1) % coords.length]!;
				twiceArea += x1 * y2 - x2 * y1;
			}
			if (twiceArea === 0) return true;
			// Entirely outside the box (touching an edge at
			// most) paints nothing at any area.
			if (
				boxWidth != null &&
				boxHeight != null &&
				Number.isFinite(boxWidth) &&
				Number.isFinite(boxHeight) &&
				(coords.every(([x]) => x <= 0) ||
					coords.every(([x]) => x >= boxWidth) ||
					coords.every(([, y]) => y <= 0) ||
					coords.every(([, y]) => y >= boxHeight))
			) {
				return true;
			}
		}
	}
	const rectShape = /^(?:rect|xywh)\((.*)\)$/.exec(trimmed);
	if (rectShape != null) {
		// rect(... round <radius>) / xywh(... round <radius>):
		// the four lengths before round decide emptiness.
		const allParts = splitCssTokens(rectShape[1]!.trim());
		const roundIndex = allParts.indexOf('round');
		const parts = roundIndex === -1 ? allParts : allParts.slice(0, roundIndex);
		// rect(top right bottom left): top>=bottom or
		// left>=right is empty. xywh(x y width height): a zero
		// width/height is empty. Percentages resolve against
		// the box axis, so mixed %/px forms are decidable too,
		// and a shape entirely outside the box paints nothing.
		if (parts.length === 4) {
			const axisValue = (index: number, vertical: boolean): number | null =>
				axisLength(parts[index]!, vertical ? boxHeight : boxWidth);
			if (trimmed.startsWith('xywh')) {
				const x = axisValue(0, false);
				const y = axisValue(1, true);
				const width = axisValue(2, false);
				const height = axisValue(3, true);
				if (width != null && height != null && (width <= 0 || height <= 0)) return true;
				if (
					x != null &&
					y != null &&
					width != null &&
					height != null &&
					boxWidth != null &&
					boxHeight != null &&
					(x >= boxWidth || x + width <= 0 || y >= boxHeight || y + height <= 0)
				) {
					return true;
				}
			} else {
				const top = axisValue(0, true);
				const right = axisValue(1, false);
				const bottom = axisValue(2, true);
				const left = axisValue(3, false);
				if (
					top != null &&
					right != null &&
					bottom != null &&
					left != null &&
					(top >= bottom ||
						left >= right ||
						(boxWidth != null && boxHeight != null &&
							(bottom <= 0 || top >= boxHeight || right <= 0 || left >= boxWidth)))
				) {
					return true;
				}
			}
		}
	}
	const inset = /^inset\((.*)\)$/.exec(trimmed);
	if (inset == null) return false;
	// inset(... round <radius>) serializes with the round
	// suffix; the insets before it still decide emptiness.
	const rawParts = splitCssTokens(inset[1]!.trim().split(/\s+round\s+/)[0]!);
	if (rawParts.length === 0 || rawParts.length > 4) return false;
	// Percentage and px insets are decidable against the box;
	// calc()/other units are not vetoed on a guess.
	const parts: Array<number> = [];
	for (const [index, part] of rawParts.entries()) {
		const length = parseLengthToken(part);
		if (length == null) return false;
		const value = length.value;
		if (value === 0) {
			parts.push(0);
		} else if (length.unit === '%') {
			parts.push(value);
		} else if (length.unit !== 'px' && length.unit !== '') {
			return false;
		} else {
			// px: top/bottom resolve against
			// height, left/right against width. A px-only
			// inset(0 0 400px 0) on a 300px box clipped the
			// whole copy while the %-only check passed it.
			const vertical = index === 0 || index === 2;
			// A single px inset applies to both axes: it fully
			// clips when it covers the smaller dimension.
			const box =
				rawParts.length === 1
					? boxWidth != null && boxHeight != null
						? Math.min(boxWidth, boxHeight)
						: (boxWidth ?? boxHeight)
					: vertical
						? boxHeight
						: boxWidth;
			if (box == null || !Number.isFinite(box) || box <= 0) {
				if (value !== 0) return false;
				parts.push(0);
			} else {
				parts.push((value / box) * 100);
			}
		}
	}
	const [top, right = top, bottom = top, left = right] = parts as [
		number,
		number?,
		number?,
		number?,
	];
	return top! + bottom! >= 100 || left! + right! >= 100;
}

/** Effective filter visibility factor: filter: opacity(0),
 * brightness(0) (black box) and contrast(0) (uniform grey
 * box) all paint nothing readable while computed
 * opacity/visibility/rects read visible. Every such function
 * in the filter list multiplies. */
function filterOpacity(filter: string | undefined): number | null {
	if (filter == null || filter === '' || filter === 'none') return null;
	let product: number | null = null;
	for (const match of filter.matchAll(/(?:opacity|brightness|contrast)\(/g)) {
		// Balanced argument: opacity(calc(1 - 1)) is zero
		// exactly like opacity(0); the old regex stopped at
		// the first inner term and read it as visible.
		let depth = 1;
		let index = match.index + match[0].length;
		const start = index;
		while (index < filter.length && depth > 0) {
			if (filter[index] === '(') depth += 1;
			if (filter[index] === ')') depth -= 1;
			index += 1;
		}
		if (depth !== 0) return null;
		const parsed = parseLengthToken(filter.slice(start, index - 1).trim());
		if (parsed == null || (parsed.unit !== '' && parsed.unit !== '%')) {
			// Undecidable factor: no veto on a guess, unless a
			// decidable zero already decided the product.
			if (product === 0) return 0;
			return null;
		}
		const value = parsed.unit === '%' ? parsed.value / 100 : parsed.value;
		if (!Number.isFinite(value)) return null;
		product = (product ?? 1) * value;
		if (product === 0) return 0;
	}
	return product;
}

/** Whether every mask layer paints nothing: all gradient
 * stops fully transparent, or (mask-mode: luminance) all
 * black. A second opaque layer still paints, so stops are
 * judged per layer, never pooled across layers. Only
 * decidable stop lists veto. */
function maskPaintsNothing(maskImage: string, maskMode: string | undefined): boolean {
	const layers: Array<string> = [];
	let depth = 0;
	let current = '';
	for (const char of maskImage) {
		if (char === '(') depth += 1;
		if (char === ')') depth -= 1;
		if (char === ',' && depth === 0) {
			layers.push(current);
			current = '';
		} else {
			current += char;
		}
	}
	layers.push(current);
	const allowedWords = new Set([
		'linear', 'radial', 'conic', 'repeating', 'gradient', 'to', 'left', 'right', 'top',
		'bottom', 'circle', 'ellipse', 'at', 'center', 'closest', 'farthest', 'side',
		'corner', 'from', 'deg', 'turn', 'rad', 'transparent', 'black', 'white',
	]);
	// mask-mode is a per-layer list (cycling like mask-size):
	// 'luminance, luminance' judged as one unknown word
	// passed an all-black mask as visible.
	const modes = maskMode == null || maskMode === '' ? [] : splitCssList(maskMode).map((m) => m.trim());
	for (const [layerIndex, layer] of layers.entries()) {
		// A none layer paints nothing; beside a transparent
		// gradient the whole mask is still empty.
		if (layer.trim() === 'none') continue;
		if (!layer.includes('gradient(')) return false;
		const stops: Array<{alpha: number; black: boolean}> = [];
		for (const match of layer.matchAll(/\b(transparent|black|white)\b/g)) {
			stops.push({
				alpha: match[1] === 'transparent' ? 0 : 1,
				black: match[1] !== 'white',
			});
		}
		for (const match of layer.matchAll(/#([0-9a-fA-F]{3,8})\b/g)) {
			const hex = match[1]!;
			if (![3, 4, 6, 8].includes(hex.length)) return false;
			const step = hex.length <= 4 ? 1 : 2;
			const channel = (index: number): number =>
				Number.parseInt(hex.slice(index * step, (index + 1) * step).repeat(step === 1 ? 2 : 1), 16);
			const hasAlpha = hex.length === 4 || hex.length === 8;
			stops.push({
				alpha: hasAlpha ? channel(3) / 255 : 1,
				black: channel(0) === 0 && channel(1) === 0 && channel(2) === 0,
			});
		}
		for (const match of layer.matchAll(/\b(rgba?|hsla?)\(\s*([^)]+)\)/g)) {
			const parts = match[2]!.split(/[\s,/]+/).filter((part) => part !== '');
			if (parts.length < 3) return false;
			const alphaPart = parts[3];
			const alpha =
				alphaPart == null
					? 1
					: Number.parseFloat(alphaPart) / (alphaPart.endsWith('%') ? 100 : 1);
			if (!Number.isFinite(alpha)) return false;
			const black = match[1]!.startsWith('hsl')
				? Number.parseFloat(parts[2]!) === 0
				: parts.slice(0, 3).every((part) => Number.parseFloat(part) === 0);
			stops.push({alpha, black});
		}
		for (const match of layer.matchAll(/\b(oklch|oklab|lab|lch|color)\(\s*([^)]+)\)/g)) {
			const [mainPart, alphaPart] = match[2]!.split('/');
			const parts = mainPart!.trim().split(/[\s,]+/).filter((part) => part !== '');
			const alphaText = alphaPart?.trim().split(/[\s,]+/)[0];
			const alpha =
				alphaText == null || alphaText === ''
					? 1
					: Number.parseFloat(alphaText) / (alphaText.endsWith('%') ? 100 : 1);
			if (!Number.isFinite(alpha) || parts.length < 3) return false;
			// Lightness 0 is black in lab/lch/oklab/oklch
			// whatever the other components read; color()
			// channels are the three after the colour space.
			const black =
				match[1] === 'color'
					? parts.slice(1, 4).every((part) => Number.parseFloat(part) === 0)
					: Number.parseFloat(parts[0]!) === 0;
			stops.push({alpha, black});
		}
		// An unrecognised colour word (a named colour we do
		// not parse) makes the layer undecidable, never empty.
		const words = layer
			.replace(/\b(?:rgba?|hsla?|oklch|oklab|lab|lch|color)\([^)]*\)/g, ' ')
			.replace(/#[0-9a-fA-F]+/g, ' ')
			.match(/[a-zA-Z]+/g) ?? [];
		if (words.some((word) => !allowedWords.has(word.toLowerCase()))) return false;
		if (stops.length === 0) return false;
		const layerMode = modes.length === 0 ? maskMode : modes[layerIndex % modes.length];
		const layerEmpty =
			stops.every((stop) => stop.alpha <= 0) ||
			(layerMode === 'luminance' &&
				stops.every((stop) => stop.alpha <= 0 || stop.black));
		if (!layerEmpty) return false;
	}
	return layers.length > 0;
}

/** Split a CSS list on top-level commas (gradient stops and
 * calc() arguments keep their commas inside parentheses). */
function splitCssList(value: string): Array<string> {
	const layers: Array<string> = [];
	let depth = 0;
	let current = '';
	for (const char of value) {
		if (char === '(') depth += 1;
		if (char === ')') depth -= 1;
		if (char === ',' && depth === 0) {
			layers.push(current);
			current = '';
		} else {
			current += char;
		}
	}
	layers.push(current);
	return layers;
}

/** Whether every mask layer is zero-sized: mask-size is a
 * per-layer list (cycling when shorter than mask-image), so
 * one zero-sized layer beside a painted layer still paints
 * and must not veto visibility, while .0 / calc(0) sizes
 * paint exactly as little as 0px. */
function maskSizePaintsNothing(maskImage: string, maskSize: string): boolean {
	const imageLayers = splitCssList(maskImage);
	const sizeLayers = splitCssList(maskSize);
	if (imageLayers.length === 0 || sizeLayers.length === 0) return false;
	const layerZero = (layer: string): boolean => {
		const tokens = splitCssTokens(layer);
		return tokens.some((token) => {
			const length = parseLengthToken(token);
			return length != null && length.value === 0;
		});
	};
	return imageLayers.every((_, index) => layerZero(sizeLayers[index % sizeLayers.length]!));
}

/** Legacy clip: rect() emptiness (absolute/fixed boxes only;
 * clip does not apply to static boxes). An empty rect keeps
 * client rects, visibility and opacity while painting
 * nothing. Only decidable length forms veto. */
function legacyClipPaintsNothing(
	position: string | undefined,
	clip: string | undefined,
	boxWidth?: number,
	boxHeight?: number,
): boolean {
	if (position !== 'absolute' && position !== 'fixed') return false;
	if (clip == null) return false;
	const match = /^rect\((.*)\)$/.exec(clip.trim());
	if (match == null) return false;
	const parts = match[1]!.trim().split(/[\s,]+/).filter((part) => part !== '');
	if (parts.length !== 4) return false;
	// auto resolves to the border-box edge (top/left 0,
	// right width, bottom height): rect(0 auto 0 auto) is
	// empty on the vertical axis whatever the width is, and
	// the old all-lengths check passed it as visible.
	const autoEdges = [0, boxWidth, boxHeight, 0];
	const lengths: Array<number | null> = [];
	for (const [index, part] of parts.entries()) {
		if (part === 'auto') {
			lengths.push(autoEdges[index] ?? null);
			continue;
		}
		const length = parseLengthToken(part);
		if (length == null || (length.unit !== 'px' && length.unit !== '')) return false;
		lengths.push(length.value);
	}
	const [top, right, bottom, left] = lengths as [
		number | null,
		number | null,
		number | null,
		number | null,
	];
	return (
		(top != null && bottom != null && top >= bottom) ||
		(left != null && right != null && left >= right)
	);
}

export function isSettingsElementVisiblyRendered(element: HTMLElement): boolean {
	if (typeof element.getClientRects !== 'function') return false;
	let hasHeight = false;
	for (const rect of element.getClientRects()) {
		if (rect.height > 0 && rect.width > 0) hasHeight = true;
	}
	if (!hasHeight) return false;
	const view = element.ownerDocument?.defaultView;
	if (view != null && typeof view.getComputedStyle === 'function') {
		try {
			const style = view.getComputedStyle(element);
			if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
				return false;
			}
			// Opacity does not inherit into the element's own
			// computed style: an exiting pane (AnimatePresence
			// fade-out) keeps rects and visibility while the
			// user watches it disappear, and proving reach on
			// that copy claims arrival on a surface that is
			// leaving. Walk ancestors for a fully transparent
			// one.
			let node: HTMLElement | null = element;
			// Effective opacity is the product down the ancestor
			// chain: two nested 0.1 fades render at 0.01 while
			// each ancestor alone passed a per-node threshold,
			// and a transparent ancestor past an arbitrary
			// depth cap proved reach on an invisible copy.
			let effectiveOpacity = 1;
			const seen = new Set<HTMLElement>();
			while (node != null && !seen.has(node)) {
				seen.add(node);
				const nodeStyle = view.getComputedStyle(node);
				// Near-transparent counts too: the expand spring
				// and the pane fade pass through opacity 0.01-0.04
				// with full rects while the user still sees
				// effectively nothing; exact '0' proved reach on
				// that first invisible frame.
				const opacity = Number.parseFloat(nodeStyle.opacity);
				if (Number.isFinite(opacity)) {
					effectiveOpacity *= Math.min(1, Math.max(0, opacity));
					if (effectiveOpacity < 0.05) return false;
				}
				// filter: opacity() multiplies like opacity, and
				// content-visibility:hidden skips painting the
				// subtree while rects/visibility stay readable.
				const filtered = filterOpacity(
					(nodeStyle as {filter?: string}).filter,
				);
				if (filtered != null) {
					effectiveOpacity *= Math.min(1, Math.max(0, filtered));
					if (effectiveOpacity < 0.05) return false;
				}
				if (
					(nodeStyle as {contentVisibility?: string}).contentVisibility === 'hidden'
				) {
					return false;
				}
				// A mask that resolves to nothing (mask-image:
				// none with mask-mode alpha is the default, so only
				// an explicit empty mask source list combined with
				// a zero mask size, or a fully transparent mask
				// position/size, is decidable) — the decidable
				// form is mask-size 0 on either axis.
				const maskSize = (nodeStyle as {maskSize?: string}).maskSize;
				const maskImage = (nodeStyle as {maskImage?: string}).maskImage;
				if (
					maskSize != null &&
					maskSize !== '' &&
					maskImage != null &&
					maskImage !== 'none' &&
					maskSizePaintsNothing(maskImage, maskSize)
				) {
					return false;
				}
				const nodeRect =
					typeof node.getBoundingClientRect === 'function'
						? node.getBoundingClientRect()
						: null;
				if (
					legacyClipPaintsNothing(
						(nodeStyle as {position?: string}).position,
						(nodeStyle as {clip?: string}).clip,
						nodeRect?.width,
						nodeRect?.height,
					)
				) {
					return false;
				}
				// A mask whose every layer paints nothing
				// (all-transparent stops, or all-black under
				// mask-mode: luminance) paints nothing at any
				// size while rects/visibility/opacity stay
				// readable.
				if (
					maskImage != null &&
					maskImage !== 'none' &&
					maskImage.includes('gradient(') &&
					maskPaintsNothing(maskImage, (nodeStyle as {maskMode?: string}).maskMode)
				) {
					return false;
				}
				// A fully clipped copy (clip-path inset covering
				// the whole box) keeps rects and visibility
				// while painting nothing.
				if (
					isFullyClipped(
						nodeStyle.clipPath,
						nodeRect?.width,
						nodeRect?.height,
					)
				) {
					return false;
				}
				node = node.parentElement;
			}
		} catch {
			// A style read failure is not proof of visibility.
			return false;
		}
	}
	return true;
}

export function isSettingsSectionExpanded(element: HTMLElement, sectionId: string): boolean {
	if (!isSettingsElementVisiblyRendered(element)) {
		return false;
	}
	const contentId = `${sectionId}-content`;
	const descendants = [...element.querySelectorAll('[aria-controls], [id]')];
	const contentElements = descendants.filter((candidate) => candidate.id === contentId);
	// A toggle/content nested inside this section's own content
	// belongs to a nested duplicate accordion, not to this
	// section: its collapsed toggle used to veto the outer
	// section's proof forever (false negative), and its visible
	// content could prove an outer section whose own content
	// was still hidden (false positive). Only the outermost
	// content copies and the toggles outside them are this
	// section's own.
	const insideContent = (candidate: Element): boolean =>
		contentElements.some(
			(content) => content !== candidate && typeof content.contains === 'function' && content.contains(candidate),
		);
	let toggleSeen = false;
	let everyToggleExpanded = true;
	let contentVisible = false;
	for (const candidate of descendants) {
		if (candidate.getAttribute('aria-controls') === contentId && !insideContent(candidate)) {
			toggleSeen = true;
			// Every own toggle naming this content must agree it
			// is expanded: taking the last one's word let a
			// duplicate's expanded toggle prove a section whose
			// own toggle still read collapsed.
			if (candidate.getAttribute('aria-expanded') !== 'true') {
				everyToggleExpanded = false;
			}
		}
		if (
			candidate.id === contentId &&
			!insideContent(candidate) &&
			isSettingsElementVisiblyRendered(candidate as HTMLElement)
		) {
			contentVisible = true;
		}
	}
	if (!toggleSeen) return true;
	return everyToggleExpanded && contentVisible;
}

/**
 * Whether the section heading has actually landed inside its
 * scroll container's viewport. Existence + expansion alone
 * claimed reach while the section sat below the fold (scroll
 * clamped, layout shifted after the scroll, a competing
 * surface scrolled away): the user never saw the diagnostics
 * the intent promised. The heading's top edge must be inside
 * the container (24 px scroll offset tolerance above it);
 * a tall section whose tail alone is in view is scrolled
 * past, not landed on.
 */
export function isSettingsSectionInScrollView(element: HTMLElement): boolean {
	const container = element.closest?.('[data-settings-scroll-container]');
	if (container == null || typeof container.getBoundingClientRect !== 'function') return false;
	if (!isSettingsElementVisiblyRendered(container as HTMLElement)) return false;
	if (typeof element.getBoundingClientRect !== 'function') return false;
	const elementRect = element.getBoundingClientRect();
	const containerRect = container.getBoundingClientRect();
	if (
		!Number.isFinite(elementRect.top) ||
		!Number.isFinite(elementRect.bottom) ||
		!Number.isFinite(containerRect.top) ||
		!Number.isFinite(containerRect.bottom)
	) {
		return false;
	}
	// Vertical landing with a readable sliver: top inside the
	// container (32 px offset tolerance) AND the section body
	// actually overlapping it. Top alone proved a section
	// whose bottom had already scrolled above the container,
	// and a 1 px sliver at the container's bottom edge.
	if (elementRect.top < containerRect.top - 32) return false;
	if (elementRect.bottom <= containerRect.top) return false;
	if (elementRect.top > containerRect.bottom - 8) return false;
	// Readable overlap, not a sliver: a 1-2 px edge inside the
	// container (either axis) is not a landed heading. A
	// genuinely small section only owes its full size.
	const overlap = (aStart: number, aEnd: number, bStart: number, bEnd: number): number =>
		Math.min(aEnd, bEnd) - Math.max(aStart, bStart);
	const verticalOverlap = overlap(
		elementRect.top,
		elementRect.bottom,
		containerRect.top,
		containerRect.bottom,
	);
	if (verticalOverlap < Math.min(8, elementRect.bottom - elementRect.top)) return false;
	// Horizontal overlap: a pane translated/slid off sideways
	// (mobile root<->content, a retained off-canvas copy) keeps
	// vertical geometry inside its container while the user
	// sees none of it.
	if (
		Number.isFinite(elementRect.left) &&
		Number.isFinite(elementRect.right) &&
		Number.isFinite(containerRect.left) &&
		Number.isFinite(containerRect.right) &&
		overlap(elementRect.left, elementRect.right, containerRect.left, containerRect.right) <
			Math.min(8, elementRect.right - elementRect.left)
	) {
		return false;
	}
	// The element itself must overlap the window readably: a
	// container taller than the window (or a pane mounted
	// off-window) otherwise proved reach for a heading in the
	// part of the container the user cannot see.
	const view = element.ownerDocument?.defaultView;
	if (view != null && Number.isFinite(view.innerWidth) && Number.isFinite(view.innerHeight)) {
		if (
			overlap(elementRect.top, elementRect.bottom, 0, view.innerHeight) <
			Math.min(8, elementRect.bottom - elementRect.top)
		) {
			return false;
		}
		if (
			Number.isFinite(elementRect.left) &&
			Number.isFinite(elementRect.right) &&
			overlap(elementRect.left, elementRect.right, 0, view.innerWidth) <
				Math.min(8, elementRect.right - elementRect.left)
		) {
			return false;
		}
		if (containerRect.bottom <= 0 || containerRect.top >= view.innerHeight) return false;
	}
	// Clipping ancestors (the accordion expand wrapper at
	// height ~0, a collapsed retained pane, a nested
	// overflow:auto/scroll list between the section and the
	// settings container, the modal pane above the container):
	// the element rect is unclipped geometry, so a heading
	// painted through a 2 px slot — or clipped away by an
	// inner scroller whose own viewport is elsewhere — proved
	// landing while the user saw a sliver or nothing. The walk
	// goes past the designated container to the root; a
	// position:fixed element escapes ancestor clipping, so it
	// is exempt (its window overlap was already proven).
	// Painted region bounds after clipping ancestors: the
	// occlusion sampling below must stay inside them. The
	// unclipped element/container intersection sampled points
	// the clip had already removed, where elementFromPoint
	// hits the clipping ancestor itself — counted as an own
	// hit — so a heading clipped to a bottom sliver proved
	// landing on samples where nothing of it paints.
	let clipTop = Number.NEGATIVE_INFINITY;
	let clipBottom = Number.POSITIVE_INFINITY;
	let clipLeft = Number.NEGATIVE_INFINITY;
	let clipRight = Number.POSITIVE_INFINITY;
	if (view != null && typeof view.getComputedStyle === 'function') {
		let elementFixed = false;
		try {
			elementFixed = view.getComputedStyle(element).position === 'fixed';
		} catch {
			return false;
		}
		let node = elementFixed ? null : element.parentElement;
		const seen = new Set<HTMLElement>();
		while (node != null && !seen.has(node)) {
			seen.add(node);
			try {
				const style = view.getComputedStyle(node);
				const clips = (value: string): boolean =>
					value === 'hidden' || value === 'clip' || value === 'auto' || value === 'scroll';
				// contain: paint (and strict/content, which
				// include it) clips descendants to the padding
				// box exactly like overflow:hidden, with
				// overflow still reading visible.
				const containPaint = /\b(?:paint|strict|content)\b/.test(
					(style as {contain?: string}).contain ?? '',
				);
				const clipsY = clips(style.overflowY) || containPaint;
				const clipsX = clips(style.overflowX) || containPaint;
				if ((clipsY || clipsX) && typeof node.getBoundingClientRect === 'function') {
					const clipRect = node.getBoundingClientRect();
					if (clipsY && Number.isFinite(clipRect.top)) {
						clipTop = Math.max(clipTop, clipRect.top);
					}
					if (clipsY && Number.isFinite(clipRect.bottom)) {
						clipBottom = Math.min(clipBottom, clipRect.bottom);
					}
					if (clipsX && Number.isFinite(clipRect.left)) {
						clipLeft = Math.max(clipLeft, clipRect.left);
					}
					if (clipsX && Number.isFinite(clipRect.right)) {
						clipRight = Math.min(clipRight, clipRect.right);
					}
					if (
						clipsY &&
						Number.isFinite(clipRect.top) &&
						Number.isFinite(clipRect.bottom) &&
						overlap(elementRect.top, elementRect.bottom, clipRect.top, clipRect.bottom) <
							Math.min(8, elementRect.bottom - elementRect.top)
					) {
						return false;
					}
					if (
						clipsX &&
						Number.isFinite(clipRect.left) &&
						Number.isFinite(clipRect.right) &&
						Number.isFinite(elementRect.left) &&
						Number.isFinite(elementRect.right) &&
						overlap(elementRect.left, elementRect.right, clipRect.left, clipRect.right) <
							Math.min(8, elementRect.right - elementRect.left)
					) {
						return false;
					}
				}
			} catch {
				return false;
			}
			node = node.parentElement;
		}
	}
	// Occlusion: geometry inside the container/window is not
	// visibility when another surface paints over the whole
	// landed area (a retained pane, the mixer overlay, a modal
	// above settings). Sample the readable overlap region; one
	// sample hitting the section (or a descendant, or an
	// ancestor when the section is pointer-transparent) proves
	// an uncovered spot. Only a region where every sampled hit
	// is an unrelated element vetoes — a null hit is
	// inconclusive, never a false expiry.
	const doc = element.ownerDocument;
	if (doc != null && typeof doc.elementFromPoint === 'function') {
		const regionTop = Math.max(elementRect.top, containerRect.top, 0, clipTop);
		const regionBottom = Math.min(
			elementRect.bottom,
			containerRect.bottom,
			view != null && Number.isFinite(view.innerHeight)
				? view.innerHeight
				: elementRect.bottom,
			clipBottom,
		);
		const hasHorizontal = Number.isFinite(elementRect.left) && Number.isFinite(elementRect.right);
		const regionLeft = hasHorizontal
			? Math.max(elementRect.left, containerRect.left ?? elementRect.left, 0, clipLeft)
			: null;
		const regionRight = hasHorizontal
			? Math.min(
					elementRect.right,
					containerRect.right ?? elementRect.right,
					view != null && Number.isFinite(view.innerWidth)
						? view.innerWidth
						: elementRect.right,
					clipRight,
				)
			: null;
		if (
			regionBottom - regionTop >= 1 &&
			regionLeft != null &&
			regionRight != null &&
			regionRight - regionLeft >= 1
		) {
			const fractions = [0.25, 0.5, 0.75];
			let sawUnrelatedHit = false;
			let ownHits = 0;
			let unrelatedHits = 0;
			for (const fy of fractions) {
				for (const fx of fractions) {
					let hit: Element | null;
					try {
						hit = doc.elementFromPoint(
							regionLeft + (regionRight - regionLeft) * fx,
							regionTop + (regionBottom - regionTop) * fy,
						);
					} catch {
						hit = null;
					}
					if (hit == null) continue;
					if (
						hit === element ||
						(typeof element.contains === 'function' && element.contains(hit)) ||
						(typeof hit.contains === 'function' && hit.contains(element))
					) {
						ownHits += 1;
					} else {
						sawUnrelatedHit = true;
						unrelatedHits += 1;
					}
				}
			}
			// One uncovered sample in a mostly covered region
			// is not readable arrival: an overlay covering
			// eight of nine samples left a corner sliver that
			// proved reach. Require own hits to at least match
			// unrelated hits.
			if (sawUnrelatedHit && ownHits < unrelatedHits) return false;
		}
	}
	return true;
}

/** Whether an intent's deadline has passed beyond the final
 * proof tick's grace: a throttled interval that fires long
 * after the deadline and finds the section visible proved
 * arrival after the deadline, not by it — claiming 'reached'
 * there erased the expiry counter and the named failure. */
export function settingsSectionReachDeadlinePassed(startedAtMs: number, nowMs: number): boolean {
	return (
		!Number.isFinite(startedAtMs) ||
		!Number.isFinite(nowMs) ||
		nowMs > startedAtMs + SETTINGS_SECTION_REACH_DEADLINE_MS + SETTINGS_SECTION_REACH_INTERVAL_MS
	);
}

export interface SettingsSectionReachCounters {
	readonly intents: number;
	readonly reached: number;
	readonly expired: number;
	/** Intents replaced by a newer intent before landing. */
	readonly superseded: number;
}

/** Named failure for a section intent that never landed,
 * with the gate counters as evidence (attempts for this
 * intent; intents/reached/expired/superseded cumulative for
 * the surface, so a repeat failure is distinguishable from
 * the first). */
export function settingsSectionReachFailureText(
	sectionId: string,
	attempts: number,
	counters?: SettingsSectionReachCounters,
): string {
	const counterText =
		counters == null
			? ''
			: `・到達意図${counters.intents}件（到達${counters.reached}・満了${counters.expired}・上書き${counters.superseded}）`;
	return (
		`設定セクションへ到達できませんでした（settings-section-navigation-timeout）: ` +
		`${sectionId}・試行${attempts}回・期限${SETTINGS_SECTION_REACH_DEADLINE_MS}ms${counterText}。` +
		`対象が表示されていない可能性があります。`
	);
}

export type SettingsSectionReachOutcome = 'reached' | 'expired';

export interface SettingsSectionReachGate {
	/** Start (or restart) an intent; returns its generation. */
	begin: () => number;
	/** Claim terminal handling for a generation exactly once,
	 * recording its outcome in the counters. */
	claim: (
		generation: number,
		outcome?: SettingsSectionReachOutcome,
		nowMs?: number,
	) => boolean;
	/** Whether a generation is still the live intent. */
	isLive: (generation: number) => boolean;
	/** Abandon the live intent without a terminal claim (the
	 * surface unmounted / the query cleared): late ticks of
	 * the abandoned generation can no longer claim, consume
	 * or report against a newer intent. Counted as
	 * superseded when an intent was actually live. A scoped
	 * generation only abandons that generation: a stale
	 * surface's cleared-prop effect must not kill the newer
	 * intent another surface already began. */
	invalidate: (nowMs?: number, generation?: number) => void;
	/** Cumulative outcome counters for failure evidence. */
	counters: () => SettingsSectionReachCounters;
	/** Count one reach attempt for a live generation and
	 * return the intent's total attempts (across surfaces). */
	recordAttempt?: (generation: number) => number;
	/** Attempts recorded so far for a generation. */
	attempts?: (generation: number) => number;
}

/**
 * Generation + consume-once gate for one navigation surface.
 * The previous retry loops called onConsumed from both the
 * animation frame and the interval, so the second call could
 * clear a newer pending section that arrived in between.
 */
export function createSettingsSectionReachGate(): SettingsSectionReachGate {
	let generation = 0;
	let claimedGeneration = 0;
	const counters = {intents: 0, reached: 0, expired: 0, superseded: 0};
	const live = (): boolean => generation > 0 && claimedGeneration !== generation;
	return {
		begin: () => {
			if (live()) counters.superseded += 1;
			generation += 1;
			counters.intents += 1;
			return generation;
		},
		claim: (candidate, outcome = 'reached') => {
			if (candidate !== generation || claimedGeneration === candidate) return false;
			claimedGeneration = candidate;
			if (outcome === 'expired') counters.expired += 1;
			else counters.reached += 1;
			return true;
		},
		isLive: (candidate) => candidate === generation && claimedGeneration !== candidate,
		invalidate: (_nowMs, scopedGeneration) => {
			if (!live()) return;
			if (scopedGeneration != null && scopedGeneration !== generation) return;
			counters.superseded += 1;
			claimedGeneration = generation;
		},
		counters: () => ({...counters}),
	};
}

export interface SettingsSectionReachIntent {
	readonly sectionId: string;
	readonly generation: number;
	/** Wall-clock anchor of the single 5 s deadline. */
	readonly startedAtMs: number;
	readonly attempts: number;
	/** True when an existing live intent was resumed (surface
	 * switch) instead of a new intent being begun. */
	readonly resumed: boolean;
	/** Tab identity of the intent ('' = unknown, e.g. the
	 * mobile root list): the same section id requested in a
	 * different tab is a new intent, not a resume. */
	readonly scope: string;
}

export interface SettingsSectionReachSettledIntent {
	readonly sectionId: string;
	readonly generation: number;
	readonly outcome: SettingsSectionReachOutcome | 'superseded';
	readonly attempts: number;
}

export interface SettingsSectionReachOwner extends SettingsSectionReachGate {
	/** Terminal record of a settled generation, so the
	 * surface that loses the claim race can still mirror the
	 * named failure (with the full attempt count) and consume
	 * its stale pending prop instead of hanging. */
	settledIntent: (generation: number) => SettingsSectionReachSettledIntent | null;
	/** Begin an intent for a section, or resume the live one
	 * for the same section with its original deadline anchor
	 * and attempt count. A live intent abandoned for over
	 * twice the deadline (settings closed) is settled as
	 * expired in the counters and replaced by a fresh intent;
	 * one that merely straddled the deadline during a surface
	 * switch resumes on its original anchor and expires by
	 * name on the new surface. */
	beginOrResume: (sectionId: string, nowMs: number, scope?: string) => SettingsSectionReachIntent;
	recordAttempt: (generation: number) => number;
	/** Attempts recorded so far for a generation (no increment). */
	attempts: (generation: number) => number;
	/** Whether any pending-section intent is currently live
	 * (it owns the scroll landing). */
	hasLiveIntent: () => boolean;
	/** Whether the most recent intent for a section already
	 * settled (reached / expired / superseded / invalidated).
	 * A surface still holding that section id as a stale prop
	 * must not wait on it: the search renderer deferred its
	 * landing to a pending owner that had already claimed,
	 * then expired at its cap for a scroll nobody forbade. */
	hasSettledSectionIntent: (sectionId: string) => boolean;
}

/**
 * Single owner of the pending-section intent across surfaces.
 * Desktop and mobile views unmount/remount each other when
 * the window crosses the mobile breakpoint, and each used to
 * own a private gate + 5 s clock: flipping surfaces restarted
 * the deadline, reset the counters and dropped the failure
 * evidence, so an intent could be postponed indefinitely by
 * resizing and its expiry was never named. The owner lives
 * at module scope (like the diagnostics read counters), so
 * the intent, its anchor, attempts and counters survive the
 * switch; surfaces only run the retry loop for the
 * generation they resumed.
 */
export function createSettingsSectionReachOwner(): SettingsSectionReachOwner {
	const gate = createSettingsSectionReachGate();
	let live: {
		sectionId: string;
		generation: number;
		startedAtMs: number;
		attempts: number;
		scope: string;
	} | null =
		null;
	/** Bounded settled history by generation and by section:
	 * keeping only the most recent record lost the named
	 * failure (and attempt evidence) of a generation whose
	 * losing surface ticked after a newer intent had already
	 * settled, and a stale prop for an earlier section read
	 * as a not-yet-begun owner that still owned the scroll. */
	const settledByGeneration = new Map<number, SettingsSectionReachSettledIntent>();
	const settledSections = new Map<string, number>();
	const recordSettled = (outcome: SettingsSectionReachSettledIntent['outcome']): void => {
		if (live == null) return;
		settledByGeneration.set(live.generation, {
			sectionId: live.sectionId,
			generation: live.generation,
			outcome,
			attempts: live.attempts,
		});
		settledSections.delete(live.sectionId);
		settledSections.set(live.sectionId, live.generation);
		while (settledByGeneration.size > 32) {
			const oldest = settledByGeneration.keys().next().value;
			if (oldest == null) break;
			settledByGeneration.delete(oldest);
		}
		while (settledSections.size > 32) {
			const oldest = settledSections.keys().next().value;
			if (oldest == null) break;
			settledSections.delete(oldest);
		}
	};
	const settleStaleLive = (sectionId: string, nowMs: number, scope: string): void => {
		// A live intent that aged past its deadline with no
		// surface owning it (settings closed, surface switch
		// straddling the deadline, throttled timers) expired:
		// count it expired, never superseded, so the expiry
		// counter reaches evidence instead of being erased by
		// the next intent. Clock skew (now before the anchor)
		// is expired too, never a postponed deadline.
		if (live == null || !gate.isLive(live.generation)) return;
		if (
			!Number.isFinite(nowMs) ||
			nowMs < live.startedAtMs ||
			nowMs - live.startedAtMs > 2 * SETTINGS_SECTION_REACH_DEADLINE_MS ||
			((live.sectionId !== sectionId ||
				(live.scope !== '' && scope !== '' && live.scope !== scope)) &&
				settingsSectionReachDeadlinePassed(live.startedAtMs, nowMs))
		) {
			if (gate.claim(live.generation, 'expired')) recordSettled('expired');
			live = null;
		}
	};
	return {
		begin: (nowMs?: number) => {
			// A direct begin replacing a live intent that
			// already passed its deadline settles it expired,
			// not superseded: gate.begin alone erased the
			// expiry counter evidence.
			const atMs = nowMs ?? Date.now();
			if (
				live != null &&
				gate.isLive(live.generation) &&
				settingsSectionReachDeadlinePassed(live.startedAtMs, atMs)
			) {
				if (gate.claim(live.generation, 'expired')) recordSettled('expired');
			} else if (live != null && gate.isLive(live.generation)) {
				recordSettled('superseded');
			}
			const generation = gate.begin();
			live = null;
			return generation;
		},
		claim: (generation, outcome, nowMs = Date.now()) => {
			// A 'reached' claim landing long after the deadline
			// (throttled interval firing before the deadline
			// timer) is an expiry with late arrival, not proof
			// the deadline was met.
			const effectiveOutcome =
				outcome !== 'expired' &&
				nowMs != null &&
				live?.generation === generation &&
				(settingsSectionReachDeadlinePassed(live.startedAtMs, nowMs) ||
					// A claim stamped before the anchor is clock
					// skew, not proof the section was reached
					// inside its window.
					(Number.isFinite(nowMs) && nowMs < live.startedAtMs))
					? 'expired'
					: outcome;
			const claimed = gate.claim(generation, effectiveOutcome);
			if (claimed && live?.generation === generation) {
				recordSettled(effectiveOutcome ?? 'reached');
				live = null;
			}
			return claimed;
		},
		isLive: gate.isLive,
		invalidate: (nowMs = Date.now(), scopedGeneration) => {
			// Scoped abandonment only settles its own
			// generation: a stale surface clearing its prop
			// after a newer intent began must not kill it.
			if (scopedGeneration != null && live?.generation !== scopedGeneration) {
				gate.invalidate(nowMs, scopedGeneration);
				return;
			}
			// Abandonment after the deadline is an expiry, not a
			// supersede: clearing the section late must not
			// erase the named-failure counter. Omitting the
			// time used to count every late abandonment as a
			// supersede.
			if (
				live != null &&
				gate.isLive(live.generation) &&
				settingsSectionReachDeadlinePassed(live.startedAtMs, nowMs)
			) {
				if (gate.claim(live.generation, 'expired')) recordSettled('expired');
			} else {
				if (live != null && gate.isLive(live.generation)) {
					recordSettled('superseded');
				}
				gate.invalidate(nowMs, scopedGeneration);
			}
			live = null;
		},
		counters: gate.counters,
		beginOrResume: (sectionId, nowMs, scope = '') => {
			settleStaleLive(sectionId, nowMs, scope);
			if (
				live != null &&
				live.sectionId === sectionId &&
				// Same section in a different tab is a new user
				// intent with its own deadline: resuming the old
				// tab's anchor expired the fresh click at once
				// (or counted its landing against the old tab).
				// An unknown scope (mobile root) resumes and
				// adopts the known one, so a breakpoint switch
				// still shares the single deadline.
				(live.scope === '' || scope === '' || live.scope === scope) &&
				gate.isLive(live.generation) &&
				Number.isFinite(nowMs) &&
				nowMs >= live.startedAtMs
			) {
				if (live.scope === '') live.scope = scope;
				// Resume with the original anchor even when the
				// deadline just passed during a surface switch:
				// the new surface's deadline timer fires at once,
				// makes the final proof attempt and expires by
				// name. Restarting a fresh 5 s here let a switch
				// straddling the deadline postpone it; only an
				// intent abandoned for over twice the deadline
				// (settled expired above) starts fresh.
				return {...live, resumed: true};
			}
			if (live != null && gate.isLive(live.generation)) {
				recordSettled('superseded');
			}
			const generation = gate.begin();
			// A non-finite clock anchors at 0 (already past
			// the deadline, expiring by name on the surface's
			// first tick) instead of NaN, whose deadline
			// comparisons never fired and whose resume check
			// superseded the intent on every call.
			live = {
				sectionId,
				generation,
				startedAtMs: Number.isFinite(nowMs) ? nowMs : 0,
				attempts: 0,
				scope,
			};
			return {...live, resumed: false};
		},
		recordAttempt: (generation) => {
			// Only a live generation accrues attempts: a dead
			// surface loop ticking after the claim inflated
			// the evidence count of a settled intent.
			if (live == null || live.generation !== generation || !gate.isLive(generation)) {
				return live?.generation === generation ? live.attempts : 0;
			}
			live.attempts += 1;
			return live.attempts;
		},
		attempts: (generation) =>
			live?.generation === generation
				? live.attempts
				: (settledByGeneration.get(generation)?.attempts ?? 0),
		settledIntent: (generation) => {
			const settled = settledByGeneration.get(generation);
			return settled == null ? null : {...settled};
		},
		hasLiveIntent: () => live != null && gate.isLive(live.generation),
		hasSettledSectionIntent: (sectionId) =>
			settledSections.has(sectionId) &&
			!(live != null && live.sectionId === sectionId && gate.isLive(live.generation)),
	};
}

export interface SettingsSearchReachIntent {
	readonly query: string;
	/** Anchor of the query intent: matched-set churn under
	 * the same query never restarts it. */
	readonly startedAtMs: number;
	readonly generation: number;
	readonly attempts: number;
	readonly lastSectionIds: ReadonlyArray<string>;
	/** Deadline of the current generation. The first
	 * generation owes proof by startedAtMs + deadline; a
	 * generation begun after termination (new sections
	 * arriving late) or extended by never-seen sections is
	 * capped at startedAtMs + 2*deadline, so churn can
	 * neither postpone the named failure forever nor expire
	 * a just-arrived section on its first tick. */
	readonly deadlineAtMs: number;
	readonly resumed: boolean;
	/** Terminal outcome of the current generation, when it
	 * has settled: a remounted surface re-shows an expiry
	 * instead of resurrecting the intent or losing the
	 * named failure. */
	readonly outcome: SettingsSectionReachOutcome | null;
}

export interface SettingsSearchReachOwner {
	beginOrResume: (
		query: string,
		sectionIds: ReadonlyArray<string>,
		nowMs: number,
	) => SettingsSearchReachIntent;
	/** Query cleared: settle the live intent (expired past
	 * its deadline, else superseded); counters persist. A
	 * scoped generation only clears that generation: a stale
	 * surface's empty-query effect must not kill the newer
	 * query another surface already began. */
	clear: (nowMs: number, generation?: number) => void;
	/** Current intent without beginning a generation (the
	 * matched set churned empty: no new proof is owed, but
	 * the live deadline still has to expire by name). */
	peek: () => SettingsSearchReachIntent | null;
	claim: (
		generation: number,
		outcome: SettingsSectionReachOutcome,
		nowMs: number,
	) => boolean;
	isLive: (generation: number) => boolean;
	recordAttempt: (generation: number, nowMs: number) => number;
	counters: () => SettingsSectionReachCounters;
}

/**
 * Single owner of the settings-search reach intent. The
 * search renderer used to own a private gate + intent in
 * refs: clearing the query unmounted it (the empty-query
 * reset branch never ran on desktop), crossing the mobile
 * breakpoint unmounted it, and every remount restarted the
 * 5 s clock and zeroed the counters — churn could postpone
 * the named failure indefinitely and erase its evidence.
 * The owner lives at module scope; surfaces only run the
 * retry loop. An intent untouched for over twice the
 * deadline (settings closed, a later search session typing
 * the same query) is settled and replaced fresh, so a new
 * session never inherits a long-dead anchor.
 */
export function createSettingsSearchReachOwner(): SettingsSearchReachOwner {
	const gate = createSettingsSectionReachGate();
	let intent: {
		query: string;
		startedAtMs: number;
		generation: number;
		attempts: number;
		lastSectionIds: Array<string>;
		seenSectionIds: Set<string>;
		deadlineAtMs: number;
		lastSeenAtMs: number;
		outcome: SettingsSectionReachOutcome | null;
	} | null = null;
	const settleLive = (nowMs: number): void => {
		if (intent == null || !gate.isLive(intent.generation)) return;
		if (
			!Number.isFinite(nowMs) ||
			// Clock skew (settling before the anchor) is an
			// expiry, never a supersede that restarts the
			// deadline from the skewed clock.
			nowMs < intent.startedAtMs ||
			nowMs > intent.deadlineAtMs + SETTINGS_SECTION_REACH_INTERVAL_MS
		) {
			if (gate.claim(intent.generation, 'expired')) intent.outcome = 'expired';
		} else {
			gate.invalidate();
		}
	};
	const snapshot = (resumed: boolean): SettingsSearchReachIntent => ({
		query: intent!.query,
		startedAtMs: intent!.startedAtMs,
		generation: intent!.generation,
		attempts: intent!.attempts,
		lastSectionIds: [...intent!.lastSectionIds],
		deadlineAtMs: intent!.deadlineAtMs,
		resumed,
		outcome: intent!.outcome,
	});
	return {
		beginOrResume: (query, sectionIds, nowMs) => {
			const abandoned =
				intent != null &&
				(!Number.isFinite(nowMs) ||
					// A clock step back inside the window (before
					// last-seen, after the anchor) resumes the
					// original deadline; only a step back before
					// the anchor itself abandons the intent.
					nowMs < intent.startedAtMs ||
					nowMs - intent.lastSeenAtMs > 2 * SETTINGS_SECTION_REACH_DEADLINE_MS);
			if (intent == null || intent.query !== query || abandoned) {
				settleLive(nowMs);
				// A non-finite clock anchors at 0: already past
				// the deadline and expiring by name, never a NaN
				// deadline no timer comparison can cross.
				const anchorMs = Number.isFinite(nowMs) ? nowMs : 0;
				intent = {
					query,
					startedAtMs: anchorMs,
					generation: gate.begin(),
					attempts: 0,
					lastSectionIds: [...sectionIds],
					seenSectionIds: new Set(sectionIds),
					deadlineAtMs: anchorMs + SETTINGS_SECTION_REACH_DEADLINE_MS,
					lastSeenAtMs: anchorMs,
					outcome: null,
				};
				return snapshot(false);
			}
			if (Number.isFinite(nowMs) && nowMs > intent.lastSeenAtMs) {
				intent.lastSeenAtMs = nowMs;
			}
			intent.lastSectionIds = [...sectionIds];
			const capAtMs = intent.startedAtMs + 2 * SETTINGS_SECTION_REACH_DEADLINE_MS;
			const hasNewSection = sectionIds.some((id) => !intent!.seenSectionIds.has(id));
			for (const id of sectionIds) intent.seenSectionIds.add(id);
			if (!gate.isLive(intent.generation) && hasNewSection) {
				// Previous generation terminated (reached/expired)
				// and never-seen sections still owe proof: a new
				// generation under the capped deadline, never a
				// fresh 5 s and never an instant expiry for
				// sections that arrived after the anchor deadline.
				// The same matched set after termination owes
				// nothing: resurrecting it on every remount
				// (breakpoint switch) fought a manual collapse
				// after a reach and re-ran an expired intent
				// until it reached, erasing the named failure.
				intent.generation = gate.begin();
				intent.outcome = null;
				intent.deadlineAtMs = Math.min(
					capAtMs,
					Math.max(intent.deadlineAtMs, nowMs + SETTINGS_SECTION_REACH_DEADLINE_MS),
				);
			} else if (hasNewSection && gate.isLive(intent.generation)) {
				// A never-seen matched section arriving late in
				// the window still needs mount+expand time; extend
				// only to the cap. Re-adding a seen section (churn
				// flicker) extends nothing.
				intent.deadlineAtMs = Math.min(
					capAtMs,
					Math.max(
						intent.deadlineAtMs,
						nowMs + 10 * SETTINGS_SECTION_REACH_INTERVAL_MS,
					),
				);
			}
			return snapshot(true);
		},
		clear: (nowMs, scopedGeneration) => {
			if (scopedGeneration != null && intent?.generation !== scopedGeneration) return;
			settleLive(nowMs);
			intent = null;
		},
		peek: () => (intent == null ? null : snapshot(true)),
		claim: (generation, outcome, nowMs) => {
			const effectiveOutcome =
				outcome !== 'expired' &&
				intent?.generation === generation &&
				(!Number.isFinite(nowMs) ||
					// Before the anchor is clock skew, not a reach.
					nowMs < intent.startedAtMs ||
					nowMs > intent.deadlineAtMs + SETTINGS_SECTION_REACH_INTERVAL_MS)
					? 'expired'
					: outcome;
			const claimed = gate.claim(generation, effectiveOutcome);
			if (claimed && intent?.generation === generation) {
				intent.outcome = effectiveOutcome;
				if (Number.isFinite(nowMs) && nowMs > intent.lastSeenAtMs) {
					intent.lastSeenAtMs = nowMs;
				}
			}
			return claimed;
		},
		isLive: gate.isLive,
		recordAttempt: (generation, nowMs) => {
			// Only a live generation accrues attempts and
			// refreshes last-seen: a dead surface loop ticking
			// after the claim kept the intent 'seen' forever,
			// so a later session with the same query inherited
			// the capped old anchor instead of starting fresh.
			if (intent == null || intent.generation !== generation) return 0;
			if (!gate.isLive(generation)) return intent.attempts;
			intent.attempts += 1;
			if (Number.isFinite(nowMs) && nowMs > intent.lastSeenAtMs) {
				intent.lastSeenAtMs = nowMs;
			}
			return intent.attempts;
		},
		counters: gate.counters,
	};
}

const sharedPendingSectionOwner = createSettingsSectionReachOwner();
const sharedSearchReachOwner = createSettingsSearchReachOwner();

/** The shared search reach owner (survives renderer unmount). */
export function settingsSearchReachOwner(): SettingsSearchReachOwner {
	return sharedSearchReachOwner;
}

/** The shared pending-section owner (desktop + mobile). */
export function settingsPendingSectionReachOwner(): SettingsSectionReachOwner {
	return sharedPendingSectionOwner;
}
