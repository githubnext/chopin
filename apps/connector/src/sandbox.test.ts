import { afterAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImageBuilder, ImageRecipe } from "./images";
import { type NvxArtifacts, SandboxRefused, STARTED_LINE, type VmSpec } from "./nvx";
import { resourcePool } from "./resources";
import {
	createSandbox,
	endOrphans,
	fetchTo,
	holdOrphans,
	nvxTemporary,
	runFolderOf,
	type Spawned,
	startNvx,
	type StartOptions,
	startVm,
	sweepRunFolders,
} from "./sandbox";
import { diskImage, processStart } from "./workspace";
import { busyRemoving } from "./testing/busy-files";

let scratch = mkdtempSync(join(tmpdir(), "chopin-orphans-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** A process in a group of its own, as `nvx` runs, whether it is still alive, and its exit. */
function detached() {
	let child = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
	let gone = new Promise(resolve => child.once("exit", resolve));
	return {
		pid: child.pid!,
		alive: () => child.exitCode === null && child.signalCode === null,
		exited: gone,
		stop: async () => {
			child.kill("SIGKILL");
			await gone;
		},
	};
}

function record(base: string, name: string, launch: Record<string, unknown>) {
	let folder = join(base, "nvx", "launches", name);
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, "launch.json"), JSON.stringify(launch));
	return folder;
}

test.skipIf(process.platform !== "linux")(
	"a dead connector's microVM is ended only while it is still the process recorded, never one that took its number",
	async () => {
		let base = mkdtempSync(join(scratch, "state-"));
		let stranger = detached();
		let orphan = detached();
		try {
			let start = (await processStart()(orphan.pid))!.id;
			// A number now another process's, with no start recorded or another start.
			let reused = record(base, "reused", { pid: stranger.pid, owner: 999_999_999 });
			let restarted = record(base, "restarted", {
				pid: stranger.pid,
				start: "1",
				owner: 999_999_999,
			});
			let left = record(base, "left", { pid: orphan.pid, start, owner: 999_999_999 });
			await endOrphans(base);
			await orphan.exited;
			expect(stranger.alive()).toBe(true);
			expect(orphan.alive()).toBe(false);
			for (let folder of [reused, restarted, left]) expect(existsSync(folder)).toBe(false);
		} finally {
			await stranger.stop();
			await orphan.stop().catch(() => {});
		}
	},
);

test.skipIf(process.platform !== "linux")(
	"a launch of a chopin still running beside this one is left alone",
	async () => {
		let base = mkdtempSync(join(scratch, "state-"));
		let launch = detached();
		let owner = detached();
		try {
			let ownerStart = (await processStart()(owner.pid))!.id;
			let start = (await processStart()(launch.pid))!.id;
			let kept = record(base, "kept", { pid: launch.pid, start, owner: owner.pid, ownerStart });
			await endOrphans(base);
			expect(launch.alive()).toBe(true);
			expect(existsSync(kept)).toBe(true);
		} finally {
			await launch.stop();
			await owner.stop();
		}
	},
);

test.skipIf(process.platform !== "linux")(
	"a dead connector's microVM recorded before its start was is ended when its command line is this state directory's nvx",
	async () => {
		let base = mkdtempSync(join(scratch, "state-"));
		// As the launcher of this state directory's nvx runs, which names it.
		let nvx = spawn("/bin/sh", ["-c", "sleep 60", join(base, "nvx", "0.1.0", "bin", "nvx")], {
			detached: true,
			stdio: "ignore",
		});
		let gone = new Promise(resolve => nvx.once("exit", resolve));
		try {
			let left = record(base, "left", { pid: nvx.pid, owner: 999_999_999 });
			expect(await endOrphans(base)).toEqual([]);
			await gone;
			expect(existsSync(left)).toBe(false);
		} finally {
			nvx.kill("SIGKILL");
		}
	},
);

test.skipIf(process.platform !== "linux")(
	"an orphan whose nvx has exited while OpenVMM, in its group, runs on keeps its room held until the group is gone",
	async () => {
		let base = mkdtempSync(join(scratch, "state-"));
		// Its leader leaves at once, as nvx does when it is killed; a member of its group runs on.
		let group = spawn("/bin/sh", ["-c", "sleep 60 & sleep 0.5"], {
			detached: true,
			stdio: "ignore",
		});
		let pid = group.pid!;
		let start = (await processStart()(pid))!.id;
		await new Promise(resolve => group.once("exit", resolve));
		let pool = resourcePool({
			host: { processors: 8, memoryMib: 65_536, multiVcpu: false },
			available: () => 64 * 1024 ** 3,
		});
		let left = record(base, "left", { pid, start, kind: "planner", memoryMib: 4096 });
		let stop = holdOrphans(
			[{ record: left, pid, start, kind: "planner", memoryMib: 4096 }],
			pool,
			base,
			processStart(),
			20,
		);
		try {
			await Bun.sleep(150);
			expect(pool.held()).toEqual({ builds: 0, planners: 1, memoryMib: 4096 });
			expect(existsSync(left)).toBe(true);
			process.kill(-pid, "SIGKILL");
			for (let tries = 0; tries < 100 && pool.held().planners; tries++) await Bun.sleep(20);
			expect(pool.held().planners).toBe(0);
			expect(existsSync(left)).toBe(false);
		} finally {
			stop();
			try {
				process.kill(-pid, "SIGKILL");
			} catch { /* Gone already. */ }
		}
	},
);

