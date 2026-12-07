#!/usr/bin/env bun
/**
 * Fails when a doc names something the code doesn't have: a link or anchor, a repository path, a
 * `bun run` script, a `chopin` command or option, an MCP tool, an environment variable, quoted
 * interface copy, a pinned version, or a live PostgreSQL migration table missing from
 * `docs/storage.md`. Each problem names the doc line, what is stale, the code it was compared with,
 * and the fix. It reads files only, so it needs no network.
 *
 * An exception goes in `EXCEPTIONS`, with the reason it is true.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix } from "node:path";

export type Problem = { file: string; line: number; message: string };

/** The code's side of every rule, read from the repository (`readFacts`) or given by a test. */
export type Facts = {
	/** Every file and folder under the root, relative, with `/`. */
	files: Set<string>;
	dirs: Set<string>;
	/** Script names by the folder of their `package.json` (`""` for the root). */
	scripts: Map<string, Set<string>>;
	cli: {
		commands: Set<string>;
		/** Every option any `chopin` command accepts, with the command that accepts it. */
		options: Map<string, string>;
		exitCodes: string[];
		environment: string[];
	};
	mcpTools: string[];
	/** Environment variables read, with where: `file:line`. */
	serverEnv: Map<string, string>;
	connectorEnv: Map<string, string>;
	/** The text of every shipped source file, for quoted interface copy. */
	copy: string;
	/** Pinned versions by name, with the file that pins each. */
	pins: Map<string, { version: string; source: string }>;
	/** Live PostgreSQL tables from migrations, with the migration file that creates each. */
	storageTables: Map<string, string>;
	/** A file's text, for the anchors of a page the docs link to. */
	read(path: string): string;
};

export const EXCEPTIONS = {
	paths: {
		"apps/web/dist": "the web build's output, made by `bun run build`",
		"e2e/.scratch/design-audit-client":
			"the design audit's client build, made by `bun run design:browser`",
		"e2e/playwright-report/design": "Playwright's report folder, made by a design run",
		"e2e/playwright-report/design/index.html": "Playwright's report, made by a design run",
		"e2e/test-results/design": "Playwright's results folder, made by a design run",
	},
	/** Paths in another repository that a provenance note quotes. */
	upstreamPaths: {
		"packages/ui/": "assistant-ui's repository, quoted in THIRD_PARTY_NOTICES.md",
		"skills/seecode/": "SeeCode's repository, quoted in packages/diagrams/PROVENANCE.md",
	},
	pathDocs: {
		"docs/hosted-endpoints-design.md": "a design record that also names files its plan adds later",
	},
	cliNotCommands: {
		update: "AGENTS.md lists it among commands chopin no longer has",
		runs: "the start of an error chopin prints, quoted in chopin-cli.md's troubleshooting table",
	},
	cliUndocumented: {
		"--dev-programs":
			"a developer option of `windows setup` for chopin's own Windows tests, kept out of `chopin help`",
		"--service":
			"how the service `connect --install-service` installs runs chopin, never typed by a person, kept out of `chopin help`",
	},
	serverEnvUndocumented: {
		APPDATA: "an operating system variable",
		PATH: "an operating system variable: the server looks up `openssl` on it for SNAPSHOT_IMAGES",
		IDENTITY_ENDPOINT:
			"set by Azure App Service and Container Apps for a managed identity, never by an operator",
		IDENTITY_HEADER:
			"set by Azure App Service and Container Apps for a managed identity, never by an operator",
		LOCALAPPDATA: "an operating system variable",
		USERPROFILE: "an operating system variable",
		XDG_CONFIG_HOME: "an operating system variable, default of CHOPIN_LOCAL_CREDENTIALS_DIR",
		NODE_ENV: "development only: guards the fixture injectors",
		DEV_COMMENTS: "development only: injects fixture comments",
		DEV_QUESTIONS: "development only: injects fixture questions",
		PGDATABASE: "read only to list the names MACHINE_STORE_URL's administrator database may have",
		PG_DATABASE: "read only to list the names MACHINE_STORE_URL's administrator database may have",
	},
	connectorEnvUndocumented: {
		HOME: "an operating system variable",
		LOCALAPPDATA: "an operating system variable",
		PROGRAMDATA: "an operating system variable",
		SYSTEMROOT: "an operating system variable",
		CHOPIN_BRIDGE_ORIGIN: "set by chopin inside a launch, not by an operator",
		CHOPIN_BRIDGE_ROOT: "set by chopin inside a launch, not by an operator",
	},
	envDocumentedNotRead: {
		AI_GATEWAY_API_KEY: "read by the bundled @bastani/atomic-ai provider",
	},
	mcpNames: {} as Record<string, string>,
	quotedCopy: {} as Record<string, string>,
	storageTablesUndocumented: {} as Record<string, string>,
} as const;

const USED = new Set<string>();

