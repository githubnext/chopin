/**
 * The connector's human-facing terminal lines. Messages go to stdout so terminals don't paint them
 * as errors; failures go to stderr. ANSI styling only reaches a TTY and honours `NO_COLOR`.
 */
import { blockedText, type BuildEnding } from "./ending";
import { shownText } from "./terminal-text";

type Stream = { write(text: string): unknown; isTTY?: boolean };

const CODES = {
	bold: [1, 22],
	dim: [2, 22],
	underline: [4, 24],
	cyan: [36, 39],
	green: [32, 39],
	red: [31, 39],
} as const;

export type Style = Record<keyof typeof CODES, (text: string) => string>;

export function style(enabled: boolean): Style {
	return Object.fromEntries(
		Object.entries(CODES).map((
			[name, [open, close]],
		) => [name, (text: string) => enabled ? `\x1b[${open}m${text}\x1b[${close}m` : text]),
	) as Style;
}

export function colorful(stream: Stream, env: Record<string, string | undefined> = process.env) {
	return !!stream.isTTY && !env.NO_COLOR;
}

export type JobKind = "build" | "rebuild" | "investigation" | "spike";

const VERBS: Record<JobKind, string> = {
	build: "Building",
	rebuild: "Building changes for",
	investigation: "Investigating",
	spike: "Prototyping",
};

/** A brief can be paragraphs long; the terminal names it by its first line. */
function headline(text: string) {
	return shownText(text.trim().split("\n")[0]!, { limit: 80 });
}

