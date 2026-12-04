/**
 * The GitHub token a paired machine's processes push with. A connector that names what the token
 * is for (protocol 7) gets one of this server's GitHub App installation tokens, for one repository,
 * acting as the App's bot and crediting the person who started the work (`launchGitHubToken`).
 * An older connector still gets its owner's own user-to-server token (`machineGitHubToken`), for a
 * repository its owner can push to, through an App installation that may write contents and pull
 * requests.
 */

import { GitHubError } from "../github/client";
import { fail } from "./service";

import { MachineError, sameToken } from "../auth/machines";
import type { Machines } from "../auth/machines";
import type { IssuedTokens } from "./issued-tokens";
import type { AppPermissions, GitHubAccount, GitHubApp } from "../github/app";
import type { GitHub } from "../github/client";
import { machineUser } from "../storage/model";
import type { StoredMachine } from "../storage/model";

/** A token closer than this to expiring is refreshed before it is handed out. */
export const GITHUB_TOKEN_FRESH_MS = 30 * 60_000;

export type MachineGitHub = {
	machines: Pick<Machines, "access" | "use" | "current">;
	github: Pick<GitHub, "installedRepository"> & Partial<Pick<GitHub, "repository">>;
	clock?: () => Date;
};

/**
 * The machine's current GitHub access token for `repository` (`owner/name`), with at least
 * `GITHUB_TOKEN_FRESH_MS` left, and when it expires, in ms. Refuses with `repository-forbidden`
 * when the owner can't push there or the App isn't installed on it, and `app-cannot-push` when the
 * installation can't write contents and pull requests. Anything GitHub doesn't answer is thrown,
 * so no token goes out unchecked. Never the refresh token.
 */
export async function machineGitHubToken(
	deps: MachineGitHub,
	machine: StoredMachine,
	repository: string,
): Promise<{ token: string; expiresAt: number }> {
	let [owner, name, extra] = repository.split("/");
	if (!owner || !name || extra !== undefined) fail("invalid-request");
	let installedRepository = deps.github.installedRepository?.bind(deps.github);
	if (!installedRepository) fail("app-cannot-push");
	let installed = await deps.machines.use(
		machine,
		token => installedRepository(token, owner, name),
	);
	if (!installed?.repository.permissions.push) fail("repository-forbidden");
	let writable = installed.installation.writable;
	if (!writable?.contents || !writable.pullRequests) {
		fail(
			"app-cannot-push",
			`The GitHub App can't push to ${installed.repository.fullName} (it needs Contents and `
				+ "Pull requests write).",
		);
	}
	let now = (deps.clock ?? (() => new Date()))().getTime();
	let access = await deps.machines.access(machine);
	if (access.expiresAt.getTime() - now < GITHUB_TOKEN_FRESH_MS) {
		access = await deps.machines.access(machine, access.token);
	}
	return { token: access.token, expiresAt: access.expiresAt.getTime() };
}

/** What a paired machine asks a token for: a run it claimed, its Planner, or only whether it could. */
export type LaunchRequest = {
	repository: string;
	purpose: "run" | "planner" | "check";
	run?: string;
	document?: string;
};

/** A run Chopin gave a machine, as the token for it needs it. */
export type LaunchRun = {
	kind: "build" | "investigation" | "spike";
	/** `owner/name`. */
	repository: string;
	/** The user ID of the person who started it. */
	starter: string;
	/** The paired machine it went to, when Chopin knows. */
	machineId?: string;
	/** The document it works on. */
	documentId?: string;
};

/** A GitHub account as a commit and a pull request name it. */
export type GitHubIdentity = { login: string; id: number; name: string; email: string };

export type LaunchGrant = {
	token: string;
	expiresAt: number;
	kind: "installation";
	permissions: Record<string, string>;
	/** The App's bot, which commits, pushes and opens pull requests with the token. */
	identity: GitHubIdentity;
	/** Who started the run, or the machine's owner for its Planner: credited, never the author. */
	starter: GitHubIdentity;
};

