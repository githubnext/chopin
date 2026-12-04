/**
 * The key of the pool runner a launch of `documentId` asked for by `requesterId` runs on: one runner
 * per document, whoever asks ("Share the document's VM"). A per-person runner would change only this.
 */
export function runnerKey(documentId: string, _requesterId: string): string {
	return `document:${documentId}`;
}
