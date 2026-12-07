import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	ClientDocuments,
	connectPinned,
	FETCHES_PER_MINUTE,
	freshFor,
	publicAddress,
} from "./client-document";

const ORIGIN = "https://chopin.test";
const ID = "https://editor.example/oauth/client.json";
const PUBLIC = "93.184.216.34";
const DOCUMENT = {
	client_id: ID,
	client_name: "Editor",
	redirect_uris: ["http://127.0.0.1/callback", "https://editor.example/callback"],
	grant_types: ["authorization_code", "refresh_token"],
	response_types: ["code"],
	token_endpoint_auth_method: "none",
};
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

function json(value: unknown, headers: Record<string, string> = {}, status = 200): Response {
	return new Response(JSON.stringify(value), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}

/**
 * Client documents on a made-up network: `answers` is what DNS says for each host, one list per
 * question with the last repeated (Chopin's resolver is never asked twice in one fetch), and `serve`
 * answers each connection.
 */
function network(
	options: {
		answers?: Record<string, string[][]>;
		lookup?: (host: string) => Promise<string[]>;
		serve?: (url: URL, address: string) => Response | Promise<Response>;
	} = {},
) {
	let now = new Date("2026-09-01T09:00:00.000Z");
	let steady = 0;
	let lookups: string[] = [];
	let connections: { url: string; address: string }[] = [];
	let documents = new ClientDocuments({
		origin: ORIGIN,
		clock: () => now,
		monotonic: () => steady,
		timeoutMs: 200,
		lookup: async host => {
			lookups.push(host);
			if (options.lookup) return options.lookup(host);
			let queue = options.answers?.[host] ?? [[PUBLIC]];
			return queue.length > 1 ? queue.shift()! : queue[0]!;
		},
		connect: async (url, address) => {
			connections.push({ url: url.href, address });
			return (options.serve ?? (() => json(DOCUMENT)))(url, address);
		},
	});
	return {
		documents,
		lookups,
		connections,
		advance(ms: number) {
			now = new Date(now.getTime() + ms);
			steady += ms;
		},
		/** The wall clock alone moves by `ms`: set back, or a suspend the monotonic clock doesn't count. */
		step(ms: number) {
			now = new Date(now.getTime() + ms);
		},
	};
}

function hostId(host: string): string {
	return `https://${host}.example/client.json`;
}

function numbered(index: number): string {
	return `https://editor.example/clients/${index}.json`;
}

/** A body that sends `first` and then nothing, ever. */
function stalled(first: string): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(first));
		},
	});
}

describe("the addresses Chopin fetches app descriptions from", () => {
	test("refuses private, loopback, link-local, shared, special-use and cloud platform addresses", () => {
		for (
			let address of [
				"0.0.0.0",
				"10.0.0.1",
				"100.64.0.1",
				"100.100.100.200",
				"127.0.0.1",
				"127.255.255.254",
				"168.63.129.16",
				"169.254.169.254",
				"172.16.0.1",
				"172.31.255.255",
				"192.0.0.192",
				"192.0.2.1",
				"192.88.99.1",
				"192.168.1.1",
				"198.18.0.1",
				"198.51.100.1",
				"203.0.113.1",
				"224.0.0.1",
				"239.255.255.250",
				"240.0.0.1",
				"255.255.255.255",
			]
		) expect([address, publicAddress(address)]).toEqual([address, false]);
	});

	test("refuses IPv6 outside global unicast, and every IPv4 address written as IPv6", () => {
		for (
			let address of [
				"::",
				"::1",
				"::ffff:127.0.0.1",
				"::ffff:7f00:1",
				"::ffff:10.0.0.1",
				"::ffff:169.254.169.254",
				"::ffff:8.8.8.8",
				"::127.0.0.1",
				"64:ff9b::a00:1",
				"64:ff9b::808:808",
				"64:ff9b:1::1",
				"fc00::1",
				"fd00::1",
				"fd00:ec2::254",
				"fe80::1",
				"fec0::1",
				"ff02::1",
				"2001::1",
				"2001:0:4136:e378:8000:63bf:3fff:fdd2",
				"2001:db8::1",
				"2002:7f00:1::1",
				"2002:a00:1::1",
				"3fff::1",
				"2620:4f:8000::1",
			]
		) expect([address, publicAddress(address)]).toEqual([address, false]);
	});

	test("refuses an address in any form but the one a resolver answers with", () => {
		for (
			let address of [
				"",
				"0177.0.0.1",
				"017700000001",
				"2130706433",
				"0x7f.0.0.1",
				"0x7f000001",
				"127.1",
				"127.0.1",
				"1.2.3.4.5",
				"08.8.8.8",
				"256.1.1.1",
				"[2606:4700::1]",
				"fe80::1%eth0",
				"2606:4700::1%1",
				"::ffff:1.2.3",
				"1:2:3:4:5:6:7:8:9",
				"1:2:3:4:5:6:7:8::",
				"12345::1",
				":::1",
				"2606:4700::1::2",
				"example.com",
			]
		) expect([address, publicAddress(address)]).toEqual([address, false]);
	});

	test("allows public unicast addresses", () => {
		for (
			let address of [
				"1.1.1.1",
				"8.8.8.8",
				PUBLIC,
				"150.171.110.148",
				"172.15.255.255",
				"172.32.0.1",
				"192.169.0.1",
				"2606:4700:4700::1111",
				"2001:4860:4860::8888",
				"2a00:1450:4001:80b::200e",
				"2600::1",
			]
		) expect([address, publicAddress(address)]).toEqual([address, true]);
	});
});

