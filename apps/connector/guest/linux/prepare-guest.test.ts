import { afterAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

let scratch = await mkdtemp(join(tmpdir(), "chopin-prepare-guest-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));

let prepareGuestPath = join(import.meta.dir, "prepare-guest.sh");
let prepareGuestSource = await readFile(prepareGuestPath, "utf8");

function extractHeredoc(source: string, headerPattern: RegExp, endMarker: string): string {
	let match = headerPattern.exec(source);
	if (!match) {
		throw new Error(`Missing heredoc matching ${headerPattern}`);
	}
	let start = match.index + match[0].length;
	let end = source.indexOf(`\n${endMarker}\n`, start);
	if (end === -1) {
		throw new Error(`Missing closing marker ${endMarker}`);
	}
	return source.slice(start, end + 1);
}

let guardScript = extractHeredoc(
	prepareGuestSource,
	/cat > \/usr\/local\/libexec\/chopin-check-vsock-loopback\.tmp <<'CHOPIN_VSOCK_CHECK_EOF'\n/,
	"CHOPIN_VSOCK_CHECK_EOF",
);
let guestAgentUnit = extractHeredoc(
	prepareGuestSource,
	/cat > "\$units\/chopin-guest-agent\.service" <<'EOF'\n/,
	"EOF",
);
let launcherUnit = extractHeredoc(
	prepareGuestSource,
	/cat > "\$units\/chopin-launcher\.service" <<'EOF'\n/,
	"EOF",
);
let launcherVsockSocket = extractHeredoc(
	prepareGuestSource,
	/cat > "\$units\/chopin-launcher-vsock\.socket" <<'EOF'\n/,
	"EOF",
);
let launcherVsockService = extractHeredoc(
	prepareGuestSource,
	/cat > "\$units\/chopin-launcher-vsock\.service" <<'EOF'\n/,
	"EOF",
);

let guardScriptPath = join(scratch, "chopin-check-vsock-loopback");
await writeFile(guardScriptPath, guardScript, { mode: 0o755 });

let realPython3 = Bun.which("python3");
let realUname = Bun.which("uname");
let caseId = 0;

interface ProbeBehavior {
	socketErrno?: number;
	bindErrno?: number;
	bindSucceeds?: boolean;
	connectErrnos?: Record<number, number | "ok">;
	ioctlCid?: number;
	ioctlErrno?: number;
	mutateAfterOpen?: {
		procModules?: string;
		createSysModule?: boolean;
	};
}

interface GuardRunOptions {
	args?: string[];
	release?: string;
	modprobeConf?: string | null;
	modprobeUnreadable?: boolean;
	procModules?: string | null;
	procModulesUnreadable?: boolean;
	sysModuleExists?: boolean;
	modulesBuiltin?: string | null;
	modulesBuiltinUnreadable?: boolean;
	procConfigGz?: Uint8Array | null;
	procConfigGzUnreadable?: boolean;
	bootConfig?: string | null;
	bootConfigUnreadable?: boolean;
	devVsock?: boolean;
	omitPython3?: boolean;
	probe?: ProbeBehavior;
}

async function runGuard(opts: GuardRunOptions = {}): Promise<{
	code: number;
	stdout: string;
	stderr: string;
	sawIsolatedFlag: boolean;
}> {
	let dir = join(scratch, `case-${++caseId}`);
	let root = join(dir, "root");
	let bin = join(dir, "bin");
	await mkdir(join(root, "etc", "modprobe.d"), { recursive: true });
	await mkdir(join(root, "proc"), { recursive: true });
	await mkdir(join(root, "sys", "module"), { recursive: true });
	await mkdir(join(root, "boot"), { recursive: true });
	await mkdir(join(root, "dev"), { recursive: true });
	await mkdir(bin, { recursive: true });

	let release = opts.release ?? "6.8.0-chopin-test";
	await mkdir(join(root, "lib", "modules", release), { recursive: true });

	if (opts.modprobeConf !== null) {
		let p = join(root, "etc", "modprobe.d", "chopin-vsock.conf");
		await writeFile(p, opts.modprobeConf ?? "install vsock_loopback /bin/false\n");
		if (opts.modprobeUnreadable) await chmod(p, 0o000);
	}

	if (opts.procModules !== null) {
		let p = join(root, "proc", "modules");
		await writeFile(p, opts.procModules ?? "vsock 73728 1 vmw_vsock_virtio_transport, Live 0x0\n");
		if (opts.procModulesUnreadable) await chmod(p, 0o000);
	}

	if (opts.sysModuleExists) {
		await mkdir(join(root, "sys", "module", "vsock_loopback"), { recursive: true });
	}

	if (opts.modulesBuiltin !== undefined && opts.modulesBuiltin !== null) {
		let p = join(root, "lib", "modules", release, "modules.builtin");
		await writeFile(p, opts.modulesBuiltin);
		if (opts.modulesBuiltinUnreadable) await chmod(p, 0o000);
	}

	if (opts.procConfigGz !== undefined && opts.procConfigGz !== null) {
		let p = join(root, "proc", "config.gz");
		await writeFile(p, opts.procConfigGz);
		if (opts.procConfigGzUnreadable) await chmod(p, 0o000);
	}

	if (opts.bootConfig !== undefined && opts.bootConfig !== null) {
		let p = join(root, "boot", `config-${release}`);
		await writeFile(p, opts.bootConfig);
		if (opts.bootConfigUnreadable) await chmod(p, 0o000);
	}

	if (opts.devVsock ?? true) {
		await writeFile(join(root, "dev", "vsock"), "");
	}

	// Deterministic uname shim returning our test release.
	let unameShim = join(bin, "uname");
	await writeFile(
		unameShim,
		`#!/bin/sh\nif [ "$1" = "-r" ]; then printf '%s\\n' '${release}'; exit 0; fi\nexec '${
			realUname ?? "/usr/bin/uname"
		}' "$@"\n`,
		{ mode: 0o755 },
	);

	let isolatedFlagFile = join(dir, "saw-isolated-flag");
	let probeConfigFile = join(dir, "probe-config.json");
	let defaultProbe: ProbeBehavior = {
		bindErrno: 99, // EADDRNOTAVAIL
		connectErrnos: { 1: 101, 3: 101 }, // ENETUNREACH
		ioctlCid: 3,
	};
	await writeFile(probeConfigFile, JSON.stringify({ ...defaultProbe, ...opts.probe }));

	let envPath: string;
	if (opts.omitPython3) {
		// Provide only the essential shell tools, explicitly excluding python3.
		for (let tool of ["sh", "grep"]) {
			let found = Bun.which(tool);
			if (found) await symlink(found, join(bin, tool));
		}
		envPath = bin;
	} else {
		// Python3 shim verifying `-I`, preserving stdin (the real embedded Python probe), and
		// stubbing only socket.socket + fcntl.ioctl so every branch of the real probe runs.
		let harnessPy = join(dir, "harness.py");
		await writeFile(
			harnessPy,
			`import fcntl, json, os, socket, struct, sys

cfg = json.load(open(sys.argv[1]))
fake_root = sys.argv[2]
script_argv = [sys.argv[0]] + sys.argv[3:]
code = sys.stdin.read()
assert code.strip(), "expected real probe source on stdin"

class FakeSocket:
	def __init__(self, family, stype):
		mut = cfg.get("mutateAfterOpen")
		if mut:
			if "procModules" in mut:
				with open(os.path.join(fake_root, "proc", "modules"), "w") as f:
					f.write(mut["procModules"])
			if mut.get("createSysModule"):
				os.makedirs(os.path.join(fake_root, "sys", "module", "vsock_loopback"), exist_ok=True)
		if "socketErrno" in cfg:
			err = cfg["socketErrno"]
			raise OSError(err, os.strerror(err))
	def settimeout(self, t):
		pass
	def bind(self, addr):
		if cfg.get("bindSucceeds"):
			return
		err = cfg.get("bindErrno", 99)
		raise OSError(err, os.strerror(err))
	def connect(self, addr):
		cid = addr[0]
		cmap = cfg.get("connectErrnos") or {}
		outcome = cmap.get(str(cid), cmap.get(cid, 101))
		if outcome == "ok":
			return
		raise OSError(int(outcome), os.strerror(int(outcome)))
	def close(self):
		pass

def fake_ioctl(fd, req, buf, mutate_flag=False):
	if "ioctlErrno" in cfg:
		err = cfg["ioctlErrno"]
		raise OSError(err, os.strerror(err))
	cid = int(cfg.get("ioctlCid", 3))
	struct.pack_into("=I", buf, 0, cid)
	return 0

socket.socket = FakeSocket
fcntl.ioctl = fake_ioctl
sys.argv = script_argv
exec(compile(code, "chopin-check-vsock-loopback", "exec"), {"__name__": "__main__"})
`,
		);
		let pyShim = join(bin, "python3");
		let shimBody = `#!/bin/sh
if [ "\${1:-}" = "-I" ]; then
	printf 'yes\\n' > '${isolatedFlagFile}'
	shift
fi
if [ "\${1:-}" = "-" ]; then
	shift
fi
exec '${realPython3 ?? "/usr/bin/python3"}' -I '${harnessPy}' '${probeConfigFile}' '${root}' "$@"
`;
		await writeFile(pyShim, shimBody, { mode: 0o755 });
		envPath = `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`;
	}

	let args = opts.args ?? ["--root", root];
	let proc = Bun.spawn(["/bin/sh", guardScriptPath, ...args], {
		env: { PATH: envPath },
		stdout: "pipe",
		stderr: "pipe",
	});
	let [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);

	// Restore permissions on unreadable fixtures so afterAll rm succeeds cleanly.
	for (
		let p of [
			join(root, "etc", "modprobe.d", "chopin-vsock.conf"),
			join(root, "proc", "modules"),
			join(root, "lib", "modules", release, "modules.builtin"),
			join(root, "proc", "config.gz"),
			join(root, "boot", `config-${release}`),
		]
	) {
		await chmod(p, 0o644).catch(() => {});
	}

	let sawIsolatedFlag = await readFile(isolatedFlagFile, "utf8")
		.then((s) => s.trim() === "yes")
		.catch(() => false);
	return { code, stdout, stderr, sawIsolatedFlag };
}

describe.skipIf(process.platform === "win32")("prepare-guest.sh vsock loopback guard", () => {
	test("prepare-guest.sh and the installed guard pass sh -n and wire ExecStartPre on both vsock units", async () => {
		for (let path of [prepareGuestPath, guardScriptPath]) {
			let proc = Bun.spawn(["/bin/sh", "-n", path], { stdout: "pipe", stderr: "pipe" });
			let [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
			expect(code, stderr).toBe(0);
		}
		expect(prepareGuestSource).toContain(
			"chmod 0755 /usr/local/libexec/chopin-check-vsock-loopback.tmp",
		);
		expect(prepareGuestSource).toContain("\n/usr/local/libexec/chopin-check-vsock-loopback\n");
		expect(guestAgentUnit).toContain("ExecStartPre=/usr/local/libexec/chopin-check-vsock-loopback");
		expect(launcherVsockSocket).toContain(
			"ExecStartPre=/usr/local/libexec/chopin-check-vsock-loopback",
		);
		// Monolithic kernels without /proc/modules must not fail prepare-guest's unload check before the guard runs.
		expect(prepareGuestSource).toContain(
			"if [ -r /proc/modules ] && grep -q '^vsock_loopback ' /proc/modules; then",
		);
	});

	test("passes on safe kernels (CID 3 guest, Azure VMADDR_CID_ANY host, monolithic CONFIG_MODULES=n, and non-vsock build host)", async () => {
		let guest = await runGuard();
		expect(guest.code, guest.stderr).toBe(0);
		expect(guest.sawIsolatedFlag).toBe(true);

		let azureHost = await runGuard({
			probe: { bindErrno: 99, connectErrnos: { 1: 101 }, ioctlCid: 0xffffffff },
		});
		expect(azureHost.code, azureHost.stderr).toBe(0);

		let monolithic = await runGuard({
			procModules: null,
			modulesBuiltin: null,
			bootConfig: null,
			procConfigGz: null,
		});
		expect(monolithic.code, monolithic.stderr).toBe(0);

		let noVsockBuildVm = await runGuard({
			devVsock: false,
			probe: { socketErrno: 97 }, // EAFNOSUPPORT
		});
		expect(noVsockBuildVm.code, noVsockBuildVm.stderr).toBe(0);
	});

	test("refuses static indicators of modular or built-in vsock_loopback", async () => {
		let loaded = await runGuard({
			procModules: "vsock_loopback 16384 0 - Live 0x0\n",
		});
		expect(loaded.code).toBe(1);
		expect(loaded.stderr).toContain("/proc/modules");

		let sysfs = await runGuard({ sysModuleExists: true });
		expect(sysfs.code).toBe(1);
		expect(sysfs.stderr).toContain("/sys/module/vsock_loopback");

		let builtinKo = await runGuard({
			modulesBuiltin: "kernel/net/vmw_vsock/vsock_loopback.ko\n",
		});
		expect(builtinKo.code).toBe(1);
		expect(builtinKo.stderr).toContain("modules.builtin");

		let builtinZst = await runGuard({
			modulesBuiltin: "kernel/net/vmw_vsock/vsock_loopback.ko.zst\n",
		});
		expect(builtinZst.code).toBe(1);
		expect(builtinZst.stderr).toContain("modules.builtin");

		let bootCfgBuiltin = await runGuard({
			bootConfig: "CONFIG_VSOCKETS=y\nCONFIG_VSOCKETS_LOOPBACK=y\n",
		});
		expect(bootCfgBuiltin.code).toBe(1);
		expect(bootCfgBuiltin.stderr).toContain("CONFIG_VSOCKETS_LOOPBACK=y");

		let procCfgBuiltin = await runGuard({
			procConfigGz: gzipSync("CONFIG_VSOCKETS=y\nCONFIG_VSOCKETS_LOOPBACK=y\n"),
		});
		expect(procCfgBuiltin.code).toBe(1);
		expect(procCfgBuiltin.stderr).toContain("/proc/config.gz");

		// Modular config (=m) remains allowed when unloaded and blocked by modprobe.d.
		let bootCfgModular = await runGuard({
			bootConfig: "CONFIG_VSOCKETS=m\nCONFIG_VSOCKETS_LOOPBACK=m\n",
			procConfigGz: gzipSync("CONFIG_VSOCKETS=m\nCONFIG_VSOCKETS_LOOPBACK=m\n"),
		});
		expect(bootCfgModular.code, bootCfgModular.stderr).toBe(0);
	});

	test("refuses built-in CONFIG_VSOCKETS_LOOPBACK=y on a stripped custom kernel via live AF_VSOCK probe", async () => {
		let bindOk = await runGuard({
			procModules: null,
			modulesBuiltin: null,
			bootConfig: null,
			procConfigGz: null,
			probe: { bindSucceeds: true },
		});
		expect(bindOk.code).toBe(1);
		expect(bindOk.stderr).toContain("bind(VMADDR_CID_LOCAL) succeeded");

		let connectCid1Ok = await runGuard({
			procModules: null,
			probe: { bindErrno: 99, connectErrnos: { 1: "ok", 3: 101 } },
		});
		expect(connectCid1Ok.code).toBe(1);
		expect(connectCid1Ok.stderr).toContain("connect(VMADDR_CID_LOCAL=1) succeeded");

		let connectCid1Refused = await runGuard({
			procModules: null,
			probe: { bindErrno: 99, connectErrnos: { 1: 111, 3: 101 } }, // ECONNREFUSED => transport_local active
		});
		expect(connectCid1Refused.code).toBe(1);
		expect(connectCid1Refused.stderr).toContain("VMADDR_CID_LOCAL=1");

		let connectGuestCidReset = await runGuard({
			procModules: null,
			probe: { bindErrno: 99, connectErrnos: { 1: 101, 3: 104 }, ioctlCid: 3 }, // ECONNRESET on guest CID 3
		});
		expect(connectGuestCidReset.code).toBe(1);
		expect(connectGuestCidReset.stderr).toContain("local_cid=3");
	});

	test("refuses post-probe module autoload and fails closed on missing rule, unreadable metadata, missing python3, or unexpected errors", async () => {
		let autoloaded = await runGuard({
			probe: {
				mutateAfterOpen: { procModules: "vsock_loopback 16384 0 - Live 0x0\n" },
			},
		});
		expect(autoloaded.code).toBe(1);
		expect(autoloaded.stderr).toContain("/proc/modules");

		let autoloadedSysfs = await runGuard({
			probe: { mutateAfterOpen: { createSysModule: true } },
		});
		expect(autoloadedSysfs.code).toBe(1);
		expect(autoloadedSysfs.stderr).toContain("/sys/module/vsock_loopback");

		let missingRule = await runGuard({ modprobeConf: null });
		expect(missingRule.code).toBe(1);
		expect(missingRule.stderr).toContain("chopin-vsock.conf");

		let tamperedRule = await runGuard({ modprobeConf: "# comment only\n" });
		expect(tamperedRule.code).toBe(1);
		expect(tamperedRule.stderr).toContain("install vsock_loopback /bin/false");

		let corruptGz = await runGuard({ procConfigGz: new Uint8Array([0x00, 0x01, 0x02]) });
		expect(corruptGz.code).toBe(1);
		expect(corruptGz.stderr).toContain("/proc/config.gz");

		let noPython = await runGuard({ omitPython3: true });
		expect(noPython.code).toBe(1);
		expect(noPython.stderr).toContain("python3");

		let afUnsupportedWithDev = await runGuard({
			devVsock: true,
			probe: { socketErrno: 97 }, // EAFNOSUPPORT despite /dev/vsock
		});
		expect(afUnsupportedWithDev.code).toBe(1);
		expect(afUnsupportedWithDev.stderr).toContain("/dev/vsock exists");

		let unexpectedBindErrno = await runGuard({
			probe: { bindErrno: 1 }, // EPERM
		});
		expect(unexpectedBindErrno.code).toBe(1);
		expect(unexpectedBindErrno.stderr).toContain("bind(CID_LOCAL)");

		let ioctlFailed = await runGuard({
			devVsock: true,
			probe: { ioctlErrno: 25 }, // ENOTTY
		});
		expect(ioctlFailed.code).toBe(1);
		expect(ioctlFailed.stderr).toContain("failed to read local vsock CID");

		let badArgs = await runGuard({ args: ["--unexpected"] });
		expect(badArgs.code).toBe(2);
		expect(badArgs.stderr).toContain("usage:");

		if (typeof process.getuid === "function" && process.getuid() !== 0) {
			let unreadableMods = await runGuard({ procModulesUnreadable: true });
			expect(unreadableMods.code).toBe(1);
			expect(unreadableMods.stderr).toContain("/proc/modules");

			let unreadableBuiltin = await runGuard({
				modulesBuiltin: "kernel/net/vmw_vsock/vsock.ko\n",
				modulesBuiltinUnreadable: true,
			});
			expect(unreadableBuiltin.code).toBe(1);
			expect(unreadableBuiltin.stderr).toContain("modules.builtin");

			let unreadableBootCfg = await runGuard({
				bootConfig: "CONFIG_VSOCKETS_LOOPBACK=m\n",
				bootConfigUnreadable: true,
			});
			expect(unreadableBootCfg.code).toBe(1);
			expect(unreadableBootCfg.stderr).toContain("not readable");

			let unreadableProcCfg = await runGuard({
				procConfigGz: gzipSync("CONFIG_VSOCKETS_LOOPBACK=m\n"),
				procConfigGzUnreadable: true,
			});
			expect(unreadableProcCfg.code).toBe(1);
			expect(unreadableProcCfg.stderr).toContain("/proc/config.gz");
		}
	});

	if (process.platform === "linux" && realPython3) {
		test("passes against the host Linux kernel when vsock_loopback is not loaded and verifies units with systemd-analyze", async () => {
			// Skip the real-kernel probe only if the CI host itself unexpectedly loaded vsock_loopback.
			let procMods = await readFile("/proc/modules", "utf8").catch(() => "");
			if (!/^vsock_loopback /m.test(procMods)) {
				let liveDir = join(scratch, "live-kernel-root");
				await mkdir(join(liveDir, "etc", "modprobe.d"), { recursive: true });
				await writeFile(
					join(liveDir, "etc", "modprobe.d", "chopin-vsock.conf"),
					"install vsock_loopback /bin/false\n",
				);
				for (let entry of ["proc", "sys", "lib", "boot", "dev"]) {
					await symlink(`/${entry}`, join(liveDir, entry));
				}
				let proc = Bun.spawn(["/bin/sh", guardScriptPath, "--root", liveDir], {
					stdout: "pipe",
					stderr: "pipe",
				});
				let [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
				expect(code, stderr).toBe(0);
			}

			let systemdAnalyze = Bun.which("systemd-analyze");
			if (systemdAnalyze) {
				let unitsDir = join(scratch, "systemd-units");
				await mkdir(unitsDir, { recursive: true });
				await writeFile(
					join(unitsDir, "chopin-guest-agent.service"),
					guestAgentUnit
						.replace(/\/usr\/local\/libexec\/chopin-check-vsock-loopback/g, guardScriptPath)
						.replace(/\/usr\/sbin\/qemu-ga/, "/bin/true"),
				);
				await writeFile(
					join(unitsDir, "chopin-launcher.service"),
					launcherUnit.replace(/\/opt\/chopin\/node\/bin\/node/, "/bin/true"),
				);
				await writeFile(
					join(unitsDir, "chopin-launcher-vsock.socket"),
					launcherVsockSocket.replace(
						/\/usr\/local\/libexec\/chopin-check-vsock-loopback/g,
						guardScriptPath,
					),
				);
				await writeFile(
					join(unitsDir, "chopin-launcher-vsock.service"),
					launcherVsockService.replace(/\/usr\/lib\/systemd\/systemd-socket-proxyd/, "/bin/true"),
				);

				let verify = Bun.spawn(
					[
						systemdAnalyze,
						"verify",
						join(unitsDir, "chopin-guest-agent.service"),
						join(unitsDir, "chopin-launcher-vsock.socket"),
					],
					{ stdout: "pipe", stderr: "pipe" },
				);
				let [stderr, code] = await Promise.all([new Response(verify.stderr).text(), verify.exited]);
				// Filter out unrelated host unit warnings; none of our own units may warn or error.
				let ownIssues = stderr
					.split("\n")
					.filter((line) => line.includes("chopin-") || line.includes("cycle"));
				expect(ownIssues, stderr).toEqual([]);
				// systemd-analyze verify exits 0 when no errors exist in the checked units.
				expect(code, stderr).toBe(0);
			}
		});
	}
});