/** Whether `EXCEPTIONS[group]` lets `key` through, noting that the exception is still needed. */
function allowed(group: keyof typeof EXCEPTIONS, key: string): boolean {
	let found = Object.hasOwn(EXCEPTIONS[group], key);
	if (found) USED.add(`${group}.${key}`);
	return found;
}

/** Exceptions no doc needs anymore, which should go. */
export function unusedExceptions(): string[] {
	return Object.entries(EXCEPTIONS).flatMap(([group, entries]) =>
		Object.keys(entries).filter(key => !USED.has(`${group}.${key}`)).map(key => `${group}.${key}`)
	);
}

const PATH_PREFIX = /^(?:apps|packages|scripts|docs|e2e|evals|deploy|skills)\//;
const CLI_DOCS = /^docs\/(?:chopin-cli\.md|sessions\/[^/]+\.md|pool-[^/]+\.md)$/;
const ENV_NAME = "[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*";

function escaped(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** How many single-letter edits turn `a` into `b`. */
function editDistance(a: string, b: string): number {
	let row = Array.from({ length: b.length + 1 }, (_, index) => index);
	for (let i = 1; i <= a.length; i++) {
		let previous = row[0]!;
		row[0] = i;
		for (let j = 1; j <= b.length; j++) {
			let current = row[j]!;
			row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
			previous = current;
		}
	}
	return row[b.length]!;
}

/** The closest of `known` to `word`, if close enough to be what was meant: "Did you mean …?". */
export function closest(word: string, known: Iterable<string>): string {
	let best: [string, number] | undefined;
	for (let candidate of known) {
		let score = editDistance(word, candidate);
		if (!best || score < best[1]) best = [candidate, score];
	}
	return best && best[1] <= Math.max(2, Math.floor(word.length / 5))
		? ` Did you mean ${best[0]}?`
		: "";
}

/**
 * One line of a doc: its inline code spans outside fenced code, and inside a shell fence the
 * command it holds, continued lines joined and comments dropped.
 */
type Line = { number: number; text: string; fenced: boolean; spans: string[]; command?: string };

const SHELLS = new Set(["bash", "sh", "shell", "console", "zsh", "powershell", "pwsh", "ps1"]);

function linesOf(text: string): Line[] {
	let fence: string | undefined;
	let continued: Line | undefined;
	return text.split("\n").map((text, index) => {
		let opener = /^\s*(?:```|~~~)\s*(\S*)/.exec(text);
		let line: Line = { number: index + 1, text, fenced: true, spans: [] };
		if (opener) {
			fence = fence === undefined ? opener[1]!.toLowerCase() : undefined;
			continued = undefined;
			return line;
		}
		if (fence === undefined) {
			return {
				...line,
				fenced: false,
				spans: [...text.matchAll(/`([^`\n]+)`/g)].map(match => match[1]!),
			};
		}
		if (!SHELLS.has(fence)) return line;
		let command = text.replace(/(?:^|\s)#.*$/, "").trim();
		if (continued) {
			continued.command = `${continued.command} ${command.replace(/\\$/, "")}`;
			if (!command.endsWith("\\") && !command.endsWith("`")) continued = undefined;
			return line;
		}
		line.command = command.replace(/[\\`]$/, "");
		if (/[\\`]$/.test(command)) continued = line;
		return line;
	});
}

/** The code a line holds: its shell command inside a shell fence, else its inline code spans. */
function codeOf(line: Line): string[] {
	return line.command === undefined ? line.spans : [line.command];
}

/** GitHub's anchor for a heading: lowercase, punctuation dropped, spaces as hyphens. */
export function slug(heading: string): string {
	return heading
		.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/`/g, "")
		.trim()
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s_-]/gu, "")
		.replace(/\s/g, "-");
}

export function anchors(text: string): Set<string> {
	let found = new Set<string>();
	let counts = new Map<string, number>();
	for (let line of linesOf(text)) {
		if (line.fenced) continue;
		for (let id of line.text.matchAll(/<a\s+(?:id|name)="([^"]+)"/g)) found.add(id[1]!);
		let heading = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line.text);
		if (!heading) continue;
		let base = slug(heading[1]!);
		let count = counts.get(base) ?? 0;
		found.add(count ? `${base}-${count}` : base);
		counts.set(base, count + 1);
	}
	return found;
}

/** Rule 1: every relative link reaches a file, and every #anchor a heading. */
export function checkLinks(docs: Map<string, string>, facts: Facts): Problem[] {
	let problems: Problem[] = [];
	for (let [file, text] of docs) {
		for (let line of linesOf(text)) {
			if (line.fenced) continue;
			let prose = line.text.replace(/`[^`\n]*`/g, "");
			let targets = [
				...[...prose.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)].map(match => match[1]!),
				...[...prose.matchAll(/^\s*\[[^\]]+\]:\s+(\S+)/g)].map(match => match[1]!),
				...[...prose.matchAll(/<a\s[^>]*href="([^"]+)"/g)].map(match => match[1]!),
			];
			for (let target of targets) {
				if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("/")) continue;
				let [path, anchor] = target.split("#") as [string, string | undefined];
				let decoded: string;
				try {
					decoded = decodeURI(path);
				} catch {
					problems.push({
						file,
						line: line.number,
						message: `links to ${path}, whose % escapes aren't valid. Write the path as it is, `
							+ "with %20 for a space.",
					});
					continue;
				}
				let dest = path ? posix.normalize(posix.join(posix.dirname(file), decoded)) : file;
				if (path && !facts.files.has(dest) && !facts.dirs.has(dest.replace(/\/$/, ""))) {
					problems.push({
						file,
						line: line.number,
						message: `links to ${dest}, which doesn't exist. Fix the path, or remove the link.${
							closest(dest, facts.files)
						}`,
					});
					continue;
				}
				if (!anchor || !dest.endsWith(".md")) continue;
				let known = anchors(docs.get(dest) ?? facts.read(dest));
				if (known.has(anchor)) continue;
				problems.push({
					file,
					line: line.number,
					message: `links to #${anchor} in ${dest}, which has no such heading. Link to the `
						+ `heading's anchor as GitHub writes it.${closest(anchor, known)}`,
				});
			}
		}
	}
	return problems;
}

