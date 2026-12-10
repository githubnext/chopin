import { expect, test } from "bun:test";

import { RESTARTING } from "../mcp";
import { AI_PROXY_PATH } from "@chopin/protocol/ai-credentials";
import { applyRequestTimeout, arrivedAt } from "../http/timeout";
import { fullJitterDelayMs, pacingWindowMs, Requests, routedRequest } from "./requests";

function request(path: string, method = "GET", signal?: AbortSignal): Request {
	return new Request(`http://chopin.test${path}`, { method, signal });
}

function requests(holdMs = 1_000) {
	return new Requests({
		holdMs,
		exempt: (_request, url) =>
			url.pathname.startsWith("/assets/") || url.pathname.startsWith("/api/health"),
	});
}

const OK = () => new Response("ok");

test("a process that is not holding answers every request at once", async () => {
	let gate = requests();
	expect(await (await gate.handle(request("/api/session"), OK))!.text()).toBe("ok");
});

test("while holding it answers a file at once, and holds anything else until it is released", async () => {
	let gate = requests();
	gate.hold();
	expect(await (await gate.handle(request("/assets/app-12345678.js"), OK))!.text()).toBe("ok");
	let held = gate.handle(request("/api/session"), OK);
	let answered = false;
	void held.then(() => answered = true);
	await Bun.sleep(30);
	expect(answered).toBe(false);
	expect(gate.running).toBe(0);
	let stats = gate.release();
	expect(await (await held)!.text()).toBe("ok");
	expect(stats).toMatchObject({ held: 1, expired: 0 });
});

test("a request held past the bound is answered 503 with Retry-After, never 4xx", async () => {
	let gate = requests(40);
	gate.hold();
	let ran = false;
	let response = (await gate.handle(request("/api/session", "POST"), () => {
		ran = true;
		return new Response("late");
	}))!;
	expect([response.status, response.headers.get("retry-after")]).toEqual([503, "1"]);
	expect(ran).toBe(false);
	expect(gate.release()).toMatchObject({ held: 1, expired: 1 });
});

test("a held request whose hold runs out is told in the words its path asks for, still 503 with Retry-After", async () => {
	let gate = new Requests({
		holdMs: 40,
		exempt: () => false,
		retryLater: (_request, url) =>
			url.pathname === "/mcp" ? { contentType: "application/json", body: RESTARTING } : undefined,
	});
	gate.hold();
	let [mcp, other] = await Promise.all([
		gate.handle(request("/mcp", "POST"), OK),
		gate.handle(request("/api/session", "POST"), OK),
	]);
	expect([mcp!.status, mcp!.headers.get("retry-after"), mcp!.headers.get("content-type")])
		.toEqual([503, "1", "application/json"]);
	expect(await mcp!.json()).toEqual({
		jsonrpc: "2.0",
		id: null,
		error: {
			code: -32000,
			message: "Chopin is restarting, and the server taking over isn't serving yet. Nothing in "
				+ "this request was run. Send it again in a second.",
			data: { retryAfterSeconds: 1 },
		},
	});
	expect([other!.status, await other!.text()]).toEqual([503, "standby"]);
	gate.release();
});

test("a held request whose client goes away stops being held", async () => {
	let gate = requests(5_000);
	gate.hold();
	let controller = new AbortController();
	let held = gate.handle(request("/api/session", "GET", controller.signal), OK);
	controller.abort();
	let response = await Promise.race([held, Bun.sleep(500).then(() => "still held" as const)]);
	expect(response).not.toBe("still held");
	expect(gate.release()).toMatchObject({ held: 1, expired: 0 });
});

test("a request upgrade is held the same way, and goes on to upgrade once released", async () => {
	let gate = requests();
	gate.hold();
	let upgraded = false;
	let held = gate.handle(request("/ws"), () => {
		upgraded = true;
		return undefined;
	});
	await Bun.sleep(20);
	expect(upgraded).toBe(false);
	gate.release();
	expect(await held).toBeUndefined();
	expect(upgraded).toBe(true);
});

