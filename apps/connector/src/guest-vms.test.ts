import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guestVmsSetting, poolGuests, type VmCheck, vmCheck } from "./guest-vms";
import type { GuestMachines } from "./vm-session";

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
		limits: { cpus: 8, memoryMib: given.memoryMib ?? 32_768 },
		log: { say: line => said.push(line), error: line => errors.push(line) },
		check: async () => {
			checked++;
			return given.check ?? { ok: true, slots: 2, cpus: 8, memoryMiB: 16_384, os: ["linux"] };
		},
		open: async options => {
			opened.push(options);
			if (given.opens === "fails") throw new Error("The record folder can't be made.");
			return machines;
		},
	});
	return { deciding, said, errors, opened, checked: () => checked, machines };
}

test("guest VMs are on only when the image sets them, within the machine's budget and the helper's bounds, and the helper's check passes", async () => {
	let on = decide({ value: "4:8192" });
	expect(await on.deciding).toEqual({ guests: on.machines, buildsOnHost: false });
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
		expect(await made.deciding, what).toEqual({ buildsOnHost: what === "unset" });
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