/** Rule 2: a repository path in code font is a file or folder that exists. */
export function checkPaths(docs: Map<string, string>, facts: Facts): Problem[] {
	let problems: Problem[] = [];
	for (let [file, text] of docs) {
		if (allowed("pathDocs", file)) continue;
		for (let line of linesOf(text)) {
			for (let span of line.spans) {
				let path = span.replace(/(?::\d+(?:-\d+)?|#.*)$/, "").replace(/\/$/, "");
				if (!PATH_PREFIX.test(path) || /\s/.test(path)) continue;
				if (/[*<>{}…]|\/[A-Z][A-Z0-9_]{2,}(?:\/|\.|$)/.test(path)) continue;
				if (facts.files.has(path) || facts.dirs.has(path)) continue;
				if (allowed("paths", path)) continue;
				let upstream = Object.keys(EXCEPTIONS.upstreamPaths).find(prefix =>
					path.startsWith(prefix)
				);
				if (upstream && allowed("upstreamPaths", upstream)) continue;
				problems.push({
					file,
					line: line.number,
					message: `names \`${path}\`, which doesn't exist. Fix the path, or write an example `
						+ "path with an ALL_CAPS placeholder.",
				});
			}
		}
	}
	return problems;
}

/** Rule 3: `bun run NAME` names a script a package.json has. */
export function checkScripts(docs: Map<string, string>, facts: Facts): Problem[] {
	let problems: Problem[] = [];
	let all = new Set([...facts.scripts.values()].flatMap(names => [...names]));
	for (let [file, text] of docs) {
		for (let line of linesOf(text)) {
			for (let piece of codeOf(line)) {
				for (let match of piece.matchAll(/\bbun run ([a-z0-9][\w:./-]*)/g)) {
					let name = match[1]!.replace(/[.:]+$/, "");
					if (all.has(name) || /[/]|\.(?:ts|js|mjs)$/.test(name)) continue;
					problems.push({
						file,
						line: line.number,
						message: `runs \`bun run ${name}\`, but no package.json has a \`${name}\` script `
							+ `(the root package.json has ${
								[...facts.scripts.get("") ?? []].sort().join(", ")
							}). Name a script that exists.${closest(name, all)}`,
					});
				}
			}
		}
	}
	return problems;
}

/** Rule 4: `chopin` commands and options the connector accepts, and its help in the guide. */
export function checkCli(docs: Map<string, string>, facts: Facts): Problem[] {
	let problems: Problem[] = [];
	let accepted = [...facts.cli.options.keys()].sort().join(", ");
	let option = (file: string, line: number, name: string) => {
		if (facts.cli.options.has(name)) return;
		problems.push({
			file,
			line,
			message:
				`names \`${name}\`, which no \`chopin\` command accepts (apps/connector/src/main.ts's `
				+ `parseArgs and windows-setup.ts's WINDOWS_OPTIONS accept ${accepted}). Fix the name.${
					closest(name, facts.cli.options.keys())
				}`,
		});
	};
	for (let [file, text] of docs) {
		for (let line of linesOf(text)) {
			for (let piece of codeOf(line)) {
				let calls = piece.matchAll(
					/(?:^|[$;|&(]\s*|\bsudo\s+)(?:[A-Z_]+=\S+\s+)*chopin ([a-z][a-z-]*)([^;|&)]*)/g,
				);
				for (let [, word, rest] of calls) {
					if (!facts.cli.commands.has(word!) && !allowed("cliNotCommands", word!)) {
						problems.push({
							file,
							line: line.number,
							message:
								`runs \`chopin ${word}\`, but apps/connector/src/main.ts's COMMANDS has no \`${word}\` `
								+ `(it has ${
									[...facts.cli.commands].filter(name => !name.startsWith("-")).join(", ")
								}). Name a command that exists.${closest(word!, facts.cli.commands)}`,
						});
					}
					// What follows a bare `--` goes to the agent, not to chopin.
					let own = rest!.split(/\s--(?:\s|$)/)[0]!;
					for (let match of own.matchAll(/(?:^|\s)(--[a-z][a-z-]*)/g)) {
						option(file, line.number, match[1]!);
					}
				}
				// A guide names an option on its own, such as `--prepare` or `--install COMMAND`.
				if (CLI_DOCS.test(file) && line.command === undefined && /^--[a-z]/.test(piece)) {
					option(file, line.number, /^(--[a-z][a-z-]*)/.exec(piece)![1]!);
				}
			}
		}
	}
	let guide = docs.get("docs/chopin-cli.md");
	if (guide === undefined) return problems;
	let named = (word: string) => new RegExp(`(?:^|[^\\w-])${escaped(word)}(?![\\w-])`).test(guide);
	for (let [option, command] of facts.cli.options) {
		if (named(option) || allowed("cliUndocumented", option)) continue;
		problems.push({
			file: "docs/chopin-cli.md",
			line: 1,
			message: `never names \`${option}\`, which \`chopin ${command}\` accepts (apps/connector/src/`
				+ "main.ts). Document it, or add it to EXCEPTIONS.cliUndocumented with the reason.",
		});
	}
	for (let code of facts.cli.exitCodes) {
		if (new RegExp(`\\|\\s*\`${escaped(code)}\`\\s*\\|`).test(guide)) continue;
		problems.push({
			file: "docs/chopin-cli.md",
			line: 1,
			message:
				`has no row for exit code \`${code}\`, which \`chopin help\` lists (apps/connector/src/`
				+ "main.ts HELP). Add it to the exit codes table in the help's words.",
		});
	}
	for (let name of facts.cli.environment) {
		if (guide.includes(name)) continue;
		problems.push({
			file: "docs/chopin-cli.md",
			line: 1,
			message:
				`never names ${name}, which \`chopin help\` lists under Environment (apps/connector/src/`
				+ "main.ts HELP). Document it.",
		});
	}
	return problems;
}

/**
 * Rule 5: the MCP tool reference names every tool, and neither MCP page (the reference and the
 * guide to connecting a client) names anything else as one.
 */
export function checkMcp(docs: Map<string, string>, facts: Facts): Problem[] {
	let problems: Problem[] = [];
	let tools = new Set(facts.mcpTools);
	let verbs = new Set(facts.mcpTools.map(tool => tool.split("_")[0]!));
	let reference = docs.get("docs/mcp-tools.md");
	if (reference !== undefined) {
		for (let tool of tools) {
			if (new RegExp(`\\b${escaped(tool)}\\b`).test(reference)) continue;
			problems.push({
				file: "docs/mcp-tools.md",
				line: 1,
				message:
					`never names \`${tool}\`, an MCP tool in apps/server/src/mcp.ts's TOOLS. Document it.`,
			});
		}
	}
	for (let file of ["docs/mcp-tools.md", "docs/local-agent-mcp.md"]) {
		let guide = docs.get(file);
		if (guide !== undefined) problems.push(...misnamedTools(file, guide, tools, verbs));
	}
	return problems;
}

/** The snake_case names on `file` that start as a tool does but aren't one. */
function misnamedTools(
	file: string,
	guide: string,
	tools: Set<string>,
	verbs: Set<string>,
): Problem[] {
	let problems: Problem[] = [];
	for (let line of linesOf(guide)) {
		for (let span of line.spans) {
			// A snake_case name that starts as a tool does, such as `read_documents`, is meant as one;
			// others, such as the OAuth error `insufficient_scope`, aren't.
			if (!/^[a-z]+(?:_[a-z]+)+$/.test(span) || tools.has(span)) continue;
			if (!verbs.has(span.split("_")[0]!)) continue;
			if (allowed("mcpNames", span)) continue;
			problems.push({
				file,
				line: line.number,
				message: `names \`${span}\`, which isn't an MCP tool (apps/server/src/mcp.ts's TOOLS has ${
					[...tools].join(", ")
				}). Fix the name, or add it to EXCEPTIONS.mcpNames with what it is.${closest(span, tools)}`,
			});
		}
	}
	return problems;
}

/**
 * The full names a line of a table means by `NAME` / `_SUFFIX` / `_SUFFIX`: each suffix either
 * replaces the base's last words or follows it, whichever a reader of the code would find.
 */
function expandNames(line: string, known: Set<string>): { name: string; guessed: boolean }[] {
	let out: { name: string; guessed: boolean }[] = [];
	let base: string | undefined;
	for (let match of line.matchAll(new RegExp(`\`(${ENV_NAME}|_[A-Z0-9_]+)\``, "g"))) {
		let token = match[1]!;
		if (!token.startsWith("_")) {
			if (token.includes("_")) base = token;
			out.push({ name: token, guessed: false });
			continue;
		}
		if (!base) continue;
		let words = base.split("_");
		let candidates = [
			...words.slice(1).map((_, index) =>
				words.slice(0, words.length - 1 - index).join("_") + token
			),
			base + token,
		];
		let hit = candidates.find(candidate => known.has(candidate));
		out.push({ name: hit ?? candidates[0]!, guessed: !hit });
	}
	return out;
}

/** Rule 6: environment variables the code reads are documented, and documented ones are read. */
export function checkEnvironment(docs: Map<string, string>, facts: Facts): Problem[] {
	let problems: Problem[] = [];
	type Group = "serverEnvUndocumented" | "connectorEnvUndocumented";
	let pages: [string, Map<string, string>, Group, string][] = [
		["docs/self-hosting.md", facts.serverEnv, "serverEnvUndocumented", "the server"],
		["docs/chopin-cli.md", facts.connectorEnv, "connectorEnvUndocumented", "the connector"],
	];
	let read = new Set([...facts.serverEnv.keys(), ...facts.connectorEnv.keys()]);
	// A process with a page of its own, such as the git proxy, may list its settings there.
	let tabled = new Set<string>();
	for (let [file, text] of docs) {
		if (!file.startsWith("docs/")) continue;
		for (let line of linesOf(text)) {
			if (!line.text.startsWith("| `")) continue;
			for (let { name } of expandNames(line.text.split("|")[1]!, read)) tabled.add(name);
		}
	}
	for (let [file, reads, group, who] of pages) {
		let page = docs.get(file);
		if (page === undefined) continue;
		let documented = new Set<string>();
		for (let line of linesOf(page)) {
			for (let { name } of expandNames(line.text, read)) documented.add(name);
		}
		for (let [name, where] of reads) {
			let named = new RegExp(`(?<![A-Z0-9_])${escaped(name)}(?![A-Z0-9_])`).test(page);
			if (documented.has(name) || named || tabled.has(name) || allowed(group, name)) continue;
			problems.push({
				file,
				line: 1,
				message: `never names ${name}, which ${who} reads (${where}). Document it, or add it to `
					+ `EXCEPTIONS.${group} with the reason an operator never sets it.`,
			});
		}
	}
	let page = docs.get("docs/self-hosting.md");
	if (page !== undefined) {
		for (let line of linesOf(page)) {
			if (!line.text.startsWith("| `")) continue;
			let first = line.text.split("|")[1]!;
			for (let { name, guessed } of expandNames(first, read)) {
				if (read.has(name) || allowed("envDocumentedNotRead", name)) continue;
				problems.push({
					file: "docs/self-hosting.md",
					line: line.number,
					message: guessed
						? `documents ${name}, but no suffix of that row completes to a variable the code reads. `
							+ "Spell the full name."
						: `documents ${name}, which nothing in apps/ or packages/ reads. Remove the row, or add `
							+ "it to EXCEPTIONS.envDocumentedNotRead with what reads it.",
				});
			}
		}
	}
	return problems;
}

const PLACEHOLDER =
	/^(?:N|Nth|[A-Z][A-Z_]{1,}|@[A-Z_]+|\d[\d,.:]*|\d+(?:st|nd|rd|th)|\d+:\d+)[.,:;)]?$/;
const INTERPOLATION = String.raw`(?:\$\{[^}]{1,120}\}|\{[^}]{1,120}\})`;

function normalized(text: string): string {
	return text.replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/\\u2026/g, "…");
}

