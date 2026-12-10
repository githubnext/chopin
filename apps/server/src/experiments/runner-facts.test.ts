import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import {
	mirrorWriteSites,
	runnerFactSiteName,
	runnerFactSites,
	runnerReadSites,
} from "../testing/runner-fact-sites";
import type { RunnerReadSite } from "../testing/runner-fact-sites";
import type { RunnerState } from "./runner-machine";

const ROOT = join(import.meta.dir, "..");

/** The writes of a fact a pool runner decides from, by the call that writes it. */
const FACT_CALLS = new Map([
	["machines.drain", "draining"],
	["connections.drain", "draining"],
	["channels.setNeeds", "needs"],
	["channels.fixOs", "needs"],
	["machines.lease", "lease"],
	["machines.spend", "spend"],
]);

/** What a runner hears its events through: a function that calls one goes through it. */
const GATES = new Set(["runnerEvent()", "applyRunner()"]);

/** Where a fact is written without going through a runner's event, each with why. */
const EXCUSED = new Map([
	[
		"experiments/routes.ts, perform(): auth.storage.machines.spend",
		"the spend a runner owes, carried out from what it owes (`carryOut`), which tells it once done",
	],
	[
		'experiments/routes.ts, route("POST", "/api/connector/connections"): connections.drain',
		"puts the drain mark storage keeps, which its runner was read back with, on a new connection",
	],
	[
		"experiments/needs.ts, setDocumentNeeds(): channels.setNeeds",
		"every way needs are set goes through it, and the runtime's `setNeeds` (the needs route and "
		+ "both set_document_needs) then waits for `needsChanged`: its runner hears it first",
	],
	[
		"experiments/routes.ts, fixOs(): auth.storage.channels.fixOs",
		"names the OS the document runs on now, the pool's default where it named none: what it needs "
		+ "of a machine is the same",
	],
]);

/** The server's sources, but storage's own and what only tests use. */
function sources(dir: string): Array<{ file: string; text: string }> {
	return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
		let path = join(dir, entry.name);
		let file = relative(ROOT, path);
		if (entry.isDirectory()) {
			return ["storage", "testing"].includes(file) || entry.name === "node_modules"
				? []
				: sources(path);
		}
		if (!/\.tsx?$/.test(entry.name) || /\.test(-fixtures)?\.tsx?$/.test(entry.name)) return [];
		return [{ file, text: readFileSync(path, "utf8") }];
	});
}

test(
	"every write of a pool runner's draining, needs, lease or spend, and every drain route, goes through its event, or says why not",
	() => {
		let sites = runnerFactSites(sources(ROOT), FACT_CALLS, GATES);
		let needing = sites.filter(site => !site.gated);
		let unexcused = needing.filter(site => !EXCUSED.has(runnerFactSiteName(site))).map(site =>
			`${site.file}:${site.line}: ${site.written} (${site.what}, in ${site.scope})`
		);
		let unused = [...EXCUSED.keys()].filter(key =>
			needing.filter(site => runnerFactSiteName(site) === key).length !== 1
		);
		expect(unexcused).toEqual([]);
		expect(unused).toEqual([]);
		// Each kind is found where it is: the scan still sees what it checks.
		expect(new Set(sites.map(site => site.what))).toEqual(
			new Set(["draining", "needs", "lease", "spend", "drain route"]),
		);
		expect(sites.filter(site => site.what === "drain route").map(site => site.gated)).toEqual([
			true,
			true,
		]);
	},
	60_000,
);

test(
	"the scan finds a write that goes through no runner's event, and a drain route that doesn't",
	() => {
		let sites = runnerFactSites(
			[{
				file: "x.ts",
				text: `
				function undrain(id) { return auth.storage.machines.drain(id); }
				async function settle(id) { await runnerEvent(id, { type: "tick" }); }
				function drain(id) { auth.storage.machines.drain(id, now); return settle(id); }
				route("DELETE", "/api/pool/machines/:id/drain", async () => { connections.drain(id, false); });
				route("POST", "/api/pool/machines/:id/drain", async () => { await settle(id); });
			`,
			}, {
				// With a letter escaped, in a file that never writes it out, a call or a path is still itself.
				file: "escaped.ts",
				text: String.raw`
				function escaped(id) { return auth.storage.machines.dr\u0061in(id); }
				route("PUT", "/api/pool/machines/:id/dr\x61in", async () => {});
			`,
			}],
			FACT_CALLS,
			GATES,
		);
		expect(sites.map(site => [site.scope, site.written, site.gated])).toEqual([
			["undrain()", "auth.storage.machines.drain", false],
			["drain()", "auth.storage.machines.drain", true],
			["top level", '"DELETE" "/api/pool/machines/:id/drain"', false],
			['route("DELETE", "/api/pool/machines/:id/drain")', "connections.drain", false],
			["top level", '"POST" "/api/pool/machines/:id/drain"', true],
			["escaped()", "auth.storage.machines.dr\\u0061in", false],
			["top level", '"PUT" "/api/pool/machines/:id/dr\\x61in"', false],
		]);
	},
	60_000,
);

