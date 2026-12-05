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

import { $isCalloutNode } from "./containers";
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

/** What a disclosure cannot hold, written after it instead, so nothing in it is lost. */
function $outside(node: LexicalNode): boolean {
	return $isDetailsNode(node) || $isCalloutNode(node);
}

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
		for (let child of lexicalNode.getChildren()) {
			actions.visit(child, $outside(child) ? mdastParent : details);
		}
	},
	priority: PRIORITY,
};

export const DETAILS_NODES = [DetailsNode];
