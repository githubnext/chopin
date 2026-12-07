import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { AppSigner, ceiling, CEILINGS, SignerRefusal, within } from "./app-signer";

import type { AppPermissions } from "./app";
import type { LaunchKind } from "./app-signer";

const NOW = Date.parse("2026-12-05T12:00:00Z");
const SCORE = { id: "R_score", owner: "octo-org", name: "score" };

/** What the signer failed with; a test fails where it didn't fail. */
async function failure(promise: Promise<unknown>): Promise<SignerRefusal> {
	try {
		await promise;
	} catch (error) {
		return error as SignerRefusal;
	}
	throw new Error("expected a failure");
}

/** An App installed on octo-org/score, whose node ID GitHub numbers 4321, recording each call. */
function github(
	options: {
		installed?: boolean;
		suspended?: boolean;
		number?: number;
		canonicalName?: string | null;
	} = {},
) {
	let calls: string[] = [];
	/** The wall clock (`now`) and the monotonic clock (`steady`). */
	let clock = { now: NOW, steady: 0 };
	let minted = 0;
	return {
		calls,
		clock,
		app: {
			installation: async (owner: string, name: string) => {
				calls.push(`installation ${owner}/${name}`);
				return options.installed === false
					? undefined
					: { id: "77", suspended: !!options.suspended, permissions: {} };
			},
			repositoryNumber: async (
				installation: string,
				owner: string,
				name: string,
				nodeId: string,
			) => {
				calls.push(`number ${installation} ${owner}/${name} ${nodeId}`);
				return nodeId === "R_score" ? options.number ?? 4321 : undefined;
			},
			repositoryCanonicalName: async (
				installation: string,
				owner: string,
				name: string,
				nodeId: string,
			) => {
				calls.push(`canonical ${installation} ${owner}/${name} ${nodeId}`);
				if (options.canonicalName === null) return undefined;
				return nodeId === "R_score" ? options.canonicalName ?? `${owner}/${name}` : undefined;
			},
			writeToken: async (installation: string, repository: number, permissions: AppPermissions) => {
				calls.push(`token ${installation} ${repository} ${JSON.stringify(permissions)}`);
				await Bun.sleep(1);
				return { token: `ghs_${++minted}`, expiresAt: clock.now + 3_600_000, permissions };
			},
		},
	};
}

function signer(given = github(), workflowEdits = new Set<string>()) {
	return new AppSigner({
		app: given.app,
		workflowEdits: repository => workflowEdits.has(repository),
		clock: () => given.clock.now,
		monotonic: () => given.clock.steady,
	});
}

describe("the most each kind of launch's token may hold", () => {
	/** Each row: a kind, whether its repository's workflow edits are allowed, and its whole ceiling. */
	let rows: [LaunchKind, boolean, AppPermissions][] = [
		["git", false, { contents: "write", metadata: "read" }],
		["git", true, { contents: "write", metadata: "read", workflows: "write" }],
		["mcp", false, {
			pull_requests: "write",
			contents: "read",
			metadata: "read",
			actions: "read",
			checks: "read",
			statuses: "read",
		}],
		["mcp", true, {
			pull_requests: "write",
			contents: "read",
			metadata: "read",
			actions: "read",
			checks: "read",
			statuses: "read",
		}],
		["machine", false, {
			contents: "write",
			pull_requests: "write",
			metadata: "read",
			actions: "read",
			checks: "read",
			statuses: "read",
		}],
		["machine", true, {
			contents: "write",
			pull_requests: "write",
			metadata: "read",
			actions: "read",
			checks: "read",
			statuses: "read",
			workflows: "write",
		}],
	];

	for (let [kind, workflowEdits, whole] of rows) {
		it(`${kind}${workflowEdits ? ", with workflow edits allowed," : ""} mints its whole ceiling and nothing past it`, async () => {
			expect(ceiling(kind, workflowEdits)).toEqual(whole);
			let given = github();
			let edits = new Set(workflowEdits ? ["octo-org/score"] : []);
			expect((await signer(given, edits).mint({ kind, repository: SCORE }, whole)).permissions)
				.toEqual(
					whole,
				);
			// One more permission, one raised to write, or one asked past write, is refused before
			// GitHub is asked.
			let past: AppPermissions[] = [
				...Object.entries(whole).filter(([, level]) => level === "read").map(([name]) => ({
					...whole,
					[name]: "write" as const,
				})),
				...Object.entries(whole).filter(([, level]) => level === "write").map(([name]) => ({
					...whole,
					[name]: "admin" as "write",
				})),
				{ ...whole, administration: "read" },
				...(workflowEdits ? [] : [{ ...whole, workflows: "write" as const }]),
			];
			for (let permissions of past) {
				let refused = await failure(
					signer(given, edits).mint({ kind, repository: SCORE }, permissions),
				);
				expect(refused).toBeInstanceOf(SignerRefusal);
				expect(refused.reason).toBe("permissions-refused");
			}
			expect(given.calls.filter(call => call.startsWith("token"))).toHaveLength(1);
		});
	}

	it("refuses a token asked for no permissions, which GitHub would give every permission, and an unknown kind", async () => {
		let given = github();
		let empty = await failure(signer(given).mint({ kind: "git", repository: SCORE }, {}));
		expect(empty.reason).toBe("permissions-refused");
		expect(empty.message).toBe(
			"A git launch's token for octo-org/score must ask for its permissions.",
		);
		let unknown = await failure(
			signer(given).mint({ kind: "admin" as LaunchKind, repository: SCORE }, { metadata: "read" }),
		);
		expect(unknown.reason).toBe("permissions-refused");
		expect(given.calls).toEqual([]);
	});

	it("is one table, and `within` reads it level by level", () => {
		expect(Object.keys(CEILINGS).sort()).toEqual(["git", "machine", "mcp"]);
		expect(within({ contents: "read" }, { contents: "write" })).toBe(true);
		expect(within({ contents: "write" }, { contents: "read" })).toBe(false);
		expect(within({ issues: "read" }, { contents: "write" })).toBe(false);
		expect(within({ contents: "admin" as "write" }, { contents: "write" })).toBe(false);
	});
});

