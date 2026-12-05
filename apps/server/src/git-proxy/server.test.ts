import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";

import { CONTEXT, type Harness, harness } from "./harness.test-fixtures";
import { LaunchLimits } from "./limits";
import { flushPkt, pktLine } from "./pkt-line";
import { createGitProxy } from "./server";
import { GitHubUpstream } from "./upstream";

let h: Harness;

beforeAll(() => {
	h = harness();
	h.github.repository("R_kgDOscore", "octo-org/score", 2);
	h.github.repository("R_kgDOtools", "octo-org/score-tools", 2);
});

afterAll(() => h.stop());

beforeEach(() => {
	h.github.seen.length = 0;
	h.github.failWith = undefined;
	h.checked.length = 0;
	h.logs.length = 0;
	h.decide = () => ({ ok: true, context: CONTEXT });
});

type Init = Omit<RequestInit, "body"> & { token?: string | null; body?: Uint8Array | string };

function request(path: string, init: Init = {}): Request {
	let headers = new Headers(init.headers);
	let token = init.token === undefined ? h.token() : init.token;
	if (token !== null && !headers.has("authorization")) {
		headers.set("authorization", `Bearer ${token}`);
	}
	let { body, ...rest } = init;
	return new Request(`http://proxy.test/git/${path}`, {
		...rest,
		headers,
		...(body === undefined ? {} : { body: body as BodyInit }),
	});
}

function v2(...lines: (string | "flush" | "delim")[]): Uint8Array {
	let parts = lines.map(line =>
		line === "flush"
			? flushPkt
			: line === "delim"
			? new TextEncoder().encode("0001")
			: pktLine(line)
	);
	return Buffer.concat(parts);
}

const LS_REFS = v2("command=ls-refs\n", "agent=git/2.53.0\n", "delim", "peel\n", "flush");

function uploadPack(body: Uint8Array, headers: Record<string, string> = {}) {
	return request("octo-org/score/git-upload-pack", {
		method: "POST",
		headers: {
			"content-type": "application/x-git-upload-pack-request",
			"git-protocol": "version=2",
			...headers,
		},
		body,
	});
}

const posts = () => h.github.seen.filter(seen => seen.path.endsWith("/git-upload-pack"));

test("a path outside /git/<owner>/<repo> is an unknown repository path, asked of nobody", async () => {
	for (let path of ["octo-org", "octo-org/score/objects/info/packs", "octo-org/score/HEAD"]) {
		let response = await h.proxy.fetch(request(path));
		expect(response.status).toBe(404);
		expect(await response.text()).toContain("unknown repository path");
	}
	expect(h.checked).toEqual([]);
	expect(h.github.seen).toEqual([]);
});

test("a neighbouring repository is never served as the launch's", async () => {
	let response = await h.proxy.fetch(
		request("octo-org/score-tools/info/refs?service=git-upload-pack"),
	);
	expect(response.status).toBe(404);
	expect(await response.text()).toContain("this launch's repository is octo-org/score");
	expect(h.github.seen.some(seen => seen.path.includes("score-tools"))).toBe(false);
});

test("the repository GitHub names by ID is what's fetched, whatever case the path uses", async () => {
	let response = await h.proxy.fetch(
		request("Octo-Org/SCORE.git/info/refs?service=git-upload-pack"),
	);
	expect(response.status).toBe(200);
	expect(h.github.seen.map(seen => seen.path)).toContain(
		"/octo-org/score.git/info/refs?service=git-upload-pack",
	);
});

test("no token, or one that isn't a live git token, is refused before Chopin is asked", async () => {
	let cases = [
		request("octo-org/score/info/refs?service=git-upload-pack", { token: null }),
		request("octo-org/score/info/refs?service=git-upload-pack", { token: h.token({}, "mcp") }),
		request("octo-org/score/info/refs?service=git-upload-pack", { token: h.token({}, "ai") }),
		request("octo-org/score/info/refs?service=git-upload-pack", {
			token: h.token({ expiresAt: Date.now() - 1 }),
		}),
		request("octo-org/score/info/refs?service=git-upload-pack", { token: `${h.token()}x` }),
		request("octo-org/score/info/refs?service=git-upload-pack", { token: "ghs_github_token" }),
	];
	for (let asked of cases) {
		let response = await h.proxy.fetch(asked);
		expect(response.status).toBe(401);
		expect(response.headers.get("www-authenticate")).toBe('Basic realm="Chopin git"');
	}
	expect(h.checked).toEqual([]);
	expect(h.github.seen).toEqual([]);
});

