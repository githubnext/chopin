import { readFileSync } from "node:fs";

import { POOL_STORE_BRIDGE } from "@chopin/protocol/machine-store";
import { REPOSITORY_DATABASE } from "./names";

export type MachineStoreConfig = {
	url: string;
	password?: string;
	retentionMs?: number;
	/** Databases the service owns and keeps open to every role, which machines may reach. */
	openDatabases?: string[];
};

const DAY_MS = 86_400_000;
const MACHINE_DATABASE = /^m_(?:[0-9a-f]{32}|x[0-9a-f]{48})$/;

function decoded(text: string) {
	try {
		return decodeURIComponent(text);
	} catch {
		return text;
	}
}

/**
 * Every name the administrator's own database could have: Bun's SQL takes `PGDATABASE`, then the
 * URL's `dbname` (or a `database` startup parameter), then its path, then the user's name.
 */
function administratorDatabases(url: URL, env: Record<string, string | undefined>): string[] {
	let query = [...url.searchParams].filter(([key]) =>
		["dbname", "database", "user"].includes(key.toLowerCase())
	);
	return [
		env.PGDATABASE,
		env.PG_DATABASE,
		...query.map(([, value]) => value),
		decoded(url.pathname.slice(1)),
		decoded(url.username),
	].filter((name): name is string => !!name);
}

export function machineStoreConfig(
	env: Record<string, string | undefined>,
): MachineStoreConfig | undefined {
	let raw = env.MACHINE_STORE_URL?.trim();
	let inline = env.MACHINE_STORE_PASSWORD;
	let file = env.MACHINE_STORE_PASSWORD_FILE?.trim();
	let retention = env.MACHINE_STORE_RETENTION_DAYS?.trim();
	let open = env.MACHINE_STORE_OPEN_DATABASES?.trim();
	if (!raw) {
		if (inline || file || retention || open) {
			throw new Error(
				"MACHINE_STORE_PASSWORD, MACHINE_STORE_PASSWORD_FILE, MACHINE_STORE_RETENTION_DAYS and "
					+ "MACHINE_STORE_OPEN_DATABASES need MACHINE_STORE_URL",
			);
		}
		return undefined;
	}
	let url: URL;
	try {
		url = new URL(raw);
		if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") throw new Error();
	} catch {
		throw new Error("MACHINE_STORE_URL must be a PostgreSQL URL");
	}
	if (!url.hostname || !url.username) {
		throw new Error("MACHINE_STORE_URL must name the server's host and its administrator role");
	}
	// The name a pool machine is told, which nothing logs in as or to (`POOL_STORE_BRIDGE`).
	if (administratorDatabases(url, env).includes(POOL_STORE_BRIDGE)) {
		throw new Error(
			`MACHINE_STORE_URL can't name ${POOL_STORE_BRIDGE}, the user and database Chopin names to pool `
				+ "machines and that nothing logs in as or to",
		);
	}
	if (url.password || url.searchParams.has("password")) {
		throw new Error(
			"MACHINE_STORE_URL must not hold a password: set MACHINE_STORE_PASSWORD_FILE or "
				+ "MACHINE_STORE_PASSWORD",
		);
	}
	if (inline && file) {
		throw new Error("Set MACHINE_STORE_PASSWORD or MACHINE_STORE_PASSWORD_FILE, not both");
	}
	let password = inline;
	if (file) {
		try {
			password = readFileSync(file, "utf8").replace(/\r?\n$/, "");
		} catch {
			throw new Error("MACHINE_STORE_PASSWORD_FILE can't be read");
		}
	}
	let retentionMs: number | undefined;
	if (retention) {
		let days = Number(retention);
		if (!/^\d+$/.test(retention) || !Number.isSafeInteger(days) || days > 36_500) {
			throw new Error("MACHINE_STORE_RETENTION_DAYS must be a whole number of days up to 36500");
		}
		retentionMs = days * DAY_MS;
	}
	let openDatabases = [...new Set(open?.split(",").map(name => name.trim()).filter(Boolean))];
	let own = openDatabases.length ? administratorDatabases(url, env) : [];
	for (let name of openDatabases) {
		if (
			["postgres", "template1", ...own].includes(name) || MACHINE_DATABASE.test(name)
			|| REPOSITORY_DATABASE.test(name)
		) {
			throw new Error(
				`MACHINE_STORE_OPEN_DATABASES can't name ${name}: only databases the service owns and `
					+ "keeps open to every role, never postgres, template1, the administrator's own, a machine's or a "
					+ "repository's",
			);
		}
	}
	return {
		url: url.href,
		...(password ? { password } : {}),
		...(retentionMs === undefined ? {} : { retentionMs }),
		...(openDatabases.length ? { openDatabases } : {}),
	};
}
