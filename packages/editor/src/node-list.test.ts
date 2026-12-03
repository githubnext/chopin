/**
 * The list a plugin keeps of what its nodes say, read again only where an update touched the
 * document, against the list a walk of the whole document gives.
 *
 * Real Lexical with the dialect's nodes, bound to Yjs as a browser is, so undo and redo arrive the
 * way they do in the room: through the undo manager, as changes Lexical applies from Yjs. Random
 * edits cover what can change a value without marking the node that holds it: typing below it,
 * moving it into or out of a container, a container moving with it inside, blocks pasted or deleted
 * in one update, and the state replaced whole.
 */

import { describe, expect, it } from "bun:test";
import { createHeadlessEditor } from "@lexical/headless";
import { createYjsBinding, syncLexicalUpdateToYjs, syncYjsChangesToLexical } from "@lexical/yjs";
import {
	$createParagraphNode,
	$createRangeSelection,
	$createTextNode,
	$getRoot,
	$getState,
	$isElementNode,
	$isRootNode,
	$isTextNode,
	$setSelection,
	$setState,
	REDO_COMMAND,
	RootNode,
	UNDO_COMMAND,
} from "lexical";
import * as Y from "yjs";

import {
	$createCalloutNode,
	$createCodeBlockNode,
	$createMathNode,
	$createPlanNodes,
	$createQuestionnaireNode,
	$isCalloutNode,
	$isCodeBlockNode,
	$isMathNode,
	$isQuestionnaireNode,
	calloutFoldState,
	importPlan,
	parse,
	registry,
} from "@chopin/dialect";

import { registerPlanHistory } from "./history";
import { registerNodeList } from "./node-list";
import { collectPlanState, QuestionnaireStore } from "./questionnaires";

import type { Binding, Provider } from "@lexical/yjs";
import type { EditorState, ElementNode, LexicalEditor, LexicalNode } from "lexical";
import type { NodeListStats, Said } from "./node-list";

const REGISTRY = registry();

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

const REMOTE = Symbol("remote");

/** What the code-block previews read of a block. */
type Block = Said & {
	kind: string;
	inline: boolean;
	source: string;
	language: string;
	meta: string;
};
/** What a callout's heading and fold read. */
type Callout = Said & { title: string; type: string; fold: number; blocks: number };
/** A node that reads where it sits, as the columns' chrome does. */
type TopLevel = Said & { type: string };

function $block(node: LexicalNode): Block | undefined {
	if ($isMathNode(node)) {
		return {
			key: node.getKey(),
			kind: "math",
			inline: node.isInlineMath(),
			source: node.getTextContent(),
			language: "",
			meta: node.getMeta(),
		};
	}
	if (!$isCodeBlockNode(node)) return undefined;
	return {
		key: node.getKey(),
		kind: "code",
		inline: false,
		source: node.getTextContent(),
		language: node.getLanguage(),
		meta: node.getMeta(),
	};
}

function $callout(node: LexicalNode): Callout | undefined {
	if (!$isCalloutNode(node)) return undefined;
	return {
		key: node.getKey(),
		title: node.getTitle(),
		type: node.getCalloutType(),
		fold: $getState(node, calloutFoldState),
		blocks: node.getChildrenSize(),
	};
}

function $topLevel(node: LexicalNode): TopLevel | undefined {
	return $isElementNode(node) && $isRootNode(node.getParent())
		? { key: node.getKey(), type: node.getType() }
		: undefined;
}

/** The whole walk each plugin made after every update before. */
function walk<T>(state: EditorState, pick: (node: LexicalNode) => T | undefined): T[] {
	let out: T[] = [];
	state.read(() => {
		let visit = (node: ElementNode) => {
			for (let child of node.getChildren()) {
				let value = pick(child);
				if (value) out.push(value);
				if ($isElementNode(child)) visit(child);
			}
		};
		visit($getRoot());
	});
	return out;
}

