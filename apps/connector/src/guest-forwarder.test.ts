import { afterEach, expect, test } from "bun:test";
import { connect, createServer, type Server, type Socket } from "node:net";
import {
	FIRST_LINE_MS,
	type Forwarder,
	startForwarder,
	UNNAMED_CONNECTIONS,
} from "./guest-forwarder";
import { LAUNCH_LINE, launchSecrets, PROXY_USER, startProxy } from "./sandbox-proxy";

let cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (let cleanup of cleanups.toReversed()) await cleanup();
	cleanups = [];
});

/** A stand-in for the host's proxy: it records every byte each connection brings, and can answer. */
async function proxy() {
	let received: Buffer[][] = [];
	let sockets: Socket[] = [];
	let server: Server = createServer({ allowHalfOpen: true }, socket => {
		let bytes: Buffer[] = [];
		received.push(bytes);
		sockets.push(socket);
		socket.on("data", (chunk: Buffer) => bytes.push(chunk));
		socket.on("error", () => {});
	});
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	cleanups.push(() => {
		for (let socket of sockets) socket.destroy();
		return new Promise(resolve => server.close(resolve));
	});
	return {
		address: { host: "127.0.0.1", port: (server.address() as { port: number }).port },
		received,
		sockets,
		text: (connection: number) => Buffer.concat(received[connection] ?? []).toString("latin1"),
	};
}

async function forwarder(options?: Parameters<typeof startForwarder>[0]) {
	let started = await startForwarder(options);
	cleanups.push(() => started.close());
	return started;
}

/** A connection to the forwarder, as the session helper's relay opens one, sending `first` at once. */
async function relay(forwarding: Forwarder, first: string | Buffer = "") {
	let socket = connect({ host: "127.0.0.1", port: forwarding.port });
	socket.on("error", () => {});
	cleanups.push(() => socket.destroy());
	let closed = new Promise<void>(resolve => socket.once("close", () => resolve()));
	let heard: Buffer[] = [];
	socket.on("data", (chunk: Buffer) => heard.push(chunk));
	await new Promise<void>(resolve => socket.once("connect", () => resolve()));
	if (first.length) socket.write(first);
	return { socket, closed, heard: () => Buffer.concat(heard).toString("latin1") };
}

const settle = (ms = 100) => new Promise(resolve => setTimeout(resolve, ms));

test("a connection that names a live launch reaches that launch's proxy with every byte after its line unchanged, both ways", async () => {
	let host = await proxy();
	let other = await proxy();
	let forwarding = await forwarder();
	let secret = forwarding.add("planner-1", host.address);
	forwarding.add("build-2", other.address);
	// The request comes in the same write as the line, and another follows.
	let request =
		"CONNECT api.example.com:443 HTTP/1.1\r\nProxy-Authorization: Basic Y2hvcGluOng=\r\n\r\n";
	let connection = await relay(forwarding, `${LAUNCH_LINE}${secret}\n${request}`);
	await settle();
	connection.socket.write(Buffer.from([0, 255, 10, 13]));
	await settle();
	expect(host.text(0)).toBe(`${request}\u0000\u00ff\n\r`);
	expect(other.received).toEqual([]);
	host.sockets[0]!.write("HTTP/1.1 200 Connection established\r\n\r\n");
	await settle();
	expect(connection.heard()).toBe("HTTP/1.1 200 Connection established\r\n\r\n");
});

test("a connection that doesn't name a live launch is closed before a byte reaches any proxy", async () => {
	let host = await proxy();
	let forwarding = await forwarder();
	let secret = forwarding.add("planner-1", host.address);
	let ended = forwarding.add("planner-2", host.address);
	forwarding.drop("planner-2");
	let refused = [
		// A program in a launch that reaches the port directly, without the helper's line.
		"CONNECT api.example.com:443 HTTP/1.1\r\n\r\n",
		// Another launch's secret, a launch that ended, one off by a character, and one not in the form.
		`${LAUNCH_LINE}${ended}\n`,
		`${LAUNCH_LINE}${secret.slice(0, -1)}${secret.endsWith("A") ? "B" : "A"}\n`,
		`${LAUNCH_LINE}${secret}=\n`,
		`${LAUNCH_LINE}${secret}\r\n`,
		`${LAUNCH_LINE.toUpperCase()}${secret}\n`,
		// A line longer than any launch's line.
		`${LAUNCH_LINE}${"a".repeat(200)}`,
	];
	for (let first of refused) {
		let connection = await relay(forwarding, first);
		await connection.closed;
	}
	expect(host.received).toEqual([]);
	// The live launch still gets through.
	let connection = await relay(forwarding, `${LAUNCH_LINE}${secret}\nGET`);
	await settle();
	expect(host.text(0)).toBe("GET");
	expect(connection.socket.destroyed).toBe(false);
});

