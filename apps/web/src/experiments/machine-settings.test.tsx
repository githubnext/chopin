import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
	buildsShown,
	buildsWords,
	gibWords,
	limitsToSave,
	MachineSettings,
	sizeNote,
} from "./machine-settings";
import { AGENT_SIZES } from "@chopin/protocol/connector";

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
	return renderToStaticMarkup(<MachineSettings machine={machine} owner={owner} />)
		.replace(/<[^>]+>/g, " ")
		.replaceAll("&#x27;", "'")
		.replace(/\s+/g, " ")
		.trim();
}

function markup(machine: Machine | TeammateMachine, owner?: string) {
	return renderToStaticMarkup(<MachineSettings machine={machine} owner={owner} />);
}

/**
 * Each size card's words, in order, per row (Each Planner, Each build), with whether its radio is
 * chosen and whether it is disabled.
 */
function sizes(html: string) {
	let groups = html.split('role="radiogroup"').slice(1);
	return groups.map(group =>
		[...group.matchAll(/<label class="machine-size"[^>]*>(.*?)<\/label>/g)].map(([, card]) => {
			let input = /<input[^>]*>/.exec(card!)![0];
			return [
				card!.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(),
				/\schecked=""/.test(input),
				/\sdisabled=""/.test(input),
			];
		})
	);
}

/** Each button's label and whether it is disabled, in order. */
function buttons(html: string) {
	return [...html.matchAll(/<button([^>]*)>([^<]*)<\/button>/g)].map(([, attributes, label]) => [
		label,
		/\sdisabled=""/.test(attributes!),
	]);
}

/** The name's field: the one input of at most 64 characters. */
function nameField(html: string) {
	return /<input[^>]*maxLength="64"[^>]*>/.exec(html)?.[0] ?? "";
}

test("the machine's name leads its settings: its owner changes it, a teammate reads it", () => {
	let mine = own({ host, saved: {}, applied: null });
	let field = nameField(markup(mine));
	expect(field).toContain('value="build-box"');
	expect(field).not.toContain("disabled");
	// Its name first, then its limits.
	expect(words(mine)).toContain("Settings Name Shown in Chopin and in chopin status");
	expect(words(mine)).toContain("up to 64 characters. The machine keeps its hostname. CPU limit");
	let theirs = teammates({ host, saved: {}, applied: null });
	expect(nameField(markup(theirs, "rival"))).toContain('value="rack"');
	expect(nameField(markup(theirs, "rival"))).toContain("disabled");
	expect(words(theirs, "rival")).not.toContain("64 characters");
	expect(words(theirs, "rival")).toContain("Only rival can change these.");
});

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
	expect(said).toContain("Settings Name");
	expect(said).toContain("CPU limit 12 CPUs");
	expect(said).toContain("This machine has 12 logical processors");
	// 31.1 GiB less the 3.5 GiB it keeps for itself, in whole GiB.
	expect(said).toContain("Memory limit 27 GiB");
	expect(said).toContain("This machine has 31.1 GiB of memory");
	expect(said).toContain("Applies to agents started from now on.");
	// What its connector applies is what the sliders show, so nothing more is said of it.
	expect(said).not.toContain("picks up the change");
	expect(said).not.toContain("together");
	let html = markup(machine);
	// Sliders the owner can move: 1 to 12 CPUs, 2 to 31 GiB in whole GiB, and builds at once.
	let sliders = [...html.matchAll(/<input[^>]*type="range"[^>]*>/g)].map(([input]) => input);
	expect(sliders).toHaveLength(3);
	expect(sliders[0]).toContain('min="1"');
	expect(sliders[0]).toContain('max="12"');
	expect(sliders[0]).toContain('aria-valuetext="12 CPUs"');
	expect(sliders[1]).toContain('min="2"');
	expect(sliders[1]).toContain('max="31"');
	expect(sliders[1]).toContain('aria-valuetext="27 GiB"');
	for (let slider of sliders) expect(slider).not.toContain("disabled");
	// Each Planner and each build is Auto, at most 16 GiB whatever the limit, and one vCPU while the
	// machine's NVX boots one: a named size more vCPUs than that is chosen all the same, and says
	// it runs with one; one whose memory the limit can't hold beside its microVM's GiB can't be.
	let cards = [
		["Auto 1 vCPU and 16 GiB", true, false],
		["Small 1 vCPU and 2 GiB", false, false],
		[
			"Medium 2 vCPUs and 4 GiB Runs with 1 vCPU until chopin on this machine can give more",
			false,
			false,
		],
		[
			"Large 4 vCPUs and 8 GiB Runs with 1 vCPU until chopin on this machine can give more",
			false,
			false,
		],
		[
			"X-Large 8 vCPUs and 16 GiB Runs with 1 vCPU until chopin on this machine can give more",
			false,
			false,
		],
		["2X-Large 8 vCPUs and 32 GiB Needs a memory limit of 33 GiB", false, true],
	];
	expect(sizes(html)).toEqual([cards, cards]);
	expect(said).toContain("Each Planner Auto");
	expect(said).toContain("Each build Auto");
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
	expect(said).toContain("Auto 4 vCPUs and 16 GiB");
	// X-Large's 8 vCPUs are held to the 4 the limit gives.
	expect(said).toContain("X-Large 8 vCPUs and 16 GiB Runs with 4 vCPUs under this CPU limit");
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
	expect(said).toContain("Auto 1 vCPU and 7 GiB");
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
	expect(sliders).toHaveLength(3);
	for (let slider of sliders) expect(slider).toContain("disabled");
	// The sizes read as chosen, and none can be chosen.
	for (let row of sizes(html)) {
		expect(row.filter(([, chosen]) => chosen).map(([card]) => card)).toEqual([
			"Auto 1 vCPU and 16 GiB",
		]);
		expect(row.every(([, , disabled]) => disabled)).toBe(true);
	}
	expect(words(machine, "rival")).toContain("Only rival can change these.");
});

