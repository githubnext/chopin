/**
 * Every word of a Mermaid drawing readable on what is drawn behind it, in the page's theme.
 *
 * Chopin's stylesheet and night colours (`mermaid-theme.ts`) restyle what Mermaid draws from its
 * theme, and give its words the page's inks. A drawing also brings colours of its own: those its
 * author wrote (`classDef`, `style`, a theme in its front matter or a directive) and the palettes a
 * few kinds draw with whatever the theme (C4, Cynefin, event modelling, a packet's or a tree's black
 * words). They are chosen for Mermaid's light page. At night a pastel box, or a pastel row of an
 * entity, kept its fill while its words turned to the night's light ink, and black words stayed
 * black on the dark page.
 *
 * So once a drawing is laid out, at night each surface a word sits on that is not one of the page's
 * own colours turns over as Chopin's colour ramps do (`nightSurface`): its own hue, at the lightness
 * that step has at night. Then, in either theme, every word is measured against the colours painted
 * under it and, below AA, given an ink that reads (`readableInk`): coloured words keep their hue at a
 * lightness that reaches AA, and greys take whichever of the page's inks reads. A line the drawing
 * coloured itself is kept at 3:1 the same way.
 */

import { channels, contrast, legible, toHex, toOklab } from "./code-theme";

import type { Theme } from "../theme";

/** Words need 4.5:1, large words and lines 3:1 (WCAG 2.2 AA). */
const TEXT_RATIO = 4.5;
const LARGE_RATIO = 3;
const LINE_RATIO = 3;
/**
 * A colour chosen here aims this far past the ratio it needs: the browser blends a translucent
 * fill in its own rounding, which can land a colour chosen at exactly 4.5:1 a hair under it.
 */
const MARGIN = 0.05;
/** A fill drawn fainter than this is a wash over what is behind it, not a surface. */
const WASH = 0.25;

/**
 * How lightness turns over at night in Chopin's colour ramps (`packages/visuals/theme.css`), in
 * OKLCH: the page, then steps 3 to 8 of each hue (its surfaces, washes and borders), each at its
 * lightness by day and at night. A colour as dark as a solid step keeps its lightness.
 */
export const TURN: readonly (readonly [day: number, night: number])[] = [
	[1, 0.245],
	[0.958, 0.3],
	[0.92, 0.335],
	[0.888, 0.37],
	[0.854, 0.415],
	[0.806, 0.475],
	[0.745, 0.565],
	[0.6, 0.6],
];

/** The OKLCH lightness a surface of `day`'s lightness has at night. */
export function nightLightness(day: number): number {
	if (day >= TURN[0]![0]) return TURN[0]![1];
	for (let index = 1; index < TURN.length; index++) {
		let [high, highNight] = TURN[index - 1]!;
		let [low, lowNight] = TURN[index]!;
		if (day >= low) return lowNight + ((day - low) / (high - low)) * (highNight - lowNight);
	}
	return day;
}

/**
 * A surface chosen for the light page, as it is at night: its hue at the night lightness of its step,
 * with as much of its chroma as sRGB holds there. A dark colour is already a night colour.
 */
export function nightSurface(colour: string): string {
	let [lightness, a, b] = toOklab(channels(colour));
	let night = nightLightness(lightness);
	if (night === lightness) return colour;
	for (let keep = 1; keep > 0; keep -= 0.05) {
		let candidate = toHex(night, a * keep, b * keep);
		let [l, x, y] = toOklab(channels(candidate));
		if (Math.abs(l - night) < 0.01 && Math.hypot(x - a * keep, y - b * keep) < 0.01) {
			return candidate;
		}
	}
	return toHex(night, 0, 0);
}

/** Below this OKLCH chroma a colour is a grey (black, Mermaid's #333, the page's inks). */
const GREY = 0.03;

