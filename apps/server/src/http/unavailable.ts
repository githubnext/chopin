/**
 * What a request answers when the database couldn't serve it, as in a failover: 503 with
 * `Retry-After`, a cue to ask again in a few seconds. An error no route answers would be a 500,
 * which says the request will fail the same way again.
 */

import { StorageError } from "../storage/errors";

/** Seconds a client waits before it asks again. */
export const RETRY_AFTER = "5";

/** Whether `error` is storage that couldn't answer: a failure that passes. */
export function storageUnavailable(error: unknown): boolean {
	return error instanceof StorageError && error.failure === "unavailable";
}

/** `response`, with `Retry-After` set. */
export function retryLater(response: Response): Response {
	response.headers.set("retry-after", RETRY_AFTER);
	return response;
}

/**
 * `request`'s answer from `run`, or 503 with `Retry-After` where storage couldn't answer it: JSON
 * under `/api/`, text elsewhere. A 503 is always to ask again later, so one `run` answers without
 * `Retry-After` gets it.
 */
export async function orUnavailable(
	request: Request,
	run: () => Promise<Response | undefined> | Response | undefined,
): Promise<Response | undefined> {
	let answer: Response | undefined;
	try {
		answer = await run();
	} catch (error) {
		if (!storageUnavailable(error)) throw error;
		let api = new URL(request.url).pathname.startsWith("/api/");
		return retryLater(
			new Response(
				api
					? JSON.stringify({ error: "storage is unavailable" })
					: "Chopin can't reach its database right now. Try again in a few seconds.\n",
				{
					status: 503,
					headers: {
						"cache-control": "no-store",
						"content-type": api ? "application/json" : "text/plain; charset=utf-8",
					},
				},
			),
		);
	}
	if (answer?.status !== 503 || answer.headers.has("retry-after")) return answer;
	try {
		return retryLater(answer);
	} catch {
		// Headers a proxied answer owns cannot be changed; copy the answer.
		return retryLater(new Response(answer.body, answer));
	}
}
