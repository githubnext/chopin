import { describe, expect, it } from "bun:test";

import {
	displayText,
	duration,
	group,
	rowsOf,
	summarize,
	toolGlyph,
	toolKind,
	toolKinds,
	waitingCards,
	waitingPrompts,
	waitingText,
	workPhase,
	workSummaryLabel,
	workTime,
} from "./model";

import type { Chat } from "@chopin/protocol";

function entry(id: string, author: Chat.Author, text = id): Chat.Entry {
	return { id, author, text, ts: 1_700_000_000 };
}

function working(entryOffset = 1) {
	return { id: "turn-1", started: 1_700_000_001, entryOffset };
}

function running(name: string): Chat.Activity[] {
	return [{ id: "tool", name, status: "running" }];
}

function reference(): Chat.Reference {
	return {
		id: "reference-one",
		kind: "document",
		channelId: "channel-one",
		start: 4,
		end: 9,
		label: "#Plan",
		href: "/documents/octo-org/score/plan",
		repositoryId: "repository-one",
		observedRevision: 3,
		observedSourceHash: "sha256:plan",
	};
}

/** A read of the plan, done or still running. */
function read(id: string, status: Chat.Activity["status"] = "done"): Chat.Activity[] {
	return [{ id, name: "read_plan", status }];
}

/**
 * A turn as the server files it: each tool call made after words on an entry of its own, and its
 * blocks of words between them, an empty block and a block of whitespace among them.
 */
function blocksTurn(ending: Chat.Entry[] = []): Chat.Entry[] {
	return [
		entry("prompt", { kind: "member", handle: "ana" }, "@chopin probe it"),
		{ ...entry("first-read", { kind: "agent" }, ""), tools: read("read-1") },
		entry("probe", { kind: "agent" }, "Probe the associated-future-type design."),
		{ ...entry("second-read", { kind: "agent" }, ""), tools: read("read-2") },
		entry("empty-block", { kind: "agent" }, ""),
		{ ...entry("third-read", { kind: "agent" }, ""), tools: read("read-3") },
		entry("blank-block", { kind: "agent" }, " \n\n"),
		{ ...entry("fourth-read", { kind: "agent" }, ""), tools: read("read-4") },
		entry("final", { kind: "agent" }, "Now the final mutation run with the robust check."),
		...ending,
	];
}

/** The messages each group draws a row for, by id. */
function rowIds(groups: ReturnType<typeof group>): string[][] {
	return groups.map(item =>
		item.kind === "messages" ? item.messages.map(message => message.id) : []
	);
}

