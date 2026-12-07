/**
 * What the agent and the Planner's jobs read of the live document, its blocks and its title, comes
 * from what the document's conversion already parsed and hashed: exactly what parsing its MDX gives,
 * without parsing it again for each read.
 */

import { describe, expect, it, spyOn } from "bun:test";
import * as dialect from "@chopin/dialect";
import * as dialectParse from "@chopin/dialect/parse";
import { $getRoot, $isParagraphNode, $isTextNode } from "lexical";
import * as Y from "yjs";

import * as edit from "./edit";
import * as Room from "./room";
import * as Service from "./service";
import { PROMPT_FOR } from "../conversation-plan/job-prompts";
import { openPlan } from "../testing/plan";

import type { ConversationPlan } from "@chopin/protocol";
import type { Socket } from "../wire";

const BLOCKS = [
	"# Title",
	"Plain words in a paragraph.",
	"Some *emphasis*, **strength** and `code`.",
	"A [link](https://example.com/a) in prose.",
	"- One\n- Two",
	"1. First\n2. Second",
	"> Quoted words.",
	"| Name | Note |\n| ---- | ---- |\n| a    | b    |",
	"```\nplain code\n```",
	"## Section",
	"Another paragraph, after the section.",
];

/** A deterministic stream of numbers in [0, 1), so a failing seed can be run again. */
function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state * 1_664_525 + 1_013_904_223) >>> 0;
		return state / 2 ** 32;
	};
}

/** Calls to parse MDX, which reach the dialect's `parse` however the server imports it. */
function parses() {
	let spy = spyOn(dialectParse, "parse");
	return { count: () => spy.mock.calls.length, restore: () => spy.mockRestore() };
}

/** A plan open on `source`, and a browser typing words into its paragraphs as batches. */
async function typing(source: string) {
	let context = await openPlan(source);
	let { plan } = context;
	let peer = await Room.restore(
		plan.document.epoch,
		Y.encodeStateAsUpdate(plan.document.doc),
		Service.source(plan),
		[],
	);
	let ws = {
		data: { room: plan.id, handle: "mona", client: "client", canEdit: true },
		send() {},
		publish() {},
		close() {},
	} as unknown as Socket;
	let count = 0;
	/** Types `word` at the end of the `which`th paragraph of plain text, as one batch. */
	let type = async (which: number, word: string) => {
		let updates: Uint8Array[] = [];
		let take = (update: Uint8Array) => updates.push(update);
		peer.doc.on("update", take);
		try {
			peer.editor.update(() => {
				let texts = $getRoot().getChildren().filter($isParagraphNode).flatMap(paragraph => {
					let last = paragraph.getLastChild();
					return $isTextNode(last) && last.getFormat() === 0 ? [last] : [];
				});
				let text = texts[which % texts.length];
				text?.setTextContent(`${text.getTextContent()} ${word}`);
			}, { discrete: true });
			await Room.settle();
		} finally {
			peer.doc.off("update", take);
		}
		if (updates.length === 0) return;
		count++;
		Service.submit(plan, ws, {
			kind: "plan:update",
			ts: 0,
			rid: `request-${count}`,
			id: `update-${count}`,
			epoch: plan.document.epoch,
			update: Buffer.from(Y.mergeUpdates(updates)).toString("base64"),
		});
		await Service.drain(plan);
	};
	return { ...context, type, close: () => Service.close(plan) };
}

