import { connect as connectPipe, type Socket } from "node:net";
import { dirname, join } from "node:path";
import type { AgentKind } from "@chopin/protocol/connector";
import { askPipe, PipeFailed } from "./windows-pipe";
import { later } from "./background";

/**
 * The session helper, a Windows service Chopin's setup installs once with the owner's consent,
 * which gives each launch's session a network of its own (`apps/session-helper`). It answers the
 * owner recorded at install, one JSON line per connection to its pipe.
 */
export const HELPER_PIPE = "\\\\.\\pipe\\chopin-session-helper";

/**
 * The program that shows a launch its repository's source, read-only and live, installed beside the
 * helper: `chopin-checkout-projection <folder> <where>`, run as the person, until its stdin closes.
 */
export const PROJECTION_PROGRAM = join(
	process.env.ProgramFiles || "C:\\Program Files",
	"Chopin",
	"chopin-checkout-projection.exe",
);

/** The session helper's service, and its program as the setup installs it beside the projection. */
export const HELPER_SERVICE = "ChopinSessionHelper";
export const HELPER_PROGRAM = join(dirname(PROJECTION_PROGRAM), "chopin-session-helper.exe");

/** What an administrator does about a session helper that isn't there, or isn't Chopin's. */
const HELPER_FIX =
	"Run `chopin windows setup --for <the local user chopin runs as>` as an administrator.";

/**
 * The least version of the helper this chopin works with: the first that makes each launch's
 * agent-desktop lock folder (setup making their parent before it installs it), after the first that
 * says whether Windows gives a launch a network of its own here (`probe`).
 */
export const HELPER_VERSION = "0.4.0";

/** A version's numbers, major first, or undefined if it isn't one. */
function versionParts(text: string) {
	return /^\d+\.\d+\.\d+$/.test(text) ? text.split(".").map(Number) : undefined;
}

/** Whether the helper of `version` is older than `HELPER_VERSION`, or of a version no helper has. */
export function helperTooOld(version: string) {
	let have = versionParts(version);
	let least = versionParts(HELPER_VERSION)!;
	if (!have) return true;
	for (let i = 0; i < least.length; i++) {
		if (have[i] !== least[i]) return have[i]! < least[i]!;
	}
	return false;
}

/** How long a request waits for the helper's pipe to be free or to appear (its service starting). */
const HELPER_WAIT_MS = 5_000;

export type HelperAnswer =
	| {
		ok: true;
		compartment?: number;
		job?: string;
		launcher?: string;
		memoryUsed?: number;
		launches?: number;
		sharedBudget?: boolean;
		sid?: string;
		removed?: string[];
		records?: number;
		version?: string;
		ended?: Array<{ agentUserName: string; reason: string; code?: string }>;
		endWithOwner?: boolean;
		sessionId?: number;
	}
	| { ok: false; code: string; message: string };

/** The helper refused a request, or couldn't be reached: its words say why. */
export class HelperRefused extends Error {
	override name = "HelperRefused";
	constructor(readonly code: string, message: string) {
		super(message);
	}
}

/**
 * What an attach gave a launch's session: its network's compartment, and, where it was given a
 * share, the job that holds every process of the session to it, which each program of the launch
 * joins by being started through `launcher` (`<launcher> launch <job>`, its words in `CHOPIN_LAUNCH`).
 */
export type Attached = {
	compartment: number;
	job?: { name: string; launcher: string };
	/** The helper ends the launch when the process that attached it exits (`endWithOwner`). */
	endsWithOwner?: true;
	/** The Windows session the helper found the launch's account signed into, and gave the network. */
	sessionId?: number;
};

/** The environment variable the launcher is given a launch's program in (the helper's `LAUNCH_ENV`). */
const LAUNCH_ENV = "CHOPIN_LAUNCH";

/**
 * `command`, with `env`, as it runs in a launch's session: through the launcher, which joins it to
 * the launch's `job` before it starts it, so it and everything it starts are held to the launch's
 * share from their first instruction (`chopin-session-helper launch`); as it is, for a launch with
 * no job. The program's words go to the launcher in `LAUNCH_ENV`, never on its command line, which
 * the session's runner may hand to cmd.exe, whose quoting would change them.
 */
export function inJob(
	job: Attached["job"],
	command: string[],
	env: Record<string, string | undefined>,
): { command: string[]; env: Record<string, string | undefined> } {
	if (!job) return { command, env };
	return {
		command: [job.launcher, "launch", job.name],
		env: { ...env, [LAUNCH_ENV]: JSON.stringify(command) },
	};
}

