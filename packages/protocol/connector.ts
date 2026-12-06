/**
 * What a local connector tells the server about itself on pairing and every connector request.
 * A request without these headers comes from a connector script older than the check.
 */
export const CONNECTOR_VERSION_HEADER = "chopin-connector-version";
export const CONNECTOR_PROTOCOL_HEADER = "chopin-connector-protocol";

/**
 * What a connector says about its machine as it connects a checkout, shown to the machine's owner
 * only. Each is optional; a server ignores a value that isn't one it expects.
 */
export const CONNECTOR_HOST_HEADER = "chopin-connector-host";
/** `<os> <arch>`, as Node names them: `linux x64`, `darwin arm64`, `win32 x64`. */
export const CONNECTOR_PLATFORM_HEADER = "chopin-connector-platform";
/** `1` when the background service runs the connection. */
export const CONNECTOR_SERVICE_HEADER = "chopin-connector-service";
/** `1` when the machine also runs Planners for documents named to `chopin connect --planner`. */
export const CONNECTOR_PLANNER_HEADER = "chopin-connector-planner";
/**
 * `1` when the machine has a Planner command, so Chopin may ask it to run the Planner of a
 * document its owner chose it for (connector protocol 4).
 */
export const CONNECTOR_PLANNER_COMMAND_HEADER = "chopin-connector-planner-command";
/**
 * `1` when the connector runs a launch Chopin marks `guest` (one whose requester isn't the
 * machine's owner) apart from its owner: in its own folder, with the requester's credentials alone,
 * and none of the owner's checkouts, settings or databases. Chopin places no guest launch on a
 * connection that doesn't say so.
 */
export const CONNECTOR_GUESTS_HEADER = "chopin-connector-guests";
/** `1` when the machine is a pool machine, which the server owns and every admitted person uses. */
export const CONNECTOR_POOL_HEADER = "chopin-connector-pool";
/**
 * `1` while the connector is draining: it finishes what runs and takes nothing new, so Chopin places
 * no launch on it.
 */
export const CONNECTOR_DRAINING_HEADER = "chopin-connector-draining";
/**
 * Sent, as `memory`, on each request of a connector that keeps Chopin's snapshot keys in memory alone at
 * that moment: its machine has no swap on, a private folder in memory to hand them to its snapshot
 * engine in, and an engine that reads them from files. With snapshot encryption on, Chopin hands a key
 * only to a request that says so.
 */
export const CONNECTOR_SNAPSHOT_KEYS_HEADER = "chopin-snapshot-keys";
/**
 * The machine choice and favorite that mean any pool machine. No real machine has this id: theirs
 * are UUIDs.
 */
export const POOL_CHOICE = "pool";
/**
 * What a machine has, as labels separated by commas: `os:linux` or `os:windows` and `arch:x64`,
 * which the connector adds itself, and each `--capability` its owner gave. A teammate's or pool
 * launch goes only to a machine that has every label its document needs.
 */
export const CONNECTOR_CAPABILITIES_HEADER = "chopin-connector-capabilities";
/**
 * The label a connector adds itself where its snapshot engine starts a Planner from another
 * document's saved point (`atomic snapshots host fork`): Chopin takes a fork only while a pool
 * machine says it, and gives a fork's first wake only to one that does.
 */
export const SNAPSHOT_FORK_CAPABILITY = "snapshot:fork";
/**
 * The label of a pool machine made only to copy a fork's sealed saved point, from the pool's copier
 * set: it boots no guest and takes no other work, ever.
 */
export const COPIER_ROLE = "role:copier";
/** A capability label: a kind and a value, such as `os:windows` or `tool:cuda`. */
export const CAPABILITY_LABEL = /^[a-z0-9][a-z0-9._-]{0,31}:[a-z0-9][a-z0-9._-]{0,63}$/;
/** At most this many labels a machine reports, and a document needs. */
export const MACHINE_CAPABILITIES_MAX = 64;
export const DOCUMENT_NEEDS_MAX = 16;

/**
 * The labels a connector says its machine has, in order and once each, none past
 * `MACHINE_CAPABILITIES_MAX`, leaving out anything that isn't one; undefined when it says nothing.
 */
export function parseCapabilities(header: string | undefined): string[] | undefined {
	if (header === undefined) return undefined;
	let labels = header.split(",").map(value => value.trim()).filter(value =>
		CAPABILITY_LABEL.test(value)
	);
	return [...new Set(labels)].slice(0, MACHINE_CAPABILITIES_MAX);
}

