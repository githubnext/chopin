#!/usr/bin/env bun
/**
 * What the connector writes to its terminal: each write to stdout or stderr, and each call of the
 * output helpers that write as they are given (`say`, `error`), takes literal text, text made of
 * literals, numbers and the terminal's own styles, or `shownText(...)` and `errorLine(...)` of
 * anything else, so nothing Chopin or an agent said reaches it with an escape or control in it
 * (see apps/connector/src/terminal-text.ts). An expression that is the connector's own text, as a
 * path or a setting this machine's owner gave, is named in EXEMPT, by file, with why. Tests, and
 * the helpers that sanitize what they are given (output.ts), are not checked.
 */

import { parse } from "@babel/parser";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const ROOT = dirname(import.meta.dir);
const FOLDER = "apps/connector/src";

/** The helpers that write what they are given as it is, beside stdout's and stderr's own writes. */
const WRITERS = new Set(["say", "error", "write", "log", "warn", "info"]);
/** What makes text safe: the sanitizer, and the terminal's own styles of safe text. */
const SANITIZERS = new Set(["shownText", "errorLine"]);
const STYLES = new Set(["bold", "dim", "underline", "cyan", "green", "red"]);

/**
 * The functions a file writes to the terminal through, which write what they are given as it is:
 * their calls are checked as a write is, by how the file calls them.
 */
export const WRITER_FUNCTIONS: Record<string, string[]> = {
	"drain.ts": ["options.say"],
	"planner-spare.ts": ["dim"],
};

/**
 * Expressions that are the connector's own text, not Chopin's or an agent's, by the file they are
 * written in: its own name and version, and what this machine's owner gave it or it made itself.
 */
export const EXEMPT: Record<string, Record<string, string>> = {
	"background.ts": {
		path: "a path in chopin's own state",
		"said(error)": "what this machine's file system or process said of chopin's own work",
		what: "chopin's own words for the work it couldn't do",
	},
	"drain.ts": {
		directory: "the state folder this machine's owner named",
		"held.pid": "a process of this machine",
		left: "chopin's own count of what still runs",
	},
	"machine-sandbox.ts": {
		"NVX_RELEASE.version": "the release chopin pins",
		"MXC_RELEASE.version": "the release chopin pins",
		"imageName(recipes)": "the name chopin gives an image of the owner's install commands",
		'builtName(recipes, "win32")': "the name chopin gives an image of the owner's install commands",
		"buildingWords(recipes)": "chopin's own words for the image it builds",
		'buildingWords(recipes, "win32")': "chopin's own words for the image it builds",
		"basename(disk)": "a Planner disk in chopin's own state",
		why: "what this machine said of chopin's own disk or Windows session",
		detail: "chopin's own words for a start it tries again",
		megabytes: "a count",
		"recipe.name": "the name chopin gives a tool it installs",
		what: "chopin's own name for a launch",
		line: "chopin's own words for this machine's Windows sign-in",
	},
	"machine.ts": { url: "the server this machine's owner pairs it with" },
	"main.ts": {
		SELF: "chopin's own name",
		VERSION: "chopin's own version",
		HELP: "chopin's own help",
		url: "the server this machine's owner connects to",
		label: "the name this machine's owner gives it",
		word: "a program this machine's owner named",
		found: "where this machine's shell finds that program",
		"seen.stable": "where this machine's shell finds that program",
		'unsupportedWords(problem).join("\\n")': "chopin's own words for what this machine can't run",
		"preparedRecord.mxc.version": "the release chopin pins",
		"known.name": "a built-in agent's name",
		"known.unattended.setting": "a built-in agent's setting",
		"resourcesWords(pool, uncapped)": "chopin's own words for this machine's limits",
		"sandboxLabel(report)": "chopin's own words for where agents run",
		"report.line": "storeReport's line, which shows Chopin's words as the terminal does",
		"formatStatus(report)": "status's lines, which show what Chopin said as the terminal does",
		"JSON.stringify(report, null, 2)": "status --json for programs to read, with JSON's escapes",
		"installed.manager": "this machine's service manager",
		"installed.definition": "a file this machine's service manager reads",
		"installed.log": "a file of this machine's",
		"restarted.manager": "this machine's service manager",
		"status.state": "what this machine's service manager says",
		"status.manager": "this machine's service manager",
		"status.pid": "a process of this machine",
		"status.definition": "a file this machine's service manager reads",
		"status.log": "a file of this machine's",
		"removed.definition": "a file this machine's service manager read",
		note: "what installing the service on this machine noted",
		"lines(status.notes)": "what this machine's service manager noted",
		"lines(removed.notes)": "what this machine's service manager noted",
		line: "drain's lines (drain.ts), checked as its `say`",
		error: "what nothing caught, said once it is let go of",
		"error.message":
			"an error of chopin's own, Chopin's words in one shown as the terminal does where they enter (ConnectorError)",
		"connectorMessage(error)": "chopin's own words for a refusal it knows",
	},
	"planner-spare.ts": { text: "dim's text, checked as dim is called (WRITER_FUNCTIONS)" },
	"planner.ts": {
		reason: "shownText of what Chopin or the backend said, kept for the record too",
		"plain(shownText(why, { masked }))": "shownText's line, shortened, its home named ~",
	},
	"update.ts": { question: "chopin's own question" },
	"windows-setup.ts": {
		devPrograms: "a folder this machine's owner named",
		"ran.code": "an exit code",
		'smb.exceptions.join("\\n")': "the servers this machine's own setting excepts",
		"line.text": "chopin's own words for what its Windows setup did",
		"smb.error": "what this machine's PowerShell said of its own setting",
		'saidWords({ c: "ntlm-unrecorded" }, "allow-ntlm").line': "chopin's own words",
	},
	"windows-tools.ts": { message: "chopin's own words for its tools store" },
};

