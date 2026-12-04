import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { AGENTS } from "@chopin/protocol/agents";

import type { CodingAgent } from "@chopin/protocol/agents";

const ROOT = join(import.meta.dir, "../../../..");

/** A table as dprint formats it: each column as wide as its widest cell. */
function table(head: string[], rows: string[][]): string {
	let widths = head.map((cell, column) =>
		Math.max(cell.length, ...rows.map(row => row[column]!.length))
	);
	let line = (cells: string[]) =>
		`| ${cells.map((cell, column) => cell.padEnd(widths[column]!)).join(" | ")} |`;
	return [line(head), line(widths.map(width => "-".repeat(width))), ...rows.map(line)].join("\n");
}

let code = (words: string[]) => `\`${words.join(" ")}\``;
/** What follows `chopin connect` for an agent: `--agent` and its id. */
let agentArguments = (agent: CodingAgent) => ["--agent", agent.id];
let name = (agent: CodingAgent) => `[${agent.name}](${agent.docs})`;
let tested = (agent: CodingAgent) => agent.testedWithChopin ? "Yes" : "No";

/** What each agent's microVMs install, at the versions this release pins. */
let image = (agent: CodingAgent) => agent.image.map(spec => code([spec])).join(", ");

/** The table docs/chopin-cli.md shows, from the agent list the Machines page uses. */
function guideTable(): string {
	return table(
		["Agent", "In its microVMs", "Connect with", "Runs", "Tested with Chopin"],
		AGENTS.map(agent => [
			name(agent),
			image(agent),
			code(agentArguments(agent)),
			code([...agent.env, ...agent.acp]),
			tested(agent),
		]),
	);
}

/** The README's shorter table. */
function readmeTable(): string {
	return table(
		["Agent", "In its microVMs", "Connect with", "Tested with Chopin"],
		AGENTS.map(agent => [name(agent), image(agent), code(agentArguments(agent)), tested(agent)]),
	);
}

/** The table in a Markdown file whose header starts `| Agent `, so a failure shows only it. */
async function documented(path: string): Promise<string> {
	let lines = (await readFile(join(ROOT, path), "utf8")).split("\n");
	let start = lines.findIndex(line => line.startsWith("| Agent "));
	if (start < 0) return `no agent table in ${path}`;
	let end = lines.findIndex((line, index) => index > start && !line.startsWith("|"));
	return lines.slice(start, end).join("\n");
}

// To change a table, change the agent list, then paste the expected table this prints.
test("the setup guide's agent table matches the agent list", async () => {
	expect(await documented("docs/chopin-cli.md")).toBe(guideTable());
});

test("the README's agent table matches the agent list", async () => {
	expect(await documented("README.md")).toBe(readmeTable());
});
