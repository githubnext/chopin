/**
 * A disclosure: a summary line over blocks that stay closed until a reader opens them.
 *
 * Its blocks are ordinary Lexical children, so they collaborate like top-level prose. The
 * summary is node state, and whether the disclosure is open is each reader's own view, kept by
 * `@chopin/editor` and never written to the document.
 */

import {
	$applyNodeReplacement,
	$getState,
	$setState,
	createState,
	ElementNode,
	setDOMUnmanaged,
} from "lexical";

import { lookup, mayNest } from "../dialect";
import { attribute, attributes, isFlow, PRIORITY } from "./shared";

import type { LexicalExportVisitor, MdastImportVisitor } from "@mdxeditor/editor";
import type {
	EditorConfig,
	ElementDOMSlot,
	LexicalNode,
	LexicalUpdateJSON,
	SerializedElementNode,
	Spread,
} from "lexical";
import type * as Mdast from "mdast";
import type { Nodes, Parent, Root } from "mdast";
import type { MdxJsxFlowElement } from "mdast-util-mdx-jsx";

export const DETAILS = "Details";

/** A summary is one line: a line break typed or pasted into one is a space. */
function oneLine(value: unknown): string {
	return typeof value === "string" ? value.replace(/[\r\n]+/g, " ") : "";
}

/** The always-visible line. */
export const summaryState = createState("plan-summary", { parse: oneLine });

type SerializedDetails = Spread<{ planSummary: string }, SerializedElementNode>;

export class DetailsNode extends ElementNode {
	static override getType(): string {
		return "plan-details";
	}

	static override clone(node: DetailsNode): DetailsNode {
		return new DetailsNode(node.__key);
	}

	static override importJSON(serialized: SerializedDetails): DetailsNode {
		return $createDetailsNode().updateFromJSON(serialized);
	}

	getSummary(): string {
		return $getState(this, summaryState);
	}

	setSummary(value: string): this {
		return $setState(this.getWritable(), summaryState, oneLine(value));
	}

	override exportJSON(): SerializedDetails {
		return { ...super.exportJSON(), planSummary: this.getSummary() };
	}

	override updateFromJSON(serialized: LexicalUpdateJSON<SerializedDetails>): this {
		return super.updateFromJSON(serialized).setSummary(serialized.planSummary ?? "");
	}

	override createDOM(_config: EditorConfig): HTMLElement {
		let dom = document.createElement("div");
		dom.className = "planDetails";

		// The summary row is chrome drawn from the node's state, kept out of the slot Lexical
		// reconciles so the UI can render into it.
		let chrome = document.createElement("div");
		chrome.dataset.planChrome = "details";
		setDOMUnmanaged(chrome);
		dom.append(chrome);

		let body = document.createElement("div");
		body.dataset.planBody = "";
		dom.append(body);

		return dom;
	}

	override getDOMSlot(element: HTMLElement): ElementDOMSlot {
		let body = element.querySelector<HTMLElement>(":scope > [data-plan-body]");
		return super.getDOMSlot(element).withElement(body ?? element);
	}

	override updateDOM(): boolean {
		return false;
	}

	override isShadowRoot(): boolean {
		return false;
	}

	override canIndent(): boolean {
		return false;
	}
}

export function $createDetailsNode(summary = ""): DetailsNode {
	return $applyNodeReplacement(new DetailsNode().setSummary(summary));
}

export function $isDetailsNode(node: LexicalNode | null | undefined): node is DetailsNode {
	return node instanceof DetailsNode;
}

export const MdastDetailsVisitor: MdastImportVisitor<MdxJsxFlowElement> = {
	testNode: isFlow(DETAILS),
	visitNode({ mdastNode, actions }) {
		actions.addAndStepInto($createDetailsNode(attribute(mdastNode, "summary") ?? ""));
	},
	priority: PRIORITY,
};

export const LexicalDetailsVisitor: LexicalExportVisitor<DetailsNode, Mdast.Nodes> = {
	testLexicalNode: $isDetailsNode,
	visitLexicalNode({ lexicalNode, mdastParent, actions }) {
		let summary = lexicalNode.getSummary();
		let details = actions.appendToParent(mdastParent, {
			type: "mdxJsxFlowElement",
			name: DETAILS,
			// A blank summary is none, which a reader is shown as "Details".
			attributes: attributes({ summary: summary.trim() ? summary : undefined }),
			children: [],
		} as MdxJsxFlowElement) as MdxJsxFlowElement;
		actions.visitChildren(lexicalNode, details);
	},
	priority: PRIORITY,
};

function nameOf(node: Nodes | Parent): string | undefined {
	return node.type === "mdxJsxFlowElement"
		? (node as MdxJsxFlowElement).name ?? undefined
		: undefined;
}

/**
 * Write what a disclosure may not hold after it instead, so nothing in it is lost: past every
 * container around it that may not hold it either, as far as the document itself.
 */
export function ejectFromDetails(tree: Root): void {
	let walk = (parent: Parent, chain: readonly Parent[]) => {
		let here = [...chain, parent];
		for (let index = 0; index < parent.children.length; index++) {
			let child = parent.children[index]!;
			if (!("children" in child)) continue;
			if (nameOf(child) === DETAILS) eject(child as MdxJsxFlowElement, here);
			walk(child, here);
		}
	};
	walk(tree, []);
}

/** Move what a disclosure may not hold out of it; `chain` runs from the root to its parent. */
function eject(details: MdxJsxFlowElement, chain: readonly Parent[]): void {
	// The components a level of the chain is and sits in, outermost first.
	let within = (level: number) =>
		chain.slice(1, level + 1).map(nameOf).filter(name => name !== undefined);
	let after = new Map<Parent, Nodes>();
	let kept: MdxJsxFlowElement["children"] = [];
	for (let child of details.children) {
		let name = nameOf(child);
		if (!name || mayNest(name, [...within(chain.length - 1), DETAILS])) {
			kept.push(child);
			continue;
		}
		for (let level = chain.length - 1; level >= 0; level--) {
			let host = chain[level]!;
			let holdsBlocks = level === 0 || lookup(nameOf(host))?.content.type === "blocks";
			if (!holdsBlocks || !mayNest(name, within(level))) continue;
			let anchor = after.get(host) ?? chain[level + 1] ?? details;
			host.children.splice(host.children.indexOf(anchor as never) + 1, 0, child as never);
			after.set(host, child);
			break;
		}
	}
	details.children = kept;
}

export const DETAILS_NODES = [DetailsNode];
