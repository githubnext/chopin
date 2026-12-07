/**
 * Configuration, read once at boot.
 *
 * Everything the process needs to know about its environment resolves here so
 * that a misconfiguration is a startup failure with a sentence attached rather
 * than a puzzling behaviour three screens later.
 */

import { readFileSync } from "node:fs";
import { delimiter, join } from "node:path";

import { loadAuth } from "./auth/config";
import { machineStoreConfig } from "./machine-store/config";
import { snapshotStoreConfig } from "./snapshot-store/store";
import { type SnapshotKeyWrapper, snapshotKeyWrapper } from "./snapshot-store/data-keys";
import type { SnapshotStoreConfig } from "./snapshot-store/store";
import { CAPABILITY_LABEL } from "@chopin/protocol/connector";
import { POOL_DEFAULT_NEEDS } from "./experiments/needs";
import { POOL_CONNECTIONS_MAX } from "./experiments/connections";
import { POOL_RUNNER_RELEASE_MINUTES } from "./experiments/runner-machine";
import type { Caps } from "./experiments/fair-share";
import { DEFAULT_COPILOT_MODEL } from "./harness/copilot-sdk/model";
import {
	DEFAULT_STORED_IMAGE_BYTES,
	MAX_STORED_IMAGE_BYTES,
	MIN_STORED_IMAGE_BYTES,
} from "./images/format";

import type { AttachmentLimits } from "@chopin/protocol/attachment";
import type { AuthConfig } from "./auth/config";
import type { MachineStoreConfig } from "./machine-store/config";
import type { StorageConfig } from "./storage/registry";

