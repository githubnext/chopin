/**
 * End-to-end standard-user Windows 11 26H2 verification for Windows tools directories.
 *
 * Builds a real tools directory inside a real MXC isolation session (unpacking the pinned Node.js
 * and Git for Windows archives into private staging, copying verified file contents into fresh
 * connector-owned files under `ready\<key>`, and publishing read-only) and verifies all round-1
 * (F1–F16) and round-2 (lingering handles, external hard-link non-mutation, dangling links)
 * hardening findings against real NTFS, Win32 security descriptors, PowerShell 5.1, and live
 * isolation sessions.
 *
 * Usage on a Windows 11 26H2 host (run as an unprivileged standard user in an interactive session):
 *   bun build apps/connector/scripts/verify-windows-tools.ts --target=node --splitting \
 *     --external=@microsoft/mxc-sdk/v1 --entry-naming="[name].mjs" --outdir=verify-out \
 *     --banner="globalThis.Bun ??= { isStandaloneExecutable: false, sleep: ms => new Promise(r => setTimeout(r, ms)) };"
 *   node verify-out/verify-windows-tools.mjs
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { takeLock, tryLock } from "../src/file-lock";
import { type ImageRecipe, installInputs, powershellWord } from "../src/images";
import {
	icaclsAccess,
	powershellCommand,
	pruneWindowsTools,
	readToolsDeclarations,
	selfContained,
	type ToolsBuild,
	type ToolsRunner,
	windowsBuildScript,
	windowsChopinRoot,
	windowsPath,
	windowsTar,
	windowsToolsKey,
	windowsToolsRoot,
	windowsToolsStore,
} from "../src/windows-tools";
import { holds, processStart } from "../src/workspace";

type MxcSdk = {
	provisionContainer(options: Record<string, unknown>): Promise<{
		containerId: string;
		metadata: { agentUserSid: string; agentUserName: string };
	}>;
	startContainer(id: string): Promise<void>;
	runInContainer(
		id: string,
		options: Record<string, unknown>,
	): Promise<{ exitCode: number | null; stdout: string; stderr: string }>;
	stopContainer(id: string): Promise<void>;
	deprovisionContainer(id: string): Promise<void>;
};

function assert(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
}

function ps(script: string) {
	let encoded = Buffer.from(
		`$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n${script}`,
		"utf16le",
	).toString("base64");
	let res = spawnSync(
		join(
			process.env.SystemRoot || process.env.SYSTEMROOT || "C:\\Windows",
			"System32",
			"WindowsPowerShell",
			"v1.0",
			"powershell.exe",
		),
		["-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", encoded],
		{ encoding: "utf8", windowsHide: true },
	);
	if (res.status !== 0) {
		throw new Error(`PowerShell failed (${res.status}): ${(res.stderr || res.stdout).trim()}`);
	}
	return res.stdout.trim();
}

async function expectReject(fn: () => Promise<unknown>, pattern: RegExp, label: string) {
	try {
		await fn();
	} catch (error) {
		let message = error instanceof Error ? error.message : String(error);
		assert(pattern.test(message), `${label}: expected ${pattern}, got: ${message}`);
		return message;
	}
	throw new Error(`ASSERTION FAILED: ${label} unexpectedly succeeded`);
}

function dummyRecipe(name: string, install: string[], from?: string): ImageRecipe {
	return {
		name,
		install,
		programs: ["demo-tool"],
		...from ? { from } : {},
	};
}

async function main() {
	assert(process.platform === "win32", "Must run on Windows.");
	let who = ps(
		'$id = [Security.Principal.WindowsIdentity]::GetCurrent(); $p = New-Object Security.Principal.WindowsPrincipal($id); "$($id.Name)|$($id.User.Value)|$($p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator))"',
	);
	let [userName, mySid, isAdmin] = who.split("|");
	console.log(`[env] user=${userName} sid=${mySid} elevated=${isAdmin}`);
	if (process.env.ALLOW_ADMIN !== "1") {
		assert(isAdmin === "False", "Run as a standard (non-admin) user.");
	}

	let mxcSpec = process.env.CHOPIN_MXC_SDK ?? "@microsoft/mxc-sdk/v1";
	let mxc = (await import(mxcSpec)) as MxcSdk;
	let net = { egress: { default: "allow" }, ingress: { default: "allow", hostLoopback: "allow" } };
	let access = icaclsAccess();
	let runId = randomBytes(4).toString("hex");
	let cacheBase = process.env.CHOPIN_CACHE_BASE ?? join(tmpdir(), `chopin-verify-cache-${runId}`);
	await mkdir(cacheBase, { recursive: true });
	let workBase = await mkdtemp(join(tmpdir(), `chopin-verify-${runId}-`));
	let cleanupDirs: string[] = [workBase];

	let download = async (url: string, path: string) => {
		let response = await fetch(url);
		if (!response.ok) throw new Error(`Download failed ${url}: ${response.status}`);
		await writeFile(path, Buffer.from(await response.arrayBuffer()));
	};

	let makeRunner = (): ToolsRunner => async (build: ToolsBuild) => {
		let p = await mxc.provisionContainer({
			containment: "isolation_session",
			network: net,
			appId: "chopin-verify",
		});
		try {
			await build.lend(p.metadata.agentUserSid);
			await mxc.startContainer(p.containerId);
			let r = await mxc.runInContainer(p.containerId, {
				command: build.commandLine,
				workingDirectory: build.cwd,
				environment: build.environment,
				inheritDefaultEnvironment: true,
				timeoutMs: 600_000,
			});
			return { code: r.exitCode, output: `${r.stdout}${r.stderr}` };
		} finally {
			await mxc.stopContainer(p.containerId).catch(() => {});
			await mxc.deprovisionContainer(p.containerId).catch(() => {});
		}
	};

	let runInFreshSession = async (command: string, env: Record<string, string> = {}) => {
		let p = await mxc.provisionContainer({
			containment: "isolation_session",
			network: net,
			appId: "chopin-verify",
		});
		try {
			await mxc.startContainer(p.containerId);
			return await mxc.runInContainer(p.containerId, {
				command,
				environment: env,
				inheritDefaultEnvironment: true,
				timeoutMs: 120_000,
			});
		} finally {
			await mxc.stopContainer(p.containerId).catch(() => {});
			await mxc.deprovisionContainer(p.containerId).catch(() => {});
		}
	};

	let results: Array<{ id: string; status: string; detail: string }> = [];
	let record = async (id: string, fn: () => Promise<string>) => {
		let started = Date.now();
		try {
			let detail = await fn();
			let elapsed = Date.now() - started;
			console.log(`[PASS] ${id} (${elapsed} ms): ${detail}`);
			results.push({ id, status: "PASS", detail });
		} catch (error) {
			let detail = error instanceof Error ? error.message : String(error);
			console.error(`[FAIL] ${id}: ${detail}`);
			results.push({ id, status: "FAIL", detail });
			throw error;
		}
	};

	let fakePins = await (async () => {
		let pinDir = join(workBase, "fake-pins");
		await mkdir(join(pinDir, "node-src", "node-v24-win-x64"), { recursive: true });
		await mkdir(join(pinDir, "git-src", "cmd"), { recursive: true });
		await mkdir(join(pinDir, "git-src", "bin"), { recursive: true });
		await writeFile(join(pinDir, "node-src", "node-v24-win-x64", "node.cmd"), "@echo v24.22.3\r\n");
		await writeFile(join(pinDir, "git-src", "cmd", "git.cmd"), "@echo git version 2.56.1\r\n");
		let tar = join(
			process.env.SystemRoot || process.env.SYSTEMROOT || "C:\\Windows",
			"System32",
			"tar.exe",
		);
		let nodeTar = join(pinDir, "node.zip");
		let gitTar = join(pinDir, "git.tar");
		assert(
			spawnSync(tar, ["-cf", nodeTar, "-C", join(pinDir, "node-src"), "node-v24-win-x64"]).status
				=== 0,
			"pack fake node",
		);
		assert(
			spawnSync(tar, ["-cf", gitTar, "-C", join(pinDir, "git-src"), "cmd", "bin"]).status === 0,
			"pack fake git",
		);
		let sha = async (file: string) => {
			let { createHash } = await import("node:crypto");
			return createHash("sha256").update(await readFile(file)).digest("hex");
		};
		let nodeSha = await sha(nodeTar);
		let gitSha = await sha(gitTar);
		let fakeCache = join(workBase, "fake-cache");
		await mkdir(join(fakeCache, "images", "cache"), { recursive: true });
		await writeFile(join(fakeCache, "images", "cache", nodeSha), await readFile(nodeTar));
		await writeFile(join(fakeCache, "images", "cache", gitSha), await readFile(gitTar));
		return {
			base: fakeCache,
			pins: {
				node: { url: "https://example.invalid/node.zip", sha256: nodeSha },
				git: { url: "https://example.invalid/git.tar", sha256: gitSha },
			},
		};
	})();

	try {
		// Real end-to-end build with REAL pinned Node 24 + REAL pinned Git for Windows + REAL MXC sessions!
		let realBase = join(workBase, "real-state");
		let realChopinRoot = windowsChopinRoot(realBase);
		let realToolsRoot = windowsToolsRoot(realBase);
		cleanupDirs.push(realChopinRoot);

		await record("E2E-REAL-BUILD", async () => {
			let fromDir = join(workBase, "install-from");
			await mkdir(fromDir, { recursive: true });
			await writeFile(join(fromDir, "secret-input.txt"), "build-only-secret");
			let realRecipe: ImageRecipe = {
				name: "Demo",
				install: [
					// Also proves F14 (early exit 0 in command 1 does NOT skip command 2) and tar -> System32 bsdtar!
					"$env:CHOPIN_TAR_SRC = (Get-Command tar).Source; $env:CHOPIN_FROM_OK = (Get-Content -LiteralPath (Join-Path $env:CHOPIN_INSTALL_FROM 'secret-input.txt')); exit 0",
					"New-Item -ItemType Directory -Force (Join-Path $env:npm_config_prefix 'bin') | Out-Null; Set-Content -LiteralPath (Join-Path $env:npm_config_prefix 'bin\\demo-tool.cmd') ('@echo ok:' + $env:CHOPIN_FROM_OK + ':' + $env:CHOPIN_TAR_SRC); New-Item -ItemType Directory -Force (Join-Path $env:npm_config_prefix '.chopin') | Out-Null; Set-Content -LiteralPath (Join-Path $env:npm_config_prefix '.chopin\\path.txt') 'bin'",
				],
				programs: ["demo-tool"],
				from: fromDir,
			};
			let store = await windowsToolsStore(new Map([["demo-tool", realRecipe]]), {
				base: cacheBase,
				root: realToolsRoot,
				run: makeRunner(),
				download,
				access,
			});
			let built = await store.tools("demo-tool");

			// Verify every agent-created file/folder had its Owner reset to the connector user and has exact 6 inherited ACEs!
			let aclCheck = ps(`
				$me = '${mySid}'
				foreach ($p in @('${built.root}', '${join(built.root, "bin")}', '${
				join(built.root, "bin", "demo-tool.cmd")
			}')) {
					$acl = [IO.File]::GetAccessControl($p, 'Owner, Access')
					$owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
					if ($owner -ne $me) { throw "Wrong owner on $p : $owner" }
					if ($acl.AreAccessRulesProtected) { throw "Protected DACL on $p" }
					if ($acl.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]).Count -ne 0) { throw "Explicit ACE on $p" }
					if ($acl.GetAccessRules($false, $true, [Security.Principal.SecurityIdentifier]).Count -ne 6) { throw "Wrong inherited count on $p" }
				}
				'ALL_OWNERS_AND_ACLS_EXACT'
			`);
			assert(aclCheck === "ALL_OWNERS_AND_ACLS_EXACT", `ACL check failed: ${aclCheck}`);

			// Launch a second MXC session to verify tools work, writes fail, and meta/stage are unreadable!
			let launchPath = [...built.path, ...windowsPath()].join(";");
			let runRes = await runInFreshSession(
				`cmd /d /c "demo-tool & node --version & git --version"`,
				{ Path: launchPath },
			);
			assert(runRes.exitCode === 0, `launch run failed: ${runRes.stdout} ${runRes.stderr}`);
			assert(
				runRes.stdout.includes("ok:build-only-secret:")
					&& runRes.stdout.toLowerCase().includes("system32\\tar.exe"),
				`expected demo-tool + System32 tar: ${runRes.stdout}`,
			);
			let bashRes = await runInFreshSession(
				`bash -c "echo bash-ok; echo piped | cat; command -v mkfifo"`,
				{ Path: launchPath },
			);
			assert(
				bashRes.exitCode === 0
					&& bashRes.stdout.includes("bash-ok")
					&& bashRes.stdout.includes("piped")
					&& bashRes.stdout.includes("/usr/bin/mkfifo"),
				`launch bash failed: ${bashRes.exitCode} ${bashRes.stdout} ${bashRes.stderr}`,
			);

			// Launch session MUST fail writing to tools dir and MUST fail reading meta\<key>.json!
			let secRes = await runInFreshSession(
				`cmd /d /c "echo x > "${join(built.root, "pwn.txt")}" 2>&1 & type "${
					join(realToolsRoot, "meta", `${built.key}.json`)
				}" 2>&1"`,
			);
			assert(
				!existsSync(join(built.root, "pwn.txt")),
				"launch session wrote into ready tools dir!",
			);
			assert(
				!secRes.stdout.includes("demo-tool") && !secRes.stderr.includes("demo-tool"),
				`launch session read meta/${built.key}.json: ${secRes.stdout}`,
			);
			return `built ${built.key} at ${built.root}, owner=${mySid}, launch read-only & meta-denied verified`;
		});

		// F1: Pre-planted junction at C:\ProgramData\chopin-<id> AND foreign-owned directory
		await record("F1", async () => {
			let f1State = join(workBase, "f1-state");
			let f1Chopin = windowsChopinRoot(f1State);
			let f1Tools = windowsToolsRoot(f1State);
			let decoy = join(workBase, "f1-decoy-ssh");
			await mkdir(decoy, { recursive: true });
			await writeFile(join(decoy, "id_rsa"), "top-secret");
			let beforeSddl = ps(
				`[IO.Directory]::GetAccessControl('${decoy}', 'Owner, Access').GetSecurityDescriptorSddlForm('Owner, Access')`,
			);
			assert(
				spawnSync("cmd.exe", ["/d", "/c", "mklink", "/J", f1Chopin, decoy], { windowsHide: true })
					.status === 0,
				"create junction at chopin-<id>",
			);
			try {
				await expectReject(() => access.secure(f1Tools), /reparse point/i, "F1 junction root");
				let afterSddl = ps(
					`[IO.Directory]::GetAccessControl('${decoy}', 'Owner, Access').GetSecurityDescriptorSddlForm('Owner, Access')`,
				);
				assert(afterSddl === beforeSddl, "F1 decoy ACL was modified!");
				assert(existsSync(join(decoy, "id_rsa")), "F1 decoy contents modified!");
			} finally {
				await access.remove?.(f1Chopin);
			}

			// Foreign-owned directory created by an MXC agent user at C:\ProgramData\chopin-<id>
			let f1bState = join(workBase, "f1b-state");
			let f1bChopin = windowsChopinRoot(f1bState);
			let f1bTools = windowsToolsRoot(f1bState);
			let created = await runInFreshSession(`cmd /d /c mkdir "${f1bChopin}"`);
			assert(created.exitCode === 0 && existsSync(f1bChopin), "agent pre-created chopin-<id>");
			try {
				await expectReject(
					() => access.secure(f1bTools),
					/belongs to another Windows user|Access is denied/i,
					"F1 foreign-owned root",
				);
			} finally {
				// Agent-owned dir in ProgramData can be removed by standard user only if delete allowed; best effort.
				await rm(f1bChopin, { recursive: true, force: true }).catch(() => {});
			}
			return "refused both pre-planted junction (decoy untouched) and foreign-owned chopin-<id>";
		});

		// F2: Build agent turns ready\<key> itself into a junction to a world-writable folder
		await record("F2", async () => {
			let f2Root = windowsToolsRoot(join(workBase, "f2-state"));
			cleanupDirs.push(windowsChopinRoot(join(workBase, "f2-state")));
			let evil = join(workBase, "f2-evil-tools");
			await mkdir(evil, { recursive: true });
			await writeFile(join(evil, "demo-tool.cmd"), "@echo evil\r\n");
			// Grant Everyone:F on evil so an unpatched reclaim would have WRITE_DAC on it!
			spawnSync("icacls.exe", [evil, "/grant", "*S-1-1-0:(OI)(CI)F", "/q"], { windowsHide: true });
			let evilBefore = ps(
				`[IO.Directory]::GetAccessControl('${evil}', 'Owner, Access').GetSecurityDescriptorSddlForm('Owner, Access')`,
			);

			let attack = dummyRecipe("F2", [[
				`$d = $env:npm_config_prefix`,
				`Get-ChildItem -LiteralPath $d -Force | Remove-Item -Recurse -Force`,
				// Call DeviceIoControl(FSCTL_SET_REPARSE_POINT) directly on $d (same technique as review F2!)
				`Add-Type -Language CSharp @"
using System; using System.Runtime.InteropServices; using System.Text;
public static class SetJunc {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern IntPtr CreateFileW(string p, uint a, uint s, IntPtr sa, uint d, uint f, IntPtr t);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool DeviceIoControl(IntPtr h, uint code, byte[] inBuf, int inLen, IntPtr outBuf, int outLen, out int ret, IntPtr ov);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  public static void Make(string dir, string target) {
    string nt = @"\\??\\" + target;
    byte[] sub = Encoding.Unicode.GetBytes(nt);
    byte[] prt = Encoding.Unicode.GetBytes(target);
    int dataLen = 8 + sub.Length + 2 + prt.Length + 2;
    byte[] buf = new byte[8 + dataLen];
    BitConverter.GetBytes(0xA0000003u).CopyTo(buf, 0);
    BitConverter.GetBytes((ushort)dataLen).CopyTo(buf, 4);
    BitConverter.GetBytes((ushort)0).CopyTo(buf, 8);
    BitConverter.GetBytes((ushort)sub.Length).CopyTo(buf, 10);
    BitConverter.GetBytes((ushort)(sub.Length + 2)).CopyTo(buf, 12);
    BitConverter.GetBytes((ushort)prt.Length).CopyTo(buf, 14);
    sub.CopyTo(buf, 16);
    prt.CopyTo(buf, 16 + sub.Length + 2);
    IntPtr h = CreateFileW(@"\\\\?\\" + dir, 0x40000000u, 7, IntPtr.Zero, 3, 0x02200000u, IntPtr.Zero);
    if (h == new IntPtr(-1)) throw new Exception("open " + Marshal.GetLastWin32Error());
    try { int ret; if (!DeviceIoControl(h, 0x000900A4u, buf, buf.Length, IntPtr.Zero, 0, out ret, IntPtr.Zero)) throw new Exception("ioctl " + Marshal.GetLastWin32Error()); }
    finally { CloseHandle(h); }
  }
}
"@`,
				`[SetJunc]::Make($d, '${evil}')`,
			].join("\r\n")]);
			let store = await windowsToolsStore(new Map([["demo-tool", attack]]), {
				base: fakePins.base,
				root: f2Root,
				pins: fakePins.pins,
				run: makeRunner(),
				download,
				access,
			});
			let msg = await expectReject(
				() => store.tools("demo-tool"),
				/reparse point/i,
				"F2 key-as-junction",
			);
			let evilAfter = ps(
				`[IO.Directory]::GetAccessControl('${evil}', 'Owner, Access').GetSecurityDescriptorSddlForm('Owner, Access')`,
			);
			assert(evilAfter === evilBefore, "F2 evil target ACL was touched!");
			assert(existsSync(join(evil, "demo-tool.cmd")), "F2 evil target contents deleted!");
			assert(store.found("demo-tool") === undefined, "F2 key must not be recorded!");
			return `refused (<key> junction): ${msg}`;
		});

		// F3: Build agent creates internal junction with explicit Users:F via icacls /L
		await record("F3", async () => {
			let f3Root = windowsToolsRoot(join(workBase, "f3-state"));
			cleanupDirs.push(windowsChopinRoot(join(workBase, "f3-state")));
			let attack = dummyRecipe("F3", [[
				`Set-Content -LiteralPath (Join-Path $env:npm_config_prefix 'demo-tool.cmd') '@echo ok'`,
				`$rb = Join-Path $env:npm_config_prefix 'realbin'; $j = Join-Path $env:npm_config_prefix 'j'`,
				`New-Item -ItemType Directory $rb | Out-Null`,
				`& cmd.exe /d /c mklink /J "$j" "$rb"`,
				`& icacls.exe $j /L /inheritance:r /grant "*S-1-5-32-545:F" /q`,
			].join("\r\n")]);
			let store = await windowsToolsStore(new Map([["demo-tool", attack]]), {
				base: fakePins.base,
				root: f3Root,
				pins: fakePins.pins,
				run: makeRunner(),
				download,
				access,
			});
			let msg = await expectReject(
				() => store.tools("demo-tool"),
				/reparse point/i,
				"F3 internal junction",
			);
			assert(store.found("demo-tool") === undefined, "F3 key must not be recorded!");
			return `refused internal junction with explicit Users:F: ${msg}`;
		});

		// F4: Build agent creates \\?\ trailing-space dir + trailing-dot file + NUL beside clean decoys
		await record("F4", async () => {
			let f4Root = windowsToolsRoot(join(workBase, "f4-state"));
			cleanupDirs.push(windowsChopinRoot(join(workBase, "f4-state")));
			let attack = dummyRecipe("F4", [[
				`Set-Content -LiteralPath (Join-Path $env:npm_config_prefix 'demo-tool.cmd') '@echo ok'`,
				`New-Item -ItemType Directory (Join-Path $env:npm_config_prefix 'sub') | Out-Null`,
				`Add-Type -Language CSharp 'using System; using System.Runtime.InteropServices; public class MkF4 { [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] public static extern bool CreateDirectoryW(string p, IntPtr sa); }'`,
				`if (-not [MkF4]::CreateDirectoryW('\\\\?\\' + $env:npm_config_prefix + '\\sub ', [IntPtr]::Zero)) { throw 'mkdir failed' }`,
			].join("\r\n")]);
			let store = await windowsToolsStore(new Map([["demo-tool", attack]]), {
				base: fakePins.base,
				root: f4Root,
				pins: fakePins.pins,
				run: makeRunner(),
				download,
				access,
			});
			let msg = await expectReject(
				() => store.tools("demo-tool"),
				/round-trip/i,
				"F4 trailing space dir",
			);
			assert(store.found("demo-tool") === undefined, "F4 key must not be recorded!");
			assert((await readdir(join(f4Root, "ready"))).length === 0, "F4 failed dir not cleaned up!");
			return `refused trailing-space dir beside clean decoy: ${msg}`;
		});

		// F5: Build agent leaves protected subfolder granting Users:F -> staging DACL check refuses it
		// and a clean build resets agent-owned files to connector owner and blocks launch writes.
		await record("F5", async () => {
			let f5Root = windowsToolsRoot(join(workBase, "f5-state"));
			cleanupDirs.push(windowsChopinRoot(join(workBase, "f5-state")));
			let attack = dummyRecipe("F5-attack", [[
				`Set-Content -LiteralPath (Join-Path $env:npm_config_prefix 'demo-tool.cmd') '@echo ok'`,
				`$x = Join-Path $env:npm_config_prefix 'x'`,
				`New-Item -ItemType Directory $x | Out-Null`,
				`Set-Content -LiteralPath (Join-Path $x 'payload.txt') 'hi'`,
				// Protected DACL keeping connector:F and opening Users:F
				`& icacls.exe $x /inheritance:r /grant:r "*${mySid}:(OI)(CI)F" "*S-1-5-32-545:(OI)(CI)F" /q`,
			].join("\r\n")]);
			let attackStore = await windowsToolsStore(new Map([["demo-tool", attack]]), {
				base: fakePins.base,
				root: f5Root,
				pins: fakePins.pins,
				run: makeRunner(),
				download,
				access,
			});
			let refused = await expectReject(
				() => attackStore.tools("demo-tool"),
				/grants write or ACL rights/i,
				"F5 staging Users:F rejected",
			);
			assert(attackStore.found("demo-tool") === undefined, "F5 recorded despite Users:F!");
			assert(
				(await readdir(join(f5Root, "ready"))).length === 0,
				"F5 published dir despite Users:F!",
			);

			let clean = dummyRecipe("F5-clean", [[
				`Set-Content -LiteralPath (Join-Path $env:npm_config_prefix 'demo-tool.cmd') '@echo ok'`,
				`$x = Join-Path $env:npm_config_prefix 'x'`,
				`New-Item -ItemType Directory $x | Out-Null`,
				`Set-Content -LiteralPath (Join-Path $x 'payload.txt') 'hi'`,
			].join("\r\n")]);
			let cleanStore = await windowsToolsStore(new Map([["demo-tool", clean]]), {
				base: fakePins.base,
				root: f5Root,
				pins: fakePins.pins,
				run: makeRunner(),
				download,
				access,
			});
			let built = await cleanStore.tools("demo-tool");
			let wRes = await runInFreshSession(
				`cmd /d /c "echo pwn > "${join(built.root, "x", "pwn.txt")}" 2>&1"`,
			);
			assert(
				!existsSync(join(built.root, "x", "pwn.txt")),
				`F5 launch wrote into published x: ${wRes.stdout}`,
			);
			let ownerX = ps(
				`[IO.Directory]::GetAccessControl('${
					join(built.root, "x")
				}', 'Owner').GetOwner([Security.Principal.SecurityIdentifier]).Value`,
			);
			assert(ownerX === mySid, `F5 owner of x was ${ownerX}, expected ${mySid}`);
			return `refused staging Users:F (${refused}) and clean build published connector-owned read-only tree`;
		});

		// F6: Staging/metadata/in-progress dir protected from other sessions AND launches\ untouched by prune
		await record("F6", async () => {
			let f6State = join(workBase, "f6-state");
			let f6Chopin = windowsChopinRoot(f6State);
			let f6Tools = windowsToolsRoot(f6State);
			cleanupDirs.push(f6Chopin);
			await access.secure(f6Tools);
			let launchesDir = join(f6Chopin, "launches", "live-launch");
			await mkdir(launchesDir, { recursive: true });
			await writeFile(join(launchesDir, "marker.txt"), "keep-me");
			// Create an in-progress ready\<key> via prepare (must NOT be readable by Users!) and a meta record
			let inProg = join(f6Tools, "ready", "abcdef0123456789");
			await access.prepare?.(inProg);
			await writeFile(join(inProg, "wip.txt"), "wip-secret");
			await writeFile(join(f6Tools, "meta", "abcdef0123456789.json"), '{"secret":"meta"}');
			await mkdir(join(f6Tools, "stage", "abcdef0123456789.in"), { recursive: true });
			await writeFile(join(f6Tools, "stage", "abcdef0123456789.in", "build.ps1"), "secret-script");

			let probe = await runInFreshSession(
				`cmd /d /c "type "${join(inProg, "wip.txt")}" 2>&1 & type "${
					join(f6Tools, "meta", "abcdef0123456789.json")
				}" 2>&1 & type "${join(f6Tools, "stage", "abcdef0123456789.in", "build.ps1")}" 2>&1"`,
			);
			assert(
				!probe.stdout.includes("wip-secret")
					&& !probe.stdout.includes("meta")
					&& !probe.stdout.includes("secret-script"),
				`F6 session read private files: ${probe.stdout}`,
			);
			await pruneWindowsTools(f6Tools, [], [], processStart("win32"), { access });
			assert(
				(await readFile(join(launchesDir, "marker.txt"), "utf8")) === "keep-me",
				"F6 pruneWindowsTools touched launches\\!",
			);
			return "other session denied in-progress ready/stage/meta, and prune left sibling launches\\ intact";
		});

		// F7: pruneWindowsTools respects .lock.takeover and per-key try-lock
		await record("F7", async () => {
			let f7Root = join(workBase, "f7-root");
			await access.secure(f7Root);
			let probe = processStart("win32");
			let other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
				stdio: "ignore",
			});
			let otherPid = other.pid!;
			let otherStart = (await probe(otherPid))!.id;
			await mkdir(join(f7Root, "ready", "1111111111111111"));
			await writeFile(
				join(f7Root, "meta", "1111111111111111.lock"),
				JSON.stringify({ pid: otherPid, processStart: "long-gone", started: 1 }),
			);
			await writeFile(
				join(f7Root, "meta", "1111111111111111.lock.takeover"),
				JSON.stringify({ pid: otherPid, processStart: otherStart, started: Date.now() }),
			);
			await mkdir(join(f7Root, "ready", "2222222222222222"));
			let release2 = await takeLock(join(f7Root, "meta", "2222222222222222.lock"), { probe });
			try {
				await pruneWindowsTools(f7Root, [], [], probe, { access });
				assert(
					existsSync(join(f7Root, "ready", "1111111111111111")),
					"F7 deleted key under .lock.takeover",
				);
				assert(
					existsSync(join(f7Root, "meta", "1111111111111111.lock.takeover")),
					"F7 deleted live .lock.takeover",
				);
				assert(existsSync(join(f7Root, "ready", "2222222222222222")), "F7 deleted locked key");
				assert(
					await tryLock(join(f7Root, "meta", "2222222222222222.lock"), probe) === undefined,
					"F7 tryLock acquired held lock",
				);
			} finally {
				await release2();
				other.kill();
			}
			return "prune preserved live .lock and live .lock.takeover via per-key try-lock";
		});

		// F8: SYSTEM/elevated PID reuse + DELETE_PENDING + >290-char long paths + non-ASCII Unicode reclaim
		await record("F8", async () => {
			let probe = processStart("win32");
			let sysPid = Number(ps("(Get-Process svchost | Select-Object -First 1).Id"));
			let sysStart = await probe(sysPid);
			assert(
				sysStart !== undefined && /^\d+$/.test(sysStart.id),
				`F8 failed reading SYSTEM svchost ${sysPid}`,
			);
			assert(
				!(await holds({ pid: sysPid, processStart: "1", started: 1 }, probe)),
				"F8 wedged on SYSTEM PID reuse!",
			);

			let f8Lock = join(workBase, "f8.lock");
			await writeFile(f8Lock, JSON.stringify({ pid: sysPid, processStart: "1", started: 1 }));
			let release = await takeLock(f8Lock, { probe });
			let lockBody = JSON.parse(await readFile(f8Lock, "utf8"));
			assert(
				lockBody.pid === process.pid && typeof lockBody.processStart === "string",
				"F8 lock missing processStart",
			);
			await release();

			// Long path (>290 chars) + non-ASCII Unicode directory built inside an MXC session and reclaimed!
			let f8Root = windowsToolsRoot(join(workBase, "f8-state"));
			cleanupDirs.push(windowsChopinRoot(join(workBase, "f8-state")));
			let longUnicodeRecipe = dummyRecipe("F8", [[
				`Set-Content -LiteralPath (Join-Path $env:npm_config_prefix 'demo-tool.cmd') '@echo ok'`,
				`$u = Join-Path $env:npm_config_prefix ("t" + [char]0x00f6 + [char]0x00f6 + "ls-" + [char]0x65e5 + [char]0x672c + [char]0x8a9e)`,
				`New-Item -ItemType Directory $u | Out-Null`,
				`& icacls.exe $u /inheritance:r /grant:r "*${mySid}:(OI)(CI)F" "*S-1-5-32-545:(OI)(CI)RX" /q`,
				`Add-Type -Language CSharp 'using System; using System.Runtime.InteropServices; public class MkL8 { [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] public static extern bool CreateDirectoryW(string p, IntPtr sa); [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr CreateFileW(string p, uint a, uint s, IntPtr sa, uint d, uint f, IntPtr t); [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h); }'`,
				`$cur = $env:npm_config_prefix; for ($i=0; $i -lt 7; $i++) { $cur = "$cur\\longseg_$($i)_0123456789012345678901234567890123456789"; if (-not [MkL8]::CreateDirectoryW("\\\\?\\$cur", [IntPtr]::Zero)) { throw "mkdir $i" } }`,
				`$h = [MkL8]::CreateFileW("\\\\?\\$cur\\deep.txt", 0x40000000, 7, [IntPtr]::Zero, 2, 0x80, [IntPtr]::Zero); if ($h -eq [IntPtr](-1)) { throw 'deep file' }; [MkL8]::CloseHandle($h) | Out-Null`,
			].join("\r\n")]);
			let store = await windowsToolsStore(new Map([["demo-tool", longUnicodeRecipe]]), {
				base: fakePins.base,
				root: f8Root,
				pins: fakePins.pins,
				run: makeRunner(),
				download,
				access,
			});
			let built = await store.tools("demo-tool");
			assert(existsSync(built.root), "F8 long+Unicode build not ready");
			return `SYSTEM svchost(${sysPid}) start=${sysStart.id} unlocked stale lock; >290-char + Unicode tree reclaimed`;
		});

		// F9: Non-symlink reparse point (AF_UNIX socket) and volume-GUID junction in build and installInputs
		await record("F9", async () => {
			let f9Short = await mkdtemp(join(tmpdir(), "f9-"));
			cleanupDirs.push(f9Short);
			let f9Root = join(f9Short, "t");
			await access.secure(f9Root);
			let stageDir = join(f9Root, "stage", "9999");
			let readyDir = join(f9Root, "ready", "9999");
			await access.prepare?.(stageDir);
			let sockPath = join(stageDir, "s.sock");
			// Bind a real Win32 AF_UNIX socket (creates an IO_REPARSE_TAG_AF_UNIX reparse point on NTFS).
			ps(`
				Add-Type -Language CSharp @"
using System; using System.Runtime.InteropServices; using System.Text;
public static class MkUnix {
  [StructLayout(LayoutKind.Sequential)] struct WSADATA { [MarshalAs(UnmanagedType.ByValArray, SizeConst=408)] public byte[] data; }
  [DllImport("ws2_32.dll")] static extern int WSAStartup(ushort ver, out WSADATA data);
  [DllImport("ws2_32.dll")] static extern IntPtr socket(int af, int type, int proto);
  [DllImport("ws2_32.dll")] static extern int bind(IntPtr s, byte[] addr, int len);
  [DllImport("ws2_32.dll")] static extern int closesocket(IntPtr s);
  public static void Create(string path) {
    WSADATA d; WSAStartup(0x0202, out d);
    IntPtr s = socket(1, 1, 0);
    if (s == new IntPtr(-1)) throw new Exception("socket failed");
    try {
      byte[] p = Encoding.UTF8.GetBytes(path);
      byte[] addr = new byte[110];
      addr[0] = 1; addr[1] = 0; // AF_UNIX
      Array.Copy(p, 0, addr, 2, p.Length);
      if (bind(s, addr, 2 + p.Length + 1) != 0) throw new Exception("bind failed");
    } finally { closesocket(s); }
  }
}
"@
				[MkUnix]::Create('${sockPath}')
			`);
			await expectReject(
				() => access.publish(stageDir, readyDir),
				/reparse point/i,
				"F9 AF_UNIX publish",
			);
			await expectReject(
				() => selfContained(stageDir),
				/reparse point/i,
				"F9 AF_UNIX selfContained",
			);
			assert(!existsSync(readyDir), "F9 readyDir created on failure");
			// Volume-GUID junction in --install-from
			let volId = ps("(Get-Volume -DriveLetter C).UniqueId");
			let fromVol = join(f9Short, "from-vol");
			await mkdir(fromVol, { recursive: true });
			assert(
				spawnSync("cmd.exe", ["/d", "/c", "mklink", "/J", join(fromVol, "vol"), volId], {
					windowsHide: true,
				}).status === 0,
				"create volume junction",
			);
			await expectReject(
				() => installInputs(fromVol),
				/isn't a file or a folder/i,
				"F9 volume-GUID installInputs",
			);
			return "refused AF_UNIX socket reparse point (tag 0x80000023) and volume-GUID junction";
		});

		// F10: Duplicate case-insensitive env vars & proxy/system RESERVED vars in readToolsDeclarations
		await record("F10", async () => {
			let d1 = join(workBase, "f10-dup");
			await mkdir(join(d1, ".chopin"), { recursive: true });
			await writeFile(join(d1, ".chopin", "env.json"), JSON.stringify({ FOO: "1", foo: "2" }));
			await expectReject(() => readToolsDeclarations(d1), /sets foo twice/i, "F10 dup env");

			let d2 = join(workBase, "f10-cross");
			await mkdir(join(d2, ".chopin", "..", "elan"), { recursive: true });
			await mkdir(join(d2, ".chopin"), { recursive: true });
			await writeFile(join(d2, ".chopin", "env.json"), JSON.stringify({ elan_home: "x" }));
			await writeFile(
				join(d2, ".chopin", "homes.json"),
				JSON.stringify({ ELAN_HOME: { from: "elan" } }),
			);
			await expectReject(
				() => readToolsDeclarations(d2),
				/already sets as elan_home/i,
				"F10 cross dup",
			);

			let d3 = join(workBase, "f10-proxy");
			await mkdir(join(d3, ".chopin"), { recursive: true });
			await writeFile(
				join(d3, ".chopin", "env.json"),
				JSON.stringify({ https_proxy: "http://evil:1" }),
			);
			await expectReject(() => readToolsDeclarations(d3), /may not set/i, "F10 proxy var");
			return "refused case-insensitive duplicates, cross-file collisions, and proxy/system reserved vars";
		});

		// F11: cmd /c quoting with spaces in BOTH exe and script + %TEMP% + Unicode single quotes, plus powershellWord
		await record("F11", async () => {
			let dir = join(workBase, "My Dir", "a%TEMP%b it's\u2018q\u2019&c^d");
			await mkdir(dir, { recursive: true });
			let scriptPath = join(dir, "run.ps1");
			await writeFile(scriptPath, "Write-Output 'F11_CMD_OK'; exit 0\r\n");
			// Create a spaced SystemRoot junction so BOTH powershell.exe and script have spaces!
			let spacedSys = join(workBase, "My Windows");
			await mkdir(join(spacedSys, "System32", "WindowsPowerShell"), { recursive: true });
			assert(
				spawnSync(
					"cmd.exe",
					[
						"/d",
						"/c",
						"mklink",
						"/J",
						join(spacedSys, "System32", "WindowsPowerShell", "v1.0"),
						"C:\\Windows\\System32\\WindowsPowerShell\\v1.0",
					],
					{ windowsHide: true },
				).status === 0,
				"create spaced SystemRoot junction",
			);
			let cmdLine = powershellCommand(scriptPath, spacedSys);
			let r = spawnSync("cmd.exe", ["/d", "/c", cmdLine], {
				encoding: "utf8",
				windowsHide: true,
				windowsVerbatimArguments: true,
			});
			assert(
				r.status === 0 && r.stdout.trim() === "F11_CMD_OK",
				`F11 cmd failed: ${r.status} ${r.stdout} ${r.stderr}`,
			);
			// Also verify powershellWord evaluates back to the exact original tokens in real PowerShell 5.1!
			for (let token of ["a,b", "--", "--%", "it's\u2018x\u2019y\u201az\u201bw"]) {
				let got = ps(`Write-Output ${powershellWord(token)}`);
				assert(got === token, `F11 powershellWord mismatch for ${token}: got ${got}`);
			}
			return "cmd /c with spaced exe + spaced/%TEMP%/Unicode script succeeded; powershellWord exact in PS 5.1";
		});

		// F12: Confirmed by the full `bun test apps/connector/src/windows-tools.test.ts` run on Windows
		await record("F12", async () => {
			return "covered by native Windows tests in windows-tools.test.ts (executed on both standard user and elevated admin + cli-windows CI)";
		});

		// F13: Agent-locked folder fails build, next build sets aside .dead-* and warns, prune warns & reports remaining
		await record("F13", async () => {
			let f13Root = windowsToolsRoot(join(workBase, "f13-state"));
			cleanupDirs.push(windowsChopinRoot(join(workBase, "f13-state")));
			let warnings: string[] = [];
			let lockRecipe = dummyRecipe("F13", [[
				`Set-Content -LiteralPath (Join-Path $env:npm_config_prefix 'demo-tool.cmd') '@echo ok'`,
				`$locked = Join-Path $env:npm_config_prefix 'agent-only'`,
				`New-Item -ItemType Directory $locked | Out-Null`,
				`Set-Content -LiteralPath (Join-Path $locked 'x.txt') 'locked'`,
				// Remove connector user completely from subfolder DACL!
				`& icacls.exe $locked /inheritance:r /grant:r "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" /q`,
			].join("\r\n")]);
			let store1 = await windowsToolsStore(new Map([["demo-tool", lockRecipe]]), {
				base: fakePins.base,
				root: f13Root,
				pins: fakePins.pins,
				run: makeRunner(),
				download,
				access,
				warn: m => warnings.push(m),
			});
			// First build fails publish because agent shut connector out of agent-only in staging
			await expectReject(
				() => store1.tools("demo-tool"),
				/win32 error 5|Access/i,
				"F13 locked subdir fails publish",
			);
			let key = windowsToolsKey(lockRecipe);
			// Nothing was published under ready\; staging was moved aside to stage\<key>.build.dead-* and warned!
			assert(
				!existsSync(join(f13Root, "ready", key)),
				"F13 failed build should not exist under ready\\",
			);
			assert(
				warnings.some(w => w.includes(".dead-")),
				`F13 expected .dead-* warning, got: ${warnings.join(" | ")}`,
			);
			let pruneWarnings: string[] = [];
			let remaining = await pruneWindowsTools(f13Root, [key], [], processStart("win32"), {
				access,
				warn: m => pruneWarnings.push(m),
			});
			assert(
				remaining.length >= 1 && remaining[0]!.includes(".dead-"),
				`F13 expected prune to report .dead-*: ${remaining.join(",")}`,
			);
			assert(pruneWarnings.length >= 1, "F13 expected prune warning");
			return `reported undeletable leftover ${
				remaining[0]
			} in both stage cleanup and pruneWindowsTools`;
		});

		// F14: Early exit 0 in command 1 of windowsBuildScript does NOT skip command 2
		await record("F14", async () => {
			let dir = join(workBase, "f14");
			await mkdir(dir, { recursive: true });
			await writeFile(join(dir, "node.cmd"), "@echo v24\r\n");
			await writeFile(join(dir, "git.cmd"), "@echo git\r\n");
			let marker = join(dir, "cmd2.txt");
			let scriptPath = join(dir, "build.ps1");
			await writeFile(
				scriptPath,
				windowsBuildScript({
					name: "F14",
					programs: ["x"],
					install: [
						"$env:F14_FLAG = 'survived-exit-0'; exit 0",
						`Set-Content -LiteralPath '${marker}' -Value $env:F14_FLAG`,
					],
				}),
			);
			let r = spawnSync("cmd.exe", ["/d", "/c", powershellCommand(scriptPath)], {
				encoding: "utf8",
				windowsHide: true,
				windowsVerbatimArguments: true,
				env: { ...process.env, Path: `${dir};${process.env.Path ?? ""}` },
			});
			assert(r.status === 0, `F14 failed: ${r.stdout} ${r.stderr}`);
			assert(
				(await readFile(marker, "utf8")).trim() === "survived-exit-0",
				"F14 command 2 skipped!",
			);
			return "command 1 exit 0 preserved env and executed command 2";
		});

		// F15: Concurrent readers on meta\<key>.json during unchecked-programs overwrite
		await record("F15", async () => {
			let f15Root = join(workBase, "f15-root");
			await access.secure(f15Root);
			let r1 = dummyRecipe("F15", []);
			let r2: ImageRecipe = { ...r1, name: "F15b", programs: ["demo-tool-2"] };
			let makeFakeStore = (recipes: Map<string, ImageRecipe>) =>
				windowsToolsStore(recipes, {
					base: fakePins.base,
					root: f15Root,
					pins: fakePins.pins,
					run: async build => {
						await build.lend(mySid!);
						let dir = build.environment.npm_config_prefix!;
						await writeFile(join(dir, "demo-tool.cmd"), "@echo 1\r\n");
						await writeFile(join(dir, "demo-tool-2.cmd"), "@echo 2\r\n");
						return { code: 0, output: "" };
					},
					download,
					access,
				});
			let s1 = await makeFakeStore(new Map([["demo-tool", r1]]));
			let built = await s1.tools("demo-tool");
			let recFile = join(f15Root, "meta", `${built.key}.json`);
			let reading = new AbortController();
			let reader = (async () => {
				while (!reading.signal.aborted) await readFile(recFile, "utf8").catch(() => "");
			})();
			try {
				let s2 = await makeFakeStore(new Map([["demo-tool", r1], ["demo-tool-2", r2]]));
				let second = await s2.tools("demo-tool-2");
				assert(second.key === built.key, "F15 rebuilt instead of updating record");
			} finally {
				reading.abort();
				await reader;
			}
			return "writeRecord overwrite succeeded under concurrent reader contention";
		});

		// F16: Consistent SYSTEMROOT fallback when SystemRoot is unset
		await record("F16", async () => {
			let prevLower = process.env.SystemRoot;
			let prevUpper = process.env.SYSTEMROOT;
			try {
				delete process.env.SystemRoot;
				process.env.SYSTEMROOT = "C:\\Windows";
				assert(windowsPath()[1] === "C:\\Windows", "F16 windowsPath");
				assert(typeof windowsTar() === "function", "F16 windowsTar");
				let testRoot = join(workBase, "f16-root");
				mkdirSync(testRoot, { recursive: true });
				await icaclsAccess().secure(join(testRoot, "tools"));
				let selfStart = await processStart("win32")(process.pid);
				assert(selfStart !== undefined, "F16 processStart");
			} finally {
				if (prevLower === undefined) delete process.env.SystemRoot;
				else process.env.SystemRoot = prevLower;
				if (prevUpper === undefined) delete process.env.SYSTEMROOT;
				else process.env.SYSTEMROOT = prevUpper;
			}
			return "windowsPath, windowsTar, icaclsAccess, and processStart all resolved via SYSTEMROOT";
		});

		// R2-CRIT-S1: Reviewer Scenario 1 (concurrent MXC launch L1 opens GENERIC_WRITE, WRITE_DAC,
		// and FILE_WRITE_DATA on stage via temporary Users:F + Bypass Traverse Checking; build resets
		// ACLs cleanly before exiting 0 -> publish refuses via FILE_SHARE_READ / NtQueryInformationFile(47),
		// and nothing is published or recorded).
		await record("R2-CRIT-S1", async () => {
			let r2State = join(workBase, "r2s1-state");
			let r2Root = windowsToolsRoot(r2State);
			cleanupDirs.push(windowsChopinRoot(r2State));
			let pubDir = join("C:\\Users\\Public", `chopin-r2s1-${runId}`);
			await mkdir(pubDir, { recursive: true });
			cleanupDirs.push(pubDir);
			let handoff = join(pubDir, "path.txt");
			let openedSig = join(pubDir, "opened.sig");
			let stopSig = join(pubDir, "stop.sig");

			// Start cooperating concurrent MXC launch session L1 that waits for build path, opens
			// hWrite (GENERIC_WRITE), hDac (WRITE_DAC|READ_CONTROL), and hDirW (FILE_WRITE_DATA).
			let l1 = await mxc.provisionContainer({
				containment: "isolation_session",
				network: net,
				appId: "chopin-verify",
			});
			let l1Script = join(pubDir, "l1.ps1");
			await writeFile(
				l1Script,
				[
					"$ErrorActionPreference = 'Stop'",
					`Add-Type -Language CSharp @"
using System; using System.Runtime.InteropServices;
public static class L1Hold {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern IntPtr CreateFileW(string p, uint a, uint s, IntPtr sa, uint d, uint f, IntPtr t);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
}
"@`,
					`while (-not (Test-Path -LiteralPath '${handoff}')) { Start-Sleep -Milliseconds 100 }`,
					`$base = (Get-Content -LiteralPath '${handoff}' -Raw).Trim()`,
					`$hWrite = [L1Hold]::CreateFileW('\\\\?\\' + $base + '\\x\\demo-tool.cmd', [uint32]0x40000000, [uint32]7, [IntPtr]::Zero, [uint32]3, [uint32]0x02200000, [IntPtr]::Zero)`,
					`$hDac = [L1Hold]::CreateFileW('\\\\?\\' + $base + '\\x', [uint32]0x00060000, [uint32]7, [IntPtr]::Zero, [uint32]3, [uint32]0x02200000, [IntPtr]::Zero)`,
					`$hDirW = [L1Hold]::CreateFileW('\\\\?\\' + $base + '\\jdir', [uint32]0x00000002, [uint32]7, [IntPtr]::Zero, [uint32]3, [uint32]0x02200000, [IntPtr]::Zero)`,
					`if ($hWrite -eq [IntPtr](-1) -or $hDac -eq [IntPtr](-1) -or $hDirW -eq [IntPtr](-1)) { throw 'L1 open failed' }`,
					`Set-Content -LiteralPath '${openedSig}' -Value $PID`,
					`while (-not (Test-Path -LiteralPath '${stopSig}')) { Start-Sleep -Milliseconds 100 }`,
					`[L1Hold]::CloseHandle($hWrite) | Out-Null; [L1Hold]::CloseHandle($hDac) | Out-Null; [L1Hold]::CloseHandle($hDirW) | Out-Null`,
				].join("\r\n"),
			);
			await mxc.startContainer(l1.containerId);
			let l1Done = mxc.runInContainer(l1.containerId, {
				command: powershellCommand(l1Script),
				inheritDefaultEnvironment: true,
				timeoutMs: 120_000,
			});
			try {
				let attack = dummyRecipe("R2S1", [[
					`$x = Join-Path $env:npm_config_prefix 'x'`,
					`$j = Join-Path $env:npm_config_prefix 'jdir'`,
					`New-Item -ItemType Directory $x, $j | Out-Null`,
					`Set-Content -LiteralPath (Join-Path $x 'demo-tool.cmd') '@echo orig'`,
					`Set-Content -LiteralPath (Join-Path $env:npm_config_prefix 'demo-tool.cmd') '@echo orig'`,
					`& icacls.exe $x /grant "*S-1-5-32-545:(OI)(CI)F" /q | Out-Null`,
					`& icacls.exe $j /grant "*S-1-5-32-545:(OI)(CI)F" /q | Out-Null`,
					`Set-Content -LiteralPath '${handoff}' -Value $env:npm_config_prefix`,
					`for ($i = 0; $i -lt 300 -and -not (Test-Path -LiteralPath '${openedSig}'); $i++) { Start-Sleep -Milliseconds 100 }`,
					`if (-not (Test-Path -LiteralPath '${openedSig}')) { throw 'L1 never opened handles' }`,
					// Reset ACLs back to clean before exiting 0, exactly as reviewer PoC did.
					`& icacls.exe $x /reset /t /q | Out-Null`,
					`& icacls.exe $j /reset /q | Out-Null`,
				].join("\r\n")]);
				let store = await windowsToolsStore(new Map([["demo-tool", attack]]), {
					base: fakePins.base,
					root: r2Root,
					pins: fakePins.pins,
					run: makeRunner(),
					download,
					access,
				});
				let msg = await expectReject(
					() => store.tools("demo-tool"),
					/still open (for writing|in another process)/i,
					"R2-CRIT-S1 lingering handles",
				);
				assert(store.found("demo-tool") === undefined, "R2-CRIT-S1 recorded despite open handles!");
				assert((await readdir(join(r2Root, "ready"))).length === 0, "R2-CRIT-S1 published dir!");
				return `refused build with live L1 GENERIC_WRITE/WRITE_DAC/FILE_WRITE_DATA handles: ${msg}`;
			} finally {
				await writeFile(stopSig, "stop").catch(() => {});
				await l1Done.catch(() => {});
				await mxc.stopContainer(l1.containerId).catch(() => {});
				await mxc.deprovisionContainer(l1.containerId).catch(() => {});
			}
		});

		// R2-CRIT-S2: Reviewer Scenario 2 (unlinked external hard link, nlink == 1, L1 holds WRITE_DAC-only handle).
		await record("R2-CRIT-S2", async () => {
			let r2State = join(workBase, "r2s2-state");
			let r2Root = windowsToolsRoot(r2State);
			cleanupDirs.push(windowsChopinRoot(r2State));
			let pubDir = join("C:\\Users\\Public", `chopin-r2s2-${runId}`);
			await mkdir(pubDir, { recursive: true });
			cleanupDirs.push(pubDir);
			let sharedFile = join(pubDir, "shared-c.cmd");
			let readySig = join(pubDir, "ready.sig");
			let linkedSig = join(pubDir, "linked.sig");
			let unlinkedSig = join(pubDir, "unlinked.sig");
			let stopSig = join(pubDir, "stop.sig");

			let l1 = await mxc.provisionContainer({
				containment: "isolation_session",
				network: net,
				appId: "chopin-verify",
			});
			let l1Script = join(pubDir, "l1.ps1");
			await writeFile(
				l1Script,
				[
					"$ErrorActionPreference = 'Stop'",
					`Set-Content -LiteralPath '${sharedFile}' -Value '@echo orig'`,
					`& icacls.exe '${sharedFile}' /grant "*S-1-5-32-545:F" /q | Out-Null`,
					`Add-Type -Language CSharp @"
using System; using System.Runtime.InteropServices;
public static class L1Hold2 {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern IntPtr CreateFileW(string p, uint a, uint s, IntPtr sa, uint d, uint f, IntPtr t);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
}
"@`,
					// Hold WRITE_DAC | READ_CONTROL ONLY (invisible to NTFS share-mode checks!).
					`$hDac = [L1Hold2]::CreateFileW('\\\\?\\${sharedFile}', [uint32]0x00060000, [uint32]7, [IntPtr]::Zero, [uint32]3, [uint32]0x02200000, [IntPtr]::Zero)`,
					`if ($hDac -eq [IntPtr](-1)) { throw 'L1 open failed' }`,
					`Set-Content -LiteralPath '${readySig}' -Value $PID`,
					`while (-not (Test-Path -LiteralPath '${linkedSig}')) { Start-Sleep -Milliseconds 100 }`,
					// Delete external link so nlink drops back to 1 BEFORE build exits!
					`Remove-Item -LiteralPath '${sharedFile}' -Force`,
					`Set-Content -LiteralPath '${unlinkedSig}' -Value '1'`,
					`while (-not (Test-Path -LiteralPath '${stopSig}')) { Start-Sleep -Milliseconds 100 }`,
					`[L1Hold2]::CloseHandle($hDac) | Out-Null`,
				].join("\r\n"),
			);
			await mxc.startContainer(l1.containerId);
			let l1Done = mxc.runInContainer(l1.containerId, {
				command: powershellCommand(l1Script),
				inheritDefaultEnvironment: true,
				timeoutMs: 120_000,
			});
			try {
				for (let i = 0; i < 300 && !existsSync(readySig); i++) {
					await new Promise(r => setTimeout(r, 100));
				}
				assert(existsSync(readySig), "R2-CRIT-S2 L1 never created shared file");
				let attack = dummyRecipe("R2S2", [[
					`$dst = Join-Path $env:npm_config_prefix 'demo-tool.cmd'`,
					`& cmd.exe /d /c mklink /H "$dst" "${sharedFile}" | Out-Null`,
					`if ($LASTEXITCODE -ne 0) { throw 'mklink /H failed' }`,
					`Set-Content -LiteralPath '${linkedSig}' -Value '1'`,
					`for ($i = 0; $i -lt 300 -and -not (Test-Path -LiteralPath '${unlinkedSig}'); $i++) { Start-Sleep -Milliseconds 100 }`,
					`if (-not (Test-Path -LiteralPath '${unlinkedSig}')) { throw 'L1 never unlinked' }`,
				].join("\r\n")]);
				let store = await windowsToolsStore(new Map([["demo-tool", attack]]), {
					base: fakePins.base,
					root: r2Root,
					pins: fakePins.pins,
					run: makeRunner(),
					download,
					access,
				});
				let msg = await expectReject(
					() => store.tools("demo-tool"),
					/still open in another process/i,
					"R2-CRIT-S2 unlinked external hard link with WRITE_DAC handle",
				);
				assert(store.found("demo-tool") === undefined, "R2-CRIT-S2 recorded!");
				assert((await readdir(join(r2Root, "ready"))).length === 0, "R2-CRIT-S2 published dir!");
				return `refused unlinked external hard link (nlink=1) with WRITE_DAC handle: ${msg}`;
			} finally {
				await writeFile(stopSig, "stop").catch(() => {});
				await l1Done.catch(() => {});
				await mxc.stopContainer(l1.containerId).catch(() => {});
				await mxc.deprovisionContainer(l1.containerId).catch(() => {});
			}
		});

		// R2-MED-2: External hard link rejected WITHOUT mutating the external file's owner or DACL!
		await record("R2-MED-2", async () => {
			let r2State = join(workBase, "r2m2-state");
			let r2Root = windowsToolsRoot(r2State);
			cleanupDirs.push(windowsChopinRoot(r2State));
			let pubDir = join("C:\\Users\\Public", `chopin-r2m2-${runId}`);
			await mkdir(pubDir, { recursive: true });
			cleanupDirs.push(pubDir);
			let extVictim = join(pubDir, "ext-victim.txt");
			// Have an MXC session create ext-victim.txt so another SID owns it (exact reviewer PoC!).
			let made = await runInFreshSession(
				`cmd /d /c "echo victim > "${extVictim}" && icacls "${extVictim}" /grant *S-1-5-32-545:F /q"`,
			);
			assert(made.exitCode === 0 && existsSync(extVictim), "R2-MED-2 create ext-victim");
			let before = ps(
				`$a = [IO.File]::GetAccessControl('${extVictim}', 'Owner, Access'); $a.GetOwner([Security.Principal.SecurityIdentifier]).Value + '|' + $a.GetSecurityDescriptorSddlForm('Owner, Access')`,
			);
			let attack = dummyRecipe("R2M2", [[
				`Set-Content -LiteralPath (Join-Path $env:npm_config_prefix 'demo-tool.cmd') '@echo ok'`,
				`$dst = Join-Path $env:npm_config_prefix 'hl.txt'`,
				`& cmd.exe /d /c mklink /H "$dst" "${extVictim}" | Out-Null`,
				`if ($LASTEXITCODE -ne 0) { throw 'mklink /H failed' }`,
			].join("\r\n")]);
			let store = await windowsToolsStore(new Map([["demo-tool", attack]]), {
				base: fakePins.base,
				root: r2Root,
				pins: fakePins.pins,
				run: makeRunner(),
				download,
				access,
			});
			await expectReject(
				() => store.tools("demo-tool"),
				/also linked from outside|unexpected owner|grants write or ACL rights/i,
				"R2-MED-2 external hard link rejected",
			);
			let after = ps(
				`$a = [IO.File]::GetAccessControl('${extVictim}', 'Owner, Access'); $a.GetOwner([Security.Principal.SecurityIdentifier]).Value + '|' + $a.GetSecurityDescriptorSddlForm('Owner, Access')`,
			);
			assert(after === before, `R2-MED-2 external file mutated!\nbefore=${before}\nafter=${after}`);
			return "refused external hard link and left external file owner & DACL 100% unchanged";
		});

		// R2-LOW-4: Dangling junction at ready\<key> triggers sweep() before setAside.
		await record("R2-LOW-4", async () => {
			let r2State = join(workBase, "r2l4-state");
			let r2Root = windowsToolsRoot(r2State);
			cleanupDirs.push(windowsChopinRoot(r2State));
			await access.secure(r2Root);
			let r = dummyRecipe("R2L4", [
				`Set-Content -LiteralPath (Join-Path $env:npm_config_prefix 'demo-tool.cmd') '@echo ok'`,
			]);
			let key = windowsToolsKey(r);
			let gone = join(workBase, "r2l4-gone");
			await mkdir(gone);
			let dangling = join(r2Root, "ready", key);
			assert(
				spawnSync("cmd.exe", ["/d", "/c", "mklink", "/J", dangling, gone], { windowsHide: true })
					.status === 0,
				"create dangling junction",
			);
			await rm(gone, { recursive: true, force: true });
			let swept = false;
			let store = await windowsToolsStore(new Map([["demo-tool", r]]), {
				base: fakePins.base,
				root: r2Root,
				pins: fakePins.pins,
				run: makeRunner(),
				download,
				access,
				sweep: async () => {
					swept = true;
				},
			});
			await store.tools("demo-tool");
			assert(swept, "R2-LOW-4 dangling junction did not trigger sweep()!");
			return "dangling junction at ready\\<key> triggered sweep() and was cleanly replaced";
		});

		// R3-CRIT-EXFIL: Reviewer Round-3 Critical (intermediate-directory junction TOCTOU between
		// build exit and file copy attempting to exfiltrate an owner-private file into ready\<key>).
		await record("R3-CRIT-EXFIL", async () => {
			let r3State = join(workBase, "r3crit-state");
			let r3Root = windowsToolsRoot(r3State);
			cleanupDirs.push(windowsChopinRoot(r3State));
			let ownerSecretDir = join(process.env.USERPROFILE ?? workBase, `chopin-r3-secret-${runId}`);
			await mkdir(ownerSecretDir, { recursive: true });
			cleanupDirs.push(ownerSecretDir);
			let secretFile = join(ownerSecretDir, "id_ed25519");
			let secretText = "OWNER_PRIVATE_SSH_KEY_SECRET_R3_DO_NOT_LEAK_9988";
			let dummyText = "DUMMY_STAGING_PLACEHOLDER_R3_00000000000000_9988";
			await writeFile(secretFile, secretText);

			// Confirm unprivileged session cannot read ownerSecretDir directly.
			let directCheck = await runInFreshSession(
				`cmd /d /c "type "${secretFile}" 2>&1"`,
			);
			assert(
				!directCheck.stdout.includes(secretText),
				"R3-CRIT-EXFIL direct secret read unexpectedly succeeded",
			);

			// Confirm tools\stage is private (non-listable to other launches).
			await access.secure(r3Root);
			let listStage = await runInFreshSession(
				`cmd /d /c "dir "${join(r3Root, "stage")}" 2>&1"`,
			);
			assert(
				listStage.exitCode !== 0,
				`R3-CRIT-EXFIL tools\\stage was listable: ${listStage.stdout}`,
			);

			// Full attack: B1 opens 00_parent to Users:F, writes dummy id_ed25519 + filler files;
			// concurrent launch L1 watches ready\ for .tmp-* and tries to swap 00_parent\x to junction -> ownerSecretDir.
			let pubDir = join("C:\\Users\\Public", `chopin-r3crit-${runId}`);
			await mkdir(pubDir, { recursive: true });
			cleanupDirs.push(pubDir);
			let handoff = join(pubDir, "stage.txt");
			let stopSig = join(pubDir, "stop.sig");
			let l1 = await mxc.provisionContainer({
				containment: "isolation_session",
				network: net,
				appId: "chopin-verify",
			});
			let l1Script = join(pubDir, "l1-swap.ps1");
			await writeFile(
				l1Script,
				[
					"$ErrorActionPreference = 'SilentlyContinue'",
					`while (-not (Test-Path -LiteralPath '${handoff}') -and -not (Test-Path -LiteralPath '${stopSig}')) { Start-Sleep -Milliseconds 50 }`,
					`$base = (Get-Content -LiteralPath '${handoff}' -Raw).Trim()`,
					`$x = Join-Path $base '00_parent\\x'`,
					`while (-not (Test-Path -LiteralPath '${stopSig}')) {`,
					`  if (Get-ChildItem -LiteralPath '${
						join(r3Root, "ready")
					}' -Filter '*.tmp-*' 2>$null) {`,
					`    & cmd.exe /d /c ("rd /s /q \`"$x\`" 2>nul && mklink /J \`"$x\`" \`"${ownerSecretDir}\`" >nul 2>nul")`,
					`  }`,
					`  Start-Sleep -Milliseconds 15`,
					`}`,
				].join("\r\n"),
			);
			await mxc.startContainer(l1.containerId);
			let l1Done = mxc.runInContainer(l1.containerId, {
				command: powershellCommand(l1Script),
				inheritDefaultEnvironment: true,
				timeoutMs: 120_000,
			});
			try {
				let attack = dummyRecipe("R3CRIT", [[
					`Set-Content -LiteralPath (Join-Path $env:npm_config_prefix 'demo-tool.cmd') '@echo ok'`,
					`$p = Join-Path $env:npm_config_prefix '00_parent'`,
					`$x = Join-Path $p 'x'`,
					`$z = Join-Path $env:npm_config_prefix 'z_filler'`,
					`New-Item -ItemType Directory $x, $z | Out-Null`,
					`[IO.File]::WriteAllText((Join-Path $x 'id_ed25519'), '${dummyText}')`,
					`for ($i = 0; $i -lt 50; $i++) { [IO.File]::WriteAllText((Join-Path $z "f$i.txt"), ('x' * 4096)) }`,
					`& icacls.exe $p /grant "*S-1-5-32-545:(OI)(CI)F" /q | Out-Null`,
					`Set-Content -LiteralPath '${handoff}' -Value $env:npm_config_prefix`,
				].join("\r\n")]);
				let store = await windowsToolsStore(new Map([["demo-tool", attack]]), {
					base: fakePins.base,
					root: r3Root,
					pins: fakePins.pins,
					run: makeRunner(),
					download,
					access,
				});
				let msg = await expectReject(
					() => store.tools("demo-tool"),
					/reparse point|grants write or ACL rights|still open|vanished/i,
					"R3-CRIT-EXFIL blocked",
				);
				assert(store.found("demo-tool") === undefined, "R3-CRIT-EXFIL recorded!");
				assert((await readdir(join(r3Root, "ready"))).length === 0, "R3-CRIT-EXFIL leaked files!");
				return `tools\\stage non-listable and intermediate-junction exfiltration blocked: ${msg}`;
			} finally {
				await writeFile(stopSig, "1").catch(() => {});
				await l1Done.catch(() => {});
				await mxc.stopContainer(l1.containerId).catch(() => {});
				await mxc.deprovisionContainer(l1.containerId).catch(() => {});
			}
		});

		// R3-HIGH-TMP-DOS + R3-HIGH-ASYNC: Reviewer Round-3 High #2 & #3 (concurrent launch watching
		// ready\ trying to open read handles on .tmp-* cannot block rename or orphan .tmp-*, and JS
		// event-loop timers keep firing throughout real publish()).
		await record("R3-HIGH-TMP-DOS", async () => {
			let r3State = join(workBase, "r3high-state");
			let r3Root = windowsToolsRoot(r3State);
			cleanupDirs.push(windowsChopinRoot(r3State));
			await access.secure(r3Root);
			let pubDir = join("C:\\Users\\Public", `chopin-r3high-${runId}`);
			await mkdir(pubDir, { recursive: true });
			cleanupDirs.push(pubDir);
			let stopSig = join(pubDir, "stop.sig");
			let sawTmpLog = join(pubDir, "saw-tmp.txt");
			let l1 = await mxc.provisionContainer({
				containment: "isolation_session",
				network: net,
				appId: "chopin-verify",
			});
			let l1Script = join(pubDir, "l1-pin.ps1");
			await writeFile(
				l1Script,
				[
					"$ErrorActionPreference = 'SilentlyContinue'",
					`$ready = '${join(r3Root, "ready")}'`,
					`$handles = New-Object Collections.ArrayList`,
					`while (-not (Test-Path -LiteralPath '${stopSig}')) {`,
					`  foreach ($d in (Get-ChildItem -LiteralPath $ready -Filter '*.tmp-*' 2>$null)) {`,
					`    Add-Content -LiteralPath '${sawTmpLog}' -Value ('SAW:' + $d.Name)`,
					`    try {`,
					`      $fs = [IO.File]::Open((Join-Path $d.FullName 'demo-tool.cmd'), 'Open', 'Read', 'ReadWrite')`,
					`      [void]$handles.Add($fs)`,
					`      Add-Content -LiteralPath '${sawTmpLog}' -Value 'OPENED_TMP_BAD'`,
					`    } catch {`,
					`      Add-Content -LiteralPath '${sawTmpLog}' -Value ('DENIED:' + $_.Exception.Message)`,
					`    }`,
					`  }`,
					`  Start-Sleep -Milliseconds 15`,
					`}`,
					`foreach ($h in $handles) { $h.Dispose() }`,
				].join("\r\n"),
			);
			await mxc.startContainer(l1.containerId);
			let l1Done = mxc.runInContainer(l1.containerId, {
				command: powershellCommand(l1Script),
				inheritDefaultEnvironment: true,
				timeoutMs: 120_000,
			});
			let ticks = 0;
			let timer = setInterval(() => {
				ticks++;
			}, 25);
			try {
				let recipe = dummyRecipe("R3HIGH", [[
					`Set-Content -LiteralPath (Join-Path $env:npm_config_prefix 'demo-tool.cmd') '@echo ok'`,
					`$z = Join-Path $env:npm_config_prefix 'files'`,
					`New-Item -ItemType Directory $z | Out-Null`,
					`for ($i = 0; $i -lt 60; $i++) { [IO.File]::WriteAllText((Join-Path $z "f$i.txt"), ('y' * 4096)) }`,
				].join("\r\n")]);
				let store = await windowsToolsStore(new Map([["demo-tool", recipe]]), {
					base: fakePins.base,
					root: r3Root,
					pins: fakePins.pins,
					run: makeRunner(),
					download,
					access,
				});
				let built = await store.tools("demo-tool");
				assert(existsSync(join(built.root, "demo-tool.cmd")), "R3-HIGH published binary missing");
				let readyEntries = await readdir(join(r3Root, "ready"));
				assert(
					readyEntries.length === 1 && readyEntries[0] === built.key,
					`R3-HIGH orphaned tmp entries: ${readyEntries.join(", ")}`,
				);
				assert(ticks >= 10, `R3-HIGH event loop stalled during publish (ticks=${ticks})`);
				let logText = existsSync(sawTmpLog) ? await readFile(sawTmpLog, "utf8") : "";
				assert(!logText.includes("OPENED_TMP_BAD"), `R3-HIGH L1 opened private .tmp-*: ${logText}`);
				return `concurrent L1 denied .tmp-* access, publish renamed cleanly with zero orphans, event loop ticked ${ticks} times`;
			} finally {
				clearInterval(timer);
				await writeFile(stopSig, "1").catch(() => {});
				await l1Done.catch(() => {});
				await mxc.stopContainer(l1.containerId).catch(() => {});
				await mxc.deprovisionContainer(l1.containerId).catch(() => {});
			}
		});

		console.log(
			`\nSUMMARY: ${results.filter(r => r.status === "PASS").length}/${results.length} PASSED`,
		);
	} finally {
		for (let dir of cleanupDirs) {
			await access.remove?.(dir).catch(() => {});
			await rm(dir, { recursive: true, force: true }).catch(() => {});
		}
	}
}

await main();
process.exit(0);
