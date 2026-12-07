/**
 * Whether a git token names a live launch, and which repository it may reach. Chopin's server
 * decides it (`experiments/git-access.ts`) on every request, from its own records, and the git
 * proxy asks it over an internal route, so the proxy reads no table and holds no key that signs.
 * The types here import nothing of the server's, so the proxy's process can load them.
 */

import type { InternalClient } from "./internal";

/** The launch a git token was minted for: a Planner, by its credential's digest, or a run. */
export type GitLaunch = { kind: "planner"; credential: string } | { kind: "run"; runId: string };

/** A live launch's access, as Chopin's server decided it for one request. */
export type AccessContext = {
	launch: GitLaunch;
	machineId: string;
	/** The person the launch acts for. */
	userId: string;
	documentId: string;
	/**
	 * The launch's repository, from its document's stored record: `id` is GitHub's node ID, opaque,
	 * which every check compares exactly; `owner` and `name` are as stored, and may be stale.
	 */
	repository: { id: string; owner: string; name: string };
	/** True for prototype (`spike`) runs, which may fetch only and never push. */
	readOnly?: boolean;
	/** The launch's Chopin-recorded base branch name (no `refs/` prefix), when one is recorded. */
	baseBranch?: string;
	/** Whether workflow edits are allowed for this launch's repository. */
	workflowEdits?: boolean;
};

export type AccessRefusal = {
	status: 401 | 403;
	error:
		| "token-invalid"
		| "launch-ended"
		| "machine-ended"
		| "not-admitted"
		| "document-archived"
		| "repository-forbidden";
	/** Plain words, safe to show the client. */
	message: string;
};

export type AccessDecision = { ok: true; context: AccessContext } | {
	ok: false;
	refusal: AccessRefusal;
};

export interface GitAccessCheck {
	check(gitToken: string): Promise<AccessDecision>;
}

const ERRORS = new Set<AccessRefusal["error"]>([
	"token-invalid",
	"launch-ended",
	"machine-ended",
	"not-admitted",
	"document-archived",
	"repository-forbidden",
]);

function text(value: unknown, max = 256): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= max;
}

/** A plain branch name (no `refs/` prefix), as `git check-ref-format` allows under `refs/heads/`. */
export function isPlainBranchName(name: unknown): name is string {
	if (typeof name !== "string" || name.length === 0 || name.length > 255) return false;
	if (name.startsWith("refs/")) return false;
	for (let ch of name) {
		if (ch <= " " || ch === "\u007f" || "~^:?*[\\".includes(ch)) return false;
	}
	if (
		name.includes("..") || name.includes("@{") || name.includes("//")
		|| name.startsWith("/") || name.endsWith("/") || name.endsWith(".") || name === "@"
	) return false;
	return name.split("/").every(part =>
		part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock")
	);
}

/** The access context in an internal answer, or undefined if it isn't one. */
export function accessContextOf(value: unknown): AccessContext | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	let {
		launch,
		machineId,
		userId,
		documentId,
		repository,
		readOnly,
		baseBranch,
		workflowEdits,
	} = value as Record<string, unknown>;
	if (!text(machineId) || !text(userId) || !text(documentId)) return undefined;
	if (typeof launch !== "object" || launch === null) return undefined;
	let { kind, credential, runId } = launch as Record<string, unknown>;
	let parsedLaunch: GitLaunch | undefined = kind === "planner" && text(credential)
		? { kind, credential }
		: kind === "run" && text(runId)
		? { kind, runId }
		: undefined;
	if (!parsedLaunch || typeof repository !== "object" || repository === null) return undefined;
	let { id, owner, name } = repository as Record<string, unknown>;
	if (!text(id, 128) || !/^[A-Za-z0-9_=-]+$/.test(id) || !text(owner, 39) || !text(name, 100)) {
		return undefined;
	}
	if (readOnly !== undefined && typeof readOnly !== "boolean") return undefined;
	if (workflowEdits !== undefined && typeof workflowEdits !== "boolean") return undefined;
	if (baseBranch !== undefined && !isPlainBranchName(baseBranch)) return undefined;
	return {
		launch: parsedLaunch,
		machineId,
		userId,
		documentId,
		repository: { id, owner, name },
		...(readOnly ? { readOnly: true } : {}),
		...(baseBranch ? { baseBranch } : {}),
		...(workflowEdits ? { workflowEdits: true } : {}),
	};
}

/** Asks Chopin's server, at `POST /api/internal/git/access`, on every call. */
export class RemoteGitAccess implements GitAccessCheck {
	#client: InternalClient;

	constructor(client: InternalClient) {
		this.#client = client;
	}

	async check(gitToken: string): Promise<AccessDecision> {
		let { status, body } = await this.#client.post("/api/internal/git/access", {
			token: gitToken,
		});
		if (status === 200) {
			let context = accessContextOf(body);
			if (!context) throw new Error("Chopin's server answered the access check with no context");
			return { ok: true, context };
		}
		if (status === 401 || status === 403) {
			let { error, message } = (body ?? {}) as Record<string, unknown>;
			if (typeof error === "string" && ERRORS.has(error as AccessRefusal["error"])) {
				return {
					ok: false,
					refusal: {
						status,
						error: error as AccessRefusal["error"],
						message: text(message, 512) ? message : "Chopin refused this git token.",
					},
				};
			}
		}
		throw new Error(`Chopin's server answered the access check with ${status}`);
	}
}