/** A document whose Planner Chopin asks a connector to run, by id and by URL. */
export type PlannerAssignment = { id: string; url: string };
/**
 * Chopin's answer to a protocol 4 connector's Planner poll (`wait_for_work` with `planners`) when
 * the documents whose Planners it should run differ from the ones it named: every one it should
 * run now. It carries no `id`, so a connector that knows no `kind: "planners"` waits again.
 */
export type PlannerControl = {
	kind: "planners";
	planners: PlannerAssignment[];
	/** The limits the machine's owner saved for its agents, as on every answer to a poll. */
	resources?: ResourceLimits;
	/**
	 * Why Chopin stopped asking for a document it no longer lists, by id, when it knows. Sent until
	 * a connector has been answered with it, even when the list is unchanged.
	 */
	stopped?: Record<string, string>;
	/**
	 * Listed documents a person asked to have started again now, by id: a backend that exited
	 * starts without waiting out its backoff, and one that is running is left as it is. Sent even
	 * when the list is unchanged; a connector from before it runs the same list and ignores it.
	 */
	retry?: string[];
	/**
	 * Documents Chopin stops asking for because their Planner yields, by id: it was idle, its last
	 * turn's snapshot is saved and its Atomic session closed, and it goes on elsewhere from its
	 * repository's session store. The connector gives a backend still running `YIELD_CLOSE_MS` to
	 * exit by itself (Chopin has closed its link), then stops it, and removes its slot, an owner's
	 * Planner's too. Sent in the answer that withdraws them, even when the list is unchanged.
	 */
	yielded?: string[];
};
/**
 * A connector's Planner poll: `wait_for_work` naming the documents whose Planners it runs because
 * Chopin asked, and the ones Chopin withdrew as they yield whose launch here hasn't gone yet
 * (`leaving`: its microVM, credentials, repository login or slot), only when there are any, so a
 * Chopin that never sends `yielded` never gets it. A document goes from `leaving` once nothing of
 * its launch is left here, and the poll is asked again then.
 *
 * `held` names, apart from `planners`, the documents Chopin still asks it to run whose Planner
 * stopped for good there (a start that would be refused the same way every time) until a person
 * asks for it again. Chopin takes them as named, so it holds the poll, but as running nowhere. Only
 * a connection whose Chopin said `takesHeld` as it connected gets them; another, from before,
 * refuses the field, and is told they run. A document named in both is taken as running.
 */
export type PlannerPoll = { planners: string[]; held?: string[]; leaving?: string[] };
/** The coding agent's name and version from its ACP initialize answer, when it has given one. */
export const CONNECTOR_AGENT_HEADER = "chopin-connector-agent";
export const CONNECTOR_AGENT_VERSION_HEADER = "chopin-connector-agent-version";

/**
 * Where the connector runs each agent: in an NVX microVM of its own (on which hypervisor), or in a
 * Windows session of its own; and if it can't, why and the one command that fixes it. A server takes
 * work only from a connector that runs each agent apart (connector protocol 8).
 */
export const CONNECTOR_SANDBOX_HEADER = "chopin-connector-sandbox";
export const CONNECTOR_SANDBOX_HYPERVISOR_HEADER = "chopin-connector-sandbox-hypervisor";
export const CONNECTOR_SANDBOX_REASON_HEADER = "chopin-connector-sandbox-reason";
export const CONNECTOR_SANDBOX_FIX_HEADER = "chopin-connector-sandbox-fix";
export const CONNECTOR_STORE_PROBLEM_HEADER = "chopin-connector-store-problem";

/** The hypervisors NVX boots its microVMs on, and what people call them. */
export const HYPERVISORS = {
	kvm: "KVM",
	mshv: "Microsoft Hypervisor",
	whp: "Windows Hypervisor Platform",
} as const;
export type HypervisorName = keyof typeof HYPERVISORS;

/**
 * What a connector says about where its agents run: in NVX microVMs on a Linux machine, each in an
 * MXC sandbox of its own (its own folders, processes and network, through bubblewrap) on a Linux
 * pool machine, each in a virtual machine of its own (its own disk, memory and network) on a Linux
 * pool machine, each in a Windows session of its own (its own account, desktop and network) on a
 * Windows machine, or `none` with why not. Agents run on the machine's own OS.
 */
export type SandboxReport =
	| { engine: "nvx"; hypervisor: HypervisorName }
	| { engine: "mxc" }
	| { engine: "vm" }
	| { engine: "windows" }
	| { engine: "none"; reason: string; fix?: string };

