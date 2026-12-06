import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { rememberAvatars } from "@chopin/editor/people";
import { markdownClass } from "./assistant-ui/markdown-classes.test-fixtures";
import { systemParts, ThreadRoot, Transcript } from "./transcript";
import { childDocumentPath } from "@chopin/protocol/document-url";
import {
	answerArtifact,
	evidenceArtifact,
	settle,
	setup,
} from "../../../server/src/research/test-support";
import { terminalNotices } from "../../../server/src/research/inline.test-fixtures";

import type { Chat } from "@chopin/protocol";

const A_CLASS = markdownClass("a");

test("routine presence entries stay out of the conversation", () => {
	let markup = renderToStaticMarkup(
		createElement(Transcript, {
			active: true,
			entries: [{
				author: { kind: "system" },
				id: "joined",
				text: "@sam joined",
				ts: 1_700_000_000,
			}],
			handle: "ana",
		}),
	);

	expect(markup).not.toContain("Sam joined");
	expect(markup).not.toContain("data-chat-system");
	expect(markup).not.toContain("data-motion-feedback");
});

test("a message keeps its actions behind the copied message-actions overflow button, with nothing to take it back", () => {
	let markup = renderToStaticMarkup(
		createElement(Transcript, {
			active: true,
			entries: [{
				id: "mine",
				author: { kind: "member", handle: "ana" },
				text: "One more thought",
				ts: 1_700_000_000,
			}],
			handle: "ana",
		}),
	);

	expect(markup).toContain('data-slot="message-actions"');
	// Slack's vertical three dots, in place of the copy's horizontal ellipsis, in Chopin's icons.
	expect(markup).toMatch(
		/aria-label="Message actions"[^>]*>\s*<[^>]*data-nucleo-icon[^>]*>\s*<g[^>]*>\s*<circle cx="9" cy="3.75"/s,
	);
	expect(markup).not.toContain(">×</button>");
	expect(markup).not.toContain('aria-label="Withdraw queued message"');
});

test("a ready research notice links to its child document while other notices stay plain text", () => {
	let childPath = "/documents/octo-org/score/parent/children/research";
	let markup = renderToStaticMarkup(createElement(Transcript, {
		active: true,
		entries: [
			{
				author: { kind: "system" },
				id: "ready",
				text: `Research is ready. [Open the research document](${childPath}).`,
				ts: 1_700_000_000,
			},
			{
				author: { kind: "system" },
				id: "failed",
				text: "Research could not be completed. You can retry it from the research card.",
				ts: 1_700_000_001,
			},
		],
		handle: "ana",
	}));

	expect(markup).toContain(`<a class="${A_CLASS}" href="${childPath}"`);
	expect(markup).toContain(">Open the research document</a>");
	expect(markup).toContain(
		"Research could not be completed. You can retry it from the research card.",
	);
	expect(markup.match(/data-chat-markdown/g)).toHaveLength(1);
});

test("system notices with arbitrary Markdown remain text", () => {
	let markup = renderToStaticMarkup(createElement(Transcript, {
		active: true,
		entries: [{
			author: { kind: "system" },
			id: "other",
			text: "[Outside](https://example.com) <b>unsafe</b>",
			ts: 1_700_000_000,
		}],
		handle: "ana",
	}));

	expect(markup).not.toContain("<a");
	expect(markup).not.toContain("<b>");
	expect(markup).toContain("[Outside](https://example.com) &lt;b&gt;unsafe&lt;/b&gt;");
});