export type Config = {
	host: string;
	port: number;
	/** Planner model. Empty under `HARNESS=remote` unless set, where the attached client chooses. */
	model: string;
	/** Writes History's one-line session summaries; a small fast model suits it. Defaults to `model`. */
	historyModel: string;
	harness: string;
	harnessAuth: string | undefined;
	/**
	 * Extension or package paths every atomic Planner session loads, as if
	 * passed to the CLI's `--extension`. Split on the platform path delimiter.
	 */
	harnessExtensions: string[];
	/**
	 * Under `HARNESS=remote`, how long a detached or dropped agent connection keeps
	 * the document's Planner ownership for the same account to reattach.
	 */
	plannerAttachGraceMs: number;
	/** How often the server sends an agent connection a WebSocket protocol ping. */
	agentConnectionPingMs: number;
	/** How long an agent connection may go without a pong or message before it counts as dropped. */
	agentConnectionTimeoutMs: number;
	/**
	 * How long an agent connection may send nothing at all, however much of what the
	 * server queued for it drains meanwhile, before it counts as dropped.
	 */
	agentConnectionMaxSilenceMs: number;
	/**
	 * MAX_STORED_IMAGE_BYTES: the largest image a tool made that Chat hosts, whichever harness ran the
	 * tool. A larger one is shown as a placeholder naming its size and this limit. 10 MiB by default.
	 */
	imageMaxBytes: number;
	/**
	 * Whether to run the agent at all.
	 *
	 * Off is a deliberate choice, not a fallback: the server still refuses to
	 * start with a broken agent, because the failure worth catching is a
	 * misconfigured one. Saying `AGENT=off` is saying you know. Used by tests,
	 * which have no business spawning a language model, and by anyone who
	 * wants the editor on its own.
	 */
	agent: boolean;
	backgroundJobs: boolean;
	webResearch: boolean;
	/**
	 * What a Chat message may carry, as configured: `CHAT_ATTACHMENT_MAX_BYTES` for one file,
	 * `CHAT_ATTACHMENT_MAX_COUNT` files per message (0 turns files off) and
	 * `CHAT_ATTACHMENT_MAX_TOTAL_BYTES` for all of a message's. Under `HARNESS=remote` the limits in
	 * force are lower still; see `attachmentLimits`.
	 */
	chatAttachments: AttachmentLimits;
	/**
	 * Dictation's server transcription: `TRANSCRIPTION_MODEL` as `openai/<model>`, off unless it is
	 * set. With it, a person's browser that has no on-device speech recognition may send a recording
	 * of what they dictate to this server, which sends it to the provider; without it no audio is
	 * ever sent anywhere. `TRANSCRIPTION_MAX_BYTES` bounds a recording.
	 */
	transcription?: { provider: "openai"; model: string; maxBytes: number };
	/** Attempt deadline of one public-web evidence attempt, in milliseconds. Defaults to 10 minutes. */
	researchEvidenceTimeoutMs?: number;
	/** Explicitly enables the conversation-derived cards prototype. */
	conversationPlan?: boolean;
	/** Exact classifier `provider/id` for the turn-taking judge; defaults to `decisionsModel`. */
	conversationInitiativeModel?: string;
	conversationInitiativeSilenceMs?: number;
	/**
	 * Exact `provider/id` of the Atomic classifier that answers every decision, or
	 * undefined when none is configured.
	 */
	decisionsModel?: string;
	decisionsTimeoutMs?: number;
	/** The chopin release a refusal names for a pool machine's image, and `/api/connector/version` answers. */
	connectorVersion?: string;
	/**
	 * CHOPIN_BUILD_RESUME_MS: how long after it starts the server waits for a machine to come back
	 * and carry on with a build it was running before the restart. Ten minutes by default.
	 */
	buildResumeMs: number;
	/**
	 * POOL_PLANNERS_PER_USER and POOL_RUNS_PER_USER: how many Planners, and builds and
	 * investigations together, one person may run at once from the line, on any machine. Unset: no
	 * cap.
	 */
	caps: Caps;
	/**
	 * POOL_DEFAULT_NEEDS: capability labels, separated by commas, a pool launch needs of a kind its
	 * document names none of (`os:linux` by default): a launch goes to a Windows pool machine only
	 * when its document needs `os:windows`.
	 */
	poolDefaultNeeds: string[];
	/**
	 * POOL_RUNNER_RELEASE_MINUTES: how long a pool runner of any OS stays with nothing of its document
	 * to do before it is released, in whole minutes from 5 to 120, the range of a Devin session's
	 * sleep timeout. Unset, each OS keeps its own when snapshot images are on (`POOL_RUNNER_RELEASE_MS`:
	 * 5 minutes for Linux, 30 for Windows), and 30 minutes for every OS while snapshot images are off.
	 */
	poolRunnerReleaseMs: number | undefined;
	/**
	 * POOL_CONNECTIONS_MAX: how many live pool connections one server process takes at once, a whole
	 * number from 32 to 100000; 4096 by default. A pool machine holds at most 4 of them.
	 */
	poolConnectionsMax: number;
	/**
	 * Origin of a running Vite, when developing.
	 *
	 * Set, and everything that is not the socket is forwarded there; unset, and
	 * the built client is served from disk. This is deliberately explicit rather
	 * than sniffed from the presence of a `dist` directory, which lingers after
	 * a build and would make development quietly serve stale files.
	 */
	devClient: string | undefined;
	/** The built web client's directory. Defaults to `apps/web/dist`. */
	clientDir: string | undefined;
	/** How this process takes over from, and hands over to, another on the same database. */
	handover: Handover;
	/** Durable service storage. */
	storage: StorageConfig;
	machineStore?: MachineStoreConfig;
	/** Where pool Planners keep their saved files (`SNAPSHOT_STORE_URL`). */
	snapshotStore?: SnapshotStoreConfig;
	/**
	 * What wraps documents' snapshot data keys, and turns snapshot encryption on where set:
	 * SNAPSHOT_KEY_VAULT_KEY's Key Vault key, or SNAPSHOT_KEY_FILE's secret.
	 */
	snapshotKeys?: SnapshotKeyWrapper;
	/** GitHub identity and short-lived OAuth attempt encryption. */
	auth: AuthConfig;
};

/**
 * What a restart does with a second process on the same database (`HANDOVER`, and the
 * `HANDOVER_*` durations).
 */
