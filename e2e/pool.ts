/**
 * A Chopin with a pool of its own, for tests whose work runs on pool machines: its own database and
 * port, so no other test's work lands on its machines, nor theirs on its own. An operator mints each
 * machine's pairing key; the machine pairs with it (`connect`), and work reaches it through
 * the pool's line on a document's runner, as on a deployment with no person's machines.
 *
 * `poolTest` gives each worker one (`pool`), and its tests that Chopin as their `baseURL`: a worker
 * runs one test at a time, and each test revokes its machines as it ends, so nothing of one test's
 * is left for the next; tests in other workers, a file's cut across them included, each have their own.
 */
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SQL } from "bun";

import { MICROVMS } from "../apps/server/src/testing/microvms";
import { CONNECTOR_PROTOCOL } from "../apps/connector/src/version";
import {
	CONNECTOR_CAPABILITIES_HEADER,
	CONNECTOR_PLANNER_COMMAND_HEADER,
	CONNECTOR_PROTOCOL_HEADER,
} from "../packages/protocol/connector";
import { isSafeProcessGroupId, signalProcessGroup } from "../scripts/process-group";

import { registerTestDatabase } from "./database";
import { fixtureCheckout } from "./fixture-checkout";
import { GITHUB_APP_ENV } from "./github-app";
import { e2eDatabaseName } from "./ports";
import { authenticate, expect, test } from "./room";
import { HOST, ROOT } from "./servers";

import type { Browser, Page } from "@playwright/test";

/** Who manages each pool test's pool: pairs its machines, and revokes them. */
export const POOL_OPERATOR = "pool-operator";

/** The cores the pool's Linux machines are made at, which a machine says it has as it connects. */
const POOL_CORES = 8;

/** A key a fake provider takes, so a requester's launches on the pool are given AI accounts. */
export const GOOD_OPENAI_KEY = "sk-e2e-good-openai-pool";

type Child = ReturnType<typeof spawn>;

/** A port nothing listens on now, for a Chopin of a test's own. */
export function freePort(): number {
	let probe = Bun.serve({ hostname: HOST, port: 0, fetch: () => new Response(null) });
	let port = probe.port!;
	probe.stop(true);
	return port;
}

async function stopped(child: Child) {
	if (
		child.exitCode !== null
		|| child.signalCode !== null
		|| !isSafeProcessGroupId(child.pid)
	) return;
	let pid = child.pid;
	let exit = new Promise<void>(resolve => child.once("close", () => resolve()));
	signalProcessGroup(pid, "SIGTERM");
	let timer = setTimeout(() => signalProcessGroup(pid, "SIGKILL"), 5_000);
	await exit;
	clearTimeout(timer);
}

/**
 * Chopin on `port`, against a database named `name` of its own on the disposable cluster
 * (`E2E_DATABASE_URL_3`), made afresh and migrated. `start` (again, after `stop`) brings it up on the
 * same database, as a deploy does; what it logs is kept.
 */
