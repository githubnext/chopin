/**
 * Only a browser's Save, in the document or the Decisions inbox, names who saved an answer the
 * Planner should act on, so only the turn it starts acts for that person. The questions core reports
 * the saver (`submit` has the person's socket; `answerDecision`, how agents answer, has none; the
 * inbox's `answerFromInbox` has the person who answered), and `main.ts` hands it to `answerTurns`
 * at each place a saved answer comes from. `main.ts` starts the server as it loads, so no test can
 * import it: this one reads its source, and fails when one of those places changes.
 */
import { expect, test } from "bun:test";

/** The arguments of each `handOffAnswer(...)` call in `source`, split at their top-level commas. */
function calls(source: string): string[][] {
	return [...source.matchAll(/(?<!function )\bhandOffAnswer\(/g)].map(match => {
		let args: string[] = [];
		let depth = 0;
		let arg = "";
		for (let at = match.index + match[0].length; at < source.length; at++) {
			let char = source[at]!;
			if (char === ")" && depth === 0) break;
			if (char === "(") depth++;
			if (char === ")") depth--;
			if (char === "," && depth === 0) {
				args.push(arg.trim());
				arg = "";
			} else arg += char;
		}
		if (arg.trim()) args.push(arg.trim());
		return args;
	});
}

test("main.ts hands answerTurns a saver only from a browser's Save", async () => {
	let source = await Bun.file(new URL("../main.ts", import.meta.url)).text();
	let browser = /case "question:submit":[\s\S]*?\n\t\t\treturn;/.exec(source)?.[0] ?? "";
	let inbox = /answerFromInbox\(\{[\s\S]*?\n\t\t\}, input\)/.exec(source)?.[0] ?? "";

	// The saver `Questions.submit` reports for the socket that saved, passed on as it is.
	expect(browser).toContain("(id, generation, saver) => handOffAnswer(");
	expect(calls(browser)).toEqual([["room.id", "id", "generation", "saver"]]);
	// A Save in the Decisions inbox is the person's own in a browser too: `answerFromInbox` names
	// them (`inbox-answer.test.ts`), and it is passed on as it is.
	expect(inbox).toContain("handOff: (channelId, id, generation, saver) =>");
	expect(calls(inbox)).toEqual([["channelId", "id", "generation", "saver"]]);
	// Everywhere else (`/mcp` `answer_decision`, the Planner's `orchestrate answer`, and an answer a
	// client could not be given) names no one.
	expect(calls(source.replace(browser, "").replace(inbox, "")).map(args => args.at(-1))).toEqual([
		"undefined",
		"undefined",
		"undefined",
	]);
});
