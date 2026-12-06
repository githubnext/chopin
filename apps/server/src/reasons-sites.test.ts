import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parse } from "@babel/parser";
import { spells } from "../../../scripts/spells";
import {
	AGAIN_REASONS,
	NOTICES,
	REFUSALS,
	RUN_REASONS,
	RUNNER_REASONS,
	START_REASONS,
} from "@chopin/protocol/reasons";

type Node = { type: string; loc?: { start: { line: number } } | null; [key: string]: unknown };

const ROOT = join(import.meta.dir, "../../..");
/** Where Chopin's server and the protocol it speaks write what people read. */
const SOURCES = ["apps/server/src", "packages/protocol"];
const TABLES: Record<string, readonly string[]> = {
	REFUSALS: Object.keys(REFUSALS),
	NOTICES: Object.keys(NOTICES),
	START_REASONS: Object.keys(START_REASONS),
	RUN_REASONS: Object.keys(RUN_REASONS),
};

/** Every source file of the server and the protocol, but tests and the reasons themselves. */
function sources(): string[] {
	let found: string[] = [];
	let walk = (dir: string) => {
		for (let entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
			let path = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (entry.name !== "node_modules") walk(path);
			} else if (
				/\.tsx?$/.test(entry.name) && !/\.(?:test|test-fixtures|d)\.tsx?$/.test(entry.name)
				&& path !== "packages/protocol/reasons.ts"
			) found.push(path);
		}
	};
	for (let dir of SOURCES) walk(dir);
	return found;
}

function* nodes(node: Node): Generator<Node> {
	yield node;
	for (let [key, value] of Object.entries(node)) {
		if (key === "loc" || key === "typeAnnotation" || key === "returnType") continue;
		for (let child of Array.isArray(value) ? value : [value]) {
			if (child && typeof child === "object" && typeof (child as Node).type === "string") {
				yield* nodes(child as Node);
			}
		}
	}
}

/** The string `node` is, where it is only literal strings joined by `+`. */
function folded(node: Node): string | undefined {
	if (node.type === "StringLiteral") return node.value as string;
	if (node.type === "TemplateLiteral" && !(node.expressions as Node[]).length) {
		return ((node.quasis as Node[])[0]!.value as { cooked: string }).cooked;
	}
	if (node.type !== "BinaryExpression" || node.operator !== "+") return undefined;
	let left = folded(node.left as Node);
	let right = folded(node.right as Node);
	return left === undefined || right === undefined ? undefined : left + right;
}

/** The codes `node` can be, as a literal or a conditional's branches name them. */
function literals(node: Node): string[] {
	if (node.type === "StringLiteral") return [node.value as string];
	if (node.type === "ConditionalExpression") {
		return [...literals(node.consequent as Node), ...literals(node.alternate as Node)];
	}
	if (node.type === "LogicalExpression") {
		return [...literals(node.left as Node), ...literals(node.right as Node)];
	}
	if (node.type === "TSAsExpression") return literals(node.expression as Node);
	return [];
}

const name = (node: unknown) =>
	(node as Node | undefined)?.type === "Identifier"
		? (node as Node).name as string
		: undefined;

/** The notices whose one value is the list of files a session dropped (`droppedFiles`). */
const DROPPED_FILES_NOTICES = new Set([
	"idle-reclaimed-unsaved",
	"idle-released-unsaved",
	"closed-unsaved",
]);

/**
 * Each table entry's own words, as written: whole where it takes no value, else each part around
 * the values it takes, whatever their length, and the wording of a row whose values are optional
 * with none. A refusal's one thing to do ("Send it again in a moment.") is any refusal's, so of a
 * refusal only its why is its own.
 */