function copyPattern(words: (string | undefined)[]): RegExp {
	return new RegExp(
		words.map(word => {
			if (word === undefined) return INTERPOLATION;
			if (PLACEHOLDER.test(word)) {
				let tail = /[.,:;)]$/.test(word) ? word.slice(-1) : "";
				return `(?:${INTERPOLATION}|[\\w@.,:-]{1,40})${escaped(tail)}`;
			}
			return word.length > 3
				? `(?:${escaped(word)}|${escaped(word.slice(0, -1))}${INTERPOLATION})`
				: escaped(word);
		}).join(String.raw`\s+`),
	);
}

/** Whether `quoted` is copy some source produces, a value or two standing in for its blanks. */
export function producedBy(quoted: string, copy: string): boolean {
	let text = normalized(quoted);
	if (copy.includes(text)) return true;
	// A value written as several words, such as 3:45 PM, is one value in the source.
	let words = text.split(/\s+/).filter((word, index, all) =>
		!(index > 0 && PLACEHOLDER.test(word) && PLACEHOLDER.test(all[index - 1]!)
			&& !/[.,:;)]$/.test(all[index - 1]!))
	);
	if (copyPattern(words).test(copy)) return true;
	return words.length > 1
		&& words.some((_, index) =>
			copyPattern(words.map((word, at) => at === index ? undefined : word)).test(copy)
		);
}

