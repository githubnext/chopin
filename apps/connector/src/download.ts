import { createHash } from "node:crypto";
import { open, readFile, rm } from "node:fs/promises";
import { later } from "./background";

/**
 * Every download chopin makes from the internet goes through here: Node and the pinned Ubuntu
 * packages an image is built from, NVX and MXC as they are installed, and chopin's own releases as
 * it updates. Each is bounded: a server that takes the request and never answers, or stops partway
 * through the file, is given up on, saying which, rather than waited on for good. Nothing else in
 * chopin's source calls `fetch` but its requests to Chopin's and GitHub's APIs (download.test.ts).
 */

/**
 * How long a download waits for its server to answer (redirects included), and then for each next
 * part of its file.
 */
export const DOWNLOAD_LIMITS = { answerMs: 30_000, idleMs: 30_000 };

/** How a download goes. */
export type DownloadOptions = {
	/** How long it waits for its answer, and then for each next part of its file. */
	limits?: { answerMs: number; idleMs: number };
	/** Hears how many bytes have come so far. */
	progress?: (bytes: number) => void;
	/** Request headers, as chopin's own update says its version in its user agent. */
	headers?: Record<string, string>;
	/** Follows a redirect only to an https: URL, and at most 10 of them, as an update does. */
	httpsOnly?: boolean;
};

/** Fetches a URL into a file: `fetchTo`, or a test's stand-in. */
export type Downloader = (url: string, path: string, options?: DownloadOptions) => Promise<void>;

/** A download that failed, in words that say its URL and why. */
class DownloadFailed extends Error {}

function seconds(ms: number) {
	return `${ms / 1000} s`;
}

function words(error: unknown) {
	return error instanceof Error ? error.message : String(error);
}

/** The answer to `url`, following redirects (only to https, where `httpsOnly` says so). */
async function answer(url: string, options: DownloadOptions, signal: AbortSignal) {
	let init = { signal, ...options.headers ? { headers: options.headers } : {} };
	if (!options.httpsOnly) return await fetch(url, { ...init, redirect: "follow" });
	let current = url;
	for (let hop = 0; hop < 10; hop++) {
		let response = await fetch(current, { ...init, redirect: "manual" });
		let location = response.headers.get("location");
		if (response.status < 300 || response.status >= 400 || !location) return response;
		await response.body?.cancel().catch(() => {});
		let next = new URL(location, current).href;
		if (!next.startsWith("https://")) {
			throw new DownloadFailed(
				`${url} was redirected to ${next}, which is not HTTPS. Refusing to use it.`,
			);
		}
		current = next;
	}
	throw new DownloadFailed(`${url} redirected too many times.`);
}

/**
 * `url`'s answer, its file handed to `receive` part by part, within `options.limits`: past either,
 * it is let go and the download fails saying which. Whatever `receive` fails on (a file that can't
 * be opened or written), the answer is let go too.
 */
async function bounded<T>(
	url: string,
	options: DownloadOptions,
	receive: (parts: AsyncIterable<Uint8Array>) => Promise<T>,
): Promise<T> {
	let limits = options.limits ?? DOWNLOAD_LIMITS;
	let abort = new AbortController();
	let late: string | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let deadline = (ms: number, why: string) => {
		clearTimeout(timer);
		timer = later("give up on a download", ms, () => {
			late = why;
			abort.abort();
		});
	};
	let failed = (error: unknown) =>
		error instanceof DownloadFailed
			? error
			: new DownloadFailed(`Couldn't download ${url} (${late ?? words(error)}).`);
	try {
		deadline(limits.answerMs, `no answer within ${seconds(limits.answerMs)}`);
		let response: Response;
		try {
			response = await answer(url, options, abort.signal);
		} catch (error) {
			throw failed(error);
		}
		let body = response.body;
		if (!response.ok || !body) {
			await body?.cancel().catch(() => {});
			throw new DownloadFailed(`Couldn't download ${url} (${response.status}).`);
		}
		let bytes = 0;
		let waiting = () =>
			deadline(
				limits.idleMs,
				`nothing came for ${seconds(limits.idleMs)} ${
					bytes ? `after its first ${bytes} bytes` : "after it answered"
				}`,
			);
		async function* parts() {
			waiting();
			for await (let part of body!) {
				bytes += part.byteLength;
				options.progress?.(bytes);
				yield part;
				waiting();
			}
		}
		try {
			return await receive(parts());
		} catch (error) {
			await body.cancel().catch(() => {});
			throw failed(error);
		}
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Fetches `url` into `path`, bounded (`DOWNLOAD_LIMITS`). A failure says the URL, and whether its
 * server answered with an error, couldn't be reached, didn't answer in time or stopped sending.
 * Nothing of a download that failed is left at `path`.
 */
export async function fetchTo(url: string, path: string, options: DownloadOptions = {}) {
	try {
		await bounded(url, options, async parts => {
			let file = await open(path, "w");
			try {
				for await (let part of parts) await file.write(part);
			} finally {
				await file.close();
			}
		});
	} catch (error) {
		await rm(path, { force: true });
		throw error;
	}
}

/** `url`'s whole answer, bounded the same way: what is read rather than kept, as a release list. */
export async function fetchBytes(
	url: string,
	options: DownloadOptions = {},
): Promise<Uint8Array<ArrayBuffer>> {
	return await bounded(url, options, async parts => {
		let kept: Uint8Array[] = [];
		for await (let part of parts) kept.push(part);
		return new Uint8Array(Buffer.concat(kept));
	});
}

/** How many times a pinned file's sources are tried, and how much longer it waits before each. */
const ROUNDS = 3;
const ROUND_WAIT_MS = 3_000;

/**
 * The file whose SHA-256 is `sha256`, into `path`: from the first of `sources` that has it whole,
 * each in turn, and again in a few rounds, a little later each, as a source can fail for a while
 * (the archive's snapshot service answers 5xx under load). A source whose file isn't the pinned one
 * isn't asked again. A failure says what each source did, and leaves nothing at `path`.
 * `fetchOne` fetches each (`fetchTo`, or a test's stand-in).
 */
export async function downloadChecked(
	sources: string | string[],
	path: string,
	sha256: string,
	options: DownloadOptions & { fetchOne?: Downloader; rounds?: number; waitMs?: number } = {},
) {
	let { fetchOne = fetchTo, rounds = ROUNDS, waitMs = ROUND_WAIT_MS, ...each } = options;
	let urls = typeof sources === "string" ? [sources] : sources;
	let said = new Map<string, string>();
	let wrong = new Set<string>();
	for (let round = 0; round < rounds; round++) {
		let asking = urls.filter(url => !wrong.has(url));
		if (!asking.length) break;
		if (round) await Bun.sleep(waitMs * round);
		for (let url of asking) {
			try {
				await fetchOne(url, path, each);
				let got = createHash("sha256").update(await readFile(path)).digest("hex");
				if (got === sha256) return;
				wrong.add(url);
				said.set(url, `${url} isn't the one this chopin pins: its SHA-256 is ${got}.`);
			} catch (error) {
				said.set(url, words(error));
			}
		}
	}
	await rm(path, { force: true });
	throw new Error(urls.flatMap(url => said.get(url) ?? []).join(" "));
}
