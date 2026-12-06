import { AGENT_TIMED_OUT } from "@chopin/protocol/agent-failure";
import { reasonOf } from "@chopin/protocol/reasons";

import type { RunCode } from "@chopin/protocol/reasons";

/**
 * A connector's own sentence for a run Chopin no longer knew the connection of, which it ends with
 * an instruction to connect again that no one on a server's pool can follow.
 */
const FORGOTTEN =
	/^Chopin no longer recognizes this connection \(it may have restarted\)\. Run (?:`chopin connect`|the connect command) again\.$/;

/**
 * Why a run ended, by its code, where its stored words aren't a session's: what happened to its
 * session, as a clause. The others keep their own words.
 */
const ENDED: Record<RunCode, string | undefined> = {
	restarted: "Chopin restarted",
	"machine-disconnected": "its session disconnected",
	"machine-unresponsive": "its session stopped responding",
	"machine-gone": undefined,
	"machine-lost": undefined,
	"machine-lost-investigation": undefined,
	"no-capable": undefined,
	"no-room": undefined,
	"out-of-memory": undefined,
	archived: undefined,
	withdrawn: undefined,
	"stopped-in-chopin": undefined,
	"rebuild-unreported": undefined,
	"owner-cannot-push": undefined,
	"agent-timed-out": undefined,
	unstarted: "its machine went away before it could start",
	"document-changed": "the document changed before it started",
};

/**
 * Why a build's or investigation's run ended, in a session's words, as a clause, where Chopin knows
 * and there is something to say: by its stored reason's code (`reasonOf`), its time limit, or a
 * connector that said Chopin forgot its connection. Undefined for anything else, which keeps its
 * own words.
 */
export function runEnded(error: string | undefined): string | undefined {
	if (!error) return undefined;
	if (FORGOTTEN.test(error)) return "its machine lost its link to Chopin";
	let ran = AGENT_TIMED_OUT.exec(error);
	if (ran) return `its session ran for ${ran[1]}`;
	let code = reasonOf(error);
	return code ? ENDED[code] : undefined;
}
