/**
 * The first screen of a document this reader opened before, drawn from the copy this browser kept of
 * it before the editor has been built, and before the app around it has been: reopening shows the
 * document where it will be, at once.
 *
 * What is kept is a picture, not the document: the top of the editor's rendered blocks as they stood
 * when the copy was kept (`capture`, in the same task as the copy, so it holds nothing the server had
 * not acknowledged), the style rules that drew them and where the document's column sat. It is shown
 * only to the account that kept it, on the build, theme and window size it was taken at, in a closed
 * shadow root, inert and hidden from assistive technology (the editor is the document; this only
 * stands in its place), and goes the moment the editor shows the document itself, the reader goes
 * elsewhere or the server refuses the document.
 */

import { safeLocalStorage } from "@chopin/editor/browser-storage";

import { runningBuild } from "./wire-loss";
import { storedDocumentView } from "./workspace-model";

/** What is kept of the top of a document, beside its state. */
export type FirstScreen = {
	/** The build that drew it: its classes and style rules mean nothing to another. */
	build: string;
	theme: string;
	/** The window it was drawn in, which the column's place depends on. */
	width: number;
	height: number;
	/** Where the document's scrolling column sat in that window, and the sheet behind it. */
	frame: { left: number; top: number; width: number; height: number };
	background: string;
	/** The elements from the workspace down to the editor's content, outermost first. */
	chain: Array<{ tag: string; attributes: Array<[string, string]> }>;
	/** The top blocks of the document, as the editor drew them. */
	html: string;
	/** The page's style rules that draw them, its root's rewritten for the picture's own. */
	css: string;
};

/**
 * Past these the first screen is not kept: a screenful of blocks is a few kilobytes, and the rules
 * that draw it some tens.
 */
const MAX_HTML = 256 * 1024;
const MAX_CSS = 512 * 1024;
/** Nothing in a picture runs: no handler, and no element that runs, loads a frame or submits. */
const HANDLERS = /^on/i;
const DROPPED_ELEMENTS = "script, style, link, meta, base, iframe, frame, object, embed, form, "
	+ "template, noscript, input, textarea, select";
const URL_ATTRIBUTES = new Set(["href", "src", "xlink:href", "action", "formaction", "srcset"]);

function attributes(element: Element): Array<[string, string]> {
	return [...element.attributes]
		.filter(({ name }) => !HANDLERS.test(name))
		.map(attribute => [attribute.name, attribute.value]);
}

/** Remove from `root` everything a picture must not carry or do. */
function clean(root: Element | DocumentFragment): void {
	for (let element of root.querySelectorAll(DROPPED_ELEMENTS)) element.remove();
	for (let element of root.querySelectorAll("*")) {
		for (let { name, value } of Array.from(element.attributes)) {
			let unsafe = URL_ATTRIBUTES.has(name.toLowerCase())
				&& /^\s*(?:javascript|vbscript|data:(?!image\/))/i.test(value);
			if (HANDLERS.test(name) || unsafe) element.removeAttribute(name);
		}
	}
}

/** What keeps a document's column from being what the reader sees, though it is laid out. */
const HIDDEN = '[data-content-swap-state="closed"], [data-content-swap-state="outgoing"], '
	+ '[data-child-recede], [inert], [aria-hidden="true"]';

/**
 * The top of the document in the room `channel`, as drawn now, or nothing where it is not on screen
 * (another view, an earlier version, a document still loading). Called as the copy is kept.
 */
