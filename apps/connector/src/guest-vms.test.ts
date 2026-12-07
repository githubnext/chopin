import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Every,
	guestSizeArgument,
	poolGuests,
	savedGuestSize,
	type VmCheck,
	vmCheck,
} from "./guest-vms";
import { type GuestMachines, vmCleanups, VmRefused } from "./vm-session";

test("--guest-size is CPUS:MEMORY_MIB in whole numbers, and a saved size is used only as the option could have said it", () => {
	expect(guestSizeArgument("4:8192")).toEqual({ cpus: 4, memoryMiB: 8192 });
	expect(guestSizeArgument("1:512")).toEqual({ cpus: 1, memoryMiB: 512 });
	expect(guestSizeArgument("9999:99999999")).toEqual({ cpus: 9999, memoryMiB: 99_999_999 });
	for (
		let bad of [
			"",
			"4",
			"4:",
			":8192",
			"0:8192",
			"4:0",
			"4.5:8192",
			"4:8192:1",
			"a:b",
			" 4:8192",
			"04:8192",
			"4:8192 ",
			"-4:8192",
			"10000:8192",
			"4:100000000",
		]
	) {
		expect(guestSizeArgument(bad), JSON.stringify(bad)).toBeUndefined();
	}
	expect(savedGuestSize(undefined)).toBeUndefined();
	expect(savedGuestSize({ cpus: 4, memoryMiB: 8192 })).toEqual({ cpus: 4, memoryMiB: 8192 });
	// config.json is the pool user's: what it holds is used only where it is a size the option allows.
	for (
		let bad of [
			null,
			"4:8192",
			{},
			{ cpus: 4 },
			{ cpus: 0, memoryMiB: 8192 },
			{ cpus: 4, memoryMiB: 1.5 },
			{ cpus: "4", memoryMiB: 8192 },
			{ cpus: 10_000, memoryMiB: 8192 },
			{ cpus: 4, memoryMiB: 100_000_000 },
		]
	) {
		expect(() => savedGuestSize(bad), JSON.stringify(bad)).toThrow(
			"The saved --guest-size isn't CPUS:MEMORY_MIB in whole numbers. Make the image again with chopin init --guest-size CPUS:MEMORY_MIB, such as 4:8192.",
		);
	}
});

/** The connector's timers, run only when a test says: its repeats with `tick`, its waits with `ring`. */
function timers() {
	let repeats = new Map<string, () => void>();
	let waits: Array<{ run: () => void; cleared: boolean }> = [];
	let every: Every = (what, _ms, run) => {
		repeats.set(what, run);
		return () => repeats.delete(what);
	};
	return {
		every,
		later(_what: string, _ms: number, run: () => void) {
			let wait = { run, cleared: false };
			waits.push(wait);
			return () => {
				wait.cleared = true;
			};
		},
		tick() {
			for (let run of repeats.values()) run();
		},
		ring() {
			for (let wait of waits) if (!wait.cleared) wait.run();
		},
		repeating: () => repeats.size,
	};
}

/** Waits until `done` holds, a few seconds at most. */
async function until(done: () => boolean) {
	for (let tries = 0; !done(); tries++) {
		if (tries > 2000) throw new Error("It didn't happen.");
		await Bun.sleep(2);
	}
}

const ready = { ok: true as const, slots: 2, cpus: 8, memoryMiB: 16_384, os: ["linux"] };

