import { parse } from "@babel/parser";
import { dirname, join, resolve } from "node:path";

import { spells } from "../../../../scripts/spells";
import { bare, children, isMember, keyName, memberName, type Node } from "./unwatched";

/** chopin's CLI, which reaches the service manager, and the module that holds the real one. */
const MAIN = join(import.meta.dir, "..", "main");
const SERVICE = join(import.meta.dir, "..", "service");
/** What runs chopin's CLI in this process, by its name in main.ts. */
const CLI = new Set(["runCli", "connect"]);
/** chopin's commands by name, each with a `run`. */
const COMMANDS = "COMMANDS";
/** This machine's own service manager (`systemHost`) and what runs its programs. */
const REAL = new Set(["systemHost", "runProcess"]);
const TYPE_DECLARATIONS = new Set([
	"TSTypeAliasDeclaration",
	"TSInterfaceDeclaration",
	"TSDeclareFunction",
	"TSModuleDeclaration",
]);
const FUNCTIONS = new Set([
	"FunctionDeclaration",
	"FunctionExpression",
	"ArrowFunctionExpression",
	"ObjectMethod",
	"ClassMethod",
	"ClassPrivateMethod",
]);

type Module = "main" | "service";
/** What a name may hold: chopin's CLI, its commands, the real service manager, or a module. */
type Held = "cli" | "commands" | "real" | Module;

/** The module `specifier` names from `file`, if it is main.ts or service.ts. */
function moduleOf(specifier: Node | undefined, file: string): Module | "unknown" | undefined {
	let name = specifier ? keyName(specifier, true) : undefined;
	if (name === undefined) return "unknown";
	if (!name.startsWith(".")) return undefined;
	let path = resolve(dirname(file), name).replace(/\.(?:[cm]?[jt]s|tsx)$/, "");
	return path === MAIN ? "main" : path === SERVICE ? "service" : undefined;
}

/** What `module`'s export `name` holds. */
function exported(module: Module, name: string | undefined): Held | "unknown" | undefined {
	if (name === undefined) return "unknown";
	if (module === "main") return CLI.has(name) ? "cli" : name === COMMANDS ? "commands" : undefined;
	return REAL.has(name) ? "real" : undefined;
}

/** `import("…")` or `require("…")`: the module it loads, as `moduleOf` reads it. */
function loads(node: Node, file: string) {
	if (node.type === "ImportExpression") return moduleOf(node.source as Node, file);
	if (node.type !== "CallExpression") return undefined;
	let callee = bare(node.callee as Node);
	if (callee.type !== "Import" && !(callee.type === "Identifier" && callee.name === "require")) {
		return undefined;
	}
	return moduleOf((node.arguments as Node[])[0], file);
}

/**
 * Whether a call's injected argument is an object written out whose `host`, as the object ends up,
 * is something: its last `host`, with no spread or key only known as it runs after it, not a getter,
 * and neither null nor undefined.
 */
function injectsHost(call: Node) {
	let [argv, injected] = call.arguments as Node[];
	if (argv?.type === "SpreadElement" || !injected) return false;
	let object = bare(injected);
	if (object.type !== "ObjectExpression") return false;
	let properties = object.properties as Node[];
	let named = (property: Node) =>
		property.type === "SpreadElement"
			? undefined
			: keyName(property.key as Node, !!property.computed);
	let at = properties.findLastIndex(property => named(property) === "host");
	if (at < 0 || properties[at]!.type !== "ObjectProperty") return false;
	if (properties.slice(at + 1).some(property => named(property) === undefined)) return false;
	let value = bare(properties[at]!.value as Node);
	return value.type !== "NullLiteral"
		&& !(value.type === "Identifier" && value.name === "undefined")
		&& !(value.type === "UnaryExpression" && value.operator === "void");
}

function isWordChar(code: number): boolean {
	return (
		(code >= 0x30 && code <= 0x39)
		|| (code >= 0x41 && code <= 0x5a)
		|| (code >= 0x61 && code <= 0x7a)
		|| code === 0x5f
		|| code === 0x24
	);
}

function isLineTerminator(code: number): boolean {
	return code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029;
}

function isWhitespace(code: number): boolean {
	if (code <= 0x20) {
		return code === 0x20 || (code >= 0x09 && code <= 0x0d);
	}
	if (code < 0xa0) return false;
	return (
		code === 0xa0
		|| code === 0x1680
		|| (code >= 0x2000 && code <= 0x200a)
		|| code === 0x2028
		|| code === 0x2029
		|| code === 0x202f
		|| code === 0x205f
		|| code === 0x3000
		|| code === 0xfeff
	);
}

