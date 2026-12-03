import { ownModel } from "../chat/model-choice";
import { JobExecutionError } from "./registry";

import type { ActiveOwnerBinding } from "../agent/active-owner";
import type { Payer } from "../ai/payer";
import type { Sessions } from "../auth/session";
import type { JsonValue } from "../storage/model";
import type { StorageAdapter } from "../storage/port";
import type { Chat as Wire } from "@chopin/protocol";
import type { JobExecutionCredential } from "./registry";

/** How far back a document's History is read for who last edited it. */
const HISTORY_READ = 50;

/**
 * Whose AI accounts a background job's worker runs on under the remote harness: whoever caused the
 * work. A job asked for on someone's behalf names them in its input (`EnqueueJob.payerId`): a
 * document's description, whoever caused the revision it describes, or nobody (null) for a revision
 * nobody caused, which runs on nobody's; History's summaries, whoever opened History and asked for
 * them first. A research turn's evidence and answer: whoever asked the
 * turn. A job that names nobody, as one queued before jobs named their payer: a description, the
 * latest person whose edits History shows at or before its revision; summaries, the newest person
 * whose sessions they summarise. Undefined when nobody can be named.
 */
export async function jobPayer(
	job: { id: string; channelId: string; type: string; input: JsonValue },
	storage: Pick<StorageAdapter, "research" | "versions" | "users">,
): Promise<Payer | undefined> {
	let input = (job.input ?? {}) as { payerId?: unknown };
	// Named in the job (null: nobody caused it, and nobody is guessed for it), else guessed for a
	// job queued before jobs named their payer.
	let userId = typeof input.payerId === "string"
		? input.payerId
		: input.payerId === null
		? undefined
		: await caused(job, storage);
	let user = userId ? await storage.users.get(userId) : undefined;
	return user ? { userId: user.id, handle: user.login } : undefined;
}

/** Who caused a job that doesn't name them, as its research turn or History tells it. */
async function caused(
	job: { id: string; channelId: string; type: string; input: JsonValue },
	storage: Pick<StorageAdapter, "research" | "versions">,
): Promise<string | undefined> {
	let input = (job.input ?? {}) as { revision?: unknown; versions?: unknown };
	if (job.type === "research-evidence" || job.type === "research-answer") {
		return (await storage.research.findTurnByJob(job.channelId, job.id))?.requestedBy;
	}
	if (job.type === "document-summary" && typeof input.revision === "number") {
		let revision = input.revision;
		return (await storage.versions.list(job.channelId, HISTORY_READ))
			.find(version => version.authorId && version.revision <= revision)?.authorId;
	}
	if (job.type !== "version-summary" || !Array.isArray(input.versions)) return undefined;
	let sessions = await Promise.all(
		input.versions.map(version =>
			storage.versions.get(job.channelId, String((version as { id?: unknown }).id))
		),
	);
	return sessions
		.filter(session => session?.authorId)
		.toSorted((left, right) => right!.updatedAt.getTime() - left!.updatedAt.getTime())[0]
		?.authorId;
}

/**
 * The credential a worker runs with: the document Planner owner's binding, whose GitHub calls (public
 * web search, an AI research agent of Copilot's, among them) run on the owner's token, or, where work
 * runs on the accounts of whoever caused it (`perPerson`), on the payer's own sign-in, and only while
 * it lasts: none while they aren't signed in here, never the owner's in their place.
 */
export async function workerCredential(
	binding: Pick<
		ActiveOwnerBinding,
		| "token"
		| "ownerSessionId"
		| "ownerGeneration"
		| "credentialRevision"
		| "expiresAt"
		| "signal"
		| "revalidate"
	>,
	payer: Payer | undefined,
	perPerson: boolean,
	sessions: Pick<Sessions, "forUser" | "isLive">,
	/**
	 * The payer's own accounts' models, read now (`own` undefined where they couldn't be listed): the
	 * model their worker runs is named from these. For the machine's own person (`linkOwn`), whose
	 * client runs its own default for a turn that names none, a list that can't be read names none;
	 * under the Copilot SDK (`copilot`), the configured model goes as it is, as a Chat turn's does:
	 * their own Copilot decides on their token, falling back to its default.
	 */
	models?: { own: Wire.ModelCatalog | undefined; linkOwn?: true; copilot?: true },
): Promise<Extract<JobExecutionCredential, { kind: "active-planner" }>> {
	let signedIn = perPerson && payer ? await sessions.forUser(payer.userId) : undefined;
	let named = models && ((configured: string) => {
		let model = models.own && ownModel(models.own, configured || undefined);
		if (model) return model;
		if (models.linkOwn) return "";
		if (models.copilot) return configured;
		throw new JobExecutionError("models-unread");
	});
	return {
		kind: "active-planner",
		token: perPerson ? signedIn?.access.token : binding.token,
		ownerSessionId: binding.ownerSessionId,
		ownerGeneration: binding.ownerGeneration,
		credentialRevision: binding.credentialRevision,
		expiresAt: new Date(binding.expiresAt),
		signal: binding.signal,
		authorize: async () =>
			await binding.revalidate() && (!signedIn || sessions.isLive(signedIn.session.id)),
		...(payer ? { payer } : {}),
		...(named ? { model: named } : {}),
	};
}
