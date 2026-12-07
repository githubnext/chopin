/**
 * The authoritative collaborative document.
 *
 * The server owns the Y.Doc and a headless Lexical editor bound to it. That
 * mirror is what lets the server reason about the document at all: it turns
 * opaque CRDT updates into a tree that can be validated and projected back to
 * canonical MDX, with nobody connected.
 *
 * Clients never bootstrap. Two browsers opening an empty plan at the same time
 * would otherwise both seed it and duplicate the content, so the server creates
 * the initial state and everyone else syncs to it.
 */

import { createHash } from "node:crypto";

import { createHeadlessEditor } from "@lexical/headless";
import { createYjsBinding, syncLexicalUpdateToYjs, syncYjsChangesToLexical } from "@lexical/yjs";
import * as Y from "yjs";
import { $createHeadingNode, $isHeadingNode } from "@chopin/dialect";

import {
	$createDecisionNode,
	$createExperimentNode,
	$createInvestigationNode,
	$createPlanNodes,
	$createResearchNode,
	$exportPlanBlock,
	$exportPlanTree,
	$importPlan,
	assert,
	assertIntroducedUrls,
	assertUrlsKnownOrSafe,
	boundDocumentTitle,
	documentTitleText,
	ExperimentNode,
	exportPlan,
	InvestigationNode,
	limits,
	normalizeDocumentTitle,
	parse,
	PlanParseError,
	PlanValidationError,
	questionnaireElement,
	QuestionnaireNode,
	registerStateReading,
	registry as buildRegistry,
	ResearchNode,
	serialize,
	ulid,
	urlCounts,
	validDocumentTitleChange,
	validDocumentTitleText,
} from "@chopin/dialect";
import { $getAnchorAndFocusForUserState } from "@lexical/yjs";
import {
	newResearchProjections,
	protectProjections,
	removedResearchProjections,
} from "./projections";
import * as Questionnaires from "./questionnaires";
import { createCardProjections, QuestionnaireProjectionError } from "./card-projections";
export { QuestionnaireProjectionError } from "./card-projections";
export type { CardChange } from "./card-projections";
import {
	$createParagraphNode,
	$createTextNode,
	$getNodeByKey,
	$getRoot,
	$isElementNode,
	$isParagraphNode,
	$isRootNode,
	$isTextNode,
	$nodesOfType,
} from "lexical";

import type { Reference } from "./projections";
import type { ResearchProjectionChange } from "../storage/model";
import type { Binding, Provider } from "@lexical/yjs";
import type { EditorState, LexicalEditor, LexicalNode, NodeKey } from "lexical";
import type { Nodes, Root, RootContent } from "mdast";
import type { Decision, Questionnaire, Registry } from "@chopin/dialect";
import type { Plan } from "@chopin/protocol";

export type Anchor = Plan.Anchor;
type Passage = Plan.Passage;

/** Awareness is relayed, never interpreted here, so a no-op provider suffices. */
const PROVIDER = {
	awareness: {
		getLocalState: () => null,
		getStates: () => new Map(),
		off() {},
		on() {},
		setLocalState() {},
		setLocalStateField() {},
	},
	connect() {},
	disconnect() {},
	off() {},
	on() {},
} as unknown as Provider;

const DOC = "plan";
const REMOTE = "remote";

/** Yjs state size past which history is compacted into a fresh epoch. */
const MAX_STATE = limits.MAX_COLLAB_BYTES;

export const LIMITS = {
	source: limits.MAX_SOURCE_BYTES,
	update: limits.MAX_UPDATE_BYTES,
	depth: limits.MAX_DEPTH,
};

export type Document = {
	/** Product title identity; standalone rooms have no title mode. */
	titleKey?: string;
	titleBodyKeys?: Set<string>;
	/** Identifies one Yjs history. Updates carrying another are rejected. */
	epoch: string;
	doc: Y.Doc;
	editor: LexicalEditor;
	binding: Binding;
	/** Monotonic within an epoch. */
	seq: number;
	/**
	 * Last known-good Yjs state.
	 *
	 * Yjs cannot undo a transaction, so an update that turns out to be invalid
	 * cannot be rolled back — the document is rebuilt from here instead. This
	 * is refreshed when the room snapshots, and from the committed state just
	 * before a rebuild, rather than on every commit: an invalid update means a
	 * bug somewhere, and paying to re-encode the whole document on the common
	 * path to soften a case that should never happen is the wrong trade.
	 */
	checkpoint: Uint8Array;
};

/**
 * The schema, built once per process.
 *
 * Registry construction walks every plugin, and the result is immutable and
 * shared. Rooms differ in their content, never in what content is legal.
 */
let registry: Registry | undefined;

function schema(): Registry {
	return registry ??= buildRegistry();
}

/** Remote updates reach Lexical on a microtask; let the mirror catch up. */
export async function settle(): Promise<void> {
	for (let i = 0; i < 3; i++) await new Promise(resolve => setTimeout(resolve, 0));
}

function build(epoch: string): Document {
	let reg = schema();
	let editor = createHeadlessEditor({
		nodes: reg.nodes,
		onError(err) {
			console.error("[plan] lexical:", err);
		},
	});

	let doc = new Y.Doc();
	let binding = createYjsBinding({ editor, id: DOC, doc, docMap: new Map([[DOC, doc]]) });
	// The room moves blocks browsers sent it, as it places questionnaires.
	registerStateReading(editor);
	track(editor);

	editor.registerUpdateListener(
		({ dirtyElements, dirtyLeaves, editorState, normalizedNodes, prevEditorState, tags }) => {
			if (tags.has("skip-collab")) return;
			syncLexicalUpdateToYjs(
				binding,
				PROVIDER,
				prevEditorState,
				editorState,
				dirtyElements,
				dirtyLeaves,
				normalizedNodes,
				tags,
			);
		},
	);

	binding.root.getSharedType().observeDeep((events, transaction) => {
		if (transaction.origin !== binding) syncYjsChangesToLexical(binding, PROVIDER, events, false);
	});

	return { epoch, doc, editor, binding, seq: 0, checkpoint: Y.encodeStateAsUpdate(doc) };
}

/**
 * Seed from canonical MDX, through the mirror so Yjs sees real structure.
 *
 * Validation is on by default because the usual caller is a snapshot read back
 * from disk, which a person can edit between runs. Internally produced source —
 * a compaction, a replacement we just projected — has already been proven and
 * says so.
 */
function seed(target: Document, source: string, validated = false): void {
	if (!source.trim()) {
		// A shared empty paragraph gives every joining client the same caret.
		target.editor.update(() => {
			$getRoot().append($createParagraphNode());
		}, { discrete: true });
		return;
	}

	// Lexical routes anything thrown inside an update to the editor's onError,
	// which logs. Left alone, a plan that fails to import would produce an
	// empty document and no failure — so the error is carried out by hand.
	let failure: unknown;
	target.editor.update(
		() => {
			try {
				$importPlan(source, { registry: schema(), validate: !validated });
			} catch (err) {
				failure = err;
			}
		},
		{ discrete: true },
	);
	if (failure) throw failure;
}

/** A top-level block of a converted state: where the source holds it, and what it is. */
type Block = {
	start: number;
	end: number;
	/** A paragraph of plain prose, which a change converts on its own (`blockwise`). */
	plain: boolean;
};

/**
 * What converting one committed state of an editor found, which no longer changes once committed.
 * One batch reads its document several times (validation before and after, block digests, the
 * revision check, what is saved and its title); each state is converted once.
 */
type Converted = {
	state: EditorState;
	source: string;
	/** The Lexical keys of the blocks the source holds, in order. */
	keys: NodeKey[];
	/** Each block's export written on its own, where the export is a plain paragraph. */
	plainExports: Array<string | undefined>;
	parsed?: {
		/** `parse(source)` without source positions. Shared: read it, never change it. */
		tree: Root;
		/** Where each block is, when a change to plain paragraphs can be converted block by block. */
		blocks?: Block[];
		/** The line each block starts and ends on, as parsing the whole source found them. */
		lines?: Array<{ start: number; end: number }>;
		/** Every link and image URL, as often as each appears, with `blocks`. */
		urls?: Map<string, number>;
	};
	digests?: string[];
	/** Each block's lines and node, once a reader asked (`blockLines`). */
	blockLines?: BlockLine[];
	/** Set when this state was converted from `from`'s, changing only the blocks at `indices`. */
	changed?: { from: Converted; indices: number[] };
};

/**
 * What changed in an editor since its last conversion: the top-level blocks, or anything at all.
 * Every update reports what it changed (`dirtyElements`, `dirtyLeaves`); one this misses, or one
 * that reports nothing for a whole new state, makes the next conversion convert everything.
 */
type Changes = {
	last?: Converted;
	latest: EditorState;
	blocks: Set<NodeKey>;
	whole: boolean;
};

const changes = new WeakMap<LexicalEditor, Changes>();

