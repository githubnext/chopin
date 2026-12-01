import { useId, useState } from "react";
import {
	AGENT_KINDS,
	AGENT_MEMORY_RESERVE_MIB,
	AGENT_SIZES,
	agentSize,
	agentSizeFits,
	BUILDS_MAX,
	buildsAtOnce,
	defaultLimits,
	limitRanges,
	limitsInForce,
	MIB_PER_GIB,
	namedSize,
	UNCAPPED_REASONS,
} from "@chopin/protocol/connector";
import { Slider } from "@chopin/visuals/slider";
import { isTeammate, machines as liveMachines } from "../machine-summary";
import { TerminalAlert } from "../terminal-alert";
import { experimentRequest, ExperimentRequestError } from "./api";

import type {
	AgentKind,
	AgentSize,
	AgentSizeChoice,
	Limits,
	NamedAgentSize,
	ResourceLimits,
	UncappedReason,
} from "@chopin/protocol/connector";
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

/** `8 vCPUs and 16 GiB`. */
function sizeWords(size: { processors: number; memoryMib: number }) {
	return `${vcpuWords(size.processors)} and ${gibWords(size.memoryMib)}`;
}

/** `1 build`, `10 builds`. */
export function buildsWords(count: number) {
	return `${count} build${count === 1 ? "" : "s"}`;
}

/**
 * What the section shows and saves: both limits, the size chosen for each kind of agent, and how
 * many builds run at once, where that is chosen.
 */
export type ResourcesDraft = Limits & Pick<ResourceLimits, AgentKind | "builds">;

/**
 * What a save sends: each limit the person set, leaving out one at its default so it follows the
 * host, as an unsaved limit does when the machine's memory grows; each size chosen, leaving out
 * one left Auto; and builds at once where they are chosen, so Auto follows the limits.
 */
export function limitsToSave(chosen: ResourcesDraft, resources: Resources): ResourceLimits {
	let defaults = defaultLimits(resources.host);
	return {
		...(chosen.cpus !== defaults.cpus ? { cpus: chosen.cpus } : {}),
		...(chosen.memoryMib !== defaults.memoryMib ? { memoryMib: chosen.memoryMib } : {}),
		...Object.fromEntries(
			AGENT_KINDS.flatMap(kind => chosen[kind] ? [[kind, chosen[kind]]] : []),
		),
		...(chosen.builds !== undefined ? { builds: chosen.builds } : {}),
	};
}

/**
 * How many builds the machine runs at once under `draft`, as its connector works it out: what is
 * chosen, or, Auto, as many as both limits hold side by side at the size each build gets.
 */
export function buildsShown(draft: ResourcesDraft, multiVcpu: boolean) {
	return buildsAtOnce(draft, agentSize(draft, multiVcpu, draft.build), draft.builds);
}

/** Whether two choices of a size are the same, Auto being none. */
function sameChoice(a: AgentSizeChoice | undefined, b: AgentSizeChoice | undefined) {
	return a?.processors === b?.processors && a?.memoryMib === b?.memoryMib;
}

function sameSize(a: AgentSize, b: AgentSize) {
	return a.processors === b.processors && a.memoryMib === b.memoryMib;
}

/**
 * What a card says of a named size under `limits` beside its vCPUs and memory, if anything: why it
 * can't be chosen, where its memory doesn't fit; or, where it can, what holds its vCPUs, where they
 * are held to fewer, by the CPU limit or by an NVX that boots one (`multiVcpu` false).
 */
export function sizeNote(size: NamedAgentSize, limits: Limits, multiVcpu: boolean) {
	if (!agentSizeFits(size, limits)) {
		return {
			unfit: true,
			words: `Needs a memory limit of ${gibWords(size.memoryMib + AGENT_MEMORY_RESERVE_MIB)}`,
		};
	}
	let { processors } = agentSize(limits, multiVcpu, size);
	if (processors === size.processors) return undefined;
	return {
		unfit: false,
		words: multiVcpu
			? `Runs with ${vcpuWords(processors)} under this CPU limit`
			: "Runs with 1 vCPU until chopin on this machine can give more",
	};
}

/** Each kind of agent as its row names it, and as the words under it do. */
const KINDS: Record<AgentKind, { heading: string; each: string; plural: string }> = {
	planner: { heading: "Each Planner", each: "each Planner", plural: "Planners" },
	build: { heading: "Each build", each: "each build", plural: "builds" },
};

