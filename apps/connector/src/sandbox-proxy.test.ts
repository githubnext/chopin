import { afterAll, expect, test } from "bun:test";
import { connect, createServer } from "node:net";
import { allowedEntry, allowedHosts } from "./sandbox-policy";
import {
	LAUNCH_LINE,
	launchSecrets,
	metadataAddress,
	privateAddress,
	type Proxy,
	PROXY_USER,
	proxyRoute,
	startProxy,
} from "./sandbox-proxy";

let servers: Array<{ close(): unknown }> = [];
let proxies: Proxy[] = [];
afterAll(async () => {
	for (let server of servers) server.close();
	await Promise.all(proxies.map(proxy => proxy.close()));
});

/** A server on loopback that says who it is to each connection, and answers a plain request. */
function listener(name: string) {
	let server = createServer(socket => {
		socket.on("data", data => {
			let text = data.toString();
			socket.end(
				text.startsWith("GET ")
					? `HTTP/1.1 200 OK\r\ncontent-length: ${name.length}\r\n\r\n${name}`
					: `${name}:${text}`,
			);
		});
	}).listen(0, "127.0.0.1");
	servers.push(server);
	return (server.address() as { port: number }).port;
}

/**
 * Ask the proxy `head`, a list of pieces written one at a time, then give it `after` once it has
 * answered; resolves with everything it said once it closes the connection, and fails if it hasn't
 * within 2 s.
 */
function ask(proxy: Proxy, head: string | string[], after?: string): Promise<string> {
	return new Promise((done, fail) => {
		let socket = connect(proxy.port, new URL(proxy.url).hostname);
		let said = "";
		socket.setEncoding("latin1");
		socket.on("connect", async () => {
			for (let [index, piece] of [head].flat().entries()) {
				if (index) await Bun.sleep(20);
				if (!socket.destroyed) socket.write(piece);
			}
		});
		// A connection the proxy resets is closed as well.
		socket.on("error", () => {});
		socket.on("data", chunk => {
			said += chunk;
			if (after && said.includes("\r\n\r\n") && !said.includes("sent")) {
				socket.write(after);
				said += "sent";
			}
		});
		let timer = setTimeout(() => {
			socket.destroy();
			fail(new Error(`the proxy kept the connection open; it said ${JSON.stringify(said)}`));
		}, 2000);
		socket.on("close", () => {
			clearTimeout(timer);
			done(said);
		});
	});
}

test("a CONNECT to a listed host and port is tunnelled, and nothing else is", async () => {
	let port = listener("echo");
	let refused: string[] = [];
	let proxy = await startProxy({
		hosts: [`127.0.0.1:${port}`],
		refused: (host, number) => refused.push(`${host}:${number}`),
	});
	proxies.push(proxy);
	// A sandbox names the host's loopback by the host's name in it.
	for (let host of ["host.chopin.internal"]) {
		let tunnelled = await ask(
			proxy,
			`CONNECT ${host}:${port} HTTP/1.1\r\nhost: ${host}:${port}\r\n\r\n`,
			"hello",
		);
		expect(tunnelled, host).toContain("HTTP/1.1 200 Connection Established");
		expect(tunnelled, host).toContain("echo:hello");
	}
	let other = await ask(proxy, "CONNECT example.org:443 HTTP/1.1\r\nhost: example.org:443\r\n\r\n");
	expect(other).toContain("HTTP/1.1 403 Forbidden");
	expect(other).toContain("example.org:443 is not on the allow list");
	let wrongPort = await ask(
		proxy,
		`CONNECT host.chopin.internal:${port + 1} HTTP/1.1\r\nhost: host.chopin.internal:${
			port + 1
		}\r\n\r\n`,
	);
	expect(wrongPort).toContain("403 Forbidden");
	// Each refused destination is said once, however often it is asked for.
	await ask(proxy, "CONNECT example.org:443 HTTP/1.1\r\n\r\n");
	expect(refused).toEqual(["example.org:443", `host.chopin.internal:${port + 1}`]);
});

test("a request for a sandbox's own loopback is refused, whatever the list allows on the host's", async () => {
	let port = listener("reached");
	let forms = [
		"127.0.0.1",
		"localhost",
		"[::1]",
		"127.0.0.2",
		"app.localhost",
		"0.0.0.0",
		"localhost..",
		"2130706433",
		"0177.0.0.1",
		"0x7f.1",
		"127.1",
		"0",
		"%31%32%37.0.0.1",
		"[0:0:0:0:0:0:0:1]",
		"[::ffff:7f00:1]",
		"[::]",
		"[::ffff:0:0]",
	];
	// Even a list that names the loopback in these forms takes none of them to the host's.
	let proxy = await startProxy({ hosts: forms.map(host => `${host}:${port}`) });
	proxies.push(proxy);
	for (let host of forms) {
		let tunnel = await ask(
			proxy,
			`CONNECT ${host}:${port} HTTP/1.1\r\nhost: ${host}:${port}\r\n\r\n`,
			"x",
		);
		expect(tunnel, host).toContain("403 Forbidden");
		expect(tunnel, host).toContain(
			`${host}:${port} is the sandbox's own loopback, which it reaches without this proxy (NO_PROXY=localhost,127.0.0.1,::1,[::1])`,
		);
		expect(tunnel, host).not.toContain("reached:");
		let page = await ask(
			proxy,
			`GET http://${host}:${port}/ HTTP/1.1\r\nhost: ${host}:${port}\r\n\r\n`,
		);
		expect(page, host).toContain("403 Forbidden");
		expect(page, host).not.toContain("reached");
	}
});

test("a plain HTTP request to a listed host is forwarded, and one to another is refused", async () => {
	let port = listener("page");
	let proxy = await startProxy({ hosts: [`127.0.0.1:${port}`] });
	proxies.push(proxy);
	let answer = await ask(
		proxy,
		`GET http://host.chopin.internal:${port}/x?y=1 HTTP/1.1\r\nhost: host.chopin.internal:${port}\r\nproxy-connection: keep-alive\r\n\r\n`,
	);
	expect(answer).toContain("HTTP/1.1 200 OK");
	expect(answer).toEndWith("page");
	let refused = await ask(proxy, "GET http://example.org/ HTTP/1.1\r\nhost: example.org\r\n\r\n");
	expect(refused).toContain("403 Forbidden");
	let nonsense = await ask(proxy, "GET /not-a-proxy-request HTTP/1.1\r\n\r\n");
	expect(nonsense).toContain("400 Bad Request");
});

