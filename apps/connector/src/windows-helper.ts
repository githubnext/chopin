import { connect as connectPipe, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { askPipe, PipeFailed } from "./windows-pipe";

/**
 * The session helper, a Windows service Chopin's setup installs once with the owner's consent,
 * which gives each launch's session a network of its own (`apps/session-helper`). It answers the
 * owner recorded at install, one JSON line per connection to its pipe.
 */
export const HELPER_PIPE = "\\\\.\\pipe\\chopin-session-helper";

/**
 * The program that shows a launch a folder of the person's, read-only and live, installed beside the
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

/** What the person does about a session helper that isn't there, or isn't Chopin's. */
const HELPER_FIX =
	"Run `chopin windows setup` from your own shell; Windows asks an administrator to approve it.";

/** How long a request waits for the helper's pipe to be free or to appear (its service starting). */
const HELPER_WAIT_MS = 5_000;

export type HelperAnswer =
	| {
		ok: true;
		compartment?: number;
		sid?: string;
		removed?: string[];
		records?: number;
		version?: string;
		ended?: Array<{ agentUserName: string; reason: string }>;
	}
	| { ok: false; code: string; message: string };

/** The helper refused a request, or couldn't be reached: its words say why. */
export class HelperRefused extends Error {
	override name = "HelperRefused";
	constructor(readonly code: string, message: string) {
		super(message);
	}
}

export type SessionHelper = {
	/**
	 * Gives the session of `agentUserName` a network of its own whose only way out is the proxy on
	 * `proxyPort`, each connection opened with `secret`; answers its compartment.
	 */
	attach(request: {
		agentUserName: string;
		appId: string;
		proxyPort: number;
		secret: string;
	}): Promise<number>;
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
	 * The owner's launches the helper found must end, by agent account, with why: one that reached
	 * the DNS Client in the moment after its restart, before it denied the launch again.
	 */
	ended(): Promise<Map<string, string>>;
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
					setTimeout(attempt, 100);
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
			let { compartment } = await ask({ op: "attach", ...request });
			if (typeof compartment !== "number") {
				throw new HelperRefused("malformed", "The session helper gave the session no network.");
			}
			return compartment;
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
		async ended() {
			let { ended } = await ask({ op: "status" });
			return new Map((ended ?? []).map(launch => [launch.agentUserName, launch.reason]));
		},
	};
}