/** A small deterministic generator, so a failing seed can be replayed. */
function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function document(sections: number): string {
	let parts = ["# Lists that keep up", ""];
	for (let index = 0; index < sections; index++) {
		parts.push(
			`## Section ${index}`,
			"",
			`The gateway renews **lease ${index}** every \`few\` seconds, *and* the store keeps it.`,
			"",
		);
		if (index % 2 === 0) parts.push("```ts", `export const lease${index} = ${index};`, "```", "");
		if (index % 3 === 0) {
			parts.push(
				`<Callout id="01M8SPWZ3Q418WZQNERD0NF${String(index).padStart(3, "0")}" type="note" `
					+ `title="Watch this" fold="1">`,
				"  The store keeps it until the holder goes away.",
				"",
				"  ```sql",
				`  select ${index};`,
				"  ```",
				"</Callout>",
				"",
			);
		}
		if (index % 4 === 0) parts.push("$$", `x^${index}`, "$$", "");
		if (index % 5 === 0) parts.push("- one **step**", "- the next step", "- the `last` step", "");
	}
	return parts.join("\n");
}

/** A browser's editor in a room: edits go to Yjs, and undo comes back from it. */
async function browser(source: string) {
	let seed = createHeadlessEditor({
		nodes: REGISTRY.nodes,
		onError(err) {
			throw err;
		},
	});
	let seedDoc = new Y.Doc();
	let seedBinding = createYjsBinding({
		editor: seed,
		id: "plan",
		doc: seedDoc,
		docMap: new Map([["plan", seedDoc]]),
	});
	seed.registerUpdateListener((
		{ dirtyElements, dirtyLeaves, editorState, normalizedNodes, prevEditorState, tags },
	) =>
		syncLexicalUpdateToYjs(
			seedBinding,
			PROVIDER,
			prevEditorState,
			editorState,
			dirtyElements,
			dirtyLeaves,
			normalizedNodes,
			tags,
		)
	);
	importPlan(seed, source, { registry: REGISTRY });

	let editor = createHeadlessEditor({
		nodes: REGISTRY.nodes,
		onError(err) {
			throw err;
		},
	});
	let doc = new Y.Doc();
	let binding: Binding = createYjsBinding({
		editor,
		id: "plan",
		doc,
		docMap: new Map([["plan", doc]]),
	});
	editor.registerUpdateListener(
		({ dirtyElements, dirtyLeaves, editorState, normalizedNodes, prevEditorState, tags }) =>
			syncLexicalUpdateToYjs(
				binding,
				PROVIDER,
				prevEditorState,
				editorState,
				dirtyElements,
				dirtyLeaves,
				normalizedNodes,
				tags,
			),
	);
	let history = registerPlanHistory(editor, binding, { captureTimeout: 0 });
	binding.root.getSharedType().observeDeep((events, transaction) => {
		if (transaction.origin === binding) return;
		syncYjsChangesToLexical(binding, PROVIDER, events, transaction.origin instanceof Y.UndoManager);
		history.react();
	});
	Y.applyUpdate(doc, Y.encodeStateAsUpdate(seedDoc), REMOTE);
	// Lexical commits a change from Yjs in a microtask.
	await new Promise(resolve => setTimeout(resolve, 0));
	return { editor, history };
}

/** Follows one list and checks it against the whole walk after every update. */
function follow<T extends Said>(
	editor: LexicalEditor,
	pick: (node: LexicalNode) => T | undefined,
	same?: (before: T, after: T) => boolean,
) {
	let stats: NodeListStats = { whole: 0, partial: 0, visited: 0 };
	let lists: (readonly T[])[] = [];
	let stop = registerNodeList(editor, { pick, same, onChange: list => lists.push(list), stats });
	let checked = 0;
	let previous = lists.at(-1)!;
	let check = () => {
		let list = lists.at(-1)!;
		let expected = walk(editor.getEditorState(), pick);
		expect(list).toEqual(expected);
		let before = new Map(previous.map(item => [item.key, item]));
		for (let item of list) {
			let old = before.get(item.key);
			if (!old) continue;
			// The same object exactly when it says the same thing.
			expect(item === old).toBe(Bun.deepEquals(item, old));
		}
		let unchanged = list.length === previous.length
			&& list.every((item, index) => item === previous[index]);
		// A new array only when something in it changed.
		expect(list === previous).toBe(unchanged);
		previous = list;
		checked++;
	};
	return { stats, check, stop, lists, checked: () => checked };
}

