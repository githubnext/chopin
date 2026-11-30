import type { Page } from "@playwright/test";

/**
 * A Mermaid drawing's words and lines measured against what the drawing paints behind them.
 *
 * The page's contrast walk (`contrast.ts`) reads a word's background through the DOM's ancestry,
 * which is how the page draws its surfaces, so it leaves drawings alone: a drawing's words sit on
 * shapes drawn before them, beside them in the tree. This reads every word (SVG text and the HTML
 * labels Mermaid draws in `foreignObject`) and every line between shapes, takes the point at its
 * centre, and paints that point as the browser does: the colour behind the drawing, then every shape
 * drawn before it whose fill holds the point (and the dot a marker draws at a line's start, where a
 * sequence's numbers sit), each at its opacity. Words need 4.5:1, or 3:1 when large; lines 3:1.
 */
export type DrawingPair = {
	/** The heading above the drawing on the audit plate, which names its kind. */
	kind: string;
	role: "text" | "line";
	text: string;
	fg: string;
	bg: string;
	ratio: number;
	threshold: number;
};

export function measureDrawings(page: Page, root: string): Promise<DrawingPair[]> {
	return page.evaluate(measure, root);
}

function measure(root: string): DrawingPair[] {
	type RGBA = [number, number, number, number];
	let canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
	let parse = (colour: string): RGBA | null => {
		if (!colour || colour === "none" || colour.startsWith("url(")) return null;
		canvas.clearRect(0, 0, 1, 1);
		canvas.fillStyle = "#000";
		canvas.fillStyle = colour;
		canvas.fillRect(0, 0, 1, 1);
		let [r, g, b, a] = canvas.getImageData(0, 0, 1, 1).data;
		return [r! / 255, g! / 255, b! / 255, a! / 255];
	};
	let over = (top: RGBA, under: RGBA): RGBA =>
		[0, 1, 2].map(i => top[i]! * top[3] + under[i]! * (1 - top[3])).concat(1) as RGBA;
	let luminance = (c: RGBA) =>
		[0.2126, 0.7152, 0.0722].reduce((sum, weight, i) => {
			let v = c[i]!;
			return sum + weight * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
		}, 0);
	let ratio = (a: RGBA, b: RGBA) => {
		let [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
		return Math.round(((high! + 0.05) / (low! + 0.05)) * 100) / 100;
	};
	let hex = (c: RGBA) =>
		"#" + c.slice(0, 3).map(v => Math.round(v * 255).toString(16).padStart(2, "0")).join("");
	let opacity = (element: Element, svg: Element) => {
		let product = 1;
		for (let at: Element | null = element; at && at !== svg.parentElement; at = at.parentElement) {
			product *= parseFloat(getComputedStyle(at).opacity);
		}
		return product;
	};
	let hidden = (element: Element) =>
		!!element.closest("defs, marker, clipPath, mask, pattern, symbol, style, title, desc")
		|| !element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
	/** The page behind the drawing: every background of its ancestors, composited. */
	let page = (svg: Element) => {
		let chain: Element[] = [];
		for (let at: Element | null = svg; at; at = at.parentElement) chain.unshift(at);
		let colour: RGBA = [1, 1, 1, 1];
		for (let at of chain) {
			let fill = parse(getComputedStyle(at).backgroundColor);
			if (fill && fill[3] > 0) colour = over(fill, colour);
		}
		return colour;
	};
	/** The dot a marker draws at the start of a zero-length line, if it holds the point. */
	let dot = (line: SVGLineElement, svg: Element, x: number, y: number): RGBA | null => {
		let { x1, y1, x2, y2 } = line;
		if (x1.baseVal.value !== x2.baseVal.value || y1.baseVal.value !== y2.baseVal.value) return null;
		let id = /#([^")']+)/.exec(line.getAttribute("marker-start") ?? "")?.[1];
		let marker = id ? svg.querySelector(`marker[id="${CSS.escape(id)}"]`) : null;
		let matrix = line.getScreenCTM();
		if (!(marker instanceof SVGMarkerElement) || !matrix) return null;
		let point = new DOMPoint(x, y).matrixTransform(matrix.inverse());
		let inner = new DOMPoint(
			point.x - x1.baseVal.value + marker.refX.baseVal.value,
			point.y - y1.baseVal.value + marker.refY.baseVal.value,
		);
		for (let shape of marker.querySelectorAll<SVGGeometryElement>("circle, rect, path, ellipse")) {
			let fill = parse(getComputedStyle(shape).fill);
			if (fill && fill[3] > 0 && shape.isPointInFill(inner)) return fill;
		}
		return null;
	};
	/** What is painted at a client point before `self`, over the page. */
	let behind = (svg: SVGSVGElement, self: Element, x: number, y: number) => {
		let colour = page(svg);
		for (let element of svg.querySelectorAll("*")) {
			if (element === self) break;
			if (self.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING) break;
			if (hidden(element)) continue;
			if (element instanceof SVGLineElement && element.getAttribute("marker-start")) {
				let fill = dot(element, svg, x, y);
				if (fill) colour = over(fill, colour);
			} else if (element instanceof SVGGeometryElement && !(element instanceof SVGLineElement)) {
				let style = getComputedStyle(element);
				let fill = parse(style.fill);
				let matrix = element.getScreenCTM();
				if (!fill || fill[3] === 0 || !matrix) continue;
				if (!element.isPointInFill(new DOMPoint(x, y).matrixTransform(matrix.inverse()))) continue;
				let alpha = fill[3] * parseFloat(style.fillOpacity) * opacity(element, svg);
				colour = over([fill[0], fill[1], fill[2], alpha], colour);
			} else if (element instanceof HTMLElement) {
				let fill = parse(getComputedStyle(element).backgroundColor);
				let box = element.getBoundingClientRect();
				if (!fill || fill[3] === 0) continue;
				if (x < box.left || x > box.right || y < box.top || y > box.bottom) continue;
				colour = over([fill[0], fill[1], fill[2], fill[3] * opacity(element, svg)], colour);
			}
		}
		// An HTML label's own background is behind its own words.
		if (self instanceof HTMLElement) {
			let fill = parse(getComputedStyle(self).backgroundColor);
			if (fill && fill[3] > 0) {
				colour = over([fill[0], fill[1], fill[2], fill[3] * opacity(self, svg)], colour);
			}
		}
		return colour;
	};

	let pairs: DrawingPair[] = [];
	let drawings = [...document.querySelectorAll(root)].flatMap(node => [
		...node.querySelectorAll<SVGSVGElement>(".plan-diagram > svg"),
	]);
	for (let svg of drawings) {
		let block = svg.closest("[data-plan-language]");
		let kind = block?.previousElementSibling?.textContent?.trim() ?? "";
		for (let element of svg.querySelectorAll<HTMLElement | SVGElement>("*")) {
			if (hidden(element)) continue;
			let own = [...element.childNodes].filter(node => node.nodeType === Node.TEXT_NODE)
				.map(node => node.textContent).join("").trim();
			if (!/[\p{L}\p{N}]/u.test(own)) continue;
			let html = element instanceof HTMLElement;
			let style = getComputedStyle(element);
			let ink = parse(html ? style.color : style.fill);
			let box = element.getBoundingClientRect();
			if (!ink || box.width < 1 || box.height < 1) continue;
			let alpha = ink[3] * (html ? 1 : parseFloat(style.fillOpacity)) * opacity(element, svg);
			let x = box.left + box.width / 2;
			let y = box.top + box.height / 2;
			let back = behind(svg, element, x, y);
			let front = over([ink[0], ink[1], ink[2], alpha], back);
			let size = parseFloat(style.fontSize);
			let large = size >= 24 || (size >= 18.66 && parseInt(style.fontWeight, 10) >= 700);
			pairs.push({
				kind,
				role: "text",
				text: own.replace(/\s+/g, " ").slice(0, 40),
				fg: hex(front),
				bg: hex(back),
				ratio: ratio(front, back),
				threshold: large ? 3 : 4.5,
			});
		}
		// Lines between shapes: flowchart edges, class and ER relations, state transitions, messages.
		for (
			let line of svg.querySelectorAll<SVGGeometryElement>(
				".flowchart-link, .relation, .transition, .messageLine0, .messageLine1, .relationshipLine",
			)
		) {
			if (!(line instanceof SVGGeometryElement) || hidden(line)) continue;
			let style = getComputedStyle(line);
			let stroke = parse(style.stroke);
			let matrix = line.getScreenCTM();
			let length = line.getTotalLength();
			if (!stroke || !matrix || !length) continue;
			let middle = line.getPointAtLength(length / 2).matrixTransform(matrix);
			let back = behind(svg, line, middle.x, middle.y);
			let alpha = stroke[3] * parseFloat(style.strokeOpacity) * opacity(line, svg);
			let front = over([stroke[0], stroke[1], stroke[2], alpha], back);
			pairs.push({
				kind,
				role: "line",
				text: line.id || (line.getAttribute("class") ?? ""),
				fg: hex(front),
				bg: hex(back),
				ratio: ratio(front, back),
				threshold: 3,
			});
		}
	}
	return pairs;
}
