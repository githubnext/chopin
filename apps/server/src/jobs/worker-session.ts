import { createJustBashNetworkSandboxSession } from "@ai-sdk/sandbox-just-bash";

import { registerCredential } from "../harness/harnesses";
import { registerRemotePlanner } from "../harness/remote/registry";

import type { Payer } from "../ai/payer";
import type { WorkerKind } from "../harness/remote/registry";
import type { JobExecutionCredential } from "./registry";

export type WorkerSandbox = Awaited<ReturnType<typeof createJustBashNetworkSandboxSession>>;
type Destroyable = { destroy(): PromiseLike<void> };

export type WorkerAgent<Session extends Destroyable> = {
	createSession(options: { sessionId: string; sandboxSession: WorkerSandbox }): Promise<Session>;
};

export type WorkerSession<Session> = { session: Session; close(): Promise<void> };

/**
 * The model a worker's artifact records. Under `HARNESS=remote` the operator may configure none, and the
 * attached client then chooses its own.
 */
export function workerModel(configured: string): string {
	return configured || "attached-client";
}

/**
 * The model a worker asks its session for: the one its payer's own accounts run (`model` on its
 * credential), where it runs on a person's accounts, else `configured`.
 */
export function runModel(credential: JobExecutionCredential, configured: string): string {
	return credential.kind === "active-planner" && credential.model
		? credential.model(configured)
		: configured;
}

async function openAbortable<T extends Destroyable>(
	opening: Promise<T>,
	aborted: Promise<never>,
): Promise<T> {
	try {
		return await Promise.race([opening, aborted]);
	} catch (err) {
		void opening.then(late => late.destroy()).catch(() => {});
		throw err;
	}
}

/**
 * Opens one bounded worker session for a document: a fresh sandbox, a registered
 * per-session credential, and the agent session. The session is also registered as
 * an isolated session of the document, so under `HARNESS=remote` it runs in the
 * client attached as that document's Planner. Aborting while either resource is
 * still opening destroys it once it arrives. `close()` destroys the session, then
 * the sandbox, then releases the credential, continuing past failures.
 */
export async function openWorkerSession<Session extends Destroyable>(
	agent: WorkerAgent<Session>,
	options: {
		channelId: string;
		token: () => string | undefined;
		maxAiCredits: number;
		aborted: Promise<never>;
		openSandbox?: () => Promise<WorkerSandbox>;
		/**
		 * Who asked for the work, whose AI accounts its models run on under `HARNESS=remote`. A worker
		 * nobody asked for runs no model there.
		 */
		payer?: Payer;
		/** The worker's job, named in the log of the session it runs in. */
		job?: WorkerKind;
	},
): Promise<WorkerSession<Session>> {
	let openSandbox = options.openSandbox ?? (() => createJustBashNetworkSandboxSession());
	let sandbox = await openAbortable(openSandbox(), options.aborted);
	let sessionId = crypto.randomUUID();
	let release = registerCredential(sessionId, options.token, options.maxAiCredits);
	let payer = options.payer;
	let unregister = registerRemotePlanner(sessionId, {
		channelId: options.channelId,
		isolated: true,
		kind: options.job ? `worker:${options.job}` : "worker",
		...(payer ? { payer: () => payer } : {}),
	});
	let session: Session | undefined;
	let close = async () => {
		try {
			await session?.destroy();
		} finally {
			try {
				await sandbox.destroy();
			} finally {
				unregister();
				release();
			}
		}
	};
	try {
		session = await openAbortable(
			agent.createSession({ sessionId, sandboxSession: sandbox }),
			options.aborted,
		);
	} catch (err) {
		await close().catch(() => {});
		throw err;
	}
	return { session, close };
}
