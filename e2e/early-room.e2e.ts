/**
 * A page opened at a document's address asks for the document as its code starts, on the room's
 * own connection, long before the room and its editor mount. Everything the server says on that
 * connection meanwhile reaches them once they do: the document, an edit someone made after it was
 * sent, and Chat's history. How the connection is kept and handed over is `wire-early.test.ts` and
 * `early-room.test.ts`; that a real page's room and editor get all of it is browser behaviour.
 */

import { authenticate, content, expect, ready, roomPath, test } from "./room";

import type { WebSocket } from "@playwright/test";

const TRANSCRIPT = [
	{
		id: "message-1",
		author: { kind: "member" as const, handle: "ben" },
		text: "Shall we roll it out team by team?",
		ts: 1_700_000_000,
	},
];

function kind(payload: string | Buffer): string {
	try {
		return (JSON.parse(String(payload)) as { kind: string }).kind;
	} catch {
		return "?";
	}
}

/** The kinds of the frames a connection sent and received, in order. */
function frames(socket: WebSocket) {
	let seen = { received: [] as string[], sent: [] as string[] };
	socket.on("framesent", frame => seen.sent.push(kind(frame.payload)));
	socket.on("framereceived", frame => seen.received.push(kind(frame.payload)));
	return seen;
}

test("the room and editor that mount late get the document, an edit made since, and Chat's history", async ({ baseURL, browser, join, room, seed }) => {
	await seed("# Rollout\n\nShared prose.\n", { transcript: TRANSCRIPT });
	let ben = await join("ben", {});

	// Ana's page loads the room's code slowly, so the room mounts long after its connection has
	// heard everything.
	let context = await browser.newContext({ baseURL });
	let ana = await context.newPage();
	let held = Promise.withResolvers<void>();
	await ana.route("**/assets/room-workspace-*.js", async route => {
		await held.promise;
		await route.continue();
	});
	let sockets: ReturnType<typeof frames>[] = [];
	ana.on("websocket", socket => {
		if (/\/ws\?/.test(socket.url())) sockets.push(frames(socket));
	});
	await authenticate(ana, "ana", baseURL!);
	await ana.goto(roomPath(room));
	await expect.poll(() => sockets.length).toBe(1);
	let seen = sockets[0];
	await expect.poll(() => seen!.received).toContain("plan:open");
	await expect.poll(() => seen!.received).toContain("chat:history");

	// Ben edits after Ana's document was sent to her.
	await content(ben).getByText("Shared prose.").selectText();
	await ben.keyboard.press("ArrowRight");
	await ben.keyboard.type(" Ben's line.");
	await expect.poll(() => seen!.received).toContain("plan:update");
	await expect(ana.locator(".plan-content")).toHaveCount(0);

	held.resolve();
	await ready(ana);
	await expect(content(ana)).toContainText("Shared prose. Ben's line.");
	let chat = ana.getByRole("complementary", { name: "Chat", exact: true });
	await expect(chat.getByText("Shall we roll it out team by team?")).toBeVisible();
	// One connection, and the document asked for once on it.
	expect(sockets).toHaveLength(1);
	expect(seen!.sent.filter(kind => kind === "plan:open")).toHaveLength(1);

	// What Ana types reaches Ben.
	await content(ana).getByText("Ben's line.").selectText();
	await ana.keyboard.press("ArrowRight");
	await ana.keyboard.type(" Ana's too.");
	await expect(content(ben)).toContainText("Ben's line. Ana's too.");
	await context.close();
});
