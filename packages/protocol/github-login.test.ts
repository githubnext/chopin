import { expect, test } from "bun:test";
import { GITHUB_LOGIN, isGitHubLogin } from "./github-login";
import { reasonOf, RUN_REASONS } from "./reasons";

/** Logins drawn with a fixed seed, of every length and character a login may hold. */
function logins(count: number): string[] {
	let seed = 42;
	let random = (below: number) => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
		return ((t ^ (t >>> 14)) >>> 0) % below;
	};
	let alnum = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
	let inner = `${alnum}-_`;
	return Array.from({ length: count }, () => {
		let length = 1 + random(39);
		let login = alnum[random(alnum.length)]!;
		for (let at = 1; at < length; at++) {
			let last = at === length - 1;
			let from = last ? `${alnum}_` : inner;
			login += from[random(from.length)]!;
		}
		return login;
	});
}

test("reads every login GitHub gives a person, an Enterprise Managed User's with its _code too", () => {
	let given = [
		"a",
		"mona",
		"octo-cat",
		"alice_corp",
		"bob-smith_acme",
		"x1_y2",
		`a${"b".repeat(38)}`,
		...logins(2_000),
	];
	for (let login of given) {
		expect({ login, read: isGitHubLogin(login) }).toEqual({ login, read: true });
		// Every reason that names a login reads it back.
		let stopped = RUN_REASONS["stopped-in-chopin"](login);
		expect({ login, code: reasonOf(stopped) }).toEqual({ login, code: "stopped-in-chopin" });
	}
});

test("reads nothing else as a login", () => {
	for (
		let text of [
			"",
			"-mona",
			"_mona",
			"mona-",
			"mo na",
			"mona!",
			"mona@corp",
			`a${"b".repeat(39)}`,
		]
	) {
		expect({ text, read: isGitHubLogin(text) }).toEqual({ text, read: false });
	}
	expect(reasonOf("Stopped in Chopin by @-mona.")).toBeUndefined();
	expect(new RegExp(GITHUB_LOGIN).source).toBe(GITHUB_LOGIN);
});
