import { parse } from "@babel/parser";

import { spells } from "../../../../scripts/spells";

type Node = {
	type: string;
	start?: number | null;
	end?: number | null;
	loc?: { start: { line: number } } | null;
	[key: string]: unknown;
};

const FUNCTIONS = new Set([
	"FunctionDeclaration",
	"FunctionExpression",
	"ArrowFunctionExpression",
	"ClassMethod",
	"ClassPrivateMethod",
	"ObjectMethod",
]);
/** Where TypeScript keeps types, which never run. */
const TYPE_KEYS = new Set([
	"typeAnnotation",
	"returnType",
	"typeParameters",
	"typeArguments",
	"superTypeParameters",
	"implements",
]);

/** A place in the server that writes a fact a pool runner decides from, or a route that drains. */
export type RunnerFactSite = {
	file: string;
	line: number;
	/**
	 * The named function it is in: `name()` for a function or one bound to a variable or property,
	 * `route("METHOD", "path")` for a route's handler, or `top level`.
	 */
	scope: string;
	/** What it calls or registers, as written, its spaces made one. */
	written: string;
	/** The fact it writes (`draining`, `needs`, `lease`, `spend`), or `drain route`. */
	what: string;
	/**
	 * Whether its function goes through a runner's event: is one of `gates`, calls one, or calls a
	 * function of the same file that does, every one of that name.
	 */
	gated: boolean;
};

type Scope = { name: string; gate: boolean; calls: Set<string> };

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

/** `node` without the parentheses and TypeScript assertions around it. */
function bare(node: Node): Node {
	while (
		["ParenthesizedExpression", "TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression"]
			.includes(node.type)
	) node = node.expression as Node;
	return node;
}

/** The name an identifier or a string key gives. */
function keyName(node: Node | undefined): string | undefined {
	if (node?.type === "Identifier") return node.name as string;
	if (node?.type === "StringLiteral") return node.value as string;
	return undefined;
}

/** The name a member expression reads. */
function memberName(node: Node): string | undefined {
	if (node.type !== "MemberExpression" && node.type !== "OptionalMemberExpression") {
		return undefined;
	}
	return node.computed ? undefined : keyName(node.property as Node);
}

/**
 * Whether `text` spells each name of one of `names` (a name alone, or a call's `receiver.method`),
 * as a file that holds it must (`spells`).
 */
function spellsAny(text: string, names: Iterable<string>) {
	return [...names].some(each => each.split(".").every(name => spells(text, name)));
}

/** What a call calls on what, as `receiver.method`, the last name of each. */
function called(call: Node): string | undefined {
	let callee = bare(call.callee as Node);
	let method = memberName(callee);
	if (!method) return undefined;
	let object = bare(callee.object as Node);
	let receiver = object.type === "Identifier" ? object.name as string : memberName(object);
	return receiver && `${receiver}.${method}`;
}

/**
 * Each place in `files` that makes one of `calls` (`receiver.method`, to the fact it writes), and
 * each `route(method, path)` whose path names a drain, with whether its function goes through one
 * of `gates` (by name). A file that spells none of them has none, and isn't parsed.
 */
