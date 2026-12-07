/**
 * The operator's steps to retire a credential form, as `docs/self-hosting.md` walks through them:
 * `bun run credentials <command>`, run like `migrate.ts`, with only STORAGE_DRIVER and DATABASE_URL.
 * It never reads SESSION_ENCRYPTION_KEY or Key Vault, and prints no secret: only row keys, counts,
 * times, and a claim's bytes as hex.
 */
import { storageConfig } from "../config";
import { keyVaultKeyId } from "../azure/key-vault";
import { createStorage } from "./registry";

import type {
	CensusCount,
	CredentialCensus,
	CredentialForm,
	CredentialFormStore,
	CustodyRecord,
	LegacyClaim,
	UntaggedConnection,
} from "./port";

/** What each exit status means, as the usage and the docs say. */
export const EXIT = {
	/** Done; for `census` and `retire`, the form is certified. */
	done: 0,
	/** Storage failed; the message says how. */
	failed: 1,
	/** Called wrongly: the command or its argument isn't one this takes. */
	usage: 2,
	/** Something listed blocks it: do the step printed beside it, then run the command again. */
	blocked: 3,
	/** Nothing to acknowledge: no such custody record, or no such claim. */
	notFound: 4,
} as const;

const COMMAND = "bun run credentials";

/** A form as a shell takes it: `kv:*` quoted, so the shell doesn't expand it. */
function shell(form: CredentialForm): string {
	return form === "kv:*" ? "'kv:*'" : form;
}

export const USAGE = `Usage: ${COMMAND} <command>

Retire a form stored credentials are sealed under, before you disable a Key Vault key version or
unset CREDENTIAL_KEY_VAULT_KEY. Stop every earlier release first, so none can start again.

Commands:
  census <form>                      Show what keeps <form> from being retired. Changes nothing.
  retire <form>                      Begin retiring <form> and fence it, then show the census.
  acknowledge <attempt> [--stopped]  Drop a custody record whose outcome is unknown. With --stopped,
                                     drop one whose process you've confirmed has stopped.
  acknowledge-legacy <session>       Drop an earlier release's claims on sign-in <session>, once its process is gone.
  acknowledge-legacy all             Drop every earlier release's claim, once none runs or can start again.
  unretire <form>                    Give up retiring <form>, and lift its fence.

A form is one of:
  kv:https://VAULT.vault.azure.net/keys/NAME/VERSION   one version of the Key Vault key
  'kv:*'                                               every version of it, to unset the key
  local                                                SESSION_ENCRYPTION_KEY alone

Example, to retire one version of the key:
  ${COMMAND} retire kv:https://VAULT.vault.azure.net/keys/chopin-credentials/VERSION

Exit status: 0 done (for census and retire, the form is certified), 1 storage failed, 2 called
wrongly, 3 something listed blocks it, 4 nothing to acknowledge.

Docs: docs/self-hosting.md, "Retire a key version or the key".`;

export type CredentialsCommand =
	| { command: "census" | "retire" | "unretire"; form: CredentialForm }
	| { command: "acknowledge"; attempt: string; stopped: boolean }
	| { command: "acknowledge-legacy"; session: string }
	| { command: "acknowledge-legacy-all" }
	| { command: "help" };

/** A command line this doesn't take: `message` says what is wrong and what to type instead. */
export class CredentialsUsage extends Error {}

const ATTEMPT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A form as an operator typed it, taken exactly: stored forms are compared byte for byte, so one
 * written another way would name no stored value and certify nothing that matters.
 */
