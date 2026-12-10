import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, utimes } from "node:fs/promises";
import { basename, join } from "node:path";
import type { Readable } from "node:stream";
import type { PlannerAssignment } from "@chopin/protocol/connector";
import { checkedHow, startFailureKind } from "@chopin/protocol/planner-start";
import {
	classifyConnectorError,
	connectorMessage,
	type HostedCapabilities,
	plannerCredential,
	type PlannerStartFailure,
	reportPlannerFailure,
	reportSnapshotStatus,
	requestSnapshotGrant,
	serverHostedCapabilities,
	snapshotAlias,
} from "./machine";
import { ConnectorError } from "./mcp";
import { backoff, delay, HEALTHY_MS, transient } from "./reconnect";
import type { Output } from "./output";
import { type MemoryGitToken, memoryGitToken } from "./git-token";
import {
	githubEnvironment,
	GitHubRefused,
	type GitHubToken,
	githubToken,
	githubToolsEnvironment,
	type MemoryGitHubToken,
	memoryGitHubToken,
	revokeGitHubToken,
} from "./github-token";
import {
	type AiRelay,
	type RelayedGit,
	type RelayedMcp,
	type RelayedPlanner,
	relayReach,
	startAiRelay,
	useGitProxyPush,
} from "./ai-relay";
import { formatRelayCredentialFile } from "./credential-relay";
import {
	GITHUB_TOOLS,
	RELAY_CREDENTIALS,
	RELAY_GIT,
	RELAY_GIT_HEADER,
	withoutRelayGit,
} from "./hosted-services";
import {
	type MemoryPlannerToken,
	memoryPlannerToken,
	type PlannerTokenFile,
	plannerTokenFile,
} from "./planner-token";
import { type McpTokenFile, mcpTokenFile, type MemoryMcpToken, memoryMcpToken } from "./mcp-token";
import { signalProcessGroup } from "./processes";
import { agentFolder, plannerDisk, type StartFailures, tokenFolder } from "./workspace";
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
import { type FastForward, guestRepositoryPath } from "./launch-spec";
import type { SnapshotGrant } from "./snapshot-grant";
import type { LaunchGate } from "./launch-gate";
import { forgetResetDisk, holdDisk, stampPlannerReset } from "./planner-disks";
import { managedEnvironment, privateAgentState } from "./ai-agent";
import {
	type AgentStore,
	forgetAgentStore,
	keepSessionsIn,
	LaunchStore,
	launchStore,
	launchStores,
	MACHINE_STORE_UNAVAILABLE_LINE,
	type MachineStores,
	MachineStoreUnavailable,
	type SessionStore,
	stopLaunchStore,
} from "./machine-store";
import { atMost, background, later } from "./background";
import { wholeExit } from "./windows-exit";
import { errorLine, redacted, shownText } from "./terminal-text";
import { type LaunchLines, launchLines } from "./launch-lines";
import { PlannerImage, PlannerSnapshotBlocked } from "./planner-image";
import type { HostSnapshotPaths } from "./snapshot-engine";
import { startSnapshotService } from "./snapshot-service";

/** How long a stopped Planner backend has to exit before it is killed. */
const STOP_GRACE_MS = 5000;
/** The longest a launch holds its gate slot without hearing its workload start. */
const BOOT_SLOT_MS = 60_000;
const IMAGE_WAIT_MS = 9 * 60_000;
const IMAGE_RETRY_MS = 5_000;
/**
 * How long a Planner Chopin withdrew as it yields (see `PlannerControl.yielded`) has to exit by
 * itself before it is stopped. Chopin has closed its link, which a backend closes its sessions and
 * exits on.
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

/** What the terminal and the records call a backend's document: its id, as its address names its title. */
function named(backend: { id: string }) {
	return backend.id;
}

/**
 * The Planners Chopin asks this machine to run, each a launch of its document's people: `assign`
 * starts a backend for each document new to the list and stops each one no longer on it, saying so
 * in chopin's output. Every launch gets a fresh Planner credential, passed only in its environment
 * as CHOPIN_URL, CHOPIN_DOCUMENT and CHOPIN_PLANNER_TOKEN, beside CHOPIN_CHECKOUT, its own clone of
 * the document's repository (see `checkouts`), and CHOPIN_WORKTREE, its clone in its sandbox, kept
 * on its disk (see `plannerGuest`). A backend that exits within `healthyMs` is recorded in
 * `failures` for `chopin status`, until one stays up that long. `running` names the documents asked
 * for, by id, for the next Planner poll. `stop` stops them all.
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
	command: string[];
	checkouts: Checkouts;
	/** The connector's base dir, which holds the Planners' folders. */
	directory: string;
	output: Output;
	signal: AbortSignal;
	failures?: StartFailures;
	/** The `--env` variables connect saved, added to each backend's environment. */
	env?: Record<string, string>;
	healthyMs?: number;
	/** How long before it expires the GitHub token is replaced; for tests. */
	renewGitHubBeforeMs?: number;
	/** Where each backend starts: a sandbox of its own. */
	sandbox: Sandbox;
	agentStore?: AgentStore;
	/** The machine's store as each launch finds it as it starts, in place of `agentStore`. */
	machineStore?: MachineStores;
	/** How many Planners boot at once; a launch waits for a slot (see `launchGate`). */
	gate?: LaunchGate;
	snapshot?: HostSnapshotPaths;
	/** How long a yielded Planner has to exit by itself (`YIELD_CLOSE_MS`); for tests. */
	yieldCloseMs?: number;
	/** Hosted services declared for the Planner command (`--planner-uses`). */
	plannerUses?: readonly string[];
	/** Whether Chopin advertises `gitRelay: true`, for tests; `serverHostedCapabilities` by default. */
	gitRelay?: (signal: AbortSignal) => Promise<boolean>;
	/** Hosted service capabilities advertised by Chopin, for tests; `serverHostedCapabilities` by default. */
	hostedCapabilities?: (signal: AbortSignal) => Promise<HostedCapabilities>;
	/** Upstream base URL for the git relay, for tests; `https://github.com` by default. */
	gitUpstreamBase?: string;
	/** Redirect base URL for sibling repositories on the git relay, for tests. */
	gitRedirectBase?: string;
	/**
	 * Revokes a GitHub token minted for a relayed Planner launch once it ends or is abandoned, for
	 * tests; `revokeGitHubToken` by default.
	 */
	revokeGitHub?: (token: string, signal: AbortSignal) => Promise<void>;
}) {
	type Backend = {
		url: string;
		/** Its document's id, by which the terminal and the records name it. */
		id: string;
		stop: AbortController;
		served: Promise<void>;
		/** Set while it exited by itself and waits on Chopin's answer: whether to start it again. */
		exited?: (again: boolean) => void;
		/**
		 * Set while it stopped for good (see `held`): only a person's asking for it again starts it, and
		 * Chopin's naming it unchanged doesn't.
		 */
		halted?: (again: boolean) => void;
		/** Set while it waits out its backoff before starting again: cuts that wait short. */
		hurry?: () => void;
		/** A person asked for it again while it waited on Chopin's answer: skip the next backoff. */
		hurried?: boolean;
		/** Chopin withdrew it as it yields: it doesn't start again, and its slot goes with it. */
		yielded?: boolean;
		withdrawn?: boolean;
	};
	let running = new Map<string, Backend>();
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
		backend.withdrawn = true;
		running.delete(id);
		let late: ReturnType<typeof setTimeout> | undefined;
		if (yielded) {
			backend.yielded = true;
			// One that exited by itself waits on Chopin's answer, which this is; one stopped for good has
			// nothing running to wait for.
			if (backend.exited) backend.exited(false);
			else if (backend.halted) backend.halted(false);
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
		departing.set(id, backend);
		background(
			"let go of a Planner that left",
			backend.served.catch(() => {}).then(() => {
				clearTimeout(late);
				if (departing.get(id) === backend) departing.delete(id);
				changed();
			}),
		);
		if (!options.signal.aborted) {
			options.output.say(
				`Stopped the Planner for ${shownText(named(backend))}: ${
					(typeof reason === "string" && shownText(reason))
					|| "Chopin no longer asks this machine to run it."
				}`,
			);
		}
	};
	return {
		// One stopped for good stays named: Chopin still assigns it here, and holds a poll that names
		// what it assigns, where it would answer one that leaves it out at once, again and again.
		running: () => [...running].filter(([, backend]) => !backend.exited).map(([id]) => id),
		// Those of them stopped for good, which a Chopin that takes them hears apart, as running nowhere.
		// Each is among `running`'s: a backend waits either on Chopin's answer once it exited by itself
		// (`exited`) or on a person's asking once it stopped for good (`halted`), one at a time, as its
		// launch loop asks one and then the other.
		held: () => [...running].filter(([, backend]) => backend.halted).map(([id]) => id),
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
				backend.url = planner.url;
				// Only a backend that is not running is hurried: a running one may hold work.
				if (now.has(id)) {
					if (backend.hurry) backend.hurry();
					else if (backend.exited) backend.hurried = true;
					// One that stopped for good starts again only as a person asked.
					backend.halted?.(true);
				}
				backend.exited?.(true);
			}
			for (let [id, planner] of wanted) {
				if (running.has(id) || options.signal.aborted) continue;
				let stop = new AbortController();
				let backend: Backend = { url: planner.url, id, stop, served: Promise.resolve() };
				let signal = AbortSignal.any([options.signal, stop.signal]);
				// Placed here again while its last launch here is still going: it starts once that has.
				let before = departing.get(id)?.served.catch(() => {});
				backend.served = servePlanner({
					...options,
					document: planner.url,
					address: () => backend.url,
					id: planner.id,
					signal,
					yielded: () => backend.yielded === true,
					withdrawn: () => backend.withdrawn === true,
					...before ? { after: before } : {},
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
					held: () =>
						new Promise<boolean>(resolve => {
							let answer = (again: boolean) => {
								backend.halted = undefined;
								signal.removeEventListener("abort", stopped);
								resolve(again);
							};
							let stopped = () => answer(false);
							backend.halted = answer;
							signal.addEventListener("abort", stopped, { once: true });
							if (signal.aborted) stopped();
							// The poll names it held now: Chopin hears so at once.
							else changed();
						}),
				});
				running.set(id, backend);
			}
		},
		/** Chopin answered a Planner poll naming `asked` with no change: it wants exactly those. */
		unchanged(asked: string[]) {
			let wanted = new Set(asked);
			for (let [id, backend] of running) {
				if (!backend.exited) continue;
				if (wanted.has(id)) backend.exited(true);
				else withdraw(id, backend);
			}
		},
		async stop() {
			let all = [...running.values(), ...departing.values()];
			for (let backend of all) backend.stop.abort();
			await Promise.all(all.map(backend => backend.served));
			running.clear();
		},
	};
}