type Edit = (editor: LexicalEditor, next: () => number) => void;

function pickOne<T>(items: readonly T[], next: () => number): T | undefined {
	return items.length ? items[Math.floor(next() * items.length)] : undefined;
}

function $all(): LexicalNode[] {
	let out: LexicalNode[] = [];
	let visit = (node: ElementNode) => {
		for (let child of node.getChildren()) {
			out.push(child);
			if ($isElementNode(child)) visit(child);
		}
	};
	visit($getRoot());
	return out;
}

/** Blocks that can be moved or removed: anything in a container that is not a list's own item. */
function $blocks(): ElementNode[] {
	return $all().filter((node): node is ElementNode =>
		$isElementNode(node) && !node.isInline() && node.getType() !== "listitem"
		&& node.getType() !== "tablerow" && node.getType() !== "tablecell"
		&& (node.getParent()?.getType() === "root" || $isCalloutNode(node.getParent()))
	);
}

const PASTE = "```rust\nfn pasted() {}\n```\n\n"
	+ `<Callout id="01M8SPWZ3Q418WZQNERD0NF999" type="tip" title="Pasted">\n`
	+ "  A callout that came in whole.\n</Callout>\n\n$$\ny\n$$\n";

const EDITS: Record<string, Edit> = {
	type(editor, next) {
		editor.update(() => {
			let text = pickOne($all().filter($isTextNode), next);
			if (!text) return;
			let at = Math.floor(next() * (text.getTextContentSize() + 1));
			text.spliceText(at, 0, "x", true);
		}, { discrete: true });
	},
	erase(editor, next) {
		editor.update(() => {
			let text = pickOne(
				$all().filter(node => $isTextNode(node) && node.getTextContentSize() > 1),
				next,
			);
			if ($isTextNode(text)) text.spliceText(0, 1, "", false);
		}, { discrete: true });
	},
	select(editor, next) {
		editor.update(() => {
			let text = pickOne($all().filter($isTextNode), next);
			if (!text) return;
			let selection = $createRangeSelection();
			selection.anchor.set(text.getKey(), 0, "text");
			selection.focus.set(text.getKey(), 0, "text");
			$setSelection(selection);
		}, { discrete: true });
	},
	paragraph(editor, next) {
		editor.update(() => {
			let anchor = pickOne($blocks(), next);
			anchor?.insertAfter($createParagraphNode().append($createTextNode("A new line.")));
		}, { discrete: true });
	},
	code(editor, next) {
		editor.update(() => {
			let anchor = pickOne($blocks(), next);
			anchor?.insertBefore($createCodeBlockNode("ts", "let added = 1;"));
		}, { discrete: true });
	},
	math(editor, next) {
		editor.update(() => {
			let anchor = pickOne($blocks(), next);
			anchor?.insertAfter($createMathNode(false, "z^2"));
		}, { discrete: true });
	},
	callout(editor, next) {
		editor.update(() => {
			let anchor = pickOne($blocks().filter(node => $isRootNode(node.getParent())), next);
			let callout = $createCalloutNode("", "tip", "Fresh");
			callout.append($createParagraphNode().append($createTextNode("Inside.")));
			anchor?.insertAfter(callout);
		}, { discrete: true });
	},
	remove(editor, next) {
		editor.update(() => {
			let blocks = $blocks();
			if (blocks.length < 4) return;
			pickOne(blocks, next)?.remove();
		}, { discrete: true });
	},
	/** Into or out of a callout: the block's ancestors change, not the block itself. */
	move(editor, next) {
		editor.update(() => {
			let block = pickOne($blocks(), next);
			let target = pickOne(
				$blocks().filter(node => node !== block && !block?.isParentOf(node)),
				next,
			);
			if (!block || !target) return;
			if ($isCalloutNode(target) && next() < 0.5) target.append(block);
			else if (next() < 0.5) target.insertBefore(block);
			else target.insertAfter(block);
		}, { discrete: true });
	},
	language(editor, next) {
		editor.update(() => {
			let code = pickOne($all().filter($isCodeBlockNode), next);
			if (!code) return;
			if (next() < 0.5) code.setLanguage(pickOne(["ts", "rust", "mermaid", "sql", ""], next)!);
			else code.setMeta(code.getMeta() ? "" : 'title="a.ts"');
		}, { discrete: true });
	},
	inline(editor, next) {
		editor.update(() => {
			let math = pickOne($all().filter($isMathNode), next);
			if ($isMathNode(math)) math.setInlineMath(!math.isInlineMath());
		}, { discrete: true });
	},
	heading(editor, next) {
		editor.update(() => {
			let callout = pickOne($all().filter($isCalloutNode), next);
			if (!$isCalloutNode(callout)) return;
			let choice = next();
			if (choice < 0.4) callout.setTitle(`${callout.getTitle()}!`);
			else if (choice < 0.7) {
				callout.setCalloutType(callout.getCalloutType() === "note" ? "warning" : "note");
			} else $setState(callout, calloutFoldState, $getState(callout, calloutFoldState) ? 0 : 1);
		}, { discrete: true });
	},
	paste(editor, next) {
		editor.update(() => {
			let anchor = pickOne($blocks().filter(node => $isRootNode(node.getParent())), next);
			let nodes = $createPlanNodes(parse(PASTE), { registry: REGISTRY });
			for (let node of nodes.toReversed()) anchor?.insertAfter(node);
		}, { discrete: true });
	},
	/** Several edits batched into one update, as a remote change or a paste-and-type can be. */
	batch(editor, next) {
		editor.update(() => {
			let texts = $all().filter($isTextNode);
			for (let count = 0; count < 3; count++) pickOne(texts, next)?.spliceText(0, 0, "y", false);
			pickOne($blocks(), next)?.insertAfter($createCodeBlockNode("rust", "fn batched() {}"));
		}, { discrete: true });
	},
	undo(editor) {
		editor.dispatchCommand(UNDO_COMMAND, undefined);
	},
	redo(editor) {
		editor.dispatchCommand(REDO_COMMAND, undefined);
	},
	/** A state read back from JSON: every node is new. */
	parsed(editor) {
		editor.setEditorState(
			editor.parseEditorState(JSON.stringify(editor.getEditorState().toJSON())),
		);
	},
};

