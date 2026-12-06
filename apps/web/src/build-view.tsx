import { usePendingWork } from "@chopin/editor";
import { Face } from "@chopin/editor/face";
import { sentenceCase } from "./sentence-case";
import {
	CheckIcon,
	ClockIcon,
	LoaderIcon,
	MachineIcon,
	ProgressRingIcon,
	ServerIcon,
	WarningIcon,
} from "@chopin/icons";
import { Fragment, useEffect, useId, useState } from "react";
import { AI_ACCOUNTS_PATH, noAiAccountRun } from "@chopin/protocol/ai-credentials";
import { navigateTo } from "./chat/navigate";

import { BuildGlyph } from "./build-plan-button";
import {
	ago,
	attentionHint,
	blockerLabelled,
	blockerText,
	buildAgo,
	buildLabel,
	buildPhase,
	buildProgress,
	builtCount,
	builtDetail,
	endedCard,
	linkParts,
	liveTaskGroups,
	liveTaskState,
	planSourceLine,
	plural,
	pullRequestCommits,
	pullRequestNumber,
	taskRowName,
	taskStartsOpen,
	unfinishedReason,
} from "./build-model";
import {
	cancelBuildRequest,
	implementationEndpoint,
	implementationResponse as response,
	stopBuild,
} from "./build-start";
import { inlineText } from "./chat/inline-text";
import { InlineMarkdown, MessageMarkdown } from "./chat/markdown";
import { MachineGlyph } from "./machine-glyph";
import { MachineLightEdge } from "./machine-light-edge";
import { buildCardLight, useMachineLight } from "./machine-light";
import { SessionStatusView } from "./session-status-view";
import { PlanStateCard } from "./plan-state";
import { planStateLook } from "./plan-state-model";
import "./build-source.css";

import type { CSSProperties, ReactNode } from "react";
import type { BuildPlan } from "./build-plan-button";
import type { TaskState } from "./build-model";
import type { PlanState } from "./plan-state-model";
import type { MachineLightDrawn } from "./machine-light";
import type { SessionStatus } from "./session-status";
import type { Session } from "@chopin/protocol";
import type { BuildMachine, BuildRequest } from "@chopin/protocol/implementation";

/** What the status card says: a title and count, one line under it, and per-task progress. */
export type BuildCardLook = {
	title: string;
	count?: string;
	glyph?: ReactNode;
	detail?: ReactNode;
	/** What the coding agent says it is doing now, in place of `detail`. */
	activity?: string;
	/** Where the build's session stands while it waits for a machine, in place of `detail`. */
	placement?: SessionStatus;
	segments?: TaskState[];
	/** The light on the card's edge while its build waits for the document's machine to be ready. */
	light?: MachineLightDrawn;
};

/** The build's status card: its title and count, what the agent is doing, one segment per task, then `footer`. */
export function BuildStatusCard(
	{ card, announce, footer }: { card: BuildCardLook; announce: boolean; footer?: ReactNode },
) {
	return (
		<div className="build-card">
			{card.light && <MachineLightEdge drawn={card.light} />}
			<p aria-live={announce ? "polite" : undefined} className="build-card-top">
				{card.glyph}
				<span className="build-card-title">{card.title}</span>
				{card.count && <span className="build-card-count">{card.count}</span>}
			</p>
			{card.placement && !card.activity
				? (
					<div className="build-card-detail" data-build-card-placement="">
						<SessionStatusView density="line" status={card.placement} />
					</div>
				)
				: (card.activity ?? card.detail) && (
					<p className="build-card-detail">
						{card.activity
							? (
								<span aria-live="polite" className="build-card-ticker" key={card.activity}>
									{card.activity}
								</span>
							)
							: typeof card.detail === "string"
							? <span className="build-card-ticker" key={card.detail}>{card.detail}</span>
							: card.detail}
					</p>
				)}
			{card.segments && card.segments.length > 0 && (
				<div
					aria-hidden="true"
					className="build-card-segments"
					style={{ "--build-segments": card.segments.length } as CSSProperties}
				>
					{card.segments.map((state, index) => <span data-state={state} key={index} />)}
				</div>
			)}
			{footer}
		</div>
	);
}