export function runnerFactSites(
	files: ReadonlyArray<{ file: string; text: string }>,
	calls: ReadonlyMap<string, string>,
	gates: ReadonlySet<string>,
): RunnerFactSite[] {
	return files.flatMap(({ file, text }) => {
		let routes = spells(text, "route") && spells(text, "drain");
		if (!routes && !spellsAny(text, calls.keys())) return [];
		let program = parse(text, { sourceType: "module", plugins: ["typescript"] })
			.program as unknown as Node;
		let source = (node: Node) => text.slice(node.start ?? 0, node.end ?? 0).replace(/\s+/g, " ");
		let scopes: Scope[] = [];
		let found: Array<Omit<RunnerFactSite, "gated"> & { in: Scope }> = [];
		/** The name a function goes by; undefined for one that has none. */
		let named = (node: Node, parent: Node | undefined, key: string) => {
			let name = node.type === "FunctionDeclaration" || node.type === "ObjectMethod"
					|| node.type === "ClassMethod" || node.type === "ClassPrivateMethod"
				? keyName((node.id ?? node.key) as Node)
				: parent?.type === "VariableDeclarator" && key === "init"
				? keyName(parent.id as Node)
				: parent?.type === "ObjectProperty" && key === "value" && !parent.computed
				? keyName(parent.key as Node)
				: undefined;
			if (name !== undefined) return `${name}()`;
			let callee = parent?.type === "CallExpression" && key === "arguments"
				? bare(parent.callee as Node)
				: undefined;
			if (callee?.type === "Identifier" && callee.name === "route") {
				let words = (parent!.arguments as Node[]).filter(value => value.type === "StringLiteral");
				return `route(${words.map(source).join(", ")})`;
			}
			return undefined;
		};
		let walk = (node: Node, parent: Node | undefined, key: string, scope: Scope) => {
			if (FUNCTIONS.has(node.type)) {
				let name = named(node, parent, key);
				if (name !== undefined) {
					scope = { name, gate: gates.has(name), calls: new Set() };
					scopes.push(scope);
				}
			}
			if (node.type === "CallExpression" || node.type === "OptionalCallExpression") {
				let at = { file, line: node.loc?.start.line ?? 0, scope: scope.name, in: scope };
				let callee = bare(node.callee as Node);
				if (callee.type === "Identifier") {
					let name = `${callee.name as string}()`;
					if (gates.has(name)) scope.gate = true;
					scope.calls.add(name);
					let [method, path] = node.arguments as Node[];
					if (
						callee.name === "route" && method?.type === "StringLiteral"
						&& path?.type === "StringLiteral" && /\/drain\b/.test(path.value as string)
					) {
						found.push({
							...at,
							written: `${source(method)} ${source(path)}`,
							what: "drain route",
						});
					}
				}
				let what = calls.get(called(node) ?? "");
				if (what) found.push({ ...at, written: source(callee), what });
			}
			for (let [childKey, child] of children(node)) walk(child, node, childKey, scope);
		};
		walk(program, undefined, "", { name: "top level", gate: false, calls: new Set() });
		// A function goes through a gate by another of the same file only when each one of that
		// name does.
		for (let changed = true; changed;) {
			changed = false;
			for (let scope of scopes) {
				if (scope.gate) continue;
				scope.gate = [...scope.calls].some(name => {
					let same = scopes.filter(other => other.name === name);
					return same.length > 0 && same.every(other => other.gate);
				});
				changed ||= scope.gate;
			}
		}
		// A route registered inside a function is its handler's: the handler's gate decides.
		return found.map(({ in: scope, ...site }) => {
			if (site.what !== "drain route") return { ...site, gated: scope.gate };
			let handler = scopes.find(value =>
				value.name === `route(${site.written.replace(" ", ", ")})`
			);
			return { ...site, gated: !!handler?.gate };
		});
	});
}

/** A site as an exception names it: its file, its function and what it calls as written. */
export const runnerFactSiteName = ({ file, scope, written }: RunnerFactSite) =>
	`${file}, ${scope}: ${written}`;

/** A place outside `runner-machine.ts` that reads a runner's state, or carries out a pool effect. */
export type RunnerReadSite = {
	file: string;
	line: number;
	/** The named function it is in, as `RunnerFactSite.scope` says. */
	scope: string;
	/** What it reads or calls, as written, its spaces made one. */
	written: string;
	/** `field` for a read of a runner's state, `effect` for a call that carries out a pool effect. */
	what: "field" | "effect";
};

