import { describe, expect, test } from "bun:test";

import {
	absentWarning,
	CredentialsUsage,
	EXIT,
	parseCredentialsArgs,
	parseForm,
	report,
	runCredentials,
} from "./credentials";

import type { CredentialCensus, CredentialFormStore } from "./port";

const VERSION =
	"kv:https://vault.vault.azure.net/keys/chopin-credentials/0123456789abcdef0123456789abcdef";
const ATTEMPT = "0b7c1a5e-1f2d-4c3b-9a8e-6d5f4e3c2b1a";

function census(over: Partial<CredentialCensus> = {}): CredentialCensus {
	return {
		form: VERSION,
		retiringSince: new Date("2026-12-06T23:00:00.000Z"),
		fencedAt: new Date("2026-12-06T23:00:01.000Z"),
		sealed: [],
		unknown: [],
		custody: [],
		legacyClaims: [],
		untagged: [],
		inUse: [{ form: "local", count: 4 }],
		...over,
	};
}

/** A store whose every answer a test gives, recording what it was asked. */
function store(answers: Partial<CredentialFormStore>) {
	let asked: string[] = [];
	let record =
		<T extends unknown[], R>(name: string, answer?: (...args: T) => Promise<R>) =>
		async (...args: T): Promise<R> => {
			asked.push(`${name}(${args.map(value => String(value)).join(", ")})`);
			if (!answer) throw new Error(`${name} wasn't expected`);
			return answer(...args);
		};
	let fake = {
		intend: record("intend", answers.intend),
		settle: record("settle", answers.settle),
		unknown: record("unknown", answers.unknown),
		custody: record("custody", answers.custody),
		retire: record("retire", answers.retire),
		fence: record("fence", answers.fence),
		census: record("census", answers.census),
		acknowledge: record("acknowledge", answers.acknowledge),
		acknowledgeLegacy: record("acknowledgeLegacy", answers.acknowledgeLegacy),
		quiesced: record("quiesced", answers.quiesced),
		unretire: record("unretire", answers.unretire),
	} as CredentialFormStore;
	return { fake, asked };
}

async function run(args: string[], answers: Partial<CredentialFormStore>) {
	let lines: string[] = [];
	let { fake, asked } = store(answers);
	let status = await runCredentials(parseCredentialsArgs(args), fake, line => lines.push(line));
	return { status, lines, asked };
}

describe("the forms an operator names", () => {
	test("takes a key version, every Key Vault form, or local, exactly as written", () => {
		expect(parseForm(VERSION)).toBe(VERSION);
		expect(parseForm("kv:*")).toBe("kv:*");
		expect(parseForm("local")).toBe("local");
	});

	test("refuses a key without its version, and says kv:* covers every version", () => {
		expect(() => parseForm("kv:https://vault.vault.azure.net/keys/chopin-credentials")).toThrow(
			"kv:https://vault.vault.azure.net/keys/chopin-credentials names no key version. A form names one version, such as kv:https://vault.vault.azure.net/keys/chopin-credentials/VERSION; to retire every version, when you unset CREDENTIAL_KEY_VAULT_KEY, use kv:*.",
		);
	});

	test("refuses a form written another way than Key Vault names it, since forms are compared byte for byte", () => {
		expect(() => parseForm(`${VERSION}/`)).toThrow(
			`Write the form exactly as Key Vault names the version, "${VERSION}": a form is compared byte for byte.`,
		);
		expect(() =>
			parseForm(
				"kv:https://VAULT.vault.azure.net/keys/chopin-credentials/0123456789abcdef0123456789abcdef",
			)
		)
			.toThrow(CredentialsUsage);
	});

	test("refuses what isn't a form, and a key that isn't Key Vault's", () => {
		expect(() => parseForm("kv1")).toThrow(
			'"kv1" isn\'t a form. A form is kv:<key identifier with its version>, kv:*, or local.',
		);
		expect(() => parseForm("kv:https://example.com/keys/a/0123456789abcdef0123456789abcdef"))
			.toThrow(
				CredentialsUsage,
			);
	});
});

