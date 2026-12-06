import { afterEach, describe, expect, it, jest } from "bun:test";

import * as Api from "./api";
import { archiveChannel, channels, deleteChannel, restoreChannel } from "./api";
import {
	cancelResearchRequest,
	createResearchRequest,
	researchRequest,
	retryResearchRequest,
} from "./research-requests";

let originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
	jest.useRealTimers();
});

describe("signing out", () => {
	/** `fetch` as the server answers each sign-out, at the (fake) time it is asked. */
	function answering(answer: (asked: number) => Response, path = "/auth/logout") {
		let times: number[] = [];
		globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
			expect([String(input), init?.method]).toEqual([path, "POST"]);
			times.push(Date.now());
			return answer(times.length);
		}, { preconnect: originalFetch.preconnect }) as typeof fetch;
		return times;
	}
	let unavailable = (retryAfter?: string) =>
		new Response(null, {
			status: 503,
			...retryAfter === undefined ? {} : { headers: { "retry-after": retryAfter } },
		});
	/** Runs `work` to its end, the fake clock moving 50 ms at a time while it waits. */
	async function settle<T>(work: Promise<T>): Promise<T> {
		let done = false;
		work.then(() => (done = true), () => (done = true));
		for (let waited = 0; !done && waited < 600_000; waited += 50) {
			for (let flush = 0; flush < 20; flush++) await Promise.resolve();
			jest.advanceTimersByTime(50);
		}
		return work;
	}

	it("asks again, as told, while the server can't make the sign-out last yet, and is done only once it did", async () => {
		jest.useFakeTimers();
		let times = answering(asked =>
			asked < 3 ? unavailable("1") : new Response(null, { status: 204 })
		);
		await settle(Api.logout());
		expect(times.map(at => at - times[0]!)).toEqual([0, 1_000, 2_000]);
	});

	it("keeps asking for 30 seconds, as long as a writer's takeover can take, its last try at the end of them; another refusal is asked once", async () => {
		jest.useFakeTimers();
		let times = answering(() => unavailable("8"));
		await expect(settle(Api.logout())).rejects.toMatchObject({ status: 503 });
		// The last wait is cut to what is left, so the last try comes at 30 seconds, not 24.
		expect(times.map(at => at - times[0]!)).toEqual([0, 8_000, 16_000, 24_000, 30_000]);

		let refused = answering(() => new Response(null, { status: 403 }));
		await expect(settle(Api.logout())).rejects.toMatchObject({ status: 403 });
		expect(refused).toHaveLength(1);
	});

	it("asks once a second, as Chopin's own Retry-After says, through the whole 30 seconds of a takeover", async () => {
		jest.useFakeTimers();
		// The next writer signs out 25 seconds in: the 26th try.
		let times = answering(asked =>
			asked < 26 ? unavailable("1") : new Response(null, { status: 204 })
		);
		await settle(Api.logout());
		expect(times).toHaveLength(26);
		expect(times.at(-1)! - times[0]!).toBe(25_000);

		// No writer ever does: it asks every second to the end of the window.
		let refused = answering(() => unavailable("1"));
		await expect(settle(Api.logout())).rejects.toMatchObject({ status: 503 });
		expect(refused).toHaveLength(31);
		expect(refused.at(-1)! - refused[0]!).toBe(30_000);
	});

	it("never asks again sooner than a quarter second, nor more than 40 times, whatever the server names", async () => {
		jest.useFakeTimers();
		let times = answering(() => unavailable("0"));
		await expect(settle(Api.logout())).rejects.toMatchObject({ status: 503 });
		expect(times).toHaveLength(40);
		let gaps = times.slice(1).map((at, index) => at - times[index]!);
		expect(Math.min(...gaps)).toBeGreaterThanOrEqual(250);
	});

	it("signs out everywhere, asking again as told and saying each wait, and is done only once a server did", async () => {
		jest.useFakeTimers();
		let waits: number[] = [];
		let times = answering(
			asked => asked < 3 ? unavailable("1") : new Response(null, { status: 204 }),
			"/auth/logout?everywhere=1",
		);
		await expect(settle(Api.logout({ everywhere: true, onWait: wait => waits.push(wait) })))
			.resolves.toBe("signed-out");
		expect(times.map(at => at - times[0]!)).toEqual([0, 1_000, 2_000]);
		expect(waits).toEqual([1_000, 1_000]);
	});

	it("names who confirmed signing out everywhere, so a browser signed in to another account by then signs nobody out", async () => {
		jest.useFakeTimers();
		let times = answering(
			() => new Response(null, { status: 409 }),
			"/auth/logout?everywhere=1&as=U%20ana",
		);
		await expect(settle(Api.logout({ everywhere: true, as: "U ana" }))).rejects.toMatchObject({
			status: 409,
		});
		expect(times).toHaveLength(1);
	});

	it("refuses to sign out everywhere from a browser whose sign-in already ended, since it can't say whose", async () => {
		jest.useFakeTimers();
		let times = answering(
			() => new Response(null, { status: 401 }),
			"/auth/logout?everywhere=1",
		);
		await expect(settle(Api.logout({ everywhere: true }))).rejects.toMatchObject({ status: 401 });
		expect(times).toHaveLength(1);
	});

	it("can't confirm signing out everywhere when an earlier try may have ended this sign-in with the rest", async () => {
		jest.useFakeTimers();
		// The first try's write landed, and a later step of it couldn't: the next finds no sign-in.
		answering(
			asked => asked === 1 ? unavailable("1") : new Response(null, { status: 401 }),
			"/auth/logout?everywhere=1",
		);
		await expect(settle(Api.logout({ everywhere: true }))).resolves.toBe("unconfirmed");
		// A try the person made before, which got no answer, may have done it too.
		answering(() => new Response(null, { status: 401 }), "/auth/logout?everywhere=1");
		await expect(settle(Api.logout({ everywhere: true, retried: true }))).resolves.toBe(
			"unconfirmed",
		);
		// Only the server's own answer that it signed out (204) is done: another success isn't.
		answering(() => new Response("{}", { status: 200 }), "/auth/logout?everywhere=1");
		await expect(settle(Api.logout({ everywhere: true }))).rejects.toMatchObject({ status: 200 });
		// Signing out of this browser alone is never unconfirmed: a 401 there is a failure.
		answering(asked => asked === 1 ? unavailable("1") : new Response(null, { status: 401 }));
		await expect(settle(Api.logout())).rejects.toMatchObject({ status: 401 });
	});

	it("asks no more once it wakes past its 30 seconds, as a computer that slept does", async () => {
		jest.useFakeTimers();
		let times = answering(() => unavailable("1"));
		let signingOut = Api.logout();
		for (let flush = 0; flush < 20; flush++) await Promise.resolve();
		expect(times).toHaveLength(1);
		// The computer sleeps a minute during the wait.
		jest.setSystemTime(Date.now() + 60_000);
		await expect(settle(signingOut)).rejects.toMatchObject({ status: 503 });
		expect(times).toHaveLength(1);
	});
});

