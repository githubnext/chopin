/** How often a page whose document is in view with focus tells the server so (`session:focus`). */
export const FOCUS_EVERY_MS = 60_000;

/** What the keepalive reads of the page and the clock: the browser's, unless a test gives its own. */
export type FocusPage = {
	/** Whether the page is visible and its window has focus. */
	inView(): boolean;
	/** Calls `changed` whenever the page's visibility or its window's focus may have changed. */
	listen(changed: () => void): () => void;
	/** Calls `tick` every `ms`, until the returned stop. */
	every(ms: number, tick: () => void): () => void;
};

/** A running keepalive: `connected` reports at once when the page's connection is ready again. */
export type FocusKeeper = { stop(): void; connected(): void };

/**
 * Tells the server, with `send`, that this page's document is in view with focus: at once and on
 * regaining focus, then every `FOCUS_EVERY_MS` while it keeps it, and never while the page is hidden
 * or another window has focus. `send` says whether the report went out: one that couldn't, as before
 * the connection is ready, goes out as soon as `connected` is called with the page still in view.
 * It keeps a runner the document already has from going to sleep, as activity does; it never starts
 * one.
 */
export function keepFocusAlive(send: () => boolean, page: FocusPage = browserPage()): FocusKeeper {
	let shown = false;
	let tell = (again: boolean) => {
		let now = page.inView();
		if (now && (again || !shown)) {
			shown = send();
			return;
		}
		shown = now && shown;
	};
	tell(true);
	let stopTimer = page.every(FOCUS_EVERY_MS, () => tell(true));
	let stopListening = page.listen(() => tell(false));
	return {
		stop: () => {
			stopTimer();
			stopListening();
		},
		connected: () => tell(true),
	};
}

function browserPage(): FocusPage {
	return {
		inView: () => document.visibilityState === "visible" && document.hasFocus(),
		listen: changed => {
			window.addEventListener("focus", changed);
			window.addEventListener("blur", changed);
			document.addEventListener("visibilitychange", changed);
			return () => {
				window.removeEventListener("focus", changed);
				window.removeEventListener("blur", changed);
				document.removeEventListener("visibilitychange", changed);
			};
		},
		every: (ms, tick) => {
			let timer = setInterval(tick, ms);
			return () => clearInterval(timer);
		},
	};
}
