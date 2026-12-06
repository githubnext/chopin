import { posix } from "node:path";
import { credentialFolder } from "./guest-protocol";
import { FAST_FORWARD_FOLDER, GUEST_WORK, within } from "./launch-spec";
import { type Launch, SandboxRefused } from "./sandbox";

/**
 * How a launch runs in a whole-disk guest machine, where nothing of the host's file system is shared:
 * its credentials go to its own folder on the guest's tmpfs (`credentialFolder`), its work and its
 * agent's state are on the guest's own disk, and the tools disk (`/opt/chopin`) is the only folder
 * the host provides. Any other host folder a launch names refuses it, naming the field and the folder.
 */

/** The guest's home for a launch, on its own disk, which runs as root: the agent's state lasts here. */
export const GUEST_HOME = "/root";

/** The read-only tools disk the host provides, the one host-made folder a guest launch may read. */
export const GUEST_TOOLS = "/opt/chopin";

/** A launch's PATH in its guest: the tools disk's Node.js first, then the guest's own. */
export const GUEST_LAUNCH_PATH =
	"/opt/chopin/node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/** What the guest's launcher starts for a launch. */
export type GuestLaunchPlan = {
	argv: string[];
	env: Record<string, string>;
	cwd: string;
	/** The host token folder whose files are the launch's credentials (see `mirrorCredentials`). */
	tokens?: string;
	/**
	 * A restored Planner's move to its branch's head, which its guest makes before the agent starts:
	 * from the guest's own repository, never a host git directory.
	 */
	fastForward?: { folder: string; head?: string };
};

/**
 * What `launch`, `launchId` in its guest, runs as there. Its working directory and command are the
 * guest's own; `tokens` is its token folder on the host, whose files it reads at
 * `credentialFolder(launchId)` in its guest, and `agentHome` its agent's state, at `GUEST_HOME`. The
 * environment's values that name either are named as the guest has them; one that names any other
 * folder of `base`, the connector's state directory, refuses the launch, as do the launch's fields a
 * guest machine has no counterpart for.
 */
export function guestLaunchPlan(
	launch: Launch,
	context: { launchId: string; base: string; tokens?: string },
): GuestLaunchPlan {
	let refuse = (field: string, value: string) => {
		throw new SandboxRefused(
			`Not run in a guest machine: its ${field} names ${value}, a folder of this machine that a guest machine has no copy of.`,
		);
	};
	let credentials = credentialFolder(context.launchId);
	let { tokens } = context;
	let agentHome = launch.agentHome;
	// What a guest machine has instead: credentials on its tmpfs, the agent's state in its home.
	let mapped = new Map<string, string>([
		...tokens ? [[tokens, credentials] as [string, string]] : [],
		...agentHome ? [[agentHome, GUEST_HOME] as [string, string]] : [],
	]);
	for (let own of launch.own ?? []) {
		if (!mapped.has(own)) refuse("own", own);
	}
	for (let path of launch.writable ?? []) {
		if (path !== agentHome) refuse("writable", path);
	}
	for (let path of launch.reads ?? []) {
		if (!within(path, GUEST_TOOLS)) refuse("reads", path);
	}
	if (launch.repository) refuse("repository", launch.repository.source);
	if (launch.disk) refuse("disk", launch.disk);
	if (launch.snapshot) refuse("snapshot", launch.snapshot.exportsDirectory);
	// A move to the branch's head is the guest's own, from its own repository: no host git directory.
	let fastForward = launch.fastForward;
	if (fastForward?.source) refuse("fastForward", fastForward.source);
	if (
		fastForward
		&& (!FAST_FORWARD_FOLDER.test(fastForward.folder)
			|| (fastForward.head !== undefined && !/^[0-9a-f]{40,64}$/.test(fastForward.head)))
	) {
		throw new SandboxRefused(
			"Not run in a guest machine: its move to the branch's head names a folder or a commit it can't use.",
		);
	}
	let cwd = launch.cwd;
	if (!posix.isAbsolute(cwd) || posix.normalize(cwd) !== cwd || !within(cwd, GUEST_WORK)) {
		refuse("cwd", cwd);
	}
	/** One path, of `field`, as the guest has it: a mapped folder's path there, or itself. */
	let pathInGuest = (field: string, part: string) => {
		if (!posix.isAbsolute(part)) return part;
		let path = posix.normalize(part);
		for (let [host, guest] of mapped) {
			if (path === host) return guest;
			if (within(path, host)) return posix.join(guest, posix.relative(host, path));
		}
		// Any other folder of the connector's own state directory exists only on the host.
		if (within(path, context.base)) refuse(field, part);
		return part;
	};
	/**
	 * `value`, of `field`, as the guest has it: each path in it, whether alone, in a `:` list, or
	 * after a `=` as an option's (`--env-file=PATH`), checked and named as the guest has it.
	 */
	let inGuest = (field: string, value: string) =>
		value.split(/([:=])/).map(part =>
			part === ":" || part === "=" ? part : pathInGuest(field, part)
		)
			.join("");
	let env: Record<string, string> = {};
	for (let [name, value] of Object.entries(launch.env)) {
		if (value !== undefined) env[name] = inGuest(`environment's ${name}`, value);
	}
	// The launcher adds nothing of its own: a launch runs as root, at home in its guest.
	env.HOME = GUEST_HOME;
	env.USER = "root";
	env.LOGNAME = "root";
	env.PATH = GUEST_LAUNCH_PATH;
	return {
		argv: launch.command.map(arg => inGuest("command", arg)),
		env,
		cwd,
		...tokens ? { tokens } : {},
		...fastForward
			? {
				fastForward: {
					folder: fastForward.folder,
					...fastForward.head === undefined ? {} : { head: fastForward.head },
				},
			}
			: {},
	};
}