function track(editor: LexicalEditor): Changes {
	let tracked: Changes = { latest: editor.getEditorState(), blocks: new Set(), whole: true };
	changes.set(editor, tracked);
	editor.registerUpdateListener(({ dirtyElements, dirtyLeaves, editorState, prevEditorState }) => {
		if (prevEditorState !== tracked.latest) tracked.whole = true;
		tracked.latest = editorState;
		if (tracked.whole) return;
		for (let key of [...dirtyLeaves, ...dirtyElements.keys()]) {
			if (key === "root") continue;
			let block = topLevel(editorState, key) ?? topLevel(prevEditorState, key);
			if (block === undefined) {
				tracked.whole = true;
				return;
			}
			tracked.blocks.add(block);
		}
	});
	return tracked;
}

/** The key of the top-level block that holds `key` in `state`. */
function topLevel(state: EditorState, key: NodeKey): NodeKey | undefined {
	return state.read(() => {
		let node = $getNodeByKey(key);
		while (node) {
			let parent: LexicalNode | null = node.getParent();
			if (!parent) return undefined;
			if ($isRootNode(parent)) return node.getKey();
			node = parent;
		}
		return undefined;
	});
}

/** Empty root paragraphs hold a shared caret but are not addressable MDX blocks. */
function addressed(): LexicalNode[] {
	return $getRoot().getChildren().filter(node =>
		!($isParagraphNode(node) && node.getChildrenSize() === 0)
	);
}

/** Inline content a paragraph converted on its own may hold: no images, components or references. */
const PLAIN = new Set(["text", "emphasis", "strong", "delete", "inlineCode", "link", "break"]);

function plainInside(node: Nodes): boolean {
	return PLAIN.has(node.type)
		&& ((node as { children?: Nodes[] }).children ?? []).every(plainInside);
}

function plainParagraph(node: Nodes | undefined): boolean {
	return node?.type === "paragraph" && node.children.length > 0 && node.children.every(plainInside);
}

/** Takes out every source position, a node's and its attributes', which a spliced tree can't keep. */
function withoutPositions<T>(value: T): T {
	if (Array.isArray(value)) {
		for (let item of value) withoutPositions(item);
	} else if (value && typeof value === "object") {
		delete (value as { position?: unknown }).position;
		for (let item of Object.values(value)) withoutPositions(item);
	}
	return value;
}

/**
 * Letters, digits and the single spaces between words: text the writer leaves as it is and the
 * parser reads back as one text node, so a paragraph of only this needs neither.
 */
const PLAIN_WORDS = /^[A-Za-z0-9](?:[A-Za-z0-9 ]*[A-Za-z0-9])?$/;

/** The words of a paragraph that is one unformatted run of plain words. Must run inside a read. */
function $plainWords(node: LexicalNode | null): string | undefined {
	if (
		!$isParagraphNode(node) || node.getChildrenSize() !== 1 || node.getFormatType() !== ""
		|| node.getIndent() !== 0
	) return undefined;
	let text = node.getFirstChild();
	if (
		!$isTextNode(text) || text.getType() !== "text" || text.getFormat() !== 0
		|| text.getStyle() !== "" || text.getDetail() !== 0
	) return undefined;
	let value = text.getTextContent();
	return PLAIN_WORDS.test(value) ? value : undefined;
}

/** A block written as a document of its own, less its last line ending; undefined if not one block. */
function written(node: RootContent): string | undefined {
	let value = serialize({ type: "root", children: [node] });
	if (!value.endsWith("\n") || value.slice(0, -1).includes("\n\n")) return undefined;
	return value.slice(0, -1);
}

function holdsDefinitions(node: Nodes): boolean {
	return node.type === "definition" || node.type === "footnoteDefinition"
		|| ((node as { children?: Nodes[] }).children ?? []).some(holdsDefinitions);
}

/** The current state's conversion, from the last one's when only plain paragraphs changed. */
function conversion(target: Document): Converted {
	let state = target.editor.getEditorState();
	let tracked = changes.get(target.editor) ?? track(target.editor);
	// Only the current state's conversion is kept: a state something else holds on to never keeps
	// its document's source and tree alive.
	if (tracked.last?.state === state) return tracked.last;
	let result = blockwise(state, tracked) ?? convertWhole(state);
	tracked.last = result;
	tracked.blocks = new Set();
	tracked.whole = tracked.latest !== state;
	return result;
}

function convertWhole(state: EditorState): Converted {
	let source = "";
	let keys: NodeKey[] = [];
	let plainExports: Array<string | undefined> = [];
	let failure: unknown;
	state.read(() => {
		try {
			let tree = $exportPlanTree({ registry: schema() });
			tree.children = tree.children.filter(node =>
				node.type !== "paragraph" || node.children.length > 0
			);
			assert(tree);
			source = serialize(tree);
			keys = addressed().map(node => node.getKey());
			plainExports = keys.length === tree.children.length
				? tree.children.map(node => plainParagraph(node) ? written(node) : undefined)
				: [];
		} catch (err) {
			failure = err;
		}
	});
	if (failure) throw failure;
	return { state, source, keys, plainExports };
}

/** Parse a conversion's source once, and find where its blocks are while positions are known. */
function parsedOf(converted: Converted): NonNullable<Converted["parsed"]> {
	if (converted.parsed) return converted.parsed;
	let tree = parse(converted.source);
	let { source, keys, plainExports } = converted;
	let children = tree.children;
	let separated = (from: number, to: number) => source.slice(from, to) === "\n\n";
	let blockwise = keys.length === children.length && plainExports.length === children.length
		&& !children.some(holdsDefinitions)
		&& protectProjections(children, children) === undefined
		&& children.every(child => child.position?.start.offset !== undefined);
	let blocks = blockwise
		? children.map((child): Block => ({
			start: child.position!.start.offset!,
			end: child.position!.end.offset!,
			plain: false,
		}))
		: undefined;
	if (blocks) {
		for (let [index, block] of blocks.entries()) {
			let next = blocks[index + 1];
			// What the block exports, written on its own, is what the source holds there.
			block.plain = plainExports[index] === source.slice(block.start, block.end)
				&& plainParagraph(children[index])
				&& (index === 0 ? block.start === 0 : separated(blocks[index - 1]!.end, block.start))
				&& (next ? separated(block.end, next.start) : source.slice(block.end) === "\n");
		}
	}
	let lines = children.map(child => {
		let start = child.position?.start.line ?? 1;
		return { start, end: child.position?.end.line ?? start };
	});
	converted.parsed = {
		tree: withoutPositions(tree),
		...(blocks ? { blocks, urls: urlCounts(children) } : {}),
		lines,
	};
	return converted.parsed;
}

/**
 * Convert `state` from the last conversion when only plain paragraphs changed, converting and
 * parsing only them: a paragraph converts the same on its own as within the document (it is
 * written between blank lines whatever its neighbours are), and with no definitions in the
 * document nothing else in it changes how one parses. Undefined when that can't be shown, so the
 * whole document is converted.
 */
function blockwise(state: EditorState, tracked: Changes): Converted | undefined {
	let last = tracked.last;
	let previous = last?.parsed;
	if (!last || !previous?.blocks || !previous.urls || tracked.whole || tracked.latest !== state) {
		return undefined;
	}
	let blocks = previous.blocks;
	let keys = state.read(() => addressed().map(node => node.getKey()));
	if (keys.length !== last.keys.length || keys.some((key, index) => key !== last.keys[index])) {
		return undefined;
	}
	// A block no update named is the same node as before, or something changed unreported.
	for (let key of keys) {
		if (!tracked.blocks.has(key) && state._nodeMap.get(key) !== last.state._nodeMap.get(key)) {
			return undefined;
		}
	}
	let indices = keys.flatMap((key, index) => tracked.blocks.has(key) ? [index] : []);
	let replaced: Array<{ index: number; text: string; node: RootContent; digest?: string }> = [];
	for (let index of indices) {
		if (!blocks[index]!.plain) return undefined;
		// Typing words into a paragraph of words: written and parsed as they are, without either.
		let words = state.read(() => $plainWords($getNodeByKey(keys[index]!)));
		if (words !== undefined) {
			replaced.push({
				index,
				text: words,
				node: { type: "paragraph", children: [{ type: "text", value: words }] },
				digest: digest(`${words}\n`),
			});
			continue;
		}
		let exported: Root | undefined;
		let failure: unknown;
		state.read(() => {
			try {
				exported = $exportPlanBlock($getNodeByKey(keys[index]!)!, { registry: schema() });
			} catch (err) {
				failure = err;
			}
		});
		if (failure || !exported || exported.children.length !== 1) return undefined;
		if (!plainParagraph(exported.children[0])) return undefined;
		assert(exported);
		let text = written(exported.children[0]!);
		if (text === undefined) return undefined;
		let own = parse(`${text}\n`).children;
		if (own.length !== 1 || !plainParagraph(own[0])) return undefined;
		replaced.push({ index, text, node: withoutPositions(own[0]!) });
	}
	let urls = new Map(previous.urls);
	let count = (nodes: readonly Nodes[], by: number) => {
		for (let [url, times] of urlCounts(nodes)) {
			let left = (urls.get(url) ?? 0) + by * times;
			if (left > 0) urls.set(url, left);
			else urls.delete(url);
		}
	};
	let children = [...previous.tree.children];
	let byIndex = new Map(replaced.map(item => [item.index, item]));
	// Only the step from the last conversion is kept, so earlier states can be collected.
	last.changed = undefined;
	let source = "";
	let at = 0;
	let delta = 0;
	let moved = blocks.map((block, index): Block => {
		let start = block.start + delta;
		let item = byIndex.get(index);
		if (item) {
			source += last.source.slice(at, block.start) + item.text;
			at = block.end;
			delta += item.text.length - (block.end - block.start);
			count([children[index]!], -1);
			count([item.node], 1);
			children[index] = item.node;
		}
		return { start, end: block.end + delta, plain: block.plain };
	});
	source += last.source.slice(at);
	let digests = last.digests && [...last.digests];
	if (digests) {
		for (let item of replaced) {
			digests[item.index] = item.digest
				?? digest(serialize({ type: "root", children: [item.node] }));
		}
	}
	return {
		state,
		source,
		keys,
		plainExports: last.plainExports,
		parsed: { tree: { ...previous.tree, children }, blocks: moved, urls },
		...(digests ? { digests } : {}),
		changed: { from: last, indices },
	};
}

