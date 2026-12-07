import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SOURCE = import.meta.dir;

test("only tests reach a credential pipe's test-only ways in: no other module imports them", () => {
	let reaching = readdirSync(SOURCE)
		.filter(name => name.endsWith(".ts") && !name.endsWith(".test.ts"))
		.filter(name => {
			let text = readFileSync(join(SOURCE, name), "utf8");
			return /import\s*\{[^}]*\btesting\b[^}]*\}\s*from\s*"\.\/windows-credential-pipe"/.test(text);
		});
	expect(reaching).toEqual([]);
	// The thread takes its test-only work from the launcher's own module alone, never from a request.
	let worker = readFileSync(join(SOURCE, "windows-credential-pipe-worker.ts"), "utf8");
	expect(worker).not.toMatch(/process\.env|readFileSync|argv/);
});
