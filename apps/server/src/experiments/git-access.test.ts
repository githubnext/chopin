import { beforeEach, describe, expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";

import { MachineError } from "../auth/machines";
import { AppInstallationTokens, gitAccess, type GitAccessSources, MintRefusal } from "./git-access";
import { ProxyInstallationTokens } from "../git-proxy/installation-tokens";
import { type IssuedTokens, issuedTokens } from "./issued-tokens";
import { credentialDigest, McpTokens } from "./mcp-token";
import type { AccessDecision } from "../git-proxy/access";
import { GitHubAppClient } from "../github/app";
import { fileAppKey } from "../github/app-key";
import { AppSigner } from "../github/app-signer";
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
	run: { starter: string; documentId?: string; machineId?: string; attempt?: number } | undefined;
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

	it("reaches its repository only while its run is at the attempt it was minted for", async () => {
		let first = runToken({ attempt: 1 });
		let earlier = runToken();
		state.run = { starter: "U_alice", documentId: "D_1", machineId: "M_1", attempt: 1 };
		expect((await gitAccess(sources, first)).ok).toBe(true);
		// One minted before attempts were named stands for the run's first attempt.
		expect((await gitAccess(sources, earlier)).ok).toBe(true);
		// The run is retried under its ID, on the same machine, for the same person.
		state.run = { ...state.run, attempt: 2 };
		expect(refusal(await gitAccess(sources, first))).toEqual([403, "launch-ended"]);
		expect(refusal(await gitAccess(sources, earlier))).toEqual([403, "launch-ended"]);
		expect((await gitAccess(sources, runToken({ attempt: 2 }))).ok).toBe(true);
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
			// GitHub's number for the repository while its node ID is the one asked about.
			repositoryNumber: async (
				_installation: string,
				_owner: string,
				_name: string,
				node: string,
			) => node === "R_kgDOscore" ? 101 : undefined,
			writeToken: async (installation: string, id: number, permissions: unknown) => {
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

	/** The signer as the server has it, over `github`: a token it shares, it shares between asks. */
	function signer(github: GitHubApp) {
		return new AppSigner({ app: github, workflowEdits: () => false, clock: () => NOW });
	}

	function minter(github: GitHubApp | undefined) {
		return new AppInstallationTokens({
			access: token => gitAccess(sources, token),
			machineMay: async () => state.may,
			...(github ? { app: github, signer: signer(github) } : {}),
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
		let hidden = app({ repositoryNumber: async () => undefined } as Partial<GitHubApp>);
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
		// An App without the signer mints nothing.
		let unsigned = new AppInstallationTokens({
			access: token => gitAccess(sources, token),
			machineMay: async () => state.may,
			app: value,
			log: () => {},
			now: () => NOW,
		});
		expect(
			await refusedWith(
				unsigned.mint({ gitToken: plannerToken(), repositoryId: "R_kgDOscore", permissions: read }),
			),
		).toBe("no-grant");
		expect(calls).toEqual([]);
		expect(hidden.calls).toEqual([]);
	});

	it("is minted anew for each ask, so a token GitHub stopped taking is never handed out again", async () => {
		let minted = 0;
		let { value, calls } = app({
			writeToken: async () => {
				calls.push("token");
				return { token: `ghs_${++minted}`, expiresAt: NOW + 3_600_000, permissions: {} };
			},
		} as Partial<GitHubApp>);
		let mints = minter(value);
		// The proxy's own cache, as it runs: it keeps a token for its person, and drops it once GitHub
		// answers 401, as the proxy does, then asks the server again.
		let proxy = new ProxyInstallationTokens(
			{
				post: async (_path: string, body: unknown) => {
					let wire = body as { token: string; repositoryId: string };
					let minted = await mints.mint({
						gitToken: wire.token,
						repositoryId: wire.repositoryId,
						permissions: read,
					});
					return { status: 200, body: minted };
				},
			} as unknown as ConstructorParameters<typeof ProxyInstallationTokens>[0],
			() => NOW,
		);
		let ask = { gitToken: plannerToken(), repositoryId: "R_kgDOscore", userId: "U_bob" };
		let first = await proxy.get({ ...ask, permissions: "read" });
		expect((await proxy.get({ ...ask, permissions: "read" })).token).toBe(first.token);
		proxy.forget("R_kgDOscore");
		let second = await proxy.get({ ...ask, permissions: "read" });
		expect(second.token).not.toBe(first.token);
		expect(calls.filter(call => call === "token")).toHaveLength(2);
	});

	it("is refused when its machine may no longer hold the launch's credentials, asked right before minting", async () => {
		let { value, calls } = app();
		let mints = new AppInstallationTokens({
			access: token => gitAccess(sources, token),
			machineMay: async () => false,
			app: value,
			signer: signer(value),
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
				writeToken: async () => {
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
			signer: signer(github),
			ends,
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

/** GitHub's answer with `value` as its JSON body. */
function json(value: unknown, status = 200) {
	return Response.json(value, { status });
}

describe("an installation token for the git proxy, as GitHub answers", () => {
	let { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

	/**
	 * The proxy's minter over the real App client, with GitHub answering the token asked for by the
	 * repository's number with `answer`; every token given back is recorded.
	 */
	function minter(answer: Record<string, unknown>) {
		let revoked: string[] = [];
		let fetch = async (input: string | URL | Request, init?: RequestInit) => {
			let url = new URL(String(input));
			let method = init?.method ?? "GET";
			let bearer = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "");
			let body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
			let route = `${method} ${url.pathname}`;
			if (route === "GET /repos/octo-org/score/installation") {
				return json({
					id: 77,
					suspended_at: null,
					permissions: { contents: "write", metadata: "read" },
				});
			}
			if (route === "POST /app/installations/77/access_tokens" && body.repository_ids) {
				return json({ token: "ghs_git", ...answer }, 201);
			}
			if (route === "POST /app/installations/77/access_tokens") {
				return json({
					token: "ghs_reader",
					expires_at: new Date(NOW + 3_600_000).toISOString(),
					permissions: { metadata: "read", ...body.permissions as object },
					repositories: [{ id: 101, name: "score" }],
				}, 201);
			}
			if (route === "GET /repos/octo-org/score") return json({ id: 101, node_id: "R_kgDOscore" });
			if (route === "POST /graphql") {
				return json({
					data: { node: { id: "R_kgDOscore", databaseId: 101, nameWithOwner: "octo-org/score" } },
				});
			}
			if (route === "DELETE /installation/token") {
				revoked.push(bearer ?? "");
				return new Response(null, { status: 204 });
			}
			return json({ message: "Not Found" }, 404);
		};
		let app = new GitHubAppClient(
			{ id: "4242", key: fileAppKey(privateKey) },
			{ fetch, api: "https://api.github.test", clock: () => NOW },
		);
		let mints = new AppInstallationTokens({
			access: token => gitAccess(sources, token),
			machineMay: async () => state.may,
			app,
			signer: new AppSigner({ app, workflowEdits: () => false, clock: () => NOW }),
			log: () => {},
			now: () => NOW,
		});
		return { mints, revoked };
	}

	const read = { contents: "read", metadata: "read" } as const;
	const exact = {
		expires_at: new Date(NOW + 3_600_000).toISOString(),
		permissions: { contents: "read", metadata: "read" },
		repositories: [{ id: 101 }],
	};

	it("is handed out when GitHub's answer is exactly the token asked for", async () => {
		let { mints, revoked } = minter(exact);
		expect(
			await mints.mint({
				gitToken: plannerToken(),
				repositoryId: "R_kgDOscore",
				permissions: read,
			}),
		).toEqual({ token: "ghs_git", expiresAt: NOW + 3_600_000 });
		expect(revoked).not.toContain("ghs_git");
	});

	it("is given back, and handed to no one, when GitHub grants less than asked, nothing, or no usable expiry", async () => {
		for (
			let [what, change] of [
				["a narrower grant", { permissions: { metadata: "read" } }],
				["an empty grant", { permissions: {} }],
				["no usable expiry", { expires_at: "soon" }],
			] as const
		) {
			let { mints, revoked } = minter({ ...exact, ...change });
			let error = await mints.mint({
				gitToken: plannerToken(),
				repositoryId: "R_kgDOscore",
				permissions: read,
			}).then(() => undefined, (caught: unknown) => caught);
			expect(error, what).toBeInstanceOf(Error);
			expect(revoked, what).toContain("ghs_git");
		}
	});
});

describe("git access metadata and write installation tokens", () => {
	it("carries readOnly for prototype runs, validated baseBranch, and workflowEdits from Chopin records", async () => {
		let enriched: GitAccessSources = {
			...sources,
			run: async id =>
				id === "B_1"
					? {
						kind: "spike",
						starter: "U_alice",
						documentId: "D_1",
						machineId: "M_1",
						baseBranch: "release/1.0",
					}
					: undefined,
			baseBranch: async () => "refs/pull/42/head",
			workflowEdits: repo => repo === "octo-org/score",
		};
		let spike = await gitAccess(enriched, runToken());
		expect(spike).toEqual({
			ok: true,
			context: {
				launch: { kind: "run", runId: "B_1" },
				machineId: "M_1",
				userId: "U_alice",
				documentId: "D_1",
				repository: { id: "R_kgDOscore", owner: "octo-org", name: "score" },
				readOnly: true,
				baseBranch: "release/1.0",
				workflowEdits: true,
			},
		});
		// A baseBranch with a refs/ prefix is never accepted as a branch name.
		let planner = await gitAccess(enriched, plannerToken());
		expect(planner.ok && planner.context.baseBranch).toBeUndefined();
		expect(planner.ok && planner.context.readOnly).toBeUndefined();
		expect(planner.ok && planner.context.workflowEdits).toBe(true);
	});

	it("refuses write tokens for prototype runs, and grants workflows only when allowed and installed", async () => {
		let { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
		let askedPermissions: Record<string, string>[] = [];
		let installationPermissions: Record<string, string> = {
			contents: "write",
			metadata: "read",
			workflows: "write",
		};
		let workflowAllowed = new Set<string>();
		let canonicalRepoBody: { status: number; body: unknown } = {
			status: 200,
			body: { id: 101, node_id: "R_kgDOscore", full_name: "octo-org/score" },
		};
		let runKind: "build" | "spike" = "spike";
		let fetch = async (input: string | URL | Request, init?: RequestInit) => {
			let url = new URL(
				typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
			);
			let method = init?.method ?? "GET";
			let body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
			let route = `${method} ${url.pathname}`;
			if (route === "GET /repos/octo-org/score/installation") {
				return json({ id: 77, suspended_at: null, permissions: installationPermissions });
			}
			if (route === "POST /app/installations/77/access_tokens" && body.repository_ids) {
				let perms = body.permissions as Record<string, string>;
				askedPermissions.push(perms);
				return json({
					token: "ghs_write",
					expires_at: new Date(NOW + 3_600_000).toISOString(),
					permissions: perms,
					repositories: [{ id: 101 }],
				}, 201);
			}
			if (route === "POST /app/installations/77/access_tokens") {
				return json({
					token: "ghs_reader",
					expires_at: new Date(NOW + 3_600_000).toISOString(),
					permissions: { metadata: "read", ...body.permissions as object },
					repositories: [{ id: 101, name: "score" }],
				}, 201);
			}
			if (route === "GET /repos/octo-org/score") {
				return json(canonicalRepoBody.body, canonicalRepoBody.status);
			}
			if (route === "DELETE /installation/token") return new Response(null, { status: 204 });
			return json({ message: "Not Found" }, 404);
		};
		let isWorkflowAllowed = (repo: string) => workflowAllowed.has(repo.toLowerCase());
		let app = new GitHubAppClient(
			{ id: "4242", key: fileAppKey(privateKey) },
			{ fetch, api: "https://api.github.test", clock: () => NOW },
		);
		let accessSources: GitAccessSources = {
			...sources,
			run: async id =>
				id === "B_1"
					? { kind: runKind, starter: "U_alice", documentId: "D_1", machineId: "M_1" }
					: undefined,
			workflowEdits: isWorkflowAllowed,
		};
		let mints = new AppInstallationTokens({
			access: token => gitAccess(accessSources, token),
			machineMay: async () => state.may,
			workflowEdits: isWorkflowAllowed,
			app,
			signer: new AppSigner({ app, workflowEdits: isWorkflowAllowed, clock: () => NOW }),
			log: () => {},
			now: () => NOW,
		});
		let write = { contents: "write", metadata: "read" } as const;

		// Prototype (spike) run cannot mint write token.
		await expect(
			mints.mint({ gitToken: runToken(), repositoryId: "R_kgDOscore", permissions: write }),
		).rejects.toMatchObject({ status: 403, code: "read-only-run" });

		// Build run on unlisted repository gets contents:write without workflows.
		runKind = "build";
		let unlisted = await mints.mint({
			gitToken: runToken(),
			repositoryId: "R_kgDOscore",
			permissions: write,
		});
		expect(unlisted).toEqual({ token: "ghs_write", expiresAt: NOW + 3_600_000 });
		expect(askedPermissions.at(-1)).toEqual({ contents: "write", metadata: "read" });

		// Listed repository whose current canonical GitHub name matches gets workflows:write in one lookup.
		workflowAllowed.add("octo-org/score");
		let canonicalCalls = 0;
		let countingFetch = async (input: string | URL | Request, init?: RequestInit) => {
			let url = new URL(
				typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
			);
			if ((init?.method ?? "GET") === "GET" && url.pathname === "/repos/octo-org/score") {
				canonicalCalls++;
			}
			return fetch(input, init);
		};
		let countingApp = new GitHubAppClient(
			{ id: "4242", key: fileAppKey(privateKey) },
			{ fetch: countingFetch, api: "https://api.github.test", clock: () => NOW },
		);
		let countingMints = new AppInstallationTokens({
			access: token => gitAccess(accessSources, token),
			machineMay: async () => state.may,
			workflowEdits: isWorkflowAllowed,
			app: countingApp,
			signer: new AppSigner({
				app: countingApp,
				workflowEdits: isWorkflowAllowed,
				clock: () => NOW,
			}),
			log: () => {},
			now: () => NOW,
		});
		// Prime repositoryNumber cache first with a baseline read, then test write canonical lookup count.
		await countingMints.mint({
			gitToken: runToken(),
			repositoryId: "R_kgDOscore",
			permissions: { contents: "read", metadata: "read" },
		});
		canonicalCalls = 0;
		let listed = await countingMints.mint({
			gitToken: runToken(),
			repositoryId: "R_kgDOscore",
			permissions: write,
		});
		expect(listed).toEqual({
			token: "ghs_write",
			expiresAt: NOW + 3_600_000,
			workflowEdits: true,
		});
		expect(canonicalCalls).toBe(1);
		expect(askedPermissions.at(-1)).toEqual({
			contents: "write",
			metadata: "read",
			workflows: "write",
		});

		// Renamed repository on GitHub (canonical full_name is not listed) omits workflows:write.
		canonicalRepoBody = {
			status: 200,
			body: { id: 101, node_id: "R_kgDOscore", full_name: "octo-org/renamed" },
		};
		let renamed = await mints.mint({
			gitToken: runToken(),
			repositoryId: "R_kgDOscore",
			permissions: write,
		});
		expect(renamed).toEqual({ token: "ghs_write", expiresAt: NOW + 3_600_000 });
		expect(askedPermissions.at(-1)).toEqual({ contents: "write", metadata: "read" });

		// Missing canonical full_name or failed canonical lookup omits workflows:write (fail closed).
		canonicalRepoBody = { status: 200, body: { id: 101, node_id: "R_kgDOscore" } };
		let missingName = await mints.mint({
			gitToken: runToken(),
			repositoryId: "R_kgDOscore",
			permissions: write,
		});
		expect(missingName).toEqual({ token: "ghs_write", expiresAt: NOW + 3_600_000 });
		expect(askedPermissions.at(-1)).toEqual({ contents: "write", metadata: "read" });

		canonicalRepoBody = { status: 500, body: { message: "boom" } };
		let failedLookup = await mints.mint({
			gitToken: runToken(),
			repositoryId: "R_kgDOscore",
			permissions: write,
		});
		expect(failedLookup).toEqual({ token: "ghs_write", expiresAt: NOW + 3_600_000 });
		expect(askedPermissions.at(-1)).toEqual({ contents: "write", metadata: "read" });

		// Listed repository whose installation lacks workflows:write still mints without workflows.
		canonicalRepoBody = {
			status: 200,
			body: { id: 101, node_id: "R_kgDOscore", full_name: "octo-org/score" },
		};
		installationPermissions = { contents: "write", metadata: "read" };
		let appNoWf = new GitHubAppClient(
			{ id: "4242", key: fileAppKey(privateKey) },
			{ fetch, api: "https://api.github.test", clock: () => NOW },
		);
		let mintsNoWf = new AppInstallationTokens({
			access: token => gitAccess(accessSources, token),
			machineMay: async () => state.may,
			workflowEdits: isWorkflowAllowed,
			app: appNoWf,
			signer: new AppSigner({ app: appNoWf, workflowEdits: isWorkflowAllowed, clock: () => NOW }),
			log: () => {},
			now: () => NOW,
		});
		let noWf = await mintsNoWf.mint({
			gitToken: runToken(),
			repositoryId: "R_kgDOscore",
			permissions: write,
		});
		expect(noWf).toEqual({ token: "ghs_write", expiresAt: NOW + 3_600_000 });
		expect(askedPermissions.at(-1)).toEqual({ contents: "write", metadata: "read" });
	});
});
