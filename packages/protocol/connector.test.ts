import { expect, test } from "bun:test";
import {
	AGENT_SIZES,
	agentSize,
	agentSizeFits,
	BUILDS_MAX,
	buildsAtOnce,
	CONNECTOR_AGENT_SIZES_HEADER,
	CONNECTOR_BUILDS_HEADER,
	CONNECTOR_HELD_HEADER,
	CONNECTOR_HOST_MEMORY_HEADER,
	CONNECTOR_HOST_PROCESSORS_HEADER,
	CONNECTOR_MULTI_VCPU_HEADER,
	CONNECTOR_RESOURCES_HEADER,
	CONNECTOR_SANDBOX_FIX_HEADER,
	CONNECTOR_SANDBOX_HEADER,
	CONNECTOR_SANDBOX_HYPERVISOR_HEADER,
	CONNECTOR_SANDBOX_REASON_HEADER,
	CONNECTOR_SHARED_BUDGET_HEADER,
	defaultLimits,
	limitRanges,
	limitsFit,
	limitsInForce,
	namedSize,
	parseResourceLimits,
	parseResourcesReport,
	parseSandboxReport,
	resourcesHeaders,
	runsAgentsApart,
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

test("a Windows machine runs each agent in a session of its own, which takes work as a microVM does", () => {
	expect(sandboxLabel({ engine: "windows" })).toBe(
		"Each agent in its own Windows session, with its own desktop and network",
	);
	expect(parseSandboxReport(headers({ [CONNECTOR_SANDBOX_HEADER]: "windows" }))).toEqual({
		engine: "windows",
	});
	expect(runsAgentsApart({ engine: "windows" })).toBe(true);
	expect(runsAgentsApart({ engine: "nvx", hypervisor: "mshv" })).toBe(true);
	expect(runsAgentsApart({ engine: "none", reason: "It is a Mac." })).toBe(false);
	expect(runsAgentsApart(undefined)).toBe(false);
});

test("a Linux pool machine runs each agent in an MXC sandbox of its own, which takes work as a microVM does", () => {
	expect(sandboxLabel({ engine: "mxc" })).toBe(
		"Each agent in its own MXC sandbox, with its own folders and network",
	);
	expect(parseSandboxReport(headers({ [CONNECTOR_SANDBOX_HEADER]: "mxc" }))).toEqual({
		engine: "mxc",
	});
	expect(runsAgentsApart({ engine: "mxc" })).toBe(true);
});

test("a machine that says it runs each agent in a virtual machine of its own is shown so, but takes no work yet", () => {
	expect(sandboxLabel({ engine: "vm" })).toBe(
		"Each agent in its own virtual machine, with its own disk, memory and network",
	);
	expect(parseSandboxReport(headers({ [CONNECTOR_SANDBOX_HEADER]: "vm" }))).toEqual({
		engine: "vm",
	});
	expect(runsAgentsApart({ engine: "vm" })).toBe(false);
	// A name like it is no engine.
	expect(parseSandboxReport(headers({ [CONNECTOR_SANDBOX_HEADER]: "VM" }))).toBeUndefined();
	expect(parseSandboxReport(headers({ [CONNECTOR_SANDBOX_HEADER]: "vmm" }))).toBeUndefined();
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

test("what a connector still holds round-trips with its resources, and anything else reads as nothing held", () => {
	let report = {
		host: { processors: 16, memoryMib: 64_000, multiVcpu: true },
		applied: {
			cpus: 8,
			memoryMib: 16_384,
			capped: true,
			agentProcessors: 8,
			agentMemoryMib: 16_384,
			held: { builds: 1, planners: 2, memoryMib: 12_288 },
		},
	};
	let sent = resourcesHeaders(report);
	expect(sent[CONNECTOR_HELD_HEADER]).toBe("1,2,12288");
	expect(parseResourcesReport(headers(sent))).toEqual(report);
	// Nothing held sends nothing.
	let none = {
		...report,
		applied: { ...report.applied, held: { builds: 0, planners: 0, memoryMib: 0 } },
	};
	expect(resourcesHeaders(none)).not.toHaveProperty(CONNECTOR_HELD_HEADER);
	for (let value of ["0,0,0", "1", "1,2,3,4", "-1,0,0", "a,1,0", "1,1,123456789"]) {
		let read = parseResourcesReport(headers({ ...sent, [CONNECTOR_HELD_HEADER]: value }));
		expect({ value, held: read?.applied?.held }).toEqual({ value, held: undefined });
	}
});

test("a connector that holds a runner's launches under one budget says so with its resources, and only as `1`", () => {
	let report = {
		host: { processors: 8, memoryMib: 32_086, multiVcpu: true },
		applied: {
			cpus: 8,
			memoryMib: 28_672,
			capped: true,
			agentProcessors: 8,
			agentMemoryMib: 16_384,
			sharedBudget: true as const,
		},
	};
	let sent = resourcesHeaders(report);
	expect(sent[CONNECTOR_SHARED_BUDGET_HEADER]).toBe("1");
	expect(parseResourcesReport(headers(sent))).toEqual(report);
	let { sharedBudget: _, ...applied } = report.applied;
	expect(resourcesHeaders({ ...report, applied })).not.toHaveProperty(
		CONNECTOR_SHARED_BUDGET_HEADER,
	);
	for (let value of ["0", "true", "yes", ""]) {
		let read = parseResourcesReport(headers({ ...sent, [CONNECTOR_SHARED_BUDGET_HEADER]: value }));
		expect({ value, shared: read?.applied?.sharedBudget }).toEqual({ value, shared: undefined });
	}
	// Without limits it says nothing of how they are held.
	let { applied: _applied, ...host } = report;
	expect(
		parseResourcesReport(
			headers({ ...resourcesHeaders(host), [CONNECTOR_SHARED_BUDGET_HEADER]: "1" }),
		),
	).toEqual(host);
	// Nor with limits it says it doesn't hold: an uncapped machine shares no budget.
	let uncapped = { ...report, applied: { ...applied, capped: false } };
	expect(
		parseResourcesReport(
			headers({ ...resourcesHeaders(uncapped), [CONNECTOR_SHARED_BUDGET_HEADER]: "1" }),
		),
	).toEqual(uncapped);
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
	// Sizes are kept where they are one; a value that isn't is Auto, and a size left all Auto goes.
	expect(
		parseResourceLimits({
			cpus: 4,
			planner: { processors: 4, memoryMib: 8192 },
			build: { memoryMib: 4096 },
		}),
	).toEqual({ cpus: 4, planner: { processors: 4, memoryMib: 8192 }, build: { memoryMib: 4096 } });
	expect(
		parseResourceLimits({
			planner: { processors: 3, memoryMib: 1.5 },
			build: [2],
			other: { processors: 2 },
		}),
	).toEqual({});
	expect(parseResourceLimits({ planner: { processors: "2", memoryMib: 2048 } })).toEqual({
		planner: { memoryMib: 2048 },
	});
});

test("an agent sized Auto gets what the limits give every agent, as before sizes", () => {
	for (
		let limits of [
			{ cpus: 12, memoryMib: 15_360 },
			{ cpus: 7, memoryMib: 65_536 },
			{ cpus: 3, memoryMib: 3072 },
			{ cpus: 1, memoryMib: 2048 },
		]
	) {
		for (let multiVcpu of [true, false]) {
			expect(agentSize(limits, multiVcpu, {})).toEqual(agentSize(limits, multiVcpu));
		}
	}
	expect(agentSize({ cpus: 12, memoryMib: 65_536 }, true, { processors: 2 })).toEqual({
		processors: 2,
		memoryMib: 16_384,
	});
	expect(agentSize({ cpus: 3, memoryMib: 65_536 }, true, { memoryMib: 32_768 })).toEqual({
		processors: 2,
		memoryMib: 32_768,
	});
});

test("a chosen size is held to the limits in force, never refused", () => {
	let limits = { cpus: 4, memoryMib: 8192 };
	// Within the limits, as chosen: memory past the 16 GiB Auto gives, up to 64 GiB.
	expect(agentSize({ cpus: 16, memoryMib: 131_072 }, true, { processors: 8, memoryMib: 49_152 }))
		.toEqual({ processors: 8, memoryMib: 49_152 });
	expect(agentSize(limits, true, { processors: 2, memoryMib: 2048 })).toEqual({
		processors: 2,
		memoryMib: 2048,
	});
	// Above them, held to the most of 1, 2, 4 and 8 within the CPU limit, and 1 GiB under the memory
	// limit, the host's cost of the microVM.
	expect(agentSize(limits, true, { processors: 8, memoryMib: 16_384 })).toEqual({
		processors: 4,
		memoryMib: 7168,
	});
	expect(agentSize({ cpus: 3, memoryMib: 2048 }, true, { processors: 4, memoryMib: 4096 }))
		.toEqual({ processors: 2, memoryMib: 1024 });
	// Never more than 64 GiB, never less than 1 GiB, and memory in whole GiB.
	expect(agentSize({ cpus: 8, memoryMib: 262_144 }, true, { memoryMib: 131_072 }).memoryMib)
		.toBe(65_536);
	expect(agentSize(limits, true, { memoryMib: 512 }).memoryMib).toBe(1024);
	expect(agentSize(limits, true, { memoryMib: 3000 }).memoryMib).toBe(2048);
	// An NVX that boots one vCPU boots one whatever was chosen.
	expect(agentSize(limits, false, { processors: 4 }).processors).toBe(1);
	// Every size fits in its limit beside the microVM's cost, chosen or Auto.
	for (let cpus of [1, 2, 3, 5, 8, 12]) {
		for (let gib of [2, 3, 5, 17, 70]) {
			for (let processors of [undefined, 1, 2, 4, 8]) {
				for (let memory of [undefined, 1, 4, 16, 64]) {
					let size = agentSize({ cpus, memoryMib: gib * 1024 }, true, {
						...processors ? { processors } : {},
						...memory ? { memoryMib: memory * 1024 } : {},
					});
					expect(size.processors).toBeLessThanOrEqual(cpus);
					expect(size.memoryMib).toBeGreaterThanOrEqual(1024);
					expect(size.memoryMib + 1024).toBeLessThanOrEqual(gib * 1024);
				}
			}
		}
	}
});

test("named sizes fit the limits that leave each room beside the microVM's cost", () => {
	expect(AGENT_SIZES.map(size => [size.name, size.processors, size.memoryMib / 1024])).toEqual([
		["Small", 1, 2],
		["Medium", 2, 4],
		["Large", 4, 8],
		["X-Large", 8, 16],
		["2X-Large", 8, 32],
	]);
	expect(namedSize({ processors: 4, memoryMib: 8192 })?.name).toBe("Large");
	expect(namedSize({ processors: 4, memoryMib: 4096 })).toBeUndefined();
	expect(namedSize({ processors: 4 })).toBeUndefined();
	expect(namedSize(undefined)).toBeUndefined();
	// A size fits by its memory beside its microVM's cost; its vCPUs are held to what there is.
	let large = { processors: 4, memoryMib: 8192 };
	expect(agentSizeFits(large, { memoryMib: 9216 })).toBe(true);
	expect(agentSizeFits(large, { memoryMib: 8192 })).toBe(false);
	expect(agentSize({ cpus: 3, memoryMib: 9216 }, true, large)).toEqual({
		processors: 2,
		memoryMib: 8192,
	});
	expect(agentSize({ cpus: 8, memoryMib: 9216 }, false, large)).toEqual({
		processors: 1,
		memoryMib: 8192,
	});
});

test("only named sizes whose memory the host could ever give are saved, whatever the limits beside them", () => {
	let big = { processors: 12, memoryMib: 31_890, multiVcpu: true };
	expect(limitsFit({ planner: { processors: 8, memoryMib: 16_384 } }, big)).toBe(true);
	// Above the limits saved with them is kept, and held to those limits as agents start.
	expect(limitsFit({ cpus: 2, memoryMib: 4096, build: { processors: 8, memoryMib: 16_384 } }, big))
		.toBe(true);
	// 2X-Large needs 33 GiB of a host whose memory is 31 whole GiB.
	expect(limitsFit({ planner: { processors: 8, memoryMib: 32_768 } }, big)).toBe(false);
	expect(
		limitsFit({ planner: { processors: 8, memoryMib: 32_768 } }, { ...big, memoryMib: 34_000 }),
	)
		.toBe(true);
	expect(limitsFit({ build: { processors: 8 } }, big)).toBe(false);
	expect(limitsFit({ build: { memoryMib: 16_384 } }, big)).toBe(false);
	expect(limitsFit({ build: { processors: 4, memoryMib: 4096 } }, big)).toBe(false);
	// More vCPUs than the host has, or than its NVX boots, are kept and held to what there is.
	expect(limitsFit({ build: { processors: 8, memoryMib: 16_384 } }, { ...big, processors: 6 }))
		.toBe(true);
	expect(limitsFit({ build: { processors: 4, memoryMib: 8192 } }, host)).toBe(true);
	// A size is saved beside limits as they are checked.
	expect(limitsFit({ cpus: 13, planner: { processors: 1, memoryMib: 2048 } }, host)).toBe(false);
});

test("what a connector sizes apart travels beside its limits, which read as before", () => {
	let report = {
		host: { processors: 16, memoryMib: 64_000, multiVcpu: true },
		applied: {
			cpus: 8,
			memoryMib: 16_384,
			capped: true,
			agentProcessors: 8,
			agentMemoryMib: 15_360,
			sizes: {
				planner: { processors: 4 as const, memoryMib: 8192 },
				build: { processors: 8 as const, memoryMib: 15_360 },
			},
		},
	};
	let sent = resourcesHeaders(report);
	// The limits' header is what a server from before reads, unchanged.
	expect(sent[CONNECTOR_RESOURCES_HEADER]).toBe("8,16384,1,8,15360");
	expect(sent[CONNECTOR_AGENT_SIZES_HEADER]).toBe("4,8192,8,15360");
	expect(parseResourcesReport(headers(sent))).toEqual(report);
	// A connector from before sizes sends none: its agents are all sized from the limits.
	let { [CONNECTOR_AGENT_SIZES_HEADER]: _, ...older } = sent;
	expect(parseResourcesReport(headers(older))?.applied?.sizes).toBeUndefined();
	expect(parseResourcesReport(headers(older))?.applied?.cpus).toBe(8);
	// Sizes that aren't well formed are read as none, and the limits still count.
	for (let value of ["4,8192,8", "3,8192,8,15360", "4,0,8,15360", "4,8192,8,15360,1", "x"]) {
		let applied = parseResourcesReport(headers({ ...sent, [CONNECTOR_AGENT_SIZES_HEADER]: value }))
			?.applied;
		expect(applied?.sizes).toBeUndefined();
		expect(applied?.memoryMib).toBe(16_384);
	}
	// Sizes without limits applied are none.
	let { [CONNECTOR_RESOURCES_HEADER]: __, ...unlimited } = sent;
	expect(parseResourcesReport(headers(unlimited))).toEqual({ host: report.host });
});

test("Auto runs as many builds at once as both limits hold side by side, from 1 to 16", () => {
	let build = { processors: 8 as const, memoryMib: 16_384 };
	expect(buildsAtOnce({ cpus: 80, memoryMib: 609 * 1024 }, build)).toBe(10);
	expect(buildsAtOnce({ cpus: 16, memoryMib: 58 * 1024 }, build)).toBe(2);
	// Memory is what runs out first: three builds of 16 GiB each need 3 GiB more beside them.
	expect(buildsAtOnce({ cpus: 64, memoryMib: 50 * 1024 }, build)).toBe(2);
	// A small machine still runs one, which its pool lets in when there is room.
	expect(buildsAtOnce({ cpus: 2, memoryMib: 13 * 1024 }, { processors: 2, memoryMib: 12_288 }))
		.toBe(1);
	expect(buildsAtOnce({ cpus: 1, memoryMib: 2048 }, { processors: 8, memoryMib: 16_384 })).toBe(1);
	expect(buildsAtOnce({ cpus: 512, memoryMib: 4096 * 1024 }, { processors: 1, memoryMib: 1024 }))
		.toBe(BUILDS_MAX);
	// What its owner saved is held to 1 to 16, whatever the limits leave room for.
	expect(buildsAtOnce({ cpus: 2, memoryMib: 4096 }, build, 6)).toBe(6);
	expect(buildsAtOnce({ cpus: 80, memoryMib: 609 * 1024 }, build, 1)).toBe(1);
	expect(buildsAtOnce({ cpus: 80, memoryMib: 609 * 1024 }, build, 40)).toBe(BUILDS_MAX);
	expect(buildsAtOnce({ cpus: 80, memoryMib: 609 * 1024 }, build, 0)).toBe(1);
	// Anything that isn't a number is Auto, never a count that isn't one.
	for (let saved of [Number.NaN, Infinity, -Infinity]) {
		expect(buildsAtOnce({ cpus: 80, memoryMib: 609 * 1024 }, build, saved)).toBe(10);
	}
});

test("builds at once may be saved from 1 to 16, and are read defensively from Chopin's answer", () => {
	let host = { processors: 8, memoryMib: 32_768 };
	expect(limitsFit({ builds: 1 }, host)).toBe(true);
	expect(limitsFit({ builds: BUILDS_MAX }, host)).toBe(true);
	for (let builds of [0, BUILDS_MAX + 1, 1.5, -2]) expect(limitsFit({ builds }, host)).toBe(false);
	expect(parseResourceLimits({ builds: 4, cpus: 2 })).toEqual({ builds: 4, cpus: 2 });
	for (let builds of [0, 17, 2.5, "4", null]) {
		expect(parseResourceLimits({ builds, cpus: 2 })).toEqual({ cpus: 2 });
	}
});

test("how many builds a connector runs at once travels beside its limits, and none means one", () => {
	let report = {
		host: { processors: 80, memoryMib: 629 * 1024, multiVcpu: true },
		applied: {
			cpus: 80,
			memoryMib: 609 * 1024,
			capped: true,
			agentProcessors: 8,
			agentMemoryMib: 16_384,
			builds: 10,
		},
	};
	let sent = resourcesHeaders(report);
	expect(sent[CONNECTOR_BUILDS_HEADER]).toBe("10");
	expect(sent[CONNECTOR_RESOURCES_HEADER]).toBe("80,623616,1,8,16384");
	expect(parseResourcesReport(headers(sent))).toEqual(report);
	// A connector from before builds at once sends none.
	let { [CONNECTOR_BUILDS_HEADER]: _, ...older } = sent;
	expect(parseResourcesReport(headers(older))?.applied?.builds).toBeUndefined();
	for (let value of ["0", "17", "x", "2,3", "-1"]) {
		expect(
			parseResourcesReport(headers({ ...sent, [CONNECTOR_BUILDS_HEADER]: value }))?.applied?.builds,
		).toBeUndefined();
	}
	// Builds at once without limits applied are none.
	let { [CONNECTOR_RESOURCES_HEADER]: __, ...unlimited } = sent;
	expect(parseResourcesReport(headers(unlimited))).toEqual({ host: report.host });
});