function CardSpinner() {
	return (
		<span aria-hidden="true" className="build-glyph">
			<LoaderIcon aria-hidden="true" className="build-glyph-quiet build-card-spin" />
		</span>
	);
}

/**
 * The machine a build runs on, as everyone sees it. Only its starter is told whether it is
 * online, so the state dot shows only for them.
 */
function MachineLabel({ machine }: { machine: BuildMachine }) {
	let Icon = machine.service ? ServerIcon : MachineIcon;
	return (
		<span
			className="build-card-machine"
			title={machine.connected === false
				? `${machine.label} is offline`
				: machine.owner
				? `${machine.label}, ${machine.owner}'s machine`
				: undefined}
		>
			{machine.connected === undefined
				? (
					<span aria-hidden="true" className="machine-glyph">
						<Icon size={16} />
					</span>
				)
				: (
					<MachineGlyph
						machine={{ service: machine.service, connected: machine.connected, reauthorize: false }}
					/>
				)}
			<span className="build-card-machine-name">{machine.label}</span>
		</span>
	);
}

/**
 * The build's status and its tasks. Build only reads: the header's Build plan
 * and capsule start and retry builds, so opening this view never starts one.
 * It keeps the recoveries that need its context, such as Return to planning.
 */
export function BuildView(
	{
		active,
		build,
		canEdit,
		comments,
		onPlanAction,
		onPlanExplain,
		onShowDocument,
		placement,
		runner,
		room,
		userId,
	}: {
		active: boolean;
		build: BuildPlan;
		/** Where the document's session stands while a build waits for a machine. */
		placement?: SessionStatus;
		/**
		 * How far the document's machine has come (`session:runner`, as the room said since the
		 * socket last connected), whether the room is connected now, and the build this page started
		 * (`requested`), whose queued card alone the light follows. The light adds no OS mark: the
		 * document's machine is its Planner's.
		 */
		runner?: { phase: Session.Runner["phase"]; connected: boolean; requested?: string };
		canEdit: boolean;
		/** Accepted comments the document has not yet taken in. */
		comments: number;
		/** A member asks to mark the plan ready or convert it to a draft; the page confirms it. */
		onPlanAction?: (state: PlanState) => void;
		/** A member pressed a plan action that waits, such as Convert to draft while a build runs. */
		onPlanExplain?: (reason: string) => void;
		onShowDocument: () => void;
		room: string;
		userId: string;
	},
) {
	let { look, snapshot, loadError } = build;
	let [actionError, setActionError] = useState<string>();
	let [busy, setBusy] = useState(false);
	let [stopping, setStopping] = useState(false);
	let [returning, setReturning] = useState(false);
	let [reason, setReason] = useState("");
	usePendingWork(returning && reason.trim() !== "");
	let [open, setOpen] = useState<Record<string, boolean>>({});
	let [linked, setLinked] = useState<string>();
	let [now, setNow] = useState(() => Date.now());
	let sinceHeading = useId();
	let endpoint = implementationEndpoint(room);
	let phase = buildPhase(snapshot);
	let progress = buildProgress(snapshot);
	let activeBuild = [snapshot?.live?.rebuild, snapshot?.build].find(item =>
		item && ["queued", "starting", "running"].includes(item.state)
	);
	// A queued build's card takes the composer's light while the machine is on its way; its
	// placement line, or Queued, says it in words.
	let light = useMachineLight(
		buildCardLight({
			phase: runner?.phase,
			build: activeBuild?.state === "queued" && look.kind !== "building"
				? undefined
				: activeBuild?.state,
			tone: placement?.tone,
			connected: !!runner?.connected,
			asked: runner?.requested !== undefined && activeBuild?.id === runner.requested,
		}),
	);

	let pending = phase.kind === "building" || phase.kind === "live";
	useEffect(() => {
		if (!pending || !active) return;
		setNow(Date.now());
		let timer = window.setInterval(() => setNow(Date.now()), 30_000);
		return () => window.clearInterval(timer);
	}, [pending, active]);

	useEffect(() => {
		let follow = () => {
			if (!location.hash.startsWith("#task-")) return;
			let id = location.hash.slice("#task-".length);
			setLinked(id);
			setOpen(current => ({ ...current, [id]: true }));
		};
		follow();
		addEventListener("hashchange", follow);
		return () => removeEventListener("hashchange", follow);
	}, []);

	let graphNumber = snapshot?.graph?.number;
	useEffect(() => {
		if (!active || !linked || graphNumber === undefined) return;
		requestAnimationFrame(() => {
			document.getElementById(`task-${linked}`)?.scrollIntoView({ block: "nearest" });
		});
	}, [active, linked, graphNumber]);

	let returnToPlanning = async () => {
		if (!snapshot?.build || busy) return;
		setBusy(true);
		setActionError(undefined);
		try {
			await response(
				await fetch(`${endpoint}/revise`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ buildId: snapshot.build.id, reason }),
				}),
			);
			setReason("");
			setReturning(false);
			build.reload();
		} catch (error) {
			setActionError(sentenceCase(error instanceof Error ? error.message : "Return failed"));
		} finally {
			setBusy(false);
		}
	};

	// A living document lists its first build's tasks and every rebuild's after them.
	let tasks = phase.kind === "live"
		? snapshot?.live?.tasks ?? []
		: snapshot?.graph?.definition.tasks ?? [];
	let staleTasks = phase.kind === "drafting" && tasks.length > 0;
	let breaking = look.kind === "tasks" && phase.kind !== "review";
	let showTasks = tasks.length > 0 && phase.kind !== "loading" && !breaking
		&& !(phase.kind === "blocked" && phase.stale)
		&& !(phase.kind === "drafting" && !staleTasks);

	let outstanding = new Set(snapshot?.live?.outstandingTasks?.map(task => task.id));
	let rebuilding = phase.kind === "live" && phase.sync.kind === "building";
	let reportFor = (task: (typeof tasks)[number]) =>
		phase.kind === "live"
			? snapshot?.live?.tasks.find(item => item.id === task.id)?.progress
			: progress?.tasks.find(item => item.id === task.id);
	let stateFor = (task: (typeof tasks)[number], report = reportFor(task)): TaskState =>
		phase.kind === "live"
			? liveTaskState(report?.state ?? "queued", outstanding.has(task.id), rebuilding)
			: report?.state ?? "queued";

	let planState = snapshot?.planState;
	// A build that runs holds Convert to draft; only its starter may stop it.
	let planLook = planState && snapshot
		? planStateLook(
			planState,
			snapshot.planRevision,
			now,
			canEdit,
			activeBuild ? { stoppable: activeBuild.user === userId } : undefined,
		)
		: undefined;

	let action: ReactNode;
	function statusCard(): BuildCardLook {
		if (look.kind === "plan") {
			// A draft plan: the card above says why, and Build plan waits for it to be marked ready.
			if (phase.kind === "blocked" && planLook?.state === "draft" && !phase.comments) {
				return {
					title: "Not built yet",
					glyph: <span aria-hidden="true" className="build-glyph-dot" />,
					detail: "Build plan starts once the plan is marked ready.",
				};
			}
			// Built before, now back in planning: Build plan in the header builds it again.
			if (phase.kind === "blocked") {
				return {
					title: "Waiting to build",
					glyph: <span aria-hidden="true" className="build-glyph-dot" data-tone="warning" />,
					detail: phase.comments
						? (
							<span className="build-blockers">
								<button className="build-link link" onClick={onShowDocument} type="button">
									{comments > 0
										? `Update the document for ${
											plural(comments, "accepted comment", "accepted comments")
										} first`
										: "Update the document for accepted comments first"}
								</button>
							</span>
						)
						: "This document can’t be built yet.",
				};
			}
			// Who stopped it, the task its agent blocked, or why it failed, as Chat's end line says.
			if (phase.kind === "drafting" && phase.draft === "returned" && snapshot) {
				return endedCard(snapshot);
			}
			// Build plan is the approval: pressing it approves these tasks and starts them.
			return {
				title: "Not built yet",
				...(phase.kind === "review"
					? {
						count: plural(tasks.length, "task", "tasks"),
						detail: "Build plan approves these tasks and builds them.",
					}
					: {}),
			};
		}
		// Kept until the session runs: where the session stands, when the page knows it.
		if (look.kind === "queued") {
			return {
				title: "Queued",
				glyph: (
					<span aria-hidden="true" className="build-glyph">
						<ClockIcon aria-hidden="true" className="build-glyph-quiet" />
					</span>
				),
				...(placement ? { placement } : {}),
				detail: look.tip,
			};
		}
		if (look.kind === "tasks") {
			return {
				title: "Preparing tasks",
				glyph: <CardSpinner />,
				detail: look.tip === "Breaking the document into tasks" ? undefined : look.tip,
			};
		}
		let states = tasks.map(task => stateFor(task));
		let done = states.filter(state => state === "completed").length;
		let count = tasks.length
			? `${done} of ${plural(tasks.length, "task", "tasks")}`
			: undefined;
		let base = { count, segments: states, activity: activeBuild?.activity?.text };
		if (look.kind === "building") {
			let queued = activeBuild?.state === "queued";
			return {
				...base,
				...(queued && placement ? { placement } : {}),
				title: stopping ? "Stopping" : queued ? "Queued" : "Building",
				glyph: queued
					? <CardSpinner />
					: (
						<span aria-hidden="true" className="build-glyph" data-live="">
							<ProgressRingIcon progress={Math.max(look.done / look.total, 0.08)} />
						</span>
					),
				detail: snapshot?.waitingForDocument || snapshot?.waitingForPrototype
					? look.tip
					: undefined,
			};
		}
		if (look.kind === "rebuilding") {
			return {
				...base,
				title: stopping ? "Stopping" : "Building changes",
				glyph: <CardSpinner />,
				detail: look.tip,
			};
		}
		if (look.kind === "built") {
			return {
				...base,
				title: "Built",
				count: builtCount(look),
				glyph: <CheckIcon aria-hidden="true" className="build-card-check" />,
				detail: builtDetail(snapshot),
			};
		}
		if (look.kind === "stopped" || look.kind === "failed") {
			return {
				...base,
				title: look.kind === "failed" && phase.kind === "live"
					? "Rebuild failed"
					: buildLabel(look),
				glyph: (
					<span aria-hidden="true" className="build-glyph">
						<WarningIcon aria-hidden="true" className="build-glyph-warning" />
					</span>
				),
				// A blocked row shows the blocker.
				detail: look.kind === "failed" && phase.kind === "live"
						&& phase.sync.kind === "needs-attention"
					? attentionHint(snapshot, true) ?? look.tip
					: look.tip,
			};
		}
		return {
			...base,
			title: buildLabel(look),
			glyph: <BuildGlyph look={look} />,
			detail: look.tip,
		};
	}

	let card = phase.kind === "loading" ? undefined : statusCard();
	if (card && light) card = { ...card, light };

	// The build the card's footer names: the one running, else the last that ran.
	let shown:
		| Pick<BuildRequest, "id" | "user" | "state" | "planSource"> & {
			createdAt?: string;
			finishedAt?: string;
		}
		| undefined = look.kind === "plan" || look.kind === "tasks"
			? undefined
			: activeBuild ?? (phase.kind === "live" && snapshot?.live
				? snapshot.live.rebuild
					?? (snapshot.build?.id === snapshot.live.buildId
						? snapshot.build
						: { id: snapshot.live.buildId, user: snapshot.live.user, state: "stopped" })
				: snapshot?.build);
	let login = shown && (
		shown.id === snapshot?.build?.id
			? snapshot.startedBy
			: shown.user === snapshot?.live?.user
			? snapshot.builtBy
			: undefined
	);
	let machine = shown && snapshot?.buildMachines?.[shown.id];
	let when = buildAgo(shown, now);
	let from = planSourceLine(shown);

	if (phase.kind === "stopped" && canEdit && !returning) {
		action = (
			<button
				className="btn btn-sm btn-outline shrink-0"
				onClick={() => setReturning(true)}
				type="button"
			>
				Return to planning
			</button>
		);
	}
	// A one-click Build plan waiting on a blocker, or kept until the session runs, can be given up here.
	if (
		phase.kind === "blocked" && canEdit && userId && snapshot?.buildRequested?.by === userId
		|| look.kind === "queued" && look.cancel && canEdit
	) {
		action = (
			<button
				className="btn btn-sm btn-outline shrink-0"
				onClick={() => {
					setActionError(undefined);
					(look.kind === "queued" ? build.cancel() : cancelBuildRequest(room)).then(
						() => build.reload(),
						error =>
							setActionError(
								sentenceCase(error instanceof Error ? error.message : "Cancel failed"),
							),
					);
				}}
				type="button"
			>
				Cancel build
			</button>
		);
	}
	if (activeBuild && canEdit && activeBuild.user === userId) {
		action = (
			<button
				aria-busy={stopping || undefined}
				aria-label="Stop build"
				className="btn btn-sm btn-ghost shrink-0"
				disabled={stopping}
				onClick={() => {
					setActionError(undefined);
					setStopping(true);
					stopBuild(room, activeBuild.id).then(
						() => build.reload(),
						error =>
							setActionError(sentenceCase(error instanceof Error ? error.message : "Stop failed")),
					).finally(() => setStopping(false));
				}}
				type="button"
			>
				{stopping
					? <LoaderIcon aria-hidden="true" className="build-card-spin" />
					: <span aria-hidden="true" className="build-card-stop" />}
				{stopping ? "Stopping" : "Stop"}
			</button>
		);
	}
	// A build that never started for want of an AI account of its starter's points its starter, and
	// only them, to where they add one.
	let unaccounted = [snapshot?.live?.rebuild, snapshot?.build].find(item =>
		item?.state === "failed" && noAiAccountRun(item.error)
	);
	if (!action && !activeBuild && unaccounted && unaccounted.user === userId) {
		action = (
			<a
				className="btn btn-sm btn-outline shrink-0"
				href={AI_ACCOUNTS_PATH}
				onClick={event => {
					if (
						event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey
					) return;
					event.preventDefault();
					navigateTo(AI_ACCOUNTS_PATH);
				}}
			>
				Open AI accounts
			</a>
		);
	}
	// A pull request shared by several tasks lists its commits under the first of them.
	let listed = new Set<string>();
	// A built document lists the tasks its later rebuilds added under their own heading.
	let groups = phase.kind === "live" ? liveTaskGroups(tasks) : { first: tasks, since: [] };
	let noChange = phase.kind === "live" ? [...(snapshot?.live?.noChange ?? [])].toReversed() : [];
	let renderTask = (task: (typeof tasks)[number]) => {
		let report = reportFor(task);
		let url = report?.pullRequest?.url;
		let commits = url && !listed.has(url) ? pullRequestCommits(snapshot, url) : [];
		if (url) listed.add(url);
		let state = stateFor(task, report);
		// A task the build left unfinished says why where a blocked one shows its blocker.
		let stopped = phase.kind === "live" && outstanding.has(task.id) && !report?.blocker
				&& state === "blocked"
			? unfinishedReason(report)
			: undefined;
		let expanded = open[task.id] ?? taskStartsOpen(state, linked === task.id);
		let after = task.dependsOn.map(id => tasks.find(item => item.id === id)?.title ?? id);
		let number = report?.pullRequest && pullRequestNumber(report.pullRequest.url);
		return (
			<li className="build-task" id={`task-${task.id}`} key={task.id}>
				<TaskRow
					after={after}
					expanded={expanded}
					onToggle={() => setOpen(current => ({ ...current, [task.id]: !expanded }))}
					pullRequest={report?.pullRequest && {
						...report.pullRequest,
						number,
					}}
					blocker={report?.blocker}
					commits={commits}
					stopped={stopped}
					summary={report?.state === "completed" ? report.summary : undefined}
					noChange={report?.state === "completed" ? report.noChange : undefined}
					now={now}
					state={state}
					task={task}
				/>
			</li>
		);
	};

	return (
		<div className="build-view">
			<div className="build-view-content" data-build-view-scroll="">
				{phase.kind === "loading" && (
					<p className="build-status-line">
						{loadError
							? <span className="text-destructive-ink">{sentenceCase(loadError)}</span>
							: <span className="sr-only">Loading tasks</span>}
					</p>
				)}
				{planLook && (
					<PlanStateCard look={planLook} onAction={onPlanAction} onExplain={onPlanExplain} />
				)}
				{card && (
					<BuildStatusCard
						announce={phase.kind !== "blocked"}
						card={card}
						footer={(login || machine || from || action) && (
							<footer className="build-card-foot">
								{login && shown && (
									<span className="build-card-person">
										<Face decorative handle={login} size={18} titled={false} />
										<span className="build-card-person-name">
											{shown.user === userId ? "You" : `@${login}`}
										</span>
										{/* Outside the live region, so a ticking clock is not announced. */}
										{when && (
											<span className="build-card-quiet">
												{look.kind === "built" ? `built ${when}` : when}
											</span>
										)}
									</span>
								)}
								{machine && <MachineLabel machine={machine} />}
								{from && (
									<span className="build-card-source" title={shown?.planSource?.commit}>
										{from}
									</span>
								)}
								<span className="flex-1" />
								{action}
							</footer>
						)}
					/>
				)}
				{phase.kind === "stopped" && returning && (
					<form
						className="build-return"
						onSubmit={event => {
							event.preventDefault();
							void returnToPlanning();
						}}
					>
						<label className="flex flex-col gap-1 text-sm">
							What needs to change?
							<textarea
								autoFocus
								className="field w-full"
								maxLength={2000}
								onChange={event => setReason(event.target.value)}
								required
								rows={3}
								value={reason}
							/>
						</label>
						<div className="flex gap-2">
							<button
								className="btn btn-md btn-primary"
								disabled={busy || !reason.trim()}
								type="submit"
							>
								Return to planning
							</button>
							<button
								className="btn btn-md btn-ghost"
								onClick={() => setReturning(false)}
								type="button"
							>
								Cancel
							</button>
						</div>
					</form>
				)}
				{build.rebuildError && (look.kind === "stale" || look.kind === "failed") && (
					<p className="m-0 mt-2 text-sm text-destructive-ink">{build.rebuildError}</p>
				)}
				{actionError && (
					<p className="m-0 mt-2 text-sm text-destructive-ink" role="alert">{actionError}</p>
				)}
				{(phase.kind === "loading" && !loadError || breaking && !staleTasks) && (
					<div aria-hidden="true" className="build-skeleton">
						{[0, 1, 2, 3, 4].map(index => <span key={index} />)}
					</div>
				)}
				{showTasks && (
					<ol aria-label="Tasks" className="build-tasks" data-stale={staleTasks || undefined}>
						{groups.first.map(renderTask)}
					</ol>
				)}
				{showTasks && (groups.since.length > 0 || noChange.length > 0) && (
					<section aria-labelledby={sinceHeading} className="build-since">
						<h2 className="build-since-heading" id={sinceHeading}>Since first build</h2>
						<ol className="build-tasks">
							{groups.since.map(renderTask)}
							{/* A rebuild that needed no code change still says what it checked. */}
							{noChange.map(item => (
								<li className="build-no-change" key={item.buildId}>
									<CheckIcon aria-hidden="true" className="build-status-icon" size={12} />
									<span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
										No code change needed{" "}
										<span className="build-status-detail">{item.summary}</span>
									</span>
									<span className="build-elapsed">{ago(item.at, now)}</span>
								</li>
							))}
						</ol>
					</section>
				)}
			</div>
		</div>
	);
}

