import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { managedEnvironment, privateAgentState } from "./ai-agent";
import { githubPaths } from "./github-token";
import {
	type AgentImage,
	FAST_FORWARD,
	hostLoopbackInGuest,
	PREPARE,
	SandboxRefused,
	type VmContext,
	type VmLaunch,
	vmSpec,
	within,
} from "./launch-spec";
import { WINDOWS_PREPARE } from "./windows-prepare";

/** The folder beside a restored repository its fast-forward may make, as its image names it. */
const STAGING = ".chopin-fast-forward.0123456789abcdef";

const BASE = "/home/mona/.local/state/chopin/connector";
const IMAGE: AgentImage = {
	path: [`${BASE}/mxc/tools/k1/bin`],
	environment: { TOOLS_SETTING: "1" },
};
const CONTEXT: VmContext = { base: BASE, image: IMAGE, real: path => path };

describe("what a launch's sandbox is given", () => {
	let run = `${BASE}/runs/run-1`;
	let launch: VmLaunch = {
		command: ["/home/mona/.local/bin/copilot", "--acp"],
		cwd: "/work/app",
		env: { CHOPIN_MCP_TOKEN_FILE: `${run}.tokens/mcp` },
		own: [`${run}.tokens`, `${run}.agent`],
		agentHome: `${run}.agent`,
		repository: {
			source: "/home/mona/src/app/.git",
			path: "/work/app",
			commit: "0123456789abcdef0123456789abcdef01234567",
			branch: "chopin/implement-1",
			origin: "https://github.com/mona/app.git",
		},
	};

	test("a run gets its token folder and agent state, and the git directory it clones from read-only, and nothing else", () => {
		let spec = vmSpec(launch, CONTEXT);
		expect(spec.shares).toEqual([
			{ host: `${run}.agent`, guest: `${run}.agent`, mode: "rw" },
			{ host: `${run}.tokens`, guest: `${run}.tokens`, mode: "ro" },
			{ host: "/home/mona/src/app/.git", guest: "/home/mona/src/app/.git", mode: "ro" },
		]);
	});

	test("no share the guest writes is a path into the person's repository", () => {
		let spec = vmSpec(launch, CONTEXT);
		for (let share of spec.shares.filter(share => share.mode === "rw")) {
			expect(share.host.startsWith(BASE)).toBe(true);
		}
		expect(spec.shares.find(share => share.host.startsWith("/home/mona/src"))?.mode).toBe("ro");
	});

	test("the guest clones the repository before the agent starts, with alternates it only reads", () => {
		let spec = vmSpec(launch, CONTEXT);
		expect(spec.command.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
		expect(spec.command[2]).toBe(PREPARE);
		expect(spec.command.slice(3)).toEqual(["chopin-launch", "copilot", "--acp"]);
		expect(PREPARE).toContain('git clone -q --no-checkout --shared "$CHOPIN_GUEST_SOURCE"');
		expect(spec.environment).toMatchObject({
			CHOPIN_GUEST_REPOSITORY: "/work/app",
			CHOPIN_GUEST_SOURCE: "/home/mona/src/app/.git",
			CHOPIN_GUEST_COMMIT: "0123456789abcdef0123456789abcdef01234567",
			CHOPIN_GUEST_BRANCH: "chopin/implement-1",
			CHOPIN_GUEST_ORIGIN: "https://github.com/mona/app.git",
		});
		expect(spec.cwd).toBe("/");
	});

	test("a Planner reads its own checkout, files and all, and works in its own clone in its folder", () => {
		let checkout = "/home/mona/src/app";
		let folder = `${BASE}/planners/mona/app/doc-1`;
		let spec = vmSpec({
			command: ["my-planner", "--serve"],
			cwd: "/work/app",
			env: { CHOPIN_CHECKOUT: checkout, CHOPIN_WORKTREE: "/work/app" },
			own: [`${folder}.tokens`],
			reads: [checkout],
			repository: { source: `${checkout}/.git`, path: "/work/app", dissociate: true },
			disk: `${folder}.disk`,
		}, CONTEXT);
		expect(spec.environment.CHOPIN_GUEST_DISSOCIATE).toBe("1");
		expect(spec.shares.map(share => [share.host, share.mode])).toEqual([
			[`${folder}.tokens`, "ro"],
			[checkout, "ro"],
		]);
	});

	test("a restored image shares only its helper-exported work and home alongside the private agent state", () => {
		let snapshot = {
			work: "/srv/pool/exports/planner.work",
			home: "/srv/pool/exports/planner.home",
		};
		let spec = vmSpec({ ...launch, repository: undefined, cwd: snapshot.work }, {
			...CONTEXT,
			snapshot,
		});
		expect(spec.environment.HOME).toBe(snapshot.home);
		expect(spec.shares).toEqual([
			{ host: `${run}.agent`, guest: `${run}.agent`, mode: "rw" },
			{ host: snapshot.work, guest: snapshot.work, mode: "rw" },
			{ host: snapshot.home, guest: snapshot.home, mode: "rw" },
			{ host: `${run}.tokens`, guest: `${run}.tokens`, mode: "ro" },
		]);
		expect(() =>
			vmSpec(
				{ ...launch, repository: undefined, cwd: snapshot.work, writable: ["/srv/pool"] },
				{ ...CONTEXT, snapshot },
			)
		).toThrow(/outside chopin's state directory/);
		expect(() =>
			vmSpec(launch, {
				...CONTEXT,
				snapshot,
				real: path => path === snapshot.work ? "/srv/other" : path,
			})
		).toThrow(SandboxRefused);
	});

	test("a working directory inside the restored work is the guest's own, never followed out through a link on the host", () => {
		let snapshot = {
			work: "/srv/pool/exports/planner.work",
			home: "/srv/pool/exports/planner.home",
		};
		let cwd = `${snapshot.work}/repo`;
		// The guest left a link there to a folder of the host's.
		let spec = vmSpec({ ...launch, repository: undefined, cwd }, {
			...CONTEXT,
			snapshot,
			real: path => path === cwd ? "/srv/private" : path,
		});
		expect(spec.cwd).toBe(cwd);
		expect(spec.shares).toEqual([
			{ host: `${run}.agent`, guest: `${run}.agent`, mode: "rw" },
			{ host: snapshot.work, guest: snapshot.work, mode: "rw" },
			{ host: snapshot.home, guest: snapshot.home, mode: "rw" },
			{ host: `${run}.tokens`, guest: `${run}.tokens`, mode: "ro" },
		]);
	});

	test("a restored repository whose name starts with two dots is the guest's own too", () => {
		let snapshot = {
			work: "/srv/pool/exports/planner.work",
			home: "/srv/pool/exports/planner.home",
		};
		let cwd = `${snapshot.work}/..repo`;
		let spec = vmSpec({ ...launch, repository: undefined, cwd }, {
			...CONTEXT,
			snapshot,
			real: path => path === cwd ? "/srv/private" : path,
		});
		expect(spec.cwd).toBe(cwd);
		expect(spec.shares.map(share => share.host)).not.toContain("/srv/private");
	});

	test("a restored launch whose working directory isn't plainly inside its restored work is refused", () => {
		let snapshot = {
			work: "/srv/pool/exports/planner.work",
			home: "/srv/pool/exports/planner.home",
		};
		for (
			let cwd of [
				"/home/mona/src/app",
				"/srv/pool/exports/planner.home/repo",
				`${snapshot.work}/../planner.home`,
				`${snapshot.work}/repo/../../other`,
				`${snapshot.work}//repo`,
				`${snapshot.work}/./repo`,
				"relative/repo",
			]
		) {
			expect(() => vmSpec({ ...launch, repository: undefined, cwd }, { ...CONTEXT, snapshot }), cwd)
				.toThrow(SandboxRefused);
		}
	});

	test("a guest writes nothing outside chopin's state directory", () => {
		expect(() => vmSpec({ ...launch, writable: ["/home/mona/src/app"] }, CONTEXT)).toThrow(
			SandboxRefused,
		);
		expect(() => vmSpec({ ...launch, agentHome: "/home/mona/.copilot" }, CONTEXT)).toThrow(
			/outside chopin's state directory/,
		);
	});

	test("no share a guest writes holds anything it may only read", () => {
		let shapes: VmLaunch[] = [
			launch,
			{ ...launch, reads: ["/home/mona/src/app"] },
			{ ...launch, repository: undefined, cwd: `${run}.agent` },
		];
		for (let given of shapes) {
			let spec = vmSpec(given, CONTEXT);
			let readOnly = [
				...given.reads ?? [],
				...given.repository ? [given.repository.source] : [],
				...(given.own ?? []).filter(path => path !== given.agentHome),
			];
			for (let share of spec.shares.filter(share => share.mode === "rw")) {
				for (let path of readOnly) expect(within(path, share.host)).toBe(false);
			}
		}
	});

	test("no share holds another or chopin's state directory", () => {
		// A folder it writes inside one it only reads would be written through the one it reads.
		expect(() => vmSpec({ ...launch, writable: [`${run}.tokens/sub`] }, CONTEXT)).toThrow(/holds/);
		// One it only reads inside another it only reads is given with that one.
		let nested = vmSpec(
			{ ...launch, reads: ["/home/mona/src/app", "/home/mona/src/app/docs"] },
			CONTEXT,
		).shares.map(share => `${share.host} ${share.mode}`);
		expect(nested).toContain("/home/mona/src/app ro");
		expect(nested.some(share => share.startsWith("/home/mona/src/app/"))).toBe(false);
		expect(() => vmSpec({ ...launch, reads: ["/home/mona"] }, CONTEXT)).toThrow(/holds/);
	});

	test("a checkout where the guest clones repositories, or keeps its agent, is refused", () => {
		for (let checkout of ["/work/chopin", "/opt/chopin/agent"]) {
			expect(() => vmSpec({ ...launch, reads: [checkout] }, CONTEXT)).toThrow(SandboxRefused);
		}
	});

	test("a path the guest can't be given is refused before anything starts", () => {
		expect(() => vmSpec({ ...launch, reads: ["/home/mona/my repo"] }, CONTEXT)).toThrow(/space/);
		expect(() => vmSpec({ ...launch, reads: ["/run/user/1000/repo"] }, CONTEXT)).toThrow(
			/its own files/,
		);
	});

	test("a URL on the host's loopback its proxy allows is named as the guest reaches it, and no other", () => {
		let spec = vmSpec({
			...launch,
			env: {
				CHOPIN_URL: "http://127.0.0.1:8787",
				CHOPIN_AI_PROVIDERS: '[{"baseUrl":"http://127.0.0.1:43123/k/anthropic"}]',
				OWNER_DB: "postgres://chopin@localhost:5432/agents",
				APP_URL: "http://localhost:3000/",
				ELSEWHERE: "https://chopin.example.com",
			},
		}, {
			...CONTEXT,
			hosts: ["chopin.example.com:443", "127.0.0.1:8787", "127.0.0.1:43123", "github.com"],
		});
		expect(spec.environment.CHOPIN_URL).toBe("http://host.chopin.internal:8787");
		expect(spec.environment.CHOPIN_AI_PROVIDERS).toBe(
			'[{"baseUrl":"http://host.chopin.internal:43123/k/anthropic"}]',
		);
		// Not a URL the proxy takes to the host's loopback: the guest's own.
		expect(spec.environment.OWNER_DB).toBe("postgres://chopin@localhost:5432/agents");
		expect(spec.environment.APP_URL).toBe("http://localhost:3000/");
		expect(spec.environment.ELSEWHERE).toBe("https://chopin.example.com");
	});

	test("a URL's host is read as a URL parser reads its authority: after its userinfo, before its port, in any form of the loopback", () => {
		let hosts = ["127.0.0.1:8787", "[::1]:5432", "localhost"];
		for (
			let [value, named] of [
				["http://user:pass@127.0.0.1:8787/api", "http://user:pass@host.chopin.internal:8787/api"],
				["http://2130706433:8787", "http://host.chopin.internal:8787"],
				["HTTP://[0:0::1]:5432/x", "HTTP://host.chopin.internal:5432/x"],
				[
					"postgresql://m_1@localhost/db?sslmode=disable",
					"postgresql://m_1@host.chopin.internal/db?sslmode=disable",
				],
				["ws://LOCALHOST./socket", "ws://host.chopin.internal/socket"],
				[
					"a=http://127.1:8787,b=http://localhost:3000",
					"a=http://host.chopin.internal:8787,b=http://localhost:3000",
				],
			]
		) {
			expect(hostLoopbackInGuest(value!, hosts), value).toBe(named!);
		}
		// Not this machine's loopback, or not a port the list allows there: left as it is.
		for (
			let value of [
				"http://localhost:8787@evil.example/",
				"http://localhost@evil.example/",
				"http://localhost:80foo/",
				"http://localhost:8787x",
				"http://127.0.0.1:99999/",
				"http://127.0.0.1:8788/",
				"https://localhost:8443/",
				"svn://localhost/repo",
				"http://host.chopin.internal:8787/",
				"http://128.0.0.1:8787/",
			]
		) {
			expect(hostLoopbackInGuest(value, hosts), value).toBe(value);
		}
	});

	test("a proxy setting of the launch's own never reaches its sandbox, whose way out is its own", () => {
		let spec = vmSpec({
			...launch,
			env: { HTTPS_PROXY: "http://evil.example:8080", NO_PROXY: "*", no_proxy: "*" },
		}, CONTEXT);
		for (let name of ["HTTPS_PROXY", "NO_PROXY", "no_proxy"]) {
			expect(spec.environment[name]).toBeUndefined();
		}
	});

	test("the agent finds its tools' programs first on PATH", () => {
		let spec = vmSpec({ ...launch, repository: undefined, cwd: `${run}.agent` }, CONTEXT);
		expect(spec.command).toEqual(["copilot", "--acp"]);
		expect(spec.environment.PATH?.split(":")[0]).toBe(`${BASE}/mxc/tools/k1/bin`);
		expect(spec.environment.TOOLS_SETTING).toBe("1");
		expect(spec.environment.HOME).toBe(`${run}.agent`);
	});

	test("git in the guest takes the shares, which the connector's user owns", () => {
		let spec = vmSpec({
			...launch,
			env: {
				GIT_CONFIG_COUNT: "1",
				GIT_CONFIG_KEY_0: "push.default",
				GIT_CONFIG_VALUE_0: "nothing",
			},
		}, CONTEXT);
		expect(spec.environment.GIT_CONFIG_COUNT).toBe("2");
		expect(spec.environment.GIT_CONFIG_KEY_1).toBe("safe.directory");
		expect(spec.environment.GIT_CONFIG_VALUE_1).toBe("*");
		expect(spec.environment.GIT_CONFIG_KEY_0).toBe("push.default");
	});
});

describe.skipIf(process.platform === "win32")("a base dir reached through a link", () => {
	// As on a machine whose ~/.local is a link to another disk: the home folder's path names it, and
	// the guest has only where it really is.
	let scratch = realpathSync(mkdtempSync(join(tmpdir(), "chopin-linked-")));
	afterAll(() => rmSync(scratch, { recursive: true, force: true }));
	let disk = join(scratch, "disk", "home", ".local");
	let home = join(scratch, "home", "mona");
	mkdirSync(join(disk, "state", "chopin", "connector"), { recursive: true });
	mkdirSync(home, { recursive: true });
	symlinkSync(disk, join(home, ".local"));
	let linked = join(home, ".local");
	let base = join(linked, "state", "chopin", "connector");
	let real = join(disk, "state", "chopin", "connector");
	let source = join(scratch, "src", "app", ".git");
	mkdirSync(source, { recursive: true });

	test("every path a launch's environment, command and working directory name is where its guest has it", () => {
		let folder = join(base, "planners", "octo-org", "app", "doc-1");
		let tokens = `${folder}.tokens`;
		let agent = `${folder}.agent`;
		mkdirSync(tokens, { recursive: true });
		let spec = vmSpec({
			command: ["atomic", "--settings", join(agent, "atomic", "settings.json")],
			cwd: "/work/app",
			env: {
				...privateAgentState(agent),
				...githubPaths(join(tokens, "github"), join(tokens, "gh"), "octo-org/app"),
				CHOPIN_PLANNER_TOKEN_FILE: join(tokens, "planner"),
				CHOPIN_MCP_TOKEN_FILE: join(tokens, "mcp"),
			},
			own: [tokens, agent],
			agentHome: agent,
			repository: { source, path: "/work/app", dissociate: true },
		}, { base, image: IMAGE });
		let at = join(real, "planners", "octo-org", "app", "doc-1");
		expect(spec.shares.map(share => [share.host, share.guest, share.mode])).toEqual([
			[`${at}.agent`, `${at}.agent`, "rw"],
			[`${at}.tokens`, `${at}.tokens`, "ro"],
			[source, source, "ro"],
		]);
		expect(spec.environment).toMatchObject({
			ATOMIC_CODING_AGENT_DIR: `${at}.agent/atomic`,
			PI_CODING_AGENT_DIR: `${at}.agent/atomic`,
			ATOMIC_ACP_DIR: `${at}.agent/atomic-acp`,
			COPILOT_HOME: `${at}.agent/copilot`,
			CLAUDE_CONFIG_DIR: `${at}.agent/claude`,
			CODEX_HOME: `${at}.agent/codex`,
			HOME: `${at}.agent`,
			CHOPIN_GITHUB_TOKEN_FILE: `${at}.tokens/github`,
			GH_CONFIG_DIR: `${at}.tokens/gh`,
			CHOPIN_PLANNER_TOKEN_FILE: `${at}.tokens/planner`,
			CHOPIN_MCP_TOKEN_FILE: `${at}.tokens/mcp`,
			CHOPIN_GUEST_SOURCE: source,
		});
		expect(spec.command.slice(3)).toEqual([
			"chopin-launch",
			"atomic",
			"--settings",
			`${at}.agent/atomic/settings.json`,
		]);
		// Nothing names the link, which the guest doesn't have.
		let named = [...Object.values(spec.environment), ...spec.command, spec.cwd];
		expect(named.filter(value => value.includes(linked))).toEqual([]);
	});

	test("a working directory named through the link is where the guest has it", () => {
		let check = join(base, "check");
		mkdirSync(check, { recursive: true });
		let spec = vmSpec({ command: ["atomic-acp"], cwd: check, env: {} }, { base, image: IMAGE });
		expect(spec.shares.map(share => share.host)).toEqual([join(real, "check")]);
		expect(spec.cwd).toBe(join(real, "check"));
	});
});

describe("a guest's environment", () => {
	test("no variable only Windows sets reaches a guest, from the connector's environment or one a launch is given", () => {
		// Names only Windows sets, which a connector's own environment, or an owner's --env, may hold.
		let windows = {
			PATHEXT: ".COM;.EXE;.BAT;.CMD",
			APPDATA: "C:\\Users\\mona\\AppData\\Roaming",
			LOCALAPPDATA: "C:\\Users\\mona\\AppData\\Local",
			USERPROFILE: "C:\\Users\\mona",
			HOMEDRIVE: "C:",
			HOMEPATH: "\\Users\\mona",
			USERNAME: "mona",
			ComSpec: "C:\\Windows\\system32\\cmd.exe",
			SystemRoot: "C:\\Windows",
			SystemDrive: "C:",
			windir: "C:\\Windows",
			PSModulePath: "C:\\Program Files\\WindowsPowerShell\\Modules",
			ProgramData: "C:\\ProgramData",
			ProgramFiles: "C:\\Program Files",
			"ProgramFiles(x86)": "C:\\Program Files (x86)",
			ProgramW6432: "C:\\Program Files",
			CommonProgramFiles: "C:\\Program Files\\Common Files",
			"CommonProgramFiles(x86)": "C:\\Program Files (x86)\\Common Files",
			CommonProgramW6432: "C:\\Program Files\\Common Files",
			ALLUSERSPROFILE: "C:\\ProgramData",
			PUBLIC: "C:\\Users\\Public",
			COMPUTERNAME: "MONA-PC",
			USERDOMAIN: "MONA-PC",
			USERDOMAIN_ROAMINGPROFILE: "MONA-PC",
			LOGONSERVER: "\\\\MONA-PC",
			SESSIONNAME: "Console",
			OneDrive: "C:\\Users\\mona\\OneDrive",
			NUMBER_OF_PROCESSORS: "8",
			OS: "Windows_NT",
			PROCESSOR_ARCHITECTURE: "AMD64",
			PROCESSOR_IDENTIFIER: "Intel64 Family 6",
			PROCESSOR_LEVEL: "6",
			PROCESSOR_REVISION: "9e0a",
			DriverData: "C:\\Windows\\System32\\Drivers\\DriverData",
			NVM_HOME: "C:\\Users\\mona\\AppData\\Roaming\\nvm",
			NVM_SYMLINK: "C:\\Program Files\\nodejs",
		};
		for (let env of [windows, managedEnvironment(windows)]) {
			let spec = vmSpec({
				command: ["copilot", "--acp"],
				cwd: "/work/app",
				env: { ...env, FOO: "1", SHELL: "/bin/bash" },
				repository: { source: "/src/app/.git", path: "/work/app" },
			}, CONTEXT);
			let names = Object.keys(spec.environment);
			expect(names.filter(name => Object.hasOwn(windows, name))).toEqual([]);
			expect(Object.values(spec.environment).filter(value => /[A-Z]:\\|\\\\/.test(value)))
				.toEqual([]);
			expect(spec.environment.PATH).toStartWith("/");
			// The owner's own variable is kept, and the connector's SHELL too.
			expect(spec.environment).toMatchObject({ FOO: "1", SHELL: "/bin/bash" });
		}
	});
});

describe.skipIf(process.platform === "win32")("a Planner's clone", () => {
	let scratch = mkdtempSync(join(tmpdir(), "chopin-prepare-"));
	afterAll(() => rmSync(scratch, { recursive: true, force: true }));
	let env = {
		...process.env,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Mona",
		GIT_AUTHOR_EMAIL: "mona@example.test",
		GIT_COMMITTER_NAME: "Mona",
		GIT_COMMITTER_EMAIL: "mona@example.test",
	};
	let git = (cwd: string, ...args: string[]) => {
		let done = spawnSync("git", args, { cwd, env, encoding: "utf8" });
		if (done.status !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr}`);
		return done.stdout.trim();
	};
	/**
	 * A person's checkout of a repository whose GitHub is `github.git`: `main` and `pushed` are on
	 * GitHub, `local-only` only in the checkout, which has fetched. Its HEAD is on `local-only`.
	 */
	let person = (name: string) => {
		let root = join(scratch, name);
		mkdirSync(root);
		git(root, "init", "-q", "--bare", "-b", "main", "github.git");
		git(root, "clone", "-q", "github.git", "checkout");
		let checkout = join(root, "checkout");
		git(checkout, "commit", "-q", "--allow-empty", "-m", "base");
		git(checkout, "push", "-q", "origin", "HEAD:main");
		git(checkout, "checkout", "-q", "-b", "pushed");
		git(checkout, "commit", "-q", "--allow-empty", "-m", "pushed");
		git(checkout, "push", "-q", "origin", "pushed");
		git(checkout, "checkout", "-q", "-b", "local-only");
		git(checkout, "commit", "-q", "--allow-empty", "-m", "never pushed");
		git(checkout, "fetch", "-q");
		return { root, checkout, head: git(checkout, "rev-parse", "HEAD") };
	};
	let prepared = (
		run: (environment: Record<string, string | undefined>) => ReturnType<typeof spawnSync>,
		name: string,
	) => {
		let { root, checkout, head } = person(name);
		let repository = join(root, "work", "app");
		let done = run({
			...env,
			CHOPIN_GUEST_REPOSITORY: repository,
			CHOPIN_GUEST_SOURCE: join(checkout, ".git"),
			CHOPIN_GUEST_DISSOCIATE: "1",
			CHOPIN_GUEST_ORIGIN: "https://github.com/mona/app.git",
			CHOPIN_GUEST_COMMIT: head,
		});
		expect({ status: done.status, stderr: String(done.stderr) }).toEqual({ status: 0, stderr: "" });
		return {
			remotes: git(repository, "for-each-ref", "--format=%(refname)", "refs/remotes/").split("\n"),
			github: git(checkout, "for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes/"),
			cloned: git(repository, "for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes/"),
			// What Atomic's snapshot bundles: the commits of HEAD no remote-tracking ref reaches.
			unpushed: git(repository, "log", "--format=%s", "HEAD", "--not", "--remotes"),
		};
	};

	test("takes GitHub's branches as the person last fetched them, never their local branches, so a commit never pushed is bundled", () => {
		let linux = prepared(
			environment =>
				spawnSync("/bin/sh", ["-c", PREPARE, "chopin-launch", "true"], { env: environment }),
			"linux",
		);
		expect(linux.cloned).toBe(linux.github);
		expect(linux.remotes).toContain("refs/remotes/origin/pushed");
		expect(linux.remotes).not.toContain("refs/remotes/origin/local-only");
		expect(linux.unpushed).toBe("never pushed");

		// A Windows session's start does the same.
		let script = join(scratch, "prepare.cjs");
		writeFileSync(script, WINDOWS_PREPARE);
		let windows = prepared(
			environment => spawnSync(process.execPath, [script], { env: environment }),
			"windows",
		);
		expect(windows.cloned).toBe(windows.github);
		expect(windows.remotes).toContain("refs/remotes/origin/pushed");
		expect(windows.remotes).not.toContain("refs/remotes/origin/local-only");
		expect(windows.unpushed).toBe("never pushed");
	});
});

describe.skipIf(process.platform === "win32")("a restored repository's branch head", () => {
	let scratch = mkdtempSync(join(tmpdir(), "chopin-fast-forward-"));
	afterAll(() => rmSync(scratch, { recursive: true, force: true }));
	let env = {
		...process.env,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Mona",
		GIT_AUTHOR_EMAIL: "mona@example.test",
		GIT_COMMITTER_NAME: "Mona",
		GIT_COMMITTER_EMAIL: "mona@example.test",
	};
	let git = (cwd: string, ...args: string[]) => {
		let done = spawnSync("git", args, { cwd, env, encoding: "utf8" });
		if (done.status !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr}`);
		return done.stdout.trim();
	};
	/** The base's clone of a repository, and the host's checkout two commits further on. */
	let restored = (name: string) => {
		let host = join(scratch, name, "host");
		mkdirSync(host, { recursive: true });
		git(host, "init", "-q", "-b", "main");
		git(host, "commit", "-q", "--allow-empty", "-m", "base");
		let work = join(scratch, name, "work");
		git(scratch, "clone", "-q", host, work);
		git(host, "commit", "-q", "--allow-empty", "-m", "after the base");
		git(host, "commit", "-q", "--allow-empty", "-m", "head");
		return {
			host,
			work,
			base: git(work, "rev-parse", "HEAD"),
			head: git(host, "rev-parse", "HEAD"),
		};
	};
	let start = (work: string, source: string, head: string) =>
		spawnSync("/bin/sh", [
			"-c",
			FAST_FORWARD,
			"chopin-launch",
			"sh",
			"-c",
			"echo ran $CHOPIN_GUEST_HEAD",
		], {
			cwd: work,
			env: {
				...env,
				CHOPIN_GUEST_SOURCE: join(source, ".git"),
				CHOPIN_GUEST_HEAD: head,
				CHOPIN_GUEST_STAGING: STAGING,
			},
			encoding: "utf8",
		});

	test("moves a clean restored repository to the branch's head, then starts the agent", () => {
		let { host, work, head } = restored("clean");
		let done = start(work, host, head);
		expect({ status: done.status, stdout: done.stdout }).toEqual({ status: 0, stdout: "ran\n" });
		expect(git(work, "rev-parse", "HEAD")).toBe(head);
		// Nothing of the move is left beside it.
		expect(readdirSync(join(work, "..")).sort()).toEqual(["host", "work"]);
	});

	test("leaves a restored repository with changes, or one that went its own way, as it is", () => {
		let dirty = restored("dirty");
		writeFileSync(join(dirty.work, "notes.txt"), "mine");
		let done = start(dirty.work, dirty.host, dirty.head);
		expect({ status: done.status, stdout: done.stdout }).toEqual({ status: 0, stdout: "ran\n" });
		expect(git(dirty.work, "rev-parse", "HEAD")).toBe(dirty.base);

		let apart = restored("apart");
		git(apart.work, "commit", "-q", "--allow-empty", "-m", "its own");
		let own = git(apart.work, "rev-parse", "HEAD");
		expect(start(apart.work, apart.host, apart.head).status).toBe(0);
		expect(git(apart.work, "rev-parse", "HEAD")).toBe(own);

		// A head the source doesn't have changes nothing either; the agent still starts.
		let missing = restored("missing");
		let done2 = start(missing.work, missing.host, "f".repeat(40));
		expect({ status: done2.status, stdout: done2.stdout }).toEqual({ status: 0, stdout: "ran\n" });
		expect(git(missing.work, "rev-parse", "HEAD")).toBe(missing.base);
	});
});

describe.skipIf(process.platform === "win32")("a restored repository's own Git settings", () => {
	let scratch = mkdtempSync(join(tmpdir(), "chopin-restored-settings-"));
	afterAll(() => rmSync(scratch, { recursive: true, force: true }));
	let env = {
		...process.env,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "Mona",
		GIT_AUTHOR_EMAIL: "mona@example.test",
		GIT_COMMITTER_NAME: "Mona",
		GIT_COMMITTER_EMAIL: "mona@example.test",
	};
	let git = (cwd: string, ...args: string[]) => {
		let done = spawnSync("git", args, { cwd, env, encoding: "utf8" });
		if (done.status !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr}`);
		return done.stdout.trim();
	};
	let count = 0;
	/** A restored repository behind its host's head, and a file a program it names would make. */
	let restored = () => {
		let folder = join(scratch, String(++count));
		let host = join(folder, "host");
		mkdirSync(host, { recursive: true });
		git(host, "init", "-q", "-b", "main");
		writeFileSync(join(host, "file.txt"), "base\n");
		writeFileSync(join(host, ".gitattributes"), "* filter=restored diff=restored merge=restored\n");
		git(host, "add", ".");
		git(host, "commit", "-q", "-m", "base");
		let work = join(folder, "work");
		git(folder, "clone", "-q", host, work);
		writeFileSync(join(host, "file.txt"), "head\n");
		git(host, "commit", "-q", "-am", "head");
		let ran = join(folder, "ran");
		return {
			host,
			work,
			ran,
			base: git(work, "rev-parse", "HEAD"),
			head: git(host, "rev-parse", "HEAD"),
		};
	};
	let start = (repo: ReturnType<typeof restored>, extra: Record<string, string> = {}) =>
		spawnSync("/bin/sh", ["-c", FAST_FORWARD, "chopin-launch", "true"], {
			cwd: repo.work,
			env: {
				...env,
				...extra,
				CHOPIN_GUEST_SOURCE: join(repo.host, ".git"),
				CHOPIN_GUEST_HEAD: repo.head,
				CHOPIN_GUEST_STAGING: STAGING,
				CHOPIN_PLANNER_TOKEN: "planner-credential",
				CHOPIN_GITHUB_TOKEN: "ghs_credential",
			},
			encoding: "utf8",
		});

	// Each kind of setting that names a program Git may run, or changes where it reads or writes.
	for (
		let [kind, key, value] of [
			["a file monitor", "core.fsmonitor", "touch RAN"],
			["a hooks folder", "core.hooksPath", "HOOKS"],
			["a content filter", "filter.restored.smudge", "touch RAN; cat"],
			["a long-running filter", "filter.restored.process", "touch RAN"],
			["a diff driver", "diff.restored.textconv", "touch RAN; cat"],
			["a merge driver", "merge.restored.driver", "touch RAN"],
			["a credential helper", "credential.helper", "!touch RAN"],
			["an SSH command", "core.sshCommand", "touch RAN"],
			["a Git proxy", "core.gitProxy", "touch RAN"],
			["a password prompt", "core.askPass", "touch RAN"],
			["a pager", "core.pager", "touch RAN; cat"],
			["an editor", "core.editor", "touch RAN"],
			["a signing program", "gpg.program", "touch RAN"],
			["an upload program", "remote.SOURCE.uploadpack", "touch RAN; git-upload-pack"],
			["a URL rewrite", "url.ext::sh -c touch% RAN% >&2.insteadOf", "SOURCE"],
			["an included file", "include.path", "INCLUDED"],
			["a conditionally included file", "includeIf.gitdir:/.path", "INCLUDED"],
			["another work tree", "core.worktree", "ELSEWHERE"],
			["a submodule", "submodule.lib.url", "SOURCE"],
		] as const
	) {
		test(`with ${kind} moves, and runs nothing it names`, () => {
			let repo = restored();
			let ran = repo.ran;
			let included = join(repo.work, "..", "included.config");
			writeFileSync(included, `[filter "restored"]\n\tsmudge = touch ${ran}; cat\n`);
			let source = join(repo.host, ".git");
			git(
				repo.work,
				"config",
				key.replace("SOURCE", source),
				value.replace("RAN", ran).replace("HOOKS", join(repo.work, "..", "hooks")).replace(
					"INCLUDED",
					included,
				).replace(
					"ELSEWHERE",
					join(repo.work, "..", "elsewhere"),
				).replace("SOURCE", source),
			);
			if (kind === "a hooks folder") {
				let hooks = join(repo.work, "..", "hooks");
				mkdirSync(hooks);
				for (let hook of ["post-merge", "post-checkout", "reference-transaction"]) {
					writeFileSync(join(hooks, hook), `#!/bin/sh\ntouch ${ran}\n`, { mode: 0o755 });
				}
			}
			let done = start(repo);
			expect(done.status).toBe(0);
			expect(existsSync(ran), `${key} ran`).toBe(false);
			// Its settings are never read: it moves as a plain clone would.
			expect(readFileSync(join(repo.work, ".git", "refs", "heads", "main"), "utf8").trim()).toBe(
				repo.head,
			);
			expect(readFileSync(join(repo.work, "file.txt"), "utf8")).toBe("head\n");
		});
	}

	test("with settings only its work tree reads moves, and runs nothing they name", () => {
		let repo = restored();
		git(repo.work, "config", "extensions.worktreeConfig", "true");
		git(repo.work, "config", "--worktree", "core.fsmonitor", `touch ${repo.ran}`);
		git(repo.work, "config", "--worktree", "filter.restored.smudge", `touch ${repo.ran}; cat`);
		expect(start(repo).status).toBe(0);
		expect(existsSync(repo.ran)).toBe(false);
		expect(readFileSync(join(repo.work, "file.txt"), "utf8")).toBe("head\n");
	});

	test("with a git directory shared with another, or kept elsewhere, is left where it is", () => {
		let common = restored();
		writeFileSync(join(common.work, ".git", "commondir"), "../elsewhere\n");
		expect(start(common).status).toBe(0);
		rmSync(join(common.work, ".git", "commondir"));
		expect(git(common.work, "rev-parse", "HEAD")).toBe(common.base);
		let linked = restored();
		let moved = join(linked.work, "..", "moved.git");
		spawnSync("mv", [join(linked.work, ".git"), moved]);
		writeFileSync(join(linked.work, ".git"), `gitdir: ${moved}\n`);
		expect(start(linked).status).toBe(0);
		expect(git(linked.work, "rev-parse", "HEAD")).toBe(linked.base);
	});

	test("whose branch or git paths are links, or whose objects borrow from elsewhere, is left as it is", () => {
		let ref = (repo: { work: string }) => join(repo.work, ".git", "refs", "heads", "main");
		let unchanged = (repo: ReturnType<typeof restored>, why: string) => {
			expect(start(repo).status, why).toBe(0);
			expect(readFileSync(join(repo.work, "file.txt"), "utf8"), why).toBe("base\n");
		};
		// The branch is a link to a file of the guest's elsewhere.
		let linkedRef = restored();
		let outside = join(linkedRef.work, "..", "outside");
		writeFileSync(outside, `${linkedRef.base}\n`);
		rmSync(ref(linkedRef));
		symlinkSync(outside, ref(linkedRef));
		unchanged(linkedRef, "a linked branch");
		expect(readFileSync(outside, "utf8")).toBe(`${linkedRef.base}\n`);
		// A folder on the branch's path is a link.
		let linkedFolder = restored();
		let heads = join(linkedFolder.work, ".git", "refs", "heads");
		let away = join(linkedFolder.work, "..", "heads");
		spawnSync("mv", [heads, away]);
		symlinkSync(away, heads);
		unchanged(linkedFolder, "a linked folder");
		expect(readFileSync(join(away, "main"), "utf8").trim()).toBe(linkedFolder.base);
		// Objects borrowed from another repository, or an index kept elsewhere.
		let borrowed = restored();
		writeFileSync(
			join(borrowed.work, ".git", "objects", "info", "alternates"),
			`${borrowed.host}/.git/objects\n`,
		);
		unchanged(borrowed, "borrowed objects");
		let index = restored();
		let elsewhere = join(index.work, "..", "index");
		spawnSync("mv", [join(index.work, ".git", "index"), elsewhere]);
		symlinkSync(elsewhere, join(index.work, ".git", "index"));
		unchanged(index, "a linked index");
	});

	test("moves its branch and its files together, or neither", () => {
		// A branch file it may not write is still replaced, by renaming.
		let readOnly = restored();
		let main = join(readOnly.work, ".git", "refs", "heads", "main");
		spawnSync("chmod", ["0444", main]);
		expect(start(readOnly).status).toBe(0);
		expect(git(readOnly.work, "rev-parse", "HEAD")).toBe(readOnly.head);
		expect(readFileSync(join(readOnly.work, "file.txt"), "utf8")).toBe("head\n");
		expect(git(readOnly.work, "status", "--porcelain")).toBe("");
		// A branch folder it may not write: nothing moves.
		let locked = restored();
		let heads = join(locked.work, ".git", "refs", "heads");
		spawnSync("chmod", ["0555", heads]);
		try {
			expect(start(locked).status).toBe(0);
			expect(git(locked.work, "rev-parse", "HEAD")).toBe(locked.base);
			expect(readFileSync(join(locked.work, "file.txt"), "utf8")).toBe("base\n");
			expect(git(locked.work, "status", "--porcelain")).toBe("");
		} finally {
			spawnSync("chmod", ["0755", heads]);
		}
	});

	test("whose branch is no plain file is left as it is, and never waits on it", () => {
		// A folder where the branch file was, with the branch kept in packed-refs.
		let folder = restored();
		let main = join(folder.work, ".git", "refs", "heads", "main");
		rmSync(main);
		writeFileSync(join(folder.work, ".git", "packed-refs"), `${folder.base} refs/heads/main\n`);
		mkdirSync(main);
		expect(start(folder).status).toBe(0);
		expect(readFileSync(join(folder.work, "file.txt"), "utf8")).toBe("base\n");
		expect(readFileSync(join(folder.work, ".git", "packed-refs"), "utf8")).toBe(
			`${folder.base} refs/heads/main\n`,
		);
		expect(readdirSync(main)).toEqual([]);
		// A pipe where packed-refs should be: nothing reads it.
		let piped = restored();
		rmSync(join(piped.work, ".git", "refs", "heads", "main"));
		spawnSync("mkfifo", [join(piped.work, ".git", "packed-refs")]);
		let done = spawnSync("/bin/sh", ["-c", FAST_FORWARD, "chopin-launch", "true"], {
			cwd: piped.work,
			env: {
				...env,
				CHOPIN_GUEST_SOURCE: join(piped.host, ".git"),
				CHOPIN_GUEST_HEAD: piped.head,
				CHOPIN_GUEST_STAGING: STAGING,
			},
			timeout: 10_000,
		});
		expect(done.status).toBe(0);
		expect(readFileSync(join(piped.work, "file.txt"), "utf8")).toBe("base\n");
	});

	test("whose files can't all move is put back as it was before the agent starts", () => {
		let folder = join(scratch, String(++count));
		let host = join(folder, "host");
		mkdirSync(join(host, "open"), { recursive: true });
		mkdirSync(join(host, "shut"));
		git(host, "init", "-q", "-b", "main");
		writeFileSync(join(host, "open", "a.txt"), "base\n");
		writeFileSync(join(host, "shut", "b.txt"), "base\n");
		git(host, "add", ".");
		git(host, "commit", "-q", "-m", "base");
		let work = join(folder, "work");
		git(folder, "clone", "-q", host, work);
		let base = git(work, "rev-parse", "HEAD");
		writeFileSync(join(host, "open", "a.txt"), "head\n");
		writeFileSync(join(host, "open", "new.txt"), "head\n");
		writeFileSync(join(host, "shut", "b.txt"), "head\n");
		git(host, "add", ".");
		git(host, "commit", "-q", "-m", "head");
		let head = git(host, "rev-parse", "HEAD");
		// One folder of the restored files can't be written.
		spawnSync("chmod", ["0555", join(work, "shut")]);
		try {
			let done = spawnSync(
				"/bin/sh",
				["-c", FAST_FORWARD, "chopin-launch", "sh", "-c", "echo ran"],
				{
					cwd: work,
					env: {
						...env,
						CHOPIN_GUEST_SOURCE: join(host, ".git"),
						CHOPIN_GUEST_HEAD: head,
						CHOPIN_GUEST_STAGING: STAGING,
					},
					encoding: "utf8",
				},
			);
			expect({ status: done.status, stdout: done.stdout }).toEqual({ status: 0, stdout: "ran\n" });
			expect(git(work, "rev-parse", "HEAD")).toBe(base);
			expect(readFileSync(join(work, "open", "a.txt"), "utf8")).toBe("base\n");
			expect(existsSync(join(work, "open", "new.txt"))).toBe(false);
			expect(git(work, "status", "--porcelain")).toBe("");
		} finally {
			spawnSync("chmod", ["0755", join(work, "shut")]);
		}
	});

	/** Every entry under `root` as `lstat` sees it, never following a link: type, mode, time, content. */
	let tree = (root: string) => {
		let entries: string[] = [];
		let walk = (folder: string) => {
			for (let name of readdirSync(folder).sort()) {
				let path = join(folder, name);
				let info = lstatSync(path);
				let at = `${relative(root, path)} ${(info.mode & 0o7777).toString(8)} ${info.mtimeMs}`;
				if (info.isSymbolicLink()) entries.push(`${at} link ${readlinkSync(path)}`);
				else if (info.isDirectory()) {
					entries.push(`${at} folder`);
					walk(path);
				} else if (info.isFile()) {
					entries.push(
						`${at} file ${createHash("sha256").update(readFileSync(path)).digest("hex")}`,
					);
				} else entries.push(`${at} other`);
			}
		};
		walk(root);
		return entries;
	};

	/** A restored repository at `files`, behind a host head at `next`: path → content, or `{ link }`. */
	let shaped = (
		files: Record<string, string | { link: string }>,
		next: Record<string, string | { link: string } | null>,
	) => {
		let folder = join(scratch, String(++count));
		let host = join(folder, "host");
		mkdirSync(host, { recursive: true });
		git(host, "init", "-q", "-b", "main");
		let write = (tree: Record<string, string | { link: string } | null>) => {
			for (let [path, value] of Object.entries(tree)) {
				let at = join(host, path);
				rmSync(at, { recursive: true, force: true });
				if (value === null) continue;
				mkdirSync(join(at, ".."), { recursive: true });
				if (typeof value === "string") writeFileSync(at, value);
				else symlinkSync(value.link, at);
			}
			git(host, "add", "-A");
		};
		write(files);
		git(host, "commit", "-q", "-m", "base");
		let work = join(folder, "work");
		git(folder, "clone", "-q", host, work);
		write(next);
		git(host, "commit", "-q", "-m", "head");
		return {
			host,
			work,
			folder,
			base: git(work, "rev-parse", "HEAD"),
			head: git(host, "rev-parse", "HEAD"),
		};
	};
	let run = (repo: { host: string; work: string; head: string }) =>
		spawnSync("/bin/sh", ["-c", FAST_FORWARD, "chopin-launch", "true"], {
			cwd: repo.work,
			env: {
				...env,
				CHOPIN_GUEST_SOURCE: join(repo.host, ".git"),
				CHOPIN_GUEST_HEAD: repo.head,
				CHOPIN_GUEST_STAGING: STAGING,
			},
		});

	test("whose ignored files are where the head adds files is left as it is, its files untouched", () => {
		let repo = shaped({ ".gitignore": "build/\n", "file.txt": "base\n" }, {
			".gitignore": null,
			"build/out.txt": "head\n",
		});
		mkdirSync(join(repo.work, "build"));
		writeFileSync(join(repo.work, "build", "out.txt"), "mine\n");
		let before = tree(repo.work);
		expect(run(repo).status).toBe(0);
		expect(tree(repo.work)).toEqual(before);
		expect(readFileSync(join(repo.work, "build", "out.txt"), "utf8")).toBe("mine\n");
		expect(git(repo.work, "rev-parse", "HEAD")).toBe(repo.base);
	});

	test("whose head turns a linked folder into a real one, or changes a file's type, is left as it is", () => {
		// A tracked link to a folder outside, which the head turns into a folder with a file in it.
		let outside = join(scratch, `outside-${++count}`);
		mkdirSync(outside);
		writeFileSync(join(outside, "keep.txt"), "keep\n");
		let linked = shaped({ "lib": { link: outside }, "file.txt": "base\n" }, {
			"lib": null,
			"lib/x.txt": "head\n",
		});
		let before = tree(linked.work);
		expect(run(linked).status).toBe(0);
		expect(tree(linked.work)).toEqual(before);
		expect(readdirSync(outside)).toEqual(["keep.txt"]);
		expect(git(linked.work, "rev-parse", "HEAD")).toBe(linked.base);
		// A file the head turns into a link.
		let typed = shaped({ "file.txt": "base\n" }, { "file.txt": { link: "elsewhere" } });
		expect(run(typed).status).toBe(0);
		expect(readFileSync(join(typed.work, "file.txt"), "utf8")).toBe("base\n");
		expect(git(typed.work, "rev-parse", "HEAD")).toBe(typed.base);
	});

	test("whose index hides changes to a file is left as it is, the change kept", () => {
		for (let flag of ["--assume-unchanged", "--skip-worktree"]) {
			let repo = restored();
			writeFileSync(join(repo.work, "file.txt"), "saved edit\n");
			git(repo.work, "update-index", flag, "file.txt");
			expect(run(repo).status, flag).toBe(0);
			expect(readFileSync(join(repo.work, "file.txt"), "utf8"), flag).toBe("saved edit\n");
			expect(git(repo.work, "rev-parse", "HEAD"), flag).toBe(repo.base);
		}
	});

	test(
		"starts the agent only on the repository as it was or wholly at the head, whatever step fails or stops",
		() => {
			let outside = join(scratch, `outside-${++count}`);
			mkdirSync(outside);
			writeFileSync(join(outside, "keep.txt"), "keep\n");
			let template = shaped({
				".gitignore": "build/\n",
				"file.txt": "base\n",
				"gone.txt": "gone\n",
				"lib": { link: outside },
			}, { "file.txt": "head\n", "gone.txt": null, "new/n.txt": "new\n" });
			mkdirSync(join(template.work, "build"));
			writeFileSync(join(template.work, "build", "out.txt"), "mine\n");
			let programs = [
				"git",
				"cp",
				"mkdir",
				"mktemp",
				"perl",
				"find",
				"chmod",
				"rm",
				"rmdir",
				"cat",
			];
			let real = Object.fromEntries(
				programs.map(program => [
					program,
					spawnSync("sh", ["-c", `command -v ${program}`], { encoding: "utf8" }).stdout.trim(),
				]),
			);
			type How = "before" | "after" | "nothing" | "killed";
			/**
			 * Runs the fast-forward on a copy of the template, the agent recording where it started, with
			 * programs that fail at the given call: before doing anything, after doing all of it, answering
			 * success having done nothing, or killing the script once done (the guest stopped there).
			 */
			let attempt = (folder: string, call?: number, how: How = "before") => {
				let work = join(folder, "work");
				let bin = join(folder, `bin-${++count}`);
				mkdirSync(bin);
				let ran = join(folder, "agent-ran");
				rmSync(ran, { force: true });
				let effect = {
					before: "exit 1",
					after: `"$real" "$@" >/dev/null 2>&1; exit 1`,
					nothing: "exit 0",
					killed: `"$real" "$@" >/dev/null 2>&1; kill -9 $(${real.cat} "$d/script"); exit 1`,
				}[how];
				for (let program of programs) {
					writeFileSync(
						join(bin, program),
						[
							"#!/bin/sh",
							`d=${bin}; real=${real[program]}`,
							`n=$(($(${real.cat} "$d/count" 2>/dev/null || echo 0) + 1)); echo $n > "$d/count"`,
							`echo "$n ${program} $*" >> "$d/log"`,
							`if [ "$n" = "${call ?? 0}" ]; then ${effect}; fi`,
							`exec "$real" "$@"`,
						].join("\n"),
						{ mode: 0o755 },
					);
				}
				let done = spawnSync(
					"/bin/sh",
					[
						"-c",
						`echo $$ > ${bin}/script; exec /bin/sh -c "$0" chopin-launch sh -c 'pwd -P > ${ran}'`,
						FAST_FORWARD,
					],
					{
						cwd: work,
						env: {
							...env,
							PATH: `${bin}:${process.env.PATH}`,
							CHOPIN_GUEST_SOURCE: join(template.host, ".git"),
							CHOPIN_GUEST_HEAD: template.head,
							CHOPIN_GUEST_STAGING: STAGING,
						},
						encoding: "utf8",
					},
				);
				return {
					done,
					ran: existsSync(ran) ? readFileSync(ran, "utf8").trim() : undefined,
					log: readFileSync(join(bin, "log"), "utf8").trim().split("\n"),
				};
			};
			let copy = () => {
				let folder = join(scratch, String(++count));
				spawnSync("cp", ["-a", template.folder, folder]);
				return { folder, work: join(folder, "work"), before: tree(join(folder, "work")) };
			};
			/** Whether `work` is wholly at the head: branch, index and files, the ignored file kept. */
			let atHead = (work: string) =>
				git(work, "rev-parse", "HEAD") === template.head
				&& git(work, "status", "--porcelain") === ""
				&& readFileSync(join(work, "file.txt"), "utf8") === "head\n"
				&& !existsSync(join(work, "gone.txt"))
				&& readFileSync(join(work, "new", "n.txt"), "utf8") === "new\n"
				&& readFileSync(join(work, "build", "out.txt"), "utf8") === "mine\n";
			let first = copy();
			let whole = attempt(first.folder);
			expect(whole.ran).toBe(realpathSync(first.work));
			expect(atHead(first.work)).toBe(true);
			for (let call = 1; call <= whole.log.length; call++) {
				let step = whole.log[call - 1]!;
				let hows: How[] = ["before", "after", "killed"];
				if (/^\d+ (git|perl) /.test(step)) hows.push("nothing");
				for (let how of hows) {
					let what = JSON.stringify({ how, step });
					let { folder, work, before } = copy();
					let { ran } = attempt(folder, call, how);
					// Its path always holds one whole repository: as it was, or wholly at the head.
					let as = Bun.deepEquals(tree(work), before) || atHead(work);
					expect(as, what).toBe(true);
					expect(readdirSync(outside), what).toEqual(["keep.txt"]);
					if (how !== "killed") {
						// No failing step keeps the agent from starting, in the repository's path.
						expect(ran, what).toBe(realpathSync(work));
					} else expect(ran, what).toBeUndefined();
					// The next launch moves it to the head, leaves nothing beside it, and starts its agent.
					expect(attempt(folder).ran, what).toBe(realpathSync(work));
					expect(atHead(work), what).toBe(true);
					expect(readdirSync(folder).filter(name => name.startsWith(".chopin")), what).toEqual([]);
				}
			}
		},
		300_000,
	);

	test("removes only the folder its image named that a stopped move left, never another or the repository", () => {
		let repo = restored();
		let beside = join(repo.work, "..");
		// What a stopped move left in its folder, with a folder it may not write.
		let left = join(beside, STAGING);
		mkdirSync(join(left, "new", "locked"), { recursive: true });
		writeFileSync(join(left, "new", "locked", "file.txt"), "left\n");
		spawnSync("chmod", ["0555", join(left, "new", "locked")]);
		// A folder of the person's with a name like it.
		let mine = join(beside, ".chopin-fast-forward.mine");
		mkdirSync(mine);
		writeFileSync(join(mine, "notes.txt"), "mine\n");
		expect(start(repo).status).toBe(0);
		expect(git(repo.work, "rev-parse", "HEAD")).toBe(repo.head);
		expect(existsSync(left)).toBe(false);
		expect(readFileSync(join(mine, "notes.txt"), "utf8")).toBe("mine\n");

		// A link where its folder would be is never followed, and nothing moves.
		let linked = restored();
		let outside = join(linked.work, "..", "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "keep.txt"), "keep\n");
		symlinkSync(outside, join(linked.work, "..", STAGING));
		let before = tree(linked.work);
		expect(start(linked).status).toBe(0);
		expect(tree(linked.work)).toEqual(before);
		expect(readlinkSync(join(linked.work, "..", STAGING))).toBe(outside);
		expect(readdirSync(outside)).toEqual(["keep.txt"]);

		// A repository whose own name is its folder's is left as it is.
		let named = restored();
		let work = join(named.work, "..", STAGING);
		spawnSync("mv", [named.work, work]);
		let kept = tree(work);
		let done = spawnSync("/bin/sh", ["-c", FAST_FORWARD, "chopin-launch", "true"], {
			cwd: work,
			env: {
				...env,
				CHOPIN_GUEST_SOURCE: join(named.host, ".git"),
				CHOPIN_GUEST_HEAD: named.head,
				CHOPIN_GUEST_STAGING: STAGING,
			},
		});
		expect(done.status).toBe(0);
		expect(tree(work)).toEqual(kept);

		// A launch with no head to move to still removes what an earlier one left in its folder.
		let still = restored();
		let leftover = join(still.work, "..", STAGING);
		mkdirSync(join(leftover, "new"), { recursive: true });
		writeFileSync(join(leftover, "new", "file.txt"), "left\n");
		let as = tree(still.work);
		let clean = spawnSync("/bin/sh", ["-c", FAST_FORWARD, "chopin-launch", "true"], {
			cwd: still.work,
			env: { ...env, CHOPIN_GUEST_STAGING: STAGING },
		});
		expect(clean.status).toBe(0);
		expect(existsSync(leftover)).toBe(false);
		expect(tree(still.work)).toEqual(as);

		// Without a folder name it may use, nothing moves.
		for (let staging of ["", "../" + STAGING, "elsewhere", ".chopin-fast-forward."]) {
			let unnamed = restored();
			let unchanged = tree(unnamed.work);
			let ran = spawnSync("/bin/sh", ["-c", FAST_FORWARD, "chopin-launch", "true"], {
				cwd: unnamed.work,
				env: {
					...env,
					CHOPIN_GUEST_SOURCE: join(unnamed.host, ".git"),
					CHOPIN_GUEST_HEAD: unnamed.head,
					CHOPIN_GUEST_STAGING: staging,
				},
			});
			expect(ran.status, staging).toBe(0);
			expect(tree(unnamed.work), staging).toEqual(unchanged);
		}
	});

	test("whose files changed without changing size or time is left as it is", () => {
		let repo = restored();
		let file = join(repo.work, "file.txt");
		// Its index records the file's size and time, well before the index was written.
		utimesSync(file, new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
		git(repo.work, "update-index", "--refresh");
		let { atime, mtime } = statSync(file);
		writeFileSync(file, "bass\n");
		utimesSync(file, atime, mtime);
		let before = tree(repo.work);
		expect(start(repo).status).toBe(0);
		expect(tree(repo.work)).toEqual(before);
		expect(readFileSync(file, "utf8")).toBe("bass\n");
		expect(git(repo.work, "rev-parse", "HEAD")).toBe(repo.base);
		// Nor one whose index has a change its files don't, or a file it no longer tracks.
		for (
			let staged of [["rm", "-q", "--cached", "file.txt"], [
				"update-index",
				"--add",
				"--cacheinfo",
				"100644",
				repo.head,
				"file.txt",
			]]
		) {
			let other = restored();
			git(other.work, ...staged);
			let index = tree(other.work);
			expect(start(other).status, staged.join(" ")).toBe(0);
			expect(tree(other.work), staged.join(" ")).toEqual(index);
			expect(git(other.work, "rev-parse", "HEAD"), staged.join(" ")).toBe(other.base);
		}
	});

	test("with a hook in its own folder moves, and the hook doesn't run", () => {
		let repo = restored();
		writeFileSync(
			join(repo.work, ".git", "hooks", "post-merge"),
			`#!/bin/sh\ntouch ${repo.ran}\n`,
			{
				mode: 0o755,
			},
		);
		expect(start(repo).status).toBe(0);
		expect(existsSync(repo.ran)).toBe(false);
		expect(git(repo.work, "rev-parse", "HEAD")).toBe(repo.head);
	});

	test("never reaches Git with the launch's credentials", () => {
		let repo = restored();
		// Git, as the guest finds it first on its PATH, records what it was started with.
		let bin = join(repo.work, "..", "bin");
		mkdirSync(bin);
		let real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
		let seen = join(repo.work, "..", "seen");
		writeFileSync(join(bin, "git"), `#!/bin/sh\nenv >> ${seen}\nexec ${real} "$@"\n`, {
			mode: 0o755,
		});
		expect(start(repo, { PATH: `${bin}:${process.env.PATH}` }).status).toBe(0);
		expect(git(repo.work, "rev-parse", "HEAD")).toBe(repo.head);
		let started = readFileSync(seen, "utf8");
		expect(started).toContain("GIT_CONFIG_NOSYSTEM=1");
		expect(started).not.toContain("planner-credential");
		expect(started).not.toContain("ghs_credential");
	});
});