test("a machine whose connector doesn't say how big it is asks for chopin to be updated", () => {
	let said = words(own(null));
	expect(said).toContain(
		"Update chopin on this machine to set the CPUs and memory its agents can use: chopin update",
	);
	expect(markup(own(null))).not.toContain('type="range"');
	// Its name can still be changed: Save is the one button, and nothing has changed yet.
	expect(nameField(markup(own(null)))).toContain('value="build-box"');
	expect(buttons(markup(own(null)))).toEqual([["Save", true]]);
	expect(words(teammates(null), "rival")).toContain(
		"rival needs to update chopin on it to set its resources.",
	);
});

test("a limit left at its default isn't saved, so it follows the host, and a size left Auto isn't either", () => {
	let resources = { host, saved: {}, applied: null };
	expect(limitsToSave({ cpus: 12, memoryMib: 27_648 }, resources)).toEqual({});
	expect(limitsToSave({ cpus: 4, memoryMib: 27_648 }, resources)).toEqual({ cpus: 4 });
	expect(limitsToSave({ cpus: 12, memoryMib: 4096 }, resources)).toEqual({ memoryMib: 4096 });
	expect(
		limitsToSave(
			{ cpus: 12, memoryMib: 27_648, build: { processors: 2, memoryMib: 4096 } },
			resources,
		),
	).toEqual({ build: { processors: 2, memoryMib: 4096 } });
});

let sizedHost = { processors: 16, memoryMib: 65_536, multiVcpu: true };
let sizedApplied = (planner: [number, number], build: [number, number], limits = [16, 59_392]) => ({
	cpus: limits[0]!,
	memoryMib: limits[1]!,
	capped: true,
	agentProcessors: 8,
	agentMemoryMib: 16_384,
	sizes: {
		planner: { processors: planner[0] as 1, memoryMib: planner[1] },
		build: { processors: build[0] as 1, memoryMib: build[1] },
	},
});

