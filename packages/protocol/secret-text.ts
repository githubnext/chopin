/**
 * The shapes a credential takes in text, which Chopin and its connector both mask wherever text may
 * reach a person, a log or a terminal: one pattern, so what one side masks the other does too.
 */

/**
 * A token by its shape: GitHub's (`gh*_`, `github_pat_`), Chopin's own (`chopin_*_`, its OAuth tokens and codes included), an API key
 * (`sk-`), a Slack token, a JWT, or what follows `Bearer`, as RFC 6750 spells a token. Group 1 is
 * the `Bearer ` before one, which a mask keeps.
 */
export const SECRET_TOKEN =
	/\b(?:gh[opsur]_|github_pat_|chopin_(?:[kmpr]|pk|ps|sc|mcp2?|git|launch|ai2?|at|rt|ac)_|sk-)[A-Za-z0-9_-]{8,}|\bxox[abposr]-[A-Za-z0-9-]{10,}|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*|\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;

/** The userinfo of a URL, `scheme://user:password@`, which can hold a password or a token. */
export const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi;

/** `text` with every URL's userinfo and every token-shaped string masked as `[redacted]`. */
export function maskedTokens(text: string): string {
	return text
		.replace(URL_USERINFO, "$1[redacted]@")
		.replace(SECRET_TOKEN, (_match, bearer?: string) => `${bearer ?? ""}[redacted]`);
}
