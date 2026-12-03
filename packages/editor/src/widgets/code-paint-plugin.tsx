/**
 * Colours every named code block in place, with CSS Custom Highlights over its own text.
 *
 * The highlighter is the one Chat and the diff view share (`code-tokens.ts`), loaded with the
 * first block that names a language. Each block is painted again only when its text, its language
 * or its element changed, and synchronously after the update that changed it, so the colours never
 * trail the caret by a frame. A browser without Custom Highlights shows the code uncoloured,
 * and still editable.
 *
 * The document is walked once as the plugin starts and once as each grammar arrives, never per
 * block or per update: an update looks only at the code blocks Lexical marked dirty, the blocks
 * whose element it drew again without marking them (a remounted editable draws every block again),
 * and the few it could not paint yet. An update whose marks do not cover what it changed
 * (`setEditorState`, `setRootElement`) walks the document again, and so does the first update after
 * a grammar that failed to load is due to be asked for again: a second after its first failure, four
 * after its second, and never after its third, so one that cannot load does not walk the document on
 * every keystroke.
 *
 * Only the blocks within a screen of the reader have their ranges registered. The browser checks
 * every registered range again after any change to the page, a keystroke included, so with every
 * block of a long document registered, typing anywhere spent several milliseconds a keystroke
 * re-reading colours nobody could see. A block that comes near is published from the paint already
 * held, in the report that says so; a new block counts as near until the browser says otherwise.
 */

import { useEffect } from "react";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { $getNodeByKey, $getRoot, $isElementNode } from "lexical";
import { $isCodeBlockNode } from "@chopin/dialect";

import { paintShared } from "../marks";
import { trustsMarks } from "../trusts-marks";
import { kindOf } from "./code";
import { pieces, ranges, spans } from "./code-paint";
import { colour, loadedTokenizer, loadTokenizer } from "./code-tokens";
import { watchNearness } from "./near-viewport";

import type { CodeBlockNode } from "@chopin/dialect";
import type { ElementNode, LexicalEditor, UpdateListenerPayload } from "lexical";
import type { Coloured } from "./code-tokens";
import type { Nearness } from "./near-viewport";

/** The roles' highlights are named for them: `::highlight(plan-code-keyword)`. */
const PREFIX = "plan-code-";

/** A grammar that failed to load is asked for again this long after, four times longer each time. */
const RETRY_MS = 1000;
/** How many times a grammar is asked for in all. */
const LOADS = 3;

type Painted = {
	/** The block's own element: Lexical draws a new one without marking the block dirty. */
	block: HTMLElement;
	source: string;
	language: string;
	held?: Coloured;
	/** The text nodes the ranges are in: Lexical may replace one without changing the text. */
	nodes: Text[];
	byRole: Map<string, Range[]>;
};

type Block = { key: string; source: string; language: string };

function available(): boolean {
	return typeof CSS !== "undefined" && !!CSS.highlights && typeof Highlight === "function";
}

/** A code block's text and language, if it names a language a highlighter can colour. */
function read(node: CodeBlockNode): Block | undefined {
	let language = node.getLanguage().toLowerCase();
	if (kindOf(language) !== "code") return undefined;
	return { key: node.getKey(), source: node.getTextContent(), language };
}

/** Every code block a highlighter can colour, with its text and language: a walk of the document. */
function named(editor: LexicalEditor): Block[] {
	let found: Block[] = [];
	editor.getEditorState().read(() => {
		let walk = (node: ElementNode) => {
			for (let child of node.getChildren()) {
				if ($isCodeBlockNode(child)) {
					let block = read(child);
					if (block) found.push(block);
				} else if ($isElementNode(child)) walk(child);
			}
		};
		walk($getRoot());
	});
	return found;
}