describe("a restored Planner whose branch moved on", () => {
	let run = `${BASE}/runs/planner-1`;
	let launch: VmLaunch = {
		command: ["/home/mona/.local/bin/planner"],
		cwd: "/work/app",
		env: {},
		own: [`${run}.tokens`, `${run}.agent`],
		agentHome: `${run}.agent`,
	};
	let snapshot = { work: "/srv/pool/exports/planner.work", home: "/srv/pool/exports/planner.home" };
	let cwd = `${snapshot.work}/app`;
	let head = "c".repeat(40);
	let folder = ".chopin-fast-forward.0123456789abcdef";

	test("reads the host's git directory and moves to its head before the agent starts", () => {
		let spec = vmSpec(
			{
				...launch,
				repository: undefined,
				cwd,
				fastForward: { source: "/home/mona/src/app/.git", head, folder },
			},
			{ ...CONTEXT, snapshot },
		);
		expect(spec.command.slice(0, 4)).toEqual(["/bin/sh", "-c", FAST_FORWARD, "chopin-launch"]);
		expect(spec.environment).toMatchObject({
			CHOPIN_GUEST_SOURCE: "/home/mona/src/app/.git",
			CHOPIN_GUEST_HEAD: head,
			CHOPIN_GUEST_STAGING: folder,
		});
		expect(spec.shares).toContainEqual({
			host: "/home/mona/src/app/.git",
			guest: "/home/mona/src/app/.git",
			mode: "ro",
		});
	});

	test("with no head to move to, still clears its folder, and reads no git directory", () => {
		let spec = vmSpec(
			{
				...launch,
				// A launch's own variables never say what the guest does first.
				env: {
					CHOPIN_GUEST_HEAD: head,
					CHOPIN_GUEST_SOURCE: "/home/mona/src/app/.git",
					chopin_guest_staging: "elsewhere",
					CHOPIN_GUEST_REPOSITORY: "/work/app",
				},
				repository: undefined,
				cwd,
				fastForward: { folder },
			},
			{ ...CONTEXT, snapshot },
		);
		expect(Object.keys(spec.environment).filter(name => /^chopin_guest_/i.test(name))).toEqual([
			"CHOPIN_GUEST_STAGING",
		]);
		expect(spec.command.slice(0, 4)).toEqual(["/bin/sh", "-c", FAST_FORWARD, "chopin-launch"]);
		expect(spec.environment.CHOPIN_GUEST_STAGING).toBe(folder);
		expect(spec.environment.CHOPIN_GUEST_HEAD).toBeUndefined();
		expect(spec.environment.CHOPIN_GUEST_SOURCE).toBeUndefined();
		expect(spec.shares.map(share => share.host)).not.toContain("/home/mona/src/app/.git");
	});

	test("is refused a head that isn't a commit hash, a folder its image didn't name, or a fast-forward outside a restored launch", () => {
		for (
			let [what, given] of [
				["a head that isn't a hash", { head: "main; rm", folder }],
				["a folder in another folder", {
					head,
					folder: "../.chopin-fast-forward.0123456789abcdef",
				}],
				["a folder of another name", { head, folder: "app" }],
				["a short folder name", { head, folder: ".chopin-fast-forward." }],
				["a head with no git directory", { head, folder, source: undefined }],
				["a git directory with no head", { head: undefined, folder }],
			] as const
		) {
			expect(() =>
				vmSpec(
					{
						...launch,
						repository: undefined,
						cwd,
						fastForward: { source: "/home/mona/src/app/.git", ...given },
					},
					{ ...CONTEXT, snapshot },
				), what).toThrow(SandboxRefused);
		}
		expect(() =>
			vmSpec(
				{ ...launch, fastForward: { source: "/home/mona/src/app/.git", head, folder } },
				CONTEXT,
			)
		).toThrow(SandboxRefused);
	});
});
