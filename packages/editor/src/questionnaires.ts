/**
 * Which questionnaires the plan currently holds.
 *
 * The document is the source of truth for what exists — a questionnaire is a
 * node in it. This bridge publishes a plain list for document views without
 * making them reach into Lexical.
 *
 * An external store rather than React state because the update arrives from a
 * Lexical listener, which knows nothing about rendering and should not have to.
 */

import { useCallback, useSyncExternalStore } from "react";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { $getNodeByKey, $getRoot, $isParagraphNode, $isRootNode, $nodesOfType } from "lexical";
import { useEffect } from "react";

import { $isDecisionNode, $isQuestionnaireNode, QuestionnaireNode } from "@chopin/dialect";

import { counts, relate, relations, resolve } from "./anchors";
import { $isDocumentTitle } from "./document-title";
import { $collectDecisionRuns } from "./deck-runs";
import { holds, paint, pin, unpin } from "./marks";
import { trustsMarks } from "./trusts-marks";
import { $blockPoints } from "./passage";
import { scrollToKey } from "./scroll";

import type { Binding } from "@lexical/yjs";
import type { EditorState, LexicalEditor, NodeKey } from "lexical";
import type { Plan } from "@chopin/protocol";
import type { Related } from "./anchors";
import type { Points } from "./passage";
import type { Questionnaire } from "@chopin/dialect";
import type { Relation } from "@chopin/question";

export type QuestionnaireEntry = {
	id: string;
	value: Questionnaire;
};

export type PlanQuestionnaireState = {
	entries: QuestionnaireEntry[];
	hasPlanContent: boolean;
	/** Adjacent questionnaires, two or more per run, in document order. */
	runs: string[][];
};

export type DecisionsReadiness = "loading" | "ready" | "unavailable";

/** Read the document's questionnaires, in the order they appear in the prose. */
export function collectQuestionnaires(): QuestionnaireEntry[] {
	return $nodesOfType(QuestionnaireNode).map(node => ({
		id: node.getId(),
		value: node.getQuestionnaire(),
	}));
}

/** What an update says about the document, as an update listener is given it. */
export type DocumentUpdate = {
	dirtyElements: Map<NodeKey, boolean>;
	dirtyLeaves: Set<NodeKey>;
	editorState: EditorState;
	prevEditorState: EditorState;
};

/** What the store last read, and from which state. */
type Read = {
	state: EditorState;
	/** The questionnaires it found, by key. */
	questionnaires: NodeKey[];
	/** How many blocks the top level held. */
	blocks: number;
};

/**
 * Whether an update can have changed what `collectPlanState` reads: a questionnaire written, added
 * or gone, wherever it sits, or the top level's blocks. A questionnaire is a decorator holding its
 * whole value in its own field, and what the top level is read for is each block's own fields (its
 * type, a heading's tag, a paragraph's count of children, its place), so changing one of those
 * makes that node a new object. A block added, moved or replaced there is a new object itself, and
 * one removed changes its neighbours or the count. Typing in a paragraph changes its text and only
 * marks the paragraph, so it is not.
 *
 * Written is read from the node map, not from the dirty mark's flag: a transform that writes below
 * a block (a pasted link's address put right) marks the block again as a mere ancestor, though the
 * update wrote the block itself. (Lexical writes the root on every edit, so the root says nothing.)
 */
function $touchesPlanState(
	{ dirtyElements, dirtyLeaves, prevEditorState }: DocumentUpdate,
	read: Read,
): boolean {
	let before = prevEditorState._nodeMap;
	let written = (key: NodeKey) => {
		let node = $getNodeByKey(key);
		return !!node && before.get(key) !== node
			&& ($isQuestionnaireNode(node) || $isRootNode(node.getParent()));
	};
	for (let key of dirtyElements.keys()) if (written(key)) return true;
	for (let key of dirtyLeaves) if (written(key)) return true;
	return $getRoot().getChildrenSize() !== read.blocks
		|| read.questionnaires.some(key => !$getNodeByKey(key));
}

/** Read the document's questionnaires and whether it contains ordinary prose. */
export function collectPlanState(): PlanQuestionnaireState {
	let entries = collectQuestionnaires();
	let hasPlanContent = $getRoot().getChildren().some(node => {
		if ($isDocumentTitle(node)) return false;
		if ($isQuestionnaireNode(node) || $isDecisionNode(node)) return false;
		if ($isParagraphNode(node) && node.getChildrenSize() === 0) return false;
		return true;
	});
	return { entries, hasPlanContent, runs: $collectDecisionRuns() };
}

export class QuestionnaireStore {
	#state: PlanQuestionnaireState = { entries: [], hasPlanContent: false, runs: [] };
	#readiness: DecisionsReadiness = "loading";
	#synced = false;
	#readRevision = 0;
	#read: Read | undefined;
	#retryOpen: (() => void) | undefined;
	#listeners = new Set<() => void>();