/**
 * Whether `source` contains a standalone `import` keyword followed by zero or more whitespace
 * characters or JavaScript comments (`/* … *\/`, `// …`) and `(`. The keyword can't be escaped.
 * Scans right-to-left in one linear pass with constant space so repeated comment delimiters never
 * backtrack or mask a later `import(`.
 */
export function hasDynamicImport(source: string): boolean {
	let firstImport = source.indexOf("import");
	if (firstImport < 0) return false;
	let lastParen = source.lastIndexOf("(");
	if (lastParen < firstImport + 6) return false;

	let n = source.length;
	// Sliding reachability to `(` from j + 1 .. j + 4, plus the next line end and block-comment end.
	let r1 = false;
	let r2 = false;
	let r3 = false;
	let r4 = false;
	let afterLine = false;
	let afterBlock = false;

	for (let j = lastParen; j >= firstImport + 6; j--) {
		if (j + 2 < n && isLineTerminator(source.charCodeAt(j + 2))) {
			afterLine = r2;
		}
		if (
			j + 3 < n
			&& source.charCodeAt(j + 2) === 0x2a
			&& source.charCodeAt(j + 3) === 0x2f
		) {
			afterBlock = r4;
		}

		let c = source.charCodeAt(j);
		let rj = false;
		if (c === 0x28) {
			rj = true;
		} else if (isWhitespace(c)) {
			rj = r1;
		} else if (c === 0x2f && j + 1 < n) {
			let next = source.charCodeAt(j + 1);
			if (next === 0x2f) rj = afterLine;
			else if (next === 0x2a) rj = afterBlock;
		}

		if (
			rj
			&& source.charCodeAt(j - 6) === 0x69
			&& source.charCodeAt(j - 5) === 0x6d
			&& source.charCodeAt(j - 4) === 0x70
			&& source.charCodeAt(j - 3) === 0x6f
			&& source.charCodeAt(j - 2) === 0x72
			&& source.charCodeAt(j - 1) === 0x74
			&& (j === 6 || !isWordChar(source.charCodeAt(j - 7)))
		) {
			return true;
		}

		r4 = r3;
		r3 = r2;
		r2 = r1;
		r1 = rj;
	}
	return false;
}

/**
 * Whether `source` may hold anything `unhosted` finds: each starts from main.ts or service.ts named
 * as a module, whose specifier spells its name (only a file in a folder named so could load it as
 * `.` or `..`, and they are files), or from `require(` or `import(`, which may load one by a name
 * only known as the program runs.
 */
function mayLoad(source: string) {
	return ["main", "service", "require"].some(word => spells(source, word))
		|| hasDynamicImport(source);
}

/** A pattern a name is given a value by, which `held` follows: a name, or a module's names taken. */
function bindable(pattern: Node) {
	let at = bare(pattern);
	if (at.type === "AssignmentPattern") at = bare(at.left as Node);
	return at.type === "Identifier" || at.type === "ObjectPattern";
}

/** What wraps an expression without changing its value: parentheses and TypeScript's assertions. */
const WRAPPERS = new Set([
	"ParenthesizedExpression",
	"TSAsExpression",
	"TSSatisfiesExpression",
	"TSNonNullExpression",
	"AwaitExpression",
]);

/** `node` with what wraps it (`WRAPPERS`), and what that is in. */
function unwrapped(node: Node, parents: Node[]) {
	let at = parents.length - 1;
	while (at >= 0 && WRAPPERS.has(parents[at]!.type)) node = parents[at--]!;
	return { node, parent: parents[at] };
}

/**
 * Where `source`, of `file`, runs chopin's CLI in this process, or reaches the service manager, with
 * no stand-in for this machine's service manager. Each is a kind of form, whatever it is written as:
 * - a call of `runCli` or `connect` from main.ts, or of any `.run` in a module that has chopin's
 *   `COMMANDS`, whose injected argument (the second) is not an object written out with a `host`;
 * - `runCli` or `connect`, or a `.run` there, handed on as a value, whose calls can't be read;
 * - `systemHost` or `runProcess` from service.ts, anywhere: the real service manager;
 * - main.ts or service.ts re-exported, or loaded by a name only known as it runs.
 * Any name counts: imported, renamed, kept in another name, the module's namespace (`import * as`,
 * `import()` or `require()`, destructured or not), or a property of one by any key, computed or not.
 *
 * What it doesn't see, by design: it reads one module's syntax, never what a value is as it runs.
 * - A wrapper in the module that passes on a host it is given (`(args, host?) => runCli(args,
 *   { host })`) passes one, to this; whether its own callers give it one isn't followed.
 * - A program it starts (`chopin service …` in a child process) is refused by the real service
 *   manager under `bun test` (CHOPIN_TEST_NO_REAL_SERVICE) instead.
 */
