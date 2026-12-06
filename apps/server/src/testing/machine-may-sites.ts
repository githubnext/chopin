import { parse } from "@babel/parser";

import { spells } from "../../../../scripts/spells";

type Node = {
	type: string;
	start?: number | null;
	end?: number | null;
	loc?: { start: { line: number } } | null;
	[key: string]: unknown;
};

/** A machine's fields that say it may hold nothing more: it was revoked, or it was spent. */
const FIELDS = new Set(["revokedAt", "spentAt"]);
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
const TYPE_DECLARATIONS = new Set([
	"TSTypeAliasDeclaration",
	"TSInterfaceDeclaration",
	"TSDeclareFunction",
	"TSDeclareMethod",
]);

/**
 * A place in the server that reads whether a machine was revoked or spent, or mints or verifies a
 * credential a machine holds.
 */
export type MachineSite = {
	file: string;
	line: number;
	/**
	 * The named function it is in: `Class.method()`, `name()` for a function, or one bound to a
	 * variable or property, `call("words")` for one handed to a call named by its strings (a route),
	 * or `top level`.
	 */
	scope: string;
	/** What it reads or calls, as written, its spaces made one. */
	written: string;
	/** `revokedAt` or `spentAt` for a read, else the purpose of the credential it mints or verifies. */
	what: string;
	/** Whether its function passes `machineMay`: calls it, or a function of the same file that does. */
	gated: boolean;
};

/** A named function: whether it passes `machineMay`, what it calls, and whether a call names it. */
type Scope = { name: string; gate: boolean; calls: Set<string>; byCall?: boolean };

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

/** The name an identifier, a private name or a string key gives. */
function keyName(node: Node | undefined): string | undefined {
	if (!node) return undefined;
	if (node.type === "Identifier") return node.name as string;
	if (node.type === "PrivateName") return `#${(node.id as Node).name as string}`;
	if (node.type === "StringLiteral") return node.value as string;
	return undefined;
}

/** The name a member expression reads, as `a.b`, `a?.b`, `a.#b` or `a["b"]` name it. */
function memberName(node: Node): string | undefined {
	if (node.type !== "MemberExpression" && node.type !== "OptionalMemberExpression") {
		return undefined;
	}
	let property = node.property as Node;
	if (node.computed) {
		return property.type === "StringLiteral"
			? property.value as string
			: undefined;
	}
	return keyName(property);
}

