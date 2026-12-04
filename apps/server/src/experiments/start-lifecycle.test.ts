import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "@babel/parser";

type Node = { type: string; [key: string]: unknown };

/** The routes' syntax tree, as `@babel/parser` reads it: parsed within the test, under its budget. */
let parsed: Node | undefined;
const routes = () => (parsed ??= parse(readFileSync(join(import.meta.dir, "routes.ts"), "utf8"), {
	sourceType: "module",
	plugins: ["typescript"],
}) as unknown as Node);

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

const name = (node: unknown) =>
	(node as Node | undefined)?.type === "Identifier"
		? (node as Node).name as string
		: undefined;

/** Whether `node` calls `callee`, as a function or as a method of `on`. */
function calls(node: Node, callee: string, on?: string) {
	return [...nodes(node)].some(child =>
		child.type === "CallExpression" && (on === undefined
			? name(child.callee) === callee
			: (child.callee as Node).type === "MemberExpression"
				&& name((child.callee as Node).object) === on
				&& name((child.callee as Node).property) === callee)
	);
}

/** The function declared as `named`. */
function declared(named: string): Node {
	let found = [...nodes(routes())].find(node =>
		node.type === "FunctionDeclaration" && name(node.id) === named
	);
	if (!found) throw new Error(`no function ${named}`);
	return found;
}

test(
	"a document's Planner's start is one lifecycle: every record of it goes on every event that ends it",
	() => {
		// Every per-document map of its start, as the routes declare them.
		let maps = [...nodes(routes())].flatMap(node =>
			node.type === "VariableDeclarator" && name(node.id)?.startsWith("start")
				&& (node.init as Node | null)?.type === "NewExpression"
				&& name((node.init as Node).callee) === "Map"
				? [name(node.id)!]
				: []
		).toSorted();
		expect(maps).toEqual(["startFailures", "startTrails", "starts"]);
		// One function forgets each of them.
		let forget = declared("forgetStart");
		expect(calls(forget, "delete", "starts")).toBe(true);
		expect(calls(forget, "forgetStartFailure")).toBe(true);
		let failures = declared("forgetStartFailure");
		for (let map of ["startFailures", "startTrails"]) {
			expect({ map, read: [...nodes(failures)].some(node => name(node) === map) }).toEqual({
				map,
				read: true,
			});
		}
		// Every event that ends it calls it: the Planner attaching, its document unused, deleted, and
		// the operator's reset.
		let attached = [...nodes(routes())].find(node =>
			node.type === "SwitchCase" && (node.test as Node | null)?.value === "planner-started"
		)!;
		let reset = [...nodes(routes())].find(node =>
			node.type === "CallExpression" && name(node.callee) === "route"
			&& (node.arguments as Node[])[1]?.value === "/api/pool/start-breaker/reset"
		)!;
		let endings = {
			attached,
			idle: declared("plannersIdle"),
			deleted: declared("documentsDeleted"),
			reset,
		};
		for (let [ending, node] of Object.entries(endings)) {
			expect({ ending, forgets: !!node && calls(node, "forgetStart") }).toEqual({
				ending,
				forgets: true,
			});
		}
	},
	60_000,
);