test.skipIf(process.platform !== "linux")(
	"a microVM a dead connector left that wasn't ended keeps its room held, as Chopin hears, until it is gone",
	async () => {
		let base = mkdtempSync(join(scratch, "state-"));
		let orphan = detached();
		let pool = resourcePool({
			host: { processors: 8, memoryMib: 65_536, multiVcpu: false },
			available: () => 64 * 1024 ** 3,
		});
		let start = (await processStart()(orphan.pid))!.id;
		let left = record(base, "left", { pid: orphan.pid, start, kind: "build", memoryMib: 8192 });
		let stop = holdOrphans(
			[{ record: left, pid: orphan.pid, start, kind: "build", memoryMib: 8192 }],
			pool,
			base,
			processStart(),
			20,
		);
		try {
			expect(pool.held()).toEqual({ builds: 1, planners: 0, memoryMib: 8192 });
			expect(pool.applied().held).toEqual({ builds: 1, planners: 0, memoryMib: 8192 });
			expect(pool.headers()["chopin-connector-held"]).toBe("1,0,8192");
			await Bun.sleep(100);
			// Still running: still held, its record kept.
			expect(pool.held().builds).toBe(1);
			expect(existsSync(left)).toBe(true);
			await orphan.stop();
			for (let tries = 0; tries < 100 && pool.held().builds; tries++) await Bun.sleep(20);
			expect(pool.held()).toEqual({ builds: 0, planners: 0, memoryMib: 0 });
			expect(pool.applied().held).toBeUndefined();
			expect(pool.headers()).not.toHaveProperty("chopin-connector-held");
			expect(existsSync(left)).toBe(false);
		} finally {
			stop();
			await orphan.stop().catch(() => {});
		}
	},
);

test.skipIf(process.platform !== "linux")(
	"a microVM a dead connector left whose record can't be removed once it is gone gives its room back, says so, and is looked at no more",
	async () => {
		let base = mkdtempSync(join(scratch, "state-"));
		let orphan = detached();
		let pool = resourcePool({
			host: { processors: 8, memoryMib: 65_536, multiVcpu: false },
			available: () => 64 * 1024 ** 3,
		});
		let start = (await processStart()(orphan.pid))!.id;
		let left = record(base, "left", { pid: orphan.pid, start, kind: "build", memoryMib: 8192 });
		let busy = busyRemoving(left);
		let looked = 0;
		let probe = processStart();
		let stop = holdOrphans(
			[{ record: left, pid: orphan.pid, start, kind: "build", memoryMib: 8192 }],
			pool,
			base,
			pid => {
				looked++;
				return probe(pid);
			},
			20,
		);
		try {
			await orphan.stop();
			for (let tries = 0; tries < 100 && pool.held().builds; tries++) await Bun.sleep(20);
			expect(pool.held()).toEqual({ builds: 0, planners: 0, memoryMib: 0 });
			expect(busy.said).toContain(
				`chopin couldn't remove ${left} (EBUSY: resource busy or locked, rm '${left}'), and left it.`,
			);
			let after = looked;
			await Bun.sleep(100);
			expect(looked).toBe(after);
		} finally {
			stop();
			busy.restore();
			await orphan.stop().catch(() => {});
		}
	},
);

test("a launch that never starts leaves nothing of its environment, its tokens, behind", () => {
	let base = mkdtempSync(join(scratch, "state-"));
	let spec: VmSpec = {
		shares: [],
		proxyPort: 1,
		environment: { CHOPIN_TOKEN: "secret" },
		command: ["agent"],
		cwd: "/work",
		memoryMib: 256,
		processors: 1,
		hostname: "launch",
	};
	let artifacts = {
		root: base,
		nvx: join(base, "bin", "nvx"),
		layer: {
			path: join(base, "ubuntu-distro.erofs"),
			uuid: "0".repeat(8) + "-0000-0000-0000-" + "0".repeat(12),
		},
	};
	// A start that is refused, as one of a launch the sandbox can't give a microVM.
	let refuse = () => {
		throw new SandboxRefused("Not run: this launch can't have a microVM.");
	};
	expect(() => startVm(spec, { artifacts, hypervisor: "kvm" }, base, "pipe", { start: refuse }))
		.toThrow(SandboxRefused);
	expect(readdirSync(join(base, "nvx", "launches"))).toEqual([]);
});

const SPEC: VmSpec = {
	shares: [],
	proxyPort: 1,
	environment: {},
	command: ["agent"],
	cwd: "/work",
	memoryMib: 256,
	processors: 1,
	hostname: "launch",
};
const ARTIFACTS: NvxArtifacts = {
	root: "/nvx",
	nvx: "/nvx/bin/nvx",
	layer: {
		path: "/nvx/guest/ubuntu-distro.erofs",
		uuid: `${"0".repeat(8)}-0000-0000-0000-${"0".repeat(12)}`,
	},
};

/** What OpenVMM's log ends with when it couldn't set up a disk, as it said under heavy load. */
const IO_URING_LOG = [
	'   0.012444448s  INFO worker_new{ name="VmWorker" action="new"}: time ABI rates declared',
	"fatal error: failed to launch vm worker",
	"",
	"Caused by:",
	"    0: failed to launch worker",
	"    1: failed to resolve resource of type virtio:virtio-blk",
	"    2: failed to resolve resource of type disk_handle:block",
	"    3: failed to create new device",
	"    4: failed to set up io-uring",
	"    5: Cannot allocate memory (os error 12)",
	"",
].join("\n");
/** What OpenVMM's log ends with when its user may no longer open /dev/kvm, as it said. */
const KVM_LOG = [
	'   0.000766448s  INFO openvmm_entry:  version="0.5.0+g51e9af75d"',
	"fatal error: KVM is not available",
	"",
	"Caused by:",
	"    failed to open file `/dev/kvm`: Permission denied (os error 13)",
	"",
].join("\n");
/** What OpenVMM's log ends with when it can't have the guest's memory. */
const MEMORY_LOG = [
	'   0.000766448s  INFO openvmm_entry:  version="0.5.0+g51e9af75d"',
	"fatal error: failed to launch vm worker",
	"",
	"Caused by:",
	"    0: failed to allocate guest memory",
	"",
].join("\n");
const NVX_FAILED = "error[exited]: OpenVMM exited during startup: vmm-failure status 1";
/** What `nvx` says as a start fails: its error, which ends with the end of OpenVMM's log. */
function nvxFailed(log: string) {
	let tail = log.slice(log.lastIndexOf("fatal error: ")).trimEnd().replaceAll("\n", "\\n");
	return `${NVX_FAILED}; OpenVMM's log ends with: ${tail}`;
}