describe("the command line", () => {
	test("takes each command with its one argument", () => {
		expect(parseCredentialsArgs(["census", "local"])).toEqual({ command: "census", form: "local" });
		expect(parseCredentialsArgs(["acknowledge", ATTEMPT.toUpperCase()])).toEqual({
			command: "acknowledge",
			attempt: ATTEMPT,
			stopped: false,
		});
		// --stopped confirms the attempt's process stopped, before or after the attempt.
		for (
			let args of [["acknowledge", ATTEMPT, "--stopped"], ["acknowledge", "--stopped", ATTEMPT]]
		) {
			expect(parseCredentialsArgs(args)).toEqual({
				command: "acknowledge",
				attempt: ATTEMPT,
				stopped: true,
			});
		}
		expect(parseCredentialsArgs(["acknowledge-legacy", "s1"])).toEqual({
			command: "acknowledge-legacy",
			session: "s1",
		});
		expect(parseCredentialsArgs(["acknowledge-legacy", "all"])).toEqual({
			command: "acknowledge-legacy-all",
		});
		expect(parseCredentialsArgs([])).toEqual({ command: "help" });
	});

	test("refuses a missing or extra argument, an attempt that isn't an id, and an unknown command", () => {
		expect(() => parseCredentialsArgs(["retire"])).toThrow("retire needs a form.");
		expect(() => parseCredentialsArgs(["census", "local", "local"])).toThrow(
			"census takes one argument, a form.",
		);
		expect(() => parseCredentialsArgs(["acknowledge-legacy"])).toThrow(
			"acknowledge-legacy needs the sign-in's id, as the census names it, or all.",
		);
		expect(() => parseCredentialsArgs(["quiesced"])).toThrow('"quiesced" isn\'t a command.');
		expect(() => parseCredentialsArgs(["acknowledge", "42"])).toThrow(
			"\"42\" isn't an attempt's id: copy it from the census, such as 0b7c1a5e-1f2d-4c3b-9a8e-6d5f4e3c2b1a.",
		);
		expect(() => parseCredentialsArgs(["fence", "local"])).toThrow('"fence" isn\'t a command.');
	});

	test("refuses --stopped on any command but acknowledge, an option it doesn't take, and --stopped twice", () => {
		for (
			let args of [["census", "local", "--stopped"], ["acknowledge-legacy", "--stopped", "all"]]
		) {
			expect(() => parseCredentialsArgs(args)).toThrow(
				"--stopped goes only with acknowledge, to confirm an attempt's process has stopped.",
			);
		}
		expect(() => parseCredentialsArgs(["acknowledge", ATTEMPT, "--force"])).toThrow(
			'"--force" isn\'t an option. The only option is --stopped, with acknowledge.',
		);
		expect(() => parseCredentialsArgs(["acknowledge", "--stopped", ATTEMPT, "--stopped"])).toThrow(
			"--stopped is given twice.",
		);
	});
});

