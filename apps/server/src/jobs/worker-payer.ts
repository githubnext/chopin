import type { Payer } from "../ai/payer";
import type { JsonValue } from "../storage/model";
import type { StorageAdapter } from "../storage/port";

/** How far back a document's History is read for who last edited it. */
const HISTORY_READ = 50;

/**
 * Whose AI accounts a background job's worker runs on under the remote harness: whoever caused the
 * work. A research turn's evidence and answer: whoever asked the turn. A document's description:
 * whoever caused the revision it describes (`causeOf`: its editor, its MCP author, or the person
 * whose Planner turn wrote it, as a commit this process heard said), else, after a restart, the
 * latest person whose edits History shows at or before it. History's summaries: whoever opened
 * History and asked for them first (`askerOf`), else, after a restart, the newest person whose
 * sessions they summarise. Undefined when nobody can be named.
 */
export async function jobPayer(
	job: { id: string; channelId: string; type: string; input: JsonValue },
	deps: {
		storage: Pick<StorageAdapter, "research" | "versions" | "users">;
		causeOf: (channelId: string, revision: number) => string | undefined;
		askerOf: (jobId: string) => string | undefined;
	},
): Promise<Payer | undefined> {
	let { storage } = deps;
	let input = (job.input ?? {}) as { revision?: unknown; versions?: unknown };
	let userId: string | undefined;
	if (job.type === "research-evidence" || job.type === "research-answer") {
		userId = (await storage.research.findTurnByJob(job.channelId, job.id))?.requestedBy;
	} else if (job.type === "document-summary" && typeof input.revision === "number") {
		let revision = input.revision;
		userId = deps.causeOf(job.channelId, revision)
			?? (await storage.versions.list(job.channelId, HISTORY_READ))
				.find(version => version.authorId && version.revision <= revision)?.authorId;
	} else if (job.type === "version-summary") {
		userId = deps.askerOf(job.id);
		if (!userId && Array.isArray(input.versions)) {
			let sessions = await Promise.all(
				input.versions.map(version =>
					storage.versions.get(job.channelId, String((version as { id?: unknown }).id))
				),
			);
			userId = sessions
				.filter(session => session?.authorId)
				.toSorted((left, right) => right!.updatedAt.getTime() - left!.updatedAt.getTime())[0]
				?.authorId;
		}
	}
	let user = userId ? await storage.users.get(userId) : undefined;
	return user ? { userId: user.id, handle: user.login } : undefined;
}
