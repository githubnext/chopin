import { machineCapabilities } from "./capabilities";
import type { SandboxReport } from "@chopin/protocol/connector";
import { type WindowsSetupReport, windowsSetupWords } from "./windows-setup";
import { sandboxLabel } from "@chopin/protocol/connector";
import { type ConnectSettings, readConfig } from "./config";
import { machineGitHubCheck, machineLabel, machineToken, SELF } from "./machine";
import { CONNECTOR_HEADERS, jsonObject, refusal } from "./mcp";
import { logPath, type ServiceHost, type ServiceStatus, serviceStatus } from "./service";
import { githubRefusal } from "./told-chopin";
import { CONNECTOR_PROTOCOL, VERSION } from "./version";
import { clones } from "./checkouts";
import { IMAGE_BUILD } from "./images";
import {
	connectors,
	diskUsage,
	plannerDisks,
	processStart,
	runs,
	type SpareState,
	type StartFailure,
} from "./workspace";
import { shownText } from "./terminal-text";

/** Where the server origin came from: CHOPIN_URL, config.json, or Chopin's own default. */
export type ServerSource = "CHOPIN_URL" | "config" | "default";

/**
 * What Chopin said about the machine token: it accepts it, it revoked it or needs it paired
 * again, it needs a newer chopin, it could not be reached in time, or something else went wrong.
 */
export type MachineCheck =
	| "accepted"
	| "revoked"
	| "reauthorize"
	| "update-required"
	| "unreachable"
	| "error"
	| "not-paired";

/**
 * `chopin status --json`. The keys are stable: add new ones rather than renaming or removing
 * these. It never holds the machine token.
 */
export type StatusReport = {
	version: string;
	protocol: number;
	server: { origin: string; source: ServerSource };
	machine: {
		paired: boolean;
		/** The label this machine was paired under, or null when it is not paired. */
		label: string | null;
		check: MachineCheck;
		/** Whether Chopin accepts the token; null when unpaired or Chopin could not be asked. */
		accepted: boolean | null;
		/** The paired account's GitHub login, when Chopin accepts the token. */
		login?: string;
		/** Why the check did not succeed. */
		detail?: string;
	};
	/**
	 * Connectors holding the base dir, one at a time, or an older connector its checkout;
	 * `running: false` is a stale lock.
	 */
	connectors: Array<{
		pid: number;
		/** An older connector's one checkout. */
		checkout?: string;
		/** The checkouts a connector registered, by repository (`owner/name`) to their root. */
		checkouts?: Record<string, string>;
		running: boolean;
		service: boolean;
		version?: string;
		/** ISO 8601. */
		started?: string;
		/** The documents whose Planner backends it runs, as its lock records them. */
		planners?: string[];
		/** It has a Planner command, so it can run the Planner of a document that chooses this machine. */
		canRunPlanners?: true;
		/** The documents, by URL, whose Planners it runs because they chose this machine in Chopin. */
		chosenPlanners?: string[];
		/**
		 * The latest failure to start of each run's agent and of each Planner backend, while it runs:
		 * `kind` (`agent` or `planner`), `document` for a Planner, `run` for a run's agent where the
		 * connector names it, `how` it ended (`exit 127`,
		 * `signal SIGKILL`), the first line of its `stderr`, `at` and the Planner's `retryAt`; or
		 * for a Planner Chopin refused for good, `stopped` with the refusal as `how`.
		 */
		failures?: Array<
			Omit<StartFailure, "at" | "retryAt"> & { at: string; retryAt?: string }
		>;
		/**
		 * Its spare Planners, one per repository it recently ran a Planner in or has a registered
		 * checkout of, as many as it keeps: `state` is `starting`, `ready` (since it printed ready),
		 * `memory` (too little free in the machine's memory limit to start one, or another launch
		 * waits for room in it, since it first tried), `unsupported` (the
		 * Planner command never took spare mode, since then) or `off` (`--no-planner-spare`);
		 * `command` names the Planner command's program. `since` is ISO 8601.
		 */
		spares?: Array<Omit<SpareState, "since"> & { since: string }>;
		/**
		 * The launches waiting for room in the machine's memory limit, in the order they will be let
		 * in: `what` each is ("the Planner of <document>"), and `since` when, ISO 8601. Each ends
		 * after 10 minutes, saying what fills the pool.
		 */
		waiting?: Array<{ what: string; since: string }>;
		/**
		 * How many builds it runs at once, `count`, and whether its owner `saved` that count in
		 * Chopin or it is Auto, as many as the machine's limits hold side by side.
		 */
		builds?: { count: number; saved: boolean };
		/**
		 * It drains (`chopin service drain`): `since` when (ISO 8601), and how many `runs` and Planner
		 * backends (`planners`) it still runs; it starts nothing new.
		 */
		draining?: { since: string; runs: number; planners: number };
		/** It is a pool machine's connector, which the server owns. */
		pool?: true;
	}>;
	/**
	 * Whether this is a pool machine, which the server owns and shares with every person it admits:
	 * as its running connector says, else as the service or the last connect runs it.
	 */
	pool: boolean;
	/** Whether its running connector drains, taking no new launches (see `connectors[].draining`). */
	draining: boolean;
	/**
	 * What the machine has that a launch may need, as it tells Chopin: its OS and architecture, and
	 * each `--capability` the service, or else the last connect, runs with.
	 */
	capabilities: string[];
	service: ServiceStatus | { state: "unknown"; detail: string };
	/**
	 * Where agents run here (NVX microVMs, or Windows sessions), and if they can't, why and the one
	 * fix; where they do, how their tools are built (`imageBuild`), and on a Windows machine the OS
	 * they run (`guest`), for tools that hand chopin large installs.
	 */
	sandbox?: SandboxReport & { imageBuild?: typeof IMAGE_BUILD; guest?: "windows" };
	/** On Windows, what the one-time setup (`chopin windows setup`) did (see `windows-setup.ts`). */
	windows?: WindowsSetupReport;
	log: string;
	baseDir: string;
	/** What the installed service runs, as `chopin service install` copied it. */
	serviceRuns: ConnectSettings | null;
	/** What the last `chopin connect` that connected ran, which the next install copies. */
	lastConnect: ConnectSettings | null;
	/**
	 * The runs in `<base>/runs`: how many finished runs are `kept` with something on disk (their
	 * agent's state), how many are `running` or queued, and what is kept's size in `bytes`, absent
	 * where it can't be read.
	 */
	runs: { kept: number; running: number; bytes?: number };
	/**
	 * The Planners' disks in `<base>/planners`, with their repository and document, and any worktree an
	 * earlier release made there for one (`earlier`).
	 */
	plannerDisks: Array<{ path: string; repository: string; document: string; earlier?: true }>;
	/**
	 * The checkouts work in their repositories runs from, by repository (`owner/name`) to their
	 * root: what the running connector registered, else what the next one runs with.
	 */
	checkouts: Record<string, string>;
	/** The clones made on demand in `<base>/repos/<owner>/<repo>` for every other repository. */
	clones: Array<{ repository: string; path: string }>;
	/**
	 * Whether Chopin would give this machine a GitHub token for each registered checkout's
	 * repository, asked without one being made: `ok`, why not (`repository-forbidden`,
	 * `app-cannot-push`, `no-grant`, …), or `unknown` when Chopin couldn't be asked. Nothing that
	 * Chopin refuses runs there: the machine never uses its own GitHub login.
	 */
	github: Record<string, string>;
};