let decisions = 0;

/** A one-question decision with an id of its own. */
function decision(prompt: string) {
	let id = `01K0N4TR8K7JGM4R1J7PW4R${String(decisions++).padStart(3, "0")}`;
	return {
		id,
		questions: [{
			id: `${id}Q`,
			header: "Rollout",
			prompt,
			multiple: false,
			options: [{ id: `${id}O`, label: "Canary" }],
		}],
	};
}

const DECISIONS: Record<string, Edit> = {
	/** At the top level, where it can join a run of decisions, or deep inside a callout. */
	ask(editor, next) {
		editor.update(() => {
			let card = $createQuestionnaireNode(decision("How should we deploy?") as never);
			let callout = pickOne($all().filter($isCalloutNode), next);
			if (callout && next() < 0.5) callout.append(card);
			else pickOne($blocks(), next)?.insertAfter(card);
		}, { discrete: true });
	},
	/** Two containers deep, where writing it, or taking it out, writes nothing at the top level. */
	nest(editor, next) {
		editor.update(() => {
			let outer = pickOne($all().filter($isCalloutNode), next);
			if (!outer) return;
			let inner = $createCalloutNode("", "note", "Inner");
			inner.append($createParagraphNode().append($createTextNode("Before the decision.")));
			inner.append($createQuestionnaireNode(decision("Which region first?") as never));
			outer.append(inner);
		}, { discrete: true });
	},
	reword(editor, next) {
		editor.update(() => {
			let card = pickOne($all().filter($isQuestionnaireNode), next);
			if (!$isQuestionnaireNode(card)) return;
			let value = card.getQuestionnaire();
			card.setQuestionnaire({
				...value,
				questions: value.questions.map(question => ({
					...question,
					prompt: `${question.prompt}?`,
				})),
			});
		}, { discrete: true });
	},
	withdraw(editor, next) {
		editor.update(() => {
			pickOne($all().filter($isQuestionnaireNode), next)?.remove();
		}, { discrete: true });
	},
	/** An empty paragraph between two decisions keeps them one run; typing in it splits it. */
	blank(editor, next) {
		editor.update(() => {
			let card = pickOne($all().filter($isQuestionnaireNode), next);
			card?.insertAfter($createParagraphNode());
		}, { discrete: true });
	},
};

