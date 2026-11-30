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
	/** Why Chopin stopped asking for a document it no longer lists, by id, when it knows. */
	stopped?: Record<string, string>;
	/**
	 * Listed documents a person asked to have started again now, by id: a backend that exited
	 * starts without waiting out its backoff, and one that is running is left as it is. Sent even
	 * when the list is unchanged; a connector from before it runs the same list and ignores it.
	 */
	retry?: string[];
};
/** The coding agent's name and version from its ACP initialize answer, when it has given one. */
export const CONNECTOR_AGENT_HEADER = "chopin-connector-agent";
export const CONNECTOR_AGENT_VERSION_HEADER = "chopin-connector-agent-version";

/**
 * Whether the connector runs each agent in an NVX microVM of its own, on which hypervisor, and if it
 * can't, why and the one command that fixes it. A server takes work only from a connector that does
 * (connector protocol 8).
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

/** What a connector says about where its agents run: NVX microVMs, or `none` with why not. */
export type SandboxReport =
	| { engine: "nvx"; hypervisor: HypervisorName }
	| { engine: "none"; reason: string; fix?: string };

/** The longest reason and fix a server keeps. */
export const SANDBOX_TEXT_LIMIT = 600;

/** "Each agent in its own microVM (NVX on KVM)", or "Can't run agents: <reason>". */
export function sandboxSummary(report: SandboxReport): string {
	return report.engine === "none"
		? `Can't run agents: ${report.reason}`
		: `Each agent in its own microVM (NVX on ${HYPERVISORS[report.hypervisor]})`;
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
 * it are the vCPUs and MiB each agent it starts now boots with.
 */
export const CONNECTOR_RESOURCES_HEADER = "chopin-connector-resources";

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
 * What a machine's owner saved for its agents: a CPU limit in logical processors and a memory
 * limit in MiB, a whole number of GiB. A limit left out is its default, worked out from the host.
 * Chopin sends it as `resources` on its answer to a connection and to every `wait_for_work`, both
 * polls, and leaves it out while nothing is saved, as a server from before does: an answer without
 * it means the defaults. A connector from before ignores it.
 */
export type ResourceLimits = { cpus?: number; memoryMib?: number };
/** Both limits, with any left out replaced by its default. */
export type Limits = Required<ResourceLimits>;
/** A machine as its connector measured it, and whether its agents can have more than one vCPU. */
export type HostSize = { processors: number; memoryMib: number; multiVcpu: boolean };
/**
 * The limits a connector holds its agents to now, and the size each agent it starts gets; where it
 * can't hold them together, why, if it says.
 */
export type AppliedResources = Limits & {
	capped: boolean;
	agentProcessors: number;
	agentMemoryMib: number;
	uncapped?: UncappedReason;
};
/** What a connector reports of its machine's resources: its size, and what it applies. */
export type ResourcesReport = { host: HostSize; applied?: AppliedResources };

export const MIB_PER_GIB = 1024;
/** The most memory one agent's microVM boots with, in MiB, whatever the memory limit. */
export const AGENT_MEMORY_MAX_MIB = 16 * MIB_PER_GIB;
/**
 * What the memory limit keeps beside one agent's microVM, in MiB: the host's own cost of running
 * it (OpenVMM and `nvx`), which the limit counts too, so an agent that fills its memory isn't
 * stopped by the limit.
 */
export const AGENT_MEMORY_RESERVE_MIB = MIB_PER_GIB;
/** The least memory limit: room for one agent of 1 GiB beside its reserve. */
export const MEMORY_LIMIT_MIN_MIB = 2 * MIB_PER_GIB;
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
 * The size each agent's microVM boots with under `limits`: the most vCPUs of 1, 2, 4 and 8 the
 * CPU limit allows where its NVX can boot more than one, else one; and the memory limit less
 * `AGENT_MEMORY_RESERVE_MIB`, at most 16 GiB.
 */
export function agentSize(limits: Limits, multiVcpu: boolean) {
	return {
		processors: multiVcpu
			? AGENT_PROCESSORS.findLast(processors => processors <= limits.cpus) ?? 1
			: 1,
		memoryMib: Math.min(AGENT_MEMORY_MAX_MIB, limits.memoryMib - AGENT_MEMORY_RESERVE_MIB),
	};
}

/** Whether `limits` may be saved for a host: each in its range, memory in whole GiB. */
export function limitsFit(
	limits: ResourceLimits,
	host: Pick<HostSize, "processors" | "memoryMib">,
): boolean {
	let range = limitRanges(host);
	return (limits.cpus === undefined || within(limits.cpus, range.cpus))
		&& (limits.memoryMib === undefined
			|| within(limits.memoryMib, range.memoryMib) && limits.memoryMib % MIB_PER_GIB === 0);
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
	return { host, ...(applied ? { applied } : {}) };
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
	};
}

function whole(limit: unknown): limit is number {
	return typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0;
}

/**
 * The saved limits on an answer from Chopin, read defensively: none (the defaults) where the answer
 * carries none, and a limit that isn't a positive whole number left out.
 */
export function parseResourceLimits(value: unknown): ResourceLimits {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	let { cpus, memoryMib } = value as Record<string, unknown>;
	return {
		...(whole(cpus) ? { cpus } : {}),
		...(whole(memoryMib) ? { memoryMib } : {}),
	};
}
