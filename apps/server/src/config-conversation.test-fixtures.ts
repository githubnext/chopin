import { load } from "./config";

const REQUIRED = {
	STORAGE_DRIVER: "postgres",
	DATABASE_URL: "postgresql://chopin:secret@database.test/chopin",
	APP_ORIGIN: "https://chopin.example",
	GITHUB_APP_SLUG: "chopin-test",
	GITHUB_APP_CLIENT_ID: "client-id",
	GITHUB_APP_CLIENT_SECRET: "client-secret",
	SESSION_ENCRYPTION_KEY: "11".repeat(32),
};

export function configured(overrides: Record<string, string | undefined> = {}) {
	let env: Record<string, string | undefined> = {
		...REQUIRED,
		HARNESS: undefined,
		HARNESS_AUTH: undefined,
		AUTH_MODE: undefined,
		SERVER_HOST: undefined,
		PORT: undefined,
		CHOPIN_LOCAL_CREDENTIALS_DIR: undefined,
		AGENT: undefined,
		MODEL: undefined,
		BACKGROUND_JOBS: undefined,
		WEB_RESEARCH: undefined,
		RESEARCH_EVIDENCE_TIMEOUT_MS: undefined,
		CHOPIN_BUILD_RESUME_MS: undefined,
		POOL_RUNNER_RELEASE_MINUTES: undefined,
		POOL_CONNECTIONS_MAX: undefined,
		MAX_STORED_IMAGE_BYTES: undefined,
		CONVERSATION_PLAN: undefined,
		CONVERSATION_INITIATIVE_MODEL: undefined,
		CONVERSATION_INITIATIVE_SILENCE_MS: undefined,
		DECISIONS_MODEL: undefined,
		DECISIONS_TIMEOUT_MS: undefined,
		OPENAI_API_KEY: undefined,
		JEV_API_KEY: "synthetic-test-key",
		TYPESAFE_API_KEY: undefined,
		GITHUB_ALLOWED_USERS: undefined,
		GITHUB_ALLOWED_ORGANIZATIONS: undefined,
		GITHUB_ALLOWED_TEAMS: undefined,
		...overrides,
	};
	let previous = { ...process.env };
	for (let [key, value] of Object.entries(env)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		return load();
	} finally {
		for (let key of Object.keys(env)) delete process.env[key];
		Object.assign(process.env, previous);
	}
}
