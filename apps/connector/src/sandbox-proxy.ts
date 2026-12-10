import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { connect, createServer, isIP, type Server, type Socket } from "node:net";
import ipaddr from "ipaddr.js";
import { GUEST_NO_PROXY } from "./launch-spec";
import {
	HOST_NAME,
	loopbackEntry,
	loopbackName,
	loopbackTarget,
	matchingEntries,
	ownerEntry,
} from "./sandbox-policy";
import { background, later } from "./background";

/** The proxy a sandbox's only way out goes through. */
export type Proxy = {
	/** The proxy's loopback URL on the host, which a sandbox's own network relays to. */
	url: string;
	port: number;
	close(): Promise<void>;
};

export type ProxyOptions = {
	/** The hosts a run may reach; see `allowedHosts`. */
	hosts: readonly string[];
	/**
	 * The launches it serves, where a launch can outlive the connector that started it: each
	 * connection must then open with its launch's line (see `LaunchSecrets`) before anything else is
	 * read of it, and one without a live launch's is closed unanswered, as is one that hasn't sent its
	 * request within a minute. A launch left running by a connector that died is so refused by a
	 * later connector's proxy, whatever port that one listens on.
	 */
	launches?: LaunchSecrets;
	/**
	 * How a connection names its launch's secret: its first line, as the sandbox's relay writes it
	 * (`line`, the default); or, where nothing relays, as standard proxy authentication on each
	 * request (`authorization`: `Proxy-Authorization: Basic base64("chopin:<secret>")`, which a client
	 * sends for a proxy URL of `http://chopin:<secret>@HOST:PORT`). A request without a live secret
	 * there is answered 407 and closed, and the header never goes on to a destination.
	 */
	secretIn?: "line" | "authorization";
	/** Where it listens: the host's loopback on a port of its own unless said. */
	listen?: { host: string; port: number };
	/** Hears each connection it refuses, once per host and port, with why. */
	refused?: (host: string, port: number, why: string) => void;
	/** Resolves a name; for tests. */
	resolve?: (host: string) => Promise<string[]>;
	/** How long a connection of a launch may take to send its request, in ms; for tests. */
	headTimeout?: number;
};

const HEAD_LIMIT = 16 * 1024;
const HEAD_END = Buffer.from("\r\n\r\n");
const HEAD_TIMEOUT = 60_000;

/** What a connection of a launch opens with, before its request: `chopin-launch <secret>\n`. */
export const LAUNCH_LINE = "chopin-launch ";
/** The most a launch's line may take, its end included: a longer one is closed undecoded. */
const LAUNCH_LINE_LIMIT = 128;

/**
 * The secrets of the launches a proxy serves now. Each is made when its launch starts and dropped
 * when it ends; only connections that open with a live one are served. The line is written by what
 * carries a launch's connections to the proxy (on Windows, the session helper's relay out of the
 * launch's network compartment), never by the programs in the launch, which use a plain proxy URL.
 */
export type LaunchSecrets = {
	/** A new launch's secret: what its connections open with is `${LAUNCH_LINE}${secret}\n`. */
	issue(): string;
	/**
	 * The launch has ended: before this returns, every connection of it is closed, whether it waits
	 * for its request, waits for its destination or carries a tunnel or an upgraded connection, and
	 * from now on connections that open with its secret are refused. A destination being connected
	 * for it then is connected nowhere, or closed as it answers.
	 */
	end(secret: string): void;
	/** Whether `secret` is a live launch's. */
	live(secret: string): boolean;
	/**
	 * Holds `socket` as one of the live launch's whose secret is `secret`, for `end` to close; false,
	 * holding nothing, when no live launch's secret is `secret`.
	 */
	hold(secret: string, socket: Socket): boolean;
};

export function launchSecrets(): LaunchSecrets {
	// Each live launch's secret, and the connections held for it.
	let live = new Map<string, Set<Socket>>();
	let find = (secret: string) => {
		let given = Buffer.from(secret);
		let found: Set<Socket> | undefined;
		// Every live secret is compared in full, so how long the answer takes says nothing of them.
		for (let [known, sockets] of live) {
			let expected = Buffer.from(known);
			if (expected.length === given.length && timingSafeEqual(expected, given)) found = sockets;
		}
		return found;
	};
	return {
		issue() {
			let secret = randomBytes(32).toString("base64url");
			live.set(secret, new Set());
			return secret;
		},
		end(secret) {
			let sockets = live.get(secret);
			live.delete(secret);
			for (let socket of sockets ?? []) socket.destroy();
		},
		live: secret => find(secret) !== undefined,
		hold(secret, socket) {
			let sockets = find(secret);
			if (!sockets) return false;
			sockets.add(socket);
			socket.once("close", () => sockets.delete(socket));
			return true;
		},
	};
}