/**
 * A stand-in for `nvx sandbox run`, as it behaves: it keeps a folder of its own in the temporary
 * directory with OpenVMM's log in it, prints the OpenVMM command line naming it, and then, as
 * `mode` says, fails to start (removing its folder, as `nvx` does) or runs a workload, which says it
 * starts as the guest does and records each start in `starts`.
 */
const FAKE_NVX = `
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
let [mode, temporary, delay, starts] = process.argv.slice(2);
await Bun.sleep(Number(delay));
let folder = join(temporary, "nvx-sandbox-run-" + randomBytes(16).toString("hex"));
mkdirSync(folder, { mode: 0o700 });
let log = join(folder, "openvmm.log");
writeFileSync(log, "   0.000766448s  INFO openvmm_entry:  version=\\"0.5.0\\"\\n");
process.stdout.write(">> /nvx/bin/openvmm --machine microvm --microvm-report " + folder + "/outcome.json --guest-shutdown-action exit\\n");
// As OpenVMM gets to its disks, after the connector has had the launch line.
await Bun.sleep(100);
let fail = (text, said) => {
	writeFileSync(log, text, { flag: "a" });
	rmSync(folder, { recursive: true, force: true });
	process.stderr.write(said + "\\n");
	process.exit(1);
};
if (mode === "uring") fail(${JSON.stringify(IO_URING_LOG)}, ${
	JSON.stringify(nvxFailed(IO_URING_LOG))
});
if (mode === "kvm") fail(${JSON.stringify(KVM_LOG)}, ${JSON.stringify(nvxFailed(KVM_LOG))});
if (mode === "memory") fail(${JSON.stringify(MEMORY_LOG)}, ${
	JSON.stringify(nvxFailed(MEMORY_LOG))
});
appendFileSync(starts, "started\\n");
process.stdout.write(${JSON.stringify(STARTED_LINE)} + "\\n");
if (mode === "started-then-uring") {
	process.stdout.write("working\\n");
	fail(${JSON.stringify(IO_URING_LOG)}, ${JSON.stringify(nvxFailed(IO_URING_LOG))});
}
if (mode === "hang") {
	process.stdout.write("up\\n");
	await new Promise(() => {});
}
let input = await new Response(Bun.stdin.stream()).text();
process.stdout.write("the workload read: " + input);
rmSync(folder, { recursive: true, force: true });
`;

/** A connector's state directory, a temporary directory for `nvx`, and `nvx` itself. */
function machine(modes: string[]) {
	let base = mkdtempSync(join(scratch, "state-"));
	let temporary = mkdtempSync(join(scratch, "tmp-"));
	let script = join(base, "fake-nvx.mjs");
	let starts = join(base, "starts");
	writeFileSync(script, FAKE_NVX);
	writeFileSync(starts, "");
	let calls: StartOptions[] = [];
	let words: string[][] = [];
	let start = (_program: string, given: string[], launch: StartOptions) => {
		let mode = modes[calls.length] ?? modes.at(-1)!;
		calls.push(launch);
		words.push(given);
		return spawn(
			process.execPath,
			[script, mode, temporary, String(launch.delayMs ?? 0), starts],
			{ stdio: [launch.stdin, "pipe", "pipe"], detached: true },
		) as Spawned;
	};
	return {
		base,
		temporary,
		calls,
		words,
		start,
		starts: () => readFileSync(starts, "utf8").split("\n").filter(Boolean).length,
		launches: () => readdirSync(join(base, "nvx", "launches")),
	};
}

/** How a launch ended, and what it wrote. */
function ended(child: Spawned) {
	let out = "";
	let err = "";
	child.stdout.on("data", chunk => out += chunk);
	child.stderr.on("data", chunk => err += chunk);
	return new Promise<{ code: number | null; signal: string | null; out: string; err: string }>(
		resolve => child.once("close", (code, signal) => resolve({ code, signal, out, err })),
	);
}

const SETUP = { artifacts: ARTIFACTS, hypervisor: "kvm" as const };