/** What one decision at the connector's start said and did. */
function decide(
	given: {
		/** The `--guest-size` words init was given. */
		value?: string;
		/** What config.json holds for it instead, as it may have been changed by hand. */
		saved?: unknown;
		/** The image's snapshot disk; one is there unless a test says it isn't. */
		snapshotRoot?: string;
		helper?: string;
		size?: number;
		memoryMib?: number;
		cpus?: number;
		check?: VmCheck;
		opens?: "fails";
	} = {},
) {
	let said: string[] = [];
	let errors: string[] = [];
	let checked = 0;
	let opened: Array<{ folder: string; helper: string; cpus: number; memoryMiB: number }> = [];
	let machines: GuestMachines = {
		startVm: () => Promise.reject(new Error("unused")),
		cpus: 4,
		memoryMiB: 8192,
	};
	let budget = { cpus: given.cpus ?? 8, memoryMib: given.memoryMib ?? 32_768 };
	let deciding = poolGuests({
		guestSize: "saved" in given
			? given.saved
			: given.value === undefined
			? undefined
			: guestSizeArgument(given.value),
		snapshotRoot: "snapshotRoot" in given ? given.snapshotRoot : "/srv/snapshots",
		directory: "/state",
		helper: "helper" in given ? given.helper : "/run/helper.sock",
		size: given.size ?? 8,
		limits: () => budget,
		log: { say: line => said.push(line), error: line => errors.push(line) },
		signal: new AbortController().signal,
		...timers(),
		check: async () => {
			checked++;
			return given.check ?? ready;
		},
		open: async ({ launches: _record, ...options }) => {
			opened.push(options);
			if (given.opens === "fails") throw new Error("The record folder can't be made.");
			return machines;
		},
	});
	return { deciding, said, errors, opened, checked: () => checked, machines, budget };
}

test("guest VMs are on only when the image sets them, within the machine's budget and the helper's bounds, and the helper's check passes", async () => {
	let on = decide({ value: "4:8192" });
	let decided = await on.deciding;
	expect(decided.buildsOnHost).toBe(false);
	// The guest machines opened, each start checked against the budget first.
	expect({ cpus: decided.guests?.cpus, memoryMiB: decided.guests?.memoryMiB }).toEqual({
		cpus: on.machines.cpus,
		memoryMiB: on.machines.memoryMiB,
	});
	expect(decided.ready()).toBe(true);
	expect(on.opened).toEqual([{
		folder: join("/state", "vm-launches"),
		helper: "/run/helper.sock",
		cpus: 4,
		memoryMiB: 8192,
	}]);
	expect(on.errors).toEqual([]);
	expect(on.said).toEqual([
		"Guest VMs: on, 4 CPUs and 8192 MiB each, for repository base builds. Agents keep their sandbox until VM admission.",
	]);

	// Every way it is off, each with one line saying why, and no guest machine opened.
	let off: Array<[string, Parameters<typeof decide>[0], string, string?]> = [
		["unset", {}, "Guest VMs: off (the image was made with no --guest-size)."],
		[
			"no snapshot disk to build bases under",
			{ value: "4:8192", snapshotRoot: undefined },
			"Guest VMs: off (--guest-size can't be used).",
			"--guest-size builds bases in guest machines under --snapshot-root DIRECTORY, and this image has none. Make the image again with chopin init --snapshot-root DIRECTORY --guest-size CPUS:MEMORY_MIB.",
		],
		[
			"malformed",
			{ saved: { cpus: 4 } },
			"Guest VMs: off (--guest-size can't be used).",
			"The saved --guest-size isn't CPUS:MEMORY_MIB in whole numbers. Make the image again with chopin init --guest-size CPUS:MEMORY_MIB, such as 4:8192.",
		],
		[
			"no helper",
			{ value: "4:8192", helper: undefined },
			"Guest VMs: off (no image helper: make the image again with chopin init --image-helper SOCKET).",
		],
		[
			"more CPUs than the machine",
			{ value: "9:8192" },
			"Guest VMs: off (--guest-size can't be used).",
			"--guest-size asks for 9 CPUs, more than this machine's 8 (size:8).",
		],
		[
			"more CPUs than the runner budget",
			{ value: "6:8192", cpus: 4 },
			"Guest VMs: off (--guest-size can't be used).",
			"--guest-size asks for 6 CPUs, more than this machine's runner budget of 4 CPUs.",
		],
		[
			"more memory than the runner budget",
			{ value: "4:40000", memoryMib: 32_768 },
			"Guest VMs: off (--guest-size can't be used).",
			"--guest-size asks for 40000 MiB, more than this machine's runner budget of 32768 MiB.",
		],
		[
			"the helper's check refused",
			{ value: "4:8192", check: { ok: false, code: "kvm-unavailable" } },
			"Guest VMs: off (the image helper's VM check answered kvm-unavailable).",
		],
		[
			"more CPUs than the helper starts",
			{ value: "4:8192", check: { ...ready, cpus: 2 } },
			"Guest VMs: off (--guest-size can't be used).",
			"--guest-size asks for 4 CPUs, more than the image helper starts a guest with (2).",
		],
		[
			"more memory than the helper starts",
			{ value: "4:8192", check: { ...ready, memoryMiB: 4096 } },
			"Guest VMs: off (--guest-size can't be used).",
			"--guest-size asks for 8192 MiB, more than the image helper starts a guest with (4096 MiB).",
		],
		[
			"the record can't be opened",
			{ value: "4:8192", opens: "fails" },
			"Guest VMs: off (the guest machine record couldn't be opened: The record folder can't be made.).",
		],
	];
	for (let [what, given, line, error] of off) {
		let made = decide(given);
		// Bases are built on the host only where the image never asked for guest machines.
		let decided = await made.deciding;
		expect({ guests: decided.guests, buildsOnHost: decided.buildsOnHost }, what).toEqual({
			guests: undefined,
			buildsOnHost: what === "unset",
		});
		expect(made.said, what).toEqual([line]);
		expect(made.errors, what).toEqual(error ? [error] : []);
		if (what !== "the record can't be opened") expect(made.opened, what).toEqual([]);
	}
	// Bounds the connector knows are checked before the helper is asked.
	expect(decide({ value: "9:8192" }).checked()).toBe(0);
});

