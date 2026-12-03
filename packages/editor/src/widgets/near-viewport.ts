/**
 * Whether a block is within a screen of what the reader can see yet.
 *
 * A Mermaid drawing is expensive: the library is a large chunk, each diagram is laid out in a
 * hidden copy of the page, and the editable document is laid out again when it lands. Drawing every
 * diagram when the document opens made a long document with several of them busy for seconds
 * after it was on screen, for drawings nobody had scrolled to. They are drawn when they come within
 * a screen of the reader instead, from the scroller they sit in, and once drawn they stay drawn.
 *
 * The observer is a parameter so this can be tested without a browser. Where the browser has none,
 * every block counts as near: drawing too much beats a diagram that never arrives.
 */

import { type RefObject, useEffect, useState } from "react";

type Intersection = { isIntersecting: boolean; target?: Element };

type Observer = {
	observe(target: Element): void;
	unobserve?(target: Element): void;
	disconnect(): void;
};

type ObserverConstructor = new(
	callback: (entries: Intersection[]) => void,
	options: { root: Element | null; rootMargin: string },
) => Observer;

/** A screen above and a screen below the scroller, and none to either side. */
export const NEAR_MARGIN = "100% 0px";

/**
 * Calls `onNear` once, the first time `target` is within a screen of `root`'s view, then stops
 * watching. Returns what ends the watch early.
 */
export function watchNear(
	target: Element,
	root: Element | null,
	onNear: () => void,
	Watcher: ObserverConstructor | undefined =
		(globalThis as { IntersectionObserver?: ObserverConstructor }).IntersectionObserver,
): () => void {
	if (!Watcher) {
		onNear();
		return () => {};
	}
	let done = false;
	let observer: Observer = new Watcher(entries => {
		if (done || !entries.some(entry => entry.isIntersecting)) return;
		done = true;
		observer.disconnect();
		onNear();
	}, { root, rootMargin: NEAR_MARGIN });
	observer.observe(target);
	return () => observer.disconnect();
}

/**
 * Tells `onPlaced` once whether `target` is within a screen of `root`'s view, the first time the
 * browser says, whichever it is, then stops watching. Returns what ends the watch early.
 */
export function watchPlaced(
	target: Element,
	root: Element | null,
	onPlaced: (near: boolean) => void,
	Watcher: ObserverConstructor | undefined =
		(globalThis as { IntersectionObserver?: ObserverConstructor }).IntersectionObserver,
): () => void {
	if (!Watcher) {
		onPlaced(true);
		return () => {};
	}
	let done = false;
	let observer: Observer = new Watcher(entries => {
		let latest = entries.at(-1);
		if (done || !latest) return;
		done = true;
		observer.disconnect();
		onPlaced(latest.isIntersecting);
	}, { root, rootMargin: NEAR_MARGIN });
	observer.observe(target);
	return () => observer.disconnect();
}

/** Which of many elements are within a screen of a scroller's view, for as long as they are watched. */
export type Nearness = {
	/** Whether the element is near: as the browser last said, and near until it first says. */
	near(target: Element): boolean;
	watch(target: Element): void;
	unwatch(target: Element): void;
	stop(): void;
};

/**
 * Follows which of many elements are within a screen of `root`'s view, each for as long as it is
 * watched, and calls `onChange` after each report from the browser that moved one of them. An
 * element counts as near from when it is watched until the browser first says it is not, a frame
 * later, so nothing waits on the browser to be drawn. Where the browser has no observer, every
 * watched element stays near.
 */
export function watchNearness(
	root: Element | null,
	onChange: () => void,
	Watcher: ObserverConstructor | undefined =
		(globalThis as { IntersectionObserver?: ObserverConstructor }).IntersectionObserver,
): Nearness {
	let watched = new Set<Element>();
	let far = new Set<Element>();
	let observer = Watcher && new Watcher(entries => {
		let moved = false;
		for (let { isIntersecting, target } of entries) {
			if (!target || !watched.has(target) || far.has(target) !== isIntersecting) continue;
			if (isIntersecting) far.delete(target);
			else far.add(target);
			moved = true;
		}
		if (moved) onChange();
	}, { root, rootMargin: NEAR_MARGIN });
	return {
		near: target => watched.has(target) && !far.has(target),
		watch(target) {
			if (watched.has(target)) return;
			watched.add(target);
			observer?.observe(target);
		},
		unwatch(target) {
			if (!watched.delete(target)) return;
			far.delete(target);
			observer?.unobserve?.(target);
		},
		stop() {
			watched.clear();
			far.clear();
			observer?.disconnect();
		},
	};
}

/**
 * Whether the element was within a screen of the reader when it mounted: undefined until the
 * browser first says, a frame later, then fixed for as long as it stays mounted. A block that
 * mounts again is placed again.
 */
export function useNearAtMount(ref: RefObject<HTMLElement | null>): boolean | undefined {
	let [near, setNear] = useState<boolean>();
	useEffect(() => {
		let element = ref.current;
		if (!element) return;
		return watchPlaced(element, element.closest("[data-plan-scroll]"), setNear);
	}, [ref]);
	return near;
}

/**
 * True from the first time the block is near, for as long as the caller keeps asking. A change of
 * `since` asks again: false until the block is next within a screen, which is at once for a block
 * the reader is near, so a drawing made for an earlier `since` (the page's theme) is made again
 * only as the reader reaches it.
 */
export function useNearViewport(
	element: HTMLElement | null | undefined,
	enabled: boolean,
	since?: unknown,
): boolean {
	let [nearSince, setNearSince] = useState<{ since: unknown }>();
	let near = nearSince !== undefined && Object.is(nearSince.since, since);
	useEffect(() => {
		if (near || !enabled || !element) return;
		return watchNear(element, element.closest("[data-plan-scroll]"), () => setNearSince({ since }));
	}, [near, enabled, element, since]);
	return near;
}
