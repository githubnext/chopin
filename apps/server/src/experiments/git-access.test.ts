import { beforeEach, describe, expect, it } from "bun:test";

import { MachineError } from "../auth/machines";
import { AppInstallationTokens, gitAccess, type GitAccessSources, MintRefusal } from "./git-access";
import { type IssuedTokens, issuedTokens } from "./issued-tokens";
import { credentialDigest, McpTokens } from "./mcp-token";
import type { AccessDecision } from "../git-proxy/access";
import type { GitHubApp } from "../github/app";
import type { StoredMachine } from "../storage/model";
import type { Admitted } from "./machine-github";

const ORIGIN = "https://chopin.example";
const KEY = new Uint8Array(32).fill(7);
const NOW = 1_800_000_000_000;
const TOKEN_HASH = new Uint8Array(32).fill(3);
const tokens = new McpTokens(KEY, ORIGIN);

/**
 * Machine M_1, paired with TOKEN_HASH; a Planner credential on it for D_1, placed there for U_bob;
 * build B_1 of D_1 there, started by U_alice. D_1 is in octo-org/score, node ID R_kgDOscore.
 */
let state: {
	machine: "live" | "revoked" | "replaced";
	planner: boolean;
	run: { starter: string; documentId?: string; machineId?: string } | undefined;
	archived: boolean;
	admitted: Admitted;
	may: boolean;
	role: "push" | "no-push" | "missing";
	now: number;
};

beforeEach(() => {
	state = {
		machine: "live",
		planner: true,
		run: { starter: "U_alice", documentId: "D_1", machineId: "M_1" },
		archived: false,
		admitted: "admitted",
		may: true,
		role: "push",
		now: NOW,
	};
});

const sources: GitAccessSources = {
	tokens,
	now: () => state.now,
	machines: {
		async current(id: string) {
			if (id !== "M_1" || state.machine === "revoked") throw new MachineError("machine-revoked");
			return {
				id,
				tokenHash: state.machine === "replaced" ? new Uint8Array(32).fill(9) : TOKEN_HASH,
				tokenIssuedAt: new Date(NOW - 1000),
			} as StoredMachine;
		},
	},
	machineMay: async () => state.may,
	plannerCredential: async digest =>
		state.planner && Buffer.from(digest).equals(Buffer.from(credentialDigest("chopin_p_live")))
			? {
				machineId: "M_1",
				channelId: "D_1",
				expiresAt: new Date(NOW + 900_000),
				requester: "U_bob",
			}
			: undefined,
	run: async id => (id === "B_1" ? state.run : undefined),
	channel: async id =>
		id === "D_1"
			? {
				repositoryId: "R_kgDOscore",
				repositoryOwner: "octo-org",
				repositoryName: "score",
				...(state.archived ? { archivedAt: new Date(NOW - 1) } : {}),
			}
			: undefined,
	user: async id => (id.startsWith("U_") ? { id, login: id.slice(2) } : undefined),
	admitted: async () => state.admitted,
	role: async () => state.role,
};

const machineToken = Buffer.from(TOKEN_HASH).toString("base64url");

function plannerToken(overrides: Record<string, unknown> = {}, audience: "git" | "mcp" = "git") {
	return tokens.mint({
		kind: "planner",
		machineId: "M_1",
		documentId: "D_1",
		credential: Buffer.from(credentialDigest("chopin_p_live")).toString("base64url"),
		userId: "U_bob",
		expiresAt: NOW + 900_000,
		machineToken,
		...overrides,
	} as never, audience);
}

function runToken(overrides: Record<string, unknown> = {}) {
	return tokens.mint({
		kind: "run",
		machineId: "M_1",
		documentId: "D_1",
		runId: "B_1",
		userId: "U_alice",
		expiresAt: NOW + 3_600_000,
		machineToken,
		...overrides,
	} as never, "git");
}

function refusal(decision: AccessDecision) {
	expect(decision.ok).toBe(false);
	return decision.ok ? undefined : [decision.refusal.status, decision.refusal.error];
}