/**
 * A runner's state, as `runner-machine.ts` keeps it: what only its predicates read. Every field,
 * as its type says, so a field added there is scanned for here too, or this doesn't compile.
 */
const STATE_FIELDS: Record<keyof RunnerState, true> = {
	vm: true,
	lease: true,
	builder: true,
	closeWhy: true,
	gone: true,
	connected: true,
	awaySince: true,
	draining: true,
	planner: true,
	saved: true,
	saveWordDue: true,
	saveWaitDone: true,
	heldForSave: true,
	turnAsked: true,
	turnEndedAt: true,
	idleSince: true,
	unsentTurn: true,
	pending: true,
	copies: true,
	stopping: true,
	runs: true,
	queued: true,
	started: true,
	quietSince: true,
	claimed: true,
	unused: true,
	attachedAt: true,
	restoredAt: true,
	reported: true,
	loadedAt: true,
	savedUnknown: true,
	startingSince: true,
	signedOutSince: true,
	startFault: true,
};
const RUNNER_FIELDS = new Set(Object.keys(STATE_FIELDS));

/**
 * What carries out a pool effect: a copy's end, a Planner's move, and storage's spend, lease (a
 * runner's or a builder's) and drain.
 */
const EFFECTS = new Set([
	"endLaunchCopy",
	"endPoolCopy",
	"movePoolPlanner",
	"machines.spend",
	"machines.lease",
	"machines.leaseBuilder",
	"machines.drain",
	"connections.drain",
]);

/** Where a runner's effects are carried out: what its step asks (`applyRunner`) and owes (`carryOut`). */
const CARRIERS = new Set(["applyRunner()", "perform()", "endLost()", "endRunnerPlanner()"]);

/** A read or a call as an excuse names it: its file, its function and what it calls as written. */
const name = ({ file, scope, written }: RunnerReadSite) => `${file}, ${scope}: ${written}`;

/** Where a pool effect is carried out elsewhere, each with why. */
const EFFECTS_EXCUSED = new Map([
	[
		"experiments/routes.ts, poolPlannerMachine(): movePoolPlanner",
		"a Planner the line placed on a person's own machine that can't run it now moves; a runner's own is kept (`readyFor`)",
	],
	[
		"experiments/routes.ts, plannerAsked(): movePoolPlanner",
		"a Planner placed for someone with no sign-in here moves to whoever asks, on a person's machine",
	],
	[
		"experiments/routes.ts, settlePool(): endPoolCopy",
		"ends the copies the line holds (`poolCopies`) of launches moved off a machine, a person's or a spare",
	],
	[
		"experiments/routes.ts, settlePool(): movePoolPlanner",
		"a Planner on a person's machine, or a spare, that no longer runs it moves",
	],
	[
		"experiments/routes.ts, poolMachineLost(): endPoolCopy",
		"what a pool machine that isn't a runner held when it was lost ends there",
	],
	[
		"experiments/routes.ts, finishYield(): endLaunchCopy",
		"a Planner gives its room to what waits on the same machine: its copy there ends before the room frees",
	],
	[
		"experiments/routes.ts, endCopy(): endLaunchCopy",
		"a build a machine said it had no room for goes back in line once its copy there ends",
	],
	[
		"experiments/routes.ts, endPoolCopy(): endLaunchCopy",
		"the line's own end of a copy, which `endPoolCopy` keeps in `poolCopies` until done",
	],
	[
		'experiments/routes.ts, route("POST", "/api/connector/connections"): connections.drain',
		"puts the drain mark storage keeps, which its runner was read back with, on a new connection",
	],
]);

test(
	"outside runner-machine.ts, nothing reads a runner's state but through its predicates, and its effects are carried out only where its steps are",
	() => {
		let sites = runnerReadSites(
			sources(ROOT).filter(({ file }) => file !== "experiments/runner-machine.ts"),
			RUNNER_FIELDS,
			EFFECTS,
			CARRIERS,
		);
		expect(
			sites.filter(site => site.what === "field").map(site =>
				`${site.file}:${site.line}: ${site.written}`
			),
		)
			.toEqual([]);
		let effects = sites.filter(site => site.what === "effect");
		expect(
			effects.filter(site => !EFFECTS_EXCUSED.has(name(site))).map(site =>
				`${site.file}:${site.line}: ${name(site)}`
			),
		)
			.toEqual([]);
		// An excuse names calls that are still there: one whose function goes, or no longer makes them,
		// fails.
		expect([...EFFECTS_EXCUSED.keys()].filter(key => !effects.some(site => name(site) === key)))
			.toEqual([]);
	},
	60_000,
);

