import { describe, expect, it } from "bun:test";
import { sign } from "node:crypto";
import { ExperimentError } from "@chopin/experiment";

import { derivedSigningKey } from "../auth/signing-keys";

import {
	claimsMcpToken,
	credentialDigest,
	LAUNCH_TOKEN_MS,
	liveMcpLaunch,
	McpTokens,
	mintMcpToken,
	RUN_MCP_TOKEN_MS,
} from "./mcp-token";

import type { McpLaunch, McpTokenSources } from "./mcp-token";

const NOW = Date.parse("2026-11-12T12:00:00Z");
const ORIGIN = "https://chopin.test";
/** Where a v2 token's payload starts: after its prefix, key ID and signature. */
const HEAD = "chopin_mcp2_".length + 16 + 86;
const KEY = new Uint8Array(32).fill(7);
const MACHINE = {
	id: "M_1",
	owner: { kind: "pool" as const },
	tokenHash: new Uint8Array(32).fill(3),
};

/**
 * One Planner credential issued to M_1 for D_1, placed there for U_bob, and one build B_1 of D_1
 * started by U_alice.
 */
function sources(overrides: Partial<McpTokenSources> = {}) {
	let planner = { digest: credentialDigest("chopin_p_live"), expiresAt: new Date(NOW + 900_000) };
	let state = {
		planner: true as boolean,
		run: { starter: "U_alice", documentId: "D_1", machineId: "M_1" } as
			| { starter: string; documentId?: string; machineId?: string }
			| undefined,
		now: NOW,
	};
	let value: McpTokenSources = {
		tokens: new McpTokens(KEY, ORIGIN),
		now: () => state.now,
		plannerCredential: async digest =>
			state.planner && Buffer.from(digest).equals(Buffer.from(planner.digest))
				? { machineId: "M_1", channelId: "D_1", expiresAt: planner.expiresAt, requester: "U_bob" }
				: undefined,
		runCredential: token =>
			token === "run-credential"
				? { runId: "B_1", documentId: "D_1", machineId: "M_1" }
				: undefined,
		run: async id => (id === "B_1" ? state.run : undefined),
		machineMay: async () => true,
		...overrides,
	};
	return { value, state };
}

async function refused(promise: Promise<unknown>) {
	let error = await promise.then(() => undefined, (caught: unknown) => caught);
	expect(error).toBeInstanceOf(ExperimentError);
	return error as ExperimentError;
}

