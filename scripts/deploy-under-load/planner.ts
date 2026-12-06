/**
 * Pool machines and the Planner backends they run, as `chopin connect` does it but scripted: each
 * machine is paired with a pool pairing key the operator mints, polls for the Planners Chopin asks
 * it to run and opens its connection again when a new process does not know it; each backend
 * attaches one document over the agent link with a credential Chopin issued, answers each message
 * once in the words `Reply <tag>`, and after a restart does what `docs/agent-connection.md` asks of
 * a backend: connects again at once and retries a `resume` the server refuses with `retry`.
 */
import { connectAgent } from "../../packages/agent-link/src/client";
import {
	CONNECTOR_CAPABILITIES_HEADER,
	CONNECTOR_GUESTS_HEADER,
	CONNECTOR_PLANNER_COMMAND_HEADER,
	CONNECTOR_PLATFORM_HEADER,
	CONNECTOR_POOL_HEADER,
	CONNECTOR_PROTOCOL_HEADER,
	CONNECTOR_SANDBOX_HEADER,
	CONNECTOR_VERSION_HEADER,
} from "../../packages/protocol/connector";
import { CONNECTOR_PROTOCOL } from "../../apps/connector/src/version";
import { finishTurn, resumeAfterRestart } from "../../apps/server/src/testing/agent-link";
import { RELEASE } from "../../e2e/release";
import { Calls } from "./session";

import type { AgentClient, AgentHandlers, TurnContext } from "../../packages/agent-link/src/client";
import type { Prompt } from "./analysis";

/** Who manages the run's pool: mints each machine's pairing key. */
export const OPERATOR = "pool-operator";