/** A masked client frame, as RFC 6455 has a client send one: a text message of under 126 bytes. */
function textFrame(text: string) {
	let payload = Buffer.from(text);
	let mask = [1, 2, 3, 4];
	let masked = Buffer.alloc(payload.length);
	for (let index = 0; index < payload.length; index++) {
		masked[index] = payload[index]! ^ mask[index % 4]!;
	}
	return Buffer.concat([Buffer.from([0x81, 0x80 | payload.length, ...mask]), masked]);
}

/** Send `head` to the proxy, then a frame once it has said 101, and collect what comes back. */
function upgrade(proxy: Proxy, head: string, frame?: Buffer): Promise<Buffer> {
	return new Promise(done => {
		let socket = connect(proxy.port, "127.0.0.1");
		let said = Buffer.alloc(0);
		let sent = false;
		socket.on("connect", () => socket.write(head));
		socket.on("data", (chunk: Buffer) => {
			said = Buffer.concat([said, chunk]);
			if (frame && !sent && said.includes("\r\n\r\n") && said.includes(" 101 ")) {
				sent = true;
				socket.write(frame);
			}
			// A frame the server sent back is a short one that follows the head.
			let end = said.indexOf("\r\n\r\n");
			if (end >= 0 && said.length > end + 4 + 2 && said.includes(" 101 ")) socket.end();
		});
		socket.on("close", () => done(said));
		setTimeout(() => socket.destroy(), 3000);
	});
}

test("a WebSocket upgrade sent as a plain request, without CONNECT, reaches a listed server and its frames pass both ways", async () => {
	// What the server was sent as headers: it takes an upgrade only from a request that asks for one.
	let asked: Array<{ connection: string | null; upgrade: string | null }> = [];
	let echo = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, server) {
			asked.push({
				connection: request.headers.get("connection"),
				upgrade: request.headers.get("upgrade"),
			});
			return server.upgrade(request) ? undefined : new Response("not a socket", { status: 426 });
		},
		websocket: {
			message(socket, message) {
				socket.send(`echo:${message}`);
			},
		},
	});
	let port = echo.port!;
	try {
		let proxy = await startProxy({ hosts: [`127.0.0.1:${port}`] });
		proxies.push(proxy);
		let key = Buffer.from("0123456789abcdef").toString("base64");
		let head = (scheme: string) =>
			`GET ${scheme}://host.chopin.internal:${port}/socket?a=1 HTTP/1.1\r\nhost: host.chopin.internal:${port}\r\n`
			+ `upgrade: websocket\r\nconnection: keep-alive, Upgrade\r\nproxy-connection: keep-alive\r\n`
			+ `sec-websocket-key: ${key}\r\nsec-websocket-version: 13\r\n\r\n`;
		for (let scheme of ["http", "ws"]) {
			let said = await upgrade(proxy, head(scheme), textFrame("hello"));
			let text = said.toString("latin1");
			expect(text, `${scheme} upgrade`).toStartWith("HTTP/1.1 101 ");
			expect(text.toLowerCase()).toContain("upgrade: websocket");
			let accept = new Bun.CryptoHasher("sha1")
				.update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
			expect(text).toContain(accept);
			// The server's reply is an unmasked frame: text, 10 bytes, "echo:hello".
			expect(said.subarray(said.indexOf("\r\n\r\n") + 4).toString("latin1")).toBe(
				"\x81\x0aecho:hello",
			);
			// The proxy sent on the two headers an upgrade is made of, not the client's own keep-alive.
			expect(asked.at(-1)).toEqual({ connection: "Upgrade", upgrade: "websocket" });
		}
		// A request that isn't an upgrade is still sent on once and closed.
		let plain = await ask(
			proxy,
			`GET http://host.chopin.internal:${port}/socket HTTP/1.1\r\nhost: host.chopin.internal:${port}\r\nconnection: keep-alive\r\n\r\n`,
		);
		expect(plain).toContain("426");
		// The allow list holds for an upgrade as for any request.
		let off = await upgrade(proxy, head("http").replaceAll(`${port}`, `${port + 1}`));
		expect(off.toString("latin1")).toContain("403 Forbidden");
	} finally {
		echo.stop(true);
	}
});

test("a built-in name that leads to a private address is refused, unless the entry is a local one", async () => {
	let port = listener("inside");
	let proxy = await startProxy({
		hosts: [...allowedHosts("https://chopin.example.com"), "localhost:" + port],
		resolve: async () => ["127.0.0.1"],
	});
	proxies.push(proxy);
	for (let host of ["api.github.com", "registry.npmjs.org", "api.openai.com"]) {
		let rebound = await ask(proxy, `CONNECT ${host}:443 HTTP/1.1\r\nhost: ${host}:443\r\n\r\n`);
		expect(rebound, host).toContain("403 Forbidden");
		expect(rebound, host).toContain("resolves to a private address");
	}
	let local = await ask(
		proxy,
		`CONNECT host.chopin.internal:${port} HTTP/1.1\r\nhost: host.chopin.internal:${port}\r\n\r\n`,
		"hi",
	);
	expect(local).toContain("200 Connection Established");
	expect(local).toContain("inside:hi");
});