const CHECK_MS = 3000;

async function check(url: string, token: string, timeoutMs: number) {
	let response;
	try {
		response = await fetch(`${url}/api/connector/machine`, {
			headers: { ...CONNECTOR_HEADERS, authorization: `Bearer ${token}` },
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch (error) {
		return {
			check: "unreachable" as const,
			accepted: null,
			detail: error instanceof Error ? error.message : String(error),
		};
	}
	let refused = await refusal(response);
	if (refused) {
		return { check: "update-required" as const, accepted: false, detail: refused.message };
	}
	let body = await jsonObject(response);
	if (response.ok) {
		return {
			check: "accepted" as const,
			accepted: true,
			...(typeof body.login === "string" ? { login: body.login } : {}),
			...(typeof body.label === "string" ? { label: body.label } : {}),
		};
	}
	let code = typeof body.error === "string" ? body.error : `http-${response.status}`;
	if (code === "machine-revoked") {
		return { check: "revoked" as const, accepted: false, detail: code };
	}
	if (code === "machine-reauthorize") {
		return { check: "reauthorize" as const, accepted: false, detail: code };
	}
	return { check: "error" as const, accepted: null, detail: code };
}

/**
 * Everything `chopin status` reports for one base dir. Chopin is asked once, with a short
 * timeout, whether it still accepts the machine token; being offline is reported, not fatal.
 */
export async function collectStatus(options: {
	directory: string;
	server: string;
	source: ServerSource;
	host: ServiceHost;
	timeoutMs?: number;
	sandbox?: SandboxReport;
	/** What the Windows setup did, read on Windows only. */
	windows?: () => Promise<WindowsSetupReport>;
}): Promise<StatusReport> {
	let { directory, server, host } = options;
	let token = await machineToken(directory, server);
	// The name Chopin has for the machine, which its owner may have changed there, else the stored one.
	let machine: StatusReport["machine"] = token
		? {
			paired: true,
			label: await machineLabel(directory, server) ?? null,
			...await check(server, token, options.timeoutMs ?? CHECK_MS),
		}
		: { paired: false, label: null, check: "not-paired", accepted: null };
	let held = (await connectors(directory, processStart(host.platform, host.run))).sort((a, b) =>
		Number(b.running) - Number(a.running) || (a.root ?? "").localeCompare(b.root ?? "")
	);
	let service: StatusReport["service"];
	try {
		service = await serviceStatus(host, directory);
	} catch (error) {
		service = { state: "unknown", detail: error instanceof Error ? error.message : String(error) };
	}
	let config = await readConfig(directory);
	let found = await runs(directory, processStart(host.platform, host.run));
	let kept = found.filter(run => !run.active && run.stored.length);
	let bytes = await diskUsage(kept.flatMap(run => run.stored));
	let checkouts = held.find(item => item.running && item.checkouts)?.checkouts
		?? registered(config.service?.settings ?? config.connect);
	return {
		version: VERSION,
		protocol: CONNECTOR_PROTOCOL,
		server: { origin: server, source: options.source },
		machine,
		connectors: held.map(item => ({
			pid: item.pid,
			...(item.root ? { checkout: item.root } : {}),
			...(item.checkouts ? { checkouts: item.checkouts } : {}),
			running: item.running,
			service: item.service,
			...(item.version ? { version: item.version } : {}),
			...(item.started ? { started: new Date(item.started).toISOString() } : {}),
			...(item.planners ? { planners: item.planners } : {}),
			...(item.plannerCommand ? { canRunPlanners: true as const } : {}),
			...(item.chosen ? { chosenPlanners: item.chosen } : {}),
			...(item.failures
				? {
					failures: item.failures.map(({ at, retryAt, ...failure }) => ({
						...failure,
						at: new Date(at).toISOString(),
						...(retryAt ? { retryAt: new Date(retryAt).toISOString() } : {}),
					})),
				}
				: {}),
			...(item.spares
				? {
					spares: item.spares.map(({ since, ...spare }) => ({
						...spare,
						since: new Date(since).toISOString(),
					})),
				}
				: {}),
			...(item.waiting
				? {
					waiting: item.waiting.map(({ what, since }) => ({
						what,
						since: new Date(since).toISOString(),
					})),
				}
				: {}),
			...(item.builds ? { builds: item.builds } : {}),
			...(item.draining
				? {
					draining: {
						since: new Date(item.draining.since).toISOString(),
						runs: item.draining.runs,
						planners: item.draining.planners,
					},
				}
				: {}),
			...(item.pool ? { pool: true as const } : {}),
		})),
		pool: held.find(item => item.running)?.pool
			?? (config.service?.settings ?? config.connect)?.pool === true,
		draining: held.some(item => item.running && item.draining),
		capabilities: machineCapabilities((config.service?.settings ?? config.connect)?.capabilities),
		service,
		...(options.sandbox
			? {
				sandbox: {
					...options.sandbox,
					...(options.sandbox.engine === "nvx" ? { imageBuild: IMAGE_BUILD } : {}),
					...(options.sandbox.engine === "windows"
						? { imageBuild: IMAGE_BUILD, guest: "windows" as const }
						: {}),
				},
			}
			: {}),
		...(options.windows ? { windows: await options.windows() } : {}),
		log: logPath(host.platform, directory),
		baseDir: directory,
		serviceRuns: config.service?.settings ?? null,
		lastConnect: config.connect ?? null,
		runs: {
			kept: kept.length,
			running: found.filter(run => run.active).length,
			...(bytes === undefined ? {} : { bytes }),
		},
		plannerDisks: await plannerDisks(directory),
		checkouts,
		clones: await clones(directory),
		github: Object.fromEntries(
			await Promise.all(
				Object.keys(checkouts).filter(Boolean).map(async repository =>
					[
						repository,
						token && machine.accepted
							? await machineGitHubCheck(
								server,
								token,
								repository,
								AbortSignal.timeout(options.timeoutMs ?? CHECK_MS),
							)
							: "unknown",
					] as const
				),
			),
		),
	};
}

/** The checkouts settings register, an older chopin's one included, which has no repository. */
function registered(settings: ConnectSettings | undefined): Record<string, string> {
	if (!settings) return {};
	return settings.checkouts ?? (settings.checkout ? { "": settings.checkout } : {});
}

const SOURCES: Record<ServerSource, string> = {
	CHOPIN_URL: "from CHOPIN_URL",
	config: "saved by chopin connect",
	default: "the default; CHOPIN_URL changes it",
};

function row(name: string, value: string) {
	return `${`${name}:`.padEnd(12)}${value}`;
}

function more(value: string) {
	return `${" ".repeat(12)}${value}`;
}

function describe(settings: ConnectSettings) {
	let planners = settings.planners.length
		? ` and Planners for ${settings.planners.join(", ")}`
		: settings.plannerCommand?.length
		? " and the Planners of documents that choose this machine"
		: "";
	let command = settings.command.join(" ");
	let agent = settings.agent ? `--agent ${settings.agent} (${command})` : command;
	let checkouts = Object.values(registered(settings));
	let from = checkouts.length ? ` with checkouts ${checkouts.join(", ")}` : "";
	return `${agent}${planners}${from}, on ${settings.server}`;
}

type Failure = NonNullable<StatusReport["connectors"][number]["failures"]>[number];

function failing(failure: Failure, now: number) {
	let how = shownText(failure.how);
	if (failure.stopped) return `: stopped: ${how}`;
	let wait = failure.retryAt ? Math.ceil((Date.parse(failure.retryAt) - now) / 1000) : undefined;
	return `: failing (${how}${failure.stderr ? `: ${shownText(failure.stderr)}` : ""})${
		wait === undefined ? "" : wait > 0 ? `, retrying in ${wait}s` : ", retrying now"
	}`;
}

/** How long ago `since` (ISO 8601) was, as a person reads it. */
function ago(since: string, now: number) {
	let minutes = Math.max(0, Math.round((now - Date.parse(since)) / 60_000));
	return minutes < 1
		? "just now"
		: minutes < 120
		? `${minutes} min ago`
		: `${Math.round(minutes / 60)} h ago`;
}

/** One status line for a repository's spare Planner. */
function spareLine(spare: Omit<SpareState, "since"> & { since: string }, now: number) {
	let since = ago(spare.since, now);
	let state = {
		starting: "starting",
		ready: `ready (since ${since}${spare.command ? `, ${spare.command}` : ""})`,
		memory: "waiting for memory (a spare takes about 300 MB, with 1 GB of the machine's memory "
			+ `limit left free beside it, and none starts while another agent waits for room; since ${since})`,
		unsupported: `not taken: the Planner command didn't start as a spare (found ${since}); `
			+ "new documents' Planners start as before",
		off: "off (--no-planner-spare)",
	}[spare.state];
	return `Spare Planner for ${shownText(spare.repository)}: ${state}`;
}

/** `bytes` as a person reads a size. */
function size(bytes: number) {
	if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} kB`;
	if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
	return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

/** Where agents run: each in its own microVM, or why this machine can't, with the fix on its own line. */
function sandboxRows(report: SandboxReport) {
	if (report.engine !== "none") return [row("Agents", sandboxLabel(report))];
	return [
		row("Agents", `Can't run here: ${report.reason}`),
		...(report.fix ? [more(`Fix: ${report.fix}`)] : []),
	];
}

/** The report as lines for a person; `now` says when a failing Planner is tried again. */
export function formatStatus(report: StatusReport, now = Date.now()) {
	let { machine, service } = report;
	let named = `paired as ${shownText(machine.label ?? "this machine")}${
		machine.login ? ` (${shownText(machine.login)})` : ""
	}`;
	// What Chopin answered, or how asking it failed.
	let detail = shownText(machine.detail ?? "");
	let pairing = {
		"not-paired": `not paired with ${report.server.origin}; run \`${SELF} pair\``,
		accepted: `${named}; Chopin accepts it`,
		revoked: `${named}; Chopin no longer accepts it (${detail}). Run \`${SELF} pair\`.`,
		reauthorize: `${named}; GitHub no longer accepts its authorization. Run \`${SELF} pair\`.`,
		"update-required": `${named}; Chopin needs a newer chopin. ${detail}`,
		unreachable: `${named}; can't reach Chopin to check it (${detail})`,
		error: `${named}; Chopin's answer was ${detail}`,
	}[machine.check];
	let held = report.connectors.flatMap(item => {
		let failures = item.failures ?? [];
		// The latest of the runs' agents that failed to start.
		let agent = failures.filter(failure =>
			failure.kind === "agent"
		).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
		let planner = (document: string) =>
			failures.find(failure =>
				failure.kind === "planner" && failure.document === document
			);
		return item.running
			? [
				`running${item.checkout ? ` for ${item.checkout}` : ""} (pid ${item.pid}${
					item.version ? `, chopin ${item.version}` : ""
				}${item.service ? ", the service" : ""})`,
				...(agent ? [`  Agent${failing(agent, now)}`] : []),
				...(item.builds
					? [
						`  ${
							item.builds.count > 1
								? `Runs up to ${item.builds.count} builds at once`
								: "Runs one build at a time"
						} (${item.builds.saved ? "as saved in Chopin" : "Auto"})`,
					]
					: []),
				...(item.pool
					? ["  A pool machine: it runs the work Chopin places here, for anyone it lets in"]
					: []),
				...(item.draining
					? [
						`  Draining since ${
							ago(item.draining.since, now)
						}: it starts nothing new; ${item.draining.runs} ${
							item.draining.runs === 1 ? "run" : "runs"
						} and ${item.draining.planners} ${
							item.draining.planners === 1 ? "Planner" : "Planners"
						} still running`,
					]
					: []),
				...(item.canRunPlanners
					? ["  Can run Planners for documents that choose this machine"]
					: []),
				...(item.planners ?? []).map(document => {
					let failure = planner(document);
					return `  Planner for ${shownText(document)}${failure ? failing(failure, now) : ""}`;
				}),
				...(item.chosenPlanners ?? []).map(document => {
					let failure = planner(document);
					return `  Planner for ${shownText(document)} (chosen in Chopin)${
						failure ? failing(failure, now) : ""
					}`;
				}),
				...(item.spares ?? []).map(spare => `  ${spareLine(spare, now)}`),
				...(item.waiting ?? []).map(launch =>
					`  Waiting for room in the machine's memory limit: ${shownText(launch.what)} (since ${
						ago(launch.since, now)
					})`
				),
			]
			: [
				`stale lock${
					item.checkout ? ` for ${item.checkout}` : ""
				}: its connector (pid ${item.pid}) `
				+ "has exited; the next connect replaces it",
			];
	});
	let serviceLine = service.state === "unknown"
		? `unknown (${service.detail})`
		: `${service.state} (${service.manager}${service.pid ? `, pid ${service.pid}` : ""})`;
	let { serviceRuns: runs, lastConnect: last } = report;
	let kept = report.runs;
	let worktrees = report.plannerDisks.map(item =>
		`${item.path} (${shownText(item.repository)}, document ${shownText(item.document)}${
			item.earlier ? "; an earlier chopin's worktree, which nothing uses now" : ""
		})`
	);
	let checkouts = Object.entries(report.checkouts).map(([repository, path]) => {
		let github = report.github?.[repository];
		let refused = github && github !== "ok" && github !== "unknown"
			? `; ${
				githubRefusal(github, repository).replace(", so nothing ran", ", so nothing runs there")
			}`
			: "";
		return `${repository ? `${repository} at ${path}` : path}${refused}`;
	});
	let cloned = report.clones.map(item => `${item.repository} at ${item.path}`);
	return [
		`chopin ${report.version} (connector protocol ${report.protocol})`,
		row("Server", `${report.server.origin} (${SOURCES[report.server.source]})`),
		row("Machine", pairing),
		row("Connector", held[0] ?? "not running"),
		...held.slice(1).map(more),
		row("Service", serviceLine),
		...(service.state === "unknown" || service.state === "not-installed"
			? []
			: [
				more(`definition: ${service.definition}`),
				...(runs ? [more(`runs ${describe(runs)}`)] : []),
				...(last && !Bun.deepEquals(last, runs)
					? [
						more(
							`chopin connect last ran ${describe(last)}; run chopin service install to use it`,
						),
					]
					: []),
				...service.notes.map(more),
			]),
		...(report.sandbox ? sandboxRows(report.sandbox) : []),
		...(report.windows
			? windowsSetupWords(report.windows, { pool: report.pool }).map(line => more(line))
			: []),
		...(kept.kept || kept.running
			? [
				row(
					"Runs",
					`${kept.kept} finished run${kept.kept === 1 ? "" : "s"} kept${
						kept.bytes === undefined ? "" : ` (${size(kept.bytes)})`
					}${kept.running ? `, ${kept.running} running` : ""}`,
				),
			]
			: []),
		row("Checkouts", checkouts[0] ?? "none registered; chopin connect --checkout <path> adds one"),
		...checkouts.slice(1).map(more),
		row("Clones", cloned[0] ?? "none yet; other repositories are cloned when work needs them"),
		...cloned.slice(1).map(more),
		...(worktrees.length ? [row("Planners", worktrees[0]!), ...worktrees.slice(1).map(more)] : []),
		row("Log", report.log),
		row("Base dir", report.baseDir),
	];
}
