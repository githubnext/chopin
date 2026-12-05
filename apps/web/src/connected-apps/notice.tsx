import { InlineNotice } from "@chopin/visuals/inline-notice";
import { useCallback, useEffect, useRef, useState } from "react";

import { acknowledgeApps, approvedLine, listConnectedApps, noticeTitle, unseen } from "./apps";
import { useRecheck } from "./recheck";

import type { ConnectedApp } from "@chopin/protocol/connected-apps";

import "./notice.css";

/**
 * A check that hasn't answered by then counts as finding nothing, so a first visit's project picker,
 * which waits for the first check, never waits longer.
 */
const CHECK_DEADLINE_MS = 5_000;

/**
 * The apps connected to the person's account from another browser that they haven't seen yet,
 * asked for as `useRecheck` says and when the person leaves Connected apps. An app dismissed here
 * stays hidden while its acknowledgement is on its way, and shows again if that fails; once it
 * lands, the list no longer offers it.
 */
function useUnseenApps(paused: boolean) {
	let [apps, setApps] = useState<ConnectedApp[]>([]);
	let [checked, setChecked] = useState(false);
	let dismissed = useRef(new Set<string>());
	let asked = useRef(0);
	let ask = useCallback(async () => {
		asked.current = Date.now();
		try {
			let listed = unseen(await listConnectedApps(AbortSignal.timeout(CHECK_DEADLINE_MS)));
			setApps(listed.filter(app => !dismissed.current.has(app.id)));
		} catch {
			// The notice waits for the next ask; nothing else on the page depends on it.
		} finally {
			setChecked(true);
		}
	}, []);
	let check = useCallback(() => void ask(), [ask]);
	useRecheck(check, asked, !paused);
	let dismiss = useCallback((ids: readonly string[]) => {
		for (let id of ids) dismissed.current.add(id);
		setApps(current => current.filter(app => !ids.includes(app.id)));
		void acknowledgeApps(ids).catch(() => {
			for (let id of ids) dismissed.current.delete(id);
			void ask();
		});
	}, [ask]);
	return { apps, checked, dismiss };
}

/**
 * Tells the person, in every browser but the one that approved it, that an app was connected to
 * their account, until they review or dismiss it in one of them. Review opens Connected apps, which
 * marks the apps New and acknowledges them as it shows them, so the notice stands aside there.
 */
export default function ConnectedAppsNotice(
	{ onReview, onShown, paused }: {
		onReview: () => void;
		/** Whether the notice is up, from its first check on: until then, nothing is said. */
		onShown: (shown: boolean) => void;
		paused: boolean;
	},
) {
	let { apps, checked, dismiss } = useUnseenApps(paused);
	let shown = !paused && apps.length > 0;
	useEffect(() => {
		if (checked) onShown(shown);
	}, [checked, onShown, shown]);
	if (!shown) return null;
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