describe("client ID metadata documents", () => {
	test("reads the app's name and the redirect URIs Chopin takes from its document", async () => {
		let { documents, lookups, connections } = network({
			serve: () =>
				json({
					...DOCUMENT,
					client_name: "  Editor\u0000\u202e  ",
					redirect_uris: [
						"http://127.0.0.1/callback",
						"http://editor.example/callback",
						"editor:/callback",
						"https://editor.example/callback",
						"https://editor.example/callback",
					],
				}),
		});
		expect(await documents.resolve(ID)).toEqual({
			kind: "client",
			client: {
				id: ID,
				name: "Editor",
				redirectUris: ["http://127.0.0.1/callback", "https://editor.example/callback"],
			},
		});
		expect(lookups).toEqual(["editor.example"]);
		expect(connections).toEqual([{ url: ID, address: PUBLIC }]);
	});

	test("refuses a client ID it can't fetch exactly as written, without asking DNS", async () => {
		let { documents, lookups } = network();
		for (
			let clientId of [
				"http://editor.example/client.json",
				"https://2130706433/client.json",
				"https://0177.0.0.1/client.json",
				"https://0x7f000001/client.json",
				"https://127.1/client.json",
				"https://127.0.0.1/client.json",
				"https://169.254.169.254/latest/meta-data",
				"https://[::1]/client.json",
				"https://[::ffff:7f00:1]/client.json",
				"https://[::ffff:127.0.0.1]/client.json",
				"https://Editor.example/client.json",
				"https://editor.example:443/client.json",
				"https://editor.example:8443/client.json",
				"https://editor.example",
				"https://editor.example/",
				"https://editor.example/a/../client.json",
				"https://editor.example/%2e%2e/client.json",
				"https://editor.example/./client.json",
				"https://user@editor.example/client.json",
				"https://user:pass@editor.example/client.json",
				"https://editor.example/client.json?v=1",
				"https://editor.example/client.json?",
				"https://editor.example/client.json#app",
				"https://editor.example\\client.json",
				"https://localhost/client.json",
				"https://metadata/computeMetadata",
				"https://editor.example./client.json",
				"https://chopin.test/client.json",
				"https://chopin.test/mcp",
				`https://editor.example/${"a".repeat(1_024)}`,
			]
		) {
			let resolved = await documents.resolve(clientId);
			expect([clientId, resolved.kind]).toEqual([clientId, "refused"]);
		}
		expect(lookups).toEqual([]);
	});

	test("connects only to the address it checked, so a changed DNS answer can't move it", async () => {
		let { documents, lookups, connections, advance } = network({
			answers: { "editor.example": [[PUBLIC], ["127.0.0.1"]] },
			serve: () => json(DOCUMENT, { "cache-control": "max-age=60" }),
		});
		expect((await documents.resolve(ID)).kind).toBe("client");
		expect(connections).toEqual([{ url: ID, address: PUBLIC }]);
		advance(61 * SECOND);
		expect(await documents.resolve(ID)).toMatchObject({ kind: "refused" });
		// The second answer was asked for by a second fetch, and it connected nowhere.
		expect(lookups).toEqual(["editor.example", "editor.example"]);
		expect(connections).toEqual([{ url: ID, address: PUBLIC }]);
	});

	test("refuses a host with any address off the public internet, before connecting", async () => {
		for (
			let answer of [
				[PUBLIC, "10.0.0.1"],
				["10.0.0.1", PUBLIC],
				["2606:4700::1", "::ffff:169.254.169.254"],
				["::ffff:10.0.0.1"],
				["64:ff9b::a00:1"],
				["fd00::1"],
				["fe80::1"],
				["::1"],
				["169.254.169.254"],
				["168.63.129.16"],
				["0.0.0.0"],
				["100.64.0.1"],
				["127.0.0.1"],
				["fe80::1%eth0"],
			]
		) {
			let { documents, connections } = network({ answers: { "editor.example": [answer] } });
			let resolved = await documents.resolve(ID);
			expect([answer, resolved]).toEqual([answer, {
				kind: "refused",
				why: "editor.example has an address that isn't on the public internet.",
			}]);
			expect(connections).toEqual([]);
		}
	});

	test("tries IPv4 first, and the next checked address when one doesn't connect", async () => {
		let { documents, connections } = network({
			answers: { "editor.example": [["2606:4700::1", PUBLIC, "93.184.216.35"]] },
			serve: (_url, address) => {
				if (address === PUBLIC) throw new Error("connection refused");
				return json(DOCUMENT);
			},
		});
		expect((await documents.resolve(ID)).kind).toBe("client");
		expect(connections.map(connection => connection.address)).toEqual([
			PUBLIC,
			"93.184.216.35",
		]);
	});

	test("is unavailable when DNS fails or answers nothing, or no address connects", async () => {
		let failing = network({ lookup: () => Promise.reject(new Error("ENOTFOUND")) });
		expect(await failing.documents.resolve(ID)).toEqual({
			kind: "unavailable",
			why: "Chopin couldn't look up editor.example.",
		});
		let empty = network({ answers: { "editor.example": [[]] } });
		expect((await empty.documents.resolve(ID)).kind).toBe("unavailable");
		let down = network({
			serve: () => {
				throw new Error("connection refused");
			},
		});
		expect(await down.documents.resolve(ID)).toEqual({
			kind: "unavailable",
			why: "Chopin couldn't reach editor.example.",
		});
	});

	test("gives up after its time limit on DNS, a connection or a body that stalls", async () => {
		let silent = network({ lookup: () => new Promise(() => {}) });
		expect((await silent.documents.resolve(ID)).kind).toBe("unavailable");
		let hanging = network({ serve: () => new Promise(() => {}) });
		expect((await hanging.documents.resolve(ID)).kind).toBe("unavailable");
		let slow = network({
			serve: () =>
				new Response(stalled(`{"client_id":"${ID}",`), {
					headers: { "content-type": "application/json" },
				}),
		});
		let started = performance.now();
		expect(await slow.documents.resolve(ID)).toEqual({
			kind: "unavailable",
			why: "editor.example didn't send the whole description in time.",
		});
		expect(performance.now() - started).toBeLessThan(2_000);
	});

	test("never follows a redirect, to a private address or any other", async () => {
		for (
			let location of [
				"http://169.254.169.254/latest/meta-data/",
				"https://127.0.0.1/client.json",
				"https://editor.example/other.json",
			]
		) {
			let { documents, connections } = network({
				serve: () => new Response(null, { status: 302, headers: { location } }),
			});
			expect(await documents.resolve(ID)).toEqual({
				kind: "refused",
				why:
					`The app's description at ${ID} redirects elsewhere, and Chopin follows no redirect for it.`,
			});
			expect(connections).toEqual([{ url: ID, address: PUBLIC }]);
		}
	});

	test("reads no more than 5 KiB, whether or not the length is declared", async () => {
		let large = JSON.stringify({ ...DOCUMENT, padding: "x".repeat(6 * 1_024) });
		let declared = network({
			serve: () =>
				new Response(large, {
					headers: { "content-type": "application/json", "content-length": `${large.length}` },
				}),
		});
		expect((await declared.documents.resolve(ID)).kind).toBe("refused");

		let pulled = 0;
		let streamed = network({
			serve: () =>
				new Response(
					new ReadableStream<Uint8Array>({
						pull(controller) {
							pulled++;
							controller.enqueue(new TextEncoder().encode("x".repeat(1_024)));
						},
					}),
					{ headers: { "content-type": "application/json" } },
				),
		});
		expect(await streamed.documents.resolve(ID)).toEqual({
			kind: "refused",
			why: `The app's description at ${ID} is larger than 5 KiB.`,
		});
		// It stopped reading at the limit: an endless body is never read to its end.
		expect(pulled).toBeLessThan(10);
	});

	test("reads a description of exactly 5 KB, and keeps the redirect URIs it takes when others aren't URLs", async () => {
		let sized = (bytes: number) => {
			let base = JSON.stringify({ ...DOCUMENT, padding: "" });
			return JSON.stringify({ ...DOCUMENT, padding: "x".repeat(bytes - base.length) });
		};
		expect(sized(5 * 1_024)).toHaveLength(5 * 1_024);
		let exact = network({
			serve: () =>
				new Response(sized(5 * 1_024), { headers: { "content-type": "application/json" } }),
		});
		expect((await exact.documents.resolve(ID)).kind).toBe("client");
		let over = network({
			serve: () =>
				new Response(sized(5 * 1_024 + 1), { headers: { "content-type": "application/json" } }),
		});
		expect((await over.documents.resolve(ID)).kind).toBe("refused");
		let mixed = network({
			serve: () =>
				json({ ...DOCUMENT, redirect_uris: ["http://[", "https://editor.example/callback"] }),
		});
		expect(await mixed.documents.resolve(ID)).toEqual({
			kind: "client",
			client: { id: ID, name: "Editor", redirectUris: ["https://editor.example/callback"] },
		});
	});

	test("refuses what isn't the app's own JSON description", async () => {
		let cases: [string, () => Response][] = [
			["another client_id", () => json({ ...DOCUMENT, client_id: "https://other.example/c.json" })],
			["no client_id", () => json({ ...DOCUMENT, client_id: undefined })],
			["HTML", () => new Response("<html></html>", { headers: { "content-type": "text/html" } })],
			["no content type", () => new Response(JSON.stringify(DOCUMENT))],
			[
				"invalid JSON",
				() => new Response("{", { headers: { "content-type": "application/json" } }),
			],
			["a list", () => json([DOCUMENT])],
			["not found", () => json(DOCUMENT, {}, 404)],
			["compressed", () => json(DOCUMENT, { "content-encoding": "gzip" })],
			["no name", () => json({ ...DOCUMENT, client_name: " \u0000 " })],
			["no redirect URIs", () => json({ ...DOCUMENT, redirect_uris: [] })],
			[
				"only unusable redirects",
				() =>
					json({ ...DOCUMENT, redirect_uris: ["http://editor.example/callback", "editor:/cb"] }),
			],
			["a client secret", () => json({ ...DOCUMENT, client_secret: "shh" })],
			[
				"a secret method",
				() => json({ ...DOCUMENT, token_endpoint_auth_method: "client_secret_basic" }),
			],
			["a secret among methods", () =>
				json({
					...DOCUMENT,
					token_endpoint_auth_method: undefined,
					token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
				})],
			["no public method", () =>
				json({
					...DOCUMENT,
					token_endpoint_auth_method: undefined,
					token_endpoint_auth_methods_supported: ["private_key_jwt"],
				})],
			[
				"methods that disagree",
				() => json({ ...DOCUMENT, token_endpoint_auth_methods_supported: ["private_key_jwt"] }),
			],
			["no code grant", () => json({ ...DOCUMENT, grant_types: ["client_credentials"] })],
			["no code response", () => json({ ...DOCUMENT, response_types: ["token"] })],
			["null", () => json(null)],
			["a string", () => json("Editor")],
			["a name that isn't a string", () => json({ ...DOCUMENT, client_name: 5 })],
			[
				"redirect URIs that aren't a list",
				() => json({ ...DOCUMENT, redirect_uris: "https://editor.example/callback" }),
			],
			[
				"redirect URIs with a number among them",
				() => json({ ...DOCUMENT, redirect_uris: [7, "https://editor.example/callback"] }),
			],
			[
				"a method that isn't a string",
				() => json({ ...DOCUMENT, token_endpoint_auth_method: ["none"] }),
			],
			[
				"methods that aren't a list of strings",
				() =>
					json({
						...DOCUMENT,
						token_endpoint_auth_method: undefined,
						token_endpoint_auth_methods_supported: ["none", 7],
					}),
			],
			[
				"a method missing from its methods",
				() =>
					json({
						...DOCUMENT,
						token_endpoint_auth_method: "private_key_jwt",
						token_endpoint_auth_methods_supported: ["none"],
					}),
			],
			[
				"JSON behind another type",
				() => json(DOCUMENT, { "content-type": "text/plain; application/json" }),
			],
			["a stated length past 5 KB", () => json(DOCUMENT, { "content-length": String(6 * 1_024) })],
			["a name that isn't UTF-8", () => {
				let bytes = Buffer.from(JSON.stringify({ ...DOCUMENT, client_name: "Edit@" }));
				bytes[bytes.indexOf("@")] = 0xff;
				return new Response(bytes, { headers: { "content-type": "application/json" } });
			}],
		];
		for (let [name, serve] of cases) {
			let { documents } = network({ serve });
			let resolved = await documents.resolve(ID);
			expect([name, resolved.kind]).toEqual([name, "refused"]);
		}
	});

	test("takes a document that offers no method, or none among others", async () => {
		for (
			let document of [
				{ ...DOCUMENT, token_endpoint_auth_method: undefined },
				{
					...DOCUMENT,
					token_endpoint_auth_method: undefined,
					token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
				},
				{ ...DOCUMENT, grant_types: undefined, response_types: undefined },
			]
		) {
			let { documents } = network({ serve: () => json(document) });
			expect((await documents.resolve(ID)).kind).toBe("client");
		}
	});

	test("reads JSON under a structured type, with parameters, and an encoding named identity in any case", async () => {
		for (
			let headers of [
				{ "content-type": "application/vnd.editor+json; charset=utf-8" },
				{ "content-type": "application/json ; charset=utf-8" },
				{ "content-type": "APPLICATION/JSON" },
				{ "content-encoding": " Identity " },
				{ "content-length": String(5 * 1_024) },
			] as Record<string, string>[]
		) {
			let { documents } = network({ serve: () => json(DOCUMENT, headers) });
			expect([headers, (await documents.resolve(ID)).kind]).toEqual([headers, "client"]);
		}
	});

	test("is unavailable while the app's server fails, and refuses nothing for it", async () => {
		for (let status of [500, 502, 503, 429, 408]) {
			let { documents } = network({ serve: () => json({}, {}, status) });
			expect(await documents.resolve(ID)).toEqual({
				kind: "unavailable",
				why: `editor.example answered ${status}.`,
			});
		}
	});

	test("keeps no error or invalid document, so the next request fetches again", async () => {
		let answers = [
			() => json(DOCUMENT, {}, 503),
			() => json({ ...DOCUMENT, client_id: "https://other.example/c.json" }),
			() => json(DOCUMENT),
		];
		let { documents, connections } = network({ serve: () => answers.shift()!() });
		expect((await documents.resolve(ID)).kind).toBe("unavailable");
		expect((await documents.resolve(ID)).kind).toBe("refused");
		expect((await documents.resolve(ID)).kind).toBe("client");
		expect(connections).toHaveLength(3);
	});
});