/** The user a proxy URL names beside a launch's secret (`http://chopin:<secret>@HOST:PORT`). */
export const PROXY_USER = "chopin";

/** An HTTP token: a method, or a field's name. */
const TOKEN = "[!#$%&'*+.^_`|~0-9A-Za-z-]+";
const REQUEST_LINE = new RegExp(`^${TOKEN} [\\x21-\\x7e]+ HTTP/1\\.[01]$`);
const FIELD_NAME = new RegExp(`^${TOKEN}:`);
/** A field's value: visible characters, spaces and tabs, and nothing else. */
const FIELD_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/;

/**
 * A request's fields, each written again as `name: value`, where its head is one every HTTP/1.1
 * parser reads the same way: a plain request line, then fields of a token name and a value of
 * visible characters, spaces and tabs. Undefined for any other head: a lone CR or LF, a folded line,
 * a control character, or a space before a field's colon could be read by a destination as a field
 * this proxy never checked or stripped.
 */
function checkedHead(line: string, fields: string[]): string[] | undefined {
	if (!REQUEST_LINE.test(line)) return undefined;
	let checked: string[] = [];
	for (let field of fields) {
		let name = FIELD_NAME.exec(field);
		if (!name) return undefined;
		let value = field.slice(name[0].length);
		if (!FIELD_VALUE.test(value)) return undefined;
		let from = 0;
		let to = value.length;
		while (from < to && (value[from] === " " || value[from] === "\t")) from++;
		while (to > from && (value[to - 1] === " " || value[to - 1] === "\t")) to--;
		checked.push(`${name[0]} ${value.slice(from, to)}`);
	}
	return checked;
}

const WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const WEBSOCKET_KEY = /^[A-Za-z0-9+/]{22}==$/;

/** Whether any `Connection` header in `headers` lists `token` as an exact comma-separated item. */
function hasConnectionToken(headers: readonly string[], token: string) {
	let want = token.toLowerCase();
	for (let header of headers) {
		if (!/^connection:/i.test(header)) continue;
		let value = header.slice(header.indexOf(":") + 1);
		if (value.split(",").some(part => part.trim().toLowerCase() === want)) return true;
	}
	return false;
}

/**
 * Extracts and validates the RFC 6455 `Sec-WebSocket-Key` (exact 16-byte base64) and
 * `Sec-WebSocket-Version: 13` headers from a `GET` upgrade request, returning the expected
 * `Sec-WebSocket-Accept` hash or `undefined` if invalid.
 */
function expectedWebSocketAccept(headers: readonly string[]): string | undefined {
	let keys = headers.filter(header => /^sec-websocket-key:/i.test(header));
	let versions = headers.filter(header => /^sec-websocket-version:/i.test(header));
	if (keys.length !== 1 || versions.length !== 1) return undefined;
	if (!/^sec-websocket-version:\s*13\s*$/i.test(versions[0]!)) return undefined;
	let key = keys[0]!.slice(keys[0]!.indexOf(":") + 1).trim();
	if (!WEBSOCKET_KEY.test(key)) return undefined;
	let decoded = Buffer.from(key, "base64");
	if (decoded.byteLength !== 16 || decoded.toString("base64") !== key) return undefined;
	return createHash("sha1").update(key + WEBSOCKET_GUID).digest("base64");
}

/**
 * Whether an upstream response head is a valid RFC 6455 `101 Switching Protocols` WebSocket
 * handshake matching `expectedAccept`, with exact `Upgrade: websocket` and `Connection: Upgrade`
 * tokens.
 */
function isWebSocketUpgradeAccepted(head: string, expectedAccept: string) {
	let [statusLine = "", ...headers] = head.split("\r\n");
	if (!/^HTTP\/1\.1 101(?:\s|$)/.test(statusLine)) return false;
	let upgrades = headers.filter(header => /^upgrade:/i.test(header));
	if (upgrades.length !== 1 || !/^upgrade:\s*websocket\s*$/i.test(upgrades[0]!)) return false;
	if (!hasConnectionToken(headers, "upgrade")) return false;
	let accepts = headers.filter(header => /^sec-websocket-accept:/i.test(header));
	if (accepts.length !== 1) return false;
	let accept = accepts[0]!.slice(accepts[0]!.indexOf(":") + 1).trim();
	return accept === expectedAccept;
}

