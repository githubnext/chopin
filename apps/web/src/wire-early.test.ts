/**
 * A document asked for before anything that listens for it existed.
 *
 * The page opens a document's connection and asks for the document as it starts, long before the
 * room and its editor mount. Everything the server says meanwhile has to reach them once they
 * do, in the order it was said: an update relayed after the document's reply means nothing to a
 * document that has not had the reply, and was dropped for that. What a connection said that
 * nobody heard before it was lost is gone with it, never told after the loss.
 */

import { REFUSAL_HEADER } from "@chopin/protocol/restart";
import { afterEach, describe, expect, it } from "bun:test";
import * as Y from "yjs";

import { PlanProvider } from "@chopin/editor";

import { Wire, WireRefusal } from "./wire";

import type { Server, ServerWebSocket } from "bun";
import type { Status } from "./wire";

const CHANNEL = "019c1234-1234-4123-8123-123456789abc";
const EPOCH = "01K0N4TR8K7JGM4R1J7PW4R8YJ";

let servers: Array<Server<undefined>> = [];
let wires: Wire[] = [];
let NativeWebSocket = globalThis.WebSocket;

/** Every frame the page's sockets have received, counted before the wire handles it. */
let seen = { frames: 0 };

class CountingWebSocket extends NativeWebSocket {
	constructor(url: string | URL, protocols?: string | string[]) {
		super(url, protocols);
		// This test's counts: a socket an earlier test opened may still be closing.
		let counts = seen;
		this.addEventListener("message", () => counts.frames++);
	}
}

afterEach(() => {
	for (let wire of wires) wire.dispose();
	wires = [];
	for (let server of servers) server.stop(true);
	servers = [];
	globalThis.WebSocket = NativeWebSocket;
});

function base64(value: Uint8Array): string {
	let binary = "";
	for (let byte of value) binary += String.fromCharCode(byte);
	return btoa(binary);
}

type Room = {
	/** Answer `plan:open` only once told, rather than at once. */
	waitToAnswer?: boolean;
	/** Answer `plan:open` with a refusal. */
	refuse?: boolean;
	/** Refuse the probe after a loss, as for a reader who lost access. */
	denyAfterLoss?: boolean;
};

/**
 * A room that says hello on joining, answers each `plan:open` with the document, relays an edit
 * someone made just after it, and then sends Chat's history, as the server's open does.
 */
function room(options: Room = {}) {
	let server = new Y.Doc();
	server.getText("plan").insert(0, "written");
	let later = new Y.Doc();
	Y.applyUpdate(later, Y.encodeStateAsUpdate(server));
	let before = Y.encodeStateVector(later);
	later.getText("plan").insert(7, " and edited");
	let edit = Y.encodeStateAsUpdate(later, before);

	let opens = 0;
	let connections = 0;
	let waiting: Array<() => void> = [];
	let sockets = new Set<ServerWebSocket<undefined>>();
	let answer = (socket: ServerWebSocket<undefined>, rid: string | undefined) => {
		if (options.refuse) {
			socket.send(
				JSON.stringify({ kind: "session:error", ts: 0, rid, message: "document is unavailable" }),
			);
		} else {
			socket.send(JSON.stringify({
				kind: "plan:open",
				ts: 0,
				rid,
				epoch: EPOCH,
				seq: 1,
				update: base64(Y.encodeStateAsUpdate(server)),
				revision: opens,
				anchors: [],
				threads: [],
				prose: [],
				limits: { source: 100_000, update: 100_000, depth: 10 },
			}));
			socket.send(
				JSON.stringify({ kind: "plan:update", ts: 0, epoch: EPOCH, update: base64(edit) }),
			);
		}
		socket.send(JSON.stringify({ kind: "chat:history", ts: 0, entries: [], turn: null }));
		// What the next opening reads has the edit in it.
		Y.applyUpdate(server, edit);
	};
	let instance = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(req, self) {
			if (req.headers.get("x-chopin-socket-probe") === "1") {
				return options.denyAfterLoss
					? new Response("access ended", { status: 403, headers: { [REFUSAL_HEADER]: "1" } })
					: new Response(null, { status: 204 });
			}
			return self.upgrade(req) ? undefined : new Response("no", { status: 400 });
		},
		websocket: {
			open(socket) {
				connections++;
				sockets.add(socket);
				socket.send(
					JSON.stringify({
						kind: "session:hello",
						ts: 0,
						now: Date.now(),
						connection: connections,
					}),
				);
			},
			close(socket) {
				sockets.delete(socket);
			},
			message(socket, raw) {
				let frame = JSON.parse(String(raw)) as { kind: string; rid?: string };
				if (frame.kind !== "plan:open") return;
				opens++;
				if (options.waitToAnswer) waiting.push(() => answer(socket, frame.rid));
				else answer(socket, frame.rid);
			},
		},
	});
	servers.push(instance);
	return {
		port: instance.port!,
		opens: () => opens,
		connections: () => connections,
		/** Send the answers held back, each followed by the edit and Chat's history. */
		answer: () => {
			for (let send of waiting.splice(0)) send();
		},
		drop: () => {
			for (let socket of sockets) socket.terminate();
		},
		restart: () => {
			for (let socket of sockets) {
				socket.send(JSON.stringify({ kind: "session:restarting", ts: 0, reconnectWithinMs: 1000 }));
				socket.close(1012, "server restarting");
			}
		},
		deleted: (by: string) => {
			for (let socket of sockets) {
				socket.send(JSON.stringify({ kind: "session:deleted", ts: 0, channelId: CHANNEL, by }));
				socket.close(4404, "document deleted");
			}
		},
	};
}

