import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentKind } from "@chopin/protocol/connector";
import { fetchTo } from "./download";
import { hostSize, type PoolCap, resourcePool, windowsCap } from "./resources";
import type { Sandbox } from "./sandbox";
import { protectStateFolder } from "./windows-acl";
import { ensureMxc, probeMxc } from "./windows-mxc";
import { createWindowsSandbox } from "./windows-sandbox";
import { appIdFor } from "./windows-session";
import { windowsChopinRoot, windowsTar } from "./windows-tools";

/**
 * A Planner and its builds at once in real Windows isolation sessions, sharing one budget of 8 GiB
 * that the session helper holds: on a machine set up as a pool machine whose helper shares a budget.
 * The Planner keeps its memory, and a build that needs more than the Planner leaves, or whose memory
 * the Planner needs, is ended, saying it ran out of memory. Run with `CHOPIN_WINDOWS_VM_REQUIRED=1`
 * there; skipped otherwise, as no CI runner makes isolation sessions.
 */
let required = process.env.CHOPIN_WINDOWS_VM_REQUIRED === "1";
let scratch = required ? mkdtempSync(join(tmpdir(), "chopin-windows-budget-")) : "";
let base = join(scratch, "state");
let sandbox: Sandbox;
let cap: PoolCap;

/**
 * The pool's memory: 8 GiB, so a Planner's floor is 2 GiB and its margin 512 MiB. The cases below
 * are sized to it: a build of 3 GiB beside a Planner of 1 GiB fits; a build growing to 12 GiB can't;
 * a Planner growing to 3.5 GiB beside a build of 4.5 GiB passes the pool less the margin.
 */
const POOL_MIB = 8192;

/**
 * Run with `node -e` in each launch: holds `START` MiB, then, once `GO` names a file that is there
 * (or at once), grows to `END` MiB, 64 MiB every `STEP_MS`, and holds that for `HOLD_MS`. Says what
 * it held and reached; one refused an allocation says so and holds what it has for a minute, as a
 * program that lives on after a failed allocation does, then exits 3.
 */
const HOG = String.raw`
const fs = require('fs');
const held = [];
let mib = 0;
const take = () => { const chunk = Buffer.alloc(64 * 1024 * 1024, 1); held.push(chunk); mib += 64; };
const sleep = ms => new Promise(done => setTimeout(done, ms));
(async () => {
	const start = Number(process.env.START), end = Number(process.env.END), step = Number(process.env.STEP_MS);
	try {
		while (mib < start) take();
		console.log('held ' + mib);
		if (process.env.GO) while (!fs.existsSync(process.env.GO)) await sleep(50);
		while (mib < end) { take(); await sleep(step); }
		console.log('reached ' + mib);
	} catch (e) {
		console.log('refused at ' + mib + ': ' + e.message);
		await sleep(60000);
		process.exit(3);
	}
	await sleep(Number(process.env.HOLD_MS));
	console.log('done');
})();
`;

type Ran = { code: number | null; out: string; events: string[] };

/** Runs one launch of `kind` with `HOG`, given its numbers; `held` hears its first line. */
function run(
	kind: AgentKind,
	env: Record<string, string>,
	held?: () => void,
): Promise<Ran> {
	return new Promise(resolve => {
		let child = sandbox.spawn({
			kind,
			what: `the ${kind} under test`,
			command: ["node", "-e", HOG],
			cwd: "C:\\chopin-work",
			env: { STEP_MS: "50", HOLD_MS: "0", ...env },
			stdin: "ignore",
		});
		let out = "";
		let events: string[] = [];
		child.stdout.on("data", chunk => {
			out += chunk;
			if (held && out.includes("held ")) {
				held();
				held = undefined;
			}
		});
		child.once("out-of-memory", () => events.push("out-of-memory"));
		child.once("exit", () => events.push("exit"));
		child.once("close", code => resolve({ code, out: out.trim(), events }));
	});
}

beforeAll(async () => {
	if (!required) return;
	protectStateFolder(base);
	let wxcExec = await ensureMxc(base, process.arch as "x64" | "arm64", fetchTo, windowsTar());
	let probe = await probeMxc(wxcExec);
	if (!probe.isolationSessions) {
		throw new Error(
			`Windows makes no isolation sessions here${probe.error ? ` (${probe.error})` : ""}.`,
		);
	}
	cap = windowsCap(appIdFor(base));
	sandbox = await createWindowsSandbox({
		directory: base,
		server: "https://chopin.example",
		recipes: new Map([["node", {
			name: "node",
			install: ["Write-Output ok"],
			programs: ["node"],
		}]]),
		pool: resourcePool({ host: hostSize(), saved: { memoryMib: POOL_MIB }, cap }),
		wxcExec,
		download: fetchTo,
	});
	// The helper holds the pool as one budget once it has been told it.
	for (let tries = 0; !cap.shared!() && tries < 60; tries++) await Bun.sleep(250);
	if (!cap.shared!()) {
		throw new Error(`The session helper doesn't share the pool: ${cap.unshared!()}.`);
	}
}, 1_800_000);

afterAll(async () => {
	if (!required) return;
	await sandbox?.close();
	cap?.close?.();
	rmSync(windowsChopinRoot(base), { recursive: true, force: true, maxRetries: 5 });
	rmSync(scratch, { recursive: true, force: true });
}, 300_000);

describe.skipIf(!required)(
	"a Planner and its builds sharing one budget in real Windows sessions",
	() => {
		test("a Planner and a build that fit both run to their end", async () => {
			let [planner, build] = await Promise.all([
				run("planner", { START: "1024", END: "1024", HOLD_MS: "8000" }),
				run("build", { START: "3072", END: "3072", HOLD_MS: "4000" }),
			]);
			expect(planner).toEqual({ code: 0, out: "held 1024\nreached 1024\ndone", events: ["exit"] });
			expect(build).toEqual({ code: 0, out: "held 3072\nreached 3072\ndone", events: ["exit"] });
		}, 600_000);

		test(
			"a build that outgrows the room its Planner leaves is ended, saying it ran out of memory, and the Planner runs on",
			async () => {
				let [planner, build] = await Promise.all([
					run("planner", { START: "1536", END: "1536", HOLD_MS: "20000" }),
					run("build", { START: "0", END: "12288", STEP_MS: "20" }),
				]);
				expect(planner).toEqual({
					code: 0,
					out: "held 1536\nreached 1536\ndone",
					events: ["exit"],
				});
				expect(build.events).toEqual(["out-of-memory", "exit"]);
				expect(build.out).not.toContain("done");
			},
			600_000,
		);

		test(
			"a Planner that grows into what its build holds has the build ended, and none of its own allocations refused",
			async () => {
				let go = join(scratch, "go");
				let building = run(
					"build",
					{ START: "4608", END: "4608", HOLD_MS: "120000" },
					() => writeFileSync(go, ""),
				);
				let planner = await run("planner", { START: "1024", END: "3584", GO: go, HOLD_MS: "2000" });
				let build = await building;
				expect(planner).toEqual({
					code: 0,
					out: "held 1024\nreached 3584\ndone",
					events: ["exit"],
				});
				expect(build.events).toEqual(["out-of-memory", "exit"]);
				expect(build.out).toBe("held 4608\nreached 4608");
			},
			600_000,
		);
	},
);