export type SessionHelper = {
	/**
	 * Gives the session of `agentUserName` a network of its own whose only way out is the proxy on
	 * `proxyPort`, each connection opened with `secret`, and, given its `memoryMib` and `cpus`, a job
	 * that holds the session to that share of the machine; `kind` says whether the launch is a Planner
	 * or a build, for a pool that shares one budget. A helper older than one that takes `kind`
	 * refuses it as `malformed`. With `endWithOwner`, the helper ends the launch, every process of its
	 * account, when the process that attached it, this one, exits; its answer says whether it will.
	 */
	attach(request: {
		agentUserName: string;
		appId: string;
		proxyPort: number;
		secret: string;
		memoryMib?: number;
		cpus?: number;
		kind?: AgentKind;
		endWithOwner?: true;
	}): Promise<Attached>;
	/** Whether the helper ends a launch attached `endWithOwner` when its owner exits. */
	endsWithOwner?(): Promise<boolean>;
	/**
	 * Holds the launches of the Chopin of `appId` to `memoryMib` and, where given, `cpus` together
	 * from now on; answers what they commit together now, in bytes. With `sharedBudget`, its launches
	 * share the pool as one budget, a Planner kept and a build ended first when memory runs out, and
	 * the answer's `sharedBudget` says whether the helper holds every launch that way now. A helper
	 * older than one that shares a budget refuses `sharedBudget` as `malformed`.
	 */
	pool(request: { appId: string; memoryMib: number; cpus?: number; sharedBudget?: true }): Promise<{
		memoryUsed: number;
		launches: number;
		sharedBudget: boolean;
	}>;
	/**
	 * Makes `agentUserName` a member of `group`, a group of this Chopin's for one Planner, made if it
	 * isn't there yet; answers the group's SID. It must come before the session signs in, since
	 * membership enters an account's token only then.
	 */
	join(request: { agentUserName: string; appId: string; group: string }): Promise<string>;
	/** Deletes `group`, a Planner's group the helper made, once that Planner is forgotten. */
	drop(group: string): Promise<void>;
	/** Takes the session's network back once nothing of the session runs, and its account out of every group. */
	detach(agentUserName: string): Promise<void>;
	/** Takes back the networks of the owner's sessions that are gone; answers their accounts. */
	sweep(): Promise<string[]>;
	/** The helper's version, or a `HelperRefused` saying why it can't be reached. */
	status(): Promise<string>;
	/**
	 * Whether Windows gives a launch a network of its own here: the helper makes one and deletes it
	 * again. A `HelperRefused` says which step Windows refused, in its words.
	 */
	probe(): Promise<void>;
	/**
	 * The owner's launches the helper found must end, by agent account, with why: one that reached
	 * the DNS Client in the moment after its restart, before it denied the launch again; or a build it
	 * ended because its pool's memory was full (`outOfMemory`).
	 */
	ended(): Promise<Map<string, { reason: string; outOfMemory: boolean }>>;
};

/**
 * One request line, one answer line, on the helper's pipe once its server is known to be the
 * helper (see `askPipe`): a pipe that's busy or not there yet is tried again shortly, and one served
 * by anything else is sent nothing. `connect` stands in for the pipe in tests, unchecked.
 */
export async function askHelper(
	request: Record<string, unknown>,
	pipe = HELPER_PIPE,
	connect?: (path: string) => Socket,
	program = HELPER_PROGRAM,
): Promise<HelperAnswer> {
	if (connect) return askSocket(request, pipe, connect);
	let deadline = Date.now() + HELPER_WAIT_MS;
	// A pipe served by something else is looked at once more, a moment later: the helper restarting
	// between its pipe's server and its service being read looks the same.
	let untrusted = 0;
	for (;;) {
		let line: string;
		try {
			line = await askPipe(pipe, HELPER_SERVICE, program, `${JSON.stringify(request)}\n`, 120_000);
		} catch (error) {
			if (!(error instanceof PipeFailed)) throw error;
			if ((error.reason === "missing" || error.reason === "busy") && Date.now() < deadline) {
				await Bun.sleep(100);
				continue;
			}
			if (error.reason === "untrusted" && !untrusted++) {
				await Bun.sleep(500);
				continue;
			}
			throw new HelperRefused(
				error.reason === "untrusted" ? "not-the-helper" : "unreachable",
				error.reason === "missing"
					? `Chopin's session helper isn't running. ${HELPER_FIX}`
					: error.reason === "untrusted"
					? `Something other than Chopin's session helper serves its pipe (${error.message}), so chopin sent it nothing. ${HELPER_FIX}`
					: `Chopin's session helper couldn't be reached (${error.message}).`,
			);
		}
		try {
			return JSON.parse(line) as HelperAnswer;
		} catch {
			throw new HelperRefused("malformed", "The session helper's answer wasn't readable.");
		}
	}
}

