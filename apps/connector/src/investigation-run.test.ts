import { expect, test } from "bun:test";
import { HOST_SANDBOX } from "./testing/host-sandbox";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ConnectorError } from "./mcp";
import { createOutput } from "./output";
import { localCheckouts } from "./testing/local-checkouts";
import { RUN_AI } from "./testing/run-ai";
import { runWork } from "./run";
import { testGitHubToken } from "./testing/github-grant";
import { git, prepareWorkspace } from "./workspace";

test("an authorized retry starts despite an older receipt and reports why its agent submitted no result", async () => {
	let root = await mkdtemp(join(tmpdir(), "chopin-missing-result-"));
	let directory = await mkdtemp(join(tmpdir(), "chopin-missing-result-state-"));
	try {
		git(root, "init");
		git(root, "config", "user.name", "Fixture");
		git(root, "config", "user.email", "fixture@example.test");
		git(root, "remote", "add", "origin", "git@github.com:org/repo.git");
		await writeFile(join(root, "source.txt"), "committed");
		git(root, "add", ".");
		git(root, "commit", "-m", "fixture");
		let id = crypto.randomUUID();
		let source = {
			repositoryId: "R_repo",
			repository: "org/repo",
			commit: git(root, "rev-parse", "HEAD"),
		};
		await prepareWorkspace(root, directory, { id, source });
		let calls: Array<[string, Record<string, unknown>]> = [];
		let terminal = "";
		let output = createOutput(
			{ write: () => {} },
			{ write: text => terminal += text },
			{},
		);
		await runWork(
			{
				async call(name, args = {}) {
					calls.push([name, args]);
					if (name === "complete_experiment") {
						throw new ConnectorError("missing-result", "missing-result: missing-result");
					}
					return {};
				},
			},
			"experiment",
			{
				input: {
					id,
					documentId: crypto.randomUUID(),
					brief: "Prototype a header",
					source,
					context: "",
					requester: "alice",
					authorizer: "alice",
				},
				generation: 2,
				runToken: "run-token",
			},
			{
				sandbox: HOST_SANDBOX,
				checkouts: localCheckouts({ "org/repo": root }),
				directory,
				command: [
					process.execPath,
					fileURLToPath(new URL("./testing/fake-agent.ts", import.meta.url)),
					"--no-result",
				],
				url: "http://127.0.0.1:1",
				signal: new AbortController().signal,
				output,
				github: request => testGitHubToken(request.folder),
				ai: RUN_AI,
			},
		);
		let reported = calls.find(([name]) => name === "fail_experiment")?.[1];
		expect(reported).toMatchObject({ id, generation: 2 });
		// The agent's own words stay out of Chopin, this terminal and the machine's log: only
		// sentences Chopin's people read.
		expect(reported?.error).toBe(
			"The local agent finished without submitting an investigation result.",
		);
		expect(terminal).toContain(
			"The local agent finished without submitting an investigation result.",
		);
		expect(terminal).not.toContain("The Chopin MCP tools are unavailable in this session.");
		expect(terminal).not.toContain("missing-result: missing-result");
	} finally {
		await rm(root, { recursive: true, force: true });
		await rm(directory, { recursive: true, force: true });
	}
});

