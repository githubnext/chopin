import { runClaim, runClaimValue } from "../auth/launch-token-read";
import { ChopinTurnError } from "../harness/turn-errors";

import { WriterLeaseLost } from "../storage/errors";

import type { AiGrants } from "@chopin/agent-link";
import type { AiCredentials, AiLaunch, LaunchSteps } from "./credentials";

/**
 * How long a Planner session's launch lasts. The agent connection launches it again before then,
 * and whenever its person's credentials change.
 */
export const PLANNER_AI_LAUNCH_MS = 12 * 60 * 60_000;

/** How long a build's or run's launch lasts: past the longest a build's agent may work. */
export const RUN_AI_LAUNCH_MS = 5 * 60 * 60_000;

/** How long before its deadline a lasting launch is prepared again. */
export const AI_RENEW_BEFORE_MS = 30 * 60_000;

/**
 * The owner prefix of a link's catalog launch (`link:<id>`), which an attached remote Planner client
 * asked for to list the models of the account it runs on before any session has a launch.
 */
export const CATALOG_OWNER = "link:";

/**
 * Whether a launch's owner makes it catalog-only: the proxy serves it each provider's model list
 * and the model catalog, and refuses it every other request, a model call included.
 */
export function catalogOnly(owner: string | undefined): boolean {
	return owner?.startsWith(CATALOG_OWNER) === true;
}

/**
 * The owner of a run's launch: `run:` and the run with the attempt of it the launch was handed to,
 * as a token's run claim names them (`runClaimValue`), so a launch of an earlier attempt of a run
 * that started again under its ID is not the next attempt's.
 */
export function runOwner(runId: string, attempt?: number): string {
	return `run:${runClaimValue(runId, attempt)}`;
}

/**
 * The run, and the attempt of it, a launch's owner names (`runOwner`); undefined for an owner that
 * is no run's, or a malformed one. One from before attempts were named names none.
 */
export function ownedRun(
	owner: string | undefined,
): { runId: string; attempt?: number } | undefined {
	return owner?.startsWith("run:") ? runClaim(owner.slice("run:".length)) : undefined;
}

/** What a runner is handed for one launch, and the id the launch is ended by. */
export type HandedOut = { launchId: string; grants: AiGrants };

/**
 * Withheld for a question nobody answered: Copilot, or the person's own sign-in, couldn't be asked,
 * or a subscription's sign-in couldn't be renewed.
 */
const UNANSWERED = new Set<string>([
	"copilot-unavailable",
	"sign-in-unavailable",
	"renew-unavailable",
]);

/** Whether a launch was withheld Copilot because Copilot couldn't be asked, which a later one may not be. */
export function copilotUnanswered(withheld: AiGrants["withheld"]): boolean {
	return withheld.some(value => value.reason === "copilot-unavailable");
}

/**
 * Why a launch was handed out with nothing, which starts no agent: the person it runs for has no AI
 * account Chopin can use (`no-ai-account`, `unchecked` where Copilot couldn't be asked about their
 * access and they have no key, which never means they have no subscription), or the launch
 * ended before it was handed out (`launch-ended`: its document archived, its machine revoked or
 * its grants taken back with the machine's, or its deadline passed).
 */
export class AiLaunchRefused extends ChopinTurnError {
	override name = "AiLaunchRefused";
	constructor(
		readonly code: "no-ai-account" | "launch-ended",
		/** What the person connected that the launch was not given, and why. */
		readonly withheld: AiGrants["withheld"] = [],
		readonly unchecked = false,
	) {
		super(
			code === "launch-ended"
				? "This launch ended before it started."
				: unchecked
				? "Chopin couldn't finish checking this person's AI accounts."
				: "This person has no AI account Chopin can use.",
		);
	}
}

/**
 * Prepares one launch for the person `input` names and turns its result into what a runner gets,
 * on the agent connection and the connector alike: the launch's own credential, its deadline and
 * one stand-in per granted provider, never a credential of the person's. This is where a launch's
 * result is decided on: one that would be given no provider is never handed out, so no runner
 * starts an agent on anything but the person's own accounts in Chopin, and it throws why
 * (`AiLaunchRefused`); a retryable failure to prepare it throws (`AiCredentialError`). With
 * `steps`, how long each step took is added to it. With `accounts`, each provider also names the
 * connection of the person's it stands for (`account`), which only the agent connection asks for,
 * for a client that offered `account-ids`; every other runner is handed what it always was.
 */
export async function handOut(
	credentials: AiCredentials,
	input: AiLaunch,
	{ steps, accounts = false }: { steps?: LaunchSteps; accounts?: boolean } = {},
): Promise<HandedOut> {
	let launched = await credentials.launch(input, steps);
	let withheld = launched.withheld.map(({ provider, reason }) => ({ provider, reason }));
	if (launched.ended) throw new AiLaunchRefused("launch-ended", withheld);
	if (!launched.grants.length) {
		throw new AiLaunchRefused(
			"no-ai-account",
			withheld,
			launched.withheld.some(value => UNANSWERED.has(value.reason)),
		);
	}
	return {
		launchId: launched.launchId,
		grants: {
			launch: launched.launchToken,
			expiresAt: input.expiresAt.getTime(),
			providers: launched.grants.map(grant => ({
				provider: grant.provider,
				baseUrl: grant.baseUrl,
				placeholder: grant.placeholder,
				keyVariable: grant.keyVariable,
				...(accounts ? { account: grant.account } : {}),
			})),
			withheld,
		},
	};
}

/**
 * Ends a launch: nothing more is admitted for it from now on. Storage failures are logged.
 * Cleanup refused because the writer lease is gone is not retried.
 */
export function endLaunch(credentials: AiCredentials, launchId: string): void {
	void credentials.end(launchId).catch(err => {
		if (err instanceof WriterLeaseLost) {
			console.info(
				"chopin: skipped ending an AI launch because this server no longer holds the writer lease",
			);
		} else console.error("chopin: could not end an AI launch -", err);
	});
}