/** Canonical MDX for the current shared state. Throws if it is not valid. */
export function project(target: Document): string {
	return conversion(target).source;
}

/** A top-level block of a document's MDX: the lines it starts and ends on, and the block as parsed. */
export type BlockLine = { start: number; end: number; node: RootContent };

/**
 * Each top-level block of `project(target)`, with the lines parsing it puts the block on: from what
 * its conversion already parsed, so a document typing keeps converted is read without parsing it
 * again. A block converted on its own (`blockwise`) has its lines counted from where it is.
 */
export function blockLines(target: Document): readonly BlockLine[] {
	let converted = conversion(target);
	if (converted.blockLines) return converted.blockLines;
	let parsed = parsedOf(converted);
	let spans = parsed.lines ?? linesOf(converted.source, parsed.blocks!);
	converted.blockLines = parsed.tree.children.map((node, index) => ({ ...spans[index]!, node }));
	return converted.blockLines;
}

/**
 * The lines `spans`, in order, start and end on in `source`: one more than the line endings before,
 * each a CR LF, a CR or an LF, as parsing reads them. A code block keeps a CR as it is.
 */
function linesOf(source: string, spans: readonly Block[]): Array<{ start: number; end: number }> {
	let endings = /\r\n|\r|\n/g;
	let line = 1;
	let next = endings.exec(source);
	let at = (offset: number) => {
		while (next && next.index < offset) {
			line++;
			next = endings.exec(source);
		}
		return line;
	};
	return spans.map(span => ({ start: at(span.start), end: at(span.end) }));
}

/** The current state's tree, shared with every reader: read it, never change it. */
function tree(target: Document): Root {
	return parsedOf(conversion(target)).tree;
}

/** The top-level blocks of `parse(project(target))`, without source positions: read them, never change them. */
export function parsedBlocks(target: Document): readonly RootContent[] {
	return tree(target).children;
}

/** `parse(project(target))` without source positions: a copy of its own, which it may change. */
export function parsed(target: Document): Root {
	return structuredClone(tree(target));
}

/** What may read otherwise in a heading once it is written and parsed: controls, surrogates, U+FFFD. */
const DAMAGED = /[\p{Cc}\p{Cs}\uFFFD]/u;

/**
 * The document's title, read from its first block as `documentTitleText` reads it: from the editor
 * where that block is a level-one heading of unformatted text alone, whose text is the title's, and
 * from the parsed document otherwise.
 */
export function titleText(target: Document): string | undefined {
	let plain = target.editor.getEditorState().read(() => {
		let first = $getRoot().getFirstChild();
		if (!$isHeadingNode(first) || first.getTag() !== "h1") return undefined;
		let unformatted = first.getChildren().every(child =>
			$isTextNode(child) && child.getType() === "text" && child.getFormat() === 0
			&& child.getStyle() === ""
		);
		let text = first.getTextContent();
		// A control character or a damaged one reads otherwise once written and parsed (a NUL as
		// U+FFFD): such a title, which an older document may hold, is read from the parsed document.
		return unformatted && !DAMAGED.test(text) ? text : undefined;
	});
	if (plain !== undefined) return normalizeDocumentTitle(plain);
	let first = tree(target).children[0];
	return documentTitleText({ type: "root", children: first ? [first] : [] });
}

/**
 * Prove source survives the same Lexical import/export path as a live room.
 *
 * MDAST validation alone cannot catch a visitor that accepts a node but fails
 * to construct or export it. Anything about to be written to a real document
 * runs this scratch pass first.
 */
export function validate(source: string): void {
	let reg = schema();
	let editor = createHeadlessEditor({
		nodes: reg.nodes,
		onError(err) {
			throw err;
		},
	});

	let failure: unknown;
	editor.update(
		() => {
			try {
				$importPlan(source, { registry: reg });
			} catch (err) {
				failure = err;
			}
		},
		{ discrete: true },
	);
	if (failure) throw failure;

	// Export is part of the proof: we have to be able to snapshot what we
	// imported, not merely hold it in memory.
	let output = exportPlan(editor, { registry: reg });
	if (JSON.stringify(semantic(parse(output))) !== JSON.stringify(semantic(parse(source)))) {
		throw new Error("plan source changes during its Lexical round trip");
	}
}

/** MDAST equality without source positions or JSX attribute ordering. */
function semantic(value: unknown, key = ""): unknown {
	if (Array.isArray(value)) {
		let items = value.map(item => semantic(item));
		return key === "attributes"
			? items.toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
			: items;
	}
	if (!value || typeof value !== "object") return value;

	let out: Record<string, unknown> = {};
	for (let [name, child] of Object.entries(value)) {
		if (name === "position") continue;
		out[name] = semantic(child, name);
	}
	return out;
}

/** Create a document, optionally seeded from source that survived a restart. */
export async function create(source = "", validated = false): Promise<Document> {
	let created = build(ulid());
	seed(created, source, validated);
	await settle();
	created.checkpoint = Y.encodeStateAsUpdate(created.doc);
	return created;
}

export type RestoredUpdate = { epoch: string; update: Uint8Array };

/** Restore a durable Yjs checkpoint and every accepted update after it. */
export async function restore(
	epoch: string,
	checkpoint: Uint8Array,
	source: string,
	journal: RestoredUpdate[],
): Promise<Document> {
	return (await restoreProjected(epoch, checkpoint, source, journal)).document;
}

/**
 * `restore`, with the canonical MDX of what it restored: the state after the last journal update,
 * so whoever opens the document need not convert it again.
 */
export async function restoreProjected(
	epoch: string,
	checkpoint: Uint8Array,
	source: string,
	journal: RestoredUpdate[],
): Promise<{ document: Document; source: string }> {
	let restored = build(epoch);
	try {
		Y.applyUpdate(restored.doc, checkpoint, REMOTE);
		await settle();
		// Older checkpoints retain blank lines from empty caret paragraphs.
		let projected = project(restored);
		if (projected !== source && projected !== serialize(parse(source))) {
			throw new Error("stored plan source does not match its Yjs checkpoint");
		}

		for (let item of journal) {
			if (item.epoch !== restored.epoch) {
				throw new Error("stored plan journal changes epoch without a checkpoint");
			}
			Y.applyUpdate(restored.doc, item.update, REMOTE);
			await settle();
		}
		await settle();
		// The room projected and validated each update before committing it; what they end in is
		// projected once, and must still be valid.
		if (journal.length > 0) projected = project(restored);
		restored.checkpoint = Y.encodeStateAsUpdate(restored.doc);
		return { document: restored, source: projected };
	} catch (err) {
		restored.doc.destroy();
		throw err;
	}
}

/**
 * Bring an already-restored same-epoch document forward to a newer checkpoint and/or journal
 * updates without rebuilding its Lexical mirror from scratch. When a checkpoint is supplied, only
 * the Yjs diff missing from `target` is applied and the resulting projection is checked against
 * `checkpointSource` so any discrepancy triggers a clean fallback to full restoration.
 */
export async function catchUpProjected(
	target: Document,
	options: {
		checkpoint?: Uint8Array;
		checkpointSource?: string;
		journal: RestoredUpdate[];
	},
): Promise<{ document: Document; source: string }> {
	for (let item of options.journal) {
		if (item.epoch !== target.epoch) {
			throw new Error("stored plan journal changes epoch without a checkpoint");
		}
	}
	let projected: string | undefined;
	if (options.checkpoint) {
		let delta = Y.diffUpdate(options.checkpoint, Y.encodeStateVector(target.doc));
		if (delta.byteLength > 2) {
			Y.applyUpdate(target.doc, delta, REMOTE);
			await settle();
		}
		projected = project(target);
		if (
			options.checkpointSource !== undefined
			&& projected !== options.checkpointSource
			&& projected !== serialize(parse(options.checkpointSource))
		) {
			throw new Error("caught-up plan source does not match its Yjs checkpoint");
		}
	}
	if (options.journal.length > 0) {
		let merged = options.journal.length === 1
			? options.journal[0]!.update
			: Y.mergeUpdates(options.journal.map(item => item.update));
		Y.applyUpdate(target.doc, merged, REMOTE);
		await settle();
		projected = project(target);
	}
	projected ??= project(target);
	target.checkpoint = Y.encodeStateAsUpdate(target.doc);
	return { document: target, source: projected };
}

/** State the given client is missing, or the whole document when it has none. */
export function sync(target: Document, vector?: Uint8Array): Uint8Array {
	return Y.encodeStateAsUpdate(target.doc, vector);
}

