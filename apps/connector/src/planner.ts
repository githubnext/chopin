import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import type { PlannerAssignment } from "@chopin/protocol/connector";
import { checkedHow, startFailureKind } from "@chopin/protocol/planner-start";
import { userHome } from "./home";
import {
	classifyConnectorError,
	connectorMessage,
	plannerCredential,
	type PlannerStartFailure,
	reportPlannerFailure,
} from "./machine";
import { ConnectorError } from "./mcp";
import { backoff, delay, HEALTHY_MS, transient } from "./reconnect";
import type { Output } from "./output";
import {
	githubEnvironment,
	githubIdentity,
	GitHubRefused,
	type GitHubToken,
	githubToken,
	withoutGitHub,
} from "./github-token";
import { type PlannerTokenFile, plannerTokenFile } from "./planner-token";
import { type McpTokenFile, mcpTokenFile } from "./mcp-token";
import {
	agentFolder,
	assignSlot,
	type ChosenPlanners,
	plannerDisk,
	plannerServer,
	plannerSlot,
	type StartFailures,
	tokenFolder,
} from "./workspace";
import type { Checkouts } from "./checkouts";
import {
	endGuestLaunch,
	forgetGuestPlanner,
	type GuestFolder,
	guestFolder,
	guestPlannerSlot,
	makeGuestFolder,
	makeGuestPlannerFolder,
} from "./guests";
import { type Sandbox, SandboxRefused, spawnIn } from "./sandbox";
import { gitSync, repositoryAt } from "./git-host";
import { guestRepositoryPath } from "./nvx";
import { type PlannerSpares, type Spare, SPARE_PROTOCOL } from "./planner-spare";
import type { LaunchGate } from "./launch-gate";
import { forgetResetDisk, holdDisk, stampPlannerReset } from "./planner-disks";
import { managedEnvironment, privateAgentState } from "./ai-agent";
import {
	type AgentStore,
	forgetAgentStore,
	keepSessionsIn,
	LaunchStore,
	launchStore,
	type SessionStore,
	stopLaunchStore,
} from "./machine-store";
import { background, later } from "./background";
import { errorLine, redacted, shownText } from "./terminal-text";

/** How long a stopped Planner backend has to exit before it is killed. */
const STOP_GRACE_MS = 5000;
/** The longest a launch holds its gate slot without hearing its workload start. */
const BOOT_SLOT_MS = 60_000;
/**
 * How long a Planner Chopin withdrew as it yields (see `PlannerControl.yielded`) has to exit by
 * itself before it is stopped. Chopin has closed its link, which a backend closes its sessions and
 * exits on; a microVM's backend hears no signal of the connector's (`stopBackend` ends the VM).
 */
export const YIELD_CLOSE_MS = 30_000;

/**
 * Split a `--planner-command` line into its words as a POSIX shell would, without expanding
 * anything: whitespace separates words; single quotes keep everything inside them; double quotes
 * keep everything but a backslash before `"`, `\`, `$` or a backquote; outside quotes a backslash
 * keeps the character after it. Quotes may sit inside a word, as `--label="two words"`. Throws
 * on an unmatched quote.
 */