function ownWords() {
	return Object.entries(TABLES).flatMap(([table, codes]) =>
		codes.flatMap(code => {
			let row = (
				{ REFUSALS, NOTICES, START_REASONS, RUN_REASONS } as Record<
					string,
					Record<string, unknown>
				>
			)[table]![code] as (...values: unknown[]) => unknown;
			let text = (said: unknown) => typeof said === "string" ? said : (said as { why: string }).why;
			// With a value for each it takes, and with none, as a row whose values are optional
			// says it.
			let bare = (() => {
				try {
					return text(row());
				} catch {
					return "undefined";
				}
			})();
			// A notice whose value is the list of files a session dropped, not words, is read with
			// none.
			let valued = table === "NOTICES" && DROPPED_FILES_NOTICES.has(code)
				? ""
				: text(row("\u0000", "\u0000", "\u0000"));
			return [
				// A value no row knows reads as `undefined`, which is no word of its own.
				...valued.replaceAll("undefined", "\u0000").split("\u0000"),
				...bare.includes("undefined") ? [] : [bare],
			].map(part => part.trim()).filter(part => /[A-Za-z]/.test(part))
				.map(part => ({ table, code, part }));
		})
	);
}

type Site = { file: string; line: number; kind: string; code: string; known: boolean };

/** Every place the server names a reason's code, and whether its table or enum has it. */
function scan() {
	let found: Site[] = [];
	let unexplained: string[] = [];
	let strings: Array<{ file: string; line: number; text: string }> = [];
	// A file that spells none of the words a finding needs holds none, and isn't parsed: the import of
	// the reasons, a refusal's code, a start's or a runner's record, or every word of an entry's own.
	let needed: string[][] = [
		["reasons"],
		["fail", "planner", "not", "attached"],
		["again"],
		["attempts", "reason", "code"],
		["phase", "reason"],
		...ownWords().map(({ part }) => [...new Set(part.match(/[A-Za-z0-9_$]+/g)!)]),
	];
	for (let file of sources()) {
		let text = readFileSync(join(ROOT, file), "utf8");
		if (!needed.some(words => words.every(word => spells(text, word)))) continue;
		let ast = parse(text, {
			sourceType: "module",
			plugins: ["typescript"],
		}) as unknown as Node;
		let at = (node: Node) => node.loc?.start.line ?? 0;
		// The names this file gives what it imports of the reasons, by what they are there.
		let imported = new Map<string, string>();
		for (let statement of (ast.program as { body: Node[] }).body) {
			let from = (statement.source as Node | undefined)?.value;
			if (
				statement.type !== "ImportDeclaration"
				|| (from !== "@chopin/protocol/reasons" && from !== "./reasons")
			) continue;
			for (let specifier of statement.specifiers as Node[]) {
				if (specifier.type !== "ImportSpecifier") continue;
				imported.set(name(specifier.local)!, name(specifier.imported)!);
			}
		}
		let reasons = (node: unknown) => imported.get(name(node) ?? "");
		let site = (node: Node, kind: string, code: string, known: readonly string[]) =>
			found.push({ file, line: at(node), kind, code, known: known.includes(code) });
		for (let node of nodes(ast.program as Node)) {
			// A string written in parts joined by `+` is one string as it is said.
			if (node.type === "BinaryExpression" && node.operator === "+") {
				let joined = folded(node);
				if (joined !== undefined) strings.push({ file, line: at(node), text: joined });
			}
			if (node.type === "StringLiteral") {
				strings.push({ file, line: at(node), text: node.value as string });
			}
			if (node.type === "TemplateElement") {
				let text = (node.value as { cooked: string | null }).cooked;
				if (text) strings.push({ file, line: at(node), text });
			}
			if (node.type === "CallExpression") {
				let callee = reasons(node.callee) ?? name(node.callee);
				let args = node.arguments as Node[];
				if (
					(callee === "refusal" || callee === "refusalWords") && reasons(node.callee) && args[0]
				) {
					for (let code of literals(args[0])) site(node, "refusal", code, TABLES.REFUSALS!);
				}
				// A refusal of a message to the Planner says why, as a code.
				if (
					callee === "fail"
					&& literals(args[3] ?? { type: "None" }).includes("planner-not-attached")
				) {
					if (!args[4]) unexplained.push(`${file}:${at(node)}`);
					site(node, "planner-not-attached", "with a reason", args[4] ? ["with a reason"] : []);
				}
			}
			if (node.type === "MemberExpression" && TABLES[reasons(node.object) ?? ""]) {
				let table = reasons(node.object)!;
				let codes = node.computed ? literals(node.property as Node) : [name(node.property)!];
				for (let code of codes) site(node, table, code, TABLES[table]!);
			}
			if (node.type === "VariableDeclarator" && name(node.id) === "again" && node.init) {
				for (let code of literals(node.init as Node)) site(node, "again", code, AGAIN_REASONS);
			}
			if (node.type === "ObjectExpression") {
				let properties = new Map(
					(node.properties as Node[]).filter(property => property.type === "ObjectProperty")
						.map(property => [name(property.key) ?? "", property.value as Node]),
				);
				// A failed start's code, beside its attempts and its words.
				if (properties.has("attempts") && properties.has("reason") && properties.has("code")) {
					for (let code of literals(properties.get("code")!)) {
						site(node, "start", code, TABLES.START_REASONS!);
					}
				}
				// Why a Planner starts again, as its start's record keeps it.
				if (properties.has("again")) {
					for (let code of literals(properties.get("again")!)) {
						site(node, "again", code, AGAIN_REASONS);
					}
				}
				// A runner's reason, beside its phase.
				if (properties.has("phase") && properties.has("reason")) {
					for (let code of literals(properties.get("reason")!)) {
						site(node, "runner", code, RUNNER_REASONS);
					}
				}
			}
		}
	}
	return { found, unexplained, strings };
}

