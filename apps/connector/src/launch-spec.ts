import { realpathSync } from "node:fs";
import { posix, win32 } from "node:path";
import { HOST_NAME, loopbackEntry, loopbackName } from "./sandbox-policy";

/** What every refusal of a machine that can't run Chopin's work starts with. */
export const UNSUPPORTED_LEAD = "This machine can't run Chopin's work: Chopin runs each launch in "
	+ "a sandbox of its own, which needs Linux on x86_64 with MXC, or Windows 11 26H2 or later.";

/** Why this machine can't run Chopin's work, with the one fix where there is one. */
export type Unsupported = { supported: false; reason: string; fix?: string; lead?: string };

/** What the support check reads of the machine; tests give it a made-up one. */
export type SupportHost = { platform: NodeJS.Platform; arch: string };

/** The words for a machine that can't run Chopin's work, as `connect` and status say them. */
export function unsupportedWords(support: Unsupported): string[] {
	return [
		`${support.lead ?? UNSUPPORTED_LEAD} ${support.reason}`,
		...support.fix ? [`Fix: ${support.fix}`] : [],
	];
}

/** A host path the guest sees, at the guest path. */
export type Share = {
	host: string;
	guest: string;
	mode: "ro" | "rw";
	/** Host paths inside the share that the guest can't see. */
	denied?: string[];
};

/** What a launch's programs come from: its tools' folders, first on its PATH, and what they need. */
export type AgentImage = {
	/** Guest directories put first on the agent's PATH. */
	path: string[];
	/** What the tools need in the guest's environment. */
	environment: Record<string, string>;
};

/** The guest's own PATH, after the image's directories. */
export const GUEST_PATH = [
	"/usr/local/sbin",
	"/usr/local/bin",
	"/usr/sbin",
	"/usr/bin",
	"/sbin",
	"/bin",
];

/**
 * The variables only Windows sets, upper-cased: they name nothing a Linux guest has, and a guest is
 * given none of them, in any case, whatever environment its launch is given.
 */
const WINDOWS_ONLY = new Set([
	"ALLUSERSPROFILE",
	"APPDATA",
	"COMMONPROGRAMFILES",
	"COMMONPROGRAMFILES(ARM)",
	"COMMONPROGRAMFILES(X86)",
	"COMMONPROGRAMW6432",
	"COMPUTERNAME",
	"COMSPEC",
	"DRIVERDATA",
	"HOMEDRIVE",
	"HOMEPATH",
	"LOCALAPPDATA",
	"LOGONSERVER",
	"NUMBER_OF_PROCESSORS",
	"NVM_HOME",
	"NVM_SYMLINK",
	"ONEDRIVE",
	"ONEDRIVECOMMERCIAL",
	"ONEDRIVECONSUMER",
	"OS",
	"PATHEXT",
	"PROCESSOR_ARCHITECTURE",
	"PROCESSOR_IDENTIFIER",
	"PROCESSOR_LEVEL",
	"PROCESSOR_REVISION",
	"PROGRAMDATA",
	"PROGRAMFILES",
	"PROGRAMFILES(ARM)",
	"PROGRAMFILES(X86)",
	"PROGRAMW6432",
	"PSMODULEPATH",
	"PUBLIC",
	"SESSIONNAME",
	"SYSTEMDRIVE",
	"SYSTEMROOT",
	"USERDOMAIN",
	"USERDOMAIN_ROAMINGPROFILE",
	"USERNAME",
	"USERPROFILE",
	"VCINSTALLDIR",
	"VSINSTALLDIR",
	"WINDIR",
]);

/**
 * What the sandbox of one launch is: its shares, environment and command. Its way out is its
 * sandbox's own, to the connector's allow-list proxy.
 */
export type VmSpec = {
	shares: Share[];
	environment: Record<string, string>;
	command: string[];
	cwd: string;
};

/** What a launch's sandbox is built from besides the launch itself. */
export type VmContext = {
	/** The connector's state directory: the only place a launch may write. */
	base: string;
	image: AgentImage;
	/**
	 * The hosts its proxy lets it reach (see `allowedHosts`), by which a URL on the host's loopback in
	 * its environment is named as the guest reaches it (see `hostLoopbackInGuest`).
	 */
	hosts?: readonly string[];
	/** Real paths; the file system's by default. */
	real?: (path: string) => string;
	snapshot?: { work: string; home: string };
};