export type Handover = {
	/**
	 * `HANDOVER=wait`: when another process holds the writer lease, start in standby and wait for
	 * its release instead of exiting.
	 */
	wait: boolean;
	/** How long a stopping process lets running Planner turns finish while it keeps serving. */
	turnWaitMs: number;
	/** How long readiness stays off while the process still serves, for a proxy's next check. */
	unreadyMs: number;
	/** How long the cut waits for requests already in flight before it closes them. */
	requestWaitMs: number;
	/** How long after the cut a remote Planner is expected to be back, and shown as attached. */
	plannerWindowMs: number;
	/** How long a standby process holds a request that needs the lease before it answers 503. */
	holdMs: number;
};

const DEFAULT_PORT = 8787;
const DEFAULT_ATTACH_GRACE_MS = 120_000;
export const DEFAULT_LINK_PING_MS = 15_000;
export const DEFAULT_LINK_TIMEOUT_MS = 120_000;
/**
 * Long enough for a client reading at about 19 KiB/s to drain the 16 MiB Bun lets the
 * server queue toward it and answer the next ping.
 */
export const DEFAULT_LINK_MAX_SILENCE_MS = 900_000;
/** An exact Atomic classifier selection: a provider ID, a slash, then the model ID. */
const CLASSIFIER = /^[A-Za-z0-9._-]{1,100}\/\S{1,200}$/;

/** The default is a Copilot model ID. Atomic resolves IDs against its own
 * catalog, so its deployments must name a model rather than inherit one the
 * catalog lacks. A remote Planner's client brings its own model; a
 * configured one is only passed along as the turn's request. */
function model(harness: string): string {
	let configured = process.env.MODEL;
	if (configured) return configured;
	if (harness === "remote") return "";
	if (harness === "atomic") {
		throw new Error(`MODEL is required when HARNESS=${harness}`);
	}
	return DEFAULT_COPILOT_MODEL;
}
export function harnessSelection(): Pick<
	Config,
	"host" | "harness" | "harnessAuth" | "harnessExtensions"
> {
	return {
		host: process.env.SERVER_HOST || "127.0.0.1",
		harness: process.env.HARNESS || "copilot-sdk",
		harnessAuth: process.env.HARNESS_AUTH || undefined,
		harnessExtensions: (process.env.HARNESS_EXTENSIONS ?? "").split(delimiter).filter(Boolean),
	};
}

function port(): number {
	let raw = process.env.PORT;
	if (!raw) return DEFAULT_PORT;
	let value = Number.parseInt(raw, 10);
	if (!Number.isInteger(value) || value < 1 || value > 65535) {
		throw new Error(`PORT must be a number between 1 and 65535, got ${JSON.stringify(raw)}`);
	}
	return value;
}

/** A whole-number setting between `min` and `max`, read from the environment. */
function whole(name: string, fallback: number, min: number, max: number): number {
	let raw = process.env[name];
	if (raw === undefined || raw === "") return fallback;
	let value = Number(raw);
	if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
		throw new Error(`${name} must be a whole number between ${min} and ${max}`);
	}
	return value;
}

function transcription(): Config["transcription"] {
	let raw = process.env.TRANSCRIPTION_MODEL;
	if (!raw || raw === "off") return undefined;
	let match = /^(openai)\/(\S{1,100})$/.exec(raw);
	if (!match) {
		throw new Error(
			"TRANSCRIPTION_MODEL must be off, or openai/<model> such as openai/gpt-transcribe",
		);
	}
	if (!process.env.OPENAI_API_KEY) {
		throw new Error("TRANSCRIPTION_MODEL=openai/... needs OPENAI_API_KEY");
	}
	return {
		provider: "openai",
		model: match[2]!,
		maxBytes: whole("TRANSCRIPTION_MAX_BYTES", 5_242_880, 1, 26_214_400),
	};
}

function chatAttachments(): AttachmentLimits {
	let limits = {
		maxBytes: whole("CHAT_ATTACHMENT_MAX_BYTES", 1_048_576, 1, 16_777_216),
		maxCount: whole("CHAT_ATTACHMENT_MAX_COUNT", 5, 0, 20),
		maxTotalBytes: whole("CHAT_ATTACHMENT_MAX_TOTAL_BYTES", 4_194_304, 1, 67_108_864),
	};
	if (limits.maxTotalBytes < limits.maxBytes) {
		throw new Error(
			"CHAT_ATTACHMENT_MAX_TOTAL_BYTES must be at least CHAT_ATTACHMENT_MAX_BYTES",
		);
	}
	return limits;
}

