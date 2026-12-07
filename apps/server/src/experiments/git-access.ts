/**
 * The git proxy's questions to Chopin's server, decided here from Chopin's own records on every
 * request: whether a git token names a live launch (`gitAccess`), and an installation token for that
 * launch's repository (`AppInstallationTokens`). The proxy runs as a process of its own and asks
 * over internal routes; a signer in this process asks `gitAccess` directly.
 */

import { sameAttempt } from "../auth/launch-token-read";
import { MachineError, sameToken } from "../auth/machines";
import type { McpTokens } from "./mcp-token";
import type { Machines } from "../auth/machines";
import {
	type AccessContext,
	type AccessDecision,
	type AccessRefusal,
	isPlainBranchName,
} from "../git-proxy/access";
import { SignerRefusal } from "../github/app-signer";
import type { AppPermissions, GitHubApp } from "../github/app";
import type { AppSigner } from "../github/app-signer";
import type {
	InstallationPermissions,
	InstallationToken,
	InstallationTokenRequest,
	InstallationTokens,
} from "../github/installation-tokens";
import type { ChannelRecord } from "../storage/model";
import type { IssuedTokens } from "./issued-tokens";
import type { Admitted } from "./machine-github";
import type { MachineMay } from "./machine-may";

export type GitAccessSources = {
	tokens: Pick<McpTokens, "read" | "readClaims">;
	now(): number;
	machines: Pick<Machines, "current">;
	machineMay: MachineMay;
	/**
	 * The stored Planner credential with this digest while it is unexpired, and `at`, the time it was
	 * judged unexpired at: storage's clock, which a Planner's token is timed by (`McpTokenSources`).
	 */
	plannerCredential(digest: Uint8Array): Promise<
		| { machineId: string; channelId: string; expiresAt: Date; requester?: string; at?: number }
		| undefined
	>;
	/**
	 * The run as Chopin has it while it is live: who started it, the machine it went to, how many
	 * times it started under its ID, its kind (to refuse pushes from prototype runs), and its
	 * recorded base branch when Chopin recorded one.
	 */
	run(id: string, documentId: string): Promise<
		| {
			kind?: "build" | "investigation" | "spike";
			starter: string;
			documentId?: string;
			machineId?: string;
			attempt?: number;
			baseBranch?: string;
		}
		| undefined
	>;
	/** The document's recorded base branch (from its creation origin), when Chopin has one. */
	baseBranch?(documentId: string): Promise<string | undefined>;
	/** Whether GITHUB_APP_WORKFLOW_REPOSITORIES allows workflow edits for `repository` (lowercase). */
	workflowEdits?(repository: string): boolean;
	channel(id: string): Promise<
		Pick<
			ChannelRecord,
			"repositoryId" | "repositoryOwner" | "repositoryName" | "archivedAt"
		> | undefined
	>;
	user(id: string): Promise<{ id: string; login: string } | undefined>;
	/** Whether Chopin still admits a person, as each use of a launch's token asks. */
	admitted(user: { id: string; login: string }): Promise<Admitted>;
	/**
	 * Whether a person may push to the repository with node ID `repository.id` now, as GitHub says
	 * through the App; at most `ROLE_MS` old. `missing` where GitHub shows the App no such
	 * repository under that ID.
	 */
	role(
		user: { id: string; login: string },
		repository: { id: string; owner: string; name: string },
	): Promise<"push" | "no-push" | "missing">;
};

