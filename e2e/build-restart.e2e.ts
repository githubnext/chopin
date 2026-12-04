/**
 * A build carries on through a Chopin restart: the pool machine it runs on registers again, its
 * heartbeat resumes the build and the agent's run credential still reports, so it ends Built.
 * Restarting needs a Chopin of its own, so this file starts one against a database of its own
 * (see `pool.ts`).
 */
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createChannel, seedChannel, testChannelPath } from "./database";
import { FIXTURE_HEAD } from "./fixture-checkout";
import { planAt } from "./plan-source";
import { connectAi, freePort, operatorPage, poolChopin, poolMachine } from "./pool";
import { authenticate, expect, test } from "./room";
import { ROOT } from "./servers";

import type { Graph } from "../apps/server/src/tasks/graphs";

let directories: string[] = [];
/** What the test started, undone in reverse once it ends, however far it got. */
let cleanups: Array<() => Promise<unknown>> = [];

// One disposable database and application port for the file.
test.describe.configure({ mode: "default" });

function graph(): Graph {
	return {
		versions: [{
			number: 1,
			revision: 1,
			planRevision: 0,
			state: "draft",
			definition: {
				tasks: [{
					id: "connect",
					title: "Connect the local agent",
					context: "An isolated tracer.",
					goal: "Report through MCP across a restart.",
					acceptance: ["The agent can read the graph.", "Its reports reach Chopin."],
					dependsOn: [],
				}, {
					id: "review",
					title: "Review the connection",
					context: "Wait for the connection.",
					goal: "Verify progress survives the restart.",
					acceptance: ["The progress persists.", "The dependency is visible."],
					dependsOn: ["connect"],
				}],
			},
		}],
	};
}

async function exists(path: string) {
	return access(path).then(() => true, () => false);
}

test.afterEach(async () => {
	for (let cleanup of cleanups.splice(0).toReversed()) await cleanup();
	for (let directory of directories.splice(0)) {
		await rm(directory, { recursive: true, force: true });
	}
});

test("a build running across a Chopin restart finishes Built", async ({ browser, page }) => {
	test.setTimeout(150_000);
	// Its own port and database, whichever other worker restarts a Chopin of its own meanwhile.
	let port = freePort();
	let chopin = await poolChopin(port, `chopin_build_restart_${test.info().parallelIndex}`);
	let origin = chopin.origin;
	cleanups.push(() => chopin.remove());
	let room = crypto.randomUUID();
	await createChannel(port, room);
	await seedChannel(port, room, "# Restart tracer\n\nBuild through a deploy.\n", {
		graph: graph(),
	});

	let signals = await mkdtemp(join(tmpdir(), "chopin-restart-signals-"));
	directories.push(signals);
	let paused = join(signals, "paused");
	let resume = join(signals, "resume");
	// The agent's own command names where it signals: it gets only an allow-list of the
	// connector's environment.
	let operator = await operatorPage(browser, origin);
	cleanups.push(() => operator.context().close());
	let pool = await poolMachine({ origin: origin, operator }, {
		agent: [
			"env",
			`CHOPIN_TEST_PAUSED=${paused}`,
			`CHOPIN_TEST_RESUME=${resume}`,
			"bun",
			join(ROOT, "apps/connector/src/testing/fake-implementer.ts"),
			"--complete",
			"--http",
		],
	});
	cleanups.push(() => pool.remove());
	let handle = `ana-${crypto.randomUUID().slice(0, 8)}`;
	await authenticate(page, handle, origin);
	await connectAi(page, origin);
	await page.goto(`${origin}${testChannelPath(room)}`);
	await planAt(origin, handle, room, FIXTURE_HEAD);
	await page.getByRole("button", { name: "Build plan", exact: true }).click();

	// The agent has started its first task when Chopin is deployed again.
	await expect.poll(() => exists(paused), { timeout: 30_000 }).toBe(true);
	let snapshot =
		async () => (await (await page.request.get(`${origin}/api/channels/${room}/implementation`))
			.json());
	expect((await snapshot()).build.state).toBe("running");
	await chopin.stop();
	// Chopin is back only once its run has seen it gone.
	await expect.poll(() => pool.output(), { timeout: 60_000 }).toContain("Lost contact with Chopin");
	await chopin.start();
	// The agent goes on at once; its calls are retried until its machine is back.
	await writeFile(resume, "");

	await expect.poll(async () => (await snapshot()).build?.state, { timeout: 90_000 })
		.toMatch(/^(stopped|failed)$/);
	let built = await snapshot();
	expect(built.build.state, `${pool.output()}\n${chopin.log.text}`).toBe("stopped");
	expect(built.build.error).toBeUndefined();
	expect(chopin.log.text).toContain("after Chopin restarted");
	expect(pool.output()).not.toContain("ended this run");
	// The connector said how long Chopin was out of reach once it answered again.
	expect(pool.output()).toMatch(/Back in contact with Chopin after \d+ s\./);

	await page.reload();
	await expect(page.getByRole("button", { name: /^Built/ })).toBeVisible();
	await page.getByRole("group", { name: "Document view" })
		.getByRole("button", { name: /^Build/ }).click();
	let view = page.getByRole("region", { name: "Build", exact: true });
	await expect(view.getByText("Built", { exact: true })).toBeVisible();
	await expect(view.getByText("2 pull requests", { exact: true })).toBeVisible();
	await pool.revoke();
});
