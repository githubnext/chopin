import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { holdLock } from "./file-lock";
import type { Fetcher, Unpacker } from "./nvx";
import { processStart, type StartProbe } from "./workspace";

/**
 * The MXC release launches run on: Microsoft eXecution Container's `wxc-exec.exe`, which makes,
 * starts, runs in and ends each Windows launch's isolation session, and `lxc-exec`, which runs each
 * launch of a Linux pool machine in a bubblewrap sandbox of its own. They come in the npm package
 * `@microsoft/mxc-sdk` (MIT), whose tarball is pinned, and each program in it for each processor.
 */
export const MXC_RELEASE = {
	version: "1.1.0",
	url: "https://registry.npmjs.org/@microsoft/mxc-sdk/-/mxc-sdk-1.1.0.tgz",
	sha256: "22806bcc1ff61768c47c8463905129cd479a96bcfcd54c9acf93f316e4b82e19",
	wxcExec: {
		x64: "6d466c6b0109bab4bcace6738e11f886d801ea977346db49707488fcbd3afc8a",
		arm64: "afbffebc7ba0ef06c6cd24eff0a3792db3e25faca388e4aaca092745ea328fd6",
	},
	lxcExec: {
		x64: "1c0ef66ef237405051747ff5bab0b3796932a7938137f516dc2c5f076756095a",
		arm64: "a95e210bce1fe937d7a8d1dd7edcc40befb6eef66715b0e8d2d96d04a14c81b7",
	},
} as const;

export type MxcArch = keyof typeof MXC_RELEASE.wxcExec;

/** An MXC program chopin runs: Windows's or Linux's. */
export type MxcProgram = "wxc-exec.exe" | "lxc-exec";

function pinned(program: MxcProgram) {
	return program === "lxc-exec" ? MXC_RELEASE.lxcExec : MXC_RELEASE.wxcExec;
}

/** Where the pinned release is installed: `<base>/mxc/<version>`. */
export function mxcDirectory(base: string) {
	return join(base, "mxc", MXC_RELEASE.version);
}

/**
 * Where a pool machine's image may install the pinned `lxc-exec` as root, which chopin then runs and
 * never writes: `/opt/chopin/mxc/<version>/<arch>/lxc-exec`. The AppArmor profile that lets it make
 * user namespaces then names a path its connector's user can't change (see `docs/sessions/linux.md`).
 */
export const SYSTEM_MXC = "/opt/chopin/mxc";

/** The image's `lxc-exec` for `arch` (see `SYSTEM_MXC`), if it is there and is the pinned one. */
export function systemLxcExec(arch: MxcArch, root = SYSTEM_MXC): string | undefined {
	let path = join(root, MXC_RELEASE.version, arch, "lxc-exec");
	if (!existsSync(path)) return undefined;
	try {
		let digest = createHash("sha256").update(readFileSync(path)).digest("hex");
		return digest === MXC_RELEASE.lxcExec[arch] ? path : undefined;
	} catch {
		return undefined;
	}
}

/** The installed `wxc-exec.exe` for `arch`, if it is there and is the pinned one. */
export function installedWxcExec(base: string, arch: MxcArch): string | undefined {
	return installedMxc(base, arch, "wxc-exec.exe");
}

/** The installed MXC `program` for `arch`, if it is there and is the pinned one. */
export function installedMxc(base: string, arch: MxcArch, program: MxcProgram): string | undefined {
	let path = join(mxcDirectory(base), "bin", arch, program);
	if (!existsSync(path)) return undefined;
	let digest: string;
	try {
		digest = createHash("sha256").update(readFileSync(path)).digest("hex");
	} catch {
		// A folder of that name, or one another chopin is installing over.
		return undefined;
	}
	return digest === pinned(program)[arch] ? path : undefined;
}

/**
 * The installed `wxc-exec.exe` for `arch`, installed first (`installMxc`) where it isn't: under a
 * lock in `<base>/mxc`, so chopins starting at once install it one at a time, each looking again
 * once it holds the lock. `installing` hears that it is being installed.
 */
