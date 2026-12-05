/**
 * The git proxy's questions to Chopin's server, decided here from Chopin's own records on every
 * request: whether a git token names a live launch (`gitAccess`), and an installation token for that
 * launch's repository (`AppInstallationTokens`). The proxy runs as a process of its own and asks
 * over internal routes; a signer in this process asks `gitAccess` directly.
 */

import { MachineError, sameToken } from "../auth/machines";
import type { McpTokens } from "./mcp-token";
import type { Machines } from "../auth/machines";
import type { AccessDecision, AccessRefusal } from "../git-proxy/access";
import type { AppPermissions, GitHubApp } from "../github/app";
import type {
	InstallationPermissions,
	InstallationToken,
	InstallationTokenRequest,
	InstallationTokens,
	InstallationTokenWire,
} from "../github/installation-tokens";
import type { ChannelRecord } from "../storage/model";
import type { Admitted } from "./machine-github";
import type { MachineMay } from "./machine-may";

export type GitAccessSources = {
	tokens: Pick<McpTokens, "read">;
	now(): number;
	machines: Pick<Machines, "current">;
	machineMay: MachineMay;
	/** The stored Planner credential with this digest while it is unexpired. */
	plannerCredential(digest: Uint8Array): Promise<
		{ machineId: string; channelId: string; expiresAt: Date; requester?: string } | undefined
	>;
	/** The run as Chopin has it while it is live: who started it and the machine it went to. */
	run(id: string, documentId: string): Promise<
		{ starter: string; documentId?: string; machineId?: string } | undefined
	>;
	channel(id: string): Promise<
		Pick<
			ChannelRecord,
			"repositoryId" | "repositoryOwner" | "repositoryName" | "archivedAt"
		> | undefined
	>;
	user(id: string): Promise<{ id: string; login: string } | undefined>;
	/** Whether Chopin still admits a person, as each use of a launch's token asks. */
	admitted(user: { id: string; login: string }): Promise<Admitted>;
};

function refused(
	status: AccessRefusal["status"],
	error: AccessRefusal["error"],
	message: string,
): AccessDecision {
	return { ok: false, refusal: { status, error, message } };
}

const ENDED = "Chopin no longer runs the launch this git token is for.";

/**
 * Whether `token` is a git token this deployment signed whose launch is live now: its machine
 * paired with the same token it was minted with and still allowed this launch, its Planner
 * credential stored and unexpired or its run still Chopin's on that machine, its document there and
 * not archived, and the person it acts for still admitted. The repository is the document's, by its
 * stored GitHub node ID. Nothing is kept from one call to the next.
 *
 * A token that doesn't verify is 401, which a launch's relay answers by renewing it. One whose
 * launch, machine, document or person ended is 403, which git shows its user in these words,
 * where a 401 would only make it ask for a password.
 */
export async function gitAccess(sources: GitAccessSources, token: string): Promise<AccessDecision> {
	let now = sources.now();
	let claims = sources.tokens.read(token, now, "git");
	if (!claims) {
		return refused(
			401,
			"token-invalid",
			"This git token isn't one Chopin gave, or it has expired.",
		);
	}
	let { machineId, documentId, userId } = claims;
	let machine;
	try {
		machine = await sources.machines.current(machineId);
	} catch (error) {
		if (error instanceof MachineError) {
			return refused(403, "machine-ended", "This launch's machine is no longer Chopin's.");
		}
		throw error;
	}
	let minted = claims.machineToken
		? new Uint8Array(Buffer.from(claims.machineToken, "base64url"))
		: undefined;
	if (!sameToken(machine, minted)) {
		return refused(
			403,
			"machine-ended",
			"This machine's token changed after the git token was minted.",
		);
	}
	if (!await sources.machineMay(machine, "github-token", documentId, userId)) {
		return refused(403, "launch-ended", ENDED);
	}
	if (claims.kind === "planner") {
		let issued = await sources.plannerCredential(
			new Uint8Array(Buffer.from(claims.credential, "base64url")),
		);
		if (
			!issued || issued.machineId !== machineId || issued.channelId !== documentId
			|| issued.expiresAt.getTime() <= now
			|| (issued.requester !== undefined && issued.requester !== userId)
		) return refused(403, "launch-ended", ENDED);
	} else {
		let run = await sources.run(claims.runId, documentId);
		if (
			!run || run.starter !== userId
			|| (run.machineId !== undefined && run.machineId !== machineId)
			|| (run.documentId !== undefined && run.documentId !== documentId)
		) return refused(403, "launch-ended", ENDED);
	}
	let channel = await sources.channel(documentId);
	if (!channel) return refused(403, "launch-ended", ENDED);
	if (channel.archivedAt) {
		return refused(
			403,
			"document-archived",
			"This launch's document is archived, so it reaches its repository no more.",
		);
	}
	let user = await sources.user(userId);
	let admitted: Admitted = user ? await sources.admitted(user) : "removed";
	if (admitted !== "admitted") {
		let login = user?.login ?? "The person this launch is for";
		return refused(
			403,
			"not-admitted",
			admitted === "refused"
				? `GitHub refused ${login}'s authorization of Chopin, so their launches reach GitHub no `
					+ "more until they sign in to Chopin again."
				: admitted === "unconfirmed"
				? `Chopin can't confirm ${login} is still admitted. They can sign in to Chopin again, then `
					+ "try again."
				: `${login} is no longer admitted to this Chopin.`,
		);
	}
	return {
		ok: true,
		context: {
			launch: claims.kind === "planner"
				? { kind: "planner", credential: claims.credential }
				: { kind: "run", runId: claims.runId },
			machineId,
			userId,
			documentId,
			repository: {
				id: channel.repositoryId,
				owner: channel.repositoryOwner,
				name: channel.repositoryName,
			},
		},
	};
}

