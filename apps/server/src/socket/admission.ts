import { REFUSAL_HEADER } from "@chopin/protocol/restart";

import { ownOrigin } from "../auth/config";
import { isChannelId } from "../channels/id";
import { GitHubError } from "../github/client";
import { uid } from "../ids";
import { StorageError } from "../storage/errors";
import { demoRoster } from "../demo/roster";
import { askAccess } from "./access";
import { decisionWatch } from "./decision-watch";

import type { HostedAuth } from "../auth/routes";
import type { SidebarSocketData, SocketData } from "../wire";

export type Admission = { data: SocketData } | { status: number; reason: string };

export type SidebarAdmission = { data: SidebarSocketData } | { status: number; reason: string };

/**
 * The HTTP answer to a socket handshake that admission refused, marked as Chopin's own so the
 * client can tell it from a proxy's 4xx while Chopin is away.
 */
export function refused(outcome: { status: number; reason: string }): Response {
	return new Response(outcome.reason, {
		status: outcome.status,
		headers: { [REFUSAL_HEADER]: "1" },
	});
}

function probing(request: Request): boolean {
	return request.headers.get("x-chopin-socket-probe") === "1"
		&& request.headers.get("upgrade")?.toLowerCase() !== "websocket";
}

export async function admitSidebar(request: Request, auth: HostedAuth): Promise<SidebarAdmission> {
	try {
		if (!probing(request) && !ownOrigin(auth.config, request.headers.get("origin"))) {
			return { status: 403, reason: "origin is not allowed" };
		}
		let session = await auth.sessions.authenticate(request);
		let credential = auth.sessions.credential(request);
		if (!session || !credential) return { status: 401, reason: "authentication required" };
		return {
			data: {
				sidebar: true,
				handle: session.user.login,
				principalId: session.user.id,
				sessionId: session.session.id,
				authorizedUntil: session.session.expiresAt.getTime(),
				credential,
				decisionWatch: decisionWatch(),
			},
		};
	} catch (err) {
		if (err instanceof StorageError && err.failure === "unavailable") {
			return { status: 503, reason: "session storage is temporarily unavailable" };
		}
		return { status: 500, reason: "admission failed" };
	}
}

export async function admit(
	request: Request,
	url: URL,
	auth: HostedAuth,
	options: {
		deleting?: (channelId: string) => boolean;
		readOnly?: (channelId: string) => boolean;
		channelEpoch?: (channelId: string) => number;
		channelBusy?: (channelId: string) => boolean;
		now?: () => number;
	} = {},
): Promise<Admission> {
	try {
		if (!probing(request) && !ownOrigin(auth.config, request.headers.get("origin"))) {
			return { status: 403, reason: "origin is not allowed" };
		}
		let session = await auth.sessions.authenticate(request);
		if (!session) return { status: 401, reason: "authentication required" };
		let claimed = url.searchParams.getAll("actor");
		let actor;
		if (claimed.length) {
			actor = claimed.length === 1 ? demoRoster(auth.config).get(claimed[0]!) : undefined;
			if (!actor) return { status: 403, reason: "actor is not allowed" };
		}
		let id = (url.searchParams.get("channel") || "").toLowerCase();
		if (!isChannelId(id)) return { status: 400, reason: "bad channel" };
		if (options.deleting?.(id)) return { status: 404, reason: "channel not found" };
		// Capture mutation state BEFORE reading storage so any in-flight or concurrent write
		// invalidates the carried snapshot even if it lands before `askAccess` returns.
		let busyBefore = options.channelBusy?.(id) ?? false;
		let epochBefore = busyBefore ? undefined : options.channelEpoch?.(id);
		let readAt = options.now?.() ?? performance.now();
		let channel = await auth.storage.channels.get(id);
		if (!channel) return { status: 404, reason: "channel not found" };
		let parentId = channel.parentChannelId;
		let parentBusyBefore = parentId !== undefined && (
			(options.deleting?.(parentId) ?? false) || (options.channelBusy?.(parentId) ?? false)
		);
		let parentEpochBefore = parentId !== undefined && !parentBusyBefore
			? options.channelEpoch?.(parentId)
			: undefined;
		let access = await auth.sessions.use(
			session,
			token =>
				askAccess(() =>
					auth.github.repositoryAccess(
						token,
						channel.repositoryOwner,
						channel.repositoryName,
					)
				),
		);
		// An answer that came too late to rely on, as across a suspend, admits nobody.
		if (!access.value) {
			return { status: 503, reason: "repository access is temporarily unavailable" };
		}
		let repository = access.value.value;
		if (!repository || repository.id !== channel.repositoryId || !repository.permissions.pull) {
			return { status: 404, reason: "channel not found" };
		}
		let credential = auth.sessions.credential(request);
		// The login can end while repository access is checked; never upgrade for an ended one.
		if (!credential || !auth.sessions.isLive(session.session.id)) {
			return { status: 401, reason: "authentication required" };
		}
		let canManage = repository.permissions.push || repository.permissions.admin;
		let parentClear = parentId === undefined || (
			!parentBusyBefore
			&& !options.deleting?.(parentId)
			&& !options.channelBusy?.(parentId)
			&& (parentEpochBefore === undefined || options.channelEpoch!(parentId) === parentEpochBefore)
		);
		let openChannel = epochBefore !== undefined
				&& parentClear
				&& !options.channelBusy?.(channel.id)
				&& options.channelEpoch!(channel.id) === epochBefore
				&& !options.deleting?.(channel.id)
				&& !options.readOnly?.(channel.id)
			? {
				channel,
				epoch: epochBefore,
				...(parentEpochBefore === undefined ? {} : { parentEpoch: parentEpochBefore }),
				at: readAt,
			}
			: undefined;
		return {
			data: {
				room: channel.id,
				channelTitle: channel.title,
				channelSlug: channel.slug,
				channelUpdatedAt: channel.updatedAt.toISOString(),
				channelDescriptionRevision: channel.description?.revision ?? 0,
				...(channel.description ? { channelDescription: channel.description.value } : {}),
				...(channel.archivedAt
					? { channelArchivedAt: channel.archivedAt.toISOString() }
					: {}),
				...(channel.fullWidth ? { channelFullWidth: true as const } : {}),
				...(openChannel ? { openChannel } : {}),
				handle: actor ? actor.id : session.user.login,
				...(actor
					? { actor }
					: session.user.avatarUrl
					? { avatarUrl: session.user.avatarUrl }
					: {}),
				client: uid(),
				canEdit: canManage && !channel.archivedAt && !options.readOnly?.(channel.id),
				canManage,
				principalId: session.user.id,
				sessionId: session.session.id,
				authorizedUntil: session.session.expiresAt.getTime(),
				credential,
				repositoryId: repository.id,
				repositoryOwner: repository.owner,
				repositoryName: repository.name,
				repositoryDefaultBranch: repository.defaultBranch,
				accessChecked: access.value.asked,
			},
		};
	} catch (err) {
		if (err instanceof GitHubError) {
			let transient = err.status === 429 || err.status === 502 || err.status === 503;
			return {
				status: err.status === 401 ? 401 : transient ? 503 : 403,
				reason: err.status === 401
					? "GitHub authorization expired"
					: transient
					? "repository access is temporarily unavailable"
					: "repository access failed",
			};
		}
		if (err instanceof StorageError) {
			return {
				status: err.failure === "unavailable" ? 503 : 500,
				reason: "channel storage failed",
			};
		}
		return { status: 500, reason: "admission failed" };
	}
}