/** A duration setting that may be zero, in whole milliseconds up to `max`. */
function duration(name: string, fallback: number, max: number): number {
	let raw = process.env[name];
	if (raw === undefined) return fallback;
	let value = Number(raw);
	if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value > max) {
		throw new Error(`${name} must be an integer between 0 and ${max} milliseconds`);
	}
	return value;
}

function handover(): Handover {
	let mode = process.env.HANDOVER;
	if (mode !== undefined && mode !== "" && mode !== "wait" && mode !== "off") {
		throw new Error(`HANDOVER must be wait or off, got ${JSON.stringify(mode)}`);
	}
	return {
		wait: mode === "wait",
		turnWaitMs: duration("HANDOVER_TURN_WAIT_MS", 10_000, 600_000),
		unreadyMs: duration("HANDOVER_UNREADY_MS", 300, 60_000),
		requestWaitMs: duration("HANDOVER_REQUEST_WAIT_MS", 1_000, 60_000),
		plannerWindowMs: duration("HANDOVER_PLANNER_WINDOW_MS", 10_000, 600_000),
		holdMs: duration("HANDOVER_HOLD_MS", 20_000, 120_000),
	};
}

/** Capability labels separated by commas, or `fallback` when unset. */
function labels(name: string, fallback: string[]): string[] {
	let raw = process.env[name];
	if (raw === undefined) return fallback;
	let values = raw.split(",").map(value => value.trim()).filter(Boolean);
	if (values.some(value => !CAPABILITY_LABEL.test(value))) {
		throw new Error(`${name} must be capability labels separated by commas, such as os:linux`);
	}
	return values;
}

/** A cap from a whole number from 1 to 100 in `name`, as `key`; none when unset. */
function counted<K extends keyof Caps>(name: string, key: K): Caps {
	let raw = process.env[name];
	if (raw === undefined) return {};
	return { [key]: count(name, raw) };
}

/** A whole number from 1 to 100, as `name` says it. */
function count(name: string, raw: string): number {
	let value = Number(raw);
	if (!/^\d+$/.test(raw) || value < 1 || value > 100) {
		throw new Error(`${name} must be a whole number from 1 to 100`);
	}
	return value;
}

/** A duration setting, in whole milliseconds from 1 second to `max`, 10 minutes by default. */
function milliseconds(name: string, fallback: number, max = 600_000): number {
	let raw = process.env[name];
	if (raw === undefined) return fallback;
	let value = Number(raw);
	if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1_000 || value > max) {
		throw new Error(`${name} must be an integer between 1000 and ${max} milliseconds`);
	}
	return value;
}

/**
 * POOL_RUNNER_RELEASE_MINUTES, in milliseconds: whole minutes in `POOL_RUNNER_RELEASE_MINUTES`'s
 * range (runner-machine.ts), or none, so each OS keeps its own.
 */
function poolRunnerReleaseMs(): number | undefined {
	let raw = process.env.POOL_RUNNER_RELEASE_MINUTES;
	if (raw === undefined) return undefined;
	let minutes = Number(raw);
	let { least, most } = POOL_RUNNER_RELEASE_MINUTES;
	if (!/^\d+$/.test(raw) || minutes < least || minutes > most) {
		throw new Error(
			`POOL_RUNNER_RELEASE_MINUTES must be a whole number of minutes from ${least} to ${most}`,
		);
	}
	return minutes * 60_000;
}

/** POOL_CONNECTIONS_MAX: a whole number from 32 to 100000, `POOL_CONNECTIONS_MAX` (4096) by default. */
function poolConnectionsMax(): number {
	let raw = process.env.POOL_CONNECTIONS_MAX;
	if (raw === undefined) return POOL_CONNECTIONS_MAX;
	let most = Number(raw);
	if (!/^\d+$/.test(raw) || most < 32 || most > 100_000) {
		throw new Error("POOL_CONNECTIONS_MAX must be a whole number from 32 to 100000");
	}
	return most;
}