describe("transcript groups", () => {
	it("adds one temporary Planner message while a turn has no response", () => {
		expect(group([], working())).toEqual([{
			kind: "messages",
			author: { kind: "agent" },
			messages: [{
				id: "turn-1",
				author: { kind: "agent" },
				text: "",
				ts: 1_700_000_001,
				working: true,
			}],
		}]);
	});

	it("replaces the temporary Planner message when a response arrives", () => {
		let result = group([entry("a1", { kind: "agent" }, "I found it.")]);

		expect(result).toMatchObject([{
			kind: "messages",
			messages: [{ id: "a1", text: "I found it." }],
		}]);
		expect(JSON.stringify(result)).not.toContain('"working":true');
	});

	it("does not keep a temporary Planner message after a turn stops", () => {
		expect(group([])).toEqual([]);
	});

	it("puts consecutive messages from one author in one group", () => {
		let result = group([
			entry("m1", { kind: "member", handle: "ana" }),
			entry("m2", { kind: "member", handle: "ana" }),
			entry("m3", { kind: "agent" }),
		]);

		expect(result).toHaveLength(2);
		expect(result[0]).toMatchObject({
			kind: "messages",
			messages: [{ id: "m1" }, { id: "m2" }],
		});
	});

	it("starts a new group when a system line interrupts an author", () => {
		let result = group([
			entry("m1", { kind: "member", handle: "ana" }),
			entry("s1", { kind: "system" }),
			entry("m2", { kind: "member", handle: "ana" }),
		]);

		expect(result.map(item => item.kind)).toEqual(["messages", "system", "messages"]);
	});

	it("keeps the document a system line says the Planner created", () => {
		let created = {
			channelId: "0f5b2c1e-8d3a-5b6f-9a21-7c4e5d6f7a8b",
			title: "Settings page",
			path: "/documents/octo/app/settings-page",
		};
		expect(group([
			{
				...entry("line", { kind: "system" }, "chopin created Settings page for @ana."),
				document: created,
			},
		])).toEqual([{
			kind: "system",
			id: "line",
			text: "chopin created Settings page for @ana.",
			ts: 1_700_000_000,
			decision: undefined,
			document: created,
		}]);
	});

	it("keeps when a build's line says it can run again, for the reader's clock", () => {
		let retryAt = Date.UTC(2026, 11, 3, 15, 45);
		expect(group([
			{
				...entry(
					"end",
					{ kind: "system" },
					"Build failed: Its AI provider's rate limit was reached.",
				),
				retryAt,
			},
		])).toEqual([{
			kind: "system",
			id: "end",
			text: "Build failed: Its AI provider's rate limit was reached.",
			ts: 1_700_000_000,
			decision: undefined,
			retryAt,
		}]);
	});

	it("omits routine decision activity without splitting a speaker's messages", () => {
		let activity: Chat.Entry = {
			...entry("activity", { kind: "system" }, "chopin updated the passage for Auth"),
			decision: { kind: "activity", questionnaireId: "Q", label: "Auth" },
		};
		let result = group([
			entry("m1", { kind: "member", handle: "ana" }),
			activity,
			entry("m2", { kind: "member", handle: "ana" }),
		]);

		expect(result).toMatchObject([{
			kind: "messages",
			messages: [{ id: "m1" }, { id: "m2" }],
		}]);
		expect(result).toHaveLength(1);
	});

	it.each(["@sam joined", "@sam left", "Chopin connected", "Chopin disconnected"])(
		"omits the routine presence notice %s but preserves messages quoting it",
		text => {
			let result = group([
				entry("presence", { kind: "system" }, text),
				entry("member", { kind: "member", handle: "ana" }, text),
				entry("agent", { kind: "agent" }, text),
			]);
			expect(result.map(item => item.kind)).toEqual(["messages", "messages"]);
		},
	);

	it.each([
		"@alice asked @bob about Auth",
		"Decision paused pending verification: Auth",
	])("keeps actionable decision activity: %s", text => {
		let activity: Chat.Entry = {
			...entry("activity", { kind: "system" }, text),
			decision: { kind: "activity", questionnaireId: "Q", label: "Auth" },
		};
		expect(group([activity])).toMatchObject([{ kind: "system", text }]);
	});

	it("carries persisted references through entries", () => {
		let sent = { ...entry("m1", { kind: "member", handle: "ana" }), references: [reference()] };

		expect(group([sent])).toMatchObject([
			{ kind: "messages", messages: [{ id: "m1", references: [{ id: "reference-one" }] }] },
		]);
	});

	it("promotes current tool activity without duplicating the work row", () => {
		let result = group(
			[
				{
					...entry("old", { kind: "agent" }, ""),
					ts: 1_699_999_999,
					tools: [{ id: "old-tool", name: "read_plan", status: "running" }],
				},
				entry("prompt", { kind: "member", handle: "ana" }),
				{
					...entry("current", { kind: "agent" }, ""),
					ts: 1_700_000_001,
					tools: [{ id: "new-tool", name: "edit_plan", status: "running" }],
				},
			],
			working(2),
		);

		expect(result).toMatchObject([
			{ kind: "messages", messages: [{ id: "old" }] },
			{ kind: "messages", messages: [{ id: "prompt" }] },
			{ kind: "messages", messages: [{ id: "current", working: true }] },
		]);
		expect(JSON.stringify(result[0])).not.toContain('"working":true');
		expect(JSON.stringify(result).match(/"working":true/g)).toHaveLength(1);
	});

	it("does not promote historical activity from the same second as a new turn", () => {
		let result = group(
			[
				{
					...entry("old", { kind: "agent" }, ""),
					ts: 1_700_000_001,
					tools: [{ id: "old-tool", name: "read_plan", status: "running" }],
				},
				{ ...entry("prompt", { kind: "member", handle: "ana" }), ts: 1_700_000_001 },
				{ ...entry("room", { kind: "member", handle: "sam" }), ts: 1_700_000_001 },
				{
					...entry("current", { kind: "agent" }, ""),
					ts: 1_700_000_001,
					tools: [{ id: "current-tool", name: "edit_plan", status: "running" }],
				},
			],
			working(2),
		);

		expect(result.at(-1)).toMatchObject({
			kind: "messages",
			messages: [{ id: "current", working: true, tools: [{ id: "current-tool" }] }],
		});
		expect(JSON.stringify(result[0])).not.toContain('"working":true');
	});

	it("uses streamed prose as the active row instead of adding a second one", () => {
		let result = group(
			[
				entry("prompt", { kind: "member", handle: "ana" }),
				{
					...entry("answer", { kind: "agent" }, "I found it."),
					ts: 1_700_000_001,
					streaming: true,
				},
			],
			working(),
		);

		expect(result.at(-1)).toMatchObject({
			kind: "messages",
			messages: [{ id: "answer", working: true, streaming: true }],
		});
		expect(JSON.stringify(result)).not.toContain('"id":"turn-1"');
	});

	it("keeps active work on its first entry as later tool entries arrive", () => {
		let result = group(
			[
				entry("prompt", { kind: "member", handle: "ana" }),
				{
					...entry("first-tool", { kind: "agent" }, ""),
					ts: 1_700_000_001,
					tools: [{ id: "read", name: "read_plan", status: "done" }],
				},
				{ ...entry("response", { kind: "agent" }, "I found it."), ts: 1_700_000_002 },
				{
					...entry("later-tool", { kind: "agent" }, ""),
					ts: 1_700_000_003,
					tools: [{ id: "edit", name: "edit_plan", status: "running" }],
				},
			],
			working(),
		);
		let messages = result.flatMap(item => item.kind === "messages" ? item.messages : []);

		expect(messages.find(item => item.id === "first-tool")).toMatchObject({
			working: true,
			tools: [{ id: "read" }, { id: "edit" }],
		});
		expect(messages.find(item => item.id === "later-tool")?.tools).toBeUndefined();
		expect(messages.filter(item => item.working)).toHaveLength(1);

		let completed = group(
			[
				entry("prompt", { kind: "member", handle: "ana" }),
				{
					...entry("first-tool", { kind: "agent" }, ""),
					ts: 1_700_000_001,
					tools: [{ id: "read", name: "read_plan", status: "done" }],
				},
				{
					...entry("later-tool", { kind: "agent" }, ""),
					ts: 1_700_000_003,
					tools: [{ id: "edit", name: "edit_plan", status: "running" }],
				},
			],
			undefined,
			[{
				turnId: "turn-1",
				entryOffset: 1,
				endOffset: 3,
				anchorId: "first-tool",
			}],
		);
		let completedMessages = completed.flatMap(item =>
			item.kind === "messages" ? item.messages : []
		);
		expect(completedMessages.find(item => item.id === "first-tool")?.tools).toMatchObject([
			{ id: "read" },
			{ id: "edit" },
		]);
		expect(completedMessages.find(item => item.id === "later-tool")?.tools).toBeUndefined();
	});

	it("keeps completed tools on earlier prose when a later entry owns the call", () => {
		let entries = [
			entry("prompt", { kind: "member", handle: "ana" }),
			entry("prose", { kind: "agent" }, "I will inspect this."),
			{
				...entry("tool-entry", { kind: "agent" }, ""),
				tools: [{ id: "read", name: "read_plan", status: "done" as const }],
			},
		];
		let retained = [{
			turnId: "turn-1",
			entryOffset: 1,
			endOffset: 3,
			anchorId: "prose",
		}];
		let messages = group(entries, undefined, retained).flatMap(item =>
			item.kind === "messages" ? item.messages : []
		);
		expect(messages.find(item => item.id === "prose")?.tools).toMatchObject([{ id: "read" }]);
		expect(messages.find(item => item.id === "tool-entry")?.tools).toBeUndefined();
	});

	describe("a turn's words between its tool steps", () => {
		it("draws a row only for the work and each block with words while the turn works", () => {
			let entries = blocksTurn([
				{ ...entry("last-read", { kind: "agent" }, ""), tools: read("read-5", "running") },
			]);
			let groups = group(entries, working());

			expect(rowIds(groups)).toEqual([["prompt"], ["first-read", "probe", "final"]]);
			let work = groups[1]?.kind === "messages" ? groups[1].messages[0] : undefined;
			expect(work?.working).toBe(true);
			expect(work?.tools?.map(tool => tool.id)).toEqual([
				"read-1",
				"read-2",
				"read-3",
				"read-4",
				"read-5",
			]);
		});

		it("draws no row under one block of words for the step after it", () => {
			let entries = [
				...blocksTurn().slice(0, 3),
				{ ...entry("last-read", { kind: "agent" }, ""), tools: read("read-5") },
			];

			expect(rowIds(group(entries, working()))).toEqual([["prompt"], ["first-read", "probe"]]);
		});

		it("draws the same rows once the turn has ended", () => {
			let entries = blocksTurn([
				{ ...entry("last-read", { kind: "agent" }, ""), tools: read("read-5") },
			]);
			let completed = [{
				turnId: "turn-1",
				entryOffset: 1,
				endOffset: entries.length,
				anchorId: "first-read",
			}];

			expect(rowIds(group(entries, undefined, completed))).toEqual([
				["prompt"],
				["first-read", "probe", "final"],
			]);
			expect(rowIds(group(entries, undefined, [], completed[0]))).toEqual([
				["prompt"],
				["first-read", "probe", "final"],
			]);
		});

		it("draws no row for a block of no words outside a turn, and keeps the rows around it one group", () => {
			let groups = group([
				entry("m1", { kind: "member", handle: "ana" }),
				entry("blank", { kind: "agent" }, "\n"),
				entry("m2", { kind: "member", handle: "ana" }),
			]);

			expect(rowIds(groups)).toEqual([["m1", "m2"]]);
		});

		it("draws no row for a block of Markdown's marks alone, which Chat draws nothing of", () => {
			let groups = group([
				entry("probe", { kind: "agent" }, "Probe the associated-future-type design."),
				...["---", "***", "** **", "#", "> ", "[]()"].map((marks, index) =>
					entry(`marks-${index}`, { kind: "agent" }, marks)
				),
				entry("ellipsis", { kind: "agent" }, "..."),
				entry("emoji", { kind: "agent" }, "🎉"),
			]);

			expect(rowIds(groups)).toEqual([["probe", "ellipsis", "emoji"]]);
		});

		it("keeps a row of no words that shows images, files or reactions", () => {
			let image: Chat.Image = { src: "/images/cap.png", width: 640, height: 480 };
			let attachment: Chat.Attachment = {
				id: "file",
				name: "notes.txt",
				kind: "file",
				mimeType: "text/plain",
				size: 12,
			};
			let groups = group([
				{ ...entry("pictured", { kind: "agent" }, ""), images: [image] },
				{
					...entry("refused", { kind: "agent" }, " "),
					refusedImages: [{ before: 0, reason: "Image couldn't be shown: it was too large." }],
				},
				{ ...entry("filed", { kind: "agent" }, ""), attachments: [attachment] },
				{
					...entry("reacted", { kind: "agent" }, ""),
					reactions: [{ emoji: "✅", handles: ["ana"] }],
				},
			]);

			expect(rowIds(groups)).toEqual([["pictured", "refused", "filed", "reacted"]]);
		});

		it("reads a block as Chat's Markdown draws it: definitions draw nothing, and code, tables, lists and images draw", () => {
			let blocks = {
				definition: "[foo]: https://example.com",
				label: "[^1]: https://example.com",
				"empty-reference": "[][b]\n\n[b]: https://example.com",
				"blank-link": "[ ](https://example.com)",
				fence: "```\n```",
				"blank-fence": "```\n   \n```",
				"blank-code": "` `",
				table: "| |\n| - |",
				image: "![](/) ",
				"emoji-image": "![🎉](/)",
				bullet: "-",
				star: "* ",
				task: "- [ ] []()",
			};
			let groups = group(
				Object.entries(blocks).map(([id, text]) => entry(id, { kind: "agent" }, text)),
			);

			expect(rowIds(groups)).toEqual([[
				"fence",
				"blank-fence",
				"blank-code",
				"table",
				"image",
				"emoji-image",
				"bullet",
				"star",
				"task",
			]]);
		});

		it("decides that blank text draws nothing without reading it as Markdown", () => {
			// Every step a turn files after its words is a blank entry, and grouping runs on each
			// streamed delta, so blank text costs no more than words do.
			let entries = (text: string) =>
				Array.from({ length: 4_000 }, (_, index) => entry(`e${index}`, { kind: "agent" }, text));
			let fastest = (text: string) => {
				let rows = entries(text);
				let best = Infinity;
				for (let run = 0; run < 3; run++) {
					let start = performance.now();
					group(rows);
					best = Math.min(best, performance.now() - start);
				}
				return best;
			};
			let words = fastest("words");
			expect(fastest("")).toBeLessThan(words * 4 + 5);
			expect(fastest(" \n\n")).toBeLessThan(words * 4 + 5);
		});
	});

	describe("what points into the transcript", () => {
		it("draws a thread's root, whatever its text, with the row its summary is on", () => {
			let entries = [
				entry("probe", { kind: "agent" }, "Probe the associated-future-type design."),
				entry("root", { kind: "agent" }, "\n"),
				entry("rule", { kind: "agent" }, "---"),
			];

			expect(rowIds(group(entries, undefined, [], undefined, [], {
				threads: new Set(["root", "rule"]),
			}))).toEqual([["probe", "root", "rule"]]);
			expect(rowIds(group(entries))).toEqual([["probe"]]);
		});

		it("draws a row of no words by the reactions this browser shows on it, pending ones included", () => {
			let entries = [
				entry("probe", { kind: "agent" }, "Probe the associated-future-type design."),
				{
					...entry("taken-back", { kind: "agent" }, ""),
					reactions: [{ emoji: "✅", handles: ["ana"] }],
				},
				entry("reacting", { kind: "agent" }, ""),
			];

			expect(rowIds(group(entries, undefined, [], undefined, [], {
				reactions: new Map([["taken-back", false], ["reacting", true]]),
			}))).toEqual([["probe", "reacting"]]);
		});

		it("finds the row each entry is drawn at: its own, or the nearest drawn one before it", () => {
			let entries = [
				entry("blank-first", { kind: "agent" }, ""),
				entry("prompt", { kind: "member", handle: "ana" }, "@chopin probe it"),
				{ ...entry("first-read", { kind: "agent" }, ""), tools: read("read-1") },
				entry("probe", { kind: "agent" }, "Probe the associated-future-type design."),
				{ ...entry("second-read", { kind: "agent" }, ""), tools: read("read-2") },
				entry("rule", { kind: "agent" }, "---"),
				entry("joined", { kind: "system" }, "@sam joined"),
			];
			let completed = [{
				turnId: "turn-1",
				entryOffset: 2,
				endOffset: 6,
				anchorId: "first-read",
			}];
			let rows = rowsOf(entries, group(entries, undefined, completed));

			expect(Object.fromEntries(rows)).toEqual({
				"blank-first": null,
				prompt: "prompt",
				"first-read": "first-read",
				probe: "probe",
				"second-read": "probe",
				rule: "probe",
				joined: "probe",
			});
		});

		it("draws a turn's work on the entry that holds its tools, not on a blank or ruled block before it", () => {
			let entries = [
				entry("prompt", { kind: "member", handle: "ana" }, "@chopin probe it"),
				{ ...entry("blank", { kind: "agent" }, "\n"), streaming: true },
				{ ...entry("rule", { kind: "agent" }, "---"), ts: 1_700_000_001 },
				{ ...entry("first-read", { kind: "agent" }, ""), tools: read("read-1") },
			];
			let groups = group(entries, working());

			expect(rowIds(groups)).toEqual([["prompt"], ["first-read"]]);
			expect(groups[1]).toMatchObject({ messages: [{ id: "first-read", working: true }] });
		});

		let streamed = (text: string) =>
			group([
				entry("prompt", { kind: "member", handle: "ana" }, "@chopin explain it"),
				{ ...entry("reply", { kind: "agent" }, text), streaming: true },
			], working());

		it.each([
			["a link", "[model.ts](apps/web/src/chat/model.ts) now drops"],
			["a bold link", "**[PR #1089](https://github.com/githubnext/chopin/pull/1089) fixes"],
			["a task list", "- [x] First item\n- [ ] Second"],
			["code holding brackets", "`[a, b]` is a tuple"],
			["an angle-bracketed type", "<Questionnaire> renders"],
		])(
			"draws a turn's work on a reply that opens with %s as it streams in, on one row",
			(_, text) => {
				let groups = streamed(text);

				expect(rowIds(groups)).toEqual([["prompt"], ["reply"]]);
				expect(groups[1]).toMatchObject({ messages: [{ id: "reply", working: true }] });
			},
		);

		it.each([
			["a link whose address has not begun", "[model.ts"],
			["a definition", "[x]: http://a"],
			["a character reference", "&nbsp;"],
			["what may yet be a rule", "- -"],
			["a link label that escapes its bracket", "[a\\]("],
		])(
			"waits for a reply that opens with %s to settle before drawing the work on it",
			(_, text) => {
				let working = streamed(text).flatMap(item =>
					item.kind === "messages" ? item.messages.filter(message => message.working) : []
				);

				expect(working.map(message => message.id)).toEqual(["turn-1"]);
			},
		);
	});

	it("keeps one inspectable work anchor while its connection is offline", () => {
		let entries = [
			entry("prompt", { kind: "member", handle: "ana" }),
			entry("prose", { kind: "agent" }, "I will inspect this."),
			{
				...entry("tool-entry", { kind: "agent" }, ""),
				tools: [{ id: "read", name: "read_plan", status: "running" as const }],
			},
		];
		let suspended = {
			turnId: "turn-1",
			entryOffset: 1,
			endOffset: 3,
			anchorId: "prose",
		};
		let messages = group(entries, undefined, [], suspended).flatMap(item =>
			item.kind === "messages" ? item.messages : []
		);
		expect(messages.find(item => item.id === "prose")).toMatchObject({
			workDisconnected: true,
			tools: [{ id: "read" }],
		});
		expect(messages.find(item => item.id === "tool-entry")?.tools).toBeUndefined();
	});
});

