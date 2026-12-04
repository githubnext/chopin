import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { managedEnvironment, privateAgentState } from "./ai-agent";
import { githubPaths } from "./github-token";
import {
	type AgentImage,
	hostLoopbackInGuest,
	LAUNCHER,
	nvxArguments,
	type NvxArtifacts,
	nvxSupport,
	OPEN_LAUNCHER,
	PREPARE,
	SandboxRefused,
	STARTED_LINE,
	type SupportHost,
	type VmContext,
	type VmLaunch,
	type VmSpec,
	vmSpec,
	within,
} from "./nvx";
import { WINDOWS_PREPARE } from "./windows-prepare";

function host(values: Partial<SupportHost> & { devices?: Record<string, boolean> }): SupportHost {
	let devices = values.devices ?? {};
	return {
		platform: values.platform ?? "linux",
		arch: values.arch ?? "x64",
		...values.uid === undefined ? {} : { uid: values.uid },
		exists: path => path in devices,
		readWrite: path => devices[path] === true,
	};
}

describe("which machines can run NVX", () => {
	test("Linux on x86_64 with read and write access to /dev/kvm runs it on KVM", () => {
		expect(nvxSupport(host({ devices: { "/dev/kvm": true } }))).toEqual({
			supported: true,
			hypervisor: "kvm",
			package: "linux-kvm",
		});
	});

	test("one under the Microsoft Hypervisor runs it on MSHV", () => {
		expect(nvxSupport(host({ devices: { "/dev/mshv": true } }))).toEqual({
			supported: true,
			hypervisor: "mshv",
			package: "linux-mshv",
		});
	});

	test("Windows never runs it: a Windows machine runs each agent in a Windows session of its own", () => {
		expect(nvxSupport(host({ platform: "win32" }))).toEqual({
			supported: false,
			reason: "NVX doesn't run on win32.",
		});
	});

	test("chopin running as root is refused, as a microVM's agent can't run as root", () => {
		expect(nvxSupport(host({ uid: 0, devices: { "/dev/kvm": true } }))).toEqual({
			supported: false,
			reason: "chopin runs as root here, and a microVM's agent can't run as root.",
			fix: "Run chopin as your own user",
		});
	});

	/** What an administrator can do instead, for either: grant the user /dev/kvm with a udev rule. */
	const RULE = 'Or have an administrator add a udev rule, such as KERNEL=="kvm", GROUP="kvm", '
		+ 'MODE="0660", RUN+="/usr/bin/setfacl -m u:<user>:rw /dev/kvm" (logind may drop that ACL)';

	test("a user who can't use /dev/kvm is told to join the kvm group, or to have it granted", () => {
		expect(nvxSupport(host({ devices: { "/dev/kvm": false } }))).toEqual({
			supported: false,
			reason: "Your user can't read and write /dev/kvm.",
			fix: "sudo usermod -aG kvm $USER, then log out and back in (for the chopin service, restart "
				+ `the machine). ${RULE}`,
		});
	});

	test("a user who joined the kvm group after chopin's login began is told to log in again, or for the service to restart the machine", () => {
		expect(nvxSupport({
			...host({ devices: { "/dev/kvm": false } }),
			joinedLater: path => path === "/dev/kvm",
		})).toEqual({
			supported: false,
			reason: "Your user is in the kvm group, but chopin runs in a login that began before you "
				+ "joined it, so it can't read and write /dev/kvm yet.",
			fix: `Log out and back in (for the chopin service, restart the machine). ${RULE}`,
		});
	});

	test("no fix restarts the user's systemd manager, which would end every one of their sessions and services", () => {
		for (let joinedLater of [() => false, () => true]) {
			let support = nvxSupport({ ...host({ devices: { "/dev/kvm": false } }), joinedLater });
			expect(support.supported === false && support.fix).not.toContain("systemctl");
		}
	});

	test("a machine without virtualization, a Mac and an Arm machine have nothing to fix", () => {
		for (
			let machine of [
				host({}),
				host({ platform: "darwin", arch: "arm64" }),
				host({ arch: "arm64", devices: { "/dev/kvm": true } }),
				host({ platform: "win32", arch: "arm64" }),
			]
		) {
			let support = nvxSupport(machine);
			expect(support.supported).toBe(false);
			expect(support.supported === false && support.fix).toBeFalsy();
		}
	});
});