/**
 * Whether `report` says the connector runs each agent apart: in a microVM, an MXC sandbox, or a
 * session, of its own. A connector that says it runs each in a virtual machine (`vm`) is shown as
 * saying so but takes no work yet: no connector of this release runs agents that way.
 */
export function runsAgentsApart(
	report: SandboxReport | undefined,
): report is Exclude<SandboxReport, { engine: "none" | "vm" }> {
	return report?.engine === "nvx" || report?.engine === "mxc" || report?.engine === "windows";
}

/** The longest reason and fix a server keeps. */
export const SANDBOX_TEXT_LIMIT = 600;

/**
 * Chopin issues a machine at most one new token (`POST /api/connector/machine/token`) this often,
 * and refuses another sooner with 429 `token-rate-limited`, after which the connector waits this
 * long before it asks again.
 */
export const MACHINE_TOKEN_ISSUE_MS = 30_000;
/**
 * How long a new machine token waits for its first use, which makes it the machine's token; one
 * unused this long is no token, and the one it was to replace still works. Far longer than a
 * connector takes to store a new token and use it, so one that answers isn't sent back to its old
 * token, only one that stopped meanwhile.
 */
export const MACHINE_TOKEN_PENDING_MS = 10 * 60_000;

/**
 * "Each agent in its own microVM (NVX on KVM)", "Each agent in its own MXC sandbox, with its own
 * folders and network", "Each agent in its own virtual machine, with its own disk, memory and
 * network", "Each agent in its own Windows session, with its own desktop and network", or "Can't
 * run agents: <reason>".
 */
export function sandboxSummary(report: SandboxReport): string {
	if (report.engine === "none") return `Can't run agents: ${report.reason}`;
	if (report.engine === "windows") {
		return "Each agent in its own Windows session, with its own desktop and network";
	}
	if (report.engine === "mxc") {
		return "Each agent in its own MXC sandbox, with its own folders and network";
	}
	if (report.engine === "vm") {
		return "Each agent in its own virtual machine, with its own disk, memory and network";
	}
	return `Each agent in its own microVM (NVX on ${HYPERVISORS[report.hypervisor]})`;
}

/** The summary with, for a machine that can't run agents, the one fix after the reason. */
export function sandboxLabel(report: SandboxReport): string {
	return report.engine === "none" && report.fix
		? `${sandboxSummary(report)} Fix: ${report.fix}`
		: sandboxSummary(report);
}

/** The report in a request's headers, or undefined when it names none or one unknown here. */
export function parseSandboxReport(
	header: (name: string) => string | undefined,
): SandboxReport | undefined {
	let engine = header(CONNECTOR_SANDBOX_HEADER);
	if (engine === "windows" || engine === "mxc" || engine === "vm") return { engine };
	if (engine === "nvx") {
		let hypervisor = header(CONNECTOR_SANDBOX_HYPERVISOR_HEADER);
		return hypervisor && Object.hasOwn(HYPERVISORS, hypervisor)
			? { engine, hypervisor: hypervisor as HypervisorName }
			: undefined;
	}
	if (engine !== "none") return undefined;
	let text = (value: string | undefined) =>
		value && value.length <= SANDBOX_TEXT_LIMIT && /^[\x20-\x7e]+$/.test(value) ? value : undefined;
	let reason = text(header(CONNECTOR_SANDBOX_REASON_HEADER));
	if (!reason) return undefined;
	let fix = text(header(CONNECTOR_SANDBOX_FIX_HEADER));
	return { engine: "none", reason, ...(fix ? { fix } : {}) };
}

/** The server refuses a connector whose protocol it does not support; it must not retry. */
export const CONNECTOR_UPDATE_REQUIRED = "connector-update-required";

/**
 * The machine's size as its connector measures it, sent on every request: its logical processors
 * and its memory in MiB. A connector from before machine resources sends neither, and its machine's
 * page offers no resource settings, only a note to update it.
 */
export const CONNECTOR_HOST_PROCESSORS_HEADER = "chopin-connector-host-processors";
export const CONNECTOR_HOST_MEMORY_HEADER = "chopin-connector-host-memory-mib";
/**
 * `1` when the connector's NVX can boot an agent's microVM with more than one vCPU, sent with the
 * host's size. Without it every agent gets one.
 */
