import { chopinWords } from "@chopin/protocol/agent-failure";
import { exactly } from "../incoming-reasons";

/** Why a build claimed before the server restarted ended: the server forgot it. */
export const RESTARTED = chopinWords("Chopin restarted, so this build ended.");
/** A connection ended and its machine has no other: the connector disconnected or was stopped. */
export const DISCONNECTED = chopinWords("Your local agent disconnected.");
/** The build's heartbeat stopped while its machine may still be connected. */
export const UNRESPONSIVE = chopinWords("Your local agent stopped responding.");
/** A queued build whose machine was disconnected from Chopin before it started. */
export const MACHINE_GONE = chopinWords(
	"The machine this build waited for was disconnected from Chopin.",
);
/** A build a pool machine was running when it stopped: it may have pushed commits already. */
export const MACHINE_LOST = chopinWords(
	"The machine running this build stopped. Its branch may have commits; press Retry to continue.",
);
/** A build waiting for a machine whose document came to need what no machine has. */
export const NO_CAPABLE = chopinWords(
	"No machine has what this document needs now. Change what it needs, or connect a machine that has it.",
);
/**
 * A build its machine claimed but had no room to start, as its connector said (`ROOM_REFUSAL`),
 * in Chopin's words: what the machine runs, which may be someone else's, is never repeated.
 */
export const NO_ROOM = chopinWords(
	"Not run: its machine had no room for its agent in time. Build again once it has room.",
);
/** The connector's words for a launch its machine's pool had no room for in time. */
export const ROOM_REFUSAL =
	/^Not run: for [1-9]\d{0,4} minutes? this machine had no room for another agent's microVM: /;
/** A queued build whose document was archived before it started. */
export const ARCHIVED = chopinWords("The document was archived before this build started.");
/**
 * A queued build on a machine that stopped taking it, as Chopin said before every machine took work
 * from one line; saved builds may still say it.
 */
export const WITHDRAWN = chopinWords(
	"The machine stopped taking this build: it is no longer shared, its owner can no longer push to this repository, or another machine was chosen.",
);
/** A run credential's build is resumable, but its machine has not come back since the restart. */
/** What a person's Stop in Chopin records as the build's error. */
export const STOPPED_IN_CHOPIN = chopinWords("Stopped in Chopin.");
/** A rebuild whose agent ended its turn without `report_rebuild`. */
export const REBUILD_UNREPORTED = chopinWords("The agent finished without reporting the rebuild.");

/**
 * Every reason the server itself writes on a build, besides a connector's (`classifyIncoming`): a
 * saved build's error is kept as it is only where it is one of these, or a connector's own.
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
		"This machine's owner can no longer push to this repository.",
	),
	/^Stopped in Chopin by @[A-Za-z0-9-]{1,39}\.$/,
	/^This machine's owner can no longer push to [\w.-]{1,100}\/[\w.-]{1,100}\.$/,
];
