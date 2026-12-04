import { parse } from "@babel/parser";

export type Node = {
	type: string;
	loc?: { start: { line: number } } | null;
	[key: string]: unknown;
};

/** What schedules a callback of its own, by its name wherever it comes from. */
const TIMERS = new Set(["setTimeout", "setInterval", "setImmediate", "queueMicrotask", "nextTick"]);
const TIMER_MODULES = new Set(["timers", "node:timers", "timers/promises", "node:timers/promises"]);
/** What a program's globals are reached through, by any name. */
const GLOBALS = new Set(["globalThis", "global", "window", "self"]);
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
const FUNCTIONS = new Set([
	"FunctionDeclaration",
	"FunctionExpression",
	"ArrowFunctionExpression",
	"ObjectMethod",
	"ClassMethod",
	"ClassPrivateMethod",
]);
/** What makes a block of its own, where `let`, `const`, a class and a function are declared. */
const BLOCKS = new Set([
	"BlockStatement",
	"ForStatement",
	"ForInStatement",
	"ForOfStatement",
	"CatchClause",
	"SwitchStatement",
	"StaticBlock",
]);

/** A value a name may hold, with the scope it is written in. */
type Value = { node: Node; scope: Scope };
type Binding = { values: Value[] };
type Scope = {
	parent?: Scope;
	names: Map<string, Binding>;
	/** Whether `var` declares here: a function's, or the module's. */
	function: boolean;
	/** The class whose methods `this` names here. */
	class?: Node;
};