/** A function's name as a scope says it: `name()`; nothing for none. */
function asCalled(name: string | undefined) {
	return name === undefined ? undefined : `${name}()`;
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
 * Each place in `files` that reads a machine's `revokedAt` or `spentAt`, or makes one of `calls`
 * (`receiver.method`, as `called` names it, to the purpose of the credential it mints or verifies),
 * and whether the function it is in passes `machineMay`: calls it (by that name, on anything), or
 * calls a function of the same file that does, every one of that name. A file that spells neither
 * field, nor both names of any call (`spells`), has no site, and isn't parsed.
 */
export function machineSites(
	files: ReadonlyArray<{ file: string; text: string }>,
	calls: ReadonlyMap<string, string>,
): MachineSite[] {
	// The names a site needs: a field's, or each of a call's.
	let needs = [
		...[...FIELDS].map(field => [field]),
		...[...calls.keys()].map(call => call.split(".")),
	];
	return files.flatMap(({ file, text }) => {
		if (!needs.some(names => names.every(name => spells(text, name)))) return [];
		let program = parse(text, { sourceType: "module", plugins: ["typescript"] })
			.program as unknown as Node;
		let source = (node: Node) => text.slice(node.start ?? 0, node.end ?? 0).replace(/\s+/g, " ");
		let scopes: Scope[] = [];
		let found: Array<Omit<MachineSite, "gated"> & { in: Scope }> = [];
		let top: Scope = { name: "top level", gate: false, calls: new Set() };
		/**
		 * The name a function goes by, as `MachineSite.scope` says, in `scope`; undefined for one that
		 * has none.
		 */
		let named = (
			node: Node,
			parent: Node | undefined,
			key: string,
			scope: Scope,
			owner = "class",
		) => {
			if (node.type === "FunctionDeclaration") return asCalled(keyName(node.id as Node));
			if (node.type === "ClassMethod" || node.type === "ClassPrivateMethod") {
				return asCalled(`${owner}.${keyName(node.key as Node)}`);
			}
			if (node.type === "ObjectMethod") return asCalled(keyName(node.key as Node));
			if (parent?.type === "VariableDeclarator" && key === "init") {
				return asCalled(keyName(parent.id as Node));
			}
			if (parent?.type === "ObjectProperty" && key === "value" && !parent.computed) {
				return asCalled(keyName(parent.key as Node));
			}
			if (
				(parent?.type === "ClassProperty" || parent?.type === "ClassPrivateProperty")
				&& key === "value"
			) return asCalled(`${owner}.${keyName(parent.key as Node)}`);
			if (
				(parent?.type === "CallExpression" || parent?.type === "OptionalCallExpression")
				&& key === "arguments"
			) {
				// One handed to `whileStill` runs as the last step of the function that hands it over: it
				// is that function's (`external-calls.ts`).
				if (source(parent.callee as Node) === "whileStill") return undefined;
				let words = (parent.arguments as Node[]).filter(value => value.type === "StringLiteral");
				if (!words.length) return undefined;
				let call = `${source(parent.callee as Node)}(${words.map(source).join(", ")})`;
				// One handed to a call inside another named so, as a route's handler, is named within it.
				return scope.byCall ? `${scope.name} › ${call}` : call;
			}
			return undefined;
		};
		let walk = (
			node: Node,
			parent: Node | undefined,
			key: string,
			scope: Scope,
			owner?: string,
		) => {
			if (TYPE_DECLARATIONS.has(node.type)) return;
			if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
				owner = keyName(node.id as Node | undefined) ?? owner;
			}
			if (FUNCTIONS.has(node.type)) {
				let name = named(node, parent, key, scope, owner);
				if (name !== undefined) {
					let byCall = parent?.type === "CallExpression"
						|| parent?.type === "OptionalCallExpression";
					scope = { name, gate: false, calls: new Set(), byCall };
					scopes.push(scope);
				}
			}
			let at = { file, line: node.loc?.start.line ?? 0, scope: scope.name, in: scope };
			if (
				FIELDS.has(memberName(node) ?? "")
				&& !(parent?.type === "AssignmentExpression" && key === "left")
			) found.push({ ...at, written: source(node), what: memberName(node)! });
			if (
				node.type === "ObjectProperty" && parent?.type === "ObjectPattern" && !node.computed
				&& FIELDS.has(keyName(node.key as Node) ?? "")
			) found.push({ ...at, written: source(node), what: keyName(node.key as Node)! });
			if (node.type === "CallExpression" || node.type === "OptionalCallExpression") {
				let callee = bare(node.callee as Node);
				let name = callee.type === "Identifier" ? callee.name as string : memberName(callee);
				if (name === "machineMay" || name === "#machineMay") scope.gate = true;
				if (callee.type === "Identifier") scope.calls.add(`${name}()`);
				else if (name && owner && bare(callee.object as Node).type === "ThisExpression") {
					scope.calls.add(`${owner}.${name}()`);
				}
				let purpose = calls.get(called(node) ?? "");
				if (purpose) found.push({ ...at, written: source(callee), what: purpose });
			}
			for (let [childKey, child] of children(node)) walk(child, node, childKey, scope, owner);
		};
		walk(program, undefined, "", top);
		// A function passes it through another of the same file only when each one of that name does.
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
		return found.map(({ in: scope, ...site }) => ({ ...site, gated: scope.gate }));
	});
}

