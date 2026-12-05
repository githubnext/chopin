import { InlineNotice } from "@chopin/visuals/inline-notice";
import { useCallback, useEffect, useRef, useState } from "react";

import { acknowledgeApps, approvedLine, listConnectedApps, noticeTitle, unseen } from "./apps";

import type { ConnectedApp } from "@chopin/protocol/connected-apps";

import "./notice.css";

/** A tab coming back into view asks again at most this often. */
const RECHECK_MS = 60_000;

/**
 * The apps connected to the person's account from another browser that they haven't seen yet,
 * asked for when the page opens, when the person leaves Connected apps, and when the tab comes back
 * into view (at most once a minute).
 */
function useUnseenApps(paused: boolean) {
	let [apps, setApps] = useState<ConnectedApp[]>([]);
	let asked = useRef(0);
	let ask = useCallback(async () => {
		asked.current = Date.now();
		try {
			setApps(unseen(await listConnectedApps()));
		} catch {
			// The notice waits for the next ask; nothing else on the page depends on it.
		}
	}, []);
	useEffect(() => {
		if (paused) return;
		void ask();
		let visible = () => {
			if (document.visibilityState === "visible" && Date.now() - asked.current >= RECHECK_MS) {
				void ask();
			}
		};
		document.addEventListener("visibilitychange", visible);
		return () => document.removeEventListener("visibilitychange", visible);
	}, [ask, paused]);
	return [apps, setApps] as const;
}

/**
 * Tells the person, in every browser but the one that approved it, that an app was connected to
 * their account, until they review or dismiss it in one of them. Review opens Connected apps, which
 * marks the apps New and acknowledges them as it shows them, so the notice stands aside there.
 */
export default function ConnectedAppsNotice(
	{ onReview, paused }: { onReview: () => void; paused: boolean },
) {
	let [apps, setApps] = useUnseenApps(paused);
	if (paused || apps.length === 0) return null;
	let shown = apps.map(app => app.id);
	let acknowledge = () => {
		setApps(current => current.filter(app => !shown.includes(app.id)));
		void acknowledgeApps(shown).catch(() => {});
	};
	return (
		<div className="navigation-error connected-apps-notice">
			<InlineNotice
				actions={
					<>
						<button className="btn btn-xs btn-outline" onClick={onReview} type="button">
							Review
						</button>
						<button className="btn btn-xs btn-ghost" onClick={acknowledge} type="button">
							Dismiss
						</button>
					</>
				}
				message={apps.length === 1
					? `${approvedLine(apps[0]!, new Date())}. If that wasn't you, review and disconnect it.`
					: "Approved in other browsers. If you don't recognize one, review and disconnect it."}
				title={noticeTitle(apps)}
			/>
		</div>
	);
}