test("Chopin's own origin and the hosts the owner added are reached on a private network, and no other name that leads there is", async () => {
	let port = listener("private");
	let origin = `http://chopin.private.example:${port}`;
	let proxy = await startProxy({
		hosts: allowedHosts(origin, [`registry.corp.example:${port}`]),
		resolve: async () => ["127.0.0.1"],
	});
	proxies.push(proxy);
	for (let host of ["chopin.private.example", "registry.corp.example"]) {
		let tunnelled = await ask(
			proxy,
			`CONNECT ${host}:${port} HTTP/1.1\r\nhost: ${host}:${port}\r\n\r\n`,
			"hi",
		);
		expect(tunnelled, host).toContain("200 Connection Established");
		expect(tunnelled, host).toContain("private:hi");
	}
	// A plain request to the origin is forwarded as well.
	let page = await ask(
		proxy,
		`GET http://chopin.private.example:${port}/ HTTP/1.1\r\nhost: chopin.private.example:${port}\r\n\r\n`,
	);
	expect(page).toContain("200 OK");
	// What the owner did not add is still refused, listed by the built-in lists or not.
	let github = await ask(proxy, "CONNECT api.github.com:443 HTTP/1.1\r\n\r\n");
	expect(github).toContain("resolves to a private address");
	let unlisted = await ask(
		proxy,
		`CONNECT other.private.example:${port} HTTP/1.1\r\nhost: other.private.example:${port}\r\n\r\n`,
	);
	expect(unlisted).toContain("is not on the allow list");
});

test("a cloud's metadata or host service is never reached, named directly, through a name that resolves there, or as an owner's own host", async () => {
	let port = listener("metadata");
	// Each, and an IPv4 one mapped into IPv6 in every form it can be written: Node and the proxy
	// connect to the IPv4 address whichever it is.
	let metadata = [
		"169.254.169.254",
		"169.254.0.1",
		"fd00:ec2::254",
		"FD00:0EC2:0000::0254",
		"fe80::a9fe:a9fe",
		"fe80::1%eth0",
		"168.63.129.16",
		"::ffff:169.254.169.254",
		"::ffff:a9fe:a9fe",
		"::ffff:a83f:8110",
		"0:0:0:0:0:ffff:a9fe:a9fe",
		"0:0:0:0:0:ffff:169.254.169.254",
	];
	for (let address of metadata) expect(metadataAddress(address), address).toBe(true);
	for (
		let address of [
			"140.82.112.3",
			"10.1.2.3",
			"fd00::1",
			"168.63.129.17",
			"fe8::1",
			"::ffff:8c52:7003",
		]
	) {
		expect(metadataAddress(address), address).toBe(false);
	}
	for (let address of metadata.filter(address => !address.includes("%"))) {
		// The owner listed the address itself, a name that resolves there, and a built-in name does.
		let owner = address.includes(":") ? `[${address}]:${port}` : `${address}:${port}`;
		let proxy = await startProxy({
			hosts: allowedHosts("https://chopin.example.com", [
				owner,
				`metadata.corp.example:${port}`,
			]),
			resolve: async () => [address],
		});
		proxies.push(proxy);
		for (
			let target of [
				owner,
				`metadata.corp.example:${port}`,
				"api.github.com:443",
				"metadata.google.internal:80",
			]
		) {
			let tunnel = await ask(proxy, `CONNECT ${target} HTTP/1.1\r\nhost: ${target}\r\n\r\n`, "hi");
			expect(tunnel, `${address} as ${target}`).toMatch(/^HTTP\/1\.1 4\d\d /);
			expect(tunnel, `${address} as ${target}`).not.toContain("metadata:hi");
			// A listed target the proxy reads (all but a mapped address written with dots, which a
			// CONNECT line can't carry) is refused for where it leads.
			if (!target.startsWith("metadata.google.internal") && !/:.*\./.test(target)) {
				expect(tunnel, `${address} as ${target}`).toContain("resolves to a cloud metadata address");
			}
			let page = await ask(
				proxy,
				`GET http://${target}/metadata/identity/oauth2/token HTTP/1.1\r\nhost: ${target}\r\nmetadata: true\r\n\r\n`,
			);
			expect(page, `${address} as ${target}`).toMatch(/^HTTP\/1\.1 4\d\d /);
		}
	}
});

test("an address of this machine or its networks is private; a public one is not", () => {
	for (
		let address of [
			"127.0.0.1",
			"10.1.2.3",
			"172.16.0.1",
			"172.31.255.255",
			"192.168.1.1",
			"169.254.169.254",
			"100.64.0.1",
			"0.0.0.0",
			"::1",
			"fe80::1",
			"fd00::1",
			"::ffff:127.0.0.1",
			"::ffff:7f00:1",
			"::ffff:a00:1",
			"0:0:0:0:0:ffff:c0a8:101",
			"FE80::1",
			"fe80::1%eth0",
			// Anything but a public unicast address: IPv4 embedded in IPv6 by NAT64 or 6to4, the
			// documentation and broadcast ranges, Azure's host service, and what is no address.
			"64:ff9b::a9fe:a9fe",
			"2002:a9fe:a9fe::1",
			"192.0.2.1",
			"255.255.255.255",
			"168.63.129.16",
			"not-an-address",
		]
	) {
		expect(privateAddress(address), address).toBe(true);
	}
	for (let address of ["140.82.112.3", "172.32.0.1", "8.8.8.8", "2606:4700::1111"]) {
		expect(privateAddress(address)).toBe(false);
	}
});

test("a host added once the proxy runs, as the machine's database is, is tunnelled from then on", async () => {
	let port = listener("database");
	let hosts = ["chopin.example:443"];
	let proxy = await startProxy({ hosts });
	proxies.push(proxy);
	let before = await ask(proxy, `CONNECT host.chopin.internal:${port} HTTP/1.1\r\n\r\n`);
	expect(before).toContain("403 Forbidden");
	hosts.push(`127.0.0.1:${port}`);
	let after = await ask(proxy, `CONNECT host.chopin.internal:${port} HTTP/1.1\r\n\r\n`, "startup");
	expect(after).toContain("HTTP/1.1 200 Connection Established");
	expect(after).toContain("database:startup");
});

