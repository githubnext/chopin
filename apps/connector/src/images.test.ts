import { afterAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtInRecipe, incompleteCommand, installInputs, powershellWord } from "./images";

let scratch = await mkdtemp(join(tmpdir(), "chopin-images-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));

let made = 0;

/** A folder of `files`, each a path in it and its content, executable where said. */
async function folder(files: Record<string, string | { content: string; executable: true }>) {
	let root = join(scratch, `folder-${made++}`);
	await mkdir(root, { mode: 0o700 });
	for (let [path, file] of Object.entries(files)) {
		await mkdir(join(root, path, ".."), { recursive: true, mode: 0o700 });
		let content = typeof file === "string" ? file : file.content;
		await writeFile(join(root, path), content, { mode: typeof file === "string" ? 0o600 : 0o700 });
	}
	return root;
}

describe("the folder --install-from names", () => {
	test("what it holds is read again when a file in it changes, is added or becomes executable", async () => {
		let digest = async (files: Parameters<typeof folder>[0]) => installInputs(await folder(files));
		let first = await digest({ "agent.tgz": "release 1", "deps/natives.tgz": "natives 1" });
		expect(await digest({ "agent.tgz": "release 1", "deps/natives.tgz": "natives 1" })).toBe(first);
		expect(await digest({ "agent.tgz": "release 2", "deps/natives.tgz": "natives 1" })).not.toBe(
			first,
		);
		expect(
			await digest({ "agent.tgz": "release 1", "deps/natives.tgz": "natives 1", "extra.tgz": "x" }),
		).not.toBe(first);
		expect(
			await digest({
				"agent.tgz": { content: "release 1", executable: true },
				"deps/natives.tgz": "natives 1",
			}),
		).not.toBe(first);
		// A file moved to another folder is another input.
		expect(await digest({ "agent.tgz": "release 1", "natives.tgz": "natives 1" })).not.toBe(first);
	});

	test.skipIf(process.platform === "win32")(
		"an install gets a copy anyone may read, of exactly what was digested",
		async () => {
			let source = await folder({
				"agent.tgz": "release 1",
				"bin/setup": { content: "#!/bin/sh\n", executable: true },
			});
			let copy = join(scratch, "copy");
			await mkdir(copy);
			expect(await installInputs(source, copy)).toBe(await installInputs(source));
			expect(await Bun.file(join(copy, "agent.tgz")).text()).toBe("release 1");
			let mode = async (path: string) => (await stat(join(copy, path))).mode & 0o777;
			// The operator's folder is theirs alone (0700); the install reads the copy.
			expect(await mode("agent.tgz")).toBe(0o644);
			expect(await mode("bin")).toBe(0o755);
			expect(await mode("bin/setup")).toBe(0o755);
		},
	);

	test.skipIf(process.platform === "win32")(
		"a link in it is refused rather than followed to what it names on the host",
		async () => {
			let source = await folder({ "agent.tgz": "release 1" });
			await symlink("/etc/passwd", join(source, "passwd"));
			await chmod(source, 0o700);
			await expect(installInputs(source)).rejects.toThrow(
				`${join(source, "passwd")} isn't a file or a folder, and an install is given only those.`,
			);
		},
	);
});

test("an install command must be whole: one that a next line would finish is refused, saying why", () => {
	expect(incompleteCommand("npm install -g a && \\")).toBe(
		"ends with \\, which continues it on the next line",
	);
	for (let operator of ["&&", "||", "|"]) {
		expect(incompleteCommand(`curl -fsSL https://example.com/install.sh ${operator}  `)).toBe(
			`ends with ${operator}, which the next command would finish`,
		);
	}
	expect(incompleteCommand("cat > /tmp/a <<EOF")).toBe(
		"starts a here-document (<<EOF) it doesn't end",
	);
	expect(incompleteCommand("cat > /tmp/a <<'EOF'\nhello\nEOF")).toBeUndefined();
	expect(incompleteCommand("cat > /tmp/a <<-EOF\n\thello\n\tEOF")).toBeUndefined();
	expect(incompleteCommand('grep -q x <<< "$X" || true')).toBeUndefined();
	expect(incompleteCommand("npm install -g a && npm install -g b")).toBeUndefined();
});

test("atomic-acp installs the native Atomic binary via curl and links it relatively alongside atomic-acp", () => {
	let recipe = builtInRecipe("atomic-acp");
	expect(recipe).toBeDefined();
	expect(recipe!.programs).toEqual(["atomic-acp", "atomic"]);
	expect(recipe!.install[0]).toContain("bastani-inc/atomic/main/install.sh");
	expect(recipe!.install[0]).toContain("--ref 0.11.0-alpha.2");
	expect(recipe!.install[1]).toBe(
		'ln -sfn ../atomic/current/atomic "$npm_config_prefix/bin/atomic"',
	);
	expect(recipe!.install[2]).toBe("npm install -g @bastani/atomic-acp@0.0.31-alpha.1");
});

test("powershellWord quotes commas, --, --%, and Unicode single quotes", () => {
	expect(powershellWord("a,b")).toBe("'a,b'");
	expect(powershellWord("--")).toBe("'--'");
	expect(powershellWord("--%")).toBe("'--%'");
	expect(powershellWord("a\u2018b\u2019c\u201ad\u201be")).toBe(
		"'a\u2018\u2018b\u2019\u2019c\u201a\u201ad\u201b\u201be'",
	);
});