describe("the census", () => {
	test("certifies a fenced form with nothing left, and says what the operator may do now", async () => {
		let result = await run(["census", VERSION], { census: async () => census() });
		expect(result.status).toBe(EXIT.done);
		expect(result.lines.at(-1)).toBe(
			`Certified: no stored credential is sealed under ${VERSION}, and none can be. You can now disable that key version.`,
		);
		expect(result.asked).toEqual([`census(${VERSION})`]);
	});

	test("certifies nothing before the fence, though nothing is left", () => {
		let { lines, certified } = report(census({ fencedAt: undefined }));
		expect(certified).toBe(false);
		expect(lines).toContain(
			`Not fenced: run \`bun run credentials retire ${VERSION}\`. A census before the fence certifies nothing.`,
		);
	});

	test("names what blocks it, each with its operator step, the oldest first, and never a secret", () => {
		let { lines, certified } = report(census({
			custody: [
				{
					attempt: ATTEMPT,
					kind: "login-renewal",
					table: "web_sessions",
					row: "s1",
					form: VERSION,
					createdAt: new Date("2026-12-06T22:00:00.000Z"),
					process: "chopin fence-v1 4242.ab12",
					running: true,
				},
				{
					attempt: "1b7c1a5e-1f2d-4c3b-9a8e-6d5f4e3c2b1a",
					kind: "ai-renewal",
					table: "ai_credentials",
					row: "u1\nopenai",
					form: VERSION,
					createdAt: new Date("2026-12-06T22:30:00.000Z"),
					unknownAt: new Date("2026-12-06T22:31:00.000Z"),
					process: "chopin fence-v1 4242.ab12",
					running: true,
				},
				{
					attempt: "2b7c1a5e-1f2d-4c3b-9a8e-6d5f4e3c2b1a",
					kind: "login-revocation",
					table: "web_sessions",
					row: "s5",
					form: VERSION,
					createdAt: new Date("2026-12-06T22:40:00.000Z"),
					process: "chopin fence-v1 1717.cd34",
					running: false,
				},
			],
			legacyClaims: [{
				sessionId: "s2",
				claim: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
				recordedAt: new Date("2026-12-06T21:00:00.000Z"),
				applicationName: "",
			}],
			untagged: [
				{ pid: 42, applicationName: "psql", connectedAt: new Date("2026-12-06T20:00:00.000Z") },
				{
					pid: 7,
					applicationName: "",
					client: "10.0.0.5",
					connectedAt: new Date("2026-12-06T19:00:00.000Z"),
				},
			],
			sealed: [
				{ column: "web_sessions.credential_ciphertext", count: 3, rows: ["s3", "s4"] },
				{ column: "repository_logins.ciphertext", count: 0, rows: [] },
			],
			unknown: [{ column: "ai_credentials.tokens", count: 1, rows: ["u2\nanthropic"] }],
		}));
		expect(certified).toBe(false);
		expect(lines.slice(4)).toEqual([
			"8 things keep it from being retired:",
			`- Custody record ${ATTEMPT}: a renewal of a sign-in, web_sessions s1, under ${VERSION}, since 2026-12-06T22:00:00.000Z. It is waiting for Key Vault or still under way in process "chopin fence-v1 4242.ab12": wait for it to finish, then run the census again.`,
			`- Custody record 1b7c1a5e-1f2d-4c3b-9a8e-6d5f4e3c2b1a: a renewal of an AI account, user u1, provider openai, under ${VERSION}, since 2026-12-06T22:30:00.000Z. Its outcome is unknown since 2026-12-06T22:31:00.000Z: run \`bun run credentials acknowledge 1b7c1a5e-1f2d-4c3b-9a8e-6d5f4e3c2b1a\`; that AI account may need connecting again.`,
			`- Custody record 2b7c1a5e-1f2d-4c3b-9a8e-6d5f4e3c2b1a: a revocation of a sign-in's grant, web_sessions s5, under ${VERSION}, since 2026-12-06T22:40:00.000Z. Process "chopin fence-v1 1717.cd34" has no connection open and its writer lease has ended, which doesn't show it stopped: it may yet store what it got. Once you've confirmed it has stopped and can't start again, run \`bun run credentials acknowledge 2b7c1a5e-1f2d-4c3b-9a8e-6d5f4e3c2b1a --stopped\`; that grant may stay unrevoked until it runs out.`,
			'- Claim deadbeef by an earlier release (application_name "") on sign-in s2, since 2026-12-06T21:00:00.000Z. An earlier release\'s renewal may still hold a token: stop every earlier release so none can start again, then run `bun run credentials acknowledge-legacy all`; or, once that process is gone, run `bun run credentials acknowledge-legacy s2`.',
			'- Connection pid 7 from an earlier release or another process (application_name "", client 10.0.0.5, connected 2026-12-06T19:00:00.000Z). Stop that process, or if it\'s gone end the connection with `SELECT pg_terminate_backend(7)`.',
			'- Connection pid 42 from an earlier release or another process (application_name "psql", connected 2026-12-06T20:00:00.000Z). Stop that process, or if it\'s gone end the connection with `SELECT pg_terminate_backend(42)`.',
			`- 3 values in web_sessions.credential_ciphertext (first rows: web_sessions s3; web_sessions s4) still sealed under ${VERSION}: run the census again once they're moved.`,
			"- 1 value in ai_credentials.tokens (rows: user u2, provider anthropic) whose bytes name no form: inspect those rows; the census doesn't certify while any is left.",
			"Not certified: do the step beside each item, then run the census again.",
		]);
	});

	test("exits 3 while anything blocks it", async () => {
		let result = await run(["census", "kv:*"], {
			census: async () =>
				census({
					form: "kv:*",
					sealed: [{ column: "ai_credentials.ciphertext", count: 1, rows: ["u1\nopenai"] }],
				}),
		});
		expect(result.status).toBe(EXIT.blocked);
		expect(result.lines).toContain(
			"- 1 value in ai_credentials.ciphertext (rows: user u1, provider openai) still sealed under any version of the Key Vault key (kv:*): run the census again once they're moved.",
		);
	});
});

