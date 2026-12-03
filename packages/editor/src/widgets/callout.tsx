/**
 * Callout headings and type picker.
 *
 * Type and title are node attributes rather than content, so they render as
 * chrome. The title still edits like document text; the type picker stays
 * behind its icon until asked for. Changing either is a local Yjs update —
 * callouts already carry an id, so nothing here needs the server.
 */

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
	CheckIcon,
	InfoIcon,
	LightbulbIcon,
	SirenIcon,
	SparkleIcon,
	WarningIcon,
} from "@chopin/icons";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { readOnly$ } from "@mdxeditor/editor";
import { useCellValue } from "@mdxeditor/gurx";
import * as Select from "@radix-ui/react-select";
import {
	$getNodeByKey,
	$getSelection,
	$getState,
	$isRangeSelection,
	setDOMUnmanaged,
} from "lexical";
import { $isCalloutNode, CALLOUT_TYPES, calloutFoldState, limits } from "@chopin/dialect";

import { useElements, useNodeList } from "../node-list";
import { foldOf } from "./callout-fold";
import { registerCalloutNormalization } from "./callout-shape";

import type { CalloutType } from "@chopin/dialect";
import type { IconSize } from "@chopin/icons";
import type { LexicalEditor, LexicalNode, NodeKey } from "lexical";

type Callout = {
	key: string;
	type: CalloutType;
	title: string;
	fold: number;
	blocks: number;
};

const LABELS: Record<CalloutType, string> = {
	note: "Note",
	tip: "Tip",
	important: "Important",
	warning: "Warning",
	danger: "Danger",
};

function TypeIcon({ type, size = 14 }: { type: CalloutType; size?: IconSize }) {
	let props = { "aria-hidden": true, size } as const;
	switch (type) {
		case "note":
			return <InfoIcon {...props} />;
		case "tip":
			return <LightbulbIcon {...props} />;
		case "important":
			return <SparkleIcon {...props} />;
		case "warning":
			return <WarningIcon {...props} />;
		case "danger":
			return <SirenIcon {...props} />;
	}
}

function $callout(node: LexicalNode): Callout | undefined {
	if (!$isCalloutNode(node)) return undefined;
	return {
		key: node.getKey(),
		type: node.getCalloutType(),
		title: node.getTitle(),
		fold: $getState(node, calloutFoldState),
		blocks: node.getChildrenSize(),
	};
}

const NO_CARETS: ReadonlyMap<NodeKey, number> = new Map();

/**
 * For each folding callout the caret is in, the index of the body block holding it. Read from the
 * caret up, so it costs the depth of the caret, not the length of the document.
 */
function $carets(): ReadonlyMap<NodeKey, number> {
	let selection = $getSelection();
	if (!$isRangeSelection(selection)) return NO_CARETS;
	let carets = new Map<NodeKey, number>();
	for (let at: LexicalNode = selection.anchor.getNode(), parent = at.getParent(); parent;) {
		if ($isCalloutNode(parent) && $getState(parent, calloutFoldState)) {
			carets.set(parent.getKey(), at.getIndexWithinParent());
		}
		at = parent;
		parent = at.getParent();
	}
	return carets.size ? carets : NO_CARETS;
}

function sameCarets(a: ReadonlyMap<NodeKey, number>, b: ReadonlyMap<NodeKey, number>): boolean {
	return a.size === b.size && [...a].every(([key, index]) => b.get(key) === index);
}

type TitleSelection = { anchor: number; focus: number };

function titleSelection(element: HTMLElement): TitleSelection | undefined {
	let selection = window.getSelection();
	if (!selection?.anchorNode || !selection.focusNode) return;
	if (!element.contains(selection.anchorNode) || !element.contains(selection.focusNode)) return;

	let offset = (node: Node, at: number) => {
		let range = document.createRange();
		range.selectNodeContents(element);
		range.setEnd(node, at);
		return range.toString().length;
	};
	return {
		anchor: offset(selection.anchorNode, selection.anchorOffset),
		focus: offset(selection.focusNode, selection.focusOffset),
	};
}