describe("document lifecycle API", () => {
	it("omits the removed standalone research workspace contracts", () => {
		for (
			let name of [
				"repositoryResearchWorkspaces",
				"researchWorkspace",
				"confirmResearchWorkspace",
				"appendResearchWorkspaceTurn",
				"cancelResearchWorkspaceTurn",
				"createResearchWorkspace",
				"channelResearchWorkspaces",
			]
		) {
			expect(name in Api).toBe(false);
		}
	});

	it("binds catalogue mode and uses the archive, restore, and delete contracts", async () => {
		let requests: Array<{ method: string; path: string }> = [];
		globalThis.fetch = Object.assign(
			async (input: string | URL | Request, init?: RequestInit) => {
				requests.push({ method: init?.method ?? "GET", path: String(input) });
				return init?.method === "DELETE"
					? new Response(null, { status: 204 })
					: Response.json({});
			},
			{ preconnect: originalFetch.preconnect },
		) as typeof fetch;

		await channels("octo org", "score/card", {
			cursor: "cursor:1",
			includeArchived: true,
			query: "release plan",
		});
		await channels("octo-org", "score", { includeArchived: false });
		await archiveChannel("channel/one");
		await restoreChannel("channel/one");
		await deleteChannel("channel/one");
		await createResearchRequest("channel/one", "Inline request", "request/one");
		await researchRequest("channel/one", "request/one");
		await cancelResearchRequest("channel/one", "request/one");
		await retryResearchRequest("channel/one", "request/one");

		expect(requests).toEqual([{
			method: "GET",
			path:
				"/api/repositories/octo%20org/score%2Fcard/channels?cursor=cursor%3A1&query=release+plan&includeArchived=true",
		}, {
			method: "GET",
			path: "/api/repositories/octo-org/score/channels",
		}, {
			method: "POST",
			path: "/api/channels/channel%2Fone/archive",
		}, {
			method: "POST",
			path: "/api/channels/channel%2Fone/restore",
		}, {
			method: "DELETE",
			path: "/api/channels/channel%2Fone",
		}, {
			method: "POST",
			path: "/api/channels/channel%2Fone/research-requests",
		}, {
			method: "GET",
			path: "/api/channels/channel%2Fone/research-requests/request%2Fone",
		}, {
			method: "POST",
			path: "/api/channels/channel%2Fone/research-requests/request%2Fone/cancel",
		}, {
			method: "POST",
			path: "/api/channels/channel%2Fone/research-requests/request%2Fone/retry",
		}]);
	});
});

