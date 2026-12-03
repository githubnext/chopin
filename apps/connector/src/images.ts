import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
	chmod,
	copyFile,
	lstat,
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	statfs,
	writeFile,
} from "node:fs/promises";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join, sep } from "node:path";
import { AGENTS } from "@chopin/protocol/agents";
import {
	BUILD_PACKAGES,
	GUEST_PACKAGES,
	type GuestPackage,
	packageSources,
	TOOLCHAIN_PACKAGES,
} from "./guest-packages";
import {
	type AgentImage,
	GATEWAY,
	GUEST_NO_PROXY,
	IMAGE_GUEST_PATH,
	NVX_RELEASE,
	type VmSpec,
} from "./nvx";
import { clearLeftovers, holdLock, takeLock, tryLock, writeWhole } from "./file-lock";
import { HOST_NAME } from "./sandbox-policy";
import { holds, processStart, type StartProbe } from "./workspace";

/** The Node.js every image runs its agent on: the 24 line, pinned by version and SHA-256. */
export const NODE_RELEASE = {
	version: "24.22.3",
	file: "node-v24.22.3-linux-x64.tar.gz",
	sha256: "061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2",
} as const;

/** How an agent's image is made: the commands that install it, run in the build's guest. */
export type ImageRecipe = {
	/** What people call it, for the words that say an image is being built. */
	name: string;
	/** Shell commands run in order, with npm installing into the image. */
	install: string[];
	/** The programs the image must have once built, which a microVM of it is started to find. */
	programs: string[];
	/**
	 * A host folder the install reads (`--install-from`): copied for the build and shared with its
	 * microVM alone, read-only, at `INSTALL_FROM`. Its files are part of the image's key.
	 */
	from?: string;
	/**
	 * What runs from it, for the words that say it is built: the agent, the Planner command (whose
	 * image is built as chopin connects, so the first document's Planner starts at once), or both.
	 * The agent's unless said.
	 */
	runs?: Array<"agent" | "planner">;
};

/** Where an image's build reads the folder `--install-from` names. */
export const INSTALL_FROM = "/install-from";

