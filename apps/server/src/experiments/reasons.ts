import { RUN_REASONS } from "@chopin/protocol/reasons";
import { classifyIncoming, exactly } from "../incoming-reasons";

import type { Investigation } from "@chopin/experiment/records";

/** Why an investigation or prototype failed when its local agent was gone before it started. */
export const UNSTARTED = RUN_REASONS.unstarted();

/**
 * A saved investigation or prototype as Chopin may show it: a failed one's reason is kept only
 * where it is exactly one Chopin writes (its own, a connector's, or the fixed set), as one saved
 * before Chopin checked a connector's report may hold an agent's words (`classifyIncoming`).
 */
export function restoredInvestigation(value: Investigation): Investigation {
	if (value.state !== "failed") return value;
	let progress = classifyIncoming(value.progress, {
		from: "experiments",
		known: exactly(UNSTARTED),
	});
	return progress === value.progress ? value : { ...value, progress };
}
