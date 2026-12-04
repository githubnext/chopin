import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { parse } from "@babel/parser";
import { Glob } from "bun";

import { spells } from "../scripts/spells";
import { PORTS } from "./ports";

type Node = { type: string; loc?: { start: { line: number } }; [key: string]: unknown };

/**
 * Every use of `e2ePort` in `source`: a call with the name it is given, or anything else (a call
 * given something but a name written out, or the function handed on uncalled), which names no port
 * anyone can check. Each is a name `e2ePort`, so a file that never spells it (`spells`) has none,
 * and isn't parsed.
 */
function uses(source: string): Array<{ line: number; name?: string }> {
	let found: Array<{ line: number; name?: string }> = [];
	if (!spells(source, "e2ePort")) return found;
	let visit = (value: unknown) => {
		if (Array.isArray(value)) return value.forEach(visit);
		if (!value || typeof value !== "object") return;
		let node = value as Node;
		let callee = node.callee as Node | undefined;
		if (
			node.type === "CallExpression" && callee?.type === "Identifier" && callee.name === "e2ePort"
		) {
			let [argument] = node.arguments as Node[];
			found.push({
				line: node.loc!.start.line,
				...(argument?.type === "StringLiteral" ? { name: argument.value as string } : {}),
			});
			return visit(node.arguments);
		}
		// Its import names it without using it, unless under another name, whose calls this can't see.
		if (node.type === "ImportSpecifier") {
			let { imported, local } = node as unknown as Record<string, { name?: string }>;
			if (imported?.name === "e2ePort" && local?.name !== "e2ePort") {
				found.push({ line: node.loc!.start.line });
			}
			return;
		}
		// Its own declaration names it without using it.
		if (node.type === "FunctionDeclaration" && (node.id as Node | null)?.name === "e2ePort") {
			return visit(node.body);
		}
		if (node.type === "Identifier" && node.name === "e2ePort") {
			found.push({ line: node.loc!.start.line });
		}
		for (let [key, child] of Object.entries(node)) {
			if (key !== "loc") visit(child);
		}
	};
	visit(parse(source, { sourceType: "module", plugins: ["typescript"] }).program);
	return found;
}

/**
 * What is wrong with how `files` (each by its path from the repository's root) name their ports: a call given
 * anything but a name written out, which no one can check; a name a file uses that the registry
 * doesn't list it for; and a file the registry lists for a name that never uses it.
 */
function misuses(
	files: Record<string, string>,
	registry: Record<string, { files: readonly string[] }>,
): string[] {
	let problems: string[] = [];
	let used = new Map<string, Set<string>>();
	for (let [path, source] of Object.entries(files)) {
		for (let call of uses(source)) {
			if (call.name === undefined) {
				problems.push(
					`${path}:${call.line} names its port by something other than a name written out`,
				);
				continue;
			}
			used.set(call.name, (used.get(call.name) ?? new Set()).add(path));
			if (!registry[call.name]?.files.includes(path)) {
				problems.push(
					`${path}:${call.line} names "${call.name}", which the registry doesn't list it for`,
				);
			}
		}
	}
	for (let [name, entry] of Object.entries(registry)) {
		for (let path of entry.files) {
			if (!used.get(name)?.has(path)) {
				problems.push(`"${name}" lists ${path}, which never names it`);
			}
		}
	}
	return problems.toSorted();
}

const ROOT = join(import.meta.dir, "..");

/** Every TypeScript file of the browser suite and of the scripts that run it, from the repository's root. */
function suite(): Record<string, string> {
	let files: Record<string, string> = {};
	for (let path of new Glob("{e2e,scripts}/**/*.ts").scanSync({ cwd: ROOT })) {
		files[path] = readFileSync(join(ROOT, path), "utf8");
	}
	return files;
}

test("no two names of the registry share a port", () => {
	let ports = Object.values(PORTS).map(entry => entry.port);
	expect(new Set(ports).size).toBe(ports.length);
}, 60_000);

test(
	"every file of the browser suite names only the ports the registry lists it for, by a name written out",
	() => {
		let files = suite();
		// The scan sees the suite's own servers, so a renamed helper can't leave it blind.
		expect(uses(files["e2e/servers.ts"]!).map(call => call.name)).toContain("plain");
		expect(misuses(files, PORTS)).toEqual([]);
	},
	60_000,
);

test(
	"a spec naming a port listed for others, a port named by a variable, handed on uncalled or imported under another name, and a stale listing are each found",
	() => {
		let registry = {
			plain: { files: ["servers.ts", "database.ts"] },
			auth: { files: ["auth-lifecycle.e2e.ts"] },
			steering: { files: ["steering.e2e.ts"] },
		};
		expect(misuses({
			"servers.ts": `export const PLAIN = e2ePort("plain");`,
			"auth-lifecycle.e2e.ts": `const ORIGIN = \`http://127.0.0.1:\${e2ePort("auth")}\`;`,
			"model-picker.e2e.ts":
				`let name = "auth" as const;\nconst PORT = e2ePort("plain");\nlet other = e2ePort(name);\nlet all = ["plain"].map(e2ePort);`,
			"restart.e2e.ts": `import { e2ePort as port } from "./ports";\nconst PORT = port("plain");`,
			"steering.e2e.ts": `const PORT = e2ePort("steering");`,
			// Its name with a letter escaped is still its name.
			"escaped.e2e.ts": String.raw`const PORT = e2e\u0050ort("auth");`,
		}, registry)).toEqual([
			`"plain" lists database.ts, which never names it`,
			`escaped.e2e.ts:1 names "auth", which the registry doesn't list it for`,
			`model-picker.e2e.ts:2 names "plain", which the registry doesn't list it for`,
			`model-picker.e2e.ts:3 names its port by something other than a name written out`,
			`model-picker.e2e.ts:4 names its port by something other than a name written out`,
			`restart.e2e.ts:1 names its port by something other than a name written out`,
		]);
	},
	60_000,
);
