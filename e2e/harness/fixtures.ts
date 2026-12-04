import { e2ePort } from "../ports";

/**
 * Fixed values shared between the harness preload (running inside the spawned
 * server process) and the Playwright test (running in a separate process).
 *
 * Playwright cannot see in-process state from the server it spawned, so the
 * fake GitHub MCP server exposes its captured calls over its own fixed local
 * port instead. Clear of #157's 8790/8791 and of the 8898-8971 band the unit
 * suites use.
 */
export const FAKE_MCP_PORT = e2ePort("fake-mcp");

export const READER_REPLY = "Reader answer: said again without any tool.";

export const PULL_REQUESTS = [
	{ number: 42, title: "Restring the harp section", state: "open" },
];

/**
 * What the scripted Planner writes between its tool steps for `TEXT-BLOCKS-ONE` and
 * `TEXT-BLOCKS-MANY`, a block after each step: an empty block, one of whitespace and a rule, which
 * Chat does not draw, among the words, as a long turn writes them.
 */
export const TEXT_BLOCKS = {
	ONE: ["Probe the associated-future-type design."],
	MANY: [
		"Probe the associated-future-type design.",
		"",
		" \n\n",
		"Now rerun the same edit script (spec unchanged otherwise).",
		"---",
		"Now the final mutation run with the robust check.",
	],
};
