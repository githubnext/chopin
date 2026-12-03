import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { safeSessionStorage } from "@chopin/editor/browser-storage";
import { useTransitionPresence } from "@chopin/editor/transition-presence";
import { usePhoneWidth } from "@chopin/editor/pointer";
import {
	ArrowUpIcon,
	CheckIcon,
	ChevronIcon,
	CloseIcon,
	CloudIcon,
	CopyIcon,
	MachineIcon,
	PlayIcon,
	SearchIcon,
	StarIcon,
	UsersIcon,
} from "@chopin/icons";
import {
	Badge,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@chopin/visuals";
import { sandboxSummary } from "@chopin/protocol/connector";
import { ago } from "../build-model";
import { ordinal } from "../chat/delivery";
import { FavoriteStar } from "../favorite-star";
import { allMachines, isTeammate, updateAvailable } from "../machine-summary";
import { motionImmediately } from "../motion-input";
import { MachineSettings } from "./machine-settings";
import { DisconnectMachineDialog, goTo, MachinesLoading, MachinesProblem } from "./machines";
import { pairCommand, UPDATE_COMMAND } from "./setup-commands";

import type { MouseEvent, ReactNode } from "react";
import type { Machine, MachineWork, PoolGroup, TeammateMachine } from "../machine-summary";

/** A row of the list: one of the person's own machines, or a teammate's shared with them. */
type Listed = Machine | TeammateMachine;
import type { Owner, useMachines } from "./machines";

export type MachineState = "connected" | "offline" | "reauthorize";

export function machineState(
	machine: Pick<Machine, "connected"> & { reauthorize?: boolean },
): MachineState {
	return machine.reauthorize ? "reauthorize" : machine.connected ? "connected" : "offline";
}

/**
 * Why a machine away from Chopin can't run its work, as its connector last said (it can't run
 * agents in microVMs, or its chopin is too old to), with the fix; undefined for any other.
 */
export function cannotRun(
	machine: Pick<Machine, "connected"> & { sandbox?: Machine["sandbox"] },
): { reason: string; fix?: string } | undefined {
	let report = machine.sandbox;
	return !machine.connected && report?.engine === "none" ? report : undefined;
}

/** What the dot means, in words: the status line beside it, and the dot's own name where alone. */
export function statusWords(
	machine: Pick<Machine, "connected" | "lastSeenAt"> & {
		reauthorize?: boolean;
		sandbox?: Machine["sandbox"];
	},
	now: number,
): string {
	let state = machineState(machine);
	if (state === "reauthorize") return "Needs reconnecting";
	if (state === "connected") return "Connected";
	if (cannotRun(machine)) return "Can't run work";
	return `Last seen ${ago(new Date(machine.lastSeenAt).toISOString(), now) ?? "a while ago"}`;
}

const OS: Record<string, string> = { linux: "Linux", darwin: "macOS", win32: "Windows" };

export function platformName(platform: Machine["platform"]): string | undefined {
	return platform ? `${OS[platform.os] ?? platform.os} ${platform.arch}` : undefined;
}

export function storeWords(store: Machine["store"]): string | undefined {
	if (!store) return undefined;
	if (store.state === "ready") return "Ready";
	if (store.state === "pending") return "Set up when it next connects";
	return `Couldn't be set up: ${store.reason}`;
}

function agentName(agent: Machine["agent"]): string | undefined {
	return agent ? [agent.name, agent.version].filter(Boolean).join(" ") : undefined;
}

/** Machines by kind, Local then Cloud, each in list order; a kind with none is left out. */
export function groupMachines<T extends Pick<Machine, "service">>(
	list: T[],
): { kind: "local" | "cloud"; machines: T[] }[] {
	let groups = [
		{ kind: "local" as const, machines: list.filter(machine => !machine.service) },
		{ kind: "cloud" as const, machines: list.filter(machine => machine.service) },
	];
	return groups.filter(group => group.machines.length);
}

const GROUP_LABEL = { local: "Local", cloud: "Cloud" } as const;

function GroupIcon({ kind }: { kind: "local" | "cloud" }) {
	let Icon = kind === "cloud" ? CloudIcon : MachineIcon;
	return <Icon aria-hidden="true" className="machines-group-icon" size={16} />;
}

/**
 * Whether a search finds the machine, by anything the list shows about it: its name, owner, host,
 * version, agent and system. A machine serves every repository its owner can push to, so no
 * repository identifies it. The owner is the person's own login, `login`, unless the machine is
 * a teammate's.
 */
export function machineMatches(machine: Listed, query: string, login: string | undefined) {
	let words = query.trim().toLowerCase();
	if (!words) return true;
	let own = isTeammate(machine) ? undefined : machine;
	return [
		machine.label,
		isTeammate(machine) ? machine.owner.login : login,
		machine.version,
		own?.hostname,
		agentName(own?.agent ?? null),
		platformName(own?.platform ?? null),
	].some(value => value?.toLowerCase().includes(words));
}

/** The owner's GitHub login, after their avatar where GitHub has one and it loads. */
function OwnerName({ owner }: { owner: Owner }) {
	let [broken, setBroken] = useState(false);
	return (
		<span className="machines-owner">
			{owner.avatarUrl && !broken && (
				<img
					alt=""
					className="machines-owner-avatar"
					height={16}
					onError={() => setBroken(true)}
					src={owner.avatarUrl}
					width={16}
				/>
			)}
			<span className="machines-truncate" title={owner.login}>{owner.login}</span>
		</span>
	);
}

/**
 * A machine's state as a small solid dot: success when connected, tertiary ink when not, warning
 * when it needs pairing again. Static; it changes as the list does. The words beside it say the
 * same, except where the dot stands alone, which names it with `label`. The sidebar's Machines
 * entry draws the same dot with the same class.
 */
export function StatusDot({ label, state }: { label?: string; state: MachineState }) {
	return label
		? <span aria-label={label} className="status-dot" data-state={state} role="img" />
		: <span aria-hidden="true" className="status-dot" data-state={state} />;
}

/**
 * The dot, then the state in quiet words, as the Last seen column shows it; for a machine that
 * can't run work, why and the fix, where its owner reads it to put it right.
 */
function Status(
	{ machine, now }: {
		machine: Pick<Machine, "connected" | "lastSeenAt"> & {
			reauthorize?: boolean;
			sandbox?: Machine["sandbox"];
		};
		now: number;
	},
) {
	let unable = cannotRun(machine);
	return (
		<span className="machines-status">
			<StatusDot state={machineState(machine)} />
			{statusWords(machine, now)}
			{unable && (
				<span className="machines-secondary">
					{unable.reason}
					{unable.fix && <code>{unable.fix}</code>}
				</span>
			)}
		</span>
	);
}

function Dash({ label }: { label: string }) {
	return (
		<span className="text-text-tertiary">
			<span aria-hidden="true">—</span>
			<span className="sr-only">{label}</span>
		</span>
	);
}

/** What an owner is told of a shared machine whose chopin can't run teammates' work apart yet. */
export const GUESTS_UPDATE = "Teammates' work won't run here until you update chopin.";

/** What sharing a machine with teammates does, as the switch's tooltip and the phone row say. */
export const SHARE_DETAIL =
	"Teammates see this machine in their list and can choose it for a document or make it their "
	+ "default. That document's replies, builds and runs then happen here, apart from your work, as "
	+ "the teammate who asked, with their own GitHub sign-in and AI accounts, never yours, in "
	+ "repositories you can push to too; replies also happen here on Default machine when its "
	+ "creator has no machine of their own. Rebuilds and prototypes Chopin starts by itself stay "
	+ "yours. Turned off, a teammate's reply or build finishes the work it is on first.";

/**
 * Whether teammates' documents may plan on a machine: a switch, named for the machine, that
 * changes at once and settles as the server says. On a teammate's machine it shows it shared, and
 * only its owner changes it.
 */
function ShareSwitch(
	{ machine, onChange }: { machine: Listed; onChange: (shared: boolean) => void },
) {
	let finishingId = useId();
	let shared = isTeammate(machine) || machine.shared;
	let finishing = !isTeammate(machine) && !machine.shared && finishingWords(machine);
	// Its owner is told why teammates' work doesn't run there yet.
	let note = finishing || (!isTeammate(machine) && machine.shared && machine.guestsUpdate
		? GUESTS_UPDATE
		: undefined);
	return (
		<span className="machines-stack">
			<button
				aria-checked={shared}
				aria-describedby={note ? finishingId : undefined}
				aria-label={`Share ${machine.label} with teammates`}
				className="machines-switch"
				data-tooltip={shared ? "Shared with teammates" : "Share with teammates"}
				disabled={isTeammate(machine)}
				onClick={() => onChange(!shared)}
				role="switch"
				type="button"
			>
				<span aria-hidden="true" className="machines-switch-thumb" />
			</button>
			{note && <span className="machines-secondary" id={finishingId}>{note}</span>}
		</span>
	);
}

/**
 * The server's pool, which every admitted person may use: how many of its machines are connected,
 * and what of the person's runs or waits there, with each one's place in the pool's line.
 */
export function PoolSection({ pool }: { pool: PoolGroup }) {
	let headingId = useId();
	return (
		<section aria-labelledby={headingId} className="machines-pool">
			<h2 className="machines-pool-title" id={headingId}>{pool.label}</h2>
			<p className="machines-secondary">{poolWords(pool)}</p>
			{pool.work.length > 0 && <WorkList work={pool.work} />}
		</section>
	);
}

/** What the pool is, in a sentence: how many of its machines are connected, and when it runs yours. */
export function poolWords(pool: Pick<PoolGroup, "machines" | "connected">): string {
	return `${pool.connected} of ${pool.machines} machine${pool.machines === 1 ? "" : "s"} `
		+ "connected. Your work runs here when you have no machine of your own, or choose it.";
}

/**
 * What runs on one of the person's machines: each launch's document, then what it is and for whom.
 * A teammate's document in a repository the person can no longer push to goes unnamed.
 */
function WorkList({ work }: { work: MachineWork[] }) {
	return (
		<ul className="machines-work">
			{work.map(item => (
				<li key={`${item.kind}:${item.id}`}>
					{item.document
						? <a href={item.document.url}>{item.document.title || "Untitled"}</a>
						: <span>A teammate's document</span>}
					<span className="machines-secondary">{workWords(item)}</span>
				</li>
			))}
		</ul>
	);
}

/** What a launch on the person's machine is, for whom, and its place in line while it waits. */
export function workWords(item: Pick<MachineWork, "kind" | "login" | "waiting">): string {
	let what = { build: "Build", investigation: "Investigation", planner: "Planner" }[item.kind];
	let whom = item.login ? ` for ${item.login}` : "";
	let place = item.waiting ? `, ${ordinal(item.waiting)} in line` : "";
	return `${what}${whom}${place}`;
}

/**
 * What a machine that stopped being shared still does for teammates: their Planners keep going
 * until their current work finishes. Undefined once none does.
 */
export function finishingWords(machine: Pick<Machine, "finishing">): string | undefined {
	let count = machine.finishing ?? 0;
	return count ? `Finishing ${count} teammate document${count === 1 ? "" : "s"}` : undefined;
}

/** An action on a machine's page that copies a command; it says Copied. */
type CopyItem = { label: string; command: string };

function copiesFor(machine: Machine, recommended: string | null): CopyItem[] {
	return [
		...(updateAvailable(machine.version, recommended) || machine.guestsUpdate
			? [{ label: "Copy update command", command: UPDATE_COMMAND }]
			: []),
		...(machine.reauthorize
			? [{ label: "Copy pair command", command: pairCommand(machine.label) }]
			: []),
	];
}

/** Where a machine's own page is: its facts, its settings and its actions. */
function machinePath(id: string) {
	return `/machines?machine=${encodeURIComponent(id)}`;
}

/**
 * A click anywhere on a machine's row opens the machine, as its name's link does, except on one of
 * the row's own controls, with a modifier key, which only the link takes, or to end a selection of
 * the row's text.
 */
function openRow(event: MouseEvent<HTMLTableRowElement>) {
	if (
		event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey
		|| event.shiftKey || event.altKey
	) return;
	let target = event.target;
	if (!(target instanceof Element) || target.closest("a, button, input, label, select")) return;
	if (String(window.getSelection() ?? "")) return;
	event.currentTarget.querySelector<HTMLAnchorElement>(".machines-name-link")?.click();
}

/**
 * The desktop table, as Tailscale's: machine, owner, host, version, agent, shared and last seen. A
 * machine is its name and badges alone: it serves every repository its owner can push to. Each row
 * opens its machine's page, as GitHub's and Vercel's lists do: its name is the link, the one stop
 * the keyboard makes on it, the rest of the row follows it, and a chevron ends it. A teammate's
 * machine fills the columns it has the facts for and shows its switch on and out of reach; its page
 * only reads. The star, the person's default, is theirs.
 */
function MachineTable(
	{ labelledBy, list, owner, machines }: {
		labelledBy: string;
		list: Listed[];
		owner: Owner | undefined;
		machines: ReturnType<typeof useMachines>;
	},
) {
	let now = Date.now();
	return (
		<Table aria-labelledby={labelledBy} className="machines-table" variant="contained">
			<TableHeader>
				<TableRow>
					<TableHead>Machine</TableHead>
					<TableHead>Owner</TableHead>
					<TableHead>Host</TableHead>
					<TableHead>Version</TableHead>
					<TableHead>Agent</TableHead>
					<TableHead className="machines-share-column">
						<span data-tooltip={SHARE_DETAIL} tabIndex={0}>Shared</span>
					</TableHead>
					<TableHead className="machines-status-column">Last seen</TableHead>
					<TableCell aria-hidden="true" className="machines-chevron-column" />
				</TableRow>
			</TableHeader>
			{!list.length && (
				<TableBody>
					<TableRow>
						<TableCell className="machines-empty" colSpan={8}>No machines match.</TableCell>
					</TableRow>
				</TableBody>
			)}
			{groupMachines(list).map(group => (
				<TableBody key={group.kind}>
					<TableRow>
						<TableHead className="machines-group-head" colSpan={8} scope="rowgroup">
							<span className="machines-group-title">
								<GroupIcon kind={group.kind} />
								{GROUP_LABEL[group.kind]}
							</span>
						</TableHead>
					</TableRow>
					{group.machines.map(machine => {
						let theirs = isTeammate(machine) ? machine : undefined;
						let own = isTeammate(machine) ? undefined : machine;
						let who = theirs?.owner ?? owner;
						return (
							<TableRow className="machines-table-row" key={machine.id} onClick={openRow}>
								<TableCell>
									<span className="machines-stack">
										<span className="machines-name-line">
											<FavoriteStar
												favorite={machine.favorite}
												label={machine.label}
												onToggle={() => void machines.favor(machine.id, !machine.favorite)}
											/>
											<a
												className="machines-name machines-name-link"
												href={machinePath(machine.id)}
												title={machine.label}
											>
												{machine.label}
											</a>
											{own?.autoRun && (
												<Badge
													icon={PlayIcon}
													label="Auto builds"
													size="sm"
													textSize="2xs"
													tone="success"
												/>
											)}
										</span>
										{own?.store?.state === "failed" && (
											<span className="machines-secondary">
												Sessions database couldn't be set up: {own.store.reason}
											</span>
										)}
									</span>
								</TableCell>
								<TableCell>
									<span className="machines-stack">
										{who ? <OwnerName owner={who} /> : <Dash label="Owner unknown" />}
									</span>
								</TableCell>
								<TableCell>
									<span className="machines-stack">
										{own?.hostname
											? <span>{own.hostname}</span>
											: <Dash label="Hostname unknown" />}
									</span>
								</TableCell>
								<TableCell>
									<span className="machines-stack">
										<span className="machines-version">
											{machine.version
												? <span className="tabular-nums">chopin {machine.version}</span>
												: <Dash label="Version unknown" />}
											{own && updateAvailable(own.version, machines.recommended) && (
												<Badge
													icon={ArrowUpIcon}
													label="Update"
													size="sm"
													textSize="2xs"
													tone="warning"
												/>
											)}
										</span>
										{own?.platform && (
											<span className="machines-secondary">{platformName(own.platform)}</span>
										)}
									</span>
								</TableCell>
								<TableCell>
									<span className="machines-stack">
										{own?.agent
											? <span>{agentName(own.agent)}</span>
											: <Dash label="Agent unknown" />}
										{own?.planner && <span className="machines-secondary">Can reply</span>}
									</span>
								</TableCell>
								<TableCell className="machines-share-column">
									<ShareSwitch
										machine={machine}
										onChange={shared => void machines.share(machine.id, shared)}
									/>
								</TableCell>
								<TableCell className="machines-status-column">
									<Status machine={machine} now={now} />
								</TableCell>
								<TableCell aria-hidden="true" className="machines-chevron-column">
									<span className="machines-chevron">
										<ChevronIcon className="machines-row-chevron" size={12} />
									</span>
								</TableCell>
							</TableRow>
						);
					})}
				</TableBody>
			))}
		</Table>
	);
}

/** Where the phone list was scrolled, so coming back from a machine finds it there. */
const SCROLL_KEY = "chopin:machines:scroll";

function page() {
	return document.querySelector<HTMLElement>(".machines-page");
}

/**
 * The phone list, as Tailscale's app: each machine a full-width row with its dot before its name,
 * a quiet second line, and a chevron to its own view.
 */
function MachineRows(
	{ list, owner, machines }: {
		list: Listed[];
		owner: Owner | undefined;
		machines: ReturnType<typeof useMachines>;
	},
) {
	let headingId = useId();
	let now = Date.now();
	let restored = useRef(false);
	useLayoutEffect(() => {
		if (restored.current || !list.length) return;
		restored.current = true;
		let top = Number(safeSessionStorage.getItem(SCROLL_KEY));
		if (top > 0) page()?.scrollTo({ top });
		safeSessionStorage.removeItem(SCROLL_KEY);
	}, [list.length]);
	return (
		<section aria-labelledby={headingId} className="machines-rows">
			<h3 className="machines-rows-heading" id={headingId}>
				{owner ? `@${owner.login}` : "Your machines"}
			</h3>
			{!list.length && <p className="machines-empty">No machines match.</p>}
			{groupMachines(list).map(group => (
				<div className="machines-rows-group" key={group.kind}>
					<h4 className="machines-group-title">
						<GroupIcon kind={group.kind} />
						{GROUP_LABEL[group.kind]}
					</h4>
					<ul>
						{group.machines.map(machine => {
							let state = machineState(machine);
							// Who owns it, where it runs and which chopin; its state is the dot's.
							let parts = [
								isTeammate(machine) ? machine.owner.login : owner?.login,
								isTeammate(machine) ? undefined : machine.hostname,
								machine.version && `chopin ${machine.version}`,
							].filter(Boolean);
							// Space, never a separator glyph, keeps the parts apart (see DESIGN.md).
							let detail = parts.length
								? parts.map((part, index) => (
									<span className="machines-detail-part" key={index}>
										{index > 0 && " "}
										{part}
									</span>
								))
								: statusWords(machine, now);
							return (
								<li className="machines-row-item" key={machine.id}>
									<FavoriteStar
										favorite={machine.favorite}
										label={machine.label}
										onToggle={() => void machines.favor(machine.id, !machine.favorite)}
										touch
									/>
									<button
										className="machines-row"
										onClick={() => {
											safeSessionStorage.setItem(SCROLL_KEY, String(page()?.scrollTop ?? 0));
											goTo(machinePath(machine.id));
										}}
										type="button"
									>
										<span className="machines-row-text">
											<span className="machines-row-name">
												<StatusDot label={statusWords(machine, now)} state={state} />
												<span className="machines-name" title={machine.label}>{machine.label}</span>
											</span>
											<span className="machines-secondary machines-truncate">{detail}</span>
										</span>
										<ChevronIcon aria-hidden="true" className="machines-row-chevron" size={12} />
									</button>
								</li>
							);
						})}
					</ul>
				</div>
			))}
		</section>
	);
}

/**
 * The machines the person can use, theirs and the ones teammates share with them: a search, how
 * many there are, then the table on a desktop or the list on a phone or a window as narrow as one,
 * and with none yet, nothing: the page's banner offers the first. The table asks again every few
 * seconds, so a machine appears as it connects.
 */
export function YourMachines(
	{ owner, machines }: {
		owner: Owner | undefined;
		machines: ReturnType<typeof useMachines>;
	},
) {
	let headingId = useId();
	let phone = usePhoneWidth();
	let [query, setQuery] = useState("");
	let all = allMachines(machines);
	if (!all) {
		return machines.error
			? <MachinesProblem code={machines.error} onRetry={machines.retry} />
			: <MachinesLoading />;
	}
	let pool = machines.pool && <PoolSection pool={machines.pool} />;
	if (!all.length) {
		return machines.error
			? <MachinesProblem code={machines.error} onRetry={machines.retry} />
			: pool ?? null;
	}
	let list = all.filter(machine => machineMatches(machine, query, owner?.login));
	return (
		<>
			{pool}
			<section aria-labelledby={headingId} className="machines-section">
				<h2 className="sr-only" id={headingId}>Your machines</h2>
				{machines.error && <MachinesProblem code={machines.error} onRetry={machines.retry} />}
				<label className="machines-search">
					<SearchIcon aria-hidden="true" className="machines-search-icon" size={16} />
					<span className="sr-only">Search machines</span>
					<input
						className="field"
						onChange={event => setQuery(event.currentTarget.value)}
						placeholder={phone ? "Search" : "Search by name, owner, host, version, agent…"}
						type="search"
						value={query}
					/>
				</label>
				{!phone && (
					<span className="machines-count">
						{query ? `${list.length} of ${all.length}` : all.length}{" "}
						machine{all.length === 1 ? "" : "s"}
					</span>
				)}
				{phone
					? <MachineRows list={list} machines={machines} owner={owner} />
					: <MachineTable labelledBy={headingId} list={list} machines={machines} owner={owner} />}
			</section>
		</>
	);
}

/**
 * One machine, at /machines?machine=<id>, as its row in the list opens it: what it is, its
 * settings, then its actions as full-width rows, the ones its owner takes in every state: favorite,
 * sharing, a command to copy where it needs updating or pairing again, and Disconnect, which asks
 * first. A teammate's machine reads its settings and offers its favorite. Back returns to the list.
 */
export function MachineDetail(
	{ id, owner, machines }: {
		id: string;
		owner: Owner | undefined;
		machines: ReturnType<typeof useMachines>;
	},
) {
	let machine = allMachines(machines)?.find(value => value.id === id);
	let [confirming, setConfirming] = useState<Machine>();
	let disconnect = useTransitionPresence(confirming, 150, motionImmediately());
	// A copied command says so for a moment; one the browser wouldn't copy is offered to select.
	let [copied, setCopied] = useState<{ command: string; ok: boolean }>();
	useEffect(() => {
		if (!copied?.ok) return;
		let timer = window.setTimeout(() => setCopied(undefined), 1500);
		return () => window.clearTimeout(timer);
	}, [copied]);
	if (!machines.machines) {
		return machines.error
			? <MachinesProblem code={machines.error} onRetry={machines.retry} />
			: <MachinesLoading />;
	}
	if (!machine) return <p className="machines-empty">This machine was removed.</p>;
	let now = Date.now();
	let own = isTeammate(machine) ? undefined : machine;
	let who = isTeammate(machine) ? machine.owner : owner;
	let facts: [string, ReactNode][] = [
		["Status", <Status key="status" machine={machine} now={now} />],
		["Owner", who && <OwnerName key="owner" owner={who} />],
		["Hostname", own?.hostname],
		["System", platformName(own?.platform ?? null)],
		[
			"Version",
			machine.version && (
				<span className="machines-version" key="version">
					chopin {machine.version}
					{own && updateAvailable(machine.version, machines.recommended) && (
						<Badge icon={ArrowUpIcon} label="Update available" size="sm" tone="warning" />
					)}
				</span>
			),
		],
		[
			"Agent",
			[agentName(own?.agent ?? null), own?.planner && "can reply"].filter(Boolean).join(", "),
		],
		[
			"Sandbox",
			own?.sandbox && (
				<span key="sandbox">
					{sandboxSummary(own.sandbox)}
					{own.sandbox.engine === "none" && own.sandbox.fix && (
						<code className="machines-secondary">{own.sandbox.fix}</code>
					)}
				</span>
			),
		],
		["Sessions database", storeWords(own?.store)],
		["Running", own?.work?.length ? <WorkList key="work" work={own.work} /> : undefined],
		[
			"Runs",
			[
				machine.service && "stays connected",
				own?.autoRun && "builds automatically",
				(isTeammate(machine) || own?.shared) && "runs teammates' work",
			].filter(Boolean).join(", "),
		],
	];
	return (
		<div className="machines-detail-view">
			<dl className="machines-facts">
				{facts.filter(([, value]) => value).map(([name, value]) => (
					<div key={name}>
						<dt>{name}</dt>
						<dd>{value}</dd>
					</div>
				))}
			</dl>
			<MachineSettings machine={machine} owner={who?.login} />
			<ul aria-label={`Actions for ${machine.label}`} className="machines-detail-actions">
				<li>
					<button
						aria-pressed={machine.favorite}
						className="machines-row"
						onClick={() => void machines.favor(machine.id, !machine.favorite)}
						type="button"
					>
						<StarIcon aria-hidden="true" filled={machine.favorite} size={16} />
						{machine.favorite ? "Remove favorite" : "Set as favorite"}
					</button>
				</li>
				{own && (
					<li>
						<button
							aria-pressed={own.shared}
							className="machines-row"
							onClick={() => void machines.share(own.id, !own.shared)}
							type="button"
						>
							<UsersIcon aria-hidden="true" size={16} />
							<span className="machines-row-text">
								{own.shared ? "Stop sharing with teammates" : "Share with teammates"}
								<span className="machines-secondary">
									{!own.shared && finishingWords(own)
										? `${finishingWords(own)}. Each stops when its current work finishes.`
										: own.shared && own.guestsUpdate
										? GUESTS_UPDATE
										: SHARE_DETAIL}
								</span>
							</span>
						</button>
					</li>
				)}
				{own && copiesFor(own, machines.recommended).map(item => {
					let state = copied?.command === item.command ? copied : undefined;
					return (
						<li key={item.command}>
							<button
								className="machines-row"
								onClick={() =>
									navigator.clipboard.writeText(item.command).then(
										() => setCopied({ command: item.command, ok: true }),
										() => setCopied({ command: item.command, ok: false }),
									)}
								type="button"
							>
								{state?.ok
									? <CheckIcon aria-hidden="true" className="machines-copyable-done" size={16} />
									: <CopyIcon />}
								<span className="machines-row-text">
									{state?.ok ? "Copied" : item.label}
									<code className="machines-secondary">
										{state && !state.ok ? `Select to copy: ${item.command}` : item.command}
									</code>
								</span>
							</button>
						</li>
					);
				})}
				{own && (
					<li>
						<button
							className="machines-row"
							data-tone="destructive"
							onClick={() => setConfirming(own)}
							type="button"
						>
							<CloseIcon aria-hidden="true" size={16} />
							Disconnect machine…
						</button>
					</li>
				)}
			</ul>
			{disconnect.phase !== "closed" && (
				<DisconnectMachineDialog
					machine={disconnect.value}
					motion={disconnect}
					onDisconnected={() => {
						machines.forget(disconnect.value.id);
						setConfirming(undefined);
						goTo("/machines");
					}}
					onDismiss={() => setConfirming(undefined)}
				/>
			)}
		</div>
	);
}
