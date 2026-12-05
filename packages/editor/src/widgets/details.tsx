/**
 * Disclosures: a summary line over blocks that stay closed until a reader opens them.
 *
 * Open or closed is each reader's own view, as a callout's fold is, and never the document's: the
 * chevron opens and closes it, and a caret going into its blocks opens it, so nobody types into
 * something they cannot see. A writer edits the summary in place; the document keeps it as the
 * disclosure's `summary`.
 *
 * Its blocks keep the dialect's shape as people edit: text that lands directly in it becomes a
 * paragraph, a callout or another disclosure put in it moves out after it, and one left with no
 * blocks gets an empty line to write on.
 */

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { readOnly$ } from "@mdxeditor/editor";
import { useCellValue } from "@mdxeditor/gurx";
import {
	$createParagraphNode,
	$getNodeByKey,
	$getSelection,
	$isRangeSelection,
	$setSelection,
	COMMAND_PRIORITY_EDITOR,
	createCommand,
} from "lexical";
import {
	$componentsAround,
	$createDetailsNode,
	$isDetailsNode,
	componentOf,
	DETAILS,
	DetailsNode,
	limits,
	mayNest,
} from "@chopin/dialect";
import { ChevronIcon } from "@chopin/icons";

import { useElements, useNodeList } from "../node-list";
import { pastePlainTitle, plainTitle } from "./plain-title";
import { $isBlockHost } from "./block-hosts";
import { $restate } from "./restate";

import type { LexicalCommand, LexicalEditor, LexicalNode, NodeKey } from "lexical";

/** Open a disclosure in this reader's view: one a person has just made is open for them. */
export const OPEN_DETAILS_COMMAND: LexicalCommand<NodeKey> = createCommand("OPEN_DETAILS");

/** The disclosure the caret is in, if any. */
export function $caretDetails(): DetailsNode | undefined {
	let selection = $getSelection();
	if (!$isRangeSelection(selection)) return undefined;
	for (let at: LexicalNode | null = selection.anchor.getNode(); at; at = at.getParent()) {
		if ($isDetailsNode(at)) return at;
	}
	return undefined;
}

type Disclosure = { key: string; summary: string };

/** What a reader is shown for a disclosure with no summary, as a browser names its own. */
const UNTITLED = "Details";

/** Where a disclosure may sit: among the document's own blocks, or a callout's, column's or tab's. */
function $holdsDisclosures(node: LexicalNode | null): boolean {
	return $isBlockHost(node) && !$isDetailsNode(node);
}

/** Whether a disclosure where `at` is may hold a block: neither it nor anything around it forbids it. */
function $mayHold(at: LexicalNode, block: LexicalNode): boolean {
	let name = componentOf(block);
	return !name || mayNest(name, [...$componentsAround(at), DETAILS]);
}

/** Whether a run of sibling blocks may go in a disclosure together, where they are. */
export function $canDisclose(blocks: readonly LexicalNode[]): boolean {
	let first = blocks[0];
	if (!first || !$holdsDisclosures(first.getParent())) return false;
	let parent = first.getParent();
	return blocks.every((block, index) =>
		block.getParent() === parent && $mayHold(first, block)
		&& (index === 0 || block.getPreviousSibling()?.is(blocks[index - 1]!))
	);
}

/** Put a run of sibling blocks in a disclosure with no summary yet, where they were. */
export function $addDisclosure(blocks: readonly LexicalNode[]): DetailsNode | undefined {
	if (!$canDisclose(blocks)) return undefined;
	let details = $createDetailsNode();
	blocks[0]!.insertBefore(details);
	details.append(...blocks.map($restate));
	return details;
}

/** Put a disclosure's blocks where it is, and remove it. */
function $unwrap(details: DetailsNode): LexicalNode | null {
	let first = details.getFirstChild();
	for (let child of details.getChildren()) details.insertBefore($restate(child));
	details.remove();
	return first;
}

/** Take a disclosure away, leaving its blocks where it was and the caret at their start. */
export function $removeDisclosure(details: DetailsNode): void {
	$unwrap(details)?.selectStart();
}