test("the host's loopback is reached by the host's name, on a port a loopback entry allows, and 10.0.0.1 only as a host of the operator's network when listed", () => {
	let hosts = [
		"host.chopin.internal:5432",
		"127.0.0.1:43123",
		"[::1]:8787",
		"registry.corp.example",
	];
	expect(proxyRoute(hosts, "host.chopin.internal", 5432)).toEqual({
		target: "127.0.0.1",
		entries: ["host.chopin.internal:5432"],
	});
	expect(proxyRoute(hosts, "HOST.CHOPIN.INTERNAL.", 43123)).toEqual({
		target: "127.0.0.1",
		entries: ["127.0.0.1:43123"],
	});
	expect(proxyRoute(hosts, "10.0.0.1", 8787)).toEqual({ refused: "not listed" });
	expect(proxyRoute(hosts, "host.chopin.internal", 5433)).toEqual({ refused: "not listed" });
	expect(proxyRoute(hosts, "2130706433", 43123)).toEqual({ refused: "own loopback" });
	// An operator who lists 10.0.0.1 means a host of their own network by it.
	let lan = [...hosts, "10.0.0.1:8787"];
	expect(proxyRoute(lan, "10.0.0.1", 8787)).toEqual({
		target: "10.0.0.1",
		entries: ["10.0.0.1:8787"],
	});
	expect(proxyRoute(lan, "host.chopin.internal", 8787)).toEqual({
		target: "::1",
		entries: ["[::1]:8787"],
	});
});

test("a database on this machine's ::1 is reached there by the host's name, not at 127.0.0.1", () => {
	expect(proxyRoute([allowedEntry("[::1]:5432")!], "host.chopin.internal", 5432)).toEqual({
		target: "::1",
		entries: ["[::1]:5432"],
	});
	expect(proxyRoute([allowedEntry("[::1]:5432")!], "[::1]", 5432)).toEqual({
		refused: "own loopback",
	});
});

test("a proxy that serves launches tunnels only connections that open with a live launch's secret", async () => {
	let port = listener("echo");
	let launches = launchSecrets();
	let proxy = await startProxy({ hosts: [`127.0.0.1:${port}`], launches });
	proxies.push(proxy);
	let secret = launches.issue();
	let connect =
		`CONNECT host.chopin.internal:${port} HTTP/1.1\r\nhost: host.chopin.internal:${port}\r\n\r\n`;
	let tunnelled = await ask(proxy, `${LAUNCH_LINE}${secret}\n${connect}`, "hello");
	expect(tunnelled).toContain("HTTP/1.1 200 Connection Established");
	expect(tunnelled).toContain("echo:hello");
	// The line may come in pieces, split between its `\r` and `\n` too, and a plain request follows
	// it as well as a CONNECT does.
	let plain = await ask(proxy, [
		LAUNCH_LINE,
		secret.slice(0, 20),
		`${secret.slice(20)}\r`,
		`\nGET http://host.chopin.internal:${port}/ HTTP/1.1\r\nhost: x\r\n\r\n`,
	]);
	expect(plain).toContain("HTTP/1.1 200 OK");
	// Without the line, with a secret of the same shape this proxy never issued while one it did is
	// live, with a live one and more after it, or with one that ended: closed, and nothing said, not
	// even what was wrong.
	expect(await ask(proxy, connect)).toBe("");
	let unissued = launchSecrets().issue();
	expect(unissued).toHaveLength(secret.length);
	expect(launches.live(secret)).toBe(true);
	expect(await ask(proxy, `${LAUNCH_LINE}${unissued}\n${connect}`)).toBe("");
	expect(await ask(proxy, `${LAUNCH_LINE}${secret}x\n${connect}`)).toBe("");
	launches.end(secret);
	expect(await ask(proxy, `${LAUNCH_LINE}${secret}\n${connect}`)).toBe("");
});

/**
 * A server on loopback that echoes what each connection sends, for as long as it stays open, and
 * counts the connections it took and those still open.
 */
function echoer() {
	let taken = 0;
	let open = 0;
	let server = createServer(socket => {
		taken++;
		open++;
		socket.once("close", () => open--);
		socket.on("error", () => {});
		socket.on("data", data => socket.write(`echo:${data}`));
	}).listen(0, "127.0.0.1");
	servers.push(server);
	return {
		port: (server.address() as { port: number }).port,
		taken: () => taken,
		open: () => open,
	};
}

/** Waits until `check` holds; fails if it doesn't within 2 s. */
async function until(check: () => boolean, what: string) {
	for (let waited = 0; !check(); waited += 10) {
		if (waited >= 2000) throw new Error(`waited 2 s for ${what}`);
		await Bun.sleep(10);
	}
}

/** A connection to the proxy, and what it has said on it so far. */
async function connection(proxy: Proxy) {
	let socket = connect(proxy.port, "127.0.0.1");
	let said = "";
	let closed = false;
	socket.setEncoding("latin1");
	socket.on("data", chunk => (said += chunk));
	socket.on("error", () => {});
	socket.once("close", () => (closed = true));
	await new Promise(done => socket.once("connect", done));
	return {
		socket,
		said: () => said,
		hears: (text: string) => until(() => said.includes(text), `the proxy to say ${text}`),
		closes: () => until(() => closed, "the proxy to close the connection"),
	};
}

test("a launch's line longer than its limit is closed at once, and never compared", async () => {
	let launches = launchSecrets();
	let compared: number[] = [];
	let proxy = await startProxy({
		hosts: [],
		launches: {
			...launches,
			live(secret) {
				compared.push(secret.length);
				return launches.live(secret);
			},
			hold(secret, socket) {
				compared.push(secret.length);
				return launches.hold(secret, socket);
			},
		},
	});
	proxies.push(proxy);
	launches.issue();
	// One that never ends is not waited for, and one that ends past the limit is not read.
	expect(await ask(proxy, `${LAUNCH_LINE}${"a".repeat(200)}`)).toBe("");
	expect(await ask(proxy, `${LAUNCH_LINE}${"a".repeat(50_000)}\n`)).toBe("");
	expect(compared).toEqual([]);
});

test("a launch's connections waiting for their request close as it ends", async () => {
	let launches = launchSecrets();
	let held = Promise.withResolvers<void>();
	let proxy = await startProxy({
		hosts: [],
		launches: {
			...launches,
			hold(secret, socket) {
				let live = launches.hold(secret, socket);
				held.resolve();
				return live;
			},
		},
	});
	proxies.push(proxy);
	let secret = launches.issue();
	// The relay writes the line as a program in the launch connects, before the program says anything.
	let idle = await connection(proxy);
	idle.socket.write(`${LAUNCH_LINE}${secret}\n`);
	await held.promise;
	launches.end(secret);
	await idle.closes();
	expect(idle.said()).toBe("");
});

