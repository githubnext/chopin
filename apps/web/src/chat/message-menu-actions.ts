import { deliveryOf } from "./delivery";

import type { Message } from "./model";

export type MessageMenuActions = {
	delete: boolean;
	retry: boolean;
	edit: boolean;
	cancel: boolean;
};

/**
 * Try again and Delete for a person's own message the server refused, which only this browser has;
 * Edit and Remove from queue for their own message waiting in line, until its turn starts; and
 * Remove from queue for any writer (`canEdit`) of a message held while its sender's access is
 * checked.
 */
export function messageMenuActions(
	message: Message,
	handle: string,
	quietFailures: boolean,
	canEdit = false,
): MessageMenuActions {
	let own = message.author.kind === "member" && message.author.handle === handle;
	let failed = own && deliveryOf(message) === "failed" && !quietFailures;
	let waiting = !message.echo && message.queued?.position !== undefined;
	return {
		delete: failed,
		retry: failed,
		edit: own && waiting,
		cancel: waiting && (own || (canEdit && !!message.queued?.held)),
	};
}