describe("keeping client documents", () => {
	test("keeps a document only as long as its cache headers allow, a day at most", () => {
		let now = Date.parse("Tue, 01 Sep 2026 09:00:00 GMT");
		let cases: [Record<string, string>, number][] = [
			[{ "cache-control": "max-age=600" }, 600 * SECOND],
			[{ "cache-control": "public, max-age=300" }, 300 * SECOND],
			[{ "cache-control": "max-age=600, s-maxage=900" }, 900 * SECOND],
			[{ "cache-control": "max-age=600", age: "100" }, 500 * SECOND],
			[{ "cache-control": "max-age=600", age: "590" }, 10 * SECOND],
			[{ "cache-control": "max-age=600", age: "700" }, 0],
			[{ "cache-control": "max-age=5" }, 5 * SECOND],
			[{ "cache-control": "max-age=0" }, 0],
			[{ "cache-control": "max-age=forever" }, 0],
			[{ "cache-control": "no-store,no-cache,max-age=0" }, 0],
			[{ "cache-control": "no-cache, max-age=600" }, 0],
			[{ "cache-control": "max-age=600, no-store" }, 0],
			[{ "cache-control": "max-age=600, no-cache" }, 0],
			[{ "cache-control": 'max-age="600"' }, 600 * SECOND],
			[{ "cache-control": "max-age=6e2" }, 0],
			[{ "cache-control": "max-age=600x" }, 0],
			[{ "cache-control": "max-age=600", age: "1e2" }, 0],
			[{ "cache-control": "max-age=600", age: "100x" }, 0],
			[{ "cache-control": "private, max-age=600" }, 0],
			[{ "cache-control": "max-age=31536000" }, 24 * 60 * MINUTE],
			[{}, 5 * MINUTE],
			[{ expires: "Tue, 01 Sep 2026 09:10:00 GMT" }, 10 * MINUTE],
			[
				{ expires: "Tue, 01 Sep 2026 09:10:00 GMT", date: "Tue, 01 Sep 2026 09:08:00 GMT" },
				2 * MINUTE,
			],
			[{ expires: "Tue, 01 Sep 2026 08:00:00 GMT" }, 0],
			[{ expires: "0" }, 0],
			[{ expires: "2099" }, 0],
			[{ expires: "Tuesday, 01-Sep-26 09:10:00 GMT" }, 0],
			[{ expires: "Wed, 31 Feb 2027 09:00:00 GMT" }, 0],
			[{ "cache-control": "max-age=60", expires: "0" }, MINUTE],
			[{ "cache-control": "max-age=600", date: "Tue, 01 Sep 2026 08:50:00 GMT" }, 0],
			[{ "cache-control": "max-age=600", date: "Tue, 01 Sep 2026 08:55:00 GMT" }, 5 * MINUTE],
			[
				{ "cache-control": "max-age=600", date: "Tue, 01 Sep 2026 08:55:00 GMT", age: "100" },
				5 * MINUTE,
			],
			[
				{ expires: "Tue, 01 Sep 2026 08:50:00 GMT", date: "Tue, 01 Sep 2026 08:30:00 GMT" },
				0,
			],
			[{ "cache-control": "max-age=0, max-age=600" }, 0],
			[{ "cache-control": "s-maxage=0, max-age=600, s-maxage=600" }, 0],
			[{ "cache-control": "max-age=600", date: "yesterday" }, 0],
			[{ "cache-control": "max-age=600", age: "a while" }, 0],
		];
		for (let [headers, fresh] of cases) {
			expect([headers, freshFor(new Headers(headers), now)]).toEqual([headers, fresh]);
		}
		// Repeated as separate header lines, a lifetime is just as untrustworthy.
		let twice = new Headers([["cache-control", "max-age=0"], ["cache-control", "max-age=600"]]);
		expect(freshFor(twice, now)).toBe(0);
		// The time the answer took counts as age too.
		expect(
			freshFor(new Headers({ "cache-control": "max-age=600", age: "100" }), now, now - 2 * SECOND),
		)
			.toBe(498 * SECOND);
	});

	test("fetches a document its headers forbid keeping every time it is asked for", async () => {
		let { documents, connections } = network({
			serve: () => json(DOCUMENT, { "cache-control": "no-store, no-cache, max-age=0" }),
		});
		for (let round = 0; round < 3; round++) {
			expect((await documents.resolve(ID)).kind).toBe("client");
		}
		expect(connections).toHaveLength(3);
	});

	test("fetches a document again only once it is stale", async () => {
		let { documents, connections, advance } = network({
			serve: () => json(DOCUMENT, { "cache-control": "max-age=600" }),
		});
		await documents.resolve(ID);
		advance(599 * SECOND);
		expect((await documents.resolve(ID)).kind).toBe("client");
		expect(connections).toHaveLength(1);
		advance(2 * SECOND);
		expect((await documents.resolve(ID)).kind).toBe("client");
		expect(connections).toHaveLength(2);
	});

	test("fetches a document again exactly when it goes stale, and a minute's fetches free up exactly a minute on", async () => {
		let { documents, connections, advance } = network({
			serve: url => json({ ...DOCUMENT, client_id: url.href }, { "cache-control": "max-age=600" }),
		});
		await documents.resolve(ID);
		advance(600 * SECOND);
		await documents.resolve(ID);
		expect(connections).toHaveLength(2);
		for (let index = 1; index < FETCHES_PER_MINUTE; index++) {
			await documents.resolve(numbered(index));
		}
		expect((await documents.resolve(numbered(FETCHES_PER_MINUTE))).kind).toBe("unavailable");
		// The first of the minute's fetches was 600 s in; a minute after it, one more may go.
		advance(MINUTE);
		expect((await documents.resolve(numbered(FETCHES_PER_MINUTE))).kind).toBe("client");
	});

	test("asks once for a document many requests want at the same time", async () => {
		let { documents, connections } = network();
		let resolved = await Promise.all([documents.resolve(ID), documents.resolve(ID)]);
		expect(resolved.map(each => each.kind)).toEqual(["client", "client"]);
		expect(connections).toHaveLength(1);
	});

	test("fetches at most 60 documents a minute, and still answers from what it keeps", async () => {
		let { documents, advance } = network({
			serve: url => json({ ...DOCUMENT, client_id: url.href }),
		});
		for (let index = 0; index < FETCHES_PER_MINUTE; index++) {
			expect((await documents.resolve(numbered(index))).kind).toBe("client");
		}
		expect(await documents.resolve(numbered(FETCHES_PER_MINUTE))).toEqual({
			kind: "unavailable",
			why: "Chopin is reading too many app descriptions right now.",
		});
		expect((await documents.resolve(numbered(0))).kind).toBe("client");
		advance(MINUTE + SECOND);
		expect((await documents.resolve(numbered(FETCHES_PER_MINUTE))).kind).toBe("client");
	});

	test("keeps a document no longer than its headers allow when the wall clock is set back an hour", async () => {
		let { documents, connections, advance, step } = network({
			serve: () => json(DOCUMENT, { "cache-control": "max-age=600" }),
		});
		await documents.resolve(ID);
		step(-HOUR);
		advance(599 * SECOND);
		await documents.resolve(ID);
		expect(connections).toHaveLength(1);
		advance(SECOND);
		await documents.resolve(ID);
		expect(connections).toHaveLength(2);
	});

	test("keeps a document no longer than its headers allow across a suspend, which only the wall clock counts", async () => {
		let { documents, connections, step } = network({
			serve: () => json(DOCUMENT, { "cache-control": "max-age=600" }),
		});
		await documents.resolve(ID);
		step(599 * SECOND);
		await documents.resolve(ID);
		expect(connections).toHaveLength(1);
		step(SECOND);
		await documents.resolve(ID);
		expect(connections).toHaveLength(2);
	});

	test("counts its minute of fetches on the monotonic clock, so a wall clock set back an hour refuses none for the hour", async () => {
		let { documents, advance, step } = network({
			serve: url => json({ ...DOCUMENT, client_id: url.href }),
		});
		for (let index = 0; index < FETCHES_PER_MINUTE; index++) {
			await documents.resolve(numbered(index));
		}
		step(-HOUR);
		advance(MINUTE + SECOND);
		expect((await documents.resolve(numbered(FETCHES_PER_MINUTE))).kind).toBe("client");
	});
});