/** Rule 7: copy quoted in code font, such as `"Starting on a machine"`, is copy the app shows. */
export function checkQuotedCopy(docs: Map<string, string>, facts: Facts): Problem[] {
	let problems: Problem[] = [];
	for (let [file, text] of docs) {
		for (let line of linesOf(text)) {
			for (let span of line.spans) {
				// One quoted word is usually a value, such as a JSON string, not copy.
				let match = /^"([A-Z0-9][^"]{3,160})"$/.exec(span);
				if (!match || !/\s/.test(match[1]!) || allowed("quotedCopy", match[1]!)) continue;
				if (producedBy(match[1]!, facts.copy)) continue;
				problems.push({
					file,
					line: line.number,
					message: `quotes "${match[1]}", which no source in apps/ or packages/ shows. Quote the `
						+ "app's current words, or add it to EXCEPTIONS.quotedCopy with why it stays.",
				});
			}
		}
	}
	return problems;
}

/** The ways a doc writes a pinned version, each with the name of the pin it states. */
const PINNED: [RegExp, string | undefined][] = [
	[/(@?[a-z0-9][\w./-]*)@(\d+\.\d+\.\d+(?:-[\w.]+)?)(?![\d.:])/g, undefined],
	[/\bAtomic `(\d+\.\d+\.\d+(?:-[\w.]+)?)`/g, "@bastani/atomic"],
	[/install\.sh \| sh -s -- (\d+\.\d+\.\d+)/g, "chopin CLI"],
	[/CHOPIN_VERSION = '(\d+\.\d+\.\d+)'/g, "chopin CLI"],
	[/Node\.js `(\d+\.\d+\.\d+)`/g, "node"],
	[/Git for Windows `(\d+(?:\.\d+){2,3})`/g, "git-for-windows"],
	[/`@microsoft\/mxc-sdk` `(\d+\.\d+\.\d+)`/g, "@microsoft/mxc-sdk"],
	[/\bBun `?(\d+\.\d+\.\d+)`?/g, "bun"],
];

