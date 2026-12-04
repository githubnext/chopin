import { expect, test } from "bun:test";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, writeFileSync as writeFileSyncNow } from "node:fs";
import {
	connectors,
	git,
	holds,
	lockWorkspace,
	prepareWorkspace,
	processStart,
	startFailures,
	stateDirectory,
	workspace,
} from "./workspace";
import { CONNECTOR_PROTOCOL, VERSION } from "./version";

test.skipIf(process.platform === "win32")(
	"the state directory is where it really is when a link is in its path, whether it is there yet or not",
	async () => {
		// As on a machine whose ~/.local is a link to another disk.
		let scratch = await realpath(await mkdtemp(join(tmpdir(), "chopin-linked-state-")));
		let saved = Object.fromEntries(
			["CHOPIN_HOME", "CHOPIN_CONNECTOR_STATE_DIR", "XDG_STATE_HOME"].map(name => [
				name,
				process.env[name],
			]),
		);
		try {
			await mkdir(join(scratch, "disk", ".local", "state"), { recursive: true });
			await mkdir(join(scratch, "home"));
			await symlink(join(scratch, "disk", ".local"), join(scratch, "home", ".local"));
			let real = join(scratch, "disk", ".local", "state", "chopin", "connector");
			// The default, under XDG_STATE_HOME, before the connector made it.
			delete process.env.CHOPIN_HOME;
			delete process.env.CHOPIN_CONNECTOR_STATE_DIR;
			process.env.XDG_STATE_HOME = join(scratch, "home", ".local", "state");
			expect(stateDirectory()).toBe(real);
			// --base-dir, once it is there.
			process.env.CHOPIN_HOME = join(scratch, "home", ".local", "state", "chopin", "connector");
			await mkdir(process.env.CHOPIN_HOME, { recursive: true });
			expect(stateDirectory()).toBe(real);
		} finally {
			for (let [name, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
			await rm(scratch, { recursive: true, force: true });
		}
	},
);

test("isolates exact source and allows an authorized retry without executing an attempt twice", async () => {
	let root = await mkdtemp(join(tmpdir(), "chopin-workspace-"));
	let state = await mkdtemp(join(tmpdir(), "chopin-state-"));
	try {
		git(root, "init");
		git(root, "config", "user.name", "Fixture");
		git(root, "config", "user.email", "fixture@example.test");
		git(root, "remote", "add", "origin", "git@github.com:org/repo.git");
		await writeFile(join(root, "source.txt"), "committed");
		git(root, "add", ".");
		git(root, "commit", "-m", "fixture");
		await writeFile(join(root, "source.txt"), "user work");
		let info = await workspace(root);
		expect(info.repository).toBe("org/repo");
		let release = await lockWorkspace(root, state);
		await expect(lockWorkspace(root, state)).rejects.toThrow("already locked");
		let input = {
			id: crypto.randomUUID(),
			documentId: crypto.randomUUID(),
			brief: "Inspect",
			context: "",
			requester: "u",
			authorizer: "u",
			source: { repositoryId: "r", repository: info.repository, commit: info.commit },
		};
		let prepared = await prepareWorkspace(root, state, input);
		// No worktree is made on the host: the run's sandbox clones the checkout's git directory.
		expect(prepared.source).toBe(await realpath(join(root, ".git")));
		expect(prepared.commit).toBe(info.commit);
		expect(existsSync(prepared.path)).toBe(false);
		expect(await readFile(join(root, "source.txt"), "utf8")).toBe("user work");
		await expect(prepareWorkspace(root, state, input)).rejects.toThrow("already accepted");
		let retried = await prepareWorkspace(root, state, input, 2);
		expect(retried.path).not.toBe(prepared.path);
		expect(retried.journalPath).not.toBe(prepared.journalPath);
		await expect(prepareWorkspace(root, state, input, 2)).rejects.toThrow("already accepted");
		await release();
	} finally {
		await rm(root, { recursive: true, force: true });
		await rm(state, { recursive: true, force: true });
	}
});

/** A checkout of octo-org/score whose commit is the run's source, as `prepareWorkspace` is given it. */
async function scoreCheckout() {
	let root = await mkdtemp(join(tmpdir(), "chopin-hardened-root-"));
	let state = await mkdtemp(join(tmpdir(), "chopin-hardened-state-"));
	git(root, "init");
	git(root, "config", "user.name", "Fixture");
	git(root, "config", "user.email", "fixture@example.test");
	git(root, "remote", "add", "origin", "https://github.com/octo-org/score.git");
	await writeFile(join(root, "file.txt"), "base");
	git(root, "add", ".");
	git(root, "commit", "-m", "base");
	let source = {
		repositoryId: "R_1",
		repository: "octo-org/score",
		commit: git(root, "rev-parse", "HEAD"),
	};
	return { root, state, source };
}

test("a run whose commit can't be fetched fails naming the commit, branch and repository", async () => {
	let { root, state, source } = await scoreCheckout();
	try {
		let missing = { ...source, commit: "f".repeat(40), branch: "plans/one" };
		// GitHub is sent to a local path, which the connector's git never fetches from: no network.
		let env = {
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: `url.${join(state, "nowhere")}.insteadOf`,
			GIT_CONFIG_VALUE_0: "https://github.com/",
		};
		await expect(prepareWorkspace(root, state, { id: "f1", source: missing }, 1, undefined, env))
			.rejects.toThrow(
				`Couldn't fetch commit ${
					"f".repeat(40)
				} (plans/one) of octo-org/score to start from (fatal:`,
			);
	} finally {
		await rm(root, { recursive: true, force: true });
		await rm(state, { recursive: true, force: true });
	}
});

test("a run isn't started in a checkout whose git directory an agent gave a commondir: it is removed, and the run goes on once it is asked again", async () => {
	let { root, state, source } = await scoreCheckout();
	try {
		let planted = join(root, ".git", "commondir");
		writeFileSyncNow(planted, `${join(state, "elsewhere")}\n`);
		await expect(prepareWorkspace(root, state, { id: "r1", source })).rejects.toThrow(
			`an agent had made ${planted}`,
		);
		expect(existsSync(planted)).toBe(false);
		// Nothing of the refused run was begun, so the same run is accepted when it is sent again.
		expect(existsSync(join(state, "runs", "r1.json"))).toBe(false);
		let prepared = await prepareWorkspace(root, state, { id: "r1", source });
		expect(prepared.commit).toBe(source.commit);
	} finally {
		await rm(root, { recursive: true, force: true });
		await rm(state, { recursive: true, force: true });
	}
});

test("replaces a lock left by a connector whose process is gone, and keeps a live one", async () => {
	let state = await mkdtemp(join(tmpdir(), "chopin-state-"));
	try {
		let root = "/fixture/checkout";
		let release = await lockWorkspace(root, state);
		let [lock] = (await readdir(state)).filter(name => name.endsWith(".lock"));
		let path = join(state, lock);
		await release();

		// A live process, even when it is not this one, still holds the workspace.
		await writeFile(path, JSON.stringify({ pid: process.ppid, root }));
		await expect(lockWorkspace(root, state)).rejects.toThrow("already locked");

		// An exited process's lock is stale.
		let child = Bun.spawn(["true"]);
		await child.exited;
		await writeFile(path, JSON.stringify({ pid: child.pid, root }));
		let replaced = await lockWorkspace(root, state);
		expect(JSON.parse(await readFile(path, "utf8")).pid).toBe(process.pid);
		await replaced();

		// A lock that does not name a process is left for a person to check.
		await writeFile(path, "");
		await expect(lockWorkspace(root, state)).rejects.toThrow("already locked");
	} finally {
		await rm(state, { recursive: true, force: true });
	}
});

test("a lock whose pid now belongs to another process is stale, and can be replaced", async () => {
	let state = await mkdtemp(join(tmpdir(), "chopin-state-"));
	try {
		let root = "/fixture/reused";
		let release = await lockWorkspace(root, state);
		let lock = (await readdir(state)).find(name => name.endsWith(".lock"));
		let path = join(state, lock!);
		// The lock records when the process holding it started.
		let recorded = JSON.parse(await readFile(path, "utf8")).processStart;
		expect(recorded).toBe((await processStart()(process.pid))!.id);
		expect((await connectors(state)).map(item => item.running)).toEqual([true]);
		await release();

		// The pid is this process's now, but the connector that wrote the lock started at another
		// time: that connector is gone.
		await writeFile(path, JSON.stringify({ pid: process.pid, root, processStart: "1" }));
		expect((await connectors(state)).map(item => item.running)).toEqual([false]);
		let replaced = await lockWorkspace(root, state);
		expect(JSON.parse(await readFile(path, "utf8")).processStart).toBe(recorded);
		await replaced();

		// A lock without a start time is stale once it is older than its pid's process.
		await writeFile(path, JSON.stringify({ pid: process.pid, root, started: 1 }));
		expect((await connectors(state)).map(item => item.running)).toEqual([false]);
		await writeFile(path, JSON.stringify({ pid: process.pid, root, started: Date.now() }));
		expect((await connectors(state)).map(item => item.running)).toEqual([true]);
	} finally {
		await rm(state, { recursive: true, force: true });
	}
});

test("on macOS and Windows a process's start time is read through the runner", async () => {
	let at = Date.UTC(2026, 9, 13, 9, 30, 5);
	let filetime = String((BigInt(at) + 11644473600000n) * 10000n);
	let calls: string[] = [];
	let answer = "";
	let run = async (command: string, args: string[]) => {
		calls.push([command, ...args].join(" "));
		return { code: 0, stdout: answer, stderr: "" };
	};
	answer = "Tue Oct 13 09:30:05 2026\n";
	expect(await processStart("darwin", run)(4242)).toEqual({
		id: "Tue Oct 13 09:30:05 2026",
		at,
	});
	// The same answer whatever the locale or time zone of the process that asks.
	expect(calls.at(-1)).toBe("/usr/bin/env -i LC_ALL=C TZ=UTC /bin/ps -o lstart= -p 4242");
	answer = `${filetime}\r\n`;
	expect(await processStart("win32", run)(4242)).toEqual({ id: filetime, at });
	expect(calls.at(-1)).toContain("powershell.exe -NoProfile -NonInteractive -Command ");
	expect(calls.at(-1)).toContain("Get-Process -Id 4242");
	expect(calls.at(-1)).toContain("ChopinProcStart");
	expect(calls.at(-1)).not.toContain('"');
	// Falls back to SYSTEMROOT when SystemRoot is unset.
	let prevSystemRoot = process.env.SystemRoot;
	let prevUpperRoot = process.env.SYSTEMROOT;
	try {
		delete process.env.SystemRoot;
		process.env.SYSTEMROOT = "D:\\WinUpper";
		await processStart("win32", run)(4242);
		expect(calls.at(-1)).toStartWith(
			"D:\\WinUpper\\System32\\WindowsPowerShell\\v1.0\\powershell.exe ",
		);
	} finally {
		if (prevSystemRoot === undefined) delete process.env.SystemRoot;
		else process.env.SystemRoot = prevSystemRoot;
		if (prevUpperRoot === undefined) delete process.env.SYSTEMROOT;
		else process.env.SYSTEMROOT = prevUpperRoot;
	}
	// No answer, as for a process that is gone, is no start time.
	answer = "";
	expect(await processStart("darwin", run)(4242)).toBeUndefined();
	expect(await processStart("win32", run)(4242)).toBeUndefined();

	// connectors() asks through the same runner: a different start time is a stale lock.
	let state = await mkdtemp(join(tmpdir(), "chopin-state-"));
	try {
		let lock = join(state, `${"c".repeat(64)}.lock`);
		await writeFile(
			lock,
			JSON.stringify({ pid: process.pid, root: "/r", processStart: "Mon Oct 12 08:00:00 2026" }),
		);
		answer = "Tue Oct 13 09:30:05 2026\n";
		let probe = processStart("darwin", run);
		expect((await connectors(state, probe)).map(item => item.running)).toEqual([false]);
		answer = "Mon Oct 12 08:00:00 2026\n";
		expect((await connectors(state, probe)).map(item => item.running)).toEqual([true]);
	} finally {
		await rm(state, { recursive: true, force: true });
	}
});

test("lists the connectors running for a state directory, and those whose process is gone", async () => {
	let state = await mkdtemp(join(tmpdir(), "chopin-state-"));
	try {
		expect(await connectors(join(state, "missing"))).toEqual([]);
		let release = await lockWorkspace("/fixture/served", state, {
			service: true,
			plannerCommand: true,
		});
		let child = Bun.spawn(["true"]);
		await child.exited;
		await writeFile(
			join(state, `${"a".repeat(64)}.lock`),
			JSON.stringify({ pid: child.pid, root: "/fixture/crashed" }),
		);
		// machine.json's own lock and a lock still being written are not connectors.
		await writeFile(join(state, "machine.json.lock"), JSON.stringify({ pid: process.pid }));
		await writeFile(join(state, `${"b".repeat(64)}.lock`), "");
		let listed = await connectors(state);
		expect(listed.sort((a, b) => Number(a.running) - Number(b.running))).toEqual([
			{ pid: child.pid, running: false, service: false },
			{
				pid: process.pid,
				running: true,
				service: true,
				plannerCommand: true,
				version: VERSION,
				protocol: CONNECTOR_PROTOCOL,
				started: expect.any(Number),
				pool: true,
			},
		]);
		await release();
	} finally {
		await rm(state, { recursive: true, force: true });
	}
});

test("a run's agent that starts clears failures from before it began, never one of a run that went beside it", async () => {
	let directory = await mkdtemp(join(tmpdir(), "chopin-failures-"));
	let release = await lockWorkspace(directory, directory);
	try {
		let failures = startFailures(directory, directory);
		let shown = async () =>
			((await connectors(directory))[0]?.failures ?? []).map(failure =>
				failure.run ?? failure.document
			);
		await failures.failed({ kind: "agent", run: "r1", how: "exit 1", at: 100 });
		await failures.failed({ kind: "agent", run: "r2", how: "exit 1", at: 300 });
		await failures.failed({ kind: "planner", document: "D_1", how: "exit 2", at: 50 });
		expect(await shown()).toEqual(["r1", "r2", "D_1"]);
		// A run that began at 200 started: r1 failed before it, r2 beside it, and Planners aren't runs.
		await failures.ran(200);
		expect(await shown()).toEqual(["r2", "D_1"]);
		await failures.started("D_1");
		await failures.ran(400);
		expect(await shown()).toEqual([]);
	} finally {
		await release();
		await rm(directory, { recursive: true, force: true });
	}
});

test.if(process.platform === "win32")(
	"on Windows, processStart reads SYSTEM processes so PID reuse never wedges a stale lock",
	async () => {
		let probe = processStart("win32");
		let systemStart = await probe(4);
		expect(systemStart).toBeDefined();
		expect(systemStart!.id).toMatch(/^\d+$/);
		expect(await holds({ pid: 4, processStart: "1", started: 1 }, probe)).toBe(false);
		expect(await holds({ pid: 4, processStart: systemStart!.id, started: 1 }, probe)).toBe(true);
	},
);
