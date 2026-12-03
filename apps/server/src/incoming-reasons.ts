import {
	chopinWords,
	failureReason,
	isConnectorReason,
	isFixedReason,
} from "@chopin/protocol/agent-failure";
import { textOutput } from "./chat/activity";

import type { ClassifiedReason } from "@chopin/protocol/agent-failure";

/**
 * A failure's reason that came from outside this process's code, as Chopin may keep and show it:
 * a connector's report, or a row saved before Chopin checked what it kept. Its words are kept only
 * where they are exactly a reason Chopin writes: one from the fixed set (`isFixedReason`), a
 * connector's own sentence (`isConnectorReason`), or one of `known`. Anything else is told by the
 * kind of failure its words tell (`failureReason`), and the words go only to the server's log,
 * masked (`textOutput`). `from` names where they came from, for that log.
 */
export function classifyIncoming(
	raw: string,
	options: { from: string; of?: "run" | "reply"; known?: readonly RegExp[] },
): ClassifiedReason {
	if (
		isFixedReason(raw) || isConnectorReason(raw) || options.known?.some(known => known.test(raw))
	) {
		return chopinWords(raw);
	}
	console.warn(
		`[${options.from}] a reason in words Chopin doesn't write, told only by its kind:`,
		textOutput(raw),
	);
	return failureReason({}, raw, options.of ?? "run");
}

/** Patterns that each match one of `texts` exactly, as Chopin writes it. */
export function exactly(...texts: string[]): RegExp[] {
	return texts.map(text => new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));
}
