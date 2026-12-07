/**
 * A build that runs across the deploys: the real connector (`apps/connector`), a pool machine
 * paired with a key the operator mints, runs the fake implementer of the connector's own tests as
 * its coding agent, in a launch that clones the repository from a local stand-in for GitHub. The agent starts the first task and waits at a file until the run says to go on, so the
 * build is running while Chopin is deployed; once let go it must finish Built, with the pull
 * requests it reported, as `e2e/build-restart.e2e.ts` holds one to across a restart.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createChannel, seedChannel } from "../../e2e/database";
import { fixtureCheckout } from "../../e2e/fixture-checkout";
import { isSafeProcessGroupId, signalProcessGroup } from "../process-group";
import { mintPoolKey, OPERATOR } from "./planner";
import { connectAi, signIn } from "./session";

import type { ChildProcess } from "node:child_process";
import type { Graph } from "../../apps/server/src/tasks/graphs";
import { outcomeOf } from "./analysis";

import type { BuildOutcome, BuildSnapshot } from "./analysis";
import type { Environment } from "./environment";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const BUILDER = "ana";
const TASKS = ["connect", "review"];

function graph(): Graph {
	return {
		versions: [{
			number: 1,
			revision: 1,
			planRevision: 0,
			state: "draft",
			definition: {
				tasks: [{
					id: TASKS[0]!,
					title: "Connect the local agent",
					context: "An isolated tracer.",
					goal: "Report through MCP across the deploys.",
					acceptance: ["The agent can read the graph.", "Its reports reach Chopin."],
					dependsOn: [],
				}, {
					id: TASKS[1]!,
					title: "Review the connection",
					context: "Wait for the connection.",
					goal: "Verify progress survives the deploys.",
					acceptance: ["The progress persists.", "The dependency is visible."],
					dependsOn: [TASKS[0]!],
				}],
			},
		}],
	};
}

export type Build = {
	/** Lets the agent go on, and resolves with how the build ended and what it reported. */
	finish(): Promise<BuildOutcome>;
	/** What the connector said, for a failure. */
	output(): string;
	stop(): Promise<void>;
};

type Snapshot = BuildSnapshot & {
	planRevision: number;
	graph?: { number: number; revision: number };
};

/** Starts the connector and the build, and returns once the agent is running its first task. */
export async function startBuild(env: Environment): Promise<Build> {
	let cookie = await signIn(env.origin, BUILDER);
	await connectAi(env.origin, cookie);
	let label = "pool-load-build";
	let key = await mintPoolKey(env.origin, await signIn(env.origin, OPERATOR), label);
	let room = crypto.randomUUID();
	await createChannel(env.port, room);
	await seedChannel(env.port, room, "# Build under load\n\nBuild through the deploys.\n", {
		graph: graph(),
	});
	let directories = [
		await mkdtemp(join(tmpdir(), "chopin-load-repositories-")),
		await mkdtemp(join(tmpdir(), "chopin-load-state-")),
		await mkdtemp(join(tmpdir(), "chopin-load-signals-")),
	];
	let [repositories, state, signals] = directories as [string, string, string];
	// What the fake GitHub has of octo-org/score, at the head it names, which the build's launch
	// clones with its own token.
	let checkout = join(repositories, "octo-org", "score");
	await mkdir(checkout, { recursive: true });
	await fixtureCheckout(checkout);
	let paused = join(signals, "paused");
	let resume = join(signals, "resume");
	let connector: ChildProcess = spawn("bun", [
		join(ROOT, "apps/connector/src/testing/chopin-on-host.ts"),
		"connect",
		"--name",
		label,
		"--capability",
		"size:8",
		"--",
		// The agent's own command names where it signals: it gets nothing of the connector's
		// environment.
		"env",
		`CHOPIN_TEST_PAUSED=${paused}`,
		`CHOPIN_TEST_RESUME=${resume}`,
		"bun",
		join(ROOT, "apps/connector/src/testing/fake-implementer.ts"),
		"--complete",
		"--http",
	], {
		cwd: ROOT,
		detached: true,
		env: {
			...process.env,
			CHOPIN_URL: env.origin,
			CHOPIN_HOME: state,
			CHOPIN_POOL_KEY: key,
			CHOPIN_TEST_REPOSITORIES: repositories,
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	let output = "";
	connector.stdout?.on("data", chunk => output = (output + String(chunk)).slice(-20_000));
	connector.stderr?.on("data", chunk => output = (output + String(chunk)).slice(-20_000));
	let endpoint = `${env.origin}/api/channels/${room}/implementation`;
	let snapshot = async (): Promise<Snapshot> =>
		await (await fetch(endpoint, { headers: { cookie }, signal: AbortSignal.timeout(20_000) }))
			.json() as Snapshot;
	let stop = async () => {
		if (isSafeProcessGroupId(connector.pid) && connector.exitCode === null) {
			let pid = connector.pid;
			let exit = new Promise<void>(resolve => connector.once("close", () => resolve()));
			signalProcessGroup(pid, "SIGTERM");
			await Promise.race([exit, Bun.sleep(5_000)]);
			if (connector.exitCode === null) signalProcessGroup(pid, "SIGKILL");
		}
		for (let directory of directories) await rm(directory, { recursive: true, force: true });
	};
	try {
		// The connector pairs and connects before Chopin will start a build on it.
		let started = false;
		for (let attempt = 0; attempt < 60 && !started; attempt++) {
			if (connector.exitCode !== null) {
				throw new Error(`the connector exited ${connector.exitCode}:\n${output}`);
			}
			let current = await snapshot();
			let response = await fetch(endpoint, {
				method: "POST",
				headers: { cookie, origin: env.origin, "content-type": "application/json" },
				body: JSON.stringify({
					planRevision: current.planRevision,
					graphVersion: current.graph?.number ?? 1,
					graphRevision: current.graph?.revision ?? 1,
				}),
			});
			started = response.ok;
			if (!started) await Bun.sleep(500);
		}
		if (!started) throw new Error(`the build did not start:\n${output}`);
		for (let attempt = 0; attempt < 120 && !existsSync(paused); attempt++) await Bun.sleep(250);
		if (!existsSync(paused)) throw new Error(`the agent did not start its first task:\n${output}`);
	} catch (error) {
		await stop();
		throw error;
	}
	return {
		output: () => output,
		stop,
		async finish() {
			await writeFile(resume, "");
			let last: Snapshot = { planRevision: 0 };
			for (let attempt = 0; attempt < 360; attempt++) {
				last = await snapshot();
				if (last.build?.state === "stopped" || last.build?.state === "failed") break;
				await Bun.sleep(250);
			}
			await stop();
			return outcomeOf(last, TASKS);
		},
	};
}
