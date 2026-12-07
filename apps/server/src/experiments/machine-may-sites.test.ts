import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { castOptions, machineSites, unexcused } from "../testing/machine-may-sites";
import { CREDENTIAL_PURPOSES } from "./machine-may";

import type { CredentialPurpose } from "./machine-may";

const ROOT = join(import.meta.dir, "..");

/**
 * Each credential a machine is handed or honoured with, by the calls that mint or verify it, as
 * `receiver.method` (the last name of each).
 */
const CREDENTIAL_CALLS: Record<CredentialPurpose, readonly string[]> = {
	"planner-credential": ["plannerCredentials.put", "plannerCredentials.find"],
	"planner-link": ["planners.redeem", "planners.current"],
	"github-token": ["app.token", "signer.mint"],
	"mcp-token": ["tokens.mint", "tokens.read"],
	"ai-launch": [
		"aiPlaceholders.put",
		"aiPlaceholders.find",
		"aiPlaceholders.findLaunch",
		"tokens.mintAiLaunch",
		"#launchTokens.readAiLaunch",
	],
	"repository-login": ["server.ensureLogin"],
	"snapshot-store": ["snapshots.grant", "snapshots.probe"],
};

/** Where a read or a call needn't pass `machineMay`, each with why. */
const EXCUSED = new Map([
	[
		"github/as-app.ts, token(): deps.signer.mint",
		"a token the hosted pull request tools keep on the server for one call; no machine is handed it",
	],
	[
		"experiments/git-staging-sweep.ts, deleteGitHubStagingRef(): deps.signer.mint",
		"a short-lived server-only token that deletes one stale staging ref and is revoked at once; no machine is handed it",
	],
	[
		"experiments/routes.ts, cloneToken(): signer.mint",
		"a builder's clone token, for one repository and no document: its live builder lease is its gate (`builderHandoff`), as `machineMay` says yes only for a document's launch",
	],
	[
		"ai/credentials.ts, AiCredentials.endHeld(): this.#storage.aiPlaceholders.findLaunch",
		"ends a launch, which hands nothing out",
	],
	[
		"ai/credentials.ts, AiCredentials.#launchNamed(): this.#launchTokens.readAiLaunch",
		"reads which launch a model relay token stands for; what then serves the launch passes machineMay through #launchLive",
	],
	[
		"auth/machines.ts, Machines.issueToken(): found.revokedAt",
		"the machine's own token, which says who is asking, not what it may hold",
	],
	[
		"auth/machines.ts, Machines.#promote(): machine.revokedAt",
		"the machine's own token, which says who is asking, not what it may hold",
	],
	[
		"auth/machines.ts, Machines.#live(): machine.revokedAt",
		"the machine's own token, which says who is asking, not what it may hold",
	],
	[
		"auth/machines.ts, Machines.#revoked(): found.revokedAt",
		"tells a revocation that took place, which hands nothing out",
	],
	[
		"chat/sender-access.ts, senderWrites(): app.token",
		"a read Chopin makes itself, of whether a message's sender may still write; it reaches no machine",
	],
	[
		"experiments/launch-reader.ts, repositoryReader(): app.token",
		"a read Chopin makes itself, of the repository a launch is in; it reaches no machine",
	],
	[
		"experiments/routes.ts, unspent(): machine.spentAt",
		"whether a pool machine may serve again, for the line and what the pool shows; it hands nothing out",
	],
	[
		'experiments/routes.ts, route("POST", "/api/connector/snapshot-probe"): snapshots.probe',
		"a pool machine's credential for its own scratch prefix, which reaches no document's saved files",
	],
	[
		'experiments/routes.ts, route("DELETE", "/api/pool/machines/:id/drain") › connections.locked("pool"): machine.revokedAt',
		"takes back a pool machine's drain mark, which hands nothing out",
	],
	[
		"experiments/routes.ts, runnerFacts(): (await auth.storage.machines.get(machineId))?.revokedAt",
		"tells a runner's state machine what is so of it now, revoked included, which hands nothing out",
	],
	[
		"experiments/routes.ts, spareNow(): machine.spentAt",
		"whether a pool machine is a spare the line may lease, which hands nothing out",
	],
	[
		"experiments/routes.ts, storedRunner(): machine.spentAt",
		"reads a pool machine's runner from storage, as the pool's runners are read or one is read again, which hands nothing out",
	],
	[
		"experiments/routes.ts, leasedRunner(): machine.revokedAt",
		"what a pool machine is leased as, which hands nothing out",
	],
	[
		"experiments/routes.ts, leasedRunner(): machine.spentAt",
		"what a pool machine is leased as, which hands nothing out",
	],
	[
		"experiments/routes.ts, pairedMachine(): machine.revokedAt",
		"finds the Planners an earlier process left, so their copies end before they move; a revoked "
		+ "machine's credentials ended with it",
	],
	[
		"experiments/routes.ts, pooled(): older.revokedAt",
		"pairs a pool machine anew in place of an older one of its name, which hands nothing out",
	],
	[
		"experiments/routes.ts, plannerCredential(): auth.storage.plannerCredentials.find",
		"the stored credential an MCP token or a repository login is asked with; each of those passes "
		+ "machineMay itself",
	],
	[
		'experiments/routes.ts, route("POST", "/api/connector/machine/revoke"): machine.revokedAt',
		"answers a machine revoking itself, which hands nothing out",
	],
	[
		"experiments/routes.ts, poolCounts(): machine.spentAt",
		"counts the pool's machines for the operator, which hands nothing out",
	],
	[
		"experiments/routes.ts, poolMade(): machine.spentAt",
		"counts the sizes the pool's machines were made at, which hands nothing out",
	],
	[
		"experiments/routes.ts, forkCapable(): machine.spentAt",
		"tells whether a fork may be taken, which hands nothing out",
	],
	[
		"experiments/routes.ts, copierReady(): machine.spentAt",
		"tells whether a fork of sealed saved files may be taken, which hands nothing out",
	],
	[
		"experiments/routes.ts, copierMachine(): machine.spentAt",
		"refuses a spent copier early: a copier holds no document runner's lease for machineMay to "
		+ "read, and what it is handed is gated by its copy lease, which storage gives only to an "
		+ "unspent, unrevoked machine (leaseCopier) and reads back for it (openCopy)",
	],
	[
		'experiments/routes.ts, route("POST", "/api/pool/machines/:id/retire"): machine.revokedAt',
		"retires a pool machine for the scaler, which hands nothing out",
	],
	[
		'experiments/routes.ts, route("GET", "/api/pool/demand"): machine.spentAt',
		"tells the scaler what the pool needs, which hands nothing out",
	],
	[
		"harness/remote/endpoint.ts, admitAgent(): planners?.redeem",
		"MachinePlanners.redeem passes machineMay itself, through current (the scan finds its "
		+ "plannerCredentials.find gated)",
	],
	[
		"harness/remote/endpoint.ts, revalidate(): machine.planners.current",
		"MachinePlanners.current passes machineMay itself (the scan finds redeem gated through it)",
	],
	[
		"main.ts, plannerAiReady(): machine.revokedAt",
		"asks GitHub ahead about a person's machine's owner, which hands nothing out; a pool machine "
		+ "has no owner",
	],
]);

