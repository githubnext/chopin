export type ParsedArgs = {
	/** Arguments that are not options, in order. */
	positional: string[];
	/** Boolean flags that were given, without their leading dashes. */
	flags: Set<string>;
	/** Options that take a value, without their leading dashes. */
	options: Map<string, string>;
	/** Options that may be given more than once, every value in order. */
	lists: Map<string, string[]>;
	/** Everything after a bare `--`, such as an agent's ACP command; undefined without one. */
	rest?: string[];
};

/** A mistake in how a command was called, which exits 2. */
export class UsageError extends Error {}

/**
 * Parse one command's arguments. `--name value` and `--name=value` both set an option; an
 * unknown `--option` is refused.
 */
export function parseArgs(
	args: string[],
	spec: { flags?: string[]; options?: string[]; lists?: string[] } = {},
): ParsedArgs {
	let flags = new Set(spec.flags ?? []);
	let lists = new Set(spec.lists ?? []);
	let options = new Set([...(spec.options ?? []), ...lists]);
	let parsed: ParsedArgs = {
		positional: [],
		flags: new Set(),
		options: new Map(),
		lists: new Map(),
	};
	for (let index = 0; index < args.length; index++) {
		let arg = args[index]!;
		if (arg === "--") {
			parsed.rest = args.slice(index + 1);
			break;
		}
		if (!arg.startsWith("--") || arg === "-") {
			parsed.positional.push(arg);
			continue;
		}
		let split = arg.indexOf("=");
		let name = arg.slice(2, split < 0 ? undefined : split);
		if (flags.has(name) && split < 0) {
			parsed.flags.add(name);
		} else if (options.has(name)) {
			let value = split < 0 ? args[++index] : arg.slice(split + 1);
			if (value === undefined || value === "" || split < 0 && value.startsWith("--")) {
				throw new UsageError(`--${name} needs a value.`);
			}
			parsed.options.set(name, value);
			if (lists.has(name)) parsed.lists.set(name, [...parsed.lists.get(name) ?? [], value]);
		} else {
			throw new UsageError(`Unknown option: --${name}`);
		}
	}
	return parsed;
}
