import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAuth } from "./auth/config";
import { LocalCredentials, type NativeSecrets } from "./auth/local-store";
import { stateDirectory } from "./harness/atomic/workspace";

/**
 * The HOME this process has now, as the test preload sets it on macOS after Bun read it for
 * `homedir()`, and as a person may set it: every per-user place the server derives is under it.
 */
let saved = { ...process.env };
let fresh = "";
beforeEach(async () => {
	fresh = await realpath(await mkdtemp(join(tmpdir(), "chopin-home-")));
	process.env.HOME = fresh;
	for (let name of ["XDG_STATE_HOME", "XDG_CONFIG_HOME", "CHOPIN_LOCAL_CREDENTIALS_DIR"]) {
		delete process.env[name];
	}
});
afterEach(async () => {
	process.env = { ...saved };
	await rm(fresh, { recursive: true, force: true });
});

const SECRETS: NativeSecrets = {
	get: async () => null,
	set: async () => {},
	delete: async () => false,
};

test.skipIf(process.platform === "win32")(
	"the Planner's state, local sign-in's folder and a ~ in a credentials folder are under the HOME this process has now",
	() => {
		let darwin = process.platform === "darwin";
		expect(stateDirectory()).toBe(
			darwin
				? join(fresh, "Library", "Application Support", "Chopin")
				: join(fresh, ".local", "state", "chopin"),
		);
		Object.assign(process.env, {
			AUTH_MODE: "local",
			GITHUB_APP_SLUG: "chopin-test",
			GITHUB_APP_CLIENT_ID: "client",
			GITHUB_APP_CLIENT_SECRET: "secret",
			APP_ORIGIN: "http://127.0.0.1:8787",
			SESSION_ENCRYPTION_KEY: "0".repeat(64),
		});
		expect(loadAuth(8787, "127.0.0.1").local?.credentialsDir).toBe(
			darwin ? `${fresh}/Library/Application Support/Chopin` : `${fresh}/.config/chopin`,
		);
		let store = new LocalCredentials("~/credentials", SECRETS);
		let named = {
			installation: "one",
			origin: "http://127.0.0.1:8787",
			clientId: "client",
			bindingId: "binding",
		};
		expect(store.path(named)).toStartWith(join(fresh, "credentials") + "/");
	},
);