/** What a launch asks of its guest (the fields of `Launch` the spec reads). */
export type VmLaunch = {
	command: string[];
	/**
	 * Where the agent works. With `repository`, the guest path of that repository; otherwise a host
	 * folder the guest reads, as a start check's empty one.
	 */
	cwd: string;
	env: Record<string, string | undefined>;
	/** Host folders in the connector's state directory it writes. */
	writable?: string[];
	/** Its own host folders in the state directory: its token folder and agent state. It reads them. */
	own?: string[];
	agentHome?: string;
	/** Host folders it only reads: a Planner's checkout, its own clone. */
	reads?: string[];
	/** The repository the guest clones and works in, from a git directory it reads. */
	repository?: GuestRepository;
	/** The folder its work lasts in between its launches (a Planner's). */
	disk?: string;
	/** A restored Planner's branch head, which its guest moves to before the agent starts. */
	fastForward?: FastForward;
};

/**
 * What a restored Planner's launch does before its agent (`FAST_FORWARD`). `folder` names the one
 * folder beside the restored repository a move may make (`FAST_FORWARD_FOLDER`): the name its image
 * keeps on the host, which every launch from that image removes, whatever an earlier one left there.
 * With `head`, the repository moves to that commit, from `source`, the host's git directory, which
 * its guest reads.
 */
export type FastForward = { folder: string; source?: string; head?: string };

/** A fast-forward's folder: a name the host chose at random, which no folder of the person's has. */
export const FAST_FORWARD_FOLDER = /^\.chopin-fast-forward\.[A-Za-z0-9_-]{16}$/;

/**
 * A repository the guest makes of its own, in its own folder: a clone of a host git directory,
 * shared read-only, which the guest's git reads through alternates and never writes. The agent
 * pushes to GitHub from it; the host runs no git in what the agent wrote.
 */
export type GuestRepository = {
	/** The host git directory it is cloned from: its launch's own clone's. */
	source: string;
	/** The clone's path in the guest. */
	path: string;
	/** What a new clone checks out, detached: the source's HEAD unless said. */
	commit?: string;
	/** A branch made at `commit` for the work. */
	branch?: string;
	/** The clone's `origin`, its GitHub repository's HTTPS URL. */
	origin?: string;
	/**
	 * Copy the objects it needs (`--reference --dissociate`), for a clone that outlives its source
	 * (a Planner's), instead of reading them where they are.
	 */
	dissociate?: boolean;
};

/** Where a guest's repositories are, in its own folder. */
export const GUEST_WORK = "/work";

/** Where a guest clones `owner/name`: `<work>/<name>`, in `/work` unless a stand-in says. */
export function guestRepositoryPath(repository: string, work = GUEST_WORK) {
	let name = (repository.split("/").at(-1) ?? "repository").replace(/[^A-Za-z0-9._-]/g, "_");
	return posix.join(work, /^\.*$/.test(name) ? `_${name}` : name);
}

/**
 * What the guest runs before the agent: a clone of the repository where there is none, the commit
 * and branch checked out, then the agent, in it. Its parameters come in the environment
 * (`CHOPIN_GUEST_*`), and git's output goes to stderr, since the agent's stdout is its protocol.
 *
 * A Planner's clone (`CHOPIN_GUEST_DISSOCIATE`) takes its source's own `refs/remotes/origin/*`, the
 * GitHub repository's branches as the source last fetched them, in place of the ones a clone makes
 * of the source's local branches: Atomic's worktree snapshot bundles the commits no remote-tracking
 * ref reaches, so one the person never pushed must be among them for the Planner to go on elsewhere.
 */
