import { expect, test } from "bun:test";

import {
	checkCli,
	checkEnvironment,
	checkLinks,
	checkMcp,
	checkPaths,
	checkPins,
	checkQuotedCopy,
	checkScripts,
	checkStorageTables,
	type Facts,
	parseMigrationTables,
	producedBy,
	slug,
	unusedExceptions,
} from "./check-docs";

function facts(overrides: Partial<Facts> = {}): Facts {
	let pages = new Map<string, string>([["docs/guide.md", "# Guide\n\n## Set up the pool\n"]]);
	return {
		files: new Set(["docs/guide.md", "docs/other.md", "apps/server/src/config.ts"]),
		dirs: new Set(["docs", "apps", "apps/server", "apps/server/src"]),
		scripts: new Map([["", new Set(["ci", "types", "dev"])]]),
		cli: {
			commands: new Set(["connect", "status", "help"]),
			options: new Map([["--prepare", "connect"], ["--json", "status"], [
				"--install-service",
				"connect",
			]]),
			exitCodes: ["0", "1"],
			environment: ["CHOPIN_URL"],
		},
		mcpTools: ["list_documents", "read_document"],
		serverEnv: new Map([["DATABASE_URL", "apps/server/src/config.ts:3"]]),
		connectorEnv: new Map([["CHOPIN_URL", "apps/connector/src/main.ts:9"]]),
		copy: "",
		pins: new Map([["@github/copilot", {
			version: "1.0.114",
			source: "packages/protocol/agents.ts",
		}]]),
		storageTables: new Map([[
			"channels",
			"apps/server/src/storage/postgres/migrations/001_init.sql",
		]]),
		read: path => pages.get(path) ?? "",
		...overrides,
	};
}

function docs(...entries: [string, string][]): Map<string, string> {
	return new Map(entries);
}

function messages(problems: { file: string; line: number; message: string }[]): string[] {
	return problems.map(problem => `${problem.file}:${problem.line}: ${problem.message}`);
}

test("a link reaches a file, and its anchor a heading as GitHub writes it", () => {
	expect(slug("Use `chopin status --json`, then retry")).toBe(
		"use-chopin-status---json-then-retry",
	);
	let problems = checkLinks(
		docs([
			"docs/other.md",
			[
				"See [the pool](guide.md#set-up-the-pool) and [setup](guide.md#install).",
				"Read [missing](gone.md), [the site](https://example.com) and [root](/runners).",
				"`[not a link](gone.md)`",
				"[guide]: guid.md",
				"See [the 100% page](100%.md).",
			].join("\n"),
		]),
		facts(),
	);
	expect(messages(problems)).toEqual([
		"docs/other.md:1: links to #install in docs/guide.md, which has no such heading. Link to the "
		+ "heading's anchor as GitHub writes it.",
		"docs/other.md:2: links to docs/gone.md, which doesn't exist. Fix the path, or remove the link.",
		"docs/other.md:4: links to docs/guid.md, which doesn't exist. Fix the path, or remove the link. "
		+ "Did you mean docs/guide.md?",
		"docs/other.md:5: links to 100%.md, whose % escapes aren't valid. Write the path as it is, with "
		+ "%20 for a space.",
	]);
});

test("a path in code font exists, unless it is an example or another project's", () => {
	let problems = checkPaths(
		docs([
			"docs/guide.md",
			[
				"Defaults live in `apps/server/src/config.ts:371` and `apps/server/src/missing.ts`.",
				"Each launch has `apps/LAUNCH_ID/work`; the build writes `apps/web/dist`.",
				"assistant-ui keeps it in `packages/ui/src/hooks/use-copy-to-clipboard.ts`.",
				"```text",
				"An example: `apps/server/src/nowhere.ts`",
				"```",
			].join("\n"),
		]),
		facts(),
	);
	expect(messages(problems)).toEqual([
		"docs/guide.md:1: names `apps/server/src/missing.ts`, which doesn't exist. Fix the path, or "
		+ "write an example path with an ALL_CAPS placeholder.",
	]);
	// An exception a doc used is still needed, so it isn't reported as stale.
	expect(unusedExceptions()).not.toContain("paths.apps/web/dist");
});

test("`bun run` names a script a package.json has", () => {
	let problems = checkScripts(
		docs([
			"README.md",
			"Run `bun run ci`, then:\n\n```bash\nbun run lint\nbun run scripts/x.ts\n```\n",
		]),
		facts(),
	);
	expect(messages(problems)).toEqual([
		"README.md:4: runs `bun run lint`, but no package.json has a `lint` script (the root "
		+ "package.json has ci, dev, types). Name a script that exists.",
	]);
});