describe.skipIf(process.platform === "win32")("starting a launch's microVM", () => {
	test(
		"a start OpenVMM failed with io-uring starts again, and the workload starts and reads its input once",
		async () => {
			let vm = machine(["uring", "run"]);
			let retrying: string[] = [];
			let child = startVm(SPEC, SETUP, vm.base, "pipe", {
				start: vm.start,
				retrying: detail => retrying.push(detail),
			});
			// Written before any start: the workload that starts reads it, and the start that failed doesn't.
			child.stdin!.write("hello\n");
			child.stdin!.end();
			expect(await ended(child)).toEqual({
				code: 0,
				signal: null,
				out: "the workload read: hello\n",
				err: "",
			});
			expect(vm.calls.map(call => call.delayMs ?? 0)).toEqual([0, 500]);
			expect(vm.starts()).toBe(1);
			expect(retrying).toEqual([
				"A microVM didn't start (OpenVMM: failed to set up io-uring), so chopin starts it again (2 of 3).",
			]);
			expect(readdirSync(vm.temporary)).toEqual([]);
			expect(vm.launches()).toEqual([]);
		},
		20_000,
	);

	test(
		"another failure to start is not tried again, and says the end of OpenVMM's log",
		async () => {
			let vm = machine(["memory", "run"]);
			let unsupported: unknown[] = [];
			let child = startVm(SPEC, SETUP, vm.base, "ignore", {
				start: vm.start,
				unsupported: problem => unsupported.push(problem),
			});
			expect(await ended(child)).toEqual({
				code: 1,
				signal: null,
				out: "",
				err: "The microVM didn't start: fatal error: failed to launch vm worker / Caused by: / 0: "
					+ "failed to allocate guest memory (nvx: " + NVX_FAILED + ")\n",
			});
			expect(vm.calls).toHaveLength(1);
			expect(vm.starts()).toBe(0);
			expect(unsupported).toEqual([]);
		},
		20_000,
	);

	test(
		"a start OpenVMM couldn't open /dev/kvm for says this machine can't run microVMs, with the fix, and tells whoever started it",
		async () => {
			let vm = machine(["kvm", "run"]);
			let unsupported: unknown[] = [];
			let words: string[] = [];
			let child = startVm(SPEC, SETUP, vm.base, "ignore", {
				start: vm.start,
				// Its user joined the kvm group after the service's user manager began.
				host: { joinedLater: path => path === "/dev/kvm" },
				unsupported: problem => {
					unsupported.push(problem);
					// Heard before the launch ends, so nothing starts again meanwhile.
					words.push(child.exitCode === null ? "before its end" : "after its end");
				},
			});
			let reason = "Your user is in the kvm group, but chopin runs in a login that began before "
				+ "you joined it, so it can't read and write /dev/kvm yet.";
			let fix = "Log out and back in (for the chopin service, restart the machine). Or have an "
				+ 'administrator add a udev rule, such as KERNEL=="kvm", GROUP="kvm", MODE="0660", '
				+ 'RUN+="/usr/bin/setfacl -m u:<user>:rw /dev/kvm" (logind may drop that ACL)';
			expect(await ended(child)).toEqual({
				code: 1,
				signal: null,
				out: "",
				err: "This machine can't run Chopin's work: Chopin runs each agent apart, which needs "
					+ `Linux on x86_64 with hardware virtualization, or Windows 11 26H2 or later. ${reason} `
					+ `Fix: ${fix} (OpenVMM: failed to open file \`/dev/kvm\`: Permission denied (os `
					+ "error 13))\n",
			});
			expect(unsupported).toEqual([{ supported: false, reason, fix }]);
			expect(words).toEqual(["before its end"]);
			expect(vm.calls).toHaveLength(1);
			expect(vm.starts()).toBe(0);
			expect(vm.launches()).toEqual([]);
		},
		20_000,
	);

	test("a start whose workload had started is never tried again", async () => {
		let vm = machine(["started-then-uring", "run"]);
		let child = startVm(SPEC, SETUP, vm.base, "pipe", { start: vm.start });
		expect(await ended(child)).toEqual({
			code: 1,
			signal: null,
			out: "working\n",
			err: `${nvxFailed(IO_URING_LOG)}\n`,
		});
		expect(vm.calls).toHaveLength(1);
		expect(vm.starts()).toBe(1);
	}, 20_000);

	test("three failed starts end the launch, saying why", async () => {
		let vm = machine(["uring"]);
		let child = startVm(SPEC, SETUP, vm.base, "ignore", { start: vm.start });
		expect(await ended(child)).toEqual({
			code: 1,
			signal: null,
			out: "",
			err: "The microVM didn't start after 3 tries: fatal error: failed to launch vm worker / "
				+ "Caused by: / 0: failed to launch worker / 1: failed to resolve resource of type "
				+ "virtio:virtio-blk / 2: failed to resolve resource of type disk_handle:block / 3: failed "
				+ "to create new device / 4: failed to set up io-uring / 5: Cannot allocate memory (os "
				+ "error 12) (nvx: " + NVX_FAILED + ")\n",
		});
		expect(vm.calls.map(call => call.delayMs ?? 0)).toEqual([0, 500, 1_500]);
		expect(readdirSync(vm.temporary)).toEqual([]);
		expect(vm.launches()).toEqual([]);
	}, 20_000);

	test("a launch stopped while it waits to start again ends without starting", async () => {
		let vm = machine(["uring", "run"]);
		let child = startVm(SPEC, SETUP, vm.base, "pipe", {
			start: vm.start,
			// As a caller ends a launch: its process group, which is the waiting start's.
			retrying: () => setTimeout(() => process.kill(-child.pid!, "SIGTERM"), 100),
		});
		let result = await ended(child);
		expect({ code: result.code, signal: result.signal }).toEqual({ code: null, signal: "SIGTERM" });
		expect(vm.calls).toHaveLength(2);
		expect(vm.starts()).toBe(0);
		expect(vm.launches()).toEqual([]);
	}, 20_000);

	test(
		"a launch whose folder can't be removed as it ends still ends as its workload did, and says so",
		async () => {
			let vm = machine(["run"]);
			let launches = join(vm.base, "nvx", "launches");
			let busy = busyRemoving(launches);
			try {
				let child = startVm(SPEC, SETUP, vm.base, "pipe", { start: vm.start });
				child.stdin!.write("hello\n");
				child.stdin!.end();
				let result = await ended(child);
				expect({ code: result.code, out: result.out }).toEqual({
					code: 0,
					out: "the workload read: hello\n",
				});
				let [left] = vm.launches();
				let folder = join(launches, left!);
				expect(busy.said).toContain(
					`chopin couldn't remove ${folder} (EBUSY: resource busy or locked, rm '${folder}'), and left it.`,
				);
			} finally {
				busy.restore();
			}
		},
		20_000,
	);

	test("a launch ended by force leaves nothing of nvx's in the temporary directory", async () => {
		let vm = machine(["hang"]);
		let child = startVm(SPEC, SETUP, vm.base, "ignore", { start: vm.start });
		let result = ended(child);
		await new Promise(resolve => child.stdout.once("data", resolve));
		let [run] = readdirSync(vm.temporary);
		let record = JSON.parse(
			readFileSync(join(vm.base, "nvx", "launches", vm.launches()[0]!, "launch.json"), "utf8"),
		);
		expect(record.run).toBe(join(vm.temporary, run!));
		process.kill(-child.pid!, "SIGKILL");
		expect((await result).signal).toBe("SIGKILL");
		expect(readdirSync(vm.temporary)).toEqual([]);
		expect(vm.launches()).toEqual([]);
	}, 20_000);
});

