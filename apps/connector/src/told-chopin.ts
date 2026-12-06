/**
 * Every sentence a run can tell Chopin it ended with, besides a reason from the fixed set
 * (`failureReason`). Chopin keeps a connector's words only where they are exactly one of these
 * (`isConnectorReason`) and tells anything else only by its kind, so each is written here as a
 * `Told`, the only words `run.ts` tells Chopin, and `told-chopin.test.ts` checks Chopin keeps each.
 */

import { AI_ACCOUNT_UNCHECKED_RUN, NO_AI_ACCOUNT_RUN } from "@chopin/protocol/ai-credentials";
import { agentTimedOut, NO_ROOM_RUN, OUT_OF_MEMORY_RUN } from "@chopin/protocol/agent-failure";
import { RUN_REASONS } from "@chopin/protocol/reasons";

declare const TOLD: unique symbol;

/** One of this file's sentences, which Chopin keeps as it is. */
export type Told = string & { readonly [TOLD]: true };

function sentence(text: string): Told {
	return text as Told;
}

/** Chopin found no AI account of the person's it can use. */
export const NO_AI_ACCOUNT = sentence(NO_AI_ACCOUNT_RUN);
/** Chopin couldn't finish checking the person's AI accounts. */
export const AI_ACCOUNT_UNCHECKED = sentence(AI_ACCOUNT_UNCHECKED_RUN);

/** The machine's pool had no room for the run's agent in time: Chopin puts a build back in its line. */
export const NO_ROOM = sentence(NO_ROOM_RUN);
/** Its machine's memory ran out while it ran, and the machine ended it (`OutOfMemory`). */
export const OUT_OF_MEMORY = sentence(OUT_OF_MEMORY_RUN);

/** A person's Ctrl-C at the connector's terminal. */
export const STOPPED = sentence("Stopped from the connector terminal.");
/**
 * The connector stopped while a build ran, other than by a person's Ctrl-C at its terminal, as when
 * its service stops or restarts: the machine running it stopped, and its branch may have commits.
 */
export const MACHINE_STOPPED = sentence(RUN_REASONS["machine-lost"]());
/** The same for an investigation. */
export const MACHINE_STOPPED_INVESTIGATION = sentence(RUN_REASONS["machine-lost-investigation"]());
/** An investigation whose agent finished its turn without submitting its result. */
export const NO_RESULT = sentence(
	"The local agent finished without submitting an investigation result.",
);
/** What Chopin is told of a build that failed on this machine, whose terminal says why. */
export const BUILD_FAILED = sentence(
	"Local implementation failed. Inspect the connector terminal.",
);
/** What Chopin is told of an investigation that failed on this machine. */
export const WORK_FAILED = sentence("Local work failed. Inspect the connector terminal.");
/** Chopin couldn't give the run its AI models for now. */
export const AI_UNAVAILABLE = sentence(
	"Chopin couldn't give this run its AI models now. Start it again in a moment.",
);
/** What Chopin is told of a run it gave no AI models for any other reason, which it knows. */
export const AI_REFUSED = sentence(
	"Chopin couldn't give this run its AI models, so it didn't start.",
);
/**
 * A guest run, for someone other than the machine's owner, that Chopin couldn't give a login of its
 * own to its repository's session database: it never uses the machine's own, so it didn't start.
 */
export const SESSIONS_UNAVAILABLE = sentence(
	"Chopin couldn't give this run a login to its repository's session database now, so it didn't start. Start it again in a moment.",
);
/**
 * A run on a machine that couldn't set up the database for agent sessions Chopin keeps (its adapter
 * didn't install, say): it never keeps its sessions where no later launch finds them, so it didn't
 * start. Why stays on the machine, in its log and `chopin status`.
 */
export const MACHINE_SESSIONS_UNAVAILABLE = sentence(
	"This machine couldn't set up its database for agent sessions, so the run didn't start here. Its owner finds why in chopin status.",
);
/** A Chopin back from a restart that forgot the run. */
export const RESTARTED = sentence("Chopin restarted, so it ended this run.");
/** Chopin ended the run's AI launch before the run was done. */
export const ACCESS_ENDED = sentence("Chopin ended this run's access to its AI models.");
/** A person's Stop in Chopin, as the run hears it where Chopin gave no words of its own. */
export const STOPPED_IN_CHOPIN = sentence("Stopped in Chopin.");

