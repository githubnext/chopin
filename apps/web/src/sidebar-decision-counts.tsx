import { useCallback, useEffect, useMemo, useRef } from "react";

import { documentIntent } from "./document-intent";
import { decisionWatchPlan, fallbackRefreshBatch } from "./sidebar-decision-plan";
import { useSidebarDecisions } from "./use-sidebar-decisions";

import type { Sidebar } from "@chopin/protocol";
import type { RefObject } from "react";
import type * as Api from "./api";
import type { ProjectDocuments } from "./document-actions";

const UNWATCHED_REFRESH_MS = 60_000;
/** Changes to one repository's documents within this long are read once, after the last. */
export const CATALOGUE_SETTLE_MS = 250;

export default function SidebarDecisionCounts({
	archived,
	onCards,
	onCatalogueChanged,
	onCounts,
	onReconnect,
	onSnapshot,
	onUnwatched,
	priorityRepositoryId,
	projects,
	refreshProject,
	resync,
}: {
	archived: boolean;
	/** A document's open decision cards changed. */
	onCards?: (change: Sidebar.Cards) => void;
	/** A shown repository's documents changed, after the burst settles. */
	onCatalogueChanged?: () => void;
	onCounts: (counts: Sidebar.Decisions) => void;
	/** The socket came back: frames sent while it was away were missed. */
	onReconnect?: () => void;
	/** The server stopped watching these repositories: GitHub refused the person on a recheck. */
	onUnwatched?: (repositoryIds: string[]) => void;
	onSnapshot: (snapshot: Sidebar.Snapshot) => void;
	priorityRepositoryId?: string;
	projects: ProjectDocuments[];
	refreshProject: (project: Api.NavigationProject) => void;
	resync: RefObject<(repositoryId: string) => void>;
}) {
	let decisionWatch = useMemo(
		() =>
			archived ? { watched: [], unwatched: [] } : decisionWatchPlan(projects, priorityRepositoryId),
		[archived, priorityRepositoryId, projects],
	);
	let latestProjects = useRef(projects);
	latestProjects.current = projects;
	let catalogueChanged = useRef(onCatalogueChanged);
	catalogueChanged.current = onCatalogueChanged;
	let catalogueTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
	useEffect(() => {
		let timers = catalogueTimers.current;
		return () => {
			for (let timer of timers.values()) clearTimeout(timer);
			timers.clear();
		};
	}, []);
	/** Someone changed a shown repository's documents: read them again, once a burst settles. */
	let onCatalogue = useCallback((change: Sidebar.Catalogue) => {
		// At once, not with the list: a click on the row comes before the list does, and the row's
		// address may be the document's old one, which a rename leaves opening it.
		documentIntent.forget(change.channelId);
		let timers = catalogueTimers.current;
		clearTimeout(timers.get(change.repositoryId));
		timers.set(
			change.repositoryId,
			setTimeout(() => {
				timers.delete(change.repositoryId);
				let shown = latestProjects.current.find(value =>
					value.project.repositoryId === change.repositoryId
				);
				if (shown) refreshProject(shown.project);
				catalogueChanged.current?.();
			}, CATALOGUE_SETTLE_MS),
		);
	}, [refreshProject]);
	// Repositories the server refused to watch: their open cards leave the inbox, which reads its
	// list again once one is watched after all.
	let refused = useRef(new Set<string>());
	let watched = useCallback((reply: Sidebar.Watched) => {
		if (reply.refused.length > 0) {
			for (let repositoryId of reply.refused) refused.current.add(repositoryId);
			onUnwatched?.(reply.refused);
		}
		let back = reply.watched.filter(repositoryId => refused.current.delete(repositoryId));
		if (back.length > 0) catalogueChanged.current?.();
	}, [onUnwatched]);
	// The socket now watches these repositories; what changed in them before it did, it never said.
	let watching = useCallback((repositoryIds: string[]) => {
		for (let repositoryId of repositoryIds) {
			let shown = latestProjects.current.find(value => value.project.repositoryId === repositoryId);
			if (shown) refreshProject(shown.project);
		}
		catalogueChanged.current?.();
	}, [refreshProject]);
	let unwatched = useCallback((repositoryIds: string[]) => {
		// Read again over HTTP, which says what the person may see of them now.
		for (let repositoryId of repositoryIds) {
			let shown = latestProjects.current.find(value => value.project.repositoryId === repositoryId);
			if (shown) refreshProject(shown.project);
		}
		onUnwatched?.(repositoryIds);
	}, [onUnwatched, refreshProject]);
	let resyncDecisions = useSidebarDecisions(decisionWatch.watched, {
		onCards,
		onCounts,
		onSnapshot,
		onCatalogue,
		onReconnect,
		onUnwatched: unwatched,
		onWatched: watched,
		onWatching: watching,
	});
	useEffect(() => {
		resync.current = resyncDecisions;
		return () => {
			resync.current = () => {};
		};
	}, [resync, resyncDecisions]);
	let unwatchedProjects = useRef(decisionWatch.unwatched);
	unwatchedProjects.current = decisionWatch.unwatched;
	// The socket says nothing of repositories it does not watch (past its limit, or every one while
	// the archive is shown), so the inbox reads its list again on the same beat.
	let unheard = useRef(false);
	unheard.current = archived || decisionWatch.unwatched.length > 0;
	let fallbackAfter = useRef<string | undefined>(undefined);
	let fallbackRefreshedAt = useRef(0);
	useEffect(() => {
		let refreshUnwatched = () => {
			if (document.visibilityState !== "visible") return;
			let now = Date.now();
			if (now - fallbackRefreshedAt.current < UNWATCHED_REFRESH_MS / 2) return;
			if (unheard.current) {
				fallbackRefreshedAt.current = now;
				catalogueChanged.current?.();
			}
			let batch = fallbackRefreshBatch(unwatchedProjects.current, fallbackAfter.current);
			if (batch.length === 0) return;
			fallbackRefreshedAt.current = now;
			fallbackAfter.current = batch.at(-1)!.repositoryId;
			for (let project of batch) refreshProject(project);
		};
		let interval = setInterval(refreshUnwatched, UNWATCHED_REFRESH_MS);
		window.addEventListener("focus", refreshUnwatched);
		document.addEventListener("visibilitychange", refreshUnwatched);
		return () => {
			clearInterval(interval);
			window.removeEventListener("focus", refreshUnwatched);
			document.removeEventListener("visibilitychange", refreshUnwatched);
		};
	}, [refreshProject]);
	return null;
}