export const PREPARE = [
	'set -e; R="$CHOPIN_GUEST_REPOSITORY"; P="$R.part"',
	// Made whole or not at all: a clone cut short is made again at the next start.
	'if [ ! -d "$R/.git" ]; then rm -rf "$P"; mkdir -p "$(dirname "$R")"',
	' if [ -n "$CHOPIN_GUEST_DISSOCIATE" ]; then git clone -q --no-checkout --reference "$CHOPIN_GUEST_SOURCE" --dissociate "$CHOPIN_GUEST_SOURCE" "$P" >&2',
	'  git -C "$P" for-each-ref --format=\'delete %(refname)\' refs/remotes/ | git -C "$P" update-ref --no-deref --stdin',
	'  git -C "$P" fetch -q --no-tags "$CHOPIN_GUEST_SOURCE" \'+refs/remotes/origin/*:refs/remotes/origin/*\' >&2',
	' else git clone -q --no-checkout --shared "$CHOPIN_GUEST_SOURCE" "$P" >&2; fi',
	' [ -z "$CHOPIN_GUEST_ORIGIN" ] || git -C "$P" remote set-url origin "$CHOPIN_GUEST_ORIGIN"',
	' git -C "$P" checkout -q --detach "${CHOPIN_GUEST_COMMIT:-HEAD}" >&2',
	' mv "$P" "$R"',
	"fi",
	'[ -z "$CHOPIN_GUEST_BRANCH" ] || git -C "$R" checkout -q -B "$CHOPIN_GUEST_BRANCH" >&2',
	'cd "$R"; unset CHOPIN_GUEST_REPOSITORY CHOPIN_GUEST_SOURCE CHOPIN_GUEST_DISSOCIATE CHOPIN_GUEST_ORIGIN CHOPIN_GUEST_COMMIT CHOPIN_GUEST_BRANCH',
	'exec "$@"',
].join("\n");

/**
 * What a restored Planner runs before its agent. Given a head (`CHOPIN_GUEST_HEAD`), as a Planner
 * restored from its repository's base is, its restored repository moves to the branch's head, fetched
 * from the host's git directory, only while it has no changes of its own and the head follows from
 * it. Anything else leaves it as it is; the agent starts either way.
 *
 * The move never happens in place. The script copies the repository into the folder beside it that
 * the launch names (`CHOPIN_GUEST_STAGING`, see `FastForward`), its files as hard links (`cp -a -l`,
 * which only reads the repository), moves the copy to the head, and checks that
 * the copy's branch, index and files all name the head. Only then does the copy take the
 * repository's place, in one step: `renameat2` with `RENAME_EXCHANGE` (through `perl`) swaps the
 * two folders, so the repository's path always holds one whole repository, whenever the script
 * stops. The swapped-out repository, or a copy that failed a step, is then removed, and the agent
 * starts in the repository's path. What a stopped script left in that folder is removed at the next
 * start, before anything can save it; nothing else beside the repository is ever removed, and the
 * folder is never the repository itself. Git replaces a file by removing its name and writing a new one,
 * the branch file is replaced by renaming, and the fetch keeps what it gets as a new pack, asking
 * only for what the restored commit lacks, so no file the repository shares with the copy is ever
 * written, nor its time changed.
 *
 * Whether the repository has changes of its own is judged by content, never by the times and sizes
 * its index records: its index must match its commit, with no entry hiding changes
 * (assume-unchanged or skip-worktree), and its files must match a new index of that commit, read
 * whole. It moves only when every file the head adds is absent beforehand along a path with no
 * links, and no entry changes type, so no file of the person's, ignored or not, is replaced.
 *
 * The restored repository is untrusted, and Git never reads its settings, hooks or info: every Git
 * command runs on a git directory this script makes, holding only the settings it writes, with the
 * copy's objects, index and work tree named by `GIT_OBJECT_DIRECTORY`, `GIT_INDEX_FILE` and
 * `GIT_WORK_TREE`, none of the launch's variables (so none of its credentials), no system or user
 * settings, no hooks or file monitor, and only local fetches. The restored HEAD and branch are read
 * as files, never through Git, and only where no part of their path is a link. A restored
 * repository whose objects borrow from elsewhere, or whose index or objects are links, stays as it
 * is.
 */