/** Put a disclosure back in shape after an edit. */
export function $normalizeDetails(details: DetailsNode): void {
	if (!details.isAttached()) return;
	let parent = details.getParent();
	if ($isDetailsNode(parent)) {
		// One inside another goes after it, in the place that holds them both.
		parent.insertAfter($restate(details));
		return;
	}
	if (!$holdsDisclosures(parent)) {
		$unwrap(details);
		return;
	}
	let paragraph: ReturnType<typeof $createParagraphNode> | undefined;
	let after = new Map<string, LexicalNode>();
	for (let child of details.getChildren()) {
		if (child.isInline()) {
			if (!paragraph) {
				paragraph = $createParagraphNode();
				child.insertBefore(paragraph);
			}
			paragraph.append($restate(child));
			continue;
		}
		paragraph = undefined;
		if ($mayHold(details, child)) continue;
		// Out past every container that may not hold it either, as far as the document itself.
		let name = componentOf(child)!;
		let at: LexicalNode = details;
		let host = at.getParentOrThrow();
		while (!($isBlockHost(host) && mayNest(name, $componentsAround(at)))) {
			at = host;
			host = host.getParentOrThrow();
		}
		(after.get(host.getKey()) ?? at).insertAfter($restate(child));
		after.set(host.getKey(), child);
	}
	if (details.getChildrenSize() === 0) details.append($createParagraphNode());
}

export function registerDetails(editor: LexicalEditor): () => void {
	return editor.registerNodeTransform(DetailsNode, $normalizeDetails);
}

function $disclosure(node: LexicalNode): Disclosure | undefined {
	return $isDetailsNode(node) ? { key: node.getKey(), summary: node.getSummary() } : undefined;
}

const NO_CARETS: ReadonlySet<NodeKey> = new Set();

/** Every disclosure the caret is inside, read from the caret up. */
function $carets(): ReadonlySet<NodeKey> {
	let selection = $getSelection();
	if (!$isRangeSelection(selection)) return NO_CARETS;
	let carets = new Set<NodeKey>();
	for (let at: LexicalNode | null = selection.anchor.getNode(); at; at = at.getParent()) {
		if ($isDetailsNode(at)) carets.add(at.getKey());
	}
	return carets.size ? carets : NO_CARETS;
}

function sameCarets(a: ReadonlySet<NodeKey>, b: ReadonlySet<NodeKey>): boolean {
	return a.size === b.size && [...a].every(key => b.has(key));
}

/** The id a disclosure's blocks carry, so its toggle can say what it controls. */
function bodyId(key: string): string {
	return `plan-details-${key}`;
}

/** A writer's summary field. A reader is shown the summary in the toggle instead. */
function Summary({ disclosure, editor }: { disclosure: Disclosure; editor: LexicalEditor }) {
	let element = useRef<HTMLSpanElement>(null);
	let composing = useRef(false);

	let setSummary = useCallback((summary: string) => {
		editor.update(() => {
			let node = $getNodeByKey(disclosure.key);
			if ($isDetailsNode(node)) node.setSummary(summary);
		});
	}, [editor, disclosure.key]);

	useLayoutEffect(() => {
		let field = element.current;
		if (!field || composing.current || document.activeElement === field) return;
		if (field.textContent !== disclosure.summary || field.childElementCount > 0) {
			field.textContent = disclosure.summary;
		}
	}, [disclosure.summary]);

	let commit = (field: HTMLElement) => setSummary(plainTitle(field, limits.MAX_DETAILS_SUMMARY));

	return (
		<span
			aria-label="Disclosure summary"
			className="plan-details-summary"
			contentEditable
			data-placeholder={UNTITLED}
			onBlur={event => {
				if (event.currentTarget.textContent !== disclosure.summary) {
					event.currentTarget.textContent = disclosure.summary;
				}
			}}
			onCompositionEnd={event => {
				composing.current = false;
				commit(event.currentTarget);
			}}
			onCompositionStart={() => {
				composing.current = true;
			}}
			onInput={event => {
				if (!composing.current) commit(event.currentTarget);
			}}
			onKeyDown={event => {
				event.stopPropagation();
				if (event.key !== "Enter" || composing.current || event.nativeEvent.isComposing) return;
				event.preventDefault();
				event.currentTarget.blur();
			}}
			onPaste={event => {
				event.preventDefault();
				setSummary(
					pastePlainTitle(
						event.currentTarget,
						event.clipboardData.getData("text/plain"),
						limits.MAX_DETAILS_SUMMARY,
					),
				);
			}}
			ref={element}
			role="textbox"
			suppressContentEditableWarning
			tabIndex={0}
		/>
	);
}

