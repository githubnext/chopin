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

	it("says why it refuses in words that name the fix", () => {
		let said = (changes: Record<string, string | string[] | undefined>) => {
			let asked = exchangeAsked(form(changes), RESOURCES, REQUEST);
			return "refused" in asked ? [asked.refused.error, asked.refused.description] : "asked";
		};
		let served = "https://chopin.test/mcp or https://chopin.test/api/v1/ai";
		expect(said({ resource: ["https://chopin.test/mcp", "https://chopin.test/api/v1/ai"] }))
			.toEqual(["invalid_target", `Ask for one resource at a time: ${served}`]);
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
			expect(said({ [name]: ["a", "b"] })).toEqual(["invalid_request", `${name} is repeated`]);
		}
		let cases: Array<[Record<string, string | undefined>, string, string]> = [
			[
				{ scope: "documents:read" },
				"invalid_scope",
				"A launch's token carries its launch's own access; ask without scope",
			],
			[
				{ requested_token_type: "urn:ietf:params:oauth:token-type:jwt" },
				"invalid_request",
				"requested_token_type must be urn:ietf:params:oauth:token-type:access_token",
			],
			[{ resource: undefined }, "invalid_request", `resource is required: ${served}`],
			[
				{ resource: "https://chopin.test/git" },
				"invalid_target",
				`This Chopin issues tokens for ${served}`,
			],
			[
				{ audience: "https://chopin.test/api/v1/ai" },
				"invalid_target",
				"audience, when sent, must be the resource itself",
			],
			[
				{ subject_token: undefined },
				"invalid_request",
				"subject_token and subject_token_type are required",
			],
			[
				{ subject_token_type: "urn:ietf:params:oauth:token-type:access_token" },
				"invalid_request",
				`subject_token_type must be one of ${PLANNER_CREDENTIAL_TYPE}, ${RUN_CREDENTIAL_TYPE}, ${AI_LAUNCH_CREDENTIAL_TYPE}`,
			],
			[
				{ subject_token_type: AI_LAUNCH_CREDENTIAL_TYPE },
				"invalid_target",
				`A ${AI_LAUNCH_CREDENTIAL_TYPE} is exchanged only for the resource at /api/v1/ai`,
			],
			[
				{ actor_token: undefined },
				"invalid_request",
				"actor_token is required: the machine's own token",
			],
			[
				{ actor_token_type: "urn:ietf:params:oauth:token-type:access_token" },
				"invalid_request",
				`actor_token_type must be ${MACHINE_TOKEN_TYPE}`,
			],
			[
				{ subject_token: "x".repeat(1_025) },
				"invalid_request",
				"subject_token or actor_token is too long",
			],
		];
		for (let [changes, error, description] of cases) {
			expect(said(changes), JSON.stringify(changes)).toEqual([error, description]);
		}
	});

	it("exchanges a Planner's or a run's credential for a git token where this Chopin serves its git proxy", () => {
		let resources = new Map<string, ExchangeAudience>([
			...RESOURCES,
			["https://chopin.test/git", "git"],
		]);
		let git = { resource: "https://chopin.test/git" };
		expect(exchangeAsked(form(git), resources, REQUEST)).toMatchObject({
			audience: "git",
			subject: { run: "run-credential" },
		});
		expect(
			exchangeAsked(
				form({ ...git, subject_token: "chopin_p_1", subject_token_type: PLANNER_CREDENTIAL_TYPE }),
				resources,
				REQUEST,
			),
		).toMatchObject({ audience: "git", subject: { planner: "chopin_p_1" } });
		// A model launch's credential reaches the model relay alone.
		expect(
			exchangeAsked(
				form({
					...git,
					subject_token: "chopin_launch_1",
					subject_token_type: AI_LAUNCH_CREDENTIAL_TYPE,
				}),
				resources,
				REQUEST,
			),
		).toEqual({
			refused: {
				error: "invalid_target",
				description:
					`A ${AI_LAUNCH_CREDENTIAL_TYPE} is exchanged only for the resource at /api/v1/ai`,
			},
		});
		// Nor does a launch's credential reach the model relay.
		expect(
			exchangeAsked(form({ resource: "https://chopin.test/api/v1/ai" }), resources, REQUEST),
		).toEqual({
			refused: {
				error: "invalid_target",
				description: `A ${RUN_CREDENTIAL_TYPE} is exchanged only for the resource at /mcp or /git`,
			},
		});
	});

	it("takes a token of up to 1,024 characters, as its actor or its subject", () => {
		expect(refusal({ actor_token: "x".repeat(1_024), subject_token: "y".repeat(1_024) }))
			.toBe("asked");
		expect(refusal({ actor_token: "x".repeat(1_025) })).toBe("invalid_request");
		expect(refusal({ subject_token: "y".repeat(1_025) })).toBe("invalid_request");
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