export const FAST_FORWARD = [
	'H="$CHOPIN_GUEST_HEAD"; S="$CHOPIN_GUEST_SOURCE"; K="$CHOPIN_GUEST_STAGING"; unset CHOPIN_GUEST_HEAD CHOPIN_GUEST_SOURCE CHOPIN_GUEST_STAGING',
	'W=$(pwd -P); D="$W/.git"; T=$(mktemp -d 2>/dev/null) || exec "$@"',
	'g() { env -i PATH="$PATH" HOME=/nonexistent GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 GIT_DIR="$T" GIT_WORK_TREE="$N" GIT_OBJECT_DIRECTORY="$N/.git/objects" GIT_INDEX_FILE="$N/.git/index" git -c safe.directory=\'*\' -c core.bare=false -c core.hooksPath=/dev/null -c core.fsmonitor=false -c gc.auto=0 -c maintenance.auto=false -c fetch.unpackLimit=1 -c submodule.recurse=false -c protocol.allow=never -c protocol.file.allow=always "$@"; }',
	'plain() { p="$1"; set -f; IFS=/; for part in $2; do p="$p/$part"; if [ -L "$p" ]; then unset IFS; set +f; return 1; fi; done; unset IFS; set +f; }',
	'clean() { changes=$(g status --porcelain 2>/dev/null) && [ -z "$changes" ]; }',
	'fresh() { while IFS= read -r a; do plain "$N" "$a" && [ ! -e "$N/$a" ] || return 1; done < "$T/added"; }',
	'rn() { perl -e \'require "syscall.ph"; syscall(&SYS_renameat2, -100, $ARGV[0], -100, $ARGV[1], 0 + $ARGV[2]) == 0 or exit 1\' -- "$1" "$2" "$3"; }',
	'c=; ref=HEAD; N=; X="$(dirname "$W")/$K"',
	'case "$K" in */*) K=;; .chopin-fast-forward.?*) ;; *) K=;; esac',
	'if [ -n "$K" ] && [ "$X" != "$W" ] && [ -d "$X" ] && [ ! -L "$X" ]; then',
	' find "$X" -type d ! -perm -u=rwx -exec chmod u+rwx {} \\; 2>/dev/null; rm -rf "$X"',
	"fi",
	'if [ -d "$D" ] && [ ! -L "$D" ] && [ -d "$D/objects" ] && [ ! -L "$D/objects" ] && [ ! -e "$D/objects/info/alternates" ] \\',
	' && [ ! -e "$D/objects/info/http-alternates" ] && [ ! -e "$D/commondir" ] && [ ! -e "$D/reftable" ] \\',
	' && [ -f "$D/index" ] && [ ! -L "$D/index" ] && [ -f "$D/HEAD" ] && [ ! -L "$D/HEAD" ] \\',
	' && { [ ! -e "$D/packed-refs" ] || { [ -f "$D/packed-refs" ] && [ ! -L "$D/packed-refs" ]; }; }; then',
	' head=$(cat "$D/HEAD")',
	' case "$head" in',
	`  "ref: refs/heads/"*) ref=\${head#ref: }; case "$ref" in *..*|*//*|*/) ref=;; esac`,
	'   if [ -n "$ref" ] && plain "$D" "$ref" && { [ ! -e "$D/$ref" ] || [ -f "$D/$ref" ]; }; then',
	'    if [ -f "$D/$ref" ]; then c=$(cat "$D/$ref"); else c=$(awk -v r="$ref" \'$2 == r { print $1 }\' "$D/packed-refs" 2>/dev/null); fi',
	"   fi;;",
	"  *) c=$head;;",
	" esac",
	"fi",
	`if [ -n "$H" ] && expr "$c" : '[0-9a-f]\\{40\\}$' >/dev/null && [ "\${#c}" -eq 40 ] && [ "$c" != "$H" ] \\`,
	' && [ -n "$K" ] && [ "$X" != "$W" ] && mkdir -m 0700 "$X" 2>/dev/null && N="$X/new" \\',
	' && cp -a -l "$W" "$N" 2>/dev/null && mkdir -p "$T/refs/heads" "$T/objects" \\',
	' && printf \'[core]\\n\\trepositoryformatversion = 0\\n\' > "$T/config" && printf \'%s\\n\' "$c" > "$T/HEAD" \\',
	' && printf \'%s\\n\' "$c" > "$T/refs/heads/base" \\',
	" && flags=$(g ls-files -v 2>/dev/null) && [ -z \"$(printf '%s' \"$flags\" | grep -v '^H ')\" ] \\",
	' && g diff-index --cached --quiet "$c" -- 2>/dev/null && g read-tree "$c" 2>/dev/null && clean \\',
	' && g fetch -q --no-tags --no-recurse-submodules "$S" "$H" >/dev/null 2>&1 \\',
	' && g merge-base --is-ancestor "$c" "$H" 2>/dev/null \\',
	' && g diff-tree -r --name-only --no-commit-id --diff-filter=A "$c" "$H" > "$T/added" 2>/dev/null \\',
	' && ! grep -q \'^"\' "$T/added" && [ -z "$(g diff-tree -r --name-only --no-commit-id --diff-filter=T "$c" "$H")" ] \\',
	' && fresh && g read-tree -u -m "$c" "$H" >/dev/null 2>&1 \\',
	' && plain "$N/.git" "$ref" && mkdir -p "$(dirname "$N/.git/$ref")" && { [ ! -e "$N/.git/$ref" ] || [ -f "$N/.git/$ref" ]; } \\',
	' && n=$(mktemp "$(dirname "$N/.git/$ref")/.chopin-head.XXXXXX") && printf \'%s\\n\' "$H" > "$n" && rn "$n" "$N/.git/$ref" 0 \\',
	' && [ -f "$N/.git/$ref" ] && [ ! -L "$N/.git/$ref" ] && [ "$(cat "$N/.git/$ref")" = "$H" ] \\',
	' && printf \'%s\\n\' "$H" > "$T/HEAD" && clean',
	"then",
	' rn "$N" "$W" 2',
	"fi",
	'rm -rf "$T"',
	'if [ -n "$N" ] && [ -d "$N" ] && [ ! -L "$N" ]; then',
	' find "$N" -type d ! -perm -u=rwx -exec chmod u+rwx {} \\; 2>/dev/null; rm -rf "$N"',
	"fi",
	'[ -z "$N" ] || rmdir "$X" 2>/dev/null',
	'cd "$W" && exec "$@"',
].join("\n");

