import { expect, test } from "bun:test";
import { chopinWords } from "@chopin/protocol/agent-failure";

import { INTERNAL_IN_STATUS } from "@chopin/protocol/plain-words";

import { clockTime } from "@chopin/protocol/provider-wait";

import {
	failureBanner,
	failureView,
	failureWait,
	refusedRetryView,
	retryRefusal,
	sendFailureView,
	withoutFailure,
} from "./failure";
import { sendFailure } from "./references";
import { WireRefusal } from "../wire";

import type { Chat } from "@chopin/protocol";

function member(id: string, handle: string, extra: Partial<Chat.Entry> = {}): Chat.Entry {
	return { id, author: { kind: "member", handle }, text: `from ${id}`, ts: 1, ...extra };
}
function agent(id: string): Chat.Entry {
	return { id, author: { kind: "agent" }, text: "done", ts: 2 };
}
function failed(id: string, failure: Chat.TurnFailure): Chat.Entry {
	return {
		id,
		author: { kind: "system" },
		text: "The agent could not be reached.",
		ts: 3,
		turnFailure: failure,
	};
}

const ASK = member("ask", "mona", { to: "planner" });

test("each kind of failed reply says what happened in a machine's plain words", () => {
	let kinds = ["error", "refused", "tool", "timed-out", "unreachable"] as const;
	for (let kind of kinds) {
		let view = failureView({ kind })!;
		expect(view.kind).toBe(kind);
		expect(view.title.length).toBeGreaterThan(0);
		// None of Chopin's own terms, as for every word about a machine and its connection.
		expect(INTERNAL_IN_STATUS.test(`${view.title} ${view.detail ?? ""}`)).toBe(false);
	}
});

test("a message whose session's machine didn't start says so, with Retry, and never that a reply failed", () => {
	expect(failureView({ kind: "error", code: "machine-didnt-start" })).toEqual({
		kind: "error",
		title: "This session's machine didn't start, so the message wasn't answered.",
		retry: true,
	});
});

test("a model or harness error keeps the words it reported, exactly", () => {
	expect(failureView({ kind: "error", detail: chopinWords("429 Too Many Requests: slow down") }))
		.toMatchObject({
			title: "Couldn't finish the reply.",
			detail: "429 Too Many Requests: slow down",
			retry: true,
		});
	expect(failureView({ kind: "error" })?.detail).toBeUndefined();
});

test("a reply its model's provider asked to wait on says when to try again on the reader's clock, and holds Retry until then", () => {
	let now = Date.UTC(2026, 11, 3, 15, 0);
	let retryAt = Date.UTC(2026, 11, 3, 15, 45);
	let failure: Chat.TurnFailure = {
		kind: "error",
		detail: chopinWords("Provider rate limit reached (HTTP 429)."),
		retryAt,
		request: "ask",
	};
	expect(failureView(failure, now)).toEqual({
		kind: "error",
		title: "Couldn't finish the reply.",
		detail: `Provider rate limit reached (HTTP 429). Try again at ${clockTime(retryAt, now)}.`,
		retry: true,
		retryAt,
	});
	// The banner holds the asker's Retry while the wait lasts, and frees it once the wait has ended.
	let entries = [ASK, failed("f1", failure)];
	expect(failureWait(entries)).toBe(retryAt);
	expect(failureBanner(entries, undefined, "mona", now)).toMatchObject({
		retry: true,
		request: "ask",
		retryAt,
	});
	let after = failureBanner(entries, undefined, "mona", retryAt);
	expect(after).toMatchObject({ detail: "Provider rate limit reached (HTTP 429).", retry: true });
	expect(after?.retryAt).toBeUndefined();
});

test("a timed-out, unreachable or tool-failed reply can be asked again; a refused one cannot help by repeating", () => {
	expect(failureView({ kind: "timed-out" })).toMatchObject({
		title: "The reply took too long.",
		retry: true,
	});
	expect(failureView({ kind: "unreachable" })).toMatchObject({ retry: true });
	expect(failureView({ kind: "tool" })).toMatchObject({ retry: true });
	expect(failureView({ kind: "refused" })).toMatchObject({ retry: false });
});