export const CONNECTOR_MULTI_VCPU_HEADER = "chopin-connector-multi-vcpu";
/**
 * The limits the connector holds its agents to now, sent with the host's size:
 * `<cpus>,<memoryMib>,<capped>,<agentProcessors>,<agentMemoryMib>[,<uncapped>]`. `capped` is `1`
 * where the machine holds its agents to the limits together (a cgroup, a Job object) and `0` where
 * it can only size each one, with `uncapped`, one of `UNCAPPED_REASONS`, saying why; the two before
 * it are the vCPUs and MiB an agent sized Auto boots with now. Servers read it only in exactly
 * this form, so what a connector sizes apart goes in `CONNECTOR_AGENT_SIZES_HEADER`.
 */
export const CONNECTOR_RESOURCES_HEADER = "chopin-connector-resources";
/**
 * The size each kind of agent the connector starts now boots with, sent with its limits:
 * `<plannerProcessors>,<plannerMemoryMib>,<buildProcessors>,<buildMemoryMib>`. A connector from
 * before per-agent sizes sends none, and sizes every agent from the limits alone.
 */
export const CONNECTOR_AGENT_SIZES_HEADER = "chopin-connector-agent-sizes";
/**
 * How many builds the connector runs at once now, sent with its limits: a whole number from 1 to
 * `BUILDS_MAX` (`buildsAtOnce`). Chopin gives the machine at most that many builds at once, across
 * all its connections, and queues the rest; a connector from before sends none and runs one at a
 * time, which is what Chopin holds it to.
 */
export const CONNECTOR_BUILDS_HEADER = "chopin-connector-builds";
/**
 * What the connector still holds beyond the launches Chopin knows run there, such as a microVM it
 * couldn't end: `<builds>,<planners>,<memory MiB>`. Chopin admits nothing into that room. Sent only
 * when something is held.
 */
export const CONNECTOR_HELD_HEADER = "chopin-connector-held";
/**
 * `1` when the connector holds a pool runner's launches together under its one memory limit, each
 * in a share of its own: the kernel reclaims its document's Planner's memory last, and when memory
 * runs out ends a build or investigation first, and whole, unless that launch lowered its own
 * out-of-memory score. Chopin then admits that document's builds and investigations beside its
 * Planner by build slots alone. Sent with its limits; a connector from before, or one that couldn't
 * give each launch its own share of the pool, sends none, and Chopin admits by the sizes of what
 * runs there.
 */
export const CONNECTOR_SHARED_BUDGET_HEADER = "chopin-connector-shared-budget";

/**
 * Why a connector can't hold its agents to the machine's limits together, each as a clause that
 * reads after "Agents aren't held to these limits together: ".
 */
export const UNCAPPED_REASONS = {
	"not-service": "chopin doesn't run as its background service",
	"old-service": "chopin's service was installed by an older chopin, without Delegate=yes",
	"no-cgroup-v2": "the machine doesn't use cgroup v2",
	"no-memory-controller": "systemd gives chopin's service no memory controller",
	"no-cpu-controller": "systemd gives chopin's service no CPU controller",
	"cgroup-failed": "chopin couldn't make its agents' cgroup",
	"job-failed": "chopin couldn't make a job object for its agents",
	"windows-memory-unverified":
		"on Windows chopin holds them to the CPU limit together, but not yet to the memory limit",
	"cap-failed": "chopin couldn't set the limits on its agents' cgroup or job object",
	"unsupported-os": "chopin can't hold them together on this operating system",
} as const;
export type UncappedReason = keyof typeof UNCAPPED_REASONS;

/**
 * The kinds of agent a machine's owner sizes apart: its Planners, warm spares included, and its
 * builds, which are every run of a coding agent (a build, a prototype, an investigation).
 */
export const AGENT_KINDS = ["planner", "build"] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];
/**
 * The size a machine's owner chose for one kind of agent: its vCPUs, one of `AGENT_PROCESSORS`, and
 * its memory in MiB, a whole number of GiB, as one of `AGENT_SIZES`. Left out, it is Auto, what the
 * limits give an agent (`agentSize`). A connector holds it to the limits in force as it lets an
 * agent in, and reads a value left out of it as Auto's.
 */
export type AgentSizeChoice = { processors?: number; memoryMib?: number };
/**
 * What a machine's owner saved for its agents: a CPU limit in logical processors and a memory
 * limit in MiB, a whole number of GiB, and the size of each kind of agent. A limit left out is its
 * default, worked out from the host, and a size left out is Auto. Chopin sends it as `resources` on
 * its answer to a connection and to every `wait_for_work`, both polls, and leaves it out while
 * nothing is saved, as a server from before does: an answer without it means the defaults. A
 * connector from before ignores it, and one from before per-agent sizes ignores `planner` and
 * `build`. `builds` is how many builds the machine runs at once, from 1 to `BUILDS_MAX`; left out,
 * it is Auto (`buildsAtOnce`), and a connector from before builds at once ignores it.
 */
