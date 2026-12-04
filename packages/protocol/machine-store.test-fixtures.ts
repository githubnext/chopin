/**
 * Chopin's answers about where a pool machine's launches keep their sessions, as both sides' tests
 * use them: Chopin's tests check that its routes answer these, and read them with the connector's
 * readers (`machineStoreAnswer`, `repositoryStoreAnswer`); the connector's tests are served exactly
 * these. A change to an answer or to a reader then fails a test on the side that didn't change.
 */
import { POOL_STORE_BRIDGE } from "./machine-store";

/** The database server Chopin names a pool machine, at the fake server Chopin's tests run. */
export const POOL_STORE_ANSWER = {
	url:
		`postgresql://${POOL_STORE_BRIDGE}@db.example.com:5432/${POOL_STORE_BRIDGE}?sslmode=verify-full`,
	repositoriesOnly: true,
};

const REPOSITORY = `r_${"0b5e6f0e7a".repeat(4)}`;
const LOGIN = `${REPOSITORY}_0123456789abcdef`;

/** A launch's login to its repository's database, with every field Chopin's answer has. */
export const REPOSITORY_STORE_ANSWER = {
	url: `postgresql://${LOGIN}@db.example.com:5432/${REPOSITORY}?sslmode=verify-full`,
	password: "fake-password-for-tests-only-0123456789",
	login: LOGIN,
	expiresAt: 1_764_892_800_000,
	validMs: 3_600_000,
};

/**
 * How chopin 0.0.67 reads both answers, copied from its release (`machineStoreLogin` and
 * `repositoryStoreLogin` in apps/connector/src/machine.ts, with that release's
 * `passwordlessStoreUrl`): pool images still run it, so Chopin's answers are read with it too.
 * Remove it, and `POOL_STORE_BRIDGE`, once no pool image runs 0.0.67.
 */
export const READ_BY_0_0_67 = {
	machineStore(value: Record<string, unknown>): boolean {
		if (value.repositoriesOnly === true && passwordlessStoreUrl0067(value.url)) return true;
		return passwordlessStoreUrl0067(value.url) && typeof value.password === "string"
			&& !!value.password;
	},
	repositoryStore(value: Record<string, unknown>): boolean {
		return !(
			!passwordlessStoreUrl0067(value.url) || typeof value.password !== "string" || !value.password
			|| typeof value.login !== "string" || new URL(value.url).username !== value.login
			|| typeof value.expiresAt !== "number"
		);
	},
};

function passwordlessStoreUrl0067(value: unknown): value is string {
	if (typeof value !== "string" || !URL.canParse(value)) return false;
	let url = new URL(value);
	return (url.protocol === "postgresql:" || url.protocol === "postgres:") && !url.password
		&& !!url.username && url.pathname.length > 1 && !url.searchParams.has("password");
}
