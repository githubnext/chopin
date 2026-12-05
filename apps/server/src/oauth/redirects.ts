/** A redirect URI a client registers: long enough for any app, short enough to carry in its ID. */
const MAX_REDIRECT_LENGTH = 255;
const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);

/** `value` as a URL, or nothing when it isn't one. */
export function parsed(value: string): URL | undefined {
	try {
		return new URL(value);
	} catch {
		return undefined;
	}
}

export function loopback(url: URL): boolean {
	return url.protocol === "http:" && LOOPBACK.has(url.hostname);
}

/** Why `uri` can't be a redirect URI, or undefined when it can: HTTPS, or HTTP to loopback. */
export function redirectProblem(uri: string): string | undefined {
	if (uri.length > MAX_REDIRECT_LENGTH) return "is too long";
	// Exactly what will be compared later: no space, control character or anything a URL parser
	// would quietly change.
	if (!/^[\x21-\x7e]+$/.test(uri)) return "has spaces or characters a URL can't hold as typed";
	let url = parsed(uri);
	if (!url) return "isn't a URL";
	if (url.hash || uri.includes("#")) return "has a fragment";
	if (url.username || url.password) return "has a user name or password";
	if (url.protocol !== "https:" && !loopback(url)) return "must use HTTPS or a loopback address";
	return undefined;
}

/**
 * Whether `presented` is the registered redirect URI: the same string, or for a loopback
 * address the same in all but its port, as native apps pick a free port each time (RFC 8252).
 */
export function redirectMatches(registered: string, presented: string): boolean {
	if (registered === presented) return true;
	if (!/^[\x21-\x7e]+$/.test(presented)) return false;
	let expected = parsed(registered);
	let actual = parsed(presented);
	if (!expected || !actual || !loopback(expected) || actual.href !== presented) return false;
	return actual.protocol === expected.protocol
		&& actual.hostname === expected.hostname
		&& actual.pathname === expected.pathname
		&& actual.search === expected.search
		&& !actual.hash && !actual.username && !actual.password;
}