test("a reply cut off as its machine's connection dropped is the connection's to tell while the machine is away, and asked again once it is back", () => {
	let now = Date.UTC(2026, 0, 1);
	expect(failureView({ kind: "dropped" }, now)).toBeUndefined();
	expect(failureView({ kind: "dropped" }, now, true)).toEqual({
		kind: "dropped",
		title: "The reply stopped because this session's machine disconnected.",
		retry: true,
	});
	expect(INTERNAL_IN_STATUS.test(failureView({ kind: "dropped" }, now, true)!.title)).toBe(false);
	let entries = [ASK, failed("f", { kind: "dropped", request: "ask" })];
	// While the Planner starts, is held, is away, failed to start, or has no machine, nothing is told.
	for (let place of [undefined, "starting", "held", "away", "failed", "none"] as const) {
		expect({ place, banner: failureBanner(entries, undefined, "mona", now, place) }).toEqual({
			place,
			banner: undefined,
		});
	}
	expect(failureBanner(entries, undefined, "mona", now, "attached")).toMatchObject({
		entry: "f",
		retry: true,
		request: "ask",
	});
	// Only the one who asked runs it again.
	expect(failureBanner(entries, undefined, "ada", now, "attached")).toMatchObject({ retry: false });
});

test("the banner is the latest failed reply, until anyone moves on or a reply is running", () => {
	let entries = [ASK, failed("f1", { kind: "error", request: "ask" })];
	expect(failureBanner(entries, undefined, "mona")?.entry).toBe("f1");
	// A running reply is a new turn: the old failure is history.
	expect(failureBanner(entries, { id: "t2" } as Chat.Turn, "mona")).toBeUndefined();
	// A later message from a member or the agent ends it.
	expect(failureBanner([...entries, member("m2", "ada")], undefined, "mona")).toBeUndefined();
	expect(failureBanner([...entries, agent("a1")], undefined, "mona")).toBeUndefined();
	// A system notice after it does not.
	let notice: Chat.Entry = { id: "n", author: { kind: "system" }, text: "Paused.", ts: 4 };
	expect(failureBanner([...entries, notice], undefined, "mona")?.entry).toBe("f1");
	// An entry that never failed, and a dropped link, are no banner.
	expect(failureBanner([ASK, agent("a")], undefined, "mona")).toBeUndefined();
	expect(failureBanner([ASK, failed("f", { kind: "dropped", request: "ask" })], undefined, "mona"))
		.toBeUndefined();
});

test("only the person who asked can ask again; anyone else sees the failure with no button", () => {
	let entries = [ASK, failed("f1", { kind: "error", request: "ask" })];
	expect(failureBanner(entries, undefined, "mona")?.retry).toBe(true);
	expect(failureBanner(entries, undefined, "ada")?.retry).toBe(false);
});

test("who asked is the account the server tells its own browsers, whatever login the message shows", () => {
	let entries = [ASK, failed("f1", { kind: "error", request: "ask" })];
	let now = Date.now();
	// The account that sent it, under the login it has now.
	expect(failureBanner(entries, undefined, "mona-renamed", now, undefined, new Set(["ask"])))
		.toMatchObject({ retry: true, request: "ask" });
	// Another account that holds the login the message shows.
	expect(failureBanner(entries, undefined, "mona", now, undefined, new Set()))
		.toMatchObject({ retry: false });
	// A server that tells no account: by the login.
	expect(failureBanner(entries, undefined, "mona", now)?.retry).toBe(true);
});

test("a failure whose request is not in the transcript, or never had one, has nothing to ask again", () => {
	expect(
		failureBanner([failed("f1", { kind: "error", request: "gone" })], undefined, "mona")?.retry,
	)
		.toBe(false);
	expect(failureBanner([ASK, failed("f1", { kind: "error" })], undefined, "mona")?.retry).toBe(
		false,
	);
	// A message that was not addressed to the Planner is not a turn to repeat.
	let room = member("ask", "mona");
	expect(
		failureBanner([room, failed("f1", { kind: "error", request: "ask" })], undefined, "mona")
			?.retry,
	)
		.toBe(false);
});

test("Retry names the message whose turn failed, for its sender alone: the server runs that message again, so nothing new is sent", () => {
	let entries = [ASK, failed("f1", { kind: "timed-out", request: "ask", focus: "child-7" })];
	expect(failureBanner(entries, undefined, "mona")).toMatchObject({
		entry: "f1",
		request: "ask",
		retry: true,
	});
	expect(failureBanner(entries, undefined, "ada")?.request).toBeUndefined();
	// A failure asking again cannot help names nothing to run again.
	let refused = [ASK, failed("f1", { kind: "refused", request: "ask" })];
	expect(failureBanner(refused, undefined, "mona")?.request).toBeUndefined();
});

test("the failed reply's own line leaves the transcript only while the banner tells it", () => {
	let entries = [ASK, failed("f1", { kind: "error", request: "ask" })];
	expect(withoutFailure(entries, "f1").map(entry => entry.id)).toEqual(["ask"]);
	expect(withoutFailure(entries, undefined)).toBe(entries);
});