/** A site as an exception names it: its file, its function and what it reads or calls as written. */
export const siteName = ({ file, scope, written }: MachineSite) => `${file}, ${scope}: ${written}`;

/**
 * The sites that don't pass `machineMay` and no exception excuses; the exceptions that name no
 * such site (unused); and those that name more than one (ambiguous), which excuse neither.
 */
export function unexcused(sites: readonly MachineSite[], exceptions: ReadonlyMap<string, string>) {
	let needing = sites.filter(site => !site.gated);
	let named = [...exceptions.keys()].map(key => ({
		key,
		found: sites.filter(site => siteName(site) === key),
	}));
	let excused = new Set(
		named.flatMap(({ found }) => found.length === 1 && needing.includes(found[0]!) ? found : []),
	);
	return {
		unexcused: needing.filter(site => !excused.has(site)).map(site =>
			`${site.file}:${site.line}: ${site.written} (${site.what}, in ${site.scope})`
		),
		unused: named.filter(({ found }) =>
			!found.length || (found.length === 1 && !needing.includes(found[0]!))
		).map(({ key }) => key),
		ambiguous: named.filter(({ found }) => found.length > 1).map(({ key, found }) =>
			`${key} (lines ${found.map(({ line }) => line).join(", ")})`
		),
	};
}

/** A class whose options must name the gate, or a function given its sources, by which argument. */
export type GatedTakers = {
	classes: ReadonlyMap<string, number>;
	functions: ReadonlyMap<string, number>;
};

/**
 * Where `files` build a module that issues or honours a machine's credential, or hand one its
 * sources, with a cast on those options (`as`, or `<T>`), there or on the variable they come from:
 * a cast lets a required gate be left out with no error. A class that extends one of `takers`'s is
 * one of them too. Each as `file:line: name`.
 */
export function castOptions(
	files: ReadonlyArray<{ file: string; text: string }>,
	takers: GatedTakers,
) {
	let casts = new Set(["TSAsExpression", "TSTypeAssertion"]);
	let unwrapped = (node: Node | undefined) => {
		while (node?.type === "ParenthesizedExpression") node = node.expression as Node;
		return node;
	};
	let named = [...takers.classes.keys(), ...takers.functions.keys()];
	// A file that never spells one of them (`spells`) builds none, nor extends one.
	return files.filter(({ text }) => named.some(name => spells(text, name))).flatMap(
		({ file, text }) => {
			let program = parse(text, { sourceType: "module", plugins: ["typescript"] })
				.program as unknown as Node;
			let classes = new Map(takers.classes);
			let initial = new Map<string, Node>();
			let visit = (node: Node, each: (node: Node) => void) => {
				each(node);
				for (let [, child] of children(node)) visit(child, each);
			};
			visit(program, node => {
				if (
					node.type === "VariableDeclarator" && (node.id as Node).type === "Identifier" && node.init
				) {
					initial.set((node.id as Node).name as string, node.init as Node);
				}
				let base = node.superClass as Node | undefined;
				let at = base?.type === "Identifier" ? classes.get(base.name as string) : undefined;
				if (at !== undefined && node.id) classes.set(keyName(node.id as Node)!, at);
			});
			let found: string[] = [];
			visit(program, node => {
				let callee = node.callee as Node | undefined;
				let name = callee?.type === "Identifier" ? callee.name as string : undefined;
				let at = name === undefined
					? undefined
					: node.type === "NewExpression"
					? classes.get(name)
					: node.type === "CallExpression"
					? takers.functions.get(name)
					: undefined;
				if (at === undefined) return;
				let given = unwrapped((node.arguments as Node[])[at]);
				let from = given?.type === "Identifier"
					? unwrapped(initial.get(given.name as string))
					: given;
				if (from && casts.has(from.type)) found.push(`${file}:${node.loc?.start.line}: ${name}`);
			});
			return found;
		},
	);
}