describe("the live document's outline", () => {
	it(
		"is the outline parsing its MDX gives, and parses nothing its commits haven't already",
		async () => {
			for (let seed = 1; seed <= 6; seed++) {
				let next = random(seed);
				let pick = <T>(items: readonly T[]) => items[Math.floor(next() * items.length)]!;
				let source = Array.from({ length: 4 + Math.floor(next() * 6) }, () => pick(BLOCKS))
					.join("\n\n") + "\n";
				let { plan, type, close } = await typing(source);
				try {
					for (let step = 0; step < 5; step++) {
						let parsed = edit.outline(plan, Service.source(plan));
						let counted = parses();
						let live: edit.Block[];
						try {
							live = edit.outline(plan);
							let first = counted.count();
							edit.outline(plan);
							// Just opened, a document is parsed once when first read; after a batch, its commit
							// has parsed it already.
							expect({ seed, step, first, again: counted.count() - first }).toEqual({
								seed,
								step,
								first: step === 0 ? Math.min(first, 1) : 0,
								again: 0,
							});
						} finally {
							counted.restore();
						}
						expect({ seed, step, live }).toEqual({ seed, step, live: parsed });
						await type(Math.floor(next() * 10), `word${step}`);
					}
				} finally {
					await close();
				}
			}
		},
		60_000,
	);

	it(
		"puts each block on the lines parsing its MDX does, and parses nothing its commits haven't already",
		async () => {
			for (let seed = 1; seed <= 6; seed++) {
				let next = random(seed);
				let pick = <T>(items: readonly T[]) => items[Math.floor(next() * items.length)]!;
				let source = Array.from({ length: 4 + Math.floor(next() * 6) }, () => pick(BLOCKS))
					.join("\n\n") + "\n";
				let { plan, type, close } = await typing(source);
				try {
					for (let step = 0; step < 5; step++) {
						let parsed = dialectParse.parse(Service.source(plan)).children.map(node => ({
							start: node.position!.start.line,
							end: node.position!.end.line,
							type: node.type,
						}));
						let counted = parses();
						let live: Array<{ start: number; end: number; type: string }>;
						try {
							live = Room.blockLines(plan.document).map(({ start, end, node }) => ({
								start,
								end,
								type: node.type,
							}));
							// Just opened, a document is parsed once when first read; after a batch, its commit
							// has parsed it already.
							expect({ seed, step, parses: counted.count() }).toEqual({
								seed,
								step,
								parses: step === 0 ? Math.min(counted.count(), 1) : 0,
							});
						} finally {
							counted.restore();
						}
						expect({ seed, step, live }).toEqual({ seed, step, live: parsed });
						await type(Math.floor(next() * 10), next() < 0.3 ? `word${step}\nmore` : `word${step}`);
					}
				} finally {
					await close();
				}
			}
		},
		60_000,
	);

	it("counts a carriage return a code block keeps as the line ending parsing reads it as", async () => {
		let { plan, type, close } = await typing(
			"# Title\n\nPlain words.\n\n```\none\rtwo\r\nthree\n```\n\nMore plain words.\n\n## Section\n",
		);
		try {
			expect(Service.source(plan)).toContain("one\rtwo\r\nthree");
			await type(0, "typed");
			let parsed = dialectParse.parse(Service.source(plan)).children.map(node => ({
				start: node.position!.start.line,
				end: node.position!.end.line,
			}));
			let live = Room.blockLines(plan.document).map(({ start, end }) => ({ start, end }));
			expect(live).toEqual(parsed);
		} finally {
			await close();
		}
	});
});

describe("the Planner's heading job", () => {
	it(
		"reads the title and outline as parsing the document does, and parses it at most once",
		async () => {
			let { plan, close } = await typing(
				"# Release *plan*\n\nPlain words.\n\n## Section\n\n- One\n- Two\n",
			);
			try {
				let source = Service.source(plan);
				let title = dialect.documentTitleText(dialect.parse(source));
				expect(title).toBe("Release plan");
				let blocks = edit.outline(plan, source);
				let counted = parses();
				let prompt: string;
				try {
					let job = undefined as unknown as ConversationPlan.Job;
					prompt = PROMPT_FOR.heading!(plan, job);
					let first = counted.count();
					expect(PROMPT_FOR.heading!(plan, job)).toBe(prompt);
					// Just opened, the document is parsed once when first read, and then not again.
					expect({ first: Math.min(first, 1), again: counted.count() - first }).toEqual({
						first,
						again: 0,
					});
				} finally {
					counted.restore();
				}
				expect(prompt).toContain(`Current authored title (data): ${JSON.stringify(title)}`);
				for (let block of blocks) {
					expect(prompt).toContain(`${block.index} ${block.type} ${block.digest} `);
				}
			} finally {
				await close();
			}
		},
		20_000,
	);
});