test(
	"the scan finds a runner's state read off its predicates, and an effect carried out off its steps",
	() => {
		let sites = runnerReadSites(
			[{
				file: "x.ts",
				text: `
				function a(id) { let state = runnerOf(id); return state.vm === "spent"; }
				function b(state: RunnerState) { return state.lease?.document; }
				function c() { for (let [id, runner] of runners()) if (runner.draining) return id; }
				function d(id) { return runners().get(id)?.pending.length; }
				function e(machine) { return machine.lease; }
				async function f(id) { await auth.storage.machines.spend(id, now); movePoolPlanner(item, id); }
				async function perform(id) { await auth.storage.machines.spend(id, now); }
				function i() { for (let [id, state] of Array.from(runnerStates ?? [])) if (state.vm) return id; }
				function j() { return Array.from(runnerStates?.values() ?? []).some(state => state.saved); }
				function k() { return [...runners()].find(([, state]) => state.planner); }
				function l() { return [1].some(state => state.saved); }
			`,
			}, {
				// With a letter escaped, in a file that never writes it out, a name is still itself.
				file: "escaped.ts",
				text: String.raw`
				function g(id) { return r\u0075nnerOf(id).vm; }
				function h() { m\u006fvePoolPlanner(item, id); }
			`,
			}],
			RUNNER_FIELDS,
			EFFECTS,
			CARRIERS,
		);
		expect(sites.map(site => [site.scope, site.what, site.written])).toEqual([
			["a()", "field", "state.vm"],
			["b()", "field", "state.lease"],
			["c()", "field", "runner.draining"],
			["d()", "field", "runners().get(id)?.pending"],
			["f()", "effect", "auth.storage.machines.spend"],
			["f()", "effect", "movePoolPlanner"],
			["i()", "field", "state.vm"],
			["j()", "field", "state.saved"],
			["k()", "field", "state.planner"],
			["g()", "field", "r\\u0075nnerOf(id).vm"],
			["h()", "effect", "m\\u006fvePoolPlanner"],
		]);
	},
	60_000,
);

/**
 * What the server keeps of each runner's Planner's turns is a copy of what storage has: it changes
 * where storage is read back (`storedRunner`, as the pool's runners are read, or a machine is read
 * back after a lease write that may have landed), or in its one writer (`plannerRecord`) once that
 * awaited storage, never before.
 */
test(
	"the server's copy of a runner's Planner record changes only after storage took the change, or where it is read back",
	() => {
		let routes = sources(ROOT).filter(({ file }) => file === "experiments/routes.ts");
		let sites = mirrorWriteSites(routes, new Set(["plannerTurns"]));
		let early = sites.filter(site =>
			!(site.scope === "storedRunner()"
				|| (site.scope === "plannerRecord()" || site.scope === "runnerSnapshotFlushed()")
					&& site.afterAwait)
		).map(site => `${site.file}:${site.line}: ${site.written} (in ${site.scope})`);
		expect(early).toEqual([]);
		expect(new Set(sites.map(site => site.scope))).toEqual(
			new Set(["storedRunner()", "plannerRecord()", "runnerSnapshotFlushed()"]),
		);
	},
	60_000,
);

test("the scan finds a copy changed before its write, and one changed through what it read", () => {
	let sites = mirrorWriteSites([{
		file: "probe.ts",
		text: `
			let kept = new Map();
			async function before(id) { kept.set(id, 1); await write(); }
			async function through(id) { let last = kept.get(id); last.saved = true; await write(); }
			async function after(id) { await write(); kept.set(id, 2); }
			function later(id) { return write().then(async () => { await write(); kept.delete(id); }); }
		`,
	}, {
		// With a letter escaped, in a file that never writes it out, a name is still itself.
		file: "escaped.ts",
		text: String.raw`function escaped(id) { k\u0065pt.clear(); }`,
	}], new Set(["kept"]));
	expect(sites.map(({ scope, afterAwait }) => [scope, afterAwait])).toEqual([
		["before()", false],
		["through()", false],
		["after()", true],
		["later()", true],
		["escaped()", false],
	]);
}, 60_000);
