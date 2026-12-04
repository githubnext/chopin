import { afterAll, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { type ChildProcess, spawnSync } from "node:child_process";
import {
	createMxcSandbox,
	inWork,
	mxcApparmorFix,
	mxcLinuxSupport,
	type MxcRequest,
	mxcRequest,
} from "./mxc-sandbox";
import { GUEST_WORK, type VmSpec } from "./nvx";
import { resourcePool } from "./resources";
import { systemLxcExec } from "./windows-mxc";

let scratch = mkdtempSync(join(tmpdir(), "chopin-mxc-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function spec(over: Partial<VmSpec> = {}): VmSpec {
	return {
		image: { layer: { path: "", uuid: "" }, user: "", path: [], environment: {} },
		shares: [
			{ host: "/base/guests/l1/launch", guest: "/base/guests/l1/launch", mode: "rw" },
			{ host: "/base/guests/l1/launch.tokens", guest: "/base/guests/l1/launch.tokens", mode: "ro" },
			{ host: "/src/app", guest: "/src/app", mode: "ro", denied: ["/src/app/.env"] },
		],
		proxyPort: 1234,
		environment: {
			HOME: "/base/guests/l1/launch.agent",
			HTTPS_PROXY: "http://10.0.0.1:1234",
			no_proxy: "localhost",
			NODE_USE_ENV_PROXY: "1",
			GIT_CONFIG_COUNT: "1",
		},
		command: ["/bin/sh", "-c", "echo 'it''s'", "chopin-launch", "atomic-acp"],
		cwd: "/base/guests/l1/launch/app",
		memoryMib: 0,
		processors: 1,
		hostname: "chopin-1",
		...over,
	};
}

describe("what lxc-exec is asked to run", () => {
	test("each share where the host has it, read-only or writable, its hidden paths denied, and only the proxy out", () => {
		let request = mxcRequest(spec(), "http://127.0.0.1:4321", ["/base/mxc/tools/k1"]);
		expect(request.containment).toBe("bubblewrap");
		expect(request.filesystem).toEqual({
			readwritePaths: ["/base/guests/l1/launch"],
			readonlyPaths: ["/base/guests/l1/launch.tokens", "/src/app", "/base/mxc/tools/k1"],
			deniedPaths: ["/src/app/.env"],
		});
		expect(request.network).toEqual({
			egress: { default: "deny" },
			ingress: { default: "deny", hostLoopback: "deny" },
		});
		expect(request.runtimeConfig).toEqual({ networkProxy: "http://127.0.0.1:4321" });
	});

	test("lxc-exec names its own relay as the proxy, and the command is one shell line of the spec's words", () => {
		let request = mxcRequest(spec(), "http://127.0.0.1:4321");
		expect(request.process.env).toEqual([
			"HOME=/base/guests/l1/launch.agent",
			"GIT_CONFIG_COUNT=1",
			"NODE_USE_ENV_PROXY=1",
		]);
		// A shell reads the line back into the spec's words, a quote in one among them.
		let words = spawnSync("sh", [
			"-c",
			'eval "set -- $1"; printf "%s\\0" "$@"',
			"sh",
			request.process.commandLine,
		], {
			encoding: "utf8",
		}).stdout.split("\0").slice(0, -1);
		expect(words).toEqual(["/bin/sh", "-c", "echo 'it''s'", "chopin-launch", "atomic-acp"]);
		expect(request.process.cwd).toBe("/base/guests/l1/launch/app");
	});
});

test.skipIf(process.platform === "win32")(
	"a launch's repositories are where callers name them, through a link in its sandbox to a folder of its own",
	() => {
		let work = mkdtempSync(join(scratch, "work-"));
		let command = inWork(
			["sh", "-c", 'echo made > "$1/app"; readlink "$1"', "sh", GUEST_WORK],
			work,
		);
		// Run where the link can be made, in place of the sandbox's own root: the folder gets the file.
		let link = join(mkdtempSync(join(scratch, "root-")), "work");
		let here = command.map(word => word === GUEST_WORK ? link : word);
		let ran = spawnSync(here[0]!, here.slice(1), { encoding: "utf8" });
		expect({ status: ran.status, stdout: ran.stdout.trim() }).toEqual({ status: 0, stdout: work });
		expect(readFileSync(join(work, "app"), "utf8")).toBe("made\n");
	},
);

/** What lxc-exec answers: its backends, and how the nested user namespace probe went. */
let answers =
	(backends: unknown, probe: { code: number | null; stdout: string }) => async (args: string[]) =>
		args[0] === "--available-backends" ? { code: 0, stdout: JSON.stringify(backends) } : probe;

describe("whether this machine's MXC runs launches apart", () => {
	let refused = { code: 0, stdout: "nested-userns-refused\n" };

	test("bubblewrap holding launches to the proxy, and a nested user namespace refused: it does", async () => {
		expect(
			await mxcLinuxSupport(
				"lxc-exec",
				answers([{ backend: "bubblewrap", capabilities: ["proxyEnforcement"] }], refused),
			),
		).toEqual({ supported: true });
	});

	test("no bubblewrap that can hold a launch to the proxy: it doesn't, saying what MXC said", async () => {
		let support = await mxcLinuxSupport(
			"lxc-exec",
			answers(
				[{ backend: "bubblewrap", warnings: ["unshare --user --net exited with exit status: 1"] }],
				refused,
			),
		);
		expect(support).toEqual({
			supported: false,
			reason:
				"MXC can't hold a launch to the proxy here: unshare --user --net exited with exit status: 1",
			fix: mxcApparmorFix("lxc-exec"),
		});
		expect(await mxcLinuxSupport("lxc-exec", answers([], refused))).toMatchObject({
			supported: false,
			reason: "MXC finds no bubblewrap here that can hold a launch to the proxy.",
		});
	});

	test("a launch that could make a user namespace of its own, with capabilities: it doesn't, failing closed", async () => {
		let proxied = [{ backend: "bubblewrap", capabilities: ["proxyEnforcement"] }];
		for (let probe of [{ code: 0, stdout: "" }, { code: 1, stdout: "nested-userns-refused" }]) {
			expect(await mxcLinuxSupport("lxc-exec", answers(proxied, probe))).toEqual({
				supported: false,
				reason:
					"A launch in an MXC sandbox here could make a user namespace with capabilities of its own.",
				fix: mxcApparmorFix("lxc-exec"),
			});
		}
	});
});

describe.skipIf(process.platform === "win32")("an MXC sandbox", () => {
	/** A started lxc-exec as the sandbox sees one: it reads its request, then ends when told. */
	function fakeStart(seen: Array<{ request: MxcRequest; procs?: string }>) {
		let children: Array<ChildProcess & EventEmitter> = [];
		let start = (_program: string, args: string[], _stdin: "pipe" | "ignore", procs?: string) => {
			seen.push({
				request: JSON.parse(readFileSync(args[0]!, "utf8")) as MxcRequest,
				...procs ? { procs } : {},
			});
			let child = Object.assign(new EventEmitter(), {
				stdout: new PassThrough(),
				stderr: new PassThrough(),
				stdin: null,
				pid: 4242,
			}) as unknown as ChildProcess & EventEmitter;
			setImmediate(() => child.emit("spawn"));
			children.push(child);
			return child;
		};
		return { start, end: () => children.forEach(child => child.emit("close", 0, null)) };
	}

	async function sandbox(base: string, seen: Array<{ request: MxcRequest }>) {
		let started = fakeStart(seen);
		let tools = join(base, "mxc", "tools", "k1");
		mkdirSync(join(tools, "bin"), { recursive: true });
		let made = await createMxcSandbox({
			directory: base,
			server: "https://chopin.example",
			pool: resourcePool({
				host: { processors: 8, memoryMib: 32_768, multiVcpu: true },
				available: () => 32 * 1024 ** 3,
			}),
			lxcExec: "/opt/mxc/lxc-exec",
			tools: { path: [join(tools, "bin")], reads: [tools], keys: ["k1"] },
			mxc: { version: "1.1.0", sha256: "abc" },
			start: started.start,
		});
		return { made, end: started.end, tools };
	}

	test("a run gets a folder of its own for its repositories and scratch, which goes at its end, and the machine's tools read-only", async () => {
		let base = mkdtempSync(join(scratch, "run-"));
		let launch = join(base, "guests", "l1", "launch");
		mkdirSync(`${launch}.tokens`, { recursive: true });
		let seen: Array<{ request: MxcRequest }> = [];
		let { made, end, tools } = await sandbox(base, seen);
		try {
			expect(made.report).toEqual({ engine: "mxc" });
			let child = made.spawn({
				command: ["sh", "-c", "true"],
				cwd: `${GUEST_WORK}/app`,
				env: { CHOPIN_WORKTREE: `${GUEST_WORK}/app` },
				stdin: "ignore",
				kind: "build",
				own: [`${launch}.tokens`],
				repository: { source: "/usr/share", path: `${GUEST_WORK}/app` },
			});
			await new Promise(resolve => child.once("workload", resolve));
			let { request } = seen[0]!;
			let work = request.filesystem.readwritePaths[0]!;
			expect(work.startsWith(join(base, "mxc", "launches"))).toBe(true);
			expect(existsSync(work)).toBe(true);
			expect(request.filesystem.readonlyPaths).toEqual(
				expect.arrayContaining([`${launch}.tokens`, "/usr/share", tools]),
			);
			expect(request.process.env).toEqual(
				expect.arrayContaining([`CHOPIN_WORKTREE=${GUEST_WORK}/app`, `TMPDIR=${work}/.tmp`]),
			);
			expect(request.process.commandLine).toContain(`mxc-work ${work} ${GUEST_WORK} /bin/sh -c`);
			expect(request.process.env.some(entry => /^https?_proxy=/i.test(entry))).toBe(false);
			end();
			await new Promise(resolve => setTimeout(resolve, 50));
			expect(existsSync(work)).toBe(false);
		} finally {
			await made.close();
		}
	});

	test("a Planner's folder lasts between its launches, in place of a microVM's disk", async () => {
		let base = mkdtempSync(join(scratch, "planner-"));
		let slot = join(base, "guests", "planners", "doc");
		let seen: Array<{ request: MxcRequest }> = [];
		let { made, end } = await sandbox(base, seen);
		try {
			await made.makeDisk!(`${slot}.disk`);
			let child = made.spawn({
				command: ["sh", "-c", "true"],
				cwd: `${GUEST_WORK}/app`,
				env: {},
				stdin: "ignore",
				kind: "planner",
				disk: `${slot}.disk`,
				repository: { source: "/usr/share", path: `${GUEST_WORK}/app` },
			});
			await new Promise(resolve => child.once("workload", resolve));
			expect(seen[0]!.request.filesystem.readwritePaths).toEqual([`${slot}.disk`]);
			end();
			await new Promise(resolve => setTimeout(resolve, 50));
			expect(existsSync(`${slot}.disk`)).toBe(true);
		} finally {
			await made.close();
		}
	});

	test("a program this machine has no tools for is refused before anything starts", async () => {
		let base = mkdtempSync(join(scratch, "none-"));
		let seen: Array<{ request: MxcRequest }> = [];
		let { made } = await sandbox(base, seen);
		try {
			expect(() =>
				made.spawn({
					command: ["no-such-agent-anywhere"],
					cwd: "/",
					env: {},
					stdin: "ignore",
					kind: "build",
				})
			).toThrow("Not run: no-such-agent-anywhere isn't installed on this machine.");
			expect(seen).toEqual([]);
		} finally {
			await made.close();
		}
	});
});

test("an image's own lxc-exec is used only where it is the pinned one", () => {
	let root = mkdtempSync(join(scratch, "opt-"));
	expect(systemLxcExec("x64", root)).toBeUndefined();
	mkdirSync(join(root, "1.1.0", "x64"), { recursive: true });
	writeFileSync(join(root, "1.1.0", "x64", "lxc-exec"), "not MXC's");
	expect(systemLxcExec("x64", root)).toBeUndefined();
});