/**
 * The size of one kind of agent, as Codespaces offers machine types: Auto, which follows the
 * limits and says what it gives now, then the named sizes, each disabled with why where its memory
 * doesn't fit `limits`, or saying how many vCPUs it runs with where they are held to fewer (see
 * `sizeNote`). Native radios, so the arrow keys move the choice and skip a size that can't be
 * chosen. A chosen size the limits hold to less stays chosen, and the words under it say what each
 * agent gets instead. A teammate reads it.
 */
function AgentSizes(
	{ kind, choice, limits, multiVcpu, disabled, onChoose }: {
		kind: AgentKind;
		choice: AgentSizeChoice | undefined;
		limits: Limits;
		multiVcpu: boolean;
		disabled: boolean;
		onChoose: (choice: AgentSizeChoice | undefined) => void;
	},
) {
	let headingId = useId();
	let name = useId();
	let { heading, each } = KINDS[kind];
	let chosen = choice ? namedSize(choice) : undefined;
	let gets = agentSize(limits, multiVcpu, choice);
	let summary = !chosen || sameSize(gets, chosen)
		? undefined
		: agentSizeFits(chosen, limits) && chosen.processors <= limits.cpus
		? `${capitalized(each)} gets ${
			sizeWords(gets)
		} until chopin on this machine can give more vCPUs.`
		: `${chosen.name} doesn't fit these limits, so ${each} gets ${sizeWords(gets)}.`;
	return (
		<div className="machine-sizes">
			<span className="machine-sizes-heading" id={headingId}>{heading}</span>
			<div aria-labelledby={headingId} className="machine-sizes-grid" role="radiogroup">
				<label className="machine-size">
					<input
						checked={!choice}
						className="machine-size-input"
						disabled={disabled}
						name={name}
						onChange={() => onChoose(undefined)}
						type="radio"
					/>
					<span className="machine-size-name">Auto</span>
					<span className="machine-size-detail">{sizeWords(agentSize(limits, multiVcpu))}</span>
				</label>
				{AGENT_SIZES.map(size => {
					let note = sizeNote(size, limits, multiVcpu);
					return (
						<label
							className="machine-size"
							data-unfit={note?.unfit ? "" : undefined}
							key={size.name}
						>
							<input
								checked={chosen === size}
								className="machine-size-input"
								disabled={disabled || !!note?.unfit}
								name={name}
								onChange={() =>
									onChoose({ processors: size.processors, memoryMib: size.memoryMib })}
								type="radio"
							/>
							<span className="machine-size-name">{size.name}</span>
							<span className="machine-size-detail">{sizeWords(size)}</span>
							{note && <span className="machine-size-note">{note.words}</span>}
						</label>
					);
				})}
			</div>
			{summary && <p className="machines-secondary">{summary}</p>}
		</div>
	);
}

/**
 * How many builds the machine runs at once: a slider from 1 to `BUILDS_MAX`, and Auto, which
 * follows the limits and the size of each build. The slider shows Auto's count until it is moved,
 * which chooses that many; checking Auto again lets the count follow the limits. A teammate reads
 * it.
 */
function BuildsAtOnce(
	{ draft, multiVcpu, disabled, onChange }: {
		draft: ResourcesDraft;
		multiVcpu: boolean;
		disabled: boolean;
		onChange: (draft: ResourcesDraft) => void;
	},
) {
	let headingId = useId();
	let count = buildsShown(draft, multiVcpu);
	let choose = (builds: number | undefined) => {
		let { builds: _, ...rest } = draft;
		onChange({ ...rest, ...builds === undefined ? {} : { builds } });
	};
	return (
		<div className="machine-builds">
			<div className="machine-resources-row">
				<span className="machine-sizes-heading" id={headingId}>Builds at once</span>
				<span className="machine-resources-value">{buildsWords(count)}</span>
			</div>
			<Slider
				aria-labelledby={headingId}
				disabled={disabled}
				max={BUILDS_MAX}
				min={1}
				onValueChange={choose}
				value={count}
				valueText={buildsWords}
			/>
			<label className="machine-builds-auto">
				<input
					checked={draft.builds === undefined}
					className="choice-control size-4 shrink-0"
					disabled={disabled}
					onChange={event => choose(event.currentTarget.checked ? undefined : count)}
					type="checkbox"
				/>
				Auto, as many as these limits hold
			</label>
			<span className="machines-secondary">More builds wait, and each starts as one finishes.</span>
		</div>
	);
}

