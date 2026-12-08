import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forgetExchanges } from "./machine";
import { mcpTokenFile, memoryMcpToken } from "./mcp-token";
import { busyRemoving } from "./testing/busy-files";
import { removals } from "./testing/removals";

/**
 * A Chopin whose mcp-token route answers the nth request with `answer(n)`, and that has no token
 * exchange: it serves no authorization server metadata.
 */
function chopin(answer: (n: number) => Response) {
	let asked = 0;
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: request =>
			new URL(request.url).pathname === "/.well-known/oauth-authorization-server"
				? new Response(null, { status: 404 })
				: answer(++asked),
	});
	return {
		url: `http://127.0.0.1:${server.port}`,
		asked: () => asked,
		stop: () => server.stop(true),
	};
}

// What a Chopin's metadata said of token exchange is kept by its URL, and these Chopins, which take none, can be
// given the port of one in an earlier test or file that took it: each test starts and ends with nothing learned.
beforeEach(() => forgetExchanges());
afterEach(() => forgetExchanges());

let minted = (n: number, lifeMs = 3_600_000) =>
	Response.json({ token: `chopin_mcp_${n}`, expiresAt: Date.now() + lifeMs });

async function waitFor(check: () => boolean | Promise<boolean>) {
	for (let i = 0; i < 300 && !await check(); i++) await Bun.sleep(10);
}

/** What `file` holds, or nothing once it is gone. */
let holding = (file: string) => readFile(file, "utf8").then(text => text.trim(), () => "");

test("a run's token Chopin refuses for now is asked for again, and its tools come back with the next one", async () => {
	// The first token is due for renewal halfway through its second, its life starting as Chopin
	// hands it out; the one after it lasts.
	let expiresAt = 0;
	let server = chopin(n =>
		n === 2
			? Response.json({ error: "forbidden", message: "not now" }, { status: 403 })
			: n === 1
			? Response.json({ token: "chopin_mcp_1", expiresAt: expiresAt = Date.now() + 1000 })
			: minted(n)
	);
	let folder = await mkdtemp(join(tmpdir(), "chopin-mcp-refused-"));
	let file = join(folder, "mcp");
	let removed = removals(file);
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
		await waitFor(async () => await holding(file) === "chopin_mcp_3");
		expect(await holding(file)).toBe("chopin_mcp_3");
		expect(server.asked()).toBe(3);
		// The token held still worked until it expired, so the tools kept working meanwhile.
		expect(removed.before(expiresAt)).toEqual([]);
		removed.restore();
		await tokens.stop();
	} finally {
		removed.restore();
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
		await waitFor(() => server.asked() >= 2 && !existsSync(file));
		expect(existsSync(file)).toBe(false);
		await Bun.sleep(200);
		expect(server.asked()).toBe(2);
		await tokens.stop();
	} finally {
		server.stop();
		await rm(folder, { recursive: true, force: true });
	}
});

