import { runnerHoldsOf } from "./runner-holds";

import type { StoredMachine } from "../storage/model";

/**
 * Every kind of credential a machine is handed for a launch, or honoured with while the launch
 * runs: a Planner's credential and its link, a GitHub App token, an MCP token, an AI launch, a
 * login to the repository's database, and a credential to its document's saved files.
 */
export const CREDENTIAL_PURPOSES = [
	"planner-credential",
	"planner-link",
	"github-token",
	"mcp-token",
	"ai-launch",
	"repository-login",
	"snapshot-store",
] as const;

export type CredentialPurpose = (typeof CREDENTIAL_PURPOSES)[number];

/**
 * The one gate every credential a machine is handed, and every use of a live one, passes: whether
 * `machine` may hold a credential of `purpose` for a launch of `documentId`, asked for by
 * `requester` where that is known. Given the machine as storage has it where the caller read it
 * already, else its id.
 */
export type MachineMay = (
	machine: string | StoredMachine,
	purpose: CredentialPurpose,
	documentId?: string,
	requester?: string,
) => Promise<boolean>;

/**
 * `MachineMay`'s decision for a machine as storage has it: never an unknown or revoked machine, nor
 * a person's own machine, which Chopin runs nothing on; a pool machine only for a launch that names
 * its document, while the machine is leased as that document's runner (`runnerHoldsOf`), and never
 * once it is spent. Where the launch's requester isn't known, as for a login a sweep finds, the
 * runner's own requester stands for it. It is not the whole gate for a pool machine: from the step
 * that owes a runner's spend until storage has it, storage still says yes, and only the runner
 * state machine (`holds`, which the connector routes' gate asks too) says no.
 */
export function machineMayOf(
	machine: Pick<StoredMachine, "owner" | "revokedAt" | "spentAt" | "lease"> | undefined,
	documentId?: string,
	requester?: string,
): boolean {
	if (!machine || machine.revokedAt || machine.owner.kind !== "pool") return false;
	if (documentId === undefined) return false;
	return runnerHoldsOf(
		{
			pool: true,
			revoked: false,
			spent: !!machine.spentAt,
			leaseKey: machine.lease?.key,
		},
		documentId,
		requester ?? machine.lease?.userId ?? "",
	);
}
