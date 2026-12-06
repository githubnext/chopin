export type User = {
	id: string;
	login: string;
	avatarUrl: string;
};

export type Session = {
	user: User | null;
	agent: boolean;
	installUrl?: string;
	expiresAt?: string;
	auth?: "local";
	demo?: { actors: { id: string; name: string; avatar: string }[] };
	/** Why the browser's sign-in wasn't kept: it was made before a refusal of theirs might cover it. */
	signInAgain?: "refused-since";
};

export type Repository = {
	id: string;
	owner: string;
	ownerAvatarUrl?: string;
	name: string;
	fullName: string;
	private: boolean;
	url: string;
	defaultBranch: string;
	permissions: { pull: boolean; push: boolean; admin: boolean };
};

export type Channel = {
	id: string;
	repositoryId: string;
	repositoryOwner: string;
	repositoryName: string;
	parentChannelId?: string;
	title: string;
	slug: string;
	createdBy: string;
	revision: number;
	createdAt: string;
	updatedAt: string;
	descriptionRevision: number;
	description?: string;
	archivedAt?: string;
	/** Full width, the document's own layout setting. Absent: the readable column. */
	fullWidth?: boolean;
	unansweredDecisions?: number;
};

export type RepositoryPage = {
	repositories: Repository[];
	nextPage?: number;
};

export type GitHubInstallation = {
	id: string;
	account: {
		login: string;
		avatarUrl: string;
		type: "user" | "organization";
	};
	repositorySelection: "all" | "selected";
	configureUrl: string;
	suspended: boolean;
	permissions: {
		contents: boolean;
		pullRequests: boolean;
		checks: boolean;
		statuses: boolean;
	};
};

export type InstallationPage = {
	installations: GitHubInstallation[];
	nextPage?: number;
};

export type ValidatedPage<T> =
	| { page: T; etag?: string }
	| { notModified: true; etag?: string };

export type ChannelPage = {
	repository: Repository;
	canEdit: boolean;
	channels: Channel[];
	nextCursor?: string;
	/** Present only for the unfiltered active catalogue, including documents on later pages. */
	unansweredDecisions?: number;
};

export type ChannelDetail = {
	repository: Repository;
	canEdit: boolean;
	canManage: boolean;
	channel: Channel;
};

export type ChannelListOptions = {
	cursor?: string;
	query?: string;
	includeArchived?: boolean;
	signal?: AbortSignal;
};

export type ResearchParentChannel = Pick<
	Channel,
	"id" | "repositoryId" | "repositoryOwner" | "repositoryName" | "title" | "slug"
>;

export type NavigationRepository = Pick<
	Repository,
	"id" | "owner" | "name" | "fullName" | "ownerAvatarUrl" | "permissions"
>;

export type NavigationProject = {
	repositoryId: string;
	repositoryOwner: string;
	repositoryName: string;
	position: number;
	available: boolean;
	repository?: NavigationRepository;
};

export type Navigation = {
	projects: NavigationProject[];
	lastDocumentId?: string;
};

export class ApiError extends Error {
	readonly status: number;

	constructor(message: string, status: number) {
		super(message);
		this.name = "ApiError";
		this.status = status;
	}
}

async function decoded<T>(result: Response): Promise<T> {
	let value: unknown;
	try {
		value = await result.json();
	} catch (error) {
		// A body that isn't JSON, as a 204's empty one, is nothing. A body cut off, by an abort or a
		// dropped connection after the headers came, is that failure: an answer that was never read.
		if (result.ok && !(error instanceof SyntaxError)) throw error;
		value = undefined;
	}
	if (!result.ok) {
		if (result.status === 401 && typeof location !== "undefined") location.reload();
		let refusal = value && typeof value === "object"
			? value as { error?: unknown; message?: unknown }
			: {};
		// A body that didn't fit is told in words for a person; any other refusal by its code, which
		// callers tell apart.
		let message = refusal.error === "invalid-request" && typeof refusal.message === "string"
			? refusal.message
			: typeof refusal.error === "string"
			? refusal.error
			: `request failed (${result.status})`;
		throw new ApiError(message, result.status);
	}
	return value as T;
}