function restoreTitleSelection(element: HTMLElement, saved?: TitleSelection) {
	if (!saved) return;
	let text = element.firstChild ?? element.appendChild(document.createTextNode(""));
	let length = text.textContent?.length ?? 0;
	window.getSelection()?.setBaseAndExtent(
		text,
		Math.min(saved.anchor, length),
		text,
		Math.min(saved.focus, length),
	);
}

function plainTitle(element: HTMLElement): string {
	let raw = element.textContent ?? "";
	let title = raw.replace(/[\r\n]+/g, " ").slice(0, limits.MAX_CALLOUT_TITLE);
	if (raw === title && element.childElementCount === 0) return title;

	let selection = titleSelection(element);
	element.textContent = title;
	restoreTitleSelection(element, selection);
	return title;
}

function pastePlainTitle(element: HTMLElement, value: string): string {
	let selection = window.getSelection();
	let range = selection?.rangeCount ? selection.getRangeAt(0) : undefined;
	if (!selection || !range || !element.contains(range.commonAncestorContainer)) {
		element.append(value.replace(/[\r\n]+/g, " "));
		return plainTitle(element);
	}

	let plain = value.replace(/[\r\n]+/g, " ");

	range.deleteContents();
	let pasted = document.createTextNode(plain);
	range.insertNode(pasted);
	range.setStart(pasted, plain.length);
	range.collapse(true);
	selection.removeAllRanges();
	selection.addRange(range);
	return plainTitle(element);
}

function CalloutTitle(
	{ callout, editor, disabled, elementRef }: {
		callout: Callout;
		editor: LexicalEditor;
		disabled?: boolean;
		elementRef: React.RefObject<HTMLSpanElement | null>;
	},
) {
	let composing = useRef(false);
	let disabledRef = useRef(disabled);
	disabledRef.current = disabled;

	let setTitle = useCallback((title: string) => {
		if (disabledRef.current) return;
		editor.update(() => {
			let node = $getNodeByKey(callout.key);
			if ($isCalloutNode(node)) node.setTitle(title);
		});
	}, [editor, callout.key]);

	let sync = useCallback(() => {
		let element = elementRef.current;
		if (!element) return;
		if (disabled) composing.current = false;
		if (composing.current) return;
		if (!disabled && document.activeElement === element) return;
		if (element.textContent !== callout.title || element.childElementCount > 0) {
			element.textContent = callout.title;
		}
	}, [callout.title, disabled, elementRef]);

	useLayoutEffect(sync, [sync]);

	let commit = (element: HTMLElement) => setTitle(plainTitle(element));

	return (
		<span
			aria-label="Callout title"
			className="plan-callout-title"
			contentEditable={!disabled}
			data-placeholder={LABELS[callout.type]}
			onBlur={sync}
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
				if (event.key !== "Enter" || composing.current || event.nativeEvent.isComposing) return;
				event.preventDefault();
				event.currentTarget.blur();
			}}
			onPaste={event => {
				event.preventDefault();
				// A paste can reach a locked title, which takes nothing: not even into what it shows.
				if (disabledRef.current) return;
				setTitle(pastePlainTitle(event.currentTarget, event.clipboardData.getData("text/plain")));
			}}
			ref={elementRef}
			role={disabled ? undefined : "textbox"}
			suppressContentEditableWarning
			tabIndex={disabled ? undefined : 0}
		/>
	);
}

/**
 * A callout's type picker and title. Rendered again only when its callout's value changes (the
 * same object while it says the same thing, `node-list.ts`) or the document locks or unlocks: the
 * picker is a whole Radix Select, whose list renders even while it is closed.
 */
