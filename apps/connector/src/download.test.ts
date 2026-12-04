import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { downloadChecked, fetchBytes, fetchTo } from "./download";
import { fetches } from "./testing/fetches";

let scratch = mkdtempSync(join(tmpdir(), "chopin-download-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

let sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** A server whose every answer `answer` makes, and the paths it was asked for. */
function serve(answer: (path: string) => Response | Promise<Response>) {
	let asked: string[] = [];
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: request => {
			let path = new URL(request.url).pathname;
			asked.push(path);
			return answer(path);
		},
	});
	return { url: (path: string) => `http://127.0.0.1:${server.port}${path}`, asked, server };
}

/** An answer that sends `first`, then nothing more, its connection left open. */
function stalled(first: string, cancelled?: () => void) {
	return new Response(
		new ReadableStream({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(first));
			},
			cancel: () => cancelled?.(),
		}),
	);
}

test("a download its server never answers says which URL it couldn't download, and why", async () => {
	let { url, server } = serve(() => new Response("deb"));
	let path = join(scratch, "example.deb");
	await fetchTo(url("/pool/main/e/example/example_1_amd64.deb"), path);
	expect(readFileSync(path, "utf8")).toBe("deb");
	await server.stop(true);
	let failed = await fetchTo(url("/x.deb"), join(scratch, "unanswered.deb")).then(
		() => "downloaded",
		(error: Error) => error.message,
	);
	// An image's build says it as it stops, beside the other sources it tried.
	expect(failed).toStartWith(`Couldn't download ${url("/x.deb")} (`);
	expect(failed).toContain("Unable to connect");
	expect(existsSync(join(scratch, "unanswered.deb"))).toBe(false);
});

test("a download whose server takes its request and never answers gives up at its deadline, saying so", async () => {
	let { url, asked, server } = serve(() => new Promise<Response>(() => {}));
	let path = join(scratch, "silent.deb");
	try {
		let failed = await fetchTo(url("/git.deb"), path, { limits: { answerMs: 200, idleMs: 60_000 } })
			.then(() => "downloaded", (error: Error) => error.message);
		expect(asked).toEqual(["/git.deb"]);
		expect(failed).toBe(`Couldn't download ${url("/git.deb")} (no answer within 0.2 s).`);
		expect(existsSync(path)).toBe(false);
	} finally {
		await server.stop(true);
	}
});

test("a download whose answer stops coming partway gives up once nothing comes for its deadline, and leaves nothing of it", async () => {
	let { url, server } = serve(() => stalled("the first part"));
	let path = join(scratch, "stalled.deb");
	try {
		let failed = await fetchTo(url("/git.deb"), path, { limits: { answerMs: 60_000, idleMs: 200 } })
			.then(() => "downloaded", (error: Error) => error.message);
		expect(failed).toBe(
			`Couldn't download ${url("/git.deb")} (nothing came for 0.2 s after its first 14 bytes).`,
		);
		expect(existsSync(path)).toBe(false);
	} finally {
		await server.stop(true);
	}
});

test("a download whose file can't be written lets its answer go at once, rather than hold it open", async () => {
	let cancelled = Promise.withResolvers<void>();
	let { url, server } = serve(() => stalled("the first part", cancelled.resolve));
	try {
		let failed = await fetchTo(url("/git.deb"), join(scratch, "no-such-folder", "git.deb")).then(
			() => "downloaded",
			(error: Error) => error.message,
		);
		expect(failed).toStartWith(`Couldn't download ${url("/git.deb")} (`);
		expect(failed).toContain("ENOENT");
		// The server hears the answer let go, long before any deadline would have.
		await cancelled.promise;
	} finally {
		await server.stop(true);
	}
});

test("what is read rather than kept, as a release list, is bounded the same way", async () => {
	let { url, server } = serve(path => path === "/list" ? new Response("[1,2]") : stalled("[1,"));
	try {
		expect(new TextDecoder().decode(await fetchBytes(url("/list")))).toBe("[1,2]");
		let failed = await fetchBytes(url("/stalled"), { limits: { answerMs: 60_000, idleMs: 200 } })
			.then(() => "read", (error: Error) => error.message);
		expect(failed).toBe(
			`Couldn't download ${url("/stalled")} (nothing came for 0.2 s after its first 3 bytes).`,
		);
	} finally {
		await server.stop(true);
	}
});

test("a download that follows redirects only to https refuses one to plain http, and fetches nothing from it", async () => {
	let { url, asked, server } = serve(path =>
		path === "/release"
			? new Response(null, { status: 302, headers: { location: "/elsewhere" } })
			: new Response("binary")
	);
	try {
		let failed = await fetchBytes(url("/release"), { httpsOnly: true }).then(
			() => "read",
			(error: Error) => error.message,
		);
		expect(failed).toBe(
			`${url("/release")} was redirected to ${
				url("/elsewhere")
			}, which is not HTTPS. Refusing to use it.`,
		);
		expect(asked).toEqual(["/release"]);
	} finally {
		await server.stop(true);
	}
});

