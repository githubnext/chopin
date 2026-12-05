import { ApiError } from "./api";

import type { BuildRequest, ImplementationSnapshot } from "@chopin/protocol/implementation";

export function implementationEndpoint(room: string): string {
	return `/api/channels/${encodeURIComponent(room)}/implementation`;
}

export async function implementationResponse<T>(result: Response): Promise<T> {
	let value = await result.json();
	if (!result.ok) {
		// No machine has what the document needs, or the plan's commit isn't on GitHub: the server's
		// sentence.
		let sentence = value.error === "no-capable-machine"
			|| value.error === "plan-source-unavailable";
		let message = sentence && value.message ? value.message : value.error;
		throw new ApiError(message ?? "Build is unavailable", result.status);
	}
	return value;
}

/** The planned `no-workspace` 409: no machine of the server's pool could ever take the build. */
function noMachine(error: unknown): boolean {
	return error instanceof ApiError && error.status === 409 && error.message === "no-workspace";
}

/**
 * Approve the snapshot's tasks and start building them on the server's pool.
 *
 * The one place the browser starts a build. It answers with the build the server queued, or
 * `no-machine` where no machine could take it; any other refusal throws.
 */
export async function startBuild(
	room: string,
	snapshot: ImplementationSnapshot,
): Promise<{ started: string } | "no-machine"> {
	let graph = snapshot.graph;
	if (!graph) throw new ApiError("There are no tasks to build", 409);
	// The server puts it in the pool's line.
	try {
		let build = await implementationResponse<BuildRequest>(
			await fetch(implementationEndpoint(room), {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					...(snapshot.build ? { retryOf: snapshot.build.id } : {}),
					planRevision: snapshot.planRevision,
					graphVersion: graph.number,
					graphRevision: graph.revision,
				}),
			}),
		);
		return { started: build.id };
	} catch (error) {
		if (noMachine(error)) return "no-machine";
		throw error;
	}
}

/** Give up a one-click Build plan that is still waiting for its tasks. */
export async function cancelBuildRequest(room: string): Promise<void> {
	await implementationResponse(
		await fetch(`${implementationEndpoint(room)}/request`, { method: "DELETE" }),
	);
}

/** Stop this exact build, keeping its reported pull requests and local work. */
export async function stopBuild(room: string, id: string): Promise<void> {
	await implementationResponse(
		await fetch(`${implementationEndpoint(room)}/stop`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id }),
		}),
	);
}

/**
 * Build the edits since the last build onto its pull requests, on the viewer's own agent. Answers
 * with the build of the changes the server queued.
 */
export async function rebuildChanges(room: string): Promise<string> {
	let build = await implementationResponse<{ id: string }>(
		await fetch(`${implementationEndpoint(room)}/rebuild`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{}",
		}),
	);
	return build.id;
}