/** RESEARCH_EVIDENCE_TIMEOUT_MS: whole milliseconds, 2 minutes to 30 minutes, 10 minutes by default. */
function researchEvidenceTimeoutMs(): number {
	let raw = process.env.RESEARCH_EVIDENCE_TIMEOUT_MS;
	if (raw === undefined) return 600_000;
	let value = Number(raw);
	if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 120_000 || value > 1_800_000) {
		throw new Error(
			"RESEARCH_EVIDENCE_TIMEOUT_MS must be an integer between 120000 and 1800000 milliseconds",
		);
	}
	return value;
}

/** MAX_STORED_IMAGE_BYTES: whole bytes, 1 MiB to 256 MiB, 10 MiB by default. */
function imageMaxBytes(): number {
	let raw = process.env.MAX_STORED_IMAGE_BYTES;
	if (raw === undefined) return DEFAULT_STORED_IMAGE_BYTES;
	let value = Number(raw);
	if (
		!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < MIN_STORED_IMAGE_BYTES
		|| value > MAX_STORED_IMAGE_BYTES
	) {
		throw new Error(
			`MAX_STORED_IMAGE_BYTES must be an integer between ${MIN_STORED_IMAGE_BYTES} and ${MAX_STORED_IMAGE_BYTES} bytes`,
		);
	}
	return value;
}

/** Durable storage's settings (`STORAGE_DRIVER`, `DATABASE_URL`), all that migrations read. */
export function storageConfig(): StorageConfig {
	let driver = process.env.STORAGE_DRIVER || "postgres";
	if (driver !== "postgres") {
		throw new Error(`STORAGE_DRIVER must be "postgres", got ${JSON.stringify(driver)}`);
	}

	let raw = process.env.DATABASE_URL;
	if (!raw) throw new Error("DATABASE_URL is required when STORAGE_DRIVER=postgres");
	try {
		let url = new URL(raw);
		if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") throw new Error();
	} catch {
		throw new Error("DATABASE_URL must be a PostgreSQL URL");
	}
	return { driver, url: raw };
}

/**
 * CONNECTOR_VERSION, or the version of the connector built beside this server. A release tag's
 * `cli-v` or `v` prefix is dropped.
 */
function connectorVersion() {
	let raw = process.env.CONNECTOR_VERSION
		?? (JSON.parse(
			readFileSync(join(import.meta.dir, "../../connector/package.json"), "utf8"),
		) as { version: string }).version;
	let version = raw.replace(/^cli-/, "").replace(/^v/, "");
	if (!/^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$/.test(version)) {
		throw new Error("CONNECTOR_VERSION must be a chopin release version like 0.2.0");
	}
	return version;
}

/**
 * Where pool Planners save their files (`SNAPSHOT_STORE_URL`), or nowhere: a setting Chopin can't use
 * turns snapshots off with one log line saying why, and Chopin starts all the same.
 */
function snapshotStore(): { snapshotStore?: SnapshotStoreConfig } {
	try {
		let store = snapshotStoreConfig(process.env);
		return store ? { snapshotStore: store } : {};
	} catch (error) {
		console.error(`chopin: snapshots are off: ${(error as Error).message}`);
		return {};
	}
}

/**
 * What wraps documents' snapshot data keys (`snapshotKeyWrapper`), which turns snapshot encryption on: a
 * setting Chopin can't use stops it starting, as Planners' saved files would otherwise be kept
 * without the encryption it was asked for.
 */
function snapshotKeys(
	store: SnapshotStoreConfig | undefined,
): { snapshotKeys?: SnapshotKeyWrapper } {
	let wrapper = snapshotKeyWrapper(process.env);
	if (!wrapper) return {};
	// A store Chopin can't use turns snapshots off and Chopin starts all the same, but not where a key
	// asked for encryption: that deployment would run with none of what it asked for.
	if (process.env.SNAPSHOT_IMAGES !== "on" || !store) {
		throw new Error(
			"SNAPSHOT_KEY_VAULT_KEY or SNAPSHOT_KEY_FILE turns snapshot encryption on, which needs SNAPSHOT_IMAGES=on and a SNAPSHOT_STORE_URL Chopin can use: set them, or unset the key",
		);
	}
	return { snapshotKeys: wrapper };
}