export type ResourceLimits = {
	cpus?: number;
	memoryMib?: number;
	planner?: AgentSizeChoice;
	build?: AgentSizeChoice;
	builds?: number;
};
/** Both limits, with any left out replaced by its default. */
export type Limits = { cpus: number; memoryMib: number };
/** What one agent's microVM boots with. */
export type AgentSize = { processors: 1 | 2 | 4 | 8; memoryMib: number };
/** A machine as its connector measured it, and whether its agents can have more than one vCPU. */
export type HostSize = { processors: number; memoryMib: number; multiVcpu: boolean };
/**
 * The limits a connector holds its agents to now, the size an agent sized Auto gets, and, from a
 * connector that sizes them apart, the size a Planner and a build it starts now get; from one that
 * runs several builds at once, how many it runs now; where it can't hold them together, why, if it
 * says.
 */
export type AppliedResources = Limits & {
	capped: boolean;
	agentProcessors: number;
	agentMemoryMib: number;
	uncapped?: UncappedReason;
	sizes?: Record<AgentKind, AgentSize>;
	builds?: number;
	/** What it still holds beyond the launches it runs (see `CONNECTOR_HELD_HEADER`). */
	held?: HeldResources;
	/** It holds a pool runner's launches under one budget (see `CONNECTOR_SHARED_BUDGET_HEADER`). */
	sharedBudget?: true;
};
/**
 * Room a connector still holds beyond the launches it runs: builds and Planners it couldn't end, and
 * the memory they boot with, in MiB.
 */
export type HeldResources = { builds: number; planners: number; memoryMib: number };
/** What a connector reports of its machine's resources: its size, and what it applies. */
export type ResourcesReport = { host: HostSize; applied?: AppliedResources };

export const MIB_PER_GIB = 1024;
/** The most memory one agent's microVM boots with while sized Auto, in MiB, whatever the limit. */
export const AGENT_MEMORY_MAX_MIB = 16 * MIB_PER_GIB;
/**
 * The most memory a connector boots an agent with as chosen, in MiB, whatever its choice says: past
 * the largest of `AGENT_SIZES`, which is all Chopin saves.
 */
export const AGENT_MEMORY_CHOICE_MAX_MIB = 64 * MIB_PER_GIB;
/**
 * What the memory limit keeps beside one agent's microVM, in MiB: the host's own cost of running
 * it (OpenVMM and `nvx`), which the limit counts too, so an agent that fills its memory isn't
 * stopped by the limit.
 */
export const AGENT_MEMORY_RESERVE_MIB = MIB_PER_GIB;
/** The least memory limit: room for one agent of 1 GiB beside its reserve. */
export const MEMORY_LIMIT_MIN_MIB = 2 * MIB_PER_GIB;
/** The most builds a machine runs at once, whatever its owner saved or its limits leave room for. */
export const BUILDS_MAX = 16;
/** The vCPU counts an agent's microVM may boot with. */
export const AGENT_PROCESSORS = [1, 2, 4, 8] as const;

/** `mib` rounded down to a whole number of GiB, in MiB. */
function wholeGib(mib: number) {
	return Math.floor(mib / MIB_PER_GIB) * MIB_PER_GIB;
}

type Range = { min: number; max: number };
function held(value: number, { min, max }: Range) {
	return Math.min(max, Math.max(min, value));
}
function within(value: number, { min, max }: Range) {
	return Number.isSafeInteger(value) && value >= min && value <= max;
}

/**
 * The values each limit may be saved as on a host: 1 to every logical processor, and 2 GiB to the
 * host's memory in whole GiB.
 */
export function limitRanges(host: Pick<HostSize, "processors" | "memoryMib">) {
	return {
		cpus: { min: 1, max: host.processors },
		memoryMib: {
			min: MEMORY_LIMIT_MIN_MIB,
			max: Math.max(MEMORY_LIMIT_MIN_MIB, wholeGib(host.memoryMib)),
		},
	};
}

/**
 * What the default memory limit leaves the machine itself (its OS, chopin, ssh), as GKE reserves a
 * node's memory for its system before its pods: of the host's memory, each tier's GiB and the
 * percent of them kept.
 */
const MACHINE_RESERVE = [[4, 25], [4, 20], [8, 10], [112, 6], [Infinity, 2]] as const;