/**
 * The server's own TypeScript: not its tests, nor what they stand in with (`testing/`), nor
 * storage, which keeps a machine's fields and decides nothing about what it holds, nor the gate.
 */
function serverSources(folder = ROOT): Array<{ file: string; text: string }> {
	return readdirSync(folder, { withFileTypes: true }).flatMap(entry => {
		let path = join(folder, entry.name);
		if (entry.isDirectory()) {
			return folder === ROOT && ["testing", "storage"].includes(entry.name)
				? []
				: serverSources(path);
		}
		let file = relative(ROOT, path);
		return file.endsWith(".ts") && !/\.test(-fixtures)?\.ts$/.test(file)
				&& file !== "experiments/machine-may.ts"
			? [{ file, text: readFileSync(path, "utf8") }]
			: [];
	});
}

/**
 * What issues or honours a machine's credential and must be handed the gate (`machineMay`): each
 * class by the argument that holds its options, and each function by the argument that holds the
 * sources it checks against.
 */
const GATED = {
	classes: new Map([
		["AiCredentials", 0],
		["RepositoryStores", 0],
		["MachinePlanners", 0],
		["PlannerAttachments", 2],
	]),
	functions: new Map([["launchGitHubToken", 0], ["mintMcpToken", 0], ["liveMcpLaunch", 0], [
		"liveRun",
		0,
	]]),
};

