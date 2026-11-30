import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { safeSessionStorage } from "@chopin/editor/browser-storage";
import { useTransitionPresence } from "@chopin/editor/transition-presence";
import { usePhoneWidth } from "@chopin/editor/pointer";
import {
	ArrowUpIcon,
	ChevronIcon,
	CloseIcon,
	CloudIcon,
	CopyIcon,
	MachineIcon,
	PencilIcon,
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
import { FavoriteStar } from "../favorite-star";
import { IconButton } from "../icon-button";
import { allMachines, isTeammate, updateAvailable } from "../machine-summary";
import { motionImmediately } from "../motion-input";
import { NavigationDialog } from "../navigation-dialog";
import { TerminalAlert } from "../terminal-alert";
import { experimentRequest } from "./api";
import { MachineResources } from "./machine-resources";
import {
	DisconnectMachineDialog,
	goTo,
	MachineActions,
	MachinesLoading,
	MachinesProblem,
} from "./machines";
import { pairCommand, UPDATE_COMMAND } from "./setup-commands";

import type { ReactNode } from "react";
import type { Machine, TeammateMachine } from "../machine-summary";

/** A row of the list: one of the person's own machines, or a teammate's shared with them. */
type Listed = Machine | TeammateMachine;
import type { NavigationDialogMotion } from "../navigation-dialog";
import type { CopyItem, Owner, useMachines } from "./machines";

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

/** What sharing a machine with teammates does, as the switch's tooltip and the phone row say. */
export const SHARE_DETAIL =
	"Teammates see this machine in their list and can choose it for a document or make it their "
	+ "default. That document's replies, builds and runs then happen here, as you, with your GitHub "
	+ "account, in repositories you can push to; replies also happen here on Default machine when "
	+ "its creator has no machine of their own. Rebuilds and prototypes Chopin starts by itself "
	+ "stay yours. Turned off, a teammate's reply or build finishes the work it is on first.";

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
	return (
		<span className="machines-stack">
			<button
				aria-checked={shared}
				aria-describedby={finishing ? finishingId : undefined}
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
			{finishing && <span className="machines-secondary" id={finishingId}>{finishing}</span>}
		</span>
	);
}

/**
 * What a machine that stopped being shared still does for teammates: their Planners keep going
 * until their current work finishes. Undefined once none does.
 */
export function finishingWords(machine: Pick<Machine, "finishing">): string | undefined {
	let count = machine.finishing ?? 0;
	return count ? `Finishing ${count} teammate document${count === 1 ? "" : "s"}` : undefined;
}

function copiesFor(machine: Machine, recommended: string | null): CopyItem[] {
	return [
		...(updateAvailable(machine.version, recommended)
			? [{ label: "Copy update command", command: UPDATE_COMMAND }]
			: []),
		...(machine.reauthorize
			? [{ label: "Copy pair command", command: pairCommand(machine.label) }]
			: []),
	];
}

/**
 * Edit a machine's name: shown in Chopin and by `chopin status`. One line of at most 64
 * characters, as the server takes it.
 */
function RenameMachineDialog(
	{ machine, motion, onDismiss, onRenamed }: {
		machine: Machine;
		motion: NavigationDialogMotion;
		onDismiss: () => void;
		onRenamed: (label: string) => void;
	},
) {
	let field = useRef<HTMLInputElement>(null);
	let fieldId = useId();
	let helpId = useId();
	let [label, setLabel] = useState(machine.label);
	let [busy, setBusy] = useState(false);
	let [failed, setFailed] = useState(false);
	let trimmed = label.trim();
	let dismiss = () => {
		if (!busy) onDismiss();
	};
	async function save() {
		if (busy || !trimmed) return;
		setBusy(true);
		setFailed(false);
		try {
			let result = await experimentRequest<{ label: string }>(
				`/api/connector/machines/${encodeURIComponent(machine.id)}/label`,
				{ label: trimmed },
			);
			onRenamed(result.label);
		} catch {
			setFailed(true);
			setBusy(false);
		}
	}
	return (
		<NavigationDialog
			className="machines-rename-dialog"
			initialFocus={field}
			motion={motion}
			onDismiss={dismiss}
			title={`Edit machine name for ${machine.label}`}
		>
			<span className="machines-dialog-close">
				<IconButton aria-label="Close" data-tooltip="Close" onClick={dismiss}>
					<CloseIcon aria-hidden="true" />
				</IconButton>
			</span>
			<form
				className="machines-dialog-body"
				onSubmit={event => {
					event.preventDefault();
					void save();
				}}
			>
				<p className="machines-dialog-lead">This name is shown in Chopin and in chopin status.</p>
				<div className="machines-rename-field">
					<label className="font-medium text-text-primary" htmlFor={fieldId}>Machine name</label>
					<input
						aria-describedby={helpId}
						autoComplete="off"
						className="field"
						disabled={busy}
						id={fieldId}
						maxLength={64}
						onChange={event => setLabel(event.currentTarget.value)}
						ref={field}
						spellCheck={false}
						value={label}
					/>
					<p className="machines-detail" id={helpId}>
						One line, up to 64 characters. The machine keeps its hostname.
					</p>
				</div>
				{failed && (
					<TerminalAlert className="text-sm text-destructive-ink">
						Couldn't rename {machine.label}. Check your connection, then try again.
					</TerminalAlert>
				)}
				<div className="flex justify-end gap-2">
					<button
						className="btn btn-md btn-secondary"
						disabled={busy}
						onClick={dismiss}
						type="button"
					>
						Cancel
					</button>
					<button
						className="btn btn-md btn-primary"
						disabled={busy || !trimmed || trimmed === machine.label}
						type="submit"
					>
						{busy ? "Updating…" : "Update name"}
					</button>
				</div>
			</form>
		</NavigationDialog>
	);
}

