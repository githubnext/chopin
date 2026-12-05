import { afterEach, describe, expect, it, setSystemTime } from "bun:test";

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
});

describe("signing out", () => {
	it("asks again, as told, while the server can't make the sign-out last yet, and is done only once it did", async () => {
		let asked = 0;
		globalThis.fetch = Object.assign(
			async (input: string | URL | Request, init?: RequestInit) => {
				expect([String(input), init?.method]).toEqual(["/auth/logout", "POST"]);
				asked++;
				return asked < 3
					? new Response(null, { status: 503, headers: { "retry-after": "0" } })
					: new Response(null, { status: 204 });
			},
			{ preconnect: originalFetch.preconnect },
		) as typeof fetch;
		await Api.logout();
		expect(asked).toBe(3);
	});

	it("keeps asking for about 30 seconds, as long as a writer's takeover can take, then says it failed; another refusal is asked once", async () => {
		let now = Date.now();
		setSystemTime(new Date(now));
		let asked = 0;
		globalThis.fetch = Object.assign(async () => {
			asked++;
			// Each answer comes 4 seconds after the last: the takeover goes on past 5 tries.
			now += 4_000;
			setSystemTime(new Date(now));
			return asked === 7
				? new Response(null, { status: 204 })
				: new Response(null, { status: 503, headers: { "retry-after": "0" } });
		}, { preconnect: originalFetch.preconnect }) as typeof fetch;
		await Api.logout();
		expect(asked).toBe(7);

		asked = 0;
		globalThis.fetch = Object.assign(async () => {
			asked++;
			now += 4_000;
			setSystemTime(new Date(now));
			return new Response(null, { status: 503, headers: { "retry-after": "0" } });
		}, { preconnect: originalFetch.preconnect }) as typeof fetch;
		await expect(Api.logout()).rejects.toMatchObject({ status: 503 });
		// 32 seconds in, past the window: it stops there.
		expect(asked).toBe(8);

		asked = 0;
		globalThis.fetch = Object.assign(async () => {
			asked++;
			return new Response(null, { status: 403 });
		}, { preconnect: originalFetch.preconnect }) as typeof fetch;
		await expect(Api.logout()).rejects.toMatchObject({ status: 403 });
		expect(asked).toBe(1);
		setSystemTime();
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

	it("with no body, as a 204 has, is nothing, and one that isn't JSON fails with its status", async () => {
		answering(() => new Response(null, { status: 204 }));
		expect(await Api.response("/api/channels/one")).toBeUndefined();
		answering(() => new Response("<html>", { status: 502 }));
		let failed = Api.response("/api/channels/one/people");
		await expect(failed).rejects.toBeInstanceOf(Api.ApiError);
		await expect(failed).rejects.toMatchObject({ status: 502, message: "request failed (502)" });
	});
});