describe("node list", () => {
	it(
		"gives the whole walk's list after every update, reusing exactly what is unchanged",
		async () => {
			for (let seed = 1; seed <= 10; seed++) {
				let next = random(seed);
				let { editor } = await browser(document(12));
				// A transform that writes a node while a whole state is put back, so the state's own marks
				// are not all there is: whatever it marks, the nodes the state changed stay unmarked.
				let putting = false;
				editor.registerNodeTransform(RootNode, root => {
					if (!putting) return;
					putting = false;
					root.getLastChild()?.markDirty();
				});
				let lists = [follow(editor, $block), follow(editor, $callout), follow(editor, $topLevel)];
				// Code, formulas and callouts from the start, so each list has something to keep.
				for (let list of lists) expect(list.lists.at(-1)!.length).toBeGreaterThan(3);
				let check = () => {
					for (let list of lists) list.check();
				};
				check();
				let names = Object.keys(EDITS);
				let earlier: EditorState[] = [];
				for (let step = 0; step < 150; step++) {
					let name = pickOne(names, next)!;
					try {
						EDITS[name]!(editor, next);
					} catch (err) {
						throw new Error(`seed ${seed}, step ${step}, ${name}: ${String(err)}`, { cause: err });
					}
					// Undo arrives from Yjs a microtask later.
					await Promise.resolve();
					try {
						check();
					} catch (err) {
						throw new Error(`seed ${seed}, step ${step}, after ${name}: ${String(err)}`, {
							cause: err,
						});
					}
					earlier.push(editor.getEditorState());
					if (next() < 0.03 && earlier.length > 5) {
						// A state from a few steps back, put back whole without being parsed.
						putting = true;
						editor.setEditorState(earlier.at(-5)!);
						putting = false;
						check();
					}
				}
				for (let list of lists) {
					expect(list.checked()).toBeGreaterThan(150);
					list.stop();
				}
			}
		},
		60_000,
	);

	it("reads only the edited block's ancestors and the root's children for a keystroke", async () => {
		let { editor } = await browser(document(80));
		let blocks = follow(editor, $block);
		let whole = blocks.stats.visited;
		let nodes = editor.getEditorState()._nodeMap.size;
		let topLevel = editor.getEditorState().read(() => $getRoot().getChildrenSize());
		let changes = blocks.lists.length;
		blocks.stats.visited = 0;
		for (let count = 0; count < 20; count++) {
			editor.update(() => {
				let paragraph = $getRoot().getChildren().filter(node =>
					node.getType() === "paragraph"
				)[40]!;
				let text = (paragraph as ElementNode).getFirstChild();
				if ($isTextNode(text)) text.spliceText(text.getTextContentSize(), 0, "x", true);
			}, { discrete: true });
			blocks.check();
		}
		// A keystroke in a paragraph changes no block, so nothing is handed to React.
		expect(blocks.lists.length).toBe(changes);
		expect(blocks.stats.whole).toBe(1);
		// Reading it whole visits every node; a keystroke visits the root, its children, and the
		// paragraph's own text, however much is inside the other blocks.
		expect(whole).toBe(nodes);
		expect(blocks.stats.visited / 20).toBeLessThanOrEqual(topLevel + 8);
		expect(blocks.stats.visited / 20).toBeLessThan(nodes / 3);
	});

	it("reads a block again when a keystroke lands in it, and hands over only that block anew", async () => {
		let { editor } = await browser(document(20));
		let blocks = follow(editor, $block);
		let before = blocks.lists.at(-1)!;
		let target = before[3]!;
		editor.update(() => {
			let code = $all().find(node => node.getKey() === target.key) as ElementNode;
			let text = code.getFirstChild();
			if ($isTextNode(text)) text.spliceText(0, 0, "// ", true);
		}, { discrete: true });
		blocks.check();
		let after = blocks.lists.at(-1)!;
		expect(after[3]!.source).toBe(`// ${target.source}`);
		expect(after.filter((item, index) => item !== before[index])).toEqual([after[3]!]);
	});

	it(
		"keeps the decisions store reading what a whole read would, skipping prose keystrokes",
		async () => {
			for (let seed = 1; seed <= 8; seed++) {
				let next = random(100 + seed);
				let { editor } = await browser(document(8));
				let store = new QuestionnaireStore();
				store.attach(editor);
				store.setDocumentSynced(true);
				await new Promise(resolve => setTimeout(resolve, 0));
				// As QuestionnaireObserver wires it.
				store.readDocument(editor);
				editor.registerUpdateListener(update => store.readDocument(editor, update));
				let edits = { ...EDITS, ...DECISIONS };
				// Decisions' own edits as often as all the rest together.
				let names = [...Object.keys(EDITS), ...Array(4).fill(Object.keys(DECISIONS)).flat()];
				let earlier: EditorState[] = [];
				for (let step = 0; step < 150; step++) {
					let name = pickOne(names, next)!;
					edits[name]!(editor, next);
					await Promise.resolve();
					earlier.push(editor.getEditorState());
					if (next() < 0.05 && earlier.length > 5) {
						name = "a state put back";
						editor.setEditorState(earlier.at(-5)!);
					}
					let expected = editor.getEditorState().read(collectPlanState);
					try {
						expect(store.snapshot()).toEqual(expected.entries);
						expect(store.contentSnapshot()).toBe(expected.hasPlanContent);
						for (let { id } of expected.entries) {
							expect(store.runOf(id) ?? null).toEqual(
								expected.runs.find(run => run.includes(id)) ?? null,
							);
						}
					} catch (err) {
						throw new Error(`seed ${seed}, step ${step}, after ${name}: ${String(err)}`, {
							cause: err,
						});
					}
				}
			}
		},
		60_000,
	);

	it("reads the decisions store again for nothing but prose typed into", async () => {
		let { editor } = await browser(`${document(8)}\n<Questionnaire id="01K0N4TR8K7JGM4R1J7PW4R8YJ">
<Question id="01K0N4V4E7Y6P4MJ5WD8XZF3B2" header="Rollout" prompt="How should we deploy?" multiple="false">
<Option id="01K0N4W3B7P27CBAEC7A8C8WEA" label="Canary" />
</Question>
</Questionnaire>
`);
		let store = new QuestionnaireStore();
		store.attach(editor);
		store.setDocumentSynced(true);
		await new Promise(resolve => setTimeout(resolve, 0));
		store.readDocument(editor);
		editor.registerUpdateListener(update => store.readDocument(editor, update));
		let reads = 0;
		let set = store.set.bind(store);
		store.set = value => {
			reads++;
			set(value);
		};
		for (let count = 0; count < 10; count++) EDITS.type!(editor, random(count));
		expect(reads).toBe(0);
		DECISIONS.reword!(editor, random(1));
		expect(reads).toBe(1);
		expect(store.snapshot()[0]!.value.questions[0]!.prompt).toBe("How should we deploy??");
	});

	it("sees the last block of the top level go", async () => {
		let { editor } = await browser("Only prose.");
		let store = new QuestionnaireStore();
		store.attach(editor);
		store.setDocumentSynced(true);
		await new Promise(resolve => setTimeout(resolve, 0));
		store.readDocument(editor);
		editor.registerUpdateListener(update => store.readDocument(editor, update));
		expect(store.contentSnapshot()).toBe(true);
		editor.update(() => $getRoot().getFirstChild()?.remove(), { discrete: true });
		expect(store.contentSnapshot()).toBe(false);
	});
});
