import { useId, useState } from "react";
import {
	agentSize,
	defaultLimits,
	limitRanges,
	limitsInForce,
	MIB_PER_GIB,
	UNCAPPED_REASONS,
} from "@chopin/protocol/connector";
import { Slider } from "@chopin/visuals/slider";
import { isTeammate, machines as liveMachines } from "../machine-summary";
import { TerminalAlert } from "../terminal-alert";
import { experimentRequest, ExperimentRequestError } from "./api";

import type { Limits, ResourceLimits, UncappedReason } from "@chopin/protocol/connector";
import type { Machine, MachineResources as Resources, TeammateMachine } from "../machine-summary";

/** `1 CPU`, `8 CPUs`. */
export function cpuWords(count: number) {
	return `${count} CPU${count === 1 ? "" : "s"}`;
}

/** `1 vCPU`, `8 vCPUs`. */
function vcpuWords(count: number) {
	return `${count} vCPU${count === 1 ? "" : "s"}`;
}

/** Memory in GiB, to one decimal place where it isn't whole: `16 GiB`, `31.1 GiB`. */
export function gibWords(mib: number) {
	return `${Number((mib / MIB_PER_GIB).toFixed(1))} GiB`;
}

/**
 * What a save sends: each limit the person set, leaving out one at its default so it follows the
 * host, as an unsaved limit does when the machine's memory grows.
 */
export function limitsToSave(chosen: Limits, resources: Resources): ResourceLimits {
	let defaults = defaultLimits(resources.host);
	return {
		...(chosen.cpus !== defaults.cpus ? { cpus: chosen.cpus } : {}),
		...(chosen.memoryMib !== defaults.memoryMib ? { memoryMib: chosen.memoryMib } : {}),
	};
}

/**
 * What fixes a machine that can't hold its agents to the limits together, for the reasons a
 * command of its owner's does: running chopin as its background service, whose unit delegates it
 * a cgroup. Every other reason has none to offer.
 */
const UNCAPPED_FIXES: Partial<Record<UncappedReason, string>> = {
	"not-service": "To hold them to these limits, run chopin as its background service:",
	"old-service": "To hold them to these limits, install its service again:",
};

/**
 * A machine's Resources, as Docker Desktop's Settings > Resources > Advanced sets its VM: a CPU
 * limit and a memory limit its agents share, beside the host's size and what each agent gets. Its
 * owner moves them and saves; a teammate it is shared with reads them. A machine whose connector
 * hasn't said how big it is shows a note to update chopin instead.
 */