test("a launch that ends while its destination is looked up is connected nowhere", async () => {
	let destination = echoer();
	let launches = launchSecrets();
	let looking = Promise.withResolvers<void>();
	let found = Promise.withResolvers<void>();
	let proxy = await startProxy({
		hosts: [`registry.corp.example:${destination.port}`],
		launches,
		resolve: async () => {
			looking.resolve();
			await found.promise;
			return ["127.0.0.1"];
		},
	});
	proxies.push(proxy);
	let secret = launches.issue();
	let client = await connection(proxy);
	client.socket.write(
		`${LAUNCH_LINE}${secret}\nCONNECT registry.corp.example:${destination.port} HTTP/1.1\r\n\r\n`,
	);
	await looking.promise;
	launches.end(secret);
	found.resolve();
	await client.closes();
	expect(client.said()).toBe("");
	// A connection the proxy made would have reached the destination by now.
	await Bun.sleep(100);
	expect(destination.taken()).toBe(0);
});

test("a launch's tunnels and upgraded connections close as it ends, and another launch's stay", async () => {
	let destination = echoer();
	let launches = launchSecrets();
	let proxy = await startProxy({ hosts: [`127.0.0.1:${destination.port}`], launches });
	proxies.push(proxy);
	let [ending, staying] = [launches.issue(), launches.issue()];
	let connect = `CONNECT host.chopin.internal:${destination.port} HTTP/1.1\r\n\r\n`;
	let tunnel = await connection(proxy);
	tunnel.socket.write(`${LAUNCH_LINE}${ending}\n${connect}`);
	await tunnel.hears("200 Connection Established");
	tunnel.socket.write("one");
	await tunnel.hears("echo:one");
	let upgraded = await connection(proxy);
	upgraded.socket.write(
		`${LAUNCH_LINE}${ending}\nGET http://host.chopin.internal:${destination.port}/ HTTP/1.1\r\n`
			+ "upgrade: websocket\r\nconnection: Upgrade\r\n\r\n",
	);
	await upgraded.hears("echo:GET / HTTP/1.1");
	let other = await connection(proxy);
	other.socket.write(`${LAUNCH_LINE}${staying}\n${connect}`);
	await other.hears("200 Connection Established");
	await until(() => destination.open() === 3, "three connections at the destination");
	launches.end(ending);
	await tunnel.closes();
	await upgraded.closes();
	await until(() => destination.open() === 1, "the ended launch's connections to close there");
	other.socket.write("two");
	await other.hears("echo:two");
	other.socket.destroy();
});

test("a connection of a launch that doesn't send its request in time is closed, and a tunnel opened in time is not", async () => {
	let destination = echoer();
	let launches = launchSecrets();
	let proxy = await startProxy({
		hosts: [`127.0.0.1:${destination.port}`],
		launches,
		headTimeout: 200,
	});
	proxies.push(proxy);
	let secret = launches.issue();
	let connect = `CONNECT host.chopin.internal:${destination.port} HTTP/1.1\r\n\r\n`;
	// Neither one that sends nothing, nor one that sends its line and not all of its request.
	expect(await ask(proxy, "")).toBe("");
	expect(await ask(proxy, `${LAUNCH_LINE}${secret}\n${connect.slice(0, 20)}`)).toBe("");
	let tunnel = await connection(proxy);
	tunnel.socket.write(`${LAUNCH_LINE}${secret}\n${connect}`);
	await tunnel.hears("200 Connection Established");
	await Bun.sleep(400);
	tunnel.socket.write("later");
	await tunnel.hears("echo:later");
	tunnel.socket.destroy();
});

test("a launch left running by a connector that died is refused by the next connector's proxy", async () => {
	let port = listener("echo");
	let connect =
		`CONNECT host.chopin.internal:${port} HTTP/1.1\r\nhost: host.chopin.internal:${port}\r\n\r\n`;
	let before = launchSecrets();
	let first = await startProxy({ hosts: [`127.0.0.1:${port}`], launches: before });
	let secret = before.issue();
	expect(await ask(first, `${LAUNCH_LINE}${secret}\n${connect}`, "hi")).toContain("echo:hi");
	await first.close();
	// The connector starts again: a new proxy, which issued nothing yet. The old launch's relay still
	// opens its connections with the old secret.
	let after = await startProxy({ hosts: [`127.0.0.1:${port}`], launches: launchSecrets() });
	proxies.push(after);
	expect(await ask(after, `${LAUNCH_LINE}${secret}\n${connect}`, "hi")).toBe("");
});

test("a launch's secret is unguessable and live until it ends", () => {
	let launches = launchSecrets();
	let one = launches.issue();
	let two = launches.issue();
	expect(one).not.toBe(two);
	expect(one).toMatch(/^[A-Za-z0-9_-]{43}$/);
	expect(launches.live(one) && launches.live(two)).toBe(true);
	launches.end(one);
	expect(launches.live(one)).toBe(false);
	expect(launches.live(two)).toBe(true);
	expect(launches.live("")).toBe(false);
});

/** `Proxy-Authorization` naming `secret` as a guest's client sends it, for `user`. */
function authorization(secret: string, user = PROXY_USER) {
	return `proxy-authorization: Basic ${Buffer.from(`${user}:${secret}`).toString("base64")}\r\n`;
}