/** What a Linux pool machine of size 8 says of itself on every request. */
const POOL_MACHINE = {
	[CONNECTOR_SANDBOX_HEADER]: "mxc",
	[CONNECTOR_GUESTS_HEADER]: "1",
	[CONNECTOR_POOL_HEADER]: "1",
	[CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8",
};

export type Machine = {
	credential(document: string): Promise<string | undefined>;
	/** A credential for `document` with when it ends, asked as `credential` is. */
	issueCredential(document: string): Promise<IssuedCredential | undefined>;
	/**
	 * A credential renewed for a backend that runs: asked as `issueCredential` is, but tallied in
	 * `renewals` instead of the run's calls, as one not answered during a hand-over is asked again.
	 */
	renewCredential(document: string): Promise<IssuedCredential | undefined>;
	reconnect(): Promise<void>;
	poll(planners: string[]): Promise<{ kind?: string; planners?: Array<{ id: string }> }>;
	disconnect(): Promise<unknown>;
};

/** How a backend's Planner credential was kept: renewals answered, asked again, and run out first. */
export type CredentialReport = { renewed: number; retried: number; lapses: number };

/** A Planner credential as Chopin issues it: the token, and when it stops opening links (epoch ms). */
export type IssuedCredential = { token: string; expiresAt: number };

/**
 * A backend's Planner credential, renewed (`issue`) 5 minutes before the one it holds ends, by the
 * `expiresAt` Chopin issued it with, as the connector renews the one it writes for a Planner
 * (`CHOPIN_PLANNER_TOKEN_FILE`): a credential opens links for 15 minutes only, and a backend
 * resumes after a restart however long it has run. A renewal that isn't answered, as one asked
 * during a hand-over, keeps the one it has and is asked again soon; it counts as `retried`. A
 * credential still in use once it has ended counts as a lapse, once, whether that is seen when it
 * is read, when its report is, or when a renewal answered late replaces it.
 */
export function renewedCredential(
	issue: () => Promise<IssuedCredential | undefined>,
	first: IssuedCredential,
	options: { renewBeforeMs?: number; retryMs?: number; floorMs?: number; now?: () => number } = {},
): { current(): string; report(): CredentialReport; stop(): void } {
	let { renewBeforeMs = 5 * 60_000, retryMs = 30_000, floorMs = 60_000, now = Date.now } = options;
	let held = first;
	let lapsed = false;
	let report: CredentialReport = { renewed: 0, retried: 0, lapses: 0 };
	let check = () => {
		if (!lapsed && now() >= held.expiresAt) {
			lapsed = true;
			report.lapses++;
		}
	};
	let timer: ReturnType<typeof setTimeout> | undefined;
	let stopped = false;
	let schedule = (ms: number) => {
		timer = setTimeout(renew, ms);
	};
	// The next renewal of one just issued, never sooner than `floorMs`, so a clock far ahead of
	// Chopin's doesn't ask again and again; a renewal not answered is asked again after `retryMs`.
	let renewHeld = () => schedule(Math.max(floorMs, held.expiresAt - renewBeforeMs - now()));
	let renew = async () => {
		let renewed = await issue().catch(() => undefined);
		if (stopped) return;
		check();
		if (renewed) {
			held = renewed;
			lapsed = false;
			report.renewed++;
			renewHeld();
		} else {
			report.retried++;
			schedule(retryMs);
		}
	};
	renewHeld();
	return {
		current() {
			check();
			return held.token;
		},
		report() {
			check();
			return { ...report };
		},
		stop() {
			stopped = true;
			clearTimeout(timer);
		},
	};
}

/** A one-time pool pairing key for a machine labelled `label`, which the operator signed in as `cookie` mints. */
export async function mintPoolKey(origin: string, cookie: string, label: string): Promise<string> {
	let minted = await fetch(`${origin}/api/pool/pairing-keys`, {
		method: "POST",
		headers: { cookie, origin, "content-type": "application/json" },
		body: JSON.stringify({ label }),
	});
	if (!minted.ok) throw new Error(`no pool pairing key: ${minted.status} ${await minted.text()}`);
	return ((await minted.json()) as { key: string }).key;
}

/**
 * Pairs a pool machine labelled `label` with a key the operator signed in as `cookie` mints, and
 * connects it. `calls` tallies every request to the connector API.
 */
export async function pairMachine(
	origin: string,
	cookie: string,
	label: string,
	calls: Calls,
	/** Where its backends' renewals are tallied, apart from `calls`. */
	renewals: Calls = new Calls(),
): Promise<Machine> {
	let key = await mintPoolKey(origin, cookie, label);
	let post = (
		what: string,
		path: string,
		body: unknown,
		extra: Record<string, string> = {},
		expected: number[] = [],
		tally: Calls = calls,
	) =>
		tally.fetch(what, new URL(path, origin).href, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				[CONNECTOR_PROTOCOL_HEADER]: String(CONNECTOR_PROTOCOL),
				[CONNECTOR_VERSION_HEADER]: RELEASE,
				...POOL_MACHINE,
				...extra,
			},
			body: JSON.stringify(body),
		}, expected);
	let paired = await (await post("pair", "/api/connector/pairings", { pool: true, key, label }))
		?.json() as { token: string };
	let token = "";
	let open = async () => {
		let opened = await post("connect", "/api/connector/connections", { label, checkouts: [] }, {
			[CONNECTOR_PLATFORM_HEADER]: "linux x64",
			[CONNECTOR_PLANNER_COMMAND_HEADER]: "1",
			authorization: `Bearer ${paired.token}`,
		});
		if (!opened?.ok) throw new Error(`could not connect the machine: ${opened?.status}`);
		token = ((await opened.json()) as { token: string }).token;
	};
	await open();
	let issueCredential = async (document: string, tally: Calls = calls) => {
		let issued = await post(
			tally === calls ? "planner credential" : "planner credential renewal",
			"/api/connector/planner",
			{ document },
			{ authorization: `Bearer ${paired.token}` },
			[],
			tally,
		);
		if (!issued?.ok) return undefined;
		let { token, expiresAt } = (await issued.json()) as { token: string; expiresAt: number };
		return { token, expiresAt };
	};
	return {
		reconnect: open,
		credential: async document => (await issueCredential(document))?.token,
		issueCredential,
		renewCredential: document => issueCredential(document, renewals),
		// A new process does not know the connection, and says so with a 409 the connector opens it again for.
		poll: async planners => {
			let response = await post(
				"planner poll",
				"/connector/mcp",
				{
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name: "wait_for_work", arguments: { planners } },
				},
				{ authorization: `Bearer ${token}` },
				[409],
			);
			let body = await response?.json() as {
				result?: { isError?: boolean; content: Array<{ text: string }> };
				error?: unknown;
			} | undefined;
			if (!response?.ok || !body || body.error || !body.result || body.result.isError) {
				throw new Error(`the poll was refused: ${response?.status} ${JSON.stringify(body)}`);
			}
			return JSON.parse(body.result.content[0]!.text);
		},
		disconnect: async () =>
			await post("disconnect", "/connector/mcp", {
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "disconnect_workspace", arguments: {} },
			}, { authorization: `Bearer ${token}` }),
	};
}

export type Resume = { document: string; attempts: number; at: number };
export type Close = { document: string; code: number; reconnectWithinMs?: number; at: number };

export type Backend = {
	document: string;
	prompts: Prompt[];
	resumes: Resume[];
	closes: Close[];
	errors: string[];
	/** Lets the turns a message asked to hold go on. */
	release(): void;
	detach(): Promise<void>;
};

const TAG = /\[([a-z]\d+)\]/g;

