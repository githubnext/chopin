/** The hosted service name an agent or Planner declares to push and fetch through the git relay. */
export const RELAY_GIT = "relay-git";
export const CHOPIN_USES_META = "chopin/uses";
export const HOSTED_SERVICES: ReadonlySet<string> = new Set([RELAY_GIT]);

/**
 * The known hosted services declared in an ACP `_meta["chopin/uses"]` list.
 * Returns `[]` when omitted (`undefined`); throws when explicitly present and malformed so a broken
 * declaration never silently falls back to a full sandbox token.
 */
export function parseHostedUses(raw: unknown, agentName?: string): string[] {
	if (raw === undefined) return [];
	let who = agentName?.trim() || "The agent";
	if (!Array.isArray(raw)) {
		throw new Error(
			`${who} returned an invalid _meta["chopin/uses"] value: expected an array of strings such as ["relay-git"].`,
		);
	}
	let seen = new Set<string>();
	for (let item of raw) {
		if (typeof item !== "string" || !item.trim()) {
			throw new Error(
				`${who} returned an invalid _meta["chopin/uses"] value: expected an array of strings such as ["relay-git"].`,
			);
		}
		if (HOSTED_SERVICES.has(item)) seen.add(item);
	}
	return [...seen].sort();
}
