import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { awaitPlannerFence, type PlannerFence } from "./guest-fence";
import { askPlannerFence } from "./machine";
import { ConnectorError } from "./mcp";
import { openEgress, VmRefused } from "./vm-session";

const MACHINE = `chopin_m_${"M".repeat(43)}`;

/** A Chopin whose fence route answers `answer`, recording what it was asked. */
function chopin(answer: () => Response) {
	let asked: Array<{ path: string; auth: string | null; body: unknown }> = [];
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			asked.push({
				path: new URL(request.url).pathname,
				auth: request.headers.get("authorization"),
				body: await request.json(),
			});
			return answer();
		},
	});
	return { url: `http://127.0.0.1:${server.port}`, asked, stop: () => server.stop(true) };
}

test("a Planner's guest asks Chopin whether it may have the network, as its machine, for its document", async () => {
	let open = chopin(() => Response.json({ open: true }));
	try {
		expect(await askPlannerFence(open.url, MACHINE, "D_1", new AbortController().signal)).toEqual({
			open: true,
		});
		expect(open.asked).toEqual([{
			path: "/api/connector/planner/fence",
			auth: `Bearer ${MACHINE}`,
			body: { document: "D_1" },
		}]);
	} finally {
		open.stop();
	}
	// Not yet: what it waits on, as a plain code, and when to ask again.
	let waiting = chopin(() =>
		Response.json({
			open: false,
			waiting: "earlier-runner-tokens",
			runner: "m-earlier",
			retryAfterMs: 5_000,
		})
	);
	try {
		expect(await askPlannerFence(waiting.url, MACHINE, "D_1", new AbortController().signal))
			.toEqual({ open: false, waiting: "earlier-runner-tokens", retryAfterMs: 5_000 });
	} finally {
		waiting.stop();
	}
	// Anything else is no answer: the guest stays fenced.
	for (
		let body of [
			{},
			{ open: "yes" },
			{ open: false },
			{ open: false, waiting: "x", retryAfterMs: -1 },
			{ open: false, waiting: "x", retryAfterMs: 1.5 },
			{ open: false, waiting: 7, retryAfterMs: 1_000 },
			// An open that also says it waits, or says anything more, isn't Chopin's open.
			{ open: true, waiting: "earlier-runner-live", retryAfterMs: 1_000 },
			{ open: true, granted: "all" },
			{ open: false, waiting: "x", retryAfterMs: 1_000, open2: true },
			{ open: false, waiting: "x", retryAfterMs: 1_000, runner: 7 },
		]
	) {
		let odd = chopin(() => Response.json(body));
		try {
			let error = await askPlannerFence(odd.url, MACHINE, "D_1", new AbortController().signal)
				.catch(error => error);
			expect((error as ConnectorError).code, JSON.stringify(body)).toBe("planner-fence-invalid");
		} finally {
			odd.stop();
		}
	}
	// Another address answering for Chopin authorizes nothing, and isn't asked.
	let elsewhere = chopin(() => Response.json({ open: true }));
	let redirecting = chopin(() =>
		new Response(null, {
			status: 307,
			headers: { location: `${elsewhere.url}/api/connector/planner/fence` },
		})
	);
	try {
		let error = await askPlannerFence(redirecting.url, MACHINE, "D_1", new AbortController().signal)
			.catch(error => error);
		expect((error as ConnectorError).code).toBe("planner-fence-invalid");
		expect(elsewhere.asked).toEqual([]);
	} finally {
		redirecting.stop();
		elsewhere.stop();
	}
	// A refusal (another machine, a lease that's gone) is Chopin's code.
	let refused = chopin(() => Response.json({ error: "not-found" }, { status: 404 }));
	try {
		let error = await askPlannerFence(refused.url, MACHINE, "D_1", new AbortController().signal)
			.catch(error => error);
		expect(error).toBeInstanceOf(ConnectorError);
		expect((error as ConnectorError).code).toBe("not-found");
	} finally {
		refused.stop();
	}
});

/** A clock and a sleep a test moves by hand: each sleep moves the clock by what it waited. */
function clock() {
	let now = 0;
	let slept: number[] = [];
	return {
		now: () => now,
		/** Moves the clock, as an ask that takes this long does. */
		advance: (ms: number) => {
			now += ms;
		},
		slept,
		sleep: async (ms: number, signal: AbortSignal) => {
			signal.throwIfAborted();
			slept.push(ms);
			now += ms;
		},
	};
}

test("a fenced guest waits as Chopin says, within bounds, until it may have the network or its wait ends", async () => {
	// Asked again after each wait Chopin names, but never sooner than 1 s nor later than 60 s.
	let answers: PlannerFence[] = [
		{ open: false, waiting: "earlier-runner-live", retryAfterMs: 10 },
		{ open: false, waiting: "earlier-runner-tokens", retryAfterMs: 600_000 },
		{ open: false, waiting: "earlier-runner-tokens", retryAfterMs: 5_000 },
		{ open: true },
	];
	let time = clock();
	let waits: string[] = [];
	await awaitPlannerFence({
		ask: async () => answers.shift()!,
		until: 300_000,
		signal: new AbortController().signal,
		waiting: code => waits.push(code),
		...time,
	});
	expect(time.slept).toEqual([1_000, 60_000, 5_000]);
	expect(waits).toEqual(["earlier-runner-live", "earlier-runner-tokens", "earlier-runner-tokens"]);
	// Still closed when its wait ends: it isn't asked past it, and the guest never gets the network.
	let closed = clock();
	let asked = 0;
	let error = await awaitPlannerFence({
		ask: async () => {
			asked++;
			return { open: false, waiting: "earlier-runner-live", retryAfterMs: 60_000 };
		},
		until: 150_000,
		signal: new AbortController().signal,
		...closed,
	}).catch(error => error);
	expect((error as ConnectorError).code).toBe("planner-fence-timeout");
	expect(asked).toBe(3);
	expect(closed.slept).toEqual([60_000, 60_000]);
	// A wait the caller gives up on ends at once.
	let stop = new AbortController();
	let given = awaitPlannerFence({
		ask: async () => {
			stop.abort(new Error("Given up."));
			return { open: false, waiting: "earlier-runner-live", retryAfterMs: 1_000 };
		},
		until: 300_000,
		signal: stop.signal,
		...clock(),
	}).catch(error => error);
	expect(((await given) as Error).message).toBe("Given up.");
});