/**
 * Words of `colour` on `ground`, as they reach `ratio`: as they are when they do; a coloured word
 * in its own hue, moved away from the ground; a grey word in the first of the page's `inks` that
 * reads, or the better of them moved away from the ground when neither does.
 */
export function readableInk(
	colour: string,
	ground: string,
	ratio: number,
	inks: readonly string[],
): string {
	if (contrast(colour, ground) >= ratio) return colour;
	let [, a, b] = toOklab(channels(colour));
	if (Math.hypot(a, b) >= GREY) return legible(colour, ground, ratio);
	let ink = inks.find(candidate => contrast(candidate, ground) >= ratio);
	if (ink) return ink;
	let best = inks.reduce(
		(most, candidate) => contrast(candidate, ground) > contrast(most, ground) ? candidate : most,
		colour,
	);
	return legible(best, ground, ratio);
}

/** A page token by name, and the sRGB hex the page draws it in now. */
export type Token = { name: string; hex: string };

export type Palette = {
	/** The page the drawing sits on. */
	page: Token;
	/** The page's inks for words, in the order they are preferred. */
	inks: readonly Token[];
	/** Every colour the page's own stylesheet and night colours give a drawing, as hex. */
	own: ReadonlySet<string>;
	/** Any CSS colour as sRGB hex and its alpha, or nothing for `none` and paint servers. */
	parse(colour: string): { hex: string; alpha: number } | undefined;
};

type RGBA = [number, number, number, number];

function rgba(hex: string, alpha: number): RGBA {
	return [...channels(hex), alpha] as RGBA;
}

function over(top: RGBA, under: RGBA): RGBA {
	let a = top[3];
	return [0, 1, 2].map(at => top[at]! * a + under[at]! * (1 - a)).concat(1) as RGBA;
}

function hexOf(colour: RGBA): string {
	return "#"
		+ colour.slice(0, 3).map(value =>
			Math.round(Math.max(0, Math.min(1, value)) * 255).toString(16).padStart(2, "0")
		).join("");
}

/** Something painted: where, in what colour, and whether the page's own colours include it. */
type Paint = {
	element: SVGElement | HTMLElement;
	order: number;
	hex: string;
	alpha: number;
	own: boolean;
	hit(x: number, y: number): boolean;
};

type Words = {
	element: SVGElement | HTMLElement;
	order: number;
	hex: string;
	alpha: number;
	x: number;
	y: number;
	ratio: number;
};

type Line = {
	element: SVGElement;
	order: number;
	hex: string;
	alpha: number;
	x: number;
	y: number;
};

const UNDRAWN = "defs, marker, clipPath, mask, pattern, symbol, style, title, desc";

/** A line that connects shapes, not a grid or a frame: it has an arrow, or is named so. */
const CONNECTOR = /\b(?:flowchart-link|relation|transition|messageLine\d|relationshipLine)\b/;

/** How opaque an element is drawn within the drawing: its own opacity and every group's. */
function opacities(svg: SVGSVGElement): (element: Element) => number {
	let known = new Map<Element, number>();
	let of = (element: Element): number => {
		let value = known.get(element);
		if (value !== undefined) return value;
		value = parseFloat(getComputedStyle(element).opacity) || 0;
		let parent = element.parentElement;
		if (element !== svg && parent) value *= of(parent);
		known.set(element, value);
		return value;
	};
	return of;
}

/** The text of an element itself, not of its children. */
function ownText(element: Element): string {
	let text = "";
	for (let node of element.childNodes) {
		if (node.nodeType === Node.TEXT_NODE) text += node.textContent;
	}
	return text.trim();
}

function within(box: DOMRect, x: number, y: number): boolean {
	return x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
}

/** A client point in an element's own user space. */
function local(element: SVGGraphicsElement, x: number, y: number): DOMPoint | undefined {
	let matrix = element.getScreenCTM();
	return matrix ? new DOMPoint(x, y).matrixTransform(matrix.inverse()) : undefined;
}

