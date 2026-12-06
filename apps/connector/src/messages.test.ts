import { afterAll, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { CONNECTOR_UPDATE_REQUIRED } from "@chopin/protocol/connector";

/**
 * Each way a pool machine's connect can fail before it connects, as `chopin connect` reports it:
 * what is wrong, then what fixes it. Never the key.
 */
let scratch = await mkdtemp(join(tmpdir(), "chopin-messages-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));

const KEY = `chopin_pk_${"K".repeat(43)}`;
const MACHINE = `chopin_m_${"M".repeat(43)}`;

/** A directory of programs, first on PATH: a stand-in `agent`, git, and whatever a case adds. */
async function programs(extra: Record<string, string> = {}) {
	let bin = await mkdtemp(join(scratch, "bin-"));
	let files = { agent: "#!/bin/sh\n", ...extra };
	for (let [name, body] of Object.entries(files)) {
		await writeFile(join(bin, name), body);
		await chmod(join(bin, name), 0o755);
	}
	return [bin, dirname(Bun.which("git")!)].join(delimiter);
}

/** `chopin connect` of a pool machine of size 8 against a fake Chopin answering pairing with `pairing`. */
async function connect(
	options: {
		args?: string[];
		pairing?: () => Response;
		url?: string;
		/** The pool pairing key in its environment, the operator's by default. */
		key?: string;
		/** A Linux machine of this architecture (see `chopin-on-host.ts`). */
		arch?: string;
		/** The command it runs: `connect` by default, or `init`. */
		command?: "connect" | "init";
		/** Readies its state folder for the stand-in Chopin at `url` before it starts. */
		before?: (home: string, url: string) => Promise<void>;
	} = {},
) {
	let requests: string[] = [];
	let chopin = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			let path = new URL(request.url).pathname;
			requests.push(path);
			if (path === "/api/connector/pairings") {
				return options.pairing?.() ?? Response.json({ token: MACHINE });
			}
			// Every case stops before it connects; a stored token is refused, as when revoked.
			return Response.json({ error: "machine-revoked" }, { status: 401 });
		},
	});
	let home = await mkdtemp(join(scratch, "home-"));
	let url = options.url ?? `http://127.0.0.1:${chopin.port}`;
	await options.before?.(home, url);
	let child = Bun.spawn([
		process.execPath,
		join(import.meta.dir, "testing", "chopin-on-host.ts"),
		options.command ?? "connect",
		...(options.args ?? ["--capability", "size:8", "--", "agent"]),
	], {
		// Outside any checkout, as a pool machine's service runs.
		cwd: home,
		env: {
			HOME: home,
			CHOPIN_HOME: home,
			CHOPIN_URL: url,
			CHOPIN_POOL_KEY: options.key ?? KEY,
			NO_COLOR: "1",
			PATH: await programs(),
			...options.arch ? { CHOPIN_TEST_ARCH: options.arch } : {},
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	try {
		let code = await Promise.race([child.exited, Bun.sleep(20_000).then(() => "timed out")]);
		let output = await new Response(child.stdout).text() + await new Response(child.stderr).text();
		return { code, output, requests };
	} finally {
		child.kill("SIGKILL");
		await chopin.stop(true);
	}
}

let refused = (status: number, body: Record<string, unknown>) => () =>
	Response.json(body, { status });

const CASES: Array<{
	name: string;
	run: () => ReturnType<typeof connect>;
	says: string[];
}> = [
	{
		name: "this machine can't run Chopin's work",
		run: () => connect({ arch: "arm64" }),
		says: [
			"This pool machine can't run Chopin's work: Chopin runs each of its agents in an MXC sandbox of its own",
			"This machine is arm64; a Linux pool machine runs on x86_64.",
		],
	},
	{
		name: "Chopin can't be reached",
		run: () => connect({ url: "http://127.0.0.1:9" }),
		says: ["Can't reach Chopin at http://127.0.0.1:9", "CHOPIN_URL", "run this command again"],
	},
	{
		name: "no pool pairing key is set",
		run: () => connect({ key: "" }),
		says: [
			"pool pairing key in CHOPIN_POOL_KEY, which isn't set",
			"Have an operator of this Chopin make one for this machine's label",
		],
	},
	{
		name: "the pool pairing key was used, expired, or made for another label",
		run: () => connect({ pairing: refused(403, { error: "pool-key-invalid" }) }),
		says: [
			"Chopin refused the pool pairing key",
			"Have an operator of this Chopin make a new one for this machine's label",
		],
	},
	{
		name: "the server needs a newer chopin",
		run: () =>
			connect({
				pairing: refused(409, {
					error: CONNECTOR_UPDATE_REQUIRED,
					message: "chopin 0.0.1 speaks connector protocol 1, but this server needs protocol 2. "
						+ "Install chopin 0.2.0, then connect again.",
				}),
			}),
		says: ["Install chopin 0.2.0"],
	},
	{
		name: "chopin doesn't know how to install the agent in its sandboxes",
		run: () => connect({ args: ["--capability", "size:8", "--", "missing-for-sure"] }),
		says: [
			"chopin runs missing-for-sure in an MXC sandbox of its own and doesn't know how to install it",
			"Add --install 'COMMAND', where COMMAND installs missing-for-sure into the sandbox's tools",
		],
	},
];

for (let { name, run, says } of CASES) {
	test(`when ${name}, connect says what to run next`, async () => {
		let result = await run();
		expect(result.code, result.output).toBe(1);
		for (let words of says) expect(result.output).toContain(words);
		expect(result.output).not.toContain(KEY);
	}, 30_000);
}

test("each case leaves the key unsent unless pairing itself refused it", async () => {
	let unknown = await connect({ args: ["--capability", "size:8", "--", "missing-for-sure"] });
	expect(unknown.requests).toEqual([]);
	let unsupported = await connect({ arch: "arm64" });
	expect(unsupported.requests).toEqual([]);
	// `init` on a machine paired before, which can't run Chopin's work, asks Chopin nothing either:
	// it doesn't report what the machine supports, as connect does.
	let paired = await connect({
		command: "init",
		args: ["--agent", "atomic"],
		arch: "arm64",
		before: async (home, url) => {
			await writeFile(
				join(home, "machine.json"),
				JSON.stringify({ servers: { [url]: { token: MACHINE, label: "pool-1", pool: true } } }),
			);
		},
	});
	expect(paired.code).toBe(1);
	expect(paired.output).toContain("can't run Chopin's work");
	expect(paired.requests).toEqual([]);
	let unkeyed = await connect({ key: "" });
	expect(unkeyed.requests).toEqual([]);
});

test("the setup guide's troubleshooting table names each of these messages", async () => {
	let guide = await Bun.file(join(import.meta.dir, "../../../docs/chopin-cli.md")).text();
	let table = guide.slice(guide.indexOf("| Message starts with"));
	for (
		let fragment of [
			"can't run Chopin's work",
			"of its own and doesn't know how to install it",
			"Can't reach Chopin at",
			"pool pairing key in CHOPIN_POOL_KEY, which isn't set",
			"Chopin refused the pool pairing key",
			"speaks connector protocol",
			"didn't answer ACP initialize",
			"This machine is already paired with",
		]
	) {
		expect(table).toContain(fragment);
		expect(
			CASES.some(item => item.says.some(says => says.includes(fragment))) || [
				// Said once connected, or when work arrives, rather than stopping connect.
				"speaks connector protocol",
				"didn't answer ACP initialize",
				"This machine is already paired with",
			].includes(fragment),
		).toBe(true);
	}
});