describe("a git token's access", () => {
	it("names a live Planner's or run's launch, and the repository its document is in, by node ID", async () => {
		expect(await gitAccess(sources, plannerToken())).toEqual({
			ok: true,
			context: {
				launch: {
					kind: "planner",
					credential: Buffer.from(credentialDigest("chopin_p_live")).toString("base64url"),
				},
				machineId: "M_1",
				userId: "U_bob",
				documentId: "D_1",
				repository: { id: "R_kgDOscore", owner: "octo-org", name: "score" },
			},
		});
		let run = await gitAccess(sources, runToken());
		expect(run.ok && run.context.launch).toEqual({ kind: "run", runId: "B_1" });
	});

	it("is refused for a token of another audience, another deployment, or past its time", async () => {
		expect(refusal(await gitAccess(sources, plannerToken({}, "mcp")))).toEqual([
			401,
			"token-invalid",
		]);
		let elsewhere = new McpTokens(new Uint8Array(32).fill(8), ORIGIN);
		expect(refusal(
			await gitAccess(
				sources,
				elsewhere.mint({
					kind: "run",
					machineId: "M_1",
					documentId: "D_1",
					runId: "B_1",
					userId: "U_alice",
					expiresAt: NOW + 1000,
					machineToken,
				}, "git"),
			),
		)).toEqual([401, "token-invalid"]);
		let token = plannerToken();
		state.now = NOW + 900_000;
		expect(refusal(await gitAccess(sources, token))).toEqual([401, "token-invalid"]);
	});

	it("ends with its machine, its machine's token, or Chopin's leave for the machine to hold it", async () => {
		let token = plannerToken();
		state.machine = "replaced";
		expect(refusal(await gitAccess(sources, token))).toEqual([403, "machine-ended"]);
		state.machine = "revoked";
		expect(refusal(await gitAccess(sources, token))).toEqual([403, "machine-ended"]);
		state.machine = "live";
		state.may = false;
		expect(refusal(await gitAccess(sources, token))).toEqual([403, "launch-ended"]);
	});

	it("ends with its Planner credential or its run", async () => {
		let planner = plannerToken();
		let run = runToken();
		state.planner = false;
		expect(refusal(await gitAccess(sources, planner))).toEqual([403, "launch-ended"]);
		state.run = undefined;
		expect(refusal(await gitAccess(sources, run))).toEqual([403, "launch-ended"]);
		state.run = { starter: "U_alice", machineId: "M_2" };
		expect(refusal(await gitAccess(sources, run))).toEqual([403, "launch-ended"]);
		// A build back in the queue names no machine, and reaches nothing from the one it left.
		state.run = { starter: "U_alice", documentId: "D_1" };
		expect(refusal(await gitAccess(sources, run))).toEqual([403, "launch-ended"]);
		state.run = { starter: "U_mallory", machineId: "M_1" };
		expect(refusal(await gitAccess(sources, run))).toEqual([403, "launch-ended"]);
	});

	it("is refused for another document's or another person's claims on the same credential", async () => {
		expect(refusal(await gitAccess(sources, plannerToken({ documentId: "D_2" })))).toEqual([
			403,
			"launch-ended",
		]);
		expect(refusal(await gitAccess(sources, plannerToken({ userId: "U_mallory" })))).toEqual([
			403,
			"launch-ended",
		]);
	});

	it("ends when its document is archived or its person is no longer admitted, asked each time", async () => {
		let token = plannerToken();
		state.archived = true;
		expect(refusal(await gitAccess(sources, token))).toEqual([403, "document-archived"]);
		state.archived = false;
		for (let admitted of ["removed", "unconfirmed", "refused"] as const) {
			state.admitted = admitted;
			let decision = await gitAccess(sources, token);
			expect(refusal(decision)).toEqual([403, "not-admitted"]);
			expect(!decision.ok && decision.refusal.message).toContain("bob");
		}
		state.admitted = "admitted";
		expect((await gitAccess(sources, token)).ok).toBe(true);
	});

	it("ends when its person can no longer push to the repository, or GitHub no longer shows it", async () => {
		let token = plannerToken();
		state.role = "no-push";
		let decision = await gitAccess(sources, token);
		expect(refusal(decision)).toEqual([403, "repository-forbidden"]);
		expect(!decision.ok && decision.refusal.message).toBe(
			"bob can't push to octo-org/score, so their launch reaches it no more.",
		);
		state.role = "missing";
		expect(refusal(await gitAccess(sources, token))).toEqual([403, "repository-forbidden"]);
	});
});