test("a git token is taken as a bearer or as Basic credentials' password", async () => {
	let basic = `Basic ${Buffer.from(`x-access-token:${h.token()}`).toString("base64")}`;
	let response = await h.proxy.fetch(
		request("octo-org/score/info/refs?service=git-upload-pack", {
			headers: { authorization: basic },
		}),
	);
	expect(response.status).toBe(200);
});

test("Chopin's refusal reaches the client in its own words and status", async () => {
	h.decide = () => ({
		ok: false,
		refusal: { status: 403, error: "not-admitted", message: "mona is no longer admitted." },
	});
	let response = await h.proxy.fetch(request("octo-org/score/info/refs?service=git-upload-pack"));
	expect(response.status).toBe(403);
	expect(await response.text()).toBe("mona is no longer admitted.\n");
	expect(h.github.seen).toEqual([]);
	expect(h.logs).toEqual([
		"chopin: git request refused for machine machine-1, document doc-1, for user user-1: "
		+ "not-admitted",
	]);
});

test("Chopin is asked on every request, not once per launch", async () => {
	for (let n = 0; n < 3; n++) {
		let response = await h.proxy.fetch(request("octo-org/score/info/refs?service=git-upload-pack"));
		expect(response.status).toBe(200);
		await response.arrayBuffer();
	}
	// Once to admit it, and once more right before GitHub is asked.
	expect(h.checked.length).toBe(6);
});

test("a launch that ends between its admission and the request to GitHub reaches GitHub not at all", async () => {
	let asked = 0;
	h.decide = () =>
		++asked === 1
			? { ok: true, context: CONTEXT }
			: {
				ok: false,
				refusal: {
					status: 403,
					error: "repository-forbidden",
					message: "bob can't push to octo-org/score.",
				},
			};
	let response = await h.proxy.fetch(uploadPack(LS_REFS));
	expect(response.status).toBe(403);
	expect(await response.text()).toBe("bob can't push to octo-org/score.\n");
	expect(posts()).toEqual([]);
});

test("only the read-only smart HTTP endpoints are served, each matched exactly", async () => {
	let refused: [Request, number][] = [
		[request("octo-org/score/info/refs"), 403],
		[request("octo-org/score/info/refs?service=git-upload-pack&x=1"), 403],
		[request("octo-org/score/info/refs?service=git-upload-archive"), 403],
		[request("octo-org/score/info/refs?service=git-upload-pack", { method: "POST" }), 405],
		[request("octo-org/score/git-upload-pack"), 405],
		[
			request("octo-org/score/git-upload-pack", {
				method: "POST",
				headers: { "content-type": "application/octet-stream" },
				body: LS_REFS,
			}),
			415,
		],
		[request("octo-org/score/info/refs?service=git-receive-pack"), 403],
		[
			request("octo-org/score/git-receive-pack", {
				method: "POST",
				headers: { "content-type": "application/x-git-receive-pack-request" },
				body: flushPkt,
			}),
			403,
		],
		[
			request("octo-org/score.git/info/lfs/objects/batch", {
				method: "POST",
				headers: { "content-type": "application/vnd.git-lfs+json" },
				body: "{}",
			}),
			403,
		],
	];
	for (let [asked, status] of refused) {
		let response = await h.proxy.fetch(asked);
		expect([asked.method, new URL(asked.url).pathname + new URL(asked.url).search, response.status])
			.toEqual([asked.method, new URL(asked.url).pathname + new URL(asked.url).search, status]);
	}
	expect(h.github.seen).toEqual([]);
});