const Heading = memo(function Heading(
	{ callout, editor, disabled }: {
		callout: Callout;
		editor: LexicalEditor;
		disabled?: boolean;
	},
) {
	let [choosing, setChoosing] = useState(false);
	// Becoming disabled should close the picker immediately, not one render
	// later — adjust it here rather than in an effect that runs after commit.
	let [previousDisabled, setPreviousDisabled] = useState(disabled);
	if (disabled !== previousDisabled) {
		setPreviousDisabled(disabled);
		if (disabled) setChoosing(false);
	}
	let title = useRef<HTMLSpanElement>(null);
	let disabledRef = useRef(disabled);
	disabledRef.current = disabled;

	let setType = useCallback((type: CalloutType) => {
		if (disabledRef.current) return;
		editor.update(() => {
			let node = $getNodeByKey(callout.key);
			if ($isCalloutNode(node)) node.setCalloutType(type);
		});
	}, [editor, callout.key]);

	let choose = (value: string) => {
		if (disabledRef.current) return;
		let type = CALLOUT_TYPES.find(candidate => candidate === value);
		if (type) setType(type);
	};

	return (
		<div contentEditable={false} className="plan-callout-heading">
			<Select.Root
				disabled={disabled}
				onOpenChange={open => setChoosing(disabledRef.current ? false : open)}
				onValueChange={choose}
				open={choosing && !disabled}
				value={callout.type}
			>
				<Select.Trigger
					aria-label={`Change callout type: ${LABELS[callout.type]}`}
					className="plan-callout-type"
					data-callout-type={callout.type}
					title={`${LABELS[callout.type]} — change callout type`}
				>
					<TypeIcon type={callout.type} />
				</Select.Trigger>

				<Select.Portal>
					<Select.Content
						aria-label="Callout type"
						className="plan-callout-menu"
						onKeyDown={event => {
							if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;

							let options = [
								...event.currentTarget.querySelectorAll<HTMLElement>(
									"[role='option']:not([data-disabled])",
								),
							];
							let current = options.indexOf(event.target as HTMLElement);
							let next = current < 0
								? options[event.key === "ArrowDown" ? 0 : options.length - 1]
								: options[current + (event.key === "ArrowDown" ? 1 : -1)];
							// Radix queues this focus change. A rapid Enter would otherwise
							// select the option that was focused before the arrow key.
							next?.focus();
							event.preventDefault();
						}}
						position="popper"
						sideOffset={4}
					>
						<Select.Viewport data-focus-boundary="">
							{CALLOUT_TYPES.map(type => (
								<Select.Item
									className="plan-callout-option"
									data-callout-type={type}
									key={type}
									value={type}
								>
									<TypeIcon type={type} size={16} />
									<Select.ItemText>{LABELS[type]}</Select.ItemText>
									<Select.ItemIndicator asChild>
										<CheckIcon aria-hidden="true" size={16} />
									</Select.ItemIndicator>
								</Select.Item>
							))}
						</Select.Viewport>
					</Select.Content>
				</Select.Portal>
			</Select.Root>

			<CalloutTitle callout={callout} disabled={disabled} editor={editor} elementRef={title} />
		</div>
	);
});

/**
 * Where a folded callout's disclosure renders: after the body, outside the slot Lexical
 * reconciles, and marked unmanaged so its mutation observer leaves it in place.
 */
function disclosureHost(editor: LexicalEditor, key: string): HTMLElement | null {
	let element = editor.getElementByKey(key);
	if (!element) return null;
	let host = element.querySelector<HTMLElement>(":scope > [data-plan-chrome='callout-fold']");
	if (host) return host;
	host = document.createElement("div");
	host.dataset.planChrome = "callout-fold";
	setDOMUnmanaged(host);
	element.append(host);
	return host;
}

/** The id a folded callout carries, so its disclosure can say what it controls. */
function foldTarget(key: string): string {
	return `plan-callout-${key}`;
}

