import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { echoes } from "./delivery";
import { group } from "./model";
import { messageMenuActions } from "./message-menu-actions";
import { Transcript } from "./transcript";

import type { Chat } from "@chopin/protocol";
import type { LocalEntry } from "./delivery";

function mine(
	id: string,
	text: string,
	extra: Partial<Chat.Entry> = {},
): Chat.Entry {
	return {
		id,
		author: { kind: "member", handle: "ana" },
		text,
		ts: 1_700_000_000,
		to: "planner",
		...extra,
	};
}

function render(entries: Chat.Entry[], quietFailures = false): string {
	return renderToStaticMarkup(createElement(Transcript, {
		active: true,
		entries,
		handle: "ana",
		quietFailures,
	}));
}

function menuOf(entry: Chat.Entry, handle = "ana", quietFailures = false) {
	let [first] = group([entry]);
	if (first?.kind !== "messages") throw new Error("not a message");
	return messageMenuActions(first.messages[0]!, handle, quietFailures);
}

function mark(markup: string): string | undefined {
	return /data-chat-delivery="(\w+)"/.exec(markup)?.[1];
}

/** The pieces of a line mark a sighted reader sees, each its own element. */
function shown(markup: string): string[] {
	return [...markup.matchAll(/class="chat-queued-(?:state|detail|edited)">([^<]*)<\/span>/g)]
		.map(match => match[1]!);
}

test("a message only this browser has says Sending, in words and with no clock, and a message the server has says nothing", () => {
	let [echo] = echoes([{
		payload: { requestId: crypto.randomUUID(), text: "@chopin outline it", to: "planner" },
		handle: "ana",
		ts: 1_700_000_000,
	}]) as LocalEntry[];
	let markup = render([echo!]);
	expect(mark(markup)).toBe("sending");
	expect(markup).toContain(">Sending</span>");
	// The word alone, with no clock in the mark, and nothing in the message's menu to take it back.
	expect(markup).toContain('data-chat-delivery="sending">Sending</span>');
	expect(menuOf(echo!)).toEqual({ delete: false, retry: false, edit: false, cancel: false });
	expect(markup).toContain("outline it");
	let sent = render([mine("a", "@chopin outline it")]);
	expect(mark(sent)).toBeUndefined();
	expect(sent).not.toContain("Sending");
});

test("only the sender sees the mark; a teammate's message shows none", () => {
	let [echo] = echoes([{
		payload: { requestId: crypto.randomUUID(), text: "@chopin outline it", to: "planner" },
		handle: "bo",
		ts: 1_700_000_000,
	}]) as LocalEntry[];
	let markup = render([echo!]);
	expect(mark(markup)).toBeUndefined();
	expect(markup).not.toContain("Sending");
});

test("a message the server refused says Couldn't send on itself and why, and offers Try again and Delete from its menu, never a strip", () => {
	let [echo] = echoes([{
		payload: { requestId: crypto.randomUUID(), text: "@chopin outline it", to: "planner" },
		handle: "ana",
		ts: 1_700_000_000,
		failure: "chopin can't take messages while it works on this machine. Stop it to ask now.",
	}]) as LocalEntry[];
	let markup = render([echo!]);
	expect(markup).toContain("data-chat-failed");
	expect(markup).toContain("Couldn&#x27;t send.");
	expect(markup).toContain(
		"chopin can&#x27;t take messages while it works on this machine. Stop it to ask now.",
	);
	expect(markup).not.toMatch(/>Try again<\/button>/);
	expect(markup).not.toMatch(/>Delete<\/button>/);
	expect(menuOf(echo!)).toEqual({ delete: true, retry: true, edit: false, cancel: false });
	expect(mark(markup)).toBeUndefined();
	expect(markup).not.toContain('role="alert"');
});

test("while the page's connection banner shows, a message's Couldn't send gives way to it and comes back with the connection", () => {
	let [failed] = echoes([{
		payload: { requestId: crypto.randomUUID(), text: "@chopin outline it", to: "planner" },
		handle: "ana",
		ts: 1_700_000_000,
		failure: "No machine is connected to reply.",
	}]) as LocalEntry[];
	let offline = render([failed!], true);
	expect(offline).not.toContain("data-chat-failed");
	expect(offline).not.toContain("Couldn&#x27;t send.");
	expect(offline).not.toContain("No machine is connected to reply.");
	expect(offline).toContain("outline it");
	expect(menuOf(failed!, "ana", true)).toEqual({
		delete: false,
		retry: false,
		edit: false,
		cancel: false,
	});
	let online = render([failed!]);
	expect(online).toContain("data-chat-failed");
	expect(online).toContain("Couldn&#x27;t send.");
});

