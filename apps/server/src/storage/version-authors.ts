import type { RecordDocumentVersion } from "./model";

/** Everyone a version record credits, in the order of their first edit, each once. */
export function recordedAuthors(
	input: Pick<RecordDocumentVersion, "authorId" | "authorIds">,
): string[] {
	return [...new Set(input.authorIds ?? (input.authorId ? [input.authorId] : []))];
}