export function parseForm(value: string | undefined): CredentialForm {
	if (value === undefined || value === "") {
		throw new CredentialsUsage(
			"Name the form: kv:<key identifier with its version>, kv:*, or local.",
		);
	}
	if (value === "local" || value === "kv:*") return value;
	if (!value.startsWith("kv:")) {
		throw new CredentialsUsage(
			`${
				JSON.stringify(value)
			} isn't a form. A form is kv:<key identifier with its version>, kv:*, or local.`,
		);
	}
	let id = value.slice(3);
	let parsed;
	try {
		parsed = keyVaultKeyId(id, "The form's key identifier");
	} catch (error) {
		throw new CredentialsUsage(error instanceof Error ? error.message : String(error));
	}
	if (!parsed.version) {
		throw new CredentialsUsage(
			`kv:${id} names no key version. A form names one version, such as kv:${id}/VERSION; to retire every version, when you unset CREDENTIAL_KEY_VAULT_KEY, use kv:*.`,
		);
	}
	if (parsed.url !== id) {
		throw new CredentialsUsage(
			`Write the form exactly as Key Vault names the version, ${
				JSON.stringify(`kv:${parsed.url}`)
			}: a form is compared byte for byte.`,
		);
	}
	return value;
}

/** The command `args` asks for, or `CredentialsUsage` saying what is wrong with them. */
export function parseCredentialsArgs(args: readonly string[]): CredentialsCommand {
	let [command, ...after] = args;
	// One option, `--stopped`, only with `acknowledge`, before or after its attempt.
	let options: string[] = [];
	let positional: string[] = [];
	for (let value of after) (value.startsWith("--") ? options : positional).push(value);
	let [argument, ...rest] = positional;
	for (let [index, option] of options.entries()) {
		if (option !== "--stopped") {
			throw new CredentialsUsage(
				`${
					JSON.stringify(option)
				} isn't an option. The only option is --stopped, with acknowledge.`,
			);
		}
		if (command !== "acknowledge") {
			throw new CredentialsUsage(
				"--stopped goes only with acknowledge, to confirm an attempt's process has stopped.",
			);
		}
		if (options.indexOf(option) !== index) throw new CredentialsUsage("--stopped is given twice.");
	}
	let one = (name: string, what: string) => {
		if (argument === undefined) throw new CredentialsUsage(`${name} needs ${what}.`);
		if (rest.length) throw new CredentialsUsage(`${name} takes one argument, ${what}.`);
	};
	switch (command) {
		case undefined:
		case "help":
		case "--help":
		case "-h":
			return { command: "help" };
		case "census":
		case "retire":
		case "unretire":
			one(command, "a form");
			return { command, form: parseForm(argument) };
		case "acknowledge":
			one(command, "the attempt's id, as the census names it");
			if (!ATTEMPT.test(argument!)) {
				throw new CredentialsUsage(
					`${
						JSON.stringify(argument)
					} isn't an attempt's id: copy it from the census, such as 0b7c1a5e-1f2d-4c3b-9a8e-6d5f4e3c2b1a.`,
				);
			}
			return { command, attempt: argument!.toLowerCase(), stopped: options.length > 0 };
		case "acknowledge-legacy":
			one(command, "the sign-in's id, as the census names it, or all");
			// A sign-in's id is a UUID, so it is never the word `all`.
			return argument === "all"
				? { command: "acknowledge-legacy-all" }
				: { command, session: argument! };
		default:
			throw new CredentialsUsage(`${JSON.stringify(command)} isn't a command.`);
	}
}

/** How a form reads in a sentence. */
function formName(form: CredentialForm): string {
	if (form === "kv:*") return "any version of the Key Vault key (kv:*)";
	if (form === "local") return "SESSION_ENCRYPTION_KEY alone (local)";
	return form;
}

const WHAT: Record<CustodyRecord["kind"], { attempt: string; owner: string }> = {
	"login-renewal": {
		attempt: "a renewal of a sign-in",
		owner: "that sign-in may need a new sign-in",
	},
	"login-revocation": {
		attempt: "a revocation of a sign-in's grant",
		owner: "that grant may stay unrevoked until it runs out",
	},
	"login-sign-in": { attempt: "a sign-in", owner: "that person may need to sign in again" },
	"ai-renewal": {
		attempt: "a renewal of an AI account",
		owner: "that AI account may need connecting again",
	},
	"ai-sign-in": {
		attempt: "an AI account's sign-in",
		owner: "that AI account may need connecting again",
	},
};