test("a protocol v2 request is forwarded only for a read-only command, checked before GitHub sees it", async () => {
	let ok = await h.proxy.fetch(uploadPack(LS_REFS));
	expect(ok.status).toBe(200);
	await ok.arrayBuffer();
	expect(posts().length).toBe(1);
	for (
		let body of [
			v2("command=receive-pack\n", "flush"),
			v2("command=push\n", "flush"),
			v2("agent=git/2.53.0\n", "flush"),
			v2("flush"),
			new Uint8Array(0),
			new TextEncoder().encode("003"),
			new TextEncoder().encode("zzzzcommand=ls-refs\n"),
			Buffer.concat([pktLine("command=ls-refs\n"), new TextEncoder().encode("0002")]),
		]
	) {
		let response = await h.proxy.fetch(uploadPack(body));
		expect(response.status).toBe(400);
	}
	expect(posts().length).toBe(1);
});

test("a protocol v0 request carries only the lines of a fetch", async () => {
	let bad = await h.proxy.fetch(
		uploadPack(v2("command=ls-refs\n", "flush"), { "git-protocol": "" }),
	);
	expect(bad.status).toBe(400);
	let alsoBad = await h.proxy.fetch(uploadPack(v2("want x\n", "delim", "flush"), {}));
	expect(alsoBad.status).toBe(400);
});

test("a gzipped request is decoded once, checked, and sent to GitHub decoded", async () => {
	let response = await h.proxy.fetch(uploadPack(gzipSync(LS_REFS), { "content-encoding": "gzip" }));
	expect(response.status).toBe(200);
	expect(new TextDecoder().decode(await response.arrayBuffer())).toContain("refs/heads/main");
	let sent = posts().at(-1)!;
	expect(sent.headers["content-encoding"]).toBeUndefined();
	expect(sent.headers["content-length"]).toBeUndefined();
});

test("a body that isn't valid gzip, or is too large once decoded, is refused before GitHub sees it", async () => {
	let before = posts().length;
	let broken = await h.proxy.fetch(
		uploadPack(new TextEncoder().encode("not gzip at all"), { "content-encoding": "gzip" }),
	);
	expect(broken.status).toBe(400);
	let encoded = await h.proxy.fetch(uploadPack(LS_REFS, { "content-encoding": "br" }));
	expect(encoded.status).toBe(415);
	let small = harnessLimits({ maxRequestBytes: 64 });
	let bomb = gzipSync(Buffer.concat([pktLine("command=fetch\n"), Buffer.alloc(4096, 0x30)]));
	let large = await small.fetch(uploadPack(bomb, { "content-encoding": "gzip" }));
	expect(large.status).toBe(413);
	expect(posts().length).toBe(before);
});

function harnessLimits(limits: { maxRequestBytes?: number; maxCompressedBytes?: number }) {
	return createGitProxy({
		origin: "https://chopin.example",
		keys: () => h.keys,
		access: { check: async () => ({ ok: true, context: CONTEXT }) },
		tokens: {
			get: async () => ({ token: h.github.token, expiresAt: Date.now() + 3_600_000 }),
			forget() {},
		},
		upstream: new GitHubUpstream({ gitBase: h.github.origin, apiBase: h.github.origin }),
		log: () => {},
		...limits,
	});
}

test("GitHub gets the installation token and git's own headers, nothing else of the client's", async () => {
	let response = await h.proxy.fetch(request("octo-org/score/info/refs?service=git-upload-pack", {
		headers: {
			cookie: "__Host-chopin_session=secret",
			"x-forwarded-for": "10.0.0.9",
			"git-protocol": "version=2",
			"user-agent": "git/2.53.0",
			"x-github-token": "ghp_smuggled",
		},
	}));
	expect(response.status).toBe(200);
	let sent = h.github.seen.find(seen => seen.path.includes("info/refs"))!;
	// What the proxy sets, and what the HTTP client adds itself: host, connection, accept-encoding.
	expect(Object.keys(sent.headers).sort()).toEqual([
		"accept",
		"accept-encoding",
		"authorization",
		"connection",
		"git-protocol",
		"host",
		"user-agent",
	]);
	expect(sent.headers["user-agent"]).toBe("git/2.53.0");
	expect(sent.headers.authorization).toBe(
		`Basic ${Buffer.from(`x-access-token:${h.github.token}`).toString("base64")}`,
	);
	expect(sent.headers.cookie).toBeUndefined();
	expect(sent.headers["x-forwarded-for"]).toBeUndefined();
	expect(sent.headers["x-github-token"]).toBeUndefined();
	expect([...response.headers.keys()].sort()).toEqual(["cache-control", "content-type"]);
});