export type LaunchGitHub = MachineGitHub & {
	/** The App acting as itself; without it no installation token can be minted. */
	app?: GitHubApp;
	/** The App's slug, whose bot `<slug>[bot]` the tokens act as. */
	slug: string;
	run(id: string, document: string | undefined): Promise<LaunchRun | undefined>;
	user(id: string): Promise<{ id: string; login: string } | undefined>;
	/** Hears who each token went out for, by user ID. */
	remember?: (userId: string, identity: GitHubIdentity) => void;
	/** Keeps every token minted, to revoke at GitHub once what it is for is over. */
	issued?: Pick<IssuedTokens, "add" | "revoke">;
	/**
	 * Who a document's Planner on a machine runs for now, as Chopin placed it there; refuses a
	 * document that isn't in `repository`.
	 */
	planner?: (machineId: string, documentId: string, repository: string) => Promise<PlannerHolder>;
	/** Whether Chopin still admits a person a launch is for; without it, everyone it knows. */
	admitted?: (user: { id: string; login: string }) => Promise<Admitted>;
	/**
	 * Hears that GitHub, asked fresh, said a machine's owner can't push to `owner/name`, so no
	 * one else's launch there may run on it any more (G7).
	 */
	ownerCannotPush?: (machineId: string, owner: string, name: string) => void;
	/**
	 * Whether the machine may hold `userId`'s launch of `documentId` now: a pool machine only while
	 * it is leased as that launch's runner, never once it is spent. Without it, every machine may.
	 */
	runner?: (machineId: string, documentId: string, userId: string) => Promise<boolean>;
	log?: (line: string) => void;
};

/**
 * Who a document's Planner on a machine runs for: the machine's owner, a teammate whose request
 * placed it there (a guest launch), or nobody, where Chopin doesn't run it there now.
 */
export type PlannerHolder = { kind: "owner" } | { kind: "guest"; requester: string } | {
	kind: "none";
};

/**
 * Whether Chopin still admits a person: yes, no (they were removed), it can't confirm it now
 * without their sign-in, or GitHub refused their authorization of the App, which nothing of theirs
 * is vouched for through until they sign in again.
 */
export type Admitted = "admitted" | "removed" | "unconfirmed" | "refused";

/** Refuses what would be `what` for `login` unless Chopin still admits them. */
export function refuseUnadmitted(admitted: Admitted, login: string, what: string): void {
	if (admitted === "removed") {
		fail(
			"starter-cannot-push",
			`${login} is no longer admitted to this Chopin, so nothing of theirs gets ${what}.`,
		);
	}
	if (admitted === "unconfirmed") {
		fail(
			"starter-cannot-push",
			`Chopin can't confirm ${login} is still admitted, so nothing of theirs gets ${what}. They `
				+ "can sign in to Chopin again, then try again.",
		);
	}
	if (admitted === "refused") {
		fail(
			"starter-cannot-push",
			`GitHub refused ${login}'s authorization of Chopin, so nothing of theirs gets ${what} until `
				+ "they sign in to Chopin again.",
		);
	}
}

const RUN_WRITE: AppPermissions = { contents: "write", pull_requests: "write", metadata: "read" };
/** A prototype never pushes: its token only fetches the commit it starts from. */
const RUN_READ: AppPermissions = { contents: "read", metadata: "read" };
/** What a launch that pushes reads, where the installation lets it, to see its pull request's CI. */
const CI_READS = ["actions", "checks", "statuses"];

/**
 * What a launch's token asks GitHub for: what it wants, and for one that pushes, what else the
 * installation grants that it can use, none of it required. Workflows write lets it push workflow
 * files; Actions, Checks and Commit statuses, asked read-only however the installation grants them,
 * let it see its own pull request's workflow runs, check runs and statuses.
 */
function launchPermissions(
	wanted: AppPermissions,
	granted: Record<string, string>,
): AppPermissions {
	if (wanted.contents !== "write") return wanted;
	let extra: AppPermissions = {};
	// Workflow files can be pushed only with the Workflows permission, which the App asks for.
	if (granted.workflows === "write") extra.workflows = "write";
	for (let name of CI_READS) {
		if (granted[name] === "read" || granted[name] === "write") extra[name] = "read";
	}
	return { ...extra, ...wanted };
}

function covers(granted: Record<string, string>, wanted: AppPermissions) {
	return Object.entries(wanted).every(([name, level]) =>
		granted[name] === "write" || (level === "read" && granted[name] === "read")
	);
}

function identity(account: GitHubAccount): GitHubIdentity {
	return {
		login: account.login,
		id: account.id,
		name: account.name ?? account.login,
		email: `${account.id}+${account.login}@users.noreply.github.com`,
	};
}

let bots = new WeakMap<GitHubApp, Promise<GitHubAccount | undefined>>();
/** The App's bot account, read once per App with any token that can read users. */
function bot(app: GitHubApp, token: string, slug: string) {
	let known = bots.get(app);
	if (!known) {
		known = app.account(token, `${slug}[bot]`);
		bots.set(app, known);
		known.catch(() => bots.delete(app));
	}
	return known;
}

