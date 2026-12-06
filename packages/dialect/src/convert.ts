/**
 * MDX <-> Lexical conversion.
 *
 * The server uses this headlessly to bootstrap the collaborative document from
 * canonical source and to project the shared tree back to MDX. The browser runs
 * the same conversion through MDXEditor against the same registry.
 */

import { $isListNode } from "@lexical/list";
import { $getRoot } from "lexical";
import { exportLexicalTreeToMdast, importMdastTreeToLexical } from "@mdxeditor/editor";

import { parse } from "./parse";
import { ejectFromDetails } from "./nodes/details";
import { normalizeMarks } from "./nodes/underline";
import { registry as buildRegistry } from "./registry";
import { serialize } from "./serialize";
import { assert } from "./validate";

import type { ImportPoint, LexicalExportVisitor } from "@mdxeditor/editor";
import type { LexicalEditor, LexicalNode, RootNode } from "lexical";
import type { Nodes, Parent, Root } from "mdast";
import type { Registry } from "./registry";

export type ConvertOptions = {
	/** Reuse a registry instead of rebuilding it per call. */
	registry?: Registry;
	/** Validate before importing and after exporting. Defaults to true. */
	validate?: boolean;
};

/**
 * Replace an editor's content with a parsed plan.
 *
 * Runs inside the caller's `editor.update()` so the import can be part of a
 * larger transaction (bootstrap, epoch rebuild, agent operation batch).
 *
 * @throws {PlanValidationError} when the source violates the dialect.
 */
export function $importPlan(source: string, options: ConvertOptions = {}): void {
	let reg = options.registry ?? buildRegistry();
	let tree = parse(source);

	if (options.validate !== false) {
		assert(tree, { bytes: new TextEncoder().encode(source).byteLength });
	}

	let root = $getRoot();
	root.clear();

	importMdastTreeToLexical({
		root: root as unknown as Parameters<typeof importMdastTreeToLexical>[0]["root"],
		mdastRoot: tree,
		// MDXEditor sorts visitors in place. The registry is shared by every
		// conversion in this process, so never hand its array over directly.
		visitors: [...reg.importVisitors],
		jsxComponentDescriptors: reg.jsxComponentDescriptors,
		directiveDescriptors: reg.directiveDescriptors,
		codeBlockEditorDescriptors: reg.codeBlockEditorDescriptors,
	});
}

/**
 * Create detached Lexical nodes from a plan tree without clearing the root.
 *
 * Must run inside the destination editor's update: Lexical registers newly
 * constructed nodes in the active editor state, so nodes staged in another
 * editor cannot later be moved across. Callers attach every returned node
 * before the update ends; detached nodes are otherwise garbage-collected.
 */
export function $createPlanNodes(tree: Root, options: ConvertOptions = {}): LexicalNode[] {
	let reg = options.registry ?? buildRegistry();
	if (options.validate !== false) assert(tree);

	let nodes: LexicalNode[] = [];
	let point: ImportPoint = {
		append(node) {
			nodes.push(node);
		},
		getType() {
			return "root";
		},
	};

	importMdastTreeToLexical({
		root: point,
		mdastRoot: tree,
		visitors: [...reg.importVisitors],
		jsxComponentDescriptors: reg.jsxComponentDescriptors,
		directiveDescriptors: reg.directiveDescriptors,
		codeBlockEditorDescriptors: reg.codeBlockEditorDescriptors,
	});

	return nodes;
}

/**
 * Parsing never yields an empty paragraph, so exporting one would persist
 * source that does not survive its own round trip.
 */
function dropEmptyParagraphs(node: Nodes): void {
	let parent = node as Parent;
	if (!parent.children) return;
	parent.children = parent.children.filter(child =>
		child.type !== "paragraph" || child.children.length > 0
	);
	for (let child of parent.children) dropEmptyParagraphs(child);
}

/** Project the current editor content to MDAST. Must run inside a read or update. */
export function $exportPlanTree(options: ConvertOptions = {}): Root {
	let reg = options.registry ?? buildRegistry();

	let tree = exportLexicalTreeToMdast({
		root: $getRoot() as RootNode,
		visitors: reg.exportVisitors,
		jsxComponentDescriptors: reg.jsxComponentDescriptors,
		jsxIsAvailable: reg.jsxIsAvailable,
		// The dialect has no imports; never synthesise an ESM block.
		addImportStatements: false,
	});

	ejectFromDetails(tree);
	normalizeMarks(tree);
	dropEmptyParagraphs(tree);
	return tree;
}