export async function poolChopin(port: number, name: string, harness?: "remote") {
	let origin = `http://${HOST}:${port}`;
	let database = e2eDatabaseName(name);
	let cluster = new URL(
		process.env.E2E_DATABASE_URL_3
			|| "postgresql://chopin:chopin@127.0.0.1:5436/chopin?sslmode=disable",
	);
	let own = new URL(cluster);
	own.pathname = `/${database}`;
	let admin = new SQL(cluster.href);
	try {
		await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
		await admin.unsafe(`CREATE DATABASE ${database}`);
	} finally {
		await admin.close();
	}
	let env = {
		SERVER_HOST: HOST,
		PORT: String(port),
		APP_ORIGIN: origin,
		STORAGE_DRIVER: "postgres",
		DATABASE_URL: own.href,
		JEV_API_KEY: "e2e-jev-only",
		GITHUB_APP_SLUG: "chopin-e2e",
		GITHUB_APP_CLIENT_ID: "e2e",
		GITHUB_APP_CLIENT_SECRET: "e2e",
		...GITHUB_APP_ENV,
		GITHUB_ALLOWED_USERS: "",
		GITHUB_ALLOWED_ORGANIZATIONS: "githubnext",
		CHOPIN_OPERATORS: POOL_OPERATOR,
		SESSION_ENCRYPTION_KEY: process.env.SESSION_ENCRYPTION_KEY!,
		AGENT: harness ? "on" : "off",
		...(harness ? { HARNESS: harness } : {}),
		BACKGROUND_JOBS: "off",
		WEB_RESEARCH: "off",
		CONVERSATION_PLAN: "off",
		DEV_QUESTIONS: "",
		DEV_COMMENTS: "",
	};
	let log = { text: "" };
	let child: Child | undefined;
	/** Its process stopped, and its database dropped. */
	async function remove() {
		if (child) await stopped(child);
		let admin = new SQL(cluster.href);
		try {
			await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
		} finally {
			await admin.close();
		}
	}
	async function start() {
		let started = spawn(process.execPath, [
			"--preload",
			"./e2e/github.ts",
			"--preload",
			"./e2e/ai-providers.ts",
			"apps/server/src/main.ts",
		], {
			cwd: ROOT,
			detached: true,
			env: { ...process.env, ...env },
			stdio: ["ignore", "pipe", "pipe"],
		});
		child = started;
		let read = (chunk: Buffer) => {
			log.text = (log.text + String(chunk)).slice(-40_000);
		};
		started.stdout?.on("data", read);
		started.stderr?.on("data", read);
		for (let index = 0; index < 300; index++) {
			if (started.exitCode !== null) {
				throw new Error(`Chopin exited with ${started.exitCode}: ${log.text.slice(-800)}`);
			}
			try {
				if ((await fetch(`${origin}/api/session`)).ok) return;
			} catch { /* Not bound yet. */ }
			await new Promise(resolve => setTimeout(resolve, 100));
		}
		throw new Error("Chopin did not become ready");
	}
	// One that never comes up leaves no process or database behind.
	try {
		let migration = Bun.spawn(["bun", "apps/server/src/storage/migrate.ts"], {
			cwd: ROOT,
			env: { ...process.env, ...env },
			stdout: "ignore",
			stderr: "pipe",
		});
		if (await migration.exited !== 0) {
			throw new Error(
				`migration failed: ${(await new Response(migration.stderr).text()).slice(-800)}`,
			);
		}
		registerTestDatabase(port, own.href);
		await start();
	} catch (error) {
		await remove();
		throw error;
	}
	return {
		origin,
		log,
		start,
		async stop() {
			if (child) await stopped(child);
		},
		/** Stops it, and drops its database. */
		remove,
	};
}

/** A Chopin with a pool, and its operator signed in on a page of their own. */
export type Pool = { origin: string; operator: Page };

/**
 * Tests whose work runs on a pool: each worker's own Chopin (`poolChopin`) is their `baseURL`, and
 * `pool` is it with its operator signed in on a page of the test's own.
 */
export const poolTest = test.extend<
	{ pool: Pool & Awaited<ReturnType<typeof poolChopin>> },
	{ poolChopin: Awaited<ReturnType<typeof poolChopin>> }
>({
	poolChopin: [
		// Playwright reads a fixture's dependencies from its first parameter's pattern: none here.
		// oxlint-disable-next-line no-empty-pattern
		async ({}, use, worker) => {
			let chopin = await poolChopin(freePort(), `chopin_pool_${worker.parallelIndex}`);
			await use(chopin);
			await chopin.remove();
		},
		{ scope: "worker" },
	],
	pool: async ({ browser, poolChopin: chopin }, use) => {
		let operator = await operatorPage(browser, chopin.origin);
		await use({ ...chopin, operator });
		await operator.context().close();
	},
	baseURL: async ({ poolChopin: chopin }, use) => {
		await use(chopin.origin);
	},
});