test.skipIf(process.platform !== "linux")(
	"a guest machine's proxy listens only where it is told, and serves only requests naming a live launch's secret as proxy authentication",
	async () => {
		let port = listener("echo");
		let launches = launchSecrets();
		let proxy = await startProxy({
			hosts: [`127.0.0.1:${port}`],
			launches,
			secretIn: "authorization",
			listen: { host: "127.0.0.2", port: 0 },
		});
		proxies.push(proxy);
		expect(proxy.url).toBe(`http://127.0.0.2:${proxy.port}`);
		// Not on the host's loopback, nor anywhere else it wasn't told.
		let elsewhere = await new Promise<string>(done => {
			// An address nothing else in this test run listens on: one there is the proxy's, bound too wide.
			let socket = connect(proxy.port, "127.0.0.3");
			socket.on("connect", () => {
				socket.destroy();
				done("connected");
			});
			socket.on("error", error => done((error as NodeJS.ErrnoException).code ?? "error"));
		});
		expect(elsewhere).toBe("ECONNREFUSED");
		let secret = launches.issue();
		let connectTo =
			`CONNECT host.chopin.internal:${port} HTTP/1.1\r\nhost: host.chopin.internal:${port}\r\n`;
		let tunnelled = await ask(proxy, `${connectTo}${authorization(secret)}\r\n`, "hello");
		expect(tunnelled).toContain("HTTP/1.1 200 Connection Established");
		expect(tunnelled).toContain("echo:hello");
		// Without it, as another user, with a secret it never issued, or one that ended: 407 and closed.
		let refused =
			'HTTP/1.1 407 Proxy Authentication Required\r\nproxy-authenticate: Basic realm="chopin"';
		expect(await ask(proxy, `${connectTo}\r\n`)).toStartWith(refused);
		expect(await ask(proxy, `${connectTo}${authorization(secret, "someone")}\r\n`)).toStartWith(
			refused,
		);
		expect(await ask(proxy, `${connectTo}${authorization(launchSecrets().issue())}\r\n`))
			.toStartWith(refused);
		expect(await ask(proxy, `GET http://host.chopin.internal:${port}/ HTTP/1.1\r\nhost: x\r\n\r\n`))
			.toStartWith(refused);
		// A tunnel of a launch that ends is closed as it ends.
		let open = connect(proxy.port, "127.0.0.2");
		let closed = new Promise<void>(done => open.on("close", () => done()));
		open.on("error", () => {});
		let established = new Promise<void>(done => open.on("data", () => done()));
		open.write(`${connectTo}${authorization(secret)}\r\n`);
		await established;
		launches.end(secret);
		await closed;
		expect(await ask(proxy, `${connectTo}${authorization(secret)}\r\n`)).toStartWith(refused);
	},
);

test("a plain request's proxy authentication never reaches its destination", async () => {
	let heard = "";
	let upstream = createServer(socket => {
		socket.on("data", data => {
			heard += data.toString("latin1");
			if (heard.includes("\r\n\r\n")) socket.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok");
		});
	}).listen(0, "127.0.0.1");
	servers.push(upstream);
	let port = (upstream.address() as { port: number }).port;
	let launches = launchSecrets();
	let proxy = await startProxy({
		hosts: [`127.0.0.1:${port}`],
		launches,
		secretIn: "authorization",
	});
	proxies.push(proxy);
	let secret = launches.issue();
	let answer = await ask(
		proxy,
		`GET http://host.chopin.internal:${port}/x HTTP/1.1\r\nhost: x\r\n${
			authorization(secret)
		}proxy-connection: keep-alive\r\n\r\n`,
	);
	expect(answer).toContain("HTTP/1.1 200 OK");
	expect(heard).toStartWith("GET /x HTTP/1.1\r\n");
	expect(heard.toLowerCase()).not.toContain("proxy-authorization");
	expect(heard.toLowerCase()).not.toContain("proxy-connection");
	expect(heard).not.toContain(secret);
});