test("each Planner and each build shows the size saved for it, chosen among the named sizes", () => {
	let machine = own({
		host: sizedHost,
		saved: { planner: { processors: 2, memoryMib: 4096 } },
		applied: sizedApplied([2, 4096], [8, 16_384]),
	});
	let html = markup(machine);
	let [planner, build] = sizes(html);
	expect(planner!.filter(([, chosen]) => chosen).map(([card]) => card)).toEqual([
		"Medium 2 vCPUs and 4 GiB",
	]);
	expect(build!.filter(([, chosen]) => chosen).map(([card]) => card)).toEqual([
		"Auto 8 vCPUs and 16 GiB",
	]);
	// What the connector applies is what is saved: nothing more to say, and nothing to save.
	let said = words(machine);
	expect(said).not.toContain("picks up the change");
	expect(said).not.toContain("doesn't fit");
	expect(buttons(html)).toEqual([["Reset to defaults", false], ["Save", true]]);
});

test("a saved size the limits leave no room for stays chosen, and says what each agent gets instead", () => {
	let machine = own({
		host: sizedHost,
		saved: {
			cpus: 2,
			memoryMib: 4096,
			planner: { processors: 4, memoryMib: 8192 },
			build: { processors: 1, memoryMib: 2048 },
		},
		applied: sizedApplied([2, 3072], [1, 2048], [2, 4096]),
	});
	let said = words(machine);
	expect(said).toContain("Large doesn't fit these limits, so each Planner gets 2 vCPUs and 3 GiB.");
	let [planner, build] = sizes(markup(machine));
	// Chosen, though it can't be chosen again under these limits.
	expect(planner!.find(([card]) => String(card).startsWith("Large"))).toEqual([
		"Large 4 vCPUs and 8 GiB Needs a memory limit of 9 GiB",
		true,
		true,
	]);
	// The build's Small fits, so nothing is said of it.
	expect(build!.filter(([, chosen]) => chosen).map(([card]) => card)).toEqual([
		"Small 1 vCPU and 2 GiB",
	]);
	expect(said).not.toContain("each build gets");
	// One whose vCPUs alone are held, where the machine's NVX boots one, says so too.
	let single = words(own({
		host: { ...sizedHost, multiVcpu: false },
		saved: { build: { processors: 4, memoryMib: 8192 } },
		applied: sizedApplied([1, 16_384], [1, 8192]),
	}));
	expect(single).toContain(
		"Each build gets 1 vCPU and 8 GiB until chopin on this machine can give more vCPUs.",
	);
});

test("sizes its connector hasn't taken up yet are told apart, and a connector from before sizes asks to be updated", () => {
	let pending = words(own({
		host: sizedHost,
		saved: { build: { processors: 1, memoryMib: 2048 } },
		applied: sizedApplied([8, 16_384], [8, 16_384]),
	}));
	expect(pending).toContain(
		"builds start with 8 vCPUs and 16 GiB until chopin on this machine picks up the change.",
	);
	// One from before sizes runs one build at a time too, which the same update fixes.
	let { sizes: _, ...older } = sizedApplied([8, 16_384], [8, 16_384]);
	expect(words(own({ host: sizedHost, saved: {}, applied: older }))).toContain(
		"Every agent gets the Auto size, and builds run one at a time, until chopin on this machine is updated: chopin update",
	);
	expect(words(teammates({ host: sizedHost, saved: {}, applied: older }), "rival")).toContain(
		"Every agent gets the Auto size, and builds run one at a time, until rival updates chopin on it.",
	);
	// One that sizes them but doesn't say how many builds it runs says only that.
	expect(words(own({ host: sizedHost, saved: {}, applied: { ...older, builds: 2 } }))).toContain(
		"Every agent gets the Auto size until chopin on this machine is updated: chopin update",
	);
});