test("a runner budget that drops below a guest's size while the connector runs holds base builds until it fits again", async () => {
	let on = decide({ value: "4:8192" });
	let decided = await on.deciding;
	expect(decided.ready()).toBe(true);
	on.budget.cpus = 2;
	expect(decided.ready()).toBe(false);
	expect(on.errors).toEqual([
		"Guest VMs: --guest-size asks for 4 CPUs, more than this machine's runner budget of 2 CPUs now, so no base build starts until it fits.",
	]);
	on.budget.cpus = 8;
	on.budget.memoryMib = 4096;
	expect(decided.ready()).toBe(false);
	expect(on.errors.at(-1)).toBe(
		"Guest VMs: --guest-size asks for 8192 MiB, more than this machine's runner budget of 4096 MiB now, so no base build starts until it fits.",
	);
	on.budget.memoryMib = 32_768;
	expect(decided.ready()).toBe(true);
	expect(on.said.at(-1)).toBe("Guest VMs: the runner budget fits a guest machine again.");
});

/**
 * A helper on a unix socket that answers each request with what `answer` gives, or holds it when it
 * gives nothing.
 */
function helperAnswering(answer: (request: Record<string, unknown>) => string | undefined) {
	let folder = mkdtempSync(join(tmpdir(), "chopin-vm-check-"));
	let path = join(folder, "helper.sock");
	let asked: Array<Record<string, unknown>> = [];
	let sockets = new Set<Socket>();
	let server = createServer(socket => {
		sockets.add(socket);
		socket.on("error", () => {});
		socket.once("data", chunk => {
			let request = JSON.parse(chunk.toString().split("\n")[0]!);
			asked.push(request);
			let reply = answer(request);
			if (reply !== undefined) socket.end(reply);
		});
	});
	server.listen(path);
	return {
		path,
		asked,
		close: () =>
			new Promise<void>(resolve => {
				for (let socket of sockets) socket.destroy();
				server.close(() => resolve());
				rmSync(folder, { recursive: true, force: true });
			}),
	};
}