test("a run's token for Chopin's tools is taken away the moment it expires without a renewal, however long until the next try", async () => {
	// Its life starts as Chopin hands it out.
	let expiresAt = 0;
	let server = chopin(n =>
		n === 1
			? Response.json({ token: "chopin_mcp_1", expiresAt: expiresAt = Date.now() + 250 })
			: new Response("unavailable", { status: 503 })
	);
	let folder = await mkdtemp(join(tmpdir(), "chopin-mcp-expiry-"));
	let file = join(folder, "mcp");
	let removed = removals(file);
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
		await waitFor(() => !existsSync(file));
		// Expired, with the next try seconds away: nothing reaches Chopin's tools with it meanwhile.
		expect(existsSync(file)).toBe(false);
		expect(server.asked()).toBeLessThanOrEqual(2);
		// Its renewal failed, and it stayed until it expired.
		expect(removed.asked.map(({ path }) => path)).toContain(file);
		expect(removed.before(expiresAt)).toEqual([]);
		removed.restore();
		await tokens.stop();
	} finally {
		removed.restore();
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

test("a run's token file that can't be removed, as it expires or once the run is over, is said and left, and renewing goes on", async () => {
	let folder = await mkdtemp(join(tmpdir(), "chopin-mcp-busy-"));
	let file = join(folder, "mcp");
	let ended = join(folder, "ended");
	let busy = busyRemoving(file, ended);
	// Chopin is out of reach until the first token has expired and its removal was refused, then
	// renews it: the expiry is never raced by the renewal.
	let expired = () => busy.said.some(line => line.includes(file));
	let expiring = chopin(n =>
		n === 1
			? minted(n, 250)
			: expired()
			? minted(3)
			: new Response("unavailable", { status: 503 })
	);
	let over = chopin(n =>
		n === 1
			? minted(n, 100)
			: Response.json({ error: "run-unknown", message: "over" }, { status: 409 })
	);
	try {
		let tokens = await mcpTokenFile({
			url: expiring.url,
			machine: "machine",
			file,
			credential: { run: "run" },
			scheduled: true,
			renewBeforeMs: 200,
			retryMs: 400,
		});
		let stopped = await mcpTokenFile({
			url: over.url,
			machine: "machine",
			file: ended,
			credential: { run: "run" },
			scheduled: true,
			renewBeforeMs: 80,
			refusedRetryMs: 30,
		});
		// Its expiry can't take it away: said, and the next renewal writes its successor.
		await waitFor(async () => (await readFile(file, "utf8")).trim() === "chopin_mcp_3");
		expect((await readFile(file, "utf8")).trim()).toBe("chopin_mcp_3");
		expect(busy.said).toContain(
			`chopin couldn't remove ${file} (EBUSY: resource busy or locked, rm '${file}'), and left it.`,
		);
		// The run is over: its token stays where it couldn't be removed, said, and nothing is asked again.
		await waitFor(() => busy.said.some(line => line.includes(ended)));
		await Bun.sleep(100);
		expect(over.asked()).toBe(2);
		expect(busy.said).toContain(
			`chopin couldn't remove ${ended} (EBUSY: resource busy or locked, rm '${ended}'), and left it.`,
		);
		busy.restore();
		await tokens.stop();
		await stopped.stop();
	} finally {
		busy.restore();
		expiring.stop();
		over.stop();
		await rm(folder, { recursive: true, force: true });
	}
});

test("memoryMcpToken keeps real MCP tokens only in memory, writes only the stand-in file, renews, clears on expiry/over, and fails closed on initial refusal", async () => {
	let failing = chopin(() => Response.json({ error: "forbidden", message: "no" }, { status: 403 }));
	let failFolder = await mkdtemp(join(tmpdir(), "chopin-mcp-mem-fail-"));
	let failFile = join(failFolder, "mcp");
	try {
		await expect(memoryMcpToken({
			url: failing.url,
			machine: "machine",
			credential: { run: "run" },
			scheduled: true,
			standIn: {
				file: failFile,
				contents: '{"url":"http://127.0.0.1:9/k/mcp","token":"standin"}\n',
			},
		})).rejects.toThrow();
		expect(existsSync(failFile)).toBe(false);
	} finally {
		failing.stop();
		await rm(failFolder, { recursive: true, force: true });
	}

	let server = chopin(n =>
		n === 1
			? minted(1, 200)
			: n === 2
			? minted(2, 3_600_000)
			: Response.json({ error: "run-unknown", message: "over" }, { status: 409 })
	);
	let folder = await mkdtemp(join(tmpdir(), "chopin-mcp-mem-"));
	let file = join(folder, "mcp");
	let standInBody =
		'{"url":"http://127.0.0.1:9/abcdefghijklmnop/mcp","token":"chopin_relay_mcp_standin"}\n';
	try {
		let tokens = await memoryMcpToken({
			url: server.url,
			machine: "machine",
			credential: { run: "run" },
			scheduled: true,
			renewBeforeMs: 160,
			retryMs: 30,
			floorMs: 10,
			standIn: { file, contents: standInBody },
		});
		expect(tokens.current()?.token).toBe("chopin_mcp_1");
		expect(await readFile(file, "utf8")).toBe(standInBody);
		expect(await readFile(file, "utf8")).not.toContain("chopin_mcp_1");

		// Scheduled renewal updates memory only; file keeps the stand-in
		await waitFor(() => tokens.current()?.token === "chopin_mcp_2");
		expect(tokens.current()?.token).toBe("chopin_mcp_2");
		expect(await readFile(file, "utf8")).toBe(standInBody);
		expect(await readFile(file, "utf8")).not.toContain("chopin_mcp_2");

		// On-demand refresh that gets OVER clears memory AND deletes stand-in file
		let afterOver = await tokens.refresh();
		expect(afterOver).toBeUndefined();
		expect(tokens.current()).toBeUndefined();
		expect(existsSync(file)).toBe(false);
		expect(tokens.secrets()).toEqual(["chopin_mcp_1", "chopin_mcp_2"]);
		await tokens.stop();
	} finally {
		server.stop();
		await rm(folder, { recursive: true, force: true });
	}
});

test("memoryMcpToken cleans up sidecar temp files on rename failure and preserves an already-published proxy sidecar when a renewal write fails", async () => {
	// 1. Initial sidecar rename failure (EISDIR at <file>.proxy): startup rejects, no temp file or stand-in left behind.
	let failServer = chopin(() => minted(1, 3_600_000));
	let failFolder = await mkdtemp(join(tmpdir(), "chopin-mcp-sidecar-err-"));
	let failFile = join(failFolder, "mcp");
	let standInBody =
		'{"url":"http://host.chopin.internal:9/abcdefghijklmnop/mcp","token":"chopin_relay_mcp_standin"}\n';
	try {
		await mkdir(`${failFile}.proxy`);
		await expect(
			memoryMcpToken({
				url: failServer.url,
				machine: "machine",
				credential: { run: "run" },
				scheduled: false,
				standIn: { file: failFile, contents: standInBody, proxy: "http://10.0.2.2:41343" },
			}),
		).rejects.toThrow();
		expect(existsSync(failFile)).toBe(false);
		let leftover = (await readdir(failFolder)).filter(name => name.endsWith(".tmp"));
		expect(leftover).toEqual([]);
	} finally {
		failServer.stop();
		await rm(failFolder, { recursive: true, force: true });
	}

	// 2. Scheduled renewal write failure after initial MXC pair is already published:
	//    keeps BOTH stand-in and .proxy sidecar intact while ask() schedules a retry!
	let renewServer = chopin(n => minted(n, 3_600_000));
	let renewFolder = await mkdtemp(join(tmpdir(), "chopin-mcp-renew-err-"));
	let renewFile = join(renewFolder, "mcp");
	let obstacle = `${renewFile}.${process.pid}.tmp`;
	try {
		let tokens = await memoryMcpToken({
			url: renewServer.url,
			machine: "machine",
			credential: { run: "run" },
			scheduled: true,
			retryMs: 60_000,
			refusedRetryMs: 60_000,
			standIn: { file: renewFile, contents: standInBody, proxy: "http://10.0.2.2:41343" },
		});
		expect(await readFile(renewFile, "utf8")).toBe(standInBody);
		expect(await readFile(`${renewFile}.proxy`, "utf8")).toBe("http://10.0.2.2:41343\n");

		// Block the stand-in temp path with a directory so renewal's stand-in write throws after updating proxyFile.
		await mkdir(obstacle);
		await tokens.refresh();
		// Both the published stand-in file AND its .proxy sidecar MUST still be present and unchanged.
		expect(await readFile(renewFile, "utf8")).toBe(standInBody);
		expect(await readFile(`${renewFile}.proxy`, "utf8")).toBe("http://10.0.2.2:41343\n");
		let proxyTemps = (await readdir(renewFolder)).filter(name => name.includes(".proxy."));
		expect(proxyTemps).toEqual([]);

		await rm(obstacle, { recursive: true, force: true });
		await tokens.stop();
		expect(existsSync(renewFile)).toBe(false);
		expect(existsSync(`${renewFile}.proxy`)).toBe(false);
	} finally {
		renewServer.stop();
		await rm(renewFolder, { recursive: true, force: true });
	}
});
