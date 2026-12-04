import { runnerHoldsOf } from "./runner-holds";

import type { StoredMachine } from "../storage/model";
import type { StorageAdapter } from "../storage/port";

/**
 * Every kind of credential a machine is handed for a launch, or honoured with while the launch
 * runs: a Planner's credential and its link, a GitHub App token, an MCP token, an AI launch, and a
 * login to the repository's database.
 */
export const CREDENTIAL_PURPOSES = [
	"planner-credential",
	"planner-link",
	"github-token",
	"mcp-token",
	"ai-launch",
	"repository-login",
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
 * `MachineMay`'s decision for a machine as storage has it: never an unknown or revoked machine; a
 * person's machine as its own checks decide; a pool machine only for a launch that names its
 * document, while the machine is leased as that document's runner (`runnerHoldsOf`), and never
 * once it is spent. Where the launch's requester isn't known, as for a login a sweep finds, the
 * runner's own requester stands for it.
 */
export function machineMayOf(
	machine: Pick<StoredMachine, "owner" | "revokedAt" | "spentAt" | "lease"> | undefined,
	documentId?: string,
	requester?: string,
): boolean {
	if (!machine || machine.revokedAt) return false;
	if (machine.owner.kind !== "pool") return true;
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

/**
 * `MachineMay` as storage alone decides it (`machineMayOf`): what a module given no gate of its
 * own asks, so leaving the gate out never lets a machine hold more.
 */
export function storedMachineMay(machines: Pick<StorageAdapter["machines"], "get">): MachineMay {
	return async (machine, _purpose, documentId, requester) =>
		machineMayOf(
			typeof machine === "string" ? await machines.get(machine) : machine,
			documentId,
			requester,
		);
}