/** A row key as the census names it: an AI credential's is its person and provider. */
function rowName(table: string, row: string): string {
	if (table === "ai_credentials" || row.includes("\n")) {
		let [user, provider] = row.split("\n");
		return `user ${user}, provider ${provider ?? ""}`;
	}
	return `${table} ${row}`;
}

function at(date: Date | undefined): string {
	return date ? date.toISOString() : "unknown";
}

function hex(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString("hex");
}

function custodyLine(record: CustodyRecord): string {
	let what = WHAT[record.kind];
	let head = `Custody record ${record.attempt}: ${what.attempt}, ${
		rowName(record.table, record.row)
	}, under ${record.form}, since ${at(record.createdAt)}`;
	if (record.unknownAt) {
		return `${head}. Its outcome is unknown since ${
			at(record.unknownAt)
		}: run \`${COMMAND} acknowledge ${record.attempt}\`; ${what.owner}.`;
	}
	if (!record.running) return `${head}. ${unconfirmed(record)}; ${what.owner}.`;
	return `${head}. It is waiting for Key Vault or still under way in ${
		processName(record, false)
	}: wait for it to finish, then run the census again.`;
}

/**
 * What an operator does for a custody record whose process may have stopped: storage sees only that
 * none of its connections is open and its writer lease has ended, so they confirm it stopped.
 */
function unconfirmed(record: Pick<CustodyRecord, "attempt" | "process">, capital = true): string {
	return `${
		processName(record, capital)
	} has no connection open and its writer lease has ended, which doesn't show it stopped: it may yet store what it got. Once you've confirmed it has stopped and can't start again, run \`${COMMAND} acknowledge ${record.attempt} --stopped\``;
}

/** The process that wrote a custody record, as its connections name it. */
function processName(record: Pick<CustodyRecord, "process">, capital = true): string {
	let name = record.process
		? `process ${JSON.stringify(record.process)}`
		: "the process that wrote it";
	return capital ? name[0]!.toUpperCase() + name.slice(1) : name;
}

function legacyLine(claim: LegacyClaim): string {
	return `Claim ${hex(claim.claim)} by an earlier release (application_name ${
		JSON.stringify(claim.applicationName)
	}) on sign-in ${claim.sessionId}, since ${
		at(claim.recordedAt)
	}. An earlier release's renewal may still hold a token: stop every earlier release so none can start again, then run \`${COMMAND} acknowledge-legacy all\`; or, once that process is gone, run \`${COMMAND} acknowledge-legacy ${claim.sessionId}\`.`;
}

function untaggedLine(connection: UntaggedConnection): string {
	let about = [
		`application_name ${JSON.stringify(connection.applicationName)}`,
		...connection.client ? [`client ${connection.client}`] : [],
		...connection.connectedAt ? [`connected ${at(connection.connectedAt)}`] : [],
		...connection.lastQueryAt ? [`last query ${at(connection.lastQueryAt)}`] : [],
	].join(", ");
	return `Connection pid ${connection.pid} from an earlier release or another process (${about}). Stop that process, or if it's gone end the connection with \`SELECT pg_terminate_backend(${connection.pid})\`.`;
}

function countLine(count: CensusCount, form: CredentialForm, sealed: boolean): string {
	let rows = count.rows.length
		? ` (${count.count > count.rows.length ? "first rows" : "rows"}: ${
			count.rows.map(row => rowName(count.column.split(".")[0]!, row)).join("; ")
		})`
		: "";
	return sealed
		? `${count.count} ${
			count.count === 1 ? "value" : "values"
		} in ${count.column}${rows} still sealed under ${
			formName(form)
		}: run the census again once they're moved.`
		: `${count.count} ${
			count.count === 1 ? "value" : "values"
		} in ${count.column}${rows} whose bytes name no form: inspect those rows; the census doesn't certify while any is left.`;
}

