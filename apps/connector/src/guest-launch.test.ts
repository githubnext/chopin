import { expect, test } from "bun:test";
import { GUEST_HOME, GUEST_LAUNCH_PATH, GUEST_TOOLS, guestLaunchPlan } from "./guest-launch";
import { GUEST_WORK, within } from "./launch-spec";
import { credentialFolder } from "./guest-protocol";
import type { Launch } from "./sandbox";

const base = "/var/lib/chopin";
const tokens = `${base}/guests/planner-ab12/launch.tokens`;
const agent = `${base}/guests/planner-ab12/launch.agent`;

/** A Planner's launch as the `vm` engine is given one: its work in its guest, its state on the host. */
function planner(given: Partial<Launch> = {}): Launch {
	return {
		command: ["/opt/chopin/node/bin/node", "/opt/chopin/atomic/index.js", "acp"],
		cwd: "/work/hello-world",
		env: {
			CHOPIN_MCP_TOKEN_FILE: `${tokens}/mcp`,
			CHOPIN_PLANNER_TOKEN_FILE: `${tokens}/planner`,
			ATOMIC_AGENT_DIR: `${agent}/atomic`,
			CHOPIN_WORKTREE: "/work/hello-world",
			LANG: "C.UTF-8",
		},
		stdin: "pipe",
		own: [tokens, agent],
		agentHome: agent,
		writable: [agent],
		kind: "planner",
		...given,
	};
}

test("a guest launch reads its credentials on the guest's tmpfs and keeps its agent's state at home, never on the host", () => {
	let plan = guestLaunchPlan(planner(), { launchId: "launch-1", base, tokens });
	let credentials = credentialFolder("launch-1");
	expect(plan).toEqual({
		argv: ["/opt/chopin/node/bin/node", "/opt/chopin/atomic/index.js", "acp"],
		cwd: "/work/hello-world",
		env: {
			CHOPIN_MCP_TOKEN_FILE: `${credentials}/mcp`,
			CHOPIN_PLANNER_TOKEN_FILE: `${credentials}/planner`,
			ATOMIC_AGENT_DIR: `${GUEST_HOME}/atomic`,
			CHOPIN_WORKTREE: "/work/hello-world",
			LANG: "C.UTF-8",
			HOME: GUEST_HOME,
			USER: "root",
			LOGNAME: "root",
			PATH: GUEST_LAUNCH_PATH,
		},
		tokens,
	});
	// No credential is named on the guest's own disk, which each save keeps: only on its tmpfs.
	expect(credentials.startsWith("/run/chopin/launches/")).toBe(true);
	for (let name of ["CHOPIN_MCP_TOKEN_FILE", "CHOPIN_PLANNER_TOKEN_FILE"]) {
		expect(plan.env[name]!.startsWith(`${credentials}/`), name).toBe(true);
		expect(plan.env[name]!.startsWith(GUEST_HOME), name).toBe(false);
		expect(plan.env[name]!.startsWith("/work"), name).toBe(false);
	}
});