test("a connection that never finishes its line is closed at the deadline, and only so many may wait at once", async () => {
	expect(FIRST_LINE_MS).toBe(5_000);
	let host = await proxy();
	let forwarding = await forwarder({ firstLineMs: 200 });
	let secret = forwarding.add("planner-1", host.address);
	let slow = await relay(forwarding, LAUNCH_LINE);
	let started = Date.now();
	await slow.closed;
	expect(Date.now() - started).toBeGreaterThanOrEqual(150);
	let waiting = await Promise.all(
		Array.from({ length: UNNAMED_CONNECTIONS }, () => relay(forwarding, "chopin")),
	);
	let over = await relay(forwarding, `${LAUNCH_LINE}${secret}\n`);
	await over.closed;
	expect(waiting.every(connection => !connection.socket.destroyed)).toBe(true);
	expect(host.received).toEqual([]);
	// Once they are closed, a connection may wait again.
	for (let connection of waiting) connection.socket.destroy();
	await Promise.all(waiting.map(connection => connection.closed));
	await settle();
	await relay(forwarding, `${LAUNCH_LINE}${secret}\nGET`);
	await settle();
	expect(host.text(0)).toBe("GET");
});

test("a launch's end closes every connection of it, the one still dialling its proxy too, and nothing more reaches the proxy", async () => {
	let host = await proxy();
	let forwarding = await forwarder();
	let secret = forwarding.add("planner-1", host.address);
	let open = await relay(forwarding, `${LAUNCH_LINE}${secret}\nfirst`);
	await settle();
	// A proxy address no machine answers (TEST-NET-1): the connection is held while its dial waits.
	let dialling = forwarding.add("planner-2", { host: "192.0.2.1", port: 9 });
	let pending = await relay(forwarding, `${LAUNCH_LINE}${dialling}\nheld`);
	await settle();
	forwarding.drop("planner-1");
	forwarding.drop("planner-2");
	await Promise.all([open.closed, pending.closed]);
	expect(host.text(0)).toBe("first");
	let again = await relay(forwarding, `${LAUNCH_LINE}${secret}\nlater`);
	await again.closed;
	expect(host.received.length).toBe(1);
});

test("adding a launch again gives it a fresh secret and ends the old one", async () => {
	let host = await proxy();
	let forwarding = await forwarder();
	let one = forwarding.add("planner-1", host.address);
	let two = forwarding.add("planner-1", host.address);
	expect(one).toMatch(/^[A-Za-z0-9_-]{43}$/);
	expect(two).not.toBe(one);
	// Adding the launch again ended its old secret.
	let old = await relay(forwarding, `${LAUNCH_LINE}${one}\nGET`);
	await old.closed;
	expect(old.heard()).toBe("");
	expect(host.received).toEqual([]);
});

test("guest-forwarder relays absolute-form HTTP and GET WebSocket upgrades cleanly to an authorization slot proxy", async () => {
	let seenPaths: string[] = [];
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, server) {
			let url = new URL(request.url);
			seenPaths.push(url.pathname + url.search);
			if (url.pathname === "/ws" && server.upgrade(request)) return undefined;
			return new Response("plain-ok");
		},
		websocket: {
			message(ws, message) {
				ws.send(`ws:${message}`);
				ws.close();
			},
		},
	});
	cleanups.push(() => server.stop(true));
	let port = server.port!;
	let launches = launchSecrets();
	let slotProxy = await startProxy({
		hosts: [`127.0.0.1:${port}`],
		launches,
		secretIn: "authorization",
	});
	cleanups.push(() => slotProxy.close());
	let proxySecret = launches.issue();
	let proxyAuth = `proxy-authorization: Basic ${
		Buffer.from(`${PROXY_USER}:${proxySecret}`).toString("base64")
	}\r\n`;

	let forwarding = await forwarder();
	let relaySecret = forwarding.add("planner-node26", { host: "127.0.0.1", port: slotProxy.port });

	// 1. Absolute-form HTTP GET through guest-forwarder -> slot proxy.
	let httpConn = await relay(
		forwarding,
		`${LAUNCH_LINE}${relaySecret}\n`
			+ `GET http://host.chopin.internal:${port}/http?n=26 HTTP/1.1\r\n`
			+ `host: host.chopin.internal:${port}\r\n`
			+ proxyAuth
			+ "\r\n",
	);
	await httpConn.closed;
	expect(httpConn.heard()).toContain("HTTP/1.1 200 OK");
	expect(httpConn.heard()).toContain("plain-ok");

	// 2. Absolute-form GET + Upgrade: websocket through guest-forwarder -> slot proxy.
	let payload = Buffer.from("node26", "utf8");
	let mask = Buffer.from([1, 2, 3, 4]);
	let frame = Buffer.alloc(6 + payload.length);
	frame[0] = 0x81;
	frame[1] = 0x80 | payload.length;
	mask.copy(frame, 2);
	for (let i = 0; i < payload.length; i++) frame[6 + i] = payload[i]! ^ mask[i & 3]!;
	let wsConn = await relay(
		forwarding,
		Buffer.concat([
			Buffer.from(
				`${LAUNCH_LINE}${relaySecret}\n`
					+ `GET ws://host.chopin.internal:${port}/ws?n=26 HTTP/1.1\r\n`
					+ `host: host.chopin.internal:${port}\r\n`
					+ proxyAuth
					+ "upgrade: websocket\r\nconnection: Upgrade\r\n"
					+ `sec-websocket-key: ${Buffer.from("forwarder-ws-16b").toString("base64")}\r\n`
					+ "sec-websocket-version: 13\r\n\r\n",
				"latin1",
			),
			frame,
		]),
	);
	await wsConn.closed;
	expect(wsConn.heard()).toStartWith("HTTP/1.1 101 ");
	expect(wsConn.heard()).toContain("ws:node26");
	expect(seenPaths).toEqual(["/http?n=26", "/ws?n=26"]);
});