test("once closing, every answer asks the client to close its connection", async () => {
	let gate = requests();
	expect((await gate.handle(request("/a"), OK))!.headers.get("connection")).toBeNull();
	gate.close();
	expect((await gate.handle(request("/a"), OK))!.headers.get("connection")).toBe("close");
	expect(
		(await gate.handle(request("/b"), () => new Response(null, { status: 204 })))!.headers.get(
			"connection",
		),
	)
		.toBe("close");
	// An answer whose headers cannot be changed is copied rather than left without the header.
	let immutable = Response.error();
	let copied = (await gate.handle(request("/c"), () => immutable))!;
	expect(copied.headers.get("connection")).toBe("close");
	expect(await gate.handle(request("/ws"), () => undefined)).toBeUndefined();
});

test("it waits for requests running now, and names those still running when the bound passes", async () => {
	let gate = requests();
	let quick = Promise.withResolvers<Response>();
	let slow = Promise.withResolvers<Response>();
	let first = gate.handle(request("/quick"), () => quick.promise);
	void gate.handle(request("/poll", "POST"), () => slow.promise);
	expect(gate.running).toBe(2);
	setTimeout(() => quick.resolve(new Response("done")), 20);
	expect(await gate.finish(60)).toEqual(["POST /poll"]);
	await first;
	slow.resolve(new Response("late"));
	await Bun.sleep(5);
	expect(await gate.finish(60)).toEqual([]);
});

test("it finishes as soon as the last request does, not at the bound", async () => {
	let gate = requests();
	let work = Promise.withResolvers<Response>();
	void gate.handle(request("/work"), () => work.promise);
	setTimeout(() => work.resolve(new Response("done")), 20);
	let started = performance.now();
	expect(await gate.finish(5_000)).toEqual([]);
	expect(performance.now() - started).toBeLessThan(500);
});

test("a request still running at the bound is abandoned: its answer is never sent, its signal aborts, and it no longer counts as running", async () => {
	let gate = requests();
	let work = Promise.withResolvers<Response>();
	let signal: AbortSignal | undefined;
	let answer = gate.handle(request("/poll", "POST"), abandoned => {
		signal = abandoned;
		return work.promise;
	});
	expect(await gate.finish(20)).toEqual(["POST /poll"]);
	expect(signal?.aborted).toBe(true);
	let sent = await answer;
	// What Bun sends for it is nothing: its body fails before a byte is written.
	await expect(sent!.text()).rejects.toBeUndefined();
	expect(gate.running).toBe(0);
	let cancelled = false;
	work.resolve(
		new Response(
			new ReadableStream({
				cancel() {
					cancelled = true;
				},
			}),
		),
	);
	await Bun.sleep(10);
	expect(cancelled).toBe(true);
});

test("once the requests were finished, a request that arrives is not answered or run", async () => {
	let gate = requests();
	expect(await gate.finish(20)).toEqual([]);
	let ran = false;
	let late = await gate.handle(request("/api/session"), () => {
		ran = true;
		return new Response("late");
	});
	await expect(late!.text()).rejects.toBeUndefined();
	expect(ran).toBe(false);
});

test("a request that finishes inside the bound is answered, not cut short", async () => {
	let gate = requests();
	let done = gate.handle(request("/quick"), () => new Response("done"));
	expect(await gate.finish(500)).toEqual([]);
	expect(await (await done)!.text()).toBe("done");
});

