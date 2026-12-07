import { z } from "zod";
import { ExperimentError } from "@chopin/experiment";

/**
 * Reads `value` as `schema` does, or refuses it (`invalid-request`), saying what didn't fit as
 * `unreadBody` does with `schema` at hand, so it can name the fields `schema` declares.
 */
export function fit<Schema extends z.ZodType>(schema: Schema, value: unknown): z.output<Schema> {
	let read = schema.safeParse(value);
	if (read.success) return read.data;
	throw new ExperimentError("invalid-request", unreadBody(read.error, schema)!);
}

/** A type a field needs, in words, where "a" and its name don't read right. */
const TYPE_WORDS: Partial<Record<string, string>> = {
	int: "a whole number",
	boolean: "true or false",
	object: "an object",
	// A record is an object whose keys the caller chooses.
	record: "an object",
	array: "an array",
};

/**
 * A schema's literal values as a message shows them, strings quoted as JSON quotes them, a bigint as
 * its digits; undefined for none, or for one no message can show, such as a symbol.
 */
function shown(values: readonly unknown[]) {
	let said = values.map(value =>
		typeof value === "bigint" ? `${value}` : JSON.stringify(value) as string | undefined
	);
	return said.length && said.every(Boolean) ? said.join(", ") : undefined;
}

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
		case "invalid_value": {
			let values = shown(issue.values);
			return values ? `takes one of ${values}` : "isn't accepted";
		}
		case "invalid_format":
			// A pattern's own expression is nothing a caller could act on.
			return issue.format === "regex"
				? "isn't in the form it takes"
				: `needs the ${issue.format} format`;
		case "not_multiple_of":
			return `needs a multiple of ${Number(issue.divisor)}`;
		case "invalid_union": {
			// A discriminated union's discriminator that names no form: the values that do.
			let values = shown((issue as { options?: readonly unknown[] }).options ?? []);
			return values ? `takes one of ${values}` : "doesn't fit any form it takes";
		}
		case "custom":
			// A check of the schema's own says what it needs in fixed words of the schema's (`params.needs`).
			return typeof issue.params?.needs === "string" ? issue.params.needs : "isn't accepted";
		default:
			return "isn't accepted";
	}
}

/**
 * Why a request was refused, in words a caller can act on: what didn't fit, up to three things,
 * each the body or a field and what the route's schema says it needs, or that there is a field the
 * route doesn't take; or that it wasn't JSON. Nothing the request sent is quoted: a field is named
 * only where `schema`, the schema that refused it, declares it, by the names and indexes of at most
 * three steps; any other field, a key the request chose included, is "a field". Without `schema`,
 * no field is named.
 */
export function unreadBody(error: unknown, schema?: z.ZodType) {
	if (error instanceof SyntaxError) return "The request body isn't JSON.";
	if (!(error instanceof z.ZodError)) return undefined;
	let said = ofRightType(error.issues).flatMap(issue => found(issue, schema)).slice(0, 3).map(
		({ issue, named, forms, takes }) => {
			if (issue.code === "unrecognized_keys") {
				// What it takes is said of the body, or of a field it names: of a field it can't name, it would
				// read as the route's.
				let shown = !issue.path.length || named && issue.path.length <= 3;
				let where = issue.path.length && shown
					? `\`${issue.path.join(".")}\` has a field it doesn't take`
					: "it has a field this route doesn't take";
				return takes === undefined || !shown ? where : `${where} (it takes ${takes})`;
			}
			let what = forms ? `needs one of these forms: ${forms}` : fieldNeeds(issue);
			if (!issue.path.length) return `the body ${what}`;
			return named && issue.path.length <= 3
				? `\`${issue.path.join(".")}\` ${what}`
				: `a field ${what}`;
		},
	);
	return `The request doesn't fit this route: ${[...new Set(said)].join("; ")}.`;
}

/**
 * `issues` without a size measured at a field that has the wrong type: zod checks a string given
 * for a list against the list's bounds too, as characters, which says nothing of the field.
 */
function ofRightType(issues: readonly z.core.$ZodIssue[]) {
	let wrong = new Set(
		issues.filter(issue => issue.code === "invalid_type").map(issue => JSON.stringify(issue.path)),
	);
	return issues.filter(issue =>
		(issue.code !== "too_big" && issue.code !== "too_small")
		|| !wrong.has(JSON.stringify(issue.path))
	);
}

/**
 * What didn't fit, each with whether `schema` declares its whole path (`named`). Where a body or a
 * field fits none of the forms it takes, and every form is an object that takes no other field, the
 * one form whose fields are all it names says what of it didn't fit; with none or several such
 * forms, the fields of each form (`forms`); with forms of another kind, only that it fits none.
 */
