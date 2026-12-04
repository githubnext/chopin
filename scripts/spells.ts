/**
 * Whether a module's source can name a word, read from its text alone, before a scan of its syntax.
 *
 * A scan that looks for a name or a string as a parser gives it (`Identifier.name`,
 * `StringLiteral.value`, a template's cooked text, a JSX string) finds nothing in a file that never
 * spells it, so it can skip that file unparsed. A parser gives the word for more than its letters
 * written out, and each of these spells it too, so a skipped file never hides a finding:
 * - any letter escaped as a name or a string escapes it: `\u0066`, `\u{66}`, `\x66`, `\e` for a
 *   letter with no escape of its own, or a script's legacy octal escape, `\146`;
 * - a string's line continuation (a backslash ending the line) between two letters, which adds none;
 * - a JSX character reference: `&#102;`, `&#x66;`.
 * A comment or a longer word holding it spells it as well: that only parses a file for nothing.
 */

const patterns = new Map<string, RegExp>();

/** A number in hex, as a pattern taking its letters in either case, as escapes do. */
function hex(value: string) {
	return value.replace(/[a-f]/g, letter => `[${letter}${letter.toUpperCase()}]`);
}

/** Each way a name, a string or JSX may write `letter`. */
function letterForms(letter: string) {
	let point = letter.codePointAt(0)!;
	let code = point.toString(16);
	let written = letter.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return [
		written,
		`\\\\${written}`,
		`\\\\0?${point.toString(8)}`,
		`\\\\x${hex(code.padStart(2, "0"))}`,
		`\\\\u${hex(code.padStart(4, "0"))}`,
		`\\\\u\\{0*${hex(code)}\\}`,
		`&#0*${point};`,
		`&#[xX]0*${hex(code)};`,
	].join("|");
}

/** A string's line continuations, any number of them, which a parser drops. */
const CONTINUED = String.raw`(?:\\(?:\r\n|[\n\r\u2028\u2029]))*`;

/** Whether `text` may spell `word`, a name's letters (ASCII, `$` and `_`), as a parser reads it. */
export function spells(text: string, word: string): boolean {
	let pattern = patterns.get(word);
	if (!pattern) {
		pattern = new RegExp([...word].map(letter => `(?:${letterForms(letter)})`).join(CONTINUED));
		patterns.set(word, pattern);
	}
	return pattern.test(text);
}