/** How long a person's push access to a repository, as GitHub said it, is relied on. */
export const ROLE_MS = 30_000;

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
 * not archived, and the person it acts for still admitted and able to push to the document's
 * repository, by its stored GitHub node ID (GitHub's answer kept `ROLE_MS`). Nothing else is kept
 * from one call to the next.
 *
 * A token that doesn't verify is 401, which a launch's relay answers by renewing it. One whose
 * launch, machine, document or person ended is 403, which git shows its user in these words,
 * where a 401 would only make it ask for a password.
 */
export async function gitAccess(sources: GitAccessSources, token: string): Promise<AccessDecision> {
	let now = sources.now();
	// Its expiry is judged on the clock its kind is timed by: a Planner's on its credential's, below.
	let claims = sources.tokens.readClaims(token, "git");
	if (!claims || (claims.kind === "run" && claims.expiresAt <= now)) {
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
	let readOnly = false;
	let runBaseBranch: string | undefined;
	if (claims.kind === "planner") {
		let issued = await sources.plannerCredential(
			new Uint8Array(Buffer.from(claims.credential, "base64url")),
		);
		let at = issued?.at ?? now;
		if (claims.expiresAt <= at) {
			return refused(
				401,
				"token-invalid",
				"This git token isn't one Chopin gave, or it has expired.",
			);
		}
		if (
			!issued || issued.machineId !== machineId || issued.channelId !== documentId
			|| issued.expiresAt.getTime() <= at
			|| (issued.requester !== undefined && issued.requester !== userId)
		) return refused(403, "launch-ended", ENDED);
	} else {
		let run = await sources.run(claims.runId, documentId);
		// The machine and document the run's record names now, exactly: a run with no machine on
		// record, as one back in the queue, reaches nothing; nor does a run started again under its
		// ID since the token was minted.
		if (
			!run || run.starter !== userId || run.machineId !== machineId
			|| (run.documentId !== undefined && run.documentId !== documentId)
			|| !sameAttempt(claims.attempt, run.attempt)
		) return refused(403, "launch-ended", ENDED);
		readOnly = run.kind === "spike";
		runBaseBranch = run.baseBranch;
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
	let repository = {
		id: channel.repositoryId,
		owner: channel.repositoryOwner,
		name: channel.repositoryName,
	};
	let role = await sources.role(user!, repository);
	if (role !== "push") {
		let named = `${repository.owner}/${repository.name}`;
		return refused(
			403,
			"repository-forbidden",
			role === "missing"
				? `GitHub no longer shows ${named} to Chopin's GitHub App.`
				: `${user!.login} can't push to ${named}, so their launch reaches it no more.`,
		);
	}
	let rawBaseBranch = runBaseBranch ?? (await sources.baseBranch?.(documentId));
	let baseBranch = isPlainBranchName(rawBaseBranch) ? rawBaseBranch : undefined;
	let workflowEdits = !!sources.workflowEdits?.(
		`${repository.owner}/${repository.name}`.toLowerCase(),
	);
	return {
		ok: true,
		context: {
			launch: claims.kind === "planner"
				? { kind: "planner", credential: claims.credential }
				: { kind: "run", runId: claims.runId },
			machineId,
			userId,
			documentId,
			repository,
			...(readOnly ? { readOnly: true } : {}),
			...(baseBranch ? { baseBranch } : {}),
			...(workflowEdits ? { workflowEdits: true } : {}),
		},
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
	/** The App acting as itself: its installation, and giving back a token handed to no one. */
	app?: GitHubApp;
	/** What mints every installation token that a launch is handed or used for: the signer alone. */
	signer?: Pick<AppSigner, "mint">;
	/** Whether GITHUB_APP_WORKFLOW_REPOSITORIES allows workflow edits for `repository` (lowercase). */
	workflowEdits?: (repository: string) => boolean;
	/**
	 * The ends of launches, machines and people this process hears, watched while a token is minted
	 * (`IssuedTokens.watch`).
	 */
	ends?: Pick<IssuedTokens, "watch">;
	log?: (line: string) => void;
	now(): number;
};

/**
 * Installation tokens for exactly the repository of a live git token's launch, minted by the signer
 * as a `git` launch's: `gitAccess` decides the launch and the person's push access first, and the
 * signer mints for the repository's numeric ID, found from its stored node ID, never for a name,
 * within the `git` ceiling, and gives back any token whose answer isn't exactly the one asked for.
 * Each ask gets a token of its own, which the proxy keeps for its person. A token whose launch ended
 * while it was minted is revoked at once: an end stored before the last check, or one this process
 * heard at any point after the first.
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
		// From here on, an end of the launch, its machine or its person that this process hears is
		// noted, wherever the mint is when it comes.
		let watch = this.#deps.ends?.watch({
			machineId: context.machineId,
			...(context.launch.kind === "run"
				? { run: context.launch.runId }
				: { planner: context.documentId, requester: context.userId }),
			user: context.userId,
		});
		try {
			return await this.#minted(request, context, watch);
		} finally {
			watch?.stop();
		}
	}

	async #minted(
		request: InstallationTokenRequest,
		context: AccessContext,
		watch: { ended(): boolean } | undefined,
	): Promise<InstallationToken> {
		let { id, owner, name } = context.repository;
		let repository = `${owner}/${name}`;
		if (request.repositoryId !== id) {
			throw new MintRefusal(
				403,
				"repository-forbidden",
				"This git token is for another repository.",
			);
		}
		if (request.permissions.contents === "write" && context.readOnly) {
			throw new MintRefusal(
				403,
				"read-only-run",
				"A prototype run only reads its repository, so it can't push.",
			);
		}
		let app = this.#deps.app;
		let signer = this.#deps.signer;
		if (!app || !signer) {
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
		let wantsWrite = request.permissions.contents === "write";
		let baselinePermissions: AppPermissions = Object.fromEntries(
			Object.entries(request.permissions).filter(([key]) => key !== "workflows"),
		);
		let tryWorkflows = wantsWrite && !!context.workflowEdits
			&& installation.permissions.workflows === "write"
			&& (!this.#deps.workflowEdits || this.#deps.workflowEdits(repository.toLowerCase()));
		if (!covers(installation.permissions, baselinePermissions)) {
			throw new MintRefusal(
				403,
				"app-cannot-push",
				`Chopin's GitHub App lacks what this needs on ${repository}.`,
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
		let toMintError = (error: unknown): unknown => {
			if (!(error instanceof SignerRefusal)) return error;
			return error.reason === "repository-not-found"
				? new MintRefusal(
					403,
					"repository-forbidden",
					`GitHub no longer shows ${repository} to Chopin's GitHub App.`,
				)
				: new MintRefusal(403, "app-cannot-push", error.message);
		};
		// The signer is the single authoritative boundary verifying the repository's current canonical
		// GitHub name for `workflows: write`. If that confirmation fails or the repo was renamed off
		// the allow-list, downgrade gracefully to the baseline write token rather than refusing the
		// ordinary contents push.
		let withWorkflows = tryWorkflows;
		let minted;
		if (tryWorkflows) {
			try {
				minted = await signer.mint(
					{ kind: "git", repository: { id, owner, name } },
					{ ...baselinePermissions, workflows: "write" },
				);
			} catch (error) {
				if (error instanceof SignerRefusal && error.reason === "permissions-refused") {
					withWorkflows = false;
					minted = await signer.mint(
						{ kind: "git", repository: { id, owner, name } },
						baselinePermissions,
					).catch((caught: unknown) => {
						throw toMintError(caught);
					});
				} else {
					throw toMintError(error);
				}
			}
		} else {
			minted = await signer.mint(
				{ kind: "git", repository: { id, owner, name } },
				baselinePermissions,
			).catch((caught: unknown) => {
				throw toMintError(caught);
			});
		}
		// The launch, its machine, its person and their push access, asked again now GitHub has
		// minted: one that ended meanwhile gets nothing, and the token is revoked at once. These checks
		// read storage; an end this process heard during them, or at any point since the first, is
		// in the watch, decided with nothing awaited after it.
		let after = await this.#deps.access(request.gitToken).catch(() => undefined);
		let stillMay = after?.ok && after.context.repository.id === id
			&& await this.#deps.machineMay(
				context.machineId,
				"github-token",
				context.documentId,
				context.userId,
			).catch(() => false);
		if (!stillMay || watch?.ended()) {
			// Minted for this ask alone (the signer shares no `git` token), so no other launch holds it.
			await app.revoke(minted.token).catch(() => {});
			let refusal = after && !after.ok ? after.refusal : undefined;
			throw new MintRefusal(
				refusal?.status ?? 403,
				refusal?.error ?? "launch-ended",
				refusal?.message ?? "Chopin no longer runs the launch this git token is for.",
			);
		}
		let level = request.permissions.contents === "write" ? "write" : "read";
		let launch = context.launch.kind === "run" ? `run ${context.launch.runId}` : "planner";
		(this.#deps.log ?? console.info)(
			`chopin: GitHub App token (git ${level}) for ${launch} on machine ${context.machineId} in `
				+ `${repository} (repository ${id}), document ${context.documentId}, for user `
				+ `${context.userId}, expires in `
				+ `${Math.round((minted.expiresAt - this.#deps.now()) / 60_000)} min`,
		);
		return {
			token: minted.token,
			expiresAt: minted.expiresAt,
			...(withWorkflows ? { workflowEdits: true } : {}),
		};
	}
}
