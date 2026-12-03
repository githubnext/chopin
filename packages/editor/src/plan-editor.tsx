/**
 * The collaborative plan editor.
 *
 * Content is owned by the shared document, not by props: `markdown` is empty
 * and `editorState` null because the server supplies the initial state over
 * the provider. Passing source here would race the CRDT and duplicate it.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { markdownShortcutPlugin, MDXEditor } from "@mdxeditor/editor";
import {
	$getNearestNodeFromDOMNode,
	$getRoot,
	$isElementNode,
	$isParagraphNode,
	$isTextNode,
	BLUR_COMMAND,
} from "lexical";

// Structural editor CSS, then our retheme over the top.
import "@mdxeditor/editor/style.css";
import "@chopin/diagrams/styles.css";
import "./styles.css";
import "./feedback.css";
import { plugins as dialectPlugins } from "@chopin/dialect";

import { BlankBehindDecisions } from "./blank-behind-decisions";
import { ChangeStore } from "./changes";
import { PlanChanges } from "./changes-chip";
import { collaborationPlugin } from "./collaboration";
import { useConnectionNotice } from "./connection-notice";
import { $isDocumentTitle } from "./document-title";
import { PLAN_LEXICAL_THEME } from "./plan-theme";
import { ResearchDraftStore } from "./research-draft";
import { register } from "./widgets";
import { widgetsPlugin } from "./widgets-plugin";
import { PLANNER_NAME } from "./people";

import type { ReactNode } from "react";
import type { CardMetaStore } from "./card-meta";
import type { MotionDisclosureContract } from "./disclosure-motion";
import type { Binding } from "@lexical/yjs";
import type { MDXEditorMethods } from "@mdxeditor/editor";
import type { Plan } from "@chopin/protocol";
import type { PlanProvider } from "./provider";
import type { QuestionnaireStore } from "./questionnaires";
import type { ThreadStore } from "./threads";
import type { Connection, Transport } from "./transport";
import type { EditMode } from "./edit-mode";
import type { LexicalEditor } from "lexical";
import type {
	CommentPresentation,
	ExploreResources,
	QuestionStepMotion,
	ResearchStore,
} from "./widget-options";
import type { Refusal } from "./history";
import type { ResearchLauncher } from "./research-launcher";

/**
 * Lexical paints remote cursors with inline styles unless the theme names a
 * class for them, and inline styles cannot be restyled from a stylesheet. The
 * classes are how the cursors become ours rather than the library's.
 *
 * The table entries are the same arrangement one step worse: `@lexical/table`
 * paints a selected cell by adding `theme.tableCellSelected` and nothing else,
 * so a theme that does not name one — MDXEditor's does not name any table class
 * at all — draws a cell selection that is completely invisible. Dragging across
 * cells then appears to do nothing while a `TableSelection` is very much live.
 */
// Decorator nodes render through whatever the UI registered, so this has to
// happen before an editor mounts.
register();

function resume(provider: PlanProvider): void {
	void provider.resume().catch(err => {
		provider.fail(err instanceof Error ? err.message : "the plan could not be opened");
	});
}

