/** Text for an HTML page, with every character that could start markup escaped. */
export function escaped(value: string): string {
	return value.replace(
		/[&<>"']/g,
		character =>
			({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!,
	);
}

const STYLE = `
:root { color-scheme: light dark; --ink: #1f2328; --muted: #59636e; --line: #d1d9e0; --page: #f6f8fa;
	--card: #ffffff; --accent: #1f6feb; --accent-ink: #ffffff; --warn: #9a6700; }
@media (prefers-color-scheme: dark) { :root { --ink: #f0f6fc; --muted: #9198a1; --line: #3d444d;
	--page: #0d1117; --card: #151b23; --accent: #4493f8; --accent-ink: #0d1117; --warn: #d29922; } }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
	background: var(--page); color: var(--ink);
	font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; }
main { width: 100%; max-width: 460px; background: var(--card); border: 1px solid var(--line);
	border-radius: 12px; padding: 28px; }
h1 { font-size: 20px; line-height: 1.3; margin: 0 0 12px; }
p { margin: 0 0 12px; }
ul { margin: 0 0 16px; padding-left: 20px; }
li { margin: 4px 0; }
.muted { color: var(--muted); font-size: 13px; }
.warn { color: var(--warn); font-size: 13px; }
form { display: flex; gap: 8px; justify-content: flex-end; margin-top: 20px; }
form.stacked { flex-direction: column; align-items: stretch; }
label { font-size: 13px; color: var(--muted); }
input { font: inherit; font-size: 18px; letter-spacing: 0.12em; text-transform: uppercase; padding: 8px 12px;
	border-radius: 6px; border: 1px solid var(--line); background: transparent; color: var(--ink); }
input:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
button { font: inherit; padding: 8px 16px; border-radius: 6px; border: 1px solid var(--line);
	background: transparent; color: var(--ink); cursor: pointer; }
button.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); }
button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
`;

/**
 * A page of Chopin's own sign-in screens: it runs no script, loads nothing, and can't be framed.
 * `formTargets` are the origins its form may post to and be redirected to.
 */
export function page(
	title: string,
	body: string,
	status = 200,
	formTargets: string[] = [],
): Response {
	let html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="${formTargets.length ? "same-origin" : "no-referrer"}">
<title>${escaped(title)}</title>
<style>${STYLE}</style>
</head>
<body><main>${body}</main></body>
</html>`;
	let forms = ["'self'", ...formTargets].join(" ");
	return new Response(html, {
		status,
		headers: {
			"cache-control": "no-store",
			"content-type": "text/html; charset=utf-8",
			"content-security-policy":
				`default-src 'none'; style-src 'unsafe-inline'; form-action ${forms}; frame-ancestors 'none'; base-uri 'none'`,
			// A page with a form keeps the referrer to Chopin itself, so its post carries an Origin
			// Chopin can check: under no-referrer a browser sends `Origin: null` with a form post.
			"referrer-policy": formTargets.length ? "same-origin" : "no-referrer",
			"x-content-type-options": "nosniff",
			"x-frame-options": "DENY",
		},
	});
}

/** A page saying why a sign-in request stopped, with nothing to do on it but go back. */
export function problem(title: string, detail: string, status = 400): Response {
	return page(title, `<h1>${escaped(title)}</h1><p>${escaped(detail)}</p>`, status);
}
