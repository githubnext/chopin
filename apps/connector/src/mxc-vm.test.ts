import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GUEST_WORK } from "./nvx";
import { createMxcSandbox, mxcLinuxSupport } from "./mxc-sandbox";
import { resourcePool } from "./resources";
import type { Launch, Sandbox } from "./sandbox";
import { ensureMxc, systemLxcExec } from "./windows-mxc";

/**
 * Launches in real MXC sandboxes, on a Linux machine whose image has MXC's packages and AppArmor
 * profiles (see `docs/sessions/linux.md`): a Linux pool machine's. Run with `CHOPIN_MXC_REQUIRED=1`
 * there; skipped otherwise, as no CI runner has the profiles.
 */
let required = process.env.CHOPIN_MXC_REQUIRED === "1";
let scratch = mkdtempSync(join(tmpdir(), "chopin-mxc-vm-"));
let base = join(scratch, "base");
let lxcExec = "";
let sandbox: Sandbox;
let repository = join(scratch, "repo");

async function download(url: string, path: string) {
	let response = await fetch(url);
	if (!response.ok) throw new Error(`${url}: ${response.status}`);
	await Bun.write(path, response);
}

function git(cwd: string, ...args: string[]) {
	let result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
		cwd,
		encoding: "utf8",
	});
	if (result.status !== 0) throw new Error(result.stderr);
	return result.stdout.trim();
}

beforeAll(async () => {
	if (!required) return;
	mkdirSync(base, { recursive: true, mode: 0o700 });
	// Root's, where the image installed it, as a pool connector runs it: the AppArmor profile that lets
	// lxc-exec make user namespaces attaches only there.
	lxcExec = systemLxcExec(process.arch as "x64" | "arm64") ?? await ensureMxc(
		base,
		process.arch as "x64" | "arm64",
		download,
		async (archive, into) => {
			let tar = spawnSync("tar", ["-xzf", archive, "-C", into]);
			if (tar.status !== 0) throw new Error(String(tar.stderr));
		},
		{ program: "lxc-exec" },
	);
	let support = await mxcLinuxSupport(lxcExec);
	if (!support.supported) throw new Error(`MXC can't run launches apart here: ${support.reason}`);
	mkdirSync(repository);
	git(repository, "init", "-q", "-b", "main");
	writeFileSync(join(repository, "README.md"), "the repository\n");
	git(repository, "add", ".");
	git(repository, "commit", "-qm", "initial");
	sandbox = await createMxcSandbox({
		directory: base,
		server: "https://chopin.example",
		// Room for two launches at once.
		pool: resourcePool({ host: { processors: 8, memoryMib: 32_768, multiVcpu: true } }),
		lxcExec,
		tools: { path: [], reads: [], keys: [] },
		mxc: { version: "1.1.0", sha256: "" },
	});
}, 300_000);

afterAll(async () => {
	await sandbox?.close();
	rmSync(scratch, { recursive: true, force: true });
});

/** Runs `launch` to its end; its stdout and how it exited. */
function run(launch: Launch): Promise<{ code: number | null; out: string; err: string }> {
	let child = sandbox.spawn(launch);
	let out = "";
	let err = "";
	child.stdout.on("data", chunk => out += chunk);
	child.stderr.on("data", chunk => err += chunk);
	return new Promise(resolve => child.once("close", code => resolve({ code, out, err })));
}