/**
 * The filled shapes of the marker a zero-length line draws as a dot at its start (a sequence's
 * numbers sit on one), where they are drawn.
 */
function markerDots(
	line: SVGLineElement,
	svg: SVGSVGElement,
	order: number,
	palette: Palette,
	opacity: (element: Element) => number,
): Paint[] {
	let { x1, y1, x2, y2 } = line;
	if (x1.baseVal.value !== x2.baseVal.value || y1.baseVal.value !== y2.baseVal.value) return [];
	let reference = /url\(["']?#([^"')]+)["']?\)/.exec(line.getAttribute("marker-start") ?? "")?.[1];
	let marker = reference ? svg.querySelector(`marker[id="${CSS.escape(reference)}"]`) : null;
	if (!(marker instanceof SVGMarkerElement)) return [];
	let refX = marker.refX.baseVal.value;
	let refY = marker.refY.baseVal.value;
	let paints: Paint[] = [];
	for (let shape of marker.querySelectorAll<SVGGeometryElement>("circle, rect, path, ellipse")) {
		let fill = palette.parse(getComputedStyle(shape).fill);
		if (!fill || fill.alpha === 0) continue;
		paints.push({
			element: shape,
			order,
			hex: fill.hex,
			alpha: fill.alpha * opacity(line),
			own: true,
			hit(x, y) {
				let point = local(line, x, y);
				if (!point) return false;
				return shape.isPointInFill(
					new DOMPoint(point.x - x1.baseVal.value + refX, point.y - y1.baseVal.value + refY),
				);
			},
		});
	}
	return paints;
}

/**
 * Settles a laid-out drawing's colours for `theme`, writing what changes onto the elements
 * themselves, ahead of any stylesheet rule.
 */