export async function response<T>(path: string, init?: RequestInit): Promise<T> {
	return decoded(await fetch(path, init));
}

async function validatedPage<T>(path: string, ifNoneMatch?: string): Promise<ValidatedPage<T>> {
	let result = await fetch(path, {
		headers: ifNoneMatch ? { "if-none-match": ifNoneMatch } : undefined,
	});
	let etag = result.headers.get("etag") ?? undefined;
	if (result.status === 304) return { notModified: true, ...(etag ? { etag } : {}) };
	return { page: await decoded<T>(result), ...(etag ? { etag } : {}) };
}

export function session(): Promise<Session> {
	return response("/api/session");
}

export function navigation(): Promise<Navigation> {
	return response("/api/navigation");
}

export function addProject(owner: string, repository: string): Promise<NavigationProject> {
	return response("/api/navigation/projects", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ owner, repository }),
	});
}

export function installations(
	page = 1,
	ifNoneMatch?: string,
): Promise<ValidatedPage<InstallationPage>> {
	return validatedPage(`/api/github/installations?page=${page}`, ifNoneMatch);
}

export function installationRepositories(
	installationId: string,
	page = 1,
	ifNoneMatch?: string,
): Promise<ValidatedPage<RepositoryPage>> {
	return validatedPage(
		`/api/github/installations/${encodeURIComponent(installationId)}/repositories?page=${page}`,
		ifNoneMatch,
	);
}

export function channels(
	owner: string,
	repository: string,
	options: ChannelListOptions = {},
): Promise<ChannelPage> {
	let parameters = new URLSearchParams();
	if (options.cursor) parameters.set("cursor", options.cursor);
	if (options.query) parameters.set("query", options.query);
	if (options.includeArchived) parameters.set("includeArchived", "true");
	let suffix = parameters.size ? `?${parameters}` : "";
	return response(
		`/api/repositories/${encodeURIComponent(owner)}/${
			encodeURIComponent(repository)
		}/channels${suffix}`,
		{ signal: options.signal },
	);
}

/**
 * Makes a document in a repository, named `title` or a generated name, its machine on `os` or the
 * pool's default; its OS can change until its first message.
 */
export function createChannel(
	owner: string,
	repository: string,
	title?: string,
	os?: "linux" | "windows",
): Promise<ChannelDetail> {
	return response(
		`/api/repositories/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/channels`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			// What is undefined is left out.
			body: JSON.stringify({ title, os }),
		},
	);
}

export function channel(id: string, signal?: AbortSignal): Promise<ChannelDetail> {
	return response(`/api/channels/${encodeURIComponent(id)}`, { signal });
}

export function document(
	owner: string,
	repository: string,
	slug: string,
	signal?: AbortSignal,
): Promise<ChannelDetail> {
	return response(
		`/api/repositories/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/documents/${
			encodeURIComponent(slug)
		}`,
		{ signal },
	);
}

export function visitDocument(documentId: string): Promise<void> {
	return response("/api/navigation", {
		method: "PATCH",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ documentId }),
		keepalive: true,
	});
}

export function renameChannel(id: string, title: string): Promise<ChannelDetail> {
	return response(`/api/channels/${encodeURIComponent(id)}`, {
		method: "PATCH",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ title }),
	});
}

/** Turns the document's Full width on or off for everyone who reads it. */
export function setDocumentFullWidth(id: string, fullWidth: boolean): Promise<ChannelDetail> {
	return response(`/api/channels/${encodeURIComponent(id)}`, {
		method: "PATCH",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ fullWidth }),
	});
}

/** The repository's active-catalogue decision total read after the document moved. */
export type ArchiveTransition = ChannelDetail & { unansweredDecisions: number };

