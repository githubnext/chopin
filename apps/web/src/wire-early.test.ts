/**
 * A document asked for before anything that listens for it existed.
 *
 * The page opens a document's connection and asks for the document as it starts, long before the
 * room and its editor mount. Everything the server says meanwhile has to reach them once they
 * do, in the order it was said: an update relayed after the document's reply means nothing to a
 * document that has not had the reply, and was dropped for that.
 */

import { afterEach, describe, expect, it } from "bun:test";
import * as Y from "yjs";

import { PlanProvider } from "@chopin/editor";

import { Wire } from "./wire";

import type { Server, ServerWebSocket } from "bun";
import type { Status } from "./wire";

const CHANNEL = "019c1234-1234-4123-8123-123456789abc";
const EPOCH = "01K0N4TR8K7JGM4R1J7PW4R8YJ";

let servers: Array<Server<undefined>> = [];
let wires: Wire[] = [];

afterEach(() => {
	for (let wire of wires) wire.dispose();
	wires = [];
	for (let server of servers) server.stop(true);
	servers = [];
});

function base64(value: Uint8Array): string {
	let binary = "";
	for (let byte of value) binary += String.fromCharCode(byte);
	return btoa(binary);
}

/**
 * A room that says hello on joining, answers each `plan:open` with the document, relays an edit
 * someone made just after it, and then sends Chat's history, as the server's open does.
 */
function room() {
	let server = new Y.Doc();
	server.getText("plan").insert(0, "written");
	let later = new Y.Doc();
	Y.applyUpdate(later, Y.encodeStateAsUpdate(server));
	let before = Y.encodeStateVector(later);
	later.getText("plan").insert(7, " and edited");
	let edit = Y.encodeStateAsUpdate(later, before);

	let opens = 0;
	let sockets = new Set<ServerWebSocket<undefined>>();
	let instance = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(req, self) {
			if (req.headers.get("x-chopin-socket-probe") === "1") {
				return new Response(null, { status: 204 });
			}
			return self.upgrade(req) ? undefined : new Response("no", { status: 400 });
		},
		websocket: {
			open(socket) {
				sockets.add(socket);
				socket.send(JSON.stringify({ kind: "session:hello", ts: 0, now: Date.now() }));
			},
			close(socket) {
				sockets.delete(socket);
			},
			message(socket, raw) {
				let frame = JSON.parse(String(raw)) as { kind: string; rid?: string };
				if (frame.kind !== "plan:open") return;
				opens++;
				socket.send(JSON.stringify({
					kind: "plan:open",
					ts: 0,
					rid: frame.rid,
					epoch: EPOCH,
					seq: 1,
					update: base64(Y.encodeStateAsUpdate(server)),
					revision: 1,
					anchors: [],
					threads: [],
					prose: [],
					limits: { source: 100_000, update: 100_000, depth: 10 },
				}));
				socket.send(
					JSON.stringify({ kind: "plan:update", ts: 0, epoch: EPOCH, update: base64(edit) }),
				);
				socket.send(JSON.stringify({ kind: "chat:history", ts: 0, entries: [], turn: null }));
				// What the next opening reads has the edit in it.
				Y.applyUpdate(server, edit);
			},
		},
	});
	servers.push(instance);
	return {
		port: instance.port!,
		opens: () => opens,
		drop: () => {
			for (let socket of sockets) socket.terminate();
		},
	};
}

/** The connection the page opens as it starts, asking for the document once it is open. */
function early(port: number, seen: Status[] = []): Wire {
	globalThis.location = { href: `http://127.0.0.1:${port}/`, protocol: "http:" } as Location;
	let wire: Wire = new Wire({
		channelId: CHANNEL,
		held: true,
		onStatus: status => {
			seen.push(status);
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
		await until(() => service.opens() === 1, "the document asked for");
		// The reply, the edit after it and Chat's history have all arrived by now, with nobody to hear.
		await Bun.sleep(100);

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
		await until(() => service.opens() === 1, "the document asked for");
		await Bun.sleep(100);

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

	it("is asked for again on a new connection when the first is lost before the editor took it", async () => {
		let service = room();
		let seen: Status[] = [];
		let wire = early(service.port, seen);
		await until(() => service.opens() === 1, "the document asked for");
		await Bun.sleep(100);

		let heard: string[] = [];
		let statuses: Status[] = [];
		wire.adopt({
			onStatus: status => {
				statuses.push(status);
				heard.push(status);
			},
		});
		wire.on("chat:history", () => heard.push("history"));
		wire.release();
		service.drop();
		await until(() => statuses.includes("reconnecting"), "the loss");
		// What arrived before the loss was said is heard before it.
		expect(heard.slice(heard.indexOf("history"))).toEqual(["history", "reconnecting"]);
		await until(() => wire.status === "connected", "the new connection");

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