test("a message to the Planner draws one @chopin chip, whichever spelling it was sent with", () => {
	for (let spelling of ["@chopin", "@Chopin"]) {
		let markup = renderToStaticMarkup(createElement(Transcript, {
			active: true,
			entries: [{
				author: { kind: "member", handle: "Hubot-Bot" },
				id: "asked",
				text: `${spelling} what would a review need?`,
				to: "planner",
				ts: 1_700_000_000,
			}],
			handle: "ana",
		}));

		expect(markup).toContain('data-speaker-name="">Hubot-Bot</span>');
		expect(markup).toContain('<span class="chat-mention">@chopin</span> ');
		// Only the stored text, kept for Copy, still says it as it was sent.
		expect(markup.replace(/data-chat-raw="[^"]*"/, "")).not.toContain("@Chopin");
		expect(markup).toContain("what would a review need?");
	}
});

test("a ready notice cannot turn an external destination into a system link", () => {
	let markup = renderToStaticMarkup(createElement(Transcript, {
		active: true,
		entries: [{
			author: { kind: "system" },
			id: "outside",
			text: "Research is ready. [Open the research document](https://example.com).",
			ts: 1_700_000_000,
		}],
		handle: "ana",
	}));

	expect(markup).not.toContain("<a");
	expect(markup).toContain("[Open the research document](https://example.com)");
});

test("the published ready notice renders its actual child route in Transcript", async () => {
	let context = await setup();
	let started = await context.service.startPlannerInline({
		channelId: context.channelId,
		question: "Check the release",
		originMessageId: "message-transcript-ready",
		requestedBy: context.userId,
		placeReference: async () => "placed",
	});
	let evidence = await settle(context, "research-evidence", evidenceArtifact);
	await context.service.jobChanged(evidence.job);
	let answer = await settle(context, "research-answer", answerArtifact);
	let { service, notices } = terminalNotices(context);
	await service.jobChanged(answer.job);
	let request = await service.request(context.channelId, started.request.id);
	if (request?.stage !== "ready") throw new Error("published research child is not ready");
	let path = childDocumentPath(
		context.channel.repositoryOwner,
		context.channel.repositoryName,
		context.channel.slug,
		request.child.slug,
	);
	expect(notices).toHaveLength(1);
	let markup = renderToStaticMarkup(createElement(Transcript, {
		active: true,
		entries: notices.map((notice): Chat.Entry => ({
			...notice,
			author: { kind: "system" },
			ts: 1,
		})),
		handle: "ana",
	}));

	expect(markup).toContain(`<a class="${A_CLASS}" href="${path}"`);
	expect(markup).toContain('rel="noopener noreferrer" target="_blank"');
	expect(markup).toContain(">Open the research document</a>");
	expect(markup).toContain('class="chat-markdown break-words text-base');
	expect(markup).not.toContain("[Open the research document]");
});

test.each([
	"/documents/octo-org/score/parent",
	"/documents/octo-org/score/parent/children/",
	"/documents/octo-org/score/parent/children/%ZZ",
	"/documents/octo-org/score/parent/children/research?next=https://example.com",
	"/documents/octo-org/score/parent/children/research#report",
	"/documents/octo-org/score/parent/children/research/extra",
	"//example.com/documents/octo-org/score/parent/children/research",
	"javascript:alert(1)",
])("ready notices with an invalid child route stay text: %s", path => {
	let text = `Research is ready. [Open the research document](${path}).`;
	let markup = renderToStaticMarkup(createElement(Transcript, {
		active: true,
		entries: [{ author: { kind: "system" }, id: "invalid", text, ts: 1 }],
		handle: "ana",
	}));

	expect(markup).not.toContain("<a");
	expect(markup).not.toContain("data-chat-markdown");
	expect(markup).toContain(text);
});

test("a ready link with extra system prose remains plain text", () => {
	let text = "Research is ready. [Open the research document]"
		+ "(/documents/octo-org/score/parent/children/research). [Extra](https://example.com).";
	let markup = renderToStaticMarkup(createElement(Transcript, {
		active: true,
		entries: [{ author: { kind: "system" }, id: "extra", text, ts: 1 }],
		handle: "ana",
	}));

	expect(markup).not.toContain("<a");
	expect(markup).not.toContain("data-chat-markdown");
	expect(markup).toContain(text);
});

test("work announcements promise inspectable details only when the turn has tool calls", () => {
	let span = { turnId: "turn", entryOffset: 0, endOffset: 1, anchorId: "agent" };
	let entry: Chat.Entry = {
		author: { kind: "agent" },
		id: "agent",
		text: "Here is the answer.",
		ts: 1,
	};
	let render = (tools: Chat.Activity[] | undefined, suspended: boolean) =>
		renderToStaticMarkup(createElement(Transcript, {
			active: true,
			entries: [{ ...entry, tools }],
			handle: "ana",
			...(suspended ? { suspendedWork: span } : { completedWork: [span] }),
		}));
	let tool: Chat.Activity = { id: "tool", name: "read_plan", status: "done" };

	expect(render(undefined, false)).toContain("chopin turn ended.</span>");
	expect(render(undefined, true)).toContain("chopin connection lost.</span>");
	expect(render([tool], false)).toContain(
		"chopin turn ended. Work details remain available.</span>",
	);
	expect(render([tool], true)).toContain(
		"chopin connection lost. Work details remain available.</span>",
	);
});

test("people speak with their own picture and no tag; Chopin, a research child and a tool are tagged", () => {
	rememberAvatars([
		{ login: "mona_speaker", avatarUrl: "https://avatars.example.invalid/mona.png" },
		{ login: "hubot_speaker", avatarUrl: "https://avatars.example.invalid/hubot.png" },
	]);
	let childPath = "/documents/octo-org/score/parent/children/vps-costs";
	let markup = renderToStaticMarkup(createElement(Transcript, {
		active: true,
		entries: [
			{
				author: { kind: "member", handle: "mona_speaker" },
				id: "m1",
				text: "Morning, both.",
				ts: 1_700_000_000,
			},
			{
				author: { kind: "member", handle: "hubot_speaker" },
				id: "m2",
				text: "Morning, Mona.",
				ts: 1_700_000_005,
			},
			{
				author: { kind: "agent" },
				id: "a1",
				text: "I checked the options.",
				tools: [{
					id: "call-1",
					name: "create_research_workspace",
					status: "done",
					args: JSON.stringify({ question: "Compare VPS pricing" }),
					took: 80,
				}],
				ts: 1_700_000_010,
			},
			{
				author: { kind: "system" },
				id: "r1",
				text: `Research is ready. [Open the research document](${childPath}).`,
				ts: 1_700_000_020,
			},
		],
		handle: "mona_speaker",
	}));

	expect(markup.match(/data-speaker-kind="user"/g)).toHaveLength(2);
	expect(markup.match(/data-speaker-kind="agent"/g)).toHaveLength(1);
	expect(markup.match(/data-speaker-kind="subagent"/g)).toHaveLength(1);
	expect(markup).toContain('data-speaker-name="">mona_speaker</span>');
	expect(markup).toContain('data-speaker-name="">hubot_speaker</span>');
	expect(markup).toContain('src="https://avatars.example.invalid/mona.png"');
	expect(markup).toContain('src="https://avatars.example.invalid/hubot.png"');
	expect(markup).toContain(
		'data-speaker-name="">chopin</span><span class="chat-speaker-tag" data-speaker-tag="agent">Agent</span>',
	);
	expect(markup).toContain(
		'data-speaker-name="">Research</span><span class="chat-speaker-tag" data-speaker-tag="subagent">Subagent</span>',
	);
	expect(markup.match(/data-speaker-tag=/g)).toHaveLength(2);
	expect(markup).toContain('data-slot="agent-handoff"');
	expect(markup).toContain("Compare VPS pricing");
});

test("a build's line links its pull requests and nothing else", () => {
	let url = "https://github.com/o/r/pull/12";
	expect(
		systemParts(
			`Build finished: 2 tasks, [#12](${url}) and [#13](https://github.com/o/r/pull/13).`,
		),
	)
		.toEqual([
			"Build finished: 2 tasks, ",
			{ number: "12", url },
			" and ",
			{ number: "13", url: "https://github.com/o/r/pull/13" },
			".",
		]);
	// Any other Markdown link, or a label that is not its pull request's number, stays as written.
	for (
		let text of [
			"Build opened [#12](https://example.com/o/r/pull/12).",
			`Build opened [#13](${url}).`,
			"Build opened [here](https://github.com/o/r/pull/12).",
		]
	) expect(systemParts(text)).toEqual([text]);
	let markup = renderToStaticMarkup(createElement(Transcript, {
		entries: [{
			id: "n",
			author: { kind: "system" },
			text: `Build opened [#12](${url}) for “A”.`,
			ts: 1,
		}],
	} as never));
	expect(markup).toContain(`href="${url}"`);
	expect(markup).toContain(">#12</a> for “A”.");
});

test("a session's line draws the files it names as code, and nothing in them as a link", () => {
	let text = "This session let its machine go after 4 hours idle. Files it hadn't saved there were "
		+ "dropped: `src/@types/a.d.ts`, `[docs](https://example.com/x).md` and 2 more. Saving was off on this "
		+ "machine.";
	expect(systemParts(text)).toEqual([
		"This session let its machine go after 4 hours idle. Files it hadn't saved there were dropped: ",
		{ code: "src/@types/a.d.ts" },
		", ",
		{ code: "[docs](https://example.com/x).md" },
		" and 2 more. Saving was off on this machine.",
	]);
	let markup = renderToStaticMarkup(createElement(Transcript, {
		entries: [{ id: "n", author: { kind: "system" }, text, ts: 1 }],
	} as never));
	expect(markup).toContain(
		'dropped: <code class="inline-code">src/@types/a.d.ts</code>, <code class="inline-code">'
			+ "[docs](https://example.com/x).md</code> and 2 more.",
	);
	expect(markup).not.toContain("`");
	expect(markup).not.toContain('href="https://example.com');
});

function read(id: string): Chat.Activity[] {
	return [{ id, name: "read_plan", status: "done" }];
}

function compaction(id: string, afterEntryId: string): Chat.CompactionRecord {
	return {
		id,
		afterEntryId,
		summary: "Earlier work.",
		messagesSummarized: 3,
		trigger: "auto",
		ts: 1_700_000_010,
	};
}

describe("what points at an entry that draws no row", () => {
	let agent = { kind: "agent" as const };

	test("a compaction after it is drawn after the row before it, while the turn runs, after it, and on reload", () => {
		let entries: Chat.Entry[] = [
			{
				id: "prompt",
				author: { kind: "member", handle: "ana" },
				text: "@chopin probe it",
				ts: 1_700_000_000,
				to: "planner",
			},
			{ id: "first-read", author: agent, text: "", ts: 1_700_000_001, tools: read("read-1") },
			{
				id: "probe",
				author: agent,
				text: "Probe the associated-future-type design.",
				ts: 1_700_000_002,
			},
			{ id: "second-read", author: agent, text: "", ts: 1_700_000_003, tools: read("read-2") },
			{ id: "rule", author: agent, text: "---", ts: 1_700_000_004 },
		];
		let compactions = [compaction("after-read", "second-read"), compaction("after-rule", "rule")];
		let draw = (turn: Partial<Parameters<typeof Transcript>[0]>) =>
			renderToStaticMarkup(
				createElement(Transcript, { active: true, compactions, entries, handle: "ana", ...turn }),
			);
		let span = { entryOffset: 1, endOffset: entries.length, anchorId: "first-read" };

		for (
			let markup of [
				draw({ working: { id: "turn-1", started: 1_700_000_001, ...span } }),
				draw({ completedWork: [{ turnId: "turn-1", ...span }] }),
				draw({}),
			]
		) {
			let probe = markup.indexOf("Probe the associated-future-type design.");
			expect(probe).toBeGreaterThan(-1);
			expect(markup.indexOf('data-chat-compaction="after-read"')).toBeGreaterThan(probe);
			expect(markup.indexOf('data-chat-compaction="after-rule"')).toBeGreaterThan(probe);
		}
	});

	test("a thread rooted on it keeps its row, with the thread's summary, in Chat and in the thread's panel", () => {
		let root: Chat.Entry = { id: "root", author: agent, text: "\n", ts: 1_700_000_001 };
		let entries: Chat.Entry[] = [
			{
				id: "prompt",
				author: { kind: "member", handle: "ana" },
				text: "@chopin probe it",
				ts: 1_700_000_000,
				to: "planner",
			},
			root,
			{ id: "first-read", author: agent, text: "", ts: 1_700_000_002, tools: read("read-1") },
		];
		let chat = renderToStaticMarkup(createElement(Transcript, {
			active: true,
			entries,
			handle: "ana",
			threads: {
				summaries: {
					root: {
						rootId: "root",
						replyCount: 2,
						participants: [agent],
						lastReplyTs: 1_700_000_020,
						forkedAt: 1_700_000_001,
					},
				},
				canStart: true,
				onOpen: () => {},
			},
		}));
		let panel = renderToStaticMarkup(createElement(ThreadRoot, {
			entry: root,
			handle: "ana",
			intents: [],
			onReact: () => {},
			room: "room",
		}));

		expect(chat).toContain('data-chat-message-id="root"');
		expect(chat).toContain('data-thread-summary="root"');
		expect(panel).toContain('data-chat-message-id="root"');
	});

	test("reactions it holds keep its row as this browser shows them, its own pending ones counted", () => {
		let entries: Chat.Entry[] = [
			{ id: "probe", author: agent, text: "Probe the design.", ts: 1_700_000_000 },
			{
				id: "taken-back",
				author: agent,
				text: "",
				ts: 1_700_000_001,
				reactions: [{ emoji: "\u2705", handles: ["ana"] }],
			},
			{ id: "reacting", author: agent, text: "", ts: 1_700_000_002 },
			{ id: "refused", author: agent, text: "", ts: 1_700_000_003 },
		];
		let markup = renderToStaticMarkup(createElement(Transcript, {
			active: true,
			entries,
			handle: "ana",
			onReact: () => {},
			reactionIntents: [
				{ id: "taken-back", emoji: "\u2705", on: false },
				{ id: "reacting", emoji: "\u2753", on: true },
				{ id: "refused", emoji: "\u{1F44E}", on: true, refused: "Too many reactions." },
			],
		}));

		expect(markup).not.toContain('data-chat-message-id="taken-back"');
		expect(markup).toContain('data-chat-message-id="reacting"');
		expect(markup).toContain('data-chat-message-id="refused"');
	});
});