describe("rail copy", () => {
	it("removes addressing symbols while leaving email addresses alone", () => {
		expect(displayText("@chopin ask @sam; email me@site.dev"))
			.toBe("ask sam; email me@site.dev");
		expect(displayText("@Chopin ask @Hubot-Bot and @mona_acme"))
			.toBe("ask Hubot-Bot and mona_acme");
	});

	it("formats durations in whole units", () => {
		expect([duration(23), duration(999), duration(999.6), duration(1_000)])
			.toEqual(["23ms", "999ms", "1s", "1s"]);
		expect([duration(1_499), duration(1_500), duration(9_200), duration(59_400)])
			.toEqual(["1s", "2s", "9s", "59s"]);
		expect([duration(59_600), duration(60_000), duration(89_000), duration(90_000)])
			.toEqual(["1m", "1m", "1m", "2m"]);
		expect(duration(12 * 60_000 + 20_000)).toBe("12m");
	});

	it("times a turn from its first start to its last finish", () => {
		expect(workTime([
			{ id: "t1", name: "read_plan", status: "done", startedAt: 1_000, took: 40 },
			{ id: "t2", name: "edit_plan", status: "done", startedAt: 2_500, took: 500 },
			{ id: "t3", name: "edit_plan", status: "running", startedAt: 3_500 },
		])).toBe(2_000);
		expect(workTime([
			{ id: "t1", name: "read_plan", status: "done", took: 38 },
			{ id: "t2", name: "edit_plan", status: "done", took: 1_200 },
		])).toBe(1_238);
		expect(workTime([{ id: "t1", name: "read_plan", status: "running" }])).toBe(0);
	});
});