/** `askHelper` over a stand-in socket, as tests give one. */
function askSocket(
	request: Record<string, unknown>,
	pipe: string,
	connect: (path: string) => Socket = connectPipe,
): Promise<HelperAnswer> {
	let deadline = Date.now() + HELPER_WAIT_MS;
	return new Promise((resolve, reject) => {
		let settled = false;
		let attempt = () => {
			let socket = connect(pipe);
			let said = "";
			socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
			socket.on("data", chunk => {
				said += chunk;
				let end = said.indexOf("\n");
				if (end < 0 || settled) return;
				settled = true;
				socket.destroy();
				try {
					resolve(JSON.parse(said.slice(0, end)) as HelperAnswer);
				} catch {
					reject(new HelperRefused("malformed", "The session helper's answer wasn't readable."));
				}
			});
			socket.on("error", (error: NodeJS.ErrnoException) => {
				socket.destroy();
				if (settled) return;
				if (
					Date.now() < deadline
					&& ["ENOENT", "EBUSY", "EPIPE", "ECONNRESET"].includes(error.code ?? "")
				) {
					later("ask the session helper again", 100, attempt);
					return;
				}
				settled = true;
				reject(
					new HelperRefused(
						"unreachable",
						error.code === "ENOENT"
							? `Chopin's session helper isn't running. ${HELPER_FIX}`
							: `Chopin's session helper couldn't be reached (${error.code ?? error.message}).`,
					),
				);
			});
		};
		attempt();
	});
}

function answered(answer: HelperAnswer) {
	if (!answer.ok) throw new HelperRefused(answer.code, answer.message);
	return answer;
}

export function sessionHelper(
	pipe = HELPER_PIPE,
	connect?: (path: string) => Socket,
): SessionHelper {
	let ask = (request: Record<string, unknown>) => askHelper(request, pipe, connect).then(answered);
	return {
		async attach(request) {
			let { compartment, job, launcher, endWithOwner, sessionId } = await ask({
				op: "attach",
				...request,
			});
			if (typeof compartment !== "number") {
				throw new HelperRefused("malformed", "The session helper gave the session no network.");
			}
			let ends = {
				...request.endWithOwner && endWithOwner === true ? { endsWithOwner: true as const } : {},
				...Number.isSafeInteger(sessionId) && sessionId! > 0 ? { sessionId: sessionId! } : {},
			};
			if (request.memoryMib === undefined) return { compartment, ...ends };
			if (typeof job !== "string" || typeof launcher !== "string") {
				throw new HelperRefused(
					"malformed",
					"The session helper gave the session no job to hold it to its share.",
				);
			}
			return { compartment, job: { name: job, launcher }, ...ends };
		},
		async pool(request) {
			let { memoryUsed, launches, sharedBudget } = await ask({ op: "pool", ...request });
			if (typeof memoryUsed !== "number" || typeof launches !== "number") {
				throw new HelperRefused(
					"malformed",
					"The session helper didn't say what the launches use.",
				);
			}
			return { memoryUsed, launches, sharedBudget: sharedBudget === true };
		},
		async join(request) {
			let { sid } = await ask({ op: "join", ...request });
			if (typeof sid !== "string" || !/^S-1-[0-9-]+$/.test(sid)) {
				throw new HelperRefused("malformed", "The session helper named no group.");
			}
			return sid;
		},
		async drop(group) {
			await ask({ op: "drop", group });
		},
		async detach(agentUserName) {
			await ask({ op: "detach", agentUserName });
		},
		async sweep() {
			return (await ask({ op: "sweep" })).removed ?? [];
		},
		async status() {
			return (await ask({ op: "status" })).version ?? "unknown";
		},
		async endsWithOwner() {
			return (await ask({ op: "status" })).endWithOwner === true;
		},
		async probe() {
			await ask({ op: "probe" });
		},
		async ended() {
			let { ended } = await ask({ op: "status" });
			return new Map(
				(ended ?? []).map(launch => [
					launch.agentUserName,
					{ reason: launch.reason, outOfMemory: launch.code === "out-of-memory" },
				]),
			);
		},
	};
}