export function stateSize(target: Document): number {
	return Y.encodeStateAsUpdate(target.doc).byteLength;
}

export function needsCompaction(target: Document): boolean {
	return stateSize(target) >= MAX_STATE;
}

/** Record the current state as the one a rebuild should restore. */
export function mark(target: Document): void {
	target.checkpoint = Y.encodeStateAsUpdate(target.doc);
}

export type Applied =
	| {
		ok: true;
		seq: number;
		researchProjections: ResearchProjectionChange[];
		/** The batch changed the title's text. */
		retitled?: true;
		/**
		 * The top-level blocks the batch changed, by index, where that is all it changed: the
		 * document holds the same blocks as before, in the same order.
		 */
		changed?: number[];
	}
	| { ok: false; issues: string[] };

/**
 * Apply a batch of client updates.
 *
 * Batched because validation is the expensive part: projecting the whole
 * document proves the shared tree still serialises to something the dialect
 * accepts, and doing that per keystroke would be absurd.
 */
export async function apply(
	target: Document,
	updates: Uint8Array[],
	authorizeResearch?: (
		id: string,
		action: "add" | "remove",
		type: Reference,
	) => Promise<boolean>,
	open = 0,
): Promise<Applied> {
	if (updates.length === 0) return { ok: true, seq: target.seq, researchProjections: [] };
	let converted = conversion(target);
	let before = parsedOf(converted).tree.children;
	let beforeState = target.editor.getEditorState();
	let beforeTitle = target.titleKey === undefined ? undefined : beforeState.read(
		() => $getNodeByKey(target.titleKey!)?.getTextContent(),
	);
	let researchProjections: ResearchProjectionChange[] = [];
	let retitled = false;
	let changed: number[] | undefined;
	let held = open > 0 ? Buffer.byteLength(converted.source) : 0;
	try {
		for (let update of updates) Y.applyUpdate(target.doc, update, REMOTE);
	} catch {
		// Earlier updates in the batch, or part of this one, may already be in.
		return { ok: false, issues: ["malformed-update"] };
	}
	await settle();

	try {
		let next = conversion(target);
		let after = parsedOf(next).tree.children;
		// Only plain paragraphs changed: what they hold is all that can bring in a link or a
		// component, and the title reads only the first block.
		changed = next.changed?.from === converted ? next.changed.indices : undefined;
		// Title normalization restores this node's position and H1 tag after validation.
		let afterTitle = target.titleKey === undefined
			? undefined
			: target.editor.getEditorState().read(
				() => $getNodeByKey(target.titleKey!)?.getTextContent(),
			);
		retitled = afterTitle !== beforeTitle;
		if (
			afterTitle !== undefined && afterTitle !== beforeTitle && !validDocumentTitleText(afterTitle)
		) {
			return { ok: false, issues: ["invalid-title-text"] };
		}
		let first = target.editor.getEditorState().read(() => {
			let node = $getRoot().getFirstChild();
			return $isHeadingNode(node) && node.getTag() === "h1"
				? { key: node.getKey(), text: node.getTextContent() }
				: undefined;
		});
		// Deleting the known title inserts a blank H1; an unchanged body heading stays body prose.
		let preservedBodyHeading = target.titleKey !== undefined && afterTitle === undefined && first
			&& beforeState.read(() => {
				let node = $getNodeByKey(first.key);
				return $isHeadingNode(node) && node.getTag() === "h1"
					&& node.getParent() === $getRoot() && node.getKey() !== target.titleKey
					&& node.getTextContent() === first.text;
			});
		if (
			!preservedBodyHeading && !validDocumentTitleChange(
				{ type: "root", children: changed ? before.slice(0, 1) : before },
				{ type: "root", children: changed ? after.slice(0, 1) : after },
			)
		) {
			return { ok: false, issues: ["invalid-title-text"] };
		}
		if (changed) {
			let known = converted.parsed!.urls!;
			assertUrlsKnownOrSafe(known, changed.map(index => after[index]!));
		} else assertIntroducedUrls(before, after);
		let added = new Set<string>();
		let removed = new Set<string>();
		for (let type of changed ? [] : ["Research", "Investigation"] as const) {
			for (
				let [action, ids, allowed] of [
					["add", newResearchProjections(before, after, type), added],
					["remove", removedResearchProjections(before, after, type), removed],
				] as const
			) {
				for (let id of ids) {
					let authorized = false;
					try {
						authorized = !!authorizeResearch && await authorizeResearch(id, action, type);
					} catch {
						return { ok: false, issues: ["research-reference-unverified"] };
					}
					if (!authorized) return { ok: false, issues: ["protected-projection"] };
					allowed.add(id);
					if (type === "Research") researchProjections.push({ id, action });
				}
			}
		}
		if (!changed && protectProjections(before, after, added, removed)) {
			return { ok: false, issues: ["protected-projection"] };
		}
		let source = next.source;
		// With questions open, a person may not take the document past its limit, which would
		// leave the Planner unable to edit it around them.
		if (open > 0 && Buffer.byteLength(source) > held && !fits(source)) {
			return { ok: false, issues: ["source-too-large"] };
		}
	} catch (err) {
		// The batch is already applied and cannot be undone, so every failure here
		// must refuse it and let the caller rebuild. A throw runs out of the plan
		// queue as an unhandled rejection, which exits the server.
		if (err instanceof PlanValidationError) {
			return { ok: false, issues: err.issues.map(issue => issue.code) };
		}
		if (err instanceof PlanParseError) return { ok: false, issues: ["unparseable"] };
		console.error("[plan] could not project a client batch:", err);
		return { ok: false, issues: ["unprojectable"] };
	}

	target.seq += updates.length;
	return {
		ok: true,
		seq: target.seq,
		researchProjections,
		...(retitled ? { retitled: true as const } : {}),
		...(changed ? { changed } : {}),
	};
}

/**
 * Restore the last known-good state under a new epoch.
 *
 * Everyone loses undo history and cursor positions, which is the price of the
 * document being coherent again.
 */
export async function rebuild(target: Document): Promise<Document> {
	let restored = build(ulid());
	Y.applyUpdate(restored.doc, target.checkpoint, REMOTE);
	await settle();
	if (target.titleKey !== undefined) enableTitle(restored);
	restored.checkpoint = Y.encodeStateAsUpdate(restored.doc);
	return restored;
}

/**
 * Replace the content wholesale under a fresh epoch.
 *
 * For deliberate discontinuities only: clearing, and history compaction.
 * Ordinary agent edits reconcile into the live tree instead, so node identity,
 * selection and scroll position survive them.
 */
export async function replace(source: string): Promise<Document> {
	// Already projected from a live document, or validated by its caller.
	return create(source, true);
}

/**
 * Compact history once it outgrows its budget.
 *
 * Yjs keeps tombstones for everything ever deleted, so a long-lived document
 * grows well past the size of its content. Callers do this while the room is
 * idle, because it costs every client their undo history.
 */
export async function compact(target: Document): Promise<Document | undefined> {
	if (!needsCompaction(target)) return undefined;
	let compacted = await replace(project(target));
	if (target.titleKey !== undefined) enableTitle(compacted);
	return compacted;
}

// -- server-authored mutations ---------------------------------------------

export type Mutation = {
	/** Yjs delta covering only what this mutation changed. */
	update: Uint8Array;
	/** Canonical source afterwards. */
	source: string;
};

/** Initialize product title mode, then keep its identity through ordinary edits. */
export function enableTitle(target: Document, fallback = ""): Mutation | undefined {
	return mutate(target, () => $normalizeTitle(target, fallback));
}

/** Rebind title identity after a committed staged Yjs delta replaces the heading. */
export function trackTitle(target: Document): void {
	target.editor.getEditorState().read(() => {
		let root = $getRoot();
		let title = root.getFirstChild();
		if (!$isHeadingNode(title) || title.getTag() !== "h1") {
			throw new Error("document title is missing");
		}
		target.titleKey = title.getKey();
		target.titleBodyKeys = new Set(root.getChildren().slice(1).map(node => node.getKey()));
	});
}

function $normalizeTitle(target: Document, fallback = ""): boolean {
	let root = $getRoot();
	let known = target.titleKey !== undefined;
	let node = known ? $getNodeByKey(target.titleKey!) : root.getFirstChild();
	let heading = $isHeadingNode(node) && (known || node.getTag() === "h1") ? node : undefined;
	let changed = false;
	let first = root.getFirstChild();
	if (
		known && (!heading || heading.getParent() !== root) && $isHeadingNode(first)
		&& first.getTag() === "h1"
		&& first.getTextContent() === "" && !target.titleBodyKeys?.has(first.getKey())
	) heading = first;
	if (!heading || heading.getParent() !== root) {
		heading = $createHeadingNode("h1");
		let text = normalizeDocumentTitle(known ? "" : fallback);
		if (text) heading.append($createTextNode(text));
		let first = root.getFirstChild();
		if (first) first.insertBefore(heading);
		else root.append(heading);
		changed = true;
	}
	if (heading !== root.getFirstChild()) {
		root.getFirstChild()!.insertBefore(heading);
		changed = true;
	}
	if (heading.getTag() !== "h1") {
		heading.setTag("h1");
		changed = true;
	}
	let text = known
		? boundDocumentTitle(heading.getTextContent())
		: normalizeDocumentTitle(heading.getTextContent());
	let children = heading.getChildren();
	if (
		heading.getTextContent() !== text
		|| children.some(child => !$isTextNode(child) || child.getFormat() !== 0)
	) {
		heading.clear();
		if (text) heading.append($createTextNode(text));
		changed = true;
	}
	target.titleKey = heading.getKey();
	target.titleBodyKeys = new Set(
		root.getChildren().filter(node => node !== heading).map(node => node.getKey()),
	);
	return changed;
}