/** A word as a POSIX shell reads it back, quoted only when it has to be. */
export function shellWord(value: string) {
	return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * The recipe of a built-in agent, by the program its ACP command starts: its npm packages at the
 * versions this release pins (`CodingAgent.image`). An image is rebuilt only when its recipe
 * changes, so a version moves only with a `chopin` release. For tools that run on Windows (`guest`
 * `win32`), its commands are Windows PowerShell's, which a Windows tools directory is built with.
 */
export function builtInRecipe(
	program: string,
	guest: NodeJS.Platform = "linux",
): ImageRecipe | undefined {
	let agent = AGENTS.find(item => item.acp[0] === program);
	if (!agent) return undefined;
	let windows = guest === "win32";
	let custom = windows ? agent.imageInstallWindows : agent.imageInstall;
	return {
		name: agent.name,
		install: custom
			? [...custom]
			: [
				["npm", "install", "-g", ...agent.image].map(windows ? powershellWord : shellWord).join(
					" ",
				),
			],
		programs: [...new Set([program, ...agent.imagePrograms ?? []])],
	};
}

/** A word as Windows PowerShell reads it back, quoted only when it has to be. */
export function powershellWord(value: string) {
	if (
		value !== "--"
		&& value !== "--%"
		&& /^[A-Za-z0-9_%+=:./\\-][A-Za-z0-9_@%+=:./\\-]*$/.test(value)
	) {
		return value;
	}
	return `'${value.replace(/['\u2018\u2019\u201a\u201b]/g, quote => quote + quote)}'`;
}

const IMAGE = IMAGE_GUEST_PATH;
const SYSTEM = `${IMAGE}/sys`;

/** What every image gives its agent's guest: its programs first on PATH, and git's own paths. */
export function imageEnvironment(): Pick<AgentImage, "path" | "environment"> {
	let certificates = `${IMAGE}/ca-certificates.crt`;
	return {
		path: [`${IMAGE}/bin`, `${IMAGE}/node/bin`, `${SYSTEM}/usr/bin`],
		environment: {
			LD_LIBRARY_PATH: `${SYSTEM}/usr/lib/x86_64-linux-gnu:${SYSTEM}/lib/x86_64-linux-gnu`,
			GIT_EXEC_PATH: `${SYSTEM}/usr/lib/git-core`,
			GIT_TEMPLATE_DIR: `${SYSTEM}/usr/share/git-core/templates`,
			SSL_CERT_FILE: certificates,
			GIT_SSL_CAINFO: certificates,
			CURL_CA_BUNDLE: certificates,
		},
	};
}

/** The guest's user, as NVX takes it: the connector's own user and group, so shares are its own. */
export type GuestUser = { uid: number; gid: number };

/**
 * An image's key: what it is made from, which a change of any part of changes. Its NVX release and
 * layer, its Node.js, its Ubuntu packages, its install commands, what the folder they read holds
 * (`from`, its `installInputs` digest) and the user it runs as.
 */
export function imageKey(
	recipe: ImageRecipe,
	layer: string,
	user: GuestUser,
	from?: string,
): string {
	return createHash("sha256")
		.update(JSON.stringify({
			nvx: NVX_RELEASE.version,
			layer,
			node: NODE_RELEASE.sha256,
			packages: [...GUEST_PACKAGES, ...TOOLCHAIN_PACKAGES, ...BUILD_PACKAGES].map(item =>
				item.sha256
			),
			install: recipe.install,
			...from === undefined ? {} : { from },
			user,
			build: buildScript(recipe, user, "00000000-0000-4000-8000-000000000000"),
		}))
		.digest("hex")
		.slice(0, 32);
}

let reparseCheck: Promise<((path: string) => boolean) | undefined> | undefined;

function windowsReparseCheck() {
	if (process.platform !== "win32" || typeof Bun === "undefined") return Promise.resolve(undefined);
	return reparseCheck ??= import("./windows-host").then(mod => mod.isReparsePoint, () => undefined);
}

/**
 * The digest of what the folder `from` holds: each file's path in it, content and whether it is
 * executable, and each folder's path, but not where the folder is or who owns what. With `into`,
 * also copies it there, readable by the build's `nobody` whatever the folder's own modes, so the
 * build reads exactly what was digested. Anything but a file or a folder is refused: a link would
 * lead the build to whatever it names on the host.
 */
export async function installInputs(from: string, into?: string): Promise<string> {
	let digest = createHash("sha256");
	let writable = process.platform !== "win32";
	let isReparse = await windowsReparseCheck();
	let walk = async (relative: string) => {
		let entries = (await readdir(join(from, relative), { withFileTypes: true }))
			.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
		for (let entry of entries) {
			let path = join(relative, entry.name);
			let full = join(from, path);
			if (entry.isSymbolicLink() || isReparse?.(full)) {
				throw new Error(
					`${full} isn't a file or a folder, and an image's build is given only those.`,
				);
			}
			let info = await lstat(full);
			if (info.isSymbolicLink()) {
				throw new Error(
					`${full} isn't a file or a folder, and an image's build is given only those.`,
				);
			}
			let shown = JSON.stringify(path.split(sep).join("/"));
			if (info.isDirectory()) {
				digest.update(`folder ${shown}\n`);
				if (into) {
					await mkdir(join(into, path));
					if (writable) await chmod(join(into, path), 0o755);
				}
				await walk(path);
			} else if (info.isFile()) {
				let content = await readFile(full);
				let executable = (info.mode & 0o111) !== 0;
				let hash = createHash("sha256").update(content).digest("hex");
				digest.update(`file ${shown} ${executable ? "executable" : "plain"} ${hash}\n`);
				if (into) {
					await writeFile(join(into, path), content);
					if (writable) await chmod(join(into, path), executable ? 0o755 : 0o644);
				}
			} else {
				throw new Error(
					`${full} isn't a file or a folder, and an image's build is given only those.`,
				);
			}
		}
	};
	await walk("");
	return digest.digest("hex");
}

/** The version of glibc the C toolchain's development packages are for: the layer's own libc6's. */
const GLIBC = TOOLCHAIN_PACKAGES.find(item => item.name === "libc6-dev")!.version;

/**
 * The lines of the build that stop it unless the layer unpacked at `$R` has the libc6 the C
 * toolchain's glibc headers and objects are for: they are for its own glibc alone.
 */
export function layerGlibcCheck(): string[] {
	return [
		`L=$(sed -n '/^Package: libc6$/,/^$/s/^Version: //p' "$R/var/lib/dpkg/status")`,
		`[ "$L" = "${GLIBC}" ] || { echo "chopin: the microVMs' Ubuntu layer has libc6 \${L:-(none)}, and this chopin's C toolchain is for libc6 ${GLIBC}. Update chopin." >&2; exit 1; }`,
	];
}

/** The control files dpkg keeps for a package in its database's `info` folder, by their suffixes. */
const CONTROL_FILES = [
	"list",
	"md5sums",
	"conffiles",
	"shlibs",
	"symbols",
	"triggers",
	"templates",
	"config",
	"preinst",
	"postinst",
	"prerm",
	"postrm",
];

/**
 * The lines of the build that record the C toolchain in the dpkg database of the layer unpacked at
 * `$R` as dpkg records what it installs, so `dpkg --audit` finds it whole: each package's status,
 * and the list and checksums of its files, named `<package>:<arch>` for a `Multi-Arch: same` one.
 * The layer itself keeps the files of a few `Multi-Arch: same` packages under their bare names,
 * where dpkg doesn't look for them: they are given the names dpkg reads.
 */
export function dpkgRecords(): string[] {
	let info = '"$R/var/lib/dpkg/info"';
	return [
		// A pipe fails when any of its commands does: a package or a database that can't be read stops the build.
		"set -o pipefail",
		`for deb in /in/toolchain/*.deb; do dpkg-deb -x "$deb" "$R"; { echo; dpkg-deb -f "$deb" | sed "1a Status: install ok installed"; } >> "$R/var/lib/dpkg/status"; name=$(dpkg-deb -f "$deb" Package); [ "$(dpkg-deb -f "$deb" Multi-Arch)" != same ] || name=$name:$(dpkg-deb -f "$deb" Architecture); dpkg-deb --fsys-tarfile "$deb" | tar -t | sed -e 's,^\\./,/,' -e 's,/$,,' -e 's,^$,/.,' > ${info}/"$name.list"; dpkg-deb --ctrl-tarfile "$deb" | tar -xOf - ./md5sums > ${info}/"$name.md5sums"; done`,
		`awk 'BEGIN { RS = "" } /(^|\\n)Multi-Arch: same(\\n|$)/ { name = arch = ""; n = split($0, line, "\\n"); for (i = 1; i <= n; i++) { if (line[i] ~ /^Package: /) name = substr(line[i], 10); if (line[i] ~ /^Architecture: /) arch = substr(line[i], 15) } print name, arch }' "$R/var/lib/dpkg/status" | while read -r name arch; do if [ ! -e ${info}/"$name:$arch.list" ] && [ -e ${info}/"$name.list" ]; then for suffix in ${
			CONTROL_FILES.join(" ")
		}; do if [ -e ${info}/"$name.$suffix" ]; then mv ${info}/"$name.$suffix" ${info}/"$name:$arch.$suffix"; fi; done; fi; done`,
	];
}

/**
 * Why `command` isn't a whole install command, which the build runs as one of its lines: it ends
 * with a continuation or an operator that the next one would finish, or starts a here-document it
 * doesn't end. Undefined for a whole one.
 */
export function incompleteCommand(command: string): string | undefined {
	let end = command.trimEnd();
	if (end.endsWith("\\")) return "ends with \\, which continues it on the next line";
	let operator = /(&&|\|\||\|)$/.exec(end)?.[1];
	if (operator) return `ends with ${operator}, which the next command would finish`;
	let lines = command.split("\n");
	for (let [at, line] of lines.entries()) {
		for (let match of line.matchAll(/(?<!<)<<(-?)\s*(['"]?)([A-Za-z_][\w.-]*)\2/g)) {
			let [, dash, , word] = match;
			let rest = lines.slice(at + 1).map(each => dash ? each.replace(/^\t+/, "") : each);
			if (!rest.includes(word!)) return `starts a here-document (<<${word}) it doesn't end`;
		}
	}
	return undefined;
}

/**
 * The install commands as the build's shell runs them, one after another in the same shell, each
 * stopping the build when it ends in failure, and a pipe when any of its commands fails (`curl … |
 * sh` whose download failed). `set -e` alone doesn't: it lets the shell go on past an `&&` list
 * whose first steps failed, and the image would be made without what they install. The build says
 * which command it stopped at as it exits.
 */
export function installCommands(install: readonly string[]): string[] {
	return [
		"set -o pipefail",
		`trap 'chopin_exit=$?; [ "$chopin_exit" -eq 0 ] || [ -z "\${chopin_at:-}" ] || echo "chopin: install command $chopin_at of ${install.length} failed (exit $chopin_exit)" >&2' EXIT`,
		...install.flatMap((command, at) => [
			`chopin_at=${at + 1}`,
			command,
			'chopin_status=$?; [ "$chopin_status" -eq 0 ] || exit "$chopin_status"',
		]),
		"chopin_at=",
	];
}

/**
 * What the build's guest runs, as its user (the layer's `nobody`), on a disk of its own: the release's
 * layer unpacked, Node, git and the CA bundle in `/opt/chopin/agent`, the install, an account for
 * the connector's user, then the new layer written to `/out`, compressed as the release's is. The
 * guest runs with umask 000, so the connector can read and remove what it writes in `/out`, and so
 * the layer keeps its own modes as it is unpacked; all the build makes in the image itself is made
 * with umask 022, the agent's to read and not to write, but the folders it writes in as it runs.
 */
export function buildScript(recipe: ImageRecipe, user: GuestUser, uuid: string): string {
	let root = "/tmp/chopin-image/root";
	let agent = `${root}${IMAGE}`;
	return [
		"set -eu",
		"B=/tmp/chopin-image",
		`R=${root}`,
		`A=${agent}`,
		'mkdir -p "$B/tools" "$R"',
		'for deb in /in/tools/*.deb; do dpkg-deb -x "$deb" "$B/tools"; done',
		'T="$B/tools"',
		'tools() { LD_LIBRARY_PATH="$T/usr/lib/x86_64-linux-gnu:$T/lib/x86_64-linux-gnu" "$@"; }',
		// fsck.erofs narrows the layer's modes by the umask of an ordinary user: with the guest's
		// cleared one, the layer keeps them (its /tmp open to all).
		'tools "$T/usr/bin/fsck.erofs" --extract="$R" /in/base.erofs',
		...layerGlibcCheck(),
		// What the build makes from here on is the agent's to read and not to write: no process in a
		// guest can replace its programs or its CA bundle. Packages keep their own modes.
		"umask 022",
		// The C toolchain at its own paths, recorded in the image's dpkg database as dpkg would record
		// it, and the links its packages' scripts would make.
		...dpkgRecords(),
		'ln -sf gcc "$R/usr/bin/cc" && ln -sf c89-gcc "$R/usr/bin/c89" && ln -sf c99-gcc "$R/usr/bin/c99" && ln -sf g++ "$R/usr/bin/c++"',
		'mkdir -p "$A/node" "$A/sys" "$A/bin"',
		'tar -xzf /in/node.tar.gz --strip-components=1 -C "$A/node"',
		'for deb in /in/sys/*.deb; do dpkg-deb -x "$deb" "$A/sys"; done',
		`export PATH="$A/bin:$A/node/bin:$A/sys/usr/bin:$PATH"`,
		'export LD_LIBRARY_PATH="$A/sys/usr/lib/x86_64-linux-gnu:$A/sys/lib/x86_64-linux-gnu"',
		'export GIT_EXEC_PATH="$A/sys/usr/lib/git-core"',
		// Node carries Mozilla's roots; git, curl and the agent's own tools read them from this file.
		`node -e 'require("fs").writeFileSync(process.argv[1], require("tls").rootCertificates.join("\\n") + "\\n")' "$A/ca-certificates.crt"`,
		'export SSL_CERT_FILE="$A/ca-certificates.crt" GIT_SSL_CAINFO="$A/ca-certificates.crt" CURL_CA_BUNDLE="$A/ca-certificates.crt"',
		`export npm_config_prefix="$A" npm_config_cache="$B/npm-cache" HOME="$B/home"`,
		'mkdir -p "$HOME"',
		...installCommands(recipe.install),
		"git --version",
		`echo "agent:x:${user.uid}:${user.gid}:Chopin agent:/home/agent:/bin/sh" >> "$R/etc/passwd"`,
		`grep -q ":${user.gid}:" "$R/etc/group" || echo "agent:x:${user.gid}:" >> "$R/etc/group"`,
		// The account's home, which nothing in a guest is given as HOME but some read from it.
		'mkdir -p "$R/home/agent" && chmod 1777 "$R/home/agent"',
		// Where the guest clones its repositories (`/work`): anyone may make a folder there.
		'mkdir -p "$R/work" && chmod 1777 "$R/work"',
		// The guest's git takes the repositories it is given, whoever the host says owns them, for
		// every git it runs, receive-pack included, which drops settings from the environment.
		'printf "[safe]\\n\\tdirectory = *\\n" >> "$R/etc/gitconfig"',
		// The layer's hosts file is empty: the guest's own loopback by the one name the proxy refuses
		// for it, and the host's, which it reaches through the proxy (see `HOST_NAME`).
		`printf '127.0.0.1 localhost\\n::1 localhost\\n${GATEWAY} ${HOST_NAME}\\n' > "$R/etc/hosts"`,
		// The image in /out, a share, which the connector reads and removes.
		"umask 000",
		`tools "$T/usr/bin/mkfs.erofs" -zlz4hc -U ${uuid} --all-root /out/image.erofs "$R"`,
	].join("\n");
}

/**
 * How an image's build holds what it writes: on a sparse disk of its own, not in its memory, so a
 * large install isn't limited by it. `chopin status --json` says it (`sandbox.imageBuild`).
 */
export const IMAGE_BUILD = "disk";

/**
 * What the host must have free where the state directory is before an image is built: its disk is
 * sparse, so takes what the build writes, the unpacked layer and installs, and the image it makes.
 */
export const BUILD_ROOM_BYTES = 10 * 1024 ** 3;

/** Runs one microVM to its end; resolves with its exit code and what it printed. */
export type VmRunner = (spec: VmSpec) => Promise<{ code: number | null; output: string }>;

/** Fetches `url` to `path`; resolves once it is there whole. */
export type Downloader = (url: string, path: string) => Promise<void>;

async function sha256(path: string) {
	return createHash("sha256").update(await readFile(path)).digest("hex");
}

/** How many times a download's sources are tried, and how much longer it waits before each. */
const FETCH_ROUNDS = 3;
const FETCH_WAIT_MS = 3_000;

/**
 * `<base>/images/cache/<sha256>`, fetched once from the first of `urls` that has it whole, and
 * checked. A source can fail for a while (the archive's snapshot service answers 5xx under load),
 * so the sources are tried again, in order, a few times.
 */
export async function cached(
	base: string,
	urls: string | string[],
	digest: string,
	download: Downloader,
) {
	let folder = join(base, "images", "cache");
	await mkdir(folder, { recursive: true, mode: 0o700 });
	let path = join(folder, digest);
	if (await stat(path).then(() => true, () => false) && await sha256(path) === digest) return path;
	let partial = `${path}.${randomBytes(4).toString("hex")}.part`;
	let failures: string[] = [];
	try {
		for (let round = 0; round < FETCH_ROUNDS; round++) {
			if (round) await Bun.sleep(FETCH_WAIT_MS * round);
			failures = [];
			for (let url of typeof urls === "string" ? [urls] : urls) {
				try {
					await download(url, partial);
					let got = await sha256(partial);
					if (got !== digest) {
						throw new Error(`${url} isn't what chopin pins: its SHA-256 is ${got}.`);
					}
					await rename(partial, path);
					return path;
				} catch (error) {
					failures.push(error instanceof Error ? error.message : String(error));
				}
			}
		}
	} finally {
		await rm(partial, { force: true });
	}
	throw new Error(failures.join(" "));
}

async function fetched(
	base: string,
	folder: string,
	items: readonly GuestPackage[],
	download: Downloader,
) {
	await mkdir(folder, { recursive: true });
	for (let item of items) {
		let path = await cached(base, packageSources(item), item.sha256, download);
		await copyFile(path, join(folder, `${item.name}.deb`));
	}
}

/** What a build recorded of the image `<base>/images/<key>`: it, and the programs found in it. */
type Recorded = { image: AgentImage; programs: string[]; record: Record<string, unknown> };

/** The file of the layer a record names: its own, or `<key>.erofs` for one from before. */
function layerName(key: string, record: { layer?: unknown }) {
	return typeof record.layer === "string" ? basename(record.layer) : `${key}.erofs`;
}

/** Writes `<key>.json` whole: a chopin reads the record before it or after it, never half. */
async function writeRecord(images: string, key: string, record: Record<string, unknown>) {
	let temporary = join(images, `${key}.json-${process.pid}-${randomBytes(4).toString("hex")}`);
	await writeFile(temporary, JSON.stringify(record));
	await rename(temporary, join(images, `${key}.json`));
}

/** The image `<base>/images/<key>`, as its build recorded it. */
function recorded(base: string, key: string): Recorded | undefined {
	try {
		let record = JSON.parse(readFileSync(join(base, "images", `${key}.json`), "utf8")) as {
			uuid?: unknown;
			user?: GuestUser;
			layer?: unknown;
			programs?: unknown;
			recipe?: { programs?: unknown };
		};
		if (typeof record.uuid !== "string" || !record.user) return undefined;
		let layer = join(base, "images", layerName(key, record));
		statSync(layer);
		// A record from before images were shared names the programs of its one recipe.
		let programs = record.programs ?? record.recipe?.programs;
		return {
			image: {
				layer: { path: layer, uuid: record.uuid },
				user: `${record.user.uid}:${record.user.gid}`,
				...imageEnvironment(),
			},
			programs: Array.isArray(programs) ? programs.filter(item => typeof item === "string") : [],
			record,
		};
	} catch {
		return undefined;
	}
}

/** What makes images and finds programs in them: microVMs (`vmBuilder`), or a stand-in in tests. */
export type ImageBuilder = {
	/**
	 * Makes `recipe`'s image at `job.layer`, its root file system's UUID `job.uuid`, from the folder
	 * `recipe.from` holding what `job.inputs` digests; it leaves nothing at `job.layer` if it fails.
	 */
	build(
		recipe: ImageRecipe,
		job: { key: string; layer: string; uuid: string; inputs?: string; name: string },
	): Promise<void>;
	/** Which of `programs` a microVM of `image` doesn't find; throws when it can't start one. */
	missing(image: AgentImage, programs: string[]): Promise<string[]>;
};

/** "atomic-acp's image", or "the image atomic-acp and my-planner share". */
export function imageName(recipes: ImageRecipe[]) {
	let names = [...new Set(recipes.map(item => item.name))];
	return names.length === 1
		? `${names[0]}'s image`
		: `the image ${names.slice(0, -1).join(", ")} and ${names.at(-1)} share`;
}

function sentence(text: string) {
	return text.charAt(0).toUpperCase() + text.slice(1);
}

export type ImagesOptions = {
	/** The connector's state directory. */
	base: string;
	/** The UUID of the release's Ubuntu layer, which every image is made from: part of each key. */
	layer: string;
	user: GuestUser;
	builder: ImageBuilder;
	/** Hears that an image is being built, which takes minutes: the recipes it is for. */
	building?: (recipes: ImageRecipe[]) => void;
	/** Hears that another chopin on this base dir is building or checking one, and waits for it. */
	waiting?: (recipes: ImageRecipe[]) => void;
	/** How a lock's process is read, to tell a lock a chopin that died left (`processStart`). */
	probe?: StartProbe;
};

/** The images a machine's launches run from (see `imageStore`). */
export type ImageStore = {
	/** Every image, made where it isn't, by program; fails with the words of a build that failed. */
	ready(): Promise<Map<string, AgentImage>>;
	/** Whether a launch of `program` has an image here. */
	has(program: string): boolean;
	/** `program`'s image as it is on disk now, checked for its programs, or undefined if it isn't. */
	found(program: string): AgentImage | undefined;
	/**
	 * `program`'s image: found, or made. Every caller that asks for an image while it is being made
	 * waits on that one build, and a build that fails fails them all with its words.
	 */
	image(program: string): Promise<AgentImage>;
	/** The images' keys, which pruning keeps. */
	keys(): string[];
};

/**
 * The image each program of `recipes` runs from: one per key, so recipes with the same install (an
 * agent and a Planner command installed by the same commands) share one, built once and checked for
 * all their programs. An image is found where it was built before, and checked for any program it
 * wasn't checked for then; otherwise it is built, in a microVM, into `<base>/images/<key>.<uuid>.erofs`,
 * which its record `<key>.json` names.
 * One build of a key runs at a time: in this process every caller shares the one under way, and
 * across the chopins on a base dir one holds `<key>.lock` while another waits for it and finds the
 * image made.
 */
export async function imageStore(
	recipes: Map<string, ImageRecipe>,
	options: ImagesOptions,
): Promise<ImageStore> {
	let groups = new Map<string, { recipes: ImageRecipe[]; programs: string[]; inputs?: string }>();
	for (let [program, recipe] of recipes) {
		let inputs = recipe.from === undefined
			? undefined
			: await installInputs(recipe.from).catch(error => {
				throw new Error(
					`Couldn't read ${recipe.from}, the folder --install-from names for ${recipe.name}'s image: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			});
		let key = imageKey(recipe, options.layer, options.user, inputs);
		let group = groups.get(key) ?? { recipes: [], programs: [], ...inputs ? { inputs } : {} };
		group.recipes.push(recipe);
		group.programs.push(program);
		groups.set(key, group);
	}
	await lease(options.base, groups.keys(), options.probe ?? startProbe);
	let keyOf = new Map(
		[...groups].flatMap(([key, group]) => group.programs.map(program => [program, key] as const)),
	);
	/** The build of each key under way in this process, which every caller meanwhile waits on. */
	let flights = new Map<string, Promise<AgentImage>>();
	let made = (key: string) => {
		let flight = flights.get(key);
		if (!flight) {
			let group = groups.get(key)!;
			flight = ensureImage(key, group.recipes, group.inputs, options).finally(() =>
				flights.delete(key)
			);
			flights.set(key, flight);
		}
		return flight;
	};
	let found = (program: string) => {
		let key = keyOf.get(program);
		// An image is used only while this chopin's lease names it on disk (see `lease`); without
		// one, as once `images` was removed, it is leased again on its way to being made.
		if (key === undefined || flights.has(key) || !leasing(options.base)) return undefined;
		let image = recorded(options.base, key);
		let wanted = groups.get(key)!.recipes.flatMap(recipe => recipe.programs);
		return image && wanted.every(item => image.programs.includes(item)) ? image.image : undefined;
	};
	return {
		async ready() {
			let images = new Map<string, AgentImage>();
			for (let [key, group] of groups) {
				let image = await made(key);
				for (let program of group.programs) images.set(program, image);
			}
			return images;
		},
		has: program => keyOf.has(program),
		found,
		async image(program) {
			let key = keyOf.get(program);
			if (key === undefined) throw new Error(`No recipe makes an image with ${program}.`);
			return found(program) ?? await made(key);
		},
		keys: () => [...groups.keys()],
	};
}

/** Every image `recipes` need, made where it isn't, by program (see `imageStore`). */
export async function ensureImages(
	recipes: Map<string, ImageRecipe>,
	options: ImagesOptions,
): Promise<Map<string, AgentImage>> {
	return (await imageStore(recipes, options)).ready();
}

async function ensureImage(
	key: string,
	recipes: ImageRecipe[],
	inputs: string | undefined,
	options: ImagesOptions,
): Promise<AgentImage> {
	let programs = [...new Set(recipes.flatMap(recipe => recipe.programs))];
	let name = imageName(recipes);
	let images = join(options.base, "images");
	await mkdir(images, { recursive: true, mode: 0o700 });
	let release: () => Promise<void>;
	for (;;) {
		// Leased first, and again should its lease have gone with `images`: never used unleased.
		await lease(options.base, [key], options.probe ?? startProbe);
		release = await takeLock(join(images, `${key}.lock`), {
			probe: options.probe ?? startProbe,
			waiting: () => options.waiting?.(recipes),
		});
		// Its lease may have gone while it waited for the lock: it is written again, not under it.
		if (leasing(options.base)) break;
		await release();
	}
	try {
		let found = recorded(options.base, key);
		if (found) {
			let unchecked = programs.filter(program => !found.programs.includes(program));
			if (!unchecked.length) return found.image;
			let missing = await options.builder.missing(found.image, unchecked);
			if (missing.length) {
				throw new Error(
					`${sentence(name)} has no ${missing.join(" or ")}: check its install commands.`,
				);
			}
			await writeRecord(images, key, {
				...found.record,
				programs: [...found.programs, ...unchecked],
			});
			return found.image;
		}
		options.building?.(recipes);
		let uuid = randomUUID();
		// A layer of its own name, which its record names: no other build's layer is ever under it.
		let layer = join(images, `${key}.${uuid}.erofs`);
		await options.builder.build(recipes[0]!, {
			key,
			layer,
			uuid,
			name,
			...inputs ? { inputs } : {},
		});
		let image: AgentImage = {
			layer: { path: layer, uuid },
			user: `${options.user.uid}:${options.user.gid}`,
			...imageEnvironment(),
		};
		let missing = await options.builder.missing(image, programs).catch(async error => {
			await rm(layer, { force: true });
			throw error;
		});
		if (missing.length) {
			await rm(layer, { force: true });
			throw new Error(
				`${sentence(name)} was built, but has no ${
					missing.join(" or ")
				}: check its install commands.`,
			);
		}
		await writeRecord(images, key, {
			key,
			uuid,
			layer: basename(layer),
			recipes,
			programs,
			user: options.user,
			node: NODE_RELEASE.version,
			nvx: NVX_RELEASE.version,
		});
		return image;
	} finally {
		await release();
	}
}

/**
 * Makes images in microVMs: the image `recipe` makes, as a layer of its own. An agent's runtime is
 * in its layer, not a share: Node reads tens of thousands of files as it starts, which a share
 * would answer one host request at a time. The host downloads Node and the packages, checks them,
 * and shares them with the build's guest, which unpacks them over the release's layer, runs the
 * install (npm's install scripts included, no closer to the host than the agent will run) and
 * writes the new layer. A recipe's `from` folder is copied and shared with the build alone,
 * read-only, so an install can use files the host fetched with credentials no guest gets. A microVM
 * of the image is started to find programs.
 */
export function vmBuilder(options: {
	/** The connector's state directory. */
	base: string;
	/** The release's Ubuntu layer, which every image is made from. */
	layer: { path: string; uuid: string };
	user: GuestUser;
	run: VmRunner;
	/**
	 * Makes the sparse disk at `path` a build's writable root is on (see `makeDisk`): an install
	 * may unpack more than the build's memory holds.
	 */
	makeDisk: (path: string) => Promise<void>;
	download: Downloader;
	/** The guest's proxy port, for the build's npm. */
	proxyPort: number;
}): ImageBuilder {
	return {
		async build(recipe, job) {
			let building = join(
				options.base,
				"images",
				`${job.key}.building-${randomBytes(4).toString("hex")}`,
			);
			let inputs = join(building, "in");
			let output = join(building, "out");
			await mkdir(inputs, { recursive: true });
			await mkdir(output, { recursive: true });
			// The build's guest is the layer's `nobody`, which owns nothing shared: it may write here
			// alone.
			if (process.platform !== "win32") await chmod(output, 0o777);
			try {
				let node = await cached(
					options.base,
					`https://nodejs.org/dist/v${NODE_RELEASE.version}/${NODE_RELEASE.file}`,
					NODE_RELEASE.sha256,
					options.download,
				);
				await copyFile(node, join(inputs, "node.tar.gz"));
				await copyFile(options.layer.path, join(inputs, "base.erofs"));
				await fetched(options.base, join(inputs, "sys"), GUEST_PACKAGES, options.download);
				await fetched(options.base, join(inputs, "tools"), BUILD_PACKAGES, options.download);
				await fetched(
					options.base,
					join(inputs, "toolchain"),
					TOOLCHAIN_PACKAGES,
					options.download,
				);
				await writeFile(join(inputs, "build.sh"), buildScript(recipe, options.user, job.uuid));
				let shares: VmSpec["shares"] = [
					{ host: inputs, guest: "/in", mode: "ro" },
					{ host: output, guest: "/out", mode: "rw" },
				];
				if (recipe.from !== undefined) {
					// A copy, so the build reads what the key was made of, whatever happens to the
					// folder.
					let copy = join(building, "from");
					await mkdir(copy);
					if (process.platform !== "win32") await chmod(copy, 0o755);
					let copied = await installInputs(recipe.from, copy).catch(error => {
						throw new Error(
							`Couldn't read ${recipe.from}, the folder --install-from names for ${job.name}: ${
								error instanceof Error ? error.message : String(error)
							}`,
						);
					});
					if (copied !== job.inputs) {
						throw new Error(
							`${recipe.from} changed while chopin copied it for ${job.name}. Run this command again once it is done changing.`,
						);
					}
					shares.push({ host: copy, guest: INSTALL_FROM, mode: "ro" });
				}
				// Its own, and gone with the build folder, whatever the build leaves on it. Sparse, it
				// takes on the host what the build writes, which a build of large installs needs room for.
				let room = await statfs(building).then(
					({ bavail, bsize }) => bavail * bsize,
					() => Infinity,
				);
				if (room < BUILD_ROOM_BYTES) {
					throw new Error(
						`Couldn't build ${job.name}: ${options.base} has ${
							(room / 1024 ** 3).toFixed(1)
						} GB free, and building an image needs about ${
							BUILD_ROOM_BYTES / 1024 ** 3
						} GB. Free some space there, then run this command again.`,
					);
				}
				let disk = join(building, "root.disk");
				await options.makeDisk(disk);
				let proxy = `http://10.0.0.1:${options.proxyPort}`;
				let result = await options.run({
					shares,
					proxyPort: options.proxyPort,
					environment: {
						PATH: "/usr/sbin:/usr/bin:/sbin:/bin",
						HOME: "/tmp",
						TMPDIR: "/tmp",
						HTTPS_PROXY: proxy,
						HTTP_PROXY: proxy,
						https_proxy: proxy,
						http_proxy: proxy,
						NO_PROXY: GUEST_NO_PROXY,
						no_proxy: GUEST_NO_PROXY,
						NODE_USE_ENV_PROXY: "1",
						npm_config_update_notifier: "false",
						npm_config_fund: "false",
						npm_config_audit: "false",
					},
					command: ["/bin/sh", "/in/build.sh"],
					cwd: "/tmp",
					memoryMib: 4096,
					disk,
					processors: 1,
					hostname: "chopin-image",
				});
				let layer = join(output, "image.erofs");
				if (result.code !== 0 || !await stat(layer).then(() => true, () => false)) {
					throw new Error(
						`Couldn't build ${job.name} (exit ${result.code}):\n${
							result.output.trim().split("\n").slice(-12).join("\n")
						}`,
					);
				}
				await rename(layer, job.layer);
			} finally {
				await rm(building, { recursive: true, force: true });
			}
		},
		async missing(image, programs) {
			let check = await options.run({
				shares: [],
				proxyPort: options.proxyPort,
				environment: {
					...image.environment,
					PATH: [...image.path, "/usr/sbin", "/usr/bin", "/sbin", "/bin"].join(":"),
					HOME: "/tmp",
				},
				command: [
					"/bin/sh",
					"-c",
					'for program in "$@"; do command -v "$program" >/dev/null || echo "chopin-missing: $program"; done',
					"chopin-check",
					...programs,
				],
				cwd: "/tmp",
				memoryMib: 1024,
				processors: 1,
				hostname: "chopin-image",
				image,
			});
			if (check.code !== 0) {
				throw new Error(
					`Couldn't start a microVM of the image to find ${
						programs.join(" and ")
					} in it (exit ${check.code}):\n${check.output.trim().split("\n").slice(-12).join("\n")}`,
				);
			}
			let missing = new Set(
				check.output.split("\n").filter(line => line.startsWith("chopin-missing: ")).map(line =>
					line.slice("chopin-missing: ".length).trim()
				),
			);
			return programs.filter(program => missing.has(program));
		},
	};
}

/** How this process reads when processes started, one for all its locks and leases. */
const startProbe = processStart();

/** The leases this process holds, by state directory: their files' names, and the keys they name. */
const leases = new Map<string, { name: string; keys: Set<string> }>();

/** The folder of the leases, by which chopins say which images they use, and the lock they take. */
function leasesOf(base: string) {
	let folder = join(base, "images", "leases");
	return { folder, lock: join(folder, "lock") };
}

/**
 * Says, in `<base>/images/leases/`, that this process uses the images of `keys`, so a chopin pruning
 * keeps them while it runs (see `pruneImages`). The invariant: while a chopin uses an image, a lease
 * file of its naming that image's key is on disk. So it is written before an image is used, and
 * again whenever it is missing, as once `images` was removed. Written under the leases' lock, which
 * pruning holds throughout: a key leased before a prune reads the leases is kept, and one leased
 * after finds what the prune removed gone, and builds it again.
 */
async function lease(base: string, keys: Iterable<string>, probe: StartProbe) {
	let mine = leases.get(base)
		?? { name: `${process.pid}-${randomBytes(4).toString("hex")}.json`, keys: new Set<string>() };
	leases.set(base, mine);
	let added = [...keys].filter(key => !mine.keys.has(key));
	let { folder, lock } = leasesOf(base);
	let file = join(folder, mine.name);
	if (!added.length && existsSync(file)) return;
	await holdLock(lock, { probe }, async () => {
		let start = (await probe(process.pid).catch(() => undefined))?.id;
		writeWhole(
			`${file}.tmp`,
			JSON.stringify({
				pid: process.pid,
				...start === undefined ? {} : { processStart: start },
				started: Date.now(),
				keys: [...new Set([...mine.keys, ...added])],
			}),
		);
		await rename(`${file}.tmp`, file);
		// Only once they are leased on disk: a lease that failed is written again next time.
		for (let key of added) mine.keys.add(key);
	});
}

/** Whether this process's lease of `base` is on disk, naming every key it leased. */
function leasing(base: string) {
	let mine = leases.get(base);
	return mine !== undefined && existsSync(join(leasesOf(base).folder, mine.name));
}

/**
 * The keys the chopins still running lease, removing the leases of those gone; undefined when the
 * leases can't all be read now, as one may name any key. A lease naming this process that it doesn't
 * hold is one an earlier process with its number left.
 */
async function leased(base: string, probe: StartProbe) {
	let { folder } = leasesOf(base);
	let ours = new Set([...leases.values()].map(lease => lease.name));
	let used = new Set<string>();
	let names: string[];
	try {
		names = await readdir(folder);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? used : undefined;
	}
	for (let name of names) {
		// Under the leases' lock, nobody is writing one: what is left was left by a lease that failed.
		if (name.endsWith(".json.tmp")) await rm(join(folder, name), { force: true }).catch(() => {});
		if (!name.endsWith(".json")) continue;
		let text = await readFile(join(folder, name), "utf8").catch((error: NodeJS.ErrnoException) =>
			error.code === "ENOENT" ? null : undefined
		);
		// Removed since the folder was read: its chopin let it go.
		if (text === null) continue;
		if (text === undefined) return undefined;
		let held: { pid?: unknown; keys?: unknown };
		try {
			held = JSON.parse(text);
		} catch {
			// Written whole and renamed into place: one that doesn't parse was never a lease.
			held = {};
		}
		let live = Number.isSafeInteger(held.pid) && (held.pid as number) > 0
			&& Array.isArray(held.keys) && (held.pid === process.pid
				? ours.has(name)
				: await holds(held, pid => probe(pid).catch(() => undefined)));
		if (!live) {
			await rm(join(folder, name), { force: true }).catch(() => {});
			continue;
		}
		for (let key of held.keys as unknown[]) if (typeof key === "string") used.add(key);
	}
	return used;
}

/** Whether `name` in `images` is an image's, not the download cache's or the leases'. */
function ofImage(name: string) {
	return name !== "cache" && name !== "leases";
}

/**
 * What of `key` stays in `folder`: of a key `wanted`, its record and the layer it names now; of
 * another, nothing. Undefined when its record can't be read now: which layer it names isn't known.
 */
async function keptOf(folder: string, key: string, wanted: Set<string>) {
	if (!wanted.has(key)) return new Set<string>();
	let record: string;
	try {
		record = await readFile(join(folder, `${key}.json`), "utf8");
	} catch (error) {
		// No record: no layer of it is in use.
		return (error as NodeJS.ErrnoException).code === "ENOENT"
			? new Set([`${key}.json`])
			: undefined;
	}
	try {
		return new Set([`${key}.json`, layerName(key, JSON.parse(record))]);
	} catch {
		return undefined;
	}
}

/**
 * Removes images and unfinished builds that no recipe's key in `keep` names, nor any key another
 * chopin still running leases (see `lease`), and of those it does, every layer but the one its
 * record names and every build left unfinished. The invariant: a prune removes only what it read
 * and found unleased and unkept, and anything it can't read is something it doesn't know: while
 * the leases can't all be read it removes nothing, and while a key's record can't be, nothing of
 * that key. A key's files are removed only while this chopin holds its lock: a key another chopin
 * holds the lock of now, or is taking that lock over, is left alone (an image it is building or
 * checking, beside this one). A lock and the files of those taking it go only as `file-lock.ts`
 * lets them: the lock as it is let go, guards once their lock is gone, and a waiting chopin's file
 * once that chopin is.
 */
export async function pruneImages(
	base: string,
	keep: readonly string[],
	probe: StartProbe = startProbe,
) {
	let folder = join(base, "images");
	if (!await stat(folder).then(() => true, () => false)) return;
	let { lock: leasesLock } = leasesOf(base);
	await holdLock(leasesLock, { probe }, async () => {
		// What chopins that died left of the leases' lock.
		await clearLeftovers(leasesLock, probe);
		let used = await leased(base, probe);
		if (!used) return;
		let wanted = new Set([...keep, ...used]);
		let filesOf = (names: string[], key: string) =>
			names.filter(name => ofImage(name) && name.split(".")[0] === key);
		let names = await readdir(folder);
		for (let key of new Set(names.filter(ofImage).map(name => name.split(".")[0]!))) {
			// Nothing of it would go, as it looks without its lock: no need to take it.
			let kept = await keptOf(folder, key, wanted);
			if (!kept || filesOf(names, key).every(name => kept.has(name))) continue;
			let lock = join(folder, `${key}.lock`);
			let release = await tryLock(lock, probe);
			if (!release) continue;
			try {
				await clearLeftovers(lock, probe);
				// What stays is decided under the lock: a build that ended meanwhile named another layer.
				let stays = await keptOf(folder, key, wanted);
				if (!stays) continue;
				let record = `${key}.json`;
				let files = filesOf(await readdir(folder), key)
					.filter(name => !stays.has(name) && !name.startsWith(`${key}.lock`))
					// The record first: an image whose record is there always has its layer.
					.sort((a, b) => Number(b === record) - Number(a === record));
				for (let name of files) {
					// A layer a microVM of another chopin still runs may not go yet on Windows: it goes later.
					await rm(join(folder, name), { recursive: true, force: true }).catch(() => {});
				}
			} finally {
				await release();
			}
		}
	});
}