/** All of the server's TypeScript, its tests and what they stand in with included. */
function everySource(folder = ROOT): Array<{ file: string; text: string }> {
	return readdirSync(folder, { withFileTypes: true }).flatMap(entry => {
		let path = join(folder, entry.name);
		if (entry.isDirectory()) return everySource(path);
		return entry.name.endsWith(".ts")
			? [{ file: relative(ROOT, path), text: readFileSync(path, "utf8") }]
			: [];
	});
}

const CALLS = new Map(
	Object.entries(CREDENTIAL_CALLS).flatMap(([purpose, calls]) =>
		calls.map(call => [call, purpose] as const)
	),
);

test("names the calls of every purpose machineMay is asked for", () => {
	expect(Object.keys(CREDENTIAL_CALLS).sort()).toEqual([...CREDENTIAL_PURPOSES].sort());
	for (let calls of Object.values(CREDENTIAL_CALLS)) expect(calls.length).toBeGreaterThan(0);
}, 60_000);

test(
	"every read of a machine's revocation or spending, and every call minting or verifying a credential it holds, passes machineMay, but where an exception says why",
	() => {
		let sites = machineSites(serverSources(), CALLS);
		// Each purpose's calls are found somewhere, so a renamed store can't leave the scan blind.
		expect(new Set(sites.map(site => site.what))).toEqual(
			new Set([...CREDENTIAL_PURPOSES, "revokedAt", "spentAt"]),
		);
		expect(unexcused(sites, EXCUSED)).toEqual({ unexcused: [], unused: [], ambiguous: [] });
	},
	60_000,
);

