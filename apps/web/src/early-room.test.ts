/**
 * The room a page opens as it starts, before it knows who is signed in.
 *
 * It is a head start for one document's room and nothing more: the room that shows that document
 * takes it over, and anything else closes it without a word, so a reader never hears from it and
 * never sits in a room they are not looking at.
 */

import { afterEach, describe, expect, it } from "bun:test";

import { setActiveActor } from "./active-actor";
import {
	adoptEarlyRoom,
	dropEarlyRoom,
	keepEarlyRoom,
	openEarlyRoom,
	signedIn,
	UNCLAIMED_MS,
} from "./early-room";

import type { Server } from "bun";
import type { Status } from "./wire";

const CHANNEL = "019c1234-1234-4123-8123-123456789abc";

let servers: Array<Server<undefined>> = [];
let realFetch = globalThis.fetch;
let NativeWebSocket = globalThis.WebSocket;
let slugs = 0;

/**
 * Every socket the page opened, every one that connected, every one it closed itself, and every
 * close it saw, counted before the wire handles them.
 */
let page = { sockets: 0, connected: 0, closed: 0, closes: 0 };

class CountingWebSocket extends NativeWebSocket {
	/** This test's counts: a socket an earlier test opened may still be closing. */
	#counts = page;

	constructor(url: string | URL, protocols?: string | string[]) {
		super(url, protocols);
		this.#counts.sockets++;
		this.addEventListener("open", () => this.#counts.connected++);
		this.addEventListener("close", () => this.#counts.closes++);
	}

	override close(code?: number, reason?: string): void {
		this.#counts.closed++;
		super.close(code, reason);
	}
}

afterEach(() => {
	dropEarlyRoom();
	setActiveActor(undefined);
	globalThis.fetch = realFetch;
	globalThis.WebSocket = NativeWebSocket;
	for (let server of servers) server.stop(true);
	servers = [];
});

/** A room's endpoint, and what it saw of the connection the page opened. */
function room({ admit = Promise.resolve() }: { admit?: Promise<void> } = {}) {
	let seen = {
		joined: 0,
		left: 0,
		opens: 0,
		probes: 0,
		/** What each open asked with. */
		asked: [] as Array<{ epoch?: string; vector?: string }>,
	};
	let server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(req, self) {
			if (req.headers.get("x-chopin-socket-probe") === "1") {
				seen.probes++;
				return new Response(null, { status: 204 });
			}
			await admit;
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
				let { kind, epoch, vector } = JSON.parse(String(raw)) as {
					kind: string;
					epoch?: string;
					vector?: string;
				};
				if (kind !== "plan:open") return;
				seen.opens++;
				seen.asked.push({ epoch, vector });
			},
		},
	});
	servers.push(server);
	globalThis.location = { href: `http://127.0.0.1:${server.port}/`, protocol: "http:" } as Location;
	globalThis.WebSocket = CountingWebSocket as typeof WebSocket;
	page = { sockets: 0, connected: 0, closed: 0, closes: 0 };
	return { seen, drop: () => server.stop(true) };
}

type Record = { slug?: string; parentChannelId?: string };