describe("work progression", () => {
	it("derives each active stage from real tool and stream events", () => {
		expect(workPhase([], false, true)).toBe("Getting oriented");
		expect(workPhase(running("read_plan"), false, true)).toBe("Gathering context");
		expect(workPhase(running("list_files"), false, true)).toBe("Gathering context");
		expect(workPhase(running("search_code"), false, true)).toBe("Gathering context");
		expect(workPhase(running("ask"), false, true)).toBe("Waiting for an answer");
		expect(workPhase(running("edit_plan"), false, true)).toBe("Making changes");
		expect(workPhase(running("create_anchor"), false, true)).toBe("Making changes");
		expect(workPhase(running("run_tests"), false, true)).toBe("Working through the request");
		expect(workPhase([], true, true)).toBe("Writing a response");
		expect(workPhase(running("read_plan"), true, true)).toBe("Gathering context");
		expect(workPhase([{ id: "tool", name: "read_plan", status: "done" }], false, true))
			.toBe("Reviewing the next step");
		expect(workPhase([], false, false)).toBeUndefined();
	});

	it("counts finished and interrupted actions without claiming turn duration", () => {
		let tools: Chat.Activity[] = [
			{ id: "t1", name: "read_file", status: "done", took: 38 },
			{ id: "t2", name: "edit_plan", status: "failed", took: 1_200 },
			{ id: "t3", name: "ask", status: "running" },
		];
		expect(summarize(tools, true)).toEqual({
			count: 3,
			finished: 2,
			failures: 1,
			interrupted: 0,
		});
		expect(summarize(tools, false)).toEqual({
			count: 3,
			finished: 2,
			failures: 1,
			interrupted: 1,
		});
	});

	it("groups finished tools into glyph kinds in order of first use", () => {
		let tools: Chat.Activity[] = [
			{ id: "t1", name: "read_plan", status: "done" },
			{ id: "t2", name: "pull_request_read", status: "failed" },
			{ id: "t3", name: "read_child", status: "done" },
			{ id: "t4", name: "edit_plan", status: "done" },
		];
		expect(toolKinds(tools)).toEqual([
			{ glyph: "page", failed: false },
			{ glyph: "pull-request", failed: true },
			{ glyph: "write", failed: false },
		]);
	});

	it("names a finished summary in words its glyphs only show", () => {
		let base = { count: 3, finished: 3, failures: 0, interrupted: 0 };
		expect(workSummaryLabel({ ...base, count: 1, finished: 1 }, false)).toBe("Used 1 tool");
		expect(workSummaryLabel({ ...base, failures: 1 }, false)).toBe("Used 3 tools, 1 failed");
		expect(workSummaryLabel({ ...base, interrupted: 1 }, false))
			.toBe("Used 3 tools, 1 interrupted");
		expect(workSummaryLabel(base, true)).toBe("Used 3 tools, connection lost");
		expect(workSummaryLabel({ ...base, count: 10, finished: 10, failures: 1 }, false, 3_200))
			.toBe("Used 10 tools in 3s, 1 failed");
	});
});