describe("retiring a form", () => {
	test("begins the retirement, fences it, and certifies it with the census after the fence", async () => {
		let censuses = 0;
		let result = await run(["retire", VERSION], {
			retire: async () => new Date("2026-12-06T23:00:00.000Z"),
			fence: async () => ({ fencedAt: new Date("2026-12-06T23:00:01.000Z") }),
			// Before the fence, and nothing sealed under the version: possibly a form typed wrong.
			census: async () =>
				++censuses === 1 ? census({ retiringSince: undefined, fencedAt: undefined }) : census(),
		});
		expect(result.asked).toEqual([
			`census(${VERSION})`,
			`retire(${VERSION})`,
			`fence(${VERSION})`,
			`census(${VERSION})`,
		]);
		expect(result.status).toBe(EXIT.done);
		expect(result.lines[0]).toBe(
			`Warning: nothing is sealed under ${VERSION}; check it against the forms in use. Forms in use: local (4).`,
		);
		expect(result.lines[1]).toBe(`Retirement of ${VERSION} begun 2026-12-06T23:00:00.000Z.`);
	});

	test("warns of a key version nothing is sealed under, naming the forms in use, but refuses nothing", () => {
		expect(absentWarning(census({ fencedAt: undefined }))).toBe(
			`Warning: nothing is sealed under ${VERSION}; check it against the forms in use.`,
		);
		// In use, already fenced, every version, or SESSION_ENCRYPTION_KEY alone: nothing to warn of.
		expect(absentWarning(census({ fencedAt: undefined, inUse: [{ form: VERSION, count: 1 }] })))
			.toBeUndefined();
		expect(absentWarning(census())).toBeUndefined();
		expect(absentWarning(census({ form: "kv:*", fencedAt: undefined }))).toBeUndefined();
		expect(absentWarning(census({ form: "local", fencedAt: undefined, inUse: [] })))
			.toBeUndefined();
	});

	test("stops before the census while earlier releases' claims keep the fence from being set, and exits 3", async () => {
		let result = await run(["retire", "kv:*"], {
			census: async () => census({ form: "kv:*", fencedAt: undefined }),
			retire: async () => new Date("2026-12-06T23:00:00.000Z"),
			fence: async () => ({
				legacyClaims: [{
					sessionId: "s2",
					claim: new Uint8Array([1, 2]),
					recordedAt: new Date("2026-12-06T21:00:00.000Z"),
					applicationName: "chopin",
				}],
			}),
		});
		expect(result.status).toBe(EXIT.blocked);
		expect(result.asked).toEqual(["census(kv:*)", "retire(kv:*)", "fence(kv:*)"]);
		expect(result.lines.slice(1)).toEqual([
			"Not fenced yet: 1 claim by earlier releases is still open:",
			'- Claim 0102 by an earlier release (application_name "chopin") on sign-in s2, since 2026-12-06T21:00:00.000Z. An earlier release\'s renewal may still hold a token: stop every earlier release so none can start again, then run `bun run credentials acknowledge-legacy all`; or, once that process is gone, run `bun run credentials acknowledge-legacy s2`.',
			"Then run `bun run credentials retire 'kv:*'` again.",
		]);
	});

	test("exits 3 after the fence while what is left keeps it from being certified", async () => {
		let result = await run(["retire", "local"], {
			retire: async () => new Date(),
			fence: async () => ({ fencedAt: new Date() }),
			census: async () =>
				census({
					form: "local",
					sealed: [{ column: "repository_logins.ciphertext", count: 2, rows: ["r1", "r2"] }],
				}),
		});
		expect(result.status).toBe(EXIT.blocked);
		expect(result.lines.at(-1)).toBe(
			"Not certified: do the step beside each item, then run the census again.",
		);
	});
});