test.skipIf(process.platform === "win32")(
	"the helper's VM check is read as it answers: its bounds, its refusal's code, or malformed",
	async () => {
		let cases: Array<[string, VmCheck]> = [
			[
				`{"ok":true,"op":"vm-check","slots":2,"cpus":8,"memoryMiB":16384,"os":["linux","windows"]}\n`,
				{ ok: true, slots: 2, cpus: 8, memoryMiB: 16_384, os: ["linux", "windows"] },
			],
			[
				`{"ok":false,"op":"vm-check","code":"kvm-unavailable","message":"/dev/kvm can't be opened."}\n`,
				{ ok: false, code: "kvm-unavailable" },
			],
			// A helper older than the check.
			[`{"ok":false,"code":"unknown-operation","message":"vm-check"}\n`, {
				ok: false,
				code: "unknown-operation",
			}],
			[`{"ok":true,"op":"vm-check","slots":0,"cpus":8,"memoryMiB":16384,"os":["linux"]}\n`, {
				ok: false,
				code: "malformed",
			}],
			[`{"ok":true,"op":"vm-check","slots":2,"cpus":8,"memoryMiB":16384,"os":["windows"]}\n`, {
				ok: false,
				code: "malformed",
			}],
			[`{"ok":true,"op":"status"}\n`, { ok: false, code: "malformed" }],
			[`{"ok":false,"op":"vm-check","code":"a code\\nwith a line"}\n`, {
				ok: false,
				code: "malformed",
			}],
			// An answer that isn't JSON at all: the helper answered, so it isn't unreachable.
			["not json\n", { ok: false, code: "malformed" }],
		];
		for (let [answer, read] of cases) {
			let helper = helperAnswering(() => answer);
			try {
				expect(await vmCheck(helper.path, new AbortController().signal), answer).toEqual(read);
				expect(helper.asked).toEqual([{ op: "vm-check" }]);
			} finally {
				await helper.close();
			}
		}
		expect(await vmCheck("/nonexistent/helper.sock", new AbortController().signal)).toEqual({
			ok: false,
			code: "helper-unreachable",
		});
	},
);

/** A state folder whose guest machine record says `launches` (image → launch) were left running. */
function leftRunning(launches: Record<string, string>) {
	let directory = mkdtempSync(join(tmpdir(), "chopin-guest-recovery-"));
	let record = vmCleanups(join(directory, "vm-launches"));
	record.prepare();
	for (let [imageId, launchId] of Object.entries(launches)) {
		record.begin(imageId, launchId);
		record.move(imageId, launchId, "running");
	}
	return directory;
}

/** A pool machine's start on `directory`, through `helper`, with its timers run by hand. */
function starting(
	directory: string,
	helper: string | undefined,
	given: { setting?: string; check?: VmCheck; signal?: AbortSignal } = {},
) {
	let said: string[] = [];
	let errors: string[] = [];
	let clock = timers();
	let deciding = poolGuests({
		guestSize: given.setting === undefined ? undefined : guestSizeArgument(given.setting),
		snapshotRoot: "/srv/snapshots",
		directory,
		helper,
		size: 8,
		limits: () => ({ cpus: 8, memoryMib: 32_768 }),
		log: { say: line => said.push(line), error: line => errors.push(line) },
		signal: given.signal ?? new AbortController().signal,
		every: clock.every,
		later: clock.later,
		...given.check ? { check: async () => given.check! } : {},
	});
	return { deciding, said, errors, clock };
}

test.skipIf(process.platform === "win32")(
	"whatever the image's setting says, a guest machine an earlier start left is stopped at start and again every minute, and no base is built until it is down",
	async () => {
		for (
			let [what, given] of [
				["unset", {}],
				["refused by the helper's check", {
					setting: "4:8192",
					check: { ok: false, code: "kvm-unavailable" },
				}],
			] as const
		) {
			let directory = leftRunning({ "base-1": "launch-1" });
			// The helper can't confirm it down at first, then does.
			let confirms = false;
			let helper = helperAnswering(() =>
				`${
					JSON.stringify(
						confirms ? { ok: true, op: "stop-vm" } : { ok: false, op: "stop-vm", code: "busy" },
					)
				}\n`
			);
			try {
				let started = starting(directory, helper.path, given);
				let decided = await started.deciding;
				expect(helper.asked, what).toEqual([{
					op: "stop-vm",
					imageId: "base-1",
					launchId: "launch-1",
				}]);
				expect(started.errors, what).toEqual([
					"Guest VMs: 1 guest machine an earlier start left isn't confirmed down, so this machine builds no repository bases until the image helper confirms them down. It tries again every minute.",
				]);
				expect(decided.ready(), what).toBe(false);
				// The connector's minute comes, whether or not anything builds bases, and this time it is down.
				confirms = true;
				started.clock.tick();
				await until(() => decided.ready());
				expect(helper.asked, what).toHaveLength(2);
				expect(started.said.at(-1), what).toBe(
					"Guest VMs: every guest machine an earlier start left is confirmed down.",
				);
				// Nothing is left, so the next minute asks nothing.
				started.clock.tick();
				expect(helper.asked, what).toHaveLength(2);
			} finally {
				await helper.close();
				rmSync(directory, { recursive: true, force: true });
			}
		}
	},
);