/**
 * A disclosure's one line: the chevron that opens and closes it, and its summary. A reader's whole
 * line is the button; a writer's chevron is, and the summary beside it is the field they edit.
 */
const Row = memo(function Row(
	{ disclosure, open, disabled, editor, onToggle }: {
		disclosure: Disclosure;
		open: boolean;
		disabled?: boolean;
		editor: LexicalEditor;
		onToggle: (key: string, open: boolean) => void;
	},
) {
	let label = disclosure.summary.trim() || UNTITLED;
	let toggle = (
		<button
			aria-controls={bodyId(disclosure.key)}
			aria-expanded={open}
			aria-label={disabled ? undefined : label}
			className="plan-details-toggle"
			onClick={() => onToggle(disclosure.key, open)}
			onKeyDown={event => event.stopPropagation()}
			type="button"
		>
			<ChevronIcon aria-hidden="true" className="plan-details-chevron" size={14} />
			{disabled && <span className="plan-details-summary">{label}</span>}
		</button>
	);
	return (
		<div className="plan-details-row" contentEditable={false}>
			{toggle}
			{!disabled && <Summary disclosure={disclosure} editor={editor} />}
		</div>
	);
});

export function DetailsPlugin() {
	let [editor] = useLexicalComposerContext();
	let disabled = useCellValue(readOnly$);
	let disclosures = useNodeList(editor, $disclosure);
	let keys = useMemo(() => disclosures.map(item => item.key), [disclosures]);
	let elements = useElements(editor, keys);
	let [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
	let [carets, setCarets] = useState(NO_CARETS);

	useEffect(() => registerDetails(editor), [editor]);
	useEffect(() =>
		editor.registerCommand(OPEN_DETAILS_COMMAND, key => {
			setOpened(previous => previous.has(key) ? previous : new Set(previous).add(key));
			return true;
		}, COMMAND_PRIORITY_EDITOR), [editor]);

	// The caret is the one thing a disclosure reads from outside it, so it is followed on its own.
	useEffect(() => {
		let update = () => {
			let next = editor.getEditorState().read($carets);
			setCarets(previous => sameCarets(previous, next) ? previous : next);
		};
		update();
		return editor.registerUpdateListener(update);
	}, [editor]);

	let toggle = useCallback((key: string, open: boolean) => {
		setOpened(previous => {
			let next = new Set(previous);
			if (open) next.delete(key);
			else next.add(key);
			return next;
		});
		// A caret in its blocks holds a disclosure open, so closing it takes the caret out of them.
		if (open) {
			editor.update(() => {
				if ($carets().has(key)) $setSelection(null);
			});
		}
	}, [editor]);

	// Mirrored onto the disclosure's own element; Lexical leaves attributes it does not own alone.
	useLayoutEffect(() => {
		for (let key of keys) {
			let element = elements.get(key);
			if (!element) continue;
			let state = opened.has(key) || carets.has(key) ? "open" : "closed";
			if (element.dataset.detailsState !== state) element.dataset.detailsState = state;
			let body = element.querySelector<HTMLElement>(":scope > [data-plan-body]");
			if (body && body.id !== bodyId(key)) body.id = bodyId(key);
		}
	});

	return (
		<>
			{disclosures.map(disclosure => {
				let host = elements.get(disclosure.key)
					?.querySelector<HTMLElement>(":scope > [data-plan-chrome='details']");
				if (!host) return null;
				return createPortal(
					<Row
						disabled={disabled}
						disclosure={disclosure}
						editor={editor}
						onToggle={toggle}
						open={opened.has(disclosure.key) || carets.has(disclosure.key)}
					/>,
					host,
					disclosure.key,
				);
			})}
		</>
	);
}