/** The launch secret a request's `Proxy-Authorization: Basic …` header names, or none. */
function proxySecret(headers: string[]) {
	let found = headers.filter(header => /^proxy-authorization:/i.test(header));
	if (found.length !== 1) return undefined;
	let match = /^proxy-authorization:\s*basic\s+([A-Za-z0-9+/=]{1,1024})\s*$/i.exec(found[0]!);
	if (!match) return undefined;
	let decoded = Buffer.from(match[1]!, "base64").toString("utf8");
	let colon = decoded.indexOf(":");
	if (colon < 0 || decoded.slice(0, colon) !== PROXY_USER) return undefined;
	return decoded.slice(colon + 1);
}

/**
 * `address` parsed, an IPv4 address mapped into IPv6 (`::ffff:a9fe:a9fe`, written in any form) as
 * the IPv4 address a connection to it reaches, and without an IPv6 zone (`%eth0`); undefined for
 * what is no address.
 */
function parsedAddress(address: string): ipaddr.IPv4 | ipaddr.IPv6 | undefined {
	let bare = address.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
	if (!ipaddr.isValid(bare)) return undefined;
	let parsed = ipaddr.parse(bare);
	return parsed instanceof ipaddr.IPv6 && parsed.isIPv4MappedAddress()
		? parsed.toIPv4Address()
		: parsed;
}

/** AWS's IPv6 instance metadata range, inside the unique local addresses an owner's network may use. */
const AWS_METADATA = ipaddr.parseCIDR("fd00:ec2::/32");

/**
 * Whether an address is a cloud's metadata or host service, which hands out the machine's own
 * identity and settings: a link-local address (169.254.0.0/16, fe80::/10, where Azure's, AWS's and
 * Google's instance metadata services are), AWS's IPv6 one (fd00:ec2::/32), or Azure's host service,
 * WireServer (168.63.129.16), in any form `parsedAddress` reads. What is no address counts as one. A
 * sandbox never reaches one, whoever listed it.
 */
export function metadataAddress(address: string): boolean {
	let parsed = parsedAddress(address);
	if (!parsed) return true;
	if (parsed.range() === "linkLocal") return true;
	return parsed instanceof ipaddr.IPv4
		? parsed.toString() === "168.63.129.16"
		: parsed.match(AWS_METADATA);
}

/**
 * Whether an address is one a built-in name must not lead to: anything but a public unicast address
 * (this machine, its networks, link-local, reserved, multicast and the rest of what `ipaddr.js`
 * names), and a cloud's metadata or host service. A public service may not be pointed at a service on
 * the machine it runs on.
 */
export function privateAddress(address: string): boolean {
	return parsedAddress(address)?.range() !== "unicast" || metadataAddress(address);
}

/**
 * Whether a connection the proxy opened for `entries` reached somewhere they may not lead: a cloud's
 * metadata service for any, and anything but a public address for built-in names alone. Checked on
 * the connected socket's own address, after every name, literal and resolution.
 */
function forbiddenDestination(remote: string | undefined, entries: readonly string[]) {
	if (remote === undefined || metadataAddress(remote)) return true;
	return !entries.some(ownerEntry) && privateAddress(remote);
}

/**
 * Where the proxy takes a request for `host` on `port`, by `hosts`: refused, for the sandbox's own
 * loopback in any form (see `loopbackName`), which is never the host's, or for a destination no
 * entry allows; else the name or address it connects to, and the entries that allow it. The host's
 * loopback is reached as `HOST_NAME`, on a port a loopback entry allows there, and only so; any
 * other name is the one the request gave.
 */
export function proxyRoute(
	hosts: readonly string[],
	host: string,
	port: number,
): { refused: "own loopback" | "not listed" } | { target: string; entries: string[] } {
	let name = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
	if (loopbackName(host) || loopbackName(name)) return { refused: "own loopback" };
	let entries = matchingEntries(hosts, host, port);
	if (name === HOST_NAME) {
		let entry = loopbackEntry(hosts, port);
		return entry ? { target: loopbackTarget(entry), entries: [entry] } : { refused: "not listed" };
	}
	return entries.length ? { target: name, entries } : { refused: "not listed" };
}