export function children(node: Node): Array<[string, Node]> {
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

/** `node` without the parentheses and TypeScript assertions around it. */
export function bare(node: Node): Node {
	while (
		["ParenthesizedExpression", "TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression"]
			.includes(node.type)
	) node = node.expression as Node;
	return node;
}

/**
 * The name a key reads: an identifier's, a string's, a number's or a template's with nothing in it,
 * as `a.b`, `a["b"]`, `` a[`b`] `` and `{ ["b"]: c }` name it alike. Undefined for one only known
 * as the program runs.
 */
export function keyName(key: Node, computed: boolean): string | undefined {
	if (!computed && key.type === "Identifier") return key.name as string;
	if (!computed && key.type === "PrivateName") return `#${(key.id as Node).name}`;
	if (key.type === "StringLiteral") return key.value as string;
	if (key.type === "NumericLiteral") return String(key.value);
	if (key.type === "TemplateLiteral" && !(key.expressions as Node[]).length) {
		return ((key.quasis as Node[])[0]!.value as { cooked: string }).cooked;
	}
}

export function isMember(node: Node) {
	return node.type === "MemberExpression" || node.type === "OptionalMemberExpression";
}

/** The name a member expression reads (`keyName`). */
export function memberName(node: Node): string | undefined {
	return isMember(node) ? keyName(node.property as Node, !!node.computed) : undefined;
}

/** The names a declaration's pattern binds, each with what it is given where that is known. */
function patternNames(pattern: Node, value?: Node): Array<[string, Node | undefined]> {
	switch (pattern.type) {
		case "Identifier":
			return [[pattern.name as string, value]];
		case "AssignmentPattern":
			return patternNames(pattern.left as Node);
		case "RestElement":
			return patternNames(pattern.argument as Node);
		case "ArrayPattern":
			return (pattern.elements as Array<Node | null>).flatMap(element =>
				element ? patternNames(element) : []
			);
		case "ObjectPattern":
			return (pattern.properties as Node[]).flatMap(property =>
				patternNames((property.type === "RestElement" ? property : property.value) as Node)
			);
		case "TSParameterProperty":
			return patternNames(pattern.parameter as Node);
		default:
			return [];
	}
}

function lookup(scope: Scope | undefined, name: string): Binding | undefined {
	for (let at = scope; at; at = at.parent) {
		let found = at.names.get(name);
		if (found) return found;
	}
}

/**
 * The module's scopes, by the node that makes each: every name declared where the language puts it
 * (`var` in its function, `let`, `const`, classes and functions in their block), and every value it
 * is given, where it is declared and where it is assigned again.
 */
function scopes(program: Node) {
	let made = new Map<Node, Scope>();
	let declare = (scope: Scope, name: string, value?: Value) => {
		let binding = scope.names.get(name) ?? { values: [] };
		if (value) binding.values.push(value);
		scope.names.set(name, binding);
	};
	let functionOf = (scope: Scope) => {
		let at = scope;
		while (!at.function && at.parent) at = at.parent;
		return at;
	};
	let declareAll = (node: Node, scope: Scope) => {
		if (TYPE_DECLARATIONS.has(node.type)) return;
		let inner = scope;
		if (node.type === "Program") {
			inner = { names: new Map(), function: true };
			made.set(node, inner);
		} else if (FUNCTIONS.has(node.type)) {
			if (node.type === "FunctionDeclaration" && node.id) {
				declare(scope, (node.id as Node).name as string, { node, scope });
			}
			inner = {
				parent: scope,
				names: new Map(),
				function: true,
				...scope.class ? { class: scope.class } : {},
			};
			made.set(node, inner);
			// A function expression's own name is its, inside it.
			if (node.type === "FunctionExpression" && node.id) {
				declare(inner, (node.id as Node).name as string, { node, scope });
			}
			for (let parameter of node.params as Node[]) {
				for (let [name] of patternNames(parameter)) declare(inner, name);
			}
			// Its body is its own block: declared in the function's scope.
			let body = node.body as Node;
			if (body.type === "BlockStatement") {
				made.set(body, inner);
				for (let statement of body.body as Node[]) declareAll(statement, inner);
			} else declareAll(body, inner);
			return;
		} else if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
			if (node.id && node.type === "ClassDeclaration") {
				declare(scope, (node.id as Node).name as string, { node, scope });
			}
			inner = { parent: scope, names: new Map(), function: false, class: node };
			made.set(node, inner);
		} else if (BLOCKS.has(node.type) && !made.has(node)) {
			inner = {
				parent: scope,
				names: new Map(),
				function: false,
				...scope.class ? { class: scope.class } : {},
			};
			made.set(node, inner);
			if (node.type === "CatchClause" && node.param) {
				for (let [name] of patternNames(node.param as Node)) declare(inner, name);
			}
		} else if (node.type === "VariableDeclaration") {
			let target = node.kind === "var" ? functionOf(scope) : scope;
			for (let declarator of node.declarations as Node[]) {
				for (
					let [name, value] of patternNames(
						declarator.id as Node,
						declarator.init as Node | undefined,
					)
				) {
					declare(target, name, value ? { node: value, scope } : undefined);
				}
			}
		} else if (node.type === "ImportDeclaration") {
			for (let specifier of node.specifiers as Node[]) {
				declare(scope, (specifier.local as Node).name as string);
			}
		}
		for (let [, child] of children(node)) declareAll(child, inner);
	};
	declareAll(program, { names: new Map(), function: true });
	// Then every value a name is given again: an assignment reads the scope it is written in.
	let assign = (node: Node, scope: Scope) => {
		let inner = made.get(node) ?? scope;
		if (
			node.type === "AssignmentExpression"
			&& ["=", "||=", "&&=", "??="].includes(node.operator as string)
		) {
			for (let [name] of patternNames(node.left as Node)) {
				lookup(inner, name)?.values.push({ node: node.right as Node, scope: inner });
			}
		}
		for (let [, child] of children(node)) assign(child, inner);
	};
	assign(program, made.get(program)!);
	return made;
}

/**
 * Whether `node`, read in `scope`, may be an async function: one itself, a name given one anywhere
 * it is in scope, however many names it went through, either side of a condition, one bound with
 * `.bind`, or a method or field of the class `this` is.
 */