describe("a launch's installation token", () => {
	it("is minted for the repository Chopin recorded, by GitHub's number for its node ID", async () => {
		let given = github();
		let token = await signer(given).mint({ kind: "git", repository: SCORE }, {
			contents: "write",
			metadata: "read",
		});
		expect(token.token).toBe("ghs_1");
		expect(given.calls).toEqual([
			"installation octo-org/score",
			"number 77 octo-org/score R_score",
			'token 77 4321 {"contents":"write","metadata":"read"}',
		]);
	});

	it("is refused where GitHub's repository by that name no longer has the recorded node ID, and asked again next time", async () => {
		let given = github();
		let moved = { ...SCORE, id: "R_replaced" };
		let first = await failure(
			signer(given).mint({ kind: "git", repository: moved }, { contents: "read" }),
		);
		expect(first.reason).toBe("repository-not-found");
		expect(first.message).toBe(
			"GitHub's octo-org/score isn't the repository Chopin recorded: it was deleted, or its name now "
				+ "belongs to another repository.",
		);
		let again = signer(given);
		await failure(again.mint({ kind: "git", repository: moved }, { contents: "read" }));
		await failure(again.mint({ kind: "git", repository: moved }, { contents: "read" }));
		expect(given.calls.filter(call => call.startsWith("number"))).toHaveLength(3);
		expect(given.calls.filter(call => call.startsWith("token"))).toHaveLength(0);
	});

	it("refuses workflows when the repository's current canonical GitHub name is renamed or unconfirmed", async () => {
		let renamed = github({ canonicalName: "octo-org/renamed" });
		let refusedRenamed = await failure(
			signer(renamed, new Set(["octo-org/score"])).mint(
				{ kind: "git", repository: SCORE },
				{ contents: "write", metadata: "read", workflows: "write" },
			),
		);
		expect(refusedRenamed.reason).toBe("permissions-refused");
		expect(renamed.calls.filter(call => call.startsWith("token"))).toHaveLength(0);

		let unconfirmed = github({ canonicalName: null });
		let refusedUnconfirmed = await failure(
			signer(unconfirmed, new Set(["octo-org/score"])).mint(
				{ kind: "git", repository: SCORE },
				{ contents: "write", metadata: "read", workflows: "write" },
			),
		);
		expect(refusedUnconfirmed.reason).toBe("permissions-refused");
		expect(unconfirmed.calls.filter(call => call.startsWith("token"))).toHaveLength(0);
	});

	it("is refused where the App isn't installed, or its installation is suspended", async () => {
		for (let options of [{ installed: false }, { suspended: true }]) {
			let refused = await failure(
				signer(github(options)).mint({ kind: "git", repository: SCORE }, { contents: "read" }),
			);
			expect(refused.reason).toBe("app-not-installed");
			expect(refused.message).toBe("Chopin's GitHub App isn't installed on octo-org/score.");
		}
	});

	it("for mcp launches is minted once however many ask, reused until five minutes before it expires", async () => {
		let given = github();
		let signs = signer(given);
		let asked = { pull_requests: "write", metadata: "read" } as const;
		let tokens = await Promise.all([
			signs.mint({ kind: "mcp", repository: SCORE }, asked),
			signs.mint({ kind: "mcp", repository: SCORE }, { metadata: "read", pull_requests: "write" }),
		]);
		expect(tokens.map(token => token.token)).toEqual(["ghs_1", "ghs_1"]);
		// Other permissions are another token.
		expect((await signs.mint({ kind: "mcp", repository: SCORE }, { pull_requests: "read" })).token)
			.toBe("ghs_2");
		given.clock.now += 54 * 60_000;
		expect((await signs.mint({ kind: "mcp", repository: SCORE }, asked)).token).toBe("ghs_1");
		given.clock.now += 2 * 60_000;
		expect((await signs.mint({ kind: "mcp", repository: SCORE }, asked)).token).toBe("ghs_3");
		// GitHub's number for the repository was asked once.
		expect(given.calls.filter(call => call.startsWith("number"))).toHaveLength(1);
	});

	it("for mcp launches is minted again five minutes before it expires when the wall clock is set back an hour, or across a suspend, which only the wall clock counts", async () => {
		for (let how of ["set back", "suspend"] as const) {
			let given = github();
			let signs = signer(given);
			let asked = { pull_requests: "write", metadata: "read" } as const;
			let pass = (ms: number) => {
				given.clock.now += ms;
				if (how === "set back") given.clock.steady += ms;
			};
			expect((await signs.mint({ kind: "mcp", repository: SCORE }, asked)).token).toBe("ghs_1");
			if (how === "set back") given.clock.now -= 60 * 60_000;
			pass(55 * 60_000 - 1);
			expect([how, (await signs.mint({ kind: "mcp", repository: SCORE }, asked)).token]).toEqual([
				how,
				"ghs_1",
			]);
			pass(1);
			expect([how, (await signs.mint({ kind: "mcp", repository: SCORE }, asked)).token]).toEqual([
				how,
				"ghs_2",
			]);
		}
	});

	it("for mcp launches hands nobody a shared token that came back too late to share, minting one now instead", async () => {
		let given = github();
		let writeToken = given.app.writeToken;
		let first = true;
		given.app.writeToken = async (installation, repository, permissions) => {
			let token = await writeToken(installation, repository, permissions);
			// GitHub answered at once, and its answer arrived after a 56-minute suspend.
			if (first) given.clock.now += 56 * 60_000;
			first = false;
			return token;
		};
		let signs = signer(given);
		let asked = { pull_requests: "write", metadata: "read" } as const;
		let tokens = await Promise.all([
			signs.mint({ kind: "mcp", repository: SCORE }, asked),
			signs.mint({ kind: "mcp", repository: SCORE }, asked),
		]);
		expect(tokens.map(token => token.token)).toEqual(["ghs_2", "ghs_2"]);
		// The one minted in its place is shared from then on, until five minutes before it expires.
		given.clock.steady += 54 * 60_000;
		given.clock.now += 54 * 60_000;
		expect((await signs.mint({ kind: "mcp", repository: SCORE }, asked)).token).toBe("ghs_2");
		given.clock.steady += 2 * 60_000;
		given.clock.now += 2 * 60_000;
		expect((await signs.mint({ kind: "mcp", repository: SCORE }, asked)).token).toBe("ghs_3");
	});

	it("for mcp launches hands out nothing when the token asked for again also came back too late, and asks afresh next time", async () => {
		let given = github();
		let writeToken = given.app.writeToken;
		let late = 2;
		given.app.writeToken = async (installation, repository, permissions) => {
			let token = await writeToken(installation, repository, permissions);
			// GitHub answered at once, and its answer arrived after a 56-minute suspend, twice.
			if (late-- > 0) given.clock.now += 56 * 60_000;
			return token;
		};
		let signs = signer(given);
		let asked = { pull_requests: "write", metadata: "read" } as const;
		let waiting = [
			signs.mint({ kind: "mcp", repository: SCORE }, asked),
			signs.mint({ kind: "mcp", repository: SCORE }, asked),
		];
		for (let each of waiting) {
			let error = await each.then(() => undefined, (err: unknown) => err);
			expect(error).toMatchObject({
				status: 503,
				message: "GitHub's installation token came back too late to use, twice. Try again.",
			});
		}
		expect((await signs.mint({ kind: "mcp", repository: SCORE }, asked)).token).toBe("ghs_3");
	});

	it("for a git launch is minted anew each time: the git proxy keeps its own, and asks again once GitHub stops taking one", async () => {
		let given = github();
		let signs = signer(given);
		let asked = { contents: "read", metadata: "read" } as const;
		let tokens = await Promise.all([
			signs.mint({ kind: "git", repository: SCORE }, asked),
			signs.mint({ kind: "git", repository: SCORE }, asked),
		]);
		expect(new Set(tokens.map(token => token.token)).size).toBe(2);
		expect((await signs.mint({ kind: "git", repository: SCORE }, asked)).token).toBe("ghs_3");
	});

	it("for mcp launches is minted anew once GitHub stopped accepting the one shared, for that repository only", async () => {
		let given = github();
		let signs = signer(given);
		let asked = { pull_requests: "write" } as const;
		expect((await signs.mint({ kind: "mcp", repository: SCORE }, asked)).token).toBe("ghs_1");
		signs.forget("R_elsewhere");
		expect((await signs.mint({ kind: "mcp", repository: SCORE }, asked)).token).toBe("ghs_1");
		signs.forget(SCORE.id);
		expect((await signs.mint({ kind: "mcp", repository: SCORE }, asked)).token).toBe("ghs_2");
	});

	it("for a machine is minted anew each time: its launch's end revokes it", async () => {
		let given = github();
		let signs = signer(given);
		let asked = { contents: "write", metadata: "read" } as const;
		let tokens = await Promise.all([
			signs.mint({ kind: "machine", repository: SCORE }, asked),
			signs.mint({ kind: "machine", repository: SCORE }, asked),
		]);
		expect(new Set(tokens.map(token => token.token)).size).toBe(2);
	});

	it("isn't kept when minting it failed", async () => {
		let given = github();
		let failing = true;
		let app = {
			...given.app,
			writeToken: async (installation: string, repository: number, permissions: AppPermissions) => {
				if (failing) throw new Error("GitHub API is unavailable");
				return given.app.writeToken(installation, repository, permissions);
			},
		};
		let signs = new AppSigner({ app, workflowEdits: () => false, clock: () => given.clock.now });
		await expect(signs.mint({ kind: "git", repository: SCORE }, { contents: "read" })).rejects
			.toThrow(
				"GitHub API is unavailable",
			);
		failing = false;
		expect((await signs.mint({ kind: "git", repository: SCORE }, { contents: "read" })).token).toBe(
			"ghs_1",
		);
	});
});

