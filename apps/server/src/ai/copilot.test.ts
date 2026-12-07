import { afterEach, describe, expect, it } from "bun:test";

import {
	COPILOT_ANSWER_MS,
	COPILOT_RAW_TOKEN_HEADERS,
	copilotModels,
	copilotRefusal,
	copilotTokenCheck,
	CopilotTokenRefused,
	CopilotUnavailable,
	heldCopilotRefusals,
} from "./copilot";

let servers: Array<{ stop: (force: boolean) => void }> = [];
afterEach(() => {
	for (let server of servers) server.stop(true);
	servers = [];
});

type Asked = {
	path: string;
	authorization: string | null;
	integration: string | null;
	version?: string | null;
};

/**
 * A server that answers every request with `status` and `body`: JSON, or a string as the plain
 * text Copilot sends its refusals in.
 */
function serve(status: number, body: unknown, headers: Record<string, string> = {}) {
	let asked: Asked[] = [];
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			asked.push({
				path: new URL(request.url).pathname,
				authorization: request.headers.get("authorization"),
				integration: request.headers.get("copilot-integration-id"),
				...(request.headers.has("x-github-api-version")
					? { version: request.headers.get("x-github-api-version") }
					: {}),
			});
			return typeof body === "string"
				? new Response(body, {
					status,
					headers: { "content-type": "text/plain; charset=utf-8", ...headers },
				})
				: Response.json(body, { status, headers });
		},
	});
	servers.push(server);
	return { url: `http://127.0.0.1:${server.port}`, asked };
}

/** Copilot's model API, whose model list answers whether it takes a GitHub token itself. */
function copilot(status: number, body: unknown = { data: [{ id: "gpt-5" }] }, headers = {}) {
	let { url, asked } = serve(status, body, headers);
	return { copilotApi: url, asked };
}

const NOW = Date.parse("2026-11-19T12:00:00.000Z");

/** Copilot's answer to a GitHub token whose account can't use Copilot, as it says it. */
const NOT_AUTHORIZED = "unauthorized: not authorized to use this Copilot feature\n";

async function failure(answer: Promise<unknown>): Promise<Error> {
	let failed = await answer.then(() => undefined, (err: unknown) => err);
	expect(failed).toBeInstanceOf(Error);
	return failed as Error;
}