describe("a launch's MCP token", () => {
	it("is minted from a Planner credential, acts as whose request placed the Planner and lasts as long", async () => {
		let { value } = sources();
		let minted = await mintMcpToken(value, MACHINE, { planner: "chopin_p_live" });
		expect(minted.token).toStartWith("chopin_mcp2_");
		expect(minted.expiresAt).toBe(NOW + 900_000);
		expect(await liveMcpLaunch(value, minted.token)).toMatchObject({
			kind: "planner",
			machineId: "M_1",
			documentId: "D_1",
			userId: "U_bob",
		});
		// The credential itself never appears in it.
		expect(Buffer.from(minted.token.slice(HEAD), "base64url").toString()).not.toContain("live");
		// One that names nobody, as a person's own machine's Planner's did, gives none.
		let unnamed = sources({
			plannerCredential: async digest => {
				let issued = await value.plannerCredential(digest);
				return issued
					&& {
						machineId: issued.machineId,
						channelId: issued.channelId,
						expiresAt: issued.expiresAt,
					};
			},
		}).value;
		expect((await refused(mintMcpToken(unnamed, MACHINE, { planner: "chopin_p_live" }))).code)
			.toBe("credential-invalid");
	});

	it("is minted from a run credential and acts as who started the run, for an hour", async () => {
		let { value } = sources();
		let minted = await mintMcpToken(value, MACHINE, { run: "run-credential" });
		expect(minted.expiresAt).toBe(NOW + RUN_MCP_TOKEN_MS);
		expect(await liveMcpLaunch(value, minted.token)).toMatchObject({
			kind: "run",
			runId: "B_1",
			documentId: "D_1",
			userId: "U_alice",
		});
	});

	it("is refused for another machine's credential or a run Chopin no longer has", async () => {
		let { value, state } = sources();
		let other = {
			id: "M_2",
			owner: { kind: "pool" as const },
			tokenHash: new Uint8Array(32).fill(4),
		};
		expect((await refused(mintMcpToken(value, other, { planner: "chopin_p_live" }))).code)
			.toBe("credential-invalid");
		expect((await refused(mintMcpToken(value, other, { run: "run-credential" }))).code)
			.toBe("credential-invalid");
		expect((await refused(mintMcpToken(value, MACHINE, { planner: "chopin_p_other" }))).code)
			.toBe("credential-invalid");
		state.run = undefined;
		expect((await refused(mintMcpToken(value, MACHINE, { run: "run-credential" }))).code)
			.toBe("run-unknown");
	});

	it("stops once the Planner stops on the machine or the run ends", async () => {
		let { value, state } = sources();
		let planner = (await mintMcpToken(value, MACHINE, { planner: "chopin_p_live" })).token;
		let run = (await mintMcpToken(value, MACHINE, { run: "run-credential" })).token;
		state.planner = false;
		state.run = undefined;
		expect(await liveMcpLaunch(value, planner)).toBeUndefined();
		expect(await liveMcpLaunch(value, run)).toBeUndefined();
	});

	it("goes only to a launch of the document its pool machine is the runner of, and stops once it isn't", async () => {
		// The machine's lease: the document whose runner it is, and whose launch asks.
		let runner = { holds: true };
		let asked: string[] = [];
		let { value } = sources({
			machineMay: async (machine, purpose, documentId, requester) => {
				asked.push(`${machine} ${purpose} ${documentId} ${requester}`);
				return runner.holds;
			},
		});
		let planner = (await mintMcpToken(value, MACHINE, { planner: "chopin_p_live" })).token;
		let run = (await mintMcpToken(value, MACHINE, { run: "run-credential" })).token;
		expect(asked).toEqual(["M_1 mcp-token D_1 U_bob", "M_1 mcp-token D_1 U_alice"]);
		expect(await liveMcpLaunch(value, planner)).toMatchObject({ userId: "U_bob" });
		// Spent, or leased to another document: nothing more, and what it was given stops.
		runner.holds = false;
		expect(await liveMcpLaunch(value, planner)).toBeUndefined();
		expect(await liveMcpLaunch(value, run)).toBeUndefined();
		expect((await refused(mintMcpToken(value, MACHINE, { planner: "chopin_p_live" }))).code)
			.toBe("run-unknown");
		expect((await refused(mintMcpToken(value, MACHINE, { run: "run-credential" }))).code)
			.toBe("run-unknown");
	});

	it("goes from a run credential only to the machine Chopin records the run on, and works only there", async () => {
		// A build's credential read back after a restart names no machine, and the runner's lease is
		// this machine's: only the build's own record can say where the run is.
		let { value, state } = sources({
			runCredential: token =>
				token === "run-credential" ? { runId: "B_1", documentId: "D_1" } : undefined,
		});
		state.run = { starter: "U_alice", documentId: "D_1" };
		expect((await refused(mintMcpToken(value, MACHINE, { run: "run-credential" }))).code)
			.toBe("run-unknown");
		state.run = { starter: "U_alice", documentId: "D_1", machineId: "M_2" };
		expect((await refused(mintMcpToken(value, MACHINE, { run: "run-credential" }))).code)
			.toBe("run-unknown");
		state.run = { starter: "U_alice", documentId: "D_1", machineId: "M_1" };
		let token = (await mintMcpToken(value, MACHINE, { run: "run-credential" })).token;
		expect(await liveMcpLaunch(value, token)).toMatchObject({ runId: "B_1", machineId: "M_1" });
		// Nor does the connection the credential was handed to: a build taken back from its machine
		// is unassigned, though that connection may still hold the credential.
		let handed = sources();
		handed.state.run = { starter: "U_alice", documentId: "D_1" };
		expect((await refused(mintMcpToken(handed.value, MACHINE, { run: "run-credential" }))).code)
			.toBe("run-unknown");
		// Its build back in the line, on no machine, or gone to another: the token works no more.
		state.run = { starter: "U_alice", documentId: "D_1" };
		expect(await liveMcpLaunch(value, token)).toBeUndefined();
		state.run = { starter: "U_alice", documentId: "D_1", machineId: "M_2" };
		expect(await liveMcpLaunch(value, token)).toBeUndefined();
	});

	it("stops once it expires, and when it was changed or signed by another deployment", async () => {
		let { value, state } = sources();
		let token = (await mintMcpToken(value, MACHINE, { run: "run-credential" })).token;
		let elsewhere = sources({ tokens: new McpTokens(new Uint8Array(32).fill(8), ORIGIN) }).value;
		expect(await liveMcpLaunch(elsewhere, token)).toBeUndefined();
		let body = token.slice(HEAD);
		let changed = Buffer.from(body, "base64url").toString().replace("U_alice", "U_owner");
		expect(
			await liveMcpLaunch(
				value,
				token.slice(0, HEAD) + Buffer.from(changed).toString("base64url"),
			),
		).toBeUndefined();
		state.now = NOW + RUN_MCP_TOKEN_MS;
		expect(await liveMcpLaunch(value, token)).toBeUndefined();
	});
});

