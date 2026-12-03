import { useCallback, useEffect, useRef, useState } from "react";

import { pageAsk } from "./transcript-state";

import type { Chat } from "@chopin/protocol";
import type { Wire } from "../wire";
import type { TranscriptAction, TranscriptState } from "./transcript-state";

/** After an ask the server could not answer, how long before it is made again. */
const RETRY_MS = 2000;

/**
 * Chat's older entries, a page at a time (`chat:page`), one ask at a time. Entries held from before
 * a reconnect are read again as soon as the new history is in; older ones are read when `older` is
 * called (the reader near the top) and, while `target` names a message not held, back to it. An ask
 * the server refused or a lost connection cut short is made again once `RETRY_MS` has passed, or at
 * once when a new history arrives, for as long as it is still wanted.
 */
export function useHistoryPages(
	wire: Wire | undefined,
	transcript: TranscriptState,
	dispatch: (action: TranscriptAction) => void,
	ready: boolean,
	target?: string,
): () => void {
	let latest = useRef(transcript);
	latest.current = transcript;
	let asking = useRef<Wire | undefined>(undefined);
	// Waiting out `RETRY_MS` after a failed ask, and whether the reader's own ask (older) failed.
	let resting = useRef(false);
	let wanted = useRef(false);
	let retry = useRef<ReturnType<typeof setTimeout>>(undefined);
	let [answered, setAnswered] = useState(0);
	let ask = useCallback((wants: boolean, until?: string) => {
		if (!wire || !ready || asking.current === wire || resting.current) return;
		let state = latest.current;
		let page = pageAsk(state, wants, until);
		if (!page) return;
		let generation = state.generation ?? 0;
		asking.current = wire;
		if (wants) wanted.current = true;
		wire.ask<Chat.Page>("chat:page", page).then(
			frame => {
				// A reply asked for under an earlier history is not applied: what it wanted still is.
				if (generation === (latest.current.generation ?? 0)) wanted.current = false;
				dispatch({
					kind: "page",
					generation,
					before: frame.before,
					entries: frame.entries,
					more: !!frame.more,
				});
			},
			() => {
				resting.current = true;
				clearTimeout(retry.current);
				retry.current = setTimeout(() => {
					resting.current = false;
					setAnswered(count => count + 1);
				}, RETRY_MS);
			},
		).finally(() => {
			if (asking.current === wire) asking.current = undefined;
			setAnswered(count => count + 1);
		});
	}, [wire, ready, dispatch]);
	let stale = transcript.stale ?? 0;
	let held = !!target && transcript.entries.some(entry => entry.id === target);
	let generation = transcript.generation ?? 0;
	// A new history (a reconnect) is a new start: what failed before is asked for again at once.
	useEffect(() => {
		clearTimeout(retry.current);
		resting.current = false;
	}, [generation]);
	useEffect(() => () => clearTimeout(retry.current), []);
	useEffect(() => {
		if (stale > 0) ask(false);
		else if (target !== undefined && !held) ask(true, target);
		else if (wanted.current) ask(true);
	}, [ask, stale, target, held, answered, generation]);
	return useCallback(() => ask(true), [ask]);
}