export function load(): Config {
	let agent = process.env.AGENT !== "off";
	let backgroundJobs = process.env.BACKGROUND_JOBS !== "off";
	let conversationPlan = process.env.CONVERSATION_PLAN === "on";
	let conversationInitiativeModel = process.env.CONVERSATION_INITIATIVE_MODEL || undefined;
	if (conversationInitiativeModel && !CLASSIFIER.test(conversationInitiativeModel)) {
		throw new Error(
			"CONVERSATION_INITIATIVE_MODEL must be an exact classifier provider/id, such as typesafe/jev-latest",
		);
	}
	let conversationInitiativeSilenceMs = milliseconds(
		"CONVERSATION_INITIATIVE_SILENCE_MS",
		15_000,
		60_000,
	);
	let decisionsModel = process.env.DECISIONS_MODEL
		|| (process.env.JEV_API_KEY || process.env.TYPESAFE_API_KEY
			? "typesafe/jev-latest"
			: process.env.OPENAI_API_KEY
			? "openai-decisions/gpt-6-luna"
			: undefined);
	if (decisionsModel && !CLASSIFIER.test(decisionsModel)) {
		throw new Error(
			"DECISIONS_MODEL must be an exact classifier provider/id, such as openai-decisions/gpt-6-luna",
		);
	}
	let timeoutRaw = process.env.DECISIONS_TIMEOUT_MS;
	let decisionsTimeoutMs = timeoutRaw === undefined ? 30_000 : Number(timeoutRaw);
	if (
		(timeoutRaw !== undefined && !/^\d+$/.test(timeoutRaw))
		|| !Number.isSafeInteger(decisionsTimeoutMs)
		|| decisionsTimeoutMs < 100 || decisionsTimeoutMs > 60_000
	) {
		throw new Error("DECISIONS_TIMEOUT_MS must be an integer between 100 and 60000 milliseconds");
	}
	let needsDecisions = conversationPlan
		? "CONVERSATION_PLAN=on"
		: agent
		? "AGENT is enabled"
		: undefined;
	if (needsDecisions && !decisionsModel) {
		throw new Error(
			`A decisions model is required when ${needsDecisions}. Set OPENAI_API_KEY for OpenAI's `
				+ "Decisions API, JEV_API_KEY for TypeSafe's Jev, or DECISIONS_MODEL to another "
				+ "classifier provider/id.",
		);
	}
	let graceRaw = process.env.PLANNER_ATTACH_GRACE_MS;
	let plannerAttachGraceMs = graceRaw === undefined ? DEFAULT_ATTACH_GRACE_MS : Number(graceRaw);
	if (
		(graceRaw !== undefined && !/^\d+$/.test(graceRaw))
		|| !Number.isSafeInteger(plannerAttachGraceMs) || plannerAttachGraceMs > 3_600_000
	) {
		throw new Error(
			"PLANNER_ATTACH_GRACE_MS must be an integer between 0 and 3600000 milliseconds",
		);
	}
	let agentConnectionPingMs = milliseconds("AGENT_CONNECTION_PING_MS", DEFAULT_LINK_PING_MS);
	let agentConnectionTimeoutMs = milliseconds(
		"AGENT_CONNECTION_TIMEOUT_MS",
		DEFAULT_LINK_TIMEOUT_MS,
	);
	if (agentConnectionTimeoutMs <= agentConnectionPingMs) {
		throw new Error("AGENT_CONNECTION_TIMEOUT_MS must be longer than AGENT_CONNECTION_PING_MS");
	}
	let agentConnectionMaxSilenceMs = milliseconds(
		"AGENT_CONNECTION_MAX_SILENCE_MS",
		DEFAULT_LINK_MAX_SILENCE_MS,
		3_600_000,
	);
	if (agentConnectionMaxSilenceMs < agentConnectionTimeoutMs) {
		throw new Error("AGENT_CONNECTION_MAX_SILENCE_MS must be at least AGENT_CONNECTION_TIMEOUT_MS");
	}
	let selection = harnessSelection();
	let serverPort = port();
	let store = snapshotStore();
	return {
		...selection,
		port: serverPort,
		model: model(selection.harness),
		historyModel: process.env.HISTORY_MODEL || model(selection.harness),
		plannerAttachGraceMs,
		agentConnectionPingMs,
		agentConnectionTimeoutMs,
		agentConnectionMaxSilenceMs,
		imageMaxBytes: imageMaxBytes(),
		agent,
		backgroundJobs,
		webResearch: agent && backgroundJobs && process.env.WEB_RESEARCH !== "off",
		chatAttachments: chatAttachments(),
		transcription: transcription(),
		researchEvidenceTimeoutMs: researchEvidenceTimeoutMs(),
		conversationPlan,
		conversationInitiativeModel,
		conversationInitiativeSilenceMs,
		decisionsModel,
		decisionsTimeoutMs,
		connectorVersion: connectorVersion(),
		buildResumeMs: milliseconds("CHOPIN_BUILD_RESUME_MS", 600_000, 3_600_000),
		caps: {
			...counted("POOL_PLANNERS_PER_USER", "planners"),
			...counted("POOL_RUNS_PER_USER", "runs"),
		},
		poolDefaultNeeds: labels("POOL_DEFAULT_NEEDS", POOL_DEFAULT_NEEDS),
		poolRunnerReleaseMs: poolRunnerReleaseMs(),
		poolConnectionsMax: poolConnectionsMax(),
		devClient: process.env.DEV_CLIENT || undefined,
		clientDir: process.env.CLIENT_DIR || undefined,
		handover: handover(),
		storage: storageConfig(),
		machineStore: machineStoreConfig(process.env),
		...store,
		...snapshotKeys(store.snapshotStore),
		auth: loadAuth(serverPort, selection.host),
	};
}

