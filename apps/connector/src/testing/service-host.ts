import { join } from "node:path";
import type { Outcome, ServiceHost } from "../service";

/**
 * A stand-in for this machine's service manager, for a test that runs chopin's CLI in this process
 * (`runCli`, `connect`) or a service function (`installService` and the rest): the user ada in
 * `home`, a folder of the test's own, and a runner that records each call as one line (`calls`)
 * and answers from `answer`, else with success and no output. systemd's record of who lingers is
 * read in `home` too. The real one (`systemHost`) refuses under `bun test`.
 */
export function recordingHost(
	home: string,
	options: {
		platform?: NodeJS.Platform;
		env?: ServiceHost["env"];
		answer?: (line: string) => Partial<Outcome> | undefined;
	} = {},
) {
	let calls: string[] = [];
	let host: ServiceHost = {
		platform: options.platform ?? "linux",
		home,
		user: "ada",
		uid: 501,
		lingerDirectory: join(home, "linger"),
		env: options.env ?? { PATH: "/usr/bin:/bin" },
		async run(command, args) {
			let line = [command, ...args].join(" ");
			calls.push(line);
			return { code: 0, stdout: "", stderr: "", ...options.answer?.(line) };
		},
		sleep: async () => {},
	};
	return { host, calls };
}