it("preserves decision metadata and timestamp on system groups", () => {
	let prompt = {
		...entry("decision-prompt", { kind: "system" }, "Ready to decide"),
		decision: { questionnaireId: "card-1", kind: "prompt" as const, generation: 2 },
	};

	expect(group([prompt])).toEqual([{
		kind: "system",
		id: "decision-prompt",
		text: "Ready to decide",
		ts: 1_700_000_000,
		decision: prompt.decision,
	}]);
});

describe("waiting decisions in work progression", () => {
	it("derives pending ask prompts without treating other tools as waits", () => {
		expect(
			waitingPrompts([{
				id: "ask",
				name: "ask",
				status: "running",
				args: JSON.stringify({ questions: [{ question: "Which database?" }] }),
			}]),
		).toEqual(["Which database?"]);
		expect(waitingPrompts([{ id: "read", name: "read_plan", status: "running" }])).toBeUndefined();
		expect(waitingPrompts([{ id: "ask", name: "ask", status: "done" }])).toBeUndefined();
	});
	it("matches distinct open cards when any of their questions was asked", () => {
		let cards = [
			{ id: "old", prompts: ["Which database?"], open: true },
			{ id: "pair", prompts: ["Which cache?", " Which database? "], open: true },
			{ id: "region", prompts: ["Which region?"], open: false },
		];
		expect(waitingCards(["Which database?", "Which region?"], cards))
			.toEqual({ ids: ["old", "pair"], count: 2 });
		expect(waitingCards(["Which cache?", "Which database?"], [cards[1]!]))
			.toEqual({ ids: ["pair"], count: 1 });
	});

	it("counts distinct asked prompts until a card arrives", () => {
		expect(waitingCards(["Which region?", " Which region?", "Which cache?"], []))
			.toEqual({ ids: [], count: 2 });
	});

	it("words the wait for one or several decisions", () => {
		expect(waitingText(1)).toBe("Waiting on your decision");
		expect(waitingText(0)).toBe("Waiting on your decision");
		expect(waitingText(3)).toBe("Waiting on 3 decisions");
	});
});