/** Whether `node` gives a runner's state: `runnerOf(…)`, `runnerState(…)` or `runners().get(…)`. */
function runnerCall(node: Node): boolean {
	let value = bare(node);
	if (value.type === "LogicalExpression") return runnerCall(value.left as Node);
	if (value.type !== "CallExpression" && value.type !== "OptionalCallExpression") return false;
	let callee = bare(value.callee as Node);
	if (callee.type === "Identifier") {
		return ["runnerOf", "runnerState"].includes(callee.name as string);
	}
	if (memberName(callee) !== "get") return false;
	let object = bare(callee.object as Node);
	return object.type === "CallExpression" && keyName(bare(object.callee as Node)) === "runners";
}

/**
 * What iterating `node` gives of the runners: `entries` (`[id, state]`) for the runners themselves
 * (`runners()`, or the map they are kept in, `runnerStates`), `values` (a state each) for their
 * `.values()`; through `Array.from(…)`, `[...…]`, `… ?? []` and `?.`. Undefined for anything else.
 */
function runnersIterated(node: Node): "entries" | "values" | undefined {
	let value = bare(node);
	if (value.type === "Identifier") return value.name === "runnerStates" ? "entries" : undefined;
	if (value.type === "LogicalExpression") return runnersIterated(value.left as Node);
	let [spread, ...rest] = value.type === "ArrayExpression" ? value.elements as Node[] : [];
	if (spread?.type === "SpreadElement" && !rest.length) {
		return runnersIterated(spread.argument as Node);
	}
	if (value.type !== "CallExpression" && value.type !== "OptionalCallExpression") return undefined;
	let callee = bare(value.callee as Node);
	if (callee.type === "Identifier") return callee.name === "runners" ? "entries" : undefined;
	let method = memberName(callee);
	if (method === "from") return runnersIterated((value.arguments as Node[])[0]!);
	let of = runnersIterated(callee.object as Node);
	if (!of) return undefined;
	return method === "values" ? "values" : method === "entries" ? "entries" : undefined;
}

/** The array methods whose callback is handed each element in turn, first. */
const ELEMENT_CALLBACKS = new Set([
	"some",
	"every",
	"filter",
	"find",
	"findLast",
	"map",
	"flatMap",
	"forEach",
]);

/** The name a runner's state is bound to in `pattern`, as iterating `of` gives one. */
function boundState(pattern: Node | undefined, of: "entries" | "values"): string | undefined {
	if (!pattern) return undefined;
	if (of === "values") return pattern.type === "Identifier" ? pattern.name as string : undefined;
	let element = pattern.type === "ArrayPattern" ? (pattern.elements as Node[])[1] : undefined;
	return element?.type === "Identifier" ? element.name as string : undefined;
}

/**
 * Each place in `files` that reads one of `fields` of a runner's state (on what `runnerOf`,
 * `runnerState` or `runners().get` give, a variable bound to one, a parameter typed `RunnerState`,
 * or the runners iterated), or calls one of `effects` (by name, or as `receiver.method`) outside
 * the functions named in `carriers`. A file that spells none of what gives a runner's state, nor
 * one of `effects`, has none, and isn't parsed.
 */