test("chopin commands and options are the connector's, and its guide names every one", () => {
	let problems = checkCli(
		docs(
			[
				"docs/chopin-cli.md",
				[
					"Run `chopin connect --prepare --capability size:8` or `chopin status --json`.",
					"```sh",
					"CHOPIN_URL=https://chopin.example chopin pair",
					"chopin connect --prepare \\",
					"  --agent atomic -- --model openai/gpt-5.5",
					"chopin status --json && chopin forget",
					"```",
					"Agents get `copilot --acp`; `--prepare` stages an image. Exit codes: | `0` | ok |",
				].join("\n"),
			],
			["docs/chat.md", "Chopin runs `chopin update` for you, and chopin keeps going."],
		),
		facts(),
	);
	expect(messages(problems)).toEqual([
		"docs/chopin-cli.md:1: names `--capability`, which no `chopin` command accepts "
		+ "(apps/connector/src/main.ts's parseArgs and windows-setup.ts's WINDOWS_OPTIONS accept "
		+ "--install-service, --json, --prepare). Fix the name.",
		"docs/chopin-cli.md:3: runs `chopin pair`, but apps/connector/src/main.ts's COMMANDS has no "
		+ "`pair` (it has connect, status, help). Name a command that exists.",
		"docs/chopin-cli.md:4: names `--agent`, which no `chopin` command accepts "
		+ "(apps/connector/src/main.ts's parseArgs and windows-setup.ts's WINDOWS_OPTIONS accept "
		+ "--install-service, --json, --prepare). Fix the name.",
		"docs/chopin-cli.md:6: runs `chopin forget`, but apps/connector/src/main.ts's COMMANDS has no "
		+ "`forget` (it has connect, status, help). Name a command that exists.",
		"docs/chopin-cli.md:1: never names `--install-service`, which `chopin connect` accepts "
		+ "(apps/connector/src/main.ts). Document it, or add it to EXCEPTIONS.cliUndocumented with the "
		+ "reason.",
		"docs/chopin-cli.md:1: has no row for exit code `1`, which `chopin help` lists "
		+ "(apps/connector/src/main.ts HELP). Add it to the exit codes table in the help's words.",
	]);
});

test("the MCP tool reference names every tool, and neither MCP page names anything else as one", () => {
	let problems = checkMcp(
		docs(
			[
				"docs/mcp-tools.md",
				"Call `list_documents`, then `read_documents`. A missing scope answers `insufficient_scope`.",
			],
			["docs/local-agent-mcp.md", "Ask it to call `list_document`."],
		),
		facts(),
	);
	expect(messages(problems)).toEqual([
		"docs/mcp-tools.md:1: never names `read_document`, an MCP tool in "
		+ "apps/server/src/mcp.ts's TOOLS. Document it.",
		"docs/mcp-tools.md:1: names `read_documents`, which isn't an MCP tool "
		+ "(apps/server/src/mcp.ts's TOOLS has list_documents, read_document). Fix the name, or add it "
		+ "to EXCEPTIONS.mcpNames with what it is. Did you mean read_document?",
		"docs/local-agent-mcp.md:1: names `list_document`, which isn't an MCP tool "
		+ "(apps/server/src/mcp.ts's TOOLS has list_documents, read_document). Fix the name, or add it "
		+ "to EXCEPTIONS.mcpNames with what it is. Did you mean list_documents?",
	]);
});

test("variables the code reads are documented, a table's short names included", () => {
	let read = facts({
		serverEnv: new Map([
			["DATABASE_URL", "apps/server/src/config.ts:3"],
			["GITHUB_ALLOWED_USERS", "apps/server/src/auth/config.ts:9"],
			["GITHUB_ALLOWED_TEAMS", "apps/server/src/auth/config.ts:10"],
			["CHOPIN_TOKEN", "apps/server/src/a.ts:1"],
			["CHOPIN_TOKEN_FILE", "apps/server/src/a.ts:2"],
			["SESSION_KEY", "apps/server/src/a.ts:3"],
			["PATH", "apps/server/src/path.ts:13"],
			["PROXY_PORT", "apps/server/src/git-proxy/main.ts:71"],
		]),
	});
	let problems = checkEnvironment(
		docs(
			[
				"docs/self-hosting.md",
				[
					"| `DATABASE_URL` | required | the database |",
					"| `GITHUB_ALLOWED_USERS` / `_TEAMS` | empty | admission |",
					"| `CHOPIN_TOKEN` / `_FILE` | unset | a token |",
					"| `OLD_SETTING` | unset | gone |",
				].join("\n"),
			],
			["docs/chopin-cli.md", "Set `CHOPIN_URL`."],
			["docs/git-proxy.md", "| `PROXY_PORT` | `8788` | Where the proxy listens. |"],
		),
		read,
	);
	expect(messages(problems)).toEqual([
		"docs/self-hosting.md:1: never names SESSION_KEY, which the server reads (apps/server/src/a.ts:3). "
		+ "Document it, or add it to EXCEPTIONS.serverEnvUndocumented with the reason an operator never "
		+ "sets it.",
		"docs/self-hosting.md:4: documents OLD_SETTING, which nothing in apps/ or packages/ reads. Remove "
		+ "the row, or add it to EXCEPTIONS.envDocumentedNotRead with what reads it.",
	]);
});

