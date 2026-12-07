/**
 * The GitHub token a paired machine's processes push with: one of this server's GitHub App
 * installation tokens, for one repository, acting as the App's bot and crediting the person who
 * started the work (`launchGitHubToken`). No machine ever gets its owner's own token.
 */

import { fail } from "./service";

import { MachineError, sameToken } from "../auth/machines";
import type { Machines } from "../auth/machines";
import { wallOffset } from "./issued-tokens";
import type { IssuedTokens } from "./issued-tokens";
import type { MachineMay } from "./machine-may";
import { SignerRefusal } from "../github/app-signer";
import type { AppPermissions, GitHubAccount, GitHubApp } from "../github/app";
import type { AppSigner, SignerRepository } from "../github/app-signer";
import { machineUser } from "../storage/model";
import type { StoredMachine } from "../storage/model";

/** What a paired machine asks a token for: a run it claimed, its Planner, or only whether it could. */
export type LaunchRequest = {
	repository: string;
	purpose: "run" | "planner" | "check";
	run?: string;
	document?: string;
	/**
	 * Chopin's services the launch uses: `relay-git`, where its connector's relay pushes and fetches
	 * its repository for it so the token for the launch itself writes no code, and `github-tools`,
	 * where the launch uses `/mcp`'s pull request tools instead of a GitHub App token.
	 */
	uses?: readonly ("relay-git" | "github-tools")[];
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
	/** How many times it started under its ID: an investigation's, which starts again when retried. */
	attempt?: number;
	/** The base branch Chopin recorded when the launch started (no `refs/` prefix). */
	baseBranch?: string;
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
	/** Who started the run, or whose request placed the Planner: credited, never the author. */
	starter: GitHubIdentity;
};

export type LaunchGitHub = {
	machines: Pick<Machines, "current">;
	/** The App acting as itself; without it no installation token can be minted. */
	app?: GitHubApp;
	/** What mints the token a machine is handed, with the App: given wherever `app` is. */
	signer?: Pick<AppSigner, "mint">;
	/** The repository a document works in, as Chopin recorded it. */
	repository?: (documentId: string) => Promise<SignerRepository | undefined>;
	/** The App's slug, whose bot `<slug>[bot]` the tokens act as. */
	slug: string;
	run(id: string, document: string | undefined): Promise<LaunchRun | undefined>;
	user(id: string): Promise<{ id: string; login: string } | undefined>;
	/** Hears who each token went out for, by user ID. */
	remember?: (userId: string, identity: GitHubIdentity) => void;
	/**
	 * Keeps every token minted, to revoke at GitHub once what it is for is over, and counts each mint in
	 * flight (`minting`), so a runner's tokens are never taken as ended while a mint for it can still
	 * yield one.
	 */
	issued?: Pick<IssuedTokens, "add" | "kept" | "revoke"> & Partial<Pick<IssuedTokens, "minting">>;
	/** The runs this process saw end, as each ended: one that ends while its token is minted gets none. */
	endedRuns?: { mark(): number; endedSince(runId: string, mark: number): boolean };
	/**
	 * The people this process stopped vouching for, as each was ended: one ended after their
	 * admission was checked gets no token minted on it.
	 */
	people?: { mark(userId: string): number; endedSince(userId: string, mark: number): boolean };
	/**
	 * The machine as storage has it now, and whether GitHub's refusal of a person's authorization of
	 * Chopin stands or came at or after `since` (ms), even if they signed in again since, or is
	 * pending: read together in one step, as both were at one moment, wherever the refusal was heard.
	 * Throws `machine-revoked` for a machine revoked or gone. Without it, the machine alone is read.
	 */
	lastRead?: (
		machineId: string,
		userId: string,
		since: number,
	) => Promise<{ machine: StoredMachine; refused: boolean; pending?: boolean }>;
	/** The time now, in ms, on this process's clock, which the tokens it keeps are timed on (`issued`). */
	now?: () => number;
	/**
	 * The time now, in ms, on the clock GitHub's refusals are recorded on (`Sessions.stamp`), which
	 * `lastRead` asks about refusals since; `now` without it.
	 */
	stamp?: () => Promise<number>;
	/**
	 * Who a document's Planner on a machine runs for now, as Chopin placed it there; refuses a
	 * document that isn't in `repository`.
	 */
	planner?: (machineId: string, documentId: string, repository: string) => Promise<PlannerHolder>;
	/** Whether Chopin still admits a person a launch is for; without it, everyone it knows. */
	admitted?: (user: { id: string; login: string }) => Promise<Admitted>;
	/** The one gate every credential a machine is handed, and every use of a live one, passes. */
	machineMay: MachineMay;
	/**
	 * Whether a launch's token for `repository` (`owner/name`) may change `.github/workflows`: only
	 * where whoever runs Chopin allowed it (GITHUB_APP_WORKFLOW_REPOSITORIES). Without it, none may.
	 */
	workflowEdits?: (repository: string) => boolean;
	log?: (line: string) => void;
};