test("caps concurrently held standby requests with 503 and frees slots on cancel, expiry, or release", async () => {
	let gate = new Requests({
		holdMs: 60,
		maxHeld: 2,
		exempt: (_req, url) => url.pathname === "/api/health/handover",
	});
	gate.hold();
	// Health endpoint stays exempt even at capacity.
	expect(await (await gate.handle(request("/api/health/handover"), OK))!.text()).toBe("ok");

	let ran: string[] = [];
	let abort1 = new AbortController();
	let first = gate.handle(request("/ws/handover?n=1", "GET", abort1.signal), () => {
		ran.push("1");
		return new Response("ok-1");
	});
	let second = gate.handle(request("/ws/handover?n=2"), () => {
		ran.push("2");
		return new Response("ok-2");
	});
	await Bun.sleep(5);
	expect(gate.heldCount).toBe(2);

	// At capacity, the 3rd request receives 503 immediately and never runs.
	let overflow = (await gate.handle(request("/ws/handover?n=3"), () => {
		ran.push("3");
		return new Response("ok-3");
	}))!;
	expect([overflow.status, overflow.headers.get("retry-after")]).toEqual([503, "1"]);
	expect(ran).toEqual([]);

	// Cancelling the 1st request immediately frees its slot; it never runs later even on release.
	abort1.abort();
	let cancelled = (await first)!;
	expect(cancelled.status).toBe(503);
	expect(gate.heldCount).toBe(1);

	// A 4th request can now take the freed slot while 2nd expires after holdMs and frees its slot too.
	let fourth = gate.handle(request("/ws/handover?n=4"), () => {
		ran.push("4");
		return new Response("ok-4");
	});
	await Bun.sleep(5);
	expect(gate.heldCount).toBe(2);
	let expired = (await second)!;
	expect(expired.status).toBe(503);
	expect(gate.heldCount).toBe(1);

	let stats = gate.release();
	expect(await (await fourth)!.text()).toBe("ok-4");
	expect(gate.heldCount).toBe(0);
	expect(ran).toEqual(["4"]);
	expect(stats).toMatchObject({ held: 3, expired: 1, rejectedAtCap: 1 });
});

test("finish() while still holding wakes parked standby requests immediately with 503 and never runs them", async () => {
	let gate = new Requests({ holdMs: 20_000, maxHeld: 16, exempt: () => false });
	gate.hold();
	let ran = false;
	let parked = gate.handle(request("/ws/handover"), () => {
		ran = true;
		return new Response("late");
	});
	await Bun.sleep(10);
	expect(gate.heldCount).toBe(1);
	let started = performance.now();
	expect(await gate.finish(0)).toEqual([]);
	let response = (await parked)!;
	expect(response.status).toBe(503);
	expect(performance.now() - started).toBeLessThan(200);
	expect(gate.heldCount).toBe(0);
	expect(ran).toBe(false);
});

test("repeated cancelled and expired standby holds drop their waiters immediately with zero retained bookkeeping", async () => {
	let gate = new Requests({ holdMs: 10, maxHeld: 2, exempt: () => false });
	gate.hold();
	for (let i = 0; i < 50; i++) {
		let controller = new AbortController();
		let pending = gate.handle(request(`/ws/handover?i=${i}`, "GET", controller.signal), OK);
		controller.abort();
		expect((await pending)!.status).toBe(503);
		expect(gate.heldCount).toBe(0);
	}
	let expiring = await Promise.all([
		gate.handle(request("/ws/handover?e=1"), OK),
		gate.handle(request("/ws/handover?e=2"), OK),
	]);
	expect(expiring.map(r => r!.status)).toEqual([503, 503]);
	expect(gate.heldCount).toBe(0);
	expect(gate.release()).toMatchObject({ held: 52, expired: 2, rejectedAtCap: 0 });
});