test("a pinned file comes from the next source when one stalls, and is checked against its SHA-256", async () => {
	let { url, asked, server } = serve(path =>
		path === "/archive/git.deb"
			? new Promise<Response>(() => {})
			: path === "/launchpad/git.deb"
			? stalled("the start of git")
			: new Response("git")
	);
	let path = join(scratch, "pinned.deb");
	try {
		await downloadChecked(
			[url("/archive/git.deb"), url("/launchpad/git.deb"), url("/snapshot/git.deb")],
			path,
			sha256("git"),
			{ limits: { answerMs: 200, idleMs: 200 } },
		);
		expect(readFileSync(path, "utf8")).toBe("git");
		expect(asked).toEqual(["/archive/git.deb", "/launchpad/git.deb", "/snapshot/git.deb"]);
	} finally {
		await server.stop(true);
	}
});

test("a source whose file isn't the pinned one isn't asked again, and the failure says what each source did", async () => {
	let { url, asked, server } = serve(path =>
		path === "/wrong.deb" ? new Response("not git") : new Response(null, { status: 503 })
	);
	let path = join(scratch, "unpinned.deb");
	try {
		let failed = await downloadChecked(
			[url("/wrong.deb"), url("/busy.deb")],
			path,
			sha256("git"),
			{ rounds: 2, waitMs: 1 },
		).then(() => "downloaded", (error: Error) => error.message);
		expect(failed).toBe(
			`${url("/wrong.deb")} isn't the one this chopin pins: its SHA-256 is ${sha256("not git")}. `
				+ `Couldn't download ${url("/busy.deb")} (503).`,
		);
		// The busy one is asked again a moment later; the one with another file, never.
		expect(asked).toEqual(["/wrong.deb", "/busy.deb", "/busy.deb"]);
		expect(existsSync(path)).toBe(false);
	} finally {
		await server.stop(true);
	}
});

/** chopin's own TypeScript under `folder`, however deep: not its tests, nor what they stand in with. */
function sources(folder: string): string[] {
	return readdirSync(folder, { withFileTypes: true }).flatMap(entry => {
		let path = join(folder, entry.name);
		if (entry.isDirectory()) return entry.name === "testing" ? [] : sources(path);
		return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
	});
}

/**
 * The requests chopin makes with `fetch` itself rather than through download.ts, none a download:
 * those to Chopin's or GitHub's API, each bounded by its caller's signal or its own timeout, and the
 * AI relay's, which passes an agent's model request on to Chopin's AI proxy and its answer back
 * as it streams (a model can pause for minutes while it reasons). By file, and the function the
 * file declares that makes it.
 */
const REQUESTS = new Set([
	"ai-relay.ts startAiRelay",
	"github-token.ts revokeGitHubToken",
	"machine.ts post",
	"machine.ts plannerAiManaged",
	"machine.ts takes",
	"mcp.ts remote",
	"status.ts check",
]);

test(
	"every download chopin makes goes through download.ts: nothing else in its source reaches fetch but its listed API requests",
	() => {
		let found = sources(import.meta.dir).flatMap(path => {
			let file = relative(import.meta.dir, path);
			if (file === "download.ts") return [];
			return fetches(readFileSync(path, "utf8"))
				.filter(use => !REQUESTS.has(`${file} ${use.in}`))
				.map(use => `${file}:${use.line} (in ${use.in ?? "the module"})`);
		});
		expect(found).toEqual([]);
	},
	60_000,
);

test("the scan finds fetch however it is reached, and nothing else of that name", () => {
	let found = (source: string) => fetches(source).map(use => `${use.in ?? "-"}:${use.line}`);
	expect(found("async function get(url) {\n\treturn await fetch(url);\n}")).toEqual(["get:2"]);
	expect(found("let load = async url => globalThis.fetch(url);")).toEqual(["load:1"]);
	expect(found('let load = url => globalThis["fetch"](url);')).toEqual(["load:1"]);
	expect(found("export const get = fetch;")).toEqual(["get:1"]);
	expect(found("export default { download: fetch };")).toEqual(["-:1"]);
	expect(found("class Mirror {\n\tget(url: string) {\n\t\treturn fetch(url);\n\t}\n}")).toEqual([
		"Mirror:3",
	]);
	// A server's handler, another object's method and a key are not the global fetch.
	expect(found("Bun.serve({ async fetch(request) { return new Response(); } });")).toEqual([]);
	expect(found("let answer = server.fetch(request);")).toEqual([]);
	expect(found("let options = { fetch: async (url: string) => url };")).toEqual([]);
	expect(found("type Fetch = typeof fetch;")).toEqual([]);
});