function mayBeAsync(node: Node, scope: Scope, seen = new Set<Binding | Node>()): boolean {
	node = bare(node);
	if (seen.has(node)) return false;
	seen.add(node);
	switch (node.type) {
		case "ArrowFunctionExpression":
		case "FunctionExpression":
		case "FunctionDeclaration":
		case "ObjectMethod":
		case "ClassMethod":
		case "ClassPrivateMethod":
			return node.async === true;
		case "Identifier": {
			let binding = lookup(scope, node.name as string);
			if (!binding || seen.has(binding)) return false;
			seen.add(binding);
			return binding.values.some(value => mayBeAsync(value.node, value.scope, seen));
		}
		case "ConditionalExpression":
			return mayBeAsync(node.consequent as Node, scope, seen)
				|| mayBeAsync(node.alternate as Node, scope, seen);
		case "LogicalExpression":
			return mayBeAsync(node.left as Node, scope, seen)
				|| mayBeAsync(node.right as Node, scope, seen);
		case "SequenceExpression":
			return mayBeAsync((node.expressions as Node[]).at(-1)!, scope, seen);
		case "AssignmentExpression":
			return mayBeAsync(node.right as Node, scope, seen);
		case "CallExpression": {
			let callee = bare(node.callee as Node);
			return memberName(callee) === "bind" && mayBeAsync(callee.object as Node, scope, seen);
		}
		case "MemberExpression":
		case "OptionalMemberExpression": {
			let name = memberName(node);
			if (!name || bare(node.object as Node).type !== "ThisExpression" || !scope.class) {
				return false;
			}
			return ((scope.class.body as Node).body as Node[]).some(member => {
				let key = member.key as Node | undefined;
				if (!key || keyName(key, !!member.computed) !== name) return false;
				if (member.type === "ClassProperty" || member.type === "ClassPrivateProperty") {
					return !!member.value && mayBeAsync(member.value as Node, scope, seen);
				}
				return mayBeAsync(member, scope, seen);
			});
		}
		default:
			return false;
	}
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

/**
 * The promise chains `node` leaves with no one to read them, where its value is thrown away: each
 * side of `&&`, `||` and `??`, each branch of a condition, each expression of a sequence, what `!`
 * reads, but what is awaited, returned or kept.
 */
function dropped(node: Node): Node[] {
	node = bare(node);
	switch (node.type) {
		case "LogicalExpression":
			return [...dropped(node.left as Node), ...dropped(node.right as Node)];
		case "ConditionalExpression":
			return [node.test, node.consequent, node.alternate].flatMap(part => dropped(part as Node));
		case "SequenceExpression":
			return (node.expressions as Node[]).flatMap(dropped);
		case "UnaryExpression":
			return node.operator === "void" ? [] : dropped(node.argument as Node);
		case "CallExpression":
		case "OptionalCallExpression":
			return CHAINS.has(memberName(bare(node.callee as Node)) ?? "") && !marksRead(node)
				? [node]
				: [];
		default:
			return [];
	}
}

/** Whether `name` names a module of timers, or one only known as the program runs. */
function timerModule(source: Node | undefined) {
	if (!source) return false;
	let name = keyName(source, true);
	return name === undefined || TIMER_MODULES.has(name);
}

/**
 * Where `source`, of `file`, starts something nothing waits on, other than through `background`,
 * `later` and `every` (`background.ts`). Each is a kind of form, whatever it is written as:
 * - `void`, of anything;
 * - a timer, or a callback scheduled, by any name: `setTimeout`, `setInterval`, `setImmediate`,
 *   `queueMicrotask` and `nextTick`, as a name, a property (`globalThis.setTimeout`,
 *   `globalThis["setInterval"]`, `` [`setImmediate`] ``), or taken out of an object; a global read
 *   by a name only known as the program runs; and anything of `node:timers`, imported, exported,
 *   re-exported or imported as it runs (but its types), or a module imported by a name only known
 *   as it runs;
 * - `.finally(`, anywhere;
 * - a `.then(`, `.catch(` or `.finally(` chain whose value is thrown away or only tested: a
 *   statement, a side of `&&`, a branch of a condition, an expression of a sequence (`dropped`), an
 *   `if`, `while`, `do … while` or `for` test, but `.catch(() => {})`, which only marks a promise
 *   awaited later as read;
 * - an async function handed to `on`, `once`, `addEventListener` and the like, there, by any name
 *   in scope that may hold one, or as a method or field of the class `this` is (`mayBeAsync`).
 * `helper` is `background.ts`, which makes the timers and reads the promises.
 *
 * What it doesn't see, by design: it reads one module's syntax, never types or other modules.
 * - A global reached through another name first (`let g = globalThis; g[name](…)`) and read by a
 *   key only known as the program runs.
 * - An async handler that is a property of an object literal, or of an object made elsewhere
 *   (`emitter.on("x", handlers.onData)`, an imported function).
 * - It counts a key only known as the program runs, destructured from any object, as a timer,
 *   whatever the object is.
 */
export function unwatched(source: string, file: string, helper = false): string[] {
	let program = parse(source, { sourceType: "module", plugins: ["typescript"] })
		.program as unknown as Node;
	let made = scopes(program);
	let found = new Set<string>();
	let visit = (node: Node, parent: Node | undefined, key: string, scope: Scope) => {
		if (TYPE_DECLARATIONS.has(node.type)) return;
		let inner = made.get(node) ?? scope;
		let say = (what: string) => found.add(`${what} ${file}:${node.loc?.start.line}`);
		if (node.type === "UnaryExpression" && node.operator === "void") say("void");
		if (!helper) {
			// By its name, as a value: never a key's own name, which the next checks read.
			let named = key === "property" && !!parent && isMember(parent)
				|| key === "key" && !!parent && !parent.computed
					&& ["ObjectProperty", "ObjectMethod", "ClassMethod", "ClassProperty"].includes(
						parent.type,
					);
			if (node.type === "Identifier" && TIMERS.has(node.name as string) && !named) say("timer");
			if (isMember(node)) {
				let name = memberName(node);
				if (name !== undefined && TIMERS.has(name)) say("timer");
				if (name === undefined && GLOBALS.has((bare(node.object as Node).name ?? "") as string)) {
					say("timer");
				}
			}
			// Taken out of an object, as `let { setTimeout: wait } = globalThis` takes it.
			if (node.type === "ObjectProperty" && parent?.type === "ObjectPattern") {
				let name = keyName(node.key as Node, !!node.computed);
				if (name === undefined || TIMERS.has(name)) say("timer");
			}
			// Types alone, as the declaration says or each name it brings in or out does.
			let specifiers = (node.specifiers ?? []) as Node[];
			let typeOnly = node.importKind === "type" || node.exportKind === "type"
				|| specifiers.length > 0
					&& specifiers.every(specifier =>
						specifier.importKind === "type" || specifier.exportKind === "type"
					);
			if (
				["ImportDeclaration", "ExportAllDeclaration", "ExportNamedDeclaration"].includes(node.type)
				&& node.source && !typeOnly && timerModule(node.source as Node)
			) say("timer");
			if (
				node.type === "TSImportEqualsDeclaration" && !typeOnly
				&& (node.moduleReference as Node).type === "TSExternalModuleReference"
				&& timerModule((node.moduleReference as Node).expression as Node)
			) say("timer");
			if (node.type === "CallExpression" || node.type === "ImportExpression") {
				let callee = node.type === "ImportExpression" ? node : bare(node.callee as Node);
				let asked = node.type === "ImportExpression"
					? node.source as Node
					: (node.arguments as Node[])[0];
				if (
					(callee.type === "Import" || node.type === "ImportExpression"
						|| callee.type === "Identifier" && callee.name === "require")
					&& timerModule(asked)
				) say("timer");
			}
		}
		if (node.type === "CallExpression" || node.type === "OptionalCallExpression") {
			let name = memberName(bare(node.callee as Node));
			if (name === "finally") say("finally");
			if (
				name && LISTENS.has(name)
				&& (node.arguments as Node[]).some(argument => mayBeAsync(argument, inner))
			) say("async listener");
		}
		if (!helper) {
			let thrownAway = node.type === "ExpressionStatement"
				? [node.expression as Node]
				: node.type === "ForStatement"
				? [node.init, node.test, node.update].filter((part): part is Node =>
					!!part && (part as Node).type !== "VariableDeclaration"
				)
				: ["IfStatement", "WhileStatement", "DoWhileStatement"].includes(node.type)
				? [node.test as Node]
				: node.type === "SequenceExpression"
				? (node.expressions as Node[]).slice(0, -1)
				: [];
			for (let part of thrownAway) {
				for (let chain of dropped(part)) {
					found.add(`floating ${file}:${chain.loc?.start.line}`);
				}
			}
		}
		for (let [childKey, child] of children(node)) visit(child, node, childKey, inner);
	};
	visit(program, undefined, "", made.get(program)!);
	return [...found];
}