test("quoted copy is what the app says, with values standing in for its blanks", () => {
	let copy = [
		"text: `Waiting for a machine, ${ordinal(planner.waiting)} in line`",
		"let wait = `Try again at ${clockTime(waiting, now)}.`;",
		'title: "This session can\'t start"',
		"<span>New document on {other.name}</span>",
	].join("\n");
	expect(producedBy("Waiting for a machine, Nth in line", copy)).toBe(true);
	expect(producedBy("Waiting for a machine, 2nd in line", copy)).toBe(true);
	expect(producedBy("Try again at 3:45 PM", copy)).toBe(true);
	expect(producedBy("This session can’t start", copy)).toBe(true);
	expect(producedBy("New document on Windows", copy)).toBe(true);
	let problems = checkQuotedCopy(
		docs([
			"docs/hosted-agent.md",
			'Chat says `"Waiting for a machine, Nth in line"` or `"Connecting to the pool"`.',
		]),
		facts({ copy }),
	);
	expect(messages(problems)).toEqual([
		'docs/hosted-agent.md:1: quotes "Connecting to the pool", which no source in apps/ or '
		+ "packages/ shows. Quote the app's current words, or add it to EXCEPTIONS.quotedCopy with why "
		+ "it stays.",
	]);
});

test("a pinned version is the one the code pins", () => {
	let problems = checkPins(
		docs([
			"docs/chopin-cli.md",
			[
				"| Copilot | `@github/copilot@1.0.113` |",
				"| Copilot | `@github/copilot@1.0.114` |",
				"Atomic `0.11.0-alpha.1` and Atomic `0.10.31`",
				"DATABASE_URL=postgresql://chopin:chopin@127.0.0.1:5432/chopin",
			].join("\n"),
		]),
		facts({
			pins: new Map([
				["@github/copilot", { version: "1.0.114", source: "packages/protocol/agents.ts" }],
				["@bastani/atomic", { version: "0.11.0-alpha.1", source: "packages/protocol/agents.ts" }],
			]),
		}),
	);
	expect(messages(problems)).toEqual([
		"docs/chopin-cli.md:1: pins @github/copilot 1.0.113, but packages/protocol/agents.ts pins "
		+ "1.0.114. Write 1.0.114.",
		"docs/chopin-cli.md:3: pins @bastani/atomic 0.10.31, but packages/protocol/agents.ts pins "
		+ "0.11.0-alpha.1. Write 0.11.0-alpha.1.",
	]);
});

test("every live PostgreSQL migration table is named in docs/storage.md", () => {
	let live = parseMigrationTables([
		[
			"001_init.sql",
			"-- CREATE TABLE commented_out (id text);\n"
			+ "/* CREATE TABLE block_commented (id text); */\n"
			+ "CREATE TABLE channels (id text);\n"
			+ "CREATE TABLE old_table (id text);\n"
			+ "CREATE TABLE channel_threads (id text);\n",
		],
		[
			"002_replace.sql",
			"-- DROP TABLE channels;\n"
			+ "/* DROP TABLE channel_threads; */\n"
			+ "DROP TABLE old_table;\n"
			+ "DROP TABLE IF EXISTS rebuilt;\n"
			+ "CREATE TABLE rebuilt (id text);\n"
			+ "CREATE TABLE IF NOT EXISTS public.fork_copies (id uuid);\n",
		],
	]);
	expect([...live.keys()]).toEqual(["channels", "channel_threads", "rebuilt", "fork_copies"]);
	let problems = checkStorageTables(
		docs([
			"docs/storage.md",
			[
				"| `channels` / `rebuilt` | Document and rebuilt tables. |",
				"Prose mentions `channel_threads` without a schema table row.",
			].join("\n"),
		]),
		facts({ storageTables: live }),
	);
	expect(messages(problems)).toEqual([
		"docs/storage.md:1: never names `channel_threads` in a schema table row, a live PostgreSQL "
		+ "table created by 001_init.sql. Document it in the schema tables, or add it to "
		+ "EXCEPTIONS.storageTablesUndocumented with the reason.",
		"docs/storage.md:1: never names `fork_copies` in a schema table row, a live PostgreSQL table "
		+ "created by 002_replace.sql. Document it in the schema tables, or add it to "
		+ "EXCEPTIONS.storageTablesUndocumented with the reason.",
	]);
});
