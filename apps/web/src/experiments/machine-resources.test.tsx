import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { gibWords, limitsToSave, MachineResources } from "./machine-resources";

import type { UncappedReason } from "@chopin/protocol/connector";
import type { Machine, MachineResources as Resources, TeammateMachine } from "../machine-summary";

let host = { processors: 12, memoryMib: 31_890, multiVcpu: false };

function own(resources: Resources | null, platform = { os: "linux", arch: "x64" }): Machine {
	return {
		id: "m1",
		label: "build-box",
		autoRun: false,
		createdAt: 0,
		lastSeenAt: 0,
		connected: true,
		reauthorize: false,
		version: "0.1.3",
		hostname: "build-box",
		platform,
		agent: null,
		sandbox: { engine: "nvx", hypervisor: "kvm" },
		service: true,
		planner: false,
		favorite: false,
		shared: true,
		resources,
	};
}

function teammates(resources: Resources | null): TeammateMachine {
	return {
		id: "m2",
		label: "rack",
		teammate: true,
		owner: { login: "rival", avatarUrl: "" },
		repositories: ["octo-org/score"],
		connected: true,
		createdAt: 0,
		lastSeenAt: 0,
		version: "0.1.3",
		service: true,
		favorite: false,
		resources,
	};
}

/** What the section says, as a reader hears it: its text, with its markup taken out. */
function words(machine: Machine | TeammateMachine, owner?: string) {
	return renderToStaticMarkup(<MachineResources machine={machine} owner={owner} />)
		.replace(/<[^>]+>/g, " ")
		.replaceAll("&#x27;", "'")
		.replace(/\s+/g, " ")
		.trim();
}

function markup(machine: Machine | TeammateMachine, owner?: string) {
	return renderToStaticMarkup(<MachineResources machine={machine} owner={owner} />);
}

/** Each button's label and whether it is disabled, in order. */
function buttons(html: string) {
	return [...html.matchAll(/<button([^>]*)>([^<]*)<\/button>/g)].map(([, attributes, label]) => [
		label,
		/\sdisabled=""/.test(attributes!),
	]);
}

test("an owner's machine starts at every processor and its memory less what the machine keeps, with the size each agent gets", () => {
	let machine = own({
		host,
		saved: {},
		applied: {
			cpus: 12,
			memoryMib: 27_648,
			capped: true,
			agentProcessors: 1,
			agentMemoryMib: 16_384,
		},
	});
	let said = words(machine);
	expect(said).toContain("Resources");
	expect(said).toContain("CPU limit 12 CPUs");
	expect(said).toContain("This machine has 12 logical processors");
	// 31.1 GiB less the 3.5 GiB it keeps for itself, in whole GiB.
	expect(said).toContain("Memory limit 27 GiB");
	expect(said).toContain("This machine has 31.1 GiB of memory");
	// At most 16 GiB, whatever the limit.
	expect(said).toContain("Each agent can use up to 1 vCPU and 16 GiB.");
	expect(said).toContain("Applies to agents started from now on.");
	// What its connector applies is what the sliders show, so nothing more is said of it.
	expect(said).not.toContain("picks up the change");
	expect(said).not.toContain("together");
	let html = markup(machine);
	// Two sliders the owner can move: 1 to 12 CPUs, and 2 to 31 GiB in whole GiB.
	let sliders = [...html.matchAll(/<input[^>]*type="range"[^>]*>/g)].map(([input]) => input);
	expect(sliders).toHaveLength(2);
	expect(sliders[0]).toContain('min="1"');
	expect(sliders[0]).toContain('max="12"');
	expect(sliders[0]).toContain('aria-valuetext="12 CPUs"');
	expect(sliders[1]).toContain('min="2"');
	expect(sliders[1]).toContain('max="31"');
	expect(sliders[1]).toContain('aria-valuetext="27 GiB"');
	for (let slider of sliders) expect(slider).not.toContain("disabled");
	// Nothing saved and nothing moved: neither button has anything to do.
	expect(buttons(html)).toEqual([["Reset to defaults", true], ["Save", true]]);
});

test("saved limits are shown with what each agent gets under them, and can be reset", () => {
	let machine = own({
		host: { processors: 16, memoryMib: 65_536, multiVcpu: true },
		saved: { cpus: 6, memoryMib: 32_768 },
		applied: {
			cpus: 6,
			memoryMib: 32_768,
			capped: true,
			agentProcessors: 4,
			agentMemoryMib: 16_384,
		},
	});
	let said = words(machine);
	expect(said).toContain("CPU limit 6 CPUs");
	expect(said).toContain("Memory limit 32 GiB");
	// The most of 1, 2, 4 and 8 the CPU limit allows, and at most 16 GiB.
	expect(said).toContain("Each agent can use up to 4 vCPUs and 16 GiB.");
	expect(buttons(markup(machine))).toEqual([["Reset to defaults", false], ["Save", true]]);
});