/** A short duration for the terminal: `40 s`, or `2 min 5 s` from a minute up. */
function span(ms: number) {
	let seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds} s`;
	let rest = seconds % 60;
	return `${Math.floor(seconds / 60)} min${rest ? ` ${rest} s` : ""}`;
}

/** A run's name before its lines: its first line, cut to 32 characters. */
function runName(text: string) {
	return shownText(text.trim().split("\n")[0]!, { limit: 32 });
}

/** `stream`, with `mark()` before each line that has text, while it gives one. */
function marked(stream: Stream, mark: () => string): Stream {
	return {
		...(stream.isTTY === undefined ? {} : { isTTY: stream.isTTY }),
		write: text => {
			let before = mark();
			return stream.write(before ? text.replace(/^(?=.)/gm, before) : text);
		},
	};
}

export type Output = ReturnType<typeof lines> & {
	/**
	 * The lines of one run named `name`, each starting with that name while `alongside` says other
	 * runs go beside it, so the terminal says whose each is.
	 */
	forRun(name: string, alongside: () => boolean): Output;
};

export function createOutput(
	out: Stream = process.stdout,
	err: Stream = process.stderr,
	env: Record<string, string | undefined> = process.env,
): Output {
	return {
		...lines(out, err, env),
		forRun(name, alongside) {
			let mark = (stream: Stream) => {
				let dim = style(colorful(stream, env)).dim;
				return () => alongside() ? `${dim(`${runName(name)} │`)} ` : "";
			};
			return createOutput(marked(out, mark(out)), marked(err, mark(err)), env);
		},
	};
}

function lines(out: Stream, err: Stream, env: Record<string, string | undefined>) {
	let s = style(colorful(out, env));
	let e = style(colorful(err, env));
	let say = (...lines: string[]) => {
		out.write(lines.join("\n") + "\n");
	};
	return {
		style: s,
		pairing(repository: string, url: string, code: string) {
			say(
				"",
				s.bold(`Chopin connector for ${repository}`),
				"",
				"1. Open this link and sign in:",
				`   ${s.underline(s.cyan(shownText(url)))}`,
				"",
				"2. Check the page shows:",
				`   ${s.bold(shownText(code))}`,
				"",
			);
		},
		/** Connected, with the repositories of the checkouts it registered. */
		connected(checkouts: string[]) {
			say(
				`${s.green("✓ Connected.")}`,
				s.dim(
					"  Work you start in documents of any repository you can push to runs here. Ctrl-C "
						+ "disconnects.",
				),
				s.dim(
					checkouts.length
						? `  It uses your checkouts of ${checkouts.join(", ")} and clones any other.`
						: "  It clones each repository the first time work needs it.",
				),
				"",
			);
		},
		/** `dropped` when a working connection failed, rather than the first attempt to connect. */
		unreachable(cause: string, dropped: boolean) {
			say(
				`${s.dim("…")} ${dropped ? "Lost the connection to" : "Can't reach"} Chopin (${
					shownText(cause)
				}).`,
			);
		},
		reconnecting(ms: number) {
			say(s.dim(ms ? `  Reconnecting in ${Math.ceil(ms / 1000)}s.` : "  Reconnecting now."));
		},
		stillReconnecting() {
			say(s.dim("  Still reconnecting, at most 5 minutes apart. Ctrl-C stops."));
		},
		reconnected() {
			say(s.green("✓ Reconnected."), "");
		},
		job(kind: JobKind, title: string, path: string) {
			say(`› ${VERBS[kind]} ${headline(title)}`, s.dim(`  ${path}`));
		},
		/** What model and thinking level a build's agent runs, and why. */
		model(text: string) {
			say(s.dim(`  ${text}`));
		},
		/**
		 * A call failed during a run and dropped the connection, so the next call registers this
		 * machine again and Chopin sees a new connection carry on the run.
		 */
		runConnectionLost(cause: string) {
			say(
				s.dim(
					`  … Lost the connection to Chopin during a run (${
						shownText(cause)
					}). Registering this machine `
						+ "again; the agent keeps working.",
				),
			);
		},
		runReconnected() {
			say(s.dim("  ✓ Registered this machine with Chopin again; the run goes on."));
		},
		/** A run lost contact with Chopin; its agent keeps working. */
		offline() {
			say(
				s.dim(
					"  … Lost contact with Chopin. The agent keeps working; reports wait until it is back.",
				),
			);
		},
		/**
		 * A run's retry to reach Chopin failed again: how many retries, how long since contact was
		 * lost, and the failure's kind alone, an HTTP status or error code, never its message.
		 */
		stillTrying(attempt: number, ms: number, kind: string) {
			say(
				s.dim(
					`  … Still trying to reach Chopin (attempt ${attempt}, ${span(ms)}, ${
						shownText(kind)
					}), the run `
						+ "keeps going.",
				),
			);
		},
		/** Back in contact after `ms` out of reach. */
		online(ms: number) {
			say(s.dim(`  ✓ Back in contact with Chopin after ${span(ms)}.`));
		},
		finished() {
			say(`  ${s.green("✓")} Finished`, "");
		},
		/**
		 * A build's agent ended its turn, and Chopin said how the build ended: blocked on a task and
		 * why, finished with the pull requests it opened, or with tasks left. A server that says
		 * nothing gets plain Finished.
		 */
		ended(ending?: BuildEnding) {
			if (ending?.kind === "blocked") {
				return say(`  ${s.dim(`✗ Blocked: ${shownText(blockedText(ending))}.`)}`, "");
			}
			if (ending?.kind === "unfinished") {
				return say(
					`  ${s.dim("✗ Ended with tasks left; Build plan in Chopin builds them again.")}`,
					"",
				);
			}
			if (ending?.kind === "returned") {
				return say(
					`  ${s.dim(`✗ Returned for changes: ${shownText(ending.reason).replace(/\.+$/, "")}.`)}`,
					"",
				);
			}
			if (ending?.kind === "finished") {
				let tasks = `${ending.tasks} ${ending.tasks === 1 ? "task" : "tasks"}`;
				let opened = ending.pullRequests.length
					? `, ${ending.pullRequests.map(pull => shownText(pull)).join(", ")}`
					: "";
				return say(`  ${s.green("✓")} Finished: ${tasks}${opened}`, "");
			}
			say(`  ${s.green("✓")} Finished`, "");
		},
		/** Ctrl-C here, or `why`: a person's Stop in Chopin, which names them. */
		stopped(why = "Stopped from the connector terminal.") {
			say(`  ${s.dim(`✗ ${shownText(why)}`)}`, "");
		},
		/**
		 * How a run failed, in its error's and its agent's words, and the agent's last stderr lines,
		 * shown when debugging didn't already show them.
		 */
		failed(message: string, agent: string[] = []) {
			let tail = env.CHOPIN_DEBUG === "1"
				? []
				: agent.map(line => e.dim(`  agent │ ${shownText(line)}`));
			err.write([`  ${e.red(`✗ Failed: ${shownText(message)}`)}`, ...tail, "", ""].join("\n"));
		},
		error(message: string) {
			err.write(`${e.red(message)}\n`);
		},
		/** The agent's own stderr is noise unless debugging; it never looks like a Chopin error. */
		agent(text: string) {
			if (env.CHOPIN_DEBUG !== "1") return;
			let lines = text.replace(/\n$/, "").split("\n");
			err.write(lines.map(line => e.dim(`  agent │ ${shownText(line)}`)).join("\n") + "\n");
		},
		say,
	};
}
