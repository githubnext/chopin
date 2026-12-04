import { z } from "zod";
import {
	LAUNCH_LINE_SOURCES,
	LAUNCH_LINE_TEXT,
	LAUNCH_LINES_MAX,
	scrubbedLaunchLine,
} from "@chopin/protocol/launch-lines";

import type { LaunchLine } from "@chopin/protocol/launch-lines";

/**
 * What a launch that failed to start last printed, as a connector sends it with the failure where
 * Chopin says it takes it (`takesLines`): the shape and bounds both sides share, each text checked
 * by the one pattern `isLaunchLines` checks it by (`LAUNCH_LINE_TEXT`), as a schema the
 * connector's tool list can describe.
 */
export const launchLines = z.array(
	z.object({
		source: z.enum(LAUNCH_LINE_SOURCES),
		text: z.string().regex(LAUNCH_LINE_TEXT),
	}).strict(),
).max(LAUNCH_LINES_MAX);

/**
 * Writes what a failed launch last printed to the server's log, for operators, each line scrubbed
 * again by the one scrubber its connector used (`scrubbedLaunchLine`): masked and on one line, so a
 * line can't stand for a log line of the server's own. It goes nowhere else: a program's words can
 * echo a provider's refusal with its key, so a document, its Chat and its status say only the
 * failure's classified kind. `what` names the launch by its ids, never by whom it ran for.
 */
export function logLaunchLines(what: string, lines: readonly LaunchLine[] | undefined) {
	if (!lines?.length) return;
	console.warn(
		`chopin: ${what} failed to start; what it last printed:\n${
			lines.map(line => `  ${line.source}: ${scrubbedLaunchLine(line.text)}`).join("\n")
		}`,
	);
}