export function runnerReadSites(
	files: ReadonlyArray<{ file: string; text: string }>,
	fields: ReadonlySet<string>,
	effects: ReadonlySet<string>,
	carriers: ReadonlySet<string>,
): RunnerReadSite[] {
	return files.flatMap(({ file, text }) => {
		if (
			!spellsAny(text, [
				"runnerOf",
				"runnerState",
				"runners",
				"runnerStates",
				"RunnerState",
				...effects,
			])
		) {
			return [];
		}
		let program = parse(text, { sourceType: "module", plugins: ["typescript"] })
			.program as unknown as Node;
		let source = (node: Node) => text.slice(node.start ?? 0, node.end ?? 0).replace(/\s+/g, " ");
		let found: RunnerReadSite[] = [];
		let named = (node: Node, parent: Node | undefined, key: string) => {
			let name = node.type === "FunctionDeclaration" || node.type === "ObjectMethod"
					|| node.type === "ClassMethod" || node.type === "ClassPrivateMethod"
				? keyName((node.id ?? node.key) as Node)
				: parent?.type === "VariableDeclarator" && key === "init"
				? keyName(parent.id as Node)
				: parent?.type === "ObjectProperty" && key === "value" && !parent.computed
				? keyName(parent.key as Node)
				: undefined;
			if (name !== undefined) return `${name}()`;
			let callee = parent?.type === "CallExpression" && key === "arguments"
				? bare(parent.callee as Node)
				: undefined;
			if (callee?.type === "Identifier" && callee.name === "route") {
				let words = (parent!.arguments as Node[]).filter(value => value.type === "StringLiteral");
				return `route(${words.map(source).join(", ")})`;
			}
			return undefined;
		};
		/** The names bound to a runner's state, by function, innermost last. */
		let walk = (
			node: Node,
			parent: Node | undefined,
			key: string,
			scope: string,
			bound: Set<string>,
		) => {
			if (FUNCTIONS.has(node.type)) {
				scope = named(node, parent, key) ?? scope;
				bound = new Set(bound);
				for (let param of (node.params as Node[] | undefined) ?? []) {
					let annotation = (param.typeAnnotation as Node | undefined)?.typeAnnotation as
						| Node
						| undefined;
					if (
						param.type === "Identifier" && annotation?.type === "TSTypeReference"
						&& keyName(annotation.typeName as Node) === "RunnerState"
					) bound.add(param.name as string);
				}
			}
			if (
				node.type === "VariableDeclarator" && (node.id as Node).type === "Identifier" && node.init
			) {
				if (runnerCall(node.init as Node)) bound.add((node.id as Node).name as string);
			}
			let iterated = node.type === "ForOfStatement"
				? runnersIterated(node.right as Node)
				: undefined;
			if (iterated) {
				let left = node.left as Node;
				let pattern = left.type === "VariableDeclaration"
					? ((left.declarations as Node[])[0]!.id as Node)
					: left;
				let name = boundState(pattern, iterated);
				if (name) bound.add(name);
			}
			// A callback handed each runner: `Array.from(runnerStates.values()).some(state => …)`.
			if (node.type === "CallExpression" || node.type === "OptionalCallExpression") {
				let callee = bare(node.callee as Node);
				let of = ELEMENT_CALLBACKS.has(memberName(callee) ?? "")
					? runnersIterated(callee.object as Node)
					: undefined;
				let callback = (node.arguments as Node[])[0];
				if (of && callback && FUNCTIONS.has(callback.type)) {
					let name = boundState((callback.params as Node[])[0], of);
					if (name) {
						let inner = new Set(bound).add(name);
						walk(callee, node, "callee", scope, bound);
						for (let [childKey, child] of children(node)) {
							if (child !== callee) walk(child, node, childKey, scope, inner);
						}
						return;
					}
				}
			}
			let at = { file, line: node.loc?.start.line ?? 0, scope };
			if (
				(node.type === "MemberExpression" || node.type === "OptionalMemberExpression")
				&& fields.has(memberName(node) ?? "")
			) {
				let object = bare(node.object as Node);
				if (
					runnerCall(object) || object.type === "Identifier" && bound.has(object.name as string)
				) found.push({ ...at, written: source(node), what: "field" });
			}
			if (
				(node.type === "CallExpression" || node.type === "OptionalCallExpression")
				&& !carriers.has(scope)
			) {
				let callee = bare(node.callee as Node);
				let name = callee.type === "Identifier" ? callee.name as string : called(node);
				if (name && effects.has(name)) {
					found.push({ ...at, written: source(callee), what: "effect" });
				}
			}
			for (let [childKey, child] of children(node)) walk(child, node, childKey, scope, bound);
		};
		walk(program, undefined, "", "top level", new Set());
		return found;
	});
}

