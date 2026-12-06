import { z } from "zod";

/** A type a field needs, in words, where "a" and its name don't read right. */
const TYPE_WORDS: Partial<Record<string, string>> = {
	int: "a whole number",
	boolean: "true or false",
	object: "an object",
	array: "an array",
};

/**
 * What a field a request got wrong needs, from what the route's own schema says (a type, a size,
 * the values it takes), never from what was sent. It is safe only while those are public and fixed:
 * a schema whose allowed values or bounds came from one tenant's data would show them to anyone.
 */
function fieldNeeds(issue: z.core.$ZodIssue): string {
	switch (issue.code) {
		case "invalid_type":
			return `needs ${TYPE_WORDS[issue.expected] ?? `a ${issue.expected}`}`;
		case "too_small":
		case "too_big": {
			let bound = Number(issue.code === "too_small" ? issue.minimum : issue.maximum);
			let side = issue.code === "too_small" ? "at least" : "at most";
			return issue.origin === "string"
				? `needs ${side} ${bound} ${bound === 1 ? "character" : "characters"}`
				: issue.origin === "array"
				? `needs ${side} ${bound} ${bound === 1 ? "item" : "items"}`
				: `needs to be ${side} ${bound}`;
		}
		case "invalid_value":
			return `takes one of ${issue.values.map(value => JSON.stringify(value)).join(", ")}`;
		case "invalid_format":
			// A pattern's own expression is nothing a caller could act on.
			return issue.format === "regex"
				? "isn't in the form it takes"
				: `needs the ${issue.format} format`;
		case "not_multiple_of":
			return `needs a multiple of ${Number(issue.divisor)}`;
		case "invalid_union":
			return "doesn't fit any form it takes";
		default:
			return "isn't accepted";
	}
}

/**
 * Why a request was refused, in words a caller can act on: what didn't fit, up to three things,
 * each the body or a field and what the route's schema says it needs, or that there is a field the
 * route doesn't take; or that it wasn't JSON. Nothing the request sent is quoted: a field is named
 * only by a path of at most three plain identifiers and indexes, and a field the route doesn't take
 * is never named.
 */
export function unreadBody(error: unknown) {
	if (error instanceof SyntaxError) return "The request body isn't JSON.";
	if (!(error instanceof z.ZodError)) return undefined;
	let said = error.issues.flatMap(formIssues).slice(0, 3).map(issue => {
		if (issue.code === "unrecognized_keys") return "it has a field this route doesn't take";
		let what = fieldNeeds(issue);
		if (!issue.path.length) return `the body ${what}`;
		let named = issue.path.length <= 3
			&& issue.path.every(part =>
				typeof part === "number"
				|| typeof part === "string" && /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(part)
			);
		return named ? `${issue.path.join(".")} ${what}` : `a field ${what}`;
	});
	return `The request doesn't fit this route: ${[...new Set(said)].join("; ")}.`;
}

/**
 * What didn't fit where a body, or a field, fits none of the forms it may take: of the one form whose
 * fields are all it names, what of that form didn't fit; with none or several such forms, only that.
 */
function formIssues(issue: z.core.$ZodIssue): z.core.$ZodIssue[] {
	if (issue.code !== "invalid_union") return [issue];
	let named = issue.errors.filter(form =>
		!form.some(inner => inner.code === "unrecognized_keys" && !inner.path.length)
	);
	if (named.length !== 1) return [issue];
	return named[0]!.flatMap(inner => formIssues({ ...inner, path: [...issue.path, ...inner.path] }));
}