/**
 * The limits a machine runs under while its owner saved none: every logical processor, and the
 * host's memory less what `MACHINE_RESERVE` keeps for the machine, rounded down to a whole GiB and
 * at least 2 GiB: 58 GiB of a 64 GiB host, 609 GiB of a 629 GiB one.
 */
export function defaultLimits(host: Pick<HostSize, "processors" | "memoryMib">): Limits {
	let left = host.memoryMib;
	// In hundredths of a MiB, which a whole MiB count and whole percents keep exact.
	let reserve = 0;
	for (let [gib, percent] of MACHINE_RESERVE) {
		let tier = Math.min(left, gib * MIB_PER_GIB);
		reserve += tier * percent;
		left -= tier;
	}
	return {
		cpus: host.processors,
		memoryMib: Math.max(MEMORY_LIMIT_MIN_MIB, wholeGib((host.memoryMib * 100 - reserve) / 100)),
	};
}

/**
 * The limits in force on a host: what was saved, each held to the host's range, and the default
 * for one left out. A host smaller than when they were saved lowers them; nothing is rejected.
 */
export function limitsInForce(
	saved: ResourceLimits,
	host: Pick<HostSize, "processors" | "memoryMib">,
): Limits {
	let defaults = defaultLimits(host);
	let range = limitRanges(host);
	return {
		cpus: saved.cpus === undefined ? defaults.cpus : held(Math.floor(saved.cpus), range.cpus),
		memoryMib: saved.memoryMib === undefined
			? defaults.memoryMib
			: held(wholeGib(saved.memoryMib), range.memoryMib),
	};
}

/**
 * The size an agent's microVM boots with under `limits`, chosen as `choice` (Auto where it leaves a
 * value out): the most vCPUs of 1, 2, 4 and 8 that are no more than the CPU limit and the chosen
 * count, where its NVX can boot more than one, else one; and the chosen memory in whole GiB, from
 * 1 GiB to `AGENT_MEMORY_CHOICE_MAX_MIB`, or Auto 16 GiB, no more than the memory limit less
 * `AGENT_MEMORY_RESERVE_MIB`. A choice the limits don't leave room for is held to them, never
 * refused.
 */
export function agentSize(
	limits: Limits,
	multiVcpu: boolean,
	choice: AgentSizeChoice = {},
): AgentSize {
	let processors = Math.min(limits.cpus, choice.processors ?? Infinity);
	let memoryMib = choice.memoryMib === undefined
		? AGENT_MEMORY_MAX_MIB
		: Math.max(MIB_PER_GIB, Math.min(AGENT_MEMORY_CHOICE_MAX_MIB, wholeGib(choice.memoryMib)));
	return {
		processors: multiVcpu ? AGENT_PROCESSORS.findLast(each => each <= processors) ?? 1 : 1,
		memoryMib: Math.min(memoryMib, limits.memoryMib - AGENT_MEMORY_RESERVE_MIB),
	};
}

/**
 * How many builds a machine runs at once under `limits`, each booting with `size`: what its owner
 * saved, held to 1 to `BUILDS_MAX`, or, Auto (nothing saved, or no number), as many as both limits
 * hold side by side, each build's memory with `AGENT_MEMORY_RESERVE_MIB` beside it and its vCPUs, at
 * least one. Builds of 8 vCPUs and 16 GiB run 10 at once under 80 CPUs and 609 GiB, and 2 under 16
 * CPUs and 58 GiB.
 */
export function buildsAtOnce(limits: Limits, size: AgentSize, saved?: number): number {
	let range = { min: 1, max: BUILDS_MAX };
	if (saved !== undefined && Number.isFinite(saved)) return held(Math.floor(saved), range);
	let byMemory = Math.floor(limits.memoryMib / (size.memoryMib + AGENT_MEMORY_RESERVE_MIB));
	let byCpus = Math.floor(limits.cpus / size.processors);
	return held(Math.min(byMemory, byCpus), range);
}

/**
 * The sizes a machine's owner may choose for a kind of agent, by name, as GitHub Codespaces names
 * its machine types. Chopin keeps and sends a choice as its vCPUs and memory, never its name, so a
 * connector sizes an agent from the numbers alone.
 */
export const AGENT_SIZES = [
	{ name: "Small", processors: 1, memoryMib: 2 * MIB_PER_GIB },
	{ name: "Medium", processors: 2, memoryMib: 4 * MIB_PER_GIB },
	{ name: "Large", processors: 4, memoryMib: 8 * MIB_PER_GIB },
	{ name: "X-Large", processors: 8, memoryMib: 16 * MIB_PER_GIB },
	{ name: "2X-Large", processors: 8, memoryMib: 32 * MIB_PER_GIB },
] as const;
export type NamedAgentSize = (typeof AGENT_SIZES)[number];

