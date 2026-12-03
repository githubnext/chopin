/**
 * The room a page opens as it starts, before it knows who is signed in.
 *
 * It is a head start for one document's room and nothing more: the room that shows that document
 * takes it over, and anything else closes it without a word, so a reader never hears from it and
 * never sits in a room they are not looking at.
 */

import { afterEach, describe, expect, it } from "bun:test";

import { adoptEarlyRoom, dropEarlyRoom, keepEarlyRoom, openEarlyRoom } from "./early-room";

import type { Server } from "bun";
import type { Status } from "./wire";

const CHANNEL = "019c1234-1234-4123-8123-123456789abc";

let servers: Array<Server<undefined>> = [];
let realFetch = globalThis.fetch;
let slugs = 0;

afterEach(() => {
	dropEarlyRoom();
	globalThis.fetch = realFetch;
	for (let server of servers) server.stop(true);
	servers = [];
});

/** A room's endpoint, and what it saw of the connection the page opened. */
function room() {
	let seen = { joined: 0, left: 0, opens: 0, probes: 0 };
	let server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(req, self) {
			if (req.headers.get("x-chopin-socket-probe") === "1") {
				seen.probes++;
				return new Response(null, { status: 204 });
			}
			return self.upgrade(req) ? undefined : new Response("no", { status: 400 });
		},
		websocket: {
			open(socket) {
				seen.joined++;
				socket.send(JSON.stringify({ kind: "session:hello", ts: 0, now: Date.now() }));
			},
			close() {
				seen.left++;
			},
			message(_socket, raw) {
				let frame = JSON.parse(String(raw)) as { kind: string; rid?: string };
				if (frame.kind === "plan:open") seen.opens++;
			},
		},
	});
	servers.push(server);
	globalThis.location = { href: `http://127.0.0.1:${server.port}/`, protocol: "http:" } as Location;
	return { seen, drop: () => server.stop(true) };
}

/** The document's record, as the server answers it, or its refusal. */
function record(status = 200) {
	let reads = 0;
	globalThis.fetch = (async () => {
		reads++;
		return status === 200
			? Response.json({ channel: { id: CHANNEL }, repository: {} })
			: new Response("no", { status });
	}) as unknown as typeof fetch;
	return { reads: () => reads };
}

/** A document's address no earlier test has read. */
function address() {
	let slug = `plan-${++slugs}`;
	return {
		path: `/documents/octo-org/score/${slug}`,
		route: { page: "document", owner: "octo-org", repository: "score", slug },
	};
}

async function until(check: () => boolean, label: string, ms = 5_000): Promise<void> {
	for (let i = 0; i < ms / 10; i++) {
		if (check()) return;
		await Bun.sleep(10);
	}
	throw new Error(`timed out waiting for ${label}`);
}

describe("the room a page opens as it starts", () => {
	it("is handed to the room that shows its document, with what arrived on it", async () => {
		let { seen } = room();
		record();
		openEarlyRoom(address().path, "");
		await until(() => seen.opens === 1, "the document asked for");

		let statuses: Status[] = [];
		let wire = adoptEarlyRoom(CHANNEL, { onStatus: status => statuses.push(status) });
		expect(wire).toBeDefined();
		expect(statuses).toEqual(["connected"]);
		let heard: string[] = [];
		wire!.on("session:hello", () => heard.push("hello"));
		wire!.release();
		expect(heard).toEqual(["hello"]);
		// Taken once: a second room makes its own.
		expect(adoptEarlyRoom(CHANNEL, {})).toBeUndefined();
		wire!.dispose();
	});

	it("opens nothing for a reader whose read of the document is refused", async () => {
		let { seen } = room();
		let reads = record(401);
		openEarlyRoom(address().path, "");
		await until(() => reads.reads() === 1, "the read");
		await Bun.sleep(50);

		expect(seen.joined).toBe(0);
		expect(adoptEarlyRoom(CHANNEL, {})).toBeUndefined();
	});

	it("is closed when another document's room mounts first", async () => {
		let { seen } = room();
		record();
		openEarlyRoom(address().path, "");
		await until(() => seen.joined === 1, "the connection");

		expect(adoptEarlyRoom("019c1234-1234-4123-8123-000000000000", {})).toBeUndefined();
		await until(() => seen.left === 1, "the connection closed");
	});

	it("stays while the page shows its document, and is closed once it shows something else", async () => {
		let { seen } = room();
		record();
		let { path, route } = address();
		openEarlyRoom(path, "");
		await until(() => seen.joined === 1, "the connection");

		keepEarlyRoom(route);
		await Bun.sleep(50);
		expect(seen.left).toBe(0);
		keepEarlyRoom({ page: "machines" });
		await until(() => seen.left === 1, "the connection closed");
		expect(adoptEarlyRoom(CHANNEL, {})).toBeUndefined();
	});

	it("is closed, not handed over, when its connection is lost first", async () => {
		let service = room();
		record();
		openEarlyRoom(address().path, "");
		await until(() => service.seen.opens === 1, "the document asked for");

		service.drop();
		await Bun.sleep(100);
		expect(adoptEarlyRoom(CHANNEL, {})).toBeUndefined();
		// Nor does it try again: the room connects for itself.
		expect(service.seen.probes).toBe(0);
	});

	it("is not opened for a child, which opens with its parent", () => {
		let reads = record();
		openEarlyRoom("/documents/octo-org/score/plan/children/notes", "");
		expect(reads.reads()).toBe(0);
	});
});
