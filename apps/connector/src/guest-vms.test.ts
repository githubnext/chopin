import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guestVmsSetting, poolGuests, type VmCheck, vmCheck } from "./guest-vms";
import { type GuestMachines, vmCleanups } from "./vm-session";

test("a guest VM setting is <cpus>:<memoryMiB> in whole numbers; anything else names the variable and its form", () => {
	expect(guestVmsSetting(undefined)).toBeUndefined();
	expect(guestVmsSetting("4:8192")).toEqual({ cpus: 4, memoryMiB: 8192 });
	expect(guestVmsSetting("1:512")).toEqual({ cpus: 1, memoryMiB: 512 });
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
		]
	) {
		expect(() => guestVmsSetting(bad), JSON.stringify(bad)).toThrow(
			"CHOPIN_GUEST_VMS must be <cpus>:<memoryMiB> in whole numbers, such as 4:8192",
		);
	}
});

/** What one decision at the connector's start said and did. */
function decide(
	given: {
		value?: string;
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
	let deciding = poolGuests({
		env: given.value === undefined ? {} : { CHOPIN_GUEST_VMS: given.value },
		directory: "/state",
		helper: "helper" in given ? given.helper : "/run/helper.sock",
		size: given.size ?? 8,
		limits: { cpus: given.cpus ?? 8, memoryMib: given.memoryMib ?? 32_768 },
		log: { say: line => said.push(line), error: line => errors.push(line) },
		check: async () => {
			checked++;
			return given.check ?? { ok: true, slots: 2, cpus: 8, memoryMiB: 16_384, os: ["linux"] };
		},
		open: async ({ launches: _record, ...options }) => {
			opened.push(options);
			if (given.opens === "fails") throw new Error("The record folder can't be made.");
			return machines;
		},
	});
	return { deciding, said, errors, opened, checked: () => checked, machines };
}

test("guest VMs are on only when the image sets them, within the machine's budget and the helper's bounds, and the helper's check passes", async () => {
	let on = decide({ value: "4:8192" });
	let decided = await on.deciding;
	expect({ guests: decided.guests, buildsOnHost: decided.buildsOnHost }).toEqual({
		guests: on.machines,
		buildsOnHost: false,
	});
	expect(await decided.ready()).toBe(true);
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
		["unset", {}, "Guest VMs: off (CHOPIN_GUEST_VMS isn't set)."],
		[
			"malformed",
			{ value: "4" },
			"Guest VMs: off (CHOPIN_GUEST_VMS can't be used).",
			"CHOPIN_GUEST_VMS must be <cpus>:<memoryMiB> in whole numbers, such as 4:8192.",
		],
		[
			"no helper",
			{ value: "4:8192", helper: undefined },
			"Guest VMs: off (no image helper: set CHOPIN_IMAGE_HELPER).",
		],
		[
			"more CPUs than the machine",
			{ value: "9:8192" },
			"Guest VMs: off (CHOPIN_GUEST_VMS can't be used).",
			"CHOPIN_GUEST_VMS asks for 9 CPUs, more than this machine's 8 (size:8).",
		],
		[
			"more CPUs than the runner budget",
			{ value: "6:8192", cpus: 4 },
			"Guest VMs: off (CHOPIN_GUEST_VMS can't be used).",
			"CHOPIN_GUEST_VMS asks for 6 CPUs, more than this machine's runner budget of 4 CPUs.",
		],
		[
			"more memory than the runner budget",
			{ value: "4:40000", memoryMib: 32_768 },
			"Guest VMs: off (CHOPIN_GUEST_VMS can't be used).",
			"CHOPIN_GUEST_VMS asks for 40000 MiB, more than this machine's runner budget of 32768 MiB.",
		],
		[
			"the helper's check refused",
			{ value: "4:8192", check: { ok: false, code: "kvm-unavailable" } },
			"Guest VMs: off (the image helper's VM check answered kvm-unavailable).",
		],
		[
			"more CPUs than the helper starts",
			{ value: "4:8192", check: { ok: true, slots: 2, cpus: 2, memoryMiB: 16_384, os: ["linux"] } },
			"Guest VMs: off (CHOPIN_GUEST_VMS can't be used).",
			"CHOPIN_GUEST_VMS asks for 4 CPUs, more than the image helper starts a guest with (2).",
		],
		[
			"more memory than the helper starts",
			{ value: "4:8192", check: { ok: true, slots: 2, cpus: 8, memoryMiB: 4096, os: ["linux"] } },
			"Guest VMs: off (CHOPIN_GUEST_VMS can't be used).",
			"CHOPIN_GUEST_VMS asks for 8192 MiB, more than the image helper starts a guest with (4096 MiB).",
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

/** A helper on a unix socket that answers each request with `answer`. */
function helperAnswering(answer: (request: Record<string, unknown>) => string) {
	let folder = mkdtempSync(join(tmpdir(), "chopin-vm-check-"));
	let path = join(folder, "helper.sock");
	let asked: Array<Record<string, unknown>> = [];
	let server = createServer(socket => {
		socket.once("data", chunk => {
			let request = JSON.parse(chunk.toString().split("\n")[0]!);
			asked.push(request);
			socket.end(answer(request));
		});
	});
	server.listen(path);
	return {
		path,
		asked,
		close: () =>
			new Promise<void>(resolve => {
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

test.skipIf(process.platform === "win32")(
	"whatever the image's setting says, a guest machine an earlier start left is stopped at start, and no base is built until it is down",
	async () => {
		for (let setting of [undefined, "4:8192"]) {
			let directory = leftRunning({ "base-1": "launch-1" });
			// The helper can't confirm it down at first, then does.
			let confirms = false;
			let helper = helperAnswering(request =>
				request.op === "stop-vm"
					? `${
						JSON.stringify(
							confirms ? { ok: true, op: "stop-vm" } : { ok: false, op: "stop-vm", code: "busy" },
						)
					}\n`
					: `{"ok":false,"op":"vm-check","code":"kvm-unavailable"}\n`
			);
			let said: string[] = [];
			let errors: string[] = [];
			let clock = 0;
			let what = String(setting);
			try {
				let decided = await poolGuests({
					env: setting === undefined ? {} : { CHOPIN_GUEST_VMS: setting },
					directory,
					helper: helper.path,
					size: 8,
					limits: { cpus: 8, memoryMib: 32_768 },
					log: { say: line => said.push(line), error: line => errors.push(line) },
					now: () => clock,
				});
				expect(helper.asked[0], what).toEqual({
					op: "stop-vm",
					imageId: "base-1",
					launchId: "launch-1",
				});
				expect(errors, what).toEqual([
					"Guest VMs: 1 guest machine an earlier start left isn't confirmed down, so this machine builds no repository bases until the image helper confirms them down.",
				]);
				expect(await decided.ready(), what).toBe(false);
				// Tried again only after a minute; once it is confirmed down, bases are built again.
				confirms = true;
				expect(await decided.ready(), what).toBe(false);
				clock = 60_000;
				expect(await decided.ready(), what).toBe(true);
				expect(said.at(-1), what).toBe(
					"Guest VMs: every guest machine an earlier start left is confirmed down.",
				);
				expect(helper.asked.filter(request => request.op === "stop-vm"), what).toHaveLength(2);
			} finally {
				await helper.close();
				rmSync(directory, { recursive: true, force: true });
			}
		}
	},
);

test("a record that can't be read, or no helper to stop what it names, keeps base builds off", async () => {
	let directory = leftRunning({});
	writeFileSync(join(directory, "vm-launches", "base-2.launch"), "{");
	let errors: string[] = [];
	try {
		let decided = await poolGuests({
			env: {},
			directory,
			helper: undefined,
			size: 8,
			limits: { cpus: 8, memoryMib: 32_768 },
			log: { say: () => {}, error: line => errors.push(line) },
		});
		expect(decided.buildsOnHost).toBe(true);
		expect(await decided.ready()).toBe(false);
		expect(errors).toEqual([
			"Guest VMs: 1 guest machine an earlier start left isn't confirmed down (1 with a record that can't be read), so this machine builds no repository bases until an image helper (CHOPIN_IMAGE_HELPER) can stop them.",
		]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("a record folder no start could write turns guest machines off at start, never on", async () => {
	let directory = mkdtempSync(join(tmpdir(), "chopin-guest-record-"));
	writeFileSync(join(directory, "vm-launches"), "");
	let said: string[] = [];
	try {
		let decided = await poolGuests({
			env: { CHOPIN_GUEST_VMS: "4:8192" },
			directory,
			helper: "/run/helper.sock",
			size: 8,
			limits: { cpus: 8, memoryMib: 32_768 },
			log: { say: line => said.push(line), error: () => {} },
			check: async () => ({ ok: true, slots: 2, cpus: 8, memoryMiB: 16_384, os: ["linux"] }),
		});
		expect(decided.guests).toBeUndefined();
		expect(decided.buildsOnHost).toBe(false);
		expect(said.at(-1)).toStartWith(
			"Guest VMs: off (the guest machine record couldn't be opened: ",
		);
		expect(await decided.ready()).toBe(false);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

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
			let errors: string[] = [];
			try {
				let decided = await poolGuests({
					env: {},
					directory,
					helper: helper.path,
					size: 8,
					limits: { cpus: 8, memoryMib: 32_768 },
					log: { say: () => {}, error: line => errors.push(line) },
				});
				// Nothing it names is stopped, and no base is built, on the host or in a guest.
				expect(helper.asked, made).toEqual([]);
				expect(await decided.ready(), made).toBe(false);
				expect(errors, made).toEqual([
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