/** The rename and disconnect dialogs a list or detail view opens, and how they end. */
function useMachineDialogs(machines: ReturnType<typeof useMachines>, onDisconnected?: () => void) {
	let [renaming, setRenaming] = useState<Machine>();
	let [confirming, setConfirming] = useState<Machine>();
	let rename = useTransitionPresence(renaming, 150, motionImmediately());
	let disconnect = useTransitionPresence(confirming, 150, motionImmediately());
	let dialogs = (
		<>
			{rename.phase !== "closed" && (
				<RenameMachineDialog
					machine={rename.value}
					motion={rename}
					onDismiss={() => setRenaming(undefined)}
					onRenamed={() => {
						setRenaming(undefined);
						machines.retry();
					}}
				/>
			)}
			{disconnect.phase !== "closed" && (
				<DisconnectMachineDialog
					machine={disconnect.value}
					motion={disconnect}
					onDisconnected={() => {
						machines.forget(disconnect.value.id);
						setConfirming(undefined);
						onDisconnected?.();
					}}
					onDismiss={() => setConfirming(undefined)}
				/>
			)}
		</>
	);
	return { dialogs, rename: setRenaming, disconnect: setConfirming };
}

/**
 * The desktop table, as Tailscale's: machine, owner, host, version, agent, shared, last seen, and
 * actions. A machine is its name and badges alone: it serves every repository its owner can push
 * to. A teammate's machine fills the columns it has the facts for, shows its switch on and out of
 * reach, and has no actions: only its owner changes it. The star, the person's default, is theirs.
 */
function MachineTable(
	{ labelledBy, list, owner, machines, onRename, onDisconnect }: {
		labelledBy: string;
		list: Listed[];
		owner: Owner | undefined;
		machines: ReturnType<typeof useMachines>;
		onRename: (machine: Machine) => void;
		onDisconnect: (machine: Machine) => void;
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
					<TableHead className="machines-actions-column">
						<span className="sr-only">Actions</span>
					</TableHead>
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
							<TableRow key={machine.id}>
								<TableCell>
									<span className="machines-stack">
										<span className="machines-name-line">
											<FavoriteStar
												favorite={machine.favorite}
												label={machine.label}
												onToggle={() => void machines.favor(machine.id, !machine.favorite)}
											/>
											<span className="machines-name" title={machine.label}>{machine.label}</span>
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
								<TableCell className="machines-actions-column">
									{own && (
										<MachineActions
											copies={copiesFor(own, machines.recommended)}
											machine={own}
											onDisconnect={() => onDisconnect(own)}
											onFavorite={() => void machines.favor(own.id, !own.favorite)}
											onRename={() => onRename(own)}
											onResources={() => goTo(`/machines?machine=${encodeURIComponent(own.id)}`)}
										/>
									)}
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
											goTo(`/machines?machine=${encodeURIComponent(machine.id)}`);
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
	let { dialogs, rename, disconnect } = useMachineDialogs(machines);
	let all = allMachines(machines);
	if (!all) {
		return machines.error
			? <MachinesProblem code={machines.error} onRetry={machines.retry} />
			: <MachinesLoading />;
	}
	if (!all.length) {
		return machines.error
			? <MachinesProblem code={machines.error} onRetry={machines.retry} />
			: null;
	}
	let list = all.filter(machine => machineMatches(machine, query, owner?.login));
	return (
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
				: (
					<MachineTable
						labelledBy={headingId}
						list={list}
						owner={owner}
						machines={machines}
						onDisconnect={disconnect}
						onRename={rename}
					/>
				)}
			{dialogs}
		</section>
	);
}

/**
 * One machine on a phone, at /machines?machine=<id>: its name and state, what it is, and its
 * actions as full-width rows. Back returns to the list where it was.
 */
export function MachineDetail(
	{ id, owner, machines }: {
		id: string;
		owner: Owner | undefined;
		machines: ReturnType<typeof useMachines>;
	},
) {
	let machine = allMachines(machines)?.find(value => value.id === id);
	let { dialogs, rename, disconnect } = useMachineDialogs(machines, () => goTo("/machines"));
	let [copied, setCopied] = useState<string>();
	useEffect(() => {
		if (!copied) return;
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
			<MachineResources machine={machine} owner={who?.login} />
			<ul aria-label={`Actions for ${machine.label}`} className="machines-detail-actions">
				{own && (
					<li>
						<button className="machines-row" onClick={() => rename(own)} type="button">
							<PencilIcon aria-hidden="true" size={16} />
							Edit machine name…
						</button>
					</li>
				)}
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
										: SHARE_DETAIL}
								</span>
							</span>
						</button>
					</li>
				)}
				{own && copiesFor(own, machines.recommended).map(item => (
					<li key={item.command}>
						<button
							className="machines-row"
							onClick={() =>
								navigator.clipboard.writeText(item.command).then(
									() => setCopied(item.command),
									() => {},
								)}
							type="button"
						>
							<CopyIcon />
							<span className="machines-row-text">
								{copied === item.command ? "Copied" : item.label}
								<code className="machines-secondary">{item.command}</code>
							</span>
						</button>
					</li>
				))}
				{own && (
					<li>
						<button
							className="machines-row"
							data-tone="destructive"
							onClick={() => disconnect(own)}
							type="button"
						>
							<CloseIcon aria-hidden="true" size={16} />
							Disconnect machine…
						</button>
					</li>
				)}
			</ul>
			{dialogs}
		</div>
	);
}
