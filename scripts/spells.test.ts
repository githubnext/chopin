import { parse, type ParserOptions } from "@babel/parser";
import { expect, test } from "bun:test";

import { spells } from "./spells";

type Node = { type: string; [key: string]: unknown };

/**
 * How the scans parse: each `sourceType` and set of plugins one of them reads a file with. A file
 * that `unambiguous` reads holding no `import` or `export` is a script, in sloppy mode.
 */
const PARSES: ParserOptions[] = [
	// The port registry, download and homedir (.ts) scans, and the server's.
	{ sourceType: "module", plugins: ["typescript"] },
	// The homedir scan, of a .tsx file.
	{ sourceType: "module", plugins: ["typescript", "jsx"] },
	// The service host scan.
	{ sourceType: "module", plugins: ["typescript", "explicitResourceManagement"] },
	// check-storage.ts, of .ts, .tsx and JavaScript files.
	{ sourceType: "unambiguous", plugins: ["typescript"] },
	{ sourceType: "unambiguous", plugins: ["typescript", "jsx"] },
	{ sourceType: "unambiguous", plugins: ["jsx"] },
];

/**
 * The words the scans look for, and one with a name's other characters. A word added to a scan is
 * made of `LETTERS`, each checked alone below.
 */
const SCAN_WORDS = [
	"e2ePort",
	"fetch",
	"main",
	"service",
	"require",
	// Joined, so the homedir scan (service-hosts.test.ts) takes this list for no read of it.
	["home", "dir"].join(""),
	"revokedAt",
	"spentAt",
	"plannerCredentials",
	"put",
	"find",
	"planners",
	"redeem",
	"current",
	"app",
	"token",
	"tokens",
	"mint",
	"read",
	"aiPlaceholders",
	"findLaunch",
	"server",
	"ensureLogin",
	"AiCredentials",
	"RepositoryStores",
	"MachinePlanners",
	"PlannerAttachments",
	"launchGitHubToken",
	"mintMcpToken",
	"liveMcpLaunch",
	"liveRun",
	"machines",
	"drain",
	"connections",
	"channels",
	"setNeeds",
	"lease",
	"spend",
	"route",
	"runnerOf",
	"runnerState",
	"runners",
	"RunnerState",
	"endLaunchCopy",
	"endPoolCopy",
	"movePoolPlanner",
	"plannerTurns",
	"localStorage",
	"sessionStorage",
	"$scope_1",
];

/** Every character of a name. */
const LETTERS = [
	..."abcdefghijklmnopqrstuvwxyz",
	..."ABCDEFGHIJKLMNOPQRSTUVWXYZ",
	..."0123456789",
	"$",
	"_",
];

/** A line continuation in a string: a backslash ending the line, with each line ending. */
const CONTINUATIONS = ["\n", "\r\n", "\r", "\u2028", "\u2029"].map(ending => `\\${ending}`);

/** HTML's names for a name's letters that have one. */
const NAMED: Record<string, string[]> = { $: ["dollar"], _: ["lowbar", "UnderBar"] };

/**
 * Ways a source might write `letter`, each with its kind: more than any one place takes, as the
 * parser decides which of them it reads as the letter, and where.
 */
function writings(letter: string): Array<[kind: string, text: string]> {
	let point = letter.codePointAt(0)!;
	let octal = point.toString(8);
	let hexes = [point.toString(16), point.toString(16).toUpperCase()];
	let zeros = ["", "0", "00", "000"];
	return [
		["written", letter],
		["backslash", `\\${letter}`],
		...hexes.map((hex): [string, string] => ["hex", `\\x${hex.padStart(2, "0")}`]),
		...hexes.map((hex): [string, string] => ["unicode", `\\u${hex.padStart(4, "0")}`]),
		...hexes.flatMap(hex =>
			zeros.map((zero): [string, string] => ["code point", `\\u{${zero}${hex}}`])
		),
		...zeros.map((zero): [string, string] => ["octal", `\\${zero}${octal}`]),
		...zeros.map((zero): [string, string] => ["decimal reference", `&#${zero}${point};`]),
		...hexes.flatMap(hex =>
			zeros.flatMap((zero): Array<[string, string]> => [
				["hex reference", `&#x${zero}${hex};`],
				["hex reference", `&#X${zero}${hex};`],
			])
		),
		...(NAMED[letter] ?? []).map((name): [string, string] => ["named reference", `&${name};`]),
	];
}