test("a download its server never answers says which URL it couldn't download, and why", async () => {
	let server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("deb") });
	let url = `http://127.0.0.1:${server.port}/pool/main/e/example/example_1_amd64.deb`;
	let path = join(scratch, "example.deb");
	await fetchTo(url, path);
	expect(readFileSync(path, "utf8")).toBe("deb");
	await server.stop(true);
	let failed = await fetchTo(url, join(scratch, "unanswered.deb")).then(
		() => "downloaded",
		(error: Error) => error.message,
	);
	// An image's build says it as it stops, beside the other sources it tried.
	expect(failed).toStartWith(`Couldn't download ${url} (`);
	expect(failed).toContain("Unable to connect");
	expect(existsSync(join(scratch, "unanswered.deb"))).toBe(false);
});

test("a download whose server takes its request and never answers gives up at its deadline, saying so", async () => {
	let asked = Promise.withResolvers<void>();
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => {
			asked.resolve();
			return new Promise<Response>(() => {});
		},
	});
	let url = `http://127.0.0.1:${server.port}/pool/main/g/git/git_1_amd64.deb`;
	let path = join(scratch, "silent.deb");
	try {
		let failed = await fetchTo(url, path, { answerMs: 200, idleMs: 60_000 }).then(
			() => "downloaded",
			(error: Error) => error.message,
		);
		await asked.promise;
		expect(failed).toBe(`Couldn't download ${url} (no answer within 0.2 s).`);
		expect(existsSync(path)).toBe(false);
	} finally {
		await server.stop(true);
	}
});

test("a download whose answer stops coming partway gives up once nothing comes for its deadline, and leaves nothing of it", async () => {
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		// The start of the file, then nothing more, the connection left open.
		fetch: () =>
			new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode("the first part"));
					},
				}),
			),
	});
	let url = `http://127.0.0.1:${server.port}/pool/main/g/git/git_1_amd64.deb`;
	let path = join(scratch, "stalled.deb");
	try {
		let failed = await fetchTo(url, path, { answerMs: 60_000, idleMs: 200 }).then(
			() => "downloaded",
			(error: Error) => error.message,
		);
		expect(failed).toBe(
			`Couldn't download ${url} (nothing came for 0.2 s after its first 14 bytes).`,
		);
		expect(existsSync(path)).toBe(false);
	} finally {
		await server.stop(true);
	}
});

test("nvx's folder is read from the OpenVMM command line it prints", () => {
	expect(
		runFolderOf(
			">> /nvx/bin/openvmm --machine microvm --microvm-control-console listen=/tmp/nvx-sandbox-run-5821597868702c8d/control.sock --microvm-report /tmp/nvx-sandbox-run-5821597868702c8d/outcome.json --guest-shutdown-action exit",
		),
	).toBe("/tmp/nvx-sandbox-run-5821597868702c8d");
	expect(
		runFolderOf(
			'>> /nvx/bin/openvmm --microvm-report "/home/Mona Lisa/tmp/nvx-sandbox-run-7158f3d7/outcome.json"',
		),
	).toBe("/home/Mona Lisa/tmp/nvx-sandbox-run-7158f3d7");
	// Only a folder of nvx's own is ever taken for one.
	expect(runFolderOf(">> openvmm --microvm-report /home/mona/outcome.json")).toBeUndefined();
	expect(runFolderOf(">> openvmm --machine microvm")).toBeUndefined();
});

test("nvx's folders are looked for where nvx makes them, which only TMPDIR moves", () => {
	expect(nvxTemporary({ TMP: "/fast/tmp", TEMP: "/fast/tmp" })).toBe("/tmp");
	expect(nvxTemporary({ TMPDIR: "/fast/tmp", TMP: "/elsewhere" })).toBe("/fast/tmp");
});

describe.skipIf(process.platform !== "linux")(
	"nvx's folders a connector sweeps as it starts",
	() => {
		/** A folder of nvx's in `temporary`, made `ageMs` ago. */
		function runFolder(temporary: string, name: string, ageMs = 120_000) {
			let folder = join(temporary, `nvx-sandbox-run-${name}`);
			mkdirSync(folder);
			writeFileSync(join(folder, "openvmm.log"), "log\n");
			let then = new Date(Date.now() - ageMs);
			utimesSync(folder, then, then);
			return folder;
		}

		test("one no launch or process has is removed", async () => {
			let base = mkdtempSync(join(scratch, "state-"));
			let temporary = mkdtempSync(join(scratch, "tmp-"));
			let stale = runFolder(temporary, "0a");
			let other = join(temporary, "chopin-other");
			mkdirSync(other);
			await sweepRunFolders(base, temporary);
			expect(existsSync(stale)).toBe(false);
			expect(existsSync(other)).toBe(true);
		});

		test("a live launch's survives a sweep by another connector, on this base dir or another", async () => {
			let base = mkdtempSync(join(scratch, "state-"));
			let elsewhere = mkdtempSync(join(scratch, "state-"));
			let temporary = mkdtempSync(join(scratch, "tmp-"));
			let launch = detached();
			let owner = detached();
			let recorded = runFolder(temporary, "1b");
			let running = runFolder(temporary, "2c");
			let starting = runFolder(temporary, "3d", 1_000);
			// OpenVMM names its folder on its command line for as long as it runs.
			let openvmm = spawn(
				"sh",
				["-c", "sleep 60", "openvmm", `--microvm-report=${running}/outcome.json`],
				{ detached: true, stdio: "ignore" },
			);
			try {
				let ownerStart = (await processStart()(owner.pid))!.id;
				let start = (await processStart()(launch.pid))!.id;
				// A chopin beside this one on its base dir, whose launch's record names its folder.
				record(base, "live", {
					pid: launch.pid,
					start,
					owner: owner.pid,
					ownerStart,
					run: recorded,
				});
				await endOrphans(base);
				await sweepRunFolders(base, temporary);
				for (let folder of [recorded, running, starting]) expect(existsSync(folder)).toBe(true);
				// A chopin on another base dir has no record of either, and finds the running one's process.
				await endOrphans(elsewhere);
				await sweepRunFolders(elsewhere, temporary);
				for (let folder of [running, starting]) expect(existsSync(folder)).toBe(true);
			} finally {
				openvmm.kill("SIGKILL");
				await launch.stop();
				await owner.stop();
			}
		});

		test("a dead connector's launch takes nvx's folder with its record", async () => {
			let base = mkdtempSync(join(scratch, "state-"));
			let temporary = mkdtempSync(join(scratch, "tmp-"));
			let run = runFolder(temporary, "4e", 0);
			let left = record(base, "left", { pid: 999_999_999, owner: 999_999_999, run });
			await endOrphans(base);
			expect(existsSync(run)).toBe(false);
			expect(existsSync(left)).toBe(false);
		});
	},
);