/** What keeps a form from being retired, as lines to print, the oldest first in each kind. */
export function blockers(census: CredentialCensus): string[] {
	let untagged = census.untagged.toSorted((a, b) =>
		(a.connectedAt?.getTime() ?? 0) - (b.connectedAt?.getTime() ?? 0)
	);
	return [
		...census.custody.map(custodyLine),
		...census.legacyClaims.map(legacyLine),
		...untagged.map(untaggedLine),
		...census.sealed.filter(count => count.count > 0).map(count =>
			countLine(count, census.form, true)
		),
		...census.unknown.filter(count => count.count > 0).map(count =>
			countLine(count, census.form, false)
		),
	];
}

/** Whether `census` certifies its form: fenced, and nothing left in any list. */
export function certified(census: CredentialCensus): boolean {
	return !!census.fencedAt && blockers(census).length === 0;
}

/** The forms stored values are sealed under, as the census found them, the most used first. */
function inUseLine(census: CredentialCensus): string {
	return census.inUse.length
		? `Forms in use: ${census.inUse.map(({ form, count }) => `${form} (${count})`).join(", ")}.`
		: "Forms in use: none.";
}

/**
 * A warning where `census` names a Key Vault version nothing is sealed under that was never fenced:
 * possibly a form typed wrong, while the one meant stays in use. Nothing is refused for it: a
 * version every value has moved off is rightly absent.
 */
export function absentWarning(census: CredentialCensus): string | undefined {
	if (census.form === "kv:*" || !census.form.startsWith("kv:") || census.fencedAt) return undefined;
	if (census.inUse.some(({ form }) => form === census.form)) return undefined;
	return `Warning: nothing is sealed under ${census.form}; check it against the forms in use.`;
}

/** The census as it is printed, and whether it certifies its form. */
export function report(census: CredentialCensus): { lines: string[]; certified: boolean } {
	let listed = blockers(census);
	let lines = [
		`Census of ${formName(census.form)}`,
		inUseLine(census),
		census.retiringSince
			? `Retirement begun ${at(census.retiringSince)}.`
			: `Retirement not begun: run \`${COMMAND} retire ${shell(census.form)}\`.`,
		census.fencedAt
			? `Fenced ${at(census.fencedAt)}: no new value is sealed under it.`
			: `Not fenced: run \`${COMMAND} retire ${
				shell(census.form)
			}\`. A census before the fence certifies nothing.`,
	];
	if (listed.length) {
		lines.push(
			`${listed.length} ${
				listed.length === 1 ? "thing keeps" : "things keep"
			} it from being retired:`,
			...listed.map(line => `- ${line}`),
		);
	}
	let ok = !!census.fencedAt && listed.length === 0;
	lines.push(
		ok
			? `Certified: no stored credential is sealed under ${
				formName(census.form)
			}, and none can be. You can now ${
				census.form === "kv:*"
					? "unset CREDENTIAL_KEY_VAULT_KEY"
					: census.form === "local"
					? "stop relying on SESSION_ENCRYPTION_KEY alone"
					: "disable that key version"
			}.`
			: "Not certified: do the step beside each item, then run the census again.",
	);
	return { lines, certified: ok };
}

/**
 * Runs `command` on `store`, printing what it found with `print` and what blocks it beside each
 * item. Returns the exit status (`EXIT`).
 */