describe("tokens that can write", () => {
	it("are minted nowhere in the server but the signer", () => {
		let root = join(import.meta.dir, "..");
		let callers: string[] = [];
		let walk = (dir: string) => {
			for (let entry of readdirSync(dir)) {
				let path = join(dir, entry);
				if (statSync(path).isDirectory()) walk(path);
				else if (
					path.endsWith(".ts") && !path.endsWith(".test.ts") && !path.includes(".test-fixtures")
					&& /\.writeToken\(/.test(readFileSync(path, "utf8"))
				) callers.push(relative(root, path));
			}
		};
		walk(root);
		expect(callers).toEqual(["github/app-signer.ts"]);
	});

	it("are asked of GitHub in one place in the server, which checks every answer", () => {
		let root = join(import.meta.dir, "..");
		let asks: string[] = [];
		let walk = (dir: string) => {
			for (let entry of readdirSync(dir)) {
				let path = join(dir, entry);
				if (statSync(path).isDirectory()) walk(path);
				else if (
					path.endsWith(".ts") && !path.endsWith(".test.ts") && !path.includes(".test-fixtures")
				) {
					let count = readFileSync(path, "utf8").split("/access_tokens").length - 1;
					for (let n = 0; n < count; n++) asks.push(relative(root, path));
				}
			}
		};
		walk(root);
		// GitHubAppClient's one private mint, which every token, read or write, goes through.
		expect(asks).toEqual(["github/app.ts"]);
	});
});
