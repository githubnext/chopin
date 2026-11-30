import { expect, test } from "bun:test";
import {
	agentSize,
	CONNECTOR_HOST_MEMORY_HEADER,
	CONNECTOR_HOST_PROCESSORS_HEADER,
	CONNECTOR_MULTI_VCPU_HEADER,
	CONNECTOR_RESOURCES_HEADER,
	CONNECTOR_SANDBOX_FIX_HEADER,
	CONNECTOR_SANDBOX_HEADER,
	CONNECTOR_SANDBOX_HYPERVISOR_HEADER,
	CONNECTOR_SANDBOX_REASON_HEADER,
	defaultLimits,
	limitRanges,
	limitsFit,
	limitsInForce,
	parseResourceLimits,
	parseResourcesReport,
	parseSandboxReport,
	resourcesHeaders,
	SANDBOX_TEXT_LIMIT,
	sandboxLabel,
	sandboxSummary,
} from "./connector";

function headers(values: Record<string, string>) {
	return (name: string) => values[name];
}

test("a machine is labelled with the hypervisor its microVMs run on", () => {
	expect(sandboxLabel({ engine: "nvx", hypervisor: "kvm" })).toBe(
		"Each agent in its own microVM (NVX on KVM)",
	);
	expect(sandboxLabel({ engine: "nvx", hypervisor: "whp" })).toBe(
		"Each agent in its own microVM (NVX on Windows Hypervisor Platform)",
	);
});

test("a machine that can't run agents says why and the one fix", () => {
	let report = {
		engine: "none" as const,
		reason: "Your user can't read and write /dev/kvm.",
		fix: "sudo usermod -aG kvm $USER",
	};
	expect(sandboxSummary(report)).toBe("Can't run agents: Your user can't read and write /dev/kvm.");
	expect(sandboxLabel(report)).toBe(
		"Can't run agents: Your user can't read and write /dev/kvm. Fix: sudo usermod -aG kvm $USER",
	);
	expect(sandboxLabel({ engine: "none", reason: "It is a Mac." })).toBe(
		"Can't run agents: It is a Mac.",
	);
});

test("the headers of a connector round-trip, and anything unexpected is read as saying nothing", () => {
	expect(
		parseSandboxReport(
			headers({ [CONNECTOR_SANDBOX_HEADER]: "nvx", [CONNECTOR_SANDBOX_HYPERVISOR_HEADER]: "kvm" }),
		),
	).toEqual({ engine: "nvx", hypervisor: "kvm" });
	expect(
		parseSandboxReport(
			headers({
				[CONNECTOR_SANDBOX_HEADER]: "none",
				[CONNECTOR_SANDBOX_REASON_HEADER]: "no slirp4netns",
				[CONNECTOR_SANDBOX_FIX_HEADER]: "sudo apt-get install -y slirp4netns",
			}),
		),
	).toEqual({
		engine: "none",
		reason: "no slirp4netns",
		fix: "sudo apt-get install -y slirp4netns",
	});
	// A connector from before the sandbox, a process sandbox of an earlier release, NVX on a
	// hypervisor this server doesn't know or none, a refusal with no reason, and text that isn't
	// plain or is too long.
	expect(parseSandboxReport(headers({}))).toBeUndefined();
	expect(parseSandboxReport(headers({ [CONNECTOR_SANDBOX_HEADER]: "bubblewrap" })))
		.toBeUndefined();
	expect(parseSandboxReport(headers({ [CONNECTOR_SANDBOX_HEADER]: "nvx" }))).toBeUndefined();
	expect(
		parseSandboxReport(
			headers({
				[CONNECTOR_SANDBOX_HEADER]: "nvx",
				[CONNECTOR_SANDBOX_HYPERVISOR_HEADER]: "constructor",
			}),
		),
	).toBeUndefined();
	expect(parseSandboxReport(headers({ [CONNECTOR_SANDBOX_HEADER]: "constructor" })))
		.toBeUndefined();
	expect(parseSandboxReport(headers({ [CONNECTOR_SANDBOX_HEADER]: "none" }))).toBeUndefined();
	expect(
		parseSandboxReport(
			headers({
				[CONNECTOR_SANDBOX_HEADER]: "none",
				[CONNECTOR_SANDBOX_REASON_HEADER]: "caf\u00e9",
			}),
		),
	).toBeUndefined();
	expect(
		parseSandboxReport(
			headers({
				[CONNECTOR_SANDBOX_HEADER]: "none",
				[CONNECTOR_SANDBOX_REASON_HEADER]: "x".repeat(SANDBOX_TEXT_LIMIT + 1),
			}),
		),
	).toBeUndefined();
	expect(
		parseSandboxReport(
			headers({
				[CONNECTOR_SANDBOX_HEADER]: "none",
				[CONNECTOR_SANDBOX_REASON_HEADER]: "no tool",
				[CONNECTOR_SANDBOX_FIX_HEADER]: "x".repeat(SANDBOX_TEXT_LIMIT + 1),
			}),
		),
	).toEqual({ engine: "none", reason: "no tool" });
});