test("release() or finish() landing during an async exempt check never strands a request in standby waiters", async () => {
	// Case 1: release() fires while exempt() is still pending -> request proceeds immediately.
	let exempt1Started = Promise.withResolvers<void>();
	let resolveExempt1 = Promise.withResolvers<boolean>();
	let gate1 = new Requests({
		holdMs: 20_000,
		maxHeld: 4,
		exempt: async () => {
			exempt1Started.resolve();
			return resolveExempt1.promise;
		},
	});
	gate1.hold();
	let ran1 = false;
	let req1 = gate1.handle(request("/ws/handover"), () => {
		ran1 = true;
		return new Response("served");
	});
	await exempt1Started.promise;
	gate1.release();
	resolveExempt1.resolve(false);
	let res1 = (await req1)!;
	expect([res1.status, await res1.text()]).toEqual([200, "served"]);
	expect(ran1).toBe(true);
	expect(gate1.heldCount).toBe(0);

	// Case 2: finish() seals while exempt() is still pending -> request is closed without running.
	let exempt2Started = Promise.withResolvers<void>();
	let resolveExempt2 = Promise.withResolvers<boolean>();
	let gate2 = new Requests({
		holdMs: 20_000,
		maxHeld: 4,
		exempt: async () => {
			exempt2Started.resolve();
			return resolveExempt2.promise;
		},
	});
	gate2.hold();
	let ran2 = false;
	let req2 = gate2.handle(request("/ws/handover"), () => {
		ran2 = true;
		return new Response("late");
	});
	await exempt2Started.promise;
	await gate2.finish(0);
	resolveExempt2.resolve(false);
	let res2 = (await req2)!;
	await expect(res2.text()).rejects.toBeUndefined();
	expect(ran2).toBe(false);
	expect(gate2.heldCount).toBe(0);

	// Case 3: client aborts while exempt() is pending and release() lands -> still refuses 503 without running.
	let exempt3Started = Promise.withResolvers<void>();
	let resolveExempt3 = Promise.withResolvers<boolean>();
	let gate3 = new Requests({
		holdMs: 20_000,
		maxHeld: 4,
		exempt: async () => {
			exempt3Started.resolve();
			return resolveExempt3.promise;
		},
	});
	gate3.hold();
	let abort3 = new AbortController();
	let ran3 = false;
	let req3 = gate3.handle(request("/ws/handover", "GET", abort3.signal), () => {
		ran3 = true;
		return new Response("late");
	});
	await exempt3Started.promise;
	abort3.abort();
	gate3.release();
	resolveExempt3.resolve(false);
	let res3 = (await req3)!;
	expect(res3.status).toBe(503);
	expect(ran3).toBe(false);
});

test("pacingWindowMs and fullJitterDelayMs bound the release window and clamp RNG samples", () => {
	expect(pacingWindowMs(0, 240, 500)).toBe(0);
	expect(pacingWindowMs(1, 240, 500)).toBe(0);
	expect(pacingWindowMs(84, 240, 500)).toBe(350);
	expect(pacingWindowMs(500, 240, 500)).toBe(500);
	expect(pacingWindowMs(84, 0, 500)).toBe(0);
	expect(pacingWindowMs(84, 240, 0)).toBe(0);

	expect(fullJitterDelayMs(0, 0.5)).toBe(0);
	expect(fullJitterDelayMs(350, 0)).toBe(0);
	expect(fullJitterDelayMs(350, 0.5)).toBe(175);
	expect(fullJitterDelayMs(350, 0.999999)).toBe(349);
	expect(fullJitterDelayMs(350, 1)).toBe(349);
	expect(fullJitterDelayMs(350, 5)).toBe(349);
	expect(fullJitterDelayMs(350, -1)).toBe(0);
	expect(fullJitterDelayMs(350, Number.NaN)).toBe(0);
});