/**
 * Who a document's Planner on a machine runs for: the person whose request placed it there (a
 * guest launch, as every launch on a pool machine is), or nobody, where Chopin doesn't run it there
 * now.
 */
export type PlannerHolder = { kind: "guest"; requester: string } | { kind: "none" };

/**
 * Whether Chopin still admits a person: yes, no (they were removed), it can't confirm it now
 * without their sign-in, GitHub refused their authorization of the App, which nothing of theirs
 * is vouched for through until they sign in again, or GitHub couldn't say whether it did, which
 * nothing new is minted through until GitHub answers (`GitHubRefusalStore.pend`).
 */
export type Admitted = "admitted" | "removed" | "unconfirmed" | "refused" | "pending";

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
	if (admitted === "pending") {
		fail(
			"unavailable",
			`GitHub couldn't confirm ${login}'s authorization of Chopin just now, so nothing of theirs `
				+ `gets ${what} until it does. Chopin asks GitHub again within minutes: try again then, or `
				+ "sign in to Chopin again.",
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
 * installation grants that it can use, none of it required. Actions, Checks and Commit statuses,
 * asked read-only however the installation grants them, let it see its own pull request's workflow
 * runs, check runs and statuses. Workflows write, which lets it push workflow files, is asked only
 * for a repository whose workflow edits were allowed (`workflowEdits`): a workflow it pushed would
 * run with the repository's secrets and could raise its own `GITHUB_TOKEN`, so without it GitHub
 * refuses any push that adds or changes a file under `.github/workflows`.
 */
function launchPermissions(
	wanted: AppPermissions,
	granted: Record<string, string>,
	workflowEdits: boolean,
	/** Its connector's relay pushes for it (`relay-git`): it reads contents only, and no workflows. */
	relayed = false,
): AppPermissions {
	if (wanted.contents !== "write") return wanted;
	let extra: AppPermissions = {};
	if (workflowEdits && granted.workflows === "write" && !relayed) extra.workflows = "write";
	for (let name of CI_READS) {
		if (granted[name] === "read" || granted[name] === "write") extra[name] = "read";
	}
	return { ...extra, ...wanted, ...relayed ? { contents: "read" } : {} };
}

function covers(granted: Record<string, string>, wanted: AppPermissions) {
	return Object.entries(wanted).every(([name, level]) =>
		granted[name] === "write" || (level === "read" && granted[name] === "read")
	);
}

export function toGitHubIdentity(account: GitHubAccount): GitHubIdentity {
	return {
		login: account.login,
		id: account.id,
		name: account.name ?? account.login,
		email: `${account.id}+${account.login}@users.noreply.github.com`,
	};
}

let bots = new WeakMap<GitHubApp, Promise<GitHubAccount | undefined>>();
/** The App's bot account, read once per App with any token that can read users. */
export function botAccount(app: GitHubApp, token: string, slug: string) {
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
 * prototype only reads. It acts as the App's bot. Before one goes out, GitHub is asked each time,
 * with the App, whether the person it is for can push there: whoever started the run, or whose
 * request placed the Planner. `check` asks only whether the App could mint one, and mints nothing;
 * Chopin runs nothing on a person's own machine, so it gets no token, nor is told it would. Every
 * refusal names the repository; anything GitHub doesn't answer is thrown.
 *
 * Each token is kept in `issued` the moment GitHub mints it, so its run's end, or its machine's,
 * revokes it; a run that ended or moved, a Planner withdrawn or placed for another, or a machine
 * disconnected from Chopin or given another token, while it was minted gets none, and the token is
 * revoked at once. The run's or Planner's placement is read between two reads of the machine's
 * token, the last thing checked: nothing is awaited after them before the token goes out, so its
 * caller reads nothing more either.
 */
export async function launchGitHubToken(
	deps: LaunchGitHub,
	machine: StoredMachine,
	request: LaunchRequest,
): Promise<LaunchGrant | { ok: true }> {
	// In flight from before the gate a spent machine fails until its token is kept or none came of it.
	let minting = deps.issued?.minting?.(machine.id);
	try {
		return await launchToken(deps, machine, request, minting);
	} finally {
		minting?.done();
	}
}

async function launchToken(
	deps: LaunchGitHub,
	machine: StoredMachine,
	request: LaunchRequest,
	minting: { unknown(): void } | undefined,
): Promise<LaunchGrant | { ok: true }> {
	let [owner, name, extra] = request.repository.split("/");
	if (!owner || !name || extra !== undefined) fail("invalid-request");
	let repository = `${owner}/${name}`;
	// Any end of the run this process sees from here on refuses its token, however late.
	let mark = deps.endedRuns?.mark();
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
		// The run's record must name this machine now: being its document's runner isn't enough.
		if (
			!run || run.repository.toLowerCase() !== repository.toLowerCase()
			|| run.machineId !== machine.id
		) fail("run-unknown", `Chopin has no run ${request.run} of this machine in ${repository}.`);
	}
	// A Planner's token is for whoever Chopin runs it for on this machine now, and for nobody once
	// it no longer runs there, as when a renewal races its withdrawal: never anyone in their place.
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
	if (request.purpose === "check") {
		if (machineUser(machine) !== undefined) {
			fail(
				"repository-forbidden",
				`Chopin runs no work on a person's own machine, so it gets no token for ${repository}.`,
			);
		}
		return { ok: true };
	}
	let starterId = run?.starter ?? (holder?.kind === "guest" ? holder.requester : undefined);
	if (starterId === undefined) fail("invalid-request");
	if (
		!await deps.machineMay(
			machine.id,
			"github-token",
			run ? run.documentId : request.document,
			starterId,
		)
	) {
		if (!run) notPlaced();
		fail("run-unknown", `Chopin has no run ${request.run} of this machine in ${repository}.`);
	}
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
				: `${login} can't push to ${repository}, so their Planner there gets no token.`,
		);
	}
	// The token rests on the person's admission as checked here: it is kept as minted at this point,
	// so an end of theirs that GitHub sent after it revokes it, and an end of theirs this process
	// hears from here on refuses it. A refusal recorded since is asked about on the clock refusals
	// are recorded on; the token is kept timed on this process's clock, with how that clock stood.
	let refusedSince = deps.stamp ? await deps.stamp() : undefined;
	let vouchedAt = (deps.now ?? Date.now)();
	let vouchedOffset = wallOffset();
	let vouched = deps.people?.mark(starterId);
	if (deps.admitted) {
		refuseUnadmitted(await deps.admitted(starter), login, `a token for ${repository}`);
	}
	let documentId = run ? run.documentId : request.document;
	let recorded = documentId ? await deps.repository?.(documentId) : undefined;
	if (
		!recorded || `${recorded.owner}/${recorded.name}`.toLowerCase() !== repository.toLowerCase()
	) {
		fail(
			"run-unknown",
			`Chopin has no document of this machine's work in ${repository}, so it gets no token there.`,
		);
	}
	let signer = deps.signer;
	if (!signer) {
		fail(
			"no-grant",
			`This Chopin has no GitHub App key, so it gives no machine a token for ${repository}.`,
		);
	}
	let minted = await signer.mint(
		{ kind: "machine", repository: recorded },
		launchPermissions(
			wanted,
			installation.permissions,
			!!deps.workflowEdits?.(repository),
			!!request.uses?.includes("relay-git"),
		),
	).catch((error: unknown) => {
		if (error instanceof SignerRefusal) fail("app-cannot-push", error.message);
		// GitHub may have minted a token whose answer was lost.
		minting?.unknown();
		throw error;
	});
	// Kept before anything else is awaited, so the end of its run, whenever it comes, finds it.
	deps.issued?.add({
		token: minted.token,
		expiresAt: minted.expiresAt,
		machineId: machine.id,
		tokenHash: machine.tokenHash,
		...(run ? { run: request.run! } : {}),
		...(run && request.document ? { document: request.document } : {}),
		...(!run && request.document ? { planner: request.document } : {}),
		...(!run ? { requester: starterId } : {}),
		user: starterId,
		issuedAt: vouchedAt,
		wallOffset: vouchedOffset,
	});
	try {
		if (!await app.canPush(minted.token, owner, name, starter.login)) cannotPush();
		let account = await app.account(minted.token, starter.login);
		// A login can change hands; the stored GitHub node ID is who started it.
		if (!account || account.nodeId !== starter.id) cannotPush();
		let actor = await botAccount(app, minted.token, deps.slug);
		if (!actor) {
			fail("app-cannot-push", `Chopin can't find its GitHub App's bot for ${repository}.`);
		}
		// A machine whose token was replaced while its token was minted gets none: the token it asked
		// with is gone. It is read before and after the run's or Planner's placement, and must be the
		// one asked with both times, so it was all through that read: a replaced token never comes back.
		if (!sameToken(await deps.machines.current(machine.id), machine.tokenHash)) {
			throw new MachineError("machine-revoked");
		}
		// A run that ended, or was taken back from this machine, while its token was minted gets none;
		// nor does a Planner Chopin withdrew from the machine meanwhile, or placed there for another.
		if (run && (await deps.run(request.run!, request.document))?.machineId !== machine.id) {
			fail("run-unknown", `Chopin has no run ${request.run} of this machine in ${repository}.`);
		}
		if (holder) {
			let now = await deps.planner!(machine.id, request.document!, repository);
			if (now.kind !== "guest" || now.requester !== starterId) notPlaced();
		}
		// Nor does one whose person Chopin stopped vouching for meanwhile, as a refusal recorded or
		// pending while it was minted.
		if (deps.admitted) {
			refuseUnadmitted(await deps.admitted(starter), login, `a token for ${repository}`);
		}
		// The last read takes the machine's token and GitHub's refusal of the person together, as they
		// were at one moment: the token must still be the one asked with, and GitHub must not have
		// refused the person since their admission was checked, wherever Chopin heard it, though they
		// signed in again since, nor be asked again whether it refused them (pending).
		let last = deps.lastRead
			? await deps.lastRead(machine.id, starterId, refusedSince ?? vouchedAt)
			: { machine: await deps.machines.current(machine.id), refused: false };
		if (!sameToken(last.machine, machine.tokenHash)) throw new MachineError("machine-revoked");
		if (last.refused) refuseUnadmitted("refused", login, `a token for ${repository}`);
		if (last.pending) refuseUnadmitted("pending", login, `a token for ${repository}`);
		// Last, with nothing awaited from here until the token goes out: an end this process heard
		// meanwhile, of the run, of the Planner on this machine, of the machine or its token, or of its
		// person, took the token from those kept or marked the run ended, and the token goes out to no
		// one, however long GitHub takes to revoke it.
		if (vouched !== undefined && deps.people!.endedSince(starterId, vouched)) {
			fail(
				"starter-cannot-push",
				`Chopin stopped vouching for ${login} while their token was minted, so nothing of theirs `
					+ `gets a token for ${repository}.`,
			);
		}
		if (
			(deps.issued && !deps.issued.kept(minted.token))
			|| (run && mark !== undefined && deps.endedRuns!.endedSince(request.run!, mark))
		) {
			if (!run) notPlaced();
			fail("run-unknown", `Chopin has no run ${request.run} of this machine in ${repository}.`);
		}
		(deps.log ?? console.info)(
			`chopin: GitHub App token (${request.purpose}${run ? ` ${run.kind}` : ""}) for machine `
				+ `${machine.id} in ${repository}`
				+ `${request.run ? `, run ${request.run}` : ""}`
				+ `${request.document ? `, document ${request.document}` : ""}, for ${account.login}`,
		);
		let credited = toGitHubIdentity(account);
		deps.remember?.(starterId, credited);
		return {
			token: minted.token,
			expiresAt: minted.expiresAt,
			kind: "installation",
			permissions: minted.permissions,
			identity: toGitHubIdentity(actor),
			starter: credited,
		};
	} catch (error) {
		if (deps.issued) deps.issued.revoke(minted.token);
		else await app.revoke(minted.token).catch(() => {});
		throw error;
	}
}
