import type { AiCredentials } from "./ai/credentials";
import type { MachineIssuer, Machines } from "./auth/machines";
import type { RepositoryStores } from "./machine-store/repositories";

/**
 * The issuers of what a machine's launches are handed besides its connections and credentials
 * (`MachineIssuer`): their AI placeholders, and their logins to repositories' databases. Each ends
 * with the machine, and with its token when that is replaced, not at its deadline.
 */
export function launchIssuers(
	ai: Pick<AiCredentials, "machineEnded" | "machineTokenReplaced">,
	repositoryStores?: Pick<RepositoryStores, "machineEnded">,
): MachineIssuer[] {
	return [{
		name: "AI launches",
		replaced: machine => ai.machineTokenReplaced(machine.id, machine.tokenHash),
		ended: machineId => ai.machineEnded(machineId),
	}, {
		name: "launches' database logins",
		replaced: machine => repositoryStores?.machineEnded(machine.id),
		ended: machineId => repositoryStores?.machineEnded(machineId),
	}];
}

/** Registers each issuer of `issuers` with `machines`. */
export function registerIssuers(machines: Pick<Machines, "issuer">, issuers: MachineIssuer[]) {
	for (let issuer of issuers) machines.issuer(issuer);
}