/**
 * What Chopin is told of a failed start, which it shows the document's people: how the backend
 * ended where it is an exit code or a signal, and the kind of failure its last line tells. Its last
 * lines go to Chopin apart from these, scrubbed, and only where it takes them (`lines`).
 */
export function toldChopin(
	how: string,
	line?: string,
	/** How it ended in full, where its launcher named more than `how` says (see `wholeExit`): words only. */
	shown?: string,
): Pick<PlannerStartFailure, "how" | "reason"> {
	return { how: checkedHow(shown ?? how) ?? "", reason: startFailureKind(how, line) };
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
	machineStore?: MachineStores;
	gate?: LaunchGate;
	snapshot?: HostSnapshotPaths;
	plannerUses?: readonly string[];
	gitRelay?: (signal: AbortSignal) => Promise<boolean>;
	hostedCapabilities?: (signal: AbortSignal) => Promise<HostedCapabilities>;
	gitUpstreamBase?: string;
	gitRedirectBase?: string;
	revokeGitHub?: (token: string, signal: AbortSignal) => Promise<void>;
	withdrawn?: () => boolean;
	/**
	 * Once the backend exits by itself, whether Chopin still asks for it, so it starts again.
	 * Without it, a backend that exits is always started again.
	 */
	again?: () => Promise<boolean>;
	/**
	 * Once it stopped for good, as a start that would fail the same way every time: whether a person
	 * asked for it again, so it starts again; Chopin's naming it unchanged doesn't. Without it, a
	 * backend that stopped for good is never started again.
	 */
	held?: () => Promise<boolean>;
	/** Waits out a backoff before starting again, which a person's asking may cut short. */
	pause?: (ms: number) => Promise<void>;
	/** Its last launch here, withdrawn and still going: it starts once that has gone. */
	after?: Promise<void>;
	/**
	 * Whether Chopin withdrew it as it yields: once its backend exits it doesn't start again, as it
	 * goes on elsewhere from its repository's session store.
	 */
	yielded?: () => boolean;
};

/**
 * Planners' slots still being removed, by slot: the next Planner of the same document here, as one
 * Chopin asks for again at once, starts once its predecessor's disk is gone.
 */
let leaving = new Map<string, Promise<void>>();

/**
 * Serves one document's Planner on this machine (see `runPlanner`). It keeps its disk in
 * `<base>/guests/planners` (see `guests.ts`), which goes once it no longer runs here: Chopin stopped
 * asking this machine for it, the machine left Chopin, or the connector stops. It starts again on
 * any machine from its sessions in its repository's database.
 */
