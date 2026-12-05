import { useLayoutEffect, useRef } from "react";

import type { MachineLightDrawn } from "./machine-light";

import "./machine-light.css";

/**
 * Counts the light's pass round the edge from the page's own start, as the pen scribble's stroke is
 * (`trace.tsx`), so a light drawn anew carries on where it was, and every light on the page and
 * every scribble go round in step. Only the pass: the fade in and the ready ring play from their
 * own start.
 */
function keepPageTime(host: Element) {
	for (let animation of host.getAnimations({ subtree: true })) {
		if ((animation as CSSAnimation).animationName === "machine-light-pass") animation.startTime = 0;
	}
}

/**
 * The light on the edge of what waits for the document's machine, inside the box it runs round
 * (which is positioned and rounded): decoration only, hidden from assistive technology, since the
 * words beside it say where the machine stands.
 */
export function MachineLightEdge({ drawn }: { drawn: MachineLightDrawn }) {
	let host = useRef<HTMLSpanElement>(null);
	useLayoutEffect(() => keepPageTime(host.current!), []);
	return (
		<span
			aria-hidden="true"
			className="machine-light"
			data-light={drawn}
			onAnimationStart={event => keepPageTime(event.currentTarget)}
			ref={host}
		/>
	);
}
