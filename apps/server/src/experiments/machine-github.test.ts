import { describe, expect, it } from "bun:test";
import { ExperimentError } from "@chopin/experiment";

import { GITHUB_TOKEN_FRESH_MS, launchGitHubToken, machineGitHubToken } from "./machine-github";
import type { IssuedToken } from "./issued-tokens";
import { MachineError } from "../auth/machines";

import type { InstalledRepository } from "../github/client";
import type { StoredMachine } from "../storage/model";
import type { CredentialPurpose } from "./machine-may";

const MACHINE = { id: "M_1", owner: { kind: "user", userId: "U_1" } } as StoredMachine;
const NOW = new Date("2026-10-14T12:00:00Z");

/** A machine whose grant expires `left` ms from now and refreshes to a token good for 8 hours. */
function machines(left: number) {
	let grant = { token: "ghu_current", expiresAt: new Date(NOW.getTime() + left) };
	let refreshed = 0;
	return {
		refreshed: () => refreshed,
		current: async () => MACHINE,
		use: <T>(_machine: StoredMachine, operation: (token: string) => Promise<T>) =>
			operation(grant.token),
		access: async (_machine: StoredMachine, rejected?: string) => {
			if (rejected === grant.token) {
				refreshed++;
				grant = { token: "ghu_refreshed", expiresAt: new Date(NOW.getTime() + 8 * 3_600_000) };
			}
			return grant;
		},
	};
}

function installed(
	push: boolean,
	writable?: { contents: boolean; pullRequests: boolean },
): InstalledRepository {
	return {
		repository: { fullName: "octo-org/score", permissions: { pull: true, push, admin: false } },
		installation: { id: "1", ...(writable ? { writable } : {}) },
	} as InstalledRepository;
}

async function refused(promise: Promise<unknown>) {
	let error = await promise.then(() => undefined, (caught: unknown) => caught);
	expect(error).toBeInstanceOf(ExperimentError);
	return error as ExperimentError;
}

describe("a machine's GitHub token", () => {
	it("goes out for a repository its owner can push to through an App that can write", async () => {
		let held = machines(2 * 3_600_000);
		let asked: string[] = [];
		let token = await machineGitHubToken(
			{
				machines: held,
				github: {
					installedRepository: async (token: string, owner: string, name: string) => {
						asked.push(`${token} ${owner}/${name}`);
						return installed(true, { contents: true, pullRequests: true });
					},
				},
				clock: () => NOW,
			},
			MACHINE,
			"octo-org/score",
		);
		expect(token).toEqual({ token: "ghu_current", expiresAt: NOW.getTime() + 2 * 3_600_000 });
		expect(asked).toEqual(["ghu_current octo-org/score"]);
		expect(held.refreshed()).toBe(0);
	});

	it("is refreshed first when it would expire within half an hour", async () => {
		let held = machines(GITHUB_TOKEN_FRESH_MS - 60_000);
		let token = await machineGitHubToken(
			{
				machines: held,
				github: {
					installedRepository: async () => installed(true, { contents: true, pullRequests: true }),
				},
				clock: () => NOW,
			},
			MACHINE,
			"octo-org/score",
		);
		expect(token.token).toBe("ghu_refreshed");
		expect(held.refreshed()).toBe(1);
	});

	it("is refused when the App can't write contents and pull requests, or nobody says", async () => {
		for (
			let writable of [
				{ contents: true, pullRequests: false },
				{ contents: false, pullRequests: true },
				undefined,
			]
		) {
			let error = await refused(machineGitHubToken(
				{
					machines: machines(3_600_000),
					github: { installedRepository: async () => installed(true, writable) },
					clock: () => NOW,
				},
				MACHINE,
				"octo-org/score",
			));
			expect(error.code).toBe("app-cannot-push");
			expect(error.message).toContain("octo-org/score");
		}
	});

	it("is refused when the owner can't push or the App isn't installed there", async () => {
		for (let answer of [installed(false, { contents: true, pullRequests: true }), undefined]) {
			let error = await refused(machineGitHubToken(
				{
					machines: machines(3_600_000),
					github: { installedRepository: async () => answer },
					clock: () => NOW,
				},
				MACHINE,
				"octo-org/score",
			));
			expect(error.code).toBe("repository-forbidden");
		}
	});

	it("goes nowhere when GitHub can't be asked", async () => {
		let failure = new Error("GitHub is down");
		let error = await machineGitHubToken(
			{
				machines: machines(3_600_000),
				github: {
					installedRepository: async () => {
						throw failure;
					},
				},
				clock: () => NOW,
			},
			MACHINE,
			"octo-org/score",
		).catch((caught: unknown) => caught);
		expect(error).toBe(failure);
	});
});