test("a named size can't be chosen only where its memory doesn't fit beside its microVM's cost", () => {
	let [small, medium, large] = AGENT_SIZES;
	expect(sizeNote(small, { cpus: 1, memoryMib: 3072 }, false)).toBeUndefined();
	expect(sizeNote(small, { cpus: 1, memoryMib: 2048 }, false)).toEqual({
		unfit: true,
		words: "Needs a memory limit of 3 GiB",
	});
	expect(sizeNote(medium, { cpus: 1, memoryMib: 8192 }, true)).toEqual({
		unfit: false,
		words: "Runs with 1 vCPU under this CPU limit",
	});
	expect(sizeNote(large, { cpus: 8, memoryMib: 16_384 }, false)).toEqual({
		unfit: false,
		words: "Runs with 1 vCPU until chopin on this machine can give more",
	});
	expect(sizeNote(large, { cpus: 8, memoryMib: 16_384 }, true)).toBeUndefined();
});

test("memory is said in GiB, to a tenth where it isn't whole", () => {
	expect(gibWords(16_384)).toBe("16 GiB");
	expect(gibWords(31_890)).toBe("31.1 GiB");
	expect(gibWords(1024)).toBe("1 GiB");
});

/** The Builds at once block's words, as a reader hears them, up to the note that follows it. */
function buildsBlock(machine: Machine | TeammateMachine, owner?: string) {
	let said = markup(machine, owner)
		.replace(/<script\b[^>]*>.*?<\/script>/gs, " ")
		.replace(/<[^>]+>/g, " ")
		.replace(/\s+/g, " ");
	let start = said.indexOf("Builds at once");
	return start < 0 ? "" : said.slice(start, said.indexOf("Applies to agents started", start));
}

/** The Builds at once slider and its Auto checkbox, as drawn. */
function buildsControls(html: string) {
	let sliders = [...html.matchAll(/<input[^>]*type="range"[^>]*>/g)].map(([input]) => input);
	let auto = /<input[^>]*type="checkbox"[^>]*>/.exec(html)?.[0] ?? "";
	return { slider: sliders[2] ?? "", auto };
}

test("builds at once follow the limits and each build's size on Auto, and the owner can set 1 to 16", () => {
	let machine = own({
		host: { processors: 80, memoryMib: 644_096, multiVcpu: true },
		saved: {},
		applied: {
			cpus: 80,
			memoryMib: 623_616,
			capped: true,
			agentProcessors: 8,
			agentMemoryMib: 16_384,
			sizes: {
				planner: { processors: 8, memoryMib: 16_384 },
				build: { processors: 8, memoryMib: 16_384 },
			},
			builds: 10,
		},
	});
	// Builds of 8 vCPUs and 16 GiB: 80 CPUs hold 10 side by side, before memory runs out.
	expect(buildsBlock(machine)).toBe(
		"Builds at once 10 builds Auto, as many as these limits hold More builds wait, and each starts as one finishes. ",
	);
	let { slider, auto } = buildsControls(markup(machine));
	expect(slider).toContain('min="1"');
	expect(slider).toContain('max="16"');
	expect(slider).toContain('aria-valuetext="10 builds"');
	expect(slider).not.toContain("disabled");
	expect(auto).toContain('checked=""');
	expect(auto).not.toContain("disabled");
});

test("a saved number of builds is shown in place of Auto, and a teammate reads it", () => {
	let resources = (saved: { builds?: number; cpus?: number }) => ({
		host: { processors: 16, memoryMib: 65_536, multiVcpu: true },
		saved,
		applied: sizedApplied([8, 16_384], [8, 16_384]),
	});
	let mine = own(resources({ builds: 1 }));
	expect(buildsBlock(mine)).toContain("Builds at once 1 build");
	let { slider, auto } = buildsControls(markup(mine));
	expect(slider).toContain('aria-valuetext="1 build"');
	expect(auto).not.toContain('checked=""');
	let theirs = teammates(resources({ builds: 6 }));
	let html = markup(theirs, "rival");
	expect(buildsBlock(theirs, "rival")).toContain("Builds at once 6 builds");
	expect(buildsControls(html).slider).toContain("disabled");
	expect(buildsControls(html).auto).toContain("disabled");
});

