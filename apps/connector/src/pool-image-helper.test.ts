import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askImageHelper } from "./pool-image-helper";

/** A helper that refuses every request with `code`. */
async function refusingHelper(code: unknown) {
	let folder = await mkdtemp(join(tmpdir(), "helper-"));
	let path = join(folder, "helper.sock");
	let server = createServer(socket => {
		socket.once("data", () => socket.end(`${JSON.stringify({ ok: false, code, message: "x" })}\n`));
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
