import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mcpTokenFile } from "./mcp-token";

/** A Chopin whose mcp-token route answers the nth request with `answer(n)`. */
function chopin(answer: (n: number) => Response) {
	let asked = 0;
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => answer(++asked),
	});
	return {
		url: `http://127.0.0.1:${server.port}`,
		asked: () => asked,
		stop: () => server.stop(true),
	};
}

let minted = (n: number, lifeMs = 3_600_000) =>
	Response.json({ token: `chopin_mcp_${n}`, expiresAt: Date.now() + lifeMs });

async function waitFor(check: () => boolean | Promise<boolean>) {
	for (let i = 0; i < 300 && !await check(); i++) await Bun.sleep(10);
}

test("a run's token Chopin refuses for now is asked for again, and its tools come back with the next one", async () => {
	// The first token is due for renewal halfway through its second; the one after it lasts.
	let server = chopin(n =>
		n === 2
			? Response.json({ error: "forbidden", message: "not now" }, { status: 403 })
			: minted(n, n === 1 ? 1000 : 3_600_000)
	);
	let folder = await mkdtemp(join(tmpdir(), "chopin-mcp-refused-"));
	let file = join(folder, "mcp");
	try {
		let tokens = await mcpTokenFile({
			url: server.url,
			machine: "machine",
			file,
			credential: { run: "run" },
			scheduled: true,
			renewBeforeMs: 600,
			refusedRetryMs: 100,
		});
		await waitFor(() => server.asked() >= 2);
		// The token held still works until it expires, so the tools keep working meanwhile.
		expect((await readFile(file, "utf8")).trim()).toBe("chopin_mcp_1");
		await waitFor(() => server.asked() >= 3);
		await waitFor(async () =>
			existsSync(file) && (await readFile(file, "utf8")).trim() === "chopin_mcp_3"
		);
		expect((await readFile(file, "utf8")).trim()).toBe("chopin_mcp_3");
		await tokens.stop();
	} finally {
		server.stop();
		await rm(folder, { recursive: true, force: true });
	}
});

test("a run's token Chopin refuses because the run is over is never asked for again", async () => {
	let server = chopin(n =>
		n === 1
			? minted(n, 100)
			: Response.json({ error: "run-unknown", message: "over" }, { status: 409 })
	);
	let folder = await mkdtemp(join(tmpdir(), "chopin-mcp-over-"));
	let file = join(folder, "mcp");
	try {
		let tokens = await mcpTokenFile({
			url: server.url,
			machine: "machine",
			file,
			credential: { run: "run" },
			scheduled: true,
			renewBeforeMs: 80,
			refusedRetryMs: 30,
		});
		await waitFor(() => server.asked() >= 2);
		await Bun.sleep(200);
		expect(server.asked()).toBe(2);
		expect(existsSync(file)).toBe(false);
		await tokens.stop();
	} finally {
		server.stop();
		await rm(folder, { recursive: true, force: true });
	}
});

test("a run's token for Chopin's tools is taken away the moment it expires without a renewal, however long until the next try", async () => {
	let server = chopin(n => n === 1 ? minted(n, 250) : new Response("unavailable", { status: 503 }));
	let folder = await mkdtemp(join(tmpdir(), "chopin-mcp-expiry-"));
	let file = join(folder, "mcp");
	try {
		let tokens = await mcpTokenFile({
			url: server.url,
			machine: "machine",
			file,
			credential: { run: "run" },
			scheduled: true,
			renewBeforeMs: 200,
			retryMs: 5_000,
		});
		await waitFor(() => server.asked() >= 2);
		expect(existsSync(file)).toBe(true);
		await Bun.sleep(250);
		// Expired, with the next try seconds away: nothing reaches Chopin's tools with it meanwhile.
		expect(existsSync(file)).toBe(false);
		await tokens.stop();
	} finally {
		server.stop();
		await rm(folder, { recursive: true, force: true });
	}
});

test("a run's token for Chopin's tools that arrives already expired, as when clocks disagree, is not asked for again at once", async () => {
	let server = chopin(n => minted(n, n === 1 ? 100 : -60_000));
	let folder = await mkdtemp(join(tmpdir(), "chopin-mcp-skew-"));
	let file = join(folder, "mcp");
	try {
		let tokens = await mcpTokenFile({
			url: server.url,
			machine: "machine",
			file,
			credential: { run: "run" },
			scheduled: true,
			renewBeforeMs: 100,
			retryMs: 50,
		});
		await Bun.sleep(400);
		// The first renewal comes at about 50 ms; after it, none sooner than 50 ms apart.
		expect(server.asked()).toBeGreaterThanOrEqual(2);
		expect(server.asked()).toBeLessThanOrEqual(10);
		await tokens.stop();
	} finally {
		server.stop();
		await rm(folder, { recursive: true, force: true });
	}
});
