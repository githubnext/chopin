/**
 * A message still being written, cut into parts that each parse alone: its finished top-level
 * blocks, kept as they were cut, and the rest, which is parsed again as text arrives. Parsing the
 * whole message on every token cost time in proportion to everything already written; this keeps
 * it to the block being written.
 *
 * Markdown's blocks are read line by line, and a block that a later line closed is never read
 * again. A part is cut where a top-level block ends, so that it parses alone as it did in the whole
 * text; the blank lines after it go with the next part, whose parse skips them (a list whose item
 * holds an open fence reads every blank line to the end of the text as code, but not those before
 * the next block). It is cut only where nothing can change how the next block is read:
 *
 * - The block's first line is whole. A partial line can still change: after `1. a` and a blank
 *   line, `2` is text of its own, and `2.` an item that goes on with the list before it.
 * - A blank line comes before it. Without one, the block broke into the paragraph before it, and
 *   what it holds is read as such a block is (`> 1)` holds an empty list item alone, and text
 *   after a paragraph).
 * - The block before is not indented code, which the parser is still reading when the next block
 *   starts, even across blank lines: it then reads `7) x` as text rather than a list.
 * - Its line starts with no space or tab, which an open list could have read as its own indent
 *   (a tab partly).
 *
 * Where blocks are read together (a link definition anywhere serves every link, and pictures in
 * neighbouring paragraphs share a gallery) nothing is cut: `splittable` says so, and the whole
 * text is parsed as one.
 */

/** Line endings, as Markdown has them: `\n`, `\r\n` and `\r`. */
let LINE_END = /\r\n?|\n/g;

/**
 * Whether a message's Markdown reads each top-level block alone: no link or footnote definition
 * (`[label]: …`), which every block's links read, and no picture (`![…]`), since pictures in
 * neighbouring paragraphs become one gallery.
 */
export function splittable(source: string): boolean {
	return !source.includes("]:") && !source.includes("![");
}

/** Where the line that holds `offset` starts. */
function lineStart(text: string, offset: number): number {
	if (offset === 0) return 0;
	return Math.max(text.lastIndexOf("\n", offset - 1), text.lastIndexOf("\r", offset - 1)) + 1;
}

/** Whether the line before the one that starts at `offset` is blank. */
function afterBlank(text: string, offset: number): boolean {
	let before = text.slice(0, offset).replace(/(?:\r\n?|\n)$/, "");
	return /(?:^|[\r\n])[ \t]*$/.test(before);
}

/** Whether the line at `offset` is whole. */
function lineEnds(text: string, offset: number): boolean {
	LINE_END.lastIndex = offset;
	return LINE_END.test(text);
}

type Root = {
	children?: {
		type: string;
		position?: { start: { offset?: number }; end: { offset?: number } };
	}[];
};

/** Where the rest could be cut: at the end of a block, if the next block's line starts at `line`. */
type Cut = { at: number; line: number };

export class StreamedBlocks {
	#settled: string[] = [];
	#joined = "";
	/** The last text a parse of the rest was given, and where it could be cut. */
	#parsed: { text: string; cuts: Cut[] } | undefined;

	/**
	 * A remark plugin for every part's parse: it notes where the top-level blocks of what it parsed
	 * start, which says where the rest can be cut next. It must run before any plugin that changes
	 * the tree.
	 */
	readonly plugin = () => (tree: Root, file: { value: unknown }) => {
		let text = String(file.value);
		let cuts: Cut[] = [];
		let indented = false;
		let end: number | undefined;
		for (let child of tree.children ?? []) {
			let offset = child.position?.start.offset;
			if (offset === undefined) return;
			let line = lineStart(text, offset);
			if (
				end !== undefined && !indented && afterBlank(text, line) && !/[ \t]/.test(text[line] ?? "")
			) cuts.push({ at: end, line });
			// Fenced code starts at its fence; indented code at the space or tab before it.
			indented = child.type === "code" && (text[offset] === " " || text[offset] === "\t");
			end = child.position?.end.offset;
		}
		this.#parsed = { text, cuts };
	};

	/** The last text split: a cut holds for any text that goes on from it, and only for those. */
	#text = "";
	/** The texts last asked for and the parts they were given, newest last. */
	#given: { text: string; parts: string[] }[] = [];

	/**
	 * `text` in parts that join to it: those cut before, which never change, then the rest. A text
	 * asked for again gets the parts it got before: a deferred value draws the text it last drew
	 * while a newer one is still being drawn, and a render can be dropped before it is drawn. A text
	 * that does not go on from the last one (cut short, or written over, as an edit or a finished copy
	 * that differs can be) is one part, parsed whole, and is where cutting starts again.
	 */
	parts(text: string): string[] {
		let given = this.#given.find(item => item.text === text);
		if (given) return given.parts;
		let parts = this.#split(text);
		this.#given = [...this.#given.slice(-2), { text, parts }];
		return parts;
	}

	#split(text: string): string[] {
		if (!text.startsWith(this.#text)) {
			this.#settled = [];
			this.#joined = "";
			this.#parsed = undefined;
		}
		this.#text = text;
		let rest = text.slice(this.#joined.length);
		let parsed = this.#parsed;
		if (parsed && rest.startsWith(parsed.text)) {
			let cut = parsed.cuts.findLast(({ line }) => lineEnds(parsed.text, line))?.at;
			if (cut !== undefined) {
				this.#settled.push(rest.slice(0, cut));
				this.#joined += rest.slice(0, cut);
				this.#parsed = undefined;
				rest = rest.slice(cut);
			}
		}
		return [...this.#settled, rest];
	}
}