/** The permission set a wire request names, for a repository whose workflow edits may be allowed. */
export function wirePermissions(
	permissions: InstallationTokenWire["permissions"],
	workflowEdits: boolean,
): InstallationPermissions {
	if (permissions === "read") return { contents: "read", metadata: "read" };
	return {
		contents: "write",
		metadata: "read",
		...(workflowEdits ? { workflows: "write" as const } : {}),
	};
}

function covers(granted: Record<string, string>, wanted: InstallationPermissions) {
	return Object.entries(wanted).every(([name, level]) =>
		granted[name] === "write" || (level === "read" && granted[name] === "read")
	);
}

/** A refusal to mint, with words safe to show the git client. */
export class MintRefusal extends Error {
	override name = "MintRefusal";
	constructor(readonly status: 401 | 403, readonly code: string, message: string) {
		super(message);
	}
}

export type AppInstallationTokenDeps = {
	access(gitToken: string): Promise<AccessDecision>;
	/** The one gate every credential a machine is handed, and every use of a live one, passes. */
	machineMay: MachineMay;
	/** The App acting as itself; without it no installation token can be minted. */
	app?: GitHubApp;
	user(id: string): Promise<{ id: string; login: string } | undefined>;
	log?: (line: string) => void;
	now(): number;
};

/**
 * Installation tokens minted with this server's App key, for exactly the repository of a live git
 * token's launch, and only while the person it acts for can push there, as GitHub says each time,
 * as every launch's token is (`launchGitHubToken`). A token that fails a check after GitHub minted
 * it is revoked at once.
 */
export class AppInstallationTokens implements InstallationTokens {
	#deps: AppInstallationTokenDeps;

	constructor(deps: AppInstallationTokenDeps) {
		this.#deps = deps;
	}

	async mint(request: InstallationTokenRequest): Promise<InstallationToken> {
		let decision = await this.#deps.access(request.gitToken);
		if (!decision.ok) {
			throw new MintRefusal(
				decision.refusal.status,
				decision.refusal.error,
				decision.refusal.message,
			);
		}
		let { context } = decision;
		let { id, owner, name } = context.repository;
		let repository = `${owner}/${name}`;
		if (request.repositoryId !== id) {
			throw new MintRefusal(
				403,
				"repository-forbidden",
				"This git token is for another repository.",
			);
		}
		let app = this.#deps.app;
		if (!app) {
			throw new MintRefusal(
				403,
				"no-grant",
				`This Chopin has no GitHub App key, so it reaches ${repository} for nobody.`,
			);
		}
		let installation = await app.installation(owner, name);
		if (!installation || installation.suspended) {
			throw new MintRefusal(
				403,
				"app-cannot-push",
				`Chopin's GitHub App isn't installed on ${repository}.`,
			);
		}
		if (!covers(installation.permissions, request.permissions)) {
			throw new MintRefusal(
				403,
				"app-cannot-push",
				`Chopin's GitHub App lacks what this needs on ${repository}.`,
			);
		}
		let person = await this.#deps.user(context.userId);
		if (!person) {
			throw new MintRefusal(
				403,
				"starter-cannot-push",
				"Chopin doesn't know whom this launch is for.",
			);
		}
		// Asked again right before GitHub mints, as every launch's token is.
		if (
			!await this.#deps.machineMay(
				context.machineId,
				"github-token",
				context.documentId,
				context.userId,
			)
		) {
			throw new MintRefusal(
				403,
				"launch-ended",
				"Chopin no longer runs the launch this git token is for.",
			);
		}
		let minted = await app.token(installation.id, name, request.permissions as AppPermissions);
		try {
			if (!await app.canPush(minted.token, owner, name, person.login)) {
				throw new MintRefusal(
					403,
					"starter-cannot-push",
					`${person.login} can't push to ${repository}, so their launch reaches it no more.`,
				);
			}
			let account = await app.account(minted.token, person.login);
			// A login can change hands; the stored GitHub node ID is who the launch is for.
			if (!account || account.nodeId !== person.id) {
				throw new MintRefusal(
					403,
					"starter-cannot-push",
					`${person.login} can't push to ${repository}, so their launch reaches it no more.`,
				);
			}
		} catch (error) {
			await app.revoke(minted.token).catch(() => {});
			throw error;
		}
		let level = request.permissions.contents === "write" ? "write" : "read";
		let launch = context.launch.kind === "run" ? `run ${context.launch.runId}` : "planner";
		(this.#deps.log ?? console.info)(
			`chopin: GitHub App token (git ${level}) for ${launch} on machine ${context.machineId} in `
				+ `${repository}, document ${context.documentId}, for ${person.login}, expires in `
				+ `${Math.round((minted.expiresAt - this.#deps.now()) / 60_000)} min`,
		);
		return { token: minted.token, expiresAt: minted.expiresAt };
	}
}