/** The launches `sources` has live, as a token names them. */
const PLANNER = {
	kind: "planner",
	machineId: "M_1",
	documentId: "D_1",
	credential: "0fdwQJwumlZXF0C3qeZE17U5iZxkv4PrXt87fTTB62k",
	userId: "U_bob",
	expiresAt: NOW + 900_000,
	machineToken: "AwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwM",
} satisfies McpLaunch;
const RUN = {
	kind: "run",
	machineId: "M_1",
	documentId: "D_1",
	runId: "B_1",
	userId: "U_alice",
	expiresAt: NOW + RUN_MCP_TOKEN_MS,
	machineToken: "AwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwM",
} satisfies McpLaunch;
/** `PLANNER` and `RUN` as v1 tokens, minted by a server before v2 with `KEY`. */
const PLANNER_V1 =
	"chopin_mcp_GNv0p-CmrCwEtOHQSrhPuHgbCOSyL2cVwy0QpMXVsOwcGxhbm5lcgpNXzEKRF8xCjBmZHdRSnd1bWxaWEYwQzNxZVpFMTdVNWlaeGt2NFByWHQ4N2ZUVEI2MmsKVV9ib2IKMTc5NDQ4NTcwMDAwMApBd01EQXdNREF3TURBd01EQXdNREF3TURBd01EQXdNREF3TURBd01EQXdN";
const RUN_V1 =
	"chopin_mcp_WNvpPkDXB30I6UwrtqEmrYPml1E9Z5dq1hiEM-NESuYcnVuCk1fMQpEXzEKQl8xClVfYWxpY2UKMTc5NDQ4ODQwMDAwMApBd01EQXdNREF3TURBd01EQXdNREF3TURBd01EQXdNREF3TURBd01EQXdN";

/**
 * `RUN` as a v2 token for `/mcp` of https://chopin.test with `KEY`, as another implementation of the
 * format makes it (Python's cryptography package): an Ed25519 key from the HKDF-SHA256 of `KEY` for
 * "chopin:launch-token:v2:mcp:key-1", signing "chopin-launch-token/v2/mcp\n" and the payload.
 */
