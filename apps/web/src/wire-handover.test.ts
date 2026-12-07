import { afterEach, describe, expect, it } from "bun:test";

import { Wire } from "./wire";
import { HANDOVER_PATH, handoverPath } from "./wire-loss";

import type { ServerWebSocket } from "bun";
import type { Outage, Status } from "./wire";

type SocketKind = "primary" | "handover";

async function until(predicate: () => boolean, what: string, ms = 3_000): Promise<void> {
	let deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(5);
	}
	throw new Error(`timed out waiting for ${what}`);
}

let servers: Array<{ stop(force?: boolean): void }> = [];
let wires: Wire[] = [];
let priorLocation = globalThis.location;

afterEach(() => {
	for (let wire of wires.splice(0)) wire.dispose();
	for (let server of servers.splice(0)) server.stop(true);
	globalThis.location = priorLocation;
});

function startHandoverServer(options: {
	handoverStatus?: number;
	holdHandover?: () => Promise<void>;
} = {}) {
	let primarySockets: ServerWebSocket<{ kind: SocketKind }>[] = [];
	let handoverSockets: ServerWebSocket<{ kind: SocketKind }>[] = [];
	let requestedUrls: string[] = [];
	let receivedOnPrimary: string[] = [];
	let receivedOnHandover: string[] = [];

	let server = Bun.serve<{ kind: SocketKind }>({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(request, self) {
			let url = new URL(request.url);
			requestedUrls.push(`${url.pathname}${url.search}`);
			if (url.pathname === "/ws/handover") {
				if (options.handoverStatus && options.handoverStatus !== 101) {
					return new Response("busy", { status: options.handoverStatus });
				}
				if (options.holdHandover) await options.holdHandover();
				if (self.upgrade(request, { data: { kind: "handover" } })) return undefined;
				return new Response("upgrade failed", { status: 400 });
			}
			if (self.upgrade(request, { data: { kind: "primary" } })) return undefined;
			return new Response("upgrade failed", { status: 400 });
		},
		websocket: {
			open(ws) {
				if (ws.data.kind === "handover") handoverSockets.push(ws);
				else primarySockets.push(ws);
			},
			message(ws, raw) {
				let text = String(raw);
				if (ws.data.kind === "handover") receivedOnHandover.push(text);
				else receivedOnPrimary.push(text);
			},
			close(ws) {
				let list = ws.data.kind === "handover" ? handoverSockets : primarySockets;
				let idx = list.indexOf(ws);
				if (idx >= 0) list.splice(idx, 1);
			},
		},
	});
	servers.push(server);
	globalThis.location = {
		href: `http://127.0.0.1:${server.port}/`,
		protocol: "http:",
	} as Location;

	return {
		port: server.port,
		primarySockets,
		handoverSockets,
		requestedUrls,
		receivedOnPrimary,
		receivedOnHandover,
		sendEarly(nextPath: unknown, spread = 0) {
			let frame = JSON.stringify({
				kind: "session:restarting",
				ts: 0,
				reconnectWithinMs: 10_000,
				reconnectSpreadMs: spread,
				early: true,
				nextPath,
			});
			for (let ws of primarySockets) ws.send(frame);
		},
		closePrimary(code = 1012) {
			for (let ws of Array.from(primarySockets)) ws.close(code, "server restarting");
		},
	};
}

describe("make-before-break handover path validation", () => {
	it("accepts only the literal /ws/handover and rejects every other value", () => {
		expect(handoverPath(HANDOVER_PATH)).toBe("/ws/handover");
		for (
			let bad of [
				"/ws",
				"/ws/handover?extra=1",
				"/ws/handover#frag",
				"//evil.example/ws/handover",
				"https://evil.example/ws/handover",
				"wss://evil.example/ws/handover",
				"/ws/other",
				"",
				null,
				undefined,
				42,
			]
		) {
			expect(handoverPath(bad)).toBeUndefined();
		}
	});
});

