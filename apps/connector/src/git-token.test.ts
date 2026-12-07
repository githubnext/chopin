import { afterEach, describe, expect, it } from "bun:test";

import { memoryGitToken } from "./git-token";
import { machineGitToken } from "./machine";

const stops: Array<() => void> = [];

afterEach(() => {
	for (let stop of stops.splice(0)) stop();
});

describe("memoryGitToken and machineGitToken", () => {
	it("exchanges a launch credential at /oauth/token for resource=ORIGIN/git with actor_token and renews cleanly", async () => {
		let seen: Array<Record<string, string>> = [];
		let count = 0;
		let server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				let url = new URL(request.url);
				if (url.pathname !== "/oauth/token") return new Response("no", { status: 404 });
				let params = new URLSearchParams(await request.text());
				seen.push(Object.fromEntries(params.entries()));
				count++;
				return Response.json({
					access_token: `chopin_git_tok_${count}`,
					token_type: "Bearer",
					expires_in: 3600,
				});
			},
		});
		stops.push(() => void server.stop(true));
		let origin = `http://127.0.0.1:${server.port}`;

		let direct = await machineGitToken(origin, "chopin_m_1", { run: "chopin_r_1" });
		expect(direct.token).toBe("chopin_git_tok_1");
		expect(seen[0]).toMatchObject({
			grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
			resource: `${origin}/git`,
			subject_token: "chopin_r_1",
			actor_token: "chopin_m_1",
		});

		let held = await memoryGitToken({
			url: origin,
			machine: "chopin_m_1",
			credential: { planner: "chopin_p_1" },
			scheduled: false,
			unauthorizedCooldownMs: 10,
		});
		try {
			expect(held.current()?.token).toBe("chopin_git_tok_2");
			expect(held.secrets()).toEqual(["chopin_git_tok_2"]);
			await held.renew({ planner: "chopin_p_2" });
			expect(held.current()?.token).toBe("chopin_git_tok_3");
			expect(seen.at(-1)?.subject_token).toBe("chopin_p_2");
			expect(held.secrets()).toEqual(["chopin_git_tok_2", "chopin_git_tok_3"]);

			// refreshOnUnauthorized coalesces rapid 401 pings into one renewal.
			await Bun.sleep(20);
			held.refreshOnUnauthorized();
			held.refreshOnUnauthorized();
			for (let i = 0; i < 50 && held.current()?.token === "chopin_git_tok_3"; i++) {
				await Bun.sleep(10);
			}
			expect(held.current()?.token).toBe("chopin_git_tok_4");
			expect(count).toBe(4);
		} finally {
			await held.stop();
		}
		expect(held.current()).toBeUndefined();
	});

	it("fails closed on initial exchange refusal and aborts expired signal when a live launch ends", async () => {
		let fail = true;
		let hits = 0;
		let server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch() {
				hits++;
				if (fail) {
					return Response.json(
						{
							error: "invalid_grant",
							chopin_error: "launch-ended",
							error_description: "That launch ended.",
						},
						{ status: 403 },
					);
				}
				return Response.json({
					access_token: "chopin_git_live",
					token_type: "Bearer",
					expires_in: 3600,
				});
			},
		});
		stops.push(() => void server.stop(true));
		let origin = `http://127.0.0.1:${server.port}`;

		await expect(
			memoryGitToken({
				url: origin,
				machine: "chopin_m_1",
				credential: { run: "chopin_r_dead" },
				scheduled: false,
			}),
		).rejects.toThrow();

		fail = false;
		let held = await memoryGitToken({
			url: origin,
			machine: "chopin_m_1",
			credential: { run: "chopin_r_live" },
			scheduled: false,
			unauthorizedCooldownMs: 0,
		});
		try {
			expect(held.expired.aborted).toBe(false);
			fail = true;
			await held.renew();
			expect(held.expired.aborted).toBe(true);
			expect(held.current()).toBeUndefined();
			// Once Chopin refuses permanently, 401 refreshOnUnauthorized must not trigger another exchange.
			fail = false;
			let hitsAfterRefusal = hits;
			let before = held.secrets().length;
			held.refreshOnUnauthorized();
			await Bun.sleep(25);
			expect(hits).toBe(hitsAfterRefusal);
			expect(held.secrets().length).toBe(before);
			expect(held.current()).toBeUndefined();
		} finally {
			await held.stop();
		}
	});

	it("revokeNow synchronously clears memory, aborts in-flight renewals, and blocks 401 refresh while keeping secrets for redaction", async () => {
		let asks = 0;
		let releaseSecond = Promise.withResolvers<void>();
		let secondAborted = false;
		let held = await memoryGitToken({
			url: "http://127.0.0.1:9",
			machine: "chopin_m_1",
			credential: { planner: "chopin_p_1" },
			scheduled: false,
			unauthorizedCooldownMs: 0,
			exchange: async (_url, _machine, _cred, signal) => {
				asks++;
				if (asks === 1) return { token: "chopin_git_tok_first", expiresAt: Date.now() + 3_600_000 };
				await new Promise<void>((resolve, reject) => {
					signal.addEventListener("abort", () => {
						secondAborted = true;
						reject(new Error("aborted"));
					});
					releaseSecond.promise.then(resolve, reject);
				});
				return { token: "chopin_git_tok_second", expiresAt: Date.now() + 3_600_000 };
			},
		});
		expect(held.current()?.token).toBe("chopin_git_tok_first");
		// Start an in-flight renewal, then call revokeNow() synchronously before it settles.
		let renewing = held.renew({ planner: "chopin_p_2" });
		await Bun.sleep(10);
		expect(asks).toBe(2);
		held.revokeNow();
		expect(held.current()).toBeUndefined();
		expect(secondAborted).toBe(true);
		expect(held.secrets()).toEqual(["chopin_git_tok_first"]);
		// Neither refreshOnUnauthorized() nor renew() may exchange after revokeNow().
		held.refreshOnUnauthorized();
		await held.renew({ planner: "chopin_p_3" });
		await renewing;
		await Bun.sleep(20);
		expect(asks).toBe(2);
		expect(held.current()).toBeUndefined();
		await held.stop();
	});
});