/** The pool's operator, signed in on a page of their own. */
export async function operatorPage(browser: Browser, origin: string): Promise<Page> {
	let page = await (await browser.newContext({ baseURL: origin })).newPage();
	await authenticate(page, POOL_OPERATOR, origin);
	return page;
}

/** A request from `page` that changes something, from Chopin's own origin, as its client sends. */
async function changed(
	page: Page,
	origin: string,
	method: "POST" | "PUT",
	path: string,
	data: unknown,
) {
	let response = await page.request.fetch(`${origin}${path}`, {
		method,
		data,
		headers: { origin },
	});
	expect(response.ok(), `${method} ${path}: ${await response.text()}`).toBe(true);
	return response.status() === 204 ? undefined : await response.json();
}

/** `page`'s person connects an AI account, as a pool launch is only ever given its requester's. */
export async function connectAi(page: Page, origin: string) {
	await changed(page, origin, "PUT", "/api/ai/credentials/openai", {
		kind: "api-key",
		secret: GOOD_OPENAI_KEY,
	});
}

/**
 * A pool machine named `label`, paired with a key the operator mints for it, its agent `agent`. Its
 * launches clone octo-org/score from a folder of its own holding the fixture's commit, as tests reach
 * no GitHub. `start` runs its connector again on the token it kept, with no key; `machineId` reads
 * its id once it is paired; `revoke` ends it, as the operator does, and checks nothing of it is left.
 */