async function servePlanner(options: ServedPlanner) {
	await options.after;
	let place: PlannerPlace = {};
	try {
		await runPlanner(options, place);
	} finally {
		if (place.launch) await endGuestLaunch(place.launch).catch(() => {});
		if (place.image && options.withdrawn?.()) {
			await place.image.detach().catch(() =>
				options.output.error(
					"Couldn't detach a withdrawn Planner's image. Check the pool image helper.",
				)
			);
		}
		let slot = place.slot;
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

/** What a document's Planner has on this machine: its disk's slot and its launch's folder. */
type PlannerPlace = { slot?: string; launch?: GuestFolder; image?: PlannerImage };

async function freshGrant(
	options: ServedPlanner,
	planner: string,
	id: string,
	signal: AbortSignal,
) {
	for (;;) {
		let answer = await requestSnapshotGrant(options.url, options.machine, planner, id, signal);
		if (answer.kind !== "pending") return answer;
		let status = answer.reason === "base-unavailable"
			? "base-unavailable" as const
			: "store-unavailable" as const;
		await reportSnapshotStatus(options.url, options.machine, planner, status, signal).catch(
			() => {},
		);
		await delay(Math.max(IMAGE_RETRY_MS, answer.retryAfterMs ?? 0), signal);
		signal.throwIfAborted();
	}
}

async function selectPlannerImage(
	options: ServedPlanner,
	place: PlannerPlace,
	planner: string,
	id: string,
) {
	if (!options.snapshot || options.sandbox.report.engine !== "mxc") return undefined;
	let deadline = AbortSignal.timeout(IMAGE_WAIT_MS);
	let signal = AbortSignal.any([options.signal, deadline]);
	let args = [options.url, options.machine, planner] as const;
	try {
		let answer = await freshGrant(options, planner, id, signal);
		if (answer.kind === "legacy") return undefined;
		await reportSnapshotStatus(...args, "restoring", signal);
		let image = place.image ??= new PlannerImage(
			options.snapshot,
			id,
			undefined,
			line => options.output.error(line),
		);
		let wake = await image.wake(answer.grant, signal, snapshotAlias(...args), async () => {
			let refreshed = await freshGrant(options, planner, id, signal);
			if (refreshed.kind !== "image") {
				throw new PlannerSnapshotBlocked(
					"snapshot-refused",
					"Chopin stopped authorizing the image while it was prepared.",
				);
			}
			return refreshed.grant;
		});
		return { image, wake, grant: answer.grant };
	} catch (error) {
		if (deadline.aborted && !options.signal.aborted) {
			throw new PlannerSnapshotBlocked(
				"timed-out",
				"The Planner's saved files weren't ready before its start deadline.",
			);
		}
		if (error instanceof PlannerSnapshotBlocked && error.reason === "store-unavailable") {
			await reportSnapshotStatus(...args, "store-unavailable", signal).catch(() => {});
		}
		throw error;
	}
}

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
			if (signal.aborted) return;
			if (!transient(classifyConnectorError(error))) {
				// Held from now, so someone asking for it again while its stop is recorded isn't lost.
				let resumed = options.held?.();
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
				// Started again only once someone asks for it, as Chopin may answer otherwise then.
				if (!resumed || !(await resumed)) return;
				if (signal.aborted || options.withdrawn?.() || options.yielded?.()) return;
				continue;
			}
			let wait = backoff(attempt++);
			// Where its person must sign in again, Chopin's own words say so and where: nothing on this
			// machine fixes it.
			let signIn = error instanceof ConnectorError && error.code === "requester-sign-in-required"
				? shownText(error.said ?? "", { masked: text => redacted(text, values) })
				: "";
			output.say(
				output.style.dim(
					signIn
						? `… ${signIn} Asking again in `
						: `… Can't get a Planner credential for ${shownText(document)}; retrying in `,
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
		 * What this machine's terminal, log and records call the document: its id, as its address
		 * names its title.
		 */
		let shown = id;
		let snapshot: Awaited<ReturnType<typeof selectPlannerImage>>;
		try {
			snapshot = await selectPlannerImage(options, place, credential.token, id);
		} catch (error) {
			if (signal.aborted) return;
			let message = error instanceof PlannerSnapshotBlocked || error instanceof ConnectorError
				? error.message
				: "Couldn't prepare the Planner's saved files. Check the pool image and machine log.";
			// An image larger than the pool image helper can check stays so: started again, it would be
			// refused again, so it stops, in the helper's words, which name its size and the limit.
			if (error instanceof ConnectorError && error.code === "pool-image-too-large") {
				// Held from now, so someone asking for it again while its stop is recorded isn't lost.
				let resumed = options.held?.();
				output.error(`Stopped the Planner for ${shownText(shown)}: ${shownText(message)}`);
				await reportSnapshotStatus(options.url, options.machine, credential.token, "ready", signal)
					.catch(() => {});
				await options.failures?.failed({
					kind: "planner",
					document: shown,
					how: message,
					stopped: true,
					at: Date.now(),
				});
				// Chopin is told only that it failed: none of the helper's words reach it.
				report(reportedAs, { attempts: 1, how: "", reason: "other", at: Date.now() });
				// Not started again unless someone asks for it, and then only while Chopin still has it
				// here: one withdrawn since that ask, as it yields or not, is gone.
				if (!resumed || !(await resumed)) return;
				if (signal.aborted || options.withdrawn?.() || options.yielded?.()) return;
				continue;
			}
			output.error(`Can't start the Planner for ${shownText(shown)}: ${shownText(message)}`);
			let storageWait = error instanceof PlannerSnapshotBlocked
				&& (error.reason === "store-unavailable" || error.reason === "timed-out");
			if (!storageWait) {
				await reportSnapshotStatus(options.url, options.machine, credential.token, "ready", signal)
					.catch(() => {});
				report(reportedAs, { attempts: ++streak, ...toldChopin(message), at: Date.now() });
			}
			if (options.again && !(await options.again())) return;
			await pause(backoff(attempt++));
			continue;
		}
		// Its tokens, agent state and disk in folders of its own (see `guests.ts`), and nothing it
		// prints in the machine's log.
		let slot = place.slot ??= guestPlannerSlot(options.directory, id);
		// The disk of its predecessor here, which Chopin stopped asking for, is gone first.
		await leaving.get(slot);
		await makeGuestPlannerFolder(options.directory);
		let own = place.launch = guestFolder(options.directory, `planner-${id}`);
		await makeGuestFolder(own);
		let worktree = slot;
		// A writer reset this Planner in Chopin since its disk was made: it starts afresh here too.
		await forgetResetDisk(worktree, credential.reset, { document: shown, repository, output })
			.catch(
				() => {},
			);
		let launched = Date.now();
		let tokens: PlannerTokenFile | undefined;
		let mcp: McpTokenFile | undefined;
		let memoryTokens: MemoryPlannerToken | undefined;
		let memoryMcp: MemoryMcpToken | undefined;
		let relayedMcp: RelayedMcp | undefined;
		let relayedPlanner: RelayedPlanner | undefined;
		let credentialRelayFiles: { mcpFile: string; plannerFile: string } | undefined;
		/** Where its backend keeps its Atomic sessions: its people's AI accounts in Chopin. */
		let sessions: Promise<SessionStore | undefined> = Promise.resolve(undefined);
		let outcome: { how: string; shown?: string; reason?: string; heard?: LaunchLines } | undefined;
		let github: GitHubToken | undefined;
		let fullGithub: MemoryGitHubToken | undefined;
		let gitToken: MemoryGitToken | undefined;
		let relayedGit: RelayedGit | undefined;
		let ownRelay: AiRelay | undefined;
		let handled = false;
		// It boots once its GitHub token and checkout are there: it waits for a slot of the machine's
		// launch gate, documents in the order they asked, and gives it back once its workload starts or
		// the launch ends. No slot is held while Chopin or GitHub is waited on.
		let gated: (() => void) | undefined;
		let booted = () => {
			gated?.();
		};
		// Its tokens are kept in a folder of their own, which is all of them a sandbox is shown.
		let tokenDirectory = tokenFolder(own.slot);
		await mkdir(tokenDirectory, { recursive: true, mode: 0o700 }).catch(() => {});
		// Chopin's GitHub token for the document's repository, which the backend needs before it
		// starts: a refusal stops this Planner with the reason. Chopin out of reach is retried, as a
		// failed start is. It holds its disk until its backend exits. Held by another process, the
		// launch fails and is tried again.
		// A machine that couldn't set up the store Chopin keeps starts no Planner, and says so before
		// it asks GitHub or clones anything, so nothing else stands in front of why.
		let stores = launchStores(options);
		if (stores.storeProblem) {
			let refused = new MachineStoreUnavailable(stores.storeProblem);
			let heard = launchLines();
			heard.hear(`${MACHINE_STORE_UNAVAILABLE_LINE}\n`);
			outcome = { how: refused.message, heard };
			handled = true;
			output.error(
				`Can't start the Planner for ${shownText(shown)}: ${shownText(refused.message)}`,
			);
		}
		let releaseDisk = handled
			? undefined
			: await holdDisk(plannerDisk(worktree)).catch((error: unknown) => {
				outcome = { how: error instanceof Error ? error.message : String(error) };
				handled = true;
				return undefined;
			});
		let useGitRelay = false;
		let useGitProxy = false;
		let wantGithubTools = false;
		let useGithubTools = false;
		let declaresRelayGit = options.plannerUses?.includes(RELAY_GIT) ?? false;
		let declaresGithubTools = options.plannerUses?.includes(GITHUB_TOOLS) ?? false;
		let useCredentialRelay = options.plannerUses?.includes(RELAY_CREDENTIALS) ?? false;
		let declaresRelayGitHeader = options.plannerUses?.includes(RELAY_GIT_HEADER) ?? false;
		let missing = withoutRelayGit(options.plannerUses ?? []);
		if (!handled && missing) {
			outcome = {
				how:
					`Planner declared "${missing}" without "relay-git": "${missing}" requires "relay-git".`,
			};
			handled = true;
			output.error(
				`Can't start the Planner for ${shownText(shown)}: ${shownText(outcome.how)}`,
			);
		}
		if (!handled && declaresRelayGit) {
			try {
				let capabilities: HostedCapabilities = options.hostedCapabilities
					? await options.hostedCapabilities(signal)
					: options.gitRelay
					? { gitRelay: await options.gitRelay(signal), githubTools: false, gitPush: false }
					: await serverHostedCapabilities(options.url, signal);
				useGitRelay = capabilities.gitRelay;
				useGitProxy = useGitRelay && capabilities.gitPush;
				wantGithubTools = useGitProxy && declaresGithubTools && capabilities.githubTools;
			} catch (error) {
				if (signal.aborted) {
					await releaseDisk?.();
					return;
				}
				outcome = { how: error instanceof Error ? error.message : String(error) };
				handled = true;
				output.error(
					`Can't start the Planner for ${shownText(shown)}: ${shownText(outcome.how)}`,
				);
			}
		}
		if (!handled) {
			let documentForGrant = credential.document ?? options.id;
			let revoke = options.revokeGitHub ?? revokeGitHubToken;
			let askSandboxToken = () =>
				githubToken({
					url: options.url,
					machine: options.machine,
					repository,
					purpose: "planner",
					...(documentForGrant ? { document: documentForGrant } : {}),
					...(useGitRelay
						? { uses: [RELAY_GIT], revoke }
						: options.revokeGitHub
						? { revoke }
						: {}),
					folder: tokenDirectory,
					...(options.renewGitHubBeforeMs === undefined
						? {}
						: { renewBeforeMs: options.renewGitHubBeforeMs }),
				});
			let asked: Promise<GitHubToken> | undefined = wantGithubTools ? undefined : askSandboxToken();
			let askedGit = useGitProxy
				? memoryGitToken({
					url: options.url,
					machine: options.machine,
					credential: { planner: credential.token },
					scheduled: false,
				})
				: undefined;
			let askedFull = useGitRelay && !useGitProxy
				? memoryGitHubToken({
					url: options.url,
					machine: options.machine,
					repository,
					purpose: "planner",
					...(documentForGrant ? { document: documentForGrant } : {}),
					revoke,
					...(options.renewGitHubBeforeMs === undefined
						? {}
						: { renewBeforeMs: options.renewGitHubBeforeMs }),
				})
				: undefined;
			asked?.catch(() => {});
			askedGit?.catch(() => {});
			askedFull?.catch(() => {});
			let gitEnded = false;
			let heldGitToken: MemoryGitToken | undefined;
			let heldFullGithub: MemoryGitHubToken | undefined;
			let endGitRelay = () => {
				gitEnded = true;
				relayedGit?.close();
				heldGitToken?.revokeNow();
				heldFullGithub?.revokeNow();
			};
			let openedRelay = askedGit
				? askedGit.then(heldGit => {
					heldGitToken = heldGit;
					if (gitEnded) {
						heldGit.revokeNow();
						throw new Error("This Planner's credentials ended before its git relay opened.");
					}
					let relay = options.sandbox.aiRelay?.openGit
						? options.sandbox.aiRelay
						: (ownRelay ??= startAiRelay());
					relayedGit = relay.openGit!({
						repository,
						token: () => heldGit.current(),
						authScheme: "bearer",
						proxyPush: true,
						upstreamBase: options.gitUpstreamBase ?? `${options.url.replace(/\/$/, "")}/git`,
						...(options.gitRedirectBase ? { redirectBase: options.gitRedirectBase } : {}),
						onUnauthorized: () => heldGit.refreshOnUnauthorized(),
					});
					return relayedGit;
				})
				: askedFull?.then(heldFull => {
					heldFullGithub = heldFull;
					if (gitEnded) {
						heldFull.revokeNow();
						throw new Error("This Planner's credentials ended before its git relay opened.");
					}
					let relay = options.sandbox.aiRelay?.openGit
						? options.sandbox.aiRelay
						: (ownRelay ??= startAiRelay());
					relayedGit = relay.openGit!({
						repository,
						token: () => heldFull.current(),
						...(options.gitUpstreamBase ? { upstreamBase: options.gitUpstreamBase } : {}),
						...(options.gitRedirectBase ? { redirectBase: options.gitRedirectBase } : {}),
					});
					return relayedGit;
				});
			openedRelay?.catch(() => {});
			// What needs no GitHub token is made while Chopin mints it: the files the backend reads its
			// Chopin credentials from. Its clone waits for the token, which cloning takes.
			let resolved = (openedRelay
				? openedRelay.then(relay =>
					options.checkouts.guest(
						repository,
						() =>
							asked ?? Promise.reject(new Error("github-tools launch has no sandbox GitHub token")),
						own.repo,
						true,
						{ baseUrl: relay.hostHeaderBaseUrl, key: relay.key },
					)
				)
				: options.checkouts.guest(repository, () => asked!, own.repo, true)).then(value =>
					value.root
				);
			// Making its disk holds a slot of its own, meanwhile.
			let prepared = resolved.then(
				async () => {
					let making = await options.gate?.acquire(signal).catch(() => undefined);
					if (options.gate && !making) return;
					try {
						if (!snapshot) await prepareDisk(options, shown, worktree, credential.reset);
					} finally {
						making?.();
					}
				},
				() => {},
			);
			// Its backend keeps its sessions where its own Atomic directory says: a login of its own to
			// its repository's database, renewed with its credential.
			/** Why its login to its repository's database couldn't be had: it doesn't start. */
			let storeRefused: Error | undefined;
			sessions = launchStore(
				stores.agentStore,
				{ planner: credential.token },
				privateAgentState(agentFolder(own.slot)).ATOMIC_CODING_AGENT_DIR,
				{ signal },
			).catch((error: unknown) => {
				storeRefused = error instanceof Error ? error : new Error(String(error));
				return undefined;
			});
			// By the document's id, as its launch asked: a rename changes its address.
			let files = useCredentialRelay
				? relayedCredentialFiles(
					options,
					id,
					tokenDirectory,
					credential,
					() =>
						options.sandbox.aiRelay?.openMcp && options.sandbox.aiRelay?.openPlanner
							? options.sandbox.aiRelay
							: (ownRelay ??= startAiRelay()),
					sessions,
					askedGit,
					endGitRelay,
				)
				: credentialFiles(
					options,
					id,
					tokenDirectory,
					credential,
					sessions,
					askedGit,
					endGitRelay,
				);
			// Not yet read where a failure stops the launch first.
			resolved.catch(() => {});
			files.catch(() => {});
			/** The launch stops before it starts: what was made for it meanwhile is let go. */
			let abandon = async () => {
				await prepared;
				endGitRelay();
				let made = await files.catch(() => undefined);
				if (made && "relayedMcp" in made) {
					made.relayedMcp.close();
					made.relayedPlanner.close();
					await made.memoryTokens.stop();
					await made.memoryMcp.stop();
				} else if (made) {
					await made.tokens?.stop();
					await made.mcp.stop();
				}
				await ownRelay?.close().catch(() => {});
				await stopLaunchStore(await sessions);
				await asked?.then(value => value.stop()).catch(() => {});
				await askedGit?.then(value => value.stop()).catch(() => {});
				await askedFull?.then(value => value.stop()).catch(() => {});
				await releaseDisk?.();
			};
			try {
				if (askedGit) {
					if (wantGithubTools) {
						gitToken = await askedGit;
						await openedRelay;
						if (!useGitProxyPush(relayedGit)) {
							throw new Error(
								"Chopin negotiated github-tools, but the launch git relay did not enable proxy-backed pushes.",
							);
						}
						if (!gitToken.identity) {
							throw new Error(
								"Chopin advertised githubTools without returning a commit identity for the git proxy token.",
							);
						}
						useGithubTools = true;
					} else {
						let [narrowedResult, gitResult] = await Promise.allSettled([asked!, askedGit]);
						if (narrowedResult.status === "rejected" || gitResult.status === "rejected") {
							throw narrowedResult.status === "rejected"
								? narrowedResult.reason
								: (gitResult as PromiseRejectedResult).reason;
						}
						github = narrowedResult.value;
						gitToken = gitResult.value;
						await openedRelay;
					}
				} else if (askedFull) {
					let [narrowedResult, fullResult] = await Promise.allSettled([asked!, askedFull]);
					if (narrowedResult.status === "rejected" || fullResult.status === "rejected") {
						throw narrowedResult.status === "rejected"
							? narrowedResult.reason
							: (fullResult as PromiseRejectedResult).reason;
					}
					github = narrowedResult.value;
					fullGithub = fullResult.value;
					await openedRelay;
				} else {
					github = await asked!;
				}
			} catch (error) {
				await abandon();
				booted();
				if (signal.aborted) return;
				if (error instanceof GitHubRefused) {
					// Held from now, so someone asking for it again while its stop is recorded isn't lost.
					let resumed = options.held?.();
					output.error(`Stopped the Planner for ${shownText(shown)}: ${shownText(error.message)}`);
					await options.failures?.failed({
						kind: "planner",
						document: shown,
						how: error.message,
						stopped: true,
						at: Date.now(),
					});
					report(reportedAs, { attempts: 1, ...toldChopin(error.message), at: Date.now() });
					// Nothing of this launch stays while it waits, but its document's disk.
					await endGuestLaunch(own).catch(() => {});
					place.launch = undefined;
					// Started again only once someone asks for it, as GitHub access may have changed then.
					if (!resumed || !(await resumed)) return;
					if (signal.aborted || options.withdrawn?.() || options.yielded?.()) return;
					continue;
				}
				outcome = {
					how: `Couldn't get a GitHub token for ${repository} from Chopin (${
						redacted(error instanceof Error ? error.message : String(error)).split("\n")[0]
					})`,
				};
			}
			let gitReady = Boolean(github || (useGithubTools && gitToken?.identity));
			let checkout = gitReady
				? await resolved.catch((error: unknown) => {
					outcome = { how: error instanceof Error ? error.message : String(error) };
					return undefined;
				})
				: undefined;
			// It never keeps its sessions in the machine's own database in place of its own login: it
			// starts again once Chopin can give it one.
			let preparedFiles: Awaited<typeof files> | undefined;
			if (checkout) {
				await sessions;
				if (storeRefused) {
					outcome = { how: storeRefused.message };
					checkout = undefined;
				}
			}
			if (checkout) {
				preparedFiles = await files.catch((error: unknown) => {
					outcome = {
						how: `Couldn't prepare credentials for ${shownText(shown)} (${
							redacted(error instanceof Error ? error.message : String(error)).split("\n")[0]
						})`,
					};
					return undefined;
				});
				if (!preparedFiles) checkout = undefined;
			}
			if (gitReady && !checkout) await abandon();
			if (checkout && options.gate) {
				// Its disk first, which gives its own slot back: a launch never holds one slot while it
				// waits for another.
				await prepared;
				gated = await options.gate.acquire(signal).catch(() => undefined);
				if (!gated) {
					// Stopped while it waited: nothing started.
					await abandon();
					await github?.stop();
					booted();
					return;
				}
			}
			if (checkout) {
				output.say(`› Planner for ${shownText(shown)} started.`);
				let healthy = later("record a Planner that stayed up", healthyMs, () => {
					let recorded = options.failures?.started(shown);
					// Once it stays up, what was told to Chopin about its failing is no longer true.
					if (reported) {
						reported = false;
						report(reportedAs, undefined);
					}
					return recorded;
				});
				if (preparedFiles && "relayedMcp" in preparedFiles) {
					memoryMcp = preparedFiles.memoryMcp;
					memoryTokens = preparedFiles.memoryTokens;
					relayedMcp = preparedFiles.relayedMcp;
					relayedPlanner = preparedFiles.relayedPlanner;
					credentialRelayFiles = {
						mcpFile: preparedFiles.mcpFile,
						plannerFile: preparedFiles.plannerFile,
					};
				} else if (preparedFiles) {
					({ mcp, tokens } = preparedFiles);
				}
				await prepared;
				// A token that lapsed without a renewal stops the backend, which starts again with a new one.
				let lapsed = github?.expired;
				let fullLapsed = fullGithub?.expired ?? gitToken?.expired;
				// Chopin renewed its credential as another kind of launch, or a guest's for good no more.
				let ended = memoryTokens?.ended ?? tokens?.ended;
				let store = await sessions;
				// A Planner woken from its repository's base moves to its branch's head, and Chopin hears how
				// far the branch moved since the base was built.
				let fastForward = snapshot?.wake.restored === "base"
					? baseMoved(snapshot.grant, checkout)
					: undefined;
				if (fastForward) {
					await reportSnapshotStatus(
						options.url,
						options.machine,
						credential.token,
						"ready",
						signal,
						{ baseCommit: fastForward.baseCommit, head: fastForward.head },
					).catch(() => {});
				}
				let restored = snapshot && restoredLaunch(snapshot.image, fastForward);
				let snapshotService = snapshot && startSnapshotService({
					wake: snapshot.wake,
					async save(input, captured, saveSignal, serviceSecrets) {
						let planner = memoryTokens
							? (memoryTokens.current() ?? credential.token)
							: tokens
							? (await readFile(tokens.file, "utf8")).trim()
							: credential.token;
						let answer = await requestSnapshotGrant(
							options.url,
							options.machine,
							planner,
							id,
							saveSignal,
						);
						if (answer.kind !== "image") return { saved: false, reason: "store-unavailable" };
						// Only sandbox-facing credentials go into `PlannerImage.save`'s file-backed `scan.json`.
						// Relay-held real tokens stay memory-only and never enter the Planner launch, so they are
						// excluded here rather than written in plaintext to host disk; stand-ins stay in the scan.
						let scanSecrets = useCredentialRelay
							? [
								...relayedGit ? [relayedGit.key] : [],
								...relayedMcp ? [relayedMcp.key, relayedMcp.standIn] : [],
								...relayedPlanner ? [relayedPlanner.key, relayedPlanner.standIn] : [],
								...github?.secrets() ?? [],
								...store?.secrets() ?? [],
								...serviceSecrets,
							]
							: [
								credential.token,
								planner,
								...relayedGit ? [relayedGit.key] : [],
								...tokens?.secrets() ?? [],
								...mcp?.secrets() ?? [],
								...github?.secrets() ?? [],
								...store?.secrets() ?? [],
								...serviceSecrets,
							];
						return snapshot.image.save(
							answer.grant,
							input,
							captured,
							scanSecrets,
							saveSignal,
						);
					},
				});
				// Guests reach the service only while this launch runs.
				let closePort = snapshotService
					&& options.sandbox.allowLaunchPort?.(Number(new URL(snapshotService.url).port));
				try {
					outcome = await launch(
						{
							...options,
							document,
							shownAs: shown,
							cwd: checkout,
							signal: AbortSignal.any([
								signal,
								...lapsed ? [lapsed] : [],
								...fullLapsed ? [fullLapsed] : [],
								...ended ? [ended] : [],
							]),
							guest: own,
							booted,
							// Never the machine's own store in place of one Chopin refused: then none.
							agentStore: store,
							...(relayedGit ? relayReach(relayedGit, declaresRelayGitHeader) : {}),
							...(credentialRelayFiles ? { credentialRelay: credentialRelayFiles } : {}),
							...(useGithubTools && gitToken?.identity && relayedGit
								? {
									githubTools: {
										identity: {
											identity: gitToken.identity,
											...(gitToken.starter ? { starter: gitToken.starter } : {}),
										},
										...relayReach(relayedGit, declaresRelayGitHeader),
									},
								}
								: {}),
							snapshot: snapshot && snapshotService
								? {
									image: snapshot.image,
									service: snapshotService.url,
									...(restored ? { fastForward: restored } : {}),
								}
								: undefined,
						},
						credential.token,
						worktree,
						github,
						repository,
						tokens,
						mcp,
					);
				} finally {
					closePort?.();
					await snapshotService?.close();
				}
				if (lapsed?.aborted && !signal.aborted) {
					outcome = { how: (lapsed.reason as Error).message };
				} else if (fullLapsed?.aborted && !signal.aborted) {
					outcome = { how: (fullLapsed.reason as Error).message };
				} else if (ended?.aborted && !signal.aborted) {
					outcome = { how: (ended.reason as Error).message };
				}
				endGitRelay();
				relayedMcp?.close();
				relayedPlanner?.close();
				await tokens?.stop();
				await mcp?.stop();
				await memoryTokens?.stop();
				await memoryMcp?.stop();
				await stopLaunchStore(store);
				clearTimeout(healthy);
			} else {
				output.error(
					`Can't start the Planner for ${shownText(shown)}: ${shownText(outcome!.how)}`,
				);
			}
		}
		let { how, shown: whole, reason, heard } = outcome!;
		booted();
		relayedGit?.close();
		relayedMcp?.close();
		relayedPlanner?.close();
		await ownRelay?.close().catch(() => {});
		await releaseDisk?.();
		await gitToken?.stop();
		await fullGithub?.stop();
		await github?.stop();
		// What its launch left here was its own: the next one clones again with its own token.
		await endGuestLaunch(own).catch(() => {});
		place.launch = undefined;
		// Withdrawn as it yields, it exited by itself, as its link closed: it goes on elsewhere.
		if (signal.aborted || options.yielded?.()) return;
		document = current();
		// What the backend printed may hold its credential, a GitHub token or an --env value.
		let secrets = [
			credential.token,
			...tokens?.secrets() ?? [],
			...mcp?.secrets() ?? [],
			...memoryTokens?.secrets() ?? [],
			...memoryMcp?.secrets() ?? [],
			...relayedMcp ? [relayedMcp.key, relayedMcp.standIn] : [],
			...relayedPlanner ? [relayedPlanner.key, relayedPlanner.standIn] : [],
			...relayedGit ? [relayedGit.key] : [],
			...github?.secrets() ?? [],
			...gitToken?.secrets() ?? [],
			...fullGithub?.secrets() ?? [],
			...(await sessions)?.secrets() ?? [],
			...values,
		];
		let masked = (text: string) => redacted(text, secrets);
		// What its stderr last said, and its launcher's own words, scrubbed of its secrets.
		let lines = heard?.lines(masked) ?? [];
		let ended = Date.now();
		let early = ended - launched < healthyMs;
		streak = early ? streak + 1 : 0;
		let failed = (at: number, retryAt?: number) =>
			options.failures?.failed({
				kind: "planner",
				document: shown,
				how: whole ?? how,
				...(lines.length ? { lines } : {}),
				at,
				...(retryAt === undefined ? {} : { retryAt }),
			}, secrets);
		if (options.again) {
			// Status shows a failed start while Chopin is asked whether it still wants this Planner.
			if (early) await failed(ended);
			if (!(await options.again())) return;
			document = current();
		}
		if (ended - started >= HEALTHY_MS) attempt = 0;
		let wait = backoff(attempt++);
		if (early) {
			let at = Date.now();
			await failed(at, at + wait);
			// What Chopin's people read in the document: why, and how often in a row.
			reported = true;
			report(reportedAs, {
				attempts: streak,
				...toldChopin(how, reason, whole),
				// Where Chopin takes them: an older one refuses a failure with lines.
				...(credential.takesLines && lines.length ? { lines } : {}),
				at: ended,
			});
		}
		output.say(
			output.style.dim(
				`… Planner for ${shownText(shown)} exited (${
					shownText(whole ?? how, { masked })
				}); starting it again in ${Math.ceil(wait / 1000)}s.`,
			),
		);
		await pause(wait);
	}
}

/**
 * The files a Planner backend reads its Chopin credentials from, which it may outlive its first
 * credential to read anew: its Planner credential, and the token minted from it that Chopin's own
 * tools take, renewed with it, never a GitHub token.
 */
async function relayedCredentialFiles(
	options: { url: string; machine: string; sandbox: Pick<Sandbox, "relayProxy"> },
	document: string,
	folder: string,
	credential: Awaited<ReturnType<typeof plannerCredential>>,
	getRelay: () => AiRelay,
	sessions?: Promise<SessionStore | undefined>,
	gitToken?: Promise<MemoryGitToken | undefined>,
	onGitEnded?: () => void,
) {
	let relay = getRelay();
	let relayProxy = options.sandbox.relayProxy;
	let mcpFile = join(folder, "mcp");
	let plannerFile = join(folder, "planner");
	let memoryMcp: MemoryMcpToken | undefined;
	let memoryTokens: MemoryPlannerToken | undefined;
	let relayedMcp = relay.openMcp!({
		origin: options.url,
		token: () => memoryMcp?.current(),
		refresh: signal => memoryMcp ? memoryMcp.refresh(signal) : Promise.resolve(undefined),
	});
	let relayedPlanner = relay.openPlanner!({
		origin: options.url,
		token: () => memoryTokens?.current(),
		refresh: signal => memoryTokens ? memoryTokens.refresh(signal) : Promise.resolve(undefined),
	});
	try {
		memoryMcp = await memoryMcpToken({
			url: options.url,
			machine: options.machine,
			credential: { planner: credential.token },
			scheduled: false,
			standIn: {
				file: mcpFile,
				contents: formatRelayCredentialFile(relayedMcp.url, relayedMcp.standIn),
				...(relayProxy ? { proxy: relayProxy } : {}),
			},
		});
		memoryTokens = await memoryPlannerToken({
			url: options.url,
			machine: options.machine,
			document,
			first: credential,
			standIn: {
				file: plannerFile,
				contents: formatRelayCredentialFile(relayedPlanner.url, relayedPlanner.standIn),
				...(relayProxy ? { proxy: relayProxy } : {}),
			},
			onEnded: () => {
				relayedPlanner.close();
				relayedMcp.close();
				memoryMcp?.revokeNow();
				onGitEnded?.();
			},
			renewed: async token => {
				await memoryMcp!.renew({ planner: token });
				let heldGit = await gitToken?.catch(() => undefined);
				if (heldGit) await heldGit.renew({ planner: token });
				let store = await sessions;
				if (store instanceof LaunchStore) await store.renew({ planner: token });
			},
		});
		return { memoryMcp, memoryTokens, relayedMcp, relayedPlanner, mcpFile, plannerFile };
	} catch (error) {
		relayedMcp.close();
		relayedPlanner.close();
		await memoryMcp?.stop().catch(() => {});
		await memoryTokens?.stop().catch(() => {});
		throw error;
	}
}

async function credentialFiles(
	options: { url: string; machine: string },
	document: string,
	folder: string,
	credential: Awaited<ReturnType<typeof plannerCredential>>,
	/** Where its sessions are kept: a login of its own is asked for again with each new credential. */
	sessions?: Promise<SessionStore | undefined>,
	/** The launch's memory-only git proxy token, renewed alongside the Planner credential. */
	gitToken?: Promise<MemoryGitToken | undefined>,
	/** Synchronously closes the launch's git relay and revokes its git token on terminal Planner decisions. */
	onGitEnded?: () => void,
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
		...(onGitEnded ? { onEnded: onGitEnded } : {}),
		renewed: async token => {
			await mcp.renew({ planner: token });
			let heldGit = await gitToken?.catch(() => undefined);
			if (heldGit) await heldGit.renew({ planner: token });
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
	// The reset of its Planner it is from after.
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

/** Longer than this, a backend's output line is dropped rather than heard. */
const LONGEST_LINE = 65_536;

/**
 * Hears a backend's stdout or stderr a line at a time (`heard`), and passes none of it on: what it
 * prints is its requester's. A line too long to hold whole is dropped. Resolves once the stream
 * closes.
 */
export function heardLines(stream: Readable, heard?: (text: string) => void): Promise<unknown> {
	let pending = "";
	let dropping = false;
	stream.setEncoding("utf8");
	stream.on("data", (chunk: string) => {
		let lines = (pending + chunk).split("\n");
		pending = lines.pop()!;
		let whole: string[] = [];
		for (let line of lines) {
			// The first newline ends a line already dropped.
			if (dropping) dropping = false;
			else if (line.length <= LONGEST_LINE) whole.push(line);
		}
		if (pending.length > LONGEST_LINE) {
			dropping = true;
			pending = "";
		}
		if (whole.length) heard?.(whole.map(line => `${line}\n`).join(""));
	});
	stream.once("end", () => dropping || !pending || heard?.(pending));
	return new Promise(resolve => stream.once("close", resolve));
}

/**
 * What a backend, whose sessions run on its people's AI accounts in Chopin, is started with besides
 * what Chopin gives it: only what `managedEnvironment` permits of the connector's own environment
 * and the operator's `--env`, its agents' state in `<worktree>.agent` (see `privateAgentState`), and
 * `CHOPIN_AI=chopin`, which says its models come from Chopin.
 */
export function plannerEnvironment(
	worktree: string,
	env: Record<string, string> = {},
	store?: SessionStore,
	output?: Output,
	/** Its agents' state, where it isn't `<worktree>.agent`: a guest launch's own (see `guests.ts`). */
	agent = agentFolder(worktree),
	/** What of the connector's environment it may start from: none of it for a guest launch. */
	host: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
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
 * Run the backend once; resolves with how it exited, the line of its stderr that says why (see
 * `startFailureReason`), which reaches Chopin as the kind of failure it tells (see `toldChopin`),
 * and what it printed of why (`heard`, see `launchLines`). Nothing it prints is passed on to this
 * terminal or the log. Aborting stops it, then kills it. Its sessions run
 * on its people's AI accounts in Chopin, and it starts with nothing of the machine's agent setup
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
		/** What the machine's records call the document: its id. */
		shownAs?: string;
		/**
		 * Its launch's own folder (see `guests.ts`): its tokens and agent state are there, and
		 * nothing it prints reaches the machine's log.
		 */
		guest: GuestFolder;
		/** Hears once that its workload started in its sandbox, or never will (see `LaunchGate`). */
		booted?: () => void;
		/** Where its git reaches its git relay: with the key in the URL's path, or, with `gitRelayKey`, in a header. */
		gitRelayBaseUrl?: string;
		gitRelayKey?: string;
		credentialRelay?: { mcpFile: string; plannerFile: string };
		githubTools?: {
			identity: Pick<GitHubToken, "identity" | "starter">;
			gitRelayBaseUrl: string;
			gitRelayKey?: string;
		};
		snapshot?: { image: PlannerImage; service: string; fastForward?: FastForward };
	},
	token: string,
	worktree: string,
	github: GitHubToken | undefined,
	repository: string,
	tokens?: PlannerTokenFile,
	mcp?: McpTokenFile,
): Promise<{ how: string; shown?: string; reason?: string; heard?: LaunchLines }> {
	let child;
	try {
		child = spawnIn(options.sandbox, {
			what: `the Planner of ${options.shownAs ?? options.document}`,
			kind: "planner",
			command: options.command,
			env: {
				// Nothing of the machine's GitHub setup: its own git, gh and agent reach GitHub with
				// Chopin's token over https, and commit as Chopin's App (see `githubEnvironment`), or
				// with `CHOPIN_GITHUB_TOOLS=1` and no App token when `github-tools` is active. Its
				// agents' state is in a folder of its own, from none of the connector's environment.
				...plannerEnvironment(
					worktree,
					options.env,
					options.agentStore,
					options.output,
					agentFolder(options.guest.slot),
					{},
				),
				...(github
					? {
						...githubEnvironment(
							github,
							repository,
							options.gitRelayBaseUrl
								? {
									gitRelayBaseUrl: options.gitRelayBaseUrl,
									...(options.gitRelayKey ? { gitRelayKey: options.gitRelayKey } : {}),
								}
								: undefined,
						),
						CHOPIN_GITHUB_TOKEN: github.token,
						CHOPIN_GITHUB_TOKEN_EXPIRES_AT: new Date(github.expiresAt).toISOString(),
					}
					: options.githubTools
					? githubToolsEnvironment(
						options.githubTools.identity,
						repository,
						options.githubTools.gitRelayBaseUrl,
						options.githubTools.gitRelayKey,
					)
					: {}),
				CHOPIN_URL: options.url,
				CHOPIN_DOCUMENT: options.document,
				...(options.credentialRelay
					? {
						CHOPIN_PLANNER_TOKEN_FILE: options.credentialRelay.plannerFile,
						CHOPIN_MCP_TOKEN_FILE: options.credentialRelay.mcpFile,
					}
					: {
						CHOPIN_PLANNER_TOKEN: token,
						...(tokens ? { CHOPIN_PLANNER_TOKEN_FILE: tokens.file } : {}),
						...(mcp ? { CHOPIN_MCP_TOKEN_FILE: mcp.file } : {}),
					}),
				CHOPIN_CHECKOUT: options.cwd,
				CHOPIN_WORKTREE: guestRepositoryPath(repository, options.sandbox.work),
				...(options.snapshot
					? { CHOPIN_SNAPSHOT_SERVICE: options.snapshot.service, ATOMIC_SNAPSHOTS: "0" }
					: {}),
			},
			stdin: "ignore",
			...(options.snapshot
				? {
					cwd: join(
						options.snapshot.image.exportWork,
						basename(guestRepositoryPath(repository, options.sandbox.work)),
					),
					reads: [options.cwd],
					own: [tokenFolder(options.guest.slot), agentFolder(options.guest.slot)],
					agentHome: agentFolder(options.guest.slot),
					snapshot: {
						exportsDirectory: options.snapshot.image.paths.exportsDirectory,
						slot: options.snapshot.image.slot,
					},
					...(options.snapshot.fastForward ? { fastForward: options.snapshot.fastForward } : {}),
				}
				: plannerGuest(
					worktree,
					options.cwd,
					repository,
					options.sandbox.work,
					options.guest.slot,
				)),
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
	// The last lines it printed, for the one that says why it exited.
	let tail: string[] = [];
	// And for what its machine keeps and Chopin is told of why (see `launchLines`), from either
	// stream: a backend may say why it stops on its standard output, as its log.
	let heard = launchLines();
	// The machine's pool had no room for it in time: what its stderr then carries is the connector's
	// own words about the machine, which name other launches, and none of it is its own to tell.
	let noRoom = false;
	child.once("no-room", () => noRoom = true);
	// Whole lines, each stream's own: one's last line, cut short, never runs into the other's.
	let hear = (text: string) => heard.hear(text.endsWith("\n") ? text : `${text}\n`);
	let drained = Promise.all([
		heardLines(child.stdout!, hear),
		heardLines(child.stderr!, text => {
			hear(text);
			let lines = text.split("\n").map(line => line.trim()).filter(Boolean);
			tail.push(...lines.map(line => line.slice(0, 1000)));
			if (tail.length > TAIL_LINES) tail.splice(0, tail.length - TAIL_LINES);
		}),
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
	// Windows its process id may already belong to another process, unless it ran in a Windows
	// session whose cleanup (`stopSession`) must still finish.
	if (how === undefined || process.platform !== "win32" || child.stopSession) {
		await stopBackend(child);
	}
	how ??= await exited;
	await atMost(drained, 500);
	// On Windows Bun keeps only an exit code's low byte: the session helper's launcher names the
	// rest last, a line that is the connector's to read, never the backend's why.
	let whole = wholeExit(how, tail);
	if (whole) {
		tail.pop();
		heard.forget(whole.line);
	}
	let reason = startFailureReason(tail);
	return {
		how,
		...(whole ? { shown: whole.how } : {}),
		...(reason ? { reason } : {}),
		...(noRoom ? {} : { heard }),
	};
}

/**
 * What a document's Planner backend is given in its sandbox: its own checkout to read, made with
 * its launch's own token; its own repository, cloned on its disk from that checkout's git directory,
 * which it reads and never writes, with the objects it needs copied so the clone outlives the
 * checkout; its tokens and its agents' state, in its launch's own folder, `launch` (see
 * `guests.ts`). Its disk, `<folder>.disk`, is where its repository lasts between its starts.
 */
/**
 * What a restored Planner's launch runs before its agent (`FastForward`): a move to `moved`'s head,
 * through the folder its image names for it, and, moving or not, the removal of whatever an earlier
 * launch from the image left in that folder. Nothing for an image no launch was ever to move.
 */
export function restoredLaunch(
	image: Pick<PlannerImage, "fastForwardFolder">,
	moved?: { source: string; head: string },
): FastForward | undefined {
	let folder = image.fastForwardFolder(!!moved);
	if (!folder) return undefined;
	return { folder, ...moved ? { source: moved.source, head: moved.head } : {} };
}

/**
 * How far a Planner woken from its repository's base is behind its branch: the commit the base was
 * built from, the head of `checkout`, the host's own checkout of the branch, and its git directory,
 * which the guest fetches the head from. None when the branch is still where the base was built.
 */
export function baseMoved(grant: SnapshotGrant, checkout: string) {
	let baseCommit = grant.base.commit;
	if (!baseCommit) return undefined;
	let source = repositoryAt(checkout)?.commonDir;
	let head = gitSync(["rev-parse", "--verify", "HEAD"], { cwd: checkout }).stdout?.trim();
	if (!source || !head || !/^[0-9a-f]{40}$/.test(head) || head === baseCommit) return undefined;
	return { baseCommit, head, source };
}

export function plannerGuest(
	folder: string,
	checkout: string,
	repository: string,
	work: string,
	launch: string,
) {
	let source = repositoryAt(checkout)?.commonDir;
	if (!source) throw new SandboxRefused(`Not run: ${checkout} is not a git checkout.`);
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
		own: [tokenFolder(launch), agentFolder(launch)],
		agentHome: agentFolder(launch),
	};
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
		stopSession?: (graceMs: number) => Promise<void>;
	},
	processes: Processes = PROCESSES,
): Promise<void> {
	let pid = child.pid;
	// A launch in a Windows session ends with its session: gracefully, then by ending the session.
	if (child.stopSession) {
		return child.stopSession(processes.graceMs);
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
	if (pid === undefined) {
		try {
			child.kill("SIGTERM");
		} catch { /* It has already exited. */ }
		return;
	}
	if (!signalGroup(pid, "SIGTERM")) return;
	// The group is read each time: a launch whose start failed just as it was stopped may be starting
	// again, in a process group of its own.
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

/** Signals process group `pgid`; false once no process is left in it (or `pgid` is invalid). */
function signalGroup(pgid: number | undefined, signal: NodeJS.Signals | 0): boolean {
	try {
		return signalProcessGroup(pgid, signal);
	} catch {
		return true;
	}
}
