import { parse } from "@babel/parser";

import { spells } from "../../../../scripts/spells";

type Node = {
	type: string;
	loc?: { start: { line: number } } | null;
	[key: string]: unknown;
};

/** Where TypeScript keeps types, which never run. */
const TYPE_KEYS = new Set([
	"typeAnnotation",
	"returnType",
	"typeParameters",
	"typeArguments",
	"superTypeParameters",
	"implements",
]);
const TYPE_DECLARATIONS = new Set([
	"TSTypeAliasDeclaration",
	"TSInterfaceDeclaration",
	"TSDeclareFunction",
	"TSDeclareMethod",
	"TSTypeQuery",
]);
/** What a program's globals are reached through, by any name. */
const GLOBALS = new Set(["globalThis", "global", "window", "self"]);

function children(node: Node): Array<[string, Node]> {
	let found: Array<[string, Node]> = [];
	for (let [key, value] of Object.entries(node)) {
		if (key === "loc" || TYPE_KEYS.has(key)) continue;
		for (let child of Array.isArray(value) ? value : [value]) {
			if (child && typeof child === "object" && typeof (child as Node).type === "string") {
				found.push([key, child as Node]);
			}
		}
	}
	return found;
}

/** The name a top-level statement declares: its function's, class's or first variable's. */
function declared(statement: Node): string | undefined {
	let node =
		statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
			? statement.declaration as Node | undefined
			: statement;
	if (!node) return;
	if (node.type === "FunctionDeclaration" || node.type === "ClassDeclaration") {
		return (node.id as Node | null)?.name as string | undefined;
	}
	if (node.type === "VariableDeclaration") {
		let id = (node.declarations as Node[])[0]?.id as Node | undefined;
		return id?.type === "Identifier" ? id.name as string : undefined;
	}
}

/** Whether `node`, an identifier, names something other than a binding: a key or a member. */
function named(node: Node, parent: Node, key: string) {
	if ((parent.type === "MemberExpression" || parent.type === "OptionalMemberExpression")) {
		return key === "property" && !parent.computed;
	}
	if (
		[
			"ObjectProperty",
			"ObjectMethod",
			"ClassMethod",
			"ClassProperty",
			"ClassPrivateMethod",
			"TSPropertySignature",
			"TSMethodSignature",
		].includes(parent.type)
	) return key === "key" && !parent.computed;
	return false;
}

/** Whether `node` reads `fetch` off the program's globals: `globalThis.fetch`, `self["fetch"]`. */
function globalFetch(node: Node) {
	if (node.type !== "MemberExpression" && node.type !== "OptionalMemberExpression") return false;
	let object = node.object as Node;
	let property = node.property as Node;
	let name = !node.computed && property.type === "Identifier"
		? property.name
		: property.type === "StringLiteral"
		? property.value
		: undefined;
	return object.type === "Identifier" && GLOBALS.has(object.name as string) && name === "fetch";
}

/**
 * Where `source` reaches the global `fetch`, by line, with the name of the top-level function,
 * class or variable it is in (undefined at the module's own level): a call, `globalThis.fetch`, or
 * `fetch` handed on as a value. A server's `fetch` handler, another object's `.fetch` and a key
 * named so are not it, nor a type. Each is a name or key `fetch`, so a file that never spells it
 * (`spells`) has none, and isn't parsed.
 */
export function fetches(source: string): Array<{ line: number; in: string | undefined }> {
	if (!spells(source, "fetch")) return [];
	let program = parse(source, { sourceType: "module", plugins: ["typescript"] })
		.program as unknown as Node;
	let found: Array<{ line: number; in: string | undefined }> = [];
	let visit = (node: Node, parent: Node | undefined, key: string, inside: string | undefined) => {
		if (TYPE_DECLARATIONS.has(node.type)) return;
		let reached = node.type === "Identifier" && node.name === "fetch"
			&& !(parent && named(node, parent, key));
		if (reached || globalFetch(node)) {
			found.push({ line: node.loc?.start.line ?? 0, in: inside });
			if (!reached) return;
		}
		for (let [childKey, child] of children(node)) visit(child, node, childKey, inside);
	};
	for (let statement of program.body as Node[]) {
		visit(statement, undefined, "", declared(statement));
	}
	return found;
}