const RUN_V2 =
	"chopin_mcp2_8f913a49a02da436RXSrpNWMAJI4gvix8tzvZdR3Hnfuzl_RrpH0Gi6RxIdUDSm2T3f5rSgeKnGG_cnJ__00PyZleNvVea3Z7j2jDweyJhdWQiOiJodHRwczovL2Nob3Bpbi50ZXN0L21jcCIsImtpbmQiOiJydW4iLCJtYWNoaW5lSWQiOiJNXzEiLCJkb2N1bWVudElkIjoiRF8xIiwicnVuSWQiOiJCXzEiLCJ1c2VySWQiOiJVX2FsaWNlIiwiZXhwaXJlc0F0IjoxNzk0NDg4NDAwMDAwLCJtYWNoaW5lVG9rZW4iOiJBd01EQXdNREF3TURBd01EQXdNREF3TURBd01EQXdNREF3TURBd01EQXdNIn0";

/**
 * A v2 token for `/mcp` with `KEY`'s first key over `claims` as given, as no mint would make it,
 * its signature over `tag` and the payload.
 */
function signed(claims: Record<string, unknown>, tag = "chopin-launch-token/v2/mcp\n") {
	let key = derivedSigningKey(KEY, "chopin:launch-token:v2:mcp:key-1");
	let payload = Buffer.from(JSON.stringify(claims));
	let tagged = Buffer.concat([Buffer.from(tag), payload]);
	let signature = sign(null, tagged, key.privateKey).toString("base64url");
	return `chopin_mcp2_${key.keyId}${signature}${payload.toString("base64url")}`;
}

/** `token` with its prefix `from` replaced by `to`. */
function relabelled(token: string, from: string, to: string) {
	expect(token).toStartWith(from);
	return to + token.slice(from.length);
}