/**
 * Apply a change of our own to the live document.
 *
 * Returns the delta since before the change so it can be relayed as an
 * ordinary update. Peers reconcile it into the document they already have,
 * which is why an agent edit does not cost anyone their cursor or undo
 * history the way an epoch rotation would.
 */
function mutate(target: Document, change: () => boolean): Mutation | undefined {
	let vector = Y.encodeStateVector(target.doc);
	let changed = false;
	let failure: unknown;

	target.editor.update(
		() => {
			try {
				changed = change();
				if (target.titleKey !== undefined) changed = $normalizeTitle(target) || changed;
			} catch (err) {
				failure = err;
			}
		},
		{ discrete: true },
	);
	if (failure) throw failure;
	if (!changed) return undefined;

	return { update: Y.encodeStateAsUpdate(target.doc, vector), source: project(target) };
}

export type QuestionnaireInsertion = Questionnaires.QuestionnaireInsertion;

/** Snapshot visible card projections for a startup migration. */
export function questionnaireProjections(target: Document): Questionnaire[] {
	let values: Questionnaire[] = [];
	target.editor.getEditorState().read(() => {
		values = $nodesOfType(QuestionnaireNode).map(node => structuredClone(node.getQuestionnaire()));
	});
	return values;
}

/** Add thread links to previously unlinked visible cards in one document update. */
export function linkQuestionnaireThreads(
	target: Document,
	links: Array<{ id: string; threadId: string }>,
): Mutation | undefined {
	return mutate(target, () => {
		let nodes = $nodesOfType(QuestionnaireNode);
		for (let link of links) {
			let matches = nodes.filter(node => node.getId() === link.id);
			if (matches.length !== 1 || matches[0]!.getQuestionnaire().thread) {
				throw new QuestionnaireProjectionError("Card is not available for linking");
			}
		}
		for (let link of links) {
			let node = nodes.find(node => node.getId() === link.id)!;
			node.setQuestionnaire({ ...node.getQuestionnaire(), thread: link.threadId });
		}
		return links.length > 0;
	});
}

export function insertQuestionnaires(
	target: Document,
	insertions: QuestionnaireInsertion[],
): Mutation | undefined {
	return Questionnaires.insert({
		digests: () => digests(target),
		mutate: change => mutate(target, change),
	}, insertions);
}

/** Whether this source is within the document's byte limit. */
function fits(source: string): boolean {
	return Buffer.byteLength(source) <= limits.MAX_SOURCE_BYTES;
}

/**
 * Whether a change from `before` to `after` may proceed: it may always shrink
 * the source, and may grow it only within the document's byte limit.
 */
export function fitsOrShrinks(before: string, after: string): boolean {
	return Buffer.byteLength(after) <= Buffer.byteLength(before) || fits(after);
}

/**
 * Whether appending these questionnaires keeps the source within its byte limit.
 *
 * Measured before mutating, because Yjs cannot undo an insertion that turns out
 * to be too large.
 */
export function fitsQuestionnaires(target: Document, values: Questionnaire[]): boolean {
	let tree = parsed(target);
	tree.children.push(...values.map(value => questionnaireElement(value)));
	return fits(serialize(tree));
}

/** Append one questionnaire to the plan. */
export function insertQuestionnaire(target: Document, value: Questionnaire): Mutation | undefined {
	return insertQuestionnaires(target, [{ value }]);
}

export type QuestionnairePlacement = Questionnaires.QuestionnairePlacement;

export function placeQuestionnaires(
	target: Document,
	placements: QuestionnairePlacement[],
): Mutation | undefined {
	return Questionnaires.place({
		digests: () => digests(target),
		mutate: change => mutate(target, change),
	}, placements);
}

/**
 * Append an accepted comment thread to the plan.
 *
 * At the end rather than beside the prose it concerns: the node renders as
 * nothing, so its position only affects how `plan.mdx` reads, and decisions
 * gathered in one place read as the record they are. Written once and never
 * revised — what marks the prose is the passage, which keeps moving.
 */
export function insertDecision(target: Document, value: Decision): Mutation | undefined {
	return mutate(target, () => {
		$getRoot().append($createDecisionNode(value));
		return true;
	});
}

/**
 * Write a resolved answer into the document.
 *
 * The sidecar record is authoritative; this only makes the plan read correctly
 * on its own. A discrepancy means the projection is stale, never that the
 * document has decided something different.
 */
export let { projectAnswer, projectCard, hasQuestionnaire, projectOptions, projectPrompt } =
	createCardProjections(mutate);

/** Append one shared option to a question's projection in the plan. */
export function appendQuestionOption(
	target: Document,
	id: string,
	question: string,
	option: { id: string; label: string; description: string },
): Mutation | undefined {
	return mutate(target, () => {
		let found = false;
		for (let node of $nodesOfType(QuestionnaireNode)) {
			if (node.getId() !== id) continue;
			let value = node.getQuestionnaire();
			if (!value.questions.some(item => item.id === question)) continue;
			found = true;
			node.setQuestionnaire({
				...value,
				questions: value.questions.map(item =>
					item.id === question
						? {
							...item,
							options: [...item.options, {
								id: option.id,
								label: option.label,
								...(option.description ? { description: option.description } : {}),
							}],
						}
						: item
				),
			});
		}
		return found;
	});
}

/** Append one shared criterion to a question's projection in the plan. */
export function appendQuestionCriterion(
	target: Document,
	id: string,
	question: string,
	criterion: { id: string; label: string },
): Mutation | undefined {
	return mutate(target, () => {
		let found = false;
		for (let node of $nodesOfType(QuestionnaireNode)) {
			if (node.getId() !== id) continue;
			let value = node.getQuestionnaire();
			if (!value.questions.some(item => item.id === question)) continue;
			found = true;
			node.setQuestionnaire({
				...value,
				questions: value.questions.map(item =>
					item.id === question
						? { ...item, criteria: [...(item.criteria ?? []), criterion] }
						: item
				),
			});
		}
		return found;
	});
}

/** Take a questionnaire out of the plan, leaving its record as history. */
export function removeQuestionnaire(target: Document, id: string): Mutation | undefined {
	return mutate(target, () => {
		let found = false;
		for (let node of $nodesOfType(QuestionnaireNode)) {
			if (node.getId() !== id) continue;
			found = true;
			node.remove();
		}
		return found;
	});
}

/**
 * Reconcile a validated sequence of top-level blocks into the live document.
 *
 * Object identity in `after` is what distinguishes a block that came from the
 * source the agent read from one it has just written. The former map to the
 * Lexical nodes already there, so they keep their keys through the edit and
 * through every move around them — which is why an agent rewriting one
 * paragraph does not cost everyone else their cursor, their selection or their
 * undo history. Only genuinely new blocks are constructed, and they have to be
 * constructed in this editor: Lexical nodes cannot be carried in from another.
 */
export function reconcile(
	target: Document,
	before: RootContent[],
	after: RootContent[],
): Mutation | undefined {
	return mutate(target, () => {
		let root = $getRoot();
		let all = root.getChildren();

		// Empty root paragraphs are shared caret positions. They are not
		// addressable source blocks, but must survive reconciliation by identity.
		let live = all.filter(node => !($isParagraphNode(node) && node.getChildrenSize() === 0));
		if (live.length !== before.length) {
			throw new Error("the plan changed while the edit was being applied");
		}

		let nodes = new Map<RootContent, LexicalNode>();
		before.forEach((node, index) => nodes.set(node, live[index]!));

		let fresh = after.filter(node => !nodes.has(node));
		let created = $createPlanNodes(
			{ type: "root", children: fresh } as Root,
			{ registry: schema(), validate: false },
		);
		if (created.length !== fresh.length) {
			throw new Error("a plan block did not import to exactly one node");
		}
		fresh.forEach((node, index) => nodes.set(node, created[index]!));

		let ordered = after.map(node => {
			let found = nodes.get(node);
			if (!found) throw new Error("a plan block has no live node");
			return found;
		});
		if (
			target.titleKey !== undefined && after[0]?.type === "heading"
			&& after[0].depth === 1 && !before.includes(after[0])
		) {
			target.titleKey = ordered[0]!.getKey();
		}
		let surviving = new Set(ordered);
		let caretBefore = new Map<LexicalNode, LexicalNode[]>();
		let groups = new Map<LexicalNode, LexicalNode[]>();
		let pending: LexicalNode[] = [];
		for (let node of all) {
			if ($isParagraphNode(node) && node.getChildrenSize() === 0) pending.push(node);
			else {
				groups.set(node, pending);
				pending = [];
			}
		}
		let displaced: LexicalNode[] = [];
		let leading: LexicalNode[] = [];
		let nextSurvivor: Array<LexicalNode | undefined> = [];
		let nearest: LexicalNode | undefined;
		for (let index = live.length - 1; index >= 0; index--) {
			if (surviving.has(live[index]!)) nearest = live[index];
			nextSurvivor[index] = nearest;
		}
		for (let [index, node] of live.entries()) {
			let carets = groups.get(node) ?? [];
			if (!carets.length) continue;
			if (index === 0) {
				leading.push(...carets);
				continue;
			}
			let recipient = nextSurvivor[index];
			if (recipient) caretBefore.set(recipient, [...caretBefore.get(recipient) ?? [], ...carets]);
			else displaced.push(...carets);
		}
		root.splice(0, all.length, [
			...leading,
			...ordered.flatMap(node => [...caretBefore.get(node) ?? [], node]),
			...displaced,
			...pending,
		]);
		return true;
	});
}

