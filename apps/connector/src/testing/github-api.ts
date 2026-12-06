/**
 * Runs `use` with GitHub's API answered by `answer` on a loopback server: every request to
 * api.github.com goes there instead, through the real fetch with its own options.
 */
export async function withGitHubApi(
	answer: (request: Request) => Response,
	use: () => Promise<void>,
) {
	let server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: answer });
	let real = globalThis.fetch;
	globalThis.fetch = Object.assign(
		(input: string | URL | Request, init?: RequestInit) =>
			real(String(input).replace("https://api.github.com", server.url.origin), init),
		real,
	);
	try {
		await use();
	} finally {
		globalThis.fetch = real;
		await server.stop(true);
	}
}

/** GitHub's API answering a revocation with a redirect to a place that says the token is unknown. */
export function redirectedRevocation(asked: string[] = []) {
	return (request: Request) => {
		let path = new URL(request.url).pathname;
		asked.push(`${request.method} ${path}`);
		return path === "/installation/token"
			? new Response(null, { status: 307, headers: { location: "/elsewhere" } })
			: new Response(null, { status: 401 });
	};
}