test(
	"a site passes machineMay through its own function, or one of the same file that calls it, and an exception names it by file, function and words",
	() => {
		let calls = new Map([["tokens.mint", "mcp-token"]]);
		let check = (text: string, exceptions = new Map<string, string>()) =>
			unexcused(machineSites([{ file: "a.ts", text }], calls), exceptions);
		let clean = { unexcused: [], unused: [], ambiguous: [] };
		expect(check(`
		async function mint(sources) {
			if (!await sources.machineMay("M", "mcp-token", "D")) throw new Error();
			return sources.tokens.mint({});
		}
		class Store {
			#machineMay = async () => true;
			async issue() { await this.#allowed(); return this.tokens.mint({}); }
			async #allowed() { return await this.#machineMay("M", "mcp-token", "D"); }
		}
		let gate = async () => machineMay("M", "mcp-token", "D");
		let read = async (machine) => { await gate(); return [machine].map(m => m.revokedAt); };
	`)).toEqual(clean);
		expect(check(`
		async function mint(sources) { return sources.tokens.mint({}); }
		let ended = (machine) => !!machine?.spentAt;
		route("POST", "/api/x", async request => { let { revokedAt } = request.machine; });
		function later() { return machineMay("M", "mcp-token", "D"); }
		function nested(machine) { let inner = () => machineMay("M"); return machine.revokedAt; }
		route("GET", "/api/y", async () => locked("pool", async m => m.spentAt));
	`)).toEqual({
			unexcused: [
				"a.ts:2: sources.tokens.mint (mcp-token, in mint())",
				"a.ts:3: machine?.spentAt (spentAt, in ended())",
				'a.ts:4: revokedAt (revokedAt, in route("POST", "/api/x"))',
				"a.ts:6: machine.revokedAt (revokedAt, in nested())",
				'a.ts:7: m.spentAt (spentAt, in route("GET", "/api/y") › locked("pool"))',
			],
			unused: [],
			ambiguous: [],
		});
		let excused = new Map([
			["a.ts, mint(): sources.tokens.mint", "excused"],
			["a.ts, mint(): machine.revokedAt", "names nothing"],
			["a.ts, both(): m.spentAt", "names two"],
		]);
		expect(check(
			`
		async function mint(sources) { return sources.tokens.mint({}); }
		function both(m) { return m.spentAt || m.spentAt; }
		function fine(m) { machineMay(m); return m.revokedAt; }
	`,
			new Map([...excused, ["a.ts, fine(): m.revokedAt", "needs none"]]),
		)).toEqual({
			unexcused: [
				"a.ts:3: m.spentAt (spentAt, in both())",
				"a.ts:3: m.spentAt (spentAt, in both())",
			],
			unused: ["a.ts, mint(): machine.revokedAt", "a.ts, fine(): m.revokedAt"],
			ambiguous: ["a.ts, both(): m.spentAt (lines 3, 3)"],
		});
		// Moved to another function, it is no longer excused.
		expect(check("function moved(sources) { return sources.tokens.mint({}); }", excused).unexcused)
			.toEqual(["a.ts:1: sources.tokens.mint (mcp-token, in moved())"]);
		// Writing the field is no read of it.
		expect(check("function write(m) { m.revokedAt = new Date(); return { spentAt: 1 }; }"))
			.toEqual(clean);
		// A call or a field with a letter escaped, in a file that never writes it out, is still itself.
		let escaped = [
			String.raw`function mint(sources) { return sources.t\u006fkens.mint({}); }`,
			String.raw`function read(m) { return m["sp\x65ntAt"]; }`,
		];
		expect(check(escaped.join("\n")).unexcused).toEqual([
			"a.ts:1: sources.t\\u006fkens.mint (mcp-token, in mint())",
			'a.ts:2: m["sp\\x65ntAt"] (spentAt, in read())',
		]);
	},
	60_000,
);

test(
	"nothing builds a module that issues or honours a machine's credential, nor hands one its sources, with a cast on its options, which would let its gate be left out",
	() => {
		expect(castOptions(everySource(), GATED)).toEqual([]);
	},
	60_000,
);

test(
	"a cast on a gated module's options is found there, through the variable it comes from, and on a class that extends it",
	() => {
		let found = castOptions([{
			file: "a.ts",
			text: `
			new AiCredentials({ storage } as never);
			let options = { storage } as unknown as AiCredentialsOptions;
			new AiCredentials(options);
			class Runner extends AiCredentials {}
			new Runner(<never> { storage });
			new PlannerAttachments(auth as never, 60_000, { machineMay });
			new PlannerAttachments(auth, 60_000, { machineMay } as never);
			launchGitHubToken(deps as never, machine, request);
			launchGitHubToken(deps, machine as never, request);
			new AiCredentials({ storage, machineMay });
		`,
		}, {
			// With a letter escaped, in a file that never writes it out, a class is still itself.
			file: "b.ts",
			text: String.raw`new Ai\u0043redentials({ storage } as never);`,
		}], GATED);
		expect(found).toEqual([
			"a.ts:2: AiCredentials",
			"a.ts:4: AiCredentials",
			"a.ts:6: Runner",
			"a.ts:8: PlannerAttachments",
			"a.ts:9: launchGitHubToken",
			"b.ts:1: AiCredentials",
		]);
	},
	60_000,
);