test("a launch naming any other folder of this machine, or a field a guest machine has no copy of, is refused, naming both", () => {
	let refused: Array<[string, Partial<Launch>, string]> = [
		[
			"reads outside the tools disk",
			{ reads: ["/home/person/checkout"] },
			"its reads names /home/person/checkout",
		],
		["a host repository", {
			repository: { source: `${base}/guests/planner-ab12/repo/.git`, path: "/work/hello-world" },
		}, `its repository names ${base}/guests/planner-ab12/repo/.git`],
		["a host disk", { disk: `${base}/disks/doc-1` }, `its disk names ${base}/disks/doc-1`],
		["a host snapshot", {
			snapshot: { exportsDirectory: "/srv/snapshots/exports", slot: "slot-1" },
		}, "its snapshot names /srv/snapshots/exports"],
		["a fast-forward from a host git directory", {
			fastForward: {
				folder: ".chopin-fast-forward.abcdefghijklmnop",
				source: `${base}/repo.git`,
				head: "a".repeat(40),
			},
		}, `its fastForward names ${base}/repo.git`],
		[
			"another folder of its own",
			{ own: [tokens, agent, `${base}/elsewhere`] },
			`its own names ${base}/elsewhere`,
		],
		[
			"another folder it writes",
			{ writable: [agent, `${base}/scratch`] },
			`its writable names ${base}/scratch`,
		],
		[
			"a working directory outside the guest's work",
			{ cwd: "/tmp/elsewhere" },
			"its cwd names /tmp/elsewhere",
		],
		["an environment value in the state directory", {
			env: { CHOPIN_JOURNAL: `${base}/guests/planner-ab12/journal.json` },
		}, `its environment's CHOPIN_JOURNAL names ${base}/guests/planner-ab12/journal.json`],
		["a PATH-like value naming one", {
			env: { NODE_PATH: `/opt/chopin/lib:${base}/modules` },
		}, `its environment's NODE_PATH names ${base}/modules`],
		["a command naming one", {
			command: ["node", `${base}/bridge.mjs`],
		}, `its command names ${base}/bridge.mjs`],
	];
	for (let [what, given, words] of refused) {
		expect(() => guestLaunchPlan(planner(given), { launchId: "launch-1", base, tokens }), what)
			.toThrow(words);
	}
	// The tools disk is the one host folder it may read.
	expect(
		guestLaunchPlan(planner({ reads: ["/opt/chopin/atomic"] }), {
			launchId: "launch-1",
			base,
			tokens,
		}).cwd,
	)
		.toBe("/work/hello-world");
});

test("a guest launch's folders never hold one another: home, work, credentials and the tools disk", () => {
	let folders = [GUEST_HOME, GUEST_WORK, credentialFolder("launch-1"), GUEST_TOOLS];
	for (let one of folders) {
		for (let other of folders) {
			if (one !== other) expect(within(one, other), `${one} in ${other}`).toBe(false);
		}
	}
});

test("every path in a value is checked: each in a list, one after an option's =, and one that leaves its mapped folder", () => {
	let refused: Array<[string, Partial<Launch>, string]> = [
		["a list whose first member is mapped", {
			env: { NODE_PATH: `${agent}/modules:${base}/elsewhere` },
		}, `names ${base}/elsewhere`],
		[
			"an option's path",
			{ command: ["node", `--env-file=${base}/elsewhere`] },
			`names ${base}/elsewhere`,
		],
		["a mapped folder left through ..", {
			env: { CHOPIN_MCP_TOKEN_FILE: `${tokens}/../journal.json` },
		}, `names ${tokens}/../journal.json`],
	];
	for (let [what, given, words] of refused) {
		expect(() => guestLaunchPlan(planner(given), { launchId: "launch-1", base, tokens }), what)
			.toThrow(words);
	}
	let plan = guestLaunchPlan(
		planner({
			command: ["node", `--env-file=${tokens}/env`],
			env: { NODE_PATH: `${agent}/modules:/opt/chopin/lib` },
		}),
		{ launchId: "launch-1", base, tokens },
	);
	expect(plan.argv).toEqual(["node", `--env-file=${credentialFolder("launch-1")}/env`]);
	expect(plan.env.NODE_PATH).toBe(`${GUEST_HOME}/modules:/opt/chopin/lib`);
});

test("a restored Planner's move to its branch's head is its guest's own, from no host git directory", () => {
	let folder = ".chopin-fast-forward.abcdefghijklmnop";
	expect(
		guestLaunchPlan(planner({ fastForward: { folder, head: "a".repeat(40) } }), {
			launchId: "launch-1",
			base,
			tokens,
		}).fastForward,
	)
		.toEqual({ folder, head: "a".repeat(40) });
	// Without a head, only the folder an earlier move left is cleaned up, in the guest.
	expect(
		guestLaunchPlan(planner({ fastForward: { folder } }), { launchId: "launch-1", base, tokens })
			.fastForward,
	)
		.toEqual({ folder });
	for (let given of [{ folder: "elsewhere" }, { folder, head: "not-a-commit" }]) {
		expect(
			() =>
				guestLaunchPlan(planner({ fastForward: given }), { launchId: "launch-1", base, tokens }),
			given.folder,
		)
			.toThrow("its move to the branch's head names a folder or a commit it can't use");
	}
});