describe("a launch's v2 token", () => {
	let tokens = new McpTokens(KEY, ORIGIN);

	it("names its launch for one audience, which /mcp reads until it expires", async () => {
		let token = tokens.mint(PLANNER, "mcp");
		expect(token).toMatch(/^chopin_mcp2_[0-9a-f]{16}[A-Za-z0-9_-]+$/);
		expect(claimsMcpToken(token)).toBe(true);
		let claims = JSON.parse(Buffer.from(token.slice(12 + 16 + 86), "base64url").toString());
		expect(claims.aud).toBe("https://chopin.test/mcp");
		expect(tokens.read(token, NOW, "mcp")).toEqual(PLANNER);
		expect(tokens.read(token, PLANNER.expiresAt - 1, "mcp")).toEqual(PLANNER);
		expect(tokens.read(token, PLANNER.expiresAt, "mcp")).toBeUndefined();
		expect(await liveMcpLaunch(sources().value, token)).toEqual(PLANNER);
		expect(await liveMcpLaunch(sources().value, tokens.mint(RUN, "mcp"))).toEqual(RUN);
	});

	it("is the token another implementation of its format makes, so a deploy reads what the last one minted", () => {
		expect(tokens.mint(RUN, "mcp")).toBe(RUN_V2);
		expect(tokens.read(RUN_V2, NOW, "mcp")).toEqual(RUN);
	});

	it("reads the claims of one signed for it as its format says, and nothing that lacks one", () => {
		let { machineToken: _, ...unbound } = RUN;
		let { runId: __, ...nameless } = RUN;
		expect(signed({ aud: "https://chopin.test/mcp", ...RUN })).toBe(RUN_V2);
		// A claim it doesn't know is left aside, so one that narrows a token comes in a version of its
		// own, which this one refuses.
		expect(
			tokens.read(signed({ aud: "https://chopin.test/mcp", ...RUN, note: "later" }), NOW, "mcp"),
		)
			.toEqual(RUN);
		expect(
			tokens.read(
				signed({ aud: "https://chopin.test/mcp", ...RUN }, "chopin-launch-token/v3/mcp\n"),
				NOW,
				"mcp",
			),
		).toBeUndefined();
		for (
			let claims of [
				{ aud: "https://chopin.test/mcp", ...unbound },
				{ aud: "https://chopin.test/mcp", ...nameless },
				{ aud: "https://chopin.test/mcp", ...RUN, kind: "build" },
				{ aud: "https://chopin.test/mcp", ...RUN, expiresAt: String(RUN.expiresAt) },
				{ aud: ["https://chopin.test/mcp"], ...RUN },
				{ ...RUN },
			]
		) {
			expect(tokens.read(signed(claims), NOW, "mcp")).toBeUndefined();
		}
	});

	it("is refused, as a v1 token is, by a clock that reads no time", () => {
		for (let now of [Number.NaN, Number.NEGATIVE_INFINITY]) {
			expect(tokens.read(RUN_V2, now, "mcp")).toBeUndefined();
			expect(tokens.read(RUN_V1, now, "mcp")).toBeUndefined();
		}
	});

	it("for another audience is refused at /mcp, whatever its prefix says", () => {
		let other = new McpTokens(KEY, "https://other.test");
		for (
			let [audience, prefix] of [["git", "chopin_git_"], ["ai", "chopin_ai2_"]] as const
		) {
			let token = tokens.mint(RUN, audience);
			expect(token).toStartWith(prefix);
			expect(claimsMcpToken(token)).toBe(false);
			expect(tokens.read(token, NOW, audience)).toEqual(RUN);
			expect(tokens.read(token, NOW, "mcp")).toBeUndefined();
			expect(tokens.read(relabelled(token, prefix, "chopin_mcp2_"), NOW, "mcp")).toBeUndefined();
			// Nor at another origin's, though its keys are the same.
			expect(other.read(token, NOW, audience)).toBeUndefined();
		}
		// One minted for another origin's /mcp, with the same keys, isn't this one's.
		expect(tokens.read(other.mint(RUN, "mcp"), NOW, "mcp")).toBeUndefined();
		expect(tokens.read(tokens.mint(RUN, "mcp"), NOW, "git")).toBeUndefined();
	});

	it("never parses as v1, nor a v1 token as v2", () => {
		let token = tokens.mint(PLANNER, "mcp");
		expect(tokens.read(relabelled(token, "chopin_mcp2_", "chopin_mcp_"), NOW, "mcp"))
			.toBeUndefined();
		expect(tokens.read(relabelled(PLANNER_V1, "chopin_mcp_", "chopin_mcp2_"), NOW, "mcp"))
			.toBeUndefined();
		for (let prefix of ["chopin_at_", "chopin_rt_", "chopin_m_", "chopin_p_", "chopin_mcp"]) {
			expect(claimsMcpToken(`${prefix}${"A".repeat(43)}`)).toBe(false);
		}
	});

	it("leaves v1 tokens a server minted before it accepted", async () => {
		expect(tokens.read(PLANNER_V1, NOW, "mcp")).toEqual(PLANNER);
		expect(tokens.read(RUN_V1, NOW, "mcp")).toEqual(RUN);
		expect(await liveMcpLaunch(sources().value, PLANNER_V1)).toEqual(PLANNER);
		expect(await liveMcpLaunch(sources().value, RUN_V1)).toEqual(RUN);
		expect(tokens.read(PLANNER_V1, PLANNER.expiresAt, "mcp")).toBeUndefined();
		// Only at /mcp, the one audience v1 had.
		expect(tokens.read(PLANNER_V1, NOW, "git")).toBeUndefined();
	});

	it("goes on verifying after its key is rotated, until it expires", () => {
		let before = tokens.mint(RUN, "mcp");
		let rotating = new McpTokens(KEY, ORIGIN, { sign: 2, verify: [1, 2] });
		let after = rotating.mint(RUN, "mcp");
		expect(after.slice(12, 28)).not.toBe(before.slice(12, 28));
		expect(rotating.read(before, NOW, "mcp")).toEqual(RUN);
		expect(rotating.read(after, NOW, "mcp")).toEqual(RUN);
		expect(rotating.read(before, RUN.expiresAt, "mcp")).toBeUndefined();
		// A server that hasn't the new key yet refuses its tokens, and one that dropped the old key
		// refuses those.
		expect(tokens.read(after, NOW, "mcp")).toBeUndefined();
		let rotated = new McpTokens(KEY, ORIGIN, { sign: 2, verify: [2] });
		expect(rotated.read(after, NOW, "mcp")).toEqual(RUN);
		expect(rotated.read(before, NOW, "mcp")).toBeUndefined();
		// A trusted key's ID over another key's signature is no token.
		expect(rotating.read(`chopin_mcp2_${before.slice(12, 28)}${after.slice(28)}`, NOW, "mcp"))
			.toBeUndefined();
	});

	it("is refused once changed, in any way that would read the same", () => {
		let token = tokens.mint(RUN, "mcp");
		let signature = token.slice(28, 28 + 86);
		let payload = token.slice(28 + 86);
		let claims = Buffer.from(payload, "base64url").toString();
		let variants = [
			// A signature byte flipped.
			`chopin_mcp2_${token.slice(12, 28)}${signature[0] === "A" ? "B" : "A"}${
				signature.slice(1)
			}${payload}`,
			// The signature's unused last bits set, which decodes to the same bytes.
			`chopin_mcp2_${token.slice(12, 28)}${signature.slice(0, -1)}${
				String.fromCharCode(signature.charCodeAt(85) + 1)
			}${payload}`,
			// The payload changed to act as someone else.
			`chopin_mcp2_${token.slice(12, 28)}${signature}${
				Buffer.from(claims.replace("U_alice", "U_owner")).toString("base64url")
			}`,
			// A character more, or one less.
			`${token}A`,
			token.slice(0, -1),
			// Another deployment's key.
			new McpTokens(new Uint8Array(32).fill(8), ORIGIN).mint(RUN, "mcp"),
		];
		expect(Buffer.from(variants[1]!.slice(28, 28 + 86), "base64url"))
			.toEqual(Buffer.from(signature, "base64url"));
		for (let variant of variants) {
			expect(variant).not.toBe(token);
			expect(tokens.read(variant, NOW, "mcp")).toBeUndefined();
		}
	});

	it("stops with its launch, as its launch's v1 token does", async () => {
		let { value, state } = sources();
		let planner = [PLANNER_V1, tokens.mint(PLANNER, "mcp")];
		let run = [RUN_V1, tokens.mint(RUN, "mcp")];
		for (let token of [...planner, ...run]) expect(await liveMcpLaunch(value, token)).toBeDefined();
		state.planner = false;
		for (let token of planner) expect(await liveMcpLaunch(value, token)).toBeUndefined();
		for (let token of run) expect(await liveMcpLaunch(value, token)).toBeDefined();
		state.run = undefined;
		for (let token of run) expect(await liveMcpLaunch(value, token)).toBeUndefined();
	});
});