// -- anchors ---------------------------------------------------------------

/**
 * Where a decision sits in the prose.
 *
 * A Yjs relative position rather than an index, because an index is wrong the
 * moment anybody inserts a paragraph above it. The relative position survives
 * edits around the block it names; the digest is what recovers it when the
 * position cannot be resolved at all — after the block moves, or after an
 * epoch rotation throws away the history the position was expressed in.
 */

/** Blocks an anchor can name: the ones the source addresses. */
function addressable(): LexicalNode[] {
	return $getRoot().getChildren().filter(
		node => !($isParagraphNode(node) && node.getChildrenSize() === 0),
	);
}

export function digest(source: string): string {
	return `sha256:${createHash("sha256").update(source).digest("hex")}`;
}

/**
 * Canonical hash of each top-level block, in order.
 *
 * Every thread's passage and every decision's anchors are brought forward by hashing the whole
 * document, and a commit does that for each of them, so the cost of a commit grew with the number
 * of open threads. What a state's conversion found is kept with it, and a change to a few
 * paragraphs hashes only them.
 */
export function digests(target: Document): string[] {
	let converted = conversion(target);
	converted.digests ??= parsedOf(converted).tree.children.map(node =>
		digest(serialize({ type: "root", children: [node] }))
	);
	return [...converted.digests];
}

function bodyBlocks(target: Document) {
	let protectedTitle = target.titleKey !== undefined && target.editor.getEditorState().read(() => {
		let first = $getRoot().getFirstChild();
		return $isHeadingNode(first) && first.getTag() === "h1" && first.getKey() === target.titleKey;
	});
	return tree(target).children.slice(protectedTitle ? 1 : 0);
}

/** Whether the authored body contains prose rather than only decision widgets. */
export function hasProse(target: Document): boolean {
	return bodyBlocks(target).some(node =>
		node.type !== "mdxJsxFlowElement"
		|| (node.name !== "Questionnaire" && node.name !== "Decision")
	);
}

/**
 * The block a card about no particular passage goes beside: the first section heading after an
 * opening title, else the first block of prose. A document with only a title, or nothing, has
 * no section, and such a card stays where it was put.
 */
export function firstSection(target: Document): { index: number; digest: string } | undefined {
	let blocks = tree(target).children;
	let body = blocks[0]?.type === "heading" && blocks[0].depth === 1 ? 1 : 0;
	let index = blocks.findIndex((node, at) => at >= body && node.type === "heading");
	if (index < 0) {
		index = blocks.findIndex((node, at) =>
			at >= body && (node.type !== "mdxJsxFlowElement"
				|| (node.name !== "Questionnaire" && node.name !== "Decision"))
		);
	}
	return index < 0 ? undefined : { index, digest: digests(target)[index]! };
}

export function headingAllowed(target: Document): boolean {
	let blocks = bodyBlocks(target);
	let placeholder = target.titleKey === undefined
		&& blocks[0]?.type === "heading" && blocks[0].depth === 1
		&& blocks[0].children.length === 0;
	return blocks.slice(placeholder ? 1 : 0).every(node =>
		node.type === "mdxJsxFlowElement"
		&& (node.name === "Questionnaire" || node.name === "Decision")
	);
}

function anchorForKey(target: Document, key: string | undefined, hash: string): Anchor {
	let collab = key ? target.binding.collabNodeMap.get(key) : undefined;
	let type = collab?.getSharedType();
	if (!type) throw new Error("anchored block has no collaborative identity");

	return {
		epoch: target.epoch,
		position: Buffer.from(
			Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(type, 0, -1)),
		).toString("base64"),
		digest: hash,
	};
}

/** Anchor the block currently at `index`. */
export function anchorAt(target: Document, index: number, hash: string): Anchor {
	let key: string | undefined;
	target.editor.getEditorState().read(() => {
		key = addressable()[index]?.getKey();
	});
	return anchorForKey(target, key, hash);
}

/** An anchor for every addressable block, in order, with none where a block has no collaborative identity. */
export function anchorsOfBlocks(target: Document): Array<Anchor | undefined> {
	let hashes = digests(target);
	let keys: string[] = [];
	target.editor.getEditorState().read(() => {
		keys = addressable().map(node => node.getKey());
	});
	return hashes.map((hash, index) => {
		try {
			return anchorForKey(target, keys[index], hash);
		} catch {
			return undefined;
		}
	});
}

/** The index of the block an anchor still names, whatever that block now says. */
export function blockNamedBy(target: Document, anchor: Anchor): number | undefined {
	let key = resolveAnchor(target, anchor);
	if (!key) return undefined;
	let keys: string[] = [];
	target.editor.getEditorState().read(() => {
		keys = addressable().map(node => node.getKey());
	});
	let index = keys.indexOf(key);
	return index < 0 ? undefined : index;
}

/** A questionnaire's index in the canonical block address space. */
export function questionnaireIndex(target: Document, id: string): number | undefined {
	let found: number | undefined;
	target.editor.getEditorState().read(() => {
		let matches = addressable().flatMap((node, index) =>
			node instanceof QuestionnaireNode && node.getId() === id ? [index] : []
		);
		if (matches.length === 1) found = matches[0];
	});
	return found;
}

/**
 * A position at the end of the block at `index`.
 *
 * Where an edit finished rather than where it started, which is the difference
 * between a caret that says the agent has written this and one that looks like
 * it is about to. An anchor is deliberately the other way round — it names a
 * block, and the start is the stable end of one — so this is its own function
 * rather than a parameter.
 *
 * Raw, because a cursor carries positions as they are: only an anchor needs
 * the base64 and the digest that go with travelling as a durable reference.
 */
export function endOf(target: Document, index: number): Y.RelativePosition {
	let key: string | undefined;
	target.editor.getEditorState().read(() => {
		key = addressable()[index]?.getKey();
	});

	let collab = key ? target.binding.collabNodeMap.get(key) : undefined;
	let type = collab?.getSharedType();
	if (!type) throw new Error("block has no collaborative identity");

	// A decorator block — a questionnaire, a decision — is a map rather than a
	// sequence, so it has no inside for a caret to be at the end of. Nought is
	// the only position it has. Asked by shape rather than with `instanceof`,
	// which is the check that breaks when two copies of Yjs are loaded.
	let end = "length" in type ? type.length : 0;

	return Y.createRelativePositionFromTypeIndex(type, end, -1);
}

/** The local node an anchor names, if it still names one. */
export function resolveAnchor(target: Document, anchor: Anchor): string | undefined {
	if (anchor.epoch !== target.epoch) return undefined;
	try {
		let relative = Y.decodeRelativePosition(Buffer.from(anchor.position, "base64"));
		let absolute = Y.createAbsolutePositionFromRelativePosition(relative, target.doc, false);
		if (!absolute) return undefined;
		for (let [key, collab] of target.binding.collabNodeMap) {
			if (collab.getSharedType() === absolute.type) return key;
		}
	} catch {
		// A position from a history this document no longer has. The digest is
		// the fallback, and the caller is about to try it.
	}
	return undefined;
}

/** Whether an anchor resolves to the addressable block at this current index. */
export function matchesAnchor(target: Document, anchor: Anchor, index: number): boolean {
	let key = resolveAnchor(target, anchor);
	if (!key) return false;
	let found: string | undefined;
	target.editor.getEditorState().read(() => {
		found = addressable()[index]?.getKey();
	});
	return key === found;
}

/**
 * Where each block of a state is, by key, and which blocks each digest names: what carrying every
 * anchor through an edit reads, read once per state. Only the current state's is kept.
 */
type BlockIndex = {
	state: EditorState;
	hashes: string[];
	positions: Map<NodeKey, number>;
	byDigest: Map<string, NodeKey[]>;
};

const blockIndexes = new WeakMap<Document, BlockIndex>();

function blockIndex(target: Document): BlockIndex {
	let state = target.editor.getEditorState();
	let kept = blockIndexes.get(target);
	if (kept?.state === state) return kept;
	let hashes = digests(target);
	let keys = state.read(() => addressable().map(node => node.getKey()));
	let positions = new Map(keys.map((key, index) => [key, index]));
	let byDigest = new Map<string, NodeKey[]>();
	hashes.forEach((hash, index) => {
		let key = keys[index];
		if (!key) return;
		let named = byDigest.get(hash);
		if (named) named.push(key);
		else byDigest.set(hash, [key]);
	});
	let index = { state, hashes, positions, byDigest };
	blockIndexes.set(target, index);
	return index;
}

