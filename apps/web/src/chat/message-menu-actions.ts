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
 * Edit and Remove from queue for their own message waiting in line, until its turn starts.
 */
export function messageMenuActions(
	message: Message,
	handle: string,
	quietFailures: boolean,
): MessageMenuActions {
	let own = message.author.kind === "member" && message.author.handle === handle;
	let failed = own && deliveryOf(message) === "failed" && !quietFailures;
	let waiting = own && !message.echo && message.queued?.position !== undefined;
	return { delete: failed, retry: failed, edit: waiting, cancel: waiting };
}