test("a plain request whose secret is its own header goes on alone: its body by its length, and nothing sent after it", async () => {
	let heard = "";
	let upstream = createServer(socket => {
		socket.on("data", data => {
			heard += data.toString("latin1");
		});
		// Answers once the request's body is in, then closes.
		setTimeout(() => socket.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok"), 100);
	}).listen(0, "127.0.0.1");
	servers.push(upstream);
	let port = (upstream.address() as { port: number }).port;
	let launches = launchSecrets();
	let proxy = await startProxy({
		hosts: [`127.0.0.1:${port}`],
		launches,
		secretIn: "authorization",
	});
	proxies.push(proxy);
	let secret = launches.issue();
	let first = `POST http://host.chopin.internal:${port}/a HTTP/1.1\r\nhost: x\r\n${
		authorization(secret)
	}content-length: 5\r\n\r\nhello`;
	// A second request, pipelined, with a secret that was never checked.
	let second = `GET http://host.chopin.internal:${port}/b HTTP/1.1\r\nhost: x\r\n${
		authorization("not-checked")
	}\r\n\r\n`;
	let answer = await ask(proxy, [first + second, "more after it"]);
	expect(answer).toContain("HTTP/1.1 200 OK");
	expect(heard).toStartWith("POST /a HTTP/1.1\r\n");
	expect(heard).toEndWith("\r\n\r\nhello");
	expect(heard).not.toContain("GET /b");
	expect(heard).not.toContain("not-checked");
	expect(heard.toLowerCase()).not.toContain("proxy-authorization");
	// A body of any other framing, or an upgrade, isn't taken: it could carry a request unchecked.
	for (
		let header of [
			"transfer-encoding: chunked",
			"content-length: 1\r\ncontent-length: 2",
			"connection: upgrade\r\nupgrade: websocket",
		]
	) {
		let refused = await ask(
			proxy,
			`POST http://host.chopin.internal:${port}/c HTTP/1.1\r\nhost: x\r\n${
				authorization(secret)
			}${header}\r\n\r\n`,
		);
		expect(refused, header).toStartWith("HTTP/1.1 411 Length Required");
	}
	// A body that comes in pieces after its head goes on to its length, and the request after it doesn't.
	heard = "";
	let head = `POST http://host.chopin.internal:${port}/d HTTP/1.1\r\nhost: x\r\n${
		authorization(secret)
	}content-length: 11\r\n\r\n`;
	let pieces = await ask(proxy, [`${head}hel`, "lo wor", `ld${second}`]);
	expect(pieces).toContain("HTTP/1.1 200 OK");
	expect(heard).toStartWith("POST /d HTTP/1.1\r\n");
	expect(heard).toEndWith("\r\n\r\nhello world");
	expect(heard).not.toContain("not-checked");
});

test("a head its destination could read another way is refused before any destination is reached", async () => {
	let heard = "";
	let reached = 0;
	let upstream = createServer(socket => {
		reached++;
		socket.on("data", data => {
			heard += data.toString("latin1");
		});
		setTimeout(() => socket.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok"), 100);
	}).listen(0, "127.0.0.1");
	servers.push(upstream);
	let port = (upstream.address() as { port: number }).port;
	let launches = launchSecrets();
	let proxy = await startProxy({
		hosts: [`127.0.0.1:${port}`],
		launches,
		secretIn: "authorization",
	});
	proxies.push(proxy);
	let secret = launches.issue();
	let target = `http://host.chopin.internal:${port}/a`;
	let heads = {
		"a lone LF in a field": `GET ${target} HTTP/1.1\r\nx-a: 1\n${authorization("not-checked")}${
			authorization(secret)
		}\r\n`,
		"a lone CR in a field": `GET ${target} HTTP/1.1\r\nx-a: 1\rcontent-length: 9\r\n${
			authorization(secret)
		}\r\n`,
		"a folded line": `GET ${target} HTTP/1.1\r\nx-a: 1\r\n content-length: 9\r\n${
			authorization(secret)
		}\r\n`,
		"a space before a colon": `GET ${target} HTTP/1.1\r\ncontent-length : 9\r\n${
			authorization(secret)
		}\r\n`,
		"a control character in a value": `GET ${target} HTTP/1.1\r\nx-a: 1\u0000\r\n${
			authorization(secret)
		}\r\n`,
		"a request line of three spaces": `GET  ${target} HTTP/1.1\r\n${authorization(secret)}\r\n`,
		"a request line of another version": `GET ${target} HTTP/2.0\r\n${authorization(secret)}\r\n`,
		"a lone LF in a request line": `GET ${target}\nx HTTP/1.1\r\n${authorization(secret)}\r\n`,
		"a CONNECT with a lone LF": `CONNECT 127.0.0.1:${port} HTTP/1.1\r\nx-a: 1\n\r\n${
			authorization(secret)
		}\r\n`,
	};
	for (let [what, head] of Object.entries(heads)) {
		let answer = await ask(proxy, head);
		expect(answer, what).toStartWith("HTTP/1.1 400 Bad Request");
	}
	expect(reached).toBe(0);
	// A head every parser reads alike goes on as its fields, each written plainly, its length as framed.
	let answer = await ask(
		proxy,
		`POST ${target} HTTP/1.1\r\nhost: x\r\nX-Spaced: \t v w \t\r\n${
			authorization(secret)
		}Content-Length:  005 \r\n\r\nhello`,
	);
	expect(answer).toContain("HTTP/1.1 200 OK");
	expect(reached).toBe(1);
	expect(heard).toBe(
		"POST /a HTTP/1.1\r\nhost: x\r\nX-Spaced: v w\r\ncontent-length: 5\r\nconnection: close\r\n\r\nhello",
	);
});

function slotWsHead(scheme: "http" | "ws", auth: string, targetPort: number) {
	return `GET ${scheme}://host.chopin.internal:${targetPort}/ws?v=26 HTTP/1.1\r\n`
		+ `host: host.chopin.internal:${targetPort}\r\n`
		+ auth
		+ "upgrade: websocket\r\nconnection: keep-alive, Upgrade\r\nproxy-connection: keep-alive\r\n"
		+ `sec-websocket-key: ${Buffer.from("slot-ws-16-bytes").toString("base64")}\r\n`
		+ "sec-websocket-version: 13\r\n\r\n";
}

test("an authorization-authenticated slot proxy forwards absolute-form GET WebSocket upgrades (http:// and ws://) both ways and enforces allowlist, auth, and teardown", async () => {
	let asked: Array<
		{ path: string; auth: string | null; connection: string | null; upgrade: string | null }
	> = [];
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, server) {
			let url = new URL(request.url);
			asked.push({
				path: url.pathname + url.search,
				auth: request.headers.get("proxy-authorization"),
				connection: request.headers.get("connection"),
				upgrade: request.headers.get("upgrade"),
			});
			return server.upgrade(request) ? undefined : new Response("not a socket", { status: 426 });
		},
		websocket: {
			message(ws, message) {
				ws.send(`echo:${message}`);
				ws.close();
			},
		},
	});
	let heldServer = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, server) {
			return server.upgrade(request) ? undefined : new Response("no", { status: 426 });
		},
		websocket: {
			open(ws) {
				ws.send("ready");
			},
			message() {},
		},
	});
	try {
		let port = server.port!;
		let launches = launchSecrets();
		let proxy = await startProxy({
			hosts: [`127.0.0.1:${port}`],
			launches,
			secretIn: "authorization",
		});
		proxies.push(proxy);
		let secret = launches.issue();

		for (let scheme of ["http", "ws"] as const) {
			let said = await upgrade(
				proxy,
				slotWsHead(scheme, authorization(secret), port),
				textFrame(`hello-${scheme}`),
			);
			let text = said.toString("latin1");
			expect(text, `${scheme} slot proxy upgrade`).toStartWith("HTTP/1.1 101 ");
			expect(text.toLowerCase()).toContain("upgrade: websocket");
			let body = said.subarray(said.indexOf("\r\n\r\n") + 4);
			expect(body[0]).toBe(0x81);
			let reply = `echo:hello-${scheme}`;
			expect(body[1]).toBe(reply.length);
			expect(body.subarray(2, 2 + reply.length).toString("utf8")).toBe(reply);
			expect(asked.at(-1)).toEqual({
				path: "/ws?v=26",
				auth: null,
				connection: "Upgrade",
				upgrade: "websocket",
			});
		}

		// Missing or wrong proxy secret still returns 407 before opening upstream.
		let unauth = await ask(proxy, slotWsHead("http", "", port));
		expect(unauth).toStartWith("HTTP/1.1 407 Proxy Authentication Required");
		// Unlisted destination port still returns 403.
		let blocked = await ask(proxy, slotWsHead("http", authorization(secret), port + 1));
		expect(blocked).toStartWith("HTTP/1.1 403 Forbidden");
		// Non-websocket upgrades, non-zero Content-Length, and chunked framing remain refused with 411.
		for (
			let extra of [
				"upgrade: h2c\r\nconnection: Upgrade\r\n",
				"upgrade: websocket\r\nconnection: Upgrade\r\ncontent-length: 5\r\n",
				"upgrade: websocket\r\nconnection: Upgrade\r\ntransfer-encoding: chunked\r\n",
			]
		) {
			let refused = await ask(
				proxy,
				`GET http://host.chopin.internal:${port}/ws HTTP/1.1\r\nhost: x\r\n${
					authorization(secret)
				}${extra}\r\n`,
			);
			expect(refused, extra).toStartWith("HTTP/1.1 411 Length Required");
		}

		// Ending the launch closes an active upgraded WebSocket immediately.
		let heldProxy = await startProxy({
			hosts: [`127.0.0.1:${heldServer.port}`],
			launches,
			secretIn: "authorization",
		});
		proxies.push(heldProxy);
		let activeSecret = launches.issue();
		let openWs = await connection(heldProxy);
		openWs.socket.write(slotWsHead("http", authorization(activeSecret), heldServer.port!));
		await openWs.hears("HTTP/1.1 101 ");
		await openWs.hears("ready");
		launches.end(activeSecret);
		await openWs.closes();
	} finally {
		server.stop(true);
		heldServer.stop(true);
	}
});