/** Where a word may stand in a source: as a name, in a string or a template, or in JSX. */
const PLACES = [
	{ kind: "name", source: (word: string) => `let ${word} = 1;` },
	{ kind: "string", source: (word: string) => `let s = "${word}";` },
	{ kind: "string", source: (word: string) => `let s = '${word}';` },
	{ kind: "string", source: (word: string) => `let s = \`${word}\`;` },
	{ kind: "jsx", source: (word: string) => `let e = <a title="${word}" />;` },
	{ kind: "jsx", source: (word: string) => `let e = <a>${word}</a>;` },
];

/** Every name, string, template text and JSX text the parser reads in `source`; none if it can't. */
function read(source: string, options: ParserOptions): string[] {
	let program: unknown;
	try {
		program = parse(source, options).program;
	} catch {
		return [];
	}
	let found: string[] = [];
	let visit = (value: unknown) => {
		if (Array.isArray(value)) return value.forEach(visit);
		if (!value || typeof value !== "object") return;
		let node = value as Node;
		if (node.type === "Identifier") found.push(node.name as string);
		if (node.type === "StringLiteral" || node.type === "JSXText") found.push(node.value as string);
		if (node.type === "TemplateElement") found.push((node.value as { cooked: string }).cooked);
		for (let [key, child] of Object.entries(node)) if (key !== "loc") visit(child);
	};
	visit(program);
	return found;
}

test(
	"each way the parser reads a letter of a scan's word, in each place and as each scan parses, spells it",
	() => {
		let kinds = new Map<string, number>();
		for (let letter of LETTERS) {
			let word = `w${letter}w`;
			let spellings: Array<[string, string]> = [
				...writings(letter),
				...CONTINUATIONS.map((
					continued,
				): [string, string] => ["continuation", `${continued}${letter}`]),
			];
			for (let [kind, text] of spellings) {
				for (let place of PLACES) {
					let source = place.source(`w${text}w`);
					for (let options of PARSES) {
						// Only what the parser reads as the word is a spelling of it.
						if (!read(source, options).includes(word)) continue;
						kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
						expect([source, options, spells(source, word)]).toEqual([source, options, true]);
					}
				}
			}
		}
		// Every kind but HTML's names is read somewhere, so none passes for want of a case.
		expect([...kinds.keys()].sort()).toEqual([
			"backslash",
			"code point",
			"continuation",
			"decimal reference",
			"hex",
			"hex reference",
			"octal",
			"unicode",
			"written",
		]);
	},
	60_000,
);

/** A seeded random number in [0, 1) each call (mulberry32), so a failure can be run again. */
function seeded(seed: number) {
	return () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const SEED = 1224;

test(
	"each scan's word, its letters spelled every way mixed by a seeded draw, spells it wherever the parser reads it",
	() => {
		let random = seeded(SEED);
		let pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)]!;
		/** The writings of `letter` that a place of `kind` may read as it, to draw from. */
		let drawn = (kind: string, letter: string) =>
			writings(letter).filter(([form]) =>
				kind === "name"
					? ["written", "unicode", "code point"].includes(form)
					: kind === "jsx"
					? ["written", "decimal reference", "hex reference"].includes(form)
					: !form.includes("reference")
			);
		let spelled = 0;
		for (let word of SCAN_WORDS) {
			for (let place of PLACES) {
				for (let options of PARSES) {
					for (let draw = 0; draw < 4; draw++) {
						let text = [...word].map((letter, at) => {
							let continued = place.kind === "string" && at > 0 && random() < 0.3;
							return (continued ? pick(CONTINUATIONS) : "") + pick(drawn(place.kind, letter))[1];
						}).join("");
						let source = place.source(text);
						if (!read(source, options).includes(word)) continue;
						spelled++;
						expect([SEED, source, options, spells(source, word)]).toEqual([
							SEED,
							source,
							options,
							true,
						]);
					}
				}
			}
		}
		// Most draws are read as the word somewhere.
		expect(spelled).toBeGreaterThan(SCAN_WORDS.length * PLACES.length * 4);
	},
	60_000,
);

test("a text that never spells the word is not taken as spelling it", () => {
	for (
		let source of [
			"let fench = fet + ch;",
			"let Fetch = 1;",
			'let s = "\\u0046etch";',
			'let s = "fet ch";',
			"let s = `fet${ch}`;",
			"let e = <a>F&#101;tch</a>;",
		]
	) {
		expect(read(source, PARSES[1]!)).not.toContain("fetch");
		expect([source, spells(source, "fetch")]).toEqual([source, false]);
	}
	// A comment, or a longer word, holding it is taken as spelling it, which only costs a parse.
	expect(spells("// fetch", "fetch")).toBe(true);
	expect(spells("let fetcher = 1;", "fetch")).toBe(true);
}, 60_000);
