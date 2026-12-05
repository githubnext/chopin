import { InlineNotice } from "@chopin/visuals/inline-notice";
import { useCallback, useEffect, useRef, useState } from "react";

import { acknowledgeApps, approvedLine, listConnectedApps, noticeTitle, unseen } from "./apps";

import type { ConnectedApp } from "@chopin/protocol/connected-apps";

import "./notice.css";

/** While the tab is in view, the notice asks again this long after it last asked. */
const RECHECK_MS = 60_000;

/**
 * The apps connected to the person's account from another browser that they haven't seen yet,
 * asked for when the page opens, a minute after the last ask while the tab is in view, as the tab
 * comes back into view after a minute or more, and when the person leaves Connected apps. An app
 * dismissed here stays hidden while its acknowledgement is on its way, and shows again if that
 * fails; once it lands, the list no longer offers it.
 */
function useUnseenApps(paused: boolean) {
	let [apps, setApps] = useState<ConnectedApp[]>([]);
	let dismissed = useRef(new Set<string>());
	let asked = useRef(0);
	let ask = useCallback(async () => {
		asked.current = Date.now();
		try {
			let listed = unseen(await listConnectedApps());
			setApps(listed.filter(app => !dismissed.current.has(app.id)));
		} catch {
			// The notice waits for the next ask; nothing else on the page depends on it.
		}
	}, []);
	useEffect(() => {
		if (paused) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let check = () => {
			clearTimeout(timer);
			if (document.visibilityState !== "visible") return;
			let wait = asked.current + RECHECK_MS - Date.now();
			if (wait <= 0) {
				void ask();
				wait = RECHECK_MS;
			}
			timer = setTimeout(check, wait);
		};
		void ask();
		timer = setTimeout(check, RECHECK_MS);
		document.addEventListener("visibilitychange", check);
		return () => {
			clearTimeout(timer);
			document.removeEventListener("visibilitychange", check);
		};
	}, [ask, paused]);
	let dismiss = useCallback((ids: readonly string[]) => {
		for (let id of ids) dismissed.current.add(id);
		setApps(current => current.filter(app => !ids.includes(app.id)));
		void acknowledgeApps(ids).catch(() => {
			for (let id of ids) dismissed.current.delete(id);
			void ask();
		});
	}, [ask]);
	return [apps, dismiss] as const;
}

/**
 * Tells the person, in every browser but the one that approved it, that an app was connected to
 * their account, until they review or dismiss it in one of them. Review opens Connected apps, which
 * marks the apps New and acknowledges them as it shows them, so the notice stands aside there.
 */
export default function ConnectedAppsNotice(
	{ onReview, paused }: { onReview: () => void; paused: boolean },
) {
	let [apps, dismiss] = useUnseenApps(paused);
	if (paused || apps.length === 0) return null;
	let acknowledge = () => dismiss(apps.map(app => app.id));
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