test("a refused room message is its own banner, in the server's words, and can be sent again", () => {
	let refused = sendFailureView(sendFailure(new WireRefusal("Unavailable")), undefined);
	expect(refused).toEqual({
		kind: "send",
		title: "Message not sent: Unavailable",
		retry: true,
	});
});

test("a message the machine could not take says so as the server did, and points to the runners", () => {
	let waiting = sendFailureView(
		sendFailure(
			new WireRefusal(
				"Still connecting to @mona's machine. Try again in a moment.",
				"planner-not-attached",
			),
		),
		"planner-not-attached",
	);
	expect(waiting).toEqual({
		kind: "send",
		title: "Still connecting to @mona's machine. Try again in a moment.",
		retry: false,
		link: { label: "Open runners", href: "/runners" },
	});
	let handover = sendFailureView(
		sendFailure(
			new WireRefusal(
				"Still connecting to @mona's machine, so this message wasn't sent. Send it again in a moment.",
				"planner-not-attached",
			),
		),
		"planner-not-attached",
	);
	expect(handover).toEqual({
		kind: "send",
		title:
			"Still connecting to @mona's machine, so this message wasn't sent. Send it again in a moment.",
		retry: false,
		link: { label: "Open runners", href: "/runners" },
	});
	let busy = sendFailureView(
		sendFailure(
			new WireRefusal(
				"chopin can't take messages while it works on this machine. Stop it to ask now.",
				"planner-busy",
			),
		),
		"planner-busy",
	);
	expect(busy).toEqual({
		kind: "send",
		title: "chopin can't take messages while it works on this machine. Stop it to ask now.",
		retry: false,
	});
	let starting = sendFailureView(
		sendFailure(
			new WireRefusal(
				"chopin is about to answer another message and can't take more while it works on this machine. Send yours again once it has answered.",
				"planner-starting",
			),
		),
		"planner-starting",
	);
	expect(starting).toEqual({
		kind: "send",
		title:
			"chopin is about to answer another message and can't take more while it works on this machine. Send yours again once it has answered.",
		retry: false,
	});
});

test("a message refused for want of an AI account says so as the server did, and points to AI accounts", () => {
	let words =
		"chopin needs an AI account to answer, so this message wasn't sent. Add one, then send it again.";
	expect(sendFailureView(sendFailure(new WireRefusal(words, "no-ai-account")), "no-ai-account"))
		.toEqual({
			kind: "send",
			title: words,
			retry: false,
			link: { label: "Open AI accounts", href: "/ai-accounts" },
		});
});

test("a Retry refused for want of an AI account keeps the failed reply and its Retry, says why, and points to AI accounts", () => {
	let words =
		"chopin needs an AI account to answer, so this message wasn't sent. Add one, then send it again.";
	let banner = failureBanner(
		[
			member("ask", "mona", { to: "planner" }),
			failed("notice", {
				kind: "error",
				detail: chopinWords("The provider went away."),
				request: "ask",
			}),
		],
		undefined,
		"mona",
	)!;
	expect(refusedRetryView(banner, retryRefusal(new WireRefusal(words, "no-ai-account")))).toEqual({
		...banner,
		detail: words,
		link: { label: "Open AI accounts", href: "/ai-accounts" },
	});
	expect(refusedRetryView(banner, retryRefusal(new WireRefusal("No machine is connected."))))
		.toEqual({
			...banner,
			detail: "No machine is connected.",
		});
	expect(refusedRetryView(banner, undefined)).toBe(banner);
});

test("a reply chopin could not start for want of an AI account points the one who asked, and only them, to AI accounts", () => {
	let words = chopinWords(
		"chopin needs an AI account to answer, so it didn't start. Add one, then try again.",
	);
	let entries = [
		ASK,
		failed("f1", { kind: "error", detail: words, code: "no-ai-account", request: "ask" }),
	];
	expect(failureBanner(entries, undefined, "mona")).toMatchObject({
		detail: words,
		retry: true,
		request: "ask",
		link: { label: "Open AI accounts", href: "/ai-accounts" },
	});
	let other = failureBanner(entries, undefined, "ada");
	expect(other?.detail).toBe(words);
	expect(other).not.toHaveProperty("link");
	// Any other failed reply offers no such link.
	expect(
		failureBanner(
			[ASK, failed("f2", { kind: "error", detail: chopinWords("boom"), request: "ask" })],
			undefined,
			"mona",
		),
	).not.toHaveProperty("link");
});