/**
 * Project one top-level block of the current editor content as `$exportPlanTree` projects it
 * within the whole document: a root holding only that block's part. Must run inside a read or
 * update.
 */
export function $exportPlanBlock(block: LexicalNode, options: ConvertOptions = {}): Root {
	let reg = options.registry ?? buildRegistry();
	// Stands for the root the export starts from; only the first visitor is shown it.
	let start = {} as RootNode;
	let first: LexicalExportVisitor<LexicalNode, Nodes> = {
		priority: Number.MAX_SAFE_INTEGER,
		testLexicalNode: (node): node is LexicalNode => node === start,
		visitLexicalNode: ({ actions }) => {
			// The first node appended with no parent becomes the tree's root.
			let root = actions.appendToParent(null as never, { type: "root", children: [] } as never);
			actions.visit(block, root as Root);
		},
	};
	let tree = exportLexicalTreeToMdast({
		root: start,
		visitors: [first, ...reg.exportVisitors],
		jsxComponentDescriptors: reg.jsxComponentDescriptors,
		jsxIsAvailable: reg.jsxIsAvailable,
		addImportStatements: false,
	});
	ejectFromDetails(tree);
	normalizeMarks(tree);
	dropEmptyParagraphs(tree);
	return tree;
}

/**
 * Project the current editor content to canonical MDX.
 *
 * @throws {PlanValidationError} when the projection violates the dialect.
 */
export function $exportPlan(options: ConvertOptions = {}): string {
	let tree = $exportPlanTree(options);
	if (options.validate !== false) assert(tree);
	return serialize(tree);
}

/**
 * Project some of the editor's blocks to Markdown, in the order given: what a copy of them as
 * blocks carries. List items are written inside a list of their own list's kind. Not validated,
 * since a few blocks are not a document. Must run inside a read or update.
 */
export function $exportBlocks(
	blocks: readonly LexicalNode[],
	options: ConvertOptions = {},
): string {
	let reg = options.registry ?? buildRegistry();
	// Stands for the root the export starts from; only the first visitor is shown it.
	let start = {} as RootNode;
	let first: LexicalExportVisitor<LexicalNode, Nodes> = {
		priority: Number.MAX_SAFE_INTEGER,
		testLexicalNode: (node): node is LexicalNode => node === start,
		visitLexicalNode: ({ actions }) => {
			// The first node appended with no parent becomes the tree's root.
			let root = actions.appendToParent(
				null as never,
				{ type: "root", children: [] } as never,
			) as Root;
			let list: Parent | undefined;
			let listOf: LexicalNode | undefined;
			for (let block of blocks) {
				let parent = block.getParent();
				if (!$isListNode(parent)) {
					listOf = undefined;
					actions.visit(block, root);
					continue;
				}
				if (listOf !== parent) {
					listOf = parent;
					list = actions.appendToParent(root, {
						type: "list",
						ordered: parent.getListType() === "number",
						spread: false,
						children: [],
					}) as Parent;
				}
				actions.visit(block, list!);
			}
		},
	};
	let tree = exportLexicalTreeToMdast({
		root: start,
		visitors: [first, ...reg.exportVisitors],
		jsxComponentDescriptors: reg.jsxComponentDescriptors,
		jsxIsAvailable: reg.jsxIsAvailable,
		addImportStatements: false,
	});
	normalizeMarks(tree);
	dropEmptyParagraphs(tree);
	return serialize(tree);
}

/** Load canonical source into an editor as one discrete transaction. */
export function importPlan(
	editor: LexicalEditor,
	source: string,
	options: ConvertOptions = {},
): void {
	let failure: unknown;
	editor.update(
		() => {
			try {
				$importPlan(source, options);
			} catch (err) {
				failure = err;
			}
		},
		{ discrete: true },
	);
	if (failure) throw failure;
}

/** Read canonical source out of an editor. */
export function exportPlan(editor: LexicalEditor, options: ConvertOptions = {}): string {
	let source = "";
	let failure: unknown;
	editor.getEditorState().read(() => {
		try {
			source = $exportPlan(options);
		} catch (err) {
			failure = err;
		}
	});
	if (failure) throw failure;
	return source;
}
