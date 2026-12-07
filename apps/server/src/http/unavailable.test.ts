import { describe, expect, it } from "bun:test";

import { StorageError, StorageUnreachable } from "../storage/errors";
import { orUnavailable, retryLater, storageUnavailable } from "./unavailable";

function request(path: string): Request {
	return new Request(`https://chopin.test${path}`);
}

const unreachable = () =>
	new StorageUnreachable("cannot reach storage", "connection refused", new Error("ECONNREFUSED"));

describe("a request storage couldn't serve", () => {
	it("answers 503 with Retry-After: JSON under /api/, words elsewhere", async () => {
		let api = (await orUnavailable(request("/api/channels/x"), () => {
			throw unreachable();
		}))!;
		expect([api.status, api.headers.get("retry-after"), api.headers.get("content-type")]).toEqual([
			503,
			"5",
			"application/json",
		]);
		expect(await api.json()).toEqual({ error: "storage is unavailable" });

		let page = (await orUnavailable(request("/documents/x"), async () => {
			throw new StorageError("unavailable", "storage is unavailable");
		}))!;
		expect([page.status, page.headers.get("retry-after"), page.headers.get("cache-control")])
			.toEqual([
				503,
				"5",
				"no-store",
			]);
		expect(await page.text()).toBe(
			"Chopin can't reach its database right now. Try again in a few seconds.\n",
		);
	});

	it("says when to ask again in every 503, its own and a proxied one's", async () => {
		let bare =
			(await orUnavailable(request("/api/x"), () => new Response("busy", { status: 503 })))!;
		expect([bare.status, bare.headers.get("retry-after"), await bare.text()]).toEqual([
			503,
			"5",
			"busy",
		]);
		let told = (await orUnavailable(
			request("/api/x"),
			() => new Response("busy", { status: 503, headers: { "retry-after": "1" } }),
		))!;
		expect(told.headers.get("retry-after")).toBe("1");
		// A fetched answer's headers can't be changed.
		let upstream = Bun.serve({
			port: 0,
			fetch: () => new Response("upstream busy", { status: 503 }),
		});
		try {
			let proxied = (await orUnavailable(request("/api/x"), () =>
				fetch(`http://127.0.0.1:${upstream.port}/`)))!;
			expect([proxied.status, proxied.headers.get("retry-after"), await proxied.text()]).toEqual([
				503,
				"5",
				"upstream busy",
			]);
		} finally {
			upstream.stop(true);
		}
	});

	it("leaves every other failure, and every answer, as it was", async () => {
		let answer = new Response("ok");
		expect(await orUnavailable(request("/api/x"), () => answer)).toBe(answer);
		expect(await orUnavailable(request("/api/x"), () => undefined)).toBeUndefined();
		for (
			let failure of [
				new StorageError("conflict", "taken"),
				new StorageError("missing", "gone"),
				new Error("bug"),
			]
		) {
			expect(orUnavailable(request("/api/x"), () => {
				throw failure;
			})).rejects.toBe(failure);
		}
		expect([storageUnavailable(unreachable()), storageUnavailable(new Error("x"))]).toEqual([
			true,
			false,
		]);
		expect(retryLater(new Response(null, { status: 503 })).headers.get("retry-after")).toBe("5");
	});
});
