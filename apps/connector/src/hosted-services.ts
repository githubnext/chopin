/** The hosted service name an agent or Planner declares to push and fetch through the git relay. */
export const RELAY_GIT = "relay-git";
export const CHOPIN_USES_META = "chopin/uses";
export const HOSTED_SERVICES: ReadonlySet<string> = new Set([RELAY_GIT]);

/** The known hosted services declared in an ACP `_meta["chopin/uses"]` list. */
export function parseHostedUses(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	let seen = new Set<string>();
	for (let item of raw) {
		if (typeof item === "string" && HOSTED_SERVICES.has(item)) seen.add(item);
	}
	return [...seen].sort();
}