describe("the connection a document is fetched over", () => {
	let directory = "";
	/** A certificate for client.test, and one for other.test that a server sends by default. */
	let client = { key: "", cert: "" };
	let other = { key: "", cert: "" };

	function certificate(host: string): { key: string; cert: string } {
		let made = Bun.spawnSync([
			"openssl",
			"req",
			"-x509",
			"-newkey",
			"ec",
			"-pkeyopt",
			"ec_paramgen_curve:prime256v1",
			"-nodes",
			"-keyout",
			join(directory, `${host}.key`),
			"-out",
			join(directory, `${host}.pem`),
			"-days",
			"2",
			"-subj",
			`/CN=${host}`,
			"-addext",
			`subjectAltName=DNS:${host}`,
		], { stderr: "pipe" });
		expect(made.exitCode).toBe(0);
		return {
			key: readFileSync(join(directory, `${host}.key`), "utf8"),
			cert: readFileSync(join(directory, `${host}.pem`), "utf8"),
		};
	}

	beforeAll(() => {
		directory = mkdtempSync(join(tmpdir(), "chopin-client-document-"));
		client = certificate("client.test");
		other = certificate("other.test");
	});

	afterAll(() => rmSync(directory, { recursive: true, force: true }));

	/**
	 * A TLS server at `address` that sends other.test's certificate unless the client names
	 * client.test, and the Host each request sent.
	 */
	function serve(address: string) {
		let hosts: string[] = [];
		let server = Bun.serve({
			hostname: address,
			port: 0,
			tls: [other, { serverName: "client.test", ...client }],
			fetch(request) {
				hosts.push(request.headers.get("host") ?? "");
				return Response.json({ client_id: "https://client.test/app.json" });
			},
		});
		return { server, hosts };
	}

	test("goes to the given address, naming and checking the URL's host in TLS", async () => {
		for (let address of ["127.0.0.1", "::1"]) {
			let { server, hosts } = serve(address);
			try {
				// client.test resolves nowhere: only the address given can have been reached.
				let url = new URL(`https://client.test:${server.port}/app.json`);
				let response = await connectPinned(url, address, AbortSignal.timeout(5_000), client.cert);
				expect(response.status).toBe(200);
				expect(await response.json()).toEqual({ client_id: "https://client.test/app.json" });
				expect(hosts).toEqual([`client.test:${server.port}`]);
			} finally {
				server.stop(true);
			}
		}
	});

	test("connects directly, and checks the certificate, whatever the process's proxy and TLS settings", async () => {
		let { server, hosts } = serve("127.0.0.1");
		let asked: string[] = [];
		let proxy = Bun.listen({
			hostname: "127.0.0.1",
			port: 0,
			socket: {
				data(socket, data) {
					asked.push(data.toString().split("\r\n", 1)[0]!);
					socket.end();
				},
			},
		});
		let names = [
			"HTTPS_PROXY",
			"https_proxy",
			"HTTP_PROXY",
			"http_proxy",
			"ALL_PROXY",
			"all_proxy",
		];
		let saved = Object.fromEntries(
			[...names, "NO_PROXY", "no_proxy", "NODE_TLS_REJECT_UNAUTHORIZED"].map(name => [
				name,
				process.env[name],
			]),
		);
		try {
			for (let name of names) process.env[name] = `http://127.0.0.1:${proxy.port}`;
			delete process.env.NO_PROXY;
			delete process.env.no_proxy;
			process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
			let url = new URL(`https://client.test:${server.port}/app.json`);
			let response = await connectPinned(url, "127.0.0.1", AbortSignal.timeout(5_000), client.cert);
			expect(response.status).toBe(200);
			await expect(connectPinned(url, "127.0.0.1", AbortSignal.timeout(5_000))).rejects.toThrow();
			expect(asked).toEqual([]);
			expect(hosts).toEqual([`client.test:${server.port}`]);
		} finally {
			for (let [name, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
			proxy.stop(true);
			server.stop(true);
		}
	});

	test("refuses a trusted certificate for another host, and one it doesn't trust", async () => {
		let { server, hosts } = serve("127.0.0.1");
		try {
			let signal = AbortSignal.timeout(5_000);
			let trusted = `${client.cert}${other.cert}`;
			await expect(
				connectPinned(
					new URL(`https://third.test:${server.port}/app.json`),
					"127.0.0.1",
					signal,
					trusted,
				),
			).rejects.toThrow();
			await expect(
				connectPinned(new URL(`https://client.test:${server.port}/app.json`), "127.0.0.1", signal),
			).rejects.toThrow();
			expect(hosts).toEqual([]);
		} finally {
			server.stop(true);
		}
	});
});

/** A promise and the means to settle it. */
function deferred<T>() {
	let settle!: (value: T) => void;
	let promise = new Promise<T>(resolve => {
		settle = resolve;
	});
	return { promise, settle };
}

describe("the work fetching documents leaves open", () => {
	test("asks DNS once for a host whose lookup is still open, even past a fetch's deadline", async () => {
		let answer = deferred<string[]>();
		let { documents, lookups } = network({ lookup: () => answer.promise });
		expect((await documents.resolve(ID)).kind).toBe("unavailable");
		expect((await documents.resolve(ID)).kind).toBe("unavailable");
		expect(lookups).toEqual(["editor.example"]);
		answer.settle([PUBLIC]);
		await Bun.sleep(1);
		// Once the lookup has ended, the next fetch asks again.
		expect(await documents.resolve(ID)).toMatchObject({ kind: "client" });
		expect(lookups).toEqual(["editor.example", "editor.example"]);
	});

	test("starts no fetch while 8 lookups and connections are still open", async () => {
		let hung = new Map<string, ReturnType<typeof deferred<string[]>>>();
		let { documents, lookups, connections } = network({
			lookup: host => {
				let waiting = deferred<string[]>();
				if (host.startsWith("slow-")) {
					hung.set(host, waiting);
					return waiting.promise;
				}
				return Promise.resolve([PUBLIC]);
			},
			serve: url =>
				url.hostname.startsWith("stuck-")
					? new Promise<Response>(() => {})
					: json({ ...DOCUMENT, client_id: url.href }),
		});
		let started = await Promise.all(
			["slow-1", "slow-2", "slow-3", "slow-4", "stuck-1", "stuck-2", "stuck-3", "stuck-4"]
				.map(host => documents.resolve(hostId(host))),
		);
		expect(started.map(each => each.kind)).toEqual(Array(8).fill("unavailable"));
		expect(lookups).toHaveLength(8);
		expect(connections).toHaveLength(4);

		expect(await documents.resolve(hostId("next"))).toEqual({
			kind: "unavailable",
			why: "Chopin is reading too many app descriptions right now.",
		});
		expect(lookups).toHaveLength(8);

		let first = hung.get("slow-1.example")!;
		first.settle(["10.0.0.1"]);
		await Bun.sleep(1);
		expect(await documents.resolve(hostId("next"))).toMatchObject({ kind: "client" });
	});

	test("answers without waiting for a refused body to be let go", async () => {
		let { documents } = network({
			serve: () =>
				new Response(
					new ReadableStream({
						cancel: () => new Promise<void>(() => {}),
					}),
					{ status: 404, headers: { "content-type": "application/json" } },
				),
		});
		let started = performance.now();
		expect((await documents.resolve(ID)).kind).toBe("refused");
		expect(performance.now() - started).toBeLessThan(150);
	});

	test("shares one host's lookup among many URLs, and opens no more than 8 connections", async () => {
		let answer = deferred<string[]>();
		let { documents, lookups, connections } = network({
			lookup: () => answer.promise,
			serve: () => new Promise<Response>(() => {}),
		});
		let asked = Array.from({ length: 10 }, (_, index) => documents.resolve(numbered(index)));
		await Bun.sleep(1);
		answer.settle([PUBLIC]);
		let resolved = await Promise.all(asked);
		expect(lookups).toEqual(["editor.example"]);
		expect(connections).toHaveLength(8);
		expect(resolved.map(each => each.kind === "unavailable" && each.why).toSorted()).toEqual([
			...Array(8).fill("Chopin couldn't reach editor.example."),
			...Array(2).fill("Chopin is reading too many app descriptions right now."),
		]);
		// The hung connections keep their places.
		expect(await documents.resolve(numbered(10))).toMatchObject({ kind: "unavailable" });
		expect(connections).toHaveLength(8);
	});

	test("keeps a connection's place until its body has been let go of", async () => {
		let release = deferred<void>();
		let { documents, connections } = network({
			serve: () =>
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(new TextEncoder().encode("{"));
						},
						cancel: () => release.promise,
					}),
					{ headers: { "content-type": "application/json" } },
				),
		});
		let stalled = await Promise.all(
			Array.from({ length: 8 }, (_, index) => documents.resolve(numbered(index))),
		);
		expect(stalled.map(each => each.kind)).toEqual(Array(8).fill("unavailable"));
		expect(await documents.resolve(numbered(8))).toEqual({
			kind: "unavailable",
			why: "Chopin is reading too many app descriptions right now.",
		});
		expect(connections).toHaveLength(8);
		release.settle();
		await Bun.sleep(1);
		expect((await documents.resolve(numbered(8))).kind).toBe("unavailable");
		expect(connections).toHaveLength(9);
	});
});