export async function ensureMxc(
	base: string,
	arch: MxcArch,
	fetchTo: Fetcher,
	unpack: Unpacker,
	options: { probe?: StartProbe; installing?: () => void; program?: MxcProgram } = {},
): Promise<string> {
	let program = options.program ?? "wxc-exec.exe";
	let installed = installedMxc(base, arch, program);
	if (installed) return installed;
	await mkdir(join(base, "mxc"), { recursive: true, mode: 0o700 });
	return await holdLock(
		join(base, "mxc", "install.lock"),
		{ probe: options.probe ?? processStart() },
		async () => {
			let now = installedMxc(base, arch, program);
			if (now) return now;
			options.installing?.();
			return await installMxc(base, arch, fetchTo, unpack, program);
		},
	);
}

/**
 * Installs the pinned MXC release into `<base>/mxc/<version>`: downloaded, its SHA-256 checked
 * against the pin, unpacked, its `wxc-exec.exe` for `arch` checked against the pin too, then made
 * the installed release in one rename. One that fails a check is removed, and nothing is installed.
 */
export async function installMxc(
	base: string,
	arch: MxcArch,
	fetchTo: Fetcher,
	unpack: Unpacker,
	program: MxcProgram = "wxc-exec.exe",
) {
	let target = mxcDirectory(base);
	let work = `${target}.installing-${randomBytes(4).toString("hex")}`;
	await mkdir(work, { recursive: true, mode: 0o700 });
	try {
		let archive = join(work, "mxc-sdk.tgz");
		try {
			await fetchTo(MXC_RELEASE.url, archive);
		} catch (error) {
			throw new Error(
				`Couldn't download MXC ${MXC_RELEASE.version}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
		let digest = createHash("sha256").update(readFileSync(archive)).digest("hex");
		if (digest !== MXC_RELEASE.sha256) {
			throw new Error(
				`The MXC package downloaded isn't the one this chopin pins (SHA-256 ${digest}), so nothing was installed.`,
			);
		}
		let unpacked = join(work, "unpacked");
		await mkdir(unpacked);
		await unpack(archive, unpacked);
		// An npm tarball holds one folder, `package`.
		let root = join(unpacked, "package");
		let path = join(root, "bin", arch, program);
		let found = existsSync(path)
			? createHash("sha256").update(readFileSync(path)).digest("hex")
			: "none";
		if (found !== pinned(program)[arch]) {
			throw new Error(
				`The MXC package's ${program} for ${arch} isn't the pinned one, so nothing was installed.`,
			);
		}
		await rm(target, { recursive: true, force: true });
		await mkdir(join(target, ".."), { recursive: true });
		await rename(root, target);
		return join(target, "bin", arch, program);
	} finally {
		await rm(work, { recursive: true, force: true });
	}
}

/** What `wxc-exec --probe` says of this machine, as far as Chopin's Windows launches need it. */
export type MxcProbe = { isolationSessions: boolean; error?: string };

/**
 * Asks `wxc-exec --probe` whether this Windows can make isolation sessions, which every launch
 * runs in: it needs Windows 11 26H2 (build 26300.9550 or later) with the feature on, and a caller
 * in an interactive sign-in.
 */
export function probeMxc(wxcExec: string): Promise<MxcProbe> {
	return new Promise(resolve => {
		execFile(wxcExec, ["--probe"], { windowsHide: true, timeout: 60_000 }, (error, stdout) => {
			try {
				let said = JSON.parse(String(stdout)) as {
					probes?: Record<string, unknown>;
					error?: unknown;
				};
				resolve({
					isolationSessions: said.probes?.isolationSessionAvailable === true,
					...typeof said.error === "string" && said.error ? { error: said.error } : {},
				});
			} catch {
				resolve({
					isolationSessions: false,
					error: error?.message ?? "wxc-exec --probe said nothing readable",
				});
			}
		});
	});
}