describe("tool glyphs", () => {
	it("draws each Planner and harness tool by what it touches", () => {
		let cases: [string, ReturnType<typeof toolGlyph>][] = [
			["ask", "ask"],
			["read_plan", "page"],
			["read_child", "page"],
			["list_children", "page"],
			["read_reference", "page"],
			["read_implementation_graph", "page"],
			["list_investigations", "page"],
			["read_repository_file", "search"],
			["search_repository", "search"],
			["list_repository_tree", "search"],
			["grep", "search"],
			["read", "search"],
			["web_search", "web"],
			["web_fetch", "web"],
			["WebFetch", "web"],
			["fetch", "web"],
			["bash", "terminal"],
			["run_command", "terminal"],
			["shell/exec", "terminal"],
			["list_pull_requests", "pull-request"],
			["pull_request_read", "pull-request"],
			["create_pr", "pull-request"],
			["edit_plan", "write"],
			["anchor_child", "write"],
			["write", "write"],
			["reply_comment", "other"],
			["repository_history", "other"],
		];
		for (let [name, glyph] of cases) expect(toolGlyph(name), name).toBe(glyph);
	});

	it("leaves the phase kinds unchanged", () => {
		expect(toolKind("web_search")).toBe("read");
		expect(toolKind("pull_request_read")).toBe("read");
		expect(toolKind("bash")).toBe("other");
		expect(workPhase(running("read_plan"), false, true)).toBe("Gathering context");
	});
});
