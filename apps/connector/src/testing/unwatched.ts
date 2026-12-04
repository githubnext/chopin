import { parse } from "@babel/parser";

type Node = {
	type: string;
	loc?: { start: { line: number } } | null;
	[key: string]: unknown;
};

/** What schedules a callback of its own, by its name wherever it comes from. */
const TIMERS = new Set(["setTimeout", "setInterval", "setImmediate", "queueMicrotask", "nextTick"]);
const TIMER_MODULES = new Set(["timers", "node:timers", "timers/promises", "node:timers/promises"]);
/** How an emitter or event target is handed a listener. */
const LISTENS = new Set([
	"on",
	"once",
	"addListener",
	"prependListener",
	"prependOnceListener",
	"addEventListener",
]);
/** A promise's own methods, each of which makes another. */
const CHAINS = new Set(["then", "catch", "finally"]);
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
]);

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

function walk(node: Node, visit: (node: Node, parent: Node | undefined, key: string) => void) {
	let go = (at: Node, parent: Node | undefined, key: string) => {
		if (TYPE_DECLARATIONS.has(at.type)) return;
		visit(at, parent, key);
		for (let [childKey, child] of children(at)) go(child, at, childKey);
	};
	go(node, undefined, "");
}

/** `node` without the parentheses and TypeScript assertions around it. */
function bare(node: Node): Node {
	while (
		["ParenthesizedExpression", "TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression"]
			.includes(node.type)
	) node = node.expression as Node;
	return node;
}

/** The name a member expression reads, as `a.b` or `a["b"]` name it. */
function memberName(node: Node): string | undefined {
	if (node.type !== "MemberExpression" && node.type !== "OptionalMemberExpression") return;
	let property = node.property as Node;
	if (!node.computed && property.type === "Identifier") return property.name as string;
	if (property.type === "StringLiteral") return property.value as string;
}

function asyncFunction(node: Node | undefined | null) {
	if (!node) return false;
	node = bare(node);
	return (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression")
		&& node.async === true;
}

/**
 * Where `source`, of `file`, starts something nothing waits on, other than through `background`,
 * `later` and `every` (`background.ts`): a `void`ed expression; a timer or a callback scheduled by
 * any name (`setTimeout` and its aliases, `globalThis.setTimeout`, `setImmediate`,
 * `queueMicrotask`, `process.nextTick`, `node:timers`); `.finally(`; a `.then(` or `.catch(` chain
 * left as a statement, but `.catch(() => {})`, which only marks a promise read later as read and
 * can't reject; and an async function handed to an emitter or event target as a listener, there or
 * by the name it was given in the file. `helper` is `background.ts`, which makes the timers and
 * reads the promises.
 */
export function unwatched(source: string, file: string, helper = false): string[] {
	let program = parse(source, { sourceType: "module", plugins: ["typescript"] })
		.program as unknown as Node;
	let asyncNames = new Set<string>();
	walk(program, node => {
		if (node.type === "FunctionDeclaration" && node.async && node.id) {
			asyncNames.add((node.id as Node).name as string);
		}
		if (
			node.type === "VariableDeclarator" && (node.id as Node).type === "Identifier"
			&& asyncFunction(node.init as Node)
		) asyncNames.add((node.id as Node).name as string);
	});
	let found = new Set<string>();
	walk(program, (node, parent, key) => {
		let say = (what: string) => found.add(`${what} ${file}:${node.loc?.start.line}`);
		if (node.type === "UnaryExpression" && node.operator === "void") say("void");
		if (!helper) {
			// By its name, as a value: never a property's own name, which the next checks read.
			let named = key === "property" && !!parent && !parent.computed && !!memberName(parent)
				|| key === "key" && !!parent && !parent.computed
					&& ["ObjectProperty", "ObjectMethod", "ClassMethod", "ClassProperty"].includes(
						parent.type,
					);
			if (node.type === "Identifier" && TIMERS.has(node.name as string) && !named) say("timer");
			if (TIMERS.has(memberName(node) ?? "")) say("timer");
			// Taken out of an object, as `let { setTimeout: wait } = globalThis` takes it.
			if (
				node.type === "ObjectProperty" && parent?.type === "ObjectPattern" && !node.computed
				&& TIMERS.has(((node.key as Node).name ?? (node.key as Node).value) as string)
			) say("timer");
			if (
				node.type === "ImportDeclaration"
				&& TIMER_MODULES.has((node.source as Node).value as string)
			) say("timer");
		}
		if (node.type === "CallExpression" || node.type === "OptionalCallExpression") {
			let name = memberName(bare(node.callee as Node));
			if (name === "finally") say("finally");
			if (
				name && LISTENS.has(name)
				&& (node.arguments as Node[]).some(argument =>
					asyncFunction(argument)
					|| bare(argument).type === "Identifier" && asyncNames.has(bare(argument).name as string)
				)
			) say("async listener");
		}
		if (node.type === "ExpressionStatement" && !helper) {
			let expression = bare(node.expression as Node);
			if (
				(expression.type === "CallExpression" || expression.type === "OptionalCallExpression")
				&& CHAINS.has(memberName(bare(expression.callee as Node)) ?? "")
				&& !marksRead(expression)
			) say("floating");
		}
	});
	return [...found];
}

/** `p.catch(() => {})`: a promise awaited later marked read meanwhile, which can't reject itself. */
function marksRead(call: Node) {
	let [handler, ...rest] = call.arguments as Node[];
	if (memberName(bare(call.callee as Node)) !== "catch" || !handler || rest.length) return false;
	let body = (handler.type === "ArrowFunctionExpression" || handler.type === "FunctionExpression")
		? handler.body as Node
		: undefined;
	return body?.type === "BlockStatement" && (body.body as Node[]).length === 0;
}
