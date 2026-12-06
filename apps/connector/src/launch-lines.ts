import {
	LAUNCH_LINES_MAX,
	type LaunchLine,
	type LaunchLineSource,
	scrubbedLaunchLine,
} from "@chopin/protocol/launch-lines";
import { terminalSafe } from "@chopin/protocol/terminal-safe";

/**
 * A line the sandbox's launcher wrote, not the launch's program: MXC's `lxc-exec`, which answers a
 * request it can't run with a JSON error or a parse error, and what it runs to make the sandbox
 * (bubblewrap, and slirp4netns and nsenter for its network).
 */
const LAUNCHER =
	/^(?:bwrap|lxc-exec|slirp4netns|nsenter):|^Configuration parse error\b|^\{"error":\{/;

/** How many of the launcher's lines are kept from anywhere in what a launch printed. */
const LAUNCHER_KEPT = 3;
/** How many of its last lines are kept, for the ones that say why it ended. */
const LAST_KEPT = 8;
/**
 * Longer than this, a line is dropped whole rather than kept: never cut before it is scrubbed,
 * which would cut a secret in it short of what masks it.
 */
const LONGEST_LINE = 65_536;

/** Where a line, as a terminal shows it, came from (see `@chopin/protocol/launch-lines`). */
export function launchLineSource(line: string): LaunchLineSource {
	return LAUNCHER.test(terminalSafe(line)) ? "launcher" : "backend";
}

/**
 * Hears what a launch prints (`hear`, as it comes) and keeps what says why it ended: the launcher's
 * first lines, wherever they came, and its last lines, each whole as it was printed. `lines` gives
 * them as Chopin and `chopin status` are told them (see `@chopin/protocol/launch-lines`): each
 * whole line scrubbed first (`scrubbedLaunchLine`, with `masked`, the launch's own secrets), which
 * masks it, puts it on one line and only then cuts it to its bound, a line left empty by that
 * dropped; then the launcher's first and the last of the rest, at most `LAUNCH_LINES_MAX`.
 */
export function launchLines() {
	let pending = "";
	let dropping = false;
	let launcher: string[] = [];
	let last: string[] = [];
	let keep = (line: string) => {
		// One with nothing a terminal shows takes no place from one that says why.
		if (!terminalSafe(line)) return;
		if (launchLineSource(line) === "launcher" && launcher.length < LAUNCHER_KEPT) {
			launcher.push(line);
		}
		last.push(line);
		if (last.length > LAST_KEPT) last.shift();
	};
	return {
		hear(text: string) {
			let lines = (pending + text).split("\n");
			pending = lines.pop()!;
			for (let line of lines) {
				// The first newline ends a line already dropped.
				if (dropping) dropping = false;
				else if (line.length <= LONGEST_LINE) keep(line);
			}
			if (pending.length > LONGEST_LINE) {
				dropping = true;
				pending = "";
			}
		},
		/** Tells `line` no longer, its last time heard: a line that was the connector's to read, not why. */
		forget(line: string) {
			if (pending.trim() === line.trim()) {
				pending = "";
				return;
			}
			let at = last.findLastIndex(heard => heard.trim() === line.trim());
			if (at >= 0) last.splice(at, 1);
		},
		lines(masked: (text: string) => string = text => text): LaunchLine[] {
			let told = (line: string) => {
				let text = scrubbedLaunchLine(line, masked);
				return text ? [{ source: launchLineSource(line), text }] : [];
			};
			let heard = [...last, ...dropping ? [] : [pending]].slice(-LAST_KEPT);
			let first = launcher.flatMap(told);
			let rest = heard.filter(line => !launcher.includes(line)).flatMap(told);
			return [...first, ...rest.slice(-Math.max(0, LAUNCH_LINES_MAX - first.length))].slice(
				0,
				LAUNCH_LINES_MAX,
			);
		},
	};
}

export type LaunchLines = ReturnType<typeof launchLines>;