/** A launch its sandbox can't be given as asked; nothing starts. */
export class SandboxRefused extends Error {
	override name = "SandboxRefused";
}

function realPath(path: string) {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/** Whether `path` is `parent` or inside it. */
export function within(path: string, parent: string) {
	let between = posix.relative(parent, path);
	// A name like `..repo` is a child; only a `..` component leaves.
	return between !== ".." && !between.startsWith("../") && !posix.isAbsolute(between);
}

/** Guest paths no share may be at or under: the sandbox's own, and where it clones repositories. */
const RESERVED = ["/etc", "/run", "/proc", "/sys", "/dev", "/work", "/opt/chopin"];

/**
 * Refuses a guest path a sandbox can't be given a share at: `/`, the guest's own trees, and names
 * with whitespace, quotes, backslashes, `=` or control characters.
 */
export function checkGuestPath(guest: string, host: string) {
	if (guest === "/" || RESERVED.some(reserved => within(guest, reserved))) {
		throw new SandboxRefused(
			`Not run: ${host} is where the sandbox keeps its own files, so it can't be shared with one.`,
		);
	}
	if (
		(/[\s"\\=\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/u.test(guest)
			|| [...guest].some(character => character < " " || character === "\u007f"))
	) {
		throw new SandboxRefused(
			`Not run: ${host} has a space, quote, backslash, = or control character in its path, which a sandbox can't be given. Choose another state directory with CHOPIN_HOME.`,
		);
	}
}

/**
 * Where the guest has the host path `value`: in the share that holds it, named as the launch named
 * it or as it really is. A path named through a link (`named`: as named, and where it really is),
 * as a base dir under a home folder whose `~/.local` is a link to another disk is, is where it really
 * is, which is all the guest has. Undefined for anything else: not a path, or none a share holds.
 */
function inGuest(
	value: string,
	shares: readonly Share[],
	named: ReadonlyMap<string, string>,
): string | undefined {
	if (!posix.isAbsolute(value)) return undefined;
	// The innermost link it was named through, where there are several (a base dir and a folder in it).
	let link: [string, string] | undefined;
	for (let [given, found] of named) {
		if (within(value, given) && given.length > (link?.[0].length ?? -1)) {
			link = [given, found];
		}
	}
	let host = link ? posix.join(link[1], posix.relative(link[0], value)) : value;
	// Shares never hold one another, so one holds it at most.
	let share = shares.find(share => within(host, share.host));
	if (!share) return undefined;
	let rest = posix.relative(share.host, host).split(posix.sep).filter(Boolean);
	return posix.join(share.guest, ...rest);
}

/**
 * The guest of `launch`: exactly the shares it is allowed, the proxy as its only way out, and its
 * environment for the guest.
 *
 * It writes its working directory when the connector made it for the launch (`own`) and the folders
 * it is given to write (`writable`, its agent state): nothing else, and none of it outside the
 * connector's state directory. It reads the rest of what it owns (its token folder), a working
 * directory that isn't its own, and what it reads (`reads`: a Planner's own checkout, the objects
 * of the repository its own was cloned from). Shares never hold one another; a launch whose places
 * would is refused, naming them.
 */
export function vmSpec(launch: VmLaunch, context: VmContext): VmSpec {
	let resolve = context.real ?? realPath;
	/** Each host path named through a link, and where it really is (see `inGuest`). */
	let named = new Map<string, string>();
	let real = (path: string) => {
		let found = resolve(path);
		if (found !== path) named.set(path, found);
		return found;
	};
	let base = real(context.base);
	let owned = new Set((launch.own ?? []).map(real));
	let repository = launch.repository;
	let snapshot = context.snapshot;
	if (
		snapshot && (real(snapshot.work) !== snapshot.work || real(snapshot.home) !== snapshot.home)
	) {
		throw new SandboxRefused(
			"Not run: a pool snapshot export leads to a different folder. Check the pool image helper.",
		);
	}
	// A restored launch's working directory is the guest's own, inside its restored work: what the
	// guest left there, links included, is never followed on the host, nor shared again.
	let guestCwd = !!snapshot && !repository;
	let fastForward = launch.fastForward;
	if (
		fastForward
		&& (!guestCwd || !FAST_FORWARD_FOLDER.test(fastForward.folder)
			|| (fastForward.head === undefined) !== (fastForward.source === undefined)
			|| (fastForward.head !== undefined && !/^[0-9a-f]{40,64}$/.test(fastForward.head)))
	) {
		throw new SandboxRefused(
			"Not run: only a restored Planner moves to its branch's head, and only to a commit hash, through a folder its image named.",
		);
	}
	if (
		snapshot && !repository
		&& (!posix.isAbsolute(launch.cwd) || posix.normalize(launch.cwd) !== launch.cwd
			|| !within(launch.cwd, snapshot.work))
	) {
		throw new SandboxRefused(
			`Not run: ${launch.cwd} isn't a folder of this Planner's restored files. Check the pool image helper.`,
		);
	}
	let cwd = repository ? undefined : guestCwd ? launch.cwd : real(launch.cwd);
	let writes = [
		...(launch.writable ?? []).map(real),
		...launch.agentHome ? [real(launch.agentHome)] : [],
	];
	for (let path of writes) {
		if (!within(path, base)) {
			throw new SandboxRefused(
				`Not run: ${path} is outside chopin's state directory, and a guest writes only what chopin made for it there.`,
			);
		}
	}
	if (snapshot) writes.push(snapshot.work, snapshot.home);
	let cwdRead = cwd && !guestCwd ? [cwd] : [];
	let reads = [
		...[...owned].filter(path => !writes.includes(path)),
		...cwdRead,
		...(launch.reads ?? []).map(real),
		// The git directory a guest repository is cloned from: read whole, never written.
		...repository ? [real(repository.source)] : [],
		...fastForward?.source ? [real(fastForward.source)] : [],
	];
	// Never written through a folder it writes: what it may only read (its checkout, the git directory
	// its repository is cloned from, its tokens, a working directory not its own) at or inside a folder
	// it writes is refused, as a share can't be read-only inside a writable one.
	let readOnly = [
		...(launch.reads ?? []).map(real),
		...repository ? [real(repository.source)] : [],
		...fastForward?.source ? [real(fastForward.source)] : [],
		...[...owned].filter(path => !writes.includes(path)),
		...cwdRead.filter(path => !owned.has(path)),
	];
	for (let path of readOnly) {
		let writable = writes.find(other => within(path, other));
		if (writable) {
			throw new SandboxRefused(
				`Not run: ${writable} would be shared writable and holds ${path}, which a sandbox may only read.`,
			);
		}
	}
	let places: Array<{ host: string; mode: "ro" | "rw" }> = [];
	let add = (host: string, mode: "ro" | "rw") => {
		let same = places.find(place => place.host === host);
		if (same) {
			if (mode === "rw") same.mode = "rw";
			return;
		}
		places.push({ host, mode });
	};
	for (let path of writes) add(path, "rw");
	for (let path of reads) add(path, "ro");
	// A folder it only reads inside another it is given (a checkout's own `.git`) is in that one,
	// which, as above, is never one it writes but where it is its own.
	places = places.filter(place =>
		place.mode === "rw"
		|| !places.some(other => other !== place && within(place.host, other.host))
	);
	for (let place of places) {
		let holder = places.find(other => other !== place && within(place.host, other.host));
		if (holder) {
			throw new SandboxRefused(
				`Not run: ${holder.host} holds ${place.host}, and a sandbox can't be given a folder inside another it is given.`,
			);
		}
		if (within(base, place.host)) {
			throw new SandboxRefused(
				`Not run: ${place.host} holds chopin's state directory, which no guest may see. Move it with CHOPIN_HOME.`,
			);
		}
	}
	let shares: Share[] = places.map(place => {
		// The guest sees each share where the host has it, so the paths a launch's environment names
		// and git's absolute pointers mean the same on both sides.
		checkGuestPath(place.host, place.host);
		return { host: place.host, guest: place.host, mode: place.mode };
	});
	// Every host path the guest is told of, in its environment, its command or as its working
	// directory, is named where the guest has it: no value names a path it doesn't have. A URL on
	// the host's loopback its proxy lets it reach is named by the host's name in the guest.
	let guest = (value: string) => inGuest(value, shares, named) ?? value;
	let reached = (value: string) => hostLoopbackInGuest(value, context.hosts ?? []);
	let environment: Record<string, string> = {};
	for (let [name, value] of Object.entries(launch.env)) {
		if (value === undefined || /^(https?|all|no)_proxy$/i.test(name)) continue;
		if (WINDOWS_ONLY.has(name.toUpperCase())) continue;
		// What the guest does before its agent is the spec's alone: no launch's own variables say it.
		if (/^CHOPIN_GUEST_/i.test(name)) continue;
		environment[name] = reached(guest(value));
	}
	let home = snapshot?.home ?? (launch.agentHome ? real(launch.agentHome) : "/tmp/home");
	if (repository) {
		Object.assign(environment, {
			CHOPIN_GUEST_REPOSITORY: repository.path,
			CHOPIN_GUEST_SOURCE: real(repository.source),
			...repository.dissociate ? { CHOPIN_GUEST_DISSOCIATE: "1" } : {},
			...repository.origin ? { CHOPIN_GUEST_ORIGIN: reached(repository.origin) } : {},
			...repository.commit ? { CHOPIN_GUEST_COMMIT: repository.commit } : {},
			...repository.branch ? { CHOPIN_GUEST_BRANCH: repository.branch } : {},
		});
	}
	if (fastForward) {
		Object.assign(environment, {
			...fastForward.source && fastForward.head
				? { CHOPIN_GUEST_SOURCE: real(fastForward.source), CHOPIN_GUEST_HEAD: fastForward.head }
				: {},
			CHOPIN_GUEST_STAGING: fastForward.folder,
		});
	}
	let configs = Number(environment.GIT_CONFIG_COUNT ?? 0) || 0;
	Object.assign(environment, {
		...context.image.environment,
		PATH: [...context.image.path, ...GUEST_PATH].join(":"),
		HOME: home,
		TMPDIR: "/tmp",
		// The guest's user owns none of the shared files: they are the connector's user's, open to it.
		GIT_CONFIG_COUNT: String(configs + 1),
		[`GIT_CONFIG_KEY_${configs}`]: "safe.directory",
		[`GIT_CONFIG_VALUE_${configs}`]: "*",
	});
	for (let name of ["TMP", "TEMP"]) delete environment[name];
	if (!launch.command[0]) throw new SandboxRefused("Not run: there is no command.");
	// The program, and `env` before it, by the names the guest finds them by on its PATH.
	let at = programAt(launch.command);
	let command = launch.command.map((word, index) =>
		index === 0 || index === at ? guestProgram(word, "linux") : guest(word)
	);
	return {
		shares,
		environment,
		// The tools' directories come first on the guest's PATH: a program by any host path runs as
		// they installed it.
		command: repository
			? ["/bin/sh", "-c", PREPARE, "chopin-launch", ...command]
			: fastForward
			? ["/bin/sh", "-c", FAST_FORWARD, "chopin-launch", ...command]
			: command,
		cwd: cwd ? inGuest(cwd, shares, named) ?? cwd : "/",
	};
}

/**
 * The program a host command names, as the guest finds it on its PATH: its file name, without the
 * `.exe` or `.cmd` a Windows install gives it.
 */
export function guestProgram(program: string, platform: NodeJS.Platform) {
	let name = (platform === "win32" ? win32 : posix).basename(program);
	return platform === "win32" ? name.replace(/\.(exe|cmd|bat|ps1)$/i, "") : name;
}

/**
 * Where `command` names the program it runs: after `env` and its VAR=VALUE assignments, when it
 * starts with `env` or an absolute path to it, else its first word.
 */
export function programAt(command: string[]) {
	let first = command[0] ?? "";
	if (first !== "env" && !(posix.isAbsolute(first) && posix.basename(first) === "env")) return 0;
	let at = 1;
	while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(command[at] ?? "")) at++;
	return command[at] && !command[at]!.startsWith("-") ? at : 0;
}

/**
 * The hosts a guest reaches without the proxy (`NO_PROXY`): its own loopback, where a server it
 * starts listens (a test's web server, a browser's WebDriver), with `::1` also in brackets, as Node
 * (`NODE_USE_ENV_PROXY`) and Python match a URL's IPv6 host. The proxy is on the host, whose loopback
 * isn't the guest's, and refuses every request for one.
 */
export const GUEST_NO_PROXY = "localhost,127.0.0.1,::1,[::1]";

/** The port a URL of each scheme the connector hands a guest means when it names none. */
const DEFAULT_PORTS: Readonly<Record<string, number>> = {
	http: 80,
	ws: 80,
	https: 443,
	wss: 443,
	postgres: 5432,
	postgresql: 5432,
};

/**
 * `url` (`scheme://…`) with its host renamed {@link HOST_NAME} when it is a loopback (see
 * `loopbackName`) on a port `allowed` takes, its own or its scheme's; undefined for any other. The
 * host is read as a URL parser reads an authority: after its last `@`, before its port, and before
 * the first `/`, `?`, `#` or `\`; one with a port that is no number is no URL's.
 */
export function loopbackUrlInGuest(
	url: string,
	allowed: (port: number) => boolean,
): string | undefined {
	let scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(url);
	if (!scheme) return undefined;
	let start = scheme[0].length;
	let end = url.slice(start).search(/[/?#\\]/);
	let authority = url.slice(start, end < 0 ? undefined : start + end);
	let at = authority.lastIndexOf("@") + 1;
	let parts = /^(\[[^\]]*\]|[^:]*)(?::(\d*))?$/.exec(authority.slice(at));
	if (!parts || !loopbackName(parts[1]!)) return undefined;
	let port = parts[2] ? Number(parts[2]) : DEFAULT_PORTS[scheme[1]!.toLowerCase()];
	if (port === undefined || port > 65_535 || !allowed(port)) return undefined;
	return url.slice(0, start + at) + HOST_NAME + url.slice(start + at + parts[1]!.length);
}

/**
 * `value` with each URL in it on the host's loopback that `hosts`, the proxy's list, lets a guest
 * reach there naming the host as the guest reaches it, by {@link HOST_NAME} (see
 * `loopbackUrlInGuest`): in the guest, `localhost` and `127.0.0.1` are its own. Any other URL is
 * left as it is, one on the guest's own loopback among them.
 */
export function hostLoopbackInGuest(value: string, hosts: readonly string[]): string {
	return value.replace(
		/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`\\,;]*/gi,
		url => loopbackUrlInGuest(url, port => !!loopbackEntry(hosts, port)) ?? url,
	);
}

/** Unpacks a package archive into a folder: `tar` reads `.tar.gz` and, on Windows 10 and later, `.zip`. */
export type Unpacker = (archive: string, into: string) => Promise<void>;