test("limits its connector hasn't taken up yet are told apart from the ones it applies", () => {
	let said = words(own({
		host,
		saved: { cpus: 4, memoryMib: 8192 },
		applied: {
			cpus: 12,
			memoryMib: 15_360,
			capped: true,
			agentProcessors: 1,
			agentMemoryMib: 14_336,
		},
	}));
	expect(said).toContain("CPU limit 4 CPUs");
	// The memory limit less the 1 GiB the host spends running the agent's microVM.
	expect(said).toContain("Each agent can use up to 1 vCPU and 7 GiB.");
	expect(said).toContain(
		"Agents start with 12 CPUs and 15 GiB until chopin on this machine picks up the change.",
	);
});

test("a machine that can't hold its agents to the limits together says why, and offers the fix only where it helps", () => {
	let uncapped = (uncapped?: UncappedReason) => ({
		host,
		saved: {},
		applied: {
			cpus: 12,
			memoryMib: 27_648,
			capped: false,
			agentProcessors: 1,
			agentMemoryMib: 16_384,
			...uncapped ? { uncapped } : {},
		},
	});
	let held = "Each agent is sized, but agents aren't held to these limits together:";
	// A terminal's `chopin connect`: running chopin as its service holds them.
	let terminal = words(own(uncapped("not-service")));
	expect(terminal).toContain(`${held} chopin doesn't run as its background service.`);
	expect(terminal).toContain(
		"To hold them to these limits, run chopin as its background service: chopin service install",
	);
	// A service an older chopin installed, whose unit delegates it no cgroup: installing it again.
	let older = words(own(uncapped("old-service")));
	expect(older).toContain(
		`${held} chopin's service was installed by an older chopin, without Delegate=yes.`,
	);
	expect(older).toContain(
		"To hold them to these limits, install its service again: chopin service install",
	);
	// Reasons no command of the owner's fixes are said, with nothing to run.
	for (
		let [reason, why] of [
			["no-cpu-controller", "systemd gives chopin's service no CPU controller"],
			[
				"windows-memory-unverified",
				"on Windows chopin holds them to the CPU limit together, but not yet to the memory limit",
			],
		] as const
	) {
		let said = words(own(uncapped(reason)));
		expect(said).toContain(`${held} ${why}.`);
		expect(said).not.toContain("chopin service install");
	}
	// A connector that doesn't say why, and a teammate, who can't run anything on it.
	let silent = words(own(uncapped()));
	expect(silent).toContain("Each agent is sized, but agents aren't held to these limits together.");
	expect(silent).not.toContain("chopin service install");
	expect(words(teammates(uncapped("not-service")), "rival")).not.toContain(
		"chopin service install",
	);
});

test("a teammate reads a shared machine's limits but can't move them", () => {
	let machine = teammates({
		host,
		saved: { cpus: 4 },
		applied: {
			cpus: 4,
			memoryMib: 27_648,
			capped: true,
			agentProcessors: 1,
			agentMemoryMib: 16_384,
		},
	});
	let html = markup(machine, "rival");
	expect(buttons(html)).toEqual([]);
	let sliders = [...html.matchAll(/<input[^>]*type="range"[^>]*>/g)].map(([input]) => input);
	expect(sliders).toHaveLength(2);
	for (let slider of sliders) expect(slider).toContain("disabled");
	expect(words(machine, "rival")).toContain("Only rival can change these.");
});

test("a machine whose connector doesn't say how big it is asks for chopin to be updated", () => {
	let said = words(own(null));
	expect(said).toContain(
		"Update chopin on this machine to set the CPUs and memory its agents can use: chopin update",
	);
	expect(markup(own(null))).not.toContain('type="range"');
	expect(words(teammates(null), "rival")).toContain(
		"rival needs to update chopin on it to set its resources.",
	);
});

test("a limit left at its default isn't saved, so it follows the host", () => {
	let resources = { host, saved: {}, applied: null };
	expect(limitsToSave({ cpus: 12, memoryMib: 27_648 }, resources)).toEqual({});
	expect(limitsToSave({ cpus: 4, memoryMib: 27_648 }, resources)).toEqual({ cpus: 4 });
	expect(limitsToSave({ cpus: 12, memoryMib: 4096 }, resources)).toEqual({ memoryMib: 4096 });
});

test("memory is said in GiB, to a tenth where it isn't whole", () => {
	expect(gibWords(16_384)).toBe("16 GiB");
	expect(gibWords(31_890)).toBe("31.1 GiB");
	expect(gibWords(1024)).toBe("1 GiB");
});