/**
 * What the operator needs to see before deciding to trust this process.
 *
 * The working directory is printed because it is the extent of what an agent
 * can read, and defaulting it to the current directory makes it too easy to
 * start one somewhere you did not intend.
 */
export function describe(config: Config): string {
	let users = config.auth.allowedUsers?.size ?? 0;
	let organizations = config.auth.allowedOrganizations?.size ?? 0;
	let teams = config.auth.allowedTeams?.length ?? 0;
	let admission = users || organizations || teams
		? `auth: github${
			config.auth.local ? " local device flow" : ""
		} (restricted: ${users} users, ${organizations} organizations, ${teams} teams)`
		: `auth: github${config.auth.local ? " local device flow" : ""} (unrestricted)`;
	let parts = [
		config.devClient ? `client: vite (${config.devClient})` : "client: built",
		config.agent
			? `agent: ${config.model || "chosen by the attached client"} (on demand)`
			: "agent: off",
		`harness: ${config.harness}`,
		...(config.harness === "atomic"
			? ["Planner: full Atomic session (shell and filesystem access as this process's user)"]
			: []),
		...(config.harness === "remote"
			? ["Planner: attached client over /api/v1/agent (model and client tools run on its machine)"]
			: []),
		...(config.harnessExtensions.length
			? [`Planner extensions: ${config.harnessExtensions.join(", ")}`]
			: []),
		config.backgroundJobs ? "background jobs: on" : "background jobs: off",
		config.webResearch ? "web research: on" : "web research: off",
		config.conversationPlan
			? `conversation plan: ${config.decisionsModel}`
			: "conversation plan: off",
		admission,
		`storage: ${config.storage.driver}`,
		config.machineStore
			? `machine store: ${new URL(config.machineStore.url).host}`
			: "machine store: off",
		config.snapshotStore
			? `snapshot store: ${config.snapshotStore.url} (${
				config.snapshotStore.clientId
					? `managed identity ${config.snapshotStore.clientId}`
					: "this VM's managed identity"
			})`
			: "snapshot store: off",
		config.auth.gitProxy ? "git proxy: on" : "git proxy: off",
		config.auth.gitRelayOff ? "git relay: off (GIT_RELAY=off)" : "git relay: on",
		config.auth.gitProxyPush ? "git proxy pushes: on" : "git proxy pushes: off",
	];
	// One setting per line, so the log never needs a separator glyph.
	return [`chopin http://${config.host}:${config.port}`, ...parts.map(part => `  ${part}`)]
		.join("\n");
}