const host = { processors: 12, memoryMib: 31_890, multiVcpu: false };

test("unsaved limits are every processor and the memory GKE leaves a node's pods, in whole GiB", () => {
	expect(defaultLimits(host)).toEqual({ cpus: 12, memoryMib: 27_648 });
	// The host's memory in GiB, and the limit it gets: it keeps 25% of its first 4 GiB, 20% of the
	// next 4, 10% of the next 8, 6% of the next 112 and 2% of the rest.
	let limitGib = (gib: number) =>
		defaultLimits({ processors: 1, memoryMib: gib * 1024 }).memoryMib / 1024;
	expect([2, 4, 8, 16, 64, 629, 1024].map(limitGib)).toEqual([2, 3, 6, 13, 58, 609, 996]);
	// A machine reporting 629.9 GiB reserves 19.4 GiB; its agents share the 610 whole GiB left.
	expect(defaultLimits({ processors: 80, memoryMib: 644_967 })).toEqual({
		cpus: 80,
		memoryMib: 610 * 1024,
	});
	// Never less than room for one agent of 1 GiB beside what running it costs the host.
	expect(defaultLimits({ processors: 1, memoryMib: 1500 })).toEqual({ cpus: 1, memoryMib: 2048 });
	expect(defaultLimits({ processors: 2, memoryMib: 2500 })).toEqual({ cpus: 2, memoryMib: 2048 });
	expect(limitsInForce({}, host)).toEqual({ cpus: 12, memoryMib: 27_648 });
	expect(limitsInForce({ cpus: 4 }, host)).toEqual({ cpus: 4, memoryMib: 27_648 });
});

test("saved limits are held to a host smaller than the one they were saved for", () => {
	expect(limitRanges(host)).toEqual({
		cpus: { min: 1, max: 12 },
		memoryMib: { min: 2048, max: 31_744 },
	});
	expect(limitRanges({ processors: 1, memoryMib: 1500 }).memoryMib).toEqual({
		min: 2048,
		max: 2048,
	});
	expect(limitsInForce({ cpus: 32, memoryMib: 65_536 }, host)).toEqual({
		cpus: 12,
		memoryMib: 31_744,
	});
	expect(limitsInForce({ cpus: 0, memoryMib: 1024 }, host)).toEqual({ cpus: 1, memoryMib: 2048 });
});

test("only whole numbers within the host's ranges may be saved", () => {
	expect(limitsFit({}, host)).toBe(true);
	expect(limitsFit({ cpus: 1, memoryMib: 2048 }, host)).toBe(true);
	expect(limitsFit({ memoryMib: 1024 }, host)).toBe(false);
	expect(limitsFit({ cpus: 12, memoryMib: 31_744 }, host)).toBe(true);
	expect(limitsFit({ cpus: 13 }, host)).toBe(false);
	expect(limitsFit({ cpus: 0 }, host)).toBe(false);
	expect(limitsFit({ cpus: 2.5 }, host)).toBe(false);
	expect(limitsFit({ memoryMib: 32_768 }, host)).toBe(false);
	expect(limitsFit({ memoryMib: 1536 }, host)).toBe(false);
	expect(limitsFit({ memoryMib: 0 }, host)).toBe(false);
});

test("each agent gets the most of 1, 2, 4 and 8 vCPUs the limit allows, and 1 GiB under it", () => {
	// The limit counts what running its microVM costs the host too, which the GiB left is for.
	expect(agentSize({ cpus: 12, memoryMib: 15_360 }, true)).toEqual({
		processors: 8,
		memoryMib: 14_336,
	});
	expect(agentSize({ cpus: 7, memoryMib: 65_536 }, true)).toEqual({
		processors: 4,
		memoryMib: 16_384,
	});
	expect(agentSize({ cpus: 4, memoryMib: 17_408 }, true)).toEqual({
		processors: 4,
		memoryMib: 16_384,
	});
	expect(agentSize({ cpus: 3, memoryMib: 3072 }, true)).toEqual({ processors: 2, memoryMib: 2048 });
	expect(agentSize({ cpus: 1, memoryMib: 2048 }, true)).toEqual({ processors: 1, memoryMib: 1024 });
	// An NVX that can't size a microVM boots each with one.
	expect(agentSize({ cpus: 12, memoryMib: 15_360 }, false).processors).toBe(1);
});