/** The named size `choice` is, or undefined where it is Auto or none of them. */
export function namedSize(choice: AgentSizeChoice | undefined): NamedAgentSize | undefined {
	return AGENT_SIZES.find(size =>
		size.processors === choice?.processors && size.memoryMib === choice.memoryMib
	);
}

/**
 * Whether an agent of `size` fits under `limits`: its memory, with `AGENT_MEMORY_RESERVE_MIB`
 * beside it, within the memory limit. Its vCPUs always fit: an agent gets as many as the CPU limit
 * and its NVX allow, up to what was chosen (`agentSize`).
 */
export function agentSizeFits(
	size: { memoryMib: number },
	limits: Pick<Limits, "memoryMib">,
): boolean {
	return size.memoryMib + AGENT_MEMORY_RESERVE_MIB <= limits.memoryMib;
}

/**
 * Whether `limits` may be saved for a host: each limit in its range, memory in whole GiB, builds at
 * once from 1 to `BUILDS_MAX`, and each size one of `AGENT_SIZES` whose memory fits the host's
 * largest memory limit. A size above the
 * limits saved beside it, or with more vCPUs than its NVX boots, is kept, and held to them as each
 * agent is let in, so lowering a limit never needs the sizes changed first.
 */
export function limitsFit(
	limits: ResourceLimits,
	host: Pick<HostSize, "processors" | "memoryMib">,
): boolean {
	let range = limitRanges(host);
	let fits = (choice: AgentSizeChoice | undefined) => {
		if (choice === undefined) return true;
		let size = namedSize(choice);
		return !!size && agentSizeFits(size, { memoryMib: range.memoryMib.max });
	};
	return (limits.cpus === undefined || within(limits.cpus, range.cpus))
		&& (limits.memoryMib === undefined
			|| within(limits.memoryMib, range.memoryMib) && limits.memoryMib % MIB_PER_GIB === 0)
		&& (limits.builds === undefined || within(limits.builds, { min: 1, max: BUILDS_MAX }))
		&& AGENT_KINDS.every(kind => fits(limits[kind]));
}

/** A whole number from 1 to 999999999 in a header, or undefined. */
function count(value: string | undefined) {
	return value && /^[1-9]\d{0,8}$/.test(value) ? Number(value) : undefined;
}

/**
 * The resources a request's headers report, or undefined where they name no host size. Limits that
 * aren't well formed are read as none applied.
 */
export function parseResourcesReport(
	header: (name: string) => string | undefined,
): ResourcesReport | undefined {
	let processors = count(header(CONNECTOR_HOST_PROCESSORS_HEADER));
	let memoryMib = count(header(CONNECTOR_HOST_MEMORY_HEADER));
	if (!processors || !memoryMib) return undefined;
	let host = { processors, memoryMib, multiVcpu: header(CONNECTOR_MULTI_VCPU_HEADER) === "1" };
	let fields = (header(CONNECTOR_RESOURCES_HEADER) ?? "").split(",");
	let [cpus, memory, , agentProcessors, agentMemoryMib] = fields.map(count);
	let capped = fields[2];
	// Why it isn't capped, where it says: a reason unknown here is read as none.
	let reason = fields[5];
	let uncapped = capped === "0" && reason && Object.hasOwn(UNCAPPED_REASONS, reason)
		? reason as UncappedReason
		: undefined;
	let applied = (fields.length === 5 || fields.length === 6 && capped === "0") && cpus && memory
			&& agentMemoryMib && (capped === "0" || capped === "1")
			&& AGENT_PROCESSORS.some(value => value === agentProcessors)
		? {
			cpus,
			memoryMib: memory,
			capped: capped === "1",
			agentProcessors: agentProcessors!,
			agentMemoryMib,
			...(uncapped ? { uncapped } : {}),
		}
		: undefined;
	let sizes = applied && agentSizes(header(CONNECTOR_AGENT_SIZES_HEADER));
	let builds = count(header(CONNECTOR_BUILDS_HEADER));
	let runs = applied && builds !== undefined && builds <= BUILDS_MAX ? builds : undefined;
	let held = applied && heldResources(header(CONNECTOR_HELD_HEADER));
	// Only limits it holds its agents under are shared: an uncapped machine's say-so is none.
	let shared = applied?.capped && header(CONNECTOR_SHARED_BUDGET_HEADER) === "1";
	return {
		host,
		...(applied
			? {
				applied: {
					...applied,
					...(sizes ? { sizes } : {}),
					...(runs ? { builds: runs } : {}),
					...(held ? { held } : {}),
					...(shared ? { sharedBudget: true as const } : {}),
				},
			}
			: {}),
	};
}