/**
 * A Planner backend for one document. A message that says `hold me` keeps its turn running until
 * `release()`. `turnMs` is how long every other turn takes, as a model takes time to answer.
 */
export async function startBackend(
	origin: string,
	token: string | (() => string),
	document: string,
	options: { turnMs: number },
): Promise<Backend> {
	// Read for each link it opens, as a Planner reads its renewed credential before each.
	let credential = typeof token === "function" ? token : () => token;
	let prompts: Prompt[] = [];
	let resumes: Resume[] = [];
	let closes: Close[] = [];
	let errors: string[] = [];
	let held = Promise.withResolvers<void>();
	let state = { ended: false };
	let release = () => {
		held.resolve();
		held = Promise.withResolvers<void>();
	};
	let handlers: AgentHandlers = {
		// A Planner on the pool runs each turn on its own person's AI accounts; these turns call no model.
		ai() {},
		// A message given to the turn this backend is running, which is quoted once, as a turn's prompt is.
		steer(message) {
			prompts.push({ document, tag: [...message.prompt.matchAll(TAG)].at(-1)?.[1], steered: true });
		},
		async turn(context: TurnContext) {
			let prompt = context.message.prompt;
			if (prompt.startsWith("[Background job")) {
				context.emit({ type: "stream-start", modelId: "scripted" });
				return finishTurn(context);
			}
			let tag = [...prompt.matchAll(TAG)].at(-1)?.[1];
			prompts.push({ document, tag });
			if (prompt.includes("hold me")) {
				let gate = held.promise;
				let aborted = new Promise<void>(resolve =>
					context.signal.addEventListener("abort", () => resolve(), { once: true })
				);
				await Promise.race([gate, aborted]);
				if (context.signal.aborted) return context.end("aborted");
			} else {
				await Bun.sleep(options.turnMs);
			}
			context.emit({ type: "stream-start", modelId: "scripted" });
			let thread = /using thread (\S+?)\./.exec(prompt)?.[1];
			if (thread) {
				await context.callHostTool("reply_comment", { thread, text: `Reply ${tag}` });
			} else {
				let id = `reply-${tag ?? "?"}`;
				context.emit({ type: "text-start", id });
				context.emit({ type: "text-delta", id, delta: `Reply ${tag ?? "?"}` });
				context.emit({ type: "text-end", id });
			}
			finishTurn(context);
		},
	};
	let client: AgentClient = await connectAgent({
		url: origin,
		token: credential(),
		document,
		handlers,
	});
	let watching = (async () => {
		while (!state.ended) {
			let previous = client;
			let closed = await previous.closed;
			if (state.ended) return;
			closes.push({
				document,
				code: closed.code,
				reconnectWithinMs: closed.reconnectWithinMs,
				at: performance.now(),
			});
			try {
				let resumed = await resumeAfterRestart(previous, {
					url: origin,
					document,
					handlers,
					token: credential,
				});
				client = resumed.client;
				resumes.push({ document, attempts: resumed.attempts, at: performance.now() });
			} catch (error) {
				if (!state.ended) errors.push(`${document}: ${String(error)}`);
				return;
			}
		}
	})();
	return {
		document,
		prompts,
		resumes,
		closes,
		errors,
		release,
		async detach() {
			state.ended = true;
			held.resolve();
			await client.detach().catch(() => {});
			await Promise.race([watching, Bun.sleep(200)]);
		},
	};
}

/**
 * The connector's poll beside its backends, as `apps/connector/src/planner.ts` does it: poll
 * naming the Planners it runs, and open the connection again when the server does not know it. A
 * Planner the server stops asking for is counted, not stopped: a restart must never cause one.
 */
export function pollPlanners(machine: Machine, running: () => string[]) {
	let state = { on: true };
	let reopened = 0;
	let withdrawn: string[] = [];
	let loop = (async () => {
		while (state.on) {
			try {
				let answer = await machine.poll(running());
				if (answer.kind === "planners" && Array.isArray(answer.planners)) {
					let wanted = new Set(answer.planners.map(value => value.id));
					for (let id of running()) {
						if (!wanted.has(id) && !withdrawn.includes(id)) withdrawn.push(id);
					}
				}
			} catch {
				if (!state.on) return;
				for (let attempt = 0; state.on; attempt++) {
					try {
						await machine.reconnect();
						reopened++;
						break;
					} catch {
						await Bun.sleep(250);
					}
				}
			}
		}
	})();
	return {
		get reopened() {
			return reopened;
		},
		withdrawn,
		async stop() {
			state.on = false;
			await machine.disconnect().catch(() => {});
			await Promise.race([loop, Bun.sleep(300)]);
		},
	};
}