describe("Copilot's answer about a GitHub token", () => {
	it("is the GitHub token itself, with the account's model list, from one read of Copilot's list and no question to GitHub", async () => {
		let model = copilot(200);
		expect(
			await copilotTokenCheck({ copilotApi: model.copilotApi, clock: () => NOW })("ghu_person"),
		).toEqual({
			token: "ghu_person",
			expiresAt: NOW + COPILOT_ANSWER_MS,
			raw: true,
			models: { list: { data: [{ id: "gpt-5" }] }, baseUrl: model.copilotApi },
		});
		expect(model.asked).toEqual([{
			path: "/models",
			authorization: "Bearer ghu_person",
			integration: "copilot-developer-cli",
			version: "2026-06-01",
		}]);
		expect(COPILOT_RAW_TOKEN_HEADERS).toEqual({
			"copilot-integration-id": "copilot-developer-cli",
		});
		expect(COPILOT_ANSWER_MS).toBe(30 * 60_000);
	});

	it("keeps no model list that can't be read or carries the token, and the access stands", async () => {
		for (let body of ["not json", { data: [{ id: "gpt-5", name: "for ghu_person" }] }]) {
			let check = copilotTokenCheck({
				copilotApi: copilot(200, body).copilotApi,
				clock: () => NOW,
			});
			expect(await check("ghu_person")).toEqual({
				token: "ghu_person",
				expiresAt: NOW + COPILOT_ANSWER_MS,
				raw: true,
			});
		}
	});

	it("is none only when Copilot says the account can't use Copilot, and can't be told from any other 403", async () => {
		let check = copilotTokenCheck({ copilotApi: copilot(403, NOT_AUTHORIZED).copilotApi });
		expect(await check("ghu_person")).toBeUndefined();
		for (let body of ["<html>Forbidden</html>", { message: "Forbidden" }]) {
			let other = copilotTokenCheck({ copilotApi: copilot(403, body).copilotApi });
			let failed = await failure(other("ghu_person"));
			expect(failed).toBeInstanceOf(CopilotUnavailable);
			expect((failed as CopilotUnavailable).retryAt).toBeUndefined();
		}
	});

	it("is refused when Copilot won't authenticate the token, which says nothing of the account", async () => {
		let check = copilotTokenCheck({
			copilotApi: copilot(401, "unauthorized: token authentication failed").copilotApi,
		});
		let failed = await failure(check("ghp_classic"));
		expect(failed).toBeInstanceOf(CopilotTokenRefused);
		expect(failed.message).toContain("401");
		expect(failed.message).not.toContain("ghp_classic");
	});

	it("can't be told when Copilot fails, can't be reached or refuses for its rate limit, and says when to ask again where Copilot did", async () => {
		let limited = { message: "rate limited" };
		for (
			let [status, headers, retryAt] of [
				[429, { "retry-after": "90" }, NOW + 90_000],
				[403, { "retry-after": "Thu, 19 Nov 2026 12:05:00 GMT" }, NOW + 5 * 60_000],
				[
					403,
					{ "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(NOW / 1000 + 600) },
					NOW + 600_000,
				],
				[429, { "retry-after": String(24 * 60 * 60) }, NOW + 60 * 60_000],
				[429, {}, undefined],
				[503, {}, undefined],
			] as Array<[number, Record<string, string>, number | undefined]>
		) {
			let check = copilotTokenCheck({
				copilotApi: copilot(status, limited, headers).copilotApi,
				clock: () => NOW,
			});
			let failed = await failure(check("ghu_person"));
			expect(failed).toBeInstanceOf(CopilotUnavailable);
			expect((failed as CopilotUnavailable).retryAt).toBe(retryAt);
			expect(failed.message).toContain(String(status));
		}
		let unreachable = await failure(
			copilotTokenCheck({ copilotApi: "http://127.0.0.1:9" })("ghu_person"),
		);
		expect(unreachable).toBeInstanceOf(CopilotUnavailable);
	});

	it("tells a request Copilot refused for the token or the account from one it refused for its rate limit", () => {
		let answer = (status: number, headers: Record<string, string> = {}) =>
			copilotRefusal(new Response(null, { status, headers }));
		expect(answer(401)).toBe(true);
		expect(answer(403)).toBe(true);
		expect(answer(403, { "retry-after": "60" })).toBe(false);
		expect(answer(403, { "x-ratelimit-remaining": "0" })).toBe(false);
		for (let status of [200, 400, 404, 429, 500]) expect(answer(status)).toBe(false);
	});
});

describe("whether Copilot refuses an account, as History asks it", () => {
	it("asks Copilot once for every caller and holds its answer as long as Copilot's answers are relied on", async () => {
		let now = NOW;
		let asked: string[] = [];
		let answers: Record<string, boolean> = { ghu_bo: true, ghu_cy: false };
		let refuses = heldCopilotRefusals(async token => {
			asked.push(token);
			return answers[token] ? { token, expiresAt: now + COPILOT_ANSWER_MS, raw: true } : undefined;
		}, () => now);
		expect(await Promise.all([refuses("ghu_bo"), refuses("ghu_bo"), refuses("ghu_cy")])).toEqual([
			false,
			false,
			true,
		]);
		now += COPILOT_ANSWER_MS - 1;
		expect([await refuses("ghu_bo"), await refuses("ghu_cy")]).toEqual([false, true]);
		expect(asked).toEqual(["ghu_bo", "ghu_cy"]);
		// Once Copilot's answer lapses, it is asked again.
		now += 1;
		answers.ghu_cy = true;
		expect(await refuses("ghu_cy")).toBe(false);
		expect(asked).toEqual(["ghu_bo", "ghu_cy", "ghu_cy"]);
	});

	it("says nothing of an account Copilot couldn't answer for, and asks again next time", async () => {
		let asked = 0;
		let refuses = heldCopilotRefusals(async () => {
			asked++;
			if (asked === 1) throw new CopilotUnavailable("Copilot's model API can't be reached");
			return undefined;
		}, () => NOW);
		expect(await refuses("ghu_bo")).toBe(false);
		expect(await refuses("ghu_bo")).toBe(true);
		expect(asked).toBe(2);
	});

	it("holds an answer for no more than COPILOT_ANSWER_MS when the wall clock is set back an hour, or across a suspend, which only the wall clock counts", async () => {
		for (let how of ["set back", "suspend"] as const) {
			let wall = NOW;
			let steady = 0;
			let asked = 0;
			let refuses = heldCopilotRefusals(
				async () => {
					asked++;
					return undefined;
				},
				() => wall,
				() => steady,
			);
			let pass = (ms: number) => {
				wall += ms;
				if (how === "set back") steady += ms;
			};
			expect(await refuses("ghu_bo")).toBe(true);
			if (how === "set back") wall -= 60 * 60_000;
			pass(COPILOT_ANSWER_MS - 1);
			expect(await refuses("ghu_bo")).toBe(true);
			expect([how, asked]).toEqual([how, 1]);
			pass(1);
			expect(await refuses("ghu_bo")).toBe(true);
			expect([how, asked]).toEqual([how, 2]);
		}
	});
});

describe("an account's Copilot model list", () => {
	it("is read from the account's own Copilot host with the Copilot token, as Atomic reads it", async () => {
		let host = copilot(200, { data: [{ id: "gpt-6" }] });
		let other = copilot(200);
		let read = await copilotModels(
			{ token: "tid=1;exp=2", expiresAt: NOW + 60_000, api: host.copilotApi },
			{ copilotApi: other.copilotApi, clock: () => NOW },
		);
		expect(read).toEqual({ list: { data: [{ id: "gpt-6" }] }, baseUrl: host.copilotApi });
		expect(host.asked).toEqual([{
			path: "/models",
			authorization: "Bearer tid=1;exp=2",
			integration: "vscode-chat",
			version: "2026-06-01",
		}]);
		expect(other.asked).toEqual([]);
	});

	it("is the list a GitHub token's answer kept, asking nothing, else read from Copilot's model API alone", async () => {
		let model = copilot(200, { data: [{ id: "gpt-6" }] });
		let kept = { list: { data: [] }, baseUrl: "https://api.githubcopilot.com" };
		expect(
			await copilotModels(
				{ token: "ghu_person", expiresAt: NOW + 60_000, raw: true, models: kept },
				{ copilotApi: model.copilotApi, clock: () => NOW },
			),
		).toBe(kept);
		expect(model.asked).toEqual([]);
		expect(
			await copilotModels(
				{ token: "ghu_person", expiresAt: NOW + 60_000, raw: true, api: "https://elsewhere.test" },
				{ copilotApi: model.copilotApi, clock: () => NOW },
			),
		).toEqual({ list: { data: [{ id: "gpt-6" }] }, baseUrl: model.copilotApi });
		expect(model.asked).toEqual([{
			path: "/models",
			authorization: "Bearer ghu_person",
			integration: "copilot-developer-cli",
			version: "2026-06-01",
		}]);
	});

	it("is nothing, and sends nothing, once the token has expired, and nothing Copilot refuses or that carries the token", async () => {
		let model = copilot(200);
		let token = { token: "tid=1;exp=2", expiresAt: NOW, api: model.copilotApi };
		expect(await copilotModels(token, { clock: () => NOW })).toBeUndefined();
		expect(model.asked).toEqual([]);
		for (
			let [status, body] of [[401, "unauthorized"], [200, {
				data: [{ id: "tid=1;exp=2" }],
			}]] as Array<
				[number, unknown]
			>
		) {
			let refusing = copilot(status, body);
			expect(
				await copilotModels(
					{ token: "tid=1;exp=2", expiresAt: NOW + 1, api: refusing.copilotApi },
					{ clock: () => NOW },
				),
			).toBeUndefined();
		}
	});
});