describe("an answer", () => {
	let answering = (body: () => Response) => {
		globalThis.fetch = Object.assign(async () => body(), {
			preconnect: originalFetch.preconnect,
		}) as typeof fetch;
	};
	// What a browser's body read gives when the request is aborted, or the connection drops, after
	// the headers came and before the body did.
	let cut = (error: Error) => () =>
		new Response(
			new ReadableStream({
				start(stream) {
					stream.enqueue(new TextEncoder().encode('{"people":['));
					stream.error(error);
				},
			}),
			{ headers: { "content-type": "application/json" } },
		);

	it("whose body was cut off fails with what cut it, never reads as nothing", async () => {
		for (
			let error of [
				new DOMException("The operation was aborted.", "AbortError"),
				new TypeError("network error"),
			]
		) {
			answering(cut(error));
			let read = Api.response<{ people: unknown[] }>("/api/channels/one/people");
			await expect(read).rejects.toBe(error);
		}
	});

	it("refusing a body that doesn't fit fails with the server's words for it, not its code", async () => {
		let said = 'The request doesn\'t fit this route: `os` takes one of "linux", "windows".';
		answering(() => Response.json({ error: "invalid-request", message: said }, { status: 400 }));
		await expect(Api.createChannel("octo-org", "score", "Mac app")).rejects.toMatchObject({
			status: 400,
			message: said,
		});
		// Any other refusal still fails with its code, which callers tell apart.
		answering(() =>
			Response.json({ error: "operator-required", message: "Sign in as an operator." }, {
				status: 403,
			})
		);
		await expect(Api.response("/api/pool/machines")).rejects.toMatchObject({
			status: 403,
			message: "operator-required",
		});
	});

	it("with no body, as a 204 has, is nothing, and one that isn't JSON fails with its status", async () => {
		answering(() => new Response(null, { status: 204 }));
		expect(await Api.response("/api/channels/one")).toBeUndefined();
		answering(() => new Response("<html>", { status: 502 }));
		let failed = Api.response("/api/channels/one/people");
		await expect(failed).rejects.toBeInstanceOf(Api.ApiError);
		await expect(failed).rejects.toMatchObject({ status: 502, message: "request failed (502)" });
	});
});
