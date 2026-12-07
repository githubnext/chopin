import { afterEach, describe, expect, test } from "bun:test";
import { dlopen, FFIType, ptr } from "bun:ffi";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { currentUserSid } from "./windows-acl";
import { credentialPipeName, credentialPipes, testing } from "./windows-credential-pipe";

let cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (let cleanup of cleanups.toReversed()) await cleanup();
	cleanups = [];
});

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

describe.skipIf(process.platform !== "win32")("a credential pipe on Windows", () => {
	let k = () =>
		dlopen("kernel32.dll", {
			CreateNamedPipeW: {
				args: [
					FFIType.ptr,
					FFIType.u32,
					FFIType.u32,
					FFIType.u32,
					FFIType.u32,
					FFIType.u32,
					FFIType.u32,
					FFIType.ptr,
				],
				returns: FFIType.ptr,
			},
			CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
			GetLastError: { args: [], returns: FFIType.u32 },
			ProcessIdToSessionId: { args: [FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
		}).symbols;
	/** Whether a pipe of `name` can be made as its first instance: whether the name is free. */
	let free = (name: string) => {
		let path = Buffer.from(`\\\\.\\pipe\\${name}\0`, "utf16le");
		// PIPE_ACCESS_OUTBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE.
		let handle = k().CreateNamedPipeW(ptr(path), 0x2 | 0x00080000, 0, 1, 64, 0, 0, null);
		if (!handle || Number(handle) >= Number.MAX_SAFE_INTEGER) return false;
		k().CloseHandle(handle);
		return true;
	};
	let mySession = () => {
		let session = new Uint32Array(1);
		k().ProcessIdToSessionId(process.pid, ptr(session));
		return session[0]!;
	};
	/** The test's own pipes, the test's account its launcher and the Users group its reader. */
	let made = () => {
		let died: string[] = [];
		let pipes = credentialPipes({ launcher: currentUserSid(), dead: why => died.push(why) });
		cleanups.push(() => pipes.close());
		return { pipes, died };
	};
	const USERS = "S-1-5-32-545";
	/** What the pipe at `path` serves, once an instance of it listens again, as one soon does. */
	let readSoon = async (path: string) => {
		for (let deadline = Date.now() + 5_000;; await Bun.sleep(20)) {
			try {
				return readFileSync(path, "utf8");
			} catch (error) {
				if (Date.now() > deadline) throw error;
			}
		}
	};

	test(
		"a reader in the launch's session reads the value, none before its session is known, and a closed pipe's name is free",
		async () => {
			let { pipes, died } = made();
			let name = credentialPipeName();
			let pipe = await pipes.serve({ name, reader: USERS, value: Buffer.from("token-one") });
			expect(readFileSync(pipe.path, "utf8")).toBe("");
			await pipe.session(mySession());
			expect(readFileSync(pipe.path, "utf8")).toBe("token-one");
			await pipe.set(Buffer.from("token-two"));
			expect(readFileSync(pipe.path, "utf8")).toBe("token-two");
			expect(free(name)).toBe(false);
			await pipe.close();
			expect(free(name)).toBe(true);
			expect(died).toEqual([]);
		},
		60_000,
	);

	test(
		"an instance a reader used keeps the pipe's name while Windows refuses its replacements, and goes once one listens",
		async () => {
			let { pipes, died } = made();
			let name = credentialPipeName();
			let pipe = await pipes.serve({ name, reader: USERS, value: Buffer.from("v") });
			await pipe.session(mySession());
			testing.refuseInstances(pipes, 10_000);
			// Each read takes a listening instance whose replacement is refused, until none listens.
			let read = 0;
			for (let tries = 0; tries < 100; tries++) {
				try {
					expect(readFileSync(pipe.path, "utf8")).toBe("v");
					read++;
				} catch {
					break;
				}
			}
			expect(read).toBeGreaterThan(0);
			// None listens now, and still the name is the launcher's: no one else can make it.
			expect(free(name)).toBe(false);
			// Windows makes instances again: one listens, and the pipe serves.
			testing.refuseInstances(pipes, 0);
			await pipe.set(Buffer.from("w"));
			expect(await readSoon(pipe.path)).toBe("w");
			await pipe.close();
			expect(free(name)).toBe(true);
			expect(died).toEqual([]);
		},
		60_000,
	);
});
