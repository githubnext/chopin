import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parse } from "@babel/parser";
import { spells } from "./spells";

type Node = { type: string; loc?: { start: { line: number } } | null; [key: string]: unknown };

const ROOT = join(import.meta.dir, "..");
/** Where tests and the modules they scan with live. */
const SOURCES = ["apps", "packages", "scripts", "e2e"];

/** Every TypeScript file of the repository's own source, but its dependencies and builds. */
function files(): string[] {
	let found: string[] = [];
	let walk = (dir: string) => {
		for (let entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
			let path = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (!["node_modules", "dist", ".atomic"].includes(entry.name)) walk(path);
			} else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts")) found.push(path);
		}
	};
	for (let dir of SOURCES) if (existsSync(join(ROOT, dir))) walk(dir);
	return found;
}

/** The files `path` imports by a relative specifier, as paths from the root. */
function imported(path: string, text: string): string[] {
	return [...text.matchAll(/from\s+["'](\.{1,2}\/[^"']+)["']/g)].flatMap(([, specifier]) => {
		let base = resolve(ROOT, dirname(path), specifier!);
		return ["", ".ts", ".tsx", "/index.ts"].map(ending => relative(ROOT, base + ending))
			.filter(candidate => existsSync(join(ROOT, candidate)) && /\.tsx?$/.test(candidate));
	});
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

test(
	"every test that parses source code, itself or through a module it imports, gives each of its tests an explicit budget",
	() => {
		let all = files();
		let text = new Map(all.map(path => [path, readFileSync(join(ROOT, path), "utf8")]));
		// A file parses source where it imports the parser.
		let parses = (path: string) => {
			let source = text.get(path) ?? "";
			return spells(source, "babel") && /from\s+["']@babel\/parser["']/.test(source);
		};
		let scanners = all.filter(path => /\.test\.tsx?$/.test(path)).filter(path =>
			parses(path) || imported(path, text.get(path)!).some(parses)
		);
		// The scans this check knows of, so one it no longer finds fails it rather than passing it by.
		expect(scanners.length).toBeGreaterThanOrEqual(9);
		let unbudgeted = scanners.flatMap(path => {
			let ast = parse(text.get(path)!, {
				sourceType: "module",
				plugins: ["typescript", "jsx"],
			}) as unknown as Node;
			return [...nodes(ast.program as Node)].flatMap(node => {
				let callee = node.callee as Node | undefined;
				let named = node.type === "CallExpression" && callee?.type === "Identifier"
					&& ["test", "it"].includes(callee.name as string);
				let args = node.arguments as Node[] | undefined;
				return named && (args?.length ?? 0) < 3
					? [`${path}:${node.loc?.start.line ?? 0}`]
					: [];
			});
		});
		expect(unbudgeted).toEqual([]);
	},
	60_000,
);