describe("a run's MCP token, as the run starts again under its ID", () => {
	let tokens = new McpTokens(KEY, ORIGIN);
	/** B_1 at `attempt`, an investigation's, on M_1 for U_alice. */
	let at = (attempt: number | undefined) =>
		sources({
			run: async id =>
				id === "B_1"
					? {
						starter: "U_alice",
						documentId: "D_1",
						machineId: "M_1",
						...(attempt === undefined ? {} : { attempt }),
					}
					: undefined,
			runCredential: token =>
				token.startsWith("run-credential-")
					? {
						runId: "B_1",
						documentId: "D_1",
						machineId: "M_1",
						attempt: Number(token.slice("run-credential-".length)),
					}
					: undefined,
		}).value;

	it("is minted for the run's attempt, which its run claim names with the run, and nothing else changes", async () => {
		let minted = await mintMcpToken(at(2), MACHINE, { run: "run-credential-2" });
		let claims = JSON.parse(Buffer.from(minted.token.slice(HEAD), "base64url").toString());
		expect(Object.keys(claims).sort()).toEqual(
			["aud", "documentId", "expiresAt", "kind", "machineId", "machineToken", "runId", "userId"],
		);
		expect(claims.runId).toBe("B_1#2");
		expect(tokens.read(minted.token, NOW, "mcp")).toEqual({ ...RUN, attempt: 2 });
		expect(await liveMcpLaunch(at(2), minted.token)).toEqual({ ...RUN, attempt: 2 });
	});

	it("is not minted from a credential of another attempt than the run's", async () => {
		for (let attempt of [1, 3]) {
			let error = await refused(mintMcpToken(at(2), MACHINE, { run: `run-credential-${attempt}` }));
			expect(error.code).toBe("run-unknown");
		}
	});

	it("is honored only at its attempt, and one minted before attempts were named only at the first", async () => {
		let second = tokens.mint({ ...RUN, attempt: 2 }, "mcp");
		expect(await liveMcpLaunch(at(2), second)).toBeDefined();
		expect(await liveMcpLaunch(at(3), second)).toBeUndefined();
		expect(await liveMcpLaunch(at(1), second)).toBeUndefined();
		// A build's, which never starts again, names none and is honored as before.
		expect(await liveMcpLaunch(at(undefined), RUN_V2)).toEqual(RUN);
		expect(await liveMcpLaunch(at(undefined), second)).toBeUndefined();
		expect(await liveMcpLaunch(at(1), RUN_V2)).toEqual(RUN);
		expect(await liveMcpLaunch(at(2), RUN_V2)).toBeUndefined();
	});

	it("names no run when its run claim's attempt is malformed", () => {
		for (let runId of ["B_1#", "B_1#0", "B_1#x", "B_1#-1", "B_1#1#2"]) {
			expect(tokens.read(signed({ aud: "https://chopin.test/mcp", ...RUN, runId }), NOW, "mcp"))
				.toBeUndefined();
		}
	});
});

