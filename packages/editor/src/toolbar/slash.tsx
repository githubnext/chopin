/**
 * Block insertion, driven by typing `/`.
 *
 * Everything inserts locally and immediately, including the components that
 * carry a durable id: a ULID has enough entropy that two clients cannot mint
 * the same one, so buying uniqueness with a server round trip would only make
 * the block appear later than the keystroke that asked for it.
 */

import {
	Fragment,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { $copyBlockFormatIndent, $setBlocksType } from "@lexical/selection";
import {
	$getSelection,
	$isParagraphNode,
	$isRangeSelection,
	$isTextNode,
	COLLABORATION_TAG,
	COMMAND_PRIORITY_LOW,
	createCommand,
	HISTORIC_TAG,
	KEY_DOWN_COMMAND,
} from "lexical";
import {
	$createCalloutNode,
	$createCodeBlockNode,
	$createColumnNode,
	$createColumnsNode,
	$createDetailsNode,
	$createImageNode,
	$createMathNode,
	$createTabNode,
	$createTabsNode,
	DIFF_LANGUAGE,
	IMAGE_PROTOCOLS,
	MERMAID_LANGUAGE,
	ulid,
} from "@chopin/dialect";

import { $createTableNodeWithDimensions } from "@lexical/table";
import { $createHorizontalRuleNode } from "@lexical/react/LexicalHorizontalRuleNode";
import { $createHeadingNode, $createQuoteNode } from "@lexical/rich-text";
import { $createParagraphNode, $createTextNode, $insertNodes } from "lexical";

import {
	BulletedListIcon,
	CheckIcon,
	ChevronIcon,
	CodeIcon,
	ColumnsIcon,
	DiagramIcon,
	DiffIcon,
	FormulaIcon,
	ImageIcon,
	InfoIcon,
	InvestigationIcon,
	MagnifierIcon,
	MinusIcon,
	NumberedListIcon,
	TableIcon,
	TabsIcon,
} from "@chopin/icons";

import { $insertBlock, $leaveForBlock, $openBlock, insertList } from "./block-target";
import { $caretDetails, OPEN_DETAILS_COMMAND } from "../widgets/details";
import { askForUrl } from "./url";
import { placeSurface } from "./placement";
import { OPEN_INVESTIGATION_COMMAND, OPEN_RESEARCH_COMMAND } from "./research";
import {
	DIVIDER,
	editorSurfaceViewport,
	listenToEditorGeometry,
	nativeSelectionRect,
	ROW,
	SHELL,
} from "./surface";

import { aboveDock } from "./dock-clearance";
import { PLANNER_NAME } from "../people";
import type { ReactElement } from "react";
import type { HeadingTagType } from "@lexical/rich-text";
import type { IconProps } from "@chopin/icons";
import type { ElementNode, LexicalCommand, LexicalEditor, LexicalNode } from "lexical";
import type { DOMRectLike, SurfacePlacement } from "./placement";
import type { OpenResearch } from "./research";

const MULTI_WORD_COMMANDS = ["web search"];

type SlashCommandBase = {
	id: string;
	label: string;
	hint: string;
	icon: (props: IconProps) => ReactElement;
	group: string;
	keywords: string[];
};

export type SlashCommand =
	& SlashCommandBase
	& (
		| { kind: "insert"; run: (editor: LexicalEditor) => void }
		| { kind: "action"; run: (editor: LexicalEditor, action: OpenResearch) => boolean }
	);

/**
 * Run a block command where its block may live, in the same update so one undo removes both.
 * `component` names the dialect component it creates, for the containers that forbid one.
 */
function placed(run: (editor: LexicalEditor) => void, component?: string) {
	return (editor: LexicalEditor) =>
		editor.update(() => {
			$leaveForBlock(component);
			run(editor);
		});
}

/** Replace the current block, dropping the `/query` the user typed. */
function replace(editor: LexicalEditor, build: () => ElementNode) {
	editor.update(() => {
		let selection = $getSelection();
		if (!$isRangeSelection(selection)) return;
		$setBlocksType(selection, build);
	});
}

/** Keep the replaced block as a block inside the new container. */
function insertContainer(
	editor: LexicalEditor,
	build: () => ElementNode,
	allowed: (node: LexicalNode) => boolean = () => true,
) {
	editor.update(() => {
		let selection = $getSelection();
		if (!$isRangeSelection(selection)) return;
		if (!allowed(selection.anchor.getNode())) return;
		let body: ElementNode | undefined;

		$setBlocksType(
			selection,
			build,
			(previous, container) => {
				let paragraph = $createParagraphNode();
				$copyBlockFormatIndent(previous, paragraph);
				paragraph.append(...previous.getChildren());
				container.append(paragraph);
				body = paragraph;
			},
		);

		// An empty text child is normalised away after this update; anchor the
		// caret to its paragraph so the next character does not become a direct
		// child of the callout instead.
		if (body?.getTextContentSize() === 0) body.selectEnd();
	});
}

/** A text style's mark, drawn in an icon's place as the block menu draws it. */
function glyph(mark: string) {
	return function Glyph() {
		return (
			<span
				aria-hidden="true"
				className="inline-grid size-4 shrink-0 place-items-center text-xs leading-none font-semibold"
			>
				{mark}
			</span>
		);
	};
}

function heading(level: 1 | 2 | 3): SlashCommand {
	let tag = `h${level}` as HeadingTagType;
	return {
		id: tag,
		label: `Heading ${level}`,
		hint: level === 1
			? "Big section heading"
			: level === 2
			? "Medium section heading"
			: "Small section heading",
		icon: glyph(`H${level}`),
		group: "Basic blocks",
		keywords: ["heading", "title", tag, "#".repeat(level)],
		kind: "insert",
		run: editor => replace(editor, () => $createHeadingNode(tag)),
	};
}

/**
 * What the menu offers, as Notion's does: the basic blocks first, each of
 * which also has a Markdown shortcut (`# `, `- `, `1. `, `[] `, `> `, `---`,
 * ```), then the blocks only the menu makes.
 *
 * Order is the menu order, and the first match is preselected: ordinary blocks
 * come first and Research stays last, so a bare `/` then Enter never starts a
 * durable job. It becomes the first match only once the query narrows to it.
 */
const COMMANDS: SlashCommand[] = [
	{
		id: "text",
		label: "Text",
		hint: "Plain writing",
		icon: glyph("Aa"),
		group: "Basic blocks",
		keywords: ["text", "paragraph", "plain"],
		kind: "insert",
		run: editor => replace(editor, $createParagraphNode),
	},
	heading(1),
	heading(2),
	heading(3),
	{
		id: "bullet",
		label: "Bulleted list",
		hint: "A simple list",
		icon: BulletedListIcon,
		group: "Basic blocks",
		keywords: ["bullet", "list", "unordered", "-"],
		kind: "insert",
		run: placed(editor => insertList(editor, "bullet")),
	},
	{
		id: "number",
		label: "Numbered list",
		hint: "A list in order",
		icon: NumberedListIcon,
		group: "Basic blocks",
		keywords: ["number", "list", "ordered", "1."],
		kind: "insert",
		run: placed(editor => insertList(editor, "number")),
	},
	{
		id: "tasks",
		label: "Task list",
		hint: "Items to check off",
		icon: CheckIcon,
		group: "Basic blocks",
		keywords: ["task", "todo", "checklist", "checkbox"],
		kind: "insert",
		run: placed(editor => insertList(editor, "check")),
	},
	{
		id: "quote",
		label: "Quote",
		hint: "Set a passage apart",
		icon: glyph("\u201c"),
		group: "Basic blocks",
		keywords: ["quote", "blockquote", ">"],
		kind: "insert",
		run: editor => replace(editor, $createQuoteNode),
	},
	{
		id: "divider",
		label: "Divider",
		hint: "A line between sections",
		icon: MinusIcon,
		group: "Basic blocks",
		keywords: ["divider", "rule", "separator", "line", "---"],
		kind: "insert",
		run: placed(editor =>
			editor.update(() => {
				let selection = $getSelection();
				let block = $isRangeSelection(selection)
					? selection.anchor.getNode().getTopLevelElement()
					: null;
				let rule = $createHorizontalRuleNode();
				// The line the menu was opened on, emptied of its `/query`, becomes the line after.
				if ($isParagraphNode(block) && block.getTextContentSize() === 0) {
					block.insertBefore(rule);
					block.selectStart();
				} else $insertBlock(rule);
			})
		),
	},
	{
		id: "callout",
		label: "Callout",
		hint: "Highlight a note or warning",
		icon: InfoIcon,
		group: "Blocks",
		keywords: ["note", "warning", "aside", "admonition"],
		kind: "insert",
		run: placed(editor => insertContainer(editor, () => $createCalloutNode(ulid())), "Callout"),
	},
	{
		id: "details",
		label: "Disclosure",
		hint: "A summary line over blocks a reader opens",
		icon: ChevronIcon,
		group: "Blocks",
		keywords: ["details", "toggle", "collapse", "fold", "summary", "expand"],
		kind: "insert",
		run: placed(editor => {
			insertContainer(editor, () => $createDetailsNode());
			// Open for the person who made it, even once the caret leaves.
			let made = $caretDetails()?.getKey();
			if (made) editor.dispatchCommand(OPEN_DETAILS_COMMAND, made);
		}, "Details"),
	},
	{
		id: "table",
		label: "Table",
		hint: "Rows and columns",
		icon: TableIcon,
		group: "Blocks",
		keywords: ["table", "grid", "row", "column", "spreadsheet"],
		kind: "insert",
		run: placed(editor =>
			editor.update(() => {
				/*
				 * Row headers only.
				 *
				 * `includeHeaders: true` would mark the first cell of every row
				 * as a header too, which renders as a bold shaded column — and
				 * GFM has no way to write one, so the table would claim
				 * something on screen that the saved source does not say.
				 */
				$insertBlock($createTableNodeWithDimensions(3, 3, { rows: true, columns: false }));
			})
		),
	},
	{
		id: "columns",
		label: "Columns",
		hint: "Two editable regions side by side",
		icon: ColumnsIcon,
		group: "Blocks",
		keywords: ["column", "layout", "side by side", "compare"],
		kind: "insert",
		run: placed(editor =>
			editor.update(() => {
				let selection = $getSelection();
				let topLevel = $isRangeSelection(selection)
					? selection.anchor.getNode().getTopLevelElement()
					: null;
				let columns = $createColumnsNode(ulid());
				let first = $createColumnNode(ulid());
				let second = $createColumnNode(ulid());
				first.append($createParagraphNode());
				second.append($createParagraphNode());
				columns.append(first, second);
				if (topLevel && !$isParagraphNode(topLevel)) topLevel.insertAfter(columns);
				else $insertNodes([columns]);
				first.getFirstChild()?.selectStart();
			}), "Columns"),
	},
	{
		id: "code",
		label: "Code block",
		hint: "Syntax-coloured code",
		icon: CodeIcon,
		group: "Blocks",
		keywords: ["code", "snippet", "fence"],
		kind: "insert",
		run: placed(editor => replace(editor, () => $createCodeBlockNode(""))),
	},
	{
		id: "image",
		label: "Image",
		hint: "Insert from a URL",
		icon: ImageIcon,
		group: "Blocks",
		keywords: ["image", "picture", "figure", "screenshot"],
		kind: "insert",
		run: editor => {
			let src = askForUrl("Image URL", { protocols: IMAGE_PROTOCOLS, relative: false });
			if (!src) return;
			editor.update(() => {
				$insertNodes([$createImageNode(src, "")]);
			});
		},
	},
	{
		id: "mermaid",
		label: "Diagram",
		hint: "Flowchart from Mermaid text",
		icon: DiagramIcon,
		group: "Blocks",
		keywords: ["mermaid", "diagram", "flowchart", "graph"],
		kind: "insert",
		run: placed(editor => replace(editor, () => $createCodeBlockNode(MERMAID_LANGUAGE))),
	},
	{
		id: "math",
		label: "Formula",
		hint: "LaTeX equation",
		icon: FormulaIcon,
		group: "Blocks",
		keywords: ["math", "latex", "katex", "equation"],
		kind: "insert",
		run: placed(editor => replace(editor, () => $createMathNode(false))),
	},
	{
		id: "tabs",
		label: "Tabs",
		hint: "Switch between panels",
		icon: TabsIcon,
		group: "Blocks",
		keywords: ["tab", "switch", "panel"],
		kind: "insert",
		run: placed(editor =>
			editor.update(() => {
				let tabs = $createTabsNode();
				tabs.setId(ulid());
				for (let label of ["One", "Two"]) {
					let tab = $createTabNode();
					tab.setId(ulid());
					tab.setLabel(label);
					tab.append($createParagraphNode().append($createTextNode("")));
					tabs.append(tab);
				}
				$insertBlock(tabs);
			}), "Tabs"),
	},
	{
		id: "diff",
		label: "Diff",
		hint: "Added and removed lines",
		icon: DiffIcon,
		group: "Blocks",
		keywords: ["diff", "patch", "change"],
		kind: "insert",
		run: placed(editor => replace(editor, () => $createCodeBlockNode(DIFF_LANGUAGE))),
	},
	{
		id: "research",
		label: "Research",
		hint: `Ask ${PLANNER_NAME} to research the web`,
		icon: MagnifierIcon,
		group: "Research",
		keywords: ["research", "web search"],
		kind: "action",
		run: (editor, action) => editor.dispatchCommand(OPEN_RESEARCH_COMMAND, action),
	},
	{
		id: "investigate",
		label: "Investigate",
		hint: "Have a machine try it in code",
		icon: InvestigationIcon,
		group: "Research",
		keywords: ["investigate", "investigation", "experiment", "spike"],
		kind: "action",
		run: (editor, action) => editor.dispatchCommand(OPEN_INVESTIGATION_COMMAND, action),
	},
];

function match(command: SlashCommand, query: string): boolean {
	if (!query) return true;
	let needle = query.toLowerCase();
	return command.label.toLowerCase().includes(needle)
		|| command.keywords.some(word => word.includes(needle));
}

export function availableCommands(query: string): SlashCommand[] {
	return COMMANDS.filter(command => match(command, query));
}

/**
 * What the caret is asking to insert, if anything.
 *
 * The slash has to start a word — beginning the block, or following a space.
 * A plan is full of paths, URLs and dates, and a rule that only looked for the
 * last slash in the line would put a menu over `src/index.ts`, `https://x.com`
 * and `24/7`. Only text behind the caret counts, so editing earlier in a line
 * that happens to contain a slash stays quiet too.
 *
 * Returns the query typed after the slash, or undefined for no trigger. An
 * empty string is a bare `/`, which opens the full list.
 */
export function trigger(text: string, offset: number): string | undefined {
	let before = text.slice(0, offset);
	let slash = before.lastIndexOf("/");
	if (slash < 0) return undefined;

	let preceding = slash > 0 ? before[slash - 1] : undefined;
	if (preceding !== undefined && !/\s/.test(preceding)) return undefined;

	let query = before.slice(slash + 1);
	// Spaces continue only a known multi-word command. Ordinary prose still
	// closes immediately, rather than leaving a menu over the sentence.
	if (
		/\s/.test(query)
		&& !MULTI_WORD_COMMANDS.some(command => command.startsWith(query.toLowerCase()))
	) return undefined;

	return query;
}

/** Remove the active slash trigger inside the Lexical transaction handling its command. */
export function $consumeSlashTrigger(): boolean {
	let selection = $getSelection();
	if (!$isRangeSelection(selection)) return false;
	let node = selection.anchor.getNode();
	if (!$isTextNode(node)) return false;
	let offset = selection.anchor.offset;
	let text = node.getTextContent();
	let typed = trigger(text, offset);
	if (typed === undefined) return false;
	let start = offset - typed.length - 1;
	node.setTextContent(text.slice(0, start) + text.slice(offset));
	node.select(start, start);
	return true;
}

export type Decision = "open" | "close" | "ignore";

/**
 * Whether an editor update should show, hide or be ignored by the menu.
 *
 * Opening is caused, not derived. Lexical commits an update for every change
 * including a bare caret move, and an agent turn writing `/workspace/project`
 * lands text and recovers the local selection into it — so a menu that simply
 * asked "does the caret sit after a slash?" would open over content nobody
 * typed. Only a keystroke arms it.
 *
 * Closing stays unconditional: a peer deleting the slash this menu is attached
 * to should dismiss it, whoever caused the change.
 */
export function decide(
	{ typed, open, armed, remote, composing }: {
		/** Query behind the caret, from `trigger`. */
		typed: string | undefined;
		open: boolean;
		/** The local user pressed `/`. */
		armed: boolean;
		/** Applied from collaboration or history rather than this client. */
		remote: boolean;
		composing: boolean;
	},
): Decision {
	// Intermediate IME text is not a decision the author has made yet.
	if (composing) return "ignore";
	if (typed === undefined) return "close";
	if (open) return "open";
	if (remote || !armed) return "ignore";
	return "open";
}

export type SlashMenuProps = {
	actions?: ReadonlySet<string>;
	disabled?: boolean;
};

const NO_ACTIONS = new Set<string>();

/**
 * Type a `/` at the caret and open the menu for it, for a control that stands in for the key:
 * a phone's docked toolbar, where a software keyboard may not report the key at all.
 */
export const OPEN_SLASH_MENU_COMMAND: LexicalCommand<void> = createCommand("OPEN_SLASH_MENU");

export function SlashMenu({ actions = NO_ACTIONS, disabled }: SlashMenuProps) {
	let [editor] = useLexicalComposerContext();
	let [query, setQuery] = useState<string>();
	let [anchor, setAnchor] = useState<DOMRectLike>();
	let [position, setPosition] = useState<SurfacePlacement>();
	let [index, setIndex] = useState(0);
	let surface = useRef<HTMLDivElement>(null);
	let open = query !== undefined && !disabled;

	let matches = useMemo(
		() =>
			availableCommands(query ?? "").filter(command =>
				command.kind === "insert" || actions.has(command.id)
			),
		[actions, query],
	);
	// Groups now place dividers while options remain direct listbox children.
	let grouped = useMemo(() => {
		let out = new Map<string, SlashCommand[]>();
		for (let command of matches) {
			out.set(command.group, [...(out.get(command.group) ?? []), command]);
		}
		return [...out];
	}, [matches]);

	/**
	 * Set when the local user presses `/`.
	 *
	 * A ref rather than state: it gates the very update that follows the
	 * keystroke, which is committed long before a re-render would land.
	 */
	let armed = useRef(false);
	let currentQuery = useRef<string | undefined>(undefined);

	/** Read inside the update listener, which must not re-register per keystroke. */
	let showing = useRef(false);
	showing.current = open;

	let close = useCallback(() => {
		// Dismissing has to disarm, or the next update would re-derive the same
		// trigger and reopen what the user just closed.
		armed.current = false;
		currentQuery.current = undefined;
		setQuery(undefined);
		setAnchor(undefined);
		setPosition(undefined);
		setIndex(0);
	}, []);

	/**
	 * Remove the typed `/query` before acting on it.
	 *
	 * Only that span: anything the user had already written after the caret
	 * belongs to them, and truncating the line to the slash would eat it.
	 */
	let consume = useCallback((): boolean => {
		let consumed = false;
		editor.update(() => consumed = $consumeSlashTrigger(), { discrete: true });
		return consumed;
	}, [editor]);

	let choose = useCallback((command: SlashCommand) => {
		if (command.kind === "action") {
			if (anchor && command.run(editor, { anchor, consume: $consumeSlashTrigger })) close();
			return;
		}
		consume();
		close();
		command.run(editor);
	}, [anchor, consume, close, editor]);

	// Arming is what separates a slash the author typed from one that arrived
	// with someone else's edit. Registered whether or not the menu is showing,
	// because it is the thing that decides whether it should.
	useEffect(() => {
		return editor.registerCommand(
			KEY_DOWN_COMMAND,
			(event: KeyboardEvent) => {
				if (event.key === "/") armed.current = true;
				return false;
			},
			COMMAND_PRIORITY_LOW,
		);
	}, [editor]);

	useEffect(() => {
		if (disabled) return;
		return editor.registerCommand(
			OPEN_SLASH_MENU_COMMAND,
			() => {
				armed.current = true;
				editor.update(() => {
					$openBlock();
					let next = $getSelection();
					if ($isRangeSelection(next)) next.insertText("/");
				});
				return true;
			},
			COMMAND_PRIORITY_LOW,
		);
	}, [editor, disabled]);

	// Track what follows the `/` so the list can filter as the user types.
	useEffect(() => {
		// Clears any query left behind by the lock, which would otherwise spring
		// the menu open the moment an agent turn ends.
		if (disabled) {
			close();
			return;
		}
		return editor.registerUpdateListener(({ tags }) => {
			editor.getEditorState().read(() => {
				let selection = $getSelection();
				if (!$isRangeSelection(selection) || !selection.isCollapsed()) return close();

				let typed = trigger(
					selection.anchor.getNode().getTextContent(),
					selection.anchor.offset,
				);

				let decision = decide({
					typed,
					open: showing.current,
					armed: armed.current,
					remote: tags.has(COLLABORATION_TAG) || tags.has(HISTORIC_TAG),
					composing: editor.isComposing(),
				});
				if (decision === "ignore") return;
				if (decision === "close") return close();

				let rect = nativeSelectionRect();
				if (!rect) return close();

				if (typed !== currentQuery.current) setIndex(0);
				currentQuery.current = typed;
				setQuery(typed);
				setAnchor(rect);
			});
		});
	}, [editor, close, disabled]);

	let place = useCallback(() => {
		let element = surface.current;
		if (!element || !anchor) return;
		let liveAnchor = nativeSelectionRect();
		if (!liveAnchor) {
			setPosition(undefined);
			return;
		}
		let viewport = aboveDock(editorSurfaceViewport(editor));
		element.style.maxWidth = `${Math.max(0, viewport.width - 16)}px`;
		let next = placeSurface(
			liveAnchor,
			{ width: element.offsetWidth, height: element.scrollHeight },
			viewport,
		);
		setPosition(current =>
			current?.left === next.left && current.top === next.top
				&& current.maxHeight === next.maxHeight
				? current
				: next
		);
	}, [anchor]);
	useLayoutEffect(() => {
		if (open) place();
	}, [open, grouped, place]);

	useEffect(() => {
		if (!open) return;
		return listenToEditorGeometry(editor, place);
	}, [editor, open, place]);

	let selected = useRef(matches[0]);
	selected.current = matches[index];

	useEffect(() => {
		if (!open) return;
		return editor.registerCommand(
			KEY_DOWN_COMMAND,
			(event: KeyboardEvent) => {
				if (event.key === "Escape") {
					close();
				} else if (event.key === "ArrowDown") {
					setIndex(value => (value + 1) % Math.max(matches.length, 1));
				} else if (event.key === "ArrowUp") {
					setIndex(value => (value - 1 + matches.length) % Math.max(matches.length, 1));
				} else if (event.key === "Enter" || event.key === "Tab") {
					let command = selected.current;
					if (!command) return false;
					choose(command);
				} else {
					return false;
				}
				event.preventDefault();
				return true;
			},
			COMMAND_PRIORITY_LOW,
		);
	}, [editor, open, matches.length, close, choose]);

	if (!open || !anchor || matches.length === 0) return null;

	let flat = matches;

	return (
		<div
			ref={surface}
			role="listbox"
			aria-label="Insert block"
			data-focus-boundary=""
			contentEditable={false}
			className={`${SHELL} max-h-72 w-auto min-[480px]:w-96 max-w-[calc(100vw-2rem)] overflow-y-auto`}
			style={position
				? { top: position.top, left: position.left, maxHeight: position.maxHeight }
				: { top: anchor.bottom + 8, left: anchor.left, visibility: "hidden" }}
			onMouseDown={event => event.preventDefault()}
		>
			{grouped.map(([group, commands], place) => (
				<Fragment key={group}>
					{place > 0 && <div aria-hidden="true" className={DIVIDER} />}
					{commands.map(command => {
						let position = flat.indexOf(command);
						return (
							<button
								key={command.id}
								type="button"
								role="option"
								aria-label={command.label}
								aria-description={command.hint}
								aria-selected={position === index}
								data-press="wide"
								onMouseEnter={() => setIndex(position)}
								onClick={() => choose(command)}
								className={`${ROW} ${
									position === index
										? "bg-selected text-text-primary"
										: "text-text-secondary"
								}`}
							>
								<command.icon size={16} className="shrink-0" />
								<span className="ml-2 w-28 shrink-0">{command.label}</span>
								<span
									aria-hidden="true"
									className="min-w-0 truncate text-xs text-text-tertiary max-[479px]:hidden"
								>
									{command.hint}
								</span>
							</button>
						);
					})}
				</Fragment>
			))}
		</div>
	);
}