/**
 * Bring anchors forward onto the document as it is now.
 *
 * Resolvable positions are re-expressed against the block they still name, so
 * a digest kept up to date with the content. Anything that cannot be resolved
 * is matched by digest — and only when exactly one block matches, because two
 * identical paragraphs give no way to tell which was meant. The rest are kept
 * and marked orphaned rather than guessed at: a relationship pointing at the
 * wrong passage is worse than one admitting it is lost.
 *
 * A match by digest alone may be an identical copy of the block the anchor was
 * made for, and re-expressing it as a position hides that. With `marking`, such
 * an anchor says so with `byDigest`, and an anchor already saying so keeps it.
 */
export function rebase(
	target: Document,
	anchors: Anchor[],
	options: { marking?: boolean } = {},
): Anchor[] {
	let { hashes, positions, byDigest } = blockIndex(target);

	return anchors.map(anchor => {
		if (anchor.orphaned) return { ...anchor, epoch: target.epoch };

		let key = resolveAnchor(target, anchor);
		if (key) {
			let index = positions.get(key);
			let hash = index === undefined ? undefined : hashes[index];
			if (hash) {
				return {
					...anchorForKey(target, key, hash),
					...(options.marking && anchor.byDigest ? { byDigest: true as const } : {}),
				};
			}
		}

		let matches = byDigest.get(anchor.digest) ?? [];
		return matches.length === 1
			? {
				...anchorForKey(target, matches[0], anchor.digest),
				...(options.marking ? { byDigest: true as const } : {}),
			}
			: { ...anchor, epoch: target.epoch, orphaned: true as const };
	});
}

// -- passages --------------------------------------------------------------

/**
 * A phrase of the plan, to the character.
 *
 * An anchor names a whole block, which is the right grain for a decision and
 * the wrong one for a remark about a single sentence. A passage is therefore
 * the block run plus a range inside it, and the range is expressed twice for
 * the same reason the block is: relative positions, so it stretches as somebody
 * types inside the phrase, and the quoted text, which finds it again when they
 * cannot be resolved.
 *
 * The quote is a bounded locator, not the whole phrase, so `length` carries the
 * real extent — find the prefix, then run on. That is what lets a passage be
 * longer than the bound instead of being refused for it.
 */

/** Blocks are one string; this joins them. Only consistency matters. */
const RUN = "\n";

/** One text node's place in a block run's plain text. */
type Span = { key: string; start: number; length: number };

/**
 * A block run as one string, with where each of its text nodes sits in it.
 *
 * Call inside a read. Blocks with no text — a decorator, a rule — contribute
 * nothing but still take their separator, so a run can span across one.
 */
function runOf(nodes: LexicalNode[]): { text: string; spans: Span[] } {
	let spans: Span[] = [];
	let text = "";

	for (let [i, node] of nodes.entries()) {
		if (i > 0) text += RUN;
		if (!$isElementNode(node)) continue;
		for (let leaf of node.getAllTextNodes()) {
			let value = leaf.getTextContent();
			spans.push({ key: leaf.getKey(), start: text.length, length: value.length });
			text += value;
		}
	}

	return { text, spans };
}

/** Where an index in the run's text sits, as a Lexical text point. */
function place(spans: Span[], index: number): { key: string; offset: number } | undefined {
	for (let span of spans) {
		// An index inside a separator lands at the start of the block after it.
		if (index <= span.start + span.length) {
			return { key: span.key, offset: Math.max(0, index - span.start) };
		}
	}
	let last = spans.at(-1);
	return last ? { key: last.key, offset: last.length } : undefined;
}

/** The run index of a Lexical text point, if the point is in this run. */
function indexOfPoint(spans: Span[], key: string | null, offset: number): number | undefined {
	if (!key) return undefined;
	for (let span of spans) {
		if (span.key === key) return span.start + Math.min(offset, span.length);
	}
	return undefined;
}

/**
 * Where the quote is now, or nothing if that cannot be said.
 *
 * The recorded offset breaks ties, because a phrase can legitimately appear
 * twice in one paragraph. Two occurrences equally near it recover neither —
 * the rule `rebase` applies to two identical blocks, for the same reason.
 */
function seek(text: string, quote: string, offset: number): number | undefined {
	if (!quote) return undefined;

	let found: number[] = [];
	for (let at = text.indexOf(quote); at !== -1; at = text.indexOf(quote, at + 1)) found.push(at);
	if (found.length === 0) return undefined;
	if (found.length === 1) return found[0];

	let best = found.reduce((a, b) => Math.abs(a - offset) <= Math.abs(b - offset) ? a : b);
	let near = Math.abs(best - offset);
	return found.filter(at => Math.abs(at - offset) === near).length === 1 ? best : undefined;
}

/** The parts of a collab text node this needs, named structurally. */
type CollabText = { _parent?: { getSharedType(): unknown }; getOffset(): number };

/**
 * A Yjs position for a point inside a block's text.
 *
 * `@lexical/yjs` computes this for every remote cursor and does not export it,
 * so the arithmetic is repeated here: a text node's characters live in its
 * parent's `XmlText`, one slot past the node's own entry, which is the `+ 1`.
 * The inverse *is* exported, so this is the only half that is ours to keep
 * right — and it is pinned by `passages.test.ts` rather than by inspection.
 */
function positionAt(target: Document, key: string, offset: number): string {
	let collab = target.binding.collabNodeMap.get(key) as CollabText | undefined;
	let type = collab?._parent?.getSharedType();
	if (!collab || !(type instanceof Y.XmlText)) {
		throw new Error("passage names text with no collaborative identity");
	}

	let base = collab.getOffset();
	if (base === -1) throw new Error("passage names text that is no longer in the document");

	return Buffer.from(
		Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(type, base + 1 + offset)),
	).toString("base64");
}

/** The nodes a passage's blocks name, if every one of them still resolves. */
function runNodes(target: Document, blocks: Anchor[]): LexicalNode[] | undefined {
	let keys = blocks.map(block => resolveAnchor(target, block));
	if (keys.some(key => !key)) return undefined;

	let nodes: LexicalNode[] = [];
	target.editor.getEditorState().read(() => {
		for (let key of keys) {
			let node = $getNodeByKey(key!);
			if (node) nodes.push(node);
		}
	});

	return nodes.length === blocks.length ? nodes : undefined;
}

/** Build a passage over a resolved run, from a range in its text. */
function cut(
	target: Document,
	blocks: Anchor[],
	run: { text: string; spans: Span[] },
	from: number,
	to: number,
): Passage {
	let start = place(run.spans, from);
	let end = place(run.spans, to);
	if (!start || !end) throw new Error("passage names a run with no text in it");

	return {
		blocks,
		start: positionAt(target, start.key, start.offset),
		end: positionAt(target, end.key, end.offset),
		quote: run.text.slice(from, to).slice(0, limits.MAX_QUOTE),
		offset: from,
		length: to - from,
	};
}

/**
 * Mark a phrase, from what the client read.
 *
 * Finding the quote is the concurrency check. A digest would only prove the
 * blocks are byte-identical, which is both stricter than needed and impossible
 * for a client to compute without re-serialising the document; the quote tests
 * whether the sentence somebody selected is still there, which is the thing
 * that matters. If the plan moved underneath, it is not found and this refuses
 * rather than marking whatever sits at that index now.
 *
 * The offset is a hint rather than a coordinate — the quote is searched for
 * near it — so the client's idea of where text begins never has to agree with
 * this one exactly.
 */
export function passageAt(
	target: Document,
	blocks: number[],
	quote: string,
	offset: number,
	length: number,
): Passage {
	if (blocks.length === 0) throw new Error("a passage must name at least one block");

	let current = digests(target);
	let anchors: Anchor[] = [];
	for (let index of blocks) {
		let hash = current[index];
		if (!hash) throw new Error(`no block at index ${index}`);
		anchors.push(anchorAt(target, index, hash));
	}

	let nodes = runNodes(target, anchors);
	if (!nodes) throw new Error("a block in the passage has no collaborative identity");

	let run = { text: "", spans: [] as Span[] };
	target.editor.getEditorState().read(() => {
		run = runOf(nodes);
	});

	let from = seek(run.text, quote, offset);
	if (from === undefined) throw new Error("the quoted text is not in those blocks");

	return cut(target, anchors, run, from, Math.min(from + length, run.text.length));
}

/** The Lexical points a passage names, if it still names any. */
export function locate(
	target: Document,
	passage: Passage,
): { anchorKey: string; anchorOffset: number; focusKey: string; focusOffset: number } | undefined {
	if (passage.drifted) return undefined;
	if (passage.blocks[0]?.epoch !== target.epoch) return undefined;

	try {
		let state = {
			anchorPos: Y.decodeRelativePosition(Buffer.from(passage.start, "base64")),
			focusPos: Y.decodeRelativePosition(Buffer.from(passage.end, "base64")),
			color: "",
			focusing: false,
			name: "",
			awarenessData: {},
		};

		let found: ReturnType<typeof $getAnchorAndFocusForUserState> | undefined;
		target.editor.getEditorState().read(() => {
			found = $getAnchorAndFocusForUserState(target.binding, state);
		});
		if (!found) return undefined;

		let { anchorKey, anchorOffset, focusKey, focusOffset } = found;
		if (!anchorKey || !focusKey) return undefined;
		return { anchorKey, anchorOffset: anchorOffset ?? 0, focusKey, focusOffset: focusOffset ?? 0 };
	} catch {
		// A position from a history this document no longer holds. The quote is
		// the fallback, and `rebasePassage` is about to try it.
		return undefined;
	}
}