describe("Wire make-before-break dual-socket handover", () => {
	it("pre-connects to same-origin /ws/handover while primary stays active, then promotes after primary closes 1012 (Ordering A)", async () => {
		let releaseHandover = Promise.withResolvers<void>();
		let srv = startHandoverServer({ holdHandover: () => releaseHandover.promise });
		let statuses: Status[] = [];
		let outages: Array<Outage | undefined> = [];
		let wire = new Wire({
			channelId: "019c1234-1234-4123-8123-123456789abc",
			onStatus: status => statuses.push(status),
			onOutage: outage => outages.push(outage),
		});
		wires.push(wire);
		await until(
			() => wire.status === "connected" && srv.primarySockets.length === 1,
			"primary open",
		);

		// Server sends early handover notice during unready; primary socket stays open and serving!
		srv.sendEarly("/ws/handover");
		await until(
			() => srv.requestedUrls.some(url => url.startsWith("/ws/handover?")),
			"handover request parked",
		);
		// Preserves local room query params (channel, chatPages, page).
		let handoverUrl = srv.requestedUrls.find(url => url.startsWith("/ws/handover?"))!;
		expect(handoverUrl).toContain("channel=019c1234-1234-4123-8123-123456789abc");
		expect(handoverUrl).toContain("chatPages=1");

		// Edits sent during unready still go strictly over the primary socket.
		wire.send("plan:update", { id: "edit-during-unready" });
		await until(
			() => srv.receivedOnPrimary.some(raw => raw.includes("edit-during-unready")),
			"primary received unready edit",
		);
		expect(srv.receivedOnHandover).toEqual([]);

		// Primary closes with 1012; Wire waits on the already-parked handover socket without dialing /ws.
		let primaryCountBeforeClose = srv.requestedUrls.filter(u => u.startsWith("/ws?")).length;
		srv.closePrimary(1012);
		await until(() => wire.status === "reconnecting", "reconnecting after 1012");
		await Bun.sleep(30);
		expect(srv.requestedUrls.filter(u => u.startsWith("/ws?")).length).toBe(
			primaryCountBeforeClose,
		);

		// Standby becomes ready and releases the held /ws/handover upgrade -> Wire promotes cleanly.
		releaseHandover.resolve();
		await until(() => wire.status === "connected" && srv.handoverSockets.length === 1, "promoted");
		expect(outages).toEqual([]);
		wire.send("plan:update", { id: "edit-on-new" });
		await until(
			() => srv.receivedOnHandover.some(raw => raw.includes("edit-on-new")),
			"new socket received edit",
		);
	});

	it("synchronously detaches primary and re-notifies connected when handover opens before primary close arrives (Ordering B)", async () => {
		let srv = startHandoverServer();
		let statuses: Status[] = [];
		let outages: Array<Outage | undefined> = [];
		let wire = new Wire({
			channelId: "019c1234-1234-4123-8123-123456789abc",
			onStatus: status => statuses.push(status),
			onOutage: outage => outages.push(outage),
		});
		wires.push(wire);
		await until(
			() => wire.status === "connected" && srv.primarySockets.length === 1,
			"primary open",
		);
		let genBefore = wire.generation;

		// Handover upgrades immediately while primary is still open!
		srv.sendEarly("/ws/handover");
		await until(
			() =>
				wire.generation > genBefore && srv.handoverSockets.length === 1
				&& srv.primarySockets.length === 0,
			"handover promoted and primary closed",
		);
		expect(statuses.slice(-2)).toEqual(["reconnecting", "connected"]);
		expect(outages).toEqual([]);
		wire.send("plan:update", { id: "after-race-promote" });
		await until(
			() => srv.receivedOnHandover.some(raw => raw.includes("after-race-promote")),
			"only new socket receives post-promotion frame",
		);
		expect(srv.receivedOnPrimary).toEqual([]);
	});

	it("ignores failed handover pre-connect (503 at cap / legacy proxy) and falls back cleanly to /ws (Ordering C)", async () => {
		let srv = startHandoverServer({ handoverStatus: 503 });
		let wire = new Wire({ channelId: "019c1234-1234-4123-8123-123456789abc" });
		wires.push(wire);
		await until(
			() => wire.status === "connected" && srv.primarySockets.length === 1,
			"primary open",
		);

		srv.sendEarly("/ws/handover", 0);
		await until(
			() => srv.requestedUrls.some(url => url.startsWith("/ws/handover?")),
			"handover attempted and got 503",
		);
		await Bun.sleep(30);
		// Primary socket stays healthy and serving edits!
		expect(wire.status).toBe("connected");
		wire.send("plan:update", { id: "still-on-primary" });
		await until(
			() => srv.receivedOnPrimary.some(raw => raw.includes("still-on-primary")),
			"primary still works",
		);

		// Once primary closes with 1012, Wire falls back to ordinary /ws and reconnects cleanly.
		srv.closePrimary(1012);
		await until(
			() =>
				srv.requestedUrls.filter(url => url.startsWith("/ws?")).length === 2
				&& wire.status === "connected",
			"fallback /ws reconnect",
		);
	});

	it("never opens a second socket when nextPath is invalid or non-literal", async () => {
		let srv = startHandoverServer();
		let wire = new Wire({ channelId: "019c1234-1234-4123-8123-123456789abc" });
		wires.push(wire);
		await until(
			() => wire.status === "connected" && srv.primarySockets.length === 1,
			"primary open",
		);

		for (
			let bad of [
				"https://evil.example/ws/handover",
				"//evil.example/ws/handover",
				"/ws/handover?x=1",
				"/ws/other",
			]
		) {
			srv.sendEarly(bad);
		}
		await Bun.sleep(40);
		expect(srv.requestedUrls.filter(url => url.startsWith("/ws/handover"))).toEqual([]);
		expect(srv.handoverSockets).toHaveLength(0);
	});

	it("falls back to ordinary /ws when a speculative /ws/handover socket stalls past handoverFallbackMs after primary closes", async () => {
		let neverResolves = new Promise<void>(() => {});
		let srv = startHandoverServer({ holdHandover: () => neverResolves });
		let wire = new Wire({
			channelId: "019c1234-1234-4123-8123-123456789abc",
			handoverFallbackMs: 60,
		});
		wires.push(wire);
		await until(
			() => wire.status === "connected" && srv.primarySockets.length === 1,
			"primary open",
		);

		srv.sendEarly("/ws/handover", 0);
		await until(
			() => srv.requestedUrls.some(url => url.startsWith("/ws/handover?")),
			"stalled handover dial reached server",
		);
		// Primary closes with 1012 while /ws/handover stays hung -> fallback timer dials /ws cleanly.
		srv.closePrimary(1012);
		await until(
			() =>
				srv.requestedUrls.filter(url => url.startsWith("/ws?")).length === 2
				&& wire.status === "connected",
			"fallback /ws reconnect after handover deadline",
		);
	});
});