test("paced release wakes non-matching requests at once and spreads matching requests with full jitter", async () => {
	let samples = [0, 0.5, 0.99];
	let idx = 0;
	let gate = new Requests({
		holdMs: 5_000,
		maxHeld: 16,
		exempt: () => false,
		releasePace: {
			match: (_req, url) => url.pathname === "/ws/handover",
			ratePerSecond: 15, // 3 requests => 200 ms window
			maxWindowMs: 200,
			random: () => samples[idx++] ?? 0,
		},
	});
	gate.hold();
	let order: string[] = [];
	let startedAt = new Map<string, number>();
	let tRelease = 0;

	let api = gate.handle(request("/api/session"), () => {
		order.push("api");
		startedAt.set("api", performance.now() - tRelease);
		return new Response("api-ok");
	});
	let ws1 = gate.handle(request("/ws/handover?n=1"), () => {
		order.push("ws1");
		startedAt.set("ws1", performance.now() - tRelease);
		return new Response("ws1-ok");
	});
	let ws2 = gate.handle(request("/ws/handover?n=2"), () => {
		order.push("ws2");
		startedAt.set("ws2", performance.now() - tRelease);
		return new Response("ws2-ok");
	});
	let ws3 = gate.handle(request("/ws/handover?n=3"), () => {
		order.push("ws3");
		startedAt.set("ws3", performance.now() - tRelease);
		return new Response("ws3-ok");
	});
	await Bun.sleep(10);
	expect(gate.heldCount).toBe(4);

	tRelease = performance.now();
	gate.release();
	let responses = await Promise.all([api, ws1, ws2, ws3]);
	expect(responses.map(r => r!.status)).toEqual([200, 200, 200, 200]);
	// Non-matching /api/session and sample=0 ws1 wake immediately; ws2 (~100 ms) and ws3 (~198 ms) follow.
	expect(order.indexOf("api")).toBeLessThan(order.indexOf("ws2"));
	expect(order.indexOf("ws1")).toBeLessThan(order.indexOf("ws2"));
	expect(order.indexOf("ws2")).toBeLessThan(order.indexOf("ws3"));
	expect(startedAt.get("api")!).toBeLessThan(60);
	expect(startedAt.get("ws2")!).toBeGreaterThanOrEqual(70);
	expect(startedAt.get("ws3")!).toBeGreaterThanOrEqual(150);
});

test("aborting a request mid-pacing-window returns 503 immediately and never runs its handler", async () => {
	let gate = new Requests({
		holdMs: 5_000,
		maxHeld: 16,
		exempt: () => false,
		releasePace: {
			match: (_req, url) => url.pathname === "/ws/handover",
			ratePerSecond: 10, // 2 requests => 200 ms window
			maxWindowMs: 250,
			random: () => 0.9, // ~180 ms delay
		},
	});
	gate.hold();
	let abort1 = new AbortController();
	let ran: string[] = [];
	let first = gate.handle(request("/ws/handover?n=1", "GET", abort1.signal), () => {
		ran.push("1");
		return new Response("1");
	});
	let second = gate.handle(request("/ws/handover?n=2"), () => {
		ran.push("2");
		return new Response("2");
	});
	await Bun.sleep(10);
	gate.release();
	await Bun.sleep(15);
	let abortedAt = performance.now();
	abort1.abort();
	let res1 = (await first)!;
	expect(res1.status).toBe(503);
	expect(performance.now() - abortedAt).toBeLessThan(80);
	let res2 = (await second)!;
	expect(res2.status).toBe(200);
	expect(ran).toEqual(["2"]);
});