/** The plain text of a run of blocks, addressed the way the agent addresses them. */
export function blockText(target: Document, indices: number[]): string {
	let text = "";
	target.editor.getEditorState().read(() => {
		let all = addressable();
		let nodes = indices.map(index => all[index]).filter(node => !!node);
		if (nodes.length === indices.length) text = runOf(nodes).text;
	});
	return text;
}

/** The current text of the blocks a passage covers, for saying what it now reads. */
export function passageText(target: Document, passage: Passage): string | undefined {
	let nodes = runNodes(target, passage.blocks);
	if (!nodes) return undefined;

	let text = "";
	target.editor.getEditorState().read(() => {
		text = runOf(nodes).text;
	});
	return text;
}

/**
 * Where a passage's words still sit whole beside a range its positions came back short of.
 *
 * Formatting a phrase, linking it, or merging runs of one format replaces the text nodes it
 * is in, and a position inside replaced text resolves to where that text was cut from: the range
 * comes back short, or empty, though no word went. When the passage's text still starts where the
 * range starts, or ends where it ends, every word is there. A quote cut short at its bound proves
 * only its first words, so then only a range that came back empty is trusted to it.
 */
function whole(text: string, passage: Passage, start: number, end: number): number | undefined {
	let exact = passage.quote.length === passage.length;
	if (!passage.quote || (!exact && start !== end)) return undefined;
	for (let at of [start, end - passage.length]) {
		if (at < 0 || at + passage.length > text.length) continue;
		if (
			exact
				? text.slice(at, at + passage.length) === passage.quote
				: text.startsWith(passage.quote, at)
		) {
			return at;
		}
	}
	return undefined;
}

/**
 * Bring a passage forward onto the document as it is now.
 *
 * Same ladder as an anchor, one level finer. The blocks are rebased first,
 * because a range means nothing without them. Positions that still resolve are
 * kept and the quote refreshed from what they now cover, so the fallback keeps
 * describing the prose rather than a memory of it. Positions that do not are
 * re-derived by finding the quote. Anything left over is marked drifted and
 * kept: a comment pointing at the wrong sentence is worse than one admitting
 * its sentence is gone, and the thread is still worth reading either way.
 */
export function rebasePassage(target: Document, passage: Passage): Passage {
	let resolvable = !passage.drifted && passage.blocks[0]?.epoch === target.epoch;
	let blocks = rebase(target, passage.blocks);
	let nodes = blocks.some(block => block.orphaned) ? undefined : runNodes(target, blocks);
	if (!nodes) return { ...passage, blocks, drifted: true };

	let run = { text: "", spans: [] as Span[] };
	target.editor.getEditorState().read(() => {
		run = runOf(nodes);
	});

	if (resolvable) {
		let points = locate(target, { ...passage, blocks: passage.blocks });
		let from = points && indexOfPoint(run.spans, points.anchorKey, points.anchorOffset);
		let to = points && indexOfPoint(run.spans, points.focusKey, points.focusOffset);

		if (from !== undefined && to !== undefined) {
			let start = Math.min(from, to);
			let end = Math.max(from, to);
			let kept = end - start < passage.length ? whole(run.text, passage, start, end) : undefined;
			try {
				return kept === undefined
					? cut(target, blocks, run, start, end)
					: cut(target, blocks, run, kept, kept + passage.length);
			} catch {
				// The points resolved but no longer sit in text we can address.
				// Fall through to the quote.
			}
		}
	}

	let found = seek(run.text, passage.quote, passage.offset);
	if (found === undefined) return { ...passage, blocks, drifted: true };

	try {
		return cut(target, blocks, run, found, Math.min(found + passage.length, run.text.length));
	} catch {
		return { ...passage, blocks, drifted: true };
	}
}

/**
 * A passage again, once its whole text is back in the blocks it named.
 *
 * For a thread an edit took every word of: positions into deleted text resolve to the place it was
 * cut from, so this finds the blocks (by digest if they were deleted and restored) and the quote
 * near its offset, and answers only when all of it reads as it did.
 */
export function recoverPassage(target: Document, passage: Passage): Passage | undefined {
	let blocks = rebase(target, passage.blocks);
	let nodes = blocks.some(block => block.orphaned) ? undefined : runNodes(target, blocks);
	if (!nodes) return undefined;

	let run = { text: "", spans: [] as Span[] };
	target.editor.getEditorState().read(() => {
		run = runOf(nodes);
	});

	let found = seek(run.text, passage.quote, passage.offset);
	if (found === undefined || found + passage.length > run.text.length) return undefined;

	try {
		return cut(target, blocks, run, found, found + passage.length);
	} catch {
		return undefined;
	}
}

/**
 * A one-block passage whose block an edit replaced, found in the block that edit wrote instead.
 *
 * Turning a paragraph into a heading or a list item gives its words a new block, and the old one
 * is gone with its digest. The words are looked for only in blocks whose digest was not in
 * `before`, the document's digests before the edit, and taken only where they occur once: a block
 * that already held the phrase is not where these words went.
 */
export function relocatePassage(
	target: Document,
	passage: Passage,
	before: ReadonlySet<string>,
): Passage | undefined {
	if (passage.blocks.length !== 1 || !passage.quote) return undefined;

	let hashes = digests(target);
	let found: Array<{ index: number; at: number; run: { text: string; spans: Span[] } }> = [];
	target.editor.getEditorState().read(() => {
		for (let [index, node] of addressable().entries()) {
			let hash = hashes[index];
			if (!hash || before.has(hash)) continue;
			let run = runOf([node]);
			for (
				let at = run.text.indexOf(passage.quote);
				at !== -1;
				at = run.text.indexOf(passage.quote, at + 1)
			) {
				found.push({ index, at, run });
			}
		}
	});

	let only = found.length === 1 ? found[0] : undefined;
	if (!only || only.at + passage.length > only.run.text.length) return undefined;
	try {
		let block = anchorAt(target, only.index, hashes[only.index]!);
		return cut(target, [block], only.run, only.at, only.at + passage.length);
	} catch {
		return undefined;
	}
}

export function insertResearch(target: Document, id: string): Mutation | undefined {
	return mutate(target, () => {
		if ($nodesOfType(ResearchNode).some(node => node.getId() === id)) return false;
		$getRoot().append($createResearchNode(id));
		return true;
	});
}

/**
 * The block an investigation card should follow: the addressed one when its digest still
 * matches, else the one block that now carries that digest. A missing or repeated digest
 * resolves to nothing rather than a guess.
 */
export function resolveBlock(
	target: Document,
	at: { index: number; digest: string },
): number | undefined {
	let hashes = digests(target);
	if (hashes[at.index] === at.digest) return at.index;
	let matches = hashes.flatMap((hash, index) => hash === at.digest ? [index] : []);
	return matches.length === 1 ? matches[0] : undefined;
}

/**
 * The block carrying `at.digest` when exactly one does, wherever it now stands. Unlike
 * `resolveBlock`, a repeated digest never resolves, even where the addressed index still
 * matches: identical paragraphs give no way to tell which one was meant.
 */
export function uniqueBlock(target: Document, at: { digest: string }): number | undefined {
	let matches = digests(target).flatMap((hash, index) => hash === at.digest ? [index] : []);
	return matches.length === 1 ? matches[0] : undefined;
}

/** Where an investigation card went; `present` means an earlier call already placed it. */
export type InvestigationPlacement = "anchored" | "appended" | "present";

/**
 * Put an investigation card after the block it concerns, or at the end when that block
 * cannot be identified. Cards already following the block keep their order.
 */
export function insertInvestigation(
	target: Document,
	id: string,
	after?: { index: number; digest: string },
): { mutation: Mutation | undefined; placement: InvestigationPlacement } {
	let index = after && resolveBlock(target, after);
	let placement: InvestigationPlacement = "present";
	let mutation = mutate(target, () => {
		if ($nodesOfType(InvestigationNode).some(node => node.getId() === id)) return false;
		let card = $createInvestigationNode(id);
		let block = index === undefined ? undefined : addressable()[index];
		if (!block) {
			$getRoot().append(card);
			placement = "appended";
			return true;
		}
		let previous = block;
		for (
			let next = previous.getNextSibling();
			next instanceof InvestigationNode;
			next = previous.getNextSibling()
		) previous = next;
		previous.insertAfter(card);
		placement = "anchored";
		return true;
	});
	return { mutation, placement };
}

export function placeExperiment(
	target: Document,
	experiment: string,
	view: string,
	decision: string,
	remove = false,
): Mutation | undefined {
	return mutate(target, () => {
		let existing = $nodesOfType(ExperimentNode).find(node =>
			node.getExperiment() === experiment && node.getView() === view
			&& node.getDecision() === decision
		);
		if (remove) {
			if (!existing) return false;
			existing.remove();
			return true;
		}
		if (existing) return false;
		$getRoot().append($createExperimentNode(ulid(), experiment, view, decision));
		return true;
	});
}