export function capture(channel: string): FirstScreen | undefined {
	let drawn = runningBuild(document);
	let room = document.querySelector(`[data-workspace-room="${CSS.escape(channel)}"]`);
	let scroller = room?.querySelector<HTMLElement>("[data-live-document] [data-plan-scroll]");
	let content = scroller?.querySelector(".plan-content");
	if (!drawn || !room || !scroller || !content || !scroller.offsetParent) return undefined;
	// Not the Document view on show: another view in front of it, or a child open over it.
	if (scroller.closest(HIDDEN)) return undefined;

	let frame = scroller.getBoundingClientRect();
	let start = content.getBoundingClientRect().top - frame.top + scroller.scrollTop;
	let blocks: Element[] = [];
	for (let block of content.children) {
		let top = block.getBoundingClientRect().top - frame.top + scroller.scrollTop;
		if (top - start >= frame.height) break;
		blocks.push(block.cloneNode(true) as Element);
	}
	if (blocks.length === 0) return undefined;
	let holder = document.createElement("div");
	holder.append(...blocks);
	clean(holder);
	let html = holder.innerHTML;
	if (html.length > MAX_HTML) return undefined;

	let background = "transparent";
	for (let element: Element | null = scroller; element; element = element.parentElement) {
		let color = getComputedStyle(element).backgroundColor;
		if (color && color !== "transparent" && color !== "rgba(0, 0, 0, 0)") {
			background = color;
			break;
		}
	}
	let chain: FirstScreen["chain"] = [];
	for (let element: Element | null = content; element; element = element.parentElement) {
		chain.unshift({ tag: element.localName, attributes: attributes(element) });
		if (element === room) break;
	}
	let css = rules(picture(chain, holder));
	if (css.length > MAX_CSS) return undefined;
	return {
		build: drawn,
		theme: document.documentElement.dataset.theme ?? "",
		width: innerWidth,
		height: innerHeight,
		frame: { left: frame.left, top: frame.top, width: frame.width, height: frame.height },
		background,
		chain,
		html,
		css,
	};
}

/**
 * The picture's elements: a stand-in for the page's root, as its style rules expect to find it above
 * all (its class, language and data attributes, and `data-page-root`, on a box of no size), the
 * elements from the workspace down to the editor, and the blocks of `content` inside the last.
 */
function picture(chain: FirstScreen["chain"], content: Element | DocumentFragment): HTMLElement {
	let root = document.createElement("div");
	for (let { name, value } of document.documentElement.attributes) {
		if (name === "class" || name === "lang" || name.startsWith("data-")) {
			root.setAttribute(name, value);
		}
	}
	root.setAttribute("data-page-root", "");
	root.style.display = "contents";
	let parent: HTMLElement = root;
	for (let link of chain) {
		let element = document.createElement(link.tag === "main" ? "main" : "div");
		for (let [name, value] of link.attributes) {
			if (!HANDLERS.test(name)) element.setAttribute(name, value);
		}
		parent.append(element);
		parent = element;
	}
	parent.append(...content.childNodes);
	return root;
}

/** Pseudo-elements and states a picture never has, left out when asking whether a rule reaches it. */
const UNMATCHABLE =
	/::?(?:before|after|marker|placeholder|selection|backdrop|first-line|first-letter|file-selector-button|-webkit-[\w-]+|-moz-[\w-]+)(?:\([^)]*\))?|:(?:hover|focus-visible|focus-within|focus|active|visited|target)(?![\w-])/g;

/** A selector list cut at its top-level commas, never inside brackets, parentheses or quotes. */
function selectors(list: string): string[] {
	let out: string[] = [];
	let depth = 0;
	let quote = "";
	let start = 0;
	for (let [at, char] of Array.from(list).entries()) {
		if (quote) {
			if (char === quote && list[at - 1] !== "\\") quote = "";
		} else if (char === '"' || char === "'") {
			quote = char;
		} else if (char === "(" || char === "[") {
			depth++;
		} else if (char === ")" || char === "]") {
			depth--;
		} else if (char === "," && depth === 0) {
			out.push(list.slice(start, at).trim());
			start = at + 1;
		}
	}
	out.push(list.slice(start).trim());
	return out;
}

/** A selector that starts at the page's root. */
const ROOTED = /^(?::root|html)(?![\w-])/;

/**
 * The page's style rules that reach the elements of `root`, in their order and their conditions
 * (media, supports, container queries and cascade layers), with the order of the layers and the
 * animations. A rule that starts at the page's root (`:root`, `html`) starts at the picture's
 * stand-in for it instead, since the page's own root is outside the picture's shadow tree.
 */