function found(
	issue: z.core.$ZodIssue,
	schema: z.core.$ZodType | undefined,
): Array<{ issue: z.core.$ZodIssue; named: boolean; forms?: string; takes?: string }> {
	let at = declared(schema, issue.path);
	if (issue.code === "unrecognized_keys") {
		// The fields the object that has one too many takes, by the schema's own names.
		let def = unwrapped(at)?._zod.def;
		let takes = def?.type === "object"
			? fieldsOf(Object.keys((def as z.core.$ZodObjectDef).shape))
			: undefined;
		return [{ issue, named: at !== undefined, ...takes === undefined ? {} : { takes } }];
	}
	if (issue.code === "invalid_union") {
		let forms = unwrapped(at)?._zod.def;
		let options = forms?.type === "union" ? (forms as z.core.$ZodUnionDef).options : [];
		if (options.length && options.length === issue.errors.length && options.every(strictObject)) {
			let named = issue.errors.flatMap((form, index) =>
				form.some(inner => inner.code === "unrecognized_keys" && !inner.path.length) ? [] : [index]
			);
			if (named.length === 1) {
				let [index] = named as [number];
				return ofRightType(issue.errors[index]!).flatMap(inner => found(inner, options[index]))
					.map(said => ({
						...said,
						issue: { ...said.issue, path: [...issue.path, ...said.issue.path] },
					}));
			}
			return [{ issue, named: at !== undefined, forms: formsOf(options) }];
		}
	}
	return [{ issue, named: at !== undefined }];
}

/**
 * An object's fields as a refusal names them: "only `title` and `os`", or "no fields". Undefined
 * where that would be longer than a message should say.
 */
function fieldsOf(keys: readonly string[]) {
	if (!keys.length) return "no fields";
	let named = keys.map(key => `\`${key}\``);
	let said = `only ${
		named.length > 2 ? `${named.slice(0, -1).join(", ")}, and ${named.at(-1)}` : named.join(" and ")
	}`;
	return said.length <= 200 ? said : undefined;
}

/**
 * The forms an object takes, each by its fields, an optional one marked `?`: "`{ needs }` or
 * `{ os }`". Undefined where that would be longer than a message should say.
 */
function formsOf(options: readonly z.core.$ZodType[]) {
	let forms = options.map(option => {
		let { shape } = unwrapped(option)!._zod.def as z.core.$ZodObjectDef;
		let fields = Object.keys(shape).map(key =>
			shape[key]!._zod.optin === "optional" ? `${key}?` : key
		);
		return `\`{ ${fields.join(", ")} }\``;
	});
	let said = forms.length > 2
		? `${forms.slice(0, -1).join(", ")}, or ${forms.at(-1)}`
		: forms.join(" or ");
	return said.length <= 200 ? said : undefined;
}

/**
 * What `schema` declares at `path`, through its objects' own fields, its lists' items, and the forms
 * of a union, where one of them declares the rest of the path: zod reports the issues of the one form
 * a body fits but for its checks, such as a size, as they are, with no union around them.
 */
function declared(
	schema: z.core.$ZodType | undefined,
	path: readonly PropertyKey[],
): z.core.$ZodType | undefined {
	if (!schema || !path.length) return schema;
	let [part, ...rest] = path;
	let def = unwrapped(schema)?._zod.def;
	switch (def?.type) {
		case "object": {
			let { shape } = def as z.core.$ZodObjectDef;
			return typeof part === "string" && Object.hasOwn(shape, part)
				? declared(shape[part], rest)
				: undefined;
		}
		case "array":
			return typeof part === "number"
				? declared((def as z.core.$ZodArrayDef).element, rest)
				: undefined;
		case "union":
			for (let option of (def as z.core.$ZodUnionDef).options) {
				let found = declared(option, path);
				if (found) return found;
			}
			return undefined;
		default:
			return undefined;
	}
}

/** `schema` without what only wraps it: optional, nullable, a default, a transform after it. */
function unwrapped(schema: z.core.$ZodType | undefined): z.core.$ZodType | undefined {
	let def = schema?._zod.def;
	switch (def?.type) {
		case "optional":
		case "nullable":
		case "default":
		case "prefault":
		case "nonoptional":
		case "readonly":
		// A catch takes what fails its schema, but a check after it can still name a field inside.
		case "catch":
			return unwrapped((def as z.core.$ZodOptionalDef).innerType);
		case "pipe":
			return unwrapped((def as z.core.$ZodPipeDef).in);
		case "lazy":
			return unwrapped((def as z.core.$ZodLazyDef).getter());
		default:
			return schema;
	}
}

/** Whether `schema` is an object that takes no field it doesn't declare. */
function strictObject(schema: z.core.$ZodType) {
	let def = unwrapped(schema)!._zod.def;
	return def.type === "object"
		&& (def as z.core.$ZodObjectDef).catchall?._zod.def.type === "never";
}
