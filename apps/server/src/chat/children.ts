/**
 * A root document's children, as its one Chat and Planner see them.
 *
 * Every read re-asks storage whether the child still belongs to this root, in
 * this repository, unarchived: a child id from a prompt, a tool argument or a
 * queued message is a claim, not a capability.
 */
import { isChannelId } from "../channels/id";
import * as Service from "../plan/service";

import type { Server } from "bun";
import type { DocumentRoom } from "../agent/tools";
import type { Plan } from "../plan/service";
import type { ChannelRecord } from "../storage/model";
import type { ChannelStore } from "../storage/port";
import type { SocketData } from "../wire";

export const MAX_CHILDREN = 100;

export type ChildSummary = { id: string; title: string; createdAt: string };

export type ChildDocuments = {
	list(): Promise<ChildSummary[]>;
	resolve(childId: string): Promise<ChildSummary | undefined>;
	open<T>(childId: string, action: (child: DocumentRoom) => Promise<T>): Promise<T>;
};

export type ChildDocumentDeps = {
	rootId: string;
	repositoryId: string;
	channels: Pick<ChannelStore, "get" | "children">;
	server: Server<SocketData>;
	/** Holds the child's room open under its document transition while `action` runs. */
	withChildPlan: <T>(childId: string, action: (plan: Plan) => Promise<T>) => Promise<T>;
};

function childRoom(id: string, plan: Plan, server: Server<SocketData>): DocumentRoom {
	return {
		id,
		plan,
		server,
		publish: mutation => Service.publish(plan, server, id, mutation, { agent: true }),
		persist: () => Service.persist(plan),
		exclusive: action => Service.exclusive(plan, action),
		anchors: () => Service.anchors(plan, server, id),
		changes: found => Service.changes(plan, server, id, found),
	};
}

function summary(child: ChannelRecord): ChildSummary {
	return { id: child.id, title: child.title, createdAt: child.createdAt.toISOString() };
}

/** The one children failure whose text is written for the model. */
export class UnknownChild extends Error {
	constructor(created?: string) {
		super(
			created
				? `${created} is not nested in this document: it is a separate document this one created, `
					+ "with its own Chat and Planner. Read it with `orchestrate` "
					+ `${JSON.stringify({ operation: "read", target: created })}, and change it by sending `
					+ "its Planner an `orchestrate` `instruct`."
				: "no such child document nested in this document",
		);
	}
}

/**
 * A child of `rootId` in `repositoryId`, unarchived, under a live root; otherwise undefined.
 *
 * Every route into a child — a tool, a comment, an MCP instruction — asks this again.
 */
export async function resolveChild(
	channels: Pick<ChannelStore, "get">,
	rootId: string,
	repositoryId: string,
	childId: string,
): Promise<ChildSummary | undefined> {
	if (typeof childId !== "string" || !isChannelId(childId) || childId === rootId) {
		return undefined;
	}
	if (!await rootLive(channels, rootId, repositoryId)) return undefined;
	let child = await channels.get(childId);
	return belongs(child, rootId, repositoryId) ? summary(child) : undefined;
}

async function rootLive(
	channels: Pick<ChannelStore, "get">,
	rootId: string,
	repositoryId: string,
): Promise<boolean> {
	let root = await channels.get(rootId);
	return !!root && !root.parentChannelId && !root.archivedAt && root.repositoryId === repositoryId;
}

function belongs(
	child: ChannelRecord | undefined,
	rootId: string,
	repositoryId: string,
): child is ChannelRecord {
	return !!child && child.parentChannelId === rootId && child.repositoryId === repositoryId
		&& !child.archivedAt;
}

export function createChildDocuments(deps: ChildDocumentDeps): ChildDocuments {
	let resolve = (childId: string) =>
		resolveChild(deps.channels, deps.rootId, deps.repositoryId, childId);
	/**
	 * Refuses an id no child of this root has. A document this root created is no child, but a
	 * model that has its id reaches for the child tools; it is told where that document is read.
	 */
	let unknown = async (childId: string): Promise<UnknownChild> => {
		if (!isChannelId(childId)) return new UnknownChild();
		let channel = await deps.channels.get(childId);
		let created = !!channel && channel.createdFrom === deps.rootId && !channel.parentChannelId
			&& channel.repositoryId === deps.repositoryId && !channel.archivedAt;
		return new UnknownChild(created ? childId : undefined);
	};
	return {
		async list() {
			if (!await rootLive(deps.channels, deps.rootId, deps.repositoryId)) return [];
			return (await deps.channels.children(deps.rootId, MAX_CHILDREN))
				.filter(child => belongs(child, deps.rootId, deps.repositoryId))
				.map(summary);
		},
		resolve,
		async open(childId, action) {
			if (!await resolve(childId)) throw await unknown(childId);
			return deps.withChildPlan(childId, async plan => {
				// Archive and delete take the same transition, so this answer holds for the action.
				if (!await resolve(childId)) throw new UnknownChild();
				return action(childRoom(childId, plan, deps.server));
			});
		},
	};
}
