import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { pageAsk } from "./transcript-state";

import type { Chat } from "@chopin/protocol";
import type { Wire } from "../wire";
import type { TranscriptAction, TranscriptState } from "./transcript-state";

/** After an ask the server could not answer, how long before it is made again. */
const RETRY_MS = 2000;

type Asked = { wire: Wire; replied?: true };

/**
 * Chat's older entries, a page at a time (`chat:page`), one ask at a time. Entries held from before
 * a reconnect are read again as soon as the new history is in; older ones are read when `older` is
 * called (the reader near the top) and, while `target` names a message not held, back to it. An ask
 * the server refused or a lost connection cut short is made again once `RETRY_MS` has passed, or at
 * once when a new history arrives, for as long as it is still wanted.
 *
 * An ask is over once its reply has been applied, not when it arrives: until the transcript has
 * moved on from where it was asked, the next ask would be made from the same place, and the same
 * page asked for twice. `settled` counts the asks that are over, applied, turned away or not.
 */
export function useHistoryPages(
	wire: Wire | undefined,
	transcript: TranscriptState,
	dispatch: (action: TranscriptAction) => void,
	ready: boolean,
	target?: string,
): { older: () => void; settled: number } {
	let latest = useRef(transcript);
	latest.current = transcript;
	let asking = useRef<Asked | undefined>(undefined);
	// Waiting out `RETRY_MS` after a failed ask, and whether the reader's own ask (older) failed.
	let resting = useRef(false);
	let wanted = useRef(false);
	let retry = useRef<ReturnType<typeof setTimeout>>(undefined);
	let [answered, setAnswered] = useState(0);
	let [settled, setSettled] = useState(0);
	let ask = useCallback((wants: boolean, until?: string) => {
		if (!wire || !ready || resting.current) return;
		if (asking.current?.wire === wire) return;
		let state = latest.current;
		let page = pageAsk(state, wants, until);
		if (!page) return;
		let generation = state.generation ?? 0;
		let asked: Asked = { wire };
		asking.current = asked;
		if (wants) wanted.current = true;
		wire.ask<Chat.Page>("chat:page", page).then(
			frame => {
				// A reply asked for under an earlier history is not applied: what it wanted still is.
				if (generation === (latest.current.generation ?? 0)) wanted.current = false;
				asked.replied = true;
				dispatch({
					kind: "page",
					generation,
					before: frame.before,
					entries: frame.entries,
					more: !!frame.more,
				});
				setAnswered(count => count + 1);
			},
			() => {
				if (asking.current === asked) asking.current = undefined;
				setSettled(count => count + 1);
				resting.current = true;
				clearTimeout(retry.current);
				retry.current = setTimeout(() => {
					resting.current = false;
					setAnswered(count => count + 1);
				}, RETRY_MS);
			},
		);
	}, [wire, ready, dispatch]);
	// The reply is in the transcript now (or was not for it): the next ask is made from there. Cleared
	// as the commit is laid out, before any effect of it might ask.
	useLayoutEffect(() => {
		if (!asking.current?.replied) return;
		asking.current = undefined;
		setSettled(count => count + 1);
	}, [answered]);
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
	}, [ask, stale, target, held, answered, settled, generation]);
	let older = useCallback(() => ask(true), [ask]);
	return { older, settled };
}