test("an investigation that fails on this machine tells Chopin a sentence of its own, never the failure's words", async () => {
	let root = await mkdtemp(join(tmpdir(), "chopin-local-failure-"));
	let directory = await mkdtemp(join(tmpdir(), "chopin-local-failure-state-"));
	try {
		git(root, "init");
		git(root, "config", "user.name", "Fixture");
		git(root, "config", "user.email", "fixture@example.test");
		git(root, "remote", "add", "origin", "git@github.com:org/repo.git");
		await writeFile(join(root, "source.txt"), "committed");
		git(root, "add", ".");
		git(root, "commit", "-m", "fixture");
		let id = crypto.randomUUID();
		let source = {
			repositoryId: "R_repo",
			repository: "org/repo",
			commit: git(root, "rev-parse", "HEAD"),
		};
		await prepareWorkspace(root, directory, { id, source });
		let calls: Array<[string, Record<string, unknown>]> = [];
		let terminal = "";
		let output = createOutput({ write: () => {} }, { write: text => terminal += text }, {});
		// An agent that dies at once, printing a provider's refusal that echoes its key.
		let key = ["sk", "proj", "abcdefghijklmnop0123"].join("-");
		await runWork(
			{
				async call(name, args = {}) {
					calls.push([name, args]);
					return {};
				},
			},
			"experiment",
			{
				input: {
					id,
					documentId: crypto.randomUUID(),
					brief: "Measure startup",
					source,
					context: "",
					requester: "alice",
					authorizer: "alice",
				},
				generation: 1,
				runToken: "run-token",
			},
			{
				sandbox: HOST_SANDBOX,
				checkouts: localCheckouts({ "org/repo": root }),
				directory,
				command: [
					process.execPath,
					"-e",
					`console.error("401 Incorrect API key provided: ${key}"); process.exit(1)`,
				],
				url: "http://127.0.0.1:1",
				signal: new AbortController().signal,
				output,
				github: request => testGitHubToken(request.folder),
				ai: RUN_AI,
			},
		);
		let reported = calls.find(([name]) => name === "fail_experiment")?.[1];
		expect(reported).toMatchObject({
			id,
			generation: 1,
			error: "Local work failed. Inspect the connector terminal.",
		});
		expect(JSON.stringify(calls)).not.toContain(key);
	} finally {
		await rm(root, { recursive: true, force: true });
		await rm(directory, { recursive: true, force: true });
	}
});

test("an investigation whose agent runs past its limit says so in Chopin and the terminal", async () => {
	let root = await mkdtemp(join(tmpdir(), "chopin-investigation-limit-"));
	let directory = await mkdtemp(join(tmpdir(), "chopin-investigation-limit-state-"));
	try {
		git(root, "init");
		git(root, "config", "user.name", "Fixture");
		git(root, "config", "user.email", "fixture@example.test");
		git(root, "remote", "add", "origin", "git@github.com:org/repo.git");
		await writeFile(join(root, "source.txt"), "committed");
		git(root, "add", ".");
		git(root, "commit", "-m", "fixture");
		let id = crypto.randomUUID();
		let source = {
			repositoryId: "R_repo",
			repository: "org/repo",
			commit: git(root, "rev-parse", "HEAD"),
		};
		let calls: Array<[string, Record<string, unknown>]> = [];
		let terminal = "";
		let output = createOutput({ write: () => {} }, { write: text => terminal += text }, {
			NO_COLOR: "1",
		});
		await runWork(
			{
				async call(name, args = {}) {
					calls.push([name, args]);
					return {};
				},
			},
			"experiment",
			{
				input: {
					id,
					documentId: crypto.randomUUID(),
					brief: "Investigate the header",
					source,
					context: "",
					requester: "alice",
					authorizer: "alice",
				},
				generation: 1,
				runToken: "run-token",
			},
			{
				sandbox: HOST_SANDBOX,
				checkouts: localCheckouts({ "org/repo": root }),
				directory,
				command: [
					process.execPath,
					fileURLToPath(new URL("./testing/fake-agent.ts", import.meta.url)),
					"--hold",
				],
				url: "http://127.0.0.1:1",
				signal: new AbortController().signal,
				output,
				github: request => testGitHubToken(request.folder),
				ai: RUN_AI,
				investigationLimitMs: 300,
			},
		);
		let said = "Its agent ran for less than a minute, so chopin stopped it.";
		expect(calls.find(([name]) => name === "fail_experiment")?.[1]).toMatchObject({
			id,
			error: said,
		});
		expect(terminal).toContain(said);
	} finally {
		await rm(root, { recursive: true, force: true });
		await rm(directory, { recursive: true, force: true });
	}
});
