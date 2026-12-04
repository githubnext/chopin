import { createInterface } from "node:readline/promises";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";

/**
 * What an ACP permission request would do, as terminal lines: the tool kind and title, then the
 * actual command, the paths it touches, or its raw input.
 */
export function describePermission(request: RequestPermissionRequest): string[] {
	let call = request.toolCall;
	let lines = [`${call.kind ?? "tool"}: ${call.title ?? "Agent permission request"}`];
	let input = call.rawInput as Record<string, unknown> | undefined;
	let command = input?.command ?? input?.cmd;
	if (Array.isArray(command)) command = command.join(" ");
	if (typeof command === "string" && command.trim()) {
		lines.push(...command.trim().split("\n").map((line, index) => `${index ? "  " : "$ "}${line}`));
	} else if (call.locations?.length) {
		lines.push(
			...call.locations.map(location =>
				location.line ? `${location.path}:${location.line}` : location.path
			),
		);
	} else if (input && Object.keys(input).length) {
		let json = JSON.stringify(input);
		lines.push(json.length > 500 ? `${json.slice(0, 499)}…` : json);
	}
	return lines;
}

/** The most lines, and characters, of a permission question the terminal shows. */
export const PROMPT_LINES = 100;
export const PROMPT_CHARS = 10_000;

/**
 * A permission question's `lines` as the terminal shows them: all of them, the same array, when they
 * fit in PROMPT_LINES lines and PROMPT_CHARS characters (as code points, so no character is split);
 * else the first whole lines that fit, or, when even the first doesn't, its head ending in "…", and a
 * line that says what isn't shown and that `whole`, a file, holds every line, so the person can read
 * all the agent asks before answering, and the question stays on the screen.
 */
export function promptLines(lines: string[], whole: string): string[] {
	let sizes = lines.map(line => [...line].length);
	if (lines.length <= PROMPT_LINES && sizes.reduce((sum, size) => sum + size, 0) <= PROMPT_CHARS) {
		return lines;
	}
	let shown: string[] = [];
	let chars = 0;
	for (let [at, line] of lines.entries()) {
		if (shown.length === PROMPT_LINES - 1 || chars + sizes[at]! > PROMPT_CHARS) break;
		shown.push(line);
		chars += sizes[at]!;
	}
	let cut = !shown.length;
	if (cut) shown.push(`${[...lines[0]!].slice(0, PROMPT_CHARS - 1).join("")}…`);
	let more = lines.length - shown.length;
	let unshown = more ? `${more} more ${more === 1 ? "line" : "lines"} not shown` : "";
	return [
		...shown,
		`… ${
			cut ? `line 1 cut short${more ? ` and ${unshown}` : ""}` : unshown
		}. All of what the agent asks is in ${whole}: read it before you answer.`,
	];
}

/**
 * Remembers an "always allow" answer for a tool kind for the rest of the connector's run, and
 * takes runs' questions in the terminal one at a time.
 */
export function permissionMemory() {
	let allowed = new Set<string>();
	let asking: Promise<unknown> = Promise.resolve();
	let key = (request: RequestPermissionRequest) =>
		request.toolCall.kind ?? request.toolCall.title ?? "tool";
	return {
		/** The option to pick without asking, when this kind was already always-allowed. */
		remembered(request: RequestPermissionRequest): string | undefined {
			if (!allowed.has(key(request))) return undefined;
			let option = request.options.find(item => item.kind === "allow_always")
				?? request.options.find(item => item.kind === "allow_once");
			return option?.optionId;
		},
		chose(request: RequestPermissionRequest, optionId: string | undefined) {
			let option = request.options.find(item => item.optionId === optionId);
			if (option?.kind === "allow_always") allowed.add(key(request));
		},
		/** Asks with `question` once every question asked before it was answered. */
		turn<T>(question: () => Promise<T>): Promise<T> {
			let next = asking.then(question);
			asking = next.catch(() => {});
			return next;
		},
	};
}

/**
 * Ask one question in the terminal. readline puts a TTY in raw mode, so Ctrl-C arrives as a
 * keypress; without this listener readline only pauses and the connector never stops.
 * Returns undefined when interrupted or aborted.
 */
export async function ask(question: string, options: {
	input: NodeJS.ReadableStream;
	output: NodeJS.WritableStream;
	terminal?: boolean;
	signal: AbortSignal;
	interrupt: () => void;
}): Promise<string | undefined> {
	let terminal = createInterface({
		input: options.input,
		output: options.output,
		...(options.terminal === undefined ? {} : { terminal: options.terminal }),
	});
	terminal.on("SIGINT", options.interrupt);
	try {
		return await terminal.question(question, { signal: options.signal });
	} catch (error) {
		if (options.signal.aborted) return undefined;
		throw error;
	} finally {
		terminal.close();
	}
}