/**
 * A builder that stands in for the build's microVM, counting its builds: the first is made at once,
 * as connect makes it; each after it waits for `release`, and fails with `failure` when one is set.
 * `held` settles once a build waits for `release`.
 */
function heldBuilder(failure?: string) {
	let builds = 0;
	let gate = Promise.withResolvers<void>();
	let held = Promise.withResolvers<void>();
	let builder: ImageBuilder = {
		async build(_recipe, job) {
			builds++;
			if (builds > 1) {
				held.resolve();
				await gate.promise;
			}
			if (failure && builds > 1) throw new Error(failure);
			writeFileSync(job.layer, "layer");
		},
		missing: async () => [],
	};
	return { builder, builds: () => builds, held: held.promise, release: gate.resolve };
}

const PLANNER: ImageRecipe = {
	name: "my-planner",
	install: ["npm install -g my-planner"],
	programs: ["my-planner"],
	runs: ["planner"],
};

describe.skipIf(process.platform === "win32")("a burst of launches whose image is gone", () => {
	async function machineWith(builder: ImageBuilder) {
		let vm = machine(["run"]);
		let sandbox = await createSandbox({
			directory: vm.base,
			server: "http://127.0.0.1:9",
			setup: SETUP,
			// Room for every launch at once.
			pool: resourcePool({
				host: { processors: 8, memoryMib: 65_536, multiVcpu: false },
				available: () => 64 * 1024 ** 3,
			}),
			recipes: new Map([["my-planner", PLANNER]]),
			start: vm.start,
			builder,
		});
		// Gone since connect made it, as when someone removed it.
		rmSync(join(vm.base, "images"), { recursive: true, force: true });
		let folder = join(vm.base, "documents");
		mkdirSync(folder);
		let launch = () =>
			sandbox.spawn({
				kind: "planner",
				command: ["my-planner"],
				cwd: folder,
				env: {},
				stdin: "ignore",
			});
		return { vm, sandbox, launch };
	}

	test(
		"ten Planner launches at once wait on one build, and each starts in the image it made",
		async () => {
			let images = heldBuilder();
			let { vm, sandbox, launch } = await machineWith(images.builder);
			try {
				let launches = Array.from({ length: 10 }, launch);
				let ends = Promise.all(launches.map(ended));
				await images.held;
				// One build since connect's, under way, and nothing started before it is done.
				expect(images.builds()).toBe(2);
				expect(vm.calls).toHaveLength(0);
				images.release();
				expect((await ends).map(end => [end.code, end.out])).toEqual(
					Array(10).fill([0, "the workload read: "]),
				);
				expect(images.builds()).toBe(2);
				expect(vm.starts()).toBe(10);
			} finally {
				await sandbox.close();
			}
		},
		30_000,
	);

	test(
		"a build that fails ends every launch waiting on it with its words, and starts none",
		async () => {
			let words = "Couldn't build my-planner's image (exit 1):\nnpm error 404 my-planner";
			let images = heldBuilder(words);
			let { vm, sandbox, launch } = await machineWith(images.builder);
			try {
				let launches = Array.from({ length: 10 }, launch);
				let ends = Promise.all(launches.map(ended));
				images.release();
				expect((await ends).map(end => [end.code, end.err])).toEqual(
					Array(10).fill([1, `${words}\n`]),
				);
				expect(images.builds()).toBe(2);
				expect(vm.calls).toHaveLength(0);
			} finally {
				await sandbox.close();
			}
		},
		30_000,
	);

	test(
		"a spare's boot waits on the one build with the documents' launches, never builds again, and each says its workload started",
		async () => {
			let images = heldBuilder();
			let { vm, sandbox, launch } = await machineWith(images.builder);
			try {
				let folder = join(vm.base, "spare");
				mkdirSync(folder);
				// A spare is a launch like any other: the same image, its stdin kept for its hand-over.
				let spare = sandbox.spawn({
					kind: "planner",
					command: ["my-planner"],
					cwd: folder,
					env: { CHOPIN_PLANNER_SPARE: "1" },
					stdin: "pipe",
				});
				let launches = [spare, launch(), launch(), launch()];
				let workloads = launches.map(child =>
					new Promise<boolean>(resolve => child.once("workload", () => resolve(true)))
				);
				let ends = Promise.all(launches.map(ended));
				spare.stdin?.end();
				await images.held;
				expect(images.builds()).toBe(2);
				expect(vm.calls).toHaveLength(0);
				images.release();
				// Each hears its workload start, as the launch gate does to give its slot back.
				expect(await Promise.all(workloads)).toEqual([true, true, true, true]);
				await ends;
				expect(images.builds()).toBe(2);
				expect(vm.starts()).toBe(4);
			} finally {
				await sandbox.close();
			}
		},
		30_000,
	);

	test("a launch stopped while it waits for the image starts nothing", async () => {
		let images = heldBuilder();
		let { vm, sandbox, launch } = await machineWith(images.builder);
		try {
			let stopped = launch();
			let other = launch();
			let ends = Promise.all([ended(stopped), ended(other)]);
			stopped.kill("SIGTERM");
			images.release();
			let [first, second] = await ends;
			expect([first.code, first.signal]).toEqual([null, "SIGTERM"]);
			expect([second.code, second.out]).toEqual([0, "the workload read: "]);
			expect(vm.starts()).toBe(1);
		} finally {
			await sandbox.close();
		}
	}, 30_000);
});

