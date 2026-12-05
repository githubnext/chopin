import { describe, expect, it } from "bun:test";

import {
	AI_LAUNCH_CREDENTIAL_TYPE,
	exchangeAsked,
	MACHINE_TOKEN_TYPE,
	PLANNER_CREDENTIAL_TYPE,
	RUN_CREDENTIAL_TYPE,
	TOKEN_EXCHANGE,
} from "./exchange";

import type { ExchangeAudience } from "./exchange";

const RESOURCES = new Map<string, ExchangeAudience>([
	["https://chopin.test/mcp", "mcp"],
	["https://chopin.test/api/v1/ai", "ai"],
]);
const REQUEST = new Request("https://chopin.test/oauth/token", { method: "POST" });

/** A run credential's exchange for `/mcp`, as a connector sends it, with `changes` made. */
function form(changes: Record<string, string | string[] | undefined> = {}) {
	let fields: Record<string, string | string[] | undefined> = {
		grant_type: TOKEN_EXCHANGE,
		resource: "https://chopin.test/mcp",
		subject_token: "run-credential",
		subject_token_type: RUN_CREDENTIAL_TYPE,
		actor_token: "chopin_m_machine",
		actor_token_type: MACHINE_TOKEN_TYPE,
		...changes,
	};
	let body = new URLSearchParams();
	for (let [name, value] of Object.entries(fields)) {
		for (let one of value === undefined ? [] : [value].flat()) body.append(name, one);
	}
	return body;
}

function refusal(changes: Record<string, string | string[] | undefined>) {
	let asked = exchangeAsked(form(changes), RESOURCES, REQUEST);
	return "refused" in asked ? asked.refused.error : "asked";
}

describe("a token exchange's form", () => {
	it("asks for one resource with the launch's credential, by the machine's own token", () => {
		expect(exchangeAsked(form(), RESOURCES, REQUEST)).toEqual({
			audience: "mcp",
			subject: { run: "run-credential" },
			actorToken: "chopin_m_machine",
			request: REQUEST,
		});
		expect(
			exchangeAsked(
				form({ subject_token: "chopin_p_1", subject_token_type: PLANNER_CREDENTIAL_TYPE }),
				RESOURCES,
				REQUEST,
			),
		).toMatchObject({ audience: "mcp", subject: { planner: "chopin_p_1" } });
		expect(
			exchangeAsked(
				form({
					resource: "https://chopin.test/api/v1/ai",
					subject_token: "chopin_launch_1",
					subject_token_type: AI_LAUNCH_CREDENTIAL_TYPE,
				}),
				RESOURCES,
				REQUEST,
			),
		).toMatchObject({ audience: "ai", subject: { aiLaunch: "chopin_launch_1" } });
		// An access token asked for by name is what it issues anyway; the audience may name the resource.
		expect(
			refusal({
				requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
				audience: "https://chopin.test/mcp",
			}),
		).toBe("asked");
	});

	it("needs the machine's token as its actor", () => {
		expect(refusal({ actor_token: undefined })).toBe("invalid_request");
		expect(refusal({ actor_token_type: undefined })).toBe("invalid_request");
		expect(refusal({ actor_token_type: "urn:ietf:params:oauth:token-type:access_token" }))
			.toBe("invalid_request");
	});

	it("takes each credential only for its own resource, and no other resource at all", () => {
		expect(refusal({ resource: "https://chopin.test/api/v1/ai" })).toBe("invalid_target");
		expect(refusal({ subject_token_type: AI_LAUNCH_CREDENTIAL_TYPE })).toBe("invalid_target");
		expect(refusal({ resource: "https://chopin.test/git" })).toBe("invalid_target");
		expect(refusal({ resource: "https://other.test/mcp" })).toBe("invalid_target");
		expect(refusal({ resource: undefined })).toBe("invalid_request");
		expect(refusal({ audience: "https://chopin.test/api/v1/ai" })).toBe("invalid_target");
		expect(refusal({ subject_token_type: "urn:ietf:params:oauth:token-type:access_token" }))
			.toBe("invalid_request");
		expect(refusal({ subject_token: undefined })).toBe("invalid_request");
	});

	it("refuses a parameter sent twice, so no second value can widen what the first asked", () => {
		expect(refusal({ resource: ["https://chopin.test/mcp", "https://chopin.test/api/v1/ai"] }))
			.toBe("invalid_target");
		for (
			let name of [
				"audience",
				"subject_token",
				"subject_token_type",
				"actor_token",
				"actor_token_type",
				"requested_token_type",
				"scope",
			]
		) {
			expect(refusal({ [name]: ["a", "b"] })).toBe("invalid_request");
		}
	});

	it("issues the launch's own access only: no scope, and only an access token", () => {
		expect(refusal({ scope: "documents:read" })).toBe("invalid_scope");
		expect(refusal({ requested_token_type: "urn:ietf:params:oauth:token-type:jwt" }))
			.toBe("invalid_request");
	});

	it("reads no credential longer than a connector's own route does", () => {
		expect(refusal({ subject_token: "x".repeat(1_025) })).toBe("invalid_request");
		expect(refusal({ actor_token: "x".repeat(1_025) })).toBe("invalid_request");
		expect(refusal({ subject_token: "x".repeat(1_024) })).toBe("asked");
	});
});
