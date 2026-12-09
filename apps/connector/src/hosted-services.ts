/** The hosted service name an agent or Planner declares to push and fetch through the git relay. */
export const RELAY_GIT = "relay-git";
/** The hosted service name an agent or Planner declares to use Chopin's `/mcp` pull request tools. */
export const GITHUB_TOOLS = "github-tools";
/** The hosted service name an agent or Planner declares to receive relay stand-ins for Chopin credentials. */
export const RELAY_CREDENTIALS = "relay-credentials";
/**
 * The hosted service name an agent or Planner declares, with `relay-git`, to be handed its git relay's key in a
 * header git sends to the relay alone, never in a URL, where git would put it on a command line.
 */
export const RELAY_GIT_HEADER = "relay-git-header";
export const CHOPIN_USES_META = "chopin/uses";
export const HOSTED_SERVICES: ReadonlySet<string> = new Set([
	RELAY_GIT,
	GITHUB_TOOLS,
	RELAY_CREDENTIALS,
	RELAY_GIT_HEADER,
]);

/** The declared service that needs `relay-git` but comes without it, or undefined when none does. */
export function withoutRelayGit(uses: Iterable<string>): string | undefined {
	let seen = new Set(uses);
	return seen.has(RELAY_GIT)
		? undefined
		: [GITHUB_TOOLS, RELAY_GIT_HEADER].find(service => seen.has(service));
}

/**
 * The known hosted services declared in an ACP `_meta["chopin/uses"]` list.
 * Returns `[]` when omitted (`undefined`); throws when explicitly present and malformed, or when
 * `"github-tools"` or `"relay-git-header"` is declared without `"relay-git"`, so a broken declaration never silently falls
 * back to a full sandbox token.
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
	let missing = withoutRelayGit(seen);
	if (missing) {
		throw new Error(
			`${who} declared "${missing}" in _meta["chopin/uses"] without "relay-git": "${missing}" requires "relay-git".`,
		);
	}
	return [...seen].sort();
}