export type PlanEditorProps = {
	experiments?: import("./widget-options").ExperimentResources;
	/** Local investigations, offered from the slash menu when present. */
	investigations?: import("./widget-options").InvestigationResources;
	wire: Transport | undefined;
	connection?: Connection;
	/** How comment threads are presented by the surrounding workspace. */
	commentPresentation?: CommentPresentation;
	/** App-owned input policy for interactions that should settle without motion. */
	motionImmediately?: () => boolean;
	disclosureMotion?: MotionDisclosureContract;
	/** Host presentation for moving between bounded questionnaire steps. */
	questionMotion?: QuestionStepMotion;
	/** Identity for this client's remote cursor. */
	user: { name: string; color: string };
	/** Read-only while an agent turn may be rewriting the plan. */
	busy?: boolean;
	/** Read-only because this participant may view but not edit. */
	readOnly?: boolean;
	/**
	 * This client's own reading or editing mode on a phone. Reading locks the text like
	 * `readOnly` but keeps selection and commenting; a permission lock still wins.
	 */
	editMode?: EditMode;
	/** Host element for the docked formatting toolbar while editing on a phone. */
	formatDock?: HTMLElement | null;
	/** Told while the docked formatting's panel holds the keyboard's place; keep the dock up. */
	onFormatPanel?: (open: boolean) => void;
	/**
	 * Where the plan's questionnaires are published.
	 *
	 * Owned by the host because the pane that answers them renders outside the
	 * editor, while the observer that finds them has to run inside it.
	 */
	questions?: QuestionnaireStore;
	cardMeta?: CardMetaStore;
	/** Open the chat message that started a conversation decision. */
	onCardSource?: (questionnaireId: string) => void;
	/** Whether a card has a Chat message to go back to; without one it offers no jump. */
	hasCardSource?: (questionnaireId: string) => boolean;
	/** Open a decision in the Decisions pane; phones show open decisions there only. */
	onShowDecision?: (questionnaireId: string) => void;
	/** False when no Planner will review where decisions live. */
	planner?: boolean;
	/** False when no Planner can take a turn now, so a new comment is not sent to Chopin by default. */
	commentPlanner?: boolean;
	evidence?: (questionnaireId: string) => ReactNode | null;
	/** Durable Research Workspace state and actions supplied by the host app. */
	research?: ResearchStore;
	/** Lets the host open the research composer at the end of the document. */
	researchLauncher?: ResearchLauncher;
	/** Research, spikes and asks for open decisions. */
	explore?: ExploreResources;
	/** The same arrangement for comment threads. */
	threads?: ThreadStore;
	/** Remembered by the document host while this surface is hidden. */
	scrollTop?: number;
	/** The document host owns persisted view position, not the editor. */
	onScrollTop?: (top: number) => void;
	/** Whether the document has opened, for status chrome the host renders. */
	onState?: (state: PlanState) => void;
	/** Watch the outbox edges while the host is showing a socket return. */
	watchUnsaved?: boolean;
	/** Host-owned context shown above the document, in the prose column. */
	preface?: ReactNode;
	className?: string;
};

export type PlanState = {
	/** True once the shared document has been received. */
	synced: boolean;
	/** Whether document edits are awaiting acknowledgement, read live from the provider. */
	unsaved?: boolean;
	/** Why the document was last replaced, if it was. */
	reset?: Plan.Reset["reason"];
	/**
	 * Counts replacements that dropped edits the server never acknowledged,
	 * so the host can say so once for each, until it is dismissed.
	 */
	lost?: number;
	/** Why it could not be opened at all, if it could not. */
	failed?: string;
	/** Whether the document held no content when it last finished opening. */
	empty?: boolean;
	/**
	 * An undo or redo this person just asked for that could not be applied
	 * safely, for the host to mention briefly. A new object for each refusal.
	 */
	refused?: { reason: Refusal };
};

/** How long a refused undo stays in the state, long enough to read and no longer. */
const UNDO_NOTICE = 3000;