export async function poolMachine(
	{ origin, operator }: Pool,
	options: { label?: string; agent: string[]; env?: Record<string, string> },
) {
	let label = options.label ?? `pool-${crypto.randomUUID().slice(0, 8)}`;
	let { key } = await changed(operator, origin, "POST", "/api/pool/pairing-keys", { label });
	let state = await mkdtemp(join(tmpdir(), "chopin-pool-state-"));
	let repositories = await mkdtemp(join(tmpdir(), "chopin-pool-repositories-"));
	let score = join(repositories, "octo-org", "score");
	await mkdir(score, { recursive: true });
	await fixtureCheckout(score);
	let run = {
		child: undefined as Child | undefined,
		output: "",
		exited: Promise.resolve<number | null>(null),
	};
	function launch(pairing?: string) {
		let child = spawn("bun", [
			join(ROOT, "apps/connector/src/testing/chopin-on-host.ts"),
			"connect",
			"--name",
			label,
			"--capability",
			`size:${POOL_CORES}`,
			"--",
			...options.agent,
		], {
			cwd: ROOT,
			detached: true,
			env: {
				...process.env,
				CHOPIN_URL: origin,
				CHOPIN_HOME: state,
				CHOPIN_TEST_REPOSITORIES: repositories,
				...pairing ? { CHOPIN_POOL_KEY: pairing } : {},
				...options.env,
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		run.child = child;
		run.output = "";
		child.stdout?.on("data", chunk => run.output += String(chunk));
		child.stderr?.on("data", chunk => run.output += String(chunk));
		run.exited = new Promise(resolve => child.once("exit", code => resolve(code)));
	}
	async function connected() {
		await expect.poll(() => run.output, {
			timeout: 30_000,
			message: `pool machine ${label} connects`,
		})
			.toContain("✓ Connected.");
	}
	/** Its connector stopped, and its folders removed. */
	async function remove() {
		if (run.child) await stopped(run.child);
		await rm(state, { recursive: true, force: true });
		await rm(repositories, { recursive: true, force: true });
	}
	// One that never connects leaves no process or folder behind.
	try {
		launch(key);
		await connected();
	} catch (error) {
		await remove();
		throw error;
	}
	async function machineId(): Promise<string> {
		let listed = await (await operator.request.get(`${origin}/api/pool/machines`)).json() as Array<
			{ id: string; label: string }
		>;
		let found = listed.find(machine => machine.label === label);
		expect(found, `pool machine ${label} is listed`).toBeTruthy();
		return found!.id;
	}
	return {
		label,
		key,
		state,
		/** The repository its launches clone octo-org/score from. */
		repository: score,
		/** What its connector has said since it last started. */
		output: () => run.output,
		/** How its connector last exited. */
		exited: () => run.exited,
		machineId,
		/** Its connector again, with no pairing key: on the token it kept, once it says it connected. */
		async start() {
			launch();
			await connected();
		},
		/** Its connector stops, as SIGTERM stops it. */
		async stop() {
			if (run.child) await stopped(run.child);
		},
		/**
		 * The operator revokes it, and the pool has nothing of it left: no live runner, so nothing of
		 * this test's leaks into the next.
		 */
		async revoke() {
			let id = await machineId();
			await changed(operator, origin, "POST", `/api/pool/machines/${id}/revoke`, {});
			await expect.poll(async () => {
				let demand = await (await operator.request.get(`${origin}/api/pool/demand`)).json() as {
					machines: Array<{ id: string; leased: boolean; spent: boolean }>;
				};
				return demand.machines.filter(machine =>
					machine.id === id && machine.leased && !machine.spent
				);
			}, { message: `pool machine ${label} holds no live runner` }).toEqual([]);
		},
		/** Its connector stopped, and its folders removed. */
		remove,
	};
}

/** What a pool machine's connector sends with each request: its launches apart, its OS and size. */
const POOL_CONNECTOR = {
	[CONNECTOR_PROTOCOL_HEADER]: String(CONNECTOR_PROTOCOL),
	...MICROVMS,
	[CONNECTOR_CAPABILITIES_HEADER]: `os:linux,arch:x64,size:${POOL_CORES}`,
};

/**
 * A pool machine paired and connected over HTTP alone, for a test that plays its connector's part
 * itself: `tool` makes one of its connector's MCP calls, its result read, and `revoke` ends it, as
 * the operator does.
 */
export async function poolConnection({ origin, operator }: Pool, planner = false) {
	let headers = {
		...POOL_CONNECTOR,
		...(planner ? { [CONNECTOR_PLANNER_COMMAND_HEADER]: "1" } : {}),
	};
	let label = `pool-${crypto.randomUUID().slice(0, 8)}`;
	let { key } = await changed(operator, origin, "POST", "/api/pool/pairing-keys", { label });
	let machine = await (await fetch(`${origin}/api/connector/pairings`, {
		method: "POST",
		headers: { "content-type": "application/json", ...headers },
		body: JSON.stringify({ pool: true, key, label }),
	})).json() as { token: string };
	let paired = await (await fetch(`${origin}/api/connector/connections`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${machine.token}`,
			...headers,
		},
		body: JSON.stringify({ label, checkouts: [] }),
	})).json() as { token: string };
	return {
		async plannerCredential(document: string): Promise<string> {
			let response = await fetch(`${origin}/api/connector/planner`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${machine.token}`,
					...headers,
				},
				body: JSON.stringify({ document }),
			});
			let body = await response.json() as { token: string };
			expect(response.ok, JSON.stringify(body)).toBe(true);
			return body.token;
		},
		async tool(name: string, args: unknown, token = paired.token) {
			let response = await fetch(`${origin}/connector/mcp`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${token}`,
					...headers,
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name, arguments: args },
				}),
			});
			let body = await response.json();
			expect(body.result?.isError, JSON.stringify(body)).not.toBe(true);
			return JSON.parse(body.result.content[0].text);
		},
		async revoke() {
			let listed = await (await operator.request.get(`${origin}/api/pool/machines`))
				.json() as Array<
					{ id: string; label: string }
				>;
			let id = listed.find(value => value.label === label)!.id;
			await changed(operator, origin, "POST", `/api/pool/machines/${id}/revoke`, {});
		},
	};
}