test("a redirect from GitHub is never followed", async () => {
	h.github.failWith = {
		status: 302,
		headers: { location: "https://attacker.example/steal" },
	};
	let response = await h.proxy.fetch(request("octo-org/score/info/refs?service=git-upload-pack"));
	expect(response.status).toBe(502);
	expect(h.github.seen.filter(seen => seen.path.includes("info/refs")).length).toBe(1);
});

test("GitHub limiting the rate is a 503 with the wait it gives", async () => {
	h.github.failWith = { status: 429, headers: { "retry-after": "17" } };
	let limited = await h.proxy.fetch(request("octo-org/score/info/refs?service=git-upload-pack"));
	expect(limited.status).toBe(503);
	expect(limited.headers.get("retry-after")).toBe("17");
	expect(await limited.text()).toContain("Try again in 17 seconds");
	h.github.failWith = {
		status: 403,
		headers: {
			"x-ratelimit-remaining": "0",
			"x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 30),
		},
	};
	let primary = await h.proxy.fetch(request("octo-org/score/info/refs?service=git-upload-pack"));
	expect(primary.status).toBe(503);
	expect(Number(primary.headers.get("retry-after"))).toBeGreaterThan(25);
	h.github.failWith = { status: 502 };
	let down = await h.proxy.fetch(request("octo-org/score/info/refs?service=git-upload-pack"));
	expect(down.status).toBe(503);
});

test("a launch has at most 4 git requests in flight, and a slot frees when one ends", async () => {
	let limits = new LaunchLimits();
	let proxy = createGitProxy({
		origin: "https://chopin.example",
		keys: () => h.keys,
		access: { check: async () => ({ ok: true, context: CONTEXT }) },
		tokens: { get: async () => ({ token: "t", expiresAt: Date.now() + 3_600_000 }), forget() {} },
		upstream: {
			fullName: async () => "octo-org/score",
			git: async () =>
				new Response(new ReadableStream({ pull() {} }), {
					headers: { "content-type": "application/x-git-upload-pack-advertisement" },
				}),
		} as unknown as GitHubUpstream,
		limits,
		log: () => {},
	});
	let open = [];
	for (let n = 0; n < 4; n++) {
		let response = await proxy.fetch(request("octo-org/score/info/refs?service=git-upload-pack"));
		expect(response.status).toBe(200);
		open.push(response);
	}
	let fifth = await proxy.fetch(request("octo-org/score/info/refs?service=git-upload-pack"));
	expect(fifth.status).toBe(429);
	await open[0]!.body!.cancel();
	let again = await proxy.fetch(request("octo-org/score/info/refs?service=git-upload-pack"));
	expect(again.status).toBe(200);
	for (let response of [...open.slice(1), again]) await response.body!.cancel();
	expect(proxy.inFlight()).toBe(0);
});

test("a large pack streams through without being held: GitHub's side runs only as far as the client reads", async () => {
	let produced = 0;
	let chunk = new Uint8Array(64 * 1024);
	let total = 64 * 1024 * 1024;
	let proxy = createGitProxy({
		origin: "https://chopin.example",
		keys: () => h.keys,
		access: { check: async () => ({ ok: true, context: CONTEXT }) },
		tokens: { get: async () => ({ token: "t", expiresAt: Date.now() + 3_600_000 }), forget() {} },
		upstream: {
			fullName: async () => "octo-org/score",
			git: async () =>
				new Response(
					new ReadableStream<Uint8Array>({
						pull(controller) {
							if (produced >= total) return controller.close();
							produced += chunk.length;
							controller.enqueue(chunk);
						},
					}, { highWaterMark: 0 }),
					{ headers: { "content-type": "application/x-git-upload-pack-result" } },
				),
		} as unknown as GitHubUpstream,
		log: () => {},
	});
	let response = await proxy.fetch(uploadPack(LS_REFS));
	await Bun.sleep(100);
	expect(produced).toBeLessThanOrEqual(8 * chunk.length);
	let read = 0;
	let reader = response.body!.getReader();
	for (;;) {
		let { done, value } = await reader.read();
		if (done || !value) break;
		read += value.length;
		expect(produced - read).toBeLessThanOrEqual(8 * chunk.length);
	}
	expect(read).toBe(total);
});