test("a rejected GET WebSocket upgrade under authorization never forwards pipelined bytes to upstream", async () => {
	let heard = "";
	let upstream = createServer(socket => {
		socket.on("data", chunk => {
			heard += chunk.toString("latin1");
			if (heard.includes("\r\n\r\n")) {
				socket.end(
					"HTTP/1.1 426 Upgrade Required\r\ncontent-length: 2\r\nconnection: close\r\n\r\nno",
				);
			}
		});
	}).listen(0, "127.0.0.1");
	servers.push(upstream);
	let port = (upstream.address() as { port: number }).port;
	let launches = launchSecrets();
	let proxy = await startProxy({
		hosts: [`127.0.0.1:${port}`],
		launches,
		secretIn: "authorization",
	});
	proxies.push(proxy);
	let secret = launches.issue();
	let upgradeReq = slotWsHead("http", authorization(secret), port);
	let smuggled = `GET /smuggled HTTP/1.1\r\nhost: host.chopin.internal:${port}\r\n\r\n`;
	let answer = await ask(proxy, [upgradeReq + smuggled, "GET /later HTTP/1.1\r\n\r\n"]);
	expect(answer).toStartWith("HTTP/1.1 426 Upgrade Required");
	expect(answer).toEndWith("\r\n\r\nno");
	expect(heard).toStartWith("GET /ws?v=26 HTTP/1.1\r\n");
	expect(heard).not.toContain("/smuggled");
	expect(heard).not.toContain("/later");
	expect(heard.toLowerCase()).not.toContain("proxy-authorization");

	// Missing or invalid Sec-WebSocket-Key / Sec-WebSocket-Version is refused with 400 before upstream.
	for (
		let badReq of [
			`GET http://host.chopin.internal:${port}/ws HTTP/1.1\r\nhost: x\r\n${
				authorization(secret)
			}upgrade: websocket\r\nconnection: Upgrade\r\n\r\n`,
			`GET http://host.chopin.internal:${port}/ws HTTP/1.1\r\nhost: x\r\n${
				authorization(secret)
			}upgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-key: not-16-bytes\r\nsec-websocket-version: 13\r\n\r\n`,
			`GET http://host.chopin.internal:${port}/ws HTTP/1.1\r\nhost: x\r\n${
				authorization(secret)
			}upgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-key: ${
				Buffer.from("slot-ws-16-bytes").toString("base64")
			}\r\nsec-websocket-version: 12\r\n\r\n`,
		]
	) {
		let bad = await ask(proxy, badReq);
		expect(bad, badReq).toStartWith("HTTP/1.1 400 Bad Request");
	}
});

test("invalid, hyphenated-Connection, wrong-Accept, or oversized 101 responses stay gated and never release buffered client bytes", async () => {
	let validAccept = new Bun.CryptoHasher("sha1")
		.update(
			`${Buffer.from("slot-ws-16-bytes").toString("base64")}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`,
		)
		.digest("base64");
	let oversizedPad = `x-pad: ${"a".repeat(17 * 1024)}\r\n`;
	let cases: Array<[string, string]> = [
		[
			"missing Sec-WebSocket-Accept",
			"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
		],
		[
			"wrong Sec-WebSocket-Accept",
			"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: AAAAAAAAAAAAAAAAAAAAAAAAAAA=\r\n\r\n",
		],
		[
			"hyphenated Connection token (x-upgrade)",
			`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: x-upgrade\r\nSec-WebSocket-Accept: ${validAccept}\r\n\r\n`,
		],
		[
			"completed 101 head exceeding HEAD_LIMIT",
			`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${validAccept}\r\n${oversizedPad}\r\n`,
		],
	];
	for (let [label, reply] of cases) {
		let heard = "";
		let upstream = createServer(socket => {
			socket.on("data", chunk => {
				heard += chunk.toString("latin1");
				if (heard.includes("\r\n\r\n")) {
					socket.end(reply);
				}
			});
		}).listen(0, "127.0.0.1");
		servers.push(upstream);
		let port = (upstream.address() as { port: number }).port;
		let launches = launchSecrets();
		let proxy = await startProxy({
			hosts: [`127.0.0.1:${port}`],
			launches,
			secretIn: "authorization",
		});
		proxies.push(proxy);
		let secret = launches.issue();
		let smuggled = `GET /smuggled-after-bad-101 HTTP/1.1\r\nhost: x\r\n\r\n`;
		let answer = await ask(
			proxy,
			[slotWsHead("http", authorization(secret), port) + smuggled, "GET /later HTTP/1.1\r\n\r\n"],
		);
		expect(answer, label).toStartWith("HTTP/1.1 101 Switching Protocols");
		expect(heard, label).not.toContain("/smuggled-after-bad-101");
		expect(heard, label).not.toContain("/later");
	}
});