describe("an operator's acknowledgements", () => {
	test("drops a custody record whose outcome is unknown, or with --stopped one whose process stopped, as storage decides, and exits 4 for one that isn't there", async () => {
		let done = await run(["acknowledge", ATTEMPT], { acknowledge: async () => "acknowledged" });
		expect(done.status).toBe(EXIT.done);
		expect(done.asked).toEqual([`acknowledge(${ATTEMPT}, false)`]);
		expect(done.lines).toEqual([
			`Acknowledged ${ATTEMPT}: its custody record is gone, and what it got, if anything, is lost.`,
		]);
		let stopped = await run(["acknowledge", ATTEMPT, "--stopped"], {
			acknowledge: async () => "acknowledged",
		});
		expect(stopped.status).toBe(EXIT.done);
		expect(stopped.asked).toEqual([`acknowledge(${ATTEMPT}, true)`]);
		let none = await run(["acknowledge", ATTEMPT], { acknowledge: async () => "none" });
		expect(none.status).toBe(EXIT.notFound);
		expect(none.lines).toEqual([
			`No custody record ${ATTEMPT}: its attempt settled it, or it was acknowledged.`,
		]);
	});

	test("refuses to drop a custody record whose process may still act, naming that process, even with --stopped, and exits 3", async () => {
		let live = await run(["acknowledge", ATTEMPT, "--stopped"], {
			acknowledge: async () => "running",
			custody: async () => [{
				attempt: ATTEMPT,
				kind: "login-renewal",
				table: "web_sessions",
				row: "s1",
				form: VERSION,
				createdAt: new Date("2026-12-06T22:00:00.000Z"),
				process: "chopin fence-v1 4242.ab12",
				running: true,
			}],
		});
		expect(live.status).toBe(EXIT.blocked);
		expect(live.asked).toEqual([`acknowledge(${ATTEMPT}, true)`, "custody()"]);
		expect(live.lines).toEqual([
			`Not acknowledged: ${ATTEMPT} may still be under way in process "chopin fence-v1 4242.ab12", which has a connection open or still holds its writer lease. Wait for it to finish, or stop that process, then run the census again.`,
		]);
	});

	test("refuses to drop a custody record whose process storage can't see, until the operator confirms it stopped, and exits 3 with the command that does", async () => {
		let unsure = await run(["acknowledge", ATTEMPT], {
			acknowledge: async () => "unconfirmed",
			custody: async () => [{
				attempt: ATTEMPT,
				kind: "login-renewal",
				table: "web_sessions",
				row: "s1",
				form: VERSION,
				createdAt: new Date("2026-12-06T22:00:00.000Z"),
				process: "chopin fence-v1 1717.cd34",
				running: false,
			}],
		});
		expect(unsure.status).toBe(EXIT.blocked);
		expect(unsure.lines).toEqual([
			`Not acknowledged: process "chopin fence-v1 1717.cd34" has no connection open and its writer lease has ended, which doesn't show it stopped: it may yet store what it got. Once you've confirmed it has stopped and can't start again, run \`bun run credentials acknowledge ${ATTEMPT} --stopped\`.`,
		]);
	});

	test("drops an earlier release's claims on one sign-in", async () => {
		let done = await run(["acknowledge-legacy", "s2"], { acknowledgeLegacy: async () => 2 });
		expect(done.status).toBe(EXIT.done);
		expect(done.lines).toEqual(["Acknowledged 2 claims by earlier releases on sign-in s2."]);
		let none = await run(["acknowledge-legacy", "s2"], { acknowledgeLegacy: async () => 0 });
		expect(none.status).toBe(EXIT.notFound);
	});

	test("resolves every earlier claim once nothing untagged is connected, and lists what is otherwise", async () => {
		let quiet = await run(["acknowledge-legacy", "all"], {
			quiesced: async () => ({ resolved: 3 }),
		});
		expect(quiet.status).toBe(EXIT.done);
		expect(quiet.lines).toEqual(["Resolved 3 claims by earlier releases, as none runs now."]);
		let busy = await run(["acknowledge-legacy", "all"], {
			quiesced: async () => ({ untagged: [{ pid: 9, applicationName: "chopin" }] }),
		});
		expect(busy.status).toBe(EXIT.blocked);
		expect(busy.lines).toEqual([
			"Nothing was resolved: 1 connection from earlier releases or other processes is open:",
			'- Connection pid 9 from an earlier release or another process (application_name "chopin"). Stop that process, or if it\'s gone end the connection with `SELECT pg_terminate_backend(9)`.',
			"Then run `bun run credentials acknowledge-legacy all` again.",
		]);
	});

	test("gives up a retirement", async () => {
		let result = await run(["unretire", VERSION], { unretire: async () => {} });
		expect(result.status).toBe(EXIT.done);
		expect(result.asked).toEqual([`unretire(${VERSION})`]);
	});
});
