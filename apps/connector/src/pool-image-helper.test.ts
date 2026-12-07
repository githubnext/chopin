import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConnectorError } from "./mcp";
import { askImageHelper, helperLogHint, pinOom } from "./pool-image-helper";
import { HOST_FACTS, type PathFacts } from "./snapshot-engine";

/** A helper that refuses every request with `code`, saying `said` (none where it is undefined). */
async function refusingHelper(code: unknown, ...said: [unknown?]) {
	let message = said.length ? said[0] : "x";
	let folder = await mkdtemp(join(tmpdir(), "helper-"));
	let path = join(folder, "helper.sock");
	let server = createServer(socket => {
		socket.once("data", () => socket.end(`${JSON.stringify({ ok: false, code, message })}\n`));
	});
	await new Promise<void>(resolve => server.listen(path, resolve));
	return {
		path,
		async close() {
			await new Promise<void>(resolve => server.close(() => resolve()));
			await rm(folder, { recursive: true, force: true });
		},
	};
}

test.skipIf(process.platform === "win32")(
	"attach-disk refusal with attached reports pool-image-attached",
	async () => {
		let helper = await refusingHelper("attached");
		try {
			await expect(
				askImageHelper(helper.path, { op: "attach-disk" }, new AbortController().signal),
			).rejects.toMatchObject({ code: "pool-image-attached" });
		} finally {
			await helper.close();
		}
	},
);

test.skipIf(process.platform === "win32")(
	"a helper's refusal names the request and the helper's code, for the machine log and Chopin",
	async () => {
		let helper = await refusingHelper("digest-mismatch");
		try {
			await expect(
				askImageHelper(helper.path, { op: "adopt-base" }, new AbortController().signal),
			).rejects.toThrow("The pool image helper refused adopt-base (digest-mismatch).");
		} finally {
			await helper.close();
		}
	},
);

test.skipIf(process.platform === "win32")(
	"a helper code that isn't a plain code is never repeated",
	async () => {
		for (let code of ["../etc/passwd", "sas=secret value", 7, undefined]) {
			let helper = await refusingHelper(code);
			try {
				let refused = await askImageHelper(
					helper.path,
					{ op: "attach" },
					new AbortController().signal,
				)
					.catch((error: Error) => error.message);
				expect(refused).toBe(
					"The pool image helper refused attach (unknown). Check the helper's service logs.",
				);
			} finally {
				await helper.close();
			}
		}
	},
);

test.skipIf(process.platform === "win32")(
	"an image too large for the helper to check is said in the helper's own words, as its own error",
	async () => {
		let said =
			"The digest of the image planner-1 would read 25.3 GiB of data, more than the 24.0 GiB the helper can check before the connector stops waiting, so it isn't checked.";
		for (let op of ["attach", "checkpoint", "adopt-base"]) {
			let helper = await refusingHelper("image-too-large", said);
			try {
				let error = await askImageHelper(helper.path, { op }, new AbortController().signal)
					.catch((error: ConnectorError) => error);
				expect((error as ConnectorError).code, op).toBe("pool-image-too-large");
				expect((error as ConnectorError).message, op).toBe(said);
			} finally {
				await helper.close();
			}
		}
		// Words that aren't one plain line, or that name a path, aren't repeated; the error is still
		// the size's.
		for (
			let message of [
				"The image /var/lib/chopin-snapshots/images/planner-1.img is 30 GiB.",
				"The image C:\\images\\planner-1.img is 30 GiB.",
				"too large\u001b[31m",
				"too large\nsecond line",
				"x".repeat(301),
				"",
				"   ",
				7,
				undefined,
			]
		) {
			let helper = await refusingHelper("image-too-large", message);
			try {
				let error = await askImageHelper(
					helper.path,
					{ op: "attach" },
					new AbortController().signal,
				).catch((error: ConnectorError) => error);
				expect((error as ConnectorError).code, JSON.stringify(message)).toBe(
					"pool-image-too-large",
				);
				expect((error as ConnectorError).message, JSON.stringify(message)).toBe(
					"The pool image helper found the image too large to check (image-too-large). Check the helper's service logs.",
				);
			} finally {
				await helper.close();
			}
		}
		// A request or signed object over its length is the helper's generic refusal, not the image's.
		let helper = await refusingHelper("too-large", "A request is one line of at most 4096 bytes.");
		try {
			let error = await askImageHelper(helper.path, { op: "attach" }, new AbortController().signal)
				.catch((error: ConnectorError) => error);
			expect((error as ConnectorError).code).toBe("pool-image-helper");
			expect((error as ConnectorError).message).toBe(
				"The pool image helper refused attach (too-large). Check the helper's service logs.",
			);
		} finally {
			await helper.close();
		}
	},
);