/** The connection the page opens as it starts, asking for the document once it is open. */
function early(port: number): Wire {
	globalThis.location = { href: `http://127.0.0.1:${port}/`, protocol: "http:" } as Location;
	globalThis.WebSocket = CountingWebSocket as typeof WebSocket;
	seen = { frames: 0 };
	let wire: Wire = new Wire({
		channelId: CHANNEL,
		held: true,
		onStatus: status => {
			if (status === "connected") wire.openAhead();
		},
	});
	wires.push(wire);
	return wire;
}

async function until(check: () => boolean, label: string, ms = 5_000): Promise<void> {
	for (let i = 0; i < ms / 10; i++) {
		if (check()) return;
		await Bun.sleep(10);
	}
	throw new Error(`timed out waiting for ${label}`);
}

/** Hello, the document's reply, the edit after it and Chat's history: everything the room says. */
const ALL = 4;

/** The editor's provider, mounted against the connection, and what it reached. */
async function editor(wire: Wire, heard: string[]) {
	let doc = new Y.Doc();
	let provider = new PlanProvider({ wire, doc });
	provider.on("sync", synced => {
		if (synced) heard.push("document");
	});
	await provider.connect();
	return { doc, provider };
}

describe("a document asked for before its editor existed", () => {
	it("reaches the editor with every edit relayed after its reply, and is asked for once", async () => {
		let service = room();
		let wire = early(service.port);
		// The reply, the edit after it and Chat's history all arrive with nobody to hear them.
		await until(() => seen.frames === ALL, "everything the room says");

		let heard: string[] = [];
		wire.adopt({ onStatus: () => {} });
		wire.on("session:hello", () => heard.push("hello"));
		wire.on("chat:history", () => heard.push("history"));
		wire.release();
		// What came before the document's reply goes to the room as soon as it listens; the reply and
		// what followed it wait for the editor.
		expect(heard).toEqual(["hello"]);

		let { doc, provider } = await editor(wire, heard);
		await until(() => doc.getText("plan").toString() === "written and edited", "the edit");
		expect(heard).toEqual(["hello", "document", "history"]);
		expect(service.opens()).toBe(1);
		provider.disconnect();
	});

	it("keeps every frame for listeners that arrive before it is released", async () => {
		let service = room();
		let wire = early(service.port);
		await until(() => seen.frames === ALL, "everything the room says");

		let heard: string[] = [];
		let { doc, provider } = await editor(wire, heard);
		wire.on("session:hello", () => heard.push("hello"));
		wire.on("chat:history", () => heard.push("history"));
		// The editor has applied the reply, but the room is not listening yet.
		expect(heard).toEqual(["document"]);
		expect(doc.getText("plan").toString()).toBe("written");

		wire.release();
		expect(heard).toEqual(["document", "hello", "history"]);
		expect(doc.getText("plan").toString()).toBe("written and edited");
		provider.disconnect();
	});

	it("holds what follows a reply that arrives after the room is listening, until the editor has it", async () => {
		let service = room({ waitToAnswer: true });
		let wire = early(service.port);
		await until(() => service.opens() === 1 && seen.frames === 1, "the document asked for");

		let heard: string[] = [];
		wire.adopt({ onStatus: () => {} });
		wire.on("session:hello", () => heard.push("hello"));
		wire.on("chat:history", () => heard.push("history"));
		wire.release();
		expect(heard).toEqual(["hello"]);

		service.answer();
		await until(() => seen.frames === ALL, "the reply and what followed it");
		expect(heard).toEqual(["hello"]);

		let { doc, provider } = await editor(wire, heard);
		expect(heard).toEqual(["hello", "document", "history"]);
		expect(doc.getText("plan").toString()).toBe("written and edited");
		provider.disconnect();
	});

	it("is the editor's failure when it is refused, and lets what followed the refusal through", async () => {
		let service = room({ refuse: true });
		let wire = early(service.port);
		await until(() => seen.frames === 3, "the refusal and Chat's history");

		let heard: string[] = [];
		wire.adopt({ onStatus: () => {} });
		wire.on("chat:history", () => heard.push("history"));
		wire.release();
		expect(heard).toEqual([]);

		let provider = new PlanProvider({ wire, doc: new Y.Doc() });
		await expect(provider.connect()).rejects.toBeInstanceOf(WireRefusal);
		expect(heard).toEqual(["history"]);
		expect(service.opens()).toBe(1);
		provider.disconnect();
	});

	it("is asked for again on a new connection when the first is lost before the editor took it", async () => {
		let service = room();
		let wire = early(service.port);
		await until(() => seen.frames === ALL, "everything the room says");

		let heard: string[] = [];
		wire.adopt({ onStatus: status => heard.push(status) });
		wire.on("chat:history", () => heard.push("history"));
		wire.release();
		service.drop();
		await until(() => heard.includes("reconnecting"), "the loss");
		// What arrived before the loss was said, and was released to the room, is heard before it.
		expect(heard.slice(heard.indexOf("history"))).toEqual(["history", "reconnecting"]);
		await until(() => wire.status === "connected", "the new connection");

		let { doc, provider } = await editor(wire, heard);
		await until(() => doc.getText("plan").toString() === "written and edited", "the document");
		expect(service.opens()).toBe(2);
		provider.disconnect();
	});

	it("takes what a connection said with it when it is lost before the room listened", async () => {
		let service = room({ denyAfterLoss: true });
		let wire = early(service.port);
		await until(() => seen.frames === ALL, "everything the room says");

		// The room has taken the connection but not listened yet when it is lost, and the reader's
		// access with it.
		let heard: string[] = [];
		wire.adopt({ onStatus: status => heard.push(status) });
		wire.on("session:hello", () => heard.push("hello"));
		wire.on("chat:history", () => heard.push("history"));
		service.drop();
		await until(() => heard.includes("denied"), "the refusal");
		wire.release();

		// Nobody heard anything from it, so nothing of it is told after the loss.
		expect(heard).toEqual(["connected", "reconnecting", "denied"]);
		expect(wire.takeOpen()).toBeUndefined();
	});

	it("still says who deleted the document when it is deleted before the room listened", async () => {
		let service = room();
		let wire = early(service.port);
		await until(() => seen.frames === ALL, "everything the room says");

		let deletedBy: string[] = [];
		let heard: string[] = [];
		wire.adopt({
			onStatus: status => heard.push(status),
			onDeleted: by => deletedBy.push(by ?? ""),
		});
		wire.on("chat:history", () => heard.push("history"));
		service.deleted("ana");
		await until(() => deletedBy.length > 0, "the deletion");
		wire.release();

		expect(deletedBy).toEqual(["ana"]);
		expect(heard).toEqual(["connected", "deleted"]);
	});

	it("hands nothing asked on a connection to the one a reconnect opens", async () => {
		let service = room();
		let wire = early(service.port);
		await until(() => seen.frames === ALL, "everything the room says");

		let hellos: number[] = [];
		let heard: string[] = [];
		wire.adopt({ onStatus: () => {} });
		wire.on<{ connection: number }>("session:hello", frame => hellos.push(frame.connection));
		wire.on("chat:history", () => heard.push("history"));
		wire.release();
		expect(hellos).toEqual([1]);

		wire.reconnect();
		// What the first connection said after its reply goes to the room before the second speaks.
		expect(heard).toEqual(["history"]);
		await until(() => hellos.length === 2, "the second connection's hello");
		expect(hellos).toEqual([1, 2]);
		expect(wire.takeOpen()).toBeUndefined();

		let { doc, provider } = await editor(wire, heard);
		await until(() => doc.getText("plan").toString() === "written and edited", "the document");
		expect(service.opens()).toBe(2);
		provider.disconnect();
	});

	it("hands its reply over once", async () => {
		let service = room();
		let wire = early(service.port);
		await until(() => service.opens() === 1, "the document asked for");

		let taken = wire.takeOpen();
		expect(taken).toBeDefined();
		expect(wire.takeOpen()).toBeUndefined();
		await taken!.reply;
		taken!.done();
	});
});