function rules(root: HTMLElement): string {
	let reaches = (selector: string): boolean => {
		let tried = selector.replace(UNMATCHABLE, "").trim() || "*";
		try {
			return root.matches(tried) || root.querySelector(tried) !== null;
		} catch {
			return true;
		}
	};
	let walk = (list: CSSRuleList): string[] =>
		Array.from(list).flatMap(rule => {
			if (rule instanceof CSSStyleRule) {
				let pieces = selectors(rule.selectorText);
				if (pieces.some(piece => ROOTED.test(piece))) {
					let moved = pieces.map(piece => piece.replace(ROOTED, "[data-page-root]"));
					return [`${moved.join(",")}{${rule.style.cssText}}`];
				}
				return reaches(rule.selectorText) ? [rule.cssText] : [];
			}
			if (rule instanceof CSSGroupingRule) {
				let inner = walk(rule.cssRules);
				let head = rule.cssText.slice(0, rule.cssText.indexOf("{"));
				return inner.length || rule instanceof CSSLayerBlockRule
					? [`${head}{${inner.join("")}}`]
					: [];
			}
			// The order of the page's cascade layers, and its animations. Anything else that is not a
			// style rule (fonts, registered properties) belongs to the whole page, which has it already.
			return rule instanceof CSSLayerStatementRule || rule instanceof CSSKeyframesRule
				? [rule.cssText]
				: [];
		});
	return Array.from(document.styleSheets).flatMap(sheet => {
		try {
			return walk(sheet.cssRules);
		} catch {
			return [];
		}
	}).join("\n");
}

/** Whether `screen` can stand in for the document in this page as it is now. */
function fits(screen: FirstScreen): boolean {
	return screen.build === runningBuild(document)
		&& screen.theme === (document.documentElement.dataset.theme ?? "")
		&& screen.width === innerWidth
		&& screen.height === innerHeight;
}

let shown: { host: HTMLElement; path: string; channel: string; timer: number } | undefined;
/**
 * The documents whose editor already shows them, and whether this page shows no first screen at all
 * any more: a first screen is for the moments before the editor, never after it.
 */
let ended = new Set<string>();
let over = false;

/** How long a first screen may stand in before it is taken down whatever happened. */
const MAX_SHOWN_MS = 10_000;

/**
 * Draw `screen` for the document `channel` at `path`, pinned where its column was.
 *
 * It is drawn in a closed shadow root, so no query of the page's, nor any test's, ever finds the
 * picture's elements in place of the room's own, however alike their classes are, with the rules
 * that drew it in a style of its own: nothing waits on a stylesheet, and it is never unstyled.
 */
function show(screen: FirstScreen, channel: string, path: string): void {
	if (shown || over || ended.has(channel) || location.pathname !== path || !fits(screen)) return;

	let template = document.createElement("template");
	template.innerHTML = screen.html;
	clean(template.content);

	let host = document.createElement("div");
	host.inert = true;
	host.setAttribute("aria-hidden", "true");
	let { left, top, width, height } = screen.frame;
	Object.assign(host.style, {
		position: "fixed",
		left: `${Number(left)}px`,
		top: `${Number(top)}px`,
		width: `${Number(width)}px`,
		height: `${Number(height)}px`,
		overflow: "hidden",
		zIndex: "1",
		pointerEvents: "none",
		backgroundColor: screen.background,
	});
	let shadow = host.attachShadow({ mode: "closed" });
	let style = document.createElement("style");
	style.textContent = screen.css;
	let root = picture(screen.chain, template.content);
	// The elements around the column are kept for the selectors that style what is inside, not for
	// their boxes; the column fills the pinned host.
	for (let element of root.querySelectorAll<HTMLElement>("*:has([data-plan-scroll])")) {
		element.style.setProperty("display", "contents", "important");
	}
	let column = root.querySelector<HTMLElement>("[data-plan-scroll]");
	if (column) Object.assign(column.style, { position: "absolute", inset: "0", overflow: "hidden" });
	shadow.append(style, root);

	let timer = window.setTimeout(() => hide(), MAX_SHOWN_MS);
	shown = { host, path, channel, timer };
	document.body.append(host);
	host.setAttribute("data-plan-first-screen", "");
	// Going elsewhere takes it down, however the route changed, and so does the window changing or
	// the document's column turning out to sit elsewhere now (a sidebar or Chat shown or hidden):
	// measured when the room draws its column, and again whenever its size changes.
	let measured: Element | undefined;
	let resized = new ResizeObserver(() => {
		let now = measured?.getBoundingClientRect();
		let { left, top, width } = screen.frame;
		let moved = now && [now.left - left, now.top - top, now.width - width]
			.some(difference => Math.abs(difference) > 1);
		if (moved) hide();
	});
	let watch = () => {
		if (shown?.host !== host) return resized.disconnect();
		if (location.pathname !== path || !fits(screen)) return hide();
		let live = document.querySelector("[data-live-document] [data-plan-scroll]");
		if (live && live !== measured) {
			if (measured) resized.unobserve(measured);
			measured = live;
			resized.observe(live);
		}
		requestAnimationFrame(watch);
	};
	requestAnimationFrame(watch);
}