	/** Needed to turn an anchor into a node key, and a key into an element. */
	#binding: Binding | undefined;
	#editor: LexicalEditor | undefined;
	#related: Related[] = [];
	#proseSnapshot: Plan.ProseAnchors[] | undefined;
	#prose: Array<{ widget: string; key: string }> = [];
	#hasBound = false;
	#relations = 0;
	#plannerBusy = false;
	#relationListeners = new Set<() => void>();
	/**
	 * Which decision the reader last asked to be taken to, and how far along
	 * it. Never cleared: whether it is still live is the pin's answer.
	 */
	#walk: { widget: string; question: string; index: number } | undefined;

	subscribe = (listener: () => void): () => void => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};

	snapshot = (): QuestionnaireEntry[] => this.#state.entries;
	/** The run a questionnaire belongs to, if it sits beside another. */
	runOf(id: string): readonly string[] | undefined {
		return this.#state.runs.find(run => run.includes(id));
	}

	contentSnapshot = (): boolean => this.#state.hasPlanContent;
	readinessSnapshot = (): DecisionsReadiness => this.#readiness;

	setRetryOpen(retry: (() => void) | undefined): void {
		this.#retryOpen = retry;
	}

	failOpen(): void {
		this.#setReadiness("unavailable");
	}

	retryOpen(): void {
		if (!this.#retryOpen) return;
		this.#setReadiness("loading");
		this.#retryOpen();
	}

	/** Confirm emptiness only after Lexical has applied the successful document sync. */
	setDocumentSynced(synced: boolean): void {
		this.#synced = synced;
		let revision = ++this.#readRevision;
		if (!synced) return;
		if (this.#readiness === "unavailable") this.#setReadiness("loading");
		let editor = this.#editor;
		if (!editor) return;
		editor.update(() => {
			if (revision !== this.#readRevision || this.#editor !== editor) return;
			this.set(collectPlanState());
			// Read inside an update, of a state not yet committed: the next update reads it whole.
			this.#read = undefined;
			this.#setReadiness("ready");
		});
	}

	/** A replaced document must earn a fresh confirmed snapshot. */
	resetDocument(): void {
		this.#synced = false;
		this.#readRevision++;
		this.#read = undefined;
		let changed = this.#state.entries.length > 0 || this.#state.hasPlanContent
			|| this.#state.runs.length > 0 || this.#readiness !== "loading";
		this.#state = { entries: [], hasPlanContent: false, runs: [] };
		this.#readiness = "loading";
		if (!changed) return;
		for (let listener of this.#listeners) listener();
	}

	#setReadiness(readiness: DecisionsReadiness): void {
		if (this.#readiness === readiness) return;
		this.#readiness = readiness;
		for (let listener of this.#listeners) listener();
	}

	/**
	 * Ignore updates from an unconfirmed replacement editor. Given the update, the document is read
	 * again only when the update can have changed what it says, which a keystroke in prose cannot.
	 */
	readDocument(editor: LexicalEditor, update?: DocumentUpdate): void {
		if (!this.#synced || this.#editor !== editor) return;
		let state = editor.getEditorState();
		let read = this.#read;
		if (
			update && read && update.editorState === state && read.state === update.prevEditorState
			&& trustsMarks(update) && !state.read(() => $touchesPlanState(update, read))
		) {
			this.#read = { ...read, state };
		} else {
			state.read(() => {
				this.set(collectPlanState());
				this.#read = {
					state,
					questionnaires: $nodesOfType(QuestionnaireNode).map(node => node.getKey()),
					blocks: $getRoot().getChildrenSize(),
				};
			});
		}
		this.refreshProse();
	}

	/**
	 * Publish a new list, if it is actually new.
	 *
	 * Every keystroke in the plan produces an update, and almost none of them
	 * change a questionnaire. Comparing before publishing is what keeps the
	 * decisions pane from re-rendering on every character typed in the prose.
	 */
	set(state: PlanQuestionnaireState): void {
		if (JSON.stringify(state) === JSON.stringify(this.#state)) return;
		this.#state = state;
		for (let listener of this.#listeners) listener();
	}

	// -- relationships -------------------------------------------------------

	/** The editor, so a node key can be turned into something on screen. */
	attach(editor: LexicalEditor | undefined): void {
		// Everything, not just the preview: a pin outlives the pointer but it
		// cannot outlive the document it names.
		if (this.#editor && this.#editor !== editor) {
			this.release();
			this.bind(undefined);
			this.#synced = false;
		}
		if (this.#editor !== editor) {
			this.#readRevision++;
			this.#setReadiness("loading");
		}
		this.#editor = editor;
		if (editor && this.#synced) this.setDocumentSynced(true);
	}

	/** The Yjs binding, so a relative position can be turned into a node key. */
	bind(binding: Binding | undefined): void {
		if (binding && binding === this.#binding) return;
		if (this.#binding || !binding) {
			this.#proseSnapshot = undefined;
			this.#publishProse([]);
		}
		this.#binding = binding;
		this.#hasBound = true;
		this.refreshProse();
	}

	/** The paragraph each decided card became, resolved against this binding. */
	prose(snapshot: Plan.ProseAnchors[]): void {
		// An old provider can finish after teardown. Only the first binding may
		// accept a snapshot before it exists; later bindings need a fresh one.
		if (!this.#binding && this.#hasBound) return;
		this.#proseSnapshot = snapshot;
		this.refreshProse();
	}

	proseKey(widget: string): string | undefined {
		return this.#prose.find(item => item.widget === widget)?.key;
	}

	proseTargets(): Array<{ widget: string; key: string }> {
		return this.#prose;
	}

	/** Re-resolve retained anchors after Lexical catches up to a Yjs update. */
	refreshProse(): void {
		let binding = this.#binding;
		let snapshot = this.#proseSnapshot;
		if (!binding || !snapshot) return;
		try {
			let next: Array<{ widget: string; key: string; order: number }> = [];
			binding.editor.getEditorState().read(() => {
				let order = new Map(
					$getRoot().getChildren().flatMap((node, index) =>
						$isParagraphNode(node) ? [[node.getKey(), index] as const] : []
					),
				);
				for (let item of snapshot) {
					if (item.orphaned) continue;
					let key = item.anchors.map(anchor => resolve(binding, anchor))
						.find(value => value !== undefined && order.has(value));
					if (key) next.push({ widget: item.widget, key, order: order.get(key)! });
				}
			});
			next.sort((a, b) => a.order - b.order);
			this.#publishProse(next.map(({ widget, key }) => ({ widget, key })));
		} catch (err) {
			console.error("[plan] could not resolve decided prose:", err);
			this.#publishProse([]);
		}
	}

	#publishProse(next: Array<{ widget: string; key: string }>): void {
		if (
			next.length === this.#prose.length
			&& next.every((item, index) =>
				item.widget === this.#prose[index]?.widget && item.key === this.#prose[index]?.key
			)
		) return;
		this.#prose = next;
		this.#relations++;
		for (let listener of this.#listeners) listener();
		for (let listener of this.#relationListeners) listener();
	}

	/**
	 * Take a new snapshot from the server.
	 *
	 * Resolved immediately rather than on demand: the positions are only
	 * meaningful against the document as it is now, and resolving later would
	 * be resolving against a document that has moved on.
	 */
	anchors(widgets: Plan.WidgetAnchors[]): void {
		if (!this.#binding) return;
		try {
			this.#related = relate(this.#binding, widgets);
		} catch (err) {
			// Where a decision points is decoration. This is called while the
			// document is being opened, so letting it throw would cost the room
			// the plan itself rather than a few outlines.
			console.error("[plan] could not resolve what decisions relate to:", err);
			return;
		}
		this.#relations++;
		for (let listener of this.#listeners) listener();
		for (let listener of this.#relationListeners) listener();
	}

	/**
	 * Whether any of a decision's questions waits on prose nobody has written yet.
	 *
	 * Owed a review and naming no block: answered before its prose existed. Once
	 * a Planner has anchored it, a later review keeps the blocks it named.
	 */
	unwritten(widget: string): boolean {
		return this.#related.some(item =>
			item.widget === widget && item.pending && item.anchored === 0 && !item.orphaned
		);
	}

	/** Whether a Planner turn is running in this document, as the host last said. */
	plannerBusy = (): boolean => this.#plannerBusy;

	setPlannerBusy(busy: boolean): void {
		if (this.#plannerBusy === busy) return;
		this.#plannerBusy = busy;
		this.#relations++;
		for (let listener of this.#relationListeners) listener();
	}

	/** Changes whenever a new snapshot of where decisions live has been resolved. */
	relationsSnapshot = (): number => this.#relations;

	subscribeRelations = (listener: () => void): () => void => {
		this.#relationListeners.add(listener);
		return () => this.#relationListeners.delete(listener);
	};

	/** The node keys of the blocks a decision resolves to, or none if it names none. */
	blocks(widget: string, question: string): string[] {
		let saved = this.#proseSnapshot?.find(item => item.widget === widget);
		if (saved) {
			let key = saved.orphaned ? undefined : this.proseKey(widget);
			return key ? [key] : [];
		}
		let found = this.#related.find(item => item.widget === widget && item.question === question);
		return !found || found.pending ? [] : found.keys;
	}

	/** How much prose each of a questionnaire's decisions resolves to. */
	counts(widget: string): { [question: string]: number } {
		let saved = this.#proseSnapshot?.find(item => item.widget === widget);
		let questions = this.#state.entries.find(item => item.id === widget)?.value.questions;
		if (saved && questions?.length === 1) {
			return { [questions[0]!.id]: saved.orphaned ? 0 : this.proseKey(widget) ? 1 : 0 };
		}
		return counts(this.#related, widget);
	}

	/** Linked, pending, deliberately empty or orphaned, for each of a card's decisions. */
	relations(widget: string): { [question: string]: Relation } {
		let saved = this.#proseSnapshot?.find(item => item.widget === widget);
		let questions = this.#state.entries.find(item => item.id === widget)?.value.questions;
		if (saved && questions?.length === 1) {
			return {
				[questions[0]!.id]: saved.orphaned
					? "orphaned"
					: this.proseKey(widget)
					? "linked"
					: "pending",
			};
		}
		return relations(this.#related, widget);
	}

	/**
	 * Mark the prose a decision lives in.
	 *
	 * Painted rather than written into the document. A highlight is one
	 * reader's pointer, not a fact about the plan, and putting it in the
	 * document would send it to everybody else and make it undoable.
	 *
	 * Through the same registry comments use, under the same tone, so pointing
	 * at a question and pointing at a comment look like the same act. They used
	 * to be an outlined block and a washed range respectively, which made one
	 * fact — this is the prose that card refers to — read as two.
	 */
	highlight(widget: string, question: string): void {
		let editor = this.#editor;
		if (!editor) return;

		let places = this.#places(widget, question);
		if (!places) return this.clear();

		paint(editor, "questions", places);
	}

	/**
	 * Take the reader to the prose a decision lives in.
	 *
	 * The click behind `Show in plan`, which a question has offered for as long
	 * as there has been anywhere to send one and which used to do nothing at
	 * all. A decision can have produced several blocks — the button says how
	 * many — so clicking again walks to the next and round.
	 */
	reveal(widget: string, question: string): void {
		let editor = this.#editor;
		if (!editor) return;

		let places = this.#places(widget, question);
		if (!places || places.length === 0) return;

		let walk = this.#walk;
		let index = holds("questions", editor)
				&& walk !== undefined
				&& walk.widget === widget
				&& walk.question === question
			? (walk.index + 1) % places.length
			: 0;

		let place = places[index];
		if (!place) return;

		this.#walk = { widget, question, index };
		pin(editor, "questions", [place]);
		scrollToKey(editor, place.anchorKey);
	}

	/** Stop previewing. Whatever was pinned stays, which is what a pin is for. */
	clear(): void {
		if (this.#editor) paint(this.#editor, "questions", []);
	}

	/** Stop pointing at anything at all. The pane is going away. */
	release(): void {
		unpin(this.#editor, "questions");
		this.clear();
	}

	/** The blocks a decision resolves to, or nothing if it names none. */
	#places(widget: string, question: string): Points[] | undefined {
		let editor = this.#editor;
		if (!editor) return undefined;

		let saved = this.#proseSnapshot?.find(item => item.widget === widget);
		let found = this.#related.find(item => item.widget === widget && item.question === question);
		// A saved paragraph is the reader's target even when a later question
		// relationship names different context. An orphan stays inert.
		if (!saved && (!found || found.pending)) return undefined;
		let keys = this.blocks(widget, question);
		if (keys.length === 0) return undefined;
		let places: Points[] = [];
		editor.getEditorState().read(() => {
			for (let key of keys) {
				let points = $blockPoints(key);
				if (points) places.push(points);
			}
		});

		return places;
	}
}

/** Mounted inside the editor, so it can read the document as it changes. */
export function QuestionnaireObserver({ store }: { store: QuestionnaireStore }) {
	let [editor] = useLexicalComposerContext();

	useEffect(() => {
		store.attach(editor);
		store.readDocument(editor);
		let off = editor.registerUpdateListener(update => store.readDocument(editor, update));
		return () => {
			off();
			store.attach(undefined);
		};
	}, [editor, store]);

	return null;
}

export function useQuestionnaires(store: QuestionnaireStore): QuestionnaireEntry[] {
	let subscribe = useCallback((listener: () => void) => store.subscribe(listener), [store]);
	return useSyncExternalStore(subscribe, store.snapshot, store.snapshot);
}

/** Re-renders when where decisions live has been re-resolved. */
export function useRelations(store: QuestionnaireStore | undefined): number {
	let subscribe = useCallback(
		(listener: () => void) => store ? store.subscribeRelations(listener) : () => {},
		[store],
	);
	let snapshot = useCallback(() => store?.relationsSnapshot() ?? 0, [store]);
	return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export function useHasPlanContent(store: QuestionnaireStore): boolean {
	let subscribe = useCallback((listener: () => void) => store.subscribe(listener), [store]);
	return useSyncExternalStore(subscribe, store.contentSnapshot, store.contentSnapshot);
}