export function PlanEditor(
	{
		busy,
		experiments,
		investigations,
		className,
		commentPresentation = "popover",
		connection,
		disclosureMotion,
		editMode,
		formatDock,
		onFormatPanel,
		motionImmediately,
		onScrollTop,
		onState,
		preface,
		questionMotion,
		questions,
		cardMeta,
		onCardSource,
		hasCardSource,
		onShowDecision,
		evidence,
		planner,
		commentPlanner,
		readOnly,
		research,
		researchLauncher,
		explore,
		scrollTop,
		threads,
		user,
		watchUnsaved,
		wire,
	}: PlanEditorProps,
) {
	let ref = useRef<MDXEditorMethods>(null);
	let scroller = useRef<HTMLDivElement>(null);
	let [state, setState] = useState<PlanState>({ synced: false });
	let [generation, setGeneration] = useState(0);
	let provider = useRef<PlanProvider>(undefined);
	// The host can read a loss immediately, before React has published the reset state.
	let lostEdits = useRef(0);
	// Presence renders, so it needs the provider as state; edits need it
	// synchronously during an event, so they keep reading the ref.
	let [presence, setPresence] = useState<PlanProvider>();
	let [binding, setBinding] = useState<Binding>();
	let previousWire = useRef(wire);
	// Nothing outside the editor reads this one, unlike the questionnaires,
	// so it is owned here rather than being handed down from the room.
	let [changes] = useState(() => new ChangeStore());
	// This survives the keyed MDXEditor remount used for collaboration epoch rotation.
	let [researchDrafts] = useState(() => new ResearchDraftStore());
	let [investigationDrafts] = useState(() => new ResearchDraftStore("investigation"));

	// A rotated epoch invalidates the whole local document, so the editor is
	// rebuilt rather than reconciled — that is what "reset" means. The marks
	// describe a history that no longer exists, so they go with it.
	let onReset = useCallback((reason: Plan.Reset["reason"], lost: boolean) => {
		changes.clear();
		questions?.resetDocument();
		if (lost) lostEdits.current++;
		setState(prev => ({
			...prev,
			synced: false,
			reset: reason,
			failed: undefined,
			lost: lost ? lostEdits.current : prev.lost,
		}));
		setGeneration(value => value + 1);
	}, [changes, questions]);

	// The store resolves anchors itself, because a Lexical key is per-editor:
	// the server's key for a block means nothing in this browser.
	let bindingRef = useRef<Binding>(undefined);
	let onBinding = useCallback((value: Binding | undefined) => {
		bindingRef.current = value;
		setBinding(value);
		questions?.bind(value);
		threads?.bind(value);
		changes.bind(value);
	}, [questions, threads, changes]);

	let onAnchors = useCallback(
		(snapshot: {
			widgets: Plan.WidgetAnchors[];
			threads: Plan.ThreadAnchors[];
			prose: Plan.ProseAnchors[];
		}) => {
			questions?.anchors(snapshot.widgets);
			questions?.prose(snapshot.prose);
			threads?.anchors(snapshot.threads);
		},
		[questions, threads],
	);

	let onUndoRefused = useCallback((reason: Refusal) => {
		setState(prev => ({ ...prev, refused: { reason } }));
	}, []);
	useEffect(() => {
		let refused = state.refused;
		if (!refused) return;
		let timer = setTimeout(() => {
			setState(prev => prev.refused === refused ? { ...prev, refused: undefined } : prev);
		}, UNDO_NOTICE);
		return () => clearTimeout(timer);
	}, [state.refused]);

	let onChanges = useCallback((found: Plan.Change[]) => {
		changes.mark(found);
	}, [changes]);

	let onRemoteUpdate = useCallback((agent: boolean) => {
		changes.authored(agent);
	}, [changes]);

	// The scroll container is what "in view" is measured against, and it only
	// exists once the editor has rendered.
	useEffect(() => {
		changes.viewport(scroller.current ?? undefined);
		let element = scroller.current;
		if (!element) return;
		let onScroll = () => {
			changes.onScroll();
			onScrollTop?.(element.scrollTop);
		};
		element.addEventListener("scroll", onScroll, { passive: true });
		return () => element.removeEventListener("scroll", onScroll);
	}, [changes, generation, onScrollTop, wire]);

	// Restore only when the scroller is (re)created. Echoing every reported
	// position back cancels smooth scrolls and rewinds to a stale offset.
	let restoreTop = useRef(scrollTop);
	restoreTop.current = scrollTop;
	useEffect(() => {
		let element = scroller.current;
		if (element && restoreTop.current !== undefined) element.scrollTop = restoreTop.current;
	}, [generation]);

	// A preface that changes height moves the document without resizing or scrolling it; overlays
	// that track the prose (comment markers, rails) re-measure on scroll, so announce one.
	let hasPreface = !!preface;
	useEffect(() => {
		let element = scroller.current;
		let content = element?.querySelector(":scope > .plan-preface");
		if (!element || !content) return;
		let observer = new ResizeObserver(() => element.dispatchEvent(new Event("scroll")));
		observer.observe(content);
		return () => observer.disconnect();
	}, [generation, hasPreface, wire]);

	// The formatting dock rises over the foot of the document; bring the caret's block back above
	// it, once the host's scroll padding for the dock has applied.
	let dockShown = !!formatDock;
	useEffect(() => {
		if (!dockShown) return;
		let frame = requestAnimationFrame(() => {
			let element = scroller.current;
			let node = getSelection()?.focusNode;
			let block = node instanceof Element ? node : node?.parentElement;
			if (!element || !block || !element.contains(block)) return;
			block.closest(".plan-content > *")?.scrollIntoView({ block: "nearest" });
		});
		return () => cancelAnimationFrame(frame);
	}, [dockShown]);

	useEffect(() => () => changes.dispose(), [changes]);

	useEffect(() => {
		onState?.({
			...state,
			get unsaved() {
				return provider.current?.unsaved ?? false;
			},
			get lost() {
				return lostEdits.current || undefined;
			},
		});
	}, [onState, state]);

	// The host samples the live outbox whenever it renders. Only while a return is on screen
	// does it need a render for each edge; ordinary typing never re-renders the room for this.
	useEffect(() => {
		if (!watchUnsaved || !presence) return;
		let changed = () => setState(prev => ({ ...prev }));
		presence.on("unsaved", changed);
		changed(); // Include an edge that arrived before the subscription was installed.
		return () => presence.off("unsaved", changed);
	}, [presence, watchUnsaved]);

	let onProvider = useCallback((value: PlanProvider | undefined) => {
		provider.current = value;
		setPresence(value);
		if (!value) {
			questions?.setRetryOpen(undefined);
			questions?.resetDocument();
			return;
		}
		questions?.setRetryOpen(() => {
			setState(prev => ({ ...prev, failed: undefined }));
			resume(value);
		});
		value.on("sync", synced => {
			let editor = bindingRef.current?.editor;
			let empty = synced && editor ? isEmpty(editor) : undefined;
			setState(prev => ({ ...prev, synced, empty: empty ?? prev.empty }));
			questions?.setDocumentSynced(synced);
		});
		value.on("status", ({ message, status }) => {
			if (status === "failed") questions?.failOpen();
			// A failure is sticky until something opens the document; anything
			// else clears it, so a reconnect that works stops saying it failed.
			setState(prev => ({
				...prev,
				...(status === "failed" ? { failed: message ?? "the plan could not be opened" } : {}),
				...(status === "connected" ? { failed: undefined } : {}),
			}));
		});
	}, [questions]);

	/*
	 * Open the document whenever the connection says it can carry the request.
	 *
	 * The provider is created when the editor mounts, and a socket comes up on
	 * its own schedule; nothing makes the two coincide. Opening only on mount
	 * meant a handshake that had not finished yet cost the plan entirely, and a
	 * reconnect went unnoticed — leaving the editor unlocked over a document
	 * quietly missing whatever arrived while it was away.
	 *
	 * Keyed on both, so it does not matter which turns up first, and so every
	 * later reconnection re-syncs.
	 */
	useEffect(() => {
		if (connection !== undefined && connection !== "connected") return;
		if (presence) resume(presence);
	}, [presence, connection]);

	/*
	 * Opening: until the document's first content has been painted, blocks far from the reader are
	 * left out of layout (`data-plan-opening` in styles.css), so the task that draws a long document
	 * lays out only what is near the reader. Lifted the frame after, when the rest is laid out, or at
	 * once if anything scrolls the document meanwhile.
	 *
	 * Only a document opened at its top: the browser does not keep the reader's place in a block left
	 * out, so one opened at a place in it (a link to a section, or to a decision) would land
	 * wherever the blocks above it moved to as they were drawn.
	 */
	let [opening, setOpening] = useState(() => !location.hash && !location.search);
	useEffect(() => {
		let element = scroller.current;
		if (!opening || !element) return;
		// The blocks left out had an estimated height, and the browser does not keep the reader's
		// place as they take their real ones: the first block in view is kept where it is.
		let lift = () => {
			let top = element.getBoundingClientRect().top;
			let anchor = [...element.querySelectorAll(".plan-content > *")]
				.find(block => block.getBoundingClientRect().top >= top);
			let before = anchor?.getBoundingClientRect().top ?? 0;
			flushSync(() => setOpening(false));
			if (anchor) element.scrollTop += anchor.getBoundingClientRect().top - before;
		};
		// Only the browser's: a preface that changes height announces a scroll of its own.
		let scrolled = (event: Event) => {
			if (event.isTrusted) lift();
		};
		element.addEventListener("scroll", scrolled);
		let timer: ReturnType<typeof setTimeout> | undefined;
		let frame = state.synced ? requestAnimationFrame(() => (timer = setTimeout(lift))) : 0;
		return () => {
			element.removeEventListener("scroll", scrolled);
			cancelAnimationFrame(frame);
			clearTimeout(timer);
		};
	}, [opening, state.synced]);

	// Locking waits out a blip, and edits made meanwhile wait in the outbox.
	let offline = useConnectionNotice(
		connection !== undefined && connection !== "connected",
		wire?.restarting,
	) !== "none";
	let blocked = offline || !!busy || !!readOnly || !state.synced;
	let locked = blocked || editMode === "reading";

	// Where a reader last tapped, so that choosing Edit can put the caret there.
	let tapped = useRef<{ node: Node; offset: number }>(undefined);
	useEffect(() => {
		let element = scroller.current;
		if (!element || editMode !== "reading") return;
		let tap = (event: PointerEvent) => {
			let point = caretAt(event.clientX, event.clientY);
			if (point && element.querySelector(".plan-content")?.contains(point.node)) {
				tapped.current = point;
			}
		};
		element.addEventListener("pointerup", tap);
		return () => element.removeEventListener("pointerup", tap);
	}, [editMode, generation, wire]);

	/*
	 * Moving between reading and editing.
	 *
	 * Runs after MDXEditor has applied the lock, because its effects run before this parent's.
	 * A host that changes mode inside the tap (with `flushSync`) keeps the focus inside the user
	 * gesture, which is what lets iOS raise the keyboard.
	 */
	let previousMode = useRef(editMode);
	useEffect(() => {
		let previous = previousMode.current;
		previousMode.current = editMode;
		let editor = binding?.editor;
		if (!editor || previous === editMode) return;
		if (editMode === "reading") {
			// A contenteditable that stops being editable while focused fires no blur, which would
			// leave this client's caret showing to everyone else.
			let root = editor.getRootElement();
			let active = document.activeElement;
			if (root && active instanceof HTMLElement && root.contains(active)) active.blur();
			editor.dispatchCommand(BLUR_COMMAND, new FocusEvent("blur"));
			let selection = window.getSelection();
			if (root && selection?.anchorNode && root.contains(selection.anchorNode)) {
				selection.removeAllRanges();
			}
			return;
		}
		if (previous !== "reading" || editMode !== "editing" || !editor.isEditable()) return;
		let point = tapped.current;
		tapped.current = undefined;
		/*
		 * A reader's tap focuses the root (Lexical gives a locked root `tabIndex=-1`), and iOS
		 * Safari never moves focus to a tapped button, so the root can still hold focus here.
		 * Focusing it again would be a no-op: no `focus` event, so Lexical never announces this
		 * writer's caret, and iOS raises the keyboard only for focus gained inside the gesture.
		 * Let go first, then take it back, both while the tap is still being handled.
		 */
		let root = editor.getRootElement();
		if (root && document.activeElement === root) root.blur();
		root?.focus({ preventScroll: true });
		editor.update(() => placeCaret(point, editor, scroller.current), { discrete: true });
	}, [binding, editMode]);

	// Empty without a connection, and never used: the editor is not rendered
	// at all until there is one, so there is nothing to configure.
	let plugins = useMemo(
		() =>
			wire
				? [
					...dialectPlugins({ core: false }),
					// After the dialect, not before. It chooses its transformers from
					// whichever plugins have registered by the time it initialises, so
					// running first would leave it with inline marks and no headings
					// or lists — quietly, with no error.
					markdownShortcutPlugin(),
					/*
					 * Before the widgets, deliberately.
					 *
					 * Plugin order decides the order composer children mount,
					 * which decides the order their update listeners register.
					 * Lexical runs those in one loop with no isolation — the
					 * first to throw skips every listener after it. Behind the
					 * widgets, a bug in any of them costs the author an edit in
					 * silence: the editor commits it, the CRDT never hears, and
					 * the loss only shows when the plan is reopened.
					 *
					 * This buys less than it appears to. MDXEditor's own core
					 * subscribes when the root editor is built, ahead of every
					 * composer child, so nothing here can get in front of it.
					 * Guarding that one is `markdownPlugin`'s job, in the
					 * dialect: keep its serialiser able to write every node, and
					 * it has no reason to throw.
					 */
					collaborationPlugin({
						wire,
						user,
						onReset,
						onProvider,
						onBinding,
						onAnchors,
						onChanges,
						onUndoRefused,
						onRemoteUpdate,
					}),
					widgetsPlugin({
						experiments,
						binding,
						commentPresentation,
						disclosureMotion,
						motionImmediately,
						questionMotion,
						questions,
						cardMeta,
						onCardSource,
						hasCardSource,
						onShowDecision,
						evidence,
						planner,
						commentPlanner,
						research,
						researchDrafts,
						researchLauncher,
						explore,
						investigations,
						investigationDrafts,
						threads,
						changes,
						wire,
						connected: !offline,
						canEdit: !readOnly,
						editMode,
						blocked,
						formatDock,
						onFormatPanel,
						self: user.name,
						synced: state.synced,
					}),
				]
				: [],
		[
			experiments,
			wire,
			user,
			onReset,
			onProvider,
			onBinding,
			onAnchors,
			onChanges,
			onUndoRefused,
			onRemoteUpdate,
			binding,
			questions,
			cardMeta,
			onCardSource,
			hasCardSource,
			onShowDecision,
			evidence,
			planner,
			commentPlanner,
			research,
			researchDrafts,
			researchLauncher,
			explore,
			investigations,
			investigationDrafts,
			commentPresentation,
			disclosureMotion,
			motionImmediately,
			questionMotion,
			threads,
			changes,
			offline,
			readOnly,
			editMode,
			blocked,
			formatDock,
			onFormatPanel,
			state.synced,
		],
	);

	if (previousWire.current !== wire) {
		previousWire.current = wire;
		lostEdits.current = 0;
		setState({ synced: false });
		setGeneration(value => value + 1);
	}

	let placeholder = readOnly
		? "This document is empty."
		: `Start writing, or ask ${PLANNER_NAME} to plan`;

	if (!wire) {
		return (
			<div
				className={`flex h-full flex-col items-center justify-center gap-2 text-text-quaternary ${
					className ?? ""
				}`}
			>
				<p className="m-0 text-sm">Not connected</p>
				<p className="m-0 text-sm">The plan appears once the room is reachable</p>
			</div>
		);
	}

	return (
		<div
			className={`plan flex h-full w-full flex-col ${className ?? ""}`}
			data-plan-offline={offline || undefined}
			data-plan-reading={editMode === "reading" || undefined}
		>
			<div className="plan-workspace">
				<div className="plan-document">
					<div
						ref={scroller}
						className="h-full min-h-0 overflow-auto"
						data-focus-boundary=""
						data-plan-scroll=""
						data-plan-opening={opening || undefined}
						data-plan-synced={state.synced || undefined}
					>
						{hasPreface && <div className="plan-preface">{preface}</div>}
						<MDXEditor
							// Remounting on epoch rotation is deliberate: the previous
							// document no longer exists, so there is nothing to reconcile.
							key={generation}
							ref={ref}
							markdown=""
							editorState={null}
							suppressSharedHistory
							readOnly={locked}
							plugins={plugins}
							lexicalTheme={PLAN_LEXICAL_THEME}
							contentEditableClassName="plan-content focus-caret"
							placeholder={placeholder}
							spellCheck
							// The dialect has no raw HTML. Left on, MDXEditor registers
							// its HTML visitors and quietly admits `html` nodes.
							suppressHtmlProcessing
						/>
						{questions && (
							<BlankBehindDecisions
								cardMeta={cardMeta}
								editor={binding?.editor}
								placeholder={placeholder}
								planner={planner}
								questions={questions}
							/>
						)}
					</div>
					{/* In the document column, so they track the prose, not the pane. */}
					<PlanChanges motionImmediately={motionImmediately} store={changes} />
				</div>
			</div>
		</div>
	);
}