export function CodePaintPlugin() {
	let [editor] = useLexicalComposerContext();

	useEffect(() => {
		if (!available()) return;
		let painted = new Map<string, Painted>();
		// Blocks whose grammar has loaded but whose text the page did not hold yet.
		let unready = new Set<string>();
		// Languages this editor asked the highlighter for and has not heard back about: each grammar
		// is asked for once, and its arrival repaints once, however many blocks wait for it.
		let waiting = new Set<string>();
		// Grammars that failed to load, how often and when each may be asked for again; the blocks that
		// waited for one are looked at again at the first update after that.
		let failed = new Map<string, { count: number; at: number }>();
		let retryAt = Infinity;
		let roles = new Set<string>();
		let live = true;
		/**
		 * Which painted blocks are within a screen of the reader, from the scroller the editor is in.
		 * None while the editor has no root element, and then no block is near: nothing is registered.
		 */
		let nearness: Nearness | undefined;

		let publish = () => {
			let all = new Map<string, Range[]>();
			for (let block of painted.values()) {
				if (!nearness?.near(block.block)) continue;
				for (let [role, list] of block.byRole) {
					all.set(role, [...all.get(role) ?? [], ...list]);
				}
			}
			for (let role of new Set([...roles, ...all.keys()])) {
				paintShared(PREFIX + role, editor, all.get(role) ?? []);
			}
			roles = new Set(all.keys());
		};

		/**
		 * Stop holding a block's paint, and watching its element. Says whether its ranges were
		 * registered, as only a near block's are.
		 */
		let forget = (key: string): boolean => {
			let before = painted.get(key);
			if (!before) return false;
			let registered = !!nearness?.near(before.block);
			nearness?.unwatch(before.block);
			painted.delete(key);
			return registered;
		};

		let styled = false;
		let paint = (blocks: Block[], gone: Iterable<string>, now: number) => {
			// The colours and the code's lane arrive with the first block that names a language, as
			// the highlighter does: a document without code pays for neither.
			if (blocks.length && !styled) {
				styled = true;
				void import("./code-paint.css");
			}
			// Whether a block whose ranges are registered changed: a far one's change waits, painted,
			// until it comes near.
			let changed = false;
			for (let key of gone) {
				unready.delete(key);
				if (forget(key)) changed = true;
			}
			for (let block of blocks) {
				let outer = editor.getElementByKey(block.key);
				let before = painted.get(block.key);
				if (
					before && outer === before.block && before.source === block.source
					&& before.language === block.language && before.nodes.every(node => node.isConnected)
				) {
					continue;
				}
				let element = outer?.querySelector<HTMLElement>("[data-plan-source]");
				let tokenize = loadedTokenizer(block.language);
				let text = element && tokenize ? pieces(element, block.source) : undefined;
				if (!outer || !element || !tokenize || !text) {
					if (forget(block.key)) changed = true;
					if (tokenize) unready.add(block.key);
					else {
						unready.delete(block.key);
						ask(block.language, now);
					}
					continue;
				}
				let held = before?.language === block.language ? before.held : undefined;
				let coloured = colour(tokenize, block.source, held);
				if (before?.block !== outer) {
					if (before) nearness?.unwatch(before.block);
					nearness?.watch(outer);
				}
				painted.set(block.key, {
					block: outer,
					source: block.source,
					language: block.language,
					held: coloured.held,
					nodes: text.map(piece => piece.node),
					byRole: ranges(text, spans(coloured.lines)),
				});
				unready.delete(block.key);
				if (nearness?.near(outer)) changed = true;
			}
			if (changed) publish();
		};

		let everything = (now = performance.now()) => {
			if (!live) return;
			// This walk asks again for every grammar that is due; the next walk waits for the rest.
			if (now >= retryAt) {
				retryAt = Infinity;
				for (let { at, count } of failed.values()) {
					if (count < LOADS && at > now) retryAt = Math.min(retryAt, at);
				}
			}
			let blocks = named(editor);
			let seen = new Set(blocks.map(block => block.key));
			paint(blocks, [...painted.keys(), ...unready].filter(key => !seen.has(key)), now);
		};

		let ask = (language: string, now: number) => {
			let failure = failed.get(language);
			if (waiting.has(language) || failure && (failure.count >= LOADS || now < failure.at)) {
				return;
			}
			waiting.add(language);
			void loadTokenizer(language).then(found => {
				waiting.delete(language);
				failed.delete(language);
				if (found) everything();
			}, () => {
				waiting.delete(language);
				let count = (failed.get(language)?.count ?? 0) + 1;
				let at = performance.now() + RETRY_MS * 4 ** (count - 1);
				failed.set(language, { count, at });
				if (count < LOADS) retryAt = Math.min(retryAt, at);
			});
		};

		let changed = (update: UpdateListenerPayload) => {
			let now = performance.now();
			if (now >= retryAt || !trustsMarks(update)) {
				everything(now);
				return;
			}
			let { dirtyElements, editorState } = update;
			let keys = new Set(unready);
			for (let [key, block] of painted) {
				if (
					editor.getElementByKey(key) !== block.block
					|| !block.nodes.every(node => node.isConnected)
				) {
					keys.add(key);
				}
			}
			let blocks: Block[] = [];
			let gone: string[] = [];
			editorState.read(() => {
				// A block's text changing marks the block dirty too: Lexical marks every ancestor.
				for (let key of dirtyElements.keys()) {
					if ($isCodeBlockNode($getNodeByKey(key))) keys.add(key);
				}
				for (let key of keys) {
					let node = $getNodeByKey(key);
					let block = $isCodeBlockNode(node) ? read(node) : undefined;
					if (block) blocks.push(block);
					else gone.push(key);
				}
			});
			if (blocks.length || gone.length) paint(blocks, gone, now);
		};

		// Near is read from the scroller the editor's root sits in, and read again when the root changes.
		let offRoot = editor.registerRootListener(root => {
			nearness?.stop();
			nearness = root ? watchNearness(root.closest("[data-plan-scroll]"), publish) : undefined;
			for (let block of painted.values()) nearness?.watch(block.block);
			publish();
		});
		everything();
		let off = editor.registerUpdateListener(changed);
		return () => {
			live = false;
			off();
			offRoot();
			nearness?.stop();
			painted.clear();
			publish();
		};
	}, [editor]);

	return null;
}