test("Auto runs as many builds as fit both limits side by side, at the size each build gets", () => {
	let multiVcpu = true;
	// 16 CPUs hold two builds of 8 vCPUs, though 58 GiB would hold three of 16 GiB.
	expect(buildsShown({ cpus: 16, memoryMib: 59_392 }, multiVcpu)).toBe(2);
	// Small builds of 1 vCPU and 2 GiB: memory holds 19 of them beside their 1 GiB each; 16 at most.
	expect(
		buildsShown(
			{ cpus: 16, memoryMib: 59_392, build: { processors: 1, memoryMib: 2048 } },
			multiVcpu,
		),
	)
		.toBe(16);
	// Where NVX boots one vCPU, every build has one, so memory decides: 27 GiB holds one of 16 GiB.
	expect(buildsShown({ cpus: 12, memoryMib: 27_648 }, false)).toBe(1);
	// What the owner chose stands, whatever the limits hold.
	expect(buildsShown({ cpus: 2, memoryMib: 4096, builds: 6 }, multiVcpu)).toBe(6);
	expect(buildsWords(1)).toBe("1 build");
	expect(buildsWords(16)).toBe("16 builds");
});

test("builds at once are saved only when chosen, so Auto follows the limits", () => {
	let resources = { host, saved: {}, applied: null };
	expect(limitsToSave({ cpus: 12, memoryMib: 27_648 }, resources)).toEqual({});
	expect(limitsToSave({ cpus: 12, memoryMib: 27_648, builds: 3 }, resources)).toEqual({
		builds: 3,
	});
	// Saved beside the other limits, a choice keeps its place on the next save.
	expect(
		limitsToSave({ cpus: 4, memoryMib: 27_648, builds: 16 }, {
			host,
			saved: { builds: 16 },
			applied: null,
		}),
	).toEqual({ cpus: 4, builds: 16 });
});

test("a connector that doesn't say how many builds it runs runs one at a time until it is updated", () => {
	let { builds: _, ...older } = { ...sizedApplied([8, 16_384], [8, 16_384]), builds: 2 };
	let machine = own({ host: sizedHost, saved: { builds: 4 }, applied: older });
	expect(words(machine)).toContain(
		"Builds run one at a time until chopin on this machine is updated: chopin update",
	);
	expect(words(teammates({ host: sizedHost, saved: {}, applied: older }), "rival")).toContain(
		"Builds run one at a time until rival updates chopin on it.",
	);
	// One from before sizes says both at once.
	let { sizes: __, ...oldest } = older;
	expect(words(own({ host: sizedHost, saved: {}, applied: oldest }))).toContain(
		"Every agent gets the Auto size, and builds run one at a time, until chopin on this machine is updated: chopin update",
	);
	// A connector that says how many it runs, and runs what is saved, adds nothing.
	let current = own({
		host: sizedHost,
		saved: { builds: 4 },
		applied: { ...sizedApplied([8, 16_384], [8, 16_384]), builds: 4 },
	});
	expect(words(current)).not.toContain("one at a time");
	expect(words(current)).not.toContain("picks up the change");
});

test("builds at once its connector hasn't taken up yet are told apart from what it runs", () => {
	let said = words(own({
		host: sizedHost,
		saved: { builds: 4 },
		applied: { ...sizedApplied([8, 16_384], [8, 16_384]), builds: 2 },
	}));
	expect(said).toContain("Builds at once 4 builds");
	expect(said).toContain(
		"2 builds run at once until chopin on this machine picks up the change.",
	);
});
