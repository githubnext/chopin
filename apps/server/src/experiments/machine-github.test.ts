import { describe, expect, it, spyOn } from "bun:test";
import { ExperimentError } from "@chopin/experiment";

import { AppSigner, SignerRefusal } from "../github/app-signer";
import { launchGitHubToken } from "./machine-github";
import type { PlannerHolder } from "./machine-github";
import { issuedTokens } from "./issued-tokens";
import type { IssuedToken } from "./issued-tokens";
import { MachineError } from "../auth/machines";

import type { AppPermissions } from "../github/app";
import type { StoredMachine } from "../storage/model";
import type { CredentialPurpose } from "./machine-may";

const MACHINE = { id: "M_1", owner: { kind: "pool" } } as StoredMachine;
const NOW = new Date("2026-10-14T12:00:00Z");

async function refused(promise: Promise<unknown>) {
	let error = await promise.then(() => undefined, (caught: unknown) => caught);
	expect(error).toBeInstanceOf(ExperimentError);
	return error as ExperimentError;
}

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
			writeToken: async (): Promise<never> => {
				throw new Error("only the signer mints a token that writes");
			},
			repositoryNumber: async () => 4321,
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
			run?: {
				kind: "build" | "investigation" | "spike";
				starter: string;
				machineId?: string | undefined;
			};
		} = {},
	) {
		let logged: string[] = [];
		let signed: string[] = [];
		return {
			logged,
			signed,
			value: {
				machines: { current: async () => MACHINE },
				...(github
					? {
						app: github,
						// The signer, here minting through the fake App as GitHub would by number.
						signer: {
							mint: async (
								launch: { kind: string; repository: { name: string } },
								permissions: Record<string, "read" | "write">,
							) => {
								signed.push(launch.kind);
								return github.token("77", launch.repository.name, permissions);
							},
						},
					}
					: {}),
				repository: async (documentId: string) =>
					documentId === "D_other"
						? { id: "R_other", owner: "octo-org", name: "other" }
						: { id: "R_score", owner: "octo-org", name: "score" },
				slug: "chopin-test",
				// A run's record names the machine it is on: this one, unless the test says.
				run: async (id: string) =>
					id === "run-1" && options.run
						? {
							repository: "octo-org/score",
							machineId: MACHINE.id,
							documentId: "D_1",
							...options.run,
						}
						: undefined,
				user: async (id: string) =>
					PEOPLE[id] ? { id: PEOPLE[id].nodeId, login: PEOPLE[id].login } : undefined,
				// Whose request placed the document's Planner on the machine.
				planner: async (): Promise<PlannerHolder> => ({ kind: "guest", requester: "alice" }),
				log: (line: string) => logged.push(line),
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

	it("gets no Workflows permission where the repository's workflow edits weren't allowed, even where the App has it", async () => {
		let granted = {
			contents: "write",
			pull_requests: "write",
			metadata: "read",
			workflows: "write",
		};
		for (let launch of ["build", "investigation", "planner"] as const) {
			for (
				let allowed of [
					undefined,
					() => false,
					(repository: string) => repository !== "octo-org/score",
				]
			) {
				let github = app(granted);
				let given = launch === "planner" ? deps(github).value : deps(github, {
					run: { kind: launch, starter: "alice" },
				}).value;
				let grant = await launchGitHubToken(
					{ ...given, ...(allowed ? { workflowEdits: allowed } : {}) },
					MACHINE,
					launch === "planner"
						? { repository: "octo-org/score", purpose: "planner", document: "D_1" }
						: { repository: "octo-org/score", purpose: "run", run: "run-1" },
				);
				expect("permissions" in grant && grant.permissions).toEqual({
					contents: "write",
					pull_requests: "write",
					metadata: "read",
				});
				expect(github.calls).toContain(
					'token 77 score {"contents":"write","pull_requests":"write","metadata":"read"}',
				);
			}
		}
	});

	it("may push workflow files where the repository's workflow edits were allowed and the App can", async () => {
		let asked: string[] = [];
		let workflowEdits = (repository: string) => {
			asked.push(repository);
			return repository === "octo-org/score";
		};
		let github = app({
			contents: "write",
			pull_requests: "write",
			metadata: "read",
			workflows: "write",
		});
		let grant = await launchGitHubToken(
			{ ...deps(github, { run: { kind: "build", starter: "alice" } }).value, workflowEdits },
			MACHINE,
			{ repository: "octo-org/score", purpose: "run", run: "run-1" },
		);
		expect(grant).toMatchObject({ permissions: { contents: "write", workflows: "write" } });
		expect(asked).toEqual(["octo-org/score"]);
		// Allowed edits ask for nothing the App wasn't granted.
		let without = app();
		let plain = await launchGitHubToken(
			{ ...deps(without, { run: { kind: "build", starter: "alice" } }).value, workflowEdits },
			MACHINE,
			{ repository: "octo-org/score", purpose: "run", run: "run-1" },
		);
		expect("permissions" in plain && plain.permissions).toEqual({
			contents: "write",
			pull_requests: "write",
			metadata: "read",
		});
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
						deps(github).value,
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

	it("reads contents only for a launch that pushes through its relay, keeping its pull requests and CI reads", async () => {
		let github = app({
			contents: "write",
			pull_requests: "write",
			metadata: "read",
			workflows: "write",
			checks: "read",
		});
		// Workflow edits are allowed there: a relayed launch's token still gets no Workflows.
		let allowed = new Set(["octo-org/score"]);
		let workflowEdits = (repository: string) => allowed.has(repository);
		let asked = (launch: "build" | "planner", uses?: ["relay-git"]) =>
			launch === "planner"
				? launchGitHubToken(
					{ ...deps(github).value, workflowEdits },
					MACHINE,
					{
						repository: "octo-org/score",
						purpose: "planner",
						document: "D_1",
						...uses ? { uses } : {},
					},
				)
				: launchGitHubToken(
					{ ...deps(github, { run: { kind: "build", starter: "alice" } }).value, workflowEdits },
					MACHINE,
					{ repository: "octo-org/score", purpose: "run", run: "run-1", ...uses ? { uses } : {} },
				);
		for (let launch of ["build", "planner"] as const) {
			// Its relay pushes for it: its own token writes no code, nor workflow files.
			let narrowed = await asked(launch, ["relay-git"]);
			expect("permissions" in narrowed && narrowed.permissions, launch).toEqual({
				contents: "read",
				pull_requests: "write",
				metadata: "read",
				checks: "read",
			});
			// The relay's own token, and any launch's that declares nothing, is today's.
			let full = await asked(launch);
			expect("permissions" in full && full.permissions, launch).toEqual({
				contents: "write",
				pull_requests: "write",
				metadata: "read",
				workflows: "write",
				checks: "read",
			});
		}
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

	it("goes to a Planner for whose request placed it, asked with the App", async () => {
		let github = app();
		let kept: IssuedToken[] = [];
		let asked: string[] = [];
		let guest = {
			...deps(github).value,
			planner: async (machineId: string, document: string) => {
				asked.push(`${machineId} ${document}`);
				return { kind: "guest" as const, requester: "alice" };
			},
			issued: {
				kept: () => true,
				add: (item: IssuedToken) => void kept.push(item),
				revoke: () => {},
			},
		};
		let grant = await launchGitHubToken(guest, MACHINE, {
			repository: "octo-org/score",
			purpose: "planner",
			document: "D_1",
		});
		// Asked before the token is minted, and again once it is.
		expect(asked).toEqual(["M_1 D_1", "M_1 D_1"]);
		expect(grant).toMatchObject({ starter: { login: "alice" } });
		expect(github.calls).toContain("canPush ghs_1 octo-org/score alice");
		expect(kept).toMatchObject([{ planner: "D_1", requester: "alice", user: "alice" }]);
		// The requester can't push: no token.
		let error = await refused(launchGitHubToken(
			{ ...guest, app: app(undefined, new Set()) },
			MACHINE,
			{ repository: "octo-org/score", purpose: "planner", document: "D_1" },
		));
		expect(error).toMatchObject({
			code: "starter-cannot-push",
			message: "alice can't push to octo-org/score, so their Planner there gets no token.",
		});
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
		let planner = { repository: "octo-org/score", purpose: "planner" as const, document: "D_1" };
		expect(await launchGitHubToken(pooled, MACHINE, planner)).toMatchObject({
			starter: { login: "alice" },
		});
		// A run of another document, and anything once the machine is spent, get nothing.
		let error = await refused(
			launchGitHubToken(pooled, MACHINE, {
				repository: "octo-org/score",
				purpose: "run",
				run: "run-1",
				document: "D_2",
			}),
		);
		expect(error.code).toBe("run-unknown");
		runner.document = undefined;
		expect((await refused(launchGitHubToken(pooled, MACHINE, planner))).code).toBe("run-unknown");
		expect(asked).toEqual([
			"M_1 github-token D_1 alice",
			"M_1 github-token D_2 alice",
			"M_1 github-token D_1 alice",
		]);
		// Refused before any token is minted.
		expect(github.calls.filter(call => call.startsWith("token"))).toHaveLength(1);
	});

	it("is refused to a requester Chopin no longer admits, before one is minted", async () => {
		for (let purpose of ["run", "planner"] as const) {
			let github = app();
			let error = await refused(launchGitHubToken(
				{
					...deps(github, { run: { kind: "build", starter: "alice" } }).value,
					planner: async () => ({ kind: "guest" as const, requester: "alice" }),
					admitted: async user => user.login === "alice" ? "removed" as const : "admitted" as const,
				},
				MACHINE,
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
			planner: async (_machineId: string, document: string, repository: string) => {
				asked.push(`${document} ${repository}`);
				return { kind: "guest" as const, requester: "alice" };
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
			{ kind: "guest" as const, requester: "bob" },
		];
		let error = await refused(launchGitHubToken(
			{
				...deps(github).value,
				planner: async () => holders.shift() ?? { kind: "none" as const },
				issued: { kept: () => true, add: () => {}, revoke: token => void revoked.push(token) },
			},
			MACHINE,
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

	it("goes to no one for a Planner Chopin no longer runs on the machine", async () => {
		let github = app();
		let error = await refused(launchGitHubToken(
			{ ...deps(github).value, planner: async () => ({ kind: "none" as const }) },
			MACHINE,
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
				// Back in the line, on no machine: this machine being its document's runner isn't enough.
				[{ kind: "build", starter: "alice", machineId: undefined }, { run: "run-1" }],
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
			{ repository: "octo-org/other", purpose: "planner", document: "D_1" },
		));
		expect(missing).toMatchObject({
			code: "app-cannot-push",
			message: "Chopin's GitHub App isn't installed on octo-org/other.",
		});
		let readOnly = await refused(launchGitHubToken(
			deps(app({ contents: "write", pull_requests: "read" })).value,
			MACHINE,
			{ repository: "octo-org/score", purpose: "planner", document: "D_1" },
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
				signer: { mint: (...args) => value.signer!.mint(...args).finally(() => live = false) },
				run: id => live ? value.run(id) : Promise.resolve(undefined),
				issued: {
					add: item => void kept.push(item),
					kept: () => true,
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
			issuedAt: expect.any(Number),
			wallOffset: expect.any(Number),
		}]);
		expect(revoked).toEqual(["ghs_1"]);
	});

	it("is revoked at once when its run was taken back from the machine while it was minted", async () => {
		let github = app();
		let { value } = deps(github, { run: { kind: "build", starter: "alice" } });
		let placed = true;
		let revoked: string[] = [];
		let error = await refused(launchGitHubToken(
			{
				...value,
				// The build goes back in the line while the signer mints its token: Chopin still has it.
				signer: { mint: (...args) => value.signer!.mint(...args).finally(() => placed = false) },
				run: async id => {
					let run = await value.run(id);
					return run && (placed ? run : { ...run, machineId: undefined });
				},
				issued: { kept: () => true, add: () => {}, revoke: token => void revoked.push(token) },
			},
			MACHINE,
			{ repository: "octo-org/score", purpose: "run", run: "run-1", document: "D_1" },
		));
		expect(error.code).toBe("run-unknown");
		expect(revoked).toEqual(["ghs_1"]);
	});

	it("is revoked at once when its run is taken back from the machine while the machine's token is read again", async () => {
		let github = app();
		let { value } = deps(github, { run: { kind: "build", starter: "alice" } });
		let placed = true;
		let revoked: string[] = [];
		let error = await refused(launchGitHubToken(
			{
				...value,
				// The build goes back in the line while the machine's own token is read: the run's
				// placement, checked after it, sees that.
				machines: {
					current: async () => {
						placed = false;
						return MACHINE;
					},
				},
				run: async id => {
					let run = await value.run(id);
					return run && (placed ? run : { ...run, machineId: undefined });
				},
				issued: { kept: () => true, add: () => {}, revoke: token => void revoked.push(token) },
			},
			MACHINE,
			{ repository: "octo-org/score", purpose: "run", run: "run-1", document: "D_1" },
		));
		expect(error.code).toBe("run-unknown");
		expect(revoked).toEqual(["ghs_1"]);
	});

	it("is revoked at once when its Planner moves to someone else while the machine's token is read again", async () => {
		let github = app();
		let holder: PlannerHolder = { kind: "guest", requester: "alice" };
		let revoked: string[] = [];
		let error = await refused(launchGitHubToken(
			{
				...deps(github).value,
				machines: {
					current: async () => {
						holder = { kind: "guest", requester: "bob" };
						return MACHINE;
					},
				},
				planner: async () => holder,
				issued: { kept: () => true, add: () => {}, revoke: token => void revoked.push(token) },
			},
			MACHINE,
			{ repository: "octo-org/score", purpose: "planner", document: "D_1" },
		));
		expect(error.code).toBe("run-unknown");
		expect(revoked).toEqual(["ghs_1"]);
	});

	it("is kept under its Planner's document, so the Planner leaving the machine revokes it", async () => {
		let kept: IssuedToken[] = [];
		await launchGitHubToken(
			{
				...deps(app()).value,
				issued: { kept: () => true, add: item => void kept.push(item), revoke: () => {} },
			},
			MACHINE,
			{ repository: "octo-org/score", purpose: "planner", document: "D_1" },
		);
		expect(kept).toEqual([{
			token: "ghs_1",
			expiresAt: NOW.getTime() + 3_600_000,
			machineId: "M_1",
			planner: "D_1",
			requester: "alice",
			user: "alice",
			issuedAt: expect.any(Number),
			wallOffset: expect.any(Number),
		}]);
	});

	it("counts as in flight from before its machine's gate until it is kept, and as possibly minted when GitHub's answer is lost", async () => {
		let events: string[] = [];
		let issued = {
			kept: () => true,
			add: () => void events.push("add"),
			revoke: () => {},
			minting: () => {
				events.push("minting");
				return { done: () => void events.push("done"), unknown: () => void events.push("unknown") };
			},
		};
		let value = deps(app()).value;
		let gated = {
			...value,
			issued,
			machineMay: async () => {
				events.push("gate");
				return true;
			},
		};
		await launchGitHubToken(gated, MACHINE, {
			repository: "octo-org/score",
			purpose: "planner",
			document: "D_1",
		});
		expect(events).toEqual(["minting", "gate", "add", "done"]);
		events.length = 0;
		let lost = await launchGitHubToken(
			{
				...gated,
				signer: {
					mint: async () => {
						throw new Error("socket hang up");
					},
				},
			},
			MACHINE,
			{ repository: "octo-org/score", purpose: "planner", document: "D_1" },
		).then(() => undefined, (caught: unknown) => caught);
		expect((lost as Error).message).toBe("socket hang up");
		expect(events).toEqual(["minting", "gate", "unknown", "done"]);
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
					signer: { mint: (...args) => value.signer!.mint(...args).finally(() => gone = true) },
					machines: {
						...value.machines,
						current: async () => {
							if (gone) throw new MachineError("machine-revoked");
							return MACHINE;
						},
					},
					issued: { kept: () => true, add: () => {}, revoke: token => void revoked.push(token) },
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

	it("goes to no one, and is revoked at once, when the machine's token is replaced while its run's or Planner's placement is read", async () => {
		for (let purpose of ["run", "planner"] as const) {
			let github = app();
			let { value } = deps(github, { run: { kind: "build", starter: "alice" } });
			let revoked: string[] = [];
			let replaced = false;
			let minted = false;
			// The machine's token is replaced while Chopin reads where the run or Planner is, after the
			// token was minted: the asking token was the machine's before that read, not after it.
			let placement = () => {
				if (minted) replaced = true;
			};
			let error = await launchGitHubToken(
				{
					...value,
					signer: { mint: (...args) => value.signer!.mint(...args).finally(() => minted = true) },
					run: async id => {
						placement();
						return await value.run(id);
					},
					planner: async (): Promise<PlannerHolder> => {
						placement();
						return { kind: "guest", requester: "alice" };
					},
					machines: {
						current: async () =>
							replaced
								? { ...MACHINE, tokenIssuedAt: NOW, tokenHash: new Uint8Array(32) }
								: MACHINE,
					},
					issued: { kept: () => true, add: () => {}, revoke: token => void revoked.push(token) },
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

	/**
	 * Asks for a token through the real registry of tokens kept, whose revocations at GitHub never
	 * finish; `last` runs during the machine's token read after the placement read, the last await.
	 */
	async function endedDuringLastRead(
		purpose: "run" | "planner",
		last: (registry: ReturnType<typeof issuedTokens>) => void,
	) {
		let github = app();
		let { value } = deps(github, { run: { kind: "build", starter: "alice" } });
		let started: string[] = [];
		let registry = issuedTokens({
			revoke: token => {
				started.push(token);
				return new Promise<never>(() => {});
			},
			live: async () => true,
		});
		let reads = 0;
		let error = await launchGitHubToken(
			{
				...value,
				// A token GitHub keeps for an hour from now, which the registry revokes until then.
				signer: {
					mint: async (...args) => ({
						...await value.signer!.mint(...args),
						expiresAt: Date.now() + 3_600_000,
					}),
				},
				machines: {
					current: async () => {
						// The first read follows the mint; the second follows the placement read.
						if (++reads === 2) last(registry);
						return MACHINE;
					},
				},
				issued: registry,
			},
			MACHINE,
			{
				repository: "octo-org/score",
				purpose,
				...(purpose === "run" ? { run: "run-1" } : {}),
				document: "D_1",
			},
		).then(() => undefined, (caught: unknown) => caught);
		return { error: error as ExperimentError, started };
	}

	it("goes to no one when its run's end is heard during the last read, though GitHub hasn't revoked it yet", async () => {
		let { error, started } = await endedDuringLastRead("run", registry => registry.ended("run-1"));
		expect(error).toBeInstanceOf(ExperimentError);
		expect(error.code).toBe("run-unknown");
		expect(started).toEqual(["ghs_1"]);
	});

	it("goes to no one when its Planner leaves the machine during the last read, though GitHub hasn't revoked it yet", async () => {
		let { error, started } = await endedDuringLastRead(
			"planner",
			registry => registry.plannerEnded("M_1", "D_1"),
		);
		expect(error).toBeInstanceOf(ExperimentError);
		expect(error.code).toBe("run-unknown");
		expect(started).toEqual(["ghs_1"]);
	});

	it("goes to no one, and is revoked at once, when this process marks its run ended at any point after it was asked for", async () => {
		let github = app();
		let { value } = deps(github, { run: { kind: "build", starter: "alice" } });
		let ends: string[] = [];
		let revoked: string[] = [];
		let reads = 0;
		let error = await refused(launchGitHubToken(
			{
				...value,
				endedRuns: {
					mark: () => ends.length,
					endedSince: (runId, mark) => ends.slice(mark).includes(runId),
				},
				// A person stops the build as the machine's token is read the last time: its record
				// read before that still had it here.
				machines: {
					current: async () => {
						if (++reads === 2) ends.push("run-1");
						return MACHINE;
					},
				},
				issued: { kept: () => true, add: () => {}, revoke: token => void revoked.push(token) },
			},
			MACHINE,
			{ repository: "octo-org/score", purpose: "run", run: "run-1", document: "D_1" },
		));
		expect(error.code).toBe("run-unknown");
		expect(revoked).toEqual(["ghs_1"]);
	});

	it("goes to no one, and is revoked at once, when Chopin stops vouching for its person while it is minted", async () => {
		for (
			let how of [
				"ended here",
				"refused elsewhere",
				"refused elsewhere, then signed in again",
			] as const
		) {
			let github = app();
			let { value } = deps(github, { run: { kind: "build", starter: "alice" } });
			let ends = 0;
			/** GitHub's refusal of alice as storage has it: when it came, and whether it still stands. */
			let refusal: { at?: number; standing: boolean } = { standing: false };
			let revoked: string[] = [];
			let error = await refused(launchGitHubToken(
				{
					...value,
					admitted: async () => "admitted" as const,
					people: { mark: () => ends, endedSince: (_userId, mark) => ends !== mark },
					lastRead: async (_machineId, _userId, since) => ({
						machine: MACHINE,
						refused: refusal.standing || (refusal.at !== undefined && refusal.at >= since),
					}),
					// GitHub refuses alice's authorization while the token is minted: heard by this process,
					// or stored by another, which may have heard her sign in again since.
					signer: {
						mint: (...args) =>
							value.signer!.mint(...args).finally(() => {
								if (how === "ended here") ends++;
								else refusal = { at: Date.now(), standing: how === "refused elsewhere" };
							}),
					},
					issued: { kept: () => true, add: () => {}, revoke: token => void revoked.push(token) },
				},
				MACHINE,
				{ repository: "octo-org/score", purpose: "run", run: "run-1", document: "D_1" },
			));
			expect(error.code, how).toBe("starter-cannot-push");
			expect(revoked, how).toEqual(["ghs_1"]);
		}
	});

	it("goes to no one, and is revoked at once, when its last read finds the machine's token replaced or its person refused since admission", async () => {
		for (let found of ["token replaced", "refused, then signed in again", "pending"] as const) {
			let github = app();
			let { value } = deps(github, { run: { kind: "build", starter: "alice" } });
			let revoked: string[] = [];
			let error = await launchGitHubToken(
				{
					...value,
					admitted: async () => "admitted" as const,
					// The last read takes the machine and GitHub's refusal of alice as storage had both at
					// one moment: another server replaced the machine's token, or stored a refusal of alice
					// after her admission was checked and heard her sign in again.
					lastRead: async () =>
						found === "token replaced"
							? {
								machine: { ...MACHINE, tokenIssuedAt: NOW, tokenHash: new Uint8Array(32) },
								refused: false,
							}
							: found === "pending"
							? { machine: MACHINE, refused: false, pending: true }
							: { machine: MACHINE, refused: true },
					issued: { kept: () => true, add: () => {}, revoke: token => void revoked.push(token) },
				},
				MACHINE,
				{ repository: "octo-org/score", purpose: "run", run: "run-1", document: "D_1" },
			).then(() => undefined, (caught: unknown) => caught as { code: string });
			expect(error?.code, found).toBe(
				found === "token replaced"
					? "machine-revoked"
					: found === "pending"
					? "unavailable"
					: "starter-cannot-push",
			);
			expect(revoked, found).toEqual(["ghs_1"]);
		}
	});

	it("still goes out when GitHub refused its person before their admission was checked, and they signed in again since", async () => {
		let github = app();
		let { value } = deps(github, { run: { kind: "build", starter: "alice" } });
		let asked: number[] = [];
		let ask = (refusedAt: number) =>
			launchGitHubToken(
				{
					...value,
					now: () => NOW.getTime(),
					admitted: async () => "admitted" as const,
					lastRead: async (_machineId, _userId, since) => {
						asked.push(since);
						return { machine: MACHINE, refused: refusedAt >= since };
					},
				},
				MACHINE,
				{ repository: "octo-org/score", purpose: "run", run: "run-1", document: "D_1" },
			).then(grant => "token" in grant, () => false);
		expect(await ask(NOW.getTime() - 1)).toBe(true);
		// Asked about refusals since the admission check, by the clock refusals are recorded on.
		expect(asked).toEqual([NOW.getTime()]);
	});

	it("asks about refusals since its person's admission was checked on the clock refusals are recorded on, not this process's", async () => {
		let github = app();
		let { value } = deps(github, { run: { kind: "build", starter: "alice" } });
		let asked: number[] = [];
		// This process's clock runs a minute ahead of the clock refusals are recorded on, and GitHub's
		// refusal of alice is recorded ten seconds after her admission is checked.
		let refusedAt = NOW.getTime() + 10_000;
		let out = await launchGitHubToken(
			{
				...value,
				now: () => NOW.getTime() + 60_000,
				stamp: async () => NOW.getTime(),
				admitted: async () => "admitted" as const,
				lastRead: async (_machineId, _userId, since) => {
					asked.push(since);
					return { machine: MACHINE, refused: refusedAt >= since };
				},
			},
			MACHINE,
			{ repository: "octo-org/score", purpose: "run", run: "run-1", document: "D_1" },
		).then(grant => "token" in grant, () => false);
		expect(asked).toEqual([NOW.getTime()]);
		expect(out).toBe(false);
	});

	it("is kept with how this process's clock stood as its person's admission was checked, so a refusal revokes it though the clock stepped back while it was minted", async () => {
		let github = app();
		let { value } = deps(github, { run: { kind: "build", starter: "alice" } });
		let started: string[] = [];
		let registry = issuedTokens({
			revoke: async token => void started.push(token),
			live: async () => true,
		});
		let wall = NOW.getTime();
		let monotonic = 1_000;
		let now = spyOn(Date, "now").mockImplementation(() => wall);
		let elapsed = spyOn(performance, "now").mockImplementation(() => monotonic);
		try {
			let error = await refused(launchGitHubToken(
				{
					...value,
					now: () => Date.now(),
					admitted: async () => "admitted" as const,
					// This process's wall clock steps back a minute while the token is minted, then GitHub's
					// refusal of alice is heard: after her admission was checked.
					signer: {
						mint: async (...args) => {
							monotonic += 5_000;
							wall += 5_000 - 60_000;
							return { ...await value.signer!.mint(...args), expiresAt: wall + 3_600_000 };
						},
					},
					app: {
						...github,
						canPush: async (...args) => {
							monotonic += 1_000;
							wall += 1_000;
							registry.userEnded("alice", new Date(wall));
							return await github.canPush(...args);
						},
					},
					issued: registry,
				},
				MACHINE,
				{ repository: "octo-org/score", purpose: "run", run: "run-1", document: "D_1" },
			));
			expect(error.code).toBe("run-unknown");
			await Bun.sleep(5);
			expect(started).toEqual(["ghs_1"]);
		} finally {
			now.mockRestore();
			elapsed.mockRestore();
		}
	});

	it("is kept as minted when its person's admission was checked, so a refusal sent after that check revokes it", async () => {
		let github = app();
		let { value } = deps(github, { run: { kind: "build", starter: "alice" } });
		let started: string[] = [];
		let registry = issuedTokens({
			revoke: async token => void started.push(token),
			live: async () => true,
		});
		let sent = 0;
		let error = await refused(launchGitHubToken(
			{
				...value,
				admitted: async () => "admitted" as const,
				// GitHub sends a refusal of alice while the token is minted; it is heard only once the
				// token is kept, and covers what was minted on her word before it was sent.
				signer: {
					mint: async (...args) => {
						await Bun.sleep(5);
						sent = Date.now();
						await Bun.sleep(5);
						return { ...await value.signer!.mint(...args), expiresAt: Date.now() + 3_600_000 };
					},
				},
				app: {
					...github,
					canPush: async (...args) => {
						registry.userEnded("alice", new Date(sent));
						return await github.canPush(...args);
					},
				},
				issued: registry,
			},
			MACHINE,
			{ repository: "octo-org/score", purpose: "run", run: "run-1", document: "D_1" },
		));
		expect(error.code).toBe("run-unknown");
		expect(started).toEqual(["ghs_1"]);
	});

	it("only says whether it would go out when asked to check, and never to a person's own machine", async () => {
		let github = app();
		expect(
			await launchGitHubToken(deps(github).value, MACHINE, {
				repository: "octo-org/score",
				purpose: "check",
			}),
		).toEqual({ ok: true });
		expect(github.calls).toEqual(["installation octo-org/score"]);
		let refusedCheck = await refused(launchGitHubToken(
			deps(app({ contents: "read" })).value,
			MACHINE,
			{ repository: "octo-org/score", purpose: "check" },
		));
		expect(refusedCheck.code).toBe("app-cannot-push");
		// Chopin runs nothing on a person's own machine, so it is told it would get no token.
		let own = await refused(launchGitHubToken(
			deps(app()).value,
			{ id: "M_2", owner: { kind: "user", userId: "U_bob" } } as StoredMachine,
			{ repository: "octo-org/score", purpose: "check" },
		));
		expect(own).toMatchObject({
			code: "repository-forbidden",
			message: "Chopin runs no work on a person's own machine, so it gets no token for "
				+ "octo-org/score.",
		});
	});

	it("is minted by the signer as a machine's, for the repository Chopin recorded for its document", async () => {
		let github = app();
		let { value, signed } = deps(github, {
			run: { kind: "build", starter: "alice", machineId: "M_1" },
		});
		await launchGitHubToken(value, MACHINE, {
			repository: "octo-org/score",
			purpose: "run",
			run: "run-1",
			document: "D_1",
		});
		expect(signed).toEqual(["machine"]);
		// A Planner asking for another repository than its document's gets nothing minted.
		let other = deps(github);
		let error = await refused(launchGitHubToken(other.value, MACHINE, {
			repository: "octo-org/score",
			purpose: "planner",
			document: "D_other",
		}));
		expect(error).toMatchObject({
			code: "run-unknown",
			message:
				"Chopin has no document of this machine's work in octo-org/score, so it gets no token there.",
		});
		expect(other.signed).toEqual([]);
	});

	it("is refused as the App's, saying why, when the signer won't mint it", async () => {
		let github = app();
		let { value } = deps(github);
		let error = await refused(launchGitHubToken(
			{
				...value,
				signer: {
					mint: async () => {
						throw new SignerRefusal(
							"repository-not-found",
							"GitHub's octo-org/score isn't the repository Chopin recorded: it was deleted, or its name "
								+ "now belongs to another repository.",
						);
					},
				},
			},
			MACHINE,
			{ repository: "octo-org/score", purpose: "planner", document: "D_1" },
		));
		expect(error).toMatchObject({
			code: "app-cannot-push",
			message:
				"GitHub's octo-org/score isn't the repository Chopin recorded: it was deleted, or its name "
				+ "now belongs to another repository.",
		});
	});

	it("is minted again for a renewal after a deploy, by a signer that kept nothing, never sharing a token", async () => {
		let github = app();
		let minted = 0;
		let signerApp = {
			installation: github.installation,
			repositoryNumber: async () => 4321,
			writeToken: async (
				_installation: string,
				_repository: number,
				permissions: AppPermissions,
			) => ({
				token: `ghs_write_${++minted}`,
				expiresAt: NOW.getTime() + 3_600_000,
				permissions,
			}),
		};
		let request = { repository: "octo-org/score", purpose: "planner", document: "D_1" } as const;
		let before = new AppSigner({ app: signerApp, workflowEdits: () => false });
		let first = await launchGitHubToken(
			{ ...deps(github).value, signer: before },
			MACHINE,
			request,
		);
		let renewed = await launchGitHubToken(
			{ ...deps(github).value, signer: before },
			MACHINE,
			request,
		);
		// The deploy: a new process, with a signer of its own and nothing kept from the old one.
		let after = new AppSigner({ app: signerApp, workflowEdits: () => false });
		let afterDeploy = await launchGitHubToken(
			{ ...deps(github).value, signer: after },
			MACHINE,
			request,
		);
		expect([first, renewed, afterDeploy].map(grant => "token" in grant && grant.token)).toEqual([
			"ghs_write_1",
			"ghs_write_2",
			"ghs_write_3",
		]);
	});
});
