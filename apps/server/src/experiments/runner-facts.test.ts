import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { runnerFactSiteName, runnerFactSites } from "../testing/runner-fact-sites";

const ROOT = join(import.meta.dir, "..");

/** The writes of a fact a pool runner decides from, by the call that writes it. */
const FACT_CALLS = new Map([
	["machines.drain", "draining"],
	["connections.drain", "draining"],
	["channels.setNeeds", "needs"],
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
		"chat/service.ts, setNeeds(): context.auth.storage.channels.setNeeds",
		"the Planner's own set_document_needs, which waits for `needsChanged`: its runner hears it first",
	],
	[
		"mcp/hosted.ts, set(): auth.storage.channels.setNeeds",
		"set_document_needs, which waits for `onNeedsChanged`: its runner hears it first",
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

test("every write of a pool runner's draining, needs, lease or spend, and every drain route, goes through its event, or says why not", () => {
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
});

test("the scan finds a write that goes through no runner's event, and a drain route that doesn't", () => {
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
	]);
});
