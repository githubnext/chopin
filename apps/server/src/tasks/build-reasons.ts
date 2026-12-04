import {
	chopinWords,
	type ClassifiedReason,
	NO_ROOM_RUN,
	ROOM_REFUSAL,
} from "@chopin/protocol/agent-failure";
import { LEGACY, RUN_REASONS } from "@chopin/protocol/reasons";
import { classifyIncoming, exactly } from "../incoming-reasons";

import type { RunCode } from "@chopin/protocol/reasons";

/** Why a build claimed before the server restarted ended: the server forgot it. */
export const RESTARTED = chopinWords(RUN_REASONS.restarted());
/** A connection ended and its machine has no other: the connector disconnected or was stopped. */
export const DISCONNECTED = chopinWords(RUN_REASONS["machine-disconnected"]());
/** The build's heartbeat stopped while its machine may still be connected. */
export const UNRESPONSIVE = chopinWords(RUN_REASONS["machine-unresponsive"]());
/** A queued build whose machine was disconnected from Chopin before it started. */
export const MACHINE_GONE = chopinWords(RUN_REASONS["machine-gone"]());
/** A build a pool machine was running when it stopped: it may have pushed commits already. */
export const MACHINE_LOST = chopinWords(RUN_REASONS["machine-lost"]());
/** A build waiting for a machine whose document came to need what no machine has. */
export const NO_CAPABLE = chopinWords(RUN_REASONS["no-capable"]());
/**
 * A build its machine claimed but had no room to start, as its connector says (`NO_ROOM_RUN`), or
 * as one that told Chopin its own words did (`ROOM_REFUSAL`): what the machine runs, which may be
 * someone else's, is never repeated.
 */
export const NO_ROOM = chopinWords(NO_ROOM_RUN);

/**
 * How a build failed, as its connector reported it, as Chopin keeps it: a refusal for room as
 * `NO_ROOM`, else only where it is exactly a reason Chopin writes (`classifyIncoming`).
 */
export function connectorError(text: string): ClassifiedReason {
	return ROOM_REFUSAL.test(text) ? NO_ROOM : classifyIncoming(text, { from: "connector" });
}
/** A queued build whose document was archived before it started. */
export const ARCHIVED = chopinWords(RUN_REASONS.archived());
/**
 * A queued build on a machine that stopped taking it, as Chopin said before every machine took work
 * from one line; saved builds may still say it.
 */
export const WITHDRAWN = chopinWords(RUN_REASONS.withdrawn());
/** A run credential's build is resumable, but its machine has not come back since the restart. */
/** What a person's Stop in Chopin records as the build's error. */
export const STOPPED_IN_CHOPIN = chopinWords(RUN_REASONS["stopped-in-chopin"]());
/** A rebuild whose agent ended its turn without `report_rebuild`. */
export const REBUILD_UNREPORTED = chopinWords(RUN_REASONS["rebuild-unreported"]());

/** The reasons a build ends with that the server itself writes. */
const BUILD_CODES = new Set<RunCode>([
	"restarted",
	"machine-disconnected",
	"machine-unresponsive",
	"machine-gone",
	"machine-lost",
	"no-capable",
	"no-room",
	"archived",
	"withdrawn",
	"stopped-in-chopin",
	"rebuild-unreported",
	"owner-cannot-push",
]);

/**
 * Every reason the server itself writes on a build, besides a connector's (`classifyIncoming`): a
 * saved build's error is kept as it is only where it is one of these, in today's words or as a past
 * release wrote it (`reasonOf`), or a connector's own.
 */
export const BUILD_REASONS: readonly RegExp[] = [
	...exactly(
		RESTARTED,
		DISCONNECTED,
		UNRESPONSIVE,
		MACHINE_GONE,
		MACHINE_LOST,
		NO_CAPABLE,
		NO_ROOM,
		ARCHIVED,
		WITHDRAWN,
		STOPPED_IN_CHOPIN,
		REBUILD_UNREPORTED,
	),
	...LEGACY.filter(([, code]) => BUILD_CODES.has(code)).map(([pattern]) => pattern),
];
