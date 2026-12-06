import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SOURCE = readFileSync(join(import.meta.dir, "session.ts"), "utf8");

/** The body of the method that begins with `signature`, by its braces. */
function body(signature: string): { start: number; end: number } {
	let start = SOURCE.indexOf(signature);
	expect(start).toBeGreaterThanOrEqual(0);
	let open = SOURCE.indexOf("{", SOURCE.indexOf(")", start));
	let depth = 0;
	for (let at = open; at < SOURCE.length; at++) {
		if (SOURCE[at] === "{") depth++;
		if (SOURCE[at] === "}" && --depth === 0) return { start, end: at };
	}
	throw new Error(`no end to ${signature}`);
}

describe("a login's credentials", () => {
	it("leave Sessions for a use only through #handOver's decision, or the writer's own token()", () => {
		let decision = body("\t#handedOver(");
		let made = [...SOURCE.matchAll(/this\.#authenticated\(/g)].map(match => match.index);
		expect(made.length).toBeGreaterThan(0);
		expect(made.filter(at => at < decision.start || at > decision.end)).toEqual([]);
		// The only token handed out without a decision is token(), which only the writer serves.
		let token = body("\ttoken(id: string, revision: number)");
		expect(SOURCE.slice(token.start, token.end)).toContain(
			"if (!this.#writing()) return undefined;",
		);
		let handedTokens = [...SOURCE.matchAll(/\?\s*current\.accessToken|return [a-z]+\.accessToken/g)]
			.map(match => match.index);
		expect(handedTokens.filter(at => at < token.start || at > token.end)).toEqual([]);
		// Every public way to a login's credentials hands them over through it.
		for (
			let method of [
				"\tasync authenticate(request: Request)",
				"\tasync resolve(id: string)",
				"\tasync inspect(id: string)",
				"\tasync use<T>(",
				"\tasync #resolveId(",
			]
		) {
			// The member's text, up to the next member.
			let start = SOURCE.indexOf(method);
			let end = SOURCE.slice(start + 1).search(/\n\t(\/\*\*|async |#|[a-z]+\()/) + start + 1;
			expect([method, /#handOver\(|#resolveId\(/.test(SOURCE.slice(start, end))]).toEqual([
				method,
				true,
			]);
		}
	});
});