test("a connector's resources round-trip through its headers", () => {
	let report = {
		host: { processors: 16, memoryMib: 64_000, multiVcpu: true },
		applied: {
			cpus: 8,
			memoryMib: 16_384,
			capped: true,
			agentProcessors: 8,
			agentMemoryMib: 16_384,
		},
	};
	let sent = resourcesHeaders(report);
	expect(sent).toEqual({
		[CONNECTOR_HOST_PROCESSORS_HEADER]: "16",
		[CONNECTOR_HOST_MEMORY_HEADER]: "64000",
		[CONNECTOR_MULTI_VCPU_HEADER]: "1",
		[CONNECTOR_RESOURCES_HEADER]: "8,16384,1,8,16384",
	});
	expect(parseResourcesReport(headers(sent))).toEqual(report);
	let unsized = { host: { processors: 4, memoryMib: 8000, multiVcpu: false } };
	expect(resourcesHeaders(unsized)).toEqual({
		[CONNECTOR_HOST_PROCESSORS_HEADER]: "4",
		[CONNECTOR_HOST_MEMORY_HEADER]: "8000",
	});
	expect(parseResourcesReport(headers(resourcesHeaders(unsized)))).toEqual(unsized);
});

test("a connector that can't hold its agents together says why", () => {
	let report = {
		host: { processors: 8, memoryMib: 16_000, multiVcpu: false },
		applied: {
			cpus: 8,
			memoryMib: 8192,
			capped: false,
			agentProcessors: 1,
			agentMemoryMib: 7168,
			uncapped: "old-service" as const,
		},
	};
	let sent = resourcesHeaders(report);
	expect(sent[CONNECTOR_RESOURCES_HEADER]).toBe("8,8192,0,1,7168,old-service");
	expect(parseResourcesReport(headers(sent))).toEqual(report);
	let sized = {
		[CONNECTOR_HOST_PROCESSORS_HEADER]: "8",
		[CONNECTOR_HOST_MEMORY_HEADER]: "16000",
	};
	let applied = (value: string) =>
		parseResourcesReport(headers({ ...sized, [CONNECTOR_RESOURCES_HEADER]: value }))?.applied;
	// A reason from a newer connector is read as none; the limits it applies still count.
	expect(applied("8,8192,0,1,7168,later-reason")).toEqual({
		cpus: 8,
		memoryMib: 8192,
		capped: false,
		agentProcessors: 1,
		agentMemoryMib: 7168,
	});
	// A capped machine has no reason not to be.
	expect(applied("8,8192,1,1,7168,not-service")).toBeUndefined();
	expect(applied("8,8192,0,1,7168,constructor")?.uncapped).toBeUndefined();
});

test("a connector that names no host size reports no resources, and bad limits none applied", () => {
	let sized = {
		[CONNECTOR_HOST_PROCESSORS_HEADER]: "4",
		[CONNECTOR_HOST_MEMORY_HEADER]: "8000",
	};
	expect(parseResourcesReport(headers({}))).toBeUndefined();
	expect(parseResourcesReport(headers({ [CONNECTOR_HOST_PROCESSORS_HEADER]: "4" })))
		.toBeUndefined();
	expect(parseResourcesReport(headers({ ...sized, [CONNECTOR_HOST_PROCESSORS_HEADER]: "0" })))
		.toBeUndefined();
	expect(parseResourcesReport(headers({ ...sized, [CONNECTOR_HOST_MEMORY_HEADER]: "8e3" })))
		.toBeUndefined();
	for (
		let applied of ["4,4096,1,3,4096", "4,4096,2,1,4096", "4,4096,1,1", "4,4096,1,1,4096,1", "x"]
	) {
		expect(parseResourcesReport(headers({ ...sized, [CONNECTOR_RESOURCES_HEADER]: applied })))
			.toEqual({ host: { processors: 4, memoryMib: 8000, multiVcpu: false } });
	}
});

test("saved limits on Chopin's answer are read defensively", () => {
	// An answer without them, as from a server from before or with nothing saved, is the defaults.
	expect(parseResourceLimits(undefined)).toEqual({});
	expect(parseResourceLimits([4])).toEqual({});
	expect(parseResourceLimits({})).toEqual({});
	expect(parseResourceLimits({ cpus: 4, memoryMib: 8192 })).toEqual({ cpus: 4, memoryMib: 8192 });
	expect(parseResourceLimits({ cpus: "4", memoryMib: -1 })).toEqual({});
});