export function archiveChannel(id: string): Promise<ArchiveTransition> {
	return response(`/api/channels/${encodeURIComponent(id)}/archive`, { method: "POST" });
}

export function restoreChannel(id: string): Promise<ArchiveTransition> {
	return response(`/api/channels/${encodeURIComponent(id)}/restore`, { method: "POST" });
}

export function deleteChannel(id: string): Promise<void> {
	return response(`/api/channels/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function resetAgent(id: string): Promise<void> {
	let result = await fetch(`/api/channels/${encodeURIComponent(id)}/agent/reset`, {
		method: "POST",
	});
	if (!result.ok) throw new ApiError(`agent reset failed (${result.status})`, result.status);
}

/**
 * How long signing out is asked for while the server answers it can't make it last yet: as long as
 * a writer's takeover can take, its lease's safety margin with room to spare. Never sooner than a
 * quarter second apart, nor more than 40 times: every try of a once-a-second Retry-After, with room.
 */
const LOGOUT_WINDOW_MS = 30_000;
const LOGOUT_TRIES = 40;

/**
 * How a sign-out ended: `signed-out` once a server answered that it did. Signing out everywhere can
 * also end `unconfirmed`: asked again after a server couldn't answer, it found this browser's
 * sign-in already ended, which the first try may have done along with the others, or may not.
 */
export type LogoutOutcome = "signed-out" | "unconfirmed";

/**
 * Signs out of this browser, or with `everywhere` ends every sign-in of the person, with every app
 * they approved and the work resting on their sign-in. A 503 is a server that can't make the sign-out
 * last yet, as one handing over to the next: `onWait` hears how long until it is asked again, after
 * the wait it names (Retry-After) or a growing one, until `LOGOUT_WINDOW_MS` is up, the last wait cut
 * to what is left of it, and this resolves only once a server signed out, so nothing says signed out
 * before one did. Woken past the window, as by a computer that slept, it asks no more: a sign-in made
 * since in another tab stays. Signing out everywhere from a browser whose sign-in has ended is
 * refused (401), since it can't say whose; after a 503, or `retried`, that is `unconfirmed` instead.
 */
export async function logout(
	{ as, everywhere = false, onWait, retried = false }: {
		/**
		 * Who confirmed signing out everywhere (their user id): a server finding this browser signed
		 * in to another account by then signs nobody out (409).
		 */
		as?: string;
		everywhere?: boolean;
		onWait?: (milliseconds: number) => void;
		/** An earlier sign-out everywhere may have reached a server, as one that failed to answer. */
		retried?: boolean;
	} = {},
): Promise<LogoutOutcome> {
	let deadline = Date.now() + LOGOUT_WINDOW_MS;
	for (let attempt = 1;; attempt++) {
		let result = await fetch(
			everywhere
				? `/auth/logout?everywhere=1${as === undefined ? "" : `&as=${encodeURIComponent(as)}`}`
				: "/auth/logout",
			{ method: "POST" },
		);
		// Signing out everywhere is done only on a server's own answer that it did (204).
		if (everywhere ? result.status === 204 : result.ok) return "signed-out";
		if (everywhere && result.status === 401 && (attempt > 1 || retried)) return "unconfirmed";
		let named = Number(result.headers.get("retry-after") || Number.NaN);
		let wait = Math.max(
			250,
			Math.min(8_000, named >= 0 ? named * 1_000 : 500 * 2 ** (attempt - 1)),
		);
		let failed = new ApiError(`logout failed (${result.status})`, result.status);
		let left = deadline - Date.now();
		if (result.status !== 503 || attempt >= LOGOUT_TRIES || left <= 0) throw failed;
		onWait?.(Math.min(wait, left));
		await new Promise(resolve => setTimeout(resolve, Math.min(wait, left)));
		if (Date.now() > deadline + 1_000) throw failed;
	}
}