test("draining refuses new requests and waits for those in flight", async () => {
	let proxy = createGitProxy({
		origin: "https://chopin.example",
		keys: () => h.keys,
		access: { check: async () => ({ ok: true, context: CONTEXT }) },
		tokens: { get: async () => ({ token: "t", expiresAt: Date.now() + 3_600_000 }), forget() {} },
		upstream: {
			fullName: async () => "octo-org/score",
			git: async () => new Response(new ReadableStream({ pull() {} })),
		} as unknown as GitHubUpstream,
		log: () => {},
	});
	let open = await proxy.fetch(request("octo-org/score/info/refs?service=git-upload-pack"));
	let drained = false;
	let draining = proxy.drain(10_000).then(() => {
		drained = true;
	});
	let refused = await proxy.fetch(request("octo-org/score/info/refs?service=git-upload-pack"));
	expect(refused.status).toBe(503);
	expect(refused.headers.get("retry-after")).toBe("1");
	await Bun.sleep(20);
	expect(drained).toBe(false);
	await open.body!.cancel();
	await draining;
	expect(drained).toBe(true);
});

function stalledProxy(options: Partial<Parameters<typeof createGitProxy>[0]> = {}) {
	let signals: AbortSignal[] = [];
	let proxy = createGitProxy({
		origin: "https://chopin.example",
		keys: () => h.keys,
		access: { check: async () => ({ ok: true, context: CONTEXT }) },
		tokens: { get: async () => ({ token: "t", expiresAt: Date.now() + 3_600_000 }), forget() {} },
		upstream: {
			fullName: async () => "octo-org/score",
			// GitHub never answers: only the request's own signal ends the wait.
			git: async (
				_name: string,
				_endpoint: string,
				_token: string,
				init: { signal?: AbortSignal },
			) => {
				signals.push(init.signal!);
				return await new Promise<Response>((_resolve, reject) => {
					init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
				});
			},
		} as unknown as GitHubUpstream,
		log: () => {},
		...options,
	});
	return { proxy, signals };
}

test("GitHub not answering its headers in time is a 504, and the launch's slot comes back", async () => {
	let { proxy, signals } = stalledProxy({ upstreamHeadersMs: 50 });
	let response = await proxy.fetch(request("octo-org/score/info/refs?service=git-upload-pack"));
	expect(response.status).toBe(504);
	expect(signals[0]!.aborted).toBe(true);
	expect(proxy.inFlight()).toBe(0);
});

test("a client that goes away before GitHub answers cancels the request to GitHub", async () => {
	let { proxy, signals } = stalledProxy();
	let client = new AbortController();
	let pending = proxy.fetch(
		new Request(request("octo-org/score/info/refs?service=git-upload-pack"), {
			signal: client.signal,
		}),
	);
	while (signals.length === 0) await Bun.sleep(1);
	client.abort();
	await pending;
	expect(signals[0]!.aborted).toBe(true);
	expect(proxy.inFlight()).toBe(0);
});

test("the proxy takes at most its budget of requests at once, before asking anything", async () => {
	let checks = 0;
	let { proxy } = stalledProxy({
		maxInFlight: 2,
		upstreamHeadersMs: 200,
		access: {
			check: async () => {
				checks++;
				return { ok: true, context: CONTEXT };
			},
		},
	});
	let held = [
		proxy.fetch(request("octo-org/score/info/refs?service=git-upload-pack")),
		proxy.fetch(request("octo-org/score/info/refs?service=git-upload-pack")),
	];
	while (proxy.inFlight() < 2) await Bun.sleep(1);
	let before = checks;
	let busy = await proxy.fetch(request("octo-org/score/info/refs?service=git-upload-pack"));
	expect(busy.status).toBe(503);
	expect(await busy.text()).toBe("Chopin's git proxy is busy. Try again.\n");
	expect(checks).toBe(before);
	for (let response of await Promise.all(held)) expect(response.status).toBe(504);
	expect(proxy.inFlight()).toBe(0);
});