function TaskRow(
	{
		after,
		blocker,
		commits,
		expanded,
		noChange,
		now,
		onToggle,
		pullRequest,
		state,
		stopped,
		summary,
		task,
	}: {
		after: string[];
		blocker?: string;
		commits: Array<{ sha: string; message: string; at: string }>;
		expanded: boolean;
		/** Why a finished task needed no code change, and what the agent checked to know. */
		noChange?: { reason: string; evidence: string };
		now: number;
		onToggle: () => void;
		pullRequest?: { url: string; state: "open" | "merged" | "closed"; number?: number };
		state: TaskState;
		/** Why a task the build left unfinished stopped. */
		stopped?: string;
		/** What a finished task did, in place of what finishing it required. */
		summary?: string;
		task: { id: string; title: string; goal: string; acceptance: string[] };
	},
) {
	let panel = useId();
	let reason = blocker && blockerText(blocker);
	return (
		<>
			<div className="build-task-head">
				<button
					aria-controls={panel}
					aria-expanded={expanded}
					aria-label={taskRowName(inlineText(task.title), state, !!noChange)}
					className="build-task-toggle"
					onClick={onToggle}
					type="button"
				>
					<span aria-hidden="true" className="build-task-dot" data-state={state} />
					<span className="build-task-title">
						<InlineMarkdown links={false} source={task.title} />
					</span>
				</button>
				{pullRequest && (
					<a
						aria-label={pullRequest.number
							? `Pull request #${pullRequest.number}, ${pullRequest.state}`
							: `Pull request, ${pullRequest.state}`}
						className="build-task-pr"
						data-state={pullRequest.state}
						href={pullRequest.url}
						rel="noreferrer"
						target="_blank"
					>
						{pullRequest.number ? `#${pullRequest.number}` : "PR"}
					</a>
				)}
				{!pullRequest && noChange && (
					<span aria-hidden="true" className="build-task-pr" data-state="no-change">
						No change needed
					</span>
				)}
			</div>
			<div className="build-task-fold" data-open={expanded || undefined} id={panel}>
				<div inert={!expanded}>
					<div className="build-task-detail">
						<p className="m-0">
							<InlineMarkdown source={task.goal} />
						</p>
						{summary && (
							<p className="build-task-summary">
								<InlineMarkdown source={summary} />
							</p>
						)}
						{noChange && (
							<>
								<p className="m-0">
									No change needed: <InlineMarkdown source={noChange.reason} />
								</p>
								<section aria-label="Evidence">
									<MessageMarkdown source={noChange.evidence} />
								</section>
							</>
						)}
						{!summary && task.acceptance.length > 0 && (
							<ul className="build-task-acceptance">
								{task.acceptance.map((item, index) => (
									<li key={index}>
										<InlineMarkdown source={item} />
									</li>
								))}
							</ul>
						)}
						{after.length > 0 && (
							<p className="m-0 text-text-tertiary">
								After {after.map((title, index) => (
									<Fragment key={index}>
										{index > 0 && ", "}
										<InlineMarkdown links={false} source={title} />
									</Fragment>
								))}
							</p>
						)}
						{reason && (
							<p className="build-task-blocker">
								{!blockerLabelled(reason) && "Blocked: "}
								<Linked text={reason} />
							</p>
						)}
						{stopped && (
							<p className="build-task-blocker">
								<Linked text={stopped} />
							</p>
						)}
						{pullRequest && commits.length > 0 && (
							<ul aria-label="Commits" className="build-task-commits">
								{commits.map(commit => (
									<li key={commit.sha}>
										<a
											className="build-task-sha"
											href={`${pullRequest.url}/commits/${commit.sha}`}
											rel="noreferrer"
											target="_blank"
										>
											{commit.sha.slice(0, 7)}
										</a>
										<span className="min-w-0 flex-1 truncate">{commit.message}</span>
										<span className="build-elapsed">{ago(commit.at, now)}</span>
									</li>
								))}
							</ul>
						)}
					</div>
				</div>
			</div>
		</>
	);
}

/** An agent's text with its links clickable, GitHub ones shortened to `owner/repo#N`. */
function Linked({ text }: { text: string }) {
	return linkParts(text).map((part, index) =>
		part.href
			? (
				<a href={part.href} key={index} rel="noreferrer" target="_blank">
					{part.text}
				</a>
			)
			: part.text
	);
}
