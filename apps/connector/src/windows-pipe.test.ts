import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { askPipe, PipeFailed, trustedServer } from "./windows-pipe";

const HELPER = "C:\\Program Files\\Chopin\\chopin-session-helper.exe";

test("only the helper's own program, running as LocalSystem, on a pipe LocalSystem owns, is a pipe's trusted server", () => {
	let helper = { user: "S-1-5-18", image: HELPER, owner: "S-1-5-18" };
	expect(trustedServer(helper, HELPER)).toBe(true);
	expect(trustedServer({ ...helper, image: HELPER.toUpperCase() }, HELPER)).toBe(true);
	expect(trustedServer({ ...helper, user: "S-1-5-21-1-2-3-1001" }, HELPER)).toBe(false);
	expect(
		trustedServer({ ...helper, image: "C:\\Users\\eve\\chopin-session-helper.exe" }, HELPER),
	).toBe(false);
	// A pipe another user made, whose maker's process number the helper's process now has: only
	// LocalSystem can make a pipe LocalSystem owns.
	expect(trustedServer({ ...helper, owner: "S-1-5-21-1-2-3-1001" }, HELPER)).toBe(false);
	expect(trustedServer({ ...helper, owner: "S-1-5-32-544" }, HELPER)).toBe(false);
});

test.skipIf(process.platform !== "win32")(
	"a pipe someone else serves under the helper's name is sent nothing",
	async () => {
		let pipe = `\\\\.\\pipe\\chopin-squat-${randomBytes(4).toString("hex")}`;
		let heard = "";
		let server = createServer(socket => socket.on("data", chunk => heard += chunk));
		await new Promise<void>(resolve => server.listen(pipe, resolve));
		try {
			let refused = await askPipe(
				pipe,
				"ChopinSessionHelper",
				HELPER,
				'{"op":"attach","secret":"the launch secret"}\n',
				1_000,
			).then(
				() => undefined,
				error => error,
			);
			expect(refused).toBeInstanceOf(PipeFailed);
			expect((refused as PipeFailed).reason).toBe("untrusted");
			await Bun.sleep(200);
			expect(heard).toBe("");
		} finally {
			server.close();
		}
	},
);