export function settleContrast(svg: SVGSVGElement, theme: Theme, palette: Palette) {
	let paints: Paint[] = [];
	let words: Words[] = [];
	let lines: Line[] = [];
	let order = 0;
	let opacity = opacities(svg);

	for (let element of svg.querySelectorAll<SVGElement | HTMLElement>("*")) {
		if (element.closest(UNDRAWN) || !element.checkVisibility()) continue;
		order++;
		let style = getComputedStyle(element);
		let html = element instanceof HTMLElement;
		if (html) {
			let background = palette.parse(style.backgroundColor);
			let box = element.getBoundingClientRect();
			if (background && background.alpha > 0 && box.width > 0 && box.height > 0) {
				paints.push({
					element,
					order,
					hex: background.hex,
					alpha: background.alpha * opacity(element),
					own: palette.own.has(background.hex),
					hit: (x, y) => within(box, x, y),
				});
			}
		} else if (element instanceof SVGGeometryElement && !(element instanceof SVGLineElement)) {
			let fill = palette.parse(style.fill);
			let box = element.getBoundingClientRect();
			let alpha = (fill?.alpha ?? 0) * parseFloat(style.fillOpacity) * opacity(element);
			if (fill && alpha > 0 && box.width > 0 && box.height > 0) {
				paints.push({
					element,
					order,
					hex: fill.hex,
					alpha,
					own: palette.own.has(fill.hex),
					hit(x, y) {
						if (!within(box, x, y)) return false;
						let point = local(element, x, y);
						return !!point && element.isPointInFill(point);
					},
				});
			}
		}
		if (element instanceof SVGGeometryElement) {
			let stroke = palette.parse(style.stroke);
			let width = parseFloat(style.strokeWidth);
			let open = element instanceof SVGLineElement || !palette.parse(style.fill)?.alpha;
			let connects = open && (CONNECTOR.test(element.getAttribute("class") ?? "")
				|| element.hasAttribute("marker-end") || element.hasAttribute("marker-start"));
			let length = connects && stroke && width > 0 ? element.getTotalLength() : 0;
			let matrix = element.getScreenCTM();
			if (stroke && length > 0 && matrix) {
				let middle = element.getPointAtLength(length / 2).matrixTransform(matrix);
				lines.push({
					element,
					order,
					hex: stroke.hex,
					alpha: stroke.alpha * parseFloat(style.strokeOpacity) * opacity(element),
					x: middle.x,
					y: middle.y,
				});
			}
			if (element instanceof SVGLineElement) {
				paints.push(...markerDots(element, svg, order, palette, opacity));
			}
		}
		if (!ownText(element)) continue;
		let ink = palette.parse(html ? style.color : style.fill);
		let box = element.getBoundingClientRect();
		if (!ink || box.width === 0 || box.height === 0) continue;
		let alpha = ink.alpha * (html ? 1 : parseFloat(style.fillOpacity)) * opacity(element);
		if (alpha < 0.1) continue;
		let size = parseFloat(style.fontSize);
		let large = size >= 24 || (size >= 18.66 && parseInt(style.fontWeight, 10) >= 700);
		words.push({
			element,
			order: ++order,
			hex: ink.hex,
			alpha,
			x: box.left + box.width / 2,
			y: box.top + box.height / 2,
			ratio: large ? LARGE_RATIO : TEXT_RATIO,
		});
	}

	let under = (x: number, y: number, before: number) =>
		paints.filter(paint => paint.order < before && paint.hit(x, y));

	// At night, a surface of the drawing's own that words sit on turns over as the page's do. A
	// faint wash (a Venn diagram's sets) stays as it is: the page shows through it.
	let turned = new Map<Paint, string>();
	if (theme === "dark") {
		for (let { x, y, order: before } of words) {
			for (let paint of under(x, y, before)) {
				if (paint.own || paint.alpha < WASH || turned.has(paint)) continue;
				let night = nightSurface(paint.hex);
				if (night !== paint.hex) turned.set(paint, night);
			}
		}
	}

	/** What is painted under a point, and whether it is all the page's own colours. */
	let ground = (x: number, y: number, before: number) => {
		let colour = rgba(palette.page.hex, 1);
		let own = true;
		for (let paint of under(x, y, before)) {
			colour = over(rgba(turned.get(paint) ?? paint.hex, paint.alpha), colour);
			own &&= paint.own;
		}
		return { hex: hexOf(colour), own };
	};

	let recolour: [SVGElement | HTMLElement, string, string][] = [];
	for (let [paint, night] of turned) {
		let property = paint.element instanceof HTMLElement ? "background-color" : "fill";
		recolour.push([paint.element, property, night]);
	}

	// A connecting line the drawing coloured itself is kept at 3:1 on what it crosses, in its hue.
	for (let line of lines) {
		if (palette.own.has(line.hex)) continue;
		let behind = ground(line.x, line.y, line.order);
		let drawn = hexOf(over(rgba(line.hex, line.alpha), rgba(behind.hex, 1)));
		if (contrast(drawn, behind.hex) >= LINE_RATIO) continue;
		recolour.push([line.element, "stroke", legible(line.hex, behind.hex, LINE_RATIO + MARGIN)]);
	}

	let inks = palette.inks.map(ink => ink.hex);
	for (let word of words) {
		let behind = ground(word.x, word.y, word.order);
		let drawn = hexOf(over(rgba(word.hex, word.alpha), rgba(behind.hex, 1)));
		if (contrast(drawn, behind.hex) >= word.ratio) continue;
		let ink = readableInk(word.hex, behind.hex, word.ratio + MARGIN, inks);
		// On the page's own colours, a page ink follows the page, as the drawing's ground does.
		let token = behind.own ? palette.inks.find(candidate => candidate.hex === ink) : undefined;
		recolour.push([
			word.element,
			word.element instanceof HTMLElement ? "color" : "fill",
			token ? `var(${token.name})` : ink,
		]);
	}

	for (let [element, property, value] of recolour) {
		element.style.setProperty(property, value, "important");
	}
}