/**
 * A token of this server's GitHub App for one launch on a paired machine, limited to `repository`
 * and to what the launch does: a build, rebuild or investigation and a Planner may push and open
 * pull requests, and read their CI where the installation lets them (`launchPermissions`); a
 * prototype only reads. It acts as the App's bot. Before one goes out, GitHub is asked each time
 * whether the person it is for can push there: whoever started the run, or the machine's owner for
 * its Planner. `check` asks the same and mints nothing. Every refusal names the repository;
 * anything GitHub doesn't answer is thrown.
 *
 * Each token is kept in `issued` the moment GitHub mints it, so its run's end, or its machine's,
 * revokes it; a run that ended, or a machine disconnected from Chopin, while it was minted gets
 * none, and the token is revoked at once.
 */
export async function launchGitHubToken(
	deps: LaunchGitHub,
	machine: StoredMachine,
	request: LaunchRequest,
): Promise<LaunchGrant | { ok: true }> {
	let [owner, name, extra] = request.repository.split("/");
	if (!owner || !name || extra !== undefined) fail("invalid-request");
	let repository = `${owner}/${name}`;
	let app = deps.app;
	if (!app) {
		fail(
			"no-grant",
			`This Chopin has no GitHub App key, so it gives no machine a token for ${repository}.`,
		);
	}
	let run: LaunchRun | undefined;
	if (request.purpose === "run") {
		if (!request.run) fail("invalid-request");
		run = await deps.run(request.run, request.document);
		if (
			!run || run.repository.toLowerCase() !== repository.toLowerCase()
			|| (run.machineId !== undefined && run.machineId !== machine.id)
		) fail("run-unknown", `Chopin has no run ${request.run} of this machine in ${repository}.`);
	}
	// A Planner's token is for whoever Chopin runs it for on this machine now, and for nobody once
	// it no longer runs there, as when a renewal races its withdrawal: never its owner in their place.
	function notPlaced(): never {
		fail(
			"run-unknown",
			`Chopin no longer runs this document's Planner on this machine, so it gets no token for `
				+ `${repository}.`,
		);
	}
	if (request.purpose === "planner" && deps.planner && !request.document) fail("invalid-request");
	let holder = request.purpose === "planner" && request.document && deps.planner
		? await deps.planner(machine.id, request.document, repository)
		: undefined;
	if (holder?.kind === "none") notPlaced();
	let wanted = run?.kind === "spike" ? RUN_READ : RUN_WRITE;
	let installation = await app.installation(owner, name);
	if (!installation || installation.suspended) {
		fail("app-cannot-push", `Chopin's GitHub App isn't installed on ${repository}.`);
	}
	if (!covers(installation.permissions, wanted)) {
		fail(
			"app-cannot-push",
			wanted === RUN_READ
				? `Chopin's GitHub App can't read ${repository} (it needs Contents read).`
				: `Chopin's GitHub App can't push to ${repository} (it needs Contents and Pull requests `
					+ "write).",
		);
	}
	// A pool machine has no owner: its check asks nothing of anyone but the App, and every launch on
	// it is someone's guest launch.
	let machineOwner = machineUser(machine);
	if (machineOwner === undefined && request.purpose === "check") return { ok: true };
	let starterId = run?.starter ?? (holder?.kind === "guest" ? holder.requester : machineOwner);
	if (starterId === undefined) fail("invalid-request");
	let documentId = run ? run.documentId : request.document;
	if (
		documentId !== undefined && deps.runner && !await deps.runner(machine.id, documentId, starterId)
	) {
		if (!run) notPlaced();
		fail("run-unknown", `Chopin has no run ${request.run} of this machine in ${repository}.`);
	}
	// A guest launch: one whose requester isn't the machine's owner. Nothing of the owner's goes to
	// it, and it goes to a machine only where its owner could push too: the owner controls the
	// host, so it never holds a repository they can't reach.
	let guest = starterId !== machineOwner;
	let starter = await deps.user(starterId);
	if (!starter) {
		fail("starter-cannot-push", `Chopin doesn't know who started this in ${repository}.`);
	}
	let login = starter.login;
	function cannotPush(): never {
		fail(
			"starter-cannot-push",
			run
				? `${login} can't push to ${repository}, so their run there gets no token.`
				: guest
				? `${login} can't push to ${repository}, so their Planner there gets no token.`
				: `${login} can't push to ${repository}, so this machine gets no token for it.`,
		);
	}
	if ((run || guest) && deps.admitted) {
		refuseUnadmitted(await deps.admitted(starter), login, `a token for ${repository}`);
	}
	if (guest && machineOwner !== undefined) {
		// The machine's owner, asked with their own grant, and fresh: never an answer GitHub gave a
		// while ago.
		let ownerLogin = (await deps.user(machineOwner))?.login ?? "The machine's owner";
		let read = deps.github.repository?.bind(deps.github);
		if (!read) fail("app-cannot-push", `Chopin can't check ${repository}.`);
		let found = await deps.machines.use(machine, token => read(token, owner, name)).catch(
			(error: unknown) => {
				if (error instanceof GitHubError && (error.status === 403 || error.status === 404)) {
					return undefined;
				}
				throw error;
			},
		);
		if (!found || !found.permissions.push && !found.permissions.admin) {
			deps.ownerCannotPush?.(machine.id, owner, name);
		}
		if (!found) fail("repository-forbidden", `${ownerLogin} can't see ${repository}.`);
		if (!found.permissions.push && !found.permissions.admin) {
			fail(
				"repository-forbidden",
				`${ownerLogin}, whose machine this is, can't push to ${repository}, so it runs no one `
					+ "else's work there.",
			);
		}
	} else if (!run && machineOwner !== undefined) {
		// The machine's owner, asked with their own grant as the machine's other GitHub calls are.
		let installedRepository = deps.github.installedRepository?.bind(deps.github);
		if (!installedRepository) fail("app-cannot-push", `Chopin can't check ${repository}.`);
		let installed = await deps.machines.use(
			machine,
			token => installedRepository(token, owner, name),
		);
		if (!installed) fail("repository-forbidden", `${login} can't see ${repository}.`);
		if (!installed.repository.permissions.push && !installed.repository.permissions.admin) {
			cannotPush();
		}
	}
	if (request.purpose === "check") return { ok: true };
	let minted = await app.token(
		installation.id,
		name,
		launchPermissions(wanted, installation.permissions),
	);
	// Kept before anything else is awaited, so the end of its run, whenever it comes, finds it.
	deps.issued?.add({
		token: minted.token,
		expiresAt: minted.expiresAt,
		machineId: machine.id,
		tokenHash: machine.tokenHash,
		...(run ? { run: request.run! } : {}),
		...(run && request.document ? { document: request.document } : {}),
		...(!run && request.document ? { planner: request.document } : {}),
		...(!run && guest ? { requester: starterId } : {}),
		...(run || guest ? { user: starterId } : {}),
	});
	try {
		// Who a launch is for, unless it is the owner's own Planner, is asked with the App.
		if ((run || guest) && !await app.canPush(minted.token, owner, name, starter.login)) {
			cannotPush();
		}
		let account = await app.account(minted.token, starter.login);
		// A login can change hands; the stored GitHub node ID is who started it.
		if (!account || account.nodeId !== starter.id) cannotPush();
		let actor = await bot(app, minted.token, deps.slug);
		if (!actor) {
			fail("app-cannot-push", `Chopin can't find its GitHub App's bot for ${repository}.`);
		}
		// A run that ended, or a machine disconnected from Chopin, while its token was minted gets none;
		// nor does a Planner Chopin withdrew from the machine meanwhile, or placed there for another.
		if (run && !await deps.run(request.run!, request.document)) {
			fail("run-unknown", `Chopin has no run ${request.run} of this machine in ${repository}.`);
		}
		if (holder) {
			let now = await deps.planner!(machine.id, request.document!, repository);
			if (now.kind !== holder.kind || (now.kind === "guest" && now.requester !== starterId)) {
				notPlaced();
			}
		}
		// Nor does one whose machine's token was replaced meanwhile: the token it asked with is gone.
		if (!sameToken(await deps.machines.current(machine.id), machine.tokenHash)) {
			throw new MachineError("machine-revoked");
		}
		(deps.log ?? console.info)(
			`chopin: GitHub App token (${request.purpose}${run ? ` ${run.kind}` : ""}) for machine `
				+ `${machine.id} in ${repository}`
				+ `${request.run ? `, run ${request.run}` : ""}`
				+ `${request.document ? `, document ${request.document}` : ""}, for ${account.login}`,
		);
		let credited = identity(account);
		deps.remember?.(starterId, credited);
		return {
			token: minted.token,
			expiresAt: minted.expiresAt,
			kind: "installation",
			permissions: minted.permissions,
			identity: identity(actor),
			starter: credited,
		};
	} catch (error) {
		if (deps.issued) deps.issued.revoke(minted.token);
		else await app.revoke(minted.token).catch(() => {});
		throw error;
	}
}
