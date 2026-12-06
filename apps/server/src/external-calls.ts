/**
 * The calls Chopin makes that can't be undone and act on authority it holds: GitHub rotating a
 * sign-in's refresh token, an AI provider rotating a sign-in's, and the machine store's database
 * server setting a launch's login. Each goes out only through `whileStill`, as its very last step,
 * so nothing that landed while earlier steps waited (this process losing the writer lease, a
 * sign-out, a disconnect, another process's rotation or renewal) lets it go out on authority that
 * ended or on a token or record that is no longer the one this attempt read.
 */

/** Every such call, by name. A test holds each raw call in the server's sources to one of these. */
export const EXTERNAL_CALLS = [
	"github-refresh",
	"github-refresh-to-revoke",
	"ai-renewal",
	"repository-login",
] as const;
export type ExternalCall = (typeof EXTERNAL_CALLS)[number];

/** What `whileStill` answers, having sent nothing, when the authority it checked had changed. */
export const SUPERSEDED = Symbol("superseded");

/** What must still hold for an external call to go out. */
export type Authority = {
	/**
	 * Read again from storage first: whether the stored token or record is still the one this
	 * attempt read (its revision, generation or bytes).
	 */
	stored?: () => Promise<boolean>;
	/** This process still holds the writer lease, and still makes this kind of call. */
	writer: () => boolean;
	/** The sign-in, connection or launch is still live, and still the one this attempt holds. */
	current: () => boolean;
};

/**
 * Makes `call` only if `authority` still holds after every wait before it: `stored` is read, then
 * `writer` and `current` are checked with nothing awaited between them and `call` going out.
 * Otherwise nothing is sent, and it answers `SUPERSEDED`. The name says which external call this is.
 */
export async function whileStill<T>(
	_name: ExternalCall,
	authority: Authority,
	call: () => Promise<T>,
): Promise<T | typeof SUPERSEDED> {
	if (authority.stored && !await authority.stored()) return SUPERSEDED;
	if (!authority.writer() || !authority.current()) return SUPERSEDED;
	return call();
}
