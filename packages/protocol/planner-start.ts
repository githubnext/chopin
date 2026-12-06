/**
 * Why a machine's Planner backend keeps failing to start, as Chopin may tell the document's people:
 * only a kind from a fixed set and how it ended, in a checked shape. The line it printed can echo a
 * provider's refusal with the key it was sent, so it stays on the machine, in its terminal and the
 * log `chopin status` names, where its owner reads it.
 */

import { turnFailureKind } from "./agent-failure";
import { START_REASONS } from "./reasons";

/** The kinds a Planner backend fails to start for. */
export const START_FAILURE_KINDS = [
	"not-found",
	"not-allowed",
	"missing-path",
	"auth",
	"rate-limited",
	"quota",
	"sandbox",
	"other",
] as const;
export type StartFailureKind = (typeof START_FAILURE_KINDS)[number];

/** The signals a process can end on that Chopin names. */
const SIGNALS = new Set([
	"SIGABRT",
	"SIGALRM",
	"SIGBUS",
	"SIGFPE",
	"SIGHUP",
	"SIGILL",
	"SIGINT",
	"SIGKILL",
	"SIGPIPE",
	"SIGQUIT",
	"SIGSEGV",
	"SIGSYS",
	"SIGTERM",
	"SIGTRAP",
	"SIGUSR1",
	"SIGUSR2",
	"SIGXCPU",
	"SIGXFSZ",
]);

/** The largest code a Windows process can exit with: its unsigned 32-bit DWORD. */
const LARGEST_EXIT = 0xffff_ffff;

/**
 * `how` a backend ended, where it is one Chopin shows: `exit <0–255>`, `signal <name>`, or a
 * Windows process's whole exit code with its hex beside it, `exit 3221225477 (0xC0000005)`, so a
 * crash's NTSTATUS reads at once. Its own result is checked again unchanged, as the server checks
 * what a connector already checked.
 */
export function checkedHow(how: string): string | undefined {
	let exit = /^exit (0|[1-9]\d{0,9})(?: \((0x[0-9A-F]{8})\))?$/.exec(how);
	if (exit) {
		let code = Number(exit[1]);
		if (code <= 255) return exit[2] ? undefined : how;
		if (code > LARGEST_EXIT) return undefined;
		let shown = `exit ${code} (0x${code.toString(16).toUpperCase().padStart(8, "0")})`;
		return !exit[2] || shown === how ? shown : undefined;
	}
	let signal = /^signal (SIG[A-Z0-9]{2,8})$/.exec(how);
	return signal && SIGNALS.has(signal[1]!) ? how : undefined;
}

/** Whether `value` is one of the kinds (`START_FAILURE_KINDS`). */
export function isStartFailureKind(value: unknown): value is StartFailureKind {
	return START_FAILURE_KINDS.includes(value as StartFailureKind);
}

/**
 * The kind of a failed start, from how the backend ended and the last line it printed: its program
 * not found, not allowed to run, a file or folder missing, its AI provider refusing it (as
 * `turnFailureKind` tells a provider's failure), or anything else.
 */
export function startFailureKind(how: string, line = ""): StartFailureKind {
	let said = `${how}\n${line}`;
	if (/\bexit 127\b|command not found|spawn \S+ ENOENT/i.test(said)) return "not-found";
	if (/EACCES|EPERM|permission denied/i.test(said)) return "not-allowed";
	if (/ENOENT|no such file or directory/i.test(said)) return "missing-path";
	// Only a line that speaks of a provider's refusal is told as one: a word such as "credential"
	// alone is as likely the machine's own.
	if (!PROVIDER.test(line)) return "other";
	let kind = turnFailureKind({}, line);
	return kind === "auth" || kind === "rate-limited" || kind === "quota" ? kind : "other";
}

/**
 * Whose a kind of failed start is to fix: the machine's (its program, its files, what it may run: a
 * fault every machine shares is the pool's) or the person's (their AI account refused, limited or
 * out of quota, which no machine fixes). Only the machine's count against the pool: as a breaker
 * counts a server's faults and never its client's.
 */
export const START_FAILURE_SIDE: Record<StartFailureKind, "machine" | "person"> = {
	"not-found": "machine",
	"not-allowed": "machine",
	"missing-path": "machine",
	auth: "person",
	"rate-limited": "person",
	quota: "person",
	sandbox: "machine",
	other: "machine",
};

/** What a line says of an AI provider's refusal: its status, its limit, or the key it refused. */
const PROVIDER =
	/\b(?:40[123]|429)\b|rate.?limit|too many requests|quota|usage limit|api[\s_-]*key|unauthori[sz]ed/i;

/**
 * What the document's people read of a failed start: its kind and how it ended, then where its
 * owner finds the line it printed (`START_REASONS`). As a clause, which a sentence ends.
 */
export function startFailureSaid(kind: StartFailureKind, how?: string): string {
	return START_REASONS[kind](how);
}