function pinnedIn(text: string): [string, string][] {
	return PINNED.flatMap(([pattern, name]) =>
		[...text.matchAll(pattern)].map(match =>
			(name ? [name, match[1]!] : [match[1]!, match[2]!]) as [string, string]
		)
	);
}

/** Rule 8: a version a doc pins is the one the code pins. */
export function checkPins(docs: Map<string, string>, facts: Facts): Problem[] {
	let problems: Problem[] = [];
	for (let [file, text] of docs) {
		for (let line of linesOf(text)) {
			for (let [name, version] of pinnedIn(line.text)) {
				let pin = facts.pins.get(name);
				if (!pin || pin.version === version) continue;
				problems.push({
					file,
					line: line.number,
					message:
						`pins ${name} ${version}, but ${pin.source} pins ${pin.version}. Write ${pin.version}.`,
				});
			}
		}
	}
	return problems;
}

/** Rule 9: every live PostgreSQL migration table is documented in a schema table row of docs/storage.md. */
export function checkStorageTables(docs: Map<string, string>, facts: Facts): Problem[] {
	let problems: Problem[] = [];
	let page = docs.get("docs/storage.md");
	if (page === undefined) return problems;
	let tabled = new Set<string>();
	for (let line of linesOf(page)) {
		if (line.fenced || !line.text.startsWith("| `")) continue;
		let first = line.text.split("|")[1]!;
		for (let match of first.matchAll(/`([a-z_][a-z0-9_]*)`/g)) {
			tabled.add(match[1]!);
		}
	}
	for (let [table, migration] of facts.storageTables) {
		if (tabled.has(table) || allowed("storageTablesUndocumented", table)) continue;
		problems.push({
			file: "docs/storage.md",
			line: 1,
			message: `never names \`${table}\` in a schema table row, a live PostgreSQL table created by `
				+ `${migration}. Document it in the schema tables, or add it to `
				+ "EXCEPTIONS.storageTablesUndocumented with the reason.",
		});
	}
	return problems;
}

export const RULES = [
	checkLinks,
	checkPaths,
	checkScripts,
	checkCli,
	checkMcp,
	checkEnvironment,
	checkQuotedCopy,
	checkPins,
	checkStorageTables,
];

export function checkDocs(docs: Map<string, string>, facts: Facts): Problem[] {
	return RULES.flatMap(rule => rule(docs, facts));
}

// ---------------------------------------------------------------- reading the repository

const ROOT = dirname(import.meta.dir);
const SKIPPED = new Set(["node_modules", ".git", "dist"]);
/** Folders whose Markdown isn't documentation: agents' skills, CI, research logs and datasets. */
const NOT_DOCS =
	/^(?:\.[^/]+\/|research\/|evals\/datasets\/(?!decisions-v1\/tools\/)|e2e\/\.scratch\/)/;