test.skipIf(process.platform === "win32")(
	"a stop still under way counts as owed, and opening guest machines doesn't stop what the start already tried",
	async () => {
		let directory = leftRunning({ "base-1": "launch-1" });
		let held: Array<() => void> = [];
		let stops = 0;
		let helper = helperAnswering(request => {
			let busy = `${JSON.stringify({ ok: false, op: request.op, code: "busy" })}\n`;
			// The start's own stop is answered at once; the next one waits.
			if (++stops === 1) return busy;
			held.push(() => {});
			return undefined;
		});
		try {
			let started = starting(directory, helper.path, { setting: "4:8192", check: ready });
			let decided = await started.deciding;
			// Guest machines opened on the same record, with one stop asked, not two.
			expect(decided.guests).toBeDefined();
			expect(helper.asked).toHaveLength(1);
			expect(decided.ready()).toBe(false);
			started.clock.tick();
			await until(() => held.length === 1);
			// The second stop hasn't answered: the machine still counts as owed.
			expect(decided.ready()).toBe(false);
		} finally {
			await helper.close();
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform === "win32")(
	"the connector's start waits a bounded time for what an earlier start left, and a connector that stops stops trying",
	async () => {
		let directory = leftRunning({ "base-1": "launch-1" });
		// A helper that never answers a stop.
		let helper = helperAnswering(() => undefined);
		try {
			// Its start goes on after its wait, with base builds held.
			let bounded = starting(directory, helper.path);
			await until(() => helper.asked.length === 1);
			bounded.clock.ring();
			let decided = await bounded.deciding;
			expect(decided.ready()).toBe(false);
			// A connector that stops while it waits goes on at once, and tries nothing more.
			let stopping = new AbortController();
			let stopped = starting(directory, helper.path, { signal: stopping.signal });
			await until(() => helper.asked.length === 2);
			stopping.abort();
			await stopped.deciding;
			expect(stopped.clock.repeating()).toBe(0);
		} finally {
			await helper.close();
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test("a record that can't be read, or no helper to stop what it names, keeps base builds off", async () => {
	let directory = leftRunning({});
	writeFileSync(join(directory, "vm-launches", "base-2.launch"), "{");
	try {
		let started = starting(directory, undefined);
		let decided = await started.deciding;
		expect(decided.buildsOnHost).toBe(true);
		expect(decided.ready()).toBe(false);
		expect(started.errors).toEqual([
			"Guest VMs: 1 guest machine an earlier start left isn't confirmed down (1 with a record that can't be read), so this machine builds no repository bases until an image helper (chopin init --image-helper) can stop them.",
		]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("a record folder no start could write turns guest machines off at start, never on", async () => {
	let directory = mkdtempSync(join(tmpdir(), "chopin-guest-record-"));
	writeFileSync(join(directory, "vm-launches"), "");
	try {
		let started = starting(directory, "/run/helper.sock", { setting: "4:8192", check: ready });
		let decided = await started.deciding;
		expect(decided.guests).toBeUndefined();
		expect(decided.buildsOnHost).toBe(false);
		expect(started.said.at(-1)).toStartWith(
			"Guest VMs: off (the guest machine record couldn't be opened: ",
		);
		expect(decided.ready()).toBe(false);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"a record folder the connector can read but not write turns guest machines off at start",
	async () => {
		let directory = leftRunning({});
		chmodSync(join(directory, "vm-launches"), 0o500);
		try {
			let started = starting(directory, "/run/helper.sock", { setting: "4:8192", check: ready });
			let decided = await started.deciding;
			expect(decided.guests).toBeUndefined();
			expect(started.said.at(-1)).toBe(
				"Guest VMs: off (the guest machine record couldn't be opened: The connector can't write its guest machine record, so no guest machine starts.).",
			);
		} finally {
			chmodSync(join(directory, "vm-launches"), 0o700);
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform === "win32")(
	"a record folder that isn't the connector's own is never read or acted on, and keeps base builds off",
	async () => {
		for (let made of ["a link to a folder", "a folder others can write"] as const) {
			let elsewhere = leftRunning({ "base-1": "launch-1" });
			let directory = mkdtempSync(join(tmpdir(), "chopin-guest-untrusted-"));
			if (made === "a link to a folder") {
				symlinkSync(join(elsewhere, "vm-launches"), join(directory, "vm-launches"));
			} else {
				renameSync(join(elsewhere, "vm-launches"), join(directory, "vm-launches"));
				chmodSync(join(directory, "vm-launches"), 0o777);
			}
			let helper = helperAnswering(request => `${JSON.stringify({ ok: true, op: request.op })}\n`);
			try {
				let started = starting(directory, helper.path);
				let decided = await started.deciding;
				// Nothing it names is stopped, and no base is built, on the host or in a guest.
				expect(helper.asked, made).toEqual([]);
				expect(decided.ready(), made).toBe(false);
				expect(started.errors, made).toEqual([
					"Guest VMs: the guest machine record (vm-launches in the connector's folder) isn't a private folder of its own it can read, so this machine builds no repository bases until it is.",
				]);
			} finally {
				await helper.close();
				rmSync(directory, { recursive: true, force: true });
				rmSync(elsewhere, { recursive: true, force: true });
			}
		}
	},
);

test("with no helper and nothing recorded, base builds aren't held", async () => {
	for (let recorded of [false, true]) {
		let directory = recorded ? leftRunning({}) : mkdtempSync(join(tmpdir(), "chopin-guest-none-"));
		try {
			let started = starting(directory, undefined);
			let decided = await started.deciding;
			expect(decided.ready(), String(recorded)).toBe(true);
			expect(started.errors, String(recorded)).toEqual([]);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	}
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"a record folder the connector can write but not read turns guest machines off at start",
	async () => {
		let directory = leftRunning({});
		chmodSync(join(directory, "vm-launches"), 0o300);
		try {
			let started = starting(directory, "/run/helper.sock", { setting: "4:8192", check: ready });
			let decided = await started.deciding;
			expect(decided.guests).toBeUndefined();
			expect(decided.ready()).toBe(false);
			expect(started.said.at(-1)).toStartWith(
				"Guest VMs: off (the guest machine record couldn't be opened: ",
			);
		} finally {
			chmodSync(join(directory, "vm-launches"), 0o700);
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform === "win32")(
	"ending the guest machines' recovery stops a stop under way and tries nothing more, before the connector lets go of its folder",
	async () => {
		let directory = leftRunning({ "base-1": "launch-1" });
		// A helper that never answers a stop.
		let helper = helperAnswering(() => undefined);
		try {
			let started = starting(directory, helper.path);
			await until(() => helper.asked.length === 1);
			started.clock.ring();
			let decided = await started.deciding;
			// Still waiting for its stop; ending it ends that wait, and the minute's retry with it.
			await decided.stop();
			expect(started.clock.repeating()).toBe(0);
			started.clock.tick();
			expect(helper.asked).toHaveLength(1);
		} finally {
			await helper.close();
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test("a guest machine whose size no longer fits the runner budget as it starts doesn't start", async () => {
	let started: unknown[] = [];
	let machines: GuestMachines = {
		startVm: async (...given) => {
			started.push(given);
			throw new Error("unused");
		},
		cpus: 4,
		memoryMiB: 8192,
	};
	let budget = { cpus: 8, memoryMib: 32_768 };
	let decided = await poolGuests({
		guestSize: { cpus: 4, memoryMiB: 8192 },
		snapshotRoot: "/srv/snapshots",
		directory: "/state",
		helper: "/run/helper.sock",
		size: 8,
		limits: () => budget,
		log: { say: () => {}, error: () => {} },
		signal: new AbortController().signal,
		...timers(),
		check: async () => ready,
		open: async () => machines,
	});
	expect(decided.ready()).toBe(true);
	// The job was claimed; the budget drops before its guest machine starts.
	budget.memoryMib = 4096;
	let error = await decided.guests!.startVm(
		"/run/helper.sock",
		{ imageId: "base-1", cpus: 4, memoryMiB: 8192, tap: true, launchId: "launch-1" },
		new AbortController().signal,
	).catch(e => e);
	expect((error as VmRefused).code).toBe("over-budget");
	expect(started).toEqual([]);
});
