import { background } from "./background";

export async function readSnapshotJson(
	body: ReadableStream<Uint8Array> | null,
	limit: number,
	signal: AbortSignal,
): Promise<unknown> {
	if (!body) return undefined;
	let reader = body.getReader();
	let chunks: Uint8Array[] = [];
	let size = 0;
	let complete = false;
	let cancel = () => background("stop reading a snapshot report", reader.cancel().catch(() => {}));
	signal.addEventListener("abort", cancel, { once: true });
	try {
		while (!signal.aborted) {
			let result = await reader.read();
			if (result.done) {
				complete = true;
				break;
			}
			size += result.value.byteLength;
			if (size > limit) return undefined;
			chunks.push(result.value);
		}
		if (signal.aborted || !size) return undefined;
		return JSON.parse(
			new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)),
		);
	} catch {
		return undefined;
	} finally {
		signal.removeEventListener("abort", cancel);
		if (!complete) cancel();
		reader.releaseLock();
	}
}

export function snapshotObject(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? value as Record<string, unknown>
		: undefined;
}