function walk(dir: string, files: Set<string>, dirs: Set<string>) {
	for (let entry of readdirSync(join(ROOT, dir))) {
		if (SKIPPED.has(entry)) continue;
		let path = dir ? `${dir}/${entry}` : entry;
		if (statSync(join(ROOT, path)).isDirectory()) {
			dirs.add(path);
			walk(path, files, dirs);
		} else {
			files.add(path);
		}
	}
}

function read(path: string): string {
	return readFileSync(join(ROOT, path), "utf8");
}

function lineAt(text: string, index: number): number {
	return text.slice(0, index).split("\n").length;
}

function sourceFiles(files: Set<string>, prefixes: string[]): string[] {
	return [...files].filter(file =>
		prefixes.some(prefix => file.startsWith(prefix))
		&& /\.(?:ts|tsx)$/.test(file)
		&& !/\.test\.|test-fixtures|\/testing\/|\.d\.ts$|\/design-audit\//.test(file)
	);
}

function environmentReads(files: string[], params: boolean): Map<string, string> {
	let reads = new Map<string, string>();
	let patterns = [
		new RegExp(`process\\.env\\.(${ENV_NAME})\\b`, "g"),
		new RegExp(`process\\.env\\[\\s*["'\`](${ENV_NAME})["'\`]\\s*\\]`, "g"),
		new RegExp(`Bun\\.env\\.(${ENV_NAME})\\b`, "g"),
	];
	for (let file of files) {
		let text = read(file);
		let here = [...patterns];
		if (params) here.push(new RegExp(`\\benv\\??\\.(${ENV_NAME})\\b(?!\\s*=[^=])`, "g"));
		if (/process\.env\[\s*name\s*\]|env\[\s*name\s*\]/.test(text)) {
			here.push(/\b[a-zA-Z_]\w*\(\s*["'`]([A-Z][A-Z0-9]*_[A-Z0-9_]*[A-Z0-9])["'`]\s*[,)]/g);
		}
		for (let pattern of here) {
			for (let match of text.matchAll(pattern)) {
				if (!reads.has(match[1]!)) reads.set(match[1]!, `${file}:${lineAt(text, match.index!)}`);
			}
		}
	}
	return reads;
}

function cliFacts(): Facts["cli"] {
	let main = read("apps/connector/src/main.ts");
	let commands = new Set(
		[...(/export const COMMANDS[^=]*=\s*\{([\s\S]*?)\n\};/.exec(main)?.[1] ?? "").matchAll(
			/^\t([a-z]+):/gm,
		)]
			.map(match => match[1]!),
	);
	for (
		let alias of (/const ALIASES[^=]*=\s*\{([\s\S]*?)\};/.exec(main)?.[1] ?? "").matchAll(
			/"([^"]+)":/g,
		)
	) {
		commands.add(alias[1]!);
	}
	let options = new Map<string, string>();
	for (let match of main.matchAll(/parseArgs\(\s*args\s*,\s*\{([\s\S]*?)\}\s*\)/g)) {
		let owner = [...main.slice(0, match.index).matchAll(/function (\w+)\(/g)].at(-1)?.[1] ?? "";
		let command = owner.replace(/Command$/, "");
		for (let name of match[1]!.matchAll(/"([a-z][a-z-]*)"/g)) options.set(`--${name[1]}`, command);
	}
	let windows = read("apps/connector/src/windows-setup.ts");
	// `--help` is a command of its own, and works after any command too.
	if (commands.has("--help")) options.set("--help", "every command");
	let listed = /WINDOWS_OPTIONS\s*=\s*(?:new Set\()?\[([^\]]*)\]/.exec(windows)?.[1] ?? "";
	for (let name of listed.matchAll(/"(--[a-z-]+)"/g)) options.set(name[1]!, "windows setup");
	let help = /const HELP = \[([\s\S]*?)\]\.join/.exec(main)?.[1] ?? "";
	let section = (title: string) => help.split(`"${title}:",`)[1]?.split(/^\s*"",/m)[0] ?? "";
	return {
		commands,
		options,
		exitCodes: [...section("Exit codes").matchAll(/"\s{2}(\d+)\s/g)].map(match => match[1]!),
		environment: [...section("Environment").matchAll(/"\s{2}([A-Z][A-Z_]+)\s/g)].map(match =>
			match[1]!
		),
	};
}

function pinFacts(): Facts["pins"] {
	let pins = new Map<string, { version: string; source: string }>();
	let agents = "packages/protocol/agents.ts";
	for (let match of read(agents).matchAll(/(@?[a-z0-9][\w./-]*)@(\d+\.\d+\.\d+[\w.-]*)/g)) {
		pins.set(match[1]!, { version: match[2]!, source: agents });
		if (match[1] === "atomic") pins.set("@bastani/atomic", { version: match[2]!, source: agents });
	}
	let root = JSON.parse(read("package.json"));
	for (
		let catalog of Object.values({
			...root.workspaces?.catalogs,
			default: root.workspaces?.catalog,
		})
	) {
		for (let [name, version] of Object.entries(catalog ?? {})) {
			if (typeof version === "string" && /^\d/.test(version) && !pins.has(name)) {
				pins.set(name, { version, source: "package.json's catalog" });
			}
		}
	}
	for (let match of read("opencode.json").matchAll(/"(@playwright\/mcp)@(\d+\.\d+\.\d+)"/g)) {
		pins.set(match[1]!, { version: match[2]!, source: "opencode.json" });
	}
	pins.set("chopin CLI", {
		version: JSON.parse(read("apps/connector/package.json")).version,
		source: "apps/connector/package.json",
	});
	let version = (file: string, pattern: RegExp) => pattern.exec(read(file))?.[1];
	let add = (name: string, file: string, pattern: RegExp) => {
		let found = version(file, pattern);
		if (found) pins.set(name, { version: found, source: file });
	};
	add("node", "apps/connector/src/images.ts", /NODE_RELEASE = \{\s*version: "([^"]+)"/);
	add("git-for-windows", "apps/connector/src/windows-tools.ts", /version: "(\d+(?:\.\d+){2,3})"/);
	add(
		"@microsoft/mxc-sdk",
		"apps/connector/src/windows-mxc.ts",
		/MXC_RELEASE = \{\s*version: "([^"]+)"/,
	);
	add("bun", "mise.toml", /^bun = "([^"]+)"/m);
	return pins;
}

export function parseMigrationTables(migrations: Iterable<[string, string]>): Map<string, string> {
	let live = new Map<string, string>();
	for (let [file, raw] of migrations) {
		let sql = raw.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");
		for (
			let match of sql.matchAll(
				/\b(CREATE|DROP)\s+TABLE\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?(?:"?[a-z_][a-z0-9_]*"?\.)?"?([a-z_][a-z0-9_]*)"?/gi,
			)
		) {
			let verb = match[1]!.toUpperCase();
			let name = match[2]!.toLowerCase();
			if (verb === "CREATE") live.set(name, file);
			else live.delete(name);
		}
	}
	return live;
}

function storageTableFacts(files: Set<string>): Map<string, string> {
	let migrations = [...files]
		.filter(file => /^apps\/server\/src\/storage\/postgres\/migrations\/[^/]+\.sql$/.test(file))
		.sort();
	return parseMigrationTables(migrations.map(file => [file, read(file)] as [string, string]));
}

export async function readFacts(): Promise<Facts & { read(path: string): string }> {
	let files = new Set<string>();
	let dirs = new Set<string>();
	walk("", files, dirs);
	let scripts = new Map<string, Set<string>>();
	for (let file of files) {
		if (!file.endsWith("package.json") || file.includes("node_modules")) continue;
		let json = JSON.parse(read(file));
		scripts.set(
			dirname(file) === "." ? "" : dirname(file),
			new Set(Object.keys(json.scripts ?? {})),
		);
	}
	let { TOOLS } = await import("../apps/server/src/mcp");
	let copy = sourceFiles(files, [
		"apps/web/src/",
		"apps/server/src/",
		"apps/connector/src/",
		"packages/",
	])
		.map(file => normalized(read(file)))
		.join("\n");
	return {
		files,
		dirs,
		scripts,
		cli: cliFacts(),
		mcpTools: TOOLS.map((tool: { name: string }) => tool.name),
		serverEnv: environmentReads(sourceFiles(files, ["apps/server/src/"]), true),
		connectorEnv: environmentReads(sourceFiles(files, ["apps/connector/src/"]), false),
		copy,
		pins: pinFacts(),
		storageTables: storageTableFacts(files),
		read,
	};
}

/** The Markdown the check reads: every doc outside dependencies, agents' skills and CI. */
export function docPaths(files: Set<string>): string[] {
	return [...files].filter(file => file.endsWith(".md") && !NOT_DOCS.test(file)).sort();
}

if (import.meta.main) {
	let started = performance.now();
	let facts = await readFacts();
	let docs = new Map(docPaths(facts.files).map(file => [file, read(file)]));
	let problems = RULES.flatMap(rule => rule(docs, facts));
	for (let stale of unusedExceptions()) {
		problems.push({
			file: "scripts/check-docs.ts",
			line: 1,
			message: `EXCEPTIONS.${stale} lets nothing through anymore. Remove it.`,
		});
	}
	for (let problem of problems) {
		console.error(`${problem.file}:${problem.line}: ${problem.message}`);
	}
	let seconds = ((performance.now() - started) / 1000).toFixed(1);
	if (problems.length) {
		console.error(
			`\ncheck-docs: ${problems.length} problem(s) in ${docs.size} docs (${seconds} s).`,
		);
		process.exit(1);
	}
	console.log(`check-docs: ${docs.size} docs match the code (${seconds} s).`);
}