/** What `CONNECTOR_HELD_HEADER` says is held, or undefined where it holds nothing or is malformed. */
function heldResources(value: string | undefined): HeldResources | undefined {
	if (!value || !/^\d{1,8},\d{1,8},\d{1,8}$/.test(value)) return undefined;
	let [builds, planners, memoryMib] = value.split(",").map(Number) as [number, number, number];
	return builds || planners || memoryMib ? { builds, planners, memoryMib } : undefined;
}

/** The sizes in `CONNECTOR_AGENT_SIZES_HEADER`, or undefined where it isn't one of them each. */
function agentSizes(value: string | undefined): Record<AgentKind, AgentSize> | undefined {
	let fields = (value ?? "").split(",").map(count);
	if (fields.length !== AGENT_KINDS.length * 2) return undefined;
	let sizes: Partial<Record<AgentKind, AgentSize>> = {};
	for (let [at, kind] of AGENT_KINDS.entries()) {
		let processors = AGENT_PROCESSORS.find(each => each === fields[at * 2]);
		let memoryMib = fields[at * 2 + 1];
		if (!processors || !memoryMib) return undefined;
		sizes[kind] = { processors, memoryMib };
	}
	return sizes as Record<AgentKind, AgentSize>;
}

/** The headers a connector reports its machine's resources with. */
export function resourcesHeaders(report: ResourcesReport): Record<string, string> {
	let { host, applied } = report;
	return {
		[CONNECTOR_HOST_PROCESSORS_HEADER]: String(host.processors),
		[CONNECTOR_HOST_MEMORY_HEADER]: String(host.memoryMib),
		...(host.multiVcpu ? { [CONNECTOR_MULTI_VCPU_HEADER]: "1" } : {}),
		...(applied
			? {
				[CONNECTOR_RESOURCES_HEADER]: [
					applied.cpus,
					applied.memoryMib,
					applied.capped ? 1 : 0,
					applied.agentProcessors,
					applied.agentMemoryMib,
					...!applied.capped && applied.uncapped ? [applied.uncapped] : [],
				].join(","),
			}
			: {}),
		...(applied?.sizes
			? {
				[CONNECTOR_AGENT_SIZES_HEADER]: AGENT_KINDS.flatMap(kind => [
					applied.sizes![kind].processors,
					applied.sizes![kind].memoryMib,
				]).join(","),
			}
			: {}),
		...(applied?.builds ? { [CONNECTOR_BUILDS_HEADER]: String(applied.builds) } : {}),
		...(applied?.held
				&& (applied.held.builds || applied.held.planners || applied.held.memoryMib)
			? {
				[CONNECTOR_HELD_HEADER]: [
					applied.held.builds,
					applied.held.planners,
					applied.held.memoryMib,
				].join(","),
			}
			: {}),
		...(applied?.sharedBudget ? { [CONNECTOR_SHARED_BUDGET_HEADER]: "1" } : {}),
	};
}

function whole(limit: unknown): limit is number {
	return typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0;
}

/** A saved size read defensively: vCPUs only one of `AGENT_PROCESSORS`, memory a positive whole. */
function sizeChoice(value: unknown): AgentSizeChoice {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	let { processors, memoryMib } = value as Record<string, unknown>;
	return {
		...(AGENT_PROCESSORS.some(each => each === processors)
			? { processors: processors as number }
			: {}),
		...(whole(memoryMib) ? { memoryMib } : {}),
	};
}

/**
 * The saved limits on an answer from Chopin, read defensively: none (the defaults) where the answer
 * carries none, a limit that isn't a positive whole number left out, and a size that isn't one
 * left Auto.
 */
export function parseResourceLimits(value: unknown): ResourceLimits {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	let { cpus, memoryMib, builds } = value as Record<string, unknown>;
	let sizes = Object.fromEntries(
		AGENT_KINDS.map(kind => [kind, sizeChoice((value as Record<string, unknown>)[kind])] as const)
			.filter(([, choice]) => Object.keys(choice).length),
	);
	return {
		...(whole(cpus) ? { cpus } : {}),
		...(whole(memoryMib) ? { memoryMib } : {}),
		...(whole(builds) && builds <= BUILDS_MAX ? { builds } : {}),
		...sizes,
	};
}