export function unhosted(source: string, file: string): string[] {
	if (!mayLoad(source)) return [];
	let program = parse(source, {
		sourceType: "module",
		plugins: ["typescript", "explicitResourceManagement"],
	}).program as unknown as Node;
	let found = new Set<string>();
	let say = (what: string, node: Node) => found.add(`${what} ${file}:${node.loc?.start.line}`);
	let held = new Map<string, Held>();
	/** What `value`, given to a name, holds. */
	let holds = (value: Node | undefined): Held | "unknown" | undefined => {
		if (!value) return undefined;
		value = bare(value);
		if (value.type === "AwaitExpression") value = bare(value.argument as Node);
		if (value.type === "Identifier") return held.get(value.name as string);
		if (isMember(value)) {
			let object = holds(value.object as Node);
			return object === "main" || object === "service"
				? exported(object, memberName(value))
				: undefined;
		}
		return loads(value, file);
	};
	/** Gives each name `pattern` binds what it takes of `value`. */
	let bind = (pattern: Node, value: Held | "unknown" | undefined, at: Node): boolean => {
		if (!value) return false;
		if (value === "unknown") {
			say("main.ts or service.ts loaded by a name only known as it runs:", at);
			return false;
		}
		pattern = bare(pattern);
		if (pattern.type === "AssignmentPattern") pattern = pattern.left as Node;
		if (pattern.type === "Identifier") {
			let name = pattern.name as string;
			let before = held.get(name);
			if (before === value) return false;
			// Held only ever grows, so this ends; a name that holds two things can't be read.
			if (before) {
				say(`${name} given both ${before} and ${value}:`, at);
				return false;
			}
			held.set(name, value);
			return true;
		}
		if (pattern.type !== "ObjectPattern" || (value !== "main" && value !== "service")) {
			return false;
		}
		let changed = false;
		for (let property of pattern.properties as Node[]) {
			if (property.type === "RestElement") {
				changed = bind(property.argument as Node, value, at) || changed;
				continue;
			}
			let taken = exported(value, keyName(property.key as Node, !!property.computed));
			if (taken === "unknown") say(`${value}.ts read by a key only known as it runs:`, at);
			else changed = bind(property.value as Node, taken, at) || changed;
		}
		return changed;
	};
	/** Each place a name is given a value: a declaration, or an assignment. */
	let sites: Array<{ pattern: Node; value: Node }> = [];
	let collect = (node: Node) => {
		if (TYPE_DECLARATIONS.has(node.type)) return;
		if (
			node.type === "TSImportEqualsDeclaration" && node.importKind !== "type"
			&& (node.moduleReference as Node).type === "TSExternalModuleReference"
		) {
			let module = moduleOf((node.moduleReference as Node).expression as Node, file);
			if (module === "main" || module === "service") {
				held.set((node.id as Node).name as string, module);
			}
		}
		if (node.type === "ImportDeclaration" && node.importKind !== "type") {
			let module = moduleOf(node.source as Node, file);
			if (module === "main" || module === "service") {
				for (let specifier of node.specifiers as Node[]) {
					let local = specifier.local as Node;
					if (specifier.type !== "ImportSpecifier") held.set(local.name as string, module);
					else if (specifier.importKind !== "type") {
						let value = exported(module, keyName(specifier.imported as Node, false));
						if (value && value !== "unknown") held.set(local.name as string, value);
					}
				}
			}
		}
		if (
			(node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration")
			&& node.source && node.exportKind !== "type"
			&& moduleOf(node.source as Node, file) !== undefined
		) say("main.ts or service.ts re-exported:", node);
		// A property given a value is no name: what it holds is handed on, never followed.
		if (node.type === "VariableDeclarator" && node.init && bindable(node.id as Node)) {
			sites.push({ pattern: node.id as Node, value: node.init as Node });
		}
		if (
			node.type === "AssignmentExpression" && node.operator === "=" && bindable(node.left as Node)
		) {
			sites.push({ pattern: node.left as Node, value: node.right as Node });
		}
		for (let [, child] of children(node)) collect(child);
	};
	collect(program);
	// A name kept in another, in any order: until nothing more is learned.
	for (let changed = true; changed;) {
		changed = false;
		for (let site of sites) changed = bind(site.pattern, holds(site.value), site.value) || changed;
	}
	/** Whether this module may run one of chopin's commands by its `.run`. */
	let commands = [...held.values()].some(value => value === "commands" || value === "main");
	/** The values given to names whole, which `held` follows. */
	let kept = new Set(sites.map(site => {
		let value = bare(site.value);
		return value.type === "AwaitExpression" ? bare(value.argument as Node) : value;
	}));
	/**
	 * `node`, which runs chopin's CLI, as what it is in uses it: called, given to a name `held`
	 * follows (`followed`), or else handed on.
	 */
	let runs = (node: Node, parents: Node[], what: string, followed = true) => {
		let { node: whole, parent } = unwrapped(node, parents);
		if (
			(parent?.type === "CallExpression" || parent?.type === "OptionalCallExpression")
			&& parent.callee === whole
		) {
			if (!injectsHost(parent)) say(`${what} without a host:`, parent);
		} else if (!followed || !kept.has(node)) say(`${what} handed on as a value:`, node);
	};
	let visit = (node: Node, parents: Node[], binding: boolean) => {
		if (TYPE_DECLARATIONS.has(node.type)) return;
		let parent = parents.at(-1);
		// A name bound here, in a pattern, never read.
		if (binding && node.type === "Identifier") return;
		if (node.type === "Identifier") {
			let value = held.get(node.name as string);
			if (value === "real") say(`${node.name}, the real service manager:`, node);
			if (value === "cli") runs(node, parents, node.name as string);
			let read = !!parent && isMember(parent) && bare(parent.object as Node) === node;
			if ((value === "main" || value === "service") && !read) {
				if (!kept.has(node)) say(`${node.name}, ${value}.ts's namespace, handed on:`, node);
			}
		}
		let loaded = loads(node, file);
		if (loaded && !kept.has(node)) say(`${loaded} module loaded other than into a name:`, node);
		if (isMember(node)) {
			let object = held.get((bare(node.object as Node).name ?? "") as string);
			let name = memberName(node);
			if (object === "main" || object === "service") {
				let value = exported(object, name);
				if (value === "unknown") say(`${object}.ts read by a key only known as it runs:`, node);
				if (value === "real") say(`${name}, the real service manager:`, node);
				if (value === "cli") runs(node, parents, name!);
			}
			// A command's `run`, by its name or by a key only known as it runs, called.
			if (commands && name === "run") runs(node, parents, "a command's run", false);
			if (commands && name === undefined) {
				let { node: whole, parent: call } = unwrapped(node, parents);
				if (call?.type === "CallExpression" && call.callee === whole && !injectsHost(call)) {
					say("a call by a key only known as it runs, without a host:", call);
				}
			}
		}
		let at = [...parents, node];
		let walk = (child: Node | undefined | null, asBinding = false) => {
			if (child && typeof child === "object") visit(child, at, asBinding);
		};
		switch (node.type) {
			case "TSImportEqualsDeclaration":
				return;
			case "ImportDeclaration":
			case "ExportAllDeclaration":
				return;
			case "VariableDeclarator":
				walk(node.id as Node, true);
				walk(node.init as Node);
				return;
			case "AssignmentExpression":
				walk(node.left as Node, (node.left as Node).type !== "MemberExpression");
				walk(node.right as Node);
				return;
			case "CatchClause":
				walk(node.param as Node, true);
				walk(node.body as Node);
				return;
			case "ObjectProperty":
				if (binding) {
					if (node.computed) walk(node.key as Node);
					walk(node.value as Node, true);
					return;
				}
				if (node.computed) walk(node.key as Node);
				walk(node.value as Node);
				return;
			case "AssignmentPattern":
				walk(node.left as Node, true);
				walk(node.right as Node);
				return;
			case "MemberExpression":
			case "OptionalMemberExpression":
				walk(node.object as Node);
				if (node.computed) walk(node.property as Node);
				return;
			case "ClassDeclaration":
			case "ClassExpression":
				walk(node.superClass as Node);
				walk(node.body as Node);
				return;
			case "ClassMethod":
			case "ClassPrivateMethod":
			case "ClassProperty":
			case "ClassPrivateProperty":
			case "ObjectMethod":
				if (node.computed) walk(node.key as Node);
				break;
			case "LabeledStatement":
				walk(node.body as Node);
				return;
			case "BreakStatement":
			case "ContinueStatement":
				return;
		}
		if (FUNCTIONS.has(node.type)) {
			for (let parameter of node.params as Node[]) walk(parameter, true);
			walk(node.body as Node);
			return;
		}
		for (let [key, child] of children(node)) {
			if (key === "key" && !node.computed) continue;
			walk(child, binding && ["ArrayPattern", "RestElement", "ObjectPattern"].includes(node.type));
		}
	};
	visit(program, [], false);
	return [...found];
}