describe.skipIf(process.platform === "win32")("a Planner's disk and the image it boots on", () => {
	async function plannerOn(record: string | undefined) {
		let vm = machine(["run"]);
		let refreshing: Array<[string, string | undefined]> = [];
		let sandbox = await createSandbox({
			directory: vm.base,
			server: "http://127.0.0.1:9",
			setup: SETUP,
			pool: resourcePool({
				host: { processors: 8, memoryMib: 65_536, multiVcpu: false },
				available: () => 64 * 1024 ** 3,
			}),
			recipes: new Map([["my-planner", PLANNER]]),
			start: vm.start,
			builder: heldBuilder().builder,
			refreshing: (disk, why) => refreshing.push([disk, why]),
		});
		let folder = join(vm.base, "planners", "document");
		mkdirSync(folder, { recursive: true });
		let disk = `${folder}.disk`;
		writeFileSync(disk, "");
		if (record !== undefined) writeFileSync(diskImage(disk), record);
		let launch = () =>
			sandbox.spawn({
				kind: "planner",
				command: ["my-planner"],
				cwd: folder,
				env: {},
				stdin: "ignore",
				disk,
			});
		return { vm, sandbox, launch, disk, refreshing };
	}
	let scripts = (vm: { words: string[][] }) =>
		vm.words.filter(words => words.some(word => word.includes("debugfs"))).length;

	test(
		"a disk from before the image was recorded is readied in a microVM of its own, then the Planner boots on it",
		async () => {
			let { vm, sandbox, launch, disk, refreshing } = await plannerOn(undefined);
			try {
				let first = await ended(launch());
				expect([first.code, first.out]).toEqual([0, "the workload read: "]);
				expect(scripts(vm)).toBe(1);
				// Readied first, on a link to the disk in a folder of its own, never as its writable root.
				expect(vm.words[0]!.some(word => word.startsWith("--scratch="))).toBe(false);
				expect(vm.words[1]).toContain(`--scratch=${realpathSync(disk)}`);
				expect(refreshing).toEqual([[disk, undefined]]);
				let recorded = readFileSync(diskImage(disk), "utf8").trim();
				expect(recorded).toMatch(/^[0-9a-f-]{36}$/);
				// The same image again: the Planner boots at once.
				await ended(launch());
				expect(scripts(vm)).toBe(1);
				expect(vm.words).toHaveLength(3);
			} finally {
				await sandbox.close();
			}
		},
		30_000,
	);

	test("a fresh disk boots at once and records the image it first booted on", async () => {
		let { vm, sandbox, launch, disk, refreshing } = await plannerOn("fresh\n");
		try {
			await ended(launch());
			expect(scripts(vm)).toBe(0);
			expect(refreshing).toEqual([]);
			expect(readFileSync(diskImage(disk), "utf8").trim()).toMatch(/^[0-9a-f-]{36}$/);
		} finally {
			await sandbox.close();
		}
	}, 30_000);

	test("the launch record names the disk its microVM boots on", async () => {
		let { vm, sandbox, launch, disk } = await plannerOn("fresh\n");
		try {
			let child = launch();
			await new Promise(resolve => child.once("workload", resolve));
			let records = vm.launches().map(name =>
				JSON.parse(readFileSync(join(vm.base, "nvx", "launches", name, "launch.json"), "utf8"))
			);
			expect(records.map(record => record.disk)).toContain(realpathSync(disk));
			// And what it was let in as, which a later connector that can't end it holds.
			expect(records.map(({ kind, memoryMib }) => ({ kind, memoryMib }))).toContainEqual({
				kind: "planner",
				memoryMib: expect.any(Number),
			});
			await ended(child);
		} finally {
			await sandbox.close();
		}
	}, 30_000);
});