describe("an AI launch's model relay token", () => {
	let tokens = new McpTokens(KEY, ORIGIN);
	const LAUNCH = {
		machineId: "M_1",
		documentId: "D_1",
		launch: "0fdwQJwumlZXF0C3qeZE17U5iZxkv4PrXt87fTTB62k",
		userId: "U_alice",
		expiresAt: NOW + 60_000,
		machineToken: "AwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwM",
	};

	it("names its launch for the model relay alone, until it expires", () => {
		let token = tokens.mintAiLaunch(LAUNCH);
		expect(token).toStartWith("chopin_ai2_");
		expect(tokens.readAiLaunch(token, NOW)).toEqual(LAUNCH);
		expect(tokens.readAiLaunch(token, NOW + 60_000)).toBeUndefined();
		expect(tokens.readAiLaunch(token, Number.NaN)).toBeUndefined();
		// Nowhere else: not at /mcp, not as a launch of any other kind, not at another origin.
		expect(tokens.read(token, NOW, "mcp")).toBeUndefined();
		expect(tokens.read(token, NOW, "ai")).toBeUndefined();
		expect(tokens.read(relabelled(token, "chopin_ai2_", "chopin_mcp2_"), NOW, "mcp"))
			.toBeUndefined();
		expect(new McpTokens(KEY, "https://other.test").readAiLaunch(token, NOW)).toBeUndefined();
	});

	it("is never another launch's token, of any kind or audience", () => {
		expect(tokens.readAiLaunch(tokens.mint(RUN, "ai"), NOW)).toBeUndefined();
		expect(tokens.readAiLaunch(tokens.mint(RUN, "mcp"), NOW)).toBeUndefined();
		expect(
			tokens.readAiLaunch(
				relabelled(tokens.mint(RUN, "mcp"), "chopin_mcp2_", "chopin_ai2_"),
				NOW,
			),
		).toBeUndefined();
		let { machineToken: _, ...unbound } = LAUNCH;
		expect(tokens.readAiLaunch(tokens.mintAiLaunch(unbound as never), NOW)).toBeUndefined();
	});

	it("is read only as an AI launch's, signed as one, with every claim an AI launch's token carries", () => {
		/** `claims` signed for the model relay with this deployment's key, as `mintAiLaunch` signs. */
		let signedForRelay = (claims: Record<string, unknown>) => {
			let key = derivedSigningKey(KEY, "chopin:launch-token:v2:ai:key-1");
			let payload = Buffer.from(JSON.stringify(claims));
			let tagged = Buffer.concat([Buffer.from("chopin-launch-token/v2/ai\n"), payload]);
			let signature = sign(null, tagged, key.privateKey).toString("base64url");
			return `chopin_ai2_${key.keyId}${signature}${payload.toString("base64url")}`;
		};
		let claims = { aud: "https://chopin.test/api/v1/ai", kind: "ai-launch", ...LAUNCH };
		expect(tokens.readAiLaunch(signedForRelay(claims), NOW)).toEqual(LAUNCH);
		for (
			let changed of [{ kind: "run" }, { kind: undefined }, { expiresAt: String(NOW + 60_000) }]
		) {
			expect(
				tokens.readAiLaunch(signedForRelay({ ...claims, ...changed }), NOW),
				JSON.stringify(changed),
			)
				.toBeUndefined();
		}
	});
});

