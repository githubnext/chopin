import { ExperimentError } from "@chopin/experiment";

import { CONNECTOR_UPDATE_REQUIRED } from "@chopin/protocol/connector";
import { StorageError } from "../storage/errors";

import type { ExchangeRefusal } from "../oauth/exchange";

/**
 * A token exchange's refusal, as RFC 6749 section 5.2 says it, for why a connector route would have
 * refused the same ask (`reason`, that route's `error`):
 * - the machine's token isn't a live machine's: `invalid_client` (401), as the actor authenticates;
 * - a connector that would run agents unsandboxed, or speaks no protocol this Chopin does:
 *   `unauthorized_client`, with what fixes it;
 * - a resource this Chopin doesn't serve: `invalid_target`;
 * - Chopin starting, or storage not answering: `temporarily_unavailable` (503), to ask again;
 * - anything else about the credential, its launch or its person: `invalid_grant`.
 */
export function exchangeRefusal(error: unknown): ExchangeRefusal {
	if (!(error instanceof ExperimentError)) {
		// Only what kind of failure it was: an error's text could quote what the request carried.
		if (!(error instanceof StorageError)) {
			console.error(
				`chopin: a token exchange failed - ${error instanceof Error ? error.name : typeof error}`,
			);
		}
		return {
			error: "temporarily_unavailable",
			description: "Chopin couldn't answer just now; ask again",
			status: 503,
			reason: "unavailable",
		};
	}
	let { code } = error;
	let description = error.message !== code ? error.message : undefined;
	if (code === "unavailable") {
		return {
			error: "temporarily_unavailable",
			description: description ?? "Chopin couldn't answer just now; ask again",
			status: 503,
			reason: code,
		};
	}
	if (
		code === "authentication-required" || code.startsWith("machine-") && code !== "machine-leased"
	) {
		return {
			error: "invalid_client",
			description: description ?? "The actor token isn't a live machine's token",
			status: 401,
			reason: code,
		};
	}
	if (code === CONNECTOR_UPDATE_REQUIRED || code === "microvm-required") {
		return {
			error: "unauthorized_client",
			description: description ?? "This machine's connector can't be given launch tokens",
			reason: code,
		};
	}
	if (code === "not-found") {
		return {
			error: "invalid_target",
			description: description ?? "This Chopin doesn't issue tokens for that resource",
			reason: code,
		};
	}
	return {
		error: "invalid_grant",
		description: description ?? "That credential gets no token here",
		reason: code,
	};
}