export function MachineResources(
	{ machine, owner }: { machine: Machine | TeammateMachine; owner?: string },
) {
	let headingId = useId();
	let cpuId = useId();
	let memoryId = useId();
	let [draft, setDraft] = useState<Limits>();
	let [busy, setBusy] = useState(false);
	let [failed, setFailed] = useState<string>();
	let own = isTeammate(machine) ? undefined : machine;
	let resources = machine.resources;
	if (!resources) {
		return (
			<section aria-labelledby={headingId} className="machine-resources">
				<h2 className="machine-resources-heading" id={headingId}>Resources</h2>
				<p className="machines-secondary">
					{own
						? (
							<>
								Update chopin on this machine to set the CPUs and memory its agents can use:{" "}
								<code>chopin update</code>
							</>
						)
						: `${owner ?? "Its owner"} needs to update chopin on it to set its resources.`}
				</p>
			</section>
		);
	}
	let { host, applied } = resources;
	let range = limitRanges(host);
	let saved = limitsInForce(resources.saved, host);
	let shown = draft ?? saved;
	let agent = agentSize(shown, host.multiVcpu);
	let changed = shown.cpus !== saved.cpus || shown.memoryMib !== saved.memoryMib;
	let defaults = !Object.keys(resources.saved).length && !changed;
	let save = async (limits: ResourceLimits) => {
		setBusy(true);
		setFailed(undefined);
		try {
			let answer = await experimentRequest<{ resources: Resources }>(
				`/api/connector/machines/${encodeURIComponent(machine.id)}/resources`,
				limits,
			);
			liveMachines.update(list =>
				list.map(item => item.id === machine.id ? { ...item, resources: answer.resources } : item)
			);
			setDraft(undefined);
		} catch (error) {
			setFailed(
				error instanceof ExperimentRequestError && error.code === "resources-out-of-range"
					? error.message
					: "Couldn't save these limits. Check your connection, then try again.",
			);
		} finally {
			setBusy(false);
		}
	};
	// What its connector still applies, where it hasn't taken up the saved limits yet.
	let inUse = applied && (applied.cpus !== saved.cpus || applied.memoryMib !== saved.memoryMib)
		? applied
		: undefined;
	return (
		<section aria-labelledby={headingId} className="machine-resources">
			<h2 className="machine-resources-heading" id={headingId}>Resources</h2>
			<div className="machine-resources-limit">
				<div className="machine-resources-row">
					<span id={cpuId}>CPU limit</span>
					<span className="machine-resources-value">{cpuWords(shown.cpus)}</span>
				</div>
				{range.cpus.max > range.cpus.min && (
					<Slider
						aria-labelledby={cpuId}
						disabled={!own || busy}
						max={range.cpus.max}
						min={range.cpus.min}
						onValueChange={cpus => setDraft({ ...shown, cpus })}
						value={shown.cpus}
						valueText={cpuWords}
					/>
				)}
				<span className="machines-secondary">
					This machine has {host.processors} logical processor{host.processors === 1 ? "" : "s"}
				</span>
			</div>
			<div className="machine-resources-limit">
				<div className="machine-resources-row">
					<span id={memoryId}>Memory limit</span>
					<span className="machine-resources-value">{gibWords(shown.memoryMib)}</span>
				</div>
				{range.memoryMib.max > range.memoryMib.min && (
					<Slider
						aria-labelledby={memoryId}
						disabled={!own || busy}
						max={range.memoryMib.max / MIB_PER_GIB}
						min={range.memoryMib.min / MIB_PER_GIB}
						onValueChange={gib => setDraft({ ...shown, memoryMib: gib * MIB_PER_GIB })}
						value={shown.memoryMib / MIB_PER_GIB}
						valueText={gib => gibWords(gib * MIB_PER_GIB)}
					/>
				)}
				<span className="machines-secondary">
					This machine has {gibWords(host.memoryMib)} of memory
				</span>
			</div>
			<p className="machine-resources-agent">
				Each agent can use up to {vcpuWords(agent.processors)} and {gibWords(agent.memoryMib)}.
			</p>
			<p className="machines-secondary">Applies to agents started from now on.</p>
			{inUse && (
				<p className="machines-secondary">
					Agents start with {cpuWords(inUse.cpus)} and {gibWords(inUse.memoryMib)}{" "}
					until chopin on this machine picks up the change.
				</p>
			)}
			{applied && !applied.capped && (
				<p className="machines-secondary">
					{applied.uncapped
						? `Each agent is sized, but agents aren't held to these limits together: ${
							UNCAPPED_REASONS[applied.uncapped]
						}.`
						: "Each agent is sized, but agents aren't held to these limits together."}
					{own && applied.uncapped && UNCAPPED_FIXES[applied.uncapped] && (
						<>
							{" "}
							{UNCAPPED_FIXES[applied.uncapped]} <code>chopin service install</code>
						</>
					)}
				</p>
			)}
			{own
				? (
					<div className="machine-resources-actions">
						<button
							className="btn btn-md btn-secondary"
							disabled={busy || defaults}
							onClick={() => void save({})}
							type="button"
						>
							Reset to defaults
						</button>
						<button
							className="btn btn-md btn-primary"
							disabled={busy || !changed}
							onClick={() => void save(limitsToSave(shown, resources))}
							type="button"
						>
							Save
						</button>
					</div>
				)
				: (
					<p className="machines-secondary">
						Only {owner ?? "its owner"} can change these.
					</p>
				)}
			{failed && <TerminalAlert className="text-sm text-destructive-ink">{failed}</TerminalAlert>}
		</section>
	);
}