async function resolveAll(host: string) {
	return (await lookup(host, { all: true })).map(entry => entry.address);
}

/**
 * Start the allow-list proxy on loopback: HTTP CONNECT tunnels and plain HTTP requests (a
 * WebSocket upgrade among them) to the hosts in `hosts`, and a 403 for anything else. It sees
 * names and ports only, never what a tunnel carries. A built-in name is refused when it leads to a
 * private address; Chopin's own origin and the hosts the owner added are not, as they may be on a
 * private network (see `ownerEntry`).
 *
 * Its clients are sandboxes, whose loopback is their own: a request for `localhost`, `127.0.0.1`,
 * `::1` or any other form of them is refused, never taken to the host's. The host's loopback is
 * reached as `HOST_NAME`, on a port a loopback entry of `hosts` allows there, and on no other (see
 * `proxyRoute`).
 */
export async function startProxy(options: ProxyOptions): Promise<Proxy> {
	let resolve = options.resolve ?? resolveAll;
	let told = new Set<string>();
	let sockets = new Set<Socket>();
	let refuse = (
		client: Socket,
		host: string,
		port: number,
		why: string,
		said = `is not on the allow list (${why})`,
	) => {
		let key = `${host}:${port}`;
		if (!told.has(key)) {
			told.add(key);
			options.refused?.(host, port, why);
		}
		let body = `chopin sandbox: ${host}:${port} ${said}\n`;
		client.end(
			`HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\ncontent-length: ${
				Buffer.byteLength(body)
			}\r\nconnection: close\r\n\r\n${body}`,
		);
	};
	let open = async (client: Socket, host: string, port: number) => {
		let route = proxyRoute(options.hosts, host, port);
		if ("refused" in route) {
			if (route.refused === "own loopback") {
				refuse(
					client,
					host,
					port,
					route.refused,
					`is the sandbox's own loopback, which it reaches without this proxy (NO_PROXY=${GUEST_NO_PROXY}), and never this machine's`,
				);
			} else refuse(client, host, port, route.refused);
			return undefined;
		}
		let { target, entries } = route;
		let addresses: string[];
		try {
			addresses = isIP(target) ? [target] : await resolve(target);
		} catch {
			client.end("HTTP/1.1 502 Bad Gateway\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
			return undefined;
		}
		// A client that left while the name was looked up, or whose launch ended, is connected nowhere.
		if (client.destroyed) return undefined;
		if (addresses.some(metadataAddress)) {
			refuse(client, host, port, "resolves to a cloud metadata address");
			return undefined;
		}
		let safe = entries.some(ownerEntry)
			? addresses
			: addresses.filter(address => !privateAddress(address));
		if (!safe[0]) {
			refuse(client, host, port, "resolves to a private address");
			return undefined;
		}
		return await new Promise<Socket | undefined>(done => {
			let upstream = connect({ host: safe[0]!, port });
			upstream.once("connect", () => {
				if (!forbiddenDestination(upstream.remoteAddress, entries)) return done(upstream);
				upstream.destroy();
				refuse(client, host, port, "reached a forbidden address");
				done(undefined);
			});
			upstream.once("error", () => {
				client.end("HTTP/1.1 502 Bad Gateway\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
				done(undefined);
			});
		});
	};
	let serve = (client: Socket) => {
		sockets.add(client);
		client.once("close", () => sockets.delete(client));
		client.on("error", () => client.destroy());
		let buffered = Buffer.alloc(0);
		let launches = options.launches;
		// The secret of the launch the connection is of, once its line has been read.
		let secret: string | undefined;
		let drop = () => {
			client.off("data", onData);
			client.destroy();
		};
		let waiting = launches
			&& later("drop a launch's silent request", options.headTimeout ?? HEAD_TIMEOUT, drop);
		client.once("close", () => clearTimeout(waiting));
		let onData = (chunk: Buffer) => background("relay a launch's request", relay(chunk));
		let relay = async (chunk: Buffer) => {
			buffered = Buffer.concat([buffered, chunk]);
			if (launches && secret === undefined && options.secretIn !== "authorization") {
				let newline = buffered.subarray(0, LAUNCH_LINE_LIMIT).indexOf(0x0a);
				if (newline < 0) {
					if (buffered.length >= LAUNCH_LINE_LIMIT) drop();
					return;
				}
				let line = buffered.subarray(0, newline).toString("latin1").replace(/\r$/, "");
				let given = line.slice(LAUNCH_LINE.length);
				if (!line.startsWith(LAUNCH_LINE) || !launches.hold(given, client)) return drop();
				secret = given;
				buffered = buffered.subarray(newline + 1);
			}
			let end = buffered.indexOf(HEAD_END);
			if (end < 0) {
				if (buffered.length > HEAD_LIMIT) drop();
				return;
			}
			let head = buffered.subarray(0, end).toString("latin1");
			let rest = buffered.subarray(end + HEAD_END.length);
			let [line = "", ...headers] = head.split("\r\n");
			if (options.secretIn === "authorization") {
				// Only a head read the same way here and at its destination is checked, and goes on.
				let checked = checkedHead(line, headers);
				if (!checked) {
					clearTimeout(waiting);
					client.off("data", onData);
					client.end("HTTP/1.1 400 Bad Request\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
					return;
				}
				headers = checked;
			}
			if (launches && options.secretIn === "authorization") {
				// The launch's secret, as proxy authentication: held with the connection, or refused.
				let given = proxySecret(headers);
				if (given === undefined || !launches.hold(given, client)) {
					clearTimeout(waiting);
					client.off("data", onData);
					client.end(
						'HTTP/1.1 407 Proxy Authentication Required\r\nproxy-authenticate: Basic realm="chopin"\r\ncontent-length: 0\r\nconnection: close\r\n\r\n',
					);
					return;
				}
				secret = given;
			}
			// A launch that ended while its request came is not served it.
			if (launches && !launches.live(secret!)) return drop();
			clearTimeout(waiting);
			client.off("data", onData);
			client.pause();
			let [method = "", target = ""] = line.split(" ");
			let host: string;
			let port: number;
			let forward: Buffer | undefined;
			/**
			 * Where a request's secret is its own header, the one request it checked, and its body, is all
			 * that goes on: the bytes of the body still to come, and none after it.
			 */
			let framed: number | undefined;
			/**
			 * For a `GET` WebSocket upgrade authenticated by `Proxy-Authorization`, holds the expected
			 * RFC 6455 `Sec-WebSocket-Accept` hash until the destination confirms a valid `101`
			 * handshake, so a refused or spoofed upgrade can never carry unchecked client bytes.
			 */
			let expectedAccept: string | undefined;
			if (method === "CONNECT") {
				let match = target.match(/^(\[[0-9a-f:]+\]|[^:]+):(\d{1,5})$/i);
				if (!match) {
					client.end("HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n");
					return;
				}
				host = match[1]!;
				port = Number(match[2]);
			} else {
				let url: URL;
				try {
					url = new URL(target);
				} catch {
					client.end("HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n");
					return;
				}
				// A WebSocket's ws:// URL is the same request as an http:// one; wss:// needs CONNECT.
				if (url.protocol !== "http:" && url.protocol !== "ws:") {
					client.end("HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n");
					return;
				}
				host = url.hostname;
				port = Number(url.port || 80);
				let kept = headers.filter(header =>
					!/^(proxy-connection|connection|proxy-authorization):/i.test(header)
				);
				// A request for an upgrade keeps the two headers it is made of; the connection it opens
				// carries the upgraded protocol both ways. Any other request is one and done, so the
				// next is checked against the list too.
				let upgrading = kept.some(header => /^upgrade:\s*\S/i.test(header))
					&& hasConnectionToken(headers, "upgrade");
				if (options.secretIn === "authorization") {
					// One request, framed by its length, or a body-less GET WebSocket upgrade gated on the
					// destination's verified RFC 6455 101 handshake: any other framing, non-WebSocket upgrade,
					// or request sent after a non-upgraded head could carry work unchecked.
					let upgradeHeaders = kept.filter(header => /^upgrade:/i.test(header));
					let wsUpgrade = upgrading && method === "GET" && upgradeHeaders.length === 1
						&& /^upgrade:\s*websocket\s*$/i.test(upgradeHeaders[0]!);
					let lengths = kept.filter(header => /^content-length:/i.test(header));
					let length = lengths.length
						? /^content-length:\s*(\d{1,15})\s*$/i.exec(lengths[0]!)
						: null;
					if (
						(upgrading && !wsUpgrade) || kept.some(header => /^transfer-encoding:/i.test(header))
						|| lengths.length > 1 || (lengths.length === 1 && !length)
						|| (wsUpgrade && length && Number(length[1]) !== 0)
					) {
						client.end(
							"HTTP/1.1 411 Length Required\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
						);
						return;
					}
					kept = kept.filter(header => !/^content-length:/i.test(header));
					if (wsUpgrade) {
						expectedAccept = expectedWebSocketAccept(kept);
						if (!expectedAccept) {
							client.end(
								"HTTP/1.1 400 Bad Request\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
							);
							return;
						}
					} else {
						let bytes = length ? Number(length[1]) : 0;
						framed = bytes - Math.min(bytes, rest.length);
						rest = rest.subarray(0, bytes);
						// The length it goes on with is the one it was framed by, written plainly.
						if (length) kept.push(`content-length: ${bytes}`);
					}
				}
				let requestHead = Buffer.from(
					`${method} ${url.pathname}${url.search} HTTP/1.1\r\n${kept.join("\r\n")}\r\nconnection: ${
						upgrading ? "Upgrade" : "close"
					}\r\n\r\n`,
					"latin1",
				);
				forward = expectedAccept ? requestHead : Buffer.concat([requestHead, rest]);
			}
			let upstream = await open(client, host, port);
			if (!upstream) return;
			// The client may have gone, or its launch ended, while its destination was connected.
			if (client.destroyed || launches && !launches.hold(secret!, upstream)) {
				upstream.destroy();
				client.destroy();
				return;
			}
			sockets.add(upstream);
			upstream.once("close", () => sockets.delete(upstream));
			upstream.on("error", () => client.destroy());
			client.once("close", () => upstream.destroy());
			upstream.once("close", () => client.destroy());
			if (expectedAccept) {
				let respBuf: Buffer = Buffer.alloc(0);
				let settled = false;
				let onUpstreamEnd = () => {
					if (settled) return;
					settled = true;
					upstream.off("data", onUpstreamData);
					if (respBuf.length && !client.destroyed) client.write(respBuf);
					client.end();
				};
				let onUpstreamData = (chunk: Buffer) => {
					respBuf = Buffer.concat([respBuf, chunk]);
					let respEnd = respBuf.indexOf(HEAD_END);
					if (respEnd < 0 && respBuf.length <= HEAD_LIMIT) return;
					settled = true;
					upstream.off("data", onUpstreamData);
					upstream.off("end", onUpstreamEnd);
					if (client.destroyed) {
						upstream.destroy();
						return;
					}
					client.write(respBuf);
					let accepted = respEnd >= 0 && respEnd <= HEAD_LIMIT
						&& isWebSocketUpgradeAccepted(
							respBuf.subarray(0, respEnd).toString("latin1"),
							expectedAccept!,
						);
					if (accepted) {
						if (launches && !launches.live(secret!)) {
							upstream.destroy();
							client.destroy();
							return;
						}
						if (rest.length) upstream.write(rest);
						client.pipe(upstream);
						upstream.pipe(client);
						client.resume();
					} else {
						// Destination refused the upgrade: forward its response body only, never any bytes
						// pipelined behind the client's request.
						upstream.end();
						upstream.pipe(client);
					}
				};
				upstream.on("data", onUpstreamData);
				upstream.once("end", onUpstreamEnd);
				upstream.write(forward!);
				return;
			}
			if (forward) upstream.write(forward);
			else {
				client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
				if (rest.length) upstream.write(rest);
			}
			if (framed === undefined) client.pipe(upstream);
			else {
				// The rest of its body, and then nothing more of the client's.
				let left = framed;
				let body = (chunk: Buffer) => {
					let part = chunk.subarray(0, left);
					left -= part.length;
					if (left === 0) client.off("data", body);
					// Read no faster than the destination takes it, as a pipe would.
					if (part.length && !upstream.write(part)) {
						client.pause();
						upstream.once("drain", () => client.resume());
					}
				};
				if (left > 0) client.on("data", body);
			}
			upstream.pipe(client);
			client.resume();
		};
		client.on("data", onData);
	};
	let server: Server = createServer(serve);
	let listen = options.listen ?? { host: "127.0.0.1", port: 0 };
	await new Promise<void>((done, fail) => {
		server.once("error", fail);
		server.listen(listen.port, listen.host, () => done());
	});
	let port = (server.address() as { port: number }).port;
	return {
		url: `http://${listen.host.includes(":") ? `[${listen.host}]` : listen.host}:${port}`,
		port,
		close: () =>
			new Promise<void>(done => {
				for (let socket of sockets) socket.destroy();
				server.close(() => done());
			}),
	};
}