/**
 * Take down the first screen of `channel`, whose editor shows it now or which the server refused, or,
 * with no `channel`, any first screen this page shows or would show.
 */
export function hide(channel?: string): void {
	if (channel === undefined) over = true;
	else ended.add(channel);
	if (waiting && (channel === undefined || waiting.channel === channel)) waiting = undefined;
	if (!shown || channel !== undefined && shown.channel !== channel) return;
	clearTimeout(shown.timer);
	shown.host.remove();
	shown = undefined;
}

/**
 * What this page is to show once its account is known: a first screen is shown as soon as the session
 * names the account that kept it, before the server has looked the document up, and taken down, its
 * copy deleted, the moment the server refuses it (`forgetDocumentAt`, `KeptDocument.refuse`).
 */
let waiting: { path: string; owner: string; channel: string; screen: FirstScreen } | undefined;
let account: string | undefined;

function attempt(): void {
	if (!waiting || account !== waiting.owner) return;
	let { channel, path, screen } = waiting;
	waiting = undefined;
	show(screen, channel, path);
}

/**
 * Start reading the first screen kept for the address this page opened at. Called before the session
 * is known; nothing shows until `signedIn` names the account that kept it.
 */
export function begin(path: string): void {
	// A reader who keeps the Decisions view opens on it, not on the document.
	if (storedDocumentView(safeLocalStorage.getItem("chopin:view:document")) !== "plan") return;
	void import("./document-cache").then(cache => cache.firstScreenAt(path)).then(kept => {
		if (!kept || !readable(kept.screen) || location.pathname !== path) return;
		if (over || ended.has(kept.channel) || !fits(kept.screen)) return;
		waiting = { path, ...kept };
		attempt();
	}).catch(() => {});
}

/** The session's account, or nobody: another's first screen is never shown. */
export function signedIn(user: string | undefined): void {
	account = user;
	if (waiting && waiting.owner !== user) waiting = undefined;
	attempt();
}

/** Whether `value`, read from storage, has the shape of a first screen this page can draw. */
function readable(value: unknown): value is FirstScreen {
	if (!value || typeof value !== "object") return false;
	let screen = value as Partial<FirstScreen>;
	let numbers = [
		screen.width,
		screen.height,
		screen.frame?.left,
		screen.frame?.top,
		screen.frame?.width,
		screen.frame?.height,
	];
	return typeof screen.build === "string" && typeof screen.theme === "string"
		&& typeof screen.html === "string" && typeof screen.css === "string"
		&& typeof screen.background === "string"
		&& numbers.every(number => typeof number === "number" && Number.isFinite(number))
		&& Array.isArray(screen.chain) && screen.chain.length > 0
		&& screen.chain.every(link =>
			typeof link?.tag === "string" && Array.isArray(link.attributes)
			&& link.attributes.every(pair =>
				Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string"
			)
		);
}