test("a message waiting in line says Queued and its place to everyone, and only its sender can edit it or take it out", () => {
	let waiting = mine("q", "@chopin and the rollback", { queued: { rev: 2, position: 2 } });
	let markup = render([waiting]);
	expect(markup).toContain('data-chat-queued="waiting"');
	expect(shown(markup)).toEqual(["Queued", "2nd in line"]);
	expect(markup).toContain('<span class="sr-only">Queued, second in line</span>');
	expect(menuOf(waiting)).toEqual({ delete: false, retry: false, edit: true, cancel: true });
	// A teammate reads where it stands, but cannot change it.
	let theirs = { ...waiting, author: { kind: "member" as const, handle: "bo" } };
	expect(shown(renderToStaticMarkup(createElement(Transcript, {
		active: true,
		entries: [theirs],
		handle: "ana",
	})))).toEqual(["Queued", "2nd in line"]);
	expect(menuOf(theirs)).toEqual({ delete: false, retry: false, edit: false, cancel: false });
});

test("a queued message whose words were changed carries an edited tag of its own", () => {
	let edited = mine("q", "@chopin and the rollback", {
		queued: { rev: 3, position: 1, edited: 1_700_000_030 },
	});
	let markup = render([edited]);
	expect(shown(markup)).toEqual(["Queued", "1st in line", "edited"]);
	expect(markup).toContain('<span class="sr-only">Queued, first in line, edited</span>');
});

test("a message whose turn started from the line says when, and can no longer be edited or taken out", () => {
	let started = mine("q", "@chopin and the rollback", {
		queued: { rev: 3, started: 1_700_000_060 },
	});
	let markup = render([started]);
	expect(markup).toContain('data-chat-queued="started"');
	expect(shown(markup)).toEqual([expect.stringMatching(/^Started \S/)]);
	expect(markup).not.toContain("Queued");
	expect(menuOf(started)).toEqual({ delete: false, retry: false, edit: false, cancel: false });
});

test("a message that never waited carries no line mark", () => {
	let markup = render([mine("a", "@chopin outline it")]);
	expect(markup).not.toContain("data-chat-queued");
});

test("a message its machine did not confirm taking says chopin may not have read it, and only its sender is offered Send again", () => {
	let given = mine("u", "@chopin and the rollback", { unconfirmed: true });
	let markup = render([given]);
	expect(markup).toContain("data-chat-unconfirmed");
	expect(markup).toContain("chopin may not have read this.");
	// With no way to send (no connection), nothing offers to.
	expect(markup).not.toContain(">Send again</button>");
	let actions = { edit: async () => {}, cancel: async () => {}, sendAgain() {} };
	let own = renderToStaticMarkup(createElement(Transcript, {
		active: true,
		entries: [given],
		handle: "ana",
		queue: actions,
	}));
	expect(own).toContain(">Send again</button>");
	let theirs = renderToStaticMarkup(createElement(Transcript, {
		active: true,
		entries: [given],
		handle: "bo",
		queue: actions,
	}));
	expect(theirs).toContain("chopin may not have read this.");
	expect(theirs).not.toContain(">Send again</button>");
});

test("a reply a thread also sent to Chat, waiting in its thread's line, offers its sender Edit and Remove from queue in Chat too", () => {
	let copy = mine("t", "@chopin in the thread", {
		queued: { rev: 1, position: 1 },
		fromThread: "root",
	} as Partial<Chat.Entry>);
	expect(menuOf(copy)).toEqual({ delete: false, retry: false, edit: true, cancel: true });
	let markup = render([copy]);
	expect(shown(markup)).toEqual(["Queued", "1st in line"]);
});

test("a message held while its sender's access is checked says so, and any writer may take it out, but only its sender edits it", () => {
	let held = mine("h", "@chopin from bo", {
		author: { kind: "member", handle: "bo" },
		queued: { rev: 2, position: 1, held: true },
	});
	let [first] = group([held]);
	if (first?.kind !== "messages") throw new Error("not a message");
	let message = first.messages[0]!;
	expect(messageMenuActions(message, "ana", false, true)).toEqual({
		delete: false,
		retry: false,
		edit: false,
		cancel: true,
	});
	// A reader may not.
	expect(messageMenuActions(message, "ana", false, false).cancel).toBe(false);
	let markup = render([held]);
	expect(shown(markup)).toEqual(["Queued", "checking access"]);
});