describe("a connection taken over", () => {
	it("tells only its new owner, even of what the new owner did not ask to hear", async () => {
		let service = room();
		let first: Status[] = [];
		globalThis.location = {
			href: `http://127.0.0.1:${service.port}/`,
			protocol: "http:",
		} as Location;
		let wire = new Wire({ channelId: CHANNEL, held: true, onStatus: status => first.push(status) });
		wires.push(wire);
		await until(() => wire.status === "connected", "connected");
		let before = first.length;

		wire.adopt({});
		wire.release();
		service.drop();
		await until(() => wire.status === "reconnecting", "the loss");
		expect(first).toHaveLength(before);
	});

	it("does not come back once its owner has closed it during a restart", async () => {
		let service = room();
		globalThis.location = {
			href: `http://127.0.0.1:${service.port}/`,
			protocol: "http:",
		} as Location;
		let wire: Wire = new Wire({
			channelId: CHANNEL,
			held: true,
			onStatus: status => {
				// As the page's own connection is: closed, not retried, when it is lost before a room took it.
				if (status !== "connecting" && status !== "connected") wire.dispose();
			},
		});
		wires.push(wire);
		await until(() => wire.status === "connected", "connected");

		let realSetTimeout = globalThis.setTimeout;
		let scheduled = 0;
		globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
			if (wire.status === "closed") scheduled++;
			return realSetTimeout(...args);
		}) as typeof setTimeout;
		try {
			service.restart();
			await until(() => wire.status === "closed", "closed");
		} finally {
			globalThis.setTimeout = realSetTimeout;
		}
		expect(scheduled).toBe(0);
	});
});