describe("an installation token for the git proxy", () => {
	function app(overrides: Partial<GitHubApp> = {}) {
		let calls: string[] = [];
		let value = {
			installation: async () => ({
				id: "I_1",
				suspended: false,
				permissions: { contents: "write", metadata: "read" },
			}),
			repositoryByNodeId: async (_token: string, nodeId: string) =>
				nodeId === "R_kgDOscore" ? { databaseId: 101, fullName: "octo-org/score" } : undefined,
			tokenForRepositoryId: async (installation: string, id: number, permissions: unknown) => {
				calls.push(`token ${installation} ${id} ${JSON.stringify(permissions)}`);
				return { token: "ghs_minted", expiresAt: NOW + 3_600_000, permissions: {} };
			},
			revoke: async (token: string) => {
				calls.push(`revoke ${token}`);
			},
			...overrides,
		} as unknown as GitHubApp;
		return { value, calls };
	}

	function minter(github: GitHubApp | undefined) {
		return new AppInstallationTokens({
			access: token => gitAccess(sources, token),
			machineMay: async () => state.may,
			...(github ? { app: github } : {}),
			read: async (_owner, _name, operation) => operation("ghs_reader"),
			log: () => {},
			now: () => NOW,
		});
	}

	const read = { contents: "read", metadata: "read" } as const;

	async function refusedWith(promise: Promise<unknown>) {
		let error = await promise.then(() => undefined, (caught: unknown) => caught);
		expect(error).toBeInstanceOf(MintRefusal);
		return (error as MintRefusal).code;
	}

	it("is minted for the repository's numeric ID, found from its node ID, with the set asked for", async () => {
		let { value, calls } = app();
		let minted = await minter(value).mint({
			gitToken: plannerToken(),
			repositoryId: "R_kgDOscore",
			permissions: read,
		});
		expect(minted).toEqual({ token: "ghs_minted", expiresAt: NOW + 3_600_000 });
		expect(calls).toEqual(['token I_1 101 {"contents":"read","metadata":"read"}']);
	});

	it("is refused for another repository, a dead launch, a repository GitHub no longer shows, or without an App", async () => {
		let { value, calls } = app();
		expect(
			await refusedWith(
				minter(value).mint({
					gitToken: plannerToken(),
					repositoryId: "R_kgDOother",
					permissions: read,
				}),
			),
		).toBe("repository-forbidden");
		state.planner = false;
		expect(
			await refusedWith(
				minter(value).mint({
					gitToken: plannerToken(),
					repositoryId: "R_kgDOscore",
					permissions: read,
				}),
			),
		).toBe("launch-ended");
		state.planner = true;
		let hidden = app({ repositoryByNodeId: async () => undefined } as Partial<GitHubApp>);
		expect(
			await refusedWith(
				minter(hidden.value).mint({
					gitToken: plannerToken(),
					repositoryId: "R_kgDOscore",
					permissions: read,
				}),
			),
		).toBe("repository-forbidden");
		expect(
			await refusedWith(
				minter(undefined).mint({
					gitToken: plannerToken(),
					repositoryId: "R_kgDOscore",
					permissions: read,
				}),
			),
		).toBe("no-grant");
		let byNameOnly = app({ tokenForRepositoryId: undefined } as Partial<GitHubApp>);
		expect(
			await refusedWith(
				minter(byNameOnly.value).mint({
					gitToken: plannerToken(),
					repositoryId: "R_kgDOscore",
					permissions: read,
				}),
			),
		).toBe("no-grant");
		expect(calls).toEqual([]);
		expect(hidden.calls).toEqual([]);
	});

	it("is refused when its machine may no longer hold the launch's credentials, asked right before minting", async () => {
		let { value, calls } = app();
		let mints = new AppInstallationTokens({
			access: token => gitAccess(sources, token),
			machineMay: async () => false,
			app: value,
			read: async (_owner, _name, operation) => operation("ghs_reader"),
			log: () => {},
			now: () => NOW,
		});
		expect(
			await refusedWith(mints.mint({
				gitToken: plannerToken(),
				repositoryId: "R_kgDOscore",
				permissions: read,
			})),
		).toBe("launch-ended");
		expect(calls).toEqual([]);
	});

	it("is revoked, and refused, when its launch ends or its person loses access while GitHub mints it", async () => {
		for (
			let end of [
				() => {
					state.planner = false;
				},
				() => {
					state.role = "no-push";
				},
				() => {
					state.machine = "replaced";
				},
			]
		) {
			let { value, calls } = app({
				tokenForRepositoryId: async () => {
					calls.push("token");
					end();
					return { token: "ghs_minted", expiresAt: NOW + 3_600_000, permissions: {} };
				},
			} as Partial<GitHubApp>);
			let error = await minter(value).mint({
				gitToken: plannerToken(),
				repositoryId: "R_kgDOscore",
				permissions: read,
			}).catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(MintRefusal);
			expect(calls).toEqual(["token", "revoke ghs_minted"]);
			state.planner = true;
			state.role = "push";
			state.machine = "live";
		}
	});

	/**
	 * A minter whose last check, the machine's, runs `during` with this process's ends as it is asked:
	 * the machine still serves the document, so only what this process heard can tell.
	 */
	function heard(github: GitHubApp, during: (ends: IssuedTokens) => void) {
		let ends = issuedTokens({ revoke: async () => {}, live: async () => true });
		let asked = 0;
		let mints = new AppInstallationTokens({
			access: token => gitAccess(sources, token),
			machineMay: async () => {
				if (++asked === 2) during(ends);
				return true;
			},
			app: github,
			ends,
			read: async (_owner, _name, operation) => operation("ghs_reader"),
			log: () => {},
			now: () => NOW,
		});
		return { mints, ends };
	}

	it("is revoked, and refused, when this process hears its launch, machine or person end during its last check", async () => {
		let cases: Array<[string, () => string, (ends: IssuedTokens) => void]> = [
			["run taken from the machine", runToken, ends => ends.endedOn("B_1", "M_1")],
			["run stopped", runToken, ends => ends.ended("B_1")],
			["Planner withdrawn", plannerToken, ends => ends.plannerEnded("M_1", "D_1")],
			["person no longer vouched for", plannerToken, ends => ends.userEnded("U_bob")],
			["machine revoked", runToken, ends => ends.machineRevoked("M_1")],
			[
				"Planner placed for another person",
				plannerToken,
				ends =>
					ends.add({
						token: "ghs_carol",
						expiresAt: NOW + 3_600_000,
						machineId: "M_1",
						planner: "D_1",
						requester: "U_carol",
						user: "U_carol",
					}),
			],
		];
		for (let [, gitToken, end] of cases) {
			let { value, calls } = app();
			let { mints } = heard(value, end);
			expect(
				await refusedWith(
					mints.mint({ gitToken: gitToken(), repositoryId: "R_kgDOscore", permissions: read }),
				),
			).toBe("launch-ended");
			expect(calls).toEqual([
				'token I_1 101 {"contents":"read","metadata":"read"}',
				"revoke ghs_minted",
			]);
		}
	});

	it("is handed out when what this process hears during its last check is another launch's end, or its Planner's token renewed for the same person", async () => {
		let cases: Array<[() => string, (ends: IssuedTokens) => void]> = [
			[runToken, ends => ends.endedOn("B_1", "M_2")],
			[runToken, ends => ends.ended("B_2")],
			[plannerToken, ends => ends.plannerEnded("M_1", "D_2")],
			[plannerToken, ends => ends.userEnded("U_carol")],
			[
				plannerToken,
				ends =>
					ends.add({
						token: "ghs_bob",
						expiresAt: NOW + 3_600_000,
						machineId: "M_1",
						planner: "D_1",
						requester: "U_bob",
						user: "U_bob",
					}),
			],
		];
		for (let [gitToken, end] of cases) {
			let { value, calls } = app();
			let { mints } = heard(value, end);
			expect(
				await mints.mint({ gitToken: gitToken(), repositoryId: "R_kgDOscore", permissions: read }),
			).toEqual({ token: "ghs_minted", expiresAt: NOW + 3_600_000 });
			expect(calls).toEqual(['token I_1 101 {"contents":"read","metadata":"read"}']);
		}
	});
});