export async function runCredentials(
	command: CredentialsCommand,
	store: CredentialFormStore,
	print: (line: string) => void,
): Promise<number> {
	switch (command.command) {
		case "help":
			print(USAGE);
			return EXIT.done;
		case "census": {
			let { lines, certified } = report(await store.census(command.form));
			lines.forEach(line => print(line));
			return certified ? EXIT.done : EXIT.blocked;
		}
		case "retire": {
			let before = await store.census(command.form);
			let warning = absentWarning(before);
			if (warning) print(`${warning} ${inUseLine(before)}`);
			let since = await store.retire(command.form);
			print(`Retirement of ${formName(command.form)} begun ${at(since)}.`);
			let fenced = await store.fence(command.form);
			if ("legacyClaims" in fenced) {
				print(
					`Not fenced yet: ${fenced.legacyClaims.length} ${
						fenced.legacyClaims.length === 1 ? "claim" : "claims"
					} by earlier releases ${fenced.legacyClaims.length === 1 ? "is" : "are"} still open:`,
				);
				fenced.legacyClaims.forEach(claim => print(`- ${legacyLine(claim)}`));
				print(`Then run \`${COMMAND} retire ${shell(command.form)}\` again.`);
				return EXIT.blocked;
			}
			let { lines, certified } = report(await store.census(command.form));
			lines.forEach(line => print(line));
			return certified ? EXIT.done : EXIT.blocked;
		}
		case "acknowledge": {
			// Storage decides in one write: a record whose outcome isn't unknown goes only on the
			// operator's word that its process stopped, and never while that process may still act.
			let answer = await store.acknowledge(command.attempt, command.stopped);
			if (answer === "acknowledged") {
				print(
					`Acknowledged ${command.attempt}: its custody record is gone, and what it got, if anything, is lost.`,
				);
				return EXIT.done;
			}
			if (answer === "running" || answer === "unconfirmed") {
				// Read again for the message alone: which process to wait for, stop or confirm.
				let record: Pick<CustodyRecord, "attempt" | "process"> = (await store.custody()).find(
					value => value.attempt === command.attempt,
				) ?? { attempt: command.attempt };
				print(
					answer === "running"
						? `Not acknowledged: ${command.attempt} may still be under way in ${
							processName(record, false)
						}, which has a connection open or still holds its writer lease. Wait for it to finish, or stop that process, then run the census again.`
						: `Not acknowledged: ${unconfirmed(record, false)}.`,
				);
				return EXIT.blocked;
			}
			print(
				`No custody record ${command.attempt}: its attempt settled it, or it was acknowledged.`,
			);
			return EXIT.notFound;
		}
		case "acknowledge-legacy": {
			let count = await store.acknowledgeLegacy(command.session);
			if (count) {
				print(
					`Acknowledged ${count} ${
						count === 1 ? "claim" : "claims"
					} by earlier releases on sign-in ${command.session}.`,
				);
				return EXIT.done;
			}
			print(`No open claim by an earlier release on sign-in ${command.session}.`);
			return EXIT.notFound;
		}
		case "acknowledge-legacy-all": {
			let quiet = await store.quiesced();
			if ("untagged" in quiet) {
				print(
					`Nothing was resolved: ${quiet.untagged.length} ${
						quiet.untagged.length === 1 ? "connection" : "connections"
					} from earlier releases or other processes ${
						quiet.untagged.length === 1 ? "is" : "are"
					} open:`,
				);
				quiet.untagged.forEach(connection => print(`- ${untaggedLine(connection)}`));
				print(`Then run \`${COMMAND} acknowledge-legacy all\` again.`);
				return EXIT.blocked;
			}
			print(
				`Resolved ${quiet.resolved} ${
					quiet.resolved === 1 ? "claim" : "claims"
				} by earlier releases, as none runs now.`,
			);
			return EXIT.done;
		}
		case "unretire":
			await store.unretire(command.form);
			print(
				`Gave up retiring ${
					formName(command.form)
				}: its fence is lifted, and values may be sealed under it again.`,
			);
			return EXIT.done;
	}
}

if (import.meta.main) {
	let command: CredentialsCommand | undefined;
	try {
		command = parseCredentialsArgs(process.argv.slice(2));
	} catch (error) {
		if (!(error instanceof CredentialsUsage)) throw error;
		console.error(`${error.message}\nRun \`${COMMAND} --help\` for every command.`);
		process.exitCode = EXIT.usage;
	}
	if (command?.command === "help") console.log(USAGE);
	else if (command) {
		let storage: ReturnType<typeof createStorage> | undefined;
		try {
			storage = createStorage(storageConfig());
			process.exitCode = await runCredentials(
				command,
				storage.credentialForms,
				line => console.log(line),
			);
		} catch (error) {
			let reason = error instanceof Error ? error.message : String(error);
			console.error(`credentials ${command.command} failed: ${reason}`);
			process.exitCode = EXIT.failed;
		} finally {
			await storage?.close().catch(() => {});
		}
	}
}
