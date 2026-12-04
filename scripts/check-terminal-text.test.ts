import { expect, test } from "bun:test";

import { unsafeWrites } from "./check-terminal-text";

test("a write to the terminal of anything but literal text, numbers, styles and shownText is found", () => {
	let source = [
		"output.say(`Chopin said ${said}`);",
		"options.output.error(error.message);",
		"process.stderr.write(chunk);",
		"console.log(`${name} is done`);",
		"createOutput().say(...lines);",
		"output.say(output.style.dim(`  ${reason}`));",
		'output.say(items.map(item => `- ${item}`).join("\\n"));',
	].join("\n");
	expect(unsafeWrites(source, "example.ts").map(line => Number(line.split(":")[0]))).toEqual([
		1,
		2,
		3,
		4,
		5,
		6,
		7,
	]);
});

test("literal text, numbers, the terminal's styles and shownText of anything else pass, and what isn't a write", () => {
	let source = [
		'output.say("Connected.", "");',
		"output.say(`Reconnecting in ${Math.ceil(ms / 1000)}s, attempt ${attempt + 1} of ${tries.length}.`);",
		"output.error(`Stopped the Planner for ${shownText(document)}: ${errorLine(error)}`);",
		"output.say(output.style.dim(`… ${shownText(why, { limit: 200 })}`));",
		"output.say(...items.map(item => `- ${shownText(item)}`));",
		'output.say(ready ? `${shownText(name)} is ready` : "Nothing is ready.");',
		'process.stdout.write(`${output.style.bold("chopin")}\\n`);',
		"logger.error(`not the terminal: ${said}`);",
		"socket.write(chunk);",
	].join("\n");
	expect(unsafeWrites(source, "example.ts")).toEqual([]);
});

test("the connector's own text a file names in EXEMPT passes there alone, and a file's own writer is checked as a write", () => {
	expect(unsafeWrites("output.say(`Paired with ${url}.`);", "machine.ts")).toEqual([]);
	expect(unsafeWrites("output.say(`Paired with ${url}.`);", "run.ts")).toHaveLength(1);
	expect(
		unsafeWrites(
			"dim(`… ${said}`);\nlet dim = (text: string) => output.say(output.style.dim(text));",
			"planner-spare.ts",
		),
	).toEqual([
		"1: dim(`… ${said}`)",
	]);
});