/** A place that changes a map the server keeps as a copy of what storage has of its runners. */
export type MirrorWriteSite = {
	file: string;
	line: number;
	/** The named function it is in, as `RunnerFactSite.scope` says. */
	scope: string;
	/** What it calls or assigns, as written, its spaces made one. */
	written: string;
	/** Whether the function it runs in, named or not, awaited something before it. */
	afterAwait: boolean;
};

/**
 * Each place in `files` that changes one of `mirrors` (maps, by the name they are bound to): a call
 * of its `set`, `delete` or `clear`, or an assignment to what its `get` gave, through a name bound
 * to it. With whether the function it runs in awaited before it. A file that spells none of
 * `mirrors` changes none, and isn't parsed.
 */
export function mirrorWriteSites(
	files: ReadonlyArray<{ file: string; text: string }>,
	mirrors: ReadonlySet<string>,
): MirrorWriteSite[] {
	return files.flatMap(({ file, text }) => {
		if (!spellsAny(text, mirrors)) return [];
		let program = parse(text, { sourceType: "module", plugins: ["typescript"] })
			.program as unknown as Node;
		let source = (node: Node) => text.slice(node.start ?? 0, node.end ?? 0).replace(/\s+/g, " ");
		let found: MirrorWriteSite[] = [];
		/** Whether `node` is `<mirror>.get(…)`. */
		let mirrorGet = (node: Node) => {
			let value = bare(node);
			if (value.type !== "CallExpression" && value.type !== "OptionalCallExpression") return false;
			let callee = bare(value.callee as Node);
			let object = memberName(callee) === "get" ? bare(callee.object as Node) : undefined;
			return object?.type === "Identifier" && mirrors.has(object.name as string);
		};
		let walk = (
			node: Node,
			parent: Node | undefined,
			key: string,
			scope: string,
			fn: { awaits: number[] },
			bound: Set<string>,
		) => {
			if (FUNCTIONS.has(node.type)) {
				let name = node.type === "FunctionDeclaration" || node.type === "ObjectMethod"
						|| node.type === "ClassMethod" || node.type === "ClassPrivateMethod"
					? keyName((node.id ?? node.key) as Node)
					: parent?.type === "VariableDeclarator" && key === "init"
					? keyName(parent.id as Node)
					: undefined;
				if (name !== undefined) scope = `${name}()`;
				fn = { awaits: [] };
				bound = new Set(bound);
			}
			if (node.type === "AwaitExpression") fn.awaits.push(node.start ?? 0);
			if (
				node.type === "VariableDeclarator" && (node.id as Node).type === "Identifier" && node.init
				&& mirrorGet(node.init as Node)
			) bound.add((node.id as Node).name as string);
			let at = () => ({
				file,
				line: node.loc?.start.line ?? 0,
				scope,
				written: source(node),
				afterAwait: fn.awaits.some(start => start < (node.start ?? 0)),
			});
			if (node.type === "CallExpression" || node.type === "OptionalCallExpression") {
				let callee = bare(node.callee as Node);
				let object = ["set", "delete", "clear"].includes(memberName(callee) ?? "")
					? bare(callee.object as Node)
					: undefined;
				if (object?.type === "Identifier" && mirrors.has(object.name as string)) found.push(at());
			}
			if (node.type === "AssignmentExpression" || node.type === "UpdateExpression") {
				let target = bare((node.left ?? node.argument) as Node);
				while (target.type === "MemberExpression" || target.type === "OptionalMemberExpression") {
					target = bare(target.object as Node);
				}
				if (target.type === "Identifier" && bound.has(target.name as string)) found.push(at());
			}
			for (let [childKey, child] of children(node)) {
				walk(child, node, childKey, scope, fn, bound);
			}
		};
		walk(program, undefined, "", "top level", { awaits: [] }, new Set());
		return found;
	});
}