function capitalized(words: string) {
	return words.charAt(0).toUpperCase() + words.slice(1);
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

/** What is saved for a machine, as the section shows it before anything is moved. */
function savedDraft(resources: Resources): ResourcesDraft {
	let { builds } = resources.saved;
	return {
		...limitsInForce(resources.saved, resources.host),
		...Object.fromEntries(
			AGENT_KINDS.flatMap(kind => resources.saved[kind] ? [[kind, resources.saved[kind]]] : []),
		),
		...(builds !== undefined ? { builds } : {}),
	};
}

/**
 * A machine's settings: its name, then a CPU limit and a memory limit its agents share, beside the
 * host's size, as Docker Desktop's Settings > Resources > Advanced sets its VM, then the size of
 * each Planner and each build, as Codespaces offers machine types. Its owner changes them and saves
 * them together; a teammate it is shared with reads them. A machine whose connector hasn't said how
 * big it is shows a note to update chopin in place of its limits.
 */
export function MachineSettings(
	{ machine, owner }: { machine: Machine | TeammateMachine; owner?: string },
) {
	let headingId = useId();
	let nameId = useId();
	let nameHelpId = useId();
	let [label, setLabel] = useState<string>();
	let [draft, setDraft] = useState<ResourcesDraft>();
	let [busy, setBusy] = useState(false);
	let [failed, setFailed] = useState<string>();
	let own = isTeammate(machine) ? undefined : machine;
	let resources = machine.resources;
	// One line of at most 64 characters, as the server takes it; the field holds to the length.
	let name = (label ?? machine.label).trim();
	let renamed = name !== machine.label;
	let saved = resources && savedDraft(resources);
	let shown = draft ?? saved;
	let changed = !!saved && !!shown
		&& (shown.cpus !== saved.cpus || shown.memoryMib !== saved.memoryMib
			|| shown.builds !== saved.builds
			|| AGENT_KINDS.some(kind => !sameChoice(shown[kind], saved[kind])));
	let defaults = !!resources && !Object.keys(resources.saved).length && !changed;
	let path = `/api/connector/machines/${encodeURIComponent(machine.id)}`;
	let rename = async () => {
		try {
			let answer = await experimentRequest<{ label: string }>(`${path}/label`, { label: name });
			liveMachines.update(list =>
				list.map(item => item.id === machine.id ? { ...item, label: answer.label } : item)
			);
			setLabel(undefined);
			return true;
		} catch {
			setFailed(`Couldn't rename ${machine.label}. Check your connection, then try again.`);
			return false;
		}
	};
	let limit = async (limits: ResourceLimits) => {
		try {
			let answer = await experimentRequest<{ resources: Resources }>(`${path}/resources`, limits);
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
		}
	};
	/**
	 * Save what changed, the name first: a failure stops there and keeps what wasn't saved. A reset
	 * puts the limits and sizes back to their defaults and leaves the name as it is.
	 */
	let save = async (reset = false) => {
		if (busy) return;
		setBusy(true);
		setFailed(undefined);
		if (reset) await limit({});
		else if ((!renamed || await rename()) && resources && shown && changed) {
			await limit(limitsToSave(shown, resources));
		}
		setBusy(false);
	};
	return (
		<section aria-labelledby={headingId} className="machine-settings">
			<h2 className="machine-settings-heading" id={headingId}>Settings</h2>
			<form
				className="machine-settings-form"
				onSubmit={event => {
					event.preventDefault();
					if (own && name && (renamed || changed)) void save();
				}}
			>
				<div className="machine-settings-name">
					<label htmlFor={nameId}>Name</label>
					<input
						aria-describedby={own ? nameHelpId : undefined}
						autoComplete="off"
						className="field"
						disabled={!own || busy}
						id={nameId}
						maxLength={64}
						onChange={event => setLabel(event.currentTarget.value)}
						spellCheck={false}
						value={label ?? machine.label}
					/>
					{own && (
						<span className="machines-secondary" id={nameHelpId}>
							Shown in Chopin and in{" "}
							<code>chopin status</code>, up to 64 characters. The machine keeps its hostname.
						</span>
					)}
				</div>
				{resources && saved && shown
					? (
						<ResourceFields
							disabled={!own || busy}
							onChange={setDraft}
							own={!!own}
							owner={owner}
							resources={resources}
							saved={saved}
							shown={shown}
						/>
					)
					: (
						<p className="machines-secondary">
							{own
								? (
									<>
										Update chopin on this machine to set the CPUs and memory its agents can use:
										{" "}
										<code>chopin update</code>
									</>
								)
								: `${owner ?? "Its owner"} needs to update chopin on it to set its resources.`}
						</p>
					)}
				{own
					? (
						<div className="machine-settings-actions">
							{resources && (
								<button
									className="btn btn-md btn-secondary"
									disabled={busy || defaults}
									onClick={() => void save(true)}
									type="button"
								>
									Reset to defaults
								</button>
							)}
							<button
								className="btn btn-md btn-primary"
								disabled={busy || !name || !(renamed || changed)}
								type="submit"
							>
								{busy ? "Saving…" : "Save"}
							</button>
						</div>
					)
					: (
						<p className="machines-secondary">
							Only {owner ?? "its owner"} can change these.
						</p>
					)}
				{failed && <TerminalAlert className="text-sm text-destructive-ink">{failed}</TerminalAlert>}
			</form>
		</section>
	);
}

/**
 * The limits and sizes as `shown`, which their owner moves and a teammate reads, then what the
 * machine's connector still applies where it hasn't taken up what is `saved`, and what it can't do.
 */
function ResourceFields(
	{ disabled, onChange, own, owner, resources, saved, shown }: {
		disabled: boolean;
		onChange: (draft: ResourcesDraft) => void;
		own: boolean;
		owner: string | undefined;
		resources: Resources;
		saved: ResourcesDraft;
		shown: ResourcesDraft;
	},
) {
	let cpuId = useId();
	let memoryId = useId();
	let { host, applied } = resources;
	let range = limitRanges(host);
	// What its connector still applies, where it hasn't taken up the saved limits or sizes yet.
	let inUse = applied && (applied.cpus !== saved.cpus || applied.memoryMib !== saved.memoryMib)
		? applied
		: undefined;
	let sizesInUse = applied?.sizes && !inUse
		? AGENT_KINDS.filter(kind =>
			!sameSize(applied.sizes![kind], agentSize(saved, host.multiVcpu, saved[kind]))
		)
		: [];
	// How many builds its connector runs now, where it hasn't taken up what is saved yet.
	let buildsInUse = applied?.builds !== undefined
			&& applied.builds !== buildsShown(saved, host.multiVcpu)
		? applied.builds
		: undefined;
	let updated = own
		? (
			<>
				until chopin on this machine is updated: <code>chopin update</code>
			</>
		)
		: `until ${owner ?? "its owner"} updates chopin on it.`;
	return (
		<>
			<div className="machine-resources-limit">
				<div className="machine-resources-row">
					<span id={cpuId}>CPU limit</span>
					<span className="machine-resources-value">{cpuWords(shown.cpus)}</span>
				</div>
				{range.cpus.max > range.cpus.min && (
					<Slider
						aria-labelledby={cpuId}
						disabled={disabled}
						max={range.cpus.max}
						min={range.cpus.min}
						onValueChange={cpus => onChange({ ...shown, cpus })}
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
						disabled={disabled}
						max={range.memoryMib.max / MIB_PER_GIB}
						min={range.memoryMib.min / MIB_PER_GIB}
						onValueChange={gib => onChange({ ...shown, memoryMib: gib * MIB_PER_GIB })}
						value={shown.memoryMib / MIB_PER_GIB}
						valueText={gib => gibWords(gib * MIB_PER_GIB)}
					/>
				)}
				<span className="machines-secondary">
					This machine has {gibWords(host.memoryMib)} of memory
				</span>
			</div>
			{AGENT_KINDS.map(kind => (
				<AgentSizes
					choice={shown[kind]}
					disabled={disabled}
					key={kind}
					kind={kind}
					limits={shown}
					multiVcpu={host.multiVcpu}
					onChoose={choice => {
						let { [kind]: _, ...rest } = shown;
						onChange({ ...rest, ...choice ? { [kind]: choice } : {} });
					}}
				/>
			))}
			<BuildsAtOnce
				disabled={disabled}
				draft={shown}
				multiVcpu={host.multiVcpu}
				onChange={onChange}
			/>
			<p className="machines-secondary">Applies to agents started from now on.</p>
			{inUse && (
				<p className="machines-secondary">
					Agents start with {cpuWords(inUse.cpus)} and {gibWords(inUse.memoryMib)}{" "}
					until chopin on this machine picks up the change.
				</p>
			)}
			{sizesInUse.length > 0 && (
				<p className="machines-secondary">
					{sizesInUse.map((kind, at) =>
						`${at ? " and " : ""}${KINDS[kind].plural} start with ${
							sizeWords(applied!.sizes![kind])
						}`
					).join("")} until chopin on this machine picks up the change.
				</p>
			)}
			{buildsInUse !== undefined && !inUse && (
				<p className="machines-secondary">
					{buildsWords(buildsInUse)} run at once until chopin on this machine picks up the change.
				</p>
			)}
			{applied && !applied.sizes && (
				<p className="machines-secondary">
					{applied.builds === undefined
						? "Every agent gets the Auto size, and builds run one at a time, "
						: "Every agent gets the Auto size "}
					{updated}
				</p>
			)}
			{applied?.sizes && applied.builds === undefined && (
				<p className="machines-secondary">Builds run one at a time {updated}</p>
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
		</>
	);
}