/** Opens or closes the blocks a callout folds; a reader's own view, never the document. */
function FoldToggle(
	{ controls, open, onToggle }: { controls: string; open: boolean; onToggle: () => void },
) {
	return (
		<div contentEditable={false} className="plan-callout-fold">
			<button
				aria-controls={controls}
				aria-expanded={open}
				className="plan-research-more"
				onClick={onToggle}
				type="button"
			>
				{open ? "Show less" : "Show more"}
			</button>
		</div>
	);
}

export function CalloutPlugin() {
	let [editor] = useLexicalComposerContext();
	let disabled = useCellValue(readOnly$);
	let callouts = useNodeList(editor, $callout);
	let elements = useElements(
		editor,
		useMemo(() => callouts.map(callout => callout.key), [callouts]),
	);
	let [carets, setCarets] = useState(NO_CARETS);
	let [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
	let folds = new Map(callouts.map(callout => [
		callout.key,
		foldOf({ ...callout, opened: opened.has(callout.key), caret: carets.get(callout.key) }),
	]));

	// Mirrored onto the callout's own element; Lexical leaves attributes it does not own alone.
	useLayoutEffect(() => {
		for (let callout of callouts) {
			let element = elements.get(callout.key);
			if (!element) continue;
			let fold = folds.get(callout.key) ?? "none";
			let lead = fold === "none" ? undefined : String(callout.fold);
			if (element.dataset.foldState !== (fold === "none" ? undefined : fold)) {
				if (fold === "none") delete element.dataset.foldState;
				else element.dataset.foldState = fold;
			}
			if (element.dataset.foldLead !== lead) {
				if (lead) element.dataset.foldLead = lead;
				else delete element.dataset.foldLead;
			}
			let id = fold === "none" ? undefined : foldTarget(callout.key);
			if (id && element.id !== id) element.id = id;
			else if (!id && element.id === foldTarget(callout.key)) element.removeAttribute("id");
		}
	});

	// Disclosure hosts are DOM the editor does not own, so they are made and removed here, after
	// render, never during it; a callout that stops folding leaves no empty host behind.
	let [foldHosts, setFoldHosts] = useState<ReadonlyMap<string, HTMLElement>>(() => new Map());
	useLayoutEffect(() => {
		let next = new Map<string, HTMLElement>();
		for (let callout of callouts) {
			let element = editor.getElementByKey(callout.key);
			if ((folds.get(callout.key) ?? "none") === "none") {
				element?.querySelector(":scope > [data-plan-chrome='callout-fold']")?.remove();
				continue;
			}
			let host = disclosureHost(editor, callout.key);
			if (host) next.set(callout.key, host);
		}
		setFoldHosts(current =>
			current.size === next.size && [...next].every(([key, host]) => current.get(key) === host)
				? current
				: next
		);
	});

	let toggle = (key: string) =>
		setOpened(previous => {
			let next = new Set(previous);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			return next;
		});

	useEffect(() => registerCalloutNormalization(editor), [editor]);

	// The caret is the one thing a fold reads from outside its callout, so it is followed on its own.
	useEffect(() => {
		let update = () => {
			let next = editor.getEditorState().read($carets);
			setCarets(previous => sameCarets(previous, next) ? previous : next);
		};
		update();
		return editor.registerUpdateListener(update);
	}, [editor]);

	return (
		<>
			{callouts.map(callout => {
				let host = elements.get(callout.key)
					?.querySelector<HTMLElement>("[data-plan-chrome='callout']");
				if (!host) return null;
				let fold = folds.get(callout.key);
				let foldHost = fold === "none" ? undefined : foldHosts.get(callout.key);
				return [
					createPortal(
						<Heading callout={callout} editor={editor} disabled={disabled} />,
						host,
						callout.key,
					),
					foldHost && createPortal(
						<FoldToggle
							controls={foldTarget(callout.key)}
							open={fold === "open"}
							onToggle={() => toggle(callout.key)}
						/>,
						foldHost,
						`${callout.key}-fold`,
					),
				];
			})}
		</>
	);
}