test("finish() mid-pacing-window cancels pacing waiters before draining running requests so none start", async () => {
	let gate = new Requests({
		holdMs: 5_000,
		maxHeld: 16,
		exempt: () => false,
		releasePace: {
			match: (_req, url) => url.pathname === "/ws/handover",
			ratePerSecond: 10, // 3 requests => 300 ms window
			maxWindowMs: 300,
			random: () => 0.15, // ~45 ms delay — would fire during finish(200) if not cancelled first!
		},
	});
	gate.hold();
	let inflight = Promise.withResolvers<Response>();
	let apiStarted = Promise.withResolvers<void>();
	let api = gate.handle(request("/api/session"), () => {
		apiStarted.resolve();
		return inflight.promise;
	});
	let ranPaced: string[] = [];
	let paced = [1, 2, 3].map(n =>
		gate.handle(request(`/ws/handover?n=${n}`), () => {
			ranPaced.push(String(n));
			return new Response("should-not-run");
		})
	);
	await Bun.sleep(10);
	gate.release();
	await apiStarted.promise;
	// Call finish() while /api/session is still running and the 3 paced requests have ~45 ms timers armed.
	let finishing = gate.finish(250);
	// Resolve /api/session after 90 ms — past the 45 ms pacing delay!
	setTimeout(() => inflight.resolve(new Response("api-done")), 90);
	expect(await finishing).toEqual([]);
	expect(await (await api)!.text()).toBe("api-done");
	let pacedResponses = await Promise.all(paced);
	expect(pacedResponses.map(r => r!.status)).toEqual([503, 503, 503]);
	expect(ranPaced).toEqual([]);
});

test("close() mid-pacing-window flushes pacing waiters immediately so a draining slot rejects without waiting", async () => {
	let gate = new Requests({
		holdMs: 5_000,
		maxHeld: 16,
		exempt: () => false,
		releasePace: {
			match: (_req, url) => url.pathname === "/ws/handover",
			ratePerSecond: 4, // 2 requests => 500 ms window
			maxWindowMs: 500,
			random: () => 0.9, // ~450 ms delay
		},
	});
	gate.hold();
	let ran = 0;
	let p1 = gate.handle(request("/ws/handover?n=1"), () => {
		ran++;
		return new Response("draining", { status: 503 });
	});
	let p2 = gate.handle(request("/ws/handover?n=2"), () => {
		ran++;
		return new Response("draining", { status: 503 });
	});
	await Bun.sleep(10);
	gate.release();
	await Bun.sleep(15);
	let closedAt = performance.now();
	gate.close();
	let [r1, r2] = await Promise.all([p1, p2]);
	expect([r1!.status, r2!.status]).toEqual([503, 503]);
	expect(ran).toBe(2);
	expect(performance.now() - closedAt).toBeLessThan(100);
});

test("release() clears the standby hold timer so a paced waiter does not spuriously expire while pacing", async () => {
	let gate = new Requests({
		holdMs: 35,
		maxHeld: 16,
		exempt: () => false,
		releasePace: {
			match: (_req, url) => url.pathname === "/ws/handover",
			ratePerSecond: 20, // 2 requests => 100 ms window
			maxWindowMs: 100,
			random: () => 0.7, // ~70 ms delay > holdMs 35 ms
		},
	});
	gate.hold();
	let p1 = gate.handle(request("/ws/handover?n=1"), () => new Response("ok-1"));
	let p2 = gate.handle(request("/ws/handover?n=2"), () => new Response("ok-2"));
	await Bun.sleep(15);
	gate.release();
	let [r1, r2] = await Promise.all([p1, p2]);
	expect([r1!.status, r2!.status]).toEqual([200, 200]);
});

test("a builder's report, an MCP call and an AI proxy request stop when the cut abandons them, and keep when they arrived", async () => {
	let server = { timeout() {} };
	for (
		let path of ["/api/connector/base-build/result", "/mcp", `${AI_PROXY_PATH}/openai/v1/responses`]
	) {
		let original = request(path, "POST");
		applyRequestTimeout(original, server);
		let arrived = arrivedAt(original);
		await Bun.sleep(20);
		let cut = new AbortController();
		let routed = routedRequest(original, path, cut.signal);
		expect(routed, path).not.toBe(original);
		expect(routed.signal.aborted, path).toBe(false);
		cut.abort();
		expect(routed.signal.aborted, path).toBe(true);
		if (path === "/api/connector/base-build/result") expect(arrivedAt(routed)).toBe(arrived);
	}
	// Any other request is its route's as it came.
	let other = request("/api/session");
	expect(routedRequest(other, "/api/session", new AbortController().signal)).toBe(other);
});