/** The document's record, as the server answers it, or its refusal; `held` answers once told. */
function record(status = 200, shape: Record = {}, held?: Promise<void>) {
	let reads = 0;
	globalThis.fetch = (async () => {
		reads++;
		await held;
		return status === 200
			? Response.json({
				channel: { id: CHANNEL, slug: shape.slug ?? "", parentChannelId: shape.parentChannelId },
				repository: { owner: "octo-org", name: "score" },
			})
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
		slug,
	};
}

async function until(check: () => boolean, label: string, ms = 5_000): Promise<void> {
	for (let i = 0; i < ms / 10; i++) {
		if (check()) return;
		await Bun.sleep(10);
	}
	throw new Error(`timed out waiting for ${label}`);
}

/** Let every promise already settled run what waits on it. */
async function settle(): Promise<void> {
	for (let i = 0; i < 5; i++) await Promise.resolve();
}

describe("the room a page opens as it starts", () => {
	it("is handed to the room that shows its document, with what arrived on it", async () => {
		let { seen } = room();
		let { path, slug } = address();
		record(200, { slug });
		openEarlyRoom(path, "");
		signedIn("ana");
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

	it("leaves the document to its room when the room takes it before it has connected", async () => {
		let admitted = Promise.withResolvers<void>();
		let { seen } = room({ admit: admitted.promise });
		let { path, slug } = address();
		record(200, { slug });
		openEarlyRoom(path, "");
		await until(() => page.sockets === 1, "the connection started");

		let statuses: Status[] = [];
		let wire = adoptEarlyRoom(CHANNEL, { onStatus: status => statuses.push(status) });
		expect(statuses).toEqual(["connecting"]);
		admitted.resolve();
		await until(() => statuses.includes("connected"), "connected");
		// Asking for the document is the room's editor's to do now, as it is without a head start.
		expect(seen.opens).toBe(0);
		wire!.dispose();
	});

	it("asks for the document once the session says whose this page is, as the copy kept is theirs", async () => {
		let { seen } = room();
		let { path, slug } = address();
		record(200, { slug });
		openEarlyRoom(path, "");
		await until(() => seen.joined === 1, "the connection");
		await settle();
		expect(seen.opens).toBe(0);

		signedIn("ana");
		await until(() => seen.opens === 1, "the document asked for");
		// This browser keeps no copy here, so the document is asked for whole.
		expect(seen.asked).toEqual([{}]);
	});

	it("asks nothing once the room has taken the connection while its copy was still being read", async () => {
		let { seen } = room();
		let { path, slug } = address();
		record(200, { slug });
		openEarlyRoom(path, "");
		await until(() => page.connected === 1, "the connection");

		signedIn("ana");
		let wire = adoptEarlyRoom(CHANNEL, {});
		await Bun.sleep(50);
		// Its editor asks for itself.
		expect(seen.opens).toBe(0);
		wire!.dispose();
	});

	it("opens nothing for a reader whose read of the document is refused", async () => {
		room();
		let reads = record(401);
		openEarlyRoom(address().path, "");
		await until(() => reads.reads() === 1, "the read");
		await settle();

		expect(page.sockets).toBe(0);
		expect(adoptEarlyRoom(CHANNEL, {})).toBeUndefined();
	});

	it("opens nothing once dropped while its read was under way", async () => {
		room();
		let answer = Promise.withResolvers<void>();
		let { path, slug } = address();
		let reads = record(200, { slug }, answer.promise);
		openEarlyRoom(path, "");
		await until(() => reads.reads() === 1, "the read");

		dropEarlyRoom();
		answer.resolve();
		await settle();
		expect(page.sockets).toBe(0);
	});

	it("opens nothing for a child's record, which opens with its parent", async () => {
		room();
		let { path, slug } = address();
		let reads = record(200, { slug, parentChannelId: "019c1234-1234-4123-8123-000000000001" });
		openEarlyRoom(path, "");
		await until(() => reads.reads() === 1, "the read");
		await settle();

		expect(page.sockets).toBe(0);
		expect(adoptEarlyRoom(CHANNEL, {})).toBeUndefined();
	});

	it("is not opened for a child's address, nor before a demo collaborator is settled", () => {
		let reads = record();
		openEarlyRoom("/documents/octo-org/score/plan/children/notes", "");
		openEarlyRoom(address().path, "?persona=ben");
		expect(reads.reads()).toBe(0);
	});

	it("is closed when another document's room mounts first", async () => {
		let { seen } = room();
		let { path, slug } = address();
		record(200, { slug });
		openEarlyRoom(path, "");
		await until(() => seen.joined === 1, "the connection");

		expect(adoptEarlyRoom("019c1234-1234-4123-8123-000000000000", {})).toBeUndefined();
		await until(() => seen.left === 1, "the connection closed");
	});

	it("is closed when the room that mounts speaks as another collaborator", async () => {
		let { seen } = room();
		let { path, slug } = address();
		record(200, { slug });
		openEarlyRoom(path, "");
		await until(() => seen.joined === 1, "the connection");

		setActiveActor({ id: "ben", name: "Ben", avatar: "" });
		expect(adoptEarlyRoom(CHANNEL, {})).toBeUndefined();
		await until(() => seen.left === 1, "the connection closed");
	});

	it("stays while the page shows its document, at either address, and closes once it shows something else", async () => {
		let { seen } = room();
		// Opened at an old name: the page goes on to show the document at its own.
		let { path, route } = address();
		record(200, { slug: "renamed-plan" });
		openEarlyRoom(path, "");
		await until(() => seen.joined === 1, "the connection");

		keepEarlyRoom(route);
		keepEarlyRoom({ ...route, slug: "renamed-plan" });
		expect(page.closed).toBe(0);
		keepEarlyRoom({ ...route, slug: "another-plan" });
		expect(page.closed).toBe(1);
		await until(() => seen.left === 1, "the connection closed");
		expect(adoptEarlyRoom(CHANNEL, {})).toBeUndefined();
	});

	it("keeps the document's own address, and closes on another page", async () => {
		let { seen } = room();
		let { path, route, slug } = address();
		record(200, { slug });
		openEarlyRoom(path, "");
		await until(() => seen.joined === 1, "the connection");

		keepEarlyRoom(route);
		expect(page.closed).toBe(0);
		keepEarlyRoom({ page: "machines" });
		expect(page.closed).toBe(1);
		await until(() => seen.left === 1, "the connection closed");
	});

	it("is closed when no room has taken it in time", async () => {
		let { seen } = room();
		let { path, slug } = address();
		record(200, { slug });
		let realSetTimeout = globalThis.setTimeout;
		let unclaimed: Array<() => void> = [];
		globalThis.setTimeout = ((run: () => void, ms?: number) => {
			if (ms === UNCLAIMED_MS) unclaimed.push(run);
			return realSetTimeout(() => {}, 0);
		}) as typeof setTimeout;
		try {
			openEarlyRoom(path, "");
		} finally {
			globalThis.setTimeout = realSetTimeout;
		}
		signedIn("ana");
		await until(() => seen.opens === 1, "the document asked for");
		expect(page.closed).toBe(0);

		expect(unclaimed).toHaveLength(1);
		unclaimed[0]!();
		expect(page.closed).toBe(1);
		expect(adoptEarlyRoom(CHANNEL, {})).toBeUndefined();
	});

	it("is closed, not handed over, when its connection is lost first", async () => {
		let service = room();
		let { path, slug } = address();
		record(200, { slug });
		openEarlyRoom(path, "");
		signedIn("ana");
		await until(() => service.seen.opens === 1, "the document asked for");

		service.drop();
		await until(() => page.closes === 1, "the loss");
		expect(adoptEarlyRoom(CHANNEL, {})).toBeUndefined();
		// Nor does it try again: the room connects for itself.
		expect(service.seen.probes).toBe(0);
		expect(page.sockets).toBe(1);
	});
});