describe.skipIf(!required)("a launch in a real MXC sandbox", () => {
	test(
		"clones its repository in a folder of its own, where callers name it, which goes when it ends",
		async () => {
			let result = await run({
				command: ["sh", "-c", `cat README.md; echo kept > ${GUEST_WORK}/repo/new; pwd`],
				cwd: `${GUEST_WORK}/repo`,
				env: {},
				stdin: "ignore",
				kind: "build",
				repository: { source: join(repository, ".git"), path: `${GUEST_WORK}/repo` },
			});
			expect({ code: result.code, err: result.err }).toEqual({ code: 0, err: "" });
			expect(result.out).toBe(`the repository\n${GUEST_WORK}/repo\n`);
			await Bun.sleep(100);
			expect(readdirSync(join(base, "mxc", "launches")).filter(name => !name.endsWith(".json")))
				.toEqual([]);
		},
		120_000,
	);

	test(
		"reads none of chopin's state or another launch's folders, and makes no user namespace of its own",
		async () => {
			writeFileSync(join(base, "machine.json"), "chopin_m_secret");
			let other = join(base, "guests", "other", "launch.tokens");
			mkdirSync(other, { recursive: true });
			writeFileSync(join(other, "github"), "ghs_other");
			let mine = join(base, "guests", "mine", "launch.tokens");
			mkdirSync(mine, { recursive: true });
			writeFileSync(join(mine, "github"), "ghs_mine");
			let result = await run({
				command: [
					"sh",
					"-c",
					[
						`cat ${join(mine, "github")}; echo`,
						`cat ${join(base, "machine.json")} 2>/dev/null || echo no-machine-token`,
						`cat ${join(other, "github")} 2>/dev/null || echo no-other-token`,
						`ls ${process.env.HOME ?? "/root"} 2>/dev/null | head -1 || true`,
						"unshare -Ur true 2>/dev/null && echo nested || echo no-nested",
					].join("; "),
				],
				cwd: mine,
				env: {},
				stdin: "ignore",
				kind: "build",
				own: [mine],
			});
			expect(result.code).toBe(0);
			expect(result.out.split("\n").filter(Boolean)).toEqual([
				"ghs_mine",
				"no-machine-token",
				"no-other-token",
				"no-nested",
			]);
		},
		120_000,
	);

	test(
		"two at once each see only their own folder, tokens and processes",
		async () => {
			let tokens = (name: string) => {
				let folder = join(base, "guests", name, "launch.tokens");
				mkdirSync(folder, { recursive: true });
				writeFileSync(join(folder, "github"), `ghs_${name}`);
				return folder;
			};
			let launches = join(base, "mxc", "launches");
			let launch = (me: string, other: string): Launch => {
				let mine = tokens(me);
				return {
					command: [
						"sh",
						"-c",
						[
							// Names this launch in its own command line, for the other to look for.
							`: proc-marker-${me}`,
							`echo ${me} > ${GUEST_WORK}/marker`,
							// Midway through both, while each is running: its own processes, never the other's.
							"sleep 3",
							`ps -eo args | grep -c '[p]roc-marker-${other}' || true`,
							`[ "$(ps -eo args | grep -c '[p]roc-marker-${me}')" -ge 1 ] && echo sees-itself`,
							"sleep 3",
							`cat ${GUEST_WORK}/marker`,
							`cat ${join(mine, "github")}; echo`,
							`cat ${
								join(base, "guests", other, "launch.tokens", "github")
							} 2>/dev/null || echo no-other-token`,
							// Where its folder is, it sees its own and nothing beside it.
							`[ "$(ls ${launches})" = "$(basename "$(readlink ${GUEST_WORK})")" ] && echo only-own-folder || ls ${launches}`,
						].join("; "),
					],
					cwd: mine,
					env: {},
					stdin: "ignore",
					kind: "build",
					own: [mine],
				};
			};
			let first = run(launch("launch-a", "launch-b"));
			let second = run(launch("launch-b", "launch-a"));
			await Bun.sleep(3_000);
			expect(readdirSync(launches).filter(name => !name.endsWith(".json"))).toHaveLength(2);
			let [one, two] = await Promise.all([first, second]);
			for (let [result, me] of [[one, "launch-a"], [two, "launch-b"]] as const) {
				expect({ code: result.code, err: result.err }).toEqual({ code: 0, err: "" });
				expect(result.out.split("\n").filter(Boolean)).toEqual([
					"0",
					"sees-itself",
					me,
					`ghs_${me}`,
					"no-other-token",
					"only-own-folder",
				]);
			}
			await Bun.sleep(200);
			expect(readdirSync(launches).filter(name => !name.endsWith(".json"))).toEqual([]);
		},
		120_000,
	);

	test(
		"reaches out only through the allow-list proxy, which refuses the machine's metadata services",
		async () => {
			let own = join(base, "guests", "net", "launch.tokens");
			mkdirSync(own, { recursive: true });
			let result = await run({
				command: [
					"sh",
					"-c",
					[
						"curl -s -o /dev/null -w 'direct:%{http_code}\\n' --noproxy '*' --max-time 5 http://169.254.169.254/ || echo direct:none",
						"curl -s -o /dev/null -w 'imds:%{http_code}\\n' --max-time 5 http://169.254.169.254/ || echo imds:none",
						"curl -s -o /dev/null -w 'mapped:%{http_code}\\n' -g --max-time 5 'http://[::ffff:a9fe:a9fe]/' || echo mapped:none",
						"curl -s -o /dev/null -w 'github:%{http_code}\\n' --max-time 20 https://github.com/ || echo github:none",
					].join("; "),
				],
				cwd: own,
				env: {},
				stdin: "ignore",
				kind: "build",
				own: [own],
			});
			expect(result.code).toBe(0);
			expect(result.out).toContain("direct:000");
			expect(result.out).toContain("imds:403");
			expect(result.out).toContain("mapped:403");
			expect(result.out).toMatch(/github:(200|301)/);
			expect(existsSync("/work")).toBe(false);
		},
		120_000,
	);
});