/** A permanent title and empty caret paragraphs are not body prose. */
function isEmpty(editor: LexicalEditor): boolean {
	return editor.read(() => {
		let root = $getRoot();
		return root.getChildren().every(node =>
			$isDocumentTitle(node)
			|| $isParagraphNode(node) && node.getTextContentSize() === 0
		);
	});
}

function caretAt(x: number, y: number): { node: Node; offset: number } | undefined {
	if (document.caretPositionFromPoint) {
		let position = document.caretPositionFromPoint(x, y);
		return position ? { node: position.offsetNode, offset: position.offset } : undefined;
	}
	let range = document.caretRangeFromPoint?.(x, y);
	return range ? { node: range.startContainer, offset: range.startOffset } : undefined;
}

/**
 * Put the caret where the reader last tapped, or else at the start of the first block in view, so
 * starting to edit never scrolls the reader away from what they were looking at. Call in an update.
 */
function placeCaret(
	point: { node: Node; offset: number } | undefined,
	editor: LexicalEditor,
	scroller: HTMLElement | null,
): void {
	let node = point?.node.isConnected ? $getNearestNodeFromDOMNode(point.node) : null;
	if ($isTextNode(node)) {
		let offset = Math.min(point?.offset ?? 0, node.getTextContentSize());
		node.select(offset, offset);
		return;
	}
	if ($isElementNode(node) && !node.isInline()) {
		node.selectStart();
		return;
	}
	let root = editor.getRootElement();
	// Content scrolls under the host's top bar, which the scroll padding accounts for.
	let top = scroller
		? scroller.getBoundingClientRect().top
			+ (parseFloat(getComputedStyle(scroller).scrollPaddingTop) || 0)
		: 0;
	for (let child of root?.children ?? []) {
		if (child.getBoundingClientRect().bottom <= top) continue;
		let block = $getNearestNodeFromDOMNode(child);
		if ($isElementNode(block)) {
			block.selectStart();
			return;
		}
	}
	$getRoot().selectEnd();
}