type Node =
	& { type: string; start: number; end: number; loc: { start: { line: number } } }
	& Record<
		string,
		unknown
	>;

/** The text of `node` in `source`. */
const text = (source: string, node: Node) => source.slice(node.start, node.end);

/** Whether `node`, an argument of a write, is safe for the terminal, given `exempt`. */
function safe(node: Node, source: string, exempt: Record<string, string>): boolean {
	if (Object.hasOwn(exempt, text(source, node))) return true;
	switch (node.type) {
		case "StringLiteral":
		case "NumericLiteral":
		case "BooleanLiteral":
		case "NullLiteral":
			return true;
		case "TemplateLiteral":
			return (node.expressions as Node[]).every(part => safe(part, source, exempt));
		case "BinaryExpression":
			// Anything but text joined: a number, or a count shown from one.
			return node.operator !== "+" || (node.left as Node).type === "NumericLiteral"
				|| (node.right as Node).type === "NumericLiteral"
				|| safe(node.left as Node, source, exempt) && safe(node.right as Node, source, exempt);
		case "UnaryExpression":
		case "UpdateExpression":
			return true;
		case "ConditionalExpression":
			return safe(node.consequent as Node, source, exempt)
				&& safe(node.alternate as Node, source, exempt);
		case "LogicalExpression":
			return safe(node.left as Node, source, exempt) && safe(node.right as Node, source, exempt);
		case "SpreadElement":
		case "TSAsExpression":
		case "TSNonNullExpression":
		case "ParenthesizedExpression":
			return safe((node.argument ?? node.expression) as Node, source, exempt);
		case "ArrayExpression":
			return (node.elements as Node[]).every(element => safe(element, source, exempt));
		case "CallExpression": {
			let callee = node.callee as Node;
			let name = callee.type === "Identifier"
				? callee.name as string
				: callee.type === "MemberExpression" && (callee.property as Node).type === "Identifier"
				? (callee.property as Node).name as string
				: undefined;
			if (name && SANITIZERS.has(name)) return true;
			let args = node.arguments as Node[];
			// A style, or a join of parts, is as safe as what it styles or joins, and a map as what each
			// item becomes.
			if (name && (STYLES.has(name) || name === "join") && callee.type !== "Identifier") {
				return (name === "join" ? [callee.object as Node, ...args] : args).every(part =>
					safe(part, source, exempt)
				);
			}
			let made = args[0];
			if (name === "map" && made?.type === "ArrowFunctionExpression") {
				return (made.body as Node).type !== "BlockStatement"
					&& safe(made.body as Node, source, exempt);
			}
			// A number, as the terminal shows one.
			return callee.type === "MemberExpression" && (callee.object as Node).type === "Identifier"
				&& (callee.object as Node).name === "Math";
		}
		case "MemberExpression":
			return (node.property as Node).type === "Identifier"
				&& (node.property as Node).name === "length";
		default:
			return false;
	}
}

/** The writes in `source`, the file `file`, whose arguments aren't safe: each as `line: call`. */
export function unsafeWrites(source: string, file: string): string[] {
	let exempt = EXEMPT[file] ?? {};
	let tree = parse(source, { sourceType: "module", plugins: ["typescript"] }) as unknown as Node;
	let found: string[] = [];
	let visit = (node: unknown) => {
		if (!node || typeof node !== "object") return;
		if (Array.isArray(node)) {
			for (let child of node) visit(child);
			return;
		}
		let current = node as Node;
		if (current.type === "CallExpression") {
			let callee = current.callee as Node;
			if (
				writes(callee, source, file)
				&& !(current.arguments as Node[]).every(argument => safe(argument, source, exempt))
			) {
				found.push(`${current.loc.start.line}: ${text(source, current).split("\n")[0]}`);
			}
		}
		for (let [key, child] of Object.entries(current)) {
			if (key !== "loc" && key !== "leadingComments" && key !== "trailingComments") visit(child);
		}
	};
	visit(tree);
	return found;
}

/**
 * Whether `callee`, called in `file`, writes to the terminal: stdout's or stderr's own write, the
 * console's, an output's `say` and `error`, or a function of the file's that writes what it is given
 * (WRITER_FUNCTIONS).
 */
function writes(callee: Node, source: string, file: string): boolean {
	if (WRITER_FUNCTIONS[file]?.includes(text(source, callee))) return true;
	if (callee.type !== "MemberExpression" || (callee.property as Node).type !== "Identifier") {
		return false;
	}
	if (!WRITERS.has((callee.property as Node).name as string)) return false;
	let object = text(source, callee.object as Node);
	let name = (callee.property as Node).name as string;
	if (name === "write") return /^process\.std(?:out|err)$/.test(object);
	if (object === "console") return true;
	return (name === "say" || name === "error") && /(?:^|\.)output$|^createOutput\(\)$/.test(object);
}

if (import.meta.main) {
	let problems = readdirSync(join(ROOT, FOLDER))
		.filter(file => file.endsWith(".ts") && !file.endsWith(".test.ts") && file !== "output.ts")
		.flatMap(file =>
			unsafeWrites(readFileSync(join(ROOT, FOLDER, file), "utf8"), file).map(line =>
				`${FOLDER}/${file}:${line}`
			)
		);
	if (problems.length) {
		console.error(
			`What the connector writes to its terminal is literal, or shownText(...) of what Chopin or an `
				+ `agent said (apps/connector/src/terminal-text.ts). Wrap each of these, or name the `
				+ `connector's own text in EXEMPT in scripts/check-terminal-text.ts, with why:\n  ${
					problems.join("\n  ")
				}`,
		);
		process.exit(1);
	}
}
