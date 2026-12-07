/**
 * Installation tokens for one repository, minted only for a presented, live git launch token: what
 * the git proxy and the hosted pull request tools use to reach GitHub, so no machine ever holds one.
 * Chopin's server mints them with the App's key; a signer that holds the key alone can take its
 * place behind the same interface and the same internal route.
 */

/** A GitHub App permission set, as GitHub names permissions and levels. */
export type InstallationPermissions = Readonly<Record<string, "read" | "write">>;

export type InstallationTokenRequest = {
	/** The git launch token whose launch the token is for. */
	gitToken: string;
	/** The repository's GitHub node ID, opaque and compared exactly; it must be the launch's own. */
	repositoryId: string;
	permissions: InstallationPermissions;
	/**
	 * When true on a write request, adds `workflows: "write"` if the installation grants it and the
	 * signer allows workflow edits for the repository.
	 */
	allowWorkflows?: boolean;
};

export type InstallationToken = {
	token: string;
	/** When GitHub expires it, in epoch milliseconds. */
	expiresAt: number;
	/** True when the minted token carries `workflows: "write"`. */
	workflowEdits?: boolean;
};

export interface InstallationTokens {
	mint(request: InstallationTokenRequest): Promise<InstallationToken>;
}

/** What the internal route `POST /api/internal/git/installation-token` is asked: one of two sets. */
export type InstallationTokenWire = {
	token: string;
	repositoryId: string;
	permissions: "read" | "write";
	/** Current GitHub `owner/name` resolved by node ID; when given, workflow edits require this name too. */
	repositoryFullName?: string;
};

/** The set a fetch reads with. */
export const READ_PERMISSIONS: InstallationPermissions = { contents: "read", metadata: "read" };
/** The set a push writes with when workflow edits are off for the repository. */
export const WRITE_PERMISSIONS: InstallationPermissions = { contents: "write", metadata: "read" };
/** The set a push writes with when workflow edits are allowed and granted by the installation. */
export const WRITE_WORKFLOW_PERMISSIONS: InstallationPermissions = {
	contents: "write",
	metadata: "read",
	workflows: "write",
};
