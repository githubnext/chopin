import { z } from "zod";
import {
	LAUNCH_LINE_CHARS,
	LAUNCH_LINE_SOURCES,
	LAUNCH_LINES_MAX,
} from "@chopin/protocol/launch-lines";
import { textOutput } from "./chat/activity";

import type { LaunchLine } from "@chopin/protocol/launch-lines";

/**
 * What a launch that failed to start last printed, as a connector sends it with the failure where
 * Chopin says it takes it (`takesLines`): the shape and bounds both sides share
 * (`isLaunchLines`), as a schema the connector's tool list can describe.
 */
export const launchLines = z.array(
	z.object({
		source: z.enum(LAUNCH_LINE_SOURCES),
		text: z.string().min(1).max(LAUNCH_LINE_CHARS),
	}).strict(),
).max(LAUNCH_LINES_MAX);

/**
 * Writes what a failed launch last printed to the server's log, for operators, each line masked
 * (`textOutput`). It goes nowhere else: a program's words can echo a provider's refusal with its
 * key, so a document, its Chat and its status say only the failure's classified kind. `what` names
 * the launch by its ids, never by whom it ran for.
 */
export function logLaunchLines(what: string, lines: readonly LaunchLine[] | undefined) {
	if (!lines?.length) return;
	console.warn(
		`chopin: ${what} failed to start; what it last printed:\n${
			lines.map(line => `  ${line.source}: ${textOutput(line.text)}`).join("\n")
		}`,
	);
}