export function commandWords(line: string): string[] {
	let words: string[] = [];
	let word: string | undefined;
	let quote: "'" | '"' | undefined;
	for (let index = 0; index < line.length; index++) {
		let char = line[index]!;
		if (quote === "'") {
			if (char === "'") quote = undefined;
			else word += char;
		} else if (quote === '"') {
			if (char === '"') quote = undefined;
			else if (char === "\\" && /["\\$`]/.test(line[index + 1] ?? "")) word += line[++index];
			else word += char;
		} else if (/\s/.test(char)) {
			if (word !== undefined) words.push(word);
			word = undefined;
		} else {
			word ??= "";
			if (char === "'" || char === '"') quote = char;
			else if (char === "\\" && index + 1 < line.length) word += line[++index];
			else word += char;
		}
	}
	if (quote) {
		throw new Error(
			`--planner-command has an unmatched ${quote === "'" ? "single" : "double"} quote.`,
		);
	}
	if (word !== undefined) words.push(word);
	return words;
}

/**
 * Run `command` as each document's Planner backend until `signal` aborts. Every launch gets a fresh
 * Planner credential, passed only in its environment as CHOPIN_URL, CHOPIN_DOCUMENT and
 * CHOPIN_PLANNER_TOKEN, beside CHOPIN_CHECKOUT, the checkout of the document's repository it runs
 * reads (registered, or cloned and fetched again before each launch; see `checkouts`), and
 * CHOPIN_WORKTREE, its own clone of it in its microVM, kept on its disk (see `plannerGuest`). A
 * backend that exits, as one whose link closed or whose credential was refused does, is started
 * again on the reconnect
 * backoff. A revoked machine or a document Chopin refuses stops that document's backend. One that
 * exits within `healthyMs` is recorded in `failures` for `chopin status`, until one stays up that
 * long.
 */
export async function servePlanners(options: {
	url: string;
	machine: string;
	documents: string[];
	command: string[];
	/** The checkout of each document's repository, which its backend runs in. */
	checkouts: Checkouts;
	/** The connector's base dir, which holds the Planners' worktrees. */
	directory: string;
	output: Output;
	signal: AbortSignal;
	failures?: StartFailures;
	/** The `--env` variables connect saved, added to each backend's environment. */
	env?: Record<string, string>;
	healthyMs?: number;
	/** How long before it expires the GitHub token is replaced; for tests. */
	renewGitHubBeforeMs?: number;
	/** Where each backend starts: a microVM of its own. */
	sandbox: Sandbox;
	agentStore?: AgentStore;
	/** The machine's spare Planners, which a new document's Planner starts on. */
	spares?: PlannerSpares;
	/** How many Planner microVMs boot at once; a cold launch waits for a slot (see `launchGate`). */
	gate?: LaunchGate;
	/** A pool machine, which the server owns: every Planner on it is a guest launch (see `guests.ts`). */
	pool?: boolean;
}) {
	await Promise.all(options.documents.map(document => servePlanner({ ...options, document })));
}

/** What the terminal and the records call a backend's document: a guest's by its id. */
function named(backend: { url: string; guest?: string }) {
	return backend.guest ?? backend.url;
}

/**
 * The Planners Chopin asks this machine to run, for documents its owner chose it for: `assign`
 * starts a backend, as `servePlanners` does, for each document new to the list and stops each
 * one no longer on it, saying so in chopin's output. `running` names the documents asked for, by
 * id, for the next Planner poll. A document `--planner` already runs is never started twice.
 * `chosen` keeps the documents it started, for `chopin status`. `stop` stops them all.
 *
 * A backend that exits by itself starts again only once Chopin still asks for it: Chopin closes
 * the link of a Planner it stops asking for, so the exit can come before the poll's answer. Until
 * an answer, `running` leaves the document out, which Chopin answers at once if it still wants it;
 * `unchanged` hears an answer that changed nothing, so one that leaves it out withdraws it.
 * `retry` names the documents a person asked to have started again now: one that exited starts
 * without waiting out its backoff, and one that is running is left as it is.
 *
 * A Planner Chopin withdraws as it yields (`yielded`) has `YIELD_CLOSE_MS` to exit by itself before
 * it is stopped, and its slot goes once it has (see `servePlanner`). `leaving` names each yielded
 * document until its launch here has gone; only a Chopin that sends `yielded` takes `leaving` in the
 * poll, which an earlier one refuses. Any withdrawn document placed here again before its last launch
 * here has gone starts after it.
 * `changed` has the Planner poll asked again at once when a backend exits by itself or a withdrawn
 * one has gone, so Chopin hears it without waiting out the poll.
 */
export function dispatchedPlanners(options: {
	url: string;
	machine: string;
	/** The `--planner` documents, by URL or id, which run on their own. */
	documents: string[];
	command: string[];
	checkouts: Checkouts;
	directory: string;
	output: Output;
	signal: AbortSignal;
	failures?: StartFailures;
	chosen?: ChosenPlanners;
	env?: Record<string, string>;
	healthyMs?: number;
	/** How long before it expires the GitHub token is replaced; for tests. */
	renewGitHubBeforeMs?: number;
	sandbox: Sandbox;
	agentStore?: AgentStore;
	spares?: PlannerSpares;
	gate?: LaunchGate;
	/** A pool machine: every Planner on it is a guest launch (see `guests.ts`). */
	pool?: boolean;
	/** Whether the machine drains: the Planners it runs go on, and it starts no new one. */
	draining?: () => boolean;
	/**
	 * A Planner Chopin stopped asking for has exited and let go of its disk: its document's id, so
	 * the machine asks Chopin now (`planner/kept`) whether to forget that disk, as when its document
	 * was deleted, rather than at the next hourly sweep.
	 */
	withdrawn?: (id: string) => void;
	/** How long a yielded Planner has to exit by itself (`YIELD_CLOSE_MS`); for tests. */
	yieldCloseMs?: number;
}) {
	type Backend = {
		url: string;
		own: boolean;
		stop: AbortController;
		served: Promise<void>;
		/** Set while it exited by itself and waits on Chopin's answer: whether to start it again. */
		exited?: (again: boolean) => void;
		/** Set while it waits out its backoff before starting again: cuts that wait short. */
		hurry?: () => void;
		/** A person asked for it again while it waited on Chopin's answer: skip the next backoff. */
		hurried?: boolean;
		/** Its document's id where its Planner runs as a guest's, whose address names its title. */
		guest?: string;
		/** Chopin withdrew it as it yields: it doesn't start again, and its slot goes with it. */
		yielded?: boolean;
	};
	let running = new Map<string, Backend>();
	let own = new Set(options.documents);
	/**
	 * Backends not yet over, withdrawn ones that are still stopping and letting go of their disks
	 * among them, which a drain waits for.
	 */
	let serving = new Set<Promise<void>>();
	/** Withdrawn backends whose launch hasn't gone yet, by document id; the yielded ones are `leaving`. */
	let departing = new Map<string, Backend>();
	let changes = new AbortController();
	/** The Planner poll is asked again at once (see `changed`). */
	let changed = () => {
		let now = changes;
		changes = new AbortController();
		now.abort();
	};
	let withdraw = (id: string, backend: Backend, reason?: string, yielded = false) => {
		running.delete(id);
		let late: ReturnType<typeof setTimeout> | undefined;
		if (yielded && !backend.own) {
			backend.yielded = true;
			// One that exited by itself waits on Chopin's answer, which this is.
			if (backend.exited) backend.exited(false);
			else if (backend.hurry) backend.stop.abort();
			else {
				late = later(
					"stop a Planner that yielded",
					options.yieldCloseMs ?? YIELD_CLOSE_MS,
					() => backend.stop.abort(),
				);
				late.unref?.();
			}
		} else backend.stop.abort();
		if (!backend.own) {
			departing.set(id, backend);
			background(
				"let go of a Planner that left",
				backend.served.catch(() => {}).then(() => {
					clearTimeout(late);
					if (departing.get(id) === backend) departing.delete(id);
					changed();
					if (!options.signal.aborted) options.withdrawn?.(id);
				}),
			);
		}
		if (!backend.own && !options.signal.aborted) {
			options.output.say(
				`Stopped the Planner for ${shownText(named(backend))}: ${
					(typeof reason === "string" && shownText(reason))
					|| "Chopin no longer asks this machine to run it."
				}`,
			);
		}
	};
	let record = () =>
		background(
			"record the Planners this machine runs",
			() =>
				options.chosen?.record([...running.values()].filter(backend => !backend.own).map(named)),
		);
	return {
		running: () => [...running].filter(([, backend]) => !backend.exited).map(([id]) => id),
		leaving: () => [...departing].filter(([, backend]) => backend.yielded).map(([id]) => id),
		changed: () => changes.signal,
		assign(
			planners: PlannerAssignment[],
			stopped?: Record<string, string>,
			retry?: string[],
			yielded?: string[],
		) {
			let wanted = new Map(planners.map(value => [value.id, value]));
			let now = new Set(retry);
			let yielding = new Set(yielded);
			for (let [id, backend] of running) {
				let planner = wanted.get(id);
				if (!planner) {
					withdraw(id, backend, stopped?.[id], yielding.has(id));
					continue;
				}
				// A renamed document keeps its id; Chopin names its new address.
				if (!backend.own) backend.url = planner.url;
				// Only a backend that is not running is hurried: a running one may hold work.
				if (now.has(id)) {
					if (backend.hurry) backend.hurry();
					else if (backend.exited) backend.hurried = true;
				}
				backend.exited?.(true);
			}
			for (let [id, planner] of wanted) {
				if (running.has(id) || options.signal.aborted || options.draining?.()) continue;
				let stop = new AbortController();
				let mine = own.has(id) || own.has(planner.url);
				let backend: Backend = { url: planner.url, own: mine, stop, served: Promise.resolve() };
				let signal = AbortSignal.any([options.signal, stop.signal]);
				// Placed here again while its last launch here is still going: it starts once that has.
				let before = departing.get(id)?.served.catch(() => {});
				if (!mine) {
					backend.served = servePlanner({
						...options,
						document: planner.url,
						address: () => backend.url,
						id: planner.id,
						signal,
						yielded: () => backend.yielded === true,
						...before ? { after: before } : {},
						heardGuest: guest => {
							let was = backend.guest;
							backend.guest = guest ? planner.id : undefined;
							if (was !== backend.guest) record();
						},
						pause: async (ms: number) => {
							let now = () =>
								options.output.say(
									options.output.style.dim(
										`… Starting the Planner for ${
											shownText(named(backend))
										} again now, as someone asked.`,
									),
								);
							if (backend.hurried) {
								backend.hurried = false;
								now();
								return;
							}
							let cut = new AbortController();
							backend.hurry = () => {
								now();
								cut.abort();
							};
							await delay(ms, AbortSignal.any([signal, cut.signal]));
							backend.hurry = undefined;
						},
						again: () =>
							new Promise<boolean>(resolve => {
								let answer = (again: boolean) => {
									backend.exited = undefined;
									signal.removeEventListener("abort", stopped);
									resolve(again);
								};
								let stopped = () => answer(false);
								backend.exited = answer;
								signal.addEventListener("abort", stopped, { once: true });
								if (signal.aborted) stopped();
								// The poll no longer names it: Chopin hears so now.
								else changed();
							}),
					});
				}
				if (!mine) {
					let served = backend.served;
					serving.add(served);
					background(
						"forget a Planner served",
						served.catch(() => {}).then(() => serving.delete(served)),
					);
				}
				running.set(id, backend);
			}
			record();
		},
		/** How many of its backends are not yet over, as a drain counts them. */
		serving: () => serving.size,
		/** Whether it starts no new Planner now: the machine drains. */
		paused: () => options.draining?.() === true,
		/** Chopin answered a Planner poll naming `asked` with no change: it wants exactly those. */
		unchanged(asked: string[]) {
			let wanted = new Set(asked);
			let withdrawn = false;
			for (let [id, backend] of running) {
				if (!backend.exited) continue;
				if (wanted.has(id)) backend.exited(true);
				else {
					withdraw(id, backend);
					withdrawn = true;
				}
			}
			if (withdrawn) record();
		},
		async stop() {
			let all = [...running.values(), ...departing.values()];
			for (let backend of all) backend.stop.abort();
			await Promise.all(all.map(backend => backend.served));
			running.clear();
			await options.chosen?.record([]);
		},
	};
}

/**
 * What Chopin is told of a failed start, which it shows the document's people: how the backend
 * ended where it is an exit code or a signal, and the kind of failure its last line tells. The line
 * itself can echo a provider's refusal with its key, so it stays in this terminal and the log.
 */
function toldChopin(how: string, line?: string): Pick<PlannerStartFailure, "how" | "reason"> {
	return { how: checkedHow(how) ?? "", reason: startFailureKind(how, line) };
}

type ServedPlanner = {
	url: string;
	machine: string;
	document: string;
	/** The document's id in Chopin, when known before its credential names it. */
	id?: string;
	/** The document's current address, when Chopin can name a new one as it is renamed. */
	address?: () => string;
	command: string[];
	checkouts: Checkouts;
	directory: string;
	output: Output;
	signal: AbortSignal;
	failures?: StartFailures;
	env?: Record<string, string>;
	healthyMs?: number;
	/** How long before it expires the GitHub token is replaced; for tests. */
	renewGitHubBeforeMs?: number;
	sandbox: Sandbox;
	agentStore?: AgentStore;
	spares?: PlannerSpares;
	gate?: LaunchGate;
	/** A pool machine: every Planner on it is a guest launch (see `guests.ts`). */
	pool?: boolean;
	/**
	 * For a dispatched Planner: once the backend exits by itself, whether Chopin still asks for it,
	 * so it starts again. Without it, a backend that exits is always started again.
	 */
	again?: () => Promise<boolean>;
	/** Waits out a backoff before starting again, which a person's asking may cut short. */
	pause?: (ms: number) => Promise<void>;
	/** Hears whether each of its launches is a guest's, as its credential says. */
	heardGuest?: (guest: boolean) => void;
	/** Its last launch here, withdrawn and still going: it starts once that has gone. */
	after?: Promise<void>;
	/**
	 * Whether Chopin withdrew it as it yields: once its backend exits it doesn't start again, and its
	 * slot goes, an owner's too, as it goes on elsewhere from its repository's session store.
	 */
	yielded?: () => boolean;
};

/**
 * Planners' slots still being removed (a guest's, or one that yielded), by slot: the next guest
 * Planner of the same document here, as one Chopin asks for again at once, starts once its
 * predecessor's disk is gone.
 */
let leaving = new Map<string, Promise<void>>();

/**
 * Serves one document's Planner on this machine (see `runPlanner`). A guest Planner, for someone
 * other than the machine's owner, keeps its disk in `<base>/guests/planners` (see `guests.ts`), which
 * goes once it no longer runs here: Chopin stopped asking this machine for it, the machine left
 * Chopin, or the connector stops. It starts again on any machine from its sessions in its
 * repository's database. An owner's Planner's slot goes too once Chopin withdrew it as it yields:
 * it goes on elsewhere from its repository's session store, and a disk kept here would be behind it
 * when it comes back.
 */
async function servePlanner(options: ServedPlanner) {
	await options.after;
	let place: PlannerPlace = {};
	try {
		await runPlanner(options, place);
	} finally {
		if (place.launch) await endGuestLaunch(place.launch).catch(() => {});
		let slot = place.guest ?? (options.yielded?.() ? place.slot : undefined);
		if (slot) {
			let left = leavePlanner(slot, options.sandbox, options.output);
			leaving.set(slot, left);
			await left;
			if (leaving.get(slot) === left) leaving.delete(slot);
		}
	}
}

/**
 * Removes a Planner's slot (its disk, and its tokens and agents' state where they are beside it) once
 * it no longer runs on this machine, holding its disk meanwhile.
 */
async function leavePlanner(slot: string, sandbox: Sandbox, output: Output) {
	let disk = plannerDisk(slot);
	let release = existsSync(disk) ? await holdDisk(disk).catch(() => undefined) : undefined;
	try {
		await forgetGuestPlanner(slot, sandbox.forgetDisk?.bind(sandbox));
	} catch (error) {
		output.say(
			output.style.dim(
				`… Couldn't remove the disk of a Planner that left this machine (${
					errorLine(error)
				}); chopin removes it when it starts again.`,
			),
		);
	} finally {
		await release?.();
	}
}

/**
 * What a document's Planner has on this machine: a guest's disk's slot and its launch's folder, or
 * the slot an owner's last ran in.
 */
type PlannerPlace = { guest?: string; launch?: GuestFolder; slot?: string };

async function runPlanner(options: ServedPlanner, place: PlannerPlace) {
	let { output, signal } = options;
	let healthyMs = options.healthyMs ?? HEALTHY_MS;
	let values = Object.values(options.env ?? {});
	let current = () => options.address?.() ?? options.document;
	let pause = options.pause ?? ((ms: number) => delay(ms, signal));
	// Launches in a row that exited before staying up, and whether Chopin was told of them.
	let streak = 0;
	let reported = false;
	let unsupported = false;
	// Best effort: a person reading the document, not the Planner, is who this is for.
	let report = (document: string, failure: PlannerStartFailure | undefined) => {
		if (unsupported || signal.aborted) return;
		background(
			"tell Chopin how a Planner started",
			reportPlannerFailure(
				options.url,
				options.machine,
				document,
				failure,
				AbortSignal.any([signal, AbortSignal.timeout(REPORT_MS)]),
			).catch(error => {
				// A server from before the report does not know the route, and never will.
				if (error instanceof ConnectorError && error.status === 404) unsupported = true;
			}),
		);
	};
	for (let attempt = 0; !signal.aborted;) {
		// From now until it boots, or takes a spare, no spare boots beside it (see
		// `LaunchGate.coming`), so a burst's documents never share the machine with its refill.
		let coming = options.gate?.coming();
		let document = current();
		let started = Date.now();
		let credential;
		try {
			// By its id where Chopin named one: Chopin then reads the document without asking GitHub
			// for its repository again.
			credential = await plannerCredential(
				options.url,
				options.machine,
				options.id ?? document,
				signal,
			);
		} catch (error) {
			coming?.();
			if (signal.aborted) return;
			if (!transient(classifyConnectorError(error))) {
				let reason = shownText(
					connectorMessage(error) ?? (error instanceof Error ? error.message : String(error)),
					{ masked: text => redacted(text, values) },
				) || "Chopin refused.";
				output.error(`Stopped the Planner for ${shownText(document)}: ${reason}`);
				// Status shows it stopped, not still retrying an earlier failed start.
				await options.failures?.failed({
					kind: "planner",
					document,
					how: reason,
					stopped: true,
					at: Date.now(),
				});
				return;
			}
			let wait = backoff(attempt++);
			output.say(
				output.style.dim(
					`… Can't get a Planner credential for ${shownText(document)}; retrying in `,
				)
					+ output.style.dim(`${Math.ceil(wait / 1000)}s.`),
			);
			await pause(wait);
			continue;
		}
		// Chopin names the document's repository, whose checkout the backend runs in.
		let repository = credential.repository ?? "";
		// Reports name the document by its id, which Chopin can check without asking GitHub.
		let reportedAs = credential.document ?? options.id ?? document;
		let id = credential.document ?? options.id ?? document;
		/**
		 * A guest launch, for someone other than the machine's owner: none of the owner's checkouts,
		 * clones, spares, environment or session database; its tokens, agent state and disk in its own
		 * folder (see `guests.ts`), and nothing it prints in the machine's log.
		 */
		// On a pool machine every Planner is a guest's, whatever the credential says.
		let guest = options.pool === true || credential.guest === true;
		/**
		 * What this machine's terminal, log and records call the document: its id for a guest's, whose
		 * address names its title; its address otherwise.
		 */
		let shown = guest ? id : document;
		options.heardGuest?.(guest);
		/** A guest launch's own folder: its clone, its tokens and its agent state (see `guests.ts`). */
		let own: GuestFolder | undefined;
		if (guest) {
			place.guest ??= guestPlannerSlot(options.directory, id);
			// The disk of its predecessor here, which Chopin stopped asking for, is gone first.
			await leaving.get(place.guest);
			await makeGuestPlannerFolder(options.directory);
			own = place.launch = guestFolder(options.directory, `planner-${id}`);
			await makeGuestFolder(own);
		}
		let worktree = guest ? place.guest! : await plannerSlot(options.directory, repository, id);
		// Known from now on: a Planner withdrawn as it yields before its backend starts leaves no disk.
		if (!guest) place.slot = worktree;
		// A guest Planner runs on its people's AI accounts in Chopin, never on the owner's own.
		let managed = guest || credential.ai === true;
		// A writer reset this Planner in Chopin since its disk was made: it starts afresh here too.
		await forgetResetDisk(worktree, credential.reset, { document: shown, repository, output })
			.catch(
				() => {},
			);
		let launched = Date.now();
		let tokens: PlannerTokenFile | undefined;
		let mcp: McpTokenFile | undefined;
		/** Where its backend keeps its Atomic sessions, when it runs on people's AI accounts. */
		let sessions: Promise<SessionStore | undefined> = Promise.resolve(undefined);
		let outcome: { how: string; stderr?: string; reason?: string } | undefined;
		let github: GitHubToken | undefined;
		// A document with no worktree here yet starts on the repository's spare, which has its code
		// loaded already; any other, or one with no spare ready, starts cold.
		// A backend whose sessions run on people's AI accounts in Chopin starts only on a spare that
		// started so too.
		options.spares?.managed(credential.ai === true);
		let spare = options.spares && !guest && !existsSync(plannerDisk(worktree))
			? await options.spares.take(repository, credential.ai === true)
			: undefined;
		let handled = false;
		if (spare) {
			// It needs no boot of its own.
			coming?.();
			let ran = await onSpare(
				{ ...options, document, id, repository, credential },
				spare,
				() => {
					output.say(`› Planner for ${shownText(document)} started.`);
					return later("record a Planner that stayed up", healthyMs, () => {
						let recorded = options.failures?.started(document);
						if (reported) {
							reported = false;
							report(reportedAs, undefined);
						}
						return recorded;
					});
				},
			);
			// The spare's slot became the document's once it was handed over, however it went.
			if (ran.kind !== "fallback") place.slot = spare.slot;
			if (signal.aborted && ran.kind !== "ran") return;
			if (ran.kind === "refused") {
				// The machine can't push there: no spare is kept for the repository either.
				options.spares?.refused(repository);
				output.error(
					`Stopped the Planner for ${shownText(document)}: ${shownText(ran.error.message)}`,
				);
				await options.failures?.failed({
					kind: "planner",
					document,
					how: ran.error.message,
					stopped: true,
					at: Date.now(),
				});
				report(reportedAs, { attempts: 1, ...toldChopin(ran.error.message), at: Date.now() });
				await ran.tokens?.stop();
				await ran.mcp?.stop();
				return;
			}
			if (ran.kind === "ran") {
				handled = true;
				({ outcome, tokens, mcp, github, launched } = ran);
				worktree = spare.slot;
			} else {
				output.say(
					output.style.dim(
						`… Couldn't hand ${shownText(document)} to the spare Planner (${
							shownText(ran.why)
						}); starting it as before.`,
					),
				);
				launched = Date.now();
				// It boots cold after all.
				coming = options.gate?.coming();
			}
		}
		// A cold launch boots a microVM once its GitHub token and checkout are there: it waits for a
		// slot of the machine's launch gate, documents in the order they asked, and gives it back once
		// its workload starts or the launch ends. No slot is held while Chopin or GitHub is waited on.
		let slot: (() => void) | undefined;
		let booted = () => {
			slot?.();
			coming?.();
		};
		// Its tokens are kept in a folder of their own, which is all of them a sandbox is shown.
		let tokenDirectory = tokenFolder(own?.slot ?? worktree);
		if (!handled) await mkdir(tokenDirectory, { recursive: true, mode: 0o700 }).catch(() => {});
		// Chopin's GitHub token for the document's repository, which the backend needs before it
		// starts: a refusal stops this Planner with the reason, and the machine never falls back to its
		// own GitHub login. Chopin out of reach is retried, as a failed start is.
		// A cold launch holds its disk until its backend exits, so no sweep removes it meanwhile (a
		// spare holds its own from its start). Held by another process, the launch fails and is tried
		// again.
		let releaseDisk: (() => Promise<void>) | undefined;
		if (!handled) {
			releaseDisk = await holdDisk(plannerDisk(worktree)).catch((error: unknown) => {
				outcome = { how: error instanceof Error ? error.message : String(error) };
				handled = true;
				return undefined;
			});
		}
		if (!handled) {
			// When Chopin was asked: its token says the machine could push there then, not later.
			let tokenAsked = Date.now();
			let asked = githubToken({
				url: options.url,
				machine: options.machine,
				repository,
				purpose: "planner",
				...(credential.document ?? options.id
					? { document: credential.document ?? options.id }
					: {}),
				folder: tokenDirectory,
				...(options.renewGitHubBeforeMs === undefined
					? {}
					: { renewBeforeMs: options.renewGitHubBeforeMs }),
			});
			// What needs no GitHub token is made while Chopin mints it: the files the backend reads its
			// Chopin credentials from, and its own worktree of a checkout the person registered. A clone
			// waits for the token, which fetching it takes.
			let resolved = (own
				? options.checkouts.guest(repository, () => asked, own.repo, true)
				: options.checkouts.resolve(repository, () => asked)).then(value => value.root);
			// Making its disk takes a microVM too, as short as it is: a slot of its own, meanwhile.
			let prepared = resolved.then(
				async () => {
					let making = await options.gate?.acquire("document", signal).catch(() => undefined);
					if (options.gate && !making) return;
					try {
						await prepareDisk(options, shown, worktree, credential.reset);
					} finally {
						making?.();
					}
				},
				() => {},
			);
			// A backend on people's AI accounts keeps its sessions where its own Atomic directory says: a
			// login of its own to its repository's database, renewed with its credential.
			/** Why a guest's login to its repository's database couldn't be had: it doesn't start. */
			let storeRefused: Error | undefined;
			sessions = managed
				? launchStore(
					options.agentStore,
					{ planner: credential.token },
					privateAgentState(agentFolder(own?.slot ?? worktree)).ATOMIC_CODING_AGENT_DIR,
					{ output, signal, ...guest ? { guest: true } : {} },
				).catch((error: unknown) => {
					storeRefused = error instanceof Error ? error : new Error(String(error));
					return undefined;
				})
				: Promise.resolve(undefined);
			let files = credentialFiles(options, document, tokenDirectory, credential, sessions);
			// Not yet read where a failure stops the launch first.
			resolved.catch(() => {});
			files.catch(() => {});
			/** The launch stops before it starts: what was made for it meanwhile is let go. */
			let abandon = async () => {
				await prepared;
				let made = await files.catch(() => undefined);
				await made?.tokens?.stop();
				await made?.mcp.stop();
				await stopLaunchStore(await sessions);
				await releaseDisk?.();
			};
			try {
				github = await asked;
			} catch (error) {
				await abandon();
				booted();
				if (signal.aborted) return;
				if (error instanceof GitHubRefused) {
					options.spares?.refused(repository);
					output.error(
						`Stopped the Planner for ${shownText(shown)}: ${shownText(error.message)}`,
					);
					await options.failures?.failed({
						kind: "planner",
						document: shown,
						how: error.message,
						stopped: true,
						at: Date.now(),
					});
					report(reportedAs, { attempts: 1, ...toldChopin(error.message), at: Date.now() });
					return;
				}
				outcome = {
					how: `Couldn't get a GitHub token for ${repository} from Chopin (${
						redacted(error instanceof Error ? error.message : String(error)).split("\n")[0]
					})`,
				};
			}
			let checkout = github
				? await resolved.catch((error: unknown) => {
					outcome = { how: error instanceof Error ? error.message : String(error) };
					return undefined;
				})
				: undefined;
			// A guest never keeps its sessions in the machine's own database in place of its own login:
			// it starts again once Chopin can give it one.
			if (checkout && guest) {
				await sessions;
				if (storeRefused) {
					outcome = { how: storeRefused.message };
					checkout = undefined;
				}
			}
			if (github && !checkout) await abandon();
			if (checkout && options.gate) {
				// Its disk first, which gives its own slot back: a launch never holds one slot while it
				// waits for another.
				await prepared;
				slot = await options.gate.acquire("document", signal).catch(() => undefined);
				if (!slot) {
					// Stopped while it waited: nothing started.
					await abandon();
					await github?.stop();
					booted();
					return;
				}
			}
			if (checkout) {
				output.say(`› Planner for ${shownText(shown)} started.`);
				// Its repository, cloned or registered, keeps a spare for the next new document; a guest's
				// is no reason for the machine to keep one.
				if (!guest) options.spares?.served(repository, tokenAsked);
				let healthy = later("record a Planner that stayed up", healthyMs, () => {
					let recorded = options.failures?.started(shown);
					// Once it stays up, what was told to Chopin about its failing is no longer true.
					if (reported) {
						reported = false;
						report(reportedAs, undefined);
					}
					return recorded;
				});
				({ mcp, tokens } = await files);
				await prepared;
				// A token that lapsed without a renewal stops the backend, which starts again with a new one.
				let lapsed = github!.expired;
				// Chopin renewed its credential as another kind of launch, or a guest's for good no more.
				let ended = tokens?.ended;
				let store = await sessions;
				outcome = await launch(
					{
						...options,
						document,
						shownAs: shown,
						cwd: checkout,
						signal: AbortSignal.any([signal, lapsed, ...ended ? [ended] : []]),
						// A guest gets none of an owner's `--env`, which may hold their keys; a pool machine's
						// is its operator's, the same for every launch.
						...guest && !options.pool ? { env: {} } : {},
						managed,
						...own ? { guest: own } : {},
						booted,
						// Never the machine's own store in place of one Chopin refused: then none.
						agentStore: store,
					},
					credential.token,
					worktree,
					github!,
					repository,
					tokens,
					mcp,
				);
				if (lapsed.aborted && !signal.aborted) {
					outcome = { how: (lapsed.reason as Error).message };
				} else if (ended?.aborted && !signal.aborted) {
					outcome = { how: (ended.reason as Error).message };
				}
				await tokens?.stop();
				await mcp?.stop();
				await stopLaunchStore(store);
				clearTimeout(healthy);
			} else {
				output.error(
					`Can't start the Planner for ${shownText(shown)}: ${shownText(outcome!.how)}`,
				);
			}
		}
		let { how, stderr, reason } = outcome!;
		booted();
		await releaseDisk?.();
		await github?.stop();
		// What a guest launch left here was its own: the next one clones again with its own token.
		if (own) {
			await endGuestLaunch(own).catch(() => {});
			place.launch = undefined;
		}
		// What a guest's backend printed stays out of the machine's records and log; Chopin hears only
		// the kind of failure it tells (see `toldChopin`), as of anyone's.
		if (guest) stderr = undefined;
		let why = guest ? undefined : reason;
		// Withdrawn as it yields, it exited by itself, as its link closed: it goes on elsewhere.
		if (signal.aborted || options.yielded?.()) return;
		// Renamed while it ran: say so by its new address.
		document = current();
		if (!guest) shown = document;
		// What the backend printed may hold its credential, a GitHub token or an --env value.
		let secrets = [
			credential.token,
			...tokens?.secrets() ?? [],
			...mcp?.secrets() ?? [],
			...github?.secrets() ?? [],
			...(await sessions)?.secrets() ?? [],
			...values,
		];
		let masked = (text: string) => redacted(text, secrets);
		let ended = Date.now();
		let early = ended - launched < healthyMs;
		streak = early ? streak + 1 : 0;
		let failed = (at: number, retryAt?: number) =>
			options.failures?.failed({
				kind: "planner",
				document: shown,
				how,
				...(stderr ? { stderr } : {}),
				at,
				...(retryAt === undefined ? {} : { retryAt }),
			}, secrets);
		if (options.again) {
			// Status shows a failed start while Chopin is asked whether it still wants this Planner.
			if (early) await failed(ended);
			if (!(await options.again())) return;
			document = current();
			if (!guest) shown = document;
		}
		if (ended - started >= HEALTHY_MS) attempt = 0;
		let wait = backoff(attempt++);
		if (early) {
			let at = Date.now();
			await failed(at, at + wait);
			// What Chopin's people read in the document: why, and how often in a row.
			reported = true;
			report(reportedAs, { attempts: streak, ...toldChopin(how, reason), at: ended });
		}
		output.say(
			output.style.dim(
				`… Planner for ${shownText(shown)} exited (${shownText(how, { masked })})${
					why ? `: ${plain(shownText(why, { masked }))}` : ""
				}; starting it again in ${Math.ceil(wait / 1000)}s.`,
			),
		);
		await pause(wait);
	}
}

/** How a document's Planner went on a spare: it ran, Chopin refused its GitHub token, or no hand-over. */
type SpareRan =
	| {
		kind: "ran";
		outcome: { how: string; stderr?: string; reason?: string };
		tokens?: PlannerTokenFile;
		mcp: McpTokenFile;
		github?: GitHubToken;
		launched: number;
	}
	| { kind: "refused"; error: GitHubRefused; tokens?: PlannerTokenFile; mcp?: McpTokenFile }
	| { kind: "fallback"; why: string };

/**
 * Hand a document to the repository's spare and run it as the document's Planner backend until it
 * exits or `signal` aborts (see `planner-spare.ts`). What needs no GitHub token is done first and
 * at once: the credential files in the spare's token folder and its worktree at the checkout's
 * HEAD; then the slot becomes the document's worktree for good and the spare is told the document.
 * Chopin's GitHub token follows in its own time, as a file and a `github` line: a refusal stops the
 * backend with the reason, and Chopin out of reach is tried again while the backend runs. Before
 * the hand-over, any failure lets the spare go and the document starts cold (`fallback`).
 */
async function onSpare(
	options: {
		url: string;
		machine: string;
		document: string;
		id: string;
		repository: string;
		credential: Awaited<ReturnType<typeof plannerCredential>>;
		directory: string;
		output: Output;
		signal: AbortSignal;
		env?: Record<string, string>;
		renewGitHubBeforeMs?: number;
	},
	spare: Spare,
	started: () => ReturnType<typeof setTimeout>,
): Promise<SpareRan> {
	let { output, signal, document, repository, credential } = options;
	let ask = () =>
		githubToken({
			url: options.url,
			machine: options.machine,
			repository,
			purpose: "planner",
			document: options.id,
			folder: spare.tokens,
			...(options.renewGitHubBeforeMs === undefined
				? {}
				: { renewBeforeMs: options.renewGitHubBeforeMs }),
		});
	let asked = ask();
	asked.catch(() => {});
	// The spare's own login to its repository's database becomes the document's, unchanged, under
	// its running Atomic, and is asked for with the document's credential from now on.
	let store = spare.store;
	let handed = store instanceof LaunchStore
		? store.renew({ planner: credential.token, login: store.login })
		: Promise.resolve();
	let files = credentialFiles(options, document, spare.tokens, credential, Promise.resolve(store));
	files.catch(() => {});
	let made = await Promise.all([files, spare.refresh(), handed]).then(
		([value]) => value,
		(error: unknown) => error instanceof Error ? error : new Error(String(error)),
	);
	if (made instanceof Error || !spare.alive() || signal.aborted) {
		let held = await files.catch(() => undefined);
		await held?.tokens?.stop();
		await held?.mcp.stop();
		background("stop a spare's GitHub token", asked.then(github => github.stop(), () => {}));
		await spare.discard();
		return {
			kind: "fallback",
			why: made instanceof Error
				? redacted(made.message).split("\n")[0]!
				: spare.alive()
				? "stopped"
				: "it had exited",
		};
	}
	let { tokens, mcp } = made;
	await assignSlot(options.directory, repository, options.id, spare.slot);
	await stampPlannerReset(spare.slot, credential.reset).catch(() => {});
	let launched = Date.now();
	let healthy = started();
	let values = Object.values(options.env ?? {});
	let github: GitHubToken | undefined;
	let secrets = () => [
		credential.token,
		...tokens?.secrets() ?? [],
		...mcp.secrets(),
		...github?.secrets() ?? [],
		...store?.secrets() ?? [],
		...values,
	];
	let first: string | undefined;
	let tail: string[] = [];
	let drained = spare.listen({
		secrets,
		stderr: text => {
			let lines = text.split("\n").map(line => line.trim()).filter(Boolean);
			first ??= lines[0];
			tail.push(...lines.map(line => line.slice(0, 1000)));
			if (tail.length > TAIL_LINES) tail.splice(0, tail.length - TAIL_LINES);
		},
	});
	// No secret is ever in a line: the credentials are in the files its environment names.
	spare.send({
		type: "assign",
		protocol: SPARE_PROTOCOL,
		document,
		documentId: options.id,
		env: { CHOPIN_DOCUMENT: document },
		github: "pending",
	});
	// Ended by a refusal of its GitHub token, or by that token lapsing without a renewal.
	let ended = new AbortController();
	let done = new AbortController();
	let refused: GitHubRefused | undefined;
	let identified = (async () => {
		let next = asked;
		for (let attempt = 0;;) {
			try {
				github = await next;
				break;
			} catch (error) {
				if (done.signal.aborted || signal.aborted) return;
				if (error instanceof GitHubRefused) {
					refused = error;
					spare.send({ type: "stop", reason: error.message });
					ended.abort(error);
					return;
				}
				let wait = backoff(attempt++);
				output.say(
					output.style.dim(
						`… Couldn't get a GitHub token for ${shownText(repository)} from Chopin (${
							errorLine(error)
						}); its Planner runs without one meanwhile, trying again in ${
							Math.ceil(wait / 1000)
						}s.`,
					),
				);
				await delay(wait, AbortSignal.any([done.signal, signal]));
				if (done.signal.aborted || signal.aborted) return;
				next = ask();
			}
		}
		spare.send({
			type: "github",
			env: {
				CHOPIN_GITHUB_TOKEN_EXPIRES_AT: new Date(github.expiresAt).toISOString(),
				...githubIdentity(github),
			},
		});
		let lapsed = github.expired;
		if (lapsed.aborted) ended.abort(lapsed.reason);
		else lapsed.addEventListener("abort", () => ended.abort(lapsed.reason), { once: true });
	})();
	let halt = AbortSignal.any([signal, ended.signal]);
	let stop!: () => void;
	let stopped = new Promise<undefined>(resolve => {
		stop = () => resolve(undefined);
		halt.addEventListener("abort", stop, { once: true });
		if (halt.aborted) stop();
	});
	let how = await Promise.race([spare.exited, stopped]);
	halt.removeEventListener("abort", stop);
	if (how === undefined || process.platform !== "win32") await spare.stop();
	how ??= await spare.exited;
	done.abort();
	await identified;
	clearTimeout(healthy);
	await Promise.race([drained, Bun.sleep(500)]);
	// Its backend is gone, however it went and on every platform: nothing is renewed for it now.
	if (refused) {
		await stopLaunchStore(store);
		await github?.stop();
		return { kind: "refused", error: refused, tokens, mcp };
	}
	await tokens?.stop();
	await mcp.stop();
	await stopLaunchStore(store);
	if (ended.signal.aborted && !signal.aborted) how = (ended.signal.reason as Error).message;
	let reason = startFailureReason(tail);
	return {
		kind: "ran",
		outcome: { how, ...(first ? { stderr: first } : {}), ...(reason ? { reason } : {}) },
		...(tokens ? { tokens } : {}),
		mcp,
		...(github ? { github } : {}),
		launched,
	};
}

/**
 * The files a Planner backend reads its Chopin credentials from, which it may outlive its first
 * credential to read anew: its Planner credential, and the token minted from it that Chopin's own
 * tools take, renewed with it, never a GitHub token.
 */
async function credentialFiles(
	options: { url: string; machine: string },
	document: string,
	folder: string,
	credential: Awaited<ReturnType<typeof plannerCredential>>,
	/** Where its sessions are kept: a login of its own is asked for again with each new credential. */
	sessions?: Promise<SessionStore | undefined>,
) {
	let mcp = await mcpTokenFile({
		url: options.url,
		machine: options.machine,
		file: join(folder, "mcp"),
		credential: { planner: credential.token },
		scheduled: false,
	});
	let tokens = await plannerTokenFile({
		url: options.url,
		machine: options.machine,
		document,
		file: join(folder, "planner"),
		first: credential,
		renewed: async token => {
			await mcp.renew({ planner: token });
			let store = await sessions;
			if (store instanceof LaunchStore) await store.renew({ planner: token });
		},
	});
	return { mcp, tokens };
}

/**
 * The disk a document's Planner keeps its repository on, made the first time it starts (see
 * `Sandbox.makeDisk`), and marked used now, which the sweep of old disks counts from (see
 * `sweepPlannerDisks`). Never fatal here: a backend whose disk couldn't be made fails to start and
 * says why.
 */
async function prepareDisk(
	options: { output: Output; sandbox: Sandbox; url: string },
	document: string,
	folder: string,
	reset: number | undefined,
) {
	let disk = plannerDisk(folder);
	// Which server's document it is, so only that server's word removes it (see `sweepPlannerDisks`),
	// and the reset of its Planner it is from after.
	await writeFile(plannerServer(folder), `${options.url}\n`, { mode: 0o600 }).catch(() => {});
	await stampPlannerReset(folder, reset).catch(() => {});
	await options.sandbox.makeDisk?.(disk).then(() => utimes(disk, new Date(), new Date())).catch(
		error =>
			options.output.say(
				options.output.style.dim(
					`… Couldn't make the disk for ${shownText(document)}'s Planner: ${errorLine(error)}`,
				),
			),
	);
}

/** How many of a backend's last stderr lines are kept to find why it exited. */
const TAIL_LINES = 8;
/** How long the connector waits on Chopin to take a report of a failing Planner backend. */
const REPORT_MS = 10_000;
/** The longest reason or `how` told to Chopin, in characters. */
const REASON_CHARS = 300;

const TIMESTAMP =
	/^\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?\]?\s*/;
/** A line that only announces the backend is leaving, which is never why. */
const LEAVING = /^(?:exiting|exited|shutting down|terminating|aborting|quitting)\b/i;

/**
 * The line of a backend's last stderr output that says why it exited: the last one that is not
 * blank and does not merely announce that it is exiting, as the terminal shows it (see `shownText`)
 * and without its leading time, else the last line. Undefined when it printed nothing.
 */
export function startFailureReason(lines: string[]): string | undefined {
	let cleaned = lines
		.map(line => shownText(line, { limit: Infinity }).replace(TIMESTAMP, "").trim())
		.filter(Boolean);
	return cleaned.findLast(line => !LEAVING.test(line)) ?? cleaned.at(-1);
}

/** Text told to Chopin: the home directory as `~`, and short. Mask secrets before this. */
function plain(text: string, home = userHome()) {
	let shown = home.length > 1 ? text.replaceAll(home, "~") : text;
	return shown.length > REASON_CHARS ? `${shown.slice(0, REASON_CHARS - 1)}…` : shown;
}

/** Longer than this, a backend's output line is dropped rather than passed on unmasked. */
const LONGEST_LINE = 65_536;

/**
 * Pass a backend's stdout or stderr on to this process's own a line at a time, each as the terminal
 * shows it (see `shownText`), with `secrets` and anything token-shaped masked; `heard` hears the
 * text as it came. A line too long to hold whole is dropped, a marker in its place, since a secret
 * split across it could not be masked. Resolves once the stream closes.
 */
export function passMasked(
	stream: Readable,
	name: "stdout" | "stderr",
	secrets: () => string[],
	heard?: (text: string) => void,
	/** Whole lines it returns false for are neither heard nor passed on, as a spare's ready line. */
	keep: (line: string) => boolean = () => true,
	/** False: heard, never passed on, as a guest launch's output. */
	shown = true,
): Promise<unknown> {
	let dropped = `[chopin: dropped a ${name} line longer than ${LONGEST_LINE} characters]`;
	let pass = (text: string) => {
		heard?.(text);
		if (!text || !shown) return;
		let masked = (line: string) => redacted(line, secrets());
		process[name].write(
			text.replace(/[^\n]+/g, line => shownText(line, { limit: Infinity, masked })),
		);
	};
	let pending = "";
	let dropping = false;
	stream.setEncoding("utf8");
	stream.on("data", (chunk: string) => {
		// Whole lines, so a secret split between chunks is still masked.
		let lines = (pending + chunk).split("\n");
		pending = lines.pop()!;
		let whole: string[] = [];
		for (let line of lines) {
			// The first newline ends a line already dropped.
			if (dropping) dropping = false;
			else if (line.length > LONGEST_LINE) whole.push(dropped);
			else if (keep(line)) whole.push(line);
		}
		if (pending.length > LONGEST_LINE) {
			if (!dropping) whole.push(dropped);
			dropping = true;
			pending = "";
		}
		if (whole.length) pass(whole.map(line => `${line}\n`).join(""));
	});
	stream.once("end", () => dropping || !keep(pending) || pass(pending));
	return new Promise(resolve => stream.once("close", resolve));
}

/**
 * What a backend whose sessions run on people's AI accounts in Chopin (`managed`) is started with
 * besides what Chopin gives it: only what `managedEnvironment` permits of the connector's own
 * environment and the owner's `--env`, its agents' state in `<worktree>.agent` (see
 * `privateAgentState`), and `CHOPIN_AI=chopin`, which says its models come from Chopin. Otherwise,
 * the connector's environment and `--env` without the machine's GitHub setup, as before.
 */
export function plannerEnvironment(
	managed: boolean,
	worktree: string,
	env: Record<string, string> = {},
	store?: SessionStore,
	output?: Output,
	/** Its agents' state, where it isn't `<worktree>.agent`: a guest launch's own (see `guests.ts`). */
	agent = agentFolder(worktree),
	/** What of the connector's environment it may start from: none of it for a guest launch. */
	host: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
	if (!managed) return withoutGitHub({ ...host, ...env });
	let places = privateAgentState(agent);
	if (store) keepSessionsIn(store, places.ATOMIC_CODING_AGENT_DIR, output);
	else forgetAgentStore(places.ATOMIC_CODING_AGENT_DIR);
	return {
		...managedEnvironment(host, env),
		...places,
		CHOPIN_AI: "chopin",
	};
}

/**
 * Run the backend once; resolves with how it exited, the first line of its stderr and the one that
 * says why it exited (see `startFailureReason`). Its stdout
 * and stderr still reach this process's own, masked by `passMasked`: its credential, the --env
 * values and anything token-shaped. Aborting stops it, then kills it. A `managed` backend, whose
 * sessions run on people's AI accounts in Chopin, starts with nothing of the owner's agent setup
 * (`plannerEnvironment`) and reads none of it on disk (`Launch.agentHome`).
 */
async function launch(
	options: {
		url: string;
		document: string;
		command: string[];
		cwd: string;
		signal: AbortSignal;
		env?: Record<string, string>;
		sandbox: Sandbox;
		agentStore?: SessionStore;
		output?: Output;
		managed?: boolean;
		/** What the machine's records call the document, where not its address: a guest's id. */
		shownAs?: string;
		/**
		 * A guest launch's own folder (see `guests.ts`): its tokens and agent state are there, and
		 * nothing it prints reaches the machine's log.
		 */
		guest?: GuestFolder;
		/** Hears once that its workload started in its microVM, or never will (see `LaunchGate`). */
		booted?: () => void;
	},
	token: string,
	worktree: string,
	github: GitHubToken,
	repository: string,
	tokens?: PlannerTokenFile,
	mcp?: McpTokenFile,
): Promise<{ how: string; stderr?: string; reason?: string }> {
	let child;
	try {
		child = spawnIn(options.sandbox, {
			what: `the Planner of ${options.shownAs ?? options.document}`,
			kind: "planner",
			command: options.command,
			env: {
				// Nothing of the machine's GitHub setup: its own git, gh and agent reach GitHub with
				// Chopin's token over https, and commit as Chopin's App (see `githubEnvironment`). Never
				// spare mode, which only a spare is offered.
				...withoutSpare(
					plannerEnvironment(
						options.managed === true,
						worktree,
						options.env,
						options.agentStore,
						options.output,
						// A guest's, in a folder of its own, from none of the connector's environment: the
						// machine's paths and names are its owner's.
						options.guest ? agentFolder(options.guest.slot) : agentFolder(worktree),
						options.guest ? {} : process.env,
					),
				),
				...githubEnvironment(github, repository),
				CHOPIN_URL: options.url,
				CHOPIN_DOCUMENT: options.document,
				CHOPIN_PLANNER_TOKEN: token,
				...(tokens ? { CHOPIN_PLANNER_TOKEN_FILE: tokens.file } : {}),
				...(mcp ? { CHOPIN_MCP_TOKEN_FILE: mcp.file } : {}),
				CHOPIN_CHECKOUT: options.cwd,
				CHOPIN_WORKTREE: guestRepositoryPath(repository, options.sandbox.work),
				CHOPIN_GITHUB_TOKEN: github.token,
				CHOPIN_GITHUB_TOKEN_EXPIRES_AT: new Date(github.expiresAt).toISOString(),
			},
			stdin: "ignore",
			...plannerGuest(
				worktree,
				options.cwd,
				repository,
				options.managed === true,
				options.sandbox.work,
				options.guest?.slot,
			),
			...options.guest ? { guest: true } : {},
		});
	} catch (error) {
		options.booted?.();
		return { how: error instanceof Error ? error.message : String(error) };
	}
	// Its slot goes back once its workload starts, or after BOOT_SLOT_MS if that is never heard.
	let booted = () => {
		clearTimeout(late);
		options.booted?.();
	};
	let late = later("let the next Planner boot", BOOT_SLOT_MS, booted);
	late.unref?.();
	child.once("workload", booted);
	// Read as each line is passed on, so a GitHub token renewed meanwhile is masked too.
	let secrets = () => [
		token,
		...tokens?.secrets() ?? [],
		...mcp?.secrets() ?? [],
		...github.secrets(),
		...Object.values(options.env ?? {}),
	];
	let first: string | undefined;
	// The last lines it printed, for the one that says why it exited.
	let tail: string[] = [];
	// What a guest launch's backend prints is heard, for why it exited, and never passed on.
	let shown = !options.guest;
	let drained = Promise.all([
		passMasked(child.stdout!, "stdout", secrets, undefined, undefined, shown),
		passMasked(
			child.stderr!,
			"stderr",
			secrets,
			text => {
				let lines = text.split("\n").map(line => line.trim()).filter(Boolean);
				first ??= lines[0];
				tail.push(...lines.map(line => line.slice(0, 1000)));
				if (tail.length > TAIL_LINES) tail.splice(0, tail.length - TAIL_LINES);
			},
			undefined,
			shown,
		),
	]);
	let exited = new Promise<string>(resolve => {
		child.once("error", error => resolve(error.message));
		child.once("exit", (code, name) => resolve(name ? `signal ${name}` : `exit ${code}`));
	});
	let stop!: () => void;
	let stopped = new Promise<undefined>(resolve => {
		stop = () => resolve(undefined);
		options.signal.addEventListener("abort", stop, { once: true });
		if (options.signal.aborted) stop();
	});
	let how = await Promise.race([exited, stopped]);
	booted();
	options.signal.removeEventListener("abort", stop);
	// A backend that exited by itself may leave children in its process group; they go too. On
	// Windows its process id may already belong to another process, so nothing more is stopped.
	if (how === undefined || process.platform !== "win32") await stopBackend(child);
	how ??= await exited;
	await Promise.race([drained, Bun.sleep(500)]);
	let reason = startFailureReason(tail);
	return { how, ...(first ? { stderr: first } : {}), ...(reason ? { reason } : {}) };
}

/**
 * What a document's Planner backend is given in its microVM: the person's checkout to read, its
 * uncommitted files included; its own repository, cloned on its disk from the checkout's git
 * directory, which it reads and never writes, with the objects it needs copied so the clone outlives
 * the person's garbage collection; its tokens, and its agents' state where it runs on people's AI
 * accounts. Its disk, `<folder>.disk`, is where its repository lasts between its starts.
 */
export function plannerGuest(
	folder: string,
	checkout: string,
	repository: string,
	managed: boolean,
	work: string,
	/**
	 * A guest launch's slot in its own folder, where its tokens and agent state are (see
	 * `guests.ts`) rather than beside its disk; its checkout is its own clone.
	 */
	launch?: string,
) {
	let source = repositoryAt(checkout)?.commonDir;
	if (!source) throw new SandboxRefused(`Not run: ${checkout} is not a git checkout.`);
	// A new clone starts where the checkout is, which a linked worktree of the person's may be apart
	// from the repository's own HEAD.
	let head = gitSync(["rev-parse", "--verify", "HEAD"], { cwd: checkout }).stdout?.trim();
	return {
		cwd: guestRepositoryPath(repository, work),
		reads: [checkout],
		repository: {
			source,
			path: guestRepositoryPath(repository, work),
			dissociate: true,
			origin: `https://github.com/${repository}.git`,
			...head && /^[0-9a-f]{40,64}$/.test(head) ? { commit: head } : {},
		},
		disk: plannerDisk(folder),
		own: [tokenFolder(launch ?? folder), ...managed ? [agentFolder(launch ?? folder)] : []],
		...managed ? { agentHome: agentFolder(launch ?? folder) } : {},
	};
}

/** Reads the first non-empty line from `stream` (capped) until the stream closes. */
function firstOutputLine(stream: NodeJS.ReadableStream, set: (line: string) => void) {
	return new Promise<void>(resolve => {
		let buffered = "";
		stream.setEncoding("utf8");
		stream.on("data", (chunk: string) => {
			if (buffered.length > 8_192) return;
			buffered += chunk;
			let line = buffered.split(/\r?\n/).map(item => item.trim()).find(Boolean);
			if (line) set(line.slice(0, 500));
		});
		stream.once("end", () => resolve());
		stream.once("close", () => resolve());
		stream.once("error", () => resolve());
	});
}

/** How long a Planner command is given to clean up after a forgotten document. */
export const FORGET_TIMEOUT_MS = 2 * 60_000;

/**
 * Runs the machine's Planner command once for a document Chopin no longer has, before its slot is
 * removed, so the Planner can clean up what it kept for the document outside the disk (for example
 * sessions in the machine's agent store). Gets `CHOPIN_FORGOTTEN_DOCUMENT`, `CHOPIN_URL`, the
 * Planner's private agent state in `slot` with `agentStore` when present, and the machine's
 * sandbox/microVM, with no Chopin credential, GitHub token, checkout or worktree. Bounded by
 * `timeoutMs`; never throws, logging one dimmed line on failure.
 */
export async function forgetPlannerDocument(options: {
	url: string;
	document: string;
	slot: string;
	command: string[];
	sandbox: Sandbox;
	env?: Record<string, string>;
	agentStore?: AgentStore;
	output?: Output;
	signal?: AbortSignal;
	timeoutMs?: number;
}): Promise<void> {
	if (!options.command.length) return;
	// A pool machine's store holds no login of its own to clean up with.
	let store = options.agentStore?.repositoriesOnly ? undefined : options.agentStore;
	let secrets = [
		...Object.values(options.env ?? {}),
		...store ? [store.login.password] : [],
	];
	let fail = (detail: string) => {
		let line = shownText(detail, { masked: text => redacted(text, secrets) });
		options.output?.say(
			options.output.style.dim(
				`… Couldn't let the Planner of ${shownText(options.document)} clean up: ${line}`,
			),
		);
	};
	let home = agentFolder(options.slot);
	let inherited = plannerEnvironment(true, options.slot, options.env, store, options.output);
	let env: Record<string, string | undefined> = Object.fromEntries(
		Object.entries(withoutSpare(inherited)).filter(([name]) =>
			name === "CHOPIN_AI" || !name.toUpperCase().startsWith("CHOPIN_")
		),
	);
	env.CHOPIN_URL = options.url;
	env.CHOPIN_FORGOTTEN_DOCUMENT = options.document;
	let child;
	try {
		child = spawnIn(options.sandbox, {
			what: `the clean-up of ${options.document}'s Planner`,
			kind: "planner",
			command: options.command,
			cwd: home,
			env,
			stdin: "ignore",
			own: [home],
			agentHome: home,
		});
	} catch (error) {
		fail(error instanceof Error ? error.message : String(error));
		return;
	}
	let firstStderr: string | undefined;
	let firstStdout: string | undefined;
	let drained = Promise.all([
		firstOutputLine(child.stderr, line => firstStderr ??= line),
		firstOutputLine(child.stdout, line => firstStdout ??= line),
	]);
	let exited = new Promise<{ ok: boolean; how: string }>(resolve => {
		child.once("error", error => resolve({ ok: false, how: error.message }));
		child.once("exit", (code, signal) =>
			resolve(
				code === 0 && !signal
					? { ok: true, how: "exit 0" }
					: { ok: false, how: signal ? `signal ${signal}` : `exit ${code}` },
			));
	});
	let timeoutMs = options.timeoutMs ?? FORGET_TIMEOUT_MS;
	let timedOut = false;
	let aborted = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let stop!: () => void;
	let onAbort = () => {
		aborted = true;
		stop();
	};
	let stopped = new Promise<undefined>(resolve => {
		stop = () => resolve(undefined);
		timer = later("give up on a Planner's command", timeoutMs, () => {
			timedOut = true;
			stop();
		});
		timer.unref?.();
		if (options.signal?.aborted) onAbort();
		else options.signal?.addEventListener("abort", onAbort, { once: true });
	});
	let outcome = await Promise.race([exited, stopped]);
	clearTimeout(timer);
	options.signal?.removeEventListener("abort", onAbort);
	if (outcome === undefined || process.platform !== "win32") await stopBackend(child);
	outcome ??= await exited;
	await Promise.race([drained, Bun.sleep(500)]);
	if (outcome.ok && !timedOut && !aborted) return;
	let detail = timedOut
		? `timed out after ${Math.round(timeoutMs / 1_000)}s`
		: aborted
		? "stopped"
		: firstStderr || firstStdout
		? `${outcome.how}: ${firstStderr ?? firstStdout}`
		: outcome.how;
	fail(detail);
}

/** `env` without `CHOPIN_PLANNER_SPARE`: a cold launch is never offered spare mode. */
function withoutSpare<T>(env: Record<string, T>): Record<string, T> {
	let { CHOPIN_PLANNER_SPARE: _spare, ...rest } = env;
	return rest;
}

/** How a backend's processes are stopped: on which platform, running which commands, how patiently. */
export type Processes = {
	platform: NodeJS.Platform;
	/** Runs a command to its end; resolves with its exit code, or null when it could not run. */
	run(command: string[]): Promise<number | null>;
	/** How long a stopped process group has to exit before it is killed. */
	graceMs: number;
};

export const PROCESSES: Processes = {
	platform: process.platform,
	run: command =>
		new Promise(resolve => {
			let child = spawn(command[0]!, command.slice(1), { stdio: "ignore", windowsHide: true });
			child.once("error", () => resolve(null));
			child.once("exit", code => resolve(code));
		}),
	graceMs: STOP_GRACE_MS,
};

/**
 * Stop a backend and everything it started. On POSIX its process group gets SIGTERM, then SIGKILL
 * after the grace period unless the whole group has gone by then, even when the backend itself
 * exited first; it resolves once the group is gone, or a second after SIGKILL. On Windows
 * `taskkill /T /F` ends its process tree, or the backend alone when taskkill cannot.
 */
export async function stopBackend(
	child: {
		pid?: number | undefined;
		kill(signal?: NodeJS.Signals): boolean;
		stopMicrovm?: (graceMs: number) => Promise<void>;
	},
	processes: Processes = PROCESSES,
): Promise<void> {
	let pid = child.pid;
	// A launch in a Windows session ends with its session: gracefully, then by ending the session.
	if (processes.platform === "win32" && child.stopMicrovm) {
		return child.stopMicrovm(processes.graceMs);
	}
	if (processes.platform === "win32") {
		let code = pid ? await processes.run(["taskkill", "/T", "/F", "/PID", String(pid)]) : null;
		if (code !== 0) {
			try {
				child.kill();
			} catch { /* It has already exited. */ }
		}
		return;
	}
	// A launch still waiting for its image has no process yet: stopped, it starts none.
	if (!pid) {
		try {
			child.kill("SIGTERM");
		} catch { /* It has already exited. */ }
		return;
	}
	if (!signalGroup(pid, "SIGTERM")) return;
	// A microVM whose start failed just as it was stopped may be starting again, in a process group
	// of its own (see `startVm`), so the group is read each time.
	let group = () => child.pid ?? pid;
	let gone = async (ms: number) => {
		for (let deadline = Date.now() + ms; Date.now() < deadline;) {
			await Bun.sleep(50);
			if (!signalGroup(group(), 0)) return true;
		}
		return false;
	};
	if (await gone(processes.graceMs) || !signalGroup(group(), "SIGKILL")) return;
	await gone(1000);
}

/** Signals process group `pgid`; false once no process is left in it. */
function signalGroup(pgid: number, signal: NodeJS.Signals | 0): boolean {
	try {
		process.kill(-pgid, signal);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}
