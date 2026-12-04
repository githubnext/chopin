import { parse } from "@babel/parser";
import { expect, test } from "bun:test";

import { spells } from "./spells";

type Node = { type: string; [key: string]: unknown };

/**
 * Every name, string, template text and JSX text the parser gives for `source`: a module's, or a
 * script's, where a string may hold legacy octal escapes.
 */
function read(source: string, sourceType: "module" | "script" = "module"): string[] {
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
	visit(parse(source, { sourceType, plugins: ["typescript", "jsx"] }).program);
	return found;
}

const WORDS = ["fetch", "systemHost", "e2ePort", "localStorage", "revokedAt", "$scope_1"];

/** Each way a name may write `letter`, as the parser takes it. */
function nameForms(letter: string) {
	let code = letter.codePointAt(0)!.toString(16);
	return [
		`\\u${code.padStart(4, "0")}`,
		`\\u${code.padStart(4, "0").toUpperCase()}`,
		`\\u{${code}}`,
		`\\u{000${code.toUpperCase()}}`,
	];
}

/** Each way a string may write `letter`, beyond a name's. */
function stringForms(letter: string) {
	let code = letter.codePointAt(0)!.toString(16);
	// A letter that is no escape of its own is itself after a backslash.
	let plain = /[bfnrtvux0-9]/.test(letter) ? [] : [`\\${letter}`];
	return [...nameForms(letter), `\\x${code}`, `\\x${code.toUpperCase()}`, ...plain];
}

/** Each way a script's string may write `letter` as a legacy octal escape. */
function octalForms(letter: string) {
	let octal = letter.codePointAt(0)!.toString(8);
	return octal.length === 2 ? [`\\${octal}`, `\\0${octal}`] : [`\\${octal}`];
}

/** Each way JSX may write `letter`, as a character reference. */
function jsxForms(letter: string) {
	let point = letter.codePointAt(0)!;
	return [`&#${point};`, `&#00${point};`, `&#x${point.toString(16)};`];
}

/** `word` with its letter at `at` written as `form`. */
function respelled(word: string, at: number, form: string) {
	return word.slice(0, at) + form + word.slice(at + 1);
}

test("a word is spelled however a name, a string, a template or JSX writes it, letter by letter", () => {
	let checked = 0;
	for (let word of WORDS) {
		let sources = [`let ${word} = 1;`, `let s = "${word}";`, `<a title="${word}">${word}</a>;`];
		for (let at = 0; at < word.length; at++) {
			let letter = word[at]!;
			for (let form of nameForms(letter)) sources.push(`let ${respelled(word, at, form)} = 1;`);
			for (let form of stringForms(letter)) {
				sources.push(`let s = "${respelled(word, at, form)}";`);
				sources.push(`let s = \`${respelled(word, at, form)}\`;`);
			}
			for (let form of jsxForms(letter)) {
				sources.push(`<a title="${respelled(word, at, form)}" />;`);
				sources.push(`<a>${respelled(word, at, form)}</a>;`);
			}
			// A line continuation before the letter adds nothing to the string.
			if (at > 0) {
				for (let ending of ["\n", "\r\n", "\u2028"]) {
					sources.push(`let s = "${word.slice(0, at)}\\${ending}${word.slice(at)}";`);
				}
			}
		}
		// Every letter escaped at once.
		sources.push(`let s = "${[...word].map(letter => stringForms(letter)[2]).join("")}";`);
		let scripts = [...word].flatMap((letter, at) =>
			octalForms(letter).map(form => `var s = "${respelled(word, at, form)}";`)
		);
		for (let [sourceType, texts] of [["module", sources], ["script", scripts]] as const) {
			for (let source of texts) {
				// The parser reads the word there: each is a real spelling of it.
				expect([source, read(source, sourceType)]).toEqual([
					source,
					expect.arrayContaining([word]),
				]);
				expect([source, spells(source, word)]).toEqual([source, true]);
				checked++;
			}
		}
	}
	expect(checked).toBeGreaterThan(500);
});

test("a text that never spells the word is not taken as spelling it", () => {
	for (
		let source of [
			"let fench = fet + ch;",
			"let Fetch = 1;",
			'let s = "\\u0046etch";',
			'let s = "fet ch";',
			"let s = `fet${ch}`;",
			"<a>F&#101;tch</a>;",
		]
	) {
		expect(read(source)).not.toContain("fetch");
		expect([source, spells(source, "fetch")]).toEqual([source, false]);
	}
	// A comment, or a longer word, holding it is taken as spelling it, which only costs a parse.
	expect(spells("// fetch", "fetch")).toBe(true);
	expect(spells("let fetcher = 1;", "fetch")).toBe(true);
});