const BASE = "/home/mona/.local/state/chopin/connector";
const IMAGE: AgentImage = {
	layer: { path: `${BASE}/images/abc.erofs`, uuid: "11111111-2222-4333-8444-555555555555" },
	user: "1000:1000",
	path: ["/opt/chopin/agent/bin"],
	environment: { GIT_EXEC_PATH: "/opt/chopin/agent/sys/usr/lib/git-core" },
};
const CONTEXT: VmContext = {
	base: BASE,
	image: IMAGE,
	proxyPort: 41234,
	real: path => path,
	size: { memoryMib: 16384, processors: 1 },
};
const ARTIFACTS: NvxArtifacts = {
	root: "/nvx",
	nvx: "/nvx/bin/nvx",
	layer: { path: "/nvx/guest/ubuntu-distro.erofs", uuid: "ce928f69-cb15-9708-60a3-39cd51c643d5" },
};

describe("what a launch's microVM is given", () => {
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
		expect(spec.shares.some(share => share.writable?.length)).toBe(false);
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

	test("a Planner reads the person's checkout, uncommitted files and all, and works in its own clone on its disk", () => {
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
		expect(() => spec).not.toThrow();
		expect(spec.disk).toBe(`${folder}.disk`);
		expect(spec.environment.CHOPIN_GUEST_DISSOCIATE).toBe("1");
		expect(spec.shares.map(share => [share.host, share.mode])).toEqual([
			[`${folder}.tokens`, "ro"],
			[checkout, "ro"],
		]);
		let words = nvxArguments(spec, ARTIFACTS, "kvm", "/env.json");
		expect(words).toContain("--upper=scratch");
		expect(words).toContain(`--scratch=${folder}.disk`);
		expect(words).not.toContain("--upper=ram");
	});

	test("what the owner adds is shared too, and what they hide is denied inside the share holding it", () => {
		let spec = vmSpec({
			...launch,
			cwd: "/home/mona/src/app",
			reads: ["/home/mona/src/app"],
			repository: undefined,
		}, {
			...CONTEXT,
			writable: ["/home/mona/.npm"],
			hidden: ["/home/mona/src/app/.env", "/home/mona/.ssh"],
		});
		expect(spec.shares.find(share => share.host === "/home/mona/.npm")).toEqual({
			host: "/home/mona/.npm",
			guest: "/home/mona/.npm",
			mode: "rw",
		});
		expect(spec.shares.find(share => share.host === "/home/mona/src/app")?.denied).toEqual([
			"/home/mona/src/app/.env",
		]);
		expect(spec.shares.some(share => share.host === "/home/mona/.ssh")).toBe(false);
		let words = nvxArguments(spec, ARTIFACTS, "kvm", "/env.json");
		let at = words.indexOf("--mount=/home/mona/src/app,/home/mona/src/app,ro");
		expect(words[at + 1]).toBe("--mount-deny=.env");
	});

	test("a guest writes nothing outside chopin's state directory but what the owner adds", () => {
		expect(() => vmSpec({ ...launch, writable: ["/home/mona/src/app"] }, CONTEXT)).toThrow(
			SandboxRefused,
		);
		expect(() => vmSpec({ ...launch, agentHome: "/home/mona/.copilot" }, CONTEXT)).toThrow(
			/outside chopin's state directory/,
		);
	});

	test("a folder the owner lets agents write never makes what a launch only reads writable", () => {
		let code = "/home/mona/src";
		let checkout = `${code}/app`;
		// A run whose clone's source is inside it, and a Planner whose checkout it is or holds.
		for (
			let [writable, given] of [
				[[code], launch],
				[[checkout], {
					...launch,
					reads: [checkout],
					repository: { source: `${checkout}/.git`, path: "/work/app", dissociate: true },
				}],
				[[`${checkout}/.git`], launch],
			] as Array<[string[], VmLaunch]>
		) {
			expect(() => vmSpec(given, { ...CONTEXT, writable })).toThrow(
				/would be shared writable and holds .*, which a microVM may only read/,
			);
		}
	});

	test("a folder the owner lets agents write is never inside chopin's state directory", () => {
		for (let inside of [`${BASE}/nvx`, `${BASE}/images`, `${BASE}/runs`]) {
			expect(() => vmSpec(launch, { ...CONTEXT, writable: [inside] })).toThrow(
				/can't name .*, which is inside chopin's state directory/,
			);
		}
	});

	test("no share a guest writes holds anything it may only read", () => {
		let shapes: Array<[VmLaunch, readonly string[]]> = [
			[launch, []],
			[launch, ["/home/mona/.npm"]],
			[{ ...launch, reads: ["/home/mona/src/app"] }, ["/home/mona/.cache"]],
			[{ ...launch, repository: undefined, cwd: `${run}.agent` }, ["/home/mona/scratch"]],
		];
		for (let [given, writable] of shapes) {
			let spec = vmSpec(given, { ...CONTEXT, writable });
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
		expect(() => vmSpec({ ...launch, reads: ["/home/mona"] }, CONTEXT)).toThrow(/state directory/);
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

	test("the guest's only way out is the proxy, at its gateway", () => {
		let spec = vmSpec(launch, CONTEXT);
		let words = nvxArguments(spec, ARTIFACTS, "kvm", "/env.json");
		expect(words.filter(word => /^--(net|network|host-loopback)/.test(word))).toEqual([
			"--net=10.0.0.2/24",
			"--network-profile=portable",
			"--network-egress=deny",
			"--host-loopback=deny",
			"--network-proxy=10.0.0.1:41234",
		]);
		for (let name of ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "https_proxy", "http_proxy"]) {
			expect(spec.environment[name]).toBe("http://10.0.0.1:41234");
		}
		expect(spec.environment.NODE_USE_ENV_PROXY).toBe("1");
	});

	test("every guest it builds is denied egress and the host's loopback, whatever it boots or runs on, so none reaches the cloud's metadata service but through the proxy", () => {
		let built = vmSpec(launch, CONTEXT);
		let { image: _, ...unimaged } = built;
		let variants: VmSpec[] = [
			built,
			unimaged,
			vmSpec(launch, { ...CONTEXT, size: { memoryMib: 8192, processors: 4 } }),
			{ ...built, disk: `${BASE}/scratch/run.img` },
		];
		for (let spec of variants) {
			for (let hypervisor of ["kvm", "mshv"] as const) {
				let words = nvxArguments(spec, ARTIFACTS, hypervisor, "/env.json");
				let network = words.filter(word =>
					/^--(network-egress|network-ingress|host-loopback|network-proxy)/.test(word)
				);
				expect(network, hypervisor).toEqual([
					"--network-egress=deny",
					"--host-loopback=deny",
					`--network-proxy=10.0.0.1:${spec.proxyPort}`,
				]);
			}
		}
	});

	test("the guest reaches its own loopback without the proxy, which is on the host's", () => {
		let spec = vmSpec(launch, CONTEXT);
		expect(spec.environment.NO_PROXY).toBe("localhost,127.0.0.1,::1,[::1]");
		expect(spec.environment.no_proxy).toBe("localhost,127.0.0.1,::1,[::1]");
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

	test("a guest boots with the memory and vCPUs it was sized with, and NVX is asked for more than one vCPU only", () => {
		let sized = vmSpec(launch, { ...CONTEXT, size: { memoryMib: 8192, processors: 4 } });
		let words = nvxArguments(sized, ARTIFACTS, "kvm", "/env.json");
		expect(words).toContain("--memory-mib=8192");
		expect(words).toContain("--processors=4");
		let one = nvxArguments(vmSpec(launch, CONTEXT), ARTIFACTS, "kvm", "/env.json");
		expect(one).toContain("--memory-mib=16384");
		expect(one.some(word => word.startsWith("--processors"))).toBe(false);
	});

	test("a proxy setting of the launch's own can't send the guest elsewhere", () => {
		let spec = vmSpec({
			...launch,
			env: { HTTPS_PROXY: "http://evil.example:8080", NO_PROXY: "*", no_proxy: "*" },
		}, CONTEXT);
		expect(spec.environment.HTTPS_PROXY).toBe("http://10.0.0.1:41234");
		expect(spec.environment.NO_PROXY).toBe("localhost,127.0.0.1,::1,[::1]");
		expect(spec.environment.no_proxy).toBe("localhost,127.0.0.1,::1,[::1]");
	});

	test("the environment goes in its file and never on the command line", () => {
		let secret = "chopin-planner-token-canary";
		let spec = vmSpec({ ...launch, env: { CHOPIN_PLANNER_TOKEN: secret } }, CONTEXT);
		expect(spec.environment.CHOPIN_PLANNER_TOKEN).toBe(secret);
		let words = nvxArguments(spec, ARTIFACTS, "kvm", "/private/env.json");
		expect(words.join(" ")).not.toContain(secret);
		expect(words).toContain("--environment-file=/private/env.json");
	});

	test("the agent boots its image's layer as the connector's own user, its programs first on PATH", () => {
		let spec = vmSpec({ ...launch, repository: undefined, cwd: `${run}.agent` }, CONTEXT);
		expect(spec.command).toEqual(["copilot", "--acp"]);
		expect(spec.environment.PATH?.split(":")[0]).toBe("/opt/chopin/agent/bin");
		expect(spec.environment.GIT_EXEC_PATH).toBe("/opt/chopin/agent/sys/usr/lib/git-core");
		expect(spec.environment.HOME).toBe(`${run}.agent`);
		let words = nvxArguments(spec, ARTIFACTS, "kvm", "/env.json");
		expect(words).toContain(`--layer=distro,${IMAGE.layer.path},${IMAGE.layer.uuid}`);
		expect(words).toContain("--workload-user=1000:1000");
		expect(words.slice(words.indexOf("--entrypoint=/bin/sh"))).toEqual([
			"--entrypoint=/bin/sh",
			"--arg=-c",
			`--arg=${LAUNCHER}`,
			"--arg=chopin-launch",
			"--arg=copilot",
			"--arg=--acp",
			"--timeout=31536000",
			"--exec-timeout-ms=0",
		]);
	});

	test("an image's build boots the release's layer as its own nobody, on a disk of its own", () => {
		let words = nvxArguments(
			{
				shares: [{ host: `${BASE}/images/x/out`, guest: "/out", mode: "rw" }],
				proxyPort: 41234,
				environment: {},
				command: ["/bin/sh", "/in/build.sh"],
				cwd: "/tmp",
				memoryMib: 4096,
				disk: `${BASE}/images/x/root.disk`,
				processors: 1,
				hostname: "chopin-image",
			},
			ARTIFACTS,
			"kvm",
			"/env.json",
		);
		expect(words).toContain(`--layer=distro,${ARTIFACTS.layer.path},${ARTIFACTS.layer.uuid}`);
		expect(words.filter(word => word.startsWith("--upper") || word.startsWith("--scratch")))
			.toEqual(["--upper=scratch", `--scratch=${BASE}/images/x/root.disk`]);
		expect(words.some(word => word.startsWith("--workload-user"))).toBe(false);
		expect(words).toContain(`--arg=${OPEN_LAUNCHER}`);
	});

	test.skipIf(process.platform === "win32")(
		"the guest says its workload starts before anything of the workload's own",
		() => {
			for (let launcher of [LAUNCHER, OPEN_LAUNCHER]) {
				let { stdout } = spawnSync("/bin/sh", ["-c", launcher, "chopin-launch", "echo", "hi"], {
					encoding: "utf8",
				});
				expect(stdout).toBe(`${STARTED_LINE}\nhi\n`);
			}
		},
	);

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
	mkdirSync(join(disk, "share", "pnpm"), { recursive: true });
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
				PNPM_HOME: join(linked, "share", "pnpm"),
			},
			own: [tokens, agent],
			agentHome: agent,
			repository: { source, path: "/work/app", dissociate: true },
		}, {
			base,
			image: IMAGE,
			proxyPort: 41234,
			writable: [join(linked, "share", "pnpm")],
			size: { memoryMib: 16384, processors: 1 },
		});
		let at = join(real, "planners", "octo-org", "app", "doc-1");
		expect(spec.shares.map(share => [share.host, share.guest, share.mode])).toEqual([
			[`${at}.agent`, `${at}.agent`, "rw"],
			[join(disk, "share", "pnpm"), join(disk, "share", "pnpm"), "rw"],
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
			PNPM_HOME: join(disk, "share", "pnpm"),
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
		let check = join(base, "nvx", "check");
		mkdirSync(check, { recursive: true });
		let spec = vmSpec({ command: ["atomic-acp"], cwd: check, env: {} }, {
			base,
			image: IMAGE,
			proxyPort: 41234,
			size: { memoryMib: 16384, processors: 1 },
		});
		expect(spec.shares.map(share => share.host)).toEqual([join(real, "nvx", "check")]);
		expect(spec.cwd).toBe(join(real, "nvx", "check"));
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