/** Chopin refused the run's heartbeat for good, with `code`. */
export function endedBy(code: string): Told {
	return sentence(`Chopin ended this run (${code}).`);
}

/** The run couldn't reach Chopin for its whole grace period, `ms`. */
export function outOfReach(ms: number): Told {
	let minutes = Math.round(ms / 60_000);
	return sentence(
		`Chopin was out of reach for ${
			minutes >= 1
				? `${minutes} minute${minutes === 1 ? "" : "s"}`
				: `${Math.round(ms / 1000)} seconds`
		}.`,
	);
}

/** The words for an agent stopped after `ms`, which Chopin shows as they are. */
export function timedOut(ms: number): Told {
	return sentence(agentTimedOut(ms));
}

/** The message for a connection Chopin forgot: connecting again registers it anew. */
export function forgottenMessage(): Told {
	return sentence(
		"Chopin no longer recognizes this connection (it may have restarted). " + (
			typeof Bun !== "undefined" && Bun.isStandaloneExecutable
				? "Run `chopin connect` again."
				: "Run the connect command again."
		),
	);
}

/** Said when Chopin stopped giving a run a provider its agent started with. */
export function withdrawn(providers: string[]): Told {
	return sentence(
		`Chopin no longer gives this run ${providers.join(" and ")}, which its agent started with, `
			+ "so it stopped. Connect the account again, then start it again.",
	);
}

/** What the connector says when Chopin refuses a launch a GitHub token for `repository`. */
export function githubRefusal(code: string, repository: string): Told {
	switch (code) {
		case "repository-forbidden":
			return sentence(
				`Chopin gave this machine no GitHub token for ${repository}: its owner can't push `
					+ `there, so nothing ran. Ask for write access to ${repository}, or choose another machine.`,
			);
		case "app-cannot-push":
			return sentence(
				`Chopin's GitHub App can't write to ${repository}; it needs Contents and Pull requests `
					+ "write, which an admin of the repository must grant. This machine won't use its own GitHub "
					+ "login, so nothing ran.",
			);
		case "starter-cannot-push":
			return sentence(
				`Whoever started this can't push to ${repository}, so Chopin gave it no GitHub token `
					+ `and nothing ran. Ask for write access to ${repository}, then start it again.`,
			);
		case "run-unknown":
			return sentence(
				`Chopin no longer knows this work, so it gave no GitHub token for ${repository} and `
					+ "nothing ran.",
			);
		case "no-grant":
			return sentence(
				`This Chopin has no GitHub App to give this machine a token for ${repository}, so `
					+ "nothing ran. This machine won't use its own GitHub login.",
			);
		default:
			return sentence(
				`Chopin refused this machine a GitHub token for ${repository} (${code}), so nothing ran.`,
			);
	}
}

/** Said when a token lapsed because Chopin couldn't renew it, and what used it was stopped. */
export function githubExpired(repository: string): Told {
	return sentence(
		`The GitHub token for ${repository} expired and Chopin couldn't renew it, so this stopped.`,
	);
}

/** Said when Chopin refused for good to renew a running build's GitHub token, and it was stopped. */
export function githubWithdrawn(repository: string, code: string): Told {
	switch (code) {
		case "repository-forbidden":
		case "starter-cannot-push":
			return sentence(
				`Chopin stopped renewing this build's GitHub token for ${repository}: whoever it is `
					+ `for can no longer push there, so it stopped. Ask for write access, then try again.`,
			);
		case "app-cannot-push":
			return sentence(
				`Chopin stopped renewing this build's GitHub token for ${repository}: Chopin's GitHub `
					+ "App can no longer write there, so it stopped.",
			);
		case "revoked":
			return sentence(
				`This machine was disconnected from Chopin, so the GitHub token for ${repository} `
					+ "can't be renewed and this build stopped.",
			);
		default:
			return sentence(
				`Chopin stopped renewing this build's GitHub token for ${repository} (${code}), so it `
					+ "stopped.",
			);
	}
}