describe("a Planner's MCP token, across server processes whose clocks differ", () => {
	/**
	 * A server process whose own clock is `offsetMs` from storage's: its Planner credential reads
	 * carry storage's time, the database's, as the server's do.
	 */
	function process(offsetMs: number, storage: { at: number }) {
		let { value } = sources();
		return {
			...value,
			now: () => storage.at + offsetMs,
			plannerCredential: async (digest: Uint8Array) => {
				let issued = await value.plannerCredential(digest);
				return issued && issued.expiresAt.getTime() > storage.at
					? { ...issued, at: storage.at }
					: undefined;
			},
		};
	}

	it("is minted and used on storage's clock: a process ahead takes a live credential, a token minted behind lasts for a process on time, and none outlasts the credential", async () => {
		let storage = { at: NOW };
		let onTime = process(0, storage);
		// Twenty minutes ahead: the credential's 15 minutes have run out by this clock, not by storage's.
		let ahead = process(20 * 60_000, storage);
		let fromAhead = await mintMcpToken(ahead, MACHINE, { planner: "chopin_p_live" });
		expect(fromAhead.expiresAt).toBe(NOW + 900_000);
		expect(await liveMcpLaunch(ahead, fromAhead.token)).toMatchObject({ kind: "planner" });
		expect(await liveMcpLaunch(onTime, fromAhead.token)).toMatchObject({ kind: "planner" });
		// Two hours behind: its token isn't already expired for a process on time.
		let behind = process(-2 * 3_600_000, storage);
		let fromBehind = await mintMcpToken(behind, MACHINE, { planner: "chopin_p_live" });
		expect(fromBehind.expiresAt).toBe(NOW + 900_000);
		expect(await liveMcpLaunch(onTime, fromBehind.token)).toMatchObject({ kind: "planner" });
		expect(await liveMcpLaunch(behind, fromBehind.token)).toMatchObject({ kind: "planner" });
		// Past the credential's end by storage's clock: nothing more, whatever a process's clock says.
		storage.at = NOW + 900_001;
		for (let at of [onTime, ahead, behind]) {
			expect(await liveMcpLaunch(at, fromAhead.token)).toBeUndefined();
			expect(await liveMcpLaunch(at, fromBehind.token)).toBeUndefined();
			expect((await refused(mintMcpToken(at, MACHINE, { planner: "chopin_p_live" }))).code)
				.toBe("credential-invalid");
		}
	});
});

describe("a launch's token, whatever it is minted from", () => {
	it("lasts an hour at most, and never longer than the credential it came from", async () => {
		let long = sources({
			plannerCredential: async () => ({
				machineId: "M_1",
				channelId: "D_1",
				expiresAt: new Date(NOW + 2 * 3_600_000),
				requester: "U_bob",
			}),
		}).value;
		expect((await mintMcpToken(long, MACHINE, { planner: "chopin_p_live" })).expiresAt)
			.toBe(NOW + LAUNCH_TOKEN_MS);
		let { value } = sources();
		expect((await mintMcpToken(value, MACHINE, { planner: "chopin_p_live" })).expiresAt)
			.toBe(NOW + 900_000);
		expect((await mintMcpToken(value, MACHINE, { run: "run-credential" })).expiresAt)
			.toBe(NOW + LAUNCH_TOKEN_MS);
	});
});
