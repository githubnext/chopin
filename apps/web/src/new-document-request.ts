import type { RunnerOs } from "./chat/os-chip";

/**
 * A new document asked for from inside one: in the project of `repositoryId`, its machine on `os`,
 * as the composer's OS chip asks once its own document's OS is fixed. The navigation makes it as
 * New document does, saying so where it can't, and opens it.
 */
export type NewDocumentRequest = { repositoryId: string; os: RunnerOs };

let listener: ((request: NewDocumentRequest) => void) | undefined;

export function requestNewDocument(request: NewDocumentRequest) {
	listener?.(request);
}

/** Hears every new document asked for, until the returned function is called. */
export function onNewDocumentRequest(heard: (request: NewDocumentRequest) => void) {
	listener = heard;
	return () => {
		if (listener === heard) listener = undefined;
	};
}