const PATH = "/run/pool-images/helper.sock";

test("the helper's log is named from the socket unit that listens on its path", () => {
	// A socket that starts one service per connection names none it activates while none runs.
	let perConnection = [
		"0.0.0.0:22                     ssh.socket          ssh.service",
		`${PATH}   images.socket   -`,
	].join("\n");
	expect(helperLogHint(PATH, perConnection)).toBe(
		"See its log: journalctl -u images.socket -u 'images@*.service'",
	);
	// While connections are served, it names their running services, one line each; the log covers
	// them all, not just the first.
	let serving = [
		`${PATH}   images.socket   images@1-26-3861965_70965298-0.service`,
		"                               images@0-25-3861965_70965298-0.service",
	].join("\n");
	expect(helperLogHint(PATH, serving)).toBe(
		"See its log: journalctl -u images.socket -u 'images@*.service'",
	);
	// A socket that starts one service for every connection names it.
	expect(helperLogHint(PATH, `${PATH} images.socket images.service`)).toBe(
		"See its log: journalctl -u images.socket -u images.service",
	);
	// A unit name with systemd's escapes in it stays one shell word.
	expect(helperLogHint(PATH, `${PATH} pool\\x2dimages.socket pool\\x2dimages.service`)).toBe(
		"See its log: journalctl -u 'pool\\x2dimages.socket' -u 'pool\\x2dimages.service'",
	);
});

test("without a socket unit listening on the helper's path, the hint says how to find the one that serves it", () => {
	let find =
		`Find the unit that serves it: systemctl list-sockets --all --full | grep -F -- ${PATH}`;
	expect(helperLogHint(PATH, "0.0.0.0:22 ssh.socket ssh.service")).toBe(find);
	expect(helperLogHint(PATH, undefined)).toBe(find);
	// Only the path itself matches, never one it is part of.
	expect(helperLogHint(PATH, `${PATH}.old images.socket -`)).toBe(find);
	// A path with a quote in it stays one shell word.
	expect(helperLogHint("/run/it's.sock", undefined)).toBe(
		"Find the unit that serves it: systemctl list-sockets --all --full | grep -F -- '/run/it'\\''s.sock'",
	);
});

/** A helper that answers each request with `reply`, keeping the lines it was sent. */
async function answeringHelper(reply: Record<string, unknown>) {
	let folder = await mkdtemp(join(tmpdir(), "helper-"));
	let path = join(folder, "helper.sock");
	let lines: string[] = [];
	let server = createServer(socket => {
		socket.once("data", chunk => {
			lines.push(String(chunk));
			socket.end(`${JSON.stringify(reply)}\n`);
		});
	});
	await new Promise<void>(resolve => server.listen(path, resolve));
	return {
		path,
		lines,
		async close() {
			await new Promise<void>(resolve => server.close(() => resolve()));
			await rm(folder, { recursive: true, force: true });
		},
	};
}

/** A machine whose helper socket at `socket` is root's, closed to others, in root's folders. */
function rootsSocket(socket: string, owner = 0): PathFacts {
	return {
		...HOST_FACTS,
		uid: 1000,
		lstat: path => ({
			uid: path === socket ? owner : 0,
			mode: path === socket ? 0o660 : 0o755,
			isFile: () => false,
			isDirectory: () => path !== socket,
			isSocket: () => path === socket,
		}),
		realpath: path => path,
		statfs: () => ({ type: 0xef53 }),
	};
}

test.skipIf(process.platform === "win32")(
	"a build's pin asks the helper for its shell's pid and start time as whole numbers, and only a helper whose socket only root could have placed",
	async () => {
		let helper = await answeringHelper({ ok: true, op: "pin-oom" });
		try {
			await pinOom(helper.path, 4242, 981234, rootsSocket(helper.path));
			// The line the helper reads: `startTime` a whole number from 0, as it requires.
			expect(helper.lines).toEqual(['{"op":"pin-oom","pid":4242,"startTime":981234}\n']);
			// A socket the pool user could have placed is never asked.
			await expect(pinOom(helper.path, 4242, 981234, rootsSocket(helper.path, 1000)))
				.rejects.toThrow(
					"The pool image helper's socket isn't one only root could have placed, so chopin won't ask it to pin a build's out-of-memory score.",
				);
			expect(helper.lines).toHaveLength(1);
		} finally {
			await helper.close();
		}
	},
);
