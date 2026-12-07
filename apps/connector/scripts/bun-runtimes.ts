import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { downloadChecked } from "../src/download";

/**
 * Bun's runtime for each target chopin compiles programs for on another platform, pinned by the
 * SHA-256 of Bun's own release archive (its release's SHASUMS256.txt). `bun build --compile` is
 * given it (`--compile-executable-path`), so what runs inside a compiled program is never what Bun
 * would fetch by itself, or what the build's environment points it at. Its version is the Bun that
 * compiles, as the release workflow pins it (`BUN_VERSION`).
 */
export const BUN_RUNTIMES = {
	"bun-windows-x64": {
		version: "1.4.5",
		url: "https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-windows-x64.zip",
		sha256: "815ab45ec7f549abf87e6869584b506eab088e24225683957b7e150b47d6de30",
		/** The runtime's path in the archive. */
		program: "bun-windows-x64/bun.exe",
	},
} as const;

/**
 * The pinned runtime for `target`, fetched into `scratch` and checked against its SHA-256 before it
 * is unpacked; none for a target without one. It refuses a compiling Bun of another version, whose
 * compiler wouldn't match the runtime.
 */
export async function bunRuntime(target: string, scratch: string): Promise<string | undefined> {
	if (!Object.hasOwn(BUN_RUNTIMES, target)) return undefined;
	let pin = BUN_RUNTIMES[target as keyof typeof BUN_RUNTIMES];
	if (Bun.version !== pin.version) {
		throw new Error(
			`Bun ${Bun.version} compiles here, but the pinned ${target} runtime is Bun ${pin.version}'s.`,
		);
	}
	let folder = join(scratch, `runtime-${target}`);
	await mkdir(folder, { recursive: true });
	let archive = join(folder, "runtime.zip");
	await downloadChecked(pin.url, archive, pin.sha256);
	let unzipped = Bun.spawnSync(["unzip", "-q", "-o", archive, pin.program, "-d", folder], {
		stdout: "pipe",
		stderr: "pipe",
	});
	if (!unzipped.success) {
		throw new Error(`The pinned ${target} runtime didn't unpack:\n${unzipped.stderr}`);
	}
	return join(folder, pin.program);
}