describe.skipIf(process.platform === "win32")("the machine's pool of agents", () => {
	test("an agent's nvx joins the pool's cgroup before it starts anything, and one that can't starts nothing", async () => {
		let folder = mkdtempSync(join(scratch, "cgroup-"));
		let procs = join(folder, "cgroup.procs");
		writeFileSync(procs, "");
		// It becomes the program in the same process, so whatever it starts is in the pool too.
		let child = startNvx("/bin/sh", ["-c", "echo $$"], { stdin: "ignore", pool: { procs } });
		let { code, out } = await ended(child);
		expect(code).toBe(0);
		expect(readFileSync(procs, "utf8").trim()).toBe(String(child.pid));
		expect(out.trim()).toBe(String(child.pid));
		let refused = startNvx("/bin/sh", ["-c", "echo started"], {
			stdin: "ignore",
			pool: { procs: join(folder, "gone", "cgroup.procs") },
		});
		let failed = await ended(refused);
		expect([failed.code, failed.out]).toEqual([125, ""]);
	});

	async function pooled(
		available: () => number,
		more: Partial<Parameters<typeof resourcePool>[0]> = {},
	) {
		let vm = machine(["run"]);
		let folder = join(vm.base, "work");
		mkdirSync(folder);
		let pool = resourcePool({
			host: { processors: 8, memoryMib: 32_768, multiVcpu: false },
			saved: { memoryMib: 4096 },
			available,
			pollMs: 10,
			...more,
		});
		let sandbox = await createSandbox({
			directory: vm.base,
			server: "http://127.0.0.1:9",
			setup: SETUP,
			pool,
			recipes: new Map([["my-planner", PLANNER]]),
			start: vm.start,
			builder: heldBuilder().builder,
		});
		let launch = (what?: string, kind: "planner" | "build" = "build") =>
			sandbox.spawn({
				kind,
				command: ["my-planner"],
				cwd: folder,
				env: {},
				stdin: "ignore",
				...what ? { what } : {},
			});
		return { vm, pool, sandbox, launch };
	}

	test("a Planner's and a build's microVMs boot with the sizes saved for their kinds, held to the limits", async () => {
		let { vm, sandbox, launch } = await pooled(() => 64 * 1024 ** 3, {
			saved: {
				memoryMib: 8192,
				planner: { processors: 1, memoryMib: 2048 },
				build: { processors: 1, memoryMib: 16_384 },
			},
		});
		try {
			await ended(launch("the Planner of https://chopin.example/d/1", "planner"));
			await ended(launch("the build run-1"));
			expect(vm.words.map(words => words.find(word => word.startsWith("--memory-mib=")))).toEqual(
				["--memory-mib=2048", "--memory-mib=7168"],
			);
		} finally {
			await sandbox.close();
		}
	});

	test("an agent's microVM boots with 1 GiB under the machine's memory limit, as it was when it was let in", async () => {
		let { vm, pool, sandbox, launch } = await pooled(() => 64 * 1024 ** 3);
		try {
			let first = ended(launch());
			pool.update({ memoryMib: 2048 });
			let second = ended(launch());
			await Promise.all([first, second]);
			expect(vm.words.map(words => words.find(word => word.startsWith("--memory-mib=")))).toEqual(
				["--memory-mib=3072", "--memory-mib=1024"],
			);
			// One vCPU, as NVX boots every guest with, so no flag says more.
			expect(vm.words.flat().some(word => word.startsWith("--processors"))).toBe(false);
		} finally {
			await sandbox.close();
		}
	});

	test("a launch the pool has no room for waits, starting nothing, and starts once there is room; one stopped meanwhile ends at once", async () => {
		let available = 0;
		let { vm, pool, sandbox, launch } = await pooled(() => available);
		try {
			let waiting = launch();
			let stopped = launch();
			let ends = [ended(waiting), ended(stopped)];
			await Bun.sleep(50);
			expect(vm.calls).toHaveLength(0);
			expect(pool.waiting()).toBe(2);
			stopped.kill("SIGTERM");
			let gone = await ends[1]!;
			expect([gone.code, gone.signal]).toEqual([null, "SIGTERM"]);
			expect(pool.waiting()).toBe(1);
			available = 2 * 1024 ** 3;
			let run = await ends[0]!;
			expect([run.code, run.out]).toEqual([0, "the workload read: "]);
			expect(vm.starts()).toBe(1);
			// Its booted microVM and its end gave its room back.
			expect(pool.memory().available).toBe(2 * 1024 ** 3);
		} finally {
			await sandbox.close();
		}
	});

	test("a launch the pool has no room for within its wait ends, starting nothing, and says why on its stderr", async () => {
		let heard: string[][] = [];
		let { vm, sandbox, launch } = await pooled(() => 0, {
			waitMs: 30,
			waiting: launches => heard.push(launches.map(each => each.what)),
		});
		try {
			let failed = await ended(launch("the Planner of https://chopin.example/d/D_1"));
			expect(failed.code).toBe(1);
			expect(failed.err).toContain(
				"Not run: for 1 minute this machine had no room for another agent's microVM: it has only "
					+ "0 GiB of memory available, with none of chopin's agents running in its 4 GiB memory "
					+ "limit.",
			);
			expect(vm.calls).toHaveLength(0);
			expect(heard).toEqual([["the Planner of https://chopin.example/d/D_1"], []]);
		} finally {
			await sandbox.close();
		}
	});
});

describe.skipIf(process.platform === "win32")("a guest launch's microVM", () => {
	test(
		"is given none of the owner's --sandbox-write folders, which the owner's own launches get",
		async () => {
			let vm = machine(["run"]);
			// The owner's cache, which every launch of theirs may write.
			let cache = mkdtempSync(join(scratch, "owner-cache-"));
			let sandbox = await createSandbox({
				directory: vm.base,
				server: "http://127.0.0.1:9",
				setup: SETUP,
				pool: resourcePool({
					host: { processors: 8, memoryMib: 65_536, multiVcpu: false },
					available: () => 64 * 1024 ** 3,
				}),
				recipes: new Map([["my-planner", PLANNER]]),
				settings: { writable: [cache] },
				start: vm.start,
				builder: heldBuilder().builder,
			});
			try {
				let launch = (guest: boolean) => {
					let folder = join(vm.base, "guests", guest ? "guest-launch" : "owner-launch");
					mkdirSync(folder, { recursive: true });
					return ended(sandbox.spawn({
						kind: "build",
						command: ["my-planner"],
						cwd: folder,
						env: {},
						stdin: "ignore",
						...guest ? { guest: true } : {},
					}));
				};
				await launch(false);
				await launch(true);
				let mounts = vm.words.map(words => words.filter(word => word.startsWith("--mount=")));
				let real = realpathSync(cache);
				expect(mounts[0]!.some(word => word.includes(`,${real},rw`))).toBe(true);
				expect(mounts[1]!.some(word => word.includes(real))).toBe(false);
			} finally {
				await sandbox.close();
			}
		},
		30_000,
	);
});