test("an open that comes after its wait ended, or once its caller gave up, opens nothing", async () => {
	// Answered open, but only past the wait's end.
	let late = clock();
	let error = await awaitPlannerFence({
		ask: async () => {
			late.advance(200_000);
			return { open: true };
		},
		until: 150_000,
		signal: new AbortController().signal,
		...late,
	}).catch(error => error);
	expect((error as ConnectorError).code).toBe("planner-fence-timeout");
	// Answered open after its caller gave up.
	let stop = new AbortController();
	let gaveUp = await awaitPlannerFence({
		ask: async () => {
			stop.abort(new Error("Given up."));
			return { open: true };
		},
		until: 150_000,
		signal: stop.signal,
		...clock(),
	}).catch(error => error);
	expect((gaveUp as Error).message).toBe("Given up.");
	// A caller that gives up as it hears what the wait waits on gets its own reason, even where the
	// next ask wouldn't fit in the wait anyway.
	let hearing = new AbortController();
	let heard = await awaitPlannerFence({
		ask: async () => ({ open: false, waiting: "earlier-runner-live", retryAfterMs: 60_000 }),
		until: 30_000,
		signal: hearing.signal,
		waiting: () => hearing.abort(new Error("Given up while waiting.")),
		...clock(),
	}).catch(error => error);
	expect((heard as Error).message).toBe("Given up while waiting.");
	// A wait already over asks nothing.
	let asked = 0;
	let over = clock();
	over.advance(150_000);
	let none = await awaitPlannerFence({
		ask: async () => {
			asked++;
			return { open: true };
		},
		until: 150_000,
		signal: new AbortController().signal,
		...over,
	}).catch(error => error);
	expect((none as ConnectorError).code).toBe("planner-fence-timeout");
	expect(asked).toBe(0);
	// An ask still in flight when the wait ends is ended with it.
	let at = performance.now();
	let ended = await awaitPlannerFence({
		ask: signal =>
			new Promise((_, reject) => {
				signal.addEventListener("abort", () => reject(signal.reason), { once: true });
			}),
		until: performance.now() + 100,
		signal: new AbortController().signal,
	}).catch(error => error);
	expect((ended as ConnectorError).code).toBe("planner-fence-timeout");
	expect(performance.now() - at).toBeLessThan(2_000);
});

test.skipIf(process.platform !== "linux")(
	"a guest machine gets its network only on the helper's answer that it opened it",
	async () => {
		let folder = await mkdtemp(join(tmpdir(), "chopin-egress-"));
		let path = join(folder, "helper.sock");
		let asked: unknown[] = [];
		let answer: unknown;
		let helper = Bun.listen({
			unix: path,
			socket: {
				data(socket, data) {
					asked.push(JSON.parse(data.toString()));
					socket.end(answer === undefined ? "" : `${JSON.stringify(answer)}\n`);
				},
			},
		});
		try {
			answer = { ok: true, op: "open-egress" };
			await openEgress(path, "planner-1", "vm-1", new AbortController().signal);
			expect(asked).toEqual([{ op: "open-egress", imageId: "planner-1", launchId: "vm-1" }]);
			// Its refusal, as a plain code; an answer to anything else, or none: no network.
			for (
				let [given, code] of [
					[{ ok: false, op: "open-egress", code: "not-running" }, "not-running"],
					[{ ok: false, op: "open-egress", code: "other-launch" }, "other-launch"],
					[{ ok: false, op: "open-egress", code: "../x y" }, "unknown"],
					[{ ok: true, op: "stop-vm" }, "malformed"],
					[{ ok: true }, "malformed"],
					[undefined, "helper-unreachable"],
				] as const
			) {
				answer = given;
				let error = await openEgress(path, "planner-1", "vm-1", new AbortController().signal)
					.catch(e => e);
				expect((error as VmRefused).code, JSON.stringify(given)).toBe(code);
				// Unconfirmed, not fenced: nothing runs in it.
				expect((error as VmRefused).message, JSON.stringify(given)).toBe(
					"The pool image helper didn't confirm it opened the guest machine's network, so nothing runs in it.",
				);
			}
			// An image id or launch id that isn't a plain name is never sent.
			asked.length = 0;
			let badImage = await openEgress(path, "../planner", "vm-1", new AbortController().signal)
				.catch(e => e);
			expect((badImage as VmRefused).code).toBe("malformed");
			let badLaunch = await openEgress(path, "planner-1", "../vm", new AbortController().signal)
				.catch(e => e);
			expect((badLaunch as VmRefused).code).toBe("malformed");
			expect(asked).toEqual([]);
		} finally {
			helper.stop(true);
			await rm(folder, { recursive: true, force: true });
		}
	},
);