/** The scan, once, whichever test asks first: it reads the whole server, so each test has a minute. */
let scanned: ReturnType<typeof scan> | undefined;
const sites = () => (scanned ??= scan());
const SCAN_MS = 60_000;

describe("where the server names a reason", () => {
	test(
		"every code it sends is one its table or enum has, read from the source's syntax tree",
		() => {
			let { found } = sites();
			expect(found.filter(site => !site.known)).toEqual([]);
			// Each kind of site is found, so a scan that found nothing can't pass.
			let kinds = new Map<string, number>();
			for (let site of found) kinds.set(site.kind, (kinds.get(site.kind) ?? 0) + 1);
			expect(Object.fromEntries(kinds)).toMatchObject({
				refusal: expect.any(Number),
				NOTICES: expect.any(Number),
				START_REASONS: expect.any(Number),
				RUN_REASONS: expect.any(Number),
				"planner-not-attached": expect.any(Number),
				start: expect.any(Number),
				runner: expect.any(Number),
				again: expect.any(Number),
			});
			expect(kinds.get("refusal")).toBeGreaterThanOrEqual(10);
			expect(kinds.get("NOTICES")).toBeGreaterThanOrEqual(8);
		},
		SCAN_MS,
	);

	test("every refusal of a message to the Planner says why, as a code", () => {
		let { found, unexplained } = sites();
		expect(unexplained).toEqual([]);
		expect(found.filter(site => site.kind === "planner-not-attached").length)
			.toBeGreaterThanOrEqual(2);
	}, SCAN_MS);

	test(
		"writes no reason's words anywhere but the reasons, so a change of words is one change",
		() => {
			let words = ownWords();
			let copied = sites().strings.flatMap(({ file, line, text }) =>
				words.filter(({ table, part }) =>
					text.includes(part)
					// A turn that fails for its AI provider says so as a start does, in the turn failure's
					// own words (`agent-failure.ts`), which aren't a reason of where a session runs.
					&& !(table === "START_REASONS" && file === "packages/protocol/agent-failure.ts")
				).map(({ table, code, part }) =>
					`${relative(".", file)}:${line} ${table}.${code} "${part}": ${text}`
				)
			);
			expect(copied).toEqual([]);
		},
		SCAN_MS,
	);
});