describe("an App installation token for a launch on a machine", () => {
	const BOT = { login: "chopin-test[bot]", id: 900, nodeId: "BOT_900" };
	const PEOPLE: Record<string, { login: string; id: number; nodeId: string; name?: string }> = {
		alice: { login: "alice", id: 11, nodeId: "U_alice", name: "Alice Example" },
		bob: { login: "bob", id: 12, nodeId: "U_bob" },
	};

	/** A GitHub App whose installation on octo-org/score has `permissions`, and who can push there. */
	function app(
		permissions: Record<string, string> = {
			contents: "write",
			pull_requests: "write",
			metadata: "read",
		},
		pushers = new Set(["alice"]),
	) {
		let calls: string[] = [];
		let revoked: string[] = [];
		let minted = 0;
		return {
			calls,
			revoked,
			installation: async (owner: string, name: string) => {
				calls.push(`installation ${owner}/${name}`);
				return owner === "octo-org" && name === "score"
					? { id: "77", suspended: false, permissions }
					: undefined;
			},
			token: async (installation: string, name: string, wanted: Record<string, string>) => {
				calls.push(`token ${installation} ${name} ${JSON.stringify(wanted)}`);
				minted++;
				return {
					token: `ghs_${minted}`,
					expiresAt: NOW.getTime() + 3_600_000,
					permissions: wanted,
				};
			},
			revoke: async (token: string) => {
				revoked.push(token);
			},
			account: async (token: string, login: string) => {
				calls.push(`account ${token} ${login}`);
				return login === BOT.login ? BOT : PEOPLE[login];
			},
			canPush: async (token: string, owner: string, name: string, login: string) => {
				calls.push(`canPush ${token} ${owner}/${name} ${login}`);
				return pushers.has(login);
			},
			repositoryFor: async () => undefined,
			memberOf: async () => undefined,
		};
	}

	function deps(
		github: ReturnType<typeof app> | undefined,
		options: {
			run?: { kind: "build" | "investigation" | "spike"; starter: string; machineId?: string };
			push?: boolean;
		} = {},
	) {
		let logged: string[] = [];
		return {
			logged,
			value: {
				machines: machines(3_600_000),
				github: {
					installedRepository: async () =>
						installed(options.push ?? true, { contents: true, pullRequests: true }),
					repository: async () =>
						installed(options.push ?? true, { contents: true, pullRequests: true }).repository,
				},
				...(github ? { app: github } : {}),
				slug: "chopin-test",
				run: async (id: string) =>
					id === "run-1" && options.run
						? { repository: "octo-org/score", ...options.run }
						: undefined,
				user: async (id: string) =>
					PEOPLE[id] ? { id: PEOPLE[id].nodeId, login: PEOPLE[id].login } : undefined,
				log: (line: string) => logged.push(line),
				clock: () => NOW,
				machineMay: async () => true,
			},
		};
	}

	it("goes to a build as the App's bot, for its one repository, crediting who started it", async () => {
		let github = app();
		let { value, logged } = deps(github, {
			run: { kind: "build", starter: "alice", machineId: "M_1" },
		});
		let grant = await launchGitHubToken(value, MACHINE, {
			repository: "octo-org/score",
			purpose: "run",
			run: "run-1",
			document: "D_1",
		});
		expect(grant).toEqual({
			token: "ghs_1",
			expiresAt: NOW.getTime() + 3_600_000,
			kind: "installation",
			permissions: { contents: "write", pull_requests: "write", metadata: "read" },
			identity: {
				login: "chopin-test[bot]",
				id: 900,
				name: "chopin-test[bot]",
				email: "900+chopin-test[bot]@users.noreply.github.com",
			},
			starter: {
				login: "alice",
				id: 11,
				name: "Alice Example",
				email: "11+alice@users.noreply.github.com",
			},
		});
		expect(github.calls).toContain(
			'token 77 score {"contents":"write","pull_requests":"write","metadata":"read"}',
		);
		expect(github.calls).toContain("canPush ghs_1 octo-org/score alice");
		expect(logged).toEqual([
			"chopin: GitHub App token (run build) for machine M_1 in octo-org/score, run run-1, "
			+ "document D_1, for alice",
		]);
		expect(logged.join("\n")).not.toContain("ghs_1");
	});

	it("may push workflow files where the App can", async () => {
		let github = app({
			contents: "write",
			pull_requests: "write",
			metadata: "read",
			workflows: "write",
		});
		let grant = await launchGitHubToken(
			deps(github, { run: { kind: "build", starter: "alice" } }).value,
			MACHINE,
			{ repository: "octo-org/score", purpose: "run", run: "run-1" },
		);
		expect(grant).toMatchObject({ permissions: { contents: "write", workflows: "write" } });
	});

	it("reads its pull request's CI where the installation lets it, and never writes it", async () => {
		let pushes = { contents: "write", pull_requests: "write", metadata: "read" };
		let cases = [
			[
				{ actions: "write", checks: "read", statuses: "write" },
				{ actions: "read", checks: "read", statuses: "read" },
			],
			[{ checks: "read" }, { checks: "read" }],
			// Without any of them the launch still gets its token.
			[{}, {}],
		] as const;
		for (let [granted, ci] of cases) {
			for (let launch of ["build", "investigation", "planner"] as const) {
				let github = app({ ...pushes, issues: "read", ...granted });
				let grant = launch === "planner"
					? await launchGitHubToken(
						{ ...deps(github).value, user: async () => ({ id: "U_bob", login: "bob" }) },
						MACHINE,
						{ repository: "octo-org/score", purpose: "planner", document: "D_1" },
					)
					: await launchGitHubToken(
						deps(github, { run: { kind: launch, starter: "alice" } }).value,
						MACHINE,
						{ repository: "octo-org/score", purpose: "run", run: "run-1" },
					);
				expect(grant).toMatchObject({ token: "ghs_1", kind: "installation" });
				expect("permissions" in grant && grant.permissions).toEqual({ ...pushes, ...ci });
			}
		}
	});

	it("asks only to read contents for a prototype, whatever else the installation grants", async () => {
		let github = app({
			contents: "write",
			pull_requests: "write",
			metadata: "read",
			workflows: "write",
			actions: "write",
			checks: "write",
			statuses: "write",
		});
		let grant = await launchGitHubToken(
			deps(github, { run: { kind: "spike", starter: "alice" } }).value,
			MACHINE,
			{ repository: "octo-org/score", purpose: "run", run: "run-1" },
		);
		expect("permissions" in grant && grant.permissions).toEqual({
			contents: "read",
			metadata: "read",
		});
	});

	it("lets an investigation push, and a prototype only read", async () => {
		for (
			let [kind, wanted] of [
				["investigation", { contents: "write", pull_requests: "write", metadata: "read" }],
				["spike", { contents: "read", metadata: "read" }],
			] as const
		) {
			let github = app();
			let grant = await launchGitHubToken(
				deps(github, { run: { kind, starter: "alice" } }).value,
				MACHINE,
				{ repository: "octo-org/score", purpose: "run", run: "run-1" },
			);
			expect(grant).toMatchObject({ permissions: wanted });
		}
	});

	it("goes to a Planner for the machine's owner, checked with their own grant", async () => {
		let github = app();
		let grant = await launchGitHubToken(
			{ ...deps(github).value, user: async () => ({ id: "U_bob", login: "bob" }) },
			MACHINE,
			{ repository: "octo-org/score", purpose: "planner", document: "D_1" },
		);
		expect(grant).toMatchObject({
			permissions: { contents: "write", pull_requests: "write" },
			starter: { login: "bob", name: "bob", email: "12+bob@users.noreply.github.com" },
		});
		expect(github.calls.some(call => call.startsWith("canPush"))).toBe(false);
	});

	it("is refused for a Planner whose machine's owner can't push", async () => {
		let github = app();
		let error = await refused(launchGitHubToken(
			deps(github, { push: false }).value,
			{ ...MACHINE, owner: { kind: "user", userId: "alice" } },
			{ repository: "octo-org/score", purpose: "planner" },
		));
		expect(error.code).toBe("starter-cannot-push");
		expect(error.message).toBe(
			"alice can't push to octo-org/score, so this machine gets no token for it.",
		);
		expect(github.calls.some(call => call.startsWith("token"))).toBe(false);
	});

	it("goes to a teammate's run only where the machine's owner can push too, asked first and fresh", async () => {
		let github = app();
		let { value } = deps(github, { run: { kind: "build", starter: "alice" }, push: false });
		// Never what the installations list of the owner's token held a while ago.
		value.github.installedRepository = async () => {
			throw new Error("a cached listing");
		};
		let error = await refused(launchGitHubToken(
			value,
			{ ...MACHINE, owner: { kind: "user", userId: "bob" } },
			{ repository: "octo-org/score", purpose: "run", run: "run-1" },
		));
		expect(error.code).toBe("repository-forbidden");
		expect(error.message).toBe(
			"bob, whose machine this is, can't push to octo-org/score, so it runs no one else's work "
				+ "there.",
		);
		expect(github.calls.some(call => call.startsWith("token"))).toBe(false);
		// The owner's own run there is asked of them as its starter, with the App.
		let own = await launchGitHubToken(
			deps(app(), { run: { kind: "build", starter: "alice" }, push: false }).value,
			{ ...MACHINE, owner: { kind: "user", userId: "alice" } },
			{ repository: "octo-org/score", purpose: "run", run: "run-1" },
		);
		expect(own).toMatchObject({ token: "ghs_1", starter: { login: "alice" } });
	});

	it("goes to a teammate's Planner for its requester, asked with the App, and where the owner can push", async () => {
		let github = app();
		let kept: IssuedToken[] = [];
		let asked: string[] = [];
		let guest = {
			...deps(github).value,
			planner: async (machineId: string, document: string) => {
				asked.push(`${machineId} ${document}`);
				return { kind: "guest" as const, requester: "alice" };
			},
			issued: { add: (item: IssuedToken) => void kept.push(item), revoke: () => {} },
		};
		let grant = await launchGitHubToken(guest, {
			...MACHINE,
			owner: { kind: "user", userId: "bob" },
		}, {
			repository: "octo-org/score",
			purpose: "planner",
			document: "D_1",
		});
		// Asked before the token is minted, and again once it is.
		expect(asked).toEqual(["M_1 D_1", "M_1 D_1"]);
		expect(grant).toMatchObject({ starter: { login: "alice" } });
		expect(github.calls).toContain("canPush ghs_1 octo-org/score alice");
		expect(kept).toMatchObject([{ planner: "D_1", requester: "alice", user: "alice" }]);
		// The requester can't push: no token, whatever the owner can do.
		let error = await refused(launchGitHubToken(
			{ ...guest, app: app(undefined, new Set()) },
			{ ...MACHINE, owner: { kind: "user", userId: "bob" } },
			{ repository: "octo-org/score", purpose: "planner", document: "D_1" },
		));
		expect(error).toMatchObject({
			code: "starter-cannot-push",
			message: "alice can't push to octo-org/score, so their Planner there gets no token.",
		});
		// The owner can't push: none either, asked before one is minted.
		let owners = app();
		error = await refused(launchGitHubToken(
			{ ...guest, app: owners, ...deps(owners, { push: false }).value, planner: guest.planner },
			{ ...MACHINE, owner: { kind: "user", userId: "bob" } },
			{ repository: "octo-org/score", purpose: "planner", document: "D_1" },
		));
		expect(error.code).toBe("repository-forbidden");
		expect(owners.calls.some(call => call.startsWith("token"))).toBe(false);
	});

	it("goes to a pool machine only for a launch of the document it is the runner of, never once spent", async () => {
		let github = app();
		let runner = { document: "D_1" as string | undefined };
		let asked: string[] = [];
		let pooled = {
			...deps(github, { run: { kind: "build", starter: "alice", machineId: "M_1" } }).value,
			run: async (id: string) =>
				id === "run-1"
					? {
						kind: "build" as const,
						repository: "octo-org/score",
						starter: "alice",
						machineId: "M_1",
						documentId: "D_2",
					}
					: undefined,
			planner: async () => ({ kind: "guest" as const, requester: "alice" }),
			machineMay: async (
				machine: string | StoredMachine,
				purpose: CredentialPurpose,
				documentId?: string,
				requester?: string,
			) => {
				asked.push(`${machine} ${purpose} ${documentId} ${requester}`);
				return runner.document === documentId;
			},
		};
		let pool = { ...MACHINE, owner: { kind: "pool" as const } };
		let planner = { repository: "octo-org/score", purpose: "planner" as const, document: "D_1" };
		expect(await launchGitHubToken(pooled, pool, planner)).toMatchObject({
			starter: { login: "alice" },
		});
		// A run of another document, and anything once the machine is spent, get nothing.
		let error = await refused(
			launchGitHubToken(pooled, pool, {
				repository: "octo-org/score",
				purpose: "run",
				run: "run-1",
				document: "D_2",
			}),
		);
		expect(error.code).toBe("run-unknown");
		runner.document = undefined;
		expect((await refused(launchGitHubToken(pooled, pool, planner))).code).toBe("run-unknown");
		expect(asked).toEqual([
			"M_1 github-token D_1 alice",
			"M_1 github-token D_2 alice",
			"M_1 github-token D_1 alice",
		]);
		// Refused before any token is minted.
		expect(github.calls.filter(call => call.startsWith("token"))).toHaveLength(1);
	});

	it("is refused to a requester Chopin no longer admits, before one is minted", async () => {
		for (
			let [purpose, machine] of [
				["run", MACHINE],
				["planner", { ...MACHINE, owner: { kind: "user", userId: "bob" } }],
			] as const
		) {
			let github = app();
			let error = await refused(launchGitHubToken(
				{
					...deps(github, { run: { kind: "build", starter: "alice" } }).value,
					planner: async () => ({ kind: "guest" as const, requester: "alice" }),
					admitted: async user => user.login === "alice" ? "removed" as const : "admitted" as const,
				},
				machine,
				{
					repository: "octo-org/score",
					purpose,
					...(purpose === "run" ? { run: "run-1" } : { document: "D_1" }),
				},
			));
			expect(error, purpose).toMatchObject({
				code: "starter-cannot-push",
				message:
					"alice is no longer admitted to this Chopin, so nothing of theirs gets a token for "
					+ "octo-org/score.",
			});
			expect(github.calls.some(call => call.startsWith("token")), purpose).toBe(false);
		}
	});

	it("is asked for a Planner only with its document, and only for that document's repository", async () => {
		let github = app();
		let asked: string[] = [];
		let value = {
			...deps(github).value,
			user: async () => ({ id: "U_bob", login: "bob" }),
			planner: async (_machineId: string, document: string, repository: string) => {
				asked.push(`${document} ${repository}`);
				return { kind: "owner" as const };
			},
		};
		let error = await refused(launchGitHubToken(value, MACHINE, {
			repository: "octo-org/score",
			purpose: "planner",
		}));
		expect(error.code).toBe("invalid-request");
		await launchGitHubToken(value, MACHINE, {
			repository: "octo-org/score",
			purpose: "planner",
			document: "D_1",
		});
		expect(asked[0]).toBe("D_1 octo-org/score");
	});

	it("is given back, and refused, when its Planner moved to someone else while it was minted", async () => {
		let github = app();
		let revoked: string[] = [];
		let holders = [
			{ kind: "guest" as const, requester: "alice" },
			{ kind: "owner" as const },
		];
		let error = await refused(launchGitHubToken(
			{
				...deps(github).value,
				planner: async () => holders.shift() ?? { kind: "none" as const },
				issued: { add: () => {}, revoke: token => void revoked.push(token) },
			},
			{ ...MACHINE, owner: { kind: "user", userId: "bob" } },
			{ repository: "octo-org/score", purpose: "planner", document: "D_1" },
		));
		expect(error.code).toBe("run-unknown");
		expect(revoked).toEqual(["ghs_1"]);
	});

	it("is refused to a requester whose admission Chopin can't confirm, saying to sign in again", async () => {
		let github = app();
		let error = await refused(launchGitHubToken(
			{
				...deps(github, { run: { kind: "build", starter: "alice" } }).value,
				admitted: async () => "unconfirmed" as const,
			},
			MACHINE,
			{ repository: "octo-org/score", purpose: "run", run: "run-1" },
		));
		expect(error).toMatchObject({
			code: "starter-cannot-push",
			message:
				"Chopin can't confirm alice is still admitted, so nothing of theirs gets a token for "
				+ "octo-org/score. They can sign in to Chopin again, then try again.",
		});
		expect(github.calls.some(call => call.startsWith("token"))).toBe(false);
	});

	it("goes to no one for a Planner Chopin no longer runs on the machine, never to its owner instead", async () => {
		let github = app();
		let error = await refused(launchGitHubToken(
			{ ...deps(github).value, planner: async () => ({ kind: "none" as const }) },
			{ ...MACHINE, owner: { kind: "user", userId: "bob" } },
			{ repository: "octo-org/score", purpose: "planner", document: "D_1" },
		));
		expect(error).toMatchObject({
			code: "run-unknown",
			message: "Chopin no longer runs this document's Planner on this machine, so it gets no token "
				+ "for octo-org/score.",
		});
		expect(github.calls).toEqual([]);
	});

	it("is refused, and the token it minted given back, when who started the run can't push", async () => {
		let github = app(undefined, new Set());
		let error = await refused(launchGitHubToken(
			deps(github, { run: { kind: "build", starter: "bob" } }).value,
			MACHINE,
			{ repository: "octo-org/score", purpose: "run", run: "run-1" },
		));
		expect(error.code).toBe("starter-cannot-push");
		expect(error.message).toBe(
			"bob can't push to octo-org/score, so their run there gets no token.",
		);
		expect(github.revoked).toEqual(["ghs_1"]);
	});

	it("is refused when the login now names someone else", async () => {
		let github = app();
		let error = await refused(launchGitHubToken(
			{
				...deps(github, { run: { kind: "build", starter: "alice" } }).value,
				user: async () => ({ id: "U_old_alice", login: "alice" }),
			},
			MACHINE,
			{ repository: "octo-org/score", purpose: "run", run: "run-1" },
		));
		expect(error.code).toBe("starter-cannot-push");
		expect(github.revoked).toEqual(["ghs_1"]);
	});

	it("is refused for a run Chopin doesn't know, gave another machine, or is elsewhere", async () => {
		for (
			let [run, request] of [
				[undefined, { run: "run-1" }],
				[{ kind: "build", starter: "alice", machineId: "M_other" }, { run: "run-1" }],
				[{ kind: "build", starter: "alice" }, { run: "run-2" }],
			] as const
		) {
			let github = app();
			let error = await refused(launchGitHubToken(
				deps(github, run ? { run } : {}).value,
				MACHINE,
				{ repository: "octo-org/score", purpose: "run", ...request },
			));
			expect(error.code).toBe("run-unknown");
			expect(error.message).toContain("octo-org/score");
			expect(github.calls).toEqual([]);
		}
	});

	it("is refused when the App isn't installed there or can't push", async () => {
		let missing = await refused(launchGitHubToken(
			deps(app(), { run: { kind: "build", starter: "alice" } }).value,
			MACHINE,
			{ repository: "octo-org/other", purpose: "planner" },
		));
		expect(missing).toMatchObject({
			code: "app-cannot-push",
			message: "Chopin's GitHub App isn't installed on octo-org/other.",
		});
		let readOnly = await refused(launchGitHubToken(
			deps(app({ contents: "write", pull_requests: "read" })).value,
			MACHINE,
			{ repository: "octo-org/score", purpose: "planner" },
		));
		expect(readOnly).toMatchObject({
			code: "app-cannot-push",
			message: "Chopin's GitHub App can't push to octo-org/score (it needs Contents and Pull "
				+ "requests write).",
		});
	});

	it("is refused as no-grant when this server has no App key", async () => {
		let error = await refused(launchGitHubToken(
			deps(undefined).value,
			MACHINE,
			{ repository: "octo-org/score", purpose: "planner" },
		));
		expect(error.code).toBe("no-grant");
		expect(error.message).toContain("octo-org/score");
	});

	it("is kept for revoking as soon as it is minted, and revoked at once when its run ended meanwhile", async () => {
		let github = app();
		let { value } = deps(github, { run: { kind: "build", starter: "alice", machineId: "M_1" } });
		let kept: IssuedToken[] = [];
		let revoked: string[] = [];
		let live = true;
		let error = await refused(launchGitHubToken(
			{
				...value,
				// A person stops the build while GitHub mints its token.
				app: { ...github, token: (...args) => github.token(...args).finally(() => live = false) },
				run: id => live ? value.run(id) : Promise.resolve(undefined),
				issued: {
					add: item => void kept.push(item),
					revoke: token => void revoked.push(token),
				},
			},
			MACHINE,
			{ repository: "octo-org/score", purpose: "run", run: "run-1", document: "D_1" },
		));
		expect(error.code).toBe("run-unknown");
		expect(kept).toEqual([{
			token: "ghs_1",
			expiresAt: NOW.getTime() + 3_600_000,
			machineId: "M_1",
			run: "run-1",
			document: "D_1",
			user: "alice",
		}]);
		expect(revoked).toEqual(["ghs_1"]);
	});

	it("is kept under its Planner's document, so the Planner leaving the machine revokes it", async () => {
		let kept: IssuedToken[] = [];
		await launchGitHubToken(
			{
				...deps(app()).value,
				user: async () => ({ id: "U_bob", login: "bob" }),
				issued: { add: item => void kept.push(item), revoke: () => {} },
			},
			MACHINE,
			{ repository: "octo-org/score", purpose: "planner", document: "D_1" },
		);
		expect(kept).toEqual([{
			token: "ghs_1",
			expiresAt: NOW.getTime() + 3_600_000,
			machineId: "M_1",
			planner: "D_1",
		}]);
	});

	it("goes to no one, and is revoked at once, when its machine is disconnected while it is minted", async () => {
		for (let purpose of ["run", "planner"] as const) {
			let github = app();
			let { value } = deps(github, { run: { kind: "build", starter: "alice", machineId: "M_1" } });
			let revoked: string[] = [];
			let gone = false;
			let error = await launchGitHubToken(
				{
					...value,
					// Its owner disconnects the machine while GitHub mints the token.
					app: { ...github, token: (...args) => github.token(...args).finally(() => gone = true) },
					machines: {
						...value.machines,
						current: async () => {
							if (gone) throw new MachineError("machine-revoked");
							return MACHINE;
						},
					},
					issued: { add: () => {}, revoke: token => void revoked.push(token) },
					...(purpose === "planner" ? { user: async () => ({ id: "U_bob", login: "bob" }) } : {}),
				},
				MACHINE,
				{
					repository: "octo-org/score",
					purpose,
					...(purpose === "run" ? { run: "run-1" } : {}),
					document: "D_1",
				},
			).then(() => undefined, (caught: unknown) => caught);
			expect(error, purpose).toBeInstanceOf(MachineError);
			expect((error as MachineError).code, purpose).toBe("machine-revoked");
			expect(revoked, purpose).toEqual(["ghs_1"]);
		}
	});

	it("only says whether it would go out when asked to check", async () => {
		let github = app();
		expect(
			await launchGitHubToken(
				{ ...deps(github).value, user: async () => ({ id: "U_bob", login: "bob" }) },
				MACHINE,
				{ repository: "octo-org/score", purpose: "check" },
			),
		).toEqual({ ok: true });
		expect(github.calls).toEqual(["installation octo-org/score"]);
		let refusedCheck = await refused(launchGitHubToken(
			deps(app({ contents: "read" })).value,
			MACHINE,
			{ repository: "octo-org/score", purpose: "check" },
		));
		expect(refusedCheck.code).toBe("app-cannot-push");
	});
});
